import fs from 'node:fs';
import { systemPaths } from '../storage/paths.js';
import { isProfileLockedError } from '../profiles/profile-sync.js';
import { resolvePath } from '../storage/storage-client.js';
import { openExecutionStore } from '../durable-execution/storage.js';
import { ExecutionStore, contentHash } from '../durable-execution/store.js';
import type { NewExecutionEvent } from '../durable-execution/types.js';
import { relayExecutionOutbox } from '../durable-execution/coordinator-outbox.js';
import type { QueuedTask, TaskInput } from '../queue/types.js';
import type { EnvironmentLocomotionMeasurement } from './types.js';
import {
  effectiveForwardClearanceMetres,
  summarizeDepthSpatialClearance,
  summarizeEgocentricRingHazard,
} from './active-task.js';
import { currentEnvironmentPerception, normalizeEnvironmentPerception } from './perception.js';
import {
  assertSafeKey,
  cloneBridgeJson,
  getOwnRecordValue,
  getProfileLockReason,
  isRecord,
  peekEnvironmentBridgeState,
  registerBridgeStateWriteHook,
  sessionStatus,
  updateEnvironmentSensorObservation,
} from './bridge-state-persistence.js';

interface LocomotionWakeSnapshot {
  wakeAt: number;
  positionAvailable?: boolean;
  positionReason?: string;
  yawAvailable?: boolean;
  yawReason?: string;
  cameraAvailable?: boolean;
  cameraReason?: string;
  targetAvailable?: boolean;
  targetReason?: string;
  yawDegrees?: number;
  posX?: number;
  posY?: number;
  centerMetres?: number;
  ringHazard?: boolean;
}

const MAX_EMPTY_SENSOR_WAIT_CACHE = 64;
const LOCOMOTION_WAKE_YAW_DEG = 2.5;
const LOCOMOTION_WAKE_POS_METRES = 0.03;
const LOCOMOTION_WAKE_OBSTACLE_METRES = 0.35;
const LOCOMOTION_WAKE_INTERVAL_MS = 400;
const emptySensorWaitSignatures = new Map<string, string>();
const lastLocomotionWakeBySession = new Map<string, LocomotionWakeSnapshot>();
const resolvedExecutionStorePaths = new Map<string, { usersSignature: string; path: string }>();

registerBridgeStateWriteHook(stored => {
  for (const sessionId of Array.from(lastLocomotionWakeBySession.keys())) {
    const sess = getOwnRecordValue(stored.sessions, sessionId);
    if (!sess || sessionStatus(sess) !== 'connected') {
      lastLocomotionWakeBySession.delete(sessionId);
    }
  }
});

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function extractLocomotionWakeSnapshot(value: Record<string, unknown>, nowMs: number): LocomotionWakeSnapshot {
  const position = isRecord(value.position) ? value.position : null;
  const yaw = isRecord(value.yaw) ? value.yaw : null;
  const camera = isRecord(value.camera) ? value.camera : null;
  const target = isRecord(value.target) ? value.target : null;
  const depthSpatial = position && isRecord(position.depthSpatial) ? position.depthSpatial : null;
  const depth = position && isRecord(position.depth) ? position.depth : null;
  const summarizedClearance = position
    ? summarizeDepthSpatialClearance(position as unknown as EnvironmentLocomotionMeasurement['position'])
    : null;
  const ringHazard = summarizeEgocentricRingHazard(value, 'any') !== null;
  const depthCenters = [
    summarizedClearance ? effectiveForwardClearanceMetres(summarizedClearance) : undefined,
    finiteNumber(depthSpatial?.centerMetres),
    finiteNumber(depth?.centerMetres),
  ].filter((v): v is number => v !== undefined);
  return {
    wakeAt: nowMs,
    positionAvailable: typeof position?.available === 'boolean' ? position.available : undefined,
    positionReason: position?.available === false && typeof position.reason === 'string' ? position.reason : undefined,
    yawAvailable: typeof yaw?.available === 'boolean' ? yaw.available : undefined,
    yawReason: yaw?.available === false && typeof yaw.reason === 'string' ? yaw.reason : undefined,
    cameraAvailable: typeof camera?.available === 'boolean' ? camera.available : undefined,
    cameraReason: camera?.available === false && typeof camera.reason === 'string' ? camera.reason : undefined,
    targetAvailable: typeof target?.available === 'boolean' ? target.available : undefined,
    targetReason: target?.available === false && typeof target.reason === 'string' ? target.reason : undefined,
    yawDegrees: finiteNumber(yaw?.degrees),
    posX: finiteNumber(position?.xMetres),
    posY: finiteNumber(position?.yMetres),
    centerMetres: depthCenters.length ? Math.min(...depthCenters) : undefined,
    ringHazard,
  };
}

