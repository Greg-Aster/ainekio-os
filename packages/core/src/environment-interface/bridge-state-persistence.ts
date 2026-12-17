import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { systemPaths } from '../paths.js';
import { isProfileEncrypted, isProfileUnlocked } from '../encryption.js';
import { isProfileLockedError } from '../profile-sync.js';
import { acquireLock } from '../locks.js';
import { storageClient } from '../storage-client.js';
import type { QueuedTask } from '../queue/types.js';
import type {
  EnvironmentBridgeState,
  EnvironmentCommandWork,
  EnvironmentFeedback,
  EnvironmentObservation,
  EnvironmentSessionState,
} from './types.js';
import { currentEnvironmentPerception, normalizeEnvironmentPerception } from './perception.js';
import {
  clearEnvironmentBridgeDiagnosticMedia,
  evictEnvironmentBridgeDiagnosticSession,
} from './diagnostics.js';

const STATE_FILE = path.join(systemPaths.run, 'environment-bridge-state.json');
const BRIDGE_STATE_LOCK_NAME = 'environment-bridge-state';
const BRIDGE_STATE_LOCK_WAIT_MS = 2_000;
const BRIDGE_STATE_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const MAX_STATE_FILE_BYTES = 16 * 1024 * 1024;
export const STALE_AFTER_MS = 45_000;
const FUTURE_CLOCK_SKEW_MS = 5_000;
const MAX_FEEDBACK = 200;
export const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type BridgeStateWriteHook = (state: EnvironmentBridgeState) => void;

interface CachedEnvironmentBridgeState {
  diskSignature: string;
  state: EnvironmentBridgeState;
}

let bridgeStateLockDepth = 0;
let cachedBridgeState: CachedEnvironmentBridgeState | null = null;
const bridgeStateWriteHooks = new Set<BridgeStateWriteHook>();

export function registerBridgeStateWriteHook(hook: BridgeStateWriteHook): () => void {
  bridgeStateWriteHooks.add(hook);
  return () => {
    bridgeStateWriteHooks.delete(hook);
  };
}

export function isSafeKey(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !UNSAFE_KEYS.has(value);
}

export function assertSafeKey(value: unknown, label: string): string {
  if (!isSafeKey(value)) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

export function getOwnRecordValue<T>(
  record: Record<string, T> | null | undefined,
  key: unknown,
): T | undefined {
  if (!record || !isSafeKey(key) || !Object.hasOwn(record, key)) return undefined;
  return record[key];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function normalizeOriginatingInstruction(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const instruction = value.trim();
  return instruction || undefined;
}

export function withBridgeStateLock<T>(operation: () => T): T {
  if (bridgeStateLockDepth > 0) {
    return operation();
  }
  const deadline = Date.now() + BRIDGE_STATE_LOCK_WAIT_MS;
  while (true) {
    try {
      const lock = acquireLock(BRIDGE_STATE_LOCK_NAME, { exitOnSignal: false });
      bridgeStateLockDepth += 1;
      try {
        return operation();
      } finally {
        bridgeStateLockDepth -= 1;
        lock.release();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && Date.now() < deadline) {
        Atomics.wait(BRIDGE_STATE_SLEEP_BUFFER, 0, 0, 15);
        continue;
      }
      throw error;
    }
  }
}

export function getProfileLockReason(username: string): string | null {
  try {
    const status = storageClient.status(username);
    if (!status.available && status.error && isProfileLockedError(new Error(status.error))) {
      return status.error;
    }
    const resolved = storageClient.resolveProfileRoot(username);
    if (!resolved.success && resolved.error && isProfileLockedError(new Error(resolved.error))) {
      return resolved.error;
    }
    if (
      resolved.success
      && resolved.profileRoot
      && isProfileEncrypted(resolved.profileRoot)
      && !isProfileUnlocked(resolved.profileRoot)
    ) {
      return 'Profile is locked. Please unlock with your encryption password.';
    }
  } catch (error) {
    if (isProfileLockedError(error)) {
      return (error as Error).message;
    }
  }
  return null;
}

export function commandStatus(task: QueuedTask): EnvironmentCommandWork['status'] {
  if (task.state === 'queued' || task.state === 'waiting') return 'pending';
  if (task.state === 'leased') return 'dispatched';
  if (task.state === 'completed') return 'accepted';
  if (task.state === 'cancelled') return 'cancelled';
  if (task.state === 'expired') return 'expired';
  if (task.state === 'failed') return 'failed';
  return 'rejected';
}

export function environmentBodyEpoch(observation: EnvironmentObservation | undefined): string | undefined {
  const body = isRecord(observation?.state?.body) ? observation.state.body : null;
  const robotId = typeof body?.robotId === 'string' ? body.robotId : '';
  const gateway = isRecord(observation?.state?.gateway) ? observation.state.gateway : null;
  const robots = isRecord(gateway?.robots) ? gateway.robots : null;
  const selectedRobot = getOwnRecordValue(robots, robotId);
  const robot = isRecord(selectedRobot) ? selectedRobot : null;
  const epoch = typeof robot?.epoch === 'number' || typeof robot?.epoch === 'string'
    ? String(robot.epoch)
    : '';
  const movement = isRecord(observation?.state?.activeMovementUpdates) ? observation.state.activeMovementUpdates : null;
  const gatewayInstance = typeof movement?.gatewayInstance === 'string' ? movement.gatewayInstance : '';
  return robotId && epoch ? `${gatewayInstance}:${robotId}:${epoch}` : undefined;
}

function defaultState(): EnvironmentBridgeState {
  return { enabled: false, updatedAt: nowIso(), sessions: {}, feedback: [] };
}

export function boundedFeedback(items: EnvironmentFeedback[]): EnvironmentFeedback[] {
  const seen = new Set<string>();
  const unique: EnvironmentFeedback[] = [];
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index]!;
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    unique.unshift(item);
  }
  return unique.slice(-MAX_FEEDBACK);
}

