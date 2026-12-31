import assert from 'node:assert/strict';
import dns from 'node:dns';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, mock, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-remote-server-sec-'));
process.env.METAHUMAN_ROOT = root;

const { setAuditEnabled } = await import('../../system/audit.js');
const { eventBus } = await import('../../infrastructure/event-bus/client.js');
const { withUserContext } = await import('../../storage/context.js');
const { createUser, updateUserMetadata } = await import('../../auth/users.js');
const { initializeEncryption, lockProfile, unlockProfile } = await import('../../security/encryption.js');
const { getProfilePaths } = await import('../../storage/paths.js');
const {
  loadRemoteServerCredentials,
  saveRemoteServerCredentials,
  deleteRemoteServerCredentials,
  loadUserCredentials,
  saveUserCredentials,
} = await import('../../models/llm-config.js');
const {
  isDisallowedRemoteHost,
  validateRemoteServerUrl,
  assertResolvedRemoteHostSafe,
  isValidRemoteSessionId,
  fetchRemoteModels,
  handleRemoteServerHealth,
  handleRemoteServerTest,
  handleRemoteServerConnect,
  handleRemoteServerDisconnect,
} = await import('./remote-server.js');
const { handleGetServerInfo } = await import('./server-info.js');
const { callProvider } = await import('../../providers/bridge.js');

setAuditEnabled(false);
eventBus.disconnect();

after(() => {
  eventBus.disconnect();
  fs.rmSync(root, { recursive: true, force: true });
});

const ownerAccount = createUser('remote-sec-owner', 'owner-pass-123', 'owner');
const ownerUser = {
  userId: ownerAccount.id,
  username: ownerAccount.username,
  role: 'owner' as const,
  isAuthenticated: true,
};
const stdAccount = createUser('remote-sec-standard', 'std-pass-123', 'standard');
const stdUser = {
  userId: stdAccount.id,
  username: stdAccount.username,
  role: 'standard' as const,
  isAuthenticated: true,
};
const guestUser = {
  userId: 'guest-id',
  username: 'guest',
  role: 'guest' as const,
  isAuthenticated: true,
};
const unauthUser = {
  userId: '',
  username: '',
  role: 'guest' as const,
  isAuthenticated: false,
};

