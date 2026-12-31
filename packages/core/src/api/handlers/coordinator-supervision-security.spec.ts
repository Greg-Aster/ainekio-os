import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { UnifiedRequest, UnifiedUser } from '../types.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-coord-supervision-sec-'));
process.env.METAHUMAN_ROOT = root;
process.env.MH_SLEEP_RUNTIME_FILE = path.join(root, 'logs', 'run', 'sleep-state.json');

fs.mkdirSync(path.join(root, 'etc', 'cognitive-graphs'), { recursive: true });
fs.mkdirSync(path.join(root, 'logs', 'run'), { recursive: true });
fs.mkdirSync(path.join(root, 'logs', 'audit'), { recursive: true });
fs.copyFileSync(
  new URL('../../../../../etc/cognitive-graphs/robot-autonomy-controller-mode.json', import.meta.url),
  path.join(root, 'etc', 'cognitive-graphs', 'robot-autonomy-controller-mode.json'),
);
fs.copyFileSync(
  new URL('../../../../../etc/queue.json', import.meta.url),
  path.join(root, 'etc', 'queue.json'),
);
fs.copyFileSync(
  new URL('../../../../../etc/agents.json', import.meta.url),
  path.join(root, 'etc', 'agents.json'),
);
fs.copyFileSync(
  new URL('../../../../../etc/services.json', import.meta.url),
  path.join(root, 'etc', 'services.json'),
);
fs.writeFileSync(
  path.join(root, 'etc', 'models.json'),
  JSON.stringify({ version: '1.0.0', defaults: {}, models: {} }),
);
fs.copyFileSync(
  new URL('../../../../../etc/training.json', import.meta.url),
  path.join(root, 'etc', 'training.json'),
);

const { ROOT, registerProfileStorageConfigGetter } = await import('../../storage/path-builder.js');
assert.equal(ROOT, root);

const { eventBus } = await import('../../infrastructure/event-bus/client.js');
eventBus.disconnect();

const { setAuditEnabled, queryAuditLog } = await import('../../system/audit.js');
setAuditEnabled(false);

const { createUser, getProfileStorageConfig, updateProfileStorage } = await import('../../auth/users.js');
registerProfileStorageConfigGetter(getProfileStorageConfig);

const { initializeEncryption, lockProfile, unlockProfile } = await import('../../security/encryption.js');
const { acquireLock } = await import('../../system/locks.js');
const {
  closeSessionDatabase,
  createSession,
  deleteSession,
} = await import('../../auth/sessions.js');
const {
  claimWorkCoordinatorOwnership,
  getWorkCoordinatorToken,
} = await import('../../queue/work-coordinator-ownership.js');
claimWorkCoordinatorOwnership();

const { getQueueManager, getQueueSystem } = await import('../../queue/index.js');
const { getModeController } = await import('../../active-operator/mode-controller.js');
const { beginSleepSession, wakeSleepSession, updateSleepStage } = await import('../../settings/sleep-runtime.js');
const { getTTSQueueState } = await import('../../tts/delivery-queue.js');

const { routeRequest } = await import('../router.js');
const { handleLogin, handleLogout, handleRegister, handleGuest } = await import('./auth.js');
const {
  handleClearQueueTasks,
  handleDeleteQueueTask,
  handleCancelQueueExecution,
  handleConfirmQueueCandidate,
  handleEnqueueTask,
  handleSubmitCoordinatorWork,
  handleQueueStream,
  handleQueueTaskStream,
  handleQueueControl,
  handleTriggerAgent,
} = await import('./unified-queue.js');
const {
  readActiveOperatorStatus,
  handleUpdateActiveOperatorConfig,
  handleActiveOperatorControl,
} = await import('./active-operator.js');
const { handleGetSleepStatus, readSleepStatusSnapshot } = await import('./sleep-status.js');
const { handleGetMonitor, handleSetMonitorAgentVariable } = await import('./monitor.js');
const { handleMonitorStream } = await import('./monitor-stream.js');
const { handleAgentCatalogControl } = await import('./agent-catalog.js');
const { handleAgentsControl, handleRunAgent } = await import('./agent.js');
const { handleGetAgentConfig, handleSetAgentConfig } = await import('./agent-config.js');
const {
  handleGetTriggerManager,
  handlePatchTriggerManagerConfig,
  handleTriggerManagerControl,
} = await import('./trigger-manager.js');
const { handleGetEventBusStatus, handlePostEventBusStatus } = await import('./event-bus-status.js');
const { handleGetAudit } = await import('./audit.js');
const { handleGetAuditControl, handleSetAuditControl } = await import('./audit-control.js');
const { handleGetLoggingConfig, handleSetLoggingConfig } = await import('./logging-config.js');
const { handleActivityPing } = await import('./activity-ping.js');
const { handleGetSystemStatus } = await import('./system-status.js');

const ownerAccount = createUser('sec-owner', 'owner-pass-123', 'owner');
const stdAccount = createUser('sec-standard', 'std-pass-123', 'standard');
const guestAccount = createUser('guest', '', 'guest');
const encOwnerAccount = createUser('sec-enc-owner', 'enc-pass-123', 'standard');

const encRoot = path.join(root, 'profiles', encOwnerAccount.username);
fs.mkdirSync(path.join(encRoot, 'etc'), { recursive: true });
updateProfileStorage(encOwnerAccount.id, {
  path: encRoot,
  type: 'encrypted',
  encryption: { type: 'aes256', useLoginPassword: true, unlocked: true },
});
initializeEncryption(encRoot, 'enc-pass-123');
lockProfile(encRoot);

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
  username: guestAccount.username,
  role: 'guest',
  isAuthenticated: true,
};
const lockedOwnerUser: UnifiedUser = {
  userId: encOwnerAccount.id,
  username: encOwnerAccount.username,
  role: 'owner',
  isAuthenticated: true,
};

function makeReq(overrides: Partial<UnifiedRequest> = {}): UnifiedRequest {
  return {
    path: '/api/test',
    method: 'GET',
    params: {},
    query: {},
    headers: {},
    user: ownerUser,
    ...overrides,
  };
}

