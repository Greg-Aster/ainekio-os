'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { createMobileAgentLifecycle } = require('./mobile-agent-lifecycle.js');

process.env.METAHUMAN_MOBILE_TEST_ONLY = '1';
const {
  createMobileHttpHandler,
  parseMultipartBoundary,
} = require('./main.js');

test('repeated initialization for one profile is idempotent', async () => {
  const events = [];
  const lifecycle = createMobileAgentLifecycle({
    initializeAgents: async username => events.push(`start:${username}`),
    stopAgents: async () => events.push('stop'),
  });

  await lifecycle.ensure('alice');
  await lifecycle.ensure('alice');

  assert.deepEqual(events, ['start:alice']);
  assert.deepEqual(lifecycle.getState(), {
    desiredUsername: 'alice',
    runningUsername: 'alice',
  });
});

test('profile switches stop the previous registration before starting the next', async () => {
  const events = [];
  const lifecycle = createMobileAgentLifecycle({
    initializeAgents: async username => events.push(`start:${username}`),
    stopAgents: async () => events.push('stop'),
  });

  await lifecycle.ensure('alice');
  await lifecycle.ensure('bob');

  assert.deepEqual(events, ['start:alice', 'stop', 'start:bob']);
  assert.equal(lifecycle.getState().runningUsername, 'bob');
});

test('concurrent profile transitions are serialized', async () => {
  const events = [];
  let releaseAlice;
  const aliceReady = new Promise(resolve => {
    releaseAlice = resolve;
  });
  const lifecycle = createMobileAgentLifecycle({
    initializeAgents: async username => {
      events.push(`start:${username}`);
      if (username === 'alice') await aliceReady;
      events.push(`ready:${username}`);
    },
    stopAgents: async () => events.push('stop'),
  });

  const alice = lifecycle.ensure('alice');
  const bob = lifecycle.ensure('bob');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['start:alice']);

  releaseAlice();
  await Promise.all([alice, bob]);

  assert.deepEqual(events, ['start:alice', 'ready:alice', 'stop', 'start:bob', 'ready:bob']);
  assert.equal(lifecycle.getState().runningUsername, 'bob');
});

test('failed initialization is visible and can be retried', async () => {
  let attempts = 0;
  const lifecycle = createMobileAgentLifecycle({
    initializeAgents: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('registration failed');
    },
    stopAgents: async () => {},
  });

  await assert.rejects(lifecycle.ensure('alice'), /registration failed/);
  assert.deepEqual(lifecycle.getState(), {
    desiredUsername: 'alice',
    runningUsername: null,
  });

  await lifecycle.ensure('alice');
  assert.equal(attempts, 2);
  assert.equal(lifecycle.getState().runningUsername, 'alice');
});

test('pause preserves the authenticated profile and resume restores registration', async () => {
  const events = [];
  const lifecycle = createMobileAgentLifecycle({
    initializeAgents: async username => events.push(`start:${username}`),
    stopAgents: async () => events.push('stop'),
  });

  await lifecycle.ensure('alice');
  await lifecycle.stop({ retainUsername: true });
  assert.deepEqual(lifecycle.getState(), {
    desiredUsername: 'alice',
    runningUsername: null,
  });

  await lifecycle.resume();
  assert.deepEqual(events, ['start:alice', 'stop', 'start:alice']);
  await lifecycle.stop();
  assert.deepEqual(lifecycle.getState(), {
    desiredUsername: null,
    runningUsername: null,
  });
});

function createBoundaryFixture(mode = 'local') {
  const mutating = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
  const isLoopback = (host) => {
    const bare = String(host || '').trim().toLowerCase().split(':')[0];
    return bare === 'localhost' || bare === '127.0.0.1' || bare === '::1';
  };
  const isHostAllowed = (host) => {
    if (!host) return true;
    if (isLoopback(host)) return true;
    return mode === 'shared';
  };
  const isOriginAllowed = (origin, host, method) => {
    if (!origin) return true;
    const trimmed = origin.trim().replace(/\/+$/, '');
    if (trimmed === 'null') return mode === 'local' && (!host || isLoopback(host)) && !mutating.has(method.toUpperCase());
    let originHost;
    try {
      originHost = new URL(trimmed).host.toLowerCase();
    } catch {
      return false;
    }
    const normalizedHost = String(host || '').trim().toLowerCase();
    if (normalizedHost && originHost === normalizedHost) return isHostAllowed(normalizedHost);
    if (mode === 'local') return isLoopback(originHost) && (!normalizedHost || isLoopback(normalizedHost));
    return false;
  };
  return {
    isHostAllowed,
    isOriginAllowed,
    isMutatingMethod: (method) => mutating.has(String(method || '').toUpperCase()),
  };
}

