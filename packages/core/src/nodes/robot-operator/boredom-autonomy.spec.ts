import { parseContext } from '../../context-serialization.js';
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
const { setAuditEnabled } = await import('../../audit.js');
setAuditEnabled(false);
after(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
  if (originalRoot === undefined) delete process.env.METAHUMAN_ROOT;
  else process.env.METAHUMAN_ROOT = originalRoot;
});

const { ConversationHistoryNode } = await import('../context/conversation-history.node.js');
const { TextInputNode } = await import('../input/text-input.node.js');
const { ModelRouterNode } = await import('../llm/model-router.node.js');
const {
  robotAutonomyControllerContextNode,
  robotGoalReviewContextNode,
} = await import('./context-builder.node.js');
const { robotAutonomyTaskCatalogNode } = await import('./task-catalog.node.js');
const { robotOperatorInputNode } = await import('./input.node.js');

const ALL_AUTONOMY_ROUTES = {
  needsResponse: true,
  needsConversationHistory: true,
  needsMemory: true,
  needsRobotStatus: true,
  needsEnvironment: true,
  needsVision: true,
  needsAction: true,
};

test('an input wait handles real user and autonomy events without an authorization state', async () => {
  const { executionEventWaitNode } = await import('../utility/execution-event-wait.node.js');
  const config = path.join(testRoot, 'etc', 'active-operator.json');
  for (const mode of ['full', 'semi', 'reactive']) {
    fs.writeFileSync(config, JSON.stringify({ autonomyMode: mode }));
    const events = [{ kind: 'autonomy_trigger', payload: { triggerId: 'fixture' } },
      { kind: 'user_steering', payload: { userMessage: 'Updated intention', ttsGeneration: 7 } }];
    const reasons: string[] = [];
    const result = await executionEventWaitNode.execute({}, {
      graphExecution: { waitForEvent: (reason: string) => { reasons.push(reason); return events.shift(); } },
    }, { userGraph: 'environment', autonomyGraph: 'robot-autonomy-controller' });
    assert.deepEqual(reasons, Array(mode === 'reactive' ? 2 : 1).fill('user_or_autonomy'));
    assert.equal(result.invocation.graph, mode === 'reactive' ? 'environment' : 'robot-autonomy-controller');
    if (mode === 'reactive') {
      assert.equal(result.invocation.context.userMessage, 'Updated intention');
      assert.equal(result.invocation.context.ttsGeneration, 7);
    } else assert.equal(result.invocation.context.triggerId, 'fixture');
  }
});

