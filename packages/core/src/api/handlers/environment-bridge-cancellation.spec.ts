import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { UnifiedRequest } from '../types.js';
import { randomUUID } from 'node:crypto';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-bridge-cancellation-'));
assert.equal(fs.realpathSync(root), root);
process.env.METAHUMAN_ROOT = root;
process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = 'isolated-cancellation-fixture';
globalThis.fetch = async () => { throw new Error('Network access is forbidden in this fixture'); };
const { ROOT } = await import('../../storage/path-builder.js');
assert.equal(ROOT, root, 'No domain owner may load outside the isolated runtime');
const { eventBus } = await import('../../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { setAuditEnabled } = await import('../../system/audit.js');
setAuditEnabled(false);
const { getQueueManager } = await import('../../queue/unified-queue-manager.js');
const { persistQueueState, loadQueueState } = await import('../../queue/queue-persister.js');
const bridge = await import('../../environment-interface/store.js');
const { handleEnvironmentBridgeStream } = await import('./environment-bridge.js');
const { beginAuthenticatedRuntime } = await import('../../auth/sessions.js');
beginAuthenticatedRuntime();
const { getQueueSystem } = await import('../../queue/queue-system.js');
const { openExecutionStore } = await import('../../durable-execution/storage.js');
const { handleDeleteQueueTask, handleClearQueueTasks, handleCancelQueueExecution, handleQueueStream } = await import('./unified-queue.js');
const manager = getQueueManager();
manager.setOnQueueChange(() => persistQueueState(manager.exportState()));

test('queue Cancel and Cancel pending cancel the saved workflow, not only its wake job', async () => {
  const username = 'cancellation-owner';
  const system = getQueueSystem();
  const request = (id?: string): UnifiedRequest => ({ path: '/api/unified-queue/tasks/' + (id ?? ''),
    method: id ? 'DELETE' : 'POST', params: id ? { id } : {},
    user: { userId: username, username, role: 'owner', isAuthenticated: true } });
  for (const bulk of [false, true]) {
    const store = openExecutionStore(username);
    try {
      const definition = { graphId: 'saved-fixture', graphHash: 'old', runtimeVersion: 'old', checkpointSchemaVersion: 1, nodeVersions: {} };
      const record = store.enter(username, definition, randomUUID(), { graph: {}, context: { cognitiveMode: 'environment' } });
      const lease = store.claim(record.executionId, definition);
      store.settle(lease, 'waiting', 'user_or_autonomy'); store.release(lease);
      const work = manager.enqueue({ type: 'generic', handler: 'graph.resume', username,
        input: { executionId: record.executionId } });
      const response = bulk ? await handleClearQueueTasks(request()) : await handleDeleteQueueTask(request(work.id));
      assert.equal(response.status, 200);
      assert.equal(store.get(record.executionId).status, 'cancelled');
      assert.equal(manager.getTask(work.id)?.state, 'cancelled');
      assert.throws(() => store.deliverEvent(record.executionId,
        { eventId: 'late', kind: 'autonomy_trigger', payload: {} }), /finished before input admission/);
      assert.equal(store.findEvent(record.executionId, 'late'), null, 'Cancelled executions cannot acknowledge new input');
      assert.equal(store.pendingDispatches().length, 0);
      assert.ok(!response.data.snapshot.executions.some((entry: any) => entry.executionId === record.executionId),
        'Cancelled workflows leave the Queue view while their durable record remains');
      assert.equal('history' in response.data.snapshot, false);
    } finally { store.close(); }
  }
  await system.dispose();
});

test('a saved workflow with no queued job remains cancellable and profile scoped', async () => {
  const { handleHttpRequest } = await import('../adapters/http.js');
  const username = 'saved-owner';
  const store = openExecutionStore(username);
  try {
    const definition = { graphId: 'saved-fixture', graphHash: 'old', runtimeVersion: 'old', checkpointSchemaVersion: 1, nodeVersions: {} };
    const execution = store.create(username, definition);
    const lease = store.claim(execution.executionId, definition);
    store.settle(lease, 'waiting', 'user_or_autonomy'); store.release(lease);
    const request: UnifiedRequest = { path: '/api/unified-queue/executions/' + execution.executionId,
      method: 'DELETE', params: { id: execution.executionId },
      user: { userId: username, username, role: 'owner', isAuthenticated: true } };
    assert.equal((await handleCancelQueueExecution({ ...request, user: { ...request.user, isAuthenticated: false } })).status, 401);
    assert.equal((await handleCancelQueueExecution({ ...request, user: { ...request.user, username: 'different-owner' } })).status, 404);
    const response = await handleHttpRequest({ path: request.path, method: 'DELETE', headers: { host: '127.0.0.1:4321' },
      resolvedUser: request.user, userContextEstablished: true });
    assert.equal(response.status, 200, 'The installed HTTP router extracts the execution ID from the URL');
    assert.equal(JSON.parse(String(response.body)).success, true);
    assert.equal(store.get(execution.executionId).status, 'cancelled');
    const once = store.events(execution.executionId);
    assert.equal((await handleCancelQueueExecution(request)).status, 200);
    assert.deepEqual(store.events(execution.executionId), once);
  } finally { store.close(); }
});

test('saved-only cancellation wakes the activity observer and updates viewers without depending on them', async (t) => {
  const { ACTIVITY_STATE_FILE } = await import('../../system/system-activity.js');
  const system = getQueueSystem();
  const readExecutions = system.getExecutions.bind(system);
  for (const brokenViewer of [false, true]) {
    const username = 'cancel-wake-owner';
    const store = openExecutionStore(username);
    const controller = new AbortController();
    let watcher: fs.FSWatcher | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stream: AsyncIterator<string> | undefined;
    try {
      const definition = { graphId: 'wake-fixture', graphHash: 'current', runtimeVersion: 'current', checkpointSchemaVersion: 1, nodeVersions: {} };
      const execution = store.create(username, definition);
      const lease = store.claim(execution.executionId, definition);
      store.settle(lease, 'waiting', 'user_or_autonomy'); store.release(lease);
      const request: UnifiedRequest = { path: '/api/unified-queue/executions/' + execution.executionId,
        method: 'DELETE', params: { id: execution.executionId },
        user: { userId: username, username, role: 'owner', isAuthenticated: true } };
      const response = await handleQueueStream({ ...request, signal: controller.signal,
        user: { ...request.user, username: brokenViewer ? 'unreadable-viewer' : username } });
      stream = response.stream![Symbol.asyncIterator]();
      await stream.next();
      const update = stream.next();
      const mock = t.mock.method(system, 'getExecutions', (profile: string, terminalHistoryCount?: number) => {
        if (profile === 'unreadable-viewer') throw new Error('Viewer storage unavailable');
        return readExecutions(profile, terminalHistoryCount);
      });
      fs.mkdirSync(path.dirname(ACTIVITY_STATE_FILE), { recursive: true });
      const changed = new Promise<void>((resolve, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error('Cancellation did not wake activity observers')); }, 1500);
        watcher = fs.watch(path.dirname(ACTIVITY_STATE_FILE), (_, filename) => {
          if (filename?.toString() === path.basename(ACTIVITY_STATE_FILE)) resolve();
        });
      });
      assert.equal((await handleCancelQueueExecution(request)).status, 200);
      await changed;
      const packet = JSON.parse((await update).value!.match(/^data: (.+)$/m)![1]);
      assert.equal(packet.type, brokenViewer ? 'error' : 'execution_cancelled');
      if (brokenViewer) assert.equal(packet.error, 'Viewer storage unavailable');
      else {
        // Cancellation and the Trigger Manager's activity update share one
        // delivered batch; its last event carries the current projection.
        const projection = packet.snapshot ? packet : JSON.parse((await stream.next()).value!.match(/^data: (.+)$/m)![1]);
        if (projection !== packet) assert.equal(projection.type, 'trigger-state');
        assert.ok(!projection.snapshot.executions.some((entry: any) => entry.executionId === execution.executionId),
          'The cancellation update removes finished work from the Queue view');
      }
      assert.equal(JSON.parse(fs.readFileSync(ACTIVITY_STATE_FILE, 'utf8')).username, username);
      assert.equal(store.get(execution.executionId).status, 'cancelled');
      assert.ok(!manager.getAllTasks().some(task => task.graphExecutions?.includes(execution.executionId)), 'No synthetic work item is required to wake Full Auto');
      mock.mock.restore();
    } finally {
      clearTimeout(timer); watcher?.close(); controller.abort(); await stream?.return?.(); store.close();
    }
  }
});

