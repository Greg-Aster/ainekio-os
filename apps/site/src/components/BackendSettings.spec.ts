import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import vm from 'node:vm';
import { compile } from 'svelte/compiler';
import { writable } from 'svelte/store';
import ts from 'typescript';
import { MODEL_ROLE_OPTIONS } from '@metahuman/core/model-roles';
import { readJsonSafe } from '../lib/client/api-config.js';

const componentRequire = createRequire(import.meta.url);

// Execute actual component scripts; HTTP, media and lifecycle are test boundaries.
function component(name: string, apiFetch: (url: string, init?: RequestInit) => Promise<Response>) {
  const source = readFileSync(new URL(`./${name}.svelte`, import.meta.url), 'utf8').match(/<script lang="ts">([\s\S]*?)<\/script>/)![1];
  const ast = ts.createSourceFile(`${name}.ts`, source, ts.ScriptTarget.Latest, true);
  let mount = () => {}, destroy = () => {};
  const context = vm.createContext({ apiFetch, readJsonSafe, AbortController, AbortSignal, console,
    DEFAULT_OLLAMA_CHAT_MODEL: 'fixture-default', statusRefreshTrigger: { update() {} },
    window: { dispatchEvent() {} }, CustomEvent: class {},
    onMount(callback: () => void) { mount = callback; }, onDestroy(callback: () => void) { destroy = callback; },
  });
  vm.runInContext(ts.transpileModule(ast.statements.filter(node => !ts.isImportDeclaration(node)).map(node => node.getText(ast)).join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, context);
  return { context, field: (code: string) => vm.runInContext(code, context), mount: () => mount(), destroy: () => destroy() };
}

function bindRelativeHelperImports(ast: ts.SourceFile, baseUrl: URL, target: Record<string, unknown>) {
  for (const node of ast.statements) {
    if (!ts.isImportDeclaration(node) || node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword) continue;
    const spec = (node.moduleSpecifier as ts.StringLiteral).text;
    if (!spec.startsWith('./server-status/') || spec.endsWith('.svelte')) continue;
    const mod = createRequire(baseUrl)(spec);
    const bindings = node.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const el of bindings.elements) {
        if (!el.isTypeOnly) target[el.name.text] = mod[(el.propertyName ?? el.name).text];
      }
    }
  }
}

