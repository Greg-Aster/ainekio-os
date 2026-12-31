import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '../../../../..');
const originalRoot = process.env.METAHUMAN_ROOT;
const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-boredom-contracts-'));
process.env.METAHUMAN_ROOT = testRoot;
fs.mkdirSync(path.join(testRoot, 'etc'), { recursive: true });
for (const name of ['agents.json', 'services.json']) {
  fs.copyFileSync(path.join(ROOT, 'etc', name), path.join(testRoot, 'etc', name));
}
fs.mkdirSync(path.join(testRoot, 'brain'), { recursive: true });
// The catalog checks maintained source availability; it never executes these agents.
fs.symlinkSync(path.join(ROOT, 'brain/agents'), path.join(testRoot, 'brain/agents'), 'dir');
globalThis.fetch = async () => { throw new Error('Network access is forbidden in the autonomy contract fixture'); };
const { eventBus } = await import('../../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { setAuditEnabled } = await import('../../system/audit.js');
setAuditEnabled(false);
after(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
  if (originalRoot === undefined) delete process.env.METAHUMAN_ROOT;
  else process.env.METAHUMAN_ROOT = originalRoot;
});

const { ConversationHistoryNode } = await import('../context/conversation-history.node.js');
const { TextInputNode } = await import('../input/text-input.node.js');
const { ModelRouterNode } = await import('../llm/model-router.node.js');
const { robotAutonomyTaskCatalogNode } = await import('./task-catalog.node.js');
const { robotOperatorInputNode } = await import('./input.node.js');

test('execution context represents repeated observations losslessly without copying their unchanged envelopes', async () => {
  const { executionEventContext } = await import('../../durable-execution/execution-context-helpers.js');
  const base = { capabilities: { descriptions: 'Capability information. '.repeat(500) },
    state: { body: { voltage: 7.1 }, toRemove: true }, visual: { id: 'frame-1', timestamp: 'first', dataUrl: 'raw-image-data' } };
  const changed = structuredClone(base);
  changed.state.body.voltage = 7.05;
  delete (changed.state as any).toRemove;
  changed.visual = { ...base.visual, id: 'frame-2', timestamp: 'second' };
  const events = [base, changed, changed].map((environmentObservation, index) => ({
    eventId: `event-${index}`, executionId: 'execution', sequence: index + 1, createdAt: index,
    kind: 'observation_received', payload: { environmentObservation },
  }));
  const original = structuredClone(events);
  const projected = executionEventContext(events);
  let restored: any;
  for (let index = 0; index < projected.length; index++) {
    const payload = projected[index].payload as any;
    if (payload.environmentObservation) restored = structuredClone(payload.environmentObservation);
    else for (const change of payload.observationChanges) {
      let parent = restored;
      for (const key of change.path.slice(0, -1)) parent = parent[key];
      const key = change.path.at(-1);
      if (change.removed) delete parent[key];
      else parent[key] = change.value;
    }
    assert.deepEqual(restored.state, events[index].payload.environmentObservation.state);
    assert.equal(restored.visual.id, events[index].payload.environmentObservation.visual.id);
    assert.deepEqual(restored.capabilities, base.capabilities);
  }
  assert.deepEqual(events, original, 'The durable event history is not changed');
  assert.ok(JSON.stringify(projected).length < JSON.stringify(events).length / 2);
  assert.ok(!JSON.stringify(projected).includes('raw-image-data'));
});


