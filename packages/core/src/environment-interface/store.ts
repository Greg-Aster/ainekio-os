import fs from 'node:fs';
import path from 'node:path';
import { getProfilePaths, systemPaths } from '../paths.js';
import { resolveModelForCognitiveMode, type ModelProvider } from '../model-resolver.js';
import { getQueueManager, type UnifiedQueueManager } from '../queue/unified-queue-manager.js';
import type { QueuedTask, ResourceLaneId, TaskInput } from '../queue/types.js';
import { randomUUID } from 'node:crypto';
import { resolvePath } from '../storage-client.js';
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
  EnvironmentObservation,
  EnvironmentSessionState,
  EnvironmentTextEvent,
  EnvironmentVisualFrame,
} from './types.js';
import { environmentActionHasEnded } from './types.js';
import { validEnvironmentJpegDataUrl } from './visual-correlation.js';
import {
  attachEnvironmentObservationTiming,
  environmentActionStageDurations,
  mergeEnvironmentActionTiming,
  immutableEnvironmentVisualFrame,
  withoutEnvironmentDeliveryTiming,
} from './timing.js';
import { currentEnvironmentPerception, normalizeEnvironmentPerception, projectCurrentEnvironmentPerception, retainedEnvironmentPerception } from './perception.js';
import {
  clearEnvironmentBridgeDiagnosticMedia,
  evictEnvironmentBridgeDiagnosticSession,
  getEnvironmentBridgeDiagnosticsSnapshot,
} from './diagnostics.js';
const STATE_FILE = path.join(systemPaths.run, 'environment-bridge-state.json');
const STALE_AFTER_MS = 45_000;
const FUTURE_CLOCK_SKEW_MS = 5_000;
const MAX_FEEDBACK = 200;
const MAX_PROCESSED_TEXT_EVENTS = 1_000;
const MAX_QUEUED_TEXT_STREAM_ITEMS = 64;
const MAX_DELIVERED_TEXT_STREAM_IDS = 128;
const DEFAULT_MAX_ACTION_DURATION_MS = 1_500;
const ACTION_TYPES = new Set<EnvironmentActionType>([
  'move', 'look', 'jump', 'interact', 'stop', 'captureImage', 'requestMotion', 'faceExpression', 'speak', 'sendText',
]);
const REMOTE_LLM_PROVIDERS = new Set<ModelProvider>([
  'big-brother',
  'openai',
  'openrouter',
  'claude',
  'gemini',
  'runpod_serverless',
  'huggingface',
  'remote-server',
]);