test('execution context represents repeated observations losslessly without copying their unchanged envelopes', async () => {
  const { executionEventContext } = await import('../utility/execution-context.node.js');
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
  const { executionEventContext } = await import('../utility/execution-context.node.js');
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

function robotObservation() {
  return {
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    sessionId: 'robot-1',
    timestamp: '2026-08-03T12:00:00.000Z',
    capabilities: {
      actions: ['captureImage', 'requestMotion', 'sendText'],
      visual: true,
      movement: true,
    },
    state: { body: { authenticated: true, cameraReady: true } },
    visual: {
      id: 'camera-1',
      timestamp: '2026-08-03T12:00:00.000Z',
      mimeType: 'image/jpeg',
      dataUrl: 'data:image/jpeg;base64,/9j/2Q==',
      metadata: { correlationId: 'cycle-1' },
    },
    visuals: [],
    feedback: [{
      id: 'capture-completed',
      timestamp: '2026-08-03T12:00:00.000Z',
      type: 'completed' as const,
      message: 'image captured',
      actionId: 'capture-1',
    }],
    metadata: {
      correlationId: 'cycle-1',
      robotObserver: {
        cycleId: 'cycle-1',
        step: 1,
        triggerSource: 'autonomy' as const,
        graph: 'robot-autonomy-controller',
        requestedBy: 'robot-autonomy-controller' as const,
      },
    },
  };
}

function modelInputText(message: any): string {
  if (typeof message?.content === 'string') return message.content
  if (!Array.isArray(message?.content)) return ''
  const textPart = message.content.find((part: any) => part?.type === 'text')
  return typeof textPart?.text === 'string' ? textPart.text : ''
}

function modelInputEnvelope(result: any): any {
  const text = modelInputText(result.messages[1])
  const objectStart = text.indexOf('{')
  assert.ok(objectStart >= 0, 'model input must contain one structured context envelope')
  return parseContext(text.slice(objectStart))
}

test('autonomy decision inputs preserve available sight, capability meanings and the selected specialist brief', async () => {
  const { environmentImageInputNode } = await import('../environment/image-input.node.js');
  const { robotOperatorInputNode } = await import('./input.node.js');
  const frame = { id: 'available-frame', timestamp: '2026-09-08T20:00:00Z',
    dataUrl: 'data:image/jpeg;base64,/9j/2gAA/9k=', metadata: { actionId: 'previous-action' } };
  const image = await environmentImageInputNode.execute({ visual: frame, observationCurrent: false,
    execution: { task: null } }, {});
  assert.equal(image.frames[0]?.id, frame.id);
  assert.equal(image.current, false, 'Available evidence must not masquerade as a new capture');
  const task = { id: 'reflector', name: 'Reflector', description: 'Capability purpose from the catalog',
    kind: 'agent', handler: 'agent.reflector', taskType: 'generic', priority: 'low', tags: [] };
  const context = await robotAutonomyControllerContextNode.execute({ instruction: 'Choose a relevant activity.',
    availableTasks: [task], execution: { task: null } }, {});
  assert.ok(JSON.stringify(context.messages).includes(task.description));
  const brief = { observed: 'A changed circumstance.', instruction: 'Investigate its meaning.', reason: 'It informs the current objective.' };
  const input = await robotOperatorInputNode.execute({}, { robotOperatorContext: { plannerDecision: brief } });
  assert.deepEqual(input.plannerDecision, brief);
})

test('autonomy tracking evidence retains camera identity without stale raw detections or misattributed boxes', async () => {
  const sourceFrame = { robotId: 'p4', gatewayInstance: 'gateway', epoch: 3, counter: 12 };
  const frame = { ...robotObservation().visual, metadata: sourceFrame };
  const recognition = { status: 'fresh', sourceFrame, queryId: 'selected-object',
    objects: [{ label: 'ball', trackId: 'track-7', box: { x: 0.2, y: 0.3, width: 0.2, height: 0.2 } }] };
  const status = { live: { recognition } };
  const observation = { ...robotObservation(), state: { perception: { summary: 'Obsolete raw detection' },
    recognition: { visionOperations: ['search', 'select', 'release'] } } };
  for (const build of [robotAutonomyControllerContextNode, robotGoalReviewContextNode]) {
    for (const counter of [12, 13]) {
      const selected = { ...frame, metadata: { ...sourceFrame, counter } };
      const result = await build.execute({ instruction: 'Fixture instructions.', observation,
        robotStatus: status, currentVisualEvidence: true, frames: [selected],
        images: [{ type: 'image_url', image_url: { url: selected.dataUrl } }] }, {});
      const envelope = modelInputEnvelope(result);
      const supplied = envelope.robotOperatorContext.robotStatus.state.live.recognition;
      assert.equal(supplied.imageAssociation, counter === 12 ? 'exact_frame' : 'different_frame');
      assert.deepEqual(supplied.matchingVisualFrameIds, counter === 12 ? [frame.id] : []);
      assert.equal(supplied.queryId, 'selected-object');
      assert.equal(supplied.objects[0].trackId, 'track-7');
      assert.deepEqual(envelope.robotStimulus.visualEvidence.frames[0].cameraFrame, selected.metadata);
      assert.equal(envelope.robotStimulus.state.perception, undefined);
      assert.deepEqual(envelope.robotStimulus.state.recognition.visionOperations, ['search', 'select', 'release']);
    }
  }
  assert.equal('imageAssociation' in recognition, false, 'Projection must not mutate upstream status');
  assert.equal(observation.state.perception.summary, 'Obsolete raw detection');
});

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
  const user = { role: 'user', content: 'Keep track of this request while considering the results.' };
  const history = await ConversationHistoryNode.execute({}, {
    conversationHistory: [user, ...Array.from({ length: 12 }, (_, index) => ({ role: 'assistant', content: `Autonomous reply ${index}.` }))],
  }, historyProperties);
  assert.equal(history.history.length, historyProperties.limit);
  assert.equal(history.history[0].content, user.content);
  assert.equal(history.history.at(-1).content, 'Autonomous reply 11.');
  const result = await robotAutonomyControllerContextNode.execute({
    instruction: 'Choose an activity from current context.',
    conversationHistory: history.history,
    availableTasks: [],
  }, {}, {});
  assert.equal(result.valid, true);
  assert.ok(JSON.stringify(result.messages).includes(user.content));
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

test('Controller history merge retains the seven inner records outside the separate three-entry window', async () => {
  const inner = Array.from({ length: 10 }, (_, index) => ({
    role: 'reflection', content: `Retained thought ${index}`, timestamp: 1000 + index,
    meta: { idempotencyKey: `inner-record-${index}`, executionId: `thought-execution-${index}`,
      source: 'autonomy', dialogueSource: index === 4 ? 'reflector' : 'robot-autonomy-controller' },
  }));
  const conversation = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 ? 'assistant' : 'user', content: `Conversation entry ${index}`, timestamp: 2000 + index,
  }));
  const inputs = {
    instruction: 'Fixture policy unchanged.', availableTasks: [],
    conversationHistory: [...inner.map(entry => ({ ...entry, role: 'system',
      content: `[Inner thought - ${entry.role}]: ${entry.content}`,
      meta: { ...entry.meta, isInnerDialogue: true, originalRole: entry.role } })), ...conversation],
    innerHistory: inner.slice(-3),
  };
  const original = structuredClone(inputs);
  assert.equal(inputs.conversationHistory.length, 18);
  const result = await robotAutonomyControllerContextNode.execute(inputs, {}, {});
  assert.equal(result.context.recentContextCount, 18, 'Only the three copies of the same stored entries are reconciled');
  assert.equal(result.context.innerContextCount, 10);
  for (const source of inner) {
    const entries = result.context.recentContext.filter((entry: any) => entry.context?.idempotencyKey === source.meta.idempotencyKey);
    assert.equal(entries.length, 1, source.meta.idempotencyKey);
    assert.equal(entries[0].timestamp, source.timestamp);
    assert.equal(entries[0].context.executionId, source.meta.executionId);
    assert.equal(entries[0].context.dialogueSource, source.meta.dialogueSource);
    assert.ok(entries[0].content.includes(source.content));
  }
  assert.deepEqual(result.context.recentContext.filter((entry: any) => !entry.context?.isInnerDialogue), conversation);
  assert.deepEqual(inputs, original, 'Selected source records are unchanged');
});