function compileServerStatusSubcomponent(childUrl: URL, parentDeps: Record<string, unknown>, rootUrl: URL) {
  const source = readFileSync(childUrl, 'utf8');
  const compiled = compile(source, { filename: childUrl.pathname, generate: 'server' }).js.code;
  const code = ts.transpileModule(compiled, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const mod = { exports: {} as any };
  const localRequire = createRequire(childUrl);
  new Function('require', 'module', 'exports', code)(
    (spec: string) => {
      if (Object.hasOwn(parentDeps, spec)) return parentDeps[spec];
      if (spec.startsWith('../')) {
        const fromRoot = `./${spec.slice(3)}`;
        const parentRel = spec.slice(3);
        if (Object.hasOwn(parentDeps, parentRel)) return parentDeps[parentRel];
        if (Object.hasOwn(parentDeps, fromRoot)) return parentDeps[fromRoot];
        for (const key of Object.keys(parentDeps)) {
          if (key.startsWith('.') && new URL(key, rootUrl).href === new URL(spec, childUrl).href) {
            return parentDeps[key];
          }
        }
      }
      return localRequire(spec);
    },
    mod,
    mod.exports,
  );
  return mod.exports;
}

function renderSvelte(file: string, initialState: Record<string, unknown>, dependencies: Record<string, unknown> = {}): string {
  const rootUrl = new URL(file, import.meta.url);
  let source = readFileSync(rootUrl, 'utf8');
  const match = source.match(/<script\b[^>]*>([\s\S]*?)<\/script>/)!;
  const offset = match.index! + match[0].indexOf('>') + 1;
  const ast = ts.createSourceFile(file, match[1], ts.ScriptTarget.Latest, true);
  const remaining = new Set(Object.keys(initialState));
  const edits: Array<{ start: number; end: number; value: string }> = [];
  for (const statement of ast.statements.filter(ts.isVariableStatement)) {
    for (const declaration of statement.declarationList.declarations) {
      const name = declaration.name.getText(ast);
      if (!remaining.has(name) || !declaration.initializer) continue;
      edits.push({
        start: offset + declaration.initializer.getStart(ast),
        end: offset + declaration.initializer.end,
        value: `__renderState[${JSON.stringify(name)}]`,
      });
      remaining.delete(name);
    }
  }
  assert.equal(remaining.size, 0, `Unknown render fields: ${[...remaining].join(', ')}`);
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    source = source.slice(0, edit.start) + edit.value + source.slice(edit.end);
  }
  const compiled = compile(source, { filename: file, generate: 'server' }).js.code;
  const code = ts.transpileModule(compiled, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  const mod = { exports: {} as any };
  const fn = new Function('require', 'module', 'exports', '__renderState', code);
  fn(
    (specifier: string) => {
      if (Object.hasOwn(dependencies, specifier)) return dependencies[specifier];
      if (specifier.startsWith('./server-status/') && specifier.endsWith('.svelte')) {
        return compileServerStatusSubcomponent(new URL(specifier, rootUrl), dependencies, rootUrl);
      }
      return componentRequire(specifier);
    },
    mod,
    mod.exports,
    initialState,
  );
  const { render } = componentRequire('svelte/server');
  return render(mod.exports.default).body;
}
const settle = () => new Promise(resolve => setImmediate(resolve));
const config = { activeBackend: 'ollama', llamaCpp: { model: 'saved-brain' }, ollama: { defaultModel: 'saved-motion' } };
const live = { active: { resolvedBackend: 'ollama' }, available: { ollama: { installed: true, running: true } }, config, sharedArtifacts: [] };

test('backend observation never reloads drafts or fetches retired Ollama LoRA endpoint and settings save preserves other drafts', async () => {
  const requests: string[] = [];
  const { context, field } = component('BackendSettings', async (url, init) => {
    requests.push(url);
    return Response.json(init?.method === 'PUT' ? { success: true, config } : url.endsWith('/config') ? config : live);
  });
  await context.loadBackendSettings();
  field("llamaModel='unsaved brain';ollamaModel='unsaved motion'");
  await context.loadStatus();
  assert.equal(field('llamaModel'), 'unsaved brain');
  assert.equal(field('ollamaModel'), 'unsaved motion');
  assert.equal(requests.some(url => url.includes('/api/ollama/loras')), false, 'retired /api/ollama/loras path must never be fetched');
  await context.saveLlamaConfig();
  assert.equal(field('ollamaModel'), 'unsaved motion');
  assert.equal(field('configuredActiveBackend'), 'llama-cpp');
});

test('backend settings omits retired Ollama LoRA packaging path and releases replaced or destroyed status/config observations', async () => {
  const source = readFileSync(new URL('./BackendSettings.svelte', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /\/api\/ollama\/loras|loadOllamaLoras|buildOllamaLora|ollamaLoraAdapters|adapter_model\.safetensors/);

  const pending: { url: string; signal: AbortSignal; finish: (response: Response) => void }[] = [];
  const { context, field, destroy } = component('BackendSettings', async (url, init) => new Promise(resolve => {
    pending.push({ url, signal: init!.signal!, finish: resolve });
  }));
  const oldStatus = context.loadStatus();
  const currentStatus = context.loadStatus();
  assert.equal(pending[0].signal.aborted, true);
  pending[1].finish(Response.json(live)); await currentStatus;
  pending[0].finish(Response.json({ active: { resolvedBackend: 'offline' }, available: { ollama: { installed: false, running: false } }, sharedArtifacts: [] })); await oldStatus;
  assert.equal(field('resolvedBackend'), 'ollama');

  const failedStatus = context.loadStatus();
  pending[2].finish(Response.json({ error: 'Read failed' }, { status: 503 })); await failedStatus;
  assert.match(field('statusWarning'), /Read failed/);
  assert.equal(field('resolvedBackend'), 'ollama', 'failure preserves last known resolved backend');

  const status = context.loadStatus(); destroy();
  assert.equal(pending[3].signal.aborted, true);
  pending[3].finish(Response.json(live)); await status;
  assert.equal(await context.loadStatus(), false);
});

test('Big Brother submits only visible settings and restores acknowledged fields after failed write', async () => {
  const writes: Record<string, unknown>[] = [];
  let fail = false;
  const saved = { provider: 'codex', model: 'acknowledged', reasoningEffort: 'high', maxRetries: 8, escalateOnStuck: false };
  const { context, field } = component('BackendSettings', async (_url, init) => {
    if (init?.method === 'POST') {
      writes.push(JSON.parse(String(init.body)));
      return fail ? Response.json({ error: 'Native provider stop failed' }, { status: 500 })
        : Response.json({ success: true, config: saved });
    }
    return Response.json({ success: true, config: saved });
  });
  await context.loadBigBrotherConfig();
  fail = true; field("bigBrotherProvider='claude-code';bigBrotherModel='new draft'");
  await context.saveBigBrotherConfig();
  assert.equal(field('bigBrotherProvider'), 'codex');
  assert.equal(field('bigBrotherModel'), 'acknowledged');
  assert.match(field('error'), /Native provider stop failed/);
  assert.deepEqual(Object.keys(writes[0]).sort(), ['model', 'provider', 'reasoningEffort']);
  fail = false; await context.saveBigBrotherConfig();
  assert.equal(field('bigBrotherConfig').maxRetries, 8);
});

test('GPU observation is finite, superseded reads cannot overwrite and unmount releases its request', async () => {
  const pending: { signal: AbortSignal; finish: (response: Response) => void }[] = [];
  const { context, field, mount, destroy } = component('GPUMonitor', async (url, init) => {
    assert.equal(url, '/api/gpu-status');
    return new Promise(resolve => pending.push({ signal: init!.signal!, finish: resolve }));
  });
  mount(); assert.equal(pending.length, 1);
  const current = context.loadGPUStatus();
  assert.equal(pending[0].signal.aborted, true);
  pending[1].finish(Response.json({ available: true, gpus: [{ name: 'current' }] })); await current;
  pending[0].finish(Response.json({ error: 'Superseded GPU query failed' }, { status: 500 })); await settle();
  assert.equal(field('status').gpus[0].name, 'current');
  const last = context.loadGPUStatus(); destroy();
  assert.equal(pending[2].signal.aborted, true);
  pending[2].finish(Response.json({ error: 'Superseded GPU query failed' }, { status: 500 })); await last;
  assert.equal(field('status').available, true);
});

test('registered options save the admitted model and preserve current selection and newer draft', async () => {
  let finish!: (response: Response) => void;
  const writes: Record<string, any>[] = [];
  const first = { id: 'brain', provider: 'llama-cpp', model: 'brain', source: 'user-registry', options: { maxImageBytes: 1.5 * 1024 * 1024, contextWindow: 16384 } };
  const second = { ...first, id: 'motion', model: 'motion' };
  const { context, field } = component('ModelRegistrySettings', async (_url, init) => {
    if (init?.method === 'PUT') {
      writes.push(JSON.parse(String(init.body)));
      return new Promise(resolve => { finish = resolve; });
    }
    return Response.json({ success: true, availableModels: [first, second, { ...first, id: 'runtime', source: 'runtime-discovery' }] });
  });
  await context.loadRegistry();
  assert.equal(field('maxImageMb'), 1.5, 'existing byte capacity is not rounded on load');
  assert.equal(field('models').length, 2);
  const saving = context.saveModelOptions();
  field("selectedModelId='motion';loadSelectedOptions();contextWindow=32768");
  finish(Response.json({ success: true, model: { id: 'brain', capabilities: ['text'], options: first.options } })); await saving;
  assert.equal(writes[0].modelId, 'brain');
  assert.equal(writes[0].options.maxImageBytes, first.options.maxImageBytes);
  assert.equal(field('selectedModelId'), 'motion');
  assert.equal(field('contextWindow'), 32768);
  assert.match(field('message'), /saved/);
});

test('GPU handler returns measured memory and processes without removed Ollama policy', async () => {
  const source = readFileSync(new URL('../../../../packages/core/src/api/handlers/gpu-status.ts', import.meta.url), 'utf8');
  const ast = ts.createSourceFile('gpu-status.ts', source, ts.ScriptTarget.Latest, true);
  const queries: string[][] = [];
  let failure = '', empty = false;
  const execFile = (command: string, args: string[], _opts: unknown, cb: (err: Error | null, result?: { stdout: string; stderr: string }) => void) => {
    try {
      assert.equal(command, 'nvidia-smi');
      queries.push(args);
      if (failure && args[0].includes(failure)) {
        cb(new Error('Fixture command failed'));
        return;
      }
      const stdout = empty && args[0].startsWith('--query-compute')
        ? ''
        : args[0].startsWith('--query-gpu=')
          ? '0, GPU fixture, 24576, 10000, 14576, 70, 30'
          : '123, native-worker, 9000 MiB';
      cb(null, { stdout, stderr: '' });
    } catch (err) {
      cb(err as Error);
    }
  };
  const promisify = (fn: typeof execFile) => (command: string, args: string[], opts?: unknown) =>
    new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      fn(command, args, opts, (err, res) => (err ? reject(err) : resolve(res!)));
    });
  const context = vm.createContext({
    console,
    successResponse: (data: unknown) => ({ status: 200, data }),
    execFile,
    promisify,
  });
  vm.runInContext(ts.transpileModule(ast.statements.filter(node => !ts.isImportDeclaration(node)).map(node => node.getText(ast).replace(/^export /, '')).join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText, context);
  const ownerReq = { user: { isAuthenticated: true, role: 'owner', username: 'owner' } };
  const unauth = await context.handleGetGpuStatus({ user: { isAuthenticated: false } });
  assert.equal(unauth.status, 401);
  const standard = await context.handleGetGpuStatus({ user: { isAuthenticated: true, role: 'standard', username: 'user' } });
  assert.equal(standard.status, 403);
  const response = await context.handleGetGpuStatus(ownerReq);
  assert.equal(response.status, 200);
  assert.equal(response.data.gpus[0].memory.free, 14576);
  assert.equal(response.data.processes[0].pid, 123);
  assert.equal(response.data.processes[0].memory, 9000);
  assert.equal('recommendations' in response.data, false);
  assert.equal('ollama' in response.data, false);
  assert.equal(queries.length, 2);
  empty = true;
  assert.deepEqual(JSON.parse(JSON.stringify((await context.handleGetGpuStatus(ownerReq)).data.processes)), []);
  for (failure of ['query-gpu', 'query-compute']) {
    const failed = await context.handleGetGpuStatus(ownerReq);
    assert.equal(failed.status, 500);
    assert.match(failed.error, /Failed to query GPU status/i);
    assert.equal(failed.data, undefined, 'error must reach the shared adapter rather than being hidden by a fabricated data result');
  }
});

test('unavailable backend config stays unavailable and teardown does not start its follow-up reads', async () => {
  let finish!: (response: Response) => void;
  let failed = true;
  const requests: string[] = [];
  const { context, field, mount, destroy } = component('BackendSettings', async url => {
    requests.push(url);
    if (url.endsWith('/config')) return failed ? Response.json({ error: 'Unavailable' }, { status: 503 })
      : new Promise(resolve => { finish = resolve; });
    return Response.json(url.includes('big-brother') ? { config: { provider: 'codex' } } : live);
  });
  await context.loadBackendSettings();
  assert.equal(field('configLoaded'), false);
  failed = false; mount(); await settle(); destroy();
  const count = requests.length;
  finish(Response.json(config)); await settle();
  assert.equal(field('configLoaded'), false);
  assert.equal(requests.length, count, 'a closed initial loader does not issue follow-up requests');
  assert.equal(requests.some(url => url.includes('/api/ollama/loras')), false);
});

test('registry read replacement and teardown cannot replace edits or replay admitted writes', async () => {
  let finishRead!: (response: Response) => void, finishWrite!: (response: Response) => void;
  let signal!: AbortSignal;
  let writes = 0;
  const { context, field, destroy } = component('ModelRegistrySettings', async (_url, init) => {
    if (init?.method === 'PUT') {
      assert.equal(init.signal, undefined, 'view closure does not cancel the admitted persistence request');
      writes++; return new Promise(resolve => { finishWrite = resolve; });
    }
    signal = init!.signal!;
    return new Promise(resolve => { finishRead = resolve; });
  });
  const model = { id: 'brain', source: 'user-registry', provider: 'llama-cpp', model: 'brain', options: { contextWindow: 16384 } };
  const initial = context.loadRegistry(); finishRead(Response.json({ success: true, availableModels: [model] })); await initial;
  const refresh = context.loadRegistry();
  field('contextWindow=32768');
  finishRead(Response.json({ success: true, availableModels: [model] })); await refresh;
  assert.equal(field('contextWindow'), 32768, 'read completion cannot overwrite edits made after the read began');
  const saving = context.saveModelOptions();
  const pending = context.loadRegistry(); destroy(); assert.equal(signal.aborted, true);
  finishRead(Response.json({ success: true, availableModels: [] })); await pending;
  finishWrite(Response.json({ success: true, model })); await saving;
  assert.equal(writes, 1);
  assert.equal(field('models')[0].id, 'brain');
  assert.equal(field('message'), '', 'late write receipt does not update a closed view');
});

test('remote activeBackend is never coerced to auto, renders no false Selected pill, and omits retired Ollama LoRA card', async () => {
  const remoteConfig = { activeBackend: 'remote', llamaCpp: { model: 'brain' }, ollama: { defaultModel: 'motion' }, remote: { serverUrl: 'https://remote.example' } };
  const { context, field } = component('BackendSettings', async () => Response.json(remoteConfig));
  await context.loadBackendSettings();
  assert.equal(field('configuredActiveBackend'), 'remote');
  assert.equal(field('activeBackend'), null);

  const html = renderSvelte('./BackendSettings.svelte', {
    loading: false,
    configLoaded: true,
    configuredActiveBackend: 'remote',
    activeBackend: null,
  }, {
    '../lib/client/api-config': { apiFetch() { throw new Error('SSR must not fetch'); }, readJsonSafe },
    '@metahuman/core/model-defaults': { DEFAULT_OLLAMA_CHAT_MODEL: 'fixture-default' },
    '../stores/navigation': { statusRefreshTrigger: { update() {} } },
  });
  assert.match(html, /Current config uses Remote/);
  assert.doesNotMatch(html, />Selected<\/span>/);
  assert.doesNotMatch(html, /LoRA and fine-tuned models|adapter_model\.safetensors|Build &amp; use/);
});

test('switching Big Brother provider resets model and incompatible reasoning effort before saving', async () => {
  const writes: Array<Record<string, unknown>> = [];
  const { context, field } = component('BackendSettings', async (_url, init) => {
    if (init?.method === 'POST') {
      const payload = JSON.parse(String(init.body));
      writes.push(payload);
      return Response.json({ success: true, config: payload });
    }
    return Response.json({ success: true, config: { provider: 'codex', model: 'gpt-6.1-sol', reasoningEffort: 'none' } });
  });
  await context.loadBigBrotherConfig();
  assert.equal(field('bigBrotherProvider'), 'codex');
  assert.equal(field('bigBrotherReasoningEffort'), 'none');

  field("bigBrotherProvider = 'gemini'; handleBigBrotherProviderChange()");
  await settle();
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0], { provider: 'gemini', model: '', reasoningEffort: '' });
  assert.equal(field('bigBrotherReasoningEffort'), '');

  field("bigBrotherReasoningEffort = 'high'; bigBrotherProvider = 'claude-code'; handleBigBrotherProviderChange()");
  await settle();
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1], { provider: 'claude-code', model: '', reasoningEffort: '' });
});

