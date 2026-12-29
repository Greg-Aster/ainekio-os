import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { compile } from 'svelte/compiler';
import { get, writable } from 'svelte/store';
import {
  coordinatorSnapshot,
  coordinatorConnection,
  coordinatorError,
  sleepStatusSnapshot,
  useWorkCoordinator,
} from '../stores/work-coordinator.js';
import {
  triggerManagerSnapshot,
  triggerManagerConnection,
  triggerManagerError,
  useTriggerManager,
  setTriggerAdmissionPaused,
  setActiveOperatorMode,
  patchTriggerConfig,
  type TriggerManagerSnapshot,
} from '../stores/trigger-manager.js';
import { policyStore, type SecurityPolicy } from '../../stores/security-policy.js';
import { useThinkingTrace } from './composables/useThinkingTrace.js';
import {
  agentCatalogSnapshot,
  agentCatalogConnection,
  agentCatalogError,
  monitorSnapshot,
  monitorConnection,
  monitorError,
  useAgentCatalog,
  useMonitorStream,
  registerCatalogAgent,
  unregisterCatalogAgent,
} from '../stores/agent-catalog.js';
import type { AgentCatalogSnapshot } from '../stores/agent-catalog.js';
import { readJsonSafe, apiEventSource } from './api-config.js';

test('thinking display uses task-supplied progress and reasoning reactively without opening another stream', () => {
  const original = globalThis.EventSource;
  globalThis.EventSource = class {
    constructor() { throw new Error('Thinking display must not open a subscription'); }
  } as unknown as typeof EventSource;
  try {
    const stagesCount = writable(0);
    const thinking = useThinkingTrace({ reasoningStagesCount: stagesCount });
    assert.equal('start' in thinking, false, 'dead start() method must stay removed');
    assert.equal('getTrace' in thinking, false, 'dead getTrace() method must stay removed');
    thinking.setActive(true);
    thinking.setTrace(['Task progress']);
    thinking.appendTrace('Task reasoning');
    assert.deepEqual(get(thinking.trace), ['Task progress', 'Task reasoning']);
    assert.equal(get(thinking.showIndicator), true);

    // Reactive dependency on reasoningStagesCount updates showIndicator immediately without touching active/trace.
    stagesCount.set(1);
    assert.equal(get(thinking.showIndicator), false, 'showIndicator hides reactively once reasoning stages exist');
    stagesCount.set(0);
    assert.equal(get(thinking.showIndicator), true, 'showIndicator restores reactively when reasoning stages clear');

    thinking.stop();
    assert.equal(get(thinking.active), false);
    assert.deepEqual(get(thinking.trace), []);
  } finally { globalThis.EventSource = original; }
});

function component(name: string) {
  const text = readFileSync(new URL(`../../components/${name}.svelte`, import.meta.url), 'utf8');
  const script = text.slice(text.indexOf('>', text.indexOf('<script')) + 1, text.indexOf('</script>'));
  return ts.createSourceFile(`${name}.ts`, script, ts.ScriptTarget.Latest, true);
}

test('Trigger Manager views release one shared subscription and their presentation clocks on every unmount', () => {
  for (const name of ['TriggerManagerDashboard', 'TriggerManagerSummary', 'TriggerManagerSettings']) {
    for (let cycle = 0; cycle < 2; cycle++) {
      let mounted!: () => unknown;
      let users = 0;
      const cleanup: (() => void)[] = [];
      const clocks = new Map<number, () => void>();
      const context = vm.createContext({
        $triggerManagerSnapshot: null, $triggerManagerConnection: 'connecting', $triggerManagerError: '',
        autonomyModeDefinition: () => ({ label: 'Reactive' }),
        onMount: (callback: typeof mounted) => { mounted = callback; },
        onDestroy: (callback: () => void) => cleanup.push(callback),
        useTriggerManager: () => { users++; return () => { users--; }; },
        setInterval: (callback: () => void, ms: number) => { assert.equal(ms, 1_000); clocks.set(1, callback); return 1; },
        clearInterval: (id: number) => clocks.delete(id),
      });
      const ast = component(name);
      run(ast.statements.filter(node => !ts.isImportDeclaration(node)).map(node => node.getText(ast)).join('\n'), context);
      const release = mounted();
      if (typeof release === 'function') cleanup.push(release as () => void);
      assert.equal(users, 1);
      assert.equal(clocks.size, name === 'TriggerManagerSettings' ? 0 : 1);
      for (const tick of clocks.values()) tick();
      assert.equal(users, 1, 'countdown ticks must not create another subscription');
      cleanup.forEach(close => close());
      assert.equal(users, 0, `${name} must release its subscription exactly once`);
      assert.equal(clocks.size, 0);
    }
  }
});

function bindComponentHelperImports(name: string, target: vm.Context) {
  const componentUrl = new URL(`../../components/${name}.svelte`, import.meta.url);
  const ast = component(name);
  const localRequire = createRequire(componentUrl);
  for (const node of ast.statements) {
    if (!ts.isImportDeclaration(node) || node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword) continue;
    const spec = (node.moduleSpecifier as ts.StringLiteral).text;
    if (!spec.startsWith('./chat-interface/') || spec.endsWith('.svelte')) continue;
    const mod = localRequire(spec);
    const bindings = node.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        if (!el.isTypeOnly) (target as Record<string, unknown>)[el.name.text] = mod[(el.propertyName ?? el.name).text];
      }
    }
  }
}

function functions(name: string, names: string[], target?: vm.Context) {
  if (target) bindComponentHelperImports(name, target);
  const ast = component(name);
  return ast.statements.filter(node => ts.isFunctionDeclaration(node) && names.includes(node.name!.text))
    .map(node => node.getText(ast)).join('\n');
}