function circularDegreesDelta(a: number, b: number): number {
  const diff = ((b - a) % 360 + 540) % 360 - 180;
  return Math.abs(diff);
}

function shouldWakeLocomotionWaiters(
  prev: LocomotionWakeSnapshot | undefined,
  next: LocomotionWakeSnapshot,
): boolean {
  if (!prev) return true;
  if (
    prev.positionAvailable !== next.positionAvailable
    || prev.positionReason !== next.positionReason
    || prev.yawAvailable !== next.yawAvailable
    || prev.yawReason !== next.yawReason
    || prev.cameraAvailable !== next.cameraAvailable
    || prev.cameraReason !== next.cameraReason
    || prev.targetAvailable !== next.targetAvailable
    || prev.targetReason !== next.targetReason
  ) {
    return true;
  }
  if (next.centerMetres !== undefined && next.centerMetres < LOCOMOTION_WAKE_OBSTACLE_METRES) {
    return true;
  }
  if (next.ringHazard) {
    return true;
  }
  if (prev.yawDegrees !== undefined && next.yawDegrees !== undefined) {
    if (circularDegreesDelta(prev.yawDegrees, next.yawDegrees) >= LOCOMOTION_WAKE_YAW_DEG) return true;
  } else if ((prev.yawDegrees === undefined) !== (next.yawDegrees === undefined)) {
    return true;
  }
  if (
    prev.posX !== undefined && prev.posY !== undefined
    && next.posX !== undefined && next.posY !== undefined
  ) {
    if (Math.hypot(next.posX - prev.posX, next.posY - prev.posY) >= LOCOMOTION_WAKE_POS_METRES) return true;
  } else if (
    (prev.posX === undefined) !== (next.posX === undefined)
    || (prev.posY === undefined) !== (next.posY === undefined)
  ) {
    return true;
  }
  const hasAvailableSource = next.positionAvailable === true
    || next.yawAvailable === true
    || next.cameraAvailable === true
    || next.targetAvailable === true;
  if (!hasAvailableSource) {
    return false;
  }
  return next.wakeAt - prev.wakeAt >= LOCOMOTION_WAKE_INTERVAL_MS;
}

function sqliteFileSignature(filePath: string): string {
  const dbStat = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });
  if (!dbStat) return 'missing';
  const walStat = fs.statSync(`${filePath}-wal`, { bigint: true, throwIfNoEntry: false });
  return `${dbStat.dev}:${dbStat.ino}:${dbStat.mtimeNs}:${dbStat.size}:${walStat ? `${walStat.ino}:${walStat.mtimeNs}:${walStat.size}` : 'nowal'}`;
}

function resolveCachedExecutionStorePath(username: string): string | null {
  if (!username.trim()) return null;
  const usersSig = sqliteFileSignature(systemPaths.usersDb);
  const cached = resolvedExecutionStorePaths.get(username);
  if (cached && cached.usersSignature === usersSig) return cached.path;
  const resolved = resolvePath({ username, category: 'state', subcategory: 'sessions', relativePath: 'executions.sqlite' });
  if (!resolved.success || !resolved.path) {
    resolvedExecutionStorePaths.delete(username);
    return null;
  }
  if (resolved.storageType === 'internal' && !resolved.error) {
    if (resolvedExecutionStorePaths.size >= MAX_EMPTY_SENSOR_WAIT_CACHE) resolvedExecutionStorePaths.clear();
    resolvedExecutionStorePaths.set(username, { usersSignature: usersSig, path: resolved.path });
  } else {
    resolvedExecutionStorePaths.delete(username);
  }
  return resolved.path;
}

