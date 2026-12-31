import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { randomUUID } from 'node:crypto';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-visual-read-'));
process.env.METAHUMAN_ROOT = root;
globalThis.fetch = async () => { throw new Error('Network forbidden in camera read fixture'); };
const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { setAuditEnabled } = await import('../audit.js');
setAuditEnabled(false);
const { getQueueManager } = await import('../queue/index.js');
const manager = getQueueManager();
const { dispatchEnvironmentVisualReads, recordEnvironmentVisualReadResult, releaseEnvironmentStreamWork,
  subscribeEnvironmentActions, writeEnvironmentBridgeState, readEnvironmentBridgeState,
  recordEnvironmentObservation, reconcileEnvironmentDepthDemands, getActiveEnvironmentDepthConsumer,
  suspendStationaryEnvironmentDepthDemand,
  prepareEnvironmentCommand, enqueueConnectedEnvironmentStops, dispatchEnvironmentActions, recordEnvironmentActionResult } = await import('./store.js');
const { environmentImageInputNode } = await import('../nodes/environment/image-input.node.js');
const { defineNode, nodeRegistry, nodeExecutors, nodeSchemas, extractSchema } = await import('../nodes/index.js');
const { runDurableGraph, withGraphWork } = await import('../durable-execution/runtime.js');
const { ExecutionEngine } = await import('../queue/execution-engine.js');
const engine = new ExecutionEngine({}, manager); // Adapter work must deliver receipts without a recovery sweep.
const { openExecutionStore } = await import('../durable-execution/storage.js');
const { validateSvelteFlowGraph } = await import('../cognitive-graph-schema.js');
const { evaluateLocomotionGoal } = await import('./active-task.js');
const sessionId = 'read-body';
const username = 'read-fixture';
const visual = { id: 'latest-stream', timestamp: '2026-10-11T01:00:00.000Z',
  mimeType: 'image/jpeg', dataUrl: 'data:image/jpeg;base64,/9j/2gAA/9k=',
  metadata: { robotId: 'selected', gatewayInstance: 'gateway', epoch: 2, counter: 5 } };
const visualReadFixtureId = 'test_visual_read_dispatch_fixture';
const visualReadFixtureNode = defineNode({
  id: visualReadFixtureId,
  name: 'Test Visual Read Dispatch Fixture',
  category: 'environment',
  inputs: [{ name: 'sessionId', type: 'string', optional: true }],
  outputs: [{ name: 'work', type: 'object', optional: true }],
  properties: {},
  description: 'Test-only fixture node that dispatches environment.visual-read work to exercise durable camera reads.',
  async execute(inputs, context) {
    const sid = typeof inputs.sessionId === 'string' ? inputs.sessionId.trim() : '';
    if (!sid) return { work: null };
    const work = context.graphExecution!.dispatch({
      kind: 'coordinator_work',
      payload: {
        type: 'generic',
        handler: 'environment.visual-read',
        resource: `environment-visual-read:${sid}`,
        source: 'environment',
        username: context.username,
        maxAttempts: 1,
        input: { sessionId: sid },
      },
    });
    return { work: { effectId: work.effectId } };
  },
});
nodeRegistry.set(visualReadFixtureId, visualReadFixtureNode);
nodeExecutors.set(visualReadFixtureId, visualReadFixtureNode.execute);
nodeSchemas.set(visualReadFixtureId, extractSchema(visualReadFixtureNode));
after(() => {
  nodeRegistry.delete(visualReadFixtureId);
  nodeExecutors.delete(visualReadFixtureId);
  nodeSchemas.delete(visualReadFixtureId);
  eventBus.disconnect();
  fs.rmSync(root, { recursive: true, force: true });
});
const graph = validateSvelteFlowGraph({ name: 'Selected camera read', version: '1.0', format: 'svelte-flow',
  scheduler: { version: 1, activation: 'demand', skippedState: 'explicit', sideEffectOrder: 'serial-topological', maxLoopIterations: 5 },
  nodes: [
    { id: 'session', type: 'inputNode', position: { x: 0, y: 0 }, data: { label: 'Session', nodeType: 'text_input', properties: { inputKey: '', message: sessionId } } },
    { id: 'read', type: 'environmentNode', position: { x: 1, y: 0 }, data: { label: 'Read', nodeType: visualReadFixtureId, properties: {} } },
    { id: 'select', type: 'environmentNode', position: { x: 2, y: 0 }, data: { label: 'Select', nodeType: 'environment_image_input', properties: {} } },
  ], edges: [
    { id: 'session-read', source: 'session', sourceHandle: 'text', target: 'read', targetHandle: 'sessionId' },
    { id: 'read-select', source: 'read', sourceHandle: 'work', target: 'select', targetHandle: 'work' },
  ] });

function connect(onAction: () => void = () => {}) {
  writeEnvironmentBridgeState({ enabled: true, updatedAt: new Date().toISOString(), sessions: {}, feedback: [] });
  return subscribeEnvironmentActions(sessionId, onAction);
}

test('depth registration survives observations and reconnect, and cancellation releases its resource', () => {
  const disconnect = connect();
  const store = openExecutionStore(username);
  const record = store.create(username, { graphId: 'depth-fixture', graphHash: 'depth-v1', runtimeVersion: 'fixture',
    checkpointSchemaVersion: 1, nodeVersions: {} });
  store.db.prepare("UPDATE executions SET status='waiting' WHERE execution_id=?").run(record.executionId);
  const observed = { environmentId: 'fixture', adapter: 'ainekio-gateway', sessionId,
    timestamp: new Date().toISOString(), capabilities: { actions: [] }, state: {} };
  try {
    recordEnvironmentObservation(observed);
    manager.enqueue({ type: 'generic', handler: 'environment.visual-read', resource: 'environment-depth-acquire:depth-consumer',
      source: 'environment', username, input: { sessionId, depthExecutionId: record.executionId,
        vision: { operation: 'depthDemand', consumerId: 'depth-consumer', enabled: true } } });
    const [first] = dispatchEnvironmentVisualReads(sessionId, 'connection-one');
    assert.equal(first.operation, 'depthDemand');
    manager.enqueue({ type: 'generic', handler: 'environment.visual-read', resource: `environment-visual-read:${sessionId}`,
      source: 'environment', username, input: { sessionId } });
    const [cameraRead] = dispatchEnvironmentVisualReads(sessionId, 'connection-one');
    assert.ok(cameraRead, 'ordinary camera reads proceed while depth is still loading');
    recordEnvironmentVisualReadResult({ ...cameraRead, visual });
    releaseEnvironmentStreamWork(sessionId, 'connection-one');
    const replayed = dispatchEnvironmentVisualReads(sessionId, 'connection-one-reconnected');
    assert.equal(replayed.length, 1, 'pending acquisition reuses its original work identity on reconnect');
    assert.equal(replayed[0].requestId, first.requestId);
    recordEnvironmentVisualReadResult({ ...first, vision: { enabled: true, locomotionMeasurement: { position: { available: true } } } });
    recordEnvironmentObservation(observed);
    assert.equal(readEnvironmentBridgeState().sessions[sessionId].depthDemands?.['depth-consumer'].executionId, record.executionId);
    assert.deepEqual(dispatchEnvironmentVisualReads(sessionId, 'connection-one-reconnected'), []);
    releaseEnvironmentStreamWork(sessionId, 'connection-one-reconnected');
    const [reconnected] = dispatchEnvironmentVisualReads(sessionId, 'connection-two');
    assert.equal(reconnected.consumerId, first.consumerId);
    assert.equal(reconnected.enabled, true);
    recordEnvironmentVisualReadResult({ ...reconnected, vision: { enabled: true } });
    store.cancel(record.executionId, { eventId: 'cancel-depth-fixture', kind: 'user_cancelled', payload: {} });
    reconcileEnvironmentDepthDemands(record.executionId);
    const [release] = dispatchEnvironmentVisualReads(sessionId, 'connection-two');
    assert.equal(release.consumerId, first.consumerId);
    assert.equal(release.enabled, false);
    recordEnvironmentVisualReadResult({ ...release, vision: { enabled: false } });
    assert.deepEqual(readEnvironmentBridgeState().sessions[sessionId].depthDemands, {});
    assert.deepEqual(dispatchEnvironmentVisualReads(sessionId, 'connection-two'), []);
  } finally { store.close(); disconnect(); }
});

