import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { get, writable } from 'svelte/store';
import {
  checkHealth,
  forceHealthCheck,
  healthStatus,
  startHealthMonitor,
  stopHealthMonitor,
} from './server-health.js';

test('chat reachability uses the session endpoint without waiting for the full status report', async () => {
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    requests.push(url);
    if (url !== '/api/auth/me') throw new Error('Full system status is too slow for a reachability check');
    assert.equal(init?.method, 'GET');
    assert.ok(init?.signal instanceof AbortSignal);
    return Response.json({ success: true, user: { username: 'fixture' } });
  };
  try {
    assert.equal((await forceHealthCheck()).connected, true);
    assert.deepEqual(requests, ['/api/auth/me']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('expired authentication remains reachable while genuine server and transport errors are reported', async () => {
  const originalFetch = globalThis.fetch;
  try {
    for (const code of [401, 403]) {
      globalThis.fetch = async () => new Response(null, { status: code });
      assert.equal((await checkHealth()).connected, true);
    }
    globalThis.fetch = async () => new Response(null, { status: 503 });
    const unavailable = await checkHealth();
    assert.equal(unavailable.connected, false);
    assert.equal(unavailable.error, 'Server returned 503');
    globalThis.fetch = async () => { throw new TypeError('Network unavailable'); };
    const disconnected = await checkHealth();
    assert.equal(disconnected.connected, false);
    assert.equal(disconnected.error, 'Network unavailable');
    assert.equal(disconnected.consecutiveFailures, unavailable.consecutiveFailures + 1);
    globalThis.fetch = async () => Response.json({ success: true });
    const restored = await checkHealth();
    assert.equal(restored.connected, true);
    assert.equal(restored.consecutiveFailures, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('the local mobile runtime uses the same lightweight session handler', async () => {
  const originalFetch = globalThis.fetch;
  const previousWindow = globalThis.window;
  globalThis.window = { ReactNativeWebView: {} } as unknown as Window & typeof globalThis;
  globalThis.fetch = async input => {
    assert.equal(String(input), 'http://127.0.0.1:4322/api/auth/me');
    return Response.json({ success: true });
  };
  try {
    assert.equal((await checkHealth()).connected, true);
  } finally {
    globalThis.fetch = originalFetch;
    if (previousWindow === undefined) Reflect.deleteProperty(globalThis, 'window');
    else globalThis.window = previousWindow;
  }
});

test('a slow successful response remains connected rather than displaying offline', async () => {
  const originalFetch = globalThis.fetch;
  const originalNow = Date.now;
  let clock = 0;
  Date.now = () => clock;
  globalThis.fetch = async () => {
    clock = 1500;
    return Response.json({ success: true });
  };
  try {
    const status = await checkHealth();
    assert.equal(status.connected, true);
    assert.equal(status.latencyMs, 1500);
    assert.equal(status.quality, 'poor');
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
  }
});

test('superseded health probes are aborted and their late completions are discarded', async () => {
  const originalFetch = globalThis.fetch;
  const pending: Array<{
    signal: AbortSignal | undefined;
    resolve: (response: Response) => void;
    reject: (error: unknown) => void;
  }> = [];
  globalThis.fetch = (_input, init) => new Promise<Response>((resolve, reject) => {
    pending.push({ signal: init?.signal ?? undefined, resolve, reject });
  });

  try {
    const first = checkHealth();
    const second = checkHealth();
    assert.equal(pending.length, 2);
    assert.equal(pending[0].signal?.aborted, true, 'starting a newer probe must abort the prior in-flight probe');
    assert.equal(pending[1].signal?.aborted, false);

    // Newer probe succeeds first
    pending[1].resolve(Response.json({ success: true }));
    const newerStatus = await second;
    assert.equal(newerStatus.connected, true);
    assert.equal(get(healthStatus).connected, true);

    // Superseded probe resolves late with a 503 failure — must not clobber connected state
    pending[0].resolve(new Response(null, { status: 503 }));
    const staleResult = await first;
    assert.equal(staleResult.connected, true);
    assert.equal(get(healthStatus).connected, true);
    assert.equal(get(healthStatus).error, undefined);

    // Also test a superseded probe that rejects late after a newer probe succeeded
    const third = checkHealth();
    const fourth = checkHealth();
    assert.equal(pending[2].signal?.aborted, true);
    pending[3].resolve(Response.json({ success: true }));
    await fourth;
    pending[2].reject(new TypeError('Late aborted socket failure'));
    await third;
    assert.equal(get(healthStatus).connected, true);
    assert.equal(get(healthStatus).consecutiveFailures, 0);
  } finally {
    stopHealthMonitor();
    globalThis.fetch = originalFetch;
  }
});

test('stopHealthMonitor aborts in-flight probes and prevents late completions from mutating healthStatus', async () => {
  const originalFetch = globalThis.fetch;
  const previousWindow = globalThis.window;
  const previousDocument = globalThis.document;
  const requests: Array<{
    signal: AbortSignal | undefined;
    resolve: (response: Response) => void;
    reject: (error: unknown) => void;
  }> = [];

  globalThis.window = { ReactNativeWebView: {} } as unknown as Window & typeof globalThis;
  globalThis.document = Object.assign(new EventTarget(), { hidden: false }) as unknown as Document;
  globalThis.fetch = (_input, init) => new Promise<Response>((resolve, reject) => {
    requests.push({ signal: init?.signal ?? undefined, resolve, reject });
  });

  try {
    // Establish a known connected baseline
    healthStatus.set({
      connected: true,
      latencyMs: 12,
      quality: 'excellent',
      lastCheck: new Date(),
      consecutiveFailures: 0,
    });

    startHealthMonitor();
    assert.equal(requests.length, 1);
    assert.equal(requests[0].signal?.aborted, false);

    stopHealthMonitor();
    assert.equal(requests[0].signal?.aborted, true, 'stopping the monitor must abort its active probe');

    // Late error response resolving after stopHealthMonitor must be ignored
    requests[0].resolve(new Response(null, { status: 503 }));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(get(healthStatus).connected, true);
    assert.equal(get(healthStatus).error, undefined);

    // Start again, stop, and reject late — still must not mutate healthStatus
    startHealthMonitor();
    assert.equal(requests.length, 2);
    stopHealthMonitor();
    assert.equal(requests[1].signal?.aborted, true);
    requests[1].reject(new TypeError('Late disconnect after stop'));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(get(healthStatus).connected, true);
    assert.equal(get(healthStatus).consecutiveFailures, 0);
  } finally {
    stopHealthMonitor();
    globalThis.fetch = originalFetch;
    if (previousWindow === undefined) Reflect.deleteProperty(globalThis, 'window');
    else globalThis.window = previousWindow;
    if (previousDocument === undefined) Reflect.deleteProperty(globalThis, 'document');
    else globalThis.document = previousDocument;
  }
});

test('BackendConnectionStatus starts the health monitor once on mount without a duplicate synchronous call', () => {
  const component = readFileSync(new URL('../../components/BackendConnectionStatus.svelte', import.meta.url), 'utf8');
  const script = component.match(/<script lang="ts">([\s\S]*?)<\/script>/)![1];
  const source = ts.createSourceFile('BackendConnectionStatus.ts', script, ts.ScriptTarget.Latest, true);
  let mounted!: () => () => void;
  let starts = 0;
  let stops = 0;
  const userStore = writable<unknown>(null);
  const win = new EventTarget();

  const context = vm.createContext({
    window: win,
    currentUserStore: userStore,
    getApiBaseUrl: () => 'https://backend.example.com',
    isReactNativeWebView: () => false,
    serverHealth: {
      healthStatus: writable({ connected: false }),
      startHealthMonitor: () => { starts += 1; },
      stopHealthMonitor: () => { stops += 1; },
    },
    onMount: (cb: typeof mounted) => { mounted = cb; },
  });

  vm.runInContext(
    ts.transpileModule(
      source.statements
        .filter(stmt => !ts.isImportDeclaration(stmt))
        .map(stmt => stmt.getText(source))
        .join('\n'),
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
    ).outputText,
    context,
  );

  const unmount = mounted();
  assert.equal(starts, 1, 'initial subscribe must invoke syncBackendMonitor exactly once on mount');
  assert.equal(stops, 0);

  userStore.set({ username: 'owner' });
  assert.equal(starts, 2);

  unmount();
  assert.equal(stops, 1);
});
