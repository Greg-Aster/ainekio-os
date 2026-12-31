/** Layer 1 settlement & deferred-resume leaf. Executes through the injected store
 * context and never imports `./store.js`; ExecutionStore binds its members here. */
import type Database from 'better-sqlite3'
import { validateVisualObservation } from '../robot/visual-observation.js'
import { immutableEnvironmentVisualFrame } from '../infrastructure/environment-timing.js'
import type { EnvironmentVisualFrame } from '../types/environment.js'
import {
  ExecutionCancelledError,
  ExecutionConflictError,
  type CheckpointTransition,
  type DispatchIntent,
  type DispatchRecord,
  type ExecutionEvent,
  type ExecutionLease,
  type ExecutionObjective,
  type ExecutionRecord,
  type NewExecutionEvent,
} from './types.js'
import { contentHash } from './store-codec.js'

export interface StoreSettlementContext {
  db: Database.Database
  stmt: (sql: string) => Database.Statement
  decodeDocument: (value: string, path?: readonly (string | number)[]) => any
  encodeDocument: (executionId: string, value: unknown) => string
  get: (executionId: string) => ExecutionRecord
  assertLease: (lease: ExecutionLease) => void
  hasLiveWriter: (executionId: string) => boolean
  hasPendingInput: (executionId: string) => boolean
  frame: (executionId: string, frameId: string) => EnvironmentVisualFrame | null
  event: (executionId: string, eventId: string) => ExecutionEvent
  findEvent: (executionId: string, eventId: string) => ExecutionEvent | null
  events: (executionId: string, afterSequence?: number) => ExecutionEvent[]
  readEvent: (row: any) => ExecutionEvent
  insertEvent: (executionId: string, event: NewExecutionEvent) => ExecutionEvent
  dispatch: (effectId: string) => DispatchRecord
  dispatches: (executionId: string) => DispatchRecord[]
  insertDispatch: (executionId: string, checkpointId: string, intent: DispatchIntent) => void
  noteWaitStateChange: () => void
}

export function isDisplayDispatch(effect: DispatchRecord): boolean {
  const payload = effect.payload as { type?: string; input?: { type?: string } }
  return effect.kind === 'coordinator_work' && payload.type === 'environment_command'
    && payload.input?.type === 'faceExpression'
}

export function isSpeechDispatch(effect: DispatchRecord): boolean {
  const payload = effect.payload as { type?: string; input?: { type?: string } }
  return effect.kind === 'coordinator_work' && payload.type === 'environment_command'
    && payload.input?.type === 'speak'
}

export function isUnawaitedDisplayDispatch(effect: DispatchRecord): boolean {
  if (!isDisplayDispatch(effect)) return false
  const input = (effect.payload as { input?: { displayBackground?: unknown; displayRelease?: unknown } }).input
  return input?.displayBackground === true || input?.displayRelease === true
}

export function hasPendingEffectDelivery(ctx: StoreSettlementContext, executionId: string, allowAdmittedUnawaitedDisplay = false): boolean {
  return ctx.dispatches(executionId).some(effect => effect.kind !== 'graph_resume'
    && ['pending', 'admitted', 'accepted', 'outcome_unknown'].includes(effect.status)
    && !(effect.kind === 'coordinator_work' && effect.status !== 'pending'
      && ((effect.payload as { executionScope?: string }).executionScope === 'independent'
        || (allowAdmittedUnawaitedDisplay && isUnawaitedDisplayDispatch(effect)))))
}

export function hasActiveGraphResume(ctx: StoreSettlementContext, executionId: string): boolean {
  return ctx.dispatches(executionId).some(effect => effect.kind === 'graph_resume'
    && ['pending', 'admitted', 'accepted'].includes(effect.status))
}

export function findDispatchForEvent(ctx: StoreSettlementContext, executionId: string, event: { workItemId?: string | null; actionId?: string | null }): DispatchRecord | null {
  const row = event.workItemId
    ? ctx.stmt('SELECT effect_id FROM execution_outbox WHERE execution_id = ? AND work_item_id = ?').get(executionId, event.workItemId) as { effect_id: string } | undefined
    : event.actionId
      ? ctx.stmt('SELECT effect_id FROM execution_outbox WHERE execution_id = ? AND action_id = ?').get(executionId, event.actionId) as { effect_id: string } | undefined
      : undefined
  return row ? ctx.dispatch(row.effect_id) : null
}

