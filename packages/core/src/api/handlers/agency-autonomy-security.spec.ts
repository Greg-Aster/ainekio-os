import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { UnifiedRequest, UnifiedResponse, UnifiedUser } from '../types.js';
import type { Desire } from '../../agency/index.js';

const previousRoot = process.env.METAHUMAN_ROOT;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-agency-autonomy-sec-'));
process.env.METAHUMAN_ROOT = root;
globalThis.fetch = async () => {
  throw new Error('Network access is forbidden in agency-autonomy-security spec');
};

fs.mkdirSync(path.join(root, 'etc'), { recursive: true });
fs.mkdirSync(path.join(root, 'logs', 'audit'), { recursive: true });
fs.mkdirSync(path.join(root, 'logs', 'run'), { recursive: true });
fs.copyFileSync(new URL('../../../../../etc/agency.json', import.meta.url), path.join(root, 'etc', 'agency.json'));
fs.copyFileSync(new URL('../../../../../etc/queue.json', import.meta.url), path.join(root, 'etc', 'queue.json'));
fs.copyFileSync(new URL('../../../../../etc/agents.json', import.meta.url), path.join(root, 'etc', 'agents.json'));

const { eventBus } = await import('../../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { setAuditEnabled } = await import('../../system/audit.js');
setAuditEnabled(true);
const { registerProfileStorageConfigGetter } = await import('../../storage/path-builder.js');
const { createUser, getProfileStorageConfig, updateProfileStorage } = await import('../../auth/users.js');
registerProfileStorageConfigGetter(getProfileStorageConfig);
const { initializeEncryption, lockProfile, unlockProfile } = await import('../../security/encryption.js');
const { createSession, deleteSession } = await import('../../auth/sessions.js');
const { claimWorkCoordinatorOwnership } = await import('../../queue/work-submission.js');
claimWorkCoordinatorOwnership();
const { getQueueSystem } = await import('../../queue/queue-system.js');

const { routeRequest, listRoutes } = await import('../router.js');
const {
  handleAdvanceDesire,
  handleAnswerDesireQuestions,
  handleApproveDesire,
  handleCheckinDesire,
  handleCreateDesire,
  handleDeleteDesire,
  handleGetDesireExecutions,
  handleListDesires,
  handleRejectDesire,
  handleResetDesire,
  handleReviseDesire,
} = await import('./agency.js');
const { handleGetAgencyConfig, handleSetAgencyConfig } = await import('./agency-config.js');
const { handleGetAgencyMetrics } = await import('./agency-metrics.js');
const { handleGetAgencyPlans } = await import('./agency-plans.js');
const { handleGetAgencyScratchpad } = await import('./agency-scratchpad.js');
const {
  handleGenerateDesirePlanStream,
  handleOutcomeReviewStream,
  handleRunDesireStream,
} = await import('./agency-workflows.js');
const { safeStreamErrorMessage } = await import('./agency-access.js');
const { handleSystemError } = await import('./system-error.js');
const { handleSkipCuriosityQuestion } = await import('./curiosity-questions.js');
const {
  handleActiveOperatorControl,
  handleUpdateActiveOperatorConfig,
} = await import('./active-operator.js');
const { curiosityQuestionStore } = await import('../../curiosity/curiosity-questions.js');
const { getTicket } = await import('../../help-tickets/index.js');
const {
  addScratchpadEntryToFolder,
  initializeDesireMetrics,
  initializeScratchpadSummary,
  initializeStageIterations,
  saveDesire,
} = await import('../../agency/index.js');
const { DEFAULT_AGENCY_CONFIG } = await import('../../agency/config.js');

const ownerAccount = createUser('sec-owner', 'owner-secret', 'owner');
const stdAccount = createUser('sec-standard', 'std-secret', 'standard');
const guestAccount = createUser('guest', '', 'guest');

const ownerRoot = path.join(root, 'profiles', ownerAccount.username);
fs.mkdirSync(ownerRoot, { recursive: true });
updateProfileStorage(ownerAccount.id, {
  path: ownerRoot,
  type: 'encrypted',
  encryption: { type: 'aes256', useLoginPassword: true, unlocked: true },
});
initializeEncryption(ownerRoot, 'owner-secret');

const ownerUser: UnifiedUser = {
  userId: ownerAccount.id,
  username: ownerAccount.username,
  role: 'owner',
  isAuthenticated: true,
};
const stdUser: UnifiedUser = {
  userId: stdAccount.id,
  username: stdAccount.username,
  role: 'standard',
  isAuthenticated: true,
};
const guestUser: UnifiedUser = {
  userId: guestAccount.id,
  username: 'guest',
  role: 'guest',
  isAuthenticated: true,
};
const unauthUser: UnifiedUser = {
  userId: '',
  username: '',
  role: 'guest',
  isAuthenticated: false,
};

function readAuditEvents(): Array<{ event: string; actor?: string; details?: Record<string, unknown> }> {
  const auditDir = path.join(root, 'logs', 'audit');
  if (!fs.existsSync(auditDir)) return [];
  const entries: Array<{ event: string; actor?: string; details?: Record<string, unknown> }> = [];
  for (const name of fs.readdirSync(auditDir).filter(f => f.endsWith('.ndjson')).sort()) {
    const raw = fs.readFileSync(path.join(auditDir, name), 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line));
      } catch {
        // Ignore malformed lines
      }
    }
  }
  return entries;
}

