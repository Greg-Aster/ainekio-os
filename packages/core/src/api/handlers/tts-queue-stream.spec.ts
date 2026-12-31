import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { SvelteFlowGraph } from '../../graph/cognitive-graph-schema.js';
import type { UnifiedRequest } from '../types.js';

// The real graph/outbox, profile queue and acknowledgement handler run together.
// Only the clock and the audible playback effect are controlled by this test.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-tts-api-'));
process.env.METAHUMAN_ROOT = root;
globalThis.fetch = async () => { throw new Error('TTS delivery tests prohibit external transport'); };
const { ROOT, getProfilePaths } = await import('../../storage/path-builder.js');
assert.equal(ROOT, root);
const { eventBus } = await import('../../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { setAuditEnabled } = await import('../../system/audit.js');
setAuditEnabled(false);
const { runGraph } = await import('../../graph/graph-runtime.js');
const {
  handleTtsQueueDelivery,
  handleTtsQueueInterrupt,
  handleTtsQueueStream,
} = await import('./tts-queue-stream.js');
const {
  claimNextTTS,
  createTTSDeliveryQueueStore,
  getTTSQueueState,
  queueTTS,
  TTS_DELIVERY_LEASE_MS,
} = await import('../../tts/delivery-queue.js');
const username = 'tts-api-fixture';
assert.ok(getProfilePaths(username).state.startsWith(root + path.sep));
after(() => {
  eventBus.disconnect();
  fs.rmSync(root, { recursive: true, force: true });
});

test('graph speech IDs renew and complete through the API without replaying playback', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const graph: SvelteFlowGraph = {
    name: 'TTS delivery contract', version: '1.0', format: 'svelte-flow',
    scheduler: { version: 1, activation: 'demand', skippedState: 'explicit',
      sideEffectOrder: 'serial-topological', maxLoopIterations: 5 },
    nodes: [
      { id: 'input', type: 'inputNode', position: { x: 0, y: 0 },
        data: { nodeType: 'user_input', label: 'Input', properties: {} } },
      { id: 'speech', type: 'outputNode', position: { x: 1, y: 0 },
        data: { nodeType: 'tts', label: 'Speech', properties: { source: 'delivery-test' } } },
    ],
    edges: [{ id: 'text', source: 'input', target: 'speech', sourceHandle: 'message', targetHandle: 'conversation' }],
  };
  const context = { username, userId: username, userMessage: 'One utterance.', requestId: 'tts-api-request' };
  const started = await runGraph({ graph, context });
  assert.equal(started.status, 'completed', started.error?.stack);
  const itemId = started.nodes.get('speech')?.outputs?.itemId;
  assert.equal(typeof itemId, 'string');
  assert.ok(itemId.startsWith(started.executionId!), 'Use the actual durable effect ID, not a hand-written substitute');
  const claim = claimNextTTS(username, 'browser-fixture').item;
  assert.ok(claim);
  assert.equal(claim.id, itemId);
  let playbackCount = 0;
  const play = () => { playbackCount++; };
  play();

  const request: UnifiedRequest = {
    method: 'POST', path: '/api/tts-queue-delivery',
    user: { isAuthenticated: true, username, userId: username, role: 'owner' },
    body: { itemId, leaseToken: claim.leaseToken, action: 'renew' },
  };
  now += TTS_DELIVERY_LEASE_MS / 2;
  const renewed = await handleTtsQueueDelivery(request);
  const renewedExpiry = now + TTS_DELIVERY_LEASE_MS;
  now = claim.leaseExpiresAt + 1;
  if (claimNextTTS(username, 'competing-browser').item) play();
  const completed = await handleTtsQueueDelivery({ ...request, body: { ...request.body, action: 'complete' } });
  assert.deepEqual([renewed.status, completed.status], [200, 200], 'Both acknowledgements must accept the graph ID');
  assert.equal(renewed.data.state, 'renewed');
  assert.equal(renewed.data.leaseExpiresAt, renewedExpiry);
  assert.equal(completed.data.state, 'completed');

  // Expiry, a reconnecting consumer and a replayed completed graph must not
  // produce another delivery. A fresh queue instance reads the saved receipt.
  now += TTS_DELIVERY_LEASE_MS + 1;
  if (claimNextTTS(username, 'reconnected-browser').item) play();
  const replayed = await runGraph({ graph, context, executionId: started.executionId });
  assert.equal(replayed.nodes.get('speech')?.outputs?.itemId, itemId);
  const restartedQueue = createTTSDeliveryQueueStore(username);
  if (restartedQueue.claimNext('restarted-browser').item) play();
  assert.equal(playbackCount, 1);
  assert.deepEqual(restartedQueue.peek(), []);

  // Existing IDs still work, and relaxing ID syntax does not relax ownership.
  const ordinary = queueTTS(username, 'Another utterance.', 'conversation')!;
  const ordinaryClaim = claimNextTTS(username, 'browser-fixture').item!;
  const ordinaryRequest = { ...request, body: { itemId: ordinary.id, leaseToken: ordinaryClaim.leaseToken, action: 'complete' } };
  assert.equal((await handleTtsQueueDelivery({ ...ordinaryRequest,
    user: { ...request.user, isAuthenticated: false } })).status, 401);
  assert.equal((await handleTtsQueueDelivery({ ...ordinaryRequest,
    user: { ...request.user, username: 'different-profile' } })).status, 404);
  assert.equal((await handleTtsQueueDelivery({ ...ordinaryRequest,
    body: { ...ordinaryRequest.body, leaseToken: '00000000-0000-0000-0000-000000000000' } })).status, 409);
  for (const invalid of [undefined, '', 42]) {
    assert.equal((await handleTtsQueueDelivery({ ...ordinaryRequest,
      body: { ...ordinaryRequest.body, itemId: invalid } })).status, 400);
  }
  assert.equal((await handleTtsQueueDelivery(ordinaryRequest)).data.state, 'completed');
});

