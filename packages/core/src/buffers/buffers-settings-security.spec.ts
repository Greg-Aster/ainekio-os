import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { after } from 'node:test';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-buffers-settings-sec-'));
process.env.METAHUMAN_ROOT = isolatedRoot;
fs.mkdirSync(path.join(isolatedRoot, 'etc'), { recursive: true });
fs.copyFileSync(
  path.join(repo, 'etc', 'chat-settings.json'),
  path.join(isolatedRoot, 'etc', 'chat-settings.json'),
);

const { setAuditEnabled } = await import('../system/audit.js');
setAuditEnabled(false);
const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { registerProfileStorageConfigGetter, systemPaths } = await import('../storage/path-builder.js');
const { createUser, getProfileStorageConfig, updateProfileStorage } = await import('../auth/users.js');
const {
  initializeEncryption,
  lockProfile: lockAesProfile,
  unlockProfile: unlockAesProfile,
} = await import('../security/encryption.js');
const { withUserContext } = await import('../storage/context.js');
const { acquireLock, profileMemoryResetLockName } = await import('../system/locks.js');

const embeddingsModule = await import('../models/embeddings.js');
const bufferLocks = await import('./buffer-locks.js');
const convBuffer = await import('./conversation-buffer.js');
const respBuffer = await import('./response-buffer.js');
const bufferAdmission = await import('./buffer-admission.js');
const chatSettings = await import('../settings/chat-settings.js');

const lockedDirs = new Set<string>();
after(() => {
  for (const dir of lockedDirs) {
    lockAesProfile(dir);
  }
  eventBus.disconnect();
  fs.rmSync(isolatedRoot, { recursive: true, force: true });
});

function createAesProfile(username: string, password: string, role: 'owner' | 'standard' | 'guest' = 'standard') {
  const profileDir = path.join(isolatedRoot, 'profiles', username);
  fs.mkdirSync(profileDir, { recursive: true });
  registerProfileStorageConfigGetter(getProfileStorageConfig);
  const user = createUser(username, 'login-pass-123', role);
  initializeEncryption(profileDir, password);
  updateProfileStorage(user.id, {
    path: profileDir,
    type: 'encrypted',
    encryption: { type: 'aes256', unlocked: true },
  });
  lockedDirs.add(profileDir);
  return { user, profileDir };
}

// ============================================================================
// 1. Embeddings (M5, L2)
// ============================================================================

test('embeddings removes dead service wrappers and validates cosineSimilarity dimensions and finiteness', () => {
  assert.equal('embedText' in embeddingsModule, false);
  assert.equal('EmbeddingServiceError' in embeddingsModule, false);
  assert.equal('isEmbeddingServiceAvailable' in embeddingsModule, false);

  const { cosineSimilarity } = embeddingsModule;
  assert.throws(() => cosineSimilarity([1, 0], [1, 0, 0]), /dimension mismatch/i);
  assert.equal(cosineSimilarity([], []), 0);
  assert.equal(cosineSimilarity([0, 0], [1, 0]), 0);
  assert.equal(cosineSimilarity([Number.NaN, 1], [1, 0]), 0);
  assert.equal(cosineSimilarity([Number.POSITIVE_INFINITY, 1], [1, 0]), 0);
  assert.ok(Math.abs(cosineSimilarity([1, 0], [1, 0]) - 1) < 1e-12);
  assert.ok(Math.abs(cosineSimilarity([1, 0], [0, 1]) - 0) < 1e-12);
});

// ============================================================================
// 2. Buffer Locks (M4)
// ============================================================================