function makeFixtureDesire(overrides: Partial<Desire> = {}): Desire {
  const now = new Date().toISOString();
  return {
    id: overrides.id ?? 'desire_sec_fixture',
    title: 'Security Fixture Desire',
    description: 'Desire used to test owner RBAC, locking, and SSE guards',
    reason: 'Security test fixture',
    source: 'user_request',
    sourceId: 'manual-fixture',
    evidence: [],
    status: 'planning',
    currentStage: 'planning',
    stageIterations: initializeStageIterations(),
    strength: 0.85,
    baseWeight: 1,
    threshold: 0.7,
    decayRate: 0.03,
    lastReviewedAt: now,
    lastDecayAt: now,
    reinforcements: 0,
    runCount: 1,
    risk: 'low',
    requiredTrustLevel: 'suggest',
    metrics: initializeDesireMetrics(),
    scratchpad: initializeScratchpadSummary(),
    createdAt: now,
    updatedAt: now,
    goalType: 'one_time',
    userId: ownerAccount.username,
    ...overrides,
  };
}

after(async () => {
  await getQueueSystem().dispose();
  lockProfile(ownerRoot);
  eventBus.disconnect();
  fs.rmSync(root, { recursive: true, force: true });
  if (previousRoot === undefined) delete process.env.METAHUMAN_ROOT;
  else process.env.METAHUMAN_ROOT = previousRoot;
});

test('all 10 retired agency/active-operator routes return 404 and retired control actions return 400', async () => {
  const deletedRoutes: Array<[UnifiedRequest['method'], string]> = [
    ['GET', '/api/agency/desires/desire-1'],
    ['PUT', '/api/agency/desires/desire-1'],
    ['POST', '/api/agency/desires/desire-1/confirm-complete'],
    ['POST', '/api/agency/desires/desire-1/execute'],
    ['POST', '/api/agency/desires/desire-1/feedback'],
    ['POST', '/api/agency/desires/desire-1/ready-to-plan'],
    ['POST', '/api/agency/desires/desire-1/request-revision'],
    ['PUT', '/api/agency/plans'],
    ['GET', '/api/active-operator/status'],
    ['GET', '/api/active-operator/config'],
    ['GET', '/api/agency/desires/desire-1/outcome-review-stream'],
  ];

  for (const [method, endpoint] of deletedRoutes) {
    const res = await routeRequest({
      method,
      path: endpoint,
      body: method === 'GET' ? undefined : {},
      user: ownerUser,
    });
    assert.equal(res.status, 404, `Retired route ${method} ${endpoint} must return 404`);
  }

  const registered = listRoutes();
  assert.equal(
    registered.some(r => r.pattern === '/api/active-operator/status'),
    false,
  );
  assert.equal(
    registered.some(r => r.pattern === '/api/active-operator/config' && (Array.isArray(r.method) ? r.method.includes('GET') : r.method === 'GET')),
    false,
  );
  assert.equal(
    registered.some(r => r.pattern === '/api/agency/plans' && (Array.isArray(r.method) ? r.method.includes('PUT') : r.method === 'PUT')),
    false,
  );

  for (const retiredAction of ['start', 'stop', 'reset']) {
    const res = await routeRequest({
      method: 'POST',
      path: '/api/active-operator/control',
      body: { action: retiredAction },
      user: ownerUser,
    });
    assert.equal(res.status, 400, `Retired control action '${retiredAction}' must return 400`);
    assert.equal(res.headers?.['Cache-Control'], 'no-store');
  }
});