test('unreachable physical work keeps its uncertainty until explicit owner confirmation', async () => {
  const task = manager.enqueue({ type: 'environment_command', handler: 'environment.command', username: 'physical-owner',
    input: { id: randomUUID(), sessionId: 'absent-body', type: 'requestMotion', description: 'walk' } });
  assert.ok(manager.claim(task.id));
  manager.wait(task.id, 'outcome_unknown: Acknowledgement lost');
  const request: UnifiedRequest = { path: '/api/unified-queue/tasks/' + task.id, method: 'DELETE', params: { id: task.id },
    user: { userId: 'physical-owner', username: 'physical-owner', role: 'owner', isAuthenticated: true } };
  const cancel = await handleDeleteQueueTask(request);
  assert.equal(cancel.status, 200);
  assert.equal(cancel.data.task.state, 'waiting');
  assert.ok(cancel.data.task.cancellationRequestedAt);
  assert.equal(cancel.data.task.robotSessionId, 'absent-body');
  assert.equal((await handleDeleteQueueTask({ ...request, body: { confirmStopped: true },
    user: { ...request.user, role: 'standard' } })).status, 403);
  const confirmation = await handleDeleteQueueTask({ ...request, body: { confirmStopped: true } });
  assert.equal(confirmation.status, 200);
  assert.equal(confirmation.data.task.state, 'cancelled');
  assert.equal(manager.getTask(task.id)?.result?.feedback?.data?.producer, 'owner_confirmation');
  const persisted = loadQueueState()!;
  manager.importState(persisted);
  assert.equal(manager.getTask(task.id)?.state, 'cancelled');
  assert.equal(manager.getTask(task.id)?.result?.feedback?.data?.confirmedBy, 'physical-owner');
});

test('Cancel pending includes global system jobs but leaves actively executing workflows alone', async () => {
  const username = 'bulk-owner';
  const store = openExecutionStore(username);
  const definition = { graphId: 'bulk-fixture', graphHash: 'current', runtimeVersion: 'current', checkpointSchemaVersion: 1, nodeVersions: {} };
  const record = store.create(username, definition);
  const lease = store.claim(record.executionId, definition);
  const running = manager.enqueue({ type: 'generic', handler: 'fixture.active', username, input: {} });
  assert.ok(manager.claim(running.id));
  manager.attachExecution(running.id, record.executionId);
  const waiting = manager.enqueue({ type: 'generic', handler: 'graph.resume', username, input: { executionId: record.executionId } });
  const systemWork = manager.enqueue({ type: 'generic', handler: 'fixture.system', username: 'system', input: {} });
  const request: UnifiedRequest = { path: '/api/unified-queue/clear', method: 'POST',
    user: { userId: username, username, role: 'owner', isAuthenticated: true } };
  try {
    assert.equal((await handleClearQueueTasks({ ...request, user: { ...request.user, role: 'standard' } })).status, 403);
    const result = await handleClearQueueTasks(request);
    assert.equal(result.status, 200);
    assert.equal(manager.getTask(systemWork.id)?.state, 'cancelled');
    assert.equal(manager.getTask(running.id)?.state, 'leased');
    assert.equal(manager.getTask(waiting.id)?.state, 'queued');
    assert.equal(store.get(record.executionId).status, 'running');
  } finally {
    store.release(lease); store.close();
    manager.complete(running.id, true, {}); manager.cancel(waiting.id);
  }
});

