/**
 * Shared Continuous `ForegroundMindState` Owner (`<profile>/state/foreground-mind.json`)
 *
 * Maintains one connected train of consciousness across `SubconsciousCore`,
 * `Environment Mode`, `Reflector`, `Train of Thought`, `Dreamer`, `Mood`,
 * and `Desire Agent` via in-memory caching, atomic profile persistence, and
 * `eventBus` notifications.
 */

import fs from 'node:fs';
import { loadBufferForUser } from '../buffers/conversation-buffer.js';
import { ENCRYPTED_EXTENSION } from '../security/encryption.js';
import { getActiveFacet } from '../auth/identity.js';
import { eventBus } from '../infrastructure/event-bus/client.js';
import { scanEpisodicMemoryRecords } from '../memory/memory.js';
import { getProfilePaths } from '../storage/paths.js';
import { registerForegroundMindHooks } from '../queue/runtime-hooks.js';
import { storageClient } from '../storage/storage-client.js';
import type { ExecutionStore } from '../durable-execution/store.js';
import type { EnvironmentObservation } from '../environment-interface/types.js';
import { isImplausibleCompanionAffordanceLabel, sanitizePlausibleSceneSummary } from '../types/environment.js';
import type {
  CueRecalledDesire, ForegroundEnvironmentContext,
  ForegroundHumanPresenceState, ForegroundMindState, ForegroundShortTermGoalOutcome,
  ForegroundSocialEncounter, HomeostaticAffectState,
} from './types.js';

export interface EmbodiedExecutionScope {
  sessionId: string | null; robotId: string | null; environmentId?: string | null; isSimulated?: boolean;
}
export interface EmbodiedBodyProvenance {
  robotId?: string; environmentSessionId?: string; environmentId?: string; isSimulated: boolean;
}
type ScopedForegroundMindState = ForegroundMindState & { activeInnerThreadScope?: EmbodiedExecutionScope | null };

export function resolveObservationRobotId(
  observation?: Pick<EnvironmentObservation, 'state'> | null,
): string | null {
  const body = observation?.state?.body;
  if (body && typeof body === 'object' && !Array.isArray(body)) {
    const raw = (body as Record<string, unknown>).robotId;
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  }
  const gateway = (observation?.state as Record<string, unknown> | undefined)?.gateway;
  if (gateway && typeof gateway === 'object' && !Array.isArray(gateway)) {
    const robots = (gateway as Record<string, unknown>).robots;
    if (robots && typeof robots === 'object' && !Array.isArray(robots)) {
      const entries = Object.entries(robots as Record<string, unknown>).filter(
        ([k]) => Boolean(k.trim()) && !UNSAFE_KEYS.has(k),
      );
      const online = entries.filter(([, v]) =>
        Boolean(v && typeof v === 'object' && (v as Record<string, unknown>).connection_state === 'online'),
      );
      if (online.length === 1) return online[0]![0].trim();
      if (entries.length === 1) return entries[0]![0].trim();
    }
  }
  return null;
}

export function resolveExecutionEmbodiedScope(
  store: Pick<ExecutionStore, 'entryOrNull'> | null | undefined,
  executionId?: string | null,
): EmbodiedExecutionScope {
  const execId = typeof executionId === 'string' ? executionId.trim() : '';
  if (!store || !execId) return { sessionId: null, robotId: null };
  try {
    const rawSession = store.entryOrNull(execId, ['context', 'sessionId'])
      ?? store.entryOrNull(execId, ['context', 'robotOperatorContext', 'sessionId'])
      ?? store.entryOrNull(execId, ['context', 'environmentObservation', 'sessionId']);
    const rawRobotId = store.entryOrNull(execId, ['context', 'environmentObservation', 'state', 'body', 'robotId']);
    return {
      sessionId: typeof rawSession === 'string' && rawSession.trim() ? rawSession.trim() : null,
      robotId: typeof rawRobotId === 'string' && rawRobotId.trim() ? rawRobotId.trim() : null,
    };
  } catch {
    return { sessionId: null, robotId: null };
  }
}

export function matchesEmbodiedScope(
  target: EmbodiedExecutionScope,
  current: EmbodiedExecutionScope,
): boolean {
  if (target.sessionId && current.sessionId && target.sessionId !== current.sessionId) return false;
  if (target.robotId && current.robotId && target.robotId !== current.robotId) return false;
  if (target.environmentId && current.environmentId && target.environmentId !== current.environmentId) return false;
  if (typeof target.isSimulated === 'boolean' && typeof current.isSimulated === 'boolean' && target.isSimulated !== current.isSimulated) {
    return false;
  }
  return true;
}

function sanitizeEmbodiedScope(raw: unknown): EmbodiedExecutionScope | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const sessionId = typeof rec.sessionId === 'string' && rec.sessionId.trim()
    ? rec.sessionId.trim()
    : (typeof rec.environmentSessionId === 'string' && rec.environmentSessionId.trim()
      ? rec.environmentSessionId.trim()
      : null);
  const robotId = typeof rec.robotId === 'string' && rec.robotId.trim() ? rec.robotId.trim() : null;
  const environmentId = typeof rec.environmentId === 'string' && rec.environmentId.trim() ? rec.environmentId.trim() : null;
  const isSimulated = typeof rec.isSimulated === 'boolean' ? rec.isSimulated : undefined;
  if (!sessionId && !robotId && !environmentId && isSimulated === undefined) return null;
  return {
    sessionId,
    robotId,
    ...(environmentId ? { environmentId } : {}),
    ...(isSimulated !== undefined ? { isSimulated } : {}),
  };
}

const OPERATIONAL_STATUS_DIALOGUE_SOURCES = new Set([
  'robot-autonomy-controller', 'agency-system', 'desire-planner', 'desire-executor',
  'desire-thought', 'curator', 'organizer', 'environment-training-curator',
]);
const OPERATIONAL_STATUS_AGENT_IDS = new Set([
  'robot-autonomy-controller', 'desire-generator', 'desire-planner', 'desire-executor',
  'curator', 'organizer', 'environment-training-curator',
]);
const OPERATIONAL_STATUS_META_TYPES = new Set([
  'desire_generation', 'desire_plan_review', 'desire_execution_status', 'desire_checkin_start',
  'desire_checkin', 'desire_outcome_review', 'desire_thought', 'autonomy_intention', 'autonomy_dispatch',
]);
const OPERATIONAL_STATUS_TAGS = new Set([
  'autonomy-intention', 'autonomy-dispatch', 'agency', 'desire-generation', 'desire-thought',
]);

