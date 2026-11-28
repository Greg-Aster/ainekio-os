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
