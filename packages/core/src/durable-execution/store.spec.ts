import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import Database from 'better-sqlite3'
import { Annotation, Command, END, START, StateGraph, interrupt } from '@langchain/langgraph'
import { canonicalJSON, contentHash, ExecutionStore } from './store.js'
import { ExecutionCheckpointer, type CheckpointConfig } from './checkpointer.js'
import { type CheckpointTransition, type ExecutionDefinition } from './types.js'
import type { VisualObservationRecord } from '../robot/visual-observation.js'

const definition: ExecutionDefinition = {
  graphId: 'test-workflow', graphHash: 'graph-v1', runtimeVersion: 'runtime-v1',
  checkpointSchemaVersion: 1, nodeVersions: { review: 'implementation-v1' },
}

function fixture() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-durable-owner-'))
  const filename = path.join(directory, 'execution.sqlite')
  const store = new ExecutionStore(filename)
  const execution = store.create('test-user', definition)
  const lease = store.claim(execution.executionId, definition)
  const saver = new ExecutionCheckpointer(store, lease)
  const config = { configurable: { thread_id: execution.executionId }, durability: 'sync' as const }
  return { directory, filename, store, execution, lease, saver, config }
}

test('node-scoped history selects before decoding and survives reopening and retained-definition indexing', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-node-history-'))
  const filename = path.join(directory, 'execution.sqlite')
  let decoded = 0
  const codec = { encode: JSON.stringify, decode: (text: string) => { decoded++; return JSON.parse(text) } }
  let store = new ExecutionStore(filename, codec)
  const controllerV1 = { ...definition, graphHash: 'controller-v1', nodeVersions: { active_operator_dispatch: 'fixture', robot_autonomy_controller_parser: 'fixture' } }
  const controllerV2 = { ...definition, graphHash: 'controller-v2', nodeVersions: { active_operator_dispatch: 'fixture', robot_autonomy_controller_parser: 'fixture' } }
  try {
    const first = store.create('owner', controllerV1)
    const second = store.create('owner', controllerV2)
    store.create('other', controllerV1)
    store.db.transaction(() => {
      for (let index = 0; index < 6_000; index++) store.create('owner', definition)
    })()
    decoded = 0
    assert.deepEqual([...store.iterateNodeExecutions('owner', 'active_operator_dispatch', true)].map(record => record.executionId),
      [second.executionId, first.executionId])
    assert.equal(decoded, 0, 'Warm definitionDecodeCache avoids redundant decodes on the existing store')
    store.close()
    store = new ExecutionStore(filename, codec)
    decoded = 0
    const started = performance.now()
    assert.deepEqual([...store.iterateNodeExecutions('owner', 'active_operator_dispatch', true)].map(record => record.executionId),
      [second.executionId, first.executionId])
    assert.equal(decoded, 2, 'Cold load must decode only matching definitions and never unrelated retained definitions')
    console.log(`node history across 6003 retained executions: ${(performance.now() - started).toFixed(2)} ms`)
    // Opening a pre-index database is a one-time derivation from the retained definitions.
    store.db.exec('DROP TABLE execution_nodes; PRAGMA user_version=0')
    store.close()
    store = new ExecutionStore(filename, codec)
    decoded = 0
    assert.deepEqual([...store.iterateNodeExecutions('owner', 'active_operator_dispatch')].map(record => record.executionId),
      [first.executionId, second.executionId])
    assert.equal(decoded, 2)
    store.close()
    decoded = 0
    store = new ExecutionStore(filename, codec)
    assert.equal(decoded, 0, 'Subsequent opens must not re-index or decode history')
    store.db.prepare('DELETE FROM executions WHERE execution_id=?').run(first.executionId)
    assert.deepEqual([...store.iterateNodeExecutions('owner', 'active_operator_dispatch')].map(record => record.executionId), [second.executionId])
    assert.equal((store.db.prepare('SELECT COUNT(*) AS count FROM execution_nodes WHERE execution_id=?').get(first.executionId) as { count: number }).count, 0,
      'Derived membership has the canonical execution lifetime')
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }) }
})

test('work execution lookup recovers every admitted root after queue copies are gone', () => {
  const store = new ExecutionStore(':memory:')
  try {
    const one = store.enter('owner', definition, 'work-a:graph:0', {})
    const two = store.enter('owner', definition, 'work-a:graph:1', {})
    store.enter('other', definition, 'work-a:graph:0', {})
    store.enter('owner', definition, 'work-ab:graph:0', {})
    store.enter('owner', definition, 'work-a:other:0', {})
    assert.deepEqual(store.workExecutions('owner', 'work-a').map(record => record.executionId), [one.executionId, two.executionId])
    assert.deepEqual(store.workExecutions('owner', 'missing'), [])
    assert.equal(store.executionWork(one.executionId), null, 'No parent association may be invented')
    const parent = store.create('owner', definition)
    store.db.transaction(() => store.commitTransition(parent.executionId, 'work-checkpoint', {
      transitionId: 'original-dispatch', dispatches: [{ effectId: 'actual-effect', kind: 'coordinator_work', payload: { input: { message: 'Original input' } } }],
    }))()
    store.acknowledgeAdmission('actual-effect', 'work-a')
    assert.deepEqual(store.executionWork(one.executionId), store.dispatch('actual-effect'))
    assert.deepEqual(store.executionWork(two.executionId), store.dispatch('actual-effect'))
    assert.equal(store.executionWork(parent.executionId), null)
    assert.equal(store.executionWork(store.admittedExecutionId('other', 'work-a:graph:0')!), null, 'Other profiles cannot borrow a parent dispatch')
  } finally { store.close() }
})

test('node-index migration rolls back interrupted encrypted decoding and concurrent readers finish it once', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-node-index-rollback-'))
  const filename = path.join(directory, 'execution.sqlite')
  const codec = { encode: (value: unknown) => `encoded:${JSON.stringify(value)}`, decode: (text: string) => JSON.parse(text.slice(8)) }
  const original = new ExecutionStore(filename, codec)
  const first = original.create('owner', definition).executionId
  const second = original.create('owner', definition).executionId
  original.db.transaction(() => original.commitTransition(first, 'indexed-dispatch', { transitionId: 'indexed-dispatch',
    dispatches: [{ effectId: 'controller-work', kind: 'coordinator_work', payload: { metadata: { producer: 'controller' } } }],
  }))()
  original.db.exec(`DROP TABLE execution_nodes;
    DROP INDEX execution_dispatch_producer; DROP INDEX execution_dispatch_requestor; DROP INDEX execution_dispatch_trigger;
    ALTER TABLE execution_outbox DROP COLUMN producer;
    ALTER TABLE execution_outbox DROP COLUMN requested_by;
    ALTER TABLE execution_outbox DROP COLUMN triggered_by; PRAGMA user_version=0;`)
  original.close()
  const exec = promisify(execFile)
  const script = (fail: boolean) => `
    import { ExecutionStore } from ${JSON.stringify(new URL('./store.ts', import.meta.url).href)};
    let decoded=0;
    const store=new ExecutionStore(${JSON.stringify(filename)}, {
      encode:value=>'encoded:'+JSON.stringify(value),
      decode:text=>{ if(${fail} && ++decoded===2) throw new Error('interrupted fixture decode'); return JSON.parse(text.slice(8)) }
    });
    console.log(JSON.stringify([...store.iterateNodeExecutions('owner','review')].map(row=>row.executionId)));
    store.close();`
  try {
    await assert.rejects(exec(process.execPath, ['--import', 'tsx', '--input-type=module', '--eval', script(true)]), /interrupted fixture decode/)
    const inspection = new Database(filename)
    try {
      assert.equal(inspection.prepare("SELECT 1 FROM sqlite_master WHERE name='execution_nodes'").get(), undefined,
        'Partial migration cannot leave the table present and skip missing membership next time')
      assert.equal((inspection.prepare('SELECT COUNT(*) AS count FROM executions').get() as { count: number }).count, 2)
      assert.equal((inspection.pragma('table_info(execution_outbox)') as { name: string }[]).some(column => column.name === 'producer'), false,
        'An interrupted provenance backfill rolls back its columns as well as index construction')
    } finally { inspection.close() }
    const results = await Promise.all([false, false].map(fail => exec(process.execPath,
      ['--import', 'tsx', '--input-type=module', '--eval', script(fail)])))
    for (const result of results) assert.deepEqual(JSON.parse(result.stdout.trim()), [first, second])
    const reopened = new ExecutionStore(filename, codec)
    try {
      assert.equal([...reopened.iterateNodeExecutions('owner', 'review')].length, 2)
      assert.deepEqual([...reopened.iterateNodeExecutions('owner', 'review', false, { originatingAgent: 'controller' })].map(record => record.executionId), [first])
    }
    finally { reopened.close() }
  } finally { fs.rmSync(directory, { recursive: true, force: true }) }
})

test('dispatch attribution selection preserves all recorded origins and handoffs across codec-aware migration', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-dispatch-origin-'))
  const filename = path.join(directory, 'execution.sqlite')
  let decoded = 0
  const codec = { encode: (value: unknown) => `encoded:${JSON.stringify(value)}`,
    decode: (text: string) => { decoded++; return JSON.parse(text.slice(8)) } }
  let store = new ExecutionStore(filename, codec)
  const ids: string[] = []
  try {
    for (const [index, payload] of [
      { metadata: { producer: 'controller' } },
      { metadata: { producer: 'desire-agent', requestedBy: 'controller' } },
      { input: { triggeredBy: 'controller' } },
      { kind: 'autonomy_trigger', executionId: 'existing-target', context: {} },
      { metadata: { producer: 'internal-camera' } },
    ].entries()) {
      const record = store.create('owner', definition)
      ids.push(record.executionId)
      store.db.transaction(() => store.commitTransition(record.executionId, `checkpoint-${index}`, { transitionId: `dispatch-${index}`,
        dispatches: [{ effectId: `effect-${index}`, kind: index === 3 ? 'execution_event' : 'coordinator_work', payload }],
      }))()
    }
    const original = ids.map((_, index) => store.dispatch(`effect-${index}`))
    const selected = () => [...store.iterateNodeExecutions('owner', 'review', false,
      { originatingAgent: 'controller', includeExecutionEvents: true })].map(record => record.executionId)
    assert.deepEqual(selected(), ids.slice(0, 4))
    assert.deepEqual([...store.iterateNodeExecutions('owner', 'review', false, { originatingAgent: 'controller' })].map(record => record.executionId), ids.slice(0, 3))
    store.db.exec(`DROP INDEX execution_dispatch_producer; DROP INDEX execution_dispatch_requestor; DROP INDEX execution_dispatch_trigger;
      ALTER TABLE execution_outbox DROP COLUMN producer;
      ALTER TABLE execution_outbox DROP COLUMN requested_by;
      ALTER TABLE execution_outbox DROP COLUMN triggered_by; PRAGMA user_version=0;`)
    store.close()
    store = new ExecutionStore(filename, codec)
    assert.deepEqual(selected(), ids.slice(0, 4))
    assert.deepEqual(ids.map((_, index) => store.dispatch(`effect-${index}`)), original, 'Indexing never rewrites canonical admission payloads or identities')
    assert.deepEqual([...store.iterateNodeExecutions('other-profile', 'review', false, { originatingAgent: 'controller' })], [])
    store.close()
    decoded = 0
    store = new ExecutionStore(filename, codec)
    assert.equal(decoded, 0, 'Later opens must not backfill provenance again')
    store.db.prepare('DELETE FROM executions WHERE execution_id=?').run(ids[1])
    assert.deepEqual(selected(), [ids[0], ids[2], ids[3]])
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }) }
})

test('optional admission reads distinguish missing history and preserve stored input', () => {
  const store = new ExecutionStore(':memory:')
  try {
    const old = store.create('owner', definition)
    assert.equal(store.entryOrNull(old.executionId), null)
    assert.throws(() => store.entry(old.executionId), /has no admitted input/)
    const current = store.enter('owner', definition, 'actual-admission', { context: { instruction: 'Original input' } })
    assert.deepEqual(store.entryOrNull(current.executionId), store.entry(current.executionId))
    store.db.prepare('UPDATE execution_entries SET bootstrap=? WHERE execution_id=?').run('not-json', current.executionId)
    assert.throws(() => store.entryOrNull(current.executionId), SyntaxError, 'Malformed data is not absent history')
  } finally { store.close() }
})

test('activity result selection preserves the selected action across a long-running goal', () => {
  let decoded = 0
  const store = new ExecutionStore(':memory:', { encode: JSON.stringify,
    decode: (text: string) => { decoded++; return JSON.parse(text) } })
  try {
    const executionId = store.create('owner', definition).executionId
    assert.deepEqual(store.activityResults(executionId, 'selected-command'), [])
    store.db.transaction(() => {
      for (let index = 0; index < 5_000; index++) store.appendEvent(executionId, {
        eventId: `retained-${index}`, kind: index % 2 === 0 ? 'physical_result' : 'sensor', actionId: 'selected-command', payload: { index, evidence: 'Recorded frame evidence' },
      })
    })()
    const receipt = store.appendEvent(executionId, { eventId: 'actual-result', kind: 'physical_result', actionId: 'selected-command',
      payload: { feedback: { type: 'completed', message: 'Command ended; objective still unverified' } } })
    const speech = store.appendEvent(executionId, { eventId: 'speech-result', kind: 'physical_result', actionId: 'speech',
      payload: { feedback: { type: 'completed', message: 'speech_played' } } })
    store.appendEvent(executionId, { eventId: 'later-context', kind: 'sensor', payload: { observed: 'New frame' } })
    decoded = 0
    const started = performance.now()
    assert.deepEqual(store.activityResults(executionId, 'selected-command'), [receipt, speech])
    assert.equal(decoded, 2)
    console.log(`action result across 5002 retained goal events: ${(performance.now() - started).toFixed(2)} ms`)
  } finally { store.close() }
})

async function checkpoint(f: ReturnType<typeof fixture>, transition?: CheckpointTransition, config: CheckpointConfig = f.config) {
  return f.saver.put(config, {
    v: 4, id: randomUUID(), ts: new Date().toISOString(),
    channel_values: transition ? { executionTransition: transition } : {}, channel_versions: {}, versions_seen: {},
  }, { source: 'loop', step: 0, parents: {} })
}

test('physical receipt ownership requires correlated evidence, independently of parent completion', async () => {
  const f = fixture()
  try {
    await checkpoint(f, { transitionId: 'physical-delivery', dispatches: [{
      effectId: 'motion', kind: 'coordinator_work', actionId: 'move', payload: {},
    }] })
    f.store.acknowledgeAdmission('motion', 'job')
    f.store.acceptAction('motion')
    assert.equal(f.store.hasActionResultReceipt('motion', 'job'), false)
    f.store.recordResult(f.execution.executionId, 'move', {
      eventId: 'uncertain', kind: 'physical_result', actionId: 'move', workItemId: 'job', payload: {},
    }, true)
    assert.equal(f.store.hasActionResultReceipt('motion', 'job'), false, 'An unknown physical outcome remains unresolved')
    f.store.recordResult(f.execution.executionId, 'move', {
      eventId: 'completed', kind: 'physical_result', actionId: 'move', workItemId: 'job', payload: {},
    })
    assert.equal(f.store.hasActionResultReceipt('motion', 'different-job'), false)
    assert.equal(f.store.hasActionResultReceipt('motion', 'job'), true)
    assert.equal(f.store.get(f.execution.executionId).status, 'running')
  } finally { f.store.close(); fs.rmSync(f.directory, { recursive: true, force: true }) }
})

test('active execution context reads only this profile unfinished records and preserves live changes', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-active-context-'))
  const filename = path.join(directory, 'execution.sqlite')
  let decoded = 0
  const codec = {
    encode: JSON.stringify,
    decode: (text: string) => { decoded++; return JSON.parse(text) },
  }
  const store = new ExecutionStore(filename, codec)
  try {
    const running = store.create('owner', { ...definition, graphHash: 'active-running' })
    const waiting = store.create('owner', { ...definition, graphHash: 'active-waiting' })
    store.db.prepare("UPDATE executions SET status='waiting' WHERE execution_id=?").run(waiting.executionId)
    store.db.prepare('INSERT INTO execution_waits VALUES (?, ?)').run(waiting.executionId, 'user_input')
    store.create('another-owner', definition)
    for (const status of ['completed', 'failed', 'cancelled']) {
      for (let index = 0; index < 20; index++) {
        const old = store.create('owner', definition)
        store.db.prepare('UPDATE executions SET status=? WHERE execution_id=?').run(status, old.executionId)
      }
    }
    const expected = store.list('owner').filter(record => ['running', 'waiting'].includes(record.status))
    decoded = 0
    assert.deepEqual(store.active('owner'), expected)
    assert.equal(decoded, 0, 'Warm definitionDecodeCache avoids redundant decodes on the existing store')
    assert.equal(store.active('owner').find(record => record.executionId === waiting.executionId)?.waitingReason, 'user_input')

    const coldStore = new ExecutionStore(filename, codec)
    try {
      decoded = 0
      assert.deepEqual(coldStore.active('owner'), expected)
      assert.equal(decoded, 2, 'Cold load decodes only this profile unfinished records, never inactive history or other profiles')
    } finally { coldStore.close() }

    store.db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(running.executionId)
    decoded = 0
    assert.deepEqual(store.active('owner').map(record => record.executionId), [waiting.executionId])
    assert.equal(decoded, 0, 'The next warm context read reflects settlement without re-decoding cached definitions')

    const coldAfterSettlement = new ExecutionStore(filename, codec)
    try {
      decoded = 0
      assert.deepEqual(coldAfterSettlement.active('owner').map(record => record.executionId), [waiting.executionId])
      assert.equal(decoded, 1, 'Cold context read after settlement decodes only the remaining active record')
    } finally { coldAfterSettlement.close() }
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }) }
})