const OPERATIONAL_STATUS_TEXT_PATTERNS: readonly RegExp[] = [
  /^Desire Agent reviewed\s+\d+\s+new evidence items:/i,
  /Pending work is tracked by Agency;\s*only an approved plan may execute\.?$/i,
  /^Intention:\s+[\s\S]*\bReason:\s*SubconsciousCore\b/i,
  /^Intention:\s+(?:Pursue cue-recalled desire|Nurture and evaluate desire|Full Auto (?:curiosity wakeup|social check-in|wakeup):|Explore one genuine self-directed question in private inner dialogue|Drift through a calm waking daydream|Formulate one concise, natural text-only conversational question|Follow an associative private train of thought|Assess current companion mood and persona facet|Internal attention shift\s*\(drive:|Autonomous state snapshot\s*\()/i,
  /^Internal attention shift\s*\(drive:/i,
  /^Autonomous state snapshot\s*\(/i,
  /^Nurture and evaluate desire\s+"[^"]+"\s+against current context\.?$/i,
  /^Full Auto (?:curiosity wakeup|social check-in|wakeup):\s+/i,
  /^(?:📚\s*)?Curated\s+\d+\s+memories\b/i,
  /^(?:🗂️?\s*)?Organized\s+\d+\s+memories\b/i,
];

/**
 * Identifies operational Agency batch summaries and raw controller dispatch logs
 * when structured metadata is unavailable (such as persisted `foreground-mind.json`
 * `activeInnerThread` / `recentReflection.summary` strings).
 */
export function isOperationalStatusSummaryText(raw?: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const normalized = raw
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\[Inner thought(?:\s*-\s*[^\]]+)?\]:\s*/i, '');
  if (!normalized) return false;
  return OPERATIONAL_STATUS_TEXT_PATTERNS.some(pattern => pattern.test(normalized));
}

/**
 * Identifies operational controller dispatch logs and Agency lifecycle audit summaries
 * using their structured producer metadata (and optional text summary) so they remain
 * in audit/UI feeds without masquerading as cognitive companion reflections in
 * `ForegroundMindState` or `StateTokenSet`.
 */
export function isOperationalStatusInnerEntry(
  meta?: Record<string, unknown> | null,
  content?: unknown,
): boolean {
  if (content !== undefined && isOperationalStatusSummaryText(content)) return true;
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return false;
  if (meta.agency === true) return true;
  if (meta.plannerDecision !== undefined || meta.salienceTrace !== undefined) return true;

  const dialogueSource = typeof meta.dialogueSource === 'string' ? meta.dialogueSource.trim().toLowerCase() : '';
  if (dialogueSource && OPERATIONAL_STATUS_DIALOGUE_SOURCES.has(dialogueSource)) return true;

  const agentId = typeof meta.agentId === 'string' ? meta.agentId.trim().toLowerCase() : '';
  if (agentId && OPERATIONAL_STATUS_AGENT_IDS.has(agentId)) return true;

  const source = typeof meta.source === 'string' ? meta.source.trim().toLowerCase() : '';
  if (source && OPERATIONAL_STATUS_AGENT_IDS.has(source)) return true;

  const metaType = typeof meta.type === 'string' ? meta.type.trim().toLowerCase() : '';
  if (metaType && OPERATIONAL_STATUS_META_TYPES.has(metaType)) return true;

  if (Array.isArray(meta.tags)) {
    for (const rawTag of meta.tags) {
      if (typeof rawTag === 'string' && OPERATIONAL_STATUS_TAGS.has(rawTag.trim().toLowerCase())) {
        return true;
      }
    }
  }
  return false;
}

const FOREGROUND_MIND_FILENAME = 'foreground-mind.json';
const HOMEOSTATIC_TAU_SECONDS = 300; // 5-minute smooth relaxation horizon toward calm baseline
const MAX_RECENT_ENCOUNTERS = 32;
const MAX_CUE_RECALLED_DESIRES = 12;
const MAX_RECENT_SHORT_TERM_OUTCOMES = 6;
const MAX_SUMMARY_CHARS = 480;
export const DEFAULT_SOCIAL_GREETING_COOLDOWN_MS = 180_000;
export const ENVIRONMENT_TRANSITION_WINDOW_MS = 300_000;
export const OVERNIGHT_DREAM_RESIDUE_MS = 18 * 3_600_000;
export const DAYDREAM_RESIDUE_MS = 4 * 3_600_000;

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const DEFAULT_HOMEOSTATIC_AFFECT: Readonly<HomeostaticAffectState> = Object.freeze({
  valence: 0.1,
  arousal: 0.35,
  socialWarmth: 0.5,
  curiosityDrive: 0.5,
  restlessness: 0.2,
  cognitiveLoad: 0.1,
});

interface CachedForegroundMindEntry {
  state: ScopedForegroundMindState;
  diskMtimeMs?: number;
}

const foregroundMindCache = new Map<string, CachedForegroundMindEntry>();
const pendingDiskFlushes = new Map<string, NodeJS.Immediate>();

function flushForegroundMindToDisk(key: string): void {
  pendingDiskFlushes.delete(key);
  if (key === 'anonymous') return;
  const current = foregroundMindCache.get(key);
  if (!current) return;
  try {
    const writeResult = storageClient.writeSync({
      username: key,
      category: 'state',
      relativePath: FOREGROUND_MIND_FILENAME,
      data: JSON.stringify(current.state, null, 2),
      encoding: 'utf8',
      mode: 0o600,
    });
    if (writeResult.success && writeResult.path) {
      const latest = foregroundMindCache.get(key);
      if (latest) {
        latest.diskMtimeMs = fs.statSync(writeResult.path, { throwIfNoEntry: false })?.mtimeMs;
      }
    }
  } catch {
    // Fall back gracefully to in-memory cache when profile is locked or read-only.
  }
}

function clamp(val: number, min: number, max: number): number {
  return !Number.isFinite(val) ? min : Math.max(min, Math.min(max, val));
}
function clamp01(val: number): number { return clamp(val, 0, 1); }

function compactSummary(raw: unknown, maxChars = MAX_SUMMARY_CHARS): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, ' ').replace(/<\/?think>/gi, ' ').replace(/\s+/g, ' ').trim();
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

function normalizeIsoTimestamp(raw?: string | number | null): string {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return new Date(raw).toISOString();
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return new Date().toISOString();
}

function sanitizeAffect(raw: Partial<HomeostaticAffectState> | null | undefined): HomeostaticAffectState {
  return {
    valence: clamp(typeof raw?.valence === 'number' ? raw.valence : DEFAULT_HOMEOSTATIC_AFFECT.valence, -1, 1),
    arousal: clamp01(typeof raw?.arousal === 'number' ? raw.arousal : DEFAULT_HOMEOSTATIC_AFFECT.arousal),
    socialWarmth: clamp01(typeof raw?.socialWarmth === 'number' ? raw.socialWarmth : DEFAULT_HOMEOSTATIC_AFFECT.socialWarmth),
    curiosityDrive: clamp01(typeof raw?.curiosityDrive === 'number' ? raw.curiosityDrive : DEFAULT_HOMEOSTATIC_AFFECT.curiosityDrive),
    restlessness: clamp01(typeof raw?.restlessness === 'number' ? raw.restlessness : DEFAULT_HOMEOSTATIC_AFFECT.restlessness),
    cognitiveLoad: clamp01(typeof raw?.cognitiveLoad === 'number' ? raw.cognitiveLoad : DEFAULT_HOMEOSTATIC_AFFECT.cognitiveLoad),
  };
}

function cloneForegroundMindState(state: ScopedForegroundMindState): ScopedForegroundMindState {
  const encounters: Record<string, ForegroundSocialEncounter> = {};
  for (const [key, val] of Object.entries(state.recentEncounters)) {
    if (UNSAFE_KEYS.has(key)) continue;
    encounters[key] = { ...val };
  }
  return {
    version: 1,
    updatedAt: state.updatedAt,
    activeInnerThread: state.activeInnerThread,
    ...(state.activeInnerThreadScope !== undefined
      ? { activeInnerThreadScope: state.activeInnerThreadScope ? { ...state.activeInnerThreadScope } : null }
      : {}),
    recentOvernightDream: state.recentOvernightDream
      ? {
          summary: state.recentOvernightDream.summary,
          themes: [...state.recentOvernightDream.themes],
          recordedAt: state.recentOvernightDream.recordedAt,
        }
      : null,
    recentDaydream: state.recentDaydream
      ? {
          summary: state.recentDaydream.summary,
          ...(state.recentDaydream.desireSeed !== undefined
            ? { desireSeed: state.recentDaydream.desireSeed }
            : {}),
          recordedAt: state.recentDaydream.recordedAt,
        }
      : null,
    recentReflection: state.recentReflection
      ? {
          summary: state.recentReflection.summary,
          recordedAt: state.recentReflection.recordedAt,
        }
      : null,
    cueRecalledDesires: state.cueRecalledDesires.map(d => ({ ...d })),
    recentEncounters: encounters,
    parkedObjectiveSummary: state.parkedObjectiveSummary
      ? { ...state.parkedObjectiveSummary }
      : null,
    ...(state.environmentContext !== undefined
      ? {
          environmentContext: state.environmentContext
            ? { ...state.environmentContext }
            : null,
        }
      : {}),
    ...(state.recentShortTermOutcomes !== undefined
      ? { recentShortTermOutcomes: state.recentShortTermOutcomes.map(item => ({ ...item })) }
      : {}),
    ...(state.humanPresence !== undefined
      ? { humanPresence: state.humanPresence ? { ...state.humanPresence } : null }
      : {}),
    affect: { ...state.affect },
    activeFacet: state.activeFacet,
  };
}

function safeResolveActiveFacet(username: string): string {
  if (!username || username === 'anonymous') return 'default';
  try {
    const facet = getActiveFacet(username);
    return typeof facet === 'string' && facet.trim() ? facet.trim() : 'default';
  } catch {
    return 'default';
  }
}

export function getForegroundMindPath(username: string): string | null {
  const trimmed = username.trim();
  if (!trimmed || trimmed === 'anonymous') return null;
  try {
    const resolved = storageClient.resolvePath({
      username: trimmed,
      category: 'state',
      relativePath: FOREGROUND_MIND_FILENAME,
    });
    if (resolved.success && resolved.path) return resolved.path;
    const profilePaths = getProfilePaths(trimmed);
    return `${profilePaths.state}/${FOREGROUND_MIND_FILENAME}`;
  } catch {
    return null;
  }
}

function statForegroundMindDiskMtimeMs(username: string): number | undefined {
  const filePath = getForegroundMindPath(username);
  if (!filePath) return undefined;
  try {
    const plainStat = fs.statSync(filePath, { throwIfNoEntry: false });
    if (plainStat?.isFile()) return plainStat.mtimeMs;
    const encStat = fs.statSync(`${filePath}${ENCRYPTED_EXTENSION}`, { throwIfNoEntry: false });
    if (encStat?.isFile()) return encStat.mtimeMs;
  } catch {
    // Ignore stat errors on locked or unmounted storage.
  }
  return undefined;
}