export function finishedEffectDelivery(ctx: StoreSettlementContext, executionId: string): boolean {
  const record = ctx.get(executionId)
  if (record.status !== 'waiting' || record.waitingReason !== 'effect_delivery') return false
  if (record.cursorPhase !== undefined) {
    return record.cursorPhase === 'draining' || record.cursorPhase === 'completed'
  }
  const stepRow = ctx.stmt('SELECT cursor_phase FROM execution_step_state WHERE execution_id = ?')
    .get(executionId) as { cursor_phase: string } | undefined
  if (stepRow) {
    return stepRow.cursor_phase === 'draining' || stepRow.cursor_phase === 'completed'
  }
  const head = ctx.db.prepare(`SELECT c.checkpoint FROM execution_heads h JOIN checkpoints c
    ON c.thread_id=h.execution_id AND c.checkpoint_ns=h.namespace AND c.checkpoint_id=h.checkpoint_id
    WHERE h.execution_id=? AND h.namespace=''`).get(executionId) as { checkpoint: Uint8Array } | undefined
  if (!head) return false
  const queue = ctx.decodeDocument(Buffer.from(head.checkpoint).toString('utf8'), ['json', 'channel_values', 'queue'])
  return Array.isArray(queue) && queue.length === 0
}

function isRunningWithActiveLease(execution: ExecutionRecord, now = Date.now()): boolean {
  return execution.status === 'running' && Boolean(execution.owner) && (execution.leaseUntil ?? 0) > now
}

export function hasDeferredResume(ctx: StoreSettlementContext, executionId: string): boolean {
  const row = ctx.stmt('SELECT deferred_resume_sequence, processed_sequence FROM executions WHERE execution_id=?')
    .get(executionId) as { deferred_resume_sequence: number; processed_sequence: number } | undefined
  return Boolean(row && row.deferred_resume_sequence > row.processed_sequence)
}

export function clearDeferredResume(ctx: StoreSettlementContext, executionId: string): void {
  ctx.stmt('UPDATE executions SET deferred_resume_sequence = 0, deferred_resume_event_id = NULL WHERE execution_id = ?')
    .run(executionId)
}

export function flushDeferredResume(ctx: StoreSettlementContext, executionId: string): void {
  const row = ctx.stmt(`SELECT status, cancelled_at, owner, lease_until, processed_sequence,
    deferred_resume_sequence, deferred_resume_event_id FROM executions WHERE execution_id = ?`)
    .get(executionId) as {
      status: ExecutionRecord['status']
      cancelled_at: number | null
      owner: string | null
      lease_until: number | null
      processed_sequence: number
      deferred_resume_sequence: number
      deferred_resume_event_id: string | null
    } | undefined
  if (!row || row.deferred_resume_sequence === 0) return
  if (row.status === 'running' && row.owner && (row.lease_until ?? 0) > Date.now()) return
  clearDeferredResume(ctx, executionId)
  if (row.cancelled_at !== null || ['completed', 'failed'].includes(row.status)) return
  if (row.deferred_resume_sequence <= row.processed_sequence) return
  if (finishedEffectDelivery(ctx, executionId)) {
    if (!ctx.hasPendingInput(executionId)) return
    const inputRow = ctx.stmt(`SELECT * FROM execution_events
      WHERE execution_id = ? AND sequence > ? AND kind IN ('user_steering', 'autonomy_trigger')
      ORDER BY sequence DESC LIMIT 1`).get(executionId, row.processed_sequence) as any
    if (inputRow) scheduleResume(ctx, ctx.readEvent(inputRow))
    return
  }
  const deferredEvent = row.deferred_resume_event_id
    ? ctx.findEvent(executionId, row.deferred_resume_event_id)
    : null
  if (deferredEvent) {
    scheduleResume(ctx, deferredEvent)
    return
  }
  const fallbackRow = ctx.stmt(`SELECT * FROM execution_events
    WHERE execution_id = ? AND sequence = ? LIMIT 1`).get(executionId, row.deferred_resume_sequence) as any
  if (fallbackRow) scheduleResume(ctx, ctx.readEvent(fallbackRow))
}

