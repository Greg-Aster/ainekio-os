/** Layer 1 outbox admission & delivery leaf. Executes through the injected store
 * context and never imports `./store.js`; ExecutionStore binds its members here. */
import type { QueuedTask } from '../queue/types.js'
import {
  ExecutionBusyError,
  ExecutionCancelledError,
  ExecutionConflictError,
  type DispatchRecord,
  type ExecutionEvent,
  type ExecutionRecord,
  type NewExecutionEvent,
} from './types.js'
import { canonicalJSON, contentHash } from './store-codec.js'
import {
  cancel,
  findDispatchForEvent,
  finishedEffectDelivery,
  isDisplayDispatch,
  isSpeechDispatch,
  isUnawaitedDisplayDispatch,
  requestRecovery,
  scheduleResume,
  settleEffectDelivery,
  settleFinishedDispatches,
  type StoreSettlementContext,
} from './store-resume-settlement.js'

export type ClaimedActionReceipt = Pick<QueuedTask,
  'id' | 'type' | 'handler' | 'state' | 'username' | 'input' | 'durable' | 'startedAt' | 'bodyLease'>

export interface ActionResultEvidence {
  /** The command's execution ended even when its physical result was not observed. */
  executionEnded?: boolean
  /** Compare-and-set against a specifically identified local delivery conclusion. */
  reconcilesEventId?: string
  /** A late transport diagnostic cannot replace a verified physical result. */
  deliveryOnly?: boolean
}

export interface StoreOutboxDeliveryContext extends StoreSettlementContext {
  find: (executionId: string) => ExecutionRecord | null
  entry: (executionId: string) => any
}

/** The Coordinator's cancelled/expired, never-started receipt proves this intent was not dispatched. */
export function confirmUndispatched(ctx: StoreOutboxDeliveryContext, effectId: string,
  receipt: Pick<QueuedTask, 'id' | 'state' | 'durable' | 'startedAt' | 'bodyLease'>): ExecutionEvent {
  return ctx.db.transaction(() => {
    const effect = ctx.dispatch(effectId)
    if (!receipt.id || !['cancelled', 'expired'].includes(receipt.state) || receipt.startedAt || receipt.bodyLease
      || receipt.durable?.executionId !== effect.executionId || receipt.durable.effectId !== effectId
      || effect.workItemId && effect.workItemId !== receipt.id) {
      throw new ExecutionConflictError('Coordinator receipt does not prove this intent was never dispatched')
    }
    const recorded = ctx.findEvent(effect.executionId, `work:${receipt.id}:undispatched`)
    if (recorded) return recorded
    // A correlated not-sent result already confirms non-dispatch, even when
    // it was recorded without the separate cancellation marker.
    const result = ctx.findEvent(effect.executionId, `work:${receipt.id}:not-sent`)
    const feedback = (result?.payload as { feedback?: {
      type?: string; actionId?: string; data?: { delivery?: { outcome?: string } }
    } } | undefined)?.feedback
    if (result?.kind === 'physical_result' && effect.actionId
      && result.actionId === effect.actionId && result.workItemId === receipt.id
      && feedback?.actionId === effect.actionId && ['cancelled', 'expired'].includes(feedback.type ?? '')
      && feedback.data?.delivery?.outcome === 'not_sent') return result
    const environmentCommand = (effect.payload as { type?: string }).type === 'environment_command'
    const speech = environmentCommand && (effect.payload as { input?: { type?: string } }).input?.type === 'speak'
    const executionStatus = ctx.get(effect.executionId).status
    if ((!['failed', 'cancelled'].includes(executionStatus) && !environmentCommand)
      || effect.kind !== 'coordinator_work' || !['pending', 'admitted', 'cancelled'].includes(effect.status)) {
      throw new ExecutionConflictError('Execution intent is not eligible for non-dispatch confirmation')
    }
    const reason = isDisplayDispatch(effect)
      ? 'Display delivery cancelled before work started'
      : speech
        ? 'Speech delivery cancelled before work started'
        : environmentCommand && !['failed', 'cancelled'].includes(executionStatus)
          ? receipt.state === 'expired'
            ? 'Environment command expired before work started'
            : 'Environment command cancelled before work started'
          : 'Execution ended before work started'
    const event = ctx.insertEvent(effect.executionId, {
      eventId: `work:${receipt.id}:undispatched`, kind: 'dispatch_cancelled', workItemId: receipt.id,
      payload: { effectId, reason },
    })
    ctx.db.prepare(`UPDATE execution_outbox SET work_item_id = ?, status = 'cancelled'
      WHERE effect_id = ? AND (work_item_id IS NOT ? OR status != 'cancelled')`)
      .run(receipt.id, effectId, receipt.id)
    settleEffectDelivery(ctx, effect.executionId)
    return event
  }).immediate()
}

