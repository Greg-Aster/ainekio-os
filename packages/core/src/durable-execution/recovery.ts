import fs from 'node:fs'
import { setImmediate as yieldToIO } from 'node:timers/promises'
import { getCurrentlyActiveUser, getAuthenticatedRuntimeId } from '../auth/sessions.js'
import { resolvePath } from '../storage/storage-client.js'
import type { QueuedTask } from '../queue/types.js'
import type { UnifiedQueueManager } from '../queue/unified-queue-manager.js'
import { openExecutionStore } from './storage.js'
import type { ExecutionStore } from './store.js'
import { relayExecutionOutbox, reconcileTerminatedExecutionWork } from './coordinator-outbox.js'
import { deliverDurableWorkReceipt, requiresDurableWorkReceipt } from './work-results.js'
import { ExecutionCheckpointer } from './checkpointer.js'
import { retireBufferAdmissions } from '../buffers/conversation-buffer.js'
import { isLocked, profileMemoryResetLockName } from '../system/locks.js'
import { deliverWorkFailureNotice } from '../queue/failure-notices.js'
import { getVisualReadReconciler } from './runtime-hooks.js'

const IDLE_SWEEP_RECHECK_MS = 60_000

interface IdleSweepRecord {
  key: string
  signature: string
  checkedAt: number
}

const idleSweeps = new Map<string, IdleSweepRecord>()

function fileSignature(filePath: string): string {
  const parts: string[] = []
  for (const candidate of [filePath, `${filePath}-wal`]) {
    try {
      const stat = fs.statSync(candidate)
      parts.push(`${stat.ino}:${stat.size}:${stat.mtimeMs}`)
    } catch {
      parts.push('missing')
    }
  }
  return parts.join('|')
}

function profileTasksFrom(manager: UnifiedQueueManager, username: string) {
  const ledger = manager.exportState()
  return [...(ledger.items ?? []), ...(ledger.history ?? []), ...(ledger.durableReceipts ?? [])]
    .filter(task => task.username === username)
}

function reconcileInterruptedGraphWork(
  task: QueuedTask,
  username: string,
  store: ExecutionStore,
  manager: UnifiedQueueManager,
): string | null {
  if (task.state !== 'waiting' || !task.waitingReason?.startsWith('outcome_unknown') || task.bodyLease) {
    return null
  }
  const childExecutionId = task.graphExecutions?.[0]
    ?? (task.handler === 'environment.tools' ? store.admittedExecutionId(username, `${task.id}:graph:0`) : null)
  if (!childExecutionId) {
    if (task.handler === 'environment.tools') {
      manager.releaseForRedelivery(task.id)
    }
    return null
  }
  const child = store.find(childExecutionId)
  if (!child) {
    manager.complete(task.id, false, {
      code: 'outcome_unknown',
      message: 'Interrupted child workflow execution is no longer recoverable',
      retryable: false,
    })
    return null
  }
  if (child.cancelledAt !== null || child.status === 'cancelled') {
    manager.cancel(task.id, 'Child workflow execution cancelled')
    return null
  }
  if (child.status === 'failed') {
    const terminalError = store.events(child.executionId)
      .map(event => (event.payload as { result?: { state?: string; error?: { code?: string; message?: string } } })?.result)
      .filter(result => result?.state === 'failed' && result.error?.message)
      .at(-1)?.error
    manager.complete(task.id, false, {
      code: terminalError?.code || 'execution_failed',
      message: terminalError?.message || 'Interrupted child workflow failed during recovery',
      retryable: false,
    })
    return null
  }
  if (child.status === 'completed') {
    manager.complete(task.id, true, { executionId: child.executionId, status: 'completed' })
    return null
  }
  return child.executionId
}