test('buffer-locks uses per-(username, mode) OS lock files without Atomics.wait or buffer-locks.json', async () => {
  const source = fs.readFileSync(path.join(repo, 'packages/core/src/buffers/buffer-locks.ts'), 'utf8');
  assert.doesNotMatch(source, /Atomics\.wait|SharedArrayBuffer|buffer-locks\.json/);

  const lockA = bufferLocks.acquireBufferLock('lock-user', 'conversation', 'op-a', 'win-1');
  assert.ok(lockA);
  assert.equal(fs.existsSync(path.join(systemPaths.run, 'buffer-locks.json')), false);
  assert.equal(
    bufferLocks.listActiveLocks().find(l => l.username === 'lock-user' && l.mode === 'conversation')?.lockId,
    lockA.lockId,
  );
  assert.equal(
    bufferLocks.listActiveLocks().find(l => l.username === 'lock-user' && l.mode === 'inner'),
    undefined,
  );

  // Release after 30ms while waitForBufferLock retries asynchronously without blocking the event loop
  let timerTickedWhileWaiting = false;
  setTimeout(() => {
    timerTickedWhileWaiting = true;
    bufferLocks.releaseBufferLock(lockA.lockId);
  }, 30);

  const lockB = await bufferLocks.waitForBufferLock('lock-user', 'conversation', 'op-b', 'win-2', 2000);
  assert.ok(lockB);
  assert.equal(timerTickedWhileWaiting, true, 'waitForBufferLock must yield the event loop via async backoff');
  assert.equal(bufferLocks.releaseBufferLock(lockB.lockId), true);

  // Stale dead-PID OS lock file is automatically reclaimed
  const locksDir = path.join(systemPaths.run, 'locks');
  fs.mkdirSync(locksDir, { recursive: true });
  const tempLock = bufferLocks.acquireBufferLock('stale-pid-user', 'system', 'op-stale');
  assert.ok(tempLock);
  const staleLockFile = fs.readdirSync(locksDir).find(f => f.startsWith('buffer-system-') && f.endsWith('.lock'))!;
  bufferLocks.releaseBufferLock(tempLock.lockId);
  fs.writeFileSync(path.join(locksDir, staleLockFile), JSON.stringify({ pid: 99999999, startedAt: new Date().toISOString() }));
  const reclaimed = bufferLocks.acquireBufferLock('stale-pid-user', 'system', 'op-reclaim');
  assert.ok(reclaimed, 'Dead-PID stale buffer lock must be reclaimed');
  assert.equal(bufferLocks.releaseBufferLock(reclaimed.lockId), true);

  // withBufferLock preserves fn() return value and thrown error even if lock files vanish mid-flight
  const value = await bufferLocks.withBufferLock('safe-finally', 'robot', 'return-val', () => {
    for (const f of fs.readdirSync(locksDir)) {
      if (f.startsWith('buffer-robot-')) fs.rmSync(path.join(locksDir, f), { force: true });
    }
    return 'preserved-result';
  });
  assert.equal(value, 'preserved-result');

  await assert.rejects(
    bufferLocks.withBufferLock('safe-finally', 'robot', 'throw-err', () => {
      throw new Error('primary-callback-failure');
    }),
    /primary-callback-failure/,
  );
  assert.equal(
    bufferLocks.listActiveLocks().find(l => l.username === 'safe-finally' && l.mode === 'robot'),
    undefined,
  );
});

// ============================================================================
// 3. Conversation Buffer (C1, H2, H7, M8, L1)
// ============================================================================

