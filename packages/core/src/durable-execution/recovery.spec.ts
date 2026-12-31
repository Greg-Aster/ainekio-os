import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { createConnection } from 'node:net'
import { once } from 'node:events'
import test from 'node:test'
import type { ExecutionDefinition } from './types.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-execution-recovery-'))
assert.equal(fs.realpathSync(root), root)
process.env.METAHUMAN_ROOT = root
globalThis.fetch = async () => { throw new Error('Network access is forbidden in the recovery fixture') }
const { ROOT, systemPaths } = await import('../storage/path-builder.js')
assert.equal(ROOT, root)
assert.ok(systemPaths.usersDb.startsWith(root + path.sep))
const { eventBus } = await import('../infrastructure/event-bus/client.js')
eventBus.disconnect()
const { setAuditEnabled } = await import('../system/audit.js')
setAuditEnabled(false)
const { openExecutionStore } = await import('./storage.js')
const { ExecutionStore } = await import('./store.js')
const { ExecutionCheckpointer } = await import('./checkpointer.js')
const { recoverDurableExecutions } = await import('./recovery.js')
const { UnifiedQueueManager } = await import('../queue/unified-queue-manager.js')
const { ExecutionEngine } = await import('../queue/execution-engine.js')
const { WorkOutcomeUnknownError } = await import('../queue/types.js')
const { executionWorkInput, relayExecutionOutbox } = await import('./coordinator-outbox.js')
const { deliverDurableWorkReceipt } = await import('./work-results.js')
const { activeRobotExecutions } = await import('../robot/robot-operator.js')
const { handleHttpRequest } = await import('../api/adapters/http.js')
const { beginAuthenticatedRuntime, createSession, selectAuthenticatedSession } = await import('../auth/sessions.js')
beginAuthenticatedRuntime()

function authenticate(username: string): void {
  fs.mkdirSync(path.dirname(systemPaths.usersDb), { recursive: true })
  const database = fs.existsSync(systemPaths.usersDb)
    ? JSON.parse(fs.readFileSync(systemPaths.usersDb, 'utf8')) : { version: 1, users: [] }
  let user = database.users.find((candidate: any) => candidate.username === username)
  if (!user) {
    user = { id: randomUUID(), username, role: 'owner' }
    database.users.push(user)
    fs.writeFileSync(systemPaths.usersDb, JSON.stringify(database))
  }
  selectAuthenticatedSession(createSession(user.id, 'owner').id)
}

const definition: ExecutionDefinition = {
  graphId: 'recovery-fixture', graphHash: 'v1', runtimeVersion: 'v1', checkpointSchemaVersion: 1,
  nodeVersions: { fixture: 'v1' },
}

test('all feedback wakeups use the same execution resource regardless of the prior wait reason', () => {
  const store = openExecutionStore('resume-resource-fixture')
  try {
    const record = store.create('resume-resource-fixture', definition)
    const lease = store.claim(record.executionId, definition)
    for (const reason of ['active_task:motion', 'agent_result', 'observation']) {
      store.settle(lease, 'waiting', reason)
      store.deliverEvent(record.executionId, { eventId: reason, kind: 'physical_result', payload: {} })
    }
    const resources = store.pendingDispatches().map(effect => executionWorkInput(store, effect).resource)
    assert.deepEqual(resources, [`execution:${record.executionId}`])
    assert.equal(store.events(record.executionId).length, 3, 'coalescing work keeps all feedback')
    store.release(lease)
  } finally { store.close() }
})

async function fixture(username: string, handler?: string, physical = false, action = { type: 'requestMotion', description: 'stand up' } as Record<string, unknown>, input: Record<string, unknown> = {}) {
  const store = openExecutionStore(username)
  assert.ok(String(store.db.name).startsWith(root + path.sep))
  const record = store.create(username, definition)
  const lease = store.claim(record.executionId, definition)
  const effectId = randomUUID()
  try {
    const saver = new ExecutionCheckpointer(store, lease)
    await saver.put({ configurable: { thread_id: record.executionId } }, {
      v: 4, id: randomUUID(), ts: new Date().toISOString(),
      channel_values: { executionTransition: { transitionId: randomUUID(), ...(handler ? {
        dispatches: [{ effectId, kind: 'coordinator_work',
          ...(physical ? { actionId: `${effectId}:action` } : {}),
          payload: physical ? {
            type: 'environment_command', handler: 'environment.command', resource: `body:${effectId}`,
            source: 'environment', username, input: { id: `${effectId}:action`, sessionId: effectId, ...action },
          } : { type: 'generic', handler, resource: 'local-llm', source: 'system', username, input },
        }],
      } : {}) } }, channel_versions: {}, versions_seen: {},
    }, { source: 'loop', step: 0, parents: {} })
    if (!handler) store.settle(lease, 'completed')
    return { username, executionId: record.executionId, effectId }
  } finally { store.release(lease); store.close() }
}

test('normal worker delivery releases evicted queue payloads while each parent and its evidence remain available', async () => {
  const username = 'delivered-work-lifecycle'
  const manager = new UnifiedQueueManager({ historyLimit: 2 })
  const engine = new ExecutionEngine({}, manager)
  engine.registerHandler('fixture.release', async () => ({ observed: true }))
  for (let index = 0; index < 20; index++) {
    const entry = await fixture(username, 'fixture.release')
    const store = openExecutionStore(username)
    try {
      await relayExecutionOutbox(store, entry.executionId, async input => manager.enqueue(input))
      const task = manager.getTask(store.dispatch(entry.effectId).workItemId!)!
      assert.ok(manager.claim(task.id))
      await (engine as unknown as { execute(work: typeof task): Promise<void> }).execute(task)
      assert.ok(store.findEvent(entry.executionId, `work:${task.id}:terminal`))
      assert.equal(store.get(entry.executionId).status, 'running', 'Parent completion is not required to release a delivered copy')
      assert.equal(manager.exportState().durableReceipts!.length, 0,
        'Delivered payloads must not accumulate outside recent activity, without invoking recovery or cleanup')
    } finally { store.close() }
  }
  const restarted = new UnifiedQueueManager({ historyLimit: 2 })
  restarted.importState(JSON.parse(JSON.stringify(manager.exportState())))
  assert.equal(restarted.exportState().durableReceipts!.length, 0)
  assert.equal(restarted.getHistory().length, 2)
})

test('restart recovers a result committed before its queue acknowledgement without repeating work or evidence', async () => {
  const username = 'receipt-ack-interrupted'
  authenticate(username)
  const manager = new UnifiedQueueManager({ historyLimit: 1 })
  const entry = await fixture(username, 'fixture.result')
  const store = openExecutionStore(username)
  try {
    await relayExecutionOutbox(store, entry.executionId, async input => manager.enqueue(input))
    const task = manager.getTask(store.dispatch(entry.effectId).workItemId!)!
    manager.claim(task.id)
    manager.complete(task.id, true, { evidence: 'original result' })
    const newer = manager.enqueue({ type: 'generic', username, input: {} })
    manager.claim(newer.id); manager.complete(newer.id, true)
    manager.setOnQueueChange(() => {
      if (!manager.getTask(task.id)) throw new Error('Crash before queue acknowledgement')
    })
    await assert.rejects(deliverDurableWorkReceipt(task, manager, store), /Crash before queue acknowledgement/)
    assert.equal(manager.getTask(task.id)?.resultDelivered, undefined)
    assert.ok(store.findEvent(entry.executionId, `work:${task.id}:terminal`))
    const restarted = new UnifiedQueueManager({ historyLimit: 1 })
    restarted.importState(JSON.parse(JSON.stringify(manager.exportState())))
    await recoverDurableExecutions(restarted, 30)
    assert.equal(restarted.getTask(task.id), null)
    assert.equal(store.events(entry.executionId).filter(event => event.workItemId === task.id).length, 1)
    await recoverDurableExecutions(restarted, 30)
    assert.equal(restarted.getTask(task.id), null)
    assert.equal(store.events(entry.executionId).filter(event => event.workItemId === task.id).length, 1)
  } finally { store.close() }
})

test('physical queue copies are released only after the body result is recorded, without waiting for parent completion', async () => {
  const username = 'physical-result-release'
  const entry = await fixture(username, 'environment.command', true)
  const store = openExecutionStore(username)
  const manager = new UnifiedQueueManager({ historyLimit: 1 })
  try {
    await relayExecutionOutbox(store, entry.executionId, async input => manager.enqueue(input))
    const task = manager.getTask(store.dispatch(entry.effectId).workItemId!)!
    manager.claim(task.id); store.recordActionAcceptance(entry.effectId, task)
    manager.complete(task.id, true)
    const newer = manager.enqueue({ type: 'generic', username, input: {} })
    manager.claim(newer.id); manager.complete(newer.id, true)
    await deliverDurableWorkReceipt(task, manager, store)
    assert.ok(manager.getTask(task.id), 'A completed queue job alone cannot certify physical delivery')
    store.recordResult(entry.executionId, task.input.id, {
      eventId: 'simulated-body-result', kind: 'physical_result', actionId: task.input.id,
      workItemId: task.id, payload: { completed: true },
    })
    await deliverDurableWorkReceipt(task, manager, store)
    assert.equal(manager.getTask(task.id), null)
    assert.ok(store.findEvent(entry.executionId, 'simulated-body-result'))
    assert.equal(store.get(entry.executionId).status, 'running')
  } finally { store.close() }
})

