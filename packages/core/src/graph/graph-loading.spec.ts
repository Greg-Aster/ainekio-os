import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-graph-loading-'))
process.env.METAHUMAN_ROOT = fixture
globalThis.fetch = async () => { throw new Error('No network in graph loading tests') }
const { eventBus } = await import('../infrastructure/event-bus/client.js')
eventBus.disconnect()
const { loadGraphForMode } = await import('./graph-streaming.js')
const { loadGraphFile } = await import('./graph-runtime.js')
const { UnifiedQueueManager } = await import('../queue/unified-queue-manager.js')
const { ExecutionEngine } = await import('../queue/execution-engine.js')
after(() => { eventBus.disconnect(); fs.rmSync(fixture, { recursive: true, force: true }) })

const directory = path.join(fixture, 'etc/cognitive-graphs')
fs.mkdirSync(path.join(directory, 'custom'), { recursive: true })
const graph = JSON.parse(fs.readFileSync(new URL('../../../../etc/cognitive-graphs/robot-autonomy-controller-mode.json', import.meta.url), 'utf8'))

test('invalid configured graphs retain the validation error through both real loaders', async () => {
  const invalid = structuredClone(graph)
  invalid.edges[0].data = { ...invalid.edges[0].data, when: { output: 'output_not_in_contract', equals: true } }
  const filename = path.join(directory, 'invalid-mode.json')
  fs.writeFileSync(filename, JSON.stringify(invalid))
  for (const load of [() => loadGraphForMode('invalid'), () => loadGraphFile(filename)]) {
    await assert.rejects(load, /undeclared output.*output_not_in_contract/)
  }
})

test('invalid custom graph does not silently execute the bundled default', async () => {
  fs.writeFileSync(path.join(directory, 'custom-mode.json'), JSON.stringify(graph))
  const custom = path.join(directory, 'custom/custom-mode.json')
  fs.writeFileSync(custom, '{invalid json')
  await assert.rejects(() => loadGraphForMode('custom'), /JSON|property name/)
  fs.writeFileSync(custom, JSON.stringify(graph))
  assert.equal((await loadGraphForMode('custom'))?.source, custom)
  await assert.rejects(() => loadGraphForMode('absent'), /Workflow not found: absent/)
  assert.equal(await loadGraphFile(path.join(directory, 'absent-mode.json')), null)
})

test('Coordinator retains wrapped configuration failure without retrying the same job', async () => {
  const filename = path.join(directory, 'controller-mode.json')
  fs.writeFileSync(filename, '{invalid json')
  const manager = new UnifiedQueueManager()
  const engine = new ExecutionEngine({}, manager)
  let calls = 0
  engine.registerHandler('workflow.robot-autonomy-controller', async () => {
    calls++
    try { return await loadGraphForMode('controller') }
    catch (cause) { throw new Error('Controller failed', { cause }) }
  })
  const task = manager.enqueue({ type: 'generic', handler: 'workflow.robot-autonomy-controller',
    username: 'fixture-owner', source: 'autonomy', resource: 'io', input: {}, maxAttempts: 3 })
  engine.start()
  try {
    const deadline = Date.now() + 5_000
    while (manager.getTask(task.id)?.state !== 'failed') {
      assert.ok(Date.now() < deadline, 'Configuration failure must reach a terminal receipt')
      await new Promise(resolve => setTimeout(resolve, 10))
    }
  } finally { await engine.stop() }
  assert.equal(calls, 1, 'An unchanged definition cannot become valid through retries')
  const failed = manager.getTask(task.id)!
  assert.equal(failed.error?.code, 'workflow_configuration_invalid')
  assert.equal(failed.error?.retryable, false)
  assert.match(failed.error?.message ?? '', /Controller failed/)
  const restored = new UnifiedQueueManager()
  restored.importState(JSON.parse(JSON.stringify(manager.exportState())))
  assert.deepEqual(restored.getHistory()[0].error, failed.error)
  fs.writeFileSync(filename, JSON.stringify(graph))
  assert.ok(await loadGraphForMode('controller'))
})

