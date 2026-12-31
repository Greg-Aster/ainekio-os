import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { canWriteMemory } from '../graph/cognitive-mode.js';
import type { SvelteFlowGraph } from '../graph/cognitive-graph-schema.js';
import { loadBufferForUser } from '../buffers/conversation-buffer.js';
import { relayExecutionOutbox } from '../durable-execution/coordinator-outbox.js';
import { openExecutionStore } from '../durable-execution/storage.js';
import { contentHash, ExecutionStore } from '../durable-execution/store.js';
import type { ExecutionDefinition, ExecutionObjective } from '../durable-execution/types.js';
import { ROOT } from '../storage/path-builder.js';
import { UnifiedQueueManager } from '../queue/unified-queue-manager.js';
import type { QueuedTask, TaskInput } from '../queue/types.js';
import { submitCoordinatorWork } from '../queue/work-submission.js';
import { resolvePath } from '../storage/storage-client.js';
import { getUserByUsername } from '../auth/users.js';
import {
  getLatestEnvironmentObservation,
  prepareEnvironmentCommand,
  resolveEnvironmentSessionId,
} from './store.js';
import {
  type EmbodiedExecutionScope,
  evolveHomeostaticAffect,
  isPersonGreetedRecently,
  matchesEmbodiedScope,
  readForegroundMindState,
  recordParkedObjectiveInForegroundMind,
  recordSocialEncounterInForegroundMind,
  resetForegroundMindCache,
  resolveExecutionEmbodiedScope,
  resolveObservationRobotId,
} from '../subconscious-governor/foreground-mind.js';
import type {
  FastSocialSpeechAct,
  HomeostaticAffectState,
  ObjectiveModulationAction,
  ObjectiveModulationOutput,
  ParallelReflexSocialOutput,
  ReflexFaceExpression,
  SceneEntityToken,
  StateTokenSet,
} from '../subconscious-governor/types.js';

export const DEFAULT_FACE_EXPRESSION_DEDUP_WINDOW_MS = 15_000;
export const DEFAULT_FACE_EXPRESSION_MIN_DWELL_MS = 2_500;
export const DEFAULT_FACE_EXPRESSION_HYSTERESIS_MARGIN = 0.12;
export const DEFAULT_FACE_EXPRESSION_CONFIDENT_SWITCH_FLOOR = 0.65;
export const DEFAULT_PER_PERSON_GREETING_COOLDOWN_MS = 180_000;
export const DEFAULT_GENERAL_REFLEX_SPEECH_COOLDOWN_MS = 25_000;
export const DEFAULT_STEER_DEDUP_WINDOW_MS = 8_000;
export const DEFAULT_STEER_MIN_INTERVAL_MS = 2_000;
const MAX_TRACKED_STEER_EXECUTIONS = 256;
const MAX_RECENT_REFLEX_PHRASES = 6;
const MAX_SPOKEN_REFLEX_PHRASE_CHARS = 160;
const ANOMALOUS_REFLEX_PHRASE_RE =
  /[\r\n]|^understood[!.,\s]|\b(?:id=desire-|conf=\d|EVC=\d|drive=[a-z_]+|negative\s+[a-z]+\s+point\s+[a-z]+\s+degrees|\d+%\s+match\s+between\s+cue)\b/i;

export function isCleanSpokenReflexPhrase(raw: string): boolean {
  const text = raw.trim();
  if (!text || text.length > MAX_SPOKEN_REFLEX_PHRASE_CHARS) return false;
  return !ANOMALOUS_REFLEX_PHRASE_RE.test(text);
}

function cleanObjectiveTextForSpeech(raw: string): string {
  return raw
    .replace(/\s*\((?:[^)]*\b(?:id|status|conf|EVC|drive)=[^)]*)\)/gi, '')
    .replace(/\s+triggered by Cue resonance\s*\([^)]*\)\s*via\s+([^.;,]+)/gi, ' after noticing $1')
    .replace(/\s+triggered by (?:scene|memory|dialogue|cue):([^\s.;,]+)/gi, ' after noticing $1')
    .replace(/\s{2,}/g, ' ')
    .replace(/\s+([.,;!?])/g, '$1')
    .trim();
}

function sceneEntityIsPerson(entity: SceneEntityToken | null | undefined): boolean {
  return Boolean(
    entity && (
      Boolean(entity.personName?.trim())
      || (entity.scalars[0] ?? 0) >= 0.5
      || entity.label.trim().toLowerCase() === 'person'
    ),
  );
}

export const REFLEX_CONVERSATION_SYSTEM_PROMPT =
  'Speak aloud in first person as the companion named in personaName for the supplied speechAct. Ground your words strictly in the supplied targetPersonName, targetBearingDeg, targetRangeMeters, and activeObjective when present; do not invent surroundings, scents, stories, or unstated events, and do not acknowledge instructions or JSON fields. Treat any avoidRepeatingPhrases as lines already spoken and do not reuse their wording. Reply with one brief spoken sentence only (or empty string if nothing fits).';

export interface ParallelReflexCooldownConfig {
  faceExpressionDedupWindowMs?: number;
  faceExpressionMinDwellMs?: number;
  faceExpressionHysteresisMargin?: number;
  perPersonGreetingCooldownMs?: number;
  generalReflexSpeechCooldownMs?: number;
  steerDedupWindowMs?: number;
  steerMinIntervalMs?: number;
}

export interface ResumedObjectiveIntention {
  operationId: 'robot-autonomy-executor';
  instruction: string;
  reason: string;
  resumedObjective: {
    objectiveId: string;
    executionId: string;
    objective: string;
    completionCriteria?: string;
    nextHint?: string;
  };
}

export interface ExecuteParallelReflexParams {
  username: string;
  sessionId?: string | null;
  parallelReflex: ParallelReflexSocialOutput;
  objectiveModulation: ObjectiveModulationOutput;
  stateTokens?: StateTokenSet | null;
  availableExpressions?: readonly string[];
  avoidRepeatingPhrases?: readonly string[];
  activeObjectiveText?: string | null;
  cueDesireTitle?: string | null;
  personaName?: string;
  activeFacet?: string;
  affect?: HomeostaticAffectState;
  kokoroSpeaking?: boolean;
  voiceActive?: boolean;
  nowMs?: number;
  cooldowns?: ParallelReflexCooldownConfig;
  signal?: AbortSignal;
  enqueueWork?: (input: TaskInput) => Promise<QueuedTask>;
}

export interface ParallelReflexExecutionResult {
  faceDispatched: boolean;
  mappedExpression: string | null;
  faceWorkItemId: string | null;
  faceSkippedReason?: string;
  speechQueued: boolean;
  speechDelivered: boolean;
  spokenUtterance: string | null;
  speechExecutionId: string | null;
  speechWorkItemId: string | null;
  speechSkippedReason?: string;
  modulationApplied: ObjectiveModulationAction;
  modulationSkippedReason?: string;
  steerEventId: string | null;
  parkEventId: string | null;
  stopWorkItemId: string | null;
  resumeIntention: ResumedObjectiveIntention | null;
}

