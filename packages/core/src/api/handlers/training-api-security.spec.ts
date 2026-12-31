import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-training-api-security-'));
process.env.METAHUMAN_ROOT = root;

// Seed minimal system training config so config/models/automation/dataset handlers work against isolated root.
fs.mkdirSync(path.join(root, 'etc'), { recursive: true });
fs.copyFileSync(
  new URL('../../../../../etc/training.json', import.meta.url),
  path.join(root, 'etc', 'training.json'),
);
fs.writeFileSync(
  path.join(root, 'etc', 'models.json'),
  JSON.stringify({ version: '1.0.0', defaults: {}, models: {} }),
);

const { setAuditEnabled, queryAuditLog } = await import('../../system/audit.js');
const { eventBus } = await import('../../infrastructure/event-bus/client.js');
eventBus.disconnect();
setAuditEnabled(true);

const { createUser, updateUserMetadata } = await import('../../auth/users.js');
const { createSession, deleteSession } = await import('../../auth/sessions.js');
const { initializeEncryption, lockProfile, unlockProfile } = await import('../../security/encryption.js');
const { getProfilePaths } = await import('../../storage/path-builder.js');
const { openExecutionStore } = await import('../../durable-execution/storage.js');
const { storageClient } = await import('../../storage/storage-client.js');
const { routeRequest, listRoutes } = await import('../router.js');
const { handleTriggerAgent } = await import('./unified-queue.js');

const trainingHandlers = await import('./training.js');
const {
  handleGetTrainingConfig,
  handleUpdateTrainingConfig,
  handleGetTrainingData,
  handleUpdateTrainingData,
  handleLaunchTraining,
  handleCancelTraining,
} = trainingHandlers;
const {
  handleGetAutomaticTraining,
  handleUpdateAutomaticTraining,
} = await import('./training-automation.js');
const { handleGetTrainingConsoleLogs } = await import('./training-console-logs.js');
const { handleGetTrainingDatasetStats } = await import('./training-dataset-stats.js');
const {
  handleGetTrainingHistory,
  handleReviewTrainingCandidate,
} = await import('./training-history.js');
const { handleGetTrainingLogs } = await import('./training-logs.js');
const { handleGetTrainingModels } = await import('./training-models.js');
const { handleGetTrainingRunning } = await import('./training-running.js');
const { handleGetTrainingStatus } = await import('./training-status.js');
const { handleGetRunpodConfig } = await import('./runpod-config.js');
const { handleValidateRunpodKey } = await import('./runpod-validate.js');
const {
  handleGetEnvironmentTraining,
  handleReviewEnvironmentTraining,
} = await import('./environment-training.js');
const {
  handleTrainingStream,
  streamTrainingUpdates,
} = await import('./training-stream.js');

import type { UnifiedRequest, UnifiedUser } from '../types.js';

after(() => {
  eventBus.disconnect();
  fs.rmSync(root, { recursive: true, force: true });
});

const ownerAccount = createUser('train-sec-owner', 'owner-pass-123', 'owner');
const stdAccount = createUser('train-sec-std', 'std-pass-123', 'standard');
const guestAccount = createUser('guest', '', 'guest');

const ownerRoot = path.join(root, 'profiles', ownerAccount.username);
fs.mkdirSync(ownerRoot, { recursive: true });
updateUserMetadata(ownerAccount.id, {
  profileStorage: {
    path: ownerRoot,
    type: 'encrypted',
    encryption: { type: 'aes256', useLoginPassword: true },
  },
});
initializeEncryption(ownerRoot, 'owner-pass-123');

async function withLockedOwner<T>(fn: () => Promise<T>): Promise<T> {
  lockProfile(ownerRoot);
  try {
    return await fn();
  } finally {
    unlockProfile(ownerRoot, 'owner-pass-123');
  }
}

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
const anonRoleUser = {
  userId: 'anon-id',
  username: 'train-sec-owner',
  role: 'anonymous',
  isAuthenticated: true,
} as unknown as UnifiedUser;
const blankUsernameUser: UnifiedUser = {
  userId: ownerAccount.id,
  username: '   ',
  role: 'owner',
  isAuthenticated: true,
};
const anonymousUsernameUser: UnifiedUser = {
  userId: ownerAccount.id,
  username: 'anonymous',
  role: 'owner',
  isAuthenticated: true,
};

function makeReq(
  method: UnifiedRequest['method'],
  routePath: string,
  user: UnifiedUser,
  options: {
    body?: unknown;
    query?: Record<string, string>;
    params?: Record<string, string>;
    sessionId?: string;
    signal?: AbortSignal;
  } = {},
): UnifiedRequest {
  return {
    method,
    path: routePath,
    user,
    body: options.body,
    query: options.query,
    params: options.params,
    sessionId: options.sessionId,
    signal: options.signal,
  };
}

function readTodayAuditEvents(eventName: string, actor: string) {
  const today = new Date().toISOString().slice(0, 10);
  return queryAuditLog({
    date: today,
    limit: 200,
    match: entry => entry.event === eventName && entry.actor === actor,
  }).entries;
}

function parseSseData(frame: string): any {
  assert.ok(frame.startsWith('data: '), `Expected SSE data frame, got: ${JSON.stringify(frame)}`);
  return JSON.parse(frame.slice('data: '.length).trim());
}