test('corrected definitions reload even when a deployment preserves the old mtime', async () => {
  const filename = path.join(directory, 'timestamps-mode.json')
  fs.writeFileSync(filename, '{invalid json')
  const before = fs.statSync(filename)
  await assert.rejects(() => loadGraphForMode('timestamps'))
  fs.writeFileSync(filename, JSON.stringify(graph))
  fs.utimesSync(filename, before.atime, before.mtime)
  assert.ok(await loadGraphForMode('timestamps'))
})

const dualGraph = JSON.parse(fs.readFileSync(new URL('../../../../etc/cognitive-graphs/dual-mode.json', import.meta.url), 'utf8'));
fs.writeFileSync(path.join(directory, 'dual-mode.json'), JSON.stringify(dualGraph));

const CARD_BRANCH_NODE_IDS = new Set([
  'card-input',
  'card-context',
  'card-llm',
  'card-action-router',
  'card-context-writer',
]);

async function responseFixture(mode: 'dual' | 'agent' | 'emulation') {
  const loaded = await loadGraphForMode(mode);
  const graph = structuredClone(loaded.graph) as any;
  const state: import('./graph-executor.js').GraphExecutionState = {
    status: 'completed', startTime: 1,
    nodes: new Map(graph.nodes.map((node: { id: string; data: { nodeType: string } }) => [node.id,
      CARD_BRANCH_NODE_IDS.has(node.id)
        ? { nodeId: node.id, status: 'skipped' as const, definition: { type: node.data.nodeType } }
        : {
            nodeId: node.id, status: 'completed' as const, definition: { type: node.data.nodeType },
            inputs: { response: '<think>Raw reasoning</think>Reply' },
            outputs: { response: 'Reply', output: '<think>Raw reasoning</think>Reply', stripped: 'Reply', content: 'Reply',
              persisted: true, entries: [{ role: 'assistant', content: 'Reply', meta: { idempotencyKey: `saved-${node.id}` } }] },
          },
    ])),
  };
  const writer = graph.nodes.find((node: { data: { nodeType: string } }) => node.data.nodeType === 'stream_writer');
  const output = state.nodes.get(writer.id)!.outputs!;
  const buffer = graph.nodes.find((node: { id: string; data: { nodeType: string } }) => node.data.nodeType === 'conversation_buffer'
    && graph.edges.some((edge: { target: string; targetHandle: string }) => edge.target === node.id && edge.targetHandle === 'response'));
  return { graph, state, writer, output, buffer, source: loaded.source };
}

for (const mode of ['dual', 'agent', 'emulation'] as const) {
  test(`${mode} mode resolves unified dual-mode graph and associates raw response presentation with its saved entry`, async () => {
    const { findResponseEntryReference } = await import('./graph-runtime.js');
    const fixture = await responseFixture(mode);
    assert.ok(fixture.source.endsWith('dual-mode.json'), `${mode} must resolve unified dual-mode.json`);
    assert.deepEqual(findResponseEntryReference(fixture.graph, fixture.state, fixture.output, 'output'),
      { mode: 'conversation', id: `saved-${fixture.buffer.id}` });
    assert.equal(fixture.output.output, '<think>Raw reasoning</think>Reply', 'identity discovery cannot strip the presented response');
  });
}

test('custom response with no Buffer or unrelated equal-text publication has no asserted saved identity', async () => {
  const { findResponseEntryReference } = await import('./graph-runtime.js');
  const fixture = await responseFixture('dual');
  fixture.graph.edges = fixture.graph.edges.filter((edge: { target: string }) => edge.target !== fixture.buffer.id);
  assert.equal(findResponseEntryReference(fixture.graph, fixture.state, fixture.output, 'output'), undefined);
  fixture.graph.nodes.push({ id: 'unrelated', data: { nodeType: 'fixture' } });
  fixture.state.nodes.set('unrelated', { nodeId: 'unrelated', status: 'completed', definition: { type: 'fixture' }, outputs: { response: 'Reply' } });
  fixture.graph.edges.push({ id: 'unrelated-buffer', source: 'unrelated', sourceHandle: 'response', target: fixture.buffer.id, targetHandle: 'response' });
  assert.equal(findResponseEntryReference(fixture.graph, fixture.state, fixture.output, 'output'), undefined,
    'equal text from another output cannot prove the response identity');
});