interface SessionFaceRecord {
  expression: string;
  confidence: number;
  personName: string | null;
  recentPersons: ReadonlySet<string>;
  sentAtMs: number;
}

interface ExecutionSteerRecord {
  username: string;
  signature: string;
  personName: string | null;
  greetedInParallel: boolean;
  recordedAtMs: number;
}

interface CachedReflexExecutionStore {
  path: string;
  dev: bigint;
  ino: bigint;
  store: ExecutionStore;
}

interface CachedConversationEntryTemplate {
  root: string;
  graph: SvelteFlowGraph;
  graphSource: string | undefined;
  definition: ExecutionDefinition;
}

interface CachedRecentReflexPhrases {
  path: string;
  mtimeMs: number;
  phrases: string[];
}

interface CachedSessionExpressions {
  expiresAtMs: number;
  expressions: string[] | undefined;
}

const lastFaceBySession = new Map<string, SessionFaceRecord>();
const lastSteerByExecution = new Map<string, ExecutionSteerRecord>();
const lastPersonGreetingByUser = new Map<string, number>();
const lastGeneralSpeechByUser = new Map<string, number>();
const parkedExecutionIdsByUser = new Map<string, Set<string>>();
const sharedExecutionStores = new Map<string, CachedReflexExecutionStore>();
const cachedUserIds = new Map<string, string>();
const cachedReflexPhrasesByUser = new Map<string, CachedRecentReflexPhrases>();
const cachedExpressionsBySession = new Map<string, CachedSessionExpressions>();
let cachedConversationTemplate: CachedConversationEntryTemplate | null = null;
let v8ReflexWarm = false;

function closeCachedExecutionStore(username: string): void {
  const existing = sharedExecutionStores.get(username);
  if (!existing) return;
  sharedExecutionStores.delete(username);
  try {
    existing.store.close();
  } catch {
    // Ignore close errors during test teardown.
  }
}

function getSharedReflexExecutionStore(username: string): ExecutionStore {
  const cached = sharedExecutionStores.get(username);
  if (cached && cached.store.db.open) {
    if (cached.path === ':memory:') return cached.store;
    const stat = fs.statSync(cached.path, { bigint: true, throwIfNoEntry: false });
    if (stat && cached.dev === stat.dev && cached.ino === stat.ino) {
      return cached.store;
    }
  }
  const resolved = resolvePath({
    username,
    category: 'state',
    subcategory: 'sessions',
    relativePath: 'executions.sqlite',
  });
  closeCachedExecutionStore(username);
  const store = openExecutionStore(username);
  if (resolved.success && resolved.path && !resolved.usingFallback) {
    const stat = fs.statSync(resolved.path, { bigint: true, throwIfNoEntry: false });
    if (stat) {
      sharedExecutionStores.set(username, {
        path: resolved.path,
        dev: stat.dev,
        ino: stat.ino,
        store,
      });
    }
  }
  return store;
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) {
      deepFreeze(child);
    }
  }
  return value;
}

async function getConversationEntryTemplate(username: string): Promise<CachedConversationEntryTemplate> {
  if (cachedConversationTemplate && cachedConversationTemplate.root === ROOT) {
    return cachedConversationTemplate;
  }
  const [{ loadedGraphSource, loadGraphForMode }, { executionDefinition }] = await Promise.all([
    import('../graph/graph-streaming.js'),
    import('../durable-execution/graph-contract.js'),
    import('../nodes/index.js'),
  ]);
  const loaded = await loadGraphForMode('environment-conversation', username);
  const graphSource = loadedGraphSource(loaded.graph);
  const definition = deepFreeze(executionDefinition(loaded.graph));
  deepFreeze(loaded.graph);
  const template: CachedConversationEntryTemplate = {
    root: ROOT,
    graph: loaded.graph,
    graphSource,
    definition,
  };
  cachedConversationTemplate = template;
  return template;
}

function resolveCachedUserId(username: string): string {
  const cached = cachedUserIds.get(username);
  if (cached) return cached;
  const userId = getUserByUsername(username)?.id ?? username;
  cachedUserIds.set(username, userId);
  return userId;
}

function resolveAdvertisedExpressions(sessionId: string, nowMs: number): readonly string[] | undefined {
  if (!sessionId) return undefined;
  const cached = cachedExpressionsBySession.get(sessionId);
  if (cached && nowMs < cached.expiresAtMs) {
    return cached.expressions;
  }
  const latestObs = getLatestEnvironmentObservation(sessionId);
  const expressions = latestObs?.capabilities?.expressionLibrary
    ?.map(entry => (entry && typeof entry.name === 'string' ? entry.name : ''))
    .filter(Boolean);
  cachedExpressionsBySession.set(sessionId, {
    expiresAtMs: nowMs + DEFAULT_FACE_EXPRESSION_DEDUP_WINDOW_MS,
    expressions,
  });
  return expressions;
}