test('execution listing preserves full records and waits with one database query', () => {
  const store = new ExecutionStore(':memory:');
  try {
    const first = store.create('first-user', definition);
    const second = store.create('second-user', definition);
    store.db.prepare('INSERT INTO execution_waits VALUES (?, ?)').run(first.executionId, 'physical_result');
    const expected = [store.get(first.executionId), store.get(second.executionId)];
    const prepare = store.db.prepare.bind(store.db);
    let queries = 0;
    store.db.prepare = ((sql: string) => { queries++; return prepare(sql); }) as typeof store.db.prepare;
    assert.deepEqual(store.list(), expected);
    assert.equal(queries, 1, 'listing must not issue one more query for each historical execution');
    queries = 0;
    assert.deepEqual(store.list('first-user'), [expected[0]]);
    assert.equal(queries, 1);
    assert.deepEqual(store.list('unknown-user'), []);
    const personResume = { status: 'candidate', sessionId: 'robot-session', candidateFrame: 'frame-1' };
    prepare('INSERT INTO execution_task VALUES (?, ?, ?)').run(first.executionId, 'checkpoint',
      store.codec.encode({ personResume }));
    queries = 0;
    assert.deepEqual(store.summaries('first-user'), [{
      executionId: first.executionId, graph: definition.graphId, status: first.status,
      waitingReason: 'physical_result', updatedAt: new Date(first.updatedAt).toISOString(),
      personResume, liveWriter: false,
    }]);
    assert.equal(queries, 1, 'queue projection reads optional task state in the same query');
    const old = store.create('first-user', definition);
    const latest = store.create('first-user', definition);
    prepare("UPDATE executions SET status='completed', created_at=?, updated_at=1 WHERE execution_id=?").run(first.createdAt + 1, old.executionId);
    prepare("UPDATE executions SET status='completed', created_at=?, updated_at=2 WHERE execution_id=?").run(first.createdAt + 2, latest.executionId);
    assert.deepEqual(store.summaries('first-user', 1).map(row => row.executionId), [first.executionId, latest.executionId]);
    assert.deepEqual(store.summaries('first-user', 0).map(row => row.executionId), [first.executionId],
      'the work queue excludes terminal workflows while retaining unfinished work');
    assert.equal(store.summaries('first-user').length, 3, 'history projection must not delete older executions');
  } finally { store.close(); }
});

test('sensor subscription lookup decodes only matching waiting executions', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-sensor-lookup-'))
  const filename = path.join(directory, 'execution.sqlite')
  let decoded = 0
  const codec = { encode: JSON.stringify, decode: (value: string) => { decoded++; return JSON.parse(value) } }
  const store = new ExecutionStore(filename, codec)
  try {
    const create = (username: string, status: string, reason: string, def = definition) => {
      const execution = store.create(username, def)
      store.db.prepare('UPDATE executions SET status=? WHERE execution_id=?').run(status, execution.executionId)
      store.db.prepare('INSERT INTO execution_waits VALUES (?, ?)').run(execution.executionId, reason)
      return execution.executionId
    }
    for (let i = 0; i < 100; i++) create('owner', 'completed', 'active_task:body:perception')
    create('other', 'waiting', 'active_task:body:perception')
    create('owner', 'waiting', 'active_task:other-body:perception')
    create('owner', 'running', 'active_task:body:perception')
    const camera = create('owner', 'waiting', 'active_task:body:perception', { ...definition, graphHash: 'sensor-camera' })
    const locomotion = create('owner', 'waiting', 'active_task:body:perception:locomotion', { ...definition, graphHash: 'sensor-locomotion' })

    decoded = 0
    assert.deepEqual(store.waitingFor('owner', ['active_task:body:perception:locomotion']).map(x => x.executionId), [locomotion])
    assert.equal(decoded, 0, 'Warm definitionDecodeCache avoids redundant decodes on the existing store')

    const coldSingle = new ExecutionStore(filename, codec)
    try {
      decoded = 0
      assert.deepEqual(coldSingle.waitingFor('owner', ['active_task:body:perception:locomotion']).map(x => x.executionId), [locomotion])
      assert.equal(decoded, 1)
    } finally { coldSingle.close() }

    const coldBoth = new ExecutionStore(filename, codec)
    try {
      decoded = 0
      assert.deepEqual(new Set(coldBoth.waitingFor('owner', ['active_task:body:perception', 'active_task:body:perception:locomotion']).map(x => x.executionId)), new Set([camera, locomotion]))
      assert.equal(decoded, 2)
      decoded = 0
      assert.deepEqual(coldBoth.waitingFor('owner', ['active_task:missing:perception']), [])
      assert.equal(decoded, 0, 'unrelated historical executions never enter decoding')
    } finally { coldBoth.close() }
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }) }
})

test('event bursts share one pending wake without losing inputs or changing admitted payloads', async () => {
  const f = fixture()
  try {
    const id = f.execution.executionId
    f.store.settle(f.lease, 'waiting', 'observation')
    f.store.release(f.lease)
    const first = f.store.deliverEvent(id, { eventId: 'event-0', kind: 'observation_received', payload: { index: 0 } })
    const wake = f.store.pendingDispatches()[0]
    f.store.acknowledgeAdmission(wake.effectId, 'queued-wake')
    for (let index = 1; index < 100; index++) {
      f.store.deliverEvent(id, { eventId: `event-${index}`, kind: index === 50 ? 'user_steering' : 'observation_received', payload: { index } })
    }
    assert.equal(f.store.dispatches(id).length, 1)
    assert.deepEqual(f.store.dispatch(wake.effectId).payload, wake.payload)
    assert.equal(f.store.dispatch(wake.effectId).workItemId, 'queued-wake')
    assert.equal(f.store.dispatch(wake.effectId).checkpointId, 'event:100')
    assert.deepEqual(f.store.events(id).map(event => event.payload), Array.from({ length: 100 }, (_, index) => ({ index })))
    const lease = f.store.claim(id, definition)
    const saver = new ExecutionCheckpointer(f.store, lease)
    const active = { ...f, lease, saver }
    const config = await checkpoint(active, { transitionId: 'first-event', processedEventIds: [first.eventId] })
    assert.equal(f.store.dispatch(wake.effectId).status, 'admitted', 'consuming the original anchor must not lose later inputs')
    const reopened = new ExecutionStore(f.filename)
    try {
      reopened.deliverEvent(id, { eventId: 'event-100', kind: 'observation_received', payload: { index: 100 } })
      assert.equal(reopened.dispatches(id).length, 1, 'coalescing survives reopening the store')
      assert.equal(reopened.dispatch(wake.effectId).checkpointId, 'event:101')
    } finally { reopened.close() }
    await checkpoint(active, { transitionId: 'rest', processedEventIds: f.store.events(id, 1).map(event => event.eventId) }, config)
    assert.equal(f.store.dispatch(wake.effectId).status, 'completed')
    f.store.settle(lease, 'waiting', 'user_or_autonomy')
    f.store.release(lease)
    f.store.deliverEvent(id, { eventId: 'next', kind: 'user_steering', payload: { text: 'next request' } })
    assert.equal(f.store.pendingDispatches().length, 1, 'new inputs still wake the execution after the previous batch settles')
  } finally { f.store.close(); fs.rmSync(f.directory, { recursive: true, force: true }) }
})

test('events arriving during an accepted wake share one follow-up without altering the running wake', () => {
  const f = fixture()
  try {
    const id = f.execution.executionId
    f.store.release(f.lease)
    f.store.deliverEvent(id, { eventId: 'initial', kind: 'user_steering', payload: {} })
    const wake = f.store.pendingDispatches()[0]
    f.store.acknowledgeAdmission(wake.effectId, 'running-wake')
    f.store.acceptAction(wake.effectId)
    const accepted = f.store.dispatch(wake.effectId)
    for (let index = 0; index < 100; index++) {
      f.store.deliverEvent(id, { eventId: `incoming-${index}`, kind: 'observation_received', payload: { index } })
    }
    assert.deepEqual(f.store.dispatch(wake.effectId), accepted)
    assert.equal(f.store.dispatches(id).length, 2)
    assert.equal(f.store.pendingDispatches().length, 1)
    assert.equal(f.store.events(id).length, 101)
  } finally { f.store.close(); fs.rmSync(f.directory, { recursive: true, force: true }) }
})

test('legacy unstarted wakes consolidate without cancellation receipts interrupting their objective', () => {
  const f = fixture()
  try {
    const id = f.execution.executionId
    f.store.release(f.lease)
    f.store.deliverEvent(id, { eventId: 'first', kind: 'observation_received', payload: {} })
    const first = f.store.pendingDispatches()[0]
    f.store.acknowledgeAdmission(first.effectId, 'first-work')
    f.store.acceptAction(first.effectId)
    f.store.deliverEvent(id, { eventId: 'second', kind: 'user_steering', payload: { text: 'stop' } })
    const second = f.store.pendingDispatches()[0]
    f.store.acknowledgeAdmission(second.effectId, 'second-work')
    // Reproduce two unstarted admissions written by the previous runtime.
    f.store.db.prepare("UPDATE execution_outbox SET status='admitted' WHERE effect_id=?").run(first.effectId)
    f.store.deliverEvent(id, { eventId: 'third', kind: 'observation_received', payload: {} })
    assert.equal(f.store.dispatch(first.effectId).checkpointId, 'event:3')
    assert.equal(f.store.dispatch(second.effectId).status, 'completed')
    const before = f.store.get(id)
    f.store.deliverWorkResult(second.effectId, 'second-work', { state: 'cancelled' })
    assert.equal(f.store.get(id).status, before.status)
    assert.equal(f.store.get(id).waitingReason, before.waitingReason)
    assert.equal(f.store.dispatches(id).filter(effect => ['pending', 'admitted'].includes(effect.status)).length, 1)
    assert.deepEqual(f.store.events(id).slice(0, 3).map(event => event.eventId), ['first', 'second', 'third'])
    assert.equal(f.store.acceptAction(first.effectId).status, 'accepted')
  } finally { f.store.close(); fs.rmSync(f.directory, { recursive: true, force: true }) }
})

test('Robot Status selects the same current task without decoding unrelated execution history', () => {
  const store = new ExecutionStore(':memory:');
  try {
    const add = (username: string, status: string, updatedAt: string, outcome = 'continue', objectiveComplete = false) => {
      const record = store.create(username, definition);
      store.db.prepare('UPDATE executions SET status=? WHERE execution_id=?').run(status, record.executionId);
      const task = { executionId: record.executionId, updatedAt, decision: { outcome, objectiveComplete } };
      store.db.prepare('INSERT INTO execution_task VALUES (?, ?, ?)').run(record.executionId, 'checkpoint', store.codec.encode(task));
      return { ...task, executionStatus: status };
    };
    assert.equal(store.projectedTasks('first-user').currentTask, null);
    const active = add('first-user', 'waiting', '2026-01-01T00:00:01.000Z');
    const parked = add('first-user', 'idle', '2026-01-01T00:00:20.000Z', 'wait');
    const complete = add('first-user', 'completed', '2026-01-01T00:00:09.000Z', 'continue', true);
    add('first-user', 'running', '2026-01-01T00:00:08.000Z', 'abandon');
    add('first-user', 'waiting', '2026-01-01T00:00:07.000Z', 'cancel');
    add('first-user', 'waiting', '2026-01-01T00:00:06.000Z', 'continue', true);
    add('first-user', 'running', '2026-01-01T00:00:05.000Z', 'failed');
    add('second-user', 'running', '2026-01-01T00:00:10.000Z');
    for (let i = 0; i < 100; i++) store.create('first-user', definition);
    const prepare = store.db.prepare.bind(store.db);
    const decode = store.codec.decode.bind(store.codec);
    let queries = 0;
    let decodes = 0;
    store.db.prepare = ((sql: string) => { queries++; return prepare(sql); }) as typeof store.db.prepare;
    store.codec.decode = ((value: string) => { decodes++; return decode(value); }) as typeof store.codec.decode;
    assert.deepEqual(store.projectedTasks('first-user').currentTask, active);
    assert.equal(queries, 1);
    assert.equal(decodes, 6, "only this profile's unfinished task records need decoding");
    assert.deepEqual(store.projectedTasks('first-user').parkedGoals, [parked]);
    const latest = add('first-user', 'running', '2026-01-01T00:00:02.000Z');
    assert.deepEqual(store.projectedTasks('first-user').currentTask, latest);
    prepare("UPDATE executions SET status='completed' WHERE username=?").run('first-user');
    assert.equal(store.projectedTasks('first-user').currentTask, null, 'No active task must not select completed history');
    assert.equal(store.task(complete.executionId)?.updatedAt, complete.updatedAt, 'Completed history remains available by its execution identity');
    assert.equal(store.projectedTasks('unknown-user').currentTask, null);
  } finally { store.close(); }
});

test('projectedTasks excludes transient body_events/check-ins, scopes parkedGoals by active robotId, expires stale parkedGoals, and settles resumed objectives', () => {
  const store = new ExecutionStore(':memory:');
  try {
    const baseMs = Date.parse('2026-12-22T22:30:00.000Z');
    const addParked = (params: {
      id: string;
      objectiveId?: string;
      objective: string;
      source?: 'user' | 'autonomy';
      desireId?: string;
      updatedAtMs: number;
      robotId?: string;
      origin?: string;
      hasBodyEvent?: boolean;
    }) => {
      const bootstrap = {
        context: {
          ...(params.origin ? { origin: params.origin } : {}),
          environmentObservation: {
            state: {
              ...(params.robotId ? { body: { robotId: params.robotId } } : {}),
              ...(params.hasBodyEvent ? { bodyEvent: { kind: 'rapid_movement' } } : {}),
            },
          },
        },
      };
      const record = store.enter('Ainekio', definition, `adm:${params.id}`, bootstrap);
      store.db.prepare('UPDATE executions SET status=?, created_at=?, updated_at=? WHERE execution_id=?')
        .run('completed', params.updatedAtMs, params.updatedAtMs, record.executionId);
      const task = {
        objectiveId: params.objectiveId ?? `obj:${params.id}`,
        executionId: record.executionId,
        objective: params.objective,
        completionCriteria: params.objective,
        instruction: params.objective,
        source: params.source ?? 'user',
        ...(params.desireId ? { desireId: params.desireId } : {}),
        decision: { outcome: 'wait', reason: 'parked', objectiveComplete: false, continuationPolicy: 'parked' },
        selectedAction: null,
        actionId: '',
        actionStatus: 'wait',
        feedback: null,
        baselineFrame: null,
        updatedAt: new Date(params.updatedAtMs).toISOString(),
      };
      store.db.prepare('INSERT INTO execution_task VALUES (?, ?, ?)').run(
        record.executionId,
        'cp1',
        store.encodeDocument(record.executionId, task),
      );
      return { record, task };
    };

    // 1. Stale DMV goal (> 2h old)
    addParked({
      id: 'stale-dmv',
      objective: 'Can you say a little bit more about what you are doing?',
      updatedAtMs: baseMs - 4 * 60 * 60 * 1000,
      robotId: 'ainekio-p4-e6ebe5',
    });
    // 2. Out-of-scope simulator goal when latest robot is physical p4
    addParked({
      id: 'sim-wake-goal',
      objective: 'Explore the simulated living room.',
      updatedAtMs: baseMs - 5 * 60 * 1000,
      robotId: 'ainekio-v2-sim',
    });
    // 3. Transient body_event self-parked rows
    addParked({
      id: 'body-rapid',
      objective: 'Physical body event received (rapid_movement). Consider any interrupted activity.',
      source: 'autonomy',
      updatedAtMs: baseMs - 2 * 60 * 1000,
      robotId: 'ainekio-p4-e6ebe5',
      origin: 'body_event',
      hasBodyEvent: true,
    });
    // 4. Transient social check-in without desireId
    addParked({
      id: 'social-checkin',
      objective: 'Full Auto social check-in: recent human turn was "Please stop".',
      source: 'autonomy',
      updatedAtMs: baseMs - 60 * 1000,
      robotId: 'ainekio-p4-e6ebe5',
      origin: 'autonomy',
    });
    // 5. Legitimate recent in-scope user parked goal on physical p4
    const validGoal = addParked({
      id: 'valid-p4-goal',
      objectiveId: 'obj:find-slippers',
      objective: 'Find my slippers by the couch.',
      source: 'user',
      updatedAtMs: baseMs,
      robotId: 'ainekio-p4-e6ebe5',
    });

    const projectedBeforeResume = store.projectedTasks('Ainekio', { nowMs: baseMs + 10_000 });
    assert.deepEqual(
      projectedBeforeResume.parkedGoals.map(g => g.objectiveId),
      ['obj:find-slippers'],
      'Only the fresh in-scope user parkedGoal should project',
    );

    // Explicit robotId override scopes to simulator instead
    const simProjected = store.projectedTasks('Ainekio', { robotId: 'ainekio-v2-sim', nowMs: baseMs + 10_000 });
    assert.deepEqual(simProjected.parkedGoals.map(g => g.objectiveId), ['obj:sim-wake-goal']);

    // 6. Resuming validGoal and settling (even without explicit recordTask) retires obj:find-slippers!
    const resumedExec = store.enter('Ainekio', definition, 'adm:resume-slippers', {
      context: {
        environmentObservation: { state: { body: { robotId: 'ainekio-p4-e6ebe5' } } },
        resumedObjective: {
          objectiveId: validGoal.task.objectiveId,
          executionId: validGoal.record.executionId,
          objective: validGoal.task.objective,
          completionCriteria: validGoal.task.completionCriteria,
        },
      },
    });
    const lease = store.claim(resumedExec.executionId, definition);
    store.settle(lease, 'completed');
    store.release(lease);

    const projectedAfterResume = store.projectedTasks('Ainekio', { nowMs: baseMs + 20_000 });
    assert.deepEqual(projectedAfterResume.parkedGoals, [], 'Settling resumed execution must retire original parkedGoal');
  } finally {
    store.close();
  }
});

