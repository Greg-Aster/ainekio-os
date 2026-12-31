import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { mock } from 'node:test';
import type { GraphExecutionState } from '../../graph/graph-executor.js';
import type { UnifiedRequest } from '../types.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-graph-outcome-'));
assert.equal(fs.realpathSync(root), root);
process.env.METAHUMAN_ROOT = root;
globalThis.fetch = async () => { throw new Error('Graph outcome tests prohibit network access'); };
const { ROOT, registerProfileStorageConfigGetter, systemPaths } = await import('../../storage/path-builder.js');
assert.equal(ROOT, root);
assert.ok(systemPaths.logs.startsWith(root + path.sep));
const { eventBus } = await import('../../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { setAuditEnabled } = await import('../../system/audit.js');
setAuditEnabled(false);
const runtime = await import('../../graph/graph-runtime.js');
const { withUserContext } = await import('../../storage/context.js');
const { getBufferPathForUser } = await import('../../buffers/conversation-buffer.js');
const username = 'outcome-fixture';
fs.mkdirSync(path.join(root, 'profiles', username), { recursive: true });
registerProfileStorageConfigGetter(candidate => candidate === username
  ? { path: path.join(root, 'profiles', username), type: 'internal' }
  : undefined);
fs.mkdirSync(path.join(root, 'etc', 'cognitive-graphs'), { recursive: true });
for (const file of ['chat-settings.json', 'agents.json']) {
  fs.copyFileSync(path.join(repo, 'etc', file), path.join(root, 'etc', file));
}
fs.copyFileSync(path.join(repo, 'etc', 'cognitive-graphs', 'dual-mode.json'),
  path.join(root, 'etc', 'cognitive-graphs', 'dual-mode.json'));

// Exercise the actual canonical output owner first: generation and staging
// succeed, then the relay encounters a real filesystem failure at the buffer.
const graph = {
  version: '1.0', format: 'svelte-flow' as const, name: 'Output delivery failure fixture',
  scheduler: { version: 1 as const, activation: 'demand' as const, skippedState: 'explicit' as const,
    sideEffectOrder: 'serial-topological' as const, maxLoopIterations: 5 },
  nodes: [
    { id: 'input', type: 'inputNode', position: { x: 0, y: 0 }, data: { nodeType: 'user_input', label: 'Input', properties: {} } },
    { id: 'response', type: 'outputNode', position: { x: 1, y: 0 }, data: { nodeType: 'stream_writer', label: 'Response', properties: {} } },
    { id: 'buffer', type: 'outputNode', position: { x: 2, y: 0 }, data: { nodeType: 'robot_buffer', label: 'Buffer', properties: {} } },
  ],
  edges: [
    { id: 'response-data', source: 'input', target: 'response', sourceHandle: 'message', targetHandle: 'response' },
    { id: 'persist-after-response', source: 'response', target: 'buffer', sourceHandle: 'completed',
      targetHandle: 'bridgeRecord', data: { kind: 'control' as const } },
  ],
};
const record = { direction: 'inbound' as const, status: 'completed', message: 'Original result',
  targetSessionId: 'fixture-body', actionId: 'fixture-action',
  feedback: { id: 'fixture-result', timestamp: '2026-09-07T00:00:00Z', type: 'completed',
    message: 'Original result', actionId: 'fixture-action' } };
const bufferPath = getBufferPathForUser(username, 'robot');
assert.ok(bufferPath.startsWith(root + path.sep));
fs.mkdirSync(bufferPath, { recursive: true });
const failed = await withUserContext({ userId: username, username, role: 'owner' }, () => runtime.runGraph({
  graph, context: { username, userId: username, userMessage: 'A generated response before persistence failed.',
    bridgeRecord: record },
}));
assert.equal(failed.status, 'failed');
assert.ok(failed.error);
assert.match(failed.error.message, /EISDIR/);
assert.deepEqual(runtime.listFailedNodes(failed), []);
assert.equal(failed.nodes.get('buffer')?.outputs?.persisted, true);
assert.equal(runtime.extractGraphOutput(failed)?.response, 'A generated response before persistence failed.');
fs.writeFileSync(path.join(root, 'failed-state.json'), JSON.stringify({ ...failed,
  error: failed.error.message, nodes: [...failed.nodes] }, null, 2));

// Replay that real GraphExecutionState at each public consumer boundary. No
// provider, body, Coordinator, or second output relay runs in these probes.
let returnedState: GraphExecutionState = failed;
let streamChunk = '';
let emitGraphError = false;
let runGraphOverride: ((params: { eventHandler?: (event: unknown) => void; signal?: AbortSignal; context?: Record<string, any>; durable?: boolean }) => Promise<GraphExecutionState>) | null = null;
const runtimeMock = mock.module('../../graph/graph-runtime.js', { namedExports: {
  ...runtime,
  runGraph: async (params: { eventHandler?: (event: unknown) => void; signal?: AbortSignal; context?: Record<string, any>; durable?: boolean }) => {
    if (runGraphOverride) return runGraphOverride(params);
    if (streamChunk) params.eventHandler?.({ type: 'progress', data: { step: 'streaming', message: streamChunk } });
    if (emitGraphError) params.eventHandler?.({ type: 'graph_error', data: { error: returnedState.error?.message } });
    return returnedState;
  },
} });
const core = await import('../../index.js');
const coreMock = mock.module('../../index.js', { namedExports: {
  ...core,
  loadGraphForMode: async () => ({ graph, source: 'isolated-fixture' }),
  loadPersonaWithFacet: () => ({ identity: { name: 'Fixture', role: 'test', purpose: 'test' }, personality: {}, values: {} }),
  getActiveFacet: () => 'default',
} });
const users = await import('../../auth/users.js');
const usersMock = mock.module('../../auth/users.js', { namedExports: {
  ...users,
  getUserByUsername: (name: string) => {
    if (name === username) return { id: username, username, role: 'owner' as const };
    if (name === 'guest') return { id: 'guest-id', username: 'guest', role: 'guest' as const };
    return users.getUserByUsername(name);
  },
} });
const streaming = await import('../../graph/graph-streaming.js');
const streamingMock = mock.module('../../graph/graph-streaming.js', { namedExports: {
  ...streaming,
  loadGraphForMode: async () => ({ graph, source: 'isolated-fixture' }),
} });
const { handleExecuteGraphStream } = await import('./execute-graph-stream.js');
const { executeChatTurn, extractResponsePipelineResult } = await import('./persona-chat.js');
const { executeRobotAutonomyTriggerWork } = await import('../../active-operator/robot-autonomy-trigger-handler.js');
const requestUser = { isAuthenticated: true, userId: username, username, role: 'owner' as const };

function parseSseFrames(chunks: string[]): Array<{ type: string; data: Record<string, any> }> {
  const events: Array<{ type: string; data: Record<string, any> }> = [];
  for (const chunk of chunks) {
    for (const line of chunk.split('\n')) {
      if (line.startsWith('data: ')) events.push(JSON.parse(line.slice(6)));
    }
  }
  return events;
}

function makeChatTask(overrides: {
  id?: string;
  username?: string;
  createdAt?: string;
  personaChat?: Record<string, any>;
  responsePipeline?: Record<string, any>;
  metadata?: Record<string, any>;
} = {}): import('../../queue/types.js').QueuedTask {
  const isCard = overrides.responsePipeline !== undefined;
  return {
    id: overrides.id ?? `task-${Math.random().toString(36).slice(2, 10)}`,
    type: 'user_message',
    handler: isCard ? 'chat.response-pipeline' : 'chat.persona',
    state: 'leased',
    priority: 'critical',
    source: 'user',
    username: overrides.username ?? username,
    resource: 'local-llm',
    createdAt: overrides.createdAt ?? '2026-12-01T10:00:00.000Z',
    attempt: 1,
    maxAttempts: 1,
    input: isCard
      ? { kind: 'response-pipeline', responsePipeline: overrides.responsePipeline }
      : {
          kind: 'persona-chat',
          personaChat: {
            message: 'Hello',
            mode: 'conversation',
            sessionId: `fixture-${Math.random()}`,
            ...overrides.personaChat,
          },
        },
    metadata: overrides.metadata,
  };
}

async function runChatTurnForTest(
  kind: 'persona-chat' | 'response-pipeline',
  task: import('../../queue/types.js').QueuedTask,
  signal?: AbortSignal,
): Promise<{ result?: Record<string, any>; error?: any; events: Array<{ type: string; data: Record<string, any> }> }> {
  const chunks: string[] = [];
  try {
    const result = await executeChatTurn(kind, task, {
      signal: signal ?? new AbortController().signal,
      emit: chunk => chunks.push(chunk),
      enqueue: () => { throw new Error('unused'); },
    });
    return { result, events: parseSseFrames(chunks) };
  } catch (error) {
    return { error, events: parseSseFrames(chunks) };
  }
}

test('editor stream reports failure without a subsequent graph-complete event and sanitizes raw OS paths', async () => {
  returnedState = failed;
  const events: string[] = [];
  emitGraphError = true;
  try {
    for await (const chunk of (await handleExecuteGraphStream({ body: { graph, sessionId: 'fixture-stream' }, user: requestUser } as UnifiedRequest)).stream!) events.push(chunk);
  } finally { emitGraphError = false; }
  assert.ok(events.some(event => event.includes('event: graph_error') && event.includes('Graph execution failed')));
  assert.ok(events.every(event => !event.includes(root)), 'stream error must not leak host filesystem paths');
  assert.equal(events.filter(event => event.includes('event: graph_error')).length, 1);
  assert.ok(events.every(event => !event.includes('event: graph_complete')));
});

test('persona chat does not turn earlier generated text into successful completion after global failure', async () => {
  returnedState = failed;
  const { error, events } = await runChatTurnForTest('persona-chat', makeChatTask());
  assert.equal(error?.status, 500);
  assert.equal(error?.message, 'Graph execution failed');
  assert.ok(!String(error?.message).includes(root), '500 error must not leak host filesystem paths');
  assert.ok(events.some(event => event.type === 'error' && event.data.message === 'Graph execution failed'));
  assert.ok(events.every(event => event.type !== 'answer'));
});

test('response pipeline preserves the global error when no node failed', () => {
  assert.throws(() => extractResponsePipelineResult(failed, graph), error => error instanceof Error
    && error.message === failed.error!.message);
});

test('Response Pipeline streaming handler reports global failure cleanly without answer event or path leak', async () => {
  returnedState = failed;
  const { error, events } = await runChatTurnForTest('response-pipeline', makeChatTask({
    responsePipeline: {
      message: 'An answer',
      cardType: 'curiosity_response',
      cardData: { questionId: 'fixture-question' },
      sessionId: 'fixture-response',
    },
  }));
  assert.equal(error?.status, 500);
  const errorEvent = events.find(event => event.type === 'error');
  assert.ok(errorEvent, `Expected error event, got: ${JSON.stringify(events)}`);
  assert.equal(errorEvent.data.message, 'Response pipeline failed');
  assert.ok(!JSON.stringify(errorEvent).includes(root), 'SSE error must not leak host filesystem paths');
  assert.ok(events.every(event => event.type !== 'answer'));
});

test('Robot Autonomy Controller handler reports global delivery failure rather than losing the cause', async () => {
  returnedState = failed;
  await assert.rejects(() => executeRobotAutonomyTriggerWork({
    id: 'fixture-controller', username, handler: 'workflow.robot-autonomy-controller', source: 'user',
    input: { agentId: 'robot-autonomy-controller' },
  } as never, { signal: new AbortController().signal } as never),
  error => error instanceof Error && error.message.includes(failed.error!.message));
});

test('Controller reports embodied autonomous child execution outcome', async () => {
  const childResult = { done: true, finalReply: '' }
  returnedState = { ...failed, status: 'completed', error: undefined, nodes: new Map([
    ['invoke', { nodeId: 'invoke', status: 'completed', definition: { type: 'workflow_call' }, outputs: { childResult, completed: true } }],
  ]) };
  const result = await executeRobotAutonomyTriggerWork({ id: 'fixture-controller-result', username,
    handler: 'workflow.robot-autonomy-controller', source: 'user', input: { agentId: 'robot-autonomy-controller' },
  } as never, { signal: new AbortController().signal } as never);
  assert.equal(result.graphExecuted, true);
  assert.equal(result.agentId, 'robot-autonomy-controller');
  assert.deepEqual(result.childResult, childResult);
  assert.equal(result.completed, true);
});

test('editor waiting response preserves saved execution identity and is not completion', async () => {
  returnedState = { ...failed, status: 'waiting', error: undefined, executionId: 'waiting-fixture' };
  const events: string[] = [];
  for await (const chunk of (await handleExecuteGraphStream({ body: { graph, sessionId: 'fixture-stream' }, user: requestUser } as UnifiedRequest)).stream!) events.push(chunk);
  assert.ok(events.some(event => event.includes('event: graph_waiting') && event.includes('waiting-fixture')));
  assert.ok(events.every(event => !event.includes('event: graph_complete') && !event.includes('event: graph_error')));
  const editor = fs.readFileSync(path.join(repo, 'apps/site/src/components/flow-editor/FlowEditorLayout.svelte'), 'utf8');
  assert.match(editor, /frame.event === 'graph_complete' \|\| frame.event === 'graph_waiting'/);
  assert.match(editor, /Execution saved and waiting/);
});

test('completed and waiting conversational text remains deliverable', async () => {
  for (const status of ['completed', 'waiting'] as const) {
    returnedState = { ...failed, status, error: undefined };
    const { result, error, events } = await runChatTurnForTest('persona-chat', makeChatTask());
    assert.equal(error, undefined);
    assert.equal(result?.status, 200);
    assert.equal(result?.response, 'A generated response before persistence failed.');
    assert.equal(events.find(e => e.type === 'answer')?.data.response, 'A generated response before persistence failed.');
  }
});

test('waiting without a response is a saved execution, not a missing-output failure', async () => {
  returnedState = { ...failed, status: 'waiting', error: undefined, nodes: new Map(), executionId: 'waiting-silent' };
  const { result, error, events } = await runChatTurnForTest('persona-chat', makeChatTask());
  assert.equal(error, undefined);
  assert.equal(result?.status, 200);
  assert.equal(result?.response, '');
  assert.ok(events.some(event => event.data?.step === 'graph_waiting'
    && event.data.executionId === 'waiting-silent'));
  assert.ok(events.every(event => event.type !== 'error' && event.type !== 'answer'));
});

test('chat distinguishes a committed input handoff from missing output and failed delivery', async () => {
  for (const state of ['completed', 'skipped', 'failed'] as const) {
    const selection = { executionId: 'existing-execution', kind: 'user_steering' };
    returnedState = { ...failed, status: state === 'failed' ? 'failed' : 'completed',
      error: state === 'failed' ? new Error('Saved execution does not match the executable graph/schema/node versions') : undefined,
      executionId: 'input-execution', nodes: new Map([
        ['editable-handoff-id', { nodeId: 'editable-handoff-id', definition: { type: 'execution_event_out' },
          status: state === 'skipped' ? 'skipped' : 'completed', inputs: { selection, message: 'Hello' }, outputs: { sent: true } }],
      ]) };
    const { result, error, events } = await runChatTurnForTest('persona-chat', makeChatTask());
    if (state === 'completed') {
      assert.equal(error, undefined);
      assert.equal(result?.status, 200);
      assert.ok(events.some(event => event.type === 'progress' && event.data.step === 'input_forwarded'
        && event.data.executionId === selection.executionId));
      assert.ok(events.every(event => event.type !== 'answer' && event.type !== 'error'), 'No fabricated speech or completion');
    } else {
      const message = state === 'failed' ? returnedState.error!.message : 'Graph executed but produced no response';
      assert.equal(error?.status, 500);
      assert.equal(error?.message, message);
      assert.ok(events.some(event => event.type === 'error' && event.data.message === message));
      assert.ok(events.every(event => event.data?.step !== 'input_forwarded'));
    }
  }
});

test('existing conversational chunks remain streamed but a later failure is not a successful answer', async () => {
  streamChunk = 'An earlier generated chunk.';
  try {
    for (const status of ['completed', 'failed'] as const) {
      returnedState = { ...failed, status, error: status === 'failed' ? failed.error : undefined };
      const { events } = await runChatTurnForTest('persona-chat', makeChatTask());
      assert.ok(events.some(event => event.type === 'progress' && event.data.message === streamChunk));
      assert.equal(events.some(event => event.type === 'answer'), status === 'completed');
      assert.equal(events.some(event => event.type === 'error' && event.data.message === 'Graph execution failed'), status === 'failed');
    }
  } finally { streamChunk = ''; }
});

test('existing conversational cancellation remains a cancellation event', async () => {
  returnedState = { ...failed, error: new Error('CANCELLATION_REQUESTED') };
  const { result, error, events } = await runChatTurnForTest('persona-chat', makeChatTask());
  assert.equal(error, undefined);
  assert.equal(result?.status, 200);
  assert.ok(events.some(event => event.type === 'cancelled'));
  assert.ok(events.every(event => event.type !== 'answer' && event.type !== 'error'));
});

test('executeChatTurn aborts in-flight runGraph AbortSignal immediately when context.signal aborts', async () => {
  const reqAbort = new AbortController();
  let observedSignal: AbortSignal | undefined;
  let signalAbortedDuringCall = false;
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });

  runGraphOverride = async (params) => {
    observedSignal = params.signal;
    assert.ok(observedSignal, 'runGraph must receive an AbortSignal from executeChatTurn');
    assert.equal(observedSignal.aborted, false);
    markStarted();
    return new Promise<GraphExecutionState>((_resolve, reject) => {
      observedSignal!.addEventListener('abort', () => {
        signalAbortedDuringCall = true;
        reject(new DOMException('Graph execution cancelled', 'AbortError'));
      }, { once: true });
    });
  };

  try {
    const turnPromise = runChatTurnForTest('persona-chat', makeChatTask(), reqAbort.signal);
    await started;
    reqAbort.abort('User stopped chat');
    assert.equal(observedSignal?.aborted, true, 'context.signal abort must propagate synchronously to runGraph AbortSignal');
    const { result, error, events } = await turnPromise;

    assert.equal(error, undefined);
    assert.equal(result?.status, 200);
    assert.equal(signalAbortedDuringCall, true);
    assert.ok(events.some(event => event.type === 'cancelled'), `Expected cancelled event, got: ${JSON.stringify(events)}`);
    assert.ok(events.every(event => event.type !== 'answer' && event.type !== 'error'));
  } finally {
    runGraphOverride = null;
  }
});

