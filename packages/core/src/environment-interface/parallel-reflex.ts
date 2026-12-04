import { randomUUID } from 'node:crypto';
import { canWriteMemory } from '../cognitive-mode.js';
import { relayExecutionOutbox } from '../durable-execution/coordinator-outbox.js';
import { openExecutionStore } from '../durable-execution/storage.js';
import type { ExecutionObjective } from '../durable-execution/types.js';
import type { QueuedTask, TaskInput } from '../queue/types.js';
import { submitCoordinatorWork } from '../queue/work-submission.js';
import { getUserByUsername } from '../users.js';
import {
  getLatestEnvironmentObservation,
  prepareEnvironmentCommand,
  resolveEnvironmentSessionId,
} from './store.js';
import {
  isPersonGreetedRecently,
  readForegroundMindState,
  recordParkedObjectiveInForegroundMind,
  recordSocialEncounterInForegroundMind,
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
export const DEFAULT_PER_PERSON_GREETING_COOLDOWN_MS = 180_000;
export const DEFAULT_GENERAL_REFLEX_SPEECH_COOLDOWN_MS = 25_000;
const MAX_RECENT_REFLEX_PHRASES = 6;

export interface ParallelReflexCooldownConfig {
  faceExpressionDedupWindowMs?: number;
  perPersonGreetingCooldownMs?: number;
  generalReflexSpeechCooldownMs?: number;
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
  speechDelivered: boolean;
  spokenUtterance: string | null;
  speechExecutionId: string | null;
  speechSkippedReason?: string;
  modulationApplied: ObjectiveModulationAction;
  steerEventId: string | null;
  parkEventId: string | null;
  stopWorkItemId: string | null;
  resumeIntention: ResumedObjectiveIntention | null;
}

interface SessionFaceRecord {
  expression: string;
  sentAtMs: number;
}

const lastFaceBySession = new Map<string, SessionFaceRecord>();
const lastPersonGreetingByUser = new Map<string, number>();
const lastGeneralSpeechByUser = new Map<string, number>();
const recentReflexPhrasesByUser = new Map<string, string[]>();

/** Clear in-memory cooldown and deduplication state (for session resets or test isolation). */
export function resetParallelReflexState(username?: string): void {
  if (!username) {
    lastFaceBySession.clear();
    lastPersonGreetingByUser.clear();
    lastGeneralSpeechByUser.clear();
    recentReflexPhrasesByUser.clear();
    return;
  }
  const prefix = `${username}:`;
  for (const key of [...lastFaceBySession.keys()]) {
    if (key.startsWith(prefix)) lastFaceBySession.delete(key);
  }
  for (const key of [...lastPersonGreetingByUser.keys()]) {
    if (key.startsWith(prefix)) lastPersonGreetingByUser.delete(key);
  }
  lastGeneralSpeechByUser.delete(username);
  recentReflexPhrasesByUser.delete(username);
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

const REFLEX_SPEECH_SYSTEM_INSTRUCTION = [
  'Role: embodied_companion_reflex_utterance',
  'Return one natural spoken sentence (at most 18 words) grounded strictly in the supplied JSON evidence.',
  'Speak directly in first person as the companion without quotation marks, stage directions, or markdown.',
].join('\n');

function cleanMicroUtterance(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let text = raw
    .trim()
    .replace(/^["'`“”]+|["'`“”]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text || /^\[?\s*silent\s*\]?$/i.test(text)) return '';
  const words = text.split(' ').filter(Boolean);
  if (words.length > 18) {
    text = words.slice(0, 18).join(' ').replace(/[,;:-]+$/, '');
    if (!/[.!?]$/.test(text)) text += '.';
  }
  return text;
}

function recordRecentPhrase(username: string, phrase: string): void {
  const existing = recentReflexPhrasesByUser.get(username) ?? [];
  const deduped = [...existing.filter(item => item.toLowerCase() !== phrase.toLowerCase()), phrase];
  recentReflexPhrasesByUser.set(username, deduped.slice(-MAX_RECENT_REFLEX_PHRASES));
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

function resolveActiveObjectiveSummary(
  params: ExecuteParallelReflexParams,
  projectedCurrent: ExecutionObjective | null,
): string | null {
  if (typeof params.activeObjectiveText === 'string' && params.activeObjectiveText.trim()) {
    return params.activeObjectiveText.trim();
  }
  const fromTokens = params.stateTokens?.goalsDesiresObjectives.find(t => t.kind === 'active_objective');
  if (fromTokens?.title?.trim()) {
    return fromTokens.title.trim();
  }
  if (projectedCurrent?.objective?.trim()) {
    return projectedCurrent.objective.trim();
  }
  return null;
}

async function admitReflexConversationDelivery(params: {
  username: string;
  sessionId?: string;
  utterance: string;
  speechAct: FastSocialSpeechAct;
  targetPersonName: string | null;
  activeObjective: string | null;
  nowMs: number;
  enqueueWork: (input: TaskInput) => Promise<QueuedTask>;
}): Promise<string> {
  const [
    { loadGraphForMode, loadedGraphSource },
    { executionDefinition },
  ] = await Promise.all([
    import('../graph-streaming.js'),
    import('../durable-execution/graph-contract.js'),
  ]);
  const loaded = await loadGraphForMode('environment-conversation', params.username);
  const user = getUserByUsername(params.username);
  const reflexId = randomUUID();
  const store = openExecutionStore(params.username);
  try {
    const metadata: Record<string, unknown> = {
      source: 'parallel-reflex',
      origin: 'autonomy',
      speechAct: params.speechAct,
      ...(params.targetPersonName ? { targetPersonName: params.targetPersonName } : {}),
      ...(params.activeObjective ? { activeObjective: params.activeObjective } : {}),
      recordedAt: new Date(params.nowMs).toISOString(),
      idempotencyKey: `parallel-reflex:${reflexId}:assistant`,
    };
    const record = store.enter(
      params.username,
      executionDefinition(loaded.graph),
      `parallel-reflex:${reflexId}`,
      {
        graph: loaded.graph,
        graphSource: loadedGraphSource(loaded.graph),
        context: {
          userId: user?.id ?? params.username,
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
          environmentConversationResponse: params.utterance,
          environmentConversationMetadata: metadata,
        },
      },
      'high',
    );
    store.requestRecovery(record.executionId);
    await relayExecutionOutbox(store, record.executionId, params.enqueueWork);
    return record.executionId;
  } finally {
    store.close();
  }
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
  const signal = params.signal ?? new AbortController().signal;
  const enqueueWork = params.enqueueWork ?? submitCoordinatorWork;

  const sessionId = (
    params.sessionId
    ?? params.stateTokens?.bodyAndCompute.sessionId
    ?? resolveEnvironmentSessionId()
    ?? ''
  ).trim();

  const latestObs = sessionId ? getLatestEnvironmentObservation(sessionId) : null;
  const advertisedExpressions = params.availableExpressions
    ?? latestObs?.capabilities?.expressionLibrary
      ?.map(entry => (entry && typeof entry.name === 'string' ? entry.name : ''))
      .filter(Boolean);

  const faceDedupWindowMs = params.cooldowns?.faceExpressionDedupWindowMs ?? DEFAULT_FACE_EXPRESSION_DEDUP_WINDOW_MS;
  const perPersonGreetingCooldownMs = params.cooldowns?.perPersonGreetingCooldownMs ?? DEFAULT_PER_PERSON_GREETING_COOLDOWN_MS;
  const generalSpeechCooldownMs = params.cooldowns?.generalReflexSpeechCooldownMs ?? DEFAULT_GENERAL_REFLEX_SPEECH_COOLDOWN_MS;

  const targetEntity = resolveTargetSceneEntity(params.parallelReflex, params.objectiveModulation, params.stateTokens);
  const targetPersonName = (params.parallelReflex.targetPersonName ?? targetEntity?.personName ?? '').trim() || null;

  let projectedCurrent: ExecutionObjective | null = null;
  let projectedParked: ExecutionObjective[] = [];
  const needsProjectedObjectives = Boolean(
    (params.parallelReflex.fastSocialSpeech && params.parallelReflex.fastSocialSpeech !== 'silent')
    || (params.objectiveModulation.action && params.objectiveModulation.action !== 'maintain'),
  );
  if (needsProjectedObjectives) {
    const store = openExecutionStore(username);
    try {
      const projected = store.projectedTasks(username);
      projectedCurrent = projected.currentTask;
      projectedParked = projected.parkedGoals;
    } finally {
      store.close();
    }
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
    const sessionKey = `${username}:${sessionId}`;
    const prev = lastFaceBySession.get(sessionKey);
    if (prev && prev.expression === mapped && nowMs - prev.sentAtMs < faceDedupWindowMs) {
      return { dispatched: false, mapped, workItemId: null, skippedReason: 'deduplicated_within_window' };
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
    lastFaceBySession.set(sessionKey, { expression: mapped, sentAtMs: nowMs });
    return { dispatched: true, mapped, workItemId: queued.id };
  };

  // 2. Fast Non-Blocking Social Speech (< 150 ms lightweight model -> environment-conversation-mode.json)
  const runSocialSpeech = async (): Promise<{
    delivered: boolean;
    utterance: string | null;
    executionId: string | null;
    skippedReason?: string;
  }> => {
    const speechAct = params.parallelReflex.fastSocialSpeech;
    if (!speechAct || speechAct === 'silent') {
      return { delivered: false, utterance: null, executionId: null };
    }
    const kokoroSpeaking = params.kokoroSpeaking ?? params.stateTokens?.bodyAndCompute.speakingAloud ?? false;
    if (kokoroSpeaking) {
      return { delivered: false, utterance: null, executionId: null, skippedReason: 'kokoro_speaking' };
    }
    const voiceActive = params.voiceActive ?? params.stateTokens?.bodyAndCompute.voiceActive ?? false;
    if (voiceActive) {
      return { delivered: false, utterance: null, executionId: null, skippedReason: 'voice_active' };
    }

    if (speechAct === 'greet_person') {
      const personKey = `${username}:${(targetPersonName || targetEntity?.trackId || 'unknown').toLowerCase()}`;
      const prevGreetAt = lastPersonGreetingByUser.get(personKey);
      if (prevGreetAt !== undefined && nowMs - prevGreetAt < perPersonGreetingCooldownMs) {
        return { delivered: false, utterance: null, executionId: null, skippedReason: 'person_greeting_cooldown' };
      }
      if (
        targetPersonName
        && isPersonGreetedRecently(readForegroundMindState(username), targetPersonName, nowMs, perPersonGreetingCooldownMs)
      ) {
        return { delivered: false, utterance: null, executionId: null, skippedReason: 'person_greeting_cooldown' };
      }
    } else {
      const prevGeneralAt = lastGeneralSpeechByUser.get(username);
      if (prevGeneralAt !== undefined && nowMs - prevGeneralAt < generalSpeechCooldownMs) {
        return { delivered: false, utterance: null, executionId: null, skippedReason: 'general_reflex_speech_cooldown' };
      }
    }

    const recentPhrases = recentReflexPhrasesByUser.get(username) ?? [];
    const avoidRepeatingPhrases = [
      ...new Set([...(params.avoidRepeatingPhrases ?? []), ...recentPhrases].map(p => p.trim()).filter(Boolean)),
    ].slice(-MAX_RECENT_REFLEX_PHRASES);

    const factualEvidence = {
      speechAct,
      targetPersonName,
      activeObjective,
      personaName: params.personaName ?? params.stateTokens?.personaAffect.personaName ?? 'Ainekio',
      activeFacet: params.activeFacet ?? params.stateTokens?.personaAffect.activeFacet ?? 'companion',
      affect: params.affect ?? params.stateTokens?.personaAffect.affect ?? null,
      avoidRepeatingPhrases,
      ...(targetEntity
        ? {
            targetBearingDeg: Number(targetEntity.bearingDeg.toFixed(1)),
            targetRangeMeters: targetEntity.rangeMeters !== null ? Number(targetEntity.rangeMeters.toFixed(2)) : null,
          }
        : {}),
    };

    const { runEnvironmentConversationWork } = await import('./conversation.js');
    const generated = await runEnvironmentConversationWork(
      {
        messages: {
          messages: [
            { role: 'system', content: REFLEX_SPEECH_SYSTEM_INSTRUCTION },
            { role: 'user', content: JSON.stringify(factualEvidence) },
          ],
        },
        properties: {
          role: 'lightweight',
          enableThinking: false,
          maxTokens: 60,
          temperature: 0.7,
          repeatPenalty: 1.15,
        },
        graphContext: {
          cognitiveMode: 'environment',
          ...(sessionId ? { sessionId } : {}),
        },
      },
      username,
      signal,
    );

    const utterance = cleanMicroUtterance(generated?.response);
    if (!utterance) {
      return { delivered: false, utterance: null, executionId: null, skippedReason: 'empty_utterance' };
    }

    const speechExecutionId = await admitReflexConversationDelivery({
      username,
      ...(sessionId ? { sessionId } : {}),
      utterance,
      speechAct,
      targetPersonName,
      activeObjective,
      nowMs,
      enqueueWork,
    });

    if (speechAct === 'greet_person') {
      const personKey = `${username}:${(targetPersonName || targetEntity?.trackId || 'unknown').toLowerCase()}`;
      lastPersonGreetingByUser.set(personKey, nowMs);
      if (targetPersonName) {
        recordSocialEncounterInForegroundMind(username, {
          personName: targetPersonName.toLowerCase(),
          ...(targetEntity?.trackId ? { trackId: targetEntity.trackId } : {}),
          relationship: targetEntity?.relationship ?? 'known',
          bearingDeg: targetEntity?.bearingDeg ?? 0,
          rangeMeters: targetEntity?.rangeMeters ?? null,
          greeted: true,
          timestamp: new Date(nowMs).toISOString(),
        });
      }
    } else {
      lastGeneralSpeechByUser.set(username, nowMs);
    }
    recordRecentPhrase(username, utterance);

    return {
      delivered: true,
      utterance,
      executionId: speechExecutionId,
    };
  };

  const [faceOutcome, speechOutcome] = await Promise.all([
    runFaceModulation(),
    runSocialSpeech(),
  ]);

  // 3. Live Objective Modulation (`maintain`, `steer_with_delta`, `park_objective`, `resume_parked_objective`)
  const modulationAction = params.objectiveModulation.action;
  let steerEventId: string | null = null;
  let parkEventId: string | null = null;
  let stopWorkItemId: string | null = null;
  let resumeIntention: ResumedObjectiveIntention | null = null;

  const tokenTarget = (
    typeof params.objectiveModulation.targetTokenIndex === 'number'
    && params.stateTokens
    && params.objectiveModulation.targetTokenIndex >= 0
    && params.objectiveModulation.targetTokenIndex < params.stateTokens.goalsDesiresObjectives.length
  )
    ? params.stateTokens.goalsDesiresObjectives[params.objectiveModulation.targetTokenIndex]
    : null;

  if (modulationAction === 'steer_with_delta') {
    const targetExecutionId = (
      params.objectiveModulation.targetExecutionId
      ?? tokenTarget?.executionId
      ?? projectedCurrent?.executionId
      ?? ''
    ).trim();
    if (targetExecutionId) {
      const store = openExecutionStore(username);
      try {
        const targetRecord = store.find(targetExecutionId);
        if (targetRecord && ['running', 'waiting', 'idle'].includes(targetRecord.status) && targetRecord.cancelledAt === null) {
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
          const speechClause = speechOutcome.delivered && speechOutcome.utterance
            ? `parallel greeting ('${speechOutcome.utterance}') was already spoken aloud`
            : '';
          const rawComposed = baseDelta
            ? (speechClause && !baseDelta.includes(speechOutcome.utterance!)
                ? `${baseDelta.replace(/[.!?]+$/, '')}; ${speechClause}.`
                : baseDelta)
            : `${[personClause, speechClause].filter(Boolean).join('; ')}.`;
          const composedSummary = rawComposed.trim() === '.'
            ? 'Subconscious perception update recorded.'
            : rawComposed;

          const recorded = store.recordEvent(targetExecutionId, 'subconscious_steer', {
            summary: composedSummary,
            ...(targetPersonName ? { personName: targetPersonName } : {}),
            greetedInParallel: speechOutcome.delivered,
            ...(speechOutcome.utterance ? { spokenUtterance: speechOutcome.utterance } : {}),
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
        }
      } finally {
        store.close();
      }
    }
  } else if (modulationAction === 'park_objective') {
    const targetExecutionId = (
      params.objectiveModulation.targetExecutionId
      ?? tokenTarget?.executionId
      ?? projectedCurrent?.executionId
      ?? ''
    ).trim();
    const reason = params.objectiveModulation.deltaSummary?.trim()
      || 'Objective parked by Subconscious Governor to yield to higher-priority interaction.';
    if (targetExecutionId) {
      const store = openExecutionStore(username);
      try {
        const targetRecord = store.find(targetExecutionId);
        if (targetRecord && ['running', 'waiting', 'idle'].includes(targetRecord.status) && targetRecord.cancelledAt === null) {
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
          });
        }
      } finally {
        store.close();
      }
    }
    if (sessionId && params.stateTokens?.bodyAndCompute.moving) {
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
  } else if (modulationAction === 'resume_parked_objective') {
    const requestedObjectiveId = (
      params.objectiveModulation.targetObjectiveId
      ?? tokenTarget?.objectiveId
      ?? ''
    ).trim();
    const requestedExecId = (
      params.objectiveModulation.targetExecutionId
      ?? tokenTarget?.executionId
      ?? ''
    ).trim();
    const matchedParked = (
      (requestedObjectiveId
        ? projectedParked.find(goal => goal.objectiveId === requestedObjectiveId)
        : undefined)
      ?? (requestedExecId
        ? projectedParked.find(goal => goal.executionId === requestedExecId)
        : undefined)
      ?? projectedParked[0]
    );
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
    }
  }

  return {
    faceDispatched: faceOutcome.dispatched,
    mappedExpression: faceOutcome.mapped,
    faceWorkItemId: faceOutcome.workItemId,
    ...(faceOutcome.skippedReason ? { faceSkippedReason: faceOutcome.skippedReason } : {}),
    speechDelivered: speechOutcome.delivered,
    spokenUtterance: speechOutcome.utterance,
    speechExecutionId: speechOutcome.executionId,
    ...(speechOutcome.skippedReason ? { speechSkippedReason: speechOutcome.skippedReason } : {}),
    modulationApplied: modulationAction,
    steerEventId,
    parkEventId,
    stopWorkItemId,
    resumeIntention,
  };
}
