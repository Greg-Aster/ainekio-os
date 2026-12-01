import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-trust-auth-edges-'));
process.env.METAHUMAN_ROOT = root;

const { setAuditEnabled, queryAuditLog } = await import('./audit.js');
const { eventBus } = await import('./infrastructure/event-bus/client.js');
const { withUserContext } = await import('./context.js');
const { getProfilePaths, systemPaths } = await import('./path-builder.js');
const { createUser, updateUserMetadata } = await import('./users.js');
const { initializeEncryption, lockProfile, unlockProfile } = await import('./encryption.js');
const { AuthCheckNode } = await import('./nodes/routing/auth-check.node.js');
const { PolicyLoaderNode } = await import('./nodes/cognitive/policy-loader.node.js');
const {
  getDefaultDecisionRules,
  loadDecisionRules,
  saveDecisionRules,
  setTrustLevel,
} = await import('./identity.js');
const { loadTrustLevel } = await import('./skills.js');
const {
  loadTrustCoupling,
  saveTrustCoupling,
  getMappedTrustLevel,
} = await import('./trust-coupling.js');
const { handleGetTrust, handleSetTrust } = await import('./api/handlers/trust.js');
const { handleGetTrustCoupling, handleSetTrustCoupling } = await import('./api/handlers/trust-coupling.js');
const { handleExecuteGraphStream } = await import('./api/handlers/execute-graph-stream.js');
const { handleTriggerAgent } = await import('./api/handlers/unified-queue.js');
const { saveCognitiveMode } = await import('./cognitive-mode.js');
import type { UnifiedRequest } from './api/types.js';

setAuditEnabled(false);
eventBus.disconnect();

after(() => {
  eventBus.disconnect();
  fs.rmSync(root, { recursive: true, force: true });
});

const ownerUser = createUser('edge-owner', 'owner-password', 'owner');
const standardUser = createUser('edge-standard', 'standard-password', 'standard');
const guestUser = createUser('guest', '', 'guest');

test('AuthCheckNode derives strict booleans and real SecurityPolicy roles without elevating unauthenticated/guest/standard users', async () => {
  // Unauthenticated, empty, anonymous, unauthenticated literal, and spoofed context without ALS
  for (const ctx of [
    {},
    { userId: '' },
    { userId: 'anonymous' },
    { userId: 'unauthenticated' },
    { userId: 'attacker-id', username: 'attacker', role: 'owner' },
    { userId: standardUser.id, username: standardUser.username, role: 'owner' }, // role mismatch
    { userId: guestUser.id, username: ownerUser.username }, // id/username mismatch
  ]) {
    const out = await AuthCheckNode.execute({}, ctx);
    assert.strictEqual(out.authenticated, false);
    assert.strictEqual(out.isAuthenticated, false);
    assert.strictEqual(out.userId, 'anonymous');
    assert.strictEqual(out.role, 'anonymous');
    assert.strictEqual(out.canWriteMemory, false);
    assert.strictEqual(out.canExecuteSkills, false);
  }

  // Guest via ALS and verified context: authenticated but cannot write memory or execute skills
  const guestAls = await withUserContext(
    { userId: guestUser.id, username: guestUser.username, role: 'guest' },
    () => AuthCheckNode.execute({}, {}),
  );
  assert.strictEqual(guestAls.authenticated, true);
  assert.strictEqual(guestAls.isAuthenticated, true);
  assert.strictEqual(guestAls.userId, guestUser.id);
  assert.strictEqual(guestAls.role, 'guest');
  assert.strictEqual(guestAls.canWriteMemory, false);
  assert.strictEqual(guestAls.canExecuteSkills, false);

  const guestFallback = await AuthCheckNode.execute({}, {
    userId: guestUser.id,
    username: guestUser.username,
    role: 'guest',
  });
  assert.deepEqual(guestFallback, guestAls);

  // Standard user in dual mode vs emulation mode
  await withUserContext(
    { userId: standardUser.id, username: standardUser.username, role: 'standard' },
    async () => {
      saveCognitiveMode('dual', standardUser.username);
      const dualOut = await AuthCheckNode.execute({}, {});
      assert.strictEqual(dualOut.authenticated, true);
      assert.strictEqual(dualOut.isAuthenticated, true);
      assert.strictEqual(dualOut.userId, standardUser.id);
      assert.strictEqual(dualOut.role, 'standard');
      assert.strictEqual(dualOut.canWriteMemory, true);
      assert.strictEqual(dualOut.canExecuteSkills, true);

      saveCognitiveMode('emulation', standardUser.username);
      const emuOut = await AuthCheckNode.execute({}, {});
      assert.strictEqual(emuOut.role, 'standard');
      assert.strictEqual(emuOut.canWriteMemory, true);
      assert.strictEqual(emuOut.canExecuteSkills, false);
    },
  );

  // Verified context fallback without ALS respects standard user's saved emulation mode
  const stdFallback = await AuthCheckNode.execute({}, {
    userId: standardUser.id,
    username: standardUser.username,
    role: 'standard',
  });
  assert.strictEqual(stdFallback.authenticated, true);
  assert.strictEqual(stdFallback.role, 'standard');
  assert.strictEqual(stdFallback.canWriteMemory, true);
  assert.strictEqual(stdFallback.canExecuteSkills, false);

  // Owner in dual mode
  await withUserContext(
    { userId: ownerUser.id, username: ownerUser.username, role: 'owner' },
    async () => {
      saveCognitiveMode('dual', ownerUser.username);
      const ownerOut = await AuthCheckNode.execute({}, {});
      assert.strictEqual(ownerOut.authenticated, true);
      assert.strictEqual(ownerOut.isAuthenticated, true);
      assert.strictEqual(ownerOut.userId, ownerUser.id);
      assert.strictEqual(ownerOut.role, 'owner');
      assert.strictEqual(ownerOut.canWriteMemory, true);
      assert.strictEqual(ownerOut.canExecuteSkills, true);
    },
  );
});

