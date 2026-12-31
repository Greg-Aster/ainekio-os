/**
 * Atomic persistence for the single coordinator ledger.
 */

import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { systemPaths } from '../storage/path-builder.js';
import { audit } from '../system/audit.js';
import { profileDataCodec } from '../storage/storage-client.js';
import { getProfileStorageConfig } from '../auth/users.js';
import { isProfileLockedError } from '../profiles/profile-sync.js';
import type { PersistedQueueState, QueueState, QueuedTask, TaskInput } from './types.js';
import { WorkCommitUncertainError } from './types.js';

function isPersisterRecord(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export interface EnvironmentObservationStimulusCheck {
  isEnvironmentObservation: boolean;
  stimulusFree: boolean;
  reason?: 'unmatched_action_receipt' | 'empty_environment_observation';
  actionIds: string[];
}

/**
 * Classify whether an `environment.observation` task lacks any real cognitive
 * stimulus (user speech, body trigger event, visual capture, perception event,
 * autonomous planner context, or a correlated durable/observer parent command).
 * Locked AES-256 payloads (`__encryptedPayload`) are never classified as empty
 * before decryption.
 */
export function inspectEnvironmentObservationStimulus(
  input: Pick<TaskInput, 'type' | 'handler' | 'source' | 'input' | 'metadata'> & { __encryptedPayload?: unknown },
  findParentCommand?: (actionId: string) => Pick<QueuedTask, 'id' | 'type' | 'durable' | 'input'> | null | undefined,
): EnvironmentObservationStimulusCheck {
  const resolvedHandler = input.handler ?? (input.type === 'environment_observation' ? 'environment.observation' : undefined);
  if (input.type !== 'environment_observation' && resolvedHandler !== 'environment.observation') {
    return { isEnvironmentObservation: false, stimulusFree: false, actionIds: [] };
  }
  if (typeof input.__encryptedPayload === 'string') {
    return { isEnvironmentObservation: true, stimulusFree: false, actionIds: [] };
  }
  const rawInput = isPersisterRecord(input.input) ? input.input : null;
  const observation = isPersisterRecord(rawInput?.observation) ? rawInput.observation : rawInput;

  const actionIdSet = new Set<string>();
  const rawMetaActionId = isPersisterRecord(observation?.metadata) ? observation.metadata.actionId : undefined;
  if (typeof rawMetaActionId === 'string' && rawMetaActionId.trim()) {
    actionIdSet.add(rawMetaActionId.trim());
  }
  const rawContextActionId = isPersisterRecord(rawInput?.actionContext) ? rawInput.actionContext.actionId : undefined;
  if (typeof rawContextActionId === 'string' && rawContextActionId.trim()) {
    actionIdSet.add(rawContextActionId.trim());
  }
  const feedbackList = Array.isArray(observation?.feedback) ? observation.feedback : [];
  for (const item of feedbackList) {
    if (isPersisterRecord(item) && typeof item.actionId === 'string' && item.actionId.trim()) {
      actionIdSet.add(item.actionId.trim());
    }
  }
  const actionIds = [...actionIdSet];
  const hasFeedback = feedbackList.length > 0 || actionIds.length > 0;

  const textList = Array.isArray(observation?.text) ? observation.text : [];
  const hasPlayerText = textList.some(
    event => isPersisterRecord(event)
      && event.source === 'player'
      && typeof event.text === 'string'
      && event.text.trim().length > 0,
  );
  const hasAnyNonEmptyText = textList.some(
    event => isPersisterRecord(event)
      && typeof event.text === 'string'
      && event.text.trim().length > 0,
  );

  const rawBodyEvent = isPersisterRecord(observation?.state) && isPersisterRecord(observation.state.bodyEvent)
    ? observation.state.bodyEvent
    : null;
  const bodyEventKind = isPersisterRecord(rawBodyEvent?.data) && typeof rawBodyEvent.data.kind === 'string'
    ? rawBodyEvent.data.kind.trim()
    : '';
  const isStateOnlyBodyEvent = Boolean(rawBodyEvent) && (
    rawBodyEvent?.t === 'connection'
    || (rawBodyEvent?.t === 'event' && rawBodyEvent?.name === 'boot' && !rawBodyEvent?.data)
    || bodyEventKind === 'servo_feedback_fault'
    || bodyEventKind === 'servo_feedback_restored'
  );
  const hasBodyEvent = Boolean(rawBodyEvent) && !isStateOnlyBodyEvent;

  const rawPerceptionEvent = isPersisterRecord(observation?.metadata) && typeof observation.metadata.perceptionEvent === 'string'
    ? observation.metadata.perceptionEvent.trim()
    : '';
  const hasPerceptionEvent = Boolean(rawPerceptionEvent)
    && !(rawPerceptionEvent === 'body_event' && !hasBodyEvent);

  const hasVisual = Boolean(observation?.visual)
    || (Array.isArray(observation?.visuals) && observation.visuals.length > 0);

  const producer = isPersisterRecord(input.metadata) ? input.metadata.producer : undefined;
  const hasAutonomousStimulus = input.source === 'autonomy'
    || rawInput?.triggeredBy === 'robot-autonomy-controller'
    || producer === 'robot-autonomy-controller'
    || (isPersisterRecord(rawInput?.robotOperatorContext) && (
      isPersisterRecord(rawInput.robotOperatorContext.robotObserver)
      || typeof rawInput.robotOperatorContext.stimulusAgent === 'string'
    ))
    || (isPersisterRecord(rawInput?.actionContext) && isPersisterRecord(rawInput.actionContext.robotObserver))
    || (isPersisterRecord(observation?.metadata) && isPersisterRecord(observation.metadata.robotObserver));

  let hasCognitionParentWork = false;
  if (actionIds.length > 0 && findParentCommand) {
    for (const candidateActionId of actionIds) {
      const parent = findParentCommand(candidateActionId);
      if (!parent) continue;
      const parentMeta = isPersisterRecord(parent.input) && isPersisterRecord(parent.input.metadata)
        ? parent.input.metadata
        : null;
      if (parent.durable || (parentMeta && isPersisterRecord(parentMeta.robotObserver))) {
        hasCognitionParentWork = true;
        break;
      }
    }
  }

  if (hasFeedback) {
    if (!hasPlayerText && !hasBodyEvent && !hasPerceptionEvent && !hasVisual && !hasAutonomousStimulus && !hasCognitionParentWork) {
      return {
        isEnvironmentObservation: true,
        stimulusFree: true,
        reason: 'unmatched_action_receipt',
        actionIds,
      };
    }
    return { isEnvironmentObservation: true, stimulusFree: false, actionIds };
  }

  if (!hasAnyNonEmptyText && !hasBodyEvent && !hasPerceptionEvent && !hasVisual && !hasAutonomousStimulus) {
    return {
      isEnvironmentObservation: true,
      stimulusFree: true,
      reason: 'empty_environment_observation',
      actionIds,
    };
  }

  return { isEnvironmentObservation: true, stimulusFree: false, actionIds };
}

export function recoveredTaskCancellationReason(
  task: QueuedTask,
  candidates: Iterable<Pick<QueuedTask, 'id' | 'type' | 'durable' | 'input'>>,
): string | null {
  if (TERMINAL_STATES.has(task.state)) return null;
  if (task.handler === 'chat.persona.stream') {
    return 'Interactive HTTP stream closed across restart';
  }
  const check = inspectEnvironmentObservationStimulus(task, candidateActionId => {
    for (const existing of candidates) {
      if (
        existing.type === 'environment_command'
        && (existing.input?.id === candidateActionId || (!existing.input?.id && existing.id === candidateActionId))
      ) {
        return existing;
      }
    }
    return null;
  });
  return check.stimulusFree
    ? `Discarded stimulus-free environment.observation during recovery (${check.reason ?? 'empty'})`
    : null;
}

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
    const resolve = (ids: string[]): QueuedTask[] => ids.map(id => {
      const found = tasks.get(id);
      if (!found) throw new Error(`Coordinator ledger is missing work ${id}`);
      return found;
    });
    const findParentCommand = (candidateActionId: string): QueuedTask | null => {
      for (const candidate of tasks.values()) {
        if (
          candidate.type === 'environment_command'
          && (candidate.input?.id === candidateActionId || (!candidate.input?.id && candidate.id === candidateActionId))
        ) {
          return candidate;
        }
      }
      return null;
    };
    const discardedPhantomTaskIds: string[] = [];
    const items = resolve(metadata.items).filter(task => {
      if (TERMINAL_STATES.has(task.state)) return true;
      const check = inspectEnvironmentObservationStimulus(task, findParentCommand);
      if (check.stimulusFree) {
        discardedPhantomTaskIds.push(task.id);
        return false;
      }
      return true;
    });
    if (discardedPhantomTaskIds.length > 0) {
      audit({
        level: 'warn',
        category: 'system',
        event: 'phantom_environment_observations_discarded_on_restore',
        actor: 'queue_persister',
        details: { count: discardedPhantomTaskIds.length, taskIds: discardedPhantomTaskIds },
      });
    }
    return { ...metadata, items, history: resolve(metadata.history),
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
  const decoded = rows.map(row => {
    if (row.document === null) throw new Error(`Coordinator ledger is missing work ${row.id}`);
    return decodePersistedTask(JSON.parse(row.document));
  });
  const findParentCommand = (candidateActionId: string): QueuedTask | null =>
    decoded.find(candidate =>
      candidate.type === 'environment_command'
      && (candidate.input?.id === candidateActionId || (!candidate.input?.id && candidate.id === candidateActionId))) ?? null;
  return decoded.filter(task => TERMINAL_STATES.has(task.state) || !inspectEnvironmentObservationStimulus(task, findParentCommand).stimulusFree);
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
