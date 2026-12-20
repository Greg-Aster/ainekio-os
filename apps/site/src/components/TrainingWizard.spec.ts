import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { compile, parse } from 'svelte/compiler'
import { writable } from 'svelte/store'
import { parseTrainingDataSettings } from '@metahuman/core/training-schema'
import { DEFAULT_TRAINING_MODEL, DEFAULT_FULL_TRAINING_MODEL } from '@metahuman/core/model-defaults'
import { readJsonSafe } from '../lib/client/api-config.js'

const componentUrl = new URL('./TrainingWizard.svelte', import.meta.url)
const subDirUrl = new URL('./training-wizard/', import.meta.url)
const dataControlsUrl = new URL('./TrainingDataControls.svelte', import.meta.url)
const component = readFileSync(componentUrl, 'utf8')
const subFiles = readdirSync(subDirUrl).sort()
const svelteSources = [
  component,
  ...subFiles.filter(name => name.endsWith('.svelte')).map(name => readFileSync(new URL(name, subDirUrl), 'utf8')),
]
const allSources = [
  component,
  ...subFiles.map(name => readFileSync(new URL(name, subDirUrl), 'utf8')),
].join('\n')
const scriptText = component.match(/<script lang="ts">([\s\S]*?)<\/script>/)![1]
const script = ts.createSourceFile('TrainingWizard.ts', scriptText, ts.ScriptTarget.Latest, true)
const transpile = (code: string) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
const componentRequire = createRequire(import.meta.url)
const helperGlobals: Record<string, unknown> = {}
for (const node of script.statements) {
  if (!ts.isImportDeclaration(node) || node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword) continue
  const spec = (node.moduleSpecifier as ts.StringLiteral).text
  if (!spec.startsWith('./training-wizard/') || spec.endsWith('.svelte')) continue
  const mod = componentRequire(spec)
  const bindings = node.importClause?.namedBindings
  if (bindings && ts.isNamedImports(bindings)) {
    for (const el of bindings.elements) if (!el.isTypeOnly) helperGlobals[el.name.text] = mod[(el.propertyName ?? el.name).text]
  }
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const stats = { totalMemories: 10, selection: { trainingSamples: 4, evaluationSamples: 1 } }
type Call = { url: string; options?: RequestInit }

function makeStreamSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    type: 'snapshot',
    timestamp: '2026-12-02T12:00:00Z',
    running: { isRunning: false, running: [], unconfirmedCleanup: [] },
    operations: [],
    history: { runs: [], candidates: [] },
    consoleLogs: { available: false, file: null, lines: [] },
    logs: { logs: [] },
    ...overrides,
  }
}

function fixture(respond: (call: Call) => Response | Promise<Response> = call => {
  if (call.url.startsWith('/api/training/dataset-stats')) return json(stats)
  return json({ success: true, config: parseTrainingDataSettings() })
}) {
  const calls: Call[] = []
  const consoleErrors: unknown[][] = []
  const streamSnapshot = writable<any>(null)
  const streamConnection = writable<'idle' | 'loading' | 'ready' | 'reconnecting' | 'error'>('idle')
  const streamError = writable<string | null>(null)
  let streamUsers = 0
  let reconnectCalls = 0
  let mount!: () => () => void
  const forbidPolling = () => { throw new Error('TrainingWizard must not poll with setInterval') }
  const useTrainingStream = () => {
    streamUsers += 1
    let released = false
    return () => {
      if (released) return
      released = true
      streamUsers = Math.max(0, streamUsers - 1)
    }
  }
  const context = vm.createContext({ ...helperGlobals, parseTrainingDataSettings, DEFAULT_TRAINING_MODEL, DEFAULT_FULL_TRAINING_MODEL,
    AbortController, AbortSignal, URLSearchParams, readJsonSafe,
    currentUserStore: writable({ id: 'u1', username: 'fixture-user', role: 'owner' }),
    trainingStreamSnapshot: streamSnapshot,
    trainingStreamConnection: streamConnection,
    trainingStreamError: streamError,
    useTrainingStream,
    reconnectTrainingStream: () => { reconnectCalls += 1 },
    onMount: (callback: typeof mount) => { mount = callback },
    createEventDispatcher: () => () => {},
    console: { error: (...args: unknown[]) => consoleErrors.push(args), warn() {} },
    apiFetch: async (url: string, options?: RequestInit) => { const call = { url, options }; calls.push(call); return respond(call) },
    window: { setInterval: forbidPolling }, setInterval: forbidPolling, clearInterval: () => {},
    requestAnimationFrame: (callback: () => void) => callback(),
    confirm: () => false, alert() { throw new Error('TrainingWizard should not call blocking alert()') },
    navigator: undefined,
  })
  vm.runInContext(transpile(script.statements.filter(node => !ts.isImportDeclaration(node) && !ts.isLabeledStatement(node))
    .map(node => node.getText(script)).join('\n')), context)
  return { calls, context, consoleErrors, streamSnapshot, streamConnection, streamError,
    get streamUsers() { return streamUsers },
    get reconnectCalls() { return reconnectCalls },
    mount: () => mount(), run: (expression: string) => vm.runInContext(expression, context),
    snapshot: (expression: string) => JSON.parse(vm.runInContext(`JSON.stringify(${expression})`, context)) }
}

