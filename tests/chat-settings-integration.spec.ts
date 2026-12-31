import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import ts from 'typescript';

const source = fs.readFileSync(new URL('../apps/site/src/components/ChatSettings.svelte', import.meta.url), 'utf8');
const scriptText = source.match(/<script lang="ts">([\s\S]*?)<\/script>/)![1];
const script = ts.createSourceFile('ChatSettings.ts', scriptText, ts.ScriptTarget.Latest, true);
const transpile = (code: string) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
type Call = { method: 'GET' | 'PUT' | 'POST'; body?: any };

function fixture(respond: (call: Call) => Promise<Response> | Response) {
  const calls: Call[] = [];
  let mounted!: () => Promise<void>;
  const context = vm.createContext({
    onMount: (callback: () => Promise<void>) => { mounted = callback; },
    apiFetch: async (url: string, options?: RequestInit) => {
      assert.equal(url, '/api/chat-settings');
      const method = options?.method ?? 'GET';
      assert.ok(method === 'GET' || method === 'PUT' || method === 'POST');
      const call: Call = { method, body: options?.body ? JSON.parse(String(options.body)) : undefined };
      calls.push(call);
      return respond(call);
    },
    console: { error() {} },
  });
  vm.runInContext(transpile(script.statements.filter(node => !ts.isImportDeclaration(node)).map(node => node.getText(script)).join('\n')), context);
  return {
    calls,
    mount: () => mounted(),
    run: (code: string) => vm.runInContext(code, context),
    snapshot: (expression: string) => JSON.parse(vm.runInContext(`JSON.stringify(${expression})`, context)),
  };
}

test('a single-field UI save reaches the canonical profile owner without rewriting other saved settings', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-chat-settings-'));
  process.env.METAHUMAN_ROOT = root;
  const { ROOT, registerProfileStorageConfigGetter } = await import('../packages/core/src/storage/path-builder.js');
  assert.equal(ROOT, root);
  const { eventBus } = await import('../packages/core/src/infrastructure/event-bus/client.js');
  eventBus.disconnect();
  const { setAuditEnabled } = await import('../packages/core/src/system/audit.js');
  setAuditEnabled(false);
  const { withUserContext } = await import('../packages/core/src/storage/context.js');
  const handlers = await import('../packages/core/src/api/handlers/chat-settings.js');
  const username = 'chat-settings-fixture';
  const profile = path.join(root, 'profiles', username);
  fs.mkdirSync(path.join(profile, 'etc'), { recursive: true });
  registerProfileStorageConfigGetter(candidate => candidate === username ? { path: profile, type: 'internal' } : undefined);
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true });
  fs.copyFileSync(new URL('../etc/chat-settings.json', import.meta.url), path.join(root, 'etc', 'chat-settings.json'));
  const profileConfig = JSON.parse(fs.readFileSync(path.join(root, 'etc', 'chat-settings.json'), 'utf8'));
  profileConfig.settings.innerBufferLimit.value = 115;
  profileConfig.settings.systemBufferLimit.value = 140;
  fs.writeFileSync(path.join(profile, 'etc', 'chat-settings.json'), JSON.stringify(profileConfig));
  const user = { isAuthenticated: true, userId: username, username, role: 'owner' as const };
  try {
    const f = fixture(call => withUserContext(user, async () => {
      const req = { path: '/api/chat-settings', method: call.method, body: call.body, user };
      const result = await (call.method === 'GET' ? handlers.handleGetChatSettings(req)
        : call.method === 'PUT' ? handlers.handleUpdateChatSettings(req) : handlers.handleApplyChatPreset(req));
      return json(result.data ?? { error: result.error }, result.status ?? 200);
    }));
    await f.mount();
    f.run('settings.conversationBufferLimit = 45');
    await f.run("saveSettings('conversationBufferLimit')");
    assert.deepEqual(f.calls.map(call => call.method), ['GET', 'PUT']);
    assert.deepEqual(f.calls[1].body, { updates: { conversationBufferLimit: 45 } });
    const saved = JSON.parse(fs.readFileSync(path.join(profile, 'etc', 'chat-settings.json'), 'utf8'));
    assert.equal(saved.settings.conversationBufferLimit.value, 45);
    assert.equal(saved.settings.innerBufferLimit.value, 115);
    assert.equal(saved.settings.systemBufferLimit.value, 140);
    assert.equal(f.snapshot('scope.hasUserOverride'), true);
    for (const preset of ['focused', 'balanced', 'immersive', 'minimal']) await f.run(`applyPreset('${preset}')`);
    assert.deepEqual(f.calls.slice(2).map(call => call.body.preset), ['focused', 'balanced', 'immersive', 'minimal']);
    assert.equal(f.snapshot('settings.conversationBufferLimit'), 10);
    assert.equal(f.snapshot('settings.unifiedConsciousness'), false);
  } finally {
    eventBus.disconnect();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