async function startFixtureServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void,
): Promise<{ url: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => handler(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as import('node:net').AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}

test('server-info and all remote-server handlers enforce owner auth even when called directly', async () => {
  // handleGetServerInfo fails closed when req is omitted or non-owner
  assert.equal((await handleGetServerInfo()).status, 401);
  assert.equal((await handleGetServerInfo({ method: 'GET', path: '/api/server-info', user: unauthUser })).status, 401);
  assert.equal((await handleGetServerInfo({ method: 'GET', path: '/api/server-info', user: guestUser })).status, 403);
  assert.equal((await handleGetServerInfo({ method: 'GET', path: '/api/server-info', user: stdUser })).status, 403);
  assert.equal((await handleGetServerInfo({ method: 'GET', path: '/api/server-info', user: ownerUser })).status, 200);

  // All 4 remote-server handlers enforce 401 for unauth and 403 for guest & standard
  const directCalls = [
    (user: typeof ownerUser | typeof stdUser | typeof guestUser | typeof unauthUser) =>
      handleRemoteServerHealth({ method: 'GET', path: '/api/remote-server/health', query: { serverUrl: 'http://127.0.0.1:4321' }, user }),
    (user: typeof ownerUser | typeof stdUser | typeof guestUser | typeof unauthUser) =>
      handleRemoteServerTest({ method: 'POST', path: '/api/remote-server/test', body: { serverUrl: 'http://127.0.0.1:4321' }, user }),
    (user: typeof ownerUser | typeof stdUser | typeof guestUser | typeof unauthUser) =>
      handleRemoteServerConnect({ method: 'POST', path: '/api/remote-server/connect', body: { serverUrl: 'http://127.0.0.1:4321' }, user }),
    (user: typeof ownerUser | typeof stdUser | typeof guestUser | typeof unauthUser) =>
      handleRemoteServerDisconnect({ method: 'DELETE', path: '/api/remote-server/disconnect', user }),
  ];

  for (const invoke of directCalls) {
    assert.equal((await invoke(unauthUser)).status, 401);
    assert.equal((await invoke(guestUser)).status, 403);
    assert.equal((await invoke(stdUser)).status, 403);
  }
});

test('SSRF host validation blocks trailing-dot metadata, AWS IPv6 IMDS, normalized IPv6/IPv4 metadata, and DNS rebinding', async () => {
  const disallowedUrls = [
    'http://metadata.google.internal',
    'http://metadata.google.internal.',
    'http://metadata.google.internal...',
    'http://sub.metadata.google.internal.',
    'http://[fd00:ec2::254]',
    'http://[FD00:0EC2:0000:0000:0000:0000:0000:0254]:8080',
    'http://169.254.169.254',
    'http://[::ffff:169.254.169.254]',
    'http://[0:0:0:0:0:ffff:169.254.169.254]',
    'http://[::ffff:a9fe:a9fe]',
    'http://[0:0:0:0:0:ffff:a9fe:a9fe]',
    'http://[::ffff:0:169.254.169.254]',
    'http://[64:ff9b::169.254.169.254]',
    'http://[::a9fe:a9fe]',
    'http://[fe80::1]',
    'http://[febf:ffff::1]',
    'http://0.0.0.0:4321',
    'http://[::]',
    'http://[0:0:0:0:0:0:0:0]',
    'http://[::ffff:0.0.0.0]',
  ];

  for (const badUrl of disallowedUrls) {
    const result = validateRemoteServerUrl(badUrl);
    assert.equal(result.ok, false, `validateRemoteServerUrl must reject ${badUrl}`);
  }

  // Raw host checks including IPv6 zone identifiers
  assert.equal(isDisallowedRemoteHost('fe80::1%eth0'), true);
  assert.equal(isDisallowedRemoteHost('fd00:ec2::254'), true);
  assert.equal(isDisallowedRemoteHost('metadata.google.internal.'), true);

  // Legitimate LAN / Tailscale / loopback compute servers remain allowed
  for (const goodUrl of [
    'http://127.0.0.1:4321',
    'http://[::1]:4321',
    'http://192.168.1.50:4321',
    'http://10.0.0.5:4321',
    'http://100.64.10.20:4321',
    'https://[fd7a:115c:a1e0::1]:4321',
  ]) {
    const result = validateRemoteServerUrl(goodUrl);
    assert.equal(result.ok, true, `validateRemoteServerUrl must allow ${goodUrl}`);
    await assertResolvedRemoteHostSafe(goodUrl);
  }

  // Async DNS rebinding checks reject if ANY resolved IP is disallowed
  const rebindingIps = [
    [{ address: '169.254.169.254', family: 4 }],
    [{ address: '93.184.216.34', family: 4 }, { address: '169.254.169.254', family: 4 }],
    [{ address: 'fd00:ec2::254', family: 6 }],
    [{ address: 'fe80::1%eth0', family: 6 }],
    [{ address: '0.0.0.0', family: 4 }],
    [{ address: '::', family: 6 }],
    [{ address: '::ffff:169.254.169.254', family: 6 }],
  ];
  for (const addresses of rebindingIps) {
    await assert.rejects(
      () => assertResolvedRemoteHostSafe('http://rebind.attacker.example:4321', async () => addresses),
      /disallowed host/i,
      `Expected DNS rebinding rejection for ${JSON.stringify(addresses)}`,
    );
  }

  // Verify DNS rebinding blocks handler BEFORE fetch is called
  const lookupMock = mock.method(dns.promises, 'lookup', async () => [
    { address: 'fd00:ec2::254', family: 6 },
  ]);
  const prevFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = (async () => {
    fetchCalled = true;
    throw new Error('fetch must not be called for disallowed DNS resolution');
  }) as typeof fetch;
  try {
    const healthRes = await handleRemoteServerHealth({
      method: 'GET',
      path: '/api/remote-server/health',
      query: { serverUrl: 'http://rebind.attacker.example:4321' },
      user: ownerUser,
    });
    assert.equal(healthRes.status, 400);
    assert.equal(fetchCalled, false);

    const testRes = await handleRemoteServerTest({
      method: 'POST',
      path: '/api/remote-server/test',
      body: { serverUrl: 'http://rebind.attacker.example:4321' },
      user: ownerUser,
    });
    assert.equal(testRes.status, 400);
    assert.equal(fetchCalled, false);

    const connectRes = await handleRemoteServerConnect({
      method: 'POST',
      path: '/api/remote-server/connect',
      body: { serverUrl: 'http://rebind.attacker.example:4321', username: 'u', password: 'p' },
      user: ownerUser,
    });
    assert.equal(connectRes.status, 400);
    assert.equal(fetchCalled, false);
  } finally {
    lookupMock.mock.restore();
    globalThis.fetch = prevFetch;
  }
});

test('outbound remote-server fetches block HTTP redirects on health, models, login, and provider bridge', async () => {
  let redirectTargetHit = false;
  const targetServer = await startFixtureServer((_req, res) => {
    redirectTargetHit = true;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ secret: 'SHOULD_NEVER_BE_REACHED' }));
  });

  const redirectPaths = new Set<string>();
  const redirector = await startFixtureServer((req, res) => {
    const urlPath = req.url || '/';
    if (redirectPaths.has(urlPath)) {
      res.writeHead(302, { Location: `${targetServer.url}/meta` });
      res.end();
      return;
    }
    if (urlPath === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ registryVersion: '1.0.0' }));
      return;
    }
    if (urlPath === '/api/llm-backend/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ available: { ollama: { running: true, model: 'base-model' } } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({}));
  });

  try {
    // 1. /api/status redirect rejected by handleRemoteServerHealth
    redirectPaths.clear();
    redirectPaths.add('/api/status');
    const healthRes = await handleRemoteServerHealth({
      method: 'GET',
      path: '/api/remote-server/health',
      query: { serverUrl: redirector.url },
      user: ownerUser,
    });
    assert.equal(healthRes.status, 200);
    assert.equal(healthRes.data.healthy, false);
    assert.equal(redirectTargetHit, false);

    // 2. /api/llm-backend/status redirect rejected by fetchRemoteModels
    redirectPaths.clear();
    redirectPaths.add('/api/llm-backend/status');
    const modelsRes = await fetchRemoteModels(redirector.url, { sessionId: 'valid-session-12345' });
    assert.equal(modelsRes.success, false);
    assert.equal(redirectTargetHit, false);

    // 3. /api/ollama/models & /api/model-registry redirects rejected by fetchRemoteModels
    redirectPaths.clear();
    redirectPaths.add('/api/ollama/models');
    redirectPaths.add('/api/model-registry');
    const secondaryModelsRes = await fetchRemoteModels(redirector.url, { sessionId: 'valid-session-12345' });
    assert.equal(secondaryModelsRes.success, true);
    assert.equal(redirectTargetHit, false);

    // 4. /api/auth/login redirect rejected by handleRemoteServerConnect
    redirectPaths.clear();
    redirectPaths.add('/api/auth/login');
    const connectRes = await handleRemoteServerConnect({
      method: 'POST',
      path: '/api/remote-server/connect',
      body: {
        serverUrl: redirector.url,
        username: 'remote-owner',
        password: 'super-secret-password',
        saveCredentials: false,
      },
      user: ownerUser,
    });
    assert.equal(connectRes.status, 502);
    assert.equal(redirectTargetHit, false);

    // 5. /api/llm/chat redirect rejected by callRemoteServerProvider in providers/bridge.ts
    redirectPaths.clear();
    redirectPaths.add('/api/llm/chat');
    saveRemoteServerCredentials(ownerUser.username, redirector.url, 'valid-session-12345', 'remote-owner');
    await withUserContext(ownerUser, async () => {
      await assert.rejects(
        () => callProvider('remote-server', [{ role: 'user', content: 'hi' }], { model: 'test' }),
      );
    });
    assert.equal(redirectTargetHit, false);
  } finally {
    await deleteRemoteServerCredentials(ownerUser.username);
    await redirector.close();
    await targetServer.close();
  }
});