function compileSvelteServer(fileUrl: URL, deps: Record<string, unknown>, sourceOverride?: string): any {
  const compiled = compile(sourceOverride ?? readFileSync(fileUrl, 'utf8'), { filename: fileUrl.pathname, generate: 'server' }).js.code
  const code = ts.transpileModule(compiled, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
  const mod = { exports: {} as any }
  const localReq = createRequire(fileUrl)
  const ctx = vm.createContext({
    module: mod,
    exports: mod.exports,
    AbortController,
    AbortSignal,
    URLSearchParams,
    require: (id: string) => {
      if (Object.hasOwn(deps, id)) return deps[id]
      if (id.startsWith('.')) {
        const resolved = new URL(id, fileUrl)
        if (resolved.href === dataControlsUrl.href) {
          return { default() { assert.fail('the data-controls child is not mounted at the RunPod step') } }
        }
        if (Object.hasOwn(deps, resolved.href)) return deps[resolved.href]
        if (id.endsWith('.svelte')) return compileSvelteServer(resolved, deps)
      }
      return localReq(id)
    },
  })
  vm.runInContext(code, ctx)
  return mod.exports
}

function renderWizard(values: Record<string, unknown> = { currentStep: 2, selectedMethod: 'remote-lora' },
  respond: () => Response = () => { assert.fail('rendering must not request training services') },
  currentUser: { id: string; username: string; role: string } | null = { id: 'u1', username: 'fixture-user', role: 'owner' }): string {
  let source = component
  const offset = component.indexOf(scriptText)
  const declarations = script.statements.filter(ts.isVariableStatement).flatMap(node => [...node.declarationList.declarations])
  for (const node of declarations.reverse()) {
    if (node.initializer && Object.hasOwn(values, node.name.getText(script))) {
      source = source.slice(0, offset + node.initializer.getStart(script)) + JSON.stringify(values[node.name.getText(script)]) + source.slice(offset + node.initializer.end)
    }
  }
  const deps: Record<string, unknown> = {
    svelte: { onMount() {}, createEventDispatcher: () => () => {} },
    '@metahuman/core/training-schema': { parseTrainingDataSettings },
    '@metahuman/core/model-defaults': { DEFAULT_TRAINING_MODEL, DEFAULT_FULL_TRAINING_MODEL },
    [new URL('../lib/client/api-config', componentUrl).href]: { apiFetch: respond, readJsonSafe },
    [new URL('../stores/navigation', componentUrl).href]: { currentUserStore: writable(currentUser) },
    [new URL('../lib/stores/training-stream', componentUrl).href]: {
      trainingStreamSnapshot: writable(null),
      trainingStreamConnection: writable('idle'),
      trainingStreamError: writable(null),
      useTrainingStream: () => () => {},
      reconnectTrainingStream: () => {},
    },
  }
  return componentRequire('svelte/server').render(compileSvelteServer(componentUrl, deps, source).default).body
}

function inputHandler(id: string, event = 'input'): string {
  let handler = ''
  for (const src of svelteSources) {
    function visit(node: any) {
      if (!node || typeof node !== 'object') return
      if (node.attributes?.some((attribute: any) => attribute.name === 'id' && attribute.value?.[0]?.data === id)
        || (event === 'click' && node.name === 'button' && src.slice(node.start, node.end).includes(id))) {
        const directive = node.attributes.find((attribute: any) => attribute.type === 'OnDirective' && attribute.name === event)
        if (directive) handler = src.slice(directive.expression.start, directive.expression.end)
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach(visit)
        else if (value && typeof value === 'object') visit(value)
      }
    }
    visit(parse(src, { modern: true }))
    if (handler) break
  }
  assert.ok(handler, `${id} must attribute the actual ${event} event`)
  return transpile(`(${handler})();`)
}

test('a composition save keeps edits made after submission instead of restoring its older response', async () => {
  let finish!: (response: Response) => void
  const f = fixture(call => call.options?.method === 'POST' ? new Promise(resolve => { finish = resolve }) : json(stats))
  f.run("dataSettings = parseTrainingDataSettings({ seed: 'submitted' })")
  const saving = f.run('saveTrainingDataConfig()')
  f.run("dataSettings = { ...dataSettings, seed: 'newer-draft' }")
  finish(json({ success: true, config: parseTrainingDataSettings({ seed: 'submitted' }) }))
  await saving
  assert.equal(f.snapshot('dataSettings.seed'), 'newer-draft')
  assert.equal(JSON.parse(String(f.calls[0].options?.body)).seed, 'submitted')
  assert.equal(f.snapshot('Boolean(trainingDataSaving)'), false)
})

test('only the latest autosave owns readiness, errors and the busy state when replies arrive out of order', async () => {
  for (const olderFirst of [true, false]) {
    const replies: Array<(response: Response) => void> = []
    const f = fixture(call => call.options?.method === 'POST' ? new Promise(resolve => replies.push(resolve)) : json(stats))
    f.run("dataSettings = parseTrainingDataSettings({ seed: 'older' })")
    const first = f.run('saveTrainingDataConfig()')
    f.run("dataSettings = { ...dataSettings, seed: 'latest' }")
    const second = f.run('saveTrainingDataConfig()')
    const completeOlder = async () => { replies[0](json({ success: false, error: 'Old request failed' }, 500)); await first }
    if (olderFirst) {
      await completeOlder()
      assert.equal(f.snapshot('Boolean(trainingDataSaving)'), true)
      assert.equal(f.snapshot('trainingDataError'), '')
    }
    replies[1](json({ success: true, config: parseTrainingDataSettings({ seed: 'latest' }) }))
    await second
    if (!olderFirst) await completeOlder()
    assert.equal(f.snapshot('dataSettings.seed'), 'latest')
    assert.equal(f.snapshot('trainingDataConfigLoaded'), true)
    assert.equal(f.snapshot('trainingDataError'), '')
    assert.equal(f.snapshot('Boolean(trainingDataSaving)'), false)
    assert.equal(f.calls.filter(call => call.url.startsWith('/api/training/dataset-stats')).length, 1)
  }
})

test('a late initial composition read cannot overwrite an explicit settings-change event', async () => {
  let finishRead!: (response: Response) => void
  const f = fixture(call => call.options?.method === 'POST' ? json({ success: true, config: JSON.parse(String(call.options.body)) })
    : call.url === '/api/training-data' ? new Promise(resolve => { finishRead = resolve }) : json(stats))
  const read = f.run('loadTrainingDataConfig()')
  f.run("handleDataSettingsChange({ detail: parseTrainingDataSettings({ seed: 'user-choice' }) })")
  await new Promise(resolve => setImmediate(resolve))
  finishRead(json({ success: true, config: parseTrainingDataSettings({ seed: 'older-read' }) }))
  await read
  assert.equal(f.snapshot('dataSettings.seed'), 'user-choice')
  assert.equal(f.snapshot('trainingDataConfigLoaded'), true)
  assert.equal(f.calls[0].options?.signal?.aborted, true)
})

test('failed composition saves retain their draft and error; successful saves refresh the authoritative dataset preview', async () => {
  let fail = true
  const f = fixture(call => call.options?.method === 'POST' ? fail ? json({ error: 'Invalid composition' }, 400)
    : json({ success: true, config: JSON.parse(String(call.options.body)) }) : json(stats))
  f.run("dataSettings = parseTrainingDataSettings({ seed: 'retain-on-failure', includePersona: false })")
  await f.run('saveTrainingDataConfig()')
  assert.equal(f.snapshot('dataSettings.seed'), 'retain-on-failure')
  assert.equal(f.snapshot('trainingDataError'), 'Invalid composition')
  assert.equal(f.snapshot('trainingDataConfigLoaded'), false)
  assert.equal(f.snapshot('Boolean(trainingDataSaving)'), false)
  fail = false
  await f.run('saveTrainingDataConfig()')
  assert.equal(f.snapshot('trainingDataError'), '')
  assert.equal(f.snapshot('trainingDataConfigLoaded'), true)
  assert.deepEqual(f.snapshot('datasetStats'), stats)
  assert.match(f.calls.at(-1)!.url, /maxSamples=3000&recentDays=30&olderSamples=3000/)
})

test('all training methods retain their launch payloads and navigation semantics without starting a real job or polling', async () => {
  for (const method of ['local-lora', 'remote-lora', 'fine-tune']) {
    const f = fixture(() => json({ success: true, pid: 4321, runLabel: 'fixture-run' }))
    f.run(`selectedMethod = '${method}'; trainingDataConfigLoaded = true; trainingTarget = 'ollama'; hasS3Configured = true;
      trainingConfig.base_model = 'retained-custom-model'; trainingConfig.num_train_epochs = 4;
      useCustomGpu = true; customGpuType = 'fixture-gpu'`)
    await f.run('launchTraining()')
    assert.equal(f.calls.length, 1)
    assert.equal(f.calls[0].url, '/api/training/launch')
    const body = JSON.parse(String(f.calls[0].options?.body))
    assert.equal(body.method, method)
    assert.equal(body.trainingTarget, 'ollama')
    assert.equal(body.trainingConfig.base_model, 'retained-custom-model')
    assert.equal(body.trainingConfig.num_train_epochs, 4)
    assert.equal(body.trainingConfig.skipGguf, false)
    assert.deepEqual(body.advancedSettings, { enableS3Upload: true, enablePreprocessing: true })
    assert.equal(body.runpodConfig?.gpuType, method === 'local-lora' ? undefined : 'fixture-gpu')
    assert.equal(f.snapshot('trainingRunLabel'), 'fixture-run')
    f.run('canProceed = true; currentStep = 1; nextStep()')
    assert.equal(f.snapshot('currentStep'), method === 'local-lora' ? 3 : 2)
    f.run('currentStep = 3; prevStep()')
    assert.equal(f.snapshot('currentStep'), method === 'local-lora' ? 1 : 2)
  }
})

test('SSE monitoring and manual refreshMonitoring use matching terminal receipts; stopped PID alone is not successful training', async () => {
  for (const status of ['completed', 'failed', 'missing']) {
    // 1. Live SSE snapshot path
    const sse = fixture()
    const cleanup = sse.mount()
    sse.streamSnapshot.set(makeStreamSnapshot({
      running: { isRunning: true, running: [{ pid: 4321, name: 'full-cycle-local', runLabel: 'fixture-run' }], unconfirmedCleanup: [] },
      consoleLogs: { available: true, file: 'run.log', lines: ['[ProgressTracker] stage started'] },
      logs: { logs: [{ timestamp: '2026-12-02T12:00:00Z', event: 'training_started' }] },
    }))
    assert.equal(sse.snapshot('currentStep'), 5)
    assert.equal(sse.snapshot('trainingPid'), 4321)
    assert.equal(sse.snapshot('trainingRunLabel'), 'fixture-run')
    assert.deepEqual(sse.snapshot('consoleLogs'), ['[ProgressTracker] stage started'])

    sse.streamSnapshot.set(makeStreamSnapshot({
      running: { isRunning: false, running: [], unconfirmedCleanup: [] },
      history: { runs: status === 'missing' ? [] : [{ runLabel: 'fixture-run', status, error: 'Worker failed' }], candidates: [] },
    }))
    assert.equal(sse.snapshot('trainingComplete'), true)
    assert.equal(sse.snapshot('trainingFailed'), status !== 'completed')
    assert.equal(sse.snapshot('trainingPid'), null)
    if (status !== 'completed') assert.notEqual(sse.snapshot('failureReason'), '')
    cleanup()

    // 2. Manual refreshMonitoring path
    const f = fixture(call => json(call.url.includes('/console-logs') ? { success: true, logs: ['fixture output'] }
      : call.url.includes('/running') ? { success: true, running: false }
      : call.url.includes('/history') ? { success: true, runs: status === 'missing' ? [] : [{ runLabel: 'fixture-run', status, error: 'Worker failed' }] }
      : { success: true, logs: [] }))
    f.run("trainingRunLabel = 'fixture-run'; trainingPid = 4321")
    await f.run('refreshMonitoring()')
    assert.equal(f.snapshot('trainingComplete'), true)
    assert.equal(f.snapshot('trainingFailed'), status !== 'completed')
    assert.equal(f.snapshot('trainingPid'), null)
    if (status !== 'completed') assert.notEqual(f.snapshot('failureReason'), '')
  }
})

test('RunPod settings use hasApiKey/apiKeyPreview without plaintext apiKey and retain predefined/custom GPUs', async () => {
  for (const gpuType of ['NVIDIA H100 PCIe', 'fixture custom GPU']) {
    const f = fixture(() => json({ hasApiKey: true, apiKeyPreview: '••••9999', templateId: 'fixture-template', gpuType }))
    await f.run('loadRunpodConfig()')
    assert.equal(f.snapshot('runpodConfig.gpuType'), gpuType)
    assert.equal(f.snapshot('useCustomGpu'), gpuType === 'fixture custom GPU')
    assert.equal(f.snapshot('runpodConfigLoaded'), true)
    assert.equal(f.snapshot('savedRunpodKeyPreview'), '••••9999')
    assert.equal(f.snapshot('runpodConfig.apiKey'), '', 'saved key must stay masked and never populate plaintext apiKey')
  }
  // Dead plaintext data.apiKey branch is removed and ignored.
  const plaintext = fixture(() => json({ apiKey: 'should-be-ignored', hasApiKey: false, templateId: 't1', gpuType: 'NVIDIA H100 PCIe' }))
  await plaintext.run('loadRunpodConfig()')
  assert.equal(plaintext.snapshot('runpodConfig.apiKey'), '')
  assert.equal(plaintext.snapshot('runpodConfigLoaded'), false)

  const html = renderWizard()
  for (const gpu of ['NVIDIA GeForce RTX 5090', 'NVIDIA GeForce RTX 4090', 'NVIDIA A100-PCIE-40GB', 'NVIDIA A100 80GB PCIe', 'NVIDIA H100 PCIe', 'NVIDIA H100 80GB HBM3']) assert.match(html, new RegExp(`value="${gpu}"`))
  assert.doesNotMatch(html, /\$[\d.]+\/hr/)
  // All 3 external RunPod links carry rel="noopener noreferrer".
  const runpodLinks = html.match(/<a\b[^>]*href="https:\/\/(?:www\.|docs\.)?runpod\.io[^"]*"[^>]*>/g) ?? []
  assert.equal(runpodLinks.length, 3)
  for (const link of runpodLinks) {
    assert.match(link, /rel="noopener noreferrer"/)
  }
})

test('navigation releases initial observations and shared stream without /api/auth/me or expected abort error logs', async () => {
  const replies: Array<(response: Response) => void> = []
  const f = fixture(() => new Promise(resolve => replies.push(resolve)))
  const cleanup = f.mount()
  assert.equal(f.streamUsers, 1, 'mount subscribes to shared training-stream')
  assert.deepEqual(f.calls.map(call => call.url).sort(), [
    '/api/runpod/config',
    '/api/system/gpu-info',
    '/api/training-config',
    '/api/training-data',
  ], 'mount reads only wizard config/capabilities and omits redundant /api/auth/me and /api/training/running')
  cleanup()
  assert.equal(f.streamUsers, 0, 'unmount releases shared training-stream')
  assert.ok(f.calls.every(call => call.options?.signal?.aborted))
  for (let index = 0; index < replies.length; index++) {
    const url = f.calls[index].url
    replies[index](json(url.endsWith('/training-data') ? { success: true, config: parseTrainingDataSettings() }
      : url.endsWith('/training-config') ? f.snapshot('trainingConfig') : {}))
  }
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.calls.length, 4)
  assert.equal(f.consoleErrors.length, 0, 'expected aborts must not log console.error')
})

