import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import { compile } from 'svelte/compiler';
import { writable } from 'svelte/store';
import ts from 'typescript';
import { readJsonSafe } from '../lib/client/api-config.js';

const componentRequire = createRequire(import.meta.url);
const source = readFileSync(new URL('./SystemSettings.svelte', import.meta.url), 'utf8');
const script = ts.createSourceFile('SystemSettings.ts', source.match(/<script lang="ts">([\s\S]*?)<\/script>/)![1], ts.ScriptTarget.Latest, true);
const code = ts.transpileModule(
  script.statements.filter(node => !ts.isImportDeclaration(node) && !ts.isLabeledStatement(node)).map(node => node.getText(script)).join('\n'),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
function fixture(respond: (url: string, options?: RequestInit) => Response | Promise<Response>) {
  const calls: Array<{ url: string; options?: RequestInit }> = [];
  const alerts: string[] = [];
  let mount = () => {};
  let destroy = () => {};
  const context = vm.createContext({
    AbortController,
    readJsonSafe,
    onMount(cb: () => void) { mount = cb; },
    onDestroy(cb: () => void) { destroy = cb; },
    apiFetch: (url: string, options?: RequestInit) => { calls.push({ url, options }); return respond(url, options); },
    console: { error() {} },
    alert(message: string) { alerts.push(message); },
    confirm: () => true,
  });
  vm.runInContext(code, context);
  return {
    context,
    calls,
    alerts,
    mount: () => mount(),
    destroy: () => destroy(),
    run: (text: string): any => vm.runInContext(text, context),
  };
}

function renderSystemSettings(options: { status?: unknown; owner?: boolean } = {}): string {
  const compiled = compile(source, { filename: './SystemSettings.svelte', generate: 'server' }).js.code;
  const transpiled = ts.transpileModule(compiled, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const noopComponent = () => {};
  const deps: Record<string, unknown> = {
    './GPUMonitor.svelte': { default: noopComponent },
    './ActiveOperatorSettings.svelte': { default: noopComponent },
    './ModelRegistrySettings.svelte': { default: noopComponent },
    '../lib/client/api-config': { apiFetch() { throw new Error('SSR must not fetch'); }, readJsonSafe },
    '../stores/navigation': { statusStore: writable(options.status ?? null), statusRefreshTrigger: writable(0) },
    '../stores/security-policy': { isOwner: writable(options.owner ?? true) },
  };
  const mod = { exports: {} as any };
  new Function('require', 'module', 'exports', transpiled)(
    (specifier: string) => (specifier in deps ? deps[specifier] : componentRequire(specifier)),
    mod,
    mod.exports,
  );
  const { render } = componentRequire('svelte/server');
  return render(mod.exports.default).body;
}

test('failed native content-mode changes retain the acknowledged server value in state and the select', async () => {
  for (const [state, handler] of [['reflectorContentMode', 'handleReflectorContentModeChange'], ['indexContentMode', 'handleIndexContentModeChange']]) {
    const f = fixture(() => json({ error: 'Write failed' }, 500));
    f.run(`${state} = 'agent'`);
    const target = { value: 'all' };
    f.context.event = { target };
    await f.run(`${handler}(event)`);
    assert.equal(f.run(state), 'agent');
    assert.equal(target.value, 'agent');
  }
});

test('a saved boot setting followed by a failed refresh reports the refresh failure', async () => {
  const f = fixture((_url, options) => options?.method === 'POST' ? json({ success: true }) : json({ error: 'Snapshot unavailable' }, 503));
  f.run("bootAgents = [{agentId:'voice',displayName:'Voice',enabled:true}]");
  await f.run("saveBootAgentVariable(bootAgents[0], 'enabled', false)");
  assert.equal(f.run('bootManagerFeedback.type'), 'error');
  assert.match(f.run('bootManagerFeedback.text'), /refresh|load|snapshot/i);
});

test('failed initial reads do not present defaults as acknowledged server configuration', async () => {
  const f = fixture(() => json({ error: 'Read unavailable' }, 503));
  for (const operation of ['loadAuditLoggingState()', 'loadReflectorContentMode()', 'loadIndexContentMode()', 'loadLoggingConfig()']) await f.run(operation);
  assert.equal(f.run('auditLoggingEnabled'), null);
  assert.equal(f.run('reflectorContentMode'), '');
  assert.equal(f.run('indexContentMode'), '');
  assert.equal(f.run('logLevel'), '');
});

test('successful content-mode writes keep their existing owner and payload contracts', async () => {
  const writes: Array<{ url: string; method?: string; body: any }> = [];
  const f = fixture((url, options) => {
    writes.push({ url, method: options?.method, body: JSON.parse(String(options?.body)) });
    return json({ success: true });
  });
  f.context.event = { target: { value: 'all' } };
  await f.run('handleReflectorContentModeChange(event)');
  await f.run('handleIndexContentModeChange(event)');
  assert.equal(f.run('reflectorContentMode'), 'all');
  assert.equal(f.run('indexContentMode'), 'all');
  assert.deepEqual(writes, [
    { url: '/api/trigger-manager/config', method: 'PATCH', body: { globalSettings: { memoryContentMode: 'all' } } },
    { url: '/api/embeddings', method: 'POST', body: { indexContentMode: 'all' } },
  ]);
});

test('successful boot writes report success only after an acknowledged refreshed snapshot', async () => {
  const f = fixture((_url, options) => options?.method === 'POST' ? json({ success: true })
    : json({ bootAgents: [{ agentId: 'voice', displayName: 'Voice', enabled: false }] }));
  f.run("bootAgents = [{agentId:'voice',displayName:'Voice',enabled:true}]");
  const target = { checked: false };
  f.context.event = { currentTarget: target };
  await f.run("saveBootAgentVariable(bootAgents[0], 'enabled', false, event)");
  assert.equal(f.run('bootManagerFeedback.type'), 'success');
  assert.equal(f.run('bootAgents[0].enabled'), false);
  assert.equal(target.checked, false);
  assert.equal(f.run('bootManagerSaving'), '');
});

test('audit purge retains server retention and confirmation; cancellation sends no request', async () => {
  const f = fixture(() => json({ enabled: true, retentionDays: 19 }));
  await f.run('loadAuditLoggingState()');
  assert.equal(f.run('auditLoggingEnabled'), true);
  assert.equal(f.run('auditRetentionDays'), 19);
  const before = f.calls.length;
  f.context.confirm = (message: string) => { assert.match(message, /19 days/); return false; };
  await f.run('purgeOldAuditLogs()');
  assert.equal(f.calls.length, before);
});

test('failed settings reads expose their reason and clear it when the existing loader recovers', async () => {
  for (const [loader, error, body] of [
    ['loadAuditLoggingState', 'auditError', { enabled: true, retentionDays: 9 }],
    ['loadReflectorContentMode', 'reflectorError', { snapshot: { globalSettings: { memoryContentMode: 'agent' } } }],
    ['loadIndexContentMode', 'indexError', { indexContentMode: 'agent' }],
    ['loadStorageStatus', 'storageError', { authenticated: false }],
    ['loadLoggingConfig', 'loggingMessage', { level: 'warn' }],
  ] as const) {
    let fail = true;
    const f = fixture(() => fail ? json({ error: 'Fixture read unavailable' }, 503) : json(body));
    await f.run(`${loader}()`);
    assert.equal(f.run(error), 'Fixture read unavailable');
    fail = false;
    await f.run(`${loader}()`);
    assert.equal(f.run(error), '');
  }
});

test('malformed boot acknowledgement stays an error instead of being accepted as empty success', async () => {
  const f = fixture((_url, options) => options?.method === 'POST' ? new Response('invalid JSON') : json({ bootAgents: [] }));
  await f.run("saveBootAgentVariable({agentId:'voice',displayName:'Voice'}, 'enabled', true)");
  assert.equal(f.run('bootManagerFeedback.type'), 'error');
});

test('SystemSettings reads Active Model Info from statusStore, never calls /api/model-info, and disables index select for non-owners', () => {
  assert.doesNotMatch(source, /\/api\/model-info/);

  const f = fixture(() => json({ enabled: false, retentionDays: 7, level: 'info', authenticated: false, snapshot: {}, indexContentMode: 'user', bootAgents: [] }));
  f.mount();
  assert.equal(f.calls.some(call => call.url.includes('/api/model-info')), false);

  const loadingHtml = renderSystemSettings({ status: null, owner: false });
  assert.match(loadingHtml, /Loading\.\.\./);
  assert.doesNotMatch(loadingHtml, /Status:<\/span>\s*<span[^>]*>Unavailable/);
  // Memory Search Index select must be disabled when !$isOwner
  assert.match(loadingHtml, /Memory Search Index[\s\S]*?<select[^>]*disabled/);

  const loadedHtml = renderSystemSettings({
    status: {
      data: {
        model: {
          current: 'qwen3.5:9b-lora',
          base: 'qwen3.5:9b',
          adapter: { status: 'active', modelName: 'qwen3.5:9b-lora', runLabel: 'run-2026-12' },
        },
      },
      error: null,
    },
    owner: true,
  });
  assert.match(loadedHtml, /qwen3\.5:9b-lora/);
  assert.match(loadedHtml, /run-2026-12/);
  assert.doesNotMatch(loadedHtml, /Memory Search Index[\s\S]*?<select[^>]*disabled/);
});

test('handleIndexContentModeChange surfaces server error and non-JSON proxy errors, and loaders abort on destroy or supersede', async () => {
  const f = fixture(() => json({ error: 'Owner role required for index update' }, 403));
  f.run("indexContentMode = 'user'");
  const target = { value: 'all' };
  f.context.event = { target };
  await f.run('handleIndexContentModeChange(event)');
  assert.equal(f.run('indexContentMode'), 'user');
  assert.equal(target.value, 'user');
  assert.match(f.alerts[0], /Owner role required for index update/);

  const htmlErr = fixture(() => new Response('<html>502 Bad Gateway</html>', { status: 502 }));
  await htmlErr.run('loadLoggingConfig()');
  assert.match(htmlErr.run('loggingMessage'), /HTTP 502/);

  const pending: Array<{ signal?: AbortSignal | null; resolve: (res: Response) => void }> = [];
  const asyncFixture = fixture((_url, options) => new Promise<Response>(resolve => {
    pending.push({ signal: options?.signal, resolve });
  }));
  const older = asyncFixture.run('loadLoggingConfig()');
  const newer = asyncFixture.run('loadLoggingConfig()');
  assert.equal(pending[0].signal?.aborted, true);
  pending[1].resolve(json({ level: 'debug' }));
  await newer;
  pending[0].resolve(json({ level: 'error' }));
  await older;
  assert.equal(asyncFixture.run('logLevel'), 'debug', 'stale superseded read must not overwrite newer read');

  const closing = asyncFixture.run('loadAuditLoggingState()');
  asyncFixture.destroy();
  assert.equal(pending[2].signal?.aborted, true);
  pending[2].resolve(json({ enabled: true, retentionDays: 30 }));
  await closing;
  assert.equal(asyncFixture.run('auditLoggingEnabled'), null, 'unmounted component must ignore late responses');
});
