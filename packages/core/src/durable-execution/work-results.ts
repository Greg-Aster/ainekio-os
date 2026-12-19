import type { QueuedTask, TaskInput } from '../queue/types.js'
import type { UnifiedQueueManager } from '../queue/unified-queue-manager.js'
import { openExecutionStore } from './storage.js'
import { relayExecutionOutbox, executionWorkInput } from './coordinator-outbox.js'
import type { ExecutionStore } from './store.js'
import { ExecutionCheckpointer } from './checkpointer.js'
import type { StepExecutionSnapshot } from './types.js'

export interface WorkGraphResultEntry {
  invocationId: string
  graph: string
  status: string
  output: unknown
  error?: unknown
}

/** Resolve child execution results from step state first, falling back to LangGraph checkpoints. */
export async function resolveWorkGraphResults(
  store: ExecutionStore,
  effectId: string,
  task: Pick<QueuedTask, 'id' | 'username' | 'state' | 'error' | 'durable'>,
): Promise<WorkGraphResultEntry[]> {
  const childExecutions = store.workExecutions(task.username, task.id)
  const stepResults: WorkGraphResultEntry[] = []
  for (let i = 0; i < childExecutions.length; i++) {
    const child = childExecutions[i]
    const step = store.readStepState<StepExecutionSnapshot>(child.executionId)
    if (!step) continue
    const snapshot = step.state
    const status = child.status === 'completed' || step.cursorPhase === 'completed'
      ? 'completed'
      : child.status === 'failed' || child.status === 'cancelled'
        ? child.status
        : ['failed', 'cancelled', 'expired'].includes(task.state) ? task.state : 'waiting'
    const output = status === 'completed'
      ? (snapshot.result ?? snapshot.turnOutcome ?? snapshot)
      : null
    const error = status !== 'completed' ? task.error : undefined
    stepResults.push({
      invocationId: `work:${effectId}:graph:${i}`,
      graph: child.definition.graphId,
      status,
      output,
      ...(error ? { error } : {}),
    })
  }
  if (stepResults.length > 0) return stepResults
  const executionId = task.durable?.executionId ?? store.dispatch(effectId).executionId
  const reader = new ExecutionCheckpointer(store, {
    executionId, owner: 'receipt-reader', generation: 0,
  })
  return reader.workGraphResults(effectId, task)
}

export function requiresDurableWorkReceipt(task: QueuedTask): boolean {
  return Boolean(task.durable && !task.resultDelivered
    && ['completed', 'failed', 'cancelled', 'expired'].includes(task.state))
}

/** Repeating this after a Coordinator restart returns the same committed event. */
export async function deliverDurableWorkReceipt(task: QueuedTask, manager: Pick<UnifiedQueueManager, 'enqueue' | 'acknowledgeResult'>,
  profileStore?: ExecutionStore, stillActive?: () => boolean): Promise<void> {
  const undispatchedBeforeStart = task.type === 'environment_command' && task.input.type !== 'faceExpression'
    && (task.state === 'cancelled' || task.state === 'expired')
    && !task.startedAt && !task.bodyLease
  if (!task.durable || !requiresDurableWorkReceipt(task)) return
  const enqueue = async (input: TaskInput) => manager.enqueue(input)
  // Recovery already owns one open connection for this profile's receipts.
  const store = profileStore ?? openExecutionStore(task.username)
  try {
    if (store.isRetired(task.durable.executionId)) {
      manager.acknowledgeResult(task.id)
      return
    }
    const effect = store.dispatch(task.durable.effectId)
    if (task.type === 'environment_command' && task.input.type !== 'faceExpression') {
      if (store.hasActionResultReceipt(effect.effectId, task.id)) {
        manager.acknowledgeResult(task.id)
        await relayExecutionOutbox(store, task.durable.executionId, enqueue, stillActive)
        return
      }
      if (!undispatchedBeforeStart) return
    }
    if (!effect.workItemId) {
      const receipt = await enqueue(executionWorkInput(store, effect))
      if (receipt.id !== task.id) throw new Error('Terminal work has a conflicting admission receipt')
      store.acknowledgeAdmission(effect.effectId, receipt.id)
    }
    if (store.hasWorkResultReceipt(effect.effectId, task.id, {
      state: task.state, result: task.result ?? null, error: task.error ?? null,
    })) {
      manager.acknowledgeResult(task.id)
      await relayExecutionOutbox(store, task.durable.executionId, enqueue, stillActive)
      return
    }
    if (undispatchedBeforeStart) {
      store.confirmUndispatched(effect.effectId, task)
      if (effect.actionId) {
        store.deliverActionResult(effect.executionId, effect.actionId, {
          eventId: `work:${task.id}:not-sent`, kind: 'physical_result', actionId: effect.actionId,
          workItemId: task.id, payload: { action: task.input, feedback: {
            id: `work:${task.id}:not-sent`, actionId: effect.actionId,
            type: task.state === 'expired' ? 'expired' : 'cancelled',
            timestamp: task.completedAt,
            message: task.state === 'expired'
              ? (task.error?.message ?? 'Work deadline expired before execution')
              : task.cancellationReason,
            data: { producer: 'work-coordinator', delivery: { outcome: 'not_sent' } },
          } },
        }, false, true)
      }
      manager.acknowledgeResult(task.id)
      await relayExecutionOutbox(store, task.durable.executionId, enqueue, stillActive)
      return
    }
    if (task.type === 'environment_command') {
      if (task.startedAt || task.bodyLease) store.recordActionAcceptance(effect.effectId, task)
      else if ((task.state === 'cancelled' || task.state === 'expired') && ['pending', 'admitted', 'cancelled'].includes(effect.status)) {
        store.confirmUndispatched(effect.effectId, task)
      }
    }
    const graphResults = !effect.actionId && effect.kind === 'coordinator_work'
      && !store.findEvent(task.durable.executionId, `work:${task.id}:terminal`)
      ? await resolveWorkGraphResults(store, task.durable.effectId, task) : []
    store.deliverWorkResult(task.durable.effectId, task.id, {
      state: task.state, result: task.result ?? null, error: task.error ?? null,
    }, graphResults)
    manager.acknowledgeResult(task.id)
    await relayExecutionOutbox(store, task.durable.executionId, enqueue, stillActive)
  } finally { if (!profileStore) store.close() }
}