export function assertDispatchable(ctx: StoreOutboxDeliveryContext, effectId: string): DispatchRecord {
  const dispatch = ctx.dispatch(effectId)
  const execution = ctx.get(dispatch.executionId)
  if (execution.cancelledAt !== null || dispatch.status === 'cancelled') throw new ExecutionCancelledError(dispatch.executionId)
  const independent = dispatch.kind === 'coordinator_work'
    && (dispatch.payload as { executionScope?: string }).executionScope === 'independent'
  if (!(['running', 'waiting', 'idle'].includes(execution.status) || independent && execution.status === 'completed')
    || !['pending', 'admitted'].includes(dispatch.status)) {
    throw new ExecutionConflictError(`Dispatch ${effectId} is not eligible (${dispatch.status})`)
  }
  return dispatch
}

export function acknowledgeAdmission(ctx: StoreOutboxDeliveryContext, effectId: string, workItemId: string): DispatchRecord {
  return ctx.db.transaction(() => {
    const dispatch = ctx.dispatch(effectId)
    if (dispatch.workItemId && dispatch.workItemId !== workItemId) throw new ExecutionConflictError('Conflicting Coordinator receipt')
    // A cancellation during cross-store relay keeps the receipt but never revives work.
    ctx.stmt(`UPDATE execution_outbox SET work_item_id = ?, status = CASE
      WHEN status = 'pending' THEN 'admitted' ELSE status END
      WHERE effect_id = ? AND (work_item_id IS NOT ? OR status = 'pending')`).run(workItemId, effectId, workItemId)
    settleEffectDelivery(ctx, dispatch.executionId)
    return ctx.dispatch(effectId)
  }).immediate()
}

export function acceptAction(ctx: StoreOutboxDeliveryContext, effectId: string): DispatchRecord {
  return ctx.db.transaction(() => {
    const previous = ctx.dispatch(effectId)
    const execution = ctx.get(previous.executionId)
    if (execution.cancelledAt !== null) throw new ExecutionCancelledError(previous.executionId)
    if (previous.kind === 'graph_resume') {
      // A queued wake may outlive the event or execution it referred to.
      // Refresh legacy admission receipts at the accepting owner as well as
      // at checkpoint commit; this never admits a new physical action.
      settleFinishedDispatches(ctx, previous.executionId)
      const current = ctx.dispatch(effectId)
      if (current.status === 'completed') return current
      if (execution.owner && (execution.leaseUntil ?? 0) > Date.now()) throw new ExecutionBusyError(execution.leaseUntil!)
      // Also bind failures before claim (for example an incompatible graph).
      // Once a writer claims this attempt it atomically advances the binding.
      if (current.status !== 'accepted') {
        ctx.db.prepare('UPDATE execution_outbox SET attempt_generation=? WHERE effect_id=?')
          .run(execution.ownerGeneration, effectId)
      }
    }
    if (previous.status === 'accepted') {
      return previous
    }
    assertDispatchable(ctx, effectId)
    ctx.db.prepare("UPDATE execution_outbox SET status = 'accepted' WHERE effect_id = ?").run(effectId)
    return ctx.dispatch(effectId)
  }).immediate()
}

