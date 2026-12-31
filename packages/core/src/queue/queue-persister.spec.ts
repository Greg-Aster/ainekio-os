import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test, { after, mock } from 'node:test';
import Database from 'better-sqlite3';
import type { PersistedQueueState } from './types.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-ledger-'));
process.env.METAHUMAN_ROOT = root;
const { saveQueueState, loadQueueState, readActiveQueueItems, readPendingSpeechArtifacts, clearQueueState, closeQueueDatabase, getQueueStateDir, readAgentWorkStats, persistQueueState } = await import('./queue-persister.js');
const { UnifiedQueueManager } = await import('./unified-queue-manager.js');
const { eventBus } = await import('../infrastructure/event-bus/client.js');
after(() => { clearQueueState(); eventBus.disconnect(); fs.rmSync(root, { recursive: true, force: true }); });
const state = (): PersistedQueueState => ({ version: 2, savedAt: 'saved', lastUpdated: 'updated',
  items: [{ id: 'one', state: 'queued', input: { text: 'first' } } as any],
  history: [{ id: 'two', state: 'completed', result: { value: 'retained' } } as any],
  durableReceipts: [{ id: 'three', state: 'completed', durable: { executionId: 'parent', effectId: 'effect' } } as any],
  bodyOwners: { robot: { bodyId: 'robot', executionId: 'parent', generation: 7 } } });

test('active work reads never decode retained receipts and reflect the next commit', () => {
  clearQueueState();
  assert.deepEqual(readActiveQueueItems(), []);
  const original = state();
  saveQueueState(original);
  const db = new Database(path.join(getQueueStateDir(), 'work-items.sqlite'));
  try {
    db.prepare("UPDATE work_items SET document='not JSON' WHERE id IN ('two', 'three')").run();
    assert.deepEqual(readActiveQueueItems(), original.items);
    original.items![0]!.state = 'waiting';
    saveQueueState(original, new Set(['one']));
    assert.deepEqual(readActiveQueueItems(), original.items);
    db.prepare("DELETE FROM work_items WHERE id='one'").run();
    assert.throws(() => readActiveQueueItems(), /Coordinator ledger is missing work one/);
    original.items = [];
    saveQueueState(original, new Set());
    assert.deepEqual(readActiveQueueItems(), []);
  } finally { db.close(); }
});

test('result acknowledgement releases its queue copy atomically while active work, recent activity and undelivered notices survive', () => {
  clearQueueState();
  const manager = new UnifiedQueueManager({ historyLimit: 2 });
  manager.setOnQueueChange(ids => saveQueueState({ ...manager.exportState(), version: 2, savedAt: 'fixture' }, ids));
  const work = (effectId: string) => manager.enqueue({ type: 'generic', username: 'fixture', input: { evidence: effectId },
    durable: { executionId: 'execution', effectId, recovery: 'resume' } });
  const settled = work('settled'); manager.claim(settled.id); manager.complete(settled.id, true, { value: 'recorded' });
  const undelivered = work('undelivered'); manager.claim(undelivered.id); manager.complete(undelivered.id, true);
  const failure = work('failure'); manager.claim(failure.id); manager.complete(failure.id, false, 'unpublished failure');
  const recent = work('recent'); manager.claim(recent.id); manager.complete(recent.id, true);
  const active = work('active');
  const db = new Database(path.join(getQueueStateDir(), 'work-items.sqlite'));
  try {
    db.exec("CREATE TRIGGER reject_prune BEFORE DELETE ON work_items BEGIN SELECT RAISE(ABORT, 'fixture rejected cleanup'); END;");
    assert.throws(() => manager.acknowledgeResult(settled.id), /fixture rejected cleanup/);
    assert.ok(manager.getTask(settled.id), 'Rejected deletion restores the in-memory owner');
    assert.equal(manager.getTask(settled.id)?.resultDelivered, undefined);
    db.exec('DROP TRIGGER reject_prune');
    manager.acknowledgeResult(settled.id);
    assert.equal(db.prepare('SELECT id FROM work_items WHERE id=?').get(settled.id), undefined);
    const restored = new UnifiedQueueManager({ historyLimit: 2 });
    restored.importState(loadQueueState()!);
    assert.equal(restored.getTask(settled.id), null);
    for (const task of [undelivered, failure, recent, active]) assert.ok(restored.getTask(task.id));
    manager.acknowledgeResult(settled.id);
    assert.equal(manager.getTask(settled.id), null, 'A repeated acknowledgement is inert');
  } finally { db.close(); }
});