test('cookie-safe sessionId validation, zero secret logging, bounded error reads, login timeout signal, and saveCredentials contract', async () => {
  // Unit checks for cookie-safe sessionId validator
  assert.equal(isValidRemoteSessionId('valid_session.token-1234~abc'), true);
  for (const bad of [
    '',
    'short',
    'has\r\nX-Injected: 1',
    'valid1234; admin=true',
    'valid 1234 space',
    'a'.repeat(257),
    12345678,
    null,
    undefined,
  ]) {
    assert.equal(isValidRemoteSessionId(bad), false, `Expected invalid sessionId: ${String(bad)}`);
  }

  // fetchRemoteModels rejects unsafe sessionId without issuing fetch
  const prevFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = (async () => {
    fetchCalled = true;
    throw new Error('fetch must not be called with unsafe sessionId');
  }) as typeof fetch;
  try {
    const res = await fetchRemoteModels('http://127.0.0.1:4321', { sessionId: 'bad12345; injected=1' });
    assert.equal(res.success, false);
    assert.match(res.error || '', /invalid remote session/i);
    assert.equal(fetchCalled, false);
  } finally {
    globalThis.fetch = prevFetch;
  }

  let loginMode: 'bad-session' | 'huge-error' | 'good' = 'bad-session';
  const goodSession = 'secretSessionToken_9876543210';
  let receivedCookies: string[] = [];
  let receivedAuthHeaders: string[] = [];

  const server = await startFixtureServer((req, res) => {
    if (req.headers.authorization) receivedAuthHeaders.push(String(req.headers.authorization));
    if (req.headers.cookie) receivedCookies.push(String(req.headers.cookie));

    if (req.url === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ registryVersion: '2.0.0' }));
      return;
    }
    if (req.url === '/api/auth/login') {
      if (loginMode === 'bad-session') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          sessionId: 'evil1234\r\nX-Injected: yes; other=1',
          user: { username: 'remote-admin' },
          sensitiveExtra: 'LEAK_CHECK_RAW_LOGIN_DATA',
        }));
        return;
      }
      if (loginMode === 'huge-error') {
        res.writeHead(500, { 'Content-Type': 'text/plain' });
        res.end(`bad\r\nline\t` + 'X'.repeat(50_000));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        sessionId: goodSession,
        user: { username: 'remote-admin' },
        rawTokenField: 'DO_NOT_LOG_LOGIN_DATA',
      }));
      return;
    }
    if (req.url === '/api/llm-backend/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ available: { ollama: { running: true, model: 'remote-qwen' } } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ models: [], availableModels: [] }));
  });

  const logs: string[] = [];
  const logMock = mock.method(console, 'log', (...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });
  const errMock = mock.method(console, 'error', (...args: unknown[]) => {
    logs.push(args.map(String).join(' '));
  });

  try {
    // 1. Malformed sessionId rejected with 502, never stored, and raw loginData never logged
    loginMode = 'bad-session';
    const badRes = await handleRemoteServerConnect({
      method: 'POST',
      path: '/api/remote-server/connect',
      body: { serverUrl: server.url, username: 'admin', password: 'pw', saveCredentials: true },
      user: ownerUser,
    });
    assert.equal(badRes.status, 502);
    assert.equal(loadRemoteServerCredentials(ownerUser.username), null);
    assert.equal(logs.some(line => line.includes('LEAK_CHECK_RAW_LOGIN_DATA')), false);

    // 2. Huge login error body is bounded and stripped of CRLF
    loginMode = 'huge-error';
    const hugeErrRes = await handleRemoteServerConnect({
      method: 'POST',
      path: '/api/remote-server/connect',
      body: { serverUrl: server.url, username: 'admin', password: 'pw', saveCredentials: false },
      user: ownerUser,
    });
    assert.equal(hugeErrRes.status, 200);
    assert.equal(hugeErrRes.data.success, false);
    assert.ok(hugeErrRes.data.error.length <= 300, `Error text must be bounded, got length ${hugeErrRes.data.error.length}`);
    assert.equal(/[\r\n]/.test(hugeErrRes.data.error), false, 'Error text must sanitize CRLF');

    // 3. Valid login with saveCredentials: false returns saved: false, sessionSaved: false,
    // does NOT persist credentials, and NEVER logs sessionId prefix or loginData!
    loginMode = 'good';
    logs.length = 0;
    receivedCookies = [];
    receivedAuthHeaders = [];
    const noSaveRes = await handleRemoteServerConnect({
      method: 'POST',
      path: '/api/remote-server/connect',
      body: { serverUrl: server.url, username: 'admin', password: 'pw', saveCredentials: false },
      user: ownerUser,
    });
    assert.equal(noSaveRes.status, 200);
    assert.equal(noSaveRes.data.success, true);
    assert.equal(noSaveRes.data.saved, false);
    assert.equal(noSaveRes.data.sessionSaved, false);
    assert.equal(loadRemoteServerCredentials(ownerUser.username), null);
    assert.equal(receivedAuthHeaders.length, 0, 'Must never send Authorization: Basic');
    assert.ok(receivedCookies.includes(`mh_session=${goodSession}`));
    assert.equal(logs.some(line => line.includes(goodSession.slice(0, 8))), false, 'Must never log partial sessionId');
    assert.equal(logs.some(line => line.includes('DO_NOT_LOG_LOGIN_DATA')), false, 'Must never dump loginData');

    // 4. Verify AbortSignal is passed to POST /api/auth/login
    const nativeFetch = globalThis.fetch;
    let loginFetchInit: RequestInit | undefined;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith('/api/auth/login')) {
        loginFetchInit = init;
      }
      return nativeFetch(input, init);
    }) as typeof fetch;
    try {
      const saveRes = await handleRemoteServerConnect({
        method: 'POST',
        path: '/api/remote-server/connect',
        body: { serverUrl: server.url, username: 'admin', password: 'pw', saveCredentials: true },
        user: ownerUser,
      });
      assert.equal(saveRes.status, 200);
      assert.equal(saveRes.data.saved, true);
      assert.equal(saveRes.data.sessionSaved, true);
      assert.ok(loginFetchInit?.signal instanceof AbortSignal, 'POST /api/auth/login must pass AbortController signal');
      assert.equal(loginFetchInit?.redirect, 'error', 'POST /api/auth/login must pass redirect: error');
    } finally {
      globalThis.fetch = nativeFetch;
    }
  } finally {
    logMock.mock.restore();
    errMock.mock.restore();
    await deleteRemoteServerCredentials(ownerUser.username);
    await server.close();
  }
});