function assertClaimedAction(ctx: StoreOutboxDeliveryContext, dispatch: DispatchRecord, receipt: ClaimedActionReceipt): void {
  if (dispatch.kind !== 'coordinator_work' || !dispatch.actionId || dispatch.workItemId !== receipt.id
    || receipt.type !== 'environment_command' || receipt.handler !== 'environment.command'
    || receipt.username !== ctx.get(dispatch.executionId).username
    || receipt.durable?.executionId !== dispatch.executionId || receipt.durable.effectId !== dispatch.effectId
    || receipt.input.id !== dispatch.actionId || !receipt.startedAt || receipt.state === 'queued'
    || !receipt.bodyLease || receipt.bodyLease.executionId !== dispatch.executionId
    || receipt.bodyLease.bodyId !== receipt.input.sessionId
    || !Number.isSafeInteger(receipt.bodyLease.generation) || receipt.bodyLease.generation < 1) {
    throw new ExecutionConflictError('Coordinator receipt does not prove this action was claimed')
  }
}

/** A past physical acceptance is evidence, not permission to dispatch new work. */
export function recordActionAcceptance(ctx: StoreOutboxDeliveryContext, effectId: string, receipt: ClaimedActionReceipt): DispatchRecord {
  return ctx.db.transaction(() => {
    const dispatch = ctx.dispatch(effectId)
    assertClaimedAction(ctx, dispatch, receipt)
    if (['accepted', 'outcome_unknown', 'completed'].includes(dispatch.status)) return dispatch
    if (!['admitted', 'cancelled'].includes(dispatch.status)) {
      throw new ExecutionConflictError('Action has not been admitted')
    }
    ctx.db.prepare("UPDATE execution_outbox SET status = 'accepted' WHERE effect_id = ?").run(effectId)
    return ctx.dispatch(effectId)
  }).immediate()
}

export function recordResult(ctx: StoreOutboxDeliveryContext, executionId: string, actionId: string,
  event: NewExecutionEvent, uncertain = false, notExecuted = false,
  receipt?: ClaimedActionReceipt, evidence?: ActionResultEvidence): ExecutionEvent {
  return ctx.db.transaction(() => {
    const row = ctx.db.prepare('SELECT effect_id FROM execution_outbox WHERE execution_id = ? AND action_id = ?')
      .get(executionId, actionId) as any
    if (!row || event.actionId !== actionId) throw new ExecutionConflictError('Result does not identify this execution action')
    const dispatch = ctx.dispatch(row.effect_id)
    if (receipt) {
      assertClaimedAction(ctx, dispatch, receipt)
      if (event.workItemId !== receipt.id) throw new ExecutionConflictError('Result does not identify its Coordinator receipt')
    }
    const previous = ctx.db.prepare('SELECT event_id FROM execution_events WHERE execution_id = ? AND event_id = ?')
      .get(executionId, event.eventId)
    if (previous) return ctx.insertEvent(executionId, event)
    if (evidence?.deliveryOnly) {
      if (!receipt || !uncertain || dispatch.status !== 'completed' || event.kind !== 'delivery_result'
        || evidence.reconcilesEventId) throw new ExecutionConflictError('Not a late transport diagnostic')
      return ctx.insertEvent(executionId, event)
    }
    if (evidence?.reconcilesEventId) {
      const latest = ctx.db.prepare(`SELECT * FROM execution_events WHERE execution_id = ? AND action_id = ?
        AND kind = 'physical_result' ORDER BY sequence DESC LIMIT 1`).get(executionId, actionId) as any
      if (!receipt || uncertain || dispatch.status !== 'completed' || event.kind !== 'physical_result'
        || !latest || latest.event_id !== evidence.reconcilesEventId || latest.work_item_id !== receipt.id
        || event.parentEventId !== latest.event_id) {
        throw new ExecutionConflictError('Physical reconciliation does not match the current delivery conclusion')
      }
    }
    const firstDisplayReceipt = receipt && isDisplayDispatch(dispatch) && dispatch.status === 'completed'
      && !uncertain && event.kind === 'physical_result'
      && !ctx.events(executionId).some(previous => previous.actionId === actionId && previous.kind === 'physical_result')
    if (!['accepted', 'outcome_unknown'].includes(dispatch.status)
      && !(receipt && ['admitted', 'cancelled'].includes(dispatch.status))
      && !(notExecuted && ['pending', 'admitted', 'cancelled'].includes(dispatch.status))
      && !evidence?.reconcilesEventId && !firstDisplayReceipt) {
      throw new ExecutionConflictError('Action is not waiting for a result')
    }
    const result = ctx.insertEvent(executionId, event)
    ctx.db.prepare('UPDATE execution_outbox SET status = ? WHERE effect_id = ?')
      .run(
        uncertain && !evidence?.executionEnded && !isDisplayDispatch(dispatch) && !isSpeechDispatch(dispatch)
          ? 'outcome_unknown'
          : 'completed',
        row.effect_id,
      )
    // A physical result is evidence, never semantic completion of an objective.
    return result
  }).immediate()
}