test('executeChatTurn cancels cleanly when context.signal is pre-aborted before graph execution starts', async () => {
  const reqAbort = new AbortController();
  reqAbort.abort('Cancelled before start');
  let runGraphCalled = false;

  runGraphOverride = async () => {
    runGraphCalled = true;
    return returnedState;
  };

  try {
    const { result, error, events } = await runChatTurnForTest('persona-chat', makeChatTask(), reqAbort.signal);
    assert.equal(error, undefined);
    assert.equal(result?.status, 200);
    assert.equal(runGraphCalled, false, 'runGraph must not start when context.signal is already aborted');
    assert.ok(events.some(event => event.type === 'cancelled'), `Expected cancelled event, got: ${JSON.stringify(events)}`);
    assert.ok(events.every(event => event.type !== 'answer' && event.type !== 'error'));
  } finally {
    runGraphOverride = null;
  }
});

test('executeChatTurn enforces auth, guest read-only non-durable emulation isolation, desireId validation, and clean context keys', async () => {
  const unauthRes = await runChatTurnForTest('persona-chat', makeChatTask({ username: 'anonymous' }));
  assert.equal(unauthRes.error?.status, 401);

  const guestInnerRes = await runChatTurnForTest('persona-chat', makeChatTask({
    username: 'guest',
    personaChat: { message: 'Private thought', mode: 'inner', sessionId: 'guest-inner' },
  }));
  assert.equal(guestInnerRes.error?.status, 403);

  const badDesireRes = await runChatTurnForTest('persona-chat', makeChatTask({
    personaChat: { message: 'Reply', mode: 'conversation', sessionId: 'bad-desire', replyToDesireId: '../escape' },
  }));
  assert.equal(badDesireRes.error?.status, 400);

  let capturedContext: Record<string, any> | undefined;
  let capturedDurable: boolean | undefined;
  runGraphOverride = async (params) => {
    capturedContext = params.context;
    capturedDurable = params.durable;
    return { ...failed, status: 'completed', error: undefined };
  };
  try {
    const guestConvRes = await runChatTurnForTest('persona-chat', makeChatTask({
      id: 'guest-turn-1',
      username: 'guest',
      createdAt: '2026-12-01T11:22:33.000Z',
      personaChat: {
        message: 'Hello as guest',
        mode: 'conversation',
        sessionId: 'guest-conv',
        replyToDesireId: 'desire-chat-answer',
      },
    }));
    assert.equal(guestConvRes.error, undefined);
    assert.equal(guestConvRes.result?.status, 200);
    assert.equal(capturedDurable, false, 'guest turns must execute non-durably so zero execution rows are persisted');
    assert.equal(capturedContext?.cognitiveMode, 'emulation');
    assert.equal(capturedContext?.allowMemoryWrites, false);
    assert.equal(capturedContext?.recordPersonaMemory, false);
    assert.equal(capturedContext?.useOperator, false);
    assert.equal(capturedContext?.replyToDesireId, undefined);
    assert.equal(capturedContext?.idempotencyKey, 'chat:guest-turn-1');
    assert.equal(capturedContext?.memoryTimestamp, '2026-12-01T11:22:33.000Z');
    for (const deadKey of ['contextPackage', 'contextInfo', 'yoloMode', 'desireContext', 'conversationHistory']) {
      assert.equal(deadKey in (capturedContext ?? {}), false, `Dead context key must not be passed: ${deadKey}`);
    }
  } finally {
    runGraphOverride = null;
  }

  // Response pipeline rejects guests with 403 before emitting anything
  const guestPipeline = await runChatTurnForTest('response-pipeline', makeChatTask({
    username: 'guest',
    responsePipeline: { message: 'Hi', cardType: 'curiosity_response', cardData: { questionId: 'q1' }, sessionId: 's1' },
  }));
  assert.equal(guestPipeline.error?.status, 403);
  assert.equal(guestPipeline.events.length, 0);

  const emptyUserExec = await handleExecuteGraphStream({
    method: 'POST',
    path: '/api/execute-graph-stream',
    user: { ...requestUser, username: '' },
    body: { graph, sessionId: 'fixture-stream' },
  });
  assert.equal(emptyUserExec.status, 401);
  assert.equal(emptyUserExec.stream, undefined);
});