export function scheduleResume(ctx: StoreSettlementContext, event: ExecutionEvent): void {
  const execution = ctx.get(event.executionId)
  if (execution.cancelledAt !== null || ['completed', 'failed'].includes(execution.status)
    || event.sequence <= execution.lastProcessedSequence) return
  // Do not enqueue redundant graph_resume outbox rows while a live writer holds
  // an active lease on a running execution; defer until settle()/release() if
  // unconsumed events remain.
  if (isRunningWithActiveLease(execution)) {
    ctx.stmt(`UPDATE executions
      SET deferred_resume_event_id = CASE WHEN ? >= deferred_resume_sequence THEN ? ELSE deferred_resume_event_id END,
          deferred_resume_sequence = MAX(deferred_resume_sequence, ?)
      WHERE execution_id = ?`).run(event.sequence, event.eventId, event.sequence, event.executionId)
    return
  }
  if (execution.status === 'idle') {
    ctx.db.prepare("UPDATE executions SET status='running', updated_at=? WHERE execution_id=?")
      .run(Date.now(), event.executionId)
    ctx.db.prepare('DELETE FROM execution_waits WHERE execution_id=?').run(event.executionId)
    ctx.noteWaitStateChange()
  }
  if (coalescePendingEventResumes(ctx, event.executionId, event.sequence)) return
  const effectId = `${event.executionId}:resume:${event.eventId}`
  const previous = ctx.db.prepare('SELECT payload FROM execution_outbox WHERE effect_id=?').get(effectId) as { payload: string } | undefined
  ctx.insertDispatch(event.executionId, `event:${event.sequence}`, {
    effectId, kind: 'graph_resume',
    payload: previous ? ctx.decodeDocument(previous.payload) : { executionId: event.executionId, eventId: event.eventId },
  })
}

/** One unstarted wake covers the pending event range; the event log retains every input. */
function coalescePendingEventResumes(ctx: StoreSettlementContext, executionId: string, throughSequence = 0): boolean {
  const pending = ctx.stmt(`SELECT effect_id, checkpoint_id FROM execution_outbox
    WHERE execution_id=? AND kind='graph_resume' AND status IN ('pending','admitted')
      AND checkpoint_id LIKE 'event:%' ORDER BY rowid`)
    .all(executionId) as { effect_id: string; checkpoint_id: string }[]
  if (!pending.length) return false
  // event:N is the wake's processed-sequence boundary, not its immutable
  // admission payload. Extending it never changes an admitted work identity.
  const through = Math.max(throughSequence, ...pending.map(row => Number(row.checkpoint_id.slice(6))))
  ctx.db.prepare('UPDATE execution_outbox SET checkpoint_id=? WHERE effect_id=?')
    .run(`event:${through}`, pending[0].effect_id)
  // Older runtimes admitted one wake per event. Their unstarted deliveries
  // are covered by the retained wake and settle through normal receipt recovery.
  for (const row of pending.slice(1)) {
    ctx.db.prepare("UPDATE execution_outbox SET status='completed' WHERE effect_id=?").run(row.effect_id)
  }
  return true
}