test('all training, RunPod, environment-training, and stream handlers enforce 401/403/423 + Cache-Control: no-store', async () => {
  const revokedSession = createSession(ownerAccount.id, 'owner');
  deleteSession(revokedSession.id);

  const handlers: Array<{
    label: string;
    call: (user: UnifiedUser, sessionId?: string) => Promise<{ status: number; headers?: Record<string, string> }>;
  }> = [
    { label: 'GET /api/training-config', call: (u, s) => handleGetTrainingConfig(makeReq('GET', '/api/training-config', u, { sessionId: s })) },
    { label: 'POST /api/training-config', call: (u, s) => handleUpdateTrainingConfig(makeReq('POST', '/api/training-config', u, { body: { num_train_epochs: 1 }, sessionId: s })) },
    { label: 'GET /api/training-data', call: (u, s) => handleGetTrainingData(makeReq('GET', '/api/training-data', u, { sessionId: s })) },
    { label: 'POST /api/training-data', call: (u, s) => handleUpdateTrainingData(makeReq('POST', '/api/training-data', u, { body: { includePersona: true }, sessionId: s })) },
    { label: 'POST /api/training/launch', call: (u, s) => handleLaunchTraining(makeReq('POST', '/api/training/launch', u, { body: {}, sessionId: s })) },
    { label: 'POST /api/training/cancel', call: (u, s) => handleCancelTraining(makeReq('POST', '/api/training/cancel', u, { sessionId: s })) },
    { label: 'GET /api/training/automatic', call: (u, s) => handleGetAutomaticTraining(makeReq('GET', '/api/training/automatic', u, { sessionId: s })) },
    { label: 'POST /api/training/automatic', call: (u, s) => handleUpdateAutomaticTraining(makeReq('POST', '/api/training/automatic', u, { body: { enabled: false }, sessionId: s })) },
    { label: 'GET /api/training/console-logs', call: (u, s) => handleGetTrainingConsoleLogs(makeReq('GET', '/api/training/console-logs', u, { sessionId: s })) },
    { label: 'GET /api/training/dataset-stats', call: (u, s) => handleGetTrainingDatasetStats(makeReq('GET', '/api/training/dataset-stats', u, { sessionId: s })) },
    { label: 'GET /api/training/history', call: (u, s) => handleGetTrainingHistory(makeReq('GET', '/api/training/history', u, { sessionId: s })) },
    { label: 'POST /api/training/history', call: (u, s) => handleReviewTrainingCandidate(makeReq('POST', '/api/training/history', u, { body: { action: 'prepare', runLabel: '2026-09-09T01-02-03-000Z' }, sessionId: s })) },
    { label: 'GET /api/training/logs', call: (u, s) => handleGetTrainingLogs(makeReq('GET', '/api/training/logs', u, { sessionId: s })) },
    { label: 'GET /api/training-models', call: (u, s) => handleGetTrainingModels(makeReq('GET', '/api/training-models', u, { sessionId: s })) },
    { label: 'GET /api/training/running', call: (u, s) => handleGetTrainingRunning(makeReq('GET', '/api/training/running', u, { sessionId: s })) },
    { label: 'GET /api/training/status', call: (u, s) => handleGetTrainingStatus(makeReq('GET', '/api/training/status', u, { sessionId: s })) },
    { label: 'GET /api/runpod/config', call: (u, s) => handleGetRunpodConfig(makeReq('GET', '/api/runpod/config', u, { sessionId: s })) },
    { label: 'POST /api/runpod/validate', call: (u, s) => handleValidateRunpodKey(makeReq('POST', '/api/runpod/validate', u, { body: { apiKey: '' }, sessionId: s })) },
    { label: 'GET /api/environment-training', call: (u, s) => handleGetEnvironmentTraining(makeReq('GET', '/api/environment-training', u, { sessionId: s })) },
    { label: 'POST /api/environment-training/review', call: (u, s) => handleReviewEnvironmentTraining(makeReq('POST', '/api/environment-training/review', u, { body: { bank: 'decision', id: 'a'.repeat(32), decision: 'accept', reason: 'ok' }, sessionId: s })) },
    { label: 'GET /api/training/stream', call: (u, s) => handleTrainingStream(makeReq('GET', '/api/training/stream', u, { sessionId: s })) },
  ];

  for (const entry of handlers) {
    for (const [tag, user, sessionId] of [
      ['unauth', unauthUser, undefined],
      ['anon-role', anonRoleUser, undefined],
      ['blank-username', blankUsernameUser, undefined],
      ['anonymous-username', anonymousUsernameUser, undefined],
      ['revoked-session', ownerUser, revokedSession.id],
    ] as const) {
      const res = await entry.call(user, sessionId);
      assert.equal(res.status, 401, `${entry.label} (${tag}) must return 401`);
      assert.equal(res.headers?.['Cache-Control'], 'no-store', `${entry.label} (${tag}) must set Cache-Control: no-store`);
    }

    for (const [tag, user] of [
      ['guest', guestUser],
      ['standard', stdUser],
    ] as const) {
      const res = await entry.call(user);
      assert.equal(res.status, 403, `${entry.label} (${tag}) must return 403`);
      assert.equal(res.headers?.['Cache-Control'], 'no-store', `${entry.label} (${tag}) must set Cache-Control: no-store`);
    }
  }

  await withLockedOwner(async () => {
    for (const entry of handlers) {
      const lockedRes = await entry.call(ownerUser);
      assert.equal(lockedRes.status, 423, `${entry.label} (locked AES-256 profile) must return 423`);
      assert.equal(lockedRes.headers?.['Cache-Control'], 'no-store', `${entry.label} (locked) must set Cache-Control: no-store`);
    }
  });
});

