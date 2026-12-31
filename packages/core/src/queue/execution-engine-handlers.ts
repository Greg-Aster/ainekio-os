/**
 * Pure work-handler executors and graph-effect summarization for the queue execution engine.
 */

import type { UnifiedQueueManager } from './unified-queue-manager.js';
import type { QueuedTask } from './types.js';
import { getTriggerConfigService } from './trigger-config-service.js';
import { beginSleepWorkflow } from './sleep-workflow.js';
import { withTaskUserContext } from './task-user-context.js';
import { readSystemActivityTimestamp } from '../system/system-activity.js';
import { isWithinSleepWindow, loadSleepConfig } from '../settings/sleep-config.js';
import {
  beginEnvironmentPerceptionCycle,
  loadRobotOperatorConfig,
  parseRobotObserverCycle,
} from '../robot/robot-operator.js';
import { getUserByUsername } from '../auth/users.js';
import { withUserContext } from '../storage/context.js';
import { canWriteMemory } from '../graph/cognitive-mode.js';
import { audit } from '../system/audit.js';
import { inspectEnvironmentObservationStimulus } from './queue-persister.js';
import type { GraphExecutionState } from '../graph/graph-executor.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function completedNodeOutput(
  graphState: GraphExecutionState,
  nodeType: string,
): Record<string, unknown> | null {
  const matches = [...graphState.nodes.values()].filter(node => node.definition?.type === nodeType);
  if (matches.length !== 1 || matches[0].status !== 'completed' || !matches[0].outputs) return null;
  return matches[0].outputs;
}

function compactQueuedEnvironmentAction(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const result: Record<string, unknown> = {};
  for (const key of ['id', 'type', 'description', 'expression', 'direction', 'target', 'status']) {
    if (typeof value[key] === 'string' && value[key].trim()) result[key] = value[key].trim();
  }
  if (typeof value.units === 'number') result.units = value.units;
  return Object.keys(result).length > 0 ? result : null;
}

function compactTaskDecision(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const result: Record<string, unknown> = {};
  for (const key of [
    'outcome',
    'overallObjectiveState',
    'reason',
    'objective',
    'observationSummary',
    'completionEvidence',
    'requiredCompletionBasis',
  ]) {
    if (typeof value[key] === 'string' && value[key].trim()) result[key] = value[key].trim();
  }
  if (typeof value.objectiveComplete === 'boolean') result.objectiveComplete = value.objectiveComplete;
  return Object.keys(result).length > 0 ? result : null;
}

/**
 * Summarize what one Environment graph actually admitted or persisted. This is
 * a receipt for later autonomy context; graph completion itself is not treated
 * as proof that a physical action completed.
 */
export function summarizeEnvironmentGraphEffect(
  graphState: GraphExecutionState,
): Record<string, unknown> {
  const effect: Record<string, unknown> = {};
  const toolWait = completedNodeOutput(graphState, 'embodied_tool_wait');
  const bridge = isRecord(toolWait?.bridgeRecord)
    ? toolWait.bridgeRecord
    : completedNodeOutput(graphState, 'environment_send_action');
  if (bridge) {
    const commands = Array.isArray(bridge.commands)
      ? bridge.commands.map(compactQueuedEnvironmentAction).filter(Boolean)
      : [];
    effect.actionQueue = {
      status: typeof bridge.status === 'string' ? bridge.status : 'unknown',
      reason: typeof bridge.reason === 'string' ? bridge.reason : '',
      queuedCount: typeof bridge.count === 'number' ? bridge.count : commands.length,
      rejectedCount: typeof bridge.rejectedCount === 'number' ? bridge.rejectedCount : 0,
      commands,
    };
  }

  const loopDecision = compactTaskDecision(toolWait?.taskDecision);
  if (loopDecision) effect.objectiveEvaluation = loopDecision;
  const activeTask = completedNodeOutput(graphState, 'environment_active_task');
  if (activeTask?.finished) effect.objectiveEvaluation = compactTaskDecision(activeTask.taskDecision);

  const statusOut = completedNodeOutput(graphState, 'robot_status_out');
  if (statusOut) effect.robotStatusPersisted = statusOut.persisted === true;
  return effect;
}

function configuredSleepTimezone(): string | undefined {
  try {
    return getTriggerConfigService().load().config.globalSettings.timezone;
  } catch {
    return undefined;
  }
}

export type SupersedeActiveEnvironmentExecutions = (
  username: string,
  options?: {
    sessionId?: string;
    reason?: string;
    excludeExecutionIds?: readonly string[];
    excludeTaskIds?: readonly string[];
    isBridgeSession?: boolean;
    preserveQueuedHumanVoice?: boolean;
  },
) => string[];

