import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { setAuditEnabled } from '../../system/audit.js';
import { withUserContext } from '../../storage/context.js';
import { initializeEncryption, lockProfile, unlockProfile } from '../../security/encryption.js';
import { getDefaultPersonaCore, loadPersonaCore, savePersonaCore } from '../../auth/identity.js';
import { eventBus } from '../../infrastructure/event-bus/client.js';
import { acquireLock, profileMemoryResetLockName } from '../../system/locks.js';
import { registerProfileStorageConfigGetter, systemPaths } from '../../storage/path-builder.js';
import {
  createDefaultPersonaFacetConfig,
  savePersonaFacetConfig,
} from '../../persona/persona-facets.js';
import {
  addQuestion,
  loadSession,
  recordAnswer,
  saveSession,
  startSession,
  writeSessionSummary,
} from '../../persona/session-manager.js';
import { getTriggerConfigService } from '../../queue/trigger-config-service.js';
import { storageClient } from '../../storage/storage-client.js';
import { getProfileStorageConfig } from '../../auth/users.js';
import type { UnifiedRequest, UnifiedUser } from '../types.js';
import { handleGetMoodSettings, handleUpdateMoodSettings } from './mood-settings.js';
import {
  handleGetPersonaCoreManage,
  handleUpdatePersonaCoreManage,
} from './persona-core-manage.js';
import { handleGetPersonaFacet, handleSetPersonaFacet } from './persona-facet.js';
import {
  handleGetPersonaFacetsManage,
  handleUpdatePersonaFacetsManage,
} from './persona-facets-manage.js';
import {
  handlePersonaGeneratorAddNotes,
  handlePersonaGeneratorAnswer,
  handlePersonaGeneratorApply,
  handlePersonaGeneratorDiscard,
  handlePersonaGeneratorFinalize,
  handlePersonaGeneratorLoad,
  handlePersonaGeneratorPurgeSessions,
  handlePersonaGeneratorResetPersona,
  handlePersonaGeneratorStart,
  handlePersonaGeneratorUpdateAnswer,
} from './persona-generator.js';
import { handleGetPersonaCore, handleUpdatePersonaCore } from './persona.js';
import {
  handleGetPsychoanalyzerConfig,
  handleSetPsychoanalyzerConfig,
} from './psychoanalyzer-config.js';

setAuditEnabled(false);
eventBus.disconnect();

interface EncryptedFixture {
  root: string;
  username: string;
  password: string;
  owner: UnifiedUser;
  standard: UnifiedUser;
  guest: UnifiedUser;
  unauth: UnifiedUser;
  cleanup: () => void;
}

