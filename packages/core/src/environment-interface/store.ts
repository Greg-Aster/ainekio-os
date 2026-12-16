import fs from 'node:fs';
import path from 'node:path';
import { systemPaths } from '../paths.js';
import { isBigBrotherModelId, resolveModelForCognitiveMode, type ModelProvider } from '../model-resolver.js';
import { isCloudProvider, isRemoteServerProvider } from '../providers/types.js';
import { getActiveBackend, type LocalBackendType } from '../llm-backend.js';
import { isProfileEncrypted, isProfileUnlocked } from '../encryption.js';
import { isProfileLockedError } from '../profile-sync.js';
import { acquireLock } from '../locks.js';
import { getQueueManager, type UnifiedQueueManager } from '../queue/unified-queue-manager.js';
import type { QueuedTask, ResourceLaneId, TaskInput } from '../queue/types.js';
import { randomUUID } from 'node:crypto';
import { resolvePath, storageClient } from '../storage-client.js';
import { openExecutionStore } from '../durable-execution/storage.js';
import { ExecutionStore, contentHash } from '../durable-execution/store.js';
import { ExecutionConflictError, type NewExecutionEvent } from '../durable-execution/types.js';
import { executionWorkInput, relayExecutionOutbox, reconcileTerminatedExecutionWork } from '../durable-execution/coordinator-outbox.js';
import { eventBus } from '../infrastructure/event-bus/client.js';
import type {
  EnvironmentAction,
  EnvironmentActionQueueOptions,
  EnvironmentActionContext,
  EnvironmentActionType,
  EnvironmentBridgeState,
  EnvironmentBridgeSummary,
  EnvironmentBridgeTextStreamItem,
  EnvironmentCommandWork,
  EnvironmentFeedback,
  EnvironmentLocomotionMeasurement,
  EnvironmentObservation,
  EnvironmentSessionState,
  EnvironmentVisualFrame,
} from './types.js';
import { environmentActionHasEnded } from './types.js';
import { effectiveForwardClearanceMetres, summarizeDepthSpatialClearance, summarizeEgocentricRingHazard } from './active-task.js';
import { validEnvironmentJpegDataUrl } from './visual-correlation.js';
import {
  environmentActionStageDurations,
  mergeEnvironmentActionTiming,
  immutableEnvironmentVisualFrame,
  withoutEnvironmentDeliveryTiming,
} from './timing.js';
import { applyInspectedTracksToSpatialCuriosity, currentEnvironmentPerception, normalizeEnvironmentPerception, projectCurrentEnvironmentPerception, retainedEnvironmentPerception } from './perception.js';
import {
  clearEnvironmentBridgeDiagnosticMedia,
  evictEnvironmentBridgeDiagnosticSession,
  getEnvironmentBridgeDiagnosticsSnapshot,
} from './diagnostics.js';
const STATE_FILE = path.join(systemPaths.run, 'environment-bridge-state.json');
const BRIDGE_STATE_LOCK_NAME = 'environment-bridge-state';
const BRIDGE_STATE_LOCK_WAIT_MS = 2_000;
const BRIDGE_STATE_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));
const MAX_STATE_FILE_BYTES = 16 * 1024 * 1024;
const STALE_AFTER_MS = 45_000;
const FUTURE_CLOCK_SKEW_MS = 5_000;
const MAX_FEEDBACK = 200;
const MAX_QUEUED_TEXT_STREAM_ITEMS = 64;
const MAX_DELIVERED_TEXT_STREAM_IDS = 128;
const DEFAULT_MAX_ACTION_DURATION_MS = 1_500;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ACTION_TYPES = new Set<EnvironmentActionType>([
  'move', 'look', 'jump', 'interact', 'stop', 'captureImage', 'requestMotion', 'faceExpression', 'speak', 'sendText',
]);
const LOCAL_BACKEND_PROVIDERS = new Set<LocalBackendType>(['llama-cpp', 'ollama']);
let bridgeStateLockDepth = 0;

function isSafeKey(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !UNSAFE_KEYS.has(value);
}

function assertSafeKey(value: unknown, label: string): string {
  if (!isSafeKey(value)) {
    throw new Error(`Invalid ${label}`);
  }
  return value;
}

function getOwnRecordValue<T>(
  record: Record<string, T> | null | undefined,
  key: unknown,
): T | undefined {
  if (!record || !isSafeKey(key) || !Object.hasOwn(record, key)) return undefined;
  return record[key];
}

