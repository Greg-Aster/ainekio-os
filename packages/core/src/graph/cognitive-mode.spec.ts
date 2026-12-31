import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { UnifiedRequest, UnifiedUser } from '../api/types.js';

const previousRoot = process.env.METAHUMAN_ROOT;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-cognitive-mode-spec-'));
process.env.METAHUMAN_ROOT = root;

fs.mkdirSync(path.join(root, 'etc'), { recursive: true });
fs.mkdirSync(path.join(root, 'logs', 'audit'), { recursive: true });
const minimalModelsRegistry = JSON.stringify({
  version: '1.0.0',
  description: 'Fixture registry',
  globalSettings: {},
  defaults: {},
  models: {},
});
fs.writeFileSync(path.join(root, 'etc', 'models.json'), minimalModelsRegistry);
fs.writeFileSync(path.join(root, 'etc', 'llm-backend.json'), JSON.stringify({ activeBackend: 'ollama', ollama: { endpoint: 'http://127.0.0.1:11434', autoStart: false }, llamaCpp: { endpoint: 'http://127.0.0.1:8080' } }));

const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { setAuditEnabled, queryAuditLog } = await import('../system/audit.js');
setAuditEnabled(false);
const { registerProfileStorageConfigGetter } = await import('../storage/path-builder.js');
const { createUser, getProfileStorageConfig, updateProfileStorage } = await import('../auth/users.js');
registerProfileStorageConfigGetter(getProfileStorageConfig);
const { initializeEncryption, lockProfile, unlockProfile } = await import('../security/encryption.js');
const { withUserContext } = await import('../storage/context.js');
const { storageClient } = await import('../storage/storage-client.js');
const { loadDecisionRules, saveDecisionRules, getDefaultDecisionRules } = await import('../auth/identity.js');
const {
  CognitiveModeLockedError,
  loadCognitiveMode,
  readRecordedCognitiveMode,
  saveCognitiveMode,
} = await import('./cognitive-mode.js');
const { handleGetCognitiveMode, handleSetCognitiveMode } = await import('../api/handlers/cognitive-mode.js');

const ownerAccount = createUser('cm-owner', 'owner-pass', 'owner');
fs.mkdirSync(path.join(root, 'profiles', ownerAccount.username, 'etc'), { recursive: true });
fs.writeFileSync(
  path.join(root, 'profiles', ownerAccount.username, 'etc', 'models.json'),
  minimalModelsRegistry,
);
const standardAccount = createUser('cm-standard', 'std-pass', 'standard');
const guestAccount = createUser('guest', '', 'guest');

const encAccount = createUser('cm-enc-owner', 'enc-pass', 'standard');
const encRoot = path.join(root, 'profiles', encAccount.username);
fs.mkdirSync(encRoot, { recursive: true });
updateProfileStorage(encAccount.id, {
  path: encRoot,
  type: 'encrypted',
  encryption: { type: 'aes256', useLoginPassword: true, unlocked: true },
});
initializeEncryption(encRoot, 'enc-pass');

const fallbackAccount = createUser('cm-ro-owner', 'ro-pass', 'standard');
const fallbackDir = path.join(root, 'profiles', fallbackAccount.username);
fs.mkdirSync(path.join(fallbackDir, 'persona'), { recursive: true });
updateProfileStorage(fallbackAccount.id, {
  path: path.join(root, 'missing-removable-drive', fallbackAccount.username),
  type: 'external',
  fallbackBehavior: 'readonly',
});

const ownerUser: UnifiedUser = { userId: ownerAccount.id, username: ownerAccount.username, role: 'owner', isAuthenticated: true };
const standardUser: UnifiedUser = { userId: standardAccount.id, username: standardAccount.username, role: 'standard', isAuthenticated: true };
const guestUser: UnifiedUser = { userId: guestAccount.id, username: guestAccount.username, role: 'guest', isAuthenticated: true };
const encOwnerUser: UnifiedUser = { userId: encAccount.id, username: encAccount.username, role: 'owner', isAuthenticated: true };
const fallbackOwnerUser: UnifiedUser = { userId: fallbackAccount.id, username: fallbackAccount.username, role: 'owner', isAuthenticated: true };

after(() => {
  lockProfile(encRoot);
  eventBus.disconnect();
  fs.rmSync(root, { recursive: true, force: true });
  if (previousRoot === undefined) delete process.env.METAHUMAN_ROOT;
  else process.env.METAHUMAN_ROOT = previousRoot;
});