function parseSseData(chunk: string): any {
  const line = chunk.split('\n').find(entry => entry.startsWith('data: '));
  assert.ok(line, `Expected SSE data frame, got: ${JSON.stringify(chunk)}`);
  return JSON.parse(line.slice(6));
}

after(async () => {
  lockProfile(encRoot);
  await getQueueSystem().dispose();
  closeSessionDatabase();
  eventBus.disconnect();
  fs.rmSync(root, { recursive: true, force: true });
});

test('every privileged handler fails closed with 401 on missing/anonymous/unauthenticated user and 403 for non-owners', async () => {
  const unauthVariants: Array<UnifiedRequest> = [
    {} as UnifiedRequest,
    { path: '/api/test', method: 'GET' } as UnifiedRequest,
    makeReq({ user: { userId: '', username: '', role: 'guest', isAuthenticated: false } }),
    makeReq({ user: { userId: 'anon', username: 'anon', role: 'anonymous' as any, isAuthenticated: true } }),
    makeReq({ user: { userId: 'empty', username: '   ', role: 'owner', isAuthenticated: true } }),
  ];

  const ownerOnlyHandlers: Array<[string, (req: UnifiedRequest) => Promise<{ status: number }>, Partial<UnifiedRequest>]> = [
    ['handleAgentsControl', handleAgentsControl, { method: 'POST', body: { action: 'restart-core' } }],
    ['handleRunAgent', handleRunAgent, { method: 'POST', body: { agent: 'organizer' } }],
    ['handleGetMonitor', handleGetMonitor, { method: 'GET' }],
    ['handleSetMonitorAgentVariable', handleSetMonitorAgentVariable, { method: 'POST', body: { agent: 'environment-bridge', key: 'deliveryEnabled', value: true } }],
    ['handleMonitorStream', handleMonitorStream, { method: 'GET' }],
    ['handleAgentCatalogControl', handleAgentCatalogControl, { method: 'POST', body: { action: 'register', agentId: 'organizer' } }],
    ['handleQueueControl', handleQueueControl, { method: 'POST', body: { action: 'pause' } }],
    ['handleClearQueueTasks', handleClearQueueTasks, { method: 'POST', body: {} }],
    ['handleConfirmQueueCandidate', handleConfirmQueueCandidate, { method: 'POST', params: { id: 'exec-1' }, body: {} }],
    ['handleGetAgentConfig', handleGetAgentConfig, { method: 'GET' }],
    ['handleSetAgentConfig', handleSetAgentConfig, { method: 'POST', body: { includePersonaSummary: true } }],
    ['handleGetTriggerManager', handleGetTriggerManager, { method: 'GET' }],
    ['handlePatchTriggerManagerConfig', handlePatchTriggerManagerConfig, { method: 'PATCH', body: {} }],
    ['handleTriggerManagerControl', handleTriggerManagerControl, { method: 'POST', body: { action: 'reload-config' } }],
    ['handleGetAudit', handleGetAudit, { method: 'GET' }],
    ['handleGetAuditControl', handleGetAuditControl, { method: 'GET' }],
    ['handleSetAuditControl', handleSetAuditControl, { method: 'POST', body: { enabled: false } }],
    ['handleGetLoggingConfig', handleGetLoggingConfig, { method: 'GET' }],
    ['handleSetLoggingConfig', handleSetLoggingConfig, { method: 'POST', body: { level: 'info' } }],
    ['handleGetEventBusStatus', handleGetEventBusStatus, { method: 'GET' }],
    ['handlePostEventBusStatus', handlePostEventBusStatus, { method: 'POST', body: { action: 'restart' } }],
    ['handleUpdateActiveOperatorConfig', handleUpdateActiveOperatorConfig, { method: 'POST', body: { autonomyMode: 'reactive' } }],
    ['handleActiveOperatorControl', handleActiveOperatorControl, { method: 'POST', body: { action: 'set-mode', mode: 'reactive' } }],
  ];

  for (const [name, handler, base] of ownerOnlyHandlers) {
    for (const unauth of unauthVariants) {
      const res = await handler({ ...unauth, ...base, user: unauth.user } as UnifiedRequest);
      assert.equal(res.status, 401, `${name} must fail closed with 401 for unauthenticated/missing user`);
    }
    for (const nonOwner of [stdUser, guestUser]) {
      const res = await handler(makeReq({ ...base, user: nonOwner }));
      assert.equal(res.status, 403, `${name} must reject ${nonOwner.role} with 403`);
    }
  }

  const authenticatedHandlers: Array<[string, (req: UnifiedRequest) => Promise<{ status: number }>, Partial<UnifiedRequest>]> = [
    ['handleEnqueueTask', handleEnqueueTask, { method: 'POST', body: { type: 'user_message', input: {} } }],
    ['handleDeleteQueueTask', handleDeleteQueueTask, { method: 'DELETE', params: { id: 'task-1' } }],
    ['handleCancelQueueExecution', handleCancelQueueExecution, { method: 'DELETE', params: { id: 'exec-1' } }],
    ['handleTriggerAgent', handleTriggerAgent, { method: 'POST', params: { agentId: 'profile-sync' }, body: {} }],
    ['handleQueueStream', handleQueueStream, { method: 'GET' }],
    ['handleQueueTaskStream', handleQueueTaskStream, { method: 'GET', params: { id: 'task-1' } }],
    ['handleGetSleepStatus', handleGetSleepStatus, { method: 'GET' }],
    ['handleActivityPing', handleActivityPing, { method: 'POST' }],
    ['handleGetSystemStatus', handleGetSystemStatus, { method: 'GET' }],
  ];

  for (const [name, handler, base] of authenticatedHandlers) {
    for (const unauth of unauthVariants) {
      const res = await handler({ ...unauth, ...base, user: unauth.user } as UnifiedRequest);
      assert.equal(res.status, 401, `${name} must fail closed with 401 for unauthenticated/missing user`);
    }
  }

  // Router guards enforce owner on execution confirmation, event-bus-status, and logging-config
  assert.equal((await routeRequest(makeReq({ method: 'POST', path: '/api/unified-queue/executions/exec-1', user: stdUser, body: {} }))).status, 403);
  assert.equal((await routeRequest(makeReq({ method: 'GET', path: '/api/event-bus-status', user: stdUser }))).status, 403);
  assert.equal((await routeRequest(makeReq({ method: 'GET', path: '/api/logging-config', user: stdUser }))).status, 403);

  // Activity ping blocks guests with 403 and ignores standard-user global sleep/trigger mutation
  assert.equal((await handleActivityPing(makeReq({ method: 'POST', user: guestUser }))).status, 403);
  const activeSleep = beginSleepSession({
    parentTaskId: 'sleep-parent-1',
    username: ownerUser.username,
    source: 'user',
    reason: 'test',
    stages: [{ id: 'dream', displayName: 'Dream', handler: 'agent.dreamer' }],
  });
  assert.ok(activeSleep);
  try {
    const stdPing = await handleActivityPing(makeReq({ method: 'POST', user: stdUser }));
    assert.equal(stdPing.status, 200);
    assert.equal(stdPing.data.ignored, true);
    assert.equal(readSleepStatusSnapshot(ownerUser.username, true).status, 'sleeping', 'standard user activity ping must not wake owner sleep session');
  } finally {
    wakeSleepSession('cleanup');
  }

  // System status succeeds for authenticated non-owner
  assert.equal((await handleGetSystemStatus(makeReq({ user: stdUser }))).status, 200);
});