function normalizeLoadedState(raw: unknown, fallbackFacet: string): ScopedForegroundMindState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;

  const rawDream = obj.recentOvernightDream && typeof obj.recentOvernightDream === 'object' && !Array.isArray(obj.recentOvernightDream)
    ? (obj.recentOvernightDream as Record<string, unknown>)
    : null;
  const recentOvernightDream = rawDream && typeof rawDream.summary === 'string' && rawDream.summary.trim()
    ? {
        summary: compactSummary(rawDream.summary),
        themes: Array.isArray(rawDream.themes)
          ? rawDream.themes.filter((t): t is string => typeof t === 'string' && Boolean(t.trim())).slice(0, 12)
          : [],
        recordedAt: normalizeIsoTimestamp(rawDream.recordedAt as string | undefined),
      }
    : null;

  const rawDaydream = obj.recentDaydream && typeof obj.recentDaydream === 'object' && !Array.isArray(obj.recentDaydream)
    ? (obj.recentDaydream as Record<string, unknown>)
    : null;
  const recentDaydream = rawDaydream && typeof rawDaydream.summary === 'string' && rawDaydream.summary.trim()
    ? {
        summary: compactSummary(rawDaydream.summary),
        ...(typeof rawDaydream.desireSeed === 'string' && rawDaydream.desireSeed.trim()
          ? { desireSeed: compactSummary(rawDaydream.desireSeed, 240) }
          : {}),
        recordedAt: normalizeIsoTimestamp(rawDaydream.recordedAt as string | undefined),
      }
    : null;

  const rawReflection = obj.recentReflection && typeof obj.recentReflection === 'object' && !Array.isArray(obj.recentReflection)
    ? (obj.recentReflection as Record<string, unknown>)
    : null;
  const rawReflectionSummary = rawReflection && typeof rawReflection.summary === 'string'
    ? compactSummary(rawReflection.summary)
    : '';
  const recentReflection = rawReflectionSummary && !isOperationalStatusSummaryText(rawReflectionSummary)
    ? {
        summary: rawReflectionSummary,
        recordedAt: normalizeIsoTimestamp(rawReflection?.recordedAt as string | undefined),
      }
    : null;

  const cueRecalledDesires: CueRecalledDesire[] = [];
  if (Array.isArray(obj.cueRecalledDesires)) {
    for (const item of obj.cueRecalledDesires) {
      if (!item || typeof item !== 'object') continue;
      const d = item as Record<string, unknown>;
      if (typeof d.desireId !== 'string' || !d.desireId.trim()) continue;
      cueRecalledDesires.push({
        desireId: d.desireId.trim(),
        title: typeof d.title === 'string' ? compactSummary(d.title, 160) : d.desireId.trim(),
        status: typeof d.status === 'string' ? d.status : 'pending',
        resonanceScore: clamp01(typeof d.resonanceScore === 'number' ? d.resonanceScore : 0),
        cueSource: typeof d.cueSource === 'string' ? compactSummary(d.cueSource, 160) : 'scene',
        recalledAt: normalizeIsoTimestamp(d.recalledAt as string | undefined),
      });
      if (cueRecalledDesires.length >= MAX_CUE_RECALLED_DESIRES) break;
    }
  }

  const recentEncounters: Record<string, ForegroundSocialEncounter> = {};
  if (obj.recentEncounters && typeof obj.recentEncounters === 'object' && !Array.isArray(obj.recentEncounters)) {
    for (const [rawKey, rawVal] of Object.entries(obj.recentEncounters as Record<string, unknown>)) {
      if (!rawKey || UNSAFE_KEYS.has(rawKey) || !rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) continue;
      const enc = rawVal as Record<string, unknown>;
      const personName = typeof enc.personName === 'string' && enc.personName.trim() ? enc.personName.trim() : rawKey;
      const rel = enc.relationship === 'owner' || enc.relationship === 'known' || enc.relationship === 'unknown'
        ? enc.relationship
        : 'unknown';
      recentEncounters[rawKey] = {
        personName,
        ...(typeof enc.trackId === 'string' && enc.trackId.trim() ? { trackId: enc.trackId.trim() } : {}),
        relationship: rel,
        bearingDeg: typeof enc.bearingDeg === 'number' && Number.isFinite(enc.bearingDeg) ? enc.bearingDeg : 0,
        rangeMeters: typeof enc.rangeMeters === 'number' && Number.isFinite(enc.rangeMeters) ? enc.rangeMeters : null,
        lastSeenAt: normalizeIsoTimestamp(enc.lastSeenAt as string | undefined),
        lastGreetedAt: typeof enc.lastGreetedAt === 'string' && enc.lastGreetedAt.trim()
          ? normalizeIsoTimestamp(enc.lastGreetedAt)
          : null,
      };
    }
  }

  const rawParked = obj.parkedObjectiveSummary && typeof obj.parkedObjectiveSummary === 'object' && !Array.isArray(obj.parkedObjectiveSummary)
    ? (obj.parkedObjectiveSummary as Record<string, unknown>)
    : null;
  const parkedObjectiveSummary = rawParked
    && typeof rawParked.objectiveId === 'string'
    && typeof rawParked.executionId === 'string'
    && typeof rawParked.objective === 'string'
    ? {
        objectiveId: rawParked.objectiveId,
        executionId: rawParked.executionId,
        objective: compactSummary(rawParked.objective, 280),
        parkedAt: normalizeIsoTimestamp(rawParked.parkedAt as string | undefined),
        reason: typeof rawParked.reason === 'string' ? compactSummary(rawParked.reason, 240) : 'interrupted',
        ...(typeof rawParked.sessionId === 'string' && rawParked.sessionId.trim()
          ? { sessionId: rawParked.sessionId.trim() }
          : {}),
        ...(typeof rawParked.robotId === 'string' && rawParked.robotId.trim()
          ? { robotId: rawParked.robotId.trim() }
          : {}),
      }
    : null;

  const rawEnv = obj.environmentContext && typeof obj.environmentContext === 'object' && !Array.isArray(obj.environmentContext)
    ? (obj.environmentContext as Record<string, unknown>)
    : null;
  const environmentContext: ForegroundEnvironmentContext | null = rawEnv
    ? {
        sessionId: typeof rawEnv.sessionId === 'string' && rawEnv.sessionId.trim() ? rawEnv.sessionId.trim() : null,
        robotId: typeof rawEnv.robotId === 'string' && rawEnv.robotId.trim() ? rawEnv.robotId.trim() : null,
        environmentId: typeof rawEnv.environmentId === 'string' && rawEnv.environmentId.trim() ? rawEnv.environmentId.trim() : null,
        isSimulated: rawEnv.isSimulated === true,
        enteredAt: normalizeIsoTimestamp(rawEnv.enteredAt as string | undefined),
        lastObservedAt: normalizeIsoTimestamp(rawEnv.lastObservedAt as string | undefined),
        ...(typeof rawEnv.previousRobotId === 'string' && rawEnv.previousRobotId.trim()
          ? { previousRobotId: rawEnv.previousRobotId.trim() }
          : {}),
        ...(typeof rawEnv.previousEnvironmentId === 'string' && rawEnv.previousEnvironmentId.trim()
          ? { previousEnvironmentId: rawEnv.previousEnvironmentId.trim() }
          : {}),
        ...(typeof rawEnv.transitionedAt === 'string' && rawEnv.transitionedAt.trim()
          ? { transitionedAt: normalizeIsoTimestamp(rawEnv.transitionedAt) }
          : {}),
        ...(typeof rawEnv.sceneSummary === 'string' && rawEnv.sceneSummary.trim()
          ? { sceneSummary: compactSummary(rawEnv.sceneSummary, 200) }
          : {}),
      }
    : null;

  const recentShortTermOutcomes: ForegroundShortTermGoalOutcome[] = [];
  if (Array.isArray(obj.recentShortTermOutcomes)) {
    for (const item of obj.recentShortTermOutcomes) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.objectiveId !== 'string' || !rec.objectiveId.trim()) continue;
      if (typeof rec.objective !== 'string' || !rec.objective.trim()) continue;
      recentShortTermOutcomes.push({
        objectiveId: rec.objectiveId.trim(),
        executionId: typeof rec.executionId === 'string' && rec.executionId.trim() ? rec.executionId.trim() : rec.objectiveId.trim(),
        objective: compactSummary(rec.objective, 200),
        status: rec.status === 'failed' ? 'failed' : 'completed',
        summary: compactSummary(rec.summary || rec.objective, 240),
        sessionId: typeof rec.sessionId === 'string' && rec.sessionId.trim() ? rec.sessionId.trim() : null,
        robotId: typeof rec.robotId === 'string' && rec.robotId.trim() ? rec.robotId.trim() : null,
        completedAt: normalizeIsoTimestamp(rec.completedAt as string | undefined),
      });
      if (recentShortTermOutcomes.length >= MAX_RECENT_SHORT_TERM_OUTCOMES) break;
    }
  }

  const humanPresence = sanitizeHumanPresenceState(obj.humanPresence);
  const rawActiveInnerThread = compactSummary(obj.activeInnerThread);
  const activeInnerThread = isOperationalStatusSummaryText(rawActiveInnerThread) ? '' : rawActiveInnerThread;
  const activeInnerThreadScope = activeInnerThread ? sanitizeEmbodiedScope(obj.activeInnerThreadScope) : null;

  return {
    version: 1,
    updatedAt: normalizeIsoTimestamp(obj.updatedAt as string | undefined),
    activeInnerThread,
    ...(activeInnerThreadScope ? { activeInnerThreadScope } : {}),
    recentOvernightDream,
    recentDaydream,
    recentReflection,
    cueRecalledDesires,
    recentEncounters,
    parkedObjectiveSummary,
    ...(environmentContext ? { environmentContext } : {}),
    ...(recentShortTermOutcomes.length > 0 ? { recentShortTermOutcomes } : {}),
    ...(humanPresence ? { humanPresence } : {}),
    affect: sanitizeAffect(obj.affect as Partial<HomeostaticAffectState> | undefined),
    activeFacet: typeof obj.activeFacet === 'string' && obj.activeFacet.trim() ? obj.activeFacet.trim() : fallbackFacet,
  };
}