test('execute-graph-stream aborts on mid-stream revocation and card replies resolve cognitive mode explicitly without ALS', async () => {
  const { createSession, deleteSession, closeSessionDatabase } = await import('../../auth/sessions.js');
  const { saveCognitiveMode } = await import('../../graph/cognitive-mode.js');
  saveCognitiveMode('environment', username, username);

  // 1. Mid-stream session revocation aborts in-flight execute-graph-stream via heartbeat
  const execSession = createSession(username, 'owner');
  let execSignal: AbortSignal | undefined;
  let markExecStarted!: () => void;
  const execStarted = new Promise<void>(resolve => { markExecStarted = resolve; });
  runGraphOverride = async (params) => {
    execSignal = params.signal;
    markExecStarted();
    return new Promise<GraphExecutionState>((_resolve, reject) => {
      const activeIo = setTimeout(() => reject(new Error('Expected revocation abort')), 5000);
      params.signal?.addEventListener('abort', () => {
        clearTimeout(activeIo);
        reject(new DOMException('Revoked', 'AbortError'));
      }, { once: true });
    });
  };
  try {
    const res = await handleExecuteGraphStream({
      method: 'POST',
      path: '/api/execute-graph-stream',
      sessionId: execSession.id,
      user: requestUser,
      metadata: { streamHeartbeatMs: 15 },
      body: { graph, sessionId: 'mid-revoke-exec' },
    });
    assert.equal(res.status, 200);
    const frames: string[] = [];
    const readerPromise = (async () => {
      for await (const chunk of res.stream!) frames.push(chunk);
    })();
    await execStarted;
    deleteSession(execSession.id);
    await readerPromise;
    assert.equal(execSignal?.aborted, true, 'mid-stream session revocation must abort in-flight execute-graph-stream run');
    assert.ok(frames.some(frame => frame.includes('event: graph_error') && frame.includes('Session expired or revoked')));
  } finally {
    runGraphOverride = null;
  }

  // 2. Card replies resolve cognitiveMode explicitly without ALS and propagate cancellation via context.signal
  const pipeAbort = new AbortController();
  let pipeSignal: AbortSignal | undefined;
  let observedCognitiveMode: string | undefined;
  let observedIsCardResponse: boolean | undefined;
  let markPipeStarted!: () => void;
  const pipeStarted = new Promise<void>(resolve => { markPipeStarted = resolve; });
  runGraphOverride = async (params) => {
    pipeSignal = params.signal;
    observedCognitiveMode = params.context?.cognitiveMode;
    observedIsCardResponse = params.context?.isCardResponse;
    markPipeStarted();
    return new Promise<GraphExecutionState>((_resolve, reject) => {
      const activeIo = setTimeout(() => reject(new Error('Expected cancellation abort')), 5000);
      params.signal?.addEventListener('abort', () => {
        clearTimeout(activeIo);
        reject(new DOMException('Cancelled', 'AbortError'));
      }, { once: true });
    });
  };
  try {
    // Deliberately called WITHOUT withUserContext to prove loadCognitiveMode(username) works without ALS
    const pipePromise = runChatTurnForTest('response-pipeline', makeChatTask({
      responsePipeline: { message: 'Answering', cardType: 'curiosity_response', cardData: { questionId: 'q-mid' }, sessionId: 'mid-cancel-pipe' },
    }), pipeAbort.signal);
    await pipeStarted;
    assert.equal(observedCognitiveMode, 'environment', 'card reply turn must read saved cognitiveMode by explicit username without ALS');
    assert.equal(observedIsCardResponse, true, 'card reply turn must set isCardResponse: true');
    pipeAbort.abort('Cancelled by coordinator');
    const pipeOutcome = await pipePromise;
    assert.equal(pipeSignal?.aborted, true, 'aborting context.signal must abort in-flight card reply runGraph');
    assert.equal(pipeOutcome.error, undefined);
    assert.ok(pipeOutcome.events.some(event => event.type === 'cancelled'));
  } finally {
    runGraphOverride = null;
    closeSessionDatabase();
  }
});