test('newer dataset previews supersede earlier reads without replacing their result or loading state', async () => {
  const replies: Array<(response: Response) => void> = []
  const f = fixture(() => new Promise(resolve => replies.push(resolve)))
  const first = f.run('loadDatasetStats()')
  const second = f.run('loadDatasetStats()')
  replies[0](json({ ...stats, totalMemories: 1 }))
  await first
  assert.equal(f.snapshot('loadingDataset'), true)
  assert.equal(f.snapshot('datasetStats'), null)
  replies[1](json({ ...stats, totalMemories: 20 }))
  await second
  assert.equal(f.snapshot('datasetStats.totalMemories'), 20)
  assert.equal(f.snapshot('loadingDataset'), false)
  assert.equal(f.calls[0].options?.signal?.aborted, true)
})

test('navigation does not cancel or repeat submitted writes or launches, or start their follow-up observations', async () => {
  for (const operation of ['saveTrainingDataConfig()', 'launchTraining()']) {
    let finish!: (response: Response) => void
    const f = fixture(call => call.options?.method === 'POST' ? new Promise(resolve => { finish = resolve })
      : json({ success: true, config: parseTrainingDataSettings() }))
    const cleanup = f.mount()
    f.run("trainingDataConfigLoaded = true; selectedMethod = 'local-lora'")
    const pending = f.run(operation)
    const submitted = f.calls.at(-1)!
    const count = f.calls.length
    cleanup()
    finish(json({ success: true, config: parseTrainingDataSettings(), pid: 4321, runLabel: 'fixture-run' }))
    await pending
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(submitted.options?.signal, undefined)
    assert.equal(f.calls.length, count)
    assert.equal(f.streamUsers, 0)
  }
})