test('execution observations use selected-body evidence without leaking transport diagnostics', async () => {
  const { executionEventContext } = await import('../../durable-execution/execution-context-helpers.js');
  const { projectSelectorState } = await import('../../environment-interface/task-selection.js');
  const details = Array.from({ length: 30 }, (_, index) => ({ index, text: 'Evidence retained. '.repeat(40) }));
  const state = { body: { robotId: 'selected', authenticated: true }, scene: { details }, gateway: {
    joint_contract: { joints: ['transport-only'] },
    robots: {
      selected: { model: 'v2-12servo', profile: 'home', connection_state: 'online',
        heartbeat: { counter: 100 }, body_clock: { clock_samples: 100 },
        last_terminal: { status: 'outcome_unknown', actionId: 'action-1', timestamp: 'original-time' } },
      other: { model: 'v1-8servo', posture: 'standing' },
    },
  } };
  const observation = { id: 'observation-1', timestamp: 'first-time', state };
  const later = structuredClone(observation);
  later.id = 'observation-2'; later.timestamp = 'second-time';
  later.state.gateway.robots.selected.heartbeat.counter++;
  later.state.gateway.robots.selected.body_clock.clock_samples++;
  const receipt = { eventId: 'receipt', executionId: 'execution', sequence: 3, createdAt: 3,
    kind: 'physical_result', actionId: 'action-1', payload: { feedback: {
      type: 'outcome_unknown', actionId: 'action-1', timestamp: 'original-time', message: 'Receipt missing' } } };
  const events = [observation, later].map((environmentObservation, index) => ({
    eventId: `observation-${index}`, executionId: 'execution', sequence: index + 1, createdAt: index,
    kind: 'observation_received', payload: { environmentObservation },
  }));
  const original = structuredClone(events);
  const projected = executionEventContext([...events, receipt]);
  const first = (projected[0].payload as any).environmentObservation;
  assert.deepEqual(first.state, projectSelectorState(state));
  assert.deepEqual(first.state.scene.details, details, 'No implicit length, depth or field budget');
  assert.equal(first.state.gateway.selectedRobot.posture, null, 'Another body cannot establish posture');
  assert.equal(first.state.gateway.selectedRobot.lastTerminal.status, 'outcome_unknown');
  assert.equal(first.timestamp, 'first-time');
  assert.deepEqual((projected[1].payload as any).observationChanges, [
    { path: ['id'], value: 'observation-2' }, { path: ['timestamp'], value: 'second-time' },
  ]);
  assert.deepEqual(projected[2], receipt, 'Action receipt identity, uncertainty and time remain intact');
  assert.deepEqual(events, original, 'Raw transport evidence remains in the durable store');
  assert.equal(JSON.stringify(projected).includes('clock_samples'), false);
  assert.equal(JSON.stringify(projected).includes('transport-only'), false);
});

test('autonomy decision inputs preserve the selected specialist brief', async () => {
  const brief = { observed: 'A changed circumstance.', instruction: 'Investigate its meaning.', reason: 'It informs the current objective.' };
  const input = await robotOperatorInputNode.execute({}, { robotOperatorContext: { plannerDecision: brief } });
  assert.deepEqual(input.plannerDecision, brief);
})

test('configured Conversation Buffer history reads the canonical conversation context', async () => {
  const conversationHistory = [
    { role: 'user', content: 'The blue ball belongs beside the charging station.' },
    { role: 'assistant', content: 'I will remember where it belongs.' },
  ];
  const result = await ConversationHistoryNode.execute({}, {
    conversationHistory,
  }, { mode: 'conversation', limit: 20 });

  assert.equal(result.mode, 'conversation');
  assert.deepEqual(result.history, conversationHistory);
  assert.equal(result.loadedFromBuffer, false);
});

test('configured Inner Buffer history does not fall back to conversation context', async () => {
  const result = await ConversationHistoryNode.execute({}, {
    conversationHistory: [
      { role: 'user', content: 'Continue the previous push-up task.' },
    ],
  }, { mode: 'inner', limit: 3 });

  assert.equal(result.mode, 'inner');
  assert.deepEqual(result.history, []);
  assert.equal(result.loadedFromBuffer, false);
});

test('the configured History-to-Environment path keeps recent user turns bounded cleanly', async () => {
  const graph = JSON.parse(fs.readFileSync(path.join(ROOT, 'etc/cognitive-graphs/environment-mode.json'), 'utf8'));
  const historyProperties = graph.nodes.find((node: any) => node.id === 'conversation-history').data.properties;
  assert.equal(historyProperties.limit, 24);
  assert.equal(historyProperties.blockStride, 8);
  const user = { role: 'user', content: 'Keep track of this request while considering the results.' };
  const seeded = [user, ...Array.from({ length: 30 }, (_, index) => ({ role: 'assistant', content: `Autonomous reply ${index}.` }))];
  const history = await ConversationHistoryNode.execute({}, {
    conversationHistory: seeded,
  }, historyProperties);
  assert.ok(
    history.history.length <= historyProperties.limit
      && history.history.length >= historyProperties.limit - historyProperties.blockStride,
    `Expected block-anchored bounded history within [${historyProperties.limit - historyProperties.blockStride}, ${historyProperties.limit}], got ${history.history.length}`,
  );
  assert.ok(history.history.length < seeded.length, 'History window must prune excess turns beyond configured limit');
  assert.equal(history.history[0].content, user.content);
  assert.equal(history.history.at(-1).content, 'Autonomous reply 29.');
});