test('router enforces owner guards on hardened routes, removes non-owner environment-training-trainer bypass, and retires dead routes', async () => {
  for (const [method, endpoint] of [
    ['GET', '/api/training-data'],
    ['GET', '/api/training/dataset-stats'],
    ['GET', '/api/environment-training'],
    ['POST', '/api/environment-training/review'],
    ['GET', '/api/training/stream'],
  ] as const) {
    assert.equal((await routeRequest(makeReq(method, endpoint, unauthUser, { body: {} }))).status, 401, `${method} ${endpoint} unauth`);
    assert.equal((await routeRequest(makeReq(method, endpoint, guestUser, { body: {} }))).status, 403, `${method} ${endpoint} guest`);
    assert.equal((await routeRequest(makeReq(method, endpoint, stdUser, { body: {} }))).status, 403, `${method} ${endpoint} standard`);
  }

  // Unified queue trigger must refuse standard & guest accounts for environment-training-trainer
  assert.equal(
    (await handleTriggerAgent(makeReq('POST', '/api/unified-queue/trigger/environment-training-trainer', stdUser, {
      params: { agentId: 'environment-training-trainer' },
      body: {},
    }))).status,
    403,
  );
  assert.equal(
    (await handleTriggerAgent(makeReq('POST', '/api/unified-queue/trigger/environment-training-trainer', guestUser, {
      params: { agentId: 'environment-training-trainer' },
      body: {},
    }))).status,
    403,
  );

  // Retired routes & files are completely removed
  assert.equal(fs.existsSync(new URL('./ollama-loras.ts', import.meta.url)), false);
  assert.equal(fs.existsSync(new URL('./training-log-file.ts', import.meta.url)), false);
  assert.equal('handleGetTrainingOperation' in trainingHandlers, false);
  for (const [method, endpoint] of [
    ['GET', '/api/training/op-1'],
    ['GET', '/api/training/log-file'],
    ['GET', '/api/ollama/loras'],
    ['PUT', '/api/ollama/loras'],
  ] as const) {
    assert.equal((await routeRequest(makeReq(method, endpoint, ownerUser, { body: {} }))).status, 404, `${method} ${endpoint} must be 404`);
  }
  const patterns = listRoutes().map(r => r.pattern);
  assert.equal(patterns.includes('/api/ollama/loras'), false);
  assert.equal(patterns.includes('/api/training/log-file'), false);
  assert.equal(patterns.some(p => p.includes('/api/training/(?<id>')), false);
  assert.equal(patterns.includes('/api/training/stream'), true);
});

test('handleCancelTraining refuses unauthenticated, blank-username, and non-owner calls before touching tracked PIDs', async () => {
  const runDir = path.join(root, 'logs', 'run');
  fs.mkdirSync(runDir, { recursive: true });
  const pidFile = path.join(runDir, 'full-cycle-local.pid');
  const sentinel = JSON.stringify({
    name: 'full-cycle-local',
    pid: 999999,
    username: ownerUser.username,
    runLabel: '2026-09-09T01-02-03-000Z',
    logFile: 'full-cycle-local-2026-09-09T01-02-03-000Z.log',
  }) + '\n';
  fs.writeFileSync(pidFile, sentinel);

  try {
    for (const [user, expectedStatus] of [
      [unauthUser, 401],
      [blankUsernameUser, 401],
      [guestUser, 403],
      [stdUser, 403],
    ] as const) {
      const res = await handleCancelTraining(makeReq('POST', '/api/training/cancel', user));
      assert.equal(res.status, expectedStatus);
      assert.equal(res.headers?.['Cache-Control'], 'no-store');
      // Because auth failed before stopTrainingProcesses(), the PID receipt was not inspected or finalized.
      assert.equal(fs.readFileSync(pidFile, 'utf8'), sentinel);
    }
    await withLockedOwner(async () => {
      const res = await handleCancelTraining(makeReq('POST', '/api/training/cancel', ownerUser));
      assert.equal(res.status, 423);
      assert.equal(res.headers?.['Cache-Control'], 'no-store');
      assert.equal(fs.readFileSync(pidFile, 'utf8'), sentinel);
    });
  } finally {
    fs.rmSync(pidFile, { force: true });
  }

  const noneRunning = await handleCancelTraining(makeReq('POST', '/api/training/cancel', ownerUser));
  assert.equal(noneRunning.status, 404);
  assert.equal(noneRunning.headers?.['Cache-Control'], 'no-store');
});