async function run(executionId?: string) {
  const work = manager.enqueue({ type: 'generic', handler: 'graph.resume', source: 'user', username, input: { id: randomUUID() } });
  assert.ok(manager.claim(work.id));
  const result = await withGraphWork(work, id => manager.attachExecution(work.id, id), () => runDurableGraph({ graph, executionId,
    context: { username, requestId: randomUUID(), environment: 'server' } }), async input => manager.enqueue(input));
  manager.complete(work.id, result.status !== 'failed', { status: result.status });
  return result;
}

test('selected vision reads stream cache across actual durable dispatch and continuation without a body command', async () => {
  const disconnect = connect();
  try {
    const started = await run();
    assert.equal(started.status, 'waiting', started.error?.stack);
    const requests = dispatchEnvironmentVisualReads(sessionId);
    assert.equal(requests.length, 1);
    const request = requests[0];
    const work = manager.getTask(String(request.requestId))!;
    assert.equal(work.bodyLease, undefined);
    assert.equal(work.type, 'generic');
    recordEnvironmentVisualReadResult({ ...request, type: 'environment.visual.result', visual });
    await new Promise(resolve => setImmediate(resolve));
    const receiptStore = openExecutionStore(username);
    try { assert.equal(receiptStore.events(started.executionId!).filter(event => event.kind === 'work_result').length, 1); }
    finally { receiptStore.close(); }
    const completed = await run(started.executionId);
    assert.equal(completed.status, 'completed', completed.error?.stack);
    assert.deepEqual(completed.nodes.get('select')?.outputs?.frames, [visual]);
    assert.equal(manager.getAllTasks().some(task => task.type === 'environment_command'), false);
    assert.deepEqual(dispatchEnvironmentVisualReads(sessionId), [], 'Resuming cannot issue a second camera read');
    const store = openExecutionStore(username);
    try { assert.equal(store.events(started.executionId!).filter(event => event.kind === 'work_result').length, 1); }
    finally { store.close(); }
  } finally { disconnect(); }
});

test('camera read wait drains preceding execution events in one pass and hands off cleanly to child callGraph', async () => {
  const childGraph = validateSvelteFlowGraph({ name: 'Child delivery', version: '1.0', format: 'svelte-flow',
    scheduler: { version: 1, activation: 'demand', skippedState: 'explicit', sideEffectOrder: 'serial-topological', maxLoopIterations: 5 },
    nodes: [{ id: 'echo', type: 'inputNode', position: { x: 0, y: 0 }, data: { label: 'Echo', nodeType: 'text_input', properties: { inputKey: 'summary', message: '' } } }],
    edges: [] });
  const deliverId = 'visual_read_child_delivery_fixture';
  const deliverNode = {
    ...environmentImageInputNode,
    id: deliverId, name: 'Deliver Fixture', description: 'Fixture',
    inputs: [{ name: 'frames', type: 'array' as const, optional: false }],
    outputs: [{ name: 'summary', type: 'string' as const }],
    properties: {}, propertySchemas: {},
    execute: async (inputs: Record<string, any>, context: Record<string, any>) => {
      const child = await context.graphExecution.callGraph(childGraph, {
        username: context.username, requestId: context.requestId, environment: 'server',
        summary: `frames:${Array.isArray(inputs.frames) ? inputs.frames.length : 0}`,
      });
      return { summary: child.nodes.get('echo')?.outputs?.text };
    },
  };
  nodeRegistry.set(deliverId, deliverNode as any);
  nodeExecutors.set(deliverId, deliverNode.execute as any);
  nodeSchemas.set(deliverId, extractSchema(deliverNode as any));
  const graphWithChild = validateSvelteFlowGraph({
    ...graph,
    nodes: [...graph.nodes, { id: 'deliver', type: 'environmentNode', position: { x: 3, y: 0 }, data: { label: 'Deliver', nodeType: deliverId, properties: {} } }],
    edges: [...graph.edges, { id: 'select-deliver', source: 'select', sourceHandle: 'frames', target: 'deliver', targetHandle: 'frames' }],
  });
  const runWithChild = async (executionId?: string, eventHandler?: (event: any) => void) => {
    const work = manager.enqueue({ type: 'generic', handler: 'graph.resume', source: 'user', username, input: { id: randomUUID() } });
    assert.ok(manager.claim(work.id));
    const result = await withGraphWork(work, id => manager.attachExecution(work.id, id), () => runDurableGraph({
      graph: graphWithChild, executionId, eventHandler,
      context: { username, requestId: randomUUID(), environment: 'server' },
    }), async input => manager.enqueue(input));
    manager.complete(work.id, result.status !== 'failed', { status: result.status });
    return result;
  };
  const disconnect = connect();
  try {
    const started = await runWithChild();
    assert.equal(started.status, 'waiting', started.error?.stack);
    const [request] = dispatchEnvironmentVisualReads(sessionId);
    assert.ok(request);
    const appendFeedback = (start: number, count: number) => {
      const store = openExecutionStore(username);
      try {
        for (let i = start; i < start + count; i++) {
          store.appendEvent(started.executionId!, {
            eventId: `preceding-feedback-${i}`,
            kind: 'physical_result',
            actionId: `thinking-${i}`,
            payload: { feedback: { id: `fb-${i}`, actionId: `thinking-${i}`, type: 'completed', timestamp: new Date().toISOString() } },
          });
        }
      } finally { store.close(); }
    };
    appendFeedback(0, 2);
    const stillWaiting = await runWithChild(started.executionId);
    assert.equal(stillWaiting.status, 'waiting', 'Unrelated events before the camera receipt must leave the read waiting');
    appendFeedback(2, 2);
    recordEnvironmentVisualReadResult({ ...request, type: 'environment.visual.result', visual });
    await new Promise(resolve => setImmediate(resolve));
    const events: string[] = [];
    const completed = await runWithChild(started.executionId, event => {
      if (event.nodeId === 'select') events.push(event.type);
    });
    assert.equal(completed.status, 'completed', completed.error?.stack);
    assert.deepEqual(completed.nodes.get('select')?.outputs?.frames, [visual]);
    assert.equal(completed.nodes.get('deliver')?.outputs?.summary, 'frames:1');
    assert.deepEqual(events, ['node_start', 'node_complete'], 'Select node must drain queued events in a single pass without replay');
  } finally {
    nodeRegistry.delete(deliverId);
    nodeExecutors.delete(deliverId);
    nodeSchemas.delete(deliverId);
    disconnect();
  }
});

test('absent current frame and failed read cannot silently use a supplied old snapshot', async () => {
  const context = (result: object) => ({ graphExecution: { pendingEvents: () => [], events: () => [{
    eventId: 'receipt', kind: 'work_result', payload: { effectId: 'read', result },
  }], recordFrames: () => {} } });
  const inputs = { work: { effectId: 'read' }, visual };
  const absent = await environmentImageInputNode.execute(inputs, context({ state: 'completed', result: { visual: null } }) as any, {});
  assert.deepEqual(absent.frames, []);
  await assert.rejects(environmentImageInputNode.execute(inputs,
    context({ state: 'failed', error: { message: 'Bridge disconnected' } }) as any, {}), /Bridge disconnected/);
});

