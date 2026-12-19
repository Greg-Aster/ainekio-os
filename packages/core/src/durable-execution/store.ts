import type { Priority } from '../queue/types.js'
import type { SvelteFlowGraph } from '../cognitive-graph-schema.js'
import Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { type ObservationHistoryQuery, type VisualObservationRecord } from '../visual-observation.js'
import type { EnvironmentVisualFrame } from '../types/environment.js'
import {
  ExecutionCancelledError, ExecutionConflictError, ExecutionBusyError,
  type CheckpointTransition, type DispatchIntent, type DispatchRecord,
  type ExecutionDefinition, type ExecutionEvent, type ExecutionLease,
  type ExecutionRecord, type NewExecutionEvent,
} from './types.js'
import {
  canonicalJSON,
  commitStoreDocument,
  contentHash,
  decodeStoreDocument,
  stageStoreDocument,
  type DocumentReadScope,
  type FrozenObjectCache,
  type StoreDocumentCodec,
} from './store-codec.js'
import {
  initializeExecutionStoreDatabase,
  prepareExecutionStoreDirectory,
} from './store-schema.js'
import {
  iterateNodeExecutionsQuery,
  queryActiveExecutions,
  queryExecutionSummaries,
  queryExecutionWork,
  queryObservationFrames,
  queryObservationHistory,
  queryProjectedTasks,
  queryRecoveryExecutions,
  queryWaitingExecutions,
  queryWorkExecutions,
  readStoreObservationHistory,
  type StoreProjectionContext,
} from './store-projections.js'
import {
  cancel,
  commitTransition,
  flushDeferredResume,
  requestRecovery,
  settle,
  settleEffectDelivery,
  settleObsoleteRecoveryDispatches,
  type StoreSettlementContext,
} from './store-resume-settlement.js'
import {
  acknowledgeAdmission,
  acceptAction,
  assertDispatchable,
  completeProjection,
  confirmUndispatched,
  deliverActionResult,
  deliverEvent,
  deliverExecutionInput,
  deliverWorkResult,
  recordActionAcceptance,
  recordResult,
  rejectExecutionInput,
  type ActionResultEvidence,
  type ClaimedActionReceipt,
  type StoreOutboxDeliveryContext,
} from './store-outbox-delivery.js'
export { canonicalJSON, contentHash } from './store-codec.js'

/**
 * The graph checkpointer's database, not a second job queue. SQLite owns event
 * order, checkpoint heads and outbound intent. Work Coordinator owns admitted
 * job lifecycle; its receipt is attached here by the idempotent relay.
 */
export class ExecutionStore {
  private static waitGeneration = 0

  static currentWaitGeneration(): number {
    return ExecutionStore.waitGeneration
  }

  private noteWaitStateChange(): void {
    ExecutionStore.waitGeneration += 1
  }

  readonly db: Database.Database
  readonly hasCheckpointSchema: boolean
  private readonly statements = new Map<string, Database.Statement>()
  private readonly frozenObjects: FrozenObjectCache = new WeakMap()
  private readonly definitionDecodeCache = new Map<string, ExecutionDefinition>()
  private readScope: DocumentReadScope | null = null

  constructor(
    filename: string,
    readonly codec: StoreDocumentCodec = { encode: canonicalJSON, decode: JSON.parse as (text: string) => any },
    private readonly originRuntimeId?: string,
  ) {
    prepareExecutionStoreDirectory(filename)
    this.db = new Database(filename)
    try {
      const { hasCheckpointSchema } = initializeExecutionStoreDatabase({
        db: this.db,
        filename,
        codec: this.codec,
        decodeDocument: (value, fieldPath) => this.decodeDocument(value, fieldPath),
        indexExecutionNodes: (executionId, username, definition, createdAt) =>
          this.indexExecutionNodes(executionId, username, definition, createdAt),
      })
      this.hasCheckpointSchema = hasCheckpointSchema
    } catch (error) {
      this.statements.clear()
      try { this.db.close() } catch {}
      throw error
    }
  }

  stmt(sql: string): Database.Statement {
    let cached = this.statements.get(sql)
    if (!cached) {
      cached = this.db.prepare(sql)
      this.statements.set(sql, cached)
    }
    return cached
  }

  private projectionContext(): StoreProjectionContext {
    return {
      db: this.db,
      stmt: sql => this.stmt(sql),
      codec: this.codec,
      decodeDocument: (value, fieldPath) => this.decodeDocument(value, fieldPath),
      executionRecord: row => this.executionRecord(row),
      get: executionId => this.get(executionId),
      dispatch: effectId => this.dispatch(effectId),
    }
  }