test('recovery resolves restored disconnected camera reads through their original workflow receipt once', async () => {
  const { subscribeEnvironmentActions, writeEnvironmentBridgeState } = await import('../environment-interface/store.js')
  writeEnvironmentBridgeState({ enabled: true, updatedAt: new Date().toISOString(), sessions: {}, feedback: [] })
  for (const claimed of [false, true]) {
    const username = `restored-camera-${claimed}`
    authenticate(username)
    const sessionId = `${username}-body`
    const saved = await fixture(username, 'environment.visual-read', false, undefined, { sessionId })
    const store = openExecutionStore(username)
    const original = new UnifiedQueueManager()
    try {
      const lease = store.claim(saved.executionId, definition)
      store.settle(lease, 'waiting', 'agent_result')
      store.release(lease)
      await relayExecutionOutbox(store, saved.executionId, async input => original.enqueue(input))
      const taskId = store.dispatch(saved.effectId).workItemId!
      if (claimed) assert.ok(original.claim(taskId, 'previous-stream'))
      const manager = new UnifiedQueueManager()
      manager.importState(original.exportState())
      assert.equal(manager.getTask(taskId)?.state, 'queued')
      await recoverDurableExecutions(manager, 30)
      assert.equal(manager.getTask(taskId)?.state, 'failed')
      assert.equal(manager.getTask(taskId)?.error?.code, 'bridge_disconnected')
      assert.equal(store.dispatch(saved.effectId).status, 'completed')
      const results = store.events(saved.executionId).filter(event => event.kind === 'work_result')
      assert.equal(results.length, 1)
      assert.equal(results[0].workItemId, taskId)
      assert.equal(manager.getAllTasks().filter(task => task.handler === 'graph.resume'
        && task.durable?.executionId === saved.executionId).length, 1, 'The waiting graph receives one continuation')
      await recoverDurableExecutions(manager, 30)
      assert.equal(store.events(saved.executionId).filter(event => event.kind === 'work_result').length, 1)
      const disconnect = subscribeEnvironmentActions(sessionId, () => {})
      try {
        await recoverDurableExecutions(manager, 30)
        assert.equal(manager.getTask(taskId)?.state, 'failed', 'Reconnect cannot replay a resolved read')
      } finally { disconnect() }
    } finally { store.close() }
  }
})

test('camera recovery preserves connected reads, other profiles, depth demand and physical work', async () => {
  const { subscribeEnvironmentActions, writeEnvironmentBridgeState } = await import('../environment-interface/store.js')
  const username = 'connected-camera-recovery'
  authenticate(username)
  writeEnvironmentBridgeState({ enabled: true, updatedAt: new Date().toISOString(), sessions: {}, feedback: [] })
  const manager = new UnifiedQueueManager()
  const connected = manager.enqueue({ type: 'generic', handler: 'environment.visual-read', username,
    input: { sessionId: 'connected-camera' } })
  const otherProfile = manager.enqueue({ type: 'generic', handler: 'environment.visual-read', username: 'another-profile',
    input: { sessionId: 'absent-camera' } })
  const depth = manager.enqueue({ type: 'generic', handler: 'environment.visual-read', username,
    input: { sessionId: 'absent-camera', vision: { operation: 'depthDemand', enabled: true } } })
  const physical = manager.enqueue({ type: 'environment_command', handler: 'environment.command', username,
    input: { sessionId: 'absent-camera', type: 'requestMotion', description: 'stand' } })
  const disconnect = subscribeEnvironmentActions('connected-camera', () => {})
  try {
    await recoverDurableExecutions(manager, 30)
    for (const task of [connected, otherProfile, depth, physical]) assert.equal(manager.getTask(task.id)?.state, 'queued')
  } finally { disconnect() }
})

test('recovery processes outstanding work without visiting completed history', async t => {
  const username = 'selective-recovery'
  authenticate(username)
  const active = await fixture(username, 'fixture.active')
  const cancelled = await fixture(username, 'fixture.cancelled')
  const settledCancellation = await fixture(username, 'fixture.already-cancelled')
  const expired = await fixture(username)
  const store = openExecutionStore(username)
  const manager = new UnifiedQueueManager()
  const history = new Set<string>()
  try {
    store.db.transaction(() => {
      for (let i = 0; i < 300; i++) {
        const record = store.create(username, definition)
        store.db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(record.executionId)
        history.add(record.executionId)
      }
    })()
    store.db.prepare('UPDATE executions SET updated_at=1 WHERE execution_id=?').run(expired.executionId)
    store.cancel(cancelled.executionId, { eventId: 'cancel', kind: 'user_cancelled', payload: {} })
    store.acknowledgeAdmission(settledCancellation.effectId, 'settled-cancellation-work')
    store.cancel(settledCancellation.executionId, { eventId: 'cancel', kind: 'user_cancelled', payload: {} })
    store.deliverWorkResult(settledCancellation.effectId, 'settled-cancellation-work', { state: 'cancelled' })
    history.add(settledCancellation.executionId)
    const dormant = store.create(username, definition)
    const lease = store.claim(dormant.executionId, definition)
    store.settle(lease, 'waiting', 'user_or_autonomy')
    store.release(lease)
    history.add(dormant.executionId)
    const get = ExecutionStore.prototype.get
    t.mock.method(ExecutionStore.prototype, 'get', function(this: InstanceType<typeof ExecutionStore>, id: string) {
      assert.ok(!history.has(id), 'Completed history must not enter recovery')
      return get.call(this, id)
    })
    t.mock.method(ExecutionStore.prototype, 'iterate', function*() {
      assert.fail('Recovery must not enumerate execution history')
    })
    await recoverDurableExecutions(manager, 30)
    assert.equal(store.dispatch(active.effectId).status, 'admitted')
    assert.equal(store.dispatch(cancelled.effectId).status, 'cancelled')
    assert.ok(store.findEvent(cancelled.executionId, `work:${store.dispatch(cancelled.effectId).workItemId}:undispatched`))
    assert.equal(store.find(expired.executionId), null, 'Existing retention still removes expired settled work')
    assert.deepEqual(store.retirements(), [], 'Retirement acknowledgements are delivered')
    for (const id of history) assert.ok(store.find(id), 'Recent evidence remains stored')
    await recoverDurableExecutions(manager, 30)
    assert.equal(store.dispatch(active.effectId).status, 'admitted', 'Repeated recovery preserves one admission')
    assert.equal(store.find(dormant.executionId)?.waitingReason, 'user_or_autonomy', 'Dormant goals stay available without being recovered')
  } finally { store.close() }
})

test('execution delivery reads only its own pending messages', async t => {
  const username = 'selective-delivery'
  const first = await fixture(username, 'fixture.first')
  const second = await fixture(username, 'fixture.second')
  const store = openExecutionStore(username)
  const manager = new UnifiedQueueManager()
  try {
    const dispatch = store.dispatch.bind(store)
    t.mock.method(store, 'dispatch', (id: string) => {
      assert.notEqual(id, second.effectId, 'Delivering one execution must not decode another execution\'s messages')
      return dispatch(id)
    })
    await relayExecutionOutbox(store, first.executionId, async input => manager.enqueue(input))
    assert.equal(dispatch(first.effectId).status, 'admitted')
    assert.equal(dispatch(second.effectId).status, 'pending')
    await relayExecutionOutbox(store, first.executionId, async input => manager.enqueue(input))
    assert.equal(manager.getAllTasks().filter(task => task.handler === 'fixture.first').length, 1)
  } finally { store.close() }
})

test('Active Operator reads current executions without decoding historical definitions', () => {
  const username = 'autonomy-active-membership'
  const store = openExecutionStore(username)
  try {
    const active = store.enter(username, definition, 'active', { context: {
      cognitiveMode: 'environment', robotOperatorContext: { stimulusAgent: 'robot-autonomy-controller' },
    } })
    for (const status of ['completed', 'failed', 'cancelled']) {
      const old = store.create(username, definition)
      store.db.prepare('UPDATE executions SET status=?, definition=? WHERE execution_id=?')
        .run(status, 'Historical definitions must not be decoded for active admission', old.executionId)
    }
    assert.deepEqual(activeRobotExecutions(username).map(record => ({
      id: record.executionId, agent: record.stimulusAgent,
    })), [{ id: active.executionId, agent: 'robot-autonomy-controller' }])
    const lease = store.claim(active.executionId, definition)
    store.settle(lease, 'completed')
    store.release(lease)
    assert.deepEqual(activeRobotExecutions(username), [])
  } finally { store.close() }
})

test('Full Auto sees a pending resume once and stops waiting on a terminally failed execution', async () => {
  const username = 'autonomy-resume-state'
  const store = openExecutionStore(username)
  const manager = new UnifiedQueueManager()
  try {
    const record = store.enter(username, definition, randomUUID(), { context: { cognitiveMode: 'environment' } })
    const lease = store.claim(record.executionId, definition)
    store.settle(lease, 'waiting', 'user_or_autonomy')
    store.release(lease)
    assert.equal(activeRobotExecutions(username)[0].resumePending, false)
    const event = store.deliverEvent(record.executionId, { eventId: 'wake', kind: 'autonomy_trigger', payload: {} })
    const effectId = `${record.executionId}:resume:${event.eventId}`
    assert.equal(activeRobotExecutions(username)[0].resumePending, true)
    const task = manager.enqueue(executionWorkInput(store, store.dispatch(effectId)))
    store.acknowledgeAdmission(effectId, task.id)
    assert.ok(manager.claim(task.id))
    store.acceptAction(effectId)
    assert.equal(activeRobotExecutions(username)[0].resumePending, true)
    manager.complete(task.id, false, { code: 'execution_conflict', message: 'Saved definition changed', retryable: false })
    await deliverDurableWorkReceipt(manager.getTask(task.id)!, manager)
    assert.equal(store.get(record.executionId).status, 'failed')
    assert.deepEqual(activeRobotExecutions(username), [], 'The existing Full Auto entrypoint can now admit its next controller')
  } finally { store.close() }
})

