import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setAuditEnabled } from '../system/audit.js';
import {
  getEncryptionStatus,
  isProfileStorageConfig,
  lockProfile,
  setupEncryption,
  unlockProfile,
} from './encryption-manager.js';
import {
  changePassword,
  decryptToString,
  ENCRYPTION_META_FILE,
  getCachedKey,
  initializeEncryption,
  isProfileEncrypted,
  isProfileUnlocked,
  lockProfile as lockAesProfile,
  unlockProfile as unlockAesProfile,
  type EncryptedData,
} from './encryption.js';
import {
  assertValidMapperName,
  closeLuks,
  createLuksContainer,
  getLuksInfo,
  getLuksUUID,
  isLuksOpen,
  mountLuks,
  openLuks,
  parseLuksDump,
  unmountLuks,
} from './luks.js';
import {
  createMetaHumanContainer,
  isMetaHumanContainer,
  parseVeraCryptListOutput,
} from './veracrypt.js';
import { findOverlappingProfileOwner, migrateProfile, resetProfileToDefault } from '../profiles/profile-migration.js';
import {
  handleGetProfilePath,
  handleMigrateProfilePath,
  handleResetProfilePath,
  handleSwitchProfilePath,
  handleValidateProfilePath,
} from '../api/handlers/profile-path.js';
import { handleEncryptProfilePath } from '../api/handlers/profile-encryption.js';
import { handleGetVeracryptStatus } from '../api/handlers/veracrypt-status.js';
import { getDefaultProfilePath, registerProfileStorageConfigGetter, ROOT, systemPaths } from '../storage/path-builder.js';
import { createUser, getProfileStorageConfig, updateProfileStorage } from '../auth/users.js';

setAuditEnabled(false);

test('accepts complete profile storage configurations', () => {
  assert.equal(isProfileStorageConfig({
    path: '/profiles/example',
    type: 'encrypted',
    encryption: {
      type: 'luks',
      unlocked: false,
      volumePath: '/volumes/example.img',
    },
  }), true);
});

test('rejects partial or unknown storage and encryption contracts', () => {
  assert.equal(isProfileStorageConfig({ type: 'encrypted' }), false);
  assert.equal(isProfileStorageConfig({ path: '/profiles/example' }), false);
  assert.equal(isProfileStorageConfig({
    path: '/profiles/example',
    type: 'unknown',
  }), false);
  assert.equal(isProfileStorageConfig({
    path: '/profiles/example',
    type: 'encrypted',
    encryption: { type: 'unknown' },
  }), false);
});

