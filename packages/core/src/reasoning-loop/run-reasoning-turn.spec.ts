import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import type { SvelteFlowGraph } from '../graph/cognitive-graph-schema.js';
import type { ExecutionEvent } from '../graph/graph-executor.js';
import type { RouterCallOptions, RouterResponse } from '../models/model-router.js';
import type { ReasoningToolExecutor } from './reasoning-turn-types.js';

const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-reasoning-turn-'));
process.env.METAHUMAN_ROOT = isolatedRoot;
globalThis.fetch = async () => {
  throw new Error('Network access is forbidden in run-reasoning-turn.spec.ts');
};

// Bootstrap minimal profile directories for test users inside isolatedRoot.
const OWNER = 'owner_rt';
const GUEST = 'guest';
for (const subdir of ['state', 'memory/episodic', 'persona', 'etc']) {
  fs.mkdirSync(path.join(isolatedRoot, 'profiles', OWNER, subdir), { recursive: true });
}
fs.writeFileSync(
  path.join(isolatedRoot, 'profiles', OWNER, 'etc', 'speech-output.json'),
  JSON.stringify({ outputTarget: 'local', speechDisabled: false, provider: 'kokoro' }),
);

const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();

// Ensure node registry hooks are registered before durable execution.
await import('../nodes/index.js');

const { CANONICAL_EMBODIED_TOOL_NAMES } = await import('../graph/cognitive-graph-contract.js');
const { loadBufferForUser } = await import('../buffers/conversation-buffer.js');
const { openExecutionStore } = await import('../durable-execution/storage.js');
const { ExecutionConflictError } = await import('../durable-execution/types.js');
const {
  extractGraphOutput,
  extractQueuedTTSOutput,
  findResponseEntryReference,
  runGraph,
} = await import('../graph/graph-runtime.js');
const { resolveAgentCapabilities } = await import('./resolve-agent-capabilities.js');
const { claimNextTTS } = await import('../tts/delivery-queue.js');
const { withUserContext } = await import('../storage/context.js');

after(() => {
  eventBus.disconnect();
  fs.rmSync(isolatedRoot, { recursive: true, force: true });
});

