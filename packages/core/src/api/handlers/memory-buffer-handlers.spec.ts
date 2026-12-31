import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../..');
const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-mem-buf-handlers-'));
process.env.METAHUMAN_ROOT = isolatedRoot;
fs.mkdirSync(path.join(isolatedRoot, 'etc'), { recursive: true });
fs.copyFileSync(
  path.join(repoRoot, 'etc', 'chat-settings.json'),
  path.join(isolatedRoot, 'etc', 'chat-settings.json'),
);
fs.writeFileSync(
  path.join(isolatedRoot, 'etc', 'embeddings.json'),
  JSON.stringify({ enabled: true, model: 'fixture-embed', provider: 'llama-cpp', indexContentMode: 'user' }, null, 2),
);

const { setAuditEnabled } = await import('../../system/audit.js');
setAuditEnabled(false);
const { eventBus } = await import('../../infrastructure/event-bus/client.js');
eventBus.disconnect();

const { registerProfileStorageConfigGetter, systemPaths } = await import('../../storage/path-builder.js');
const { createUser, getProfileStorageConfig, updateProfileStorage } = await import('../../auth/users.js');
const { initializeEncryption, lockProfile, unlockProfile } = await import('../../security/encryption.js');
const { withUserContext } = await import('../../storage/context.js');
const { acquireLock, profileMemoryResetLockName } = await import('../../system/locks.js');
const { acquireBufferLock, releaseBufferLock } = await import('../../buffers/buffer-locks.js');
const { captureEventWithDetails, clearMemoryCaptureCache, createTask } = await import('../../memory/memory.js');
const { writeCuratedMemory } = await import('../../nodes/curator/curated-store.js');
const { CURATOR_POLICY_VERSION } = await import('../../nodes/curator/contracts.js');
const { loadIndex, saveIndex } = await import('../../memory/vector-index.js');
const { getBufferNotificationPath, writeBufferEntry } = await import('../../buffers/conversation-buffer.js');
const { closeSessionDatabase, createSession, deleteSession } = await import('../../auth/sessions.js');
const { storageClient } = await import('../../storage/storage-client.js');

const { handleCapture } = await import('./memories.js');
const { handleGetAllMemories } = await import('./memories-all.js');
const { handleDeleteMemory } = await import('./memories-delete.js');
const { handleValidateMemory } = await import('./memories-validate.js');
const { handleGetMemoryContent, handlePutMemoryContent } = await import('./memory-content.js');
const { handleGetIndex, handleBuildIndex } = await import('./vector-index.js');
const { handleGetEmbeddingsConfig, handleUpdateEmbeddingsConfig } = await import('./embeddings.js');
const { handleGetBuffer, handleClearBuffer } = await import('./conversation.js');
const { handleBufferStream } = await import('./buffer-stream.js');
const {
  handleGetChatSettings,
  handleUpdateChatSettings,
  handleApplyChatPreset,
} = await import('./chat-settings.js');

registerProfileStorageConfigGetter(getProfileStorageConfig);

const lockedDirs = new Set<string>();
after(() => {
  for (const dir of lockedDirs) {
    lockProfile(dir);
  }
  closeSessionDatabase();
  eventBus.disconnect();
  fs.rmSync(isolatedRoot, { recursive: true, force: true });
});

function createTestAccount(
  username: string,
  role: 'owner' | 'standard' | 'guest' = 'standard',
  options: { encrypted?: boolean; fallbackReadonly?: boolean; password?: string } = {},
) {
  const user = createUser(username, role === 'guest' ? '' : 'login-pass-123', role);
  const profileDir = path.join(isolatedRoot, 'profiles', username);
  fs.mkdirSync(profileDir, { recursive: true });
  const encPassword = options.password ?? 'enc-pass-123';

  if (options.fallbackReadonly) {
    updateProfileStorage(user.id, {
      path: path.join(isolatedRoot, `missing-mount-${username}`),
      type: 'external',
      fallbackBehavior: 'readonly',
    });
  } else if (options.encrypted) {
    initializeEncryption(profileDir, encPassword);
    updateProfileStorage(user.id, {
      path: profileDir,
      type: 'encrypted',
      encryption: { type: 'aes256', unlocked: true },
    });
    lockedDirs.add(profileDir);
  } else {
    updateProfileStorage(user.id, {
      path: profileDir,
      type: 'internal',
    });
  }

  return {
    user,
    profileDir,
    encPassword,
    auth: {
      userId: user.id,
      username: user.username,
      role: user.role,
      isAuthenticated: true as const,
    },
  };
}

const unauthUser = { userId: '', username: '', role: 'guest' as const, isAuthenticated: false };
const guestAccount = createTestAccount('guest', 'guest');
const ownerAccount = createTestAccount('fixture-owner', 'owner', { encrypted: true });