/** The result and the request to resume its waiting graph cannot be separated by a crash. */
export function deliverActionResult(ctx: StoreOutboxDeliveryContext, executionId: string, actionId: string,
  event: NewExecutionEvent, uncertain = false, notExecuted = false,
  receipt?: ClaimedActionReceipt, evidence?: ActionResultEvidence): ExecutionEvent {
  return ctx.db.transaction(() => {
    const result = recordResult(ctx, executionId, actionId, event, uncertain, notExecuted, receipt, evidence)
    const row = ctx.stmt('SELECT effect_id FROM execution_outbox WHERE execution_id = ? AND action_id = ?')
      .get(executionId, actionId) as { effect_id: string } | undefined
    const dispatch = row ? ctx.dispatch(row.effect_id) : null
    if (result.kind !== 'delivery_result' && !finishedEffectDelivery(ctx, executionId)
      && !(dispatch && isUnawaitedDisplayDispatch(dispatch))) {
      scheduleResume(ctx, result)
    }
    settleEffectDelivery(ctx, executionId)
    return result
  }).immediate()
}

export function deliverEvent(ctx: StoreOutboxDeliveryContext, executionId: string, event: NewExecutionEvent): ExecutionEvent {
  return ctx.db.transaction(() => {
    if (['user_steering', 'autonomy_trigger'].includes(event.kind) && !ctx.findEvent(executionId, event.eventId)
      && ['completed', 'failed', 'cancelled'].includes(ctx.get(executionId).status)) {
      throw new ExecutionConflictError('Execution finished before input admission; the input was not delivered')
    }
    const result = ctx.insertEvent(executionId, event)
    if (event.kind === 'action_accepted' || event.kind === 'observation_received') {
      const dispatch = findDispatchForEvent(ctx, executionId, result)
      if (!finishedEffectDelivery(ctx, executionId) && !(dispatch && isUnawaitedDisplayDispatch(dispatch))) {
        scheduleResume(ctx, result)
      }
    } else {
      scheduleResume(ctx, result)
    }
    return result
  }).immediate()
}

export function deliverExecutionInput(ctx: StoreOutboxDeliveryContext, effectId: string): void {
  ctx.db.transaction(() => {
    const saved = ctx.dispatch(effectId)
    if (saved.kind !== 'execution_event') throw new Error('Not an execution input handoff')
    if (saved.status === 'completed') return
    const effect = assertDispatchable(ctx, effectId)
    const input = effect.payload as { executionId: string; kind: string; context: Record<string, unknown> }
    const target = ctx.find(input.executionId)
    if (!target) throw new ExecutionConflictError(`Target execution ${input.executionId} no longer exists`)
    if (target.username !== ctx.get(effect.executionId).username) throw new Error('Execution input belongs to a different profile')
    if (['user_steering', 'autonomy_trigger'].includes(input.kind)
      && target.steerable !== true
      && !ctx.entry(input.executionId).graph?.scheduler?.eventInputNodeId) {
      throw new ExecutionConflictError('Selected execution has no input route')
    }
    const event = { eventId: effectId, kind: input.kind, payload: input.context }
    if (input.kind === 'user_cancelled') cancel(ctx, input.executionId, event)
    else deliverEvent(ctx, input.executionId, event)
    ctx.db.prepare("UPDATE execution_outbox SET status='completed' WHERE effect_id=?").run(effectId)
    settleEffectDelivery(ctx, effect.executionId)
  }).immediate()
}