test('handleExecuteGraphStream and handleTriggerAgent enforce defense-in-depth auth and role boundaries', async () => {
  const unauthReq = {
    path: '/api/execute-graph-stream',
    method: 'POST',
    body: { graph: { nodes: [], edges: [] } },
    user: { userId: 'unauthenticated', username: 'unauthenticated', role: 'guest', isAuthenticated: false },
  } as UnifiedRequest;
  assert.equal((await handleExecuteGraphStream(unauthReq)).status, 401);

  for (const user of [
    { userId: guestUser.id, username: guestUser.username, role: 'guest' as const, isAuthenticated: true },
    { userId: standardUser.id, username: standardUser.username, role: 'standard' as const, isAuthenticated: true },
  ]) {
    const res = await handleExecuteGraphStream({ ...unauthReq, user });
    assert.equal(res.status, 403);
  }

  for (const agentId of ['profile-sync', 'environment-training-trainer', 'organizer']) {
    const guestTrigger = await handleTriggerAgent({
      path: `/api/unified-queue/trigger/${agentId}`,
      method: 'POST',
      params: { agentId },
      body: {},
      user: { userId: guestUser.id, username: guestUser.username, role: 'guest', isAuthenticated: true },
    });
    assert.equal(guestTrigger.status, 403, `guest must be blocked from triggering ${agentId}`);
  }

  const stdOwnerOnly = await handleTriggerAgent({
    path: '/api/unified-queue/trigger/organizer',
    method: 'POST',
    params: { agentId: 'organizer' },
    body: {},
    user: { userId: standardUser.id, username: standardUser.username, role: 'standard', isAuthenticated: true },
  });
  assert.equal(stdOwnerOnly.status, 403);
});