/**
 * Cold-boot recovery: scans `inner` dialogue buffer and newest episodic memory
 * records so last night's overnight `dream`, waking `daydream`, or `reflection`
 * is preserved across process restarts even before `foreground-mind.json` exists.
 */
function buildColdBootForegroundMindState(username: string): ScopedForegroundMindState {
  const nowIso = new Date().toISOString();
  const activeFacet = safeResolveActiveFacet(username);

  let latestDream: { summary: string; themes: string[]; recordedAt: string; tsMs: number } | null = null;
  let latestDaydream: { summary: string; desireSeed?: string; recordedAt: string; tsMs: number } | null = null;
  let latestReflection: { summary: string; recordedAt: string; tsMs: number } | null = null;
  let latestInnerThread: { summary: string; tsMs: number; scope?: EmbodiedExecutionScope | null } | null = null;

  if (username && username !== 'anonymous') {
    // 1. Inspect inner dialogue buffer (read-only)
    try {
      const innerBuf = loadBufferForUser(username, 'inner');
      for (let i = innerBuf.messages.length - 1; i >= 0; i -= 1) {
        const msg = innerBuf.messages[i];
        if (!msg || msg.role === 'reasoning') continue;
        if (isOperationalStatusInnerEntry(msg.meta as Record<string, unknown> | undefined, msg.content)) continue;
        const summary = compactSummary(msg.content);
        if (!summary) continue;
        const tsMs = typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp)
          ? msg.timestamp
          : Date.now();
        const recordedAt = new Date(tsMs).toISOString();

        if (!latestInnerThread || tsMs > latestInnerThread.tsMs) {
          latestInnerThread = { summary, tsMs, scope: sanitizeEmbodiedScope(msg.meta?.body) };
        }
        const metaType = typeof msg.meta?.type === 'string' ? msg.meta.type : '';
        if ((msg.role === 'dream' || metaType === 'dream') && (!latestDream || tsMs > latestDream.tsMs)) {
          const themes = Array.isArray(msg.meta?.themes)
            ? (msg.meta.themes as unknown[]).filter((t): t is string => typeof t === 'string')
            : [];
          latestDream = { summary, themes, recordedAt, tsMs };
        } else if ((msg.role === 'daydream' || metaType === 'daydream') && (!latestDaydream || tsMs > latestDaydream.tsMs)) {
          const desireSeed = typeof msg.meta?.desireSeed === 'string' ? compactSummary(msg.meta.desireSeed, 240) : undefined;
          latestDaydream = { summary, ...(desireSeed ? { desireSeed } : {}), recordedAt, tsMs };
        } else if ((msg.role === 'reflection' || metaType === 'reflection') && (!latestReflection || tsMs > latestReflection.tsMs)) {
          latestReflection = { summary, recordedAt, tsMs };
        }
      }
    } catch {
      // Locked or unavailable profile falls back cleanly to defaults.
    }

    // 2. Inspect newest episodic memory records for overnight dreams / daydreams / reflections
    try {
      for (const outcome of scanEpisodicMemoryRecords(username, { newestFirst: true, maxFiles: 32 })) {
        if (outcome.status !== 'record') continue;
        const ev = outcome.record.event;
        if (isOperationalStatusInnerEntry(ev.metadata as Record<string, unknown> | undefined, ev.content)) continue;
        const evType = typeof ev.type === 'string' ? ev.type.toLowerCase() : '';
        const dialogueSource = typeof ev.metadata?.dialogueSource === 'string'
          ? ev.metadata.dialogueSource.toLowerCase()
          : '';
        if (
          evType !== 'dream'
          && evType !== 'daydream'
          && evType !== 'reflection'
          && dialogueSource !== 'dreamer'
          && dialogueSource !== 'daydreamer'
          && dialogueSource !== 'reflector'
        ) {
          continue;
        }
        const summary = compactSummary(ev.content);
        if (!summary) continue;
        const parsedMs = Date.parse(ev.timestamp);
        const tsMs = Number.isFinite(parsedMs) ? parsedMs : 0;
        const recordedAt = tsMs > 0 ? new Date(tsMs).toISOString() : nowIso;

        if (!latestInnerThread || tsMs > latestInnerThread.tsMs) {
          latestInnerThread = { summary, tsMs, scope: sanitizeEmbodiedScope(ev.metadata?.body) };
        }

        if ((evType === 'dream' || dialogueSource === 'dreamer') && (!latestDream || tsMs > latestDream.tsMs)) {
          const rawTags = [
            ...(Array.isArray(ev.tags) ? ev.tags : []),
            ...(Array.isArray(ev.entities) ? ev.entities : []),
          ]
            .filter((t): t is string => typeof t === 'string')
            .map(t => t.trim())
            .filter(t => Boolean(t) && t.toLowerCase() !== 'dream' && t.toLowerCase() !== 'sleep');
          latestDream = {
            summary,
            themes: Array.from(new Set(rawTags)).slice(0, 8),
            recordedAt,
            tsMs,
          };
        } else if ((evType === 'daydream' || dialogueSource === 'daydreamer') && (!latestDaydream || tsMs > latestDaydream.tsMs)) {
          latestDaydream = { summary, recordedAt, tsMs };
        } else if ((evType === 'reflection' || dialogueSource === 'reflector') && (!latestReflection || tsMs > latestReflection.tsMs)) {
          latestReflection = { summary, recordedAt, tsMs };
        }
      }
    } catch {
      // Ignore episodic scan errors on cold boot when profile is locked or uninitialized.
    }
  }

  return {
    version: 1,
    updatedAt: nowIso,
    activeInnerThread: latestInnerThread?.summary ?? '',
    ...(latestInnerThread?.scope ? { activeInnerThreadScope: latestInnerThread.scope } : {}),
    recentOvernightDream: latestDream
      ? { summary: latestDream.summary, themes: latestDream.themes, recordedAt: latestDream.recordedAt }
      : null,
    recentDaydream: latestDaydream
      ? {
          summary: latestDaydream.summary,
          ...(latestDaydream.desireSeed ? { desireSeed: latestDaydream.desireSeed } : {}),
          recordedAt: latestDaydream.recordedAt,
        }
      : null,
    recentReflection: latestReflection
      ? { summary: latestReflection.summary, recordedAt: latestReflection.recordedAt }
      : null,
    cueRecalledDesires: [],
    recentEncounters: {},
    parkedObjectiveSummary: null,
    affect: { ...DEFAULT_HOMEOSTATIC_AFFECT },
    activeFacet,
  };
}

function persistAndEmitForegroundMind(
  username: string,
  next: ScopedForegroundMindState,
  options?: { deferDiskWrite?: boolean },
): ScopedForegroundMindState {
  const key = username.trim() || 'anonymous';
  let diskMtimeMs = foregroundMindCache.get(key)?.diskMtimeMs;

  const storedCopy = cloneForegroundMindState(next);
  foregroundMindCache.set(key, { state: storedCopy, diskMtimeMs });

  if (key !== 'anonymous') {
    if (options?.deferDiskWrite) {
      if (!pendingDiskFlushes.has(key)) {
        const handle = setImmediate(() => flushForegroundMindToDisk(key));
        handle.unref?.();
        pendingDiskFlushes.set(key, handle);
      }
    } else {
      const pending = pendingDiskFlushes.get(key);
      if (pending) {
        clearImmediate(pending);
        pendingDiskFlushes.delete(key);
      }
      flushForegroundMindToDisk(key);
    }
  }

  try {
    eventBus.emit('core', 'subconscious.foreground_mind_updated', {
      username: key,
      updatedAt: storedCopy.updatedAt,
      activeInnerThread: storedCopy.activeInnerThread,
      activeFacet: storedCopy.activeFacet,
      affect: { ...storedCopy.affect },
      hasOvernightDream: Boolean(storedCopy.recentOvernightDream),
      hasDaydream: Boolean(storedCopy.recentDaydream),
      cueRecalledDesireCount: storedCopy.cueRecalledDesires.length,
      hasParkedObjective: Boolean(storedCopy.parkedObjectiveSummary),
    });
  } catch {
    // Event bus emission is best-effort observability.
  }

  return cloneForegroundMindState(storedCopy);
}

/**
 * Reads the continuous `ForegroundMindState` for `username`:
 * - Serves from RAM when fresh relative to `<profile>/state/foreground-mind.json`.
 * - Reloads from `<profile>/state/foreground-mind.json` when disk has newer changes.
 * - Cold-boots from default `HomeostaticAffectState` + latest overnight dream/daydream
 *   when no state file exists yet, falling back cleanly to RAM if profile is locked.
 */