export function settleFinishedDispatches(ctx: StoreSettlementContext, executionId: string): void {
  const execution = ctx.get(executionId)
  coalescePendingEventResumes(ctx, executionId)
  if (execution.status === 'failed') {
    // A terminal graph cannot deliver its remaining local projections. Keep
    // Coordinator intents: a pending receipt may conceal enqueue-before-ack,
    // and accepted/unknown effects still need their external outcome.
    ctx.db.prepare(`UPDATE execution_outbox SET status = 'cancelled' WHERE execution_id = ?
      AND status = 'pending' AND kind IN ('buffer_entry', 'conversation_feed', 'conversation_image', 'environment_text_stream', 'robot_status', 'local_tts', 'execution_event')`)
      .run(executionId)
  }
  const rows = ctx.stmt(`SELECT effect_id FROM execution_outbox WHERE execution_id = ?
    AND kind = 'graph_resume' AND status IN ('pending', 'admitted', 'accepted')`).all(executionId) as { effect_id: string }[]
  for (const row of rows) {
    const effect = ctx.dispatch(row.effect_id)
    const payload = effect.payload as { eventId?: string }
    const throughSequence = effect.checkpointId.startsWith('event:')
      ? Number(effect.checkpointId.slice(6))
      : payload.eventId ? ctx.event(executionId, payload.eventId).sequence : undefined
    const consumed = throughSequence !== undefined && throughSequence <= execution.lastProcessedSequence
    const recoveryVersion = effect.checkpointId.startsWith('recovery:')
      ? Number(effect.checkpointId.slice('recovery:'.length))
      : Number.NaN
    const staleRecovery = Number.isInteger(recoveryVersion) && recoveryVersion < execution.checkpointVersion
    // An accepted wake owns an invocation that may still be reviewing the
    // consumed input. Its terminal work receipt settles that invocation;
    // only unstarted wakes are redundant merely because input was consumed
    // or checkpointVersion advanced.
    if (((consumed || staleRecovery) && effect.status !== 'accepted')
      || ['completed', 'failed', 'cancelled'].includes(execution.status)) {
      ctx.db.prepare("UPDATE execution_outbox SET status = 'completed' WHERE effect_id = ?").run(effect.effectId)
    }
  }
}

function extractResumedObjectiveFromBootstrap(
  ctx: StoreSettlementContext,
  executionId: string,
): { objectiveId: string; objective: string; completionCriteria: string } | null {
  const row = ctx.stmt('SELECT bootstrap FROM execution_entries WHERE execution_id = ?')
    .get(executionId) as { bootstrap?: string } | undefined
  if (!row?.bootstrap || !row.bootstrap.includes('resumedObjective')) return null
  try {
    const decoded = ctx.decodeDocument(row.bootstrap) as Record<string, any> | null
    const resumed = decoded?.context?.resumedObjective ?? decoded?.context?.robotOperatorContext?.resumedObjective
    const objectiveId = typeof resumed?.objectiveId === 'string' ? resumed.objectiveId.trim() : ''
    if (!objectiveId) return null
    const objective = typeof resumed?.objective === 'string' && resumed.objective.trim()
      ? resumed.objective.trim()
      : 'Resumed objective'
    const completionCriteria = typeof resumed?.completionCriteria === 'string' && resumed.completionCriteria.trim()
      ? resumed.completionCriteria.trim()
      : objective
    return { objectiveId, objective, completionCriteria }
  } catch {
    return null
  }
}

function settleResumedObjectiveTaskIfUnrecorded(
  ctx: StoreSettlementContext,
  executionId: string,
  terminalStatus: 'completed' | 'failed' | 'cancelled',
): void {
  const existing = ctx.stmt('SELECT 1 FROM execution_task WHERE execution_id = ?').get(executionId)
  if (existing) return
  const resumed = extractResumedObjectiveFromBootstrap(ctx, executionId)
  if (!resumed) return
  const now = new Date().toISOString()
  const outcome = terminalStatus === 'completed' ? 'complete' : terminalStatus === 'cancelled' ? 'cancel' : 'failed'
  const settledTask: ExecutionObjective = {
    objectiveId: resumed.objectiveId,
    executionId,
    objective: resumed.objective,
    completionCriteria: resumed.completionCriteria,
    instruction: resumed.objective,
    source: 'autonomy',
    decision: {
      outcome,
      reason: `Resumed objective ${terminalStatus}`,
      objectiveComplete: terminalStatus === 'completed',
      continuationPolicy: 'none',
    },
    selectedAction: null,
    actionId: '',
    actionStatus: outcome,
    feedback: null,
    baselineFrame: null,
    updatedAt: now,
  }
  ctx.db.prepare(`INSERT INTO execution_task VALUES (?, ?, ?)
    ON CONFLICT(execution_id) DO UPDATE SET checkpoint_id = excluded.checkpoint_id, task = excluded.task`)
    .run(executionId, `settle:${terminalStatus}`, ctx.encodeDocument(executionId, settledTask))
}

