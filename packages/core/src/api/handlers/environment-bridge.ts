import fs from 'node:fs';
import { createHash, timingSafeEqual, randomUUID } from 'node:crypto';
import {
  streamResponse,
  type UnifiedRequest,
  type UnifiedResponse,
} from '../types.js';
import { isLoopbackHost, parseOriginHost } from '../request-boundary.js';
import {
  NO_STORE_HEADERS,
  getProfileLockReason,
  hasPrototypePollutionKeys,
  isLockedStorageError,
  isPlainObject,
  requireOwnerAgencyAccess,
  safeStreamErrorMessage,
  sanitizeClientErrorMessage,
} from './agency-access.js';
import {
  dispatchEnvironmentActions,
  dispatchEnvironmentVisualReads,
  drainEnvironmentBridgeText,
  formatCoarticulationStreamPayload,
  recordEnvironmentVisualReadResult,
  releaseEnvironmentStreamWork,
  pendingEnvironmentCancellations,
  attachEnvironmentObservationTiming,
  getEnvironmentBridgeDiagnosticMedia,
  getLatestEnvironmentObservation,
  publishEnvironmentObservation,
  readEnvironmentBridgeState,
  recordEnvironmentObservation,
  recordEnvironmentBridgeDiagnosticObservation,
  recordEnvironmentRobotStatus,
  recordEnvironmentPerception,
  recordEnvironmentLocomotionMeasurement,
  recordEnvironmentBridgeTelemetry,
  recordEnvironmentBodyConnections,
  recordEnvironmentActionResult,
  sanitizeEnvironmentBridgeObservation,
  setEnvironmentBridgeEnabled,
  summarizeEnvironmentBridgeState,
  storeEnvironmentBridgeDiagnosticAudio,
  subscribeCoarticulationSignals,
  subscribeEnvironmentActions,
  touchEnvironmentSession,
  type EnvironmentBridgeDiagnosticEvent,
  type EnvironmentBridgeSummary,
  type EnvironmentFeedback,
  type EnvironmentObservation,
  resolveBodyEventGraph,
} from '../../environment-interface/index.js';
import { submitRobotBridgeRecord } from '../../buffer-admission.js';
import { isInnerMonologueSpeechAction } from '../../nodes/output/robot-buffer.node.js';
import { audit } from '../../audit.js';
import { getCurrentlyActiveUser } from '../../sessions.js';
import { isAutonomousExecution, isRobotAutonomyWorkItem } from '../../robot-operator.js';
import { openExecutionStore } from '../../durable-execution/storage.js';
import { relayExecutionOutbox } from '../../durable-execution/coordinator-outbox.js';
import { ExecutionConflictError } from '../../durable-execution/types.js';
import { beginTTSUserTurn, getTTSQueueState } from '../../tts/delivery-queue.js';
import {
  getLocalTTSPlaybackSnapshot,
  isRobotUtteranceEchoingLocalTTS,
  subscribeLocalTTSPlaybackState,
} from '../../tts/local-playback-state.js';
import { getQueueManager } from '../../queue/index.js';
import { getQueueSystem } from '../../queue/queue-system.js';
import { eventBus } from '../../infrastructure/event-bus/client.js';
import { storageClient } from '../../storage-client.js';