test('owner stop confirmation and delayed adapter evidence remain distinct and idempotent', async () => {
  const { ExecutionCheckpointer } = await import('../../durable-execution/checkpointer.js');
  const { executionWorkInput } = await import('../../durable-execution/coordinator-outbox.js');
  for (const adapterFirst of [false, true]) {
    const username = 'durable-stop-owner';
    const store = openExecutionStore(username);
    try {
      const definition = { graphId: 'stop-fixture', graphHash: 'current', runtimeVersion: 'current', checkpointSchemaVersion: 1, nodeVersions: {} };
      const execution = store.create(username, definition);
      const lease = store.claim(execution.executionId, definition);
      const effectId = randomUUID();
      const input = { id: randomUUID(), sessionId: randomUUID(), type: 'requestMotion', description: 'walk' };
      await new ExecutionCheckpointer(store, lease).put({ configurable: { thread_id: execution.executionId } }, {
        v: 4, id: randomUUID(), ts: new Date().toISOString(), channel_versions: {}, versions_seen: {},
        channel_values: { executionTransition: { transitionId: randomUUID(), dispatches: [{ effectId,
          actionId: input.id, kind: 'coordinator_work', payload: { type: 'environment_command', handler: 'environment.command', username, input },
        }] } },
      }, { source: 'loop', step: 0, parents: {} });
      store.settle(lease, 'waiting', 'robot_result'); store.release(lease);
      const task = manager.enqueue(executionWorkInput(store, store.dispatch(effectId)));
      store.acknowledgeAdmission(effectId, task.id);
      assert.ok(manager.claim(task.id));
      store.recordActionAcceptance(effectId, task);
      manager.wait(task.id, 'outcome_unknown: Acknowledgement lost');
      const request: UnifiedRequest = { path: '/api/unified-queue/tasks/' + task.id, method: 'DELETE', params: { id: task.id },
        user: { userId: username, username, role: 'owner', isAuthenticated: true } };
      assert.equal((await handleDeleteQueueTask(request)).status, 200);
      const feedback = { id: randomUUID(), actionId: input.id, timestamp: new Date().toISOString(),
        type: 'completed' as const, message: 'Adapter result', data: { producer: 'robot-adapter' } };
      if (adapterFirst) bridge.recordEnvironmentActionResult(feedback);
      const confirmation = await handleDeleteQueueTask({ ...request, body: { confirmStopped: true } });
      assert.equal(confirmation.status, 200);
      assert.equal(confirmation.data.task.state, adapterFirst ? 'completed' : 'cancelled');
      if (!adapterFirst) {
        const ownerEvent = store.events(execution.executionId).find(event => event.eventId === `owner-stopped:${task.id}`)!;
        assert.equal((ownerEvent.payload as any).feedback.data.producer, 'owner_confirmation');
        assert.ok(bridge.recordEnvironmentActionResult(feedback));
        assert.equal(store.event(execution.executionId, feedback.id).parentEventId, ownerEvent.eventId);
      }
      const events = store.events(execution.executionId);
      assert.ok(bridge.recordEnvironmentActionResult(feedback));
      assert.equal((await handleDeleteQueueTask({ ...request, body: { confirmStopped: true } })).status, 200);
      assert.deepEqual(store.events(execution.executionId), events);
      assert.equal(store.get(execution.executionId).status, 'cancelled');
      assert.deepEqual(store.pendingDispatches(), [], 'Late evidence never revives the cancelled objective');
    } finally { store.close(); }
  }
});

function decode(chunk: string) {
  const event = chunk.match(/^event: (.+)$/m)?.[1];
  const data = JSON.parse(chunk.match(/^data: (.+)$/m)![1]);
  return { event, data };
}

test('user input interrupts robot rendering and playback through the shared speech owner', async () => {
  const { beginTTSUserTurn, getTTSQueueState } = await import('../../tts/delivery-queue.js');
  const username = 'speech-turn-owner', sessionId = randomUUID();
  const generation = getTTSQueueState(username).generation;
  const render = (requestId: string, value = generation) => manager.enqueue({ type: 'generic', handler: 'tts.robot-speech',
    username, input: { requestId, sessionId, generation: value } });
  const rendering = render('old'); manager.claim(rendering.id);
  const playing = manager.enqueue({ type: 'environment_command', username, resource: `environment-speech:${sessionId}`,
    input: { type: 'speak', sessionId, id: randomUUID(), metadata: { speechRequestId: 'old' } } });
  manager.claim(playing.id);
  const turn = beginTTSUserTurn(username)!;
  assert.ok(rendering.cancellationRequestedAt);
  assert.ok(playing.cancellationRequestedAt);
  assert.equal(bridge.pendingEnvironmentCancellations(sessionId).length, 1);
  const current = render('current', turn.generation);
  assert.equal(render('late-old-response').state, 'cancelled');
  assert.equal(current.state, 'queued', 'A late old response cannot interrupt the new turn');
  manager.acknowledgeCancellation(rendering.id); manager.acknowledgeCancellation(playing.id); manager.cancel(current.id);
});

test('closing a speech delivery stream reconciles its own claim and cannot interrupt a replacement connection', () => {
  const sessionId = randomUUID(), username = 'stream-owner';
  const speech = () => manager.enqueue({ type: 'environment_command', username, resource: `environment-speech:${sessionId}`,
    input: { type: 'speak', sessionId, id: randomUUID() } });
  const old = speech(); manager.claim(old.id, 'old-stream');
  bridge.releaseEnvironmentStreamWork(sessionId, 'old-stream');
  assert.ok(old.cancellationRequestedAt);
  const next = speech(); assert.ok(manager.claim(next.id, 'new-stream'));
  bridge.releaseEnvironmentStreamWork(sessionId, 'old-stream');
  assert.equal(next.state, 'leased'); assert.equal(next.cancellationRequestedAt, undefined);
  manager.acknowledgeCancellation(old.id); manager.complete(next.id, true);
});

test('cancelled unsent speech settles its durable delivery without an adapter receipt or cancelling its parent', async () => {
  const { ExecutionCheckpointer } = await import('../../durable-execution/checkpointer.js');
  const { executionWorkInput } = await import('../../durable-execution/coordinator-outbox.js');
  const { deliverDurableWorkReceipt } = await import('../../durable-execution/work-results.js');
  const username = 'unsent-speech-owner', store = openExecutionStore(username);
  try {
    const definition = { graphId: 'speech', graphHash: 'current', runtimeVersion: 'current', checkpointSchemaVersion: 1, nodeVersions: {} };
    const execution = store.create(username, definition), lease = store.claim(execution.executionId, definition);
    const effectId = randomUUID(), input = { id: randomUUID(), sessionId: randomUUID(), type: 'speak' };
    await new ExecutionCheckpointer(store, lease).put({ configurable: { thread_id: execution.executionId } }, {
      v: 4, id: randomUUID(), ts: new Date().toISOString(), channel_versions: {}, versions_seen: {},
      channel_values: { executionTransition: { transitionId: randomUUID(), dispatches: [{ effectId, actionId: input.id,
        kind: 'coordinator_work', payload: { type: 'environment_command', handler: 'environment.command', username, input } }] } },
    }, { source: 'loop', step: 0, parents: {} });
    store.settle(lease, 'waiting', 'robot_result'); store.release(lease);
    const task = manager.enqueue(executionWorkInput(store, store.dispatch(effectId)));
    store.acknowledgeAdmission(effectId, task.id); manager.interruptSpeech(username, 'new input');
    await deliverDurableWorkReceipt(task, manager, store);
    await deliverDurableWorkReceipt(task, manager, store);
    store.confirmUndispatched(effectId, task);
    assert.equal(store.dispatch(effectId).status, 'completed');
    assert.equal(store.get(execution.executionId).cancelledAt, null);
    const events = store.events(execution.executionId).filter(event => event.actionId === input.id);
    assert.equal(events.length, 1);
    assert.equal((events[0].payload as any).feedback.type, 'cancelled');
    assert.equal((events[0].payload as any).feedback.data.delivery.outcome, 'not_sent');
    assert.equal(task.startedAt, undefined);
  } finally { store.close(); }
});

