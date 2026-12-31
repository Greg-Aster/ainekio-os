import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { UnifiedRequest } from '../api/types.js';

// Exercise the current HTTP/storage owners against an isolated users database.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-onboarding-'));
process.env.METAHUMAN_ROOT = root;
const { setAuditEnabled } = await import('../system/audit.js');
const { createUser, getUser, updateUserMetadata } = await import('./users.js');
const { DEFAULT_ONBOARDING_STATE, getOnboardingState, incrementDataCounter, resetOnboarding } = await import('./onboarding.js');
const {
  handleUploadInboxFile,
  handleGetOnboardingState,
  handleUpdateOnboardingState,
  handleCompleteOnboarding,
  handleSkipOnboarding,
} = await import('../api/handlers/onboarding.js');
const { handleExtractOnboardingPersona } = await import('../api/handlers/onboarding-persona.js');
const { acquireLock, profileMemoryResetLockName } = await import('../system/locks.js');
setAuditEnabled(false);
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('partial survey/task updates preserve other persisted counters, historical identity and step flags', async () => {
  const user = createUser('onboarding-fixture', 'fixture-password', 'standard');
  const initial = structuredClone(DEFAULT_ONBOARDING_STATE);
  initial.stepsCompleted.identity = true;
  initial.dataCollected = { identityQuestions: 3, personalityQuestions: 0, filesIngested: 5, tasksCreated: 0, memoriesCreated: 4 };
  updateUserMetadata(user.id, { onboardingState: initial });
  const request = (updates: unknown): UnifiedRequest => ({ method: 'POST', path: '/api/onboarding/state',
    user: { userId: user.id, username: user.username, role: 'standard', isAuthenticated: true }, body: { updates } }) as UnifiedRequest;
  for (const updates of [{ dataCollected: { personalityQuestions: 7 } }, { dataCollected: { tasksCreated: 2 } },
    { currentStep: 5, stepsCompleted: { goals: true } }]) {
    assert.equal((await handleUpdateOnboardingState(request(updates))).status, 200);
  }
  const stored = getUser(user.id)!.metadata!.onboardingState!;
  assert.deepEqual(stored.dataCollected, { identityQuestions: 3, personalityQuestions: 7, filesIngested: 5, tasksCreated: 2, memoriesCreated: 4 });
  assert.equal(stored.stepsCompleted.identity, true);
  assert.equal(stored.stepsCompleted.goals, true);
  assert.equal(stored.stepsCompleted.welcome, false);
  assert.equal(stored.currentStep, 5);
  const restored = await handleGetOnboardingState(request({}));
  assert.deepEqual(restored.data.state, stored, 'a fresh user read restores the committed metadata');
  for (let repeat = 0; repeat < 2; repeat++) {
    assert.equal((await handleCompleteOnboarding(request({}))).status, 200);
    assert.equal(getOnboardingState(user.id)!.completed, true);
    assert.deepEqual(getOnboardingState(user.id)!.dataCollected, stored.dataCollected);
  }
});

test('explicit skip persists its reason without discarding collected information', async () => {
  const user = createUser('onboarding-skip', 'fixture-password', 'standard');
  const initial = structuredClone(DEFAULT_ONBOARDING_STATE);
  initial.dataCollected.filesIngested = 2;
  updateUserMetadata(user.id, { onboardingState: initial });
  const result = await handleSkipOnboarding({ method: 'POST', path: '/api/onboarding/skip', body: { reason: 'user_declined' },
    user: { userId: user.id, username: user.username, role: 'standard', isAuthenticated: true } } as UnifiedRequest);
  assert.equal(result.status, 200);
  assert.equal(getOnboardingState(user.id)!.skipped, true);
  assert.equal(getOnboardingState(user.id)!.skipReason, 'user_declined');
  assert.deepEqual(getOnboardingState(user.id)!.dataCollected, initial.dataCollected);
});

test('all 6 onboarding endpoints enforce authentication (401) and block guests (403)', async () => {
  const unauthUser = { userId: '', username: '', role: 'guest' as const, isAuthenticated: false };
  const guestUser = { userId: 'guest-id', username: 'guest', role: 'guest' as const, isAuthenticated: true };
  const endpoints = [
    { fn: handleUploadInboxFile, body: { file: { name: 'note.txt', buffer: Buffer.from('hi') } } },
    { fn: handleGetOnboardingState, body: undefined },
    { fn: handleUpdateOnboardingState, body: { updates: { currentStep: 2 } } },
    { fn: handleSkipOnboarding, body: { reason: 'skip' } },
    { fn: handleCompleteOnboarding, body: {} },
    { fn: handleExtractOnboardingPersona, body: { messages: [{ role: 'user', content: 'hello' }] } },
  ];

  for (const { fn, body } of endpoints) {
    assert.equal((await fn({ method: 'POST', path: '/api/onboarding', user: unauthUser, body } as UnifiedRequest)).status, 401);
    assert.equal((await fn({ method: 'POST', path: '/api/onboarding', user: guestUser, body } as UnifiedRequest)).status, 403);
  }
});