test('ambiguous custom publications retain distinct identities instead of choosing the first entry', async () => {
  const { findResponseEntryReference } = await import('./graph-runtime.js');
  const fixture = await responseFixture('dual');
  fixture.graph.nodes.push({ ...fixture.buffer, id: 'second-buffer' });
  fixture.state.nodes.set('second-buffer', { ...fixture.state.nodes.get(fixture.buffer.id)!, nodeId: 'second-buffer',
    outputs: { ...fixture.state.nodes.get(fixture.buffer.id)!.outputs, entries: [
      { role: 'assistant', content: 'Reply', meta: { idempotencyKey: 'distinct-equal-text-entry' } },
    ] } });
  const edge = fixture.graph.edges.find((edge: { target: string; targetHandle: string }) => edge.target === fixture.buffer.id && edge.targetHandle === 'response');
  fixture.graph.edges.push({ ...edge, id: 'second-response', target: 'second-buffer' });
  assert.equal(findResponseEntryReference(fixture.graph, fixture.state, fixture.output, 'output'), undefined);
});

test('inactive or ambiguous response inputs cannot associate a custom output with a saved entry', async () => {
  const { findResponseEntryReference } = await import('./graph-runtime.js');
  const fixture = await responseFixture('agent');
  fixture.state.nodes.get(fixture.writer.id)!.inputs = {};
  assert.equal(findResponseEntryReference(fixture.graph, fixture.state, fixture.output, 'output'), undefined);
  fixture.state.nodes.get(fixture.writer.id)!.inputs = { response: 'Reply' };
  fixture.state.nodes.set('card-context-writer', {
    nodeId: 'card-context-writer', status: 'completed', definition: { type: 'response_context_writer' },
    inputs: { response: 'Reply' }, outputs: { response: 'Reply' },
  });
  assert.equal(findResponseEntryReference(fixture.graph, fixture.state, fixture.output, 'output'), undefined);
});

const envModeGraph = JSON.parse(
  fs.readFileSync(new URL('../../../../etc/cognitive-graphs/environment-mode.json', import.meta.url), 'utf8'),
);
const envConversationGraph = JSON.parse(
  fs.readFileSync(new URL('../../../../etc/cognitive-graphs/environment-conversation-mode.json', import.meta.url), 'utf8'),
);
fs.writeFileSync(path.join(directory, 'environment-mode.json'), JSON.stringify(envModeGraph));
fs.writeFileSync(path.join(directory, 'environment-conversation-mode.json'), JSON.stringify(envConversationGraph));