test('disconnect completes outstanding reads and absent bridge reports a failed read', () => {
  const disconnect = connect();
  const work = manager.enqueue({ type: 'generic', handler: 'environment.visual-read', resource: 'camera', source: 'system', username, input: { sessionId } });
  dispatchEnvironmentVisualReads(sessionId);
  disconnect();
  releaseEnvironmentStreamWork(sessionId);
  assert.equal(manager.getTask(work.id)?.state, 'failed');
  const absent = manager.enqueue({ type: 'generic', handler: 'environment.visual-read', resource: 'camera', source: 'system', username, input: { sessionId } });
  assert.equal(manager.getTask(absent.id)?.state, 'failed');
});

test('old bridge stream teardown cannot fail a new connection camera read', () => {
  const disconnect = connect();
  const work = manager.enqueue({ type: 'generic', handler: 'environment.visual-read', resource: 'camera', source: 'system', username, input: { sessionId } });
  dispatchEnvironmentVisualReads(sessionId, 'new-connection');
  releaseEnvironmentStreamWork(sessionId, 'old-connection');
  assert.equal(manager.getTask(work.id)?.state, 'leased');
  recordEnvironmentVisualReadResult({ requestId: work.id, sessionId, visual: null });
  assert.deepEqual(manager.getTask(work.id)?.result, { visual: null });
  disconnect();
});


test('vision configuration uses the same finite bridge request owner without a body lease', () => {
  const disconnect = connect();
  try {
    const vision = { operation: 'select', frame: visual, box: { x: .1, y: .2, width: .3, height: .4 }, description: 'keys' };
    const work = manager.enqueue({ type: 'generic', handler: 'environment.visual-read', resource: 'camera', source: 'system', username,
      input: { sessionId, vision } });
    const request = dispatchEnvironmentVisualReads(sessionId).find(request => request.requestId === work.id)!;
    assert.deepEqual(request.frame, visual);
    assert.equal(request.operation, 'select');
    assert.equal(manager.getTask(work.id)?.bodyLease, undefined);
    const result = { operation: 'select', queryId: work.id, referenceFrameId: visual.id, classes: ['keys'], tracking: true };
    recordEnvironmentVisualReadResult({ requestId: work.id, sessionId, vision: result });
    assert.deepEqual(manager.getTask(work.id)?.result, { vision: result });
    assert.deepEqual(dispatchEnvironmentVisualReads(sessionId), []);
  } finally { disconnect(); }
});


for (const outcome of ['failed', 'disconnected'] as const) {
  test(`adapter ${outcome} read delivers its failure without recovery`, async () => {
    const disconnect = connect();
    try {
      const started = await run();
      assert.equal(started.status, 'waiting');
      const [request] = dispatchEnvironmentVisualReads(sessionId);
      assert.ok(request);
      if (outcome === 'disconnected') releaseEnvironmentStreamWork(sessionId);
      else recordEnvironmentVisualReadResult({ ...request, error: 'Camera unavailable' });
      await new Promise(resolve => setImmediate(resolve));
      const store = openExecutionStore(username);
      try {
        const receipts = store.events(started.executionId!).filter(event => event.kind === 'work_result');
        assert.equal(receipts.length, 1);
        assert.equal((receipts[0].payload as any).result.state, 'failed');
      } finally { store.close(); }
      const completed = await run(started.executionId);
      assert.equal(completed.status, 'failed');
      assert.equal(manager.getTask(String(request.requestId))?.state, 'failed');
    } finally { disconnect(); }
  });
}

test('evaluateLocomotionGoal tracks optical-flow ground contact across frames and steers toward horizontalOffset', () => {
  const now = Date.parse('2026-11-07T10:00:02.000Z');
  const goal = {
    kind: 'approach' as const,
    target: {
      frameId: 'frame-1',
      frameTimestamp: '2026-11-07T10:00:00.000Z',
      box: { x: 0.3, y: 0.4, width: 0.2, height: 0.2 },
      groundContact: { x: 0.5, y: 0.6 },
    },
    proximity: { kind: 'metric' as const, metres: 0.4, tolerance: 0.05 },
  };
  const trackedMeasurement = {
    target: {
      available: true,
      source: 'selected-ground-contact-moge2-depth',
      robotId: 'selected',
      referenceId: 'ref-1',
      observedAt: '2026-11-07T10:00:01.800Z',
      expiresAt: '2026-11-07T10:00:02.800Z',
      frameId: 'frame-2',
      referenceFrameId: 'frame-1',
      groundContact: { x: 0.38, y: 0.62 },
      referencePoint: { x: 0.5, y: 0.6 },
      horizontalOffset: 0.12,
      rangeMetres: 0.85,
      uncertaintyMetres: null,
    },
  };
  const step = evaluateLocomotionGoal(goal, trackedMeasurement, trackedMeasurement, now);
  assert.equal(step.reached, false);
  assert.equal(step.reason, undefined);
  assert.equal(step.forward, 100);
  assert.equal(step.turn, 12);
});

test('depth registration stays warm across idle continuation, reconnects while idle, and stop detach disarms PWM without Freestyle', async () => {
  const disconnect = connect();
  const store = openExecutionStore(username);
  const record = store.create(username, { graphId: 'depth-idle-fixture', graphHash: 'depth-idle-v1', runtimeVersion: 'fixture',
    checkpointSchemaVersion: 1, nodeVersions: {} });
  store.db.prepare("UPDATE executions SET status='idle' WHERE execution_id=?").run(record.executionId);
  const observed = { environmentId: 'fixture', adapter: 'ainekio-gateway', sessionId,
    timestamp: new Date().toISOString(), capabilities: { actions: ['stop' as const] }, state: {} };
  try {
    recordEnvironmentObservation(observed);
    manager.enqueue({ type: 'generic', handler: 'environment.visual-read', resource: 'environment-depth-acquire:idle-consumer',
      source: 'environment', username, input: { sessionId, depthExecutionId: record.executionId,
        vision: { operation: 'depthDemand', consumerId: 'idle-consumer', enabled: true } } });
    const [acquired] = dispatchEnvironmentVisualReads(sessionId, 'conn-a');
    assert.equal(acquired.consumerId, 'idle-consumer');
    recordEnvironmentVisualReadResult({ ...acquired, vision: { enabled: true } });

    assert.equal(getActiveEnvironmentDepthConsumer(sessionId, record.executionId), 'idle-consumer');
    reconcileEnvironmentDepthDemands(record.executionId);
    assert.deepEqual(dispatchEnvironmentVisualReads(sessionId, 'conn-a'), [], 'idle execution must retain warm depthDemand');

    releaseEnvironmentStreamWork(sessionId, 'conn-a');
    const [reconnectedIdle] = dispatchEnvironmentVisualReads(sessionId, 'conn-b');
    assert.equal(reconnectedIdle.consumerId, 'idle-consumer');
    assert.equal(reconnectedIdle.enabled, true, 'reconnect while execution is idle must re-acquire depthDemand');
    recordEnvironmentVisualReadResult({ ...reconnectedIdle, vision: { enabled: true } });

    const preparedRelease = prepareEnvironmentCommand({ type: 'stop', detach: true, sessionId });
    assert.equal(preparedRelease.input.type, 'stop');
    assert.equal(preparedRelease.input.detach, true);
    assert.throws(() => prepareEnvironmentCommand({ type: 'captureImage', detach: true as any, sessionId }), /only valid for stop/);

    const releases = enqueueConnectedEnvironmentStops(username, 'Disarm stalled servos', Date.now(), { detach: true });
    assert.equal(releases.length, 1);
    assert.equal(releases[0]?.type, 'stop');
    assert.equal(releases[0]?.detach, true);
    const [dispatchedStop] = dispatchEnvironmentActions(sessionId);
    assert.equal(dispatchedStop.type, 'stop');
    assert.equal(dispatchedStop.detach, true);

    const { validateEnvironmentSelectorOutput } = await import('./task-selection.js');
    const parsedStop = validateEnvironmentSelectorOutput(JSON.stringify({
      response: '',
      taskDecision: {
        objective: 'Release servo torque',
        completionCriteria: 'PWM outputs are disarmed',
        outcome: 'act',
        reason: 'Owner requested release',
        continuationPolicy: 'none',
        requiredCompletionBasis: 'action_result',
      },
      program: { steps: [{ kind: 'action', action: { type: 'stop', detach: true } }] },
    }), sessionId);
    assert.equal(parsedStop.valid, true, parsedStop.errors.join('; '));
    assert.equal((parsedStop.value?.program?.steps[0] as any)?.action?.detach, true);

    store.db.prepare("UPDATE executions SET status='completed' WHERE execution_id=?").run(record.executionId);
    reconcileEnvironmentDepthDemands(record.executionId);
    reconcileEnvironmentDepthDemands(record.executionId);
    assert.equal(getActiveEnvironmentDepthConsumer(sessionId, record.executionId), undefined);
    const releaseReads = dispatchEnvironmentVisualReads(sessionId, 'conn-b');
    assert.equal(releaseReads.length, 1, 'duplicate reconcile calls must not enqueue duplicate depth releases');
    assert.equal(releaseReads[0].enabled, false);
    recordEnvironmentVisualReadResult({ ...releaseReads[0], vision: { enabled: false } });
  } finally { store.close(); disconnect(); }
});

