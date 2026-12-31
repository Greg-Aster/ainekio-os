import fs from 'node:fs';
import { audit } from '../system/audit.js';
import { isProfileLockedError } from '../profiles/profile-sync.js';
import { getCurrentlyActiveUser } from '../auth/sessions.js';
import { storageClient } from '../storage/storage-client.js';
import { getQueueManager } from '../queue/unified-queue-manager.js';
import { openExecutionStore } from '../durable-execution/storage.js';
import {
  environmentActionHasEnded, type EnvironmentAction, type EnvironmentActionContext,
  type EnvironmentBridgeState, type EnvironmentCommandWork, type EnvironmentFeedback,
  type EnvironmentObservation, type EnvironmentVisualFrame,
} from './types.js';
import { environmentActionStageDurations, mergeEnvironmentActionTiming } from './timing.js';
import {
  STALE_AFTER_MS, getOwnRecordValue, getProfileLockReason,
  isRecord, normalizeOriginatingInstruction, sessionLastSeenMs,
} from './bridge-state-persistence.js';
import { getEnvironmentActionSubscriberCount } from './command-stream-bus.js';

export interface RecordedEnvironmentActionResult {
  action: EnvironmentCommandWork;
  feedback: EnvironmentFeedback;
  username: string;
  commandSource?: string;
  /** Permission for an adapter's pre-wire acceptance handshake, not a historical receipt. */
  admitted?: boolean;
}

export interface DurableActionDispatchLookup {
  actionId: string;
  executionId: string;
  effectId?: string;
  workItemId?: string | null;
  dispatchStatus?: string;
  executionStatus: string;
  executionActive: boolean;
  username: string;
  sessionId?: string;
  requestedAction?: Partial<EnvironmentAction>;
  originatingInstruction?: string;
  robotObserver?: Record<string, unknown>;
  commandSource?: string;
}

/**
 * Look up a durable action dispatch directly in ExecutionStore when its
 * transient Coordinator work item has aged out of UnifiedQueueManager's
 * 200-task terminal history ring. Throws if the profile is currently locked so
 * callers never misclassify a locked profile's receipt as external.
 */
export function lookupDurableActionDispatch(
  username: string,
  actionId: string,
): DurableActionDispatchLookup | null {
  const trimmedUser = typeof username === 'string' ? username.trim() : '';
  const trimmedActionId = typeof actionId === 'string' ? actionId.trim() : '';
  if (!trimmedUser || !trimmedActionId) return null;

  const lockReason = getProfileLockReason(trimmedUser);
  if (lockReason) throw new Error(lockReason);

  const resolved = storageClient.resolvePath({
    username: trimmedUser,
    category: 'state',
    subcategory: 'sessions',
    relativePath: 'executions.sqlite',
  });
  if (!resolved.success || !resolved.path) {
    if (resolved.error && isProfileLockedError(new Error(resolved.error))) {
      throw new Error(resolved.error);
    }
    return null;
  }
  if (resolved.usingFallback || !fs.existsSync(resolved.path)) return null;

  const store = openExecutionStore(trimmedUser);
  try {
    const outboxRow = store.db.prepare(`
      SELECT o.effect_id, o.execution_id, o.payload, o.action_id, o.status AS dispatch_status, o.work_item_id,
             e.username, e.status AS execution_status, e.cancelled_at
      FROM execution_outbox o
      JOIN executions e USING(execution_id)
      WHERE o.action_id = ?
      LIMIT 1
    `).get(trimmedActionId) as {
      effect_id: string; execution_id: string; payload: string; action_id: string; dispatch_status: string;
      work_item_id: string | null; username: string; execution_status: string; cancelled_at: number | null;
    } | undefined;

    if (outboxRow) {
      const decoded = outboxRow.payload ? store.decodeDocument(outboxRow.payload) : null;
      const payloadRecord = isRecord(decoded) ? decoded : null;
      const inputRecord = isRecord(payloadRecord?.input) ? payloadRecord.input : null;
      const inputMetadata = isRecord(inputRecord?.metadata) ? inputRecord.metadata : null;
      const taskMetadata = isRecord(payloadRecord?.metadata) ? payloadRecord.metadata : null;
      const sessionId = typeof inputRecord?.sessionId === 'string' && inputRecord.sessionId.trim()
        ? inputRecord.sessionId.trim()
        : (typeof taskMetadata?.sessionId === 'string' && taskMetadata.sessionId.trim()
            ? taskMetadata.sessionId.trim()
            : undefined);
      const executionActive = ['running', 'waiting', 'idle'].includes(outboxRow.execution_status)
        && outboxRow.cancelled_at === null
        && !store.isRetired(outboxRow.execution_id);
      const originatingInstruction = normalizeOriginatingInstruction(taskMetadata?.originatingInstruction);
      return {
        actionId: trimmedActionId,
        executionId: outboxRow.execution_id,
        effectId: outboxRow.effect_id,
        workItemId: outboxRow.work_item_id,
        dispatchStatus: outboxRow.dispatch_status,
        executionStatus: outboxRow.execution_status,
        executionActive,
        username: outboxRow.username,
        ...(sessionId ? { sessionId } : {}),
        ...(inputRecord ? { requestedAction: inputRecord as Partial<EnvironmentAction> } : {}),
        ...(originatingInstruction ? { originatingInstruction } : {}),
        ...(isRecord(inputMetadata?.robotObserver) ? { robotObserver: inputMetadata.robotObserver } : {}),
        ...(typeof payloadRecord?.source === 'string' ? { commandSource: payloadRecord.source } : {}),
      };
    }

    const eventRow = store.db.prepare(`
      SELECT e.execution_id, e.username, e.status AS execution_status, e.cancelled_at
      FROM execution_events ev
      JOIN executions e USING(execution_id)
      WHERE ev.action_id = ?
      LIMIT 1
    `).get(trimmedActionId) as {
      execution_id: string; username: string; execution_status: string; cancelled_at: number | null;
    } | undefined;
    if (!eventRow) return null;
    const executionActive = ['running', 'waiting', 'idle'].includes(eventRow.execution_status)
      && eventRow.cancelled_at === null && !store.isRetired(eventRow.execution_id);
    return {
      actionId: trimmedActionId, executionId: eventRow.execution_id,
      executionStatus: eventRow.execution_status, executionActive, username: eventRow.username,
    };
  } finally {
    store.close();
  }
}

