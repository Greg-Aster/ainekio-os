import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  TTSDeliveryQueueStore,
  TTS_DELIVERY_LEASE_MS,
  TTS_DELIVERY_RETRY_DELAY_MS,
  TTS_DELIVERY_MAX_AGE_MS,
  beginTTSUserTurn,
  claimNextTTS,
  getTTSQueueState,
  interruptTTSQueue,
  peekTTSQueue,
  queueTTS,
  updateTTSDelivery,
} from './delivery-queue.js';
import { initializeEncryption, lockProfile, unlockProfile } from '../security/encryption.js';
import { registerProfileStorageConfigGetter, systemPaths } from '../storage/path-builder.js';
import { getProfileStorageConfig } from '../auth/users.js';

function createTestStore() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-tts-delivery-'));
  let now = 1_000;
  let tokenSequence = 0;
  const store = new TTSDeliveryQueueStore({
    queuePath: path.join(root, 'tts-queue.json'),
    notificationPath: path.join(root, 'notifications', 'test.notify'),
    now: () => now,
    createToken: () => `lease-token-${++tokenSequence}-0123456789`,
  });
  return {
    root,
    store,
    setNow(value: number) {
      now = value;
    },
    getNow() {
      return now;
    },
  };
}

test('committed speech admission survives playback and restart without repeating the utterance', () => {
  const fixture = createTestStore();
  try {
    const identity = { id: 'checkpointed-speech', createdAt: fixture.getNow() };
    const queued = fixture.store.enqueue('One utterance.', 'conversation', 'environment-mode', 0, identity)!;
    const claim = fixture.store.claimNext('current-client');
    fixture.store.updateDelivery(queued.id, claim.item!.leaseToken, 'complete');
    const restarted = new TTSDeliveryQueueStore({ queuePath: path.join(fixture.root, 'tts-queue.json'),
      notificationPath: path.join(fixture.root, 'notifications', 'test.notify'), now: fixture.getNow });
    assert.equal(restarted.enqueue('One utterance.', 'conversation', 'environment-mode', 0, identity)?.id, queued.id);
    assert.deepEqual(restarted.peek(), []);
    assert.throws(() => restarted.enqueue('Different content.', 'conversation', 'environment-mode', 0, identity), /conflicts/);
    fixture.setNow(fixture.getNow() + TTS_DELIVERY_MAX_AGE_MS + 1);
    assert.equal(restarted.enqueue('One utterance.', 'conversation', 'environment-mode', 0, identity), null);
    assert.deepEqual(restarted.peek(), []);
  } finally { fs.rmSync(fixture.root, { recursive: true, force: true }); }
});