test('compactRobotBaseline projects live perception + face identity, and embodied dispatch binds approach/search to exact perception frames', async () => {
  const disconnect = connect();
  try {
    const { compactRobotBaseline } = await import('./tool-loop.js');
    const { recordEnvironmentPerception } = await import('./store.js');
    const { embodiedToolDispatchNode } = await import('../nodes/environment/embodied-tool-dispatch.node.js');
    const { embodiedToolWaitNode } = await import('../nodes/environment/embodied-tool-wait.node.js');

    const nowMs = Date.now();
    const obsIso = new Date(nowMs - 200).toISOString();
    const expIso = new Date(nowMs + 25_000).toISOString();
    const staleStill = {
      id: 'ainekio-camera-gw1-bot1-2-10750',
      timestamp: new Date(nowMs - 20_000).toISOString(),
      mimeType: 'image/jpeg',
      dataUrl: 'data:image/jpeg;base64,/9j/2gAA/9k=',
      metadata: { robotId: 'bot1', gatewayInstance: 'gw1', epoch: 2, counter: 10750 },
    };
    const baseObservation = {
      environmentId: 'fixture',
      adapter: 'ainekio-gateway',
      sessionId,
      timestamp: obsIso,
      capabilities: {
        actions: ['sendText', 'move', 'captureImage', 'stop'] as any,
        visual: true,
        movement: true,
      },
      visual: staleStill,
      state: {
        adapterConnected: true,
        body: { authenticated: true, cameraReady: true, motionAvailable: true, robotId: 'bot1' },
        activeMovementUpdates: { gatewayInstance: 'gw1', available: true, version: 1 },
        gateway: { robots: { bot1: { epoch: 2, connection_state: 'online' } } },
        recognition: { visionOperations: ['search', 'select', 'release'] },
      },
    };
    recordEnvironmentObservation(baseObservation as any);
    const livePerception = {
      version: 1 as const,
      robotId: 'bot1',
      epoch: 2,
      gatewayInstance: 'gw1',
      frameCounter: 10763,
      timeBasis: 'gateway_receipt' as const,
      observedAt: obsIso,
      expiresAt: expIso,
      backend: 'owlv2+sface',
      model: 'person-identity@abc',
      queryId: 'q-duck',
      summary: '1 people; 1 enrolled face matches.',
      objects: [
        {
          label: 'person',
          score: 0.92,
          box: { x: 0.35, y: 0.1, width: 0.2, height: 0.7 },
          trackId: 'trk-person-1',
          identity: {
            trackId: 'trk-person-1',
            state: 'face_match' as const,
            personId: 'p-alex',
            name: 'Alex',
            faceAgeMs: 0,
            similarity: 0.64,
          },
        },
        {
          label: 'yellow duck',
          score: 0.72,
          box: { x: 0.6, y: 0.65, width: 0.12, height: 0.15 },
          trackId: 'trk-duck-7',
        },
      ],
      uncertainties: [],
    };
    await recordEnvironmentPerception(sessionId, livePerception);

    // 1. compactRobotBaseline includes live perception + face_match + bearing_deg
    const withLive = {
      ...baseObservation,
      state: { ...baseObservation.state, perception: livePerception },
    };
    const baseline = compactRobotBaseline(withLive as any, 8.1, 'standing') as any;
    assert.ok(baseline?.perception, 'compactRobotBaseline must project unexpired live perception');
    assert.equal(baseline.perception.frame_id, 'ainekio-camera-gw1-bot1-2-10763');
    assert.equal(baseline.perception.objects[0].identity.name, 'Alex');
    assert.equal(baseline.perception.objects[0].identity.state, 'face_match');
    assert.equal(typeof baseline.perception.objects[1].bearing_deg, 'number');

    // 2. move_body(mode="approach") binds to perception's exact frameId (10763), NOT staleStill (10750),
    //    and robot-active-task durably fetches + commits frame 10763 via state.targetFrameEffectId without
    //    any pre-callGraph waitForEvent conflict in embodied_tool_wait!
    const dispatches: any[] = [];
    const recordedFrames: any[] = [];
    const fakeGraphExecution: any = {
      executionId: 'exec-approach-1',
      occurrenceId: 'occ-1',
      frame: () => undefined,
      recordFrames: (frames: any[]) => recordedFrames.push(...frames),
      dispatch: (intent: any) => {
        const effectId = `eff-${dispatches.length + 1}`;
        dispatches.push({ effectId, ...intent });
        return { effectId };
      },
    };
    const approachRes = await embodiedToolDispatchNode.execute(
      {
        initialMessages: [{ role: 'system', content: 'Role: embodied_tool_loop_specialist' }, { role: 'user', content: '{}' }],
        toolCalls: [{
          id: 'call_app',
          type: 'function',
          function: { name: 'move_body', arguments: JSON.stringify({ mode: 'approach', target_label_or_id: 'yellow duck', stop_meters: 0.4 }) },
        }],
        supportsImages: true,
        sessionId,
        observation: baseObservation,
        origin: 'human',
      },
      { username, sessionId, graphExecution: fakeGraphExecution } as any,
      {},
    );
    const pendingApproach = (approachRes.dispatchState as any).pendingItems[0];
    assert.equal(pendingApproach.kind, 'active_task');
    assert.equal(pendingApproach.extraEffectIds, undefined, 'active_task must not stage pre-callGraph extraEffectIds');
    const goal = pendingApproach.activeTaskProgram.steps[0].action.locomotionGoal;
    assert.equal(goal.target.frameId, 'ainekio-camera-gw1-bot1-2-10763', 'Approach must target the live perception frameId, not stale observation.visual');
    assert.equal(dispatches.length, 0);

    // 2b. End-to-end runDurableGraph check for stream-only move_body(mode="approach") AND move_body(mode="relative_turn")
    const repoGraphsDir = path.resolve(import.meta.dirname, '../../../../etc/cognitive-graphs');
    fs.mkdirSync(path.join(root, 'etc/cognitive-graphs'), { recursive: true });
    fs.copyFileSync(
      path.join(repoGraphsDir, 'robot-active-task-mode.json'),
      path.join(root, 'etc/cognitive-graphs/robot-active-task-mode.json'),
    );

    const ctxInputId = 'visual_read_tool_ctx_fixture';
    const ctxInputNode = {
      ...environmentImageInputNode,
      id: ctxInputId,
      name: 'Ctx Input Fixture',
      description: 'Fixture',
      inputs: [],
      outputs: [
        { name: 'initialMessages', type: 'array' as const },
        { name: 'toolCalls', type: 'array' as const },
        { name: 'observation', type: 'object' as const },
      ],
      properties: {},
      propertySchemas: {},
      execute: async (_inputs: Record<string, any>, context: Record<string, any>) => ({
        initialMessages: context.initialMessages,
        toolCalls: context.toolCalls,
        observation: context.observationInput,
      }),
    };
    nodeRegistry.set(ctxInputId, ctxInputNode as any);
    nodeExecutors.set(ctxInputId, ctxInputNode.execute as any);
    nodeSchemas.set(ctxInputId, extractSchema(ctxInputNode as any));

    const buildToolPairGraph = () => validateSvelteFlowGraph({
      name: 'Embodied tool pair durable test',
      version: '1.0',
      format: 'svelte-flow',
      scheduler: { version: 1, activation: 'demand', skippedState: 'explicit', sideEffectOrder: 'serial-topological', maxLoopIterations: 5 },
      nodes: [
        {
          id: 'ctx_in',
          type: 'inputNode',
          position: { x: 0, y: 0 },
          data: { label: 'Ctx', nodeType: ctxInputId, properties: {} },
        },
        {
          id: 'dispatch',
          type: 'environmentNode',
          position: { x: 1, y: 0 },
          data: { label: 'Dispatch', nodeType: 'embodied_tool_dispatch', properties: {} },
        },
        {
          id: 'wait',
          type: 'environmentNode',
          position: { x: 2, y: 0 },
          data: { label: 'Wait', nodeType: 'embodied_tool_wait', properties: {} },
        },
      ],
      edges: [
        { id: 'e1', source: 'ctx_in', sourceHandle: 'initialMessages', target: 'dispatch', targetHandle: 'initialMessages' },
        { id: 'e2', source: 'ctx_in', sourceHandle: 'toolCalls', target: 'dispatch', targetHandle: 'toolCalls' },
        { id: 'e3', source: 'ctx_in', sourceHandle: 'observation', target: 'dispatch', targetHandle: 'observation' },
        { id: 'e4', source: 'dispatch', sourceHandle: 'dispatchState', target: 'wait', targetHandle: 'dispatchState' },
      ],
    });

    const runPair = async (pairGraph: any, pairCtx: Record<string, any>, executionId?: string) => {
      if (executionId) {
        const s = openExecutionStore(username);
        const cur = s.get(executionId).status;
        s.close();
        if (cur === 'completed') {
          return runDurableGraph({
            graph: pairGraph,
            executionId,
            context: { username, sessionId, requestId: randomUUID(), environment: 'server', ...pairCtx },
          });
        }
      }
      const work = manager.enqueue({ type: 'generic', handler: 'graph.resume', source: 'user', username, input: { id: randomUUID() } });
      assert.ok(manager.claim(work.id));
      const result = await withGraphWork(work, id => manager.attachExecution(work.id, id), () => runDurableGraph({
        graph: pairGraph,
        executionId,
        context: { username, sessionId, requestId: randomUUID(), environment: 'server', ...pairCtx },
      }), async input => manager.enqueue(input));
      for (const cleanup of manager.getAllTasks().filter(task => task.handler === 'environment.cancel-owned-work'
        && task.durable?.executionId === result.executionId && task.state === 'queued')) {
        assert.ok(manager.claim(cleanup.id));
        await (engine as unknown as { execute(task: typeof cleanup): Promise<void> }).execute(cleanup);
      }
      if (result.executionId && result.status === 'waiting') {
        const s = openExecutionStore(username);
        const cur = s.get(result.executionId).status;
        s.close();
        if (cur === 'completed') {
          result.status = 'completed';
        }
      }
      manager.complete(work.id, result.status !== 'failed', { status: result.status });
      return result;
    };

    // Durable stream-only approach: depthDemand -> targetFrameEffectId (10763) -> groundRange -> move completion!
    const approachGraph = buildToolPairGraph();
    const approachCtx = {
      initialMessages: [{ role: 'system', content: 'Role: embodied_tool_loop_specialist' }, { role: 'user', content: '{}' }],
      toolCalls: [{
        id: 'call_dur_app',
        type: 'function',
        function: { name: 'move_body', arguments: JSON.stringify({ mode: 'approach', target_label_or_id: 'yellow duck', stop_meters: 0.4 }) },
      }],
      observationInput: baseObservation,
    };
    let stepResult = await runPair(approachGraph, approachCtx);
    assert.equal(stepResult.status, 'waiting', stepResult.error?.stack);
    const approachExecId = stepResult.executionId!;

    // 1st visual read: depthDemand(enabled: true)
    const [depthReq] = dispatchEnvironmentVisualReads(sessionId);
    assert.equal(depthReq?.operation, 'depthDemand');
    const nowMeas = new Date().toISOString();
    const expMeas = new Date(Date.now() + 5000).toISOString();
    recordEnvironmentVisualReadResult({
      ...depthReq!,
      type: 'environment.visual.result',
      vision: {
        operation: 'depthDemand',
        enabled: true,
        locomotionMeasurement: {
          position: { available: true, source: 'moge2', observedAt: nowMeas, expiresAt: expMeas, xMetres: 0, yMetres: 0 },
        },
      },
    } as any);
    await new Promise(resolve => setImmediate(resolve));

    // Resume -> dispatches targetFrameEffectId for 'ainekio-camera-gw1-bot1-2-10763'
    stepResult = await runPair(approachGraph, approachCtx, approachExecId);
    assert.equal(stepResult.status, 'waiting', stepResult.error?.stack);
    const [frameReq] = dispatchEnvironmentVisualReads(sessionId);
    assert.equal(frameReq?.frameId, 'ainekio-camera-gw1-bot1-2-10763');
    const retained10763 = {
      id: 'ainekio-camera-gw1-bot1-2-10763',
      timestamp: obsIso,
      mimeType: 'image/jpeg',
      dataUrl: 'data:image/jpeg;base64,/9j/2gAA/9k=',
      metadata: { robotId: 'bot1', gatewayInstance: 'gw1', epoch: 2, counter: 10763 },
    };
    recordEnvironmentVisualReadResult({
      ...frameReq!,
      type: 'environment.visual.result',
      visual: retained10763,
    } as any);
    await new Promise(resolve => setImmediate(resolve));

    // Resume -> frame 10763 is committed in execution_frames and groundRange receives sourceFrame JPEG!
    stepResult = await runPair(approachGraph, approachCtx, approachExecId);
    assert.equal(stepResult.status, 'waiting', stepResult.error?.stack);
    const checkStore = openExecutionStore(username);
    try {
      assert.equal(Boolean(checkStore.frame(approachExecId, 'ainekio-camera-gw1-bot1-2-10763')?.dataUrl), true);
    } finally {
      checkStore.close();
    }
    const [rangeReq] = dispatchEnvironmentVisualReads(sessionId);
    assert.equal(rangeReq?.operation, 'groundRange');
    assert.equal(rangeReq?.frameId, 'ainekio-camera-gw1-bot1-2-10763');
    assert.equal(typeof (rangeReq as any)?.sourceFrame?.jpeg, 'string');
    recordEnvironmentVisualReadResult({
      ...rangeReq!,
      type: 'environment.visual.result',
      vision: {
        operation: 'groundRange',
        locomotionMeasurement: {
          position: { available: true, source: 'moge2', observedAt: nowMeas, expiresAt: expMeas, xMetres: 0, yMetres: 0 },
          target: {
            available: true,
            source: 'moge2',
            robotId: 'bot1',
            referenceId: 'ref-1',
            observedAt: nowMeas,
            expiresAt: expMeas,
            frameId: 'ainekio-camera-gw1-bot1-2-10763',
            forwardMetres: 0.39,
            lateralMetres: 0.0,
            rangeMetres: 0.39,
            bearingDegrees: 0,
            uncertaintyMetres: 0.05,
          },
        },
      },
    } as any);
    await new Promise(resolve => setImmediate(resolve));

    // Target is already at 0.39m (within stop_meters=0.4 +- tolerance), so approach finishes cleanly without ExecutionConflictError!
    stepResult = await runPair(approachGraph, approachCtx, approachExecId);
    assert.equal(stepResult.status, 'completed', stepResult.error?.stack);

    // Durable relative_turn with older perception completes cleanly with zero deadlock!
    const turnStartIso = new Date(Date.now() - 50).toISOString();
    const turnObservation = {
      ...baseObservation,
      state: {
        ...baseObservation.state,
        locomotionMeasurement: {
          yaw: { available: true, source: 'imu', robotId: 'bot1', referenceId: 'yaw-ref-1', observedAt: turnStartIso, degrees: 0 },
        },
      },
    };
    recordEnvironmentObservation(turnObservation as any);
    const turnCtx = {
      initialMessages: [{ role: 'system', content: 'Role: embodied_tool_loop_specialist' }, { role: 'user', content: '{}' }],
      toolCalls: [{
        id: 'call_dur_turn',
        type: 'function',
        function: { name: 'move_body', arguments: JSON.stringify({ mode: 'relative_turn', degrees: 90 }) },
      }],
      observationInput: turnObservation,
    };
    // Clear any leased environment_command left by earlier tests so dispatchEnvironmentActions claims cleanly
    for (const old of manager.getAllTasks().filter((t: any) => t.type === 'environment_command' && ['leased', 'waiting'].includes(t.state))) {
      manager.complete(old.id, true, { status: 'completed' });
    }

    let turnRes = await runPair(approachGraph, turnCtx);
    assert.equal(turnRes.status, 'waiting', turnRes.error?.stack);
    const turnExecId = turnRes.executionId!;
    await new Promise(resolve => setImmediate(resolve));
    const [claimedTurn] = dispatchEnvironmentActions(sessionId);
    assert.ok(claimedTurn, 'Expected dispatched relative_turn command');
    const turnActionId = claimedTurn.id!;
    const turnTask = manager.getTask(String(claimedTurn.workItemId))!;

    recordEnvironmentActionResult({ id: 'fb-turn-acc', actionId: turnActionId, type: 'accepted', message: 'accepted', timestamp: new Date().toISOString() });
    await new Promise(resolve => setImmediate(resolve));
    turnRes = await runPair(approachGraph, turnCtx, turnExecId);
    assert.equal(turnRes.status, 'waiting', turnRes.error?.stack);

    const turnDoneIso = new Date().toISOString();
    const doneObs = {
      ...turnObservation,
      timestamp: turnDoneIso,
      state: {
        ...turnObservation.state,
        locomotionMeasurement: {
          yaw: { available: true, source: 'imu', robotId: 'bot1', referenceId: 'yaw-ref-1', observedAt: turnDoneIso, degrees: 90 },
          position: {
            available: true,
            source: 'moge2',
            observedAt: turnDoneIso,
            depthSpatial: {
              available: true,
              schema: 'ainekio-depth-grid-v1',
              rows: 8,
              columns: 8,
              values: new Array(64).fill(1.5),
              valid: new Array(64).fill(true),
            },
          },
        },
      },
    };
    recordEnvironmentObservation(doneObs as any);
    const sObs = openExecutionStore(username);
    try {
      sObs.deliverEvent(turnExecId, {
        eventId: 'turn-obs',
        kind: 'observation_received',
        actionId: turnActionId,
        workItemId: turnTask.id,
        payload: { environmentObservation: doneObs },
      });
    } finally { sObs.close(); }

    turnRes = await runPair(approachGraph, turnCtx, turnExecId);
    assert.equal(turnRes.status, 'waiting', turnRes.error?.stack);
    await new Promise(resolve => setImmediate(resolve));

    while (turnRes.status !== 'completed') {
      const stopCmds = dispatchEnvironmentActions(sessionId);
      if (stopCmds.length === 0) break;
      for (const upd of stopCmds) {
        if (upd.id) {
          recordEnvironmentActionResult({ id: `fb-acc-${upd.id}`, actionId: upd.id, type: 'accepted', message: 'accepted', timestamp: new Date().toISOString() });
          recordEnvironmentActionResult({ id: `fb-done-${upd.id}`, actionId: upd.id, type: 'completed', message: 'completed', timestamp: new Date().toISOString() });
          await new Promise(resolve => setImmediate(resolve));
          turnRes = await runPair(approachGraph, turnCtx, turnExecId);
          await new Promise(resolve => setImmediate(resolve));
          if (turnRes.status === 'completed') break;
        }
      }
    }

    if (turnRes.status !== 'completed') {
      recordEnvironmentActionResult({
        id: 'fb-turn-done',
        actionId: turnActionId,
        type: 'completed',
        message: 'completed',
        timestamp: new Date().toISOString(),
      });
      await new Promise(resolve => setImmediate(resolve));
      turnRes = await runPair(approachGraph, turnCtx, turnExecId);
    }
    assert.equal(turnRes.status, 'completed', turnRes.error?.stack);
    const turnToolMsg = (turnRes.nodes.get('wait')?.outputs?.messages as any[]).find(m => m.role === 'tool');
    const turnDelta = JSON.parse(turnToolMsg.content);
    assert.equal(turnDelta.status, 'completed');
    assert.equal(turnDelta.perception_fresh_after_motion, false);
    assert.deepEqual(turnDelta.visible_hits, []);
    assert.equal(turnDelta.clearance_m, 1.5);

    // 3. sense_environment(inspect_frame=true) reads freshPerception with includeVisual=true,
    //    retains matched preview visual in execution_frames, and attaches image_url to LLM messages;
    //    meanwhile post-motion sense_environment() without inspect_frame/capture_photo refreshes metadata only.
    dispatches.length = 0;
    const senseDispatch = await embodiedToolDispatchNode.execute(
      {
        initialMessages: [{ role: 'system', content: 'Role: embodied_tool_loop_specialist' }, { role: 'user', content: '{}' }],
        loopState: {
          messages: [{ role: 'system', content: 'Role: embodied_tool_loop_specialist' }, { role: 'user', content: '{}' }],
          callHistory: {},
          lastFrameId: null,
          stepCount: 1,
          sessionId,
          origin: 'human',
          instruction: 'Check ahead',
          supportsImages: true,
          responseMetadata: {},
          enableThinking: true,
          spokenConversationParts: [],
          lastMotionCompletedAt: new Date(Date.now() + 10_000).toISOString(),
        },
        toolCalls: [{
          id: 'call_sense',
          type: 'function',
          function: { name: 'sense_environment', arguments: JSON.stringify({}) },
        }],
        supportsImages: true,
        sessionId,
        observation: baseObservation,
        origin: 'human',
      },
      { username, sessionId, graphExecution: fakeGraphExecution } as any,
      {},
    );
    assert.equal(dispatches[0].payload.input.vision.operation, 'freshPerception');
    assert.equal(dispatches[0].payload.input.vision.includeMatchedVisual, true);
    assert.equal(dispatches[0].payload.input.vision.includeVisual, undefined);

    const matchedPreviewFrame = {
      id: 'ainekio-camera-gw1-bot1-2-10764',
      timestamp: new Date().toISOString(),
      mimeType: 'image/jpeg',
      dataUrl: 'data:image/jpeg;base64,/9j/2gAA/9k=',
      metadata: { robotId: 'bot1', gatewayInstance: 'gw1', epoch: 2, counter: 10764 },
    };
    const nextPerception = { ...livePerception, frameCounter: 10764, objects: [livePerception.objects[1]] };
    const waitExec: any = {
      executionId: 'exec-sense-1',
      task: () => null,
      recordTask: () => {},
      events: () => [{
        kind: 'work_result',
        payload: {
          effectId: dispatches[0].effectId,
          result: {
            state: 'completed',
            result: {
              vision: { operation: 'freshPerception', frameId: matchedPreviewFrame.id, perception: nextPerception },
              visual: matchedPreviewFrame,
            },
          },
        },
      }],
      pendingEvents: () => [],
      recordFrames: (frames: any[]) => recordedFrames.push(...frames),
    };
    const waitOut = await embodiedToolWaitNode.execute(
      { dispatchState: senseDispatch.dispatchState },
      { username, sessionId, graphExecution: waitExec } as any,
      {},
    );
    assert.equal(recordedFrames.some(f => f.id === 'ainekio-camera-gw1-bot1-2-10764'), true, 'Matched preview frame must be retained in execution_frames');
    const toolMsg = (waitOut.messages as any[]).find(m => m.role === 'tool');
    assert.equal(typeof toolMsg.content, 'string', 'Metadata-only sense_environment() must not attach image_url content parts to LLM messages');
    const parsedDelta = JSON.parse(toolMsg.content);
    assert.equal(parsedDelta.frame_id, 'ainekio-camera-gw1-bot1-2-10764');
    assert.equal(parsedDelta.detections[0].label, 'yellow duck');
    assert.equal(parsedDelta.depth_clearance_m, 1.5);
  } finally { disconnect(); }
});