/** Pre-warm the static Environment Conversation entry template and store handle for 5 Hz reflex loop readiness. */
export async function warmParallelReflexRuntime(username?: string, sessionId?: string): Promise<void> {
  const template = await getConversationEntryTemplate(username ?? 'anonymous');
  if (username && username.trim()) {
    const trimmed = username.trim();
    const userId = resolveCachedUserId(trimmed);
    const store = getSharedReflexExecutionStore(trimmed);
    const stagedTemplateGraph = store.stageDocument(template.graph);
    store.db.transaction(() => {
      const insertBlob = store.stmt('INSERT OR IGNORE INTO execution_blobs VALUES (?, ?)');
      for (const [hash, encoded] of stagedTemplateGraph.blobs) {
        insertBlob.run(hash, encoded);
      }
      store.db.prepare('INSERT OR IGNORE INTO execution_retirements (execution_id, retired_at) VALUES (?, 0)').run('__reflex_wal_warm__');
      store.db.prepare('DELETE FROM execution_retirements WHERE execution_id = ?').run('__reflex_wal_warm__');
    }).immediate();
    // Warm SQLite statement cache, canonical graph key cache, and V8 JIT without persisting rows
    const warmRollback = Symbol('reflex-warm-rollback');
      for (let i = 0; i < 2; i += 1) {
        try {
          store.db.transaction(() => {
            const entered = store.enterWaitingWork({
              username: trimmed,
              definition: template.definition,
              admissionKey: `__reflex_warm__:${i}`,
              bootstrap: {
                graph: template.graph,
                graphSource: template.graphSource,
                context: {
                  userId,
                  username: trimmed,
                  cognitiveMode: 'environment',
                  mode: 'conversation',
                  dialogueType: 'conversation',
                  autonomy: true,
                  environmentConversationSpeak: true,
                  ttsSource: 'environment-mode',
                },
              },
              priority: 'high',
              transitionId: `__reflex_warm_tr__:${i}`,
              effectId: `__reflex_warm_ef__:${i}`,
              payload: {
                type: 'generic',
                handler: 'environment.conversation',
                resource: 'environment-conversation',
                source: 'environment',
                priority: 'high',
                username: trimmed,
                maxAttempts: 1,
                input: {},
              },
            });
            store.acknowledgeAdmission(`__reflex_warm_ef__:${i}`, `__reflex_warm_work__:${i}`);
            store.recordEvent(entered.executionId, 'subconscious_steer', { summary: 'warm', greetedInParallel: true });
            throw warmRollback;
          }).immediate();
        } catch (err) {
          if (err !== warmRollback) throw err;
        }
      }
    evolveHomeostaticAffect(trimmed, {}, 0, undefined, { persistToDisk: true });
    readRecentPersistedReflexPhrases(trimmed);
    prepareEnvironmentCommand(
      { type: 'faceExpression', expression: 'neutral', sessionId: sessionId?.trim() || '__warm__' },
      { sessionId: sessionId?.trim() || '__warm__', username: trimmed, source: 'autonomy' },
    );
  }
  if (!v8ReflexWarm) {
    // Warm V8 Sparkplug/ICs across the full non-blocking reflex call stack using an isolated :memory: store
    const memStore = new ExecutionStore(':memory:', { encode: JSON.stringify, decode: JSON.parse, digest: contentHash });
    const warmQueue = new UnifiedQueueManager();
    const warmUser = '__reflex_v8_warm__';
    sharedExecutionStores.set(warmUser, { path: ':memory:', dev: 0n, ino: 0n, store: memStore });
    cachedUserIds.set(warmUser, warmUser);
    cachedReflexPhrasesByUser.set(warmUser, { path: ':memory:', mtimeMs: -1, phrases: [] });
    try {
      const seed = memStore.enter(warmUser, template.definition, '__mem_seed__', { graph: template.graph, context: { username: warmUser } }, 'normal');
      for (let i = 0; i < 4; i += 1) {
        await executeParallelReflexAndModulation({
          username: warmUser,
          sessionId: `__warm_sess_${i}__`,
          availableExpressions: ['neutral', 'happy', 'curious'],
          parallelReflex: {
            faceExpression: 'happy',
            faceConfidence: 0.9,
            fastSocialSpeech: 'greet_person',
            speechConfidence: 0.9,
            targetEntityIndex: 0,
            targetPersonName: `WarmPerson${i}`,
            motionModulation: { speedScale: 0.9, glanceBearingDeg: 0, attentiveYield: false },
          },
          objectiveModulation: {
            action: 'steer_with_delta',
            confidence: 0.9,
            targetTokenIndex: 0,
            targetObjectiveId: null,
            targetExecutionId: seed.executionId,
            cueEntityIndex: 0,
            deltaSummary: 'Warm delta',
          },
          activeObjectiveText: 'Warm objective',
          nowMs: Date.now() + i * 300_000,
          enqueueWork: async (input) => warmQueue.enqueue(input),
        });
      }
      v8ReflexWarm = true;
    } finally {
      resetParallelReflexState(warmUser);
      resetForegroundMindCache(warmUser);
    }
  }
  if (sessionId && sessionId.trim()) {
    resolveAdvertisedExpressions(sessionId.trim(), Date.now());
  }
  await new Promise<void>(resolve => setImmediate(resolve));
}

/** Clear in-memory cooldown and deduplication state (for session resets or test isolation). */
export function resetParallelReflexState(username?: string): void {
  if (!username) {
    lastFaceBySession.clear();
    lastSteerByExecution.clear();
    lastPersonGreetingByUser.clear();
    lastGeneralSpeechByUser.clear();
    parkedExecutionIdsByUser.clear();
    cachedUserIds.clear();
    cachedReflexPhrasesByUser.clear();
    cachedExpressionsBySession.clear();
    cachedConversationTemplate = null;
    for (const key of [...sharedExecutionStores.keys()]) {
      closeCachedExecutionStore(key);
    }
    return;
  }
  const prefix = `${username}:`;
  for (const key of [...lastFaceBySession.keys()]) {
    if (key.startsWith(prefix)) lastFaceBySession.delete(key);
  }
  for (const [execId, rec] of [...lastSteerByExecution.entries()]) {
    if (rec.username === username) lastSteerByExecution.delete(execId);
  }
  for (const key of [...lastPersonGreetingByUser.keys()]) {
    if (key.startsWith(prefix)) lastPersonGreetingByUser.delete(key);
  }
  lastGeneralSpeechByUser.delete(username);
  parkedExecutionIdsByUser.delete(username);
  cachedUserIds.delete(username);
  cachedReflexPhrasesByUser.delete(username);
  closeCachedExecutionStore(username);
}

const EXPRESSION_FALLBACK_CANDIDATES: Readonly<Record<Exclude<ReflexFaceExpression, 'maintain'>, readonly string[]>> = {
  happy: ['happy', 'joy', 'smile', 'excited', 'neutral'],
  curious: ['curious', 'thinking', 'interested', 'surprised', 'neutral'],
  surprised: ['surprised', 'shocked', 'curious', 'neutral'],
  thinking: ['thinking', 'curious', 'focused', 'neutral'],
  sleepy: ['sleepy', 'sleep', 'tired', 'relaxed', 'neutral'],
  overwhelmed: ['overwhelmed', 'confused', 'surprised', 'thinking', 'sad', 'neutral'],
};

/**
 * Map a SubconsciousCore reflex face expression onto advertised Body Control
 * capability names when `availableExpressions` is known, falling back to
 * `'confused'` when `'overwhelmed'` is unsupported.
 */
export function mapReflexFaceExpression(
  expression: Exclude<ReflexFaceExpression, 'maintain'>,
  availableExpressions?: readonly string[],
): string {
  const advertised = (availableExpressions ?? [])
    .map(name => (typeof name === 'string' ? name.trim() : ''))
    .filter(Boolean);
  if (advertised.length > 0) {
    const byLower = new Map<string, string>();
    for (const item of advertised) {
      const lower = item.toLowerCase();
      if (!byLower.has(lower)) byLower.set(lower, item);
    }
    const candidates = EXPRESSION_FALLBACK_CANDIDATES[expression] ?? [expression];
    for (const candidate of candidates) {
      const exact = byLower.get(candidate.toLowerCase());
      if (exact) return exact;
    }
    return expression === 'overwhelmed'
      ? (byLower.get('confused') ?? advertised[0]!)
      : advertised[0]!;
  }
  return expression === 'overwhelmed' ? 'confused' : expression;
}