test('non-JSON proxy HTML errors surface HTTP status cleanly and remote test/connect abort on destroy', async () => {
  const html502 = () => new Response('<html><body>502 Bad Gateway</body></html>', { status: 502, headers: { 'Content-Type': 'text/html' } });
  const { context, field } = component('BackendSettings', async () => html502());
  await context.loadBackendSettings();
  assert.match(field('configError'), /HTTP 502/);
  await context.saveDefaultBackend('llama-cpp');
  assert.match(field('error'), /HTTP 502/);
  field("remoteServerUrl = 'https://remote.example'");
  await context.testRemoteServerConnection();
  assert.equal(field('remoteServerTestResult.success'), false);
  assert.match(field('remoteServerTestResult.error'), /HTTP 502/);

  const pending: Array<{ signal?: AbortSignal | null; resolve: (res: Response) => void }> = [];
  const abortable = component('BackendSettings', async (_url, init) =>
    new Promise<Response>(resolve => { pending.push({ signal: init?.signal, resolve }); })
  );
  abortable.field("remoteServerUrl = 'https://remote.example'");
  const testReq = abortable.context.testRemoteServerConnection();
  const connectReq = abortable.context.connectToRemoteServer();
  abortable.destroy();
  assert.equal(pending[0].signal?.aborted, true);
  assert.equal(pending[1].signal?.aborted, true);
  pending[0].resolve(Response.json({ success: true }));
  pending[1].resolve(Response.json({ success: true, serverUrl: 'https://remote.example', sessionSaved: true }));
  await Promise.all([testReq, connectReq]);
  assert.equal(abortable.field('remoteServerTestResult'), null);
  assert.equal(abortable.field('connectedRemoteUrl'), '');

  const gpu = component('GPUMonitor', async () => html502());
  await gpu.context.loadGPUStatus();
  assert.equal(gpu.field('error'), 'HTTP 502');
});