export function readForegroundMindState(username: string): ScopedForegroundMindState {
  const key = username.trim() || 'anonymous';
  const cached = foregroundMindCache.get(key);
  const currentDiskMtime = key !== 'anonymous' ? statForegroundMindDiskMtimeMs(key) : undefined;

  if (cached) {
    if (
      currentDiskMtime === undefined
      || (cached.diskMtimeMs !== undefined && currentDiskMtime <= cached.diskMtimeMs + 1)
    ) {
      return cloneForegroundMindState(cached.state);
    }
  }

  if (key !== 'anonymous') {
    try {
      const readResult = storageClient.readSync({
        username: key,
        category: 'state',
        relativePath: FOREGROUND_MIND_FILENAME,
        encoding: 'utf8',
      });
      if (readResult.success && typeof readResult.data === 'string' && readResult.data.trim()) {
        const parsed = JSON.parse(readResult.data) as unknown;
        const normalized = normalizeLoadedState(parsed, safeResolveActiveFacet(key));
        if (normalized) {
          foregroundMindCache.set(key, {
            state: normalized,
            diskMtimeMs: readResult.mtimeMs ?? currentDiskMtime,
          });
          return cloneForegroundMindState(normalized);
        }
      }
    } catch {
      if (cached) {
        return cloneForegroundMindState(cached.state);
      }
    }
  }

  if (cached) {
    return cloneForegroundMindState(cached.state);
  }

  const coldBoot = buildColdBootForegroundMindState(key);
  foregroundMindCache.set(key, { state: coldBoot, diskMtimeMs: currentDiskMtime });
  return cloneForegroundMindState(coldBoot);
}

export function recordDreamInForegroundMind(
  username: string,
  params: {
    kind: 'dream' | 'daydream';
    summary: string;
    themes?: string[];
    desireSeed?: string;
    timestamp?: string;
    scope?: Partial<EmbodiedExecutionScope> | null;
  },
): ForegroundMindState {
  const current = readForegroundMindState(username);
  const recordedAt = normalizeIsoTimestamp(params.timestamp);
  const summary = compactSummary(params.summary);
  if (!summary || isOperationalStatusSummaryText(summary)) return current;

  current.updatedAt = recordedAt;
  current.activeInnerThread = summary;
  current.activeInnerThreadScope = params.scope ? sanitizeEmbodiedScope(params.scope) : null;

  if (params.kind === 'dream') {
    const themes = Array.isArray(params.themes)
      ? params.themes.map(t => t.trim()).filter(Boolean).slice(0, 12)
      : [];
    current.recentOvernightDream = {
      summary,
      themes,
      recordedAt,
    };
  } else {
    const desireSeed = typeof params.desireSeed === 'string' && params.desireSeed.trim()
      ? compactSummary(params.desireSeed, 240)
      : undefined;
    current.recentDaydream = {
      summary,
      ...(desireSeed ? { desireSeed } : {}),
      recordedAt,
    };
  }

  return persistAndEmitForegroundMind(username, current);
}

export function recordInnerThoughtInForegroundMind(
  username: string,
  params: {
    kind: 'reflection' | 'thought';
    summary: string;
    timestamp?: string;
    scope?: Partial<EmbodiedExecutionScope> | null;
  },
): ForegroundMindState {
  const current = readForegroundMindState(username);
  const recordedAt = normalizeIsoTimestamp(params.timestamp);
  const summary = compactSummary(params.summary);
  if (!summary || isOperationalStatusSummaryText(summary)) return current;

  current.updatedAt = recordedAt;
  current.activeInnerThread = summary;
  if (params.scope !== undefined) {
    current.activeInnerThreadScope = sanitizeEmbodiedScope(params.scope);
  } else if (current.environmentContext && (current.environmentContext.robotId || current.environmentContext.environmentId || current.environmentContext.sessionId)) {
    current.activeInnerThreadScope = sanitizeEmbodiedScope({
      sessionId: current.environmentContext.sessionId,
      robotId: current.environmentContext.robotId,
      environmentId: current.environmentContext.environmentId,
      isSimulated: current.environmentContext.isSimulated,
    });
  } else {
    current.activeInnerThreadScope = null;
  }
  if (params.kind === 'reflection') {
    current.recentReflection = {
      summary,
      recordedAt,
    };
  }

  return persistAndEmitForegroundMind(username, current);
}

function findMatchingEncounterKey(
  encounters: Record<string, ForegroundSocialEncounter>,
  personName: string,
): string | null {
  if (Object.hasOwn(encounters, personName)) return personName;
  const lower = personName.toLowerCase();
  for (const key of Object.keys(encounters)) {
    if (!UNSAFE_KEYS.has(key) && key.toLowerCase() === lower) {
      return key;
    }
  }
  return null;
}

export function recordSocialEncounterInForegroundMind(
  username: string,
  encounter: {
    personName: string;
    trackId?: string;
    relationship: 'owner' | 'known' | 'unknown';
    bearingDeg: number;
    rangeMeters: number | null;
    greeted?: boolean;
    timestamp?: string;
  },
  options?: { deferDiskWrite?: boolean },
): ForegroundMindState {
  const current = readForegroundMindState(username);
  const cleanName = encounter.personName.trim();
  if (!cleanName || UNSAFE_KEYS.has(cleanName)) return current;

  const ts = normalizeIsoTimestamp(encounter.timestamp);
  const existingKey = findMatchingEncounterKey(current.recentEncounters, cleanName);
  const previous = existingKey ? current.recentEncounters[existingKey] : undefined;
  if (existingKey && existingKey !== cleanName) {
    delete current.recentEncounters[existingKey];
  }

  current.recentEncounters[cleanName] = {
    personName: cleanName,
    ...(encounter.trackId ? { trackId: encounter.trackId } : previous?.trackId ? { trackId: previous.trackId } : {}),
    relationship: encounter.relationship,
    bearingDeg: Number.isFinite(encounter.bearingDeg) ? encounter.bearingDeg : 0,
    rangeMeters: typeof encounter.rangeMeters === 'number' && Number.isFinite(encounter.rangeMeters)
      ? encounter.rangeMeters
      : null,
    lastSeenAt: ts,
    lastGreetedAt: encounter.greeted === true ? ts : (previous?.lastGreetedAt ?? null),
  };

  // Bound encounter map size by evicting oldest `lastSeenAt`
  const keys = Object.keys(current.recentEncounters);
  if (keys.length > MAX_RECENT_ENCOUNTERS) {
    keys.sort((a, b) => {
      const ta = Date.parse(current.recentEncounters[a]?.lastSeenAt ?? '') || 0;
      const tb = Date.parse(current.recentEncounters[b]?.lastSeenAt ?? '') || 0;
      return ta - tb;
    });
    for (const evictKey of keys.slice(0, keys.length - MAX_RECENT_ENCOUNTERS)) {
      delete current.recentEncounters[evictKey];
    }
  }

  current.updatedAt = ts;
  return persistAndEmitForegroundMind(username, current, options);
}

export function isPersonGreetedRecently(
  state: ForegroundMindState,
  personName: string | null | undefined,
  nowMs = Date.now(),
  cooldownMs = DEFAULT_SOCIAL_GREETING_COOLDOWN_MS,
): boolean {
  if (!personName || !personName.trim()) return false;
  const cleanName = personName.trim();
  if (UNSAFE_KEYS.has(cleanName)) return false;
  const key = findMatchingEncounterKey(state.recentEncounters, cleanName);
  if (!key) return false;
  const lastGreetedAt = state.recentEncounters[key]?.lastGreetedAt;
  if (!lastGreetedAt) return false;
  const greetedMs = Date.parse(lastGreetedAt);
  if (!Number.isFinite(greetedMs)) return false;
  const elapsed = nowMs - greetedMs;
  return elapsed >= -5_000 && elapsed <= cooldownMs;
}

export function recordCueRecalledDesires(
  username: string,
  desires: CueRecalledDesire[],
): ForegroundMindState {
  const current = readForegroundMindState(username);
  const nowIso = new Date().toISOString();
  const deduped = new Map<string, CueRecalledDesire>();

  for (const item of desires) {
    if (!item || typeof item.desireId !== 'string' || !item.desireId.trim()) continue;
    const id = item.desireId.trim();
    const normalized: CueRecalledDesire = {
      desireId: id,
      title: compactSummary(item.title || id, 160),
      status: item.status || 'pending',
      resonanceScore: clamp01(item.resonanceScore),
      cueSource: compactSummary(item.cueSource || 'scene', 160),
      recalledAt: normalizeIsoTimestamp(item.recalledAt || nowIso),
    };
    const prev = deduped.get(id);
    if (!prev || normalized.resonanceScore >= prev.resonanceScore) {
      deduped.set(id, normalized);
    }
  }

  current.cueRecalledDesires = Array.from(deduped.values())
    .sort((a, b) => b.resonanceScore - a.resonanceScore)
    .slice(0, MAX_CUE_RECALLED_DESIRES);
  current.updatedAt = nowIso;

  return persistAndEmitForegroundMind(username, current);
}