test('AES-256 lifecycle keys cache by profilePath, verifies passwords, and supports password rotation', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-aes-lifecycle-'));
  const username = `aes-user-${process.pid}`;
  const profileDir = path.join(root, 'profiles', username);
  fs.mkdirSync(profileDir, { recursive: true });
  const prevUsersDb = systemPaths.usersDb;
  const prevProfiles = systemPaths.profiles;
  systemPaths.usersDb = path.join(root, 'users.json');
  systemPaths.profiles = path.join(root, 'profiles');
  registerProfileStorageConfigGetter(getProfileStorageConfig);

  const user = createUser(username, 'login-password-123', 'standard');
  // Point profileStorage to temp profileDir so we stay strictly inside tmpdir
  const users = JSON.parse(fs.readFileSync(systemPaths.usersDb, 'utf8'));
  users.users[0].metadata = { profileStorage: { path: profileDir, type: 'internal' } };
  fs.writeFileSync(systemPaths.usersDb, JSON.stringify(users, null, 2));

  t.after(async () => {
    await lockProfile(user.id);
    systemPaths.usersDb = prevUsersDb;
    systemPaths.profiles = prevProfiles;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const setup = await setupEncryption(user.id, 'aes256', 'secret-pass-1');
  assert.equal(setup.success, true, setup.error);
  assert.equal(isProfileUnlocked(profileDir), true);

  const unlockedStatus = await getEncryptionStatus(user.id);
  assert.equal(unlockedStatus.type, 'aes256');
  assert.equal(unlockedStatus.available, true);
  assert.equal(unlockedStatus.unlocked, true);

  const locked = await lockProfile(user.id);
  assert.equal(locked.success, true, locked.error);
  assert.equal(isProfileUnlocked(profileDir), false);
  assert.equal((await getEncryptionStatus(user.id)).unlocked, false);

  const badUnlock = await unlockProfile(user.id, 'wrong-password');
  assert.equal(badUnlock.success, false);
  assert.equal(isProfileUnlocked(profileDir), false, 'wrong password must not poison keyCache');

  const goodUnlock = await unlockProfile(user.id, 'secret-pass-1');
  assert.equal(goodUnlock.success, true, goodUnlock.error);
  assert.equal(isProfileUnlocked(profileDir), true);

  await changePassword(profileDir, 'secret-pass-1', 'secret-pass-2');
  await lockProfile(user.id);
  assert.equal((await unlockProfile(user.id, 'secret-pass-1')).success, false);
  assert.equal((await unlockProfile(user.id, 'secret-pass-2')).success, true);
});

test('LUKS validation rejects invalid mappers, volume paths, and container sizes, and parses LUKS1/LUKS2 dumps', async () => {
  assert.doesNotThrow(() => assertValidMapperName('metahuman-alice_01'));
  for (const bad of ['', 'alice', '../metahuman-a', 'metahuman-bad/name', '-flag', 'metahuman-a b']) {
    assert.throws(() => assertValidMapperName(bad), /Invalid LUKS mapper name/);
    assert.throws(() => isLuksOpen(bad), /Invalid LUKS mapper name/);
    assert.throws(() => getLuksInfo('/tmp/test.luks', bad), /Invalid LUKS mapper name/);
    await assert.rejects(() => openLuks('/tmp/test.luks', bad, 'pass'), /Invalid LUKS mapper name/);
    await assert.rejects(() => closeLuks(bad), /Invalid LUKS mapper name/);
    await assert.rejects(() => mountLuks(bad, '/media/metahuman/a'), /Invalid LUKS mapper name/);
    await assert.rejects(() => unmountLuks(bad), /Invalid LUKS mapper name/);
  }
  assert.throws(() => getLuksUUID('-flag.luks'), /Invalid LUKS volume path/);

  for (const badSize of [0, -10, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const res = await createLuksContainer('/tmp/never-created.luks', badSize, 'secret-pass');
    assert.equal(res.success, false);
    assert.match(res.error || '', /positive integer/i);
  }

  const luks1Dump = `
LUKS header information for /media/usb/profile.luks
Version:       \t1
Cipher name:   \taes
Cipher mode:   \txts-plain64
MK bits:       \t512
`;
  assert.deepEqual(parseLuksDump(luks1Dump), { cipher: 'aes', keySize: 512 });

  const luks2Dump = `
LUKS header information
Version:       \t2
Data segments:
  0: crypt
\toffset: 16777216 [bytes]
\tcipher: aes-xts-plain64
Keyslots:
  0: luks2
\tKey:        512 bits
\tCipher:     aes-xts-plain64
`;
  assert.deepEqual(parseLuksDump(luks2Dump), { cipher: 'aes-xts-plain64', keySize: 512 });
});

test('VeraCrypt list parser, marker check, and username validation handle real formats and reject bad inputs', async t => {
  const sampleOutput = [
    '1: /media/My Drive/metahuman-alice.vc /dev/mapper/veracrypt1 /media/veracrypt/My Profile',
    '2: /Users/bob/My Vault/metahuman-bob.vc /dev/disk4 /Volumes/Bob Vault',
    '3: /mnt/usb/plain.vc /dev/loop2 -',
    'Error: No volumes mounted.',
  ].join('\n');

  const parsed = parseVeraCryptListOutput(sampleOutput);
  assert.equal(parsed.length, 3);
  assert.deepEqual(parsed[0], {
    slot: 1,
    containerPath: '/media/My Drive/metahuman-alice.vc',
    mountPoint: '/media/veracrypt/My Profile',
    size: 0,
  });
  assert.deepEqual(parsed[1], {
    slot: 2,
    containerPath: '/Users/bob/My Vault/metahuman-bob.vc',
    mountPoint: '/Volumes/Bob Vault',
    size: 0,
  });
  assert.deepEqual(parsed[2], {
    slot: 3,
    containerPath: '/mnt/usb/plain.vc',
    mountPoint: '',
    size: 0,
  });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-vc-marker-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  assert.equal(isMetaHumanContainer(tmp), false);
  fs.writeFileSync(path.join(tmp, '.metahuman-profile'), JSON.stringify({ encryption: 'luks' }));
  assert.equal(isMetaHumanContainer(tmp), false, 'LUKS marker must not report as VeraCrypt');
  fs.writeFileSync(path.join(tmp, '.metahuman-profile'), '{not json');
  assert.equal(isMetaHumanContainer(tmp), false);
  fs.writeFileSync(path.join(tmp, '.metahuman-profile'), JSON.stringify({ encryption: 'veracrypt' }));
  assert.equal(isMetaHumanContainer(tmp), true);

  for (const badUser of ['../escape', 'a/b', 'a\\b', 'bad\0user', '']) {
    await assert.rejects(
      () => createMetaHumanContainer(tmp, badUser, 'password123', 1024 * 1024),
      /Invalid username/
    );
  }
});

test('migrateProfile handles overlap rejection, AES-256 encryption/decryption/rekeying, collision detection, and resetProfileToDefault', async t => {
  // Create a workspace-scoped temporary root outside METAHUMAN_INTERNAL_PATHS so validateProfilePath allows it
  const testRoot = fs.mkdtempSync(path.join(ROOT, '.tmp-migration-spec-'));
  const username = `miguser_${process.pid}`;
  const sourceProfileDir = path.join(testRoot, 'source-profile');
  const realDefaultProfileDir = getDefaultProfilePath(username);
  fs.mkdirSync(path.join(sourceProfileDir, 'memory', 'episodic'), { recursive: true });
  fs.mkdirSync(path.join(sourceProfileDir, 'persona'), { recursive: true });
  fs.mkdirSync(path.join(sourceProfileDir, 'etc'), { recursive: true });

  fs.writeFileSync(path.join(sourceProfileDir, 'memory', 'episodic', 'note.json'), JSON.stringify({ text: 'secret memory' }));
  fs.writeFileSync(path.join(sourceProfileDir, 'persona', 'core.json'), JSON.stringify({ name: 'Test Persona' }));
  fs.writeFileSync(path.join(sourceProfileDir, 'etc', 'models.json'), JSON.stringify({ model: 'local' }));
  fs.writeFileSync(path.join(sourceProfileDir, 'recovery-codes.json'), JSON.stringify({ codes: ['abc'] }));

  const prevUsersDb = systemPaths.usersDb;
  const prevProfiles = systemPaths.profiles;
  systemPaths.usersDb = path.join(testRoot, 'users.json');
  systemPaths.profiles = path.join(testRoot, 'profiles');
  registerProfileStorageConfigGetter(getProfileStorageConfig);

  const user = createUser(username, 'loginpass123', 'standard');
  updateProfileStorage(user.id, { path: sourceProfileDir, type: 'internal' });

  const destPlain = path.join(testRoot, 'dest-plain');
  const destAes1 = path.join(testRoot, 'dest-aes-1');
  const destAes2 = path.join(testRoot, 'dest-aes-2');
  const destDecrypted = path.join(testRoot, 'dest-decrypted');
  const destCollision = path.join(testRoot, 'dest-collision');

  t.after(() => {
    for (const p of [sourceProfileDir, realDefaultProfileDir, destPlain, destAes1, destAes2, destDecrypted, destCollision]) {
      lockAesProfile(p);
    }
    systemPaths.usersDb = prevUsersDb;
    systemPaths.profiles = prevProfiles;
    fs.rmSync(testRoot, { recursive: true, force: true });
    fs.rmSync(realDefaultProfileDir, { recursive: true, force: true });
  });

  async function runMigration(
    dest: string,
    opts?: Parameters<typeof migrateProfile>[3]
  ) {
    const gen = migrateProfile(user.id, username, dest, opts);
    while (true) {
      const next = await gen.next();
      if (next.done) return next.value;
    }
  }

  // 1. Overlapping path rejection (identical, nested child, ancestor)
  const sameResult = await runMigration(sourceProfileDir);
  assert.equal(sameResult.success, false);
  assert.match(sameResult.error || '', /overlap/i);

  const childResult = await runMigration(path.join(sourceProfileDir, 'nested'));
  assert.equal(childResult.success, false);
  assert.match(childResult.error || '', /overlap/i);

  const parentResult = await runMigration(path.dirname(sourceProfileDir));
  assert.equal(parentResult.success, false);
  assert.match(parentResult.error || '', /overlap/i);

  // 2. Unencrypted migration must NOT persist encryption: { type: 'none' }
  const plainResult = await runMigration(destPlain, { keepSource: true, validateIntegrity: true });
  assert.equal(plainResult.success, true, plainResult.error);
  const plainCfg = getProfileStorageConfig(username);
  assert.equal(plainCfg?.path, destPlain);
  assert.equal(plainCfg?.encryption, undefined, 'unencrypted migration must omit encryption config');

  // 3. Plaintext -> AES-256 migration: encrypts memory/persona, keeps etc/ and recovery-codes.json plaintext, unlocks keyCache
  const aes1Result = await runMigration(destAes1, {
    keepSource: true,
    validateIntegrity: false,
    encryption: { type: 'aes256', password: 'aes-password-1' },
  });
  assert.equal(aes1Result.success, true, aes1Result.error);
  assert.equal(isProfileEncrypted(destAes1), true);
  assert.equal(isProfileUnlocked(destAes1), true, 'new AES-256 destination must be unlocked in keyCache');
  assert.equal(fs.existsSync(path.join(destAes1, 'memory', 'episodic', 'note.json.enc')), true);
  assert.equal(fs.existsSync(path.join(destAes1, 'memory', 'episodic', 'note.json')), false);
  assert.equal(fs.existsSync(path.join(destAes1, 'etc', 'models.json')), true, 'etc/ must remain plaintext');
  assert.equal(fs.existsSync(path.join(destAes1, 'etc', 'models.json.enc')), false);
  assert.equal(fs.existsSync(path.join(destAes1, 'recovery-codes.json')), true, 'recovery-codes.json must remain plaintext');
  assert.equal(fs.existsSync(path.join(destAes1, 'recovery-codes.json.enc')), false);
  const aes1Cfg = getProfileStorageConfig(username);
  assert.equal(aes1Cfg?.encryption?.type, 'aes256');
  assert.equal(aes1Cfg?.encryption?.unlocked, true);
  assert.ok(aes1Cfg?.encryption?.encryptedAt);

  // 4. Locked AES-256 source must refuse migration
  lockAesProfile(destAes1);
  const lockedMigResult = await runMigration(destAes2, {
    keepSource: true,
    encryption: { type: 'aes256', password: 'aes-password-2' },
  });
  assert.equal(lockedMigResult.success, false);
  assert.match(lockedMigResult.error || '', /locked/i);

  // 5. Unlocked AES-256 -> AES-256 with new password: no .enc.enc double encryption, old source evicted
  assert.equal(unlockAesProfile(destAes1, 'aes-password-1'), true);
  const aes2Result = await runMigration(destAes2, {
    keepSource: true,
    validateIntegrity: false,
    encryption: { type: 'aes256', password: 'aes-password-2' },
  });
  assert.equal(aes2Result.success, true, aes2Result.error);
  assert.equal(isProfileUnlocked(destAes2), true);
  assert.equal(isProfileUnlocked(destAes1), false, 'old source key must be evicted from keyCache');
  assert.equal(fs.existsSync(path.join(destAes2, 'memory', 'episodic', 'note.json.enc')), true);
  assert.equal(fs.existsSync(path.join(destAes2, 'memory', 'episodic', 'note.json.enc.enc')), false, 'must never double-encrypt');
  assert.equal(fs.existsSync(path.join(destAes2, 'etc', 'models.json')), true);
  assert.equal(fs.existsSync(path.join(destAes2, 'recovery-codes.json')), true);
  const aes2Key = getCachedKey(destAes2);
  assert.ok(aes2Key);
  const noteEnc = JSON.parse(
    fs.readFileSync(path.join(destAes2, 'memory', 'episodic', 'note.json.enc'), 'utf8')
  ) as EncryptedData;
  assert.deepEqual(JSON.parse(decryptToString(noteEnc, aes2Key!)), { text: 'secret memory' });

  // 6. Unlocked AES-256 -> unencrypted target: decrypts files, skips encryption metadata, verifies integrity
  const decResult = await runMigration(destDecrypted, {
    keepSource: true,
    validateIntegrity: true,
  });
  assert.equal(decResult.success, true, decResult.error);
  assert.equal(isProfileUnlocked(destAes2), false, 'old AES-256 source key must be evicted');
  assert.equal(fs.existsSync(path.join(destDecrypted, ENCRYPTION_META_FILE)), false);
  assert.equal(fs.existsSync(path.join(destDecrypted, '.encryption-verify.enc')), false);
  assert.equal(fs.existsSync(path.join(destDecrypted, 'memory', 'episodic', 'note.json.enc')), false);
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(destDecrypted, 'memory', 'episodic', 'note.json'), 'utf8')),
    { text: 'secret memory' }
  );
  assert.equal(getProfileStorageConfig(username)?.encryption, undefined);

  // 7. Collision detection when mixed plaintext + .enc target the same logical destination
  updateProfileStorage(user.id, {
    path: destAes2,
    type: 'encrypted',
    encryption: { type: 'aes256', unlocked: true },
  });
  assert.equal(unlockAesProfile(destAes2, 'aes-password-2'), true);
  fs.writeFileSync(path.join(destAes2, 'memory', 'episodic', 'note.json'), '{"conflict":true}');
  const collisionResult = await runMigration(destCollision, { keepSource: true });
  assert.equal(collisionResult.success, false);
  assert.match(collisionResult.error || '', /collision/i);
  fs.unlinkSync(path.join(destAes2, 'memory', 'episodic', 'note.json'));

  // 8. Copy failure aborts migration: must NOT call updateProfileStorage or delete sourcePath
  if (process.getuid?.() !== 0) {
    const unreadable = path.join(destPlain, 'memory', 'episodic', 'unreadable.json');
    fs.writeFileSync(unreadable, '{}');
    fs.chmodSync(unreadable, 0o000);
    updateProfileStorage(user.id, { path: destPlain, type: 'internal' });
    const destCopyFail = path.join(testRoot, 'dest-copy-fail');
    try {
      const failCopyResult = await runMigration(destCopyFail, { keepSource: false, validateIntegrity: false });
      assert.equal(failCopyResult.success, false);
      assert.match(failCopyResult.error || '', /Failed to copy/i);
      assert.equal(getProfileStorageConfig(username)?.path, destPlain, 'storage config must NOT switch on copy failure');
      assert.equal(fs.existsSync(destPlain), true, 'sourcePath must NOT be deleted on copy failure');
    } finally {
      fs.chmodSync(unreadable, 0o600);
      fs.unlinkSync(unreadable);
    }
  }

  // 9. resetProfileToDefault preserves AES-256 config if defaultPath is encrypted, and fails if defaultPath is missing
  fs.mkdirSync(realDefaultProfileDir, { recursive: true });
  initializeEncryption(realDefaultProfileDir, 'default-aes-pass');
  updateProfileStorage(user.id, {
    path: destAes2,
    type: 'encrypted',
    encryption: { type: 'aes256', unlocked: true },
  });
  assert.equal(unlockAesProfile(destAes2, 'aes-password-2'), true);

  await resetProfileToDefault(user.id, username);
  assert.equal(isProfileUnlocked(destAes2), false, 'resetProfileToDefault must evict old custom key');
  const resetCfg = getProfileStorageConfig(username);
  assert.equal(resetCfg?.path, realDefaultProfileDir);
  assert.equal(resetCfg?.encryption?.type, 'aes256', 'reset must preserve AES-256 config on encrypted defaultPath');

  // Remove defaultPath and confirm resetProfileToDefault fails loudly instead of stranding
  const missingDefaultUser = createUser(`missing_${process.pid}`, 'loginpass123', 'standard');
  await assert.rejects(
    () => resetProfileToDefault(missingDefaultUser.id, missingDefaultUser.username),
    /Default profile directory does not exist/
  );
});