export async function executeCancelOwnedWork(
  task: QueuedTask,
  queueManager: UnifiedQueueManager,
): Promise<{ requested: boolean }> {
  if (!task.durable) throw new Error('Active task cleanup requires a durable owner');
  const owned = queueManager.findTask(candidate => candidate.username === task.username
    && candidate.durable?.executionId === task.durable!.executionId
    && (typeof task.input.deadlineEffectId === 'string'
      ? candidate.handler === 'environment.active-task-deadline' && candidate.durable?.effectId === task.input.deadlineEffectId
      : typeof task.input.actionId === 'string' && candidate.type === 'environment_command'
        && candidate.input.id === task.input.actionId && candidate.input.sessionId === task.input.sessionId));
  if (!owned) return { requested: false };
  const reason = String(task.input.reason ?? 'Active task deadline superseded');
  const { deliverDurableWorkReceipt } = await import('../durable-execution/work-results.js');
  if (typeof task.input.actionId === 'string') {
    for (const childUpdate of queueManager.getAllTasks()) {
      if (childUpdate.type === 'environment_command'
        && childUpdate.state === 'queued'
        && childUpdate.username === task.username
        && childUpdate.durable?.executionId === task.durable!.executionId
        && childUpdate.input.sessionId === task.input.sessionId
        && childUpdate.input.movementUpdate?.actionId === task.input.actionId) {
        queueManager.cancel(childUpdate.id, 'Parent motion cancellation requested before steering update was sent');
        await deliverDurableWorkReceipt(childUpdate, queueManager);
      }
    }
  }
  queueManager.cancel(owned.id, reason);
  if (owned.handler === 'environment.active-task-deadline' || owned.state === 'cancelled') {
    await deliverDurableWorkReceipt(owned, queueManager);
  }
  // A request receipt never claims that the body action has terminated.
  return { requested: true };
}

export async function executeGraphResume(
  task: QueuedTask,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const { openExecutionStore } = await import('../durable-execution/storage.js');
  const { runGraph } = await import('../graph/graph-runtime.js');
  const { emitConversationLoopActivity } = await import('../infrastructure/conversation-activity.js');
  const executionId = String(task.input.executionId || '');
  const store = openExecutionStore(task.username);
  let entry;
  try { entry = store.entry(executionId); } finally { store.close(); }
  const chatSessionId = typeof entry?.context?.sessionId === 'string' && entry.context.sessionId
    ? entry.context.sessionId
    : undefined;
  return withTaskUserContext(task, async () => {
    try {
      const state = await runGraph({
        graph: entry.graph, context: entry.context, executionId,
        resumeEventId: typeof task.input.eventId === 'string' ? task.input.eventId : undefined,
        signal,
      });
      if (state.status === 'failed') {
        emitConversationLoopActivity(task.username, {
          executionId,
          ...(chatSessionId ? { chatSessionId } : {}),
          active: false,
          phase: 'terminal',
          status: 'failed',
        });
        throw state.error ?? new Error('Resumed workflow failed');
      }
      return { executionId, status: state.status, effect: summarizeEnvironmentGraphEffect(state) };
    } catch (error) {
      emitConversationLoopActivity(task.username, {
        executionId,
        ...(chatSessionId ? { chatSessionId } : {}),
        active: false,
        phase: 'terminal',
        status: signal.aborted ? 'cancelled' : 'failed',
      });
      throw error;
    }
  }, signal);
}

export async function executeVectorAppendEvent(task: QueuedTask): Promise<Record<string, unknown>> {
  const {
    appendEventToIndex,
    MemoryIndexIncompatibleError,
    MemoryIndexUnavailableError,
  } = await import('../memory/vector-index.js');
  try {
    const indexed = await withTaskUserContext(task, () => appendEventToIndex({
      id: task.input.id,
      timestamp: task.input.timestamp,
      content: task.input.content,
      type: task.input.type,
      tags: task.input.tags,
      entities: task.input.entities,
      metadata: task.input.metadata,
      path: task.input.path,
    }, { username: task.username }));
    return { eventId: task.input.id, indexed };
  } catch (error) {
    if (!(error instanceof MemoryIndexUnavailableError)
        && !(error instanceof MemoryIndexIncompatibleError)) {
      throw error;
    }
    const { submitMemoryIndexRefresh } = await import('./work-submission.js');
    const reconciliation = await submitMemoryIndexRefresh({
      username: task.username,
      source: 'system',
      force: error instanceof MemoryIndexIncompatibleError,
      metadata: { producer: 'vector-append-event', reason: error.code },
    });
    return {
      eventId: task.input.id,
      indexed: false,
      reconciliationQueued: true,
      reconciliationTaskId: reconciliation.id,
      reason: error.message,
    };
  }
}