test('uncertain robot speech settles terminally in Coordinator and ExecutionStore without parking in waiting', async () => {
  const { ExecutionCheckpointer } = await import('../../durable-execution/checkpointer.js');
  const { executionWorkInput } = await import('../../durable-execution/coordinator-outbox.js');
  const { deliverDurableWorkReceipt } = await import('../../durable-execution/work-results.js');
  const username = 'uncertain-speech-owner', store = openExecutionStore(username);
  try {
    const definition = { graphId: 'speech', graphHash: 'current', runtimeVersion: 'current', checkpointSchemaVersion: 1, nodeVersions: {} };
    const execution = store.create(username, definition), lease = store.claim(execution.executionId, definition);
    const effectId = randomUUID(), sessionId = randomUUID(), input = { id: randomUUID(), sessionId, type: 'speak' };
    await new ExecutionCheckpointer(store, lease).put({ configurable: { thread_id: execution.executionId } }, {
      v: 4, id: randomUUID(), ts: new Date().toISOString(), channel_versions: {}, versions_seen: {},
      channel_values: { queue: [], executionTransition: { transitionId: randomUUID(), dispatches: [{ effectId, actionId: input.id,
        kind: 'coordinator_work', payload: { type: 'environment_command', handler: 'environment.command',
          resource: `environment-speech:${sessionId}`, username, input } }] } },
    }, { source: 'loop', step: 0, parents: {} });
    const task = manager.enqueue(executionWorkInput(store, store.dispatch(effectId)));
    store.acknowledgeAdmission(effectId, task.id);
    store.settle(lease, 'completed');
    store.release(lease);
    assert.equal(store.get(execution.executionId).waitingReason, 'effect_delivery');
    assert.ok(manager.claim(task.id, `environment-adapter:${sessionId}`));
    bridge.recordEnvironmentActionResult({
      id: `accepted:${input.id}`,
      actionId: input.id,
      type: 'accepted',
      timestamp: new Date().toISOString(),
      message: 'Accepted',
    });
    bridge.recordEnvironmentActionResult({
      id: `unknown:${input.id}`,
      actionId: input.id,
      type: 'outcome_unknown',
      timestamp: new Date().toISOString(),
      message: 'Speaker stream disconnected mid-utterance',
    });
    assert.equal(manager.getTask(task.id)?.state, 'failed', 'Uncertain speech must settle terminally instead of parking in waiting');
    assert.equal(manager.getTask(task.id)?.error?.code, 'outcome_unknown');
    await deliverDurableWorkReceipt(manager.getTask(task.id)!, manager, store);
    assert.equal(store.dispatch(effectId).status, 'completed');
    assert.equal(store.get(execution.executionId).status, 'completed', 'Parent execution effect_delivery settles immediately');
  } finally { store.close(); }
});

async function openStream(sessionId: string) {
  const controller = new AbortController();
  const request: UnifiedRequest = {
    path: '/api/environment-bridge/stream', method: 'GET',
    query: { sessionId }, signal: controller.signal,
    headers: { authorization: `Bearer ${process.env.MH_ENVIRONMENT_BRIDGE_TOKEN}` },
    user: { userId: 'fixture', username: 'fixture', role: 'guest', isAuthenticated: false },
  };
  const response = await handleEnvironmentBridgeStream(request);
  assert.equal(response.status, 200);
  const stream = response.stream![Symbol.asyncIterator]();
  assert.equal(decode((await stream.next()).value).event, 'connected');
  return {
    async next() {
      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          stream.next().then(chunk => {
            assert.equal(chunk.done, false);
            return decode(chunk.value);
          }),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => {
              controller.abort();
              reject(new Error('Persisted cancellation did not reach the Bridge stream'));
            }, 500);
          }),
        ]);
      } finally { clearTimeout(timeout); }
    },
    async close() { controller.abort(); await stream.return?.(); },
  };
}

test('persisted physical cancellation reaches the Bridge stream and replays until terminal feedback', async () => {
  const timestamp = new Date().toISOString();
  bridge.writeEnvironmentBridgeState({
    enabled: true, updatedAt: timestamp, feedback: [],
    sessions: Object.fromEntries(['body-a', 'body-b'].map(sessionId => [sessionId, {
      sessionId, environmentId: 'fixture', adapter: 'fake', status: 'connected',
      firstSeenAt: timestamp, lastSeenAt: timestamp,
    }])),
  });
  const action = bridge.enqueueEnvironmentAction({ sessionId: 'body-a', type: 'requestMotion', description: 'walk' });
  const claimed = bridge.dispatchEnvironmentActions('body-a')[0];
  assert.equal(claimed.id, action.id);
  bridge.recordEnvironmentActionResult({ id: 'accepted-a', actionId: action.id,
    timestamp, type: 'accepted', message: 'Fake adapter accepted' });

  const other = bridge.enqueueEnvironmentAction({ sessionId: 'body-b', type: 'requestMotion', description: 'walk' });
  bridge.dispatchEnvironmentActions('body-b');
  manager.cancel(other.workItemId!, 'Cancel the other body');

  const stream = await openStream('body-a');
  let cancellation: Record<string, any>;
  try {
    manager.cancel(action.workItemId!, 'Objective cancelled');
    const event = await stream.next();
    assert.equal(event.event, 'cancellations');
    assert.equal(event.data.cancellations.length, 1, 'Another body cannot receive this cancellation');
    cancellation = event.data.cancellations[0];
    assert.deepEqual(cancellation, {
      cancellationId: `${action.workItemId}:cancel:${manager.getTask(action.workItemId!)!.cancellationRequestedAt}`,
      actionId: action.id, bodyLease: claimed.bodyLease,
      reason: 'Objective cancelled',
    });
    assert.equal(manager.getTask(action.workItemId!)!.state, 'leased', 'Sending cancellation is not terminal proof');
    assert.deepEqual(bridge.dispatchEnvironmentActions('body-a'), []);
    const persisted = loadQueueState()!;
    assert.equal(persisted.items!.find(item => item.id === action.workItemId)?.cancellationReason, 'Objective cancelled');
    manager.cancel(action.workItemId!, 'A later maintenance retry');
    assert.equal(manager.getTask(action.workItemId!)!.cancellationReason, 'Objective cancelled');
  } finally { await stream.close(); }

  manager.importState(loadQueueState()!);
  assert.equal(manager.getTask(action.workItemId!)!.state, 'waiting');
  bridge.setEnvironmentBridgeEnabled(false);
  const reconnected = await openStream('body-a');
  try {
    const replay = await reconnected.next();
    assert.equal(replay.event, 'cancellations', 'Disabling new actions does not discard a pending cancellation');
    assert.deepEqual(replay.data.cancellations, [cancellation!]);
  } finally { await reconnected.close(); }
  assert.equal(manager.getTask(action.workItemId!)!.state, 'waiting');
  bridge.recordEnvironmentActionResult({ id: 'cancelled-a', actionId: action.id,
    timestamp: new Date().toISOString(), type: 'cancelled', message: 'Fake adapter stopped this action' });
  assert.equal(manager.getTask(action.workItemId!)!.state, 'cancelled');

  bridge.setEnvironmentBridgeEnabled(true);
  const nextAction = bridge.enqueueEnvironmentAction({ sessionId: 'body-a', type: 'requestMotion', description: 'walk' });
  const resumed = await openStream('body-a');
  try {
    const event = await resumed.next();
    assert.equal(event.event, 'actions', 'A terminal cancellation must not be replayed');
    assert.equal(event.data.actions[0].id, nextAction.id);
    assert.ok(event.data.actions[0].bodyLease.generation > claimed.bodyLease!.generation);
  } finally { await resumed.close(); }
  manager.cancel(nextAction.workItemId!, 'Cancellation raced with natural completion');
  bridge.recordEnvironmentActionResult({ id: 'completed-next', actionId: nextAction.id,
    timestamp: new Date().toISOString(), type: 'completed', message: 'Fake adapter completed before cancellation' });
  assert.equal(manager.getTask(nextAction.workItemId!)!.state, 'completed', 'The actual terminal result remains authoritative');
});