export function cloneBridgeJson<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    const copy = new Array(value.length);
    for (let index = 0; index < value.length; index += 1) copy[index] = cloneBridgeJson(value[index]);
    return copy as T;
  }
  const source = value as Record<string, unknown>;
  const copy: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    if (UNSAFE_KEYS.has(key)) continue;
    copy[key] = cloneBridgeJson(source[key]);
  }
  return copy as T;
}

function normalizeState(value: Partial<EnvironmentBridgeState> | null | undefined): EnvironmentBridgeState {
  const fallback = defaultState();
  const rawSessions = value?.sessions && isRecord(value.sessions) ? value.sessions : {};
  const sessions: Record<string, EnvironmentSessionState> = {};
  for (const key of Object.keys(rawSessions)) {
    if (!isSafeKey(key)) continue;
    const rawSession = rawSessions[key];
    if (!isRecord(rawSession)) continue;
    const clonedSession = cloneBridgeJson(rawSession) as Record<string, unknown>;
    delete clonedSession.processedTextEventIds;
    if (isRecord(clonedSession.depthDemands)) {
      const safeDemands: NonNullable<EnvironmentSessionState['depthDemands']> = {};
      for (const consumerId of Object.keys(clonedSession.depthDemands)) {
        if (!isSafeKey(consumerId)) continue;
        const demand = clonedSession.depthDemands[consumerId];
        if (isRecord(demand)) {
          safeDemands[consumerId] = demand as NonNullable<EnvironmentSessionState['depthDemands']>[string];
        }
      }
      clonedSession.depthDemands = safeDemands;
    }
    sessions[key] = clonedSession as unknown as EnvironmentSessionState;
  }
  return {
    enabled: typeof value?.enabled === 'boolean' ? value.enabled : fallback.enabled,
    updatedAt: typeof value?.updatedAt === 'string' ? value.updatedAt : fallback.updatedAt,
    sessions,
    feedback: Array.isArray(value?.feedback) ? boundedFeedback(cloneBridgeJson(value.feedback)) : [],
  };
}

export function sessionLastSeenMs(session: Pick<EnvironmentSessionState, 'lastSeenAt'>): number {
  const timestamp = Date.parse(session.lastSeenAt);
  return Number.isFinite(timestamp) ? timestamp : 0;
}

export function sessionStatus(session: EnvironmentSessionState, now = Date.now()): EnvironmentSessionState['status'] {
  const lastSeen = sessionLastSeenMs(session);
  if (!lastSeen || lastSeen - now > FUTURE_CLOCK_SKEW_MS || now - lastSeen > STALE_AFTER_MS) return 'stale';
  return session.status;
}

function bridgeDiskSignature(): string {
  const stat = fs.lstatSync(STATE_FILE, { bigint: true, throwIfNoEntry: false });
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return 'missing';
  return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
}