test('Robot Operator policy input uses the editable graph message', async () => {
  const result = await TextInputNode.execute({}, {
    userMessage: 'unrelated user fallback',
  }, {
    message: 'editable graph fallback',
    inputKey: '',
  });

  assert.equal(result.text, 'editable graph fallback');
  assert.equal(result.hasTextInput, true);
});

test('Buffer History limit zero defers retention to the canonical buffer owner', async () => {
  const retained = Array.from({ length: 80 }, (_, index) => ({
    role: 'reflection',
    content: `Retained inner entry ${index + 1}`,
  }));
  const result = await ConversationHistoryNode.execute({}, {
    conversationHistory: retained,
  }, { mode: 'conversation', limit: 0 });

  assert.equal(result.count, 80);
  assert.equal(result.pruned, false);
});

test('Agency operational reports stay out of later model history while user messages remain', async () => {
  const retained = [
    { role: 'user', content: 'Please slow down while explaining this.' },
    { role: 'system', content: 'A long historical agency review says to keep moving slowly.', meta: { type: 'desire_generation' } },
    { role: 'assistant', content: 'I will explain the first step.' },
    { role: 'reflection', content: 'Detailed automatic plan review with a full motivation.', meta: { tags: ['agency', 'review', 'inner'] } },
    { role: 'user', content: 'What does that desire mean?', meta: { tags: ['agency'] } },
  ];
  const result = await ConversationHistoryNode.execute({}, { conversationHistory: retained }, { mode: 'conversation', limit: 0 });
  assert.deepEqual(result.history, [retained[0], retained[2], retained[4]]);
  assert.equal(retained.length, 5, 'The model projection does not delete stored history');
});

test('a closed planner gate does not call the model', async () => {
  const result = await ModelRouterNode.execute({ messages: null }, {}, {
    role: 'persona',
    format: 'json',
  });
  assert.equal(result.skipped, true);
  assert.equal(result.response, '');
});

test('Robot Autonomy Controller receives contextual daytime tasks from the canonical Agent Catalog', async () => {
  const catalog = await robotAutonomyTaskCatalogNode.execute({}, {}, {
    taskIds: [
      'robot-autonomy-executor',
      'robot-goal-review',
      'reflector',
      'daydreamer',
      'curiosity',
      'inner-curiosity',
      'desire-agent',
    ],
  });
  assert.deepEqual(catalog.unavailableTaskIds, ['robot-goal-review']);
  assert.deepEqual(catalog.taskIds, [
    'robot-autonomy-executor',
    'reflector',
    'daydreamer',
    'curiosity',
    'inner-curiosity',
    'desire-agent',
  ]);
  const internalWorkers = await robotAutonomyTaskCatalogNode.execute({}, {}, {
    taskIds: ['desire-planner', 'desire-executor'],
  });
  assert.deepEqual(internalWorkers.taskIds, []);
  assert.deepEqual(internalWorkers.unavailableTaskIds, ['desire-planner', 'desire-executor']);
  const reflector = catalog.tasks.find((task: any) => task.id === 'reflector');
  assert.match(reflector?.description ?? '', /reflection/i);
  assert.equal(reflector?.handler, 'agent.reflector');
  const desire = catalog.tasks.find((task: any) => task.id === 'desire-agent');
  assert.equal(desire?.description, 'Creates new desires from attributed evidence, reviews and nurtures existing desires, plans approved work, executes it, and reviews outcomes.');
  assert.equal(desire?.handler, 'agent.desire-generator');
});