/** Coordinator maintenance for the one authenticated, storage-ready profile. */
export async function recoverDurableExecutions(manager: UnifiedQueueManager, retentionDays: number,
  dispatchReady: () => void = () => {}): Promise<void> {
  const user = getCurrentlyActiveUser()
  if (!user || user.role === 'guest') return
  const { username, userId } = user
  const runtimeId = getAuthenticatedRuntimeId()
  const stillActive = () => getAuthenticatedRuntimeId() === runtimeId && getCurrentlyActiveUser()?.userId === userId
    && !isLocked(profileMemoryResetLockName(username))
  const enqueue = async (input: Parameters<UnifiedQueueManager['enqueue']>[0]) => manager.enqueue(input)
  const tasks = profileTasksFrom(manager, username)
  const hasPendingWork = tasks.some(task =>
    task.failureNoticePending
    || task.durable
    || (task.handler === 'environment.visual-read' && ['queued', 'leased', 'waiting'].includes(task.state))
    || !['completed', 'failed', 'cancelled', 'expired'].includes(task.state),
  )

  // Fast idle path: avoid opening executions.sqlite every 1s when there is no
  // active/durable/pending work and the execution DB has not changed on disk.
  if (!hasPendingWork && retentionDays > 0) {
    const resolved = resolvePath({ username, category: 'state', subcategory: 'sessions', relativePath: 'executions.sqlite' })
    if (resolved.success && resolved.path && !resolved.usingFallback) {
      if (!fs.existsSync(resolved.path)) return
      const sweepKey = `${runtimeId}:${userId}:${resolved.path}:${retentionDays}`
      const signature = fileSignature(resolved.path)
      const previous = idleSweeps.get(sweepKey)
      if (previous && previous.signature === signature && Date.now() - previous.checkedAt < IDLE_SWEEP_RECHECK_MS) {
        return
      }
    }
  }

  const failures: Error[] = []
  await yieldToIO()
  dispatchReady()
  if (!stillActive()) return
  const reconcileVisualRead = getVisualReadReconciler()
  for (const task of tasks.filter(task => task.handler === 'environment.visual-read'
    && ['queued', 'leased', 'waiting'].includes(task.state))) {
    if (!stillActive()) return
    reconcileVisualRead?.(manager.getTask(task.id) ?? task, manager)
  }
  for (const task of tasks.filter(task => task.failureNoticePending)) {
    if (!stillActive()) break
    try { await deliverWorkFailureNotice(task, manager) }
    catch (error) { failures.push(new Error(`Failure notice delivery failed for ${task.id}`, { cause: error })) }
    await yieldToIO()
    dispatchReady()
  }
  if (!stillActive()) return
  recovery: try {
    const resolved = resolvePath({ username, category: 'state', subcategory: 'sessions', relativePath: 'executions.sqlite' })
    if (!resolved.success || !resolved.path || resolved.usingFallback) {
      throw new Error(resolved.error || 'Execution storage cannot be resolved')
    }
    const profileTasks = tasks.filter(task => task.durable)
    if (!fs.existsSync(resolved.path)) {
      if (profileTasks.length) throw new Error('Durable work exists but its execution storage is missing')
      if (failures.length) throw new AggregateError(failures, 'Failure notice delivery failed')
      return
    }
    const store = openExecutionStore(username)
    try {
      const pendingChildExecutions: string[] = []
      const recoveryTasks = profileTasks.filter(task => !['completed', 'failed', 'cancelled', 'expired'].includes(task.state)
        || requiresDurableWorkReceipt(task))
      for (const task of recoveryTasks) {
        if (!stillActive()) break recovery
        try {
          if (task.handler === 'graph.resume' && ['queued', 'waiting'].includes(task.state)
            && !store.isRetired(task.durable!.executionId)
            && store.dispatch(task.durable!.effectId).status === 'completed') {
            // The checkpoint already settled this unstarted wake. Retire it at
            // the Coordinator before it claims capacity or charges a cooldown.
            // Accepted runners remain unresolved until their invocation settles.
            manager.cancel(task.id, 'Resume event already processed by its execution')
          }
          const beforeReconcile = manager.getTask(task.id) ?? task
          const pendingChild = reconcileInterruptedGraphWork(beforeReconcile, username, store, manager)
          if (pendingChild) pendingChildExecutions.push(pendingChild)
          const current = manager.getTask(task.id) ?? beforeReconcile
          await deliverDurableWorkReceipt(current, manager, store, stillActive)
        }
        catch (error) { failures.push(new Error(`Receipt recovery failed for ${task.id}`, { cause: error })) }
        // A microtask-only recovery sweep can starve authentication, heartbeats
        // and acknowledgements. Yield to pending I/O, without a timed cooldown.
        await yieldToIO()
        dispatchReady()
      }
      const retireBatch = async (ids: readonly string[]) => {
        const latestTasks = profileTasksFrom(manager, username)
        // Keep the existing receipt until its failure is visible in the System Buffer.
        const readyIds = ids.filter(id => !latestTasks.some(task => task.durable?.executionId === id
          && (manager.getTask(task.id)?.failureNoticePending ?? task.failureNoticePending)))
        if (!readyIds.length) return
        try {
          await retireBufferAdmissions(username, readyIds)
          for (const id of readyIds) {
            if (!stillActive()) break
            manager.retireExecutionReceipts(id)
            store.acknowledgeRetirement(id)
          }
        } catch (error) { failures.push(new Error(`Execution retirement failed for ${username}/${readyIds[0]}`, { cause: error })) }
      }
      const currentTasksBeforeRecovery = profileTasksFrom(manager, username)
      const unfinishedWork = currentTasksBeforeRecovery.filter(task =>
        !['completed', 'failed', 'cancelled', 'expired'].includes(manager.getTask(task.id)?.state ?? task.state)
          || manager.getTask(task.id)?.failureNoticePending)
      const unfinishedExecutions = [...new Set([
        ...unfinishedWork.flatMap(task => [
          ...(task.durable ? [task.durable.executionId] : []), ...(task.graphExecutions ?? []),
        ]),
        ...pendingChildExecutions,
      ])]
      for (const savedExecution of store.recoveryExecutions(unfinishedExecutions)) {
        if (!stillActive()) break recovery
        try {
          store.settleEffectDelivery(savedExecution.executionId)
          const execution = store.get(savedExecution.executionId)
          for (const receipt of reconcileTerminatedExecutionWork(store, execution.executionId, manager)) {
            await deliverDurableWorkReceipt(receipt, manager, store, stillActive)
          }
          if (execution.cancelledAt !== null) {
            for (const task of profileTasksFrom(manager, username).filter(task => task.durable?.executionId === execution.executionId
              || task.graphExecutions?.includes(execution.executionId))) {
              manager.cancel(task.id, 'Parent execution cancelled')
            }
          } else if (['running', 'waiting'].includes(execution.status)) {
            const latest = profileTasksFrom(manager, username)
            const claimed = latest.some(task => {
              const live = manager.getTask(task.id) ?? task
              if (!['queued', 'leased', 'waiting'].includes(live.state)) return false
              if (live.state === 'waiting' && live.waitingReason?.startsWith('outcome_unknown')) return false
              return Boolean(
                live.graphExecutions?.includes(execution.executionId)
                || (live.handler === 'graph.resume'
                  && (live.durable?.executionId === execution.executionId || live.input?.executionId === execution.executionId)),
              )
            })
            if (!claimed) store.requestRecovery(execution.executionId)
            await relayExecutionOutbox(store, execution.executionId, enqueue, stillActive)
          }
        } catch (error) { failures.push(new Error(`Execution recovery failed for ${username}/${savedExecution.executionId}`, { cause: error })) }
        await yieldToIO()
        dispatchReady()
      }
      if (!stillActive()) break recovery
      for (const task of profileTasksFrom(manager, username).filter(task => task.failureNoticePending)) {
        if (!stillActive()) break
        try { await deliverWorkFailureNotice(manager.getTask(task.id) ?? task, manager) }
        catch (error) { failures.push(new Error(`Failure notice delivery failed for ${task.id}`, { cause: error })) }
        await yieldToIO()
        dispatchReady()
      }
      const latestTasksBeforePrune = profileTasksFrom(manager, username)
      const before = Date.now() - retentionDays * 86_400_000
      const saver = new ExecutionCheckpointer(store, { executionId: '', owner: 'retention', generation: 0 })
      await saver.pruneTerminal(before, new Set(latestTasksBeforePrune.filter(task => task.durable
        && (!['completed', 'failed', 'cancelled', 'expired'].includes(manager.getTask(task.id)?.state ?? task.state)
          || (manager.getTask(task.id)?.failureNoticePending ?? task.failureNoticePending))).map(task => task.durable!.executionId)))
      if (stillActive()) await retireBatch(store.retirements())
    } finally { store.close() }
    if (!hasPendingWork && failures.length === 0 && retentionDays > 0) {
      const sweepKey = `${runtimeId}:${userId}:${resolved.path}:${retentionDays}`
      idleSweeps.set(sweepKey, { key: sweepKey, signature: fileSignature(resolved.path), checkedAt: Date.now() })
    }
  } catch (error) { failures.push(new Error(`Execution recovery failed for ${username}`, { cause: error })) }
  if (failures.length) throw new AggregateError(failures, failures.map(error => `${error.message}: ${String(error.cause)}`).join('; '))
}