test('interrupted speech settles immediately without parking in waiting while physical motion retains waiting ownership until adapter reconciliation', async () => {
  const { ExecutionCheckpointer } = await import('../../durable-execution/checkpointer.js');
  const { executionWorkInput } = await import('../../durable-execution/coordinator-outbox.js');
  for (const kind of ['speak', 'requestMotion'] as const) {
    const username = 'speech-recovery-owner';
    const sessionId = randomUUID();
    const store = openExecutionStore(username);
    try {
      const definition = { graphId: 'speech-recovery', graphHash: 'current', runtimeVersion: 'current', checkpointSchemaVersion: 1, nodeVersions: {} };
      const execution = store.create(username, definition);
      const lease = store.claim(execution.executionId, definition);
      const effectId = randomUUID();
      const input = { id: randomUUID(), sessionId, type: kind };
      await new ExecutionCheckpointer(store, lease).put({ configurable: { thread_id: execution.executionId } }, {
        v: 4, id: randomUUID(), ts: new Date().toISOString(), channel_versions: {}, versions_seen: {},
        channel_values: { executionTransition: { transitionId: randomUUID(), dispatches: [{ effectId,
          actionId: input.id, kind: 'coordinator_work', payload: { type: 'environment_command', handler: 'environment.command',
            resource: `environment:${sessionId}`, username, input },
        }] } },
      }, { source: 'loop', step: 0, parents: {} });
      store.settle(lease, 'waiting', 'robot_result'); store.release(lease);
      const task = manager.enqueue(executionWorkInput(store, store.dispatch(effectId)));
      store.acknowledgeAdmission(effectId, task.id);
      assert.ok(manager.claim(task.id));
      const next = manager.enqueue({ type: 'environment_command', handler: 'environment.command', username,
        resource: `environment:${sessionId}`, input: { id: randomUUID(), sessionId, type: kind } });
      const unknownId = randomUUID();
      const feedback = { id: unknownId, actionId: input.id, timestamp: new Date().toISOString(),
        type: 'outcome_unknown' as const, message: 'Adapter disconnected before acceptance',
        data: { producer: 'environment-bridge', delivery: { stage: 'acceptance', outcome: 'unknown' } } };
      bridge.recordEnvironmentActionResult(feedback);
      bridge.recordEnvironmentActionResult(feedback);
      if (kind === 'speak') {
        assert.equal(manager.getTask(task.id)?.state, 'failed', 'Uncertain speech settles terminally instead of parking in waiting');
        assert.equal(manager.getNextExecutable(candidate => candidate.id === next.id)?.id, next.id,
          'Next speech is immediately executable without waiting for old audio reconciliation');
        assert.equal(store.dispatch(effectId).status, 'completed');
        manager.importState(loadQueueState()!);
        assert.equal(
          bridge.recordEnvironmentActionResult({ id: randomUUID(), actionId: input.id, timestamp: new Date().toISOString(),
            type: 'accepted', message: 'Late acceptance' }),
          undefined,
          'Settled speech declines late adapter acceptance',
        );
        const cancelId = randomUUID();
        bridge.recordEnvironmentActionResult({ id: cancelId, actionId: input.id, timestamp: new Date().toISOString(),
          type: 'cancelled', message: 'Adapter confirmed cancellation' });
        assert.equal(store.event(execution.executionId, cancelId).parentEventId, unknownId);
        assert.equal(manager.getTask(task.id)?.state, 'failed');
      } else {
        assert.equal(manager.getTask(task.id)?.state, 'waiting');
        assert.equal(Boolean(manager.getTask(task.id)?.cancellationRequestedAt), false);
        assert.equal(manager.getNextExecutable(candidate => candidate.id === next.id)?.id, undefined,
          'Physical motion ownership remains fenced until reconciled');
        assert.equal(store.dispatch(effectId).status, 'outcome_unknown');
        manager.importState(loadQueueState()!);
        assert.equal(bridge.pendingEnvironmentCancellations(sessionId).length, 0);
        bridge.recordEnvironmentActionResult({ id: randomUUID(), actionId: input.id, timestamp: new Date().toISOString(),
          type: 'cancelled', message: 'Adapter confirmed cancellation' });
        assert.equal(manager.getTask(task.id)?.state, 'cancelled');
        assert.equal(manager.getNextExecutable(candidate => candidate.id === next.id)?.id, next.id);
        assert.equal(store.dispatch(effectId).status, 'completed');
      }
      manager.cancel(next.id);
    } finally { store.close(); }
  }
});