export async function executeVectorSemanticSearch(task: QueuedTask): Promise<any> {
  const { queryIndexWithReconciliation } = await import('../memory/vector-index.js');
  if (task.input.memorySleepCycle === 'latest' && !task.input.sleepSessionId) return [];
  return withTaskUserContext(task, () => queryIndexWithReconciliation(
    task.input.query,
    {
      topK: task.input.limit || 10,
      memoryTypes: task.input.memoryTypes,
      memoryOrder: task.input.memoryOrder,
      memoryTimeRange: task.input.memoryTimeRange,
      currentMemoryId: task.input.currentMemoryId,
      sleepSessionId: task.input.sleepSessionId,
      username: task.username,
      reconciliationSource: task.metadata?.producer || 'vector-semantic-search',
    },
  ));
}

export async function executeEnvironmentObservation(
  task: QueuedTask,
  signal: AbortSignal,
  queueManager: UnifiedQueueManager,
  supersedeActiveEnvironmentExecutions?: SupersedeActiveEnvironmentExecutions,
): Promise<Record<string, unknown>> {
  const observation = task.input.observation ?? task.input;
  const actionContext = isRecord(task.input.actionContext)
    ? task.input.actionContext
    : null;
  const suppliedRobotOperatorContext = isRecord(task.input.robotOperatorContext)
    ? task.input.robotOperatorContext
    : null;
  let robotObserver = parseRobotObserverCycle(
    suppliedRobotOperatorContext?.robotObserver ?? actionContext?.robotObserver,
  );
  if (
    !robotObserver
    && observation?.metadata?.perceptionEvent === 'audio_utterance'
    && typeof observation.metadata.correlationId === 'string'
  ) {
    const config = loadRobotOperatorConfig();
    robotObserver = beginEnvironmentPerceptionCycle(
      observation.metadata.correlationId,
      typeof task.input.graph === 'string'
        ? task.input.graph
        : config.environmentGraph,
    );
  }
  // Autonomous stimulus agents carry the shared Robot Operator graph owner
  // and their runtime instruction with the returned observation.
  const graphName = robotObserver?.graph || task.input.graph;
  if (!graphName || task.username === 'system') {
    return { recorded: true, sessionId: observation.sessionId, graphExecuted: false };
  }

  const stimulusCheck = inspectEnvironmentObservationStimulus(
    task,
    candidateActionId => queueManager.findTask(candidate =>
      candidate.type === 'environment_command'
      && (candidate.input?.id === candidateActionId || (!candidate.input?.id && candidate.id === candidateActionId))),
  );
  if (!robotObserver && stimulusCheck.stimulusFree) {
    console.warn(
      `[Work Coordinator] Ignoring stimulus-free environment.observation ${task.id} (${stimulusCheck.reason ?? 'unknown'}`
      + `${stimulusCheck.actionIds.length > 0 ? `: ${stimulusCheck.actionIds.join(', ')}` : ''})`,
    );
    audit({
      level: 'warn',
      category: 'action',
      event: 'environment_observation_ignored_without_stimulus',
      actor: task.username || 'system',
      details: {
        taskId: task.id,
        sessionId: observation?.sessionId,
        reason: stimulusCheck.reason,
        actionIds: stimulusCheck.actionIds,
      },
    });
    return {
      recorded: true,
      sessionId: observation?.sessionId,
      graphExecuted: false,
      ignoredReason: stimulusCheck.reason,
      actionIds: stimulusCheck.actionIds,
    };
  }

  const [{ loadGraphForMode }, { runGraph }, {
    deliverRapidMovementToActiveHumanExecutions,
    isHumanVoiceObservationTask,
    isPhysicalDisruptionBodyEventTask,
    supersedeActiveEnvironmentExecutionsInQueue,
  }] = await Promise.all([
    import('../graph/graph-streaming.js'),
    import('../graph/graph-runtime.js'),
    import('./queue-system.js'),
  ]);
  const user = getUserByUsername(task.username);
  if (!user) throw new Error(`Environment bridge user not found: ${task.username}`);
  const voiceTurn = isHumanVoiceObservationTask(task);
  const disruption = voiceTurn.isHumanVoice
    ? { isPhysicalDisruption: false, kind: '', sessionId: '' }
    : isPhysicalDisruptionBodyEventTask(task);
  if (voiceTurn.isHumanVoice && user.role !== 'guest') {
    const supersedeOptions = {
      sessionId: voiceTurn.sessionId,
      reason: 'Superseded by newer human voice turn on robot session',
      excludeExecutionIds: task.graphExecutions,
      excludeTaskIds: [task.id],
      isBridgeSession: Boolean(voiceTurn.sessionId),
    };
    if (supersedeActiveEnvironmentExecutions) {
      supersedeActiveEnvironmentExecutions(user.username, supersedeOptions);
    } else {
      supersedeActiveEnvironmentExecutionsInQueue(queueManager, user.username, supersedeOptions);
    }
  } else if (disruption.isPhysicalDisruption && user.role !== 'guest') {
    const absorbedByHumanIds = disruption.kind === 'rapid_movement'
      ? deliverRapidMovementToActiveHumanExecutions(user.username, task)
      : [];
    const supersedeOptions = {
      sessionId: disruption.sessionId || undefined,
      reason: `Interrupted by physical body event (${disruption.kind})`,
      excludeExecutionIds: [...(task.graphExecutions ?? []), ...absorbedByHumanIds],
      excludeTaskIds: [task.id],
      isBridgeSession: Boolean(disruption.sessionId),
      preserveQueuedHumanVoice: true,
    };
    if (supersedeActiveEnvironmentExecutions) {
      supersedeActiveEnvironmentExecutions(user.username, supersedeOptions);
    } else {
      supersedeActiveEnvironmentExecutionsInQueue(queueManager, user.username, supersedeOptions);
    }
    if (absorbedByHumanIds.length > 0) {
      return {
        recorded: true,
        sessionId: observation.sessionId,
        graphExecuted: false,
        deliveredToExecutionIds: absorbedByHumanIds,
      };
    }
  }
  const loaded = await loadGraphForMode(graphName, user.username);
  const conversationInput = (observation.text ?? [])
    .filter((event: any) => event?.source === 'player')
    .map((event: any) => typeof event?.text === 'string' ? event.text.trim() : '')
    .filter(Boolean)
    .join('\n');
  const hasAutonomousOrBodyStimulus = Boolean(robotObserver) || Boolean(observation?.state?.bodyEvent);
  const graphState = await withUserContext(
    { userId: user.id, username: user.username, role: user.role },
    () => runGraph({
      graph: loaded.graph,
      signal,
      context: {
        sessionId: observation.sessionId,
        userMessage: conversationInput,
        userId: user.id,
        username: user.username,
        cognitiveMode: 'environment',
        mode: 'conversation',
        dialogueType: 'conversation',
        allowMemoryWrites: (Boolean(conversationInput) || hasAutonomousOrBodyStimulus)
          && canWriteMemory('environment'),
        environment: 'server',
        environmentObservation: observation,
        environmentObservationCurrent: task.input.observationCurrent === true,
        environmentActionContext: actionContext,
        robotOperatorContext: robotObserver
          ? {
              ...(suppliedRobotOperatorContext ?? {}),
              robotObserver,
            }
          : null,
        abortSignal: signal,
        ttsGeneration: typeof task.input.ttsGeneration === 'number'
          ? task.input.ttsGeneration
          : undefined,
      },
    }),
  );
  if (graphState.status === 'failed') throw graphState.error ?? new Error('Environment graph execution failed');
  return {
    recorded: true,
    sessionId: observation.sessionId,
    graphExecuted: true,
    executionId: graphState.executionId,
    executionStatus: graphState.status,
    graph: graphName,
    robotObserver,
    effect: summarizeEnvironmentGraphEffect(graphState),
  };
}

export async function executeSleepWorkflow(
  task: QueuedTask,
  enqueue: UnifiedQueueManager['enqueue'],
): Promise<any> {
  const config = loadSleepConfig(task.username);
  if (!config.enabled) return { skipped: true, reason: 'sleep_disabled' };

  const manuallyRequested = task.source === 'user' || task.input.force === true;
  if (!manuallyRequested && !isWithinSleepWindow(config.window, configuredSleepTimezone())) {
    return { skipped: true, reason: 'outside_sleep_window' };
  }
  const lastActivity = readSystemActivityTimestamp();
  const idleMs = lastActivity ? Date.now() - lastActivity : Number.POSITIVE_INFINITY;
  if (!manuallyRequested && idleMs < Math.max(0, config.minIdleMins || 0) * 60_000) {
    return { skipped: true, reason: 'system_active' };
  }

  return beginSleepWorkflow(task, enqueue);
}
