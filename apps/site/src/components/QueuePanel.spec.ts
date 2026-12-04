import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import { compile } from 'svelte/compiler';
import { get, writable } from 'svelte/store';
import { readJsonSafe } from '../lib/client/api-config.js';

const text = readFileSync(new URL('./QueuePanel.svelte', import.meta.url), 'utf8');
const source = ts.createSourceFile('QueuePanel.ts', text.match(/<script lang="ts">([\s\S]*?)<\/script>/)![1], ts.ScriptTarget.Latest, true);
const code = ts.transpileModule(source.statements.filter(ts.isFunctionDeclaration).map(node => node.getText(source)).join('\n'), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
const base = () => ({ lifecycle: 'running', tasks: [], executions: [], paused: false, degraded: false, canConfirmRobotStopped: true });

function handlers(apiFetch: (url: string, init: RequestInit) => Promise<Response>) {
  const snapshots = writable<any>(base());
  const state = vm.createContext({ Error, Date, Number, Math, encodeURIComponent, apiFetch, readJsonSafe,
    coordinatorSnapshot: snapshots,
    busyAction: '', actionError: '', actionNotice: '', destroyed: false, confirm: () => false });
  vm.runInContext(code, state);
  return { state, snapshots };
}

function component(url: URL, overrides: Record<string, unknown>) {
  const require = createRequire(url);
  const compiled = ts.transpileModule(compile(readFileSync(url, 'utf8'), { filename: url.pathname, generate: 'server' }).js.code, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const state = vm.createContext({ exports: {}, require(id: string) {
    if (id in overrides) return overrides[id];
    if (id.endsWith('.svelte')) return { default: component(new URL(id, url), overrides) };
    return require(id);
  } });
  vm.runInContext(compiled, state);
  return state.exports.default;
}

test('Queue renders actual transport/lifecycle and gates owner-only controls on isOwner', () => {
  const stores = { coordinatorSnapshot: writable<any>(null), coordinatorConnection: writable('idle'), coordinatorError: writable(''), useWorkCoordinator: () => () => {} };
  const owner = writable(false);
  const view = component(new URL('./QueuePanel.svelte', import.meta.url), {
    '../lib/stores/work-coordinator': stores,
    '../lib/client/api-config': { apiFetch() { assert.fail('Rendering is observation only'); }, readJsonSafe },
    '../stores/security-policy': { isOwner: owner },
    './TriggerManagerSummary.svelte': { default: ($$payload: { push: (html: string) => void }) => { $$payload.push('<div data-test="trigger-summary">Trigger Summary</div>'); } },
  });
  const render = () => createRequire(import.meta.url)('svelte/server').render(view).body;
  let html = render(); assert.match(html, /Coordinator state unavailable/); assert.match(html, /idle/);
  assert.doesNotMatch(html, /starting|reconnecting/);
  assert.doesNotMatch(html, />Pause<|>Resume<|Cancel pending|trigger-summary/);
  stores.coordinatorConnection.set('connecting'); assert.match(render(), /connecting/);
  stores.coordinatorError.set('Projection failed'); html = render(); assert.match(html, /Projection failed/);
  assert.match(html, /Coordinator state is unavailable/);
  stores.coordinatorSnapshot.set({ ...base(), lifecycle: 'paused', paused: true, degraded: true, error: 'Runtime degraded' });
  stores.coordinatorConnection.set('reconnecting'); html = render();
  assert.match(html, /paused/); assert.match(html, /reconnecting/); assert.match(html, /last received coordinator/);
  assert.match(html, /Projection failed/); assert.match(html, /Runtime degraded/);
  assert.doesNotMatch(html, />Resume<|Cancel pending|trigger-summary/, 'non-owners must not see owner-only controls');

  owner.set(true);
  html = render();
  assert.match(html, />Resume</);
  assert.match(html, /Cancel pending/);
  assert.match(html, /trigger-summary/);
});

test('Queue keeps action acknowledgements local and leaves authoritative snapshots to the stream, including late responses', async () => {
  let finish!: (response: Response) => void;
  const calls: { url: string; init: RequestInit }[] = [];
  const { state, snapshots } = handlers(async (url, init) => { calls.push({ url, init }); return new Promise(resolve => { finish = resolve; }); });
  const pending = state.mutate('cancel:test', '/api/unified-queue/tasks/test', { method: 'DELETE' });
  assert.equal(state.busyAction, 'cancel:test');
  // Re-entrancy guard blocks overlapping mutations while busyAction is active.
  await state.mutate('pause', '/api/unified-queue/control', { method: 'POST', body: '{}' });
  assert.equal(calls.length, 1, 're-entrant mutation must be ignored while another is in flight');
  const streamed = { ...base(), lifecycle: 'paused' }; snapshots.set(streamed);
  finish(Response.json({ success: true, snapshot: { ...base(), lifecycle: 'old reply' } })); await pending;
  assert.equal(get(snapshots), streamed, 'HTTP must not overwrite a newer stream projection');
  const old = state.mutate('candidate:test', '/api/unified-queue/executions/test', { method: 'POST', body: '{}' });
  snapshots.set(null); finish(Response.json({ success: true, status: 'requested', snapshot: base() })); await old;
  assert.equal(get(snapshots), null, 'a late response cannot republish a released profile snapshot');
  assert.match(state.actionNotice, /execution owner must validate/);
  assert.doesNotMatch(state.actionNotice, /completed|movement resumed/);
  assert.equal(state.busyAction, ''); assert.equal(state.actionError, '');
  assert.equal((calls[0].init.headers as Record<string, string>)['Content-Type'], 'application/json');

  // Unmount guard prevents post-destroy state mutation.
  const inflight = state.mutate('pause', '/api/unified-queue/control', { method: 'POST', body: '{}' });
  state.destroyed = true;
  finish(Response.json({ success: false, error: 'Late failure after unmount' }, { status: 500 }));
  await inflight;
  assert.equal(state.actionError, '');
});

test('Queue preserves request paths, candidate identity/readiness, age formatting and explicit owner stop confirmation', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const { state } = handlers(async (url, init) => { calls.push({ url, init }); return Response.json({ success: true }); });
  const task = { id: 'task / one', robotSessionId: 'body-session' };
  const now = Date.parse('2026-11-05T12:00:00Z');
  const candidate = { sessionId: 'person-session', candidateFrame: 'frame / one', terminationConfirmed: true,
    frameExpiresAt: '2026-11-05T12:01:00Z', windowExpiresAt: '2026-11-05T12:01:00Z' };
  assert.equal(state.candidateReady(candidate, now), true);
  assert.equal(state.candidateReady(candidate, Date.parse('2026-11-05T12:02:00Z')), false);
  assert.equal(state.candidateReady({ ...candidate, terminationConfirmed: false }, now), false);
  assert.equal(state.candidateReady({ ...candidate, candidateFrame: undefined }, now), false);
  assert.equal(state.candidateReady({ ...candidate, frameExpiresAt: '2000-01-01T00:00:00Z' }, now), false);
  assert.equal(state.candidateReady({ ...candidate, windowExpiresAt: 'not-a-date' }, now), false);
  assert.equal(state.age('2026-11-05T11:59:15Z', now), '45s');
  assert.equal(state.age('2026-11-05T11:55:00Z', now), '5m');
  assert.equal(state.age('invalid-date', now), '—');
  await state.cancel(task);
  await state.cancelPending();
  await state.cancelExecution('execution / one');
  await state.confirmCandidate('execution / one', candidate);
  assert.deepEqual(calls.map(call => call.url), ['/api/unified-queue/tasks/task%20%2F%20one', '/api/unified-queue/clear',
    '/api/unified-queue/executions/execution%20%2F%20one', '/api/unified-queue/executions/execution%20%2F%20one']);
  assert.deepEqual(JSON.parse(String(calls[3].init.body)), { action: 'confirm_person_candidate', sessionId: 'person-session',
    candidateFrame: 'frame / one', confirmCandidate: true, resume: true });
  await state.confirmRobotStopped(task); assert.equal(calls.length, 4);
  let prompt = ''; state.confirm = (message: string) => { prompt = message; return true; };
  await state.confirmRobotStopped(task);
  assert.equal(prompt, 'Have you checked that the robot for session "body-session" has stopped? This records your confirmation, not a device acknowledgement. Do not confirm while it is moving.');
  assert.equal(calls[4].init.method, 'DELETE'); assert.deepEqual(JSON.parse(String(calls[4].init.body)), { confirmStopped: true });
  await state.setPaused(false);
  await state.setPaused(true);
  assert.deepEqual(calls.slice(5).map(call => JSON.parse(String(call.init.body)).action), ['pause', 'resume']);
});

test('Queue reports malformed JSON, proxy error pages and rejected requests cleanly via readJsonSafe without retrying', async () => {
  let calls = 0;
  const { state } = handlers(async () => { calls++; return new Response('<!doctype html>', { status: 200, headers: { 'Content-Type': 'text/html' } }); });
  await state.mutate('pause', '/api/unified-queue/control', { method: 'POST', body: '{}' });
  assert.match(state.actionError, /JSON|Unexpected token/); assert.equal(state.busyAction, ''); assert.equal(calls, 1);
  state.apiFetch = async () => new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } });
  await state.mutate('pause', '/api/unified-queue/control', { method: 'POST', body: '{}' });
  assert.equal(state.actionError, 'Request failed: 502');
  state.apiFetch = async () => Response.json({ success: false, error: 'Candidate expired' }, { status: 409 });
  await state.mutate('candidate', '/api/unified-queue/executions/test', { method: 'POST', body: '{}' });
  assert.equal(state.actionError, 'Candidate expired'); assert.equal(state.actionNotice, '');
});
