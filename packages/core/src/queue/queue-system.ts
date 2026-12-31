import { readRecordedCognitiveMode } from '../graph/cognitive-mode.js';
/**
 * Work coordinator lifecycle facade.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { UnifiedQueueManager, getQueueManager } from './unified-queue-manager.js';
import { ExecutionEngine } from './execution-engine.js';
import { isHumanVoiceObservationTask } from './execution-engine-lifecycle.js';
export { isHumanVoiceObservationTask } from './execution-engine-lifecycle.js';
import { TriggerManager } from './trigger-manager.js';
import { getTriggerConfigService, type TriggerConfigRead } from './trigger-config-service.js';
import type {
  AutonomyMode,
  QueueConfig,
  QueueEvent,
  QueueLifecycleState,
  QueuedTask,
  TaskInput,
} from './types.js';
import { systemPaths } from '../storage/path-builder.js';
import { audit } from '../system/audit.js';
import { eventBus } from '../infrastructure/event-bus/client.js';
import {
  auditRecovery,
  closeQueueDatabase,
  createImmediateSaver,
  loadQueueState,
  persistQueueState,
  shouldRestoreState,
} from './queue-persister.js';
import { isWorkCoordinatorOwner } from './work-coordinator-ownership.js';
import { recoverDurableExecutions } from '../durable-execution/recovery.js';
import {
  getEnvironmentBridgeHooks,
  getForegroundMindHooks,
} from './runtime-hooks.js';
import {
  reconcileTerminatedExecutionWork,
  relayExecutionOutbox,
} from '../durable-execution/coordinator-outbox.js';
import { openExecutionStore } from '../durable-execution/storage.js';
import { resolvePath } from '../storage/storage-client.js';
import { getAuthenticatedRuntimeId, getCurrentlyActiveUser } from '../auth/sessions.js';
import { agentHandlerId, agentTaskType } from './agent-work-catalog.js';
import {
  readSleepRuntimeState,
  reconcileSleepRuntime,
  wakeSleepSession,
} from '../settings/sleep-runtime.js';
import { isAutonomousExecution, isRobotAutonomyWorkItem } from '../robot/robot-operator.js';

interface QueueSystemConfig {
  enabled: boolean;
}

const DEFAULT_CONFIG: QueueSystemConfig = { enabled: true };

function parseQueueConfig(value: unknown): QueueConfig {
  if (!value || typeof value !== 'object') throw new Error('queue.json must contain an object');
  const raw = value as Record<string, any>;
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') {
    throw new Error('queue.json enabled must be a boolean');
  }
  if (!raw.lanes || typeof raw.lanes !== 'object') throw new Error('queue.json lanes are required');
  for (const laneId of ['local-llm', 'vector-index', 'remote-llm'] as const) {
    const lane = raw.lanes[laneId];
    if (!lane || !Number.isInteger(lane.maxConcurrent) || lane.maxConcurrent < 1) {
      throw new Error(`queue.json lanes.${laneId}.maxConcurrent must be a positive integer`);
    }
  }
  const staleTaskTimeoutMs = raw.execution?.staleTaskTimeoutMs;
  if (staleTaskTimeoutMs !== undefined && (!Number.isFinite(staleTaskTimeoutMs) || staleTaskTimeoutMs < 0)) {
    throw new Error('queue.json execution.staleTaskTimeoutMs must be a non-negative number');
  }
  const maxAttempts = raw.execution?.maxAttempts;
  if (maxAttempts !== undefined && (!Number.isInteger(maxAttempts) || maxAttempts < 1)) {
    throw new Error('queue.json execution.maxAttempts must be a positive integer');
  }
  const terminalExecutionRetentionDays = raw.execution?.terminalExecutionRetentionDays ?? 30;
  if (!Number.isInteger(terminalExecutionRetentionDays) || terminalExecutionRetentionDays < 1) {
    throw new Error('queue.json execution.terminalExecutionRetentionDays must be a positive integer');
  }
  return {
    enabled: raw.enabled ?? true,
    lanes: {
      'local-llm': { ...raw.lanes['local-llm'], id: 'local-llm' },
      'vector-index': { ...raw.lanes['vector-index'], id: 'vector-index' },
      'remote-llm': { ...raw.lanes['remote-llm'], id: 'remote-llm' },
    },
    execution: { staleTaskTimeoutMs, maxAttempts, terminalExecutionRetentionDays },
  };
}

export function buildRobotOperatorManualTaskInput(
  agentId: string,
  config: TriggerConfigRead['config']['agents'][string] | undefined,
  username: string,
  args: string[] = [],
): TaskInput & { handler: string } {
  if (!config || config.runtimeOwner !== 'robot-operator') {
    throw new Error(`Agent '${agentId}' is not owned by Robot Operator`);
  }
  if (!config.enabled) throw new Error(`Agent '${agentId}' is disabled in Robot Operator configuration`);
  const cycleId = randomUUID();
  return {
    type: agentTaskType(agentId),
    handler: config.handler,
    resource: config.resource ?? 'local-llm',
    source: 'user',
    username,
    priority: config.priority,
    cognitiveMode: 'environment',
    input: { agentId, args, triggeredBy: 'manual', cycleId },
    correlationId: cycleId,
    maxAttempts: Math.max(1, (config.maxRetries ?? 0) + 1),
    metadata: { producer: 'robot-operator', childAgent: agentId, admission: 'manual' },
  };
}

const PHYSICAL_DISRUPTION_BODY_EVENT_KINDS = new Set(['tipped', 'rapid_movement', 'servo_stall']);

export function isPhysicalDisruptionBodyEventTask(
  input: Pick<TaskInput, 'type' | 'handler' | 'source' | 'input' | 'metadata'>,
): { isPhysicalDisruption: boolean; kind: string; sessionId: string } {
  const none = { isPhysicalDisruption: false, kind: '', sessionId: '' };
  const resolvedHandler = input.handler ?? (input.type === 'environment_observation' ? 'environment.observation' : undefined);
  if (input.type !== 'environment_observation' || resolvedHandler !== 'environment.observation') {
    return none;
  }
  if (input.source === 'autonomy') {
    return none;
  }
  const rawInput = input.input && typeof input.input === 'object'
    ? input.input as Record<string, any>
    : undefined;
  if (!rawInput) {
    return none;
  }
  const producer = input.metadata && typeof input.metadata === 'object'
    ? (input.metadata as Record<string, unknown>).producer
    : undefined;
  if (
    rawInput.triggeredBy === 'robot-autonomy-controller'
    || rawInput.robotOperatorContext?.stimulusAgent === 'robot-autonomy-controller'
    || rawInput.robotOperatorContext?.robotObserver?.triggerSource === 'autonomy'
    || producer === 'robot-autonomy-controller'
  ) {
    return none;
  }
  if (isHumanVoiceObservationTask(input).isHumanVoice) {
    return none;
  }
  const observation = rawInput.observation && typeof rawInput.observation === 'object'
    ? rawInput.observation as Record<string, any>
    : rawInput;
  const perceptionEvent = observation?.metadata && typeof observation.metadata === 'object'
    ? (observation.metadata as Record<string, unknown>).perceptionEvent
    : undefined;
  if (typeof perceptionEvent === 'string' && perceptionEvent.trim() && perceptionEvent !== 'body_event') {
    return none;
  }
  const rawKind = observation?.state?.bodyEvent?.data?.kind;
  const kind = typeof rawKind === 'string' ? rawKind.trim() : '';
  if (!PHYSICAL_DISRUPTION_BODY_EVENT_KINDS.has(kind)) {
    return none;
  }
  const sessionId = typeof observation.sessionId === 'string' && observation.sessionId.trim()
    ? observation.sessionId.trim()
    : '';
  return { isPhysicalDisruption: true, kind, sessionId };
}

function taskExecutionIds(task: QueuedTask): string[] {
  return [...new Set([
    ...(task.graphExecutions ?? []),
    ...(task.durable && task.durable.scope !== 'independent' ? [task.durable.executionId] : []),
    ...(task.handler === 'graph.resume' ? [task.input.executionId] : []),
  ].filter((id): id is string => typeof id === 'string' && Boolean(id)))];
}

function cancelExecutionInQueue(
  queueManager: UnifiedQueueManager,
  username: string,
  executionId: string,
  reason: string,
  onCancelled?: (executionId: string) => void,
): void {
  const store = openExecutionStore(username);
  try {
    const execution = store.get(executionId);
    if (execution.username !== username) throw new Error('Execution belongs to another profile');
    if (!['completed', 'failed', 'cancelled'].includes(execution.status)) {
      store.cancel(executionId, { eventId: `queue-cancel:${executionId}`, kind: 'user_cancelled', payload: { reason } });
    }
    reconcileTerminatedExecutionWork(store, executionId, queueManager);
  } finally { store.close(); }
  for (const task of queueManager.getAllTasks()) {
    if (task.username === username && taskExecutionIds(task).includes(executionId)) queueManager.cancel(task.id, reason);
  }
  getEnvironmentBridgeHooks().reconcileDepthDemands(executionId);
  onCancelled?.(executionId);
}

function resolveEnvironmentObservationTaskSessionId(task: QueuedTask): string {
  const metaSession = typeof task.metadata?.sessionId === 'string' ? task.metadata.sessionId.trim() : '';
  if (metaSession) return metaSession;
  const obsSession = typeof task.input?.observation?.sessionId === 'string' ? task.input.observation.sessionId.trim() : '';
  if (obsSession) return obsSession;
  return typeof task.input?.sessionId === 'string' ? task.input.sessionId.trim() : '';
}

export interface SupersedeEnvironmentExecutionOptions {
  sessionId?: string;
  reason?: string;
  excludeExecutionIds?: readonly string[];
  excludeTaskIds?: readonly string[];
  isBridgeSession?: boolean;
  preserveQueuedHumanVoice?: boolean;
}

export function supersedeActiveEnvironmentExecutionsInQueue(
  queueManager: UnifiedQueueManager,
  username: string,
  options?: SupersedeEnvironmentExecutionOptions,
  onCancelled?: (executionId: string) => void,
): string[] {
  const trimmedUser = typeof username === 'string' ? username.trim() : '';
  if (!trimmedUser || trimmedUser === 'anonymous' || trimmedUser === 'guest') return [];
  const resolved = resolvePath({
    username: trimmedUser,
    category: 'state',
    subcategory: 'sessions',
    relativePath: 'executions.sqlite',
  });
  const hasExecutionsDb = Boolean(
    resolved.success && resolved.path && !resolved.usingFallback && fs.existsSync(resolved.path),
  );

  const effectiveReason = options?.reason?.trim() || 'Superseded by new human turn';
  const excludeSet = new Set(
    (options?.excludeExecutionIds ?? [])
      .filter((id): id is string => typeof id === 'string' && Boolean(id.trim())),
  );
  const excludeTaskSet = new Set(
    (options?.excludeTaskIds ?? [])
      .filter((id): id is string => typeof id === 'string' && Boolean(id.trim())),
  );
  const knownBridgeSessions = new Set(
    getEnvironmentBridgeHooks().summarizeBridgeState().sessions
      .map(session => session.sessionId)
      .filter((id): id is string => typeof id === 'string' && Boolean(id.trim())),
  );
  const requestedSessionId = typeof options?.sessionId === 'string' ? options.sessionId.trim() : '';
  const requestedIsKnownBridgeSession = Boolean(requestedSessionId && knownBridgeSessions.has(requestedSessionId));

  const targetExecutionIds: string[] = [];
  const parkedObjectivesToRecord: Array<{
    objectiveId: string;
    executionId: string;
    objective: string;
    parkedAt: string;
    reason: string;
    sessionId?: string;
    robotId?: string;
  }> = [];

  if (hasExecutionsDb) {
    const store = openExecutionStore(trimmedUser);
    try {
      const activeRecords = store.active(trimmedUser).filter(record =>
        ['running', 'waiting'].includes(record.status) && !excludeSet.has(record.executionId),
      );
      const activeIdSet = new Set(activeRecords.map(record => record.executionId));

      for (const record of activeRecords) {
        const inspected = inspectActiveEnvironmentExecution(store, record, knownBridgeSessions);
        if (inspected.isChildActiveTask) {
          const parentDispatch = store.executionWork(record.executionId);
          const parentId = parentDispatch?.executionId
            || (typeof inspected.entryContext?.parentExecutionId === 'string' ? inspected.entryContext.parentExecutionId.trim() : '');
          if (parentId) {
            const parentRecord = activeIdSet.has(parentId) ? { status: 'running' as const } : store.find(parentId);
            if (parentRecord && ['running', 'waiting'].includes(parentRecord.status)) {
              continue;
            }
          }
        } else {
          if (inspected.isControllerOrCuratorGraph) continue;
          const isAutonomyContemplation = !inspected.isEnvironmentMode && inspected.isAutonomous;
          if (!inspected.isEnvironmentMode && !isAutonomyContemplation) continue;
        }

        if (
          requestedIsKnownBridgeSession
          && inspected.resolvedExecSessionId
          && knownBridgeSessions.has(inspected.resolvedExecSessionId)
          && inspected.resolvedExecSessionId !== requestedSessionId
        ) {
          continue;
        }

        const taskObjective = typeof inspected.existingTask?.objective === 'string' && inspected.existingTask.objective.trim()
          ? inspected.existingTask.objective.trim()
          : '';
        const humanPromptObjective = inspected.isHumanExecution
          && typeof inspected.entryContext?.userMessage === 'string'
          && inspected.entryContext.userMessage.trim()
          ? inspected.entryContext.userMessage.trim()
          : '';
        const objectiveToPark = taskObjective || humanPromptObjective;

        if (objectiveToPark) {
          const rawRobotId = typeof inspected.envObs?.state?.body?.robotId === 'string' && inspected.envObs.state.body.robotId.trim()
            ? inspected.envObs.state.body.robotId.trim()
            : undefined;
          parkedObjectivesToRecord.push({
            objectiveId: (typeof inspected.existingTask?.objectiveId === 'string' && inspected.existingTask.objectiveId.trim())
              ? inspected.existingTask.objectiveId.trim()
              : record.executionId,
            executionId: record.executionId,
            objective: objectiveToPark,
            parkedAt: new Date().toISOString(),
            reason: effectiveReason,
            ...(inspected.resolvedExecSessionId ? { sessionId: inspected.resolvedExecSessionId } : {}),
            ...(rawRobotId ? { robotId: rawRobotId } : {}),
          });
        }

        targetExecutionIds.push(record.executionId);
      }
    } finally {
      store.close();
    }
  }

  for (const parked of parkedObjectivesToRecord) {
    getForegroundMindHooks().recordParkedObjective(trimmedUser, parked);
  }

  const cancelledIds: string[] = [];
  const cancelledSet = new Set<string>();
  for (const executionId of targetExecutionIds) {
    try {
      cancelExecutionInQueue(queueManager, trimmedUser, executionId, effectiveReason, onCancelled);
      cancelledIds.push(executionId);
      cancelledSet.add(executionId);
    } catch (error) {
      console.error(`[QueueSystem] Failed to supersede active environment execution ${executionId}:`, error);
    }
  }

  for (const task of queueManager.getAllTasks()) {
    if (excludeTaskSet.has(task.id)) continue;
    if (task.username !== trimmedUser) continue;
    if (['completed', 'failed', 'cancelled', 'expired'].includes(task.state)) continue;
    if (task.type === 'environment_command' || task.handler === 'environment.visual-read') continue;
    if (task.input?.sleepWorkflow || task.type === 'sleep_workflow') continue;

    if (task.source === 'autonomy') {
      if (isRobotAutonomyWorkItem(task)) continue;
      const spawnedByRobotAutonomy = (
        task.metadata?.producer === 'robot-autonomy-controller'
        || task.metadata?.requestedBy === 'robot-autonomy-controller'
        || task.input?.triggeredBy === 'robot-autonomy-controller'
        || task.input?.triggeredBy === 'agent-follow-on'
      );
      if (!spawnedByRobotAutonomy) continue;
    } else if (
      task.source === 'environment'
      && task.type === 'environment_observation'
      && (task.handler ?? 'environment.observation') === 'environment.observation'
    ) {
      if (options?.preserveQueuedHumanVoice && isHumanVoiceObservationTask(task).isHumanVoice) continue;
      if (task.state === 'leased' && taskExecutionIds(task).some(execId => excludeSet.has(execId))) continue;
      const taskSessionId = resolveEnvironmentObservationTaskSessionId(task);
      if (
        requestedSessionId
        && taskSessionId
        && taskSessionId !== requestedSessionId
        && (options?.isBridgeSession === true || (requestedIsKnownBridgeSession && knownBridgeSessions.has(taskSessionId)))
      ) {
        continue;
      }
    } else {
      continue;
    }

    if (hasExecutionsDb) {
      for (const execId of taskExecutionIds(task)) {
        if (excludeSet.has(execId) || cancelledSet.has(execId)) continue;
        try {
          cancelExecutionInQueue(queueManager, trimmedUser, execId, effectiveReason, onCancelled);
          cancelledIds.push(execId);
          cancelledSet.add(execId);
        } catch (error) {
          console.error(`[QueueSystem] Failed to cancel superseded execution ${execId} for task ${task.id}:`, error);
        }
      }
    }
    queueManager.cancel(task.id, effectiveReason);
  }
  return cancelledIds;
}

function inspectActiveEnvironmentExecution(
  store: ReturnType<typeof openExecutionStore>,
  record: ReturnType<ReturnType<typeof openExecutionStore>['active']>[number],
  knownBridgeSessions: ReadonlySet<string>,
) {
  const entry = store.entryOrNull(record.executionId) as Record<string, any> | null;
  const entryGraph = entry?.graph && typeof entry.graph === 'object' ? entry.graph as Record<string, any> : null;
  const entryContext = entry?.context && typeof entry.context === 'object' ? entry.context as Record<string, any> : null;
  const graphNodeVersions = entryGraph?.nodeVersions && typeof entryGraph.nodeVersions === 'object'
    ? entryGraph.nodeVersions as Record<string, unknown>
    : null;
  const defNodeVersions = record.definition?.nodeVersions && typeof record.definition.nodeVersions === 'object'
    ? record.definition.nodeVersions as Record<string, unknown>
    : null;
  const isDirectReasoningLoop = record.executionKind === 'reasoning_turn' || record.executionKind === 'embodied_loop';
  const hasEnvironmentLoopNodes = Boolean(
    isDirectReasoningLoop
    || (graphNodeVersions && ('environment_event_request' in graphNodeVersions || 'embodied_tool_wait' in graphNodeVersions))
    || (defNodeVersions && ('environment_event_request' in defNodeVersions || 'embodied_tool_wait' in defNodeVersions)),
  );
  const isChildActiveTask = (
    record.executionKind === 'active_task'
    || entryGraph?.cognitiveMode === 'robot-active-task'
    || entryContext?.cognitiveMode === 'robot-active-task'
    || record.definition?.graphId === 'Robot Active Task Mode'
    || (
      Boolean(defNodeVersions && ('environment_active_task_step' in defNodeVersions || 'environment_active_task_wait' in defNodeVersions))
      && !hasEnvironmentLoopNodes
    )
  );
  const isControllerOrCuratorGraph = !hasEnvironmentLoopNodes && [
    'Active Operator',
    'robot-autonomy-controller',
    'Environment Training Curator',
    'Big Brother Tool Workflow',
  ].includes(record.definition?.graphId ?? '');
  const isEnvironmentMode = (
    entryGraph?.cognitiveMode === 'environment'
    || entryContext?.cognitiveMode === 'environment'
    || hasEnvironmentLoopNodes
  );
  const existingTask = store.task(record.executionId);
  const robotCtx = entryContext?.robotOperatorContext && typeof entryContext.robotOperatorContext === 'object'
    ? entryContext.robotOperatorContext as Record<string, any>
    : null;
  const envObs = entryContext?.environmentObservation && typeof entryContext.environmentObservation === 'object'
    ? entryContext.environmentObservation as Record<string, any>
    : null;
  const resolvedExecSessionId = (typeof robotCtx?.sessionId === 'string' && robotCtx.sessionId.trim() ? robotCtx.sessionId.trim() : '')
    || (typeof envObs?.sessionId === 'string' && envObs.sessionId.trim() ? envObs.sessionId.trim() : '')
    || (typeof existingTask?.personResume?.sessionId === 'string' && existingTask.personResume.sessionId.trim()
      ? existingTask.personResume.sessionId.trim()
      : '')
    || (typeof entryContext?.sessionId === 'string' && knownBridgeSessions.has(entryContext.sessionId.trim())
      ? entryContext.sessionId.trim()
      : '');
  const isAutonomous = Boolean(
    isAutonomousExecution(store, record.executionId)
    || entryContext?.autonomy === true
    || entryContext?.origin === 'autonomy'
    || robotCtx?.stimulusAgent === 'robot-autonomy-controller'
    || robotCtx?.robotObserver?.triggerSource === 'autonomy',
  );
  const hasBodyEventOnlyStimulus = Boolean(
    !isAutonomous
    && entryContext?.origin !== 'human'
    && !(typeof entryContext?.userMessage === 'string' && entryContext.userMessage.trim())
    && envObs?.state?.bodyEvent,
  );
  const isHumanExecution = !isAutonomous && !hasBodyEventOnlyStimulus && (
    entryContext?.origin === 'human'
    || (typeof entryContext?.userMessage === 'string' && Boolean(entryContext.userMessage.trim()))
    || existingTask?.source === 'user'
  );
  return {
    entryContext,
    existingTask,
    envObs,
    isChildActiveTask,
    isControllerOrCuratorGraph,
    isEnvironmentMode,
    resolvedExecSessionId,
    isAutonomous,
    isHumanExecution,
  };
}

/**
 * Delivers a non-emergency `rapid_movement` body event into any active
 * `origin: "human"` Environment Mode execution on the matching session so an
 * in-flight human request is informed via its live event stream instead of
 * being hard-cancelled. Returns the execution IDs that absorbed the event.
 */