/** Record a terminal target-conflict rejection so a dead execution_event never blocks the sender outbox or pruning. */
export function rejectExecutionInput(ctx: StoreOutboxDeliveryContext, effectId: string, reason: string): ExecutionEvent {
  return ctx.db.transaction(() => {
    const effect = ctx.dispatch(effectId)
    if (effect.kind !== 'execution_event') throw new ExecutionConflictError('Not an execution input handoff')
    const existing = ctx.findEvent(effect.executionId, `execution-event:${effectId}:rejected`)
    if (existing) {
      ctx.db.prepare("UPDATE execution_outbox SET status='cancelled' WHERE effect_id=? AND status='pending'").run(effectId)
      settleEffectDelivery(ctx, effect.executionId)
      return existing
    }
    if (!['pending', 'cancelled'].includes(effect.status)) {
      throw new ExecutionConflictError(`Execution input ${effectId} cannot be rejected (${effect.status})`)
    }
    const input = effect.payload as { executionId?: string; kind?: string }
    const event = ctx.insertEvent(effect.executionId, {
      eventId: `execution-event:${effectId}:rejected`,
      kind: 'execution_event_rejected',
      payload: {
        effectId,
        targetExecutionId: input?.executionId,
        inputKind: input?.kind,
        reason,
      },
    })
    ctx.db.prepare("UPDATE execution_outbox SET status='cancelled' WHERE effect_id=? AND status='pending'").run(effectId)
    settleEffectDelivery(ctx, effect.executionId)
    return event
  }).immediate()
}