function run(code: string, context: vm.Context) {
  vm.runInContext(ts.transpileModule(code, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, context);
}

function fixture() {
  const sources: Source[] = [];
  class Source {
    static CLOSED = 2;
    readyState = 0;
    onopen?: () => void;
    onmessage?: (event: { data: string }) => void;
    onerror?: (event: unknown) => void;
    constructor(readonly url: string) { sources.push(this); }
    close() { this.readyState = 2; }
    open() { this.readyState = 1; this.onopen?.(); }
    send(data: unknown) { this.onmessage?.({ data: JSON.stringify(data) }); }
  }
  return { sources, Source };
}

test('Catalog views share one monitor stream, gate reactively on isOwner, recover in place and handle CLOSED', async () => {
  const { sources, Source } = fixture();
  const original = { source: globalThis.EventSource, window: globalThis.window, fetch: globalThis.fetch, policy: get(policyStore) };
  const requests: string[] = [];
  const authEvents: CustomEvent[] = [];
  const browserWindow = new EventTarget() as Window & typeof globalThis;
  browserWindow.addEventListener('mh:api-auth-failure', event => authEvents.push(event as CustomEvent));
  let authStatus = 200;
  globalThis.EventSource = Source as unknown as typeof EventSource;
  globalThis.window = browserWindow;
  globalThis.fetch = async input => {
    requests.push(String(input));
    return new Response(JSON.stringify(authStatus === 401 ? { error: 'Unauthorized' } : { success: true, snapshot: {} }), { status: authStatus });
  };
  const releases: (() => void)[] = [];
  try {
    // Non-owner never opens /api/monitor/stream.
    policyStore.set({ role: 'guest' } as SecurityPolicy);
    const guestRelease = useAgentCatalog();
    assert.equal(sources.length, 0, 'non-owner must not open /api/monitor/stream');
    assert.equal(get(agentCatalogConnection), 'idle');
    guestRelease();

    // Unhydrated policy waits and auto-connects once isOwner hydrates to true.
    policyStore.set(null);
    const lateOwnerRelease = useAgentCatalog();
    releases.push(lateOwnerRelease);
    assert.equal(sources.length, 0, 'unhydrated policy waits before opening monitor stream');
    policyStore.set({ role: 'owner' } as SecurityPolicy);
    assert.equal(sources.length, 1, 'hydrating owner policy connects /api/monitor/stream automatically');
    sources[0].open();
    sources[0].send({ type: 'snapshot', catalog: { revision: 9, agents: [{ id: 'organizer' }] }, runningAgents: [], recentFailures: [], startableAgents: [], agentData: {} });
    assert.equal(get(agentCatalogSnapshot)?.revision, 9);
    assert.equal(get(monitorSnapshot)?.catalog.revision, 9);
    // Dropping isOwner to false immediately closes and clears snapshot/error.
    policyStore.set({ role: 'guest' } as SecurityPolicy);
    assert.equal(sources[0].readyState, Source.CLOSED);
    assert.equal(get(agentCatalogSnapshot), null);
    assert.equal(get(monitorSnapshot), null);
    assert.equal(get(agentCatalogError), null);
    assert.equal(get(agentCatalogConnection), 'idle');
    lateOwnerRelease();

    policyStore.set({ role: 'owner' } as SecurityPolicy);
    const baseCount = sources.length;
    for (let cycle = 0; cycle < 2; cycle++) {
      const dashboard = useAgentCatalog();
      const settings = useAgentCatalog();
      const monitor = useMonitorStream();
      releases.push(dashboard, settings, monitor);
      const source = sources.at(-1)!;
      assert.equal(source?.url, '/api/monitor/stream');
      assert.equal(sources.filter(item => item.readyState !== Source.CLOSED).length, 1);
      assert.equal(get(agentCatalogConnection), 'loading');
      source.open();
      source.send({ type: 'error', error: 'Catalog source is unavailable' });
      assert.equal(get(agentCatalogError), 'Catalog source is unavailable');
      assert.equal(get(agentCatalogSnapshot), null);
      const catalog = { revision: cycle + 1, agents: [{ id: 'organizer' }] } as AgentCatalogSnapshot;
      source.send({ type: 'snapshot', catalog, runningAgents: [], recentFailures: [], startableAgents: [], agentData: {} });
      assert.deepEqual(get(agentCatalogSnapshot), catalog);
      assert.equal(get(agentCatalogConnection), 'ready');
      assert.equal(get(agentCatalogError), null);
      source.onerror?.({});
      assert.equal(get(agentCatalogConnection), 'reconnecting');
      assert.deepEqual(get(agentCatalogSnapshot), catalog, 'reconnect retains the last received inventory');
      source.open();
      source.send({ type: 'snapshot', catalog: { ...catalog, revision: cycle + 2 }, runningAgents: [], recentFailures: [], startableAgents: [], agentData: {} });
      assert.equal(get(agentCatalogSnapshot)?.revision, cycle + 2);
      assert.equal(sources.length, baseCount + cycle + 1, 'the browser reconnects its existing EventSource');
      dashboard(); dashboard();
      assert.notEqual(source.readyState, Source.CLOSED, 'Settings and Monitor still need the subscription');
      settings();
      assert.notEqual(source.readyState, Source.CLOSED, 'Monitor still needs the subscription');
      monitor();
      assert.equal(source.readyState, Source.CLOSED);
      assert.equal(get(agentCatalogConnection), 'idle');
      assert.equal(get(agentCatalogSnapshot), null);
      assert.equal(get(monitorSnapshot), null);
      assert.equal(get(agentCatalogError), null);
    }
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, [], 'live Catalog views must not poll or perform a second initial read');

    // Permanent EventSource.CLOSED detaches singleton, transitions to error, probes /api/auth/me once, and allows reconnect.
    authStatus = 401;
    const closedRelease = useAgentCatalog();
    releases.push(closedRelease);
    const dying = sources.at(-1)!;
    dying.readyState = Source.CLOSED;
    dying.onerror?.({});
    assert.equal(dying.onopen, null);
    assert.equal(dying.onmessage, null);
    assert.equal(dying.onerror, null);
    assert.equal(get(agentCatalogConnection), 'error', 'CLOSED stream must exit reconnecting into error');
    assert.ok(get(agentCatalogError), 'CLOSED stream sets clear error message');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, ['/api/auth/me']);
    assert.equal(authEvents.length, 1, '401 auth probe dispatches mh:api-auth-failure for AuthGate');
    // Subsequent consumer can open a fresh stream after re-login/unlock.
    const reconnected = useAgentCatalog();
    releases.push(reconnected);
    assert.equal(sources.length, baseCount + 4, 'detached CLOSED singleton allows fresh reconnect');
    reconnected();
    closedRelease();
  } finally {
    releases.forEach(release => release());
    policyStore.set(original.policy);
    globalThis.EventSource = original.source;
    globalThis.window = original.window;
    globalThis.fetch = original.fetch;
  }
});

test('apiEventSource throw does not leak refcount in work-coordinator or agent-catalog', () => {
  const { sources, Source } = fixture();
  const original = { source: globalThis.EventSource, window: globalThis.window, policy: get(policyStore) };
  let shouldThrow = true;
  globalThis.EventSource = class extends Source {
    constructor(url: string) {
      if (shouldThrow) throw new Error('EventSource blocked');
      super(url);
    }
  } as unknown as typeof EventSource;
  globalThis.window = {} as Window & typeof globalThis;
  policyStore.set({ role: 'owner' } as SecurityPolicy);
  try {
    assert.throws(() => useWorkCoordinator(), /EventSource blocked/);
    assert.throws(() => useAgentCatalog(), /EventSource blocked/);
    shouldThrow = false;
    const relWork = useWorkCoordinator();
    const relCat = useAgentCatalog();
    assert.equal(sources.length, 2);
    relWork();
    relCat();
    assert.equal(sources[0].readyState, Source.CLOSED, 'work-coordinator releases cleanly with no leaked refcount');
    assert.equal(sources[1].readyState, Source.CLOSED, 'agent-catalog releases cleanly with no leaked refcount');
  } finally {
    policyStore.set(original.policy);
    globalThis.EventSource = original.source;
    globalThis.window = original.window;
  }
});

test('Catalog registration uses its existing API while committed stream events own the displayed inventory', async () => {
  const { sources, Source } = fixture();
  const original = { source: globalThis.EventSource, window: globalThis.window, fetch: globalThis.fetch, policy: get(policyStore) };
  const requests: Array<{ url: string; body: unknown }> = [];
  let failed = false;
  globalThis.EventSource = Source as unknown as typeof EventSource;
  globalThis.window = new EventTarget() as unknown as Window & typeof globalThis;
  globalThis.fetch = async (input, options) => {
    requests.push({ url: String(input), body: JSON.parse(String(options?.body)) });
    return new Response(JSON.stringify(failed ? { success: false, error: 'Registration is not permitted' }
      : { success: true, snapshot: { revision: 2, agents: [] } }), { status: failed ? 403 : 200 });
  };
  policyStore.set({ role: 'owner' } as SecurityPolicy);
  const release = useAgentCatalog();
  try {
    const source = sources[0];
    source.send({ type: 'snapshot', catalog: { revision: 1, agents: [] } });
    await registerCatalogAgent('organizer');
    await unregisterCatalogAgent('organizer');
    assert.deepEqual(requests, ['register', 'unregister'].map(action => ({
      url: '/api/agent-catalog/control', body: { action, agentId: 'organizer' },
    })));
    assert.equal(get(agentCatalogSnapshot)?.revision, 1, 'HTTP acknowledgement does not compete with the live snapshot');
    source.send({ type: 'snapshot', catalog: { revision: 2, agents: [] } });
    assert.equal(get(agentCatalogSnapshot)?.revision, 2);
    failed = true;
    await assert.rejects(registerCatalogAgent('organizer'), /Registration is not permitted/);
    assert.equal(get(agentCatalogSnapshot)?.revision, 2, 'failed registration cannot invent a new inventory');
  } finally {
    release();
    policyStore.set(original.policy);
    globalThis.EventSource = original.source;
    globalThis.window = original.window;
    globalThis.fetch = original.fetch;
  }
});

