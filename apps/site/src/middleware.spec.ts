import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';
import * as requestBoundary from '@metahuman/core/api/request-boundary';

// Exercise the middleware's actual preflight & host boundary paths without
// starting the server's Coordinator or loading a real user's session and storage.
const source = ts.createSourceFile('middleware.ts', readFileSync(new URL('./middleware.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
const preflight = source.statements.filter(statement => ts.isFunctionDeclaration(statement)
  || (ts.isVariableStatement(statement) && statement.declarationList.declarations.some(declaration =>
    ['onRequest'].includes(declaration.name.getText(source)))));
const code = ts.transpileModule(preflight.map(statement => statement.getText(source)).join('\n'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

async function withEnv<T>(env: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const keys = Object.keys(env);
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

function handler() {
  const exports: Record<string, any> = {};
  vm.runInNewContext(code, {
    exports, URL, Response, Headers,
    isHostAllowed: requestBoundary.isHostAllowed,
    isOriginAllowed: requestBoundary.isOriginAllowed,
    ensureServerLifecycleStarted: async () => {},
    defineMiddleware: (callback: unknown) => callback,
  });
  return exports.onRequest;
}

test('hosted UI can preflight the PATCH method used by task updates', async () => {
  await withEnv({
    MH_EXPOSURE_MODE: 'shared',
    MH_ALLOWED_ORIGINS: 'https://mh.ainek.io',
    MH_ALLOWED_HOSTS: undefined,
  }, async () => {
    const url = new URL('https://desktop.ainek.io/api/tasks');
    const request = new Request(url, { method: 'OPTIONS', headers: {
      Host: url.host,
      Origin: 'https://mh.ainek.io',
      'Access-Control-Request-Method': 'PATCH',
      'Access-Control-Request-Headers': 'content-type',
    } });
    const response: Response = await handler()({ url, request }, () => assert.fail('preflight must not execute an API handler'));
    assert.equal(response.status, 204);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), 'https://mh.ainek.io');
    assert.equal(response.headers.get('Access-Control-Allow-Credentials'), 'true');
    assert.ok(response.headers.get('Access-Control-Allow-Methods')?.split(', ').includes('PATCH'));
    assert.ok(response.headers.get('Access-Control-Allow-Headers')?.toLowerCase().includes('content-type'));
  });
});

test('cross-origin support retains the existing configured-origin boundary', async () => {
  await withEnv({
    MH_EXPOSURE_MODE: 'shared',
    MH_ALLOWED_ORIGINS: 'https://mh.ainek.io',
    MH_ALLOWED_HOSTS: undefined,
  }, async () => {
    const url = new URL('https://desktop.ainek.io/api/tasks');
    const request = new Request(url, { method: 'OPTIONS', headers: {
      Host: url.host,
      Origin: 'https://unconfigured.example.test',
      'Access-Control-Request-Method': 'PATCH',
    } });
    const response: Response = await handler()({ url, request }, () => assert.fail('preflight must not execute an API handler'));
    assert.equal(response.status, 403);
    assert.equal(response.headers.get('Access-Control-Allow-Origin'), null);
  });
});

test('shared mode enforces MH_ALLOWED_HOSTS when configured while preserving loopback', async () => {
  await withEnv({
    MH_EXPOSURE_MODE: 'shared',
    MH_ALLOWED_HOSTS: 'desktop.ainek.io',
    MH_ALLOWED_ORIGINS: 'https://mh.ainek.io',
  }, async () => {
    const allowedUrl = new URL('https://desktop.ainek.io/api/tasks');
    const allowed = await handler()({
      url: allowedUrl,
      request: new Request(allowedUrl, { method: 'OPTIONS', headers: {
        Host: 'desktop.ainek.io',
        Origin: 'https://mh.ainek.io',
        'Access-Control-Request-Method': 'POST',
      } }),
    }, () => assert.fail('preflight must not execute an API handler'));
    assert.equal(allowed.status, 204);

    const rejectedUrl = new URL('https://unlisted.example.test/api/tasks');
    const rejected = await handler()({
      url: rejectedUrl,
      request: new Request(rejectedUrl, { method: 'GET', headers: { Host: 'unlisted.example.test' } }),
    }, () => assert.fail('disallowed host must not reach route handler'));
    assert.equal(rejected.status, 403);
  });
});

test('Astro config disables static checkOrigin so runtime middleware owns shared-mode origin policy', () => {
  const astroConfig = readFileSync(new URL('../astro.config.mjs', import.meta.url), 'utf8');
  assert.match(astroConfig, /checkOrigin:\s*false/);
});

test('local mode rejects Origin: null on preflight and omits credentialed CORS headers on GET', async () => {
  await withEnv({
    MH_EXPOSURE_MODE: 'local',
    MH_EXPOSURE_SOURCE: undefined,
    MH_ALLOWED_ORIGINS: undefined,
    MH_ALLOWED_HOSTS: undefined,
  }, async () => {
    const url = new URL('http://127.0.0.1:4321/api/status');
    const preflightResponse: Response = await handler()({
      url,
      request: new Request(url, {
        method: 'OPTIONS',
        headers: {
          Host: '127.0.0.1:4321',
          Origin: 'null',
          'Access-Control-Request-Method': 'GET',
        },
      }),
    }, () => assert.fail('disallowed Origin: null preflight must not execute an API handler'));
    assert.equal(preflightResponse.status, 403);
    assert.equal(preflightResponse.headers.get('Access-Control-Allow-Origin'), null);
    assert.equal(preflightResponse.headers.get('Access-Control-Allow-Credentials'), null);

    const getResponse: Response = await handler()({
      url,
      request: new Request(url, {
        method: 'GET',
        headers: {
          Host: '127.0.0.1:4321',
          Origin: 'null',
        },
      }),
      cookies: { get: () => undefined },
      locals: {},
    }, async () => new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));
    assert.equal(getResponse.status, 200);
    assert.equal(getResponse.headers.get('Access-Control-Allow-Origin'), null);
    assert.equal(getResponse.headers.get('Access-Control-Allow-Credentials'), null);
  });
});

test('shared mode rejects HTTP scheme downgrade even when origin host matches Host header', async () => {
  await withEnv({
    MH_EXPOSURE_MODE: 'shared',
    MH_EXPOSURE_SOURCE: 'cloudflare-tunnel',
    MH_ALLOWED_HOSTS: 'mh.example.com',
    MH_ALLOWED_ORIGINS: 'https://mh.example.com',
  }, async () => {
    const url = new URL('https://mh.example.com/api/tasks');
    const downgraded: Response = await handler()({
      url,
      request: new Request(url, {
        method: 'OPTIONS',
        headers: {
          Host: 'mh.example.com',
          Origin: 'http://mh.example.com',
          'Access-Control-Request-Method': 'POST',
        },
      }),
    }, () => assert.fail('downgraded HTTP origin must not pass preflight'));
    assert.equal(downgraded.status, 403);
    assert.equal(downgraded.headers.get('Access-Control-Allow-Origin'), null);

    const nonHttpScheme: Response = await handler()({
      url,
      request: new Request(url, {
        method: 'OPTIONS',
        headers: {
          Host: 'mh.example.com',
          Origin: 'ftp://mh.example.com',
          'Access-Control-Request-Method': 'GET',
        },
      }),
    }, () => assert.fail('non-HTTP(S) origin must not pass preflight'));
    assert.equal(nonHttpScheme.status, 403);

    const exactHttps: Response = await handler()({
      url,
      request: new Request(url, {
        method: 'OPTIONS',
        headers: {
          Host: 'mh.example.com',
          Origin: 'https://mh.example.com',
          'Access-Control-Request-Method': 'POST',
        },
      }),
    }, () => assert.fail('preflight must not execute an API handler'));
    assert.equal(exactHttps.status, 204);
    assert.equal(exactHttps.headers.get('Access-Control-Allow-Origin'), 'https://mh.example.com');

    // Local loopback remains accessible alongside tunnel shared mode
    const localUrl = new URL('http://localhost:4321/api/tasks');
    const loopback: Response = await handler()({
      url: localUrl,
      request: new Request(localUrl, {
        method: 'OPTIONS',
        headers: {
          Host: 'localhost:4321',
          Origin: 'http://localhost:4321',
          'Access-Control-Request-Method': 'POST',
        },
      }),
    }, () => assert.fail('preflight must not execute an API handler'));
    assert.equal(loopback.status, 204);
    assert.equal(loopback.headers.get('Access-Control-Allow-Origin'), 'http://localhost:4321');
  });
});