/** Run status is a projection of the committed root checkpoint, not an objective decision. */
export function settle(ctx: StoreSettlementContext, lease: ExecutionLease, status: 'completed' | 'waiting' | 'failed', waitingReason?: string): void {
  ctx.db.transaction(() => {
    ctx.assertLease(lease)
    const record = ctx.get(lease.executionId)
    if (record.cancelledAt !== null) return
    if (['completed', 'failed'].includes(record.status)) {
      if (record.status !== status) throw new ExecutionConflictError('A terminal execution cannot be revived')
      return
    }
    const pendingForCompleted = hasPendingEffectDelivery(ctx, lease.executionId, false)
    const pendingForIdle = hasPendingEffectDelivery(ctx, lease.executionId, true)
    const pendingInput = ctx.hasPendingInput(lease.executionId)
    const deferredResumePending = hasDeferredResume(ctx, lease.executionId)
    const nextStatus = status === 'completed' && (pendingForCompleted || pendingInput) ? 'waiting'
      : status === 'waiting' && waitingReason === 'user_or_autonomy' && !pendingForIdle && !pendingInput && !deferredResumePending ? 'idle' : status
    ctx.stmt('UPDATE executions SET status = ?, updated_at = ? WHERE execution_id = ?')
      .run(nextStatus, Date.now(), lease.executionId)
    if (['waiting', 'idle'].includes(nextStatus)) {
      ctx.stmt('INSERT INTO execution_waits VALUES (?, ?) ON CONFLICT(execution_id) DO UPDATE SET reason=excluded.reason')
        .run(lease.executionId, waitingReason ?? (pendingInput ? 'pending_input' : 'effect_delivery'))
      flushDeferredResume(ctx, lease.executionId)
    } else {
      ctx.stmt('DELETE FROM execution_waits WHERE execution_id=?').run(lease.executionId)
      clearDeferredResume(ctx, lease.executionId)
      if (nextStatus === 'completed' || nextStatus === 'failed') {
        settleResumedObjectiveTaskIfUnrecorded(ctx, lease.executionId, nextStatus)
      }
    }
    ctx.noteWaitStateChange()
    settleFinishedDispatches(ctx, lease.executionId)
  }).immediate()
}