test('Active Operator autonomy controller graph runs zero-LLM Salience Governor with surviving catalog tasks', () => {
  const graph = JSON.parse(fs.readFileSync(
    path.join(ROOT, 'etc/cognitive-graphs/robot-autonomy-controller-mode.json'),
    'utf8',
  ));
  const nodeTypes = graph.nodes.map((node: any) => node.data?.nodeType);
  assert.equal(nodeTypes.filter((type: string) => type === 'model_router').length, 0);
  assert.equal(nodeTypes.filter((type: string) => type === 'orchestrator_llm').length, 0);
  for (const required of [
    'robot_operator_input',
    'environment_bridge_input',
    'robot_autonomy_task_catalog',
    'active_desires',
    'conversation_history',
    'salience_governor',
    'active_operator_dispatch',
    'system_buffer',
  ]) {
    assert.equal(nodeTypes.includes(required), true, `${required} must be visible in the Active Operator controller graph`);
  }
  for (const forbidden of ['inner_dialogue_buffer', 'inner_dialogue_saver', 'tts']) {
    assert.equal(nodeTypes.includes(forbidden), false, `${forbidden} must not be present in the Active Operator controller graph`);
  }
  const configuredTasks = graph.nodes.find((node: any) => node.id === 'task-catalog')
    ?.data?.properties?.taskIds ?? [];
  assert.deepEqual(configuredTasks, [
    'robot-autonomy-executor',
    'curiosity',
    'inner-curiosity',
    'daydreamer',
    'train-of-thought',
    'reflector',
    'mood',
  ]);
  for (const retired of ['robot-status', 'robot-goal-review', 'boredom-observer', 'boredom-movement', 'boredom-reflection']) {
    assert.equal(configuredTasks.includes(retired), false);
  }
  assert.ok(graph.edges.some((edge: any) => (
    edge.source === 'salience-governor'
    && edge.sourceHandle === 'assessment'
    && edge.target === 'activation-dispatch'
    && edge.targetHandle === 'assessment'
  )));
  assert.ok(graph.edges.some((edge: any) => (
    edge.source === 'activation-dispatch'
    && edge.sourceHandle === 'systemEvents'
    && edge.target === 'autonomy-system-output'
    && edge.targetHandle === 'events'
  )));
});

test('Robot Operator input preserves directly delegated records without changing trigger attribution', async () => {
  const decision = { observed: ' Recorded\nobservation. ', instruction: ' Recorded\ninstruction. ',
    reason: ' Recorded\nreason. ', decidedAt: '2026-10-25T12:00:00.000Z' };
  const memories = [{ id: 'record-one', content: ' First\nrecord. ', role: 'user' },
    { id: 'record-two', content: ' First\nrecord. ', role: 'assistant' }, ' Legacy\ntext memory. '];
  const robotObserver = { cycleId: 'human-trigger', step: 1, triggerSource: 'user',
    graph: 'robot-autonomy-controller', requestedBy: 'robot-autonomy-controller' };
  const frames = [{ id: 'retained-frame', timestamp: decision.decidedAt, dataUrl: 'fixture-frame',
    metadata: { robotId: 'fixture', epoch: 2, counter: 4 } }];
  const received = await robotOperatorInputNode.execute({}, { robotOperatorContext: {
    robotObserver, plannerDecision: decision, memories, frames, currentVisualEvidence: true,
  } });
  assert.deepEqual(received.plannerDecision, decision);
  assert.deepEqual(received.memories, memories);
  assert.deepEqual(received.frames, frames);
  assert.equal(received.currentVisualEvidence, true);
  assert.equal(received.inputSource, 'user');
  assert.deepEqual(received.responseMetadata, {});

  const services = JSON.parse(fs.readFileSync(path.join(ROOT, 'etc/services.json'), 'utf8'));
  const service = services.services['robot-operator'];
  assert.equal('graph' in service, false);
  assert.equal(Object.hasOwn(service, 'robotStatusGraph'), false);
  assert.equal(Object.hasOwn(service, 'robotGoalReviewGraph'), false);
  assert.equal(Object.hasOwn(service, 'boredomObserverGraph'), false);
  assert.equal(Object.hasOwn(service, 'autonomyGraph'), false);
  assert.equal(service.environmentGraph, 'environment');
  assert.equal(fs.existsSync(path.join(ROOT, 'etc/cognitive-graphs/robot-operator-mode.json')), false);
});