export function buildFallbackEnvironmentActionContext(
  observation: EnvironmentObservation,
  actionId: string,
  username?: string | null,
): EnvironmentActionContext | null {
  const durableMatch = username ? lookupDurableActionDispatch(username, actionId) : null;
  if (!durableMatch || durableMatch.username !== username) return null;
  const requested = durableMatch.requestedAction ?? {};
  const matchedFeedback = observation.feedback?.find(item => item.actionId === actionId);
  const observationFeedbackData = observation.feedback
    ?.filter(item => item.actionId === actionId)
    .map(item => item.data)
    .filter(isRecord);
  const actionTiming = mergeEnvironmentActionTiming(
    (requested as { timing?: unknown }).timing,
    ...(observationFeedbackData?.map(data => data.actionTiming) ?? []),
  );
  return {
    actionId,
    status: typeof matchedFeedback?.type === 'string'
      ? matchedFeedback.type
      : (durableMatch.dispatchStatus ?? durableMatch.executionStatus),
    requested: {
      type: requested.type,
      ...(requested.description ? { description: requested.description } : {}),
      ...(requested.direction ? { direction: requested.direction } : {}),
      ...(typeof requested.units === 'number' ? { units: requested.units } : {}),
      ...(requested.target ? { target: requested.target } : {}),
    },
    correlationId: durableMatch.executionId,
    ...(durableMatch.originatingInstruction ? { originatingInstruction: durableMatch.originatingInstruction } : {}),
    queuedAt: observation.timestamp,
    ...(matchedFeedback ? { result: { type: matchedFeedback.type, message: matchedFeedback.message } } : {}),
    ...(durableMatch.robotObserver ? { robotObserver: durableMatch.robotObserver } : {}),
    actionTiming,
  };
}