test('conversation-buffer encrypts at rest, fails closed when locked/fallback, resolves UUIDs consistently, and emits userId', async () => {
  assert.equal('appendToBuffer' in convBuffer, false, 'Dead export appendToBuffer must be deleted');

  const { user, profileDir } = createAesProfile('conv-aes-user', 'conv-vault-pass');

  // getBufferPathForUser must resolve UUID -> username without creating directories
  const pathByName = convBuffer.getBufferPathForUser(user.username, 'conversation');
  const pathByUuid = convBuffer.getBufferPathForUser(user.id, 'conversation');
  assert.equal(pathByUuid, pathByName);
  assert.equal(convBuffer.resolveBufferUsername(user.id), user.username);
  assert.equal(fs.existsSync(path.dirname(pathByName)), false, 'getBufferPathForUser must not create directories');

  // M8: user-message event envelope receives user.id even when written by username
  const emitted: Array<{ event: string; data: any; options: any }> = [];
  const origEmit = eventBus.emit.bind(eventBus);
  eventBus.emit = ((source: any, event: any, data: any, options: any) => {
    emitted.push({ event, data, options });
  }) as typeof eventBus.emit;
  try {
    assert.equal(await convBuffer.writeBufferEntry(user.username, 'conversation', {
      role: 'user',
      content: 'Private encrypted conversation message 42',
    }), true);
  } finally {
    eventBus.emit = origEmit;
  }

  const userMsgEvent = emitted.find(e => e.event === 'conversation.user-message.appended');
  assert.ok(userMsgEvent);
  assert.equal(userMsgEvent.options?.userId, user.id);

  // Encrypted at rest (.enc exists, plaintext .json absent, secret not in raw ciphertext)
  assert.equal(fs.existsSync(pathByName), false, 'Plaintext buffer JSON must not exist on AES-256 profile');
  assert.equal(fs.existsSync(`${pathByName}.enc`), true, 'Encrypted buffer .enc must exist on AES-256 profile');
  const rawCiphertext = fs.readFileSync(`${pathByName}.enc`, 'utf8');
  assert.equal(rawCiphertext.includes('Private encrypted conversation message 42'), false);

  // Reading by UUID or username returns decrypted entry
  assert.equal(convBuffer.loadBufferForUser(user.id, 'conversation').messages[0]?.content, 'Private encrypted conversation message 42');

  // Locked profile fails closed across read, write, clear, and retire
  lockAesProfile(profileDir);
  assert.throws(() => convBuffer.loadBufferForUser(user.username, 'conversation'), /Profile is locked/);
  await assert.rejects(() => convBuffer.writeBufferEntry(user.username, 'conversation', { role: 'user', content: 'blocked' }), /Profile is locked/);
  await assert.rejects(() => convBuffer.clearBufferForUser(user.username, 'conversation'), /Profile is locked/);
  await assert.rejects(() => convBuffer.retireBufferAdmissions(user.username, 'exec-1'), /Profile is locked/);

  // Unlock and verify locked corruption recovery writes encrypted backup and never leaks plaintext
  assert.equal(unlockAesProfile(profileDir, 'conv-vault-pass'), true);
  const { encrypt, getCachedKey } = await import('../security/encryption.js');
  const key = getCachedKey(profileDir)!;
  const corruptPayload = '{corrupt-secret-json-buffer';
  fs.writeFileSync(`${pathByName}.enc`, JSON.stringify(encrypt(corruptPayload, key)), 'utf8');

  // Read-only loadBufferForUser must NOT mutate disk or write backup
  assert.deepEqual(convBuffer.loadBufferForUser(user.username, 'conversation').messages, []);
  const stateDir = path.dirname(pathByName);
  assert.equal(fs.readdirSync(stateDir).some(name => name.includes('.corrupted-')), false);

  // Locked write recovers and stores backup encrypted (.enc) without plaintext leak
  assert.equal(await convBuffer.writeBufferEntry(user.username, 'conversation', {
    role: 'assistant',
    content: 'Recovered safely',
  }), true);
  const backupFile = fs.readdirSync(stateDir).find(name => name.includes('.corrupted-'));
  assert.ok(backupFile?.endsWith('.enc'), 'Corrupted buffer backup on AES-256 profile must be encrypted');
  assert.equal(fs.readFileSync(path.join(stateDir, backupFile!), 'utf8').includes(corruptPayload), false);

  // Read-only fallback mode blocks writes
  const fallbackUser = 'conv-fallback-user';
  registerProfileStorageConfigGetter(candidate => candidate === fallbackUser
    ? { path: path.join(isolatedRoot, 'missing-drive'), type: 'external', fallbackBehavior: 'readonly' }
    : getProfileStorageConfig(candidate));
  try {
    await assert.rejects(
      () => convBuffer.writeBufferEntry(fallbackUser, 'system', { role: 'system', content: 'blocked' }),
      /read-only fallback mode/,
    );
  } finally {
    registerProfileStorageConfigGetter(getProfileStorageConfig);
  }
});

// ============================================================================
// 4. Response Buffer (C2, H1, H3, L1)
// ============================================================================