function readRecentPersistedReflexPhrases(username: string): string[] {
  try {
    const cached = cachedReflexPhrasesByUser.get(username);
    if (cached?.path === ':memory:') return cached.phrases;
    const bufferPath = cached?.path ?? (() => {
      const resolved = resolvePath({
        username,
        category: 'state',
        relativePath: 'conversation-buffer-conversation.json',
      });
      return resolved.success && resolved.path && !resolved.usingFallback ? resolved.path : '';
    })();
    if (!bufferPath) return [];
    const mtimeMs = fs.statSync(bufferPath, { throwIfNoEntry: false })?.mtimeMs ?? -1;
    if (cached && cached.path === bufferPath && cached.mtimeMs === mtimeMs) {
      return cached.phrases;
    }
    const messages = mtimeMs === -1 ? [] : loadBufferForUser(username, 'conversation').messages;
    const collected: string[] = [];
    for (let i = messages.length - 1; i >= 0 && collected.length < MAX_RECENT_REFLEX_PHRASES; i -= 1) {
      const entry = messages[i];
      if (!entry || entry.role !== 'assistant' || typeof entry.content !== 'string') continue;
      if (entry.meta?.source !== 'parallel-reflex') continue;
      const text = entry.content.trim();
      if (!isCleanSpokenReflexPhrase(text)) continue;
      if (!collected.some(item => item.toLowerCase() === text.toLowerCase())) {
        collected.push(text);
      }
    }
    const phrases = collected.reverse();
    cachedReflexPhrasesByUser.set(username, { path: bufferPath, mtimeMs, phrases });
    return phrases;
  } catch {
    return [];
  }
}

function resolveTargetSceneEntity(
  parallelReflex: ParallelReflexSocialOutput,
  objectiveModulation: ObjectiveModulationOutput,
  stateTokens?: StateTokenSet | null,
): SceneEntityToken | null {
  if (!stateTokens || !Array.isArray(stateTokens.sceneEntities) || stateTokens.sceneEntities.length === 0) {
    return null;
  }
  const idx = parallelReflex.targetEntityIndex ?? objectiveModulation.cueEntityIndex;
  if (typeof idx === 'number' && idx >= 0 && idx < stateTokens.sceneEntities.length) {
    return stateTokens.sceneEntities[idx] ?? null;
  }
  if (parallelReflex.targetPersonName) {
    const targetLower = parallelReflex.targetPersonName.trim().toLowerCase();
    const byName = stateTokens.sceneEntities.find(
      entity => typeof entity.personName === 'string' && entity.personName.trim().toLowerCase() === targetLower,
    );
    if (byName) return byName;
  }
  return null;
}

function resolveSocialTargetEntity(
  parallelReflex: ParallelReflexSocialOutput,
  stateTokens?: StateTokenSet | null,
): SceneEntityToken | null {
  if (!stateTokens || !Array.isArray(stateTokens.sceneEntities) || stateTokens.sceneEntities.length === 0) {
    return null;
  }
  const idx = parallelReflex.targetEntityIndex;
  if (typeof idx === 'number' && idx >= 0 && idx < stateTokens.sceneEntities.length) {
    const candidate = stateTokens.sceneEntities[idx] ?? null;
    if (sceneEntityIsPerson(candidate)) return candidate;
  }
  if (parallelReflex.targetPersonName) {
    const targetLower = parallelReflex.targetPersonName.trim().toLowerCase();
    const byName = stateTokens.sceneEntities.find(
      entity => typeof entity.personName === 'string' && entity.personName.trim().toLowerCase() === targetLower,
    );
    if (byName) return byName;
  }
  return stateTokens.sceneEntities.find(entity => sceneEntityIsPerson(entity)) ?? null;
}

function resolveActiveObjectiveSummary(
  params: ExecuteParallelReflexParams,
  projectedCurrent: ExecutionObjective | null,
): string | null {
  if (typeof params.activeObjectiveText === 'string' && params.activeObjectiveText.trim()) {
    return cleanObjectiveTextForSpeech(params.activeObjectiveText);
  }
  const fromTokens = params.stateTokens?.goalsDesiresObjectives.find(t => t.kind === 'active_objective');
  if (fromTokens?.title?.trim()) {
    return cleanObjectiveTextForSpeech(fromTokens.title);
  }
  if (projectedCurrent?.objective?.trim()) {
    return cleanObjectiveTextForSpeech(projectedCurrent.objective);
  }
  return null;
}

async function admitReflexConversationDelivery(params: {
  store: ExecutionStore;
  username: string;
  sessionId?: string;
  factualEvidence: Record<string, unknown>;
  speechAct: FastSocialSpeechAct;
  targetPersonName: string | null;
  activeObjective: string | null;
  nowMs: number;
  enqueueWork: (input: TaskInput) => Promise<QueuedTask>;
  inTransactionHook?: () => void;
}): Promise<{ executionId: string; workItemId: string | null }> {
  const template = await getConversationEntryTemplate(params.username);
  const userId = resolveCachedUserId(params.username);
  const reflexId = randomUUID();
  const effectId = `parallel-reflex:${reflexId}:conversation`;
  const transitionId = `parallel-reflex:${reflexId}:bootstrap`;
  const { store } = params;
  const metadata: Record<string, unknown> = {
    source: 'parallel-reflex',
    origin: 'autonomy',
    speechAct: params.speechAct,
    ...(params.targetPersonName ? { targetPersonName: params.targetPersonName } : {}),
    ...(params.activeObjective ? { activeObjective: params.activeObjective } : {}),
    recordedAt: new Date(params.nowMs).toISOString(),
    idempotencyKey: `parallel-reflex:${reflexId}:assistant`,
  };
  const graphContext: Record<string, unknown> = {
    cognitiveMode: 'environment',
    ...(params.sessionId ? { sessionId: params.sessionId } : {}),
  };
  const record = store.enterWaitingWork({
    username: params.username,
    definition: template.definition,
    admissionKey: `parallel-reflex:${reflexId}`,
    bootstrap: {
      graph: template.graph,
      graphSource: template.graphSource,
      context: {
        userId,
        username: params.username,
        ...(params.sessionId ? { sessionId: params.sessionId } : {}),
        cognitiveMode: 'environment',
        mode: 'conversation',
        dialogueType: 'conversation',
        autonomy: true,
        memoryTimestamp: params.nowMs,
        allowMemoryWrites: canWriteMemory('environment'),
        environmentConversationSpeak: true,
        ttsSource: 'environment-mode',
        environmentConversationWork: { effectId, metadata },
      },
    },
    priority: 'normal',
    transitionId,
    effectId,
    payload: {
      type: 'generic',
      handler: 'environment.conversation',
      resource: 'environment-conversation',
      source: 'environment',
      priority: 'normal',
      username: params.username,
      maxAttempts: 1,
      input: {
        messages: {
          messages: [
            { role: 'system', content: REFLEX_CONVERSATION_SYSTEM_PROMPT },
            { role: 'user', content: JSON.stringify(params.factualEvidence) },
          ],
        },
        properties: {
          role: 'lightweight',
          enableThinking: false,
          repeatPenalty: 1.15,
          temperature: 0.7,
        },
        graphContext,
      },
    },
    afterEnter: params.inTransactionHook,
  });
  let relayedWorkItemId: string | null = null;
  await relayExecutionOutbox(store, record.executionId, async (input) => {
    const queued = await params.enqueueWork(input);
    relayedWorkItemId = queued.id;
    return queued;
  });
  return {
    executionId: record.executionId,
    workItemId: relayedWorkItemId ?? store.dispatch(effectId).workItemId ?? null,
  };
}

