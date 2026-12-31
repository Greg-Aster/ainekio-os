import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import type { SvelteFlowGraph } from '../graph/cognitive-graph-schema.js';
import type { NodeDefinition } from '../nodes/types.js';

const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-scope4-proto-'));
process.env.METAHUMAN_ROOT = isolatedRoot;
globalThis.fetch = async () => { throw new Error('Network access is forbidden in Scope 4 prototype tests'); };

const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { executeGraph } = await import('../graph/graph-executor.js');
const { ExecutionStore } = await import('../durable-execution/store.js');
const { executionDefinition } = await import('../durable-execution/graph-contract.js');
const { defineNode, nodeExecutors, nodeRegistry } = await import('../nodes/index.js');
const { CANONICAL_TOOL_LOOP_TOOL_NAMES } = await import('../persona/persona-lora-lifecycle.js');
const { resolveAgentCapabilities } = await import('./resolve-agent-capabilities.js');

after(() => {
  eventBus.disconnect();
  fs.rmSync(isolatedRoot, { recursive: true, force: true });
});

function buildScope4Graph(): SvelteFlowGraph {
  return {
    version: '1.0',
    format: 'svelte-flow',
    name: 'Scope 4 Minimal Embodied Prototype',
    scheduler: {
      version: 1,
      activation: 'demand',
      skippedState: 'explicit',
      sideEffectOrder: 'serial-topological',
      maxLoopIterations: 4,
    },
    nodes: [
      {
        id: 'conv-in',
        type: 'inputNode',
        position: { x: 40, y: 80 },
        data: { label: 'Human Message', nodeType: 'user_input', properties: { saveToBuffer: false } },
      },
      {
        id: 'history-src',
        type: 'contextNode',
        position: { x: 40, y: 240 },
        data: {
          label: 'Rolling History',
          nodeType: 'conversation_history',
          properties: { mode: 'conversation', limit: 16, blockStride: 8, includeInnerDialogue: false },
        },
      },
      {
        id: 'robot-state-src',
        type: 'environmentNode',
        position: { x: 40, y: 400 },
        data: { label: 'Robot State', nodeType: 'environment_bridge_input', properties: { sessionId: 'fixture-bot' } },
      },
      {
        id: 'tool-sense',
        type: 'toolNode',
        position: { x: 40, y: 560 },
        data: {
          label: 'Sense Environment Tool',
          nodeType: 'tool_capability',
          properties: { toolName: 'sense_environment' },
        },
      },
      {
        id: 'agent-model',
        type: 'llmNode',
        position: { x: 420, y: 260 },
        data: {
          label: 'Configurable Companion Model',
          nodeType: 'model_router',
          properties: {
            role: 'persona',
            temperature: 0.5,
            maxTokens: 512,
            repeatPenalty: 1.05,
            cachePrompt: true,
            enableThinking: false,
          },
        },
      },
      {
        id: 'reply-dest',
        type: 'outputNode',
        position: { x: 820, y: 200 },
        data: { label: 'Response Destination', nodeType: 'conversation_buffer', properties: { mode: 'conversation' } },
      },
      {
        id: 'reply-tts',
        type: 'outputNode',
        position: { x: 820, y: 360 },
        data: { label: 'Voice Output', nodeType: 'tts', properties: { defaultMode: 'conversation', source: 'scope4' } },
      },
    ],
    edges: [
      { id: 'e-in', source: 'conv-in', sourceHandle: 'message', target: 'agent-model', targetHandle: 'prompt' },
      { id: 'e-hist', source: 'history-src', sourceHandle: 'history', target: 'agent-model', targetHandle: 'messages' },
      { id: 'e-state', source: 'robot-state-src', sourceHandle: 'observation', target: 'agent-model', targetHandle: 'context' },
      { id: 'e-sense', source: 'tool-sense', sourceHandle: 'tool', target: 'agent-model', targetHandle: 'tools' },
      { id: 'e-reply', source: 'agent-model', sourceHandle: 'response', target: 'reply-dest', targetHandle: 'response' },
      { id: 'e-tts', source: 'agent-model', sourceHandle: 'response', target: 'reply-tts', targetHandle: 'conversation' },
    ],
  };
}

async function withTempNodes<T>(nodes: NodeDefinition[], run: () => Promise<T>): Promise<T> {
  for (const node of nodes) {
    nodeRegistry.set(node.id, node);
    nodeExecutors.set(node.id, node.execute);
  }
  try {
    return await run();
  } finally {
    for (const node of nodes) {
      nodeRegistry.delete(node.id);
      nodeExecutors.delete(node.id);
    }
  }
}

