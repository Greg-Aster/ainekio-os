import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import test, { after, beforeEach, afterEach } from 'node:test';
import type { UnifiedRequest } from '../types.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-bridge-security-'));
process.env.METAHUMAN_ROOT = root;
globalThis.fetch = async () => { throw new Error('Network access is forbidden in security tests'); };

const { ROOT, systemPaths } = await import('../../storage/path-builder.js');
assert.equal(ROOT, root);
const { eventBus } = await import('../../infrastructure/event-bus/client.js');
eventBus.disconnect();
const { setAuditEnabled } = await import('../../system/audit.js');
setAuditEnabled(false);

const { createUser, updateUserMetadata } = await import('../../auth/users.js');
const { initializeEncryption, lockProfile, unlockProfile } = await import('../../security/encryption.js');
const {
  beginAuthenticatedRuntime,
  createSession,
  deleteSession,
  selectAuthenticatedSession,
} = await import('../../auth/sessions.js');
const { storageClient } = await import('../../storage/storage-client.js');
const { openExecutionStore } = await import('../../durable-execution/storage.js');
const { routeRequest } = await import('../router.js');
const {
  getEnvironmentActionSubscriberCount,
  writeEnvironmentBridgeState,
} = await import('../../environment-interface/store.js');
const {
  resetEnvironmentBridgeDiagnosticsForTests,
  storeEnvironmentBridgeDiagnosticAudio,
} = await import('../../environment-interface/diagnostics.js');
const {
  handleEnvironmentBridgeActionResult,
  handleEnvironmentBridgeBehaviorSettings,
  handleEnvironmentBridgeDiagnosticAudio,
  handleEnvironmentBridgeDiagnosticMedia,
  handleEnvironmentBridgeObservation,
  handleEnvironmentBridgeStatus,
  handleEnvironmentBridgeStream,
  handleEnvironmentBridgeTelemetry,
  handleEnvironmentBridgeVisualResult,
  handleGetExecutionFrame,
} = await import('./environment-bridge.js');

beginAuthenticatedRuntime();
const owner = createUser('bridge-sec-owner', 'owner-password', 'owner');
const standardUser = createUser('bridge-sec-std', 'std-password', 'standard');
const guestUser = createUser('guest', '', 'guest');

const ownerRoot = path.join(root, 'profiles', owner.username);
fs.mkdirSync(ownerRoot, { recursive: true });
updateUserMetadata(owner.id, {
  profileStorage: {
    path: ownerRoot,
    type: 'encrypted',
    encryption: { type: 'aes256', useLoginPassword: true },
  },
});
initializeEncryption(ownerRoot, 'owner-password');

const originalToken = process.env.MH_ENVIRONMENT_BRIDGE_TOKEN;
const originalExposure = process.env.MH_EXPOSURE_MODE;
const BRIDGE_TOKEN = 'bridge-security-test-secret-token';

beforeEach(() => {
  process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = BRIDGE_TOKEN;
  delete process.env.MH_EXPOSURE_MODE;
  unlockProfile(ownerRoot, 'owner-password');
  resetEnvironmentBridgeDiagnosticsForTests();
});

afterEach(() => {
  setAuditEnabled(false);
  if (originalToken === undefined) delete process.env.MH_ENVIRONMENT_BRIDGE_TOKEN;
  else process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = originalToken;
  if (originalExposure === undefined) delete process.env.MH_EXPOSURE_MODE;
  else process.env.MH_EXPOSURE_MODE = originalExposure;
});

after(() => {
  lockProfile(ownerRoot);
  eventBus.disconnect();
  fs.rmSync(root, { recursive: true, force: true });
});

function makeValidWav(): Buffer {
  const wav = Buffer.alloc(44);
  wav.write('RIFF', 0, 'ascii');
  wav.writeUInt32LE(36, 4);
  wav.write('WAVE', 8, 'ascii');
  return wav;
}