test('Queue and Trigger Manager share one stream, reconnect in place and release only their own consumers', () => {
  const { sources, Source } = fixture();
  const background = Array.from({ length: 12 }, (_, i) => new Source(`/existing-${i}`));
  const oldSource = globalThis.EventSource;
  const oldWindow = globalThis.window;
  const oldPolicy = get(policyStore);
  globalThis.EventSource = Source as unknown as typeof EventSource;
  globalThis.window = {} as Window & typeof globalThis;
  policyStore.set({ role: 'owner' } as SecurityPolicy);
  const releases: (() => void)[] = [];
  try {
    // Start in either order, as Queue and the persistent autonomy controls do.
    for (const triggerFirst of [false, true]) {
      const first = triggerFirst ? useTriggerManager() : useWorkCoordinator();
      const second = triggerFirst ? useWorkCoordinator() : useTriggerManager();
      const anotherTrigger = useTriggerManager();
      releases.push(first, second, anotherTrigger);
      const queue = sources.at(-1)!;
      assert.equal(queue.url, '/api/queue-stream');
      assert.equal(sources.filter(source => source.readyState !== 2).length, 13);
      queue.open();
      queue.send({ type: 'snapshot', snapshot: { tasks: [{ id: 'work' }], triggerManager: { lifecycle: 'running' } } });
      assert.equal(get(coordinatorSnapshot)?.tasks[0].id, 'work');
      assert.equal(get(triggerManagerSnapshot)?.lifecycle, 'running');
      assert.equal(get(triggerManagerConnection), 'live');
      const count = sources.length;
      queue.onerror?.({});
      assert.equal(get(coordinatorConnection), 'reconnecting');
      assert.equal(get(triggerManagerConnection), 'reconnecting');
      queue.open();
      assert.equal(sources.length, count, 'native reconnect must not allocate another source');
      queue.send({ type: 'trigger-state', snapshot: { tasks: [], triggerManager: { lifecycle: 'paused' } } });
      assert.equal(get(triggerManagerSnapshot)?.lifecycle, 'paused');
      queue.send({ type: 'error', error: 'Coordinator unavailable' });
      assert.equal(get(coordinatorError), 'Coordinator unavailable');
      assert.equal(get(triggerManagerError), 'Coordinator unavailable');
      queue.send({ type: 'reconcile', snapshot: { tasks: [], triggerManager: { lifecycle: 'running' } } });
      assert.equal(get(coordinatorError), '');
      assert.equal(get(triggerManagerError), '');
      first(); first(); second();
      assert.notEqual(queue.readyState, 2, 'the other Trigger Manager consumer still needs this stream');
      anotherTrigger();
      assert.equal(queue.readyState, 2);
      assert.equal(get(coordinatorConnection), 'idle');
      assert.equal(get(coordinatorSnapshot), null);
      assert.equal(get(triggerManagerSnapshot), null);
      assert.ok(background.every(source => source.readyState !== 2));
    }
    policyStore.set({ role: 'guest' } as SecurityPolicy);
    const count = sources.length;
    useTriggerManager()();
    assert.equal(sources.length, count, 'non-owner trigger controls do not subscribe');

    policyStore.set(null);
    const pendingOwnerRelease = useTriggerManager();
    releases.push(pendingOwnerRelease);
    assert.equal(sources.length, count, 'unhydrated policy waits before opening coordinator stream');
    policyStore.set({ role: 'owner' } as SecurityPolicy);
    const lateQueue = sources.at(-1)!;
    assert.equal(sources.length, count + 1, 'resolving owner policy attaches shared coordinator stream');
    lateQueue.open();
    lateQueue.send({ type: 'snapshot', snapshot: { tasks: [], triggerManager: { lifecycle: 'running', autonomyMode: 'full' } } });
    assert.equal(get(triggerManagerSnapshot)?.autonomyMode, 'full');
    pendingOwnerRelease();
    assert.equal(lateQueue.readyState, 2);
    assert.equal(lateQueue.onopen, null);
    assert.equal(lateQueue.onmessage, null);
    assert.equal(lateQueue.onerror, null);
  } finally {
    releases.forEach(release => release());
    policyStore.set(oldPolicy);
    globalThis.EventSource = oldSource;
    globalThis.window = oldWindow;
  }
});

test('work-coordinator handles permanent EventSource.CLOSED cleanly and trigger-manager preserves monotonic order and clears errors on detach', async () => {
  const { sources, Source } = fixture();
  const original = { source: globalThis.EventSource, window: globalThis.window, fetch: globalThis.fetch, policy: get(policyStore) };
  const requests: Array<{ url: string; method: string }> = [];
  const authEvents: CustomEvent[] = [];
  const browserWindow = new EventTarget() as Window & typeof globalThis;
  browserWindow.addEventListener('mh:api-auth-failure', event => authEvents.push(event as CustomEvent));
  let finishControl!: (response: Response) => void;
  let finishMode!: (response: Response) => void;
  let finishPatch!: (response: Response) => void;
  globalThis.EventSource = Source as unknown as typeof EventSource;
  globalThis.window = browserWindow;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method || 'GET';
    requests.push({ url, method });
    if (url === '/api/auth/me') return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 401 });
    if (url === '/api/trigger-manager/control') return new Promise(resolve => { finishControl = resolve; });
    if (url === '/api/active-operator/control') return new Promise(resolve => { finishMode = resolve; });
    if (url === '/api/trigger-manager/config') return new Promise(resolve => { finishPatch = resolve; });
    throw new Error(`Unexpected fetch ${method} ${url}`);
  };
  policyStore.set({ role: 'owner' } as SecurityPolicy);
  const releases: (() => void)[] = [];
  const makeTriggerSnapshot = (overrides: Partial<TriggerManagerSnapshot>): TriggerManagerSnapshot => ({
    lifecycle: 'running',
    running: true,
    admissionPaused: false,
    admissionEnabled: true,
    autonomyMode: 'semi',
    serverTime: '2026-11-05T12:00:00Z',
    timezone: 'UTC',
    config: { scope: 'system', runtimeRevision: 10 },
    globalSettings: { pauseAll: false, timezone: 'UTC' },
    triggers: [],
    recentAdmissions: [],
    healthFindings: [],
    ...overrides,
  });
  try {
    const relTrigger = useTriggerManager();
    releases.push(relTrigger);
    const queue = sources[0];
    queue.open();
    queue.send({ type: 'snapshot', snapshot: { tasks: [], triggerManager: makeTriggerSnapshot({}) } });

    // 1. setActiveOperatorMode does NOT call GET /api/trigger-manager while /api/queue-stream is live.
    const modeChange = setActiveOperatorMode('full');
    finishMode(Response.json({ success: true }));
    await modeChange;
    assert.deepEqual(requests, [{ url: '/api/active-operator/control', method: 'POST' }],
      'live /api/queue-stream must prevent racing GET /api/trigger-manager');

    // 2. Out-of-order HTTP snapshot never clobbers a newer SSE snapshot.
    const patchPromise = patchTriggerConfig({ globalSettings: { timezone: 'America/New_York' } });
    queue.send({
      type: 'trigger-state',
      snapshot: {
        tasks: [],
        triggerManager: makeTriggerSnapshot({
          timezone: 'Europe/London',
          serverTime: '2026-11-05T12:05:00Z',
          config: { scope: 'system', runtimeRevision: 12 },
        }),
      },
    });
    finishPatch(Response.json({
      success: true,
      snapshot: makeTriggerSnapshot({
        timezone: 'America/New_York',
        serverTime: '2026-11-05T12:01:00Z',
        config: { scope: 'system', runtimeRevision: 11 },
      }),
    }));
    await patchPromise;
    assert.equal(get(triggerManagerSnapshot)?.timezone, 'Europe/London', 'older HTTP snapshot must not clobber newer SSE snapshot');

    // 3. Failed optimistic pause must not roll back over a newer SSE snapshot that arrived in flight.
    const failedPause = setTriggerAdmissionPaused(true);
    assert.equal(get(triggerManagerSnapshot)?.admissionPaused, true);
    queue.send({
      type: 'trigger-state',
      snapshot: {
        tasks: [],
        triggerManager: makeTriggerSnapshot({
          autonomyMode: 'reactive',
          admissionPaused: false,
          admissionEnabled: false,
          serverTime: '2026-11-05T12:06:00Z',
          config: { scope: 'system', runtimeRevision: 13 },
        }),
      },
    });
    finishControl(Response.json({ success: false, error: 'Pause rejected' }, { status: 500 }));
    await assert.rejects(failedPause, /Pause rejected/);
    assert.equal(get(triggerManagerSnapshot)?.autonomyMode, 'reactive', 'rollback must not clobber newer SSE snapshot');
    assert.equal(get(triggerManagerSnapshot)?.config.runtimeRevision, 13);

    // 4. Permanent EventSource.CLOSED detaches singleton, transitions to error, probes /api/auth/me once, and allows reconnect.
    queue.readyState = Source.CLOSED;
    queue.onerror?.({});
    assert.equal(queue.onopen, null);
    assert.equal(queue.onmessage, null);
    assert.equal(queue.onerror, null);
    assert.equal(get(coordinatorConnection), 'error');
    assert.ok(get(coordinatorError));
    assert.equal(get(triggerManagerError), get(coordinatorError));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests.filter(r => r.url === '/api/auth/me').length, 1);
    assert.equal(authEvents.length, 1);

    // 5. Dropping isOwner clears triggerManagerError and snapshot on detach.
    policyStore.set({ role: 'guest' } as SecurityPolicy);
    assert.equal(get(triggerManagerSnapshot), null);
    assert.equal(get(triggerManagerError), '');

    // 6. Reconnecting via new consumer after CLOSED opens a fresh stream.
    const relWork = useWorkCoordinator();
    releases.push(relWork);
    assert.equal(sources.length, 2, 'new consumer reconnects cleanly after permanent CLOSED');
    relWork();
    relTrigger();
  } finally {
    releases.forEach(release => release());
    policyStore.set(original.policy);
    globalThis.EventSource = original.source;
    globalThis.window = original.window;
    globalThis.fetch = original.fetch;
  }
});

