import { randomUUID } from 'node:crypto';
import { isProfileLockedError } from '../profiles/profile-sync.js';
import { getQueueManager, type UnifiedQueueManager } from '../queue/unified-queue-manager.js';
import type { QueuedTask } from '../queue/types.js';
import { openExecutionStore } from '../durable-execution/storage.js';
import type { ExecutionStore } from '../durable-execution/store.js';
import { eventBus } from '../infrastructure/event-bus/client.js';
import type {
  EnvironmentBridgeState,
  EnvironmentBridgeTextStreamItem,
} from './types.js';
import { validEnvironmentJpegDataUrl } from './visual-correlation.js';
import {
  applyInspectedTracksToSpatialCuriosity,
  currentEnvironmentPerception,
  normalizeEnvironmentPerception,
} from './perception.js';
import {
  UNSAFE_KEYS,
  assertSafeKey,
  cloneBridgeJson,
  getOwnRecordValue,
  getProfileLockReason,
  isRecord,
  isSafeKey,
  nowIso,
  peekEnvironmentBridgeState,
  readEnvironmentBridgeState,
  registerBridgeStateWriteHook,
  sessionLastSeenMs,
  sessionStatus,
  updateEnvironmentSensorObservation,
  withBridgeStateLock,
  writeEnvironmentBridgeState,
} from './bridge-state-persistence.js';

const MAX_QUEUED_TEXT_STREAM_ITEMS = 64;
const MAX_DELIVERED_TEXT_STREAM_IDS = 128;

type ActionSubscriber = () => void;
type BridgeStateSubscriber = () => void;
const actionSubscribers = new Map<string, Set<ActionSubscriber>>();
const bridgeStateSubscribers = new Set<BridgeStateSubscriber>();
let bridgeStateNotificationPending = false;

export function notifyEnvironmentActionSubscribers(sessionId?: string): void {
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

export function setEnvironmentBridgeEnabled(enabled: boolean): EnvironmentBridgeState {
  const next = withBridgeStateLock(() => {
    const state = readEnvironmentBridgeState();
    state.enabled = enabled;
    return writeEnvironmentBridgeState(state);
  });
  notifyEnvironmentActionSubscribers();
  return next;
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

/**
 * Releases active MoGe-2 `depthDemand` consumers for `executionId` across stationary
 * `Embodied Tool Wait -> Embodied Reasoning Loop` reasoning intervals so secondary-GPU
 * depth inference runs only during active locomotion or explicit depth/point/sector reads.
 */
export function suspendStationaryEnvironmentDepthDemand(sessionId: string, executionId: string): number {
  if (!isSafeKey(sessionId) || !executionId) return 0;
  if (!getEnvironmentActionSubscriberCount(sessionId)) return 0;
  const state = peekEnvironmentBridgeState();
  const session = getOwnRecordValue(state.sessions, sessionId);
  const demands = session?.depthDemands;
  if (!demands) return 0;
  const manager = getQueueManager();
  let released = 0;
  for (const [consumerId, demand] of Object.entries(demands)) {
    if (!isSafeKey(consumerId) || demand.executionId !== executionId) continue;
    const alreadyReleasing = manager.getAllTasks().some(task =>
      task.handler === 'environment.visual-read'
      && task.input.sessionId === sessionId
      && task.input.vision?.operation === 'depthDemand'
      && task.input.vision?.consumerId === consumerId
      && task.input.vision?.enabled === false
      && ['queued', 'leased', 'waiting'].includes(task.state));
    if (alreadyReleasing) continue;
    manager.enqueue({
      type: 'generic',
      handler: 'environment.visual-read',
      resource: `environment-depth-release:${consumerId}`,
      username: demand.username,
      source: 'environment',
      maxAttempts: 1,
      idempotencyKey: `depth-stationary-suspend:${consumerId}:${demand.requestId}`,
      input: { sessionId, vision: { operation: 'depthDemand', consumerId, enabled: false } },
    });
    released += 1;
  }
  return released;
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

registerBridgeStateWriteHook(notifyEnvironmentBridgeStateSubscribers);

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