export function deliverRapidMovementToActiveHumanExecutions(
  username: string,
  input: Pick<TaskInput, 'type' | 'handler' | 'source' | 'input' | 'metadata'>,
): string[] {
  const trimmedUser = typeof username === 'string' ? username.trim() : '';
  if (!trimmedUser || trimmedUser === 'anonymous' || trimmedUser === 'guest') return [];
  const disruption = isPhysicalDisruptionBodyEventTask(input);
  if (!disruption.isPhysicalDisruption || disruption.kind !== 'rapid_movement') return [];

  const resolved = resolvePath({
    username: trimmedUser,
    category: 'state',
    subcategory: 'sessions',
    relativePath: 'executions.sqlite',
  });
  if (!resolved.success || !resolved.path || resolved.usingFallback || !fs.existsSync(resolved.path)) {
    return [];
  }

  const rawInput = input.input && typeof input.input === 'object'
    ? input.input as Record<string, any>
    : {};
  const observation = rawInput.observation && typeof rawInput.observation === 'object'
    ? rawInput.observation as Record<string, any>
    : rawInput;
  const bodyEvent = observation?.state?.bodyEvent && typeof observation.state.bodyEvent === 'object'
    ? observation.state.bodyEvent as Record<string, unknown>
    : null;
  const rawEventId = typeof bodyEvent?.event_id === 'string' && bodyEvent.event_id.trim()
    ? bodyEvent.event_id.trim()
    : (typeof observation?.id === 'string' && observation.id.trim() ? observation.id.trim() : randomUUID());
  const liveEventId = `body-event:${rawEventId}`;
  const timestamp = typeof observation?.timestamp === 'string' && observation.timestamp.trim()
    ? observation.timestamp.trim()
    : new Date().toISOString();

  const knownBridgeSessions = new Set(
    getEnvironmentBridgeHooks().summarizeBridgeState().sessions
      .map(session => session.sessionId)
      .filter((id): id is string => typeof id === 'string' && Boolean(id.trim())),
  );
  const requestedSessionId = disruption.sessionId;
  const requestedIsKnownBridgeSession = Boolean(requestedSessionId && knownBridgeSessions.has(requestedSessionId));

  const store = openExecutionStore(trimmedUser);
  const deliveredIds: string[] = [];
  try {
    for (const record of store.active(trimmedUser)) {
      if (!['running', 'waiting'].includes(record.status)) continue;
      const inspected = inspectActiveEnvironmentExecution(store, record, knownBridgeSessions);
      if (inspected.isChildActiveTask || !inspected.isEnvironmentMode || !inspected.isHumanExecution) continue;
      if (
        requestedIsKnownBridgeSession
        && inspected.resolvedExecSessionId
        && knownBridgeSessions.has(inspected.resolvedExecSessionId)
        && inspected.resolvedExecSessionId !== requestedSessionId
      ) {
        continue;
      }

      if (!store.findEvent(record.executionId, liveEventId)) {
        store.appendEvent(record.executionId, {
          eventId: liveEventId,
          kind: 'body_event',
          payload: {
            kind: 'rapid_movement',
            ...(bodyEvent ? { bodyEvent } : {}),
            ...(requestedSessionId ? { sessionId: requestedSessionId } : {}),
            timestamp,
          },
        });
      }
      deliveredIds.push(record.executionId);
    }
  } finally {
    store.close();
  }
  return deliveredIds;
}