test('same-millisecond reports without adapter receipt IDs remain distinct in Robot Buffer', async (t) => {
  const { handleEnvironmentBridgeActionResult } = await import('./environment-bridge.js');
  const { RobotBufferNode } = await import('../../nodes/output/robot-buffer.node.js');
  const { loadBufferForUser } = await import('../../buffers/conversation-buffer.js');
  const username = 'feedback-identity-owner';
  const actionIds = [randomUUID(), randomUUID()];
  const work = actionIds.map(id => manager.enqueue({ type: 'environment_command', handler: 'environment.command', username,
    input: { id, sessionId: 'identity-fixture', type: 'requestMotion', description: 'wave' } }));
  const receiptIds: string[] = [];
  t.mock.method(Date, 'now', () => 1_700_000_000_000);
  const admit = async (user: string, record: Record<string, unknown>) => {
    receiptIds.push((record.feedback as { id: string }).id);
    await RobotBufferNode.execute({ bridgeRecord: record }, { username: user }, {});
    return true;
  };
  const request = (body: Record<string, unknown>): UnifiedRequest => ({
    path: '/api/environment-bridge/action-result', method: 'POST', body,
    headers: { Authorization: `Bearer ${process.env.MH_ENVIRONMENT_BRIDGE_TOKEN}` },
    user: { userId: 'fixture', username: 'fixture', role: 'guest', isAuthenticated: false },
  });
  try {
    for (const [index, actionId] of actionIds.entries()) {
      const response = await handleEnvironmentBridgeActionResult(request({ actionId, type: 'status', message: `Progress ${index}` }), admit);
      assert.equal(response.status, 200);
      assert.equal(response.data.robotBufferPersisted, true);
    }
    const messages = loadBufferForUser(username, 'robot').messages;
    assert.deepEqual(messages.map(message => message.meta?.actionId), actionIds,
      'Distinct reports must not share the Robot Buffer idempotency key');
    assert.equal(new Set(receiptIds).size, 2);
    for (let attempt = 0; attempt < 2; ++attempt) {
      const response = await handleEnvironmentBridgeActionResult(request({ id: 'adapter-stable-receipt',
        actionId: actionIds[0], type: 'status', message: 'Reported with stable identity' }), admit);
      assert.equal(response.status, 200);
    }
    assert.deepEqual(receiptIds.slice(-2), ['adapter-stable-receipt', 'adapter-stable-receipt']);
    assert.equal(loadBufferForUser(username, 'robot').messages.length, 3,
      'Retries with an adapter-supplied identity remain idempotent');
  } finally {
    for (const task of work) manager.cancel(task.id, 'Isolated receipt fixture complete');
  }
});

test('a new SSE stream for the same sessionId retires a zombie reader and redelivers its unyielded command', async () => {
  const sessionId = 'zombie-replace-body';
  const timestamp = new Date().toISOString();
  bridge.writeEnvironmentBridgeState({
    enabled: true,
    updatedAt: timestamp,
    feedback: [],
    sessions: {
      [sessionId]: {
        sessionId,
        environmentId: 'fixture',
        adapter: 'fake',
        status: 'connected',
        firstSeenAt: timestamp,
        lastSeenAt: timestamp,
      },
    },
  });

  // Stream 1 connects and then stalls without reading further chunks (zombie socket).
  const zombieStream = await openStream(sessionId);
  const queued = bridge.enqueueEnvironmentAction({
    sessionId,
    type: 'requestMotion',
    description: 'stand',
  });
  await new Promise<void>(resolve => queueMicrotask(resolve));
  assert.equal(manager.getTask(queued.workItemId!)?.state, 'leased', 'Zombie subscriber initially claims into its unread buffer');

  // Stream 2 connects on reconnect for the same sessionId: it must retire Stream 1 and deliver the unyielded command.
  const liveStream = await openStream(sessionId);
  try {
    const delivered = await liveStream.next();
    assert.equal(delivered.event, 'actions');
    assert.equal(delivered.data.actions[0]?.id, queued.id);
    assert.equal(delivered.data.actions[0]?.description, 'stand');
  } finally {
    await liveStream.close();
    await zombieStream.close();
    manager.cancel(queued.workItemId!, 'Zombie stream replacement fixture complete');
  }
});

test('late cancelled feedback for an already-completed movementUpdate returns HTTP 200 and preserves the completed receipt', async () => {
  const { handleEnvironmentBridgeActionResult } = await import('./environment-bridge.js');
  const { ExecutionCheckpointer } = await import('../../durable-execution/checkpointer.js');
  const { executionWorkInput } = await import('../../durable-execution/coordinator-outbox.js');
  const { ExecutionConflictError } = await import('../../durable-execution/types.js');
  const username = 'late-cancel-settled-owner';
  const sessionId = randomUUID();
  const store = openExecutionStore(username);
  const request = (body: Record<string, unknown>): UnifiedRequest => ({
    path: '/api/environment-bridge/action-result',
    method: 'POST',
    body,
    headers: { Authorization: `Bearer ${process.env.MH_ENVIRONMENT_BRIDGE_TOKEN}` },
    user: { userId: 'fixture', username: 'fixture', role: 'guest', isAuthenticated: false },
  });
  const admit = async () => true;
  const originalFetch = globalThis.fetch;
  const tokenFile = path.join(root, 'logs', 'run', 'queue', 'service-token');
  const hadTokenFile = fs.existsSync(tokenFile);
  if (!hadTokenFile) {
    fs.mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tokenFile, 'isolated-coordinator-token\n', { mode: 0o600 });
  }
  globalThis.fetch = async (url, options) => {
    assert.equal(new URL(String(url)).pathname, '/api/internal/work-coordinator/enqueue');
    const body = JSON.parse(String(options?.body));
    return new Response(JSON.stringify({ task: manager.enqueue(body) }), { status: 200 });
  };
  try {
    const definition = { graphId: 'late-cancel-fixture', graphHash: 'current', runtimeVersion: 'current', checkpointSchemaVersion: 1, nodeVersions: {} };
    const execution = store.create(username, definition);
    const lease = store.claim(execution.executionId, definition);
    const effectId = randomUUID();
    const parentMotionId = randomUUID();
    const actionId = randomUUID();
    const input = {
      id: actionId,
      sessionId,
      type: 'move',
      movementUpdate: { actionId: parentMotionId, revision: 1, controls: { speed: 60, forward: 0, turn: -90 } },
    };
    await new ExecutionCheckpointer(store, lease).put({ configurable: { thread_id: execution.executionId } }, {
      v: 4, id: randomUUID(), ts: new Date().toISOString(), channel_versions: {}, versions_seen: {},
      channel_values: {
        executionTransition: {
          transitionId: randomUUID(),
          dispatches: [{
            effectId,
            actionId,
            kind: 'coordinator_work',
            payload: { type: 'environment_command', handler: 'environment.command', resource: `environment-update:${sessionId}`, username, input },
          }],
        },
      },
    }, { source: 'loop', step: 0, parents: {} });
    store.settle(lease, 'waiting', 'robot_result');
    store.release(lease);

    const task = manager.enqueue(executionWorkInput(store, store.dispatch(effectId)));
    store.acknowledgeAdmission(effectId, task.id);
    assert.ok(manager.claim(task.id));

    const ackResponse = await handleEnvironmentBridgeActionResult(request({
      id: `update:${actionId}:acknowledged`,
      actionId,
      type: 'completed',
      message: 'ack',
      data: { movementUpdate: { actionId: parentMotionId, revision: 1, status: 'acknowledged' } },
    }), admit);
    assert.equal(ackResponse.status, 200);
    assert.equal(store.dispatch(effectId).status, 'completed');
    assert.equal(manager.getTask(task.id)?.state, 'completed');

    const eventsAfterAck = store.events(execution.executionId);
    const physicalResultsBefore = eventsAfterAck.filter(event => event.actionId === actionId && event.kind === 'physical_result');
    assert.equal(physicalResultsBefore.length, 1);
    assert.equal((physicalResultsBefore[0]!.payload as any).feedback.type, 'completed');

    const lateCancelBody = {
      id: `ainekio-result-${actionId}-cancelled`,
      actionId,
      type: 'cancelled',
      message: 'Superseded by new human turn',
    };
    const lateCancelResponse = await handleEnvironmentBridgeActionResult(request(lateCancelBody), admit);
    assert.equal(lateCancelResponse.status, 200);
    assert.equal(lateCancelResponse.data.success, true);

    const retryLateCancelResponse = await handleEnvironmentBridgeActionResult(request(lateCancelBody), admit);
    assert.equal(retryLateCancelResponse.status, 200);
    assert.equal(retryLateCancelResponse.data.success, true);

    assert.deepEqual(store.events(execution.executionId), eventsAfterAck,
      'Authoritative completed physical_result must remain untouched by late cancelled feedback');
    assert.equal(manager.getTask(task.id)?.state, 'completed');

    await assert.rejects(
      handleEnvironmentBridgeActionResult(request({
        id: `conflicting-completed-${actionId}`,
        actionId,
        type: 'completed',
        message: 'Conflicting second terminal completion',
      }), admit),
      ExecutionConflictError,
      'Genuine conflicting terminal results must still throw ExecutionConflictError',
    );
  } finally {
    if (!hadTokenFile) fs.rmSync(tokenFile, { force: true });
    globalThis.fetch = originalFetch;
    store.close();
  }
});

