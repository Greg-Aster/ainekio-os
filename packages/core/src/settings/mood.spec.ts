import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setAuditEnabled } from '../system/audit.js';
import { initializeEncryption, lockProfile } from '../security/encryption.js';
import { invalidateModelCache } from '../models/model-resolver.js';
import {
  isPersonaSummaryGloballyEnabled,
  loadMoodSettings,
  loadMoodState,
  MoodSettingsValidationError,
  saveMoodSettings,
  saveMoodState,
  validateMoodSettingsUpdate,
} from './mood-settings.js';
import {
  getProfilePaths,
  registerProfileStorageConfigGetter,
  systemPaths,
} from '../storage/path-builder.js';
import { loadPersonaFacetConfig, PersonaFacetConfigurationError, savePersonaFacetConfig } from '../persona/persona-facets.js';
import { getProfileStorageConfig } from '../auth/users.js';
import { MoodClassifierNode } from '../nodes/persona/mood-classifier.node.js';
import { MoodContextLoaderNode } from '../nodes/persona/mood-context-loader.node.js';
import { MoodPersonaSwitchNode } from '../nodes/persona/mood-persona-switch.node.js';

const username = `_mood-spec-${process.pid}-${Date.now()}`;
const paths = getProfilePaths(username);
const profileRoot = paths.root;

setAuditEnabled(false);
try {
  const profileModels = JSON.parse(fs.readFileSync(path.join(systemPaths.etc, 'models.json'), 'utf8'));
  const rootPersonaSummaryEnabled = typeof profileModels.globalSettings?.includePersonaSummary === 'boolean'
    ? profileModels.globalSettings.includePersonaSummary
    : true;
  const profilePersonaSummaryEnabled = !rootPersonaSummaryEnabled;
  profileModels.globalSettings = {
    ...profileModels.globalSettings,
    includePersonaSummary: profilePersonaSummaryEnabled,
  };
  fs.mkdirSync(paths.etc, { recursive: true });
  fs.writeFileSync(path.join(paths.etc, 'models.json'), `${JSON.stringify(profileModels, null, 2)}\n`, 'utf8');
  invalidateModelCache();
  assert.equal(
    isPersonaSummaryGloballyEnabled(username),
    profilePersonaSummaryEnabled,
    'Mood must read the target profile model registry instead of the root template',
  );

  const facetsPath = path.join(profileRoot, 'persona', 'facets.json');
  fs.mkdirSync(path.dirname(facetsPath), { recursive: true });
  fs.writeFileSync(facetsPath, '', 'utf8');

  assert.throws(
    () => loadPersonaFacetConfig(username),
    (error: unknown) => error instanceof PersonaFacetConfigurationError && error.code === 'empty',
  );

  const result = await MoodClassifierNode.execute({
    reviewContext: {
      activeFacet: 'friend',
      candidates: [
        { id: 'default', name: 'Default' },
        { id: 'friend', name: 'Friend' },
      ],
      buffers: [],
      eligible: true,
      forceBaseline: true,
      settings: { baselineFacet: 'default' },
    },
  }, { username } as any, {});

  assert.equal(result.selectedFacet, 'default');
  assert.equal(result.confidence, 1);
  assert.equal((result.decision as Record<string, unknown>).forcedBaseline, true);

  fs.writeFileSync(paths.personaCore, '{"identity":{"name":"Default"}}\n', 'utf8');
  fs.writeFileSync(path.join(paths.persona, 'friend.json'), '{"identity":{"name":"Friend"}}\n', 'utf8');
  fs.writeFileSync(facetsPath, `${JSON.stringify({
    version: '1.0.0',
    lastUpdated: new Date().toISOString(),
    activeFacet: 'default',
    facets: {
      default: { name: 'Default', enabled: true, personaFile: 'core.json' },
      friend: { name: 'Friend', enabled: true, personaFile: 'friend.json' },
      inactive: { name: 'Persona Off', enabled: true, personaFile: null },
    },
  }, null, 2)}\n`, 'utf8');

  const reviewContext = {
    activeFacet: 'default',
    eligible: true,
    candidates: [{ id: 'default' }, { id: 'friend' }],
    forceBaseline: false,
    settings: { minimumConfidence: 0.6 },
  };
  const switched = await MoodPersonaSwitchNode.execute({
    decision: {
      selectedFacet: 'friend',
      detectedMood: 'social',
      confidence: 0.9,
      reason: 'Conversation is social.',
    },
    reviewContext,
  }, { username } as any, {});
  assert.equal(switched.changed, true);
  assert.equal(loadPersonaFacetConfig(username).activeFacet, 'friend');

  const repeated = await MoodPersonaSwitchNode.execute({
    decision: {
      selectedFacet: 'friend',
      detectedMood: 'social',
      confidence: 0.9,
      reason: 'Conversation remains social.',
    },
    reviewContext: { ...reviewContext, activeFacet: 'friend' },
  }, { username } as any, {});
  assert.equal(repeated.changed, false);

  fs.writeFileSync(path.join(paths.persona, 'friend.json'), '{invalid', 'utf8');
  await assert.rejects(
    MoodContextLoaderNode.execute({}, { username } as any, {}),
    /JSON|Expected property name|Unexpected token/,
  );

  fs.mkdirSync(paths.state, { recursive: true });
  fs.writeFileSync(path.join(paths.state, 'mood-state.json'), '{invalid', 'utf8');
  assert.throws(() => loadMoodState(username), /JSON|Expected property name|Unexpected token/);

  // M5: baselineFacet validation rejects 'inactive', disabled facets, and unknown facets with MoodSettingsValidationError
  fs.writeFileSync(path.join(paths.persona, 'friend.json'), '{"identity":{"name":"Friend"}}\n', 'utf8');
  fs.writeFileSync(path.join(paths.persona, 'disabled.json'), '{"identity":{"name":"Disabled"}}\n', 'utf8');
  fs.writeFileSync(facetsPath, `${JSON.stringify({
    version: '1.0.0',
    lastUpdated: new Date().toISOString(),
    activeFacet: 'default',
    facets: {
      default: { name: 'Default', enabled: true, personaFile: 'core.json' },
      friend: { name: 'Friend', enabled: true, personaFile: 'friend.json' },
      disabled: { name: 'Disabled', enabled: false, personaFile: 'disabled.json' },
      inactive: { name: 'Persona Off', enabled: true, personaFile: null },
    },
  }, null, 2)}\n`, 'utf8');

  assert.throws(
    () => validateMoodSettingsUpdate(username, { baselineFacet: 'inactive' }),
    (error: unknown) => error instanceof MoodSettingsValidationError && /inactive/i.test(error.message),
  );
  assert.throws(
    () => saveMoodSettings(username, { baselineFacet: 'inactive' }, username),
    (error: unknown) => error instanceof MoodSettingsValidationError,
  );
  assert.throws(
    () => validateMoodSettingsUpdate(username, { baselineFacet: 'disabled' }),
    (error: unknown) => error instanceof MoodSettingsValidationError && /enabled persona facet/i.test(error.message),
  );
  assert.throws(
    () => validateMoodSettingsUpdate(username, { baselineFacet: 'nonexistent' }),
    (error: unknown) => error instanceof MoodSettingsValidationError && /enabled persona facet/i.test(error.message),
  );
  assert.equal(validateMoodSettingsUpdate(username, { baselineFacet: 'friend' }).baselineFacet, 'friend');

  // Persisted corrupt etc/mood.json and baselineFacet: 'inactive' both fail loudly on load
  fs.writeFileSync(path.join(paths.etc, 'mood.json'), '{corrupt', 'utf8');
  assert.throws(() => loadMoodSettings(username), /JSON|Expected property name|Unexpected token/);
  fs.writeFileSync(path.join(paths.etc, 'mood.json'), JSON.stringify({ settings: { baselineFacet: 'inactive' } }), 'utf8');
  assert.throws(
    () => loadMoodSettings(username),
    (error: unknown) => error instanceof MoodSettingsValidationError,
  );
} finally {
  invalidateModelCache();
  fs.rmSync(profileRoot, { recursive: true, force: true });
}