for (const firstDelivery of ['timed', 'untimed', 'legacy'] as const) {
  test(`camera evidence remains identical across delivery timing changes (${firstDelivery})`, async () => {
    const f = fixture()
    try {
      const frame = { id: 'captured', timestamp: '2026-01-01T00:00:01.000Z', source: 'robot-camera',
        mimeType: 'image/jpeg', dataUrl: 'data:image/jpeg;base64,/9j/2gAA/9k=',
        metadata: { actionId: 'capture-1', correlationId: 'turn-1', robotId: 'body-1' } }
      const timed = { ...frame, metadata: { ...frame.metadata,
        actionTiming: { version: 1, coreObservationReceivedAt: '2026-01-01T00:00:02.000Z' }, actionStageDurations: {} } }
      let config = await checkpoint(f, { transitionId: 'initial-camera', frames: [firstDelivery === 'untimed' ? frame : timed] })
      assert.deepEqual(f.store.frame(f.execution.executionId, frame.id), frame)
      if (firstDelivery === 'legacy') {
        // Reproduce a frame committed before timing and evidence were separated.
        f.store.db.prepare('UPDATE execution_frames SET identity=?, frame=? WHERE execution_id=? AND frame_id=?')
          .run(contentHash(timed), f.store.encodeDocument(f.execution.executionId, timed), f.execution.executionId, frame.id)
      }
      const savedBytes = () => f.store.db.prepare('SELECT frame FROM execution_frames WHERE execution_id=? AND frame_id=?')
        .get(f.execution.executionId, frame.id)
      const original = savedBytes()
      for (const repeated of [frame, timed, { ...timed, metadata: { ...timed.metadata,
        actionTiming: { version: 1, coreObservationReceivedAt: '2026-01-01T00:01:02.000Z' } } }]) {
        config = await checkpoint(f, { transitionId: randomUUID(), frames: [repeated] }, config)
        assert.deepEqual(savedBytes(), original, 'Delivery diagnostics cannot replace already committed camera evidence')
      }
      for (const changed of [
        { ...frame, dataUrl: 'data:image/jpeg;base64,different' },
        { ...frame, timestamp: '2026-01-01T00:00:03.000Z' },
        { ...frame, source: 'another-camera' },
        { ...frame, mimeType: 'image/png' },
        { ...frame, metadata: { ...frame.metadata, actionId: 'another-action' } },
        { ...frame, metadata: { ...frame.metadata, correlationId: 'another-turn' } },
        { ...frame, metadata: { ...frame.metadata, robotId: 'another-body' } },
      ]) {
        await assert.rejects(checkpoint(f, { transitionId: randomUUID(), frames: [changed] }, config),
          /Frame identity reused with different evidence/)
        assert.deepEqual(savedBytes(), original)
      }
      assert.equal(f.store.dispatches(f.execution.executionId).length, 0)
    } finally { f.store.close(); fs.rmSync(f.directory, { recursive: true, force: true }) }
  })
}

test('LangGraph checkpoint commits dispatch intent and resumes the saved pending review', async () => {
  const f = fixture()
  let planned = 0
  let reviewed = 0
  const State = Annotation.Root({ value: Annotation<string>(), executionTransition: Annotation<CheckpointTransition>() })
  const build = (saver: ExecutionCheckpointer) => new StateGraph(State)
    .addNode('plan', () => {
      planned++
      return { executionTransition: { transitionId: 'planned', dispatches: [{ effectId: 'effect-1', kind: 'test', payload: {}, actionId: 'action-1' }] } }
    })
    .addNode('wait', () => {
      const result = interrupt<string>('action-1')
      return { value: result, executionTransition: { transitionId: 'result', status: 'running' as const } }
    })
    .addNode('review', state => {
      reviewed++
      return { value: `reviewed:${state.value}`, executionTransition: { transitionId: 'reviewed', status: 'completed' as const } }
    })
    .addEdge(START, 'plan').addEdge('plan', 'wait').addEdge('wait', 'review').addEdge('review', END)
    .compile({ checkpointer: saver, interruptBefore: ['review'] })
  let program = build(f.saver)
  await program.invoke({ value: '' }, f.config)
  assert.deepEqual((await program.getState(f.config)).next, ['wait'])
  assert.equal(f.store.pendingDispatches().length, 1)
  f.store.acknowledgeAdmission('effect-1', 'job-1')
  f.store.acceptAction('effect-1')
  f.store.recordResult(f.execution.executionId, 'action-1', {
    eventId: 'result-1', kind: 'physical_result', actionId: 'action-1', payload: { completed: true },
  })
  await program.invoke(new Command({ resume: 'result-1' }), f.config)
  assert.deepEqual((await program.getState(f.config)).next, ['review'])
  assert.equal(reviewed, 0)
  f.store.release(f.lease)
  f.store.close()

  const reopened = new ExecutionStore(f.filename)
  const newLease = reopened.claim(f.execution.executionId, definition)
  program = build(new ExecutionCheckpointer(reopened, newLease))
  // No result is submitted again: resume the actual next checkpoint position.
  const result = await program.invoke(null, f.config)
  assert.equal(result.value, 'reviewed:result-1')
  assert.equal(planned, 1)
  assert.equal(reviewed, 1)
  assert.equal(reopened.get(f.execution.executionId).status, 'completed')
  reopened.release(newLease)
  reopened.close()
})

test('cancellation before or after admission never revives a dispatch', async () => {
  for (const admitted of [false, true]) {
    const f = fixture()
    const State = Annotation.Root({ executionTransition: Annotation<CheckpointTransition>() })
    const program = new StateGraph(State).addNode('plan', () => ({ executionTransition: {
      transitionId: 'plan', dispatches: [{ effectId: 'effect', kind: 'test', payload: {} }],
    } })).addEdge(START, 'plan').addEdge('plan', END).compile({ checkpointer: f.saver })
    await program.invoke({}, f.config)
    if (admitted) f.store.acknowledgeAdmission('effect', 'job')
    f.store.cancel(f.execution.executionId, { eventId: 'cancel', kind: 'user_cancelled', payload: {} })
    assert.equal(f.store.pendingDispatches().length, 0)
    assert.throws(() => f.store.acceptAction('effect'), /cancelled/)
    f.store.acknowledgeAdmission('effect', 'job')
    assert.equal(f.store.dispatch('effect').status, 'cancelled')
    assert.throws(() => f.store.assertDispatchable('effect'), /cancelled/)
    f.store.close()
  }
})

test('terminal work receipts retain their committed graph-return snapshot across replay', async () => {
  for (const originalGraphs of [undefined, [{ graph: 'specialist', status: 'failed', output: null }]]) {
    const f = fixture()
    try {
      await checkpoint(f, { transitionId: 'specialist', dispatches: [
        { effectId: 'specialist', kind: 'coordinator_work', payload: {} },
      ] })
      f.store.acknowledgeAdmission('specialist', 'specialist-job')
      const receipt = { state: 'failed', result: null, error: { message: 'Provider failed' } }
      const first = f.store.deliverWorkResult('specialist', 'specialist-job', receipt, originalGraphs)
      assert.equal(f.store.hasWorkResultReceipt('specialist', 'specialist-job', receipt), true)
      assert.equal(f.store.hasWorkResultReceipt('specialist', 'another-job', receipt), false)
      assert.equal(f.store.hasWorkResultReceipt('specialist', 'specialist-job', { ...receipt, state: 'completed' }), false)
      const replay = f.store.deliverWorkResult('specialist', 'specialist-job', receipt,
        [{ graph: 'specialist', status: 'failed', output: null, projectionVersion: 2 }])
      assert.deepEqual(replay, first)
      assert.equal(f.store.events(f.execution.executionId).filter(event => event.kind === 'work_result').length, 1)
      assert.throws(() => f.store.deliverWorkResult('specialist', 'specialist-job', { ...receipt, state: 'completed' }),
        /receipt reused with different content/)
    } finally { f.store.close() }
  }
})

test('resume receipts belong to their writer, including progress inside an interrupted node', async () => {
  const f = fixture()
  const State = Annotation.Root({ value: Annotation<unknown>() })
  const build = (saver: ExecutionCheckpointer) => new StateGraph(State)
    .addNode('wait', () => {
      const result = interrupt('result')
      const observation = interrupt('observation')
      return { value: [result, observation] }
    }).addEdge(START, 'wait').addEdge('wait', END).compile({ checkpointer: saver })
  try {
    await build(f.saver).invoke({ value: null }, f.config)
    f.store.settle(f.lease, 'waiting', 'robot_result')
    f.store.release(f.lease)
    const event = f.store.deliverEvent(f.execution.executionId, { eventId: 'result', kind: 'physical_result', payload: {} })
    const effectId = `${f.execution.executionId}:resume:${event.eventId}`
    f.store.acknowledgeAdmission(effectId, 'old-wake')
    f.store.acceptAction(effectId)
    const before = f.store.get(f.execution.executionId)
    const lease = f.store.claim(f.execution.executionId, definition)
    const program = build(new ExecutionCheckpointer(f.store, lease))
    await program.invoke(new Command({ resume: event.eventId }), f.config)
    f.store.settle(lease, 'waiting', 'observation')
    f.store.release(lease)
    const progressed = f.store.get(f.execution.executionId)
    assert.equal(progressed.checkpointVersion, before.checkpointVersion)
    assert.equal(progressed.lastProcessedSequence, before.lastProcessedSequence)
    assert.equal(progressed.ownerGeneration, before.ownerGeneration + 1)
    assert.equal((await program.getState(f.config)).tasks[0].interrupts[0].value, 'observation')
    const failure = { state: 'failed', error: { message: 'Earlier worker failed' } }
    f.store.deliverWorkResult(effectId, 'old-wake', failure)
    assert.equal(f.store.get(f.execution.executionId).status, 'waiting')
    assert.equal(f.store.get(f.execution.executionId).waitingReason, 'observation')
    const recorded = f.store.events(f.execution.executionId)
    f.store.deliverWorkResult(effectId, 'old-wake', failure)
    assert.deepEqual(f.store.events(f.execution.executionId), recorded)

    const next = f.store.deliverEvent(f.execution.executionId, { eventId: 'observation', kind: 'observation_received', payload: {} })
    const nextEffect = `${f.execution.executionId}:resume:${next.eventId}`
    f.store.acknowledgeAdmission(nextEffect, 'current-wake')
    f.store.acceptAction(nextEffect)
    const current = f.store.claim(f.execution.executionId, definition, undefined, undefined,
      { effectId: nextEffect, workItemId: 'current-wake' })
    assert.equal(f.store.dispatch(nextEffect).attemptGeneration, current.generation)
    f.store.release(current)
    f.store.deliverWorkResult(nextEffect, 'current-wake', failure)
    assert.equal(f.store.get(f.execution.executionId).status, 'failed', 'The actual failed writer settles its own execution')
    assert.equal(f.store.get(f.execution.executionId).waitingReason, undefined)
  } finally { f.store.close() }
})

test('interrupted and pre-migration resume receipts create one correlated recovery', async () => {
  for (const legacy of [false, true]) {
    const f = fixture()
    try {
      await checkpoint(f)
      f.store.settle(f.lease, 'waiting', 'user_or_autonomy')
      f.store.release(f.lease)
      const event = f.store.deliverEvent(f.execution.executionId, { eventId: 'wake', kind: 'autonomy_trigger', payload: {} })
      const effectId = `${f.execution.executionId}:resume:${event.eventId}`
      f.store.acknowledgeAdmission(effectId, 'interrupted-wake')
      f.store.acceptAction(effectId)
      if (legacy) f.store.db.prepare('UPDATE execution_outbox SET attempt_generation=NULL WHERE effect_id=?').run(effectId)
      const receipt = { state: legacy ? 'failed' : 'cancelled', error: { message: 'Worker stopped' } }
      f.store.deliverWorkResult(effectId, 'interrupted-wake', receipt)
      const state = f.store.get(f.execution.executionId)
      assert.equal(state.status, 'waiting')
      assert.equal(state.waitingReason, 'interrupted')
      assert.equal(state.checkpointVersion, 1)
      const recovery = f.store.pendingDispatches()
      assert.equal(recovery.length, 1)
      assert.equal(recovery[0].kind, 'graph_resume')
      assert.match(recovery[0].effectId, /:interrupted-wake$/)
      f.store.deliverWorkResult(effectId, 'interrupted-wake', receipt)
      assert.deepEqual(f.store.pendingDispatches(), recovery)
      assert.deepEqual(f.store.get(f.execution.executionId), state)
    } finally { f.store.close() }
  }
})

test('consuming a result retires queued wakes but not the runner that must still review it', async () => {
  const f = fixture()
  try {
    let config = await checkpoint(f)
    f.store.settle(f.lease, 'waiting', 'robot_result')
    f.store.release(f.lease)
    const result = f.store.deliverEvent(f.execution.executionId, { eventId: 'physical-result', kind: 'physical_result', payload: {} })
    const runner = `${f.execution.executionId}:resume:${result.eventId}`
    f.store.acknowledgeAdmission(runner, 'runner')
    f.store.acceptAction(runner)
    const observation = f.store.deliverEvent(f.execution.executionId, { eventId: 'observation', kind: 'observation_received', payload: {} })
    const queued = `${f.execution.executionId}:resume:${observation.eventId}`
    f.store.acknowledgeAdmission(queued, 'queued')
    const lease = f.store.claim(f.execution.executionId, definition, undefined, undefined, { effectId: runner, workItemId: 'runner' })
    const saver = new ExecutionCheckpointer(f.store, lease)
    config = await saver.put(config, {
      v: 4, id: randomUUID(), ts: new Date().toISOString(),
      channel_values: { executionTransition: { transitionId: 'received', processedEventIds: [result.eventId, observation.eventId] } },
      channel_versions: {}, versions_seen: {},
    }, { source: 'loop', step: 1, parents: {} })
    assert.equal(f.store.dispatch(queued).status, 'completed')
    assert.equal(f.store.dispatch(runner).status, 'accepted', 'The result checkpoint is not the end of its reviewing invocation')
    f.store.release(lease)
    f.store.close()
    const reopened = new ExecutionStore(f.filename)
    try {
      assert.equal(reopened.acceptAction(runner).status, 'accepted', 'A restarted runner still resumes its saved review')
      const next = reopened.claim(f.execution.executionId, definition, undefined, undefined, { effectId: runner, workItemId: 'runner' })
      reopened.release(next)
      reopened.deliverWorkResult(runner, 'runner', { state: 'failed', error: { message: 'Review failed after result consumption' } })
      assert.equal(reopened.get(f.execution.executionId).status, 'failed', 'A current review failure must settle even though its input was consumed')
    } finally { reopened.close() }
  } finally { if (f.store.db.open) f.store.close() }
})

test('an external child and its native subgraphs retain separate checkpoints in the parent thread', async () => {
  const f = fixture()
  const State = Annotation.Root({ value: Annotation<string>() })
  const parent = new StateGraph(State).addNode('wait', () => ({ value: interrupt<string>('child-result') }))
    .addEdge(START, 'wait').addEdge('wait', END).compile({ checkpointer: f.saver })
  await parent.invoke({ value: 'parent-objective' }, f.config)
  const before = await parent.getState(f.config)
  const childSaver = new ExecutionCheckpointer(f.store, f.lease, undefined, 'work:effect-1:graph:0')
  const nested = new StateGraph(State).addNode('nested', state => ({ value: `${state.value}:nested` }))
    .addEdge(START, 'nested').addEdge('nested', END).compile({ checkpointer: childSaver })
  const child = new StateGraph(State).addNode('call', async state => nested.invoke(state))
    .addNode('wait', () => ({ value: interrupt<string>('child-observation') }))
    .addEdge(START, 'call').addEdge('call', 'wait').addEdge('wait', END).compile({ checkpointer: childSaver })
  await child.invoke({ value: 'child-input' }, f.config)
  assert.equal((await parent.getState(f.config)).config.configurable?.checkpoint_id, before.config.configurable?.checkpoint_id)
  assert.equal((await parent.getState(f.config)).values.value, 'parent-objective')
  assert.equal((await child.getState(f.config)).values.value, 'child-input:nested')
  const namespaces = f.store.db.prepare('SELECT namespace FROM execution_heads WHERE execution_id = ?')
    .all(f.execution.executionId) as Array<{ namespace: string }>
  assert.ok(namespaces.some(row => row.namespace === ''))
  assert.ok(namespaces.some(row => row.namespace === 'work:effect-1:graph:0|'))
  assert.ok(namespaces.some(row => row.namespace.startsWith('work:effect-1:graph:0|call:')))
  const history = []
  for await (const tuple of childSaver.list(f.config, { filter: { source: 'loop' }, limit: 2 })) history.push(tuple)
  assert.equal(history.length, 2)
  assert.ok(history.every(tuple => tuple.config.configurable?.checkpoint_ns === '' && tuple.metadata?.source === 'loop'))
  f.store.release(f.lease)
  f.store.close()

  const reopened = new ExecutionStore(f.filename)
  const lease = reopened.claim(f.execution.executionId, definition)
  const resumed = new StateGraph(State).addNode('wait', () => ({ value: interrupt<string>('child-observation') }))
    .addEdge(START, 'wait').addEdge('wait', END)
    .compile({ checkpointer: new ExecutionCheckpointer(reopened, lease, undefined, 'work:effect-1:graph:0') })
  // The saved child is waiting after its successful nested call; that call is not replayed.
  assert.equal((await resumed.invoke(new Command({ resume: 'child-result' }), f.config)).value, 'child-result')
  const root = await new ExecutionCheckpointer(reopened, lease).getTuple(f.config)
  assert.equal(root?.checkpoint.id, before.config.configurable?.checkpoint_id)
  reopened.release(lease)
  reopened.close()
})

test('event identity, cursor and stale checkpoint updates are authoritative', async () => {
  const f = fixture()
  const State = Annotation.Root({ executionTransition: Annotation<CheckpointTransition>(), objective: Annotation<string>() })
  const program = new StateGraph(State).addNode('decision', state => state)
    .addEdge(START, 'decision').addEdge('decision', END).compile({ checkpointer: f.saver })
  const event = { eventId: randomUUID(), kind: 'user_steering', payload: { text: 'the new objective' } }
  assert.equal(f.store.findEvent(f.execution.executionId, event.eventId), null)
  assert.throws(() => f.store.event(f.execution.executionId, event.eventId), /Unknown execution event/)
  f.store.appendEvent(f.execution.executionId, event)
  assert.deepEqual(f.store.findEvent(f.execution.executionId, event.eventId), f.store.event(f.execution.executionId, event.eventId))
  await program.invoke({ objective: 'original', executionTransition: { transitionId: 'first', processedEventIds: [event.eventId] } }, f.config)
  const stale = (await program.getState(f.config)).config
  await program.updateState(f.config, { objective: 'newer' })
  await assert.rejects(program.updateState(stale, { objective: 'stale' }), /stale checkpoint/i)
  assert.equal((await program.getState(f.config)).values.objective, 'newer')
  assert.equal(f.store.appendEvent(f.execution.executionId, event).sequence, 1)
  assert.equal(f.store.get(f.execution.executionId).lastSequence, 1)
  assert.equal(f.store.get(f.execution.executionId).lastProcessedSequence, 1)
  assert.throws(() => f.store.appendEvent(f.execution.executionId, { ...event, payload: 'different' }), /different content/)
  f.store.close()
})

