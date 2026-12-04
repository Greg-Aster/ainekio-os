import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { compile, parse } from 'svelte/compiler'
import { get, writable } from 'svelte/store'
import { readJsonSafe } from '../lib/client/api-config.js'

const componentRequire = createRequire(import.meta.url)
const transpile = (code: string) => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })
const settled = () => new Promise(resolve => setImmediate(resolve))
type Call = { url: string; options?: RequestInit }
const runLabel = '2026-11-05T10-20-30-000Z'
const current = { success: true, running: true, pid: 4321, method: 'full-cycle-local', runLabel, logFile: `full-cycle-local-${runLabel}.log`, cancelling: false }
const operation = (id: string, progress = 25) => ({ operation: id, overallStatus: 'running', overallProgress: progress,
  currentStage: 'training', stages: [{ name: 'training', status: 'in_progress', progress, message: `Progress ${progress}` }],
  startTime: '2026-11-05T10:20:30Z', lastHeartbeat: '2026-11-05T10:21:30Z', metadata: { model: 'fixture-base', samples: 4 }, elapsedSeconds: 60 })
const savedRun = (id: string) => ({ id, startTime: '2026-11-05T10:20:30Z', status: 'completed', method: 'local-lora', logFile: `${id}.log` })
const candidate = (reviewId: string) => ({ runLabel, status: 'candidate', method: 'local-lora', target: 'llama-cpp', baseModel: 'fixture-base', candidateDirectory: '/fixture/adapter',
  review: { id: reviewId, createdAt: '2026-11-05T11:00:00Z', model: 'fixture-candidate', baselineProvider: 'llama-cpp', baselineModel: 'fixture-base',
    cases: [{ prompt: 'Fixture prompt', baseline: 'Baseline answer', candidate: 'Candidate answer' }] } })

function makeStreamSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    type: 'snapshot',
    timestamp: '2026-11-05T10:21:30Z',
    running: { isRunning: false, running: [], unconfirmedCleanup: [] },
    operations: [],
    history: { runs: [], candidates: [] },
    consoleLogs: { available: false, file: null, lines: [] },
    logs: { logs: [] },
    ...overrides,
  }
}