function applyEnqueueEnvironmentSupersession(
  input: TaskInput,
  supersede: (username: string, options?: SupersedeEnvironmentExecutionOptions) => void,
): void {
  const username = typeof input.username === 'string' ? input.username.trim() : '';
  if (!username || username === 'anonymous' || username === 'guest') return;
  const resolvedHandler = input.handler ?? (input.type === 'user_message' ? 'chat.persona' : undefined);
  if (input.type === 'user_message' && resolvedHandler === 'chat.persona') {
    const rawInput = input.input && typeof input.input === 'object'
      ? input.input as Record<string, any>
      : undefined;
    const chatInput = rawInput?.personaChat && typeof rawInput.personaChat === 'object'
      ? rawInput.personaChat as Record<string, any>
      : undefined;
    const rawMode = typeof chatInput?.mode === 'string'
      ? chatInput.mode
      : (typeof rawInput?.mode === 'string' ? rawInput.mode : undefined);
    const chatMode = rawMode ?? 'conversation';
    let effectiveCognitiveMode = input.cognitiveMode || input.originatingCognitiveMode;
    if (!effectiveCognitiveMode) {
      try {
        effectiveCognitiveMode = readRecordedCognitiveMode(username);
      } catch {
        effectiveCognitiveMode = undefined;
      }
    }
    if (chatMode !== 'inner' && effectiveCognitiveMode === 'environment') {
      const sessionId = typeof chatInput?.sessionId === 'string'
        ? chatInput.sessionId
        : (typeof rawInput?.sessionId === 'string' ? rawInput.sessionId : undefined);
      supersede(username, {
        sessionId,
        reason: 'Superseded by new human turn',
      });
    }
    return;
  }

  const voiceObservation = isHumanVoiceObservationTask(input);
  if (voiceObservation.isHumanVoice) {
    supersede(username, {
      sessionId: voiceObservation.sessionId,
      reason: 'Superseded by newer human voice turn on robot session',
      isBridgeSession: Boolean(voiceObservation.sessionId),
    });
  } else {
    const disruption = isPhysicalDisruptionBodyEventTask(input);
    if (disruption.isPhysicalDisruption) {
      const absorbedByHumanIds = disruption.kind === 'rapid_movement'
        ? deliverRapidMovementToActiveHumanExecutions(username, input)
        : [];
      supersede(username, {
        sessionId: disruption.sessionId || undefined,
        reason: `Interrupted by physical body event (${disruption.kind})`,
        ...(absorbedByHumanIds.length > 0 ? { excludeExecutionIds: absorbedByHumanIds } : {}),
        isBridgeSession: Boolean(disruption.sessionId),
        preserveQueuedHumanVoice: true,
      });
    }
  }
}

