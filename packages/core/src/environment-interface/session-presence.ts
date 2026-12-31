import { isBigBrotherModelId, resolveModelForCognitiveMode, type ModelProvider } from '../models/model-resolver.js';
import { isCloudProvider, isRemoteServerProvider } from '../providers/types.js';
import { getActiveBackend, type LocalBackendType } from '../models/llm-backend.js';
import { storageClient } from '../storage/storage-client.js';
import { enqueueCoordinatorTask } from '../queue/queue-system.js';
import { getQueueManager } from '../queue/unified-queue-manager.js';
import type { ResourceLaneId } from '../queue/types.js';
import { openExecutionStore } from '../durable-execution/storage.js';
import { contentHash } from '../durable-execution/store.js';
import { ExecutionConflictError, type NewExecutionEvent } from '../durable-execution/types.js';
import { reconcileSessionEnvironmentMutualExclusion } from './session-execution-mutex.js';
import type {
  EnvironmentAction, EnvironmentActionContext, EnvironmentActionType, EnvironmentBridgeState,
  EnvironmentBridgeSummary, EnvironmentObservation, EnvironmentSessionState, EnvironmentVisualFrame,
} from './types.js';
import { validEnvironmentJpegDataUrl } from './visual-correlation.js';
import {
  immutableEnvironmentVisualFrame, mergeEnvironmentActionTiming, withoutEnvironmentDeliveryTiming,
} from './timing.js';
import { projectCurrentEnvironmentPerception, retainedEnvironmentPerception } from './perception.js';
import { clearEnvironmentBridgeDiagnosticMedia, getEnvironmentBridgeDiagnosticsSnapshot } from './diagnostics.js';
import {
  STALE_AFTER_MS, UNSAFE_KEYS, assertSafeKey, boundedFeedback, cloneBridgeJson, commandStatus,
  environmentBodyEpoch, getOwnRecordValue, isRecord, isSafeKey, normalizeOriginatingInstruction,
  nowIso, peekEnvironmentBridgeState, readEnvironmentBridgeState, sessionLastSeenMs,
  sessionStatus, withBridgeStateLock, writeEnvironmentBridgeState,
} from './bridge-state-persistence.js';
import { getEnvironmentActionSubscriberCount } from './command-stream-bus.js';
import {
  buildFallbackEnvironmentActionContext, compareVisualTimestampsDesc, hasPrunableOtherSessions,
  isObservationSupersededByExisting, lookupDurableActionDispatch, monotonicIsoTimestamp,
} from './receipt-correlation.js';

const LOCAL_BACKEND_PROVIDERS = new Set<LocalBackendType>(['llama-cpp', 'ollama']);