test('recovery retires satisfied queued resumes without claiming model capacity or losing unconsumed evidence', async () => {
  const username = 'satisfied-resume'
  authenticate(username)
  const store = openExecutionStore(username)
  const manager = new UnifiedQueueManager({ lanes: {
    'local-llm': { maxConcurrent: 1, cooldownMs: 2000 },
    'vector-index': { maxConcurrent: 1, cooldownMs: 0 },
    'remote-llm': { maxConcurrent: 5, cooldownMs: 0 },
  } })
  try {
    const record = store.create(username, definition)
    const first = store.deliverEvent(record.executionId, { eventId: 'result', kind: 'physical_result', payload: {} })
    const second = store.deliverEvent(record.executionId, { eventId: 'observation', kind: 'observation_received', payload: {} })
    const wakes = store.pendingDispatches().map(effect => {
      const task = manager.enqueue(executionWorkInput(store, effect))
      store.acknowledgeAdmission(effect.effectId, task.id)
      return task
    })
    const lease = store.claim(record.executionId, definition)
    const saver = new ExecutionCheckpointer(store, lease)
    const config = await saver.put({ configurable: { thread_id: record.executionId } }, {
      v: 4, id: randomUUID(), ts: new Date().toISOString(), channel_versions: {}, versions_seen: {},
      channel_values: { executionTransition: { transitionId: 'first-consumed', processedEventIds: [first.eventId] } },
    }, { source: 'loop', step: 0, parents: {} })
    store.settle(lease, 'waiting', 'observation')
    store.release(lease)
    await recoverDurableExecutions(manager, 30)
    assert.equal(wakes.length, 1)
    assert.equal(manager.getTask(wakes[0].id)?.state, 'queued', 'Unconsumed evidence retains the shared continuation')
    assert.equal(manager.getNextExecutable()?.id, wakes[0].id)
    assert.equal(store.get(record.executionId).lastProcessedSequence, first.sequence)
    assert.equal(store.event(record.executionId, second.eventId).sequence, second.sequence)
    await recoverDurableExecutions(manager, 30)
    assert.equal(manager.getTask(wakes[0].id)?.state, 'queued', 'Duplicate recovery preserves the outstanding wake')
    assert.equal(store.get(record.executionId).status, 'waiting')
    const nextLease = store.claim(record.executionId, definition)
    await new ExecutionCheckpointer(store, nextLease).put(config, {
      v: 4, id: randomUUID(), ts: new Date().toISOString(), channel_versions: {}, versions_seen: {},
      channel_values: { executionTransition: { transitionId: 'second-consumed', processedEventIds: [second.eventId] } },
    }, { source: 'loop', step: 1, parents: {} })
    store.release(nextLease)
    await recoverDurableExecutions(manager, 30)
    const satisfied = manager.getTask(wakes[0].id)!
    assert.equal(satisfied.state, 'cancelled')
    assert.match(satisfied.cancellationReason ?? '', /already.*processed/i)
    assert.equal(satisfied.startedAt, undefined, 'A satisfied wake never acquired the model lane')
    const probe = manager.enqueue({ type: 'generic', handler: 'fixture.probe', resource: 'local-llm', username, input: {} })
    assert.equal(manager.getNextExecutable()?.id, probe.id, 'Retirement must not charge a model cooldown')
  } finally { store.close() }
})

test('one execution failure leaves sibling recovery, other profiles and terminal retention independent', async () => {
  fs.mkdirSync(path.dirname(systemPaths.usersDb), { recursive: true })
  fs.writeFileSync(systemPaths.usersDb, JSON.stringify({ version: 1,
    users: [{ id: 'fixture-one', username: 'profile-one', role: 'owner' },
      { id: 'fixture-two', username: 'profile-two', role: 'owner' }] }))
  const failed = await fixture('profile-one', 'fixture.reject')
  const sibling = await fixture('profile-one', 'fixture.sibling')
  const otherProfile = await fixture('profile-two', 'fixture.other')
  const terminal = await fixture('profile-one')
  const manager = new UnifiedQueueManager()
  const enqueue = manager.enqueue.bind(manager)
  const attempted: string[] = []
  manager.enqueue = input => {
    attempted.push(input.handler!)
    if (input.handler === 'fixture.reject') throw new Error('Injected one-execution admission failure')
    return enqueue(input)
  }
  const terminalStore = openExecutionStore(terminal.username)
  terminalStore.db.prepare('UPDATE executions SET updated_at=? WHERE execution_id=?')
    .run(Date.now() - 31 * 86_400_000, terminal.executionId)
  terminalStore.close()
  authenticate('profile-one')
  await assert.rejects(recoverDurableExecutions(manager, 30), error => {
    assert.ok(error instanceof AggregateError)
    assert.match(error.message, /Injected one-execution admission failure/)
    assert.match(error.message, new RegExp(failed.executionId))
    return true
  })
  assert.ok(attempted.includes('fixture.sibling'))
  assert.ok(!attempted.includes('fixture.other'), 'An unrelated profile is not inspected by this recovery')
  authenticate('profile-two')
  await recoverDurableExecutions(manager, 30)
  assert.ok(attempted.includes('fixture.other'))
  for (const expected of [failed, sibling, otherProfile]) {
    const store = openExecutionStore(expected.username)
    try {
      assert.equal(store.dispatch(expected.effectId).status, expected === failed ? 'pending' : 'admitted')
      assert.equal(store.get(expected.executionId).status, 'running')
      if (expected === failed) {
        assert.throws(() => store.get(terminal.executionId), /Unknown execution/)
        assert.deepEqual(store.retirements(), [])
      }
    } finally { store.close() }
  }
  manager.enqueue = enqueue
  authenticate('profile-one')
  await recoverDurableExecutions(manager, 30)
  const store = openExecutionStore(failed.username)
  try { assert.equal(store.dispatch(failed.effectId).status, 'admitted') }
  finally { store.close() }
})