export function recordFallbackDurableActionResult(
  feedback: EnvironmentFeedback,
): RecordedEnvironmentActionResult | undefined {
  if (!feedback.actionId) return undefined;
  const activeUser = getCurrentlyActiveUser();
  const activeUsername = activeUser && activeUser.role !== 'guest' ? activeUser.username.trim() : '';
  if (!activeUsername) return undefined;
  let durableMatch: DurableActionDispatchLookup | null;
  try {
    durableMatch = lookupDurableActionDispatch(activeUsername, feedback.actionId);
  } catch (error) {
    if (isProfileLockedError(error)) throw error;
    return undefined;
  }
  if (!durableMatch?.effectId) return undefined;
  if (feedback.type === 'accepted') {
    return {
      action: {
        id: feedback.actionId,
        type: durableMatch.requestedAction?.type ?? 'requestMotion',
        createdAt: feedback.timestamp,
        ...durableMatch.requestedAction,
        ...(durableMatch.sessionId ? { sessionId: durableMatch.sessionId } : {}),
        executionId: durableMatch.executionId,
        effectId: durableMatch.effectId,
        ...(durableMatch.workItemId ? { workItemId: durableMatch.workItemId } : {}),
        status: 'rejected',
        result: feedback,
        correlationId: durableMatch.executionId,
      },
      feedback,
      username: durableMatch.username,
      commandSource: durableMatch.commandSource,
      admitted: false,
    };
  }
  if (!durableMatch.executionActive) return undefined;
  if (feedback.type !== 'status') {
    const store = openExecutionStore(durableMatch.username);
    try {
      const effect = store.dispatch(durableMatch.effectId);
      if (effect.executionId !== durableMatch.executionId || effect.actionId !== feedback.actionId) {
        throw new Error('Robot report does not match its admitted action');
      }
      const previous = store.findEvent(effect.executionId, feedback.id);
      const delivery = isRecord(feedback.data?.delivery) ? feedback.data.delivery : undefined;
      const transport = feedback.data?.producer === 'environment-bridge' && delivery !== undefined;
      const deliveryOnly = previous?.kind === 'delivery_result' || !previous && effect.status === 'completed'
        && feedback.type === 'outcome_unknown'
        && (transport && delivery?.outcome === 'unknown' || feedback.data?.executionEnded === true
          || Boolean((durableMatch.requestedAction as Record<string, unknown> | undefined)?.movementUpdate));
      store.deliverActionResult(
        effect.executionId,
        feedback.actionId,
        {
          eventId: feedback.id,
          kind: previous?.kind ?? (deliveryOnly ? 'delivery_result' : 'physical_result'),
          actionId: feedback.actionId,
          ...(durableMatch.workItemId ? { workItemId: durableMatch.workItemId } : {}),
          ...(previous?.parentEventId ? { parentEventId: previous.parentEventId } : {}),
          payload: { feedback, action: durableMatch.requestedAction ?? { id: feedback.actionId } },
        },
        feedback.type === 'outcome_unknown',
        ['rejected', 'expired', 'cancelled'].includes(feedback.type),
        undefined,
        { deliveryOnly, executionEnded: environmentActionHasEnded(feedback) },
      );
    } finally {
      store.close();
    }
  }
  const requested = durableMatch.requestedAction ?? {};
  const timing = mergeEnvironmentActionTiming(
    requested.timing,
    feedback.data?.actionTiming,
    { coreFeedbackReceivedAt: new Date().toISOString() },
  );
  const status = feedback.type === 'cancelled' ? 'cancelled'
    : feedback.type === 'expired' ? 'expired'
      : feedback.type === 'failed' ? 'failed'
        : feedback.type === 'rejected' ? 'rejected' : 'accepted';
  return {
    action: {
      id: feedback.actionId,
      type: requested.type ?? 'requestMotion',
      createdAt: feedback.timestamp,
      ...requested,
      ...(durableMatch.sessionId ? { sessionId: durableMatch.sessionId } : {}),
      ...(durableMatch.workItemId ? { workItemId: durableMatch.workItemId } : {}),
      executionId: durableMatch.executionId,
      effectId: durableMatch.effectId,
      status,
      completedAt: feedback.timestamp,
      result: feedback,
      correlationId: durableMatch.executionId,
      timing,
      metadata: {
        ...(requested.metadata ?? {}),
        actionStageDurations: environmentActionStageDurations(timing),
      },
    },
    feedback,
    username: durableMatch.username,
    commandSource: durableMatch.commandSource,
  };
}

function parseEpochNumber(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && /^\d+$/.test(raw.trim())) return Number(raw.trim());
  return undefined;
}