function environmentObservationResource(username?: string): ResourceLaneId {
  if (!username || !/^[a-zA-Z0-9_-]+$/.test(username) || username.length > 50) {
    return 'local-llm';
  }
  try {
    const modelsPath = path.join(getProfilePaths(username).etc, 'models.json');
    if (!fs.existsSync(modelsPath)) return 'local-llm';
    const resolved = resolveModelForCognitiveMode('environment', 'orchestrator', username);
    return REMOTE_LLM_PROVIDERS.has(resolved.provider) ? 'remote-llm' : 'local-llm';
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
  const robot = robotId && isRecord(robots?.[robotId]) ? robots[robotId] : null;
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
  return {
    enabled: typeof value?.enabled === 'boolean' ? value.enabled : fallback.enabled,
    updatedAt: typeof value?.updatedAt === 'string' ? value.updatedAt : fallback.updatedAt,
    sessions: value?.sessions && typeof value.sessions === 'object' ? value.sessions : {},
    feedback: Array.isArray(value?.feedback) ? boundedFeedback(value.feedback) : [],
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
  const selectedRobot = typeof body?.robotId === 'string' ? robots?.[body.robotId] : null;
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
  const selectedRobot = robotId ? robots?.[robotId] : null;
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

export function commandView(task: QueuedTask): EnvironmentCommandWork {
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
  const depthCenters = [finiteNumber(depthSpatial?.centerMetres), finiteNumber(depth?.centerMetres)]
    .filter((v): v is number => v !== undefined);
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
  for (const key of Object.keys(source)) copy[key] = cloneBridgeJson(source[key]);
  return copy as T;
}

function bridgeDiskSignature(): string {
  const stat = fs.statSync(STATE_FILE, { bigint: true, throwIfNoEntry: false });
  return stat ? `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}` : 'missing';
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
    const loaded = normalizeState(JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')));
    cachedBridgeState = { diskSignature: bridgeDiskSignature(), state: loaded };
    return loaded;
  } catch {
    return defaultState();
  }
}

function updateEnvironmentSensorObservation(sessionId: string, latestObservation: EnvironmentObservation): void {
  const current = peekEnvironmentBridgeState();
  const session = current.sessions[sessionId];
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
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  const previousSessionIds = cachedBridgeState ? Object.keys(cachedBridgeState.state.sessions) : [];
  const next = normalizeState({ ...state, updatedAt: nowIso() });
  const temporary = `${STATE_FILE}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(next)}\n`);
    fs.renameSync(temporary, STATE_FILE);
  } catch (error) {
    try { fs.unlinkSync(temporary); } catch {}
    throw error;
  }
  const stored = cloneBridgeJson(next);
  cachedBridgeState = { diskSignature: bridgeDiskSignature(), state: stored };
  for (const sessionId of previousSessionIds) {
    if (!stored.sessions[sessionId]) {
      evictEnvironmentBridgeDiagnosticSession(sessionId);
    }
  }
  for (const [sessionId, sess] of Object.entries(stored.sessions)) {
    if (sessionStatus(sess) !== 'connected') {
      clearEnvironmentBridgeDiagnosticMedia(sessionId);
    }
  }
  for (const sessionId of Array.from(lastLocomotionWakeBySession.keys())) {
    const sess = stored.sessions[sessionId];
    if (!sess || sessionStatus(sess) !== 'connected') {
      lastLocomotionWakeBySession.delete(sessionId);
    }
  }
  notifyEnvironmentBridgeStateSubscribers();
  return cloneBridgeJson(stored);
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
  const state = readEnvironmentBridgeState();
  state.enabled = enabled;
  const next = writeEnvironmentBridgeState(state);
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
  const contextualObservation = environmentBridgeObservation(observation);
  const state = readEnvironmentBridgeState();
  const existing = state.sessions[contextualObservation.sessionId];
  const poseAwareObservation = carryEnvironmentState(
    contextualObservation,
    existing?.latestObservation,
  );
  const now = nowIso();
  const sameVisualSource = existing?.environmentId === poseAwareObservation.environmentId
    && existing.adapter === poseAwareObservation.adapter
    && environmentBodyEpoch(existing.latestObservation) === environmentBodyEpoch(poseAwareObservation)
    && (existing.latestObservation?.state?.body as Record<string, unknown> | undefined)?.robotId
      === (poseAwareObservation.state?.body as Record<string, unknown> | undefined)?.robotId;
  const latestVisual = [
    ...(sameVisualSource && existing.latestVisual ? [existing.latestVisual] : []),
    ...(poseAwareObservation.visual ? [poseAwareObservation.visual] : []),
    ...(poseAwareObservation.visuals ?? []),
  ].filter(frame => validEnvironmentJpegDataUrl(frame.dataUrl))
    .sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? ''))[0];
  const session: EnvironmentSessionState = {
    sessionId: poseAwareObservation.sessionId,
    environmentId: poseAwareObservation.environmentId,
    adapter: poseAwareObservation.adapter,
    status: 'connected',
    firstSeenAt: existing?.firstSeenAt ?? poseAwareObservation.timestamp ?? now,
    lastSeenAt: poseAwareObservation.timestamp ?? now,
    latestObservation: poseAwareObservation,
    latestBodyEvent: retainedBodyEvent(poseAwareObservation, existing?.latestBodyEvent),
    latestVisual,
    processedTextEventIds: existing?.processedTextEventIds ?? [],
    depthDemands: existing?.depthDemands,
  };
  session.connectionRevision = connectionRevision(existing, session);
  const replacedSessions = Object.values(state.sessions)
    .filter(other => other.sessionId !== session.sessionId
      && other.environmentId === session.environmentId
      && other.adapter === session.adapter)
    .map(other => other.sessionId);
  state.sessions[poseAwareObservation.sessionId] = session;
  if (poseAwareObservation.feedback?.length) {
    state.feedback = boundedFeedback([...state.feedback, ...poseAwareObservation.feedback]);
  }
  const written = writeEnvironmentBridgeState(state);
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
  const robot = observedRobotId && isRecord(robots[observedRobotId]) ? robots[observedRobotId] : {};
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
      ...(observedRobotId ? { gateway: { ...gateway, robots: { ...robots, [observedRobotId]: {
        ...robot, status: { ...(isRecord(robot.status) ? robot.status : {}), ...robotStatus },
      } } } } : {}),
    },
  };
}