test('sense_environment(inspect_frame=true) never falls back to a stale cached observation frame when freshPerception returns no visual', async () => {
  const { embodiedToolDispatchNode } = await import('../nodes/environment/embodied-tool-dispatch.node.js');
  const { embodiedToolWaitNode } = await import('../nodes/environment/embodied-tool-wait.node.js');
  const testSessionId = `visual-inspect-freshness-${Date.now()}`;
  const testUsername = 'visual-inspect-user';
  writeEnvironmentBridgeState({
    enabled: true,
    updatedAt: new Date().toISOString(),
    sessions: {},
    feedback: [],
  });
  const disconnect = subscribeEnvironmentActions(testSessionId, () => {});
  try {
    const staleTimestamp = new Date(Date.now() - 60_000).toISOString();
    const staleFrame = {
      id: 'ainekio-camera-gw1-bot1-2-100',
      timestamp: staleTimestamp,
      mimeType: 'image/jpeg',
      dataUrl: 'data:image/jpeg;base64,/9j/2gAA/9k=',
      metadata: { robotId: 'bot1', gatewayInstance: 'gw1', epoch: 2, counter: 100 },
    };
    const obsWithStaleVisual: any = {
      environmentId: 'fixture-stale',
      adapter: 'ainekio-gateway',
      sessionId: testSessionId,
      timestamp: new Date().toISOString(),
      capabilities: {
        actions: ['move', 'stop', 'captureImage'],
        visual: true,
        movement: true,
      },
      visual: staleFrame,
      state: {
        adapterConnected: true,
        body: { authenticated: true, robotId: 'bot1', connected: true, epoch: 2, cameraReady: true, motionAvailable: true },
        gateway: { robots: { bot1: { epoch: 2, connection_state: 'online' } } },
      },
    };
    recordEnvironmentObservation(obsWithStaleVisual);

    const dispatches: any[] = [];
    let nextEff = 0;
    const fakeExec: any = {
      executionId: 'exec-stale-guard',
      dispatch: (intent: any) => {
        const effectId = `eff-${++nextEff}`;
        dispatches.push({ effectId, ...intent });
        return { effectId };
      },
      task: () => null,
      recordTask: () => {},
      events: () => [],
      pendingEvents: () => [],
    };

    const disp = await embodiedToolDispatchNode.execute(
      {
        initialMessages: [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'What do you see?' },
        ],
        assistantText: '',
        toolCalls: [{
          id: 'tc-inspect-stale',
          type: 'function',
          function: { name: 'sense_environment', arguments: JSON.stringify({ inspect_frame: true }) },
        }],
        supportsImages: true,
        sessionId: testSessionId,
        observation: obsWithStaleVisual,
        origin: 'human',
      },
      { username: testUsername, sessionId: testSessionId, graphExecution: fakeExec } as any,
      {},
    );

    const freshRead = dispatches.find(d => d.payload?.input?.vision?.operation === 'freshPerception');
    assert.ok(freshRead, 'inspect_frame=true must dispatch freshPerception');
    assert.equal(freshRead.payload.input.vision.includeVisual, true);

    const recordedFrames: any[] = [];
    const waitOut = await embodiedToolWaitNode.execute(
      { dispatchState: disp.dispatchState },
      {
        username: testUsername,
        sessionId: testSessionId,
        graphExecution: {
          executionId: 'exec-stale-guard',
          task: () => null,
          recordTask: () => {},
          events: () => dispatches.map(d => ({
            kind: 'work_result',
            payload: {
              effectId: d.effectId,
              result: {
                state: 'completed',
                result: d.effectId === freshRead.effectId
                  ? { vision: { operation: 'freshPerception', frameId: null, perception: null } }
                  : { vision: { operation: 'depthDemand', enabled: true } },
              },
            },
          })),
          pendingEvents: () => [],
          recordFrames: (frames: any[]) => recordedFrames.push(...frames),
        },
      } as any,
      {},
    );

    assert.equal(
      recordedFrames.some(f => f.id === staleFrame.id),
      false,
      'Stale (>2.5s) cached observation visual must NEVER be recorded as current inspection evidence',
    );
    const toolMsg = (waitOut.messages as any[]).find(m => m.role === 'tool');
    assert.equal(typeof toolMsg.content, 'string', 'No stale image_url may be attached');
    const parsed = JSON.parse(toolMsg.content);
    assert.equal(parsed.frame_id, null, 'Stale cached observation frame_id must not be attributed to inspect_frame');
    assert.equal(parsed.visual_unavailable, true);
  } finally {
    disconnect();
  }
});

