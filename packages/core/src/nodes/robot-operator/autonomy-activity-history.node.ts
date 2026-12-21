import type { QueuedTask, TaskInput } from '../../queue/types.js'
import type { ExecutionStore } from '../../durable-execution/store.js'
import { ExecutionCheckpointer } from '../../durable-execution/checkpointer.js'
import type { DispatchRecord, ExecutionRecord } from '../../durable-execution/types.js'
import { executionEventContext, executionReceiptPayloadContext } from '../../durable-execution/execution-context-helpers.js'
import { readActivationAssessment, storeCacheIdentity } from '../../active-operator/activation-history.js'

const TERMINAL_EXECUTION_STATUSES = new Set<ExecutionRecord['status']>(['completed', 'failed', 'cancelled'])
const OBSERVER_CACHE_LIMIT = 1024
const OUTCOME_CACHE_LIMIT = 512

const robotObserverEntryCache = new Map<string, { requestedBy?: unknown; triggerSource?: unknown } | null>()
const terminalExecutionOutcomeCache = new Map<string, Record<string, unknown>>()

function setBoundedMap<V>(map: Map<string, V>, key: string, value: V, limit: number): void {
  if (map.has(key)) map.delete(key)
  else if (map.size >= limit) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
  map.set(key, value)
}

function readParentRobotObserver(
  store: ExecutionStore,
  storeId: string,
  parent: Pick<ExecutionRecord, 'executionId' | 'createdAt'>,
): { requestedBy?: unknown; triggerSource?: unknown } | null {
  const key = `${storeId}:${parent.executionId}:${parent.createdAt}`
  if (robotObserverEntryCache.has(key)) return robotObserverEntryCache.get(key) ?? null
  const raw = store.entryOrNull(parent.executionId, ['context', 'robotOperatorContext', 'robotObserver'])
  const observer = isRecord(raw)
    ? { requestedBy: raw.requestedBy, triggerSource: raw.triggerSource }
    : null
  setBoundedMap(robotObserverEntryCache, key, observer, OBSERVER_CACHE_LIMIT)
  return observer
}

