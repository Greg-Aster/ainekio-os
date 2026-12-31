import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-fg-body-isolation-'));
process.env.METAHUMAN_ROOT = isolatedRoot;

const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();

const { createUser, getProfileStorageConfig, updateProfileStorage } = await import('../auth/users.js');
const { registerProfileStorageConfigGetter } = await import('../storage/path-builder.js');
registerProfileStorageConfigGetter(getProfileStorageConfig);

const {
  buildSubconsciousCompanionContext,
  observeEnvironmentInForegroundMind,
  recordInnerThoughtInForegroundMind,
  resetForegroundMindCache,
} = await import('./foreground-mind.js');

after(() => {
  resetForegroundMindCache();
  eventBus.disconnect();
  fs.rmSync(isolatedRoot, { recursive: true, force: true });
});

function createFixtureUser(username: string) {
  const user = createUser(username, 'fixture-password-123', 'owner');
  const profileDir = path.join(isolatedRoot, 'profiles', username);
  fs.mkdirSync(profileDir, { recursive: true });
  updateProfileStorage(user.id, { path: profileDir, type: 'internal' });
  return user;
}

test('ForegroundMind scopes activeInnerThread to embodied body and clears/filters it on physical -> simulated transition', () => {
  const user = createFixtureUser('body-iso-owner');
  resetForegroundMindCache(user.username);
  const tPhysical = Date.parse('2026-12-19T12:00:00.000Z');

  // 1. Physical robot `ainekio-hw` observes physical room and records an embodied inner thread.
  const physicalObs: any = {
    id: 'obs-hw-1',
    sessionId: 'ainekio-shared-session',
    environmentId: 'attic-studio',
    timestamp: new Date(tPhysical).toISOString(),
    state: {
      body: { authenticated: true, robotId: 'ainekio-hw', simulated: false },
      perception: {
        objects: [{ trackId: 'trk-greg', label: 'person', personName: 'Greg', score: 0.95 }],
      },
    },
  };
  const physResult = observeEnvironmentInForegroundMind(user.username, physicalObs, {
    sessionId: 'ainekio-shared-session',
    nowMs: tPhysical,
    persistToDisk: true,
  });
  assert.equal(physResult.state.environmentContext?.robotId, 'ainekio-hw');
  assert.equal(physResult.state.environmentContext?.isSimulated, false);

  recordInnerThoughtInForegroundMind(user.username, {
    kind: 'reflection',
    summary: 'Greg just waved at me from the physical workbench next to the soldering iron.',
    timestamp: new Date(tPhysical + 2_000).toISOString(),
  });

  // Same physical scope still sees the physical inner thread.
  const physicalCtx = buildSubconsciousCompanionContext(user.username, {
    sessionId: 'ainekio-shared-session',
    robotId: 'ainekio-hw',
    environmentId: 'attic-studio',
    isSimulated: false,
  });
  assert.match(physicalCtx.activeInnerThread, /physical workbench/i);

  // Even BEFORE transition is recorded, querying buildSubconsciousCompanionContext under
  // a different simulated body scope must NOT leak the physical activeInnerThread.
  const crossScopeBeforeTransition = buildSubconsciousCompanionContext(user.username, {
    sessionId: 'ainekio-shared-session',
    robotId: 'ainekio-sim',
    environmentId: 'sim-arena-1',
    isSimulated: true,
  });
  assert.equal(
    crossScopeBeforeTransition.activeInnerThread,
    '',
    'Physical activeInnerThread must be filtered out when companion context is built for a simulated body',
  );

  // 2. Transition ForegroundMind to simulated body `ainekio-sim`.
  const tSim = tPhysical + 30_000;
  const simObs: any = {
    id: 'obs-sim-1',
    sessionId: 'ainekio-shared-session',
    environmentId: 'sim-arena-1',
    timestamp: new Date(tSim).toISOString(),
    state: {
      body: { authenticated: true, robotId: 'ainekio-sim', simulated: true },
      perception: { objects: [] },
    },
  };
  const simTransition = observeEnvironmentInForegroundMind(user.username, simObs, {
    sessionId: 'ainekio-shared-session',
    nowMs: tSim,
  });
  assert.equal(simTransition.transitioned, true);
  assert.equal(
    simTransition.state.activeInnerThread,
    '',
    'Cross-body activeInnerThread must clear when transitioning from physical robot to simulator',
  );

  const simCtx = buildSubconsciousCompanionContext(user.username, {
    sessionId: 'ainekio-shared-session',
    robotId: 'ainekio-sim',
    environmentId: 'sim-arena-1',
    isSimulated: true,
  });
  assert.equal(simCtx.activeInnerThread, '');

  // 3. Reloading from disk preserves scope filtering for newly recorded simulated inner thread.
  recordInnerThoughtInForegroundMind(user.username, {
    kind: 'thought',
    summary: 'Testing balance in the simulated courtyard.',
    timestamp: new Date(tSim + 5_000).toISOString(),
  });
  resetForegroundMindCache(user.username);

  const reloadedSimCtx = buildSubconsciousCompanionContext(user.username, {
    sessionId: 'ainekio-shared-session',
    robotId: 'ainekio-sim',
    isSimulated: true,
  });
  assert.match(reloadedSimCtx.activeInnerThread, /simulated courtyard/i);

  const reloadedHwCtx = buildSubconsciousCompanionContext(user.username, {
    sessionId: 'ainekio-shared-session',
    robotId: 'ainekio-hw',
    isSimulated: false,
  });
  assert.equal(
    reloadedHwCtx.activeInnerThread,
    '',
    'Persisted simulated activeInnerThread scope must survive disk reload and filter out on physical body',
  );
});