/** Called only inside the saver's checkpoint transaction. */
export function commitTransition(ctx: StoreSettlementContext, executionId: string, checkpointId: string, transition: CheckpointTransition): void {
  if (!ctx.db.inTransaction) throw new Error('Checkpoint transition requires the checkpoint transaction')
  const identity = contentHash(transition)
  const previous = ctx.stmt('SELECT identity FROM execution_transitions WHERE execution_id = ? AND transition_id = ?')
    .get(executionId, transition.transitionId) as any
  if (previous) {
    if (previous.identity !== identity) throw new ExecutionConflictError('Transition ID reused with different content')
    return
  }
  const state = ctx.get(executionId)
  if (['completed', 'failed', 'cancelled'].includes(state.status)
    && ((transition.status && transition.status !== state.status) || transition.dispatches?.length)) {
    throw new ExecutionConflictError('A terminal execution cannot be revived')
  }
  const sequence = (transition.processedEventIds ?? []).reduce((last, eventId) =>
    Math.max(last, ctx.event(executionId, eventId).sequence), state.lastProcessedSequence)
  // Only a contiguous prefix can be acknowledged. Never skip an unconsumed event.
  const processed = new Set(transition.processedEventIds ?? [])
  if (ctx.events(executionId, state.lastProcessedSequence)
    .some(event => event.sequence <= sequence && !processed.has(event.eventId))) {
    throw new ExecutionConflictError('Transition skipped an unprocessed execution event')
  }
  for (const event of transition.events ?? []) ctx.insertEvent(executionId, event)
  if (transition.task) {
    if (transition.task.executionId !== executionId || !transition.task.objectiveId) throw new ExecutionConflictError('Task belongs to another execution')
    const resumed = transition.task.objectiveId.startsWith(executionId)
      ? extractResumedObjectiveFromBootstrap(ctx, executionId)
      : null
    const taskToCommit = resumed ? { ...transition.task, objectiveId: resumed.objectiveId } : transition.task
    ctx.db.prepare(`INSERT INTO execution_task VALUES (?, ?, ?)
      ON CONFLICT(execution_id) DO UPDATE SET checkpoint_id = excluded.checkpoint_id, task = excluded.task`)
      .run(executionId, checkpointId, ctx.encodeDocument(executionId, taskToCommit))
  }
  for (const supplied of transition.frames ?? []) {
    const frame = immutableEnvironmentVisualFrame(supplied)
    if (!frame.id) throw new ExecutionConflictError('Evidence frame has no identity')
    const previous = ctx.frame(executionId, frame.id)
    // Older checkpoints retained delivery diagnostics. Compare the same
    // immutable evidence contract without rewriting their committed bytes.
    if (previous && contentHash(immutableEnvironmentVisualFrame(previous)) !== contentHash(frame)) throw new ExecutionConflictError('Frame identity reused with different evidence')
    if (!previous) ctx.db.prepare('INSERT INTO execution_frames VALUES (?, ?, ?, ?)')
      .run(executionId, frame.id, contentHash(frame), ctx.encodeDocument(executionId, frame))
  }
  if (state.cancelledAt === null) {
    const observations = [
      ...(transition.observations ?? []).map(observation => ({ observation, retained: false })),
      ...(transition.retainedObservations ?? []).map(observation => ({ observation, retained: true })),
    ]
    for (const { observation, retained } of observations) {
      const previous = ctx.db.prepare('SELECT username, identity FROM execution_observations WHERE observation_id=?')
        .get(observation.observationId) as { username: string; identity: string } | undefined
      if (previous && (previous.username !== state.username || previous.identity !== contentHash(observation))) {
        throw new ExecutionConflictError('Observation identity reused with different evidence or profile')
      }
      if (!previous && ((!retained && observation.executionId !== executionId) || !observation.occurrenceId
        || observation.observationId !== `${observation.occurrenceId}:visual-observation`
        || !observation.environmentId || !observation.adapter || !observation.sessionId
        || !Number.isFinite(Date.parse(observation.interpretedAt)))) {
        throw new ExecutionConflictError('Observation has an invalid producing execution or source identity')
      }
      const frames = observation.frameIds.map(id => ctx.frame(executionId, id))
      if (frames.some(frame => !frame)) throw new ExecutionConflictError('Observation has no retained source image')
      const validated = validateVisualObservation({ summary: observation.summary, frameIds: observation.frameIds,
        uncertainties: observation.uncertainties, ...(observation.changes !== undefined ? { changes: observation.changes } : {}) }, frames as NonNullable<typeof frames[number]>[])
      if (validated.error || contentHash(observation.frames) !== contentHash(frames.map(frame => ({
        id: frame!.id, timestamp: frame!.timestamp,
        ...(typeof frame!.metadata?.actionId === 'string' ? { actionId: frame!.metadata.actionId } : {}),
      })))) throw new ExecutionConflictError(validated.error ?? 'Observation frame references do not match retained evidence')
      const encoded = ctx.encodeDocument(executionId, observation)
      if (!previous) ctx.db.prepare('INSERT INTO execution_observations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(observation.observationId, state.username, observation.environmentId, observation.adapter,
          observation.robotId ?? '', observation.sessionId, observation.interpretedAt, contentHash(observation), encoded)
      ctx.db.prepare('INSERT INTO execution_observation_refs VALUES (?, ?) ON CONFLICT DO NOTHING')
        .run(executionId, observation.observationId)
    }
    for (const dispatch of transition.dispatches ?? []) ctx.insertDispatch(executionId, checkpointId, dispatch)
  } else if (transition.dispatches?.length) throw new ExecutionCancelledError(executionId)
  ctx.stmt(`UPDATE executions SET processed_sequence = ?, status = ?, updated_at = ?,
    deferred_resume_sequence = CASE WHEN deferred_resume_sequence <= ? THEN 0 ELSE deferred_resume_sequence END,
    deferred_resume_event_id = CASE WHEN deferred_resume_sequence <= ? THEN NULL ELSE deferred_resume_event_id END
    WHERE execution_id = ?`)
    .run(sequence, state.cancelledAt !== null ? 'cancelled' : transition.status ?? state.status, Date.now(), sequence, sequence, executionId)
  ctx.noteWaitStateChange()
  settleFinishedDispatches(ctx, executionId)
  ctx.stmt('INSERT INTO execution_transitions VALUES (?, ?, ?)').run(executionId, transition.transitionId, identity)
}

