import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Socket } from 'node:net'
import test, { after, mock } from 'node:test'
import type { QueuedTask, RobotOperatorRuntimeState } from '@metahuman/core'
const realSetTimeout = globalThis.setTimeout
const realNow = Date.now
const sleep = (ms: number) => new Promise(resolve => realSetTimeout(resolve, ms))
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-full-admission-'))
process.env.METAHUMAN_ROOT = root
globalThis.fetch = async () => { throw new Error('No network in admission tests') }
mock.method(Socket.prototype, 'connect', function (this: Socket) {
  queueMicrotask(() => this.destroy(Object.assign(new Error('Test transport disabled'), { code: 'ECONNREFUSED' })))
  return this
})
const core = await import('@metahuman/core')
core.setAuditEnabled(false)
const graphs = path.join(root, 'etc/cognitive-graphs')
fs.mkdirSync(graphs, { recursive: true })
fs.mkdirSync(path.join(root, 'logs/run'), { recursive: true })
const valid = fs.readFileSync(new URL('../../../etc/cognitive-graphs/robot-autonomy-controller-mode.json', import.meta.url), 'utf8')
fs.writeFileSync(path.join(graphs, 'controller-mode.json'), valid)
let mode: 'reactive' | 'semi' | 'full' = 'reactive'
let items: QueuedTask[] = []
let runtime: RobotOperatorRuntimeState | undefined
let runtimeWrites = 0
let executions: ReturnType<typeof core.activeRobotExecutions> = []
let admitted = 0
let semiAssessmentMinutes = 5
let bodyConnected = true
let bodyMuted = false
let submitWorkImpl: ((input: any) => Promise<any>) | undefined
let useRealSubconsciousGovernor = false
let salienceEvalCount = 0
let inFlightSalienceEvals = 0
let lastSemiTriggered = false
let mockSemiOriginMs: number | null = null
let mockSemiLastMinutes = 5
const configuration = { ...core.loadRobotOperatorConfig(), enabled: true }
const coreMock = mock.module('@metahuman/core', { namedExports: {
  ...core, acquireLock: () => ({ release() {} }), initGlobalLogger: () => {},
  getOperatorMode: () => mode,
  readRobotOperatorBodyConnection: () => ({ connected: !bodyMuted && bodyConnected, muted: bodyMuted,
    sessionId: 'fixture-body', robotId: 'p4',
    reason: bodyMuted ? 'Paused by Body Control' : (bodyConnected ? null : 'Selected robot body is disconnected or unavailable') }),
  loadActiveOperatorConfig: () => ({ autonomyMode: mode, semiAssessmentMinutes }),
  getCurrentlyActiveUser: () => ({ username: 'fixture-owner', role: 'owner' }),
  isRobotOperatorChildEnabled: () => true, isSleepRuntimeActive: () => false,
  loadRobotOperatorConfig: () => ({ ...configuration, robotAutonomyControllerGraph: 'controller' }),
  readActiveQueueItems: () => items, activeRobotExecutions: () => executions,
  onAuthenticatedSessionChange: () => () => {},
  getDefaultSubconsciousCoreModel: (overrideDir?: string) =>
    useRealSubconsciousGovernor
      ? core.getDefaultSubconsciousCoreModel(overrideDir)
      : ({ manifest: { modelId: 'subconscious_core_v1' } } as any),
  resetLiveSalienceGovernorState: (username?: string) => {
    mockSemiOriginMs = null
    lastSemiTriggered = false
    core.resetLiveSalienceGovernorState(username)
  },
  evaluateLiveSalienceGovernor: async (params: any) => {
    inFlightSalienceEvals += 1
    try {
      if (useRealSubconsciousGovernor) {
        const res = await core.evaluateLiveSalienceGovernor(params)
        lastSemiTriggered = (res.semiAccumulation?.triggeredOperationIds.length ?? 0) > 0
        return res
      }
      if (params.mode === 'semi') {
        const mins = params.semiAssessmentMinutes ?? 5
        const now = Date.now()
        if (mockSemiOriginMs === null || mins !== mockSemiLastMinutes) {
          mockSemiOriginMs = now
          mockSemiLastMinutes = mins
        }
        const pct = Math.min(100, ((now - mockSemiOriginMs) / (mins * 60_000)) * 100)
        const triggered = pct >= 100 ? ['robot-autonomy-executor'] : []
        if (triggered.length > 0) mockSemiOriginMs = null
        lastSemiTriggered = triggered.length > 0
        return {
          gate: { admittedTaskIds: ['robot-autonomy-executor'], gatedOperations: {}, steerableExecutionIds: [] },
          salience: {
            policyId: 'subconscious_core_v1', action: triggered.length > 0 ? 'propose_switch' : 'stay_available',
            continueScore: 0, stayAvailableScore: 80, selectedOperationId: triggered[0] ?? null,
            operationScores: { 'robot-autonomy-executor': pct }, reason: 'Fixture Semi SubconsciousCore',
          },
          vector: {} as any, evidenceSummary: {} as any,
          semiAccumulation: {
            levelsBeforeReset: { 'robot-autonomy-executor': Math.round(pct) },
            levelsAfterReset: { 'robot-autonomy-executor': triggered.length > 0 ? 0 : Math.round(pct) },
            triggeredOperationIds: triggered,
          },
        } as any
      }
      mockSemiOriginMs = null
      lastSemiTriggered = false
      return {
        gate: { admittedTaskIds: ['robot-autonomy-executor'], gatedOperations: {}, steerableExecutionIds: [] },
        salience: {
          policyId: 'subconscious_core_v1', action: 'propose_switch', continueScore: 5, stayAvailableScore: 15,
          selectedOperationId: 'robot-autonomy-executor', operationScores: { 'robot-autonomy-executor': 90 },
          reason: 'Fixture Full SubconsciousCore',
        },
        vector: {} as any, evidenceSummary: {} as any,
      } as any
    } finally {
      inFlightSalienceEvals -= 1
      salienceEvalCount += 1
    }
  },
  writeRobotOperatorRuntimeState: (value: Omit<RobotOperatorRuntimeState, 'version' | 'serviceId' | 'updatedAt'>) => {
    runtimeWrites += 1
    runtime = core.writeRobotOperatorRuntimeState(value)
    return runtime
  },
} })
const eventListeners = new Set<(event: { event: string; data?: Record<string, unknown> }) => void>()
const eventBusMock = mock.module('@metahuman/core/event-bus', { namedExports: {
  eventBus: {
    subscribe: (listener: (event: { event: string; data?: Record<string, unknown> }) => void) => {
      eventListeners.add(listener)
      return () => { eventListeners.delete(listener) }
    },
    emit: () => {},
    disconnect: () => {},
  },
} })
const queueMock = mock.module('@metahuman/core/queue', { namedExports: {
  submitCoordinatorWork: async (input: any) => {
    if (submitWorkImpl) return submitWorkImpl(input)
    const task = { ...input, id: `fixture-work-${++admitted}`, state: 'queued', createdAt: new Date().toISOString(), attempt: 0 }
    items.push(task)
    return task
  },
} })
after(() => {
  mock.timers.reset(); coreMock.restore(); eventBusMock.restore(); queueMock.restore()
  fs.rmSync(root, { recursive: true, force: true })
})
const { run } = await import('./index.js')
async function until(predicate: () => boolean) {
  const deadline = realNow() + 3_000
  while (!predicate()) { assert.ok(realNow() < deadline, `Active Operator did not reach expected state: ${runtime?.reason}`); await sleep(10) }
}
async function advanceMockTime(totalMs: number) {
  for (let remaining = totalMs; remaining > 0; ) {
    const step = Math.min(remaining, 200)
    mock.timers.tick(step); remaining -= step
    for (let i = 0; i < 6; i += 1) await Promise.resolve()
  }
}
function wakeQueue() { core.persistQueueState({ items, history: [], lastUpdated: new Date().toISOString() }) }
function emitDomainEvent(event: string, data?: Record<string, unknown>) {
  for (const listener of [...eventListeners]) listener({ event, data })
}
function setMode(value: typeof mode) {
  mode = value
  fs.writeFileSync(path.join(root, 'logs/run/active-operator-config.json'), JSON.stringify({ autonomyMode: mode, semiAssessmentMinutes }))
}
async function start() {
  const previous = process.listeners('SIGTERM')
  const running = run()
  return async () => {
    for (const handler of process.listeners('SIGTERM')) if (!previous.includes(handler)) handler.call(process, 'SIGTERM')
    await running
  }
}