test('handleRemoteServerTest removes Basic Auth, supports Unicode passwords via login, and never masks failed credential tests', async () => {
  let loginShouldSucceed = false;
  let modelsShouldSucceed = true;
  const authHeaders: string[] = [];
  const receivedBodies: Array<{ username?: string; password?: string }> = [];

  const server = await startFixtureServer((req, res, body) => {
    if (req.headers.authorization) authHeaders.push(String(req.headers.authorization));

    if (req.url === '/api/status') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ registryVersion: '1.0.0' }));
      return;
    }
    if (req.url === '/api/auth/login') {
      receivedBodies.push(JSON.parse(body));
      if (!loginShouldSucceed) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid credentials' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ sessionId: 'unicodeTestSession_12345', user: { username: 'owner' } }));
      return;
    }
    if (req.url === '/api/llm-backend/status') {
      if (!modelsShouldSucceed || req.headers.cookie !== 'mh_session=unicodeTestSession_12345') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Unauthorized' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ available: { llamaCpp: { running: true, model: 'qwen-test' } } }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ models: [], availableModels: [] }));
  });

  try {
    // 1. Failed login when credentials supplied MUST return success: false (even though /api/status is healthy!)
    loginShouldSucceed = false;
    const failedLoginRes = await handleRemoteServerTest({
      method: 'POST',
      path: '/api/remote-server/test',
      body: { serverUrl: server.url, username: 'owner', password: 'wrong-password-🔐' },
      user: ownerUser,
    });
    assert.equal(failedLoginRes.status, 200);
    assert.equal(failedLoginRes.data.success, false);
    assert.equal(failedLoginRes.data.needsAuth, true);
    assert.equal(authHeaders.length, 0, 'Must never send Authorization: Basic');

    // 2. Login succeeds, but model endpoint rejects -> MUST return success: false
    loginShouldSucceed = true;
    modelsShouldSucceed = false;
    const failedModelsRes = await handleRemoteServerTest({
      method: 'POST',
      path: '/api/remote-server/test',
      body: { serverUrl: server.url, username: 'owner', password: 'pässwörd-🔐' },
      user: ownerUser,
    });
    assert.equal(failedModelsRes.status, 200);
    assert.equal(failedModelsRes.data.success, false);
    assert.equal(authHeaders.length, 0);

    // 3. Unicode password login + cookie model fetch succeeds without saving credentials
    loginShouldSucceed = true;
    modelsShouldSucceed = true;
    const okRes = await handleRemoteServerTest({
      method: 'POST',
      path: '/api/remote-server/test',
      body: { serverUrl: server.url, username: 'owner', password: 'pässwörd-🔐' },
      user: ownerUser,
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.data.success, true);
    assert.equal(okRes.data.models.length, 1);
    assert.equal(receivedBodies.at(-1)?.password, 'pässwörd-🔐');
    assert.equal(authHeaders.length, 0);
    assert.equal(loadRemoteServerCredentials(ownerUser.username), null, 'test endpoint must not save credentials');
  } finally {
    await server.close();
  }
});