test('input admission and completion serialize without discarding accepted input or reviving audit receipts', async () => {
  const f = fixture()
  const receiver = f.store.enter('test-user', definition, 'input-receiver', {
    graph: { scheduler: { eventInputNodeId: 'receive' } }, context: {},
  })
  const receiverLease = f.store.claim(receiver.executionId, definition)
  const intent = { effectId: 'handoff', kind: 'execution_event', payload: {
    executionId: receiver.executionId, kind: 'user_steering', context: { userMessage: 'New instruction' },
  } }
  await checkpoint(f, { transitionId: 'input-handoff', dispatches: [intent] })
  f.store.deliverExecutionInput(intent.effectId)
  f.store.settle(receiverLease, 'completed')
  assert.equal(f.store.get(receiver.executionId).status, 'waiting')
  assert.equal(f.store.get(receiver.executionId).waitingReason, 'pending_input')
  const saver = new ExecutionCheckpointer(f.store, receiverLease)
  await saver.put({ configurable: { thread_id: receiver.executionId } }, {
    v: 4, id: randomUUID(), ts: new Date().toISOString(), channel_versions: {}, versions_seen: {},
    channel_values: { executionTransition: { transitionId: 'handled-input', processedEventIds: [intent.effectId] } },
  }, { source: 'loop', step: 0, parents: {} })
  f.store.settle(receiverLease, 'completed')
  assert.equal(f.store.get(receiver.executionId).status, 'completed')
  f.store.deliverExecutionInput(intent.effectId)
  assert.equal(f.store.events(receiver.executionId).length, 1, 'Repeated handoff returns its committed receipt even after completion')
  assert.throws(() => f.store.deliverEvent(receiver.executionId, {
    eventId: 'too-late', kind: 'user_steering', payload: { userMessage: 'Another instruction' },
  }), /finished before input admission/)
  assert.equal(f.store.findEvent(receiver.executionId, 'too-late'), null, 'Rejected input was never acknowledged as delivered')
  f.store.deliverEvent(receiver.executionId, { eventId: 'audit', kind: 'resume_result', payload: {} })
  assert.equal(f.store.hasPendingInput(receiver.executionId), false)
  assert.equal(f.store.get(receiver.executionId).status, 'completed', 'Audit receipts do not restart an execution')
  f.store.close()
})

test('separate writers serialize event sequences and reject stale ownership', () => {
  const f = fixture()
  const other = new ExecutionStore(f.filename)
  assert.throws(() => other.claim(f.execution.executionId, definition), /live writer/)
  for (let i = 0; i < 50; i++) {
    (i % 2 ? other : f.store).appendEvent(f.execution.executionId, { eventId: `e${i}`, kind: 'observation', payload: i })
  }
  assert.deepEqual(f.store.events(f.execution.executionId).map(e => e.sequence), Array.from({ length: 50 }, (_, i) => i + 1))
  f.store.release(f.lease)
  const takeover = other.claim(f.execution.executionId, definition)
  assert.throws(() => f.store.assertLease(f.lease), /Stale execution writer/)
  other.release(takeover)
  other.close()
  f.store.close()
})

test('resume compares the executing graph, schema and node versions', () => {
  const f = fixture()
  f.store.release(f.lease)
  for (const update of [{ graphHash: 'changed' }, { runtimeVersion: 'changed' }, { checkpointSchemaVersion: 2 }, { nodeVersions: { review: 'changed' } }]) {
    assert.throws(() => f.store.claim(f.execution.executionId, { ...definition, ...update }), /does not match/)
  }
  f.store.close()
})

test('successful output includes its channel and terminal transitions cannot revive work', async () => {
  const f = fixture()
  const saved = await checkpoint(f)
  await f.saver.putWrites(saved, [['output', 7]], 'task')
  await assert.rejects(f.saver.putWrites(saved, [['other-output', 7]], 'task'), /conflicts/)
  const terminal = await checkpoint(f, { transitionId: 'complete', status: 'completed' }, saved)
  assert.throws(() => f.store.settle(f.lease, 'waiting'), /terminal execution/)
  await assert.rejects(checkpoint(f, {
    transitionId: 'revive', status: 'running', dispatches: [{ effectId: 'late', kind: 'test', payload: {} }],
  }, terminal), /terminal execution/)
  f.store.cancel(f.execution.executionId, { eventId: 'late-cancel', kind: 'user_cancelled', payload: {} })
  assert.equal(f.store.get(f.execution.executionId).status, 'completed')
  assert.equal(f.store.pendingDispatches().length, 0)
  f.store.close()
})

test('a result consumed by a live graph settles its unneeded resume intent', async () => {
  const f = fixture()
  f.store.release(f.lease)
  const event = f.store.deliverEvent(f.execution.executionId, { eventId: 'arrived', kind: 'observation', payload: {} })
  assert.equal(f.store.pendingDispatches().length, 1)
  const lease = f.store.claim(f.execution.executionId, definition)
  const saver = new ExecutionCheckpointer(f.store, lease)
  await checkpoint({ ...f, lease, saver }, { transitionId: 'consumed', processedEventIds: [event.eventId], status: 'completed' })
  assert.equal(f.store.dispatch(`${f.execution.executionId}:resume:${event.eventId}`).status, 'completed')
  f.store.release(lease)
  assert.equal(await saver.pruneTerminal(Date.now() + 1), 1)
  f.store.close()
})

test('terminal retention honors lease expiry when a writer never releases ownership', async t => {
  for (const status of ['completed', 'failed', 'cancelled'] as const) {
    const f = fixture()
    try {
      if (status === 'cancelled') f.store.cancel(f.execution.executionId, { eventId: 'cancel', kind: 'user_cancelled', payload: {} })
      else f.store.settle(f.lease, status)
      const before = f.store.get(f.execution.executionId).leaseUntil! + 1
      assert.equal(await f.saver.pruneTerminal(before), 0, 'A live writer still owns cleanup')
      await assert.rejects(f.saver.deleteThread(f.execution.executionId), /active execution/)
      const clock = t.mock.method(Date, 'now', () => before)
      assert.throws(() => f.store.renew(f.lease), /Stale execution writer/)
      assert.equal(await f.saver.pruneTerminal(before), 1, `${status} history must not be pinned by an expired lease`)
      assert.equal(f.store.isRetired(f.execution.executionId), true)
      clock.mock.restore()
    } finally { f.store.close() }
  }
})

test('lease expiry does not retire unfinished executions or unresolved effects', async t => {
  const f = fixture()
  try {
    await checkpoint(f, { transitionId: 'unresolved', dispatches: [
      { effectId: 'action', kind: 'coordinator_work', actionId: 'motion', payload: {} },
    ] })
    f.store.acknowledgeAdmission('action', 'job')
    f.store.acceptAction('action')
    const before = f.store.get(f.execution.executionId).leaseUntil! + 1
    const clock = t.mock.method(Date, 'now', () => before)
    assert.equal(await f.saver.pruneTerminal(before + 1), 0)
    await assert.rejects(f.saver.deleteThread(f.execution.executionId), /active execution/)
    clock.mock.restore()
    f.store.cancel(f.execution.executionId, { eventId: 'cancel', kind: 'user_cancelled', payload: {} })
    t.mock.method(Date, 'now', () => before)
    assert.equal(await f.saver.pruneTerminal(before + 1), 0)
    await assert.rejects(f.saver.deleteThread(f.execution.executionId), /unresolved dispatch/)
    assert.throws(() => f.saver.assertProfileHistoryCanBeReset('test-user'), /pending execution results/)
    assert.equal(f.store.dispatch('action').status, 'accepted')
  } finally { f.store.close() }
})

test('uncertain-result correlation and retention survive separate instances', async () => {
  const f = fixture()
  await checkpoint(f, { transitionId: 'actions', dispatches: ['one', 'two'].map(id => ({
    effectId: id, kind: 'physical', actionId: id, payload: {},
  })) })
  const other = new ExecutionStore(f.filename)
  f.store.acknowledgeAdmission('one', 'job-one')
  f.store.acknowledgeAdmission('two', 'job-two')
  f.store.acceptAction('one')
  f.store.recordResult(f.execution.executionId, 'one', {
    eventId: 'lost-ack', kind: 'outcome_unknown', actionId: 'one', payload: { connectionLost: true },
  }, true)
  assert.throws(() => f.store.recordResult(f.execution.executionId, 'wrong-action', {
    eventId: 'wrong', kind: 'reconciliation', actionId: 'wrong-action', payload: { completed: true },
  }), /does not identify/)
  assert.equal(f.store.events(f.execution.executionId).length, 1)
  f.store.cancel(f.execution.executionId, { eventId: 'cancel', kind: 'user_cancelled', payload: {} })
  f.store.release(f.lease)
  await assert.rejects(f.saver.deleteThread(f.execution.executionId), /unresolved dispatch/)
  const result = { eventId: 'observed', kind: 'reconciliation', actionId: 'one', payload: { physicalResult: 'stopped' } }
  const once = f.store.recordResult(f.execution.executionId, 'one', result)
  const twice = other.recordResult(f.execution.executionId, 'one', result)
  assert.equal(once.sequence, twice.sequence)
  assert.equal(f.store.get(f.execution.executionId).status, 'cancelled', 'physical success does not complete an objective')
  assert.throws(() => other.acceptAction('two'), /cancelled/)
  other.close()
  f.store.close()
})

test('terminal failure retires undelivered local projections but protects unresolved Coordinator effects', async () => {
  const local = fixture()
  await checkpoint(local, { transitionId: 'projection', dispatches: [
    { effectId: 'buffer', kind: 'buffer_entry', payload: {} },
  ] })
  local.store.settle(local.lease, 'waiting', 'attempt_failed')
  assert.equal(local.store.dispatch('buffer').status, 'pending', 'A retry retains its pending projection')
  local.store.settle(local.lease, 'failed')
  assert.equal(local.store.dispatch('buffer').status, 'cancelled')
  local.store.release(local.lease)
  assert.equal(await local.saver.pruneTerminal(Date.now() + 1), 1)
  local.store.close()

  for (const status of ['pending', 'admitted', 'accepted', 'outcome_unknown']) {
    const f = fixture()
    await checkpoint(f, { transitionId: 'action', dispatches: [
      { effectId: 'action', kind: 'coordinator_work', payload: {}, actionId: 'motion' },
      { effectId: 'projection', kind: 'robot_status', payload: {} },
    ] })
    if (status !== 'pending') f.store.acknowledgeAdmission('action', 'job')
    if (status === 'accepted' || status === 'outcome_unknown') f.store.acceptAction('action')
    if (status === 'outcome_unknown') f.store.recordResult(f.execution.executionId, 'motion', {
      eventId: 'uncertain', kind: 'outcome_unknown', actionId: 'motion', payload: {},
    }, true)
    f.store.settle(f.lease, 'failed')
    assert.equal(f.store.dispatch('projection').status, 'cancelled')
    assert.equal(f.store.dispatch('action').status, status)
    assert.throws(() => f.store.assertDispatchable('action'), /not eligible/)
    f.store.release(f.lease)
    assert.equal(await f.saver.pruneTerminal(Date.now() + 1), 0, `${status} work still needs its receipt`)
    f.store.recordResult(f.execution.executionId, 'motion', {
      eventId: 'terminal', kind: 'physical_result', actionId: 'motion', payload: { status: 'cancelled' },
    }, false, true)
    assert.equal(f.store.get(f.execution.executionId).status, 'failed', 'A result cannot revive the failed graph')
    assert.equal(await f.saver.pruneTerminal(Date.now() + 1), 1)
    f.store.close()
  }
})

test('non-dispatch confirmation requires the exact cancelled never-started Coordinator receipt', async () => {
  const f = fixture()
  await checkpoint(f, { transitionId: 'pending', dispatches: [
    { effectId: 'work', kind: 'coordinator_work', actionId: 'motion', payload: {} },
  ] })
  const receipt = { id: 'job', state: 'cancelled' as const,
    durable: { executionId: f.execution.executionId, effectId: 'work', recovery: 'reconcile' as const } }
  assert.throws(() => f.store.confirmUndispatched('work', receipt), /not eligible/)
  f.store.settle(f.lease, 'failed')
  for (const invalid of [
    { ...receipt, durable: { ...receipt.durable, effectId: 'wrong' } },
    { ...receipt, durable: { ...receipt.durable, executionId: 'wrong' } },
    { ...receipt, state: 'completed' as const },
    { ...receipt, startedAt: new Date().toISOString() },
  ]) assert.throws(() => f.store.confirmUndispatched('work', invalid), /does not prove/)
  assert.equal(f.store.events(f.execution.executionId).length, 0)
  const once = f.store.confirmUndispatched('work', receipt)
  const twice = f.store.confirmUndispatched('work', receipt)
  assert.equal(once.sequence, twice.sequence)
  assert.equal(once.kind, 'dispatch_cancelled')
  assert.equal(f.store.events(f.execution.executionId).length, 1)
  assert.equal(f.store.dispatch('work').status, 'cancelled')
  assert.equal(f.store.dispatch('work').workItemId, receipt.id)
  assert.throws(() => f.store.confirmUndispatched('work', { ...receipt, id: 'different' }), /does not prove/)
  f.store.release(f.lease)
  assert.equal(await f.saver.pruneTerminal(Date.now() + 1), 1)
  f.store.close()
})

test('settled non-dispatch recovery requires a correlated cancelled not-sent result', async () => {
  for (const mismatch of ['none', 'action', 'work', 'feedback-action', 'outcome', 'type', 'kind']) {
    const f = fixture()
    try {
      await checkpoint(f, { transitionId: 'speech', dispatches: [
        { effectId: 'speech', kind: 'coordinator_work', actionId: 'utterance', payload: { input: { type: 'speak' } } },
      ] })
      f.store.acknowledgeAdmission('speech', 'job')
      f.store.settle(f.lease, 'failed')
      const result = f.store.appendEvent(f.execution.executionId, {
        eventId: 'work:job:not-sent', kind: mismatch === 'kind' ? 'work_result' : 'physical_result',
        actionId: mismatch === 'action' ? 'other' : 'utterance',
        workItemId: mismatch === 'work' ? 'other' : 'job',
        payload: { feedback: {
          actionId: mismatch === 'feedback-action' ? 'other' : 'utterance',
          type: mismatch === 'type' ? 'completed' : 'cancelled',
          data: { delivery: { outcome: mismatch === 'outcome' ? 'unknown' : 'not_sent' } },
        } },
      })
      f.store.db.prepare("UPDATE execution_outbox SET status='completed' WHERE effect_id='speech'").run()
      const receipt = { id: 'job', state: 'cancelled' as const,
        durable: { executionId: f.execution.executionId, effectId: 'speech', recovery: 'reconcile' as const } }
      if (mismatch === 'none') {
        assert.deepEqual(f.store.confirmUndispatched('speech', receipt), result)
        assert.throws(() => f.store.confirmUndispatched('speech', { ...receipt, startedAt: new Date().toISOString() }), /does not prove/)
        assert.throws(() => f.store.confirmUndispatched('speech', { ...receipt, id: 'other' }), /does not prove/)
      } else assert.throws(() => f.store.confirmUndispatched('speech', receipt), /not eligible/, mismatch)
      assert.equal(f.store.events(f.execution.executionId).length, 1)
      assert.equal(f.store.dispatch('speech').status, 'completed')
    } finally { f.store.close() }
  }
})

test('claimed action evidence survives terminal parents without authorizing another dispatch', async () => {
  for (const terminal of ['failed', 'cancelled'] as const) {
    const f = fixture()
    await checkpoint(f, { transitionId: 'dispatch', dispatches: [
      { effectId: 'effect', kind: 'coordinator_work', actionId: 'action', payload: {} },
    ] })
    f.store.acknowledgeAdmission('effect', 'job')
    const receipt = { id: 'job', type: 'environment_command' as const, handler: 'environment.command',
      state: 'leased' as const, username: 'test-user', input: { id: 'action', sessionId: 'body' },
      durable: { executionId: f.execution.executionId, effectId: 'effect', recovery: 'reconcile' as const },
      startedAt: new Date().toISOString(), bodyLease: { bodyId: 'body', executionId: f.execution.executionId, generation: 1 } }
    if (terminal === 'failed') f.store.settle(f.lease, 'failed')
    else f.store.cancel(f.execution.executionId, { eventId: 'cancel', kind: 'user_cancelled', payload: {} })
    assert.throws(() => f.store.acceptAction('effect'))
    assert.throws(() => f.store.assertDispatchable('effect'))
    const before = f.store.dispatch('effect').status
    for (const invalid of [
      { ...receipt, id: 'other-work' },
      { ...receipt, username: 'other-profile' },
      { ...receipt, durable: { ...receipt.durable, effectId: 'other-effect' } },
      { ...receipt, durable: { ...receipt.durable, executionId: 'other-execution' } },
      { ...receipt, input: { ...receipt.input, id: 'other-action' } },
      { ...receipt, bodyLease: { ...receipt.bodyLease, bodyId: 'other-body' } },
      { ...receipt, bodyLease: { ...receipt.bodyLease, executionId: 'other-execution' } },
      { ...receipt, bodyLease: { ...receipt.bodyLease, generation: 0 } },
      { ...receipt, startedAt: undefined },
      { ...receipt, bodyLease: undefined },
      { ...receipt, state: 'queued' as const },
    ]) {
      assert.throws(() => f.store.recordActionAcceptance('effect', invalid), /does not prove/)
      assert.throws(() => f.store.deliverActionResult(f.execution.executionId, 'action', {
        eventId: 'wrong', kind: 'physical_result', actionId: 'action', workItemId: 'job', payload: {},
      }, false, false, invalid), /does not prove/)
      assert.equal(f.store.dispatch('effect').status, before)
    }
    f.store.recordActionAcceptance('effect', receipt)
    f.store.deliverActionResult(f.execution.executionId, 'action', {
      eventId: 'uncertain', kind: 'physical_result', actionId: 'action', workItemId: 'job', payload: { status: 'outcome_unknown' },
    }, true, false, receipt)
    f.store.recordActionAcceptance('effect', receipt)
    assert.equal(f.store.dispatch('effect').status, 'outcome_unknown', 'A delayed acceptance cannot erase uncertainty')
    const result = { eventId: 'terminal', kind: 'physical_result', actionId: 'action', workItemId: 'job', payload: { status: 'completed' } }
    const once = f.store.deliverActionResult(f.execution.executionId, 'action', result, false, false, receipt)
    const twice = f.store.deliverActionResult(f.execution.executionId, 'action', result, false, false, receipt)
    assert.equal(once.sequence, twice.sequence)
    f.store.recordActionAcceptance('effect', receipt)
    assert.equal(f.store.dispatch('effect').status, 'completed', 'A delayed acceptance cannot revive completed work')
    assert.equal(f.store.get(f.execution.executionId).status, terminal)
    assert.equal(f.store.pendingDispatches().length, 0)
    assert.throws(() => f.store.deliverActionResult(f.execution.executionId, 'action', {
      ...result, payload: { status: 'different' },
    }, false, false, receipt), /different content/)
    f.store.release(f.lease)
    assert.equal(await f.saver.pruneTerminal(Date.now() + 1), 1)
    f.store.close()
  }
})