test('Full continuously assesses after empty, failed and cancelled assessments while independent work proceeds; Semi retains its interval', async () => {
  let stop = await start()
  try {
    await until(() => runtime?.lifecycle === 'dormant')
    setMode('full')
    await until(() => admitted === 1)
    const first = items[0]
    assert.equal(first.handler, 'workflow.robot-autonomy-controller')
    assert.equal(first.source, 'autonomy')
    assert.equal(first.metadata?.producer, 'robot-operator')
    for (let i = 0; i < 3; i++) { emitDomainEvent('graph.execution.completed'); await sleep(20) }
    assert.equal(admitted, 1, 'Notifications do not duplicate an in-flight assessment')
    items = []
    emitDomainEvent('graph.execution.completed')
    await until(() => admitted === 2)
    assert.notEqual(items[0].idempotencyKey, first.idempotencyKey, 'A fresh assessment is new work, not a replay of its predecessor')
    const independent = { ...items[0], id: 'independent-reflection', handler: 'agent.reflector', input: { agentId: 'reflector' }, metadata: { producer: 'trigger-manager' } }
    for (const [state, eventType] of [['completed', 'task_completed'], ['failed', 'task_failed'], ['cancelled', 'task_cancelled']] as const) {
      const before = admitted
      items = [{ ...items.at(-1)!, state }, independent]
      emitDomainEvent('queue.task_terminal', {
        taskId: items[0].id, eventType, handler: 'workflow.robot-autonomy-controller', type: 'generic', state, producer: 'robot-operator',
      })
      await until(() => admitted === before + 1)
      assert.ok(items.includes(independent), 'Selected tasks remain independent and are not cancelled or replayed')
    }
    const beforeRestart = admitted
    await stop()
    stop = await start()
    await until(() => runtime?.reason === 'Assessing operation activation')
    assert.equal(admitted, beforeRestart, 'Restart observes an already-admitted assessment')
    items = [independent]
    executions = [{ stimulusAgent: 'robot-autonomy-controller' }] as any
    emitDomainEvent('graph.execution.completed'); await sleep(40)
    assert.equal(admitted, beforeRestart, 'A durable assessment still running has the same owner')
    executions = []
    emitDomainEvent('graph.execution.completed'); await until(() => admitted === beforeRestart + 1)
    const offlineCount = admitted
    bodyConnected = false
    items = [independent]
    fs.writeFileSync(path.join(root, 'logs/run/environment-bridge-state.json'), '{}')
    await until(() => admitted === offlineCount + 1)
    assert.equal(runtime?.lifecycle, 'armed', 'A disconnected body does not suspend cognitive assessment')
    emitDomainEvent('graph.execution.completed'); await sleep(30)
    assert.equal(admitted, offlineCount + 1, 'The offline assessment retains the same admission owner')
    bodyConnected = true
    fs.writeFileSync(path.join(root, 'logs/run/environment-bridge-state.json'), '{}')
    await sleep(30)
    assert.equal(admitted, offlineCount + 1, 'Reconnect does not duplicate the in-flight assessment')
    setMode('reactive'); await until(() => runtime?.lifecycle === 'dormant')
    items = []; emitDomainEvent('graph.execution.completed'); await sleep(30)
    const semiBaseline = admitted
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: realNow() })
    setMode('semi')
    await until(() => runtime?.reason === 'Salience Governor (subconscious_core_v1, Semi 5m): accumulating')
    await advanceMockTime(299_999); emitDomainEvent('graph.execution.completed'); await sleep(30)
    assert.equal(admitted, semiBaseline)
    await advanceMockTime(1); await until(() => admitted === semiBaseline + 1)
    items = []; emitDomainEvent('graph.execution.completed')
    await until(() => runtime?.reason === 'Salience Governor (subconscious_core_v1, Semi 5m): accumulating')
    await advanceMockTime(299_999); await sleep(30)
    assert.equal(admitted, semiBaseline + 1)
    await advanceMockTime(1); await until(() => admitted === semiBaseline + 2)
    items = []; emitDomainEvent('graph.execution.completed')
    await until(() => runtime?.reason === 'Salience Governor (subconscious_core_v1, Semi 5m): accumulating')
    semiAssessmentMinutes = 1; setMode('semi')
    await until(() => runtime?.reason === 'Salience Governor (subconscious_core_v1, Semi 1m): accumulating')
    await advanceMockTime(60_000); await until(() => admitted === semiBaseline + 3)
    setMode('reactive'); await until(() => runtime?.lifecycle === 'dormant')
    await advanceMockTime(600_000); await sleep(30)
    assert.equal(admitted, semiBaseline + 3)
    mock.timers.reset()
    items = []
    fs.writeFileSync(path.join(graphs, 'controller-mode.json'), '{invalid json')
    setMode('full'); await until(() => runtime?.lifecycle === 'failed')
    assert.equal(admitted, semiBaseline + 3, 'Invalid graph reports failure without admitting work')
    fs.writeFileSync(path.join(graphs, 'controller-mode.json'), valid)
    await until(() => admitted === semiBaseline + 4)
  } finally {
    await stop(); mock.timers.reset()
  }
})

