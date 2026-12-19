import type Database from 'better-sqlite3'
import type { ObservationHistoryQuery, VisualObservationRecord } from '../visual-observation.js'
import type { EnvironmentVisualFrame } from '../types/environment.js'
import {
  ExecutionConflictError,
  type DispatchRecord,
  type ExecutionObjective,
  type ExecutionRecord,
} from './types.js'
import { contentHash, type StoreDocumentCodec } from './store-codec.js'

export interface StoreProjectionContext {
  db: Database.Database
  stmt: (sql: string) => Database.Statement
  codec: StoreDocumentCodec
  decodeDocument: (value: string, path?: readonly (string | number)[]) => any
  executionRecord: (row: any) => ExecutionRecord
  get: (executionId: string) => ExecutionRecord
  dispatch: (effectId: string) => DispatchRecord
}

/** Read projection only: idle and parked goals are retained without claiming current work. */
export function queryProjectedTasks(ctx: StoreProjectionContext, username: string): { currentTask: ExecutionObjective | null; parkedGoals: ExecutionObjective[] } {
  const rows = ctx.db.prepare(`SELECT e.execution_id, e.status,
    (
      e.execution_kind IN ('reasoning_turn', 'embodied_loop')
      OR EXISTS (SELECT 1 FROM execution_nodes n WHERE n.execution_id = e.execution_id AND n.node_type = 'embodied_tool_wait')
    ) AS has_embodied_tool_wait,
    t.task
    FROM executions e
    JOIN execution_task t USING(execution_id)
    WHERE e.username = ?
      AND (
        e.status IN ('running', 'waiting', 'idle')
        OR (
          json_valid(t.task) = 1
          AND json_type(t.task) = 'object'
          AND (
            (
              e.status = 'completed'
              AND json_extract(t.task, '$.decision.objectiveComplete') = 0
              AND json_extract(t.task, '$.decision.outcome') IN ('wait', 'request_user')
              AND (
                e.execution_kind IN ('reasoning_turn', 'embodied_loop')
                OR EXISTS (SELECT 1 FROM execution_nodes n WHERE n.execution_id = e.execution_id AND n.node_type = 'embodied_tool_wait')
                OR json_extract(t.task, '$.decision.outcome') = 'request_user'
                OR IFNULL(json_extract(t.task, '$.actionStatus'), '') != ''
                OR json_extract(t.task, '$.decision.nextInstruction') IS NOT NULL
                OR json_extract(t.task, '$.decision.continuationPolicy') = 'parked'
              )
            )
            OR (
              e.status IN ('completed', 'cancelled', 'failed')
              AND json_extract(t.task, '$.objectiveId') IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM executions ep
                JOIN execution_task tp USING(execution_id)
                WHERE ep.username = e.username
                  AND ep.execution_id != e.execution_id
                  AND json_valid(tp.task) = 1
                  AND json_type(tp.task) = 'object'
                  AND json_extract(tp.task, '$.objectiveId') = json_extract(t.task, '$.objectiveId')
                  AND (
                    ep.status = 'idle'
                    OR (
                      ep.status = 'completed'
                      AND json_extract(tp.task, '$.decision.objectiveComplete') = 0
                      AND json_extract(tp.task, '$.decision.outcome') IN ('wait', 'request_user')
                    )
                  )
              )
            )
          )
        )
        OR (
          NOT (json_valid(t.task) = 1 AND json_type(t.task) = 'object')
          AND e.status IN ('completed', 'cancelled', 'failed')
          AND (
            e.execution_kind IN ('reasoning_turn', 'embodied_loop')
            OR EXISTS (SELECT 1 FROM execution_nodes n WHERE n.execution_id = e.execution_id AND n.node_type = 'embodied_tool_wait')
          )
        )
      )
    ORDER BY e.created_at, e.rowid`)
    .all(username) as { execution_id: string; status: ExecutionRecord['status']; has_embodied_tool_wait: number; task: string }[]

  const latestByObjective = new Map<string, { record: typeof rows[number]; task: ExecutionObjective }>()
  for (const record of rows) {
    const task = { ...ctx.decodeDocument(record.task) as ExecutionObjective, executionStatus: record.status }
    const objectiveKey = typeof task.objectiveId === 'string' && task.objectiveId.trim()
      ? `obj:${task.objectiveId.trim()}`
      : `exec:${record.execution_id}`
    const existing = latestByObjective.get(objectiveKey)
    if (!existing || String(task.updatedAt ?? '').localeCompare(String(existing.task.updatedAt ?? '')) >= 0) {
      latestByObjective.set(objectiveKey, { record, task })
    }
  }

  const candidates = [...latestByObjective.values()].filter(({ record, task }) => {
    if (record.status === 'cancelled' || record.status === 'failed') return false
    if (task.decision.objectiveComplete) return false
    if (task.decision.outcome === 'report' && task.decision.continuationPolicy === 'none') return false
    if (['abandon', 'cancel', 'complete', 'failed'].includes(task.decision.outcome)) return false
    if (record.status === 'completed') {
      return ['wait', 'request_user'].includes(task.decision.outcome)
        && (
          Boolean(record.has_embodied_tool_wait)
          || task.decision.outcome === 'request_user'
          || Boolean(task.actionStatus)
          || Boolean(task.decision.nextInstruction)
          || task.decision.continuationPolicy === 'parked'
        )
    }
    return true
  })

  candidates.sort((a, b) => b.task.updatedAt.localeCompare(a.task.updatedAt))
  const isParkedCandidate = ({ record, task }: (typeof candidates)[number]) =>
    record.status === 'idle'
    || record.status === 'completed'
    || task.decision.continuationPolicy === 'parked'

  return {
    currentTask: candidates.find(entry => !isParkedCandidate(entry))?.task ?? null,
    parkedGoals: candidates.filter(isParkedCandidate).map(({ task }) => task),
  }
}