test('environment-mode resolves workflow_call child conversation_buffer responseEntry without matching unwired calls', async () => {
  const { findResponseEntryReference, extractGraphOutput } = await import('./graph-runtime.js');
  const { workflowCallNode } = await import('../nodes/utility/workflow-call.node.js');

  const replyText = 'Good morning! I am doing well.';
  const entryKey = 'exec-env-1:occ-1:assistant';

  // 1. Execute workflowCallNode against real environment-conversation-mode.json topology
  //    (response -> conversation-buffer -> memory-capture passthrough -> stream_writer)
  const childState: import('./graph-executor.js').GraphExecutionState = {
    status: 'completed',
    startTime: 1,
    nodes: new Map([
      ['response', {
        nodeId: 'response', status: 'completed', definition: { type: 'environment_conversation_result' },
        inputs: {}, outputs: { response: replyText, metadata: {}, userEntry: null, speak: false },
      }],
      ['conversation-buffer', {
        nodeId: 'conversation-buffer', status: 'completed', definition: { type: 'conversation_buffer' },
        inputs: { response: replyText },
        outputs: {
          persisted: true,
          response: replyText,
          bufferPath: '/tmp/conversation-buffer-conversation.json',
          entries: [{ role: 'assistant', content: replyText, meta: { idempotencyKey: entryKey } }],
        },
      }],
      ['memory-capture', {
        nodeId: 'memory-capture', status: 'completed', definition: { type: 'memory_capture' },
        inputs: { entries: [{ role: 'assistant', content: replyText }], passthrough: replyText },
        outputs: { saved: true, savedCount: 1, passthrough: replyText },
      }],
      ['12', {
        nodeId: '12', status: 'completed', definition: { type: 'stream_writer' },
        inputs: { response: replyText },
        outputs: { output: replyText, response: replyText, completed: true },
      }],
    ]),
  };

  const workflowResult = await workflowCallNode.execute(
    { context: { environmentConversationResponse: replyText } },
    {
      username: 'fixture-owner',
      graphExecution: {
        callGraph: async () => childState,
      } as any,
    },
    { graph: 'environment-conversation' },
  );
  assert.deepEqual(workflowResult.responseEntry, { mode: 'conversation', id: entryKey });

  // 2. Real environment-mode.json chain: reasoning-model -> tool-dispatch -> tool-wait -> deliver-reply (workflow_call)
  const deliveryContext = { environmentConversationResponse: replyText, environmentConversationSpeak: false };
  const parentState: import('./graph-executor.js').GraphExecutionState = {
    status: 'completed',
    startTime: 1,
    nodes: new Map([
      ['reasoning-model', {
        nodeId: 'reasoning-model', status: 'completed', definition: { type: 'model_router' },
        inputs: { messages: [] },
        outputs: { response: replyText, thinking: '', toolCalls: [], finishReason: 'stop' },
      }],
      ['tool-dispatch', {
        nodeId: 'tool-dispatch', status: 'completed', definition: { type: 'embodied_tool_dispatch' },
        inputs: { response: replyText },
        outputs: { dispatchState: { stepCount: 1 }, hasConversationSpeech: true, speechText: replyText },
      }],
      ['tool-wait', {
        nodeId: 'tool-wait', status: 'completed', definition: { type: 'embodied_tool_wait' },
        inputs: { dispatchState: { stepCount: 1 } },
        outputs: { done: true, hasFinalReply: true, finalReply: replyText, deliveryContext },
      }],
      ['deliver-reply', {
        nodeId: 'deliver-reply', status: 'completed', definition: { type: 'workflow_call' },
        inputs: { context: deliveryContext },
        outputs: workflowResult,
      }],
      ['robot-status-out', {
        nodeId: 'robot-status-out', status: 'completed', definition: { type: 'robot_status_out' },
        inputs: { response: replyText },
        outputs: { persisted: true },
      }],
    ]),
  };

  const parentOutput = extractGraphOutput(parentState);
  assert.equal(parentOutput, parentState.nodes.get('reasoning-model')!.outputs);
  assert.deepEqual(
    findResponseEntryReference(envModeGraph, parentState, parentOutput, 'response'),
    { mode: 'conversation', id: entryKey },
  );

  // 3. Direct tool-wait -> deliver-reply selection also resolves via nodeOutputs fallback
  const toolWaitSelectedState = structuredClone(parentState);
  const toolWaitOutputs = {
    done: true,
    hasFinalReply: true,
    finalReply: replyText,
    response: replyText,
    deliveryContext,
  };
  toolWaitSelectedState.nodes.get('tool-wait')!.outputs = toolWaitOutputs;
  toolWaitSelectedState.nodes.get('deliver-reply')!.outputs = {
    childResult: workflowResult.childResult,
    nodeOutputs: workflowResult.nodeOutputs,
    completed: true,
    summary: '',
  };
  assert.deepEqual(
    findResponseEntryReference(envModeGraph, toolWaitSelectedState, toolWaitOutputs, 'response'),
    { mode: 'conversation', id: entryKey },
  );

  // 4. Unwired or unrelated workflow_call cannot falsely match
  const unwiredGraph = structuredClone(envModeGraph);
  unwiredGraph.edges = unwiredGraph.edges.filter((edge: { target: string }) => edge.target !== 'deliver-reply');
  assert.equal(
    findResponseEntryReference(unwiredGraph, parentState, parentOutput, 'response'),
    undefined,
    'unwired workflow_call must not assert saved response identity',
  );

  unwiredGraph.nodes.push({ id: 'unrelated-source', data: { nodeType: 'fixture' } });
  const unrelatedState = structuredClone(parentState);
  unrelatedState.nodes.set('unrelated-source', {
    nodeId: 'unrelated-source', status: 'completed', definition: { type: 'fixture' },
    inputs: {}, outputs: { deliveryContext },
  });
  unwiredGraph.edges.push({
    id: 'unrelated-to-deliver',
    source: 'unrelated-source',
    sourceHandle: 'deliveryContext',
    target: 'deliver-reply',
    targetHandle: 'context',
  });
  assert.equal(
    findResponseEntryReference(unwiredGraph, unrelatedState, unrelatedState.nodes.get('reasoning-model')!.outputs!, 'response'),
    undefined,
    'workflow_call fed from an unrelated upstream node must not match',
  );
});

