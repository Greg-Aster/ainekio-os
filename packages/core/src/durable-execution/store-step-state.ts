/** Layer 1 direct step-state & terminal lifecycle leaf. Executes through the injected
 * store context and never imports `./store.js`; ExecutionStore binds its members here. */
import type Database from 'better-sqlite3'
import {
  ExecutionCancelledError,
  ExecutionConflictError,
  type CheckpointTransition,
  type DispatchRecord,
  type ExecutionLease,
  type ExecutionRecord,
  type ExecutionTransition,
  type StepCursorPhase,
} from './types.js'
import { canonicalJSON, contentHash } from './store-codec.js'

export interface CommitStepParams<TState = unknown> {
  stepId: string
  expectedVersion: number
  nextState: TState
  cursorPhase: StepCursorPhase
  executionKind?: string
  steerable?: boolean
  transition?: ExecutionTransition
}

export interface CommitStepResult {
  version: number
  replayed: boolean
}

export interface StepStateRecord<TState = Record<string, unknown>> {
  stepId: string
  version: number
  cursorPhase: StepCursorPhase
  state: TState
  updatedAt: number
}

export interface StoreStepStateContext {
  db: Database.Database
  stmt: (sql: string) => Database.Statement
  decodeDocument: (value: string, path?: readonly (string | number)[], stagedBlobs?: ReadonlyMap<string, string>) => any
  stageDocument: (value: unknown) => { encoded: string; blobs: Map<string, string> }
  commitDocument: (executionId: string, document: { blobs: Map<string, string> }) => void
  get: (executionId: string) => ExecutionRecord
  list: (username?: string) => ExecutionRecord[]
  assertLease: (lease: ExecutionLease) => void
  hasLiveWriter: (executionId: string) => boolean
  dispatches: (executionId: string) => DispatchRecord[]
  commitTransition: (executionId: string, checkpointId: string, transition: CheckpointTransition) => void
  settleObsoleteRecoveryDispatches: (executionId: string) => void
}

const VALID_CURSOR_PHASES = new Set<StepCursorPhase>(['init', 'running', 'waiting_event', 'draining', 'completed'])