function createEncryptedFixture(prefix: string): EncryptedFixture {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
  const username = `${prefix}-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`;
  const password = 'fixture-password-123';
  const prevUsersDb = systemPaths.usersDb;
  const usersDb = path.join(root, 'users.json');
  systemPaths.usersDb = usersDb;
  fs.writeFileSync(usersDb, JSON.stringify({
    version: 1,
    users: [{
      id: `${username}-owner`,
      username,
      role: 'owner',
      metadata: {
        profileStorage: {
          path: root,
          type: 'encrypted',
          encryption: { type: 'aes256' },
        },
      },
    }],
  }, null, 2));
  registerProfileStorageConfigGetter(getProfileStorageConfig);
  initializeEncryption(root, password);

  const owner: UnifiedUser = {
    userId: `${username}-owner`,
    username,
    role: 'owner',
    isAuthenticated: true,
  };
  const standard: UnifiedUser = {
    userId: `${username}-standard`,
    username,
    role: 'standard',
    isAuthenticated: true,
  };
  const guest: UnifiedUser = {
    userId: 'guest-id',
    username: 'guest',
    role: 'guest',
    isAuthenticated: true,
  };
  const unauth: UnifiedUser = {
    userId: '',
    username: '',
    role: 'guest',
    isAuthenticated: false,
  };

  return {
    root,
    username,
    password,
    owner,
    standard,
    guest,
    unauth,
    cleanup: () => {
      eventBus.disconnect();
      lockProfile(root);
      systemPaths.usersDb = prevUsersDb;
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function req(
  user: UnifiedUser,
  pathStr: string,
  method: UnifiedRequest['method'],
  extra: Partial<UnifiedRequest> = {},
): UnifiedRequest {
  return {
    path: pathStr,
    method,
    user,
    ...extra,
  };
}

test('persona.ts enforces auth/guest, strict body & goal validation, audit emission, and 423 on lock', async t => {
  const fx = createEncryptedFixture('persona-sec');
  const prevLogs = systemPaths.logs;
  t.after(() => {
    setAuditEnabled(false);
    systemPaths.logs = prevLogs;
    fx.cleanup();
  });

  const initial = getDefaultPersonaCore();
  const authenticGoal = {
    goal: 'Existing desire goal',
    status: 'planning',
    sourceDesireId: 'desire-authentic-1',
    approvedAt: '2026-01-01T00:00:00.000Z',
    description: 'Retain authentic metadata',
  };
  initial.goals.shortTerm = [authenticGoal];
  savePersonaCore(initial, new Date('2026-01-01T00:00:00.000Z'), fx.username);

  // Auth and guest checks
  assert.equal((await handleUpdatePersonaCore(req(fx.unauth, '/api/persona-core', 'POST', { body: {} }))).status, 401);
  assert.equal((await handleUpdatePersonaCore(req(fx.guest, '/api/persona-core', 'POST', { body: {} }))).status, 403);

  // Non-plain-object and array bodies
  assert.equal((await handleUpdatePersonaCore(req(fx.owner, '/api/persona-core', 'POST', { body: [] }))).status, 400);
  assert.equal((await handleUpdatePersonaCore(req(fx.owner, '/api/persona-core', 'POST', { body: null }))).status, 400);
  assert.equal((await handleUpdatePersonaCore(req(fx.owner, '/api/persona-core', 'POST', { body: 'raw' }))).status, 400);

  // Malformed goals entries and forged provenance
  const badGoalPayloads = [
    { goals: { shortTerm: 'not-an-array' } },
    { goals: { shortTerm: [null] } },
    { goals: { shortTerm: [123] } },
    { goals: { shortTerm: [[]] } },
    { goals: { shortTerm: [{}] } },
    { goals: { shortTerm: [{ goal: '   ' }] } },
    { goals: { shortTerm: ['   '] } },
    { goals: { shortTerm: [{ goal: 'Forged desire', sourceDesireId: 'desire-evil' }] } },
    { goals: { midTerm: [{ goal: 'Forged approval', approvedAt: '2026-02-02T00:00:00.000Z' }] } },
    { goals: { shortTerm: [{ goal: 'Existing desire goal', sourceDesireId: 'desire-tampered' }] } },
    { goals: { longTerm: [{ goal: 'Extra prop', unexpected: true }] } },
  ];
  for (const body of badGoalPayloads) {
    const res = await handleUpdatePersonaCore(req(fx.owner, '/api/persona-core', 'POST', { body }));
    assert.equal(res.status, 400, `expected 400 for payload ${JSON.stringify(body)}`);
  }

  // Authentic retained goal round-trip + audit emission
  systemPaths.logs = path.join(fx.root, 'logs');
  setAuditEnabled(true);
  const okRes = await handleUpdatePersonaCore(req(fx.owner, '/api/persona-core', 'POST', {
    body: {
      goals: {
        shortTerm: [
          authenticGoal,
          { goal: 'New valid goal', status: 'active', description: 'Focus cleanly' },
        ],
      },
    },
  }));
  assert.equal(okRes.status, 200);
  assert.deepEqual(okRes.data.persona.goals.shortTerm[0], authenticGoal);
  assert.deepEqual(okRes.data.persona.goals.shortTerm[1], {
    goal: 'New valid goal',
    status: 'active',
    description: 'Focus cleanly',
  });

  const auditDir = path.join(fx.root, 'logs', 'audit');
  const auditFiles = fs.readdirSync(auditDir).filter(f => f.endsWith('.ndjson'));
  assert.ok(auditFiles.length > 0, 'persona_core_updated audit log must be written');
  const auditContent = fs.readFileSync(path.join(auditDir, auditFiles[0]), 'utf8');
  assert.match(auditContent, /"event":"persona_core_updated"/);
  setAuditEnabled(false);

  // Locked profile -> 423 on both GET and POST
  lockProfile(fx.root);
  assert.equal((await handleGetPersonaCore(req(fx.owner, '/api/persona-core', 'GET'))).status, 423);
  assert.equal((await handleUpdatePersonaCore(req(fx.owner, '/api/persona-core', 'POST', {
    body: { identity: { humanName: 'Locked' } },
  }))).status, 423);
});

test('persona-core-manage rejects invalid persona shapes and maps locked profiles to 423', async t => {
  const fx = createEncryptedFixture('persona-core-manage-sec');
  t.after(() => fx.cleanup());

  const initial = getDefaultPersonaCore();
  initial.identity.name = 'IntactPersona';
  savePersonaCore(initial, new Date('2026-01-01T00:00:00.000Z'), fx.username);

  const invalidBodies = [
    [],
    null,
    { persona: [] },
    { persona: {} },
    { persona: { identity: [] } },
    { persona: { identity: {} } },
    { persona: { identity: { name: '   ' } } },
    { persona: { identity: { name: 123 } } },
  ];
  for (const body of invalidBodies) {
    const res = await handleUpdatePersonaCoreManage(req(fx.owner, '/api/persona-core-manage', 'POST', { body }));
    assert.equal(res.status, 400, `expected 400 for body ${JSON.stringify(body)}`);
  }

  // core.json remained completely intact
  assert.equal(loadPersonaCore(fx.username).identity.name, 'IntactPersona');

  // Locked profile -> 423 on both GET and POST
  lockProfile(fx.root);
  assert.equal((await handleGetPersonaCoreManage(req(fx.owner, '/api/persona-core-manage', 'GET'))).status, 423);
  assert.equal((await handleUpdatePersonaCoreManage(req(fx.owner, '/api/persona-core-manage', 'POST', {
    body: { persona: { identity: { name: 'ValidName' } } },
  }))).status, 423);
});

test('persona-facet enforces guest blocking, omits raw resolvedPath, aligns unauth fallback, and maps facet/lock errors', async t => {
  const fx = createEncryptedFixture('persona-facet-sec');
  t.after(() => fx.cleanup());

  const core = getDefaultPersonaCore();
  savePersonaCore(core, new Date('2026-01-01T00:00:00.000Z'), fx.username);
  const config = createDefaultPersonaFacetConfig();
  config.facets.disabledMode = {
    name: 'Disabled Mode',
    description: 'Disabled facet',
    personaFile: 'core.json',
    enabled: false,
  };
  savePersonaFacetConfig(fx.username, config, fx.username);

  // Unauthenticated fallback has matching activeFacet and facets
  const unauthGet = await handleGetPersonaFacet(req(fx.unauth, '/api/persona-facet', 'GET'));
  assert.equal(unauthGet.status, 200);
  assert.equal(unauthGet.data.activeFacet, 'inactive');
  assert.ok(unauthGet.data.facets[unauthGet.data.activeFacet]);
  assert.equal('resolvedPath' in unauthGet.data.facets.inactive, false);

  // Authenticated GET omits raw filesystem resolvedPath while keeping relative personaFile
  const authGet = await handleGetPersonaFacet(req(fx.owner, '/api/persona-facet', 'GET'));
  assert.equal(authGet.status, 200);
  assert.equal(authGet.data.facets.default.personaFile, 'core.json');
  assert.equal('resolvedPath' in authGet.data.facets.default, false);
  assert.doesNotMatch(JSON.stringify(authGet.data), new RegExp(fx.root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));

  // POST auth and guest rejection
  assert.equal((await handleSetPersonaFacet(req(fx.unauth, '/api/persona-facet', 'POST', { body: { facet: 'default' } }))).status, 401);
  assert.equal((await handleSetPersonaFacet(req(fx.guest, '/api/persona-facet', 'POST', { body: { facet: 'default' } }))).status, 403);

  // Error mapping: invalid id -> 400, missing -> 404, disabled -> 400
  assert.equal((await handleSetPersonaFacet(req(fx.owner, '/api/persona-facet', 'POST', { body: { facet: '../escape' } }))).status, 400);
  assert.equal((await handleSetPersonaFacet(req(fx.owner, '/api/persona-facet', 'POST', { body: { facet: '__proto__' } }))).status, 400);
  assert.equal((await handleSetPersonaFacet(req(fx.owner, '/api/persona-facet', 'POST', { body: { facet: 'nonexistent' } }))).status, 404);
  assert.equal((await handleSetPersonaFacet(req(fx.owner, '/api/persona-facet', 'POST', { body: { facet: 'disabledMode' } }))).status, 400);

  // Locked profile -> 423 on GET and POST
  lockProfile(fx.root);
  assert.equal((await handleGetPersonaFacet(req(fx.owner, '/api/persona-facet', 'GET'))).status, 423);
  assert.equal((await handleSetPersonaFacet(req(fx.owner, '/api/persona-facet', 'POST', { body: { facet: 'default' } }))).status, 423);
});

test('persona-facets-manage maps __proto__/invalid/symlink configuration errors to 400 and locked profiles to 423', async t => {
  const fx = createEncryptedFixture('persona-facets-manage-sec');
  t.after(() => fx.cleanup());

  savePersonaCore(getDefaultPersonaCore(), new Date('2026-01-01T00:00:00.000Z'), fx.username);
  savePersonaFacetConfig(fx.username, createDefaultPersonaFacetConfig(), fx.username);

  // __proto__ facet id parsed from JSON -> 400
  const protoPayload = JSON.parse(JSON.stringify({
    facets: {
      version: '0.2.0',
      lastUpdated: new Date().toISOString(),
      activeFacet: 'default',
      facets: {
        default: { name: 'Default', personaFile: 'core.json', enabled: true },
      },
    },
  }));
  Object.defineProperty(protoPayload.facets.facets, '__proto__', {
    value: { name: 'Pollute', personaFile: 'core.json', enabled: true },
    enumerable: true,
    configurable: true,
  });
  const protoRes = await handleUpdatePersonaFacetsManage(req(fx.owner, '/api/persona-facets-manage', 'POST', {
    body: protoPayload,
  }));
  assert.equal(protoRes.status, 400);

  // Symlinked personaFile -> 400
  const outsideFile = path.join(os.tmpdir(), `outside-facet-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(outsideFile, '{"identity":{"name":"Outside"}}');
  const symlinkPath = path.join(fx.root, 'persona', 'evil-link.json');
  fs.symlinkSync(outsideFile, symlinkPath);
  t.after(() => { fs.rmSync(outsideFile, { force: true }); });

  const symlinkRes = await handleUpdatePersonaFacetsManage(req(fx.owner, '/api/persona-facets-manage', 'POST', {
    body: {
      facets: {
        version: '0.2.0',
        lastUpdated: new Date().toISOString(),
        activeFacet: 'default',
        facets: {
          default: { name: 'Default', personaFile: 'core.json', enabled: true },
          evil: { name: 'Evil', personaFile: 'evil-link.json', enabled: true },
        },
      },
    },
  }));
  assert.equal(symlinkRes.status, 400);

  // Locked profile -> 423 on GET and POST
  lockProfile(fx.root);
  assert.equal((await handleGetPersonaFacetsManage(req(fx.owner, '/api/persona-facets-manage', 'GET'))).status, 423);
  assert.equal((await handleUpdatePersonaFacetsManage(req(fx.owner, '/api/persona-facets-manage', 'POST', {
    body: { facets: createDefaultPersonaFacetConfig() },
  }))).status, 423);
});

test('mood-settings hides trigger from non-owners, saves user settings before global trigger, and maps error codes cleanly', async t => {
  const fx = createEncryptedFixture('mood-settings-sec');
  t.after(() => fx.cleanup());

  savePersonaCore(getDefaultPersonaCore(), new Date('2026-01-01T00:00:00.000Z'), fx.username);
  savePersonaFacetConfig(fx.username, createDefaultPersonaFacetConfig(), fx.username);

  // Owner sees trigger config; standard & guest get trigger: null
  const ownerGet = await handleGetMoodSettings(req(fx.owner, '/api/mood-settings', 'GET'));
  assert.equal(ownerGet.status, 200);
  assert.ok(ownerGet.data.trigger !== null, 'owner should see Mood trigger config');

  const standardGet = await handleGetMoodSettings(req(fx.standard, '/api/mood-settings', 'GET'));
  assert.equal(standardGet.status, 200);
  assert.equal(standardGet.data.trigger, null, 'non-owner must not receive global trigger config');
  assert.ok(standardGet.data.settings);

  const guestSameProfile: UnifiedUser = { ...fx.owner, role: 'guest' };
  const guestGet = await handleGetMoodSettings(req(guestSameProfile, '/api/mood-settings', 'GET'));
  assert.equal(guestGet.status, 200);
  assert.equal(guestGet.data.trigger, null, 'guest must not receive global trigger config');

  // Record global trigger state before attempting failing updates
  const triggerBefore = getTriggerConfigService().load(false);
  const moodTriggerBefore = { ...triggerBefore.config.agents.mood };

  // Validation error -> 400, global trigger untouched
  const invalidMood = await handleUpdateMoodSettings(req(fx.owner, '/api/mood-settings', 'PUT', {
    body: {
      settings: { minimumConfidence: 2.5 },
      trigger: { eventCountThreshold: (moodTriggerBefore.eventCountThreshold ?? 10) + 1 },
    },
  }));
  assert.equal(invalidMood.status, 400);
  assert.equal(getTriggerConfigService().load(false).revision, triggerBefore.revision);

  // Corrupt mood-state -> 500 (not swallowed as 400), global trigger untouched
  await storageClient.write({
    username: fx.username,
    category: 'state',
    relativePath: 'mood-state.json',
    data: '{corrupt',
    encoding: 'utf8',
  });
  const corruptState = await handleUpdateMoodSettings(req(fx.owner, '/api/mood-settings', 'PUT', {
    body: {
      settings: { minimumConfidence: 0.7 },
      trigger: { eventCountThreshold: (moodTriggerBefore.eventCountThreshold ?? 10) + 1 },
    },
  }));
  assert.equal(corruptState.status, 500);
  assert.equal(getTriggerConfigService().load(false).revision, triggerBefore.revision);
  await storageClient.delete({
    username: fx.username,
    category: 'state',
    relativePath: 'mood-state.json',
  });

  // Broken facets.json -> 409, global trigger untouched
  await storageClient.write({
    username: fx.username,
    category: 'config',
    subcategory: 'persona',
    relativePath: 'facets.json',
    data: '{}',
    encoding: 'utf8',
  });
  const brokenFacets = await handleUpdateMoodSettings(req(fx.owner, '/api/mood-settings', 'PUT', {
    body: {
      settings: { minimumConfidence: 0.7 },
      trigger: { eventCountThreshold: (moodTriggerBefore.eventCountThreshold ?? 10) + 1 },
    },
  }));
  assert.equal(brokenFacets.status, 409);
  assert.equal(getTriggerConfigService().load(false).revision, triggerBefore.revision);

  // Restore valid facets then lock profile -> 423 on GET and PUT, global trigger untouched
  savePersonaFacetConfig(fx.username, createDefaultPersonaFacetConfig(), fx.username);
  lockProfile(fx.root);
  assert.equal((await handleGetMoodSettings(req(fx.owner, '/api/mood-settings', 'GET'))).status, 423);
  const lockedUpdate = await handleUpdateMoodSettings(req(fx.owner, '/api/mood-settings', 'PUT', {
    body: {
      settings: { minimumConfidence: 0.8 },
      trigger: { eventCountThreshold: (moodTriggerBefore.eventCountThreshold ?? 10) + 2 },
    },
  }));
  assert.equal(lockedUpdate.status, 423);
  assert.equal(getTriggerConfigService().load(false).revision, triggerBefore.revision);
});

test('psychoanalyzer-config enforces owner-only GET and maps locked profiles to 423', async t => {
  const fx = createEncryptedFixture('psychoanalyzer-cfg-sec');
  t.after(() => fx.cleanup());

  assert.equal((await handleGetPsychoanalyzerConfig(req(fx.unauth, '/api/psychoanalyzer-config', 'GET'))).status, 401);
  assert.equal((await handleGetPsychoanalyzerConfig(req(fx.guest, '/api/psychoanalyzer-config', 'GET'))).status, 403);
  assert.equal((await handleGetPsychoanalyzerConfig(req(fx.standard, '/api/psychoanalyzer-config', 'GET'))).status, 403);

  const ok = await handleGetPsychoanalyzerConfig(req(fx.owner, '/api/psychoanalyzer-config', 'GET'));
  assert.equal(ok.status, 200);
  assert.ok(ok.data.config);

  lockProfile(fx.root);
  assert.equal((await handleGetPsychoanalyzerConfig(req(fx.owner, '/api/psychoanalyzer-config', 'GET'))).status, 423);
  assert.equal((await handleSetPsychoanalyzerConfig(req(fx.owner, '/api/psychoanalyzer-config', 'POST', {
    body: { updateStrategy: { preserveUserEdits: false } },
  }))).status, 423);
});

test('persona-generator enforces guest/owner auth across all 10 routes, sessionId validation, canonical reset/purge, encrypted apply, and lock/abort safety', async t => {
  const fx = createEncryptedFixture('persona-gen-sec');
  t.after(() => fx.cleanup());

  const initial = getDefaultPersonaCore();
  initial.identity.name = 'OriginalName';
  savePersonaCore(initial, new Date('2026-01-01T00:00:00.000Z'), fx.username);

  // All 10 routes must reject unauthenticated (401) and guest (403)
  const allRoutes: Array<{ name: string; run: (user: UnifiedUser) => Promise<{ status: number }> }> = [
    { name: 'start', run: user => handlePersonaGeneratorStart(req(user, '/api/persona/generator/start', 'POST')) },
    { name: 'load', run: user => handlePersonaGeneratorLoad(req(user, '/api/persona/generator/load', 'GET')) },
    { name: 'answer', run: user => handlePersonaGeneratorAnswer(req(user, '/api/persona/generator/answer', 'POST', { body: {} })) },
    { name: 'update-answer', run: user => handlePersonaGeneratorUpdateAnswer(req(user, '/api/persona/generator/update-answer', 'POST', { body: {} })) },
    { name: 'finalize', run: user => handlePersonaGeneratorFinalize(req(user, '/api/persona/generator/finalize', 'POST', { body: {} })) },
    { name: 'apply', run: user => handlePersonaGeneratorApply(req(user, '/api/persona/generator/apply', 'POST', { body: {} })) },
    { name: 'discard', run: user => handlePersonaGeneratorDiscard(req(user, '/api/persona/generator/discard', 'POST', { body: {} })) },
    { name: 'add-notes', run: user => handlePersonaGeneratorAddNotes(req(user, '/api/persona/generator/add-notes', 'POST', { body: { notes: 'hello' } })) },
    { name: 'reset-persona', run: user => handlePersonaGeneratorResetPersona(req(user, '/api/persona/generator/reset-persona', 'POST')) },
    { name: 'purge-sessions', run: user => handlePersonaGeneratorPurgeSessions(req(user, '/api/persona/generator/purge-sessions', 'POST')) },
  ];

  for (const route of allRoutes) {
    assert.equal((await route.run(fx.unauth)).status, 401, `${route.name} must require auth`);
    assert.equal((await route.run(fx.guest)).status, 403, `${route.name} must reject guest`);
  }

  // Owner-only checks on destructive routes
  assert.equal((await handlePersonaGeneratorResetPersona(req(fx.standard, '/api/persona/generator/reset-persona', 'POST'))).status, 403);
  assert.equal((await handlePersonaGeneratorPurgeSessions(req(fx.standard, '/api/persona/generator/purge-sessions', 'POST'))).status, 403);

  // Invalid / traversal sessionId -> 400 (never 500)
  for (const badId of ['../evil', 'session/escape', 'not-a-session', 'session-bad\0id']) {
    assert.equal((await handlePersonaGeneratorLoad(req(fx.owner, '/api/persona/generator/load', 'GET', { query: { sessionId: badId } }))).status, 400);
    assert.equal((await handlePersonaGeneratorAnswer(req(fx.owner, '/api/persona/generator/answer', 'POST', { body: { sessionId: badId, questionId: 'q1', answer: 'hello world' } }))).status, 400);
    assert.equal((await handlePersonaGeneratorUpdateAnswer(req(fx.owner, '/api/persona/generator/update-answer', 'POST', { body: { sessionId: badId, questionId: 'q1', content: 'hello world' } }))).status, 400);
    assert.equal((await handlePersonaGeneratorFinalize(req(fx.owner, '/api/persona/generator/finalize', 'POST', { body: { sessionId: badId } }))).status, 400);
    assert.equal((await handlePersonaGeneratorApply(req(fx.owner, '/api/persona/generator/apply', 'POST', { body: { sessionId: badId, strategy: 'merge' } }))).status, 400);
    assert.equal((await handlePersonaGeneratorDiscard(req(fx.owner, '/api/persona/generator/discard', 'POST', { body: { sessionId: badId } }))).status, 400);
  }

  await withUserContext(fx.owner, async () => {
    // Finalize pre-LLM validation (invalid strategy, non-boolean copyToTraining, empty answers, wrong status)
    const emptySession = await startSession(fx.owner.userId, fx.username);
    assert.equal((await handlePersonaGeneratorFinalize(req(fx.owner, '/api/persona/generator/finalize', 'POST', {
      body: { sessionId: emptySession.sessionId, strategy: 'bogus' },
    }))).status, 400);
    assert.equal((await handlePersonaGeneratorFinalize(req(fx.owner, '/api/persona/generator/finalize', 'POST', {
      body: { sessionId: emptySession.sessionId, copyToTraining: 'yes' },
    }))).status, 400);
    assert.equal((await handlePersonaGeneratorFinalize(req(fx.owner, '/api/persona/generator/finalize', 'POST', {
      body: { sessionId: emptySession.sessionId },
    }))).status, 400, 'zero-answer session must fail before LLM extraction');

    // Aborted signal cancels cleanly without LLM call
    await addQuestion(fx.username, emptySession.sessionId, {
      id: 'q-1',
      prompt: 'What matters most to you?',
      category: 'values',
    });
    await recordAnswer(fx.username, emptySession.sessionId, 'q-1', 'Clarity, honesty, and building useful systems.', {
      minLength: 10,
      maxLength: 5000,
    });
    const aborted = new AbortController();
    aborted.abort();
    const abortedFinalize = await handlePersonaGeneratorFinalize(req(fx.owner, '/api/persona/generator/finalize', 'POST', {
      body: { sessionId: emptySession.sessionId, strategy: 'merge', copyToTraining: false },
      signal: aborted.signal,
    }));
    assert.equal(abortedFinalize.status, 499);

    const abortedNotes = await handlePersonaGeneratorAddNotes(req(fx.owner, '/api/persona/generator/add-notes', 'POST', {
      body: { notes: 'Self-reflection note' },
      signal: aborted.signal,
    }));
    assert.equal(abortedNotes.status, 499);

    // Finalized session + encrypted summary -> apply succeeds once, duplicate apply returns 409, no absolute host paths leaked
    const finalizedSession = await loadSession(fx.username, emptySession.sessionId);
    assert.ok(finalizedSession);
    finalizedSession.status = 'finalized';
    finalizedSession.finalizedAt = new Date().toISOString();
    await saveSession(fx.username, finalizedSession);

    await writeSessionSummary(fx.username, finalizedSession.sessionId, {
      sessionId: finalizedSession.sessionId,
      userId: fx.owner.userId,
      username: fx.username,
      finalizedAt: finalizedSession.finalizedAt,
      extracted: {
        interests: ['Systems Engineering'],
        confidence: { overall: 0.9 },
      },
      diff: { changes: [], summary: { additions: 1, updates: 0, removals: 0, noChanges: 0 } },
      diffText: 'Preview diff',
      strategy: 'merge',
    });

    // Finalize on already-finalized session -> 409
    assert.equal((await handlePersonaGeneratorFinalize(req(fx.owner, '/api/persona/generator/finalize', 'POST', {
      body: { sessionId: finalizedSession.sessionId },
    }))).status, 409);

    // Concurrent /apply requests -> exactly one 200 and one 409
    const [applyA, applyB] = await Promise.all([
      handlePersonaGeneratorApply(req(fx.owner, '/api/persona/generator/apply', 'POST', {
        body: { sessionId: finalizedSession.sessionId, strategy: 'merge' },
      })),
      handlePersonaGeneratorApply(req(fx.owner, '/api/persona/generator/apply', 'POST', {
        body: { sessionId: finalizedSession.sessionId, strategy: 'merge' },
      })),
    ]);
    const statuses = [applyA.status, applyB.status].sort((a, b) => a - b);
    assert.deepEqual(statuses, [200, 409]);
    const winner = applyA.status === 200 ? applyA : applyB;
    assert.equal(winner.data.personaPath, 'persona/core.json');
    assert.match(winner.data.backupPath, /^persona\/archives\/core-.*\.json$/);
    assert.doesNotMatch(JSON.stringify(winner.data), new RegExp(fx.root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.ok(loadPersonaCore(fx.username).personality.interests?.includes('Systems Engineering'));

    // Canonical reset-persona: archives encrypted core under persona/archives/, resets to getDefaultPersonaCore(), never writes plaintext core.json or persona/backups/
    const resetRes = await handlePersonaGeneratorResetPersona(req(fx.owner, '/api/persona/generator/reset-persona', 'POST'));
    assert.equal(resetRes.status, 200);
    assert.match(resetRes.data.backupPath, /^persona\/archives\/core-.*\.json$/);
    assert.doesNotMatch(resetRes.data.backupPath, new RegExp(fx.root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.equal(fs.existsSync(path.join(fx.root, 'persona', 'core.json')), false, 'reset must not create plaintext core.json');
    assert.equal(fs.existsSync(path.join(fx.root, 'persona', 'backups')), false, 'reset must not create legacy persona/backups/');
    assert.equal(loadPersonaCore(fx.username).identity.name, getDefaultPersonaCore().identity.name);

    // Canonical purge-sessions: deletes .json.enc, index.json.enc, <sessionId>/ artifacts and returns true session count
    const extraSession = await startSession(fx.owner.userId, fx.username);
    assert.ok(extraSession.sessionId);
    const purgeRes = await handlePersonaGeneratorPurgeSessions(req(fx.owner, '/api/persona/generator/purge-sessions', 'POST'));
    assert.equal(purgeRes.status, 200);
    assert.equal(purgeRes.data.deletedCount, 2, 'deletedCount must count sessions only (not index.json)');
    assert.equal(fs.existsSync(path.join(fx.root, 'persona', 'therapy', 'index.json.enc')), false);
    assert.equal(fs.existsSync(path.join(fx.root, 'persona', 'therapy', finalizedSession.sessionId)), false);

    // Memory reset lock blocks add-notes before LLM with 409
    const memLock = acquireLock(profileMemoryResetLockName(fx.username), { exitOnSignal: false });
    try {
      const blockedNotes = await handlePersonaGeneratorAddNotes(req(fx.owner, '/api/persona/generator/add-notes', 'POST', {
        body: { notes: 'Blocked during reset' },
      }));
      assert.equal(blockedNotes.status, 409);
    } finally {
      memLock.release();
    }
  });

  // Locked encrypted profile fails closed with 423 on reset-persona, purge-sessions, load
  lockProfile(fx.root);
  assert.equal((await handlePersonaGeneratorResetPersona(req(fx.owner, '/api/persona/generator/reset-persona', 'POST'))).status, 423);
  assert.equal((await handlePersonaGeneratorPurgeSessions(req(fx.owner, '/api/persona/generator/purge-sessions', 'POST'))).status, 423);
  assert.equal((await handlePersonaGeneratorLoad(req(fx.owner, '/api/persona/generator/load', 'GET'))).status, 423);
  unlockProfile(fx.root, fx.password);
});

test('persona-generator post-LLM locking preserves concurrent edits, rejects discarded/duplicate races, passes AbortSignal, and exports encrypted training JSONL honestly', async t => {
  const fx = createEncryptedFixture('persona-gen-race');
  t.after(() => fx.cleanup());

  savePersonaCore(getDefaultPersonaCore(), new Date('2026-01-01T00:00:00.000Z'), fx.username);

  const script = `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import { mock } from 'node:test';

    let seenQuestionSignal = null;
    let seenExtractSessionSignal = null;
    let seenExtractTranscriptSignal = null;
    let onGenerateStart = null;
    let releaseGenerate = null;
    let onExtractStart = null;
    let releaseExtract = null;

    const realQg = await import(${JSON.stringify(path.resolve(process.cwd(), 'packages/core/src/persona/question-generator.ts'))});
    mock.module(${JSON.stringify(path.resolve(process.cwd(), 'packages/core/src/persona/question-generator.ts'))}, {
      namedExports: {
        ...realQg,
        generateNextQuestion: async (_session, signal) => {
          seenQuestionSignal = signal ?? null;
          if (onGenerateStart) onGenerateStart();
          if (releaseGenerate) await releaseGenerate;
          return {
            question: { id: 'q-next-' + Math.random().toString(16).slice(2, 6), prompt: 'Next question?', category: 'goals' },
            reasoning: 'Follow-up',
          };
        },
      },
    });

    const realExtractor = await import(${JSON.stringify(path.resolve(process.cwd(), 'packages/core/src/persona/extractor.ts'))});
    mock.module(${JSON.stringify(path.resolve(process.cwd(), 'packages/core/src/persona/extractor.ts'))}, {
      namedExports: {
        ...realExtractor,
        extractPersonaFromSession: async (_session, signal) => {
          seenExtractSessionSignal = signal ?? null;
          if (onExtractStart) onExtractStart();
          if (releaseExtract) await releaseExtract;
          return {
            interests: ['Distributed Systems'],
            confidence: { overall: 0.88 },
          };
        },
        extractPersonaFromTranscript: async (_messages, signal) => {
          seenExtractTranscriptSignal = signal ?? null;
          return {
            interests: ['Quick Note Topic'],
            confidence: { overall: 0.85 },
          };
        },
      },
    });

    const { setAuditEnabled } = await import(${JSON.stringify(path.resolve(process.cwd(), 'packages/core/src/system/audit.ts'))});
    const { withUserContext } = await import(${JSON.stringify(path.resolve(process.cwd(), 'packages/core/src/storage/context.ts'))});
    const { unlockProfile } = await import(${JSON.stringify(path.resolve(process.cwd(), 'packages/core/src/security/encryption.ts'))});
    const { acquireLock, profileMemoryResetLockName } = await import(${JSON.stringify(path.resolve(process.cwd(), 'packages/core/src/system/locks.ts'))});
    const { registerProfileStorageConfigGetter, systemPaths } = await import(${JSON.stringify(path.resolve(process.cwd(), 'packages/core/src/storage/path-builder.ts'))});
    const { addQuestion, loadSession, recordAnswer, startSession } = await import(${JSON.stringify(path.resolve(process.cwd(), 'packages/core/src/persona/session-manager.ts'))});
    const { storageClient } = await import(${JSON.stringify(path.resolve(process.cwd(), 'packages/core/src/storage/storage-client.ts'))});
    const { getProfileStorageConfig } = await import(${JSON.stringify(path.resolve(process.cwd(), 'packages/core/src/auth/users.ts'))});
    const handlers = await import(${JSON.stringify(path.resolve(process.cwd(), 'packages/core/src/api/handlers/persona-generator.ts'))});

    setAuditEnabled(false);
    const root = ${JSON.stringify(fx.root)};
    const username = ${JSON.stringify(fx.username)};
    const password = ${JSON.stringify(fx.password)};
    systemPaths.usersDb = path.join(root, 'users.json');
    registerProfileStorageConfigGetter(getProfileStorageConfig);
    assert.equal(unlockProfile(root, password), true);

    const owner = { userId: ${JSON.stringify(fx.owner.userId)}, username, role: 'owner', isAuthenticated: true };

    await withUserContext(owner, async () => {
      // 1. Concurrent /update-answer during /answer LLM call is preserved after lock re-read, and req.signal is forwarded
      const s1 = await startSession(owner.userId, username);
      await addQuestion(username, s1.sessionId, { id: 'q-1', prompt: 'Describe your values?', category: 'values' });
      const answerController = new AbortController();
      let resolveGenerate;
      let startedResolve;
      const started = new Promise(r => { startedResolve = r; });
      onGenerateStart = () => startedResolve();
      releaseGenerate = new Promise(r => { resolveGenerate = r; });

      const answerPromise = handlers.handlePersonaGeneratorAnswer({
        path: '/api/persona/generator/answer',
        method: 'POST',
        user: owner,
        signal: answerController.signal,
        body: { sessionId: s1.sessionId, questionId: 'q-1', answer: 'Initial detailed answer about my core values.' },
      });
      await started;
      const editRes = await handlers.handlePersonaGeneratorUpdateAnswer({
        path: '/api/persona/generator/update-answer',
        method: 'POST',
        user: owner,
        body: { sessionId: s1.sessionId, questionId: 'q-1', content: 'Edited detailed answer saved while LLM ran.' },
      });
      assert.equal(editRes.status, 200);
      resolveGenerate();
      const answerRes = await answerPromise;
      assert.equal(answerRes.status, 200);
      assert.equal(seenQuestionSignal, answerController.signal, 'req.signal must reach generateNextQuestion');
      const s1After = await loadSession(username, s1.sessionId);
      assert.equal(s1After.answers[0].content, 'Edited detailed answer saved while LLM ran.', 'concurrent /update-answer edit must not be clobbered');

      // 2. Concurrent /discard during /answer LLM call prevents resurrecting aborted session (-> 409)
      const s2 = await startSession(owner.userId, username);
      await addQuestion(username, s2.sessionId, { id: 'q-1', prompt: 'Describe your goals?', category: 'goals' });
      let resolveGenerate2;
      let startedResolve2;
      const started2 = new Promise(r => { startedResolve2 = r; });
      onGenerateStart = () => startedResolve2();
      releaseGenerate = new Promise(r => { resolveGenerate2 = r; });

      const answer2Promise = handlers.handlePersonaGeneratorAnswer({
        path: '/api/persona/generator/answer',
        method: 'POST',
        user: owner,
        body: { sessionId: s2.sessionId, questionId: 'q-1', answer: 'My goal is to finish this project cleanly.' },
      });
      await started2;
      const discardRes = await handlers.handlePersonaGeneratorDiscard({
        path: '/api/persona/generator/discard',
        method: 'POST',
        user: owner,
        body: { sessionId: s2.sessionId },
      });
      assert.equal(discardRes.status, 200);
      resolveGenerate2();
      const answer2Res = await answer2Promise;
      assert.equal(answer2Res.status, 409);
      assert.equal((await loadSession(username, s2.sessionId)).status, 'aborted');

      // 3. Concurrent /finalize calls: one succeeds with encrypted training JSONL + answer.capturedAt, duplicate gets 409
      const s3 = await startSession(owner.userId, username);
      await addQuestion(username, s3.sessionId, { id: 'q-1', prompt: 'What drives you?', category: 'values' });
      const recorded = await recordAnswer(username, s3.sessionId, 'q-1', 'Curiosity, rigor, and honest engineering.', { minLength: 10, maxLength: 5000 });
      const finController = new AbortController();
      let resolveExtract;
      let extractStartedCount = 0;
      let bothEnteredResolve;
      const bothEntered = new Promise(r => { bothEnteredResolve = r; });
      onExtractStart = () => {
        extractStartedCount++;
        if (extractStartedCount === 2) bothEnteredResolve();
      };
      releaseExtract = new Promise(r => { resolveExtract = r; });

      const finA = handlers.handlePersonaGeneratorFinalize({
        path: '/api/persona/generator/finalize',
        method: 'POST',
        user: owner,
        signal: finController.signal,
        body: { sessionId: s3.sessionId, strategy: 'merge', copyToTraining: true },
      });
      const finB = handlers.handlePersonaGeneratorFinalize({
        path: '/api/persona/generator/finalize',
        method: 'POST',
        user: owner,
        signal: finController.signal,
        body: { sessionId: s3.sessionId, strategy: 'merge', copyToTraining: true },
      });
      await bothEntered;
      resolveExtract();
      const [resA, resB] = await Promise.all([finA, finB]);
      assert.deepEqual([resA.status, resB.status].sort((a, b) => a - b), [200, 409]);
      assert.equal(seenExtractSessionSignal, finController.signal, 'req.signal must reach extractPersonaFromSession');

      const okFin = resA.status === 200 ? resA : resB;
      assert.equal(okFin.data.trainingExported, true);
      assert.ok(okFin.data.summaryPath.startsWith('persona/therapy/session-') && okFin.data.summaryPath.endsWith('/summary.json'));
      assert.ok(okFin.data.trainingPath.startsWith('memory/training/persona-interviews/session-') && okFin.data.trainingPath.endsWith('.jsonl'));
      assert.equal(JSON.stringify(okFin.data).includes(root), false);

      const relTrainingFile = okFin.data.trainingPath.slice('memory/training/persona-interviews/'.length);
      assert.equal(fs.existsSync(path.join(root, 'memory/training/persona-interviews', relTrainingFile)), false, 'training JSONL must be encrypted');
      const readTraining = await storageClient.read({
        username,
        category: 'memory',
        subcategory: 'training/persona-interviews',
        relativePath: relTrainingFile,
        encoding: 'utf8',
      });
      assert.equal(readTraining.success, true);
      const parsedLine = JSON.parse(String(readTraining.data));
      assert.equal(parsedLine.timestamp, recorded.capturedAt, 'training JSONL must record answer.capturedAt');

      // 4. Training export failure during memory reset lock surfaces trainingExported: false + trainingExportError (no fabricated success)
      onExtractStart = null;
      releaseExtract = null;
      const s4 = await startSession(owner.userId, username);
      await addQuestion(username, s4.sessionId, { id: 'q-1', prompt: 'What are you learning?', category: 'current_focus' });
      await recordAnswer(username, s4.sessionId, 'q-1', 'Security hardening and durable state machines.', { minLength: 10, maxLength: 5000 });
      const memLock = acquireLock(profileMemoryResetLockName(username), { exitOnSignal: false });
      try {
        const failedExportFin = await handlers.handlePersonaGeneratorFinalize({
          path: '/api/persona/generator/finalize',
          method: 'POST',
          user: owner,
          body: { sessionId: s4.sessionId, strategy: 'merge', copyToTraining: true },
        });
        assert.equal(failedExportFin.status, 200);
        assert.equal(failedExportFin.data.trainingExported, false);
        assert.equal(failedExportFin.data.trainingPath, null);
        assert.match(failedExportFin.data.trainingExportError, /resetting its memory/i);
      } finally {
        memLock.release();
      }

      // 5. /add-notes forwards req.signal to extractPersonaFromTranscript and returns relative backupPath
      const notesController = new AbortController();
      const notesRes = await handlers.handlePersonaGeneratorAddNotes({
        path: '/api/persona/generator/add-notes',
        method: 'POST',
        user: owner,
        signal: notesController.signal,
        body: { notes: 'I appreciate concise, direct engineering conversations.' },
      });
      assert.equal(notesRes.status, 200);
      assert.equal(seenExtractTranscriptSignal, notesController.signal, 'req.signal must reach extractPersonaFromTranscript');
      assert.ok(notesRes.data.backupPath.startsWith('persona/archives/core-') && notesRes.data.backupPath.endsWith('.json'));
      assert.equal(notesRes.data.backupPath.includes(root), false);
    });
  `;

  const res = spawnSync(
    process.execPath,
    ['--experimental-test-module-mocks', '--import', 'tsx', '--input-type=module', '-e', script],
    { encoding: 'utf8', timeout: 25_000 },
  );
  assert.equal(res.status, 0, `subprocess failed:\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`);
});

test('CLI persona command reads encrypted core via loadPersonaCore, blocks guest mutations, validates --max-age and apply strategy', async t => {
  const fx = createEncryptedFixture('cli-persona-sec');
  t.after(() => fx.cleanup());

  const core = getDefaultPersonaCore();
  core.identity.name = 'EncryptedCliPersona';
  core.identity.role = 'Encrypted Role';
  savePersonaCore(core, new Date('2026-01-01T00:00:00.000Z'), fx.username);
  assert.equal(fs.existsSync(path.join(fx.root, 'persona', 'core.json')), false);

  const cliEntry = path.resolve(process.cwd(), 'packages/cli/src/commands/persona.ts');
  const coreEntry = path.resolve(process.cwd(), 'packages/core/src/index.ts');
  const encryptionEntry = path.resolve(process.cwd(), 'packages/core/src/security/encryption.ts');

  const runCli = (
    user: { userId: string; username: string; role: string },
    args: string[],
    unlock = true,
  ) => {
    const script = `
      import {
        withUserContext,
        systemPaths,
        registerProfileStorageConfigGetter,
        getProfileStorageConfig,
        setAuditEnabled,
      } from ${JSON.stringify(coreEntry)};
      import { unlockProfile } from ${JSON.stringify(encryptionEntry)};
      import { personaCommand } from ${JSON.stringify(cliEntry)};
      setAuditEnabled(false);
      systemPaths.usersDb = ${JSON.stringify(path.join(fx.root, 'users.json'))};
      registerProfileStorageConfigGetter(getProfileStorageConfig);
      if (${JSON.stringify(unlock)}) {
        const unlocked = unlockProfile(${JSON.stringify(fx.root)}, ${JSON.stringify(fx.password)});
        if (!unlocked) throw new Error('Failed to unlock fixture profile');
      }
      await withUserContext(${JSON.stringify(user)}, async () => {
        await personaCommand(${JSON.stringify(args)});
      });
    `;
    return spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      encoding: 'utf8',
      timeout: 20_000,
    });
  };

  // C3: status reads encrypted core.json.enc cleanly (no plaintext core.json!)
  const statusOut = runCli(
    { userId: fx.owner.userId, username: fx.username, role: 'owner' },
    ['status'],
    true,
  );
  assert.equal(statusOut.status, 0, statusOut.stderr);
  assert.match(statusOut.stdout, /Base Persona: EncryptedCliPersona/);
  assert.match(statusOut.stdout, /Role: Encrypted Role/);

  // C3: status fails cleanly on locked encrypted profile
  const lockedStatusOut = runCli(
    { userId: fx.owner.userId, username: fx.username, role: 'owner' },
    ['status'],
    false,
  );
  assert.equal(lockedStatusOut.status, 1);
  assert.match(lockedStatusOut.stderr, /Profile is locked/i);

  // H5: guest rejected on mutating commands (generate, apply, discard, cleanup)
  const guestCtx = { userId: 'guest-id', username: 'guest', role: 'guest' };
  for (const args of [
    ['generate'],
    ['apply', 'session-123', 'merge'],
    ['discard', 'session-123'],
    ['cleanup', '--dry-run'],
  ]) {
    const res = runCli(guestCtx, args, false);
    assert.equal(res.status, 1, `guest must exit 1 for ${args.join(' ')}`);
    assert.match(res.stderr, /Guest accounts cannot modify persona/i);
  }

  // M10: --max-age strict validation
  const ownerCtx = { userId: fx.owner.userId, username: fx.username, role: 'owner' };
  for (const badArgs of [
    ['cleanup', '--max-age'],
    ['cleanup', '--max-age', '0'],
    ['cleanup', '--max-age', '-5'],
    ['cleanup', '--max-age', 'abc'],
    ['cleanup', '--max-age', '3.5'],
    ['cleanup', '--max-age=0'],
  ]) {
    const res = runCli(ownerCtx, badArgs, true);
    assert.equal(res.status, 1, `expected exit 1 for ${badArgs.join(' ')}`);
    assert.match(res.stderr, /--max-age must be a positive integer/i);
  }

  // L4: apply validates strategy BEFORE session/LLM execution
  const badStrategy = runCli(ownerCtx, ['apply', 'session-123', 'overwrite'], true);
  assert.equal(badStrategy.status, 1);
  assert.match(badStrategy.stderr, /Invalid strategy/i);
});