test('onboarding state validation rejects arrays, unknown keys, out-of-range steps, and wrong field types', async () => {
  const user = createUser('onboarding-validation', 'fixture-password', 'standard');
  const req = (updates: unknown) => ({
    method: 'POST',
    path: '/api/onboarding/state',
    user: { userId: user.id, username: user.username, role: 'standard', isAuthenticated: true },
    body: { updates },
  }) as UnifiedRequest;

  for (const invalid of [
    [],
    { unknownField: true },
    { currentStep: 0 },
    { currentStep: 6 },
    { currentStep: 2.5 },
    { stepsCompleted: [] },
    { stepsCompleted: { welcome: 'yes' } },
    { stepsCompleted: { bogus: true } },
    { dataCollected: [] },
    { dataCollected: { tasksCreated: -1 } },
    { dataCollected: { tasksCreated: '2' } },
    { dataCollected: { bogus: 1 } },
  ]) {
    const resp = await handleUpdateOnboardingState(req(invalid));
    assert.equal(resp.status, 400, `Expected 400 for ${JSON.stringify(invalid)}`);
  }
});

test('onboarding core deep-clones defaults, clears skipReason/completedAt on reset, defaults missing counters, and surfaces DB errors', async () => {
  const user = createUser('onboarding-core', 'fixture-password', 'standard');
  const state = getOnboardingState(user.id)!;
  state.stepsCompleted.welcome = true;
  state.dataCollected.tasksCreated = 99;
  assert.equal(DEFAULT_ONBOARDING_STATE.stepsCompleted.welcome, false, 'mutating returned state must not mutate DEFAULT_ONBOARDING_STATE');
  assert.equal(DEFAULT_ONBOARDING_STATE.dataCollected.tasksCreated, 0);

  // Missing counter defaults cleanly to 0 instead of NaN
  updateUserMetadata(user.id, {
    onboardingState: { ...structuredClone(DEFAULT_ONBOARDING_STATE), dataCollected: {} as any },
  });
  assert.equal(incrementDataCounter(user.id, 'filesIngested', 3), true);
  assert.equal(getOnboardingState(user.id)!.dataCollected.filesIngested, 3);

  // Skip then reset clears completedAt and skipReason
  await handleSkipOnboarding({
    method: 'POST',
    path: '/api/onboarding/skip',
    body: { reason: 'later' },
    user: { userId: user.id, username: user.username, role: 'standard', isAuthenticated: true },
  } as UnifiedRequest);
  assert.ok(getOnboardingState(user.id)!.completedAt);
  assert.equal(getOnboardingState(user.id)!.skipReason, 'later');
  assert.equal(resetOnboarding(user.id), true);
  const reset = getOnboardingState(user.id)!;
  assert.equal(reset.completedAt, undefined);
  assert.equal(reset.skipReason, undefined);
  assert.equal(reset.skipped, false);
  assert.equal(reset.completed, false);

  // Corrupt users.json throws instead of masking DB error as null / 200 OK
  const usersPath = path.join(root, 'persona', 'users.json');
  const backup = fs.readFileSync(usersPath, 'utf8');
  fs.writeFileSync(usersPath, '{corrupt');
  try {
    assert.throws(() => getOnboardingState(user.id));
    const resp = await handleGetOnboardingState({
      method: 'GET',
      path: '/api/onboarding/state',
      user: { userId: user.id, username: user.username, role: 'standard', isAuthenticated: true },
    } as UnifiedRequest);
    assert.equal(resp.status, 500);
  } finally {
    fs.writeFileSync(usersPath, backup);
  }
});

test('inbox upload rejects control characters and long filenames and omits raw server paths from response', async () => {
  const user = createUser('onboarding-upload', 'fixture-password', 'standard');
  const req = (name: string) => ({
    method: 'POST',
    path: '/api/ingest',
    user: { userId: user.id, username: user.username, role: 'standard', isAuthenticated: true },
    body: { file: { name, buffer: Buffer.from('hello world') } },
  }) as UnifiedRequest;

  for (const badName of ['bad\0name.txt', 'bad\nname.txt', 'bad\x1fname.txt', `${'a'.repeat(201)}.txt`]) {
    const resp = await handleUploadInboxFile(req(badName));
    assert.equal(resp.status, 400, `Expected 400 for filename ${JSON.stringify(badName)}`);
  }

  const ok = await handleUploadInboxFile(req('notes.txt'));
  assert.equal(ok.status, 200);
  assert.equal(ok.data.success, true);
  assert.equal(ok.data.filename, 'notes.txt');
  assert.match(ok.data.savedAs, /-notes\.txt$/);
  assert.equal(ok.data.state, 'stored-in-inbox');
  assert.equal('path' in ok.data, false, 'raw server filesystem path must not be leaked');
});

test('extract-persona blocks active memory reset before running extraction or mutating profile', async () => {
  const user = createUser('onboarding-extract', 'fixture-password', 'standard');
  const lock = acquireLock(profileMemoryResetLockName(user.username), { exitOnSignal: false });
  try {
    const resp = await handleExtractOnboardingPersona({
      method: 'POST',
      path: '/api/onboarding/extract-persona',
      user: { userId: user.id, username: user.username, role: 'standard', isAuthenticated: true },
      body: { messages: [{ role: 'user', content: 'I value honesty.' }] },
    } as UnifiedRequest);
    assert.equal(resp.status, 409);
    assert.match(resp.error || '', /resetting/);
  } finally {
    lock.release();
  }
});