test('sense_environment(inspect_frame=true) rejects camera_ready=false immediately and surfaces stale_frame when freshPerception returns an aged visual or invalid window', async () => {
  const { embodiedToolDispatchNode } = await import('../nodes/environment/embodied-tool-dispatch.node.js');
  const { embodiedToolWaitNode } = await import('../nodes/environment/embodied-tool-wait.node.js');
  const testSessionId = `visual-camera-offline-${Date.now()}`;
  const testUsername = 'visual-camera-offline-user';
  writeEnvironmentBridgeState({
    enabled: true,
    updatedAt: new Date().toISOString(),
    sessions: {},
    feedback: [],
  });
  const disconnect = subscribeEnvironmentActions(testSessionId, () => {});
  try {
    const offlineObs: any = {
      environmentId: 'fixture-cam-off',
      adapter: 'ainekio-gateway',
      sessionId: testSessionId,
      timestamp: new Date().toISOString(),
      capabilities: { actions: ['move', 'stop', 'captureImage'], visual: true, movement: true },
      state: {
        adapterConnected: true,
        body: { authenticated: true, robotId: 'bot1', connected: true, epoch: 2, cameraReady: false, motionAvailable: true },
        gateway: { robots: { bot1: { epoch: 2, connection_state: 'online' } } },
      },
    };
    recordEnvironmentObservation(offlineObs);

    const offlineDispatches: any[] = [];
    const offlineExec: any = {
      executionId: 'exec-cam-offline',
      dispatch: (intent: any) => {
        offlineDispatches.push(intent);
        return { effectId: `eff-${offlineDispatches.length}` };
      },
      task: () => null,
      recordTask: () => {},
      events: () => [],
      pendingEvents: () => [],
    };
    const offlineDisp = await embodiedToolDispatchNode.execute(
      {
        initialMessages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'Look' }],
        toolCalls: [{
          id: 'tc-cam-off',
          type: 'function',
          function: { name: 'sense_environment', arguments: JSON.stringify({ inspect_frame: true }) },
        }],
        supportsImages: true,
        sessionId: testSessionId,
        observation: offlineObs,
        origin: 'human',
      },
      { username: testUsername, sessionId: testSessionId, graphExecution: offlineExec } as any,
      {},
    );
    assert.equal(offlineDispatches.length, 0, 'camera_ready: false must short-circuit without dispatching visual-read');
    assert.equal(offlineDisp.dispatchState.pendingItems[0].kind, 'immediate');
    assert.equal(offlineDisp.dispatchState.pendingItems[0].immediateResult?.status, 'camera_offline');
    assert.equal(offlineDisp.dispatchState.pendingItems[0].immediateResult?.camera_ready, false);

    // Now cameraReady=true, but gateway returns a 10-minute-old workVisualFrame + 617s perception window
    const onlineObs: any = {
      ...offlineObs,
      timestamp: new Date().toISOString(),
      state: {
        ...offlineObs.state,
        body: { ...offlineObs.state.body, cameraReady: true },
      },
    };
    recordEnvironmentObservation(onlineObs);
    const staleDispatches: any[] = [];
    const staleExec: any = {
      executionId: 'exec-stale-work-vis',
      dispatch: (intent: any) => {
        const effectId = `eff-stale-${staleDispatches.length + 1}`;
        staleDispatches.push({ effectId, ...intent });
        return { effectId };
      },
      task: () => null,
      recordTask: () => {},
      events: () => [],
      pendingEvents: () => [],
    };
    const staleDisp = await embodiedToolDispatchNode.execute(
      {
        initialMessages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'Look' }],
        toolCalls: [{
          id: 'tc-stale-work-vis',
          type: 'function',
          function: { name: 'sense_environment', arguments: JSON.stringify({ inspect_frame: true }) },
        }],
        supportsImages: true,
        sessionId: testSessionId,
        observation: onlineObs,
        origin: 'human',
      },
      { username: testUsername, sessionId: testSessionId, graphExecution: staleExec } as any,
      {},
    );
    const freshRead = staleDispatches.find(d => d.payload?.input?.vision?.operation === 'freshPerception');
    assert.ok(freshRead);

    const tenMinAgoIso = new Date(Date.now() - 600_000).toISOString();
    const invalidWindowExpiresIso = new Date(Date.now() + 17_500).toISOString();
    const recordedStaleFrames: any[] = [];
    const waitStale = await embodiedToolWaitNode.execute(
      { dispatchState: staleDisp.dispatchState },
      {
        username: testUsername,
        sessionId: testSessionId,
        graphExecution: {
          executionId: 'exec-stale-work-vis',
          task: () => null,
          recordTask: () => {},
          events: () => staleDispatches.map(d => ({
            kind: 'work_result',
            payload: {
              effectId: d.effectId,
              result: {
                state: 'completed',
                result: d.effectId === freshRead.effectId
                  ? {
                      vision: {
                        operation: 'freshPerception',
                        perception: {
                          version: 1,
                          robotId: 'bot1',
                          epoch: 2,
                          gatewayInstance: 'gw1',
                          frameCounter: 55,
                          timeBasis: 'gateway_receipt',
                          observedAt: tenMinAgoIso,
                          expiresAt: invalidWindowExpiresIso,
                          backend: 'rtdetrv2',
                          model: 'rtdetr',
                          summary: 'Old stale scene',
                          objects: [],
                          uncertainties: [],
                        },
                      },
                      visual: {
                        id: 'ainekio-camera-gw1-bot1-2-55',
                        timestamp: tenMinAgoIso,
                        mimeType: 'image/jpeg',
                        dataUrl: 'data:image/jpeg;base64,/9j/2gAA/9k=',
                      },
                    }
                  : { vision: { operation: 'depthDemand', enabled: true } },
              },
            },
          })),
          pendingEvents: () => [],
          recordFrames: (frames: any[]) => recordedStaleFrames.push(...frames),
        },
      } as any,
      {},
    );
    assert.equal(recordedStaleFrames.length, 0, '10-minute-old workVisualFrame must not be recorded');
    const staleToolMsg = (waitStale.messages as any[]).find(m => m.role === 'tool');
    assert.equal(typeof staleToolMsg.content, 'string', 'Stale JPEG pixels must not be attached as image_url');
    const staleParsed = JSON.parse(staleToolMsg.content);
    assert.equal(staleParsed.status, 'stale_frame');
    assert.equal(staleParsed.frame_stale, true);
    assert.equal(staleParsed.observed_at, tenMinAgoIso);
    assert.equal(typeof staleParsed.age_ms, 'number');
    assert.ok(staleParsed.age_ms >= 590_000);
  } finally {
    disconnect();
  }
});