test('buffer reconnect and teardown preserve speech and Queue; network errors do not allocate duplicates', () => {
  const { sources, Source } = fixture();
  const queue = new Source('/api/queue-stream');
  const context = vm.createContext({ EventSource: Source, console: { log() {}, error() {} },
    apiEventSource: (path: string) => new Source(path),
    document: { hidden: false }, selectedViews: new Set(['conversation', 'inner', 'system']),
    bufferStream: null, bufferStreamDisconnected: false, bufferStreamError: '', bufferAuthProbeInFlight: false,
    isComponentMounted: true, $isOwner: true, $policyStore: { role: 'owner' }, $currentUserStore: { role: 'owner' },
    messages: { update(fn: (value: unknown[]) => unknown[]) { fn([]); } },
    messagesApi: { pushMessage() {} },
    replaceBufferSlice: (_msgs: unknown[], _mode: string, messages: unknown[]) => messages,
    queueStream: null, consumerId: 'fixture',
  });
  run(functions('TTSQueueConsumer', ['connectQueueStream']), context);
  context.connectQueueStream();
  const speech = sources.at(-1)!;
  context.connectQueueStream();
  assert.equal(sources.length, 2, 'speech connects once');
  run(functions('ChatInterface', ['isGuestOrAnonymousSession', 'detachEventSource', 'probeSessionAfterBufferClose', 'connectMultipleBufferStreams', 'disconnectAllBufferStreams'], context), context);
  context.connectMultipleBufferStreams();
  assert.equal(sources.filter(source => source.readyState !== 2).length, 3);
  const firstBuffers = sources.slice(2);
  assert.equal(firstBuffers[0].url, '/api/buffer-stream?mode=conversation,inner,system,robot');
  for (const source of firstBuffers) source.onerror?.({});
  assert.equal(sources.length, 3, 'native EventSource reconnection keeps the same objects');
  context.connectMultipleBufferStreams();
  assert.ok(firstBuffers.every(source => source.readyState === 2));
  assert.ok(firstBuffers.every(source => source.onopen === null && source.onmessage === null && source.onerror === null),
    'disconnectAllBufferStreams detaches all handlers before closing');
  assert.equal(sources.filter(source => source.readyState !== 2).length, 3);
  context.disconnectAllBufferStreams();
  assert.deepEqual(sources.filter(source => source.readyState !== 2), [queue, speech]);
});

test('speech queue releases audio unlock listeners even when an admitted attempt finishes after teardown', async () => {
  for (const stage of ['unlock', 'delivery'] as const) {
    const sources: { closed: boolean; onmessage?: (event: { data: string }) => void }[] = [];
    const deliveries: unknown[] = [];
    const interrupted: string[] = [];
    const timers = new Set<number>();
    let mounted!: () => void, destroyed!: () => void;
    let unlockCalls = 0, cleanupCalls = 0;
    let finishUnlock!: (value: boolean) => void;
    let finishDelivery!: (response: Response) => void;
    const browser = Object.assign(new EventTarget(), {
      setInterval() { timers.add(1); return 1; }, clearInterval(id: number) { timers.delete(id); },
    });
    const ast = component('TTSQueueConsumer');
    const context = vm.createContext({ window: browser, crypto: { randomUUID: () => 'fixture' },
      console: { log() {}, warn() {}, error() {} }, readAssistantSpeechEnabled: () => true, normalizeTextForSpeech: (s: string) => s,
      onMount(callback: typeof mounted) { mounted = callback; }, onDestroy(callback: typeof destroyed) { destroyed = callback; },
      useTTS: () => ({ ensureAudioUnlocked() {
        if (++unlockCalls === 1) return Promise.resolve(true);
        return stage === 'unlock' ? new Promise<boolean>(resolve => { finishUnlock = resolve; }) : Promise.resolve(false);
      }, cleanup() { cleanupCalls++; }, speak() { assert.fail('blocked speech must not play'); },
      interruptPlaybackRequest(id: string) { interrupted.push(id); } }),
      apiEventSource() { const source = { closed: false, close() { this.closed = true; } }; sources.push(source); return source; },
      apiFetch: async (_url: string, init: RequestInit) => {
        deliveries.push(JSON.parse(String(init.body)));
        return stage === 'delivery' ? new Promise<Response>(resolve => { finishDelivery = resolve; }) : Response.json({});
      },
    });
    run(ast.statements.filter(node => !ts.isImportDeclaration(node)).map(node => node.getText(ast)).join('\n'), context);
    mounted(); await new Promise(resolve => setImmediate(resolve));
    assert.equal(sources.length, 1);
    assert.equal(getEventListeners(browser, 'pointerdown').length, 0);
    const pending = context.playAdmittedItem({ id: 'queued-item', text: 'Complete admitted speech.', leaseToken: 'original-lease', generation: 0 });
    if (stage === 'delivery') await new Promise(resolve => setImmediate(resolve));
    sources[0].onmessage?.({ data: JSON.stringify({ type: 'interrupt', generation: 1 }) });
    assert.deepEqual(interrupted, ['queued-item']);
    destroyed();
    assert.equal(getEventListeners(browser, 'pointerdown').length + getEventListeners(browser, 'keydown').length, 0);
    if (stage === 'unlock') finishUnlock(false);
    else finishDelivery(Response.json({}));
    await pending;
    assert.deepEqual(deliveries, [{ itemId: 'queued-item', leaseToken: 'original-lease', action: 'retry' }], 'the original lease is released for redelivery, never acknowledged as completed');
    assert.equal(getEventListeners(browser, 'pointerdown').length + getEventListeners(browser, 'keydown').length, 0, `${stage} completion must not rearm destroyed listeners`);
    assert.equal(timers.size, 0);
    assert.equal(cleanupCalls, 1);
    assert.equal(sources[0].closed, true);
    assert.equal(vm.runInContext('queueInterruptedDeliveries.size', context), 0, 'finished deferred attempts release their temporary interruption marker');
  }
});