for (const finishParent of [false, true]) test(finishParent
  ? 'A stopped move settles its timed-out steering update and allows the next move'
  : 'movementUpdate tasks are excluded from wire cancellations and settle cleanly when cancelled', async () => {
  const { ExecutionCheckpointer } = await import('../../durable-execution/checkpointer.js');
  const { executionWorkInput } = await import('../../durable-execution/coordinator-outbox.js');
  const sessionId = randomUUID();
  const username = 'movement-update-cancel-owner';
  const parentActionId = randomUUID();
  const updateActionId = randomUUID();
  const parentEffectId = randomUUID();
  const updateEffectId = randomUUID();
  const store = openExecutionStore(username);
  let parentMoveId: string | undefined;

  try {
    const definition = { graphId: 'movement-update-cancel-fixture', graphHash: 'current', runtimeVersion: 'current', checkpointSchemaVersion: 1, nodeVersions: {} };
    const execution = store.create(username, definition);
    const lease = store.claim(execution.executionId, definition);
    await new ExecutionCheckpointer(store, lease).put({ configurable: { thread_id: execution.executionId } }, {
      v: 4, id: randomUUID(), ts: new Date().toISOString(), channel_versions: {}, versions_seen: {},
      channel_values: {
        executionTransition: {
          transitionId: randomUUID(),
          dispatches: [
            {
              effectId: parentEffectId,
              actionId: parentActionId,
              kind: 'coordinator_work',
              payload: {
                type: 'environment_command',
                handler: 'environment.command',
                resource: `environment:${sessionId}`,
                username,
                input: { id: parentActionId, sessionId, type: 'move', continuous: true, direction: 'forward', speed: 60 },
              },
            },
            {
              effectId: updateEffectId,
              actionId: updateActionId,
              kind: 'coordinator_work',
              payload: {
                type: 'environment_command',
                handler: 'environment.command',
                resource: `environment-update:${sessionId}`,
                username,
                input: {
                  id: updateActionId,
                  sessionId,
                  type: 'move',
                  movementUpdate: { actionId: parentActionId, revision: 1, controls: { speed: 60, forward: 0, turn: -90 } },
                },
              },
            },
          ],
        },
      },
    }, { source: 'loop', step: 0, parents: {} });
    store.settle(lease, 'waiting', 'robot_result');
    store.release(lease);

    const parentMove = manager.enqueue(executionWorkInput(store, store.dispatch(parentEffectId)));
    parentMoveId = parentMove.id;
    store.acknowledgeAdmission(parentEffectId, parentMove.id);
    assert.ok(manager.claim(parentMove.id, `environment-adapter:${sessionId}`));

    const updateTask = manager.enqueue(executionWorkInput(store, store.dispatch(updateEffectId)));
    store.acknowledgeAdmission(updateEffectId, updateTask.id);
    assert.ok(manager.claim(updateTask.id, `environment-adapter:${sessionId}`));

    if (finishParent) {
      const timestamp = new Date().toISOString();
      bridge.recordEnvironmentActionResult({
        id: randomUUID(), actionId: updateActionId, timestamp,
        type: 'outcome_unknown', message: 'walk update acknowledgement timed out',
      });
      assert.equal(manager.getTask(updateTask.id)?.state, 'waiting');
      const next = manager.enqueue({
        type: 'environment_command', handler: 'environment.command', username,
        resource: `environment:${sessionId}`,
        input: { id: randomUUID(), sessionId, type: 'move', direction: 'back' },
      });
      try {
        assert.equal(manager.claim(next.id), null, 'Motion stays serialized while the original move is unresolved');
        const stopped = {
          id: randomUUID(), actionId: parentActionId, timestamp,
          type: 'cancelled' as const, message: 'stop',
        };
        bridge.recordEnvironmentActionResult(stopped);
        assert.equal(store.dispatch(updateEffectId).status, 'completed');
        assert.equal(manager.getTask(updateTask.id)?.state, 'failed');
        assert.ok(manager.claim(next.id), 'The next move can claim the body after the original stop');
        bridge.recordEnvironmentActionResult(stopped);
        const results = store.events(execution.executionId).filter(event =>
          event.actionId === updateActionId && event.kind === 'physical_result');
        assert.equal(results.length, 2, 'A repeated stop does not duplicate update settlement');
        assert.match(JSON.stringify(results[0]!.payload), /walk update acknowledgement timed out/);
        bridge.recordEnvironmentActionResult({
          id: `update:${updateActionId}:late-timeout`,
          actionId: updateActionId,
          timestamp,
          type: 'outcome_unknown',
          message: 'walk update acknowledgement timed out',
          data: { movementUpdate: { actionId: parentActionId, revision: 1, status: 'outcome_unknown' } },
        });
        assert.equal(store.findEvent(execution.executionId, `update:${updateActionId}:late-timeout`)?.kind, 'delivery_result');
      } finally {
        manager.complete(next.id, true);
        manager.cancel(next.id, 'Fixture complete');
      }
      return;
    }

    manager.cancel(parentMove.id, 'Superseded by new human turn');
    manager.cancel(updateTask.id, 'Superseded by new human turn');

    assert.equal(manager.getTask(updateTask.id)?.state, 'cancelled',
      'Leased movementUpdate settles immediately without waiting on an adapter action-result');
    assert.equal(manager.getTask(parentMove.id)?.state, 'leased',
      'Parent move remains leased until adapter confirms physical stop');

    const pending = bridge.pendingEnvironmentCancellations(sessionId);
    assert.deepEqual(pending.map(item => item.actionId), [parentActionId],
      'Wire cancellations include only the parent move, never movementUpdate control updates');
  } finally {
    if (parentMoveId) manager.acknowledgeCancellation(parentMoveId);
    store.close();
  }
});

