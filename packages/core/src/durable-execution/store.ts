import type { Priority } from '../queue/types.js'
import type { SvelteFlowGraph } from '../cognitive-graph-schema.js'
import Database from 'better-sqlite3'
import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { validateVisualObservation, type ObservationHistoryQuery, type VisualObservationRecord } from '../visual-observation.js'
import { immutableEnvironmentVisualFrame } from '../environment-interface/timing.js'
import {
  ExecutionCancelledError, ExecutionConflictError, ExecutionBusyError,
  type CheckpointTransition, type DispatchIntent, type DispatchRecord,
  type ExecutionDefinition, type ExecutionEvent, type ExecutionLease,
  type ExecutionRecord, type NewExecutionEvent,
} from './types.js'

// Bump when the owned schema or migrations change. Publish only after migration commits.
const EXECUTION_SCHEMA_VERSION = 3

type ClaimedActionReceipt = Pick<import('../queue/types.js').QueuedTask,
  'id' | 'type' | 'handler' | 'state' | 'username' | 'input' | 'durable' | 'startedAt' | 'bodyLease'>

interface ActionResultEvidence {
  /** The command's execution ended even when its physical result was not observed. */
  executionEnded?: boolean
  /** Compare-and-set against a specifically identified local delivery conclusion. */
  reconcilesEventId?: string
  /** A late transport diagnostic cannot replace a verified physical result. */
  deliveryOnly?: boolean
}

const SORTED_KEY_CACHE_LIMIT = 4096
const sortedKeyCache = new Map<string, { keys: string[]; jsonKeys: string[] }>()
const BLOB_REF_PREFIX = '\u0000mh-blob:'
const LITERAL_PREFIX = '\u0000mh-literal:'
const CHUNK_ARRAY_MARKER = '\u0000mh-chunks'
const ARRAY_CHUNK_SIZE = 8
const ARRAY_ELEMENT_BLOB_THRESHOLD = 768
const BLOB_REF_JSON_LEN = JSON.stringify(`${BLOB_REF_PREFIX}${'0'.repeat(64)}`).length

function isChunkedArray(value: unknown): value is { [CHUNK_ARRAY_MARKER]: 1; len: number; size: number; chunks: unknown } {
  return Boolean(
    value
    && typeof value === 'object'
    && !Array.isArray(value)
    && Object.prototype.hasOwnProperty.call(value, CHUNK_ARRAY_MARKER),
  )
}

function jsonStringLiteral(value: string): string {
  const len = value.length
  if (len <= 256) {
    for (let i = 0; i < len; i++) {
      const code = value.charCodeAt(i)
      if (code < 0x20 || code === 34 || code === 92 || (code >= 0xD800 && code <= 0xDFFF)) {
        return JSON.stringify(value)
      }
    }
    return `"${value}"`
  }
  return JSON.stringify(value)
}

function sortedKeysForCanonical(obj: Record<string, unknown>): { keys: string[]; jsonKeys: string[] } {
  const rawKeys = Object.keys(obj)
  if (rawKeys.length === 0) return { keys: [], jsonKeys: [] }
  if (rawKeys.length === 1) {
    const key = rawKeys[0]
    return { keys: [key], jsonKeys: [jsonStringLiteral(key)] }
  }
  let hasNullByte = false
  for (let i = 0; i < rawKeys.length; i++) {
    if (rawKeys[i].indexOf('\0') !== -1) {
      hasNullByte = true
      break
    }
  }
  if (!hasNullByte) {
    const sig = rawKeys.join('\0')
    const cached = sortedKeyCache.get(sig)
    if (cached) return cached
    const keys = rawKeys.slice().sort((a, b) => a.localeCompare(b))
    const jsonKeys = new Array<string>(keys.length)
    for (let i = 0; i < keys.length; i++) jsonKeys[i] = jsonStringLiteral(keys[i])
    if (sortedKeyCache.size >= SORTED_KEY_CACHE_LIMIT) sortedKeyCache.clear()
    const entry = { keys, jsonKeys }
    sortedKeyCache.set(sig, entry)
    return entry
  }
  const keys = rawKeys.slice().sort((a, b) => a.localeCompare(b))
  const jsonKeys = new Array<string>(keys.length)
  for (let i = 0; i < keys.length; i++) jsonKeys[i] = jsonStringLiteral(keys[i])
  return { keys, jsonKeys }
}

/** Stable serialization for identity/conflict checks, not semantic interpretation. */
export function canonicalJSON(value: unknown): string {
  if (value === null) return 'null'
  const kind = typeof value
  if (kind === 'string') return jsonStringLiteral(value as string)
  if (kind !== 'object') {
    const result = JSON.stringify(value)
    if (result === undefined) throw new Error('Durable values must be JSON serializable')
    return result
  }
  if (Array.isArray(value)) {
    const len = value.length
    if (len === 0) return '[]'
    let out = '[' + canonicalJSON(value[0])
    for (let i = 1; i < len; i++) out += ',' + canonicalJSON(value[i])
    return out + ']'
  }
  const obj = value as Record<string, unknown>
  const { keys, jsonKeys } = sortedKeysForCanonical(obj)
  if (keys.length === 0) return '{}'
  let out = '{'
  let first = true
  for (let i = 0; i < keys.length; i++) {
    const entry = obj[keys[i]]
    if (entry === undefined) continue
    if (!first) out += ','
    first = false
    out += jsonKeys[i] + ':' + canonicalJSON(entry)
  }
  return out + '}'
}

function jsonStringLength(value: string): number {
  const len = value.length
  if (len <= 256) {
    for (let i = 0; i < len; i++) {
      const code = value.charCodeAt(i)
      if (code < 0x20 || code === 34 || code === 92 || (code >= 0xD800 && code <= 0xDFFF)) {
        return JSON.stringify(value).length
      }
    }
    return len + 2
  }
  return JSON.stringify(value).length
}

