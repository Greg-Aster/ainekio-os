import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setAuditEnabled } from '../system/audit.js';
import { initializeEncryption, lockProfile, unlockProfile } from '../security/encryption.js';
import { registerProfileStorageConfigGetter, systemPaths } from '../storage/path-builder.js';
import { getProfileStorageConfig } from '../auth/users.js';
import type { CacheConfig } from './interface.js';
import { cacheAudio, clearCache, flushCacheMaintenance, getCachedAudio, getCacheKey, getCacheStats } from './cache.js';

test('cacheAudio serves immediate in-flight hits, writes non-blockingly without scanning existing files synchronously, and evicts in background', async () => {
  setAuditEnabled(false);
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-tts-cache-'));
  // 1 MB max limit so two ~600 KB entries trigger eviction of the oldest file
  const config: CacheConfig = { enabled: true, directory: cacheDir, maxSizeMB: 1 };

  try {
    const firstBuf = Buffer.alloc(600 * 1024, 0x41);
    const secondBuf = Buffer.alloc(600 * 1024, 0x42);

    const firstWrite = cacheAudio(config, 'first phrase', 'kokoro:onnx-v1.0:a:af_heart', 1, firstBuf);

    // Immediate read-after-write before awaiting disk I/O must hit from memory
    const immediateHit = getCachedAudio(config, 'first phrase', 'kokoro:onnx-v1.0:a:af_heart', 1);
    assert.ok(immediateHit);
    assert.equal(immediateHit.length, firstBuf.length);
    assert.equal(immediateHit[0], 0x41);

    await firstWrite;
    await flushCacheMaintenance(cacheDir);

    const firstKey = getCacheKey('first phrase', 'kokoro:onnx-v1.0:a:af_heart', 1);
    const firstPath = path.join(cacheDir, `${firstKey}.wav`);
    assert.equal(fs.existsSync(firstPath), true, 'first entry must be persisted to disk');

    const past = new Date(Date.now() - 5000);
    fs.utimesSync(firstPath, past, past);
    clearCache({ enabled: false, directory: cacheDir, maxSizeMB: 1 });
    assert.equal(getCacheStats(config).files, 1);

    await cacheAudio(config, 'second phrase', 'kokoro:onnx-v1.0:a:af_heart', 1, secondBuf);
    await flushCacheMaintenance(cacheDir);

    const secondKey = getCacheKey('second phrase', 'kokoro:onnx-v1.0:a:af_heart', 1);
    const secondPath = path.join(cacheDir, `${secondKey}.wav`);

    assert.equal(fs.existsSync(secondPath), true, 'newest entry must survive eviction');
    assert.equal(fs.existsSync(firstPath), false, 'oldest entry exceeding maxSizeMB must be evicted');
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('clearCache invalidates in-flight async writes and prevents stale file resurrection', async () => {
  setAuditEnabled(false);
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-tts-cache-clear-'));
  const config: CacheConfig = { enabled: true, directory: cacheDir, maxSizeMB: 10 };

  try {
    const pending = cacheAudio(config, 'ephemeral phrase', 'kokoro:onnx-v1.0:a:af_heart', 1, Buffer.from('RIFF-temp'));
    clearCache(config);

    assert.equal(getCachedAudio(config, 'ephemeral phrase', 'kokoro:onnx-v1.0:a:af_heart', 1), null);

    await pending;
    await flushCacheMaintenance(cacheDir);

    assert.equal(getCachedAudio(config, 'ephemeral phrase', 'kokoro:onnx-v1.0:a:af_heart', 1), null);
    const wavFiles = fs.existsSync(cacheDir) ? fs.readdirSync(cacheDir).filter(f => f.endsWith('.wav')) : [];
    assert.equal(wavFiles.length, 0);
  } finally {
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('cacheAudio handles unwritable destinations without unhandled rejection and releases staged memory', async () => {
  setAuditEnabled(false);
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-tts-cache-err-'));
  const blockingFile = path.join(tempRoot, 'not-a-directory');
  fs.writeFileSync(blockingFile, 'blocker');
  const badConfig: CacheConfig = { enabled: true, directory: blockingFile, maxSizeMB: 10 };

  try {
    await cacheAudio(badConfig, 'failing phrase', 'kokoro:onnx-v1.0:a:af_heart', 1, Buffer.from('RIFF-fail'));
    await flushCacheMaintenance(blockingFile);
    assert.equal(getCachedAudio(badConfig, 'failing phrase', 'kokoro:onnx-v1.0:a:af_heart', 1), null);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('cache creates 0o700 directories, 0o600 files, clears .tmp debris, and detects cross-process additions', async () => {
  setAuditEnabled(false);
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-tts-cache-perm-'));
  const cacheDir = path.join(parent, 'voice-cache');
  const config: CacheConfig = { enabled: true, directory: cacheDir, maxSizeMB: 10 };

  try {
    await cacheAudio(config, 'perm check', 'kokoro:onnx-v1.0:a:af_heart', 1, Buffer.from('RIFF-perm'));
    await flushCacheMaintenance(cacheDir);

    const key = getCacheKey('perm check', 'kokoro:onnx-v1.0:a:af_heart', 1);
    const filePath = path.join(cacheDir, `${key}.wav`);
    assert.equal(fs.statSync(cacheDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);

    // Simulate another process writing a new cache entry and stale .tmp file directly to disk
    const externalKey = getCacheKey('external phrase', 'kokoro:onnx-v1.0:a:af_heart', 1);
    const externalPath = path.join(cacheDir, `${externalKey}.wav`);
    fs.writeFileSync(externalPath, Buffer.from('RIFF-external'), { mode: 0o600 });
    fs.writeFileSync(path.join(cacheDir, 'orphan.tmp'), Buffer.from('stale'));
    const bumped = new Date(Date.now() + 2000);
    fs.utimesSync(cacheDir, bumped, bumped);

    assert.equal(getCacheStats(config).files, 2);
    assert.deepEqual(
      getCachedAudio(config, 'external phrase', 'kokoro:onnx-v1.0:a:af_heart', 1),
      Buffer.from('RIFF-external'),
    );

    clearCache(config);
    assert.deepEqual(fs.readdirSync(cacheDir), []);
  } finally {
    fs.rmSync(parent, { recursive: true, force: true });
  }
});

test('AES-256 profile cache encrypts audio at rest as .wav.enc and skips writes/reads when locked', async t => {
  setAuditEnabled(false);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-tts-cache-aes-'));
  const profileRoot = path.join(base, 'alice');
  const cacheDir = path.join(profileRoot, 'out', 'voice-cache');
  const username = `cache-alice-${process.pid}-${Date.now()}`;
  const prevUsersDb = systemPaths.usersDb;
  const usersDb = path.join(base, 'users.json');
  fs.mkdirSync(profileRoot, { recursive: true });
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
  registerProfileStorageConfigGetter(getProfileStorageConfig);
  initializeEncryption(profileRoot, 'tts-cache-secret');
  t.after(() => {
    lockProfile(profileRoot);
    systemPaths.usersDb = prevUsersDb;
    fs.rmSync(base, { recursive: true, force: true });
  });

  const config: CacheConfig = { enabled: true, directory: cacheDir, maxSizeMB: 10, username };
  const secretAudio = Buffer.from('RIFF-private-spoken-secret');

  await cacheAudio(config, 'private phrase', 'kokoro:onnx-v1.0:a:af_heart', 1, secretAudio);
  await flushCacheMaintenance(cacheDir);

  const key = getCacheKey('private phrase', 'kokoro:onnx-v1.0:a:af_heart', 1);
  const encPath = path.join(cacheDir, `${key}.wav.enc`);
  const plainPath = path.join(cacheDir, `${key}.wav`);
  assert.equal(fs.existsSync(encPath), true, 'AES-256 profile must persist encrypted .wav.enc');
  assert.equal(fs.existsSync(plainPath), false, 'AES-256 profile must never write plaintext .wav');
  assert.equal(fs.statSync(encPath).mode & 0o777, 0o600);
  assert.equal(fs.readFileSync(encPath).includes(secretAudio), false, 'ciphertext must not contain plaintext audio');

  // Read back from disk while unlocked
  const decrypted = getCachedAudio(config, 'private phrase', 'kokoro:onnx-v1.0:a:af_heart', 1);
  assert.deepEqual(decrypted, secretAudio);
  assert.equal(getCacheStats(config).files, 1);

  // Locking the profile blocks both reads and new writes
  lockProfile(profileRoot);
  assert.equal(getCachedAudio(config, 'private phrase', 'kokoro:onnx-v1.0:a:af_heart', 1), null);
  await cacheAudio(config, 'locked phrase', 'kokoro:onnx-v1.0:a:af_heart', 1, Buffer.from('RIFF-locked'));
  await flushCacheMaintenance(cacheDir);
  const lockedKey = getCacheKey('locked phrase', 'kokoro:onnx-v1.0:a:af_heart', 1);
  assert.equal(fs.existsSync(path.join(cacheDir, `${lockedKey}.wav`)), false);
  assert.equal(fs.existsSync(path.join(cacheDir, `${lockedKey}.wav.enc`)), false);

  // Unlocking restores decryption of existing .wav.enc
  unlockProfile(profileRoot, 'tts-cache-secret');
  assert.deepEqual(getCachedAudio(config, 'private phrase', 'kokoro:onnx-v1.0:a:af_heart', 1), secretAudio);
});
