import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import type { SvelteFlowGraph } from '../graph/cognitive-graph-schema.js'
import { loadedGraphSource } from '../graph/graph-streaming.js'
import { getUserContext } from '../storage/context.js'
import { executeGraph, type GraphExecutionState } from '../graph/graph-executor.js'
import type { GraphRunParams } from '../graph/graph-runtime.js'
import { ExecutionCheckpointer } from './checkpointer.js'
import { executionAbortError, executionDefinition, graphContextSnapshot, resolveExecutionGraph } from './graph-contract.js'
import { ExecutionStore } from './store.js'
import type { QueuedTask, TaskInput } from '../queue/types.js'
import { relayExecutionOutbox } from './coordinator-outbox.js'
import {
  ExecutionDeliveryError,
  type ExecutionDefinition,
  type ExecutionLease,
  type ExecutionRecord,
} from './types.js'
import { openExecutionStore } from './storage.js'
import { assertProfileMemoryAvailable } from '../system/locks.js'

/** Finite-work identity is transport context; the checkpoint owns the reasoning state. */
export interface GraphWorkScope {
  task: Pick<QueuedTask, 'id' | 'username' | 'handler' | 'attempt' | 'maxAttempts' | 'durable' | 'originatingCognitiveMode' | 'priority'>
  graphIndex: number
  attach(executionId: string): void | (() => void)
  enqueue?: (input: TaskInput) => Promise<QueuedTask>
}
const workScope = new AsyncLocalStorage<GraphWorkScope>()
let processWorkScope: GraphWorkScope | undefined
let externalGraphIndex = 0

function subprocessWorkScope(): GraphWorkScope | undefined {
  if (processWorkScope || !process.env.MH_GRAPH_WORK) return processWorkScope
  const task = JSON.parse(process.env.MH_GRAPH_WORK) as GraphWorkScope['task']
  processWorkScope = { task, graphIndex: 0, attach: executionId => {
    const requestId = randomUUID()
    if (process.connected && typeof process.send === 'function') {
      process.send({ type: 'mh:graph-attach', requestId, executionId })
    }
    return () => {
      if (process.connected && typeof process.send === 'function') {
        process.send({ type: 'mh:graph-release', requestId })
      }
    }
  } }
  return processWorkScope
}

export function getActiveGraphWorkScope(): GraphWorkScope | undefined {
  return workScope.getStore() ?? subprocessWorkScope()
}

export function hasActiveGraphWorkScope(): boolean {
  return Boolean(getActiveGraphWorkScope())
}

export function withGraphWork<T>(task: QueuedTask, attach: (executionId: string) => void | (() => void), run: () => Promise<T>,
  enqueue?: (input: TaskInput) => Promise<QueuedTask>): Promise<T> {
  return workScope.run({ task, graphIndex: 0, attach, enqueue }, run)
}

/** Commit and relay a durable Coordinator child dispatch under the current work's parent execution without claiming the root lease. */
export async function admitDurableChildDispatch(
  username: string,
  effectSuffix: string,
  buildDispatch: () => { actionId?: string; payload: TaskInput },
  options?: { onCommitted?: (actionId?: string) => void },
): Promise<{ admitted: true; actionId?: string; reused: boolean } | { admitted: false }> {
  const scope = workScope.getStore() ?? subprocessWorkScope()
  const originatingWork = scope?.task.durable
  if (!originatingWork?.executionId || originatingWork.scope === 'independent') {
    return { admitted: false }
  }
  const store = openExecutionStore(username)
  try {
    const state = store.get(originatingWork.executionId)
    if (state.cancelledAt !== null || state.status === 'cancelled') {
      throw new DOMException('Execution cancelled', 'AbortError')
    }
    const effectId = `${originatingWork.effectId}:${effectSuffix}`
    const existing = store.dispatches(originatingWork.executionId).find(item => item.effectId === effectId)
    if (existing) {
      if (existing.status === 'pending') {
        await relayExecutionOutbox(store, originatingWork.executionId, scope?.enqueue)
      }
      return { admitted: true, actionId: existing.actionId, reused: true }
    }
    if (state.status === 'failed') {
      throw new Error('Execution has a terminal failure')
    }
    const built = buildDispatch()
    const checkpointId = `work:${originatingWork.effectId}:${effectSuffix}`
    store.db.transaction(() => {
      store.commitTransition(originatingWork.executionId, checkpointId, {
        transitionId: checkpointId,
        dispatches: [{
          effectId,
          kind: 'coordinator_work',
          ...(built.actionId ? { actionId: built.actionId } : {}),
          payload: built.payload,
        }],
      })
    }).immediate()
    options?.onCommitted?.(built.actionId)
    await relayExecutionOutbox(store, originatingWork.executionId, scope?.enqueue)
    return { admitted: true, actionId: built.actionId, reused: false }
  } finally {
    store.close()
  }
}