test('physical reconciliation compares the exact previous receipt and late delivery diagnostics cannot replace it', async () => {
  const f = fixture()
  await checkpoint(f, { transitionId: 'dispatch', dispatches: [
    { effectId: 'effect', kind: 'coordinator_work', actionId: 'action', payload: {} },
  ] })
  f.store.acknowledgeAdmission('effect', 'job')
  const receipt = { id: 'job', type: 'environment_command' as const, handler: 'environment.command',
    state: 'leased' as const, username: 'test-user', input: { id: 'action', sessionId: 'body' },
    durable: { executionId: f.execution.executionId, effectId: 'effect', recovery: 'reconcile' as const },
    startedAt: new Date().toISOString(), bodyLease: { bodyId: 'body', executionId: f.execution.executionId, generation: 1 } }
  const conclusion = { eventId: 'local-delivery', kind: 'physical_result', actionId: 'action', workItemId: 'job',
    payload: { status: 'failed' } }
  const original = f.store.deliverActionResult(f.execution.executionId, 'action', conclusion, false, false, receipt)
  f.store.settle(f.lease, 'failed')
  const other = new ExecutionStore(f.filename)
  try {
    const terminal = { eventId: 'adapter-terminal', kind: 'physical_result', actionId: 'action', workItemId: 'job',
      parentEventId: original.eventId, payload: { status: 'cancelled' } }
    assert.throws(() => other.deliverActionResult(f.execution.executionId, 'action', terminal, false, false, receipt), /not waiting/)
    for (const evidence of [{ reconcilesEventId: 'different-event' }, { deliveryOnly: true }, {}]) {
      assert.throws(() => other.deliverActionResult(f.execution.executionId, 'action', terminal, false, false, receipt, evidence))
    }
    assert.throws(() => other.deliverActionResult(f.execution.executionId, 'action', {
      ...terminal, parentEventId: 'different-event',
    }, false, false, receipt, { reconcilesEventId: original.eventId }), /does not match/)
    assert.throws(() => other.deliverActionResult(f.execution.executionId, 'action', terminal, false, false,
      { ...receipt, id: 'different-work' }, { reconcilesEventId: original.eventId }), /does not prove/)
    const committed = f.store.deliverActionResult(f.execution.executionId, 'action', terminal, false, false,
      receipt, { reconcilesEventId: original.eventId })
    assert.equal(other.deliverActionResult(f.execution.executionId, 'action', terminal, false, false,
      receipt, { reconcilesEventId: original.eventId }).sequence, committed.sequence)
    assert.throws(() => other.deliverActionResult(f.execution.executionId, 'action', {
      ...terminal, eventId: 'racing-terminal', payload: { status: 'completed' },
    }, false, false, receipt, { reconcilesEventId: original.eventId }), /does not match/)
    assert.throws(() => other.deliverActionResult(f.execution.executionId, 'action', {
      ...terminal, payload: { status: 'completed' },
    }, false, false, receipt, { reconcilesEventId: original.eventId }), /different content/)
    const diagnostic = { eventId: 'late-delivery', kind: 'delivery_result', actionId: 'action', workItemId: 'job',
      payload: { status: 'outcome_unknown' } }
    const delivery = other.deliverActionResult(f.execution.executionId, 'action', diagnostic, true, false,
      receipt, { deliveryOnly: true })
    assert.equal(other.deliverActionResult(f.execution.executionId, 'action', diagnostic, true, false,
      receipt, { deliveryOnly: true }).sequence, delivery.sequence)
    assert.deepEqual(other.event(f.execution.executionId, original.eventId), original)
    assert.deepEqual(other.event(f.execution.executionId, committed.eventId), committed)
    assert.equal(other.dispatch('effect').status, 'completed')
    assert.equal(other.get(f.execution.executionId).status, 'failed')
    assert.equal(other.pendingDispatches().length, 0)
    assert.throws(() => other.acceptAction('effect'))
  } finally { other.close(); f.store.release(f.lease); f.store.close() }
})

test('evidence is referenced once, rejected writes add no blobs, and retention protects active work', async () => {
  const f = fixture()
  const image = `data:image/jpeg;base64,${'A'.repeat(32_768)}`
  const State = Annotation.Root({ image: Annotation<string>(), executionTransition: Annotation<CheckpointTransition>() })
  const program = new StateGraph(State).addNode('step', state => state)
    .addEdge(START, 'step').addEdge('step', END).compile({ checkpointer: f.saver })
  await program.invoke({ image }, f.config)
  const stale = (await program.getState(f.config)).config
  await program.updateState(f.config, { image })
  const blobs = () => (f.store.db.prepare('SELECT count(*) AS n FROM execution_blobs').get() as any).n
  assert.equal(blobs(), 1)
  await assert.rejects(program.updateState(stale, { image: image + 'changed' }), /stale checkpoint/i)
  assert.equal(blobs(), 1, 'rejected checkpoint must not persist new evidence')
  assert.equal((await program.getState(f.config)).values.image, image)
  const literal = '\u0000mh-blob:literal-user-data'
  assert.deepEqual(f.store.decodeDocument(f.store.encodeDocument(f.execution.executionId, { literal })), { literal })
  await assert.rejects(f.saver.deleteThread(f.execution.executionId), /active execution/)
  await program.updateState(f.config, { executionTransition: { transitionId: 'done', status: 'completed' } })
  f.store.release(f.lease)
  const active = f.store.create('test-user', definition)
  assert.equal(await f.saver.pruneTerminal(Date.now() + 1), 1)
  assert.equal(f.store.get(active.executionId).status, 'running')
  assert.equal(blobs(), 0)
  f.store.close()
})

test('staging repeated evidence avoids duplicate encoding without caching later mutations', () => {
  const evidence = 'camera evidence '.repeat(1_000)
  let encodes = 0
  const store = new ExecutionStore(':memory:', {
    encode(value) { if (value === evidence) encodes++; return JSON.stringify(value) },
    decode: JSON.parse,
  })
  try {
    const execution = store.create('test-user', definition)
    const observation = { evidence, timestamp: '2026-01-01T00:00:00.000Z' }
    const value = { first: observation, second: observation, other: { evidence } }
    const first = store.encodeDocument(execution.executionId, value)
    assert.equal(encodes, 1, 'The same large evidence is encoded once per document')
    observation.timestamp = '2026-01-01T00:00:01.000Z'
    const next = store.encodeDocument(execution.executionId, value)
    assert.equal(store.decodeDocument(first).first.timestamp, '2026-01-01T00:00:00.000Z')
    assert.deepEqual(store.decodeDocument(next), value, 'A later checkpoint must see the changed observation')
    assert.equal(encodes, 2, 'Memoization must not survive a staging call')
  } finally { store.close() }
})

test('content-addressed blobs hash the codec-encoded representation so property order changes do not collide', () => {
  const store = new ExecutionStore(':memory:', { encode: JSON.stringify, decode: JSON.parse })
  try {
    const execution = store.create('test-user', definition)
    const padding = 'schema description '.repeat(260)
    const olderSchema = { properties: { continuous: { type: 'boolean' }, gait: { type: 'string' }, lateral: { type: 'number', description: padding } } }
    const newerSchema = { properties: { gait: { type: 'string' }, continuous: { type: 'boolean' }, lateral: { type: 'number', description: padding } } }
    const first = store.encodeDocument(execution.executionId, olderSchema)
    const second = store.encodeDocument(execution.executionId, newerSchema)
    assert.notEqual(first, second)
    assert.deepEqual(Object.keys(store.decodeDocument(first).properties), ['continuous', 'gait', 'lateral'])
    assert.deepEqual(Object.keys(store.decodeDocument(second).properties), ['gait', 'continuous', 'lateral'])
  } finally { store.close() }
})

test('checkpoint field projection resolves references without expanding unrelated evidence', () => {
  const unrelated = 'unrelated retained camera bytes '.repeat(10_000)
  let unrelatedReads = 0
  const store = new ExecutionStore(':memory:', {
    encode: JSON.stringify,
    decode(value) { const result = JSON.parse(value); if (result === unrelated) unrelatedReads++; return result },
  })
  try {
    const execution = store.create('test-user', definition)
    const context = { activeTaskSessionId: 'selected-body', activeProgram: { steps: [{ kind: 'action', action: { type: 'requestMotion', description: 'bow' } }] }, unrelated }
    const document = { json: { channel_values: { contextSnapshot: context, modelOutput: { unrelated } } } }
    const encoded = store.encodeDocument(execution.executionId, document)
    assert.equal(store.decodeDocument(encoded, ['json', 'channel_values', 'contextSnapshot', 'activeTaskSessionId']), 'selected-body')
    assert.deepEqual(store.decodeDocument(encoded, ['json', 'channel_values', 'contextSnapshot', 'activeProgram']), context.activeProgram)
    assert.equal(store.decodeDocument(encoded, ['json', 'channel_values', 'missing', 'nested']), undefined)
    assert.equal(unrelatedReads, 0, 'Reading status facts must not load unrelated model or camera blobs')
    assert.deepEqual(store.decodeDocument(encoded), document, 'The full original evidence remains available')
    assert.ok(unrelatedReads > 0)
  } finally { store.close() }
})

test('structured node outputs are shared across checkpoints without losing active execution evidence', async () => {
  const f = fixture()
  const output = { records: Array.from({ length: 24 }, (_, index) => ({ index, detail: 'verified detail '.repeat(30) })) }
  const value = { nodes: Array.from({ length: 20 }, (_, index) => ({ index, output })) }
  const other = f.store.create('test-user', definition)
  const encoded = f.store.encodeDocument(f.execution.executionId, value)
  const bytes = () => (f.store.db.prepare('SELECT sum(length(value)) AS bytes FROM execution_blobs').get() as any).bytes
  const storedOnce = bytes()
  const duplicate = f.store.encodeDocument(other.executionId, value)
  assert.equal(bytes(), storedOnce, 'Unchanged structured values are stored once, even across executions')
  assert.ok(encoded.length + storedOnce < JSON.stringify(value).length / 5, 'Checkpoint storage must not repeat every large node output')
  assert.deepEqual(f.store.decodeDocument(encoded), value)
  const decoded = f.store.decodeDocument(duplicate)
  decoded.nodes[0].output.records[0].detail = 'local mutation'
  assert.equal(decoded.nodes[1].output.records[0].detail, output.records[0].detail, 'Decoding retains ordinary independent JSON object values')
  f.store.settle(f.lease, 'completed')
  f.store.release(f.lease)
  assert.equal(await f.saver.pruneTerminal(Date.now() + 1), 1)
  assert.deepEqual(f.store.decodeDocument(duplicate), value, 'Retiring one execution cannot remove another execution\'s references')
  assert.equal(bytes(), storedOnce)
  f.store.close()
})
test('visual history retains correlated evidence across executions, restart, replay and terminal cleanup', async () => {
  const f = fixture()
  const sourceId = f.execution.executionId
  const frames = ['before', 'after'].map((id, index) => ({
    id, timestamp: `2026-01-01T00:00:0${index}.000Z`, dataUrl: `data:image/jpeg;base64,${'A'.repeat(5000)}`,
    metadata: { actionId: index ? 'action-after' : 'action-before' },
  }))
  const record: VisualObservationRecord = {
    observationId: `${sourceId}:save:visual-observation`, executionId: sourceId, occurrenceId: `${sourceId}:save`,
    environmentId: 'fixture-robot', adapter: 'fixture-adapter', interpretedAt: '2026-01-01T00:00:02.000Z',
    robotId: 'body-1', sessionId: 'source-session',
    summary: 'A small object is visible beside the chair. '.repeat(120).trim(), changes: 'The object is now closer to the center.',
    uncertainties: ['Its identity is uncertain.'], frameIds: frames.map(frame => frame.id),
    frames: frames.map(frame => ({ id: frame.id, timestamp: frame.timestamp, actionId: frame.metadata.actionId })),
  }
  const transition: CheckpointTransition = { transitionId: 'save-observation', frames, observations: [record] }
  let sourceConfig = await checkpoint(f, transition)
  sourceConfig = await checkpoint(f, transition, sourceConfig)
  const query = { environmentId: record.environmentId, adapter: record.adapter, robotId: record.robotId, sessionId: 'new-session', limit: 5 }
  assert.deepEqual(f.store.observationHistory(sourceId, query), [record], 'Replay does not duplicate the observation')
  assert.equal(f.store.task(sourceId), null, 'An observation does not require or create a task')
  assert.equal(f.store.dispatches(sourceId).length, 0, 'Saving evidence does not dispatch work or speech')
  assert.deepEqual(f.store.observationHistory(sourceId, { ...query, environmentId: 'other-robot' }), [])
  assert.deepEqual(f.store.observationHistory(sourceId, { ...query, robotId: 'other-body' }), [], 'Bodies in the same room remain separate')
  assert.deepEqual(f.store.observationHistory(sourceId, { ...query, robotId: null }), [], 'An unidentified body cannot claim another robot history')
  const anotherProfile = f.store.create('other-user', definition)
  assert.deepEqual(f.store.observationHistory(anotherProfile.executionId, query), [])
  assert.throws(() => f.store.observationFrames(anotherProfile.executionId, record), /profile/)
  await assert.rejects(checkpoint(f, { transitionId: 'changed-interpretation', observations: [{ ...record, summary: 'Invented replacement' }] }, sourceConfig), /identity reused/)
  await assert.rejects(checkpoint(f, { transitionId: 'wrong-image', observations: [{ ...record,
    observationId: `${sourceId}:other:visual-observation`, occurrenceId: `${sourceId}:other`, frameIds: ['unseen-image'] }] }, sourceConfig), /source image/)

  const reader = f.store.create('test-user', definition)
  const lease = f.store.claim(reader.executionId, definition)
  const saver = new ExecutionCheckpointer(f.store, lease)
  const readerFixture = { ...f, execution: reader, lease, saver, config: { configurable: { thread_id: reader.executionId }, durability: 'sync' as const } }
  const selected = f.store.readObservationHistory(reader.executionId, query)
  await checkpoint(f, { transitionId: 'finish-source', status: 'completed' }, sourceConfig)
  f.store.release(f.lease)
  await f.saver.deleteThread(sourceId)
  // Cleanup may race the interval between the reader's node output and checkpoint.
  const readerConfig = await checkpoint(readerFixture, { transitionId: 'load-history', status: 'waiting',
    frames: selected.frames, retainedObservations: selected.observations })
  assert.deepEqual(f.store.observationHistory(reader.executionId, query), [record])
  assert.deepEqual(f.store.observationFrames(reader.executionId, record), frames)
  assert.deepEqual(f.store.frame(reader.executionId, 'before'), frames[0])
  assert.deepEqual(f.store.frame(reader.executionId, 'after'), frames[1])
  await assert.rejects(saver.deleteThread(reader.executionId), /active execution/)
  f.store.release(lease)
  f.store.close()

  const reopened = new ExecutionStore(f.filename)
  const resumedLease = reopened.claim(reader.executionId, definition)
  const resumedSaver = new ExecutionCheckpointer(reopened, resumedLease)
  assert.deepEqual(reopened.observationHistory(reader.executionId, query), [record])
  assert.deepEqual(reopened.observationFrames(reader.executionId, record), frames)
  await checkpoint({ ...readerFixture, store: reopened, lease: resumedLease, saver: resumedSaver },
    { transitionId: 'finish-reader', status: 'completed' }, readerConfig)
  reopened.release(resumedLease)
  await resumedSaver.deleteThread(reader.executionId)
  assert.equal((reopened.db.prepare('SELECT COUNT(*) AS n FROM execution_observations').get() as { n: number }).n, 0)
  assert.equal((reopened.db.prepare('SELECT COUNT(*) AS n FROM execution_blobs').get() as { n: number }).n, 0)
  reopened.close()
  fs.rmSync(f.directory, { recursive: true, force: true })
})

for (const boundary of ['checkpoint', 'pending writes'] as const) {
  test(`${boundary} commit admits ready feedback before continuing graph work`, async () => {
    const f = fixture()
    try {
      const config = await checkpoint(f)
      let feedbackTurn: { inTransaction: boolean; committed: boolean } | undefined
      setImmediate(() => {
        feedbackTurn = { inTransaction: f.store.db.inTransaction, committed: boundary === 'checkpoint'
          ? f.store.dispatches(f.execution.executionId).some(item => item.effectId === 'owned-action')
          : !!f.store.db.prepare('SELECT 1 FROM writes WHERE task_id = ?').get('completed-node') }
      })
      if (boundary === 'checkpoint') {
        await checkpoint(f, { transitionId: 'owned-transition', dispatches: [
          { effectId: 'owned-action', kind: 'coordinator_work', payload: { handler: 'fixture' } },
        ] }, config)
      } else await f.saver.putWrites(config, [['result', { actionId: 'original', status: 'completed' }]], 'completed-node')
      assert.deepEqual(feedbackTurn, { inTransaction: false, committed: true },
        'Ready feedback must get an event-loop turn after atomic commit, before the next graph continuation')
    } finally {
      // Drain the test callback even on the pre-fix failing implementation.
      await new Promise(resolve => setImmediate(resolve))
      f.store.close(); fs.rmSync(f.directory, { recursive: true, force: true })
    }
  })
}