test('environment.cancel-owned-work retires queued child movementUpdates as not_sent while streaming parent stop independently', async () => {
  const { ExecutionEngine } = await import('../../queue/execution-engine.js');
  const { ExecutionCheckpointer } = await import('../../durable-execution/checkpointer.js');
  const { executionWorkInput } = await import('../../durable-execution/coordinator-outbox.js');
  const engine = new ExecutionEngine({}, manager);
  const sessionId = randomUUID();
  const username = 'cancel-owned-work-owner';
  const parentActionId = randomUUID();
  const queuedUpdateActionId = randomUUID();
  const parentEffectId = randomUUID();
  const updateEffectId = randomUUID();
  const cancelEffectId = randomUUID();
  const store = openExecutionStore(username);
  let parentTaskId: string | undefined;

  try {
    const timestamp = new Date().toISOString();
    bridge.writeEnvironmentBridgeState({
      enabled: true,
      updatedAt: timestamp,
      feedback: [],
      sessions: {
        [sessionId]: {
          sessionId,
          environmentId: 'fixture',
          adapter: 'fake',
          status: 'connected',
          firstSeenAt: timestamp,
          lastSeenAt: timestamp,
        },
      },
    });
    const definition = { graphId: 'cancel-owned-work-fixture', graphHash: 'current', runtimeVersion: 'current', checkpointSchemaVersion: 1, nodeVersions: {} };
    const execution = store.create(username, definition);
    const lease = store.claim(execution.executionId, definition);
    await new ExecutionCheckpointer(store, lease).put({ configurable: { thread_id: execution.executionId } }, {
      v: 4, id: randomUUID(), ts: timestamp, channel_versions: {}, versions_seen: {},
      channel_values: {
        executionTransition: {
          transitionId: randomUUID(),
          dispatches: [
            {
              effectId: parentEffectId,
              actionId: parentActionId,
              kind: 'coordinator_work',
              payload: {
                type: 'environment_command',
                handler: 'environment.command',
                resource: `environment:${sessionId}`,
                username,
                input: { id: parentActionId, sessionId, type: 'move', continuous: true, direction: 'forward', speed: 60 },
              },
            },
            {
              effectId: updateEffectId,
              actionId: queuedUpdateActionId,
              kind: 'coordinator_work',
              payload: {
                type: 'environment_command',
                handler: 'environment.command',
                resource: `environment-update:${sessionId}`,
                username,
                input: {
                  id: queuedUpdateActionId,
                  sessionId,
                  type: 'move',
                  movementUpdate: { actionId: parentActionId, revision: 1, controls: { speed: 60, forward: 100, turn: 25 } },
                },
              },
            },
            {
              effectId: cancelEffectId,
              kind: 'coordinator_work',
              payload: {
                type: 'generic',
                handler: 'environment.cancel-owned-work',
                resource: `environment-cleanup:${sessionId}`,
                username,
                priority: 'critical',
                maxAttempts: 1,
                input: { sessionId, actionId: parentActionId, reason: 'Standing-hold stop requested' },
              },
            },
          ],
        },
      },
    }, { source: 'loop', step: 0, parents: {} });
    store.settle(lease, 'waiting', 'robot_result');
    store.release(lease);

    const parentTask = manager.enqueue(executionWorkInput(store, store.dispatch(parentEffectId)));
    parentTaskId = parentTask.id;
    store.acknowledgeAdmission(parentEffectId, parentTask.id);
    assert.ok(manager.claim(parentTask.id, `environment-adapter:${sessionId}`));

    const queuedUpdateTask = manager.enqueue(executionWorkInput(store, store.dispatch(updateEffectId)));
    store.acknowledgeAdmission(updateEffectId, queuedUpdateTask.id);
    assert.equal(queuedUpdateTask.state, 'queued');

    const cancelTask = manager.enqueue(executionWorkInput(store, store.dispatch(cancelEffectId)));
    store.acknowledgeAdmission(cancelEffectId, cancelTask.id);
    assert.ok(manager.claim(cancelTask.id));
    await (engine as unknown as { execute(task: typeof cancelTask): Promise<void> }).execute(cancelTask);

    assert.equal(manager.getTask(queuedUpdateTask.id)?.state, 'cancelled', 'Unsent queued steering update is cancelled before bridge dispatch');
    assert.equal(store.dispatch(updateEffectId).status, 'completed');
    const notSentEvents = store.events(execution.executionId).filter(ev => ev.actionId === queuedUpdateActionId && ev.kind === 'physical_result');
    assert.equal(notSentEvents.length, 1);
    assert.equal((notSentEvents[0]!.payload as any).feedback.data?.delivery?.outcome, 'not_sent');

    assert.deepEqual(bridge.dispatchEnvironmentActions(sessionId), [], 'Cancelled queued steering update cannot leak onto the bridge stream');
    const cancellations = bridge.pendingEnvironmentCancellations(sessionId);
    assert.deepEqual(cancellations.map(item => item.actionId), [parentActionId]);
  } finally {
    engine.dispose();
    if (parentTaskId) manager.acknowledgeCancellation(parentTaskId);
    store.close();
  }
});