const STREAM_HEARTBEAT_MS = 15_000;
const BRIDGE_TOKEN_ENV = 'MH_ENVIRONMENT_BRIDGE_TOKEN';
const MAX_BRIDGE_ID_LENGTH = 512;
const MAX_EXECUTION_PARAM_LENGTH = 256;
const MAX_EXECUTION_FRAME_BYTES = 512 * 1024;
const MAX_EXECUTION_FRAME_BASE64_LENGTH = Math.ceil((MAX_EXECUTION_FRAME_BYTES * 4) / 3) + 4;
const MAX_OBSERVATION_VISUALS = 16;
const MAX_OBSERVATION_TEXT_EVENTS = 64;
const MAX_OBSERVATION_FEEDBACK_EVENTS = 64;
const MAX_BODY_CONNECTIONS = 64;
const MAX_TELEMETRY_EVENTS = 200;
const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;
const RASTER_DATA_URL_PATTERN = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/;
const LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const INTERNAL_ERROR_PATTERN = /\b(?:ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|EMFILE|ENOSPC|EROFS|ECONNREFUSED|SQLITE_[A-Z_]+)\b/;
const HOST_PATH_CHECK = /(?:[A-Za-z]:\\[^\s'"]+)|(?:\/(?:home|Users|tmp|var|etc|opt|srv|root|mnt|media|private|proc|sys|dev|usr|bin|lib|run)(?:\/[^\s'",;:)\]]*)*)/;
const OBSERVATION_VALIDATION_ERROR_PATTERN = /^(?:Locomotion measurement must be an object|Observation belongs to a different robot session|Robot result belongs to a different profile|Observation does not match the dispatched action)$/;
const VISUAL_RESULT_VALIDATION_ERROR_PATTERN = /^(?:Camera read result does not match a Coordinator request|Camera read returned invalid image evidence)$/;
const TELEMETRY_VALIDATION_ERROR_PATTERN = /^(?:Invalid bridge connection availability|Environment bridge telemetry requires a sessionId|Locomotion measurement must be an object|.+ must be an object|.+ requires bounded text|.+ is outside its integer range|recognition score and coordinates must be finite numbers from 0 to 1|unsupported identity estimate state|identity fields do not match its evidence state|invalid face evidence age|invalid face cosine similarity|unsupported perception contract|perception requires a receipt-based validity window of at most 30 seconds|perception lists exceed their limits|recognized object contains unsupported fields|object box requires normalized x, y, width and height|object box must have visible area within the frame|identity requires a localized person)$/;
const DIAGNOSTIC_AUDIO_VALIDATION_ERROR_PATTERN = /^(?:Diagnostic audio requires session and utterance identifiers|Diagnostic audio must be a bounded WAV file)$/;
const ACTION_RESULT_VALIDATION_ERROR_PATTERN = /^Robot report does not match its admitted action$/;
const FEEDBACK_TYPES = new Set<EnvironmentFeedback['type']>([
  'outcome_unknown',
  'accepted',
  'rejected',
  'completed',
  'cancelled',
  'expired',
  'failed',
  'status',
]);
const ROBOT_STATUS_KEYS = new Set([
  'robot_id', 'epoch', 'vbat', 'rssi', 'state', 'uptime', 'heap', 'sd',
  'camera_ready', 'cam_drops', 'spk_underruns', 'mic_drops', 'wake_enabled',
  'wake_model', 'wake_ready', 'imu', 'balance', 'servo_feedback', 'timestamp',
  'output_ready', 'output_armed', 'output_fault', 'power_monitor_ready', 'status_received_at',
]);

function bridgeSuccess(data: unknown, status = 200): UnifiedResponse {
  return {
    status,
    data,
    headers: { ...NO_STORE_HEADERS },
  };
}

function bridgeFailure(error: string, status = 500): UnifiedResponse {
  return {
    status,
    error,
    headers: { ...NO_STORE_HEADERS },
  };
}

function requestHeader(req: UnifiedRequest, name: string): string | undefined {
  const target = name.toLowerCase();
  return Object.entries(req.headers ?? {}).find(([key]) => key.toLowerCase() === target)?.[1];
}

function extractCookieSessionId(req: UnifiedRequest | undefined): string | undefined {
  const cookie = req ? requestHeader(req, 'cookie') : undefined;
  if (!cookie) return undefined;
  for (const part of cookie.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    if (part.slice(0, idx).trim() === 'mh_session') {
      return part.slice(idx + 1).trim();
    }
  }
  return undefined;
}

function requireOwnerBridgeAccess(req: UnifiedRequest | undefined): UnifiedResponse | null {
  if (!req) return requireOwnerAgencyAccess(req);
  const hasExplicitSession = req.sessionId !== undefined || req.user?.sessionId !== undefined;
  if (!hasExplicitSession) {
    const cookieSessionId = extractCookieSessionId(req);
    if (cookieSessionId !== undefined) {
      return requireOwnerAgencyAccess({ ...req, sessionId: cookieSessionId });
    }
  }
  return requireOwnerAgencyAccess(req);
}

function isLoopbackIp(raw: string): boolean {
  const normalized = raw.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (LOOPBACK_IPS.has(normalized)) return true;
  if (normalized.startsWith('127.')) {
    const octets = normalized.split('.');
    return octets.length === 4 && octets.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255);
  }
  return false;
}

function isLoopbackBridgeRequest(req: UnifiedRequest): boolean {
  const host = requestHeader(req, 'host');
  if (host && !isLoopbackHost(host)) return false;

  const origin = requestHeader(req, 'origin');
  if (origin && !isLoopbackHost(parseOriginHost(origin))) return false;

  if (
    requestHeader(req, 'cf-connecting-ip')
    || requestHeader(req, 'cf-ray')
    || requestHeader(req, 'true-client-ip')
    || requestHeader(req, 'forwarded')
  ) {
    return false;
  }

  const forwardedHost = requestHeader(req, 'x-forwarded-host');
  if (forwardedHost && forwardedHost.split(',').some(hop => !isLoopbackHost(hop))) return false;

  const forwardedFor = requestHeader(req, 'x-forwarded-for');
  if (forwardedFor && forwardedFor.split(',').some(hop => !isLoopbackIp(hop))) return false;

  const realIp = requestHeader(req, 'x-real-ip');
  if (realIp && !isLoopbackIp(realIp)) return false;

  const remoteAddress = req.metadata?.remoteAddress;
  if (typeof remoteAddress === 'string' && remoteAddress.trim() && !isLoopbackIp(remoteAddress)) {
    return false;
  }

  return true;
}

function bridgeAuthorizationFailure(req: UnifiedRequest): UnifiedResponse | null {
  if (!isLoopbackBridgeRequest(req)) {
    return bridgeFailure('Environment bridge service endpoint only accepts loopback requests', 403);
  }

  const expected = process.env[BRIDGE_TOKEN_ENV]?.trim();
  if (!expected) {
    return bridgeFailure(`Environment bridge is unavailable until ${BRIDGE_TOKEN_ENV} is configured`, 503);
  }

  const authorization = requestHeader(req, 'authorization');
  const supplied = authorization?.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  const suppliedDigest = createHash('sha256').update(supplied, 'utf8').digest();
  if (!timingSafeEqual(expectedDigest, suppliedDigest)) {
    return bridgeFailure('Valid environment bridge service token required', 401);
  }
  return null;
}

function isValidId(value: string, maxLength: number): boolean {
  return value.length > 0 && value.length <= maxLength && !CONTROL_CHAR_PATTERN.test(value);
}

function parseBridgeJsonBody(
  req: UnifiedRequest,
  options: { allowUndefined?: boolean; label?: string } = {},
): { ok: true; value: Record<string, unknown> } | { ok: false; response: UnifiedResponse } {
  const label = options.label ?? 'Request body';
  if (req.body === undefined && options.allowUndefined) {
    return { ok: true, value: {} };
  }
  if (!isPlainObject(req.body)) {
    return { ok: false, response: bridgeFailure(`${label} must be a plain JSON object`, 400) };
  }
  if (hasPrototypePollutionKeys(req.body)) {
    return { ok: false, response: bridgeFailure(`${label} contains forbidden property names`, 400) };
  }
  return { ok: true, value: req.body };
}

function isInternalError(error: Error): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  if (typeof code === 'string' && code.length > 0) return true;
  if (INTERNAL_ERROR_PATTERN.test(error.message)) return true;
  if (HOST_PATH_CHECK.test(error.message)) return true;
  return false;
}

function mapBridgeHandlerError(
  error: unknown,
  fallbackMessage: string,
  logPrefix: string,
  validationPattern?: RegExp,
): UnifiedResponse {
  if (isLockedStorageError(error)) {
    return bridgeFailure('Profile is locked. Please unlock with your encryption password.', 423);
  }
  if (error instanceof Error && !isInternalError(error) && validationPattern?.test(error.message)) {
    return bridgeFailure(sanitizeClientErrorMessage(error.message, fallbackMessage), 400);
  }
  console.error(`${logPrefix} Error:`, error);
  return bridgeFailure(fallbackMessage, 500);
}

function isObservation(value: Record<string, unknown>): boolean {
  return (
    typeof value.environmentId === 'string' && value.environmentId.trim().length > 0
    && typeof value.adapter === 'string' && value.adapter.trim().length > 0
    && typeof value.sessionId === 'string' && isValidId(value.sessionId.trim(), MAX_BRIDGE_ID_LENGTH)
    && typeof value.timestamp === 'string' && value.timestamp.trim().length > 0
    && isPlainObject(value.capabilities)
  );
}

function isBodyTriggerObservation(observation: EnvironmentObservation): boolean {
  const event = observation.state?.bodyEvent as Record<string, unknown> | undefined;
  return observation.metadata?.perceptionEvent === 'body_event'
    && event?.name === 'body_event' && typeof event.event_id === 'string' && event.event_id.trim().length > 0
    && !environmentObservationStartsUserTurn(observation);
}

interface BodyTriggerEventIdentity {
  eventId: string;
  robotId: string;
}

function extractBodyEventIdentityFromParts(
  bodyEvent: unknown,
  bodyState: unknown,
): BodyTriggerEventIdentity | null {
  if (!bodyEvent || typeof bodyEvent !== 'object') return null;
  const record = bodyEvent as Record<string, unknown>;
  if (record.name !== 'body_event' || typeof record.event_id !== 'string') return null;
  const eventId = record.event_id.trim();
  if (!eventId) return null;
  const eventRobotId = typeof record.robot_id === 'string' ? record.robot_id.trim() : '';
  const bodyRecord = bodyState && typeof bodyState === 'object' ? bodyState as Record<string, unknown> : null;
  const bodyRobotId = bodyRecord && typeof bodyRecord.robotId === 'string' ? bodyRecord.robotId.trim() : '';
  return { eventId, robotId: eventRobotId || bodyRobotId };
}

function bodyTriggerEventIdentity(observation: EnvironmentObservation): BodyTriggerEventIdentity | null {
  if (!isBodyTriggerObservation(observation)) return null;
  return extractBodyEventIdentityFromParts(observation.state?.bodyEvent, observation.state?.body);
}

function sameBodyTriggerIdentity(a: BodyTriggerEventIdentity, b: BodyTriggerEventIdentity): boolean {
  if (a.eventId !== b.eventId) return false;
  if (a.robotId && b.robotId && a.robotId !== b.robotId) return false;
  return true;
}