function readStateFileSafely(): { content: string; signature: string } | null {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(STATE_FILE, flags);
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.size > BigInt(MAX_STATE_FILE_BYTES)) {
      return null;
    }
    const signature = `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}`;
    const content = fs.readFileSync(fd, 'utf8');
    return { content, signature };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function mergeInMemorySensorState(
  loaded: EnvironmentBridgeState,
  previous: EnvironmentBridgeState | undefined,
): EnvironmentBridgeState {
  if (!previous) return loaded;
  for (const [sessionId, session] of Object.entries(loaded.sessions)) {
    const prior = getOwnRecordValue(previous.sessions, sessionId);
    const loadedObs = session.latestObservation;
    const priorObs = prior?.latestObservation;
    if (!loadedObs || !priorObs) continue;
    const loadedEpoch = environmentBodyEpoch(loadedObs);
    if (!loadedEpoch || loadedEpoch !== environmentBodyEpoch(priorObs)) continue;
    let nextState: Record<string, unknown> | undefined;
    const priorPerception = priorObs.state?.perception;
    if (priorPerception) {
      const loadedPerception = loadedObs.state?.perception;
      let keepPriorPerception = !loadedPerception;
      if (loadedPerception) {
        try {
          const prevNorm = normalizeEnvironmentPerception(priorPerception);
          const loadNorm = normalizeEnvironmentPerception(loadedPerception);
          if (prevNorm.gatewayInstance === loadNorm.gatewayInstance && prevNorm.epoch === loadNorm.epoch) {
            const advance = (prevNorm.frameCounter - loadNorm.frameCounter) >>> 0;
            keepPriorPerception = advance > 0 && advance < 0x80000000;
          }
        } catch {}
      }
      if (keepPriorPerception && currentEnvironmentPerception(loadedObs, priorPerception)) {
        nextState = { ...(loadedObs.state ?? {}), perception: priorPerception };
      }
    }
    if (!loadedObs.state?.locomotionMeasurement && priorObs.state?.locomotionMeasurement) {
      nextState = { ...(nextState ?? loadedObs.state ?? {}), locomotionMeasurement: priorObs.state.locomotionMeasurement };
    }
    if (nextState) {
      session.latestObservation = { ...loadedObs, state: nextState };
    }
  }
  return loaded;
}

export function peekEnvironmentBridgeState(): EnvironmentBridgeState {
  try {
    const signature = bridgeDiskSignature();
    if (cachedBridgeState && cachedBridgeState.diskSignature === signature) {
      return cachedBridgeState.state;
    }
    if (signature === 'missing') {
      const empty = defaultState();
      cachedBridgeState = { diskSignature: 'missing', state: empty };
      return empty;
    }
    const read = readStateFileSafely();
    if (!read) {
      return defaultState();
    }
    const loaded = mergeInMemorySensorState(
      normalizeState(JSON.parse(read.content)),
      cachedBridgeState?.state,
    );
    cachedBridgeState = { diskSignature: read.signature, state: loaded };
    return loaded;
  } catch {
    return defaultState();
  }
}

export function updateEnvironmentSensorObservation(sessionId: string, latestObservation: EnvironmentObservation): void {
  if (!isSafeKey(sessionId)) return;
  const current = peekEnvironmentBridgeState();
  const session = getOwnRecordValue(current.sessions, sessionId);
  if (!session) return;
  cachedBridgeState = {
    diskSignature: bridgeDiskSignature(),
    state: {
      ...current,
      sessions: {
        ...current.sessions,
        [sessionId]: {
          ...session,
          latestObservation,
        },
      },
    },
  };
}

export function getEnvironmentBridgeStatePath(): string {
  return STATE_FILE;
}

export function readEnvironmentBridgeState(): EnvironmentBridgeState {
  return cloneBridgeJson(peekEnvironmentBridgeState());
}

export function writeEnvironmentBridgeState(state: EnvironmentBridgeState): EnvironmentBridgeState {
  return withBridgeStateLock(() => {
    const stateDir = path.dirname(STATE_FILE);
    fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(stateDir, 0o700); } catch {}
    const dirStat = fs.lstatSync(stateDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`Environment bridge state directory is not a regular directory: ${stateDir}`);
    }
    const existingStat = fs.lstatSync(STATE_FILE, { throwIfNoEntry: false });
    if (existingStat && (existingStat.isSymbolicLink() || !existingStat.isFile())) {
      throw new Error(`Environment bridge state path is not a regular file: ${STATE_FILE}`);
    }
    const previousSessionIds = cachedBridgeState ? Object.keys(cachedBridgeState.state.sessions) : [];
    const next = normalizeState({ ...state, updatedAt: nowIso() });
    const temporary = `${STATE_FILE}.${process.pid}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, `${JSON.stringify(next)}\n`, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      fs.chmodSync(temporary, 0o600);
      fs.renameSync(temporary, STATE_FILE);
    } catch (error) {
      try { fs.unlinkSync(temporary); } catch {}
      throw error;
    }
    const stored = cloneBridgeJson(next);
    cachedBridgeState = { diskSignature: bridgeDiskSignature(), state: stored };
    for (const sessionId of previousSessionIds) {
      if (!Object.hasOwn(stored.sessions, sessionId)) {
        evictEnvironmentBridgeDiagnosticSession(sessionId);
      }
    }
    for (const [sessionId, sess] of Object.entries(stored.sessions)) {
      if (sessionStatus(sess) !== 'connected') {
        clearEnvironmentBridgeDiagnosticMedia(sessionId);
      }
    }
    for (const hook of bridgeStateWriteHooks) {
      hook(stored);
    }
    return cloneBridgeJson(stored);
  });
}