export function recordParkedObjectiveInForegroundMind(
  username: string,
  parked: ForegroundMindState['parkedObjectiveSummary'],
): ForegroundMindState {
  const current = readForegroundMindState(username);
  const nowIso = new Date().toISOString();

  current.parkedObjectiveSummary = parked
    ? {
        objectiveId: parked.objectiveId,
        executionId: parked.executionId,
        objective: compactSummary(parked.objective, 280),
        parkedAt: normalizeIsoTimestamp(parked.parkedAt || nowIso),
        reason: compactSummary(parked.reason || 'interrupted', 240),
        ...(typeof parked.sessionId === 'string' && parked.sessionId.trim()
          ? { sessionId: parked.sessionId.trim() }
          : {}),
        ...(typeof parked.robotId === 'string' && parked.robotId.trim()
          ? { robotId: parked.robotId.trim() }
          : {}),
      }
    : null;
  current.updatedAt = nowIso;

  return persistAndEmitForegroundMind(username, current);
}

function wrapSignedPresenceDeg(deg: number): number {
  let d = deg % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return Object.is(d, -0) ? 0 : d;
}

export function sanitizeHumanPresenceState(raw: unknown): ForegroundHumanPresenceState | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const personName = compactSummary(rec.personName, 64);
  if (!personName) return null;
  const relationship = rec.relationship === 'owner' || rec.relationship === 'known' || rec.relationship === 'unknown'
    ? rec.relationship : 'known';
  const parseIso = (v: unknown): string | undefined => {
    if (typeof v !== 'string' || !v.trim()) return undefined;
    const ms = Date.parse(v);
    return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : undefined;
  };
  const lastSeenAt = parseIso(rec.lastSeenAt);
  const lastHeardAt = parseIso(rec.lastHeardAt);
  const lastAutoAt = parseIso(rec.lastAutonomousSpeechAt);
  const rawUnanswered = typeof rec.unansweredAutonomousCount === 'number' && Number.isFinite(rec.unansweredAutonomousCount)
    ? rec.unansweredAutonomousCount
    : (typeof rec.unansweredBidCount === 'number' && Number.isFinite(rec.unansweredBidCount) ? rec.unansweredBidCount : 0);
  return {
    personName, relationship, currentlyVisible: rec.currentlyVisible === true,
    ...(lastSeenAt ? { lastSeenAt } : {}), ...(lastHeardAt ? { lastHeardAt } : {}),
    ...(typeof rec.secondsSinceLastSeen === 'number' && Number.isFinite(rec.secondsSinceLastSeen)
      ? { secondsSinceLastSeen: Math.max(0, Math.round(rec.secondsSinceLastSeen)) } : {}),
    ...(typeof rec.secondsSinceLastHeard === 'number' && Number.isFinite(rec.secondsSinceLastHeard)
      ? { secondsSinceLastHeard: Math.max(0, Math.round(rec.secondsSinceLastHeard)) } : {}),
    ...(typeof rec.egocentricBearingDeg === 'number' && Number.isFinite(rec.egocentricBearingDeg)
      ? { egocentricBearingDeg: Number(wrapSignedPresenceDeg(rec.egocentricBearingDeg).toFixed(1)) } : {}),
    ...(typeof rec.worldDirectionDeg === 'number' && Number.isFinite(rec.worldDirectionDeg)
      ? { worldDirectionDeg: Number((((rec.worldDirectionDeg % 360) + 360) % 360).toFixed(1)) } : {}),
    ...(typeof rec.rangeMeters === 'number' && Number.isFinite(rec.rangeMeters)
      ? { rangeMeters: Number(rec.rangeMeters.toFixed(2)) } : {}),
    unansweredAutonomousCount: Math.max(0, Math.floor(rawUnanswered)),
    ...(lastAutoAt ? { lastAutonomousSpeechAt: lastAutoAt } : {}),
    ...(typeof rec.secondsSinceLastAutonomousSpeech === 'number' && Number.isFinite(rec.secondsSinceLastAutonomousSpeech)
      ? { secondsSinceLastAutonomousSpeech: Math.max(0, Math.round(rec.secondsSinceLastAutonomousSpeech)) } : {}),
  };
}

export function recordHumanPresenceInForegroundMind(
  username: string,
  humanPresence: ForegroundHumanPresenceState | null,
  options?: { persistToDisk?: boolean },
): ForegroundMindState {
  const current = readForegroundMindState(username);
  current.humanPresence = humanPresence ? sanitizeHumanPresenceState(humanPresence) : null;
  current.updatedAt = new Date().toISOString();
  if (options?.persistToDisk === false) {
    const key = username.trim() || 'anonymous';
    const storedCopy = cloneForegroundMindState(current);
    foregroundMindCache.set(key, { state: storedCopy, diskMtimeMs: foregroundMindCache.get(key)?.diskMtimeMs });
    return cloneForegroundMindState(storedCopy);
  }
  return persistAndEmitForegroundMind(username, current);
}

/**
 * Smoothly integrates homeostatic affect over `dtSeconds` with continuous-time rate scaling
 * (`dtScale`) and exponential relaxation toward `DEFAULT_HOMEOSTATIC_AFFECT`, clamping
 * `valence` to `[-1, 1]` and all other channels to `[0, 1]`. Physical stillness is passed
 * strictly as a raw scalar in `bodyAndCompute` rather than driving a hardcoded boredom ramp.
 */
export function evolveHomeostaticAffect(
  username: string,
  delta: Partial<HomeostaticAffectState>,
  dtSeconds: number,
  activeFacet?: string,
  options?: {
    persistToDisk?: boolean;
    bodyConnected?: boolean;
    secondsStationary?: number | null;
    activeWork?: boolean;
    nowMs?: number;
  },
): ForegroundMindState {
  const current = readForegroundMindState(username);
  const safeDt = Number.isFinite(dtSeconds) ? clamp(dtSeconds, 0, 3600) : 0;
  const dtScale = safeDt > 0 ? clamp(safeDt, 0, 2.5) : 0;
  const alpha = 1 - Math.exp(-safeDt / HOMEOSTATIC_TAU_SECONDS);

  const activeWork = options?.activeWork === true;
  const alphaWork = activeWork ? 1 - Math.exp(-safeDt / 25) : alpha;
  const targetRestlessness = DEFAULT_HOMEOSTATIC_AFFECT.restlessness;
  const targetCuriosity = activeWork ? 0.42 : DEFAULT_HOMEOSTATIC_AFFECT.curiosityDrive;
  const targetCognitiveLoad = activeWork ? Math.max(current.affect.cognitiveLoad, 0.42) : DEFAULT_HOMEOSTATIC_AFFECT.cognitiveLoad;

  const relax = (curr: number, target: number, d: number | undefined, channelAlpha = alpha): number => {
    const decayed = curr + (target - curr) * channelAlpha;
    const step = typeof d === 'number' && Number.isFinite(d) ? d * dtScale : 0;
    return decayed + step;
  };

  const workAlpha = activeWork ? alphaWork : alpha;
  const curiosityDelta = activeWork ? Math.min(0, delta.curiosityDrive ?? 0) : delta.curiosityDrive;
  const restlessnessDelta = activeWork ? Math.min(0, delta.restlessness ?? 0) : delta.restlessness;
  const cognitiveLoadDelta = activeWork ? Math.max(0, delta.cognitiveLoad ?? 0) : delta.cognitiveLoad;

  current.affect = {
    valence: clamp(relax(current.affect.valence, DEFAULT_HOMEOSTATIC_AFFECT.valence, delta.valence), -1, 1),
    arousal: clamp01(relax(current.affect.arousal, DEFAULT_HOMEOSTATIC_AFFECT.arousal, delta.arousal)),
    socialWarmth: clamp01(relax(current.affect.socialWarmth, DEFAULT_HOMEOSTATIC_AFFECT.socialWarmth, delta.socialWarmth)),
    curiosityDrive: clamp01(relax(current.affect.curiosityDrive, targetCuriosity, curiosityDelta, workAlpha)),
    restlessness: clamp01(relax(current.affect.restlessness, targetRestlessness, restlessnessDelta, workAlpha)),
    cognitiveLoad: clamp01(relax(current.affect.cognitiveLoad, targetCognitiveLoad, cognitiveLoadDelta, workAlpha)),
  };

  if (typeof activeFacet === 'string' && activeFacet.trim()) {
    current.activeFacet = activeFacet.trim();
  }
  current.updatedAt = new Date().toISOString();

  if (options?.persistToDisk === false) {
    const key = username.trim() || 'anonymous';
    const existing = foregroundMindCache.get(key);
    const storedCopy = cloneForegroundMindState(current);
    foregroundMindCache.set(key, { state: storedCopy, diskMtimeMs: existing?.diskMtimeMs });
    return cloneForegroundMindState(storedCopy);
  }

  return persistAndEmitForegroundMind(username, current);
}