test('chat replies still persist Agency clarifying answers after proposal observer retirement', async () => {
  const agency = await import('../../agency/index.js');
  const now = new Date().toISOString();
  const desire: import('../../agency/types.js').Desire = {
    id: 'desire-chat-answer', title: 'Clarify the retained Agency goal', description: 'Fixture', reason: 'Fixture',
    source: 'reflection', status: 'questioning', strength: 0.8, baseWeight: 1, threshold: 0.7,
    decayRate: 0.03, lastReviewedAt: now, reinforcements: 1, runCount: 1,
    risk: 'low', requiredTrustLevel: 'suggest', createdAt: now, updatedAt: now,
    metrics: agency.initializeDesireMetrics(),
    clarifyingQuestions: { phase: 'before_planning', questions: [{ id: 'question-one', text: 'Which result?', type: 'free_text', required: true }], answers: [] },
  };
  await agency.saveDesire(desire, username);
  returnedState = { ...failed, status: 'completed', error: undefined };
  for (const answer of ['The first answer', 'A repeated reply']) {
    const outcome = await runChatTurnForTest('persona-chat', makeChatTask({
      personaChat: { message: answer, mode: 'conversation', replyToDesireId: desire.id },
    }));
    assert.equal(outcome.error, undefined);
    assert.equal(outcome.result?.status, 200);
    const saved = await agency.loadDesire(desire.id, username);
    assert.equal(saved?.clarifyingQuestions?.answers.length, 1);
    assert.equal(saved?.clarifyingQuestions?.answers[0].answer, 'The first answer');
    assert.ok(saved?.clarifyingQuestions?.completedAt);
    assert.equal(saved?.metrics.userInputCount, 1);
  }
});