// C2: AES-256 encrypted mood settings & state + locked-profile & read-only fallback enforcement
{
  const encRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mood-aes-spec-'));
  const encUser = `mood-aes-spec-${process.pid}`;
  const origUsersDb = systemPaths.usersDb;
  systemPaths.usersDb = path.join(encRoot, 'users.json');
  fs.writeFileSync(systemPaths.usersDb, JSON.stringify({
    version: 1,
    users: [{
      id: 'mood-aes-owner',
      username: encUser,
      role: 'owner',
      metadata: {
        profileStorage: { path: encRoot, type: 'encrypted', encryption: { type: 'aes256' } },
      },
    }],
  }));
  registerProfileStorageConfigGetter(getProfileStorageConfig);
  initializeEncryption(encRoot, 'mood-test-password');

  try {
    const { storageClient } = await import('../storage/storage-client.js');
    storageClient.writeSync({
      username: encUser,
      category: 'config',
      subcategory: 'persona',
      relativePath: 'core.json',
      data: '{"identity":{"name":"Default"}}\n',
      encoding: 'utf8',
    });
    storageClient.writeSync({
      username: encUser,
      category: 'config',
      subcategory: 'persona',
      relativePath: 'friend.json',
      data: '{"identity":{"name":"Friend"}}\n',
      encoding: 'utf8',
    });
    savePersonaFacetConfig(encUser, {
      version: '0.2.0',
      lastUpdated: new Date().toISOString(),
      activeFacet: 'default',
      facets: {
        default: { name: 'Default', enabled: true, personaFile: 'core.json' },
        friend: { name: 'Friend', enabled: true, personaFile: 'friend.json' },
        inactive: { name: 'Persona Off', enabled: true, personaFile: null },
      },
    }, encUser);

    // Missing mood files return defaults / {} while unlocked
    assert.equal(loadMoodSettings(encUser).baselineFacet, 'default');
    assert.deepEqual(loadMoodState(encUser), {});

    // Save encrypted etc/mood.json.enc and state/mood-state.json.enc with no plaintext shadows
    const savedSettings = saveMoodSettings(encUser, { baselineFacet: 'friend', minimumConfidence: 0.75 }, encUser);
    assert.equal(savedSettings.baselineFacet, 'friend');
    assert.equal(fs.existsSync(path.join(encRoot, 'etc', 'mood.json')), false, 'must not create plaintext mood.json');
    assert.equal(fs.existsSync(path.join(encRoot, 'etc', 'mood.json.enc')), true);
    assert.doesNotMatch(fs.readFileSync(path.join(encRoot, 'etc', 'mood.json.enc'), 'utf8'), /friend/);
    assert.equal(loadMoodSettings(encUser).baselineFacet, 'friend');
    assert.equal(loadMoodSettings(encUser).minimumConfidence, 0.75);

    const savedState = saveMoodState(encUser, { activeFacet: 'friend', detectedMood: 'curious', confidence: 0.85 });
    assert.equal(savedState.detectedMood, 'curious');
    assert.equal(fs.existsSync(path.join(encRoot, 'state', 'mood-state.json')), false, 'must not create plaintext mood-state.json');
    assert.equal(fs.existsSync(path.join(encRoot, 'state', 'mood-state.json.enc')), true);
    assert.doesNotMatch(fs.readFileSync(path.join(encRoot, 'state', 'mood-state.json.enc'), 'utf8'), /curious/);
    assert.equal(loadMoodState(encUser).detectedMood, 'curious');

    // Lock profile with stale plaintext copies present -> must throw locked error, never fall back or overwrite plaintext
    fs.writeFileSync(path.join(encRoot, 'etc', 'mood.json'), JSON.stringify({ settings: { baselineFacet: 'default' } }), 'utf8');
    fs.writeFileSync(path.join(encRoot, 'state', 'mood-state.json'), JSON.stringify({ detectedMood: 'stale' }), 'utf8');
    lockProfile(encRoot);

    assert.throws(() => loadMoodSettings(encUser), /locked/i);
    assert.throws(() => loadMoodState(encUser), /locked/i);
    assert.throws(() => saveMoodSettings(encUser, { minimumConfidence: 0.9 }, encUser), /locked/i);
    assert.throws(() => saveMoodState(encUser, { detectedMood: 'bypass' }), /locked/i);
    assert.equal(JSON.parse(fs.readFileSync(path.join(encRoot, 'state', 'mood-state.json'), 'utf8')).detectedMood, 'stale');
  } finally {
    lockProfile(encRoot);
    systemPaths.usersDb = origUsersDb;
    fs.rmSync(encRoot, { recursive: true, force: true });
  }
}