export class QueueSystem extends EventEmitter {
  private readonly config: QueueSystemConfig;
  private queueConfig: QueueConfig | null = null;
  private readonly queueManager: UnifiedQueueManager;
  private readonly executionEngine: ExecutionEngine;
  private readonly triggerManager: TriggerManager;
  private readonly triggerConfig = getTriggerConfigService();
  private lifecycle: QueueLifecycleState = 'stopped';
  private initialized = false;
  private started = false;
  private proactiveScheduling = false;
  private lastError?: string;
  private immediateSave?: (changedTaskIds?: ReadonlySet<string>) => void;
  private startPromise: Promise<boolean> | null = null;
  private readonly unsubscribeTriggerConfig: () => void;
  private readonly unsubscribeEventBus: () => void;
  private readonly queueListener: (event: QueueEvent) => void;

  constructor(config: Partial<QueueSystemConfig> = {}) {
    super();
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.queueManager = getQueueManager();
    const runtimeId = getAuthenticatedRuntimeId();
    if (!runtimeId) throw new Error('Work Coordinator must establish its authentication runtime before starting');
    this.queueManager.configureRecovery(runtimeId, () => {
      const user = getCurrentlyActiveUser();
      return user && user.role !== 'guest' ? user.username : null;
    });
    this.executionEngine = new ExecutionEngine({ wakeFallbackMs: 1_000,
      maintain: dispatchReady => recoverDurableExecutions(this.queueManager,
        this.queueConfig?.execution?.terminalExecutionRetentionDays ?? 30, dispatchReady),
      supersedeActiveEnvironmentExecutions: (username, options) =>
        this.supersedeActiveEnvironmentExecutions(username, options),
    }, this.queueManager);
    this.triggerManager = new TriggerManager(this.queueManager);
    this.triggerManager.setHandlerInspector(config => ({
      registered: this.executionEngine.hasHandler(config.handler),
      sourceResolvable: config.handler.startsWith('agent.')
        ? this.executionEngine.isAgentSourceResolvable(config.id)
        : this.executionEngine.hasHandler(config.handler),
    }));
    this.unsubscribeTriggerConfig = this.triggerConfig.subscribe(read => this.applyTriggerConfig(read));
    this.unsubscribeEventBus = eventBus.subscribe(event => this.triggerManager.triggerEvent(event.event, event.data));
    this.queueListener = event => {
      if (event.taskId && ['task_completed', 'task_failed', 'task_cancelled', 'task_expired'].includes(event.type)) {
        const task = this.queueManager.getTask(event.taskId);
        const sleepState = readSleepRuntimeState();
        const sleep = sleepState.currentSession;
        if (sleep) {
          const isSleepTask = event.taskId === sleep.parentTaskId
            || task?.input?.sleepWorkflow?.sessionId === sleep.id
            || task?.type === 'sleep_workflow';
          // Only reconcile on terminal stage events while waking (draining cancelled/waking tasks)
          // or when the parent sleep task itself terminates abnormally. During normal 'sleeping'
          // stage completions/failures, ExecutionEngine.execute() runs advanceSleepWorkflow()
          // right after manager.complete(), so reconciling synchronously inside task_completed
          // would falsely mark the session interrupted before the next stage is enqueued.
          const shouldReconcile = isSleepTask && (
            sleepState.phase === 'waking'
            || (event.taskId === sleep.parentTaskId && event.type !== 'task_completed')
          );
          if (shouldReconcile) {
            reconcileSleepRuntime(this.queueManager.getAllTasks());
          }
        }
        eventBus.emit('core', 'queue.task_terminal', {
          taskId: event.taskId,
          eventType: event.type,
          handler: task?.handler,
          type: task?.type,
          state: task?.state,
          producer: task?.metadata?.producer,
        });
      }
      this.emit('queue', event);
    };
    this.queueManager.addEventListener(this.queueListener);
    this.triggerManager.on('stateChange', event => this.emit('triggerState', event));
  }