function matchesBodyTriggerScope(
  sessionId: string,
  identity: BodyTriggerEventIdentity,
  existingSessionId: unknown,
  existingIdentity: BodyTriggerEventIdentity,
): boolean {
  if (!sameBodyTriggerIdentity(identity, existingIdentity)) return false;
  if (identity.robotId && existingIdentity.robotId) return true;
  return existingSessionId === sessionId;
}

function findQueuedBodyEventWorkId(
  username: string,
  sessionId: string,
  identity: BodyTriggerEventIdentity,
): string | null {
  for (const task of getQueueManager().getAllTasks()) {
    if (task.username !== username || task.type !== 'environment_observation') continue;
    if (task.state === 'cancelled' || task.state === 'failed') continue;
    const input = task.input && typeof task.input === 'object' ? task.input as Record<string, unknown> : null;
    const existingObs = input?.observation && typeof input.observation === 'object'
      ? input.observation as EnvironmentObservation
      : null;
    if (!existingObs) continue;
    const existingIdentity = bodyTriggerEventIdentity(existingObs);
    if (existingIdentity && matchesBodyTriggerScope(sessionId, identity, existingObs.sessionId, existingIdentity)) {
      return task.id;
    }
  }
  return null;
}

function findAdmittedBodyEventExecutionId(
  username: string,
  sessionId: string,
  identity: BodyTriggerEventIdentity,
): string | null {
  const store = openExecutionStore(username);
  try {
    return store.withDocumentReadScope(() => {
      for (const record of store.iterate(username, true)) {
        const admittedSessionId = store.entryOrNull(record.executionId, ['context', 'sessionId'])
          ?? store.entryOrNull(record.executionId, ['context', 'environmentObservation', 'sessionId']);
        const metadata = store.entryOrNull(record.executionId, ['context', 'environmentObservation', 'metadata']);
        if (!metadata || typeof metadata !== 'object' || (metadata as Record<string, unknown>).perceptionEvent !== 'body_event') {
          continue;
        }
        const existingIdentity = extractBodyEventIdentityFromParts(
          store.entryOrNull(record.executionId, ['context', 'environmentObservation', 'state', 'bodyEvent']),
          store.entryOrNull(record.executionId, ['context', 'environmentObservation', 'state', 'body']),
        );
        if (existingIdentity && matchesBodyTriggerScope(sessionId, identity, admittedSessionId, existingIdentity)) {
          return record.executionId;
        }
      }
      return null;
    });
  } finally {
    store.close();
  }
}

function observationFeedbackNeedsCognition(
  observation: EnvironmentObservation,
  explicitActionId?: unknown,
): boolean {
  if (!observation.feedback?.length) return false;
  if (isPlainObject(observation.metadata?.robotObserver)) return true;
  const actionIds = new Set<string>();
  if (typeof explicitActionId === 'string' && explicitActionId.trim()) {
    actionIds.add(explicitActionId.trim());
  }
  for (const item of observation.feedback) {
    if (typeof item?.actionId === 'string' && item.actionId.trim()) {
      actionIds.add(item.actionId.trim());
    }
  }
  if (actionIds.size === 0) return true;
  const queueManager = getQueueManager();
  const unmatchedActionIds: string[] = [];
  for (const candidateActionId of actionIds) {
    const parentWork = queueManager.findTask(task => task.type === 'environment_command'
      && (task.input.id === candidateActionId || (!task.input.id && task.id === candidateActionId)));
    if (!parentWork) {
      unmatchedActionIds.push(candidateActionId);
      continue;
    }
    if (parentWork.durable) return true;
    const inputMetadata = isPlainObject(parentWork.input?.metadata)
      ? parentWork.input.metadata as Record<string, unknown>
      : null;
    if (inputMetadata && isPlainObject(inputMetadata.robotObserver)) return true;
  }
  if (unmatchedActionIds.length > 0) {
    console.warn(
      `[Environment Bridge] Ignoring unmatched external action receipt(s) on session ${observation.sessionId}: ${unmatchedActionIds.join(', ')}`,
    );
    audit({
      level: 'warn',
      category: 'action',
      event: 'unmatched_environment_action_receipt_ignored',
      actor: 'environment-bridge',
      details: { sessionId: observation.sessionId, actionIds: unmatchedActionIds },
    });
  }
  return false;
}

export function environmentObservationNeedsCognition(
  observation: EnvironmentObservation,
): boolean {
  const hasText = observation.text?.some(event => event.text.trim().length > 0) === true;
  const hasVisual = Boolean(observation.visual) || Boolean(observation.visuals?.length);
  const hasFeedback = Boolean(observation.feedback?.length);
  // A capture paired with a spoken turn can arrive after transcription has
  // already been admitted. Retain that image as context, not a second turn.
  const actionId = observation.metadata?.actionId ?? observation.visual?.metadata?.actionId;
  if (observation.metadata?.audioUtteranceId && !hasText && !hasFeedback && !actionId) return false;
  const feedbackNeedsCognition = observationFeedbackNeedsCognition(observation, actionId);
  const perceptionEvent = observation.metadata?.perceptionEvent;
  const bodyEvent = observation.state?.bodyEvent as { data?: { kind?: unknown } } | undefined;
  const feedbackHealth = perceptionEvent === 'body_event'
    && (bodyEvent?.data?.kind === 'servo_feedback_fault' || bodyEvent?.data?.kind === 'servo_feedback_restored');
  // Feedback health remains recorded state and body-owned recovery evidence.
  // A health change alone is not a separate conversational invocation.
  const hasPerceptionMetadata = Boolean(perceptionEvent) && !feedbackHealth;
  if (hasText || hasVisual || feedbackNeedsCognition || hasPerceptionMetadata) {
    return true;
  }
  return false;
}

export function environmentObservationStartsUserTurn(
  observation: EnvironmentObservation,
): boolean {
  return observation.text?.some(event => (
    event.text.trim().length > 0
    && event.source === 'player'
  )) === true;
}

function buildFeedback(value: Record<string, unknown>): EnvironmentFeedback | null {
  if (
    typeof value.type !== 'string' ||
    !FEEDBACK_TYPES.has(value.type as EnvironmentFeedback['type']) ||
    typeof value.message !== 'string'
  ) {
    return null;
  }
  if (value.data !== undefined && !isPlainObject(value.data)) {
    return null;
  }

  return {
    id: typeof value.id === 'string' ? value.id : `env-feedback-${randomUUID()}`,
    timestamp: typeof value.timestamp === 'string' ? value.timestamp : new Date().toISOString(),
    type: value.type as EnvironmentFeedback['type'],
    message: value.message,
    actionId: typeof value.actionId === 'string' ? value.actionId : undefined,
    data: isPlainObject(value.data) ? value.data : undefined,
  };
}

export function environmentBridgeSessionOptions(summary: EnvironmentBridgeSummary) {
  return {
    enabled: summary.enabled,
    updatedAt: summary.updatedAt,
    sessionCount: summary.sessionCount,
    sessions: summary.sessions.map(session => ({
      sessionId: session.sessionId,
      environmentId: session.environmentId,
      adapter: session.adapter,
      status: session.status,
      lastSeenAt: session.lastSeenAt,
    })),
  };
}