export function deliverWorkResult(ctx: StoreOutboxDeliveryContext, effectId: string, workItemId: string,
  payload: { state: string; result?: unknown; error?: unknown }, graphResults?: unknown[]): ExecutionEvent | null {
  return ctx.db.transaction(() => {
    const effect = ctx.dispatch(effectId)
    if (effect.workItemId !== workItemId) throw new ExecutionConflictError('Result has a different Coordinator receipt')
    if (effect.actionId && !isDisplayDispatch(effect)) throw new ExecutionConflictError('Physical actions require a correlated physical result')
    if (effect.kind === 'graph_resume') {
      const alreadyRecorded = ctx.findEvent(effect.executionId, `work:${workItemId}:terminal`)
      const result = ctx.insertEvent(effect.executionId, {
        eventId: `work:${workItemId}:terminal`, kind: 'resume_result', workItemId,
        payload: { effectId, result: payload },
      })
      const receipt = payload as { state: string; error?: unknown }
      const record = ctx.get(effect.executionId)
      const wake = effect.payload as { eventId?: string }
      const throughSequence = effect.checkpointId.startsWith('event:')
        ? Number(effect.checkpointId.slice(6))
        : wake.eventId ? ctx.event(effect.executionId, wake.eventId).sequence : undefined
      const unfinished = !['completed', 'cancelled'].includes(effect.status)
        && (effect.status === 'accepted' || (throughSequence !== undefined
          ? throughSequence > record.lastProcessedSequence
          : effect.checkpointId === `recovery:${record.checkpointVersion}`))
      ctx.db.prepare(`UPDATE execution_outbox SET
        status = CASE WHEN status = 'cancelled' THEN status ELSE 'completed' END,
        work_result_identity = ? WHERE effect_id = ?
        AND (status NOT IN ('cancelled', 'completed') OR work_result_identity IS NOT ?)`)
        .run(contentHash(payload), effectId, contentHash(payload))
      // A terminal wake receipt must settle its saved position, not just the
      // delivery row. A late receipt cannot overwrite a newer/live writer.
      if (!alreadyRecorded && unfinished && !['completed', 'failed', 'cancelled'].includes(record.status)
        && (!record.owner || (record.leaseUntil ?? 0) <= Date.now())) {
        if (effect.attemptGeneration === record.ownerGeneration && (receipt.state === 'failed' || receipt.state === 'expired')) {
          ctx.db.prepare("UPDATE executions SET status='failed', updated_at=? WHERE execution_id=?")
            .run(Date.now(), effect.executionId)
          ctx.db.prepare('DELETE FROM execution_waits WHERE execution_id=?').run(effect.executionId)
          ctx.noteWaitStateChange()
          settleFinishedDispatches(ctx, effect.executionId)
        } else if ((effect.attemptGeneration === record.ownerGeneration && receipt.state === 'cancelled')
          || (effect.attemptGeneration === undefined && ['failed', 'expired', 'cancelled'].includes(receipt.state))) {
          // Worker interruption is not a user cancellation of the objective.
          // An old receipt without writer identity cannot settle current state;
          // re-enter its checkpoint once through the version-checked runtime.
          if (record.status !== 'waiting' || record.waitingReason !== 'interrupted') {
            ctx.db.prepare("UPDATE executions SET status='waiting', updated_at=? WHERE execution_id=?")
              .run(Date.now(), effect.executionId)
            ctx.db.prepare('INSERT INTO execution_waits VALUES (?, ?) ON CONFLICT(execution_id) DO UPDATE SET reason=excluded.reason')
              .run(effect.executionId, 'interrupted')
            ctx.noteWaitStateChange()
          }
          requestRecovery(ctx, effect.executionId, workItemId)
        }
      }
      return result
    }
    // The first committed receipt owns its derived graph-return snapshot.
    // Replays validate the original Coordinator facts, not a recomputation of
    // that snapshot using today's projection code or later checkpoints.
    const committed = ctx.findEvent(effect.executionId, `work:${workItemId}:terminal`)
    const savedResult = (committed?.payload as { result: typeof payload & { graphResults?: unknown[] } } | undefined)?.result
    if (savedResult) {
      const { graphResults: _derived, ...sourceReceipt } = savedResult
      if (canonicalJSON(sourceReceipt) !== canonicalJSON(payload)) {
        throw new ExecutionConflictError('Coordinator receipt reused with different content')
      }
    }
    const dispatchHandler = typeof (effect.payload as { handler?: unknown } | null)?.handler === 'string'
      ? ((effect.payload as { handler: string }).handler.trim() || undefined)
      : undefined
    const result = ctx.insertEvent(effect.executionId, {
      eventId: `work:${workItemId}:terminal`, kind: 'work_result', workItemId,
      payload: {
        effectId,
        ...(dispatchHandler ? { handler: dispatchHandler } : {}),
        result: savedResult ?? { ...payload, ...(graphResults?.length ? { graphResults } : {}) },
      },
    })
    ctx.db.prepare(`UPDATE execution_outbox SET
      status = CASE WHEN status = 'cancelled' THEN status ELSE 'completed' END,
      work_result_identity = ? WHERE effect_id = ?
      AND (status NOT IN ('cancelled', 'completed') OR work_result_identity IS NOT ?)`)
      .run(contentHash(payload), effectId, contentHash(payload))
    if (!finishedEffectDelivery(ctx, effect.executionId) && !isUnawaitedDisplayDispatch(effect)) {
      scheduleResume(ctx, result)
    }
    settleEffectDelivery(ctx, effect.executionId)
    return result
  }).immediate()
}

export function completeProjection(ctx: StoreOutboxDeliveryContext, effectId: string): void {
  ctx.db.transaction(() => {
    const effect = ctx.dispatch(effectId)
    if (!['robot_status', 'local_tts', 'buffer_entry', 'conversation_feed', 'conversation_image', 'environment_text_stream'].includes(effect.kind)) throw new ExecutionConflictError('Not a local output delivery')
    ctx.db.prepare("UPDATE execution_outbox SET status = 'completed' WHERE effect_id = ? AND status != 'cancelled'").run(effectId)
    settleEffectDelivery(ctx, effect.executionId)
  }).immediate()
}
