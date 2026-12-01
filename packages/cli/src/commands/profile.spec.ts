import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const cliMain = fileURLToPath(new URL('../main.ts', import.meta.url));
const cacheDir = path.join(repoRoot, 'node_modules', '.cache');
fs.mkdirSync(cacheDir, { recursive: true });

// Keep test root inside ignored cache so validateProfilePath allows sibling profile destinations
// (it intentionally blocks /tmp and METAHUMAN_INTERNAL_PATHS).
const testRoot = fs.mkdtempSync(path.join(cacheDir, 'cli-profile-spec-'));
process.env.METAHUMAN_ROOT = testRoot;

const { setAuditEnabled } = await import('@metahuman/core');
const { createUser, getProfileStorageConfig, updateProfileStorage } = await import('@metahuman/core/users');
const { initializeEncryption } = await import('@metahuman/core/encryption');
setAuditEnabled(false);

const alice = createUser('alice', 'alice-password-123', 'owner');
const guest = createUser('guest_user', 'guest-password-123', 'guest');

const aliceDefaultRoot = path.join(testRoot, 'profiles', alice.username);
fs.mkdirSync(path.join(aliceDefaultRoot, 'persona'), { recursive: true });
fs.mkdirSync(path.join(aliceDefaultRoot, 'etc'), { recursive: true });
fs.writeFileSync(path.join(aliceDefaultRoot, 'persona', 'core.json'), JSON.stringify({ identity: { name: 'Alice' } }));
fs.writeFileSync(path.join(aliceDefaultRoot, 'etc', 'voice.json'), JSON.stringify({ provider: 'kokoro' }));

after(() => {
  fs.rmSync(testRoot, { recursive: true, force: true });
});

function runCli(args: string[], extraEnv: Record<string, string> = {}) {
  return spawnSync(process.execPath, ['--import', 'tsx', cliMain, ...args], {
    cwd: repoRoot,
    env: {
      ...process.env,
      METAHUMAN_ROOT: testRoot,
      ...extraEnv,
    },
    encoding: 'utf8',
  });
}

test('CLI --user banner writes to stderr so stdout stays clean for machine-readable voice-config output', () => {
  const res = runCli(['--user', alice.username, 'profile', 'path', '--voice-config']);
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stdout, /Running as user:/, 'banner must not pollute stdout');
  assert.match(res.stderr, /Running as user: alice/);
  const lines = res.stdout.trim().split('\n');
  assert.equal(lines.at(-1), path.join(aliceDefaultRoot, 'etc', 'voice.json'));
});

test('CLI rejects guest accounts for profile path, set, reset, and validate', () => {
  const dest = path.join(testRoot, 'guest-dest');
  for (const args of [
    ['--user', guest.username, 'profile', 'path'],
    ['--user', guest.username, 'profile', 'path', 'set', dest],
    ['--user', guest.username, 'profile', 'path', 'reset'],
    ['--user', guest.username, 'profile', 'validate', dest],
  ]) {
    const res = runCli(args);
    assert.equal(res.status, 1, `Expected guest rejection for: ${args.join(' ')}`);
    assert.match(res.stderr, /Guest accounts cannot/i);
  }
});

test('CLI resolves sole non-guest user when only owner+guest exist, then requires --user once a second non-guest exists', () => {
  // With 1 owner + 1 guest, omitting --user resolves unambiguously to alice
  const singleRes = runCli(['profile', 'path']);
  assert.equal(singleRes.status, 0, singleRes.stderr);
  assert.match(singleRes.stdout, /Username:\s+alice/);
  assert.match(singleRes.stdout, /Encryption:\s+none/);

  // Invalid migrate subcommand exits 1 instead of 0
  const badMigrate = runCli(['--user', alice.username, 'profile', 'migrate', 'unknown-sub']);
  assert.equal(badMigrate.status, 1);
  assert.match(badMigrate.stderr, /Usage: mh profile migrate status/);

  // Create a second non-guest user (bob)
  const bob = createUser('bob', 'bob-password-123', 'standard');
  const bobRoot = path.join(testRoot, 'bob-storage', 'profile');
  fs.mkdirSync(path.join(bobRoot, 'persona'), { recursive: true });
  fs.writeFileSync(path.join(bobRoot, 'persona', 'core.json'), JSON.stringify({ identity: { name: 'Bob' } }));
  updateProfileStorage(bob.id, { path: bobRoot, type: 'internal' });

  // Omitting --user must now fail cleanly via awaited error handler (exit 1)
  for (const args of [
    ['profile', 'path'],
    ['profile', 'path', 'set', path.join(testRoot, 'ambiguous-dest')],
    ['profile', 'path', 'reset'],
  ]) {
    const res = runCli(args);
    assert.equal(res.status, 1, `Expected ambiguous-user failure for: ${args.join(' ')}`);
    assert.match(res.stderr, /Multiple users exist.*--user/i);
  }

  // validate allows non-existent destinations (checkExists: false) and rejects cross-user overlap
  const validNonExistent = path.join(testRoot, 'alice-brand-new');
  const valOk = runCli(['--user', alice.username, 'profile', 'validate', validNonExistent]);
  assert.equal(valOk.status, 0, valOk.stderr);
  assert.match(valOk.stdout, /Path is valid/);

  for (const overlappingTarget of [bobRoot, path.join(bobRoot, 'sub'), path.dirname(bobRoot)]) {
    const valOverlap = runCli(['--user', alice.username, 'profile', 'validate', overlappingTarget]);
    assert.equal(valOverlap.status, 1, `Expected overlap validation failure for ${overlappingTarget}`);
    assert.match(valOverlap.stderr, /another account/i);

    const setOverlap = runCli(['--user', alice.username, 'profile', 'path', 'set', overlappingTarget]);
    assert.equal(setOverlap.status, 1, `Expected overlap migration failure for ${overlappingTarget}`);
    assert.doesNotMatch(setOverlap.stdout, /Migration complete!/);
    assert.match(setOverlap.stderr, /another account/i);
  }
});

