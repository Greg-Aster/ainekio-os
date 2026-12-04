/**
 * Atomic persistence for the single coordinator ledger.
 */

import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { systemPaths } from '../path-builder.js';
import { audit } from '../audit.js';
import { profileDataCodec } from '../storage-client.js';
import { getProfileStorageConfig } from '../users.js';
import { isProfileLockedError } from '../profile-sync.js';
import type { PersistedQueueState, QueueState, QueuedTask } from './types.js';
import { WorkCommitUncertainError } from './types.js';

const STATE_DIR = path.join(systemPaths.logs, 'run', 'queue');
const WORK_FILE = path.join(STATE_DIR, 'work-items.sqlite');
const STATE_VERSION = 2;
const TERMINAL_STATES = new Set(['completed', 'failed', 'cancelled', 'expired']);
const SENSITIVE_TASK_FIELDS = ['input', 'result', 'output', 'metadata', 'error', 'admissionIdentity'] as const;

const profileCodecs = new Map<string, ReturnType<typeof profileDataCodec>>();

function codecForProfile(username: string): ReturnType<typeof profileDataCodec> {
  let codec = profileCodecs.get(username);
  if (!codec) {
    codec = profileDataCodec(username);
    profileCodecs.set(username, codec);
  }
  return codec;
}

function isProfileAesEncrypted(username: string | undefined): boolean {
  if (!username || username === 'system') return false;
  return getProfileStorageConfig(username)?.encryption?.type === 'aes256';
}

function stripSensitiveFields(task: Record<string, any>): Record<string, any> {
  const envelope: Record<string, any> = {};
  for (const [key, value] of Object.entries(task)) {
    if (key === '__encryptedPayload') continue;
    if ((SENSITIVE_TASK_FIELDS as readonly string[]).includes(key)) continue;
    envelope[key] = value;
  }
  return envelope;
}

function encodePersistedTask(task: QueuedTask): string {
  if (typeof task.__encryptedPayload === 'string') {
    const envelope = stripSensitiveFields(task);
    return JSON.stringify({ ...envelope, __encryptedPayload: task.__encryptedPayload });
  }
  if (!isProfileAesEncrypted(task.username)) {
    return JSON.stringify(task);
  }
  const envelope = stripSensitiveFields(task);
  const sensitive: Record<string, unknown> = {};
  const terminal = TERMINAL_STATES.has(task.state);
  for (const field of SENSITIVE_TASK_FIELDS) {
    if (field === 'output' && terminal) continue;
    const value = task[field];
    if (value !== undefined) sensitive[field] = value;
  }
  const encryptedPayload = codecForProfile(task.username).encode(sensitive);
  return JSON.stringify({ ...envelope, __encryptedPayload: encryptedPayload });
}

/** Attempt lazy decryption of a locked AES-256 task payload; returns null while the profile stays locked. */
export function decryptLockedTask(task: QueuedTask): QueuedTask | null {
  if (typeof task.__encryptedPayload !== 'string') return task;
  if (!task.username) throw new Error(`Encrypted queue task ${task.id} is missing profile username`);
  let decrypted: Record<string, unknown>;
  try {
    decrypted = codecForProfile(task.username).decode(task.__encryptedPayload) as Record<string, unknown>;
  } catch (error) {
    if (isProfileLockedError(error)) return null;
    throw error;
  }
  const { __encryptedPayload: _raw, ...rest } = task;
  const restored: Record<string, unknown> = {
    ...rest,
    ...decrypted,
    input: (decrypted.input as Record<string, any>) ?? {},
  };
  if (rest.error !== undefined && decrypted.error === undefined) {
    restored.error = rest.error;
  }
  return restored as unknown as QueuedTask;
}

function decodePersistedTask(raw: Record<string, any>): QueuedTask {
  if (typeof raw.__encryptedPayload !== 'string') return raw as QueuedTask;
  const decrypted = decryptLockedTask(raw as QueuedTask);
  if (decrypted) return decrypted;
  const envelope = stripSensitiveFields(raw);
  return {
    ...envelope,
    input: {},
    __encryptedPayload: raw.__encryptedPayload,
  } as QueuedTask;
}