export interface RobotAutonomyActivityRecord {
  taskId?: string
  capabilityId: string
  handler: string
  state: QueuedTask['state'] | DispatchRecord['status'] | ExecutionRecord['status']
  createdAt: string
  completedAt?: string
  correlationId?: string
  instruction?: string
  reason?: string
  observationSummary?: string
  result?: Record<string, unknown>
  executionIds?: string[]
  error?: { code: string; message: string }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export const autonomyActivityLimitSchema = {
  type: 'slider' as const, default: 10, label: 'Task Receipt Limit',
  description: 'Maximum prior Controller-selected task receipts supplied to this decision',
  min: 1, max: 25, step: 1,
}

export function autonomyActivityHistoryLimit(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? Math.max(1, Math.min(25, Math.trunc(parsed))) : 10
}

const ENRICHMENT_CAPABILITY_TO_HANDLER: Record<string, string> = {
  'inner-curiosity': 'agent.inner-curiosity',
  curiosity: 'agent.curiosity-service',
  'curiosity-researcher': 'agent.curiosity-researcher',
  daydreamer: 'agent.daydreamer',
  dreamer: 'agent.dreamer',
  'train-of-thought': 'agent.train-of-thought',
  reflector: 'agent.reflector',
  mood: 'agent.mood',
}

const unsettledDispatchStates = new Set(['pending', 'admitted', 'accepted', 'outcome_unknown'])

function resolveEnrichmentExecutionCapability(
  store: ExecutionStore,
  executionId: string,
  definitionJson: string,
): string | null {
  let graphId = ''
  try {
    graphId = String((JSON.parse(definitionJson) as { graphId?: unknown })?.graphId ?? '').trim().toLowerCase()
  } catch {
    return null
  }
  if (!graphId) return null
  if (graphId.includes('train of thought') || graphId === 'train-of-thought') return 'train-of-thought'
  if (graphId.includes('reflector') || graphId === 'reflector-mode') return 'reflector'
  if (graphId.includes('mood') || graphId === 'mood-review') return 'mood'
  if (graphId.includes('curiosity')) {
    const mode = store.entryOrNull(executionId, ['context', 'curiosityMode'])
    if (mode === 'inner') return 'inner-curiosity'
    if (mode === 'research') return 'curiosity-researcher'
    return 'curiosity'
  }
  if (graphId.includes('dreamer')) {
    const mode = store.entryOrNull(executionId, ['context', 'mode'])
      ?? store.entryOrNull(executionId, ['context', 'dreamerMode'])
    return mode === 'dream' ? 'dreamer' : 'daydreamer'
  }
  return null
}

function selectedWork(value: unknown): value is TaskInput {
  if (!isRecord(value)) return false
  if (value.source === 'autonomy') {
    if (
      (isRecord(value.metadata) && (value.metadata.producer === 'robot-autonomy-controller'
        || value.metadata.requestedBy === 'robot-autonomy-controller'))
      || (isRecord(value.input) && value.input.triggeredBy === 'robot-autonomy-controller')
    ) {
      return true
    }
  }
  return (
    isRecord(value.metadata)
    && value.metadata.producer === 'embodied-tool-dispatch'
    && typeof value.metadata.selectedAgent === 'string'
    && value.metadata.selectedAgent.trim().length > 0
  )
}

function workActivity(task: Pick<QueuedTask, 'id' | 'input' | 'metadata' | 'handler' | 'state' | 'createdAt' | 'completedAt' | 'correlationId' | 'result' | 'error'>,
  executionIds: string[], receipt?: Record<string, unknown>): RobotAutonomyActivityRecord {
  const context = isRecord(task.input.robotOperatorContext) ? task.input.robotOperatorContext : null
  const decision = task.input.plannerDecision ?? context?.controllerDecision ?? context?.plannerDecision
  const planner = isRecord(decision) ? decision : null
  const instruction = task.metadata?.decisionInstruction ?? planner?.instruction
  const reason = task.metadata?.decisionReason ?? planner?.reason
  const observed = task.metadata?.observationSummary ?? planner?.observed
  return {
    ...(task.id ? { taskId: task.id } : {}),
    capabilityId: String(task.metadata?.selectedAgent ?? task.input.agentId ?? task.handler),
    handler: task.handler, state: task.state, createdAt: task.createdAt,
    ...(task.completedAt ? { completedAt: task.completedAt } : {}),
    ...(task.correlationId ? { correlationId: task.correlationId } : {}),
    ...(typeof instruction === 'string' ? { instruction } : {}),
    ...(typeof reason === 'string' ? { reason } : {}),
    ...(typeof observed === 'string' ? { observationSummary: observed } : {}),
    executionIds,
    ...(receipt || task.result !== undefined || task.error ? { result: { workReceipt: receipt ?? {
      state: task.state, result: task.result, ...(task.error ? { error: task.error } : {}),
    } } } : {}),
    ...(task.error ? { error: task.error } : {}),
  }
}

/** Current execution facts replace initial admission claims, preserving attributed work receipts. */
function projectAutonomyActivityOutcomes(history: RobotAutonomyActivityRecord[], store: ExecutionStore) {
  const storeId = storeCacheIdentity(store)
  const records = new Map([...new Set(history.flatMap(activity => activity.executionIds ?? []))]
    .map(executionId => [executionId, store.find(executionId)] as const))
  const outcomeByExecutionId = new Map<string, Record<string, unknown>>()
  for (const [executionId, record] of records) {
    if (!record) continue
    let cacheKey: string | null = null
    if (TERMINAL_EXECUTION_STATUSES.has(record.status)) {
      const meta = store.stmt(
        `SELECT (SELECT checkpoint_id FROM execution_task WHERE execution_id = ?) AS task_ckpt,
          COALESCE(MAX(sequence), 0) AS max_seq, COUNT(*) AS cnt
         FROM execution_events WHERE execution_id = ?`,
      ).get(executionId, executionId) as { task_ckpt: string | null; max_seq: number; cnt: number }
      cacheKey = `${storeId}:${executionId}:${record.status}:${record.createdAt}:${record.updatedAt}:${record.checkpointVersion}:${meta.task_ckpt ?? ''}:${meta.cnt}:${meta.max_seq}`
      const cached = terminalExecutionOutcomeCache.get(cacheKey)
      if (cached) {
        outcomeByExecutionId.set(executionId, structuredClone(cached))
        continue
      }
    }
    const task = store.task(executionId)
    const results = executionEventContext(store.activityResults(executionId, task?.actionId)).map(event => {
      const payload = isRecord(event.payload) ? event.payload : null
      const feedback = isRecord(payload?.feedback) ? payload.feedback : null
      return { eventId: event.eventId, executionId: event.executionId, sequence: event.sequence,
        kind: event.kind, actionId: event.actionId, workItemId: event.workItemId,
        parentEventId: event.parentEventId, receivedAt: new Date(event.createdAt).toISOString(),
        timestamp: feedback?.timestamp ?? null,
        requested: payload?.action ?? null,
        ...(feedback ? { feedback } : { result: payload?.result }) }
    })
    const projected = { executionId, status: record.status, waitingReason: record.waitingReason,
      updatedAt: new Date(record.updatedAt).toISOString(),
      objective: task ? { objectiveId: task.objectiveId, instruction: task.instruction, source: task.source,
        updatedAt: task.updatedAt,
        objective: task.objective, completionCriteria: task.completionCriteria, decision: task.decision,
        selectedAction: task.selectedAction, actionId: task.actionId, actionStatus: task.actionStatus } : null,
      results }
    if (cacheKey) {
      setBoundedMap(terminalExecutionOutcomeCache, cacheKey, projected, OUTCOME_CACHE_LIMIT)
      outcomeByExecutionId.set(executionId, structuredClone(projected))
    } else {
      outcomeByExecutionId.set(executionId, projected)
    }
  }
  return history.map(activity => {
    const executions = (activity.executionIds ?? []).flatMap(executionId => {
      const projected = outcomeByExecutionId.get(executionId)
      return projected ? [projected] : [] // The retained receipt does not recreate a pruned execution.
    })
    return executions.length ? { ...activity, result: {
      ...(activity.result?.decision ? { decision: activity.result.decision } : {}),
      ...(activity.result?.assessment ? { assessment: activity.result.assessment } : {}),
      ...(activity.result?.handoff ? { handoff: activity.result.handoff } : {}),
      ...(activity.result?.workReceipt ? { workReceipt: activity.result.workReceipt } : {}),
      executions,
    } } : activity
  })
}

/** One read projection over existing decisions, outbox admissions and actual results. */
export async function readRobotAutonomyActivity(store: ExecutionStore, username: string, work: QueuedTask[],
  limit: number, capabilityIds?: string[]): Promise<RobotAutonomyActivityRecord[]> {
  const supplied = new Map(work.filter(task => task.username === username).map(task => [task.id, task]))
  const activeIds = new Set(store.active(username).map(record => record.executionId))
  const activities = new Map<string, RobotAutonomyActivityRecord>()
  const reader = new ExecutionCheckpointer(store, { executionId: '', generation: 0, owner: 'read-only' })
  const accepted = (activity: RobotAutonomyActivityRecord) => !capabilityIds || capabilityIds.includes(activity.capabilityId)
  const add = (key: string, activity: RobotAutonomyActivityRecord) => { if (accepted(activity)) activities.set(key, activity) }
  const isActive = (activity: RobotAutonomyActivityRecord) => ['queued', 'leased', 'waiting', 'pending', 'admitted', 'accepted', 'outcome_unknown'].includes(activity.state)
    || activity.executionIds?.some(id => activeIds.has(id))
  const readDispatch = (dispatch: DispatchRecord, parent: ExecutionRecord) => {
    if (dispatch.kind !== 'coordinator_work' || !selectedWork(dispatch.payload)) return
    const input = dispatch.payload
    const live = dispatch.workItemId ? supplied.get(dispatch.workItemId) : undefined
    const roots = dispatch.workItemId ? store.workExecutions(username, dispatch.workItemId) : []
    const executionIds = [...new Set([
      ...(live?.graphExecutions ?? []), ...roots.map(record => record.executionId),
      ...(input.executionScope !== 'independent' ? [dispatch.executionId] : []),
    ])]
    const event = dispatch.workItemId ? store.findEvent(dispatch.executionId, `work:${dispatch.workItemId}:terminal`)
      ?? store.findEvent(dispatch.executionId, `work:${dispatch.workItemId}:undispatched`) : null
    const payload = event ? executionReceiptPayloadContext(event) : null
    const receipt = isRecord(payload) && isRecord(payload.result) ? payload.result : null
    const terminalRoots = roots.length > 0 && roots.every(r => TERMINAL_EXECUTION_STATUSES.has(r.status))
      ? [...roots].sort((a, b) => b.updatedAt - a.updatedAt)
      : []
    const rootFallback = !live && !receipt && terminalRoots.length > 0 ? terminalRoots[0]! : null
    const activity = workActivity({
      id: dispatch.workItemId ?? '', input: input.input, metadata: input.metadata, handler: input.handler!,
      state: live?.state ?? receipt?.state as QueuedTask['state'] ?? rootFallback?.status ?? dispatch.status as QueuedTask['state'],
      createdAt: live?.createdAt ?? new Date(parent.createdAt).toISOString(),
      completedAt: live?.completedAt ?? (event ? new Date(event.createdAt).toISOString() : rootFallback ? new Date(rootFallback.updatedAt).toISOString() : undefined),
      correlationId: live?.correlationId ?? dispatch.executionId,
      result: live?.result ?? (receipt?.result as QueuedTask['result']),
      error: live?.error ?? receipt?.error as QueuedTask['error'],
    }, executionIds, receipt ?? undefined)
    add(dispatch.workItemId ?? dispatch.effectId, activity)
  }

  // Current work cannot be hidden by a terminal-history setting. Roots retain
  // their real parent dispatch even after their finite admission job is released.
  for (const executionId of activeIds) {
    const dispatch = store.executionWork(executionId)
    if (dispatch) readDispatch(dispatch, store.get(dispatch.executionId))
  }
  for (const task of supplied.values()) {
    if (activities.has(task.id)) continue
    if (capabilityIds ? !capabilityIds.includes(String(task.metadata?.selectedAgent ?? task.input.agentId ?? task.handler))
      : !selectedWork(task)) continue
    const executionIds = task.graphExecutions ?? (task.durable && task.durable.scope !== 'independent' ? [task.durable.executionId] : [])
    add(task.id, workActivity(task, executionIds))
  }

  const storeId = storeCacheIdentity(store)
  for (const parent of store.iterateNodeExecutions(username, 'active_operator_dispatch', true,
    capabilityIds ? { originatingAgent: 'robot-autonomy-controller', includeExecutionEvents: true } : undefined)) {
    const observer = readParentRobotObserver(store, storeId, parent)
    if (observer?.requestedBy !== 'robot-autonomy-controller' || observer.triggerSource !== 'autonomy') continue
    const dispatches = store.dispatches(parent.executionId)
    for (const dispatch of dispatches) readDispatch(dispatch, parent)
    const continuations = dispatches.filter(dispatch => dispatch.kind === 'execution_event'
      && isRecord(dispatch.payload) && dispatch.payload.kind === 'autonomy_trigger')
    const assessment = !capabilityIds || continuations.length
      ? await readActivationAssessment(reader, parent.executionId, parent)
      : null
    for (const dispatch of continuations) {
      const payload = dispatch.payload as { executionId: string; kind: string }
      const update = assessment?.selected.find(item => item.target?.kind === 'execution' && item.target.executionId === payload.executionId)
      if (!update) continue
      add(dispatch.effectId, {
        capabilityId: update.operationId, handler: 'execution_event', state: dispatch.status,
        createdAt: new Date(parent.createdAt).toISOString(), instruction: update.instruction, reason: update.reason,
        executionIds: [payload.executionId], result: { handoff: {
          effectId: dispatch.effectId, sourceExecutionId: parent.executionId,
          targetExecutionId: payload.executionId, kind: payload.kind, status: dispatch.status,
        } },
      })
    }
    if (!capabilityIds && assessment) {
      add(`assessment:${parent.executionId}`, {
        capabilityId: 'workflow.robot-autonomy-controller', handler: 'workflow.robot-autonomy-controller',
        state: parent.status,
        createdAt: new Date(parent.createdAt).toISOString(),
        ...(['completed', 'failed', 'cancelled'].includes(parent.status) ? { completedAt: new Date(parent.updatedAt).toISOString() } : {}),
        executionIds: [parent.executionId], result: { assessment },
      })
    }
    const terminal = [...activities.values()].filter(activity => !isActive(activity))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
    if (terminal.length >= limit && terminal[limit - 1].createdAt >= new Date(parent.createdAt).toISOString()) break
  }

  const wantsEnrichmentAttribution = !capabilityIds
    || capabilityIds.some(id => id !== 'robot-autonomy-executor' && id !== 'workflow.robot-autonomy-controller')
  if (wantsEnrichmentAttribution) {
    let inspectedToolParents = 0
    for (const parent of store.iterateNodeExecutions(username, 'embodied_tool_dispatch', true)) {
      for (const dispatch of store.dispatches(parent.executionId)) readDispatch(dispatch, parent)
      inspectedToolParents += 1
      if (inspectedToolParents >= Math.max(limit * 2, 20)) break
    }

    try {
      const enrichmentRows = store.stmt(
        `SELECT execution_id, definition, status, created_at, updated_at
         FROM executions
         WHERE username = ?
           AND (
             definition LIKE '%Curiosity%'
             OR definition LIKE '%curiosity%'
             OR definition LIKE '%Dreamer%'
             OR definition LIKE '%dreamer%'
             OR definition LIKE '%Train of Thought%'
             OR definition LIKE '%train-of-thought%'
             OR definition LIKE '%Reflector%'
             OR definition LIKE '%reflector%'
             OR definition LIKE '%Mood%'
             OR definition LIKE '%mood-review%'
           )
         ORDER BY created_at DESC LIMIT ?`,
      ).all(username, Math.max(limit * 3, 30)) as Array<{
        execution_id: string
        definition: string
        status: ExecutionRecord['status']
        created_at: number
        updated_at: number
      }>

      const linkedExecutionIds = new Set(
        [...activities.values()].flatMap(item => item.executionIds ?? []),
      )
      for (const row of [...enrichmentRows].reverse()) {
        if (linkedExecutionIds.has(row.execution_id)) continue
        let capabilityId = resolveEnrichmentExecutionCapability(store, row.execution_id, row.definition)
        if (!capabilityId) continue
        if (
          capabilityId === 'daydreamer'
          && capabilityIds
          && capabilityIds.includes('dreamer')
          && !capabilityIds.includes('daydreamer')
        ) {
          capabilityId = 'dreamer'
        }
        if (capabilityIds && !capabilityIds.includes(capabilityId)) continue

        let matchedRecord: RobotAutonomyActivityRecord | null = null
        let bestDeltaMs = Number.POSITIVE_INFINITY
        for (const candidate of activities.values()) {
          if (candidate.capabilityId !== capabilityId) continue
          if ((candidate.executionIds?.length ?? 0) > 0) continue
          const dispatchMs = Date.parse(candidate.createdAt)
          if (!Number.isFinite(dispatchMs)) continue
          const deltaMs = row.created_at - dispatchMs
          if (deltaMs >= -2_000 && deltaMs <= 120_000 && Math.abs(deltaMs) < bestDeltaMs) {
            bestDeltaMs = Math.abs(deltaMs)
            matchedRecord = candidate
          }
        }

        if (matchedRecord) {
          matchedRecord.executionIds = [row.execution_id]
          linkedExecutionIds.add(row.execution_id)
          if (unsettledDispatchStates.has(matchedRecord.state)) {
            matchedRecord.state = row.status
          }
          if (TERMINAL_EXECUTION_STATUSES.has(row.status) && !matchedRecord.completedAt) {
            matchedRecord.completedAt = new Date(row.updated_at).toISOString()
          }
        } else {
          linkedExecutionIds.add(row.execution_id)
          add(`exec:${row.execution_id}`, {
            capabilityId,
            handler: ENRICHMENT_CAPABILITY_TO_HANDLER[capabilityId] ?? `agent.${capabilityId}`,
            state: row.status,
            createdAt: new Date(row.created_at).toISOString(),
            ...(TERMINAL_EXECUTION_STATUSES.has(row.status)
              ? { completedAt: new Date(row.updated_at).toISOString() }
              : {}),
            executionIds: [row.execution_id],
          })
        }
      }
    } catch {
      // Ignore schema differences in minimal mock stores
    }
  }

  const ordered = [...activities.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt))
  const selected = [...ordered.filter(isActive), ...ordered.filter(activity => !isActive(activity)).slice(0, limit)]
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  return projectAutonomyActivityOutcomes(selected, store)
}
