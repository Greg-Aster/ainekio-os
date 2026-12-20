import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { get } from 'svelte/store';
import {
  buildPersonaChatPayload,
  buildResponsePipelineRequestBody,
  parseConversationStreamEvent,
  responsePipelineCardTypeForReply,
} from './conversation-transport.js';
import { getMessageSelectionKey, useActivityTracking, useMessages } from './composables/useMessages.js';
import { policyStore, type SecurityPolicy } from '../../stores/security-policy.js';
import { currentUserStore } from '../../stores/navigation.js';

test('response pipeline routing is limited to stateful card interactions', () => {
  assert.equal(responsePipelineCardTypeForReply({
    cognitiveMode: 'environment',
    questionId: 'curiosity-one',
  }), 'curiosity_response');

  assert.equal(responsePipelineCardTypeForReply({
    cognitiveMode: 'dual',
    dialogueSource: 'agency-system',
    desireId: 'desire-one',
    cardType: 'plan_rejected',
  }), 'desire_rejection');

  assert.equal(responsePipelineCardTypeForReply({
    cognitiveMode: 'dual',
    dialogueSource: 'agency-system',
    desireId: 'desire-one',
    cardType: 'clarifying_questions',
  }), 'clarifying_questions');

  assert.equal(responsePipelineCardTypeForReply({
    cognitiveMode: 'dual',
    dialogueSource: 'agency-system',
    desireId: 'desire-one',
    cardType: 'approval_requested',
  }), 'desire_plan');
});

test('all chat task observers retain answers through reconnect and end on actual terminal events, including handoff without answer', () => {
  const componentUrl = new URL('../../components/ChatInterface.svelte', import.meta.url);
  const component = readFileSync(componentUrl, 'utf8');
  const source = /<script[^>]*>([\s\S]*?)<\/script>/.exec(component)![1];
  const ast = ts.createSourceFile('chat.ts', source, ts.ScriptTarget.ES2022, true);
  const helperBindings: Record<string, unknown> = {};
  const localRequire = createRequire(componentUrl);
  for (const node of ast.statements) {
    if (!ts.isImportDeclaration(node) || node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword) continue;
    const spec = (node.moduleSpecifier as ts.StringLiteral).text;
    if (!spec.startsWith('./chat-interface/') || spec.endsWith('.svelte')) continue;
    const mod = localRequire(spec);
    const bindings = node.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        if (!el.isTypeOnly) helperBindings[el.name.text] = mod[(el.propertyName ?? el.name).text];
      }
    }
  }
  const handlers = ast.statements.filter(node => ts.isFunctionDeclaration(node)
    && ['openChatTaskStream', 'showChatError'].includes(node.name!.text));
  assert.equal(handlers.length, 2);
  for (const route of ['conversation', 'inner', 'focused'] as const) {
    for (const outcome of ['handoff', 'answer', 'error', 'cancelled'] as const) {
      const answers: any[][] = [], errors: string[] = [];
      const stream = { closed: false, readyState: 0, close() { this.closed = true; },
        onopen() {}, onerror() {}, onmessage(_event: { data: string }) {} };
      const state: any = { ...helperBindings, isComponentMounted: true, loading: false, activeChatTaskId: null,
        activeDurableExecutionId: null,
        clearEpochs: { conversation: 0, inner: 0, terminal: 0 },
        queuedChatStreams: new Map(), queuedChatStreamTargets: new Map(), reasoningStages: [], EventSource: { CLOSED: 2 },
        parseConversationStreamEvent, apiEventSource: () => stream,
        pushGeneratedResponse: (...args: any[]) => answers.push(args),
        messagesApi: { pushMessage: (_role: string, message: string) => errors.push(message) },
        reportChatError: async () => {},
        thinkingTraceApi: { setActive() {}, stop() {}, setStatusLabel() {}, setTrace() {}, appendTrace() {} },
      };
      const context = vm.createContext(state);
      vm.runInContext(ts.transpileModule(handlers.map(node => node.getText(ast)).join('\n'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022 },
      }).outputText, context);
      state.openChatTaskStream('current-task', route === 'inner' ? 'inner' : 'conversation',
        route === 'focused' ? { type: 'curiosity_response', data: { questionId: 'question-one' } } : undefined);
      const send = (type: string, data = {}) => stream.onmessage({ data: JSON.stringify({ type, data }) });
      stream.onopen(); send('queued_task_started');
      stream.onerror();
      assert.equal(stream.closed, false, 'A transient network failure leaves native EventSource reconnect active');
      assert.equal(state.queuedChatStreams.size, 1);
      stream.onopen(); send('queued_task_started');
      send('progress', { step: 'input_forwarded', message: 'Input delivered to selected execution' });
      send('reasoning', { content: 'Actual model reasoning' });
      assert.equal(state.reasoningStages.length, 1);
      stream.onopen(); send('queued_task_started');
      send('reasoning', { content: 'Actual model reasoning' });
      assert.equal(state.reasoningStages.length, 1, 'Replayed reasoning replaces the prior reader projection');
      if (outcome === 'answer') {
        send('answer', { response: '<think>Raw thought</think>Model answer', responseEntry: { mode: route === 'inner' ? 'inner' : 'conversation', id: 'saved-entry' } });
        assert.equal(state.loading, true, 'Response availability does not claim task completion');
        assert.equal(stream.closed, false);
        send('queued_task_completed', { taskId: 'current-task' });
      } else if (outcome === 'error') send('error', { message: 'Delivery failed', failedNode: 'response_llm', failedNodes: [{ nodeId: 'response-llm', error: 'Delivery failed' }], suggestion: 'Check the configured backend' });
      else if (outcome === 'cancelled') send('cancelled', { message: 'User cancelled' });
      else send('queued_task_completed', { taskId: 'current-task' });
      assert.equal(state.loading, false, `${route}: ${outcome}`);
      assert.equal(state.activeChatTaskId, null);
      assert.equal(stream.closed, true);
      assert.equal(state.queuedChatStreams.size, 0);
      assert.equal(answers.length, outcome === 'answer' ? 1 : 0);
      if (outcome === 'answer') {
        assert.equal(answers[0][0], '<think>Raw thought</think>Model answer');
        assert.equal(answers[0][2], 'current-task');
        assert.equal(answers[0][3].id, 'saved-entry');
        if (route === 'focused') assert.equal(answers[0][4].cardType, 'curiosity_response');
      }
      assert.equal(errors.length, outcome === 'error' || outcome === 'cancelled' ? 1 : 0);
      if (outcome === 'error') {
        assert.match(errors[0], /Failed at node: response_llm/);
        assert.match(errors[0], /Check the configured backend/);
      }
    }
  }
});