test('all surviving /api/agency/* routes enforce owner RBAC (401/403), revoked sessions (401), AES-256 lock (423), and Cache-Control: no-store', async () => {
  const fixture = makeFixtureDesire({ id: 'desire_rbac_lock_1', status: 'planning' });
  await saveDesire(fixture, ownerAccount.username);

  const survivingAgencyRoutes: Array<{
    method: UnifiedRequest['method'];
    path: string;
    body?: Record<string, unknown>;
    query?: Record<string, string>;
    params?: Record<string, string>;
    directHandler: (req: UnifiedRequest) => Promise<UnifiedResponse>;
  }> = [
    { method: 'GET', path: '/api/agency/desires', directHandler: handleListDesires },
    { method: 'POST', path: '/api/agency/desires', body: { title: 'T', description: 'D' }, directHandler: handleCreateDesire },
    { method: 'DELETE', path: `/api/agency/desires/${fixture.id}`, params: { id: fixture.id }, directHandler: handleDeleteDesire },
    { method: 'POST', path: `/api/agency/desires/${fixture.id}/approve`, params: { id: fixture.id }, directHandler: handleApproveDesire },
    { method: 'POST', path: `/api/agency/desires/${fixture.id}/reject`, params: { id: fixture.id }, body: { reason: 'nope' }, directHandler: handleRejectDesire },
    { method: 'POST', path: `/api/agency/desires/${fixture.id}/reset`, params: { id: fixture.id }, directHandler: handleResetDesire },
    { method: 'GET', path: `/api/agency/desires/${fixture.id}/executions`, params: { id: fixture.id }, directHandler: handleGetDesireExecutions },
    { method: 'POST', path: `/api/agency/desires/${fixture.id}/advance`, params: { id: fixture.id }, body: { newStatus: 'paused' }, directHandler: handleAdvanceDesire },
    { method: 'POST', path: `/api/agency/desires/${fixture.id}/answer`, params: { id: fixture.id }, body: { answers: [] }, directHandler: handleAnswerDesireQuestions },
    { method: 'POST', path: `/api/agency/desires/${fixture.id}/checkin`, params: { id: fixture.id }, body: { force: true }, directHandler: handleCheckinDesire },
    { method: 'POST', path: `/api/agency/desires/${fixture.id}/revise`, params: { id: fixture.id }, body: { critique: 'fix' }, directHandler: handleReviseDesire },
    { method: 'POST', path: `/api/agency/desires/${fixture.id}/generate-plan-stream`, params: { id: fixture.id }, directHandler: handleGenerateDesirePlanStream },
    { method: 'POST', path: `/api/agency/desires/${fixture.id}/run-stream`, params: { id: fixture.id }, directHandler: handleRunDesireStream },
    { method: 'POST', path: `/api/agency/desires/${fixture.id}/outcome-review-stream`, params: { id: fixture.id }, directHandler: handleOutcomeReviewStream },
    { method: 'GET', path: '/api/agency/config', directHandler: handleGetAgencyConfig },
    { method: 'PUT', path: '/api/agency/config', body: { enabled: true }, directHandler: handleSetAgencyConfig },
    { method: 'GET', path: '/api/agency/metrics', directHandler: handleGetAgencyMetrics },
    { method: 'GET', path: `/api/agency/plans?desireId=${fixture.id}`, query: { desireId: fixture.id }, directHandler: handleGetAgencyPlans },
    { method: 'GET', path: `/api/agency/scratchpad?desireId=${fixture.id}`, query: { desireId: fixture.id }, directHandler: handleGetAgencyScratchpad },
  ];

  const revokedSession = createSession(ownerAccount.id, 'owner');
  deleteSession(revokedSession.id);

  // Router AND direct handler checks for 401/403 + revoked session
  for (const route of survivingAgencyRoutes) {
    const label = `${route.method} ${route.path}`;
    assert.equal(
      (await routeRequest({ method: route.method, path: route.path, body: route.body, user: unauthUser })).status,
      401,
      `Router 401: ${label}`,
    );
    assert.equal(
      (await routeRequest({ method: route.method, path: route.path, body: route.body, user: guestUser })).status,
      403,
      `Router guest 403: ${label}`,
    );
    assert.equal(
      (await routeRequest({ method: route.method, path: route.path, body: route.body, user: stdUser })).status,
      403,
      `Router standard 403: ${label}`,
    );

    const directUnauth = await route.directHandler({
      method: route.method,
      path: route.path,
      body: route.body,
      query: route.query,
      params: route.params,
      user: { userId: 'anon', username: 'anonymous', role: 'owner', isAuthenticated: true },
    });
    assert.equal(directUnauth.status, 401, `Direct anonymous 401: ${label}`);
    assert.equal(directUnauth.headers?.['Cache-Control'], 'no-store', `no-store on 401: ${label}`);

    const directRevoked = await route.directHandler({
      method: route.method,
      path: route.path,
      body: route.body,
      query: route.query,
      params: route.params,
      sessionId: revokedSession.id,
      user: ownerUser,
    });
    assert.equal(directRevoked.status, 401, `Direct revoked session 401: ${label}`);
    assert.equal(directRevoked.headers?.['Cache-Control'], 'no-store');

    const directGuest = await route.directHandler({
      method: route.method,
      path: route.path,
      body: route.body,
      query: route.query,
      params: route.params,
      user: guestUser,
    });
    assert.equal(directGuest.status, 403, `Direct guest 403: ${label}`);
    assert.equal(directGuest.headers?.['Cache-Control'], 'no-store');

    const directStd = await route.directHandler({
      method: route.method,
      path: route.path,
      body: route.body,
      query: route.query,
      params: route.params,
      user: stdUser,
    });
    assert.equal(directStd.status, 403, `Direct standard 403: ${label}`);
    assert.equal(directStd.headers?.['Cache-Control'], 'no-store');
  }

  // Locked AES-256 profile -> EVERY surviving Agency route must fail closed with 423 (never 200 empty or 404!)
  lockProfile(ownerRoot);
  try {
    for (const route of survivingAgencyRoutes) {
      const label = `${route.method} ${route.path}`;
      const lockedRes = await routeRequest({
        method: route.method,
        path: route.path,
        body: route.body,
        user: ownerUser,
      });
      assert.equal(lockedRes.status, 423, `Locked profile 423: ${label} (got ${lockedRes.status})`);
      assert.equal(lockedRes.stream, undefined, `Locked SSE route must not start 200 stream: ${label}`);
      assert.equal(lockedRes.headers?.['Cache-Control'], 'no-store', `Locked profile no-store: ${label}`);
    }

    // Active operator POST routes also return 423 when locked
    for (const [endpoint, body] of [
      ['/api/active-operator/config', { semiAssessmentMinutes: 5 }],
      ['/api/active-operator/control', { action: 'set-mode', mode: 'reactive' }],
    ] as const) {
      const res = await routeRequest({ method: 'POST', path: endpoint, body, user: ownerUser });
      assert.equal(res.status, 423, `Locked ${endpoint} must return 423`);
      assert.equal(res.headers?.['Cache-Control'], 'no-store');
    }
  } finally {
    assert.equal(unlockProfile(ownerRoot, 'owner-secret'), true);
  }

  // Unlocked GET /api/agency/desires returns 200 with Cache-Control: no-store
  const listOk = await routeRequest({ method: 'GET', path: '/api/agency/desires', user: ownerUser });
  assert.equal(listOk.status, 200);
  assert.equal(listOk.headers?.['Cache-Control'], 'no-store');
  assert.ok(listOk.data.desires.some((d: Desire) => d.id === fixture.id));
});