test('reported finite-handler failure returns to its parent while lost-worker outcomes remain waiting', async () => {
  const manager = new UnifiedQueueManager()
  const errors: string[] = []
  const engine = new ExecutionEngine({ onError: error => errors.push(error.message) }, manager)
  engine.registerHandler('graph.resume', async () => ({ fixtureOnly: true })) // Exercise delivery without a model call.
  engine.registerHandler('agent.daydreamer', async () => { throw new Error('Known handler failure') })
  engine.registerHandler('agent.reflector', async () => { throw new WorkOutcomeUnknownError('Worker exited without a result') })
  const cases = []
  for (const [handler, expected] of [['agent.daydreamer', 'failed'], ['agent.reflector', 'waiting']] as const) {
    const parent = await fixture('failure-profile', handler)
    const store = openExecutionStore(parent.username)
    try {
      const lease = store.claim(parent.executionId, definition)
      store.settle(lease, 'waiting', 'agent_result')
      store.release(lease)
      const task = manager.enqueue(executionWorkInput(store, store.dispatch(parent.effectId)))
      assert.equal(task.durable?.recovery, 'reconcile')
      store.acknowledgeAdmission(parent.effectId, task.id)
      cases.push({ ...parent, taskId: task.id, expected })
    } finally { store.close() }
  }
  engine.start()
  try {
    const deadline = Date.now() + 5_000
    while (!cases.every(entry => manager.getTask(entry.taskId)?.state === entry.expected) || errors.length < 2) {
      assert.ok(Date.now() < deadline, 'Finite handlers must settle or explicitly park')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  } finally { await engine.stop() }

  for (const entry of cases) {
    const task = manager.getTask(entry.taskId)!
    const store = openExecutionStore(entry.username)
    try {
      const results = store.events(entry.executionId).filter(event => event.kind === 'work_result')
      assert.equal(task.error?.code, entry.expected === 'failed' ? 'handler_failed' : 'outcome_unknown')
      assert.equal(task.error?.retryable, false)
      assert.equal(results.length, entry.expected === 'failed' ? 1 : 0)
      if (entry.expected === 'failed') {
        assert.equal((results[0].payload as { result: { state: string } }).result.state, 'failed')
        assert.ok([...manager.getAllTasks(), ...manager.getHistory()].some(work => work.handler === 'graph.resume'
          && work.durable?.executionId === entry.executionId), 'The known result must admit its parent continuation')
      }
    } finally { store.close() }
  }

  const interrupted = manager.enqueue({ type: 'generic', handler: 'agent.daydreamer', resource: 'local-llm',
    username: 'failure-profile', input: {}, durable: { executionId: 'interrupted-parent', effectId: 'interrupted-effect', recovery: 'reconcile' } })
  manager.claim(interrupted.id)
  const restarted = new UnifiedQueueManager()
  restarted.importState(JSON.parse(JSON.stringify(manager.exportState())))
  assert.equal(restarted.getTask(interrupted.id)?.state, 'waiting')
  assert.equal(restarted.getTask(interrupted.id)?.error?.code, 'outcome_unknown')
  assert.equal(restarted.getNextExecutable(work => work.id === interrupted.id), null)
})

test('failed resume receipts settle the saved execution without replay', async () => {
  const username = 'resume-failure'
  authenticate(username)
  const manager = new UnifiedQueueManager()
  const entry = await fixture(username, 'fixture.command')
  const store = openExecutionStore(username)
  try {
    const lease = store.claim(entry.executionId, definition)
    store.settle(lease, 'waiting', 'user_or_autonomy')
    store.release(lease)
    const event = store.deliverEvent(entry.executionId, { eventId: 'wake', kind: 'autonomy_trigger', payload: {} })
    const effect = store.dispatch(`${entry.executionId}:resume:${event.eventId}`)
    const task = manager.enqueue(executionWorkInput(store, effect))
    store.acknowledgeAdmission(effect.effectId, task.id)
    manager.claim(task.id)
    manager.complete(task.id, false, { code: 'execution_conflict', message: 'Executable versions changed', retryable: false })
    await deliverDurableWorkReceipt(manager.getTask(task.id)!, manager, store)
    assert.equal(store.get(entry.executionId).status, 'failed', 'A failed wake cannot remain runnable in Full Auto')
    assert.equal(store.event(entry.executionId, `work:${task.id}:terminal`).kind, 'resume_result')
    const once = store.events(entry.executionId)
    await deliverDurableWorkReceipt(manager.getTask(task.id)!, manager, store)
    assert.deepEqual(store.events(entry.executionId), once)
    store.deliverEvent(entry.executionId, { eventId: 'wake', kind: 'autonomy_trigger', payload: {} })
    assert.equal(store.pendingDispatches().filter(item => item.kind === 'graph_resume').length, 0)
  } finally { store.close() }
})

test('terminal recovery cancels only never-started admissions and retains claimed or uncertain work', async () => {
  const manager = new UnifiedQueueManager({ historyLimit: 1 })
  manager.configure({ enabled: true, lanes: {
    'local-llm': { maxConcurrent: 8 },
    'vector-index': { maxConcurrent: 1 },
    'remote-llm': { maxConcurrent: 1 },
  } })
  const cases = []
  for (const physical of [false, true]) {
    for (const phase of ['absent', 'enqueue-before-ack', 'admitted', 'claimed-before-accept', 'accepted', 'unknown']) {
      const parent = await fixture('terminal-recovery', 'agent.daydreamer', physical)
      const store = openExecutionStore(parent.username)
      try {
        const lease = store.claim(parent.executionId, definition)
        const input = executionWorkInput(store, store.dispatch(parent.effectId))
        const task = phase === 'absent' ? undefined : manager.enqueue(input)
        if (task && phase !== 'enqueue-before-ack') store.acknowledgeAdmission(parent.effectId, task.id)
        if (task && ['claimed-before-accept', 'accepted', 'unknown'].includes(phase)) {
          assert.ok(manager.claim(task.id))
          if (phase !== 'claimed-before-accept') store.acceptAction(parent.effectId)
          if (phase === 'unknown') {
            manager.requeue(task, { code: 'outcome_unknown', message: 'Worker lost after acceptance', retryable: false })
            if (physical) store.recordResult(parent.executionId, `${parent.effectId}:action`, {
              eventId: `${parent.effectId}:unknown`, kind: 'physical_result', actionId: `${parent.effectId}:action`,
              payload: { outcome: 'unknown' },
            }, true)
          }
        }
        store.settle(lease, 'failed')
        store.release(lease)
        cases.push({ ...parent, input, physical, phase, taskId: task?.id,
          initialEffectStatus: store.dispatch(parent.effectId).status,
          initialWorkState: task?.state,
          protected: ['claimed-before-accept', 'accepted', 'unknown'].includes(phase) })
      } finally { store.close() }
    }
  }
  authenticate('terminal-recovery')
  await recoverDurableExecutions(manager, 30)
  const restarted = new UnifiedQueueManager({ historyLimit: 1 })
  restarted.importState(JSON.parse(JSON.stringify(manager.exportState())))
  for (const entry of cases) {
    const store = openExecutionStore(entry.username)
    try {
      const effect = store.dispatch(entry.effectId)
      const receipt = manager.findTask(task => task.durable?.effectId === entry.effectId)
      assert.ok(effect.workItemId)
      if (entry.taskId) assert.equal(effect.workItemId, entry.taskId, 'Enqueue-before-ack attaches the original admission')
      if (entry.protected) {
        assert.ok(receipt)
        assert.equal(effect.workItemId, receipt.id)
        assert.equal(receipt.state, entry.initialWorkState)
        assert.equal(effect.status, entry.initialEffectStatus)
        assert.equal(receipt.cancellationRequestedAt, undefined, 'Terminal graph failure is not permission to send physical stop')
        assert.equal(store.events(entry.executionId).filter(event => event.kind === 'dispatch_cancelled').length, 0)
        assert.throws(() => store.confirmUndispatched(entry.effectId, { ...receipt, state: 'cancelled' }), /not eligible|does not prove/)
      } else {
        if (receipt) assert.equal(receipt.state, 'cancelled')
        assert.equal(effect.status, 'cancelled')
        // The durable outbox owns replay after settlement; the queue is no longer its archive.
        await relayExecutionOutbox(store, entry.executionId, async () => assert.fail('A settled cancellation must not be readmitted'))
        const { reconcileTerminatedExecutionWork } = await import('./coordinator-outbox.js')
        assert.deepEqual(reconcileTerminatedExecutionWork(store, entry.executionId, restarted), [])
        assert.equal(restarted.getAllTasks().some(task => task.durable?.effectId === entry.effectId), false)
        assert.equal(store.events(entry.executionId).filter(event => event.kind === 'dispatch_cancelled').length, 1)
        assert.equal(store.events(entry.executionId).some(event => event.kind === 'physical_result'), false)
      }
    } finally { store.close() }
  }

  const idleStore = openExecutionStore('terminal-recovery')
  try {
    const before = idleStore.db.pragma('data_version', { simple: true })
    await recoverDurableExecutions(manager, 30)
    assert.equal(idleStore.db.pragma('data_version', { simple: true }), before,
      'Replaying cancellation receipts must not write the database')
  } finally { idleStore.close() }

  const store = openExecutionStore('terminal-recovery')
  try {
    store.db.prepare('UPDATE executions SET updated_at=?').run(Date.now() - 31 * 86_400_000)
    await recoverDurableExecutions(manager, 30)
    for (const entry of cases) {
      if (entry.protected) assert.equal(store.get(entry.executionId).status, 'failed')
      else assert.throws(() => store.get(entry.executionId), /Unknown execution/)
    }
  } finally { store.close() }
})

test('cancelled admission commits before publication and rejects conflicting late delivery', () => {
  const manager = new UnifiedQueueManager()
  const input = { type: 'generic' as const, handler: 'agent.daydreamer', username: 'cancelled-admission', input: {},
    durable: { executionId: 'terminal-parent', effectId: 'never-started', recovery: 'reconcile' as const } }
  const events: string[] = []
  manager.addEventListener(event => events.push(event.type))
  manager.setOnQueueChange(() => { throw new Error('Injected cancellation commit failure') })
  assert.throws(() => manager.cancelAdmission(input, 'Parent failed'), /Injected cancellation commit failure/)
  assert.deepEqual(events, [])
  assert.equal(manager.getAllTasks().length, 0)
  assert.equal(manager.getHistory().length, 0)
  let commits = 0
  manager.setOnQueueChange(() => { commits++ })
  const receipt = manager.cancelAdmission(input, 'Parent failed')
  assert.equal(commits, 1)
  assert.deepEqual(events, ['task_cancelled'])
  assert.equal(manager.enqueue(input).id, receipt.id)
  assert.equal(manager.getNextExecutable(), null)
  assert.throws(() => manager.enqueue({ ...input, input: { different: true } }), /conflict/)
  assert.equal(commits, 1)
  const emptyReason = manager.cancelAdmission({ ...input,
    durable: { ...input.durable, effectId: 'empty-reason' },
  }, '')
  assert.equal(emptyReason.state, 'cancelled', 'Reason text is metadata, not the cancellation decision')
  const omittedReason = manager.cancelAdmission({ ...input,
    durable: { ...input.durable, effectId: 'omitted-reason' },
  })
  assert.equal(omittedReason.state, 'cancelled')
  assert.equal(omittedReason.cancellationReason, 'Cancelled')
  assert.equal(manager.getNextExecutable(), null)
})

test('obsolete unstarted wakeups retire while accepted invocations remain resumable', async () => {
  for (const status of ['completed', 'failed', 'consumed', 'cancelled'] as const) {
    for (const phase of ['admitted', 'accepted', 'legacy-admitted'] as const) {
      const manager = new UnifiedQueueManager()
      const errors: string[] = []
      let calls = 0
      const engine = new ExecutionEngine({ onError: error => errors.push(error.message) }, manager)
      engine.registerHandler('graph.resume', async () => { calls++; return {} })
      const store = openExecutionStore('obsolete-wake')
      try {
        const record = store.create('obsolete-wake', definition)
        const event = store.deliverEvent(record.executionId, {
          eventId: randomUUID(), kind: 'observation_received', payload: { observed: true },
        })
        const effectId = `${record.executionId}:resume:${event.eventId}`
        const task = manager.enqueue(executionWorkInput(store, store.dispatch(effectId)))
        store.acknowledgeAdmission(effectId, task.id)
        let lease = store.claim(record.executionId, definition)
        if (phase === 'accepted') {
          assert.throws(() => store.acceptAction(effectId), /live writer/)
          store.release(lease)
          store.acceptAction(effectId)
          lease = store.claim(record.executionId, definition)
        }
        if (status === 'consumed') {
          await new ExecutionCheckpointer(store, lease).put({ configurable: { thread_id: record.executionId } }, {
            v: 4, id: randomUUID(), ts: new Date().toISOString(), channel_versions: {}, versions_seen: {},
            channel_values: { executionTransition: { transitionId: randomUUID(), processedEventIds: [event.eventId] } },
          }, { source: 'loop', step: 0, parents: {} })
          store.settle(lease, 'waiting', 'next_event')
        } else if (status === 'cancelled') {
          store.cancel(record.executionId, { eventId: randomUUID(), kind: 'user_cancelled', payload: {} })
        } else store.settle(lease, status)
        store.release(lease)
        if (phase === 'legacy-admitted') {
          // Earlier releases left these exact queued wake receipts admitted.
          // The accepting boundary must reconcile them without re-running a graph.
          store.db.prepare("UPDATE execution_outbox SET status='admitted' WHERE effect_id=?").run(effectId)
        }
        assert.ok(manager.claim(task.id))
        await (engine as unknown as { execute(work: typeof task): Promise<void> }).execute(task)
        assert.deepEqual(errors, [], `${status}/${phase} must not retry an obsolete wake`)
        const pendingInvocation = status === 'consumed' && phase === 'accepted'
        assert.equal(calls, pendingInvocation ? 1 : 0,
          'Only the accepted invocation may still have work after its event was consumed')
        assert.equal(manager.getTask(task.id)?.attempt, 0)
        assert.equal(manager.getTask(task.id)?.state, status === 'cancelled' ? 'cancelled' : 'completed')
        assert.equal(store.get(record.executionId).status, status === 'consumed' ? 'waiting' : status)
        assert.equal(store.get(record.executionId).lastProcessedSequence, status === 'consumed' ? 1 : 0)
        if (status !== 'cancelled') assert.equal(store.dispatch(effectId).status, 'completed')
      } finally { store.close() }
    }
  }
})

test('idle recovery skips settled receipts, remains read-only and yields to I/O', async (t) => {
  const manager = new UnifiedQueueManager({ historyLimit: 1 })
  const parent = await fixture('idle-recovery', 'fixture.finished')
  const store = openExecutionStore(parent.username)
  const server = createServer((request, response) => {
    void handleHttpRequest({ path: request.url!, method: request.method! }).then(result => {
      response.writeHead(result.status, result.headers)
      response.end(result.body)
    }).catch(error => {
      response.writeHead(500)
      response.end(String(error))
    })
  })
  let socket: ReturnType<typeof createConnection> | undefined
  try {
    const task = manager.enqueue(executionWorkInput(store, store.dispatch(parent.effectId)))
    store.acknowledgeAdmission(parent.effectId, task.id)
    manager.claim(task.id)
    store.acceptAction(parent.effectId)
    manager.complete(task.id, true, { observed: true })
    await deliverDurableWorkReceipt(manager.getTask(task.id)!, manager)
    const lease = store.claim(parent.executionId, definition)
    store.settle(lease, 'completed')
    store.release(lease)
    for (const wake of manager.getAllTasks().filter(work => work.handler === 'graph.resume')) {
      manager.claim(wake.id)
      manager.complete(wake.id, true, { resumed: true })
      await deliverDurableWorkReceipt(manager.getTask(wake.id)!, manager)
    }
    const before = store.db.pragma('data_version', { simple: true })
    const events = store.events(parent.executionId)
    const exported = manager.exportState()
    assert.equal(exported.history!.length, 1)
    assert.equal(exported.durableReceipts!.length, 0,
      'Delivery releases the old queue copy; the execution retains its evidence')

    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    socket = createConnection(address.port, '127.0.0.1')
    await once(socket, 'connect')
    const response = once(socket, 'data').then(([data]) => {
      assert.match(data.toString(), /HTTP\/1.1 401 Unauthorized/)
      assert.match(data.toString(), /Authentication required/)
    })
    socket.write('GET /api/auth/me HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
    authenticate('idle-recovery')
    let yielded = false
    setImmediate(() => { yielded = true })
    let dispatchChecks = 0
    await recoverDurableExecutions(manager, 30, () => { dispatchChecks++ })
    assert.equal(dispatchChecks, 1, 'Settled receipts must not trigger repeated dispatch/authentication sweeps')
    assert.equal(yielded, true, 'Even an idle sweep must yield to the event loop')
    // With no pending receipts, recovery can finish before the HTTP round trip.
    await response
    const committedDuringRecovery = Number(store.db.pragma('data_version', { simple: true })) - Number(before)
    t.diagnostic(JSON.stringify({ committedDuringRecovery, dispatchChecks }))
    assert.equal(committedDuringRecovery, 0)
    assert.deepEqual(store.events(parent.executionId), events)
    assert.equal(manager.getTask(task.id), null, 'Delivered old queue copies leave the ledger')
    assert.equal(manager.exportState().durableReceipts!.length, 0)
    assert.equal(store.dispatch(parent.effectId).workItemId, task.id, 'Execution retains its admission identity')
    assert.ok(store.findEvent(parent.executionId, `work:${task.id}:terminal`))
    await relayExecutionOutbox(store, parent.executionId, async () => assert.fail('Settled work must not be readmitted'))
    assert.throws(() => store.deliverWorkResult(parent.effectId, task.id, {
      state: 'completed', result: { observed: false }, error: null,
    }), /conflict/i, 'A conflicting duplicate must still be rejected')
  } finally {
    socket?.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
    store.close()
  }
})

test('a changed executable fails the run once while preserving its definition and checkpoint', async () => {
  const manager = new UnifiedQueueManager()
  const store = openExecutionStore('version-recovery')
  const engine = new ExecutionEngine({}, manager)
  try {
    const record = store.create('version-recovery', definition)
    const lease = store.claim(record.executionId, definition)
    store.settle(lease, 'waiting', 'next_event')
    store.release(lease)
    const event = store.deliverEvent(record.executionId, {
      eventId: randomUUID(), kind: 'observation_received', payload: { observed: true },
    })
    const effectId = `${record.executionId}:resume:${event.eventId}`
    const task = manager.enqueue(executionWorkInput(store, store.dispatch(effectId)))
    store.acknowledgeAdmission(effectId, task.id)
    engine.registerHandler('graph.resume', async () => {
      store.assertDefinition(record.executionId, { ...definition, runtimeVersion: 'changed-executable' })
      assert.fail('An incompatible executable must not run')
    })
    const saved = store.get(record.executionId)
    assert.ok(manager.claim(task.id))
    await (engine as unknown as { execute(work: typeof task): Promise<void> }).execute(task)
    assert.equal(manager.getTask(task.id)?.state, 'failed')
    assert.equal(manager.getTask(task.id)?.error?.code, 'execution_conflict')
    assert.equal(manager.getTask(task.id)?.error?.retryable, false)
    assert.equal(manager.getTask(task.id)?.attempt, 0)
    assert.equal(store.get(record.executionId).status, 'failed')
    assert.deepEqual(store.get(record.executionId).definition, saved.definition)
    assert.equal(store.get(record.executionId).checkpointVersion, saved.checkpointVersion)
    assert.deepEqual(store.events(record.executionId)[0], event)
    assert.equal(store.events(record.executionId)[1].kind, 'resume_result')
    assert.equal(store.pendingDispatches().length, 0)
  } finally { store.close() }
})

test('missing execution storage reports unresolved work without recreating it or changing another profile', async () => {
  const { resolvePath } = await import('../storage/storage-client.js')
  const manager = new UnifiedQueueManager()
  const missing = manager.enqueue({ type: 'generic', handler: 'fixture.missing', username: 'missing-recovery', input: {},
    durable: { executionId: 'missing-execution', effectId: 'missing-effect', recovery: 'resume' } })
  manager.claim(missing.id)
  manager.complete(missing.id, true, { observed: true })
  const filename = resolvePath({ username: missing.username, category: 'state', subcategory: 'sessions', relativePath: 'executions.sqlite' }).path!
  assert.ok(filename.startsWith(root + path.sep))
  assert.equal(fs.existsSync(filename), false)
  const sibling = await fixture('present-recovery', 'fixture.present')
  const store = openExecutionStore(sibling.username)
  try {
    manager.enqueue(executionWorkInput(store, store.dispatch(sibling.effectId)))
    authenticate(missing.username)
    await assert.rejects(recoverDurableExecutions(manager, 30), error => {
      assert.ok(error instanceof AggregateError)
      assert.match(error.message, /missing-recovery.*execution storage is missing/)
      return true
    })
    assert.equal(fs.existsSync(filename), false, 'Missing checkpoints must not be recreated from receipts')
    assert.equal(store.dispatch(sibling.effectId).status, 'pending', 'An unrelated profile was not recovered')
    authenticate(sibling.username)
    await recoverDurableExecutions(manager, 30)
    assert.equal(store.dispatch(sibling.effectId).status, 'admitted')
    assert.equal(manager.getTask(missing.id)?.state, 'completed', 'The finite result remains available for recovery')
  } finally { store.close() }
})

test('instruction interpretation recovery reuses its finite work identity and publishes one result event', async () => {
  const parent = await fixture('interpretation-recovery', 'environment.interpret')
  const store = openExecutionStore(parent.username)
  const manager = new UnifiedQueueManager()
  try {
    const input = executionWorkInput(store, store.dispatch(parent.effectId))
    assert.equal(input.durable?.recovery, 'resume')
    const first = manager.enqueue(input)
    store.acknowledgeAdmission(parent.effectId, first.id)
    const recovered = manager.enqueue(executionWorkInput(store, store.dispatch(parent.effectId)))
    assert.equal(recovered.id, first.id)
    assert.ok(manager.claim(first.id))
    manager.complete(first.id, true, { executionId: parent.executionId, sessionId: 'session', revision: 3, response: '{}' })
    await deliverDurableWorkReceipt(manager.getTask(first.id)!, manager)
    await deliverDurableWorkReceipt(manager.getTask(first.id)!, manager)
    const receipts = store.events(parent.executionId).filter(event => event.kind === 'work_result')
    assert.equal(receipts.length, 1)
    assert.equal((receipts[0].payload as any).effectId, parent.effectId)
    assert.equal((receipts[0].payload as any).result.result.revision, 3)
  } finally { store.close() }
})

for (const phase of ['abort', 'return-after-cancel', 'queued-cancel', 'queued-expire', 'restart'] as const) {
  test(`finite speech ${phase} delivers its terminal receipt without replaying the finished graph`, async () => {
    const username = `speech-receipt-${phase}`
    authenticate(username)
    const store = openExecutionStore(username)
    const manager = new UnifiedQueueManager()
    const errors: Error[] = []
    const engine = phase === 'restart' ? undefined
      : new ExecutionEngine({ onError: error => errors.push(error) }, manager)
    engine?.registerHandler('graph.resume', async () => ({ fixtureOnly: true }))
    let calls = 0
    let entered!: () => void
    const started = new Promise<void>(resolve => { entered = resolve })
    engine?.registerHandler('tts.robot-speech', async (_task, context) => {
      calls++
      entered()
      return new Promise<Record<string, unknown>>((resolve, reject) => {
        context.signal.addEventListener('abort', () => phase === 'return-after-cancel'
          ? resolve({ actionIds: ['must-not-be-reported-as-delivered'] })
          : reject(new DOMException('Speech replaced', 'AbortError')), { once: true })
      })
    })
    const record = store.create(username, definition)
    const lease = store.claim(record.executionId, definition)
    const effectId = randomUUID()
    try {
      await new ExecutionCheckpointer(store, lease).put({ configurable: { thread_id: record.executionId } }, {
        v: 4, id: randomUUID(), ts: new Date().toISOString(),
        channel_values: { queue: [], nodeEntries: [['speech', { status: 'completed', outputs: { queued: true } }]],
          executionTransition: { transitionId: randomUUID(), dispatches: [{ effectId, kind: 'coordinator_work',
            payload: { type: 'generic', handler: 'tts.robot-speech', resource: 'speech-render',
              source: 'environment', username, input: { text: 'Attributed reaction', sessionId: 'body', requestId: effectId } } }] } },
        channel_versions: {}, versions_seen: {},
      }, { source: 'loop', step: 0, parents: {} })
      const task = manager.enqueue(executionWorkInput(store, store.dispatch(effectId)))
      store.acknowledgeAdmission(effectId, task.id)
      store.settle(lease, 'completed')
      store.release(lease)
      assert.equal(store.get(record.executionId).waitingReason, 'effect_delivery')
      const checkpointVersion = store.get(record.executionId).checkpointVersion
      if (phase === 'abort' || phase === 'return-after-cancel') {
        engine!.start()
        await started
        assert.equal(store.dispatch(effectId).status, 'accepted')
        manager.cancel(task.id, 'Replaced by newer speech')
      } else if (phase === 'queued-expire') manager.expire(task.id)
      else if (phase === 'queued-cancel') manager.cancel(task.id, 'Replaced before rendering')
      else {
        assert.ok(manager.claim(task.id))
        store.acceptAction(effectId)
        manager.cancel(task.id, 'Replaced by newer speech')
        manager.acknowledgeCancellation(task.id)
        assert.equal(store.dispatch(effectId).status, 'accepted', 'Reproduce a persisted missing terminal handoff')
        const restarted = new UnifiedQueueManager()
        restarted.importState(JSON.parse(JSON.stringify(manager.exportState())))
        await recoverDurableExecutions(restarted, 30)
        await recoverDurableExecutions(restarted, 30)
        assert.equal(restarted.getAllTasks().length, 0, 'Recovery must not enqueue another render or graph invocation')
      }
      const until = Date.now() + 1_000
      while (store.dispatch(effectId).status !== 'completed') {
        assert.ok(Date.now() < until, 'Terminal cancellation must reach the graph without a maintenance sweep')
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      const expectedState = phase === 'queued-expire' ? 'expired' : 'cancelled'
      assert.equal(manager.getTask(task.id)?.state, expectedState)
      assert.equal(manager.getTask(task.id)?.result, undefined, 'Cancelled speech must not acquire a successful delivery result')
      const events = store.events(record.executionId)
      const receipts = events.filter(event => event.kind === 'work_result')
      assert.equal(receipts.length, 1)
      assert.equal((receipts[0].payload as any).result.state, expectedState)
      assert.equal(events.filter(event => event.kind === 'physical_result').length, 0)
      assert.equal(store.get(record.executionId).status, 'completed', 'Only the exhausted workflow delivery is settled')
      assert.equal(store.get(record.executionId).checkpointVersion, checkpointVersion)
      assert.equal(calls, phase === 'abort' || phase === 'return-after-cancel' ? 1 : 0)
      assert.equal(manager.getAllTasks().length, 0)
      await deliverDurableWorkReceipt(manager.getTask(task.id)!, manager, store)
      assert.deepEqual(store.events(record.executionId), events, 'Receipt replay must reuse the committed outcome')
      assert.deepEqual(errors, [])
    } finally {
      await engine?.stop()
      store.close()
    }
  })
}

test('terminal display recovery settles finished old graphs without rerunning them or claiming physical success', async () => {
  const username = 'display-delivery-recovery'
  authenticate(username)
  for (const phase of ['unknown', 'interrupted', 'cancelled', 'parent-cancelled'] as const) {
    const store = openExecutionStore(username)
    const manager = new UnifiedQueueManager()
    const record = store.create(username, definition)
    const lease = store.claim(record.executionId, definition)
    const effectId = randomUUID()
    const actionId = randomUUID()
    try {
      const saver = new ExecutionCheckpointer(store, lease)
      await saver.put({ configurable: { thread_id: record.executionId } }, {
        v: 4, id: randomUUID(), ts: new Date().toISOString(),
        channel_values: { queue: [], nodeEntries: [['face', { status: 'completed', outputs: { success: true } }]],
          executionTransition: { transitionId: randomUUID(), dispatches: [{ effectId, actionId, kind: 'coordinator_work',
            payload: { type: 'environment_command', handler: 'environment.command', resource: 'environment-display:body',
              source: 'environment', username, input: { id: actionId, type: 'faceExpression', sessionId: 'body', expression: 'thinking' } } }] } },
        channel_versions: {}, versions_seen: {},
      }, { source: 'loop', step: 0, parents: {} })
      const task = manager.enqueue(executionWorkInput(store, store.dispatch(effectId)))
      store.acknowledgeAdmission(effectId, task.id)
      if (phase === 'cancelled' || phase === 'parent-cancelled') manager.cancel(task.id, 'Superseded before dispatch')
      else {
        assert.ok(manager.claim(task.id))
        store.recordActionAcceptance(effectId, manager.getTask(task.id)!)
        if (phase === 'unknown') {
          store.appendEvent(record.executionId, { eventId: 'old-unknown', kind: 'physical_result', actionId, workItemId: task.id,
            payload: { feedback: { type: 'outcome_unknown', message: 'No acknowledgement' } } })
          store.db.prepare("UPDATE execution_outbox SET status='outcome_unknown' WHERE effect_id=?").run(effectId)
          // Persist the pre-repair wait as a real restart fixture.
          manager.wait(task.id, 'outcome_unknown: No acknowledgement')
        }
      }
      store.settle(lease, 'completed')
      store.release(lease)
      assert.equal(store.get(record.executionId).waitingReason, 'effect_delivery')
      if (phase === 'parent-cancelled') {
        store.cancel(record.executionId, { eventId: 'user-cancel', kind: 'user_cancelled', payload: {} })
        store.appendEvent(record.executionId, { eventId: `work:${task.id}:undispatched`, kind: 'dispatch_cancelled', workItemId: task.id,
          payload: { effectId, reason: 'Execution ended before work started' } })
      }
      const checkpointVersion = store.get(record.executionId).checkpointVersion
      const restarted = new UnifiedQueueManager()
      restarted.importState(JSON.parse(JSON.stringify(manager.exportState())))
      // Notice delivery has its own tests; this fixture has no System Buffer graph.
      restarted.acknowledgeFailureNotice(task.id)
      await recoverDurableExecutions(restarted, 30)
      await recoverDurableExecutions(restarted, 30)
      const final = store.get(record.executionId)
      assert.equal(final.status, phase === 'parent-cancelled' ? 'cancelled' : 'completed', phase)
      assert.equal(final.checkpointVersion, checkpointVersion, 'delivery must not execute graph/model nodes')
      assert.equal(final.ownerGeneration, lease.generation)
      assert.equal(store.pendingDispatches().filter(effect => effect.executionId === record.executionId).length, 0)
      assert.equal(store.events(record.executionId).filter(event => event.kind === 'work_result').length, 1)
      assert.equal(store.events(record.executionId).filter(event => event.kind === 'physical_result').length, phase === 'unknown' ? 1 : 0)
      if (phase === 'unknown') assert.equal((store.event(record.executionId, 'old-unknown').payload as any).feedback.type, 'outcome_unknown')
      if (phase === 'parent-cancelled') assert.equal((store.event(record.executionId, `work:${task.id}:undispatched`).payload as any).reason, 'Execution ended before work started')
      if (phase === 'cancelled') assert.ok(store.events(record.executionId).some(event => event.kind === 'dispatch_cancelled'))
      assert.ok(restarted.getAllTasks().every(task => task.handler !== 'graph.resume'))
      // The first actual adapter receipt can arrive after interrupted display delivery settled.
      if (phase === 'interrupted') {
        const receipt = restarted.getTask(task.id)!
        store.deliverActionResult(record.executionId, actionId, { eventId: 'late-applied', kind: 'physical_result', actionId,
          workItemId: task.id, payload: { feedback: { type: 'completed' } } }, false, false, receipt)
        assert.equal(store.get(record.executionId).status, 'completed')
      }
    } finally { store.close() }
  }
})

for (const format of ['result-only', 'confirmation-and-result', 'unsettled'] as const) {
  test(`cancelled unstarted speech recovers across restart without another dispatch (${format})`, async () => {
    const username = `cancelled-speech-${format}`
    authenticate(username)
    const manager = new UnifiedQueueManager()
    const entry = await fixture(username, 'environment.command', true, { type: 'speak', speechArtifactId: 'fixture-audio' })
    const store = openExecutionStore(username)
    try {
      const task = manager.enqueue(executionWorkInput(store, store.dispatch(entry.effectId)))
      store.acknowledgeAdmission(entry.effectId, task.id)
      const lease = store.claim(entry.executionId, definition)
      store.settle(lease, 'failed')
      store.release(lease)
      manager.cancel(task.id, 'Parent execution ended before work started')
      const receipt = manager.getTask(task.id)!
      if (format === 'confirmation-and-result') store.confirmUndispatched(entry.effectId, receipt)
      if (format !== 'unsettled') {
        // The incident records contain this correlated cancellation result,
        // without a separate dispatch_cancelled marker.
        store.deliverActionResult(entry.executionId, task.input.id, {
          eventId: `work:${task.id}:not-sent`, kind: 'physical_result', actionId: task.input.id,
          workItemId: task.id, payload: { action: task.input, feedback: {
            id: `work:${task.id}:not-sent`, actionId: task.input.id, type: 'cancelled',
            timestamp: receipt.completedAt, message: receipt.cancellationReason,
            data: { producer: 'work-coordinator', delivery: { outcome: 'not_sent' } },
          } },
        }, false, true)
      }
      const recorded = store.events(entry.executionId)
      await recoverDurableExecutions(manager, 30)
      if (format !== 'unsettled') assert.deepEqual(store.events(entry.executionId), recorded,
        'An already recorded cancellation requires no additional marker')
      const afterRecovery = store.events(entry.executionId)
      const beforeVersion = store.db.pragma('data_version', { simple: true })
      const restarted = new UnifiedQueueManager()
      restarted.importState(JSON.parse(JSON.stringify(manager.exportState())))
      await recoverDurableExecutions(restarted, 30)
      await deliverDurableWorkReceipt(restarted.getTask(task.id)!, {
        enqueue() { throw new Error('A cancelled receipt must not enqueue work') },
        acknowledgeResult: id => restarted.acknowledgeResult(id),
      }, store)
      assert.deepEqual(store.events(entry.executionId), afterRecovery)
      assert.equal(store.db.pragma('data_version', { simple: true }), beforeVersion,
        'Repeated startup recovery must not rewrite settled cancellation records')
      assert.equal(store.dispatch(entry.effectId).status, 'completed', 'Delivery bookkeeping is settled')
      assert.equal(store.get(entry.executionId).status, 'failed', 'The failed workflow stays failed')
      assert.equal(store.pendingDispatches().length, 0)
      assert.equal(afterRecovery.filter(event => event.kind === 'physical_result').length, 1)
      const result = afterRecovery.find(event => event.kind === 'physical_result')!.payload as any
      assert.equal(result.feedback.type, 'cancelled', 'Settled bookkeeping does not mean successful playback')
      assert.equal(result.feedback.data.delivery.outcome, 'not_sent')
      assert.equal(restarted.getAllTasks().length, 0)
    } finally { store.close() }
  })
}

test('pre-dispatch cancelled and expired move environment_command receipts unblock waiting parent executions', async () => {
  for (const terminalKind of ['cancelled', 'expired'] as const) {
    const username = `pre-dispatch-move-${terminalKind}`
    authenticate(username)
    const manager = new UnifiedQueueManager()
    const entry = await fixture(username, 'environment.command', true, { type: 'move', direction: 'forward' })
    const store = openExecutionStore(username)
    try {
      const lease = store.claim(entry.executionId, definition)
      store.settle(lease, 'waiting', 'physical_result')
      store.release(lease)

      const task = manager.enqueue(executionWorkInput(store, store.dispatch(entry.effectId)))
      store.acknowledgeAdmission(entry.effectId, task.id)
      if (terminalKind === 'cancelled') {
        manager.cancel(task.id, 'Superseded by semantic stop')
      } else {
        manager.expire(task.id)
      }

      await deliverDurableWorkReceipt(manager.getTask(task.id)!, manager, store)
      assert.equal(store.dispatch(entry.effectId).status, 'completed')
      const physical = store.events(entry.executionId).find(e => e.kind === 'physical_result')
      assert.ok(physical, `Pre-dispatch ${terminalKind} move must record a physical_result to wake its waiting parent`)
      const fb = (physical.payload as any).feedback
      assert.equal(fb.type, terminalKind)
      assert.equal(fb.data.delivery.outcome, 'not_sent')
      assert.equal(
        manager.getAllTasks().filter(work => work.handler === 'graph.resume' && work.durable?.executionId === entry.executionId).length,
        1,
        'Waiting parent must receive a graph.resume wake instead of deadlocking',
      )
    } finally {
      store.close()
    }
  }
})

test('terminal execution_event conflict marks outbox rejected/cancelled, unblocks later dispatches, and allows pruning', async () => {
  const { validateSvelteFlowGraph } = await import('../graph/cognitive-graph-schema.js')
  const { executionDefinition } = await import('./graph-contract.js')
  const { defineNode, nodeExecutors, nodeRegistry } = await import('../nodes/index.js')
  const conflictReceiver = defineNode({
    id: 'test_conflict_event_receiver',
    name: 'Test Conflict Receiver',
    category: 'utility',
    description: 'Test-only event input receiver for conflict recovery',
    execution: { eventInput: true },
    inputs: [],
    outputs: [{ name: 'invocation', type: 'object' }],
    properties: { drain: true },
    propertySchemas: { drain: { type: 'boolean', default: true } },
    async execute() { return { invocation: null } },
  })
  nodeRegistry.set(conflictReceiver.id, conflictReceiver)
  nodeExecutors.set(conflictReceiver.id, conflictReceiver.execute)
  const username = 'execution-event-conflict'
  authenticate(username)
  const store = openExecutionStore(username)
  const manager = new UnifiedQueueManager()
  try {
    const handoffGraph = validateSvelteFlowGraph({
      version: '1.0',
      format: 'svelte-flow',
      name: 'Handoff conflict receiver',
      scheduler: {
        version: 1,
        activation: 'demand',
        skippedState: 'explicit',
        sideEffectOrder: 'serial-topological',
        maxLoopIterations: 5,
        eventInputNodeId: 'receive',
      },
      nodes: [{
        id: 'receive',
        type: 'utilityNode',
        position: { x: 0, y: 0 },
        data: {
          nodeType: conflictReceiver.id,
          label: 'Receive',
          activation: { mode: 'always' },
          properties: { drain: true },
        },
      }],
      edges: [],
    })
    const handoffDef = executionDefinition(handoffGraph)
    // Target execution completes before sender's execution_event is relayed.
    const target = store.enter(username, handoffDef, `target-${randomUUID()}`, {
      graph: handoffGraph,
      context: {},
    })
    const targetLease = store.claim(target.executionId, handoffDef)
    store.settle(targetLease, 'completed')
    store.release(targetLease)

    const sender = store.create(username, definition)
    const senderLease = store.claim(sender.executionId, definition)
    const eventEffectId = `handoff-${randomUUID()}`
    const followUpEffectId = `followup-${randomUUID()}`
    const saver = new ExecutionCheckpointer(store, senderLease)
    await saver.put(
      { configurable: { thread_id: sender.executionId } },
      {
        v: 4, id: randomUUID(), ts: new Date().toISOString(),
        channel_values: {
          queue: [],
          executionTransition: {
            transitionId: randomUUID(),
            dispatches: [
              {
                effectId: eventEffectId,
                kind: 'execution_event',
                payload: { executionId: target.executionId, kind: 'user_steering', context: { userMessage: 'too late' } },
              },
              {
                effectId: followUpEffectId,
                kind: 'coordinator_work',
                payload: { type: 'generic', handler: 'fixture.after', resource: 'local-llm', source: 'system', username, input: {} },
              },
            ],
          },
        },
        channel_versions: {}, versions_seen: {},
      },
      { source: 'loop', step: 0, parents: {} },
    )
    store.settle(senderLease, 'completed')
    store.release(senderLease)

    // Relaying must not fail head-of-line on the terminal conflict; it must reject the dead
    // execution_event and proceed to admit the subsequent coordinator_work dispatch.
    await relayExecutionOutbox(store, sender.executionId, async input => manager.enqueue(input))
    assert.equal(store.dispatch(eventEffectId).status, 'cancelled')
    assert.equal(store.dispatch(followUpEffectId).status, 'admitted')
    const rejectedEvent = store.events(sender.executionId).find(e => e.kind === 'execution_event_rejected')
    assert.ok(rejectedEvent)
    assert.equal((rejectedEvent.payload as any).targetExecutionId, target.executionId)

    // Once follow-up completes, sender can be pruned (not blocked forever by a pending execution_event).
    const followUpWorkId = store.dispatch(followUpEffectId).workItemId!
    manager.claim(followUpWorkId)
    manager.complete(followUpWorkId, true, {})
    await deliverDurableWorkReceipt(manager.getTask(followUpWorkId)!, manager, store)
    assert.equal(store.get(sender.executionId).status, 'completed')
    await saver.deleteThread(sender.executionId)
    assert.equal(store.find(sender.executionId), null)
  } finally {
    nodeRegistry.delete(conflictReceiver.id)
    nodeExecutors.delete(conflictReceiver.id)
    store.close()
  }
})

test('independent child cancelTask does not cancel parent execution, and cancelTask succeeds even if execution storage is locked', async () => {
  const { QueueSystem } = await import('../queue/queue-system.js')
  const username = 'independent-child-cancel'
  authenticate(username)
  const store = openExecutionStore(username)
  const manager = new UnifiedQueueManager()
  try {
    const parent = store.create(username, definition)
    const childExec = store.create(username, definition)
    const independentTask = manager.enqueue({
      type: 'generic',
      handler: 'agent.reflector',
      resource: 'local-llm',
      source: 'system',
      username,
      input: {},
      durable: {
        executionId: parent.executionId,
        effectId: 'independent-child-effect',
        scope: 'independent',
        recovery: 'reconcile',
      },
    })
    assert.ok(manager.claim(independentTask.id))
    manager.attachExecution(independentTask.id, childExec.executionId)

    const system = Object.assign(Object.create(QueueSystem.prototype), {
      queueManager: manager,
      emit: () => true,
    }) as InstanceType<typeof QueueSystem>

    const cancelled = system.cancelTask(independentTask.id, 'Cancel independent child')
    assert.ok(cancelled?.cancellationRequestedAt)
    assert.equal(store.get(childExec.executionId).status, 'cancelled', 'Child execution itself must be cancelled')
    assert.equal(store.get(parent.executionId).status, 'running', 'Parent execution must NOT be cancelled when an independent child task is cancelled')

    // Even when execution storage fails/is locked, cancelTask still cancels the queue task itself.
    const lockedTask = manager.enqueue({
      type: 'generic',
      handler: 'fixture.locked-cancel',
      resource: 'local-llm',
      source: 'system',
      username,
      input: {},
      durable: {
        executionId: 'missing-or-retired-execution',
        effectId: 'missing-effect',
        recovery: 'resume',
      },
    })
    const cancelledDespiteError = system.cancelTask(lockedTask.id, 'Operator cancel')
    assert.equal(cancelledDespiteError?.state, 'cancelled')
  } finally {
    store.close()
  }
})

test('recovery treats queued graph.resume tasks as claimed and avoids duplicate recovery dispatches', async () => {
  const username = 'queued-resume-claimed'
  authenticate(username)
  const store = openExecutionStore(username)
  const manager = new UnifiedQueueManager()
  try {
    const exec = store.create(username, definition)
    store.requestRecovery(exec.executionId)
    const [initial] = store.pendingDispatches(exec.executionId)
    const task = manager.enqueue(executionWorkInput(store, initial))
    store.acknowledgeAdmission(initial.effectId, task.id)

    await recoverDurableExecutions(manager, 30)
    await recoverDurableExecutions(manager, 30)
    assert.equal(
      store.dispatches(exec.executionId).filter(d => d.kind === 'graph_resume').length,
      1,
      'Queued graph.resume targeting execution must be recognized as claimed without creating duplicate recovery rows',
    )
  } finally {
    store.close()
  }
})

test('interrupted environment.tools reconciles against its child workflow across restart instead of parking forever in outcome_unknown', async () => {
  const username = 'tools-recovery-profile'
  authenticate(username)

  // 1. Pre-entry interruption (no child execution created yet) safely releases for redelivery.
  const preEntryParent = await fixture(username, 'environment.tools')
  let preEntryTaskId = ''
  {
    const manager = new UnifiedQueueManager()
    const store = openExecutionStore(username)
    try {
      const lease = store.claim(preEntryParent.executionId, definition)
      const task = manager.enqueue({
        ...executionWorkInput(store, store.dispatch(preEntryParent.effectId)),
        type: 'big_brother_escalation',
        handler: 'environment.tools',
        resource: 'big-brother-tools',
        durable: {
          executionId: preEntryParent.executionId,
          effectId: preEntryParent.effectId,
          scope: 'independent',
          recovery: 'reconcile',
        },
      })
      preEntryTaskId = task.id
      store.acknowledgeAdmission(preEntryParent.effectId, task.id)
      store.settle(lease, 'completed')
      store.release(lease)
      assert.ok(manager.claim(task.id))
    } finally {
      store.close()
    }
    const restarted = new UnifiedQueueManager()
    restarted.importState(JSON.parse(JSON.stringify(manager.exportState())))
    assert.equal(restarted.getTask(preEntryTaskId)?.state, 'waiting')
    assert.equal(restarted.getTask(preEntryTaskId)?.waitingReason, 'outcome_unknown')
    await recoverDurableExecutions(restarted, 30)
    assert.equal(restarted.getTask(preEntryTaskId)?.state, 'queued', 'Unentered environment.tools work must requeue cleanly')
  }

  // 2. Post-entry interruption: parked outcome_unknown parent does not block child recovery, and settles once child fails or completes.
  for (const childOutcome of ['failed', 'completed'] as const) {
    const parent = await fixture(username, 'environment.tools')
    const manager = new UnifiedQueueManager()
    const store = openExecutionStore(username)
    let taskId = ''
    let childExecutionId = ''
    try {
      const parentLease = store.claim(parent.executionId, definition)
      const task = manager.enqueue({
        ...executionWorkInput(store, store.dispatch(parent.effectId)),
        type: 'big_brother_escalation',
        handler: 'environment.tools',
        resource: 'big-brother-tools',
        durable: {
          executionId: parent.executionId,
          effectId: parent.effectId,
          scope: 'independent',
          recovery: 'reconcile',
        },
      })
      taskId = task.id
      store.acknowledgeAdmission(parent.effectId, task.id)
      store.settle(parentLease, 'completed')
      store.release(parentLease)
      assert.ok(manager.claim(task.id))

      const child = store.create(username, { ...definition, graphId: 'Big Brother Tool Workflow' })
      childExecutionId = child.executionId
      manager.attachExecution(task.id, child.executionId)
    } finally {
      store.close()
    }

    const restarted = new UnifiedQueueManager()
    restarted.importState(JSON.parse(JSON.stringify(manager.exportState())))
    assert.equal(restarted.getTask(taskId)?.state, 'waiting')
    assert.equal(restarted.getTask(taskId)?.waitingReason, 'outcome_unknown')

    // First sweep requests recovery on the unleased running child despite the parked outcome_unknown parent.
    await recoverDurableExecutions(restarted, 30)
    const verifyStore = openExecutionStore(username)
    try {
      const recoveryDispatches = verifyStore.dispatches(childExecutionId).filter(d => d.kind === 'graph_resume')
      assert.equal(recoveryDispatches.length, 1, 'Parked outcome_unknown parent must not block child recovery')
      const resumeEffect = recoveryDispatches[0]!
      const resumeTask = restarted.getTask(resumeEffect.workItemId!)!
      assert.ok(restarted.claim(resumeTask.id))
      if (childOutcome === 'failed') {
        restarted.complete(resumeTask.id, false, {
          code: 'execution_conflict',
          message: 'Saved execution does not match the executable graph/schema/node versions',
          retryable: false,
        })
      } else {
        const childLease = verifyStore.claim(childExecutionId, verifyStore.get(childExecutionId).definition)
        verifyStore.settle(childLease, 'completed')
        verifyStore.release(childLease)
        restarted.complete(resumeTask.id, true, { executionId: childExecutionId, status: 'completed' })
      }
      await deliverDurableWorkReceipt(restarted.getTask(resumeTask.id)!, restarted, verifyStore)
    } finally {
      verifyStore.close()
    }

    // Second sweep reconciles the interrupted environment.tools work item to match its child's terminal status.
    await recoverDurableExecutions(restarted, 30)
    const finalStore = openExecutionStore(username)
    try {
      assert.equal(finalStore.dispatch(parent.effectId).status, 'completed')
      const terminalEvent = finalStore.event(parent.executionId, `work:${taskId}:terminal`)
      const resultPayload = (terminalEvent.payload as { result: { state: string; error?: { code?: string } } }).result
      assert.equal(resultPayload.state, childOutcome)
      if (childOutcome === 'failed') {
        assert.equal(resultPayload.error?.code, 'execution_conflict')
      }
      const lingering = restarted.getAllTasks().filter(item => item.id === taskId)
      assert.equal(lingering.length, 0, 'Reconciled environment.tools task must not remain active/waiting in queue')
    } finally {
      finalStore.close()
    }
  }
})