test('cognitive-mode never writes on read, preserves corrupt JSON without stripping locked: true, and supports explicit username or ALS', async () => {
  const ownerModeFile = path.join(root, 'profiles', ownerAccount.username, 'persona', 'cognitive-mode.json');
  fs.rmSync(ownerModeFile, { force: true });

  // ENOENT returns default in memory without creating a file on disk
  const defaultConfig = loadCognitiveMode(ownerAccount.username);
  assert.equal(defaultConfig.currentMode, 'dual');
  assert.equal(readRecordedCognitiveMode(ownerAccount.username), undefined);
  assert.equal(fs.existsSync(ownerModeFile), false, 'loadCognitiveMode must never write on read');

  // Corrupt JSON with locked: true throws AND preserves the file intact on disk
  fs.mkdirSync(path.dirname(ownerModeFile), { recursive: true });
  const corruptPayload = '{"currentMode":"emulation","locked":true,CORRUPT';
  fs.writeFileSync(ownerModeFile, corruptPayload, 'utf8');
  assert.throws(() => loadCognitiveMode(ownerAccount.username));
  assert.throws(() => readRecordedCognitiveMode(ownerAccount.username));
  assert.throws(() => saveCognitiveMode('dual', ownerAccount.username, ownerAccount.username));
  assert.equal(fs.readFileSync(ownerModeFile, 'utf8'), corruptPayload, 'corrupt cognitive-mode.json must never be overwritten with unlocked defaults');

  // Clean write via explicit username + 0o600 permissions + backward-compatible ALS read
  fs.rmSync(ownerModeFile, { force: true });
  const saved = saveCognitiveMode('agent', ownerAccount.username, ownerAccount.username);
  assert.equal(saved.currentMode, 'agent');
  assert.equal(fs.statSync(ownerModeFile).mode & 0o777, 0o600);
  assert.equal(readRecordedCognitiveMode(ownerAccount.username), 'agent');

  const fromAls = await withUserContext(ownerUser, () => loadCognitiveMode());
  assert.equal(fromAls.currentMode, 'agent');

  // locked: true config blocks saveCognitiveMode with CognitiveModeLockedError
  fs.writeFileSync(ownerModeFile, JSON.stringify({ currentMode: 'emulation', lastChanged: new Date().toISOString(), locked: true }, null, 2));
  assert.throws(
    () => saveCognitiveMode('dual', ownerAccount.username, ownerAccount.username),
    err => err instanceof CognitiveModeLockedError,
  );
  fs.rmSync(ownerModeFile, { force: true });
});

test('cognitive-mode routes AES-256 profiles through storageClient and fails closed with 423 when locked', async () => {
  const plainFile = path.join(encRoot, 'persona', 'cognitive-mode.json');
  const encFile = `${plainFile}.enc`;

  const initialRules = getDefaultDecisionRules();
  initialRules.trustLevel = 'supervised_auto';
  saveDecisionRules(initialRules, encAccount.username);

  const saved = saveCognitiveMode('environment', encAccount.username, encAccount.username);
  assert.equal(saved.currentMode, 'environment');
  assert.equal(fs.existsSync(plainFile), false, 'AES-256 profile must not write plaintext cognitive-mode.json');
  assert.equal(fs.existsSync(encFile), true);
  assert.equal(fs.statSync(encFile).mode & 0o777, 0o600);
  assert.equal(loadCognitiveMode(encAccount.username).currentMode, 'environment');
  assert.equal(readRecordedCognitiveMode(encAccount.username), 'environment');

  // Lock profile -> core reads/writes throw and API handlers return 423 before mutating mode or trust
  lockProfile(encRoot);
  try {
    assert.throws(() => loadCognitiveMode(encAccount.username), /locked/i);
    assert.throws(() => readRecordedCognitiveMode(encAccount.username), /locked/i);
    assert.throws(() => saveCognitiveMode('agent', encAccount.username, encAccount.username), /locked/i);

    const getLocked = await handleGetCognitiveMode({ path: '/api/cognitive-mode', method: 'GET', user: encOwnerUser });
    assert.equal(getLocked.status, 423);

    const postLocked = await handleSetCognitiveMode({
      path: '/api/cognitive-mode',
      method: 'POST',
      body: { mode: 'emulation' },
      user: encOwnerUser,
    });
    assert.equal(postLocked.status, 423);
  } finally {
    assert.equal(unlockProfile(encRoot, 'enc-pass'), true);
  }

  // Verify neither mode nor trust level changed while locked
  assert.equal(loadCognitiveMode(encAccount.username).currentMode, 'environment');
  assert.equal(loadDecisionRules(encAccount.username).trustLevel, 'supervised_auto');
});