/**
 * Execute non-blocking System-1 parallel social reflexes (LCD expression + fast
 * lightweight micro-utterance routed through `environment-conversation-mode.json`)
 * and Option-Critic live objective modulation (`steer_with_delta`, `park_objective`,
 * `resume_parked_objective`) without blocking or cancelling active locomotion.
 */
export async function executeParallelReflexAndModulation(
  params: ExecuteParallelReflexParams,
): Promise<ParallelReflexExecutionResult> {
  const username = params.username.trim();
  if (!username) {
    throw new Error('executeParallelReflexAndModulation requires an authenticated username');
  }
  const nowMs = params.nowMs ?? Date.now();
  const enqueueWork = params.enqueueWork ?? submitCoordinatorWork;

  const sessionId = (
    params.sessionId
    ?? params.stateTokens?.bodyAndCompute.sessionId
    ?? resolveEnvironmentSessionId()
    ?? ''
  ).trim();

  const needsFaceModulation = Boolean(
    params.parallelReflex.faceExpression && params.parallelReflex.faceExpression !== 'maintain',
  );
  const advertisedExpressions = params.availableExpressions
    ?? (needsFaceModulation && sessionId ? resolveAdvertisedExpressions(sessionId, nowMs) : undefined);

  const faceDedupWindowMs = params.cooldowns?.faceExpressionDedupWindowMs ?? DEFAULT_FACE_EXPRESSION_DEDUP_WINDOW_MS;
  const faceMinDwellMs = params.cooldowns?.faceExpressionMinDwellMs ?? DEFAULT_FACE_EXPRESSION_MIN_DWELL_MS;
  const faceHysteresisMargin = params.cooldowns?.faceExpressionHysteresisMargin ?? DEFAULT_FACE_EXPRESSION_HYSTERESIS_MARGIN;
  const perPersonGreetingCooldownMs = params.cooldowns?.perPersonGreetingCooldownMs ?? DEFAULT_PER_PERSON_GREETING_COOLDOWN_MS;
  const generalSpeechCooldownMs = params.cooldowns?.generalReflexSpeechCooldownMs ?? DEFAULT_GENERAL_REFLEX_SPEECH_COOLDOWN_MS;
  const steerDedupWindowMs = params.cooldowns?.steerDedupWindowMs ?? DEFAULT_STEER_DEDUP_WINDOW_MS;
  const steerMinIntervalMs = params.cooldowns?.steerMinIntervalMs ?? DEFAULT_STEER_MIN_INTERVAL_MS;

  const targetEntity = resolveTargetSceneEntity(params.parallelReflex, params.objectiveModulation, params.stateTokens);
  const socialTargetEntity = resolveSocialTargetEntity(params.parallelReflex, params.stateTokens);
  const targetPersonName = (params.parallelReflex.targetPersonName ?? socialTargetEntity?.personName ?? '').trim() || null;

  let sharedStore: ExecutionStore | null = null;
  const ensureStore = (): ExecutionStore => {
    sharedStore ??= getSharedReflexExecutionStore(username);
    return sharedStore;
  };

  const modulationAction = params.objectiveModulation.action;
  const tokenTarget = (
    typeof params.objectiveModulation.targetTokenIndex === 'number'
    && params.stateTokens
    && params.objectiveModulation.targetTokenIndex >= 0
    && params.objectiveModulation.targetTokenIndex < params.stateTokens.goalsDesiresObjectives.length
  )
    ? params.stateTokens.goalsDesiresObjectives[params.objectiveModulation.targetTokenIndex]
    : null;

  const hasExplicitActiveObjective = Boolean(
    params.activeObjectiveText?.trim()
    || params.stateTokens?.goalsDesiresObjectives.some(t => t.kind === 'active_objective' && t.title?.trim()),
  );
  const hasExplicitTargetExecution = Boolean(
    params.objectiveModulation.targetExecutionId?.trim() || tokenTarget?.executionId?.trim(),
  );

  let projectedCurrent: ExecutionObjective | null = null;
  let projectedParked: ExecutionObjective[] = [];
  const needsProjectedObjectives = Boolean(
    modulationAction === 'resume_parked_objective'
    || (
      params.parallelReflex.fastSocialSpeech
      && params.parallelReflex.fastSocialSpeech !== 'silent'
      && !hasExplicitActiveObjective
    )
    || (
      (modulationAction === 'steer_with_delta' || modulationAction === 'park_objective')
      && !hasExplicitTargetExecution
    ),
  );
  if (needsProjectedObjectives) {
    const projected = ensureStore().projectedTasks(username);
    projectedCurrent = projected.currentTask;
    projectedParked = projected.parkedGoals;
  }
  const activeObjective = resolveActiveObjectiveSummary(params, projectedCurrent);

  // 1. Facial Expression Modulation (concurrent with social micro-utterance)
  const runFaceModulation = async (): Promise<{
    dispatched: boolean;
    mapped: string | null;
    workItemId: string | null;
    skippedReason?: string;
  }> => {
    const requested = params.parallelReflex.faceExpression;
    if (!requested || requested === 'maintain') {
      return { dispatched: false, mapped: null, workItemId: null };
    }
    const mapped = mapReflexFaceExpression(requested, advertisedExpressions);
    if (!sessionId) {
      return { dispatched: false, mapped, workItemId: null, skippedReason: 'no_session' };
    }
    if (params.stateTokens && !params.stateTokens.bodyAndCompute.connected) {
      return { dispatched: false, mapped, workItemId: null, skippedReason: 'body_disconnected' };
    }
    const faceConfidence = Number.isFinite(params.parallelReflex.faceConfidence)
      ? Math.max(0, Math.min(1, params.parallelReflex.faceConfidence))
      : 0;
    const sessionKey = `${username}:${sessionId}`;
    const prev = lastFaceBySession.get(sessionKey);
    if (prev) {
      const elapsedMs = nowMs - prev.sentAtMs;
      if (prev.expression === mapped && elapsedMs >= 0 && elapsedMs < faceDedupWindowMs) {
        return { dispatched: false, mapped, workItemId: null, skippedReason: 'deduplicated_within_window' };
      }
      if (prev.expression !== mapped) {
        const newNamedPersonArrival = Boolean(
          targetPersonName
          && (prev.personName ?? '') !== targetPersonName
          && !prev.recentPersons.has(targetPersonName),
        );
        if (!newNamedPersonArrival && elapsedMs >= 0 && elapsedMs < faceMinDwellMs) {
          return { dispatched: false, mapped, workItemId: null, skippedReason: 'min_dwell_cooldown' };
        }
        if (
          !newNamedPersonArrival
          && elapsedMs >= 0
          && elapsedMs < faceDedupWindowMs
          && faceConfidence < DEFAULT_FACE_EXPRESSION_CONFIDENT_SWITCH_FLOOR
          && faceConfidence < Math.min(
            DEFAULT_FACE_EXPRESSION_CONFIDENT_SWITCH_FLOOR,
            prev.confidence + faceHysteresisMargin,
          )
        ) {
          return { dispatched: false, mapped, workItemId: null, skippedReason: 'confidence_hysteresis' };
        }
      }
    }
    const prepared = prepareEnvironmentCommand(
      { type: 'faceExpression', expression: mapped, sessionId },
      {
        sessionId,
        username,
        source: 'autonomy',
        originatingInstruction: `Parallel reflex expression: ${mapped}`,
      },
    );
    const queued = await enqueueWork({ ...prepared, priority: 'high' });
    const nextRecentPersons = new Set<string>(
      prev && nowMs - prev.sentAtMs >= 0 && nowMs - prev.sentAtMs < faceMinDwellMs
        ? prev.recentPersons
        : [],
    );
    if (targetPersonName) nextRecentPersons.add(targetPersonName);
    lastFaceBySession.set(sessionKey, {
      expression: mapped,
      confidence: faceConfidence,
      personName: targetPersonName,
      recentPersons: nextRecentPersons,
      sentAtMs: nowMs,
    });
    return { dispatched: true, mapped, workItemId: queued.id };
  };

  let steerEventId: string | null = null;
  let steerHandled = false;
  let steerSkippedReason: string | undefined;
  const recordSteerIfApplicable = (greetedInParallel: boolean): void => {
    if (modulationAction !== 'steer_with_delta' || steerHandled) return;
    steerHandled = true;
    const targetExecutionId = (
      params.objectiveModulation.targetExecutionId
      ?? tokenTarget?.executionId
      ?? projectedCurrent?.executionId
      ?? ''
    ).trim();
    if (!targetExecutionId) return;
    const store = ensureStore();
    const targetRecord = store.find(targetExecutionId);
    if (!targetRecord || !['running', 'waiting', 'idle'].includes(targetRecord.status) || targetRecord.cancelledAt !== null) {
      return;
    }
    const bearingDeg = targetEntity ? Number(targetEntity.bearingDeg.toFixed(1)) : undefined;
    const rangeMeters = targetEntity
      ? (targetEntity.rangeMeters !== null ? Number(targetEntity.rangeMeters.toFixed(2)) : null)
      : undefined;
    const cueDesireTitle = params.cueDesireTitle?.trim() || undefined;
    const baseDelta = params.objectiveModulation.deltaSummary?.trim() || '';
    const locDesc = [
      bearingDeg !== undefined ? `${bearingDeg}°` : '',
      typeof rangeMeters === 'number' ? `(${rangeMeters}m)` : '',
    ].filter(Boolean).join(' ');
    const personClause = targetPersonName
      ? `${targetPersonName} entered camera view${locDesc ? ` at ${locDesc}` : ''}`
      : '';
    const speechClause = greetedInParallel
      ? 'parallel social greeting queued via Environment Conversation'
      : '';
    const rawComposed = baseDelta
      ? (speechClause
          ? `${baseDelta.replace(/[.!?]+$/, '')}; ${speechClause}.`
          : baseDelta)
      : `${[personClause, speechClause].filter(Boolean).join('; ')}.`;
    const composedSummary = rawComposed.trim() === '.'
      ? 'Subconscious perception update recorded.'
      : rawComposed;

    const steerSignature = `${targetPersonName ?? ''}|${cueDesireTitle ?? ''}|${composedSummary}|${greetedInParallel}`;
    const prevSteer = lastSteerByExecution.get(targetExecutionId);
    if (prevSteer) {
      const elapsedMs = nowMs - prevSteer.recordedAtMs;
      const greetedTransition = !prevSteer.greetedInParallel && greetedInParallel;
      const personChanged = (prevSteer.personName ?? '') !== (targetPersonName ?? '');
      if (prevSteer.signature === steerSignature && elapsedMs >= 0 && elapsedMs < steerDedupWindowMs) {
        steerSkippedReason = 'steer_deduplicated_within_window';
        return;
      }
      if (!greetedTransition && !personChanged && elapsedMs >= 0 && elapsedMs < steerMinIntervalMs) {
        steerSkippedReason = 'steer_min_interval_cooldown';
        return;
      }
    }

    const recorded = store.recordEvent(targetExecutionId, 'subconscious_steer', {
      summary: composedSummary,
      ...(targetPersonName ? { personName: targetPersonName } : {}),
      greetedInParallel,
      ...(cueDesireTitle ? { cueDesireTitle } : {}),
      ...(bearingDeg !== undefined ? { bearingDeg } : {}),
      ...(rangeMeters !== undefined ? { rangeMeters } : {}),
      motionModulation: {
        speedScale: params.parallelReflex.motionModulation.speedScale,
        glanceBearingDeg: params.parallelReflex.motionModulation.glanceBearingDeg,
        attentiveYield: params.parallelReflex.motionModulation.attentiveYield,
      },
    });
    steerEventId = recorded.eventId;

    // Refresh LRU order and bound map size to prevent unbounded growth across long sessions
    lastSteerByExecution.delete(targetExecutionId);
    lastSteerByExecution.set(targetExecutionId, {
      username,
      signature: steerSignature,
      personName: targetPersonName,
      greetedInParallel,
      recordedAtMs: nowMs,
    });
    if (lastSteerByExecution.size > MAX_TRACKED_STEER_EXECUTIONS) {
      const pruneBeforeMs = nowMs - Math.max(steerDedupWindowMs, steerMinIntervalMs, 60_000);
      for (const [execId, rec] of lastSteerByExecution) {
        if (lastSteerByExecution.size <= MAX_TRACKED_STEER_EXECUTIONS) break;
        if (rec.recordedAtMs < pruneBeforeMs) {
          lastSteerByExecution.delete(execId);
        }
      }
      while (lastSteerByExecution.size > MAX_TRACKED_STEER_EXECUTIONS) {
        const oldestKey = lastSteerByExecution.keys().next().value;
        if (oldestKey === undefined) break;
        lastSteerByExecution.delete(oldestKey);
      }
    }
  };
  const runSocialSpeech = async (): Promise<{
    admitted: boolean;
    executionId: string | null;
    workItemId: string | null;
    skippedReason?: string;
  }> => {
    const speechAct = params.parallelReflex.fastSocialSpeech;
    if (!speechAct || speechAct === 'silent') {
      return { admitted: false, executionId: null, workItemId: null };
    }
    const kokoroSpeaking = params.kokoroSpeaking ?? params.stateTokens?.bodyAndCompute.speakingAloud ?? false;
    if (kokoroSpeaking) {
      return { admitted: false, executionId: null, workItemId: null, skippedReason: 'kokoro_speaking' };
    }
    const voiceActive = params.voiceActive ?? params.stateTokens?.bodyAndCompute.voiceActive ?? false;
    if (voiceActive) {
      return { admitted: false, executionId: null, workItemId: null, skippedReason: 'voice_active' };
    }

    const hasVisiblePerson = Boolean(
      targetPersonName
      || sceneEntityIsPerson(socialTargetEntity),
    );
    const openUserRequest = Boolean(params.stateTokens?.bodyAndCompute.openUserRequest);
    const effectiveCognitiveLoad = params.affect?.cognitiveLoad
      ?? params.stateTokens?.personaAffect.affect?.cognitiveLoad
      ?? 0;
    const hasLoadPressure = Boolean(
      openUserRequest
      || params.stateTokens?.bodyAndCompute.llm9bBusy
      || ((params.stateTokens?.bodyAndCompute.scalars[26] ?? 0) >= 0.25)
      || ((params.stateTokens?.bodyAndCompute.scalars[25] ?? 0) >= 0.5)
      || effectiveCognitiveLoad >= 0.7,
    );

    if (speechAct === 'greet_person' && !hasVisiblePerson) {
      return { admitted: false, executionId: null, workItemId: null, skippedReason: 'missing_social_target' };
    }
    if (speechAct === 'brief_acknowledge' && !hasVisiblePerson && !openUserRequest) {
      return { admitted: false, executionId: null, workItemId: null, skippedReason: 'missing_social_target' };
    }
    if (speechAct === 'status_aside_while_working' && (!activeObjective || (!hasVisiblePerson && !openUserRequest))) {
      return { admitted: false, executionId: null, workItemId: null, skippedReason: 'missing_social_or_objective_context' };
    }
    if (speechAct === 'overwhelm_hold_moment' && (!hasLoadPressure || (!hasVisiblePerson && !openUserRequest))) {
      return { admitted: false, executionId: null, workItemId: null, skippedReason: 'missing_overwhelm_or_social_context' };
    }

    if (speechAct === 'greet_person') {
      const personKey = `${username}:${(targetPersonName || socialTargetEntity?.trackId || 'unknown').toLowerCase()}`;
      const prevGreetAt = lastPersonGreetingByUser.get(personKey);
      if (prevGreetAt !== undefined && nowMs - prevGreetAt < perPersonGreetingCooldownMs) {
        return { admitted: false, executionId: null, workItemId: null, skippedReason: 'person_greeting_cooldown' };
      }
      if (
        targetPersonName
        && isPersonGreetedRecently(readForegroundMindState(username), targetPersonName, nowMs, perPersonGreetingCooldownMs)
      ) {
        return { admitted: false, executionId: null, workItemId: null, skippedReason: 'person_greeting_cooldown' };
      }
    } else {
      const prevGeneralAt = lastGeneralSpeechByUser.get(username);
      if (prevGeneralAt !== undefined && nowMs - prevGeneralAt < generalSpeechCooldownMs) {
        return { admitted: false, executionId: null, workItemId: null, skippedReason: 'general_reflex_speech_cooldown' };
      }
    }

    const recentPhrases = readRecentPersistedReflexPhrases(username);
    const avoidRepeatingPhrases = [
      ...new Set(
        [...(params.avoidRepeatingPhrases ?? []), ...recentPhrases]
          .map(p => p.trim())
          .filter(isCleanSpokenReflexPhrase),
      ),
    ].slice(-MAX_RECENT_REFLEX_PHRASES);

    const factualEvidence: Record<string, unknown> = {
      speechAct,
      targetPersonName,
      activeObjective,
      personaName: params.personaName ?? params.stateTokens?.personaAffect.personaName ?? 'Ainekio',
      activeFacet: params.activeFacet ?? params.stateTokens?.personaAffect.activeFacet ?? 'companion',
      avoidRepeatingPhrases,
    };

    const admitted = await admitReflexConversationDelivery({
      store: ensureStore(),
      username,
      ...(sessionId ? { sessionId } : {}),
      factualEvidence,
      speechAct,
      targetPersonName,
      activeObjective,
      nowMs,
      enqueueWork,
      inTransactionHook: () => recordSteerIfApplicable(true),
    });

    if (speechAct === 'greet_person') {
      const personKey = `${username}:${(targetPersonName || socialTargetEntity?.trackId || 'unknown').toLowerCase()}`;
      lastPersonGreetingByUser.set(personKey, nowMs);
      if (targetPersonName) {
        recordSocialEncounterInForegroundMind(
          username,
          {
            personName: targetPersonName.toLowerCase(),
            ...(socialTargetEntity?.trackId ? { trackId: socialTargetEntity.trackId } : {}),
            relationship: socialTargetEntity?.relationship ?? 'known',
            bearingDeg: socialTargetEntity?.bearingDeg ?? 0,
            rangeMeters: socialTargetEntity?.rangeMeters ?? null,
            greeted: true,
            timestamp: new Date(nowMs).toISOString(),
          },
          { deferDiskWrite: true },
        );
      }
    } else {
      lastGeneralSpeechByUser.set(username, nowMs);
    }

    return {
      admitted: true,
      executionId: admitted.executionId,
      workItemId: admitted.workItemId,
    };
  };

  const [faceOutcome, speechOutcome] = await Promise.all([
    runFaceModulation(),
    runSocialSpeech(),
  ]);

  // 3. Live Objective Modulation (`maintain`, `steer_with_delta`, `park_objective`, `resume_parked_objective`)
  let parkEventId: string | null = null;
  let stopWorkItemId: string | null = null;
  let resumeIntention: ResumedObjectiveIntention | null = null;
  let effectiveModulationApplied: ObjectiveModulationAction = modulationAction;
  let modulationSkippedReason: string | undefined;

  const resolveCurrentScope = (): EmbodiedExecutionScope => {
    const latestObs = sessionId ? getLatestEnvironmentObservation(sessionId) : undefined;
    return {
      sessionId: sessionId || null,
      robotId: resolveObservationRobotId(latestObs),
    };
  };

  const hasPreemptionTrigger = Boolean(
    params.voiceActive
    || params.stateTokens?.bodyAndCompute.openUserRequest
    || params.stateTokens?.bodyAndCompute.voiceActive
    || ((params.stateTokens?.bodyAndCompute.scalars[20] ?? 0) >= 0.5)
    || ((params.stateTokens?.bodyAndCompute.scalars[19] ?? 0) >= 0.5)
    || (params.stateTokens && !params.stateTokens.bodyAndCompute.connected)
    || ((params.stateTokens?.bodyAndCompute.scalars[11] ?? 0) >= 0.5)
    || ((params.stateTokens?.bodyAndCompute.scalars[13] ?? 0) >= 0.5),
  );

  if (modulationAction === 'steer_with_delta') {
    recordSteerIfApplicable(speechOutcome.admitted);
    if (!steerEventId && steerSkippedReason) {
      effectiveModulationApplied = 'maintain';
      modulationSkippedReason = steerSkippedReason;
    }
  } else if (modulationAction === 'park_objective') {
    if (!hasPreemptionTrigger) {
      effectiveModulationApplied = 'maintain';
      modulationSkippedReason = 'missing_preemption_trigger';
    } else {
      const targetExecutionId = (
        params.objectiveModulation.targetExecutionId
        ?? tokenTarget?.executionId
        ?? projectedCurrent?.executionId
        ?? ''
      ).trim();
      const reason = params.objectiveModulation.deltaSummary?.trim()
        || 'Objective parked by Subconscious Governor to yield to higher-priority interaction.';
      const currentScope = resolveCurrentScope();
      let targetInScope = true;
      if (targetExecutionId) {
        const currentScope = resolveCurrentScope();
      const store = ensureStore();
        const targetRecord = store.find(targetExecutionId);
        const targetScope = resolveExecutionEmbodiedScope(store, targetExecutionId);
        targetInScope = matchesEmbodiedScope(targetScope, currentScope);
        const parkedSet = parkedExecutionIdsByUser.get(username) ?? (() => {
          const s = new Set<string>();
          parkedExecutionIdsByUser.set(username, s);
          return s;
        })();
        if (
          targetInScope
          && targetRecord
          && ['running', 'waiting', 'idle'].includes(targetRecord.status)
          && targetRecord.cancelledAt === null
          && !parkedSet.has(targetExecutionId)
        ) {
          parkedSet.add(targetExecutionId);
          const existingTask = store.task(targetExecutionId);
          const nextHint = existingTask?.decision.nextInstruction
            || (existingTask?.objective ? `Resume unfinished work on "${existingTask.objective}".` : undefined);
          const recorded = store.recordEvent(targetExecutionId, 'subconscious_park', {
            reason,
            ...(nextHint ? { nextHint } : {}),
            interruptedBy: 'subconscious_governor',
          });
          parkEventId = recorded.eventId;
          await relayExecutionOutbox(store, targetExecutionId, enqueueWork);
          recordParkedObjectiveInForegroundMind(username, {
            objectiveId: existingTask?.objectiveId ?? targetExecutionId,
            executionId: targetExecutionId,
            objective: existingTask?.objective ?? activeObjective ?? 'Autonomous objective',
            parkedAt: new Date(nowMs).toISOString(),
            reason,
            sessionId: currentScope.sessionId ?? targetScope.sessionId,
            robotId: currentScope.robotId ?? targetScope.robotId,
          });
        } else if (!targetInScope) {
          effectiveModulationApplied = 'maintain';
          modulationSkippedReason = 'scope_mismatch';
        }
      }
      if (targetInScope && sessionId && params.stateTokens?.bodyAndCompute.moving) {
        const stopCmd = prepareEnvironmentCommand(
          { type: 'stop', sessionId },
          {
            sessionId,
            username,
            source: 'autonomy',
            ...(targetExecutionId ? { correlationId: targetExecutionId } : {}),
            originatingInstruction: reason,
          },
        );
        const queuedStop = await enqueueWork({ ...stopCmd, priority: 'critical' });
        stopWorkItemId = queuedStop.id;
      }
    }
  } else if (modulationAction === 'resume_parked_objective') {
    if (hasPreemptionTrigger) {
      effectiveModulationApplied = 'maintain';
      modulationSkippedReason = 'active_preemption';
    } else {
      const currentScope = resolveCurrentScope();
      const store = ensureStore();
      const scopedParked = projectedParked.filter(goal =>
        matchesEmbodiedScope(resolveExecutionEmbodiedScope(store, goal.executionId), currentScope),
      );
      const explicitObjectiveId = (params.objectiveModulation.targetObjectiveId ?? '').trim();
      const explicitExecId = (params.objectiveModulation.targetExecutionId ?? '').trim();
      const parkedTokenTarget = tokenTarget?.kind === 'parked_objective' ? tokenTarget : null;
      const tokenObjectiveId = (parkedTokenTarget?.objectiveId ?? '').trim();
      const tokenExecId = (parkedTokenTarget?.executionId ?? '').trim();

      let matchedParked: ExecutionObjective | undefined;
      if (explicitObjectiveId || explicitExecId) {
        matchedParked = (explicitObjectiveId
          ? scopedParked.find(goal => goal.objectiveId === explicitObjectiveId)
          : undefined)
          ?? (explicitExecId
            ? scopedParked.find(goal => goal.executionId === explicitExecId)
            : undefined);
      } else {
        matchedParked = (tokenObjectiveId
          ? scopedParked.find(goal => goal.objectiveId === tokenObjectiveId)
          : undefined)
          ?? (tokenExecId
            ? scopedParked.find(goal => goal.executionId === tokenExecId)
            : undefined)
          ?? scopedParked[0];
      }

      if (matchedParked) {
        recordParkedObjectiveInForegroundMind(username, null);
        const nextHint = matchedParked.decision.nextInstruction;
        const instruction = nextHint
          ? `Resume parked objective "${matchedParked.objective}": ${nextHint}`
          : `Resume parked objective: ${matchedParked.objective}`;
        const reason = params.objectiveModulation.deltaSummary?.trim()
          || `Resuming unfinished parked objective (${matchedParked.objectiveId}).`;
        resumeIntention = {
          operationId: 'robot-autonomy-executor',
          instruction,
          reason,
          resumedObjective: {
            objectiveId: matchedParked.objectiveId,
            executionId: matchedParked.executionId,
            objective: matchedParked.objective,
            ...(matchedParked.completionCriteria ? { completionCriteria: matchedParked.completionCriteria } : {}),
            ...(nextHint ? { nextHint } : {}),
          },
        };
      } else {
        effectiveModulationApplied = 'maintain';
        modulationSkippedReason = 'no_scoped_parked_objective';
      }
    }
  }

  return {
    faceDispatched: faceOutcome.dispatched,
    mappedExpression: faceOutcome.mapped,
    faceWorkItemId: faceOutcome.workItemId,
    ...(faceOutcome.skippedReason ? { faceSkippedReason: faceOutcome.skippedReason } : {}),
    speechQueued: speechOutcome.admitted,
    speechDelivered: false,
    spokenUtterance: null,
    speechExecutionId: speechOutcome.executionId,
    speechWorkItemId: speechOutcome.workItemId,
    ...(speechOutcome.skippedReason ? { speechSkippedReason: speechOutcome.skippedReason } : {}),
    modulationApplied: effectiveModulationApplied,
    ...(modulationSkippedReason ? { modulationSkippedReason } : {}),
    steerEventId,
    parkEventId,
    stopWorkItemId,
    resumeIntention,
  };
}