test('dedicated busy flags isolate detectCapabilities from launchTraining and block re-entrant launch, save, validate, and cancel calls', async () => {
  let resolveLaunch!: (response: Response) => void
  let resolveCap!: (response: Response) => void
  let resolvePrefs!: (response: Response) => void
  let resolveCancel!: (response: Response) => void
  const f = fixture(call => {
    if (call.url === '/api/training/launch') return new Promise(resolve => { resolveLaunch = resolve })
    if (call.url === '/api/system/gpu-info') return new Promise(resolve => { resolveCap = resolve })
    if (call.url === '/api/training-config') return new Promise(resolve => { resolvePrefs = resolve })
    if (call.url === '/api/training/cancel') return new Promise(resolve => { resolveCancel = resolve })
    return json({ success: true })
  })
  f.run("trainingDataConfigLoaded = true; selectedMethod = 'local-lora'")

  // detectCapabilities completing while launchTraining is pending must NOT clear launching or unlock Start Training.
  const launch1 = f.run('launchTraining()')
  const launch2 = f.run('launchTraining()')
  assert.equal(f.calls.filter(c => c.url === '/api/training/launch').length, 1, 're-entrant launchTraining blocked')
  const cap = f.run('detectCapabilities()')
  resolveCap(json({ hasLocalGPU: true, gpuModel: 'Fixture GPU', vramGB: 24, freeVramGB: 20, hasUnsloth: true, hasRunpodKey: false }))
  await cap
  assert.equal(f.snapshot('detectingCapabilities'), false)
  assert.equal(f.snapshot('launching'), true, 'detectCapabilities must never clear launching')
  const launch3 = f.run('launchTraining()')
  assert.equal(f.calls.filter(c => c.url === '/api/training/launch').length, 1)
  resolveLaunch(json({ success: true, pid: 4321, runLabel: 'run-1' }))
  await Promise.all([launch1, launch2, launch3])
  assert.equal(f.snapshot('launching'), false)
  assert.equal(f.snapshot('trainingPid'), 4321)

  // With active trainingPid, launchTraining stays blocked.
  await f.run('launchTraining()')
  assert.equal(f.calls.filter(c => c.url === '/api/training/launch').length, 1)

  // saveTrainingPreferences blocks re-entrancy via savingPrefs.
  const pref1 = f.run('saveTrainingPreferences()')
  const pref2 = f.run('saveTrainingPreferences()')
  assert.equal(f.calls.filter(c => c.url === '/api/training-config').length, 1)
  resolvePrefs(json({ success: true }))
  await Promise.all([pref1, pref2])
  assert.equal(f.snapshot('savingPrefs'), false)

  // cancelTraining blocks re-entrancy via cancelling.
  f.context.confirm = () => true
  const cancel1 = f.run('cancelTraining()')
  const cancel2 = f.run('cancelTraining()')
  assert.equal(f.calls.filter(c => c.url === '/api/training/cancel').length, 1)
  resolveCancel(json({ success: true }))
  await Promise.all([cancel1, cancel2])
  assert.equal(f.snapshot('cancelling'), false)
})

