import fs from 'node:fs';
import type { Desire } from '../agency/types.js';
import { loadBufferForUser } from '../buffers/conversation-buffer.js';
import type { ExecutionObjective } from '../durable-execution/types.js';
import { ENCRYPTED_EXTENSION } from '../security/encryption.js';
import type { EnvironmentObservation } from '../environment-interface/types.js';
import type { PersonaCore } from '../auth/identity.js';
import { eventBus } from '../infrastructure/event-bus/client.js';
import type { AutonomyMode, QueuedTask } from '../queue/types.js';
import type { SleepConfig } from '../settings/sleep-config.js';
import type { EmbodiedExecutionScope } from './foreground-mind.js';
import type {
  ForegroundHumanPresenceState,
  ForegroundMindState,
  SceneEntityToken,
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

export function isAutoAssistantMsg(msg: { role?: string; meta?: Record<string, unknown> }): boolean {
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

export const CAMERA_HFOV_DEG = 62;
export const JUST_APPEARED_WINDOW_MS = 2_500;
export const ENTITY_TRACK_STALE_MS = 30_000;
export const OVERNIGHT_DREAM_RESIDUE_MS = 18 * 3_600_000;
export const DAYDREAM_RESIDUE_MS = 4 * 3_600_000;
export const STREAM_WORKING_MEMORY_MAX_AGE_MS = 2 * 3_600_000;
export const COMPANION_STATE_TTL_MS = 2_000;
export const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface EntityTrackHistory { bearingDeg: number; rangeM: number | null; firstSeenMs: number; lastSeenMs: number; }
export interface SessionBusRuntimeState { tickIndex: number; lastTickAtMs: number; tracks: Map<string, EntityTrackHistory>; }
export interface CachedDesiresEntry {
  wallFetchedAtMs: number; simNowMs: number; foldersDirPath: string | null;
  foldersStatSig: string | null; manifestSigs: Array<{ path: string; sig: string }>; desires: Desire[];
}
export interface CachedPersonaHintsEntry {
  wallFetchedAtMs: number; simNowMs: number; persona: PersonaCore | null; activeFacet: string;
  baseOwnerHints: string[]; baseKnownHints: string[]; sleepConfig: SleepConfig | null;
  quietHoursActive: boolean; configuredMode: AutonomyMode;
}
export interface ScopedParkedGoal { goal: ExecutionObjective; scope: EmbodiedExecutionScope; }
export interface CachedProjectedTasksEntry {
  wallFetchedAtMs: number; simNowMs: number; dbPath: string | null; dbStatSig: string | null;
  walStatSig: string | null; currentTask: ExecutionObjective | null; parkedGoals: ScopedParkedGoal[];
}

export interface CachedBuffersEntry {
  wallFetchedAtMs: number;
  simNowMs: number;
  convPath: string | null;
  convStatSig: string | null;
  innerPath: string | null;
  innerStatSig: string | null;
  convMessages: Array<{ role: string; content: string; timestamp?: number; meta?: Record<string, unknown> }>;
  innerMessages: Array<{ role: string; content: string; timestamp?: number; meta?: Record<string, unknown> }>;
}

export interface CachedTtsSpeakingEntry {
  wallFetchedAtMs: number;
  simNowMs: number;
  speaking: boolean;
}

export const sessionRuntimeStates = new Map<string, SessionBusRuntimeState>();
export const perUserDesiresCache = new Map<string, CachedDesiresEntry>();
export const perUserPersonaHintsCache = new Map<string, CachedPersonaHintsEntry>();
export const perUserProjectedTasksCache = new Map<string, CachedProjectedTasksEntry>();
export const perUserBuffersCache = new Map<string, CachedBuffersEntry>();
export const perUserTtsSpeakingCache = new Map<string, CachedTtsSpeakingEntry>();
let agencySubscriptionRegistered = false;

export function ensureAgencyChangedSubscription(): void {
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

export function isTtlFresh(wallFetchedAtMs: number, cachedSimNowMs: number, nowMs: number, wallNowMs: number): boolean {
  return wallNowMs - wallFetchedAtMs < COMPANION_STATE_TTL_MS
    && Math.abs(nowMs - cachedSimNowMs) < COMPANION_STATE_TTL_MS;
}

export function readStatSignature(targetPath: string | null): string | null {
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


export function clamp(val: number, min: number, max: number): number {
  if (!Number.isFinite(val)) return min;
  return Math.max(min, Math.min(max, val));
}

export function clamp01(val: number): number {
  return clamp(val, 0, 1);
}

export function asObj(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

export function finiteNum(val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) ? val : null;
}

export function parseTsMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) return num;
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return null;
}

export function wrapSignedAngleDeg(deg: number): number {
  let d = deg % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return Object.is(d, -0) ? 0 : d;
}

export function resolveLocalFractionalHour(timestampMs: number, timeZone?: string): number {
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

export function compactText(raw: string, maxChars = 240): string {
  const cleaned = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/<\/?think>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 3)).trimEnd()}...`;
}