test('CLI profile path set reports migration failures with exit 1 and succeeds for non-existent destinations', () => {
  // Non-empty destination causes migrateProfile to fail; CLI must exit 1 and NEVER print "Migration complete!"
  const occupiedDest = path.join(testRoot, 'occupied-dest');
  fs.mkdirSync(occupiedDest, { recursive: true });
  fs.writeFileSync(path.join(occupiedDest, 'blocker.txt'), 'keep me');

  const failRes = runCli(['--user', alice.username, 'profile', 'path', 'set', occupiedDest]);
  assert.equal(failRes.status, 1);
  assert.doesNotMatch(failRes.stdout, /Migration complete!/);
  assert.match(failRes.stderr, /Migration failed|not empty/i);
  assert.equal(getProfileStorageConfig(alice.username), undefined, 'failed migration must not update storage config');

  // Non-existent destination succeeds and updates storage config
  const cleanDest = path.join(testRoot, 'alice-migrated');
  const okRes = runCli(['--user', alice.username, 'profile', 'path', 'set', cleanDest]);
  assert.equal(okRes.status, 0, okRes.stderr);
  assert.match(okRes.stdout, /Migration complete!/);
  assert.equal(getProfileStorageConfig(alice.username)?.path, cleanDest);
  assert.equal(
    JSON.parse(fs.readFileSync(path.join(cleanDest, 'persona', 'core.json'), 'utf8')).identity.name,
    'Alice'
  );
});

test('CLI profile path displays encryption status and blocks migrating locked AES-256 and LUKS sources', () => {
  // 1. Locked AES-256 source
  const aesRoot = path.join(testRoot, 'alice-aes');
  fs.mkdirSync(path.join(aesRoot, 'persona'), { recursive: true });
  fs.writeFileSync(path.join(aesRoot, 'persona', 'core.json'), '{"name":"Alice"}');
  initializeEncryption(aesRoot, 'test-aes-pass-123');
  updateProfileStorage(alice.id, {
    path: aesRoot,
    type: 'encrypted',
    encryption: { type: 'aes256', unlocked: false },
  });

  const aesPathRes = runCli(['--user', alice.username, 'profile', 'path']);
  assert.equal(aesPathRes.status, 0, aesPathRes.stderr);
  assert.match(aesPathRes.stdout, /Encryption:\s+aes256 \(locked\)/);

  const aesMigRes = runCli(['--user', alice.username, 'profile', 'path', 'set', path.join(testRoot, 'alice-aes-out')]);
  assert.equal(aesMigRes.status, 1);
  assert.doesNotMatch(aesMigRes.stdout, /Migration complete!/);
  assert.match(aesMigRes.stderr, /encrypted \(aes256\) and currently locked/i);

  // 2. Locked LUKS source (unmounted mapper)
  const luksRoot = path.join(testRoot, 'alice-luks');
  fs.mkdirSync(luksRoot, { recursive: true });
  updateProfileStorage(alice.id, {
    path: luksRoot,
    type: 'encrypted',
    encryption: {
      type: 'luks',
      unlocked: false,
      mapperName: `metahuman-locked-spec-${process.pid}`,
      mountPoint: luksRoot,
    },
  });

  const luksPathRes = runCli(['--user', alice.username, 'profile', 'path']);
  assert.equal(luksPathRes.status, 0, luksPathRes.stderr);
  assert.match(luksPathRes.stdout, /Encryption:\s+luks \(locked\)/);

  const luksMigRes = runCli(['--user', alice.username, 'profile', 'path', 'set', path.join(testRoot, 'alice-luks-out')]);
  assert.equal(luksMigRes.status, 1);
  assert.doesNotMatch(luksMigRes.stdout, /Migration complete!/);
  assert.match(luksMigRes.stderr, /encrypted \(luks\) and currently locked/i);
});

test('CLI setup status uses execFileSync without shell injection from USER env var', () => {
  const sentinel = path.join(testRoot, 'shell-injection-sentinel');
  const res = runCli(['setup', 'status'], {
    USER: `$(touch ${sentinel})`,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.existsSync(sentinel), false, 'USER env var must never be evaluated by a shell');
  assert.match(res.stdout, /User in 'metahuman' group:\s+✗ No/);
});