export async function handleEnvironmentBridgeStatus(req: UnifiedRequest): Promise<UnifiedResponse> {
  const accessFailure = requireOwnerBridgeAccess(req);
  if (accessFailure) return accessFailure;

  const view = req.query?.view;
  if (view !== 'session-options' && view !== 'expression-options') {
    return bridgeFailure("Environment bridge status requires view='session-options' or view='expression-options'", 400);
  }

  try {
    if (view === 'expression-options') {
      const observation = getLatestEnvironmentObservation();
      return bridgeSuccess({
        sessionId: observation?.sessionId,
        expressionLibrary: observation?.capabilities.expressionLibrary ?? [],
      });
    }
    const summary = summarizeEnvironmentBridgeState();
    return bridgeSuccess(environmentBridgeSessionOptions(summary));
  } catch (error) {
    return mapBridgeHandlerError(error, 'Unable to read environment bridge status', '[environment-bridge:status]');
  }
}

type EnvironmentObservationUserResolver = () => string | null;

function resolveEnvironmentObservationUser(): string | null {
  const activeUser = getCurrentlyActiveUser();
  return activeUser?.role === 'owner' ? activeUser.username : null;
}

/** Body Control uses the existing bridge setting and Coordinator cancellation owner. */
export async function handleEnvironmentBridgeBehaviorSettings(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authorizationFailure = bridgeAuthorizationFailure(req);
  if (authorizationFailure) return authorizationFailure;
  const parsedBody = parseBridgeJsonBody(req, { allowUndefined: true, label: 'Behavior settings payload' });
  if (!parsedBody.ok) return parsedBody.response;
  const username = resolveEnvironmentObservationUser();
  if (!username) return bridgeFailure('Sign in to MetaHuman as the owner to control robot behavior', 409);
  const lockReason = getProfileLockReason(username);
  if (lockReason) return bridgeFailure(lockReason, 423);
  const { enabled } = parsedBody.value;
  if (enabled !== undefined && typeof enabled !== 'boolean') return bridgeFailure('enabled must be boolean', 400);
  let store: ReturnType<typeof openExecutionStore> | undefined;
  try {
    const system = getQueueSystem();
    store = openExecutionStore(username);
    const executions = store.active(username).filter(record => {
      if (!['running', 'waiting'].includes(record.status)) return false;
      if (store!.task(record.executionId) || isAutonomousExecution(store!, record.executionId)) return true;
      const entry = store!.entryOrNull(record.executionId);
      return entry?.graph?.cognitiveMode === 'environment' || entry?.context?.cognitiveMode === 'environment';
    });
    if (enabled === false) {
      // Stop admission first. Cancellation receipts still flow through the disabled bridge.
      setEnvironmentBridgeEnabled(false);
      let cancelledExecutionCount = 0;
      for (const record of executions) {
        system.cancelExecution(username, record.executionId, 'Robot control switched off in Body Control');
        cancelledExecutionCount += 1;
      }
      let cancelledCommandCount = 0;
      for (const task of system.getAllTasks()) {
        if (task.username !== username) continue;
        if (task.type === 'environment_command') {
          system.cancelTask(task.id, 'Robot control switched off in Body Control');
          cancelledCommandCount += 1;
        } else if (task.source === 'autonomy' || isRobotAutonomyWorkItem(task) || task.type === 'environment_observation') {
          system.cancelTask(task.id, 'Robot control switched off in Body Control');
        }
      }
      audit({
        level: 'info',
        category: 'action',
        event: 'environment_bridge_behavior_settings_updated',
        actor: username,
        details: { enabled: false, cancelledExecutionCount, cancelledCommandCount },
      });
    } else if (enabled === true) {
      setEnvironmentBridgeEnabled(true);
      audit({
        level: 'info',
        category: 'action',
        event: 'environment_bridge_behavior_settings_updated',
        actor: username,
        details: { enabled: true, cancelledExecutionCount: 0, cancelledCommandCount: 0 },
      });
    }
    return bridgeSuccess({
      enabled: readEnvironmentBridgeState().enabled,
      username,
      executions: executions.map(record => ({
        executionId: record.executionId,
        status: store!.get(record.executionId).status,
        objective: store!.task(record.executionId)?.objective ?? record.definition.graphId,
      })),
      unresolvedActions: system.getAllTasks()
        .filter(task => task.username === username && task.type === 'environment_command')
        .map(task => ({ id: task.id, state: task.state, cancellationRequested: Boolean(task.cancellationRequestedAt) })),
    });
  } catch (error) {
    return mapBridgeHandlerError(error, 'Unable to update robot control settings', '[environment-bridge:behavior-settings]');
  } finally {
    store?.close();
  }
}