test('POST /api/capture enforces auth, guest denial, input validation, real eventId, and 423 on locked profile', async () => {
  const acct = createTestAccount('capture-aes-user', 'standard', { encrypted: true });
  const fallbackAcct = createTestAccount('capture-ro-user', 'standard', { fallbackReadonly: true });

  assert.equal((await handleCapture({ method: 'POST', path: '/api/capture', body: { content: 'hi' }, user: unauthUser })).status, 401);
  assert.equal((await handleCapture({ method: 'POST', path: '/api/capture', body: { content: 'hi' }, user: guestAccount.auth })).status, 403);

  // Input type validation -> 400
  for (const badBody of [
    {},
    { content: '   ' },
    { content: 123 },
    { content: 'valid', type: 42 },
    { content: 'valid', type: '' },
    { content: 'valid', tags: 'not-an-array' },
    { content: 'valid', tags: ['ok', 5] },
    { content: 'valid', entities: { name: 'bad' } },
    { content: 'valid', entities: ['ok', null] },
    ['array-body'],
  ]) {
    const res = await handleCapture({ method: 'POST', path: '/api/capture', body: badBody, user: acct.auth });
    assert.equal(res.status, 400, `Expected 400 for body=${JSON.stringify(badBody)}`);
  }

  // Successful capture returns canonical eventId, never raw server file path
  const ok = await handleCapture({
    method: 'POST',
    path: '/api/capture',
    body: { content: 'Captured encrypted memory note', type: 'observation', tags: ['alpha'], entities: ['beta'] },
    user: acct.auth,
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.success, true);
  assert.match(ok.data.eventId, /^evt-/);
  assert.equal(ok.data.eventId.includes('/'), false);
  assert.equal(ok.data.eventId.includes('.json'), false);

  // Read-only fallback returns 409
  const roRes = await handleCapture({
    method: 'POST',
    path: '/api/capture',
    body: { content: 'Must not write in fallback' },
    user: fallbackAcct.auth,
  });
  assert.equal(roRes.status, 409);

  // Active memory reset lock returns 409
  const resetLock = acquireLock(profileMemoryResetLockName(acct.user.username), { exitOnSignal: false });
  try {
    const resetRes = await handleCapture({
      method: 'POST',
      path: '/api/capture',
      body: { content: 'Blocked during reset' },
      user: acct.auth,
    });
    assert.equal(resetRes.status, 409);
  } finally {
    resetLock.release();
  }

  // Locked AES-256 profile returns 423
  lockProfile(acct.profileDir);
  try {
    const lockedRes = await handleCapture({
      method: 'POST',
      path: '/api/capture',
      body: { content: 'Blocked while locked' },
      user: acct.auth,
    });
    assert.equal(lockedRes.status, 423);
  } finally {
    unlockProfile(acct.profileDir, acct.encPassword);
    clearMemoryCaptureCache(acct.user.username);
  }
});

test('GET /api/memories_all enumerates encrypted episodic, curated, and active tasks and returns 423 when locked', async () => {
  const acct = createTestAccount('memories-all-aes', 'standard', { encrypted: true });

  assert.equal((await handleGetAllMemories({ method: 'GET', path: '/api/memories_all', user: unauthUser })).status, 401);
  assert.equal((await handleGetAllMemories({ method: 'GET', path: '/api/memories_all', user: guestAccount.auth })).status, 403);

  const captured = captureEventWithDetails('Encrypted episodic entry for browser', {
    username: acct.user.username,
    type: 'observation',
    tags: ['enc-tag'],
  });
  assert.equal(captured.encrypted, true);

  await withUserContext(acct.auth, () => createTask('Encrypted browser task', { priority: 'P1' }));
  writeCuratedMemory(acct.user.username, {
    id: 'cur-aes-1',
    originalTimestamp: '2026-11-01T10:00:00.000Z',
    curatedAt: '2026-11-01T11:00:00.000Z',
    sourceMemoryIds: [captured.eventId],
    userMessage: 'What is our plan?',
    assistantResponse: 'Test encrypted memories_all cleanly.',
    conversationalEssence: 'Encrypted curated conversation',
    context: 'Testing encrypted memory browser inventory',
    flags: [],
    suitableForTraining: true,
    cognitiveMode: 'dual',
    cognitiveModeSource: 'metadata',
    memoryType: 'conversation',
    provenance: {
      kind: 'recorded-exchange',
      policyVersion: CURATOR_POLICY_VERSION,
      sourceHashes: { [captured.eventId]: 'a'.repeat(64) },
    },
  });

  const unlockedRes = await handleGetAllMemories({ method: 'GET', path: '/api/memories_all', user: acct.auth });
  assert.equal(unlockedRes.status, 200);
  assert.equal(unlockedRes.data.episodic.length, 1);
  assert.equal(unlockedRes.data.episodic[0].id, captured.eventId);
  assert.equal(unlockedRes.data.episodic[0].relPath.endsWith('.json'), true);
  assert.equal(unlockedRes.data.episodic[0].relPath.endsWith('.enc'), false);
  assert.equal(unlockedRes.data.tasks.length, 1);
  assert.equal(unlockedRes.data.tasks[0].title, 'Encrypted browser task');
  assert.equal(unlockedRes.data.curated.length, 1);
  assert.equal(unlockedRes.data.curated[0].name, 'Encrypted curated conversation');

  // Lock profile -> HTTP 423
  lockProfile(acct.profileDir);
  try {
    const lockedRes = await handleGetAllMemories({ method: 'GET', path: '/api/memories_all', user: acct.auth });
    assert.equal(lockedRes.status, 423);
  } finally {
    unlockProfile(acct.profileDir, acct.encPassword);
  }
});

test('POST /api/memories/validate and /api/memories/delete enforce confinement, encryption, vector index sync, and audit logging', async () => {
  const acct = createTestAccount('mut-aes-user', 'standard', { encrypted: true });
  const other = createTestAccount('mut-other-user', 'standard');

  const cap1 = captureEventWithDetails('Encrypted memory to validate and delete', {
    username: acct.user.username,
    type: 'observation',
  });
  const cap2 = captureEventWithDetails('Legacy path episodic memory', {
    username: acct.user.username,
    type: 'observation',
  });
  const rel1 = path.relative(path.join(acct.profileDir, 'memory', 'episodic'), cap1.filePath).replace(/\\/g, '/').replace(/\.enc$/, '');
  const rel2 = path.relative(path.join(acct.profileDir, 'memory', 'episodic'), cap2.filePath).replace(/\\/g, '/').replace(/\.enc$/, '');

  // Seed vector index with cap1 so deletion must remove it
  saveIndex({
    meta: { model: 'fixture-embed', provider: 'llama-cpp', createdAt: new Date().toISOString(), items: 1, dimensions: 2 },
    data: [{
      id: cap1.eventId,
      path: cap1.filePath,
      type: 'episodic',
      memoryType: 'observation',
      timestamp: cap1.timestamp,
      text: 'Encrypted memory to validate and delete',
      vector: [1, 0],
    }],
  }, undefined, acct.user.username);

  // Auth & guest checks
  assert.equal((await handleValidateMemory({ method: 'POST', path: '/api/memories/validate', body: { relPath: `profile:memory/episodic/${rel1}`, status: 'correct' }, user: unauthUser })).status, 401);
  assert.equal((await handleValidateMemory({ method: 'POST', path: '/api/memories/validate', body: { relPath: `profile:memory/episodic/${rel1}`, status: 'correct' }, user: guestAccount.auth })).status, 403);
  assert.equal((await handleDeleteMemory({ method: 'POST', path: '/api/memories/delete', body: { relPath: `profile:memory/episodic/${rel1}` }, user: unauthUser })).status, 401);
  assert.equal((await handleDeleteMemory({ method: 'POST', path: '/api/memories/delete', body: { relPath: `profile:memory/episodic/${rel1}` }, user: guestAccount.auth })).status, 403);

  // Cross-user, traversal, non-episodic, and symlink escape must NEVER return 500
  const outsideFile = path.join(isolatedRoot, 'outside-target.json');
  fs.writeFileSync(outsideFile, JSON.stringify({ id: 'ext', timestamp: new Date().toISOString(), content: 'secret' }));
  const symlinkTarget = path.join(acct.profileDir, 'memory', 'episodic', 'escape-link.json');
  fs.mkdirSync(path.dirname(symlinkTarget), { recursive: true });
  fs.symlinkSync(outsideFile, symlinkTarget);

  for (const [badPath, expectedStatuses] of [
    [`profiles/${other.user.username}/memory/episodic/2026/01/01/x.json`, [403]],
    ['profile:memory/episodic/../../persona/core.json', [403]],
    ['/etc/passwd', [403]],
    ['profile:persona/core.json', [400]],
    ['profile:memory/episodic/escape-link.json', [403]],
  ] as const) {
    const valRes = await handleValidateMemory({ method: 'POST', path: '/api/memories/validate', body: { relPath: badPath, status: 'correct' }, user: acct.auth });
    assert.ok((expectedStatuses as readonly number[]).includes(valRes.status), `validate ${badPath} got ${valRes.status}`);
    const delRes = await handleDeleteMemory({ method: 'POST', path: '/api/memories/delete', body: { relPath: badPath }, user: acct.auth });
    assert.ok((expectedStatuses as readonly number[]).includes(delRes.status), `delete ${badPath} got ${delRes.status}`);
  }
  assert.equal(fs.existsSync(outsideFile), true, 'symlink escape must not delete outside file');

  // Missing file -> 404
  assert.equal((await handleValidateMemory({ method: 'POST', path: '/api/memories/validate', body: { relPath: 'profile:memory/episodic/2026/01/01/missing.json', status: 'correct' }, user: acct.auth })).status, 404);
  assert.equal((await handleDeleteMemory({ method: 'POST', path: '/api/memories/delete', body: { relPath: 'profile:memory/episodic/2026/01/01/missing.json' }, user: acct.auth })).status, 404);

  // Locked profile -> 423
  lockProfile(acct.profileDir);
  try {
    assert.equal((await handleValidateMemory({ method: 'POST', path: '/api/memories/validate', body: { relPath: `profile:memory/episodic/${rel1}`, status: 'correct' }, user: acct.auth })).status, 423);
    assert.equal((await handleDeleteMemory({ method: 'POST', path: '/api/memories/delete', body: { relPath: `profile:memory/episodic/${rel1}` }, user: acct.auth })).status, 423);
  } finally {
    unlockProfile(acct.profileDir, acct.encPassword);
  }

  // Enable audit briefly to verify auditDataChange emissions
  setAuditEnabled(true);
  try {
    // Validate encrypted memory via memory/episodic/... format
    const valOk = await handleValidateMemory({
      method: 'POST',
      path: '/api/memories/validate',
      body: { relPath: `memory/episodic/${rel1}`, status: 'correct' },
      user: acct.auth,
    });
    assert.equal(valOk.status, 200);
    assert.equal(valOk.data.validation.status, 'correct');
    assert.equal(fs.existsSync(cap1.filePath.replace(/\.enc$/, '')), false, 'must not create plaintext shadow');

    // Delete encrypted memory via profile:... format -> removes file AND removes from SQLite vector index
    const delOk = await handleDeleteMemory({
      method: 'POST',
      path: '/api/memories/delete',
      body: { relPath: `profile:memory/episodic/${rel1}` },
      user: acct.auth,
    });
    assert.equal(delOk.status, 200);
    assert.equal(delOk.data.indexRemoved, true);
    assert.equal(fs.existsSync(cap1.filePath), false);
    const updatedIndex = loadIndex(undefined, acct.user.username);
    assert.equal(updatedIndex?.data.length, 0);

    // Legacy profiles/<self>/memory/episodic/... format also works
    const delLegacy = await handleDeleteMemory({
      method: 'POST',
      path: '/api/memories/delete',
      body: { relPath: `profiles/${acct.user.username}/memory/episodic/${rel2}` },
      user: acct.auth,
    });
    assert.equal(delLegacy.status, 200);
    assert.equal(fs.existsSync(cap2.filePath), false);
  } finally {
    setAuditEnabled(false);
  }

  const todayAudit = path.join(systemPaths.logs, 'audit', `${new Date().toISOString().slice(0, 10)}.ndjson`);
  const auditLines = fs.readFileSync(todayAudit, 'utf8');
  assert.match(auditLines, /api\/memories\/validate/);
  assert.match(auditLines, /api\/memories\/delete/);
});

test('GET/PUT /api/memory-content enforces strict allowlist, JSON validation, symlink checks, encryption, and 423 lock status', async () => {
  const acct = createTestAccount('content-aes-user', 'standard', { encrypted: true });
  const other = createTestAccount('content-other-user', 'standard');

  const cap = captureEventWithDetails('Original editable encrypted memory', {
    username: acct.user.username,
    type: 'observation',
  });
  const episodicRel = path.relative(path.join(acct.profileDir, 'memory', 'episodic'), cap.filePath).replace(/\\/g, '/').replace(/\.enc$/, '');

  // Create allowlisted & forbidden fixture files
  const writePersona = storageClient.writeSync({
    username: acct.user.username,
    category: 'config',
    subcategory: 'persona',
    relativePath: 'core.json',
    data: JSON.stringify({ identity: { name: 'Fixture' } }),
    encoding: 'utf8',
  });
  assert.equal(writePersona.success, true);

  fs.mkdirSync(path.join(acct.profileDir, 'etc'), { recursive: true });
  fs.writeFileSync(path.join(acct.profileDir, 'etc', 'secret.json'), '{"token":"secret"}');
  fs.mkdirSync(path.join(acct.profileDir, 'persona', 'recovery-codes'), { recursive: true });
  fs.writeFileSync(path.join(acct.profileDir, 'persona', 'recovery-codes', 'codes.json'), '{"codes":[]}');
  fs.writeFileSync(path.join(acct.profileDir, 'persona', 'users.json'), '{"users":[]}');
  fs.mkdirSync(path.join(acct.profileDir, 'memory', 'index'), { recursive: true });
  fs.writeFileSync(path.join(acct.profileDir, 'memory', 'index', 'embeddings.sqlite'), 'sqlite-bytes');

  const outsideSecret = path.join(isolatedRoot, 'outside-content.json');
  fs.writeFileSync(outsideSecret, '{"secret":true}');
  const symlinkInEpisodic = path.join(acct.profileDir, 'memory', 'episodic', 'link.json');
  fs.symlinkSync(outsideSecret, symlinkInEpisodic);

  // Auth & guest checks
  assert.equal((await handleGetMemoryContent({ method: 'GET', path: '/api/memory-content', query: { relPath: `profile:memory/episodic/${episodicRel}` }, user: unauthUser })).status, 401);
  assert.equal((await handleGetMemoryContent({ method: 'GET', path: '/api/memory-content', query: { relPath: `profile:memory/episodic/${episodicRel}` }, user: guestAccount.auth })).status, 403);
  assert.equal((await handlePutMemoryContent({ method: 'PUT', path: '/api/memory-content', body: { relPath: `profile:memory/episodic/${episodicRel}`, content: '{}' }, user: unauthUser })).status, 401);
  assert.equal((await handlePutMemoryContent({ method: 'PUT', path: '/api/memory-content', body: { relPath: `profile:memory/episodic/${episodicRel}`, content: '{}' }, user: guestAccount.auth })).status, 403);

  // Forbidden paths -> 403 on BOTH GET and PUT
  for (const forbiddenPath of [
    'profile:etc/secret.json',
    'profile:.encryption-meta.json',
    'profile:memory/index/embeddings.sqlite',
    'profile:persona/users.json',
    'profile:persona/recovery-codes/codes.json',
    `profiles/${other.user.username}/memory/episodic/2026/01/01/x.json`,
    'etc/embeddings.json',
    'persona/core.json',
    'profile:memory/episodic/link.json',
    'profile:memory/episodic/../../etc/secret.json',
  ]) {
    assert.equal((await handleGetMemoryContent({ method: 'GET', path: '/api/memory-content', query: { relPath: forbiddenPath }, user: acct.auth })).status, 403, `GET ${forbiddenPath}`);
    assert.equal((await handlePutMemoryContent({ method: 'PUT', path: '/api/memory-content', body: { relPath: forbiddenPath, content: '{}' }, user: acct.auth })).status, 403, `PUT ${forbiddenPath}`);
  }

  // Type & JSON validation on PUT -> 400
  assert.equal((await handlePutMemoryContent({ method: 'PUT', path: '/api/memory-content', body: { relPath: 123, content: '{}' }, user: acct.auth })).status, 400);
  assert.equal((await handlePutMemoryContent({ method: 'PUT', path: '/api/memory-content', body: { relPath: `profile:memory/episodic/${episodicRel}`, content: { obj: true } }, user: acct.auth })).status, 400);
  assert.equal((await handlePutMemoryContent({ method: 'PUT', path: '/api/memory-content', body: { relPath: `profile:memory/episodic/${episodicRel}`, content: '{broken json' }, user: acct.auth })).status, 400);

  // Directory target -> 400
  assert.equal((await handleGetMemoryContent({ method: 'GET', path: '/api/memory-content', query: { relPath: 'profile:memory/episodic/2026' }, user: acct.auth })).status, 400);

  // Unlocked AES-256 GET decrypts seamlessly (never returns raw ciphertext)
  const getRes = await handleGetMemoryContent({
    method: 'GET',
    path: '/api/memory-content',
    query: { relPath: `profile:memory/episodic/${episodicRel}` },
    user: acct.auth,
  });
  assert.equal(getRes.status, 200);
  assert.equal(getRes.data.format, 'json');
  const parsedBefore = JSON.parse(getRes.data.content);
  assert.equal(parsedBefore.content, 'Original editable encrypted memory');

  // Legacy profiles/<self>/... format works for self
  const getLegacy = await handleGetMemoryContent({
    method: 'GET',
    path: '/api/memory-content',
    query: { relPath: `profiles/${acct.user.username}/persona/core.json` },
    user: acct.auth,
  });
  assert.equal(getLegacy.status, 200);
  assert.equal(JSON.parse(getLegacy.data.content).identity.name, 'Fixture');

  // PUT writes encrypted via storageClient without leaving plaintext shadow
  const edited = { ...parsedBefore, content: 'Updated encrypted memory content' };
  const putRes = await handlePutMemoryContent({
    method: 'PUT',
    path: '/api/memory-content',
    body: { relPath: `profile:memory/episodic/${episodicRel}`, content: JSON.stringify(edited, null, 2) },
    user: acct.auth,
  });
  assert.equal(putRes.status, 200);
  assert.equal(fs.existsSync(cap.filePath.replace(/\.enc$/, '')), false, 'PUT must not write plaintext shadow');
  assert.doesNotMatch(fs.readFileSync(cap.filePath, 'utf8'), /Updated encrypted memory content/);

  const getAfter = await handleGetMemoryContent({
    method: 'GET',
    path: '/api/memory-content',
    query: { relPath: `profile:memory/episodic/${episodicRel}` },
    user: acct.auth,
  });
  assert.equal(JSON.parse(getAfter.data.content).content, 'Updated encrypted memory content');

  // Memory reset lock blocks memory PUT with 409
  const resetLock = acquireLock(profileMemoryResetLockName(acct.user.username), { exitOnSignal: false });
  try {
    const resetPut = await handlePutMemoryContent({
      method: 'PUT',
      path: '/api/memory-content',
      body: { relPath: `profile:memory/episodic/${episodicRel}`, content: JSON.stringify(edited) },
      user: acct.auth,
    });
    assert.equal(resetPut.status, 409);
  } finally {
    resetLock.release();
  }

  // Locked AES-256 profile returns 423 on GET and PUT
  lockProfile(acct.profileDir);
  try {
    assert.equal((await handleGetMemoryContent({ method: 'GET', path: '/api/memory-content', query: { relPath: `profile:memory/episodic/${episodicRel}` }, user: acct.auth })).status, 423);
    assert.equal((await handlePutMemoryContent({ method: 'PUT', path: '/api/memory-content', body: { relPath: `profile:memory/episodic/${episodicRel}`, content: JSON.stringify(edited) }, user: acct.auth })).status, 423);
  } finally {
    unlockProfile(acct.profileDir, acct.encPassword);
  }
});

test('vector-index handlers enforce 401/403/423 and keep 202 if post-enqueue getIndexStatus fails', async () => {
  const acct = createTestAccount('index-aes-user', 'standard', { encrypted: true });

  assert.equal((await handleGetIndex({ method: 'GET', path: '/api/index', user: unauthUser })).status, 401);
  assert.equal((await handleGetIndex({ method: 'GET', path: '/api/index', user: guestAccount.auth })).status, 403);
  assert.equal((await handleBuildIndex({ method: 'POST', path: '/api/index', body: { action: 'build' }, user: unauthUser })).status, 401);
  assert.equal((await handleBuildIndex({ method: 'POST', path: '/api/index', body: { action: 'build' }, user: guestAccount.auth })).status, 403);
  assert.equal((await handleBuildIndex({ method: 'POST', path: '/api/index', body: { action: 'nope' }, user: acct.auth })).status, 400);

  // Locked profile returns 423 BEFORE reading or enqueuing
  lockProfile(acct.profileDir);
  try {
    assert.equal((await handleGetIndex({ method: 'GET', path: '/api/index', user: acct.auth })).status, 423);
    assert.equal((await handleBuildIndex({ method: 'POST', path: '/api/index', body: { action: 'build' }, user: acct.auth })).status, 423);
  } finally {
    unlockProfile(acct.profileDir, acct.encPassword);
  }

  // Unlocked GET succeeds
  const statusRes = await handleGetIndex({ method: 'GET', path: '/api/index', user: acct.auth });
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.data.exists, false);

  // Post-enqueue getIndexStatus failure must NOT turn an already-queued 202 into 500
  const tokenFile = path.join(systemPaths.logs, 'run', 'queue', 'service-token');
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true });
  fs.writeFileSync(tokenFile, 'fixture-coordinator-token\n', { mode: 0o600 });
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async () => {
    // Lock the profile immediately after enqueue so the post-enqueue getIndexStatus() throws!
    lockProfile(acct.profileDir);
    return new Response(JSON.stringify({ task: { id: 'task-queued-fixture' } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  try {
    const queued = await handleBuildIndex({
      method: 'POST',
      path: '/api/index',
      body: { action: 'build' },
      user: acct.auth,
    });
    assert.equal(queued.status, 202);
    assert.equal(queued.data.success, true);
    assert.equal(queued.data.queued, true);
    assert.equal(queued.data.taskId, 'task-queued-fixture');
    assert.equal(queued.data.status, null);
  } finally {
    globalThis.fetch = prevFetch;
    fs.rmSync(tokenFile, { force: true });
    unlockProfile(acct.profileDir, acct.encPassword);
  }
});

test('embeddings handlers enforce auth/roles, strict mode validation, fail-closed corrupt reads, and atomic writes', async () => {
  const owner = ownerAccount;
  const std = createTestAccount('emb-std', 'standard');
  const configPath = path.join(isolatedRoot, 'etc', 'embeddings.json');

  assert.equal((await handleGetEmbeddingsConfig({ method: 'GET', path: '/api/embeddings', user: unauthUser })).status, 401);
  assert.equal((await handleGetEmbeddingsConfig({ method: 'GET', path: '/api/embeddings', user: guestAccount.auth })).status, 403);
  assert.equal((await handleGetEmbeddingsConfig({ method: 'GET', path: '/api/embeddings', user: std.auth })).status, 200);

  assert.equal((await handleUpdateEmbeddingsConfig({ method: 'POST', path: '/api/embeddings', body: { indexContentMode: 'all' }, user: unauthUser })).status, 401);
  assert.equal((await handleUpdateEmbeddingsConfig({ method: 'POST', path: '/api/embeddings', body: { indexContentMode: 'all' }, user: guestAccount.auth })).status, 403);
  assert.equal((await handleUpdateEmbeddingsConfig({ method: 'POST', path: '/api/embeddings', body: { indexContentMode: 'all' }, user: std.auth })).status, 403);

  for (const badBody of [{}, { indexContentMode: 'invalid' }, { indexContentMode: 123 }, null, ['all']]) {
    const bad = await handleUpdateEmbeddingsConfig({ method: 'POST', path: '/api/embeddings', body: badBody, user: owner.auth });
    assert.equal(bad.status, 400, `Expected 400 for body=${JSON.stringify(badBody)}`);
  }

  // Corrupt existing config must fail closed without overwriting etc/embeddings.json
  const corruptContent = '{corrupt-embeddings-json';
  fs.writeFileSync(configPath, corruptContent);
  const corruptRes = await handleUpdateEmbeddingsConfig({
    method: 'POST',
    path: '/api/embeddings',
    body: { indexContentMode: 'all' },
    user: owner.auth,
  });
  assert.equal(corruptRes.status, 500);
  assert.equal(fs.readFileSync(configPath, 'utf8'), corruptContent, 'corrupt config must not be overwritten');

  // Valid update preserves existing keys atomically
  fs.writeFileSync(configPath, JSON.stringify({ enabled: true, model: 'fixture-embed', provider: 'llama-cpp', indexContentMode: 'user' }, null, 2));
  const ok = await handleUpdateEmbeddingsConfig({
    method: 'POST',
    path: '/api/embeddings',
    body: { indexContentMode: 'agent' },
    user: owner.auth,
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.config.indexContentMode, 'agent');
  assert.equal(ok.data.config.model, 'fixture-embed');
  assert.equal(JSON.parse(fs.readFileSync(configPath, 'utf8')).model, 'fixture-embed');
});

test('conversation buffer handlers enforce role/owner gates, 423 locked profiles, 409 lock contention, and reset locks', async () => {
  const owner = ownerAccount;
  const std = createTestAccount('conv-std', 'standard', { encrypted: true });

  await writeBufferEntry(std.user.username, 'conversation', { role: 'user', content: 'Hello encrypted buffer', timestamp: 111 });

  // Auth / guest / terminal owner guards
  assert.equal((await handleGetBuffer({ method: 'GET', path: '/api/conversation-buffer', query: { mode: 'conversation' }, user: unauthUser })).status, 401);
  assert.equal((await handleClearBuffer({ method: 'DELETE', path: '/api/conversation-buffer', query: { mode: 'conversation' }, user: unauthUser })).status, 401);
  assert.equal((await handleClearBuffer({ method: 'DELETE', path: '/api/conversation-buffer', query: { mode: 'conversation' }, user: guestAccount.auth })).status, 403);
  assert.equal((await handleGetBuffer({ method: 'GET', path: '/api/conversation-buffer', query: { mode: 'terminal' }, user: std.auth })).status, 403);
  assert.equal((await handleClearBuffer({ method: 'DELETE', path: '/api/conversation-buffer', query: { mode: 'terminal' }, user: std.auth })).status, 403);
  assert.equal((await handleGetBuffer({ method: 'GET', path: '/api/conversation-buffer', query: { mode: 'terminal' }, user: owner.auth })).status, 200);

  // Locked profile -> 423 on GET and DELETE
  lockProfile(std.profileDir);
  try {
    assert.equal((await handleGetBuffer({ method: 'GET', path: '/api/conversation-buffer', query: { mode: 'conversation' }, user: std.auth })).status, 423);
    assert.equal((await handleClearBuffer({ method: 'DELETE', path: '/api/conversation-buffer', query: { mode: 'conversation' }, user: std.auth })).status, 423);
  } finally {
    unlockProfile(std.profileDir, std.encPassword);
  }

  // Active memory reset lock -> 409
  const resetLock = acquireLock(profileMemoryResetLockName(std.user.username), { exitOnSignal: false });
  try {
    assert.equal((await handleClearBuffer({ method: 'DELETE', path: '/api/conversation-buffer', query: { mode: 'conversation' }, user: std.auth })).status, 409);
  } finally {
    resetLock.release();
  }

  // Normal clear succeeds with 200
  const cleared = await handleClearBuffer({ method: 'DELETE', path: '/api/conversation-buffer', query: { mode: 'conversation' }, user: std.auth });
  assert.equal(cleared.status, 200);
  assert.equal(cleared.data.cleared, true);

  // Held buffer lock -> HTTP 409 { success: false, cleared: false } (never 200!)
  const heldLock = acquireBufferLock(std.user.username, 'conversation', 'test-contention', 'win-1');
  assert.ok(heldLock);
  try {
    const busy = await handleClearBuffer({ method: 'DELETE', path: '/api/conversation-buffer', query: { mode: 'conversation' }, user: std.auth });
    assert.equal(busy.status, 409);
    assert.equal(busy.data.success, false);
    assert.equal(busy.data.cleared, false);
    assert.match(busy.data.error, /locked/i);
  } finally {
    releaseBufferLock(heldLock.lockId);
  }
});

test('buffer-stream enforces 401/403/423, avoids guest notify files, observes atomic notify rename, and closes on session revoke or lock', async () => {
  const acct = createTestAccount('stream-aes-user', 'standard', { encrypted: true });
  const session = createSession(acct.user.id, 'standard');

  // Guest rejected with 403 and does NOT create guest .notify file on disk
  const guestNotify = getBufferNotificationPath('guest', 'conversation');
  fs.rmSync(guestNotify, { force: true });
  const guestRes = await handleBufferStream({
    method: 'GET',
    path: '/api/buffer-stream',
    query: { mode: 'conversation' },
    user: guestAccount.auth,
  });
  assert.equal(guestRes.status, 403);
  assert.equal(fs.existsSync(guestNotify), false);

  // Locked profile returns 423 immediately
  lockProfile(acct.profileDir);
  try {
    const lockedRes = await handleBufferStream({
      method: 'GET',
      path: '/api/buffer-stream',
      query: { mode: 'conversation' },
      user: { ...acct.auth, sessionId: session.id },
      sessionId: session.id,
    });
    assert.equal(lockedRes.status, 423);
  } finally {
    unlockProfile(acct.profileDir, acct.encPassword);
  }

  // Open live stream and verify atomic rename of .notify triggers update + mid-stream session revocation closes stream
  const abort = new AbortController();
  const res = await handleBufferStream({
    method: 'GET',
    path: '/api/buffer-stream',
    query: { mode: 'conversation' },
    user: { ...acct.auth, sessionId: session.id },
    sessionId: session.id,
    signal: abort.signal,
  });
  assert.equal(res.status, 200);
  const iter = res.stream![Symbol.asyncIterator]();
  try {
    const connected = JSON.parse((await iter.next()).value.slice(6));
    assert.equal(connected.type, 'connected');
    const initial = JSON.parse((await iter.next()).value.slice(6));
    assert.equal(initial.type, 'update');
    assert.deepEqual(initial.messages, []);

    // Persist a message and atomically replace the notify file (renameSync)
    const nextUpdate = iter.next();
    await writeBufferEntry(acct.user.username, 'conversation', { role: 'user', content: 'Atomic notify message', timestamp: 777 });
    const notifyPath = getBufferNotificationPath(acct.user.username, 'conversation');
    const tmpNotify = `${notifyPath}.tmp`;
    fs.writeFileSync(tmpNotify, new Date().toISOString());
    fs.renameSync(tmpNotify, notifyPath);

    const updated = JSON.parse((await nextUpdate).value.slice(6));
    assert.equal(updated.type, 'update');
    assert.equal(updated.messages.at(-1).content, 'Atomic notify message');
    assert.equal(updated.messages.at(-1).timestamp, 777);

    // Revoke session, then trigger notification -> stream emits error and closes promptly
    deleteSession(session.id);
    const revokedNext = iter.next();
    fs.writeFileSync(tmpNotify, new Date().toISOString());
    fs.renameSync(tmpNotify, notifyPath);
    const revokedFrame = JSON.parse((await revokedNext).value.slice(6));
    assert.equal(revokedFrame.type, 'error');
    assert.match(revokedFrame.error, /Session expired or revoked/);
    assert.equal((await iter.next()).done, true);
  } finally {
    abort.abort();
    await iter.return?.();
  }
});

test('chat-settings handlers enforce auth/guest denial, validation 400, lock 423, fallback 403, and omit scope.path', async () => {
  const acct = createTestAccount('settings-aes-user', 'standard', { encrypted: true });
  const fallbackAcct = createTestAccount('settings-ro-user', 'standard', { fallbackReadonly: true });

  assert.equal((await handleGetChatSettings({ method: 'GET', path: '/api/chat-settings', user: unauthUser })).status, 401);
  assert.equal((await handleUpdateChatSettings({ method: 'PUT', path: '/api/chat-settings', body: { updates: { conversationBufferLimit: 40 } }, user: unauthUser })).status, 401);
  assert.equal((await handleApplyChatPreset({ method: 'POST', path: '/api/chat-settings', body: { preset: 'focused' }, user: unauthUser })).status, 401);

  assert.equal((await handleUpdateChatSettings({ method: 'PUT', path: '/api/chat-settings', body: { updates: { conversationBufferLimit: 40 } }, user: guestAccount.auth })).status, 403);
  assert.equal((await handleApplyChatPreset({ method: 'POST', path: '/api/chat-settings', body: { preset: 'focused' }, user: guestAccount.auth })).status, 403);

  // Validation errors map to 400
  assert.equal((await handleUpdateChatSettings({ method: 'PUT', path: '/api/chat-settings', body: { updates: { unknownKey: 1 } }, user: acct.auth })).status, 400);
  assert.equal((await handleUpdateChatSettings({ method: 'PUT', path: '/api/chat-settings', body: { updates: { conversationBufferLimit: 9999 } }, user: acct.auth })).status, 400);
  assert.equal((await handleApplyChatPreset({ method: 'POST', path: '/api/chat-settings', body: { preset: 'toString' }, user: acct.auth })).status, 400);

  // GET / PUT / POST work explicitly by req.user.username (no ambient withUserContext) and NEVER leak scope.path
  const getRes = await handleGetChatSettings({ method: 'GET', path: '/api/chat-settings', user: acct.auth });
  assert.equal(getRes.status, 200);
  assert.equal('path' in getRes.data.scope, false);
  assert.equal(getRes.data.scope.username, acct.user.username);
  assert.equal(getRes.data.scope.isUserSpecific, false);

  const putRes = await handleUpdateChatSettings({
    method: 'PUT',
    path: '/api/chat-settings',
    body: { updates: { conversationBufferLimit: 45, unifiedConsciousness: true } },
    user: acct.auth,
  });
  assert.equal(putRes.status, 200);
  assert.equal(putRes.data.settings.conversationBufferLimit, 45);
  assert.equal(putRes.data.settings.unifiedConsciousness, true);
  assert.equal('path' in putRes.data.scope, false);
  assert.equal(putRes.data.scope.isUserSpecific, true);
  assert.equal(putRes.data.scope.scope, 'user');
  assert.equal(putRes.data.scope.hasUserOverride, true);
  assert.equal(fs.existsSync(path.join(acct.profileDir, 'etc', 'chat-settings.json.enc')), true);
  assert.equal(fs.existsSync(path.join(acct.profileDir, 'etc', 'chat-settings.json')), false);

  const presetRes = await handleApplyChatPreset({
    method: 'POST',
    path: '/api/chat-settings',
    body: { preset: 'focused' },
    user: acct.auth,
  });
  assert.equal(presetRes.status, 200);
  assert.equal('path' in presetRes.data.scope, false);
  assert.equal(presetRes.data.scope.isUserSpecific, true);

  // Read-only fallback returns 403
  assert.equal((await handleUpdateChatSettings({
    method: 'PUT',
    path: '/api/chat-settings',
    body: { updates: { conversationBufferLimit: 40 } },
    user: fallbackAcct.auth,
  })).status, 403);
  assert.equal((await handleApplyChatPreset({
    method: 'POST',
    path: '/api/chat-settings',
    body: { preset: 'focused' },
    user: fallbackAcct.auth,
  })).status, 403);

  // Locked AES-256 profile returns 423 on GET, PUT, and POST
  lockProfile(acct.profileDir);
  try {
    assert.equal((await handleGetChatSettings({ method: 'GET', path: '/api/chat-settings', user: acct.auth })).status, 423);
    assert.equal((await handleUpdateChatSettings({ method: 'PUT', path: '/api/chat-settings', body: { updates: { conversationBufferLimit: 40 } }, user: acct.auth })).status, 423);
    assert.equal((await handleApplyChatPreset({ method: 'POST', path: '/api/chat-settings', body: { preset: 'focused' }, user: acct.auth })).status, 423);
  } finally {
    unlockProfile(acct.profileDir, acct.encPassword);
  }
});