function withBridgeStateLock<T>(operation: () => T): T {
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

function isLocalModelProvider(provider: ModelProvider, modelId: string): boolean {
  if (isCloudProvider(provider) || isRemoteServerProvider(provider) || isBigBrotherModelId(modelId)) {
    return false;
  }
  if (provider === 'local') {
    try {
      return getActiveBackend() !== 'remote';
    } catch {
      return true;
    }
  }
  return LOCAL_BACKEND_PROVIDERS.has(provider as LocalBackendType);
}

function getProfileLockReason(username: string): string | null {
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

function environmentObservationResource(username?: string): ResourceLaneId {
  if (!username || !/^[a-zA-Z0-9_-]+$/.test(username) || username.length > 50) {
    return 'local-llm';
  }
  try {
    if (!storageClient.exists({ username, category: 'config', subcategory: 'etc', relativePath: 'models.json' })) {
      return 'local-llm';
    }
    const resolved = resolveModelForCognitiveMode('environment', 'orchestrator', username);
    return isLocalModelProvider(resolved.provider, resolved.id) ? 'local-llm' : 'remote-llm';
  } catch {
    return 'local-llm';
  }
}

type ActionSubscriber = () => void;
type BridgeStateSubscriber = () => void;
const actionSubscribers = new Map<string, Set<ActionSubscriber>>();
const bridgeStateSubscribers = new Set<BridgeStateSubscriber>();
let bridgeStateNotificationPending = false;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function environmentBodyEpoch(observation: EnvironmentObservation | undefined): string | undefined {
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

function carryEnvironmentState(
  observation: EnvironmentObservation,
  existing: EnvironmentObservation | undefined,
): EnvironmentObservation {
  const state = { ...(observation.state ?? {}) };
  const perception = retainedEnvironmentPerception(observation, state.perception ?? existing?.state?.perception);
  delete state.perception;
  if (perception) state.perception = perception;
  return { ...observation, state };
}

function nowIso(): string {
  return new Date().toISOString();
}

function normalizeOriginatingInstruction(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const instruction = value.trim();
  return instruction || undefined;
}

function defaultState(): EnvironmentBridgeState {
  return { enabled: false, updatedAt: nowIso(), sessions: {}, feedback: [] };
}

function boundedFeedback(items: EnvironmentFeedback[]): EnvironmentFeedback[] {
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

function sessionLastSeenMs(session: Pick<EnvironmentSessionState, 'lastSeenAt'>): number {
  const timestamp = Date.parse(session.lastSeenAt);
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function sessionStatus(session: EnvironmentSessionState, now = Date.now()): EnvironmentSessionState['status'] {
  const lastSeen = sessionLastSeenMs(session);
  if (!lastSeen || lastSeen - now > FUTURE_CLOCK_SKEW_MS || now - lastSeen > STALE_AFTER_MS) return 'stale';
  return session.status;
}

function connectionFacts(session: EnvironmentSessionState): unknown {
  const source = session.latestObservation?.state;
  const body = isRecord(source?.body) ? source.body : null;
  const gateway = isRecord(source?.gateway) ? source.gateway : null;
  const robots = isRecord(gateway?.robots) ? gateway.robots : null;
  const selectedRobot = getOwnRecordValue(robots, body?.robotId);
  const robot = isRecord(selectedRobot) ? selectedRobot : null;
  const movement = isRecord(source?.activeMovementUpdates) ? source.activeMovementUpdates : null;
  return { sessionId: session.sessionId, environmentId: session.environmentId, adapter: session.adapter,
    transport: sessionStatus(session), adapterConnected: source?.adapterConnected,
    gatewayInstance: movement?.gatewayInstance, robotId: body?.robotId, authenticated: body?.authenticated,
    epoch: robot?.epoch, bodyConnection: robot?.connection_state };
}

function connectionRevision(previous: EnvironmentSessionState | undefined, current: EnvironmentSessionState): number {
  return (previous?.connectionRevision ?? 0)
    + (previous && contentHash(connectionFacts(previous)) !== contentHash(connectionFacts(current)) ? 1 : 0);
}

function retainedBodyEvent(observation: EnvironmentObservation,
  previous?: EnvironmentSessionState['latestBodyEvent']): EnvironmentSessionState['latestBodyEvent'] {
  const source = observation.state;
  const event = isRecord(source?.bodyEvent) ? source.bodyEvent : null;
  if (!event) return previous;
  const body = isRecord(source?.body) ? source.body : null;
  const gateway = isRecord(source?.gateway) ? source.gateway : null;
  const robots = isRecord(gateway?.robots) ? gateway.robots : null;
  const robotId = typeof event.robot_id === 'string' ? event.robot_id
    : typeof body?.robotId === 'string' ? body.robotId : undefined;
  const selectedRobot = getOwnRecordValue(robots, robotId);
  const robot = isRecord(selectedRobot) ? selectedRobot : null;
  const epoch = event.epoch ?? robot?.epoch;
  const movement = isRecord(source?.activeMovementUpdates) ? source.activeMovementUpdates : null;
  const attribution = {
    ...(robotId !== undefined ? { robotId } : {}),
    ...(typeof epoch === 'string' || typeof epoch === 'number' ? { epoch } : {}),
    ...(typeof movement?.gatewayInstance === 'string' ? { gatewayInstance: movement.gatewayInstance } : {}),
  };
  const identity = contentHash({ sessionId: observation.sessionId, ...attribution,
    event: typeof event.event_id === 'string' && event.event_id ? event.event_id
      : { event, observationId: observation.id, observedAt: observation.timestamp } });
  return previous?.identity === identity ? previous : { identity, observedAt: observation.timestamp, ...attribution };
}

function commandStatus(task: QueuedTask): EnvironmentCommandWork['status'] {
  if (task.state === 'queued' || task.state === 'waiting') return 'pending';
  if (task.state === 'leased') return 'dispatched';
  if (task.state === 'completed') return 'accepted';
  if (task.state === 'cancelled') return 'cancelled';
  if (task.state === 'expired') return 'expired';
  if (task.state === 'failed') return 'failed';
  return 'rejected';
}

function commandView(task: QueuedTask): EnvironmentCommandWork {
  const action = task.input as Omit<EnvironmentAction, 'id' | 'createdAt'>;
  const feedback = task.result?.feedback as EnvironmentFeedback | undefined;
  const timing = mergeEnvironmentActionTiming(
    action.timing,
    { queueEnteredAt: task.createdAt, leaseGrantedAt: task.startedAt },
    feedback?.data?.actionTiming,
  );
  return {
    id: task.id,
    workItemId: task.id,
    bodyLease: task.bodyLease,
    createdAt: task.createdAt,
    ...action,
    ...(task.durable ? { executionId: task.durable.executionId, effectId: task.durable.effectId } : {}),
    status: commandStatus(task),
    dispatchedAt: task.startedAt,
    completedAt: task.completedAt,
    result: feedback,
    correlationId: task.correlationId,
    timing,
    metadata: {
      ...(action.metadata ?? {}),
      actionStageDurations: environmentActionStageDurations(timing),
    },
  };
}

interface CachedEnvironmentBridgeState {
  diskSignature: string;
  state: EnvironmentBridgeState;
}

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
let cachedBridgeState: CachedEnvironmentBridgeState | null = null;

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

function cloneBridgeJson<T>(value: T): T {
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

function peekEnvironmentBridgeState(): EnvironmentBridgeState {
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

function updateEnvironmentSensorObservation(sessionId: string, latestObservation: EnvironmentObservation): void {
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

function pruneInactiveSessions(
  state: EnvironmentBridgeState,
  protectedSessionId: string,
  options: { replacedMatch?: { environmentId: string; adapter: string }; nowMs?: number } = {},
): string[] {
  const nowMs = options.nowMs ?? Date.now();
  const activeTaskSessions = new Set(
    getQueueManager().getAllTasks()
      .filter(task => ['queued', 'leased', 'waiting'].includes(task.state) && typeof task.input.sessionId === 'string')
      .map(task => String(task.input.sessionId)),
  );
  const replacedSessions: string[] = [];
  for (const [otherId, other] of Object.entries(state.sessions)) {
    if (otherId === protectedSessionId) continue;
    const isReplaced = Boolean(
      options.replacedMatch
      && other.environmentId === options.replacedMatch.environmentId
      && other.adapter === options.replacedMatch.adapter,
    );
    if (isReplaced) replacedSessions.push(otherId);
    const isStale = nowMs - sessionLastSeenMs(other) > STALE_AFTER_MS;
    if (!isReplaced && !isStale) continue;
    const hasDepthDemands = Boolean(other.depthDemands && Object.keys(other.depthDemands).length > 0);
    if (hasDepthDemands || activeTaskSessions.has(otherId) || getEnvironmentActionSubscriberCount(otherId) > 0) {
      continue;
    }
    delete state.sessions[otherId];
  }
  return replacedSessions;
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
    for (const sessionId of Array.from(lastLocomotionWakeBySession.keys())) {
      const sess = getOwnRecordValue(stored.sessions, sessionId);
      if (!sess || sessionStatus(sess) !== 'connected') {
        lastLocomotionWakeBySession.delete(sessionId);
      }
    }
    notifyEnvironmentBridgeStateSubscribers();
    return cloneBridgeJson(stored);
  });
}

export function summarizeEnvironmentBridgeState(state?: EnvironmentBridgeState): EnvironmentBridgeSummary {
  const resolved = state ?? peekEnvironmentBridgeState();
  const now = Date.now();
  const pendingCommands = getQueueManager().getAllTasks()
    .filter(task => task.type === 'environment_command');
  const sessions = Object.values(resolved.sessions).map(session => ({
    ...cloneBridgeJson(session),
    status: sessionStatus(session, now),
    pendingCommandCount: pendingCommands.filter(task => task.input.sessionId === session.sessionId).length,
  }));
  const pendingCommandCount = pendingCommands.length;
  return {
    enabled: resolved.enabled,
    updatedAt: resolved.updatedAt,
    sessionCount: sessions.length,
    pendingCommandCount,
    sessions,
  };
}

export function setEnvironmentBridgeEnabled(enabled: boolean): EnvironmentBridgeState {
  const next = withBridgeStateLock(() => {
    const state = readEnvironmentBridgeState();
    state.enabled = enabled;
    return writeEnvironmentBridgeState(state);
  });
  notifyEnvironmentActionSubscribers();
  return next;
}

function bridgeObservationActionId(observation: EnvironmentObservation): string {
  const metadataActionId = typeof observation.metadata?.actionId === 'string'
    ? observation.metadata.actionId.trim()
    : '';
  return metadataActionId
    || observation.feedback?.find(item => item.actionId)?.actionId?.trim()
    || '';
}

function environmentBridgeObservation(
  observation: EnvironmentObservation,
): EnvironmentObservation {
  const metadata = { ...(observation.metadata ?? {}) };
  // These fields are authored by Core owners, never by the adapter. Keep them
  // out of the Environment Bridge observation instead of mixing owner data.
  delete metadata.originatingInstruction;
  delete metadata.robotObserver;
  delete metadata.robotOperatorDecision;
  delete metadata.robotOperatorMemories;
  delete metadata.autonomousStimulus;
  delete metadata.actionContext;
  delete metadata.taskValidatorCommand;
  return { ...observation, metadata };
}

/** Observation evidence is immutable; transport diagnostics change on delivery. */
function immutableObservation(observation: EnvironmentObservation): EnvironmentObservation {
  const source = environmentBridgeObservation(observation);
  return {
    ...source,
    metadata: withoutEnvironmentDeliveryTiming(source.metadata),
    ...(source.visual ? { visual: immutableEnvironmentVisualFrame(source.visual) } : {}),
    ...(source.visuals ? { visuals: source.visuals.map(immutableEnvironmentVisualFrame) } : {}),
    ...(source.feedback ? { feedback: source.feedback.map(feedback => ({ ...feedback, data: withoutEnvironmentDeliveryTiming(feedback.data) })) } : {}),
  };
}

export function getEnvironmentActionContext(
  observation: EnvironmentObservation,
): EnvironmentActionContext | null {
  const actionId = bridgeObservationActionId(observation);
  if (!actionId) return null;
  const task = getQueueManager().findTask(candidate => candidate.type === 'environment_command'
    && (candidate.input.id === actionId || (!candidate.input.id && candidate.id === actionId)));
  if (!task || task.type !== 'environment_command') return null;
  const requested = task.input as Partial<EnvironmentAction>;
  const taskInputMetadata = isRecord(task.input?.metadata)
    ? task.input.metadata
    : null;
  const taskMetadata = isRecord(task.metadata) ? task.metadata : null;
  const originatingInstruction = normalizeOriginatingInstruction(
    taskMetadata?.originatingInstruction,
  );
  const resultFeedback = isRecord(task.result?.feedback) ? task.result.feedback : null;
  const taskFeedbackData = isRecord(resultFeedback?.data) ? resultFeedback.data : null;
  const observationFeedbackData = observation.feedback
    ?.filter(item => item.actionId === actionId)
    .map(item => item.data)
    .filter(isRecord);
  const actionTiming = mergeEnvironmentActionTiming(
    task.input?.timing,
    { queueEnteredAt: task.createdAt, leaseGrantedAt: task.startedAt },
    taskFeedbackData?.actionTiming,
    task.result?.actionTiming,
    ...(observationFeedbackData?.map(data => data.actionTiming) ?? []),
  );
  return {
    actionId,
    status: typeof resultFeedback?.type === 'string'
      ? resultFeedback.type
      : commandStatus(task),
    requested: {
      type: requested.type,
      ...(requested.description ? { description: requested.description } : {}),
      ...(requested.direction ? { direction: requested.direction } : {}),
      ...(typeof requested.units === 'number' ? { units: requested.units } : {}),
      ...(requested.target ? { target: requested.target } : {}),
    },
    ...(task.correlationId ? { correlationId: task.correlationId } : {}),
    ...(originatingInstruction ? { originatingInstruction } : {}),
    queuedAt: task.createdAt,
    ...(task.completedAt ? { completedAt: task.completedAt } : {}),
    ...(resultFeedback
      ? {
          result: {
            type: typeof resultFeedback.type === 'string' ? resultFeedback.type : undefined,
            message: typeof resultFeedback.message === 'string' ? resultFeedback.message : undefined,
          },
        }
      : {}),
    ...(isRecord(taskInputMetadata?.robotObserver)
      ? { robotObserver: taskInputMetadata.robotObserver }
      : {}),
    actionTiming,
  };
}

export function sanitizeEnvironmentBridgeObservation(
  observation: EnvironmentObservation,
): EnvironmentObservation {
  return environmentBridgeObservation(observation);
}

function persistEnvironmentObservation(
  observation: EnvironmentObservation,
): { summary: EnvironmentBridgeSummary; observation: EnvironmentObservation } {
  const sessionId = assertSafeKey(observation.sessionId, 'sessionId');
  const contextualObservation = environmentBridgeObservation(cloneBridgeJson(observation));
  const { written, poseAwareObservation, replacedSessions } = withBridgeStateLock(() => {
    const state = readEnvironmentBridgeState();
    const existing = getOwnRecordValue(state.sessions, sessionId);
    const poseAware = carryEnvironmentState(
      contextualObservation,
      existing?.latestObservation,
    );
    const now = nowIso();
    const sameVisualSource = existing?.environmentId === poseAware.environmentId
      && existing.adapter === poseAware.adapter
      && environmentBodyEpoch(existing.latestObservation) === environmentBodyEpoch(poseAware)
      && (existing.latestObservation?.state?.body as Record<string, unknown> | undefined)?.robotId
        === (poseAware.state?.body as Record<string, unknown> | undefined)?.robotId;
    const latestVisual = [
      ...(sameVisualSource && existing.latestVisual ? [existing.latestVisual] : []),
      ...(poseAware.visual ? [poseAware.visual] : []),
      ...(poseAware.visuals ?? []),
    ].filter(frame => validEnvironmentJpegDataUrl(frame.dataUrl))
      .sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? ''))[0];
    const session: EnvironmentSessionState = {
      sessionId: poseAware.sessionId,
      environmentId: poseAware.environmentId,
      adapter: poseAware.adapter,
      status: 'connected',
      firstSeenAt: existing?.firstSeenAt ?? poseAware.timestamp ?? now,
      lastSeenAt: poseAware.timestamp ?? now,
      latestObservation: poseAware,
      latestBodyEvent: retainedBodyEvent(poseAware, existing?.latestBodyEvent),
      latestVisual,
      depthDemands: existing?.depthDemands,
    };
    session.connectionRevision = connectionRevision(existing, session);
    const replaced = pruneInactiveSessions(state, session.sessionId, {
      replacedMatch: { environmentId: session.environmentId, adapter: session.adapter },
    });
    state.sessions[sessionId] = session;
    if (poseAware.feedback?.length) {
      state.feedback = boundedFeedback([...state.feedback, ...poseAware.feedback]);
    }
    return {
      written: writeEnvironmentBridgeState(state),
      poseAwareObservation: poseAware,
      replacedSessions: replaced,
    };
  });
  for (const staleSessionId of replacedSessions) {
    clearEnvironmentBridgeDiagnosticMedia(staleSessionId);
  }
  return {
    summary: summarizeEnvironmentBridgeState(written),
    observation: poseAwareObservation,
  };
}

export function recordEnvironmentObservation(
  observation: EnvironmentObservation,
): EnvironmentBridgeSummary {
  return persistEnvironmentObservation(observation).summary;
}

export function applyRobotStatusToEnvironmentObservation(
  observation: EnvironmentObservation,
  robotStatus: Record<string, unknown>,
): EnvironmentObservation {

  const body = observation.state?.body;
  const bodyRecord = body && typeof body === 'object' && !Array.isArray(body)
    ? body as Record<string, unknown>
    : null;
  if (bodyRecord?.authenticated === false) return observation;
  const statusRobotId = typeof robotStatus.robot_id === 'string'
    ? robotStatus.robot_id
    : undefined;
  const observedRobotId = typeof bodyRecord?.robotId === 'string'
    ? bodyRecord.robotId
    : undefined;
  if (statusRobotId && observedRobotId && statusRobotId !== observedRobotId) {
    return observation;
  }

  const gateway = isRecord(observation.state?.gateway) ? observation.state.gateway : {};
  const robots = isRecord(gateway.robots) ? gateway.robots : {};
  const safeObservedRobotId = isSafeKey(observedRobotId) ? observedRobotId : undefined;
  const selectedRobot = getOwnRecordValue(robots, safeObservedRobotId);
  const robot = isRecord(selectedRobot) ? selectedRobot : {};
  if (robotStatus.epoch !== undefined && robot.epoch !== undefined && robotStatus.epoch !== robot.epoch) return observation;
  const cameraReady = typeof robotStatus.camera_ready === 'boolean' ? robotStatus.camera_ready : bodyRecord?.cameraReady;
  const hasCamera = typeof cameraReady === 'boolean';
  const actions: EnvironmentActionType[] = observation.capabilities.actions.filter(
    action => action !== 'captureImage',
  );
  if (cameraReady) actions.push('captureImage');
  return {
    ...observation,
    capabilities: {
      ...observation.capabilities,
      actions: hasCamera ? actions : observation.capabilities.actions,
      visual: hasCamera ? cameraReady : observation.capabilities.visual,
    },
    state: {
      ...(observation.state ?? {}),
      body: {
        ...(bodyRecord ?? {}),
        ...(hasCamera ? { cameraReady } : {}),
      },
      ...(safeObservedRobotId ? { gateway: { ...gateway, robots: { ...robots, [safeObservedRobotId]: {
        ...robot, status: { ...(isRecord(robot.status) ? robot.status : {}), ...cloneBridgeJson(robotStatus) },
      } } } } : {}),
    },
  };
}

export function recordEnvironmentRobotStatus(
  sessionId: string,
  robotStatus: Record<string, unknown>,
): EnvironmentBridgeSummary {
  if (UNSAFE_KEYS.has(sessionId)) throw new Error('Invalid sessionId');
  return withBridgeStateLock(() => {
    const state = readEnvironmentBridgeState();
    const session = getOwnRecordValue(state.sessions, sessionId);
    const observation = session?.latestObservation;
    if (!session || !observation) {
      return summarizeEnvironmentBridgeState(state);
    }
    const nextObservation = applyRobotStatusToEnvironmentObservation(observation, robotStatus);
    if (nextObservation === observation || JSON.stringify(nextObservation) === JSON.stringify(observation)) {
      return summarizeEnvironmentBridgeState(state);
    }
    session.latestObservation = nextObservation;
    state.sessions[sessionId] = session;
    return summarizeEnvironmentBridgeState(writeEnvironmentBridgeState(state));
  });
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

export function publishEnvironmentObservation(
  observation: EnvironmentObservation,
  options: { username: string; graph?: string; ttsGeneration?: number; sourceObservation?: EnvironmentObservation },
): { summary: EnvironmentBridgeSummary; workId: string; executionId?: string } {
  const actionId = bridgeObservationActionId(observation);
  const parentWork = actionId ? getQueueManager().findTask(task => task.type === 'environment_command'
    && task.input.id === actionId) : null;
  if (parentWork && parentWork.input.sessionId !== observation.sessionId) {
    throw new Error('Observation belongs to a different robot session');
  }
  const hasUserInput = observation.text?.some(event => event.source === 'player' && event.text?.trim());
  if (parentWork?.durable && !hasUserInput) {
    if (parentWork.username !== options.username) throw new Error('Robot result belongs to a different profile');
    const store = openExecutionStore(parentWork.username);
    try {
      const effect = store.dispatch(parentWork.durable.effectId);
      if (effect.actionId !== actionId) throw new Error('Observation does not match the dispatched action');
      let incoming: NewExecutionEvent = {
        eventId: `observation:${observation.sessionId}:${observation.id || observation.timestamp}`,
        kind: 'observation_received', actionId, workItemId: parentWork.id,
        payload: { environmentObservation: immutableObservation(options.sourceObservation ?? observation), environmentObservationCurrent: true },
      };
      const previous = store.findEvent(parentWork.durable.executionId, incoming.eventId);
      if (previous) {
        const persisted: NewExecutionEvent = { eventId: previous.eventId, kind: previous.kind, payload: previous.payload,
          actionId: previous.actionId, workItemId: previous.workItemId, parentEventId: previous.parentEventId };
        if (!isRecord(previous.payload) || !isRecord(previous.payload.environmentObservation)
          || contentHash({ ...persisted, payload: { ...previous.payload,
            environmentObservation: immutableObservation(previous.payload.environmentObservation as unknown as EnvironmentObservation) } }) !== contentHash(incoming)) {
          throw new ExecutionConflictError('Event ID reused with different content');
        }
        // Older events included delivery timing. Keep their committed bytes and
        // receipt; compare their immutable evidence using the current contract.
        incoming = persisted;
      }
      const event = store.deliverEvent(parentWork.durable.executionId, incoming);
      const recorded = persistEnvironmentObservation(observation);
      return { summary: recorded.summary, workId: `${parentWork.durable.executionId}:resume:${event.eventId}`,
        executionId: parentWork.durable.executionId };
    } finally { store.close(); }
  }
  const recorded = persistEnvironmentObservation(observation);
  const bridgeObservation = recorded.observation;
  const actionContext = getEnvironmentActionContext(bridgeObservation);
  const work = getQueueManager().enqueue({
    type: 'environment_observation',
    handler: 'environment.observation',
    resource: environmentObservationResource(options.username),
    source: 'environment',
    priority: 'high',
    input: {
      observation: bridgeObservation,
      observationCurrent: true,
      actionContext,
      graph: options.graph,
      ttsGeneration: options.ttsGeneration,
    },
    username: options.username,
    cognitiveMode: 'environment',
    correlationId: actionContext?.correlationId
      ?? (typeof bridgeObservation.metadata?.correlationId === 'string'
        ? bridgeObservation.metadata.correlationId
        : bridgeObservation.feedback?.find(item => item.actionId)?.actionId),
    idempotencyKey: `environment-observation:${bridgeObservation.sessionId}:${bridgeObservation.id || bridgeObservation.timestamp}`,
    maxAttempts: 1,
    metadata: {
      producer: 'environment-bridge',
      sessionId: bridgeObservation.sessionId,
    },
  });
  return { summary: recorded.summary, workId: work.id };
}

export function touchEnvironmentSession(sessionId: string): EnvironmentBridgeSummary {
  if (UNSAFE_KEYS.has(sessionId)) throw new Error('Invalid sessionId');
  return withBridgeStateLock(() => {
    const state = readEnvironmentBridgeState();
    const session = getOwnRecordValue(state.sessions, sessionId);
    if (!session) return summarizeEnvironmentBridgeState(state);
    const next = { ...session, lastSeenAt: nowIso(), status: 'connected' as const };
    next.connectionRevision = connectionRevision(session, next);
    pruneInactiveSessions(state, sessionId);
    state.sessions[sessionId] = next;
    return summarizeEnvironmentBridgeState(writeEnvironmentBridgeState(state));
  });
}

/**
 * Resolve an Environment Bridge session ID from actual registered Bridge state.
 * Non-bridge identifiers never masquerade as a connected robot session.
 */
export function resolveEnvironmentSessionId(
  candidate?: unknown,
  options?: { fallbackToConnected?: boolean; requireConnected?: boolean },
): string {
  const trimmed = typeof candidate === 'string' ? candidate.trim() : '';
  const fallbackToConnected = options?.fallbackToConnected !== false;
  const requireConnected = options?.requireConnected === true;
  const bridge = summarizeEnvironmentBridgeState();

  if (trimmed) {
    if (requireConnected) {
      if (bridge.sessions.some(session => session.sessionId === trimmed && session.status === 'connected')) {
        return trimmed;
      }
    } else {
      const diagnostics = getEnvironmentBridgeDiagnosticsSnapshot();
      const knownInBridge = bridge.sessions.some(session => session.sessionId === trimmed);
      const knownInDiagnostics = diagnostics.sessions.some(session => session.sessionId === trimmed);
      const knownObservation = getLatestEnvironmentObservation(trimmed);
      if (knownInBridge || knownInDiagnostics || knownObservation?.sessionId === trimmed) {
        return trimmed;
      }
    }
  }

  if (!fallbackToConnected) return '';

  return bridge.sessions
    .filter(session => session.status === 'connected')
    .sort((a, b) => sessionLastSeenMs(b) - sessionLastSeenMs(a))[0]?.sessionId
    ?? getLatestEnvironmentObservation()?.sessionId
    ?? '';
}

export function getLatestEnvironmentObservation(sessionId?: string): EnvironmentObservation | undefined {
  const state = peekEnvironmentBridgeState();
  if (sessionId) {
    const observation = getOwnRecordValue(state.sessions, sessionId)?.latestObservation;
    return observation ? cloneBridgeJson(projectCurrentEnvironmentPerception(observation)) : undefined;
  }
  const now = Date.now();
  const observation = Object.values(state.sessions)
    .filter(session => sessionStatus(session, now) === 'connected')
    .sort((a, b) => sessionLastSeenMs(b) - sessionLastSeenMs(a))[0]
    ?.latestObservation;
  return observation ? cloneBridgeJson(projectCurrentEnvironmentPerception(observation)) : undefined;
}

export function getLatestEnvironmentVisual(sessionId: string): EnvironmentVisualFrame | undefined {
  const visual = getOwnRecordValue(peekEnvironmentBridgeState().sessions, sessionId)?.latestVisual;
  return visual ? cloneBridgeJson(visual) : undefined;
}

export function queueEnvironmentBridgeText(input: {
  id?: string;
  sessionId?: string;
  text: string;
  role?: 'assistant' | 'user' | 'system';
  source?: string;
  cognitiveMode?: string;
  executionId?: string;
  timestamp?: string;
}): { queued: boolean; reason?: string; item?: EnvironmentBridgeTextStreamItem; targetSessionId: string } {
  const trimmed = typeof input.text === 'string' ? input.text.trim() : '';
  if (!trimmed) {
    return { queued: false, reason: 'empty', targetSessionId: '' };
  }
  const requestedSession = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
  if (UNSAFE_KEYS.has(requestedSession)) {
    throw new Error('Invalid sessionId');
  }
  const outcome = withBridgeStateLock(() => {
    const state = readEnvironmentBridgeState();
    if (!state.enabled) {
      return { queued: false as const, reason: 'bridge_disabled', targetSessionId: '', notify: false };
    }
    const now = Date.now();
    const connectedSessions = Object.values(state.sessions)
      .filter(session => sessionStatus(session, now) === 'connected')
      .sort((a, b) => sessionLastSeenMs(b) - sessionLastSeenMs(a));
    const targetSession = requestedSession
      ? connectedSessions.find(session => session.sessionId === requestedSession)
      : connectedSessions[0];
    if (!targetSession) {
      return { queued: false as const, reason: 'no_session', targetSessionId: requestedSession, notify: false };
    }
    const targetSessionId = targetSession.sessionId;
    const sessionRecord = getOwnRecordValue(state.sessions, targetSessionId)!;
    const id = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : `bridge-text-${randomUUID()}`;
    const deliveredIds = new Set(sessionRecord.deliveredTextStreamIds ?? []);
    const pending = [...(sessionRecord.pendingTextStream ?? [])];
    if (deliveredIds.has(id) || pending.some(existing => existing.id === id)) {
      return {
        queued: true as const,
        item: pending.find(existing => existing.id === id),
        targetSessionId,
        notify: false,
      };
    }
    const role: 'assistant' | 'user' | 'system' = input.role === 'user' || input.role === 'system' ? input.role : 'assistant';
    const item: EnvironmentBridgeTextStreamItem = {
      id,
      sessionId: targetSessionId,
      text: trimmed,
      role,
      ...(typeof input.source === 'string' && input.source.trim() ? { source: input.source.trim() } : {}),
      ...(typeof input.cognitiveMode === 'string' && input.cognitiveMode.trim() ? { cognitiveMode: input.cognitiveMode.trim() } : {}),
      ...(typeof input.executionId === 'string' && input.executionId.trim() ? { executionId: input.executionId.trim() } : {}),
      timestamp: typeof input.timestamp === 'string' && input.timestamp.trim() ? input.timestamp.trim() : nowIso(),
    };
    pending.push(item);
    sessionRecord.pendingTextStream = pending.slice(-MAX_QUEUED_TEXT_STREAM_ITEMS);
    writeEnvironmentBridgeState(state);
    return { queued: true as const, item, targetSessionId, notify: true };
  });
  if (outcome.notify && outcome.item) {
    notifyEnvironmentActionSubscribers(outcome.targetSessionId);
    try {
      eventBus.emit('graph', 'environment.text_stream', { sessionId: outcome.targetSessionId, messageId: outcome.item.id });
    } catch {}
  }
  return {
    queued: outcome.queued,
    ...('reason' in outcome && outcome.reason ? { reason: outcome.reason } : {}),
    ...('item' in outcome && outcome.item ? { item: outcome.item } : {}),
    targetSessionId: outcome.targetSessionId,
  };
}

export function drainEnvironmentBridgeText(sessionId: string, limit = 32): EnvironmentBridgeTextStreamItem[] {
  if (!isSafeKey(sessionId)) return [];
  const state = peekEnvironmentBridgeState();
  if (!state.enabled) return [];
  const cachedSession = getOwnRecordValue(state.sessions, sessionId);
  if (!cachedSession?.pendingTextStream?.length) return [];
  return withBridgeStateLock(() => {
    const writable = readEnvironmentBridgeState();
    const session = getOwnRecordValue(writable.sessions, sessionId);
    if (!session?.pendingTextStream?.length) return [];
    const batchCount = Math.max(1, Math.floor(limit));
    const drained = session.pendingTextStream.slice(0, batchCount);
    session.pendingTextStream = session.pendingTextStream.slice(batchCount);
    const delivered = [...(session.deliveredTextStreamIds ?? []), ...drained.map(item => item.id)];
    session.deliveredTextStreamIds = delivered.slice(-MAX_DELIVERED_TEXT_STREAM_IDS);
    writeEnvironmentBridgeState(writable);
    return drained;
  });
}

function normalizeAction(
  action: Partial<EnvironmentAction>,
  options: EnvironmentActionQueueOptions,
): Omit<EnvironmentAction, 'id' | 'createdAt'> {
  if (!action.type || !ACTION_TYPES.has(action.type)) throw new Error(`Invalid environment action type: ${String(action.type ?? '')}`);
  const allowed = options.allowedActions?.length ? new Set(options.allowedActions) : ACTION_TYPES;
  if (!allowed.has(action.type)) throw new Error(`Environment action type is not allowed: ${action.type}`);

  const maxDurationMs = Number.isFinite(options.maxDurationMs)
    ? Math.max(1, Math.floor(options.maxDurationMs!))
    : DEFAULT_MAX_ACTION_DURATION_MS;
  let durationMs = action.durationMs;
  if (durationMs !== undefined) {
    if (!Number.isFinite(durationMs) || durationMs < 0 || (durationMs === 0 && action.continuous !== true)) throw new Error(`Invalid durationMs: ${String(durationMs)}`);
    durationMs = Math.min(maxDurationMs, Math.floor(durationMs));
  } else if (action.continuous === true) {
    durationMs = 0;
  } else if (action.type === 'move' || action.type === 'look') {
    if (!Number.isFinite(options.defaultDurationMs) || options.defaultDurationMs! <= 0) {
      throw new Error(`Environment action "${action.type}" requires durationMs`);
    }
    durationMs = Math.min(maxDurationMs, Math.floor(options.defaultDurationMs!));
  }
  if (action.type === 'sendText' && !action.text?.trim()) throw new Error('Environment sendText action requires text');
  if (action.detach !== undefined) {
    if (typeof action.detach !== 'boolean') throw new Error('Invalid detach');
    if (action.type !== 'stop') throw new Error('Environment detach is only valid for stop actions');
  }
  if (action.type === 'requestMotion' && !action.description?.trim()) throw new Error('Environment requestMotion action requires a description');
  if (action.type === 'faceExpression') {
    if (action.displayRelease !== true && !action.expression?.trim()) throw new Error('Environment faceExpression action requires an expression identifier');
    if ((action.displayRelease === true || action.displayToken !== undefined)
      && !/^[a-z0-9_]{1,32}$/.test(action.displayToken ?? '')) throw new Error('Invalid display expression token');
    if (action.displayIfToken !== undefined && !/^[a-z0-9_]{1,32}$/.test(action.displayIfToken)) throw new Error('Invalid conditional expression token');
    if (action.displayTimeoutMs !== undefined && (!Number.isInteger(action.displayTimeoutMs)
      || action.displayTimeoutMs < 0 || action.displayTimeoutMs > 0xffffffff)) throw new Error('Invalid display expression timeout');
    for (const key of ['displayBackground', 'displayRelease'] as const) {
      if (action[key] !== undefined && typeof action[key] !== 'boolean') throw new Error(`Invalid ${key}`);
    }
  }
  if (action.type === 'move' && !action.direction && !action.vector) {
    throw new Error('Environment move action requires a direction or vector');
  }
  if (action.type === 'speak') {
    if (
      options.source !== 'system'
      || action.metadata?.owner !== 'tts-out'
      || typeof action.speechArtifactId !== 'string'
      || !/^speech-[a-zA-Z0-9-]{1,96}$/.test(action.speechArtifactId)
      || !Number.isFinite(action.speechDurationMs)
      || action.speechDurationMs! <= 0
    ) {
      throw new Error('Environment speech must be a tts-out renderer action');
    }
  }
  const sessionId = action.sessionId || options.sessionId || getLatestEnvironmentObservation()?.sessionId;
  if (!sessionId) throw new Error('Environment action requires a connected target session');
  assertSafeKey(sessionId, 'sessionId');
  let units: number | undefined;
  if (action.units !== undefined) {
    if (typeof action.units !== 'number' || !Number.isFinite(action.units) || action.units < 0) {
      throw new Error(`Invalid units: ${String(action.units)}`);
    }
    units = Math.floor(action.units);
  }
  let amount: number | undefined;
  if (action.amount !== undefined) {
    if (typeof action.amount !== 'number' || !Number.isFinite(action.amount)) {
      throw new Error(`Invalid amount: ${String(action.amount)}`);
    }
    amount = Math.max(0, Math.min(1, action.amount));
  }
  if (action.gait !== undefined && !['walk', 'crawl', 'run', 'crab'].includes(action.gait)) {
    throw new Error(`Invalid gait: ${String(action.gait)}`);
  }
  const maxSpeed = action.gait === 'crawl' || action.gait === 'crab' ? 100 : 200;
  if (action.speed !== undefined) {
    if (typeof action.speed !== 'number' || !Number.isFinite(action.speed) || action.speed < 0 || action.speed > maxSpeed) {
      throw new Error(`Invalid speed: ${String(action.speed)}`);
    }
  }
  if (action.stride !== undefined) {
    if (typeof action.stride !== 'number' || !Number.isFinite(action.stride) || action.stride < 1 || action.stride > 100) {
      throw new Error(`Invalid stride: ${String(action.stride)}`);
    }
  }
  if (action.rate !== undefined) {
    if (typeof action.rate !== 'number' || !Number.isFinite(action.rate) || action.rate < 0.25 || action.rate > 3) {
      throw new Error(`Invalid rate: ${String(action.rate)}`);
    }
  }
  for (const axis of ['forward', 'turn', 'lateral'] as const) {
    const axisVal = action[axis];
    if (axisVal !== undefined && (typeof axisVal !== 'number' || !Number.isFinite(axisVal) || axisVal < -100 || axisVal > 100)) {
      throw new Error(`Invalid ${axis}: ${String(axisVal)}`);
    }
  }
  const type = action.type;
  return {
    type,
    sessionId,
    ...(type === 'stop' && action.detach !== undefined ? { detach: action.detach } : {}),
    text: action.text?.trim(),
    vector: action.vector,
    direction: action.direction,
    description: type === 'requestMotion' ? action.description?.trim() : undefined,
    expression: type === 'faceExpression' ? action.expression?.trim() : undefined,
    ...(type === 'faceExpression' ? {
      displayToken: action.displayToken, displayIfToken: action.displayIfToken, displayTimeoutMs: action.displayTimeoutMs,
      displayBackground: action.displayBackground, displayRelease: action.displayRelease,
    } : {}),
    units,
    amount,
    durationMs,
    locomotionGoal: action.locomotionGoal,
    continuous: action.continuous, speed: action.speed, stride: action.stride, rate: action.rate,
    gait: action.gait, forward: action.forward, turn: action.turn, lateral: action.lateral,
    target: action.target,
    speechArtifactId: action.speechArtifactId,
    speechDurationMs: action.speechDurationMs,
    metadata: action.metadata,
  };
}

/** Normalize and describe work without admitting or dispatching it. */
export function prepareEnvironmentCommand(
  action: Partial<EnvironmentAction>,
  options: EnvironmentActionQueueOptions = {},
): TaskInput {
  const normalized = normalizeAction(action, options);
  const sessionId = normalized.sessionId!;
  return {
    type: 'environment_command',
    handler: 'environment.command',
    resource: normalized.type === 'stop' ? `environment-stop:${sessionId}`
      : normalized.type === 'captureImage' ? `environment-camera:${sessionId}`
      : normalized.type === 'speak' ? `environment-speech:${sessionId}`
      : normalized.type === 'faceExpression' ? `environment-display:${sessionId}` : `environment:${sessionId}`,
    source: options.source || 'system',
    priority: normalized.type === 'stop' ? 'critical' : 'normal',
    input: { ...normalized, id: action.id || randomUUID() },
    username: options.username || 'system',
    cognitiveMode: 'environment',
    correlationId: options.correlationId,
    idempotencyKey: options.idempotencyKey,
    maxAttempts: 1,
    metadata: {
      producer: 'environment-interface',
      sessionId,
      originatingInstruction: normalizeOriginatingInstruction(options.originatingInstruction),
    },
  };
}

export function enqueueEnvironmentAction(
  action: Partial<EnvironmentAction>,
  options: EnvironmentActionQueueOptions = {},
): EnvironmentCommandWork {
  const prepared = prepareEnvironmentCommand(action, options);
  const manager = getQueueManager();
  const sessionId = String(prepared.input.sessionId);
  const task = manager.enqueue(prepared);
  notifyEnvironmentActionSubscribers(sessionId);
  return commandView(task);
}

export function enqueueConnectedEnvironmentStops(
  username: string,
  reason = 'Active Operator emergency stop',
  now = Date.now(),
  options?: { detach?: boolean },
): EnvironmentCommandWork[] {
  const state = peekEnvironmentBridgeState();
  if (!state.enabled) return [];
  const detach = options?.detach === true;
  return Object.values(state.sessions)
    .filter(session => sessionStatus(session, now) === 'connected')
    .map(session => enqueueEnvironmentAction(
      {
        type: 'stop',
        ...(detach ? { detach: true } : {}),
        sessionId: session.sessionId,
        createdAt: new Date(now).toISOString(),
        metadata: { reason },
      },
      {
        username,
        source: 'user',
        idempotencyKey: `operator-emergency-${detach ? 'release' : 'stop'}:${session.sessionId}:${Math.floor(now / 1_000)}`,
      },
    ));
}

export function pendingEnvironmentCancellations(sessionId: string): Record<string, unknown>[] {
  return getQueueManager().getAllTasks().filter(task => task.type === 'environment_command'
    && !task.input.movementUpdate
    && task.input.sessionId === sessionId && task.cancellationRequestedAt && ['leased', 'waiting'].includes(task.state))
    .map(task => ({ cancellationId: `${task.id}:cancel:${task.cancellationRequestedAt}`,
      actionId: task.input.id, bodyLease: task.bodyLease, executionId: task.durable?.executionId,
      reason: task.cancellationReason }));
}

export function dispatchEnvironmentActions(sessionId: string, limit = 10, owner = `environment-adapter:${sessionId}`): EnvironmentCommandWork[] {
  const state = peekEnvironmentBridgeState();
  if (!state.enabled || !getOwnRecordValue(state.sessions, sessionId)) return [];
  const manager = getQueueManager();
  const claimed: EnvironmentCommandWork[] = [];
  const skippedTaskIds = new Set<string>();
  while (claimed.length < Math.max(1, limit)) {
    const next = manager.getNextExecutable(task =>
      !skippedTaskIds.has(task.id)
      && task.type === 'environment_command'
      && task.handler === 'environment.command'
      && task.input.sessionId === sessionId);
    if (!next) break;
    if (next.durable) {
      if (getProfileLockReason(next.username)) {
        skippedTaskIds.add(next.id);
        continue;
      }
      let store: ExecutionStore | undefined;
      try {
        store = openExecutionStore(next.username);
        reconcileTerminatedExecutionWork(store, next.durable.executionId, manager);
        if (manager.getTask(next.id)?.state === 'cancelled') continue;
        const effect = store.assertDispatchable(next.durable.effectId);
        if (!effect.workItemId) {
          if (manager.enqueue(executionWorkInput(store, effect)).id !== next.id) throw new Error('Conflicting body work receipt');
          store.acknowledgeAdmission(effect.effectId, next.id);
        } else if (effect.workItemId !== next.id) throw new Error('Body work does not match its admission receipt');
      }
      catch (error) {
        if (isProfileLockedError(error)) {
          skippedTaskIds.add(next.id);
          continue;
        }
        // A different worker can terminate the execution after the first read.
        // Advance only when the admission owner proves this work never started.
        if (store) {
          const cancelled = reconcileTerminatedExecutionWork(store, next.durable.executionId, manager);
          if (cancelled.some(receipt => receipt.id === next.id)) continue;
        }
        throw error;
      } finally { store?.close(); }
    }
    const task = manager.claim(next.id, owner);
    if (!task) break;
    manager.assertBodyLease(task.id);
    claimed.push(commandView(task));
  }
  return claimed;
}

export function getActiveEnvironmentDepthConsumer(sessionId: string, executionId: string): string | undefined {
  if (!isSafeKey(sessionId) || !executionId) return undefined;
  const state = peekEnvironmentBridgeState();
  const demands = getOwnRecordValue(state.sessions, sessionId)?.depthDemands;
  if (!demands) return undefined;
  const manager = getQueueManager();
  for (const [consumerId, demand] of Object.entries(demands)) {
    if (!isSafeKey(consumerId) || demand.executionId !== executionId) continue;
    const releasing = manager.getAllTasks().some(task =>
      task.handler === 'environment.visual-read'
      && task.input.sessionId === sessionId
      && task.input.vision?.operation === 'depthDemand'
      && task.input.vision?.consumerId === consumerId
      && task.input.vision?.enabled === false
      && ['queued', 'leased', 'waiting'].includes(task.state));
    if (!releasing) return consumerId;
  }
  return undefined;
}

/** Read requests use Coordinator work identity, without a physical command or body lease. */
export function reconcileEnvironmentDepthDemands(executionId?: string): void {
  const state = peekEnvironmentBridgeState();
  const manager = getQueueManager();
  for (const session of Object.values(state.sessions)) {
    if (!getEnvironmentActionSubscriberCount(session.sessionId)) continue;
    for (const [consumerId, demand] of Object.entries(session.depthDemands ?? {})) {
      if (!isSafeKey(consumerId)) continue;
      if (executionId && demand.executionId !== executionId) continue;
      if (getProfileLockReason(demand.username)) continue;
      let store: ExecutionStore | undefined;
      let ended: boolean;
      try {
        store = openExecutionStore(demand.username);
        const execution = store.find(demand.executionId);
        // Executions in 'running', 'waiting', or 'idle' (awaiting continuation input) retain warm depthDemand.
        ended = !execution || ['completed', 'failed', 'cancelled'].includes(execution.status);
      } catch (error) {
        if (isProfileLockedError(error)) continue;
        throw error;
      } finally { store?.close(); }
      if (!ended) continue;
      const alreadyReleasing = manager.getAllTasks().some(task =>
        task.handler === 'environment.visual-read'
        && task.input.sessionId === session.sessionId
        && task.input.vision?.operation === 'depthDemand'
        && task.input.vision?.consumerId === consumerId
        && task.input.vision?.enabled === false
        && ['queued', 'leased', 'waiting'].includes(task.state));
      if (alreadyReleasing) continue;
      manager.enqueue({ type: 'generic', handler: 'environment.visual-read',
        resource: `environment-depth-release:${consumerId}`, username: demand.username,
        source: 'environment', maxAttempts: 1,
        idempotencyKey: `depth-release:${consumerId}:${demand.readOwner}`,
        input: { sessionId: session.sessionId, vision: { operation: 'depthDemand', consumerId, enabled: false } } });
    }
  }
}

export function dispatchEnvironmentVisualReads(sessionId: string, owner = `environment-adapter:${sessionId}`): Record<string, unknown>[] {
  if (!isSafeKey(sessionId)) return [];
  const manager = getQueueManager();
  reconcileEnvironmentDepthDemands();
  const state = peekEnvironmentBridgeState();
  const session = getOwnRecordValue(state.sessions, sessionId);
  for (const [consumerId, demand] of Object.entries(session?.depthDemands ?? {})) {
    if (!isSafeKey(consumerId)) continue;
    if (demand.readOwner === owner) continue;
    const pending = manager.getTask(demand.requestId);
    if (pending && ['queued', 'leased', 'waiting'].includes(pending.state)) continue;
    if (getProfileLockReason(demand.username)) continue;
    let store: ExecutionStore | undefined;
    let active = false;
    try {
      store = openExecutionStore(demand.username);
      active = ['running', 'waiting', 'idle'].includes(store.find(demand.executionId)?.status ?? '');
    } catch (error) {
      if (isProfileLockedError(error)) continue;
      throw error;
    } finally { store?.close(); }
    if (active) manager.enqueue({ type: 'generic', handler: 'environment.visual-read',
      resource: `environment-depth-acquire:${consumerId}`, username: demand.username, source: 'environment', maxAttempts: 1,
      idempotencyKey: `depth-reconnect:${consumerId}:${owner}`,
      input: { sessionId, depthExecutionId: demand.executionId, vision: { operation: 'depthDemand', consumerId, enabled: true } } });
  }
  const requests: Record<string, unknown>[] = [];
  for (;;) {
    const next = manager.getNextExecutable(task => task.handler === 'environment.visual-read'
      && task.input.sessionId === sessionId);
    if (!next) break;
    const isDepthAcquire = next.input.vision?.operation === 'depthDemand' && next.input.vision.enabled === true;
    const depthExecutionId = isDepthAcquire ? (next.durable?.executionId ?? next.input.depthExecutionId) : undefined;
    const depthConsumerId = isDepthAcquire ? next.input.vision?.consumerId : undefined;
    if (isDepthAcquire && (typeof depthExecutionId !== 'string' || !depthExecutionId.trim() || !next.username || !isSafeKey(depthConsumerId))) {
      manager.cancel(next.id, 'Depth demand requires a valid execution owner and consumerId');
      continue;
    }
    const task = manager.claim(next.id, owner);
    if (!task) break;
    if (isDepthAcquire && typeof depthExecutionId === 'string' && isSafeKey(depthConsumerId)) {
      withBridgeStateLock(() => {
        const writable = readEnvironmentBridgeState();
        const targetSession = getOwnRecordValue(writable.sessions, sessionId);
        if (targetSession) {
          (targetSession.depthDemands ??= {})[depthConsumerId] = {
            executionId: depthExecutionId,
            username: task.username,
            readOwner: owner,
            requestId: task.id,
          };
          writeEnvironmentBridgeState(writable);
        }
      });
    }
    requests.push({ ...(isRecord(task.input.vision) ? task.input.vision : {}),
      ...(typeof task.input.frameId === 'string' && task.input.frameId.trim() ? { frameId: task.input.frameId.trim() } : {}),
      type: 'environment.visual.read', version: 1, requestId: task.id, sessionId });
  }
  return requests;
}

export function recordEnvironmentVisualReadResult(result: Record<string, unknown>): void {
  const manager = getQueueManager();
  const task = typeof result.requestId === 'string' ? manager.getTask(result.requestId) : undefined;
  if (!task || task.handler !== 'environment.visual-read' || task.input.sessionId !== result.sessionId) {
    throw new Error('Camera read result does not match a Coordinator request');
  }
  const sessionId = assertSafeKey(result.sessionId, 'sessionId');
  if (task.input.vision?.operation === 'depthDemand') {
    const consumerId = task.input.vision.consumerId;
    withBridgeStateLock(() => {
      const state = readEnvironmentBridgeState();
      const session = getOwnRecordValue(state.sessions, sessionId);
      if (!session) return;
      let changed = false;
      if (isSafeKey(consumerId) && session.depthDemands && Object.hasOwn(session.depthDemands, consumerId)) {
        const shouldRemoveOnRelease = result.error === undefined && task.input.vision.enabled === false;
        const shouldRemoveOnFailedAcquire = result.error !== undefined && task.input.vision.enabled === true
          && session.depthDemands[consumerId]?.requestId === task.id;
        if (shouldRemoveOnRelease || shouldRemoveOnFailedAcquire) {
          delete session.depthDemands[consumerId];
          changed = true;
        }
      }
      const vision = isRecord(result.vision) ? result.vision : undefined;
      if (session.latestObservation && task.input.vision.enabled === true && isRecord(vision?.locomotionMeasurement)) {
        session.latestObservation = {
          ...session.latestObservation,
          state: { ...session.latestObservation.state, locomotionMeasurement: cloneBridgeJson(vision.locomotionMeasurement) },
        };
        changed = true;
      }
      if (changed) writeEnvironmentBridgeState(state);
    });
  }
  if (result.error === undefined && isRecord(result.vision) && isRecord(result.vision.perception)) {
    try {
      const normalized = normalizeEnvironmentPerception(result.vision.perception);
      const state = peekEnvironmentBridgeState();
      const session = getOwnRecordValue(state.sessions, sessionId);
      if (session?.latestObservation && currentEnvironmentPerception(session.latestObservation, normalized)) {
        updateEnvironmentSensorObservation(sessionId, {
          ...session.latestObservation,
          state: { ...(session.latestObservation.state ?? {}), perception: normalized },
        });
      }
    } catch {
      // Ignore invalid inline perception; telemetry channel remains authoritative.
    }
  }
  if (
    result.error === undefined
    && (task.input.vision?.operation === 'markInspected' || (isRecord(result.vision) && result.vision.operation === 'markInspected'))
  ) {
    withBridgeStateLock(() => {
      const state = readEnvironmentBridgeState();
      const session = getOwnRecordValue(state.sessions, sessionId);
      if (!session?.latestObservation) return;
      const vision = isRecord(result.vision) ? result.vision : undefined;
      let nextSpatialCuriosity: unknown;
      if (isRecord(vision?.spatialCuriosity)) {
        nextSpatialCuriosity = cloneBridgeJson(vision.spatialCuriosity);
      } else {
        const rawMarked = Array.isArray(vision?.markedTrackIds)
          ? vision.markedTrackIds
          : (Array.isArray(task.input.vision?.trackIds) ? task.input.vision.trackIds : []);
        const markedIds = rawMarked.filter((id: unknown): id is string => typeof id === 'string' && Boolean(id.trim()));
        if (markedIds.length > 0 && isRecord(session.latestObservation.state?.spatialCuriosity)) {
          nextSpatialCuriosity = applyInspectedTracksToSpatialCuriosity(
            session.latestObservation.state.spatialCuriosity,
            markedIds,
          );
        }
      }
      if (isRecord(nextSpatialCuriosity)) {
        session.latestObservation = {
          ...session.latestObservation,
          state: {
            ...(session.latestObservation.state ?? {}),
            spatialCuriosity: nextSpatialCuriosity as any,
          },
        };
        writeEnvironmentBridgeState(state);
      }
    });
  }
  if (result.error !== undefined) {
    manager.complete(task.id, false, { code: 'camera_read_failed', message: String(result.error), retryable: false });
  } else if (task.input.vision) {
    const matchedVisual = result.visual;
    const validMatchedVisual = isRecord(matchedVisual)
      && typeof matchedVisual.id === 'string'
      && typeof matchedVisual.timestamp === 'string'
      && validEnvironmentJpegDataUrl(matchedVisual.dataUrl)
      ? matchedVisual
      : undefined;
    manager.complete(task.id, true, {
      vision: result.vision,
      ...(validMatchedVisual ? { visual: validMatchedVisual } : {}),
    });
  } else {
    const visual = result.visual;
    if (visual !== null && (!isRecord(visual) || typeof visual.id !== 'string'
      || typeof visual.timestamp !== 'string' || !validEnvironmentJpegDataUrl(visual.dataUrl))) {
      throw new Error('Camera read returned invalid image evidence');
    }
    manager.complete(task.id, true, { visual });
  }
}

/** Restored finite reads have the same connection requirement as newly admitted reads. */
export function reconcileEnvironmentVisualRead(task: QueuedTask, manager: UnifiedQueueManager): void {
  if (task.handler !== 'environment.visual-read' || task.input.vision?.operation === 'depthDemand'
    || !['queued', 'leased', 'waiting'].includes(task.state)) return;
  const sessionId = String(task.input.sessionId);
  if (peekEnvironmentBridgeState().enabled && getEnvironmentActionSubscriberCount(sessionId)) return;
  const message = 'Camera read requires the selected Environment Bridge connection';
  if (task.state === 'queued' && !manager.claim(task.id, `environment-adapter:${sessionId}`)) {
    manager.cancel(task.id, message);
    return;
  }
  manager.complete(task.id, false, { code: 'bridge_disconnected', message, retryable: false });
}

function isEnvironmentCommandAccepted(task: QueuedTask): boolean {
  if (!task.durable) return false;
  if (getProfileLockReason(task.username)) return true;
  let store: ExecutionStore | undefined;
  try {
    store = openExecutionStore(task.username);
    return store.dispatch(task.durable.effectId).status !== 'admitted';
  } catch {
    return true;
  } finally {
    store?.close();
  }
}

function reconcileUnacceptedStreamCommand(task: QueuedTask, owner: string): void {
  const manager = getQueueManager();
  const current = manager.getTask(task.id);
  if (!current || current.type !== 'environment_command' || current.state !== 'leased' || current.leaseOwner !== owner) {
    return;
  }
  if (isEnvironmentCommandAccepted(current)) return;
  const actionId = typeof current.input.id === 'string' && current.input.id.trim()
    ? current.input.id.trim()
    : current.id;
  try {
    const recorded = recordEnvironmentActionResult({
      id: `stream-disconnected:${current.id}:${owner}`,
      timestamp: new Date().toISOString(),
      type: 'outcome_unknown',
      actionId,
      message: 'Environment action stream closed before adapter acceptance',
      data: {
        producer: 'environment-bridge',
        delivery: { stage: 'acceptance', outcome: 'unknown' },
      },
    });
    if (recorded?.action.executionId) {
      const store = openExecutionStore(recorded.username);
      void relayExecutionOutbox(store, recorded.action.executionId).finally(() => store.close());
    }
  } catch (error) {
    if (!isProfileLockedError(error)) {
      console.error('[environment-bridge] Failed to reconcile orphaned stream command:', error);
    }
  }
}

export function releaseEnvironmentStreamWork(
  sessionId: string,
  owner?: string,
  unyieldedTaskIds?: ReadonlySet<string>,
): void {
  const manager = getQueueManager();
  const streamScopedOwner = typeof owner === 'string' && owner.startsWith(`environment-adapter:${sessionId}:`);
  for (const task of manager.getAllTasks()) {
    if (task.type === 'environment_command' && task.input.sessionId === sessionId
      && task.state === 'leased' && (!owner || task.leaseOwner === owner)) {
      if (unyieldedTaskIds?.has(task.id)) {
        manager.releaseForRedelivery(task.id);
        continue;
      }
      if (task.input.type === 'speak') {
        manager.requeue(task, { code: 'outcome_unknown', message: 'Speech delivery connection ended', retryable: false });
        continue;
      }
      if (streamScopedOwner && owner && !isEnvironmentCommandAccepted(task)) {
        if (task.input.type === 'faceExpression') {
          reconcileUnacceptedStreamCommand(task, owner);
        } else {
          const timer = setTimeout(() => reconcileUnacceptedStreamCommand(task, owner), 2_000);
          timer.unref?.();
        }
      }
    }
    if (task.handler === 'environment.visual-read' && task.input.sessionId === sessionId
      && ['queued', 'leased', 'waiting'].includes(task.state)
      && (!owner || task.leaseOwner === owner || task.state === 'queued' && !getEnvironmentActionSubscriberCount(sessionId))) {
      if (task.input.vision?.operation === 'depthDemand') {
        if (task.state !== 'queued') manager.releaseForRedelivery(task.id);
        continue;
      }
      if (task.state === 'queued') manager.cancel(task.id, 'Camera read interrupted by bridge disconnection');
      else manager.complete(task.id, false, { code: 'bridge_disconnected', message: 'Camera read interrupted by bridge disconnection', retryable: false });
    }
  }
  if (getEnvironmentActionSubscriberCount(sessionId) === 0) {
    clearEnvironmentBridgeDiagnosticMedia(sessionId);
  }
}

export function subscribeEnvironmentActions(sessionId: string, subscriber: ActionSubscriber): () => void {
  const subscribers = actionSubscribers.get(sessionId) ?? new Set<ActionSubscriber>();
  subscribers.add(subscriber);
  actionSubscribers.set(sessionId, subscribers);
  notifyEnvironmentBridgeStateSubscribers();
  return () => {
    const current = actionSubscribers.get(sessionId);
    current?.delete(subscriber);
    if (current?.size === 0) actionSubscribers.delete(sessionId);
    notifyEnvironmentBridgeStateSubscribers();
  };
}

export function subscribeEnvironmentBridgeState(subscriber: BridgeStateSubscriber): () => void {
  bridgeStateSubscribers.add(subscriber);
  return () => { bridgeStateSubscribers.delete(subscriber); };
}

export function getEnvironmentActionSubscriberCount(sessionId?: string): number {
  if (sessionId) return actionSubscribers.get(sessionId)?.size ?? 0;
  return [...actionSubscribers.values()].reduce((total, subscribers) => total + subscribers.size, 0);
}

function notifyEnvironmentActionSubscribers(sessionId?: string): void {
  const subscribers = sessionId
    ? actionSubscribers.get(sessionId)
    : new Set([...actionSubscribers.values()].flatMap(set => [...set]));
  for (const subscriber of subscribers ?? []) queueMicrotask(subscriber);
}

function notifyEnvironmentBridgeStateSubscribers(): void {
  if (bridgeStateNotificationPending || bridgeStateSubscribers.size === 0) return;
  bridgeStateNotificationPending = true;
  queueMicrotask(() => {
    bridgeStateNotificationPending = false;
    for (const subscriber of bridgeStateSubscribers) subscriber();
  });
}

export interface RecordedEnvironmentActionResult {
  action: EnvironmentCommandWork;
  feedback: EnvironmentFeedback;
  username: string;
  commandSource?: string;
  /** Permission for an adapter's pre-wire acceptance handshake, not a historical receipt. */
  admitted?: boolean;
}

export function recordEnvironmentActionResult(feedback: EnvironmentFeedback): RecordedEnvironmentActionResult | undefined {
  if (!feedback.actionId) return undefined;

  const manager = getQueueManager();
  const task = manager.findTask(candidate => candidate.type === 'environment_command'
    && (candidate.input.id === feedback.actionId || (!candidate.input.id && candidate.id === feedback.actionId)));
  if (!task || task.type !== 'environment_command') return undefined;
  if (feedback.type === 'accepted' && !['leased', 'waiting'].includes(task.state)) return undefined;
  let admitted = feedback.type === 'accepted' && manager.hasCurrentBodyLease(task.id)
    && !task.cancellationRequestedAt && (!task.deadline || Date.parse(task.deadline) > Date.now());
  let deliveryOnly = false;
  let alreadySettledBeforeCancel = false;
  if (task.durable) {
    const store = openExecutionStore(task.username);
    try {
      const effect = store.dispatch(task.durable.effectId);
      if (effect.executionId !== task.durable.executionId || effect.actionId !== feedback.actionId || effect.workItemId !== task.id) {
        throw new Error('Robot report does not match its admitted action');
      }
      if (feedback.type === 'accepted') {
        const accepted = store.recordActionAcceptance(effect.effectId, task);
        const execution = store.get(effect.executionId);
        admitted = admitted && execution.cancelledAt === null && ['running', 'waiting'].includes(execution.status)
          && ['accepted', 'outcome_unknown'].includes(accepted.status);
        if (admitted) store.deliverEvent(effect.executionId, {
          eventId: `accepted:${feedback.id}`, kind: 'action_accepted', actionId: feedback.actionId,
          workItemId: task.id, payload: { feedback },
        });
      } else if (feedback.type !== 'status') {
        const previous = store.findEvent(effect.executionId, feedback.id);
        const delivery = isRecord(feedback.data?.delivery) ? feedback.data.delivery : undefined;
        const transport = feedback.data?.producer === 'environment-bridge' && delivery !== undefined;
        deliveryOnly = previous?.kind === 'delivery_result' || !previous && effect.status === 'completed'
          && feedback.type === 'outcome_unknown'
          && (transport && delivery?.outcome === 'unknown' || feedback.data?.executionEnded === true || Boolean(task.input.movementUpdate));
        const priorResult = effect.status === 'completed' && !previous && !transport
          && ['completed', 'failed', 'rejected', 'cancelled', 'expired'].includes(feedback.type)
          ? store.events(effect.executionId).filter(event => event.actionId === feedback.actionId && event.kind === 'physical_result').at(-1)
          : undefined;
        const priorFeedback = priorResult && isRecord(priorResult.payload)
          ? priorResult.payload.feedback as EnvironmentFeedback | undefined
          : undefined;
        const reconcilesEventId = priorFeedback
          && ((task.input.type === 'faceExpression' || task.input.type === 'speak') && priorFeedback.type === 'outcome_unknown'
            || priorFeedback.data?.producer === 'owner_confirmation'
            || priorFeedback.type === 'outcome_unknown' && priorFeedback.data?.executionEnded === true)
          ? priorResult!.eventId : undefined;
        alreadySettledBeforeCancel = Boolean(
          effect.status === 'completed'
          && !previous
          && !deliveryOnly
          && !reconcilesEventId
          && feedback.type === 'cancelled'
          && priorFeedback
          && priorFeedback.type !== 'outcome_unknown'
          && (
            priorFeedback.type === 'completed'
            || priorFeedback.type === 'cancelled'
            || Boolean(task.cancellationRequestedAt)
            || store.get(effect.executionId).cancelledAt !== null
          ),
        );
        if (!alreadySettledBeforeCancel) {
          store.deliverActionResult(effect.executionId, feedback.actionId, {
            eventId: feedback.id, kind: previous?.kind ?? (deliveryOnly ? 'delivery_result' : 'physical_result'),
            actionId: feedback.actionId, workItemId: task.id,
            ...(previous?.parentEventId || reconcilesEventId ? { parentEventId: previous?.parentEventId ?? reconcilesEventId } : {}),
            payload: { feedback, action: task.input },
          }, feedback.type === 'outcome_unknown', ['rejected', 'expired', 'cancelled'].includes(feedback.type),
          task.startedAt || task.bodyLease ? task : undefined, { deliveryOnly, reconcilesEventId, executionEnded: environmentActionHasEnded(feedback) });
        }
      }
    } finally { store.close(); }
  }
  if (!deliveryOnly && !alreadySettledBeforeCancel && (task.state === 'leased' || task.state === 'waiting')) {
    if (feedback.type === 'completed') {
      manager.complete(task.id, true, { deliveryStatus: feedback.type, feedback,
        actionTiming: { coreFeedbackReceivedAt: new Date().toISOString() } });
    } else if (feedback.type === 'cancelled') {
      manager.cancel(task.id, feedback.message);
      manager.acknowledgeCancellation(task.id, { deliveryStatus: feedback.type, feedback });
    } else if (feedback.type === 'expired') {
      manager.complete(task.id, false, { code: 'adapter_expired', message: feedback.message, retryable: false });
    } else if (feedback.type === 'outcome_unknown') {
      if (task.input.type === 'faceExpression' || task.input.type === 'speak' || environmentActionHasEnded(feedback)) {
        manager.complete(task.id, false, { code: 'outcome_unknown', message: feedback.message, retryable: false });
      } else manager.wait(task.id, `outcome_unknown: ${feedback.message}`);
    } else if (feedback.type === 'failed' || feedback.type === 'rejected') {
      manager.complete(task.id, false, { code: `adapter_${feedback.type}`, message: feedback.message, retryable: false });
    }
  } else if (!alreadySettledBeforeCancel && task.state === 'queued') {
    if (feedback.type === 'cancelled') manager.cancel(task.id, feedback.message);
    if (feedback.type === 'expired') manager.expire(task.id);
  }
  if (!deliveryOnly && task.input.type === 'move' && !task.input.movementUpdate && environmentActionHasEnded(feedback)) {
    for (const update of manager.getAllTasks()) {
      if (update.type !== 'environment_command'
        || update.input.movementUpdate?.actionId !== feedback.actionId
        || update.input.sessionId !== task.input.sessionId
        || update.username !== task.username
        || update.durable?.executionId !== task.durable?.executionId) continue;
      if (update.state === 'queued') {
        manager.cancel(update.id, 'Parent motion ended before steering update was sent');
      } else if (update.state === 'leased' || update.state === 'waiting') {
        // The parent ending makes further steering impossible without establishing whether this update was applied.
        recordEnvironmentActionResult({
          id: `movement-update-parent-ended:${update.id}`,
          actionId: String(update.input.id || update.id),
          timestamp: feedback.timestamp,
          type: 'outcome_unknown',
          message: 'Parent motion ended before steering update acknowledgement was confirmed',
          data: { executionEnded: true, parentActionId: feedback.actionId, parentResultId: feedback.id },
        });
      }
    }
  }
  const current = manager.getTask(task.id) || task;
  const recorded = {
    action: commandView(current),
    feedback,
    username: current.username,
    commandSource: current.source,
    ...(feedback.type === 'accepted' ? { admitted } : {}),
  };
  return recorded;
}

getQueueManager().addEventListener(event => {
  if (!event.taskId) return;
  const manager = getQueueManager();
  const task = manager.getTask(event.taskId);
  if (task?.type !== 'environment_command' && task?.handler !== 'environment.visual-read') return;
  if (task.type === 'environment_command' && task.input.movementUpdate
    && task.cancellationRequestedAt && ['leased', 'waiting'].includes(task.state)) {
    manager.acknowledgeCancellation(task.id, {
      deliveryStatus: 'cancelled',
      feedback: {
        id: `movement-update-cancelled:${task.id}`,
        actionId: String(task.input.id || task.id),
        timestamp: new Date().toISOString(),
        type: 'cancelled',
        message: task.cancellationReason || 'Movement update cancelled',
        data: { producer: 'environment-bridge', movementUpdate: true },
      },
    });
    return;
  }
  if (task.handler === 'environment.visual-read' && task.input.vision?.operation !== 'depthDemand'
    && event.type === 'task_enqueued') {
    reconcileEnvironmentVisualRead(task, manager);
    if (task.state !== 'queued') return;
  }
  if (task.handler === 'environment.visual-read' && event.type === 'task_enqueued'
    && task.input.vision?.operation === 'depthDemand'
    && (!peekEnvironmentBridgeState().enabled || !getEnvironmentActionSubscriberCount(String(task.input.sessionId)))) {
    if (manager.claim(task.id, `environment-adapter:${task.input.sessionId}`)) {
      manager.complete(task.id, false, { code: 'bridge_disconnected',
        message: 'Camera read requires the selected Environment Bridge connection', retryable: false });
    } else manager.cancel(task.id, 'Camera read requires the selected Environment Bridge connection');
    return;
  }
  notifyEnvironmentActionSubscribers(String(task.input.sessionId || ''));
  notifyEnvironmentBridgeStateSubscribers();
});
