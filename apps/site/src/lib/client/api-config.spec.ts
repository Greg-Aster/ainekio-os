import assert from 'node:assert/strict';
import test from 'node:test';
import { apiEventSource, apiFetch, apiUrl, getApiBaseUrl, isHostedUi, isReactNativeWebView, isSessionAuthenticationFailure, normalizeUrl, readJsonSafe, setBackendUrl } from './api-config.js';

assert.equal(
  isSessionAuthenticationFailure(401),
  true,
  '401 must send the user back through the authentication gate',
);
assert.equal(
  isSessionAuthenticationFailure(403),
  false,
  '403 is an authorization denial and must not destroy a valid session',
);

console.log('API auth/session boundary contract passed');

test('hosted transport selects a machine for /api requests and streams without leaking cookies to non-API URLs', async () => {
  const keys = ['window', 'localStorage', '__METAHUMAN_STATIC_UI__', 'fetch', 'EventSource'] as const;
  const original = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const values = new Map<string, string>();
  const requests: { url: string; options?: RequestInit }[] = [];
  class Source {
    constructor(readonly url: string, readonly options?: EventSourceInit) {}
  }
  try {
    Object.assign(globalThis, {
      window: new EventTarget(),
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      },
      __METAHUMAN_STATIC_UI__: true,
      fetch: async (url: string, options?: RequestInit) => {
        requests.push({ url, options });
        return new Response('{}', { status: 200 });
      },
      EventSource: Source,
    });

    assert.equal(isHostedUi(), true);
    assert.equal(getApiBaseUrl(), '');
    setBackendUrl('https://desktop.ainek.io/');
    assert.equal(getApiBaseUrl(), 'https://desktop.ainek.io');

    await apiFetch('/api/auth/login', { method: 'POST', body: '{"username":"fixture"}' });
    assert.equal(requests[0].url, 'https://desktop.ainek.io/api/auth/login');
    assert.equal(requests[0].options?.credentials, 'include');
    assert.equal(requests[0].options?.method, 'POST');
    assert.equal(requests[0].options?.body, '{"username":"fixture"}');
    await apiFetch('/api/status', { credentials: 'omit' });
    assert.equal(requests[1].options?.credentials, 'omit');

    await apiFetch('https://other.example.test/asset');
    assert.equal(requests[2].url, 'https://other.example.test/asset');
    assert.equal(requests[2].options?.credentials, 'same-origin', 'non-/api/ URLs must not default to cross-origin include');

    const stream = apiEventSource('/api/buffer-stream?mode=conversation') as unknown as Source;
    assert.equal(stream.url, 'https://desktop.ainek.io/api/buffer-stream?mode=conversation');
    assert.equal(stream.options?.withCredentials, true);
    const externalStream = apiEventSource('https://other.example.test/stream') as unknown as Source;
    assert.equal(externalStream.url, 'https://other.example.test/stream');
    assert.equal(externalStream.options?.withCredentials, false, 'non-/api/ EventSource must not send cross-origin credentials');

    assert.equal(apiUrl('/api/persona-icon'), 'https://desktop.ainek.io/api/persona-icon');
    assert.equal(apiUrl('blob:fixture-audio'), 'blob:fixture-audio');
    assert.equal(apiUrl('https://other.example.test/asset'), 'https://other.example.test/asset');

    setBackendUrl('https://q6a.ainek.io');
    assert.equal(apiUrl('/api/status'), 'https://q6a.ainek.io/api/status');

    Object.assign(globalThis, { __METAHUMAN_STATIC_UI__: false });
    assert.equal(getApiBaseUrl(), '', 'a saved hosted backend must not redirect the local app');
    await apiFetch('/api/auth/me');
    assert.equal(requests.at(-1)?.url, '/api/auth/me');
    assert.equal(requests.at(-1)?.options?.credentials, 'same-origin');
    const localStream = apiEventSource('/api/queue-stream') as unknown as Source;
    assert.equal(localStream.url, '/api/queue-stream');
    assert.equal(localStream.options?.withCredentials, false);

    Object.assign(globalThis, { __METAHUMAN_STATIC_UI__: true });
    setBackendUrl('');
    assert.equal(getApiBaseUrl(), '');
  } finally {
    for (const key of keys) {
      const descriptor = original.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('password-reverification 401 responses do not dispatch session auth failure while session-expired 401s still do', async () => {
  const keys = ['window', 'fetch', '__METAHUMAN_STATIC_UI__'] as const;
  const original = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const windowFixture = new EventTarget();
  const authFailures: Array<{ path: string; status: number }> = [];
  windowFixture.addEventListener('mh:api-auth-failure', event => {
    const detail = (event as CustomEvent).detail;
    authFailures.push({ path: detail.path, status: detail.status });
  });

  const responses: Response[] = [
    new Response('Invalid password', { status: 401, headers: { 'X-Auth-Failure-Reason': 'invalid-password' } }),
    new Response(JSON.stringify({ error: 'Current password is incorrect', code: 'INVALID_PASSWORD' }), { status: 401 }),
    new Response(JSON.stringify({ error: 'Password mismatch', sessionExpired: false }), { status: 401 }),
    new Response(JSON.stringify({ error: 'Wrong password', code: 'INVALID_PASSWORD', sessionExpired: false }), {
      status: 401,
      headers: { 'X-Auth-Failure-Reason': 'invalid-password' },
    }),
    new Response(JSON.stringify({ error: 'Session expired' }), { status: 401 }),
    new Response('Unauthorized', { status: 401 }),
  ];

  try {
    Object.assign(globalThis, {
      window: windowFixture,
      __METAHUMAN_STATIC_UI__: false,
      fetch: async () => responses.shift()!,
    });

    await apiFetch('/api/auth/change-password', { method: 'POST' });
    await apiFetch('/api/auth/change-username', { method: 'POST' });
    await apiFetch('/api/security/recovery-codes', { method: 'POST' });
    await apiFetch('/api/profiles/delete', { method: 'POST' });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(authFailures, [], 'password-reverification 401s must not trigger logout');

    await apiFetch('/api/status');
    await apiFetch('/api/tasks');
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(authFailures, [
      { path: '/api/status', status: 401 },
      { path: '/api/tasks', status: 401 },
    ], 'normal session-expired 401s must still dispatch mh:api-auth-failure');
  } finally {
    for (const key of keys) {
      const descriptor = original.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('normalizeUrl, stored backend re-validation, and WebView detection enforce strict URL and bridge contracts', () => {
  const keys = ['window', 'localStorage', '__METAHUMAN_STATIC_UI__'] as const;
  const original = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const values = new Map<string, string>();

  try {
    Object.assign(globalThis, {
      window: { location: { origin: 'http://127.0.0.1:4322' } },
      localStorage: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      },
      __METAHUMAN_STATIC_UI__: true,
    });

    assert.equal(normalizeUrl('https://desktop.ainek.io/chat?token=1#frag'), 'https://desktop.ainek.io');
    assert.equal(normalizeUrl('http://192.0.2.1:4321/extra/?a=1#b'), 'http://192.0.2.1:4321');
    assert.throws(() => normalizeUrl('https://user:pass@desktop.ainek.io'), /embedded credentials/i);
    assert.throws(() => normalizeUrl('https://user@desktop.ainek.io'), /embedded credentials/i);
    assert.throws(() => normalizeUrl('http://:pass@127.0.0.1:4321'), /embedded credentials/i);
    assert.throws(() => normalizeUrl('ftp://desktop.ainek.io'), /http or https/i);
    assert.throws(() => normalizeUrl('file:///etc/passwd'), /http or https/i);
    assert.throws(() => normalizeUrl('javascript:alert(1)'));

    values.set('mh_backend_url', 'https://user:pass@evil.example');
    assert.equal(getApiBaseUrl(), '', 'stored URLs with embedded credentials must be rejected');
    values.set('mh_backend_url', 'javascript:alert(1)');
    assert.equal(getApiBaseUrl(), '', 'corrupt stored URLs must return empty string');
    values.set('mh_backend_url', 'https://desktop.ainek.io/path?foo=bar#baz');
    assert.equal(getApiBaseUrl(), 'https://desktop.ainek.io', 'stored backend URLs must be normalized to origin');

    assert.equal(isReactNativeWebView(), false, 'origin string alone must not trigger React Native WebView detection');
    Object.assign(globalThis, { window: { location: { origin: 'http://127.0.0.1:4322' }, ReactNativeWebView: { postMessage() {} } } });
    assert.equal(isReactNativeWebView(), true, 'window.ReactNativeWebView anchors WebView detection');
  } finally {
    for (const key of keys) {
      const descriptor = original.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('addon installation progress owns completion notices while transport preserves authentication failures', async () => {
  const keys = ['window', 'fetch', '__METAHUMAN_STATIC_UI__'] as const;
  const original = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const windowFixture = new EventTarget();
  const notices: string[] = [];
  const authFailures: string[] = [];
  windowFixture.addEventListener('mh:api-action', event => notices.push((event as CustomEvent).detail.state));
  windowFixture.addEventListener('mh:api-auth-failure', event => authFailures.push((event as CustomEvent).detail.path));
  let denied = false;
  let receivedSignal: AbortSignal | null | undefined;
  try {
    Object.assign(globalThis, { window: windowFixture, __METAHUMAN_STATIC_UI__: false,
      fetch: async (_url: string, init?: RequestInit) => {
        receivedSignal = init?.signal;
        return denied ? new Response('{"error":"Session expired"}', { status: 401 })
          : new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } });
      },
    });
    const controller = new AbortController();
    const response = await apiFetch('/api/addons/install-stream', { method: 'POST', signal: controller.signal });
    await response.body!.cancel();
    assert.equal(receivedSignal, controller.signal);
    assert.deepEqual(notices, [], 'stream headers must not announce installation completion');

    const uninstall = await apiFetch('/api/addons/uninstall', { method: 'POST' });
    await uninstall.body!.cancel();
    assert.deepEqual(notices, ['pending', 'success'], 'ordinary request reporting remains intact');
    denied = true;
    const expired = await apiFetch('/api/addons/install-stream', { method: 'POST' });
    await expired.text();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(authFailures, ['/api/addons/install-stream']);
  } finally {
    for (const key of keys) {
      const descriptor = original.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});

test('POST /api/llm/chat is exempt from generic action toasts and readJsonSafe handles non-JSON proxy errors', async () => {
  const keys = ['window', 'fetch', '__METAHUMAN_STATIC_UI__'] as const;
  const original = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const windowFixture = new EventTarget();
  const actionPaths: string[] = [];
  windowFixture.addEventListener('mh:api-action', event => actionPaths.push((event as CustomEvent).detail.path));

  try {
    Object.assign(globalThis, {
      window: windowFixture,
      __METAHUMAN_STATIC_UI__: false,
      fetch: async () => new Response('{"ok":true}', { status: 200 }),
    });

    await apiFetch('/api/llm/chat', { method: 'POST', body: '{}' });
    assert.deepEqual(actionPaths, [], '/api/llm/chat must not emit generic mh:api-action notices');

    await apiFetch('/api/llm-proxy', { method: 'POST', body: '{}' });
    assert.deepEqual(actionPaths, ['/api/llm-proxy', '/api/llm-proxy'], 'stale /api/llm-proxy path is no longer exempted');

    await apiFetch('/api/persona_chat', { method: 'POST', body: '{}' });
    assert.deepEqual(actionPaths.slice(-2), ['/api/persona_chat', '/api/persona_chat'], 'retired /api/persona_chat path is no longer exempted');
  } finally {
    for (const key of keys) {
      const descriptor = original.get(key);
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }

  assert.deepEqual(await readJsonSafe(new Response('{"success":true}')), { success: true });
  assert.equal(await readJsonSafe(new Response('<html>502 Bad Gateway</html>', { status: 502 })), null);
  assert.equal(await readJsonSafe(new Response(null, { status: 204 })), null);
  assert.equal(await readJsonSafe(new Response('{invalid json', { status: 500 })), null);
});