test.after(() => {
  streamingMock.restore(); usersMock.restore(); coreMock.restore(); runtimeMock.restore(); eventBus.disconnect();
});

test('Inner response stream reports the actual saved reflection identity and preserves raw presentation', async () => {
  const previous = returnedState;
  returnedState = { status: 'completed', startTime: 1, nodes: new Map([
    ['response', { nodeId: 'response', status: 'completed', definition: { type: 'stream_writer' },
      outputs: { output: '<think>Preserved inner reasoning</think>Inner reply' } }],
  ]) };
  try {
    const { error, events } = await runChatTurnForTest('persona-chat', makeChatTask({
      personaChat: { message: 'An inner thought', mode: 'inner', sessionId: 'inner-identity-fixture' },
    }));
    assert.equal(error, undefined);
    const answer = events.find(event => event.type === 'answer')!.data;
    assert.equal(answer.response, '<think>Preserved inner reasoning</think>Inner reply');
    assert.equal(answer.responseEntry.mode, 'inner');
    const saved = JSON.parse(fs.readFileSync(getBufferPathForUser(username, 'inner'), 'utf8')).messages
      .find((entry: { meta?: { idempotencyKey?: string } }) => entry.meta?.idempotencyKey === answer.responseEntry.id);
    assert.equal(saved.role, 'reflection');
    assert.equal(saved.content, answer.response);
  } finally { returnedState = previous; }
});