export interface DurableExecutionSession {
  store: ExecutionStore
  lease: ExecutionLease
  record: ExecutionRecord
  rootGraph: SvelteFlowGraph
  invocationGraph: SvelteFlowGraph
  invocationId?: string
  definition: ExecutionDefinition
  context: Record<string, any>
  signal: AbortSignal
  scope?: GraphWorkScope
  delegated: boolean
  checkInterruption(): void
  relay(): Promise<void>
}

export interface DurableExecutionSessionHandlers {
  onCompleted(
    store: ExecutionStore,
    record: ExecutionRecord,
    rootGraph: SvelteFlowGraph,
    invocationId?: string,
  ): Promise<GraphExecutionState> | GraphExecutionState
  run(session: DurableExecutionSession): Promise<GraphExecutionState>
}

/**
 * Shared Plane-1 durable execution session lifecycle: admission, monotonic
 * ExecutionLease claim + 10s heartbeat, interruption parking, outbox relay,
 * settlement, and safe release/cleanup.
 */
export async function withDurableExecutionSession(
  params: GraphRunParams,
  handlers: DurableExecutionSessionHandlers,
): Promise<GraphExecutionState> {
  const scope = getActiveGraphWorkScope()
  const originatingWork = !params.executionId && scope?.task.handler !== 'graph.resume'
    ? scope?.task.durable ?? (process.env.MH_PARENT_EXECUTION ? JSON.parse(process.env.MH_PARENT_EXECUTION) : null)
    : null
  const delegated = originatingWork?.scope === 'independent' ? null : originatingWork
  const username = params.context.username || getUserContext()?.username || scope?.task.username
  if (typeof username !== 'string' || !username.trim()) throw new Error('Graph execution requires an authenticated profile')
  assertProfileMemoryAvailable(username)
  const store = openExecutionStore(username)
  let heartbeat: ReturnType<typeof setInterval> | undefined
  let lease: ReturnType<ExecutionStore['claim']> | undefined
  let executionIdToRelay: string | undefined
  let releaseWorkExecution: void | (() => void) = undefined
  const controller = new AbortController()
  const signal = params.signal ? AbortSignal.any([params.signal, controller.signal]) : controller.signal
  try {
    const suppliedId = params.executionId || delegated?.executionId
    if (params.resumeEventId && !suppliedId) throw new Error('An event wake requires an execution identity')
    const admissionKey = suppliedId ? undefined
      : scope ? `${scope.task.id}:graph:${scope.graphIndex++}` : params.context.requestId || randomUUID()
    const admittedId = suppliedId ?? store.admittedExecutionId(username, admissionKey!)
    // Independent work owns a new execution, but still receives the inputs in
    // its committed dispatch. A retry uses that child's saved admission.
    const inheritedContext = originatingWork && (!admittedId || delegated)
      ? (store.dispatch(originatingWork.effectId).payload as TaskInput).input?.graphContext : undefined
    const admittedContext = { ...params.context, ...(scope?.task.originatingCognitiveMode
      ? { originatingCognitiveMode: scope.task.originatingCognitiveMode } : {}), ...inheritedContext }
    const resumed = admittedId ? resolveExecutionGraph(store, admittedId) : null
    const rootGraph = resumed?.graph ?? params.graph
    const definition = resumed?.definition ?? executionDefinition(rootGraph)
    const record = admittedId ? store.get(admittedId) : store.enter(
      username, definition, admissionKey!,
      { graph: params.graph, graphSource: loadedGraphSource(params.graph), context: graphContextSnapshot({ ...admittedContext, username }) },
      scope?.task.priority,
    )
    if (record.username !== username) throw new Error('Execution belongs to a different profile')
    store.assertDefinition(record.executionId, definition)
    if (params.resumeEventId) store.event(record.executionId, params.resumeEventId)
    releaseWorkExecution = scope?.attach(record.executionId)
    const invocationId = delegated ? `work:${delegated.effectId}:graph:${scope ? scope.graphIndex++ : externalGraphIndex++}` : undefined
    const invocationGraph = invocationId ? store.graphSnapshot(record.executionId, invocationId) ?? params.graph : rootGraph
    if (record.status === 'cancelled') throw new DOMException('Execution cancelled', 'AbortError')
    if (record.status === 'failed') throw new Error('Execution has a terminal failure')
    // A completed execution may be read again after the Coordinator lost its acknowledgement.
    if (record.status === 'completed') {
      return await handlers.onCompleted(store, record, rootGraph, invocationId)
    }
    lease = invocationId && delegated?.scope === 'invocation'
      ? store.claimGraph(record.executionId, invocationId, executionDefinition(invocationGraph), undefined, undefined, invocationGraph)
      : store.claim(record.executionId, definition, undefined, undefined,
      scope?.task.handler === 'graph.resume' && scope.task.durable
        ? { effectId: scope.task.durable.effectId, workItemId: scope.task.id } : undefined)
    executionIdToRelay = record.executionId
    const checkInterruption = () => {
      if (!signal.aborted) return
      // Worker interruption parks the objective; committed intents remain for recovery.
      if (!controller.signal.aborted && lease && !lease.invocationId) {
        const activeLease = lease
        lease = undefined
        store.settle(activeLease, 'waiting', 'interrupted')
        store.release(activeLease)
        store.requestRecovery(record.executionId)
      }
      throw executionAbortError(signal.reason)
    }
    const relay = () => {
      checkInterruption()
      return relayExecutionOutbox(store, record.executionId, scope?.enqueue)
    }
    heartbeat = setInterval(() => {
      try { store.renew(lease!); } catch (error) { controller.abort(error); }
    }, 10_000)
    heartbeat.unref()
    await relay()
    const saved = delegated
      ? { context: graphContextSnapshot({ ...admittedContext, username }) }
      : store.entry(record.executionId)
    const mergedContext = {
      ...saved.context,
      ...Object.fromEntries(Object.entries(params.context).filter(([, value]) => typeof value === 'function')),
    }
    const result = await handlers.run({
      store,
      lease,
      record,
      rootGraph,
      invocationGraph,
      invocationId,
      definition,
      context: mergedContext,
      signal,
      scope,
      delegated: Boolean(delegated),
      checkInterruption,
      relay,
    })
    checkInterruption()
    if (result.error instanceof ExecutionDeliveryError) {
      if (!lease.invocationId) store.settle(lease, 'waiting')
      throw result.error
    }
    if (!delegated) {
      const reason = result.pending?.map((pending: any) => pending.value?.reason).find(Boolean)
      const retryable = result.status === 'failed' && scope && scope.task.attempt + 1 < scope.task.maxAttempts
      store.settle(lease, result.status === 'completed' ? 'completed' : result.status === 'waiting' || retryable ? 'waiting' : 'failed', retryable ? 'attempt_failed' : reason)
      if (result.status === 'completed' && store.get(record.executionId).status === 'waiting') result.status = 'waiting'
    }
    return result
  } finally {
    if (heartbeat) clearInterval(heartbeat)
    let releaseError: unknown
    try {
      if (lease) store.release(lease)
    } catch (error) {
      releaseError = error
    }
    try {
      if (releaseWorkExecution) releaseWorkExecution()
    } catch (error) {
      releaseError ??= error
    }
    try {
      if (!signal?.aborted && executionIdToRelay && store.pendingDispatches(executionIdToRelay).length > 0) {
        await relayExecutionOutbox(store, executionIdToRelay, scope?.enqueue)
      }
    } catch {
      // Pending dispatches remain durably committed in execution_outbox for recovery.
    } finally {
      store.close()
    }
    if (releaseError !== undefined) throw releaseError
  }
}