test('speech references follow active work without decoding history or retained receipts', () => {
  clearQueueState();
  const original = state();
  original.items = ['queued', 'leased', 'waiting', 'completed', 'failed', 'cancelled', 'expired'].map(state => ({
    id: state, state, input: { type: 'speak', speechArtifactId: `audio-${state}` },
  } as any));
  saveQueueState(original);
  const db = new Database(path.join(getQueueStateDir(), 'work-items.sqlite'));
  try {
    // These unrelated records must not even be decoded by the speech query.
    db.prepare("UPDATE work_items SET document='not JSON' WHERE id IN ('two', 'three')").run();
    assert.deepEqual(readPendingSpeechArtifacts(), new Set(['audio-queued', 'audio-leased', 'audio-waiting']));
    db.prepare("UPDATE work_items SET document=json_set(document, '$.state', 'cancelled') WHERE id='queued'").run();
    assert.deepEqual(readPendingSpeechArtifacts(), new Set(['audio-leased', 'audio-waiting']));
    db.prepare("DELETE FROM work_items WHERE id='waiting'").run();
    assert.throws(() => readPendingSpeechArtifacts(), /Coordinator ledger is missing work waiting/);
  } finally { db.close(); }
});

test('speech references use the same SQLite ledger and preserve empty-installation behavior', () => {
  clearQueueState();
  assert.deepEqual(readPendingSpeechArtifacts(), new Set());
  const original = state();
  original.items![0]!.input = { type: 'speak', speechArtifactId: 'saved-audio' };
  saveQueueState(original);
  assert.deepEqual(readPendingSpeechArtifacts(), new Set(['saved-audio']));
  assert.deepEqual(loadQueueState(), original);
});

test('updates only changed tasks and atomically rolls back a failed commit', () => {
  clearQueueState();
  const original = state();
  saveQueueState(original);
  const db = new Database(path.join(getQueueStateDir(), 'work-items.sqlite'));
  try {
    db.exec(`CREATE TABLE changed (id TEXT); CREATE TRIGGER count_updates AFTER UPDATE ON work_items
      BEGIN INSERT INTO changed VALUES (new.id); END;`);
    const next = structuredClone(original);
    next.items![0]!.state = 'leased';
    saveQueueState(next);
    assert.deepEqual(db.prepare('SELECT id FROM changed').all(), [{ id: 'one' }]);
    assert.deepEqual(loadQueueState(), next);
    db.exec(`CREATE TRIGGER fail_commit BEFORE UPDATE ON work_state
      BEGIN SELECT RAISE(ABORT, 'fixture disk failure'); END;`);
    const rejected = structuredClone(next);
    rejected.items![0]!.state = 'completed';
    assert.throws(() => saveQueueState(rejected), /fixture disk failure/);
    assert.deepEqual(loadQueueState(), next, 'A failed state commit cannot publish its task updates');
  } finally { db.close(); }
});

test('incremental commits do not serialize retained payloads and still retire removed records', () => {
  clearQueueState();
  const original = state();
  saveQueueState(original);
  const next = structuredClone(original);
  next.items![0]!.state = 'leased';
  Object.defineProperty(next.history![0]!, 'result', {
    enumerable: true, get() { throw new Error('An unchanged historical payload was visited'); },
  });
  saveQueueState(next, new Set(['one']));
  assert.equal(loadQueueState()!.items![0]!.state, 'leased');
  assert.deepEqual(loadQueueState()!.history![0]!.result, original.history![0]!.result);
  next.history = [];
  saveQueueState(next, new Set());
  assert.deepEqual(loadQueueState()!.history, []);
  const db = new Database(path.join(getQueueStateDir(), 'work-items.sqlite'), { readonly: true });
  try { assert.equal(db.prepare('SELECT id FROM work_items WHERE id=?').get('two'), undefined); }
  finally { db.close(); }
});