test('profile-path, profile-encryption, and veracrypt-status handlers enforce auth, guest blocks, and encryption contracts', async t => {
  const testRoot = fs.mkdtempSync(path.join(ROOT, '.tmp-handlers-spec-'));
  const prevUsersDb = systemPaths.usersDb;
  const prevProfiles = systemPaths.profiles;
  systemPaths.usersDb = path.join(testRoot, 'users.json');
  systemPaths.profiles = path.join(testRoot, 'profiles');
  registerProfileStorageConfigGetter(getProfileStorageConfig);

  const userA = createUser(`usera_${process.pid}`, 'pass12', 'standard');
  const userB = createUser(`userb_${process.pid}`, 'pass1234', 'standard');
  const profileA = path.join(testRoot, 'profile-a');
  const profileB = path.join(testRoot, 'profile-b');
  fs.mkdirSync(path.join(profileA, 'persona'), { recursive: true });
  fs.mkdirSync(path.join(profileB, 'persona'), { recursive: true });
  updateProfileStorage(userA.id, { path: profileA, type: 'internal' });
  updateProfileStorage(userB.id, { path: profileB, type: 'internal' });

  t.after(() => {
    lockAesProfile(profileA);
    lockAesProfile(profileB);
    systemPaths.usersDb = prevUsersDb;
    systemPaths.profiles = prevProfiles;
    fs.rmSync(testRoot, { recursive: true, force: true });
  });

  const guestReq = (body?: any) => ({
    path: '/api/profile-path',
    method: 'GET' as const,
    body,
    user: { userId: 'guest-id', username: 'guest', role: 'guest' as const, isAuthenticated: true },
  });
  const unauthReq = () => ({
    path: '/api/veracrypt/status',
    method: 'GET' as const,
    user: { userId: '', username: '', role: 'guest' as const, isAuthenticated: false },
  });
  const authReq = (u: typeof userA, body?: any) => ({
    path: '/api/profile-path',
    method: 'POST' as const,
    body,
    user: { userId: u.id, username: u.username, role: u.role, isAuthenticated: true },
  });

  // Guest blocking on profile-path GET, DELETE, POST /validate
  assert.equal((await handleGetProfilePath(guestReq())).status, 403);
  assert.equal((await handleResetProfilePath(guestReq())).status, 403);
  assert.equal((await handleValidateProfilePath(guestReq({ path: path.join(testRoot, 'other') }))).status, 403);

  // VeraCrypt status auth + guest guard
  assert.equal((await handleGetVeracryptStatus(unauthReq())).status, 401);
  assert.equal((await handleGetVeracryptStatus(guestReq())).status, 403);
  assert.equal((await handleGetVeracryptStatus(authReq(userA))).status, 200);

  // Validate profile path includes resolvedPath and blocks another user's profile
  const overlapValidate = await handleValidateProfilePath(authReq(userA, { path: profileB }));
  assert.equal(overlapValidate.status, 200);
  assert.equal(overlapValidate.data.valid, false);
  assert.equal(overlapValidate.data.resolvedPath, profileB);
  assert.match(overlapValidate.data.errors.join(' '), /another account/i);

  // Migrate rejects invalid containerSize and overlapping paths
  const badSizeRes = await handleMigrateProfilePath(authReq(userA, {
    path: path.join(testRoot, 'new-target'),
    encryption: { type: 'luks', password: 'password123', containerSize: -1 },
  }));
  assert.equal(badSizeRes.status, 400);
  assert.match(badSizeRes.error || '', /Container size/i);

  const nestedOverlapRes = await handleMigrateProfilePath(authReq(userA, {
    path: path.join(profileA, 'subdir'),
  }));
  assert.equal(nestedOverlapRes.status, 400);
  assert.match(nestedOverlapRes.error || '', /overlap/i);

  // Switch includes error inside data alongside details
  const emptyDir = path.join(testRoot, 'empty-dir');
  fs.mkdirSync(emptyDir, { recursive: true });
  const switchRes = await handleSwitchProfilePath(authReq(userA, { path: emptyDir }));
  assert.equal(switchRes.status, 400);
  assert.equal(switchRes.data?.error, 'No profile data found at this location');
  assert.ok(Array.isArray(switchRes.data?.details));

  // handleEncryptProfilePath: password min 8 for separate password, min 6 for useLoginPassword
  const shortCustomPass = await handleEncryptProfilePath(authReq(userA, {
    password: 'pass12',
    useLoginPassword: false,
  }));
  assert.equal(shortCustomPass.status, 400);
  assert.match(shortCustomPass.data?.error || '', /at least 8/);

  // With useLoginPassword=true, 6-char login password ('pass12') is accepted past length check
  // Verify wrong 6-char login password hits 401 (not 400 length error!)
  const wrongSixCharLogin = await handleEncryptProfilePath(authReq(userA, {
    password: 'wrong1',
    useLoginPassword: true,
  }));
  assert.equal(wrongSixCharLogin.status, 401);

  // Refuse in-place AES-256 when user is already on LUKS or VeraCrypt
  updateProfileStorage(userA.id, {
    path: profileA,
    type: 'encrypted',
    encryption: { type: 'luks', mapperName: `metahuman-${userA.username}`, mountPoint: profileA },
  });
  const luksBlockRes = await handleEncryptProfilePath(authReq(userA, {
    password: 'longpassword123',
    useLoginPassword: false,
  }));
  assert.equal(luksBlockRes.status, 400);
  assert.match(luksBlockRes.data?.error || '', /LUKS/i);

  // handleGetProfilePath reports isEncrypted=true for LUKS and VeraCrypt
  // Test VeraCrypt config on userB (using unencrypted dir? Note getProfilePathsWithStatus checks mount for luks/vc;
  // check fallback / metadata behavior on a VeraCrypt storageConfig when mounted or via AES-256)
  updateProfileStorage(userA.id, {
    path: profileA,
    type: 'encrypted',
    encryption: { type: 'aes256', unlocked: false },
  });
  const aesGetRes = await handleGetProfilePath(authReq(userA));
  assert.equal(aesGetRes.status, 200);
  assert.equal(aesGetRes.data.isEncrypted, true);
  assert.equal(aesGetRes.data.encryptionType, 'aes256');
});