test('ModelRegistrySettings rounds decimal MB image limits to integer bytes and handles non-JSON errors', async () => {
  const writes: Array<Record<string, any>> = [];
  let returnHtmlError = false;
  const model = { id: 'brain', provider: 'llama-cpp', model: 'brain', source: 'user-registry', options: { maxImageBytes: 5 * 1024 * 1024, contextWindow: 8192 } };
  const { context, field } = component('ModelRegistrySettings', async (_url, init) => {
    if (returnHtmlError) return new Response('<html>503</html>', { status: 503 });
    if (init?.method === 'PUT') {
      writes.push(JSON.parse(String(init.body)));
      return Response.json({ success: true, model });
    }
    return Response.json({ success: true, availableModels: [model] });
  });
  await context.loadRegistry();
  field('maxImageMb = 1.3');
  await context.saveModelOptions();
  assert.equal(writes[0].options.maxImageBytes, Math.round(1.3 * 1024 * 1024));
  assert.equal(Number.isInteger(writes[0].options.maxImageBytes), true);

  returnHtmlError = true;
  await context.saveModelOptions();
  assert.match(field('error'), /HTTP 503/);
});

test('GPUMonitor renders unavailable fallback when no GPUs are present and clamps usedPercent', () => {
  const deps = { '../lib/client/api-config': { apiFetch() { throw new Error('SSR must not fetch'); }, readJsonSafe } };
  const unavailableHtml = renderSvelte('./GPUMonitor.svelte', {
    loading: false,
    status: { available: false, gpus: [] },
  }, deps);
  assert.match(unavailableHtml, /No compatible GPU detected|unavailable/i);

  const clampedHtml = renderSvelte('./GPUMonitor.svelte', {
    loading: false,
    status: {
      available: true,
      gpus: [{
        index: 0,
        name: 'Fixture GPU',
        memory: { total: 1000, used: 1500, free: 0, usedPercent: 145, freePercent: 0 },
        utilization: { gpu: 50, memory: 50 },
      }],
    },
  }, deps);
  assert.match(clampedHtml, /width:\s*100%/);
  assert.doesNotMatch(clampedHtml, /width:\s*145%/);
});