test('handleRemoteServerHealth fallback resolves URL from authenticated user profile rather than global llm-backend.json', async () => {
  let profileServerHit = false;
  let globalServerHit = false;

  const profileServer = await startFixtureServer((req, res) => {
    if (req.url === '/api/status') {
      profileServerHit = true;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ registryVersion: 'profile-server' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  const globalServer = await startFixtureServer((_req, res) => {
    globalServerHit = true;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ registryVersion: 'global-server' }));
  });

  const globalBackendPath = path.join(root, 'etc', 'llm-backend.json');
  fs.mkdirSync(path.dirname(globalBackendPath), { recursive: true });
  fs.writeFileSync(globalBackendPath, JSON.stringify({
    activeBackend: 'remote',
    remote: { provider: 'server', serverUrl: globalServer.url },
  }));

  try {
    // Without user profile creds, global etc/llm-backend.json must NOT be used as fallback
    const noCredsRes = await handleRemoteServerHealth({
      method: 'GET',
      path: '/api/remote-server/health',
      query: {},
      user: ownerUser,
    });
    assert.equal(noCredsRes.status, 400);
    assert.equal(globalServerHit, false);

    // With user profile creds, fallback hits the user's saved serverUrl
    saveRemoteServerCredentials(ownerUser.username, profileServer.url, 'profileSession_123456', 'owner');
    const withCredsRes = await handleRemoteServerHealth({
      method: 'GET',
      path: '/api/remote-server/health',
      query: {},
      user: ownerUser,
    });
    assert.equal(withCredsRes.status, 200);
    assert.equal(withCredsRes.data.healthy, true);
    assert.equal(withCredsRes.data.serverUrl, profileServer.url);
    assert.equal(profileServerHit, true);
    assert.equal(globalServerHit, false);
  } finally {
    await deleteRemoteServerCredentials(ownerUser.username);
    fs.rmSync(globalBackendPath, { force: true });
    await profileServer.close();
    await globalServer.close();
  }
});

