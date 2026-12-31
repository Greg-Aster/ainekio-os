/** Layer 1 lease, admission, event-log & outbox-row CRUD leaf. Executes through
 * the injected store context and never imports `./store.js`; ExecutionStore binds its members here. */
import type Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import type { Priority } from '../queue/types.js'
import type { SvelteFlowGraph } from '../graph/cognitive-graph-schema.js'
import {
  ExecutionBusyError,
  ExecutionCancelledError,
  ExecutionConflictError,
  type DispatchIntent,
  type DispatchRecord,
  type ExecutionDefinition,
  type ExecutionEvent,
  type ExecutionLease,
  type ExecutionRecord,
  type NewExecutionEvent,
} from './types.js'
import { canonicalJSON, contentHash, type StoreDocumentCodec } from './store-codec.js'
import {
  flushDeferredResume,
  settleEffectDelivery,
  type StoreSettlementContext,
} from './store-resume-settlement.js'

export interface EnterWaitingWorkParams {
  username: string
  definition: ExecutionDefinition
  admissionKey: string
  bootstrap: unknown
  priority?: Priority
  transitionId: string
  effectId: string
  payload: unknown
  waitingReason?: string
  afterEnter?: () => void
}

export interface StoreLeaseContext {
  db: Database.Database
  stmt: (sql: string) => Database.Statement
  codec: StoreDocumentCodec
  originRuntimeId?: string
  decodeDocument: (value: string, path?: readonly (string | number)[]) => any
  encodeDocument: (executionId: string, value: unknown) => string
  stageDocument: (value: unknown) => { encoded: string; blobs: Map<string, string> }
  commitDocument: (executionId: string, document: { blobs: Map<string, string> }) => void
  get: (executionId: string) => ExecutionRecord
  assertDefinition: (executionId: string, executable: ExecutionDefinition) => void
  indexExecutionNodes: (executionId: string, username: string, definition: ExecutionDefinition, createdAt: number) => void
  noteWaitStateChange: () => void
  settlementContext: () => StoreSettlementContext
}

export function enter(ctx: StoreLeaseContext, username: string, definition: ExecutionDefinition,
  admissionKey: string, bootstrap: unknown, priority?: Priority): ExecutionRecord {
  return ctx.db.transaction(() => {
    const key = `${username}:${admissionKey}`
    const previous = ctx.stmt('SELECT execution_id FROM execution_entries WHERE admission_key = ?').get(key) as any
    if (previous) {
      ctx.assertDefinition(previous.execution_id, definition)
      return ctx.get(previous.execution_id)
    }
    const record = create(ctx, username, definition, undefined, priority)
    ctx.stmt('INSERT INTO execution_entries VALUES (?, ?, ?)')
      .run(record.executionId, key, ctx.encodeDocument(record.executionId, bootstrap))
    return record
  }).immediate()
}