test('FSWatcher scopes non-recursively away from ephemeral logs/run trees and handles watcher errors cleanly', async () => {
  mode = 'full'
  items = []
  executions = []
  const baseline = admitted
  const observed: Array<{ target: string; options: unknown; watcher: fs.FSWatcher }> = []
  const originalWatch = fs.watch.bind(fs)
  const watchMock = mock.method(fs, 'watch', ((target: fs.PathLike, optionsOrListener?: any, listener?: any) => {
    const watcher = originalWatch(target, optionsOrListener, listener)
    const options = typeof optionsOrListener === 'function' ? undefined : optionsOrListener
    observed.push({ target: String(target), options, watcher })
    return watcher
  }) as typeof fs.watch)
  const stop = await start()
  try {
    await until(() => admitted === baseline + 1)
    assert.ok(observed.length > 0)
    for (const entry of observed) {
      const recursive = (entry.options as { recursive?: boolean } | undefined)?.recursive
      assert.notEqual(recursive, true, `fs.watch(${entry.target}) must not be recursive`)
      assert.ok(!entry.target.includes('terminal/jobs'), `must not watch ephemeral terminal job tree: ${entry.target}`)
      assert.notEqual(path.resolve(entry.target), path.resolve(core.getQueueStateDir()), 'must not watch raw queue SQLite directory')
      assert.ok(entry.watcher.listenerCount('error') >= 1, `watcher for ${entry.target} must attach an error handler`)
    }

    // Queue SQLite WAL writes from a failed autonomy item must NOT re-trigger assess() in a tight feedback loop.
    items = [{ ...items[0], state: 'failed' }]
    for (let i = 0; i < 5; i++) { wakeQueue(); await sleep(15) }
    emitDomainEvent('graph.node.error'); await sleep(30)
    assert.equal(admitted, baseline + 1, 'Queue SQLite churn and graph.node.error must not trigger a retry storm')

    const ephemeralDir = path.join(root, 'logs/run/terminal/jobs/metahuman-gemini-acp-test/home/.gemini/antigravity-cli/brain/test/.system_generated/logs')
    fs.mkdirSync(ephemeralDir, { recursive: true })
    fs.rmSync(path.join(root, 'logs/run/terminal'), { recursive: true, force: true })
    observed[0].watcher.emit('error', Object.assign(new Error('ENOENT: synthetic watch error'), { code: 'ENOENT' }))

    items = []
    fs.writeFileSync(path.join(root, 'logs/run/buffer-notifications/fixture-conversation.notify'), new Date().toISOString())
    await until(() => admitted === baseline + 2)
  } finally {
    await stop(); watchMock.mock.restore()
  }
  for (const entry of observed) {
    assert.equal(entry.watcher.listenerCount('error'), 0, `watcher for ${entry.target} should remove listeners on close`)
  }
})