test('admitted independent work can finish after its parent turn without reopening that turn', async () => {
  const f = fixture()
  try {
    await checkpoint(f, { transitionId: 'tool-handoff', dispatches: [{ effectId: 'tool-effect', kind: 'coordinator_work',
      payload: { executionScope: 'independent', type: 'big_brother_escalation', handler: 'environment.tools', input: {} } }] })
    f.store.settle(f.lease, 'completed')
    assert.equal(f.store.get(f.execution.executionId).status, 'waiting', 'Unadmitted work must remain recoverable')
    f.store.acknowledgeAdmission('tool-effect', 'tool-task')
    f.store.settle(f.lease, 'completed')
    assert.equal(f.store.get(f.execution.executionId).status, 'completed')
    assert.equal(f.store.acceptAction('tool-effect').status, 'accepted')
    f.store.deliverWorkResult('tool-effect', 'tool-task', { state: 'completed', result: { output: 'A sourced result.' } })
    assert.equal(f.store.get(f.execution.executionId).status, 'completed')
    assert.equal(f.store.pendingDispatches().filter(e => e.kind === 'graph_resume').length, 0)
    assert.equal(f.store.dispatch('tool-effect').status, 'completed')
  } finally { f.store.close() }
})

test('delivery settlement preserves unfinished root work, new inputs, and uncertain physical motion', async () => {
  for (const scenario of ['unfinished', 'new-input', 'physical-unknown', 'finished']) {
    const f = fixture()
    const effectId = 'delivery-effect'
    try {
      await f.saver.put(f.config, { v: 4, id: randomUUID(), ts: new Date().toISOString(),
        channel_values: { queue: scenario === 'unfinished' ? ['next'] : [],
          executionTransition: { transitionId: 'display', dispatches: [{ effectId, kind: 'coordinator_work', actionId: 'action',
            payload: { type: 'environment_command', input: { type: scenario === 'physical-unknown' ? 'move' : 'faceExpression' } } }] } },
        channel_versions: {}, versions_seen: {},
      }, { source: 'loop', step: 0, parents: {} })
      f.store.acknowledgeAdmission(effectId, 'receipt')
      f.store.acceptAction(effectId)
      f.store.settle(f.lease, 'completed')
      f.store.release(f.lease)
      if (scenario === 'new-input') f.store.deliverEvent(f.execution.executionId,
        { eventId: 'new-input', kind: 'user_steering', payload: { message: 'New request' } })
      if (scenario === 'physical-unknown') f.store.deliverActionResult(f.execution.executionId, 'action',
        { eventId: 'motion-unknown', kind: 'physical_result', actionId: 'action', payload: { status: 'outcome_unknown' } }, true)
      else f.store.deliverWorkResult(effectId, 'receipt', { state: 'failed', error: { code: 'outcome_unknown' } })
      f.store.settleEffectDelivery(f.execution.executionId)
      assert.equal(f.store.get(f.execution.executionId).status, scenario === 'finished' ? 'completed' : 'waiting', scenario)
      if (scenario === 'physical-unknown') assert.equal(f.store.dispatch(effectId).status, 'outcome_unknown')
      if (scenario === 'new-input') assert.equal(f.store.hasPendingInput(f.execution.executionId), true)
    } finally { f.store.close() }
  }
})


test('parent and finite child writers own separate heads within one execution', () => {
  const { store, execution, lease } = fixture()
  try {
    const child = store.claimGraph(execution.executionId, 'work:speech:graph:0', definition)
    const sibling = store.claimGraph(execution.executionId, 'work:speech:graph:1', definition)
    store.assertLease(lease)
    store.assertLease(child)
    store.assertLease(sibling)
    assert.throws(() => store.claim(execution.executionId, definition), /live writer/)
    assert.throws(() => store.claimGraph(execution.executionId, child.invocationId!, definition), /live writer/)
    store.renew(child)
    store.release(child)
    const replacement = store.claimGraph(execution.executionId, child.invocationId!, definition)
    assert.throws(() => store.assertLease(child), /Stale execution writer/)
    store.release(child)
    store.assertLease(replacement)
    store.assertLease(lease)
    store.assertLease(sibling)
    store.release(replacement)
    assert.throws(() => store.claimGraph(execution.executionId, child.invocationId!, { ...definition, graphHash: 'changed' }), /child graph/)
    store.release(lease)
    assert.equal(store.summaries('test-user')[0].liveWriter, true, 'Queue still sees the child writer')
    store.cancel(execution.executionId, { eventId: 'cancel', kind: 'user_cancelled', payload: {} })
    const saver = new ExecutionCheckpointer(store, sibling)
    assert.throws(() => saver.resetProfileHistory('test-user'), /active worker/)
    store.release(sibling)
    assert.equal(store.hasLiveWriter(execution.executionId), false)
    assert.throws(() => store.claimGraph(execution.executionId, 'work:speech:graph:2', definition), /cancelled/)
    assert.throws(() => store.db.transaction(() => store.commitTransition(execution.executionId, 'cancelled-chunk', {
      transitionId: 'cancelled-chunk', dispatches: [{ effectId: 'late-speech', kind: 'coordinator_work', payload: {} }],
    }))(), /terminal execution/)
  } finally { store.close() }
})

test('child writer ownership migrates existing graph records and recovers expired writers', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-child-writer-'))
  const filename = path.join(directory, 'execution.sqlite')
  let store = new ExecutionStore(filename)
  try {
    const execution = store.create('test-user', definition)
    const lease = store.claim(execution.executionId, definition)
    store.pinGraph(lease, 'saved-child', definition)
    store.release(lease)
    store.db.exec('ALTER TABLE execution_graphs DROP COLUMN owner; ALTER TABLE execution_graphs DROP COLUMN owner_generation; ALTER TABLE execution_graphs DROP COLUMN lease_until; PRAGMA user_version=0')
    store.close()
    store = new ExecutionStore(filename)
    const expired = store.claimGraph(execution.executionId, 'saved-child', definition, randomUUID(), -1)
    const recovered = store.claimGraph(execution.executionId, 'saved-child', definition, randomUUID())
    assert.throws(() => store.assertLease(expired), /Stale execution writer/)
    store.release(expired)
    store.assertLease(recovered)
    assert.equal(store.get(execution.executionId).owner, null)
    assert.equal(store.get(execution.executionId).ownerGeneration, 1, 'Child recovery does not replace parent ownership')
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }) }
})

test('child graph snapshots survive reopen and preserve legacy definition-only admissions', () => {
  const f = fixture()
  const graph = { name: 'saved-child', nodes: [], edges: [], format: 'svelte-flow', version: '1.0',
    scheduler: { version: 1, activation: 'demand', skippedState: 'explicit', sideEffectOrder: 'serial-topological', maxLoopIterations: 5 } } as const
  const edited = { ...graph, name: 'edited-child' }
  try {
    f.store.pinGraph(f.lease, 'saved', definition, graph as any)
    f.store.pinGraph(f.lease, 'legacy', definition)
    f.store.pinGraph(f.lease, 'legacy', definition, graph as any)
    assert.equal(f.store.graphSnapshot(f.execution.executionId, 'legacy'), null, 'No implicit legacy migration')
    f.store.release(f.lease)
    const child = f.store.claimGraph(f.execution.executionId, 'worker', definition, undefined, undefined, graph as any)
    f.store.release(child)
    f.store.close()
    const reopened = new ExecutionStore(f.filename)
    try {
      assert.deepEqual(reopened.graphSnapshot(f.execution.executionId, 'saved'), graph)
      assert.deepEqual(reopened.graphSnapshot(f.execution.executionId, 'worker'), graph)
      const retry = reopened.claimGraph(f.execution.executionId, 'worker', definition, undefined, undefined, edited as any)
      assert.deepEqual(reopened.graphSnapshot(f.execution.executionId, 'worker'), graph, 'Retry cannot replace the admitted graph')
      reopened.release(retry)
      assert.throws(() => reopened.claimGraph(f.execution.executionId, 'legacy', { ...definition, graphHash: 'changed' }), /does not match/)
      assert.equal(reopened.graphSnapshot(f.execution.executionId, 'legacy'), null)
    } finally { reopened.close() }
  } finally { if (f.store.db.open) f.store.close(); fs.rmSync(f.directory, { recursive: true, force: true }) }
})

test('latest execution readers decode only consumed records and lookup preserves missing identity', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-latest-reader-'))
  const filename = path.join(directory, 'execution.sqlite')
  let decoded = 0
  const codec = { encode: JSON.stringify, decode: (value: string) => { decoded++; return JSON.parse(value) } }
  const store = new ExecutionStore(filename, codec)
  try {
    const older = store.create('fixture', { ...definition, graphHash: 'latest-older' })
    const latest = store.create('fixture', { ...definition, graphHash: 'latest-newest' })
    store.db.prepare('UPDATE executions SET created_at=1 WHERE execution_id=?').run(older.executionId)
    store.db.prepare('UPDATE executions SET created_at=2 WHERE execution_id=?').run(latest.executionId)

    decoded = 0
    for (const record of store.iterate('fixture', true)) { assert.equal(record.executionId, latest.executionId); break }
    assert.equal(decoded, 0, 'Warm definitionDecodeCache avoids redundant decodes on the existing store')

    const coldStore = new ExecutionStore(filename, codec)
    try {
      decoded = 0
      for (const record of coldStore.iterate('fixture', true)) { assert.equal(record.executionId, latest.executionId); break }
      assert.equal(decoded, 1, 'Cold iterate decodes only the consumed latest record')
      assert.equal(coldStore.find('not-retained'), null)
      assert.throws(() => coldStore.get('not-retained'), /Unknown execution not-retained/)
      assert.deepEqual(coldStore.list('fixture').map(record => record.executionId), [older.executionId, latest.executionId])
      assert.equal(decoded, 2, 'Listing decodes only the previously uncached older record')
    } finally { coldStore.close() }
  } finally { store.close(); fs.rmSync(directory, { recursive: true, force: true }) }
})