test('GET /api/environment-bridge/status enforces 401/403/423, session revocation, view allowlist, and no-store', async () => {
  const timestamp = new Date().toISOString();
  writeEnvironmentBridgeState({
    enabled: true,
    updatedAt: timestamp,
    feedback: [],
    sessions: {
      'sec-robot': {
        sessionId: 'sec-robot',
        environmentId: 'ainekio',
        adapter: 'ainekio-gateway',
        status: 'connected',
        firstSeenAt: timestamp,
        lastSeenAt: timestamp,
        latestObservation: {
          environmentId: 'ainekio',
          adapter: 'ainekio-gateway',
          sessionId: 'sec-robot',
          timestamp,
          capabilities: {
            actions: ['faceExpression'],
            expressionLibrary: [{ name: 'wave', label: 'Wave' }],
          },
          text: [{ id: 't1', source: 'player', text: 'Owner private speech', timestamp }],
        },
      },
    },
  });

  const session = createSession(owner.id, 'owner');
  const ownerUser = { userId: owner.id, username: owner.username, role: 'owner' as const, isAuthenticated: true };
  const stdAuth = { userId: standardUser.id, username: standardUser.username, role: 'standard' as const, isAuthenticated: true };
  const guestAuth = { userId: guestUser.id, username: guestUser.username, role: 'guest' as const, isAuthenticated: true };

  // 401 unauthenticated / anonymous / blank username
  for (const badUser of [
    { userId: '', username: '', role: 'guest' as const, isAuthenticated: false },
    { userId: owner.id, username: owner.username, role: 'owner' as const, isAuthenticated: false },
    { userId: 'anon', username: 'anonymous', role: 'owner' as const, isAuthenticated: true },
    { userId: owner.id, username: '   ', role: 'owner' as const, isAuthenticated: true },
  ]) {
    const res = await handleEnvironmentBridgeStatus({
      path: '/api/environment-bridge/status',
      method: 'GET',
      query: { view: 'session-options' },
      user: badUser,
    });
    assert.equal(res.status, 401);
    assert.equal(res.headers?.['Cache-Control'], 'no-store');
  }

  // 403 guest and standard (direct handler AND router)
  for (const nonOwner of [guestAuth, stdAuth]) {
    const direct = await handleEnvironmentBridgeStatus({
      path: '/api/environment-bridge/status',
      method: 'GET',
      query: { view: 'session-options' },
      user: nonOwner,
    });
    assert.equal(direct.status, 403);
    assert.equal(direct.headers?.['Cache-Control'], 'no-store');

    const routed = await routeRequest({
      path: '/api/environment-bridge/status?view=session-options',
      method: 'GET',
      user: nonOwner,
    });
    assert.equal(routed.status, 403);
  }

  // 401 revoked session (via req.sessionId AND via Cookie header)
  deleteSession(session.id);
  const revokedDirect = await handleEnvironmentBridgeStatus({
    path: '/api/environment-bridge/status',
    method: 'GET',
    query: { view: 'session-options' },
    sessionId: session.id,
    user: ownerUser,
  });
  assert.equal(revokedDirect.status, 401);
  assert.equal(revokedDirect.headers?.['Cache-Control'], 'no-store');

  const revokedCookie = await handleEnvironmentBridgeStatus({
    path: '/api/environment-bridge/status',
    method: 'GET',
    query: { view: 'session-options' },
    headers: { Cookie: `mh_session=${session.id}` },
    user: ownerUser,
  });
  assert.equal(revokedCookie.status, 401);
  assert.equal(revokedCookie.headers?.['Cache-Control'], 'no-store');

  // 423 when owner's AES-256 profile is locked
  const liveSession = createSession(owner.id, 'owner');
  lockProfile(ownerRoot);
  try {
    const locked = await handleEnvironmentBridgeStatus({
      path: '/api/environment-bridge/status',
      method: 'GET',
      query: { view: 'session-options' },
      sessionId: liveSession.id,
      user: ownerUser,
    });
    assert.equal(locked.status, 423);
    assert.equal(locked.headers?.['Cache-Control'], 'no-store');
  } finally {
    unlockProfile(ownerRoot, 'owner-password');
  }

  // 400 on missing or unknown view (raw summary dump retired)
  const badQueries: Array<Record<string, string> | undefined> = [
    undefined,
    {},
    { view: 'all' },
    { view: 'raw' },
  ];
  for (const query of badQueries) {
    const badView = await handleEnvironmentBridgeStatus({
      path: '/api/environment-bridge/status',
      method: 'GET',
      query,
      sessionId: liveSession.id,
      user: ownerUser,
    });
    assert.equal(badView.status, 400);
    assert.equal(badView.headers?.['Cache-Control'], 'no-store');
  }

  // 200 on allowed views with no-store
  const opts = await handleEnvironmentBridgeStatus({
    path: '/api/environment-bridge/status',
    method: 'GET',
    query: { view: 'session-options' },
    sessionId: liveSession.id,
    user: ownerUser,
  });
  assert.equal(opts.status, 200);
  assert.equal(opts.headers?.['Cache-Control'], 'no-store');
  assert.equal(JSON.stringify(opts.data).includes('Owner private speech'), false);

  const exprs = await handleEnvironmentBridgeStatus({
    path: '/api/environment-bridge/status',
    method: 'GET',
    query: { view: 'expression-options' },
    sessionId: liveSession.id,
    user: ownerUser,
  });
  assert.equal(exprs.status, 200);
  assert.equal(exprs.headers?.['Cache-Control'], 'no-store');
  assert.deepEqual(exprs.data.expressionLibrary, [{ name: 'wave', label: 'Wave' }]);

  deleteSession(liveSession.id);
});