function serverStatusScript(
  apiFetch: (url: string, init?: RequestInit) => Promise<Response>,
  extra: Record<string, unknown> = {},
) {
  const source = readFileSync(new URL('./ServerStatus.svelte', import.meta.url), 'utf8').match(/<script lang="ts">([\s\S]*?)<\/script>/)![1];
  const ast = ts.createSourceFile('ServerStatus.ts', source, ts.ScriptTarget.Latest, true);
  let mountCleanup: (() => void) | undefined;
  let mountCb: (() => unknown) | undefined;
  const baseContext: Record<string, unknown> = {
    apiFetch,
    readJsonSafe,
    AbortController,
    AbortSignal,
    DOMException,
    setTimeout,
    clearTimeout,
    console: { log() {}, debug() {}, error() {} },
    alert() {},
    MODEL_ROLE_OPTIONS,
    statusStore: writable(null),
    statusRefreshTrigger: writable(0),
    activeView: writable('chat'),
    systemSection: writable('settings'),
    graphEditorHref: () => '?workspace=graph-editor',
    currentMode: writable('dual'),
    isOwner: writable(true),
    modelRoleSections: [],
    discoveredModels: [],
    buildModelRoleSections: () => [],
    buildBaseModelChoices: () => [],
    getRemoteSyncConfig: async () => ({ configured: false }),
    document: Object.assign(new EventTarget(), { hidden: false }),
    window: new EventTarget(),
    onMount(cb: () => unknown) { mountCb = cb; },
  };
  bindRelativeHelperImports(ast, new URL('./ServerStatus.svelte', import.meta.url), baseContext);
  const context = vm.createContext({ ...baseContext, ...extra });
  vm.runInContext(ts.transpileModule(
    ast.statements.filter(node => !ts.isImportDeclaration(node) && !ts.isLabeledStatement(node)).map(node => node.getText(ast)).join('\n'),
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText, context);
  return {
    context,
    field: (code: string) => vm.runInContext(code, context),
    mount() {
      const cleanup = mountCb?.();
      if (typeof cleanup === 'function') mountCleanup = cleanup as () => void;
    },
    destroy() { mountCleanup?.(); },
  };
}

test('ServerStatus Local preset routes embedder locally, stops Big Brother unconditionally, validates HTTP responses and fails closed', async () => {
  const local9b = { id: 'llama-cpp.qwen3.5:9b', provider: 'llama-cpp', model: 'qwen3.5:9b', adapters: [], options: { lora: [] } };
  const local08b = { id: 'llama-cpp.environment-0.8b-base', provider: 'llama-cpp', model: 'environment-0.8b-base', adapters: [], options: { lora: [] } };
  const cpuEmbedder = { id: 'default.embedder', provider: 'llama-cpp', model: 'qwen3-embedding-0.6b', roles: ['embedder'], adapters: [], options: {} };
  const cloudDefault = { id: 'default.persona', provider: 'openai', model: 'gpt-4o', adapters: [], options: {} };

  const requests: Array<{ url: string; method: string; body?: any }> = [];
  const ui = serverStatusScript(async (url, init) => {
    const method = init?.method || 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ url, method, body });
    if (url.startsWith('/api/model-registry') && method === 'GET') {
      return Response.json({
        success: true,
        availableModels: [local9b, local08b, cpuEmbedder],
        roleAssignments: { persona: local9b.id, embedder: cpuEmbedder.id },
        defaults: { persona: local9b.id, embedder: cpuEmbedder.id },
        cognitiveModeMappings: { dual: { persona: local9b.id, embedder: cpuEmbedder.id } },
        modelCategories: { local: [local9b, local08b, cpuEmbedder], remote: [], bigBrother: [] },
      });
    }
    if (url === '/api/llm-backend/status') {
      return Response.json({
        config: { activeBackend: 'llama-cpp', llamaCpp: { endpoint: 'http://127.0.0.1:8080' }, ollama: { endpoint: 'http://127.0.0.1:11434' } },
        available: { llamaCpp: { configured: true, running: true }, ollama: { installed: false, running: false } },
      });
    }
    return Response.json({ success: true, running: false, sessionOpen: false, healthy: false, phase: 'stopped', installed: false });
  });

  // Fallback must NEVER pick non-local cloud default.{role}
  ui.field(`availableModels = ${JSON.stringify([cloudDefault])}; modelCategories = { local: [], remote: availableModels, bigBrother: [] };`);
  assert.equal(ui.field("resolveLocalPresetModelId('persona', 'dual')"), undefined);

  // Missing local embedder must fail visibly instead of printing "Local preset applied"
  ui.field(`availableModels = ${JSON.stringify([local9b, local08b])}; modelCategories = { local: availableModels, remote: [], bigBrother: [] };`);
  await ui.context.applyModelPreset('local');
  assert.match(ui.field('modelConfigurationError'), /No local model/i);
  assert.equal(ui.field('modelConfigurationNotice'), '');
  assert.equal(requests.some(r => r.method === 'POST' && r.url === '/api/model-registry'), false);

  // With local embedder present + remote activeBackend + closed bigBrother session, Local preset updates backend, disables & stops BB unconditionally, and assigns embedder across defaults and all 4 modes
  requests.length = 0;
  ui.field(`llmBackend = { activeBackend: 'remote', llamaCpp: { configured: true, running: true, endpoint: '' }, ollama: { installed: false, running: false, endpoint: '' } };`);
  ui.field(`bigBrother = { running: false, sessionOpen: false, healthy: false, phase: 'stopped' };`);
  ui.field(`availableModels = ${JSON.stringify([local9b, local08b, cpuEmbedder])}; modelCategories = { local: availableModels, remote: [], bigBrother: [] };`);
  await ui.context.applyModelPreset('local');
  assert.equal(ui.field('modelConfigurationError'), '');
  assert.match(ui.field('modelConfigurationNotice'), /Local preset applied/);
  assert.ok(requests.some(r => r.url === '/api/llm-backend/config' && r.method === 'PUT' && r.body?.activeBackend === 'llama-cpp'));
  assert.ok(requests.some(r => r.url === '/api/big-brother-config' && r.method === 'POST' && r.body?.enabled === false));
  assert.ok(requests.some(r => r.url === '/api/big-brother-status' && r.method === 'POST' && r.body?.action === 'stop'));
  assert.ok(requests.some(r => r.url === '/api/model-registry' && r.method === 'POST' && r.body?.role === 'embedder' && r.body?.modelId === cpuEmbedder.id && !r.body?.cognitiveMode));
  for (const mode of ['dual', 'agent', 'emulation', 'environment']) {
    assert.ok(requests.some(r => r.url === '/api/model-registry' && r.method === 'POST' && r.body?.role === 'embedder' && r.body?.modelId === cpuEmbedder.id && r.body?.cognitiveMode === mode));
  }

  // Local 35B preset routes all non-embedder roles to llama-cpp.qwen4-35b-a3b across all cognitive modes and defaults without ever assigning 0.8B
  const local35b = { id: 'llama-cpp.qwen4-35b-a3b', provider: 'llama-cpp', model: 'qwen4-35b-a3b', adapters: [], options: { lora: [] } };
  const triage08bLora = {
    id: 'llama-cpp-lora.triage-08b-fixture',
    provider: 'llama-cpp',
    model: 'environment-0.8b-base',
    roles: ['orchestrator'],
    adapters: ['triage.gguf'],
    options: { promptDistilled: true, lora: [{ path: 'triage.gguf', scale: 1 }] },
    metadata: { specialist: 'triage', promptDistilled: true },
  };
  const task08bLora = {
    id: 'llama-cpp-lora.task-08b-fixture',
    provider: 'llama-cpp',
    model: 'environment-0.8b-base',
    roles: ['environmentActionSelector'],
    adapters: ['task.gguf'],
    options: { promptDistilled: true, lora: [{ path: 'task.gguf', scale: 1 }] },
    metadata: { specialist: 'task', promptDistilled: true },
  };
  requests.length = 0;
  ui.field(`llmBackend = { activeBackend: 'llama-cpp', llamaCpp: { configured: true, running: true, model: 'qwen3.5:9b', endpoint: 'http://127.0.0.1:8080' }, ollama: { installed: false, running: false, endpoint: '' } };`);
  ui.field(`availableModels = ${JSON.stringify([local9b, local35b, local08b, triage08bLora, task08bLora, cpuEmbedder])}; modelCategories = { local: availableModels, remote: [], bigBrother: [] };`);
  await ui.context.applyModelPreset('local-35b');
  assert.equal(ui.field('modelConfigurationError'), '');
  assert.match(ui.field('modelConfigurationNotice'), /Local 35B/);
  assert.ok(requests.some(r => r.url === '/api/llm-backend/config' && r.method === 'PUT' && r.body?.llamaCpp?.model === 'qwen4-35b-a3b' && r.body?.llamaCpp?.contextWindow === 32768));
  assert.ok(requests.some(r => r.url === '/api/model-registry' && r.method === 'POST' && r.body?.role === 'persona' && r.body?.modelId === local35b.id && !r.body?.cognitiveMode));
  for (const mode of ['dual', 'agent', 'emulation', 'environment']) {
    assert.ok(requests.some(r => r.url === '/api/model-registry' && r.method === 'POST' && r.body?.role === 'persona' && r.body?.modelId === local35b.id && r.body?.cognitiveMode === mode));
    assert.ok(requests.some(r => r.url === '/api/model-registry' && r.method === 'POST' && r.body?.role === 'orchestrator' && r.body?.modelId === local35b.id && r.body?.cognitiveMode === mode));
    assert.ok(requests.some(r => r.url === '/api/model-registry' && r.method === 'POST' && r.body?.role === 'environmentActionSelector' && r.body?.modelId === local35b.id && r.body?.cognitiveMode === mode));
  }
  const retired08bIds = new Set([local08b.id, triage08bLora.id, task08bLora.id]);
  assert.equal(
    requests.some(r => r.url === '/api/model-registry' && r.method === 'POST' && retired08bIds.has(r.body?.modelId)),
    false,
    'Local 35B preset must never assign any environment-0.8b-base model or LoRA',
  );

  // When a graduated 35B Persona LoRA is registered, Local 35B activates it on persona across defaults + all 4 modes (including environment.persona & environment.autonomy)
  const persona35bLora = {
    id: 'llama-cpp-lora.35b-persona-fixture',
    provider: 'llama-cpp',
    model: 'qwen4-35b-a3b',
    roles: ['persona', 'autonomy'],
    adapters: ['adapter.gguf'],
    options: { lora: [{ path: 'adapter.gguf', scale: 1 }] },
    metadata: { trainingRunLabel: '2026-12-10T23-19-55-328Z', source: 'personalization-training' },
  };
  requests.length = 0;
  ui.field(`availableModels = ${JSON.stringify([local9b, local35b, persona35bLora, local08b, triage08bLora, task08bLora, cpuEmbedder])}; modelCategories = { local: availableModels, remote: [], bigBrother: [] };`);
  await ui.context.applyModelPreset('local-35b');
  assert.equal(ui.field('modelConfigurationError'), '');
  assert.ok(requests.some(r => r.url === '/api/model-registry' && r.method === 'POST' && r.body?.role === 'persona' && r.body?.modelId === persona35bLora.id && !r.body?.cognitiveMode));
  for (const mode of ['dual', 'agent', 'emulation', 'environment']) {
    assert.ok(requests.some(r => r.url === '/api/model-registry' && r.method === 'POST' && r.body?.role === 'persona' && r.body?.modelId === persona35bLora.id && r.body?.cognitiveMode === mode));
  }
  assert.ok(requests.some(r => r.url === '/api/model-registry' && r.method === 'POST' && r.body?.role === 'autonomy' && r.body?.modelId === persona35bLora.id && r.body?.cognitiveMode === 'environment'));
  assert.ok(requests.some(r => r.url === '/api/model-registry' && r.method === 'POST' && r.body?.role === 'psychotherapist' && r.body?.modelId === local35b.id && r.body?.cognitiveMode === 'environment'));
  assert.ok(requests.some(r => r.url === '/api/model-registry' && r.method === 'POST' && r.body?.role === 'curator' && r.body?.modelId === local35b.id && r.body?.cognitiveMode === 'environment'));

  // Primary Local preset unifies onto native Qwen4-35B-A3B + Stage-3 Persona LoRA (never overriding with retired 0.8B or synthetic promptDistilled tool-loop SFT adapters), coder LoRA when present, and base 35B everywhere else
  const toolLoop35bLora = {
    id: 'llama-cpp-lora.35b-tool-loop-fixture',
    provider: 'llama-cpp',
    model: 'qwen4-35b-a3b',
    roles: ['persona', 'planner', 'autonomy', 'environmentVision', 'environmentActionSelector'],
    adapters: ['adapter.gguf', 'tool-loop.gguf'],
    options: { promptDistilled: true, lora: [{ path: 'adapter.gguf', scale: 1 }, { path: 'tool-loop.gguf', scale: 1 }] },
    metadata: { specialist: 'tool-loop', promptDistilled: true, trainingRunLabel: '2026-12-10T23-19-55-328Z' },
  };
  const coder35bLora = {
    id: 'llama-cpp-lora.35b-coder-fixture',
    provider: 'llama-cpp',
    model: 'qwen4-35b-a3b',
    roles: ['coder'],
    adapters: ['coding-agent-35b.gguf'],
    options: { lora: [{ path: 'coding-agent-35b.gguf', scale: 1 }] },
    metadata: { specialist: 'coding-agent' },
  };
  requests.length = 0;
  ui.field(`llmBackend = { activeBackend: 'llama-cpp', llamaCpp: { configured: true, running: true, model: 'qwen3.5:9b', endpoint: 'http://127.0.0.1:8080' }, ollama: { installed: false, running: false, endpoint: '' } };`);
  ui.field(`availableModels = ${JSON.stringify([local9b, local35b, persona35bLora, toolLoop35bLora, coder35bLora, local08b, triage08bLora, task08bLora, cpuEmbedder])}; modelCategories = { local: availableModels, remote: [], bigBrother: [] };`);
  await ui.context.applyModelPreset('local');
  assert.equal(ui.field('modelConfigurationError'), '');
  assert.match(ui.field('modelConfigurationNotice'), /Local preset applied/);
  assert.ok(requests.some(r => r.url === '/api/llm-backend/config' && r.method === 'PUT' && r.body?.llamaCpp?.model === 'qwen4-35b-a3b' && r.body?.llamaCpp?.contextWindow === 32768));
  for (const envPersonaRole of ['persona', 'autonomy']) {
    assert.ok(
      requests.some(r => r.url === '/api/model-registry' && r.method === 'POST' && r.body?.role === envPersonaRole && r.body?.modelId === persona35bLora.id && r.body?.cognitiveMode === 'environment'),
      `expected environment.${envPersonaRole} to use standalone 35B Persona LoRA`,
    );
  }
  assert.ok(requests.some(r => r.url === '/api/model-registry' && r.method === 'POST' && r.body?.role === 'persona' && r.body?.modelId === persona35bLora.id && !r.body?.cognitiveMode));
  for (const mode of ['dual', 'emulation', 'agent']) {
    assert.ok(
      requests.some(r => r.url === '/api/model-registry' && r.method === 'POST' && r.body?.role === 'persona' && r.body?.modelId === persona35bLora.id && r.body?.cognitiveMode === mode),
      `expected ${mode}.persona to use standalone 35B Persona LoRA`,
    );
  }
  assert.ok(requests.some(r => r.url === '/api/model-registry' && r.method === 'POST' && r.body?.role === 'coder' && r.body?.modelId === coder35bLora.id && !r.body?.cognitiveMode));
  for (const baseRole of ['orchestrator', 'planner', 'environmentVision', 'environmentActionSelector', 'summarizer', 'curator', 'psychotherapist', 'fallback', 'lightweight']) {
    assert.ok(
      requests.some(r => r.url === '/api/model-registry' && r.method === 'POST' && r.body?.role === baseRole && r.body?.modelId === local35b.id && r.body?.cognitiveMode === 'environment'),
      `expected environment.${baseRole} to use base Qwen4-35B-A3B`,
    );
  }
  assert.equal(
    requests.some(r => r.url === '/api/model-registry' && r.method === 'POST' && (retired08bIds.has(r.body?.modelId) || r.body?.modelId === local9b.id || r.body?.modelId === toolLoop35bLora.id)),
    false,
    'Unified Local preset must assign zero 0.8B, 9B, or promptDistilled tool-loop SFT roles when Qwen4-35B-A3B + Persona LoRA are registered',
  );

  // Explicit Local 9B fallback preset works cleanly without ever assigning environment-0.8b-base
  requests.length = 0;
  await ui.context.applyModelPreset('local-9b');
  assert.equal(ui.field('modelConfigurationError'), '');
  assert.match(ui.field('modelConfigurationNotice'), /Local 9B/);
  assert.ok(requests.some(r => r.url === '/api/model-registry' && r.method === 'POST' && r.body?.role === 'orchestrator' && r.body?.modelId === local9b.id && r.body?.cognitiveMode === 'environment'));
  assert.equal(
    requests.some(r => r.url === '/api/model-registry' && r.method === 'POST' && retired08bIds.has(r.body?.modelId)),
    false,
    'Local 9B preset must never assign environment-0.8b-base',
  );

  // Hybrid preset routes non-embedder roles to hybridRemoteTarget (never forcing 0.8B on orchestrator/environmentActionSelector)
  requests.length = 0;
  ui.field(`modelConfigurationMode = 'environment'; roleAssignments = { orchestrator: '${local35b.id}', environmentActionSelector: '${local35b.id}', persona: '${local35b.id}' };`);
  await ui.context.applyModelPreset('hybrid');
  assert.equal(ui.field('modelConfigurationError'), '');
  assert.ok(requests.some(r => r.url === '/api/model-registry' && r.method === 'POST' && r.body?.role === 'orchestrator' && r.body?.modelId === 'big-brother.gemini' && r.body?.cognitiveMode === 'environment'));
  assert.ok(requests.some(r => r.url === '/api/model-registry' && r.method === 'POST' && r.body?.role === 'environmentActionSelector' && r.body?.modelId === 'big-brother.gemini' && r.body?.cognitiveMode === 'environment'));
  assert.equal(
    requests.some(r => r.url === '/api/model-registry' && r.method === 'POST' && retired08bIds.has(r.body?.modelId)),
    false,
    'Hybrid preset must never assign environment-0.8b-base',
  );

  // HTTP failure on /api/big-brother-status must NOT be swallowed and must refresh registry while retaining error
  let registryReloaded = 0;
  const failing = serverStatusScript(async (url, init) => {
    if (url.startsWith('/api/model-registry') && (init?.method || 'GET') === 'GET') {
      registryReloaded++;
      return Response.json({ success: true, availableModels: [local9b, cpuEmbedder], roleAssignments: { persona: local9b.id } });
    }
    if (url === '/api/big-brother-status' && init?.method === 'POST') {
      return Response.json({ error: 'Big Brother stop denied' }, { status: 500 });
    }
    return Response.json({ success: true });
  });
  failing.field(`availableModels = ${JSON.stringify([local9b, local08b, cpuEmbedder])}; modelCategories = { local: availableModels, remote: [], bigBrother: [] };`);
  await failing.context.applyModelPreset('local');
  assert.equal(registryReloaded, 1, 'catch must refresh registry from disk');
  assert.match(failing.field('modelConfigurationError'), /Big Brother stop denied/);
  assert.equal(failing.field('modelConfigurationNotice'), '');
});