test('Active Operator mounts share coordinator observation and never start status polling', () => {
  const { sources, Source } = fixture();
  const originalSource = globalThis.EventSource;
  const originalWindow = globalThis.window;
  globalThis.EventSource = Source as unknown as typeof EventSource;
  globalThis.window = {} as Window & typeof globalThis;
  const releases: (() => void)[] = [];
  const mount = (name: string) => {
    const source = component(name);
    const statements = source.statements.filter(node => !ts.isImportDeclaration(node));
    // Svelte initializes declarations before running reactive statements.
    const code = [...statements.filter(node => !ts.isLabeledStatement(node)),
      ...statements.filter(node => ts.isLabeledStatement(node))].map(node => node.getText(source)).join('\n');
    const context = vm.createContext({
      $coordinatorSnapshot: get(coordinatorSnapshot), $coordinatorError: '', $coordinatorConnection: 'idle',
      $isOwner: true,
      AUTONOMY_MODES: [], useWorkCoordinator,
      onMount: (start: () => () => void) => releases.push(start()), onDestroy: () => {},
      setInterval: () => { throw new Error('Active Operator must not poll status'); },
      apiFetch: () => { throw new Error('Mounting Active Operator must not fetch separate status/config copies'); },
    });
    run(code, context);
  };
  try {
    mount('ActiveOperatorDashboard');
    mount('ActiveOperatorSettings');
    assert.equal(sources.length, 1);
    const source = sources[0];
    source.open();
    source.send({ type: 'snapshot', snapshot: { activeOperator: { mode: 'semi', operations: [] } } });
    assert.equal(get(coordinatorSnapshot)?.activeOperator?.mode, 'semi');
    source.onerror?.({});
    assert.equal(get(coordinatorConnection), 'reconnecting');
    source.open();
    source.send({ type: 'operator-state', snapshot: { activeOperator: { mode: 'reactive', operations: [] } } });
    assert.equal(get(coordinatorSnapshot)?.activeOperator?.mode, 'reactive');
    assert.equal(sources.length, 1, 'native reconnection keeps the shared connection');
    releases.shift()!();
    assert.notEqual(source.readyState, 2, 'the settings view still owns its subscription');
    releases.shift()!();
    assert.equal(source.readyState, 2);
    assert.equal(get(coordinatorSnapshot), null);
    mount('ActiveOperatorDashboard');
    assert.equal(sources.length, 2, 'reopening starts one fresh subscription');
  } finally {
    for (const release of releases) release();
    globalThis.EventSource = originalSource;
    globalThis.window = originalWindow;
  }
});

function monitorFixture(fetcher: (url: string, options?: RequestInit) => Promise<Response>) {
  const { sources, Source } = fixture();
  const original = { source: globalThis.EventSource, window: globalThis.window, policy: get(policyStore) };
  globalThis.EventSource = Source as unknown as typeof EventSource;
  globalThis.window = new EventTarget() as unknown as Window & typeof globalThis;
  policyStore.set({ role: 'owner' } as SecurityPolicy);
  const ast = component('AgentMonitor');
  const statements = ast.statements.filter(node => !ts.isImportDeclaration(node));
  let start!: () => unknown;
  const cleanup: (() => void)[] = [];
  const requests: { url: string; options?: RequestInit }[] = [];
  const timers = new Map<number, { callback: () => void; ms: number }>();
  let timerId = 0;
  const context = vm.createContext({ AbortController, DOMException, Error, Number, Set, JSON, Object, Array, console,
    monitorSnapshot, monitorConnection, monitorError, useMonitorStream,
    isOwner: writable(true), $isOwner: true, readJsonSafe,
    apiFetch: (url: string, options?: RequestInit) => { requests.push({ url, options }); return fetcher(url, options); },
    onMount: (callback: typeof start) => { start = callback; }, onDestroy: (callback: () => void) => cleanup.push(callback),
    setTimeout: (callback: () => void, ms: number) => { timers.set(++timerId, { callback, ms }); return timerId; },
    clearTimeout: (id: number) => timers.delete(id),
  });
  run([...statements.filter(node => !ts.isLabeledStatement(node)), ...statements.filter(ts.isLabeledStatement)]
    .map(node => node.getText(ast)).join('\n'), context);
  let restored = false;
  const unmountOnly = () => { cleanup.splice(0).forEach(release => release()); };
  const dispose = () => {
    unmountOnly();
    if (restored) return;
    restored = true;
    policyStore.set(original.policy);
    globalThis.EventSource = original.source;
    globalThis.window = original.window;
  };
  return { sources, requests, timers, set: (key: string, value: unknown) => { context[key] = value; },
    read: (expression: string) => vm.runInContext(expression, context),
    mount() { const result = start(); if (typeof result === 'function') cleanup.push(result as () => void); },
    unmount: unmountOnly,
    dispose };
}

function monitorPayload(value = 'ws://old') {
  return { runningAgents: [], recentFailures: [], startableAgents: [], catalog: { agents: [{ id: 'environment-bridge', serviceRegistered: true }] }, agentData: {
    'environment-bridge': { agentId: 'environment-bridge', displayName: 'Environment Bridge', kind: 'connection',
      lifecycle: 'stopped', readiness: 'not-ready', dependencyHealth: 'configured', errors: [],
      variables: [
        { key: 'adapterUrl', label: 'Gateway URL', type: 'url', writable: true, applyMode: 'restart', value },
        { key: 'port', label: 'Port', type: 'port', writable: true, applyMode: 'restart', value: 8765 },
      ] },
  } };
}
const monitorResponse = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });

test('Monitor variables follow received values until edited, avoid blank-to-zero number coercion and release committed drafts safely', async () => {
  let finish!: (response: Response) => void;
  const ui = monitorFixture(async () => new Promise(resolve => { finish = resolve; }));
  try {
    const apply = (value: string) => { ui.set('payload', monitorPayload(value)); ui.read('applyPayload(payload)'); };
    const value = () => ui.read("draftValue('environment-bridge', agentData['environment-bridge'].variables[0])");
    apply('ws://old'); apply('ws://external'); assert.equal(value(), 'ws://external');
    assert.equal(ui.read("parseVariableInput(agentData['environment-bridge'].variables[1], '')"), '', 'clearing a number/port input must not coerce to 0');
    assert.equal(ui.read("parseVariableInput(agentData['environment-bridge'].variables[1], '9001')"), 9001);
    ui.read("setDraftValue('environment-bridge', agentData['environment-bridge'].variables[1], '')");
    await ui.read("saveVariable(agentData['environment-bridge'], agentData['environment-bridge'].variables[1])");
    assert.equal(ui.requests.length, 0, 'blank number draft must not submit');
    assert.match(ui.read('feedback.text'), /valid number/i);

    ui.read("setDraftValue('environment-bridge', agentData['environment-bridge'].variables[0], '  ws://submitted  ')");
    const saving = ui.read("saveVariable(agentData['environment-bridge'], agentData['environment-bridge'].variables[0])");
    finish(monitorResponse({ success: true, agentData: monitorPayload('ws://submitted').agentData['environment-bridge'] }));
    await saving; assert.equal(value(), 'ws://submitted', 'display the backend-normalized committed value');
    apply('ws://later'); assert.equal(value(), 'ws://later');
    ui.read("setDraftValue('environment-bridge', agentData['environment-bridge'].variables[0], 'ws://saving')");
    const second = ui.read("saveVariable(agentData['environment-bridge'], agentData['environment-bridge'].variables[0])");
    ui.read("setDraftValue('environment-bridge', agentData['environment-bridge'].variables[0], 'ws://new-draft')");
    finish(monitorResponse({ success: true, agentData: monitorPayload('ws://saving').agentData['environment-bridge'] }));
    await second; assert.equal(value(), 'ws://new-draft');
  } finally {
    ui.dispose();
  }
});