function sendHttpRequest(port, { method = 'GET', path: reqPath = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        resolve({
          status: res.statusCode,
          headers: res.headers,
          text: buffer.toString('utf8'),
          buffer,
        });
      });
    });
    req.on('error', reject);
    if (body !== null && body !== undefined) {
      req.write(body);
    }
    req.end();
  });
}

async function startTestServer(t, overrides = {}) {
  const staticDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-mobile-static-'));
  fs.writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><html><body>mobile-ui</body></html>');
  t.after(() => fs.rmSync(staticDir, { recursive: true, force: true }));

  const events = [];
  const received = [];
  const sessions = overrides.sessions || {
    'owner-token': { userId: 'u-owner', username: 'alice', role: 'owner', isAuthenticated: true },
    'guest-token': { userId: 'u-guest', username: 'guest', role: 'guest', isAuthenticated: true },
  };
  const boundary = createBoundaryFixture(overrides.mode || 'local');
  const lifecycle = overrides.lifecycle || createMobileAgentLifecycle({
    initializeAgents: async (username) => {
      events.push(`start:${username}`);
      if (overrides.failInitialize) throw new Error('encrypted profile locked');
    },
    stopAgents: async () => {
      events.push('stop');
    },
  });

  const handler = createMobileHttpHandler({
    staticDir,
    parseCookies: (header) => {
      const result = {};
      for (const pair of String(header || '').split(';')) {
        const [k, ...rest] = pair.trim().split('=');
        if (k && rest.length > 0) result[k] = rest.join('=');
      }
      return result;
    },
    resolveUserFromCookie: (token) => (token && sessions[token]) || null,
    handleHttpRequest: overrides.handleHttpRequest || (async (params) => {
      received.push(params);
      return {
        status: 200,
        body: JSON.stringify({ ok: true, path: params.path }),
        headers: { 'Content-Type': 'application/json' },
        cookies: [],
      };
    }),
    mobileAgentLifecycle: lifecycle,
    ...boundary,
  });

  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  return {
    port: server.address().port,
    events,
    received,
    lifecycle,
  };
}

test('Host and Origin boundaries guard static files, OPTIONS preflight, and mutating API routes before agent startup', async (t) => {
  const { port, events, received } = await startTestServer(t);

  // Disallowed Host is rejected on BOTH static UI and API routes
  const blockedStatic = await sendHttpRequest(port, {
    path: '/',
    headers: { host: 'evil.example:4322' },
  });
  assert.equal(blockedStatic.status, 403);

  const blockedApi = await sendHttpRequest(port, {
    path: '/api/status',
    headers: { host: 'evil.example:4322', cookie: 'mh_session=owner-token' },
  });
  assert.equal(blockedApi.status, 403);
  assert.deepEqual(events, [], 'boundary failure must run before ensuring agents');
  assert.equal(received.length, 0);

  // OPTIONS preflight allowed for loopback, rejected for cross-origin
  const allowedOptions = await sendHttpRequest(port, {
    method: 'OPTIONS',
    path: '/api/status',
    headers: {
      host: `127.0.0.1:${port}`,
      origin: `http://127.0.0.1:${port}`,
      'access-control-request-method': 'POST',
    },
  });
  assert.equal(allowedOptions.status, 204);
  assert.equal(allowedOptions.headers['access-control-allow-origin'], `http://127.0.0.1:${port}`);

  const blockedOptions = await sendHttpRequest(port, {
    method: 'OPTIONS',
    path: '/api/status',
    headers: {
      host: `127.0.0.1:${port}`,
      origin: 'https://attacker.invalid',
      'access-control-request-method': 'POST',
    },
  });
  assert.equal(blockedOptions.status, 403);

  // Static UI serves normally for loopback Host
  const okStatic = await sendHttpRequest(port, {
    path: '/',
    headers: { host: `127.0.0.1:${port}` },
  });
  assert.equal(okStatic.status, 200);
  assert.match(okStatic.text, /mobile-ui/);

  // Removed bypass endpoints route to unified adapter instead of serving unauthenticated network settings
  const netInfo = await sendHttpRequest(port, {
    path: '/api/network-info',
    headers: { host: `127.0.0.1:${port}` },
  });
  assert.equal(netInfo.status, 200);
  assert.equal(received.at(-1).path, '/api/network-info', 'must not intercept /api/network-info before unified adapter');
});