  private applyTriggerConfig(read: TriggerConfigRead): void {
    for (const [agentId, config] of Object.entries(read.config.agents)) {
      if (config.lifecycle !== 'service' && config.handler.startsWith('agent.')) {
        this.executionEngine.registerAgentHandler(agentId, config.handler);
      }
    }
    this.triggerManager.applyConfig(read);
  }

  private get configPath(): string {
    return path.join(systemPaths.etc, 'queue.json');
  }

  private setLifecycle(lifecycle: QueueLifecycleState, error?: string): void {
    this.lifecycle = lifecycle;
    this.lastError = error;
    this.emit('lifecycle', { lifecycle, error });
  }

  loadConfig(): boolean {
    try {
      if (!fs.existsSync(this.configPath)) throw new Error(`Queue configuration not found: ${this.configPath}`);
      this.queueConfig = parseQueueConfig(JSON.parse(fs.readFileSync(this.configPath, 'utf8')));
      this.queueManager.configure(this.queueConfig);
      audit({
        level: 'info',
        category: 'system',
        event: 'queue_config_loaded',
        actor: 'queue_system',
        details: { enabled: this.queueConfig.enabled },
      });
      return true;
    } catch (error) {
      this.queueConfig = null;
      this.setLifecycle('degraded', (error as Error).message);
      console.error('[QueueSystem] Invalid queue configuration:', error);
      return false;
    }
  }