test('environment-training blocks direct guest/standard escalation, isolates cross-profile executions, and audits reviews', async () => {
  const store = openExecutionStore(ownerUser.username);
  const definition = {
    graphId: 'env-fixture',
    graphHash: 'fixture-hash',
    runtimeVersion: 'fixture',
    checkpointSchemaVersion: 4,
    nodeVersions: {},
  };
  let ownExecutionId: string;
  let foreignExecutionId: string;
  try {
    ownExecutionId = store.create(ownerUser.username, definition).executionId;
    foreignExecutionId = store.create(stdUser.username, definition).executionId;
  } finally {
    store.close();
  }

  const ownCandidate = {
    id: 'a'.repeat(32),
    sourceDigest: '1'.repeat(64),
    specialist: 'intent' as const,
    executionId: ownExecutionId,
    checkpointNamespace: 'occ-1',
    nodeId: 'fast-triage',
    graphHash: 'fixture-hash',
    recordedAt: '2026-09-09T03:00:00.000Z',
    system: 'fixture system',
    user: 'fixture user',
    observedOutput: '{"route":"chat"}',
  };
  const crossProfileCandidate = {
    id: 'b'.repeat(32),
    sourceDigest: '2'.repeat(64),
    specialist: 'intent' as const,
    executionId: foreignExecutionId,
    checkpointNamespace: 'occ-2',
    nodeId: 'fast-triage',
    graphHash: 'fixture-hash',
    recordedAt: '2026-09-09T03:01:00.000Z',
    system: 'fixture system',
    user: 'fixture foreign user',
    observedOutput: '{"route":"one_shot_action"}',
  };
  const writeBank = storageClient.writeSync({
    username: ownerUser.username,
    category: 'memory',
    subcategory: 'training',
    relativePath: 'environment-action-selector/rolling-bank.json',
    data: JSON.stringify({ version: 1, candidates: [ownCandidate, crossProfileCandidate] }),
    encoding: 'utf8',
  });
  assert.equal(writeBank.success, true, writeBank.error);

  // Direct-call guest/standard escalation refusal (replaces broken getSecurityPolicy({ username }))
  for (const nonOwner of [guestUser, stdUser]) {
    assert.equal((await handleGetEnvironmentTraining(makeReq('GET', '/api/environment-training', nonOwner))).status, 403);
    assert.equal(
      (await handleGetEnvironmentTraining(makeReq('GET', '/api/environment-training', nonOwner, { query: { id: ownCandidate.id } }))).status,
      403,
    );
    assert.equal(
      (await handleReviewEnvironmentTraining(makeReq('POST', '/api/environment-training/review', nonOwner, {
        body: { bank: 'decision', id: ownCandidate.id, decision: 'accept', reason: 'attempt' },
      }))).status,
      403,
    );
  }

  // Owner list returns no-store
  const listRes = await handleGetEnvironmentTraining(makeReq('GET', '/api/environment-training', ownerUser));
  assert.equal(listRes.status, 200);
  assert.equal(listRes.headers?.['Cache-Control'], 'no-store');
  assert.ok(listRes.data.items.some((item: { id: string }) => item.id === ownCandidate.id));

  // Cross-profile execution evidence MUST be rejected with 403
  const crossRes = await handleGetEnvironmentTraining(
    makeReq('GET', '/api/environment-training', ownerUser, { query: { id: crossProfileCandidate.id } }),
  );
  assert.equal(crossRes.status, 403);
  assert.equal(crossRes.headers?.['Cache-Control'], 'no-store');
  assert.equal(crossRes.data, undefined);

  // Owner's own execution evidence succeeds
  const ownRes = await handleGetEnvironmentTraining(
    makeReq('GET', '/api/environment-training', ownerUser, { query: { id: ownCandidate.id } }),
  );
  assert.equal(ownRes.status, 200);
  assert.equal(ownRes.headers?.['Cache-Control'], 'no-store');
  assert.equal(ownRes.data.executionEvidence.trajectory.executionId, ownExecutionId);

  // Reject array & prototype-pollution review payloads
  assert.equal(
    (await handleReviewEnvironmentTraining(makeReq('POST', '/api/environment-training/review', ownerUser, { body: [] }))).status,
    400,
  );
  assert.equal(
    (await handleReviewEnvironmentTraining(makeReq('POST', '/api/environment-training/review', ownerUser, {
      body: JSON.parse(`{"bank":"decision","id":"${ownCandidate.id}","decision":"accept","reason":"ok","__proto__":{"polluted":true}}`),
    }))).status,
    400,
  );

  // Valid review persists and emits audit()
  const beforeCount = readTodayAuditEvents('training_environment_reviewed', ownerUser.username).length;
  const reviewRes = await handleReviewEnvironmentTraining(makeReq('POST', '/api/environment-training/review', ownerUser, {
    body: { bank: 'decision', id: ownCandidate.id, decision: 'accept', reason: 'Verified owner decision' },
  }));
  assert.equal(reviewRes.status, 200);
  assert.equal(reviewRes.headers?.['Cache-Control'], 'no-store');
  const afterEvents = readTodayAuditEvents('training_environment_reviewed', ownerUser.username);
  assert.equal(afterEvents.length, beforeCount + 1);
  assert.equal(afterEvents.at(-1)?.details?.candidateId, ownCandidate.id);
});