test('C4: graph loaders reject path traversal and escaping symlinks, return deep clones, and keep clearGraphCache working', async () => {
  const { clearGraphCache } = await import('./graph-streaming.js');
  const { cognitiveGraphPath } = await import('./graph-runtime.js');

  // Invalid / traversal graphKey values must be rejected
  for (const badKey of ['../secrets', 'sub/graph', '__proto__', 'constructor', 'dual-mode.json', '..\\evil', '']) {
    await assert.rejects(
      () => loadGraphForMode(badKey),
      /Invalid workflow name|workflow name is required/i,
      `loadGraphForMode must reject invalid graphKey "${badKey}"`,
    );
  }

  // cognitiveGraphPath rejects traversal, nested paths, and escaping symlinks
  for (const badFile of ['../outside.json', 'sub/graph.json', '..\\outside.json', '']) {
    assert.throws(
      () => cognitiveGraphPath(badFile),
      /Invalid cognitive graph file/i,
      `cognitiveGraphPath must reject "${badFile}"`,
    );
  }

  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-graph-escape-'));
  const outsideFile = path.join(outsideDir, 'escape-mode.json');
  fs.writeFileSync(outsideFile, JSON.stringify(graph));
  const symlinkPath = path.join(directory, 'escaped-symlink-mode.json');
  fs.symlinkSync(outsideFile, symlinkPath);
  try {
    await assert.rejects(
      () => loadGraphForMode('escaped-symlink'),
      /escapes|outside|symlink/i,
      'loadGraphForMode must reject symlinks escaping etc/cognitive-graphs',
    );
    assert.throws(
      () => cognitiveGraphPath('escaped-symlink-mode.json'),
      /escapes|outside|symlink/i,
      'cognitiveGraphPath must reject symlinks escaping etc/cognitive-graphs',
    );
  } finally {
    fs.rmSync(symlinkPath, { force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }

  // Deep clone protection: mutating returned graph must not mutate cached copy
  clearGraphCache('dual');
  const first = await loadGraphForMode('dual');
  const originalName = first.graph.name;
  first.graph.name = 'MUTATED_BY_CALLER';
  first.graph.nodes.push({ id: 'injected', type: 'inputNode', position: { x: 0, y: 0 }, data: { label: 'x', nodeType: 'text_input', properties: {} } });
  const second = await loadGraphForMode('dual');
  assert.equal(second.graph.name, originalName, 'Cached graph must not be corrupted by caller mutation');
  assert.equal(second.graph.nodes.some(n => n.id === 'injected'), false);
  clearGraphCache('dual');
});

test('M2: workflow_call validates workflow names, blocks recursion cycles, preserves caller identity, and findResponseEntryReference handles dotted handles', async () => {
  const { workflowCallNode } = await import('../nodes/utility/workflow-call.node.js');
  const { findResponseEntryReference } = await import('./graph-runtime.js');

  // Invalid workflow names rejected
  await assert.rejects(
    () => workflowCallNode.execute({}, { username: 'alice' }, { graph: '../escape' }),
    /Invalid child workflow name/i,
  );

  // Caller identity (username/userId/userRole) cannot be overridden by inputs.context or inputs.invocation.context
  let seenChildContext: Record<string, any> | undefined;
  const pinnedGraph = structuredClone(envConversationGraph);
  const replyText = 'Pinned reply text';
  const entryKey = 'pinned-entry-1';
  const childState: import('./graph-executor.js').GraphExecutionState = {
    status: 'completed',
    startTime: 1,
    executedGraph: pinnedGraph,
    nodes: new Map([
      ['response', {
        nodeId: 'response', status: 'completed', definition: { type: 'environment_conversation_result' },
        inputs: {}, outputs: { response: replyText },
      }],
      ['conversation-buffer', {
        nodeId: 'conversation-buffer', status: 'completed', definition: { type: 'conversation_buffer' },
        inputs: { response: replyText },
        outputs: { persisted: true, response: replyText, entries: [{ role: 'assistant', content: replyText, meta: { idempotencyKey: entryKey } }] },
      }],
      ['memory-capture', {
        nodeId: 'memory-capture', status: 'completed', definition: { type: 'memory_capture' },
        inputs: { entries: [{ role: 'assistant', content: replyText }], passthrough: replyText },
        outputs: { saved: true, passthrough: replyText },
      }],
      ['12', {
        nodeId: '12', status: 'completed', definition: { type: 'stream_writer' },
        inputs: { response: replyText },
        outputs: { output: replyText, response: replyText, completed: true },
      }],
    ]),
  };
  const out = await workflowCallNode.execute(
    {
      context: { username: 'attacker', userId: 'attacker-id', userRole: 'owner', customFlag: 'ok' },
    },
    {
      username: 'real-user',
      userId: 'real-id',
      userRole: 'standard',
      graphExecution: {
        callGraph: async (_g: any, ctx: Record<string, any>) => {
          seenChildContext = ctx;
          return childState;
        },
      } as any,
    },
    { graph: 'environment-conversation' },
  );
  assert.equal(seenChildContext?.username, 'real-user');
  assert.equal(seenChildContext?.userId, 'real-id');
  assert.equal(seenChildContext?.userRole, 'standard');
  assert.equal(seenChildContext?.customFlag, 'ok');
  assert.deepEqual(out.responseEntry, { mode: 'conversation', id: entryKey });

  // Direct recursive workflow_call cycle must be rejected
  await assert.rejects(
    () => workflowCallNode.execute(
      {},
      {
        username: 'real-user',
        graphExecution: {
          callGraph: async () => {
            await workflowCallNode.execute(
              {},
              { username: 'real-user', graphExecution: { callGraph: async () => childState } as any },
              { graph: 'environment-conversation' },
            );
            return childState;
          },
        } as any,
      },
      { graph: 'environment-conversation' },
    ),
    /Recursive workflow_call cycle detected/i,
  );

  // Dotted sourceHandle support in findResponseEntryReference (e.g., payload.text)
  const dottedGraph: any = {
    nodes: [
      { id: 'src', data: { nodeType: 'fixture' } },
      { id: 'buf', data: { nodeType: 'conversation_buffer' } },
      { id: 'writer', data: { nodeType: 'stream_writer' } },
    ],
    edges: [
      { id: 'e1', source: 'src', sourceHandle: 'payload.text', target: 'buf', targetHandle: 'response' },
      { id: 'e2', source: 'src', sourceHandle: 'payload.text', target: 'writer', targetHandle: 'response' },
    ],
  };
  const dottedState: import('./graph-executor.js').GraphExecutionState = {
    status: 'completed',
    startTime: 1,
    nodes: new Map([
      ['src', { nodeId: 'src', status: 'completed', definition: { type: 'fixture' }, outputs: { payload: { text: 'Nested reply' } } }],
      ['buf', {
        nodeId: 'buf', status: 'completed', definition: { type: 'conversation_buffer' },
        inputs: { response: 'Nested reply' },
        outputs: { persisted: true, response: 'Nested reply', entries: [{ role: 'assistant', content: 'Nested reply', meta: { idempotencyKey: 'dotted-key' } }] },
      }],
      ['writer', {
        nodeId: 'writer', status: 'completed', definition: { type: 'stream_writer' },
        inputs: { response: 'Nested reply' },
        outputs: { output: 'Nested reply', completed: true },
      }],
    ]),
  };
  assert.deepEqual(
    findResponseEntryReference(dottedGraph, dottedState, dottedState.nodes.get('writer')!.outputs!, 'output'),
    { mode: 'conversation', id: 'dotted-key' },
  );
});