test('the coordinator persists changed lifecycle records and restores a rejected mutation', () => {
  clearQueueState();
  const manager = new UnifiedQueueManager();
  manager.setOnQueueChange(ids => saveQueueState({ ...manager.exportState(), version: 2, savedAt: 'fixture' }, ids));
  const task = manager.enqueue({ type: 'generic', handler: 'fixture', username: 'fixture', input: { text: 'evidence' } });
  const db = new Database(path.join(getQueueStateDir(), 'work-items.sqlite'));
  try {
    db.exec(`CREATE TRIGGER reject_lifecycle BEFORE UPDATE ON work_state
      BEGIN SELECT RAISE(ABORT, 'fixture rejected commit'); END;`);
    assert.throws(() => manager.claim(task.id), /fixture rejected commit/);
    assert.equal(manager.getTask(task.id)!.state, 'queued');
    assert.equal(loadQueueState()!.items![0]!.state, 'queued');
    db.exec('DROP TRIGGER reject_lifecycle');
    manager.claim(task.id);
    manager.appendOutput(task.id, 'progress');
    manager.attachExecution(task.id, 'execution');
    manager.wait(task.id, 'awaiting correlated evidence', new Date(0).toISOString());
    assert.equal(loadQueueState()!.items![0]!.state, 'waiting');
    manager.releaseWaiting();
    assert.equal(loadQueueState()!.items![0]!.state, 'queued');
    manager.claim(task.id);
    manager.complete(task.id, true, { observed: true });
    const saved = loadQueueState()!;
    assert.deepEqual(saved.items, []);
    assert.deepEqual(saved.history![0]!.output, ['progress']);
    assert.deepEqual(saved.history![0]!.graphExecutions, ['execution']);
    assert.deepEqual(saved.history![0]!.result, { observed: true });
  } finally { db.close(); }
});

test('live progress does not commit the work ledger and remains available across stream reconnects', () => {
  clearQueueState();
  const manager = new UnifiedQueueManager();
  manager.setOnQueueChange(ids => saveQueueState({ ...manager.exportState(), version: 2, savedAt: 'fixture' }, ids));
  const task = manager.enqueue({ type: 'generic', handler: 'fixture', username: 'fixture', input: {} });
  manager.claim(task.id);
  const chunks = ['preparing context', ...Array.from({ length: 1_005 }, (_, i) => `model response ${i}`), 'delivering response'];
  const received: string[] = [];
  manager.addEventListener(event => {
    if (event.type === 'task_output') received.push(event.details!.chunk);
  });
  const db = new Database(path.join(getQueueStateDir(), 'work-items.sqlite'));
  try {
    db.exec(`CREATE TRIGGER reject_progress_commit BEFORE UPDATE ON work_state
      BEGIN SELECT RAISE(ABORT, 'progress must not commit work state'); END;`);
    for (const chunk of chunks) manager.appendOutput(task.id, chunk);
    assert.deepEqual(received, chunks);
    assert.deepEqual(manager.getOutput(task.id), chunks, 'A reconnect reads the existing live replay buffer');
    assert.equal(loadQueueState()!.items![0]!.state, 'leased');
    assert.equal(loadQueueState()!.items![0]!.output, undefined);
    db.exec('DROP TRIGGER reject_progress_commit');
    manager.complete(task.id, true, { receipt: 'finished' });
    const restored = new UnifiedQueueManager();
    restored.importState(loadQueueState()!);
    assert.deepEqual(restored.getOutput(task.id), chunks);
    assert.deepEqual(restored.getTask(task.id)!.result, { receipt: 'finished' });
  } finally { db.close(); }
});