test('ServerStatus activePreset checks all cognitive modes + defaults + embedder, fails closed on unknown IDs, renders Ollama pill and gates owner controls', async () => {
  const local9b = { id: 'llama-cpp.qwen3.5:9b', provider: 'llama-cpp', model: 'qwen3.5:9b', adapters: [], options: { lora: [] } };
  const cpuEmbedder = { id: 'default.embedder', provider: 'llama-cpp', model: 'qwen3-embedding-0.6b', roles: ['embedder'], adapters: [], options: {} };
  const cloudEmbedder = { id: 'openai.embedder', provider: 'openai', model: 'text-embedding-3-small', roles: ['embedder'], adapters: [], options: {} };
  const serverDeps = (owner: boolean) => ({
    '../stores/navigation': { statusStore: writable(null), activeView: writable('chat'), systemSection: writable('settings'), statusRefreshTrigger: writable(0), graphEditorHref: () => '?workspace=graph-editor' },
    '../stores/security-policy': { currentMode: writable('dual'), isOwner: writable(owner) },
    '../lib/client/api-config': { apiFetch() { throw new Error('SSR must not fetch'); }, readJsonSafe, getApiBaseUrl: () => '', isHostedUi: () => false, setBackendUrl() {} },
    '../lib/client/model-role-presentation': componentRequire('../lib/client/model-role-presentation.ts'),
    '../lib/client/profile-sync': { getRemoteSyncConfig() {}, runProfileSyncAgent() {} },
    '../lib/client/assistant-speech-preference': { applyAssistantSpeechPreference() {}, speechOutputState: () => 'browser', speechOutputSettings: () => ({}) },
    '../lib/client/composables/useTTS': { useTTS: () => null },
  });
  const baseState = {
    loading: false,
    hasModelRegistry: true,
    llmBackend: {
      activeBackend: 'ollama',
      llamaCpp: { configured: false, running: false, endpoint: 'http://127.0.0.1:8080' },
      ollama: { installed: true, running: true, model: 'qwen3.5:9b', endpoint: 'http://127.0.0.1:11434' },
    },
    bigBrother: { running: true, sessionOpen: true, healthy: true, provider: 'codex', phase: 'ready' },
    eventBus: { running: true, healthy: true, endpoint: 'http://127.0.0.1:7777', eventCount: 1, subscribers: 1 },
    backendAvailability: { llamaCpp: { available: true, running: true, active: false }, ollama: { available: true, running: true, active: true }, runpod: { available: false, configured: false, active: false }, bigBrother: { available: true, enabled: false }, remoteServer: { available: false, configured: false } },
    modelRoles: { persona: { modelId: local9b.id } },
    roleAssignments: { persona: local9b.id, embedder: cpuEmbedder.id },
    defaultRoleAssignments: { persona: local9b.id, embedder: cpuEmbedder.id },
    cognitiveModeMappings: { dual: { persona: local9b.id }, environment: { persona: local9b.id } },
    availableModels: [local9b, cpuEmbedder, cloudEmbedder],
    modelCategories: { local: [local9b, cpuEmbedder], remote: [cloudEmbedder], bigBrother: [] },
  };

  // Ollama active pill highlights + non-owner disables Stop Big Brother, preset buttons, and Event Bus controls
  const nonOwnerHtml = renderSvelte('./ServerStatus.svelte', baseState, serverDeps(false));
  assert.match(nonOwnerHtml, /bg-violet-600[^>]*>\s*Ollama\s*<\/button>/);
  assert.match(nonOwnerHtml, /bg-violet-600[^>]*>\s*Local\s*<\/button>/);
  assert.match(nonOwnerHtml, /<button[^>]*disabled[^>]*>\s*Local\s*<\/button>/);
  assert.match(nonOwnerHtml, /<button[^>]*disabled[^>]*>\s*Stop\s*<\/button>/);
  assert.match(nonOwnerHtml, /<button[^>]*disabled[^>]*>\s*Restart\s*<\/button>/);

  // Unknown openai.* model ID must fail closed (NOT highlight Local)
  const unknownIdHtml = renderSvelte('./ServerStatus.svelte', {
    ...baseState,
    roleAssignments: { persona: 'openai.gpt-4o' },
    defaultRoleAssignments: {},
    cognitiveModeMappings: {},
  }, serverDeps(true));
  assert.doesNotMatch(unknownIdHtml, /bg-violet-600[^>]*>\s*Local\s*<\/button>/);

  // Non-local embedder in defaults must NOT highlight Local
  const cloudEmbedderHtml = renderSvelte('./ServerStatus.svelte', {
    ...baseState,
    defaultRoleAssignments: { persona: local9b.id, embedder: cloudEmbedder.id },
  }, serverDeps(true));
  assert.doesNotMatch(cloudEmbedderHtml, /bg-violet-600[^>]*>\s*Local\s*<\/button>/);

  // Unified local Qwen4-35B-A3B + default.embedder with Big Brother disabled highlights the primary Local badge
  const local35b = { id: 'llama-cpp.qwen4-35b-a3b', provider: 'llama-cpp', model: 'qwen4-35b-a3b', adapters: [], options: { lora: [] } };
  const local35bHtml = renderSvelte('./ServerStatus.svelte', {
    ...baseState,
    llmBackend: {
      activeBackend: 'llama-cpp',
      llamaCpp: { configured: true, running: true, model: 'qwen4-35b-a3b', endpoint: 'http://127.0.0.1:8080' },
      ollama: { installed: false, running: false, endpoint: 'http://127.0.0.1:11434' },
    },
    modelRoles: { persona: { modelId: local35b.id } },
    roleAssignments: { persona: local35b.id, orchestrator: local35b.id, embedder: cpuEmbedder.id },
    defaultRoleAssignments: { persona: local35b.id, orchestrator: local35b.id, embedder: cpuEmbedder.id },
    cognitiveModeMappings: {
      dual: { persona: local35b.id, embedder: cpuEmbedder.id },
      environment: { persona: local35b.id, orchestrator: local35b.id, embedder: cpuEmbedder.id },
    },
    availableModels: [local9b, local35b, cpuEmbedder, cloudEmbedder],
    modelCategories: { local: [local9b, local35b, cpuEmbedder], remote: [cloudEmbedder], bigBrother: [] },
  }, serverDeps(true));
  assert.match(local35bHtml, /bg-violet-600[^>]*>\s*Local\s*<\/button>/);

  // Non-local role in another cognitive mode (agent) must NOT highlight Local
  const otherModeRemoteHtml = renderSvelte('./ServerStatus.svelte', {
    ...baseState,
    cognitiveModeMappings: { dual: { persona: local9b.id }, agent: { persona: 'openai.unknown' } },
  }, serverDeps(true));
  assert.doesNotMatch(otherModeRemoteHtml, /bg-violet-600[^>]*>\s*Local\s*<\/button>/);

  // Unmount aborts in-flight fetchServerStatus and blocks post-await state updates
  const signals: AbortSignal[] = [];
  const resolvers: Array<(res: Response) => void> = [];
  const abortUi = serverStatusScript(async (_url, init) => {
    if (init?.signal) signals.push(init.signal);
    return new Promise<Response>(resolve => { resolvers.push(resolve); });
  });
  abortUi.mount();
  const pendingStatus = abortUi.context.fetchServerStatus();
  abortUi.destroy();
  assert.ok(signals.length > 0 && signals.every(signal => signal.aborted), 'unmount must abort in-flight status requests');
  for (const resolve of resolvers) {
    resolve(Response.json({ running: true, sessionOpen: true, healthy: true, provider: 'codex', phase: 'ready' }));
  }
  await pendingStatus;
  assert.equal(abortUi.field('bigBrother'), null, 'closed component must not apply late status updates');
});