test('guest sessions do not start agents, ensure failure does not block 401 encryptionLocked, and unauthenticated/CSRF logout cannot stop running agents', async (t) => {
  // 1) Guest session does not start agents
  const guestEnv = await startTestServer(t);
  const guestRes = await sendHttpRequest(guestEnv.port, {
    path: '/api/status',
    headers: { host: `127.0.0.1:${guestEnv.port}`, cookie: 'mh_session=guest-token' },
  });
  assert.equal(guestRes.status, 200);
  assert.deepEqual(guestEnv.events, [], 'guest sessions must never start mobile agents');

  // 2) Agent startup error does not prevent GET /api/auth/me returning 401 encryptionLocked
  const lockedEnv = await startTestServer(t, {
    failInitialize: true,
    handleHttpRequest: async () => ({
      status: 401,
      body: JSON.stringify({ error: 'Locked', data: { encryptionLocked: true, username: 'alice' } }),
      headers: { 'Content-Type': 'application/json' },
      cookies: [],
    }),
  });
  const meRes = await sendHttpRequest(lockedEnv.port, {
    path: '/api/auth/me',
    headers: { host: `127.0.0.1:${lockedEnv.port}`, cookie: 'mh_session=owner-token' },
  });
  assert.equal(meRes.status, 401);
  assert.equal(JSON.parse(meRes.text).data.encryptionLocked, true);

  // 3) Unauthenticated, guest, and CSRF logout cannot stop running owner agents; authenticated owner logout does
  const ownerEnv = await startTestServer(t);
  await sendHttpRequest(ownerEnv.port, {
    path: '/api/status',
    headers: { host: `127.0.0.1:${ownerEnv.port}`, cookie: 'mh_session=owner-token' },
  });
  assert.deepEqual(ownerEnv.events, ['start:alice']);

  // Unauthenticated logout
  await sendHttpRequest(ownerEnv.port, {
    method: 'POST',
    path: '/api/auth/logout',
    headers: { host: `127.0.0.1:${ownerEnv.port}` },
  });
  assert.deepEqual(ownerEnv.events, ['start:alice'], 'unauthenticated logout must not stop agents');

  // Guest logout
  await sendHttpRequest(ownerEnv.port, {
    method: 'POST',
    path: '/api/auth/logout',
    headers: { host: `127.0.0.1:${ownerEnv.port}`, cookie: 'mh_session=guest-token' },
  });
  assert.deepEqual(ownerEnv.events, ['start:alice'], 'guest logout must not stop agents');

  // Cross-origin CSRF logout with owner cookie
  const csrfLogout = await sendHttpRequest(ownerEnv.port, {
    method: 'POST',
    path: '/api/auth/logout',
    headers: {
      host: `127.0.0.1:${ownerEnv.port}`,
      origin: 'https://attacker.invalid',
      cookie: 'mh_session=owner-token',
    },
  });
  assert.equal(csrfLogout.status, 403);
  assert.deepEqual(ownerEnv.events, ['start:alice'], 'CSRF logout must not stop agents');

  // Authenticated owner logout from same origin stops agents
  const okLogout = await sendHttpRequest(ownerEnv.port, {
    method: 'POST',
    path: '/api/auth/logout',
    headers: {
      host: `127.0.0.1:${ownerEnv.port}`,
      origin: `http://127.0.0.1:${ownerEnv.port}`,
      cookie: 'mh_session=owner-token',
    },
  });
  assert.equal(okLogout.status, 200);
  assert.deepEqual(ownerEnv.events, ['start:alice', 'stop']);
});

test('change-username retargets agents and self-delete stops agents', async (t) => {
  const sessions = {
    'owner-token': { userId: 'u-owner', username: 'alice', role: 'owner', isAuthenticated: true },
  };
  const env = await startTestServer(t, {
    sessions,
    handleHttpRequest: async (params) => {
      if (params.path === '/api/auth/change-username') {
        sessions['owner-token'].username = 'alice-renamed';
        return {
          status: 200,
          body: JSON.stringify({ success: true, username: 'alice-renamed' }),
          headers: { 'Content-Type': 'application/json' },
          cookies: [],
        };
      }
      return {
        status: 200,
        body: JSON.stringify({ success: true }),
        headers: { 'Content-Type': 'application/json' },
        cookies: [],
      };
    },
  });

  await sendHttpRequest(env.port, {
    path: '/api/status',
    headers: { host: `127.0.0.1:${env.port}`, cookie: 'mh_session=owner-token' },
  });
  assert.equal(env.lifecycle.getState().runningUsername, 'alice');

  const renameRes = await sendHttpRequest(env.port, {
    method: 'POST',
    path: '/api/auth/change-username',
    headers: {
      host: `127.0.0.1:${env.port}`,
      'content-type': 'application/json',
      cookie: 'mh_session=owner-token',
    },
    body: JSON.stringify({ newUsername: 'alice-renamed', password: 'secret' }),
  });
  assert.equal(renameRes.status, 200);
  assert.deepEqual(env.events, ['start:alice', 'stop', 'start:alice-renamed']);
  assert.equal(env.lifecycle.getState().runningUsername, 'alice-renamed');

  const deleteRes = await sendHttpRequest(env.port, {
    method: 'POST',
    path: '/api/profiles/delete',
    headers: {
      host: `127.0.0.1:${env.port}`,
      'content-type': 'application/json',
      cookie: 'mh_session=owner-token',
    },
    body: JSON.stringify({ username: 'alice-renamed', confirmUsername: 'alice-renamed' }),
  });
  assert.equal(deleteRes.status, 200);
  assert.deepEqual(env.events, ['start:alice', 'stop', 'start:alice-renamed', 'stop']);
  assert.equal(env.lifecycle.getState().runningUsername, null);
});