test('claimed speech remains durable until its matching lease completes', () => {
  const fixture = createTestStore();
  try {
    const queued = fixture.store.enqueue('Speak this automatically.', 'conversation', 'environment-mode');
    assert.ok(queued);

    const firstClaim = fixture.store.claimNext('current-client');
    assert.equal(firstClaim.item?.id, queued.id);
    assert.equal(firstClaim.item?.deliveryAttempts, 1);
    assert.equal(fixture.store.peek().length, 1, 'claiming must not remove queued speech');

    const competingClaim = fixture.store.claimNext('stale-client');
    assert.equal(competingClaim.item, null, 'a second client must not steal an active lease');
    assert.equal(competingClaim.nextCheckAt, firstClaim.item?.leaseExpiresAt);

    const wrongLease = fixture.store.updateDelivery(queued.id, 'lease-token-wrong-0123456789', 'complete');
    assert.equal(wrongLease.state, 'lease-mismatch');
    assert.equal(fixture.store.peek().length, 1);

    const completed = fixture.store.updateDelivery(
      queued.id,
      firstClaim.item!.leaseToken,
      'complete',
    );
    assert.equal(completed.state, 'completed');
    assert.deepEqual(fixture.store.peek(), []);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('an abandoned browser delivery is reclaimed after its lease expires', () => {
  const fixture = createTestStore();
  try {
    const queued = fixture.store.enqueue('Recover this response.', 'conversation', 'environment-mode');
    assert.ok(queued);
    const abandoned = fixture.store.claimNext('pre-restart-client');
    assert.ok(abandoned.item);

    fixture.setNow(fixture.getNow() + TTS_DELIVERY_LEASE_MS + 1);
    const recovered = fixture.store.claimNext('post-restart-client');
    assert.equal(recovered.item?.id, queued.id);
    assert.equal(recovered.item?.deliveryAttempts, 2);
    assert.notEqual(recovered.item?.leaseToken, abandoned.item?.leaseToken);

    const completed = fixture.store.updateDelivery(
      queued.id,
      recovered.item!.leaseToken,
      'complete',
    );
    assert.equal(completed.state, 'completed');
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('failed playback retries in order and stops at the bounded retry limit', () => {
  const fixture = createTestStore();
  try {
    const first = fixture.store.enqueue('First response.', 'conversation', 'environment-mode');
    const second = fixture.store.enqueue('Second response.', 'conversation', 'environment-mode');
    assert.ok(first && second);

    for (let attempt = 1; attempt <= 3; attempt++) {
      const claim = fixture.store.claimNext('current-client');
      assert.equal(claim.item?.id, first.id);
      assert.equal(claim.item?.deliveryAttempts, attempt);
      const retry = fixture.store.updateDelivery(first.id, claim.item!.leaseToken, 'retry');

      if (attempt < 3) {
        assert.equal(retry.state, 'retrying');
        assert.equal(fixture.store.claimNext('current-client').item, null);
        fixture.setNow(fixture.getNow() + TTS_DELIVERY_RETRY_DELAY_MS + 1);
      } else {
        assert.equal(retry.state, 'failed');
      }
    }

    const nextClaim = fixture.store.claimNext('current-client');
    assert.equal(nextClaim.item?.id, second.id, 'a failed item must not permanently block later speech');
    const queue = fixture.store.readQueue();
    assert.equal(queue.failed?.length, 1);
    assert.equal(queue.failed?.[0]?.id, first.id);
    assert.equal(queue.failed?.[0]?.failureReason, 'retry-limit');
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('a user interruption atomically removes active and pending speech across restart', () => {
  const fixture = createTestStore();
  try {
    const active = fixture.store.enqueue('Currently speaking.', 'conversation', 'environment-mode');
    const pending = fixture.store.enqueue('Still waiting.', 'conversation', 'environment-mode');
    assert.ok(active && pending);
    const claim = fixture.store.claimNext('current-client');
    assert.equal(claim.item?.id, active.id);

    const interruption = fixture.store.interrupt('barge-in', { advanceGeneration: true });
    assert.equal(interruption.interruptedCount, 2);
    assert.equal(interruption.activeCount, 1);
    assert.equal(interruption.generation, 1);
    assert.deepEqual(fixture.store.peek(), []);
    assert.equal(
      fixture.store.updateDelivery(active.id, claim.item!.leaseToken, 'retry').state,
      'missing',
      'a late playback callback must not resurrect interrupted speech',
    );

    const restarted = new TTSDeliveryQueueStore({
      queuePath: path.join(fixture.root, 'tts-queue.json'),
      notificationPath: path.join(fixture.root, 'notifications', 'test.notify'),
      now: () => fixture.getNow(),
    });
    assert.deepEqual(restarted.peek(), [], 'interrupted speech must remain gone after restart');
    assert.equal(restarted.readState().lastInterruption?.reason, 'barge-in');
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('a newer user turn rejects speech produced by an older graph generation', () => {
  const fixture = createTestStore();
  try {
    const originalGeneration = fixture.store.readState().generation;
    const turn = fixture.store.interrupt('user-input', { advanceGeneration: true });
    assert.equal(turn.generation, originalGeneration + 1);

    const stale = fixture.store.enqueue(
      'Late response from the old turn.',
      'conversation',
      'environment-mode',
      originalGeneration,
    );
    assert.equal(stale, null);

    const current = fixture.store.enqueue(
      'Response for the current turn.',
      'conversation',
      'environment-mode',
      turn.generation,
    );
    assert.ok(current);
    assert.equal(current.generation, turn.generation);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('an explicit playback interruption is terminal rather than retryable', () => {
  const fixture = createTestStore();
  try {
    const queued = fixture.store.enqueue('Do not replay me.', 'conversation', 'environment-mode');
    assert.ok(queued);
    const claim = fixture.store.claimNext('current-client');
    const result = fixture.store.updateDelivery(
      queued.id,
      claim.item!.leaseToken,
      'interrupt',
    );
    assert.equal(result.state, 'interrupted');
    assert.deepEqual(fixture.store.peek(), []);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('guest and anonymous users are rejected consistently across all exported TTS queue operations', () => {
  for (const unauthenticated of ['guest', 'anonymous', '']) {
    assert.equal(queueTTS(unauthenticated, 'No speech', 'conversation'), null);
    assert.equal(claimNextTTS(unauthenticated, 'client-1').item, null);
    assert.deepEqual(peekTTSQueue(unauthenticated), []);
    assert.equal(getTTSQueueState(unauthenticated).generation, 0);
    assert.equal(interruptTTSQueue(unauthenticated, 'manual-stop'), null);
    assert.equal(beginTTSUserTurn(unauthenticated, 'user-input'), null);
    assert.equal(updateTTSDelivery(unauthenticated, 'id-1', 'lease-token-1234567890', 'complete').state, 'missing');
  }
});

test('speech-disabled, manual-stop, and barge-in advance generation by default', () => {
  const fixture = createTestStore();
  try {
    let expectedGen = 0;
    for (const reason of ['speech-disabled', 'manual-stop', 'barge-in'] as const) {
      expectedGen += 1;
      const result = fixture.store.interrupt(reason);
      assert.equal(result.generation, expectedGen, `${reason} must advance generation by default`);
    }
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('corrupt queue JSON recovery preserves monotonic interruptionRevision and generation', () => {
  const fixture = createTestStore();
  try {
    fixture.setNow(50_000);
    const first = fixture.store.interrupt('barge-in');
    assert.equal(first.revision, 1);
    assert.equal(first.generation, 1);

    fs.writeFileSync(path.join(fixture.root, 'tts-queue.json'), '{corrupted json');
    fixture.setNow(60_000);
    const recovered = fixture.store.interrupt('manual-stop');
    assert.ok(recovered.revision > first.revision);
    assert.ok(recovered.generation > first.generation);
    assert.equal(fixture.store.readState().interruptionRevision, recovered.revision);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});

test('AES-256 profile TTS delivery queue encrypts state via storageClient and fails closed when locked', t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-tts-queue-aes-'));
  const profileRoot = path.join(base, 'alice');
  fs.mkdirSync(profileRoot, { recursive: true });
  const username = `queue-alice-${process.pid}-${Date.now()}`;
  const prevUsersDb = systemPaths.usersDb;
  const prevRun = systemPaths.run;
  const usersDb = path.join(base, 'users.json');
  fs.writeFileSync(usersDb, JSON.stringify({
    version: 1,
    users: [{
      id: 'alice-id',
      username,
      role: 'owner',
      metadata: { profileStorage: { path: profileRoot, type: 'encrypted', encryption: { type: 'aes256' } } },
    }],
  }));
  systemPaths.usersDb = usersDb;
  systemPaths.run = path.join(base, 'run');
  registerProfileStorageConfigGetter(getProfileStorageConfig);
  initializeEncryption(profileRoot, 'queue-passphrase');
  t.after(() => {
    lockProfile(profileRoot);
    systemPaths.usersDb = prevUsersDb;
    systemPaths.run = prevRun;
    fs.rmSync(base, { recursive: true, force: true });
  });

  const item = queueTTS(username, 'Secret spoken utterance.', 'conversation', 'chat');
  assert.ok(item);
  const encPath = path.join(profileRoot, 'state', 'tts-queue.json.enc');
  const plainPath = path.join(profileRoot, 'state', 'tts-queue.json');
  assert.equal(fs.existsSync(encPath), true, 'AES-256 queue must persist as tts-queue.json.enc');
  assert.equal(fs.existsSync(plainPath), false, 'AES-256 queue must never write plaintext tts-queue.json');
  assert.equal(fs.readFileSync(encPath).includes(Buffer.from('Secret spoken utterance.')), false);
  assert.equal(peekTTSQueue(username).length, 1);

  lockProfile(profileRoot);
  assert.throws(() => queueTTS(username, 'Should fail closed.', 'conversation'), /locked/i);
  assert.throws(() => peekTTSQueue(username), /locked/i);

  unlockProfile(profileRoot, 'queue-passphrase');
  assert.equal(peekTTSQueue(username).length, 1);
});

test('local TTS queue supersedes unleased inner thoughts while preserving leased playback and outward conversation capacity', () => {
  const fixture = createTestStore();
  try {
    const activeInner = fixture.store.enqueue('Currently speaking thought.', 'inner', 'environment-mode-inner');
    assert.ok(activeInner);
    const claim = fixture.store.claimNext('browser-tab');
    assert.equal(claim.item?.id, activeInner.id);

    const conv1 = fixture.store.enqueue('Hello there!', 'conversation', 'environment-mode');
    const staleInner1 = fixture.store.enqueue('Old unplayed thought 1.', 'inner', 'environment-mode-inner');
    const staleInner2 = fixture.store.enqueue('Old unplayed thought 2.', 'inner', 'environment-mode-inner');
    const latestInner = fixture.store.enqueue('Latest unplayed thought.', 'inner', 'environment-mode-inner');
    assert.ok(conv1 && staleInner1 && staleInner2 && latestInner);

    const ids = fixture.store.peek().map(item => item.id);
    assert.deepEqual(ids, [activeInner.id, conv1.id, latestInner.id], 'Unleased stale inner items are superseded while leased inner and conversation items stay');

    // Fill remaining slots up to 10 and prove outward conversation evicts unleased inner before failing
    for (let i = 0; i < 7; i++) {
      assert.ok(fixture.store.enqueue(`Outward line ${i}`, 'conversation', 'environment-mode'));
    }
    assert.equal(fixture.store.peek().length, 10);
    const convOverflow = fixture.store.enqueue('Important final reply', 'conversation', 'environment-mode');
    assert.ok(convOverflow, 'Outward conversation speech evicts unleased inner item instead of failing at 10 items');
    assert.equal(fixture.store.peek().some(item => item.id === latestInner.id), false);
  } finally {
    fs.rmSync(fixture.root, { recursive: true, force: true });
  }
});