test('Admission failure reports failure cleanly, recovers on watched transition, and settles to dormant if mode becomes reactive', async () => {
  mode = 'full'; items = []; executions = []
  let attempts = 0
  const baseline = admitted
  submitWorkImpl = async (input: any) => {
    if (++attempts === 1) throw new Error('Coordinator submission failed (503)')
    const task = { ...input, id: `fixture-work-${++admitted}`, state: 'queued', createdAt: new Date().toISOString(), attempt: 0 }
    items.push(task); return task
  }
  const stop = await start()
  try {
    await until(() => runtime?.lifecycle === 'failed')
    assert.equal(runtime?.reason, 'Coordinator submission failed (503)')
    assert.equal(admitted, baseline)
    emitDomainEvent('graph.execution.completed')
    await until(() => admitted === baseline + 1 && runtime?.lifecycle === 'armed')

    // If mode switches to reactive while admission is failing in-flight, settle to dormant instead of failed.
    items = []
    let releaseAttempt!: () => void
    const blocked = new Promise<void>(resolve => { releaseAttempt = resolve })
    submitWorkImpl = async () => { await blocked; throw new Error('Coordinator submission failed (503)') }
    emitDomainEvent('graph.execution.completed')
    await until(() => runtime?.lifecycle === 'admitting')
    mode = 'reactive'; releaseAttempt()
    await until(() => runtime?.lifecycle === 'dormant')
  } finally {
    submitWorkImpl = undefined; await stop()
  }
})