// C2 read-only fallback mode blocks mood writes cleanly
{
  const tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'mood-fallback-spec-'));
  const fbUser = `mood-fallback-${process.pid}`;
  const fbProfileRoot = getProfilePaths(fbUser).root;
  const origUsersDb = systemPaths.usersDb;
  systemPaths.usersDb = path.join(tempBase, 'users.json');
  fs.writeFileSync(systemPaths.usersDb, JSON.stringify({
    version: 1,
    users: [{
      id: 'mood-fb-owner',
      username: fbUser,
      role: 'owner',
      metadata: {
        profileStorage: {
          path: path.join(tempBase, 'disconnected-volume'),
          type: 'external',
          fallbackBehavior: 'readonly',
        },
      },
    }],
  }));
  registerProfileStorageConfigGetter(getProfileStorageConfig);

  try {
    fs.mkdirSync(path.join(fbProfileRoot, 'persona'), { recursive: true });
    fs.writeFileSync(path.join(fbProfileRoot, 'persona', 'core.json'), '{}\n', 'utf8');
    fs.writeFileSync(path.join(fbProfileRoot, 'persona', 'facets.json'), JSON.stringify({
      version: '0.2.0',
      lastUpdated: new Date().toISOString(),
      activeFacet: 'default',
      facets: {
        default: { name: 'Default', enabled: true, personaFile: 'core.json' },
      },
    }), 'utf8');

    assert.equal(loadMoodSettings(fbUser).baselineFacet, 'default');
    assert.deepEqual(loadMoodState(fbUser), {});
    assert.throws(() => saveMoodSettings(fbUser, { minimumConfidence: 0.8 }, fbUser), /read-only fallback/i);
    assert.throws(() => saveMoodState(fbUser, { detectedMood: 'blocked' }), /read-only fallback/i);
  } finally {
    systemPaths.usersDb = origUsersDb;
    setAuditEnabled(true);
    fs.rmSync(fbProfileRoot, { recursive: true, force: true });
    fs.rmSync(tempBase, { recursive: true, force: true });
  }
}

console.log('mood contract passed');