test('ordinary selected replies and passive Agency notices use the active conversation graph', () => {
  assert.equal(responsePipelineCardTypeForReply({
    cognitiveMode: 'dual',
    cardType: 'assistant_message',
  }), null);

  assert.equal(responsePipelineCardTypeForReply({
    cognitiveMode: 'agent',
    dialogueSource: 'agency-system',
    cardType: 'desire_checkin_status',
  }), null);
});

test('response pipeline requests carry the conversation session id', () => {
  assert.deepEqual(
    buildResponsePipelineRequestBody(
      '  answer  ',
      'curiosity_response',
      { questionId: 'curiosity-one' },
      'conversation-one',
      'buffer-one',
    ),
    {
      message: 'answer',
      cardType: 'curiosity_response',
      cardData: { questionId: 'curiosity-one' },
      sessionId: 'conversation-one',
      responseBufferId: 'buffer-one',
    },
  );
});

test('buildPersonaChatPayload returns a plain object with full replyTo metadata and omits dead transport fields', () => {
  const longReply = 'A'.repeat(1200) + '-tail';
  const payload = buildPersonaChatPayload({
    message: 'Follow up',
    mode: 'conversation',
    sessionId: 'session-1',
    replyTo: {
      content: longReply,
      questionId: 'q-1',
      desireId: 'd-1',
      desireTitle: 'Explore room',
    },
  });
  assert.deepEqual(payload, {
    message: 'Follow up',
    mode: 'conversation',
    sessionId: 'session-1',
    replyToQuestionId: 'q-1',
    replyToDesireId: 'd-1',
    replyToDesireTitle: 'Explore room',
    replyToContent: longReply,
  });
  for (const deadField of ['reasoningDepth', 'llm', 'yolo', 'reason', 'graph']) {
    assert.equal(deadField in payload, false, `must omit dead field ${deadField}`);
  }

  const minimal = buildPersonaChatPayload({
    message: 'Hello',
    mode: 'inner',
    sessionId: 'session-2',
    replyTo: { desireTitle: 'Orphan title without desireId' },
  });
  assert.deepEqual(minimal, {
    message: 'Hello',
    mode: 'inner',
    sessionId: 'session-2',
  });
});