test('response-buffer blocks path traversal, enforces storageClient encryption/locks/reset lock, and drops dead exports', () => {
  for (const dead of [
    'touchResponseBufferNotification',
    'getResponseBufferNotificationPath',
    'appendToResponseBuffer',
    'resolveResponseBuffer',
    'listResponseBuffers',
    'findActiveBufferForCard',
    'deleteResponseBuffer',
    'cleanupOldBuffers',
    'archiveOldBuffers',
    'getBufferStats',
  ]) {
    assert.equal(dead in respBuffer, false, `Dead response-buffer export must be deleted: ${dead}`);
  }

  const { user, profileDir } = createAesProfile('resp-aes-user', 'resp-vault-pass');

  // H1: Path traversal & invalid buffer IDs rejected strictly
  for (const badId of ['', '.', '..', '../escape', 'a/b', 'a\\b', 'id\0null', 'bad.json', 'x'.repeat(129)]) {
    assert.throws(() => respBuffer.loadResponseBuffer(user.username, badId), /Invalid response buffer ID/);
    assert.throws(
      () => respBuffer.appendExchangeToResponseBuffer(user.username, badId, 'u', 'a', 'act'),
      /Invalid response buffer ID/,
    );
  }

  // Read on missing buffer does not create state/response-buffers directory
  const respDir = path.join(profileDir, 'state', 'response-buffers');
  assert.equal(respBuffer.loadResponseBuffer(user.username, 'nonexistent-buffer-1'), null);
  assert.equal(fs.existsSync(respDir), false, 'loadResponseBuffer must not create directories');

  // C2: Created & updated response buffers are AES-256 encrypted at rest
  const created = respBuffer.createResponseBuffer(
    user.username,
    'curiosity_response',
    'q-1',
    'Secret card prompt',
  );
  const encPath = path.join(respDir, `${created.id}.json.enc`);
  assert.equal(fs.existsSync(encPath), true);
  assert.equal(fs.existsSync(path.join(respDir, `${created.id}.json`)), false);
  assert.equal(fs.readFileSync(encPath, 'utf8').includes('Secret card prompt'), false);

  const updated = respBuffer.appendExchangeToResponseBuffer(
    user.username,
    created.id,
    'Secret user reply',
    'Secret assistant reply',
    'Answered',
  );
  assert.equal(updated?.exchanges.length, 2);
  assert.equal(respBuffer.loadResponseBuffer(user.username, created.id)?.exchanges[0]?.content, 'Secret user reply');

  // H3: Holding the per-buffer OS lock serializes concurrent mutations (fails closed instead of lost update)
  const bufLockName = `response-buffer-${createHash('sha256').update(`${user.username}\0${created.id}`).digest('hex')}`;
  const heldBufLock = acquireLock(bufLockName, { exitOnSignal: false });
  try {
    assert.throws(
      () => respBuffer.appendExchangeToResponseBuffer(user.username, created.id, 'u2', 'a2', 'act2'),
      /locked by another operation/,
    );
  } finally {
    heldBufLock.release();
  }

  // H3: Active profile memory reset lock blocks mutations
  const resetLock = acquireLock(profileMemoryResetLockName(user.username), { exitOnSignal: false });
  try {
    assert.throws(
      () => respBuffer.createResponseBuffer(user.username, 'curiosity_response', 'q-2', 'Card'),
      /resetting its memory/,
    );
    assert.throws(
      () => respBuffer.appendExchangeToResponseBuffer(user.username, created.id, 'u', 'a', 'act'),
      /resetting its memory/,
    );
  } finally {
    resetLock.release();
  }

  // C2: Locked AES-256 profile fails closed on read, create, and append
  lockAesProfile(profileDir);
  assert.throws(() => respBuffer.loadResponseBuffer(user.username, created.id), /Profile is locked/);
  assert.throws(() => respBuffer.createResponseBuffer(user.username, 'curiosity_response', 'q-3', 'Card'), /Profile is locked/);
  assert.throws(
    () => respBuffer.appendExchangeToResponseBuffer(user.username, created.id, 'u', 'a', 'act'),
    /Profile is locked/,
  );

  // C2: Read-only fallback blocks writes
  const fallbackUser = 'resp-fallback-user';
  registerProfileStorageConfigGetter(candidate => candidate === fallbackUser
    ? { path: path.join(isolatedRoot, 'missing-resp-drive'), type: 'external', fallbackBehavior: 'readonly' }
    : getProfileStorageConfig(candidate));
  try {
    assert.throws(
      () => respBuffer.createResponseBuffer(fallbackUser, 'curiosity_response', 'q-4', 'Card'),
      /read-only fallback mode/,
    );
  } finally {
    registerProfileStorageConfigGetter(getProfileStorageConfig);
  }
});

// ============================================================================
// 5. Buffer Admission (M2)
// ============================================================================