test('committed graph state and undelivered work results survive abrupt process exit', async () => {
  const directory = fs.mkdtempSync(path.join(root, 'process-exit-'));
  const moduleURL = (relative: string) => JSON.stringify(new URL(relative, import.meta.url).href);
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-'], {
    env: { ...process.env, METAHUMAN_ROOT: directory }, encoding: 'utf8',
    input: `
      import fs from 'node:fs';
      import { ExecutionStore } from ${moduleURL('../durable-execution/store.ts')};
      import { ExecutionCheckpointer } from ${moduleURL('../durable-execution/checkpointer.ts')};
      import { UnifiedQueueManager } from ${moduleURL('./unified-queue-manager.ts')};
      import { persistQueueState } from ${moduleURL('./queue-persister.ts')};
      const store = new ExecutionStore(process.env.METAHUMAN_ROOT + '/execution.sqlite');
      const definition = { graphId: 'fixture', graphHash: 'fixture', runtimeVersion: 'fixture', checkpointSchemaVersion: 1, nodeVersions: {} };
      const execution = store.create('fixture', definition, 'execution');
      const lease = store.claim(execution.executionId, definition);
      const saver = new ExecutionCheckpointer(store, lease);
      const config = await saver.put({ configurable: { thread_id: execution.executionId } }, {
        v: 1, id: 'checkpoint', ts: new Date().toISOString(), channel_values: { result: { observed: true } },
        channel_versions: {}, versions_seen: {}, pending_sends: [],
      }, { source: 'loop', step: 1, parents: {} });
      await saver.putWrites(config, [['response', 'complete model output']], 'model');
      const manager = new UnifiedQueueManager();
      manager.setOnQueueChange(ids => persistQueueState(manager.exportState(), ids));
      const task = manager.enqueue({ type: 'generic', handler: 'fixture', username: 'fixture', input: {},
        durable: { executionId: execution.executionId, effectId: 'effect', recovery: 'resume' } });
      manager.claim(task.id);
      manager.complete(task.id, true, { observed: true });
      fs.writeSync(1, 'committed\\n');
      process.kill(process.pid, 'SIGKILL');
    `,
  });
  assert.equal(child.signal, 'SIGKILL', child.stderr);
  assert.match(child.stdout, /committed/);
  const { ExecutionStore } = await import('../durable-execution/store.js');
  const { ExecutionCheckpointer } = await import('../durable-execution/checkpointer.js');
  const store = new ExecutionStore(path.join(directory, 'execution.sqlite'));
  const db = new Database(path.join(directory, 'logs/run/queue/work-items.sqlite'));
  try {
    const saver = new ExecutionCheckpointer(store, { executionId: 'execution', owner: 'reader', generation: 0 });
    const saved = await saver.getTuple({ configurable: { thread_id: 'execution' } });
    assert.deepEqual(saved!.checkpoint.channel_values.result, { observed: true });
    assert.deepEqual(saved!.pendingWrites, [['model', 'response', 'complete model output']]);
    const rows = db.prepare('SELECT document FROM work_items').all() as Array<{ document: string }>;
    assert.equal(rows.length, 1);
    const task = JSON.parse(rows[0]!.document);
    assert.equal(task.state, 'completed');
    assert.equal(task.durable.executionId, 'execution');
    assert.equal(task.resultDelivered, undefined);
    assert.deepEqual(task.result, { observed: true });
  } finally { store.close(); db.close(); fs.rmSync(directory, { recursive: true, force: true }); }
});

test('readers retain a consistent snapshot while another connection commits', () => {
  clearQueueState();
  const original = state();
  saveQueueState(original);
  const writer = new Database(path.join(getQueueStateDir(), 'work-items.sqlite'));
  const prepare = Database.prototype.prepare;
  let committed = false;
  const intercept = mock.method(Database.prototype, 'prepare', function (this: Database.Database, sql: string) {
    const statement = prepare.call(this, sql);
    if (this !== writer && sql === 'SELECT document FROM work_state WHERE id=1') {
      const get = statement.get;
      statement.get = () => {
        const row = Reflect.apply(get, statement, []);
        if (!committed) {
          committed = true;
          writer.transaction(() => {
            writer.prepare('UPDATE work_items SET document=? WHERE id=?')
              .run(JSON.stringify({ ...original.items![0], state: 'leased' }), 'one');
            const metadata = JSON.parse((row as { document: string }).document);
            metadata.savedAt = 'newer';
            writer.prepare('UPDATE work_state SET document=? WHERE id=1').run(JSON.stringify(metadata));
          }).immediate();
        }
        return row;
      };
    }
    return statement;
  });
  try {
    assert.deepEqual(loadQueueState(), original, 'The old index and new task payload must never be mixed');
    assert.equal(committed, true);
    assert.equal(loadQueueState()!.items![0]!.state, 'leased');
  } finally { intercept.mock.restore(); writer.close(); }
});