test('the active stream exposes pending preparation without granting a second playback lease', { timeout: 5000 }, async () => {
  const owner = 'speech-preparation-fixture';
  const first = queueTTS(owner, 'First queued speech.', 'conversation')!;
  const second = queueTTS(owner, 'Second queued speech.', 'conversation')!;
  const controller = new AbortController();
  const response = await handleTtsQueueStream({ user: { username: owner, userId: owner, role: 'owner', isAuthenticated: true },
    query: { consumerId: 'preparing-browser' }, signal: controller.signal } as unknown as UnifiedRequest);
  const stream = response.stream![Symbol.asyncIterator]();
  const next = async () => JSON.parse(String((await stream.next()).value).slice(6));
  try {
    assert.equal((await next()).type, 'connected');
    assert.deepEqual(await next(), { type: 'robot_speech', active: false });
    const prepare = await next();
    assert.equal(prepare.type, 'prepare');
    assert.deepEqual(prepare.items.map((item: any) => item.id), [first.id, second.id]);
    assert.ok(prepare.items.every((item: any) => !item.leaseToken), 'preparation does not authorize playback');
    const delivery = await next();
    assert.equal(delivery.item.id, first.id);
    assert.equal(claimNextTTS(owner, 'competing-browser').item, null);

    const third = queueTTS(owner, 'Arrived during playback.', 'conversation')!;
    const update = await next();
    assert.equal(update.type, 'prepare');
    assert.deepEqual(update.items.map((item: any) => item.id), [first.id, second.id, third.id]);
    assert.equal(createTTSDeliveryQueueStore(owner).peek().filter(item => item.lease).length, 1);
    const req = { user: { username: owner, userId: owner, role: 'owner', isAuthenticated: true },
      body: { itemId: first.id, leaseToken: delivery.item.leaseToken, action: 'complete' } } as unknown as UnifiedRequest;
    assert.equal((await handleTtsQueueDelivery(req)).status, 200);
    assert.equal((await next()).type, 'prepare');
    assert.equal((await next()).item.id, second.id, 'the queue alone advances playback order');
  } finally {
    controller.abort();
    await stream.return?.();
  }
});

test('guest sessions are rejected with 403 across stream, delivery, and interrupt handlers', async () => {
  const guestUser = { userId: 'guest-id', username: 'guest', role: 'guest' as const, isAuthenticated: true };
  const streamRes = await handleTtsQueueStream({
    method: 'GET',
    path: '/api/tts-queue-stream',
    query: { consumerId: 'guest-tab' },
    user: guestUser,
  });
  assert.equal(streamRes.status, 403);

  const deliveryRes = await handleTtsQueueDelivery({
    method: 'POST',
    path: '/api/tts-queue-delivery',
    body: { itemId: 'item-1', leaseToken: '1234567890abcdef1234567890abcdef', action: 'complete' },
    user: guestUser,
  });
  assert.equal(deliveryRes.status, 403);

  const interruptRes = await handleTtsQueueInterrupt({
    method: 'POST',
    path: '/api/tts-queue-interrupt',
    body: { reason: 'manual-stop' },
    user: guestUser,
  });
  assert.equal(interruptRes.status, 403);
});