export function commitStep<TState>(
  ctx: StoreStepStateContext,
  lease: ExecutionLease,
  params: CommitStepParams<TState>,
): CommitStepResult {
  if (!params.stepId || typeof params.stepId !== 'string') {
    throw new Error('Step commit requires a non-empty stepId')
  }
  if (!Number.isInteger(params.expectedVersion) || params.expectedVersion < 0) {
    throw new Error('Step commit requires a non-negative integer expectedVersion')
  }
  if (!VALID_CURSOR_PHASES.has(params.cursorPhase)) {
    throw new Error(`Invalid step cursorPhase: ${String(params.cursorPhase)}`)
  }
  if (lease.invocationId) {
    throw new ExecutionConflictError('Step state requires a root execution lease')
  }

  const staged = ctx.stageDocument(params.nextState)

  return ctx.db.transaction(() => {
    ctx.assertLease(lease)
    const record = ctx.get(lease.executionId)
    if (record.cancelledAt !== null) {
      throw new ExecutionCancelledError(lease.executionId)
    }

    const existing = ctx.stmt(
      'SELECT step_id, state_version, cursor_phase, state_json FROM execution_step_state WHERE execution_id = ?',
    ).get(lease.executionId) as {
      step_id: string
      state_version: number
      cursor_phase: StepCursorPhase
      state_json: string
    } | undefined

    if (existing && existing.step_id === params.stepId && existing.state_version === params.expectedVersion + 1) {
      if (existing.cursor_phase !== params.cursorPhase) {
        throw new ExecutionConflictError('Step ID reused with different cursor phase')
      }
      const existingDecoded = canonicalJSON(ctx.decodeDocument(existing.state_json))
      const incomingDecoded = canonicalJSON(ctx.decodeDocument(staged.encoded, [], staged.blobs))
      if (existingDecoded !== incomingDecoded) {
        throw new ExecutionConflictError('Step ID reused with different state')
      }
      if (params.transition) {
        const previousTransition = ctx.stmt(
          'SELECT identity FROM execution_transitions WHERE execution_id = ? AND transition_id = ?',
        ).get(lease.executionId, params.transition.transitionId) as { identity: string } | undefined
        if (!previousTransition) {
          throw new ExecutionConflictError('Step ID reused with different transition')
        }
        if (previousTransition.identity !== contentHash(params.transition)) {
          throw new ExecutionConflictError('Transition ID reused with different content')
        }
      }
      return { version: existing.state_version, replayed: true }
    }

    if (existing && existing.step_id === params.stepId) {
      throw new ExecutionConflictError('Stale step state version')
    }

    if (['completed', 'failed'].includes(record.status)) {
      throw new ExecutionConflictError('A terminal execution cannot be revived')
    }

    if (record.checkpointVersion !== params.expectedVersion) {
      throw new ExecutionConflictError('Stale step state version')
    }

    ctx.commitDocument(lease.executionId, staged)
    const nextVersion = params.expectedVersion + 1
    const now = Date.now()

    ctx.stmt(`INSERT INTO execution_step_state (execution_id, step_id, state_version, cursor_phase, state_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(execution_id) DO UPDATE SET
        step_id = excluded.step_id,
        state_version = excluded.state_version,
        cursor_phase = excluded.cursor_phase,
        state_json = excluded.state_json,
        updated_at = excluded.updated_at`)
      .run(lease.executionId, params.stepId, nextVersion, params.cursorPhase, staged.encoded, now)

    if (params.transition) {
      ctx.commitTransition(lease.executionId, params.stepId, params.transition)
    }

    const steerableFlag = params.steerable === undefined ? null : (params.steerable ? 1 : 0)
    ctx.stmt(`UPDATE executions
      SET checkpoint_version = ?,
          cursor_phase = ?,
          execution_kind = COALESCE(?, execution_kind),
          steerable = CASE WHEN ? IS NOT NULL THEN ? ELSE steerable END,
          updated_at = ?
      WHERE execution_id = ?`)
      .run(nextVersion, params.cursorPhase, params.executionKind ?? null, steerableFlag, steerableFlag, now, lease.executionId)

    ctx.settleObsoleteRecoveryDispatches(lease.executionId)
    return { version: nextVersion, replayed: false }
  }).immediate()
}

export function readStepState<TState = Record<string, unknown>>(
  ctx: StoreStepStateContext,
  executionId: string,
): StepStateRecord<TState> | null {
  const row = ctx.stmt(
    'SELECT step_id, state_version, cursor_phase, state_json, updated_at FROM execution_step_state WHERE execution_id = ?',
  ).get(executionId) as {
    step_id: string
    state_version: number
    cursor_phase: StepCursorPhase
    state_json: string
    updated_at: number
  } | undefined
  if (!row) return null
  return {
    stepId: row.step_id,
    version: row.state_version,
    cursorPhase: row.cursor_phase,
    state: ctx.decodeDocument(row.state_json) as TState,
    updatedAt: row.updated_at,
  }
}