test('migrateProfile enforces cross-user profile path overlap validation before creating files or containers', async t => {
  const testRoot = fs.mkdtempSync(path.join(ROOT, '.tmp-cross-user-overlap-'));
  const prevUsersDb = systemPaths.usersDb;
  const prevProfiles = systemPaths.profiles;
  systemPaths.usersDb = path.join(testRoot, 'users.json');
  systemPaths.profiles = path.join(testRoot, 'profiles');
  registerProfileStorageConfigGetter(getProfileStorageConfig);

  const alice = createUser(`alice_${process.pid}`, 'alicepass123', 'owner');
  const bob = createUser(`bob_${process.pid}`, 'bobpass123', 'standard');

  const aliceRoot = path.join(testRoot, 'storage-alice', 'profile');
  const bobParent = path.join(testRoot, 'storage-bob');
  const bobRoot = path.join(bobParent, 'profile');
  fs.mkdirSync(path.join(aliceRoot, 'persona'), { recursive: true });
  fs.mkdirSync(path.join(bobRoot, 'persona'), { recursive: true });
  fs.writeFileSync(path.join(aliceRoot, 'persona', 'core.json'), '{"name":"Alice"}');
  fs.writeFileSync(path.join(bobRoot, 'persona', 'core.json'), '{"name":"Bob"}');

  updateProfileStorage(alice.id, { path: aliceRoot, type: 'internal' });
  updateProfileStorage(bob.id, { path: bobRoot, type: 'internal' });

  t.after(() => {
    systemPaths.usersDb = prevUsersDb;
    systemPaths.profiles = prevProfiles;
    fs.rmSync(testRoot, { recursive: true, force: true });
  });

  async function runAliceMigration(dest: string, overwrite = true) {
    const events = [];
    const gen = migrateProfile(alice.id, alice.username, dest, { keepSource: true, overwrite });
    while (true) {
      const next = await gen.next();
      if (next.done) return { result: next.value, events };
      events.push(next.value);
    }
  }

  // Exact match, nested inside Bob's profile, and ancestor wrapping Bob's profile must all be rejected
  assert.equal(findOverlappingProfileOwner(bobRoot, alice.username), bob.username);
  assert.equal(findOverlappingProfileOwner(path.join(bobRoot, 'nested'), alice.username), bob.username);
  assert.equal(findOverlappingProfileOwner(bobParent, alice.username), bob.username);
  assert.equal(findOverlappingProfileOwner(path.join(testRoot, 'alice-new'), alice.username), null);

  for (const target of [bobRoot, path.join(bobRoot, 'nested'), bobParent]) {
    const { result, events } = await runAliceMigration(target, true);
    assert.equal(result.success, false, `Expected overlap failure for ${target}`);
    assert.match(result.error || '', /another account/i);
    assert.ok(events.some(e => e.step === 'validate' && e.status === 'failed'));
    assert.equal(getProfileStorageConfig(alice.username)?.path, aliceRoot, 'Alice config must remain unchanged');
  }

  // Bob's files must be untouched and nested directory must not have been created
  assert.equal(fs.readFileSync(path.join(bobRoot, 'persona', 'core.json'), 'utf8'), '{"name":"Bob"}');
  assert.equal(fs.existsSync(path.join(bobRoot, 'nested')), false);

  // Sibling destination outside Bob's tree succeeds
  const validDest = path.join(testRoot, 'storage-alice-new');
  const { result: okResult } = await runAliceMigration(validDest, false);
  assert.equal(okResult.success, true, okResult.error);
  assert.equal(getProfileStorageConfig(alice.username)?.path, validDest);
});

