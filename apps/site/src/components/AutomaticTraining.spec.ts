import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { parseTrainingDataSettings } from '@metahuman/core/training-schema'
import { readJsonSafe } from '../lib/client/api-config.js'

const DEFAULT_AUTOMATIC_TRAINING_CONFIG = {
  enabled: false,
  minIntervalHours: 24,
  minNewSamples: 50,
  maxSamplesPerRun: 500,
  requireIdleSystem: true,
  autoActivate: false,
}

// Use the existing component-suite approach: execute its actual script, with
// HTTP and Svelte's mount boundary supplied by the fixture. Browser checks
// separately exercise compiled bindings and conditional rendering.
const component = fs.readFileSync(new URL('./AutomaticTraining.svelte', import.meta.url), 'utf8')
const source = ts.createSourceFile('AutomaticTraining.ts', component.match(/<script lang="ts">([\s\S]*?)<\/script>/)![1], ts.ScriptTarget.Latest, true)
const code = ts.transpileModule(source.statements.filter(node => !ts.isImportDeclaration(node) && !ts.isLabeledStatement(node))
  .map(node => node.getText(source)).join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
const status = () => ({ config: { ...DEFAULT_AUTOMATIC_TRAINING_CONFIG }, readiness: {}, dataset: {}, integration: { triggerInstalled: true, message: 'Sleep training stage is installed.' } })
const response = (body: unknown, code = 200) => new Response(JSON.stringify(body), { status: code })

function screen(fetch: (url: string, options?: RequestInit) => Promise<Response>) {
  let mount!: () => (() => void)
  const context = vm.createContext({ apiFetch: fetch, readJsonSafe, parseTrainingDataSettings, AbortController, AbortSignal,
    DEFAULT_TRAINING_MODEL: 'fixture-lora', DEFAULT_FULL_TRAINING_MODEL: 'fixture-full',
    onMount: (callback: typeof mount) => { mount = callback } })
  vm.runInContext(code, context)
  return { run: (expression: string) => vm.runInContext(expression, context), mount: () => mount() }
}

test('failed reads expose errors without offering fabricated settings for saving', async () => {
  const ui = screen(async () => response({ error: 'Configuration unavailable' }, 500))
  await ui.run('loadStatus()')
  await ui.run('loadTrainingDataConfig()')
  assert.equal(ui.run('config'), null)
  assert.equal(ui.run('dataSettings'), null)
  assert.equal(ui.run('error'), 'Configuration unavailable')
  assert.equal(ui.run('dataError'), 'Configuration unavailable')
})

test('readiness refresh and policy save preserve edits made while requests are pending', async () => {
  let reply!: (response: Response) => void
  const ui = screen(async () => new Promise(resolve => { reply = resolve }))
  const first = ui.run('loadStatus()'); reply(response(status())); await first
  ui.run('config.epochs = 7')
  const refresh = ui.run('loadStatus()'); reply(response(status())); await refresh
  assert.equal(ui.run('config.epochs'), 7)
  const saving = ui.run('saveSettings()')
  ui.run('config.epochs = 8')
  reply(response({ ...status(), config: { ...status().config, epochs: 7 } })); await saving
  assert.equal(ui.run('config.epochs'), 8)
})

test('composition save preserves a newer draft and keeps failed saves visible', async () => {
  let reply!: (response: Response) => void
  const ui = screen(async () => new Promise(resolve => { reply = resolve }))
  const first = ui.run('loadTrainingDataConfig()'); reply(response({ config: parseTrainingDataSettings() })); await first
  const saving = ui.run('saveTrainingDataConfig()')
  ui.run("dataSettings = { ...dataSettings, seed: 'new-draft' }")
  reply(response({ config: parseTrainingDataSettings() })); await saving
  assert.equal(ui.run('dataSettings.seed'), 'new-draft')
  const failed = ui.run('saveTrainingDataConfig()'); reply(response({ error: 'Write failed' }, 500)); await failed
  assert.equal(ui.run('dataSettings.seed'), 'new-draft')
  assert.equal(ui.run('dataError'), 'Write failed')
  assert.equal(ui.run('dataSaving'), false)
})

test('navigation cancels observation and prevents late replies from changing the discarded screen', async () => {
  for (let cycle = 0; cycle < 2; cycle++) {
    const requests: { options?: RequestInit; resolve: (value: Response) => void; url: string }[] = []
    const ui = screen((url, options) => new Promise(resolve => requests.push({ url, options, resolve })))
    const unmount = ui.mount()
    assert.equal(requests.length, 3)
    assert.equal(typeof unmount, 'function')
    unmount()
    assert.ok(requests.every(read => read.options?.signal?.aborted))
    for (const read of requests) read.resolve(response(read.url.endsWith('/automatic') ? status() : { config: parseTrainingDataSettings() }))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(ui.run('config'), null)
    assert.equal(ui.run('dataSettings'), null)
  }
})

test('saveSettings and saveTrainingDataConfig block re-entrant submissions and handle non-JSON proxy errors cleanly', async () => {
  const posts: string[] = []
  let resolvePost!: (value: Response) => void
  const ui = screen((url, options) => {
    if (options?.method === 'POST') {
      posts.push(url)
      return new Promise(resolve => { resolvePost = resolve })
    }
    return Promise.resolve(response(url.endsWith('/automatic') ? status() : { config: parseTrainingDataSettings() }))
  })
  await ui.run('loadStatus()')
  await ui.run('loadTrainingDataConfig()')

  const save1 = ui.run('saveSettings()')
  const save2 = ui.run('saveSettings()')
  assert.equal(posts.length, 1, 're-entrant saveSettings must be ignored while saving')
  resolvePost(new Response('<html>502 Bad Gateway</html>', { status: 502, headers: { 'Content-Type': 'text/html' } }))
  await Promise.all([save1, save2])
  assert.match(ui.run('error'), /HTTP 502/)
  assert.equal(ui.run('saving'), false)

  const dataSave1 = ui.run('saveTrainingDataConfig()')
  const dataSave2 = ui.run('saveTrainingDataConfig()')
  assert.equal(posts.length, 2, 're-entrant saveTrainingDataConfig must be ignored while dataSaving')
  resolvePost(new Response('<html>503 Service Unavailable</html>', { status: 503, headers: { 'Content-Type': 'text/html' } }))
  await Promise.all([dataSave1, dataSave2])
  assert.match(ui.run('dataError'), /HTTP 503/)
  assert.equal(ui.run('dataSaving'), false)
})

test('refreshable reads abort superseded requests so stale replies never overwrite newer state or clear loading early', async () => {
  const pending: Array<{ url: string; signal?: AbortSignal | null; resolve: (value: Response) => void }> = []
  const ui = screen((url, options) => new Promise(resolve => {
    pending.push({ url, signal: options?.signal, resolve })
  }))

  const firstStatus = ui.run('loadStatus()')
  const secondStatus = ui.run('loadStatus()')
  assert.equal(pending[0].signal?.aborted, true, 'newer loadStatus aborts prior request')
  pending[0].resolve(response({ ...status(), readiness: { trainableSamples: 1 } }))
  await firstStatus
  assert.equal(ui.run('loading'), true, 'aborted loadStatus must not clear active loading flag')
  pending[1].resolve(response({ ...status(), readiness: { trainableSamples: 99 } }))
  await secondStatus
  assert.equal(ui.run('status.readiness.trainableSamples'), 99)
  assert.equal(ui.run('loading'), false)

  const firstCap = ui.run('loadCapabilities()')
  const secondCap = ui.run('loadCapabilities()')
  assert.equal(pending[2].signal?.aborted, true)
  pending[3].resolve(response({ hasLocalGPU: true, gpuModel: 'Fixture GPU', vramGB: 24, hasUnsloth: true, hasS3Configured: false }))
  await secondCap
  pending[2].resolve(new Response('<html>502</html>', { status: 502 }))
  await firstCap
  assert.equal(ui.run('capabilities.gpuModel'), 'Fixture GPU')
  assert.equal(ui.run('capabilityError'), '')

  const firstData = ui.run('loadTrainingDataConfig()')
  const secondData = ui.run('loadTrainingDataConfig()')
  assert.equal(pending[4].signal?.aborted, true)
  pending[4].resolve(response({ config: parseTrainingDataSettings({ seed: 'stale-seed' }) }))
  await firstData
  assert.equal(ui.run('dataLoading'), true)
  pending[5].resolve(response({ config: parseTrainingDataSettings({ seed: 'fresh-seed' }) }))
  await secondData
  assert.equal(ui.run('dataSettings.seed'), 'fresh-seed')
  assert.equal(ui.run('dataLoading'), false)
})
