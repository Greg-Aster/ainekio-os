import type Database from 'better-sqlite3'
import fs from 'node:fs'
import path from 'node:path'
import type { ExecutionDefinition } from './types.js'
import type { StoreDocumentCodec } from './store-codec.js'

// Bump when the owned schema or migrations change. Publish only after migration commits.
export const EXECUTION_SCHEMA_VERSION = 4

export function prepareExecutionStoreDirectory(filename: string): void {
  if (filename !== ':memory:') fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 })
}

export interface InitializeExecutionStoreDatabaseParams {
  db: Database.Database
  filename: string
  codec: StoreDocumentCodec
  decodeDocument: (value: string, path?: readonly (string | number)[]) => any
  indexExecutionNodes: (
    executionId: string,
    username: string,
    definition: ExecutionDefinition,
    createdAt: number,
  ) => void
}

export function initializeExecutionStoreDatabase(
  params: InitializeExecutionStoreDatabaseParams,
): { hasCheckpointSchema: boolean } {
  const { db, filename, codec, decodeDocument, indexExecutionNodes } = params
  if (filename !== ':memory:' && (fs.statSync(filename).mode & 0o777) !== 0o600) {
    fs.chmodSync(filename, 0o600)
  }
  if (db.pragma('journal_mode', { simple: true }) !== 'wal') {
    db.pragma('journal_mode = WAL')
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
  db.pragma('synchronous = NORMAL')
  db.pragma('foreign_keys = ON')
  db.pragma('busy_timeout = 5000')
  const schemaVersion = db.pragma('user_version', { simple: true }) as number
  if (schemaVersion > EXECUTION_SCHEMA_VERSION) {
    throw new Error(`Unsupported execution store schema version ${schemaVersion} (max supported: ${EXECUTION_SCHEMA_VERSION})`)
  }
  if (schemaVersion === EXECUTION_SCHEMA_VERSION) {
    return { hasCheckpointSchema: true }
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS executions (
      execution_id TEXT PRIMARY KEY, username TEXT NOT NULL, definition TEXT NOT NULL,
      status TEXT NOT NULL, checkpoint_version INTEGER NOT NULL DEFAULT 0,
      last_sequence INTEGER NOT NULL DEFAULT 0, processed_sequence INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, cancelled_at INTEGER,
      owner TEXT, owner_generation INTEGER NOT NULL DEFAULT 0, lease_until INTEGER, origin_runtime_id TEXT,
      deferred_resume_sequence INTEGER NOT NULL DEFAULT 0, deferred_resume_event_id TEXT,
      cursor_phase TEXT, execution_kind TEXT, steerable INTEGER
    );
    CREATE TABLE IF NOT EXISTS execution_step_state (
      execution_id TEXT PRIMARY KEY REFERENCES executions(execution_id) ON DELETE CASCADE,
      step_id TEXT NOT NULL,
      state_version INTEGER NOT NULL,
      cursor_phase TEXT NOT NULL,
      state_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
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
  db.transaction(() => {
    const graphColumns = db.pragma('table_info(execution_graphs)') as { name: string }[]
    for (const [name, type] of [['graph', 'TEXT'], ['owner', 'TEXT'], ['owner_generation', 'INTEGER NOT NULL DEFAULT 0'], ['lease_until', 'INTEGER']]) {
      if (!graphColumns.some(column => column.name === name)) db.exec(`ALTER TABLE execution_graphs ADD COLUMN ${name} ${type}`)
    }
    if (!(db.pragma('table_info(executions)') as { name: string }[]).some(column => column.name === 'priority')) {
      db.exec('ALTER TABLE executions ADD COLUMN priority TEXT')
      // Existing question-only continuations retain their checkpoint and goal,
      // but have no processing left until a new input is actually admitted.
      db.prepare(`UPDATE executions SET status='idle' WHERE status='waiting'
        AND execution_id IN (SELECT execution_id FROM execution_waits WHERE reason='user_or_autonomy')
        AND (owner IS NULL OR lease_until<=?)
        AND NOT EXISTS (SELECT 1 FROM execution_outbox o WHERE o.execution_id=executions.execution_id
          AND o.status IN ('pending','admitted','accepted','outcome_unknown'))
        AND NOT EXISTS (SELECT 1 FROM execution_events v WHERE v.execution_id=executions.execution_id
          AND v.sequence>executions.processed_sequence AND v.kind IN ('user_steering','autonomy_trigger'))`)
        .run(Date.now())
    }
    if (!(db.pragma('table_info(executions)') as { name: string }[]).some(column => column.name === 'origin_runtime_id')) {
      db.exec('ALTER TABLE executions ADD COLUMN origin_runtime_id TEXT')
    }
    if (!(db.pragma('table_info(executions)') as { name: string }[]).some(column => column.name === 'deferred_resume_sequence')) {
      db.exec('ALTER TABLE executions ADD COLUMN deferred_resume_sequence INTEGER NOT NULL DEFAULT 0')
    }
    if (!(db.pragma('table_info(executions)') as { name: string }[]).some(column => column.name === 'deferred_resume_event_id')) {
      db.exec('ALTER TABLE executions ADD COLUMN deferred_resume_event_id TEXT')
    }
    const executionColumns = db.pragma('table_info(executions)') as { name: string }[]
    for (const [name, type] of [['cursor_phase', 'TEXT'], ['execution_kind', 'TEXT'], ['steerable', 'INTEGER']]) {
      if (!executionColumns.some(column => column.name === name)) {
        db.exec(`ALTER TABLE executions ADD COLUMN ${name} ${type}`)
      }
    }
    db.exec('CREATE INDEX IF NOT EXISTS execution_kind_status ON executions(username, execution_kind, status)')
    if (!(db.pragma('table_info(execution_outbox)') as { name: string }[]).some(column => column.name === 'attempt_generation')) {
      db.exec('ALTER TABLE execution_outbox ADD COLUMN attempt_generation INTEGER')
    }
    if (!(db.pragma('table_info(execution_outbox)') as { name: string }[]).some(column => column.name === 'work_result_identity')) {
      db.exec('ALTER TABLE execution_outbox ADD COLUMN work_result_identity TEXT')
    }
    const outboxColumns = db.pragma('table_info(execution_outbox)') as { name: string }[]
    const originColumns = ['producer', 'requested_by', 'triggered_by']
    if (originColumns.some(name => !outboxColumns.some(column => column.name === name))) {
      for (const name of originColumns) {
        if (!outboxColumns.some(column => column.name === name)) db.exec(`ALTER TABLE execution_outbox ADD COLUMN ${name} TEXT`)
      }
      const update = db.prepare('UPDATE execution_outbox SET producer=?, requested_by=?, triggered_by=? WHERE effect_id=?')
      for (const row of db.prepare('SELECT effect_id, payload FROM execution_outbox').all() as { effect_id: string; payload: string }[]) {
        const origins = [['metadata', 'producer'], ['metadata', 'requestedBy'], ['input', 'triggeredBy']]
          .map(field => decodeDocument(row.payload, field)).map(value => typeof value === 'string' ? value : null)
        update.run(...origins, row.effect_id)
      }
    }
    db.exec(`CREATE INDEX IF NOT EXISTS execution_dispatch_producer ON execution_outbox(producer, execution_id);
      CREATE INDEX IF NOT EXISTS execution_dispatch_requestor ON execution_outbox(requested_by, execution_id);
      CREATE INDEX IF NOT EXISTS execution_dispatch_trigger ON execution_outbox(triggered_by, execution_id);
      CREATE INDEX IF NOT EXISTS execution_dispatch_kind ON execution_outbox(kind, execution_id);`)
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='execution_nodes'").get()) {
      db.exec(`CREATE TABLE execution_nodes (
        execution_id TEXT NOT NULL REFERENCES executions(execution_id) ON DELETE CASCADE,
        username TEXT NOT NULL, node_type TEXT NOT NULL, created_at INTEGER NOT NULL,
        PRIMARY KEY(execution_id, node_type)
      );
      CREATE INDEX execution_node_history ON execution_nodes(username, node_type, created_at);`)
      // Derive membership once from canonical definitions, including retained
      // executions. Routine reads never decode unrelated graph definitions.
      for (const row of db.prepare('SELECT execution_id, username, definition, created_at FROM executions ORDER BY rowid').all() as any[]) {
        indexExecutionNodes(row.execution_id, row.username, codec.decode(row.definition), row.created_at)
      }
    }
    db.exec('DROP INDEX IF EXISTS execution_work_receipt_pending')
    if (schemaVersion < EXECUTION_SCHEMA_VERSION) db.pragma(`user_version = ${EXECUTION_SCHEMA_VERSION}`)
  }).immediate()
  return { hasCheckpointSchema: true }
}
