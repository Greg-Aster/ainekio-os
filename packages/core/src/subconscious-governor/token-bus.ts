/**
 * Multimodal `StateTokenSet` Assembler (`SubconsciousCore` Input Token Bus)
 *
 * Projects all live companion streams — Body Control object/person tracks & SFace
 * identities, depth/IMU/joint/battery telemetry, SpatialCuriosity sectors,
 * Persona & homeostatic affect, standing goals, active & dormant Agency desires,
 * active & parked Durable Execution objectives, conversation & inner buffers,
 * and `ForegroundMindState` — into the 5 typed token groups of `StateTokenSet`
 * with zero semantic loss and `< 1 ms` CPU latency on warm ticks.
 */

import fs from 'node:fs';
import { extractCompactTurnSignals } from '../active-operator/salience-novelty.js';
import { loadConfig as loadActiveOperatorConfig } from '../active-operator/state-persister.js';
import { isOpenDesire, WAITING_DESIRE_STATUSES } from '../agency/lifecycle-policy.js';
import { getDesireFolderPath, listAllDesires } from '../agency/storage.js';
import type { Desire } from '../agency/types.js';
import { getBufferPathForUser, loadBufferForUser } from '../buffers/conversation-buffer.js';
import { openExecutionStore } from '../durable-execution/storage.js';
import type { ExecutionStore } from '../durable-execution/store.js';
import type { ExecutionObjective } from '../durable-execution/types.js';
import { ENCRYPTED_EXTENSION } from '../security/encryption.js';
import { currentEnvironmentPerception, type EnvironmentPerception } from '../environment-interface/perception.js';
import { getEnvironmentPerception, getLatestEnvironmentObservation } from '../environment-interface/store.js';
import { readFactualQuietHours } from '../environment-interface/tool-loop.js';
import type { EnvironmentNormalizedBox, EnvironmentObservation } from '../environment-interface/types.js';
import { getActiveFacet, loadPersonaCore, type PersonaCore } from '../auth/identity.js';
import { eventBus } from '../infrastructure/event-bus/client.js';
import type { RobotAutonomyActivityRecord } from '../nodes/robot-operator/autonomy-activity-history.node.js';
import { readActiveQueueItems } from '../queue/queue-persister.js';
import type { AutonomyMode, QueuedTask } from '../queue/types.js';
import { getQueueManager } from '../queue/unified-queue-manager.js';
import { readRobotOperatorBodyConnection } from '../robot/robot-operator.js';
import { isWithinSleepWindow, loadSleepConfig, type SleepConfig } from '../settings/sleep-config.js';
import { isSleepRuntimeActive } from '../settings/sleep-runtime.js';
import { resolvePath, storageClient } from '../storage/storage-client.js';
import { isImplausibleCompanionAffordanceLabel } from '../types/environment.js';
import { peekTTSQueue } from '../tts/delivery-queue.js';
import { getUserByUsername } from '../auth/users.js';
import {
  DEFAULT_SOCIAL_GREETING_COOLDOWN_MS, ENVIRONMENT_TRANSITION_WINDOW_MS, type EmbodiedExecutionScope,
  isOperationalStatusInnerEntry, isPersonGreetedRecently, matchesEmbodiedScope,
  readForegroundMindState, resolveExecutionEmbodiedScope, resolveObservationRobotId,
} from './foreground-mind.js';
import { cosineSimilarityFloat32, getSemanticEmbeddingSync } from './semantic-cache.js';
import {
  BODY_COMPUTE_SCALAR_DIM, GOAL_OBJECTIVE_SCALAR_DIM, MAX_GOAL_DESIRE_OBJECTIVES,
  MAX_SCENE_ENTITIES, MAX_STREAM_MEMORY_TOKENS, PERSONA_AFFECT_SCALAR_DIM,
  SCENE_ENTITY_SCALAR_DIM, STREAM_MEMORY_SCALAR_DIM, SUBCONSCIOUS_CONTRACT_VERSION,
  type BodyAndComputeToken, type ForegroundHumanPresenceState, type ForegroundMindState,
  type GoalDesireObjectiveToken, type PersonaAffectToken, type SceneEntityToken,
  type StateTokenSet, type StreamMemorySourceKind, type StreamMemoryToken,
} from './types.js';

function extractObservationCompassHeadingDeg(obs?: EnvironmentObservation | null): number | null {
  if (!obs?.state || typeof obs.state !== 'object') return null;
  const st = obs.state as Record<string, unknown>;
  const sc = st.spatialCuriosity && typeof st.spatialCuriosity === 'object' ? (st.spatialCuriosity as Record<string, unknown>) : null;
  if (typeof sc?.headingDeg === 'number' && Number.isFinite(sc.headingDeg)) return ((sc.headingDeg % 360) + 360) % 360;
  const imu = st.imu && typeof st.imu === 'object' ? (st.imu as Record<string, unknown>) : null;
  const rawYaw = imu?.yawDeg ?? imu?.yaw_deg ?? imu?.yaw;
  return typeof rawYaw === 'number' && Number.isFinite(rawYaw) ? ((rawYaw % 360) + 360) % 360 : null;
}

function wrapSignedPresenceAngle(deg: number): number {
  let d = deg % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return Object.is(d, -0) ? 0 : d;
}

function isAutoAssistantMsg(msg: { role?: string; meta?: Record<string, unknown> }): boolean {
  if ((msg.role || '').toLowerCase() !== 'assistant' || !msg.meta || typeof msg.meta !== 'object') return false;
  const m = msg.meta;
  return Boolean(
    m.origin === 'autonomy' || m.autonomy === true || m.source === 'autonomy' || m.source === 'parallel-reflex'
    || m.type === 'curiosity' || m.isCuriosityQuestion === true
    || m.dialogueSource === 'robot-autonomy-controller' || m.dialogueSource === 'curiosity',
  );
}

/**
 * Computes pure factual human sighting/speech recency (raw elapsed seconds),
 * IMU-yaw-compensated last-seen egocentric bearing (when observed in session),
 * and raw unanswered autonomous utterance count since the last human turn.
 */
export function deriveHumanPresenceState(params: {
  username: string; personaHumanName?: string | null; foregroundMind: ForegroundMindState;
  sceneEntities?: readonly SceneEntityToken[]; observation?: EnvironmentObservation | null;
  conversationMessages?: ReadonlyArray<{ role: string; content: string; timestamp?: number; meta?: Record<string, unknown> }>;
  nowMs?: number;
}): ForegroundHumanPresenceState | null {
  const nowMs = params.nowMs ?? Date.now();
  const currentHeadingDeg = extractObservationCompassHeadingDeg(params.observation);
  const conv = params.conversationMessages !== undefined
    ? params.conversationMessages
    : (params.username && params.username !== 'anonymous'
        ? (() => { try { return loadBufferForUser(params.username, 'conversation').messages; } catch { return []; } })()
        : []);
  let latestUserMs: number | null = null;
  let latestUserSpeaker = '';
  for (const m of conv) {
    if ((m.role || '').toLowerCase() !== 'user' || !m.content?.trim()) continue;
    const ts = parseTsMs(m.timestamp);
    if (ts !== null && (latestUserMs === null || ts > latestUserMs)) {
      latestUserMs = ts;
      const spk = typeof m.meta?.speaker === 'string' ? m.meta.speaker.trim() : '';
      if (spk && spk.toLowerCase() !== 'user' && spk.toLowerCase() !== 'anonymous') latestUserSpeaker = spk;
    }
  }
  let unansweredCount = 0;
  let latestAutoSpeechMs: number | null = null;
  for (const m of conv) {
    if (!m.content?.trim() || !isAutoAssistantMsg(m)) continue;
    const ts = parseTsMs(m.timestamp);
    if (ts !== null && (latestUserMs === null || ts > latestUserMs)) {
      unansweredCount += 1;
      if (latestAutoSpeechMs === null || ts > latestAutoSpeechMs) latestAutoSpeechMs = ts;
    }
  }
  const visiblePeople = (params.sceneEntities ?? []).filter(e => (e.scalars[0] ?? 0) >= 0.5 || Boolean(e.personName));
  const visiblePrimary = visiblePeople.find(e => e.relationship === 'owner')
    ?? visiblePeople.find(e => e.relationship === 'known') ?? visiblePeople[0] ?? null;
  const priorPresence = params.foregroundMind.humanPresence ?? null;
  const newestEncounter = Object.values(params.foregroundMind.recentEncounters ?? {})
    .slice().sort((a, b) => (parseTsMs(b.lastSeenAt) ?? 0) - (parseTsMs(a.lastSeenAt) ?? 0))[0] ?? null;
  const fallbackName = (params.personaHumanName ?? '').trim() || latestUserSpeaker || priorPresence?.personName
    || newestEncounter?.personName || (params.username && params.username !== 'anonymous' ? params.username.trim() : '');
  const lastHeardMs = parseTsMs(latestUserMs !== null ? new Date(latestUserMs).toISOString() : (priorPresence?.lastHeardAt ?? null));
  const secondsSinceLastHeard = lastHeardMs !== null ? Math.max(0, Math.round((nowMs - lastHeardMs) / 1000)) : null;
  const unansweredAutonomousCount = conv.length > 0 ? unansweredCount : (priorPresence?.unansweredAutonomousCount ?? 0);
  const effectiveAutoMs = latestAutoSpeechMs ?? parseTsMs(priorPresence?.lastAutonomousSpeechAt);
  const secondsSinceLastAutonomousSpeech = effectiveAutoMs !== null ? Math.max(0, Math.round((nowMs - effectiveAutoMs) / 1000)) : null;
  if (visiblePrimary) {
    const egocentricBearingDeg = Number(wrapSignedPresenceAngle(visiblePrimary.bearingDeg).toFixed(1));
    const worldDirectionDeg = currentHeadingDeg !== null
      ? Number((((currentHeadingDeg + egocentricBearingDeg) % 360 + 360) % 360).toFixed(1)) : (priorPresence?.worldDirectionDeg ?? null);
    return {
      personName: visiblePrimary.personName?.trim() || fallbackName || 'person', relationship: visiblePrimary.relationship ?? 'known',
      currentlyVisible: true, lastSeenAt: new Date(nowMs).toISOString(), secondsSinceLastSeen: 0,
      ...(lastHeardMs !== null ? { lastHeardAt: new Date(lastHeardMs).toISOString(), secondsSinceLastHeard: secondsSinceLastHeard! } : {}),
      egocentricBearingDeg, ...(worldDirectionDeg !== null ? { worldDirectionDeg } : {}), rangeMeters: visiblePrimary.rangeMeters,
      unansweredAutonomousCount,
      ...(effectiveAutoMs !== null ? { lastAutonomousSpeechAt: new Date(effectiveAutoMs).toISOString(), secondsSinceLastAutonomousSpeech: secondsSinceLastAutonomousSpeech! } : {}),
    };
  }
  const lastSeenMs = parseTsMs(priorPresence?.lastSeenAt ?? newestEncounter?.lastSeenAt ?? null);
  if (lastSeenMs === null && lastHeardMs === null && unansweredAutonomousCount === 0) return null;
  const secondsSinceLastSeen = lastSeenMs !== null ? Math.max(0, Math.round((nowMs - lastSeenMs) / 1000)) : null;
  const worldDirectionDeg = priorPresence?.worldDirectionDeg ?? null;
  let egocentricBearingDeg = priorPresence?.egocentricBearingDeg ?? (newestEncounter ? Number(wrapSignedPresenceAngle(newestEncounter.bearingDeg).toFixed(1)) : null);
  if (worldDirectionDeg !== null && currentHeadingDeg !== null) egocentricBearingDeg = Number(wrapSignedPresenceAngle(worldDirectionDeg - currentHeadingDeg).toFixed(1));
  return {
    personName: fallbackName || 'person', relationship: priorPresence?.relationship ?? newestEncounter?.relationship ?? 'owner',
    currentlyVisible: false,
    ...(lastSeenMs !== null ? { lastSeenAt: new Date(lastSeenMs).toISOString(), secondsSinceLastSeen: secondsSinceLastSeen! } : {}),
    ...(lastHeardMs !== null ? { lastHeardAt: new Date(lastHeardMs).toISOString(), secondsSinceLastHeard: secondsSinceLastHeard! } : {}),
    ...(egocentricBearingDeg !== null ? { egocentricBearingDeg } : {}), ...(worldDirectionDeg !== null ? { worldDirectionDeg } : {}),
    rangeMeters: priorPresence?.rangeMeters ?? newestEncounter?.rangeMeters ?? null,
    unansweredAutonomousCount,
    ...(effectiveAutoMs !== null ? { lastAutonomousSpeechAt: new Date(effectiveAutoMs).toISOString(), secondsSinceLastAutonomousSpeech: secondsSinceLastAutonomousSpeech! } : {}),
  };
}

const CAMERA_HFOV_DEG = 62;
const JUST_APPEARED_WINDOW_MS = 2_500;
const ENTITY_TRACK_STALE_MS = 30_000;
const OVERNIGHT_DREAM_RESIDUE_MS = 18 * 3_600_000;
const DAYDREAM_RESIDUE_MS = 4 * 3_600_000;
const STREAM_WORKING_MEMORY_MAX_AGE_MS = 2 * 3_600_000;
const COMPANION_STATE_TTL_MS = 2_000;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

interface EntityTrackHistory { bearingDeg: number; rangeM: number | null; firstSeenMs: number; lastSeenMs: number; }
interface SessionBusRuntimeState { tickIndex: number; lastTickAtMs: number; tracks: Map<string, EntityTrackHistory>; }
interface CachedDesiresEntry {
  wallFetchedAtMs: number; simNowMs: number; foldersDirPath: string | null;
  foldersStatSig: string | null; manifestSigs: Array<{ path: string; sig: string }>; desires: Desire[];
}
interface CachedPersonaHintsEntry {
  wallFetchedAtMs: number; simNowMs: number; persona: PersonaCore | null; activeFacet: string;
  baseOwnerHints: string[]; baseKnownHints: string[]; sleepConfig: SleepConfig | null;
  quietHoursActive: boolean; configuredMode: AutonomyMode;
}
interface ScopedParkedGoal { goal: ExecutionObjective; scope: EmbodiedExecutionScope; }
interface CachedProjectedTasksEntry {
  wallFetchedAtMs: number; simNowMs: number; dbPath: string | null; dbStatSig: string | null;
  walStatSig: string | null; currentTask: ExecutionObjective | null; parkedGoals: ScopedParkedGoal[];
}

