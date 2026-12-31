import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-escalation-'));
process.env.METAHUMAN_ROOT = root;
fs.mkdirSync(path.join(root, 'etc'));
fs.mkdirSync(path.join(root, 'bin'));
fs.writeFileSync(path.join(root, 'bin', 'llama-cpp-services'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
const configPath = path.join(root, 'etc', 'tool-executor.json');
const { setAuditEnabled } = await import('../system/audit.js');
setAuditEnabled(false);
const { eventBus } = await import('../infrastructure/event-bus/client.js');
eventBus.disconnect();
const registry = await import('./escalation-backend.js');

test.after(() => fs.rmSync(root, { recursive: true, force: true }));

test('concurrent initialization waits for all supported backends', async () => {
  await Promise.all(Array.from({ length: 8 }, () => registry.ensureBackendsInitialized()));
  assert.deepEqual(registry.listBackends().map(backend => backend.id).sort(), [
    'claude-code', 'codex', 'gemini', 'qwen-code',
  ]);
});

const calls: string[] = [];
let receivedOptions: import('./escalation-backend.js').EscalationOptions | undefined;
let receivedPrompt = '';
function installFixtureBackends() {
  calls.length = 0;
  for (const id of ['claude-code', 'codex', 'gemini', 'qwen-code']) {
    registry.registerBackend({
      id, name: id, description: 'test fixture', supportsStreaming: false,
      async isAvailable() { calls.push(`available:${id}`); return true; },
      isReady() { return true; },
      async start() { calls.push(`start:${id}`); return true; },
      stop() {},
      async execute(prompt, options) { receivedPrompt = prompt; receivedOptions = options; calls.push(`execute:${id}`); return { success: true, output: id }; },
    });
  }
}

test('a retired or unknown explicit provider never invokes the default backend', async () => {
  installFixtureBackends();
  for (const preferredBackend of ['open-interpreter', 'ollama', 'openai', 'missing-provider']) {
    const result = await registry.escalate('fixture', { preferredBackend });
    assert.equal(result.success, false);
    assert.match(result.error || '', /not registered.*Settings/);
  }
  assert.deepEqual(calls, []);
});

test('an unavailable saved default never falls through to another backend', async () => {
  installFixtureBackends();
  for (const config of [
    { activeBackend: 'claude-code', escalation: { defaultBackend: 'open-interpreter' } },
    { activeBackend: 'open-interpreter', escalation: { defaultBackend: null } },
  ]) {
    fs.writeFileSync(configPath, JSON.stringify(config));
    assert.equal(registry.getActiveBackend(), undefined);
    const result = await registry.escalate('fixture');
    assert.equal(result.success, false);
    assert.match(result.error || '', /Choose a supported provider/);
  }
  assert.deepEqual(calls, []);
});

test('supported provider selection still executes only the selected backend', async () => {
  installFixtureBackends();
  fs.writeFileSync(configPath, JSON.stringify({ escalation: { defaultBackend: 'claude-code' } }));
  const result = await registry.escalate('fixture', { preferredBackend: 'codex' });
  assert.equal(result.success, true);
  assert.equal(result.output, 'codex');
  assert.deepEqual(calls, ['available:codex', 'execute:codex']);
});

test('settings reject retired providers and aliases before accessing profile configuration', async () => {
  const { handleSetBigBrotherConfig } = await import('../api/handlers/big-brother-config.js');
  const configBefore = fs.readFileSync(configPath, 'utf8');
  for (const provider of ['open-interpreter', 'ollama', 'openai', 'missing-provider', null]) {
    const result = await handleSetBigBrotherConfig({
      method: 'POST', path: '/api/big-brother-config',
      user: { id: 'fixture', username: 'fixture', role: 'owner', isAuthenticated: true },
      body: { enabled: true, provider },
    } as any);
    assert.equal(result.status, 400);
    assert.match(result.error || '', /Unsupported Big Brother provider/);
  }
  assert.equal(fs.readFileSync(configPath, 'utf8'), configBefore);
  assert.equal(fs.existsSync(path.join(root, 'profiles', 'fixture')), false);
});

test('escalation preserves profile identity and execution options across the terminal boundary', async () => {
  installFixtureBackends();
  const signal = new AbortController().signal;
  await registry.escalate('fixture', { preferredBackend: 'codex', username: 'fixture', signal, timeout: 1234 });
  assert.equal(receivedOptions?.username, 'fixture');
  assert.equal(receivedOptions?.signal, signal);
  assert.equal(receivedOptions?.timeout, 1234);
});

test('settings round-trip model and reasoning while the on/off switch preserves other settings', async () => {
  const { saveUserConfig, loadFreshOperatorConfig } = await import('../settings/config.js');
  const { handleSetBigBrotherConfig, handleGetBigBrotherConfig } = await import('../api/handlers/big-brother-config.js');
  saveUserConfig('operator.json', { bigBrotherMode: {
    enabled: false, provider: 'codex', model: 'gpt-6-luna', reasoningEffort: 'medium',
    delegateAll: false, maxRetries: 3, escalateOnStuck: false,
  } }, 'fixture');
  const req = { method: 'POST', path: '/api/big-brother-config',
    user: { id: 'fixture', username: 'fixture', role: 'owner', isAuthenticated: true } } as any;
  for (const enabled of [true, false, true, false]) {
    const response = await handleSetBigBrotherConfig({ ...req, body: { enabled, delegateAll: enabled } });
    assert.equal(response.status, 200);
    const config = loadFreshOperatorConfig('fixture').bigBrotherMode!;
    assert.equal(config.enabled, enabled);
    assert.equal(config.delegateAll, enabled);
    assert.equal(config.model, 'gpt-6-luna');
    assert.equal(config.reasoningEffort, 'medium');
    assert.equal(config.maxRetries, 3);
    assert.equal(config.escalateOnStuck, false);
  }
  assert.equal((await handleGetBigBrotherConfig(req)).status, 200);
  const changed = await handleSetBigBrotherConfig({ ...req, body: { provider: 'claude-code' } });
  assert.equal(changed.status, 200);
  assert.equal(loadFreshOperatorConfig('fixture').bigBrotherMode?.model, 'sonnet');
});

test('selected provider routes to Big Brother or local independently of the retired global switch', async () => {
  const { saveUserConfig } = await import('../settings/config.js');
  const { handleSetBigBrotherConfig } = await import('../api/handlers/big-brother-config.js');
  const { withUserContext } = await import('../storage/context.js');
  const { callProvider } = await import('../providers/bridge.js');
  installFixtureBackends();
  let localCalls = 0;
  const server = createServer((request, response) => {
    const route = request.url;
    let data;
    if (route === '/health') data = { status: 'ok' };
    else if (route === '/v1/models') data = { data: [{ id: 'local-qwen' }] };
    else {
      assert.equal(route, '/v1/chat/completions');
      localCalls++;
      data = { model: 'local-qwen', choices: [{ message: { content: 'Local reply' } }] };
    }
    request.resume();
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(data));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  fs.writeFileSync(path.join(root, 'etc', 'llm-backend.json'), JSON.stringify({
    activeBackend: 'llama-cpp', llamaCpp: { endpoint, model: 'local-qwen' },
  }));
  saveUserConfig('operator.json', { bigBrotherMode: {
    enabled: false, provider: 'codex', model: 'gpt-6-luna', reasoningEffort: 'medium', delegateAll: false,
  } }, 'fixture');
  try {
    await withUserContext({ userId: 'fixture', username: 'fixture', role: 'owner' }, async () => {
      for (const enabled of [true, false, true, false]) {
        await handleSetBigBrotherConfig({ method: 'POST', path: '/api/big-brother-config',
          user: { username: 'fixture', role: 'owner', isAuthenticated: true },
          body: { enabled: !enabled, delegateAll: !enabled } } as any);
        const schema = { type: 'object', properties: { route: { enum: ['new', 'steer', 'cancel'] } }, required: ['route'] };
        const result = await callProvider(enabled ? 'big-brother' : 'local', [{ role: 'user', content: 'Hi' }], { jsonSchema: schema });
        assert.equal(result.provider, enabled ? 'big-brother' : 'llama-cpp');
        assert.equal(result.model, enabled ? 'gpt-6-luna' : 'local-qwen');
        assert.equal(result.content, enabled ? 'codex' : 'Local reply');
        if (enabled) {
          assert.ok(receivedOptions?.modelRequest?.responseInstructions?.includes(JSON.stringify(schema)), 'Codex must receive the workflow schema including its allowed routing values');
          assert.match(receivedOptions?.modelRequest?.responseInstructions || '', /without Markdown fences/);
        }
      }
    });
    assert.equal(localCalls, 2);
    assert.equal(calls.filter(call => call === 'execute:codex').length, 2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('Big Brother preserves JSON-only requests without changing plain-text requests', async () => {
  const { saveUserConfig } = await import('../settings/config.js');
  const { withUserContext } = await import('../storage/context.js');
  const { callProvider } = await import('../providers/bridge.js');
  installFixtureBackends();
  saveUserConfig('operator.json', { bigBrotherMode: {
    enabled: true, provider: 'codex', model: 'gpt-6-luna', reasoningEffort: 'medium', delegateAll: true,
  } }, 'fixture');
  await withUserContext({ userId: 'fixture', username: 'fixture', role: 'owner' }, async () => {
    await callProvider('big-brother', [{ role: 'user', content: 'Hi' }], { format: 'json' });
    assert.equal(receivedPrompt, '');
    assert.match(receivedOptions?.modelRequest?.responseInstructions || '', /Return only the final JSON value/);
    await callProvider('big-brother', [{ role: 'user', content: 'Hi' }], {});
    assert.equal(receivedPrompt, '');
    assert.deepEqual(receivedOptions?.modelRequest, { messages: [{ role: 'user', content: 'Hi' }] });
  });
});

test('Codex graph calls retain native message roles, image positions and the unchanged response contract', async () => {
  const { saveUserConfig } = await import('../settings/config.js');
  const { withUserContext } = await import('../storage/context.js');
  const { callProvider } = await import('../providers/bridge.js');
  installFixtureBackends();
  saveUserConfig('operator.json', { bigBrotherMode: { provider: 'codex' } }, 'native-fixture');
  const messages: import('../providers/types.js').ProviderMessage[] = [
    { role: 'system', content: 'Supplied graph instructions.' },
    { role: 'user', content: 'Previous request.' },
    { role: 'assistant', content: 'Recorded reply.' },
    { role: 'user', content: [{ type: 'text', text: 'Current frame.' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,YQ==', detail: 'high' } }] },
  ];
  const schema = { type: 'object', properties: { selected: { type: 'string' } } };
  await withUserContext({ userId: 'native-fixture', username: 'native-fixture', role: 'owner' }, async () => {
    await callProvider('big-brother', messages, { jsonSchema: schema, enableThinking: false, contextWindow: 872000 });
  });
  assert.equal(receivedPrompt, '');
  assert.deepEqual(receivedOptions?.modelRequest?.messages, messages);
  assert.equal(receivedOptions?.modelRequest?.responseInstructions,
    'Return only the final JSON value, without Markdown fences or surrounding commentary.'
    + '\nThe final response must conform to this JSON Schema:\n' + JSON.stringify(schema));
  assert.equal(receivedOptions?.images, undefined, 'Images remain attached to their original message');
  assert.equal(receivedOptions?.enableThinking, false);
  assert.equal(receivedOptions?.modelRequest?.contextWindow, 872000);
});

test('status-widget assignments route Persona to Big Brother and preserve independent specialist adapters', async () => {
  const { saveUserConfig } = await import('../settings/config.js');
  const { withUserContext } = await import('../storage/context.js');
  const { callLLM } = await import('./model-router.js');
  const { handleAssignModelRole, handleGetModelRegistry } = await import('../api/handlers/model-registry.js');
  const { resolveModelForCognitiveMode } = await import('./model-resolver.js');
  installFixtureBackends();
  const requests: any[] = [];
  const server = createServer(async (request, response) => {
    let data: any;
    if (request.url === '/health') data = { status: 'ok' };
    else if (request.url === '/v1/models') data = { data: [{ id: 'qwen-fixture' }] };
    else if (request.url?.startsWith('/lora-adapters?model=')) {
      data = [
        { id: 0, path: '/models/local.gguf', scale: 0 },
        { id: 1, path: '/models/intent.gguf', scale: 0 },
        { id: 2, path: '/models/task.gguf', scale: 0 },
      ];
    } else {
      assert.equal(request.url, '/v1/chat/completions');
      let body = '';
      for await (const chunk of request) body += chunk;
      requests.push(JSON.parse(body));
      data = { model: 'qwen-fixture', choices: [{ message: { content: 'Local fixture reply' }, finish_reason: 'stop' }] };
    }
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(data));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  fs.writeFileSync(path.join(root, 'etc', 'llm-backend.json'), JSON.stringify({
    activeBackend: 'llama-cpp', llamaCpp: { endpoint, model: 'qwen-fixture' },
  }));
  const definition = (adapterPath: string) => ({ provider: 'llama-cpp', model: 'qwen-fixture', roles: [],
    description: 'Fixture specialist', adapters: [], options: { endpoint, lora: [{ path: adapterPath, scale: 1 }] } });
  saveUserConfig('models.json', { version: '1', description: 'Mixed role fixture',
    defaults: { persona: 'local', orchestrator: 'intent', environmentActionSelector: 'task' },
    models: {
      local: definition('/models/local.gguf'),
      intent: definition('/models/intent.gguf'),
      task: definition('/models/task.gguf'),
    },
    cognitiveModeMappings: { environment: { persona: 'local', orchestrator: 'intent', environmentActionSelector: 'task' } },
  }, 'fixture');
  saveUserConfig('operator.json', { bigBrotherMode: { enabled: false, delegateAll: false,
    provider: 'codex', model: 'fixture-sol', reasoningEffort: 'none' } }, 'fixture');
  fs.writeFileSync(path.join(root, 'etc', 'tool-executor.json'), JSON.stringify({
    backends: { gemini: { modelId: 'fixture-gemini-model' } },
  }));
  const user = { username: 'fixture', userId: 'fixture', role: 'owner', isAuthenticated: true } as const;
  const assign = (role: string, modelId: string) => handleAssignModelRole({ user, body: { role, modelId, cognitiveMode: 'environment' } } as any);
  try {
    await withUserContext({ userId: 'fixture', username: 'fixture', role: 'owner' }, async () => {
      const inventory = await handleGetModelRegistry({ user, query: { cognitiveMode: 'environment' } } as any);
      assert.equal(inventory.status, 200);
      const data = inventory.data as any;
      assert.equal(data.modelCategories.bigBrother[0].id, 'big-brother.configured');
      assert.equal(data.modelCategories.bigBrother[1].id, 'big-brother.codex');
      assert.equal(data.modelCategories.bigBrother[2].id, 'big-brother.gemini');
      assert.equal(data.modelCategories.bigBrother[3].id, 'big-brother.qwen-code');
      assert.equal(data.roleAssignments.orchestrator, 'intent');
      assert.equal((await assign('persona', 'big-brother.configured')).status, 200);
      const selected = resolveModelForCognitiveMode('environment', 'persona', 'fixture');
      assert.equal(selected.provider, 'big-brother');
      assert.equal(selected.model, 'fixture-sol');
      assert.equal(calls.length, 0, 'Role assignment must not invoke the selected provider');
      assert.equal(requests.length, 0, 'Inventory and assignment must not generate warmup inference');
      for (const role of ['orchestrator', 'persona', 'environmentActionSelector'] as const) {
        const result = await callLLM({ role, cognitiveMode: 'environment', userId: 'fixture', messages: [{ role: 'user', content: 'Fixture request' }] });
        assert.equal(result.provider, role === 'persona' ? 'big-brother' : 'llama-cpp');
      }
      assert.deepEqual(requests.map(request => request.lora), [[{ id: 1, scale: 1 }], [{ id: 2, scale: 1 }]]);
      assert.equal(calls.filter(call => call === 'execute:codex').length, 1);
      assert.equal((await assign('persona', 'local')).status, 200);
      const local = await callLLM({ role: 'persona', cognitiveMode: 'environment', userId: 'fixture', messages: [{ role: 'user', content: 'Local request' }] });
      assert.equal(local.provider, 'llama-cpp');
      assert.deepEqual(requests.at(-1).lora, [{ id: 0, scale: 1 }]);
      assert.equal((await assign('persona', 'big-brother.configured')).status, 200);
      saveUserConfig('operator.json', { bigBrotherMode: { provider: 'codex', model: 'fixture-updated' } }, 'fixture');
      assert.equal(resolveModelForCognitiveMode('environment', 'persona', 'fixture').model, 'fixture-updated',
        'Backend Settings changes are reflected without stale registry copies');
      assert.equal((await assign('persona', 'big-brother.gemini')).status, 200);
      const geminiSelected = resolveModelForCognitiveMode('environment', 'persona', 'fixture');
      assert.equal(geminiSelected.provider, 'big-brother');
      assert.equal(geminiSelected.model, 'fixture-gemini-model');
      assert.equal(geminiSelected.metadata?.cliProvider, 'gemini');
      assert.deepEqual(geminiSelected.capabilities, ['text', 'image']);
      const geminiResult = await callLLM({
        role: 'persona',
        cognitiveMode: 'environment',
        userId: 'fixture',
        messages: [{
          role: 'user',
          content: [
            { type: 'text', text: 'What do you see?' },
            { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/2Q==' } },
          ],
        }],
      });
      assert.equal(geminiResult.provider, 'big-brother');
      assert.equal(geminiResult.model, 'fixture-gemini-model');
      assert.equal(calls.at(-1), 'execute:gemini');
      assert.deepEqual(receivedOptions?.modelRequest?.messages, [{
        role: 'user',
        content: [
          { type: 'text', text: 'What do you see?' },
          { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/2Q==' } },
        ],
      }]);
      assert.equal((await assign('persona', 'default.embedder')).status, 400);
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('Big Brother forwards per-call reasoning without changing its configured default', async () => {
  const { saveUserConfig } = await import('../settings/config.js');
  const { withUserContext } = await import('../storage/context.js');
  const { callProvider } = await import('../providers/bridge.js');
  installFixtureBackends();
  saveUserConfig('operator.json', { bigBrotherMode: { enabled: true, provider: 'codex', reasoningEffort: 'medium' } }, 'reasoning-fixture');
  await withUserContext({ userId: 'reasoning-fixture', username: 'reasoning-fixture', role: 'owner' }, async () => {
    for (const enableThinking of [true, false, undefined]) {
      await callProvider('big-brother', [{ role: 'user', content: 'Hi' }], { enableThinking });
      assert.equal(receivedOptions?.enableThinking, enableThinking);
    }
  });
});

test('handleSetBigBrotherConfig pre-warms enabled/switched Big Brother provider in background without blocking HTTP response', async () => {
  const { saveUserConfig } = await import('../settings/config.js');
  const { handleSetBigBrotherConfig } = await import('../api/handlers/big-brother-config.js');
  const { registerBackend } = await import('./escalation-backend.js');

  const events: string[] = [];
  let ready = false;
  let releaseWarmup!: () => void;
  let failNextWarmup = false;

  registerBackend({
    id: 'gemini',
    name: 'gemini',
    description: 'gemini',
    supportsStreaming: true,
    async isAvailable() {
      events.push('available:gemini');
      return true;
    },
    isReady() {
      return ready;
    },
    async start() {
      events.push('start:gemini');
      ready = true;
      return true;
    },
    async warmup(options) {
      events.push(`warmup:gemini:${options?.model}:${options?.reasoningEffort ?? 'default'}`);
      if (failNextWarmup) {
        failNextWarmup = false;
        throw new Error('fixture warmup failure');
      }
      await new Promise<void>(resolve => { releaseWarmup = resolve; });
      events.push('warmup-settled:gemini');
    },
    stop() {
      ready = false;
    },
    async execute() {
      return { success: true, output: 'gemini' };
    },
  });

  saveUserConfig('operator.json', {
    bigBrotherMode: { enabled: false, provider: 'gemini', model: 'gemini-4-hydrogen-low', reasoningEffort: 'low', delegateAll: false },
  }, 'prewarm-user');

  const user = { username: 'prewarm-user', role: 'owner', isAuthenticated: true };

  // Enabling Big Brother returns 200 immediately while background warmup is still in flight
  const enableResponse = await handleSetBigBrotherConfig({
    method: 'POST',
    path: '/api/big-brother-config',
    user,
    body: { enabled: true, provider: 'gemini', model: 'gemini-4-hydrogen-low', delegateAll: true },
  } as any);
  assert.equal(enableResponse.status, 200);
  assert.equal(events.includes('warmup-settled:gemini'), false, 'HTTP response must not block on warmup completion');

  for (let i = 0; i < 20 && !releaseWarmup; i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.deepEqual(events, [
    'available:gemini',
    'start:gemini',
    'warmup:gemini:gemini-4-hydrogen-low:low',
  ]);
  releaseWarmup();
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(events.at(-1), 'warmup-settled:gemini');

  // Updating unrelated flags while already enabled does not re-run warmup
  const countBeforeFlagChange = events.length;
  const flagResponse = await handleSetBigBrotherConfig({
    method: 'POST',
    path: '/api/big-brother-config',
    user,
    body: { maxRetries: 2 },
  } as any);
  assert.equal(flagResponse.status, 200);
  await new Promise(resolve => setTimeout(resolve, 15));
  assert.equal(events.length, countBeforeFlagChange);

  // Switching reasoningEffort while already enabled triggers warmup for the new target without unhandled rejection on error
  failNextWarmup = true;
  let unhandledError: unknown;
  const onUnhandled = (reason: unknown) => { unhandledError = reason; };
  process.once('unhandledRejection', onUnhandled);
  try {
    const switchResponse = await handleSetBigBrotherConfig({
      method: 'POST',
      path: '/api/big-brother-config',
      user,
      body: { reasoningEffort: 'high' },
    } as any);
    assert.equal(switchResponse.status, 200);
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(events.at(-1), 'warmup:gemini:gemini-4-hydrogen-low:high');
    assert.equal(unhandledError, undefined, 'Failed background prewarm must be caught and audited without unhandledRejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
    installFixtureBackends();
  }
});

test('escalation_execute audit log omits promptPreview content and supports async isReady()', async () => {
  const { setAuditEnabled: toggleAudit } = await import('../system/audit.js');
  const auditDir = path.join(root, 'logs', 'audit');
  fs.rmSync(auditDir, { recursive: true, force: true });
  let readyCalls = 0;
  let startCalls = 0;
  registry.registerBackend({
    id: 'codex',
    name: 'codex',
    description: 'async-ready fixture',
    supportsStreaming: true,
    async isAvailable() { return true; },
    async isReady() {
      readyCalls++;
      return readyCalls > 1;
    },
    async start() {
      startCalls++;
      return true;
    },
    stop() {},
    async execute() { return { success: true, output: 'done' }; },
  });

  toggleAudit(true);
  try {
    const secretPrompt = 'TOP_SECRET_USER_PROMPT_SHOULD_NOT_BE_LOGGED_12345';
    const first = await registry.escalate(secretPrompt, { preferredBackend: 'codex' });
    assert.equal(first.success, true);
    assert.equal(startCalls, 1, 'async isReady() === false triggers start()');

    const second = await registry.escalate(secretPrompt, { preferredBackend: 'codex' });
    assert.equal(second.success, true);
    assert.equal(startCalls, 1, 'async isReady() === true skips start()');

    const files = fs.readdirSync(auditDir).filter(f => f.endsWith('.ndjson'));
    assert.ok(files.length > 0, 'Audit file must be written');
    const lines = files.flatMap(f => fs.readFileSync(path.join(auditDir, f), 'utf8').trim().split('\n').filter(Boolean));
    const execEvents = lines.map(l => JSON.parse(l)).filter(e => e.event === 'escalation_execute');
    assert.equal(execEvents.length, 2);
    for (const evt of execEvents) {
      assert.equal(Object.hasOwn(evt.details || {}, 'promptPreview'), false, 'promptPreview must not be logged');
      assert.equal(JSON.stringify(evt).includes('TOP_SECRET_USER_PROMPT'), false, 'Prompt content must not leak into audit log');
      assert.equal(evt.details.promptLength, secretPrompt.length);
    }
  } finally {
    toggleAudit(false);
    installFixtureBackends();
  }
});

test('tool-loop specialist LoRAs zero scale on non-tool calls, and resolveBigBrotherDelegationModel blocks Local-mode delegation', async () => {
  const { saveUserConfig } = await import('../settings/config.js');
  const { withUserContext } = await import('../storage/context.js');
  const { callLLM } = await import('./model-router.js');
  const { resolveBigBrotherDelegationModel } = await import('./model-resolver.js');
  const requests: any[] = [];
  const server = createServer(async (request, response) => {
    let data: any;
    if (request.url === '/health') data = { status: 'ok' };
    else if (request.url === '/v1/models') data = { data: [{ id: 'qwen-tool-fixture' }] };
    else if (request.url?.startsWith('/lora-adapters?model=')) {
      data = [{ id: 0, path: '/models/tool-loop.gguf', scale: 0 }];
    } else {
      let body = '';
      for await (const chunk of request) body += chunk;
      requests.push(JSON.parse(body));
      data = { model: 'qwen-tool-fixture', choices: [{ message: { content: '{"ok":true}' }, finish_reason: 'stop' }] };
    }
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(data));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  try {
    saveUserConfig('models.json', {
      version: '1',
      description: 'Local tool-loop specialist fixture',
      defaults: { autonomy: 'tool-loop-9b', coder: 'base-9b' },
      models: {
        'base-9b': {
          provider: 'llama-cpp',
          model: 'qwen-tool-fixture',
          roles: ['coder'],
          description: 'Unadapted base',
          adapters: [],
          options: { endpoint, lora: [] },
        },
        'tool-loop-9b': {
          provider: 'llama-cpp',
          model: 'qwen-tool-fixture',
          roles: ['autonomy', 'persona'],
          description: 'Tool-loop specialist',
          adapters: ['/models/tool-loop.gguf'],
          options: { endpoint, lora: [{ path: '/models/tool-loop.gguf', scale: 1 }] },
          metadata: { specialist: 'tool-loop', promptDistilled: true },
        },
      },
      cognitiveModeMappings: {
        environment: { autonomy: 'tool-loop-9b', persona: 'tool-loop-9b', coder: 'base-9b' },
      },
    }, 'local-owner');
    saveUserConfig('operator.json', {
      bigBrotherMode: { enabled: false, provider: 'gemini', model: 'gemini-4-hydrogen-low', delegateAll: false },
    }, 'local-owner');

    await withUserContext({ userId: 'local-owner', username: 'local-owner', role: 'owner' }, async () => {
      assert.equal(
        resolveBigBrotherDelegationModel('local-owner', 'environment'),
        null,
        'Local-only model assignments with bigBrotherMode.enabled=false must not enable Big Brother delegation',
      );

      // 1. Non-tool controller assessment on role='autonomy' -> scale=0
      await callLLM({
        role: 'autonomy',
        cognitiveMode: 'environment',
        userId: 'local-owner',
        messages: [{ role: 'user', content: 'Assess controller activations' }],
        options: { format: 'json' },
      });
      assert.deepEqual(requests.at(-1)?.lora, [{ id: 0, scale: 0 }]);

      // 2. Embodied tool-loop call on role='autonomy' WITH native tools -> scale=1
      await callLLM({
        role: 'autonomy',
        cognitiveMode: 'environment',
        userId: 'local-owner',
        messages: [{ role: 'user', content: 'Turn 45 deg' }],
        options: {
          tools: [{
            type: 'function',
            function: { name: 'move_body', description: 'Move', parameters: { type: 'object', properties: {} } },
          }],
        },
      });
      assert.deepEqual(requests.at(-1)?.lora, [{ id: 0, scale: 1 }]);

      // 3. Assigning coder to big-brother.gemini enables resolveBigBrotherDelegationModel with gemini provider
      saveUserConfig('models.json', {
        version: '1',
        description: 'Hybrid Big Brother coder fixture',
        defaults: { autonomy: 'tool-loop-9b', coder: 'big-brother.gemini' },
        models: {
          'tool-loop-9b': {
            provider: 'llama-cpp',
            model: 'qwen-tool-fixture',
            roles: ['autonomy'],
            description: 'Tool-loop specialist',
            adapters: ['/models/tool-loop.gguf'],
            options: { endpoint, lora: [{ path: '/models/tool-loop.gguf', scale: 1 }] },
            metadata: { specialist: 'tool-loop', promptDistilled: true },
          },
        },
        cognitiveModeMappings: {
          environment: { autonomy: 'tool-loop-9b', coder: 'big-brother.gemini' },
        },
      }, 'local-owner');
      const delegated = resolveBigBrotherDelegationModel('local-owner', 'environment');
      assert.ok(delegated);
      assert.equal(delegated.provider, 'big-brother');
      assert.equal(delegated.metadata?.cliProvider, 'gemini');
    });
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