/** Atomically admit a fresh waiting execution with an initial coordinator_work dispatch. */
export function enterWaitingWork(ctx: StoreLeaseContext, params: EnterWaitingWorkParams): ExecutionRecord {
  const { username, definition, admissionKey, bootstrap, priority, transitionId, effectId, payload } = params
  const waitingReason = params.waitingReason ?? 'agent_result'
  if (!username.trim() || !definition.graphId || !definition.graphHash || !definition.runtimeVersion
    || !Number.isInteger(definition.checkpointSchemaVersion)) throw new Error('Incomplete execution identity')
  const stagedBootstrap = ctx.stageDocument(bootstrap)
  const stagedPayload = ctx.stageDocument(payload)
  const transitionIdentity = contentHash({
    transitionId,
    dispatches: [{ effectId, kind: 'coordinator_work', payload }],
  })
  const executionId = randomUUID()
  const dispatchIdentity = contentHash({ executionId, effectId, kind: 'coordinator_work', payload })
  const source = payload as { metadata?: { producer?: unknown; requestedBy?: unknown }; input?: { triggeredBy?: unknown } } | null
  const origins = [source?.metadata?.producer, source?.metadata?.requestedBy, source?.input?.triggeredBy]
    .map(value => typeof value === 'string' ? value : null)
  const encodedDef = ctx.codec.encode(definition)

  return ctx.db.transaction(() => {
    const key = `${username}:${admissionKey}`
    const previous = ctx.stmt('SELECT execution_id FROM execution_entries WHERE admission_key = ?').get(key) as { execution_id: string } | undefined
    if (previous) {
      ctx.assertDefinition(previous.execution_id, definition)
      return ctx.get(previous.execution_id)
    }
    const now = Date.now()
    ctx.stmt(`INSERT INTO executions
      (execution_id, username, definition, status, owner_generation, created_at, updated_at, origin_runtime_id, priority)
      VALUES (?, ?, ?, 'waiting', 1, ?, ?, ?, ?)`)
      .run(executionId, username, encodedDef, now, now, ctx.originRuntimeId ?? null, priority ?? null)
    ctx.indexExecutionNodes(executionId, username, definition, now)
    ctx.commitDocument(executionId, stagedBootstrap)
    ctx.stmt('INSERT INTO execution_entries VALUES (?, ?, ?)').run(executionId, key, stagedBootstrap.encoded)
    ctx.stmt('INSERT INTO execution_waits VALUES (?, ?)').run(executionId, waitingReason)
    ctx.commitDocument(executionId, stagedPayload)
    ctx.stmt(`INSERT INTO execution_outbox
      (effect_id, execution_id, checkpoint_id, kind, payload, identity, action_id, attempt_generation, producer, requested_by, triggered_by)
      VALUES (?, ?, 'bootstrap', 'coordinator_work', ?, ?, NULL, NULL, ?, ?, ?)`)
      .run(effectId, executionId, stagedPayload.encoded, dispatchIdentity, ...origins)
    ctx.stmt('INSERT INTO execution_transitions VALUES (?, ?, ?)').run(executionId, transitionId, transitionIdentity)
    ctx.noteWaitStateChange()
    params.afterEnter?.()
    return {
      executionId,
      username,
      definition,
      ...(ctx.originRuntimeId ? { originRuntimeId: ctx.originRuntimeId } : {}),
      ...(priority ? { priority } : {}),
      status: 'waiting' as const,
      waitingReason,
      checkpointVersion: 0,
      lastSequence: 0,
      lastProcessedSequence: 0,
      createdAt: now,
      updatedAt: now,
      cancelledAt: null,
      owner: null,
      ownerGeneration: 1,
      leaseUntil: null,
    }
  }).immediate()
}

export function create(ctx: StoreLeaseContext, username: string, definition: ExecutionDefinition,
  executionId = randomUUID(), priority?: Priority): ExecutionRecord {
  if (!username.trim() || !definition.graphId || !definition.graphHash || !definition.runtimeVersion
    || !Number.isInteger(definition.checkpointSchemaVersion)) throw new Error('Incomplete execution identity')
  return ctx.db.transaction(() => {
    const now = Date.now()
    ctx.stmt(`INSERT INTO executions
      (execution_id, username, definition, status, created_at, updated_at, origin_runtime_id, priority) VALUES (?, ?, ?, 'running', ?, ?, ?, ?)`)
      .run(executionId, username, ctx.codec.encode(definition), now, now, ctx.originRuntimeId ?? null, priority ?? null)
    ctx.indexExecutionNodes(executionId, username, definition, now)
    return ctx.get(executionId)
  }).immediate()
}

/** Child invocations share this execution; each pins the actual executable it first enters. */
export function pinGraph(ctx: StoreLeaseContext, lease: ExecutionLease, invocationId: string,
  executable: ExecutionDefinition, graph?: SvelteFlowGraph): void {
  ctx.db.transaction(() => {
    assertLease(ctx, lease)
    const previous = ctx.db.prepare('SELECT definition FROM execution_graphs WHERE execution_id = ? AND invocation_id = ?')
      .get(lease.executionId, invocationId) as any
    if (previous) {
      if (canonicalJSON(ctx.codec.decode(previous.definition)) !== canonicalJSON(executable)) {
        throw new ExecutionConflictError('Saved child graph does not match its executable definition')
      }
    } else {
      ctx.db.prepare('INSERT INTO execution_graphs (execution_id, invocation_id, definition, graph) VALUES (?, ?, ?, ?)')
        .run(lease.executionId, invocationId, ctx.codec.encode(executable), graph ? ctx.encodeDocument(lease.executionId, graph) : null)
    }
  }).immediate()
}