interface CachedBuffersEntry {
  wallFetchedAtMs: number;
  simNowMs: number;
  convPath: string | null;
  convStatSig: string | null;
  innerPath: string | null;
  innerStatSig: string | null;
  convMessages: Array<{ role: string; content: string; timestamp?: number; meta?: Record<string, unknown> }>;
  innerMessages: Array<{ role: string; content: string; timestamp?: number; meta?: Record<string, unknown> }>;
}

interface CachedTtsSpeakingEntry {
  wallFetchedAtMs: number;
  simNowMs: number;
  speaking: boolean;
}

const sessionRuntimeStates = new Map<string, SessionBusRuntimeState>();
const perUserDesiresCache = new Map<string, CachedDesiresEntry>();
const perUserPersonaHintsCache = new Map<string, CachedPersonaHintsEntry>();
const perUserProjectedTasksCache = new Map<string, CachedProjectedTasksEntry>();
const perUserBuffersCache = new Map<string, CachedBuffersEntry>();
const perUserTtsSpeakingCache = new Map<string, CachedTtsSpeakingEntry>();
let agencySubscriptionRegistered = false;

function ensureAgencyChangedSubscription(): void {
  if (agencySubscriptionRegistered) return;
  agencySubscriptionRegistered = true;
  try {
    eventBus.subscribe(event => {
      if (event.event === 'agency.changed') {
        const changedUser = typeof event.data?.username === 'string'
          ? event.data.username.trim()
          : '';
        if (changedUser) {
          perUserDesiresCache.delete(changedUser);
        } else {
          perUserDesiresCache.clear();
        }
      }
    });
  } catch {
    // Best-effort eventBus subscription.
  }
}

function isTtlFresh(wallFetchedAtMs: number, cachedSimNowMs: number, nowMs: number, wallNowMs: number): boolean {
  return wallNowMs - wallFetchedAtMs < COMPANION_STATE_TTL_MS
    && Math.abs(nowMs - cachedSimNowMs) < COMPANION_STATE_TTL_MS;
}