test('environment-mode embodied_tool_wait completion emits clean answer SSE frame for null and direct bridgeRecord', async () => {
  const { loadCognitiveMode, saveCognitiveMode } = await import('../../graph/cognitive-mode.js');
  const previousMode = loadCognitiveMode(username).currentMode;
  const previousState = returnedState;
  saveCognitiveMode('environment', username, username);
  try {
    // 1. toolWaitOutput.done === true with bridgeRecord === null and empty responseText
    returnedState = {
      status: 'completed',
      startTime: 1,
      executionId: 'env-tool-wait-null-bridge',
      nodes: new Map([
        ['tool-wait', {
          nodeId: 'tool-wait',
          status: 'completed',
          definition: { type: 'embodied_tool_wait' },
          outputs: { done: true, bridgeRecord: null },
        }],
      ]),
    };
    const nullBridgeOutcome = await runChatTurnForTest('persona-chat', makeChatTask({
      personaChat: { message: 'Look around and speak', mode: 'conversation', sessionId: 'env-null-bridge' },
    }));
    assert.equal(nullBridgeOutcome.error, undefined);
    assert.equal(nullBridgeOutcome.result?.status, 200);
    const nullBridgeEvents = nullBridgeOutcome.events;
    assert.ok(
      nullBridgeEvents.every(event => event.type !== 'error'),
      `Expected no error event for null bridgeRecord, got: ${JSON.stringify(nullBridgeEvents)}`,
    );
    const nullBridgeAnswer = nullBridgeEvents.find(event => event.type === 'answer')?.data;
    assert.ok(nullBridgeAnswer, `Expected answer SSE frame, got: ${JSON.stringify(nullBridgeEvents)}`);
    assert.equal(nullBridgeAnswer.executionId, 'env-tool-wait-null-bridge');
    assert.equal(nullBridgeAnswer.status, 'completed');
    assert.equal(nullBridgeAnswer.response, '');
    assert.equal(nullBridgeAnswer.action, null);

    // 2. toolWaitOutput.done === true with direct non-null bridgeRecord and empty responseText
    const directBridgeRecord = {
      requestedActions: [{ type: 'wave' }],
      commands: [{ id: 'cmd-wave-1', type: 'wave' }],
      status: 'coordinated_for_adapter',
    };
    returnedState = {
      status: 'completed',
      startTime: 1,
      executionId: 'env-tool-wait-direct-bridge',
      nodes: new Map([
        ['tool-wait', {
          nodeId: 'tool-wait',
          status: 'completed',
          definition: { type: 'embodied_tool_wait' },
          outputs: { done: true, bridgeRecord: directBridgeRecord },
        }],
      ]),
    };
    const directBridgeOutcome = await runChatTurnForTest('persona-chat', makeChatTask({
      personaChat: { message: 'Wave hello', mode: 'conversation', sessionId: 'env-direct-bridge' },
    }));
    assert.equal(directBridgeOutcome.error, undefined);
    assert.equal(directBridgeOutcome.result?.status, 200);
    const directBridgeEvents = directBridgeOutcome.events;
    assert.ok(
      directBridgeEvents.every(event => event.type !== 'error'),
      `Expected no error event for direct bridgeRecord, got: ${JSON.stringify(directBridgeEvents)}`,
    );
    const directBridgeAnswer = directBridgeEvents.find(event => event.type === 'answer')?.data;
    assert.ok(directBridgeAnswer, `Expected answer SSE frame, got: ${JSON.stringify(directBridgeEvents)}`);
    assert.equal(directBridgeAnswer.executionId, 'env-tool-wait-direct-bridge');
    assert.equal(directBridgeAnswer.status, 'completed');
    assert.equal(directBridgeAnswer.response, '');
    assert.deepEqual(directBridgeAnswer.action, directBridgeRecord);
  } finally {
    returnedState = previousState;
    saveCognitiveMode(previousMode, username, username);
  }
});