test('writeRobotOperatorRuntimeState and robot-operator skip unchanged semantic state and bridge telemetry while publishing real changes immediately', async () => {
  const sampleChildren = Object.fromEntries(
    (['robot-autonomy-controller'] as const)
      .map(id => [id, { id, enabled: true, handler: `workflow.${id}`, graph: id }]),
  ) as RobotOperatorRuntimeState['children']

  const first = core.writeRobotOperatorRuntimeState({ mode: 'reactive', lifecycle: 'dormant', reason: 'Reactive mode', children: sampleChildren })
  const firstStat = fs.statSync(core.ROBOT_OPERATOR_RUNTIME_FILE)
  await sleep(15)
  const duplicate = core.writeRobotOperatorRuntimeState({ mode: 'reactive', lifecycle: 'dormant', reason: 'Reactive mode', children: sampleChildren })
  const duplicateStat = fs.statSync(core.ROBOT_OPERATOR_RUNTIME_FILE)
  assert.equal(duplicate.updatedAt, first.updatedAt, 'unchanged runtime state must preserve updatedAt')
  assert.equal(duplicateStat.mtimeMs, firstStat.mtimeMs, 'unchanged runtime state must not rewrite robot-operator-state.json')
  assert.equal(duplicateStat.ino, firstStat.ino, 'unchanged runtime state must not replace file inode')

  await sleep(15)
  const changed = core.writeRobotOperatorRuntimeState({ mode: 'full', lifecycle: 'armed', reason: 'Assessing operation activation', children: sampleChildren })
  const changedStat = fs.statSync(core.ROBOT_OPERATOR_RUNTIME_FILE)
  assert.equal(changed.mode, 'full')
  assert.equal(changed.lifecycle, 'armed')
  assert.notEqual(changedStat.mtimeMs, firstStat.mtimeMs, 'changed semantic state must immediately update robot-operator-state.json')

  setMode('reactive'); bodyConnected = true; items = []; executions = []
  const stop = await start()
  try {
    await until(() => runtime?.lifecycle === 'dormant' && runtime?.reason === 'Reactive mode')
    const dormantWrites = runtimeWrites
    const dormantStat = fs.statSync(core.ROBOT_OPERATOR_RUNTIME_FILE)
    for (let i = 0; i < 5; i++) {
      fs.writeFileSync(path.join(root, 'logs/run/environment-bridge-state.json'), JSON.stringify({ seq: i }))
      wakeQueue(); await sleep(15)
    }
    assert.equal(runtimeWrites, dormantWrites, 'unchanged reactive ticks and bridge telemetry must not republish runtime state')
    assert.equal(fs.statSync(core.ROBOT_OPERATOR_RUNTIME_FILE).mtimeMs, dormantStat.mtimeMs)

    const beforeFull = admitted
    setMode('full')
    await until(() => admitted === beforeFull + 1 && runtime?.lifecycle === 'armed')
    const armedWrites = runtimeWrites
    for (let i = 0; i < 5; i++) {
      fs.writeFileSync(path.join(root, 'logs/run/environment-bridge-state.json'), JSON.stringify({ telemetrySeq: i }))
      await sleep(15)
    }
    assert.equal(runtimeWrites, armedWrites, 'unchanged 5Hz bridge telemetry in full mode must not republish runtime state')

    const independent = { ...items[0], id: 'independent-work', handler: 'agent.reflector', input: { agentId: 'reflector' }, metadata: { producer: 'trigger-manager' } }
    items = [independent]; bodyConnected = false
    fs.writeFileSync(path.join(root, 'logs/run/environment-bridge-state.json'), JSON.stringify({ connected: false }))
    await until(() => admitted === beforeFull + 2)
  } finally {
    bodyConnected = true; setMode('reactive'); await stop()
  }
})

