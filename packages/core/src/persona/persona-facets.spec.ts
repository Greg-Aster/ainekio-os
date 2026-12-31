import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setAuditEnabled } from '../system/audit.js';
import { initializeEncryption, lockProfile } from '../security/encryption.js';
import {
  archivePersonaCore,
  deletePersonaCoreArchive,
  getActiveFacet,
  getDefaultDecisionRules,
  getDefaultPersonaCore,
  getIdentitySummary,
  listPersonaCoreArchives,
  loadDecisionRules,
  loadPersonaCore,
  loadPersonaWithFacet,
  savePersonaCore,
} from '../auth/identity.js';
import {
  getProfilePaths,
  registerProfileStorageConfigGetter,
  systemPaths,
} from '../storage/path-builder.js';
import {
  loadPersonaFacetConfig,
  loadPersonaFacetConfigFile,
  PersonaFacetConfigurationError,
  readPersonaFacetFile,
  resolvePersonaFacetPath,
  savePersonaFacetConfig,
  setActivePersonaFacet,
  type PersonaFacetConfigurationErrorCode,
} from './persona-facets.js';
import { getProfileStorageConfig } from '../auth/users.js';

const username = `_persona-facets-spec-${process.pid}-${Date.now()}`;
const paths = getProfilePaths(username);
const facetsPath = paths.personaFacets;

function expectConfigurationError(code: PersonaFacetConfigurationErrorCode, targetUser = username): void {
  assert.throws(
    () => loadPersonaFacetConfig(targetUser),
    (error: unknown) => error instanceof PersonaFacetConfigurationError && error.code === code,
  );
}

function write(value: unknown, targetPath = facetsPath): void {
  fs.writeFileSync(targetPath, typeof value === 'string' ? value : JSON.stringify(value), 'utf8');
}

function validConfig(): Record<string, unknown> {
  return {
    version: '0.2.0',
    lastUpdated: new Date().toISOString(),
    activeFacet: 'default',
    facets: {
      default: {
        name: 'Default',
        description: 'Core identity',
        personaFile: 'core.json',
        enabled: true,
      },
      inactive: {
        name: 'Persona Off',
        personaFile: null,
        enabled: true,
      },
    },
  };
}

setAuditEnabled(false);

// 1. Core validation & H3 prototype/symlink defenses
try {
  expectConfigurationError('missing');

  fs.mkdirSync(paths.persona, { recursive: true });
  fs.writeFileSync(path.join(paths.persona, 'core.json'), '{}\n', 'utf8');

  write('');
  expectConfigurationError('empty');

  write('{');
  expectConfigurationError('invalid_json');

  const withoutDefault = validConfig();
  delete (withoutDefault.facets as Record<string, unknown>).default;
  write(withoutDefault);
  expectConfigurationError('default_missing');

  write({ ...validConfig(), activeFacet: 'missing' });
  expectConfigurationError('active_facet_invalid');

  // H3: Reject __proto__, constructor, prototype, and non-identifier facet IDs
  for (const badId of ['__proto__', 'constructor', 'prototype', '_leading', '../escape', 'bad/id']) {
    const rawJson = JSON.stringify(validConfig()).replace(
      '"inactive":',
      `${JSON.stringify(badId)}:{"name":"Bad","personaFile":null,"enabled":true},"inactive":`,
    );
    write(rawJson);
    expectConfigurationError('invalid_structure');
    assert.throws(
      () => savePersonaFacetConfig(username, JSON.parse(rawJson), username),
      (error: unknown) => error instanceof PersonaFacetConfigurationError && error.code === 'invalid_structure',
    );
  }

  // H3: Prototype-chain keys must never satisfy activeFacet or setActivePersonaFacet
  for (const protoKey of ['toString', 'valueOf', 'constructor', '__proto__', 'prototype']) {
    write({ ...validConfig(), activeFacet: protoKey });
    expectConfigurationError('active_facet_invalid');
  }

  const valid = validConfig();
  write(valid);
  const loaded = loadPersonaFacetConfig(username);
  assert.equal(loaded.activeFacet, 'default');
  assert.equal(loaded.facets.default.personaFile, 'core.json');
  assert.equal(Object.getPrototypeOf(loaded.facets), null, 'facets map must have a null prototype');
  assert.throws(() => setActivePersonaFacet(username, 'constructor', username), /Invalid persona facet id/);
  assert.throws(() => setActivePersonaFacet(username, 'toString', username), /not found/);

  // H3: Symlink escape containment (symlinked file and symlinked subdirectory)
  const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-symlink-outside-'));
  try {
    const outsideFile = path.join(outsideRoot, 'secret.json');
    fs.writeFileSync(outsideFile, '{"identity":{"name":"Secret"}}\n', 'utf8');
    fs.symlinkSync(outsideFile, path.join(paths.persona, 'evil-link.json'));
    fs.symlinkSync(outsideRoot, path.join(paths.persona, 'evil-dir'));

    assert.equal(
      resolvePersonaFacetPath(paths.persona, { name: 'Evil', personaFile: 'evil-link.json', enabled: true }),
      null,
      'resolvePersonaFacetPath must reject symlinked persona files',
    );
    assert.equal(
      resolvePersonaFacetPath(paths.persona, { name: 'EvilDir', personaFile: 'evil-dir/secret.json', enabled: true }),
      null,
      'resolvePersonaFacetPath must reject symlinked subdirectories',
    );
    assert.throws(
      () => readPersonaFacetFile('evil-link.json', username),
      (error: unknown) => error instanceof PersonaFacetConfigurationError && error.code === 'persona_file_invalid',
    );
    assert.throws(
      () => readPersonaFacetFile('evil-dir/secret.json', username),
      (error: unknown) => error instanceof PersonaFacetConfigurationError && error.code === 'persona_file_invalid',
    );

    const withSymlinkFacet = validConfig();
    (withSymlinkFacet.facets as Record<string, unknown>).evil = {
      name: 'Evil',
      personaFile: 'evil-link.json',
      enabled: true,
    };
    write(withSymlinkFacet);
    expectConfigurationError('persona_file_invalid');

    const withSymlinkDir = validConfig();
    (withSymlinkDir.facets as Record<string, unknown>).evil = {
      name: 'EvilDir',
      personaFile: 'evil-dir/secret.json',
      enabled: true,
    };
    write(withSymlinkDir);
    expectConfigurationError('persona_file_invalid');
  } finally {
    fs.rmSync(outsideRoot, { recursive: true, force: true });
  }
} finally {
  fs.rmSync(paths.root, { recursive: true, force: true });
}