test('multipart form-data, binary audio rawBody, and boundary fallback parser work cleanly', async (t) => {
  const env = await startTestServer(t);

  // 1) Multipart form-data upload (/api/ingest)
  const boundary = '----mhTestBoundary12345';
  const fileBytes = Buffer.from([0x00, 0x01, 0x48, 0x65, 0x6c, 0x6c, 0x6f, 0xff]);
  const multipartBody = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="note"\r\n\r\nhello world\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="doc.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    fileBytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);

  // Verify fallback boundary parser preserves exact bytes
  const fallbackParsed = parseMultipartBoundary(multipartBody, `multipart/form-data; boundary=${boundary}`);
  assert.equal(fallbackParsed.note, 'hello world');
  assert.equal(fallbackParsed.file.name, 'doc.bin');
  assert.equal(fallbackParsed.file.type, 'application/octet-stream');
  assert.equal(fallbackParsed.file.size, fileBytes.length);
  assert.deepEqual(fallbackParsed.file.buffer, fileBytes);

  // Verify live HTTP multipart request
  const ingestRes = await sendHttpRequest(env.port, {
    method: 'POST',
    path: '/api/ingest',
    headers: {
      host: `127.0.0.1:${env.port}`,
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'content-length': String(multipartBody.length),
    },
    body: multipartBody,
  });
  assert.equal(ingestRes.status, 200);
  const ingestReq = env.received.at(-1);
  assert.equal(ingestReq.body.note, 'hello world');
  assert.equal(ingestReq.body.file.name, 'doc.bin');
  assert.deepEqual(ingestReq.body.file.buffer, fileBytes);

  // 2) Binary audio upload (/api/stt)
  const wavBytes = Buffer.from([0x52, 0x49, 0x46, 0x46, 0x00, 0x02, 0x03, 0x04]);
  const sttRes = await sendHttpRequest(env.port, {
    method: 'POST',
    path: '/api/stt',
    headers: {
      host: `127.0.0.1:${env.port}`,
      'content-type': 'audio/wav',
      'content-length': String(wavBytes.length),
    },
    body: wavBytes,
  });
  assert.equal(sttRes.status, 200);
  const sttReq = env.received.at(-1);
  assert.equal(sttReq.body, undefined);
  assert.deepEqual(sttReq.rawBody, wavBytes);
});

test('SSE streams pass AbortSignal and invoke iterator.return on client disconnect', async (t) => {
  let signalAborted = false;
  let iteratorReturned = false;
  let resolveCleanup;
  const cleanedUp = new Promise(resolve => { resolveCleanup = resolve; });

  const env = await startTestServer(t, {
    handleHttpRequest: async (params) => {
      params.signal.addEventListener('abort', () => {
        signalAborted = true;
      });
      const stream = {
        [Symbol.asyncIterator]() {
          let sent = 0;
          return {
            async next() {
              if (sent === 0) {
                sent += 1;
                return { value: 'data: {"tick":1}\n\n', done: false };
              }
              return new Promise(() => {});
            },
            async return() {
              iteratorReturned = true;
              resolveCleanup();
              return { value: undefined, done: true };
            },
          };
        },
      };
      return {
        status: 200,
        body: '',
        headers: { 'Content-Type': 'text/event-stream' },
        cookies: [],
        isStreaming: true,
        stream,
      };
    },
  });

  await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: env.port,
      method: 'GET',
      path: '/api/stream',
      headers: { host: `127.0.0.1:${env.port}` },
    }, (res) => {
      res.once('data', (chunk) => {
        assert.match(chunk.toString('utf8'), /"tick":1/);
        req.destroy();
        resolve();
      });
    });
    req.on('error', (err) => {
      if (err.code !== 'ECONNRESET') reject(err);
    });
    req.end();
  });

  await Promise.race([
    cleanedUp,
    new Promise((_, reject) => setTimeout(() => reject(new Error('Timed out waiting for SSE cleanup')), 2000)),
  ]);
  assert.equal(signalAborted, true);
  assert.equal(iteratorReturned, true);
});