test('POST /api/internal/work-coordinator/enqueue is strictly loopback-only even in shared exposure mode', async () => {
  const prevExposure = process.env.MH_EXPOSURE_MODE;
  process.env.MH_EXPOSURE_MODE = 'shared';
  const token = getWorkCoordinatorToken();
  assert.ok(token);

  const validBody = {
    type: 'generic',
    username: ownerUser.username,
    input: { note: 'loopback-ok' },
  };
  const authHeaders = { authorization: `Bearer ${token}` };

  try {
    const blockedHeaderCases: Array<[string, Record<string, string>]> = [
      ['non-loopback host', { ...authHeaders, host: 'tunnel.example.com' }],
      ['cloudflare connecting ip', { ...authHeaders, host: '127.0.0.1:4321', 'cf-connecting-ip': '203.0.113.10' }],
      ['non-loopback x-forwarded-for', { ...authHeaders, host: '127.0.0.1:4321', 'x-forwarded-for': '203.0.113.10' }],
      ['non-loopback x-forwarded-host', { ...authHeaders, host: '127.0.0.1:4321', 'x-forwarded-host': 'tunnel.example.com' }],
      ['forwarded header', { ...authHeaders, host: '127.0.0.1:4321', forwarded: 'for=203.0.113.10' }],
      ['non-loopback origin', { ...authHeaders, host: '127.0.0.1:4321', origin: 'https://tunnel.example.com' }],
    ];

    for (const [label, headers] of blockedHeaderCases) {
      const routed = await routeRequest({
        method: 'POST',
        path: '/api/internal/work-coordinator/enqueue',
        headers,
        body: validBody,
        user: { userId: '', username: '', role: 'guest', isAuthenticated: false },
      });
      assert.equal(routed.status, 403, `router must reject internal enqueue for ${label} in shared mode`);

      const direct = await handleSubmitCoordinatorWork(makeReq({
        method: 'POST',
        path: '/api/internal/work-coordinator/enqueue',
        headers,
        body: validBody,
      }));
      assert.equal(direct.status, 403, `handler must reject internal enqueue for ${label}`);
    }

    // Invalid payloads on loopback are rejected with 400
    for (const badBody of [
      null,
      [],
      { type: 'toString', username: ownerUser.username, input: {} },
      { type: 'constructor', username: ownerUser.username, input: {} },
      { type: 'generic', username: ownerUser.username, input: [] },
      { type: 'generic', username: ownerUser.username, input: {}, priority: 'urgent' },
      { type: 'generic', username: ownerUser.username, input: {}, maxAttempts: 0 },
    ]) {
      const res = await handleSubmitCoordinatorWork(makeReq({
        method: 'POST',
        path: '/api/internal/work-coordinator/enqueue',
        headers: { ...authHeaders, host: '127.0.0.1:4321' },
        body: badBody,
      }));
      assert.equal(res.status, 400, `Expected 400 for bad internal enqueue body=${JSON.stringify(badBody)}`);
    }

    // Valid loopback submission succeeds
    const ok = await routeRequest({
      method: 'POST',
      path: '/api/internal/work-coordinator/enqueue',
      headers: { ...authHeaders, host: '127.0.0.1:4321' },
      body: validBody,
      user: { userId: '', username: '', role: 'guest', isAuthenticated: false },
    });
    assert.equal(ok.status, 202);
    assert.ok(ok.data.task.id);
    getQueueManager().cancel(ok.data.task.id, 'test cleanup');
  } finally {
    if (prevExposure === undefined) delete process.env.MH_EXPOSURE_MODE;
    else process.env.MH_EXPOSURE_MODE = prevExposure;
  }
});