test('agent statistics count retained execution identities and actual outcomes, independent of audit files', () => {
  clearQueueState();
  assert.equal(readAgentWorkStats('reflector').totalRuns, 0);
  const queue = new UnifiedQueueManager();
  const make = () => queue.enqueue({ type: 'generic', handler: 'agent.reflector', username: 'fixture', input: {} });
  const queued = make();
  const completed = make();
  assert.ok(queue.claim(completed.id));
  queue.complete(completed.id, true, { saved: true });
  const failed = make();
  assert.ok(queue.claim(failed.id));
  queue.complete(failed.id, false, 'fixture failure');
  const cancelled = make();
  assert.ok(queue.claim(cancelled.id));
  queue.cancel(cancelled.id);
  queue.acknowledgeCancellation(cancelled.id);
  const leased = make();
  assert.ok(queue.claim(leased.id));
  persistQueueState(queue.exportState());
  const result = readAgentWorkStats('reflector');
  assert.deepEqual(result, { scope: 'retained-coordinator-work', totalRuns: 4,
    successfulRuns: 1, failedRuns: 1, cancelledRuns: 1, lastRun: leased.startedAt });
  assert.equal(readAgentWorkStats('other').totalRuns, 0);
  assert.equal(queue.getTask(queued.id)?.startedAt, undefined);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    `import {readAgentWorkStats} from ${JSON.stringify(new URL('./queue-persister.ts', import.meta.url).href)};
     console.log('STATS:'+JSON.stringify(readAgentWorkStats('reflector')))`], { encoding: 'utf8', env });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout.split('STATS:')[1].trim()), result);
  const retained = loadQueueState()!;
  const last = retained.history!.find(task => task.id === cancelled.id)!;
  last.metadata = { monitorAgentId: 'public-owner' };
  saveQueueState(retained);
  assert.equal(readAgentWorkStats('public-owner').cancelledRuns, 1);
  assert.equal(readAgentWorkStats('reflector').totalRuns, 3);
  clearQueueState();
});