test('useMessages clearServerBuffer requires cleared: true and deleteMessage clears stale reply-to selection', async () => {
  const originalFetch = globalThis.fetch;
  try {
    const api = useMessages({ getMode: () => 'conversation' });

    // 200 with cleared: false (lock contention) must return false
    globalThis.fetch = async () => new Response(JSON.stringify({ success: true, cleared: false }), { status: 200 });
    assert.equal(await api.clearServerBuffer(), false);

    // 409 lock contention must return false
    globalThis.fetch = async () => new Response(JSON.stringify({ success: false, cleared: false, error: 'Buffer locked' }), { status: 409 });
    assert.equal(await api.clearServerBuffer(), false);

    // Non-JSON 200 must return false safely
    globalThis.fetch = async () => new Response('<html>Bad Gateway</html>', { status: 200 });
    assert.equal(await api.clearServerBuffer(), false);

    // 200 with cleared: true returns true
    globalThis.fetch = async () => new Response(JSON.stringify({ success: true, cleared: true }), { status: 200 });
    assert.equal(await api.clearServerBuffer(), true);

    // Deleting the selected message clears selection; deleting another message keeps selection
    const first = { role: 'assistant' as const, content: 'First', timestamp: 1, relPath: 'profile:memory/1.json' };
    const second = { role: 'assistant' as const, content: 'Second', timestamp: 2, relPath: 'profile:memory/2.json' };
    api.messages.set([first, second]);
    api.selectMessage(first);
    assert.equal(get(api.selectedMessageKey), getMessageSelectionKey(first));

    globalThis.fetch = async () => new Response(JSON.stringify({ success: true }), { status: 200 });
    assert.equal(await api.deleteMessage(second.relPath), true);
    assert.equal(get(api.selectedMessage)?.relPath, first.relPath, 'deleting another message preserves selection');
    assert.equal(get(api.selectedMessageKey), getMessageSelectionKey(first));

    assert.equal(await api.deleteMessage(first.relPath), true);
    assert.equal(get(api.selectedMessage), null, 'deleting selected message clears reply-to selection');
    assert.equal(get(api.selectedMessageKey), null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('stable message selection key tracks canonical identity across projection shifts and live-to-saved merges', () => {
  const api = useMessages({ getMode: () => 'conversation' });
  const liveReply = {
    role: 'assistant' as const,
    content: '<think>reasoning</think>Reply text',
    timestamp: 100,
    taskId: 'task-42',
    responseEntry: { mode: 'conversation' as const, id: 'conv-42' },
    meta: { bufferSource: 'conversation' },
  };
  const savedMergedReply = {
    role: 'assistant' as const,
    content: 'Reply text',
    timestamp: 95,
    relPath: 'profile:memory/conv-42.json',
    meta: { bufferSource: 'conversation', idempotencyKey: 'conv-42' },
  };
  const earlierInner = {
    role: 'reflection' as const,
    content: 'Earlier inner thought inserted at index 0',
    timestamp: 10,
    relPath: 'profile:memory/inner-1.json',
    meta: { bufferSource: 'inner' },
  };

  api.selectMessage(liveReply);
  const selectedKey = get(api.selectedMessageKey);
  assert.equal(selectedKey, 'entry:conversation:conv-42');
  assert.equal(
    getMessageSelectionKey(savedMergedReply),
    selectedKey,
    'live presentation and merged canonical record share the same stable selection key',
  );
  assert.notEqual(
    getMessageSelectionKey(earlierInner),
    selectedKey,
    'inserting an earlier message at index 0 never shifts the selection target',
  );
  assert.equal('clearMessages' in api, false, 'dead clearMessages helper must stay removed');
});

test('useActivityTracking skips guest/unauthenticated sessions, clears timeout handle, and aborts in-flight ping on cleanup', async () => {
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const originalPolicy = get(policyStore);
  const originalUser = get(currentUserStore);
  const timers = new Map<number, () => void>();
  let nextTimerId = 0;
  const requests: Array<{ url: string; signal?: AbortSignal | null }> = [];
  let finishPing!: (response: Response) => void;

  try {
    globalThis.setTimeout = ((cb: () => void) => {
      const id = ++nextTimerId;
      timers.set(id, cb);
      return id as unknown as ReturnType<typeof setTimeout>;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
      timers.delete(Number(id));
    }) as typeof clearTimeout;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(input), signal: init?.signal });
      return new Promise<Response>(resolve => { finishPing = resolve; });
    }) as typeof fetch;

    const tracking = useActivityTracking();

    // Unauthenticated & guest sessions never schedule /api/activity-ping.
    policyStore.set(null);
    currentUserStore.set(null);
    tracking.signalActivity();
    assert.equal(timers.size, 0, 'unhydrated/unauthenticated sessions must not schedule activity pings');

    policyStore.set({ role: 'guest' } as SecurityPolicy);
    tracking.signalActivity();
    assert.equal(timers.size, 0, 'guest sessions must not schedule /api/activity-ping');

    // Authenticated owner schedules ping, clears timeout handle on fire, and aborts in-flight fetch on clearActivity().
    policyStore.set({ role: 'owner' } as SecurityPolicy);
    tracking.signalActivity();
    assert.equal(timers.size, 1);
    const [timerId, fire] = [...timers.entries()][0]!;
    timers.delete(timerId);
    fire();
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.url, '/api/activity-ping');
    assert.equal(requests[0]!.signal?.aborted, false);

    tracking.clearActivity();
    assert.equal(requests[0]!.signal?.aborted, true, 'clearActivity must abort in-flight /api/activity-ping on unmount');
    finishPing(new Response('{}', { status: 200 }));
    await new Promise(resolve => setImmediate(resolve));
  } finally {
    policyStore.set(originalPolicy);
    currentUserStore.set(originalUser);
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});