export function queryObservationHistory(ctx: StoreProjectionContext, executionId: string, query: ObservationHistoryQuery): VisualObservationRecord[] {
  if (!query.environmentId || !query.adapter || !query.sessionId || !Number.isSafeInteger(query.limit) || query.limit < 0) {
    throw new Error('Observation history requires environment, adapter and a non-negative limit')
  }
  return (ctx.db.prepare(`SELECT observation FROM execution_observations
    WHERE username=? AND environment_id=? AND adapter=? AND robot_id=? AND (? IS NOT NULL OR session_id=?)
    ORDER BY interpreted_at DESC, observation_id DESC LIMIT ?`)
    .all(ctx.get(executionId).username, query.environmentId, query.adapter, query.robotId ?? '', query.robotId, query.sessionId, query.limit) as { observation: string }[])
    .map(row => ctx.decodeDocument(row.observation) as VisualObservationRecord).reverse()
}

/** A retained observation may outlive its originating execution. Every reader
 * retains the same record and frames with its own successful checkpoint. */
export function queryObservationFrames(ctx: StoreProjectionContext, executionId: string, observation: VisualObservationRecord): EnvironmentVisualFrame[] {
  const row = ctx.db.prepare('SELECT username, identity FROM execution_observations WHERE observation_id=?')
    .get(observation.observationId) as { username: string; identity: string } | undefined
  if (!row || row.username !== ctx.get(executionId).username || row.identity !== contentHash(observation)) {
    throw new ExecutionConflictError('Observation does not belong to this profile or changed identity')
  }
  return observation.frames.map(frame => {
    const saved = ctx.db.prepare(`SELECT f.frame FROM execution_frames f JOIN execution_observation_refs r USING(execution_id)
      WHERE r.observation_id=? AND f.frame_id=? LIMIT 1`).get(observation.observationId, frame.id) as { frame: string } | undefined
    if (!saved) throw new ExecutionConflictError('Retained observation lost its source frame')
    return ctx.decodeDocument(saved.frame) as EnvironmentVisualFrame
  })
}