function extractObservationSourceIdentity(
  observation: EnvironmentObservation | undefined,
): { gatewayInstance?: string; robotId?: string; epoch?: number } {
  if (!observation) return {};
  const state = observation.state;
  const body = isRecord(state?.body) ? state.body : null;
  const bodyEvent = isRecord(state?.bodyEvent) ? state.bodyEvent : null;
  const movement = isRecord(state?.activeMovementUpdates) ? state.activeMovementUpdates : null;
  const visualMeta = isRecord(observation.visual?.metadata) ? observation.visual.metadata : null;
  const firstFeedbackData = isRecord(observation.feedback?.[0]?.data) ? observation.feedback[0].data : null;

  const robotId = [body?.robotId, movement?.robotId, bodyEvent?.robot_id, visualMeta?.robotId, firstFeedbackData?.robotId]
    .find((v): v is string => typeof v === 'string' && v.trim().length > 0)?.trim();
  const gateway = isRecord(state?.gateway) ? state.gateway : null;
  const robots = isRecord(gateway?.robots) ? gateway.robots : null;
  const selectedRobot = robotId ? getOwnRecordValue(robots, robotId) : undefined;
  const robotRecord = isRecord(selectedRobot) ? selectedRobot : null;
  const epoch = parseEpochNumber(robotRecord?.epoch)
    ?? parseEpochNumber(movement?.epoch)
    ?? parseEpochNumber(bodyEvent?.epoch)
    ?? parseEpochNumber(visualMeta?.epoch)
    ?? parseEpochNumber(firstFeedbackData?.epoch);
  const gatewayInstance = [movement?.gatewayInstance, visualMeta?.gatewayInstance]
    .find((v): v is string => typeof v === 'string' && v.trim().length > 0)?.trim();

  return {
    ...(gatewayInstance ? { gatewayInstance } : {}),
    ...(robotId ? { robotId } : {}),
    ...(epoch !== undefined ? { epoch } : {}),
  };
}

export function monotonicIsoTimestamp(
  existingIso: string | undefined,
  candidateIso: string | undefined,
  fallbackIso: string,
): string {
  const nowMs = Date.parse(fallbackIso);
  const rawExistingMs = existingIso ? Date.parse(existingIso) : NaN;
  const existingMs = Number.isFinite(rawExistingMs) && Number.isFinite(nowMs) && rawExistingMs > nowMs + 100
    ? nowMs
    : rawExistingMs;
  const cappedExistingIso = existingMs !== rawExistingMs ? fallbackIso : existingIso;
  const candidateMs = candidateIso ? Date.parse(candidateIso) : NaN;
  if (Number.isFinite(existingMs) && Number.isFinite(candidateMs)) {
    return candidateMs >= existingMs ? candidateIso! : cappedExistingIso!;
  }
  if (Number.isFinite(existingMs)) return cappedExistingIso!;
  if (Number.isFinite(candidateMs)) return candidateIso!;
  return fallbackIso;
}

export function compareVisualTimestampsDesc(
  left: Pick<EnvironmentVisualFrame, 'timestamp'>,
  right: Pick<EnvironmentVisualFrame, 'timestamp'>,
): number {
  const leftMs = left.timestamp ? Date.parse(left.timestamp) : NaN;
  const rightMs = right.timestamp ? Date.parse(right.timestamp) : NaN;
  if (Number.isFinite(leftMs) && Number.isFinite(rightMs) && rightMs !== leftMs) {
    return rightMs - leftMs;
  }
  return (right.timestamp ?? '').localeCompare(left.timestamp ?? '');
}

function effectiveIncomingTimestampMs(observation: EnvironmentObservation, causalFloorIso?: string): number {
  const candidates = [observation.timestamp, causalFloorIso];
  const state = observation.state;
  if (isRecord(state?.perception) && typeof state.perception.observedAt === 'string') {
    candidates.push(state.perception.observedAt);
  }
  if (isRecord(state?.locomotionMeasurement)) {
    for (const value of Object.values(state.locomotionMeasurement)) {
      if (isRecord(value) && typeof value.observedAt === 'string') candidates.push(value.observedAt);
    }
  }
  let best = NaN;
  for (const iso of candidates) {
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && (!Number.isFinite(best) || ms > best)) best = ms;
  }
  return best;
}

function hasReplayableObservationIdentity(observation: EnvironmentObservation): boolean {
  const meta = observation.metadata;
  return Boolean(
    observation.id
    || observation.feedback?.length
    || observation.visual
    || observation.visuals?.length
    || observation.text?.length
    || meta?.actionId
    || meta?.audioUtteranceId
    || meta?.perceptionEvent
    || meta?.observationTiming
    || observation.state?.bodyEvent,
  );
}