  private settlementContext(): StoreSettlementContext {
    return {
      db: this.db,
      stmt: sql => this.stmt(sql),
      decodeDocument: (value, fieldPath) => this.decodeDocument(value, fieldPath),
      encodeDocument: (executionId, value) => this.encodeDocument(executionId, value),
      get: executionId => this.get(executionId),
      assertLease: lease => this.assertLease(lease),
      hasLiveWriter: executionId => this.hasLiveWriter(executionId),
      hasPendingInput: executionId => this.hasPendingInput(executionId),
      frame: (executionId, frameId) => this.frame(executionId, frameId),
      event: (executionId, eventId) => this.event(executionId, eventId),
      findEvent: (executionId, eventId) => this.findEvent(executionId, eventId),
      events: (executionId, afterSequence) => this.events(executionId, afterSequence),
      readEvent: row => this.readEvent(row),
      insertEvent: (executionId, event) => this.insertEvent(executionId, event),
      dispatch: effectId => this.dispatch(effectId),
      dispatches: executionId => this.dispatches(executionId),
      insertDispatch: (executionId, checkpointId, intent) => this.insertDispatch(executionId, checkpointId, intent),
      noteWaitStateChange: () => this.noteWaitStateChange(),
    }
  }

  private outboxContext(): StoreOutboxDeliveryContext {
    return {
      ...this.settlementContext(),
      find: executionId => this.find(executionId),
      entry: executionId => this.entry(executionId),
    }
  }

  /** Reuse decoded immutable checkpoint envelopes and blobs within one synchronous read pass. */
  withDocumentReadScope<T>(fn: () => T): T {
    if (this.readScope) return fn()
    this.readScope = { envelopes: new Map(), blobs: new Map() }
    try {
      const result = fn()
      if (result && typeof (result as unknown as { then?: unknown }).then === 'function') {
        throw new Error('withDocumentReadScope requires a synchronous callback')
      }
      return result
    } finally {
      this.readScope = null
    }
  }

  close(): void {
    this.statements.clear()
    this.db.close()
  }

  retirements(): string[] {
    return (this.db.prepare('SELECT execution_id FROM execution_retirements').all() as { execution_id: string }[]).map(row => row.execution_id)
  }

  isRetired(executionId: string): boolean {
    return Boolean(this.db.prepare('SELECT 1 FROM execution_retirements WHERE execution_id=?').get(executionId))
  }

  acknowledgeRetirement(executionId: string): void {
    this.db.prepare('DELETE FROM execution_retirements WHERE execution_id=?').run(executionId)
  }

  admittedExecutionId(username: string, admissionKey: string): string | null {
    const row = this.db.prepare('SELECT execution_id FROM execution_entries WHERE admission_key = ?')
      .get(`${username}:${admissionKey}`) as { execution_id: string } | undefined
    return row?.execution_id ?? null
  }

  enter(username: string, definition: ExecutionDefinition, admissionKey: string, bootstrap: unknown, priority?: Priority): ExecutionRecord {
    return this.db.transaction(() => {
      const key = `${username}:${admissionKey}`
      const previous = this.stmt('SELECT execution_id FROM execution_entries WHERE admission_key = ?').get(key) as any
      if (previous) {
        this.assertDefinition(previous.execution_id, definition)
        return this.get(previous.execution_id)
      }
      const record = this.create(username, definition, undefined, priority)
      this.stmt('INSERT INTO execution_entries VALUES (?, ?, ?)')
        .run(record.executionId, key, this.encodeDocument(record.executionId, bootstrap))
      return record
    }).immediate()
  }