export function consumeAutonomousEpisodeAffect(
  username: string,
  options?: { persistToDisk?: boolean },
): ForegroundMindState {
  const current = readForegroundMindState(username);
  current.affect = {
    ...current.affect,
    curiosityDrive: clamp01(Math.max(0.28, current.affect.curiosityDrive - 0.18)),
    restlessness: clamp01(Math.max(DEFAULT_HOMEOSTATIC_AFFECT.restlessness, current.affect.restlessness - 0.16)),
    cognitiveLoad: clamp01(Math.min(0.62, Math.max(current.affect.cognitiveLoad, 0.32) + 0.10)),
  };
  current.updatedAt = new Date().toISOString();
  if (options?.persistToDisk === false) {
    const key = username.trim() || 'anonymous';
    const existing = foregroundMindCache.get(key);
    const storedCopy = cloneForegroundMindState(current);
    foregroundMindCache.set(key, { state: storedCopy, diskMtimeMs: existing?.diskMtimeMs });
    return cloneForegroundMindState(storedCopy);
  }
  return persistAndEmitForegroundMind(username, current);
}

export interface SubconsciousCompanionContextSummary {
  activeInnerThread: string;
  affect: HomeostaticAffectState;
  activeFacet: string;
  recentOvernightDream: ForegroundMindState['recentOvernightDream'];
  recentDaydream: ForegroundMindState['recentDaydream'];
  cueRecalledDesires: CueRecalledDesire[];
  parkedObjective: ForegroundMindState['parkedObjectiveSummary'];
  environmentContext?: ForegroundEnvironmentContext | null;
  recentShortTermOutcomes?: ForegroundShortTermGoalOutcome[];
  humanPresence?: ForegroundHumanPresenceState | null;
}

export function resolveObservationEnvironmentIdentity(
  observation?: EnvironmentObservation | null,
  fallbackSessionId?: string | null,
): {
  sessionId: string | null;
  robotId: string | null;
  environmentId: string | null;
  isSimulated: boolean;
  sceneSummary: string;
} {
  const sessionId = (typeof observation?.sessionId === 'string' && observation.sessionId.trim())
    ? observation.sessionId.trim()
    : (typeof fallbackSessionId === 'string' && fallbackSessionId.trim() ? fallbackSessionId.trim() : null);
  const robotId = resolveObservationRobotId(observation);
  const rawEnvId = (observation as Record<string, unknown> | null | undefined)?.environmentId
    ?? (observation?.state as Record<string, unknown> | undefined)?.environmentId;
  const environmentId = typeof rawEnvId === 'string' && rawEnvId.trim() ? rawEnvId.trim() : null;
  const bodyObj = observation?.state?.body && typeof observation.state.body === 'object' && !Array.isArray(observation.state.body)
    ? (observation.state.body as Record<string, unknown>)
    : null;
  const simPattern = /(?:^|[-_])(sim|simulator|virtual)(?:$|[-_0-9])/i;
  const isSimulated = Boolean(
    bodyObj?.simulated === true
    || bodyObj?.virtual === true
    || bodyObj?.isSimulated === true
    || (robotId && simPattern.test(robotId))
    || (environmentId && simPattern.test(environmentId)),
  );
  const perception = (observation?.state as Record<string, unknown> | undefined)?.perception;
  const rawObjects = perception && typeof perception === 'object' && Array.isArray((perception as Record<string, unknown>).objects)
    ? ((perception as Record<string, unknown>).objects as Array<Record<string, unknown>>)
    : [];
  const labels: string[] = [];
  for (const obj of rawObjects) {
    const personName = typeof obj?.personName === 'string' && obj.personName.trim() ? obj.personName.trim() : '';
    const rawLabel = typeof obj?.label === 'string' && obj.label.trim() ? obj.label.trim() : '';
    if (!personName && isImplausibleCompanionAffordanceLabel(rawLabel)) continue;
    const label = personName || rawLabel;
    if (label && !labels.includes(label)) {
      labels.push(label);
      if (labels.length >= 5) break;
    }
  }
  return {
    sessionId,
    robotId,
    environmentId,
    isSimulated,
    sceneSummary: labels.join(', '),
  };
}

export function resolveEmbodiedBodyMetadata(
  observation?: EnvironmentObservation | null,
  fallbackSessionId?: string | null,
): EmbodiedBodyProvenance | null {
  if (!observation || typeof observation !== 'object') return null;
  const identity = resolveObservationEnvironmentIdentity(observation, fallbackSessionId);
  const bodyObj = observation.state?.body && typeof observation.state.body === 'object' && !Array.isArray(observation.state.body)
    ? (observation.state.body as Record<string, unknown>)
    : null;
  const hasExplicitSimFlag = Boolean(
    typeof bodyObj?.simulated === 'boolean'
    || typeof bodyObj?.virtual === 'boolean'
    || typeof bodyObj?.isSimulated === 'boolean',
  );
  if (!identity.robotId && !identity.environmentId && !hasExplicitSimFlag) {
    return null;
  }
  return {
    ...(identity.robotId ? { robotId: identity.robotId } : {}),
    ...(identity.sessionId ? { environmentSessionId: identity.sessionId } : {}),
    ...(identity.environmentId ? { environmentId: identity.environmentId } : {}),
    isSimulated: identity.isSimulated,
  };
}

export function matchesEmbodiedBodyProvenance(
  entryBody: Record<string, unknown> | null | undefined,
  currentBody: EmbodiedBodyProvenance,
): boolean {
  if (!entryBody || typeof entryBody !== 'object') return true;
  const entrySim = typeof entryBody.isSimulated === 'boolean' ? entryBody.isSimulated : undefined;
  if (entrySim !== undefined && entrySim !== currentBody.isSimulated) return false;
  const entryRobot = typeof entryBody.robotId === 'string' && entryBody.robotId.trim()
    ? entryBody.robotId.trim()
    : null;
  if (entryRobot && currentBody.robotId && entryRobot !== currentBody.robotId) return false;
  const entryEnv = typeof entryBody.environmentId === 'string' && entryBody.environmentId.trim()
    ? entryBody.environmentId.trim()
    : null;
  if (entryEnv && currentBody.environmentId && entryEnv !== currentBody.environmentId) return false;
  return true;
}

/**
 * Records factual embodied environment provenance on `ForegroundMindState`.
 * When `robotId`, `environmentId`, or `isSimulated` changes across a live body/environment
 * switch (e.g. physical robot -> virtual simulator), records the transition timestamp
 * and clears stale prior-environment `cueRecalledDesires`.
 */
export function observeEnvironmentInForegroundMind(
  username: string,
  observation: EnvironmentObservation | null | undefined,
  options?: {
    sessionId?: string | null;
    nowMs?: number;
    persistToDisk?: boolean;
  },
): { state: ForegroundMindState; transitioned: boolean } {
  const current = readForegroundMindState(username);
  if (!observation) return { state: current, transitioned: false };
  const identity = resolveObservationEnvironmentIdentity(observation, options?.sessionId);
  if (!identity.sessionId && !identity.robotId && !identity.environmentId) {
    return { state: current, transitioned: false };
  }

  const nowMsVal = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMsVal).toISOString();
  const prev = current.environmentContext ?? null;
  const prevObsMs = prev?.lastObservedAt ? Date.parse(prev.lastObservedAt) : NaN;
  const clockWentBackwards = Number.isFinite(prevObsMs) && nowMsVal < prevObsMs - 5_000;
  const sameSessionOrUnspecified = !prev?.sessionId || !identity.sessionId || prev.sessionId === identity.sessionId;
  const robotChanged = Boolean(prev?.robotId && identity.robotId && prev.robotId !== identity.robotId);
  const envIdChanged = Boolean(
    sameSessionOrUnspecified
    && prev?.environmentId
    && identity.environmentId
    && prev.environmentId !== identity.environmentId,
  );
  const simModeChanged = Boolean(prev && (prev.robotId || identity.robotId) && prev.isSimulated !== identity.isSimulated);
  const transitioned = !clockWentBackwards && (robotChanged || envIdChanged || simModeChanged);

  if (transitioned) {
    current.cueRecalledDesires = [];
    if (current.parkedObjectiveSummary) {
      const parkedRobot = current.parkedObjectiveSummary.robotId ?? null;
      const parkedSession = current.parkedObjectiveSummary.sessionId ?? null;
      const belongsToNewBody = Boolean(
        (!identity.robotId || parkedRobot === identity.robotId)
        && (!identity.sessionId || !parkedSession || parkedSession === identity.sessionId),
      );
      if (!belongsToNewBody) {
        current.parkedObjectiveSummary = null;
      }
    }
    if (current.activeInnerThread && current.activeInnerThreadScope) {
      const nextBodyScope: EmbodiedExecutionScope = {
        sessionId: identity.sessionId ?? prev?.sessionId ?? null,
        robotId: identity.robotId,
        environmentId: identity.environmentId,
        isSimulated: identity.isSimulated,
      };
      if (!matchesEmbodiedScope(current.activeInnerThreadScope, nextBodyScope)) {
        current.activeInnerThread = '';
        current.activeInnerThreadScope = null;
      }
    }
    current.environmentContext = {
      sessionId: identity.sessionId ?? prev?.sessionId ?? null,
      robotId: identity.robotId,
      environmentId: identity.environmentId,
      isSimulated: identity.isSimulated,
      enteredAt: nowIso,
      lastObservedAt: nowIso,
      ...(prev?.robotId ? { previousRobotId: prev.robotId } : {}),
      ...(prev?.environmentId ? { previousEnvironmentId: prev.environmentId } : {}),
      transitionedAt: nowIso,
      ...(identity.sceneSummary ? { sceneSummary: identity.sceneSummary } : {}),
    };
    current.updatedAt = nowIso;
    return {
      state: persistAndEmitForegroundMind(username, current),
      transitioned: true,
    };
  }

  if (clockWentBackwards) {
    current.environmentContext = {
      sessionId: identity.sessionId,
      robotId: identity.robotId,
      environmentId: identity.environmentId,
      isSimulated: identity.isSimulated,
      enteredAt: nowIso,
      lastObservedAt: nowIso,
      ...(identity.sceneSummary ? { sceneSummary: identity.sceneSummary } : {}),
    };
  } else {
    current.environmentContext = {
      sessionId: identity.sessionId ?? prev?.sessionId ?? null,
      robotId: identity.robotId ?? prev?.robotId ?? null,
      environmentId: identity.environmentId ?? prev?.environmentId ?? null,
      isSimulated: identity.robotId || identity.environmentId ? identity.isSimulated : (prev?.isSimulated ?? false),
      enteredAt: prev?.enteredAt ?? nowIso,
      lastObservedAt: nowIso,
      ...(prev?.previousRobotId ? { previousRobotId: prev.previousRobotId } : {}),
      ...(prev?.previousEnvironmentId ? { previousEnvironmentId: prev.previousEnvironmentId } : {}),
      ...(prev?.transitionedAt ? { transitionedAt: prev.transitionedAt } : {}),
      ...(() => {
        const nextScene = identity.sceneSummary || sanitizePlausibleSceneSummary(prev?.sceneSummary);
        return nextScene ? { sceneSummary: nextScene } : {};
      })(),
    };
  }

  if (options?.persistToDisk === true) {
    current.updatedAt = nowIso;
    return { state: persistAndEmitForegroundMind(username, current), transitioned: false };
  }

  const key = username.trim() || 'anonymous';
  const existing = foregroundMindCache.get(key);
  const storedCopy = cloneForegroundMindState(current);
  foregroundMindCache.set(key, { state: storedCopy, diskMtimeMs: existing?.diskMtimeMs });
  return { state: cloneForegroundMindState(storedCopy), transitioned: false };
}