test('cognitive-mode API blocks unauthenticated guest bypass, non-owners, HIGH_SECURITY disallowed modes, locked config, read-only fallback, and actor spoofing', async () => {
  // Dead unauthenticated guest bypass must return 401
  const fakeGuestBypass: UnifiedRequest = {
    path: '/api/cognitive-mode',
    method: 'GET',
    user: { userId: 'guest', username: 'guest', role: 'guest', isAuthenticated: false },
  };
  assert.equal((await handleGetCognitiveMode(fakeGuestBypass)).status, 401);
  assert.equal((await handleSetCognitiveMode({ ...fakeGuestBypass, method: 'POST', body: { mode: 'emulation' } })).status, 401);

  // Empty or anonymous username returns 401
  assert.equal((await handleGetCognitiveMode({
    path: '/api/cognitive-mode',
    method: 'GET',
    user: { userId: 'x', username: 'anonymous', role: 'owner', isAuthenticated: true },
  })).status, 401);

  // Non-owners (standard and guest) cannot mutate cognitive mode (403)
  assert.equal((await handleSetCognitiveMode({
    path: '/api/cognitive-mode',
    method: 'POST',
    body: { mode: 'agent' },
    user: standardUser,
  })).status, 403);
  assert.equal((await handleSetCognitiveMode({
    path: '/api/cognitive-mode',
    method: 'POST',
    body: { mode: 'agent' },
    user: guestUser,
  })).status, 403);

  // HIGH_SECURITY=true blocks non-emulation modes with 403 while permitting emulation
  const prevHighSec = process.env.HIGH_SECURITY;
  process.env.HIGH_SECURITY = 'true';
  try {
    const blockedDual = await handleSetCognitiveMode({
      path: '/api/cognitive-mode',
      method: 'POST',
      body: { mode: 'dual' },
      user: ownerUser,
    });
    assert.equal(blockedDual.status, 403);

    const allowedEmu = await handleSetCognitiveMode({
      path: '/api/cognitive-mode',
      method: 'POST',
      body: { mode: 'emulation', actor: 'spoofed-attacker' },
      user: ownerUser,
    });
    assert.equal(allowedEmu.status, 200);
    assert.equal(allowedEmu.data.mode, 'emulation');
    assert.equal(allowedEmu.data.history.at(-1)?.actor, ownerUser.username, 'history actor must never trust req.body.actor');
  } finally {
    if (prevHighSec === undefined) delete process.env.HIGH_SECURITY;
    else process.env.HIGH_SECURITY = prevHighSec;
  }

  // Audit actor is strictly req.user.username even when req.body.actor tries to spoof
  setAuditEnabled(true);
  try {
    const res = await handleSetCognitiveMode({
      path: '/api/cognitive-mode',
      method: 'POST',
      body: { mode: 'agent', actor: 'fake-root-actor' },
      user: ownerUser,
    });
    assert.equal(res.status, 200);
    const today = new Date().toISOString().slice(0, 10);
    const events = queryAuditLog({
      date: today,
      match: entry => entry.event === 'cognitive_mode_change',
    }).entries;
    assert.ok(events.length > 0);
    assert.equal(events[0].actor, ownerUser.username);
    assert.equal(events[0].details?.actor, ownerUser.username);
    assert.notEqual(events[0].actor, 'fake-root-actor');
  } finally {
    setAuditEnabled(false);
  }

  // config.locked === true returns 403 and preserves current trust level
  const ownerRules = getDefaultDecisionRules();
  ownerRules.trustLevel = 'suggest';
  saveDecisionRules(ownerRules, ownerAccount.username);
  storageClient.writeSync({
    username: ownerAccount.username,
    category: 'config',
    subcategory: 'persona',
    relativePath: 'cognitive-mode.json',
    data: JSON.stringify({ currentMode: 'agent', lastChanged: new Date().toISOString(), locked: true }, null, 2),
    encoding: 'utf8',
    mode: 0o600,
  });
  const lockedConfigRes = await handleSetCognitiveMode({
    path: '/api/cognitive-mode',
    method: 'POST',
    body: { mode: 'dual' },
    user: ownerUser,
  });
  assert.equal(lockedConfigRes.status, 403);
  assert.equal(loadDecisionRules(ownerAccount.username).trustLevel, 'suggest');

  // Read-only fallback returns 403 before mutating mode or trust
  const fallbackRes = await handleSetCognitiveMode({
    path: '/api/cognitive-mode',
    method: 'POST',
    body: { mode: 'agent' },
    user: fallbackOwnerUser,
  });
  assert.equal(fallbackRes.status, 403);

  // Corrupt JSON on GET returns sanitized 500 without leaking raw JSON error or paths
  const ownerModeFile = path.join(root, 'profiles', ownerAccount.username, 'persona', 'cognitive-mode.json');
  fs.writeFileSync(ownerModeFile, '{broken', 'utf8');
  const corruptGet = await handleGetCognitiveMode({ path: '/api/cognitive-mode', method: 'GET', user: ownerUser });
  assert.equal(corruptGet.status, 500);
  assert.equal(corruptGet.error, 'Failed to load cognitive mode');
  assert.equal(fs.readFileSync(ownerModeFile, 'utf8'), '{broken');
});