export function isLocalModelProvider(provider: ModelProvider, modelId: string): boolean {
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

function environmentObservationResource(username?: string): ResourceLaneId {
  if (!username || !/^[a-zA-Z0-9_-]+$/.test(username) || username.length > 50) {
    return 'local-llm';
  }
  try {
    if (!storageClient.exists({ username, category: 'config', subcategory: 'etc', relativePath: 'models.json' })) {
      return 'local-llm';
    }
    const resolved = resolveModelForCognitiveMode('environment', 'persona', username);
    return isLocalModelProvider(resolved.provider, resolved.id) ? 'local-llm' : 'remote-llm';
  } catch {
    return 'local-llm';
  }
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
  username?: string | null,
): EnvironmentActionContext | null {
  const actionId = bridgeObservationActionId(observation);
  if (!actionId) return null;
  const task = getQueueManager().findTask(candidate => candidate.type === 'environment_command'
    && (candidate.input.id === actionId || (!candidate.input.id && candidate.id === actionId)));
  if (!task || task.type !== 'environment_command') {
    return buildFallbackEnvironmentActionContext(observation, actionId, username);
  }
  const requested = task.input as Partial<EnvironmentAction>;
  const taskInputMetadata = isRecord(task.input?.metadata) ? task.input.metadata : null;
  const taskMetadata = isRecord(task.metadata) ? task.metadata : null;
  const originatingInstruction = normalizeOriginatingInstruction(taskMetadata?.originatingInstruction);
  const resultFeedback = isRecord(task.result?.feedback) ? task.result.feedback : null;
  const taskFeedbackData = isRecord(resultFeedback?.data) ? resultFeedback.data : null;
  const observationFeedbackData = observation.feedback
    ?.filter(item => item.actionId === actionId).map(item => item.data).filter(isRecord);
  const actionTiming = mergeEnvironmentActionTiming(
    task.input?.timing,
    { queueEnteredAt: task.createdAt, leaseGrantedAt: task.startedAt },
    taskFeedbackData?.actionTiming,
    task.result?.actionTiming,
    ...(observationFeedbackData?.map(data => data.actionTiming) ?? []),
  );
  return {
    actionId,
    status: typeof resultFeedback?.type === 'string' ? resultFeedback.type : commandStatus(task),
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
    ...(resultFeedback ? { result: {
      type: typeof resultFeedback.type === 'string' ? resultFeedback.type : undefined,
      message: typeof resultFeedback.message === 'string' ? resultFeedback.message : undefined,
    } } : {}),
    ...(isRecord(taskInputMetadata?.robotObserver) ? { robotObserver: taskInputMetadata.robotObserver } : {}),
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
  options?: { causalFloorIso?: string },
): { summary: EnvironmentBridgeSummary; observation: EnvironmentObservation } {
  const sessionId = assertSafeKey(observation.sessionId, 'sessionId');
  const contextualObservation = environmentBridgeObservation(cloneBridgeJson(observation));
  const { written, poseAwareObservation, replacedSessions } = withBridgeStateLock(() => {
    const current = peekEnvironmentBridgeState();
    const currentExisting = getOwnRecordValue(current.sessions, sessionId);
    const now = nowIso();
    if (currentExisting && isObservationSupersededByExisting(currentExisting.latestObservation, contextualObservation, options?.causalFloorIso)) {
      const nextLastSeenAt = monotonicIsoTimestamp(currentExisting.lastSeenAt, contextualObservation.timestamp, now);
      const replacedMatch = { environmentId: currentExisting.environmentId, adapter: currentExisting.adapter };
      const poseAware = carryEnvironmentState(contextualObservation, currentExisting.latestObservation);
      if (currentExisting.status === 'connected' && nextLastSeenAt === currentExisting.lastSeenAt && !hasPrunableOtherSessions(current, sessionId, replacedMatch)) {
        return { written: current, poseAwareObservation: poseAware, replacedSessions: [] as string[] };
      }
      const state = readEnvironmentBridgeState();
      const existing = getOwnRecordValue(state.sessions, sessionId)!;
      const session: EnvironmentSessionState = { ...existing, status: 'connected', lastSeenAt: nextLastSeenAt };
      session.connectionRevision = connectionRevision(existing, session);
      const replaced = pruneInactiveSessions(state, session.sessionId, { replacedMatch });
      state.sessions[sessionId] = session;
      return { written: writeEnvironmentBridgeState(state), poseAwareObservation: poseAware, replacedSessions: replaced };
    }

    const state = readEnvironmentBridgeState();
    const existing = getOwnRecordValue(state.sessions, sessionId);
    const poseAware = carryEnvironmentState(contextualObservation, existing?.latestObservation);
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
      .sort(compareVisualTimestampsDesc)[0];
    const session: EnvironmentSessionState = {
      sessionId: poseAware.sessionId,
      environmentId: poseAware.environmentId,
      adapter: poseAware.adapter,
      status: 'connected',
      firstSeenAt: existing?.firstSeenAt ?? poseAware.timestamp ?? now,
      lastSeenAt: monotonicIsoTimestamp(existing?.lastSeenAt, poseAware.timestamp, now),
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
    if (poseAware.feedback?.length) state.feedback = boundedFeedback([...state.feedback, ...poseAware.feedback]);
    return { written: writeEnvironmentBridgeState(state), poseAwareObservation: poseAware, replacedSessions: replaced };
  });
  for (const staleSessionId of replacedSessions) clearEnvironmentBridgeDiagnosticMedia(staleSessionId);
  return { summary: summarizeEnvironmentBridgeState(written), observation: poseAwareObservation };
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

export function publishEnvironmentObservation(
  observation: EnvironmentObservation,
  options: { username: string; graph?: string; ttsGeneration?: number; sourceObservation?: EnvironmentObservation },
): { summary: EnvironmentBridgeSummary; workId: string; executionId?: string } {
  const actionId = bridgeObservationActionId(observation);
  const parentWork = actionId ? getQueueManager().findTask(task => task.type === 'environment_command'
    && (task.input.id === actionId || (!task.input.id && task.id === actionId))) : null;
  if (parentWork && parentWork.input.sessionId !== observation.sessionId) {
    throw new Error('Observation belongs to a different robot session');
  }
  const fallbackDurable = !parentWork && actionId && options.username
    ? lookupDurableActionDispatch(options.username, actionId)
    : null;
  if (fallbackDurable?.sessionId && fallbackDurable.sessionId !== observation.sessionId) {
    throw new Error('Observation belongs to a different robot session');
  }
  const hasUserInput = observation.text?.some(event => event.source === 'player' && event.text?.trim());
  const durableTarget = parentWork?.durable
    ? { username: parentWork.username, executionId: parentWork.durable.executionId, effectId: parentWork.durable.effectId, workItemId: parentWork.id }
    : (fallbackDurable?.executionActive && fallbackDurable.effectId
        ? { username: fallbackDurable.username, executionId: fallbackDurable.executionId, effectId: fallbackDurable.effectId, workItemId: fallbackDurable.workItemId ?? actionId }
        : null);
  if (durableTarget && !hasUserInput) {
    if (durableTarget.username !== options.username) throw new Error('Robot result belongs to a different profile');
    const store = openExecutionStore(durableTarget.username);
    try {
      const effect = store.dispatch(durableTarget.effectId);
      if (effect.actionId !== actionId) throw new Error('Observation does not match the dispatched action');
      let incoming: NewExecutionEvent = {
        eventId: `observation:${observation.sessionId}:${observation.id || observation.timestamp}`,
        kind: 'observation_received', actionId, workItemId: durableTarget.workItemId,
        payload: { environmentObservation: immutableObservation(options.sourceObservation ?? observation), environmentObservationCurrent: true },
      };
      const previous = store.findEvent(durableTarget.executionId, incoming.eventId);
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
      const event = store.deliverEvent(durableTarget.executionId, incoming);
      const recorded = persistEnvironmentObservation(observation, {
        causalFloorIso: parentWork?.createdAt,
      });
      return { summary: recorded.summary, workId: `${durableTarget.executionId}:resume:${event.eventId}`,
        executionId: durableTarget.executionId };
    } finally { store.close(); }
  }
  const recorded = persistEnvironmentObservation(observation);
  const bridgeObservation = recorded.observation;
  const actionContext = getEnvironmentActionContext(bridgeObservation, options.username);
  const hasActionFeedback = Boolean(actionId || bridgeObservation.feedback?.length);
  const hasStimulus = Boolean(
    hasUserInput
    || bridgeObservation.visual
    || bridgeObservation.visuals?.length
    || bridgeObservation.state?.bodyEvent
    || bridgeObservation.metadata?.perceptionEvent
    || isRecord(bridgeObservation.metadata?.robotObserver)
    || isRecord(actionContext?.robotObserver),
  );
  if (hasActionFeedback && !parentWork && !hasStimulus) {
    if (!fallbackDurable) {
      console.warn(`[Environment Bridge] Dropping unmatched action receipt without stimulus: ${actionId ?? bridgeObservation.id ?? bridgeObservation.sessionId}`);
    }
    return { summary: recorded.summary, workId: '' };
  }
  const rawObserver = isRecord(bridgeObservation.metadata?.robotObserver) ? bridgeObservation.metadata.robotObserver
    : isRecord(observation.metadata?.robotObserver) ? observation.metadata.robotObserver
    : isRecord(actionContext?.robotObserver) ? actionContext.robotObserver : null;
  const observerTriggerSource = rawObserver?.triggerSource;
  const isHumanVoiceTurn = Boolean(hasUserInput && observerTriggerSource !== 'autonomy');
  const mutexOutcome = reconcileSessionEnvironmentMutualExclusion(
    bridgeObservation, options.username, isHumanVoiceTurn, observerTriggerSource,
  );
  if (!mutexOutcome.allowEnqueue) {
    return { summary: recorded.summary, workId: '',
      ...(mutexOutcome.absorbedExecutionId ? { executionId: mutexOutcome.absorbedExecutionId } : {}) };
  }
  const work = enqueueCoordinatorTask({
    type: 'environment_observation',
    handler: 'environment.observation',
    resource: environmentObservationResource(options.username),
    source: 'environment',
    priority: isHumanVoiceTurn ? 'critical' : 'high',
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