export function recordShortTermGoalOutcomeInForegroundMind(
  username: string,
  outcome: ForegroundShortTermGoalOutcome,
): ForegroundMindState {
  const current = readForegroundMindState(username);
  const nowIso = normalizeIsoTimestamp(outcome.completedAt);
  const normalized: ForegroundShortTermGoalOutcome = {
    objectiveId: outcome.objectiveId.trim(),
    executionId: outcome.executionId.trim() || outcome.objectiveId.trim(),
    objective: compactSummary(outcome.objective, 200),
    status: outcome.status === 'failed' ? 'failed' : 'completed',
    summary: compactSummary(outcome.summary || outcome.objective, 240),
    sessionId: typeof outcome.sessionId === 'string' && outcome.sessionId.trim() ? outcome.sessionId.trim() : null,
    robotId: typeof outcome.robotId === 'string' && outcome.robotId.trim() ? outcome.robotId.trim() : null,
    completedAt: nowIso,
  };
  const retained = (current.recentShortTermOutcomes ?? []).filter(
    item => item.objectiveId !== normalized.objectiveId && item.executionId !== normalized.executionId,
  );
  current.recentShortTermOutcomes = [normalized, ...retained].slice(0, MAX_RECENT_SHORT_TERM_OUTCOMES);
  current.updatedAt = nowIso;
  return persistAndEmitForegroundMind(username, current);
}

/**
 * Builds a compact, attributed, purely factual JSON-serializable summary of the
 * companion's ongoing working mind for `Environment Mode` `messages[1]`,
 * `Reflector`, and `Desire Agent`.
 */
function isFreshResidueTimestamp(recordedAt: string | undefined, referenceNowMs: number | undefined, maxAgeMs: number): boolean {
  if (typeof referenceNowMs !== 'number' || !Number.isFinite(referenceNowMs)) return true;
  if (typeof recordedAt !== 'string' || !recordedAt.trim()) return false;
  const recordedMs = Date.parse(recordedAt);
  if (!Number.isFinite(recordedMs)) return false;
  const ageMs = referenceNowMs - recordedMs;
  return ageMs >= -60_000 && ageMs <= maxAgeMs;
}

export function buildSubconsciousCompanionContext(
  username: string,
  currentScope?: EmbodiedExecutionScope,
  referenceNowMs?: number,
): SubconsciousCompanionContextSummary {
  const state = readForegroundMindState(username);
  const envScopeMatches = Boolean(
    currentScope
    && state.environmentContext
    && matchesEmbodiedScope(
      { sessionId: state.environmentContext.sessionId, robotId: state.environmentContext.robotId },
      currentScope,
    ),
  );
  const effectiveScope: EmbodiedExecutionScope | undefined = currentScope
    ? {
        ...currentScope,
        ...(currentScope.environmentId === undefined && envScopeMatches && state.environmentContext?.environmentId
          ? { environmentId: state.environmentContext.environmentId }
          : {}),
        ...(currentScope.isSimulated === undefined && envScopeMatches && state.environmentContext
          ? { isSimulated: state.environmentContext.isSimulated }
          : {}),
      }
    : undefined;
  const scopedActiveInnerThread = state.activeInnerThread
    && (!effectiveScope
      || !state.activeInnerThreadScope
      || matchesEmbodiedScope(state.activeInnerThreadScope, effectiveScope))
    ? state.activeInnerThread
    : '';
  const scopedParked = state.parkedObjectiveSummary
    && (!effectiveScope
      || matchesEmbodiedScope(
        {
          sessionId: state.parkedObjectiveSummary.sessionId ?? null,
          robotId: state.parkedObjectiveSummary.robotId ?? null,
        },
        effectiveScope,
      ))
    ? state.parkedObjectiveSummary
    : null;
  const scopedOutcomes = (state.recentShortTermOutcomes ?? []).filter(item =>
    !effectiveScope
    || matchesEmbodiedScope({ sessionId: item.sessionId, robotId: item.robotId }, effectiveScope),
  );
  const freshOvernightDream = state.recentOvernightDream
    && isFreshResidueTimestamp(state.recentOvernightDream.recordedAt, referenceNowMs, OVERNIGHT_DREAM_RESIDUE_MS)
    ? state.recentOvernightDream
    : null;
  const freshDaydream = state.recentDaydream
    && isFreshResidueTimestamp(state.recentDaydream.recordedAt, referenceNowMs, DAYDREAM_RESIDUE_MS)
    ? state.recentDaydream
    : null;
  return {
    activeInnerThread: scopedActiveInnerThread,
    affect: {
      valence: Number(state.affect.valence.toFixed(3)),
      arousal: Number(state.affect.arousal.toFixed(3)),
      socialWarmth: Number(state.affect.socialWarmth.toFixed(3)),
      curiosityDrive: Number(state.affect.curiosityDrive.toFixed(3)),
      restlessness: Number(state.affect.restlessness.toFixed(3)),
      cognitiveLoad: Number(state.affect.cognitiveLoad.toFixed(3)),
    },
    activeFacet: state.activeFacet,
    recentOvernightDream: freshOvernightDream,
    recentDaydream: freshDaydream,
    cueRecalledDesires: state.cueRecalledDesires.map(d => ({
      ...d,
      resonanceScore: Number(d.resonanceScore.toFixed(3)),
    })),
    parkedObjective: scopedParked,
    ...(state.environmentContext ? { environmentContext: { ...state.environmentContext } } : {}),
    ...(scopedOutcomes.length > 0 ? { recentShortTermOutcomes: scopedOutcomes.map(item => ({ ...item })) } : {}),
    ...(state.humanPresence ? { humanPresence: { ...state.humanPresence } } : {}),
  };
}

/** Clears the in-memory `ForegroundMindState` cache (for process-restart tests or profile switch). */
export function clearForegroundEnvironmentContext(username?: string): void {
  if (username !== undefined) {
    const entry = foregroundMindCache.get(username.trim() || 'anonymous');
    if (entry?.state.environmentContext) delete entry.state.environmentContext;
    return;
  }
  for (const entry of foregroundMindCache.values()) {
    if (entry.state.environmentContext) delete entry.state.environmentContext;
  }
}

export function resetForegroundMindCache(username?: string): void {
  if (username !== undefined) {
    const key = username.trim() || 'anonymous';
    const pending = pendingDiskFlushes.get(key);
    if (pending) { clearImmediate(pending); pendingDiskFlushes.delete(key); }
    foregroundMindCache.delete(key);
  } else {
    for (const handle of pendingDiskFlushes.values()) clearImmediate(handle);
    pendingDiskFlushes.clear();
    foregroundMindCache.clear();
  }
}

registerForegroundMindHooks({ recordParkedObjective: recordParkedObjectiveInForegroundMind });
