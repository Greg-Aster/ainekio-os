/**
 * Pure lifecycle helpers for the queue execution engine: durable work
 * acceptance, critical-message preemption, and failure classification.
 */

import type { UnifiedQueueManager } from './unified-queue-manager.js';
import { WorkOutcomeUnknownError, type QueuedTask, type TaskInput } from './types.js';
import { advanceSleepWorkflow } from './sleep-workflow.js';
import { audit } from '../system/audit.js';
import { deliverDurableWorkReceipt } from '../durable-execution/work-results.js';
import {
  ExecutionBusyError,
  ExecutionCancelledError,
  ExecutionConflictError,
} from '../durable-execution/types.js';
import { openExecutionStore } from '../durable-execution/storage.js';
import {
  executionWorkInput,
  reconcileTerminatedExecutionWork,
} from '../durable-execution/coordinator-outbox.js';
import { GraphConfigurationError } from '../graph/graph-streaming.js';

export class MissingWorkHandlerError extends Error {}
export {
  inspectEnvironmentObservationStimulus,
  type EnvironmentObservationStimulusCheck,
} from './queue-persister.js';

export function isHumanVoiceObservationTask(
  input: Pick<TaskInput, 'type' | 'handler' | 'source' | 'input' | 'metadata'>,
): { isHumanVoice: boolean; sessionId?: string } {
  const resolvedHandler = input.handler ?? (input.type === 'environment_observation' ? 'environment.observation' : undefined);
  if (input.type !== 'environment_observation' || resolvedHandler !== 'environment.observation') {
    return { isHumanVoice: false };
  }
  if (input.source === 'autonomy') {
    return { isHumanVoice: false };
  }
  const rawInput = input.input && typeof input.input === 'object'
    ? input.input as Record<string, any>
    : undefined;
  if (!rawInput) {
    return { isHumanVoice: false };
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
    return { isHumanVoice: false };
  }
  const observation = rawInput.observation && typeof rawInput.observation === 'object'
    ? rawInput.observation as Record<string, any>
    : rawInput;
  const hasPlayerSpeechText = Array.isArray(observation.text)
    && observation.text.some(
      (event: unknown) =>
        Boolean(event)
        && typeof event === 'object'
        && (event as { source?: unknown }).source === 'player'
        && typeof (event as { text?: unknown }).text === 'string'
        && (event as { text: string }).text.trim().length > 0,
    );
  if (!hasPlayerSpeechText) {
    return { isHumanVoice: false };
  }
  const sessionId = typeof observation.sessionId === 'string' && observation.sessionId.trim()
    ? observation.sessionId.trim()
    : undefined;
  return { isHumanVoice: true, sessionId };
}

export function preemptRunningBackgroundTaskForUserMessage(
  queueManager: UnifiedQueueManager,
  incoming: QueuedTask,
): void {
  const isCriticalVoiceTurn = incoming?.priority === 'critical'
    && isHumanVoiceObservationTask(incoming).isHumanVoice;
  const isCriticalUserTurn = (incoming?.type === 'user_message' && incoming.priority === 'critical')
    || isCriticalVoiceTurn;
  if (isCriticalUserTurn) {
    const runningBackgroundTask = queueManager.getAllTasks().find(task =>
      task.id !== incoming.id
      && task.state === 'leased'
      && (
        task.resource === incoming.resource
        || (
          incoming.resource === 'local-llm'
          && (task.handler === 'graph.resume' || task.handler === 'environment.conversation')
        )
      )
      && task.source !== 'user'
      && task.priority !== 'critical'
      && !isHumanVoiceObservationTask(task).isHumanVoice
      && !task.cancellationRequestedAt);
    if (runningBackgroundTask) {
      const preemptReason = isCriticalVoiceTurn
        ? `Preempted by critical human voice turn ${incoming.id}`
        : `Preempted by critical user message ${incoming.id}`;
      if (
        runningBackgroundTask.username
        && runningBackgroundTask.handler !== 'graph.resume'
        && (!runningBackgroundTask.durable || runningBackgroundTask.durable.scope === 'independent')
      ) {
        const attachedExecutionIds = [...new Set([
          ...(runningBackgroundTask.graphExecutions ?? []),
          ...(runningBackgroundTask.activeGraphExecutionId ? [runningBackgroundTask.activeGraphExecutionId] : []),
        ].filter((id): id is string => typeof id === 'string' && Boolean(id)))];
        if (attachedExecutionIds.length > 0) {
          try {
            const store = openExecutionStore(runningBackgroundTask.username);
            try {
              for (const execId of attachedExecutionIds) {
                const record = store.find(execId);
                if (record && !['completed', 'failed', 'cancelled'].includes(record.status)) {
                  store.cancel(execId, {
                    eventId: `preempt-cancel:${incoming.id}:${execId}`,
                    kind: 'user_cancelled',
                    payload: { reason: preemptReason },
                  });
                }
                reconcileTerminatedExecutionWork(store, execId, queueManager);
              }
            } finally {
              store.close();
            }
          } catch (error) {
            console.error(`[Work Coordinator] Failed to cancel preempted task executions for ${runningBackgroundTask.id}:`, error);
          }
        }
      }
      queueManager.cancel(
        runningBackgroundTask.id,
        preemptReason,
      );
    }
  }
}