export function claim(ctx: StoreLeaseContext, executionId: string, executable: ExecutionDefinition,
  owner = randomUUID(), leaseMs = 30_000, resumeAttempt?: { effectId: string; workItemId: string }): ExecutionLease {
  return ctx.db.transaction(() => {
    ctx.assertDefinition(executionId, executable)
    const state = ctx.get(executionId)
    if (state.cancelledAt !== null) throw new ExecutionCancelledError(executionId)
    if (state.status === 'completed' || state.status === 'failed') throw new ExecutionConflictError('Execution is terminal')
    const now = Date.now()
    if (state.owner && state.leaseUntil! > now) throw new ExecutionBusyError(state.leaseUntil!)
    const generation = state.ownerGeneration + 1
    ctx.stmt('UPDATE executions SET owner = ?, owner_generation = ?, lease_until = ? WHERE execution_id = ?')
      .run(owner, generation, now + leaseMs, executionId)
    if (resumeAttempt) {
      const target = dispatch(ctx, resumeAttempt.effectId)
      if (target.executionId !== executionId || target.kind !== 'graph_resume'
        || target.workItemId !== resumeAttempt.workItemId || target.status !== 'accepted') {
        throw new ExecutionConflictError('Resume writer does not match its accepted Coordinator receipt')
      }
      ctx.db.prepare('UPDATE execution_outbox SET attempt_generation=? WHERE effect_id=?')
        .run(generation, target.effectId)
    }
    return { executionId, owner, generation }
  }).immediate()
}

/** A finite worker writes its own graph namespace, not the parent's checkpoint head. */
export function claimGraph(ctx: StoreLeaseContext, executionId: string, invocationId: string,
  executable: ExecutionDefinition, owner = randomUUID(), leaseMs = 30_000, graph?: SvelteFlowGraph): ExecutionLease {
  return ctx.db.transaction(() => {
    const state = ctx.get(executionId)
    if (state.cancelledAt !== null) throw new ExecutionCancelledError(executionId)
    if (state.status === 'completed' || state.status === 'failed') throw new ExecutionConflictError('Execution is terminal')
    ctx.db.prepare(`INSERT INTO execution_graphs (execution_id, invocation_id, definition, graph)
      VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`).run(executionId, invocationId, ctx.codec.encode(executable), graph ? ctx.encodeDocument(executionId, graph) : null)
    const writer = ctx.db.prepare('SELECT * FROM execution_graphs WHERE execution_id=? AND invocation_id=?')
      .get(executionId, invocationId) as any
    if (canonicalJSON(ctx.codec.decode(writer.definition)) !== canonicalJSON(executable)) {
      throw new ExecutionConflictError('Saved child graph does not match its executable definition')
    }
    const now = Date.now()
    if (writer.owner && writer.lease_until > now) throw new ExecutionBusyError(writer.lease_until)
    const generation = writer.owner_generation + 1
    ctx.db.prepare(`UPDATE execution_graphs SET owner=?, owner_generation=?, lease_until=?
      WHERE execution_id=? AND invocation_id=?`).run(owner, generation, now + leaseMs, executionId, invocationId)
    return { executionId, invocationId, owner, generation }
  }).immediate()
}

export function hasLiveWriter(ctx: StoreLeaseContext, executionId: string): boolean {
  const now = Date.now()
  return Boolean(ctx.db.prepare(`SELECT 1 FROM executions WHERE execution_id=? AND owner IS NOT NULL AND lease_until>?
    UNION ALL SELECT 1 FROM execution_graphs WHERE execution_id=? AND owner IS NOT NULL AND lease_until>? LIMIT 1`)
    .get(executionId, now, executionId, now))
}

function writerLocation(lease: ExecutionLease) {
  return lease.invocationId
    ? { table: 'execution_graphs', where: 'execution_id=? AND invocation_id=?', keys: [lease.executionId, lease.invocationId] }
    : { table: 'executions', where: 'execution_id=?', keys: [lease.executionId] }
}

export function assertLease(ctx: StoreLeaseContext, lease: ExecutionLease): void {
  const writer = writerLocation(lease)
  const state = ctx.stmt(`SELECT owner, owner_generation, lease_until FROM ${writer.table} WHERE ${writer.where}`)
    .get(...writer.keys) as any
  if (!state || state.owner !== lease.owner || state.owner_generation !== lease.generation || (state.lease_until ?? 0) <= Date.now()) {
    throw new ExecutionConflictError('Stale execution writer')
  }
}