test('Monitor save acknowledgements cannot replace a newer stream panel and failed saves retain the draft', async () => {
  let finish!: (response: Response) => void;
  const ui = monitorFixture(async () => new Promise(resolve => { finish = resolve; }));
  try {
    ui.set('payload', monitorPayload()); ui.read('applyPayload(payload)');
    ui.read("setDraftValue('environment-bridge', agentData['environment-bridge'].variables[0], 'ws://submitted')");
    const saving = ui.read("saveVariable(agentData['environment-bridge'], agentData['environment-bridge'].variables[0])");
    ui.set('payload', monitorPayload('ws://newer')); ui.read('applyPayload(payload)');
    finish(monitorResponse({ success: true, agentData: monitorPayload('ws://submitted').agentData['environment-bridge'] }));
    await saving;
    assert.equal(ui.read("agentData['environment-bridge'].variables[0].value"), 'ws://newer');
    ui.read("setDraftValue('environment-bridge', agentData['environment-bridge'].variables[0], 'ws://unsaved')");
    const failed = ui.read("saveVariable(agentData['environment-bridge'], agentData['environment-bridge'].variables[0])");
    finish(monitorResponse({ error: 'Write failed' }, 500)); await failed;
    assert.equal(ui.read("draftValue('environment-bridge', agentData['environment-bridge'].variables[0])"), 'ws://unsaved');
    assert.equal(ui.read('feedback.text'), 'Write failed');
  } finally {
    ui.dispose();
  }
});

test('Monitor shares the single /api/monitor/stream with Catalog without initial, reconnect or post-action GETs', async () => {
  const ui = monitorFixture(async (_url, options) => options?.method === 'POST'
    ? monitorResponse({ success: true, taskId: 'fixture-task', message: 'Control accepted' })
    : monitorResponse({ error: 'Read unavailable' }, 500));
  const releaseCatalog = useAgentCatalog();
  try {
    ui.mount(); assert.equal(ui.sources.length, 1, 'AgentMonitor and AgentCatalog share one EventSource');
    assert.equal(ui.requests.length, 0);
    ui.sources[0].open(); ui.sources[0].send({ type: 'snapshot', ...monitorPayload() });
    ui.sources[0].onerror?.({}); assert.equal(ui.requests.length, 0);
    await ui.read("runAgent('organizer')");
    assert.match(ui.read('feedback.text'), /queued as fixture-task/);
    await ui.read("controlAgent('clear-failure', 'organizer')");
    await ui.read('restartBootAgents()');
    assert.ok(ui.requests.every(request => request.options?.method === 'POST'));
    assert.equal(ui.timers.size, 0, 'no arbitrary request cutoff or feedback expiry');
    ui.unmount();
    assert.notEqual(ui.sources[0].readyState, 2, 'Catalog still owns its shared subscription');
    releaseCatalog();
    assert.equal(ui.sources[0].readyState, 2);
  } finally {
    releaseCatalog();
    ui.dispose();
  }
});

test('Monitor manual refresh cannot overwrite newer stream state and navigation releases pending reads and callbacks', async () => {
  for (let cycle = 0; cycle < 2; cycle++) {
    let finish!: (response: Response) => void;
    const ui = monitorFixture(async () => new Promise(resolve => { finish = resolve; }));
    try {
      ui.mount(); const source = ui.sources[0]; source.open();
      const read = ui.read('refreshNow()');
      source.send({ type: 'snapshot', ...monitorPayload('ws://current') });
      assert.equal(ui.requests[0].options?.signal?.aborted, true);
      finish(monitorResponse(monitorPayload('ws://obsolete'))); await read;
      assert.equal(ui.read("agentData['environment-bridge'].variables[0].value"), 'ws://current');
      const pending = ui.read('refreshNow()'); ui.unmount();
      assert.equal(ui.requests[1].options?.signal?.aborted, true);
      assert.equal(source.readyState, 2); assert.equal(source.onmessage, null); assert.equal(source.onerror, null);
      finish(monitorResponse(monitorPayload('ws://late'))); await pending;
      assert.equal(ui.read("agentData['environment-bridge'].variables[0].value"), 'ws://current');
    } finally {
      ui.dispose();
    }
  }
});

test('Monitor body connection saves settings, reports exact partial-save failure and guards unmount/abort', async () => {
  let failOnKey = '';
  let finishPending!: (response: Response) => void;
  let holdNext = false;
  const ui = monitorFixture(async (url, options) => {
    if (holdNext) {
      holdNext = false;
      return new Promise(resolve => { finishPending = resolve; });
    }
    const body = options?.body ? JSON.parse(String(options.body)) : {};
    if (url === '/api/monitor/agent-variable' && failOnKey && body.key === failOnKey) {
      return monitorResponse({ error: 'Setting write failed' }, 500);
    }
    return monitorResponse({ success: true, taskId: 'fixture-task' });
  });
  try {
    await ui.read("connectBody('environment-bridge', { adapterUrl: 'ws://127.0.0.1:8790/environment', mdnsDiscovery: true })");
    assert.deepEqual(ui.requests.map(request => request.url), ['/api/monitor/agent-variable', '/api/monitor/agent-variable', '/api/agents/run']);
    ui.read("runningAgents = [{ name: 'environment-bridge' }]");
    await ui.read("connectBody('environment-bridge', { mdnsDiscovery: false })");
    assert.deepEqual(JSON.parse(String(ui.requests.at(-1)?.options?.body)), { action: 'restart', agent: 'environment-bridge' });

    // Partial save failure on second key reports saved first key and failed second key without requesting a switch.
    const before = ui.requests.length;
    failOnKey = 'additionalEndpoints';
    await ui.read("connectBody('environment-bridge', { adapterUrl: 'ws://127.0.0.1:8790/environment', additionalEndpoints: 'ws://10.77.42.2:8790/environment' })");
    assert.equal(ui.requests.length, before + 2, 'partial settings failure must stop before requesting a connection switch');
    assert.match(ui.read('feedback.text'), /no connection switch requested/);
    assert.match(ui.read('feedback.text'), /Saved adapterUrl before failing on additionalEndpoints/);

    // Unmount aborts in-flight connectBody cleanly.
    failOnKey = '';
    holdNext = true;
    ui.mount();
    const pendingConnect = ui.read("connectBody('environment-bridge', { adapterUrl: 'ws://127.0.0.1:8790/environment', mdnsDiscovery: true })");
    assert.equal(ui.requests.at(-1)?.options?.signal?.aborted, false);
    ui.unmount();
    assert.equal(ui.requests.at(-1)?.options?.signal?.aborted, true);
    finishPending(monitorResponse({ success: true }));
    await pendingConnect;
  } finally {
    ui.dispose();
  }
});

test('Monitor exposes malformed acknowledgements via readJsonSafe and stream read failures without fabricating success', async () => {
  const ui = monitorFixture(async () => new Response('{malformed', { status: 200 }));
  try {
    ui.mount(); const source = ui.sources[0]; source.open();
    source.send({ type: 'error', error: 'Monitor source unavailable' });
    assert.equal(ui.read('streamError'), 'Monitor source unavailable');
    assert.equal(ui.read('hasSnapshot'), false);
    source.send({ type: 'snapshot', ...monitorPayload('ws://actual') });
    assert.equal(ui.read('streamError'), ''); assert.equal(ui.read('hasSnapshot'), true);
    await ui.read("runAgent('organizer')");
    assert.equal(ui.read('feedback.type'), 'error');
    assert.doesNotMatch(ui.read('feedback.text'), /start requested|started with|queued as/);
    assert.equal(ui.read("agentData['environment-bridge'].variables[0].value"), 'ws://actual');
  } finally {
    ui.dispose();
  }
});