export async function acceptDurableWorkForExecution(
  queueManager: UnifiedQueueManager,
  task: QueuedTask,
  onError?: (error: Error, task?: QueuedTask) => void,
): Promise<boolean> {
  let alreadyCommitted = false;
  if (task.durable) {
    const store = openExecutionStore(task.username);
    try {
      const effect = store.dispatch(task.durable.effectId);
      if (store.get(effect.executionId).cancelledAt !== null) throw new ExecutionCancelledError(effect.executionId);
      // The Coordinator may wake before the relay attaches its receipt.
      // Re-admission verifies the identical immutable input at its owner.
      if (!effect.workItemId) {
        if (queueManager.enqueue(executionWorkInput(store, effect)).id !== task.id) throw new Error('Conflicting work receipt');
        store.acknowledgeAdmission(effect.effectId, task.id);
      } else if (effect.workItemId !== task.id) throw new Error('Work does not match its durable admission receipt');
      // Acceptance may discover that a wake's event was already consumed
      // or its execution ended while this Coordinator job was queued.
      const accepted = effect.status === 'completed' ? effect : store.acceptAction(effect.effectId);
      if (accepted.status === 'completed') {
        alreadyCommitted = true;
      }
    } finally { store.close(); }
  }
  if (alreadyCommitted) {
    queueManager.complete(task.id, true, { alreadyCommitted: true });
    const settled = queueManager.getTask(task.id);
    if (settled) {
      try {
        await deliverDurableWorkReceipt(settled, queueManager);
      } catch (receiptError) {
        onError?.(
          receiptError instanceof Error ? receiptError : new Error(String(receiptError)),
          task,
        );
      }
    }
    return true;
  }
  return false;
}

export interface ExecutionFailureParams {
  queueManager: UnifiedQueueManager;
  task: QueuedTask;
  error: unknown;
  controller: AbortController;
  shutdownSignal: AbortSignal;
  handlerCompleted: boolean;
  startedAt: number;
  onError?: (error: Error, task?: QueuedTask) => void;
}

export async function handleExecutionFailure(params: ExecutionFailureParams): Promise<void> {
  const { queueManager, task, error, controller, shutdownSignal, handlerCompleted, startedAt, onError } = params;
  if (error instanceof ExecutionCancelledError) {
    queueManager.cancel(task.id, error.message);
    queueManager.acknowledgeCancellation(task.id);
    return;
  }
  if (error instanceof ExecutionBusyError) {
    queueManager.wait(task.id, error.message, new Date(error.retryAt).toISOString());
    return;
  }
  if (controller.signal.aborted || queueManager.getTask(task.id)?.cancellationRequestedAt || task.cancellationRequestedAt) {
    queueManager.acknowledgeCancellation(task.id);
    return;
  }
  if (shutdownSignal.aborted) {
    // Coordinator shutdown aborted the in-flight handler; preserve 'leased' state for restart recovery.
    return;
  }
  const normalized = error instanceof Error ? error : new Error(String(error));
  if (handlerCompleted || queueManager.getTask(task.id)?.state === 'completed') {
    // Work succeeded; a failed cross-store receipt handoff is recovered from
    // its persisted terminal receipt, never by executing the work again.
    onError?.(normalized, task);
    return;
  }
  let conflictError: ExecutionConflictError | undefined;
  let configurationError: GraphConfigurationError | undefined;
  for (let cause: unknown = normalized; cause instanceof Error; cause = cause.cause) {
    if (!conflictError && cause instanceof ExecutionConflictError && !(cause instanceof ExecutionBusyError)) {
      conflictError = cause;
    }
    if (!configurationError && cause instanceof GraphConfigurationError) {
      configurationError = cause;
    }
    if (conflictError && configurationError) break;
  }
  const conflict = Boolean(conflictError);
  const failure = {
    code: normalized instanceof MissingWorkHandlerError ? 'missing_work_handler' : configurationError ? 'workflow_configuration_invalid' : conflict ? 'execution_conflict' : normalized instanceof WorkOutcomeUnknownError ? 'outcome_unknown' : 'handler_failed',
    message: normalized.message,
    retryable: !(normalized instanceof MissingWorkHandlerError) && !configurationError && !conflict && !(normalized instanceof WorkOutcomeUnknownError),
  };
  // Re-running an unchanged job cannot reconcile an immutable version or
  // receipt conflict. Preserve its execution and report the failed work.
  let retried = false;
  if (conflict) queueManager.complete(task.id, false, failure);
  else retried = queueManager.requeue(task, failure);
  if (queueManager.getTask(task.id)?.state === 'waiting') {
    onError?.(normalized, task);
    return;
  }
  if (!retried) {
    const failedTask = queueManager.getTask(task.id);
    if (failedTask) {
      try {
        await deliverDurableWorkReceipt(failedTask, queueManager);
      } catch (receiptError) {
        onError?.(receiptError instanceof Error ? receiptError : new Error(String(receiptError)), task);
      }
    }
    try {
      advanceSleepWorkflow(queueManager, task, 'failed', normalized.message);
    } catch (sleepError) {
      onError?.(sleepError instanceof Error ? sleepError : new Error(String(sleepError)), task);
    }
  }
  onError?.(normalized, task);
  audit({
    category: 'action',
    event: 'task_failed',
    actor: 'execution_engine',
    level: 'error',
    details: {
      taskId: task.id,
      type: task.type,
      handler: task.handler,
      durationMs: Date.now() - startedAt,
      error: normalized.message,
      retried,
    },
  });
}