function ensureStateDir(): void {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(STATE_DIR);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Coordinator state directory is invalid: ${STATE_DIR}`);
  }
  if ((stat.mode & 0o777) !== 0o700) {
    fs.chmodSync(STATE_DIR, 0o700);
  }
}

function enforceLedgerFilePermissions(): void {
  for (const file of [WORK_FILE, `${WORK_FILE}-wal`, `${WORK_FILE}-shm`]) {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isSymbolicLink() && (stat.mode & 0o777) !== 0o600) {
        fs.chmodSync(file, 0o600);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

export function getQueueStateDir(): string {
  ensureStateDir();
  return STATE_DIR;
}

export function createPersistedState(state: QueueState): PersistedQueueState {
  return {
    ...state,
    savedAt: new Date().toISOString(),
    version: STATE_VERSION,
  };
}

let ledger: Database.Database | undefined;

export function closeQueueDatabase(): void {
  if (!ledger) return;
  try {
    ledger.close();
  } finally {
    ledger = undefined;
  }
}

function database(): Database.Database {
  if (ledger) return ledger;
  ensureStateDir();
  const db = new Database(WORK_FILE);
  try {
    fs.chmodSync(WORK_FILE, 0o600);
    db.pragma('journal_mode = WAL');
    enforceLedgerFilePermissions();
    // WAL retains committed work across application crashes without a disk
    // sync per lifecycle transition. Power loss may roll back recent commits.
    db.pragma('synchronous = NORMAL');
    db.pragma('busy_timeout = 5000');
    db.exec(`CREATE TABLE IF NOT EXISTS work_items (
        id TEXT PRIMARY KEY,
        document TEXT NOT NULL,
        handler TEXT,
        state TEXT,
        created_at TEXT
      );
      CREATE TABLE IF NOT EXISTS work_state (id INTEGER PRIMARY KEY CHECK(id=1), document TEXT NOT NULL);`);
    db.transaction(() => {
      const columns = db.pragma('table_info(work_items)') as Array<{ name: string }>;
      const columnNames = new Set(columns.map(column => column.name));
      let addedColumn = false;
      for (const column of ['handler', 'state', 'created_at'] as const) {
        if (!columnNames.has(column)) {
          db.exec(`ALTER TABLE work_items ADD COLUMN ${column} TEXT`);
          addedColumn = true;
        }
      }
      if (addedColumn) {
        db.exec(`UPDATE work_items SET
          handler = CASE WHEN json_valid(document) THEN json_extract(document, '$.handler') END,
          state = CASE WHEN json_valid(document) THEN json_extract(document, '$.state') END,
          created_at = CASE WHEN json_valid(document) THEN json_extract(document, '$.createdAt') END
          WHERE handler IS NULL AND state IS NULL AND created_at IS NULL`);
      }
      db.exec(`CREATE INDEX IF NOT EXISTS idx_work_items_handler_state ON work_items(handler, state);
        CREATE INDEX IF NOT EXISTS idx_work_items_state_created ON work_items(state, created_at);
        CREATE INDEX IF NOT EXISTS idx_work_items_created_at ON work_items(created_at);`);
    }).immediate();
    enforceLedgerFilePermissions();
    ledger = db;
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** One atomic ledger commit; unchanged task payloads do not get written again. */
export function saveQueueState(state: PersistedQueueState, changedTaskIds?: ReadonlySet<string>): void {
  const db = database();
  const { items = [], history = [], durableReceipts = [], ...metadata } = state;
  const tasks = new Map([...items, ...history, ...durableReceipts].map(task => [task.id, task]));
  const changed = [...tasks].filter(([id]) => !changedTaskIds || changedTaskIds.has(id))
    .map(([id, task]) => [
      id,
      encodePersistedTask(task),
      typeof task.handler === 'string' ? task.handler : null,
      typeof task.state === 'string' ? task.state : null,
      typeof task.createdAt === 'string' ? task.createdAt : null,
    ] as const);
  const document = JSON.stringify({ ...metadata, version: STATE_VERSION,
    items: items.map(task => task.id), history: history.map(task => task.id),
    durableReceipts: durableReceipts.map(task => task.id) });
  try {
    db.transaction(() => {
      const previous = db.prepare('SELECT id FROM work_items').all() as Array<{ id: string }>;
      const put = db.prepare(`INSERT INTO work_items (id, document, handler, state, created_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          document = excluded.document,
          handler = excluded.handler,
          state = excluded.state,
          created_at = excluded.created_at
        WHERE work_items.document <> excluded.document
           OR work_items.handler IS NOT excluded.handler
           OR work_items.state IS NOT excluded.state
           OR work_items.created_at IS NOT excluded.created_at`);
      const remove = db.prepare('DELETE FROM work_items WHERE id=?');
      for (const [id, value, handler, taskState, createdAt] of changed) put.run(id, value, handler, taskState, createdAt);
      for (const { id } of previous) if (!tasks.has(id)) remove.run(id);
      db.prepare('INSERT INTO work_state VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET document=excluded.document').run(document);
    }).immediate();
    enforceLedgerFilePermissions();
  } catch (error) {
    // A storage I/O error may leave commit durability uncertain. Retain the
    // existing owner's exact-candidate retry contract in that case.
    const code = (error as { code?: string }).code ?? '';
    if (code.startsWith('SQLITE_IOERR')) throw new WorkCommitUncertainError(`Coordinator commit durability is uncertain: ${(error as Error).message}`);
    throw error;
  }
}

export function persistQueueState(state: QueueState, changedTaskIds?: ReadonlySet<string>): void {
  saveQueueState(createPersistedState(state), changedTaskIds);
}

function restoredDatabase(): Database.Database | null {
  return fs.existsSync(WORK_FILE) ? database() : null;
}

/** Read only active audio references; retained work results are not speech spool state. */
export function readPendingSpeechArtifacts(): Set<string> {
  const db = restoredDatabase();
  if (!db) return new Set();
  const rows = db.prepare(`SELECT active.value AS id, task.id AS storedId, task.document AS document
    FROM work_state AS state, json_each(state.document, '$.items') AS active
    LEFT JOIN work_items AS task ON task.id = active.value
    WHERE state.id = 1`).all() as Array<{ id: string; storedId: string | null; document: string | null }>;
  const artifacts = new Set<string>();
  for (const row of rows) {
    if (row.storedId === null || row.document === null) throw new Error(`Coordinator ledger is missing work ${row.id}`);
    const raw = JSON.parse(row.document) as Record<string, any>;
    if (TERMINAL_STATES.has(raw.state)) continue;
    const task = decodePersistedTask(raw);
    const artifactId = task.input?.speechArtifactId;
    if (typeof artifactId === 'string' && artifactId) artifacts.add(artifactId);
  }
  return artifacts;
}

/** Finite-agent statistics cover retained Coordinator work, never inferred log messages. */
export function readAgentWorkStats(agentId: string): {
  scope: 'retained-coordinator-work'; totalRuns: number; successfulRuns: number; failedRuns: number;
  cancelledRuns: number; lastRun?: string;
} {
  const db = restoredDatabase();
  const empty = { scope: 'retained-coordinator-work' as const, totalRuns: 0, successfulRuns: 0, failedRuns: 0, cancelledRuns: 0 };
  if (!db) return empty;
  const row = db.prepare(`SELECT
    COUNT(*) AS totalRuns,
    COUNT(CASE WHEN COALESCE(state, json_extract(document, '$.state')) = 'completed' THEN 1 END) AS successfulRuns,
    COUNT(CASE WHEN COALESCE(state, json_extract(document, '$.state')) = 'failed' THEN 1 END) AS failedRuns,
    COUNT(CASE WHEN COALESCE(state, json_extract(document, '$.state')) = 'cancelled' THEN 1 END) AS cancelledRuns,
    MAX(json_extract(document, '$.startedAt')) AS lastRun
    FROM work_items WHERE COALESCE(json_extract(document, '$.metadata.monitorAgentId'),
      json_extract(document, '$.input.agentId'), CASE WHEN COALESCE(handler, json_extract(document, '$.handler')) LIKE 'agent.%'
        THEN SUBSTR(COALESCE(handler, json_extract(document, '$.handler')), 7) END) = ?
      AND json_extract(document, '$.startedAt') IS NOT NULL`).get(agentId) as {
      totalRuns: number; successfulRuns: number; failedRuns: number; cancelledRuns: number; lastRun: string | null;
    };
  return { ...empty, ...row, lastRun: row.lastRun ?? undefined };
}

export function loadQueueState(): PersistedQueueState | null {
  const db = restoredDatabase();
  if (!db) return null;
  return db.transaction(() => {
    const row = db.prepare('SELECT document FROM work_state WHERE id=1').get() as { document: string } | undefined;
    if (!row) return null;
    const metadata = JSON.parse(row.document);
    if (metadata.version !== STATE_VERSION) throw new Error(`Unsupported coordinator state version ${metadata.version}`);
    const tasks = new Map((db.prepare('SELECT id, document FROM work_items').all() as Array<{ id: string; document: string }>)
      .map(task => [task.id, decodePersistedTask(JSON.parse(task.document))]));
    const resolve = (ids: string[]) => ids.map(id => {
      if (!tasks.has(id)) throw new Error(`Coordinator ledger is missing work ${id}`);
      return tasks.get(id);
    });
    return { ...metadata, items: resolve(metadata.items), history: resolve(metadata.history),
      durableReceipts: resolve(metadata.durableReceipts) };
  }).deferred();
}

/** Current work readers must not deserialize retained delivery/history payloads. */
export function readActiveQueueItems(): NonNullable<QueueState['items']> {
  const db = restoredDatabase();
  if (!db) return [];
  const rows = db.prepare(`SELECT active.value AS id, task.document
    FROM work_state AS state, json_each(state.document, '$.items') AS active
    LEFT JOIN work_items AS task ON task.id = active.value
    WHERE state.id = 1`).all() as Array<{ id: string; document: string | null }>;
  return rows.map(row => {
    if (row.document === null) throw new Error(`Coordinator ledger is missing work ${row.id}`);
    return decodePersistedTask(JSON.parse(row.document));
  });
}

export function clearQueueState(): void {
  ledger?.close();
  ledger = undefined;
  profileCodecs.clear();
  for (const file of [WORK_FILE, `${WORK_FILE}-wal`, `${WORK_FILE}-shm`]) {
    fs.rmSync(file, { force: true });
  }
}

export function createImmediateSaver(getState: () => QueueState): (changedTaskIds?: ReadonlySet<string>) => void {
  return changedTaskIds => persistQueueState(getState(), changedTaskIds);
}

export function shouldRestoreState(): boolean {
  return fs.existsSync(WORK_FILE);
}

export function auditRecovery(tasksRestored: number, crashedTaskId?: string): void {
  audit({
    level: 'info',
    category: 'system',
    event: 'queue_state_recovered',
    actor: 'queue_persister',
    details: { tasksRestored, crashedTaskId },
  });
}