test('polkit LUKS helper, policy, rules, and installer enforce PKEXEC_UID binding and hardened contracts', t => {
  const helperPath = path.join(ROOT, 'scripts', 'polkit', 'metahuman-luks-helper');
  const policyPath = path.join(ROOT, 'scripts', 'polkit', 'com.metahuman.luks.policy');
  const rulesPath = path.join(ROOT, 'scripts', 'polkit', '50-metahuman-luks.rules');
  const setupPath = path.join(ROOT, 'scripts', 'setup-encryption.sh');

  // 1. Policy must pin helper and MUST NOT pass allow_gui
  const policyXml = fs.readFileSync(policyPath, 'utf8');
  assert.match(policyXml, /<annotate key="org\.freedesktop\.policykit\.exec\.path">\/usr\/local\/bin\/metahuman-luks-helper<\/annotate>/);
  assert.doesNotMatch(policyXml, /allow_gui/);

  // 2. Rules must allow headless/SSH metahuman group members and reject wrong actions/programs/non-members
  const rulesSrc = fs.readFileSync(rulesPath, 'utf8');
  const registeredRules: Array<(action: any, subject: any) => string> = [];
  const mockPolkit = {
    Result: { YES: 'YES', NO: 'NO', NOT_HANDLED: 'NOT_HANDLED' },
    addRule(fn: (action: any, subject: any) => string) { registeredRules.push(fn); },
    log() {},
  };
  new Function('polkit', rulesSrc)(mockPolkit);
  assert.equal(registeredRules.length, 1, 'rules file must register one polkit rule');
  const rule = registeredRules[0];

  const mkAction = (id: string, program?: string) => ({
    id,
    lookup: (k: string) => (k === 'program' ? program : undefined),
  });
  const mkSubject = (user: string, inGroup: boolean) => ({
    user,
    local: false,
    active: false,
    isInGroup: (g: string) => g === 'metahuman' && inGroup,
  });

  assert.equal(
    rule(mkAction('com.metahuman.luks.manage', '/usr/local/bin/metahuman-luks-helper'), mkSubject('alice', true)),
    'YES',
    'headless metahuman group member must be allowed'
  );
  assert.equal(
    rule(mkAction('com.metahuman.luks.manage', '/usr/local/bin/metahuman-luks-helper'), mkSubject('alice', false)),
    'NOT_HANDLED'
  );
  assert.equal(
    rule(mkAction('org.freedesktop.policykit.exec', '/usr/local/bin/metahuman-luks-helper'), mkSubject('alice', true)),
    'NOT_HANDLED'
  );
  assert.equal(
    rule(mkAction('com.metahuman.luks.manage', '/bin/sh'), mkSubject('alice', true)),
    'NO'
  );

  // 3. Dry-run LUKS helper validation & PKEXEC_UID ownership binding checks
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-luks-helper-spec-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const fakeVol = path.join(tmpDir, 'profile.luks');
  fs.writeFileSync(fakeVol, 'not-a-real-luks-header');
  const symlinkVol = path.join(tmpDir, 'link.luks');
  fs.symlinkSync(fakeVol, symlinkVol);

  const runHelper = (args: string[], pkexecUid?: string) => {
    const env = { ...process.env };
    if (pkexecUid === undefined) delete env.PKEXEC_UID;
    else env.PKEXEC_UID = pkexecUid;
    return spawnSync('bash', [helperPath, ...args], { env, encoding: 'utf8' });
  };

  if (process.getuid?.() !== 0) {
    const myUid = String(process.getuid!());
    const otherUid = myUid === '65534' ? '1' : '65534';

    // Missing PKEXEC_UID when non-root must fail
    const noUid = runHelper(['format', fakeVol]);
    assert.notEqual(noUid.status, 0);
    assert.match(noUid.stderr, /Unable to determine caller identity/);

    // Invalid PKEXEC_UID values must fail
    for (const badUid of ['', 'abc', '-1', '1000;id']) {
      const res = runHelper(['format', fakeVol], badUid);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /Invalid PKEXEC_UID/);
    }

    // Cross-user volume ownership mismatch must fail on format, open, uuid, dump
    for (const args of [
      ['format', fakeVol],
      ['open', fakeVol, 'metahuman-test'],
      ['uuid', fakeVol],
      ['dump', fakeVol],
    ]) {
      const res = runHelper(args, otherUid);
      assert.notEqual(res.status, 0, `Expected rejection for ${args.join(' ')}`);
      assert.match(res.stderr, /does not own volume/);
    }

    // Symlink volume must fail even when invoked by same UID
    const symRes = runHelper(['format', symlinkVol], myUid);
    assert.notEqual(symRes.status, 0);
    assert.match(symRes.stderr, /Symlinks are not allowed/);

    // Non-matching chown target uid:gid must fail immediately
    const chownMismatch = runHelper(['chown', '/media/metahuman/test', '0:0'], myUid);
    assert.notEqual(chownMismatch.status, 0);
    assert.match(chownMismatch.stderr, /may only chown mount point to/);

    // Non-existent/unverifiable mapper must fail closed on close, mkfs, mount
    for (const args of [
      ['close', 'metahuman-nonexistent-spec'],
      ['mkfs', 'metahuman-nonexistent-spec'],
      ['mount', 'metahuman-nonexistent-spec', '/media/metahuman/nonexistent-spec'],
    ]) {
      const res = runHelper(args, myUid);
      assert.notEqual(res.status, 0);
      assert.match(res.stderr, /Mapper device not found/);
    }

    // Unmount on unmounted path must fail closed
    const umountRes = runHelper(['unmount', '/media/metahuman/nonexistent-spec'], myUid);
    assert.notEqual(umountRes.status, 0);
    assert.match(umountRes.stderr, /not backed by an active MetaHuman LUKS mapper/);

    // Mount outside allowed prefixes must fail
    const badMpRes = runHelper(['mount', 'metahuman-test', '/tmp/escape'], myUid);
    assert.notEqual(badMpRes.status, 0);
    assert.match(badMpRes.stderr, /Mount point must be under/);
  }

  // 4. setup-encryption.sh CLI argument parsing & non-root guard
  const helpRes = spawnSync('bash', [setupPath, '--help'], { encoding: 'utf8' });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /--user <username>/);

  const badOpt = spawnSync('bash', [setupPath, '--bogus'], { encoding: 'utf8' });
  assert.notEqual(badOpt.status, 0);

  const missingUser = spawnSync('bash', [setupPath, '--user'], { encoding: 'utf8' });
  assert.notEqual(missingUser.status, 0);

  if (process.getuid?.() !== 0) {
    const nonRoot = spawnSync('bash', [setupPath, '--user', 'alice'], { encoding: 'utf8' });
    assert.notEqual(nonRoot.status, 0);
    assert.match(nonRoot.stderr, /must be run with sudo/);
  }
});