test('suspendStationaryEnvironmentDepthDemand releases active MoGe-2 depthDemand across stationary waiting intervals and allows clean re-acquisition', () => {
  const throttleSessionId = 'read-body-stationary-throttle';
  writeEnvironmentBridgeState({ enabled: true, updatedAt: new Date().toISOString(), sessions: {}, feedback: [] });
  const disconnect = subscribeEnvironmentActions(throttleSessionId, () => {});
  const store = openExecutionStore(username);
  const record = store.create(username, {
    graphId: 'depth-stationary-throttle',
    graphHash: 'depth-v2',
    runtimeVersion: 'fixture',
    checkpointSchemaVersion: 1,
    nodeVersions: {},
  });
  store.db.prepare("UPDATE executions SET status='waiting' WHERE execution_id=?").run(record.executionId);
  try {
    recordEnvironmentObservation({
      environmentId: 'fixture',
      adapter: 'ainekio-gateway',
      sessionId: throttleSessionId,
      timestamp: new Date().toISOString(),
      capabilities: { actions: [] },
      state: {},
    });
    manager.enqueue({
      type: 'generic',
      handler: 'environment.visual-read',
      resource: 'environment-depth-acquire:stationary-throttle-consumer',
      source: 'environment',
      username,
      input: {
        sessionId: throttleSessionId,
        depthExecutionId: record.executionId,
        vision: { operation: 'depthDemand', consumerId: 'stationary-throttle-consumer', enabled: true },
      },
    });
    const [acquire] = dispatchEnvironmentVisualReads(throttleSessionId, 'conn-throttle');
    assert.equal(acquire.operation, 'depthDemand');
    assert.equal(acquire.enabled, true);
    recordEnvironmentVisualReadResult({ ...acquire, vision: { enabled: true } });
    assert.equal(getActiveEnvironmentDepthConsumer(throttleSessionId, record.executionId), 'stationary-throttle-consumer');

    const suspended = suspendStationaryEnvironmentDepthDemand(throttleSessionId, record.executionId);
    assert.equal(suspended, 1);
    assert.equal(getActiveEnvironmentDepthConsumer(throttleSessionId, record.executionId), undefined);

    const [release] = dispatchEnvironmentVisualReads(throttleSessionId, 'conn-throttle');
    assert.ok(release, 'Expected depthDemand(enabled: false) release read');
    assert.equal(release.consumerId, 'stationary-throttle-consumer');
    assert.equal(release.enabled, false);
    recordEnvironmentVisualReadResult({ ...release, vision: { enabled: false } });
    assert.equal(suspendStationaryEnvironmentDepthDemand(throttleSessionId, record.executionId), 0);
  } finally {
    store.close();
    disconnect();
  }
});