export function deleteTerminalExecution(ctx: StoreStepStateContext, executionId: string, allowIdle = false): void {
  ctx.db.transaction(() => {
    const state = ctx.get(executionId)
    const allowedStatuses = allowIdle
      ? ['completed', 'failed', 'cancelled', 'idle']
      : ['completed', 'failed', 'cancelled']
    // An abandoned owner ID is not a live writer after assertLease rejects it.
    if (!allowedStatuses.includes(state.status) || ctx.hasLiveWriter(state.executionId)) {
      throw new ExecutionConflictError('Cannot prune an active execution')
    }
    if (ctx.db.prepare(`SELECT 1 FROM execution_outbox WHERE execution_id = ?
      AND status IN ('pending', 'admitted', 'accepted', 'outcome_unknown') LIMIT 1`).get(executionId)) {
      throw new ExecutionConflictError('Cannot prune an unresolved dispatch')
    }
    const observationIds = (ctx.db.prepare('SELECT observation_id FROM execution_observation_refs WHERE execution_id = ?')
      .all(executionId) as { observation_id: string }[]).map(row => row.observation_id)
    const blobHashes = (ctx.db.prepare('SELECT hash FROM execution_blob_refs WHERE execution_id = ?')
      .all(executionId) as { hash: string }[]).map(row => row.hash)
    ctx.db.prepare('DELETE FROM writes WHERE thread_id = ?').run(executionId)
    ctx.db.prepare('INSERT OR REPLACE INTO execution_retirements VALUES (?, ?)').run(executionId, Date.now())
    ctx.db.prepare('DELETE FROM checkpoints WHERE thread_id = ?').run(executionId)
    ctx.db.prepare('DELETE FROM execution_step_state WHERE execution_id = ?').run(executionId)
    ctx.db.prepare('DELETE FROM executions WHERE execution_id = ?').run(executionId)
    if (observationIds.length) {
      const deleteObservation = ctx.db.prepare(
        'DELETE FROM execution_observations WHERE observation_id = ? AND NOT EXISTS (SELECT 1 FROM execution_observation_refs WHERE observation_id = ?)',
      )
      for (const id of observationIds) deleteObservation.run(id, id)
    }
    if (blobHashes.length) {
      const deleteBlob = ctx.db.prepare(
        'DELETE FROM execution_blobs WHERE hash = ? AND NOT EXISTS (SELECT 1 FROM execution_blob_refs WHERE hash = ?)',
      )
      for (const hash of blobHashes) deleteBlob.run(hash, hash)
    }
  }).immediate()
}

/** Reset may end inactive workflows; a live writer or unresolved effect must finish first. */
export function assertProfileHistoryCanBeReset(ctx: StoreStepStateContext, username: string): void {
  for (const state of ctx.list()) {
    if (state.username !== username) throw new ExecutionConflictError('Execution storage contains another profile')
    if (ctx.hasLiveWriter(state.executionId)) {
      throw new ExecutionConflictError(`${state.definition.graphId} has an active worker. Finish or cancel it in Queue before resetting memory`)
    }
    if (ctx.dispatches(state.executionId).some(effect =>
      ['pending', 'admitted', 'accepted', 'outcome_unknown'].includes(effect.status))) {
      throw new ExecutionConflictError(`${state.definition.graphId} has pending execution results. Resolve them in Queue before resetting memory`)
    }
  }
}

export function resetProfileHistory(ctx: StoreStepStateContext, username: string): number {
  return ctx.db.transaction(() => {
    assertProfileHistoryCanBeReset(ctx, username)
    const records = ctx.list()
    let count = 0
    for (const record of records) {
      if (!ctx.db.prepare('SELECT 1 FROM executions WHERE execution_id = ?').get(record.executionId)) continue
      deleteTerminalExecution(ctx, record.executionId, true)
      count++
    }
    return count
  }).immediate()
}

export function pruneTerminal(ctx: StoreStepStateContext, before: number, unfinishedWork = new Set<string>()): number {
  const candidates = ctx.db.prepare(`SELECT execution_id FROM executions e
    WHERE e.status IN ('completed', 'failed', 'cancelled', 'idle') AND e.updated_at < ?
      AND NOT EXISTS (SELECT 1 FROM execution_outbox o WHERE o.execution_id=e.execution_id
        AND o.status IN ('pending', 'admitted', 'accepted', 'outcome_unknown'))`)
    .all(before) as { execution_id: string }[]
  let count = 0
  for (const { execution_id: id } of candidates) {
    if (!ctx.db.prepare('SELECT 1 FROM executions WHERE execution_id = ?').get(id)) continue
    if (unfinishedWork.has(id) || ctx.hasLiveWriter(id)) continue
    deleteTerminalExecution(ctx, id, true)
    count++
  }
  return count
}