test('GET /api/executions/:executionId/frames/:frameId enforces 401/403/423, blocks SVG XSS & oversized frames, avoids double-decode, and never creates SQLite on GET', async () => {
  const ownerAuth = { userId: owner.id, username: owner.username, role: 'owner' as const, isAuthenticated: true };
  const stdAuth = { userId: standardUser.id, username: standardUser.username, role: 'standard' as const, isAuthenticated: true };
  const guestAuth = { userId: guestUser.id, username: guestUser.username, role: 'guest' as const, isAuthenticated: true };

  const resolvedOwnerDb = storageClient.resolvePath({
    username: owner.username,
    category: 'state',
    subcategory: 'sessions',
    relativePath: 'executions.sqlite',
  });
  assert.equal(resolvedOwnerDb.success, true);
  assert.equal(fs.existsSync(resolvedOwnerDb.path!), false);

  // GET when executions.sqlite is missing MUST return 404 and MUST NOT create SQLite file on disk
  const missingDbRes = await handleGetExecutionFrame({
    path: '/api/executions/exec-none/frames/frame-none',
    method: 'GET',
    params: { executionId: 'exec-none', frameId: 'frame-none' },
    user: ownerAuth,
  });
  assert.equal(missingDbRes.status, 404);
  assert.equal(missingDbRes.headers?.['Cache-Control'], 'no-store');
  assert.equal(fs.existsSync(resolvedOwnerDb.path!), false, 'GET must never create executions.sqlite on disk');

  // Seed real ExecutionStore with JPEG, PNG, SVG XSS payload, oversized raster payload, and literal '%' frameId

  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0xff, 0xd9]);
  const svgPayload = `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`;
  const oversizedJpeg = Buffer.alloc(512 * 1024 + 64, 0xab);

  const store = openExecutionStore(owner.username);
  let executionId: string;
  try {
    const def = { graphId: 'frame-sec-fixture', graphHash: 'h', runtimeVersion: 'v1', checkpointSchemaVersion: 2, nodeVersions: {} };
    const exec = store.enter(owner.username, def, randomUUID(), { graph: { cognitiveMode: 'environment' }, context: { cognitiveMode: 'environment' } });
    executionId = exec.executionId;
    const insertFrame = store.db.prepare(
      'INSERT INTO execution_frames (execution_id, frame_id, identity, frame) VALUES (?, ?, ?, ?)',
    );
    const now = new Date().toISOString();
    const saveFrame = (frameId: string, dataUrl: string) => {
      const encoded = (store as unknown as { codec: { encode(v: unknown): string } }).codec.encode({
        id: frameId,
        timestamp: now,
        dataUrl,
      });
      insertFrame.run(executionId, frameId, `id-${frameId}`, encoded);
    };
    saveFrame('valid-jpeg', `data:image/jpeg;base64,${jpegBytes.toString('base64')}`);
    saveFrame('xss-svg', `data:image/svg+xml;base64,${Buffer.from(svgPayload).toString('base64')}`);
    saveFrame('too-big', `data:image/jpeg;base64,${oversizedJpeg.toString('base64')}`);
    saveFrame('frame%literal', `data:image/jpeg;base64,${jpegBytes.toString('base64')}`);
  } finally {
    store.close();
  }

  // 401 unauthenticated / revoked session
  const unauthRes = await handleGetExecutionFrame({
    path: `/api/executions/${executionId}/frames/valid-jpeg`,
    method: 'GET',
    params: { executionId, frameId: 'valid-jpeg' },
    user: { ...ownerAuth, isAuthenticated: false },
  });
  assert.equal(unauthRes.status, 401);
  assert.equal(unauthRes.headers?.['Cache-Control'], 'no-store');

  const revokedSess = createSession(owner.id, 'owner');
  deleteSession(revokedSess.id);
  const revokedRes = await handleGetExecutionFrame({
    path: `/api/executions/${executionId}/frames/valid-jpeg`,
    method: 'GET',
    params: { executionId, frameId: 'valid-jpeg' },
    sessionId: revokedSess.id,
    user: ownerAuth,
  });
  assert.equal(revokedRes.status, 401);
  assert.equal(revokedRes.headers?.['Cache-Control'], 'no-store');

  // 403 guest and standard (direct handler AND router)
  for (const nonOwner of [guestAuth, stdAuth]) {
    const direct = await handleGetExecutionFrame({
      path: `/api/executions/${executionId}/frames/valid-jpeg`,
      method: 'GET',
      params: { executionId, frameId: 'valid-jpeg' },
      user: nonOwner,
    });
    assert.equal(direct.status, 403);
    assert.equal(direct.headers?.['Cache-Control'], 'no-store');

    const routed = await routeRequest({
      path: `/api/executions/${encodeURIComponent(executionId)}/frames/valid-jpeg`,
      method: 'GET',
      user: nonOwner,
    });
    assert.equal(routed.status, 403);
  }

  // 423 locked encrypted profile
  lockProfile(ownerRoot);
  try {
    const lockedRes = await handleGetExecutionFrame({
      path: `/api/executions/${executionId}/frames/valid-jpeg`,
      method: 'GET',
      params: { executionId, frameId: 'valid-jpeg' },
      user: ownerAuth,
    });
    assert.equal(lockedRes.status, 423);
    assert.equal(lockedRes.headers?.['Cache-Control'], 'no-store');
  } finally {
    unlockProfile(ownerRoot, 'owner-password');
  }

  // 400 control characters / empty params
  for (const params of [
    { executionId: '', frameId: 'valid-jpeg' },
    { executionId, frameId: 'bad\x00frame' },
    { executionId: 'bad\nid', frameId: 'valid-jpeg' },
  ]) {
    const badParam = await handleGetExecutionFrame({
      path: '/api/executions/bad/frames/bad',
      method: 'GET',
      params,
      user: ownerAuth,
    });
    assert.equal(badParam.status, 400);
    assert.equal(badParam.headers?.['Cache-Control'], 'no-store');
  }

  // SVG XSS MUST be blocked (never 200)
  const svgRes = await handleGetExecutionFrame({
    path: `/api/executions/${executionId}/frames/xss-svg`,
    method: 'GET',
    params: { executionId, frameId: 'xss-svg' },
    user: ownerAuth,
  });
  assert.equal(svgRes.status, 404);
  assert.equal(svgRes.binary, undefined);
  assert.equal(svgRes.headers?.['Cache-Control'], 'no-store');

  // Oversized raster frame (> 512 KiB) blocked
  const bigRes = await handleGetExecutionFrame({
    path: `/api/executions/${executionId}/frames/too-big`,
    method: 'GET',
    params: { executionId, frameId: 'too-big' },
    user: ownerAuth,
  });
  assert.equal(bigRes.status, 404);
  assert.equal(bigRes.headers?.['Cache-Control'], 'no-store');

  // Valid raster frame returns 200 with private, no-store + nosniff (NOT 24h immutable!)
  const okRes = await routeRequest({
    path: `/api/executions/${encodeURIComponent(executionId)}/frames/valid-jpeg`,
    method: 'GET',
    user: ownerAuth,
  });
  assert.equal(okRes.status, 200);
  assert.equal(okRes.contentType, 'image/jpeg');
  assert.deepEqual(okRes.binary, jpegBytes);
  assert.equal(okRes.headers?.['Cache-Control'], 'private, no-store');
  assert.equal(okRes.headers?.['X-Content-Type-Options'], 'nosniff');

  // Single-decoded '%' in URL param works without URIError or double decoding
  const percentRes = await routeRequest({
    path: `/api/executions/${encodeURIComponent(executionId)}/frames/${encodeURIComponent('frame%literal')}`,
    method: 'GET',
    user: ownerAuth,
  });
  assert.equal(percentRes.status, 200);
  assert.deepEqual(percentRes.binary, jpegBytes);

  // Unencoded/malformed '%' sequence does not throw 500 URIError
  const rawPercentRes = await handleGetExecutionFrame({
    path: `/api/executions/${executionId}/frames/%E0%A4%A`,
    method: 'GET',
    params: { executionId, frameId: '%E0%A4%A' },
    user: ownerAuth,
  });
  assert.equal(rawPercentRes.status, 404);
  assert.equal(rawPercentRes.headers?.['Cache-Control'], 'no-store');
});