test('seamlessly migrates legacy 2-column work-items.sqlite to indexed handler/state/created_at columns without data loss', () => {
  clearQueueState();
  const dbPath = path.join(getQueueStateDir(), 'work-items.sqlite');
  const legacyDb = new Database(dbPath);
  try {
    legacyDb.exec(`
      CREATE TABLE work_items (id TEXT PRIMARY KEY, document TEXT NOT NULL);
      CREATE TABLE work_state (id INTEGER PRIMARY KEY CHECK(id=1), document TEXT NOT NULL);
    `);
    const taskOne = { id: 'legacy-1', handler: 'workflow.robot-autonomy-controller', state: 'failed', createdAt: '2026-11-27T01:00:00.000Z', input: {} };
    const taskTwo = { id: 'legacy-2', handler: 'graph.resume', state: 'completed', createdAt: '2026-11-27T02:00:00.000Z', input: {} };
    legacyDb.prepare('INSERT INTO work_items VALUES (?, ?)').run(taskOne.id, JSON.stringify(taskOne));
    legacyDb.prepare('INSERT INTO work_items VALUES (?, ?)').run(taskTwo.id, JSON.stringify(taskTwo));
    legacyDb.prepare('INSERT INTO work_state VALUES (1, ?)').run(JSON.stringify({
      version: 2,
      savedAt: '2026-11-27T02:00:00.000Z',
      lastUpdated: '2026-11-27T02:00:00.000Z',
      items: ['legacy-1'],
      history: ['legacy-2'],
      durableReceipts: [],
    }));
  } finally {
    legacyDb.close();
  }

  closeQueueDatabase();
  const loaded = loadQueueState()!;
  assert.equal(loaded.items?.length, 1);
  assert.equal(loaded.history?.length, 1);
  assert.equal(loaded.items![0]!.id, 'legacy-1');
  assert.equal(loaded.history![0]!.id, 'legacy-2');

  const upgraded = new Database(dbPath, { readonly: true });
  try {
    const columns = (upgraded.pragma('table_info(work_items)') as Array<{ name: string }>).map(c => c.name);
    assert.ok(columns.includes('handler'));
    assert.ok(columns.includes('state'));
    assert.ok(columns.includes('created_at'));
    const indexes = (upgraded.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='work_items'").all() as Array<{ name: string }>).map(i => i.name);
    assert.ok(indexes.includes('idx_work_items_handler_state'));
    assert.ok(indexes.includes('idx_work_items_state_created'));
    assert.ok(indexes.includes('idx_work_items_created_at'));
    const backfilled = upgraded.prepare('SELECT id, handler, state, created_at FROM work_items ORDER BY id').all();
    assert.deepEqual(backfilled, [
      { id: 'legacy-1', handler: 'workflow.robot-autonomy-controller', state: 'failed', created_at: '2026-11-27T01:00:00.000Z' },
      { id: 'legacy-2', handler: 'graph.resume', state: 'completed', created_at: '2026-11-27T02:00:00.000Z' },
    ]);
  } finally {
    upgraded.close();
  }

  // Subsequent saves keep indexed columns synchronized with task transitions.
  loaded.items![0]!.state = 'completed';
  saveQueueState(loaded, new Set(['legacy-1']));
  const afterUpdate = new Database(dbPath, { readonly: true });
  try {
    const row = afterUpdate.prepare("SELECT state FROM work_items WHERE id='legacy-1'").get() as { state: string };
    assert.equal(row.state, 'completed');
  } finally {
    afterUpdate.close();
  }
  clearQueueState();
});

test('AES-256 encrypted profiles encrypt sensitive queue payloads, enforce 0o700/0o600 WAL/SHM permissions, survive locked reload, and decrypt lazily on unlock', async () => {
  clearQueueState();
  const { systemPaths, registerProfileStorageConfigGetter } = await import('../storage/path-builder.js');
  const { getProfileStorageConfig } = await import('../auth/users.js');
  const { initializeEncryption, lockProfile, unlockProfile } = await import('../security/encryption.js');
  const profileDir = fs.mkdtempSync(path.join(root, 'aes-profile-'));
  const username = 'aes-queue-owner';
  const prevUsersDb = systemPaths.usersDb;
  const usersDb = path.join(root, 'aes-users.json');
  systemPaths.usersDb = usersDb;
  fs.writeFileSync(usersDb, JSON.stringify({
    version: 1,
    users: [{
      id: 'aes-owner-id',
      username,
      role: 'owner',
      metadata: { profileStorage: { path: profileDir, type: 'encrypted', encryption: { type: 'aes256' } } },
    }],
  }));
  registerProfileStorageConfigGetter(getProfileStorageConfig);
  initializeEncryption(profileDir, 'synthetic-queue-password');

  try {
    const manager = new UnifiedQueueManager();
    manager.setOnQueueChange(ids => persistQueueState(manager.exportState(), ids));

    const speechTask = manager.enqueue({
      type: 'environment_command',
      handler: 'environment.command',
      resource: 'environment-speech:body',
      username,
      source: 'user',
      input: { type: 'speak', sessionId: 'body', speechArtifactId: 'speech-secret-123', text: 'TOP_SECRET_UTTERANCE' },
      metadata: { secretNote: 'TOP_SECRET_META' },
      durable: { executionId: 'exec-aes-1', effectId: 'eff-aes-1', recovery: 'reconcile' },
    });
    const terminalTask = manager.enqueue({
      type: 'generic',
      handler: 'chat.persona',
      username,
      source: 'user',
      input: { message: 'TOP_SECRET_PROMPT' },
      metadata: { secretMeta: 'TOP_SECRET_CHAT_META' },
    });
    manager.claim(terminalTask.id);
    manager.appendOutput(terminalTask.id, 'TOP_SECRET_STREAM_CHUNK_1');
    manager.appendOutput(terminalTask.id, 'TOP_SECRET_STREAM_CHUNK_2');
    manager.complete(terminalTask.id, true, { reply: 'TOP_SECRET_REPLY' });

    // Verify directory is 0o700 and sqlite/wal/shm files are 0o600
    const stateDir = getQueueStateDir();
    assert.equal(fs.lstatSync(stateDir).mode & 0o777, 0o700);
    const dbPath = path.join(stateDir, 'work-items.sqlite');
    assert.equal(fs.lstatSync(dbPath).mode & 0o777, 0o600);
    for (const sidecar of [`${dbPath}-wal`, `${dbPath}-shm`]) {
      if (fs.existsSync(sidecar)) {
        assert.equal(fs.lstatSync(sidecar).mode & 0o777, 0o600, `${sidecar} must be 0o600`);
      }
    }

    // Inspect raw SQLite documents: no plaintext secrets, envelope fields remain readable
    const inspect = new Database(dbPath, { readonly: true });
    try {
      const rows = inspect.prepare('SELECT id, document FROM work_items').all() as Array<{ id: string; document: string }>;
      assert.equal(rows.length, 2);
      for (const row of rows) {
        assert.doesNotMatch(row.document, /TOP_SECRET_/);
        const parsed = JSON.parse(row.document);
        assert.equal(typeof parsed.__encryptedPayload, 'string');
        assert.equal(parsed.username, username);
        assert.equal(parsed.input, undefined);
        assert.equal(parsed.result, undefined);
        assert.equal(parsed.output, undefined);
        assert.equal(parsed.metadata, undefined);
        assert.equal(parsed.admissionIdentity, undefined);
      }
    } finally {
      inspect.close();
    }

    // While unlocked, loadQueueState, readActiveQueueItems, readPendingSpeechArtifacts decrypt cleanly,
    // and completed terminal task omits persisted output stream chunks for encrypted profiles.
    const unlockedLoaded = loadQueueState()!;
    const loadedSpeech = unlockedLoaded.items!.find(t => t.id === speechTask.id)!;
    assert.equal(loadedSpeech.input.text, 'TOP_SECRET_UTTERANCE');
    assert.equal(loadedSpeech.metadata?.secretNote, 'TOP_SECRET_META');
    assert.equal(loadedSpeech.__encryptedPayload, undefined);
    const loadedTerminal = unlockedLoaded.history!.find(t => t.id === terminalTask.id)!;
    assert.equal(loadedTerminal.result?.reply, 'TOP_SECRET_REPLY');
    assert.equal(loadedTerminal.output, undefined, 'Terminal encrypted tasks must not persist output stream chunks');
    assert.deepEqual(readPendingSpeechArtifacts(), new Set(['speech-secret-123']));
    assert.equal(readActiveQueueItems()[0]?.input.text, 'TOP_SECRET_UTTERANCE');

    // Lock the profile: startup load, active reads, speech artifact scan, and re-persist must NOT crash
    // and must preserve the raw __encryptedPayload ciphertext unchanged.
    lockProfile(profileDir);
    const lockedLoaded = loadQueueState()!;
    const lockedSpeech = lockedLoaded.items!.find(t => t.id === speechTask.id)!;
    assert.equal(typeof lockedSpeech.__encryptedPayload, 'string');
    assert.deepEqual(lockedSpeech.input, {});
    const rawCiphertextBeforePersist = lockedSpeech.__encryptedPayload;
    assert.equal(readActiveQueueItems().length, 1);
    assert.deepEqual(readPendingSpeechArtifacts(), new Set());

    const lockedManager = new UnifiedQueueManager();
    lockedManager.importState(lockedLoaded);
    // Locked tasks must not be claimed while encrypted payload cannot be decrypted
    assert.equal(lockedManager.getNextExecutable(), null);
    assert.equal(lockedManager.claim(speechTask.id), null);
    persistQueueState(lockedManager.exportState());

    const verifyRaw = new Database(dbPath, { readonly: true });
    try {
      const row = verifyRaw.prepare('SELECT document FROM work_items WHERE id=?').get(speechTask.id) as { document: string };
      assert.equal(JSON.parse(row.document).__encryptedPayload, rawCiphertextBeforePersist);
    } finally {
      verifyRaw.close();
    }

    // Once unlocked, UnifiedQueueManager lazily decrypts the retained task in-place without reloading from disk.
    assert.equal(unlockProfile(profileDir, 'synthetic-queue-password'), true);
    const hydrated = lockedManager.getTask(speechTask.id)!;
    assert.equal(hydrated.__encryptedPayload, undefined);
    assert.equal(hydrated.input.text, 'TOP_SECRET_UTTERANCE');
    assert.equal(hydrated.metadata?.secretNote, 'TOP_SECRET_META');
    assert.equal(lockedManager.getNextExecutable()?.id, speechTask.id);
  } finally {
    lockProfile(profileDir);
    systemPaths.usersDb = prevUsersDb;
    clearQueueState();
  }
});

test('queue_persister and importState discard stimulus-free phantom environment.observation tasks across restarts while preserving genuine stimuli', () => {
  clearQueueState();
  const manager = new UnifiedQueueManager();
  const phantomReceipt = manager.enqueue({
    type: 'environment_observation',
    handler: 'environment.observation',
    source: 'environment',
    username: 'fixture',
    cognitiveMode: 'environment',
    input: {
      graph: 'environment',
      observation: {
        id: 'obs-qual-stop-1',
        environmentId: 'ainekio',
        adapter: 'ainekio-gateway',
        sessionId: 'ainekio-01',
        timestamp: new Date().toISOString(),
        feedback: [{
          id: 'fb-qual-stop',
          timestamp: new Date().toISOString(),
          type: 'completed',
          message: 'stop',
          actionId: 'qual-p4-hold-stop-b4fb33',
        }],
      },
      actionContext: null,
    },
  });
  const phantomEmpty = manager.enqueue({
    type: 'environment_observation',
    handler: 'environment.observation',
    source: 'environment',
    username: 'fixture',
    cognitiveMode: 'environment',
    input: {
      graph: 'environment',
      observation: {
        id: 'obs-empty-1',
        environmentId: 'ainekio',
        adapter: 'ainekio-gateway',
        sessionId: 'ainekio-01',
        timestamp: new Date().toISOString(),
        text: [{ id: 'blank-1', source: 'player', text: '   ', timestamp: new Date().toISOString() }],
      },
    },
  });
  const validWake = manager.enqueue({
    type: 'environment_observation',
    handler: 'environment.observation',
    source: 'environment',
    username: 'fixture',
    cognitiveMode: 'environment',
    input: {
      graph: 'environment',
      observation: {
        id: 'obs-wake-1',
        environmentId: 'ainekio',
        adapter: 'ainekio-gateway',
        sessionId: 'ainekio-01',
        timestamp: new Date().toISOString(),
        metadata: { perceptionEvent: 'body_event' },
        state: { bodyEvent: { name: 'body_event', event_id: 'wake-1', data: { kind: 'wake', reason: 'boot' } } },
      },
    },
  });
  const rawExported = manager.exportState();
  saveQueueState({ ...rawExported, version: 2, savedAt: 'fixture' });

  // Both loadQueueState and readActiveQueueItems filter out phantom observations on restore
  const loaded = loadQueueState()!;
  assert.deepEqual(loaded.items?.map(t => t.id), [validWake.id]);
  assert.deepEqual(readActiveQueueItems().map(t => t.id), [validWake.id]);

  // Direct importState into UnifiedQueueManager also cancels any unpruned stimulus-free observations
  const recovered = new UnifiedQueueManager();
  recovered.importState(rawExported);
  assert.deepEqual(recovered.getAllTasks().map(t => t.id), [validWake.id]);
  assert.equal(recovered.getHistory().find(t => t.id === phantomReceipt.id)?.state, 'cancelled');
  assert.equal(recovered.getHistory().find(t => t.id === phantomEmpty.id)?.state, 'cancelled');
  clearQueueState();
});