test('saved preferences and cancellation keep their existing request and confirmation contracts', async () => {
  const f = fixture(() => json({ success: true }))
  f.run("trainingTarget = 'llama-cpp'; trainingConfig.base_model = 'saved-custom-base'; trainingConfig.num_train_epochs = 3")
  await f.run('saveTrainingPreferences()')
  assert.equal(f.calls[0].url, '/api/training-config')
  assert.deepEqual(JSON.parse(String(f.calls[0].options?.body)), { ...f.snapshot('trainingConfig'), trainingTarget: 'llama-cpp' })
  assert.equal(f.snapshot('settingsMessage'), 'Training settings saved for the wizard and CLI.')
  await f.run('cancelTraining()')
  assert.equal(f.calls.length, 1, 'declining confirmation must not cancel training')
  f.context.confirm = () => true
  await f.run('cancelTraining()')
  assert.equal(f.calls[1].url, '/api/training/cancel')
  assert.equal(f.calls[1].options?.method, 'POST')
  assert.match(f.snapshot('settingsMessage'), /Cancellation requested/)
  assert.equal(f.snapshot('cancelling'), false)
})

test('loading and saving preferences retains the optional four-bit training choice', async () => {
  const f = fixture(call => call.url === '/api/training-models' ? json({ success: true, models: [] })
    : json({ base_model: 'retained-model', load_in_4bit: true, trainingTarget: 'llama-cpp' }))
  await f.run('loadTrainingPreferences()')
  assert.equal(f.snapshot('preferencesLoaded'), true)
  assert.equal(f.run('trainingConfig.load_in_4bit'), true)
  await f.run('saveTrainingPreferences()')
  assert.equal(JSON.parse(String(f.calls.at(-1)!.options?.body)).load_in_4bit, true)
})

test('failed capability discovery remains unknown, exposes the backend cause and can be retried', async () => {
  let fail = true
  const known = { hasLocalGPU: true, gpuModel: 'fixture-gpu', vramGB: 24, freeVramGB: 20,
    hasUnsloth: true, hasRunpodKey: false, hasS3Configured: true }
  const f = fixture(() => fail ? json({ error: 'GPU inspection unavailable' }, 503) : json(known))
  await f.run('detectCapabilities()')
  assert.equal(f.run('systemCapabilities'), null)
  assert.equal(f.run('capabilityError'), 'GPU inspection unavailable')
  assert.equal(f.run('detectingCapabilities'), false)
  const html = renderWizard({ currentStep: 1, systemCapabilities: null, capabilityError: 'GPU inspection unavailable' })
  assert.match(html, /GPU inspection unavailable/)
  assert.match(html, /Retry capability check/)
  assert.match(html, /Not checked/)
  assert.doesNotMatch(html, /No local GPU or RunPod key detected/)
  fail = false
  await f.run('detectCapabilities()')
  assert.equal(f.run('capabilityError'), '')
  assert.equal(f.run('systemCapabilities.gpuModel'), 'fixture-gpu')
  fail = true
  await f.run('detectCapabilities()')
  assert.equal(f.run('systemCapabilities.hasLocalGPU'), true, 'failed refresh must not invent missing hardware')
})

test('RunPod configuration read failures are visible, retain manual inputs and support retry with masked preview', async () => {
  let fail = true
  const f = fixture(() => fail ? json({ error: 'RunPod saved configuration unavailable' }, 503)
    : json({ hasApiKey: true, apiKeyPreview: '••••5678', templateId: 'saved-fixture-template', gpuType: 'NVIDIA H100 PCIe' }))
  f.run("runpodConfig.apiKey = 'manual-fixture-key'; runpodConfig.templateId = 'manual-fixture-template'")
  await f.run('loadRunpodConfig()')
  assert.equal(f.run('runpodConfig.apiKey'), 'manual-fixture-key')
  assert.equal(f.run('runpodConfigLoaded'), false)
  const html = renderWizard({ currentStep: 2, runpodConfigError: 'RunPod saved configuration unavailable' })
  assert.match(html, /RunPod saved configuration unavailable/)
  assert.match(html, /Retry saved RunPod configuration/)
  assert.equal(f.run('runpodConfigError'), 'RunPod saved configuration unavailable')
  fail = false
  await f.run('loadRunpodConfig()')
  assert.equal(f.run('runpodConfigError'), '')
  assert.equal(f.run('runpodConfigLoaded'), true)
  assert.equal(f.run('savedRunpodKeyPreview'), '••••5678')
  assert.equal(f.run('runpodConfig.apiKey'), 'manual-fixture-key', 'masked config never overwrites entered apiKey')
})

