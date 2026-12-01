import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { get } from 'svelte/store';
import {
  canWriteMemory,
  clearSecurityPolicy,
  currentMode,
  fetchSecurityPolicy,
  isOwner,
  policyStore,
  type SecurityPolicy,
} from './security-policy.js';

const ownerPolicy: SecurityPolicy = {
  canWriteMemory: true,
  canUseOperator: true,
  canChangeMode: true,
  canChangeTrust: true,
  canAccessTraining: true,
  canFactoryReset: true,
  role: 'owner',
  mode: 'dual',
  sessionId: 'owner-session',
};

const guestPolicy: SecurityPolicy = {
  canWriteMemory: false,
  canUseOperator: false,
  canChangeMode: false,
  canChangeTrust: false,
  canAccessTraining: false,
  canFactoryReset: false,
  role: 'guest',
  mode: 'emulation',
  sessionId: 'guest-session',
};

function installFetch(
  t: TestContext,
  handler: (url: string, init?: RequestInit) => Promise<Response>,
): void {
  const keys = ['fetch', '__METAHUMAN_STATIC_UI__'] as const;
  const originals = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  Object.assign(globalThis, {
    __METAHUMAN_STATIC_UI__: false,
    fetch: handler,
  });
  t.after(() => {
    clearSecurityPolicy();
    for (const key of keys) {
      const descriptor = originals.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
}

test('canWriteMemory fails closed when policy is null or a policy fetch fails', async (t) => {
  clearSecurityPolicy();
  assert.equal(get(policyStore), null);
  assert.equal(get(canWriteMemory), false, 'null policy must fail closed for memory writes');
  assert.equal(get(isOwner), false);

  let mode: 'ok' | 'http-error' | 'network-error' = 'ok';
  installFetch(t, async () => {
    if (mode === 'network-error') throw new Error('Network unavailable');
    if (mode === 'http-error') return Response.json({ error: 'Unauthorized' }, { status: 401 });
    return Response.json({ success: true, policy: ownerPolicy });
  });

  await fetchSecurityPolicy();
  assert.equal(get(canWriteMemory), true);
  assert.equal(get(isOwner), true);

  mode = 'http-error';
  await fetchSecurityPolicy();
  assert.equal(get(policyStore), null);
  assert.equal(get(canWriteMemory), false, 'HTTP failure must reset canWriteMemory to false');

  mode = 'ok';
  await fetchSecurityPolicy();
  assert.equal(get(canWriteMemory), true);

  mode = 'network-error';
  await fetchSecurityPolicy();
  assert.equal(get(policyStore), null);
  assert.equal(get(canWriteMemory), false, 'network failure must reset canWriteMemory to false');
});

test('clearSecurityPolicy aborts an in-flight fetch and discards a late owner response', async (t) => {
  let capturedSignal: AbortSignal | undefined;
  let resolveFetch!: (response: Response) => void;

  installFetch(t, async (_url, init) => {
    capturedSignal = init?.signal ?? undefined;
    return new Promise<Response>(resolve => {
      resolveFetch = resolve;
    });
  });

  const pending = fetchSecurityPolicy();
  assert.ok(capturedSignal, 'fetchSecurityPolicy must pass an AbortSignal');
  assert.equal(capturedSignal.aborted, false);

  clearSecurityPolicy();
  assert.equal(capturedSignal.aborted, true, 'clearSecurityPolicy must abort the in-flight request');
  assert.equal(get(policyStore), null);
  assert.equal(get(canWriteMemory), false);

  // Even if the transport ignores AbortSignal and resolves late with an owner policy,
  // the stale epoch must not write into policyStore.
  resolveFetch(Response.json({ success: true, policy: ownerPolicy }));
  await pending;

  assert.equal(get(policyStore), null, 'late response after clearSecurityPolicy must be discarded');
  assert.equal(get(canWriteMemory), false);
  assert.equal(get(isOwner), false);
});

test('user switch cannot inherit a prior user in-flight owner policy', async (t) => {
  const signals: Array<AbortSignal | undefined> = [];
  const resolvers: Array<(response: Response) => void> = [];

  installFetch(t, async (_url, init) => {
    signals.push(init?.signal ?? undefined);
    return new Promise<Response>(resolve => {
      resolvers.push(resolve);
    });
  });

  // User A (owner) starts a policy fetch
  const ownerFetch = fetchSecurityPolicy();
  assert.equal(signals.length, 1);

  // Switch to User B (guest): clear policy and fetch new user policy
  clearSecurityPolicy();
  assert.equal(signals[0]?.aborted, true);

  const guestFetch = fetchSecurityPolicy();
  assert.equal(signals.length, 2);
  assert.equal(signals[1]?.aborted, false);

  // Guest response arrives first
  resolvers[1](Response.json({ success: true, policy: guestPolicy }));
  await guestFetch;
  assert.equal(get(policyStore)?.role, 'guest');
  assert.equal(get(canWriteMemory), false);
  assert.equal(get(isOwner), false);

  // Owner response from prior session arrives late
  resolvers[0](Response.json({ success: true, policy: ownerPolicy }));
  await ownerFetch;
  assert.equal(get(policyStore)?.role, 'guest', 'late owner policy from previous user must not overwrite guest policy');
  assert.equal(get(canWriteMemory), false);
  assert.equal(get(isOwner), false);
});

test('newer fetchSecurityPolicy supersedes older in-flight fetch and ignores stale resolution or failure', async (t) => {
  const signals: Array<AbortSignal | undefined> = [];
  const settle: Array<{ resolve: (res: Response) => void; reject: (err: Error) => void }> = [];

  installFetch(t, async (_url, init) => {
    signals.push(init?.signal ?? undefined);
    return new Promise<Response>((resolve, reject) => {
      settle.push({ resolve, reject });
    });
  });

  // Older pre-mutation fetch (e.g. visibility refresh) starts
  const staleFetch = fetchSecurityPolicy();
  assert.equal(signals[0]?.aborted, false);

  // Post-mutation fetch (e.g. after POST /api/cognitive-mode) supersedes it
  const freshFetch = fetchSecurityPolicy();
  assert.equal(signals[0]?.aborted, true, 'newer fetch must abort the superseded fetch');
  assert.equal(signals[1]?.aborted, false);

  // Fresh fetch finishes with updated mode
  const agentPolicy: SecurityPolicy = { ...ownerPolicy, mode: 'agent' };
  settle[1].resolve(Response.json({ success: true, policy: agentPolicy }));
  await freshFetch;
  assert.equal(get(currentMode), 'agent');
  assert.equal(get(canWriteMemory), true);

  // Stale fetch settles late with an error — must NOT clear the fresh policy
  settle[0].reject(new Error('Stale request failed'));
  await staleFetch;
  assert.equal(get(currentMode), 'agent', 'superseded fetch failure must not wipe out newer policy');
  assert.equal(get(policyStore)?.mode, 'agent');

  // Verify stale late success also cannot overwrite a newer fetch
  const olderAgain = fetchSecurityPolicy();
  const newerAgain = fetchSecurityPolicy();
  settle[3].resolve(Response.json({ success: true, policy: guestPolicy }));
  await newerAgain;
  settle[2].resolve(Response.json({ success: true, policy: ownerPolicy }));
  await olderAgain;
  assert.equal(get(policyStore)?.role, 'guest', 'superseded fetch success must not overwrite newer policy');
  assert.equal(get(canWriteMemory), false);
});