function buildCapabilityLoopGraph(options?: {
  name?: string;
  tools?: string[];
  muteConversationTts?: boolean;
  includeConversationTts?: boolean;
  includeInnerDialogue?: boolean;
  includeThoughtTts?: boolean;
  muteThoughtTts?: boolean;
  maxLoopIterations?: number;
}): SvelteFlowGraph {
  const toolNames = options?.tools ?? [];
  const includeConvTts = options?.includeConversationTts !== false;
  const includeInner = options?.includeInnerDialogue === true;
  const includeThoughtTts = options?.includeThoughtTts === true;

  const nodes: SvelteFlowGraph['nodes'] = [
    {
      id: 'user-input',
      type: 'inputNode',
      position: { x: 40, y: 80 },
      data: { label: 'User Input', nodeType: 'user_input', properties: { saveToBuffer: true } },
    },
    {
      id: 'conversation-history',
      type: 'contextNode',
      position: { x: 40, y: 220 },
      data: {
        label: 'Buffer History',
        nodeType: 'conversation_history',
        properties: { mode: 'conversation', limit: 24, blockStride: 8, includeInnerDialogue: false },
      },
    },
    {
      id: 'agent-model',
      type: 'llmNode',
      position: { x: 400, y: 200 },
      data: {
        label: 'Companion Model',
        nodeType: 'model_router',
        properties: {
          role: 'persona',
          temperature: 0.6,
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
      position: { x: 780, y: 140 },
      data: { label: 'Conversation Buffer', nodeType: 'conversation_buffer', properties: { mode: 'conversation' } },
    },
  ];

  const edges: SvelteFlowGraph['edges'] = [
    { id: 'e-in', source: 'user-input', sourceHandle: 'message', target: 'agent-model', targetHandle: 'messages', data: { kind: 'control' } },
    { id: 'e-hist', source: 'conversation-history', sourceHandle: 'history', target: 'agent-model', targetHandle: 'messages' },
    { id: 'e-reply', source: 'agent-model', sourceHandle: 'response', target: 'reply-dest', targetHandle: 'response' },
  ];

  for (const [idx, toolName] of toolNames.entries()) {
    const id = `tool-${toolName}`;
    nodes.push({
      id,
      type: 'toolNode',
      position: { x: 40, y: 360 + idx * 90 },
      data: { label: toolName, nodeType: 'tool_capability', properties: { toolName } },
    });
    edges.push({ id: `e-${id}`, source: id, sourceHandle: 'tool', target: 'agent-model', targetHandle: 'tools' });
  }

  if (includeConvTts) {
    nodes.push({
      id: 'reply-tts',
      type: 'outputNode',
      position: { x: 780, y: 280 },
      data: {
        label: 'Conversation TTS',
        nodeType: 'tts',
        muted: options?.muteConversationTts === true,
        properties: { defaultMode: 'conversation', source: 'capability-loop', muted: options?.muteConversationTts === true },
      },
    });
    edges.push({ id: 'e-tts', source: 'agent-model', sourceHandle: 'response', target: 'reply-tts', targetHandle: 'conversation' });
  }

  if (includeInner) {
    nodes.push({
      id: 'inner-out',
      type: 'outputNode',
      position: { x: 780, y: 420 },
      data: { label: 'Inner Dialogue Buffer', nodeType: 'inner_dialogue_buffer', properties: { role: 'reflection' } },
    });
    edges.push({ id: 'e-inner', source: 'agent-model', sourceHandle: 'thinking', target: 'inner-out', targetHandle: 'thinking' });
  }

  if (includeThoughtTts) {
    nodes.push({
      id: 'thought-tts',
      type: 'outputNode',
      position: { x: 780, y: 540 },
      data: {
        label: 'Thought TTS',
        nodeType: 'tts',
        muted: options?.muteThoughtTts !== false,
        properties: { defaultMode: 'inner', source: 'capability-loop-inner', muted: options?.muteThoughtTts !== false },
      },
    });
    edges.push({ id: 'e-thought-tts', source: 'agent-model', sourceHandle: 'thinking', target: 'thought-tts', targetHandle: 'innerDialogue' });
  }

  return {
    version: '1.0',
    format: 'svelte-flow',
    name: options?.name ?? 'Capability Loop Test Graph',
    cognitiveMode: 'dual',
    scheduler: {
      version: 1,
      activation: 'demand',
      skippedState: 'explicit',
      sideEffectOrder: 'serial-topological',
      maxLoopIterations: options?.maxLoopIterations ?? 4,
      executionMode: 'capability-loop',
    },
    nodes,
    edges,
  };
}

function queryCounts(username: string, executionId: string) {
  const store = openExecutionStore(username);
  try {
    const checkpoints = (store.db.prepare('SELECT COUNT(*) AS c FROM checkpoints WHERE thread_id = ?').get(executionId) as { c: number }).c;
    const writes = (store.db.prepare('SELECT COUNT(*) AS c FROM writes WHERE thread_id = ?').get(executionId) as { c: number }).c;
    const stepStates = (store.db.prepare('SELECT COUNT(*) AS c FROM execution_step_state WHERE execution_id = ?').get(executionId) as { c: number }).c;
    const transitions = (store.db.prepare('SELECT COUNT(*) AS c FROM execution_transitions WHERE execution_id = ?').get(executionId) as { c: number }).c;
    const dispatches = store.dispatches(executionId);
    const record = store.get(executionId);
    const stepState = store.readStepState(executionId);
    return { checkpoints, writes, stepStates, transitions, dispatches, record, stepState };
  } finally {
    store.close();
  }
}

test('1. 1-Pass Conversational Turn via runGraph (capability-loop): 0 checkpoints, 2 transitions, buffer + TTS + output contract', async () => {
  const graph = buildCapabilityLoopGraph({ name: '1-Pass Conversational Capability Loop', includeInnerDialogue: true });
  const observedEvents: ExecutionEvent[] = [];
  const llmRequests: RouterCallOptions[] = [];

  const mockCallLLM = async (opts: RouterCallOptions): Promise<RouterResponse> => {
    llmRequests.push(opts);
    return {
      content: '<think>Consider a concise greeting.</think>Hello from the direct capability loop!',
      thinking: 'Consider a concise greeting.',
      model: 'fixture-model',
      modelId: 'fixture',
      role: opts.role,
      provider: 'mock',
      finishReason: 'stop',
    };
  };

  const state = await withUserContext({ userId: 'u-owner', username: OWNER, role: 'owner' }, () =>
    runGraph({
      graph,
      context: {
        username: OWNER,
        userId: 'u-owner',
        userRole: 'owner',
        sessionId: 'sess-1pass',
        userMessage: 'Hey there, how are you?',
        cognitiveMode: 'dual',
        allowMemoryWrites: true,
        callLLM: mockCallLLM,
      },
      eventHandler: ev => observedEvents.push(ev),
    }),
  );

  assert.equal(state.status, 'completed', state.error?.stack);
  assert.ok(state.executionId, 'Durable executionId must be populated');
  assert.equal(llmRequests.length, 1);

  // Verify SQLite invariants: 0 LangGraph checkpoints/writes, 2 atomic commits (init + deliver).
  const db = queryCounts(OWNER, state.executionId!);
  assert.equal(db.checkpoints, 0, 'LangGraph checkpoints table must stay at 0 rows');
  assert.equal(db.writes, 0, 'LangGraph writes table must stay at 0 rows');
  assert.equal(db.stepStates, 1, 'execution_step_state stores 1 latest row per execution');
  assert.equal(db.transitions, 2, '1-pass turn must commit exactly 2 atomic transitions (init + deliver)');
  assert.equal(db.record.status, 'completed');
  assert.equal(db.record.cursorPhase, 'completed');
  assert.equal(db.record.executionKind, 'chat_turn');
  assert.equal(db.record.steerable, true);

  // Verify extractGraphOutput + findResponseEntryReference + extractQueuedTTSOutput.
  const output = extractGraphOutput(state);
  assert.equal(output?.response, 'Hello from the direct capability loop!');
  assert.equal(output?.output, 'Hello from the direct capability loop!');
  assert.equal(output?.response.includes('<think>'), false, '<think> must be stripped from outward reply');

  const entryRef = findResponseEntryReference(graph, state, output, 'response');
  assert.ok(entryRef, 'findResponseEntryReference must resolve the saved assistant entry');
  assert.equal(entryRef.mode, 'conversation');

  const convBuf = loadBufferForUser(OWNER, 'conversation');
  assert.ok(convBuf.messages.some(m => m.role === 'user' && m.content === 'Hey there, how are you?'));
  const savedAssistant = convBuf.messages.find(m => m.role === 'assistant' && m.content === 'Hello from the direct capability loop!');
  assert.ok(savedAssistant, 'Assistant reply must be persisted to conversation buffer');
  assert.equal(savedAssistant.meta?.idempotencyKey, entryRef.id);

  // Verify TTSNode dispatched local_tts atomically via outbox and queued speech.
  const ttsDispatches = db.dispatches.filter(d => d.kind === 'local_tts');
  assert.equal(ttsDispatches.length, 1);
  assert.equal(ttsDispatches[0]!.status, 'completed');
  const ttsOut = extractQueuedTTSOutput(state);
  assert.equal(ttsOut?.text, 'Hello from the direct capability loop!');
  assert.equal(ttsOut?.mode, 'conversation');
  const claimedTts = claimNextTTS(OWNER, 'test-consumer');
  assert.equal(claimedTts.item?.text, 'Hello from the direct capability loop!');

  // Verify Flow Editor observability events highlighted capability nodes.
  const startedNodeIds = new Set(observedEvents.filter(e => e.type === 'node_start').map(e => e.nodeId));
  assert.ok(startedNodeIds.has('user-input'));
  assert.ok(startedNodeIds.has('conversation-history'));
  assert.ok(startedNodeIds.has('agent-model'));
  assert.ok(startedNodeIds.has('reply-dest'));
  assert.ok(startedNodeIds.has('reply-tts'));
  assert.ok(observedEvents.some(e => e.type === 'graph_complete'));

  // Re-reading completed execution via runGraph must reconstruct state without ExecutionCheckpointer.
  const replayed = await withUserContext({ userId: 'u-owner', username: OWNER, role: 'owner' }, () =>
    runGraph({
      graph,
      executionId: state.executionId,
      context: { username: OWNER, userId: 'u-owner', userRole: 'owner', callLLM: mockCallLLM },
    }),
  );
  assert.equal(replayed.status, 'completed');
  assert.equal(llmRequests.length, 1, 'Completed execution replay must not re-invoke LLM');
  assert.equal(extractGraphOutput(replayed)?.response, 'Hello from the direct capability loop!');
});

test('2. Multi-Step Async Tool Wait & Resume: parks in waiting_event, wakes directly at await_receipts without re-running step 1 LLM', async () => {
  const graph = buildCapabilityLoopGraph({
    name: '2-Step Async Tool Capability Loop',
    tools: ['sense_environment'],
    muteConversationTts: true,
  });
  const llmRequests: RouterCallOptions[] = [];

  const mockCallLLM = async (opts: RouterCallOptions): Promise<RouterResponse> => {
    llmRequests.push(opts);
    if (llmRequests.length === 1) {
      return {
        content: '',
        model: 'fixture-model',
        modelId: 'fixture',
        role: opts.role,
        provider: 'mock',
        finishReason: 'tool_calls',
        toolCalls: [{
          id: 'call_sense_1',
          type: 'function',
          function: { name: 'sense_environment', arguments: JSON.stringify({ inspect_frame: true }) },
        }],
      };
    }
    const toolMsg = opts.messages.find(m => m.role === 'tool' && m.tool_call_id === 'call_sense_1');
    const parsed = toolMsg && typeof toolMsg.content === 'string' ? JSON.parse(toolMsg.content) : {};
    return {
      content: `I see ${parsed.summary ?? 'nothing'} right ahead.`,
      model: 'fixture-model',
      modelId: 'fixture',
      role: opts.role,
      provider: 'mock',
      finishReason: 'stop',
    };
  };

  const dispatchedEffectIds: string[] = [];
  const asyncToolExecutor: ReasoningToolExecutor = async ({ name, args, execution }) => {
    assert.equal(name, 'sense_environment');
    assert.equal(args.inspect_frame, true);
    const actionId = 'act-sense-001';
    const intent = execution!.dispatch({
      kind: 'coordinator_work',
      actionId,
      payload: { type: 'generic', handler: 'environment.visual-read', input: { args } },
    });
    dispatchedEffectIds.push(intent.effectId);
    return { awaitReceipt: { actionId, effectId: intent.effectId, reason: 'sense_environment_receipt' } };
  };

  // Run Step 1 using a caller-owned store + lease so relay stays in-process without needing a live Coordinator daemon.
  const store = openExecutionStore(OWNER);
  try {
    const { executionDefinition } = await import('../durable-execution/graph-contract.js');
    const def = executionDefinition(graph);
    const rec = store.enter(OWNER, def, `async-tool-test-${Date.now()}`, {
      graph,
      context: { username: OWNER, userId: 'u-owner', userRole: 'owner', sessionId: 'sess-async', userMessage: 'What is in front of you?' },
    });

    const lease1 = store.claim(rec.executionId, def);
    const step1 = await withUserContext({ userId: 'u-owner', username: OWNER, role: 'owner' }, () =>
      runGraph({
        graph,
        context: {
          username: OWNER,
          userId: 'u-owner',
          userRole: 'owner',
          sessionId: 'sess-async',
          userMessage: 'What is in front of you?',
          callLLM: mockCallLLM,
          toolExecutor: asyncToolExecutor,
        },
        execution: { store, lease: lease1 },
      }),
    );

    assert.equal(step1.status, 'waiting', step1.error?.stack);
    assert.equal(llmRequests.length, 1);
    assert.equal(dispatchedEffectIds.length, 1);
    store.settle(lease1, 'waiting', 'sense_environment_receipt');
    store.release(lease1);

    const midDb = queryCounts(OWNER, rec.executionId);
    assert.equal(midDb.checkpoints, 0, 'Waiting execution must have 0 LangGraph checkpoints');
    assert.equal(midDb.writes, 0, 'Waiting execution must have 0 LangGraph writes');
    assert.equal(midDb.record.status, 'waiting');
    assert.equal(midDb.record.cursorPhase, 'waiting_event');
    assert.equal(midDb.transitions, 2, 'Init + Step 1 tool dispatch = 2 transitions before resume');
    assert.ok(midDb.dispatches.some(d => d.effectId === dispatchedEffectIds[0] && d.actionId === 'act-sense-001'));

    // Simulated Coordinator acknowledges, accepts, and delivers correlated observation receipt via store.recordResult.
    store.acknowledgeAdmission(dispatchedEffectIds[0]!, 'work-sense-1');
    store.acceptAction(dispatchedEffectIds[0]!);
    const receiptEvent = store.recordResult(rec.executionId, 'act-sense-001', {
      eventId: 'evt-sense-001',
      kind: 'observation_received',
      actionId: 'act-sense-001',
      payload: { summary: 'a ceramic coffee mug 0.6m ahead' },
    });

    // Wake directly via runGraph({ graph, context, executionId, resumeEventId }) (same entry point as executeGraphResume!).
    const step2 = await withUserContext({ userId: 'u-owner', username: OWNER, role: 'owner' }, () =>
      runGraph({
        graph,
        executionId: rec.executionId,
        resumeEventId: receiptEvent.eventId,
        context: {
          username: OWNER,
          userId: 'u-owner',
          userRole: 'owner',
          sessionId: 'sess-async',
          callLLM: mockCallLLM,
          toolExecutor: asyncToolExecutor,
        },
      }),
    );

    assert.equal(step2.status, 'completed', step2.error?.stack);
    assert.equal(llmRequests.length, 2, 'Step 1 LLM call must NOT be re-run on resume; total LLM calls must be 2');
    assert.equal(extractGraphOutput(step2)?.response, 'I see a ceramic coffee mug 0.6m ahead right ahead.');

    const finalDb = queryCounts(OWNER, rec.executionId);
    assert.equal(finalDb.checkpoints, 0, 'Completed multi-step execution must have 0 LangGraph checkpoints');
    assert.equal(finalDb.writes, 0, 'Completed multi-step execution must have 0 LangGraph writes');
    assert.equal(finalDb.record.status, 'completed');
    assert.equal(finalDb.record.cursorPhase, 'completed');
    assert.equal(finalDb.transitions, 4, 'Multi-step awaited tool turn must have 4 transitions (init, dispatch, receipts, deliver)');
  } finally {
    store.close();
  }
});

test('3. Scope 4 Capability Reconfiguration: detached tool, muted TTS, inner compose privacy, and guest zero-persistence', async () => {
  // 3a. All 6 canonical tools connected -> matchesToolLoopContract === true; detaching 1 removes it from ModelRouter & flips contract false.
  const fullToolsGraph = buildCapabilityLoopGraph({
    name: 'Full Canonical Tools Graph',
    tools: [...CANONICAL_EMBODIED_TOOL_NAMES],
    muteConversationTts: true,
  });
  assert.equal(resolveAgentCapabilities(fullToolsGraph).matchesToolLoopContract, true);

  const fullSentTools: string[][] = [];
  await withUserContext({ userId: 'u-owner', username: OWNER, role: 'owner' }, () =>
    runGraph({
      graph: fullToolsGraph,
      context: {
        username: OWNER,
        userId: 'u-owner',
        userRole: 'owner',
        sessionId: 'sess-tools-full',
        userMessage: 'Say hi.',
        callLLM: async (opts: RouterCallOptions): Promise<RouterResponse> => {
          fullSentTools.push((opts.options?.tools ?? []).map(t => t.function.name));
          return { content: 'Hi with all 6 tools!', model: 'm', modelId: 'm', role: opts.role, provider: 'mock' };
        },
      },
    }),
  );
  assert.deepEqual(fullSentTools[0], [...CANONICAL_EMBODIED_TOOL_NAMES]);

  // Detach move_body edge -> disappears from ModelRouter request & flips matchesToolLoopContract to false.
  const detachedGraph = structuredClone(fullToolsGraph);
  detachedGraph.edges = detachedGraph.edges.filter(e => e.source !== 'tool-move_body');
  const detachedCaps = resolveAgentCapabilities(detachedGraph);
  assert.equal(detachedCaps.matchesToolLoopContract, false);
  assert.equal(detachedCaps.toolNames.includes('move_body'), false);

  const detachedSentTools: string[][] = [];
  const mutedState = await withUserContext({ userId: 'u-owner', username: OWNER, role: 'owner' }, () =>
    runGraph({
      graph: detachedGraph,
      context: {
        username: OWNER,
        userId: 'u-owner',
        userRole: 'owner',
        sessionId: 'sess-tools-detached',
        userMessage: 'Hello muted TTS.',
        callLLM: async (opts: RouterCallOptions): Promise<RouterResponse> => {
          detachedSentTools.push((opts.options?.tools ?? []).map(t => t.function.name));
          return { content: 'Muted speech text only!', model: 'm', modelId: 'm', role: opts.role, provider: 'mock' };
        },
      },
    }),
  );
  assert.equal(detachedSentTools[0]!.includes('move_body'), false, 'Detached tool must not be passed to ModelRouter');
  assert.equal(mutedState.status, 'completed');
  // 3b. Muting Conversation TTS suppresses local_tts dispatch while keeping text buffer output.
  const mutedDb = queryCounts(OWNER, mutedState.executionId!);
  assert.equal(mutedDb.dispatches.filter(d => d.kind === 'local_tts').length, 0, 'Muted TTS must emit 0 local_tts dispatches');
  assert.equal(mutedState.nodes.get('reply-tts')?.status, 'skipped');
  assert.ok(loadBufferForUser(OWNER, 'conversation').messages.some(m => m.content === 'Muted speech text only!'));

  // 3c. composeTarget: 'inner' routes strictly to inner dialogue, never conversation_buffer, never outward TTS.
  const innerGraph = buildCapabilityLoopGraph({
    name: 'Inner Compose Privacy Graph',
    includeConversationTts: true,
    muteConversationTts: false,
    includeInnerDialogue: true,
    includeThoughtTts: true,
    muteThoughtTts: true,
  });
  const convCountBefore = loadBufferForUser(OWNER, 'conversation').messages.length;
  const innerState = await withUserContext({ userId: 'u-owner', username: OWNER, role: 'owner' }, () =>
    runGraph({
      graph: innerGraph,
      context: {
        username: OWNER,
        userId: 'u-owner',
        userRole: 'owner',
        sessionId: 'sess-inner',
        composeTarget: 'inner',
        mode: 'inner',
        userMessage: 'Private reflection prompt',
        callLLM: async (opts: RouterCallOptions): Promise<RouterResponse> => ({
          content: 'Strictly private inner thought.',
          model: 'm',
          modelId: 'm',
          role: opts.role,
          provider: 'mock',
        }),
      },
    }),
  );
  assert.equal(innerState.status, 'completed');
  assert.equal(loadBufferForUser(OWNER, 'conversation').messages.length, convCountBefore, 'Inner compose must not write to conversation buffer');
  const innerDb = queryCounts(OWNER, innerState.executionId!);
  assert.equal(innerDb.dispatches.filter(d => d.kind === 'local_tts').length, 0, 'Inner compose must never speak aloud via outward TTS');
  assert.ok(loadBufferForUser(OWNER, 'inner').messages.some(m => m.content === 'Strictly private inner thought.'));
  const innerEntryRef = findResponseEntryReference(innerGraph, innerState, extractGraphOutput(innerState), 'response');
  assert.equal(innerEntryRef?.mode, 'inner');

  // 3d. Guest (durable: false, userRole: 'guest') writes ZERO rows to executions.sqlite and ZERO files to profiles/guest/state/.
  const guestStateDir = path.join(isolatedRoot, 'profiles', GUEST, 'state');
  assert.equal(fs.existsSync(guestStateDir), false);
  const guestState = await withUserContext({ userId: 'u-guest', username: GUEST, role: 'guest' }, () =>
    runGraph({
      graph: buildCapabilityLoopGraph({ name: 'Guest Emulation Graph' }),
      durable: false,
      context: {
        username: GUEST,
        userId: 'u-guest',
        userRole: 'guest',
        cognitiveMode: 'emulation',
        allowMemoryWrites: false,
        sessionId: 'sess-guest',
        userMessage: 'Hello as guest!',
        callLLM: async (opts: RouterCallOptions): Promise<RouterResponse> => ({
          content: 'Stateless guest reply.',
          model: 'm',
          modelId: 'm',
          role: opts.role,
          provider: 'mock',
        }),
      },
    }),
  );
  assert.equal(guestState.status, 'completed');
  assert.equal(guestState.executionId, undefined, 'Non-durable guest run must have no durable executionId');
  assert.equal(extractGraphOutput(guestState)?.response, 'Stateless guest reply.');
  assert.equal(fs.existsSync(guestStateDir), false, 'Guest turn must write zero files under profiles/guest/state/');
});

test('4. Mid-Turn Cancellation & Lease Fencing: AbortController parks cleanly and expired lease is fenced', async () => {
  const graph = buildCapabilityLoopGraph({
    name: 'Cancellation & Fencing Graph',
    tools: ['sense_environment'],
    muteConversationTts: true,
  });

  // 4a. Mid-LLM AbortController cancellation via durable runGraph parks cleanly in waiting ('interrupted').
  const controller = new AbortController();
  const reqId = `abort-test-${Date.now()}`;
  await assert.rejects(
    () =>
      withUserContext({ userId: 'u-owner', username: OWNER, role: 'owner' }, () =>
        runGraph({
          graph,
          signal: controller.signal,
          context: {
            requestId: reqId,
            username: OWNER,
            userId: 'u-owner',
            userRole: 'owner',
            sessionId: 'sess-abort',
            userMessage: 'Cancel me mid-flight',
            callLLM: async (opts: RouterCallOptions): Promise<RouterResponse> =>
              await new Promise((_, reject) => {
                opts.signal?.addEventListener('abort', () => reject(opts.signal?.reason ?? new DOMException('Aborted', 'AbortError')), { once: true });
                queueMicrotask(() => controller.abort(new DOMException('Owner cancelled mid-turn', 'AbortError')));
              }),
          },
        }),
      ),
    /Owner cancelled mid-turn/,
  );

  const store = openExecutionStore(OWNER);
  try {
    const abortedExecId = store.admittedExecutionId(OWNER, reqId);
    assert.ok(abortedExecId, 'Aborted durable execution must remain recorded');
    const abortedRec = store.get(abortedExecId);
    assert.equal(abortedRec.status, 'waiting');
    assert.equal(abortedRec.waitingReason, 'interrupted');
    assert.equal(abortedRec.owner, null, 'Interrupted execution must release its lease');
    assert.ok(
      store.dispatches(abortedExecId).some(d => d.kind === 'graph_resume'),
      'Interrupted execution must enqueue a recovery dispatch',
    );

    // 4b. Lease fencing: once lease1 is superseded by lease2, stale lease1 fails with ExecutionConflictError.
    const { executionDefinition } = await import('../durable-execution/graph-contract.js');
    const def = executionDefinition(graph);
    const fencedRec = store.create(OWNER, def);
    const staleLease = store.claim(fencedRec.executionId, def);
    // Expire staleLease and let another worker claim lease2.
    store.db.prepare('UPDATE executions SET lease_until = ? WHERE execution_id = ?').run(Date.now() - 5_000, fencedRec.executionId);
    const freshLease = store.claim(fencedRec.executionId, def);

    const fencedResult = await withUserContext({ userId: 'u-owner', username: OWNER, role: 'owner' }, () =>
      runGraph({
        graph,
        execution: { store, lease: staleLease },
        context: {
          username: OWNER,
          userId: 'u-owner',
          userRole: 'owner',
          sessionId: 'sess-fence',
          userMessage: 'Stale writer attempt',
          callLLM: async (opts: RouterCallOptions): Promise<RouterResponse> => ({
            content: 'Should not commit',
            model: 'm',
            modelId: 'm',
            role: opts.role,
            provider: 'mock',
          }),
        },
      }),
    );
    assert.equal(fencedResult.status, 'failed');
    assert.ok(fencedResult.error instanceof ExecutionConflictError, 'Stale lease must be fenced with ExecutionConflictError');
    assert.equal(store.readStepState(fencedRec.executionId), null, 'Fenced writer must not corrupt execution_step_state');
    store.release(freshLease);
  } finally {
    store.close();
  }
});

test('5. Embodied Capability-Loop Graph: real executeToolLoopContextInit + embodiedToolDispatch/Wait + mid-loop TTS + summarizeEnvironmentGraphEffect', async () => {
  const { summarizeEnvironmentGraphEffect } = await import('../queue/execution-engine-handlers.js');

  const embodiedGraph: SvelteFlowGraph = {
    version: '1.0',
    format: 'svelte-flow',
    name: 'Embodied Capability Loop Test',
    cognitiveMode: 'environment',
    scheduler: {
      version: 1,
      activation: 'demand',
      skippedState: 'explicit',
      sideEffectOrder: 'serial-topological',
      maxLoopIterations: 4,
      executionMode: 'capability-loop',
    },
    nodes: [
      {
        id: 'turn-input',
        type: 'inputNode',
        position: { x: 40, y: 60 },
        data: { label: 'Turn Input', nodeType: 'environment_event_request', properties: { saveToBuffer: true, saveToLongTermMemory: false } },
      },
      {
        id: 'robot-state',
        type: 'environmentNode',
        position: { x: 40, y: 180 },
        data: { label: 'Robot State', nodeType: 'environment_bridge_input', properties: {} },
      },
      {
        id: 'conversation-history',
        type: 'contextNode',
        position: { x: 40, y: 300 },
        data: { label: 'History', nodeType: 'conversation_history', properties: { mode: 'conversation', limit: 16, blockStride: 8, includeInnerDialogue: false } },
      },
      {
        id: 'loop-context-init',
        type: 'contextNode',
        position: { x: 240, y: 180 },
        data: { label: 'Loop Context Init', nodeType: 'environment_context_builder', properties: { purpose: 'tool_loop' } },
      },
      ...CANONICAL_EMBODIED_TOOL_NAMES.map((toolName, i) => ({
        id: `tool-${toolName}`,
        type: 'toolNode',
        position: { x: 240, y: 340 + i * 70 },
        data: { label: toolName, nodeType: 'tool_capability', properties: { toolName } },
      })),
      {
        id: 'reasoning-model',
        type: 'llmNode',
        position: { x: 520, y: 180 },
        data: {
          label: 'Embodied Model',
          nodeType: 'model_router',
          properties: { role: 'persona', temperature: 0.7, maxTokens: 512, repeatPenalty: 1.05, cachePrompt: true, enableThinking: false },
        },
      },
      {
        id: 'reply-buf',
        type: 'outputNode',
        position: { x: 840, y: 120 },
        data: { label: 'Conversation Buffer', nodeType: 'conversation_buffer', properties: { mode: 'conversation' } },
      },
      {
        id: 'tts-out',
        type: 'outputNode',
        position: { x: 840, y: 240 },
        data: { label: 'Conversation TTS', nodeType: 'tts', properties: { defaultMode: 'conversation', source: 'environment-mode', muted: false } },
      },
      {
        id: 'robot-status-out',
        type: 'outputNode',
        position: { x: 840, y: 360 },
        data: { label: 'Robot Status Out', nodeType: 'robot_status_out', properties: {} },
      },
    ],
    edges: [
      { id: 'e-req', source: 'turn-input', sourceHandle: 'message', target: 'loop-context-init', targetHandle: 'instruction' },
      { id: 'e-obs', source: 'robot-state', sourceHandle: 'observation', target: 'loop-context-init', targetHandle: 'observation' },
      { id: 'e-hist', source: 'conversation-history', sourceHandle: 'history', target: 'loop-context-init', targetHandle: 'conversationHistory' },
      { id: 'e-msg', source: 'loop-context-init', sourceHandle: 'messages', target: 'reasoning-model', targetHandle: 'messages' },
      ...CANONICAL_EMBODIED_TOOL_NAMES.map(toolName => ({
        id: `e-tool-${toolName}`,
        source: `tool-${toolName}`,
        sourceHandle: 'tool',
        target: 'reasoning-model',
        targetHandle: 'tools',
      })),
      { id: 'e-buf', source: 'reasoning-model', sourceHandle: 'response', target: 'reply-buf', targetHandle: 'response' },
      { id: 'e-tts', source: 'reasoning-model', sourceHandle: 'response', target: 'tts-out', targetHandle: 'conversation' },
      { id: 'e-status', source: 'reasoning-model', sourceHandle: 'response', target: 'robot-status-out', targetHandle: 'response' },
    ],
  };

  let llmCalls = 0;
  const seenThinkingOpts: Array<{ enableThinking?: boolean; reasoningEffort?: string }> = [];
  const mockEmbodiedLLM = async (opts: RouterCallOptions): Promise<RouterResponse> => {
    llmCalls += 1;
    seenThinkingOpts.push({
      enableThinking: opts.options?.enableThinking,
      reasoningEffort: opts.options?.reasoningEffort,
    });
    assert.deepEqual(
      (opts.options?.tools ?? []).map(t => t.function.name),
      [...CANONICAL_EMBODIED_TOOL_NAMES],
    );
    return {
      content: '',
      model: 'fixture-vlm',
      modelId: 'fixture-vlm',
      role: opts.role,
      provider: 'mock',
      finishReason: 'tool_calls',
      toolCalls: [
        {
          id: 'call_speak_1',
          type: 'function',
          function: { name: 'speak_aloud', arguments: JSON.stringify({ text: 'Standing by and ready to help!', mode: 'conversation' }) },
        },
        {
          id: 'call_done_1',
          type: 'function',
          function: { name: 'complete_or_park_objective', arguments: JSON.stringify({ status: 'completed', summary: 'Greeted owner clearly.' }) },
        },
      ],
    };
  };

  const state = await withUserContext({ userId: 'u-owner', username: OWNER, role: 'owner' }, () =>
    runGraph({
      graph: embodiedGraph,
      context: {
        username: OWNER,
        userId: 'u-owner',
        userRole: 'owner',
        sessionId: 'sess-embodied-1',
        cognitiveMode: 'environment',
        userMessage: 'Status check!',
        callLLM: mockEmbodiedLLM,
      },
    }),
  );

  assert.equal(state.status, 'completed', state.error?.stack);
  assert.equal(llmCalls, 1);
  assert.equal(extractGraphOutput(state)?.response, 'Standing by and ready to help!');

  const db = queryCounts(OWNER, state.executionId!);
  assert.equal(db.checkpoints, 0);
  assert.equal(db.writes, 0);
  assert.equal(db.record.executionKind, 'reasoning_turn');
  assert.equal(db.record.cursorPhase, 'completed');
  // Spoken once mid-loop via speak_aloud -> final deliver must NOT double-speak!
  assert.equal(db.dispatches.filter(d => d.kind === 'local_tts').length, 1, 'Mid-loop speak_aloud must emit exactly 1 local_tts dispatch with no double-speak');
  assert.ok(db.dispatches.some(d => d.kind === 'robot_status' && d.status === 'completed'));

  const effect = summarizeEnvironmentGraphEffect(state);
  assert.equal(effect.robotStatusPersisted, true);
  assert.equal((effect.objectiveEvaluation as Record<string, unknown> | undefined)?.objectiveComplete, true);
  assert.deepEqual(seenThinkingOpts, [{ enableThinking: false, reasoningEffort: undefined }]);

  // Autonomy turn on capability-loop carries enableThinking=true and reasoningEffort='low'
  const autonomyState = await withUserContext({ userId: 'u-owner', username: OWNER, role: 'owner' }, () =>
    runGraph({
      graph: embodiedGraph,
      context: {
        username: OWNER,
        userId: 'u-owner',
        userRole: 'owner',
        sessionId: 'sess-embodied-auto-1',
        cognitiveMode: 'environment',
        origin: 'autonomy',
        userMessage: '',
        robotOperatorContext: {
          plannerDecision: {
            observed: 'Quiet room.',
            instruction: 'Check room quietly.',
            reason: 'Autonomous check.',
            decidedAt: '2026-12-20T14:00:00Z',
          },
          robotObserver: { cycleId: 'cap-auto-1', step: 1, triggerSource: 'autonomy', requestedBy: 'robot-autonomy-controller', graph: 'environment' },
        },
        callLLM: mockEmbodiedLLM,
      },
    }),
  );
  assert.equal(autonomyState.status, 'completed', autonomyState.error?.stack);
  assert.deepEqual(seenThinkingOpts.at(-1), { enableThinking: true, reasoningEffort: 'low' });
});