test('RunPod validation preserves rejection reason, blocks duplicates, and protects validatingRunpod against superseded finally clears', async () => {
  let valid = false
  const f = fixture(() => json(valid ? { valid: true } : { valid: false, error: 'Provider rejected this fixture key' }))
  f.run("runpodConfig.apiKey = 'fixture-key'")
  await f.run('validateRunpod()')
  assert.equal(f.run('runpodValid'), false)
  assert.equal(f.run('error'), 'Provider rejected this fixture key')
  assert.equal(f.run('validatingRunpod'), false)
  valid = true
  await f.run('validateRunpod()')
  assert.equal(f.run('runpodValid'), true)
  assert.equal(f.run('error'), '')

  // Superseded validation finally must NOT clear validatingRunpod for the newer validation.
  const replies: Array<(response: Response) => void> = []
  const racing = fixture(() => new Promise(resolve => replies.push(resolve)))
  racing.run("runpodConfig.apiKey = 'first-key'")
  const first = racing.run('validateRunpod()')
  const duplicate = racing.run('validateRunpod()')
  assert.equal(racing.calls.length, 1, 'duplicate validateRunpod while busy is blocked')
  racing.run("runpodConfig.apiKey = 'second-key'")
  racing.run(inputHandler('apiKey'))
  assert.equal(racing.calls[0].options?.signal?.aborted, true)
  const second = racing.run('validateRunpod()')
  assert.equal(racing.calls.length, 2)
  assert.equal(racing.snapshot('validatingRunpod'), true)
  replies[0](json({ valid: true }))
  await Promise.all([first, duplicate])
  assert.equal(racing.snapshot('validatingRunpod'), true, 'superseded validation finally must not clear newer validatingRunpod')
  assert.equal(racing.snapshot('runpodValid'), false)
  replies[1](json({ valid: true }))
  await second
  assert.equal(racing.snapshot('validatingRunpod'), false)
  assert.equal(racing.snapshot('runpodValid'), true)
})

test('a pending RunPod read preserves manual field edits while still loading untouched fields', async () => {
  for (const clearKey of [false, true]) {
    let finish!: (response: Response) => void
    const f = fixture(() => new Promise(resolve => { finish = resolve }))
    const read = f.run('loadRunpodConfig()')
    f.run("runpodConfig.apiKey = 'manual-key'")
    f.run(inputHandler('apiKey'))
    if (clearKey) {
      f.run("runpodConfig.apiKey = ''")
      f.run(inputHandler('apiKey'))
    }
    f.run("customGpuType = 'manual-gpu'; useCustomGpu = true")
    f.run(inputHandler('customGpuType'))
    finish(json({ hasApiKey: true, apiKeyPreview: '••••1234', templateId: 'saved-template', gpuType: 'NVIDIA H100 PCIe' }))
    await read
    assert.equal(f.run('runpodConfig.apiKey'), clearKey ? '' : 'manual-key')
    assert.equal(f.run('runpodConfig.templateId'), 'saved-template')
    assert.equal(f.run('runpodConfig.gpuType'), 'manual-gpu')
    assert.equal(f.run('useCustomGpu'), true)
  }
})

test('RunPod key edits invalidate earlier validation, including a late response for another key', async () => {
  let finish!: (response: Response) => void
  const f = fixture(() => new Promise(resolve => { finish = resolve }))
  f.run("runpodConfig.apiKey = 'old-key'; runpodValid = true")
  f.run("runpodConfig.apiKey = 'new-key'")
  f.run(inputHandler('apiKey'))
  assert.equal(f.run('runpodValid'), false)
  const validation = f.run('validateRunpod()')
  assert.equal(JSON.parse(String(f.calls[0].options?.body)).apiKey, 'new-key')
  f.run("runpodConfig.apiKey = 'latest-key'")
  f.run(inputHandler('apiKey'))
  finish(json({ valid: true }))
  await validation
  assert.equal(f.run('runpodValid'), false)
  assert.equal(f.run('error'), '')
})

test('retrying a saved predefined GPU clears the earlier custom-GPU selection', async () => {
  let gpuType = 'fixture custom GPU'
  const f = fixture(() => json({ hasApiKey: true, apiKeyPreview: '••••1234', gpuType }))
  await f.run('loadRunpodConfig()')
  assert.equal(f.run('useCustomGpu'), true)
  gpuType = 'NVIDIA H100 PCIe'
  await f.run('loadRunpodConfig()')
  assert.equal(f.run('runpodConfig.gpuType'), gpuType)
  assert.equal(f.run('useCustomGpu'), false)
})

test('an initial dataset failure exposes retry and composition recovery before any statistics exist', async () => {
  let fail = true
  const f = fixture(() => fail ? json({ error: 'Dataset preview unavailable' }, 503) : json(stats))
  await f.run('loadDatasetStats()')
  assert.equal(f.run('loadingDataset'), false)
  assert.equal(f.run('datasetStats'), null)
  const html = renderWizard({ currentStep: 3, datasetStats: null, trainingDataLoadAttempted: true,
    trainingDataConfigLoaded: false, trainingDataError: 'Composition unavailable' }, () => { throw new Error('Dataset preview unavailable') })
  assert.match(html, /Dataset preview unavailable/)
  assert.match(html, /Retry dataset preview/)
  assert.match(html, /Composition unavailable/)
  assert.match(html, /Reload data settings/)
  fail = false
  await f.run(inputHandler('Retry dataset preview', 'click'))
  assert.deepEqual(f.snapshot('datasetStats'), stats)
  assert.equal(f.run('error'), '')
})