test('Semi-Auto cold boot and body connection stay armed on semiAssessmentMinutes without immediate admission', async () => {
  bodyConnected = false
  semiAssessmentMinutes = 5
  items = []
  executions = []
  const baseline = admitted
  fs.writeFileSync(path.join(root, 'logs/run/environment-bridge-state.json'), JSON.stringify({
    sessions: { 'fixture-body': { sessionId: 'fixture-body', status: 'disconnected', latestObservation: null } },
  }))
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: realNow() })
  setMode('semi')
  const stop = await start()
  try {
    await until(() => runtime?.lifecycle === 'armed' && runtime?.reason === 'Salience Governor (subconscious_core_v1, Semi 5m): accumulating')
    assert.equal(admitted, baseline, 'Cold boot in Semi-Auto must not admit immediately')

    // Body connects on startup — must update baseline without triggering an immediate Semi assessment.
    bodyConnected = true
    fs.writeFileSync(path.join(root, 'logs/run/environment-bridge-state.json'), JSON.stringify({
      sessions: { 'fixture-body': { sessionId: 'fixture-body', status: 'connected', latestObservation: {
        state: {
          body: { robotId: 'p4' },
          gateway: { robots: { p4: { posture: 'stand', mode: 'idle', status: { output_fault: false } } } },
          spatialCuriosity: { secondsStationary: 0, sectors: [{ sector: 0, objects: ['chair'] }] },
        },
      } } },
    }))
    // Cold-boot startup buffer notification must respect Semi accumulation pace.
    fs.writeFileSync(path.join(root, 'logs/run/buffer-notifications/fixture-owner-inner.notify'), new Date().toISOString())
    await sleep(40)
    assert.equal(admitted, baseline, 'Body connection and startup buffer writes must not bypass Semi-Auto accumulation')

    // Mid-interval conversation and inner buffer writes must neither bypass nor reset Semi accumulation.
    await advanceMockTime(60_000)
    fs.writeFileSync(path.join(root, 'logs/run/buffer-notifications/fixture-owner-conversation.notify'), new Date().toISOString())
    fs.writeFileSync(path.join(root, 'logs/run/buffer-notifications/fixture-owner-inner.notify'), new Date().toISOString())
    await sleep(40)
    assert.equal(admitted, baseline, 'Conversation and inner buffer writes in Semi-Auto must not bypass Semi accumulation')

    await advanceMockTime(239_999)
    await sleep(30)
    assert.equal(admitted, baseline, 'Semi-Auto stays armed until the original semiAssessmentMinutes elapses')

    await advanceMockTime(1)
    await until(() => admitted === baseline + 1)
  } finally {
    bodyConnected = true; setMode('reactive'); await stop(); mock.timers.reset()
  }
})