function fixture(name: 'TrainingHistory' | 'TrainingMonitor', respond: (call: Call) => Response | Promise<Response>) {
  const source = readFileSync(new URL(`./${name}.svelte`, import.meta.url), 'utf8')
  const scriptText = source.match(/<script lang="ts">([\s\S]*?)<\/script>/)![1]
  const script = ts.createSourceFile(`${name}.ts`, scriptText, ts.ScriptTarget.Latest, true)
  const calls: Call[] = []
  const listeners = new Map<string, () => void>()
  const destroy: Array<() => void> = []
  const navigation: string[] = []
  const streamSnapshot = writable<any>(null)
  const streamConnection = writable<'idle' | 'loading' | 'ready' | 'reconnecting' | 'error'>('idle')
  const streamError = writable<string | null>(null)
  let streamUsers = 0
  let reconnectCalls = 0
  const useTrainingStream = () => {
    streamUsers += 1
    let released = false
    return () => {
      if (released) return
      released = true
      streamUsers = Math.max(0, streamUsers - 1)
    }
  }
  const reconnectTrainingStream = () => { reconnectCalls += 1 }
  const document = { hidden: false, addEventListener: (type: string, callback: () => void) => listeners.set(type, callback),
    removeEventListener: (type: string) => listeners.delete(type) }
  let mounted!: () => void | (() => void)
  const forbidPolling = () => { throw new Error(`${name} must not poll with setInterval`) }
  const context = vm.createContext({ AbortController, AbortSignal, URLSearchParams, document, Number, Math, Array, Object, JSON,
    readJsonSafe,
    trainingStreamSnapshot: streamSnapshot,
    trainingStreamConnection: streamConnection,
    trainingStreamError: streamError,
    useTrainingStream,
    reconnectTrainingStream,
    onMount: (callback: typeof mounted) => { mounted = callback }, onDestroy: (callback: () => void) => destroy.push(callback),
    apiFetch: async (url: string, options?: RequestInit) => { const call = { url, options }; calls.push(call); return respond(call) },
    activeView: { set: (value: string) => navigation.push(value) }, systemSection: { set: (value: string) => navigation.push(value) },
    window: { setInterval: forbidPolling }, setInterval: forbidPolling, clearInterval: () => {},
    tick: async () => {}, setTimeout: (callback: () => void) => { callback(); return 0 }, requestAnimationFrame: (callback: () => void) => callback(),
    console: { error() {}, warn() {} }, alert() {}, confirm: () => false,
  })
  const reactivity = () => script.statements.filter(ts.isLabeledStatement).forEach(node => vm.runInContext(transpile(node.getText(script)), context))
  vm.runInContext(transpile(script.statements.filter(node => !ts.isImportDeclaration(node) && !ts.isLabeledStatement(node)).map(node => node.getText(script)).join('\n')), context)
  reactivity()
  return { calls, listeners, navigation, context, streamSnapshot, streamConnection, streamError,
    get streamUsers() { return streamUsers },
    get reconnectCalls() { return reconnectCalls },
    mount() { const cleanup = mounted(); return () => { cleanup?.(); destroy.forEach(callback => callback()) } },
    run(expression: string): any {
      const result = vm.runInContext(expression, context)
      if (result?.then) return result.finally(reactivity)
      reactivity()
      return result
    },
    snapshot(expression: string) { reactivity(); return JSON.parse(vm.runInContext(`JSON.stringify(${expression})`, context)) },
    click(text: string) {
      let expression = ''
      function visit(node: any) {
        if (!node || typeof node !== 'object') return
        if (node.name === 'button' && source.slice(node.start, node.end).includes(text)) {
          const event = node.attributes.find((attribute: any) => attribute.type === 'OnDirective' && attribute.name === 'click')
          if (event) expression = source.slice(event.expression.start, event.expression.end)
        }
        for (const value of Object.values(node)) {
          if (Array.isArray(value)) value.forEach(visit)
          else if (value && typeof value === 'object') visit(value)
        }
      }
      visit(parse(source, { modern: true }))
      assert.ok(expression, `actual ${text} button has a click handler`)
      return this.run(transpile(`(${expression})();`))
    },
    render(values: Record<string, unknown>) {
      let component = source
      const offset = source.indexOf(scriptText)
      const declarations = script.statements.filter(ts.isVariableStatement).flatMap(node => [...node.declarationList.declarations])
      for (const node of declarations.reverse()) {
        if (node.initializer && Object.hasOwn(values, node.name.getText(script))) {
          component = component.slice(0, offset + node.initializer.getStart(script)) + JSON.stringify(values[node.name.getText(script)]) + component.slice(offset + node.initializer.end)
        }
      }
      const code = ts.transpileModule(compile(component, { filename: `${name}.svelte`, generate: 'server' }).js.code,
        { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText
      const rendering = vm.createContext({ exports: {}, AbortController, AbortSignal, require: (id: string) => id === 'svelte' ? { onMount() {}, onDestroy() {}, tick: async () => {} }
        : id === '../lib/client/api-config' ? { apiFetch() { assert.fail('template rendering must not call services') }, readJsonSafe }
        : id === '../lib/stores/training-stream' ? {
          trainingStreamSnapshot: writable(null),
          trainingStreamConnection: writable('idle'),
          trainingStreamError: writable(null),
          useTrainingStream: () => () => {},
          reconnectTrainingStream: () => {},
        }
        : id === '../stores/navigation' ? {} : componentRequire(id) })
      vm.runInContext(code, rendering)
      return componentRequire('svelte/server').render(rendering.exports.default).body
    },
  }
}

test('Monitor subscribes to shared training-stream with zero polling, keeps selection synchronized, and supports manual refresh', async () => {
  let operations = [operation('run-a'), operation('run-b', 40)]
  const f = fixture('TrainingMonitor', () => json({ operations }))
  const cleanup = f.mount()
  assert.equal(f.streamUsers, 1, 'Monitor acquires shared training-stream subscription')
  assert.equal(f.calls.length, 0, 'Monitor must not poll or perform duplicate initial HTTP read')

  f.streamSnapshot.set(makeStreamSnapshot({ operations }))
  assert.equal(f.snapshot('selectedOperationId'), 'run-a')
  f.run('op = operations[1]')
  await f.click('selectedOperation?.operation === op.operation')
  assert.equal(f.snapshot('selectedOperationId'), 'run-b')
  assert.equal(f.calls.length, 0, 'selecting an existing snapshot must not fetch its duplicate')

  // Live SSE update refreshes selected operation progress in place.
  operations = [operation('run-a', 50), operation('run-b', 80)]
  f.streamSnapshot.set(makeStreamSnapshot({ operations }))
  const html = f.render({ loading: false, operations: f.snapshot('operations'), selectedOperationId: f.snapshot('selectedOperationId') })
  assert.match(html, /Progress 80/)
  assert.doesNotMatch(html, /Progress 40/)

  // Manual refresh uses /api/training/status and reconciles removed operations.
  operations = [operation('run-a', 60)]
  await f.run('loadOperations()')
  assert.deepEqual(f.calls.map(call => call.url), ['/api/training/status'])
  assert.equal(f.snapshot('selectedOperationId'), 'run-a')

  cleanup()
  assert.equal(f.streamUsers, 0, 'unmount releases shared training-stream subscription')
})

test('Monitor manual refresh aborts superseded reads, cannot overwrite newer SSE snapshots, and handles non-JSON errors & stream disconnect', async () => {
  const pending: Array<{ signal?: AbortSignal | null; resolve: (res: Response) => void }> = []
  const f = fixture('TrainingMonitor', (_call) => new Promise(resolve => pending.push({ signal: _call.options?.signal, resolve })))
  const cleanup = f.mount()

  const first = f.run('loadOperations()')
  const second = f.run('loadOperations()')
  assert.equal(pending[0].signal?.aborted, true, 'newer manual refresh aborts prior refresh')
  // A live SSE snapshot supersedes the in-flight manual refresh.
  f.streamSnapshot.set(makeStreamSnapshot({ operations: [operation('live-run', 75)] }))
  assert.equal(pending[1].signal?.aborted, true, 'SSE snapshot aborts superseded manual refresh')
  pending[0].resolve(json({ operations: [operation('stale-1', 10)] }))
  pending[1].resolve(json({ operations: [operation('stale-2', 20)] }))
  await Promise.all([first, second])
  assert.equal(f.snapshot('operations[0].operation'), 'live-run')

  // Stream disconnect surfaces explicit error and Reconnect stream button.
  f.streamConnection.set('error')
  f.streamError.set('Training stream disconnected. Reconnect or refresh to retry.')
  const disconnectedHtml = f.render({
    loading: false,
    streamConnection: 'error',
    streamError: f.snapshot('streamError'),
    operations: f.snapshot('operations'),
    selectedOperationId: f.snapshot('selectedOperationId'),
  })
  assert.match(disconnectedHtml, /Training stream disconnected/)
  assert.match(disconnectedHtml, /Reconnect stream/)
  await f.click('Reconnect stream')
  assert.equal(f.reconnectCalls, 1)

  cleanup()

  // Failed manual reads (including non-JSON 502) expose errors; retry clears error; later failure retains snapshot.
  let mode: 'json503' | 'html502' | 'ok' = 'html502'
  const errFixture = fixture('TrainingMonitor', () => mode === 'html502'
    ? new Response('<html>502 Bad Gateway</html>', { status: 502 })
    : mode === 'json503' ? json({ error: 'Operations unavailable' }, 503)
    : json({ operations: [operation('run-a')] }))
  await errFixture.run('loadOperations()')
  assert.match(errFixture.snapshot('error'), /HTTP 502/)
  mode = 'json503'
  await errFixture.run('loadOperations()')
  let html = errFixture.render({ loading: false, error: errFixture.snapshot('error') })
  assert.match(html, /Operations unavailable/)
  assert.match(html, /Retry training operations/)
  assert.doesNotMatch(html, /No training operations found/)
  mode = 'ok'
  await errFixture.click('Retry training operations')
  assert.equal(errFixture.snapshot('error'), '')
  mode = 'json503'
  await errFixture.run('loadOperations()')
  html = errFixture.render({ loading: false, error: errFixture.snapshot('error'), operations: errFixture.snapshot('operations'), selectedOperationId: errFixture.snapshot('selectedOperationId') })
  assert.match(html, /Operations unavailable/)
  assert.match(html, /Progress 25/)
})

test('Monitor clamps out-of-range/non-finite progress values to 0..100 and leaves absent stage percentages unreported', () => {
  const f = fixture('TrainingMonitor', () => json({ operations: [] }))
  const fallback = { ...operation('local-run'), stages: [{ name: 'preparing', status: 'in_progress' }] }
  let html = f.render({ loading: false, operations: [fallback], selectedOperationId: 'local-run' })
  assert.doesNotMatch(html, /width: undefined%|>undefined%|>%<\/span>/)

  const outOfRange = {
    ...operation('clamped-run', 145),
    stages: [
      { name: 'overflow', status: 'in_progress', progress: 180 },
      { name: 'underflow', status: 'in_progress', progress: -25 },
      { name: 'invalid', status: 'in_progress', progress: 'NaN' },
    ],
  }
  html = f.render({ loading: false, operations: [outOfRange], selectedOperationId: 'clamped-run' })
  assert.match(html, /width: 100%/)
  assert.match(html, /width: 0%/)
  assert.doesNotMatch(html, /width: 145%|width: 180%|width: -25%|width: NaN%/)

  const failed = { ...operation('failed-run', -10), overallStatus: 'failed', error: 'Worker result verification failed',
    stages: [{ name: 'upload', status: 'skipped' }, { name: 'training', status: 'failed', error: 'Trainer exited unsuccessfully' }] }
  html = f.render({ loading: false, operations: [failed], selectedOperationId: 'failed-run' })
  assert.match(html, /Worker result verification failed/)
  assert.match(html, /Trainer exited unsuccessfully/)
  assert.match(html, /width: 0%/)
  assert.doesNotMatch(html, /width: -10%/)
})

test('History subscribes to shared training-stream with zero polling or visibility listeners and applies live snapshots', async () => {
  const f = fixture('TrainingHistory', () => json({ success: true }))
  const cleanup = f.mount()
  assert.equal(f.streamUsers, 1)
  assert.equal(f.listeners.size, 0, 'SSE-driven History must not register visibilitychange polling listeners')
  assert.equal(f.calls.length, 0, 'History relies on shared training-stream instead of eager polling')

  f.streamSnapshot.set(makeStreamSnapshot({
    running: {
      isRunning: true,
      running: [{ pid: 4321, name: 'full-cycle-local', runLabel, logFile: `full-cycle-local-${runLabel}.log`, cancelRequestedAt: undefined }],
      unconfirmedCleanup: [{ runLabel, podName: 'metahuman-training-fixture', podId: 'pod-1', error: 'Unconfirmed' }],
    },
    history: { runs: [savedRun('saved-a')], candidates: [candidate('review-a')] },
    consoleLogs: { available: true, file: `full-cycle-local-${runLabel}.log`, lines: ['epoch 1'] },
    logs: { logs: [{ timestamp: '2026-11-05T10:21:00Z', event: 'training_started' }] },
  }))
  await settled()
  assert.equal(f.snapshot('currentRun.method'), 'full-cycle-local')
  assert.equal(f.snapshot('currentRun.runLabel'), runLabel)
  assert.equal(f.snapshot('currentRun.cancelling'), false)
  assert.deepEqual(f.snapshot('consoleLogs'), ['epoch 1'])
  assert.equal(f.snapshot('trainingLogs.length'), 1)
  assert.equal(f.snapshot('pastRuns.length'), 1)
  assert.equal(f.snapshot('cleanup.length'), 1)

  const html = f.render({ loading: false, currentRun: f.snapshot('currentRun') })
  assert.match(html, /full-cycle-local/)
  assert.ok(html.includes(new Date('2026-11-05T10:20:30.000Z').toLocaleString()))
  assert.doesNotMatch(html, /Invalid Date/)
  cleanup()
  assert.equal(f.streamUsers, 0)
  assert.equal(f.listeners.size, 0)
})

test('History retains successful independent reads and exposes each failed read (including non-JSON 502) instead of reporting empty history', async () => {
  let fail: 'none' | 'json503' | 'html502' = 'json503'
  const f = fixture('TrainingHistory', call => {
    if (fail === 'html502' && call.url.endsWith('/running')) return new Response('<html>502</html>', { status: 502 })
    if (fail === 'json503' && call.url.endsWith('/running')) return json({ error: 'Running observation unavailable' }, 503)
    return json(call.url.endsWith('/history') ? { success: true, runs: [savedRun('saved-a')], candidates: [], cleanup: [] }
      : { success: true, running: false, pid: null })
  })
  await f.run('loadTrainingHistory()')
  assert.equal(f.snapshot('pastRuns.length'), 1)
  assert.equal(f.snapshot('readErrors.status'), 'Running observation unavailable')
  let html = f.render({ loading: false, pastRuns: f.snapshot('pastRuns'), readErrors: f.snapshot('readErrors') })
  assert.match(html, /Running observation unavailable/)
  fail = 'html502'
  await f.run('loadTrainingHistory()')
  assert.match(f.snapshot('readErrors.status'), /HTTP 502/)
  fail = 'none'
  await f.click('Retry training reads')
  assert.deepEqual(f.snapshot('readErrors'), {})
  const failed = fixture('TrainingHistory', () => json({ error: 'History unavailable' }, 503))
  await failed.run('loadTrainingHistory()')
  html = failed.render({ loading: false, readErrors: failed.snapshot('readErrors') })
  assert.match(html, /History unavailable/)
  assert.doesNotMatch(html, /No past training runs found|No candidate runs have been produced/)
})

test('History archived-log selection uses bounded /api/training/console-logs and owns its response across switching, collapse and reopening', async () => {
  const responses: Array<(response: Response) => void> = []
  const f = fixture('TrainingHistory', () => new Promise(resolve => responses.push(resolve)))
  f.run(`pastRuns = ${JSON.stringify([savedRun('saved-a'), savedRun('saved-b')])}`)
  const first = f.run("toggleRunDetails('saved-a')")
  const second = f.run("toggleRunDetails('saved-b')")
  assert.equal(f.calls[0].url, '/api/training/console-logs?file=saved-a.log&maxLines=1000')
  assert.equal(f.calls[1].url, '/api/training/console-logs?file=saved-b.log&maxLines=1000')
  assert.equal(f.calls.some(call => call.url.includes('/api/training/log-file')), false, 'retired /api/training/log-file must never be called')
  responses[1](json({ success: true, logs: ['B output'] }))
  await second
  responses[0](json({ success: true, logs: ['Old A output'] }))
  await first
  assert.deepEqual(f.snapshot('expandedLogs'), ['B output'])
  const oldA = f.run("toggleRunDetails('saved-a')")
  await f.run("toggleRunDetails('saved-a')")
  const newA = f.run("toggleRunDetails('saved-a')")
  responses[3](json({ success: true, logs: ['New A output'] }))
  await newA
  responses[2](json({ success: true, logs: ['Stale A output'] }))
  await oldA
  assert.deepEqual(f.snapshot('expandedLogs'), ['New A output'])
  assert.equal(f.snapshot('loadingLogs'), false)
})

test('History keeps notes, enforces reviewBusy/recoverCleanup entry guards, and preserves review/cleanup action payloads', async () => {
  let review = candidate('review-a')
  let holdPost = false
  let finishPost!: (response: Response) => void
  const f = fixture('TrainingHistory', call => {
    if (call.options?.method === 'POST') {
      if (holdPost) {
        holdPost = false
        return new Promise(resolve => { finishPost = resolve })
      }
      return json({ success: true, result: { model: 'fixture-candidate', cases: review.review.cases, confirmedAt: 'fixture-time' } })
    }
    return json(call.url.endsWith('/history') ? { success: true, runs: [], candidates: [review], cleanup: [] }
      : { success: true, running: false, pid: null })
  })
  await f.run('loadTrainingHistory()')
  f.run(`selectedCandidate = '${runLabel}'; checks = [true]; notes = 'Read this comparison'; baselineModel = 'fixture-base'; prompts = ${JSON.stringify('One\nTwo\nThree')}`)
  await f.run('loadTrainingHistory()')
  assert.deepEqual(f.snapshot('checks'), [true])
  assert.equal(f.snapshot('notes'), 'Read this comparison')
  review = candidate('review-b')
  await f.run('loadTrainingHistory()')
  assert.deepEqual(f.snapshot('checks'), [])
  assert.equal(f.snapshot('notes'), 'Read this comparison')
  assert.match(f.snapshot('reviewMessage'), /comparison changed/)
  f.run("notes = 'Read new comparison'; checks = [true]")

  // Re-entrancy guard blocks overlapping reviewAction and recoverCleanup calls while reviewBusy is true.
  holdPost = true
  const firstAction = f.run("reviewAction('prepare')")
  const duplicateAction = f.run("reviewAction('prepare')")
  const overlappingCleanup = f.run(`recoverCleanup('${runLabel}')`)
  assert.equal(f.calls.filter(call => call.options?.method === 'POST').length, 1, 'reviewBusy must guard reviewAction and recoverCleanup')
  finishPost(json({ success: true, result: { model: 'fixture-candidate', cases: review.review.cases } }))
  await Promise.all([firstAction, duplicateAction, overlappingCleanup])

  for (const action of ['test', 'decide', 'reopen']) {
    if (action === 'decide') f.run("checks = [true]; notes = 'All new responses reviewed'")
    await f.run(`reviewAction('${action}', ${action === 'decide' ? "'accepted'" : 'undefined'})`)
  }
  await f.run("reviewAction('decide', 'rejected')")
  await f.run(`recoverCleanup('${runLabel}')`)
  const writes = f.calls.filter(call => call.options?.method === 'POST').map(call => JSON.parse(String(call.options?.body)))
  assert.deepEqual(writes.map(body => body.action), ['prepare', 'test', 'decide', 'reopen', 'decide', 'recover-cleanup'])
  assert.equal(writes[2].reviewId, 'review-b')
  assert.equal(writes[2].decision, 'accepted')
  assert.deepEqual(writes[2].checks, [true])
  assert.equal(writes[4].decision, 'rejected')
  assert.deepEqual(writes[1].prompts, ['One', 'Two', 'Three'])
  f.run('openModels(); openBackend()')
  assert.deepEqual(f.navigation, ['settings', 'system', 'backend', 'system'])
})

test('History cancellation enforces cancelling busy guard, respects currentRun.cancelling, and reports backend/non-JSON errors', async () => {
  let fail: 'none' | 'json503' | 'html502' = 'none'
  let holdCancel = true
  let finishCancel!: (response: Response) => void
  const f = fixture('TrainingHistory', call => {
    if (call.options?.method === 'POST') {
      if (holdCancel) {
        holdCancel = false
        return new Promise(resolve => { finishCancel = resolve })
      }
      if (fail === 'html502') return new Response('<html>502</html>', { status: 502 })
      return json(fail === 'json503' ? { success: false, error: 'Worker cancellation rejected' } : { success: true }, fail === 'json503' ? 503 : 200)
    }
    return json(call.url.endsWith('/running') ? current : call.url.endsWith('/history') ? { success: true, runs: [], candidates: [], cleanup: [] } : { success: true, logs: [] })
  })
  f.run(`currentRun = ${JSON.stringify(current)}`)
  const firstCancel = f.run('cancelTraining()')
  const secondCancel = f.run('cancelTraining()')
  assert.equal(f.calls.filter(call => call.options?.method === 'POST').length, 1, 're-entrant cancelTraining must be blocked while cancelling')
  assert.equal(f.snapshot('cancelling'), true)
  finishCancel(json({ success: true }))
  await Promise.all([firstCancel, secondCancel])
  assert.equal(f.snapshot('cancelling'), false)
  assert.equal(f.snapshot('currentRun.pid'), 4321)

  // Respects currentRun.cancelling === true without submitting another POST.
  f.run(`currentRun = ${JSON.stringify({ ...current, cancelling: true })}`)
  await f.run('cancelTraining()')
  assert.equal(f.calls.filter(call => call.options?.method === 'POST').length, 1, 'already-cancelling run must not re-submit cancel')
  const cancellingHtml = f.render({ loading: false, currentRun: { ...current, cancelling: true } })
  assert.match(cancellingHtml, /disabled/)
  assert.match(cancellingHtml, /Cancelling/)

  f.run(`currentRun = ${JSON.stringify(current)}`)
  fail = 'json503'
  await f.run('cancelTraining()')
  assert.equal(f.snapshot('error'), 'Worker cancellation rejected')
  fail = 'html502'
  await f.run('cancelTraining()')
  assert.match(f.snapshot('error'), /HTTP 502/)
})

test('History does not apply an older running observation to a newer run', async () => {
  let finish!: (response: Response) => void
  const f = fixture('TrainingHistory', () => new Promise(resolve => { finish = resolve }))
  f.run(`currentRun = ${JSON.stringify(current)}`)
  const old = f.run('loadRunningTraining()')
  f.run(`currentRun = ${JSON.stringify({ ...current, runLabel: 'newer-run', pid: 5678 })}`)
  finish(json({ success: true, running: false, pid: null }))
  await old
  assert.equal(f.snapshot('currentRun.pid'), 5678)
  assert.equal(f.snapshot('currentRun.runLabel'), 'newer-run')
})

test('History retries failed console/events reads independently and does not apply them after the run changes', async () => {
  let fail = true
  const f = fixture('TrainingHistory', call => json(call.url.endsWith('/running') ? current
    : call.url.endsWith('/history') ? { success: true, runs: [], candidates: [], cleanup: [] }
    : fail ? { success: false, error: 'Output observation unavailable' } : { success: true, logs: [] }))
  await f.run('loadTrainingHistory()')
  await f.run('loadCurrentLogs()')
  assert.equal(f.snapshot('readErrors.console'), 'Output observation unavailable')
  assert.equal(f.snapshot('readErrors.events'), 'Output observation unavailable')
  fail = false
  await f.click('Retry training reads')
  assert.deepEqual(f.snapshot('readErrors'), {})
  const pending: Array<(response: Response) => void> = []
  const old = fixture('TrainingHistory', () => new Promise(resolve => pending.push(resolve)))
  old.run(`currentRun = ${JSON.stringify(current)}`)
  const reading = old.run('loadCurrentLogs()')
  old.run(`currentRun = ${JSON.stringify({ ...current, runLabel: 'newer-run', pid: 5678 })}; consoleLogs = ['New output']`)
  pending[0](json({ success: true, logs: [{ event: 'old_event' }] }))
  pending[1](json({ success: false, error: 'Old run read error' }, 503))
  await reading
  assert.deepEqual(old.snapshot('consoleLogs'), ['New output'])
  assert.deepEqual(old.snapshot('readErrors'), {})
})

test('a history read or SSE snapshot arriving during review cannot rebind its checks or overwrite its acknowledged result', async () => {
  for (const arrival of ['during', 'after', 'sse-during']) {
    let saved = candidate('review-a')
    let holdHistory = false
    let finishHistory!: (response: Response) => void
    let finishAction!: (response: Response) => void
    const history = (value: ReturnType<typeof candidate>) => json({ success: true, runs: [], candidates: [value], cleanup: [] })
    const f = fixture('TrainingHistory', call => {
      if (call.options?.method === 'POST') return new Promise(resolve => { finishAction = resolve })
      if (call.url.endsWith('/history')) {
        if (holdHistory) { holdHistory = false; return new Promise(resolve => { finishHistory = resolve }) }
        return history(saved)
      }
      return json({ success: true, running: false, pid: null })
    })
    const cleanup = f.mount()
    await f.run('loadTrainingHistory()')
    f.run(`selectedCandidate = '${runLabel}'; checks = [true]; notes = 'Draft review notes'`)
    holdHistory = true
    const previousRead = f.run('loadPastRuns()')
    const action = f.run("reviewAction('test')")
    if (arrival === 'during') {
      finishHistory(history(candidate('stale-review')))
      await previousRead
      assert.equal(f.snapshot('candidates[0].review.id'), 'review-a')
      assert.deepEqual(f.snapshot('checks'), [true])
      assert.equal(f.snapshot('notes'), 'Draft review notes')
    } else if (arrival === 'sse-during') {
      f.streamSnapshot.set(makeStreamSnapshot({ history: { runs: [], candidates: [candidate('sse-stale-review')] } }))
      assert.equal(f.snapshot('candidates[0].review.id'), 'review-a')
      assert.deepEqual(f.snapshot('checks'), [true])
      assert.equal(f.snapshot('notes'), 'Draft review notes')
    }
    saved = candidate('review-b')
    finishAction(json({ success: true, result: saved.review }))
    await action
    if (arrival === 'after') { finishHistory(history(candidate('stale-review'))); await previousRead }
    assert.equal(f.snapshot('candidates[0].review.id'), 'review-b')
    assert.deepEqual(f.snapshot('checks'), [])
    assert.equal(f.snapshot('notes'), 'Draft review notes')
    cleanup()
  }
})

function renderNavComponent(
  file: './LeftSidebar.svelte' | './CenterContent.svelte',
  dependencies: Record<string, unknown>,
  initialState: Record<string, unknown> = {},
): string {
  let source = readFileSync(new URL(file, import.meta.url), 'utf8')
  const match = source.match(/<script\b[^>]*>([\s\S]*?)<\/script>/)!
  const offset = match.index! + match[0].indexOf('>') + 1
  const ast = ts.createSourceFile(file, match[1], ts.ScriptTarget.Latest, true)
  const edits: Array<{ start: number; end: number; value: string }> = []
  for (const statement of ast.statements.filter(ts.isVariableStatement)) {
    for (const declaration of statement.declarationList.declarations) {
      const name = declaration.name.getText(ast)
      if (!Object.hasOwn(initialState, name) || !declaration.initializer) continue
      edits.push({
        start: offset + declaration.initializer.getStart(ast),
        end: offset + declaration.initializer.end,
        value: JSON.stringify(initialState[name]),
      })
    }
  }
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    source = source.slice(0, edit.start) + edit.value + source.slice(edit.end)
  }
  const compiled = compile(source, { filename: file, generate: 'server' }).js.code
  const code = ts.transpileModule(compiled, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText
  const mod = { exports: {} as any }
  const fn = new Function('require', 'module', 'exports', code)
  fn(
    (specifier: string) => (specifier in dependencies ? dependencies[specifier] : componentRequire(specifier)),
    mod,
    mod.exports,
  )
  return componentRequire('svelte/server').render(mod.exports.default).body
}

test('LeftSidebar and CenterContent gate training view and Environment Training tab on isOwner and clean dead trainingTab default', () => {
  const { navigationItems } = componentRequire('../stores/navigation.ts')
  const sidebarDeps = (owner: boolean) => ({
    svelte: { ...componentRequire('svelte'), onMount() {}, onDestroy() {} },
    '../stores/navigation': {
      activeView: writable('chat'),
      navigationItems,
      statusStore: writable(null),
      statusRefreshTrigger: writable(0),
      yoloModeStore: writable(false),
    },
    '../stores/security-policy': { isOwner: writable(owner) },
    '../lib/client/api-config': { apiFetch() { assert.fail('SSR must not fetch') }, readJsonSafe },
    './SyncStatus.svelte': { default: () => {} },
  })
  const nonOwnerSidebar = renderNavComponent('./LeftSidebar.svelte', sidebarDeps(false))
  assert.doesNotMatch(nonOwnerSidebar, /AI Training/)
  assert.doesNotMatch(nonOwnerSidebar, /Terminal/)
  const ownerSidebar = renderNavComponent('./LeftSidebar.svelte', sidebarDeps(true))
  assert.match(ownerSidebar, /AI Training/)
  assert.match(ownerSidebar, /Terminal/)

  // CenterContent: dead initial trainingTab = 'wizard' is cleaned to 'datasets'.
  const centerSource = readFileSync(new URL('./CenterContent.svelte', import.meta.url), 'utf8')
  assert.match(centerSource, /let trainingTab:[^\n]*=\s*'datasets'/)
  assert.doesNotMatch(centerSource, /let trainingTab:[^\n]*=\s*'wizard'/)

  const requested: string[] = []
  const centerDeps = (owner: boolean, view: string) => {
    const viewStore = writable(view)
    const deps: Record<string, unknown> = {
      svelte: { ...componentRequire('svelte'), onMount() {}, onDestroy() {} },
      '../stores/navigation': {
        activeView: viewStore,
        dashboardSection: writable('overview'),
        systemSection: writable('chat'),
        agencySection: writable('desires'),
        currentUserStore: writable({ id: 'u1', username: 'user', role: owner ? 'owner' : 'standard' }),
      },
      '../stores/security-policy': {
        isOwner: writable(owner),
        policyStore: writable({ role: owner ? 'owner' : 'standard' }),
      },
      '../lib/client/api-config': { apiFetch() { assert.fail('SSR must not fetch') }, readJsonSafe },
      './ChatInterface.svelte': { default: () => {} },
      './TTSQueueConsumer.svelte': { default: () => {} },
      './MemoryControls.svelte': { default: () => {} },
      './chat/message-discriminator': { sanitizeCssColor: () => undefined },
    }
    for (const name of ['TrainingHistory', 'TrainingWizard', 'EnvironmentTrainingMemory']) {
      Object.defineProperty(deps, `./${name}.svelte`, {
        get() { requested.push(name); return { default: () => {} } },
      })
    }
    return { deps, viewStore }
  }

  // Non-owner cannot render training view and is redirected to chat.
  const nonOwnerTraining = centerDeps(false, 'training')
  const nonOwnerTrainingHtml = renderNavComponent('./CenterContent.svelte', nonOwnerTraining.deps)
  assert.doesNotMatch(nonOwnerTrainingHtml, /AI Training/)
  assert.equal(get(nonOwnerTraining.viewStore), 'chat', 'non-owner on training view must redirect to chat')
  assert.deepEqual(requested, [])

  // Owner renders training view normally.
  const ownerTraining = centerDeps(true, 'training')
  const ownerTrainingHtml = renderNavComponent('./CenterContent.svelte', ownerTraining.deps)
  assert.match(ownerTrainingHtml, /AI Training/)
  assert.equal(get(ownerTraining.viewStore), 'training')

  // Non-owner in Persona -> Memory hides Environment Training tab and resets memoryTab from environment-training.
  const nonOwnerMemory = centerDeps(false, 'persona')
  const nonOwnerMemoryHtml = renderNavComponent('./CenterContent.svelte', nonOwnerMemory.deps, {
    personaTab: 'memory',
    memoryTab: 'environment-training',
  })
  assert.doesNotMatch(nonOwnerMemoryHtml, /Environment Training/)
  assert.doesNotMatch(nonOwnerMemoryHtml, /Loading environment decisions/)

  // Owner in Persona -> Memory sees Environment Training tab.
  const ownerMemory = centerDeps(true, 'persona')
  const ownerMemoryHtml = renderNavComponent('./CenterContent.svelte', ownerMemory.deps, {
    personaTab: 'memory',
    memoryTab: 'episodic',
  })
  assert.match(ownerMemoryHtml, /Environment Training/)
})