export async function runDurableGraph(params: GraphRunParams): Promise<GraphExecutionState> {
  const parent = params.context.graphExecution
  if (parent?.callGraph) return parent.callGraph(params.graph, params.context)
  return withDurableExecutionSession(params, {
    async onCompleted(store, record, _rootGraph, invocationId) {
      const checkpointConfig = { configurable: { thread_id: record.executionId } }
      const reader = new ExecutionCheckpointer(store, { executionId: record.executionId, generation: 0, owner: 'read-only' }, undefined, invocationId)
      const saved = await reader.getTuple(checkpointConfig)
      if (!saved) throw new Error('Completed execution has no checkpoint')
      const values = saved.checkpoint.channel_values
      return { nodes: new Map(values.nodeEntries as any), startTime: Number(values.startedAt), status: 'completed', executionId: record.executionId, checkpointId: saved.checkpoint.id }
    },
    async run(session) {
      const checkpointConfig = { configurable: { thread_id: session.record.executionId } }
      const reader = new ExecutionCheckpointer(session.store, session.lease, undefined, session.invocationId)
      const previousCheckpoint = await reader.getTuple(checkpointConfig)
      return executeGraph(session.invocationGraph, session.context, params.eventHandler, session.signal, {
        store: session.store,
        lease: session.lease,
        resume: Boolean(previousCheckpoint),
        resumeEventId: params.resumeEventId,
        ...(session.invocationId ? { invocationId: session.invocationId, checkpointNamespace: session.invocationId, externalChild: true } : {}),
        afterCheckpoint: session.relay,
      })
    },
  })
}