test('auth.ts audit entries redact live mh_session cookie tokens across register, login, guest, and logout', async () => {
  setAuditEnabled(true);
  const rawTokens: string[] = [];
  try {
    const reg = await handleRegister(makeReq({
      method: 'POST',
      path: '/api/auth/register',
      body: { username: 'audit-redact-user', password: 'secret-password-123' },
      user: { userId: '', username: '', role: 'guest', isAuthenticated: false },
    }));
    assert.equal(reg.status, 201);
    rawTokens.push(reg.data.sessionId);

    const login = await handleLogin(makeReq({
      method: 'POST',
      path: '/api/auth/login',
      body: { username: 'audit-redact-user', password: 'secret-password-123' },
      user: { userId: '', username: '', role: 'guest', isAuthenticated: false },
    }));
    assert.equal(login.status, 200);
    rawTokens.push(login.data.sessionId);

    const guest = await handleGuest(makeReq({
      method: 'POST',
      path: '/api/auth/guest',
      user: { userId: '', username: '', role: 'guest', isAuthenticated: false },
    }));
    assert.equal(guest.status, 200);
    rawTokens.push(guest.data.session.id);

    const logout = await handleLogout(makeReq({
      method: 'POST',
      path: '/api/auth/logout',
      body: { sessionId: login.data.sessionId },
      user: { userId: '', username: '', role: 'guest', isAuthenticated: false },
    }));
    assert.equal(logout.status, 200);

    const today = new Date().toISOString().slice(0, 10);
    const entries = queryAuditLog({ date: today }).entries;
    const authEvents = entries.filter(entry =>
      ['user_registered', 'user_logged_in', 'guest_session_created', 'user_logged_out'].includes(entry.event ?? ''),
    );
    assert.equal(authEvents.length, 4);
    const serialized = JSON.stringify(authEvents);
    for (const token of rawTokens) {
      assert.equal(serialized.includes(token), false, `Auth audit events must never record raw session token ${token}`);
    }
    for (const entry of authEvents) {
      assert.equal('sessionId' in (entry.details ?? {}), false, `${entry.event} must not emit raw details.sessionId`);
      assert.equal(typeof entry.details?.sessionIdPrefix, 'string');
      assert.equal(entry.details.sessionIdPrefix.length, 8);
    }
  } finally {
    setAuditEnabled(false);
    for (const token of rawTokens) deleteSession(token);
  }
});

test('GET /api/audit rejects path traversal dates with 400 and drops retired security=true branch', async () => {
  for (const badDate of ['../events/2026-01-01', '../../etc/passwd', '2026-01-01/..', '2026-1-1', 'today']) {
    const res = await handleGetAudit(makeReq({ query: { date: badDate } }));
    assert.equal(res.status, 400, `Expected 400 for date=${badDate}`);
  }

  const securityIgnored = await handleGetAudit(makeReq({ query: { security: 'true' } }));
  assert.equal(securityIgnored.status, 200);
  assert.equal('issues' in (securityIgnored.data ?? {}), false, 'retired security=true branch must be removed');
  assert.equal('warnings' in (securityIgnored.data ?? {}), false, 'retired security=true branch must be removed');
  assert.ok(Array.isArray(securityIgnored.data?.entries));
});