export function renew(ctx: StoreLeaseContext, lease: ExecutionLease, leaseMs = 30_000): void {
  ctx.db.transaction(() => {
    assertLease(ctx, lease)
    const writer = writerLocation(lease)
    ctx.db.prepare(`UPDATE ${writer.table} SET lease_until=? WHERE ${writer.where}`)
      .run(Date.now() + leaseMs, ...writer.keys)
  }).immediate()
}

export function release(ctx: StoreLeaseContext, lease: ExecutionLease): void {
  ctx.db.transaction(() => {
    const writer = writerLocation(lease)
    ctx.stmt(`UPDATE ${writer.table} SET owner=NULL, lease_until=NULL
      WHERE ${writer.where} AND owner=? AND owner_generation=?`)
      .run(...writer.keys, lease.owner, lease.generation)
    const settlementCtx = ctx.settlementContext()
    if (!lease.invocationId) flushDeferredResume(settlementCtx, lease.executionId)
    settleEffectDelivery(settlementCtx, lease.executionId)
  }).immediate()
}

export function appendEvent(ctx: StoreLeaseContext, executionId: string, eventRecord: NewExecutionEvent): ExecutionEvent {
  return ctx.db.transaction(() => insertEvent(ctx, executionId, eventRecord)).immediate()
}