test('training config, data, automatic, dataset-stats, console-logs, and history enforce input validation, path stripping, and audit()', async () => {
  // POST /api/training-config rejects arrays and prototype keys, audits valid writes
  assert.equal((await handleUpdateTrainingConfig(makeReq('POST', '/api/training-config', ownerUser, { body: ['bad'] }))).status, 400);
  assert.equal(
    (await handleUpdateTrainingConfig(makeReq('POST', '/api/training-config', ownerUser, {
      body: JSON.parse('{"num_train_epochs":2,"__proto__":{"polluted":true}}'),
    }))).status,
    400,
  );
  const cfgBefore = readTodayAuditEvents('training_config_updated', ownerUser.username).length;
  const cfgRes = await handleUpdateTrainingConfig(makeReq('POST', '/api/training-config', ownerUser, {
    body: { num_train_epochs: 2 },
  }));
  assert.equal(cfgRes.status, 200);
  assert.equal(cfgRes.headers?.['Cache-Control'], 'no-store');
  assert.equal(readTodayAuditEvents('training_config_updated', ownerUser.username).length, cfgBefore + 1);

  // POST /api/training-data rejects arrays/proto and audits valid writes
  assert.equal((await handleUpdateTrainingData(makeReq('POST', '/api/training-data', ownerUser, { body: [] }))).status, 400);
  assert.equal(
    (await handleUpdateTrainingData(makeReq('POST', '/api/training-data', ownerUser, {
      body: JSON.parse('{"includePersona":true,"constructor":{"polluted":true}}'),
    }))).status,
    400,
  );
  const dataBefore = readTodayAuditEvents('training_data_updated', ownerUser.username).length;
  const dataRes = await handleUpdateTrainingData(makeReq('POST', '/api/training-data', ownerUser, {
    body: { includePersona: false },
  }));
  assert.equal(dataRes.status, 200);
  assert.equal(dataRes.headers?.['Cache-Control'], 'no-store');
  assert.equal(readTodayAuditEvents('training_data_updated', ownerUser.username).length, dataBefore + 1);

  // POST /api/training/automatic rejects arrays/proto, maps lock to 423, audits valid writes
  assert.equal((await handleUpdateAutomaticTraining(makeReq('POST', '/api/training/automatic', ownerUser, { body: [] }))).status, 400);
  assert.equal(
    (await handleUpdateAutomaticTraining(makeReq('POST', '/api/training/automatic', ownerUser, {
      body: JSON.parse('{"enabled":false,"__proto__":{"polluted":true}}'),
    }))).status,
    400,
  );
  await withLockedOwner(async () => {
    assert.equal(
      (await handleUpdateAutomaticTraining(makeReq('POST', '/api/training/automatic', ownerUser, { body: { enabled: false } }))).status,
      423,
    );
  });
  const autoBefore = readTodayAuditEvents('training_automatic_updated', ownerUser.username).length;
  const autoRes = await handleUpdateAutomaticTraining(makeReq('POST', '/api/training/automatic', ownerUser, {
    body: { enabled: false },
  }));
  assert.equal(autoRes.status, 200);
  assert.equal(autoRes.headers?.['Cache-Control'], 'no-store');
  assert.equal(readTodayAuditEvents('training_automatic_updated', ownerUser.username).length, autoBefore + 1);

  // GET /api/training/dataset-stats validates query params upfront -> 400 (never 500)
  for (const badQuery of [
    { maxSamples: '0' },
    { maxSamples: '-5' },
    { maxSamples: '1.5' },
    { maxSamples: 'not-a-number' },
    { maxSamples: '1000001' },
    { maxSamples: '' },
    { recentDays: '0' },
    { recentDays: '36501' },
    { recentDays: 'bad' },
    { olderSamples: '-1' },
    { olderSamples: 'bad' },
    { oldSamples: '-1' },
    { oldSamples: 'bad' },
    { olderSamples: '10', oldSamples: '20' },
    { modeFilter: 'invalid-mode' },
  ] as Array<Record<string, string>>) {
    const res = await handleGetTrainingDatasetStats(makeReq('GET', '/api/training/dataset-stats', ownerUser, { query: badQuery }));
    assert.equal(res.status, 400, `Expected 400 for dataset-stats query=${JSON.stringify(badQuery)}, got ${res.status}`);
    assert.equal(res.headers?.['Cache-Control'], 'no-store');
  }
  const okStats = await handleGetTrainingDatasetStats(makeReq('GET', '/api/training/dataset-stats', ownerUser, {
    query: { maxSamples: 'all', recentDays: '30', olderSamples: '100' },
  }));
  assert.equal(okStats.status, 200);
  assert.equal(okStats.headers?.['Cache-Control'], 'no-store');

  // GET /api/training/console-logs enforces bounded maxLines (default 500, 1..5000) and safe file param
  const runDir = path.join(root, 'logs', 'run');
  fs.mkdirSync(runDir, { recursive: true });
  const runLabel = '2026-09-09T03-04-05-000Z';
  const logName = `full-cycle-local-${runLabel}.log`;
  const lines = Array.from({ length: 600 }, (_, i) => `line-${i + 1}`);
  lines.push(`[training-lifecycle] ${JSON.stringify({ status: 'completed', endedAt: '2026-09-09T03:05:00.000Z', username: ownerUser.username, runLabel })}`);
  fs.writeFileSync(path.join(runDir, logName), `${lines.join('\n')}\n`);

  const defaultLogRes = await handleGetTrainingConsoleLogs(makeReq('GET', '/api/training/console-logs', ownerUser));
  assert.equal(defaultLogRes.status, 200);
  assert.equal(defaultLogRes.headers?.['Cache-Control'], 'no-store');
  assert.equal(defaultLogRes.data.logs.length, 500);
  assert.equal(defaultLogRes.data.truncated, true);

  const boundedLogRes = await handleGetTrainingConsoleLogs(makeReq('GET', '/api/training/console-logs', ownerUser, {
    query: { maxLines: '5', file: logName },
  }));
  assert.equal(boundedLogRes.status, 200);
  assert.equal(boundedLogRes.data.logs.length, 5);
  assert.equal(boundedLogRes.data.truncated, true);

  for (const badQuery of [
    { maxLines: '0' },
    { maxLines: '5001' },
    { maxLines: 'abc' },
    { file: '../secret.log' },
    { file: 'sub/file.log' },
  ] as Array<Record<string, string>>) {
    const res = await handleGetTrainingConsoleLogs(makeReq('GET', '/api/training/console-logs', ownerUser, { query: badQuery }));
    assert.equal(res.status, 400, `Expected 400 for console-logs query=${JSON.stringify(badQuery)}`);
    assert.equal(res.headers?.['Cache-Control'], 'no-store');
  }

  // GET /api/training/history strips host paths & POST /api/training/history audits reopen + maps errors accurately
  const candDir = path.join(getProfilePaths(ownerUser.username).out, 'adapters', runLabel.slice(0, 10), runLabel);
  const artifactDir = path.join(candDir, 'adapter');
  fs.mkdirSync(artifactDir, { recursive: true });
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const configText = JSON.stringify({ trainingTarget: 'llama-cpp' });
  const manifestObj = { version: 2, baseModel: 'fixture/base', systemPrompt: 'Fixture', evaluation: { sha256: hash('eval') } };
  const datasetId = hash(JSON.stringify(manifestObj));
  const inventory: Record<string, string> = {};
  for (const [name, content] of Object.entries({ 'adapter_model.safetensors': 'w', 'tokenizer_config.json': '{}' })) {
    fs.writeFileSync(path.join(artifactDir, name), content);
    inventory[name] = hash(content);
  }
  const evalJson = JSON.stringify({ version: 1, loss: 1, count: 3, evaluationSha256: manifestObj.evaluation.sha256, artifacts: { ...inventory } });
  fs.writeFileSync(path.join(artifactDir, 'artifact-evaluation.json'), evalJson);
  inventory['artifact-evaluation.json'] = hash(evalJson);
  fs.writeFileSync(path.join(artifactDir, 'adapter.gguf'), 'gguf');
  inventory['adapter.gguf'] = hash('gguf');
  fs.writeFileSync(path.join(artifactDir, 'training-result.json'), JSON.stringify({
    version: 1, status: 'candidate', datasetId, baseModel: 'fixture/base', configSha256: hash(configText),
    templateSha256: hash('tpl'), trainingMode: 'lora', trainingSamples: 10, evaluationSamples: 3, supervisedTokens: 50,
    baselineLoss: 2, candidateLoss: 1, qualityGate: 'passed', evaluationPolicy: 'independent',
    supervision: 'final-assistant-only', activation: 'not-activated', servingValidation: 'required', artifacts: inventory,
  }));
  fs.writeFileSync(path.join(candDir, 'config.json'), configText);
  fs.writeFileSync(path.join(candDir, 'dataset-manifest.json'), JSON.stringify({ ...manifestObj, datasetId }));
  fs.writeFileSync(path.join(candDir, 'run.json'), JSON.stringify({
    username: ownerUser.username, runLabel, method: 'local-lora', trainingTarget: 'llama-cpp',
    baseModel: 'fixture/base', status: 'candidate', datasetId,
  }));
  const adapterGgufFullPath = path.join(artifactDir, 'adapter.gguf');
  fs.writeFileSync(path.join(candDir, 'review.json'), JSON.stringify({
    id: 'rev-1', runLabel, datasetId, provider: 'llama-cpp', model: 'fixture-base',
    baselineModel: 'fixture-base', baselineProvider: 'llama-cpp', servingIdentity: 'ident-1',
    servingConfiguration: { endpoint: 'http://127.0.0.1:8080', model: 'fixture-base', lora: [{ path: adapterGgufFullPath, scale: 1 }] },
    artifactReceiptHash: hash(fs.readFileSync(path.join(artifactDir, 'training-result.json'), 'utf8')),
    createdAt: '2026-09-09T03:10:00.000Z',
    cases: [{ prompt: 'p', baseline: 'b', candidate: 'c' }],
    decision: 'accepted',
    notes: 'fixture',
  }));

  const histRes = await handleGetTrainingHistory(makeReq('GET', '/api/training/history', ownerUser));
  assert.equal(histRes.status, 200);
  assert.equal(histRes.headers?.['Cache-Control'], 'no-store');
  const serializedHist = JSON.stringify(histRes.data);
  assert.equal(serializedHist.includes(root), false, 'GET /api/training/history must never leak host root path');
  assert.equal(histRes.data.candidates[0].candidateDirectory, `out/adapters/2026-09-09/${runLabel}/adapter`);
  assert.equal(
    histRes.data.candidates[0].review.servingConfiguration.lora[0].path,
    `out/adapters/2026-09-09/${runLabel}/adapter/adapter.gguf`,
  );

  // Conflict: prepare on already accepted candidate returns 409
  const conflictRes = await handleReviewTrainingCandidate(makeReq('POST', '/api/training/history', ownerUser, {
    body: { action: 'prepare', runLabel },
  }));
  assert.equal(conflictRes.status, 409);
  assert.equal(conflictRes.headers?.['Cache-Control'], 'no-store');

  // Not found: recover-cleanup on run with no unconfirmed receipt returns 404
  const missingCleanup = await handleReviewTrainingCandidate(makeReq('POST', '/api/training/history', ownerUser, {
    body: { action: 'recover-cleanup', runLabel },
  }));
  assert.equal(missingCleanup.status, 404);

  // Reopen succeeds, strips host paths from returned review, and emits audit()
  const reopenBefore = readTodayAuditEvents('training_candidate_reopened', ownerUser.username).length;
  const reopenRes = await handleReviewTrainingCandidate(makeReq('POST', '/api/training/history', ownerUser, {
    body: { action: 'reopen', runLabel },
  }));
  assert.equal(reopenRes.status, 200);
  assert.equal(reopenRes.headers?.['Cache-Control'], 'no-store');
  assert.equal(JSON.stringify(reopenRes.data).includes(root), false);
  assert.equal(readTodayAuditEvents('training_candidate_reopened', ownerUser.username).length, reopenBefore + 1);
});