export function isObservationSupersededByExisting(
  existingObservation: EnvironmentObservation | undefined,
  incomingObservation: EnvironmentObservation,
  causalFloorIso?: string,
): boolean {
  if (!existingObservation) return false;
  if (
    existingObservation.environmentId !== incomingObservation.environmentId
    || existingObservation.adapter !== incomingObservation.adapter
  ) {
    return false;
  }
  if (!hasReplayableObservationIdentity(incomingObservation)) return false;
  const existingSource = extractObservationSourceIdentity(existingObservation);
  const incomingSource = extractObservationSourceIdentity(incomingObservation);
  if (
    existingSource.robotId
    && incomingSource.robotId === existingSource.robotId
    && existingSource.gatewayInstance
    && incomingSource.gatewayInstance === existingSource.gatewayInstance
    && existingSource.epoch !== undefined
    && incomingSource.epoch !== undefined
    && incomingSource.epoch < existingSource.epoch
  ) {
    return true;
  }
  const nowMs = Date.now();
  const existingMs = Date.parse(existingObservation.timestamp);
  if (Number.isFinite(existingMs) && existingMs > nowMs + 100) return false;
  const incomingMs = effectiveIncomingTimestampMs(incomingObservation, causalFloorIso);
  if (Number.isFinite(existingMs) && Number.isFinite(incomingMs) && incomingMs < existingMs) {
    return true;
  }
  if (existingSource.gatewayInstance) {
    const replacement = isRecord(incomingObservation.feedback?.[0]?.data?.sessionReplacement)
      ? incomingObservation.feedback[0].data.sessionReplacement
      : null;
    const previous = isRecord(replacement?.previous) ? replacement.previous : null;
    if (
      typeof previous?.gatewayInstance === 'string'
      && previous.gatewayInstance.trim()
      && previous.gatewayInstance.trim() !== existingSource.gatewayInstance
      && (!Number.isFinite(incomingMs) || !Number.isFinite(existingMs) || incomingMs <= existingMs)
    ) {
      return true;
    }
  }
  return false;
}

export function hasPrunableOtherSessions(
  state: EnvironmentBridgeState,
  protectedSessionId: string,
  replacedMatch: { environmentId: string; adapter: string },
  nowMs = Date.now(),
): boolean {
  const otherEntries = Object.entries(state.sessions).filter(([id]) => id !== protectedSessionId);
  if (otherEntries.length === 0) return false;
  const activeTaskSessions = new Set(
    getQueueManager().getAllTasks()
      .filter(task => ['queued', 'leased', 'waiting'].includes(task.state) && typeof task.input.sessionId === 'string')
      .map(task => String(task.input.sessionId)),
  );
  for (const [otherId, other] of otherEntries) {
    const isReplaced = other.environmentId === replacedMatch.environmentId && other.adapter === replacedMatch.adapter;
    const isStale = nowMs - sessionLastSeenMs(other) > STALE_AFTER_MS;
    if (!isReplaced && !isStale) continue;
    const hasDepthDemands = Boolean(other.depthDemands && Object.keys(other.depthDemands).length > 0);
    if (hasDepthDemands || activeTaskSessions.has(otherId) || getEnvironmentActionSubscriberCount(otherId) > 0) {
      continue;
    }
    return true;
  }
  return false;
}

const EXTERNAL_RECEIPT_COALESCE_WINDOW_MS = 50;
const MAX_REPORTED_EXTERNAL_RECEIPT_KEYS = 1024;
const MAX_LOGGED_EXTERNAL_RECEIPT_PREVIEW = 8;

const seenExternalReceiptKeys = new Set<string>();
const pendingExternalReceiptsBySession = new Map<string, {
  actionIds: string[];
  timer: ReturnType<typeof setTimeout>;
}>();

function rememberExternalReceiptKey(key: string): boolean {
  if (seenExternalReceiptKeys.has(key)) return false;
  seenExternalReceiptKeys.add(key);
  while (seenExternalReceiptKeys.size > MAX_REPORTED_EXTERNAL_RECEIPT_KEYS) {
    const oldest = seenExternalReceiptKeys.values().next().value;
    if (oldest === undefined) break;
    seenExternalReceiptKeys.delete(oldest);
  }
  return true;
}

function flushSessionExternalReceiptDiagnostics(sessionId: string): void {
  const pending = pendingExternalReceiptsBySession.get(sessionId);
  if (!pending) return;
  clearTimeout(pending.timer);
  pendingExternalReceiptsBySession.delete(sessionId);
  const { actionIds } = pending;
  if (actionIds.length === 0) return;
  const preview = actionIds.slice(0, MAX_LOGGED_EXTERNAL_RECEIPT_PREVIEW).join(', ');
  const suffix = actionIds.length > MAX_LOGGED_EXTERNAL_RECEIPT_PREVIEW
    ? ` (+${actionIds.length - MAX_LOGGED_EXTERNAL_RECEIPT_PREVIEW} more)`
    : '';
  const countLabel = actionIds.length > 1 ? ` (${actionIds.length})` : '';
  console.warn(
    `[Environment Bridge] Ignoring unmatched external action receipt(s)${countLabel} on session ${sessionId}: ${preview}${suffix}`,
  );
  audit({
    level: 'warn',
    category: 'action',
    event: 'unmatched_environment_action_receipt_ignored',
    actor: 'environment-bridge',
    details: { sessionId, count: actionIds.length, actionIds },
  });
}

