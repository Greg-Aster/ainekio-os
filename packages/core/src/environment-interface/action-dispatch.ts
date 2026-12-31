import { randomUUID } from 'node:crypto';
import { isProfileLockedError } from '../profiles/profile-sync.js';
import { getQueueManager } from '../queue/unified-queue-manager.js';
import type { QueuedTask, TaskInput } from '../queue/types.js';
import { openExecutionStore } from '../durable-execution/storage.js';
import type { ExecutionStore } from '../durable-execution/store.js';
import {
  executionWorkInput,
  reconcileTerminatedExecutionWork,
  relayExecutionOutbox,
} from '../durable-execution/coordinator-outbox.js';
import type {
  EnvironmentAction,
  EnvironmentActionQueueOptions,
  EnvironmentActionType,
  EnvironmentCommandWork,
  EnvironmentFeedback,
} from './types.js';
import { environmentActionHasEnded } from './types.js';
import { normalizeActionCoarticulation } from './coarticulation.js';
import { describeMotionDsl, describeMotionIntent, normalizeMotionIntent } from './posture-intent.js';
import {
  environmentActionStageDurations,
  mergeEnvironmentActionTiming,
} from './timing.js';
import { clearEnvironmentBridgeDiagnosticMedia } from './diagnostics.js';
import {
  assertSafeKey,
  commandStatus,
  getOwnRecordValue,
  getProfileLockReason,
  isRecord,
  normalizeOriginatingInstruction,
  peekEnvironmentBridgeState,
  sessionStatus,
} from './bridge-state-persistence.js';
import {
  getEnvironmentActionSubscriberCount,
  notifyEnvironmentActionSubscribers,
} from './command-stream-bus.js';
import { getLatestEnvironmentObservation } from './session-presence.js';
import {
  recordFallbackDurableActionResult,
  type RecordedEnvironmentActionResult,
} from './receipt-correlation.js';

export type { RecordedEnvironmentActionResult } from './receipt-correlation.js';

const DEFAULT_MAX_ACTION_DURATION_MS = 1_500;
const ACTION_TYPES = new Set<EnvironmentActionType>([
  'move', 'look', 'jump', 'interact', 'stop', 'captureImage', 'requestMotion', 'faceExpression', 'speak', 'sendText',
]);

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
  if (action.intent !== undefined && action.type !== 'requestMotion') {
    throw new Error('Environment motion intent is only valid for requestMotion actions');
  }
  if (action.dsl !== undefined && action.type !== 'requestMotion') {
    throw new Error('Environment motion dsl is only valid for requestMotion actions');
  }
  if (action.dsl !== undefined && typeof action.dsl !== 'string') {
    throw new Error('Environment requestMotion dsl must be a string');
  }
  const normalizedDsl = action.type === 'requestMotion' && typeof action.dsl === 'string' && action.dsl.trim()
    ? action.dsl.trim()
    : undefined;
  const normalizedIntent = action.intent !== undefined && !normalizedDsl
    ? normalizeMotionIntent(action.intent)
    : undefined;
  if (action.intent !== undefined && !normalizedDsl && !normalizedIntent) {
    throw new Error('Environment requestMotion intent requires a preset or attitude offset');
  }
  const resolvedMotionDescription = action.type === 'requestMotion'
    ? (action.description?.trim()
      || (normalizedDsl ? describeMotionDsl(normalizedDsl) : '')
      || (normalizedIntent ? describeMotionIntent(normalizedIntent) : ''))
    : undefined;
  if (action.type === 'requestMotion' && !resolvedMotionDescription) {
    throw new Error('Environment requestMotion action requires a description');
  }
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
    const fmt = action.metadata?.speechFormat;
    const klcB64 = action.metadata?.speechKiolecBase64;
    if (options.source !== 'system' || action.metadata?.owner !== 'tts-out'
      || typeof action.speechArtifactId !== 'string' || !/^speech-[a-zA-Z0-9-]{1,96}$/.test(action.speechArtifactId)
      || !Number.isFinite(action.speechDurationMs) || action.speechDurationMs! <= 0
      || (fmt !== undefined && fmt !== 'pcm_s16le' && fmt !== 'kiolec_v2')
      || (fmt === 'kiolec_v2' && (typeof klcB64 !== 'string' || !klcB64 || klcB64.length > 696 || !/^[A-Za-z0-9+/]+=*$/.test(klcB64)))) {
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
  if (
    action.coarticulation !== undefined
    && action.type !== 'requestMotion'
    && action.type !== 'faceExpression'
    && action.type !== 'move'
  ) {
    throw new Error('Environment coarticulation is only valid for requestMotion, faceExpression, and move actions');
  }
  const normalizedCoarticulation = normalizeActionCoarticulation(action.coarticulation);
  const type = action.type;
  return {
    type,
    sessionId,
    ...(type === 'stop' && action.detach !== undefined ? { detach: action.detach } : {}),
    text: action.text?.trim(),
    vector: action.vector,
    direction: action.direction,
    description: type === 'requestMotion' ? resolvedMotionDescription : undefined,
    ...(type === 'requestMotion' && normalizedDsl ? { dsl: normalizedDsl } : {}),
    ...(type === 'requestMotion' && normalizedIntent ? { intent: normalizedIntent } : {}),
    expression: type === 'faceExpression' ? action.expression?.trim() : undefined,
    ...(type === 'faceExpression' ? {
      displayToken: action.displayToken, displayIfToken: action.displayIfToken, displayTimeoutMs: action.displayTimeoutMs,
      displayBackground: action.displayBackground, displayRelease: action.displayRelease,
    } : {}),
    ...(normalizedCoarticulation ? { coarticulation: normalizedCoarticulation } : {}),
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
    .map(task => ({
      cancellationId: `${task.id}:cancel:${task.cancellationRequestedAt}`,
      actionId: task.input.id,
      bodyLease: task.bodyLease,
      executionId: task.durable?.executionId,
      ...(task.durable?.executionId && /speech|interrupted|reactive|emergency|user turn|replaced|barge/i.test(task.cancellationReason ?? '')
        ? { cancelScope: 'execution' }
        : {}),
      reason: task.cancellationReason,
    }));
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

export function recordEnvironmentActionResult(feedback: EnvironmentFeedback): RecordedEnvironmentActionResult | undefined {
  if (!feedback.actionId) return undefined;

  const manager = getQueueManager();
  const task = manager.findTask(candidate => candidate.type === 'environment_command'
    && (candidate.input.id === feedback.actionId || (!candidate.input.id && candidate.id === feedback.actionId)));
  if (!task || task.type !== 'environment_command') {
    return recordFallbackDurableActionResult(feedback);
  }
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
      } else if (feedback.type === 'status') {
        const execution = store.get(effect.executionId);
        if (execution.cancelledAt === null && ['running', 'waiting'].includes(execution.status)
          && !['completed', 'cancelled'].includes(effect.status) && !store.findEvent(effect.executionId, `status:${feedback.id}`)) {
          store.deliverEvent(effect.executionId, { eventId: `status:${feedback.id}`, kind: 'physical_result',
            actionId: feedback.actionId, workItemId: task.id, payload: { feedback, action: task.input } });
        }
      } else {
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
        alreadySettledBeforeCancel = Boolean(effect.status === 'completed' && !previous && !deliveryOnly && !reconcilesEventId
          && feedback.type === 'cancelled' && priorFeedback && priorFeedback.type !== 'outcome_unknown'
          && (priorFeedback.type === 'completed' || priorFeedback.type === 'cancelled'
            || Boolean(task.cancellationRequestedAt) || store.get(effect.executionId).cancelledAt !== null));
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