  /** Atomically admit a fresh waiting execution with an initial coordinator_work dispatch. */
  enterWaitingWork(params: {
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
  }): ExecutionRecord {
    const { username, definition, admissionKey, bootstrap, priority, transitionId, effectId, payload } = params
    const waitingReason = params.waitingReason ?? 'agent_result'
    if (!username.trim() || !definition.graphId || !definition.graphHash || !definition.runtimeVersion
      || !Number.isInteger(definition.checkpointSchemaVersion)) throw new Error('Incomplete execution identity')
    const stagedBootstrap = this.stageDocument(bootstrap)
    const stagedPayload = this.stageDocument(payload)
    const transitionIdentity = contentHash({
      transitionId,
      dispatches: [{ effectId, kind: 'coordinator_work', payload }],
    })
    const executionId = randomUUID()
    const dispatchIdentity = contentHash({ executionId, effectId, kind: 'coordinator_work', payload })
    const source = payload as { metadata?: { producer?: unknown; requestedBy?: unknown }; input?: { triggeredBy?: unknown } } | null
    const origins = [source?.metadata?.producer, source?.metadata?.requestedBy, source?.input?.triggeredBy]
      .map(value => typeof value === 'string' ? value : null)
    const encodedDef = this.codec.encode(definition)

    return this.db.transaction(() => {
      const key = `${username}:${admissionKey}`
      const previous = this.stmt('SELECT execution_id FROM execution_entries WHERE admission_key = ?').get(key) as { execution_id: string } | undefined
      if (previous) {
        this.assertDefinition(previous.execution_id, definition)
        return this.get(previous.execution_id)
      }
      const now = Date.now()
      this.stmt(`INSERT INTO executions
        (execution_id, username, definition, status, owner_generation, created_at, updated_at, origin_runtime_id, priority)
        VALUES (?, ?, ?, 'waiting', 1, ?, ?, ?, ?)`)
        .run(executionId, username, encodedDef, now, now, this.originRuntimeId ?? null, priority ?? null)
      this.indexExecutionNodes(executionId, username, definition, now)
      this.commitDocument(executionId, stagedBootstrap)
      this.stmt('INSERT INTO execution_entries VALUES (?, ?, ?)').run(executionId, key, stagedBootstrap.encoded)
      this.stmt('INSERT INTO execution_waits VALUES (?, ?)').run(executionId, waitingReason)
      this.commitDocument(executionId, stagedPayload)
      this.stmt(`INSERT INTO execution_outbox
        (effect_id, execution_id, checkpoint_id, kind, payload, identity, action_id, attempt_generation, producer, requested_by, triggered_by)
        VALUES (?, ?, 'bootstrap', 'coordinator_work', ?, ?, NULL, NULL, ?, ?, ?)`)
        .run(effectId, executionId, stagedPayload.encoded, dispatchIdentity, ...origins)
      this.stmt('INSERT INTO execution_transitions VALUES (?, ?, ?)').run(executionId, transitionId, transitionIdentity)
      this.noteWaitStateChange()
      params.afterEnter?.()
      return {
        executionId,
        username,
        definition,
        ...(this.originRuntimeId ? { originRuntimeId: this.originRuntimeId } : {}),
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

  entry(executionId: string): any {
    const row = this.db.prepare('SELECT bootstrap FROM execution_entries WHERE execution_id = ?').get(executionId) as { bootstrap: string } | undefined
    if (!row) throw new Error(`Execution ${executionId} has no admitted input`)
    return this.decodeDocument(row.bootstrap)
  }

  entryOrNull(executionId: string, path: readonly (string | number)[] = []): any | null {
    const row = this.db.prepare('SELECT bootstrap FROM execution_entries WHERE execution_id = ?').get(executionId) as { bootstrap: string } | undefined
    return row ? this.decodeDocument(row.bootstrap, path) : null
  }

  task(executionId: string): import('./types.js').ExecutionObjective | null {
    const row = this.db.prepare('SELECT task FROM execution_task WHERE execution_id = ?').get(executionId) as any
    return row ? this.decodeDocument(row.task) : null
  }

  projectedTasks(username: string): { currentTask: import('./types.js').ExecutionObjective | null; parkedGoals: import('./types.js').ExecutionObjective[] } {
    return queryProjectedTasks(this.projectionContext(), username)
  }

  frame(executionId: string, frameId: string): EnvironmentVisualFrame | null {
    const row = this.db.prepare('SELECT frame FROM execution_frames WHERE execution_id = ? AND frame_id = ?').get(executionId, frameId) as any
    return row ? this.decodeDocument(row.frame) : null
  }

  observationHistory(executionId: string, query: ObservationHistoryQuery): VisualObservationRecord[] {
    return queryObservationHistory(this.projectionContext(), executionId, query)
  }

  observationFrames(executionId: string, observation: VisualObservationRecord) {
    return queryObservationFrames(this.projectionContext(), executionId, observation)
  }

  readObservationHistory(executionId: string, query: ObservationHistoryQuery) {
    return readStoreObservationHistory(this.projectionContext(), executionId, query)
  }

  settle(lease: ExecutionLease, status: 'completed' | 'waiting' | 'failed', waitingReason?: string): void {
    return settle(this.settlementContext(), lease, status, waitingReason)
  }

  create(username: string, definition: ExecutionDefinition, executionId = randomUUID(), priority?: Priority): ExecutionRecord {
    if (!username.trim() || !definition.graphId || !definition.graphHash || !definition.runtimeVersion
      || !Number.isInteger(definition.checkpointSchemaVersion)) throw new Error('Incomplete execution identity')
    return this.db.transaction(() => {
      const now = Date.now()
      this.stmt(`INSERT INTO executions
        (execution_id, username, definition, status, created_at, updated_at, origin_runtime_id, priority) VALUES (?, ?, ?, 'running', ?, ?, ?, ?)`)
        .run(executionId, username, this.codec.encode(definition), now, now, this.originRuntimeId ?? null, priority ?? null)
      this.indexExecutionNodes(executionId, username, definition, now)
      return this.get(executionId)
    }).immediate()
  }

  private indexExecutionNodes(executionId: string, username: string, definition: ExecutionDefinition, createdAt: number): void {
    const insert = this.stmt('INSERT INTO execution_nodes (execution_id, username, node_type, created_at) VALUES (?, ?, ?, ?)')
    for (const nodeType of Object.keys(definition.nodeVersions)) insert.run(executionId, username, nodeType, createdAt)
  }

  get(executionId: string): ExecutionRecord {
    const record = this.find(executionId)
    if (!record) throw new Error(`Unknown execution ${executionId}`)
    return record
  }

  find(executionId: string): ExecutionRecord | null {
    const row = this.stmt('SELECT e.*, w.reason AS waiting_reason FROM executions e LEFT JOIN execution_waits w USING(execution_id) WHERE e.execution_id=?').get(executionId) as any
    return row ? this.executionRecord(row) : null
  }

  private executionRecord(row: any): ExecutionRecord {
    const rawDef = String(row.definition)
    let definition: ExecutionDefinition | undefined
    if (!rawDef.startsWith('{"encrypted":')) {
      definition = this.definitionDecodeCache.get(rawDef)
      if (!definition) {
        definition = this.codec.decode(rawDef)
        if (this.definitionDecodeCache.size >= 128) this.definitionDecodeCache.clear()
        this.definitionDecodeCache.set(rawDef, definition!)
      }
    } else {
      definition = this.codec.decode(rawDef)
    }
    return {
      executionId: row.execution_id, username: row.username, definition: definition!,
      originRuntimeId: row.origin_runtime_id ?? undefined,
      ...(row.priority ? { priority: row.priority as Priority } : {}),
      status: row.status, waitingReason: row.waiting_reason ?? undefined, checkpointVersion: row.checkpoint_version, lastSequence: row.last_sequence,
      lastProcessedSequence: row.processed_sequence, createdAt: row.created_at, updatedAt: row.updated_at,
      cancelledAt: row.cancelled_at, owner: row.owner, ownerGeneration: row.owner_generation,
      leaseUntil: row.lease_until,
    }
  }

  list(username?: string): ExecutionRecord[] {
    return [...this.iterate(username)]
  }

  active(username: string): ExecutionRecord[] {
    return queryActiveExecutions(this.projectionContext(), username)
  }

  recoveryExecutions(unfinishedExecutionIds: string[]): ExecutionRecord[] {
    return queryRecoveryExecutions(this.projectionContext(), unfinishedExecutionIds)
  }

  waitingFor(username: string, reasons: string[]): ExecutionRecord[] {
    return queryWaitingExecutions(this.projectionContext(), username, reasons)
  }

  /** Decode history on demand so a latest-state reader can stop at its record. */
  *iterate(username?: string, newestFirst = false): Generator<ExecutionRecord> {
    const query = 'SELECT e.*, w.reason AS waiting_reason FROM executions e LEFT JOIN execution_waits w USING(execution_id)'
    const order = newestFirst ? 'DESC' : 'ASC'
    const rows = username
      ? this.db.prepare(`${query} WHERE e.username = ? ORDER BY e.created_at ${order}`).iterate(username)
      : this.db.prepare(`${query} ORDER BY e.created_at ${order}`).iterate()
    for (const row of rows) yield this.executionRecord(row)
  }

  *iterateNodeExecutions(username: string, nodeType: string, newestFirst = false,
    dispatchFilter?: { originatingAgent: string; includeExecutionEvents?: boolean }): Generator<ExecutionRecord> {
    yield* iterateNodeExecutionsQuery(this.projectionContext(), username, nodeType, newestFirst, dispatchFilter)
  }

  workExecutions(username: string, workItemId: string): ExecutionRecord[] {
    return queryWorkExecutions(this.projectionContext(), username, workItemId)
  }

  executionWork(executionId: string): DispatchRecord | null {
    return queryExecutionWork(this.projectionContext(), executionId)
  }

  summaries(username: string, terminalHistoryCount?: number) {
    return queryExecutionSummaries(this.projectionContext(), username, terminalHistoryCount)
  }

  assertDefinition(executionId: string, executable: ExecutionDefinition): void {
    if (canonicalJSON(this.get(executionId).definition) !== canonicalJSON(executable)) {
      throw new ExecutionConflictError('Saved execution does not match the executable graph/schema/node versions')
    }
  }

  graphSnapshot(executionId: string, invocationId: string): SvelteFlowGraph | null {
    const row = this.db.prepare('SELECT graph FROM execution_graphs WHERE execution_id=? AND invocation_id=?')
      .get(executionId, invocationId) as { graph: string | null } | undefined
    return row?.graph ? this.decodeDocument(row.graph) : null
  }

  /** Child invocations share this execution; each pins the actual executable it first enters. */
  pinGraph(lease: ExecutionLease, invocationId: string, executable: ExecutionDefinition, graph?: SvelteFlowGraph): void {
    this.db.transaction(() => {
      this.assertLease(lease)
      const previous = this.db.prepare('SELECT definition FROM execution_graphs WHERE execution_id = ? AND invocation_id = ?')
        .get(lease.executionId, invocationId) as any
      if (previous) {
        if (canonicalJSON(this.codec.decode(previous.definition)) !== canonicalJSON(executable)) {
          throw new ExecutionConflictError('Saved child graph does not match its executable definition')
        }
      } else {
        this.db.prepare('INSERT INTO execution_graphs (execution_id, invocation_id, definition, graph) VALUES (?, ?, ?, ?)')
          .run(lease.executionId, invocationId, this.codec.encode(executable), graph ? this.encodeDocument(lease.executionId, graph) : null)
      }
    }).immediate()
  }

  claim(executionId: string, executable: ExecutionDefinition, owner = randomUUID(), leaseMs = 30_000,
    resumeAttempt?: { effectId: string; workItemId: string }): ExecutionLease {
    return this.db.transaction(() => {
      this.assertDefinition(executionId, executable)
      const state = this.get(executionId)
      if (state.cancelledAt !== null) throw new ExecutionCancelledError(executionId)
      if (state.status === 'completed' || state.status === 'failed') throw new ExecutionConflictError('Execution is terminal')
      const now = Date.now()
      if (state.owner && state.leaseUntil! > now) throw new ExecutionBusyError(state.leaseUntil!)
      const generation = state.ownerGeneration + 1
      this.stmt('UPDATE executions SET owner = ?, owner_generation = ?, lease_until = ? WHERE execution_id = ?')
        .run(owner, generation, now + leaseMs, executionId)
      if (resumeAttempt) {
        const dispatch = this.dispatch(resumeAttempt.effectId)
        if (dispatch.executionId !== executionId || dispatch.kind !== 'graph_resume'
          || dispatch.workItemId !== resumeAttempt.workItemId || dispatch.status !== 'accepted') {
          throw new ExecutionConflictError('Resume writer does not match its accepted Coordinator receipt')
        }
        this.db.prepare('UPDATE execution_outbox SET attempt_generation=? WHERE effect_id=?')
          .run(generation, dispatch.effectId)
      }
      return { executionId, owner, generation }
    }).immediate()
  }

  /** A finite worker writes its own graph namespace, not the parent's checkpoint head. */
  claimGraph(executionId: string, invocationId: string, executable: ExecutionDefinition,
    owner = randomUUID(), leaseMs = 30_000, graph?: SvelteFlowGraph): ExecutionLease {
    return this.db.transaction(() => {
      const state = this.get(executionId)
      if (state.cancelledAt !== null) throw new ExecutionCancelledError(executionId)
      if (state.status === 'completed' || state.status === 'failed') throw new ExecutionConflictError('Execution is terminal')
      this.db.prepare(`INSERT INTO execution_graphs (execution_id, invocation_id, definition, graph)
        VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`).run(executionId, invocationId, this.codec.encode(executable), graph ? this.encodeDocument(executionId, graph) : null)
      const writer = this.db.prepare('SELECT * FROM execution_graphs WHERE execution_id=? AND invocation_id=?')
        .get(executionId, invocationId) as any
      if (canonicalJSON(this.codec.decode(writer.definition)) !== canonicalJSON(executable)) {
        throw new ExecutionConflictError('Saved child graph does not match its executable definition')
      }
      const now = Date.now()
      if (writer.owner && writer.lease_until > now) throw new ExecutionBusyError(writer.lease_until)
      const generation = writer.owner_generation + 1
      this.db.prepare(`UPDATE execution_graphs SET owner=?, owner_generation=?, lease_until=?
        WHERE execution_id=? AND invocation_id=?`).run(owner, generation, now + leaseMs, executionId, invocationId)
      return { executionId, invocationId, owner, generation }
    }).immediate()
  }

  hasLiveWriter(executionId: string): boolean {
    const now = Date.now()
    return Boolean(this.db.prepare(`SELECT 1 FROM executions WHERE execution_id=? AND owner IS NOT NULL AND lease_until>?
      UNION ALL SELECT 1 FROM execution_graphs WHERE execution_id=? AND owner IS NOT NULL AND lease_until>? LIMIT 1`)
      .get(executionId, now, executionId, now))
  }

  private writerLocation(lease: ExecutionLease) {
    return lease.invocationId
      ? { table: 'execution_graphs', where: 'execution_id=? AND invocation_id=?', keys: [lease.executionId, lease.invocationId] }
      : { table: 'executions', where: 'execution_id=?', keys: [lease.executionId] }
  }

  assertLease(lease: ExecutionLease): void {
    const writer = this.writerLocation(lease)
    const state = this.stmt(`SELECT owner, owner_generation, lease_until FROM ${writer.table} WHERE ${writer.where}`)
      .get(...writer.keys) as any
    if (!state || state.owner !== lease.owner || state.owner_generation !== lease.generation || (state.lease_until ?? 0) <= Date.now()) {
      throw new ExecutionConflictError('Stale execution writer')
    }
  }

  renew(lease: ExecutionLease, leaseMs = 30_000): void {
    this.db.transaction(() => {
      this.assertLease(lease)
      const writer = this.writerLocation(lease)
      this.db.prepare(`UPDATE ${writer.table} SET lease_until=? WHERE ${writer.where}`)
        .run(Date.now() + leaseMs, ...writer.keys)
    }).immediate()
  }

  release(lease: ExecutionLease): void {
    this.db.transaction(() => {
      const writer = this.writerLocation(lease)
      this.stmt(`UPDATE ${writer.table} SET owner=NULL, lease_until=NULL
        WHERE ${writer.where} AND owner=? AND owner_generation=?`)
        .run(...writer.keys, lease.owner, lease.generation)
      if (!lease.invocationId) flushDeferredResume(this.settlementContext(), lease.executionId)
      this.settleEffectDelivery(lease.executionId)
    }).immediate()
  }

  appendEvent(executionId: string, event: NewExecutionEvent): ExecutionEvent {
    return this.db.transaction(() => this.insertEvent(executionId, event)).immediate()
  }

  recordEvent(executionId: string, kind: string, payload: unknown, eventId = randomUUID()): ExecutionEvent {
    if (kind === 'subconscious_park') {
      return this.deliverEvent(executionId, { eventId, kind, payload })
    }
    return this.appendEvent(executionId, { eventId, kind, payload })
  }

  private insertEvent(executionId: string, event: NewExecutionEvent): ExecutionEvent {
    if (!event.eventId || !event.kind) throw new Error('Execution event needs an identity and kind')
    const identity = contentHash(event)
    const previous = this.stmt('SELECT identity FROM execution_events WHERE execution_id = ? AND event_id = ?')
      .get(executionId, event.eventId) as { identity: string } | undefined
    if (previous) {
      if (previous.identity !== identity) throw new ExecutionConflictError('Event ID reused with different content')
      return this.event(executionId, event.eventId)
    }
    const row = this.stmt(`UPDATE executions SET last_sequence = last_sequence + 1, updated_at = ?
      WHERE execution_id = ? RETURNING last_sequence`).get(Date.now(), executionId) as any
    if (!row) throw new Error(`Unknown execution ${executionId}`)
    this.stmt(`INSERT INTO execution_events
      (execution_id, event_id, sequence, kind, payload, identity, parent_event_id, action_id, work_item_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(executionId, event.eventId, row.last_sequence, event.kind, this.encodeDocument(executionId, event.payload), identity,
        event.parentEventId ?? null, event.actionId ?? null, event.workItemId ?? null, Date.now())
    return this.event(executionId, event.eventId)
  }

  findEvent(executionId: string, eventId: string): ExecutionEvent | null {
    const row = this.stmt('SELECT * FROM execution_events WHERE execution_id = ? AND event_id = ?')
      .get(executionId, eventId) as any
    return row ? this.readEvent(row) : null
  }

  event(executionId: string, eventId: string): ExecutionEvent {
    const event = this.findEvent(executionId, eventId)
    if (!event) throw new Error(`Unknown execution event ${eventId}`)
    return event
  }

  private readEvent(row: any): ExecutionEvent {
    return {
      eventId: row.event_id, executionId: row.execution_id, sequence: row.sequence, kind: row.kind,
      payload: this.decodeDocument(row.payload), createdAt: row.created_at,
      ...(row.parent_event_id ? { parentEventId: row.parent_event_id } : {}),
      ...(row.action_id ? { actionId: row.action_id } : {}),
      ...(row.work_item_id ? { workItemId: row.work_item_id } : {}),
    }
  }

  events(executionId: string, afterSequence = 0): ExecutionEvent[] {
    return (this.stmt('SELECT * FROM execution_events WHERE execution_id = ? AND sequence > ? ORDER BY sequence')
      .all(executionId, afterSequence) as any[]).map(row => this.readEvent(row))
  }

  /** Activity's latest result plus its selected action's receipt, if different.
   * Full ordered evidence remains available through events/execution context. */
  activityResults(executionId: string, actionId?: string): ExecutionEvent[] {
    return (this.db.prepare(`SELECT * FROM execution_events WHERE execution_id=? AND sequence IN (
      SELECT MAX(sequence) FROM execution_events WHERE execution_id=? AND kind IN ('work_result','physical_result')
      UNION
      SELECT MAX(sequence) FROM execution_events WHERE execution_id=? AND kind='physical_result' AND action_id=?
    ) ORDER BY sequence`).all(executionId, executionId, executionId, actionId ?? null) as any[]).map(row => this.readEvent(row))
  }

  commitTransition(executionId: string, checkpointId: string, transition: CheckpointTransition): void {
    return commitTransition(this.settlementContext(), executionId, checkpointId, transition)
  }

  private insertDispatch(executionId: string, checkpointId: string, intent: DispatchIntent): void {
    const identity = contentHash({ executionId, ...intent })
    const previous = this.stmt('SELECT identity FROM execution_outbox WHERE effect_id = ?').get(intent.effectId) as any
    if (previous) {
      if (previous.identity !== identity) throw new ExecutionConflictError('Effect ID reused with different content')
      return
    }
    const source = intent.payload as { metadata?: { producer?: unknown; requestedBy?: unknown }; input?: { triggeredBy?: unknown } } | null
    const origins = [source?.metadata?.producer, source?.metadata?.requestedBy, source?.input?.triggeredBy]
      .map(value => typeof value === 'string' ? value : null)
    this.stmt(`INSERT INTO execution_outbox
      (effect_id, execution_id, checkpoint_id, kind, payload, identity, action_id, attempt_generation, producer, requested_by, triggered_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(intent.effectId, executionId, checkpointId, intent.kind, this.encodeDocument(executionId, intent.payload), identity,
        intent.actionId ?? null, intent.kind === 'graph_resume' ? this.get(executionId).ownerGeneration : null, ...origins)
  }

  dispatch(effectId: string): DispatchRecord {
    const row = this.stmt('SELECT * FROM execution_outbox WHERE effect_id = ?').get(effectId) as any
    if (!row) throw new Error(`Unknown dispatch ${effectId}`)
    return {
      effectId, executionId: row.execution_id, checkpointId: row.checkpoint_id, kind: row.kind,
      payload: this.decodeDocument(row.payload), status: row.status, workItemId: row.work_item_id,
      ...(row.action_id ? { actionId: row.action_id } : {}),
      ...(row.attempt_generation !== null ? { attemptGeneration: row.attempt_generation } : {}),
    }
  }

  dispatches(executionId: string): DispatchRecord[] {
    return (this.stmt('SELECT effect_id FROM execution_outbox WHERE execution_id = ? ORDER BY rowid')
      .all(executionId) as { effect_id: string }[]).map(row => this.dispatch(row.effect_id))
  }

  confirmUndispatched(effectId: string, receipt: Pick<import('../queue/types.js').QueuedTask,
    'id' | 'state' | 'durable' | 'startedAt' | 'bodyLease'>): ExecutionEvent {
    return confirmUndispatched(this.outboxContext(), effectId, receipt)
  }

  pendingDispatches(executionId?: string): DispatchRecord[] {
    return (this.stmt(`SELECT o.effect_id FROM execution_outbox o JOIN executions e USING(execution_id)
      WHERE o.status = 'pending' AND e.cancelled_at IS NULL AND e.status IN ('running', 'waiting', 'idle')
        ${executionId === undefined ? '' : 'AND o.execution_id=?'}`)
      .all(...(executionId === undefined ? [] : [executionId])) as any[])
      .map(row => this.dispatch(row.effect_id))
  }

  assertDispatchable(effectId: string): DispatchRecord {
    return assertDispatchable(this.outboxContext(), effectId)
  }

  acknowledgeAdmission(effectId: string, workItemId: string): DispatchRecord {
    return acknowledgeAdmission(this.outboxContext(), effectId, workItemId)
  }

  acceptAction(effectId: string): DispatchRecord {
    return acceptAction(this.outboxContext(), effectId)
  }

  recordActionAcceptance(effectId: string, receipt: ClaimedActionReceipt): DispatchRecord {
    return recordActionAcceptance(this.outboxContext(), effectId, receipt)
  }

  recordResult(executionId: string, actionId: string, event: NewExecutionEvent, uncertain = false, notExecuted = false,
    receipt?: ClaimedActionReceipt, evidence?: ActionResultEvidence): ExecutionEvent {
    return recordResult(this.outboxContext(), executionId, actionId, event, uncertain, notExecuted, receipt, evidence)
  }

  deliverActionResult(executionId: string, actionId: string, event: NewExecutionEvent, uncertain = false, notExecuted = false,
    receipt?: ClaimedActionReceipt, evidence?: ActionResultEvidence): ExecutionEvent {
    return deliverActionResult(this.outboxContext(), executionId, actionId, event, uncertain, notExecuted, receipt, evidence)
  }

  deliverEvent(executionId: string, event: NewExecutionEvent): ExecutionEvent {
    return deliverEvent(this.outboxContext(), executionId, event)
  }

  /** Delivery/audit receipts do not themselves require another model decision. */
  hasPendingInput(executionId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM execution_events e JOIN executions x USING(execution_id)
      WHERE e.execution_id = ? AND e.sequence > x.processed_sequence
      AND e.kind IN ('user_steering','autonomy_trigger') LIMIT 1`).get(executionId))
  }

  deliverExecutionInput(effectId: string): void {
    deliverExecutionInput(this.outboxContext(), effectId)
  }

  rejectExecutionInput(effectId: string, reason: string): ExecutionEvent {
    return rejectExecutionInput(this.outboxContext(), effectId, reason)
  }

  /** Finish delivery of an already-exhausted or input-parked graph without re-running its executable. */
  settleEffectDelivery(executionId: string): boolean {
    return settleEffectDelivery(this.settlementContext(), executionId)
  }

  settleObsoleteRecoveryDispatches(executionId: string): void {
    return settleObsoleteRecoveryDispatches(this.settlementContext(), executionId)
  }

  requestRecovery(executionId: string, interruptedWorkId?: string): void {
    return requestRecovery(this.settlementContext(), executionId, interruptedWorkId)
  }

  /** Physical delivery remains owned by correlated body evidence, not a worker's return. */
  hasActionResultReceipt(effectId: string, workItemId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM execution_outbox o
      WHERE o.effect_id=? AND o.work_item_id=? AND o.status IN ('completed', 'cancelled')
        AND EXISTS (SELECT 1 FROM execution_events e WHERE e.execution_id=o.execution_id
          AND e.work_item_id=o.work_item_id AND e.kind IN ('physical_result', 'dispatch_cancelled'))`)
      .get(effectId, workItemId))
  }

  hasWorkResultReceipt(effectId: string, workItemId: string, payload: unknown): boolean {
    const row = this.db.prepare(`SELECT work_result_identity FROM execution_outbox
      WHERE effect_id=? AND work_item_id=? AND status IN ('completed', 'cancelled')`)
      .get(effectId, workItemId) as { work_result_identity: string | null } | undefined
    return Boolean(row?.work_result_identity && row.work_result_identity === contentHash(payload))
  }

  deliverWorkResult(effectId: string, workItemId: string,
    payload: { state: string; result?: unknown; error?: unknown }, graphResults?: unknown[]): ExecutionEvent | null {
    return deliverWorkResult(this.outboxContext(), effectId, workItemId, payload, graphResults)
  }

  completeProjection(effectId: string): void {
    completeProjection(this.outboxContext(), effectId)
  }

  cancel(executionId: string, event: NewExecutionEvent): ExecutionEvent {
    return cancel(this.settlementContext(), executionId, event)
  }


  /** Content-addressed values retain complete evidence without copying it into every checkpoint/write. */
  stageDocument(value: unknown): { encoded: string; blobs: Map<string, string> } {
    return stageStoreDocument(this.codec, this.frozenObjects, value)
  }

  commitDocument(executionId: string, document: { blobs: Map<string, string> }): void {
    commitStoreDocument(this.db, sql => this.stmt(sql), executionId, document)
  }

  encodeDocument(executionId: string, value: unknown): string {
    const document = this.stageDocument(value)
    this.db.transaction(() => this.commitDocument(executionId, document)).immediate()
    return document.encoded
  }

  decodeDocument(value: string, path: readonly (string | number)[] = [], stagedBlobs?: ReadonlyMap<string, string>): any {
    return decodeStoreDocument(this.codec, sql => this.stmt(sql), this.readScope, value, path, stagedBlobs)
  }
}