  initialize(): boolean {
    if (this.initialized) return true;
    if (!this.loadConfig()) return false;

    try {
      try {
        this.triggerConfig.load(true);
      } catch (error) {
        this.triggerManager.markConfigError(error);
        audit({
          level: 'error',
          category: 'system',
          event: 'trigger_config_load_failed',
          actor: 'queue_system',
          details: { error: (error as Error).message },
        });
      }
      if (shouldRestoreState()) {
        const state = loadQueueState();
        if (state) {
          this.queueManager.importState(state);
          const restoredTasks = this.queueManager.getAllTasks();
          auditRecovery(
            restoredTasks.length,
            restoredTasks.find(task => task.error?.code === 'restart_recovery')?.id,
          );
          persistQueueState(this.queueManager.exportState());
        }
      }
      reconcileSleepRuntime(this.queueManager.getAllTasks());

      this.immediateSave = createImmediateSaver(() => this.queueManager.exportState());
      this.queueManager.setOnQueueChange(changedTaskIds => {
        try {
          this.immediateSave!(changedTaskIds);
        } catch (error) {
          this.setLifecycle('degraded', (error as Error).message);
          throw error;
        }
        if (this.lifecycle === 'degraded' && this.started) {
          this.setLifecycle(this.queueManager.isPaused() ? 'paused' : 'running');
        }
        this.emit('stateChange', this.getState());
      });
      this.initialized = true;
      audit({ level: 'info', category: 'system', event: 'queue_system_initialized', actor: 'queue_system' });
      return true;
    } catch (error) {
      this.setLifecycle('degraded', (error as Error).message);
      console.error('[QueueSystem] Initialization failed:', error);
      return false;
    }
  }