test('C3: Full-Auto admits next assessment immediately on queue.task_terminal even while dispatched TTS, commands, and controller-produced operations are still in flight', async () => {
  bodyConnected = true; semiAssessmentMinutes = 5; items = []; executions = []
  const baseline = admitted
  setMode('full')
  const stop = await start()
  try {
    await until(() => admitted === baseline + 1)
    const finishedAssessment = items[0]
    // Simulate active in-flight speech, body command, and controller-spawned background operation
    const inFlightTts = { ...finishedAssessment, id: 'tts-in-flight', handler: 'tts.robot-speech', state: 'leased' as const, metadata: { producer: 'robot-autonomy-controller' } }
    const inFlightCommand = { ...finishedAssessment, id: 'cmd-in-flight', handler: 'environment.command', state: 'queued' as const, metadata: { producer: 'robot-autonomy-controller' } }
    const inFlightAgent = { ...finishedAssessment, id: 'agent-in-flight', handler: 'agent.dreamer', state: 'leased' as const, metadata: { producer: 'robot-autonomy-controller' } }
    items = [inFlightTts, inFlightCommand, inFlightAgent]

    // Controller assessment completes via queue.task_terminal while all 3 dispatched operations remain active
    emitDomainEvent('queue.task_terminal', {
      taskId: finishedAssessment.id, eventType: 'task_completed', handler: 'workflow.robot-autonomy-controller',
      type: 'generic', state: 'completed', producer: 'robot-operator',
    })
    await until(() => admitted === baseline + 2)
    assert.ok(items.some(task => task.id === 'tts-in-flight'), 'In-flight TTS stays independent')
    assert.ok(items.some(task => task.id === 'cmd-in-flight'), 'In-flight body command stays independent')
    assert.ok(items.some(task => task.id === 'agent-in-flight'), 'In-flight background agent stays independent')
  } finally {
    setMode('reactive'); await stop()
  }
})

test('Unified 5 Hz SubconsciousCore (subconscious_core_v1) fails explicitly when missing and drives both Full Auto gating and Semi-Auto [0..100%] accumulation on resource="system"', async () => {
  useRealSubconsciousGovernor = true
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  fs.copyFileSync(new URL('../../../etc/agents.json', import.meta.url), path.join(root, 'etc/agents.json'))
  bodyConnected = false; semiAssessmentMinutes = 1; items = []; executions = []
  const baseline = admitted
  setMode('full')
  const stop = await start()
  try {
    // 0. Missing subconscious_core_v1 bundle must fail explicitly rather than falling back silently
    await until(() => runtime?.lifecycle === 'failed')
    assert.equal(runtime?.reason, 'SubconsciousCore model bundle (subconscious_core_v1) is unavailable')
    assert.equal(admitted, baseline)

    // Install real subconscious_core_v1 bundle and wake daemon
    const realSubconsciousDir = path.resolve(new URL('../../../out/subconscious-governor', import.meta.url).pathname)
    fs.mkdirSync(path.join(root, 'out'), { recursive: true })
    fs.symlinkSync(realSubconsciousDir, path.join(root, 'out/subconscious-governor'), 'dir')
    emitDomainEvent('graph.execution.completed')

    // 1. Full Auto quiet window: 5 Hz SubconsciousCore holds stay_available on CPU without admitting controller work
    await until(() => runtime?.salience?.policyId === 'subconscious_core_v1')
    assert.equal(runtime?.lifecycle, 'armed')
    assert.equal(runtime?.salience?.action, 'stay_available')
    assert.equal(admitted, baseline, 'Full Auto stay_available must not admit optional controller work')

    // 2. Semi-Auto 5 Hz (200 ms) accumulation: initializes at 0% on mode entry, then integrates to 100% and admits on resource="system"
    const deterministicDaytimeMs = new Date(2026, 5, 15, 14, 0, 0).getTime()
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: deterministicDaytimeMs })
    lastSemiTriggered = false
    setMode('semi')
    emitDomainEvent('graph.execution.completed')
    await until(() => runtime?.mode === 'semi' && Boolean(runtime?.salience))
    // Allow any fs.watch wake from active-operator-config.json to settle so salienceTickTimer is cleanly armed
    await sleep(30)
    await until(() => inFlightSalienceEvals === 0)
    for (let k = 0; k < 4; k += 1) await Promise.resolve()
    assert.equal(admitted, baseline, 'Semi mode entry starts at 0% and does not admit prematurely')

    // Advance 5 Hz (200 ms) ticks lock-stepped with async governor completion until peak salience reaches 100%
    for (let step = 0; step < 3_000 && admitted === baseline && !lastSemiTriggered; step += 1) {
      const prevEvals = salienceEvalCount
      mock.timers.tick(200)
      for (let k = 0; k < 8 && (salienceEvalCount === prevEvals || inFlightSalienceEvals > 0); k += 1) {
        await Promise.resolve()
      }
      if (salienceEvalCount === prevEvals || inFlightSalienceEvals > 0) {
        await until(() => salienceEvalCount > prevEvals && inFlightSalienceEvals === 0)
      }
      for (let k = 0; k < 4; k += 1) await Promise.resolve()
    }
    await until(() => admitted === baseline + 1)
    assert.equal(admitted, baseline + 1, 'Semi-Auto must trigger controller workflow once salience reaches 100%')
    const semiAdmitted = items.at(-1)!
    assert.equal(semiAdmitted.handler, 'workflow.robot-autonomy-controller')
    assert.equal(semiAdmitted.resource, 'system', 'Zero-LLM controller workflow must use resource="system" rather than blocking local-llm')
    assert.ok(Array.isArray((semiAdmitted.input as any)?.semiTrigger?.triggeredOperationIds))
    assert.equal((semiAdmitted.input as any).semiTrigger.triggeredOperationIds.length, 1)
  } finally {
    useRealSubconsciousGovernor = false; mock.timers.reset(); setMode('reactive'); await stop()
    fs.rmSync(path.join(root, 'out/subconscious-governor'), { recursive: true, force: true })
  }
})