test('opening an initialized execution store for reading does not claim the database writer lock', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-store-reader-'))
  const filename = path.join(directory, 'execution.sqlite')
  const writer = new ExecutionStore(filename)
  const execution = writer.create('read-owner', definition)
  let reader: ExecutionStore | undefined
  try {
    writer.db.exec('BEGIN IMMEDIATE')
    const ordinary = new Database(filename, { readonly: true, timeout: 0 })
    try {
      assert.equal((ordinary.prepare('SELECT username FROM executions WHERE execution_id=?').get(execution.executionId) as { username: string }).username, 'read-owner')
    } finally { ordinary.close() }
    reader = new ExecutionStore(filename)
    assert.equal(reader.get(execution.executionId).username, 'read-owner')
    assert.equal(writer.db.inTransaction, true, "Opening a reader cannot release another connection's writer")
  } finally {
    reader?.close()
    if (writer.db.inTransaction) writer.db.exec('ROLLBACK')
    writer.close()
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('unawaited display feedback and exhausted effect_delivery executions do not enqueue spurious graph_resume dispatches', () => {
  const store = new ExecutionStore(':memory:')
  try {
    // 1. In-flight graph with background/release faceExpression dispatches: no resume on accept/observation/result.
    const inFlight = store.create('test-user', definition)
    const lease = store.claim(inFlight.executionId, definition)
    store.db.transaction(() => {
      store.commitTransition(inFlight.executionId, 'cp-1', {
        transitionId: 'tx-bg',
        status: 'waiting',
        dispatches: [
          {
            effectId: `${inFlight.executionId}:thinking-out`,
            kind: 'coordinator_work',
            actionId: 'action-bg',
            payload: { type: 'environment_command', input: { type: 'faceExpression', displayBackground: true } },
          },
          {
            effectId: `${inFlight.executionId}:release-out`,
            kind: 'coordinator_work',
            actionId: 'action-rel',
            payload: { type: 'environment_command', input: { type: 'faceExpression', displayRelease: true } },
          },
          {
            effectId: `${inFlight.executionId}:planned-face`,
            kind: 'coordinator_work',
            actionId: 'action-planned',
            payload: { type: 'environment_command', input: { type: 'faceExpression', displayBackground: false } },
          },
        ],
      })
    }).immediate()
    store.release(lease)

    store.acknowledgeAdmission(`${inFlight.executionId}:thinking-out`, 'work-bg')
    store.acceptAction(`${inFlight.executionId}:thinking-out`)
    store.deliverEvent(inFlight.executionId, {
      eventId: 'accept-bg', kind: 'action_accepted', actionId: 'action-bg', workItemId: 'work-bg', payload: {},
    })
    store.deliverEvent(inFlight.executionId, {
      eventId: 'obs-bg', kind: 'observation_received', actionId: 'action-bg', workItemId: 'work-bg', payload: {},
    })
    store.deliverActionResult(inFlight.executionId, 'action-bg', {
      eventId: 'phys-bg', kind: 'physical_result', actionId: 'action-bg', workItemId: 'work-bg', payload: { ok: true },
    })
    store.deliverWorkResult(`${inFlight.executionId}:thinking-out`, 'work-bg', { state: 'completed' })

    store.acknowledgeAdmission(`${inFlight.executionId}:release-out`, 'work-rel')
    store.acceptAction(`${inFlight.executionId}:release-out`)
    store.deliverEvent(inFlight.executionId, {
      eventId: 'accept-rel', kind: 'action_accepted', actionId: 'action-rel', workItemId: 'work-rel', payload: {},
    })
    store.deliverWorkResult(`${inFlight.executionId}:release-out`, 'work-rel', { state: 'completed' })

    assert.equal(
      store.dispatches(inFlight.executionId).filter(d => d.kind === 'graph_resume').length,
      0,
      'Unawaited background/release faceExpression lifecycle must not enqueue graph_resume',
    )

    // Explicit planned faceExpression (displayBackground: false) while graph is awaiting interrupt STILL resumes.
    store.acknowledgeAdmission(`${inFlight.executionId}:planned-face`, 'work-planned')
    store.deliverEvent(inFlight.executionId, {
      eventId: 'accept-planned', kind: 'action_accepted', actionId: 'action-planned', workItemId: 'work-planned', payload: {},
    })
    assert.equal(
      store.dispatches(inFlight.executionId).filter(d => d.kind === 'graph_resume').length,
      1,
      'Explicit planned faceExpression must still schedule graph_resume when graph is not in finishedEffectDelivery',
    )

    // 2. Exhausted graph waiting only on effect_delivery (empty queue) skips resume on action_accepted / observation_received.
    const f = fixture()
    try {
      const doneExec = f.execution
      f.store.db.transaction(() => {
        const emptyCp = f.store.encodeDocument(doneExec.executionId, { type: 'json', json: { channel_values: { queue: [] } } })
        f.store.stmt(`INSERT INTO checkpoints (thread_id, checkpoint_ns, checkpoint_id, type, checkpoint, metadata)
          VALUES (?, '', 'cp-done', 'metahuman-v1', ?, ?)`).run(doneExec.executionId, Buffer.from(emptyCp), Buffer.from(emptyCp))
        f.store.stmt("INSERT INTO execution_heads VALUES (?, '', 'cp-done')").run(doneExec.executionId)
        f.store.commitTransition(doneExec.executionId, 'cp-done', {
          transitionId: 'tx-done',
          status: 'waiting',
          dispatches: [{
            effectId: `${doneExec.executionId}:fb`,
            kind: 'coordinator_work',
            actionId: 'action-fb',
            payload: { type: 'environment_command', input: { type: 'faceExpression', displayBackground: false } },
          }],
        })
      }).immediate()
      f.store.settle(f.lease, 'waiting', 'effect_delivery')
      f.store.release(f.lease)
      f.store.acknowledgeAdmission(`${doneExec.executionId}:fb`, 'work-fb')
      f.store.deliverEvent(doneExec.executionId, {
        eventId: 'accept-fb', kind: 'action_accepted', actionId: 'action-fb', workItemId: 'work-fb', payload: {},
      })
      f.store.deliverEvent(doneExec.executionId, {
        eventId: 'obs-fb', kind: 'observation_received', actionId: 'action-fb', workItemId: 'work-fb', payload: {},
      })
      assert.equal(
        f.store.dispatches(doneExec.executionId).filter(d => d.kind === 'graph_resume').length,
        0,
        'action_accepted and observation_received must not wake an exhausted effect_delivery graph',
      )
    } finally {
      f.store.close()
      fs.rmSync(f.directory, { recursive: true, force: true })
    }
  } finally { store.close() }
})

test('canonicalJSON preserves localeCompare key order and JsonPlus serde roundtrips special values', async () => {
  // '_' sorts before 'a' under localeCompare but after 'B' and before 'a' differently in ASCII/UTF-16.
  const keys = ['_z', 'a', 'B', 'm', 'A']
  const expectedOrder = keys.slice().sort((a, b) => a.localeCompare(b))
  const sample = Object.fromEntries(keys.map((k, idx) => [k, idx]))
  const expectedJson = `{${expectedOrder.map(k => `${JSON.stringify(k)}:${sample[k]}`).join(',')}}`
  assert.equal(canonicalJSON(sample), expectedJson)
  assert.equal(canonicalJSON(sample), expectedJson, 'cached key order must stay consistent')

  const f = fixture()
  try {
    const complex = {
      undef: undefined,
      arr: [1, undefined, 'x'],
      set: new Set(['alpha', 'beta']),
      map: new Map([['k1', 42], ['k2', 99]]),
      regex: /hello\s+world/gi,
      err: new Error('synthetic error'),
      bytes: new Uint8Array([1, 2, 255]),
      nested: { safe: true },
    }
    const [type, encoded] = await f.saver.serde.dumpsTyped(complex)
    assert.equal(type, 'metahuman-v1')
    const restored = await f.saver.serde.loadsTyped(type, encoded)
    assert.equal('undef' in restored, true)
    assert.equal(restored.undef, undefined)
    assert.deepEqual(restored.arr, [1, undefined, 'x'])
    assert.deepEqual([...restored.set], ['alpha', 'beta'])
    assert.deepEqual([...restored.map.entries()], [['k1', 42], ['k2', 99]])
    assert.equal(restored.regex instanceof RegExp, true)
    assert.equal(restored.regex.source, complex.regex.source)
    assert.equal(restored.regex.flags, complex.regex.flags)
    assert.equal(restored.err instanceof Error, true)
    assert.equal(restored.err.message, 'synthetic error')
    assert.deepEqual(restored.bytes, new Uint8Array([1, 2, 255]))
  } finally {
    f.store.close()
    fs.rmSync(f.directory, { recursive: true, force: true })
  }
})

test('user_or_autonomy waits settle to idle across admitted and delayed unawaited display dispatches while awaited effects stay waiting', async () => {
  const store = new ExecutionStore(':memory:')
  try {
    // 1. Admitted displayRelease / displayBackground at settle() projects idle immediately without blocking dispatch completion.
    const immediate = store.enter('test-user', definition, 'turn-immediate', { context: { userMessage: 'Ask me' } })
    const lease1 = store.claim(immediate.executionId, definition)
    store.db.transaction(() => {
      store.commitTransition(immediate.executionId, 'cp-imm', {
        transitionId: 'tx-imm',
        status: 'waiting',
        dispatches: [
          {
            effectId: `${immediate.executionId}:thinking-off`,
            kind: 'coordinator_work',
            actionId: 'rel-1',
            payload: { type: 'environment_command', input: { type: 'faceExpression', displayRelease: true } },
          },
          {
            effectId: `${immediate.executionId}:thinking-bg`,
            kind: 'coordinator_work',
            actionId: 'bg-1',
            payload: { type: 'environment_command', input: { type: 'faceExpression', displayBackground: true } },
          },
        ],
      })
    }).immediate()
    store.acknowledgeAdmission(`${immediate.executionId}:thinking-off`, 'work-rel-1')
    store.acknowledgeAdmission(`${immediate.executionId}:thinking-bg`, 'work-bg-1')
    store.settle(lease1, 'waiting', 'user_or_autonomy')
    store.release(lease1)

    assert.equal(store.get(immediate.executionId).status, 'idle', 'Admitted unawaited display dispatches must not hold user_or_autonomy in waiting')
    assert.equal(store.get(immediate.executionId).waitingReason, 'user_or_autonomy')
    assert.deepEqual(store.summaries('test-user', 0), [], 'Idle parked execution must not appear as active unfinished queue work')
    assert.equal(store.acceptAction(`${immediate.executionId}:thinking-off`).status, 'accepted')
    store.deliverWorkResult(`${immediate.executionId}:thinking-off`, 'work-rel-1', { state: 'completed' })
    assert.equal(store.get(immediate.executionId).status, 'idle')
    assert.equal(store.dispatches(immediate.executionId).filter(d => d.kind === 'graph_resume').length, 0)

    // 2. Unadmitted ('pending') unawaited display keeps waiting until admission, then settles to idle once admitted.
    const delayed = store.enter('test-user', definition, 'turn-delayed', { context: { userMessage: 'Delayed' } })
    const lease2 = store.claim(delayed.executionId, definition)
    store.db.transaction(() => {
      store.commitTransition(delayed.executionId, 'cp-del', {
        transitionId: 'tx-del',
        status: 'waiting',
        dispatches: [{
          effectId: `${delayed.executionId}:pending-release`,
          kind: 'coordinator_work',
          actionId: 'rel-2',
          payload: { type: 'environment_command', input: { type: 'faceExpression', displayRelease: true } },
        }],
      })
    }).immediate()
    store.settle(lease2, 'waiting', 'user_or_autonomy')
    store.release(lease2)
    assert.equal(store.get(delayed.executionId).status, 'waiting', 'Pending unadmitted outbox intent stays recoverable in waiting')
    store.acknowledgeAdmission(`${delayed.executionId}:pending-release`, 'work-rel-2')
    assert.equal(store.get(delayed.executionId).status, 'idle', 'Acknowledging admission of the sole unawaited display settles waiting -> idle')
    assert.equal(store.get(delayed.executionId).waitingReason, 'user_or_autonomy')

    // 3. Awaited coordinator work (tts.robot-speech) keeps waiting and schedules graph_resume on completion rather than prematurely idling.
    const awaited = store.enter('test-user', definition, 'turn-awaited', { context: { userMessage: 'Speak first' } })
    const lease3 = store.claim(awaited.executionId, definition)
    store.db.transaction(() => {
      store.commitTransition(awaited.executionId, 'cp-await', {
        transitionId: 'tx-await',
        status: 'waiting',
        dispatches: [{
          effectId: `${awaited.executionId}:speech`,
          kind: 'coordinator_work',
          payload: { type: 'generic', handler: 'tts.robot-speech', input: { text: 'Hello' } },
        }],
      })
    }).immediate()
    store.acknowledgeAdmission(`${awaited.executionId}:speech`, 'work-speech')
    store.settle(lease3, 'waiting', 'user_or_autonomy')
    store.release(lease3)
    assert.equal(store.get(awaited.executionId).status, 'waiting')
    store.deliverWorkResult(`${awaited.executionId}:speech`, 'work-speech', { state: 'completed' })
    assert.equal(store.get(awaited.executionId).status, 'waiting', 'Awaited speech schedules graph_resume before idling')
    assert.equal(store.dispatches(awaited.executionId).filter(d => d.kind === 'graph_resume' && d.status === 'pending').length, 1)
  } finally {
    store.close()
  }
})

test('active-lease event delivery inserts zero redundant graph_resume rows and schedules one coalesced resume on settle or release if unconsumed', async t => {
  // 1. Live writer consumes delivered action/event/work results while running -> 0 graph_resume rows ever created.
  const consumed = fixture()
  try {
    const id = consumed.execution.executionId
    let config = await checkpoint(consumed, {
      transitionId: 'dispatch-two',
      dispatches: [
        { effectId: 'act-1', kind: 'coordinator_work', actionId: 'move-1', payload: { type: 'environment_command', input: { type: 'move' } } },
        { effectId: 'work-1', kind: 'coordinator_work', payload: { type: 'generic', handler: 'vector.semantic-search', input: {} } },
      ],
    })
    consumed.store.acknowledgeAdmission('act-1', 'job-act-1')
    consumed.store.acceptAction('act-1')
    consumed.store.acknowledgeAdmission('work-1', 'job-work-1')

    const e1 = consumed.store.deliverEvent(id, { eventId: 'obs-1', kind: 'observation_received', actionId: 'move-1', payload: {} })
    const e2 = consumed.store.deliverActionResult(id, 'move-1', { eventId: 'phys-1', kind: 'physical_result', actionId: 'move-1', payload: { ok: true } })
    const e3 = consumed.store.deliverWorkResult('work-1', 'job-work-1', { state: 'completed', result: { hits: [] } })!
    assert.equal(
      consumed.store.dispatches(id).filter(d => d.kind === 'graph_resume').length,
      0,
      'Active-lease running execution must not enqueue redundant graph_resume rows',
    )
    await checkpoint(consumed, { transitionId: 'consume-all', processedEventIds: [e1.eventId, e2.eventId, e3.eventId], status: 'completed' }, config)
    consumed.store.settle(consumed.lease, 'completed')
    consumed.store.release(consumed.lease)
    assert.equal(consumed.store.dispatches(id).filter(d => d.kind === 'graph_resume').length, 0)
  } finally {
    consumed.store.close()
    fs.rmSync(consumed.directory, { recursive: true, force: true })
  }

  // 2. Unconsumed events delivered while running flush into ONE coalesced graph_resume on settle('waiting').
  const unsettled = fixture()
  try {
    const id = unsettled.execution.executionId
    const otherConn = new ExecutionStore(unsettled.filename)
    try {
      otherConn.deliverEvent(id, { eventId: 'ev-1', kind: 'observation_received', payload: { n: 1 } })
      otherConn.deliverEvent(id, { eventId: 'ev-2', kind: 'observation_received', payload: { n: 2 } })
      otherConn.deliverEvent(id, { eventId: 'ev-3', kind: 'user_steering', payload: { text: 'look left' } })
    } finally {
      otherConn.close()
    }
    assert.equal(unsettled.store.dispatches(id).filter(d => d.kind === 'graph_resume').length, 0)
    unsettled.store.settle(unsettled.lease, 'waiting', 'robot_result')
    const wakes = unsettled.store.dispatches(id).filter(d => d.kind === 'graph_resume')
    assert.equal(wakes.length, 1, 'Transitioning to waiting with unconsumed events must schedule one coalesced resume')
    assert.equal(wakes[0].checkpointId, 'event:3')
    assert.equal(wakes[0].status, 'pending')
    unsettled.store.release(unsettled.lease)
    assert.equal(unsettled.store.dispatches(id).filter(d => d.kind === 'graph_resume').length, 1)
  } finally {
    unsettled.store.close()
    fs.rmSync(unsettled.directory, { recursive: true, force: true })
  }

  // 3. Unconsumed events delivered while running flush into ONE coalesced graph_resume on release() without settle().
  const released = fixture()
  try {
    const id = released.execution.executionId
    released.store.deliverEvent(id, { eventId: 'rel-1', kind: 'observation_received', payload: {} })
    released.store.deliverEvent(id, { eventId: 'rel-2', kind: 'user_steering', payload: { text: 'steer' } })
    assert.equal(released.store.dispatches(id).filter(d => d.kind === 'graph_resume').length, 0)
    released.store.release(released.lease)
    const wakes = released.store.dispatches(id).filter(d => d.kind === 'graph_resume')
    assert.equal(wakes.length, 1, 'Releasing a lease with unconsumed deferred events must schedule one coalesced resume')
    assert.equal(wakes[0].checkpointId, 'event:2')
  } finally {
    released.store.close()
    fs.rmSync(released.directory, { recursive: true, force: true })
  }

  // 4. Expired lease on a running execution does not suppress scheduleResume().
  const expired = fixture()
  try {
    const id = expired.execution.executionId
    const afterExpiry = expired.store.get(id).leaseUntil! + 1
    const clock = t.mock.method(Date, 'now', () => afterExpiry)
    try {
      expired.store.deliverEvent(id, { eventId: 'after-expiry', kind: 'user_steering', payload: {} })
      assert.equal(expired.store.dispatches(id).filter(d => d.kind === 'graph_resume').length, 1)
    } finally {
      clock.mock.restore()
    }
  } finally {
    expired.store.close()
    fs.rmSync(expired.directory, { recursive: true, force: true })
  }
})

test('chunked array storage decodes path projections and full arrays faithfully with O(N) blob growth', () => {
  const store = new ExecutionStore(':memory:')
  try {
    const exec = store.create('owner', definition)
    const entries: Array<[string, { status: string; definition: { type: string }; outputs: { detail: string; literalKey: Record<string, string> } }]> = []
    for (let i = 0; i < 45; i++) {
      entries.push([`node-${i}`, {
        status: 'completed',
        definition: { type: 'synthetic_step' },
        outputs: {
          detail: `step-${i}-${'x'.repeat(1200)}`,
          literalKey: { '\u0000mh-chunks': 'user-value' },
        },
      }])
      const doc = { json: { channel_values: { nodeEntries: entries } } }
      const encoded = store.encodeDocument(exec.executionId, doc)
      assert.equal(store.decodeDocument(encoded, ['json', 'channel_values', 'nodeEntries', 'length']), i + 1)
      assert.equal(store.decodeDocument(encoded, ['json', 'channel_values', 'nodeEntries', i, 0]), `node-${i}`)
      assert.equal(
        store.decodeDocument(encoded, ['json', 'channel_values', 'nodeEntries', i, 1, 'outputs', 'literalKey', '\u0000mh-chunks']),
        'user-value',
      )
      if (i === 44) {
        assert.deepEqual(store.decodeDocument(encoded), doc)
      }
    }
    const stats = store.db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(length(value)), 0) AS bytes FROM execution_blobs').get() as { count: number; bytes: number }
    const rawTotalBytes = JSON.stringify(entries).length
    assert.ok(
      stats.bytes < rawTotalBytes * 2,
      `Expected O(N) blob storage (< ${rawTotalBytes * 2} B), got ${stats.bytes} B across ${stats.count} blobs`,
    )
  } finally {
    store.close()
  }
})

test('AES-256 profileDataCodec.digest deduplicates blobs across checkpoints and idempotent replays write zero orphan blobs', async () => {
  const { systemPaths, registerProfileStorageConfigGetter } = await import('../storage/path-builder.js')
  const { getProfileStorageConfig } = await import('../auth/users.js')
  const { initializeEncryption, lockProfile } = await import('../security/encryption.js')
  const { profileDataCodec } = await import('../storage/storage-client.js')

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-hmac-dedup-'))
  const username = 'aes-hmac-owner'
  const prevUsersDb = systemPaths.usersDb
  const usersDb = path.join(directory, 'users.json')
  systemPaths.usersDb = usersDb
  fs.writeFileSync(usersDb, JSON.stringify({
    version: 1,
    users: [{
      id: 'aes-hmac-id',
      username,
      role: 'owner',
      metadata: { profileStorage: { path: directory, type: 'encrypted', encryption: { type: 'aes256' } } },
    }],
  }))
  registerProfileStorageConfigGetter(getProfileStorageConfig)
  initializeEncryption(directory, 'synthetic-hmac-password')

  const filename = path.join(directory, 'execution.sqlite')
  const codec = profileDataCodec(username)
  const store = new ExecutionStore(filename, codec)
  try {
    const execution = store.create(username, definition)
    const lease = store.claim(execution.executionId, definition)
    const saver = new ExecutionCheckpointer(store, lease)
    const sharedLargePayload = 'SECRET_EVIDENCE_' + 'A'.repeat(6000)

    // Keyed HMAC digest must be deterministic for identical content even though AES-256-GCM uses random IVs
    assert.equal(codec.digest(sharedLargePayload), codec.digest(sharedLargePayload))
    assert.notEqual(codec.encode(sharedLargePayload), codec.encode(sharedLargePayload))

    const cp1Id = randomUUID()
    const cp1Config = await saver.put(
      { configurable: { thread_id: execution.executionId } },
      { v: 4, id: cp1Id, ts: new Date().toISOString(), channel_values: { evidence: sharedLargePayload, step: 1 }, channel_versions: {}, versions_seen: {} },
      { source: 'loop', step: 1, parents: {} },
    )
    const blobsAfterCp1 = (store.db.prepare('SELECT COUNT(*) AS count FROM execution_blobs').get() as { count: number }).count
    assert.ok(blobsAfterCp1 >= 1)

    // Second checkpoint with the SAME large string must reuse the existing HMAC-addressed blob
    const cp2Id = randomUUID()
    const cp2Ts = new Date().toISOString()
    const cp2Config = await saver.put(
      cp1Config,
      { v: 4, id: cp2Id, ts: cp2Ts, channel_values: { evidence: sharedLargePayload, step: 2 }, channel_versions: {}, versions_seen: {} },
      { source: 'loop', step: 2, parents: {} },
    )
    const blobsAfterCp2 = (store.db.prepare('SELECT COUNT(*) AS count FROM execution_blobs').get() as { count: number }).count
    assert.equal(blobsAfterCp2, blobsAfterCp1, 'AES-256 random IVs must not defeat blob deduplication across checkpoints')

    // Idempotent replay of cp2 must write zero orphan blobs even with a randomized non-digest codec,
    // and conflicting reuse of cp2Id with different large state must throw ExecutionConflictError without writing orphan blobs.
    await saver.put(
      cp1Config,
      { v: 4, id: cp2Id, ts: cp2Ts, channel_values: { evidence: sharedLargePayload, step: 2 }, channel_versions: {}, versions_seen: {} },
      { source: 'loop', step: 2, parents: {} },
    )
    assert.equal((store.db.prepare('SELECT COUNT(*) AS count FROM execution_blobs').get() as { count: number }).count, blobsAfterCp1)

    const conflictingLarge = 'DIFFERENT_EVIDENCE_' + 'B'.repeat(6000)
    await assert.rejects(
      saver.put(
        cp1Config,
        { v: 4, id: cp2Id, ts: cp2Ts, channel_values: { evidence: conflictingLarge, step: 2 }, channel_versions: {}, versions_seen: {} },
        { source: 'loop', step: 2, parents: {} },
      ),
      /Checkpoint ID reused with different state/,
    )
    assert.equal(
      (store.db.prepare('SELECT COUNT(*) AS count FROM execution_blobs').get() as { count: number }).count,
      blobsAfterCp1,
      'Rejected conflicting checkpoint must not commit orphan blobs',
    )

    // Verify putWrites idempotent replay writes zero orphan blobs
    await saver.putWrites(cp2Config, [['large_output', sharedLargePayload]], 'task-1')
    const blobsAfterWrite = (store.db.prepare('SELECT COUNT(*) AS count FROM execution_blobs').get() as { count: number }).count
    await saver.putWrites(cp2Config, [['large_output', sharedLargePayload]], 'task-1')
    assert.equal((store.db.prepare('SELECT COUNT(*) AS count FROM execution_blobs').get() as { count: number }).count, blobsAfterWrite)

    // Verify raw execution_blobs rows do not contain plaintext
    const rawBlobs = store.db.prepare('SELECT value FROM execution_blobs').all() as Array<{ value: string }>
    for (const row of rawBlobs) {
      assert.doesNotMatch(row.value, /SECRET_EVIDENCE_/)
    }

    // Verify checkpoint roundtrip decrypts cleanly
    const tuple = await saver.getTuple(cp2Config)
    assert.equal(tuple?.checkpoint.channel_values.evidence, sharedLargePayload)
  } finally {
    store.close()
    lockProfile(directory)
    systemPaths.usersDb = prevUsersDb
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('ExecutionStore rejects future schema versions cleanly and requestRecovery avoids duplicate or stale recovery wakes', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-store-schema-'))
  const filename = path.join(directory, 'execution.sqlite')
  try {
    const futureDb = new Database(filename)
    futureDb.pragma('user_version = 999')
    futureDb.close()
    assert.throws(() => new ExecutionStore(filename), /Unsupported execution store schema version 999/)

    // Fresh store: requestRecovery skips while a live writer holds lease or an active graph_resume exists,
    // and obsolete recovery:<oldVersion> settles when checkpointVersion advances.
    const store = new ExecutionStore(':memory:')
    try {
      const exec = store.create('owner', definition)
      const lease = store.claim(exec.executionId, definition)
      store.requestRecovery(exec.executionId)
      assert.equal(
        store.dispatches(exec.executionId).filter(d => d.kind === 'graph_resume').length,
        0,
        'requestRecovery must skip while a live writer holds the lease',
      )
      store.release(lease)
      store.requestRecovery(exec.executionId)
      store.requestRecovery(exec.executionId, 'second-attempt')
      const recoveries = store.dispatches(exec.executionId).filter(d => d.kind === 'graph_resume')
      assert.equal(recoveries.length, 1, 'requestRecovery must not insert duplicate recovery rows while one is active')
      assert.equal(recoveries[0]!.checkpointId, 'recovery:0')

      // Advance checkpointVersion via a new checkpoint -> unstarted recovery:0 settles to completed.
      const lease2 = store.claim(exec.executionId, definition)
      const saver = new ExecutionCheckpointer(store, lease2)
      await saver.put(
        { configurable: { thread_id: exec.executionId } },
        { v: 4, id: randomUUID(), ts: new Date().toISOString(), channel_values: {}, channel_versions: {}, versions_seen: {} },
        { source: 'loop', step: 0, parents: {} },
      )
      assert.equal(store.dispatch(recoveries[0]!.effectId).status, 'completed')
      store.release(lease2)
    } finally {
      store.close()
    }
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('resumed parent waitForEvent followed by nested callGraph preserves event sequence, isolates parent nullResume, and survives child loops', async () => {
  const { executeGraph } = await import('../graph/graph-executor.js')
  const { nodeRegistry, nodeExecutors } = await import('../nodes/index.js')
  const { defineNode } = await import('../nodes/types.js')
  const { executionDefinition } = await import('./graph-contract.js')
  type SvelteFlowGraph = import('../graph/cognitive-graph-schema.js').SvelteFlowGraph

  const registered: string[] = []
  const register = (node: ReturnType<typeof defineNode>) => {
    nodeRegistry.set(node.id, node)
    nodeExecutors.set(node.id, node.execute)
    registered.push(node.id)
  }

  const makeGraph = (
    name: string,
    nodes: Array<{ id: string; nodeType: string }>,
    edges: SvelteFlowGraph['edges'],
  ): SvelteFlowGraph => ({
    version: '1.0',
    format: 'svelte-flow',
    name,
    scheduler: {
      version: 1,
      activation: 'demand',
      skippedState: 'explicit',
      sideEffectOrder: 'serial-topological',
      maxLoopIterations: 5,
    },
    nodes: nodes.map((node, index) => ({
      id: node.id,
      type: 'genericNode',
      position: { x: index * 120, y: 0 },
      data: { label: node.id, nodeType: node.nodeType, properties: {} },
    })),
    edges,
  })

  try {
    // Scenario 1: Parent calls waitForEvent twice across two resumes, then calls
    // a looping child graph (step -> wait -> step -> wait) whose first wait commits
    // a child checkpoint advancing SQLite processed_sequence before interrupting again.
    let childStepRuns = 0
    const childSeenSequences: number[] = []
    const parentSeenSequences: number[][] = []

    const loopChildStep = defineNode({
      id: 'test_nested_loop_child_step',
      name: 'test_nested_loop_child_step',
      category: 'utility',
      execution: { activation: 'always' },
      description: 'Child step node',
      inputs: [{ name: 'state', type: 'object', optional: true }],
      outputs: [{ name: 'state', type: 'object' }],
      execute: async (inputs, context) => {
        childStepRuns++
        const prev = (inputs.state as { step?: number; events?: string[] } | undefined)
        const stepNum = (prev?.step ?? 0) + 1
        context.graphExecution.dispatch({
          kind: 'test_child_effect',
          actionId: `child-act-${stepNum}`,
          payload: { stepNum },
        })
        return { state: { step: stepNum, events: prev?.events ?? [] } }
      },
    })
    const loopChildWait = defineNode({
      id: 'test_nested_loop_child_wait',
      name: 'test_nested_loop_child_wait',
      category: 'utility',
      description: 'Child wait node',
      inputs: [{ name: 'state', type: 'object' }],
      outputs: [{ name: 'state', type: 'object' }, { name: 'continue', type: 'boolean' }],
      execute: async (inputs, context) => {
        const ev = context.graphExecution.waitForEvent('child_step_event')
        childSeenSequences.push(ev.sequence)
        const state = inputs.state as { step: number; events?: string[] }
        const events = [...(state.events ?? []), `${ev.sequence}:${ev.eventId}`]
        return {
          state: { ...state, events },
          continue: ev.kind !== 'child_terminal',
        }
      },
    })
    const parentWithLoopChild = defineNode({
      id: 'test_nested_parent_with_loop_child',
      name: 'test_nested_parent_with_loop_child',
      category: 'utility',
      description: 'Parent waits twice then calls looping child',
      inputs: [],
      outputs: [{ name: 'result', type: 'object' }],
      execute: async (_inputs, context) => {
        const e1 = context.graphExecution.waitForEvent('parent_accept')
        const e2 = context.graphExecution.waitForEvent('parent_result')
        parentSeenSequences.push([e1.sequence, e2.sequence])
        const child = await context.graphExecution.callGraph(loopChildGraph, {})
        const childOut = child.nodes.get('c_wait')?.outputs?.state as { events: string[] }
        return {
          result: {
            parentEvents: [e1.eventId, e2.eventId],
            childEvents: childOut.events,
          },
        }
      },
    })

    register(loopChildStep)
    register(loopChildWait)
    register(parentWithLoopChild)

    const loopChildGraph = makeGraph(
      'nested-loop-child',
      [
        { id: 'c_step', nodeType: loopChildStep.id },
        { id: 'c_wait', nodeType: loopChildWait.id },
      ],
      [
        { id: 'e_fwd', source: 'c_step', sourceHandle: 'state', target: 'c_wait', targetHandle: 'state' },
        {
          id: 'e_loop',
          source: 'c_wait',
          sourceHandle: 'state',
          target: 'c_step',
          targetHandle: 'state',
          data: { when: { output: 'continue', truthy: true }, loop: true },
        },
      ],
    )
    const parentLoopGraph = makeGraph(
      'nested-loop-parent',
      [{ id: 'p_wait', nodeType: parentWithLoopChild.id }],
      [],
    )

    {
      const store = new ExecutionStore(':memory:')
      try {
        const def = executionDefinition(parentLoopGraph)
        const rec = store.create('owner', def)
        const lease = store.claim(rec.executionId, def)

        let state = await executeGraph(parentLoopGraph, {}, undefined, undefined, { store, lease })
        assert.equal(state.status, 'waiting', state.error?.stack)
        assert.equal((state.pending?.[0] as any)?.value?.sequence, 1)

        const ev1 = store.appendEvent(rec.executionId, { eventId: 'ev-1', kind: 'action_accepted', payload: {} })
        state = await executeGraph(parentLoopGraph, {}, undefined, undefined, { store, lease, resume: true, resumeEventId: ev1.eventId })
        assert.equal(state.status, 'waiting', state.error?.stack)
        assert.equal((state.pending?.[0] as any)?.value?.sequence, 2)

        const ev2 = store.appendEvent(rec.executionId, { eventId: 'ev-2', kind: 'physical_result', payload: {} })
        state = await executeGraph(parentLoopGraph, {}, undefined, undefined, { store, lease, resume: true, resumeEventId: ev2.eventId })
        assert.equal(state.status, 'waiting', state.error?.stack)
        assert.equal((state.pending?.[0] as any)?.value?.sequence, 3, 'Child must wait for seq 3 without re-reading parent seq 1/2')
        assert.equal(childStepRuns, 1)

        const ev3 = store.appendEvent(rec.executionId, { eventId: 'ev-3', kind: 'child_accepted', payload: {} })
        state = await executeGraph(parentLoopGraph, {}, undefined, undefined, { store, lease, resume: true, resumeEventId: ev3.eventId })
        assert.equal(state.status, 'waiting', state.error?.stack)
        assert.equal((state.pending?.[0] as any)?.value?.sequence, 4)
        assert.equal(store.get(rec.executionId).lastProcessedSequence, 3, 'Completed child iteration must commit contiguous prefix 1..3')
        assert.equal(childStepRuns, 2)

        const ev4 = store.appendEvent(rec.executionId, { eventId: 'ev-4', kind: 'child_terminal', payload: {} })
        state = await executeGraph(parentLoopGraph, {}, undefined, undefined, { store, lease, resume: true, resumeEventId: ev4.eventId })
        assert.equal(state.status, 'completed', state.error?.stack)
        assert.equal(store.get(rec.executionId).lastProcessedSequence, 4)
        assert.deepEqual(state.nodes.get('p_wait')?.outputs?.result, {
          parentEvents: ['ev-1', 'ev-2'],
          childEvents: ['3:ev-3', '4:ev-4'],
        })
        assert.deepEqual(childSeenSequences, [3, 4], 'Child waitForEvent must never re-read parent-consumed events')
        assert.ok(
          parentSeenSequences.every(([s1, s2]) => s1 === 1 && s2 === 2),
          'Parent replay must retain original seq 1 and seq 2 even after child advances SQLite processed_sequence',
        )
        store.release(lease)
      } finally {
        store.close()
      }
    }

    // Scenario 2: Exact embodied_tool_wait pattern — parent pre-scans execution.events()
    // on resume #2 so waitForEvent is skipped (leaving parent scratchpad.nullResume
    // unconsumed) and then enters a brand-new child callGraph that interrupts on node 2.
    let prescanChildStepRuns = 0
    const prescanChildStep = defineNode({
      id: 'test_prescan_child_step',
      name: 'test_prescan_child_step',
      category: 'utility',
      description: 'Child step',
      inputs: [],
      outputs: [{ name: 'ready', type: 'boolean' }],
      execute: async () => {
        prescanChildStepRuns++
        return { ready: true }
      },
    })
    const prescanChildWait = defineNode({
      id: 'test_prescan_child_wait',
      name: 'test_prescan_child_wait',
      category: 'utility',
      description: 'Child wait',
      inputs: [{ name: 'ready', type: 'boolean' }],
      outputs: [{ name: 'eventId', type: 'string' }],
      execute: async (_inputs, context) => {
        for (;;) {
          const ev = context.graphExecution.waitForEvent('active_task_wait')
          if (ev.kind === 'walk_done') return { eventId: ev.eventId }
        }
      },
    })
    const prescanParent = defineNode({
      id: 'test_prescan_parent',
      name: 'test_prescan_parent',
      category: 'utility',
      description: 'Parent pre-scans events then calls child',
      inputs: [],
      outputs: [{ name: 'walkEventId', type: 'string' }],
      execute: async (_inputs, context) => {
        let gestureDone = false
        for (const existing of context.graphExecution.events()) {
          if (existing.kind === 'gesture_done') gestureDone = true
        }
        while (!gestureDone) {
          const ev = context.graphExecution.waitForEvent('embodied_tool_result')
          if (ev.kind === 'gesture_done') gestureDone = true
        }
        const child = await context.graphExecution.callGraph(prescanChildGraph, {})
        return { walkEventId: child.nodes.get('c2')?.outputs?.eventId }
      },
    })

    register(prescanChildStep)
    register(prescanChildWait)
    register(prescanParent)

    const prescanChildGraph = makeGraph(
      'prescan-child',
      [
        { id: 'c1', nodeType: prescanChildStep.id },
        { id: 'c2', nodeType: prescanChildWait.id },
      ],
      [{ id: 'e_c', source: 'c1', sourceHandle: 'ready', target: 'c2', targetHandle: 'ready' }],
    )
    const prescanParentGraph = makeGraph(
      'prescan-parent',
      [{ id: 'p1', nodeType: prescanParent.id }],
      [],
    )

    {
      const store = new ExecutionStore(':memory:')
      try {
        const def = executionDefinition(prescanParentGraph)
        const rec = store.create('owner', def)
        const lease = store.claim(rec.executionId, def)

        let state = await executeGraph(prescanParentGraph, {}, undefined, undefined, { store, lease })
        assert.equal(state.status, 'waiting', state.error?.stack)

        const ev1 = store.appendEvent(rec.executionId, { eventId: 'gest-accept', kind: 'action_accepted', payload: {} })
        state = await executeGraph(prescanParentGraph, {}, undefined, undefined, { store, lease, resume: true, resumeEventId: ev1.eventId })
        assert.equal(state.status, 'waiting', state.error?.stack)

        const ev2 = store.appendEvent(rec.executionId, { eventId: 'gest-done', kind: 'gesture_done', payload: {} })
        state = await executeGraph(prescanParentGraph, {}, undefined, undefined, { store, lease, resume: true, resumeEventId: ev2.eventId })
        assert.equal(state.status, 'waiting', state.error?.stack)
        assert.equal((state.pending?.[0] as any)?.value?.sequence, 3)
        assert.equal(prescanChildStepRuns, 1)

        const ev3 = store.appendEvent(rec.executionId, { eventId: 'walk-done', kind: 'walk_done', payload: {} })
        state = await executeGraph(prescanParentGraph, {}, undefined, undefined, { store, lease, resume: true, resumeEventId: ev3.eventId })
        assert.equal(state.status, 'completed', state.error?.stack)
        assert.equal(state.nodes.get('p1')?.outputs?.walkEventId, 'walk-done')
        assert.equal(prescanChildStepRuns, 1, 'Resumed child must not replay completed step node')
        assert.equal(store.get(rec.executionId).lastProcessedSequence, 3)
        store.release(lease)
      } finally {
        store.close()
      }
    }

    // Scenario 3: Two sequential callGraphs followed by a parent waitForEvent in one parent node.
    let seqChildARuns = 0
    let seqChildBRuns = 0
    const seqChildANode = defineNode({
      id: 'test_seq_child_a',
      name: 'test_seq_child_a',
      category: 'utility',
      description: 'First sequential child',
      inputs: [],
      outputs: [{ name: 'event', type: 'object' }],
      execute: async (_inputs, context) => {
        seqChildARuns++
        const ev = context.graphExecution.waitForEvent('child_a_wait')
        return { event: { seq: ev.sequence, id: ev.eventId } }
      },
    })
    const seqChildBNode = defineNode({
      id: 'test_seq_child_b',
      name: 'test_seq_child_b',
      category: 'utility',
      description: 'Second sequential child',
      inputs: [],
      outputs: [{ name: 'event', type: 'object' }],
      execute: async (_inputs, context) => {
        seqChildBRuns++
        const ev = context.graphExecution.waitForEvent('child_b_wait')
        return { event: { seq: ev.sequence, id: ev.eventId } }
      },
    })
    const seqParentNode = defineNode({
      id: 'test_seq_parent',
      name: 'test_seq_parent',
      category: 'utility',
      description: 'Parent running wait -> childA -> childB -> wait',
      inputs: [],
      outputs: [{ name: 'summary', type: 'array' }],
      execute: async (_inputs, context) => {
        const first = context.graphExecution.waitForEvent('parent_first')
        const a = await context.graphExecution.callGraph(seqChildAGraph, {})
        const b = await context.graphExecution.callGraph(seqChildBGraph, {})
        const last = context.graphExecution.waitForEvent('parent_last')
        return {
          summary: [
            `${first.sequence}:${first.eventId}`,
            `${a.nodes.get('a')?.outputs?.event?.seq}:${a.nodes.get('a')?.outputs?.event?.id}`,
            `${b.nodes.get('b')?.outputs?.event?.seq}:${b.nodes.get('b')?.outputs?.event?.id}`,
            `${last.sequence}:${last.eventId}`,
          ],
        }
      },
    })

    register(seqChildANode)
    register(seqChildBNode)
    register(seqParentNode)

    const seqChildAGraph = makeGraph('seq-child-a', [{ id: 'a', nodeType: seqChildANode.id }], [])
    const seqChildBGraph = makeGraph('seq-child-b', [{ id: 'b', nodeType: seqChildBNode.id }], [])
    const seqParentGraph = makeGraph('seq-parent', [{ id: 'p', nodeType: seqParentNode.id }], [])

    {
      const store = new ExecutionStore(':memory:')
      try {
        const def = executionDefinition(seqParentGraph)
        const rec = store.create('owner', def)
        const lease = store.claim(rec.executionId, def)

        let state = await executeGraph(seqParentGraph, {}, undefined, undefined, { store, lease })
        assert.equal(state.status, 'waiting', state.error?.stack)
        assert.equal((state.pending?.[0] as any)?.value?.sequence, 1)

        for (const [idx, id] of [[1, 's1'], [2, 's2'], [3, 's3'], [4, 's4']] as const) {
          const ev = store.appendEvent(rec.executionId, { eventId: id, kind: 'step', payload: { idx } })
          state = await executeGraph(seqParentGraph, {}, undefined, undefined, { store, lease, resume: true, resumeEventId: ev.eventId })
          if (idx < 4) {
            assert.equal(state.status, 'waiting', `expected waiting after ${id}: ${state.error?.stack}`)
            assert.equal((state.pending?.[0] as any)?.value?.sequence, idx + 1)
          }
        }
        assert.equal(state.status, 'completed', state.error?.stack)
        assert.deepEqual(state.nodes.get('p')?.outputs?.summary, ['1:s1', '2:s2', '3:s3', '4:s4'])
        assert.equal(store.get(rec.executionId).lastProcessedSequence, 4)
        assert.equal(seqChildARuns, 2, 'Child A should only run initial interrupt + single resume, not replay after completion')
        assert.equal(seqChildBRuns, 2, 'Child B should only run initial interrupt + single resume, not replay after completion')
        store.release(lease)
      } finally {
        store.close()
      }
    }
  } finally {
    for (const id of registered) {
      nodeRegistry.delete(id)
      nodeExecutors.delete(id)
    }
  }
})