test('Step 3 dataset window toggles refresh datasetStats and Step 5 renders customGpuType, store username, and safe clipboard copy', async () => {
  const f = fixture(() => json(stats))
  for (const id of ['monthlyTraining', 'daysRecent', 'oldSamples']) {
    const before = f.calls.length
    await f.run(inputHandler(id, 'change'))
    assert.equal(f.calls.length, before + 1, `${id} change must refresh datasetStats`)
    assert.ok(f.calls.at(-1)!.url.startsWith('/api/training/dataset-stats?'))
  }

  // Step 5 renders customGpuType when useCustomGpu is true, uses currentUserStore username, and omits dead unreachable UI.
  const html = renderWizard({
    currentStep: 5,
    selectedMethod: 'remote-lora',
    useCustomGpu: true,
    customGpuType: 'NVIDIA L40S Custom',
    runpodConfig: { apiKey: '', templateId: 'metahuman-runpod-trainer', gpuType: 'custom' },
  }, undefined, { id: 'u1', username: 'owner-from-store', role: 'owner' })
  assert.match(html, /NVIDIA L40S Custom/)
  assert.match(html, /--username owner-from-store/)
  assert.doesNotMatch(allSources, /filteredBaseModels|No active training/)

  // Safe clipboard helper: missing clipboard API reports fallback notice cleanly.
  await f.run("copyTerminalCommand('pnpm exec tsx fixture')")
  assert.match(f.snapshot('copyNotice'), /unavailable|manually/i)

  // Working clipboard API awaits writeText and reports success without alert().
  const copied: string[] = []
  f.context.navigator = { clipboard: { writeText: async (text: string) => { copied.push(text) } } }
  await f.run("copyTerminalCommand('pnpm exec tsx fixture')")
  assert.deepEqual(copied, ['pnpm exec tsx fixture'])
  assert.match(f.snapshot('copyNotice'), /copied/i)

  // Non-JSON 502 error surfaces cleanly via readJsonSafe.
  const htmlErr = fixture(() => new Response('<html>502 Bad Gateway</html>', { status: 502 }))
  await htmlErr.run('loadDatasetStats()')
  assert.match(htmlErr.snapshot('error'), /HTTP 502/)
})

test('failed initial settings and catalog reads expose recovery without replacing a selected target or newer settings', async () => {
  for (const failedPath of ['/api/training-config', '/api/training-models']) {
    let fail = true
    let finish!: (response: Response) => void
    const f = fixture(call => fail && call.url === failedPath ? json({ error: 'Saved settings unavailable' }, 503)
      : call.url === '/api/training-config' ? new Promise(resolve => { finish = resolve })
      : json({ success: true, models: [{ id: 'saved-base', name: 'Saved base', description: '' }] }))
    // The catalog failure follows a successful settings read.
    if (failedPath === '/api/training-models') {
      const reading = f.run('loadTrainingPreferences()')
      finish(json({ base_model: 'saved-base', trainingTarget: 'llama-cpp' }))
      await reading
    } else await f.run('loadTrainingPreferences()')
    assert.equal(f.run('preferencesLoaded'), false)
    const html = renderWizard({ currentStep: 1, selectedMethod: 'local-lora', preferencesError: f.run('preferencesError') })
    assert.match(html, /Saved settings unavailable/)
    assert.match(html, /Retry settings and model catalog/)
    const continueButton = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g)?.find(button => button.includes('Continue'))
    assert.ok(continueButton?.includes('disabled'), 'Continue remains disabled until initial preferences load')
    // Execute the target button's real handler before retrying.
    f.run(inputHandler('trainingTargetOllama', 'click'))
    fail = false
    const retry = f.run(inputHandler('Retry settings and model catalog', 'click'))
    f.run('trainingConfig.num_train_epochs = 7')
    finish(json({ base_model: 'saved-base', num_train_epochs: 2, trainingTarget: 'llama-cpp', load_in_4bit: false }))
    await retry
    assert.equal(f.run('preferencesLoaded'), true)
    assert.equal(f.run('preferencesError'), '')
    assert.equal(f.run('trainingTarget'), 'ollama')
    assert.equal(f.run('trainingConfig.num_train_epochs'), 7)
    assert.equal(f.run('trainingConfig.base_model'), 'saved-base')
    assert.equal(f.run('trainingConfig.load_in_4bit'), false)
    assert.equal(f.snapshot('baseModelOptions')[0].value, 'saved-base')
    const recovered = renderWizard({ currentStep: 1, selectedMethod: 'local-lora', preferencesLoaded: true })
    const recoveredButton = recovered.match(/<button\b[^>]*>[\s\S]*?<\/button>/g)?.find(button => button.includes('Continue'))
    assert.ok(recoveredButton && !recoveredButton.slice(0, recoveredButton.indexOf('>')).includes('disabled'))
  }
})

test('a terminal-history read failure remains an observation error until its saved result can be read', async () => {
  let fail = true
  const f = fixture(call => call.url.includes('/history') ? (fail ? json({ error: 'Terminal history unavailable' }, 503)
    : json({ success: true, runs: [{ runLabel: 'fixture-run', status: 'completed' }] }))
    : json(call.url.includes('/running') ? { success: true, running: false } : { success: true, logs: [] }))
  f.run("trainingRunLabel = 'fixture-run'; trainingPid = 4321")
  await f.run('refreshMonitoring()')
  assert.equal(f.run('monitoringErrors.history'), 'Terminal history unavailable')
  assert.equal(f.run('trainingComplete || trainingFailed'), false)
  const html = renderWizard({ currentStep: 5, trainingRunLabel: 'fixture-run', monitoringErrors: { history: 'Terminal history unavailable' } })
  assert.match(html, /Terminal result not yet verified/)
  assert.doesNotMatch(html, /Ready to Start Training\?/)
  fail = false
  await f.run('refreshMonitoring()')
  assert.equal(f.run('trainingComplete'), true)
  assert.equal(f.run('trainingFailed'), false)
  assert.deepEqual(f.snapshot('monitoringErrors'), {})
})