function readStatSignature(targetPath: string | null): string | null {
  if (!targetPath) return null;
  try {
    const stat = fs.statSync(targetPath, { bigint: true, throwIfNoEntry: false })
      ?? fs.statSync(`${targetPath}${ENCRYPTED_EXTENSION}`, { bigint: true, throwIfNoEntry: false });
    if (!stat) return 'missing';
    return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.size}`;
  } catch {
    return null;
  }
}

export function resetTokenBusSessionState(username?: string): void {
  if (!username) {
    sessionRuntimeStates.clear();
    perUserDesiresCache.clear();
    perUserPersonaHintsCache.clear();
    perUserProjectedTasksCache.clear();
    perUserBuffersCache.clear();
    perUserTtsSpeakingCache.clear();
    return;
  }
  const trimmed = username.trim();
  const prefix = `${trimmed}:`;
  for (const key of sessionRuntimeStates.keys()) {
    if (key.startsWith(prefix)) {
      sessionRuntimeStates.delete(key);
    }
  }
  perUserDesiresCache.delete(trimmed);
  perUserPersonaHintsCache.delete(trimmed);
  perUserProjectedTasksCache.delete(trimmed);
  perUserBuffersCache.delete(trimmed);
  perUserTtsSpeakingCache.delete(trimmed);
}

export interface AssembleStateTokenSetParams {
  username: string;
  nowMs?: number;
  timeZone?: string;
  mode?: AutonomyMode;
  sessionId?: string;
  bodyConnected?: boolean;
  observation?: EnvironmentObservation | null;
  perception?: EnvironmentPerception | null;
  store?: ExecutionStore | null;
  queueItems?: QueuedTask[];
  activity?: RobotAutonomyActivityRecord[];
  desires?: Desire[];
  persona?: PersonaCore | null;
  activeFacet?: string;
  foregroundMind?: ForegroundMindState;
  speakingAloud?: boolean;
  greetingCooldownMs?: number;
  lastEscalationAtMs?: number | null;
  triggerEmbeddingWarm?: boolean;
  conversationMessages?: Array<{ role: string; content: string; timestamp?: number; meta?: Record<string, unknown> }>;
  innerMessages?: Array<{ role: string; content: string; timestamp?: number; meta?: Record<string, unknown> }>;
}

function clamp(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.max(min, Math.min(max, val));
}

function clamp01(val: number): number {
  return clamp(val, 0, 1);
}

function asObj(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function finiteNum(val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

function parseTsMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) return num;
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

function wrapSignedAngleDeg(deg: number): number {
  let d = deg % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return Object.is(d, -0) ? 0 : d;
}

function resolveLocalFractionalHour(timestampMs: number, timeZone?: string): number {
  const date = new Date(timestampMs);
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone || 'UTC',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date);
    const hour = Number(parts.find(p => p.type === 'hour')?.value ?? 0);
    const minute = Number(parts.find(p => p.type === 'minute')?.value ?? 0);
    const second = Number(parts.find(p => p.type === 'second')?.value ?? 0);
    return hour + minute / 60 + second / 3600;
  } catch {
    return date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600;
  }
}

function compactText(raw: string, maxChars = 240): string {
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/<\/?think>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

function computeBaseOwnerIdentityHints(
  username: string,
  persona: PersonaCore | null,
): { baseOwnerHints: string[]; baseKnownHints: string[] } {
  const ownerHints = new Set<string>(['owner']);
  const knownHints = new Set<string>();

  const addOwnerToken = (raw?: string | null) => {
    if (!raw || typeof raw !== 'string') return;
    const cleaned = raw.trim().toLowerCase();
    if (!cleaned) return;
    ownerHints.add(cleaned);
    const firstWord = cleaned.split(/[\s_-]+/)[0];
    if (firstWord && firstWord.length >= 3) {
      ownerHints.add(firstWord);
    }
  };

  const trimmedUser = username.trim();
  if (trimmedUser && trimmedUser !== 'anonymous') {
    addOwnerToken(trimmedUser);
    try {
      const userRecord = getUserByUsername(trimmedUser);
      if (userRecord?.role === 'owner') {
        addOwnerToken(userRecord.metadata?.displayName);
      }
    } catch {
      // Ignore lookup failures in isolated fixtures.
    }
  }

  if (persona?.identity?.humanName) {
    addOwnerToken(persona.identity.humanName);
  }

  if (trimmedUser && trimmedUser !== 'anonymous') {
    try {
      const relRead = storageClient.readSync({
        username: trimmedUser,
        category: 'config',
        subcategory: 'persona',
        relativePath: 'relationships.json',
        encoding: 'utf8',
      });
      if (relRead.success && typeof relRead.data === 'string' && relRead.data.trim()) {
        const parsed = JSON.parse(relRead.data) as { relationships?: Array<Record<string, unknown>> };
        if (Array.isArray(parsed.relationships)) {
          for (const rel of parsed.relationships) {
            const relId = typeof rel.id === 'string' ? rel.id.trim().toLowerCase() : '';
            const relName = typeof rel.name === 'string' ? rel.name.trim().toLowerCase() : '';
            const relType = typeof rel.type === 'string' ? rel.type.trim().toLowerCase() : '';
            if (
              relId === 'owner'
              || ['owner', 'creator', 'self', 'primary_user', 'human_owner'].includes(relType)
            ) {
              addOwnerToken(relId);
              addOwnerToken(relName);
            } else if (relName) {
              knownHints.add(relName);
              if (relId) knownHints.add(relId);
            }
          }
        }
      }
    } catch {
      // Optional relationships file may be absent or locked.
    }
  }

  return {
    baseOwnerHints: [...ownerHints],
    baseKnownHints: [...knownHints],
  };
}

function getCachedPersonaAndHints(username: string, nowMs: number): CachedPersonaHintsEntry {
  const wallNowMs = Date.now();
  const cached = perUserPersonaHintsCache.get(username);
  if (cached && isTtlFresh(cached.wallFetchedAtMs, cached.simNowMs, nowMs, wallNowMs)) {
    return cached;
  }

  let persona: PersonaCore | null = null;
  let activeFacet = '';
  let sleepConfig: SleepConfig | null = null;

  if (username && username !== 'anonymous') {
    try {
      persona = loadPersonaCore(username);
    } catch {
      persona = null;
    }
    try {
      activeFacet = getActiveFacet(username);
    } catch {
      activeFacet = '';
    }
    try {
      sleepConfig = loadSleepConfig(username);
    } catch {
      sleepConfig = null;
    }
  }

  const { baseOwnerHints, baseKnownHints } = computeBaseOwnerIdentityHints(username, persona);
  const quietHoursActive = readFactualQuietHours(new Date(nowMs)).active;
  const configuredMode = loadActiveOperatorConfig().autonomyMode;

  const entry: CachedPersonaHintsEntry = {
    wallFetchedAtMs: wallNowMs,
    simNowMs: nowMs,
    persona,
    activeFacet,
    baseOwnerHints,
    baseKnownHints,
    sleepConfig,
    quietHoursActive,
    configuredMode,
  };
  perUserPersonaHintsCache.set(username, entry);
  return entry;
}

function resolveOwnerIdentityHints(
  username: string,
  persona: PersonaCore | null,
  foregroundMind: ForegroundMindState,
  cachedBase?: { baseOwnerHints: string[]; baseKnownHints: string[] } | null,
): { ownerHints: Set<string>; knownHints: Set<string> } {
  const base = cachedBase ?? computeBaseOwnerIdentityHints(username, persona);
  const ownerHints = new Set<string>(base.baseOwnerHints);
  const knownHints = new Set<string>(base.baseKnownHints);

  if (persona?.identity?.humanName) {
    const cleanHuman = persona.identity.humanName.trim().toLowerCase();
    if (cleanHuman) {
      ownerHints.add(cleanHuman);
      const first = cleanHuman.split(/[\s_-]+/)[0];
      if (first && first.length >= 3) ownerHints.add(first);
    }
  }

  for (const enc of Object.values(foregroundMind.recentEncounters)) {
    if (enc.relationship === 'owner') {
      const clean = enc.personName.trim().toLowerCase();
      if (clean) {
        ownerHints.add(clean);
        const first = clean.split(/[\s_-]+/)[0];
        if (first && first.length >= 3) ownerHints.add(first);
      }
    } else if (enc.relationship === 'known') {
      knownHints.add(enc.personName.trim().toLowerCase());
    }
  }

  return { ownerHints, knownHints };
}

async function loadDesiresCached(username: string, nowMs: number): Promise<Desire[]> {
  if (!username || username === 'anonymous') return [];
  ensureAgencyChangedSubscription();

  const wallNowMs = Date.now();
  const cached = perUserDesiresCache.get(username);
  if (cached && isTtlFresh(cached.wallFetchedAtMs, cached.simNowMs, nowMs, wallNowMs)) {
    // Fast stat-signature guard (~10 us) ensures in-process or CLI `saveDesire` /
    // `deleteDesire` invalidates immediately even when `eventBus` WS is offline.
    const currentFoldersSig = readStatSignature(cached.foldersDirPath);
    if (currentFoldersSig !== null && currentFoldersSig === cached.foldersStatSig) {
      let manifestsUnchanged = true;
      for (let i = 0; i < cached.manifestSigs.length; i += 1) {
        const item = cached.manifestSigs[i]!;
        if (readStatSignature(item.path) !== item.sig) {
          manifestsUnchanged = false;
          break;
        }
      }
      if (manifestsUnchanged) {
        return cached.desires;
      }
    }
  }

  let desires: Desire[] = [];
  try {
    desires = await listAllDesires(username);
  } catch {
    desires = [];
  }

  const foldersResolved = storageClient.resolvePath({
    username,
    category: 'config',
    subcategory: 'desires',
    relativePath: 'folders',
  });
  const foldersDirPath = foldersResolved.success && foldersResolved.path ? foldersResolved.path : null;
  const foldersStatSig = readStatSignature(foldersDirPath);
  const manifestSigs: Array<{ path: string; sig: string }> = [];

  if (foldersDirPath) {
    for (const d of desires) {
      try {
        const relFolder = getDesireFolderPath(d.id);
        const manifestResolved = storageClient.resolvePath({
          username,
          category: 'config',
          subcategory: 'desires',
          relativePath: `${relFolder}/manifest.json`,
        });
        if (manifestResolved.success && manifestResolved.path) {
          const sig = readStatSignature(manifestResolved.path);
          if (sig !== null) {
            manifestSigs.push({ path: manifestResolved.path, sig });
          }
        }
      } catch {
        // Ignore legacy non-folder desire path resolution.
      }
    }
  }

  perUserDesiresCache.set(username, {
    wallFetchedAtMs: Date.now(),
    simNowMs: nowMs,
    foldersDirPath,
    foldersStatSig,
    manifestSigs,
    desires,
  });
  return desires;
}

function loadBuffersCached(username: string, nowMs: number): {
  convMessages: Array<{ role: string; content: string; timestamp?: number; meta?: Record<string, unknown> }>;
  innerMessages: Array<{ role: string; content: string; timestamp?: number; meta?: Record<string, unknown> }>;
} {
  if (!username || username === 'anonymous') {
    return { convMessages: [], innerMessages: [] };
  }
  const wallNowMs = Date.now();
  const cached = perUserBuffersCache.get(username);
  if (cached && isTtlFresh(cached.wallFetchedAtMs, cached.simNowMs, nowMs, wallNowMs)) {
    const convSig = readStatSignature(cached.convPath);
    const innerSig = readStatSignature(cached.innerPath);
    if (
      convSig !== null
      && innerSig !== null
      && convSig === cached.convStatSig
      && innerSig === cached.innerStatSig
    ) {
      return {
        convMessages: cached.convMessages,
        innerMessages: cached.innerMessages,
      };
    }
  }

  let convPath: string | null = null;
  let innerPath: string | null = null;
  try { convPath = getBufferPathForUser(username, 'conversation'); } catch { convPath = null; }
  try { innerPath = getBufferPathForUser(username, 'inner'); } catch { innerPath = null; }

  let convMessages: Array<{ role: string; content: string; timestamp?: number; meta?: Record<string, unknown> }> = [];
  let innerMessages: Array<{ role: string; content: string; timestamp?: number; meta?: Record<string, unknown> }> = [];
  try {
    convMessages = loadBufferForUser(username, 'conversation').messages.slice(-20);
  } catch {
    convMessages = [];
  }
  try {
    innerMessages = loadBufferForUser(username, 'inner').messages.slice(-24);
  } catch {
    innerMessages = [];
  }

  perUserBuffersCache.set(username, {
    wallFetchedAtMs: wallNowMs,
    simNowMs: nowMs,
    convPath,
    convStatSig: readStatSignature(convPath),
    innerPath,
    innerStatSig: readStatSignature(innerPath),
    convMessages,
    innerMessages,
  });
  return { convMessages, innerMessages };
}

function resolveInFlightEnvironmentObjectiveFallback(
  store: ExecutionStore,
  username: string,
  nowMs: number,
): ExecutionObjective | null {
  try {
    for (const rec of store.active(username)) {
      if (!['running', 'waiting'].includes(rec.status) || rec.cancelledAt !== null) continue;
      const graphId = (rec.definition?.graphId ?? '').trim().toLowerCase();
      if (
        graphId.includes('autonomy-controller')
        || graphId === 'active operator'
        || graphId.includes('environment-conversation')
        || graphId.includes('active-task')
      ) {
        continue;
      }
      const cognitiveMode = store.entryOrNull(rec.executionId, ['context', 'cognitiveMode']);
      if (cognitiveMode !== 'environment' && !graphId.includes('environment')) continue;

      const resumedObj = asObj(
        store.entryOrNull(rec.executionId, ['context', 'robotOperatorContext', 'resumedObjective']),
      );
      const plannerDec = asObj(
        store.entryOrNull(rec.executionId, ['context', 'robotOperatorContext', 'plannerDecision']),
      );
      const rawUserMsg = store.entryOrNull(rec.executionId, ['context', 'userMessage']);
      const objectiveText = (typeof resumedObj?.objective === 'string' && resumedObj.objective.trim())
        || (typeof plannerDec?.instruction === 'string' && plannerDec.instruction.trim())
        || (typeof rawUserMsg === 'string' && rawUserMsg.trim())
        || '';
      if (!objectiveText) continue;

      const objectiveId = (typeof resumedObj?.objectiveId === 'string' && resumedObj.objectiveId.trim())
        || rec.executionId;
      const instructionText = (typeof plannerDec?.instruction === 'string' && plannerDec.instruction.trim())
        || objectiveText;
      const completionCriteria = (typeof resumedObj?.completionCriteria === 'string' && resumedObj.completionCriteria.trim())
        || objectiveText;

      const fallbackObjective: ExecutionObjective = {
        objectiveId,
        executionId: rec.executionId,
        objective: objectiveText,
        instruction: instructionText,
        completionCriteria,
        source: plannerDec ? 'autonomy' : 'user',
        decision: {
          outcome: 'continue',
          reason: (typeof plannerDec?.reason === 'string' && plannerDec.reason.trim()) || 'In-flight embodied execution',
          objectiveComplete: false,
        },
        selectedAction: null,
        actionId: '',
        actionStatus: 'running',
        feedback: null,
        baselineFrame: null,
        executionStatus: rec.status,
        updatedAt: new Date(rec.updatedAt || nowMs).toISOString(),
      };
      return fallbackObjective;
    }
  } catch {
    // Ignore fallback lookup errors on minimal mock stores
  }
  return null;
}

function loadProjectedTasksCached(
  username: string,
  nowMs: number,
  currentScope: EmbodiedExecutionScope,
): {
  currentTask: ExecutionObjective | null;
  parkedGoals: ExecutionObjective[];
} {
  if (!username || username === 'anonymous') {
    return { currentTask: null, parkedGoals: [] };
  }
  const wallNowMs = Date.now();
  const cached = perUserProjectedTasksCache.get(username);
  if (cached && isTtlFresh(cached.wallFetchedAtMs, cached.simNowMs, nowMs, wallNowMs)) {
    const dbSig = readStatSignature(cached.dbPath);
    const walSig = cached.dbPath ? readStatSignature(`${cached.dbPath}-wal`) : null;
    if (dbSig !== null && dbSig === cached.dbStatSig && walSig === cached.walStatSig) {
      return {
        currentTask: cached.currentTask,
        parkedGoals: cached.parkedGoals
          .filter(entry => matchesEmbodiedScope(entry.scope, currentScope))
          .map(entry => entry.goal),
      };
    }
  }

  const resolved = resolvePath({
    username,
    category: 'state',
    subcategory: 'sessions',
    relativePath: 'executions.sqlite',
  });
  const dbPath = resolved.success && resolved.path ? resolved.path : null;
  const dbPreSig = readStatSignature(dbPath);
  if (dbPreSig === 'missing') {
    perUserProjectedTasksCache.set(username, {
      wallFetchedAtMs: wallNowMs,
      simNowMs: nowMs,
      dbPath,
      dbStatSig: 'missing',
      walStatSig: 'missing',
      currentTask: null,
      parkedGoals: [],
    });
    return { currentTask: null, parkedGoals: [] };
  }

  let currentTask: ExecutionObjective | null = null;
  let parkedGoals: ScopedParkedGoal[] = [];
  let ownStore: ExecutionStore | null = null;
  try {
    ownStore = openExecutionStore(username);
    const projected = ownStore.projectedTasks(username);
    currentTask = projected.currentTask ?? resolveInFlightEnvironmentObjectiveFallback(ownStore, username, nowMs);
    parkedGoals = projected.parkedGoals.map(goal => ({
      goal,
      scope: resolveExecutionEmbodiedScope(ownStore, goal.executionId),
    }));
  } catch {
    currentTask = null;
    parkedGoals = [];
  } finally {
    ownStore?.close();
  }

  perUserProjectedTasksCache.set(username, {
    wallFetchedAtMs: Date.now(),
    simNowMs: nowMs,
    dbPath,
    dbStatSig: readStatSignature(dbPath),
    walStatSig: dbPath ? readStatSignature(`${dbPath}-wal`) : null,
    currentTask,
    parkedGoals,
  });
  return {
    currentTask,
    parkedGoals: parkedGoals
      .filter(entry => matchesEmbodiedScope(entry.scope, currentScope))
      .map(entry => entry.goal),
  };
}

function estimateHorizontalBearingDegFromBox(
  box?: EnvironmentNormalizedBox | Record<string, unknown> | null,
  hfovDeg = CAMERA_HFOV_DEG,
): number | null {
  if (!box) return null;
  const x = finiteNum(box.x);
  const width = finiteNum(box.width);
  if (x === null || width === null || width <= 0) return null;
  const cx = x + width / 2;
  if (!Number.isFinite(cx)) return null;
  return Number(((0.5 - cx) * hfovDeg).toFixed(2));
}

function estimateRangeMetersFromObject(
  rawObj: Record<string, unknown>,
  box: Record<string, unknown> | null,
  isPerson: boolean,
  trackId: string,
  label: string,
  locoTarget: Record<string, unknown> | null,
  affordances: Array<Record<string, unknown>>,
): number | null {
  const groundRangeObj = asObj(rawObj.groundRange);
  const depthObj = asObj(rawObj.depth);
  const directCandidates = [
    rawObj.rangeMeters,
    rawObj.rangeMetres,
    rawObj.groundRange,
    groundRangeObj?.rangeMeters,
    groundRangeObj?.rangeMetres,
    groundRangeObj?.metres,
    rawObj.depthMeters,
    rawObj.depth,
    depthObj?.rangeMeters,
    depthObj?.rangeMetres,
    depthObj?.clearanceM,
  ];
  for (const candidate of directCandidates) {
    const val = finiteNum(candidate);
    if (val !== null && val > 0) {
      return Number(clamp(val, 0.1, 12.0).toFixed(3));
    }
  }

  if (locoTarget && locoTarget.available !== false) {
    const targetTrack = typeof locoTarget.trackId === 'string' ? locoTarget.trackId : '';
    const targetRange = finiteNum(locoTarget.rangeMetres ?? locoTarget.rangeMeters);
    if (targetRange !== null && targetRange > 0 && targetTrack && targetTrack === trackId) {
      return Number(clamp(targetRange, 0.1, 12.0).toFixed(3));
    }
  }

  for (const aff of affordances) {
    const affRange = finiteNum(aff.rangeMeters ?? aff.rangeMetres);
    if (affRange === null || affRange <= 0) continue;
    const affId = typeof aff.id === 'string' ? aff.id : '';
    const affTarget = typeof aff.target === 'string' ? aff.target : '';
    if ((trackId && affId.includes(trackId)) || (label && affTarget.toLowerCase() === label.toLowerCase())) {
      return Number(clamp(affRange, 0.1, 12.0).toFixed(3));
    }
  }

  const boxHeight = finiteNum(box?.height);
  if (boxHeight !== null && boxHeight > 0.01) {
    const scaleMeters = isPerson ? 0.85 : 0.35;
    const minHeight = isPerson ? 0.08 : 0.05;
    const minRange = isPerson ? 0.35 : 0.25;
    const estimated = clamp(scaleMeters / Math.max(minHeight, boxHeight), minRange, 6.0);
    return Number(estimated.toFixed(3));
  }

  return null;
}

function extractRawPerceptionObjects(
  observation: EnvironmentObservation | null | undefined,
  explicitPerception: EnvironmentPerception | null | undefined,
  sessionId: string | null,
  bodyConnected: boolean,
  nowMs: number,
): Array<Record<string, unknown>> {
  if (!bodyConnected) return [];

  if (explicitPerception && Array.isArray(explicitPerception.objects)) {
    const expiresMs = Date.parse(explicitPerception.expiresAt || '');
    if (!Number.isFinite(expiresMs) || expiresMs > nowMs) {
      return explicitPerception.objects.map(o => o as unknown as Record<string, unknown>);
    }
    return [];
  }

  if (observation) {
    try {
      const strict = currentEnvironmentPerception(observation, observation.state?.perception, nowMs);
      if (strict && Array.isArray(strict.objects)) {
        return strict.objects.map(o => o as unknown as Record<string, unknown>);
      }
    } catch {
      // Fallback to direct observation.state.perception inspection for lightweight fixtures
      // or OWLv2/depth-augmented perception payloads.
    }

    const rawPerc = asObj(observation.state?.perception);
    if (rawPerc && Array.isArray(rawPerc.objects)) {
      const bodyRec = asObj(observation.state?.body);
      if (bodyRec?.authenticated === false || bodyRec?.cameraReady === false) {
        return [];
      }
      const expiresMs = typeof rawPerc.expiresAt === 'string' ? Date.parse(rawPerc.expiresAt) : NaN;
      if (!Number.isFinite(expiresMs) || expiresMs > nowMs) {
        return rawPerc.objects
          .map(asObj)
          .filter((item): item is Record<string, unknown> => item !== null);
      }
    }
    return [];
  }

  if (sessionId) {
    try {
      const bridgePerc = getEnvironmentPerception(sessionId);
      if (bridgePerc && Array.isArray(bridgePerc.objects)) {
        return bridgePerc.objects.map(o => o as unknown as Record<string, unknown>);
      }
    } catch {
      // Ignore bridge lookup errors.
    }
  }

  return [];
}

function assembleSceneEntityTokens(params: {
  username: string;
  nowMs: number;
  bodyConnected: boolean;
  observation: EnvironmentObservation | null | undefined;
  explicitPerception: EnvironmentPerception | null | undefined;
  sessionId: string | null;
  persona: PersonaCore | null;
  cachedIdentityHints?: { baseOwnerHints: string[]; baseKnownHints: string[] } | null;
  foregroundMind: ForegroundMindState;
  runtimeState: SessionBusRuntimeState;
  greetingCooldownMs: number;
  triggerEmbeddingWarm: boolean;
}): SceneEntityToken[] {
  const rawObjects = extractRawPerceptionObjects(
    params.observation,
    params.explicitPerception,
    params.sessionId,
    params.bodyConnected,
    params.nowMs,
  );

  // Prune stale tracks older than ENTITY_TRACK_STALE_MS
  for (const [key, track] of params.runtimeState.tracks.entries()) {
    if (params.nowMs - track.lastSeenMs > ENTITY_TRACK_STALE_MS) {
      params.runtimeState.tracks.delete(key);
    }
  }

  if (rawObjects.length === 0) {
    return [];
  }

  const { ownerHints } = resolveOwnerIdentityHints(
    params.username,
    params.persona,
    params.foregroundMind,
    params.cachedIdentityHints,
  );
  const usernameLower = params.username.trim().toLowerCase();

  const st = asObj(params.observation?.state);
  const locoMeas = asObj(st?.locomotionMeasurement);
  const locoTarget = asObj(locoMeas?.target);
  const spatialRec = asObj(st?.spatialCuriosity);
  const trackedObjects = Array.isArray(spatialRec?.trackedObjects)
    ? spatialRec!.trackedObjects
        .map(asObj)
        .filter((x): x is Record<string, unknown> => x !== null && !isImplausibleCompanionAffordanceLabel(x.label) && !isImplausibleCompanionAffordanceLabel(x.target))
    : [];
  const affordances = Array.isArray(spatialRec?.affordances)
    ? spatialRec!.affordances
        .map(asObj)
        .filter((x): x is Record<string, unknown> => x !== null && !isImplausibleCompanionAffordanceLabel(x.target) && !isImplausibleCompanionAffordanceLabel(x.label))
    : [];

  const labelCounts = new Map<string, number>();
  const builtTokens: Array<{ token: SceneEntityToken; sortPriority: number }> = [];

  for (const rawObj of rawObjects) {
    const label = typeof rawObj.label === 'string' && rawObj.label.trim()
      ? rawObj.label.trim()
      : 'object';
    const labelLower = label.toLowerCase();
    const ident = asObj(rawObj.identity);
    const isPerson = labelLower === 'person' || ident !== null;
    if (!isPerson && isImplausibleCompanionAffordanceLabel(labelLower)) continue;

    let personName: string | null = null;
    let relationship: 'owner' | 'known' | 'unknown' | null = null;
    let faceConfidence = 0;

    if (isPerson) {
      const identState = typeof ident?.state === 'string' ? ident.state : 'unknown';
      if (ident && (identState === 'face_match' || identState === 'tracked')) {
        const rawName = typeof ident.name === 'string' ? ident.name.trim() : '';
        const rawPersonId = typeof ident.personId === 'string' ? ident.personId.trim() : '';
        personName = rawName || rawPersonId || null;

        if (identState === 'face_match') {
          faceConfidence = clamp01(finiteNum(ident.similarity) ?? 0.85);
        } else {
          const faceAgeMs = Math.max(0, finiteNum(ident.faceAgeMs) ?? 1_000);
          faceConfidence = clamp01(Math.max(0.55, 0.9 - faceAgeMs / 10_000));
        }

        const nameLower = (personName ?? '').toLowerCase();
        const idLower = rawPersonId.toLowerCase();
        const explicitRel = typeof rawObj.relationship === 'string'
          ? rawObj.relationship
          : typeof ident.relationship === 'string'
            ? ident.relationship
            : '';

        const isOwnerMatch = explicitRel === 'owner'
          || (nameLower.length > 0 && ownerHints.has(nameLower))
          || (idLower.length > 0 && ownerHints.has(idLower))
          || (nameLower.length >= 3 && usernameLower.startsWith(nameLower))
          || (idLower.length >= 3 && usernameLower.startsWith(idLower));

        relationship = isOwnerMatch ? 'owner' : 'known';
      } else {
        relationship = 'unknown';
        faceConfidence = 0;
      }
    }

    const occIdx = labelCounts.get(labelLower) ?? 0;
    labelCounts.set(labelLower, occIdx + 1);

    const rawTrackId = typeof rawObj.trackId === 'string' && rawObj.trackId.trim()
      ? rawObj.trackId.trim()
      : typeof ident?.trackId === 'string' && ident.trackId.trim()
        ? ident.trackId.trim()
        : '';

    const trackId = rawTrackId
      || (personName ? `person:${personName.toLowerCase()}` : occIdx === 0 ? `obj:${labelLower}` : `obj:${labelLower}:${occIdx}`);

    const box = asObj(rawObj.box);
    const explicitBearing = finiteNum(rawObj.bearingDeg ?? rawObj.bearing_deg ?? rawObj.bearingDegrees);
    const bearingDeg = explicitBearing !== null
      ? wrapSignedAngleDeg(explicitBearing)
      : (estimateHorizontalBearingDegFromBox(box) ?? 0);

    const rangeMeters = estimateRangeMetersFromObject(
      rawObj,
      box,
      isPerson,
      trackId,
      label,
      locoTarget,
      affordances,
    );

    const detConfidence = clamp01(
      finiteNum(rawObj.score ?? rawObj.confidence) ?? (faceConfidence > 0 ? faceConfidence : 0.75),
    );
    const boxHeight = clamp01(finiteNum(box?.height) ?? 0);

    // Velocity & appearance tracking in session runtime map
    const prevTrack = params.runtimeState.tracks.get(trackId);
    let relBearingVel = 0;
    let approachVel = 0;
    let firstSeenMs = params.nowMs;

    if (prevTrack) {
      firstSeenMs = prevTrack.firstSeenMs;
      const dtTrackSec = (params.nowMs - prevTrack.lastSeenMs) / 1000;
      if (dtTrackSec > 1e-3) {
        const deltaDeg = wrapSignedAngleDeg(bearingDeg - prevTrack.bearingDeg);
        const radPerSec = ((deltaDeg * Math.PI) / 180) / dtTrackSec;
        relBearingVel = clamp(radPerSec, -1, 1);

        if (rangeMeters !== null && prevTrack.rangeM !== null) {
          // Positive when approaching (`rangeMeters < prevTrack.rangeM`)
          const mps = (prevTrack.rangeM - rangeMeters) / dtTrackSec;
          approachVel = clamp(mps, -1, 1);
        }

        prevTrack.bearingDeg = bearingDeg;
        prevTrack.rangeM = rangeMeters;
        prevTrack.lastSeenMs = params.nowMs;
      }
    } else {
      params.runtimeState.tracks.set(trackId, {
        bearingDeg,
        rangeM: rangeMeters,
        firstSeenMs: params.nowMs,
        lastSeenMs: params.nowMs,
      });
    }

    const ageSeconds = Math.max(0, (params.nowMs - firstSeenMs) / 1000);
    const trackAgeLog = clamp01(Math.log1p(ageSeconds) / Math.log1p(600));

    const greetedRecently = isPerson && personName
      ? isPersonGreetedRecently(
          params.foregroundMind,
          personName,
          params.nowMs,
          params.greetingCooldownMs,
        )
      : false;

    const justAppeared = !greetedRecently && (params.nowMs - firstSeenMs <= JUST_APPEARED_WINDOW_MS);

    const matchedTracked = trackedObjects.find(
      t => (typeof t.trackId === 'string' && t.trackId === trackId)
        || (typeof t.label === 'string' && t.label.toLowerCase() === labelLower),
    );
    const matchedAffordance = affordances.find(
      a => (typeof a.id === 'string' && a.id.includes(trackId))
        || (typeof a.target === 'string' && a.target.toLowerCase() === labelLower),
    );
    const inspected = Boolean(
      rawObj.inspected === true
      || matchedTracked?.inspected === true
      || matchedAffordance?.inspected === true,
    );
    const novelty = finiteNum(rawObj.novelty ?? matchedAffordance?.noveltyScore) !== null
      ? clamp01(finiteNum(rawObj.novelty ?? matchedAffordance?.noveltyScore)!)
      : greetedRecently
        ? 0.15
        : inspected
          ? 0.1
          : clamp01(1 - trackAgeLog * 0.75);

    const bearingRad = (bearingDeg * Math.PI) / 180;
    const scalars = new Float32Array(SCENE_ENTITY_SCALAR_DIM);
    scalars[0] = isPerson ? 1 : 0;
    scalars[1] = relationship === 'owner' ? 1 : 0;
    scalars[2] = relationship === 'owner' || relationship === 'known' ? 1 : 0;
    scalars[3] = faceConfidence;
    scalars[4] = detConfidence;
    scalars[5] = Math.sin(bearingRad);
    scalars[6] = Math.cos(bearingRad);
    scalars[7] = rangeMeters !== null ? clamp01(rangeMeters / 6.0) : 0;
    scalars[8] = boxHeight;
    scalars[9] = relBearingVel;
    scalars[10] = approachVel;
    scalars[11] = trackAgeLog;
    scalars[12] = novelty;
    scalars[13] = justAppeared ? 1 : 0;
    scalars[14] = inspected ? 1 : 0;
    scalars[15] = greetedRecently ? 1 : 0;

    const semanticText = isPerson
      ? personName
        ? `person: ${personName} (${relationship ?? 'known'})`
        : 'person: unknown person'
      : label;

    const semanticEmbedding = getSemanticEmbeddingSync(semanticText, {
      username: params.username,
      triggerWarm: params.triggerEmbeddingWarm,
    });

    const sortPriority = (relationship === 'owner' ? 100 : relationship === 'known' ? 80 : isPerson ? 60 : 40)
      + detConfidence * 10
      + (justAppeared ? 5 : 0)
      - (rangeMeters !== null ? Math.min(6, rangeMeters) : 3);

    builtTokens.push({
      sortPriority,
      token: {
        trackId,
        label,
        personName,
        relationship,
        bearingDeg,
        rangeMeters,
        confidence: detConfidence,
        faceConfidence,
        justAppeared,
        greetedRecently,
        semanticText,
        semanticEmbedding,
        scalars,
      },
    });
  }

  builtTokens.sort((a, b) => b.sortPriority - a.sortPriority);
  return builtTokens.slice(0, MAX_SCENE_ENTITIES).map(entry => entry.token);
}

function detectActiveTtsSpeaking(username: string, nowMs: number): boolean {
  if (!username || username === 'anonymous') return false;
  const wallNowMs = Date.now();
  const cached = perUserTtsSpeakingCache.get(username);
  if (cached && wallNowMs - cached.wallFetchedAtMs < 400 && Math.abs(nowMs - cached.simNowMs) < 400) {
    return cached.speaking;
  }
  let speaking = false;
  try {
    const items = peekTTSQueue(username);
    speaking = items.some(
      item =>
        item.mode !== 'inner'
        && (
          (item.lease && item.lease.expiresAt > nowMs && item.lease.expiresAt - nowMs <= 60_000)
          || (nowMs >= item.timestamp && nowMs - item.timestamp < 8_000)
        ),
    );
  } catch {
    speaking = false;
  }
  perUserTtsSpeakingCache.set(username, {
    wallFetchedAtMs: wallNowMs,
    simNowMs: nowMs,
    speaking,
  });
  return speaking;
}

function assembleBodyAndComputeToken(params: {
  username: string;
  sessionId: string | null;
  connected: boolean;
  observation: EnvironmentObservation | null | undefined;
  currentTask: ExecutionObjective | null;
  queueItems: QueuedTask[];
  activity: RobotAutonomyActivityRecord[];
  secSinceHumanSpeech: number | null;
  openUserRequest: boolean;
  speakingAloudOverride?: boolean;
  dtSeconds: number;
  nowMs: number;
  lastEscalationAtMs?: number | null;
}): BodyAndComputeToken {
  const scalars = new Float32Array(BODY_COMPUTE_SCALAR_DIM);
  const st = asObj(params.observation?.state);
  const bodyRec = asObj(st?.body);
  const power = asObj(st?.power);
  const imu = asObj(st?.imu);
  const gateway = asObj(st?.gateway);
  const robotsMap = asObj(gateway?.robots);
  const robotId = typeof bodyRec?.robotId === 'string' && !UNSAFE_KEYS.has(bodyRec.robotId)
    ? bodyRec.robotId
    : null;
  const selectedRobot = asObj(gateway?.selectedRobot)
    ?? (robotId && robotsMap && Object.hasOwn(robotsMap, robotId) ? asObj(robotsMap[robotId]) : null);
  const robotStatus = asObj(selectedRobot?.status);
  const robotImu = asObj(robotStatus?.imu);
  const locoMeas = asObj(st?.locomotionMeasurement);
  const locoTarget = asObj(locoMeas?.target);
  const activeMotion = asObj(st?.activeMotion);
  const spatial = params.observation?.state?.spatialCuriosity;
  const spatialRec = asObj(spatial);

  const connected = params.connected;
  const cameraReady = connected && Boolean(
    bodyRec?.cameraReady ?? params.observation?.capabilities?.visual ?? (st?.perception !== undefined),
  );
  const motionAvailable = connected && Boolean(
    bodyRec?.motionAvailable
    ?? params.observation?.capabilities?.movement
    ?? (params.observation?.capabilities?.actions?.includes('move')),
  );

  const rawMode = typeof selectedRobot?.mode === 'string' ? selectedRobot.mode.toLowerCase() : '';
  const activeMotionKind = typeof activeMotion?.kind === 'string'
    ? activeMotion.kind.toLowerCase()
    : typeof activeMotion?.type === 'string'
      ? activeMotion.type.toLowerCase()
      : '';

  const activeFreestyle = connected && Boolean(
    st?.activeFreestyle === true
    || selectedRobot?.active_freestyle === true
    || rawMode === 'freestyle'
    || activeMotionKind === 'freestyle'
    || activeMotionKind === 'requestmotion'
    || (params.currentTask?.selectedAction?.type === 'requestMotion' && params.currentTask.actionStatus === 'running'),
  );

  const activeTurn = connected && Boolean(
    st?.activeTurn === true
    || st?.turning === true
    || selectedRobot?.active_turn === true
    || rawMode === 'turning'
    || activeMotionKind === 'turn'
    || activeMotionKind === 'relative_turn'
    || (params.currentTask?.selectedAction?.type === 'move'
      && params.currentTask.actionStatus === 'running'
      && (params.currentTask.selectedAction.direction === 'left' || params.currentTask.selectedAction.direction === 'right')
      && st?.activeWalk !== true),
  );

  const explicitWalkFlag = Boolean(
    st?.activeWalk === true
    || st?.walking === true
    || selectedRobot?.active_walk === true
    || rawMode === 'walking'
    || activeMotionKind === 'walk'
    || activeMotionKind === 'approach'
    || activeMotionKind === 'follow',
  );

  const genericMoving = connected && Boolean(
    explicitWalkFlag
    || activeTurn
    || activeFreestyle
    || st?.moving === true
    || locoMeas?.moving === true
    || Boolean(st?.activeMotion)
    || selectedRobot?.active_motion === true
    || rawMode === 'moving',
  );

  const activeWalk = connected && (explicitWalkFlag || (genericMoving && !activeTurn && !activeFreestyle));

  const rawForwardSpeed = finiteNum(
    st?.forwardSpeed
    ?? activeMotion?.forward
    ?? activeMotion?.speed
    ?? selectedRobot?.forward_speed
    ?? locoMeas?.forwardSpeed,
  );
  const forwardSpeedNorm = connected
    ? rawForwardSpeed !== null
      ? clamp(rawForwardSpeed > 1.5 ? rawForwardSpeed / 100 : rawForwardSpeed, -1, 1)
      : activeWalk
        ? 0.5
        : 0
    : 0;

  const rawTurnRate = finiteNum(
    st?.turnRate
    ?? activeMotion?.turn
    ?? activeMotion?.rate
    ?? selectedRobot?.turn_rate,
  );
  const turnRateNorm = connected
    ? rawTurnRate !== null
      ? clamp(Math.abs(rawTurnRate) > 1.5 ? rawTurnRate / 100 : rawTurnRate, -1, 1)
      : activeTurn
        ? 0.5
        : 0
    : 0;

  const rollDeg = connected
    ? finiteNum(imu?.rollDeg ?? imu?.roll ?? robotImu?.roll_deg ?? robotImu?.roll) ?? 0
    : 0;
  const pitchDeg = connected
    ? finiteNum(imu?.pitchDeg ?? imu?.pitch ?? robotImu?.pitch_deg ?? robotImu?.pitch) ?? 0
    : 0;

  let imuGyroDps = connected
    ? finiteNum(imu?.rotationDps ?? robotImu?.rotation_dps ?? robotImu?.gyro_dps)
    : 0;
  if (imuGyroDps === null && connected && robotImu) {
    const gx = finiteNum(robotImu.gx ?? robotImu.gyro_x);
    const gy = finiteNum(robotImu.gy ?? robotImu.gyro_y);
    const gz = finiteNum(robotImu.gz ?? robotImu.gyro_z);
    imuGyroDps = gx !== null && gy !== null && gz !== null ? Math.hypot(gx, gy, gz) : 0;
  }

  const stallFlag = connected && Boolean(
    st?.servoFault || st?.outputFault || st?.stalled || robotStatus?.output_fault,
  );

  const powerMonitorReady = Boolean(
    st?.powerMonitorReady ?? power?.power_monitor_ready ?? robotStatus?.power_monitor_ready,
  );
  const rawVbat = finiteNum(st?.batteryVoltage ?? power?.vbat ?? robotStatus?.vbat);
  let batteryNorm = 0;
  let batteryLowFlag = 0;
  if (connected) {
    if (powerMonitorReady && rawVbat !== null && rawVbat > 0) {
      batteryNorm = clamp01((rawVbat - 6.4) / 2.0);
      batteryLowFlag = rawVbat < 6.8 ? 1 : 0;
    } else {
      // Plugged / simulated body default per types.ts [12]
      batteryNorm = 0.8;
      batteryLowFlag = 0;
    }
  }

  // Spatial sectors, clearance, and affordance novelty
  let currentSectorClearance: number | null = null;
  let unexploredSectorRatio = 0;
  let blockedSectorRatio = 0;
  let maxAffordanceNovelty = 0;

  if (connected && spatial && Array.isArray(spatial.sectors) && spatial.sectors.length > 0) {
    let staleCount = 0;
    let blockedCount = 0;
    const denom = Math.max(8, spatial.sectors.length);
    for (const sec of spatial.sectors) {
      if (typeof spatial.currentSector === 'number' && sec.sector === spatial.currentSector) {
        if (typeof sec.freeFloorMeters === 'number' && Number.isFinite(sec.freeFloorMeters) && sec.freeFloorMeters >= 0) {
          currentSectorClearance = sec.freeFloorMeters;
        }
      }
      if (sec.lastSeenSecAgo === null || sec.lastSeenSecAgo > 180) {
        staleCount += 1;
      }
      if (typeof sec.freeFloorMeters === 'number' && Number.isFinite(sec.freeFloorMeters) && sec.freeFloorMeters < 0.35) {
        blockedCount += 1;
      }
    }
    unexploredSectorRatio = clamp01(staleCount / denom);
    blockedSectorRatio = clamp01(blockedCount / denom);
  }

  if (connected && Array.isArray(spatialRec?.affordances)) {
    for (const rawAff of spatialRec!.affordances) {
      const aff = asObj(rawAff);
      if (!aff || aff.inspected === true) continue;
      if (isImplausibleCompanionAffordanceLabel(aff.target) || isImplausibleCompanionAffordanceLabel(aff.label)) continue;
      const nov = clamp01(finiteNum(aff.noveltyScore) ?? 0);
      if (nov > maxAffordanceNovelty) maxAffordanceNovelty = nov;
    }
  }

  const centerClearanceMeters = connected
    ? finiteNum(st?.depthClearanceMeters) ?? currentSectorClearance ?? finiteNum(locoTarget?.rangeMetres)
    : null;
  const centerClearanceNorm = centerClearanceMeters !== null && centerClearanceMeters >= 0
    ? clamp01(centerClearanceMeters / 4.0)
    : 0;

  const secondsStationary = connected ? finiteNum(spatial?.secondsStationary ?? st?.secondsStationary) : null;
  const secondsStationaryLog = secondsStationary !== null && secondsStationary >= 0
    ? clamp01(Math.log1p(secondsStationary) / Math.log1p(1800))
    : 0;

  const voiceActive = Boolean(
    st?.voiceActive === true
    || st?.micVadActive === true
    || robotStatus?.voice_active === true,
  );

  const speakingAloud = params.speakingAloudOverride !== undefined
    ? params.speakingAloudOverride
    : Boolean(
        st?.speaking === true
        || st?.ttsSpeaking === true
        || robotStatus?.speaking === true
        || detectActiveTtsSpeaking(params.username, params.nowMs),
      );

  // Queue & compute load metrics
  const activeQueue = params.queueItems.filter(
    t => t.state === 'queued' || t.state === 'leased' || t.state === 'waiting',
  );
  const queuedCount = activeQueue.filter(t => t.state === 'queued').length;
  const leasedTasks = activeQueue.filter(t => t.state === 'leased');

  const llm08bBusy = Boolean(
    st?.llm08bBusy === true
    || leasedTasks.some(t => {
      const h = (t.handler || '').toLowerCase();
      const tier = String(t.metadata?.modelTier ?? '').toLowerCase();
      return h.includes('reflex') || h.includes('fast-body') || tier === '0.8b' || tier === 'lightweight';
    }),
  );

  const llm9bBusy = Boolean(
    st?.llm9bBusy === true
    || leasedTasks.some(t => {
      if (t.resource && t.resource !== 'local-llm') return false;
      const h = (t.handler || '').toLowerCase();
      if (h.includes('reflex') || h.includes('fast-body')) return false;
      return t.resource === 'local-llm' || Boolean(t.input?.usesLLM);
    }),
  );

  const activeEmbodiedExec = Boolean(
    params.currentTask !== null
    || activeQueue.some(t =>
      t.username === params.username
      && (t.type === 'environment_observation'
        || t.type === 'environment_command'
        || t.input?.agentId === 'robot-autonomy-executor'
        || t.metadata?.selectedAgent === 'robot-autonomy-executor'),
    ),
  );

  const activeBgAgentCount = activeQueue.filter(t =>
    t.username === params.username
    && t.source === 'autonomy'
    && t.input?.agentId !== 'robot-autonomy-executor'
    && t.metadata?.selectedAgent !== 'robot-autonomy-executor',
  ).length;

  let lastLatencySec: number | null = null;
  let recentFailureCount = 0;
  let latestEscalationMs: number | null = params.lastEscalationAtMs ?? null;

  for (const item of params.activity) {
    const createdMs = parseTsMs(item.createdAt);
    const admitCompletedMs = parseTsMs(item.completedAt);
    const execs = Array.isArray((item.result as any)?.executions) ? (item.result as any).executions : [];
    let durableEndMs: number | null = parseTsMs((item.result as any)?.updatedAt);
    for (const ex of execs) {
      const exUpd = parseTsMs(ex?.updatedAt);
      if (exUpd !== null && (durableEndMs === null || exUpd > durableEndMs)) durableEndMs = exUpd;
      if (Array.isArray(ex?.results)) {
        for (const r of ex.results) {
          const rMs = parseTsMs(r?.receivedAt);
          if (rMs !== null && (durableEndMs === null || rMs > durableEndMs)) durableEndMs = rMs;
        }
      }
    }
    const effectiveEndMs = durableEndMs !== null && (admitCompletedMs === null || durableEndMs > admitCompletedMs)
      ? durableEndMs
      : admitCompletedMs;
    const itemMs = effectiveEndMs ?? createdMs;
    if (itemMs !== null && (latestEscalationMs === null || itemMs > latestEscalationMs)) {
      latestEscalationMs = itemMs;
    }
    if (item.state === 'failed') {
      if (itemMs !== null && params.nowMs - itemMs <= 600_000) {
        recentFailureCount += 1;
      }
      continue;
    }
    if (item.state === 'cancelled') continue;
    if (lastLatencySec === null && createdMs !== null && admitCompletedMs !== null && admitCompletedMs >= createdMs) {
      if (params.nowMs - (effectiveEndMs ?? admitCompletedMs) <= 120_000) {
        lastLatencySec = (admitCompletedMs - createdMs) / 1000;
      }
    }
  }

  const effectiveSecSinceHuman = params.secSinceHumanSpeech
    ?? finiteNum(spatial?.secondsSinceHumanActivity);
  const secSinceHumanLog = effectiveSecSinceHuman !== null && effectiveSecSinceHuman >= 0
    ? clamp01(Math.log1p(effectiveSecSinceHuman) / Math.log1p(3600))
    : 1.0;

  const secSinceEscalationLog = latestEscalationMs !== null && latestEscalationMs <= params.nowMs
    ? clamp01(Math.log1p((params.nowMs - latestEscalationMs) / 1000) / Math.log1p(1800))
    : 1.0;

  const safeDt = clamp(params.dtSeconds, 0, 60);

  scalars[0] = connected ? 1 : 0;
  scalars[1] = cameraReady ? 1 : 0;
  scalars[2] = motionAvailable ? 1 : 0;
  scalars[3] = activeWalk ? 1 : 0;
  scalars[4] = activeTurn ? 1 : 0;
  scalars[5] = activeFreestyle ? 1 : 0;
  scalars[6] = forwardSpeedNorm;
  scalars[7] = turnRateNorm;
  scalars[8] = clamp(rollDeg / 45, -1, 1);
  scalars[9] = clamp(pitchDeg / 45, -1, 1);
  scalars[10] = clamp01(Math.abs(imuGyroDps ?? 0) / 180);
  scalars[11] = stallFlag ? 1 : 0;
  scalars[12] = batteryNorm;
  scalars[13] = batteryLowFlag;
  scalars[14] = centerClearanceNorm;
  scalars[15] = unexploredSectorRatio;
  scalars[16] = blockedSectorRatio;
  scalars[17] = maxAffordanceNovelty;
  scalars[18] = secondsStationaryLog;
  scalars[19] = voiceActive ? 1 : 0;
  scalars[20] = params.openUserRequest ? 1 : 0;
  scalars[21] = speakingAloud ? 1 : 0;
  scalars[22] = llm08bBusy ? 1 : 0;
  scalars[23] = llm9bBusy ? 1 : 0;
  scalars[24] = activeEmbodiedExec ? 1 : 0;
  scalars[25] = clamp01(activeBgAgentCount / 4);
  scalars[26] = clamp01(queuedCount / 8);
  scalars[27] = lastLatencySec !== null ? clamp01(lastLatencySec / 30) : 0;
  scalars[28] = clamp01(recentFailureCount / 3);
  scalars[29] = clamp01(safeDt / 2.0);
  scalars[30] = secSinceHumanLog;
  scalars[31] = secSinceEscalationLog;

  return {
    sessionId: params.sessionId,
    connected,
    moving: genericMoving,
    walking: activeWalk,
    turning: activeTurn,
    speakingAloud,
    voiceActive,
    openUserRequest: params.openUserRequest,
    llm9bBusy,
    llm08bBusy,
    dtSeconds: safeDt,
    scalars,
  };
}

function assemblePersonaAffectToken(params: {
  username: string;
  persona: PersonaCore | null;
  activeFacet: string;
  foregroundMind: ForegroundMindState;
  mode: AutonomyMode;
  sleepConfig: SleepConfig | null;
  quietHoursActive: boolean;
  hasParkedObjective: boolean;
  ownerPresent: boolean;
  bodyConnected: boolean;
  nowMs: number;
  timeZone: string;
  triggerEmbeddingWarm: boolean;
}): PersonaAffectToken {
  const personaName = params.persona?.identity?.name?.trim() || 'MetaHuman';
  const role = params.persona?.identity?.role?.trim() || 'Companion';
  const tones = Array.isArray(params.persona?.personality?.communicationStyle?.tone)
    ? params.persona!.personality.communicationStyle!.tone.slice(0, 4).join(', ')
    : '';
  const personaSummary = compactText(
    `${personaName} (${role}; facet: ${params.activeFacet}${tones ? `; tone: ${tones}` : ''})`,
    220,
  );

  const affect = params.foregroundMind.affect;
  const fracHour = resolveLocalFractionalHour(params.nowMs, params.timeZone);
  const hourRad = (2 * Math.PI * fracHour) / 24;

  let sleepWindowActive = false;
  if (params.username && params.username !== 'anonymous') {
    try {
      if (isSleepRuntimeActive()) {
        sleepWindowActive = true;
      } else if (params.sleepConfig?.enabled && params.sleepConfig.window) {
        sleepWindowActive = isWithinSleepWindow(params.sleepConfig.window, params.timeZone, new Date(params.nowMs));
      }
    } catch {
      sleepWindowActive = false;
    }
  }

  const quietHoursActive = params.quietHoursActive;

  const dreamMs = params.foregroundMind.recentOvernightDream
    ? parseTsMs(params.foregroundMind.recentOvernightDream.recordedAt)
    : null;
  const daydreamMs = params.foregroundMind.recentDaydream
    ? parseTsMs(params.foregroundMind.recentDaydream.recordedAt)
    : null;
  const hasDreamResidue = Boolean(
    (dreamMs !== null && params.nowMs - dreamMs <= OVERNIGHT_DREAM_RESIDUE_MS)
    || (daydreamMs !== null && params.nowMs - daydreamMs <= DAYDREAM_RESIDUE_MS),
  );

  const scalars = new Float32Array(PERSONA_AFFECT_SCALAR_DIM);
  scalars[0] = clamp(affect.valence, -1, 1);
  scalars[1] = clamp01(affect.arousal);
  scalars[2] = clamp01(affect.socialWarmth);
  scalars[3] = clamp01(affect.curiosityDrive);
  scalars[4] = clamp01(affect.restlessness);
  scalars[5] = clamp01(affect.cognitiveLoad);
  scalars[6] = Math.sin(hourRad);
  scalars[7] = Math.cos(hourRad);
  scalars[8] = sleepWindowActive ? 1 : 0;
  scalars[9] = quietHoursActive ? 1 : 0;
  scalars[10] = params.mode === 'semi' ? 1 : 0;
  scalars[11] = params.mode === 'full' ? 1 : 0;
  scalars[12] = params.hasParkedObjective ? 1 : 0;
  scalars[13] = hasDreamResidue ? 1 : 0;
  scalars[14] = params.ownerPresent ? 1 : 0;
  scalars[15] = params.bodyConnected ? 1 : 0;

  const semanticEmbedding = getSemanticEmbeddingSync(personaSummary, {
    username: params.username,
    triggerWarm: params.triggerEmbeddingWarm,
  });

  return {
    personaName,
    activeFacet: params.activeFacet,
    personaSummary,
    affect: { ...affect },
    semanticEmbedding,
    scalars,
  };
}

const POSITIVE_VALENCE_RE = /\b(?:happy|glad|love|great|thanks|thank\s+you|awesome|wonderful|warm|calm|excited|nice|good|fun|curious|peaceful)\b/gi;
const NEGATIVE_VALENCE_RE = /\b(?:ugh+|sad|angry|broken|stressed|overwhelmed|tired|annoying|frustrated|frustrating|worried|anxious|bad|wrong|stuck)\b/gi;
const WISH_SEED_RE = /\b(?:i\s+(?:wonder|want\s+to|wish|should|could\s+try|am\s+curious|feel\s+drawn\s+to|hope\s+to)|maybe\s+i\s+(?:can|could|should))\b/i;
const QUESTION_START_RE = /^\s*(?:who|what|where|when|why|how|can|could|would|should|is|are|do|does|did)\b/i;
const EMBODIED_TEXT_HINT_RE = /\b(?:walk|move|go\s+to|look|find|search|inspect|clean|wash|dishes|sink|keys|desk|room|kitchen|bring|fetch|approach|turn|explore|follow)\b/i;

function estimateTextValence(text: string): number {
  const pos = text.match(POSITIVE_VALENCE_RE)?.length ?? 0;
  const neg = text.match(NEGATIVE_VALENCE_RE)?.length ?? 0;
  if (pos === 0 && neg === 0) return 0;
  return clamp((pos - neg) * 0.35, -1, 1);
}

interface RawStreamItem {
  id: string;
  sourceKind: StreamMemorySourceKind;
  speaker: string;
  text: string;
  timestampMs: number;
  importance?: number;
  hasDesireSeed?: boolean;
  unansweredAutonomousBid?: boolean;
}

function assembleStreamMemoryTokens(params: {
  username: string;
  personaName: string;
  foregroundMind: ForegroundMindState;
  conversationMessages: Array<{ role: string; content: string; timestamp?: number; meta?: Record<string, unknown> }>;
  innerMessages: Array<{ role: string; content: string; timestamp?: number; meta?: Record<string, unknown> }>;
  openUserRequest: boolean;
  nowMs: number;
  triggerEmbeddingWarm: boolean;
}): StreamMemoryToken[] {
  const candidates: RawStreamItem[] = [];
  const seenTextsByKind = new Set<string>();
  const operationalStatusSummaries = new Set<string>();

  const isWithinWindow = (tsMs: number, maxAgeMs: number): boolean => {
    const ageMs = params.nowMs - tsMs;
    return ageMs >= -60_000 && ageMs <= maxAgeMs;
  };

  const recordCandidate = (item: RawStreamItem) => {
    const cleanText = compactText(item.text, 320);
    if (!cleanText) return;
    const dedupKey = `${item.sourceKind}:${cleanText.toLowerCase()}`;
    if (seenTextsByKind.has(dedupKey)) return;
    seenTextsByKind.add(dedupKey);
    candidates.push({ ...item, text: cleanText });
  };

  // 1. Conversation buffer entries within active working-memory recency (human_turn, assistant_turn, agent_output)
  for (let idx = 0; idx < params.conversationMessages.length; idx += 1) {
    const msg = params.conversationMessages[idx]!;
    if (!msg || typeof msg.content !== 'string' || !msg.content.trim()) continue;
    const tsMs = parseTsMs(msg.timestamp) ?? params.nowMs;
    if (!isWithinWindow(tsMs, STREAM_WORKING_MEMORY_MAX_AGE_MS)) continue;
    const role = (msg.role || '').toLowerCase();
    if (role === 'user') {
      const speaker = typeof msg.meta?.speaker === 'string' && msg.meta.speaker.trim()
        ? msg.meta.speaker.trim()
        : (params.username || 'user');
      recordCandidate({
        id: typeof msg.meta?.idempotencyKey === 'string' ? msg.meta.idempotencyKey : `conv-user-${idx}-${tsMs}`,
        sourceKind: 'human_turn',
        speaker,
        text: msg.content,
        timestampMs: tsMs,
        importance: 0.85,
      });
    } else if (role === 'assistant') {
      const isAuto = isAutoAssistantMsg(msg);
      recordCandidate({
        id: typeof msg.meta?.idempotencyKey === 'string' ? msg.meta.idempotencyKey : `conv-asst-${idx}-${tsMs}`,
        sourceKind: 'assistant_turn',
        speaker: params.personaName,
        text: msg.content,
        timestampMs: tsMs,
        importance: 0.7,
        unansweredAutonomousBid: isAuto,
      });
    } else if (role === 'robot' || role === 'system') {
      recordCandidate({
        id: `conv-sys-${idx}-${tsMs}`,
        sourceKind: 'agent_output',
        speaker: role,
        text: msg.content,
        timestampMs: tsMs,
        importance: 0.55,
      });
    }
  }

  // 2. Cognitive inner dialogue buffer entries (excluding operational controller/Agency status bookkeeping)
  for (let idx = 0; idx < params.innerMessages.length; idx += 1) {
    const msg = params.innerMessages[idx]!;
    if (!msg || typeof msg.content !== 'string' || !msg.content.trim()) continue;
    const role = (msg.role || '').toLowerCase();
    if (!role || role === 'reasoning') continue;
    if (isOperationalStatusInnerEntry(msg.meta)) {
      const cleanOp = compactText(msg.content, 320).toLowerCase();
      if (cleanOp) operationalStatusSummaries.add(cleanOp);
      continue;
    }
    const tsMs = parseTsMs(msg.timestamp) ?? params.nowMs;
    const metaType = typeof msg.meta?.type === 'string' ? msg.meta.type.toLowerCase() : '';
    const dialogueSource = typeof msg.meta?.dialogueSource === 'string' ? msg.meta.dialogueSource.toLowerCase() : '';

    let sourceKind: StreamMemorySourceKind = 'agent_output';
    let maxAgeMs = STREAM_WORKING_MEMORY_MAX_AGE_MS;
    if (role === 'dream' || metaType === 'dream' || dialogueSource === 'dreamer') {
      sourceKind = 'overnight_dream';
      maxAgeMs = OVERNIGHT_DREAM_RESIDUE_MS;
    } else if (role === 'daydream' || metaType === 'daydream' || dialogueSource === 'daydreamer') {
      sourceKind = 'daydream';
      maxAgeMs = DAYDREAM_RESIDUE_MS;
    } else if (role === 'reflection' || metaType === 'reflection' || dialogueSource === 'reflector') {
      sourceKind = 'reflection';
    } else if (role === 'thought' || metaType === 'thought' || dialogueSource === 'train-of-thought') {
      sourceKind = 'thought';
    }
    if (!isWithinWindow(tsMs, maxAgeMs)) continue;

    const isUserThought = role === 'thought' && (msg.meta?.source === 'user' || metaType === 'user_thought');
    recordCandidate({
      id: typeof msg.meta?.idempotencyKey === 'string' ? msg.meta.idempotencyKey : `inner-${sourceKind}-${idx}-${tsMs}`,
      sourceKind,
      speaker: isUserThought ? 'user' : params.personaName,
      text: msg.content,
      timestampMs: tsMs,
      hasDesireSeed: typeof msg.meta?.desireSeed === 'string' && Boolean(msg.meta.desireSeed.trim()),
    });
  }

  // 3. Ensure `ForegroundMindState` dream / daydream / reflection continuity survives buffer rollover within residue windows
  if (params.foregroundMind.recentOvernightDream?.summary) {
    const dreamTs = parseTsMs(params.foregroundMind.recentOvernightDream.recordedAt) ?? params.nowMs;
    if (isWithinWindow(dreamTs, OVERNIGHT_DREAM_RESIDUE_MS)) {
      recordCandidate({
        id: `fg-overnight-dream-${dreamTs}`,
        sourceKind: 'overnight_dream',
        speaker: params.personaName,
        text: params.foregroundMind.recentOvernightDream.summary,
        timestampMs: dreamTs,
        importance: 0.75,
      });
    }
  }
  if (params.foregroundMind.recentDaydream?.summary) {
    const ddTs = parseTsMs(params.foregroundMind.recentDaydream.recordedAt) ?? params.nowMs;
    if (isWithinWindow(ddTs, DAYDREAM_RESIDUE_MS)) {
      recordCandidate({
        id: `fg-daydream-${ddTs}`,
        sourceKind: 'daydream',
        speaker: params.personaName,
        text: params.foregroundMind.recentDaydream.desireSeed
          ? `${params.foregroundMind.recentDaydream.summary} (seed: ${params.foregroundMind.recentDaydream.desireSeed})`
          : params.foregroundMind.recentDaydream.summary,
        timestampMs: ddTs,
        importance: 0.72,
        hasDesireSeed: Boolean(params.foregroundMind.recentDaydream.desireSeed),
      });
    }
  }
  if (params.foregroundMind.recentReflection?.summary) {
    const refTs = parseTsMs(params.foregroundMind.recentReflection.recordedAt) ?? params.nowMs;
    const cleanRef = compactText(params.foregroundMind.recentReflection.summary, 320).toLowerCase();
    if (
      isWithinWindow(refTs, STREAM_WORKING_MEMORY_MAX_AGE_MS)
      && !operationalStatusSummaries.has(cleanRef)
    ) {
      recordCandidate({
        id: `fg-reflection-${refTs}`,
        sourceKind: 'reflection',
        speaker: params.personaName,
        text: params.foregroundMind.recentReflection.summary,
        timestampMs: refTs,
        importance: 0.68,
      });
    }
  }

  // Sort chronological candidates and retain newest slots while preserving dream/daydream anchors
  candidates.sort((a, b) => a.timestampMs - b.timestampMs);

  const fgSummaryParts: string[] = [];
  const envCtx = params.foregroundMind.environmentContext;
  if (envCtx?.transitionedAt) {
    const transMs = parseTsMs(envCtx.transitionedAt);
    if (transMs !== null && Math.abs(params.nowMs - transMs) <= ENVIRONMENT_TRANSITION_WINDOW_MS) {
      const targetBody = envCtx.robotId || envCtx.environmentId || envCtx.sessionId || 'new environment';
      const prevBody = envCtx.previousRobotId || envCtx.previousEnvironmentId || 'previous environment';
      fgSummaryParts.push(
        `entered ${envCtx.isSimulated ? 'simulated' : 'physical'} environment (${targetBody}) from ${prevBody}`,
      );
    }
  }
  if (params.foregroundMind.activeInnerThread) {
    const cleanThread = compactText(params.foregroundMind.activeInnerThread, 320).toLowerCase();
    if (!operationalStatusSummaries.has(cleanThread)) {
      fgSummaryParts.push(params.foregroundMind.activeInnerThread);
    }
  }
  if (params.foregroundMind.parkedObjectiveSummary) {
    fgSummaryParts.push(`parked: ${params.foregroundMind.parkedObjectiveSummary.objective}`);
  }
  if (Array.isArray(params.foregroundMind.recentShortTermOutcomes) && params.foregroundMind.recentShortTermOutcomes.length > 0) {
    const latestOutcome = params.foregroundMind.recentShortTermOutcomes[0]!;
    const completedMs = parseTsMs(latestOutcome.completedAt);
    if (completedMs !== null && Math.abs(params.nowMs - completedMs) <= 600_000) {
      fgSummaryParts.push(`recent goal (${latestOutcome.status}): ${latestOutcome.objective}`);
    }
  }
  const fgText = compactText(
    fgSummaryParts.join(' | ') || `facet:${params.foregroundMind.activeFacet}`,
    320,
  );
  const fgTsMs = parseTsMs(params.foregroundMind.updatedAt) ?? params.nowMs;

  const maxHistorySlots = MAX_STREAM_MEMORY_TOKENS - 1;
  let selectedHistory = candidates.slice(-maxHistorySlots);

  // Guarantee newest overnight_dream and daydream are not evicted by rapid chat turns
  for (const anchorKind of ['overnight_dream', 'daydream'] as const) {
    if (!selectedHistory.some(item => item.sourceKind === anchorKind)) {
      const latestAnchor = [...candidates].reverse().find(item => item.sourceKind === anchorKind);
      if (latestAnchor && selectedHistory.length >= maxHistorySlots && selectedHistory.length > 0) {
        selectedHistory = [latestAnchor, ...selectedHistory.slice(1)];
        selectedHistory.sort((a, b) => a.timestampMs - b.timestampMs);
      }
    }
  }

  const finalItems: RawStreamItem[] = [
    ...selectedHistory,
    {
      id: 'foreground-mind-state',
      sourceKind: 'foreground_mind',
      speaker: params.personaName,
      text: fgText,
      timestampMs: fgTsMs,
      importance: 0.85,
      hasDesireSeed: Boolean(params.foregroundMind.recentDaydream?.desireSeed),
    },
  ];

  // Identify latest human turn index & timestamp for `unanswered_flag`
  let latestHumanItemId: string | null = null;
  let latestHumanItemTs = -Infinity;
  for (let i = finalItems.length - 1; i >= 0; i -= 1) {
    if (finalItems[i]!.sourceKind === 'human_turn') {
      latestHumanItemId = finalItems[i]!.id;
      latestHumanItemTs = finalItems[i]!.timestampMs;
      break;
    }
  }

  return finalItems.slice(0, MAX_STREAM_MEMORY_TOKENS).map(item => {
    const ageSeconds = Math.max(0, (params.nowMs - item.timestampMs) / 1000);
    const scalars = new Float32Array(STREAM_MEMORY_SCALAR_DIM);

    scalars[0] = item.sourceKind === 'human_turn' ? 1 : 0;
    scalars[1] = item.sourceKind === 'assistant_turn' ? 1 : 0;
    scalars[2] = item.sourceKind === 'reflection' ? 1 : 0;
    scalars[3] = item.sourceKind === 'thought' ? 1 : 0;
    scalars[4] = item.sourceKind === 'daydream' ? 1 : 0;
    scalars[5] = item.sourceKind === 'overnight_dream' ? 1 : 0;
    scalars[6] = item.sourceKind === 'agent_output' ? 1 : 0;
    scalars[7] = item.sourceKind === 'foreground_mind' ? 1 : 0;

    scalars[8] = clamp01(Math.log1p(ageSeconds) / Math.log1p(86400));

    const isQuestion = item.text.includes('?') || QUESTION_START_RE.test(item.text);
    scalars[9] = isQuestion ? 1 : 0;

    const turnSignals = item.sourceKind === 'human_turn'
      ? extractCompactTurnSignals(item.text, 'user')
      : null;

    scalars[10] = turnSignals && turnSignals.requestConfidence >= 0.5 ? 1 : 0;

    const isWishOrSeed = Boolean(
      item.hasDesireSeed
      || (turnSignals && turnSignals.speakerWishConfidence >= 0.5)
      || (item.sourceKind !== 'human_turn' && WISH_SEED_RE.test(item.text)),
    );
    scalars[11] = isWishOrSeed ? 1 : 0;

    const textValence = estimateTextValence(item.text);
    scalars[12] = item.sourceKind === 'foreground_mind'
      ? clamp(params.foregroundMind.affect.valence * 0.6 + textValence * 0.4, -1, 1)
      : textValence;

    scalars[13] = clamp01(
      item.importance
      ?? (item.sourceKind === 'overnight_dream' || item.sourceKind === 'daydream' ? 0.72 : 0.65),
    );

    scalars[14] = (params.openUserRequest && item.id === latestHumanItemId)
      || (item.sourceKind === 'assistant_turn' && item.unansweredAutonomousBid === true && item.timestampMs > latestHumanItemTs)
      ? 1
      : 0;

    let vividness = 0;
    if (item.sourceKind === 'overnight_dream') {
      vividness = clamp01(0.95 * Math.exp(-ageSeconds / 57_600));
    } else if (item.sourceKind === 'daydream') {
      vividness = clamp01(0.85 * Math.exp(-ageSeconds / 14_400));
    } else if (
      item.sourceKind === 'foreground_mind'
      && (params.foregroundMind.recentOvernightDream || params.foregroundMind.recentDaydream)
    ) {
      vividness = 0.5;
    }
    scalars[15] = vividness;

    const semanticEmbedding = getSemanticEmbeddingSync(item.text, {
      username: params.username,
      triggerWarm: params.triggerEmbeddingWarm,
    });

    return {
      id: item.id,
      sourceKind: item.sourceKind,
      speaker: item.speaker,
      text: item.text,
      timestamp: new Date(item.timestampMs).toISOString(),
      ageSeconds,
      semanticEmbedding,
      scalars,
    };
  });
}

function computeCueResonancePrior(
  targetEmbedding: Float32Array,
  sceneEntities: SceneEntityToken[],
  streamMemories: StreamMemoryToken[],
  username: string,
  triggerEmbeddingWarm: boolean,
  excludeSelfEchoStreamMemories = false,
): number {
  let maxSim = 0;

  for (const entity of sceneEntities) {
    const sim = cosineSimilarityFloat32(targetEmbedding, entity.semanticEmbedding);
    if (sim > maxSim) maxSim = sim;

    // For recognized people whose semanticText includes "person: Name (role)",
    // also compare bare label/personName so e.g. "Greg" matches "Greg's keys" cleanly.
    if (entity.personName) {
      const nameEmb = getSemanticEmbeddingSync(entity.personName, {
        username,
        triggerWarm: triggerEmbeddingWarm,
      });
      const nameSim = cosineSimilarityFloat32(targetEmbedding, nameEmb);
      if (nameSim > maxSim) maxSim = nameSim;
    }
  }

  // Compare against newest non-foreground stream memories (excluding self-echo assistant turns and agent status outputs on desires)
  const nonFgMemories = streamMemories.filter(
    m => m.sourceKind !== 'foreground_mind'
      && (!excludeSelfEchoStreamMemories || (m.sourceKind !== 'assistant_turn' && m.sourceKind !== 'agent_output')),
  );
  for (const mem of nonFgMemories.slice(-8)) {
    const sim = cosineSimilarityFloat32(targetEmbedding, mem.semanticEmbedding);
    if (sim > maxSim) maxSim = sim;
  }

  return clamp01(maxSim);
}

function assembleGoalDesireObjectiveTokens(params: {
  username: string;
  persona: PersonaCore | null;
  desires: Desire[];
  currentTask: ExecutionObjective | null;
  parkedGoals: ExecutionObjective[];
  foregroundMind: ForegroundMindState;
  sceneEntities: SceneEntityToken[];
  streamMemories: StreamMemoryToken[];
  bodyConnected: boolean;
  openUserRequest: boolean;
  nowMs: number;
  triggerEmbeddingWarm: boolean;
}): GoalDesireObjectiveToken[] {
  const candidates: Array<{ token: GoalDesireObjectiveToken; rankScore: number }> = [];

  const buildToken = (spec: {
    id: string;
    kind: GoalDesireObjectiveToken['kind'];
    title: string;
    description: string;
    status: string;
    executionId?: string;
    objectiveId?: string;
    desireId?: string;
    strength: number;
    isDormant: boolean;
    isNascent: boolean;
    isActiveReady: boolean;
    isEmbodied: boolean;
    progressNorm: number;
    stalled: boolean;
    steerable: boolean;
    ageSeconds: number;
    interruptedByUser: boolean;
    actionableNow: boolean;
    semanticText: string;
    baseOrderBonus: number;
  }) => {
    const semanticEmbedding = getSemanticEmbeddingSync(spec.semanticText, {
      username: params.username,
      triggerWarm: params.triggerEmbeddingWarm,
    });
    const cueResonance = computeCueResonancePrior(
      semanticEmbedding,
      params.sceneEntities,
      params.streamMemories,
      params.username,
      params.triggerEmbeddingWarm,
      spec.kind === 'desire',
    );

    const scalars = new Float32Array(GOAL_OBJECTIVE_SCALAR_DIM);
    scalars[0] = spec.kind === 'standing_goal' ? 1 : 0;
    scalars[1] = spec.kind === 'desire' ? 1 : 0;
    scalars[2] = spec.kind === 'active_objective' ? 1 : 0;
    scalars[3] = spec.kind === 'parked_objective' ? 1 : 0;
    scalars[4] = clamp01(spec.strength);
    scalars[5] = spec.isDormant ? 1 : 0;
    scalars[6] = spec.isNascent ? 1 : 0;
    scalars[7] = spec.isActiveReady ? 1 : 0;
    scalars[8] = spec.isEmbodied ? 1 : 0;
    scalars[9] = clamp01(spec.progressNorm);
    scalars[10] = spec.stalled ? 1 : 0;
    scalars[11] = spec.steerable ? 1 : 0;
    scalars[12] = clamp01(Math.log1p(Math.max(0, spec.ageSeconds)) / Math.log1p(86400));
    scalars[13] = cueResonance;
    scalars[14] = spec.interruptedByUser ? 1 : 0;
    scalars[15] = spec.actionableNow ? 1 : 0;

    const rankScore = spec.baseOrderBonus + clamp01(spec.strength) + cueResonance * 1.5;

    candidates.push({
      rankScore,
      token: {
        id: spec.id,
        kind: spec.kind,
        title: spec.title,
        description: spec.description,
        status: spec.status,
        ...(spec.executionId ? { executionId: spec.executionId } : {}),
        ...(spec.objectiveId ? { objectiveId: spec.objectiveId } : {}),
        ...(spec.desireId ? { desireId: spec.desireId } : {}),
        strength: clamp01(spec.strength),
        isDormant: spec.isDormant,
        steerable: spec.steerable,
        semanticText: spec.semanticText,
        semanticEmbedding,
        scalars,
      },
    });
  };

  // 1. Active Durable Execution Objective (`currentTask`)
  if (params.currentTask) {
    const t = params.currentTask;
    const updatedMs = parseTsMs(t.updatedAt) ?? params.nowMs;
    const ageSec = Math.max(0, (params.nowMs - updatedMs) / 1000);
    const title = compactText(t.objective || t.instruction || 'Active objective', 160);
    const description = compactText(t.instruction || t.completionCriteria || t.objective, 220);
    const feedbackMsg = (t.feedback?.message || '').toLowerCase();
    const stalled = t.actionStatus === 'failed'
      || feedbackMsg.includes('stall')
      || feedbackMsg.includes('blocked')
      || feedbackMsg.includes('not_visible');
    const semanticText = description && description.toLowerCase() !== title.toLowerCase()
      ? `${title}: ${description}`
      : title;

    buildToken({
      id: t.objectiveId || t.executionId || 'active-objective',
      kind: 'active_objective',
      title,
      description,
      status: t.executionStatus || t.actionStatus || 'running',
      executionId: t.executionId,
      objectiveId: t.objectiveId,
      desireId: t.desireId,
      strength: 0.95,
      isDormant: false,
      isNascent: false,
      isActiveReady: true,
      isEmbodied: true,
      progressNorm: 0.5,
      stalled,
      steerable: true,
      ageSeconds: ageSec,
      interruptedByUser: params.openUserRequest,
      actionableNow: true,
      semanticText,
      baseOrderBonus: 100,
    });
  }

  // 2. Parked Durable Execution Objectives (`parkedGoals` + `foregroundMind.parkedObjectiveSummary`)
  const seenParkedIds = new Set<string>();
  for (const p of params.parkedGoals) {
    const id = p.objectiveId || p.executionId || `parked-${seenParkedIds.size}`;
    seenParkedIds.add(id);
    if (p.executionId) seenParkedIds.add(p.executionId);
    const updatedMs = parseTsMs(p.updatedAt) ?? params.nowMs;
    const ageSec = Math.max(0, (params.nowMs - updatedMs) / 1000);
    const title = compactText(p.objective || p.instruction || 'Parked objective', 160);
    const description = compactText(p.decision?.reason || p.instruction || p.objective, 220);
    const reasonLower = (p.decision?.reason || '').toLowerCase();
    const interruptedByUser = reasonLower.includes('user')
      || reasonLower.includes('human')
      || reasonLower.includes('interrupt')
      || reasonLower.includes('park');
    const semanticText = description && description.toLowerCase() !== title.toLowerCase()
      ? `${title}: ${description}`
      : title;

    buildToken({
      id,
      kind: 'parked_objective',
      title,
      description,
      status: p.executionStatus || 'idle',
      executionId: p.executionId,
      objectiveId: p.objectiveId,
      desireId: p.desireId,
      strength: 0.78,
      isDormant: true,
      isNascent: false,
      isActiveReady: false,
      isEmbodied: true,
      progressNorm: 0.35,
      stalled: false,
      steerable: true,
      ageSeconds: ageSec,
      interruptedByUser,
      actionableNow: params.bodyConnected,
      semanticText,
      baseOrderBonus: 80,
    });
  }

  const fgParked = params.foregroundMind.parkedObjectiveSummary;
  if (
    fgParked
    && !seenParkedIds.has(fgParked.objectiveId)
    && !seenParkedIds.has(fgParked.executionId)
  ) {
    const parkedMs = parseTsMs(fgParked.parkedAt) ?? params.nowMs;
    const ageSec = Math.max(0, (params.nowMs - parkedMs) / 1000);
    const title = compactText(fgParked.objective, 160);
    const description = compactText(fgParked.reason, 220);
    const reasonLower = fgParked.reason.toLowerCase();

    buildToken({
      id: fgParked.objectiveId || fgParked.executionId,
      kind: 'parked_objective',
      title,
      description,
      status: 'parked',
      executionId: fgParked.executionId,
      objectiveId: fgParked.objectiveId,
      strength: 0.78,
      isDormant: true,
      isNascent: false,
      isActiveReady: false,
      isEmbodied: true,
      progressNorm: 0.35,
      stalled: false,
      steerable: true,
      ageSeconds: ageSec,
      interruptedByUser: reasonLower.includes('user') || reasonLower.includes('human') || reasonLower.includes('interrupt'),
      actionableNow: params.bodyConnected,
      semanticText: `${title}: ${description}`,
      baseOrderBonus: 80,
    });
  }

  // 3. Open Agency Desires (active + nascent + pending + paused/dormant + evaluating/approved!)
  for (const desire of params.desires) {
    if (!isOpenDesire(desire)) continue;
    const updatedMs = parseTsMs(desire.updatedAt || desire.createdAt) ?? params.nowMs;
    const ageSec = Math.max(0, (params.nowMs - updatedMs) / 1000);
    const title = compactText(desire.title, 160);
    const motivation = compactText(desire.description || desire.reason || '', 180);
    const semanticText = motivation && motivation.toLowerCase() !== title.toLowerCase()
      ? `${title}. ${motivation}`
      : title;

    const isDormant = WAITING_DESIRE_STATUSES.includes(desire.status)
      || desire.status === 'awaiting_approval'
      || desire.status === 'questioning'
      || desire.status === 'needs_attention';
    const isNascent = desire.status === 'nascent';
    const isActiveReady = desire.status === 'approved' || desire.status === 'executing';
    const isEmbodied = EMBODIED_TEXT_HINT_RE.test(semanticText);
    const progressNorm = (desire as unknown as { goalProgress?: { progressPercent?: number } }).goalProgress?.progressPercent !== undefined
      ? clamp01(((desire as unknown as { goalProgress: { progressPercent: number } }).goalProgress.progressPercent) / 100)
      : desire.status === 'executing'
        ? 0.5
        : desire.status === 'approved'
          ? 0.25
          : 0;

    buildToken({
      id: desire.id,
      kind: 'desire',
      title,
      description: motivation || title,
      status: desire.status,
      desireId: desire.id,
      strength: clamp01(desire.strength),
      isDormant,
      isNascent,
      isActiveReady,
      isEmbodied,
      progressNorm,
      stalled: desire.status === 'needs_attention',
      steerable: desire.status === 'executing',
      ageSeconds: ageSec,
      interruptedByUser: false,
      actionableNow: (!isEmbodied || params.bodyConnected) && desire.status !== 'awaiting_approval' && desire.status !== 'questioning',
      semanticText,
      baseOrderBonus: 40,
    });
  }

  // 4. Standing Persona Goals (`shortTerm`, `midTerm`, `longTerm`)
  if (params.persona?.goals) {
    const tiers: Array<{ key: 'shortTerm' | 'midTerm' | 'longTerm'; priority: number }> = [
      { key: 'shortTerm', priority: 0.8 },
      { key: 'midTerm', priority: 0.65 },
      { key: 'longTerm', priority: 0.5 },
    ];
    const personaUpdatedMs = parseTsMs(params.persona.lastUpdated) ?? params.nowMs;
    const defaultGoalAgeSec = Math.max(0, (params.nowMs - personaUpdatedMs) / 1000);

    for (const tier of tiers) {
      const entries = Array.isArray(params.persona.goals[tier.key]) ? params.persona.goals[tier.key] : [];
      for (let idx = 0; idx < entries.length; idx += 1) {
        const entry = entries[idx];
        if (!entry || typeof entry.goal !== 'string' || !entry.goal.trim()) continue;
        const stLower = (entry.status || 'active').toLowerCase();
        if (stLower === 'completed' || stLower === 'archived' || stLower === 'rejected') continue;
        const title = compactText(entry.goal, 160);
        const desc = compactText(entry.description || `${tier.key} standing persona goal`, 180);
        const semanticText = entry.description ? `${title}. ${desc}` : title;
        const goalTs = parseTsMs(entry.approvedAt || entry.proposedAt) ?? personaUpdatedMs;
        const ageSec = Math.max(0, (params.nowMs - goalTs) / 1000) || defaultGoalAgeSec;
        const isDormant = stLower === 'paused' || stLower === 'dormant' || stLower === 'aspirational';

        buildToken({
          id: entry.id || `goal-${tier.key}-${idx}`,
          kind: 'standing_goal',
          title,
          description: desc,
          status: entry.status || 'active',
          strength: tier.priority,
          isDormant,
          isNascent: false,
          isActiveReady: false,
          isEmbodied: false,
          progressNorm: 0,
          stalled: false,
          steerable: false,
          ageSeconds: ageSec,
          interruptedByUser: false,
          actionableNow: false,
          semanticText,
          baseOrderBonus: 20,
        });
      }
    }
  }

  candidates.sort((a, b) => b.rankScore - a.rankScore);
  return candidates.slice(0, MAX_GOAL_DESIRE_OBJECTIVES).map(c => c.token);
}

/**
 * Assembles the complete 5-group `StateTokenSet` for a 5 Hz `SubconsciousCore` tick
 * (or immediate perception / speech event tick).
 */
export async function assembleStateTokenSet(
  params: AssembleStateTokenSetParams,
): Promise<StateTokenSet> {
  const nowMs = params.nowMs ?? Date.now();
  const username = params.username.trim() || 'anonymous';
  const timeZone = params.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  const triggerEmbeddingWarm = params.triggerEmbeddingWarm !== false && username !== 'anonymous';

  const cachedPersonaBundle = getCachedPersonaAndHints(username, nowMs);
  const effectiveMode: AutonomyMode = params.mode ?? cachedPersonaBundle.configuredMode;

  // 1. Body connection & latest observation
  const bodyConn = typeof params.bodyConnected === 'boolean'
    ? { connected: params.bodyConnected, sessionId: params.sessionId ?? params.observation?.sessionId ?? null }
    : params.observation
      ? {
          connected: asObj(params.observation.state)?.adapterConnected !== false
            && asObj(asObj(params.observation.state)?.body)?.authenticated !== false,
          sessionId: params.sessionId ?? params.observation.sessionId ?? null,
        }
      : readRobotOperatorBodyConnection(params.sessionId);

  const sessionId = bodyConn.sessionId;
  const observation = params.observation !== undefined
    ? params.observation
    : getLatestEnvironmentObservation(sessionId ?? undefined);

  const scopeKey = `${username}:${sessionId || 'default'}`;
  let runtimeState = sessionRuntimeStates.get(scopeKey);
  if (!runtimeState) {
    runtimeState = {
      tickIndex: 0,
      lastTickAtMs: 0,
      tracks: new Map<string, EntityTrackHistory>(),
    };
    sessionRuntimeStates.set(scopeKey, runtimeState);
  }
  const dtSeconds = runtimeState.lastTickAtMs > 0
    ? Math.max(0.02, (nowMs - runtimeState.lastTickAtMs) / 1000)
    : 0.2;
  runtimeState.lastTickAtMs = nowMs;
  const tickIndex = runtimeState.tickIndex;
  runtimeState.tickIndex += 1;

  // 2. Persona (2_000 ms TTL cached when omitted), active facet, and ForegroundMindState
  const persona: PersonaCore | null = params.persona !== undefined
    ? params.persona
    : cachedPersonaBundle.persona;

  const foregroundMind = params.foregroundMind ?? readForegroundMindState(username);
  const activeFacet = params.activeFacet
    || cachedPersonaBundle.activeFacet
    || foregroundMind.activeFacet
    || 'default';

  // 3. Read-only conversation & inner dialogue buffers (statSignature + 2_000 ms TTL cached, or explicit replay messages)
  const { convMessages, innerMessages } = (
    params.conversationMessages !== undefined || params.innerMessages !== undefined
  )
    ? {
        convMessages: params.conversationMessages ?? [],
        innerMessages: params.innerMessages ?? [],
      }
    : loadBuffersCached(username, nowMs);

  let latestUserTs: number | null = null;
  let latestAssistantTs: number | null = null;
  for (const m of convMessages) {
    const ts = parseTsMs(m.timestamp);
    if (ts === null || !m.content?.trim()) continue;
    if (m.role === 'user' && (latestUserTs === null || ts > latestUserTs)) latestUserTs = ts;
    if (m.role === 'assistant' && (latestAssistantTs === null || ts > latestAssistantTs)) latestAssistantTs = ts;
  }

  // 4. Queue items & Durable Execution projected tasks
  let queueItems: QueuedTask[] = params.queueItems ?? [];
  if (params.queueItems === undefined) {
    try {
      const inMem = getQueueManager().getAllTasks();
      queueItems = inMem.length > 0 ? inMem : readActiveQueueItems();
    } catch {
      queueItems = [];
    }
  }

  const hasQueuedUserTurn = queueItems.some(
    t => t.username === username
      && t.type === 'user_message'
      && (t.state === 'queued' || t.state === 'leased' || t.state === 'waiting'),
  );
  const openUserRequest = Boolean(
    hasQueuedUserTurn
    || (latestUserTs !== null
      && latestUserTs > (latestAssistantTs ?? 0)
      && nowMs - latestUserTs <= 90_000),
  );
  const secSinceHumanSpeech = latestUserTs !== null
    ? Math.max(0, (nowMs - latestUserTs) / 1000)
    : null;

  const currentScope: EmbodiedExecutionScope = {
    sessionId: sessionId ? sessionId.trim() || null : null,
    robotId: resolveObservationRobotId(observation),
  };
  let currentTask: ExecutionObjective | null = null;
  let parkedGoals: ExecutionObjective[] = [];
  if (username !== 'anonymous') {
    if (params.store !== undefined) {
      if (params.store) {
        try {
          const projected = params.store.projectedTasks(username);
          currentTask = projected.currentTask ?? resolveInFlightEnvironmentObjectiveFallback(params.store, username, nowMs);
          parkedGoals = projected.parkedGoals.filter(goal =>
            matchesEmbodiedScope(resolveExecutionEmbodiedScope(params.store, goal.executionId), currentScope),
          );
        } catch {
          currentTask = null;
          parkedGoals = [];
        }
      }
    } else {
      const projected = loadProjectedTasksCached(username, nowMs, currentScope);
      currentTask = projected.currentTask;
      parkedGoals = projected.parkedGoals;
    }
  }

  // 5. Agency Desires (2_000 ms TTL cached + invalidated immediately on `agency.changed` / manifest updates)
  const desires: Desire[] = params.desires !== undefined
    ? params.desires
    : await loadDesiresCached(username, nowMs);

  // 6. Assemble Token Group 1: SceneEntityTokens
  const sceneEntities = assembleSceneEntityTokens({
    username, nowMs, bodyConnected: bodyConn.connected, observation, explicitPerception: params.perception,
    sessionId, persona, cachedIdentityHints: params.persona === undefined ? cachedPersonaBundle : null,
    foregroundMind, runtimeState, greetingCooldownMs: params.greetingCooldownMs ?? DEFAULT_SOCIAL_GREETING_COOLDOWN_MS, triggerEmbeddingWarm,
  });

  // 7. Assemble Token Group 2: BodyAndComputeToken
  const bodyAndCompute = assembleBodyAndComputeToken({
    username, sessionId, connected: bodyConn.connected, observation, currentTask, queueItems,
    activity: params.activity ?? [], secSinceHumanSpeech, openUserRequest, speakingAloudOverride: params.speakingAloud,
    dtSeconds, nowMs, lastEscalationAtMs: params.lastEscalationAtMs,
  });

  // 8. Scope ForegroundMindState to current `(sessionId, robotId)` and require a live ExecutionStore parked goal
  const hasAuthoritativeExecutionStore = username !== 'anonymous' && params.store !== null;
  const fgParkedBackedByStore = !hasAuthoritativeExecutionStore || parkedGoals.some(
    goal => goal.executionId === foregroundMind.parkedObjectiveSummary?.executionId || goal.objectiveId === foregroundMind.parkedObjectiveSummary?.objectiveId,
  );
  const fgParkedInScope = foregroundMind.parkedObjectiveSummary && fgParkedBackedByStore
    && matchesEmbodiedScope({ sessionId: foregroundMind.parkedObjectiveSummary.sessionId ?? null, robotId: foregroundMind.parkedObjectiveSummary.robotId ?? null }, currentScope)
    ? foregroundMind.parkedObjectiveSummary : null;
  const fgOutcomesInScope = (foregroundMind.recentShortTermOutcomes ?? []).filter(item =>
    matchesEmbodiedScope({ sessionId: item.sessionId, robotId: item.robotId }, currentScope),
  );
  const scopedForegroundMind: ForegroundMindState = (
    fgParkedInScope === foregroundMind.parkedObjectiveSummary && fgOutcomesInScope.length === (foregroundMind.recentShortTermOutcomes?.length ?? 0)
  ) ? foregroundMind : { ...foregroundMind, parkedObjectiveSummary: fgParkedInScope, recentShortTermOutcomes: fgOutcomesInScope };

  // Assemble Token Group 5: StreamMemoryTokens (computed before Group 4 so `cue_resonance_prior` sees newest stream memories!)
  const personaName = persona?.identity?.name?.trim() || 'MetaHuman';
  const streamMemories = assembleStreamMemoryTokens({
    username, personaName, foregroundMind: scopedForegroundMind, conversationMessages: convMessages,
    innerMessages, openUserRequest, nowMs, triggerEmbeddingWarm,
  });

  // 9. Assemble Token Group 4: GoalDesireObjectiveTokens (with `cue_resonance_prior` against SceneEntityTokens + StreamMemoryTokens!)
  const goalsDesiresObjectives = assembleGoalDesireObjectiveTokens({
    username, persona, desires, currentTask, parkedGoals, foregroundMind: scopedForegroundMind,
    sceneEntities, streamMemories, bodyConnected: bodyConn.connected, openUserRequest, nowMs, triggerEmbeddingWarm,
  });

  // 10. Assemble Token Group 3: PersonaAffectToken
  const hasParkedObjective = parkedGoals.length > 0 || fgParkedInScope !== null;
  const ownerPresent = sceneEntities.some(e => e.relationship === 'owner');
  const personaAffect = assemblePersonaAffectToken({
    username, persona, activeFacet, foregroundMind: scopedForegroundMind,
    mode: effectiveMode, sleepConfig: cachedPersonaBundle.sleepConfig, quietHoursActive: cachedPersonaBundle.quietHoursActive,
    hasParkedObjective, ownerPresent, bodyConnected: bodyConn.connected, nowMs, timeZone, triggerEmbeddingWarm,
  });

  return {
    contractVersion: SUBCONSCIOUS_CONTRACT_VERSION, observedAt: new Date(nowMs).toISOString(), tickIndex,
    sceneEntities, bodyAndCompute, personaAffect, goalsDesiresObjectives, streamMemories,
  };
}