export function insertEvent(ctx: StoreLeaseContext, executionId: string, eventRecord: NewExecutionEvent): ExecutionEvent {
  if (!eventRecord.eventId || !eventRecord.kind) throw new Error('Execution event needs an identity and kind')
  const identity = contentHash(eventRecord)
  const previous = ctx.stmt('SELECT identity FROM execution_events WHERE execution_id = ? AND event_id = ?')
    .get(executionId, eventRecord.eventId) as { identity: string } | undefined
  if (previous) {
    if (previous.identity !== identity) throw new ExecutionConflictError('Event ID reused with different content')
    return event(ctx, executionId, eventRecord.eventId)
  }
  const row = ctx.stmt(`UPDATE executions SET last_sequence = last_sequence + 1, updated_at = ?
    WHERE execution_id = ? RETURNING last_sequence`).get(Date.now(), executionId) as any
  if (!row) throw new Error(`Unknown execution ${executionId}`)
  ctx.stmt(`INSERT INTO execution_events
    (execution_id, event_id, sequence, kind, payload, identity, parent_event_id, action_id, work_item_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(executionId, eventRecord.eventId, row.last_sequence, eventRecord.kind, ctx.encodeDocument(executionId, eventRecord.payload), identity,
      eventRecord.parentEventId ?? null, eventRecord.actionId ?? null, eventRecord.workItemId ?? null, Date.now())
  return event(ctx, executionId, eventRecord.eventId)
}

export function findEvent(ctx: StoreLeaseContext, executionId: string, eventId: string): ExecutionEvent | null {
  const row = ctx.stmt('SELECT * FROM execution_events WHERE execution_id = ? AND event_id = ?')
    .get(executionId, eventId) as any
  return row ? readEvent(ctx, row) : null
}

export function event(ctx: StoreLeaseContext, executionId: string, eventId: string): ExecutionEvent {
  const found = findEvent(ctx, executionId, eventId)
  if (!found) throw new Error(`Unknown execution event ${eventId}`)
  return found
}

export function readEvent(ctx: StoreLeaseContext, row: any): ExecutionEvent {
  return {
    eventId: row.event_id, executionId: row.execution_id, sequence: row.sequence, kind: row.kind,
    payload: ctx.decodeDocument(row.payload), createdAt: row.created_at,
    ...(row.parent_event_id ? { parentEventId: row.parent_event_id } : {}),
    ...(row.action_id ? { actionId: row.action_id } : {}),
    ...(row.work_item_id ? { workItemId: row.work_item_id } : {}),
  }
}

export function events(ctx: StoreLeaseContext, executionId: string, afterSequence = 0): ExecutionEvent[] {
  return (ctx.stmt('SELECT * FROM execution_events WHERE execution_id = ? AND sequence > ? ORDER BY sequence')
    .all(executionId, afterSequence) as any[]).map(row => readEvent(ctx, row))
}

/** Activity's latest result plus its selected action's receipt, if different.
 * Full ordered evidence remains available through events/execution context. */
export function activityResults(ctx: StoreLeaseContext, executionId: string, actionId?: string): ExecutionEvent[] {
  return (ctx.db.prepare(`SELECT * FROM execution_events WHERE execution_id=? AND sequence IN (
    SELECT MAX(sequence) FROM execution_events WHERE execution_id=? AND kind IN ('work_result','physical_result')
    UNION
    SELECT MAX(sequence) FROM execution_events WHERE execution_id=? AND kind='physical_result' AND action_id=?
  ) ORDER BY sequence`).all(executionId, executionId, executionId, actionId ?? null) as any[]).map(row => readEvent(ctx, row))
}

export function insertDispatch(ctx: StoreLeaseContext, executionId: string, checkpointId: string, intent: DispatchIntent): void {
  const identity = contentHash({ executionId, ...intent })
  const previous = ctx.stmt('SELECT identity FROM execution_outbox WHERE effect_id = ?').get(intent.effectId) as any
  if (previous) {
    if (previous.identity !== identity) throw new ExecutionConflictError('Effect ID reused with different content')
    return
  }
  const source = intent.payload as { metadata?: { producer?: unknown; requestedBy?: unknown }; input?: { triggeredBy?: unknown } } | null
  const origins = [source?.metadata?.producer, source?.metadata?.requestedBy, source?.input?.triggeredBy]
    .map(value => typeof value === 'string' ? value : null)
  ctx.stmt(`INSERT INTO execution_outbox
    (effect_id, execution_id, checkpoint_id, kind, payload, identity, action_id, attempt_generation, producer, requested_by, triggered_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(intent.effectId, executionId, checkpointId, intent.kind, ctx.encodeDocument(executionId, intent.payload), identity,
      intent.actionId ?? null, intent.kind === 'graph_resume' ? ctx.get(executionId).ownerGeneration : null, ...origins)
}

export function dispatch(ctx: StoreLeaseContext, effectId: string): DispatchRecord {
  const row = ctx.stmt('SELECT * FROM execution_outbox WHERE effect_id = ?').get(effectId) as any
  if (!row) throw new Error(`Unknown dispatch ${effectId}`)
  return {
    effectId, executionId: row.execution_id, checkpointId: row.checkpoint_id, kind: row.kind,
    payload: ctx.decodeDocument(row.payload), status: row.status, workItemId: row.work_item_id,
    ...(row.action_id ? { actionId: row.action_id } : {}),
    ...(row.attempt_generation !== null ? { attemptGeneration: row.attempt_generation } : {}),
  }
}

export function dispatches(ctx: StoreLeaseContext, executionId: string): DispatchRecord[] {
  return (ctx.stmt('SELECT effect_id FROM execution_outbox WHERE execution_id = ? ORDER BY rowid')
    .all(executionId) as { effect_id: string }[]).map(row => dispatch(ctx, row.effect_id))
}

export function pendingDispatches(ctx: StoreLeaseContext, executionId?: string): DispatchRecord[] {
  return (ctx.stmt(`SELECT o.effect_id FROM execution_outbox o JOIN executions e USING(execution_id)
    WHERE o.status = 'pending' AND e.cancelled_at IS NULL AND e.status IN ('running', 'waiting', 'idle')
      ${executionId === undefined ? '' : 'AND o.execution_id=?'}`)
    .all(...(executionId === undefined ? [] : [executionId])) as any[])
    .map(row => dispatch(ctx, row.effect_id))
}

/** Physical delivery remains owned by correlated body evidence, not a worker's return. */
export function hasActionResultReceipt(ctx: StoreLeaseContext, effectId: string, workItemId: string): boolean {
  return Boolean(ctx.db.prepare(`SELECT 1 FROM execution_outbox o
    WHERE o.effect_id=? AND o.work_item_id=? AND o.status IN ('completed', 'cancelled')
      AND EXISTS (SELECT 1 FROM execution_events e WHERE e.execution_id=o.execution_id
        AND e.work_item_id=o.work_item_id AND e.kind IN ('physical_result', 'dispatch_cancelled'))`)
    .get(effectId, workItemId))
}

export function hasWorkResultReceipt(ctx: StoreLeaseContext, effectId: string, workItemId: string, payload: unknown): boolean {
  const row = ctx.db.prepare(`SELECT work_result_identity FROM execution_outbox
    WHERE effect_id=? AND work_item_id=? AND status IN ('completed', 'cancelled')`)
    .get(effectId, workItemId) as { work_result_identity: string | null } | undefined
  return Boolean(row?.work_result_identity && row.work_result_identity === contentHash(payload))
}