test('Controller history merge preserves equal text from distinct or unattributed inner records', async () => {
  const text = 'The same words are separate recorded evidence.';
  const result = await robotAutonomyControllerContextNode.execute({
    instruction: 'Fixture policy unchanged.', availableTasks: [],
    conversationHistory: [
      { role: 'system', content: text, timestamp: 1000,
        meta: { isInnerDialogue: true, originalRole: 'reflection', idempotencyKey: 'first-record' } },
      { role: 'system', content: text, timestamp: 2000, meta: { isInnerDialogue: true, originalRole: 'reflection' } },
    ],
    innerHistory: [
      { role: 'reflection', content: text, timestamp: 3000, meta: { idempotencyKey: 'second-record' } },
      { role: 'reflection', content: text, timestamp: 2000 },
    ],
  }, {}, {});
  assert.equal(result.context.innerContextCount, 4, 'Matching words or timestamps do not establish shared record identity');
  assert.deepEqual(result.context.recentContext.map((entry: any) => entry.timestamp), [1000, 2000, 3000, 2000]);
  assert.deepEqual(result.context.recentContext.map((entry: any) => entry.context.idempotencyKey),
    ['first-record', undefined, 'second-record', undefined]);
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

test('Robot Autonomy Controller context combines unfinished work, buffers, bridge state, persona, desires, and task meanings', async () => {
  const tasks = [{
    id: 'boredom-observer',
    name: 'Boredom Observer',
    description: 'Acquires and evaluates one current robot-camera observation.',
    kind: 'agent',
    handler: 'workflow.boredom-observer',
    taskType: 'generic',
    priority: 'low',
    tags: ['robot', 'vision'],
  }];
  const result = await robotAutonomyControllerContextNode.execute({
    instruction: 'Choose what I should do next from current context.',
    bridgeSummary: {
      enabled: true,
      sessionCount: 1,
      pendingCommandCount: 0,
      sessions: [{
        sessionId: 'robot-1',
        environmentId: 'ainekio',
        adapter: 'ainekio-gateway',
        status: 'connected',
        latestObservation: { state: { UNRELATED_DUPLICATE_GATEWAY_STATE: true } },
      }],
    },
    robotStatus: {
      task: {
        objective: 'Find the missing keys.',
        decision: { objectiveComplete: false, outcome: 'incomplete' },
      },
    },
    conversationHistory: [
      { role: 'user', content: 'Please keep looking for my keys.', timestamp: 1000 },
      ...Array.from({ length: 8 }, (_, index) => ({
        role: 'assistant',
        content: `Later autonomous narrative ${index + 1}.`,
      })),
    ],
    innerHistory: [{ role: 'reflection', content: 'The last view was too dark.', timestamp: 2000 }],
    actionHistory: [{ actionId: 'turn-1', status: 'completed', verified: true, requested: { type: 'move', direction: 'right' } }],
    personaText: 'Curious, attentive, and persistent.',
    activeDesires: [{ id: 'desire-1', title: 'Explore carefully', status: 'pending' }],
    availableTasks: tasks,
    autonomyActivityHistory: [{
      taskId: 'prior-observer',
      capabilityId: 'boredom-observer',
      state: 'completed',
      instruction: 'Acquire a current image.',
    }],
    robotObserver: {
      cycleId: 'controller-cycle',
      step: 1,
      triggerSource: 'autonomy',
      graph: 'robot-autonomy-controller',
      requestedBy: 'robot-autonomy-controller',
    },
  }, {}, {});

  assert.equal(result.valid, true);
  assert.equal(result.context.availableTaskCount, 1);
  assert.equal(result.context.activeDesireCount, 1);
  assert.equal(result.context.bridgeSummaryIncluded, true);
  assert.equal(result.context.autonomyActivityCount, 1);
  assert.deepEqual(result.jsonSchema.properties.updates.items.anyOf.map((item: any) => item.properties.operationId.const), ['boredom-observer']);
  const envelope = JSON.parse(result.messages[1].content);
  const entries = envelope.robotOperatorContext.recentNarrativeContext.entries;
  const userTurn = entries.find((entry: any) => entry.content === 'Please keep looking for my keys.');
  const innerTurn = entries.find((entry: any) => entry.content === 'The last view was too dark.');
  assert.equal(userTurn.role, 'user');
  assert.equal(userTurn.timestamp, 1000);
  assert.equal(innerTurn.timestamp, 2000);
  assert.equal(innerTurn.context.isInnerDialogue, true);
  assert.equal(innerTurn.context.originalRole, 'reflection');
  const encoded = JSON.stringify(result.messages);
  assert.match(encoded, /Find the missing keys/);
  assert.match(encoded, /Please keep looking for my keys/);
  assert.match(encoded, /The last view was too dark/);
  assert.match(encoded, /Acquires and evaluates one current robot-camera observation/);
  assert.match(encoded, /Curious, attentive, and persistent/);
  assert.match(encoded, /Explore carefully/);
  assert.match(encoded, /prior-observer/);
  assert.doesNotMatch(encoded, /UNRELATED_DUPLICATE_GATEWAY_STATE/);

});

test('Robot Autonomy Controller context distinguishes checked-empty desires from an absent source', async () => {
  const base = { instruction: 'Assess the supplied context.', availableTasks: [] };
  const checked = await robotAutonomyControllerContextNode.execute({ ...base, activeDesires: [] }, {}, {});
  const checkedContext = JSON.parse(checked.messages[1].content).robotOperatorContext;
  assert.deepEqual(checkedContext.activeDesires.entries, []);
  assert.equal(checkedContext.activeDesires.provenance, 'canonical_agency_storage');
  assert.equal(checked.context.activeDesireCount, 0);

  const absent = await robotAutonomyControllerContextNode.execute(base, {}, {});
  const absentContext = JSON.parse(absent.messages[1].content).robotOperatorContext;
  assert.equal(Object.hasOwn(absentContext, 'activeDesires'), false);
});

test('Robot Goal Review context includes current active desires with its other decision inputs', async () => {
  const result = await robotGoalReviewContextNode.execute({
    instruction: 'Review the current objective from supplied context.',
    observation: robotObservation(),
    robotStatus: {
      task: {
        objective: 'Find the missing keys.',
        decision: { objectiveComplete: false, outcome: 'incomplete' },
      },
    },
    conversationHistory: [
      { role: 'user', content: 'Please help me find the missing keys.' },
      ...Array.from({ length: 8 }, (_, index) => ({
        role: 'assistant',
        content: `Later goal narrative ${index + 1}.`,
      })),
    ],
    activeDesires: [{ id: 'desire-1', title: 'Help find important objects', status: 'pending' }],
    robotObserver: {
      cycleId: 'goal-review-cycle',
      step: 1,
      triggerSource: 'autonomy',
      graph: 'robot-autonomy-controller',
      requestedBy: 'robot-autonomy-controller',
    },
  }, {}, {});

  assert.equal(result.valid, true);
  assert.equal(result.context.activeDesireCount, 1);
  assert.match(JSON.stringify(result.messages), /Help find important objects/);
  assert.match(JSON.stringify(result.messages), /Please help me find the missing keys/);
});

test('Active Operator autonomy controller graph runs compact single-LLM activation assessment with surviving catalog tasks', () => {
  const graph = JSON.parse(fs.readFileSync(
    path.join(ROOT, 'etc/cognitive-graphs/robot-autonomy-controller-mode.json'),
    'utf8',
  ));
  const nodeTypes = graph.nodes.map((node: any) => node.data?.nodeType);
  assert.equal(nodeTypes.filter((type: string) => type === 'model_router').length, 1);
  assert.equal(nodeTypes.filter((type: string) => type === 'orchestrator_llm').length, 0);
  for (const required of [
    'robot_operator_input',
    'environment_bridge_input',
    'robot_autonomy_task_catalog',
    'active_desires',
    'conversation_history',
    'text_input',
    'robot_autonomy_controller_context',
    'model_router',
    'robot_autonomy_controller_parser',
    'active_operator_dispatch',
    'inner_dialogue_buffer',
    'inner_dialogue_saver',
    'tts',
  ]) {
    assert.equal(nodeTypes.includes(required), true, `${required} must be visible in the Active Operator controller graph`);
  }
  const configuredTasks = graph.nodes.find((node: any) => node.id === 'task-catalog')
    ?.data?.properties?.taskIds ?? [];
  assert.deepEqual(configuredTasks, [
    'robot-autonomy-executor',
    'reflector',
    'dreamer',
    'curiosity',
    'train-of-thought',
    'desire-agent',
    'mood',
  ]);
  for (const retired of ['robot-status', 'robot-goal-review', 'boredom-observer', 'boredom-movement', 'boredom-reflection']) {
    assert.equal(configuredTasks.includes(retired), false);
  }
  assert.ok(graph.edges.some((edge: any) => (
    edge.source === 'parser'
    && edge.sourceHandle === 'assessment'
    && edge.target === 'activation-dispatch'
    && edge.targetHandle === 'assessment'
  )));
  assert.ok(graph.edges.some((edge: any) => (
    edge.source === 'autonomy-inner-output'
    && edge.sourceHandle === 'text'
    && edge.target === 'tts-thinking-out'
    && edge.targetHandle === 'innerDialogue'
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

test('Goal Review correlates narrative by real identity and preserves unrelated speakers and dates', async () => {
  const messages = [
    { role: 'user', content: 'Please bow.', timestamp: 1000, meta: { executionId: 'current' } },
    { role: 'assistant', content: 'I am holding a bow.', timestamp: 2000, meta: { executionId: 'current' } },
    { role: 'user', content: 'Yesterday was cloudy.', timestamp: 500, meta: { correlationId: null } },
    { role: 'assistant', content: 'An unrelated recollection.', timestamp: 600, meta: { executionId: 'other' } },
  ];
  for (const executionId of ['', 'current']) {
    const result = await robotGoalReviewContextNode.execute({
      instruction: 'Review the current objective from supplied context.',
      observation: robotObservation(), conversationHistory: messages,
      execution: { executionId, task: { objective: 'Please bow.' } },
    }, {}, {});
    const envelope = JSON.parse(result.messages[1].content);
    const narrative = envelope.robotOperatorContext;
    assert.deepEqual(narrative.correlatedTaskNarrative.map((entry: any) => entry.content),
      executionId ? messages.slice(0, 2).map(entry => entry.content) : []);
    assert.deepEqual(narrative.recentNarrativeContext.entries.map((entry: any) => [entry.role, entry.timestamp]),
      messages.slice(executionId ? 2 : 0).map(entry => [entry.role, entry.timestamp]));
  }
});

test('autonomy receives image-bound face estimates separately from a different live frame', async () => {
  const recognition = { robotId: 'p4', gatewayInstance: 'gateway', epoch: 3, frameCounter: 43,
    observedAt: '2026-10-24T01:46:41Z', backend: 'ultralytics+sface',
    objects: [{ label: 'person', score: 0.9, identity: { state: 'face_match', name: 'Greg', similarity: 0.82 } }] }
  const frame = { ...robotObservation().visual, metadata: {
    robotId: 'p4', gatewayInstance: 'gateway', epoch: 3, counter: 43, recognition,
  } }
  for (const build of [robotAutonomyControllerContextNode, robotGoalReviewContextNode]) {
    const result = await build.execute({ instruction: 'Fixture instructions.', observation: robotObservation(),
      robotStatus: { live: { recognition: { sourceFrame: { robotId: 'p4', gatewayInstance: 'gateway', epoch: 3, counter: 44 }, objects: [] } } },
      currentVisualEvidence: true, frames: [frame],
      images: [{ type: 'image_url', image_url: { url: frame.dataUrl } }],
    }, {})
    const envelope = modelInputEnvelope(result)
    assert.deepEqual(envelope.robotStimulus.visualEvidence.frames[0].recognition, recognition)
    assert.equal(envelope.robotOperatorContext.robotStatus.state.live.recognition.imageAssociation, 'different_frame')
    assert.deepEqual(result.frames, [frame])
    assert.ok(result.messages[1].content.some((part: any) => part.image_url?.url === frame.dataUrl))
  }
})

test('Full assessment separates dated operation decisions from current capabilities and retains inner execution attribution', async () => {
  const historical = { operationId: 'boredom-movement', activation: 0, reason: 'Earlier feedback was below calibration.',
    instruction: 'Do not move during that earlier operation.', assessedAt: '2026-10-26T09:53:22Z' }
  const activity = { correlationId: 'original-decision', instruction: historical.instruction, reason: historical.reason,
    createdAt: historical.assessedAt, state: 'completed' }
  const input = {
    instruction: 'Fixture policy unchanged.', fullInstruction: 'Fixture full policy unchanged.',
    activationState: { mode: 'full', operations: [{ id: 'boredom-movement', name: 'Movement', activation: 0,
      activationThreshold: 100, lastAssessment: historical, recordedActivity: [activity] }] },
    observation: { ...robotObservation(), state: { body: { authenticated: true },
      feedback: { observedAt: '2026-10-26T12:14:41Z', usable: true, below_calibration_mask: 0 } } },
    innerHistory: [
      { role: 'reflection', content: historical.instruction, timestamp: 1000,
        meta: { source: 'autonomy', executionId: 'original-decision', cycleId: 'cycle-a', operationId: 'boredom-movement',
          idempotencyKey: 'original-entry', sourceObservationAt: historical.assessedAt } },
      { role: 'reflection', content: historical.instruction, timestamp: 2000,
        meta: { source: 'autonomy', executionId: 'different-decision', idempotencyKey: 'different-entry' } },
    ],
  }
  const result = await robotAutonomyControllerContextNode.execute(input, {}, {})
  const envelope = modelInputEnvelope(result)
  assert.equal(result.messages[0].content, input.fullInstruction)
  const semi = await robotAutonomyControllerContextNode.execute({ ...input,
    activationState: { ...input.activationState, mode: 'semi' },
  }, {}, {})
  assert.equal(semi.messages[0].content, input.instruction, 'Semi keeps its exact graph-owned instruction')
  assert.deepEqual(envelope.robotStimulus.state.feedback, input.observation.state.feedback)
  const operation = envelope.activeOperator.operations[0]
  assert.equal(operation.activation, 0)
  assert.equal(Object.hasOwn(operation, 'lastAssessment'), false, 'Prior instructions are not attached to a current capability')
  assert.equal(Object.hasOwn(operation, 'recordedActivity'), false)
  assert.deepEqual(envelope.activeOperator.history, [{ operationId: 'boredom-movement', lastAssessment: historical, recordedActivity: [activity] }])
  const narrative = envelope.robotOperatorContext.recentNarrativeContext.entries
  assert.equal(narrative.length, 2, 'Equal words from separate decisions remain separate evidence')
  assert.equal(narrative[0].context.executionId, 'original-decision')
  assert.equal(narrative[0].context.idempotencyKey, 'original-entry')
  assert.equal(narrative[0].context.sourceObservationAt, historical.assessedAt)
  assert.equal(narrative[0].context.operationId, 'boredom-movement')
  assert.equal(narrative[1].context.executionId, 'different-decision')
  assert.deepEqual(narrative.map((entry: any) => entry.timestamp), [1000, 2000])
})

test('Full assessment omits raw firmware calibration, sprite tables, redundant workReceipt wrappers, and <think> reasoning scratchpads while preserving genuine evidence', async () => {
  const result = await robotAutonomyControllerContextNode.execute({
    instruction: 'Fixture policy.',
    fullInstruction: 'Fixture full policy.',
    activationState: {
      mode: 'full',
      operations: [{
        id: 'robot-autonomy-executor',
        name: 'Executor',
        activation: 85,
        activationThreshold: 100,
        lastAssessment: { operationId: 'robot-autonomy-executor', activation: 85, reason: 'Explore', instruction: 'Scan', assessedAt: '2026-11-28T00:00:00Z' },
        recordedActivity: [{
          taskId: 'task-1',
          capabilityId: 'robot-autonomy-executor',
          handler: 'environment.observation',
          state: 'completed',
          createdAt: '2026-11-28T00:00:00Z',
          executionIds: ['exec-1'],
          result: {
            workReceipt: { state: 'completed', result: { robotObserver: { cycleId: 'c1' }, executionId: 'exec-1', graphExecuted: true } },
            executions: [{
              executionId: 'exec-1',
              status: 'completed',
              objective: { objectiveId: 'obj-1', instruction: 'Scan', objective: 'Scan', status: 'completed' },
              results: [{
                eventId: 'ev-1',
                executionId: 'exec-1',
                sequence: 2,
                kind: 'physical_result',
                actionId: 'act-1',
                workItemId: 'work-1',
                receivedAt: '2026-11-28T00:00:02Z',
                timestamp: '2026-11-28T00:00:02Z',
                requested: { id: 'act-1', type: 'requestMotion', description: 'Look around', extra: 'drop' },
                feedback: { type: 'completed', message: 'Motion finished', data: { raw: 123 } },
              }],
            }],
          },
        }],
      }],
    },
    observation: {
      ...robotObservation(),
      capabilities: {
        actions: ['move', 'requestMotion', 'captureImage'],
        expressionLibrary: Array.from({ length: 24 }, (_, i) => ({ name: `expr_${i}`, frames: [1, 2, 3] })),
        locomotion: { gaits: ['walk'], programSteps: ['raw_step_schema'] },
      },
      state: {
        body: { robotId: 'p4', authenticated: true },
        freestyleMovement: { internal: 'verbose' },
        locomotionMeasurement: { available: true, headingDeg: 90, moving: false, rawSamples: [1, 2, 3] },
        gateway: {
          robots: {
            p4: {
              model: 'v2-12servo',
              connection_state: 'online',
              status: { vbat: 8.1, state: 'idle', output_ready: true, output_armed: true, calibration: { joints: [500, 2500] }, imu: { covariance: [0, 1] } },
              last_terminal: { t: 'calibration', joints: [500, 2500], pulse_max_us: 2500 },
            },
          },
        },
      },
    },
    innerHistory: [
      { role: 'reasoning', content: 'Long token-by-token scratchpad that should stay in UI buffer only.', timestamp: 1000 },
      { role: 'reflection', content: 'Concise autonomous reflection retained for continuity.', timestamp: 2000 },
    ],
  }, {}, {})
  const envelope = modelInputEnvelope(result)
  assert.deepEqual(envelope.robotStimulus.capabilities.actions, ['move', 'requestMotion', 'captureImage'])
  assert.equal(envelope.robotStimulus.capabilities.expressionLibrary, undefined)
  assert.equal(envelope.robotStimulus.capabilities.expressionCount, 24)
  assert.equal(envelope.robotStimulus.capabilities.locomotion.programSteps, undefined)
  assert.equal(envelope.robotStimulus.state.freestyleMovement, undefined)
  assert.equal(envelope.robotStimulus.state.locomotionMeasurement.rawSamples, undefined)
  assert.equal(envelope.robotStimulus.state.gateway.selectedRobot.status.vbat, 8.1)
  assert.equal(envelope.robotStimulus.state.gateway.selectedRobot.status.calibration, undefined)
  assert.equal(envelope.robotStimulus.state.gateway.selectedRobot.lastTerminal, undefined)
  const historyItem = envelope.activeOperator.history[0].recordedActivity[0]
  assert.equal(historyItem.result.workReceipt, undefined)
  assert.equal(historyItem.result.executions[0].results[0].feedback.message, 'Motion finished')
  assert.equal(envelope.robotOperatorContext.recentNarrativeContext.entries.length, 1)
  assert.equal(envelope.robotOperatorContext.recentNarrativeContext.entries[0].content, 'Concise autonomous reflection retained for continuity.')
})