test('resolveAgentCapabilities transparently inspects live etc/cognitive-graphs/environment-mode.json', () => {
  const envGraph = JSON.parse(
    fs.readFileSync(new URL('../../../../etc/cognitive-graphs/environment-mode.json', import.meta.url), 'utf8'),
  ) as SvelteFlowGraph;

  const caps = resolveAgentCapabilities(envGraph);
  assert.equal(Object.isFrozen(caps), true);
  assert.equal(Object.isFrozen(caps.tools), true);
  assert.equal(caps.model.nodeId, 'reasoning-model');
  assert.equal(caps.model.role, 'persona');
  assert.equal(caps.model.temperature, 0.7);
  assert.equal(caps.model.maxTokens, -1);
  assert.equal(caps.model.repeatPenalty, 1.05);
  assert.equal(caps.model.cachePrompt, true);
  assert.equal(caps.model.enableThinkingDefault, false);

  assert.deepEqual(caps.historyPolicy, {
    nodeId: 'conversation-history',
    mode: 'conversation',
    limit: 24,
    blockStride: 8,
    includeInnerDialogue: true,
  });

  const sourceMap = new Map(caps.contextSources.map(s => [s.nodeId, s]));
  assert.equal(sourceMap.get('conversation-history')?.zone, 'prefix');
  assert.equal(sourceMap.get('loop-context-init')?.zone, 'prefix');
  assert.equal(sourceMap.get('turn-input')?.zone, 'turn_envelope');
  assert.equal(sourceMap.get('robot-state')?.zone, 'turn_envelope');

  assert.deepEqual(caps.toolNames, [...CANONICAL_TOOL_LOOP_TOOL_NAMES]);
  assert.equal(caps.tools.length, 6);
  assert.equal(caps.matchesToolLoopContract, true);

  assert.deepEqual(caps.outputs, {
    conversationTts: { enabled: true, muted: false, nodeId: 'tts-out' },
    thoughtTts: { enabled: false, muted: true, nodeId: 'tts-thinking-out' },
    conversationBuffer: true,
    episodicMemory: true,
    innerDialogue: true,
    imageOutput: { enabled: true, showDetections: true, showDepth: true },
    robotStatus: true,
  });
  assert.match(caps.kvPrefixFingerprint, /^[a-f0-9]{64}$/);

  // Subset via enabledTools flips matchesToolLoopContract to false.
  const subsetGraph = structuredClone(envGraph);
  subsetGraph.nodes.find(n => n.id === 'loop-context-init')!.data.properties!.enabledTools = ['move_body', 'sense_environment'];
  const subsetCaps = resolveAgentCapabilities(subsetGraph);
  assert.deepEqual(subsetCaps.toolNames, ['sense_environment', 'move_body'], 'Subset must remain in canonical registry order');
  assert.equal(subsetCaps.matchesToolLoopContract, false);
  assert.notEqual(subsetCaps.kvPrefixFingerprint, caps.kvPrefixFingerprint);
});