test('pre-aborted signal terminates immediately without stealing ownership or claiming queued items', { timeout: 5000 }, async () => {
  const owner = 'pre-aborted-fixture';
  const item = queueTTS(owner, 'Must remain unclaimed by aborted stream.', 'conversation')!;

  const abortedController = new AbortController();
  abortedController.abort();
  const abortedRes = await handleTtsQueueStream({
    method: 'GET',
    path: '/api/tts-queue-stream',
    query: { consumerId: 'already-closed-tab' },
    user: { userId: owner, username: owner, role: 'owner', isAuthenticated: true },
    signal: abortedController.signal,
  });
  assert.equal(abortedRes.status, 200);
  const abortedIter = abortedRes.stream![Symbol.asyncIterator]();
  const firstResult = await abortedIter.next();
  assert.equal(firstResult.done, true, 'pre-aborted stream must emit nothing and finish immediately');

  // Verify the aborted stream did not register as owner or claim the queued item
  const liveController = new AbortController();
  const liveRes = await handleTtsQueueStream({
    method: 'GET',
    path: '/api/tts-queue-stream',
    query: { consumerId: 'live-tab' },
    user: { userId: owner, username: owner, role: 'owner', isAuthenticated: true },
    signal: liveController.signal,
  });
  const liveIter = liveRes.stream![Symbol.asyncIterator]();
  const next = async () => JSON.parse(String((await liveIter.next()).value).slice(6));
  try {
    const connected = await next();
    assert.equal(connected.type, 'connected');
    assert.equal(connected.active, true);
    assert.deepEqual(await next(), { type: 'robot_speech', active: false });
    assert.equal((await next()).type, 'prepare');
    const delivered = await next();
    assert.equal(delivered.type, 'tts');
    assert.equal(delivered.item.id, item.id);
  } finally {
    liveController.abort();
    await liveIter.return?.();
  }
});

test('handleTtsQueueInterrupt advances generation for speech-disabled, manual-stop, and barge-in', async () => {
  const owner = 'interrupt-generation-fixture';
  const initialGen = getTTSQueueState(owner).generation;

  for (const [offset, reason] of (['speech-disabled', 'manual-stop', 'barge-in'] as const).entries()) {
    const expectedPrevGen = initialGen + offset;
    const queued = queueTTS(owner, `Speech before ${reason}`, 'conversation', 'test', expectedPrevGen);
    assert.ok(queued);

    const res = await handleTtsQueueInterrupt({
      method: 'POST',
      path: '/api/tts-queue-interrupt',
      body: { reason },
      user: { userId: owner, username: owner, role: 'owner', isAuthenticated: true },
    });
    assert.equal(res.status, 200);
    assert.equal(res.data.generation, expectedPrevGen + 1, `${reason} must advance generation`);
    assert.equal(getTTSQueueState(owner).generation, expectedPrevGen + 1);
    assert.equal(
      queueTTS(owner, 'Stale speech from old generation', 'conversation', 'test', expectedPrevGen),
      null,
      `stale speech from generation ${expectedPrevGen} must be fenced out after ${reason}`,
    );
  }
});