export async function handleEnvironmentBridgeObservation(
  req: UnifiedRequest,
  resolveUsername: EnvironmentObservationUserResolver = resolveEnvironmentObservationUser,
): Promise<UnifiedResponse> {
  const authorizationFailure = bridgeAuthorizationFailure(req);
  if (authorizationFailure) return authorizationFailure;

  const parsedBody = parseBridgeJsonBody(req, { label: 'Environment observation payload' });
  if (!parsedBody.ok) return parsedBody.response;
  const body = parsedBody.value;
  if (!isObservation(body)) {
    return bridgeFailure('Invalid environment observation payload', 400);
  }
  if (body.visuals !== undefined && (!Array.isArray(body.visuals) || body.visuals.length > MAX_OBSERVATION_VISUALS)) {
    return bridgeFailure('Invalid environment observation visuals payload', 400);
  }
  if (body.text !== undefined && (!Array.isArray(body.text) || body.text.length > MAX_OBSERVATION_TEXT_EVENTS)) {
    return bridgeFailure('Invalid environment observation text payload', 400);
  }
  if (body.feedback !== undefined && (!Array.isArray(body.feedback) || body.feedback.length > MAX_OBSERVATION_FEEDBACK_EVENTS)) {
    return bridgeFailure('Invalid environment observation feedback payload', 400);
  }

  try {
    const receivedAt = new Date().toISOString();
    const timedObservation = attachEnvironmentObservationTiming(
      body as unknown as EnvironmentObservation,
      { coreObservationReceivedAt: receivedAt },
    );
    const observation = sanitizeEnvironmentBridgeObservation(timedObservation);
    recordEnvironmentBridgeDiagnosticObservation(observation);
    const username = resolveUsername()?.trim() ?? '';
    const bridgeEnabled = readEnvironmentBridgeState().enabled;
    const graph = isBodyTriggerObservation(observation) ? resolveBodyEventGraph(observation)
      : requestHeader(req, 'x-metahuman-environment-graph')?.trim() || 'environment';
    const stateOnly = !environmentObservationNeedsCognition(observation);
    const graphQueued = bridgeEnabled && Boolean(username) && /^[a-zA-Z0-9_-]{1,80}$/.test(graph) && !stateOnly;
    if (!graphQueued) {
      const reason = !bridgeEnabled ? 'bridge_disabled'
        : !username ? 'no_active_authorized_user' : stateOnly ? 'state_only_observation' : 'invalid_graph';
      const stateSnapshot: EnvironmentObservation = !bridgeEnabled && observation.text
        ? { ...observation, text: undefined, metadata: { ...observation.metadata, suppressedReason: 'bridge_disabled' } }
        : observation;
      const bridge = recordEnvironmentObservation(stateSnapshot);
      if (bridgeEnabled && observation.state?.locomotionMeasurement !== undefined) {
        await recordEnvironmentLocomotionMeasurement(observation.sessionId,
          observation.state.locomotionMeasurement, undefined, username);
      }
      if (!stateOnly && bridgeEnabled) {
        audit({
          level: 'warn', category: 'action', event: 'environment_observation_not_admitted',
          details: { sessionId: observation.sessionId, environmentId: observation.environmentId, graph, reason },
          actor: username || 'system',
        });
      }
      return bridgeSuccess({ success: true, bridge, graphQueued: false, reason });
    }
    const bodyIdentity = bodyTriggerEventIdentity(observation);
    if (bodyIdentity) {
      const existingWorkId = findQueuedBodyEventWorkId(username, observation.sessionId, bodyIdentity);
      if (existingWorkId) {
        const bridge = recordEnvironmentObservation(observation);
        if (observation.state?.locomotionMeasurement !== undefined) {
          await recordEnvironmentLocomotionMeasurement(observation.sessionId,
            observation.state.locomotionMeasurement, undefined, username);
        }
        return bridgeSuccess({ success: true, bridge, graphQueued: true, workId: existingWorkId });
      }
      const existingExecutionId = findAdmittedBodyEventExecutionId(username, observation.sessionId, bodyIdentity);
      if (existingExecutionId) {
        const bridge = recordEnvironmentObservation(observation);
        if (observation.state?.locomotionMeasurement !== undefined) {
          await recordEnvironmentLocomotionMeasurement(observation.sessionId,
            observation.state.locomotionMeasurement, undefined, username);
        }
        return bridgeSuccess({
          success: true,
          bridge,
          graphQueued: false,
          executionId: existingExecutionId,
          reason: 'duplicate_body_event',
        });
      }
    }
    const hasUserInput = environmentObservationStartsUserTurn(observation);
    if (hasUserInput && isRobotUtteranceEchoingLocalTTS(username, observation)) {
      const stateSnapshot: EnvironmentObservation = {
        ...observation,
        text: undefined,
        metadata: observation.metadata
          ? { ...observation.metadata, suppressedReason: 'local_tts_echo' }
          : { suppressedReason: 'local_tts_echo' },
      };
      const bridge = recordEnvironmentObservation(stateSnapshot);
      if (observation.state?.locomotionMeasurement !== undefined) {
        await recordEnvironmentLocomotionMeasurement(
          observation.sessionId,
          observation.state.locomotionMeasurement,
          undefined,
          username,
        );
      }
      return bridgeSuccess({
        success: true,
        bridge,
        graphQueued: false,
        suppressed: true,
        reason: 'local_tts_echo',
      });
    }
    const ttsGeneration = hasUserInput
      ? beginTTSUserTurn(username, 'user-input')?.generation
      : getTTSQueueState(username).generation;
    const published = publishEnvironmentObservation(observation, {
      username,
      graph,
      ttsGeneration,
      sourceObservation: body as unknown as EnvironmentObservation,
    });
    if (published.executionId) {
      const store = openExecutionStore(username);
      try { await relayExecutionOutbox(store, published.executionId); } finally { store.close(); }
    }
    return bridgeSuccess({ success: true, bridge: published.summary, graphQueued: true, workId: published.workId });
  } catch (error) {
    if (error instanceof ExecutionConflictError && !isInternalError(error)) {
      return bridgeFailure(
        sanitizeClientErrorMessage(error.message, 'Unable to process environment observation'),
        500,
      );
    }
    return mapBridgeHandlerError(
      error,
      'Unable to process environment observation',
      '[environment-bridge:observation]',
      OBSERVATION_VALIDATION_ERROR_PATTERN,
    );
  }
}

export async function handleEnvironmentBridgeVisualResult(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authorizationFailure = bridgeAuthorizationFailure(req);
  if (authorizationFailure) return authorizationFailure;
  const parsedBody = parseBridgeJsonBody(req, { label: 'Visual read result payload' });
  if (!parsedBody.ok) return parsedBody.response;
  try {
    recordEnvironmentVisualReadResult(parsedBody.value);
    return bridgeSuccess({ success: true });
  } catch (error) {
    return mapBridgeHandlerError(
      error,
      'Unable to record visual read result',
      '[environment-bridge:visual-result]',
      VISUAL_RESULT_VALIDATION_ERROR_PATTERN,
    );
  }
}