test('Full Auto holds dormant (Paused by Body Control) with zero offline desire/downtime jobs when bridge is muted, and resumes cleanly on unmute', async () => {
  bodyConnected = true; bodyMuted = false; items = []; executions = []
  const baseline = admitted
  setMode('full')
  const stop = await start()
  try {
    await until(() => admitted === baseline + 1 && runtime?.lifecycle === 'armed')
    items = []

    // Operator mutes Ainekio OS in Body Control / Simulator (bridge.enabled = false)
    bodyMuted = true
    fs.writeFileSync(path.join(root, 'logs/run/environment-bridge-state.json'), JSON.stringify({ enabled: false }))
    await until(() => runtime?.lifecycle === 'dormant' && runtime?.reason === 'Paused by Body Control')
    const admittedOnMute = admitted

    // Telemetry churn, buffer notifications, and terminal events while muted must admit 0 offline downtime jobs
    for (let i = 0; i < 4; i += 1) {
      fs.writeFileSync(path.join(root, 'logs/run/environment-bridge-state.json'), JSON.stringify({ enabled: false, seq: i }))
      fs.writeFileSync(path.join(root, 'logs/run/buffer-notifications/fixture-owner-conversation.notify'), new Date().toISOString())
      emitDomainEvent('graph.execution.completed')
      await sleep(20)
    }
    assert.equal(runtime?.lifecycle, 'dormant')
    assert.equal(runtime?.reason, 'Paused by Body Control')
    assert.equal(admitted, admittedOnMute, 'Muted Full Auto must not launch offline desire-agent or controller work')

    // Unmuting resumes Full Auto immediately (even if body is unplugged)
    bodyConnected = false
    bodyMuted = false
    fs.writeFileSync(path.join(root, 'logs/run/environment-bridge-state.json'), JSON.stringify({ enabled: true }))
    await until(() => admitted === admittedOnMute + 1 && runtime?.lifecycle === 'armed')
  } finally {
    bodyConnected = true; bodyMuted = false; setMode('reactive'); await stop()
  }
})