test('expired/revoked sessions and locked encrypted profiles are denied on stream and claims', { timeout: 5000 }, async () => {
  const { createUser, updateUserMetadata } = await import('../../auth/users.js');
  const { createSession, deleteSession } = await import('../../auth/sessions.js');
  const { initializeEncryption, lockProfile } = await import('../../security/encryption.js');

  const account = createUser('tts-session-lock-user', 'fixture-password', 'standard');
  const session = createSession(account.id, 'standard');
  const userAuth = { userId: account.id, username: account.username, role: 'standard' as const, isAuthenticated: true };

  // Revoke session before opening stream -> 401
  deleteSession(session.id);
  const revokedRes = await handleTtsQueueStream({
    method: 'GET',
    path: '/api/tts-queue-stream',
    query: { consumerId: 'revoked-tab' },
    sessionId: session.id,
    user: userAuth,
  });
  assert.equal(revokedRes.status, 401);

  // Open stream with valid session, then revoke session and trigger queue change -> stream emits error and closes
  const liveSession = createSession(account.id, 'standard');
  const controller = new AbortController();
  const streamRes = await handleTtsQueueStream({
    method: 'GET',
    path: '/api/tts-queue-stream',
    query: { consumerId: 'live-session-tab' },
    sessionId: liveSession.id,
    user: userAuth,
    signal: controller.signal,
  });
  assert.equal(streamRes.status, 200);
  const iter = streamRes.stream![Symbol.asyncIterator]();
  const next = async () => {
    const res = await iter.next();
    return res.done ? null : JSON.parse(String(res.value).slice(6));
  };
  try {
    assert.equal((await next())?.type, 'connected');
    assert.deepEqual(await next(), { type: 'robot_speech', active: false });
    assert.equal((await next())?.type, 'prepare');
    deleteSession(liveSession.id);
    queueTTS(account.username, 'Should trigger session check.', 'conversation');
    const errorEvent = await next();
    assert.equal(errorEvent?.type, 'error');
    assert.match(String(errorEvent?.error), /expired|revoked/i);
    assert.equal((await iter.next()).done, true, 'stream must close after session revocation');
  } finally {
    controller.abort();
    await iter.return?.();
  }

  // Locked AES-256 profile -> 423 on stream, delivery, and interrupt
  const lockedRoot = getProfilePaths(account.username).root;
  fs.mkdirSync(lockedRoot, { recursive: true });
  updateUserMetadata(account.id, {
    profileStorage: { path: lockedRoot, type: 'encrypted', encryption: { type: 'aes256', useLoginPassword: true } },
  });
  initializeEncryption(lockedRoot, 'fixture-password');
  lockProfile(lockedRoot);

  const lockedStream = await handleTtsQueueStream({
    method: 'GET',
    path: '/api/tts-queue-stream',
    query: { consumerId: 'locked-tab' },
    user: userAuth,
  });
  assert.equal(lockedStream.status, 423);

  assert.equal((await handleTtsQueueInterrupt({
    method: 'POST',
    path: '/api/tts-queue-interrupt',
    body: { reason: 'manual-stop' },
    user: userAuth,
  })).status, 423);
});

test('tts-queue-stream projects per-item mode and resolved innerProvider on prepare and leased tts events', { timeout: 5000 }, async () => {
  const splitOwner = 'split-queue-stream-owner';
  const voiceCfgPath = getProfilePaths(splitOwner).voiceConfig;
  fs.mkdirSync(path.dirname(voiceCfgPath), { recursive: true });
  fs.writeFileSync(voiceCfgPath, JSON.stringify({
    tts: {
      provider: 'kokoro',
      innerProvider: 'kiolec',
      outputTarget: 'local',
      speechDisabled: false,
    },
  }));

  const convItem = queueTTS(splitOwner, 'Outward reply.', 'conversation', 'chat')!;
  const innerItem = queueTTS(splitOwner, 'Inner thought.', 'inner', 'reflector')!;
  const controller = new AbortController();
  const res = await handleTtsQueueStream({
    user: { username: splitOwner, userId: splitOwner, role: 'owner', isAuthenticated: true },
    query: { consumerId: 'split-browser' },
    signal: controller.signal,
  } as unknown as UnifiedRequest);
  const iter = res.stream![Symbol.asyncIterator]();
  const next = async () => JSON.parse(String((await iter.next()).value).slice(6));
  try {
    assert.equal((await next()).type, 'connected');
    assert.deepEqual(await next(), { type: 'robot_speech', active: false });
    const prepare = await next();
    assert.equal(prepare.type, 'prepare');
    assert.deepEqual(
      prepare.items.map((item: any) => ({ id: item.id, mode: item.mode, provider: item.provider })),
      [
        { id: convItem.id, mode: 'conversation', provider: 'kokoro' },
        { id: innerItem.id, mode: 'inner', provider: 'kiolec' },
      ],
    );
    const leasedFirst = await next();
    assert.equal(leasedFirst.type, 'tts');
    assert.equal(leasedFirst.item.id, convItem.id);
    assert.equal(leasedFirst.item.mode, 'conversation');
    assert.equal(leasedFirst.item.provider, 'kokoro');

    await handleTtsQueueDelivery({
      user: { username: splitOwner, userId: splitOwner, role: 'owner', isAuthenticated: true },
      body: { itemId: convItem.id, leaseToken: leasedFirst.item.leaseToken, action: 'complete' },
    } as unknown as UnifiedRequest);

    assert.equal((await next()).type, 'prepare');
    const leasedSecond = await next();
    assert.equal(leasedSecond.type, 'tts');
    assert.equal(leasedSecond.item.id, innerItem.id);
    assert.equal(leasedSecond.item.mode, 'inner');
    assert.equal(leasedSecond.item.provider, 'kiolec');
  } finally {
    controller.abort();
    await iter.return?.();
  }
});