export function recordEnvironmentRobotStatus(
  sessionId: string,
  robotStatus: Record<string, unknown>,
): EnvironmentBridgeSummary {
  const state = readEnvironmentBridgeState();
  const session = state.sessions[sessionId];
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
  const executions = openExecutionStore(username);
  try {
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
  } finally {
    executions.close();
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
  if (!isRecord(value)) throw new Error('Locomotion measurement must be an object');
  const state = peekEnvironmentBridgeState();
  const session = state.sessions[sessionId];
  const observation = session?.latestObservation;
  if (!session || sessionStatus(session) !== 'connected' || !observation) return false;
  const body = isRecord(observation.state?.body) ? observation.state.body : {};
  const sources = Object.values(value);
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
  const perception = normalizeEnvironmentPerception(value);
  const state = peekEnvironmentBridgeState();
  const session = state.sessions[sessionId];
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
  const session = state.sessions[sessionId];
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
  const state = readEnvironmentBridgeState();
  const session = state.sessions[sessionId];
  if (!session) return summarizeEnvironmentBridgeState(state);
  const next = { ...session, lastSeenAt: nowIso(), status: 'connected' as const };
  next.connectionRevision = connectionRevision(session, next);
  state.sessions[sessionId] = next;
  return summarizeEnvironmentBridgeState(writeEnvironmentBridgeState(state));
}

export function claimEnvironmentTextEvents(observation: EnvironmentObservation): EnvironmentTextEvent[] {
  const state = readEnvironmentBridgeState();
  const session = state.sessions[observation.sessionId];
  if (!session) return [];
  const processed = new Set(session.processedTextEventIds ?? []);
  const claimed = (observation.text ?? []).filter(event => {
    if (!event.id || !event.text.trim() || processed.has(event.id)) return false;
    processed.add(event.id);
    return true;
  });
  if (claimed.length === 0) return [];
  session.processedTextEventIds = [...processed].slice(-MAX_PROCESSED_TEXT_EVENTS);
  writeEnvironmentBridgeState(state);
  return claimed;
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
    const observation = state.sessions[sessionId]?.latestObservation;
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
  const visual = peekEnvironmentBridgeState().sessions[sessionId]?.latestVisual;
  return visual ? cloneBridgeJson(visual) : undefined;
}

export function getEnvironmentFeedback(options: { actionId?: string; limit?: number } = {}): EnvironmentFeedback[] {
  const state = peekEnvironmentBridgeState();
  const limit = Number.isFinite(options.limit) ? Math.max(1, Math.floor(options.limit!)) : 20;
  return cloneBridgeJson(
    (options.actionId ? state.feedback.filter(item => item.actionId === options.actionId) : state.feedback)
      .slice(-limit),
  );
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
  const state = readEnvironmentBridgeState();
  if (!state.enabled) {
    return { queued: false, reason: 'bridge_disabled', targetSessionId: '' };
  }
  const now = Date.now();
  const requestedSession = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
  const connectedSessions = Object.values(state.sessions)
    .filter(session => sessionStatus(session, now) === 'connected')
    .sort((a, b) => sessionLastSeenMs(b) - sessionLastSeenMs(a));
  const targetSession = requestedSession
    ? connectedSessions.find(session => session.sessionId === requestedSession)
    : connectedSessions[0];
  if (!targetSession) {
    return { queued: false, reason: 'no_session', targetSessionId: requestedSession };
  }
  const targetSessionId = targetSession.sessionId;
  const sessionRecord = state.sessions[targetSessionId]!;
  const id = typeof input.id === 'string' && input.id.trim() ? input.id.trim() : `bridge-text-${randomUUID()}`;
  const deliveredIds = new Set(sessionRecord.deliveredTextStreamIds ?? []);
  const pending = [...(sessionRecord.pendingTextStream ?? [])];
  if (deliveredIds.has(id) || pending.some(existing => existing.id === id)) {
    return {
      queued: true,
      item: pending.find(existing => existing.id === id),
      targetSessionId,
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
  notifyEnvironmentActionSubscribers(targetSessionId);
  try {
    eventBus.emit('graph', 'environment.text_stream', { sessionId: targetSessionId, messageId: item.id });
  } catch {}
  return { queued: true, item, targetSessionId };
}

export function drainEnvironmentBridgeText(sessionId: string, limit = 32): EnvironmentBridgeTextStreamItem[] {
  if (!sessionId) return [];
  const state = peekEnvironmentBridgeState();
  if (!state.enabled) return [];
  const cachedSession = state.sessions[sessionId];
  if (!cachedSession?.pendingTextStream?.length) return [];
  const writable = readEnvironmentBridgeState();
  const session = writable.sessions[sessionId];
  if (!session?.pendingTextStream?.length) return [];
  const batchCount = Math.max(1, Math.floor(limit));
  const drained = session.pendingTextStream.slice(0, batchCount);
  session.pendingTextStream = session.pendingTextStream.slice(batchCount);
  const delivered = [...(session.deliveredTextStreamIds ?? []), ...drained.map(item => item.id)];
  session.deliveredTextStreamIds = delivered.slice(-MAX_DELIVERED_TEXT_STREAM_IDS);
  writeEnvironmentBridgeState(writable);
  return drained;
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
    units: typeof action.units === 'number' ? Math.max(0, Math.floor(action.units)) : undefined,
    amount: typeof action.amount === 'number' ? Math.max(0, Math.min(1, action.amount)) : undefined,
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
    .filter(session => session.status === 'connected')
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
    && task.input.sessionId === sessionId && task.cancellationRequestedAt && ['leased', 'waiting'].includes(task.state))
    .map(task => ({ cancellationId: `${task.id}:cancel:${task.cancellationRequestedAt}`,
      actionId: task.input.id, bodyLease: task.bodyLease, executionId: task.durable?.executionId,
      reason: task.cancellationReason }));
}

export function dispatchEnvironmentActions(sessionId: string, limit = 10, owner = `environment-adapter:${sessionId}`): EnvironmentCommandWork[] {
  const state = peekEnvironmentBridgeState();
  if (!state.enabled || !state.sessions[sessionId]) return [];
  const manager = getQueueManager();
  const claimed: EnvironmentCommandWork[] = [];
  while (claimed.length < Math.max(1, limit)) {
    const next = manager.getNextExecutable(task =>
      task.type === 'environment_command'
      && task.handler === 'environment.command'
      && task.input.sessionId === sessionId);
    if (!next) break;
    if (next.durable) {
      const store = openExecutionStore(next.username);
      try {
        reconcileTerminatedExecutionWork(store, next.durable.executionId, manager);
        if (manager.getTask(next.id)?.state === 'cancelled') continue;
        const effect = store.assertDispatchable(next.durable.effectId);
        if (!effect.workItemId) {
          if (manager.enqueue(executionWorkInput(store, effect)).id !== next.id) throw new Error('Conflicting body work receipt');
          store.acknowledgeAdmission(effect.effectId, next.id);
        } else if (effect.workItemId !== next.id) throw new Error('Body work does not match its admission receipt');
      }
      catch (error) {
        // A different worker can terminate the execution after the first read.
        // Advance only when the admission owner proves this work never started.
        const cancelled = reconcileTerminatedExecutionWork(store, next.durable.executionId, manager);
        if (cancelled.some(receipt => receipt.id === next.id)) continue;
        throw error;
      } finally { store.close(); }
    }
    const task = manager.claim(next.id, owner);
    if (!task) break;
    manager.assertBodyLease(task.id);
    claimed.push(commandView(task));
  }
  return claimed;
}

export function getActiveEnvironmentDepthConsumer(sessionId: string, executionId: string): string | undefined {
  if (!sessionId || !executionId) return undefined;
  const state = peekEnvironmentBridgeState();
  const demands = state.sessions[sessionId]?.depthDemands;
  if (!demands) return undefined;
  const manager = getQueueManager();
  for (const [consumerId, demand] of Object.entries(demands)) {
    if (demand.executionId !== executionId) continue;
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
      if (executionId && demand.executionId !== executionId) continue;
      const store = openExecutionStore(demand.username);
      let ended: boolean;
      try {
        const execution = store.find(demand.executionId);
        // Executions in 'running', 'waiting', or 'idle' (awaiting continuation input) retain warm depthDemand.
        ended = !execution || ['completed', 'failed', 'cancelled'].includes(execution.status);
      } finally { store.close(); }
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
  const manager = getQueueManager();
  reconcileEnvironmentDepthDemands();
  const state = readEnvironmentBridgeState();
  const session = state.sessions[sessionId];
  for (const [consumerId, demand] of Object.entries(session?.depthDemands ?? {})) {
    if (demand.readOwner === owner) continue;
    const pending = manager.getTask(demand.requestId);
    if (pending && ['queued', 'leased', 'waiting'].includes(pending.state)) continue;
    const store = openExecutionStore(demand.username);
    let active: boolean;
    try { active = ['running', 'waiting', 'idle'].includes(store.find(demand.executionId)?.status ?? ''); }
    finally { store.close(); }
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
    const task = manager.claim(next.id, owner);
    if (!task) break;
    if (session && task.input.vision?.operation === 'depthDemand' && task.input.vision.enabled === true) {
      const executionId = task.durable?.executionId ?? task.input.depthExecutionId;
      if (typeof executionId !== 'string' || !task.username) throw new Error('Depth demand requires an execution owner');
      (session.depthDemands ??= {})[task.input.vision.consumerId] = { executionId, username: task.username, readOwner: owner, requestId: task.id };
      writeEnvironmentBridgeState(state);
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
  if (task.input.vision?.operation === 'depthDemand') {
    const state = readEnvironmentBridgeState();
    const session = state.sessions[String(result.sessionId)];
    if (session && result.error === undefined && task.input.vision.enabled === false) {
      delete session.depthDemands?.[task.input.vision.consumerId];
      writeEnvironmentBridgeState(state);
    }
    const vision = isRecord(result.vision) ? result.vision : undefined;
    if (session?.latestObservation && task.input.vision.enabled === true && isRecord(vision?.locomotionMeasurement)) {
      session.latestObservation = { ...session.latestObservation,
        state: { ...session.latestObservation.state, locomotionMeasurement: vision.locomotionMeasurement } };
      writeEnvironmentBridgeState(state);
    }
  }
  if (result.error === undefined && isRecord(result.vision) && isRecord(result.vision.perception)) {
    try {
      const normalized = normalizeEnvironmentPerception(result.vision.perception);
      const state = peekEnvironmentBridgeState();
      const sessionId = String(result.sessionId);
      const session = state.sessions[sessionId];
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

export function releaseEnvironmentStreamWork(sessionId: string, owner?: string): void {
  const manager = getQueueManager();
  for (const task of manager.getAllTasks()) {
    if (task.type === 'environment_command' && task.input.type === 'speak' && task.input.sessionId === sessionId
      && task.state === 'leased' && (!owner || task.leaseOwner === owner)) {
      manager.requeue(task, { code: 'outcome_unknown', message: 'Speech delivery connection ended', retryable: false });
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
  /** Permission for an adapter's pre-wire acceptance handshake, not a historical receipt. */
  admitted?: boolean;
}

function isLegacyBridgeDeliveryFailure(feedback: EnvironmentFeedback | undefined): boolean {
  // Pre-provenance Bridge releases generated this receipt namespace. Remove
  // this compatibility recognition once those failures are reconciled/retired.
  return feedback?.type === 'failed' && /^delivery-feedback-\d+-[a-z0-9]{1,6}$/.test(feedback.id)
    && feedback.data?.producer === undefined && feedback.data?.delivery === undefined;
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
          && (transport && delivery?.outcome === 'unknown' || feedback.data?.executionEnded === true);
        const priorResult = effect.status === 'completed' && !previous && !transport
          && !isLegacyBridgeDeliveryFailure(feedback) && ['completed', 'failed', 'rejected', 'cancelled', 'expired'].includes(feedback.type)
          ? store.events(effect.executionId).filter(event => event.actionId === feedback.actionId && event.kind === 'physical_result').at(-1)
          : undefined;
        const reconcilesEventId = priorResult && isRecord(priorResult.payload)
          && (isLegacyBridgeDeliveryFailure(priorResult.payload.feedback as EnvironmentFeedback | undefined)
            || task.input.type === 'faceExpression'
              && (priorResult.payload.feedback as EnvironmentFeedback | undefined)?.type === 'outcome_unknown'
            || (priorResult.payload.feedback as EnvironmentFeedback | undefined)?.data?.producer === 'owner_confirmation'
            || (priorResult.payload.feedback as EnvironmentFeedback | undefined)?.type === 'outcome_unknown'
              && (priorResult.payload.feedback as EnvironmentFeedback | undefined)?.data?.executionEnded === true)
          ? priorResult.eventId : undefined;
        store.deliverActionResult(effect.executionId, feedback.actionId, {
          eventId: feedback.id, kind: previous?.kind ?? (deliveryOnly ? 'delivery_result' : 'physical_result'),
          actionId: feedback.actionId, workItemId: task.id,
          ...(previous?.parentEventId || reconcilesEventId ? { parentEventId: previous?.parentEventId ?? reconcilesEventId } : {}),
          payload: { feedback, action: task.input },
        }, feedback.type === 'outcome_unknown', ['rejected', 'expired', 'cancelled'].includes(feedback.type),
        task.startedAt || task.bodyLease ? task : undefined, { deliveryOnly, reconcilesEventId, executionEnded: environmentActionHasEnded(feedback) });
      }
    } finally { store.close(); }
  }
  if (!deliveryOnly && (task.state === 'leased' || task.state === 'waiting')) {
    if (feedback.type === 'completed') {
      manager.complete(task.id, true, { deliveryStatus: feedback.type, feedback,
        actionTiming: { coreFeedbackReceivedAt: new Date().toISOString() } });
    } else if (feedback.type === 'cancelled') {
      manager.cancel(task.id, feedback.message);
      manager.acknowledgeCancellation(task.id, { deliveryStatus: feedback.type, feedback });
    } else if (feedback.type === 'expired') {
      manager.complete(task.id, false, { code: 'adapter_expired', message: feedback.message, retryable: false });
    } else if (feedback.type === 'outcome_unknown') {
      if (task.input.type === 'faceExpression' || environmentActionHasEnded(feedback)) {
        manager.complete(task.id, false, { code: 'outcome_unknown', message: feedback.message, retryable: false });
      } else manager.wait(task.id, `outcome_unknown: ${feedback.message}`);
    } else if (feedback.type === 'failed' || feedback.type === 'rejected') {
      manager.complete(task.id, false, { code: `adapter_${feedback.type}`, message: feedback.message, retryable: false });
    }
  } else if (task.state === 'queued') {
    if (feedback.type === 'cancelled') manager.cancel(task.id, feedback.message);
    if (feedback.type === 'expired') manager.expire(task.id);
  }
  const current = manager.getTask(task.id) || task;
  const recorded = {
    action: commandView(current),
    feedback,
    username: current.username,
    ...(feedback.type === 'accepted' ? { admitted } : {}),
  };
  return recorded;
}

getQueueManager().addEventListener(event => {
  if (!event.taskId) return;
  const task = getQueueManager().getTask(event.taskId);
  if (task?.type !== 'environment_command' && task?.handler !== 'environment.visual-read') return;
  if (task.handler === 'environment.visual-read' && task.input.vision?.operation !== 'depthDemand'
    && event.type === 'task_enqueued') {
    reconcileEnvironmentVisualRead(task, getQueueManager());
    if (task.state !== 'queued') return;
  }
  if (task.handler === 'environment.visual-read' && event.type === 'task_enqueued'
    && task.input.vision?.operation === 'depthDemand'
    && (!peekEnvironmentBridgeState().enabled || !getEnvironmentActionSubscriberCount(String(task.input.sessionId)))) {
    const manager = getQueueManager();
    if (manager.claim(task.id, `environment-adapter:${task.input.sessionId}`)) {
      manager.complete(task.id, false, { code: 'bridge_disconnected',
        message: 'Camera read requires the selected Environment Bridge connection', retryable: false });
    } else manager.cancel(task.id, 'Camera read requires the selected Environment Bridge connection');
    return;
  }
  notifyEnvironmentActionSubscribers(String(task.input.sessionId || ''));
  notifyEnvironmentBridgeStateSubscribers();
});