export function readStoreObservationHistory(ctx: StoreProjectionContext, executionId: string, query: ObservationHistoryQuery): { observations: VisualObservationRecord[]; frames: EnvironmentVisualFrame[] } {
  return ctx.db.transaction(() => {
    const observations = queryObservationHistory(ctx, executionId, query)
    return { observations, frames: observations.flatMap(observation => queryObservationFrames(ctx, executionId, observation)) }
  })()
}

/** Current context needs active work, not decoded historical executions. */
export function queryActiveExecutions(ctx: StoreProjectionContext, username: string): ExecutionRecord[] {
  const rows = ctx.db.prepare(`SELECT e.*, w.reason AS waiting_reason
    FROM executions e LEFT JOIN execution_waits w USING(execution_id)
    WHERE e.username = ? AND e.status IN ('running', 'waiting', 'idle') ORDER BY e.created_at`)
    .all(username)
  return rows.map(row => ctx.executionRecord(row))
}

/** Select unfinished handoffs before decoding; dormant goals and settled history need no sweep. */
export function queryRecoveryExecutions(ctx: StoreProjectionContext, unfinishedExecutionIds: string[]): ExecutionRecord[] {
  const rows = ctx.db.prepare(`SELECT e.*, w.reason AS waiting_reason
    FROM executions e LEFT JOIN execution_waits w USING(execution_id)
    WHERE e.execution_id IN (
      SELECT execution_id FROM executions WHERE status='running'
      UNION
      SELECT e.execution_id FROM execution_waits w JOIN executions e USING(execution_id)
        WHERE e.status='waiting' AND w.reason IN ('interrupted', 'effect_delivery')
      UNION
      SELECT o.execution_id FROM execution_outbox o JOIN executions e USING(execution_id)
        WHERE o.status='pending' AND e.status IN ('running', 'waiting', 'idle')
      UNION
      SELECT o.execution_id FROM execution_outbox o JOIN executions e USING(execution_id)
        WHERE e.status IN ('failed', 'cancelled') AND o.kind='coordinator_work'
          AND o.status IN ('pending', 'admitted', 'cancelled')
          AND (o.status!='cancelled' OR o.work_result_identity IS NULL)
          AND NOT EXISTS (SELECT 1 FROM execution_events v
            WHERE v.execution_id=o.execution_id AND v.event_id='work:' || o.work_item_id || ':undispatched')
      UNION SELECT value FROM json_each(?)
    ) ORDER BY e.created_at`).all(JSON.stringify(unfinishedExecutionIds))
  return rows.map(row => ctx.executionRecord(row))
}

/** Resolve subscriptions before decoding; completed history is not sensor work. */
export function queryWaitingExecutions(ctx: StoreProjectionContext, username: string, reasons: string[]): ExecutionRecord[] {
  const rows = ctx.stmt(`SELECT e.*, w.reason AS waiting_reason
    FROM execution_waits w JOIN executions e USING(execution_id)
    WHERE w.reason IN (SELECT value FROM json_each(?)) AND e.username=? AND e.status='waiting'
    ORDER BY e.created_at`).all(JSON.stringify(reasons), username)
  return rows.map(row => ctx.executionRecord(row))
}

/** Select graph membership before decoding retained execution definitions. */
export function* iterateNodeExecutionsQuery(ctx: StoreProjectionContext, username: string, nodeType: string, newestFirst = false,
  dispatchFilter?: { originatingAgent: string; includeExecutionEvents?: boolean }): Generator<ExecutionRecord> {
  const order = newestFirst ? 'DESC' : 'ASC'
  const activity = dispatchFilter ? `AND e.execution_id IN (
    SELECT execution_id FROM execution_outbox WHERE producer=?
    UNION SELECT execution_id FROM execution_outbox WHERE requested_by=?
    UNION SELECT execution_id FROM execution_outbox WHERE triggered_by=?
    ${dispatchFilter.includeExecutionEvents ? "UNION SELECT execution_id FROM execution_outbox WHERE kind='execution_event'" : ''}
  )` : ''
  const rows = ctx.db.prepare(`SELECT e.*, w.reason AS waiting_reason
    FROM execution_nodes n JOIN executions e USING(execution_id)
    LEFT JOIN execution_waits w USING(execution_id)
    WHERE n.username=? AND n.node_type=? ${activity} ORDER BY n.created_at ${order}, n.rowid ${order}`)
    .iterate(username, nodeType, ...(dispatchFilter ? Array(3).fill(dispatchFilter.originatingAgent) : []))
  for (const row of rows) yield ctx.executionRecord(row)
}