export async function handleEnvironmentBridgeTelemetry(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authorizationFailure = bridgeAuthorizationFailure(req);
  if (authorizationFailure) return authorizationFailure;
  const parsedBody = parseBridgeJsonBody(req, { label: 'Environment bridge telemetry payload' });
  if (!parsedBody.ok) return parsedBody.response;
  const body = parsedBody.value;
  if (body.connections !== undefined) {
    if (!Array.isArray(body.connections) || body.connections.length > MAX_BODY_CONNECTIONS) {
      return bridgeFailure('Invalid bridge connection availability', 400);
    }
    try { return bridgeSuccess({ success: true, diagnostics: recordEnvironmentBodyConnections(body.connections) }); }
    catch (error) {
      return mapBridgeHandlerError(
        error,
        'Unable to record bridge connections',
        '[environment-bridge:telemetry]',
        TELEMETRY_VALIDATION_ERROR_PATTERN,
      );
    }
  }
  if (typeof body.sessionId !== 'string' || !isValidId(body.sessionId.trim(), MAX_BRIDGE_ID_LENGTH)) {
    return bridgeFailure('Environment bridge telemetry requires a valid sessionId', 400);
  }
  if (body.robotStatus !== undefined && !isPlainObject(body.robotStatus)) {
    return bridgeFailure('robotStatus must be a plain object', 400);
  }
  if (body.freestyleMovement !== undefined && !isPlainObject(body.freestyleMovement)) {
    return bridgeFailure('freestyleMovement must be a plain object', 400);
  }
  if (body.movementPlan !== undefined && !isPlainObject(body.movementPlan)) {
    return bridgeFailure('movementPlan must be a plain object', 400);
  }
  if (body.recognitionProcessing !== undefined && !isPlainObject(body.recognitionProcessing)) {
    return bridgeFailure('recognitionProcessing must be a plain object', 400);
  }
  if (body.events !== undefined && (!Array.isArray(body.events) || body.events.length > MAX_TELEMETRY_EVENTS)) {
    return bridgeFailure('Telemetry events payload is invalid', 400);
  }
  const robotStatus = isPlainObject(body.robotStatus)
    ? Object.fromEntries(
        Object.entries(body.robotStatus)
          .filter(([key]) => ROBOT_STATUS_KEYS.has(key)),
      )
    : undefined;
  try {
    if (body.displayLifecycle !== undefined) {
      if (!isPlainObject(body.displayLifecycle)) {
        return bridgeFailure('Display lifecycle payload must be a plain object', 400);
      }
      const update = body.displayLifecycle as { utteranceId?: unknown; stage?: unknown };
      if (
        typeof update.utteranceId !== 'string'
        || !isValidId(update.utteranceId.trim(), MAX_BRIDGE_ID_LENGTH)
        || typeof update.stage !== 'string'
        || !['processing', 'ignored', 'failed'].includes(update.stage)
      ) {
        return bridgeFailure('Display lifecycle requires an utterance identity and stage', 400);
      }
      if (!readEnvironmentBridgeState().enabled) {
        return bridgeSuccess({ success: true, skipped: true, reason: 'bridge_disabled' });
      }
      const username = resolveEnvironmentObservationUser();
      if (!username) return bridgeFailure('Display lifecycle requires an active owner', 409);
      const lockReason = getProfileLockReason(username);
      if (lockReason) return bridgeFailure(lockReason, 423);
      const { displayFeedbackToken, submitDisplayFeedback } = await import('../../environment-interface/display-feedback.js');
      const token = displayFeedbackToken(`${body.sessionId}:${update.utteranceId}`);
      const work = await submitDisplayFeedback(username, {
        sessionId: body.sessionId, token,
        operation: update.stage === 'ignored' ? 'release' : 'set',
        stage: update.stage === 'failed' ? 'error' : 'processing',
        ...(update.stage === 'failed' ? { ifToken: token } : {}),
      }, `${token}:${update.stage}`);
      return bridgeSuccess({ success: true, workId: work.id });
    }
    const locomotionAccepted = body.locomotionMeasurement !== undefined
      ? await recordEnvironmentLocomotionMeasurement(body.sessionId, body.locomotionMeasurement,
        undefined, resolveEnvironmentObservationUser())
      : undefined;
    if (body.perception !== undefined) {
      const perceptionAccepted = await recordEnvironmentPerception(body.sessionId, body.perception,
        undefined, resolveEnvironmentObservationUser());
      if (perceptionAccepted && isPlainObject(body.recognitionProcessing)) {
        const perception = body.perception as { observedAt: string; robotId: string; epoch: number; gatewayInstance: string };
        const processing = Object.fromEntries(Object.entries(body.recognitionProcessing).filter(([key, value]) =>
          ['receivedFrames', 'processedFrames', 'freshResults', 'droppedFrames', 'staleFrames', 'errors',
            'queueDepth', 'queueWaitMs', 'inferenceMs', 'observationAgeMs', 'processedFps', 'freshFps'].includes(key)
          && (value === null || typeof value === 'number' && Number.isFinite(value) && value >= 0)));
        recordEnvironmentBridgeTelemetry({ sessionId: body.sessionId, recognition: { reportedAt: typeof body.recognitionReportedAt === 'string' ? body.recognitionReportedAt : new Date().toISOString(), observedAt: perception.observedAt, robotId: perception.robotId, epoch: perception.epoch, gatewayInstance: perception.gatewayInstance,
          processing: processing as Record<string, number | null> } });
      }
      return bridgeSuccess({ success: true, perceptionAccepted,
        ...(locomotionAccepted !== undefined ? { locomotionAccepted } : {}) });
    }
    if (locomotionAccepted !== undefined) return bridgeSuccess({ success: true, locomotionAccepted });
    const diagnostics = recordEnvironmentBridgeTelemetry({
      sessionId: body.sessionId,
      timestamp: typeof body.timestamp === 'string' ? body.timestamp : undefined,
      robotId: typeof body.robotId === 'string' ? body.robotId : undefined,
      intervalMs: typeof body.intervalMs === 'number' ? body.intervalMs : undefined,
      inboundBytes: typeof body.inboundBytes === 'number' ? body.inboundBytes : undefined,
      outboundBytes: typeof body.outboundBytes === 'number' ? body.outboundBytes : undefined,
      inboundMessages: typeof body.inboundMessages === 'number' ? body.inboundMessages : undefined,
      outboundMessages: typeof body.outboundMessages === 'number' ? body.outboundMessages : undefined,
      imageFrames: typeof body.imageFrames === 'number' ? body.imageFrames : undefined,
      imageBytes: typeof body.imageBytes === 'number' ? body.imageBytes : undefined,
      audioUtterances: typeof body.audioUtterances === 'number' ? body.audioUtterances : undefined,
      audioBytes: typeof body.audioBytes === 'number' ? body.audioBytes : undefined,
      microphoneLevel: typeof body.microphoneLevel === 'number' ? body.microphoneLevel : undefined,
      pendingAudioUtterances: typeof body.pendingAudioUtterances === 'number'
        ? body.pendingAudioUtterances
        : undefined,
      transcriptionStatus: typeof body.transcriptionStatus === 'string'
        ? body.transcriptionStatus
        : undefined,
      transcript: typeof body.transcript === 'string' ? body.transcript : undefined,
      robotStatus,
      freestyleMovement: isPlainObject(body.freestyleMovement)
        ? body.freestyleMovement as {
            supported: boolean;
            enabled: boolean;
            available: boolean;
          }
        : undefined,
      movementPlan: isPlainObject(body.movementPlan)
        ? body.movementPlan as {
            actionId?: string;
            sequence?: number;
            status: string;
            frameCount?: number;
            durationMs?: number;
            activeFrame?: number;
            message?: string;
            updatedAt: string;
          }
        : undefined,
      events: Array.isArray(body.events)
        ? body.events as EnvironmentBridgeDiagnosticEvent[]
        : undefined,
    });
    if (robotStatus) {
      recordEnvironmentRobotStatus(body.sessionId, robotStatus);
    }
    return bridgeSuccess({ success: true, diagnostics });
  } catch (error) {
    return mapBridgeHandlerError(
      error,
      'Unable to process environment bridge telemetry',
      '[environment-bridge:telemetry]',
      TELEMETRY_VALIDATION_ERROR_PATTERN,
    );
  }
}

export async function handleEnvironmentBridgeDiagnosticAudio(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authorizationFailure = bridgeAuthorizationFailure(req);
  if (authorizationFailure) return authorizationFailure;
  const sessionId = requestHeader(req, 'x-environment-session-id')?.trim() ?? '';
  const utteranceId = requestHeader(req, 'x-environment-utterance-id')?.trim() ?? '';
  if (
    !req.rawBody
    || !isValidId(sessionId, MAX_BRIDGE_ID_LENGTH)
    || !isValidId(utteranceId, MAX_BRIDGE_ID_LENGTH)
  ) {
    return bridgeFailure('Diagnostic audio requires a WAV body, sessionId, and utteranceId', 400);
  }
  try {
    const durationHeader = requestHeader(req, 'x-environment-duration-ms');
    storeEnvironmentBridgeDiagnosticAudio(sessionId, utteranceId, req.rawBody, {
      timestamp: requestHeader(req, 'x-environment-timestamp'),
      durationMs: durationHeader && Number.isFinite(Number(durationHeader))
        ? Number(durationHeader)
        : undefined,
      wakeTriggered: requestHeader(req, 'x-environment-wake-triggered') === 'true',
      truncated: requestHeader(req, 'x-environment-truncated') === 'true',
    });
    return bridgeSuccess({ success: true });
  } catch (error) {
    return mapBridgeHandlerError(
      error,
      'Unable to store diagnostic audio',
      '[environment-bridge:diagnostic-audio]',
      DIAGNOSTIC_AUDIO_VALIDATION_ERROR_PATTERN,
    );
  }
}