  async start(): Promise<boolean> {
    if (this.lifecycle === 'running' || this.lifecycle === 'paused') return true;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.startInternal();
    try {
      return await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  private async startInternal(): Promise<boolean> {
    this.setLifecycle('starting');
    if (!this.initialize()) return false;
    if (!this.config.enabled || this.queueConfig?.enabled === false) {
      this.setLifecycle('stopped');
      return false;
    }
    try {
      // Startup restores only the system ledger. Profile recovery stays dormant
      // until authentication selects a storage-ready user in this server lifetime.
      this.executionEngine.start();
      this.triggerManager.start();
      this.started = true;
      this.setLifecycle('running');
      audit({ level: 'info', category: 'system', event: 'queue_system_started', actor: 'queue_system' });
      this.emit('started');
      return true;
    } catch (error) {
      this.started = false;
      this.setLifecycle('degraded', (error as Error).message);
      this.emit('error', { error });
      return false;
    }
  }

  async stop(): Promise<boolean> {
    if (this.lifecycle === 'stopped') return true;
    this.started = false;
    this.setLifecycle('stopping');
    try {
      this.triggerManager.stop();
      await this.executionEngine.stop();
      this.immediateSave?.();
      this.setLifecycle('stopped');
      audit({ level: 'info', category: 'system', event: 'queue_system_stopped', actor: 'queue_system' });
      this.emit('stopped');
      return true;
    } catch (error) {
      this.setLifecycle('degraded', (error as Error).message);
      this.emit('error', { error });
      return false;
    }
  }

  async dispose(): Promise<boolean> {
    const stopped = await this.stop();
    this.triggerManager.dispose();
    this.executionEngine.dispose();
    this.queueManager.removeEventListener(this.queueListener);
    this.unsubscribeTriggerConfig();
    this.unsubscribeEventBus();
    closeQueueDatabase();
    return stopped;
  }

  setAutonomyMode(mode: AutonomyMode): void {
    this.proactiveScheduling = mode === 'semi' || mode === 'full';
    this.triggerManager.setAutonomyMode(mode);
  }

  pause(): void {
    this.queueManager.pause();
    this.setLifecycle('paused');
  }

  resume(): void {
    this.queueManager.resume();
    this.setLifecycle('running');
  }

  enqueue(input: TaskInput): QueuedTask {
    if (!this.initialize()) {
      throw new Error(this.lastError || 'Work coordinator is not configured');
    }
    applyEnqueueEnvironmentSupersession(input, (username, options) => {
      this.supersedeActiveEnvironmentExecutions(username, options);
    });
    return this.queueManager.enqueue(input);
  }

  triggerAgent(agentId: string, username?: string, args: string[] = []): string | null {
    if (agentId !== 'sleep-workflow') this.recordActivity(username);
    return this.triggerManager.triggerManual(agentId, username, args);
  }

  enqueueFiniteAgent(agentId: string, username: string, args: string[] = []): QueuedTask {
    const handler = agentHandlerId(agentId);
    if (!this.executionEngine.registerAgentHandler(agentId, handler) && !this.executionEngine.hasHandler(handler)) {
      throw new Error(`No maintained executable for agent: ${agentId}`);
    }
    return this.enqueue({
      type: agentTaskType(agentId),
      handler,
      source: 'user',
      username,
      priority: 'normal',
      input: { agentId, args, triggeredBy: 'manual' },
      originatingCognitiveMode: readRecordedCognitiveMode(username),
      metadata: { producer: 'manual-agent-control', agentId },
    });
  }

  enqueueRobotOperatorChild(agentId: string, username: string, args: string[] = []): QueuedTask {
    const config = this.triggerConfig.load(false).config.agents[agentId];
    const input = buildRobotOperatorManualTaskInput(agentId, config, username, args);
    if (!this.executionEngine.hasHandler(input.handler)) {
      throw new Error(`Robot Operator workflow handler is unavailable: ${input.handler}`);
    }

    const task = this.enqueue(input);
    this.recordActivity(username);
    audit({
      level: 'info',
      category: 'action',
      event: 'robot_operator_child_manual_admitted',
      actor: agentId,
      details: { agent: agentId, taskId: task.id, handler: task.handler, requestedBy: username },
    });
    return task;
  }

  recordActivity(username?: string): void {
    this.triggerManager.recordActivity(username);
    const sleep = readSleepRuntimeState().currentSession;
    if (!sleep || !username || sleep.username !== username) return;
    const reason = `User activity resumed for ${username}`;
    for (const task of this.queueManager.getAllTasks()) {
      if (task.id === sleep.parentTaskId || task.input?.sleepWorkflow?.sessionId === sleep.id) {
        this.queueManager.cancel(task.id, reason);
      }
    }
    const hasActiveTasks = this.queueManager.getAllTasks().some(task =>
      task.id === sleep.parentTaskId || task.input?.sleepWorkflow?.sessionId === sleep.id,
    );
    wakeSleepSession(reason, { hasActiveTasks, username });
  }

  getStats() {
    return this.queueManager.getStats();
  }

  getAllTasks(): QueuedTask[] {
    return this.queueManager.getAllTasks();
  }

  /** The queue is a view/control surface for saved executions, not their owner. */
  getExecutions(username: string, terminalHistoryCount?: number) {
    const resolved = resolvePath({ username, category: 'state', subcategory: 'sessions', relativePath: 'executions.sqlite' });
    if (!resolved.success || !resolved.path || resolved.usingFallback) {
      throw new Error(resolved.error || 'Execution storage cannot be resolved');
    }
    if (!fs.existsSync(resolved.path)) return [];
    const store = openExecutionStore(username);
    try {
      return store.summaries(username, terminalHistoryCount);
    } finally { store.close(); }
  }

  /** Deliver explicit operator selection to the existing owner; never dispatch a body action here. */
  async confirmPersonCandidate(username: string, executionId: string, input: { sessionId: string; candidateFrame: string }) {
    const store = openExecutionStore(username);
    try {
      const record = store.get(executionId);
      if (record.username !== username || !['running', 'waiting'].includes(record.status)) {
        throw new Error('Execution is no longer active');
      }
      const selection = store.task(executionId)?.personResume;
      if (!selection || selection.sessionId !== input.sessionId) throw new Error('Execution has no candidate selection for this session');
      const event = store.deliverEvent(executionId, {
        eventId: `single-person-resume:${input.sessionId}:${input.candidateFrame}`,
        kind: 'single_person_resume',
        payload: { executionId, sessionId: input.sessionId, candidateFrame: input.candidateFrame, confirmCandidate: true, resume: true },
      });
      await relayExecutionOutbox(store, executionId, async work => this.enqueue(work));
      return { eventId: event.eventId, status: 'requested' as const };
    } finally { store.close(); }
  }

  private taskExecutions(task: QueuedTask): string[] {
    return taskExecutionIds(task);
  }

  supersedeActiveEnvironmentExecutions(
    username: string,
    options?: SupersedeEnvironmentExecutionOptions,
  ): string[] {
    return supersedeActiveEnvironmentExecutionsInQueue(
      this.queueManager,
      username,
      options,
      executionId => {
        this.emit('queue', { type: 'execution_cancelled', timestamp: new Date().toISOString(), details: { executionId } } satisfies QueueEvent);
      },
    );
  }

  cancelExecution(username: string, executionId: string, reason: string): void {
    cancelExecutionInQueue(this.queueManager, username, executionId, reason, cancelledId => {
      this.emit('queue', { type: 'execution_cancelled', timestamp: new Date().toISOString(), details: { executionId: cancelledId } } satisfies QueueEvent);
    });
  }

  cancelTask(taskId: string, reason: string): QueuedTask | null {
    const task = this.queueManager.getTask(taskId);
    if (!task) return null;
    for (const executionId of this.taskExecutions(task)) {
      try {
        this.cancelExecution(task.username, executionId, reason);
      } catch (error) {
        // Locked, unavailable, or already-retired execution storage must not prevent cancelling the queue item.
        console.error(`[QueueSystem] Failed to cancel execution ${executionId} for task ${taskId}:`, error);
      }
    }
    return this.queueManager.cancel(taskId, reason) ?? this.queueManager.getTask(taskId);
  }

  cancelPending(username: string, reason: string): number {
    const tasks = this.queueManager.getAllTasks();
    const running = new Set(tasks.filter(task => task.state === 'leased').flatMap(task => this.taskExecutions(task)));
    const pending = tasks.filter(task => (task.username === username || task.username === 'system') && ['queued', 'waiting'].includes(task.state)
      && !this.taskExecutions(task).some(id => running.has(id)));
    const executions = this.getExecutions(username).filter(execution => execution.status === 'waiting'
      && !execution.liveWriter && !running.has(execution.executionId));
    for (const execution of executions) this.cancelExecution(username, execution.executionId, reason);
    for (const task of pending) this.cancelTask(task.id, reason);
    return pending.length + executions.length;
  }

  async confirmRobotStopped(taskId: string, confirmedBy: string): Promise<QueuedTask> {
    const task = this.queueManager.getTask(taskId);
    if (!task || task.type !== 'environment_command' || !task.bodyLease || !task.cancellationRequestedAt) {
      throw new Error('Only a robot action awaiting cancellation can be confirmed stopped');
    }
    // The adapter may have settled the action while the confirmation dialog was open.
    const current = this.queueManager.getTask(taskId)!;
    if (!['leased', 'waiting'].includes(current.state)) return current;
    getEnvironmentBridgeHooks().recordActionResult({ id: `owner-stopped:${task.id}`, actionId: task.input.id || task.id,
      timestamp: task.cancellationRequestedAt, type: 'cancelled', message: 'Owner confirmed the robot is stopped',
      data: { producer: 'owner_confirmation', confirmedBy } });
    if (task.durable?.executionId) {
      const store = openExecutionStore(task.username);
      try {
        await relayExecutionOutbox(store, task.durable.executionId, async work => this.enqueue(work));
      } finally {
        store.close();
      }
    }
    return this.queueManager.getTask(taskId) ?? current;
  }

  getState() {
    return {
      lifecycle: this.lifecycle,
      running: this.lifecycle === 'running' || this.lifecycle === 'paused',
      paused: this.lifecycle === 'paused',
      degraded: this.lifecycle === 'degraded',
      error: this.lastError,
      proactiveScheduling: this.proactiveScheduling,
      stats: this.queueManager.getStats(),
      tasks: this.queueManager.getAllTasks(),
      history: this.queueManager.getHistory(),
      handlers: this.executionEngine.getHandlerIds(),
      resourceCapacity: {
        'local-llm': this.queueManager.getLaneStatus('local-llm'),
        'vector-index': this.queueManager.getLaneStatus('vector-index'),
        'remote-llm': this.queueManager.getLaneStatus('remote-llm'),
      },
      nextTriggers: this.triggerManager.getNextTriggers(),
      lastActivity: this.triggerManager.getLastActivity(),
      triggerManager: this.triggerManager.getSnapshot(),
    };
  }

  get queue(): UnifiedQueueManager {
    return this.queueManager;
  }

  get engine(): ExecutionEngine {
    return this.executionEngine;
  }

  get triggers(): TriggerManager {
    return this.triggerManager;
  }

  get triggerConfiguration() {
    return this.triggerConfig;
  }
}

let instance: QueueSystem | null = null;

/**
 * Single enqueue path applying environment supersession whether the full
 * QueueSystem coordinator is started or a standalone UnifiedQueueManager is
 * driving an isolated test harness.
 */
export function enqueueCoordinatorTask(
  input: TaskInput,
  queueManager = getQueueManager(),
): QueuedTask {
  if (instance && instance.queue === queueManager) {
    return instance.enqueue(input);
  }
  applyEnqueueEnvironmentSupersession(input, (username, options) => {
    supersedeActiveEnvironmentExecutionsInQueue(queueManager, username, options);
  });
  return queueManager.enqueue(input);
}

export function getQueueSystem(): QueueSystem {
  if (!instance) instance = new QueueSystem();
  return instance;
}

export async function ensureQueueSystemStarted(): Promise<QueueSystem> {
  if (!isWorkCoordinatorOwner()) {
    throw new Error('This process is not the work-coordinator owner; submit work through the coordinator service endpoint');
  }
  const system = getQueueSystem();
  const started = await system.start();
  if (!started) {
    const state = system.getState();
    throw new Error(state.error || `Work coordinator failed to start (${state.lifecycle})`);
  }
  return system;
}