/** Finish delivery of an already-exhausted or input-parked graph without re-running its executable. */
export function settleEffectDelivery(ctx: StoreSettlementContext, executionId: string): boolean {
  return ctx.db.transaction(() => {
    const record = ctx.get(executionId)
    if (record.status !== 'waiting' || (record.waitingReason !== 'effect_delivery' && record.waitingReason !== 'user_or_autonomy')) {
      return false
    }
    if (ctx.hasPendingInput(executionId) || (record.owner && (record.leaseUntil ?? 0) > Date.now())) return false
    if (finishedEffectDelivery(ctx, executionId)) {
      if (hasPendingEffectDelivery(ctx, executionId, false)) return false
      ctx.db.prepare("UPDATE executions SET status='completed', updated_at=? WHERE execution_id=?")
        .run(Date.now(), executionId)
      ctx.db.prepare('DELETE FROM execution_waits WHERE execution_id=?').run(executionId)
      settleResumedObjectiveTaskIfUnrecorded(ctx, executionId, 'completed')
      ctx.noteWaitStateChange()
      settleFinishedDispatches(ctx, executionId)
      return true
    }
    if (record.status === 'waiting' && record.waitingReason === 'user_or_autonomy') {
      settleFinishedDispatches(ctx, executionId)
      if (hasPendingEffectDelivery(ctx, executionId, true) || hasActiveGraphResume(ctx, executionId)) return false
      ctx.db.prepare("UPDATE executions SET status='idle', updated_at=? WHERE execution_id=?")
        .run(Date.now(), executionId)
      ctx.noteWaitStateChange()
      return true
    }
    return false
  }).immediate()
}

/** Called inside a checkpoint commit transaction once checkpoint_version advances. */
export function settleObsoleteRecoveryDispatches(ctx: StoreSettlementContext, executionId: string): void {
  if (!ctx.db.inTransaction) throw new Error('Obsolete recovery settlement requires the owning transaction')
  settleFinishedDispatches(ctx, executionId)
}

export function requestRecovery(ctx: StoreSettlementContext, executionId: string, interruptedWorkId?: string): void {
  ctx.db.transaction(() => {
    const record = ctx.get(executionId)
    if ((record.status !== 'running' && record.waitingReason !== 'interrupted') || record.cancelledAt !== null) return
    if (ctx.hasLiveWriter(executionId)) return
    settleFinishedDispatches(ctx, executionId)
    if (hasActiveGraphResume(ctx, executionId)) return
    ctx.insertDispatch(executionId, `recovery:${record.checkpointVersion}`, {
      effectId: `${executionId}:recovery:${record.checkpointVersion}${interruptedWorkId ? `:${interruptedWorkId}` : ''}`, kind: 'graph_resume',
      payload: { executionId },
    })
  }).immediate()
}

export function cancel(ctx: StoreSettlementContext, executionId: string, event: NewExecutionEvent): ExecutionEvent {
  return ctx.db.transaction(() => {
    const result = ctx.insertEvent(executionId, event)
    if (['completed', 'failed'].includes(ctx.get(executionId).status)) return result
    ctx.db.prepare(`UPDATE executions SET cancelled_at = COALESCE(cancelled_at, ?), status = 'cancelled', updated_at = ?
      WHERE execution_id = ?`).run(Date.now(), Date.now(), executionId)
    ctx.db.prepare('DELETE FROM execution_waits WHERE execution_id=?').run(executionId)
    clearDeferredResume(ctx, executionId)
    settleResumedObjectiveTaskIfUnrecorded(ctx, executionId, 'cancelled')
    ctx.noteWaitStateChange()
    ctx.db.prepare(`UPDATE execution_outbox SET status = 'cancelled'
      WHERE execution_id = ? AND status IN ('pending', 'admitted')`).run(executionId)
    return result
  }).immediate()
}
