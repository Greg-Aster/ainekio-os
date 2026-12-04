import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { compile } from 'svelte/compiler';
import { writable } from 'svelte/store';
import { readJsonSafe } from '../lib/client/api-config.js';

const component = readFileSync(new URL('./SleepDashboard.svelte', import.meta.url), 'utf8');
const sleepStoreSource = readFileSync(new URL('../lib/stores/sleep-status.ts', import.meta.url), 'utf8');
const source = ts.createSourceFile('SleepDashboard.ts', component.match(/<script lang="ts">([\s\S]*?)<\/script>/)![1], ts.ScriptTarget.Latest, true);
const code = ts.transpileModule(source.statements.filter(ts.isFunctionDeclaration).map(node => node.getText(source)).join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
const status = () => ({ status: 'awake', phase: 'awake', config: { enabled: true, window: { start: '23:00', end: '06:30' }, minIdleMins: 15 },
  currentSession: null, recentSessions: [], configuredStages: [{ id: 'organize', displayName: 'Organize', handler: 'agent.organizer' }], lastChecked: '2026-11-05T12:00:00Z' });

function view(
  store: unknown,
  connection = writable<'idle' | 'connecting' | 'live' | 'reconnecting' | 'error'>('connecting'),
  owner = writable(true),
) {
  const require = createRequire(import.meta.url);
  const compiled = ts.transpileModule(compile(component, { filename: 'SleepDashboard.svelte', generate: 'server' }).js.code, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const context = vm.createContext({
    exports: {},
    require: (id: string) => id.includes('sleep-status') ? { sleepStatus: store, sleepStatusConnection: connection }
      : id.includes('security-policy') ? { isOwner: owner }
      : id.includes('api-config') ? { apiFetch() { assert.fail('Rendering must not trigger Sleep'); }, readJsonSafe }
      : require(id),
  });
  vm.runInContext(compiled, context);
  return () => require('svelte/server').render(context.exports.default).body;
}

test('sleep-status store eliminates setInterval and /api/sleep-status HTTP polling completely', () => {
  assert.doesNotMatch(sleepStoreSource, /\bsetInterval\b/, 'sleep-status.ts must have zero setInterval polling');
  assert.doesNotMatch(sleepStoreSource, /\/api\/sleep-status/, 'sleep-status.ts must not poll /api/sleep-status');
  assert.match(sleepStoreSource, /useWorkCoordinator/, 'sleep-status.ts must derive from shared /api/queue-stream SSE');
});

test('Sleep distinguishes loading, SSE connection state, failed read, last-known status and owner-gated controls', () => {
  const store = writable<any>({ data: null, error: '' });
  const connection = writable<'idle' | 'connecting' | 'live' | 'reconnecting' | 'error'>('connecting');
  const owner = writable(true);
  const render = view(store, connection, owner);
  let html = render();
  assert.match(html, /Loading sleep status/);
  assert.match(html, /connecting/);
  assert.match(html, /Run sleep now/);

  owner.set(false);
  html = render();
  assert.doesNotMatch(html, /Run sleep now|Sleep in progress/, 'non-owners must not see manual sleep trigger');
  owner.set(true);

  store.set({ data: null, error: 'Runtime read failed' }); html = render();
  assert.match(html, /Runtime read failed/); assert.doesNotMatch(html, /Loading sleep status|AWAKE/);

  connection.set('live');
  store.set({ data: status(), error: '' }); html = render();
  assert.match(html, /live/);
  assert.match(html, /Organize/); assert.match(html, /configured/); assert.doesNotMatch(html, /pending/);
  assert.match(html, /Runtime phase: awake/);

  connection.set('reconnecting');
  html = render();
  assert.match(html, /reconnecting/);
  assert.match(html, /last received sleep status/);

  store.set({ data: status(), error: 'Latest status unavailable' }); html = render();
  assert.match(html, /Latest status unavailable/); assert.match(html, /last received sleep status/); assert.match(html, /Organize/);
});

test('Sleep presents recorded stage errors, attempts and terminal review without changing the manual-run conditions', () => {
  const stage = { id: 'dream', displayName: 'Dream stage', handler: 'agent.dreamer', state: 'running', attempt: 1, maxAttempts: 3 };
  const session = { id: 'sleep-session', parentTaskId: 'sleep-parent', username: 'fixture', reason: 'Manual test', state: 'running',
    startedAt: '2026-11-05T11:00:00Z', stages: [stage] };
  const store = writable<any>({ data: { ...status(), status: 'dreaming', phase: 'sleeping', currentSession: session,
    recentSessions: [{ ...session, state: 'cancelled', completedAt: '2026-11-05T11:05:00Z', stages: [{ ...stage, state: 'cancelled', error: 'Recorded failure detail' }] }] }, error: '' });
  const render = view(store, writable('live'), writable(true)); let html = render();
  assert.match(html, /Sleep in progress/); assert.match(html, /Attempt 2 of 3/); assert.match(html, /5 minutes/); assert.match(html, /cancelled/);
  assert.match(html, /Problems: 1/);
  store.update(value => ({ ...value, data: { ...value.data, currentSession: { ...session, stages: [{ ...stage, state: 'failed', error: 'Full recorded failure detail' }] } } }));
  html = render(); assert.match(html, /Full recorded failure detail/); assert.doesNotMatch(html, /truncate/);
  store.set({ data: { ...status(), config: { ...status().config, enabled: false } }, error: '' });
  assert.match(render(), /disabled/);
});

test('Sleep duration ticker runs only while a currentSession is active and stops when idle or destroyed', () => {
  const timers = new Map<number, () => void>();
  let nextId = 0;
  const state = vm.createContext({
    window: {},
    Date,
    Number,
    Math,
    now: 0,
    clock: null,
    destroyed: false,
    setInterval: (fn: () => void, ms: number) => {
      assert.equal(ms, 1_000);
      const id = ++nextId;
      timers.set(id, fn);
      return id;
    },
    clearInterval: (id: number) => { timers.delete(id); },
  });
  vm.runInContext(code, state);
  state.syncDurationClock(false);
  assert.equal(timers.size, 0, 'awake/idle state must not start any timer');
  state.syncDurationClock(true);
  assert.equal(timers.size, 1, 'active sleep session starts one elapsed-duration ticker');
  state.syncDurationClock(true);
  assert.equal(timers.size, 1, 'repeated active sync must not allocate duplicate timers');
  state.syncDurationClock(false);
  assert.equal(timers.size, 0, 'completing sleep session clears elapsed-duration ticker');
});

test('Run Sleep uses readJsonSafe, guards re-entrancy/unmount and preserves HTTP admission contract without retry', async () => {
  let finish!: (response: Response) => void;
  const calls: { url: string; init: RequestInit }[] = [];
  const state = vm.createContext({
    Error, Date, Number, Math, readJsonSafe,
    running: false, destroyed: false, notice: '', error: '',
    apiFetch: async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Promise<Response>(resolve => { finish = resolve; });
    },
  });
  vm.runInContext(code, state);

  const first = state.runNow();
  // Concurrent click while in-flight must be ignored.
  await state.runNow();
  assert.equal(calls.length, 1);
  finish(Response.json({ success: false, error: 'Owner permission required' }, { status: 403 }));
  await first;
  assert.equal(state.error, 'Owner permission required'); assert.equal(state.notice, ''); assert.equal(state.running, false);
  assert.equal(calls[0].url, '/api/unified-queue/trigger/sleep-workflow'); assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), { args: [] });

  // Non-JSON proxy error page must not throw SyntaxError.
  state.apiFetch = async () => new Response('<html>502 Bad Gateway</html>', { status: 502 });
  await state.runNow();
  assert.equal(state.error, 'Could not start the Sleep Workflow (502)'); assert.equal(state.running, false);

  // Success path.
  state.apiFetch = async () => Response.json({ success: true, taskId: 'admitted-task' });
  await state.runNow();
  assert.equal(state.notice, 'Sleep Workflow queued as admitted-task'); assert.equal(state.error, ''); assert.equal(state.running, false);
  assert.doesNotMatch(state.notice, /completed|sleeping|running/);

  // Unmount guard prevents post-destroy updates.
  state.apiFetch = async () => new Promise<Response>(resolve => { finish = resolve; });
  const late = state.runNow();
  state.destroyed = true;
  finish(Response.json({ success: false, error: 'Late error' }, { status: 500 }));
  await late;
  assert.equal(state.error, '');
});
