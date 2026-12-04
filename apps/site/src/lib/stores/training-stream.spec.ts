import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { get } from 'svelte/store';
import { policyStore, type SecurityPolicy } from '../../stores/security-policy.js';
import {
  trainingStreamSnapshot,
  trainingStreamConnection,
  trainingStreamError,
  useTrainingStream,
  reconnectTrainingStream,
  type TrainingStreamSnapshot,
} from './training-stream.js';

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

function makeSnapshot(overrides: Partial<TrainingStreamSnapshot> = {}): TrainingStreamSnapshot {
  return {
    type: 'snapshot',
    timestamp: '2026-12-02T12:00:00Z',
    running: { isRunning: false, running: [], unconfirmedCleanup: [] },
    operations: [],
    history: { runs: [], candidates: [] },
    consoleLogs: { available: false, file: null, lines: [] },
    logs: { logs: [] },
    ...overrides,
  };
}

test('training-stream store contains zero setInterval calls and is SSR-safe', () => {
  const source = readFileSync(new URL('./training-stream.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\bsetInterval\b/);
  const originalWindow = globalThis.window;
  try {
    // @ts-expect-error SSR simulation
    delete globalThis.window;
    const release = useTrainingStream();
    assert.equal(get(trainingStreamConnection), 'idle');
    assert.equal(get(trainingStreamSnapshot), null);
    reconnectTrainingStream();
    release();
  } finally {
    globalThis.window = originalWindow;
  }
});

test('training-stream shares one EventSource across ref-counted consumers and gates reactively on isOwner', async () => {
  const { sources, Source } = fixture();
  const original = {
    source: globalThis.EventSource,
    window: globalThis.window,
    fetch: globalThis.fetch,
    policy: get(policyStore),
  };
  const requests: string[] = [];
  globalThis.EventSource = Source as unknown as typeof EventSource;
  globalThis.window = new EventTarget() as unknown as Window & typeof globalThis;
  globalThis.fetch = async input => {
    requests.push(String(input));
    return new Response(JSON.stringify({ success: true }), { status: 200 });
  };

  const releases: Array<() => void> = [];
  try {
    // Non-owner and standard sessions never open /api/training/stream.
    for (const role of ['guest', 'standard', 'anonymous'] as const) {
      policyStore.set({ role } as SecurityPolicy);
      const release = useTrainingStream();
      assert.equal(sources.length, 0, `${role} must not open /api/training/stream`);
      assert.equal(get(trainingStreamConnection), 'idle');
      release();
    }

    // Unhydrated policy waits and auto-connects when isOwner resolves to true.
    policyStore.set(null);
    const lateOwner = useTrainingStream();
    releases.push(lateOwner);
    assert.equal(sources.length, 0, 'unhydrated policy waits before opening training stream');
    policyStore.set({ role: 'owner' } as SecurityPolicy);
    assert.equal(sources.length, 1, 'hydrating owner policy opens /api/training/stream');
    assert.equal(sources[0].url, '/api/training/stream');
    sources[0].open();
    const firstSnap = makeSnapshot({
      operations: [{
        operation: 'lora-training-1',
        overallStatus: 'running',
        overallProgress: 42,
        currentStage: 'training',
        stages: [{ name: 'training', status: 'in_progress', progress: 42 }],
        lastHeartbeat: '2026-12-02T12:00:00Z',
      }],
    });
    sources[0].send(firstSnap);
    assert.equal(get(trainingStreamConnection), 'ready');
    assert.equal(get(trainingStreamError), null);
    assert.equal(get(trainingStreamSnapshot)?.operations[0].overallProgress, 42);

    // Dropping isOwner immediately closes and clears snapshot/error.
    policyStore.set({ role: 'standard' } as SecurityPolicy);
    assert.equal(sources[0].readyState, Source.CLOSED);
    assert.equal(sources[0].onopen, null);
    assert.equal(sources[0].onmessage, null);
    assert.equal(sources[0].onerror, null);
    assert.equal(get(trainingStreamSnapshot), null);
    assert.equal(get(trainingStreamError), null);
    assert.equal(get(trainingStreamConnection), 'idle');
    lateOwner();

    // Multiple owner consumers (Monitor, History, Wizard) share one EventSource across mount/unmount cycles.
    policyStore.set({ role: 'owner' } as SecurityPolicy);
    const baseCount = sources.length;
    for (let cycle = 0; cycle < 2; cycle++) {
      const monitor = useTrainingStream();
      const history = useTrainingStream();
      const wizard = useTrainingStream();
      releases.push(monitor, history, wizard);
      const active = sources.at(-1)!;
      assert.equal(active.url, '/api/training/stream');
      assert.equal(sources.filter(item => item.readyState !== Source.CLOSED).length, 1);
      assert.equal(get(trainingStreamConnection), 'loading');

      active.open();
      const snap = makeSnapshot({
        running: {
          isRunning: true,
          running: [{ pid: 9001, name: 'full-cycle-local', runLabel: `run-${cycle}`, logFile: `run-${cycle}.log` }],
          unconfirmedCleanup: [],
        },
        consoleLogs: { available: true, file: `run-${cycle}.log`, lines: [`line-${cycle}`] },
      });
      active.send(snap);
      assert.equal(get(trainingStreamConnection), 'ready');
      assert.equal(get(trainingStreamSnapshot)?.running.running[0].pid, 9001);

      // Transient network error enters reconnecting while retaining the last snapshot.
      active.onerror?.({});
      assert.equal(get(trainingStreamConnection), 'reconnecting');
      assert.equal(get(trainingStreamSnapshot)?.running.running[0].pid, 9001);
      active.open();
      assert.equal(get(trainingStreamConnection), 'ready');
      assert.equal(get(trainingStreamError), null);
      assert.equal(sources.length, baseCount + cycle + 1, 'transient reconnect reuses browser EventSource');

      // Idempotent release keeps stream alive until the final consumer releases.
      monitor(); monitor();
      assert.notEqual(active.readyState, Source.CLOSED);
      history();
      assert.notEqual(active.readyState, Source.CLOSED);
      wizard();
      assert.equal(active.readyState, Source.CLOSED);
      assert.equal(get(trainingStreamConnection), 'idle');
      assert.equal(get(trainingStreamSnapshot), null);
      assert.equal(get(trainingStreamError), null);
    }

    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, [], 'live stream must not poll HTTP endpoints');
  } finally {
    releases.forEach(release => release());
    policyStore.set(original.policy);
    globalThis.EventSource = original.source;
    globalThis.window = original.window;
    globalThis.fetch = original.fetch;
  }
});

test('training-stream handles EventSource.CLOSED and error events without reconnect storms, probes /api/auth/me, and supports manual reconnect', async () => {
  const { sources, Source } = fixture();
  const original = {
    source: globalThis.EventSource,
    window: globalThis.window,
    fetch: globalThis.fetch,
    policy: get(policyStore),
  };
  const requests: string[] = [];
  const authEvents: CustomEvent[] = [];
  const browserWindow = new EventTarget() as unknown as Window & typeof globalThis;
  browserWindow.addEventListener('mh:api-auth-failure', event => authEvents.push(event as CustomEvent));
  let authStatus = 401;
  globalThis.EventSource = Source as unknown as typeof EventSource;
  globalThis.window = browserWindow;
  globalThis.fetch = async input => {
    requests.push(String(input));
    return new Response(JSON.stringify({ error: 'status' }), { status: authStatus });
  };
  policyStore.set({ role: 'owner' } as SecurityPolicy);

  const releases: Array<() => void> = [];
  try {
    // 1. Permanent EventSource.CLOSED with 401 auth probe dispatches mh:api-auth-failure.
    const release = useTrainingStream();
    releases.push(release);
    const first = sources[0];
    first.readyState = Source.CLOSED;
    first.onerror?.({});
    assert.equal(first.onopen, null);
    assert.equal(first.onmessage, null);
    assert.equal(first.onerror, null);
    assert.equal(get(trainingStreamConnection), 'error');
    assert.ok(get(trainingStreamError));
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(requests, ['/api/auth/me']);
    assert.equal(authEvents.length, 1);
    assert.equal(authEvents[0].detail.path, '/api/training/stream');
    assert.equal(authEvents[0].detail.status, 401);
    assert.match(get(trainingStreamError) || '', /Authentication required/i);

    // 2. Manual reconnect opens a fresh EventSource cleanly.
    authStatus = 423;
    reconnectTrainingStream();
    assert.equal(sources.length, 2);
    const second = sources[1];
    assert.equal(get(trainingStreamConnection), 'loading');
    second.open();
    second.send({ type: 'error', status: 423, error: 'Profile storage is locked' });
    assert.equal(second.readyState, Source.CLOSED, 'error payload closes and detaches stream to stop reconnect storms');
    assert.equal(second.onopen, null);
    assert.equal(second.onmessage, null);
    assert.equal(second.onerror, null);
    assert.equal(get(trainingStreamConnection), 'error');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(requests.length, 2);
    assert.match(get(trainingStreamError) || '', /locked/i);
    assert.equal(authEvents.length, 1, '423 probe must not destroy authenticated session via mh:api-auth-failure');

    // 3. Server error with 200 session preserves server error message and supports reconnect.
    authStatus = 200;
    reconnectTrainingStream();
    assert.equal(sources.length, 3);
    const third = sources[2];
    third.open();
    third.send({ type: 'error', status: 503, error: 'Training storage temporarily unavailable' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(get(trainingStreamConnection), 'error');
    assert.equal(get(trainingStreamError), 'Training storage temporarily unavailable');

    // Reconnect recovers to ready once snapshot arrives.
    reconnectTrainingStream();
    assert.equal(sources.length, 4);
    sources[3].open();
    sources[3].send(makeSnapshot());
    assert.equal(get(trainingStreamConnection), 'ready');
    assert.equal(get(trainingStreamError), null);

    release();
    assert.equal(sources[3].readyState, Source.CLOSED);
  } finally {
    releases.forEach(r => r());
    policyStore.set(original.policy);
    globalThis.EventSource = original.source;
    globalThis.window = original.window;
    globalThis.fetch = original.fetch;
  }
});

test('apiEventSource constructor throw does not leak training-stream refcount', () => {
  const { sources, Source } = fixture();
  const original = {
    source: globalThis.EventSource,
    window: globalThis.window,
    policy: get(policyStore),
  };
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
    assert.throws(() => useTrainingStream(), /EventSource blocked/);
    shouldThrow = false;
    const release = useTrainingStream();
    assert.equal(sources.length, 1);
    release();
    assert.equal(sources[0].readyState, Source.CLOSED);
    assert.equal(get(trainingStreamConnection), 'idle');
  } finally {
    policyStore.set(original.policy);
    globalThis.EventSource = original.source;
    globalThis.window = original.window;
  }
});