export function flushExternalActionReceiptDiagnostics(): void {
  for (const sessionId of [...pendingExternalReceiptsBySession.keys()]) {
    flushSessionExternalReceiptDiagnostics(sessionId);
  }
}

export function recordExternalActionReceiptsIgnored(sessionId: string, actionIds: readonly string[]): void {
  const freshIds = actionIds.filter(actionId => rememberExternalReceiptKey(`${sessionId}\n${actionId}`));
  if (freshIds.length === 0) return;
  const existing = pendingExternalReceiptsBySession.get(sessionId);
  if (existing) {
    existing.actionIds.push(...freshIds);
    return;
  }
  const timer = setTimeout(() => {
    flushSessionExternalReceiptDiagnostics(sessionId);
  }, EXTERNAL_RECEIPT_COALESCE_WINDOW_MS);
  timer.unref?.();
  pendingExternalReceiptsBySession.set(sessionId, { actionIds: freshIds, timer });
}

function classifyObservationFeedbackCognition(
  observation: EnvironmentObservation,
  explicitActionId?: unknown,
  username?: string,
): { needsCognition: boolean; externalActionIds: string[] } {
  if (!observation.feedback?.length) return { needsCognition: false, externalActionIds: [] };
  if (isRecord(observation.metadata?.robotObserver)) return { needsCognition: true, externalActionIds: [] };
  const actionIds = new Set<string>();
  if (typeof explicitActionId === 'string' && explicitActionId.trim()) actionIds.add(explicitActionId.trim());
  for (const item of observation.feedback) {
    if (typeof item?.actionId === 'string' && item.actionId.trim()) actionIds.add(item.actionId.trim());
  }
  if (actionIds.size === 0) return { needsCognition: true, externalActionIds: [] };
  const queueManager = getQueueManager();
  const externalActionIds: string[] = [];
  let needsCognition = false;
  for (const candidateActionId of actionIds) {
    const parentWork = queueManager.findTask(task => task.type === 'environment_command'
      && (task.input.id === candidateActionId || (!task.input.id && task.id === candidateActionId)));
    if (parentWork) {
      if (parentWork.durable || (isRecord(parentWork.input?.metadata) && isRecord(parentWork.input.metadata.robotObserver))) {
        needsCognition = true;
      }
      continue;
    }
    if (username) {
      const durableMatch = lookupDurableActionDispatch(username, candidateActionId);
      if (durableMatch) {
        if (durableMatch.executionActive || Boolean(durableMatch.robotObserver)) needsCognition = true;
        continue;
      }
    }
    externalActionIds.push(candidateActionId);
  }
  return { needsCognition, externalActionIds };
}

export function classifyEnvironmentObservationCognition(
  observation: EnvironmentObservation,
  username?: string,
): { needsCognition: boolean; externalActionIds: string[] } {
  const hasText = observation.text?.some(event => event.text.trim().length > 0) === true;
  const hasVisual = Boolean(observation.visual) || Boolean(observation.visuals?.length);
  const hasFeedback = Boolean(observation.feedback?.length);
  const actionId = observation.metadata?.actionId ?? observation.visual?.metadata?.actionId;
  if (observation.metadata?.audioUtteranceId && !hasText && !hasFeedback && !actionId) {
    return { needsCognition: false, externalActionIds: [] };
  }
  const feedbackClassification = classifyObservationFeedbackCognition(observation, actionId, username);
  const perceptionEvent = observation.metadata?.perceptionEvent;
  const bodyEvent = observation.state?.bodyEvent as { data?: { kind?: unknown } } | undefined;
  const feedbackHealth = perceptionEvent === 'body_event'
    && (bodyEvent?.data?.kind === 'servo_feedback_fault' || bodyEvent?.data?.kind === 'servo_feedback_restored');
  const hasPerceptionMetadata = Boolean(perceptionEvent) && !feedbackHealth;
  return {
    needsCognition: Boolean(hasText || hasVisual || feedbackClassification.needsCognition || hasPerceptionMetadata),
    externalActionIds: feedbackClassification.externalActionIds,
  };
}