test('Sleep status uses shared /api/queue-stream SSE with zero setInterval polling or /api/sleep-status fetches', async () => {
  const { sleepStatus, sleepStatusConnection } = await import('../stores/sleep-status.js');
  const { sources, Source } = fixture();
  const previous = { source: globalThis.EventSource, window: globalThis.window, fetch: globalThis.fetch };
  const releases: (() => void)[] = [];
  globalThis.EventSource = Source as unknown as typeof EventSource;
  globalThis.window = {
    setInterval() { throw new Error('sleep-status.ts must never schedule setInterval polling'); },
    clearInterval() {},
  } as unknown as Window & typeof globalThis;
  globalThis.fetch = async (url) => {
    throw new Error(`sleep-status.ts must not poll HTTP (${String(url)})`);
  };
  const sleepFrame = (state: 'awake' | 'sleeping' | 'dreaming') => ({
    status: state,
    phase: state === 'awake' ? 'awake' : 'sleeping',
    config: { enabled: true, window: { start: '23:00', end: '06:30' }, minIdleMins: 15 },
    currentSession: null,
    recentSessions: [],
    configuredStages: [{ id: 'organize', displayName: 'Organize', handler: 'agent.organizer' }],
    lastChecked: '2026-11-05T12:00:00Z',
  });
  try {
    const seen: unknown[] = [];
    const first = sleepStatus.subscribe(value => seen.push(value));
    const second = sleepStatus.subscribe(() => {});
    const queueConsumer = useWorkCoordinator();
    releases.push(first, second, queueConsumer);

    assert.equal(sources.length, 1, 'Sleep and Queue share one /api/queue-stream EventSource');
    assert.equal(sources[0].url, '/api/queue-stream');
    assert.equal(get(sleepStatusConnection), 'connecting');

    sources[0].open();
    assert.equal(get(sleepStatusConnection), 'live');
    sources[0].send({ type: 'error', error: 'Sleep runtime unavailable' });
    assert.deepEqual(get(sleepStatus), { data: null, error: 'Sleep runtime unavailable' });

    sources[0].send({ type: 'snapshot', snapshot: { tasks: [], executions: [], sleepStatus: sleepFrame('sleeping') } });
    assert.equal(get(sleepStatus).data?.status, 'sleeping');
    assert.equal(get(sleepStatus).error, '');
    assert.equal(get(sleepStatusSnapshot)?.status, 'sleeping');

    // Snapshot-level sleepStatusError preserves last received sleepStatus while surfacing error.
    sources[0].send({ type: 'snapshot', snapshot: { tasks: [], executions: [], sleepStatus: null, sleepStatusError: 'Sleep state read failed' } });
    assert.equal(get(sleepStatus).data?.status, 'sleeping');
    assert.equal(get(sleepStatus).error, 'Sleep state read failed');

    // Releasing all subscribers resets cached sleep status across remounts/profile switches.
    first();
    assert.notEqual(sources[0].readyState, Source.CLOSED);
    second();
    assert.notEqual(sources[0].readyState, Source.CLOSED, 'queueConsumer still holds the stream');
    queueConsumer();
    assert.equal(sources[0].readyState, Source.CLOSED);
    assert.equal(get(sleepStatusSnapshot), null);

    const nextSeen: unknown[] = [];
    const remount = sleepStatus.subscribe(value => nextSeen.push(value));
    releases.push(remount);
    assert.deepEqual(nextSeen[0], { data: null, error: '' }, 'previous profile state must not leak across remounts');
    sources[1].open();
    sources[1].send({ type: 'snapshot', snapshot: { tasks: [], executions: [], sleepStatus: sleepFrame('dreaming') } });
    assert.equal(get(sleepStatus).data?.status, 'dreaming');
    remount();
    assert.equal(sources[1].readyState, Source.CLOSED);
  } finally {
    releases.forEach(release => release());
    globalThis.EventSource = previous.source;
    globalThis.window = previous.window;
    globalThis.fetch = previous.fetch;
  }
});

test('TriggerManager views tolerate invalid timezone and NaN serverTime without throwing RangeError', () => {
  const require = createRequire(import.meta.url);
  const renderComponent = (file: string, deps: Record<string, unknown>) => {
    const url = new URL(`../../components/${file}.svelte`, import.meta.url);
    const compiled = ts.transpileModule(compile(readFileSync(url, 'utf8'), { filename: url.pathname, generate: 'server' }).js.code, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    const context = vm.createContext({
      exports: {},
      require: (id: string) => id in deps ? deps[id] : createRequire(url)(id),
    });
    vm.runInContext(compiled, context);
    return require('svelte/server').render(context.exports.default).body as string;
  };

  const invalidSnapshot = writable<any>({
    lifecycle: 'running',
    running: true,
    admissionPaused: false,
    admissionEnabled: true,
    autonomyMode: 'semi',
    serverTime: 'not-a-valid-date',
    timezone: 'Mars/Olympus_Invalid',
    config: { scope: 'system', runtimeRevision: 1 },
    globalSettings: { pauseAll: false, timezone: 'Mars/Olympus_Invalid' },
    triggers: [{
      id: 'curator', displayName: 'Curator', enabled: true, lifecycle: 'scheduled-work',
      type: 'interval', interval: 60, handler: 'agent.curator', priority: 'normal',
      allowedModes: ['semi'], startupPolicy: 'skip', maxRetries: 0,
      nextRun: '2030-01-01T00:00:00Z', eligibleInCurrentMode: true,
      handlerRegistered: true, sourceResolvable: true, runCount: 0, errorCount: 0, suppressionCount: 0,
    }],
    recentAdmissions: [],
    healthFindings: [],
  });
  const sharedDeps = {
    '../stores/navigation': { openTriggerManagerDashboard() {}, openTriggerManagerSettings() {}, rightSidebarOpen: writable(false) },
    '../stores/security-policy': { isOwner: writable(true) },
    '../lib/client/active-operator-modes': { autonomyModeDefinition: () => ({ id: 'semi', label: 'Semi-autonomous', badge: 'SEMI' }), AUTONOMY_MODES: [] },
    '../lib/stores/trigger-manager': {
      triggerManagerSnapshot: invalidSnapshot,
      triggerManagerConnection: writable('live'),
      triggerManagerError: writable(''),
      useTriggerManager: () => () => {},
      reloadTriggerConfig() {},
      runTriggerNow() {},
      setTriggerAdmissionPaused() {},
    },
  };

  for (const name of ['TriggerManagerDashboard', 'TriggerManagerOverviewCard', 'TriggerManagerSummary']) {
    const html = renderComponent(name, sharedDeps);
    assert.match(html, /Curator/, `${name} must render cleanly even with invalid timezone and serverTime`);
  }
});

test('AgentCatalogSettings aborts pending GET before POST and guards re-entrancy/unmount; TriggerManagerSettings guards runNow', async () => {
  // 1. AgentCatalogSettings: updateManualEditProtection aborts pending GET psychoanalyzerRead before POSTing.
  {
    const ast = component('AgentCatalogSettings');
    const requests: Array<{ url: string; method: string; signal?: AbortSignal | null }> = [];
    let finishGet!: (res: Response) => void;
    let finishPost!: (res: Response) => void;
    let mountCb!: () => () => void;
    const owner = writable(true);
    const context = vm.createContext({
      AbortController, Error, readJsonSafe,
      isOwner: owner, $isOwner: true, $agentCatalogSnapshot: null,
      onMount: (cb: typeof mountCb) => { mountCb = cb; },
      useAgentCatalog: () => () => {},
      patchTriggerConfig: async () => ({}),
      registerCatalogAgent: async () => ({}),
      unregisterCatalogAgent: async () => ({}),
      window: { confirm: () => true },
      apiFetch: (url: string, init?: RequestInit) => {
        const method = init?.method || 'GET';
        requests.push({ url, method, signal: init?.signal });
        return new Promise<Response>(resolve => {
          if (method === 'GET') finishGet = resolve;
          else finishPost = resolve;
        });
      },
    });
    run(ast.statements.filter(node => !ts.isImportDeclaration(node)).map(node => node.getText(ast)).join('\n'), context);
    const unmount = mountCb();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'GET');
    assert.equal(requests[0].signal?.aborted, false);
    // Simulate toggle while GET is still pending (or after resetting loading for an active read race).
    vm.runInContext('psychoanalyzerConfigLoading = false', context);
    const postPromise = vm.runInContext('updateManualEditProtection(true)', context);
    assert.equal(requests[0].signal?.aborted, true, 'POST /api/psychoanalyzer-config must abort in-flight GET');
    // Re-entrant second call while POST is in flight is ignored.
    await vm.runInContext('updateManualEditProtection(false)', context);
    assert.equal(requests.length, 2);
    finishPost(Response.json({ success: true, config: { updateStrategy: { preserveUserEdits: true } } }));
    await postPromise;
    // Late stale GET resolving after POST cannot overwrite preserveManualPersonaEdits.
    finishGet(Response.json({ success: true, config: { updateStrategy: { preserveUserEdits: false } } }));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(vm.runInContext('preserveManualPersonaEdits', context), true);
    unmount();
  }

  // 2. TriggerManagerSettings: runNow re-entrancy & unmount guard.
  {
    const ast = component('TriggerManagerSettings');
    let runCalls = 0;
    let finishRun!: (taskId: string) => void;
    let mountCb!: () => () => void;
    const context = vm.createContext({
      Error,
      onMount: (cb: typeof mountCb) => { mountCb = cb; },
      useTriggerManager: () => () => {},
      patchTriggerConfig: async () => ({}),
      runTriggerNow: () => {
        runCalls++;
        return new Promise<string>(resolve => { finishRun = resolve; });
      },
      trigger: { id: 'curator', displayName: 'Curator' },
    });
    run(ast.statements.filter(node => !ts.isImportDeclaration(node)).map(node => node.getText(ast)).join('\n'), context);
    const unmount = mountCb();
    const first = vm.runInContext('runNow(trigger)', context);
    await vm.runInContext('runNow(trigger)', context);
    assert.equal(runCalls, 1, 'runNow must ignore re-entrant clicks while saving');
    unmount();
    finishRun('task-after-unmount');
    await first;
    assert.equal(vm.runInContext('feedback', context), '', 'unmounted runNow must not update feedback');
  }
});