test('buffer-admission rejects guest write admissions and does not match activeContext on activeProfile', async () => {
  const alice = createUser('admission-alice', 'alice-pass-123', 'standard');
  const guest = createUser('admission-guest', 'guest-pass-123', 'guest');
  const bob = createUser('admission-bob', 'bob-pass-123', 'standard');

  // Guest context viewing alice via activeProfile must be rejected
  await withUserContext(
    { userId: guest.id, username: guest.username, role: 'guest', activeProfile: alice.username },
    async () => {
      await assert.rejects(
        () => bufferAdmission.submitSystemEvent(alice.username, 'Guest trying to inject system event'),
        /Guest accounts cannot perform system buffer admission/,
      );
      await assert.rejects(
        () => bufferAdmission.submitInnerDialogue(alice.username, { role: 'thought', content: 'Guest thought' }),
        /Guest accounts cannot perform inner buffer admission/,
      );
      await assert.rejects(
        () => bufferAdmission.submitRobotBridgeRecord(alice.username, { status: 'completed', message: 'Guest robot' }),
        /Guest accounts cannot perform robot buffer admission/,
      );
    },
  );

  // Guest account targeted outside request context must also be rejected
  await assert.rejects(
    () => bufferAdmission.submitSystemEvent(guest.username, 'Direct guest write'),
    /Guest accounts cannot perform system buffer admission/,
  );

  // Standard user viewing alice via activeProfile must NOT split writes under bob's context
  await withUserContext(
    { userId: bob.id, username: bob.username, role: 'standard', activeProfile: alice.username },
    async () => {
      assert.equal(await bufferAdmission.submitSystemEvent(alice.username, 'Targeted to Alice only'), true);
    },
  );
  assert.equal(convBuffer.loadBufferForUser(alice.username, 'system').messages.length, 1);
  assert.equal(convBuffer.loadBufferForUser(bob.username, 'system').messages.length, 0);
});

// ============================================================================
// 6. Chat Settings (C3, H6, M5)
// ============================================================================