export async function handleEnvironmentBridgeDiagnosticMedia(req: UnifiedRequest): Promise<UnifiedResponse> {
  const accessFailure = requireOwnerBridgeAccess(req);
  if (accessFailure) return accessFailure;

  const sessionId = req.query?.sessionId?.trim() ?? '';
  const kind = req.query?.kind;
  if (!isValidId(sessionId, MAX_BRIDGE_ID_LENGTH) || (kind !== 'image' && kind !== 'audio')) {
    return bridgeFailure('Diagnostic media requires sessionId and image or audio kind', 400);
  }
  const item = getEnvironmentBridgeDiagnosticMedia(sessionId, kind);
  if (!item) return bridgeFailure('No diagnostic media is available for that session', 404);
  return {
    status: 200,
    binary: item.data,
    contentType: item.contentType,
    headers: {
      'Content-Length': String(item.data.length),
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  };
}

export async function handleGetExecutionFrame(req: UnifiedRequest): Promise<UnifiedResponse> {
  const accessFailure = requireOwnerBridgeAccess(req);
  if (accessFailure) return accessFailure;

  const username = req.user.username.trim();
  const executionId = typeof req.params?.executionId === 'string' ? req.params.executionId.trim() : '';
  const frameId = typeof req.params?.frameId === 'string' ? req.params.frameId.trim() : '';
  if (!isValidId(executionId, MAX_EXECUTION_PARAM_LENGTH) || !isValidId(frameId, MAX_EXECUTION_PARAM_LENGTH)) {
    return bridgeFailure('Execution frame requires valid executionId and frameId', 400);
  }

  const resolved = storageClient.resolvePath({
    username,
    category: 'state',
    subcategory: 'sessions',
    relativePath: 'executions.sqlite',
  });
  if (!resolved.success || !resolved.path) {
    if (resolved.error && isLockedStorageError(new Error(resolved.error))) {
      return bridgeFailure('Profile is locked. Please unlock with your encryption password.', 423);
    }
    return bridgeFailure('Execution not found', 404);
  }
  if (resolved.usingFallback || !fs.existsSync(resolved.path)) {
    return bridgeFailure('Execution not found', 404);
  }

  let store: ReturnType<typeof openExecutionStore> | undefined;
  try {
    store = openExecutionStore(username);
    const record = store.find(executionId);
    if (!record || record.username !== username) {
      return bridgeFailure('Execution not found', 404);
    }
    const frame = store.frame(executionId, frameId);
    if (!frame?.dataUrl) {
      return bridgeFailure('Frame not found', 404);
    }
    const match = RASTER_DATA_URL_PATTERN.exec(frame.dataUrl);
    if (!match || match[2]!.length > MAX_EXECUTION_FRAME_BASE64_LENGTH) {
      return bridgeFailure('Stored frame has unsupported encoding', 404);
    }
    const contentType = match[1]!;
    const data = Buffer.from(match[2]!, 'base64');
    if (data.length === 0 || data.length > MAX_EXECUTION_FRAME_BYTES) {
      return bridgeFailure('Stored frame has unsupported encoding', 404);
    }
    return {
      status: 200,
      binary: data,
      contentType,
      headers: {
        'Content-Length': String(data.length),
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    };
  } catch (error) {
    return mapBridgeHandlerError(error, 'Unable to load execution frame', '[environment-bridge:execution-frame]');
  } finally {
    store?.close();
  }
}

export async function handleEnvironmentBridgeStream(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authorizationFailure = bridgeAuthorizationFailure(req);
  if (authorizationFailure) return authorizationFailure;

  const sessionId = typeof req.query?.sessionId === 'string' ? req.query.sessionId.trim() : '';
  if (!isValidId(sessionId, MAX_BRIDGE_ID_LENGTH)) {
    return bridgeFailure('Missing or invalid sessionId', 400);
  }

  const rawLimit = req.query?.limit ? Number(req.query.limit) : 10;
  const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(50, Math.floor(rawLimit))) : 10;
  const response = streamResponse(streamEnvironmentActions(
    sessionId,
    limit,
    req.signal,
    () => bridgeAuthorizationFailure(req),
  ));

  return {
    ...response,
    headers: {
      ...response.headers,
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    },
  };
}

type RobotBridgeRecordAdmitter = (
  username: string,
  record: Record<string, unknown>,
) => Promise<boolean>;

export async function handleEnvironmentBridgeActionResult(
  req: UnifiedRequest,
  admitRobotRecord: RobotBridgeRecordAdmitter = submitRobotBridgeRecord,
): Promise<UnifiedResponse> {
  const authorizationFailure = bridgeAuthorizationFailure(req);
  if (authorizationFailure) return authorizationFailure;

  const parsedBody = parseBridgeJsonBody(req, { label: 'Action result payload' });
  if (!parsedBody.ok) return parsedBody.response;
  const feedback = buildFeedback(parsedBody.value);
  if (!feedback) {
    return bridgeFailure('Invalid action result payload', 400);
  }

  let result: Awaited<ReturnType<typeof recordEnvironmentActionResult>>;
  try {
    result = await recordEnvironmentActionResult(feedback);
    if (!result) {
      return bridgeSuccess({ success: true, action: undefined, admitted: false, robotBufferPersisted: false });
    }
    if (feedback.type === 'accepted') {
      const admitted = result.admitted === true;
      return bridgeSuccess({
        success: true,
        action: admitted ? result.action : undefined,
        admitted,
        receiptRecorded: true,
        robotBufferPersisted: false,
      });
    }
    if (result.action.executionId) {
      const store = openExecutionStore(result.username);
      try { await relayExecutionOutbox(store, result.action.executionId); } finally { store.close(); }
    }
    if (isInnerMonologueSpeechAction(result.action)) {
      return bridgeSuccess({
        success: true,
        action: result.action,
        receiptRecorded: true,
        robotBufferPersisted: false,
      });
    }
  } catch (error) {
    if (error instanceof ExecutionConflictError) {
      throw error;
    }
    return mapBridgeHandlerError(
      error,
      'Unable to record robot action result',
      '[environment-bridge:action-result]',
      ACTION_RESULT_VALIDATION_ERROR_PATTERN,
    );
  }

  const bridgeRecord = {
    direction: 'inbound',
    status: feedback.type,
    reason: 'action_result',
    message: feedback.message,
    targetSessionId: result.action.sessionId ?? null,
    actionId: result.action.id,
    action: result.action,
    feedback,
    commandCount: 1,
    success: feedback.type === 'completed' || feedback.type === 'status',
    source: 'environment-bridge',
    ...(result.commandSource ? { commandSource: result.commandSource } : {}),
    correlationId: result.action.correlationId ?? null,
  };

  try {
    const robotBufferPersisted = await admitRobotRecord(result.username, bridgeRecord);
    if (!robotBufferPersisted) {
      return bridgeFailure('Robot action result was received but could not be admitted to Robot Buffer', 500);
    }
    return bridgeSuccess({
      success: true,
      action: result.action,
      robotBufferPersisted: true,
    });
  } catch (error) {
    if (isLockedStorageError(error)) {
      return bridgeFailure('Profile is locked. Please unlock with your encryption password.', 423);
    }
    console.error('[environment-bridge] Failed to admit robot action result:', error);
    return bridgeFailure('Robot action result was received but could not be admitted to Robot Buffer', 500);
  }
}

const activeSessionStreamClosers = new Map<string, () => void>();

function sse(event: string, data: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

async function* streamEnvironmentActions(
  sessionId: string,
  limit: number,
  signal: AbortSignal | undefined,
  checkAuthorization: () => UnifiedResponse | null,
): AsyncGenerator<string> {
  if (signal?.aborted) {
    return;
  }

  const queue: Array<{ chunk: string; claimedWorkItemIds?: string[] }> = [];
  const unyieldedWorkItemIds = new Set<string>();
  const readOwner = `environment-adapter:${sessionId}:${randomUUID()}`;
  let wake: (() => void) | undefined;
  let closed = false;
  let unsubscribe: (() => void) | undefined;
  let unsubscribeBus: (() => void) | undefined;
  let unsubscribeLocalSpeech: (() => void) | undefined;
  let unsubscribeCoarticulation: (() => void) | undefined;

  const push = (event: string, data: Record<string, unknown>, claimedWorkItemIds?: string[]) => {
    if (closed) {
      return;
    }
    if (claimedWorkItemIds) {
      for (const workItemId of claimedWorkItemIds) {
        unyieldedWorkItemIds.add(workItemId);
      }
    }
    queue.push({ chunk: sse(event, data), claimedWorkItemIds });
    wake?.();
    wake = undefined;
  };

  const close = () => {
    if (closed) return;
    closed = true;
    if (activeSessionStreamClosers.get(sessionId) === close) {
      activeSessionStreamClosers.delete(sessionId);
    }
    wake?.();
    wake = undefined;
    unsubscribe?.();
    unsubscribe = undefined;
    unsubscribeBus?.();
    unsubscribeBus = undefined;
    unsubscribeLocalSpeech?.();
    unsubscribeLocalSpeech = undefined;
    unsubscribeCoarticulation?.();
    unsubscribeCoarticulation = undefined;
    const pendingUnyielded = unyieldedWorkItemIds.size > 0 ? new Set(unyieldedWorkItemIds) : undefined;
    unyieldedWorkItemIds.clear();
    queue.length = 0;
    releaseEnvironmentStreamWork(sessionId, readOwner, pendingUnyielded);
  };

  const dispatchCore = () => {
    if (closed) {
      return;
    }

    const cancellations = pendingEnvironmentCancellations(sessionId);
    if (cancellations.length) push('cancellations', { cancellations });
    const state = readEnvironmentBridgeState();
    if (!state.enabled) {
      push('status', { enabled: false, actions: [] });
      return;
    }

    const messages = drainEnvironmentBridgeText(sessionId);
    if (messages.length > 0) {
      push('messages', { messages });
    }
    const reads = dispatchEnvironmentVisualReads(sessionId, readOwner);
    if (reads.length) push('visual-reads', { reads });
    const actions = dispatchEnvironmentActions(sessionId, limit, readOwner);
    if (actions.length > 0) {
      const claimedWorkItemIds = actions
        .map(action => action.workItemId)
        .filter((id): id is string => typeof id === 'string' && id.length > 0);
      push('actions', { enabled: true, actions }, claimedWorkItemIds);
    }
  };

  const safeDispatch = () => {
    try {
      dispatchCore();
    } catch (error) {
      if (isLockedStorageError(error)) {
        return;
      }
      console.error('[environment-bridge] Stream dispatch error:', error);
      push('error', {
        error: safeStreamErrorMessage(error, 'Environment bridge dispatch unavailable'),
      });
    }
  };

  const superseded = activeSessionStreamClosers.get(sessionId);
  if (superseded) {
    activeSessionStreamClosers.delete(sessionId);
    superseded();
  }
  activeSessionStreamClosers.set(sessionId, close);

  unsubscribe = subscribeEnvironmentActions(sessionId, safeDispatch);
  unsubscribeBus = eventBus.subscribe((ev) => {
    if (ev.event === 'environment.text_stream' && (!ev.data?.sessionId || ev.data.sessionId === sessionId)) {
      safeDispatch();
    }
  });
  unsubscribeLocalSpeech = subscribeLocalTTSPlaybackState((change) => {
    if (closed) return;
    try {
      if (!readEnvironmentBridgeState().enabled) return;
      const activeUser = resolveEnvironmentObservationUser()?.trim() ?? '';
      if (activeUser && change.username !== activeUser) return;
      push('external-speech', {
        sessionId,
        active: change.active,
        source: change.source,
        timestamp: change.timestamp,
        ...(change.durationMs !== undefined ? { durationMs: change.durationMs } : {}),
        ...(change.utteranceId ? { utteranceId: change.utteranceId } : {}),
        ...(change.executionId ? { executionId: change.executionId } : {}),
      });
    } catch {
      // Ignore locked profile read races on live playback notification.
    }
  });
  unsubscribeCoarticulation = subscribeCoarticulationSignals((sig) => {
    if (closed) return;
    try {
      if (!readEnvironmentBridgeState().enabled || (sig.sessionId && sig.sessionId !== sessionId)) return;
      const activeUser = sig.username ? (resolveEnvironmentObservationUser()?.trim() ?? '') : '';
      if (activeUser && sig.username !== activeUser) return;
      push('coarticulation', formatCoarticulationStreamPayload(sessionId, sig));
    } catch {}
  });
  try {
    signal?.addEventListener('abort', close, { once: true });
    if (signal?.aborted) { close(); return; }
    touchEnvironmentSession(sessionId);
    push('connected', {
      sessionId,
      enabled: readEnvironmentBridgeState().enabled,
      serverTime: new Date().toISOString(),
    });
    try {
      if (readEnvironmentBridgeState().enabled) {
        const activeUser = resolveEnvironmentObservationUser()?.trim() ?? '';
        if (activeUser) {
          const playback = getLocalTTSPlaybackSnapshot(activeUser);
          if (playback.active) {
            push('external-speech', {
              sessionId,
              active: true,
              source: 'browser-tts',
              timestamp: new Date(playback.startedAtMs ?? Date.now()).toISOString(),
              ...(playback.utteranceId ? { utteranceId: playback.utteranceId } : {}),
              ...(playback.executionId ? { executionId: playback.executionId } : {}),
            });
          }
        }
      }
    } catch {
      // Ignore initial playback snapshot failure when profile is locked.
    }
    try {
      dispatchCore();
    } catch (error) {
      if (!isLockedStorageError(error)) {
        throw error;
      }
    }
    while (!closed) {
      if (queue.length === 0) {
        let heartbeat: ReturnType<typeof setTimeout> | undefined;
        let timedOut = false;
        try {
          await Promise.race([
            new Promise<void>((resolve) => {
              wake = resolve;
            }),
            new Promise<void>((resolve) => {
              heartbeat = setTimeout(() => {
                timedOut = true;
                resolve();
              }, STREAM_HEARTBEAT_MS);
              heartbeat?.unref?.();
            }),
          ]);
        } finally {
          if (heartbeat !== undefined) clearTimeout(heartbeat);
        }
        if (wake) {
          wake = undefined;
        }
        if (!closed && timedOut) {
          const authFailure = checkAuthorization();
          if (authFailure) {
            const errorEvent = sse('error', {
              error: authFailure.error ?? 'Environment bridge authorization revoked',
              status: authFailure.status,
            });
            close();
            yield errorEvent;
            return;
          }
          if (queue.length === 0) {
            touchEnvironmentSession(sessionId);
            push('heartbeat', {
              sessionId,
              enabled: readEnvironmentBridgeState().enabled,
              serverTime: new Date().toISOString(),
            });
          }
        }
        continue;
      }
      // Active traffic can continually displace idle heartbeats. Delivery on
      // this same connection is also evidence that the session is live.
      if (!closed) touchEnvironmentSession(sessionId);
      const nextItem = queue.shift()!;
      if (nextItem.claimedWorkItemIds) {
        for (const workItemId of nextItem.claimedWorkItemIds) {
          unyieldedWorkItemIds.delete(workItemId);
        }
      }
      yield nextItem.chunk;
    }
  } finally {
    signal?.removeEventListener('abort', close);
    close();
  }
}