/** Independent root graphs retain the runtime's original work admission identity. */
export function queryWorkExecutions(ctx: StoreProjectionContext, username: string, workItemId: string): ExecutionRecord[] {
  const prefix = `${username}:${workItemId}:graph:`
  const rows = ctx.db.prepare(`SELECT e.*, w.reason AS waiting_reason
    FROM execution_entries a JOIN executions e USING(execution_id)
    LEFT JOIN execution_waits w USING(execution_id)
    WHERE a.admission_key>=? AND a.admission_key<? AND e.username=?
    ORDER BY e.created_at, e.rowid`).all(prefix, `${username}:${workItemId}:graph;`, username)
  return rows.map(row => ctx.executionRecord(row))
}

/** Resolve a root's recorded work admission back to its retained parent dispatch. */
export function queryExecutionWork(ctx: StoreProjectionContext, executionId: string): DispatchRecord | null {
  const entry = ctx.db.prepare(`SELECT a.admission_key, e.username FROM execution_entries a
    JOIN executions e USING(execution_id) WHERE a.execution_id=?`).get(executionId) as
    { admission_key: string; username: string } | undefined
  if (!entry) return null
  const prefix = `${entry.username}:`
  const admission = entry.admission_key.slice(prefix.length)
  const suffix = /:graph:\d+$/.exec(admission)
  if (!entry.admission_key.startsWith(prefix) || !suffix) return null
  const workItemId = admission.slice(0, suffix.index)
  const row = ctx.db.prepare(`SELECT o.effect_id FROM execution_outbox o JOIN executions e USING(execution_id)
    WHERE o.work_item_id=? AND e.username=?`).get(workItemId, entry.username) as { effect_id: string } | undefined
  return row ? ctx.dispatch(row.effect_id) : null
}

/** Queue projection: read history and its optional task selection together. */
export function queryExecutionSummaries(ctx: StoreProjectionContext, username: string, terminalHistoryCount?: number) {
  // Apply the Queue UI's existing history window before decoding records.
  // Live work is always included; this never prunes saved execution state.
  const history = terminalHistoryCount === undefined ? '' : `AND (e.status IN ('running', 'waiting')
    OR e.execution_id IN (SELECT execution_id FROM executions WHERE username = ?
      AND status NOT IN ('running', 'waiting') ORDER BY updated_at DESC LIMIT ?))`
  const rows = ctx.db.prepare(`SELECT e.execution_id, e.definition, e.status, e.updated_at,
    e.owner, e.lease_until, w.reason, t.task,
    (SELECT MAX(g.lease_until) FROM execution_graphs g WHERE g.execution_id=e.execution_id AND g.owner IS NOT NULL) AS child_lease_until
    FROM executions e
    LEFT JOIN execution_waits w USING(execution_id)
    LEFT JOIN execution_task t USING(execution_id)
    WHERE e.username = ? ${history} ORDER BY e.created_at`)
    .all(...(terminalHistoryCount === undefined ? [username] : [username, username, terminalHistoryCount])) as any[]
  const now = Date.now()
  return rows.map(row => ({
    executionId: row.execution_id as string, graph: ctx.codec.decode(row.definition).graphId as string,
    status: row.status as ExecutionRecord['status'], waitingReason: row.reason ?? undefined,
    updatedAt: new Date(row.updated_at).toISOString(),
    personResume: row.task ? (ctx.decodeDocument(row.task) as ExecutionObjective).personResume : undefined,
    liveWriter: Boolean(row.owner && (row.lease_until ?? 0) > now || (row.child_lease_until ?? 0) > now),
  }))
}