test('monitoring read failures stay scoped and do not prevent independent reads or claim worker failure', async () => {
  for (const [path, key] of [['/logs?', 'events'], ['/console-logs?', 'console'], ['/running', 'status']]) {
    for (const failure of ['http', 'network', 'application']) {
      let fail = true
      const f = fixture(call => {
        if (fail && call.url.includes(path)) {
          if (failure === 'network') throw new Error(`${key} read unavailable`)
          return json({ success: false, error: `${key} read unavailable` }, failure === 'http' ? 503 : 200)
        }
        return json(call.url.includes('/console-logs') ? { success: true, logs: ['Current console'] }
        : call.url.includes('/running') ? { success: true, running: true, pid: 4321 }
        : { success: true, logs: [{ event: 'training_started' }] })
      })
      f.run("trainingRunLabel = 'fixture-run'; trainingPid = 4321")
      await f.run('refreshMonitoring()')
      const html = renderWizard({ currentStep: 5, trainingPid: 4321, monitoringErrors: { [key]: `${key} read unavailable` } })
      assert.match(html, new RegExp(`${key} read unavailable`))
      assert.match(html, /Retry monitoring reads/)
      assert.equal(f.run(`monitoringErrors.${key}`), `${key} read unavailable`)
      assert.equal(f.run('trainingComplete'), false)
      assert.equal(f.run('trainingFailed'), false)
      assert.equal(f.calls.length, 3, 'one read failure must not suppress the other monitoring reads')
      fail = false
      await f.run(inputHandler('Retry monitoring reads', 'click'))
      assert.deepEqual(f.snapshot('monitoringErrors'), {})
    }
  }
})

test('an explicit running-status check failure is visible without fabricating a running or completed job', async () => {
  let fail = true
  const f = fixture(call => call.url === '/api/training/running' ? (fail ? json({ error: 'Running status unavailable' }, 503) : json({ success: true, running: false, pid: null }))
    : json({ success: true, config: parseTrainingDataSettings() }))
  await f.run('checkRunningTraining()')
  assert.equal(f.run('monitoringErrors.status'), 'Running status unavailable')
  assert.equal(f.run('trainingPid'), null)
  assert.equal(f.run('trainingComplete'), false)
  const html = renderWizard({ currentStep: 1, monitoringErrors: { status: 'Running status unavailable' } })
  assert.match(html, /Running status unavailable/)
  assert.match(html, /Retry monitoring reads/)
  fail = false
  await f.run(inputHandler('Retry monitoring reads', 'click'))
  assert.deepEqual(f.snapshot('monitoringErrors'), {})
  assert.equal(f.run('trainingComplete'), false)
})

test('current worker progress lines remain visible in the console without synthesizing attempt percentages', () => {
  const logs = ['[ProgressTracker] 🚀 Stage started: training - Training and evaluating the serialized candidate',
    '[ProgressTracker] ✅ Stage completed: training', '[full-cycle] Candidate saved for review: fixture-candidate']
  const html = renderWizard({ currentStep: 5, trainingPid: 4321, consoleLogs: logs })
  for (const line of logs) assert.ok(html.includes(line))
  assert.match(html, /Training in Progress/)
  const f = fixture()
  assert.equal(f.run(`isProgressLine(${JSON.stringify(logs[0])})`), true)
  assert.equal(f.run(`isProgressLine(${JSON.stringify(logs[1])})`), true)
})

test('old running-status and terminal-history replies cannot finish a newly launched run', async () => {
  for (const delayedPath of ['/running', '/history']) {
    let finish!: (response: Response) => void
    const f = fixture(call => call.url.endsWith(delayedPath) ? new Promise(resolve => { finish = resolve })
      : json(call.url.endsWith('/running') ? { success: true, running: false, pid: null } : { success: true, logs: [] }))
    f.run("trainingRunLabel = 'old-run'; trainingPid = 4321")
    const reading = f.run('refreshMonitoring()')
    await new Promise(resolve => setImmediate(resolve))
    f.run("trainingRunLabel = 'new-run'; trainingPid = 5678; trainingComplete = false; trainingFailed = false")
    finish(json(delayedPath === '/running' ? { success: true, running: false, pid: null }
      : { success: true, runs: [{ runLabel: 'old-run', status: 'completed' }] }))
    await reading
    assert.equal(f.run('trainingPid'), 5678)
    assert.equal(f.run('trainingComplete || trainingFailed'), false)
    assert.deepEqual(f.snapshot('monitoringErrors'), {})
  }
})

test('starting another setup after a terminal run clears its result while retaining training settings', () => {
  for (const [button, failed] of [['New Training', false], ['Change Settings', true]] as const) {
    const f = fixture()
    f.run(`currentStep = 5; trainingComplete = true; trainingFailed = ${failed}; trainingRunLabel = 'finished-run';
      trainingConfig.num_train_epochs = 7; consoleLogs = ['Old output']; trainingLogs = [{ event: 'old_result' }];
      monitoringErrors = { events: 'Old observation failure' }`)
    f.run(inputHandler(button, 'click'))
    assert.equal(f.run('currentStep'), 1)
    assert.equal(f.run('trainingComplete || trainingFailed'), false)
    assert.equal(f.run('trainingRunLabel'), '')
    assert.equal(f.run('trainingConfig.num_train_epochs'), 7)
    assert.deepEqual(f.snapshot('consoleLogs'), [])
    assert.deepEqual(f.snapshot('monitoringErrors'), {})
    const html = renderWizard({ currentStep: 5, trainingComplete: f.run('trainingComplete'), trainingFailed: f.run('trainingFailed') })
    assert.match(html, /Ready to Start Training\?/)
    assert.match(html, /Start Training/)
  }
})