test('agency workflow SSE streams validate pre-stream (405/404/400/409), set no-store + X-Accel-Buffering, and sanitize errors', async () => {
  // Direct GET call to handleOutcomeReviewStream returns 405 with Allow: POST
  const directGetOutcome = await handleOutcomeReviewStream({
    method: 'GET',
    path: '/api/agency/desires/d1/outcome-review-stream',
    params: { id: 'd1' },
    user: ownerUser,
  });
  assert.equal(directGetOutcome.status, 405);
  assert.equal(directGetOutcome.headers?.Allow, 'POST');
  assert.equal(directGetOutcome.headers?.['Cache-Control'], 'no-store');
  assert.equal(directGetOutcome.stream, undefined);

  // Missing desires -> pre-stream HTTP 404 (NOT 200 SSE!)
  for (const endpoint of [
    '/api/agency/desires/nonexistent_id/generate-plan-stream',
    '/api/agency/desires/nonexistent_id/run-stream',
    '/api/agency/desires/nonexistent_id/outcome-review-stream',
  ]) {
    const res = await routeRequest({ method: 'POST', path: endpoint, user: ownerUser });
    assert.equal(res.status, 404, `Missing desire must return pre-stream 404 for ${endpoint}`);
    assert.equal(res.stream, undefined);
    assert.equal(res.headers?.['Cache-Control'], 'no-store');
  }

  // Already-reviewed desire -> pre-stream 409 on outcome-review-stream
  const reviewedDesire = makeFixtureDesire({
    id: 'desire_reviewed_1',
    status: 'completed',
    execution: {
      startedAt: new Date().toISOString(),
      completedAt: new Date().toISOString(),
      status: 'completed',
      stepsCompleted: 1,
      stepsTotal: 1,
    } as any,
    outcomeReview: {
      id: 'rev-1',
      verdict: 'completed',
      reasoning: 'Done',
      successScore: 1,
      failureCategory: 'none',
      isFixableBug: false,
      lessonsLearned: [],
      reviewedAt: new Date().toISOString(),
      notifyUser: false,
      completionCriteriaMet: true,
    } as any,
  });
  await saveDesire(reviewedDesire, ownerAccount.username);
  const conflictRes = await routeRequest({
    method: 'POST',
    path: `/api/agency/desires/${reviewedDesire.id}/outcome-review-stream`,
    user: ownerUser,
  });
  assert.equal(conflictRes.status, 409);
  assert.equal(conflictRes.stream, undefined);
  assert.equal(conflictRes.headers?.['Cache-Control'], 'no-store');

  // Pre-aborted valid plannable desire -> returns 200 SSE with required headers without starting work
  const plannable = makeFixtureDesire({ id: 'desire_stream_headers_1', status: 'planning' });
  await saveDesire(plannable, ownerAccount.username);
  const aborted = new AbortController();
  aborted.abort();
  const sseRes = await routeRequest({
    method: 'POST',
    path: `/api/agency/desires/${plannable.id}/generate-plan-stream`,
    signal: aborted.signal,
    user: ownerUser,
  });
  assert.equal(sseRes.status, 200);
  assert.ok(sseRes.stream);
  assert.equal(sseRes.headers?.['Cache-Control'], 'no-store');
  assert.equal(sseRes.headers?.['X-Accel-Buffering'], 'no');

  // safeStreamErrorMessage never leaks host filesystem paths or errno errors
  const pathErr = new Error(`ENOENT: no such file or directory, open '${root}/etc/agency.json'`);
  assert.equal(safeStreamErrorMessage(pathErr, 'Operation failed'), 'Operation failed');
  const rawPathErr = new Error(`Failed reading /home/example/secret/file.json`);
  assert.equal(safeStreamErrorMessage(rawPathErr, 'Operation failed'), 'Operation failed');
});