test('GET /api/environment-bridge/diagnostics/media enforces 401/403/423, no-store, and nosniff', async () => {
  const wav = makeValidWav();
  storeEnvironmentBridgeDiagnosticAudio('diag-sec-session', 'utt-1', wav);

  const ownerAuth = { userId: owner.id, username: owner.username, role: 'owner' as const, isAuthenticated: true };
  const stdAuth = { userId: standardUser.id, username: standardUser.username, role: 'standard' as const, isAuthenticated: true };
  const guestAuth = { userId: guestUser.id, username: guestUser.username, role: 'guest' as const, isAuthenticated: true };

  // 401 unauth
  const unauth = await handleEnvironmentBridgeDiagnosticMedia({
    path: '/api/environment-bridge/diagnostics/media',
    method: 'GET',
    query: { sessionId: 'diag-sec-session', kind: 'audio' },
    user: { ...ownerAuth, isAuthenticated: false },
  });
  assert.equal(unauth.status, 401);
  assert.equal(unauth.headers?.['Cache-Control'], 'no-store');

  // 401 revoked session
  const revoked = createSession(owner.id, 'owner');
  deleteSession(revoked.id);
  const revokedRes = await handleEnvironmentBridgeDiagnosticMedia({
    path: '/api/environment-bridge/diagnostics/media',
    method: 'GET',
    query: { sessionId: 'diag-sec-session', kind: 'audio' },
    sessionId: revoked.id,
    user: ownerAuth,
  });
  assert.equal(revokedRes.status, 401);
  assert.equal(revokedRes.headers?.['Cache-Control'], 'no-store');

  // 403 guest & standard
  for (const nonOwner of [guestAuth, stdAuth]) {
    const res = await handleEnvironmentBridgeDiagnosticMedia({
      path: '/api/environment-bridge/diagnostics/media',
      method: 'GET',
      query: { sessionId: 'diag-sec-session', kind: 'audio' },
      user: nonOwner,
    });
    assert.equal(res.status, 403);
    assert.equal(res.headers?.['Cache-Control'], 'no-store');
  }

  // 423 locked profile
  lockProfile(ownerRoot);
  try {
    const locked = await handleEnvironmentBridgeDiagnosticMedia({
      path: '/api/environment-bridge/diagnostics/media',
      method: 'GET',
      query: { sessionId: 'diag-sec-session', kind: 'audio' },
      user: ownerAuth,
    });
    assert.equal(locked.status, 423);
    assert.equal(locked.headers?.['Cache-Control'], 'no-store');
  } finally {
    unlockProfile(ownerRoot, 'owner-password');
  }

  // 200 unlocked owner
  const ok = await handleEnvironmentBridgeDiagnosticMedia({
    path: '/api/environment-bridge/diagnostics/media',
    method: 'GET',
    query: { sessionId: 'diag-sec-session', kind: 'audio' },
    user: ownerAuth,
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.contentType, 'audio/wav');
  assert.deepEqual(ok.binary, wav);
  assert.equal(ok.headers?.['Cache-Control'], 'private, no-store');
  assert.equal(ok.headers?.['X-Content-Type-Options'], 'nosniff');

  // 404 missing media has no-store
  const missing = await handleEnvironmentBridgeDiagnosticMedia({
    path: '/api/environment-bridge/diagnostics/media',
    method: 'GET',
    query: { sessionId: 'unknown-session', kind: 'audio' },
    user: ownerAuth,
  });
  assert.equal(missing.status, 404);
  assert.equal(missing.headers?.['Cache-Control'], 'no-store');
});

test('all 7 public service-token environment-bridge routes reject external/forwarded requests even in shared mode', async () => {
  process.env.MH_EXPOSURE_MODE = 'shared';
  const unauthUser = { userId: '', username: '', role: 'guest' as const, isAuthenticated: false };
  const authHeaders = { Authorization: `Bearer ${BRIDGE_TOKEN}` };

  const routes: Array<{ method: 'GET' | 'POST'; path: string; body?: unknown; rawBody?: Buffer }> = [
    { method: 'POST', path: '/api/environment-bridge/behavior-settings', body: {} },
    { method: 'POST', path: '/api/environment-bridge/diagnostics/audio', rawBody: makeValidWav() },
    { method: 'POST', path: '/api/environment-bridge/telemetry', body: { sessionId: 'robot-1' } },
    { method: 'POST', path: '/api/environment-bridge/observation', body: {} },
    { method: 'GET', path: '/api/environment-bridge/stream?sessionId=robot-1' },
    { method: 'POST', path: '/api/environment-bridge/visual-result', body: {} },
    { method: 'POST', path: '/api/environment-bridge/action-result', body: {} },
  ];

  const externalHeaderSets: Array<Record<string, string>> = [
    { ...authHeaders, Host: 'public.example.com' },
    { ...authHeaders, Host: '127.0.0.1:4321', 'CF-Connecting-IP': '203.0.113.10' },
    { ...authHeaders, Host: '127.0.0.1:4321', 'CF-Ray': '8a9b-SJC' },
    { ...authHeaders, Host: '127.0.0.1:4321', 'X-Forwarded-For': '203.0.113.10, 127.0.0.1' },
    { ...authHeaders, Host: '127.0.0.1:4321', 'X-Forwarded-Host': 'public.example.com' },
    { ...authHeaders, Host: '127.0.0.1:4321', 'X-Real-IP': '198.51.100.7' },
    { ...authHeaders, Host: '127.0.0.1:4321', Origin: 'https://public.example.com' },
  ];

  for (const route of routes) {
    for (const headers of externalHeaderSets) {
      const res = await routeRequest({
        method: route.method,
        path: route.path,
        body: route.body,
        rawBody: route.rawBody,
        headers,
        user: unauthUser,
      });
      assert.equal(res.status, 403, `${route.method} ${route.path} with ${JSON.stringify(headers)} must be blocked`);
      assert.equal(res.headers?.['Cache-Control'], 'no-store');
    }
  }

  // Direct handler calls also reject forwarded headers and attach no-store on 401/503
  const directForwarded = await handleEnvironmentBridgeTelemetry({
    method: 'POST',
    path: '/api/environment-bridge/telemetry',
    headers: { ...authHeaders, 'X-Forwarded-For': '203.0.113.42' },
    body: { sessionId: 'robot-1' },
    user: unauthUser,
  });
  assert.equal(directForwarded.status, 403);
  assert.equal(directForwarded.headers?.['Cache-Control'], 'no-store');

  const wrongToken = await handleEnvironmentBridgeTelemetry({
    method: 'POST',
    path: '/api/environment-bridge/telemetry',
    headers: { Host: '127.0.0.1:4321', Authorization: 'Bearer short' },
    body: { sessionId: 'robot-1' },
    user: unauthUser,
  });
  assert.equal(wrongToken.status, 401);
  assert.equal(wrongToken.headers?.['Cache-Control'], 'no-store');

  delete process.env.MH_ENVIRONMENT_BRIDGE_TOKEN;
  const unconfigured = await handleEnvironmentBridgeTelemetry({
    method: 'POST',
    path: '/api/environment-bridge/telemetry',
    headers: { Host: '127.0.0.1:4321', Authorization: `Bearer ${BRIDGE_TOKEN}` },
    body: { sessionId: 'robot-1' },
    user: unauthUser,
  });
  assert.equal(unconfigured.status, 503);
  assert.equal(unconfigured.headers?.['Cache-Control'], 'no-store');
});

test('JSON POST bridge handlers reject prototype pollution, non-plain objects, oversized arrays, map locked profiles to 423, return 409 for displayLifecycle without owner, and emit post-persistence audit', async () => {
  const unauthUser = { userId: '', username: '', role: 'guest' as const, isAuthenticated: false };
  const authHeaders = { Host: '127.0.0.1:4321', Authorization: `Bearer ${BRIDGE_TOKEN}` };
  const protoTop = JSON.parse('{"__proto__":{"polluted":true}}');
  const protoNested = JSON.parse('{"sessionId":"robot-1","nested":{"constructor":{"prototype":{"polluted":true}}}}');

  const jsonHandlers: Array<[string, (req: UnifiedRequest) => Promise<any>]> = [
    ['behavior-settings', handleEnvironmentBridgeBehaviorSettings],
    ['observation', handleEnvironmentBridgeObservation],
    ['visual-result', handleEnvironmentBridgeVisualResult],
    ['telemetry', handleEnvironmentBridgeTelemetry],
    ['action-result', handleEnvironmentBridgeActionResult],
  ];

  for (const [name, handler] of jsonHandlers) {
    for (const badBody of [[], null, 'text', 42, protoTop, protoNested]) {
      const res = await handler({
        method: 'POST',
        path: `/api/environment-bridge/${name}`,
        headers: authHeaders,
        body: badBody,
        user: unauthUser,
      });
      assert.equal(res.status, 400, `${name} must reject ${JSON.stringify(badBody)}`);
      assert.equal(res.headers?.['Cache-Control'], 'no-store');
    }
  }
  assert.equal(({} as Record<string, unknown>).polluted, undefined);

  // Bounded visuals[] and text[] on observation
  const baseObs = {
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    sessionId: 'robot-1',
    timestamp: new Date().toISOString(),
    capabilities: { actions: [] },
  };
  const tooManyVisuals = await handleEnvironmentBridgeObservation({
    method: 'POST',
    path: '/api/environment-bridge/observation',
    headers: authHeaders,
    body: { ...baseObs, visuals: Array.from({ length: 17 }, (_, i) => ({ id: `f-${i}`, timestamp: baseObs.timestamp })) },
    user: unauthUser,
  });
  assert.equal(tooManyVisuals.status, 400);
  assert.equal(tooManyVisuals.headers?.['Cache-Control'], 'no-store');

  const tooManyTexts = await handleEnvironmentBridgeObservation({
    method: 'POST',
    path: '/api/environment-bridge/observation',
    headers: authHeaders,
    body: { ...baseObs, text: Array.from({ length: 65 }, (_, i) => ({ id: `t-${i}`, source: 'player', text: 'hi', timestamp: baseObs.timestamp })) },
    user: unauthUser,
  });
  assert.equal(tooManyTexts.status, 400);

  // Bounded connections[] on telemetry
  const tooManyConnections = await handleEnvironmentBridgeTelemetry({
    method: 'POST',
    path: '/api/environment-bridge/telemetry',
    headers: authHeaders,
    body: {
      connections: Array.from({ length: 65 }, (_, i) => ({
        endpoint: `ws://host-${i}:8790`,
        connected: false,
        active: false,
      })),
    },
    user: unauthUser,
  });
  assert.equal(tooManyConnections.status, 400);
  assert.equal(tooManyConnections.headers?.['Cache-Control'], 'no-store');

  // displayLifecycle without active owner returns 409 (not 400)
  const displayNoOwner = await handleEnvironmentBridgeTelemetry({
    method: 'POST',
    path: '/api/environment-bridge/telemetry',
    headers: authHeaders,
    body: { sessionId: 'robot-1', displayLifecycle: { utteranceId: 'utt-1', stage: 'processing' } },
    user: unauthUser,
  });
  assert.equal(displayNoOwner.status, 409);
  assert.equal(displayNoOwner.headers?.['Cache-Control'], 'no-store');

  // behavior-settings: locked profile -> 423 (never 500), unlocked -> 200 + post-persistence audit()
  const ownerSession = createSession(owner.id, 'owner');
  selectAuthenticatedSession(ownerSession.id);
  lockProfile(ownerRoot);
  try {
    const lockedSettings = await handleEnvironmentBridgeBehaviorSettings({
      method: 'POST',
      path: '/api/environment-bridge/behavior-settings',
      headers: authHeaders,
      body: { enabled: false },
      user: unauthUser,
    });
    assert.equal(lockedSettings.status, 423);
    assert.equal(lockedSettings.headers?.['Cache-Control'], 'no-store');
  } finally {
    unlockProfile(ownerRoot, 'owner-password');
  }

  setAuditEnabled(true);
  try {
    const auditLogFile = path.join(systemPaths.logs, 'audit', `${new Date().toISOString().slice(0, 10)}.ndjson`);
    const readBehaviorAudits = () => fs.existsSync(auditLogFile)
      ? fs.readFileSync(auditLogFile, 'utf8').trim().split('\n').filter(Boolean)
          .map(line => JSON.parse(line))
          .filter(entry => entry.event === 'environment_bridge_behavior_settings_updated')
      : [];
    const beforeCount = readBehaviorAudits().length;

    const disableRes = await handleEnvironmentBridgeBehaviorSettings({
      method: 'POST',
      path: '/api/environment-bridge/behavior-settings',
      headers: authHeaders,
      body: { enabled: false },
      user: unauthUser,
    });
    assert.equal(disableRes.status, 200);
    assert.equal(disableRes.headers?.['Cache-Control'], 'no-store');
    assert.equal(disableRes.data.enabled, false);

    const enableRes = await handleEnvironmentBridgeBehaviorSettings({
      method: 'POST',
      path: '/api/environment-bridge/behavior-settings',
      headers: authHeaders,
      body: { enabled: true },
      user: unauthUser,
    });
    assert.equal(enableRes.status, 200);
    assert.equal(enableRes.headers?.['Cache-Control'], 'no-store');
    assert.equal(enableRes.data.enabled, true);

    const audits = readBehaviorAudits();
    assert.equal(audits.length, beforeCount + 2);
    assert.equal(audits[beforeCount].actor, owner.username);
    assert.equal(audits[beforeCount].details.enabled, false);
    assert.equal(typeof audits[beforeCount].details.cancelledExecutionCount, 'number');
    assert.equal(typeof audits[beforeCount].details.cancelledCommandCount, 'number');
    assert.equal(audits[beforeCount + 1].details.enabled, true);
  } finally {
    setAuditEnabled(false);
    deleteSession(ownerSession.id);
  }

  // Diagnostic audio rejects bad WAV with 400 and no-store
  const badWav = await handleEnvironmentBridgeDiagnosticAudio({
    method: 'POST',
    path: '/api/environment-bridge/diagnostics/audio',
    headers: {
      ...authHeaders,
      'X-Environment-Session-Id': 'robot-1',
      'X-Environment-Utterance-Id': 'utt-bad',
    },
    rawBody: Buffer.from('not-a-wav'),
    user: unauthUser,
  });
  assert.equal(badWav.status, 400);
  assert.equal(badWav.headers?.['Cache-Control'], 'no-store');

  // Unexpected internal errors in action-result admission never leak host paths and keep no-store
  const { getQueueManager } = await import('../../queue/unified-queue-manager.js');
  const mgr = getQueueManager();
  const cmdActionId = randomUUID();
  const cmdTask = mgr.enqueue({
    type: 'environment_command',
    handler: 'environment.command',
    username: owner.username,
    input: { id: cmdActionId, sessionId: 'robot-1', type: 'requestMotion', description: 'nod' },
  });
  try {
    const leakedPathRes = await handleEnvironmentBridgeActionResult(
      {
        method: 'POST',
        path: '/api/environment-bridge/action-result',
        headers: authHeaders,
        body: { actionId: cmdActionId, type: 'status', message: 'Progress' },
        user: unauthUser,
      },
      async () => {
        throw new Error('ENOENT: open /home/secret-user/profiles/owner/buffer.json failed');
      },
    );
    assert.equal(leakedPathRes.status, 500);
    assert.equal(leakedPathRes.headers?.['Cache-Control'], 'no-store');
    assert.equal(String(leakedPathRes.error).includes('/home/secret-user'), false);
    assert.equal(String(leakedPathRes.error).includes('ENOENT'), false);

    // Locked profile error during Robot Buffer admission maps to 423 with no-store
    const lockedAdmitRes = await handleEnvironmentBridgeActionResult(
      {
        method: 'POST',
        path: '/api/environment-bridge/action-result',
        headers: authHeaders,
        body: { actionId: cmdActionId, type: 'status', message: 'Progress 2' },
        user: unauthUser,
      },
      async () => {
        throw new Error('Profile is locked. Please unlock with your encryption password.');
      },
    );
    assert.equal(lockedAdmitRes.status, 423);
    assert.equal(lockedAdmitRes.headers?.['Cache-Control'], 'no-store');
  } finally {
    mgr.cancel(cmdTask.id, 'security fixture complete');
  }
});

test('GET /api/environment-bridge/stream enforces whitespace sessionId rejection, no-store, pre-aborted short-circuit, and heartbeat token revocation', async (t) => {
  const unauthUser = { userId: '', username: '', role: 'guest' as const, isAuthenticated: false };
  const authHeaders = { Host: '127.0.0.1:4321', Authorization: `Bearer ${BRIDGE_TOKEN}` };

  // Whitespace-only & control-char sessionId -> 400 with no-store
  for (const sessionId of ['', '   ', '\t\n', 'bad\x00id']) {
    const badRes = await handleEnvironmentBridgeStream({
      method: 'GET',
      path: '/api/environment-bridge/stream',
      headers: authHeaders,
      query: { sessionId },
      user: unauthUser,
    });
    assert.equal(badRes.status, 400);
    assert.equal(badRes.headers?.['Cache-Control'], 'no-store');
  }

  // Pre-aborted signal returns immediately without subscribing
  const preAborted = new AbortController();
  preAborted.abort();
  const abortedSession = `aborted-${randomUUID()}`;
  const preRes = await handleEnvironmentBridgeStream({
    method: 'GET',
    path: '/api/environment-bridge/stream',
    headers: authHeaders,
    query: { sessionId: abortedSession },
    signal: preAborted.signal,
    user: unauthUser,
  });
  assert.equal(preRes.status, 200);
  assert.equal(preRes.headers?.['Cache-Control'], 'no-store');
  assert.equal(preRes.headers?.['X-Accel-Buffering'], 'no');
  const preIter = preRes.stream![Symbol.asyncIterator]();
  assert.equal((await preIter.next()).done, true);
  assert.equal(getEnvironmentActionSubscriberCount(abortedSession), 0);

  // Heartbeat re-verifies bridge token and closes stream cleanly when token rotates
  writeEnvironmentBridgeState({
    enabled: true,
    updatedAt: new Date().toISOString(),
    feedback: [],
    sessions: {},
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const liveSession = `revoked-stream-${randomUUID()}`;
  const controller = new AbortController();
  const streamRes = await handleEnvironmentBridgeStream({
    method: 'GET',
    path: '/api/environment-bridge/stream',
    headers: authHeaders,
    query: { sessionId: liveSession },
    signal: controller.signal,
    user: unauthUser,
  });
  assert.equal(streamRes.status, 200);
  assert.equal(streamRes.headers?.['Cache-Control'], 'no-store');
  assert.equal(streamRes.headers?.['X-Accel-Buffering'], 'no');

  const iter = streamRes.stream![Symbol.asyncIterator]();
  try {
    const connected = await iter.next();
    assert.equal(connected.done, false);
    assert.match(connected.value, /^event: connected/m);
    assert.equal(getEnvironmentActionSubscriberCount(liveSession), 1);

    // First heartbeat succeeds while token is valid
    const beatPromise = iter.next();
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(15_000);
    const beat = await beatPromise;
    assert.equal(beat.done, false);
    assert.match(beat.value, /^event: heartbeat/m);

    // Rotate bridge token: next heartbeat must emit event: error and terminate stream cleanly
    process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = 'rotated-different-token';
    const revokedPromise = iter.next();
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(15_000);
    const revokedFrame = await revokedPromise;
    assert.equal(revokedFrame.done, false);
    assert.match(revokedFrame.value, /^event: error/m);
    assert.match(revokedFrame.value, /service token required/i);

    const endFrame = await iter.next();
    assert.equal(endFrame.done, true);
    assert.equal(getEnvironmentActionSubscriberCount(liveSession), 0);
  } finally {
    t.mock.timers.reset();
    controller.abort();
    await iter.return?.();
  }
});
