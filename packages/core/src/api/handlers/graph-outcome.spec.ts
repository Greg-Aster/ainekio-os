import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { mock } from 'node:test';
import type { GraphExecutionState } from '../../graph-executor.js';
import type { UnifiedRequest } from '../types.js';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-graph-outcome-'));
assert.equal(fs.realpathSync(root), root);
process.env.METAHUMAN_ROOT = root;
globalThis.fetch = async () => { throw new Error('Graph outcome tests prohibit network access'); };
const { ROOT, registerProfileStorageConfigGetter, systemPaths } = await import('../../path-builder.js');
assert.equal(ROOT, root);
assert.ok(systemPaths.logs.startsWith(root + path.sep));
const { eventBus } = await import('../../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { setAuditEnabled } = await import('../../audit.js');
setAuditEnabled(false);
const runtime = await import('../../graph-runtime.js');
const { withUserContext } = await import('../../context.js');
const { getBufferPathForUser } = await import('../../conversation-buffer.js');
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
let runGraphOverride: ((params: { eventHandler?: (event: unknown) => void; signal?: AbortSignal; context?: Record<string, any> }) => Promise<GraphExecutionState>) | null = null;
const runtimeMock = mock.module('../../graph-runtime.js', { namedExports: {
  ...runtime,
  runGraph: async (params: { eventHandler?: (event: unknown) => void; signal?: AbortSignal; context?: Record<string, any> }) => {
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
const users = await import('../../users.js');
const usersMock = mock.module('../../users.js', { namedExports: {
  ...users,
  getUserByUsername: (name: string) => name === username ? { id: username, username, role: 'owner' } : users.getUserByUsername(name),
} });
const streaming = await import('../../graph-streaming.js');
const streamingMock = mock.module('../../graph-streaming.js', { namedExports: {
  ...streaming,
  loadGraphForMode: async () => ({ graph, source: 'isolated-fixture' }),
} });
const { handleExecuteGraphStream } = await import('./execute-graph-stream.js');
const { handlePersonaChat } = await import('./persona-chat.js');
const { extractResponsePipelineResult, streamResponsePipeline, handleResponsePipelineApi } = await import('./response-pipeline.js');
const { executeRobotAutonomyTriggerWork } = await import('../../active-operator/robot-autonomy-trigger-handler.js');
// The public chat route requires authentication; its transport establishes this
// profile context before entering the handler or consuming its response stream.
const requestUser = { isAuthenticated: true, userId: username, username, role: 'owner' as const };
const request = (): UnifiedRequest => ({
  method: 'POST', path: '/api/persona_chat',
  user: requestUser,
  body: { graph, message: 'Hello', mode: 'conversation', stream: false, sessionId: `fixture-${Math.random()}` },
});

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

test('persona chat does not turn earlier generated text into successful completion after global failure', () => withUserContext(requestUser, async () => {
  returnedState = failed;
  const result = await handlePersonaChat(request());
  assert.equal(result.status, 500);
  assert.equal(result.error, 'Graph execution failed');
  assert.ok(!String(result.error).includes(root), '500 error must not leak host filesystem paths');
}));

test('response pipeline preserves the global error when no node failed', () => {
  assert.throws(() => extractResponsePipelineResult(failed, graph), error => error instanceof Error
    && error.message === failed.error!.message);
});

test('Response Pipeline streaming handler reports global failure cleanly without answer event or path leak', async () => {
  returnedState = failed;
  const response = streamResponsePipeline(
    { message: 'An answer', cardType: 'curiosity_response', cardData: { questionId: 'fixture-question' }, sessionId: 'fixture-response' },
    username,
  );
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  const raw = await response.text();
  const events = raw.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)));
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

test('completed and waiting conversational text remains deliverable', () => withUserContext(requestUser, async () => {
  for (const status of ['completed', 'waiting'] as const) {
    returnedState = { ...failed, status, error: undefined };
    const result = await handlePersonaChat(request());
    assert.equal(result.status, 200);
    assert.equal((result.data as any)?.response, 'A generated response before persistence failed.');
  }
}));

test('waiting without a response is a saved execution, not a missing-output failure', () => withUserContext(requestUser, async () => {
  returnedState = { ...failed, status: 'waiting', error: undefined, nodes: new Map(), executionId: 'waiting-silent' };
  const result = await handlePersonaChat(request());
  assert.equal(result.status, 200);
  assert.equal(result.data.response, '');
  assert.ok(result.data.events.some((event: any) => event.data?.step === 'graph_waiting'
    && event.data.executionId === 'waiting-silent'));
  assert.ok(result.data.events.every((event: any) => event.type !== 'error' && event.type !== 'answer'));
}));

test('chat distinguishes a committed input handoff from missing output and failed delivery', () => withUserContext(requestUser, async () => {
  for (const state of ['completed', 'skipped', 'failed'] as const) {
    const selection = { executionId: 'existing-execution', kind: 'user_steering' };
    returnedState = { ...failed, status: state === 'failed' ? 'failed' : 'completed',
      error: state === 'failed' ? new Error('Saved execution does not match the executable graph/schema/node versions') : undefined,
      executionId: 'input-execution', nodes: new Map([
        ['editable-handoff-id', { nodeId: 'editable-handoff-id', definition: { type: 'execution_event_out' },
          status: state === 'skipped' ? 'skipped' : 'completed', inputs: { selection, message: 'Hello' }, outputs: { sent: true } }],
      ]) };
    for (const stream of [false, true]) {
      const req = request();
      req.body.stream = stream;
      const response = await handlePersonaChat(req);
      const events: any[] = stream ? [] : response.data?.events ?? [];
      if (stream) for await (const chunk of response.stream!) events.push(JSON.parse(chunk.slice(6).trim()));
      if (state === 'completed') {
        assert.equal(response.status, 200);
        assert.ok(events.some(event => event.type === 'progress' && event.data.step === 'input_forwarded'
          && event.data.executionId === selection.executionId));
        assert.ok(events.every(event => event.type !== 'answer' && event.type !== 'error'), 'No fabricated speech or completion');
      } else {
        const message = state === 'failed' ? returnedState.error!.message : 'Graph executed but produced no response';
        if (stream) assert.ok(events.some(event => event.type === 'error' && event.data.message === message));
        else { assert.equal(response.status, 500); assert.equal(response.error, message); }
        assert.ok(events.every(event => event.data?.step !== 'input_forwarded'));
      }
    }
  }
}));

test('existing conversational chunks remain streamed but a later failure is not a successful answer', () => withUserContext(requestUser, async () => {
  streamChunk = 'An earlier generated chunk.';
  try {
    for (const status of ['completed', 'failed'] as const) {
      returnedState = { ...failed, status, error: status === 'failed' ? failed.error : undefined };
      const req = request();
      req.body.stream = true;
      const result = await handlePersonaChat(req);
      const events: any[] = [];
      for await (const chunk of result.stream!) events.push(JSON.parse(chunk.slice(6).trim()));
      assert.ok(events.some(event => event.type === 'progress' && event.data.message === streamChunk));
      assert.equal(events.some(event => event.type === 'answer'), status === 'completed');
      assert.equal(events.some(event => event.type === 'error' && event.data.message === 'Graph execution failed'), status === 'failed');
    }
  } finally { streamChunk = ''; }
}));

test('existing conversational cancellation remains a cancellation event', () => withUserContext(requestUser, async () => {
  returnedState = { ...failed, error: new Error('CANCELLATION_REQUESTED') };
  const result = await handlePersonaChat(request());
  assert.equal(result.status, 200);
  assert.ok(result.data.events.some((event: any) => event.type === 'cancelled'));
  assert.ok(result.data.events.every((event: any) => event.type !== 'answer' && event.type !== 'error'));
}));

test('handlePersonaChat aborts in-flight runGraph AbortSignal immediately when req.signal aborts', () => withUserContext(requestUser, async () => {
  const reqAbort = new AbortController();
  let observedSignal: AbortSignal | undefined;
  let signalAbortedDuringCall = false;
  let markStarted!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });

  runGraphOverride = async (params) => {
    observedSignal = params.signal;
    assert.ok(observedSignal, 'runGraph must receive an AbortSignal from persona-chat');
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
    const req = request();
    req.body.stream = true;
    req.signal = reqAbort.signal;
    const response = await handlePersonaChat(req);
    assert.equal(response.status, 200);
    assert.ok(response.stream);

    const events: Array<{ type: string; data: any }> = [];
    const collectPromise = (async () => {
      for await (const chunk of response.stream!) {
        for (const line of chunk.split('\n')) {
          if (line.startsWith('data: ')) events.push(JSON.parse(line.slice(6)));
        }
      }
    })();

    await started;
    reqAbort.abort('User stopped chat');
    assert.equal(observedSignal?.aborted, true, 'req.signal abort must propagate synchronously to runGraph AbortSignal');
    await collectPromise;

    assert.equal(signalAbortedDuringCall, true);
    assert.ok(events.some(event => event.type === 'cancelled'), `Expected cancelled event, got: ${JSON.stringify(events)}`);
    assert.ok(events.every(event => event.type !== 'answer' && event.type !== 'error'));
  } finally {
    runGraphOverride = null;
  }
}));

test('handlePersonaChat cancels cleanly when req.signal is pre-aborted before graph execution starts', () => withUserContext(requestUser, async () => {
  const reqAbort = new AbortController();
  reqAbort.abort('Cancelled before start');
  let runGraphCalled = false;

  runGraphOverride = async () => {
    runGraphCalled = true;
    return returnedState;
  };

  try {
    const req = request();
    req.body.stream = true;
    req.signal = reqAbort.signal;
    const response = await handlePersonaChat(req);
    assert.equal(response.status, 200);
    assert.ok(response.stream);

    const events: Array<{ type: string; data: any }> = [];
    for await (const chunk of response.stream!) {
      for (const line of chunk.split('\n')) {
        if (line.startsWith('data: ')) events.push(JSON.parse(line.slice(6)));
      }
    }

    assert.equal(runGraphCalled, false, 'runGraph must not start when req.signal is already aborted');
    assert.ok(events.some(event => event.type === 'cancelled'), `Expected cancelled event, got: ${JSON.stringify(events)}`);
    assert.ok(events.every(event => event.type !== 'answer' && event.type !== 'error'));
  } finally {
    runGraphOverride = null;
  }
}));

test('handlePersonaChat enforces 401, guest read-only emulation isolation, and desireId validation', async () => {
  const unauthRes = await handlePersonaChat({
    ...request(),
    user: { isAuthenticated: false, userId: 'anonymous', username: 'anonymous', role: 'guest' },
  });
  assert.equal(unauthRes.status, 401);

  const guestUser = { isAuthenticated: true, userId: 'guest-id', username: 'guest', role: 'guest' as const };
  const guestInnerRes = await handlePersonaChat({
    ...request(),
    user: guestUser,
    body: { message: 'Private thought', mode: 'inner', stream: false, sessionId: 'guest-inner' },
  });
  assert.equal(guestInnerRes.status, 403);

  const badDesireRes = await handlePersonaChat({
    ...request(),
    body: { message: 'Reply', mode: 'conversation', stream: false, sessionId: 'bad-desire', replyToDesireId: '../escape' },
  });
  assert.equal(badDesireRes.status, 400);

  let capturedContext: Record<string, any> | undefined;
  runGraphOverride = async (params) => {
    capturedContext = params.context;
    return { ...failed, status: 'completed', error: undefined };
  };
  try {
    const guestConvRes = await handlePersonaChat({
      ...request(),
      user: guestUser,
      body: {
        message: 'Hello as guest',
        mode: 'conversation',
        stream: false,
        sessionId: 'guest-conv',
        replyToDesireId: 'desire-chat-answer',
      },
    });
    assert.equal(guestConvRes.status, 200);
    assert.equal(capturedContext?.cognitiveMode, 'emulation');
    assert.equal(capturedContext?.allowMemoryWrites, false);
    assert.equal(capturedContext?.recordPersonaMemory, false);
    assert.equal(capturedContext?.useOperator, false);
    assert.equal(capturedContext?.desireContext, null);
    assert.equal(capturedContext?.replyToDesireId, undefined);
  } finally {
    runGraphOverride = null;
  }

  // Response pipeline API rejects guests with 403 and unauthenticated with 401 before opening stream
  const guestPipeline = await handleResponsePipelineApi({
    method: 'POST',
    path: '/api/response-pipeline',
    user: guestUser,
    body: { message: 'Hi', cardType: 'curiosity_response', cardData: { questionId: 'q1' }, sessionId: 's1' },
  });
  assert.equal(guestPipeline.status, 403);
  assert.equal(guestPipeline.stream, undefined);

  const emptyUserExec = await handleExecuteGraphStream({
    method: 'POST',
    path: '/api/execute-graph-stream',
    user: { ...requestUser, username: '' },
    body: { graph, sessionId: 'fixture-stream' },
  });
  assert.equal(emptyUserExec.status, 401);
  assert.equal(emptyUserExec.stream, undefined);
});

test('execute-graph-stream and response-pipeline abort in-flight runs on mid-stream revocation, cancel cleanly, and resolve cognitive mode explicitly without ALS', async () => {
  const { createSession, deleteSession, closeSessionDatabase } = await import('../../sessions.js');
  const { saveCognitiveMode } = await import('../../cognitive-mode.js');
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

  // 2. Mid-stream session revocation aborts in-flight response-pipeline AND resolves cognitiveMode explicitly without ALS
  const pipeSession = createSession(username, 'owner');
  let pipeSignal: AbortSignal | undefined;
  let observedCognitiveMode: string | undefined;
  let markPipeStarted!: () => void;
  const pipeStarted = new Promise<void>(resolve => { markPipeStarted = resolve; });
  runGraphOverride = async (params) => {
    pipeSignal = params.signal;
    observedCognitiveMode = params.context?.cognitiveMode;
    markPipeStarted();
    return new Promise<GraphExecutionState>((_resolve, reject) => {
      const activeIo = setTimeout(() => reject(new Error('Expected revocation abort')), 5000);
      params.signal?.addEventListener('abort', () => {
        clearTimeout(activeIo);
        reject(new DOMException('Revoked', 'AbortError'));
      }, { once: true });
    });
  };
  try {
    // Deliberately called WITHOUT withUserContext to prove loadCognitiveMode(username) works without ALS
    const res = await handleResponsePipelineApi({
      method: 'POST',
      path: '/api/response-pipeline',
      sessionId: pipeSession.id,
      user: requestUser,
      metadata: { streamHeartbeatMs: 15 },
      body: { message: 'Answering', cardType: 'curiosity_response', cardData: { questionId: 'q-mid' }, sessionId: 'mid-revoke-pipe' },
    });
    assert.equal(res.status, 200);
    const frames: string[] = [];
    const readerPromise = (async () => {
      for await (const chunk of res.stream!) frames.push(chunk);
    })();
    await pipeStarted;
    assert.equal(observedCognitiveMode, 'environment', 'streamResponsePipeline must read saved cognitiveMode by explicit username without ALS');
    deleteSession(pipeSession.id);
    await readerPromise;
    assert.equal(pipeSignal?.aborted, true, 'mid-stream session revocation must abort in-flight response-pipeline run');
    assert.ok(frames.some(frame => frame.includes('Session expired or revoked')));
  } finally {
    runGraphOverride = null;
  }

  // 3. Breaking out of responseToChunks cancels ReadableStream and aborts in-flight runGraph
  let cancelSignal: AbortSignal | undefined;
  let markCancelStarted!: () => void;
  const cancelStarted = new Promise<void>(resolve => { markCancelStarted = resolve; });
  runGraphOverride = async (params) => {
    cancelSignal = params.signal;
    markCancelStarted();
    return new Promise<GraphExecutionState>((_resolve, reject) => {
      const activeIo = setTimeout(() => reject(new Error('Expected cancellation abort')), 5000);
      params.signal?.addEventListener('abort', () => {
        clearTimeout(activeIo);
        reject(new DOMException('Cancelled', 'AbortError'));
      }, { once: true });
    });
  };
  try {
    const res = await handleResponsePipelineApi({
      method: 'POST',
      path: '/api/response-pipeline',
      user: requestUser,
      body: { message: 'Answering', cardType: 'curiosity_response', cardData: { questionId: 'q-cancel' }, sessionId: 'cancel-pipe' },
    });
    assert.equal(res.status, 200);
    for await (const chunk of res.stream!) {
      if (chunk.includes('loading')) {
        await cancelStarted;
        break;
      }
    }
    assert.equal(cancelSignal?.aborted, true, 'breaking out of response-pipeline stream must cancel ReadableStream and abort runGraph');
  } finally {
    runGraphOverride = null;
    closeSessionDatabase();
  }
});

test('chat replies still persist Agency clarifying answers after proposal observer retirement', () => withUserContext(requestUser, async () => {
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
    const req = request();
    req.body.message = answer;
    req.body.replyToDesireId = desire.id;
    assert.equal((await handlePersonaChat(req)).status, 200);
    const saved = await agency.loadDesire(desire.id, username);
    assert.equal(saved?.clarifyingQuestions?.answers.length, 1);
    assert.equal(saved?.clarifyingQuestions?.answers[0].answer, 'The first answer');
    assert.ok(saved?.clarifyingQuestions?.completedAt);
    assert.equal(saved?.metrics.userInputCount, 1);
  }
}));

test.after(() => {
  streamingMock.restore(); usersMock.restore(); coreMock.restore(); runtimeMock.restore(); eventBus.disconnect();
});

test('Inner response stream reports the actual saved reflection identity and preserves raw presentation', () => withUserContext(requestUser, async () => {
  const previous = returnedState;
  returnedState = { status: 'completed', startTime: 1, nodes: new Map([
    ['response', { nodeId: 'response', status: 'completed', definition: { type: 'stream_writer' },
      outputs: { output: '<think>Preserved inner reasoning</think>Inner reply' } }],
  ]) };
  try {
    const response = await handlePersonaChat({ ...request(), body: { message: 'An inner thought', mode: 'inner',
      sessionId: 'inner-identity-fixture', stream: true } });
    const events: Array<{ type: string; data: Record<string, any> }> = [];
    for await (const chunk of response.stream!) {
      for (const line of chunk.split('\n')) if (line.startsWith('data: ')) events.push(JSON.parse(line.slice(6)));
    }
    const answer = events.find(event => event.type === 'answer')!.data;
    assert.equal(answer.response, '<think>Preserved inner reasoning</think>Inner reply');
    assert.equal(answer.responseEntry.mode, 'inner');
    const saved = JSON.parse(fs.readFileSync(getBufferPathForUser(username, 'inner'), 'utf8')).messages
      .find((entry: { meta?: { idempotencyKey?: string } }) => entry.meta?.idempotencyKey === answer.responseEntry.id);
    assert.equal(saved.role, 'reflection');
    assert.equal(saved.content, answer.response);
  } finally { returnedState = previous; }
}));

test('environment-mode embodied_tool_wait completion emits clean answer SSE frame for null and direct bridgeRecord', () => withUserContext(requestUser, async () => {
  const { loadCognitiveMode, saveCognitiveMode } = await import('../../cognitive-mode.js');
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
    const nullBridgeRes = await handlePersonaChat({
      ...request(),
      body: { message: 'Look around and speak', mode: 'conversation', sessionId: 'env-null-bridge', stream: true },
    });
    assert.equal(nullBridgeRes.status, 200);
    const nullBridgeEvents: Array<{ type: string; data: Record<string, any> }> = [];
    for await (const chunk of nullBridgeRes.stream!) {
      for (const line of chunk.split('\n')) {
        if (line.startsWith('data: ')) nullBridgeEvents.push(JSON.parse(line.slice(6)));
      }
    }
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
    const directBridgeRes = await handlePersonaChat({
      ...request(),
      body: { message: 'Wave hello', mode: 'conversation', sessionId: 'env-direct-bridge', stream: true },
    });
    assert.equal(directBridgeRes.status, 200);
    const directBridgeEvents: Array<{ type: string; data: Record<string, any> }> = [];
    for await (const chunk of directBridgeRes.stream!) {
      for (const line of chunk.split('\n')) {
        if (line.startsWith('data: ')) directBridgeEvents.push(JSON.parse(line.slice(6)));
      }
    }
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
}));