test('Scope 4 prototype: canvas rewiring invariance, 2-step durable tool turn, and mid-turn AbortController recovery', async () => {
  const baseGraph = buildScope4Graph();
  const baseCaps = resolveAgentCapabilities(baseGraph);
  assert.deepEqual(baseCaps.toolNames, ['sense_environment']);
  assert.equal(baseCaps.matchesToolLoopContract, false);
  assert.equal(baseCaps.outputs.conversationTts.enabled, true);
  assert.equal(baseCaps.outputs.conversationBuffer, true);
  assert.equal(baseCaps.historyPolicy?.blockStride, 8);

  // 1. Shuffling node/edge order & moving (x, y) coordinates preserves bit-identical kvPrefixFingerprint.
  const shuffled = structuredClone(baseGraph);
  shuffled.nodes.reverse();
  shuffled.edges.reverse();
  for (const node of shuffled.nodes) {
    node.position = { x: node.position.x + 999, y: node.position.y - 444 };
  }
  const shuffledCaps = resolveAgentCapabilities(shuffled);
  assert.equal(shuffledCaps.kvPrefixFingerprint, baseCaps.kvPrefixFingerprint);
  assert.deepEqual(shuffledCaps.toolNames, baseCaps.toolNames);
  assert.deepEqual(shuffledCaps.contextSources, baseCaps.contextSources);

  // 2. Disconnecting sense_environment removes the tool & changes kvPrefixFingerprint.
  const disconnected = structuredClone(baseGraph);
  disconnected.edges = disconnected.edges.filter(e => e.id !== 'e-sense');
  const disconnectedCaps = resolveAgentCapabilities(disconnected);
  assert.deepEqual(disconnectedCaps.toolNames, []);
  assert.equal(disconnectedCaps.tools.length, 0);
  assert.equal(disconnectedCaps.matchesToolLoopContract, false);
  assert.notEqual(disconnectedCaps.kvPrefixFingerprint, baseCaps.kvPrefixFingerprint);

  // 3. Muting TTS disables speech output cleanly while preserving nodeId and buffer output.
  const mutedTts = structuredClone(baseGraph);
  mutedTts.nodes.find(n => n.id === 'reply-tts')!.data.muted = true;
  const mutedCaps = resolveAgentCapabilities(mutedTts);
  assert.deepEqual(mutedCaps.outputs.conversationTts, { enabled: false, muted: true, nodeId: 'reply-tts' });
  assert.equal(mutedCaps.outputs.conversationBuffer, true);

  // 4. Executable 2-step Scope 4 turn backed by ExecutionStore durability (zero physical hardware).
  const deliveredReplies: string[] = [];
  let modelStep = 0;
  let shouldAbortMidTurn = false;
  let midTurnController: AbortController | null = null;

  const protoInput = defineNode({
    id: 'test_scope4_input', name: 'Scope4 Input', category: 'input', description: 'Fixture human input',
    inputs: [], outputs: [{ name: 'turn', type: 'object' }],
    async execute(_inputs, context) {
      return { turn: { message: context.userMessage, history: [{ role: 'user', content: 'Hi' }], robotState: { batteryV: 11.8 } } };
    },
  });
  const protoAgent = defineNode({
    id: 'test_scope4_agent', name: 'Scope4 Agent', category: 'model', description: 'Simulated 2-step capability-resolved model',
    inputs: [{ name: 'turn', type: 'object' }, { name: 'receipt', type: 'object', optional: true }],
    outputs: [{ name: 'toolCall', type: 'object', optional: true }, { name: 'reply', type: 'string', optional: true }],
    async execute(inputs, context) {
      modelStep += 1;
      if (shouldAbortMidTurn && midTurnController) {
        shouldAbortMidTurn = false;
        return await new Promise((_, reject) => {
          context.abortSignal.addEventListener('abort', () => reject(context.abortSignal.reason), { once: true });
          queueMicrotask(() => midTurnController!.abort('Owner cancelled mid-turn'));
        });
      }
      if (!inputs.receipt) {
        assert.deepEqual(baseCaps.toolNames, ['sense_environment']);
        const intent = context.graphExecution.dispatch({
          kind: 'environment_tool',
          actionId: `sense-${modelStep}`,
          payload: { tool: 'sense_environment', args: { inspect_frame: true } },
        });
        return { toolCall: { effectId: intent.effectId, actionId: intent.actionId, tool: 'sense_environment' } };
      }
      return { reply: `Grounded observation: ${inputs.receipt.payload.summary}` };
    },
  });
  const protoToolWait = defineNode({
    id: 'test_scope4_tool_wait', name: 'Scope4 Tool Wait', category: 'utility', description: 'Awaits recorded fixture tool receipt',
    inputs: [{ name: 'toolCall', type: 'object' }],
    outputs: [{ name: 'receipt', type: 'object' }, { name: 'hasMore', type: 'boolean' }],
    async execute(_inputs, context) {
      const receipt = context.graphExecution.waitForEvent('sense_receipt');
      return { receipt, hasMore: true };
    },
  });
  const protoDest = defineNode({
    id: 'test_scope4_dest', name: 'Scope4 Dest', category: 'output', description: 'Fixture response destination',
    inputs: [{ name: 'reply', type: 'string' }], outputs: [{ name: 'output', type: 'string' }],
    async execute(inputs) {
      deliveredReplies.push(inputs.reply);
      return { output: inputs.reply };
    },
  });

  await withTempNodes([protoInput, protoAgent, protoToolWait, protoDest], async () => {
    const execGraph: SvelteFlowGraph = {
      version: '1.0', format: 'svelte-flow', name: 'scope4-executable-prototype',
      scheduler: { version: 1, activation: 'demand', skippedState: 'explicit', sideEffectOrder: 'serial-topological', maxLoopIterations: 4 },
      nodes: [
        { id: 'in', type: 'inputNode', position: { x: 0, y: 0 }, data: { label: 'In', nodeType: protoInput.id, properties: {} } },
        { id: 'agent', type: 'llmNode', position: { x: 200, y: 0 }, data: { label: 'Agent', nodeType: protoAgent.id, properties: {} } },
        { id: 'wait', type: 'genericNode', position: { x: 400, y: 0 }, data: { label: 'Wait', nodeType: protoToolWait.id, properties: {} } },
        { id: 'dest', type: 'outputNode', position: { x: 600, y: 0 }, data: { label: 'Dest', nodeType: protoDest.id, properties: {} } },
      ],
      edges: [
        { id: 'e1', source: 'in', sourceHandle: 'turn', target: 'agent', targetHandle: 'turn' },
        { id: 'e2', source: 'agent', sourceHandle: 'toolCall', target: 'wait', targetHandle: 'toolCall', data: { when: { output: 'toolCall', truthy: true } } },
        { id: 'e3', source: 'wait', sourceHandle: 'receipt', target: 'agent', targetHandle: 'receipt', data: { loop: true, when: { output: 'hasMore', equals: true } } },
        { id: 'e4', source: 'agent', sourceHandle: 'reply', target: 'dest', targetHandle: 'reply', data: { when: { output: 'reply', truthy: true } } },
      ],
    };

    const dbPath = path.join(isolatedRoot, 'scope4-proto.sqlite');
    const def = executionDefinition(execGraph);
    let store = new ExecutionStore(dbPath);
    const rec1 = store.create('owner', def);
    let lease1 = store.claim(rec1.executionId, def);
    const step1 = await executeGraph(execGraph, { userMessage: 'What is on the desk?' }, undefined, undefined, { store, lease: lease1 });
    assert.equal(step1.status, 'waiting', step1.error?.stack);
    assert.equal(store.dispatches(rec1.executionId).length, 1);
    assert.equal((store.dispatches(rec1.executionId)[0].payload as any).tool, 'sense_environment');
    store.settle(lease1, 'waiting', 'sense_receipt');
    store.release(lease1);

    // Deliver recorded fixture receipt and resume step 2 -> grounded reply delivered.
    const receiptEvent = store.appendEvent(rec1.executionId, {
      eventId: 'sense-receipt-1',
      kind: 'observation_received',
      actionId: 'sense-1',
      payload: { summary: 'A blue mug 0.6m ahead on the desk.' },
    });
    lease1 = store.claim(rec1.executionId, def);
    const step2 = await executeGraph(execGraph, { userMessage: 'What is on the desk?' }, undefined, undefined, {
      store, lease: lease1, resumeEventId: receiptEvent.eventId,
    });
    assert.equal(step2.status, 'completed', step2.error?.stack);
    assert.equal(step2.nodes.get('dest')?.outputs?.output, 'Grounded observation: A blue mug 0.6m ahead on the desk.');
    assert.deepEqual(deliveredReplies, ['Grounded observation: A blue mug 0.6m ahead on the desk.']);
    assert.equal(store.events(rec1.executionId).length, 1);
    store.settle(lease1, 'completed');
    store.release(lease1);

    // 5. Mid-turn AbortController cancellation & SQLite durable store reopen/recovery.
    shouldAbortMidTurn = true;
    midTurnController = new AbortController();
    const rec2 = store.create('owner', def);
    let lease2 = store.claim(rec2.executionId, def);
    const aborted = await executeGraph(execGraph, { userMessage: 'Look around' }, undefined, midTurnController.signal, {
      store, lease: lease2,
    });
    assert.equal(aborted.status, 'failed');
    assert.equal(aborted.error?.name, 'AbortError');
    assert.equal(aborted.error?.message, 'Owner cancelled mid-turn');
    assert.equal(store.dispatches(rec2.executionId).length, 0, 'Aborted model step must not commit bogus tool dispatch');
    store.settle(lease2, 'waiting', 'interrupted');
    store.release(lease2);
    store.close();

    // Reopen SQLite store from disk and recover execution cleanly to completion.
    store = new ExecutionStore(dbPath);
    try {
      assert.equal(store.get(rec2.executionId).status, 'waiting');
      lease2 = store.claim(rec2.executionId, def);
      const resumedAfterAbort = await executeGraph(execGraph, { userMessage: 'Look around' }, undefined, undefined, {
        store, lease: lease2, resume: true,
      });
      assert.equal(resumedAfterAbort.status, 'waiting', resumedAfterAbort.error?.stack);
      assert.equal(store.dispatches(rec2.executionId).length, 1);
      const receipt2 = store.appendEvent(rec2.executionId, {
        eventId: 'sense-receipt-2',
        kind: 'observation_received',
        payload: { summary: 'Clear hallway after recovery.' },
      });
      const recovered = await executeGraph(execGraph, { userMessage: 'Look around' }, undefined, undefined, {
        store, lease: lease2, resumeEventId: receipt2.eventId,
      });
      assert.equal(recovered.status, 'completed', recovered.error?.stack);
      assert.equal(recovered.nodes.get('dest')?.outputs?.output, 'Grounded observation: Clear hallway after recovery.');
      store.settle(lease2, 'completed');
      store.release(lease2);
    } finally {
      store.close();
    }
  });
});