export function contentHash(value: unknown): string {
  return createHash('sha256').update(canonicalJSON(value)).digest('hex')
}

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
  private readonly frozenObjects = new WeakMap<object, { out: { val: any; len: number }; rawBlobs: Array<[string, unknown]> }>()
  private readonly definitionDecodeCache = new Map<string, ExecutionDefinition>()
  private readScope: { envelopes: Map<string, any>; blobs: Map<string, any> } | null = null

  constructor(
    filename: string,
    readonly codec: {
      encode(value: unknown): string
      decode(text: string): any
      digest?(value: unknown): string
    } = { encode: canonicalJSON, decode: JSON.parse as (text: string) => any },
    private readonly originRuntimeId?: string,
  ) {
    if (filename !== ':memory:') fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 })
    this.db = new Database(filename)
    try {
      if (filename !== ':memory:' && (fs.statSync(filename).mode & 0o777) !== 0o600) {
        fs.chmodSync(filename, 0o600)
      }
      if (this.db.pragma('journal_mode', { simple: true }) !== 'wal') {
        this.db.pragma('journal_mode = WAL')
      }
      if (filename !== ':memory:') {
        for (const sidecar of [`${filename}-wal`, `${filename}-shm`]) {
          try {
            const stat = fs.lstatSync(sidecar)
            if (!stat.isSymbolicLink() && (stat.mode & 0o777) !== 0o600) {
              fs.chmodSync(sidecar, 0o600)
            }
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
          }
        }
      }
      // WAL retains committed work across application crashes without a disk
      // sync per node. Power loss may roll back recent commits.
      this.db.pragma('synchronous = NORMAL')
      this.db.pragma('foreign_keys = ON')
      this.db.pragma('busy_timeout = 5000')
      const schemaVersion = this.db.pragma('user_version', { simple: true }) as number
      if (schemaVersion > EXECUTION_SCHEMA_VERSION) {
        throw new Error(`Unsupported execution store schema version ${schemaVersion} (max supported: ${EXECUTION_SCHEMA_VERSION})`)
      }
      if (schemaVersion === EXECUTION_SCHEMA_VERSION) {
        this.hasCheckpointSchema = true
        return
      }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS executions (
        execution_id TEXT PRIMARY KEY, username TEXT NOT NULL, definition TEXT NOT NULL,
        status TEXT NOT NULL, checkpoint_version INTEGER NOT NULL DEFAULT 0,
        last_sequence INTEGER NOT NULL DEFAULT 0, processed_sequence INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, cancelled_at INTEGER,
        owner TEXT, owner_generation INTEGER NOT NULL DEFAULT 0, lease_until INTEGER, origin_runtime_id TEXT,
        deferred_resume_sequence INTEGER NOT NULL DEFAULT 0, deferred_resume_event_id TEXT
      );
      CREATE TABLE IF NOT EXISTS execution_events (
        execution_id TEXT NOT NULL REFERENCES executions(execution_id) ON DELETE CASCADE,
        event_id TEXT NOT NULL, sequence INTEGER NOT NULL, kind TEXT NOT NULL,
        payload TEXT NOT NULL, identity TEXT NOT NULL, parent_event_id TEXT,
        action_id TEXT, work_item_id TEXT, created_at INTEGER NOT NULL,
        PRIMARY KEY(execution_id, event_id), UNIQUE(execution_id, sequence)
      );
      CREATE TABLE IF NOT EXISTS execution_waits (
        execution_id TEXT PRIMARY KEY REFERENCES executions(execution_id) ON DELETE CASCADE,
        reason TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS execution_retirements (
        execution_id TEXT PRIMARY KEY, retired_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS execution_heads (
        execution_id TEXT NOT NULL REFERENCES executions(execution_id) ON DELETE CASCADE,
        namespace TEXT NOT NULL, checkpoint_id TEXT NOT NULL,
        PRIMARY KEY(execution_id, namespace)
      );
      CREATE TABLE IF NOT EXISTS execution_transitions (
        execution_id TEXT NOT NULL REFERENCES executions(execution_id) ON DELETE CASCADE,
        transition_id TEXT NOT NULL, identity TEXT NOT NULL,
        PRIMARY KEY(execution_id, transition_id)
      );
      CREATE TABLE IF NOT EXISTS execution_graphs (
        execution_id TEXT NOT NULL REFERENCES executions(execution_id) ON DELETE CASCADE,
        invocation_id TEXT NOT NULL, definition TEXT NOT NULL, graph TEXT,
        owner TEXT, owner_generation INTEGER NOT NULL DEFAULT 0, lease_until INTEGER,
        PRIMARY KEY(execution_id, invocation_id)
      );
      CREATE TABLE IF NOT EXISTS execution_entries (
        execution_id TEXT PRIMARY KEY REFERENCES executions(execution_id) ON DELETE CASCADE,
        admission_key TEXT NOT NULL UNIQUE, bootstrap TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS execution_task (
        execution_id TEXT PRIMARY KEY REFERENCES executions(execution_id) ON DELETE CASCADE,
        checkpoint_id TEXT NOT NULL, task TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS execution_frames (
        execution_id TEXT NOT NULL REFERENCES executions(execution_id) ON DELETE CASCADE,
        frame_id TEXT NOT NULL, identity TEXT NOT NULL, frame TEXT NOT NULL,
        PRIMARY KEY(execution_id, frame_id)
      );
      CREATE TABLE IF NOT EXISTS execution_outbox (
        effect_id TEXT PRIMARY KEY,
        execution_id TEXT NOT NULL REFERENCES executions(execution_id) ON DELETE CASCADE,
        checkpoint_id TEXT NOT NULL, kind TEXT NOT NULL, payload TEXT NOT NULL,
        identity TEXT NOT NULL, action_id TEXT UNIQUE,
        status TEXT NOT NULL DEFAULT 'pending', work_item_id TEXT, attempt_generation INTEGER,
        producer TEXT, requested_by TEXT, triggered_by TEXT
      );
      CREATE TABLE IF NOT EXISTS execution_blobs (
        hash TEXT PRIMARY KEY, value TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS execution_blob_refs (
        execution_id TEXT NOT NULL REFERENCES executions(execution_id) ON DELETE CASCADE,
        hash TEXT NOT NULL REFERENCES execution_blobs(hash), PRIMARY KEY(execution_id, hash)
      );
      CREATE INDEX IF NOT EXISTS execution_event_order ON execution_events(execution_id, sequence);
      CREATE INDEX IF NOT EXISTS execution_wait_reason ON execution_waits(reason, execution_id);
      CREATE INDEX IF NOT EXISTS execution_dispatch_state ON execution_outbox(execution_id, status);
      CREATE INDEX IF NOT EXISTS execution_dispatch_work ON execution_outbox(work_item_id);
      CREATE INDEX IF NOT EXISTS execution_status_updated ON executions(status, updated_at);
      CREATE INDEX IF NOT EXISTS execution_dispatch_recovery ON execution_outbox(status, kind, execution_id);
      CREATE TABLE IF NOT EXISTS execution_observations (
        observation_id TEXT PRIMARY KEY, username TEXT NOT NULL, environment_id TEXT NOT NULL,
        adapter TEXT NOT NULL, robot_id TEXT NOT NULL, session_id TEXT NOT NULL,
        interpreted_at TEXT NOT NULL, identity TEXT NOT NULL, observation TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS execution_observation_refs (
        execution_id TEXT NOT NULL REFERENCES executions(execution_id) ON DELETE CASCADE,
        observation_id TEXT NOT NULL REFERENCES execution_observations(observation_id),
        PRIMARY KEY(execution_id, observation_id)
      );
      CREATE INDEX IF NOT EXISTS execution_observation_history
        ON execution_observations(username, environment_id, adapter, robot_id, interpreted_at);
      CREATE INDEX IF NOT EXISTS execution_blob_ref_hash ON execution_blob_refs(hash);
      CREATE INDEX IF NOT EXISTS execution_observation_ref_id ON execution_observation_refs(observation_id);
      CREATE INDEX IF NOT EXISTS execution_user_updated ON executions(username, updated_at);
      CREATE TABLE IF NOT EXISTS checkpoints (
        thread_id TEXT NOT NULL,
        checkpoint_ns TEXT NOT NULL DEFAULT '',
        checkpoint_id TEXT NOT NULL,
        parent_checkpoint_id TEXT,
        type TEXT,
        checkpoint BLOB,
        metadata BLOB,
        PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id)
      );
      CREATE TABLE IF NOT EXISTS writes (
        thread_id TEXT NOT NULL,
        checkpoint_ns TEXT NOT NULL DEFAULT '',
        checkpoint_id TEXT NOT NULL,
        task_id TEXT NOT NULL,
        idx INTEGER NOT NULL,
        channel TEXT NOT NULL,
        type TEXT,
        value BLOB,
        PRIMARY KEY (thread_id, checkpoint_ns, checkpoint_id, task_id, idx)
      );
    `)
    this.db.transaction(() => {
      const graphColumns = this.db.pragma('table_info(execution_graphs)') as { name: string }[]
      for (const [name, type] of [['graph', 'TEXT'], ['owner', 'TEXT'], ['owner_generation', 'INTEGER NOT NULL DEFAULT 0'], ['lease_until', 'INTEGER']]) {
        if (!graphColumns.some(column => column.name === name)) this.db.exec(`ALTER TABLE execution_graphs ADD COLUMN ${name} ${type}`)
      }
      if (!(this.db.pragma('table_info(executions)') as { name: string }[]).some(column => column.name === 'priority')) {
        this.db.exec('ALTER TABLE executions ADD COLUMN priority TEXT')
        // Existing question-only continuations retain their checkpoint and goal,
        // but have no processing left until a new input is actually admitted.
        this.db.prepare(`UPDATE executions SET status='idle' WHERE status='waiting'
          AND execution_id IN (SELECT execution_id FROM execution_waits WHERE reason='user_or_autonomy')
          AND (owner IS NULL OR lease_until<=?)
          AND NOT EXISTS (SELECT 1 FROM execution_outbox o WHERE o.execution_id=executions.execution_id
            AND o.status IN ('pending','admitted','accepted','outcome_unknown'))
          AND NOT EXISTS (SELECT 1 FROM execution_events v WHERE v.execution_id=executions.execution_id
            AND v.sequence>executions.processed_sequence AND v.kind IN ('user_steering','autonomy_trigger'))`)
          .run(Date.now())
      }
      if (!(this.db.pragma('table_info(executions)') as { name: string }[]).some(column => column.name === 'origin_runtime_id')) {
        this.db.exec('ALTER TABLE executions ADD COLUMN origin_runtime_id TEXT')
      }
      if (!(this.db.pragma('table_info(executions)') as { name: string }[]).some(column => column.name === 'deferred_resume_sequence')) {
        this.db.exec('ALTER TABLE executions ADD COLUMN deferred_resume_sequence INTEGER NOT NULL DEFAULT 0')
      }
      if (!(this.db.pragma('table_info(executions)') as { name: string }[]).some(column => column.name === 'deferred_resume_event_id')) {
        this.db.exec('ALTER TABLE executions ADD COLUMN deferred_resume_event_id TEXT')
      }
      if (!(this.db.pragma('table_info(execution_outbox)') as { name: string }[]).some(column => column.name === 'attempt_generation')) {
        this.db.exec('ALTER TABLE execution_outbox ADD COLUMN attempt_generation INTEGER')
      }
      if (!(this.db.pragma('table_info(execution_outbox)') as { name: string }[]).some(column => column.name === 'work_result_identity')) {
        this.db.exec('ALTER TABLE execution_outbox ADD COLUMN work_result_identity TEXT')
      }
      const outboxColumns = this.db.pragma('table_info(execution_outbox)') as { name: string }[]
      const originColumns = ['producer', 'requested_by', 'triggered_by']
      if (originColumns.some(name => !outboxColumns.some(column => column.name === name))) {
        for (const name of originColumns) {
          if (!outboxColumns.some(column => column.name === name)) this.db.exec(`ALTER TABLE execution_outbox ADD COLUMN ${name} TEXT`)
        }
        const update = this.db.prepare('UPDATE execution_outbox SET producer=?, requested_by=?, triggered_by=? WHERE effect_id=?')
        for (const row of this.db.prepare('SELECT effect_id, payload FROM execution_outbox').all() as { effect_id: string; payload: string }[]) {
          const origins = [['metadata', 'producer'], ['metadata', 'requestedBy'], ['input', 'triggeredBy']]
            .map(field => this.decodeDocument(row.payload, field)).map(value => typeof value === 'string' ? value : null)
          update.run(...origins, row.effect_id)
        }
      }
      this.db.exec(`CREATE INDEX IF NOT EXISTS execution_dispatch_producer ON execution_outbox(producer, execution_id);
        CREATE INDEX IF NOT EXISTS execution_dispatch_requestor ON execution_outbox(requested_by, execution_id);
        CREATE INDEX IF NOT EXISTS execution_dispatch_trigger ON execution_outbox(triggered_by, execution_id);
        CREATE INDEX IF NOT EXISTS execution_dispatch_kind ON execution_outbox(kind, execution_id);`)
      if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='execution_nodes'").get()) {
        this.db.exec(`CREATE TABLE execution_nodes (
          execution_id TEXT NOT NULL REFERENCES executions(execution_id) ON DELETE CASCADE,
          username TEXT NOT NULL, node_type TEXT NOT NULL, created_at INTEGER NOT NULL,
          PRIMARY KEY(execution_id, node_type)
        );
        CREATE INDEX execution_node_history ON execution_nodes(username, node_type, created_at);`)
        // Derive membership once from canonical definitions, including retained
        // executions. Routine reads never decode unrelated graph definitions.
        for (const row of this.db.prepare('SELECT execution_id, username, definition, created_at FROM executions ORDER BY rowid').all() as any[]) {
          this.indexExecutionNodes(row.execution_id, row.username, this.codec.decode(row.definition), row.created_at)
        }
      }
      this.db.exec('DROP INDEX IF EXISTS execution_work_receipt_pending')
      if (schemaVersion < EXECUTION_SCHEMA_VERSION) this.db.pragma(`user_version = ${EXECUTION_SCHEMA_VERSION}`)
    }).immediate()
    this.hasCheckpointSchema = true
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

  /** Read projection only: idle and parked goals are retained without claiming current work. */
  projectedTasks(username: string): { currentTask: import('./types.js').ExecutionObjective | null; parkedGoals: import('./types.js').ExecutionObjective[] } {
    const rows = this.db.prepare(`SELECT e.execution_id, e.status,
      EXISTS (SELECT 1 FROM execution_nodes n WHERE n.execution_id = e.execution_id AND n.node_type = 'embodied_tool_wait') AS has_embodied_tool_wait,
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
                  EXISTS (SELECT 1 FROM execution_nodes n WHERE n.execution_id = e.execution_id AND n.node_type = 'embodied_tool_wait')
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
            AND EXISTS (SELECT 1 FROM execution_nodes n WHERE n.execution_id = e.execution_id AND n.node_type = 'embodied_tool_wait')
          )
        )
      ORDER BY e.created_at, e.rowid`)
      .all(username) as { execution_id: string; status: ExecutionRecord['status']; has_embodied_tool_wait: number; task: string }[]

    const latestByObjective = new Map<string, { record: typeof rows[number]; task: import('./types.js').ExecutionObjective }>()
    for (const record of rows) {
      const task = { ...this.decodeDocument(record.task) as import('./types.js').ExecutionObjective, executionStatus: record.status }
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

  frame(executionId: string, frameId: string): import('../environment-interface/types.js').EnvironmentVisualFrame | null {
    const row = this.db.prepare('SELECT frame FROM execution_frames WHERE execution_id = ? AND frame_id = ?').get(executionId, frameId) as any
    return row ? this.decodeDocument(row.frame) : null
  }

  observationHistory(executionId: string, query: ObservationHistoryQuery): VisualObservationRecord[] {
    if (!query.environmentId || !query.adapter || !query.sessionId || !Number.isSafeInteger(query.limit) || query.limit < 0) {
      throw new Error('Observation history requires environment, adapter and a non-negative limit')
    }
    return (this.db.prepare(`SELECT observation FROM execution_observations
      WHERE username=? AND environment_id=? AND adapter=? AND robot_id=? AND (? IS NOT NULL OR session_id=?)
      ORDER BY interpreted_at DESC, observation_id DESC LIMIT ?`)
      .all(this.get(executionId).username, query.environmentId, query.adapter, query.robotId ?? '', query.robotId, query.sessionId, query.limit) as { observation: string }[])
      .map(row => this.decodeDocument(row.observation) as VisualObservationRecord).reverse()
  }

  /** A retained observation may outlive its originating execution. Every reader
   * retains the same record and frames with its own successful checkpoint. */
  observationFrames(executionId: string, observation: VisualObservationRecord) {
    const row = this.db.prepare('SELECT username, identity FROM execution_observations WHERE observation_id=?')
      .get(observation.observationId) as { username: string; identity: string } | undefined
    if (!row || row.username !== this.get(executionId).username || row.identity !== contentHash(observation)) {
      throw new ExecutionConflictError('Observation does not belong to this profile or changed identity')
    }
    return observation.frames.map(frame => {
      const saved = this.db.prepare(`SELECT f.frame FROM execution_frames f JOIN execution_observation_refs r USING(execution_id)
        WHERE r.observation_id=? AND f.frame_id=? LIMIT 1`).get(observation.observationId, frame.id) as { frame: string } | undefined
      if (!saved) throw new ExecutionConflictError('Retained observation lost its source frame')
      return this.decodeDocument(saved.frame) as import('../environment-interface/types.js').EnvironmentVisualFrame
    })
  }

  readObservationHistory(executionId: string, query: ObservationHistoryQuery) {
    return this.db.transaction(() => {
      const observations = this.observationHistory(executionId, query)
      return { observations, frames: observations.flatMap(observation => this.observationFrames(executionId, observation)) }
    })()
  }

  /** Run status is a projection of the committed root checkpoint, not an objective decision. */
  settle(lease: ExecutionLease, status: 'completed' | 'waiting' | 'failed', waitingReason?: string): void {
    this.db.transaction(() => {
      this.assertLease(lease)
      const record = this.get(lease.executionId)
      if (record.cancelledAt !== null) return
      if (['completed', 'failed'].includes(record.status)) {
        if (record.status !== status) throw new ExecutionConflictError('A terminal execution cannot be revived')
        return
      }
      const pendingForCompleted = this.hasPendingEffectDelivery(lease.executionId, false)
      const pendingForIdle = this.hasPendingEffectDelivery(lease.executionId, true)
      const pendingInput = this.hasPendingInput(lease.executionId)
      const hasDeferredResume = this.hasDeferredResume(lease.executionId)
      const nextStatus = status === 'completed' && (pendingForCompleted || pendingInput) ? 'waiting'
        : status === 'waiting' && waitingReason === 'user_or_autonomy' && !pendingForIdle && !pendingInput && !hasDeferredResume ? 'idle' : status
      this.stmt('UPDATE executions SET status = ?, updated_at = ? WHERE execution_id = ?')
        .run(nextStatus, Date.now(), lease.executionId)
      if (['waiting', 'idle'].includes(nextStatus)) {
        this.stmt('INSERT INTO execution_waits VALUES (?, ?) ON CONFLICT(execution_id) DO UPDATE SET reason=excluded.reason')
          .run(lease.executionId, waitingReason ?? (pendingInput ? 'pending_input' : 'effect_delivery'))
        this.flushDeferredResume(lease.executionId)
      } else {
        this.stmt('DELETE FROM execution_waits WHERE execution_id=?').run(lease.executionId)
        this.clearDeferredResume(lease.executionId)
      }
      this.noteWaitStateChange()
      this.settleFinishedDispatches(lease.executionId)
    }).immediate()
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

  /** Current context needs active work, not decoded historical executions. */
  active(username: string): ExecutionRecord[] {
    const rows = this.db.prepare(`SELECT e.*, w.reason AS waiting_reason
      FROM executions e LEFT JOIN execution_waits w USING(execution_id)
      WHERE e.username = ? AND e.status IN ('running', 'waiting', 'idle') ORDER BY e.created_at`)
      .all(username)
    return rows.map(row => this.executionRecord(row))
  }

  /** Select unfinished handoffs before decoding; dormant goals and settled history need no sweep. */
  recoveryExecutions(unfinishedExecutionIds: string[]): ExecutionRecord[] {
    const rows = this.db.prepare(`SELECT e.*, w.reason AS waiting_reason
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
    return rows.map(row => this.executionRecord(row))
  }

  /** Resolve subscriptions before decoding; completed history is not sensor work. */
  waitingFor(username: string, reasons: string[]): ExecutionRecord[] {
    const rows = this.stmt(`SELECT e.*, w.reason AS waiting_reason
      FROM execution_waits w JOIN executions e USING(execution_id)
      WHERE w.reason IN (SELECT value FROM json_each(?)) AND e.username=? AND e.status='waiting'
      ORDER BY e.created_at`).all(JSON.stringify(reasons), username)
    return rows.map(row => this.executionRecord(row))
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

  /** Select graph membership before decoding retained execution definitions. */
  *iterateNodeExecutions(username: string, nodeType: string, newestFirst = false,
    dispatchFilter?: { originatingAgent: string; includeExecutionEvents?: boolean }): Generator<ExecutionRecord> {
    const order = newestFirst ? 'DESC' : 'ASC'
    const activity = dispatchFilter ? `AND e.execution_id IN (
      SELECT execution_id FROM execution_outbox WHERE producer=?
      UNION SELECT execution_id FROM execution_outbox WHERE requested_by=?
      UNION SELECT execution_id FROM execution_outbox WHERE triggered_by=?
      ${dispatchFilter.includeExecutionEvents ? "UNION SELECT execution_id FROM execution_outbox WHERE kind='execution_event'" : ''}
    )` : ''
    const rows = this.db.prepare(`SELECT e.*, w.reason AS waiting_reason
      FROM execution_nodes n JOIN executions e USING(execution_id)
      LEFT JOIN execution_waits w USING(execution_id)
      WHERE n.username=? AND n.node_type=? ${activity} ORDER BY n.created_at ${order}, n.rowid ${order}`)
      .iterate(username, nodeType, ...(dispatchFilter ? Array(3).fill(dispatchFilter.originatingAgent) : []))
    for (const row of rows) yield this.executionRecord(row)
  }

  /** Independent root graphs retain the runtime's original work admission identity. */
  workExecutions(username: string, workItemId: string): ExecutionRecord[] {
    const prefix = `${username}:${workItemId}:graph:`
    const rows = this.db.prepare(`SELECT e.*, w.reason AS waiting_reason
      FROM execution_entries a JOIN executions e USING(execution_id)
      LEFT JOIN execution_waits w USING(execution_id)
      WHERE a.admission_key>=? AND a.admission_key<? AND e.username=?
      ORDER BY e.created_at, e.rowid`).all(prefix, `${username}:${workItemId}:graph;`, username)
    return rows.map(row => this.executionRecord(row))
  }

  /** Resolve a root's recorded work admission back to its retained parent dispatch. */
  executionWork(executionId: string): DispatchRecord | null {
    const entry = this.db.prepare(`SELECT a.admission_key, e.username FROM execution_entries a
      JOIN executions e USING(execution_id) WHERE a.execution_id=?`).get(executionId) as
      { admission_key: string; username: string } | undefined
    if (!entry) return null
    const prefix = `${entry.username}:`
    const admission = entry.admission_key.slice(prefix.length)
    const suffix = /:graph:\d+$/.exec(admission)
    if (!entry.admission_key.startsWith(prefix) || !suffix) return null
    const workItemId = admission.slice(0, suffix.index)
    const row = this.db.prepare(`SELECT o.effect_id FROM execution_outbox o JOIN executions e USING(execution_id)
      WHERE o.work_item_id=? AND e.username=?`).get(workItemId, entry.username) as { effect_id: string } | undefined
    return row ? this.dispatch(row.effect_id) : null
  }

  /** Queue projection: read history and its optional task selection together. */
  summaries(username: string, terminalHistoryCount?: number) {
    // Apply the Queue UI's existing history window before decoding records.
    // Live work is always included; this never prunes saved execution state.
    const history = terminalHistoryCount === undefined ? '' : `AND (e.status IN ('running', 'waiting')
      OR e.execution_id IN (SELECT execution_id FROM executions WHERE username = ?
        AND status NOT IN ('running', 'waiting') ORDER BY updated_at DESC LIMIT ?))`
    const rows = this.db.prepare(`SELECT e.execution_id, e.definition, e.status, e.updated_at,
      e.owner, e.lease_until, w.reason, t.task,
      (SELECT MAX(g.lease_until) FROM execution_graphs g WHERE g.execution_id=e.execution_id AND g.owner IS NOT NULL) AS child_lease_until
      FROM executions e
      LEFT JOIN execution_waits w USING(execution_id)
      LEFT JOIN execution_task t USING(execution_id)
      WHERE e.username = ? ${history} ORDER BY e.created_at`)
      .all(...(terminalHistoryCount === undefined ? [username] : [username, username, terminalHistoryCount])) as any[]
    const now = Date.now()
    return rows.map(row => ({
      executionId: row.execution_id as string, graph: this.codec.decode(row.definition).graphId as string,
      status: row.status as ExecutionRecord['status'], waitingReason: row.reason ?? undefined,
      updatedAt: new Date(row.updated_at).toISOString(),
      personResume: row.task ? (this.decodeDocument(row.task) as import('./types.js').ExecutionObjective).personResume : undefined,
      liveWriter: Boolean(row.owner && (row.lease_until ?? 0) > now || (row.child_lease_until ?? 0) > now),
    }))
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
      if (!lease.invocationId) this.flushDeferredResume(lease.executionId)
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

  /** Called only inside the saver's checkpoint transaction. */
  commitTransition(executionId: string, checkpointId: string, transition: CheckpointTransition): void {
    if (!this.db.inTransaction) throw new Error('Checkpoint transition requires the checkpoint transaction')
    const identity = contentHash(transition)
    const previous = this.stmt('SELECT identity FROM execution_transitions WHERE execution_id = ? AND transition_id = ?')
      .get(executionId, transition.transitionId) as any
    if (previous) {
      if (previous.identity !== identity) throw new ExecutionConflictError('Transition ID reused with different content')
      return
    }
    const state = this.get(executionId)
    if (['completed', 'failed', 'cancelled'].includes(state.status)
      && ((transition.status && transition.status !== state.status) || transition.dispatches?.length)) {
      throw new ExecutionConflictError('A terminal execution cannot be revived')
    }
    const sequence = (transition.processedEventIds ?? []).reduce((last, eventId) =>
      Math.max(last, this.event(executionId, eventId).sequence), state.lastProcessedSequence)
    // Only a contiguous prefix can be acknowledged. Never skip an unconsumed event.
    const processed = new Set(transition.processedEventIds ?? [])
    if (this.events(executionId, state.lastProcessedSequence)
      .some(event => event.sequence <= sequence && !processed.has(event.eventId))) {
      throw new ExecutionConflictError('Transition skipped an unprocessed execution event')
    }
    for (const event of transition.events ?? []) this.insertEvent(executionId, event)
    if (transition.task) {
      if (transition.task.executionId !== executionId || !transition.task.objectiveId) throw new ExecutionConflictError('Task belongs to another execution')
      this.db.prepare(`INSERT INTO execution_task VALUES (?, ?, ?)
        ON CONFLICT(execution_id) DO UPDATE SET checkpoint_id = excluded.checkpoint_id, task = excluded.task`)
        .run(executionId, checkpointId, this.encodeDocument(executionId, transition.task))
    }
    for (const supplied of transition.frames ?? []) {
      const frame = immutableEnvironmentVisualFrame(supplied)
      if (!frame.id) throw new ExecutionConflictError('Evidence frame has no identity')
      const previous = this.frame(executionId, frame.id)
      // Older checkpoints retained delivery diagnostics. Compare the same
      // immutable evidence contract without rewriting their committed bytes.
      if (previous && contentHash(immutableEnvironmentVisualFrame(previous)) !== contentHash(frame)) throw new ExecutionConflictError('Frame identity reused with different evidence')
      if (!previous) this.db.prepare('INSERT INTO execution_frames VALUES (?, ?, ?, ?)')
        .run(executionId, frame.id, contentHash(frame), this.encodeDocument(executionId, frame))
    }
    if (state.cancelledAt === null) {
      const observations = [
        ...(transition.observations ?? []).map(observation => ({ observation, retained: false })),
        ...(transition.retainedObservations ?? []).map(observation => ({ observation, retained: true })),
      ]
      for (const { observation, retained } of observations) {
        const previous = this.db.prepare('SELECT username, identity FROM execution_observations WHERE observation_id=?')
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
        const frames = observation.frameIds.map(id => this.frame(executionId, id))
        if (frames.some(frame => !frame)) throw new ExecutionConflictError('Observation has no retained source image')
        const validated = validateVisualObservation({ summary: observation.summary, frameIds: observation.frameIds,
          uncertainties: observation.uncertainties, ...(observation.changes !== undefined ? { changes: observation.changes } : {}) }, frames as NonNullable<typeof frames[number]>[])
        if (validated.error || contentHash(observation.frames) !== contentHash(frames.map(frame => ({
          id: frame!.id, timestamp: frame!.timestamp,
          ...(typeof frame!.metadata?.actionId === 'string' ? { actionId: frame!.metadata.actionId } : {}),
        })))) throw new ExecutionConflictError(validated.error ?? 'Observation frame references do not match retained evidence')
        const encoded = this.encodeDocument(executionId, observation)
        if (!previous) this.db.prepare('INSERT INTO execution_observations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
          .run(observation.observationId, state.username, observation.environmentId, observation.adapter,
            observation.robotId ?? '', observation.sessionId, observation.interpretedAt, contentHash(observation), encoded)
        this.db.prepare('INSERT INTO execution_observation_refs VALUES (?, ?) ON CONFLICT DO NOTHING')
          .run(executionId, observation.observationId)
      }
      for (const dispatch of transition.dispatches ?? []) this.insertDispatch(executionId, checkpointId, dispatch)
    } else if (transition.dispatches?.length) throw new ExecutionCancelledError(executionId)
    this.stmt(`UPDATE executions SET processed_sequence = ?, status = ?, updated_at = ?,
      deferred_resume_sequence = CASE WHEN deferred_resume_sequence <= ? THEN 0 ELSE deferred_resume_sequence END,
      deferred_resume_event_id = CASE WHEN deferred_resume_sequence <= ? THEN NULL ELSE deferred_resume_event_id END
      WHERE execution_id = ?`)
      .run(sequence, state.cancelledAt !== null ? 'cancelled' : transition.status ?? state.status, Date.now(), sequence, sequence, executionId)
    this.noteWaitStateChange()
    this.settleFinishedDispatches(executionId)
    this.stmt('INSERT INTO execution_transitions VALUES (?, ?, ?)').run(executionId, transition.transitionId, identity)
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

  /** The Coordinator's cancelled/expired, never-started receipt proves this intent was not dispatched. */
  confirmUndispatched(effectId: string, receipt: Pick<import('../queue/types.js').QueuedTask,
    'id' | 'state' | 'durable' | 'startedAt' | 'bodyLease'>): ExecutionEvent {
    return this.db.transaction(() => {
      const effect = this.dispatch(effectId)
      if (!receipt.id || !['cancelled', 'expired'].includes(receipt.state) || receipt.startedAt || receipt.bodyLease
        || receipt.durable?.executionId !== effect.executionId || receipt.durable.effectId !== effectId
        || effect.workItemId && effect.workItemId !== receipt.id) {
        throw new ExecutionConflictError('Coordinator receipt does not prove this intent was never dispatched')
      }
      const recorded = this.findEvent(effect.executionId, `work:${receipt.id}:undispatched`)
      if (recorded) return recorded
      // A correlated not-sent result already confirms non-dispatch, even when
      // it was recorded without the separate cancellation marker.
      const result = this.findEvent(effect.executionId, `work:${receipt.id}:not-sent`)
      const feedback = (result?.payload as { feedback?: {
        type?: string; actionId?: string; data?: { delivery?: { outcome?: string } }
      } } | undefined)?.feedback
      if (result?.kind === 'physical_result' && effect.actionId
        && result.actionId === effect.actionId && result.workItemId === receipt.id
        && feedback?.actionId === effect.actionId && ['cancelled', 'expired'].includes(feedback.type ?? '')
        && feedback.data?.delivery?.outcome === 'not_sent') return result
      const environmentCommand = (effect.payload as { type?: string }).type === 'environment_command'
      const speech = environmentCommand && (effect.payload as { input?: { type?: string } }).input?.type === 'speak'
      const executionStatus = this.get(effect.executionId).status
      if ((!['failed', 'cancelled'].includes(executionStatus) && !environmentCommand)
        || effect.kind !== 'coordinator_work' || !['pending', 'admitted', 'cancelled'].includes(effect.status)) {
        throw new ExecutionConflictError('Execution intent is not eligible for non-dispatch confirmation')
      }
      const reason = this.isDisplayDispatch(effect)
        ? 'Display delivery cancelled before work started'
        : speech
          ? 'Speech delivery cancelled before work started'
          : environmentCommand && !['failed', 'cancelled'].includes(executionStatus)
            ? receipt.state === 'expired'
              ? 'Environment command expired before work started'
              : 'Environment command cancelled before work started'
            : 'Execution ended before work started'
      const event = this.insertEvent(effect.executionId, {
        eventId: `work:${receipt.id}:undispatched`, kind: 'dispatch_cancelled', workItemId: receipt.id,
        payload: { effectId, reason },
      })
      this.db.prepare(`UPDATE execution_outbox SET work_item_id = ?, status = 'cancelled'
        WHERE effect_id = ? AND (work_item_id IS NOT ? OR status != 'cancelled')`)
        .run(receipt.id, effectId, receipt.id)
      this.settleEffectDelivery(effect.executionId)
      return event
    }).immediate()
  }

  pendingDispatches(executionId?: string): DispatchRecord[] {
    return (this.stmt(`SELECT o.effect_id FROM execution_outbox o JOIN executions e USING(execution_id)
      WHERE o.status = 'pending' AND e.cancelled_at IS NULL AND e.status IN ('running', 'waiting', 'idle')
        ${executionId === undefined ? '' : 'AND o.execution_id=?'}`)
      .all(...(executionId === undefined ? [] : [executionId])) as any[])
      .map(row => this.dispatch(row.effect_id))
  }

  assertDispatchable(effectId: string): DispatchRecord {
    const dispatch = this.dispatch(effectId)
    const execution = this.get(dispatch.executionId)
    if (execution.cancelledAt !== null || dispatch.status === 'cancelled') throw new ExecutionCancelledError(dispatch.executionId)
    const independent = dispatch.kind === 'coordinator_work'
      && (dispatch.payload as { executionScope?: string }).executionScope === 'independent'
    if (!(['running', 'waiting', 'idle'].includes(execution.status) || independent && execution.status === 'completed')
      || !['pending', 'admitted'].includes(dispatch.status)) {
      throw new ExecutionConflictError(`Dispatch ${effectId} is not eligible (${dispatch.status})`)
    }
    return dispatch
  }

  acknowledgeAdmission(effectId: string, workItemId: string): DispatchRecord {
    return this.db.transaction(() => {
      const dispatch = this.dispatch(effectId)
      if (dispatch.workItemId && dispatch.workItemId !== workItemId) throw new ExecutionConflictError('Conflicting Coordinator receipt')
      // A cancellation during cross-store relay keeps the receipt but never revives work.
      this.stmt(`UPDATE execution_outbox SET work_item_id = ?, status = CASE
        WHEN status = 'pending' THEN 'admitted' ELSE status END
        WHERE effect_id = ? AND (work_item_id IS NOT ? OR status = 'pending')`).run(workItemId, effectId, workItemId)
      this.settleEffectDelivery(dispatch.executionId)
      return this.dispatch(effectId)
    }).immediate()
  }

  acceptAction(effectId: string): DispatchRecord {
    return this.db.transaction(() => {
      const previous = this.dispatch(effectId)
      const execution = this.get(previous.executionId)
      if (execution.cancelledAt !== null) throw new ExecutionCancelledError(previous.executionId)
      if (previous.kind === 'graph_resume') {
        // A queued wake may outlive the event or execution it referred to.
        // Refresh legacy admission receipts at the accepting owner as well as
        // at checkpoint commit; this never admits a new physical action.
        this.settleFinishedDispatches(previous.executionId)
        const current = this.dispatch(effectId)
        if (current.status === 'completed') return current
        if (execution.owner && (execution.leaseUntil ?? 0) > Date.now()) throw new ExecutionBusyError(execution.leaseUntil!)
        // Also bind failures before claim (for example an incompatible graph).
        // Once a writer claims this attempt it atomically advances the binding.
        if (current.status !== 'accepted') {
          this.db.prepare('UPDATE execution_outbox SET attempt_generation=? WHERE effect_id=?')
            .run(execution.ownerGeneration, effectId)
        }
      }
      if (previous.status === 'accepted') {
        return previous
      }
      this.assertDispatchable(effectId)
      this.db.prepare("UPDATE execution_outbox SET status = 'accepted' WHERE effect_id = ?").run(effectId)
      return this.dispatch(effectId)
    }).immediate()
  }

  private assertClaimedAction(dispatch: DispatchRecord, receipt: ClaimedActionReceipt): void {
    if (dispatch.kind !== 'coordinator_work' || !dispatch.actionId || dispatch.workItemId !== receipt.id
      || receipt.type !== 'environment_command' || receipt.handler !== 'environment.command'
      || receipt.username !== this.get(dispatch.executionId).username
      || receipt.durable?.executionId !== dispatch.executionId || receipt.durable.effectId !== dispatch.effectId
      || receipt.input.id !== dispatch.actionId || !receipt.startedAt || receipt.state === 'queued'
      || !receipt.bodyLease || receipt.bodyLease.executionId !== dispatch.executionId
      || receipt.bodyLease.bodyId !== receipt.input.sessionId
      || !Number.isSafeInteger(receipt.bodyLease.generation) || receipt.bodyLease.generation < 1) {
      throw new ExecutionConflictError('Coordinator receipt does not prove this action was claimed')
    }
  }

  /** A past physical acceptance is evidence, not permission to dispatch new work. */
  recordActionAcceptance(effectId: string, receipt: ClaimedActionReceipt): DispatchRecord {
    return this.db.transaction(() => {
      const dispatch = this.dispatch(effectId)
      this.assertClaimedAction(dispatch, receipt)
      if (['accepted', 'outcome_unknown', 'completed'].includes(dispatch.status)) return dispatch
      if (!['admitted', 'cancelled'].includes(dispatch.status)) {
        throw new ExecutionConflictError('Action has not been admitted')
      }
      this.db.prepare("UPDATE execution_outbox SET status = 'accepted' WHERE effect_id = ?").run(effectId)
      return this.dispatch(effectId)
    }).immediate()
  }

  recordResult(executionId: string, actionId: string, event: NewExecutionEvent, uncertain = false, notExecuted = false,
    receipt?: ClaimedActionReceipt, evidence?: ActionResultEvidence): ExecutionEvent {
    return this.db.transaction(() => {
      const row = this.db.prepare('SELECT effect_id FROM execution_outbox WHERE execution_id = ? AND action_id = ?')
        .get(executionId, actionId) as any
      if (!row || event.actionId !== actionId) throw new ExecutionConflictError('Result does not identify this execution action')
      const dispatch = this.dispatch(row.effect_id)
      if (receipt) {
        this.assertClaimedAction(dispatch, receipt)
        if (event.workItemId !== receipt.id) throw new ExecutionConflictError('Result does not identify its Coordinator receipt')
      }
      const previous = this.db.prepare('SELECT event_id FROM execution_events WHERE execution_id = ? AND event_id = ?')
        .get(executionId, event.eventId)
      if (previous) return this.insertEvent(executionId, event)
      if (evidence?.deliveryOnly) {
        if (!receipt || !uncertain || dispatch.status !== 'completed' || event.kind !== 'delivery_result'
          || evidence.reconcilesEventId) throw new ExecutionConflictError('Not a late transport diagnostic')
        return this.insertEvent(executionId, event)
      }
      if (evidence?.reconcilesEventId) {
        const latest = this.db.prepare(`SELECT * FROM execution_events WHERE execution_id = ? AND action_id = ?
          AND kind = 'physical_result' ORDER BY sequence DESC LIMIT 1`).get(executionId, actionId) as any
        if (!receipt || uncertain || dispatch.status !== 'completed' || event.kind !== 'physical_result'
          || !latest || latest.event_id !== evidence.reconcilesEventId || latest.work_item_id !== receipt.id
          || event.parentEventId !== latest.event_id) {
          throw new ExecutionConflictError('Physical reconciliation does not match the current delivery conclusion')
        }
      }
      const firstDisplayReceipt = receipt && this.isDisplayDispatch(dispatch) && dispatch.status === 'completed'
        && !uncertain && event.kind === 'physical_result'
        && !this.events(executionId).some(previous => previous.actionId === actionId && previous.kind === 'physical_result')
      if (!['accepted', 'outcome_unknown'].includes(dispatch.status)
        && !(receipt && ['admitted', 'cancelled'].includes(dispatch.status))
        && !(notExecuted && ['pending', 'admitted', 'cancelled'].includes(dispatch.status))
        && !evidence?.reconcilesEventId && !firstDisplayReceipt) {
        throw new ExecutionConflictError('Action is not waiting for a result')
      }
      const result = this.insertEvent(executionId, event)
      this.db.prepare('UPDATE execution_outbox SET status = ? WHERE effect_id = ?')
        .run(
          uncertain && !evidence?.executionEnded && !this.isDisplayDispatch(dispatch) && !this.isSpeechDispatch(dispatch)
            ? 'outcome_unknown'
            : 'completed',
          row.effect_id,
        )
      // A physical result is evidence, never semantic completion of an objective.
      return result
    }).immediate()
  }

  /** The result and the request to resume its waiting graph cannot be separated by a crash. */
  deliverActionResult(executionId: string, actionId: string, event: NewExecutionEvent, uncertain = false, notExecuted = false,
    receipt?: ClaimedActionReceipt, evidence?: ActionResultEvidence): ExecutionEvent {
    return this.db.transaction(() => {
      const result = this.recordResult(executionId, actionId, event, uncertain, notExecuted, receipt, evidence)
      const row = this.stmt('SELECT effect_id FROM execution_outbox WHERE execution_id = ? AND action_id = ?')
        .get(executionId, actionId) as { effect_id: string } | undefined
      const dispatch = row ? this.dispatch(row.effect_id) : null
      if (result.kind !== 'delivery_result' && !this.finishedEffectDelivery(executionId)
        && !(dispatch && this.isUnawaitedDisplayDispatch(dispatch))) {
        this.scheduleResume(result)
      }
      this.settleEffectDelivery(executionId)
      return result
    }).immediate()
  }

  deliverEvent(executionId: string, event: NewExecutionEvent): ExecutionEvent {
    return this.db.transaction(() => {
      if (['user_steering', 'autonomy_trigger'].includes(event.kind) && !this.findEvent(executionId, event.eventId)
        && ['completed', 'failed', 'cancelled'].includes(this.get(executionId).status)) {
        throw new ExecutionConflictError('Execution finished before input admission; the input was not delivered')
      }
      const result = this.insertEvent(executionId, event)
      if (event.kind === 'action_accepted' || event.kind === 'observation_received') {
        const dispatch = this.findDispatchForEvent(executionId, result)
        if (!this.finishedEffectDelivery(executionId) && !(dispatch && this.isUnawaitedDisplayDispatch(dispatch))) {
          this.scheduleResume(result)
        }
      } else {
        this.scheduleResume(result)
      }
      return result
    }).immediate()
  }

  /** Delivery/audit receipts do not themselves require another model decision. */
  hasPendingInput(executionId: string): boolean {
    return Boolean(this.db.prepare(`SELECT 1 FROM execution_events e JOIN executions x USING(execution_id)
      WHERE e.execution_id = ? AND e.sequence > x.processed_sequence
      AND e.kind IN ('user_steering','autonomy_trigger') LIMIT 1`).get(executionId))
  }

  deliverExecutionInput(effectId: string): void {
    this.db.transaction(() => {
      const saved = this.dispatch(effectId)
      if (saved.kind !== 'execution_event') throw new Error('Not an execution input handoff')
      if (saved.status === 'completed') return
      const effect = this.assertDispatchable(effectId)
      const input = effect.payload as { executionId: string; kind: string; context: Record<string, unknown> }
      const target = this.find(input.executionId)
      if (!target) throw new ExecutionConflictError(`Target execution ${input.executionId} no longer exists`)
      if (target.username !== this.get(effect.executionId).username) throw new Error('Execution input belongs to a different profile')
      if (['user_steering', 'autonomy_trigger'].includes(input.kind) && !this.entry(input.executionId).graph?.scheduler?.eventInputNodeId) {
        throw new ExecutionConflictError('Selected execution has no input route')
      }
      const event = { eventId: effectId, kind: input.kind, payload: input.context }
      if (input.kind === 'user_cancelled') this.cancel(input.executionId, event)
      else this.deliverEvent(input.executionId, event)
      this.db.prepare("UPDATE execution_outbox SET status='completed' WHERE effect_id=?").run(effectId)
      this.settleEffectDelivery(effect.executionId)
    }).immediate()
  }

  /** Record a terminal target-conflict rejection so a dead execution_event never blocks the sender outbox or pruning. */
  rejectExecutionInput(effectId: string, reason: string): ExecutionEvent {
    return this.db.transaction(() => {
      const effect = this.dispatch(effectId)
      if (effect.kind !== 'execution_event') throw new ExecutionConflictError('Not an execution input handoff')
      const existing = this.findEvent(effect.executionId, `execution-event:${effectId}:rejected`)
      if (existing) {
        this.db.prepare("UPDATE execution_outbox SET status='cancelled' WHERE effect_id=? AND status='pending'").run(effectId)
        this.settleEffectDelivery(effect.executionId)
        return existing
      }
      if (!['pending', 'cancelled'].includes(effect.status)) {
        throw new ExecutionConflictError(`Execution input ${effectId} cannot be rejected (${effect.status})`)
      }
      const input = effect.payload as { executionId?: string; kind?: string }
      const event = this.insertEvent(effect.executionId, {
        eventId: `execution-event:${effectId}:rejected`,
        kind: 'execution_event_rejected',
        payload: {
          effectId,
          targetExecutionId: input?.executionId,
          inputKind: input?.kind,
          reason,
        },
      })
      this.db.prepare("UPDATE execution_outbox SET status='cancelled' WHERE effect_id=? AND status='pending'").run(effectId)
      this.settleEffectDelivery(effect.executionId)
      return event
    }).immediate()
  }

  private isDisplayDispatch(effect: DispatchRecord): boolean {
    const payload = effect.payload as { type?: string; input?: { type?: string } }
    return effect.kind === 'coordinator_work' && payload.type === 'environment_command'
      && payload.input?.type === 'faceExpression'
  }

  private isSpeechDispatch(effect: DispatchRecord): boolean {
    const payload = effect.payload as { type?: string; input?: { type?: string } }
    return effect.kind === 'coordinator_work' && payload.type === 'environment_command'
      && payload.input?.type === 'speak'
  }

  private isUnawaitedDisplayDispatch(effect: DispatchRecord): boolean {
    if (!this.isDisplayDispatch(effect)) return false
    const input = (effect.payload as { input?: { displayBackground?: unknown; displayRelease?: unknown } }).input
    return input?.displayBackground === true || input?.displayRelease === true
  }

  private hasPendingEffectDelivery(executionId: string, allowAdmittedUnawaitedDisplay = false): boolean {
    return this.dispatches(executionId).some(effect => effect.kind !== 'graph_resume'
      && ['pending', 'admitted', 'accepted', 'outcome_unknown'].includes(effect.status)
      && !(effect.kind === 'coordinator_work' && effect.status !== 'pending'
        && ((effect.payload as { executionScope?: string }).executionScope === 'independent'
          || (allowAdmittedUnawaitedDisplay && this.isUnawaitedDisplayDispatch(effect)))))
  }

  private hasActiveGraphResume(executionId: string): boolean {
    return this.dispatches(executionId).some(effect => effect.kind === 'graph_resume'
      && ['pending', 'admitted', 'accepted'].includes(effect.status))
  }

  private findDispatchForEvent(executionId: string, event: { workItemId?: string | null; actionId?: string | null }): DispatchRecord | null {
    const row = event.workItemId
      ? this.stmt('SELECT effect_id FROM execution_outbox WHERE execution_id = ? AND work_item_id = ?').get(executionId, event.workItemId) as { effect_id: string } | undefined
      : event.actionId
        ? this.stmt('SELECT effect_id FROM execution_outbox WHERE execution_id = ? AND action_id = ?').get(executionId, event.actionId) as { effect_id: string } | undefined
        : undefined
    return row ? this.dispatch(row.effect_id) : null
  }

  private finishedEffectDelivery(executionId: string): boolean {
    const record = this.get(executionId)
    if (record.status !== 'waiting' || record.waitingReason !== 'effect_delivery') return false
    const head = this.db.prepare(`SELECT c.checkpoint FROM execution_heads h JOIN checkpoints c
      ON c.thread_id=h.execution_id AND c.checkpoint_ns=h.namespace AND c.checkpoint_id=h.checkpoint_id
      WHERE h.execution_id=? AND h.namespace=''`).get(executionId) as { checkpoint: Uint8Array } | undefined
    if (!head) return false
    const queue = this.decodeDocument(Buffer.from(head.checkpoint).toString('utf8'), ['json', 'channel_values', 'queue'])
    return Array.isArray(queue) && queue.length === 0
  }

  /** Finish delivery of an already-exhausted or input-parked graph without re-running its executable. */
  settleEffectDelivery(executionId: string): boolean {
    return this.db.transaction(() => {
      const record = this.get(executionId)
      if (record.status !== 'waiting' || (record.waitingReason !== 'effect_delivery' && record.waitingReason !== 'user_or_autonomy')) {
        return false
      }
      if (this.hasPendingInput(executionId) || (record.owner && (record.leaseUntil ?? 0) > Date.now())) return false
      if (this.finishedEffectDelivery(executionId)) {
        if (this.hasPendingEffectDelivery(executionId, false)) return false
        this.db.prepare("UPDATE executions SET status='completed', updated_at=? WHERE execution_id=?")
          .run(Date.now(), executionId)
        this.db.prepare('DELETE FROM execution_waits WHERE execution_id=?').run(executionId)
        this.noteWaitStateChange()
        this.settleFinishedDispatches(executionId)
        return true
      }
      if (record.status === 'waiting' && record.waitingReason === 'user_or_autonomy') {
        this.settleFinishedDispatches(executionId)
        if (this.hasPendingEffectDelivery(executionId, true) || this.hasActiveGraphResume(executionId)) return false
        this.db.prepare("UPDATE executions SET status='idle', updated_at=? WHERE execution_id=?")
          .run(Date.now(), executionId)
        this.noteWaitStateChange()
        return true
      }
      return false
    }).immediate()
  }

  private isRunningWithActiveLease(execution: ExecutionRecord, now = Date.now()): boolean {
    return execution.status === 'running' && Boolean(execution.owner) && (execution.leaseUntil ?? 0) > now
  }

  private hasDeferredResume(executionId: string): boolean {
    const row = this.stmt('SELECT deferred_resume_sequence, processed_sequence FROM executions WHERE execution_id=?')
      .get(executionId) as { deferred_resume_sequence: number; processed_sequence: number } | undefined
    return Boolean(row && row.deferred_resume_sequence > row.processed_sequence)
  }

  private clearDeferredResume(executionId: string): void {
    this.stmt('UPDATE executions SET deferred_resume_sequence = 0, deferred_resume_event_id = NULL WHERE execution_id = ?')
      .run(executionId)
  }

  private flushDeferredResume(executionId: string): void {
    const row = this.stmt(`SELECT status, cancelled_at, owner, lease_until, processed_sequence,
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
    this.clearDeferredResume(executionId)
    if (row.cancelled_at !== null || ['completed', 'failed'].includes(row.status)) return
    if (row.deferred_resume_sequence <= row.processed_sequence) return
    if (this.finishedEffectDelivery(executionId)) {
      if (!this.hasPendingInput(executionId)) return
      const inputRow = this.stmt(`SELECT * FROM execution_events
        WHERE execution_id = ? AND sequence > ? AND kind IN ('user_steering', 'autonomy_trigger')
        ORDER BY sequence DESC LIMIT 1`).get(executionId, row.processed_sequence) as any
      if (inputRow) this.scheduleResume(this.readEvent(inputRow))
      return
    }
    const deferredEvent = row.deferred_resume_event_id
      ? this.findEvent(executionId, row.deferred_resume_event_id)
      : null
    if (deferredEvent) {
      this.scheduleResume(deferredEvent)
      return
    }
    const fallbackRow = this.stmt(`SELECT * FROM execution_events
      WHERE execution_id = ? AND sequence = ? LIMIT 1`).get(executionId, row.deferred_resume_sequence) as any
    if (fallbackRow) this.scheduleResume(this.readEvent(fallbackRow))
  }

  private scheduleResume(event: ExecutionEvent): void {
    const execution = this.get(event.executionId)
    if (execution.cancelledAt !== null || ['completed', 'failed'].includes(execution.status)
      || event.sequence <= execution.lastProcessedSequence) return
    // Do not enqueue redundant graph_resume outbox rows while a live writer holds
    // an active lease on a running execution; defer until settle()/release() if
    // unconsumed events remain.
    if (this.isRunningWithActiveLease(execution)) {
      this.stmt(`UPDATE executions
        SET deferred_resume_event_id = CASE WHEN ? >= deferred_resume_sequence THEN ? ELSE deferred_resume_event_id END,
            deferred_resume_sequence = MAX(deferred_resume_sequence, ?)
        WHERE execution_id = ?`).run(event.sequence, event.eventId, event.sequence, event.executionId)
      return
    }
    if (execution.status === 'idle') {
      this.db.prepare("UPDATE executions SET status='running', updated_at=? WHERE execution_id=?")
        .run(Date.now(), event.executionId)
      this.db.prepare('DELETE FROM execution_waits WHERE execution_id=?').run(event.executionId)
      this.noteWaitStateChange()
    }
    if (this.coalescePendingEventResumes(event.executionId, event.sequence)) return
    const effectId = `${event.executionId}:resume:${event.eventId}`
    const previous = this.db.prepare('SELECT payload FROM execution_outbox WHERE effect_id=?').get(effectId) as { payload: string } | undefined
    this.insertDispatch(event.executionId, `event:${event.sequence}`, {
      effectId, kind: 'graph_resume',
      payload: previous ? this.decodeDocument(previous.payload) : { executionId: event.executionId, eventId: event.eventId },
    })
  }

  /** One unstarted wake covers the pending event range; the event log retains every input. */
  private coalescePendingEventResumes(executionId: string, throughSequence = 0): boolean {
    const pending = this.stmt(`SELECT effect_id, checkpoint_id FROM execution_outbox
      WHERE execution_id=? AND kind='graph_resume' AND status IN ('pending','admitted')
        AND checkpoint_id LIKE 'event:%' ORDER BY rowid`)
      .all(executionId) as { effect_id: string; checkpoint_id: string }[]
    if (!pending.length) return false
    // event:N is the wake's processed-sequence boundary, not its immutable
    // admission payload. Extending it never changes an admitted work identity.
    const through = Math.max(throughSequence, ...pending.map(row => Number(row.checkpoint_id.slice(6))))
    this.db.prepare('UPDATE execution_outbox SET checkpoint_id=? WHERE effect_id=?')
      .run(`event:${through}`, pending[0].effect_id)
    // Older runtimes admitted one wake per event. Their unstarted deliveries
    // are covered by the retained wake and settle through normal receipt recovery.
    for (const row of pending.slice(1)) {
      this.db.prepare("UPDATE execution_outbox SET status='completed' WHERE effect_id=?").run(row.effect_id)
    }
    return true
  }

  private settleFinishedDispatches(executionId: string): void {
    const execution = this.get(executionId)
    this.coalescePendingEventResumes(executionId)
    if (execution.status === 'failed') {
      // A terminal graph cannot deliver its remaining local projections. Keep
      // Coordinator intents: a pending receipt may conceal enqueue-before-ack,
      // and accepted/unknown effects still need their external outcome.
      this.db.prepare(`UPDATE execution_outbox SET status = 'cancelled' WHERE execution_id = ?
        AND status = 'pending' AND kind IN ('buffer_entry', 'conversation_feed', 'conversation_image', 'environment_text_stream', 'robot_status', 'local_tts', 'execution_event')`)
        .run(executionId)
    }
    const rows = this.stmt(`SELECT effect_id FROM execution_outbox WHERE execution_id = ?
      AND kind = 'graph_resume' AND status IN ('pending', 'admitted', 'accepted')`).all(executionId) as { effect_id: string }[]
    for (const row of rows) {
      const effect = this.dispatch(row.effect_id)
      const payload = effect.payload as { eventId?: string }
      const throughSequence = effect.checkpointId.startsWith('event:')
        ? Number(effect.checkpointId.slice(6))
        : payload.eventId ? this.event(executionId, payload.eventId).sequence : undefined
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
        this.db.prepare("UPDATE execution_outbox SET status = 'completed' WHERE effect_id = ?").run(effect.effectId)
      }
    }
  }

  /** Called inside a checkpoint commit transaction once checkpoint_version advances. */
  settleObsoleteRecoveryDispatches(executionId: string): void {
    if (!this.db.inTransaction) throw new Error('Obsolete recovery settlement requires the owning transaction')
    this.settleFinishedDispatches(executionId)
  }

  requestRecovery(executionId: string, interruptedWorkId?: string): void {
    this.db.transaction(() => {
      const record = this.get(executionId)
      if ((record.status !== 'running' && record.waitingReason !== 'interrupted') || record.cancelledAt !== null) return
      if (this.hasLiveWriter(executionId)) return
      this.settleFinishedDispatches(executionId)
      if (this.hasActiveGraphResume(executionId)) return
      this.insertDispatch(executionId, `recovery:${record.checkpointVersion}`, {
        effectId: `${executionId}:recovery:${record.checkpointVersion}${interruptedWorkId ? `:${interruptedWorkId}` : ''}`, kind: 'graph_resume',
        payload: { executionId },
      })
    }).immediate()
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
    return this.db.transaction(() => {
      const effect = this.dispatch(effectId)
      if (effect.workItemId !== workItemId) throw new ExecutionConflictError('Result has a different Coordinator receipt')
      if (effect.actionId && !this.isDisplayDispatch(effect)) throw new ExecutionConflictError('Physical actions require a correlated physical result')
      if (effect.kind === 'graph_resume') {
        const alreadyRecorded = this.findEvent(effect.executionId, `work:${workItemId}:terminal`)
        const result = this.insertEvent(effect.executionId, {
          eventId: `work:${workItemId}:terminal`, kind: 'resume_result', workItemId,
          payload: { effectId, result: payload },
        })
        const receipt = payload as { state: string; error?: unknown }
        const record = this.get(effect.executionId)
        const wake = effect.payload as { eventId?: string }
        const throughSequence = effect.checkpointId.startsWith('event:')
          ? Number(effect.checkpointId.slice(6))
          : wake.eventId ? this.event(effect.executionId, wake.eventId).sequence : undefined
        const unfinished = !['completed', 'cancelled'].includes(effect.status)
          && (effect.status === 'accepted' || (throughSequence !== undefined
            ? throughSequence > record.lastProcessedSequence
            : effect.checkpointId === `recovery:${record.checkpointVersion}`))
        this.db.prepare(`UPDATE execution_outbox SET
          status = CASE WHEN status = 'cancelled' THEN status ELSE 'completed' END,
          work_result_identity = ? WHERE effect_id = ?
          AND (status NOT IN ('cancelled', 'completed') OR work_result_identity IS NOT ?)`)
          .run(contentHash(payload), effectId, contentHash(payload))
        // A terminal wake receipt must settle its saved position, not just the
        // delivery row. A late receipt cannot overwrite a newer/live writer.
        if (!alreadyRecorded && unfinished && !['completed', 'failed', 'cancelled'].includes(record.status)
          && (!record.owner || (record.leaseUntil ?? 0) <= Date.now())) {
          if (effect.attemptGeneration === record.ownerGeneration && (receipt.state === 'failed' || receipt.state === 'expired')) {
            this.db.prepare("UPDATE executions SET status='failed', updated_at=? WHERE execution_id=?")
              .run(Date.now(), effect.executionId)
            this.db.prepare('DELETE FROM execution_waits WHERE execution_id=?').run(effect.executionId)
            this.noteWaitStateChange()
            this.settleFinishedDispatches(effect.executionId)
          } else if ((effect.attemptGeneration === record.ownerGeneration && receipt.state === 'cancelled')
            || (effect.attemptGeneration === undefined && ['failed', 'expired', 'cancelled'].includes(receipt.state))) {
            // Worker interruption is not a user cancellation of the objective.
            // An old receipt without writer identity cannot settle current state;
            // re-enter its checkpoint once through the version-checked runtime.
            if (record.status !== 'waiting' || record.waitingReason !== 'interrupted') {
              this.db.prepare("UPDATE executions SET status='waiting', updated_at=? WHERE execution_id=?")
                .run(Date.now(), effect.executionId)
              this.db.prepare('INSERT INTO execution_waits VALUES (?, ?) ON CONFLICT(execution_id) DO UPDATE SET reason=excluded.reason')
                .run(effect.executionId, 'interrupted')
              this.noteWaitStateChange()
            }
            this.requestRecovery(effect.executionId, workItemId)
          }
        }
        return result
      }
      // The first committed receipt owns its derived graph-return snapshot.
      // Replays validate the original Coordinator facts, not a recomputation of
      // that snapshot using today's projection code or later checkpoints.
      const committed = this.findEvent(effect.executionId, `work:${workItemId}:terminal`)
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
      const result = this.insertEvent(effect.executionId, {
        eventId: `work:${workItemId}:terminal`, kind: 'work_result', workItemId,
        payload: {
          effectId,
          ...(dispatchHandler ? { handler: dispatchHandler } : {}),
          result: savedResult ?? { ...payload, ...(graphResults?.length ? { graphResults } : {}) },
        },
      })
      this.db.prepare(`UPDATE execution_outbox SET
        status = CASE WHEN status = 'cancelled' THEN status ELSE 'completed' END,
        work_result_identity = ? WHERE effect_id = ?
        AND (status NOT IN ('cancelled', 'completed') OR work_result_identity IS NOT ?)`)
        .run(contentHash(payload), effectId, contentHash(payload))
      if (!this.finishedEffectDelivery(effect.executionId) && !this.isUnawaitedDisplayDispatch(effect)) {
        this.scheduleResume(result)
      }
      this.settleEffectDelivery(effect.executionId)
      return result
    }).immediate()
  }

  completeProjection(effectId: string): void {
    this.db.transaction(() => {
      const effect = this.dispatch(effectId)
      if (!['robot_status', 'local_tts', 'buffer_entry', 'conversation_feed', 'conversation_image', 'environment_text_stream'].includes(effect.kind)) throw new ExecutionConflictError('Not a local output delivery')
      this.db.prepare("UPDATE execution_outbox SET status = 'completed' WHERE effect_id = ? AND status != 'cancelled'").run(effectId)
      this.settleEffectDelivery(effect.executionId)
    }).immediate()
  }

  cancel(executionId: string, event: NewExecutionEvent): ExecutionEvent {
    return this.db.transaction(() => {
      const result = this.insertEvent(executionId, event)
      if (['completed', 'failed'].includes(this.get(executionId).status)) return result
      this.db.prepare(`UPDATE executions SET cancelled_at = COALESCE(cancelled_at, ?), status = 'cancelled', updated_at = ?
        WHERE execution_id = ?`).run(Date.now(), Date.now(), executionId)
      this.db.prepare('DELETE FROM execution_waits WHERE execution_id=?').run(executionId)
      this.clearDeferredResume(executionId)
      this.noteWaitStateChange()
      this.db.prepare(`UPDATE execution_outbox SET status = 'cancelled'
        WHERE execution_id = ? AND status IN ('pending', 'admitted')`).run(executionId)
      return result
    }).immediate()
  }


  /** Content-addressed values retain complete evidence without copying it into every checkpoint/write. */
  stageDocument(value: unknown): { encoded: string; blobs: Map<string, string> } {
    const blobs = new Map<string, string>()
    let frozenCapture: Array<[string, unknown]> | null = null
    // Repeated Bridge fields and node inputs can reference the same evidence.
    // Share its encoding within this document without caching mutable values
    // across checkpoints or changing the independent values returned on read.
    const strings = new Map<string, string>()
    const objects = new WeakMap<object, { val: any; len: number }>()
    const reference = (item: unknown): string => {
      if (this.codec.digest) {
        const hash = this.codec.digest(item)
        if (!blobs.has(hash)) blobs.set(hash, this.codec.encode(item))
        frozenCapture?.push([hash, item])
        return `${BLOB_REF_PREFIX}${hash}`
      }
      const encoded = this.codec.encode(item)
      const hash = createHash('sha256').update(encoded).digest('hex')
      if (!blobs.has(hash)) blobs.set(hash, encoded)
      frozenCapture?.push([hash, item])
      return `${BLOB_REF_PREFIX}${hash}`
    }
    const packNode = (item: any): { val: any; len: number } => {
      if (item === null) return { val: null, len: 4 }
      const kind = typeof item
      if (kind === 'string') {
        if (item.length > 4096) {
          let ref = strings.get(item)
          if (!ref) {
            ref = reference(item)
            strings.set(item, ref)
          }
          return { val: ref, len: BLOB_REF_JSON_LEN }
        }
        const literal = item.startsWith('\u0000mh-') ? `${LITERAL_PREFIX}${item}` : item
        return { val: literal, len: jsonStringLength(literal) }
      }
      if (kind === 'number') return { val: item, len: Number.isFinite(item) ? String(item).length : 4 }
      if (kind === 'boolean') return { val: item, len: item ? 4 : 5 }
      if (kind === 'undefined' || kind === 'function' || kind === 'symbol') return { val: item, len: 4 }
      if (kind === 'bigint') throw new TypeError('Do not know how to serialize a BigInt')
      if (kind === 'object') {
        const cached = objects.get(item)
        if (cached) return cached
        const isTopFrozen = Object.isFrozen(item) && frozenCapture === null
        if (isTopFrozen) {
          const cachedFrozen = this.frozenObjects.get(item)
          if (cachedFrozen) {
            for (const [hash, rawItem] of cachedFrozen.rawBlobs) {
              if (!blobs.has(hash)) blobs.set(hash, this.codec.encode(rawItem))
            }
            objects.set(item, cachedFrozen.out)
            return cachedFrozen.out
          }
          frozenCapture = []
        }
        let packed: any
        let totalLen: number
        if (Array.isArray(item)) {
          const length = item.length
          packed = new Array(length)
          const childLens = new Array<number>(length)
          totalLen = length > 0 ? 2 + (length - 1) : 2
          for (let i = 0; i < length; i++) {
            const child = packNode(item[i])
            packed[i] = child.val
            childLens[i] = child.len
            totalLen += child.len
          }
          if (totalLen > 4096 && length > 1) {
            // Content-address individual large elements first so append-only
            // collections (like nodeEntries) share prior entries in O(N) space.
            let nextTotalLen = 2 + (length - 1)
            for (let i = 0; i < length; i++) {
              const entry = packed[i]
              if (childLens[i] > ARRAY_ELEMENT_BLOB_THRESHOLD
                && !(typeof entry === 'string' && entry.startsWith(BLOB_REF_PREFIX))) {
                packed[i] = reference(entry)
                childLens[i] = BLOB_REF_JSON_LEN
              }
              nextTotalLen += childLens[i]
            }
            totalLen = nextTotalLen
            if (totalLen > 4096 && length > ARRAY_CHUNK_SIZE) {
              // Chunk growing arrays into fixed-size content-addressed blocks so
              // completed prefix blocks are stored once and never rewritten.
              const chunks: unknown[] = []
              let chunksTotalLen = 2
              for (let start = 0; start < length; start += ARRAY_CHUNK_SIZE) {
                const end = Math.min(start + ARRAY_CHUNK_SIZE, length)
                const slice = packed.slice(start, end)
                let sliceLen = slice.length > 0 ? 2 + (slice.length - 1) : 2
                for (let j = start; j < end; j++) sliceLen += childLens[j]
                const isFullChunk = slice.length === ARRAY_CHUNK_SIZE
                if (isFullChunk || sliceLen > 4096) {
                  chunks.push(reference(slice))
                  chunksTotalLen += BLOB_REF_JSON_LEN
                } else {
                  chunks.push(slice)
                  chunksTotalLen += sliceLen
                }
              }
              if (chunks.length > 1) chunksTotalLen += chunks.length - 1
              const chunksVal = chunksTotalLen > 4096 ? reference(chunks) : chunks
              const chunksEncodedLen = chunksTotalLen > 4096 ? BLOB_REF_JSON_LEN : chunksTotalLen
              const descriptor = {
                [CHUNK_ARRAY_MARKER]: 1,
                len: length,
                size: ARRAY_CHUNK_SIZE,
                chunks: chunksVal,
              }
              const out = { val: descriptor, len: 64 + chunksEncodedLen }
              if (isTopFrozen && frozenCapture) {
                this.frozenObjects.set(item, { out, rawBlobs: frozenCapture })
                frozenCapture = null
              }
              objects.set(item, out)
              return out
            }
          }
        } else {
          packed = {}
          const keys = Object.keys(item)
          let propCount = 0
          totalLen = 2
          for (let i = 0; i < keys.length; i++) {
            const key = keys[i]
            const entry = item[key]
            if (entry === undefined || typeof entry === 'function' || typeof entry === 'symbol') continue
            const child = packNode(entry)
            const encodedKey = key.startsWith('\u0000mh-') ? `${LITERAL_PREFIX}${key}` : key
            if (encodedKey === '__proto__') {
              Object.defineProperty(packed, encodedKey, { value: child.val, enumerable: true, configurable: true, writable: true })
            } else {
              packed[encodedKey] = child.val
            }
            totalLen += jsonStringLength(encodedKey) + 1 + child.len
            propCount++
          }
          if (propCount > 1) totalLen += propCount - 1
        }
        // Child references are formed first, so unchanged node outputs/context
        // are shared even when the surrounding scheduler state advances.
        const out = totalLen > 4096
          ? { val: reference(packed), len: BLOB_REF_JSON_LEN }
          : { val: packed, len: totalLen }
        if (isTopFrozen && frozenCapture) {
          this.frozenObjects.set(item, { out, rawBlobs: frozenCapture })
          frozenCapture = null
        }
        objects.set(item, out)
        return out
      }
      return { val: item, len: 4 }
    }
    const encoded = this.codec.encode(packNode(value).val)
    return { encoded, blobs }
  }

  commitDocument(executionId: string, document: { blobs: Map<string, string> }): void {
    if (!this.db.inTransaction) throw new Error('Evidence writes require the owning transaction')
    if (document.blobs.size === 0) return
    const hasBlob = this.stmt('SELECT 1 FROM execution_blobs WHERE hash = ?')
    const insertBlob = this.stmt('INSERT INTO execution_blobs VALUES (?, ?)')
    const insertRef = this.stmt('INSERT OR IGNORE INTO execution_blob_refs VALUES (?, ?)')
    for (const [hash, value] of document.blobs) {
      if (!hasBlob.get(hash)) insertBlob.run(hash, value)
      insertRef.run(executionId, hash)
    }
  }

  encodeDocument(executionId: string, value: unknown): string {
    const document = this.stageDocument(value)
    this.db.transaction(() => this.commitDocument(executionId, document)).immediate()
    return document.encoded
  }

  decodeDocument(value: string, path: readonly (string | number)[] = [], stagedBlobs?: ReadonlyMap<string, string>): any {
    const scope = this.readScope
    const documents = new Map<string, any>()
    let selectBlob: Database.Statement | undefined
    const dereference = (item: any): any => {
      if (typeof item !== 'string' || !item.startsWith(BLOB_REF_PREFIX)) return item
      const hash = item.slice(BLOB_REF_PREFIX.length)
      if (documents.has(hash)) return documents.get(hash)
      if (stagedBlobs?.has(hash)) {
        const decoded = this.codec.decode(stagedBlobs.get(hash)!)
        documents.set(hash, decoded)
        return decoded
      }
      if (scope?.blobs.has(hash)) {
        const cached = scope.blobs.get(hash)
        documents.set(hash, cached)
        return cached
      }
      selectBlob ??= this.stmt('SELECT value FROM execution_blobs WHERE hash = ?')
      const row = selectBlob.get(hash) as any
      if (!row) throw new Error('Execution evidence blob is missing')
      const decoded = this.codec.decode(row.value)
      documents.set(hash, decoded)
      scope?.blobs.set(hash, decoded)
      return decoded
    }
    const unpack = (item: any): any => {
      if (typeof item === 'string') {
        if (item.startsWith(LITERAL_PREFIX)) return item.slice(LITERAL_PREFIX.length)
        if (item.startsWith(BLOB_REF_PREFIX)) {
          const packed = dereference(item)
          return packed && typeof packed === 'object' ? unpack(packed) : packed
        }
        return item
      }
      if (Array.isArray(item)) {
        const len = item.length
        const out = new Array(len)
        for (let i = 0; i < len; i++) out[i] = unpack(item[i])
        return out
      }
      if (item && typeof item === 'object') {
        if (isChunkedArray(item)) {
          const chunkList = dereference(item.chunks) as unknown[]
          const out = new Array(item.len)
          let pos = 0
          for (let c = 0; c < chunkList.length; c++) {
            const chunk = dereference(chunkList[c]) as unknown[]
            for (let j = 0; j < chunk.length; j++) {
              out[pos++] = unpack(chunk[j])
            }
          }
          return out
        }
        const keys = Object.keys(item)
        const out: Record<string, any> = {}
        for (let i = 0; i < keys.length; i++) {
          const rawKey = keys[i]
          const key = rawKey.startsWith(LITERAL_PREFIX) ? rawKey.slice(LITERAL_PREFIX.length) : rawKey
          const val = unpack(item[rawKey])
          if (key === '__proto__') {
            Object.defineProperty(out, key, { value: val, enumerable: true, configurable: true, writable: true })
          } else {
            out[key] = val
          }
        }
        return out
      }
      return item
    }
    // Status projections read only their owned checkpoint fields. Resolve the
    // path before expanding descendants; unrelated model context stays saved.
    let selected: any
    if (scope) {
      if (scope.envelopes.has(value)) {
        selected = scope.envelopes.get(value)
      } else {
        selected = this.codec.decode(value)
        scope.envelopes.set(value, selected)
      }
    } else {
      selected = this.codec.decode(value)
    }
    for (const key of path) {
      selected = dereference(selected)
      if (isChunkedArray(selected)) {
        if (key === 'length') {
          selected = selected.len
          continue
        }
        const idx = typeof key === 'number'
          ? key
          : (typeof key === 'string' && /^\d+$/.test(key) ? Number(key) : -1)
        if (Number.isInteger(idx) && idx >= 0 && idx < selected.len) {
          const chunkList = dereference(selected.chunks) as unknown[]
          const chunkIdx = Math.floor(idx / selected.size)
          const offset = idx % selected.size
          const chunk = dereference(chunkList?.[chunkIdx]) as unknown[] | undefined
          selected = chunk?.[offset]
          continue
        }
        selected = undefined
        continue
      }
      const lookupKey = typeof key === 'string' && key.startsWith('\u0000mh-') ? `${LITERAL_PREFIX}${key}` : key
      selected = selected?.[lookupKey]
    }
    return unpack(selected)
  }
}