// 2. C1 + H4 + L2: AES-256 encrypted facets, faceted persona loading, locked profile, and archives
{
  const encRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-facets-aes-'));
  const encUser = `persona-facets-aes-${process.pid}`;
  const origUsersDb = systemPaths.usersDb;
  systemPaths.usersDb = path.join(encRoot, 'users.json');
  fs.writeFileSync(systemPaths.usersDb, JSON.stringify({
    version: 1,
    users: [{
      id: 'aes-owner',
      username: encUser,
      role: 'owner',
      metadata: {
        profileStorage: { path: encRoot, type: 'encrypted', encryption: { type: 'aes256' } },
      },
    }],
  }));
  registerProfileStorageConfigGetter(getProfileStorageConfig);
  initializeEncryption(encRoot, 'facets-test-password');

  try {
    // Missing core.json -> genuine uninitialized message without creating core.json
    assert.equal(getIdentitySummary(encUser), 'Identity not initialized. Run: mh init');
    assert.equal(fs.existsSync(path.join(encRoot, 'persona', 'core.json.enc')), false);

    // Save encrypted core.json and encrypted non-core facet file via storageClient
    const core = getDefaultPersonaCore();
    core.identity.name = 'CorePersona';
    savePersonaCore(core, new Date('2026-01-01T00:00:00.000Z'), encUser);
    assert.equal(fs.existsSync(path.join(encRoot, 'persona', 'core.json')), false);
    assert.equal(fs.existsSync(path.join(encRoot, 'persona', 'core.json.enc')), true);

    const { storageClient } = await import('../storage/storage-client.js');
    const writeFriend = storageClient.writeSync({
      username: encUser,
      category: 'config',
      subcategory: 'persona',
      relativePath: 'facets/friend.json',
      data: JSON.stringify({ identity: { name: 'FriendFacet', role: 'companion' } }),
      encoding: 'utf8',
    });
    assert.equal(writeFriend.success, true, writeFriend.error);
    assert.equal(fs.existsSync(path.join(encRoot, 'persona', 'facets', 'friend.json')), false);
    assert.equal(fs.existsSync(path.join(encRoot, 'persona', 'facets', 'friend.json.enc')), true);

    // Save facets.json through savePersonaFacetConfig -> encrypted .enc, no plaintext shadow
    const saved = savePersonaFacetConfig(encUser, {
      version: '0.2.0',
      lastUpdated: new Date().toISOString(),
      activeFacet: 'default',
      facets: {
        default: { name: 'Default', personaFile: 'core.json', enabled: true },
        friend: { name: 'Friend', personaFile: 'facets/friend.json', enabled: true },
        inactive: { name: 'Persona Off', personaFile: null, enabled: true },
      },
    }, encUser);
    assert.equal(saved.activeFacet, 'default');
    assert.equal(fs.existsSync(path.join(encRoot, 'persona', 'facets.json')), false, 'must not create plaintext facets.json');
    assert.equal(fs.existsSync(path.join(encRoot, 'persona', 'facets.json.enc')), true);
    assert.doesNotMatch(fs.readFileSync(path.join(encRoot, 'persona', 'facets.json.enc'), 'utf8'), /Friend/);

    // loadPersonaFacetConfig & loadPersonaFacetConfigFile decrypt AES-256 seamlessly
    assert.equal(loadPersonaFacetConfig(encUser).activeFacet, 'default');
    assert.equal(
      loadPersonaFacetConfigFile(path.join(encRoot, 'persona', 'facets.json')).activeFacet,
      'default',
    );

    // Switch active facet -> encrypted write, no plaintext shadow
    const switched = setActivePersonaFacet(encUser, 'friend', encUser, 'Test switch');
    assert.equal(switched.changed, true);
    assert.equal(fs.existsSync(path.join(encRoot, 'persona', 'facets.json')), false);
    assert.equal(getActiveFacet(encUser), 'friend');

    // H4 + C1: loadPersonaWithFacet(username) reads encrypted non-core facet and merges with core
    const merged = loadPersonaWithFacet(encUser);
    assert.equal(merged?.identity.name, 'FriendFacet');
    assert.equal(merged?.identity.role, 'companion');
    assert.equal(merged?.identity.purpose, core.identity.purpose);
    assert.deepEqual(readPersonaFacetFile('facets/friend.json', encUser), {
      identity: { name: 'FriendFacet', role: 'companion' },
    });

    // L2: Two archives in the same millisecond produce distinct nonced filenames
    const sameInstant = new Date('2026-06-15T10:20:30.456Z');
    const archive1 = archivePersonaCore(core, sameInstant, encUser);
    const archive2 = archivePersonaCore(core, sameInstant, encUser);
    assert.notEqual(archive1, archive2, 'archives in the same millisecond must not collide');
    assert.match(archive1, /^core-2026-06-15T10-20-30-456Z-[a-f0-9]{6}\.json$/);
    const listed = await listPersonaCoreArchives(encUser);
    assert.equal(listed.length, 2);
    assert.equal(listed[0].createdAt, '2026-06-15T10:20:30.456Z');

    // L2: Corrupt encrypted archive remains deletable via deletePersonaCoreArchive
    const corruptName = 'core-2026-06-15T10-20-31-000Z-abcdef.json';
    storageClient.writeSync({
      username: encUser,
      category: 'config',
      subcategory: 'persona',
      relativePath: `archives/${corruptName}`,
      data: '{corrupt json',
      encoding: 'utf8',
    });
    await deletePersonaCoreArchive(corruptName, encUser);
    assert.equal(fs.existsSync(path.join(encRoot, 'persona', 'archives', `${corruptName}.enc`)), false);
    await assert.rejects(
      deletePersonaCoreArchive('core-2026-06-15T10-20-32-000Z-abcdef.json', encUser),
      /^Error: File not found:/,
    );

    // Locked profile: stale plaintext must NOT bypass lock, and errors must NOT be masked as 'missing'
    fs.writeFileSync(path.join(encRoot, 'persona', 'facets.json'), JSON.stringify(validConfig()), 'utf8');
    fs.writeFileSync(path.join(encRoot, 'persona', 'core.json'), JSON.stringify(core), 'utf8');
    lockProfile(encRoot);

    assert.throws(
      () => loadPersonaFacetConfig(encUser),
      (error: unknown) => !(error instanceof PersonaFacetConfigurationError) && /locked/i.test(String(error)),
    );
    assert.throws(
      () => loadPersonaFacetConfigFile(path.join(encRoot, 'persona', 'facets.json')),
      (error: unknown) => !(error instanceof PersonaFacetConfigurationError) && /locked/i.test(String(error)),
    );
    assert.throws(
      () => savePersonaFacetConfig(encUser, validConfig(), encUser),
      (error: unknown) => !(error instanceof PersonaFacetConfigurationError) && /locked/i.test(String(error)),
    );
    assert.throws(
      () => setActivePersonaFacet(encUser, 'default', encUser),
      /locked/i,
    );
    assert.throws(() => readPersonaFacetFile('facets/friend.json', encUser), /locked/i);
    assert.throws(() => loadPersonaWithFacet(encUser), /locked/i);
    assert.throws(() => getActiveFacet(encUser), /locked/i);
    assert.throws(() => getIdentitySummary(encUser), /locked/i);
    await assert.rejects(deletePersonaCoreArchive(archive1, encUser), /locked/i);
  } finally {
    lockProfile(encRoot);
    systemPaths.usersDb = origUsersDb;
    fs.rmSync(encRoot, { recursive: true, force: true });
  }
}