test('trust-coupling fails closed without system etc fallback, never writes on read, preserves corrupt files, and enforces AES-256 and owner API gates', async () => {
  // No user context and no username: must throw rather than falling back to systemPaths.etc/trust-coupling.json
  const systemCouplingPath = path.join(systemPaths.etc, 'trust-coupling.json');
  assert.throws(() => loadTrustCoupling(), /no username|no user context/i);
  assert.equal(fs.existsSync(systemCouplingPath), false, 'loadTrustCoupling must not write system etc/trust-coupling.json');

  // Missing user file: returns in-memory default without creating file on disk
  const ownerCouplingPath = path.join(getProfilePaths(ownerUser.username).etc, 'trust-coupling.json');
  fs.rmSync(ownerCouplingPath, { force: true });
  const defaultCfg = loadTrustCoupling(ownerUser.username);
  assert.equal(defaultCfg.coupled, true);
  assert.equal(getMappedTrustLevel('dual', ownerUser.username), 'supervised_auto');
  assert.equal(fs.existsSync(ownerCouplingPath), false, 'loadTrustCoupling must not write on ENOENT');

  // Corrupt JSON: throws and preserves file content without overwriting with defaults
  fs.mkdirSync(path.dirname(ownerCouplingPath), { recursive: true });
  fs.writeFileSync(ownerCouplingPath, '{not valid json', 'utf8');
  assert.throws(() => loadTrustCoupling(ownerUser.username));
  assert.equal(fs.readFileSync(ownerCouplingPath, 'utf8'), '{not valid json');
  fs.rmSync(ownerCouplingPath, { force: true });

  // Handler auth/role/validation checks
  const unauth = { userId: 'unauthenticated', username: 'unauthenticated', role: 'guest' as const, isAuthenticated: false };
  const std = { userId: standardUser.id, username: standardUser.username, role: 'standard' as const, isAuthenticated: true };
  const owner = { userId: ownerUser.id, username: ownerUser.username, role: 'owner' as const, isAuthenticated: true };

  assert.equal((await handleGetTrustCoupling({ path: '/api/trust-coupling', method: 'GET', user: unauth })).status, 401);
  assert.equal((await handleGetTrustCoupling({ path: '/api/trust-coupling', method: 'GET', user: std })).status, 403);
  assert.equal((await handleGetTrustCoupling({ path: '/api/trust-coupling', method: 'GET', user: owner })).status, 200);

  for (const invalidBody of [{}, { coupled: 'true' }, { coupled: 1 }, { coupled: null }]) {
    const res = await handleSetTrustCoupling({
      path: '/api/trust-coupling',
      method: 'POST',
      body: invalidBody,
      user: owner,
    });
    assert.equal(res.status, 400, `invalid coupled payload ${JSON.stringify(invalidBody)} must return 400`);
  }

  const savedRes = await handleSetTrustCoupling({
    path: '/api/trust-coupling',
    method: 'POST',
    body: { coupled: false },
    user: owner,
  });
  assert.equal(savedRes.status, 200);
  assert.equal(savedRes.data.coupled, false);
  assert.equal(loadTrustCoupling(ownerUser.username).coupled, false);

  // AES-256 encrypted profile: writes .enc without plaintext and fails closed (423) when locked
  const encOwner = createUser('edge-enc-coupling', 'enc-password', 'standard');
  const encRoot = path.join(root, 'profiles', encOwner.username);
  fs.mkdirSync(encRoot, { recursive: true });
  updateUserMetadata(encOwner.id, {
    profileStorage: { path: encRoot, type: 'encrypted', encryption: { type: 'aes256', useLoginPassword: true } },
  });
  initializeEncryption(encRoot, 'enc-password');
  try {
    const cfg = loadTrustCoupling(encOwner.username);
    cfg.coupled = false;
    saveTrustCoupling(cfg, encOwner.username, encOwner.username);
    assert.equal(fs.existsSync(path.join(encRoot, 'etc', 'trust-coupling.json')), false);
    assert.equal(fs.existsSync(path.join(encRoot, 'etc', 'trust-coupling.json.enc')), true);
    assert.equal(loadTrustCoupling(encOwner.username).coupled, false);

    lockProfile(encRoot);
    assert.throws(() => loadTrustCoupling(encOwner.username), /locked/i);
    assert.throws(() => saveTrustCoupling(cfg, encOwner.username, encOwner.username), /locked/i);

    const encOwnerReqUser = { userId: encOwner.id, username: encOwner.username, role: 'owner' as const, isAuthenticated: true };
    assert.equal((await handleGetTrustCoupling({ path: '/api/trust-coupling', method: 'GET', user: encOwnerReqUser })).status, 423);
    assert.equal((await handleSetTrustCoupling({ path: '/api/trust-coupling', method: 'POST', body: { coupled: true }, user: encOwnerReqUser })).status, 423);
  } finally {
    lockProfile(encRoot);
  }
});