test('llm-config persists credentials via storageClient with 0o600 mode, AES-256 encryption, locked-profile fail-closed errors, and full delete', async () => {
  // 1. Non-AES profile: 0o600 file permissions on remote-server.json and llm-credentials.json
  const plainUser = createUser('creds-plain-user', 'fixture-pass', 'standard');
  const plainEtc = getProfilePaths(plainUser.username).etc;

  saveRemoteServerCredentials(plainUser.username, 'https://compute.example.com', 'plainSession_12345678', 'remote-u');
  const plainRemotePath = path.join(plainEtc, 'remote-server.json');
  assert.equal(fs.existsSync(plainRemotePath), true);
  assert.equal(fs.statSync(plainRemotePath).mode & 0o777, 0o600);
  const loadedPlain = loadRemoteServerCredentials(plainUser.username);
  assert.equal(loadedPlain?.serverUrl, 'https://compute.example.com');
  assert.equal(loadedPlain?.sessionId, 'plainSession_12345678');

  saveUserCredentials(plainUser.username, { openai: { apiKey: 'sk-test-secret' } });
  const plainCredsPath = path.join(plainEtc, 'llm-credentials.json');
  assert.equal(fs.existsSync(plainCredsPath), true);
  assert.equal(fs.statSync(plainCredsPath).mode & 0o777, 0o600);
  const loadedUserCreds = loadUserCredentials(plainUser.username);
  assert.equal(loadedUserCreds?.openai?.apiKey, 'sk-test-secret');
  assert.equal(loadedUserCreds?.server?.sessionId, 'plainSession_12345678');

  // Place a stray .enc alongside plaintext and verify deleteRemoteServerCredentials removes BOTH
  const strayEncPath = path.join(plainEtc, 'remote-server.json.enc');
  fs.writeFileSync(strayEncPath, 'stale-encrypted-blob');
  assert.equal(await deleteRemoteServerCredentials(plainUser.username), true);
  assert.equal(fs.existsSync(plainRemotePath), false);
  assert.equal(fs.existsSync(strayEncPath), false);
  assert.equal(await deleteRemoteServerCredentials(plainUser.username), false);

  // 2. AES-256 encrypted profile: encrypts to .enc, fails closed when locked, deletes both plaintext & .enc
  const aesUser = createUser('creds-aes-user', 'aes-pass-123', 'standard');
  const aesRoot = path.join(root, 'profiles', aesUser.username);
  fs.mkdirSync(path.join(aesRoot, 'etc'), { recursive: true });
  updateUserMetadata(aesUser.id, {
    profileStorage: {
      path: aesRoot,
      type: 'encrypted',
      encryption: { type: 'aes256', useLoginPassword: true },
    },
  });
  initializeEncryption(aesRoot, 'aes-pass-123');
  try {
    saveRemoteServerCredentials(aesUser.username, 'https://aes-compute.example', 'aesSecretSession_98765', 'aes-remote');
    saveUserCredentials(aesUser.username, { claude: { apiKey: 'sk-ant-aes-secret' } });

    const aesRemotePlain = path.join(aesRoot, 'etc', 'remote-server.json');
    const aesRemoteEnc = path.join(aesRoot, 'etc', 'remote-server.json.enc');
    const aesCredsPlain = path.join(aesRoot, 'etc', 'llm-credentials.json');
    const aesCredsEnc = path.join(aesRoot, 'etc', 'llm-credentials.json.enc');

    assert.equal(fs.existsSync(aesRemotePlain), false, 'Plaintext remote-server.json must not exist on AES profile');
    assert.equal(fs.existsSync(aesRemoteEnc), true, 'Encrypted remote-server.json.enc must exist on AES profile');
    assert.equal(fs.readFileSync(aesRemoteEnc, 'utf8').includes('aesSecretSession_98765'), false);
    assert.equal(fs.existsSync(aesCredsPlain), false, 'Plaintext llm-credentials.json must not exist on AES profile');
    assert.equal(fs.existsSync(aesCredsEnc), true, 'Encrypted llm-credentials.json.enc must exist on AES profile');
    assert.equal(fs.readFileSync(aesCredsEnc, 'utf8').includes('sk-ant-aes-secret'), false);

    // Round-trip while unlocked
    assert.equal(loadRemoteServerCredentials(aesUser.username)?.sessionId, 'aesSecretSession_98765');
    assert.equal(loadUserCredentials(aesUser.username)?.claude?.apiKey, 'sk-ant-aes-secret');
    assert.equal(loadUserCredentials(aesUser.username)?.server?.sessionId, 'aesSecretSession_98765');

    // Lock profile -> ALL read/write/delete operations MUST fail closed!
    lockProfile(aesRoot);
    assert.throws(() => loadRemoteServerCredentials(aesUser.username), /locked|unlock/i);
    assert.throws(() => loadUserCredentials(aesUser.username), /locked|unlock/i);
    assert.throws(
      () => saveRemoteServerCredentials(aesUser.username, 'https://x.example', 'session_12345678'),
      /locked|unlock/i,
    );
    assert.throws(
      () => saveUserCredentials(aesUser.username, { claude: { apiKey: 'new-key' } }),
      /locked|unlock/i,
    );
    await assert.rejects(() => deleteRemoteServerCredentials(aesUser.username), /locked|unlock/i);

    // Disconnect handler must return 423 rather than masking locked-profile deletion failure
    const lockedDisconnect = await handleRemoteServerDisconnect({
      method: 'DELETE',
      path: '/api/remote-server/disconnect',
      user: { userId: aesUser.id, username: aesUser.username, role: 'owner', isAuthenticated: true },
    });
    assert.equal(lockedDisconnect.status, 423);

    // Unlock again -> delete removes BOTH .enc and any legacy plaintext copy
    assert.equal(unlockProfile(aesRoot, 'aes-pass-123'), true);
    fs.writeFileSync(aesRemotePlain, JSON.stringify({ legacy: true }));
    assert.equal(await deleteRemoteServerCredentials(aesUser.username), true);
    assert.equal(fs.existsSync(aesRemoteEnc), false);
    assert.equal(fs.existsSync(aesRemotePlain), false);
    assert.equal(loadRemoteServerCredentials(aesUser.username), null);
  } finally {
    lockProfile(aesRoot);
  }

  // 3. Read-only fallback storage blocks credential writes and deletes
  const fallbackUser = createUser('creds-fallback-user', 'fallback-pass', 'standard');
  updateUserMetadata(fallbackUser.id, {
    profileStorage: {
      path: path.join(root, 'nonexistent-external-mount', 'profile'),
      type: 'external',
      fallbackBehavior: 'readonly',
    },
  });
  assert.throws(
    () => saveRemoteServerCredentials(fallbackUser.username, 'https://compute.example', 'session_12345678'),
    /read-only fallback/i,
  );
  await assert.rejects(
    () => deleteRemoteServerCredentials(fallbackUser.username),
    /read-only fallback/i,
  );
});