// 3. C1 read-only fallback rejection + M6 template-only initialization + L2 corrupt summary & plaintext .enc handling
{
  const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-fallback-m6-'));
  const origUsersDb = systemPaths.usersDb;
  const origRoot = systemPaths.root;
  const fallbackUser = `persona-fallback-${process.pid}`;
  const fallbackProfileRoot = getProfilePaths(fallbackUser).root;
  const missingExternal = path.join(tempBase, 'disconnected-drive');
  const fakeSystemRoot = path.join(tempBase, 'fake-repo-root');

  systemPaths.usersDb = path.join(tempBase, 'users.json');
  fs.writeFileSync(systemPaths.usersDb, JSON.stringify({
    version: 1,
    users: [{
      id: 'fallback-owner',
      username: fallbackUser,
      role: 'owner',
      metadata: {
        profileStorage: {
          path: missingExternal,
          type: 'external',
          fallbackBehavior: 'readonly',
        },
      },
    }],
  }));
  registerProfileStorageConfigGetter(getProfileStorageConfig);

  try {
    // Seed fallback profile so reads succeed while writes must be blocked
    fs.mkdirSync(path.join(fallbackProfileRoot, 'persona'), { recursive: true });
    fs.writeFileSync(path.join(fallbackProfileRoot, 'persona', 'core.json'), '{}\n', 'utf8');
    fs.writeFileSync(path.join(fallbackProfileRoot, 'persona', 'facets.json'), JSON.stringify({
      version: '0.2.0',
      lastUpdated: new Date().toISOString(),
      activeFacet: 'default',
      facets: {
        default: { name: 'Default', personaFile: 'core.json', enabled: true },
        inactive: { name: 'Persona Off', personaFile: null, enabled: true },
      },
    }), 'utf8');

    assert.equal(loadPersonaFacetConfig(fallbackUser).activeFacet, 'default');
    assert.throws(
      () => savePersonaFacetConfig(fallbackUser, validConfig(), fallbackUser),
      /read-only fallback/i,
    );
    assert.throws(
      () => setActivePersonaFacet(fallbackUser, 'inactive', fallbackUser),
      /read-only fallback/i,
    );

    // L2: Corrupt core.json must propagate JSON error from getIdentitySummary (not "not initialized")
    fs.writeFileSync(path.join(fallbackProfileRoot, 'persona', 'core.json'), '{invalid json', 'utf8');
    assert.throws(() => getIdentitySummary(fallbackUser), /JSON|Expected property name|Unexpected token/);

    // L2: Plaintext profile with stray .enc archive must not double-strip .enc and crash listPersonaCoreArchives
    const plainUser = `persona-plain-${process.pid}`;
    const plainPaths = getProfilePaths(plainUser);
    try {
      fs.mkdirSync(path.join(plainPaths.persona, 'archives'), { recursive: true });
      fs.writeFileSync(
        path.join(plainPaths.persona, 'archives', 'core-2026-06-15T10-20-30-000Z.json.enc'),
        'stray-encrypted-blob',
        'utf8',
      );
      const archives = await listPersonaCoreArchives(plainUser);
      assert.deepEqual(archives, []);

      // M6: createInitialPersonaCore & createInitialDecisionRules must ignore live persona/*.json and use defaults when .template is absent
      fs.mkdirSync(path.join(fakeSystemRoot, 'persona'), { recursive: true });
      fs.writeFileSync(
        path.join(fakeSystemRoot, 'persona', 'core.json'),
        JSON.stringify({ ...getDefaultPersonaCore(), identity: { name: 'LEAKED_OWNER', role: 'owner', purpose: 'must not leak' } }),
        'utf8',
      );
      fs.writeFileSync(
        path.join(fakeSystemRoot, 'persona', 'decision-rules.json'),
        JSON.stringify({ ...getDefaultDecisionRules(), trustLevel: 'adaptive_auto' }),
        'utf8',
      );
      systemPaths.root = fakeSystemRoot;
      const initializedCore = loadPersonaCore(plainUser);
      assert.equal(initializedCore.identity.name, 'MetaHuman', 'must not fall back to live repo persona/core.json');
      const initializedRules = loadDecisionRules(plainUser);
      assert.equal(initializedRules.trustLevel, 'suggest', 'must not fall back to live repo persona/decision-rules.json');
    } finally {
      fs.rmSync(plainPaths.root, { recursive: true, force: true });
    }
  } finally {
    systemPaths.root = origRoot;
    systemPaths.usersDb = origUsersDb;
    fs.rmSync(fallbackProfileRoot, { recursive: true, force: true });
    fs.rmSync(tempBase, { recursive: true, force: true });
  }
}

setAuditEnabled(true);
console.log('persona facets contract passed');