test('chat-settings routes through storageClient, blocks global overwrite/locked bypass, and blocks prototype pollution', async () => {
  const globalPath = path.join(isolatedRoot, 'etc', 'chat-settings.json');
  const originalGlobalRaw = fs.readFileSync(globalPath, 'utf8');

  const { user, profileDir } = createAesProfile('settings-aes-user', 'settings-vault-pass');
  const ctxUser = { userId: user.id, username: user.username, role: 'owner' };

  // Without user context, writes fail closed and never touch global chat-settings.json
  assert.throws(
    () => chatSettings.saveChatSettings({ conversationBufferLimit: 40 }, 'attacker'),
    /requires an authenticated user profile/,
  );
  assert.throws(
    () => chatSettings.applyPreset('focused', 'attacker'),
    /requires an authenticated user profile/,
  );
  assert.equal(fs.readFileSync(globalPath, 'utf8'), originalGlobalRaw);

  await withUserContext(ctxUser, async () => {
    // ENOENT on user settings falls back to global template cleanly
    const initialConfig = chatSettings.getChatSettingsConfig();
    assert.equal(initialConfig.settings.conversationBufferLimit.value, 30);
    assert.equal(chatSettings.getChatSettingsScope().hasUserOverride, false);

    // H6: Prototype pollution, arrays, unknown/retired keys, wrong types, out-of-range numbers rejected
    const protoPayload = JSON.parse('{"__proto__":{"polluted":true}}');
    assert.throws(
      () => chatSettings.saveChatSettings(protoPayload, user.username),
      err => err instanceof chatSettings.ChatSettingsValidationError,
    );
    assert.equal(({} as Record<string, unknown>).polluted, undefined);

    for (const badUpdates of [
      null,
      [],
      ['conversationBufferLimit'],
      { constructor: { polluted: true } },
      { toString: 'bad' },
      { unknownSetting: 1 },
      { temperature: 0.5 },
      { contextInfluence: 0.5 },
      { historyInfluence: 0.6 },
      { facetInfluence: 0.7 },
      { semanticSearchThreshold: 0.62 },
      { maxContextChars: 900 },
      { userInputPriority: true },
      { conversationBufferLimit: '30' },
      { conversationBufferLimit: Number.NaN },
      { conversationBufferLimit: 4 },
      { conversationBufferLimit: 501 },
      { conversationBufferLimit: 10.5 },
      { unifiedConsciousness: 'true' },
    ]) {
      assert.throws(
        () => chatSettings.saveChatSettings(badUpdates as any, user.username),
        err => err instanceof chatSettings.ChatSettingsValidationError,
        `Must reject invalid updates: ${JSON.stringify(badUpdates)}`,
      );
    }

    // M5: Prototype-inherited and unknown preset names rejected with ChatSettingsValidationError
    for (const badPreset of ['', '   ', '__proto__', 'constructor', 'toString', 'valueOf', 'does-not-exist']) {
      assert.throws(
        () => chatSettings.applyPreset(badPreset, user.username),
        err => err instanceof chatSettings.ChatSettingsValidationError,
        `Must reject invalid preset: ${badPreset}`,
      );
    }

    // Valid write encrypts user etc/chat-settings.json.enc at rest and leaves global file untouched
    chatSettings.saveChatSettings({ innerBufferLimit: 137, conversationBufferLimit: 40, unifiedConsciousness: true }, user.username);
    const encSettingsPath = path.join(profileDir, 'etc', 'chat-settings.json.enc');
    assert.equal(fs.existsSync(encSettingsPath), true);
    assert.equal(fs.existsSync(path.join(profileDir, 'etc', 'chat-settings.json')), false);
    assert.equal(fs.readFileSync(encSettingsPath, 'utf8').includes('137'), false);
    assert.equal(fs.readFileSync(globalPath, 'utf8'), originalGlobalRaw);

    const loaded = chatSettings.loadChatSettings();
    assert.equal(loaded.innerBufferLimit, 137);
    assert.equal(loaded.conversationBufferLimit, 40);
    assert.equal(loaded.unifiedConsciousness, true);
    assert.equal(chatSettings.getChatSettingsScope().scope, 'user');

    // Valid preset application works and persists encrypted
    const presetApplied = chatSettings.applyPreset('minimal', user.username);
    assert.equal(presetApplied.conversationBufferLimit, 10);
    assert.equal(chatSettings.getChatSettingsConfig().activePreset, 'minimal');

    // C3: Locking AES-256 profile fails closed everywhere — never returns defaults or overwrites global!
    lockAesProfile(profileDir);
    assert.throws(() => chatSettings.loadChatSettings(), /Profile is locked/);
    assert.throws(() => chatSettings.loadChatSettingsForUser(user.username), /Profile is locked/);
    assert.throws(() => chatSettings.getChatSettingsConfig(), /Profile is locked/);
    assert.throws(() => chatSettings.getChatSettingsScope(), /Profile is locked/);
    assert.throws(() => chatSettings.saveChatSettings({ conversationBufferLimit: 25 }, user.username), /Profile is locked/);
    assert.throws(() => chatSettings.applyPreset('balanced', user.username), /Profile is locked/);
    assert.equal(fs.readFileSync(globalPath, 'utf8'), originalGlobalRaw, 'Locked profile writes must never overwrite global settings');

    // Unlocking restores settings cleanly
    assert.equal(unlockAesProfile(profileDir, 'settings-vault-pass'), true);
    assert.equal(chatSettings.loadChatSettingsForUser(user.username).conversationBufferLimit, 10);
  });

  // Read-only fallback blocks writes and never overwrites global settings
  const fallbackUser = 'settings-fallback-user';
  registerProfileStorageConfigGetter(candidate => candidate === fallbackUser
    ? { path: path.join(isolatedRoot, 'missing-settings-drive'), type: 'external', fallbackBehavior: 'readonly' }
    : getProfileStorageConfig(candidate));
  try {
    await withUserContext({ userId: fallbackUser, username: fallbackUser, role: 'owner' }, async () => {
      assert.throws(
        () => chatSettings.saveChatSettings({ conversationBufferLimit: 25 }, fallbackUser),
        /read-only fallback mode/,
      );
      assert.throws(
        () => chatSettings.applyPreset('focused', fallbackUser),
        /read-only fallback mode/,
      );
    });
    assert.equal(fs.readFileSync(globalPath, 'utf8'), originalGlobalRaw);
  } finally {
    registerProfileStorageConfigGetter(getProfileStorageConfig);
  }
});