test('POST /api/system-error enforces 401, guest 403 (zero disk writes), field length/ISO bounds (400), 423 lock, no-store, and audit', async () => {
  // 401 for unauth, anonymous, empty username, and revoked session
  const revoked = createSession(stdAccount.id, 'standard');
  deleteSession(revoked.id);
  for (const req of [
    { method: 'POST', path: '/api/system-error', body: { eventId: 'e1', message: 'm' }, user: unauthUser },
    { method: 'POST', path: '/api/system-error', body: { eventId: 'e1', message: 'm' }, user: { userId: 'a', username: 'anonymous', role: 'standard', isAuthenticated: true } },
    { method: 'POST', path: '/api/system-error', body: { eventId: 'e1', message: 'm' }, user: { userId: 'a', username: '   ', role: 'standard', isAuthenticated: true } },
    { method: 'POST', path: '/api/system-error', body: { eventId: 'e1', message: 'm' }, user: stdUser, sessionId: revoked.id },
  ] as UnifiedRequest[]) {
    const res = await handleSystemError(req);
    assert.equal(res.status, 401);
    assert.equal(res.headers?.['Cache-Control'], 'no-store');
  }

  // Guest -> 403 and ZERO help-ticket files created on disk
  const guestTicketsDir = path.join(root, 'profiles', 'guest', 'state', 'help-tickets');
  const guestRes = await handleSystemError({
    method: 'POST',
    path: '/api/system-error',
    body: { eventId: 'guest-flood-1', message: 'guest attempt' },
    user: guestUser,
  });
  assert.equal(guestRes.status, 403);
  assert.equal(guestRes.headers?.['Cache-Control'], 'no-store');
  assert.equal(fs.existsSync(guestTicketsDir), false, 'Guest 403 must not create help-tickets directory or files');

  // Plain-object, prototype-pollution, unknown keys, length bounds, and invalid ISO occurredAt -> 400
  const invalidPayloads: unknown[] = [
    null,
    ['not', 'object'],
    JSON.parse('{"eventId":"e1","message":"m","__proto__":{"polluted":true}}'),
    { eventId: 'e1', message: 'm', extraKey: 'nope' },
    { eventId: 'e'.repeat(257), message: 'm' },
    { eventId: 'e1', message: 'm'.repeat(8193) },
    { eventId: 'e1', message: 'm', stack: 's'.repeat(32769) },
    { eventId: 'e1', message: 'm', requestId: 'r'.repeat(257) },
    { eventId: 'e1', message: 'm', sessionId: 's'.repeat(257) },
    { eventId: 'e1', message: 'm', occurredAt: 'bad' },
    { eventId: 'e1', message: 'm', occurredAt: '2026-12-02' },
    { eventId: 'e1', message: 'm', occurredAt: 12345 },
  ];
  for (const body of invalidPayloads) {
    const res = await handleSystemError({
      method: 'POST',
      path: '/api/system-error',
      body,
      user: ownerUser,
    });
    assert.equal(res.status, 400, `Expected 400 for body=${JSON.stringify(body).slice(0, 80)}`);
    assert.equal(res.headers?.['Cache-Control'], 'no-store');
  }

  // Locked AES-256 profile -> 423 before writing
  lockProfile(ownerRoot);
  try {
    const lockedRes = await handleSystemError({
      method: 'POST',
      path: '/api/system-error',
      body: { eventId: 'locked-err-1', message: 'locked failure', occurredAt: new Date().toISOString() },
      user: ownerUser,
    });
    assert.equal(lockedRes.status, 423);
    assert.equal(lockedRes.headers?.['Cache-Control'], 'no-store');
  } finally {
    assert.equal(unlockProfile(ownerRoot, 'owner-secret'), true);
  }

  // Valid system error persists once, returns 200 with Cache-Control: no-store, and emits audit()
  const beforeAudits = readAuditEvents().filter(e => e.event === 'system_error_reported').length;
  const okRes = await handleSystemError({
    method: 'POST',
    path: '/api/system-error',
    body: {
      eventId: 'valid-err-1',
      message: 'Valid client error',
      stack: 'Error: Valid client error\n  at test',
      occurredAt: new Date().toISOString(),
      requestId: 'req-1',
      sessionId: 'sess-1',
    },
    user: ownerUser,
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers?.['Cache-Control'], 'no-store');
  assert.equal(okRes.data?.success, true);
  assert.ok(okRes.data?.ticketId);
  const afterFirst = readAuditEvents().filter(e => e.event === 'system_error_reported');
  assert.equal(afterFirst.length, beforeAudits + 1);
  assert.equal(afterFirst.at(-1)?.actor, ownerAccount.username);

  // Replay with same eventId does not duplicate audit or ticket
  const replayRes = await handleSystemError({
    method: 'POST',
    path: '/api/system-error',
    body: {
      eventId: 'valid-err-1',
      message: 'Valid client error',
      occurredAt: new Date().toISOString(),
    },
    user: ownerUser,
  });
  assert.equal(replayRes.status, 200);
  assert.equal(replayRes.data?.ticketId, okRes.data?.ticketId);
  assert.equal(readAuditEvents().filter(e => e.event === 'system_error_reported').length, beforeAudits + 1);
});

test('POST /api/curiosity/questions/skip enforces 401, guest 403, traversal 400, lock 423, no-store, and audit', async () => {
  const created = await curiosityQuestionStore.create(ownerAccount.username, {
    id: 'cur_sec_q1',
    question: 'What is your favorite programming paradigm?',
  });

  // 401 on unauth / revoked session
  const revoked = createSession(ownerAccount.id, 'owner');
  deleteSession(revoked.id);
  assert.equal((await handleSkipCuriosityQuestion({
    method: 'POST',
    path: '/api/curiosity/questions/skip',
    body: { questionId: created.id },
    user: unauthUser,
  })).status, 401);
  assert.equal((await handleSkipCuriosityQuestion({
    method: 'POST',
    path: '/api/curiosity/questions/skip',
    body: { questionId: created.id },
    sessionId: revoked.id,
    user: ownerUser,
  })).status, 401);

  // Guest -> 403
  const guestRes = await handleSkipCuriosityQuestion({
    method: 'POST',
    path: '/api/curiosity/questions/skip',
    body: { questionId: created.id },
    user: guestUser,
  });
  assert.equal(guestRes.status, 403);
  assert.equal(guestRes.headers?.['Cache-Control'], 'no-store');

  // Traversal / invalid questionId -> 400 (NOT 500!)
  for (const badId of ['../etc', 'a/b', 'a\\b', '..hidden', 'id with spaces', 'a..b']) {
    const badRes = await handleSkipCuriosityQuestion({
      method: 'POST',
      path: '/api/curiosity/questions/skip',
      body: { questionId: badId },
      user: ownerUser,
    });
    assert.equal(badRes.status, 400, `Expected 400 for questionId=${badId}, got ${badRes.status}`);
    assert.equal(badRes.headers?.['Cache-Control'], 'no-store');
  }

  // Locked profile -> 423
  lockProfile(ownerRoot);
  try {
    const lockedRes = await handleSkipCuriosityQuestion({
      method: 'POST',
      path: '/api/curiosity/questions/skip',
      body: { questionId: created.id },
      user: ownerUser,
    });
    assert.equal(lockedRes.status, 423);
    assert.equal(lockedRes.headers?.['Cache-Control'], 'no-store');
  } finally {
    assert.equal(unlockProfile(ownerRoot, 'owner-secret'), true);
  }

  // Valid skip -> 200, Cache-Control: no-store, post-persistence audit()
  const beforeAudits = readAuditEvents().filter(e => e.event === 'curiosity_question_skipped').length;
  const okRes = await handleSkipCuriosityQuestion({
    method: 'POST',
    path: '/api/curiosity/questions/skip',
    body: { questionId: created.id },
    user: ownerUser,
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.headers?.['Cache-Control'], 'no-store');
  assert.equal(okRes.data?.changed, true);
  assert.equal(okRes.data?.question?.status, 'skipped');
  assert.equal(readAuditEvents().filter(e => e.event === 'curiosity_question_skipped').length, beforeAudits + 1);
});

test('agency-scratchpad, agency-plans, agency-config, and agency desire mutations reject traversal, unbounded limits, dead fields, bad types, and sanitize 500s', async () => {
  const desire = makeFixtureDesire({ id: 'desire_validation_1', status: 'planning' });
  await saveDesire(desire, ownerAccount.username);
  await addScratchpadEntryToFolder(desire.id, {
    timestamp: new Date().toISOString(),
    type: 'origin',
    description: 'Origin entry',
    actor: 'user',
    data: {},
  }, ownerAccount.username);

  // Scratchpad traversal and pagination bounds -> 400
  const badScratchpadQueries: Array<Record<string, string>> = [
    { desireId: '../escape' },
    { desireId: desire.id, filename: '../../../config.json' },
    { desireId: desire.id, filename: '../../other/manifest.json' },
    { desireId: desire.id, filename: 'entry..json' },
    { desireId: desire.id, filename: 'not-json.txt' },
    { desireId: desire.id, offset: '-1' },
    { desireId: desire.id, offset: 'abc' },
    { desireId: desire.id, limit: '0' },
    { desireId: desire.id, limit: '101' },
    { desireId: desire.id, limit: '100000' },
  ];
  for (const query of badScratchpadQueries) {
    const res = await handleGetAgencyScratchpad({
      method: 'GET',
      path: '/api/agency/scratchpad',
      query,
      user: ownerUser,
    });
    assert.equal(res.status, 400, `Expected 400 for scratchpad query=${JSON.stringify(query)}`);
    assert.equal(res.headers?.['Cache-Control'], 'no-store');
  }

  // Valid scratchpad read -> 200 + Cache-Control: no-store
  const okScratch = await handleGetAgencyScratchpad({
    method: 'GET',
    path: '/api/agency/scratchpad',
    query: { desireId: desire.id, offset: '0', limit: '20' },
    user: ownerUser,
  });
  assert.equal(okScratch.status, 200);
  assert.equal(okScratch.headers?.['Cache-Control'], 'no-store');

  // Plans invalid version and desireId -> 400
  const badPlanQueries: Array<Record<string, string>> = [
    { desireId: '../escape' },
    { desireId: desire.id, version: 'abc' },
    { desireId: desire.id, version: '0' },
    { desireId: desire.id, version: '-2' },
    { desireId: desire.id, version: '1.5' },
  ];
  for (const query of badPlanQueries) {
    const res = await handleGetAgencyPlans({
      method: 'GET',
      path: '/api/agency/plans',
      query,
      user: ownerUser,
    });
    assert.equal(res.status, 400, `Expected 400 for plans query=${JSON.stringify(query)}`);
    assert.equal(res.headers?.['Cache-Control'], 'no-store');
  }

  // Agency config rejects arrays, prototype pollution, dead fields, unknown keys, and unregistered backends
  for (const badBody of [
    ['array-not-object'],
    JSON.parse('{"__proto__":{"polluted":true}}'),
    { unknownSection: true },
    { thresholds: { decay: { minStrength: 0.1 } } },
    { thresholds: { decay: { reinforcementBoost: 0.1 } } },
    { logging: { logToTerminal: true } },
    { execution: { preferredBackend: 'unregistered-backend-xyz' } },
    { execution: { fallbackBackend: 'unregistered-backend-xyz' } },
  ]) {
    const res = await handleSetAgencyConfig({
      method: 'PUT',
      path: '/api/agency/config',
      body: badBody,
      user: ownerUser,
    });
    assert.equal(res.status, 400, `Expected 400 for config body=${JSON.stringify(badBody)}`);
    assert.equal(res.headers?.['Cache-Control'], 'no-store');
  }

  // Valid agency config update succeeds without dead fields
  const validConfigRes = await handleSetAgencyConfig({
    method: 'PUT',
    path: '/api/agency/config',
    body: {
      thresholds: { decay: { enabled: true, ratePerDay: 0.05, initialStrength: 0.2 } },
      execution: {
        preferredBackend: DEFAULT_AGENCY_CONFIG.execution.preferredBackend,
        fallbackBackend: DEFAULT_AGENCY_CONFIG.execution.fallbackBackend,
        feasibilityCheckEnabled: true,
        maxPlanRetries: 2,
      },
      logging: { verbose: false, logToInnerDialogue: true },
    },
    user: ownerUser,
  });
  assert.equal(validConfigRes.status, 200, validConfigRes.error);
  assert.equal(validConfigRes.headers?.['Cache-Control'], 'no-store');

  // Reject non-string reason on /reject (M-3) and prototype pollution
  const badReject = await handleRejectDesire({
    method: 'POST',
    path: `/api/agency/desires/${desire.id}/reject`,
    params: { id: desire.id },
    body: { reason: { injected: 1 } },
    user: ownerUser,
  });
  assert.equal(badReject.status, 400);
  assert.equal(badReject.headers?.['Cache-Control'], 'no-store');

  // Active operator config audit fires on semiAssessmentMinutes mutation
  const beforeOpAudits = readAuditEvents().filter(e => e.event === 'active_operator_config_updated').length;
  const opConfigRes = await handleUpdateActiveOperatorConfig({
    method: 'POST',
    path: '/api/active-operator/config',
    body: { semiAssessmentMinutes: 7 },
    user: ownerUser,
  });
  assert.equal(opConfigRes.status, 200);
  assert.equal(opConfigRes.headers?.['Cache-Control'], 'no-store');
  const afterOpAudits = readAuditEvents().filter(e => e.event === 'active_operator_config_updated');
  assert.equal(afterOpAudits.length, beforeOpAudits + 1);
  assert.equal(afterOpAudits.at(-1)?.actor, ownerAccount.username);

  // Active operator control rejects unknown keys & non-boolean detach
  assert.equal((await handleActiveOperatorControl({
    method: 'POST',
    path: '/api/active-operator/control',
    body: { action: 'emergency-stop', detach: 'yes' },
    user: ownerUser,
  })).status, 400);
});

test('help-tickets getTicket does not create help-tickets directory for read-only lookups', () => {
  const roUser = createUser('ro-ticket-user', 'ro-pass', 'standard');
  const roTicketsDir = path.join(root, 'profiles', roUser.username, 'state', 'help-tickets');
  assert.equal(fs.existsSync(roTicketsDir), false);
  assert.equal(getTicket(roUser.username, 'ticket-nonexistent-1'), null);
  assert.equal(fs.existsSync(roTicketsDir), false, 'getTicket must not create help-tickets directory');
});
