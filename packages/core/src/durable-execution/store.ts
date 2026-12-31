import type { Priority } from '../queue/types.js'
import type { SvelteFlowGraph } from '../graph/cognitive-graph-schema.js'
import Database from 'better-sqlite3'
import { randomUUID } from 'node:crypto'
import { type ObservationHistoryQuery, type VisualObservationRecord } from '../robot/visual-observation.js'
import type { EnvironmentVisualFrame } from '../types/environment.js'
import {
  ExecutionConflictError,
  type CheckpointTransition, type DispatchRecord,
  type ExecutionDefinition, type ExecutionEvent, type ExecutionLease,
  type ExecutionRecord, type NewExecutionEvent, type StepCursorPhase,
} from './types.js'
import {
  canonicalJSON,
  commitStoreDocument,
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
import * as projections from './store-projections.js'
import * as settlement from './store-resume-settlement.js'
import * as outbox from './store-outbox-delivery.js'
import * as leases from './store-leases.js'
import * as stepState from './store-step-state.js'
export { canonicalJSON, contentHash } from './store-codec.js'
export type { CommitStepParams, CommitStepResult, StepStateRecord } from './store-step-state.js'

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

  private projectionContext(): projections.StoreProjectionContext {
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

  private settlementContext(): settlement.StoreSettlementContext {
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
      readEvent: row => leases.readEvent(this.leaseContext(), row),
      insertEvent: (executionId, event) => leases.insertEvent(this.leaseContext(), executionId, event),
      dispatch: effectId => this.dispatch(effectId),
      dispatches: executionId => this.dispatches(executionId),
      insertDispatch: (executionId, checkpointId, intent) => leases.insertDispatch(this.leaseContext(), executionId, checkpointId, intent),
      noteWaitStateChange: () => this.noteWaitStateChange(),
    }
  }

  private outboxContext(): outbox.StoreOutboxDeliveryContext {
    return {
      ...this.settlementContext(),
      find: executionId => this.find(executionId),
      entry: executionId => this.entry(executionId),
    }
  }

  private leaseContext(): leases.StoreLeaseContext {
    return {
      db: this.db,
      stmt: sql => this.stmt(sql),
      codec: this.codec,
      originRuntimeId: this.originRuntimeId,
      decodeDocument: (value, fieldPath) => this.decodeDocument(value, fieldPath),
      encodeDocument: (executionId, value) => this.encodeDocument(executionId, value),
      stageDocument: value => this.stageDocument(value),
      commitDocument: (executionId, document) => this.commitDocument(executionId, document),
      get: executionId => this.get(executionId),
      assertDefinition: (executionId, executable) => this.assertDefinition(executionId, executable),
      indexExecutionNodes: (executionId, username, definition, createdAt) =>
        this.indexExecutionNodes(executionId, username, definition, createdAt),
      noteWaitStateChange: () => this.noteWaitStateChange(),
      settlementContext: () => this.settlementContext(),
    }
  }

  private stepStateContext(): stepState.StoreStepStateContext {
    return {
      db: this.db,
      stmt: sql => this.stmt(sql),
      decodeDocument: (value, fieldPath, stagedBlobs) => this.decodeDocument(value, fieldPath, stagedBlobs),
      stageDocument: value => this.stageDocument(value),
      commitDocument: (executionId, document) => this.commitDocument(executionId, document),
      get: executionId => this.get(executionId),
      list: username => this.list(username),
      assertLease: lease => this.assertLease(lease),
      hasLiveWriter: executionId => this.hasLiveWriter(executionId),
      dispatches: executionId => this.dispatches(executionId),
      commitTransition: (executionId, checkpointId, transition) => this.commitTransition(executionId, checkpointId, transition),
      settleObsoleteRecoveryDispatches: executionId => this.settleObsoleteRecoveryDispatches(executionId),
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
    return leases.enter(this.leaseContext(), username, definition, admissionKey, bootstrap, priority)
  }

  /** Atomically admit a fresh waiting execution with an initial coordinator_work dispatch. */
  enterWaitingWork(params: leases.EnterWaitingWorkParams): ExecutionRecord {
    return leases.enterWaitingWork(this.leaseContext(), params)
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

  projectedTasks(username: string, options?: projections.ProjectedTasksOptions): { currentTask: import('./types.js').ExecutionObjective | null; parkedGoals: import('./types.js').ExecutionObjective[] } {
    return projections.queryProjectedTasks(this.projectionContext(), username, options)
  }

  frame(executionId: string, frameId: string): EnvironmentVisualFrame | null {
    const row = this.db.prepare('SELECT frame FROM execution_frames WHERE execution_id = ? AND frame_id = ?').get(executionId, frameId) as any
    return row ? this.decodeDocument(row.frame) : null
  }

  observationHistory(executionId: string, query: ObservationHistoryQuery): VisualObservationRecord[] {
    return projections.queryObservationHistory(this.projectionContext(), executionId, query)
  }

  observationFrames(executionId: string, observation: VisualObservationRecord) {
    return projections.queryObservationFrames(this.projectionContext(), executionId, observation)
  }

  readObservationHistory(executionId: string, query: ObservationHistoryQuery) {
    return projections.readStoreObservationHistory(this.projectionContext(), executionId, query)
  }

  settle(lease: ExecutionLease, status: 'completed' | 'waiting' | 'failed', waitingReason?: string): void {
    return settlement.settle(this.settlementContext(), lease, status, waitingReason)
  }

  create(username: string, definition: ExecutionDefinition, executionId = randomUUID(), priority?: Priority): ExecutionRecord {
    return leases.create(this.leaseContext(), username, definition, executionId, priority)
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
      ...(row.cursor_phase ? { cursorPhase: row.cursor_phase as StepCursorPhase } : {}),
      ...(row.execution_kind ? { executionKind: row.execution_kind as string } : {}),
      ...(row.steerable !== null && row.steerable !== undefined ? { steerable: Boolean(row.steerable) } : {}),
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
    return projections.queryActiveExecutions(this.projectionContext(), username)
  }

  recoveryExecutions(unfinishedExecutionIds: string[]): ExecutionRecord[] {
    return projections.queryRecoveryExecutions(this.projectionContext(), unfinishedExecutionIds)
  }

  waitingFor(username: string, reasons: string[]): ExecutionRecord[] {
    return projections.queryWaitingExecutions(this.projectionContext(), username, reasons)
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
    yield* projections.iterateNodeExecutionsQuery(this.projectionContext(), username, nodeType, newestFirst, dispatchFilter)
  }

  workExecutions(username: string, workItemId: string): ExecutionRecord[] {
    return projections.queryWorkExecutions(this.projectionContext(), username, workItemId)
  }

  executionWork(executionId: string): DispatchRecord | null {
    return projections.queryExecutionWork(this.projectionContext(), executionId)
  }

  summaries(username: string, terminalHistoryCount?: number) {
    return projections.queryExecutionSummaries(this.projectionContext(), username, terminalHistoryCount)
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
    leases.pinGraph(this.leaseContext(), lease, invocationId, executable, graph)
  }

  claim(executionId: string, executable: ExecutionDefinition, owner = randomUUID(), leaseMs = 30_000,
    resumeAttempt?: { effectId: string; workItemId: string }): ExecutionLease {
    return leases.claim(this.leaseContext(), executionId, executable, owner, leaseMs, resumeAttempt)
  }

  /** A finite worker writes its own graph namespace, not the parent's checkpoint head. */
  claimGraph(executionId: string, invocationId: string, executable: ExecutionDefinition,
    owner = randomUUID(), leaseMs = 30_000, graph?: SvelteFlowGraph): ExecutionLease {
    return leases.claimGraph(this.leaseContext(), executionId, invocationId, executable, owner, leaseMs, graph)
  }

  hasLiveWriter(executionId: string): boolean {
    return leases.hasLiveWriter(this.leaseContext(), executionId)
  }

  assertLease(lease: ExecutionLease): void {
    leases.assertLease(this.leaseContext(), lease)
  }

  renew(lease: ExecutionLease, leaseMs = 30_000): void {
    leases.renew(this.leaseContext(), lease, leaseMs)
  }

  release(lease: ExecutionLease): void {
    leases.release(this.leaseContext(), lease)
  }

  appendEvent(executionId: string, event: NewExecutionEvent): ExecutionEvent {
    return leases.appendEvent(this.leaseContext(), executionId, event)
  }

  recordEvent(executionId: string, kind: string, payload: unknown, eventId = randomUUID()): ExecutionEvent {
    if (kind === 'subconscious_park') return this.deliverEvent(executionId, { eventId, kind, payload })
    return this.appendEvent(executionId, { eventId, kind, payload })
  }

  findEvent(executionId: string, eventId: string): ExecutionEvent | null {
    return leases.findEvent(this.leaseContext(), executionId, eventId)
  }

  event(executionId: string, eventId: string): ExecutionEvent {
    return leases.event(this.leaseContext(), executionId, eventId)
  }

  events(executionId: string, afterSequence = 0): ExecutionEvent[] {
    return leases.events(this.leaseContext(), executionId, afterSequence)
  }

  /** Activity's latest result plus its selected action's receipt, if different.
   * Full ordered evidence remains available through events/execution context. */
  activityResults(executionId: string, actionId?: string): ExecutionEvent[] {
    return leases.activityResults(this.leaseContext(), executionId, actionId)
  }

  commitStep<TState>(lease: ExecutionLease, params: stepState.CommitStepParams<TState>): stepState.CommitStepResult {
    return stepState.commitStep(this.stepStateContext(), lease, params)
  }

  readStepState<TState = Record<string, unknown>>(executionId: string): stepState.StepStateRecord<TState> | null {
    return stepState.readStepState<TState>(this.stepStateContext(), executionId)
  }

  deleteTerminalExecution(executionId: string, allowIdle = false): void {
    stepState.deleteTerminalExecution(this.stepStateContext(), executionId, allowIdle)
  }

  assertProfileHistoryCanBeReset(username: string): void {
    stepState.assertProfileHistoryCanBeReset(this.stepStateContext(), username)
  }

  resetProfileHistory(username: string): number {
    return stepState.resetProfileHistory(this.stepStateContext(), username)
  }

  pruneTerminal(before: number, unfinishedWork = new Set<string>()): number {
    return stepState.pruneTerminal(this.stepStateContext(), before, unfinishedWork)
  }

  commitTransition(executionId: string, checkpointId: string, transition: CheckpointTransition): void {
    return settlement.commitTransition(this.settlementContext(), executionId, checkpointId, transition)
  }

  dispatch(effectId: string): DispatchRecord {
    return leases.dispatch(this.leaseContext(), effectId)
  }

  dispatches(executionId: string): DispatchRecord[] {
    return leases.dispatches(this.leaseContext(), executionId)
  }

  confirmUndispatched(effectId: string, receipt: Pick<import('../queue/types.js').QueuedTask,
    'id' | 'state' | 'durable' | 'startedAt' | 'bodyLease'>): ExecutionEvent {
    return outbox.confirmUndispatched(this.outboxContext(), effectId, receipt)
  }

  pendingDispatches(executionId?: string): DispatchRecord[] {
    return leases.pendingDispatches(this.leaseContext(), executionId)
  }

  assertDispatchable(effectId: string): DispatchRecord {
    return outbox.assertDispatchable(this.outboxContext(), effectId)
  }

  acknowledgeAdmission(effectId: string, workItemId: string): DispatchRecord {
    return outbox.acknowledgeAdmission(this.outboxContext(), effectId, workItemId)
  }

  acceptAction(effectId: string): DispatchRecord {
    return outbox.acceptAction(this.outboxContext(), effectId)
  }

  recordActionAcceptance(effectId: string, receipt: outbox.ClaimedActionReceipt): DispatchRecord {
    return outbox.recordActionAcceptance(this.outboxContext(), effectId, receipt)
  }

  recordResult(executionId: string, actionId: string, event: NewExecutionEvent, uncertain = false, notExecuted = false,
    receipt?: outbox.ClaimedActionReceipt, evidence?: outbox.ActionResultEvidence): ExecutionEvent {
    return outbox.recordResult(this.outboxContext(), executionId, actionId, event, uncertain, notExecuted, receipt, evidence)
  }

  deliverActionResult(executionId: string, actionId: string, event: NewExecutionEvent, uncertain = false, notExecuted = false,
    receipt?: outbox.ClaimedActionReceipt, evidence?: outbox.ActionResultEvidence): ExecutionEvent {
    return outbox.deliverActionResult(this.outboxContext(), executionId, actionId, event, uncertain, notExecuted, receipt, evidence)
  }

  deliverEvent(executionId: string, event: NewExecutionEvent): ExecutionEvent {
    return outbox.deliverEvent(this.outboxContext(), executionId, event)
  }

  /** Delivery/audit receipts do not themselves require another model decision. */
  hasPendingInput(executionId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM execution_events e JOIN executions x USING(execution_id)
      WHERE e.execution_id = ? AND e.sequence > x.processed_sequence
      AND e.kind IN ('user_steering','autonomy_trigger') LIMIT 1`).get(executionId))
  }

  deliverExecutionInput(effectId: string): void {
    outbox.deliverExecutionInput(this.outboxContext(), effectId)
  }

  rejectExecutionInput(effectId: string, reason: string): ExecutionEvent {
    return outbox.rejectExecutionInput(this.outboxContext(), effectId, reason)
  }

  /** Finish delivery of an already-exhausted or input-parked graph without re-running its executable. */
  settleEffectDelivery(executionId: string): boolean {
    return settlement.settleEffectDelivery(this.settlementContext(), executionId)
  }

  settleObsoleteRecoveryDispatches(executionId: string): void {
    return settlement.settleObsoleteRecoveryDispatches(this.settlementContext(), executionId)
  }

  requestRecovery(executionId: string, interruptedWorkId?: string): void {
    return settlement.requestRecovery(this.settlementContext(), executionId, interruptedWorkId)
  }

  /** Physical delivery remains owned by correlated body evidence, not a worker's return. */
  hasActionResultReceipt(effectId: string, workItemId: string): boolean {
    return leases.hasActionResultReceipt(this.leaseContext(), effectId, workItemId)
  }

  hasWorkResultReceipt(effectId: string, workItemId: string, payload: unknown): boolean {
    return leases.hasWorkResultReceipt(this.leaseContext(), effectId, workItemId, payload)
  }

  deliverWorkResult(effectId: string, workItemId: string,
    payload: { state: string; result?: unknown; error?: unknown }, graphResults?: unknown[]): ExecutionEvent | null {
    return outbox.deliverWorkResult(this.outboxContext(), effectId, workItemId, payload, graphResults)
  }

  completeProjection(effectId: string): void {
    outbox.completeProjection(this.outboxContext(), effectId)
  }

  cancel(executionId: string, event: NewExecutionEvent): ExecutionEvent {
    return settlement.cancel(this.settlementContext(), executionId, event)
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