function sensorWaitStateSignature(username: string): { exists: boolean; signature: string } | null {
  const storePath = resolveCachedExecutionStorePath(username);
  if (!storePath) return null;
  const dbSig = sqliteFileSignature(storePath);
  if (dbSig === 'missing') return { exists: false, signature: `missing:${ExecutionStore.currentWaitGeneration()}` };
  return { exists: true, signature: `${ExecutionStore.currentWaitGeneration()}:${dbSig}` };
}

async function wakeEnvironmentSensorWaiters(sessionId: string, event: NewExecutionEvent,
  enqueue?: (input: TaskInput) => Promise<QueuedTask>, username?: string | null): Promise<boolean> {
  if (!username) return false;
  if (getProfileLockReason(username)) return false;
  const locomotionOnly = isRecord(event.payload) && event.payload.locomotionMeasurement !== undefined;
  const reasons = [`active_task:${sessionId}:perception:locomotion`,
    ...(!locomotionOnly ? [`active_task:${sessionId}:perception`] : [])];
  const cacheKey = `${username}\0${reasons.join('\0')}`;
  const stateSignature = sensorWaitStateSignature(username);
  if (stateSignature && (!stateSignature.exists || emptySensorWaitSignatures.get(cacheKey) === stateSignature.signature)) {
    if (locomotionOnly) lastLocomotionWakeBySession.delete(sessionId);
    return false;
  }
  let emptyResult = false;
  let executions: ExecutionStore | undefined;
  try {
    executions = openExecutionStore(username);
    const waiting = executions.waitingFor(username, reasons);
    if (waiting.length === 0) {
      emptyResult = true;
      return false;
    }
    emptySensorWaitSignatures.delete(cacheKey);
    for (const execution of waiting) {
      // Sensor wakes read the latest state; retain one immutable outstanding event.
      if (!executions.events(execution.executionId, execution.lastProcessedSequence)
        .some(pending => pending.kind === 'perception_received')) {
        executions.deliverEvent(execution.executionId, event);
      }
      await relayExecutionOutbox(executions, execution.executionId, enqueue);
    }
    return true;
  } catch (error) {
    if (isProfileLockedError(error)) {
      return false;
    }
    throw error;
  } finally {
    executions?.close();
    if (emptyResult) {
      if (locomotionOnly) lastLocomotionWakeBySession.delete(sessionId);
      const afterSignature = sensorWaitStateSignature(username);
      if (afterSignature?.exists) {
        if (emptySensorWaitSignatures.size >= MAX_EMPTY_SENSOR_WAIT_CACHE) emptySensorWaitSignatures.clear();
        emptySensorWaitSignatures.set(cacheKey, afterSignature.signature);
        if (!locomotionOnly) {
          emptySensorWaitSignatures.set(`${username}\0active_task:${sessionId}:perception:locomotion`, afterSignature.signature);
        }
      }
    }
  }
}