test('handleTriggerAgent and environment-training-trainer CLI block cross-user privilege escalation', async () => {
  // Invalid args types -> 400
  for (const badArgs of ['--full', 123, [123], ['--full\0bad']]) {
    const res = await handleTriggerAgent(makeReq({
      method: 'POST',
      params: { agentId: 'profile-sync' },
      body: { args: badArgs },
      user: ownerUser,
    }));
    assert.equal(res.status, 400, `Expected 400 for args=${JSON.stringify(badArgs)}`);
  }

  // Non-owners cannot pass --username / --user overrides -> 403
  for (const agentId of ['environment-training-trainer', 'profile-sync']) {
    for (const badArgs of [
      ['--username', ownerUser.username],
      [`--username=${ownerUser.username}`],
      ['--user', ownerUser.username],
      [`--user=${ownerUser.username}`],
    ]) {
      const res = await handleTriggerAgent(makeReq({
        method: 'POST',
        params: { agentId },
        body: { args: badArgs },
        user: stdUser,
      }));
      assert.equal(res.status, 403, `Non-owner ${agentId} with ${JSON.stringify(badArgs)} must return 403`);
    }
  }

  // Non-owners triggering owner-only environment-training-trainer -> 403 (even with valid or unknown flags)
  assert.equal((await handleTriggerAgent(makeReq({
    method: 'POST',
    params: { agentId: 'environment-training-trainer' },
    body: { args: ['--arbitrary-flag'] },
    user: stdUser,
  }))).status, 403);
  assert.equal((await handleTriggerAgent(makeReq({
    method: 'POST',
    params: { agentId: 'environment-training-trainer' },
    body: { args: ['--specialist', 'intent'] },
    user: stdUser,
  }))).status, 403);

  // Real CLI subprocess fails closed when MH_TRIGGER_USERNAME conflicts with --username/--user
  // and enforces owner-only authorization when invoked with locked non-owner MH_TRIGGER_USERNAME
  const cliPath = new URL('../../../../../brain/agents/environment-training-trainer/cli.ts', import.meta.url).pathname;
  const env: NodeJS.ProcessEnv = { ...process.env, MH_TRIGGER_USERNAME: stdUser.username };
  delete env.NODE_TEST_CONTEXT;

  const nonOwnerIntentRun = spawnSync(process.execPath, ['--import', 'tsx', cliPath, '--specialist', 'intent'], {
    env,
    encoding: 'utf8',
    timeout: 15_000,
  });
  assert.ifError(nonOwnerIntentRun.error);
  assert.notEqual(nonOwnerIntentRun.status, 0, 'CLI must reject locked non-owner MH_TRIGGER_USERNAME');
  assert.match(nonOwnerIntentRun.stderr, /requires an owner account/i);

  for (const args of [
    ['--username', ownerUser.username],
    [`--username=${ownerUser.username}`],
    ['--user', ownerUser.username],
    [`--user=${ownerUser.username}`],
  ]) {
    const child = spawnSync(process.execPath, ['--import', 'tsx', cliPath, ...args], {
      env,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.ifError(child.error);
    assert.notEqual(
      child.status,
      0,
      `CLI must exit non-zero when ${JSON.stringify(args)} differs from MH_TRIGGER_USERNAME`,
    );
    assert.match(child.stderr, /cannot override/i);
  }
});

test('locked AES-256 profile fails closed with 423 across queue, agent-config, sleep-status, monitor, audit, and trigger-manager', async () => {
  const lockedSession = createSession(encOwnerAccount.id, 'owner');
  unlockProfile(encRoot, 'enc-pass-123');
  const beforeTtsGeneration = getTTSQueueState(lockedOwnerUser.username).generation;
  lockProfile(encRoot);
  try {
    const lockedReq = (overrides: Partial<UnifiedRequest> = {}) => makeReq({
      user: lockedOwnerUser,
      sessionId: lockedSession.id,
      ...overrides,
    });

    // handleEnqueueTask returns 423 BEFORE advancing TTS turn state
    const enqueueRes = await handleEnqueueTask(lockedReq({
      method: 'POST',
      body: { type: 'user_message', input: { message: 'hello' } },
    }));
    assert.equal(enqueueRes.status, 423);
    unlockProfile(encRoot, 'enc-pass-123');
    assert.equal(getTTSQueueState(lockedOwnerUser.username).generation, beforeTtsGeneration, 'locked enqueue must not mutate TTS generation');
    lockProfile(encRoot);

    assert.equal((await handleDeleteQueueTask(lockedReq({ method: 'DELETE', params: { id: 'task-1' } }))).status, 423);
    assert.equal((await handleCancelQueueExecution(lockedReq({ method: 'DELETE', params: { id: 'exec-1' } }))).status, 423);
    assert.equal((await handleConfirmQueueCandidate(lockedReq({
      method: 'POST',
      params: { id: 'exec-1' },
      body: {
        action: 'confirm_person_candidate',
        confirmCandidate: true,
        resume: true,
        sessionId: 'robot-1',
        candidateFrame: 'frame-1',
      },
    }))).status, 423, 'handleConfirmQueueCandidate must return 423 cleanly without uncaught throw');
    assert.equal((await handleClearQueueTasks(lockedReq({ method: 'POST', body: {} }))).status, 423);
    assert.equal((await handleTriggerAgent(lockedReq({ method: 'POST', params: { agentId: 'profile-sync' }, body: {} }))).status, 423);
    assert.equal((await handleQueueControl(lockedReq({ method: 'POST', body: { action: 'pause' } }))).status, 423);
    assert.equal((await handleQueueStream(lockedReq())).status, 423);
    assert.equal((await handleQueueTaskStream(lockedReq({ params: { id: 'task-1' } }))).status, 423);

    // agent-config maps lock errors to 423 (never 400 or 500)
    assert.equal((await handleGetAgentConfig(lockedReq())).status, 423);
    assert.equal((await handleSetAgentConfig(lockedReq({ method: 'POST', body: { includePersonaSummary: false } }))).status, 423);

    // sleep-status returns 423 instead of falling back to system template
    assert.equal((await handleGetSleepStatus(lockedReq())).status, 423);

    // monitor & monitor-stream
    assert.equal((await handleGetMonitor(lockedReq())).status, 423);
    assert.equal((await handleSetMonitorAgentVariable(lockedReq({
      method: 'POST',
      body: { agent: 'environment-bridge', key: 'deliveryEnabled', value: true },
    }))).status, 423);
    assert.equal((await handleMonitorStream(lockedReq())).status, 423);

    // audit, trigger-manager, agent-catalog, agents, logging-config, event-bus, activity-ping
    assert.equal((await handleGetAudit(lockedReq())).status, 423);
    assert.equal((await handleGetAuditControl(lockedReq())).status, 423);
    assert.equal((await handleSetAuditControl(lockedReq({ method: 'POST', body: { enabled: true } }))).status, 423);
    assert.equal((await handleGetTriggerManager(lockedReq())).status, 423);
    assert.equal((await handlePatchTriggerManagerConfig(lockedReq({ method: 'PATCH', body: {} }))).status, 423);
    assert.equal((await handleTriggerManagerControl(lockedReq({ method: 'POST', body: { action: 'reload-config' } }))).status, 423);
    assert.equal((await handleAgentCatalogControl(lockedReq({ method: 'POST', body: { action: 'register', agentId: 'organizer' } }))).status, 423);
    assert.equal((await handleAgentsControl(lockedReq({ method: 'POST', body: { action: 'restart-core' } }))).status, 423);
    assert.equal((await handleRunAgent(lockedReq({ method: 'POST', body: { agent: 'organizer' } }))).status, 423);
    assert.equal((await handleGetLoggingConfig(lockedReq())).status, 423);
    assert.equal((await handleSetLoggingConfig(lockedReq({ method: 'POST', body: { level: 'info' } }))).status, 423);
    assert.equal((await handleGetEventBusStatus(lockedReq())).status, 423);
    assert.equal((await handlePostEventBusStatus(lockedReq({ method: 'POST', body: { action: 'stop' } }))).status, 423);
    assert.equal((await handleActivityPing(lockedReq({ method: 'POST' }))).status, 423);
  } finally {
    deleteSession(lockedSession.id);
  }
});

interface FakeWatcher extends EventEmitter {
  target: string;
  closed: boolean;
  throwOnClose?: boolean;
  notify: (eventType: string, filename: string | null) => void;
  close: () => void;
}

function mockFsWatch(t: { mock: { method: typeof import('node:test').mock.method } }) {
  const watchers: FakeWatcher[] = [];
  const spy = t.mock.method(fs, 'watch', ((
    target: fs.PathLike,
    optionsOrListener?: unknown,
    maybeListener?: (eventType: string, filename: string | null) => void,
  ) => {
    const listener = typeof optionsOrListener === 'function'
      ? (optionsOrListener as (eventType: string, filename: string | null) => void)
      : maybeListener;
    const watcher = Object.assign(new EventEmitter(), {
      target: String(target),
      closed: false,
      throwOnClose: false,
      notify(eventType: string, filename: string | null) {
        if (!this.closed) listener?.(eventType, filename);
      },
      close() {
        this.closed = true;
        if (this.throwOnClose) throw new Error('simulated close error');
      },
    }) as FakeWatcher;
    watchers.push(watcher);
    return watcher as unknown as fs.FSWatcher;
  }) as typeof fs.watch);
  return { watchers, spy };
}

test('/api/queue-stream isolates non-owners, streams live sleepStatus changes, revokes on logout/lock, and cleans up on pre-aborted signal', async (t) => {
  const system = getQueueSystem();
  const manager = getQueueManager();
  const controller = getModeController();
  const { watchers, spy: watchSpy } = mockFsWatch(t);

  // Create an owner task and verify dead lock files do not leak sleep status across users
  const futureNotBefore = new Date(Date.now() + 60_000).toISOString();
  const ownerTask = manager.enqueue({
    type: 'generic',
    handler: 'fixture.owner',
    username: ownerUser.username,
    notBefore: futureNotBefore,
    input: { secret: 'owner-only' },
  });
  const stdTask = manager.enqueue({
    type: 'generic',
    handler: 'fixture.std',
    username: stdUser.username,
    notBefore: futureNotBefore,
    input: { note: 'std-own' },
  });
  const dreamLock = acquireLock('agent-dreamer');
  const ownerSession = createSession(ownerAccount.id, 'owner');
  const stdSession = createSession(stdAccount.id, 'standard');

  try {
    // Dead agent-dreamer lock must not report dreaming
    assert.equal(readSleepStatusSnapshot(stdUser.username, false).status, 'awake');

    // Non-owner /api/queue-stream hides activeOperator, resourceCapacity, triggerManager, and owner tasks/stats
    const stdAbort = new AbortController();
    const stdRes = await handleQueueStream(makeReq({
      user: stdUser,
      sessionId: stdSession.id,
      signal: stdAbort.signal,
    }));
    assert.equal(stdRes.status, 200);
    assert.equal(stdRes.headers?.['Cache-Control'], 'no-store');
    const stdIter = stdRes.stream![Symbol.asyncIterator]();
    const stdInitial = parseSseData((await stdIter.next()).value);
    assert.equal('activeOperator' in stdInitial.snapshot, false, 'non-owner must not see owner activeOperator');
    assert.equal('activeOperatorError' in stdInitial.snapshot, false);
    assert.equal('resourceCapacity' in stdInitial.snapshot, false, 'non-owner must not see global resourceCapacity');
    assert.equal(stdInitial.snapshot.triggerManager, undefined);
    assert.equal(stdInitial.snapshot.tasks.some((task: any) => task.id === ownerTask.id), false);
    assert.equal(stdInitial.snapshot.tasks.some((task: any) => task.id === stdTask.id), true);
    assert.equal(stdInitial.snapshot.stats.totalQueued, 1, 'non-owner stats must only count visible tasks');
    assert.ok(stdInitial.snapshot.sleepStatus, 'queue-stream snapshot must embed sleepStatus');
    assert.equal(stdInitial.snapshot.sleepStatus.status, 'awake');

    // Force watcher.close() to throw to verify independent teardown still releases listeners
    for (const w of watchers) w.throwOnClose = true;

    // Mid-stream revocation on logout closes stream cleanly with one terminal error frame
    deleteSession(stdSession.id);
    const revokedNext = stdIter.next();
    system.emit('queue', { type: 'task_started', taskId: stdTask.id, timestamp: new Date().toISOString() });
    const revokedFrame = parseSseData((await revokedNext).value);
    assert.equal(revokedFrame.type, 'error');
    assert.match(revokedFrame.error, /Session expired or revoked/i);
    assert.equal((await stdIter.next()).done, true);
    assert.ok(watchers.every(w => w.closed), 'watchers must be closed even when close throws');
    stdAbort.abort();

    // Non-owner active operator projection filters out owner tasks, episodes, runtime, and config
    const stdOperatorStatus = await readActiveOperatorStatus(stdUser.username, false);
    assert.equal('configuration' in stdOperatorStatus, false);
    assert.equal(stdOperatorStatus.robotOperator.runtime, null);
    assert.deepEqual(stdOperatorStatus.robotOperator.episodes, []);
    assert.equal(stdOperatorStatus.queue.tasks.some((task: any) => task.id === ownerTask.id), false);

    // Owner /api/queue-stream embeds sleepStatus AND pushes immediate sleep-state updates on SLEEP_RUNTIME_FILE writes
    const watchersBeforeOwner = watchers.length;
    const ownerAbort = new AbortController();
    const ownerRes = await handleQueueStream(makeReq({
      user: ownerUser,
      sessionId: ownerSession.id,
      signal: ownerAbort.signal,
    }));
    assert.equal(ownerRes.status, 200);
    assert.equal(ownerRes.headers?.['Cache-Control'], 'no-store');
    const ownerIter = ownerRes.stream![Symbol.asyncIterator]();
    const ownerInitial = parseSseData((await ownerIter.next()).value);
    assert.ok(ownerInitial.snapshot.sleepStatus);
    assert.equal(ownerInitial.snapshot.sleepStatus.status, 'awake');
    assert.equal(ownerInitial.snapshot.sleepStatus.phase, 'awake');
    assert.equal(typeof ownerInitial.snapshot.sleepStatus.config?.enabled, 'boolean');
    assert.equal(typeof ownerInitial.snapshot.sleepStatus.config?.window?.start, 'string');
    assert.equal(typeof ownerInitial.snapshot.sleepStatus.config?.window?.end, 'string');
    assert.equal(typeof ownerInitial.snapshot.sleepStatus.config?.minIdleMins, 'number');
    assert.equal(ownerInitial.snapshot.sleepStatus.currentSession, null);
    assert.ok(Array.isArray(ownerInitial.snapshot.sleepStatus.recentSessions));
    assert.ok(Array.isArray(ownerInitial.snapshot.sleepStatus.configuredStages));
    assert.equal(typeof ownerInitial.snapshot.sleepStatus.lastChecked, 'string');
    assert.ok(ownerInitial.snapshot.activeOperator);

    const sleepWatcher = watchers.slice(watchersBeforeOwner).find(
      w => w.target === path.dirname(process.env.MH_SLEEP_RUNTIME_FILE!),
    );
    assert.ok(sleepWatcher, 'queue-stream must watch SLEEP_RUNTIME_FILE directory');

    const sleepUpdatePromise = ownerIter.next();
    const sleepSession = beginSleepSession({
      parentTaskId: 'sleep-live-1',
      username: ownerUser.username,
      source: 'user',
      reason: 'live-stream-check',
      stages: [{ id: 'dream', displayName: 'Dream', handler: 'agent.dreamer' }],
    });
    assert.ok(sleepSession);
    updateSleepStage(sleepSession.id, 'dream', { state: 'running' });
    sleepWatcher.notify('rename', path.basename(process.env.MH_SLEEP_RUNTIME_FILE!));

    const sleepFrame = parseSseData((await sleepUpdatePromise).value);
    assert.equal(sleepFrame.type, 'sleep-state');
    assert.ok(sleepFrame.snapshot.sleepStatus);
    assert.equal(sleepFrame.snapshot.sleepStatus.status, 'dreaming');

    wakeSleepSession('done');
    ownerAbort.abort();
    await ownerIter.return?.();
    assert.equal(sleepWatcher.closed, true);

    // Mid-stream AES-256 profile lock revokes an open queue stream
    unlockProfile(encRoot, 'enc-pass-123');
    const encSession = createSession(encOwnerAccount.id, 'owner');
    const encAbort = new AbortController();
    try {
      const encRes = await handleQueueStream(makeReq({
        user: lockedOwnerUser,
        sessionId: encSession.id,
        signal: encAbort.signal,
      }));
      assert.equal(encRes.status, 200);
      const encIter = encRes.stream![Symbol.asyncIterator]();
      await encIter.next(); // initial snapshot
      lockProfile(encRoot);
      const lockedUpdate = encIter.next();
      system.emit('queue', { type: 'task_started', taskId: ownerTask.id, timestamp: new Date().toISOString() });
      const lockedFrame = parseSseData((await lockedUpdate).value);
      assert.equal(lockedFrame.type, 'error');
      assert.match(lockedFrame.error, /locked/i);
      assert.equal((await encIter.next()).done, true);
    } finally {
      encAbort.abort();
      lockProfile(encRoot);
      deleteSession(encSession.id);
    }

    // Pre-aborted signal leaks zero listeners and zero watchers
    const queueBefore = system.listenerCount('queue');
    const triggersBefore = system.triggers.listenerCount('stateChange');
    const modeBefore = controller.listenerCount('modeChanged');
    const watchCallsBefore = watchSpy.mock.callCount();
    const aborted = new AbortController();
    aborted.abort();
    const preAborted = await handleQueueStream(makeReq({
      user: ownerUser,
      sessionId: ownerSession.id,
      signal: aborted.signal,
    }));
    assert.equal(preAborted.status, 200);
    assert.equal((await preAborted.stream![Symbol.asyncIterator]().next()).done, true);
    assert.equal(system.listenerCount('queue'), queueBefore);
    assert.equal(system.triggers.listenerCount('stateChange'), triggersBefore);
    assert.equal(controller.listenerCount('modeChanged'), modeBefore);
    assert.equal(watchSpy.mock.callCount(), watchCallsBefore);

    // handleQueueTaskStream validates session, revokes mid-stream on logout, and cleans up on pre-aborted signal
    assert.equal((await handleQueueTaskStream(makeReq({
      user: ownerUser,
      sessionId: 'nonexistent-session-id',
      params: { id: ownerTask.id },
    }))).status, 401);
    const taskStreamPreAborted = await handleQueueTaskStream(makeReq({
      user: ownerUser,
      sessionId: ownerSession.id,
      params: { id: ownerTask.id },
      signal: aborted.signal,
    }));
    assert.equal(taskStreamPreAborted.status, 200);
    assert.equal(taskStreamPreAborted.headers?.['Cache-Control'], 'no-store');
    assert.equal((await taskStreamPreAborted.stream![Symbol.asyncIterator]().next()).done, true);

    const taskStreamSession = createSession(ownerAccount.id, 'owner');
    const taskStreamAbort = new AbortController();
    const liveTask = manager.enqueue({
      type: 'generic',
      handler: 'fixture.owner.stream',
      username: ownerUser.username,
      notBefore: new Date(Date.now() + 60_000).toISOString(),
      input: {},
    });
    try {
      const taskStreamRes = await handleQueueTaskStream(makeReq({
        user: ownerUser,
        sessionId: taskStreamSession.id,
        params: { id: liveTask.id },
        signal: taskStreamAbort.signal,
      }));
      assert.equal(taskStreamRes.status, 200);
      assert.equal(taskStreamRes.headers?.['Cache-Control'], 'no-store');
      const taskIter = taskStreamRes.stream![Symbol.asyncIterator]();
      assert.equal(parseSseData((await taskIter.next()).value).type, 'queued');
      deleteSession(taskStreamSession.id);
      const taskRevokedNext = taskIter.next();
      manager.appendOutput(liveTask.id, 'data: {"type":"chunk","text":"secret"}\n\n');
      const taskRevokedFrame = parseSseData((await taskRevokedNext).value);
      assert.equal(taskRevokedFrame.type, 'error');
      assert.match(taskRevokedFrame.error, /Session expired or revoked/i);
      assert.equal((await taskIter.next()).done, true);
    } finally {
      taskStreamAbort.abort();
      deleteSession(taskStreamSession.id);
      manager.cancel(liveTask.id, 'cleanup');
    }
  } finally {
    watchSpy.mock.restore();
    dreamLock.release();
    deleteSession(ownerSession.id);
    deleteSession(stdSession.id);
    manager.cancel(ownerTask.id, 'cleanup');
    manager.cancel(stdTask.id, 'cleanup');
  }
});

test('monitor-stream requires valid owner session, revokes mid-stream, and leaks zero watchers on pre-aborted signal', async (t) => {
  const ownerSession = createSession(ownerAccount.id, 'owner');
  const stdSession = createSession(stdAccount.id, 'standard');
  const { watchers, spy: watchSpy } = mockFsWatch(t);
  try {
    // Missing or invalid/mismatched session -> 401
    assert.equal((await handleMonitorStream(makeReq({ user: ownerUser }))).status, 401);
    assert.equal((await handleMonitorStream(makeReq({ user: ownerUser, sessionId: 'revoked-session' }))).status, 401);
    assert.equal((await handleMonitorStream(makeReq({ user: ownerUser, sessionId: stdSession.id }))).status, 401);

    // Pre-aborted signal leaks ZERO fs.watch watchers
    const preAborted = new AbortController();
    preAborted.abort();
    const abortedRes = await handleMonitorStream(makeReq({
      user: ownerUser,
      sessionId: ownerSession.id,
      signal: preAborted.signal,
    }));
    assert.equal(abortedRes.status, 200);
    assert.equal(abortedRes.headers?.['Cache-Control'], 'no-store');
    assert.equal((await abortedRes.stream![Symbol.asyncIterator]().next()).done, true);
    assert.equal(watchSpy.mock.callCount(), 0, 'pre-aborted monitor stream must open zero watchers');

    // Mid-stream session revocation closes stream cleanly on next snapshot/event and closes all watchers
    const abort = new AbortController();
    const res = await handleMonitorStream(makeReq({
      user: ownerUser,
      sessionId: ownerSession.id,
      signal: abort.signal,
    }));
    assert.equal(res.status, 200);
    assert.equal(res.headers?.['Cache-Control'], 'no-store');
    const iter = res.stream![Symbol.asyncIterator]();
    assert.equal(parseSseData((await iter.next()).value).type, 'connected');
    assert.equal(parseSseData((await iter.next()).value).type, 'snapshot');
    assert.ok(watchers.length > 0);
    watchers[0].throwOnClose = true;

    deleteSession(ownerSession.id);
    const nextFrame = iter.next();
    const tempTask = getQueueManager().enqueue({
      type: 'generic',
      handler: 'fixture.monitor',
      username: ownerUser.username,
      input: {},
    });
    const revoked = parseSseData((await nextFrame).value);
    assert.equal(revoked.type, 'error');
    assert.match(revoked.error, /Session expired or revoked/i);
    assert.equal((await iter.next()).done, true);
    assert.ok(watchers.every(w => w.closed), 'every monitor watcher must be closed on revocation even if one close throws');
    getQueueManager().cancel(tempTask.id, 'cleanup');
    abort.abort();
  } finally {
    watchSpy.mock.restore();
    deleteSession(ownerSession.id);
    deleteSession(stdSession.id);
  }
});

test('input validation, prototype-key rejection, error sanitization, and retired routes/actions hold', async () => {
  // Prototype-key bypass blocked in unified-queue
  for (const badBody of [
    { type: 'toString', input: {} },
    { type: 'constructor', input: {} },
    { type: '__proto__', input: {} },
    { type: 'user_message', input: [] },
    { type: 'generic', input: {}, priority: 'super-high' },
    { type: 'generic', input: {}, deadline: 'not-a-date' },
    { type: 'generic', input: {}, notBefore: 'not-a-date' },
    { type: 'generic', input: {}, cognitiveMode: 'invalid-mode' },
    { type: 'generic', input: {}, idempotencyKey: '   ' },
  ]) {
    const res = await handleEnqueueTask(makeReq({ method: 'POST', body: badBody }));
    assert.equal(res.status, 400, `Expected 400 for enqueue body=${JSON.stringify(badBody)}`);
  }

  // audit-control rejects invalid types/ranges
  for (const badBody of [
    {},
    { enabled: 'true' },
    { purgeOld: 'yes' },
    { retentionDays: 0 },
    { retentionDays: -5 },
    { retentionDays: 1.5 },
    { retentionDays: Infinity },
    { retentionDays: NaN },
    { retentionDays: 9999 },
    { retentionDays: '7' },
  ]) {
    const res = await handleSetAuditControl(makeReq({ method: 'POST', body: badBody }));
    assert.equal(res.status, 400, `Expected 400 for audit-control body=${JSON.stringify(badBody)}`);
  }

  // logging-config rejects invalid levels/retentionDays/types
  for (const badBody of [
    {},
    { level: 'verbose' },
    { level: 123 },
    { levels: [] },
    { levels: { mod: 'verbose' } },
    { levels: { constructor: 'info' } },
    { audit: [] },
    { audit: { enabled: 'yes' } },
    { audit: { retentionDays: 0 } },
    { audit: { retentionDays: Infinity } },
    { audit: { retentionDays: NaN } },
  ]) {
    const res = await handleSetLoggingConfig(makeReq({ method: 'POST', body: badBody }));
    assert.equal(res.status, 400, `Expected 400 for logging-config body=${JSON.stringify(badBody)}`);
  }

  // agent.ts rejects invalid agent/args and retired stop-all
  for (const badBody of [{}, { agent: '' }, { agent: 123 }, { agent: 'organizer', args: 'not-array' }, { agent: 'organizer', args: [1] }]) {
    const res = await handleRunAgent(makeReq({ method: 'POST', body: badBody }));
    assert.equal(res.status, 400, `Expected 400 for run-agent body=${JSON.stringify(badBody)}`);
  }
  assert.equal((await handleAgentsControl(makeReq({ method: 'POST', body: { action: 'stop-all' } }))).status, 400);

  // unified-queue control rejects retired start/stop actions
  for (const retiredAction of ['start', 'stop']) {
    assert.equal((await handleQueueControl(makeReq({ method: 'POST', body: { action: retiredAction } }))).status, 400);
  }

  // monitor.ts rejects retired view=agent and view=logs
  for (const retiredView of ['agent', 'logs']) {
    assert.equal((await handleGetMonitor(makeReq({ query: { view: retiredView } }))).status, 400);
  }

  // Retired routes return 404 via router
  for (const retiredPath of ['/api/agent-catalog', '/api/unified-queue', '/api/unified-queue/tasks/task-1']) {
    const res = await routeRequest(makeReq({ method: 'GET', path: retiredPath }));
    assert.equal(res.status, 404, `Retired GET ${retiredPath} must return 404`);
  }

  // Sanitized 500 errors never leak host paths or stack details
  const auditFile = path.join(root, 'logs', 'audit', '2026-11-05.ndjson');
  fs.writeFileSync(auditFile, '{corrupt-json}\n');
  const auditErr = await handleGetAudit(makeReq({ query: { date: '2026-11-05' } }));
  assert.equal(auditErr.status, 500);
  assert.equal(auditErr.error?.includes(root), false, '500 error must not leak host path');
  assert.equal(auditErr.error, 'Failed to read audit log');
});