test('decision-rules, loadTrustLevel, PolicyLoaderNode, and Trust API respect AES-256 encryption, locked profiles, validation, and post-persistence auditing', async () => {
  const encUser = createUser('edge-enc-trust', 'trust-password', 'standard');
  const encRoot = path.join(root, 'profiles', encUser.username);
  fs.mkdirSync(encRoot, { recursive: true });
  updateUserMetadata(encUser.id, {
    profileStorage: { path: encRoot, type: 'encrypted', encryption: { type: 'aes256', useLoginPassword: true } },
  });
  initializeEncryption(encRoot, 'trust-password');

  const encOwnerReqUser = { userId: encUser.id, username: encUser.username, role: 'owner' as const, isAuthenticated: true };
  const unauth = { userId: 'unauthenticated', username: 'unauthenticated', role: 'guest' as const, isAuthenticated: false };
  const std = { userId: standardUser.id, username: standardUser.username, role: 'standard' as const, isAuthenticated: true };

  try {
    // Save & load encrypted decision-rules without plaintext shadow
    const initial = getDefaultDecisionRules();
    initial.trustLevel = 'bounded_auto';
    saveDecisionRules(initial, encUser.username);
    assert.equal(fs.existsSync(path.join(encRoot, 'persona', 'decision-rules.json')), false);
    assert.equal(fs.existsSync(path.join(encRoot, 'persona', 'decision-rules.json.enc')), true);

    assert.equal(loadDecisionRules(encUser.username).trustLevel, 'bounded_auto');
    assert.equal(loadTrustLevel({ strict: true, username: encUser.username }), 'bounded_auto');

    // PolicyLoaderNode works with context.username without ambient ALS
    const policyOut = await PolicyLoaderNode.execute({}, { username: encUser.username }, {});
    assert.equal(policyOut.trustLevel, 'bounded_auto');
    assert.match(policyOut.formatted, /Current Trust Level: bounded_auto/);

    // handleGetTrust enforces 401 and 403
    assert.equal((await handleGetTrust({ path: '/api/trust', method: 'GET', user: unauth })).status, 401);
    assert.equal((await handleGetTrust({ path: '/api/trust', method: 'GET', user: std })).status, 403);
    const getOk = await handleGetTrust({ path: '/api/trust', method: 'GET', user: encOwnerReqUser });
    assert.equal(getOk.status, 200);
    assert.equal(getOk.data.level, 'bounded_auto');

    // handleSetTrust validates against availableModes BEFORE persisting and emits audit ONLY after persistence
    setAuditEnabled(true);
    try {
      const trustChangeEvents = () => queryAuditLog({
        date: new Date().toISOString().slice(0, 10),
        match: entry => entry.event === 'trust_level_change' && entry.actor === encUser.username,
      }).entries;
      const beforeEvents = trustChangeEvents();

      const invalidRes = await handleSetTrust({
        path: '/api/trust',
        method: 'POST',
        body: { level: 'nonexistent_mode' },
        user: encOwnerReqUser,
      });
      assert.equal(invalidRes.status, 400);
      assert.equal(loadDecisionRules(encUser.username).trustLevel, 'bounded_auto');

      const afterInvalidEvents = trustChangeEvents();
      assert.equal(afterInvalidEvents.length, beforeEvents.length, 'invalid trust level must not emit trust_level_change audit event');

      const validRes = await handleSetTrust({
        path: '/api/trust',
        method: 'POST',
        body: { level: 'supervised_auto' },
        user: encOwnerReqUser,
      });
      assert.equal(validRes.status, 200);
      assert.equal(validRes.data.level, 'supervised_auto');
      assert.equal(loadTrustLevel({ strict: true, username: encUser.username }), 'supervised_auto');

      const afterValidEvents = trustChangeEvents();
      assert.equal(afterValidEvents.length, beforeEvents.length + 1);
      assert.equal(afterValidEvents[0]?.details?.from, 'bounded_auto');
      assert.equal(afterValidEvents[0]?.details?.to, 'supervised_auto');

      // Lock profile: reads/writes fail closed with 423, no plaintext written, and no audit emitted
      lockProfile(encRoot);
      assert.throws(() => loadDecisionRules(encUser.username), /locked/i);
      assert.throws(() => setTrustLevel('observe', encUser.username), /locked/i);
      assert.throws(() => loadTrustLevel({ strict: true, username: encUser.username }), /locked/i);
      assert.equal(loadTrustLevel({ username: encUser.username }), 'observe');
      assert.equal(fs.existsSync(path.join(encRoot, 'persona', 'decision-rules.json')), false, 'locked read must not write plaintext defaults');

      const lockedGet = await handleGetTrust({ path: '/api/trust', method: 'GET', user: encOwnerReqUser });
      assert.equal(lockedGet.status, 423);
      const lockedSet = await handleSetTrust({
        path: '/api/trust',
        method: 'POST',
        body: { level: 'observe' },
        user: encOwnerReqUser,
      });
      assert.equal(lockedSet.status, 423);
      const afterLockedEvents = trustChangeEvents();
      assert.equal(afterLockedEvents.length, afterValidEvents.length, 'failed locked write must not emit trust_level_change audit event');

      // Unlock again to verify stored value is intact
      unlockProfile(encRoot, 'trust-password');
      assert.equal(loadDecisionRules(encUser.username).trustLevel, 'supervised_auto');
    } finally {
      setAuditEnabled(false);
    }
  } finally {
    lockProfile(encRoot);
  }
});