/** Preserve source measurements and wake only an existing sensor subscription. */
export async function recordEnvironmentLocomotionMeasurement(sessionId: string, value: unknown,
  enqueue?: (input: TaskInput) => Promise<QueuedTask>, username?: string | null): Promise<boolean> {
  assertSafeKey(sessionId, 'sessionId');
  if (!isRecord(value)) throw new Error('Locomotion measurement must be an object');
  const state = peekEnvironmentBridgeState();
  const session = getOwnRecordValue(state.sessions, sessionId);
  const observation = session?.latestObservation;
  if (!session || sessionStatus(session) !== 'connected' || !observation) return false;
  const body = isRecord(observation.state?.body) ? observation.state.body : {};
  const topRing = isRecord(value.egocentricObstacleRing)
    && value.egocentricObstacleRing.schema === 'ainekio-egocentric-ring-v1'
    ? value.egocentricObstacleRing
    : null;
  if (topRing) {
    if (typeof topRing.available !== 'boolean') return false;
    if (topRing.robotId !== undefined && topRing.robotId !== body.robotId) return false;
    if (topRing.sessionId !== undefined && topRing.sessionId !== sessionId) return false;
  }
  const sources = Object.entries(value)
    .filter(([key]) => !(key === 'egocentricObstacleRing' && topRing))
    .map(([, source]) => source);
  if (!sources.length || sources.some(source => !isRecord(source)
    || typeof source.available !== 'boolean'
    || source.robotId !== body.robotId
    || (source.sessionId !== undefined && source.sessionId !== sessionId))) return false;
  updateEnvironmentSensorObservation(sessionId, {
    ...observation,
    state: { ...observation.state, locomotionMeasurement: cloneBridgeJson(value) },
  });
  const snapshot = extractLocomotionWakeSnapshot(value, Date.now());
  const previousWake = lastLocomotionWakeBySession.get(sessionId);
  if (shouldWakeLocomotionWaiters(previousWake, snapshot)) {
    const woke = await wakeEnvironmentSensorWaiters(sessionId, {
      eventId: `locomotion:${sessionId}:${contentHash(value)}`,
      kind: 'perception_received', payload: { sessionId, locomotionMeasurement: value },
    }, enqueue, username);
    if (woke) {
      lastLocomotionWakeBySession.set(sessionId, snapshot);
    } else {
      lastLocomotionWakeBySession.delete(sessionId);
    }
  }
  return true;
}

/** Update sensor state and wake an existing local behavior; never admit a new objective. */
export async function recordEnvironmentPerception(sessionId: string, value: unknown,
  enqueue?: (input: TaskInput) => Promise<QueuedTask>, username?: string | null): Promise<boolean> {
  assertSafeKey(sessionId, 'sessionId');
  const perception = normalizeEnvironmentPerception(value);
  const state = peekEnvironmentBridgeState();
  const session = getOwnRecordValue(state.sessions, sessionId);
  const observation = session?.latestObservation;
  if (!session || sessionStatus(session) !== 'connected'
    || !currentEnvironmentPerception(observation, perception)) return false;
  const previous = observation?.state?.perception;
  if (previous) {
    const older = normalizeEnvironmentPerception(previous);
    if (older.gatewayInstance === perception.gatewayInstance && older.epoch === perception.epoch) {
      const advance = (perception.frameCounter - older.frameCounter) >>> 0;
      if (advance === 0 || advance >= 0x80000000) return false;
    }
  }
  // Recognition cannot renew the control session's heartbeat or erase a still.
  updateEnvironmentSensorObservation(sessionId, {
    ...observation!,
    state: { ...(observation!.state ?? {}), perception },
  });
  // Sensor updates wake only phases subscribed to perception. A finite action
  // waiting for its receipt cannot make progress from another camera frame.
  // The execution ledger/outbox remains the single continuation owner.
  // The authenticated bridge owner owns durable waits even when all finite
  // Coordinator jobs have completed. Queue occupancy is not a subscription.
  await wakeEnvironmentSensorWaiters(sessionId, {
    eventId: `perception:${perception.gatewayInstance}:${perception.epoch}:${perception.frameCounter}`,
    kind: 'perception_received', payload: { sessionId, perception },
  }, enqueue, username);
  return true;
}

export function getEnvironmentPerception(sessionId: string) {
  const state = peekEnvironmentBridgeState();
  const session = getOwnRecordValue(state.sessions, sessionId);
  const current = session && sessionStatus(session) === 'connected'
    ? currentEnvironmentPerception(session.latestObservation) : null;
  return current ? cloneBridgeJson(current) : null;
}