test('runpod-validate enforces strict string/length validation, cancels non-OK bodies, sanitizes GraphQL errors, and audits without keys', async () => {
  // Type confusion & length checks
  for (const badBody of [
    null,
    ['not-object'],
    { apiKey: 12345 },
    { apiKey: ['secret'] },
    { apiKey: { nested: 'key' } },
    { apiKey: 'x'.repeat(513) },
    { apiKey: 'rpa_bad\r\nHeader: inject' },
    { useSavedKey: 'yes' },
    JSON.parse('{"apiKey":"abc","__proto__":{"polluted":true}}'),
  ]) {
    const res = await handleValidateRunpodKey(makeReq('POST', '/api/runpod/validate', ownerUser, { body: badBody }));
    assert.equal(res.status, 400, `Expected 400 for body=${JSON.stringify(badBody).slice(0, 60)}`);
    assert.equal(res.headers?.['Cache-Control'], 'no-store');
  }

  const secretKey = 'rpa_TEST_SECRET_NEVER_LOG_987654';
  const prevFetch = globalThis.fetch;
  let bodyCancelled = false;
  let mode: 'http-error' | 'graphql-leak' | 'ok' = 'http-error';
  globalThis.fetch = (async () => {
    if (mode === 'http-error') {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('upstream error body'));
        },
        cancel() {
          bodyCancelled = true;
        },
      });
      return new Response(stream, { status: 502 });
    }
    if (mode === 'graphql-leak') {
      return Response.json({
        errors: [{ message: `SQL error at /home/secret/db.ts for key ${secretKey}` }],
      });
    }
    return Response.json({
      data: { myself: { id: 'rp-owner-1', email: 'owner@example.invalid' } },
    });
  }) as typeof fetch;

  try {
    const auditBefore = readTodayAuditEvents('training_runpod_key_validated', ownerUser.username).length;

    mode = 'http-error';
    const httpErrRes = await handleValidateRunpodKey(makeReq('POST', '/api/runpod/validate', ownerUser, {
      body: { apiKey: secretKey },
    }));
    assert.equal(httpErrRes.status, 200);
    assert.equal(httpErrRes.headers?.['Cache-Control'], 'no-store');
    assert.equal(httpErrRes.data.valid, false);
    assert.equal(bodyCancelled, true, 'non-OK response body must be cancelled');

    mode = 'graphql-leak';
    const gqlRes = await handleValidateRunpodKey(makeReq('POST', '/api/runpod/validate', ownerUser, {
      body: { apiKey: secretKey },
    }));
    assert.equal(gqlRes.status, 200);
    assert.equal(gqlRes.data.valid, false);
    assert.equal(gqlRes.data.error.includes(secretKey), false, 'GraphQL error must never echo API key');
    assert.equal(gqlRes.data.error.includes('/home/secret'), false, 'GraphQL error must never leak paths');

    mode = 'ok';
    const okRes = await handleValidateRunpodKey(makeReq('POST', '/api/runpod/validate', ownerUser, {
      body: { apiKey: secretKey },
    }));
    assert.equal(okRes.status, 200);
    assert.equal(okRes.headers?.['Cache-Control'], 'no-store');
    assert.equal(okRes.data.valid, true);
    assert.equal(okRes.data.userInfo.id, 'rp-owner-1');

    const auditAfter = readTodayAuditEvents('training_runpod_key_validated', ownerUser.username);
    assert.equal(auditAfter.length, auditBefore + 3);
    for (const entry of auditAfter.slice(-3)) {
      assert.equal(JSON.stringify(entry).includes(secretKey), false, 'Audit entry must never contain API key');
    }
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('GET /api/training/stream validates pre-stream params, delivers sanitized snapshots, pushes fs.watch updates, handles mid-stream revocation/lock, and tears down watchers cleanly', async () => {
  // Pre-stream query validation
  for (const badQuery of [
    { maxLines: '0' },
    { maxLines: '5001' },
    { maxLines: 'bad' },
    { logLimit: '0' },
    { logLimit: '201' },
    { logLimit: 'bad' },
    { file: '../escape.log' },
    { file: 'dir/file.log' },
    { file: 'dir\\file.log' },
  ] as Array<Record<string, string>>) {
    const res = await handleTrainingStream(makeReq('GET', '/api/training/stream', ownerUser, { query: badQuery }));
    assert.equal(res.status, 400, `Expected 400 for stream query=${JSON.stringify(badQuery)}`);
    assert.equal(res.headers?.['Cache-Control'], 'no-store');
  }

  // Pre-aborted signal exits cleanly with SSE headers and zero frames
  const preAborted = new AbortController();
  preAborted.abort();
  const abortedRes = await handleTrainingStream(makeReq('GET', '/api/training/stream', ownerUser, {
    signal: preAborted.signal,
  }));
  assert.equal(abortedRes.status, 200);
  assert.equal(abortedRes.headers?.['Content-Type'], 'text/event-stream');
  assert.equal(abortedRes.headers?.['Cache-Control'], 'no-store');
  assert.equal(abortedRes.headers?.['Connection'], 'keep-alive');
  assert.equal(abortedRes.headers?.['X-Accel-Buffering'], 'no');
  const abortedIter = abortedRes.stream![Symbol.asyncIterator]();
  assert.equal((await abortedIter.next()).done, true);

  // Ensure at least one owner training log exists before opening live stream
  const streamRunDir = path.join(root, 'logs', 'run');
  fs.mkdirSync(streamRunDir, { recursive: true });
  const initialRunLabel = '2026-09-09T03-30-00-000Z';
  fs.writeFileSync(
    path.join(streamRunDir, `full-cycle-local-${initialRunLabel}.log`),
    `initial stream line\n[training-lifecycle] ${JSON.stringify({
      status: 'completed',
      endedAt: '2026-09-09T03:31:00.000Z',
      username: ownerUser.username,
      runLabel: initialRunLabel,
    })}\n`,
  );

  // Live handleTrainingStream delivers exact SSE headers and initial sanitized snapshot matching contract
  const liveSession = createSession(ownerAccount.id, 'owner');
  const liveAbort = new AbortController();
  const streamRes = await handleTrainingStream(makeReq('GET', '/api/training/stream', ownerUser, {
    sessionId: liveSession.id,
    query: { maxLines: '20', logLimit: '10' },
    signal: liveAbort.signal,
  }));
  assert.equal(streamRes.status, 200);
  assert.equal(streamRes.headers?.['Content-Type'], 'text/event-stream');
  assert.equal(streamRes.headers?.['Cache-Control'], 'no-store');
  assert.equal(streamRes.headers?.['Connection'], 'keep-alive');
  assert.equal(streamRes.headers?.['X-Accel-Buffering'], 'no');

  const iter = streamRes.stream![Symbol.asyncIterator]();
  try {
    const first = await iter.next();
    assert.equal(first.done, false);
    const snap = parseSseData(first.value);
    assert.equal(snap.type, 'snapshot');
    assert.equal(typeof snap.timestamp, 'string');
    assert.equal(typeof snap.running.isRunning, 'boolean');
    assert.ok(Array.isArray(snap.running.running));
    assert.ok(Array.isArray(snap.running.unconfirmedCleanup));
    assert.ok(Array.isArray(snap.operations));
    assert.ok(Array.isArray(snap.history.runs));
    assert.ok(Array.isArray(snap.history.candidates));
    assert.equal(JSON.stringify(snap).includes(root), false, 'SSE snapshot must not leak host root path');
    assert.equal(snap.consoleLogs.available, true);
    assert.ok(snap.consoleLogs.lines.length <= 20);
    assert.ok(Array.isArray(snap.logs.logs));
    assert.ok(snap.logs.logs.length <= 10);
  } finally {
    liveAbort.abort();
    await iter.return?.(undefined);
    deleteSession(liveSession.id);
  }

  // Event-driven fs.watch update pushes debounced snapshot with new disk state (zero polling)
  type FakeWatcher = EventEmitter & { target: string; closed: boolean; close(): void; trigger(filename?: string): void };
  const makeFakeWatch = (throwOnFirstClose = false) => {
    const watchers: FakeWatcher[] = [];
    const watchFn = ((target: fs.PathLike, optionsOrListener: unknown, maybeListener?: unknown) => {
      const listener = (typeof optionsOrListener === 'function' ? optionsOrListener : maybeListener) as
        | ((event: string, filename: string | null) => void)
        | undefined;
      const idx = watchers.length;
      const watcher: FakeWatcher = Object.assign(new EventEmitter(), {
        target: String(target),
        closed: false,
        close() {
          this.closed = true;
          if (throwOnFirstClose && idx === 0) throw new Error('Simulated watcher close failure');
        },
        trigger(filename = 'update.log') {
          listener?.('change', filename);
        },
      });
      watchers.push(watcher);
      return watcher as unknown as fs.FSWatcher;
    }) as unknown as typeof fs.watch;
    return { watchers, watchFn };
  };

  {
    const { watchers, watchFn } = makeFakeWatch(true);
    const updateAbort = new AbortController();
    const keepAlive = setTimeout(() => {}, 5000);
    const updateStream = streamTrainingUpdates(
      updateAbort.signal,
      ownerUser.username,
      ownerUser.userId,
      undefined,
      { maxLines: 20, logLimit: 10, heartbeatIntervalMs: 60_000, debounceMs: 15, watchFn },
    );
    const updateIter = updateStream[Symbol.asyncIterator]();
    try {
      const first = await updateIter.next();
      assert.equal(parseSseData(first.value).type, 'snapshot');
      assert.ok(watchers.length >= 2, 'Expected multiple watched training directories');
      const logsWatcher = watchers.find(w => w.target.endsWith(path.join('logs', 'run')));
      assert.ok(logsWatcher, 'Expected fs.watch attached to logs/run');

      // Persist a real new training run log and fire multiple rapid watch events (debounced into one push)
      const updatedRunLabel = '2026-09-09T04-05-06-000Z';
      const updatedFile = `full-cycle-local-${updatedRunLabel}.log`;
      fs.writeFileSync(
        path.join(streamRunDir, updatedFile),
        `fresh stream line\n[training-lifecycle] ${JSON.stringify({
          status: 'completed',
          endedAt: '2026-09-09T04:06:00.000Z',
          username: ownerUser.username,
          runLabel: updatedRunLabel,
        })}\n`,
      );
      const nextSnapshotPromise = updateIter.next();
      logsWatcher.trigger(updatedFile);
      logsWatcher.trigger(updatedFile);
      const second = await nextSnapshotPromise;
      assert.equal(second.done, false);
      const snap2 = parseSseData(second.value);
      assert.equal(snap2.type, 'snapshot');
      assert.ok(snap2.history.runs.some((r: { runLabel?: string }) => r.runLabel === updatedRunLabel));
      assert.equal(JSON.stringify(snap2).includes(root), false);
    } finally {
      clearTimeout(keepAlive);
      updateAbort.abort();
      await updateIter.return(undefined);
    }
    // Independent teardown: first watcher threw on close(), yet every remaining watcher is closed
    for (const watcher of watchers) {
      assert.equal(watcher.closed, true, `Watcher for ${watcher.target} must be closed independently`);
    }
  }

  // Mid-stream session revocation emits { type: 'error', status: 401 } on heartbeat and closes cleanly
  {
    const { watchers, watchFn } = makeFakeWatch();
    const revocableSession = createSession(ownerAccount.id, 'owner');
    const revokeAbort = new AbortController();
    const keepAlive = setTimeout(() => {}, 5000);
    const revokeStream = streamTrainingUpdates(
      revokeAbort.signal,
      ownerUser.username,
      ownerUser.userId,
      revocableSession.id,
      { maxLines: 10, logLimit: 10, heartbeatIntervalMs: 25, debounceMs: 10, watchFn },
    );
    const revokeIter = revokeStream[Symbol.asyncIterator]();
    try {
      const first = await revokeIter.next();
      assert.equal(parseSseData(first.value).type, 'snapshot');
      deleteSession(revocableSession.id);
      const errFrame = await revokeIter.next();
      assert.equal(errFrame.done, false);
      const errPayload = parseSseData(errFrame.value);
      assert.equal(errPayload.type, 'error');
      assert.equal(errPayload.status, 401);
      assert.equal((await revokeIter.next()).done, true);
    } finally {
      clearTimeout(keepAlive);
      revokeAbort.abort();
      await revokeIter.return(undefined);
    }
    for (const watcher of watchers) {
      assert.equal(watcher.closed, true);
    }
  }

  // Mid-stream AES-256 profile lock emits { type: 'error', status: 423 } on heartbeat and closes cleanly
  {
    const { watchers, watchFn } = makeFakeWatch();
    const lockSession = createSession(ownerAccount.id, 'owner');
    const lockAbort = new AbortController();
    const keepAlive = setTimeout(() => {}, 5000);
    const lockStream = streamTrainingUpdates(
      lockAbort.signal,
      ownerUser.username,
      ownerUser.userId,
      lockSession.id,
      { maxLines: 10, logLimit: 10, heartbeatIntervalMs: 25, debounceMs: 10, watchFn },
    );
    const lockIter = lockStream[Symbol.asyncIterator]();
    try {
      const first = await lockIter.next();
      assert.equal(parseSseData(first.value).type, 'snapshot');
      lockProfile(ownerRoot);
      const errFrame = await lockIter.next();
      assert.equal(errFrame.done, false);
      const errPayload = parseSseData(errFrame.value);
      assert.equal(errPayload.type, 'error');
      assert.equal(errPayload.status, 423);
      assert.equal((await lockIter.next()).done, true);
    } finally {
      clearTimeout(keepAlive);
      unlockProfile(ownerRoot, 'owner-pass-123');
      lockAbort.abort();
      await lockIter.return(undefined);
      deleteSession(lockSession.id);
    }
    for (const watcher of watchers) {
      assert.equal(watcher.closed, true);
    }
  }
});