test('apiEventSource multiplexes snapshot streams across tabs and limits TTS stream to one active tab owner', async () => {
  const { sources, Source } = fixture();
  const originalEventSource = globalThis.EventSource;
  const originalWindow = globalThis.window;
  const originalNavigator = globalThis.navigator;

  // Minimal deterministic in-process Web Locks manager for multi-tab election testing
  const lockQueues = new Map<string, Array<() => void>>();
  const mockLocks = {
    request(
      name: string,
      optionsOrCb: { signal?: AbortSignal } | (() => Promise<unknown>),
      maybeCb?: () => Promise<unknown>,
    ): Promise<unknown> {
      const options = typeof optionsOrCb === 'function' ? {} : optionsOrCb;
      const cb = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb!;
      return new Promise((resolve, reject) => {
        if (options.signal?.aborted) {
          reject(new DOMException('Aborted', 'AbortError'));
          return;
        }
        let started = false;
        const start = async () => {
          started = true;
          try {
            const res = await cb();
            resolve(res);
          } catch (err) {
            reject(err);
          } finally {
            const q = lockQueues.get(name);
            if (q) {
              q.shift();
              if (q.length > 0) q[0]!();
              else lockQueues.delete(name);
            }
          }
        };
        const q = lockQueues.get(name) ?? [];
        lockQueues.set(name, q);
        const entry = () => { void start(); };
        q.push(entry);
        options.signal?.addEventListener('abort', () => {
          if (!started) {
            const cur = lockQueues.get(name);
            if (cur) {
              const idx = cur.indexOf(entry);
              if (idx >= 0) cur.splice(idx, 1);
              if (cur.length === 0) lockQueues.delete(name);
            }
            reject(new DOMException('Aborted', 'AbortError'));
          }
        }, { once: true });
        if (q.length === 1) entry();
      });
    },
  };

  globalThis.EventSource = Source as unknown as typeof EventSource;
  globalThis.window = { location: { origin: 'http://localhost:4321' } } as unknown as Window & typeof globalThis;
  Object.defineProperty(globalThis, 'navigator', {
    value: { locks: mockLocks },
    configurable: true,
  });

  const openedHandles: Array<{ close(): void }> = [];
  const open = (p: string) => {
    const h = apiEventSource(p);
    openedHandles.push(h);
    return h;
  };

  try {
    // 1. Two tabs subscribing to /api/queue-stream share ONE underlying native EventSource
    const tab1Queue = open('/api/queue-stream');
    await new Promise(r => setTimeout(r, 15));
    assert.equal(sources.length, 1, 'leader tab opens one native EventSource');
    const tab1Received: unknown[] = [];
    tab1Queue.onmessage = ev => tab1Received.push(JSON.parse(ev.data));
    sources[0]!.open();
    sources[0]!.send({ type: 'snapshot', activeCount: 2 });
    assert.equal(tab1Received.length, 1);

    const tab2Queue = open('/api/queue-stream');
    const tab2Received: unknown[] = [];
    tab2Queue.onmessage = ev => tab2Received.push(JSON.parse(ev.data));
    await new Promise(r => setTimeout(r, 25));
    assert.equal(sources.length, 1, 'second tab reuses leader socket via BroadcastChannel without opening a 2nd socket');
    assert.deepEqual(tab2Received, [{ type: 'snapshot', activeCount: 2 }], 'follower tab immediately receives cached snapshot replay');

    // Closing leader promotes tab 2 seamlessly
    tab1Queue.close();
    await new Promise(r => setTimeout(r, 25));
    assert.equal(sources.length, 2, 'closing leader promotes follower tab to open replacement socket');
    tab2Queue.close();

    // 2. Two tabs opening /api/tts-queue-stream keep at most ONE active native EventSource open
    const beforeTtsCount = sources.length;
    const ttsTab1 = open('/api/tts-queue-stream?consumerId=tab-1');
    sources.at(-1)!.open();
    assert.equal(sources.slice(beforeTtsCount).filter(s => s.readyState !== 2).length, 1);

    const ttsTab2 = open('/api/tts-queue-stream?consumerId=tab-2');
    sources.at(-1)!.open();
    await new Promise(r => setTimeout(r, 25));
    const openTtsSockets = sources.slice(beforeTtsCount).filter(s => s.readyState !== 2);
    assert.equal(openTtsSockets.length, 1, 'older tab parks its native TTS socket when newer tab claims ownership');
    assert.equal(openTtsSockets[0]!.url.includes('consumerId=tab-2'), true);

    // Closing newer tab restores older tab's TTS socket automatically
    ttsTab2.close();
    await new Promise(r => setTimeout(r, 25));
    const restoredSockets = sources.slice(beforeTtsCount).filter(s => s.readyState !== 2);
    assert.equal(restoredSockets.length, 1);
    assert.equal(restoredSockets[0]!.url.includes('consumerId=tab-1'), true);
    ttsTab1.close();
  } finally {
    for (const h of openedHandles) {
      try { h.close(); } catch {}
    }
    globalThis.EventSource = originalEventSource;
    globalThis.window = originalWindow;
    Object.defineProperty(globalThis, 'navigator', {
      value: originalNavigator,
      configurable: true,
    });
  }
});
