import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { test, after } from 'node:test'
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'robot-status-live-'))
process.env.METAHUMAN_ROOT = root
globalThis.fetch = async () => { throw new Error('No external services in status tests') }
const { eventBus } = await import('../infrastructure/event-bus/client.js')
eventBus.disconnect()
const { readRobotStatusLive } = await import('./robot-status-live.js')
const { recordEnvironmentObservation, writeEnvironmentBridgeState, readEnvironmentBridgeState } = await import('../environment-interface/store.js')
const { getQueueManager } = await import('../queue/index.js')
const { openExecutionStore } = await import('../durable-execution/storage.js')
const { ExecutionCheckpointer } = await import('../durable-execution/checkpointer.js')
const { robotStatusNode } = await import('../nodes/robot-status/status.node.js')
const { environmentEventRequestNode } = await import('../nodes/environment/body-event.node.js')
const { saveRobotStatus, loadRobotStatus, projectRobotStatusContext } = await import('./robot-status.js')
const { environmentContextBuilderNode } = await import('../nodes/environment/context-builder.node.js')
const { handleEnvironmentBridgeTelemetry } = await import('../api/handlers/environment-bridge.js')
after(() => { eventBus.disconnect(); fs.rmSync(root, { recursive: true, force: true }) })

function observation(now = Date.now()) {
  const timestamp = new Date(now).toISOString()
  return { environmentId: 'robot', adapter: 'ainekio-gateway', sessionId: 'robot-session', timestamp,
    capabilities: { actions: ['move' as const, 'stop' as const], movement: true, visual: true },
    state: { body: { authenticated: true, robotId: 'p4', activeFace: 'curious', cameraReady: true },
      gateway: { robots: { p4: { epoch: 1, connection_state: 'online', body_command_sequence: 3,
        body_command_source: 'coordinator', active_walk_sequence: 3, camera_frames: { received: 20, counter: 1, age_ms: 50 },
        active_walk: { name: 'walk', speed: 40, forward: 60, turn: 20 } } } },
      activeMovementUpdates: { gatewayInstance: 'gateway' },
      recognition: { enabled: true, maxFrameAgeMs: 1000, reportedAt: timestamp, observationAgeMs: 50,
        processedFps: 4, freshFps: 3, receivedFrames: 20, errors: 0 },
      perception: { version: 1 as const, robotId: 'p4', epoch: 1, gatewayInstance: 'gateway', frameCounter: 1,
        timeBasis: 'gateway_receipt' as const, observedAt: new Date(now - 50).toISOString(), expiresAt: new Date(now + 950).toISOString(),
        backend: 'local', model: 'fixture', summary: 'A person', uncertainties: ['Identity is an estimate'],
        objects: [{ label: 'person', score: 0.9, box: { x: 0.2, y: 0.2, width: 0.3, height: 0.6 }, identity: { state: 'tracked' as const, trackId: 't1', personId: 'p1', name: 'Person One', faceAgeMs: 150 } }] } } }
}
function reset(value = observation()) {
  writeEnvironmentBridgeState({ enabled: true, updatedAt: value.timestamp, sessions: {}, feedback: [] })
  recordEnvironmentObservation(value)
  return value
}

test('a new body event uses shared status context without importing an older raw body event as current evidence', async () => {
  const current = reset()
  const username = 'body-event-status-user'
  const historicalEvent = { data: { kind: 'tipped' }, event_id: 'old-tip' }
  const historicalAt = '2026-10-14T01:00:00Z'
  saveRobotStatus(username, { situationalSummary: 'Earlier event', environmentDescription: '',
    currentGoal: '', currentIntent: '', userContext: '', uncertainties: [] }, {
    projection: { executionId: 'earlier-execution', effectId: 'earlier-status' },
    generatedAt: historicalAt,
    sourceUpdatedAt: { environment: historicalAt, telemetry: '', conversation: '', robotHistory: '', agency: '' },
    body: { sessionId: current.sessionId, environmentId: current.environmentId, connectionStatus: 'connected',
      observationAt: historicalAt, telemetryAt: '', battery: { voltage: null, observedAt: '' },
      motion: { available: true, activity: 'unknown', observedAt: historicalAt },
      state: { bodyEvent: historicalEvent, gateway: { robots: {} } }, telemetry: {}, capabilities: {} },
    lastAction: null, activeDesires: [],
  })
  const event = { data: { kind: 'wake', reason: 'boot' }, event_id: 'new-boot' }
  const before = loadRobotStatus(username)
  const jobs = getQueueManager().getAllTasks().length
  const turn = await environmentEventRequestNode.execute({}, {
    username,
    environmentObservation: { ...current, state: { ...current.state, bodyEvent: event } },
  } as any, {})
  const projectedSaved = projectRobotStatusContext(loadRobotStatus(username)) as any
  const live = await readRobotStatusLive(username, current.sessionId)
  assert.equal(turn.origin, 'body_event')
  assert.deepEqual(turn.bodyEvent, event)
  assert.equal(projectedSaved.projection.executionId, 'earlier-execution')
  assert.equal(projectedSaved.body.observationAt, historicalAt)
  assert.equal('state' in projectedSaved.body, false)
  assert.equal(live.sessionId, current.sessionId)
  assert.deepEqual(loadRobotStatus(username), before)
  assert.equal(getQueueManager().getAllTasks().length, jobs)
})

test('status ages observations and face evidence at read time without mutating history or admitting work', async () => {
  const now = Date.now(); reset(observation(now))
  const before = JSON.stringify(readEnvironmentBridgeState()); const jobs = getQueueManager().getAllTasks().length
  const fresh = await readRobotStatusLive('status-user', 'robot-session', now + 200)
  assert.equal(fresh.activeFace, 'curious')
  assert.equal(fresh.recognition.peopleCount, 1); assert.equal(fresh.recognition.status, 'fresh')
  assert.equal(fresh.recognition.people![0].identity!.faceAgeMs, 400)
  assert.equal(fresh.recognition.observationAgeMs, 250); assert.equal(fresh.camera.receivingFrames, true)
  assert.equal(fresh.recognition.freshResultsPerSecond, 3)
  const stale = await readRobotStatusLive('status-user', 'robot-session', now + 1100)
  assert.equal(stale.recognition.status, 'stale'); assert.equal(stale.recognition.people, null)
  assert.equal(stale.recognition.peopleCount, null, 'Stale is not a fresh zero-person observation')
  assert.equal(stale.camera.receivingFrames, false)
  assert.equal(JSON.stringify(readEnvironmentBridgeState()), before)
  assert.equal(getQueueManager().getAllTasks().length, jobs)
})

test('camera freshness follows newer matching recognition frames and ages after telemetry stops', async () => {
  const now = Date.now()
  const source = observation(now - 60_000)
  source.state.perception = { ...source.state.perception, frameCounter: 123,
    observedAt: new Date(now - 200).toISOString(), expiresAt: new Date(now + 800).toISOString() }
  function connectedSnapshot(value: ReturnType<typeof observation>) {
    reset(value)
    const state = readEnvironmentBridgeState()
    state.sessions[value.sessionId].lastSeenAt = new Date(now).toISOString()
    writeEnvironmentBridgeState(state)
  }
  connectedSnapshot(source)
  const before = JSON.stringify(readEnvironmentBridgeState())
  const fresh = await readRobotStatusLive('camera-user', 'robot-session', now)
  assert.equal(fresh.camera.receivingFrames, true)
  assert.equal(fresh.camera.lastFrameAgeMs, 200)
  assert.equal(fresh.camera.frameCounter, 123)
  const stale = await readRobotStatusLive('camera-user', 'robot-session', now + 2000)
  assert.equal(stale.camera.receivingFrames, false)
  assert.equal(stale.camera.lastFrameAgeMs, 2200)
  assert.equal(stale.camera.frameCounter, 123)
  assert.equal(stale.recognition.status, 'stale')
  assert.equal(JSON.stringify(readEnvironmentBridgeState()), before)
  for (const mismatch of [{ robotId: 'other' }, { epoch: 2 }, { gatewayInstance: 'old-gateway' }]) {
    connectedSnapshot({ ...source, state: { ...source.state, perception: { ...source.state.perception, ...mismatch } } })
    const result = await readRobotStatusLive('camera-user', 'robot-session', now)
    assert.equal(result.camera.receivingFrames, false)
    assert.equal(result.camera.lastFrameAgeMs, 60_050)
    assert.equal(result.camera.frameCounter, 1)
  }
  const latest = observation(now)
  latest.state.perception.observedAt = new Date(now - 500).toISOString()
  reset(latest)
  const delayed = await readRobotStatusLive('camera-user', 'robot-session', now)
  assert.equal(delayed.camera.lastFrameAgeMs, 50, 'Delayed recognition must not replace a newer camera receipt')
})

test('generic detections reach selected vision context through the same live recognition owner', async () => {
  const source = reset()
  const state = readEnvironmentBridgeState()
  const perception = state.sessions[source.sessionId].latestObservation!.state!.perception as any
  perception.objects.push({ label: 'keys', score: 0.84, box: { x: 0.3, y: 0.5, width: 0.04, height: 0.02 } })
  writeEnvironmentBridgeState(state)
  const result: any = await environmentContextBuilderNode.execute({ userInstruction: 'Find my keys',
    observation: source, sourceObservation: source, selectedTask: { program: null },
    routingAnalysis: { needsResponse: true, needsAction: false, taskContext: ['vision'], conversationContext: ['vision'] },
  }, { username: 'vision-user', sessionId: source.sessionId } as any, { purpose: 'conversation' })
  const environment = expandedMessage(result.message).currentEnvironment
  assert.equal(environment.state.perception, undefined)
  assert.equal(environment.recognition.objectCount, 2)
  assert.equal(environment.recognition.peopleCount, 1)
  assert.deepEqual(environment.recognition.objects[1], { label: 'keys', detectionConfidence: 0.84,
    box: { x: 0.3, y: 0.5, width: 0.04, height: 0.02 }, identity: null })
  assert.equal(environment.recognition.imageAssociation, 'no_image')
})

test('disabled, error, disconnected and replaced sessions do not expose current identity', async () => {
  const original = observation(); original.state.recognition.enabled = false; reset(original)
  assert.equal((await readRobotStatusLive('status-user', 'robot-session')).recognition.status, 'disabled')
  assert.equal((await readRobotStatusLive('status-user', 'robot-session')).recognition.people, null)
  assert.equal((await readRobotStatusLive('status-user', 'robot-session')).camera.receivingFrames, true, 'Recognition can be disabled while the camera still receives frames')
  const failed: any = observation(); failed.metadata = { recognitionFailure: { robotId: 'p4', epoch: 1, gatewayInstance: 'gateway', reason: 'Detector failed' } }; reset(failed)
  assert.equal((await readRobotStatusLive('status-user', 'robot-session')).recognition.status, 'error')
  assert.equal((await readRobotStatusLive('status-user', 'missing-session')).recognition.people, null)
  const state = readEnvironmentBridgeState(); state.sessions['robot-session'].status = 'disconnected'; writeEnvironmentBridgeState(state)
  assert.equal((await readRobotStatusLive('status-user', 'robot-session')).recognition.status, 'disconnected')
  const reconnected = observation(); reconnected.state.gateway.robots.p4.epoch = 2; reset(reconnected)
  assert.equal((await readRobotStatusLive('status-user', 'robot-session')).recognition.people, null)
})

test('gateway manual source and commanded steering never become measured motion or orientation', async () => {
  const source = observation(); source.state.gateway.robots.p4.body_command_source = 'manual'; reset(source)
  const live = await readRobotStatusLive('status-user', 'robot-session')
  assert.equal(live.control.lastBodyCommandSource, 'manual')
  assert.equal('manualTakeover' in live.control, false)
  assert.equal('source' in live.control, false)
  assert.equal(live.movement.commanded.turn, 20)
  assert.equal(live.movement.measuredPhysicalMotion.available, false)
  assert.equal(live.movement.physicalRestConfirmed, false)
  assert.equal(live.sensing.orientation.available, false)
})

test('a completed manual command remains historical source evidence rather than an active takeover', async () => {
  const source = observation()
  const robot = source.state.gateway.robots.p4 as Record<string, any>
  robot.body_command_source = 'manual'
  robot.active_walk = null
  robot.active_walk_sequence = null
  robot.last_terminal = { t: 'done', seq: robot.body_command_sequence }
  reset(source)
  const before = JSON.stringify(readEnvironmentBridgeState())
  const jobs = getQueueManager().getAllTasks().length
  for (const now of [Date.now(), Date.now() + 1000]) {
    const live = await readRobotStatusLive('manual-completion-user', source.sessionId, now)
    assert.deepEqual(live.control, { lastBodyCommandSource: 'manual', gatewayCommandSequence: 3,
      lastCoordinatorLease: null, observedAt: source.timestamp })
    assert.equal(live.movement.activeWalkSequence, null)
    assert.deepEqual(live.executions, [])
  }
  assert.equal(JSON.stringify(readEnvironmentBridgeState()), before)
  assert.equal(getQueueManager().getAllTasks().length, jobs)
})

test('last command provenance remains separate from queued, active and completed Coordinator ownership', async () => {
  const source = observation()
  source.state.gateway.robots.p4.body_command_source = 'manual'
  reset(source)
  const username = 'coordinator-control-user'
  const manager = getQueueManager()
  const work = manager.enqueue({ type: 'environment_command', handler: 'environment.command', username,
    input: { id: randomUUID(), type: 'requestMotion', description: 'stand', sessionId: source.sessionId } })
  const queued = await readRobotStatusLive(username, source.sessionId)
  assert.equal(queued.control.lastBodyCommandSource, 'manual')
  assert.equal(queued.control.lastCoordinatorLease, null, 'Queued work has not acquired the body')
  assert.ok(manager.claim(work.id))
  try {
    const active = await readRobotStatusLive(username, source.sessionId)
    assert.equal(active.control.lastBodyCommandSource, 'manual', 'The recorded source does not infer the current command owner')
    assert.deepEqual(active.control.lastCoordinatorLease, work.bodyLease)
    assert.equal('manualTakeover' in active.control, false)
    const receipt = { actionId: work.input.id, type: 'completed', message: 'done' }
    manager.complete(work.id, true, { feedback: receipt })
    const completed = await readRobotStatusLive(username, source.sessionId)
    assert.equal(completed.control.lastBodyCommandSource, 'manual')
    assert.equal(completed.control.lastCoordinatorLease, null)
    assert.deepEqual(manager.getHistory().find(task => task.id === work.id)?.result?.feedback, receipt)
  } finally { manager.complete(work.id, true, { fixture: true }) }
})

test('unreported command provenance remains unknown', async () => {
  const source = observation()
  delete (source.state.gateway.robots.p4 as Record<string, any>).body_command_source
  reset(source)
  for (const sessionId of [source.sessionId, 'missing-session']) {
    const live = await readRobotStatusLive('unknown-control-user', sessionId)
    assert.equal(live.control.lastBodyCommandSource, null)
    assert.equal('manualTakeover' in live.control, false)
    assert.equal('source' in live.control, false)
  }
})

test('status preserves movement limits without treating an objective as an action stopping condition', async () => {
  const source = reset()
  const manager = getQueueManager()
  for (const [index, parameters] of [{}, { continuous: false, units: 3, durationMs: 2000 }].entries()) {
    const username = `movement-contract-${index}`
    const store = openExecutionStore(username)
    const definition = { graphId: 'movement-status', graphHash: 'h', runtimeVersion: 'v', checkpointSchemaVersion: 1, nodeVersions: {} }
    const execution = store.create(username, definition)
    const lease = store.claim(execution.executionId, definition)
    const action = { id: randomUUID(), type: 'move', gait: 'crawl', direction: 'forward', sessionId: source.sessionId, ...parameters }
    const program = { steps: [{ kind: 'action', action }, { kind: 'action', action: { type: 'captureImage' } }] }
    const work = manager.enqueue({ type: 'environment_command', handler: 'environment.command', username, input: action,
      durable: { executionId: execution.executionId, effectId: `movement-${index}`, recovery: 'reconcile' } })
    assert.ok(manager.claim(work.id))
    try {
      const saver = new ExecutionCheckpointer(store, lease)
      await saver.put({ configurable: { thread_id: execution.executionId } }, {
        v: 4, id: randomUUID(), ts: new Date().toISOString(), channel_versions: {}, versions_seen: {},
        channel_values: { contextSnapshot: { activeTaskSessionId: source.sessionId, activeProgram: program },
          nodeEntries: [['step', { definition: { type: 'environment_active_task_step' }, endTime: Date.now(),
            outputs: { state: { stepIndex: 0, action, motionId: action.id, evidence: [] } } }]],
          executionTransition: { transitionId: `movement-status-${index}`, task: {
            executionId: execution.executionId, objectiveId: randomUUID(), objective: 'Photograph beneath the desk',
            completionCriteria: 'A fresh image of the area beneath the desk is retained', instruction: 'Look beneath the desk', source: 'autonomy',
            decision: { outcome: 'act', reason: 'selected plan', objectiveComplete: false }, selectedAction: null,
            actionId: action.id, actionStatus: 'active', feedback: null, baselineFrame: null, updatedAt: new Date().toISOString(),
          }, dispatches: [{ effectId: `movement-${index}`, kind: 'coordinator_work', actionId: action.id,
            payload: { type: 'environment_command', input: action } }] } },
      }, { source: 'loop', step: 0, parents: {} })
      const output = await robotStatusNode.execute({}, { username, environmentObservation: source } as any, {})
      const live = output.context.live.executions.find((item: any) => item.executionId === execution.executionId)
      assert.equal(live.completionCriteria, 'A fresh image of the area beneath the desk is retained')
      assert.equal(live.behavior.kind, 'action')
      assert.equal(live.behavior.completionCriteria, null, 'A task goal is not a movement condition')
      for (const key of ['continuous', 'units', 'durationMs']) {
        assert.equal(live.behavior.commanded[key], (parameters as any)[key])
        assert.equal(live.commands[0].commanded[key], (parameters as any)[key])
      }
      assert.equal(live.commands[0].workState, 'leased')
      assert.equal(live.commands[0].startedAt, work.startedAt)
    } finally { manager.complete(work.id, true, { fixture: true }); store.release(lease); store.close() }
  }
})

test('checkpoint behavior and correlated termination survive expiry of candidate window', async () => {
  const now = Date.now(); reset(observation(now))
  const username = 'behavior-user'; const store = openExecutionStore(username)
  const definition = { graphId: 'fixture', graphHash: 'h', runtimeVersion: 'v', checkpointSchemaVersion: 1, nodeVersions: {} }
  const execution = store.create(username, definition); const lease = store.claim(execution.executionId, definition)
  const saver = new ExecutionCheckpointer(store, lease)
  const active = { stepIndex: 0, updateRevision: 1, evidence: [], motionId: 'walk-1', action: { type: 'move', forward: 60, turn: 20 },
    personLoss: { startedAt: now, expiresAt: now + 3000, reason: 'absent', consecutive: 3, candidateFrame: 'frame-3', lastExpiresAt: now + 900 } }
  const task = { executionId: execution.executionId, objectiveId: 'objective', objective: 'Track a candidate', completionCriteria: 'Until cancelled', instruction: 'track', source: 'environment',
    decision: { outcome: 'act', reason: 'request', objectiveComplete: false }, selectedAction: null,
    actionId: 'walk-1', actionStatus: 'outcome_unknown', feedback: null, baselineFrame: null, updatedAt: new Date(now).toISOString(),
    personResume: { sessionId: 'robot-session', candidateFrame: 'frame-3', windowExpiresAt: new Date(now + 3000).toISOString(), terminationConfirmed: false } }
  try {
    await saver.put({ configurable: { thread_id: execution.executionId } }, { v: 4, id: randomUUID(), ts: new Date(now).toISOString(),
      channel_values: { contextSnapshot: { activeTaskSessionId: 'robot-session', activeProgram: { steps: [{ kind: 'behavior', target: 'candidate person', completionCriteria: 'The selected target is centered' }] } },
        nodeEntries: [['step', { definition: { type: 'environment_active_task_step' }, endTime: now, outputs: { state: active } }]],
        executionTransition: { transitionId: 'status-fixture', task, dispatches: [{ effectId: 'move-effect', kind: 'coordinator_work', actionId: 'walk-1',
          payload: { type: 'environment_command', input: { id: 'walk-1', type: 'move', sessionId: 'robot-session', forward: 60, turn: 20 } } }] } },
      channel_versions: {}, versions_seen: {} }, { source: 'loop', step: 0, parents: {} })
    store.deliverEvent(execution.executionId, { eventId: 'unknown', actionId: 'walk-1', kind: 'physical_result', payload: { feedback: { type: 'outcome_unknown', actionId: 'walk-1' } } })
    store.deliverEvent(execution.executionId, { eventId: 'unrelated-stop', actionId: 'other-action', kind: 'physical_result', payload: { feedback: { type: 'cancelled', actionId: 'other-action' } } })
    let live = await readRobotStatusLive(username, 'robot-session', now + 300)
    assert.equal(live.executions[0].behavior?.target, 'candidate person')
    assert.equal(live.executions[0].behavior?.completionCriteria, 'The selected target is centered')
    assert.equal(live.executions[0].completionCriteria, 'Until cancelled')
    assert.equal(live.executions[0].behavior?.tracking, 'awaiting_operator_confirmation')
    assert.equal(live.executions[0].commands[0].termination, 'unknown')
    live = await readRobotStatusLive(username, 'robot-session', now + 3100)
    assert.equal(live.executions[0].behavior?.tracking, 'observation_window_expired')
    assert.deepEqual(live.executions[0].unresolvedActionIds, ['walk-1'])
    store.deliverEvent(execution.executionId, { eventId: 'session-ended', actionId: 'walk-1', kind: 'physical_result',
      payload: { feedback: { type: 'outcome_unknown', actionId: 'walk-1', data: { executionEnded: true } } } })
    live = await readRobotStatusLive(username, 'robot-session', now + 3150)
    assert.equal(live.executions[0].commands[0].termination, 'session_ended')
    assert.equal(live.executions[0].commands[0].receipt?.type, 'outcome_unknown')
    assert.deepEqual(live.executions[0].unresolvedActionIds, [])
    assert.equal(live.movement.physicalRestConfirmed, false)
    store.deliverEvent(execution.executionId, { eventId: 'walk-terminal', actionId: 'walk-1', kind: 'physical_result', payload: { feedback: { type: 'cancelled', actionId: 'walk-1' } } })
    live = await readRobotStatusLive(username, 'robot-session', now + 3200)
    assert.equal(live.executions[0].commands[0].termination, 'terminal_receipt')
    assert.deepEqual(live.executions[0].unresolvedActionIds, [])
    assert.equal(live.movement.physicalRestConfirmed, false)
    store.settle(lease, 'failed')
    const decode = store.decodeDocument.bind(store)
    store.decodeDocument = () => { throw new Error('Terminal behavior must not reconstruct any graph checkpoint') }
    assert.equal(await saver.activeBehaviorSnapshot('robot-session'), null)
    store.decodeDocument = decode
    live = await readRobotStatusLive(username, 'robot-session', now + 3300)
    assert.deepEqual(live.executions, [], 'A settled execution is not current work')
    assert.equal(store.task(execution.executionId)?.objective, task.objective, 'Historical task remains available by identity')
    assert.ok(store.events(execution.executionId).some(event => event.eventId === 'walk-terminal'), 'The correlated receipt remains preserved')
  } finally { store.release(lease); store.close() }
})

test('active behavior projection reads selected checkpoint fields without loading unrelated graph payloads', async () => {
  const username = 'narrow-status-user'; const store = openExecutionStore(username)
  const definition = { graphId: 'fixture', graphHash: 'h', runtimeVersion: 'v', checkpointSchemaVersion: 1, nodeVersions: {} }
  const execution = store.create(username, definition); const lease = store.claim(execution.executionId, definition)
  const saver = new ExecutionCheckpointer(store, lease)
  const now = Date.now()
  const program = { steps: [{ kind: 'action', action: { type: 'requestMotion', description: 'bow' } }] }
  const state = { stepIndex: 0, evidence: [], updateRevision: 0, motionId: 'bow', done: undefined }
  const unrelated = 'full unrelated model context '.repeat(10_000)
  try {
    for (const [namespace, context, entries] of [
      ['', { userMessage: 'Please bow', unrelated }, [['task-model', { outputs: { unrelated } }]]],
      ['active', { activeTaskSessionId: 'robot-session', activeProgram: program, unrelated }, [
        ['wait', { definition: { type: 'environment_active_task_wait' }, endTime: now, outputs: { state } }],
      ]],
      ['other-body', { activeTaskSessionId: 'other-body', activeProgram: program }, [['other-model', { outputs: { unrelated } }]]],
    ] as const) {
      await saver.put({ configurable: { thread_id: execution.executionId, checkpoint_ns: namespace } }, {
        v: 4, id: randomUUID(), ts: new Date(now).toISOString(), channel_values: { contextSnapshot: context, nodeEntries: entries },
        channel_versions: {}, versions_seen: {},
      }, { source: 'loop', step: 0, parents: {} })
    }
    const decode = store.codec.decode.bind(store.codec)
    store.codec.decode = value => {
      const result = decode(value)
      assert.notEqual(result, unrelated, 'Status must not deserialize unrelated graph context')
      return result
    }
    const saved = await saver.activeBehaviorSnapshot('robot-session')
    assert.deepEqual(saved?.program, program)
    assert.deepEqual(saved?.state, state, 'LangGraph undefined values retain their native meaning')
    assert.equal(await saver.activeBehaviorSnapshot('missing-body'), null)
  } finally { store.release(lease); store.close() }
})

test('Robot Status works before a semantic summary exists; task and conversation receive current facts', async t => {
  const now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const source = reset(observation(now))
  const context: any = { username: 'new-status-user', sessionId: source.sessionId }
  const status: any = await robotStatusNode.execute({}, context, {})
  assert.equal(status.found, false); assert.equal(status.context.live.recognition.peopleCount, 1)
  for (const purpose of ['task', 'conversation']) {
    const result: any = await environmentContextBuilderNode.execute({ userInstruction: 'What is visible?', observation: source, sourceObservation: source,
      robotStatus: status.context, selectedTask: { program: null, taskDecision: null },
      routingAnalysis: { needsResponse: true, needsAction: false, taskContext: ['robotStatus'], conversationContext: ['robotStatus'] } }, context, { purpose })
    const message = JSON.parse(result.message)
    assert.equal(message.robotStatus.live.recognition.peopleCount, 1)
    assert.equal(message.robotStatus.live.control.lastBodyCommandSource, 'coordinator')
    assert.equal('manualTakeover' in message.robotStatus.live.control, false)
    assert.ok(!result.message.includes('data:image'))
  }
})

// Model context can reference an earlier identical object with a JSON Pointer.
function expandedMessage(message: string): any {
  const root = JSON.parse(message)
  function expand(value: any): any {
    if (!value || typeof value !== 'object') return value
    if (typeof value.$ref === 'string') return expand(value.$ref.slice(2).split('/').reduce(
      (node: any, key: string) => node[key.replace(/~1/g, '/').replace(/~0/g, '~')], root))
    return Array.isArray(value) ? value.map(expand) : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item)]))
  }
  return expand(root)
}

test('vision task and conversation carry named-person evidence alongside the exact image without extra work', async () => {
  const source = reset()
  const frame = { id: 'camera-1', timestamp: source.timestamp, source: 'robot-camera',
    metadata: { robotId: 'p4', gatewayInstance: 'gateway', epoch: 1, counter: 1 } }
  const image = { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,fixture' } }
  const jobs = getQueueManager().getAllTasks().length
  const before = JSON.stringify(readEnvironmentBridgeState())
  for (const purpose of ['task', 'conversation']) {
    const result: any = await environmentContextBuilderNode.execute({
      userInstruction: 'What do you see?', observation: source, sourceObservation: source,
      frames: [frame], images: [image], selectedTask: { program: null, taskDecision: null },
      routingAnalysis: { needsResponse: true, needsAction: false, taskContext: ['vision'], conversationContext: ['vision'] },
    }, { username: 'vision-user', sessionId: source.sessionId } as any, { purpose })
    const evidence = expandedMessage(result.message).currentEnvironment.recognition
    assert.equal(evidence.people[0].identity.name, 'Person One')
    assert.equal(evidence.people[0].identity.state, 'tracked')
    assert.equal(evidence.people[0].identity.personId, 'p1')
    assert.deepEqual(evidence.people[0].box, source.state.perception.objects[0].box)
    assert.equal(evidence.people[0].detectionConfidence, 0.9)
    assert.ok(evidence.people[0].identity.faceAgeMs >= 200)
    assert.equal(evidence.identityVerification, 'estimates_only')
    assert.deepEqual(evidence.matchingVisualFrameIds, ['camera-1'])
    assert.equal(evidence.imageAssociation, 'exact_frame')
    assert.ok(result.messages[1].content.some((part: any) => part.image_url?.url === image.image_url.url))
    assert.ok(result.messages[1].content[0].text.includes('Person One'))
  }
  assert.equal(JSON.stringify(readEnvironmentBridgeState()), before)
  assert.equal(getQueueManager().getAllTasks().length, jobs)
})

test('existing bridge telemetry supplies face-match and unknown people to vision context without exporting enrollment data', async () => {
  const source = reset()
  const token = process.env.MH_ENVIRONMENT_BRIDGE_TOKEN
  process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = 'person-context-fixture'
  try {
    const perception = { ...source.state.perception, frameCounter: 2, objects: [
      { label: 'person', score: 0.96, box: { x: 0.1, y: 0.1, width: 0.2, height: 0.7 },
        identity: { state: 'face_match', trackId: 'track-a', personId: 'saved-person-a', name: 'Person Two', faceAgeMs: 0, similarity: 0.82 } },
      { label: 'person', score: 0.91, box: { x: 0.6, y: 0.1, width: 0.2, height: 0.7 },
        identity: { state: 'unknown', trackId: 'track-b' } },
    ] }
    const response: any = await handleEnvironmentBridgeTelemetry({
      path: '/api/environment-bridge/telemetry', method: 'POST',
      user: { userId: 'fixture', username: 'fixture', role: 'guest', isAuthenticated: false },
      headers: { authorization: 'Bearer person-context-fixture' }, body: { sessionId: source.sessionId, perception },
    } as any)
    assert.equal(response.status, 200)
    assert.equal(response.data.perceptionAccepted, true)
    const result: any = await environmentContextBuilderNode.execute({ userInstruction: 'What do you see?',
      observation: source, sourceObservation: source, selectedTask: { program: null },
      routingAnalysis: { needsResponse: true, needsAction: false, taskContext: ['vision'], conversationContext: ['vision'] },
    }, { username: 'vision-user', sessionId: source.sessionId } as any, { purpose: 'conversation' })
    const evidence = expandedMessage(result.message).currentEnvironment.recognition
    assert.equal(evidence.peopleCount, 2)
    assert.equal(evidence.people[0].identity.name, 'Person Two', 'Read the accepted telemetry, not the old observation input')
    assert.equal(evidence.people[0].identity.similarity, 0.82)
    assert.equal(evidence.people[0].identity.state, 'face_match')
    assert.deepEqual(evidence.people[1].identity, { trackId: 'track-b', state: 'unknown' })
    assert.equal(evidence.imageAssociation, 'no_image')
    assert.equal(expandedMessage(result.message).currentEnvironment.state.perception, undefined)
    assert.ok(!result.message.includes('Person One'))
    assert.ok(!result.message.includes('embedding'))
  } finally { if (token === undefined) delete process.env.MH_ENVIRONMENT_BRIDGE_TOKEN; else process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = token }
})

test('returned capture uses current identity evidence, never names an unrelated image or revives a stale match', async () => {
  const source = reset()
  const frame = { id: 'returned-2', timestamp: source.timestamp, source: 'robot-camera',
    metadata: { robotId: 'p4', gatewayInstance: 'gateway', epoch: 1, counter: 2 } }
  const image = { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,returned' } }
  const inputs = { userInstruction: 'What do you see?', observation: source, sourceObservation: source,
    resultFrames: [frame], resultImages: [image], taskResult: { done: true },
    selectedTask: { program: null, taskDecision: null },
    routingAnalysis: { needsResponse: true, needsAction: false, taskContext: [], conversationContext: [] } }
  const run = async () => environmentContextBuilderNode.execute(inputs,
    { username: 'vision-user', sessionId: source.sessionId } as any, { purpose: 'conversation' }) as Promise<any>
  let result = await run()
  let recognition = expandedMessage(result.message).currentEnvironment.recognition
  assert.equal(recognition.people[0].identity.name, 'Person One')
  assert.equal(recognition.imageAssociation, 'different_frame')
  assert.deepEqual(recognition.matchingVisualFrameIds, [])
  assert.equal(result.messages[1].content[1].image_url.url, image.image_url.url)
  for (const key of ['epoch', 'counter', 'gatewayInstance', 'robotId'] as const) {
    const { buildEnvironmentSelectorEnvelope } = await import('../environment-interface/task-selection.js')
    const matched = { ...frame, metadata: { robotId: 'p4', gatewayInstance: 'gateway', epoch: 1, counter: 1, [key]: 'other' } }
    const envelope = JSON.parse(buildEnvironmentSelectorEnvelope({ instruction: '', observation: source,
      visualFrames: [matched], recognition }))
    assert.deepEqual(envelope.currentEnvironment.recognition.matchingVisualFrameIds, [])
  }
  const expired = observation(Date.now() - 2000); reset(expired)
  result = await run()
  recognition = expandedMessage(result.message).currentEnvironment.recognition
  assert.equal(recognition.people, null)
  assert.equal(recognition.peopleCount, null)
  assert.ok(!JSON.stringify(recognition).includes('Person One'))
  source.state.recognition.enabled = false; reset(source)
  recognition = expandedMessage((await run()).message).currentEnvironment.recognition
  assert.equal(recognition.status, 'disabled')
  assert.equal(recognition.people, null)
})

test('authenticated perception telemetry retains measured rate without new work or accepting stale metrics', async () => {
  const now = Date.now(); const source = reset(observation(now))
  const token = process.env.MH_ENVIRONMENT_BRIDGE_TOKEN; process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = 'status-fixture'
  const before = getQueueManager().getAllTasks().length
  const request: any = { path: '/api/environment-bridge/telemetry', method: 'POST',
    user: { userId: 'fixture', username: 'fixture', role: 'guest', isAuthenticated: false }, headers: { authorization: 'Bearer status-fixture' },
    body: { sessionId: source.sessionId, perception: { ...source.state.perception, frameCounter: 2 },
      recognitionReportedAt: new Date(now + 1).toISOString(), recognitionProcessing: { freshFps: 2.5, processedFps: 3, observationAgeMs: 50, arbitraryPayload: 'excluded' } } }
  try {
    assert.equal((await handleEnvironmentBridgeTelemetry(request)).status, 200)
    const live = await readRobotStatusLive('status-user', 'robot-session', now + 200)
    assert.equal(live.recognition.freshResultsPerSecond, 2.5)
    assert.equal(live.camera.lastFrameAgeMs, 250)
    request.body.recognitionProcessing.freshFps = 999
    assert.equal((await handleEnvironmentBridgeTelemetry(request) as any).data.perceptionAccepted, false)
    assert.equal((await readRobotStatusLive('status-user', 'robot-session', now + 200)).recognition.freshResultsPerSecond, 2.5)
    assert.equal(getQueueManager().getAllTasks().length, before)
  } finally { if (token === undefined) delete process.env.MH_ENVIRONMENT_BRIDGE_TOKEN; else process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = token }
})

test('actual active behavior graph exposes its current checkpoint through Robot Status', async () => {
  await import('../index.js')
  const { runDurableGraph, withGraphWork } = await import('../durable-execution/runtime.js')
  const { validateSvelteFlowGraph } = await import('../graph/cognitive-graph-schema.js')
  const graph = validateSvelteFlowGraph(JSON.parse(fs.readFileSync(new URL('../../../../etc/cognitive-graphs/robot-active-task-mode.json', import.meta.url), 'utf8')))
  const observed = observation()
  const source = { ...observed, state: { ...observed.state, locomotionMeasurement: {
    camera: { available: true, source: 'camera-frame', robotId: 'p4', referenceId: 'gateway', frameId: 'frame-1',
      observedAt: observed.timestamp, expiresAt: new Date(Date.parse(observed.timestamp) + 10_000).toISOString() },
  } } }
  reset(source)
  const manager = getQueueManager(); const username = 'actual-behavior'
  const work = manager.enqueue({ type: 'generic', username, handler: 'graph.resume', input: {} })
  const { subscribeEnvironmentActions, dispatchEnvironmentVisualReads, recordEnvironmentVisualReadResult } = await import('../environment-interface/store.js')
  const { deliverDurableWorkReceipt } = await import('../durable-execution/work-results.js')
  const unsubscribe = subscribeEnvironmentActions(source.sessionId, () => {})
  const context = {
    username, userId: username, sessionId: source.sessionId, environment: 'server', activeTaskSessionId: source.sessionId,
    activeProgram: { steps: [{ kind: 'behavior', target: 'current candidate person', completionCriteria: 'Until cancelled',
      motion: { type: 'move', continuous: true, direction: 'forward', speed: 40,
        locomotionGoal: { kind: 'visual', target: 'current candidate person', completionCriteria: 'Until cancelled' } },
      candidateLabels: ['person'], identifyEveryFrames: 100, steering: null }] },
    activeTaskDecision: { outcome: 'act', objective: 'Observe candidate', reason: 'Directly selected fixture', objectiveComplete: false,
      completionCriteria: 'Until cancelled', requiredCompletionBasis: 'visual_observation' },
  }
  let result = await withGraphWork(work, () => {}, () => runDurableGraph({ graph, context }), async input => manager.enqueue(input))
  assert.equal(result.status, 'waiting', result.error?.stack)
  const [depthRequest] = dispatchEnvironmentVisualReads(source.sessionId)
  if (depthRequest) {
    assert.equal(depthRequest.operation, 'depthDemand')
    recordEnvironmentVisualReadResult({
      ...depthRequest,
      vision: {
        enabled: true,
        locomotionMeasurement: {
          ...source.state.locomotionMeasurement,
          position: { available: true, observedAt: observed.timestamp, xMetres: 0, yMetres: 0 },
        },
      },
    })
    const depthTask = manager.getTask(String(depthRequest.requestId))
    if (depthTask) await deliverDurableWorkReceipt(depthTask, manager)
    result = await withGraphWork(work, () => {}, () => runDurableGraph({ graph, executionId: result.executionId, context }), async input => manager.enqueue(input))
  }
  unsubscribe()
  assert.equal(result.status, 'waiting', result.error?.stack)
  const live = await readRobotStatusLive(username, source.sessionId)
  const active = live.executions.find(item => item.executionId === result.executionId)!
  assert.equal(active.behavior?.target, 'current candidate person')
  assert.equal(active.behavior?.stepIndex, 0)
  assert.ok(active.unresolvedActionIds.length > 0)
  assert.equal(live.movement.physicalRestConfirmed, false)
})


test('timestamped IMU telemetry updates Robot Status without camera changes or cognitive work', async () => {
  const now = Date.now()
  reset(observation(now))
  const { recordEnvironmentRobotStatus } = await import('../environment-interface/store.js')
  const beforeJobs = getQueueManager().getAllTasks().length
  const imu = { available: true, fresh: true, calibration_applied: true, boot_id: 77,
    timestamp_us: 123000, age_us: 2000, received_at: new Date(now).toISOString(), frame: 'body_nominal',
    orientation_wxyz: [1, 0, 0, 0], angular_rate_rad_s: [1, 2, 3], acceleration_m_s2: [0, 0, 9.80665] }
  recordEnvironmentRobotStatus('robot-session', { robot_id: 'p4', epoch: 1, imu })
  const live = await readRobotStatusLive('status-user', 'robot-session', now + 100)
  assert.equal(live.sensing.orientation.available, true)
  assert.equal(live.sensing.imu.ageMs, 102)
  assert.deepEqual(live.sensing.imu.angularRateRadS, [1, 2, 3])
  recordEnvironmentRobotStatus('robot-session', { robot_id: 'other', epoch: 1, imu: { ...imu, angular_rate_rad_s: [9, 9, 9] } })
  recordEnvironmentRobotStatus('robot-session', { robot_id: 'p4', epoch: 2, imu: { ...imu, angular_rate_rad_s: [9, 9, 9] } })
  assert.deepEqual((await readRobotStatusLive('status-user', 'robot-session')).sensing.imu.angularRateRadS, [1, 2, 3])
  assert.equal(getQueueManager().getAllTasks().length, beforeJobs)
})


test('motor output context distinguishes driver readiness from enabled servo PWM without changing raw telemetry', async () => {
  const now = Date.now()
  const { recordEnvironmentRobotStatus } = await import('../environment-interface/store.js')
  const jobs = getQueueManager().getAllTasks().length
  const timestamp = new Date(now - 500).toISOString()
  for (const [ready, enabled] of [[true, false], [true, true], [false, false], [true, null]] as const) {
    reset(observation(now))
    const fault = ready ? 0 : 1
    recordEnvironmentRobotStatus('robot-session', { robot_id: 'p4', epoch: 1, status_received_at: timestamp,
      output_ready: ready, ...(enabled === null ? {} : { output_armed: enabled }), output_fault: fault })
    const raw = readEnvironmentBridgeState()
    const projected = (await readRobotStatusLive('status-user', 'robot-session', now)).movement.motorOutput
    assert.deepEqual(projected, { output_ready: ready, servoPwmOutputEnabled: enabled, output_fault: fault, timestamp })
    assert.equal('output_armed' in projected!, false, 'The model projection replaces the raw hardware key')
    assert.deepEqual(readEnvironmentBridgeState(), raw, 'Reading context preserves the original hardware evidence')
  }
  assert.equal(getQueueManager().getAllTasks().length, jobs)
})

test('motor telemetry remains attributed evidence through faults, recovery and missing status without admitting work', async () => {
  const now = Date.now()
  reset(observation(now))
  const { recordEnvironmentRobotStatus } = await import('../environment-interface/store.js')
  const jobs = getQueueManager().getAllTasks().length
  assert.equal((await readRobotStatusLive('status-user', 'robot-session', now)).movement.motorOutput, null)
  const timestamp = new Date(now - 500).toISOString()
  recordEnvironmentRobotStatus('robot-session', { robot_id: 'p4', epoch: 1, status_received_at: timestamp,
    output_ready: false, output_armed: false, output_fault: 1 })
  const fault = await readRobotStatusLive('status-user', 'robot-session', now)
  assert.deepEqual(fault.movement.motorOutput, { output_ready: false, servoPwmOutputEnabled: false, output_fault: 1, timestamp })
  assert.equal(fault.movement.measuredPhysicalMotion.available, false)
  recordEnvironmentRobotStatus('robot-session', { robot_id: 'other', epoch: 1, output_fault: 2 })
  assert.equal((await readRobotStatusLive('status-user', 'robot-session', now)).movement.motorOutput?.output_fault, 1)
  const recoveredAt = new Date(now).toISOString()
  recordEnvironmentRobotStatus('robot-session', { robot_id: 'p4', epoch: 1, status_received_at: recoveredAt,
    output_ready: true, output_armed: true, output_fault: 0 })
  assert.deepEqual((await readRobotStatusLive('status-user', 'robot-session', now)).movement.motorOutput,
    { output_ready: true, servoPwmOutputEnabled: true, output_fault: 0, timestamp: recoveredAt })
  assert.equal((await readRobotStatusLive('status-user', 'missing-session', now)).movement.motorOutput, null)
  assert.equal(getQueueManager().getAllTasks().length, jobs)
})

test('periodic status API retains motor and power evidence without refreshing it on IMU-only updates', async () => {
  const now = Date.now(); const source = reset(observation(now))
  const previousToken = process.env.MH_ENVIRONMENT_BRIDGE_TOKEN
  process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = 'status-evidence-fixture'
  const measuredAt = new Date(now - 500).toISOString()
  const jobs = getQueueManager().getAllTasks().length
  const request: any = { method: 'POST', headers: { authorization: 'Bearer status-evidence-fixture' },
    body: { sessionId: source.sessionId, robotStatus: { robot_id: 'p4', epoch: 1,
      status_received_at: measuredAt, timestamp: measuredAt, vbat: 0,
      output_ready: false, output_armed: false, output_fault: 1, power_monitor_ready: false } } }
  try {
    assert.equal((await handleEnvironmentBridgeTelemetry(request)).status, 200)
    const fault = await readRobotStatusLive('status-user', source.sessionId, now)
    assert.deepEqual(fault.movement.motorOutput, { output_ready: false, servoPwmOutputEnabled: false, output_fault: 1, timestamp: measuredAt })
    assert.deepEqual(fault.power, { voltage: 0, monitorReady: false, observedAt: measuredAt })
    request.body.robotStatus = { robot_id: 'p4', epoch: 1, timestamp: new Date(now).toISOString(), imu: { available: true } }
    assert.equal((await handleEnvironmentBridgeTelemetry(request)).status, 200)
    const imuOnly = await readRobotStatusLive('status-user', source.sessionId, now)
    assert.deepEqual(imuOnly.movement.motorOutput, fault.movement.motorOutput)
    assert.deepEqual(imuOnly.power, fault.power)
    request.body.robotStatus = { robot_id: 'p4', epoch: 1, status_received_at: new Date(now).toISOString(),
      vbat: 7.4, power_monitor_ready: true, output_ready: true, output_armed: true, output_fault: 0 }
    assert.equal((await handleEnvironmentBridgeTelemetry(request)).status, 200)
    const recovered = await readRobotStatusLive('status-user', source.sessionId, now)
    assert.equal(recovered.movement.motorOutput?.output_fault, 0)
    assert.deepEqual(recovered.power, { voltage: 7.4, monitorReady: true, observedAt: new Date(now).toISOString() })
    assert.equal(getQueueManager().getAllTasks().length, jobs)
  } finally {
    if (previousToken === undefined) delete process.env.MH_ENVIRONMENT_BRIDGE_TOKEN
    else process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = previousToken
  }
})

test('status stays stale (not unavailable) across non-visual observations and accounts for slow frame cadence', async () => {
  const base = Date.now()
  const initial = observation(base)
  initial.state.gateway.robots.p4.camera_frames = { received: 20, counter: 1, age_ms: 18_400 }
  initial.state.recognition = {
    enabled: true, maxFrameAgeMs: 1000, reportedAt: new Date(base).toISOString(),
    observationAgeMs: 500, processedFps: 0.59, freshFps: 0.4, receivedFrames: 20, processedFrames: 20, errors: 0,
  } as any
  initial.state.perception = {
    ...initial.state.perception,
    frameCounter: 77,
    observedAt: new Date(base - 1300).toISOString(),
    expiresAt: new Date(base - 300).toISOString(),
  }
  reset(initial)
  // Simulate a subsequent non-visual observation (e.g. expression command receipt) after perception expired
  recordEnvironmentObservation({
    ...initial,
    timestamp: new Date(base).toISOString(),
    state: {
      body: initial.state.body,
      gateway: { robots: { p4: { ...initial.state.gateway.robots.p4, camera_frames: { received: 20, counter: 1, age_ms: 18_400 } } } },
      activeMovementUpdates: initial.state.activeMovementUpdates,
      recognition: initial.state.recognition,
    },
  })

  const statusDuringGap = await readRobotStatusLive('status-user', 'robot-session', base)
  assert.equal(statusDuringGap.recognition.status, 'stale', 'expired same-epoch perception must report stale, not unavailable')
  assert.equal(statusDuringGap.camera.lastFrameAgeMs, 1300)
  assert.equal(statusDuringGap.camera.frameCounter, 77)
  assert.equal(statusDuringGap.camera.receivingFrames, true, '1.3s gap under ~0.59 processedFps cadence is still actively receiving')

  const stalled = await readRobotStatusLive('status-user', 'robot-session', base + 4000)
  assert.equal(stalled.recognition.status, 'stale')
  assert.equal(stalled.camera.receivingFrames, false, 'stalling well past frame cadence must report receivingFrames: false')
})

test('model context projection omits hardcoded always-false sensor placeholders while preserving live diagnostics', async () => {
  const now = Date.now()
  const source = reset(observation(now))
  const { recordEnvironmentRobotStatus } = await import('../environment-interface/store.js')
  recordEnvironmentRobotStatus(source.sessionId, {
    robot_id: 'p4',
    epoch: 1,
    imu: {
      available: true,
      fresh: true,
      calibration_applied: true,
      timestamp_us: 1000,
      age_us: 100,
      received_at: new Date(now).toISOString(),
      frame: 'body_nominal',
      orientation_wxyz: [1, 0, 0, 0],
    },
  })
  const raw = await readRobotStatusLive('status-user', source.sessionId, now)
  assert.equal(raw.movement.measuredPhysicalMotion.available, false)
  assert.equal(raw.movement.physicalRestConfirmed, false)
  assert.equal(raw.sensing.distance.available, false)
  assert.equal(raw.sensing.obstacleClearance.available, false)
  assert.equal(raw.sensing.orientation.available, true)
  assert.equal('headingReference' in raw.sensing.orientation ? raw.sensing.orientation.headingReference : null, 'none')

  const statusOut: any = await robotStatusNode.execute({}, { username: 'status-user', environmentObservation: source } as any, {})
  assert.equal('measuredPhysicalMotion' in statusOut.context.live.movement, false)
  assert.equal('physicalRestConfirmed' in statusOut.context.live.movement, false)
  assert.equal('distance' in statusOut.context.live.sensing, false)
  assert.equal('obstacleClearance' in statusOut.context.live.sensing, false)
  assert.equal('headingReference' in statusOut.context.live.sensing.orientation, false)
  assert.equal(statusOut.context.live.sensing.orientation.available, true)

  const envOut: any = await environmentContextBuilderNode.execute({
    userInstruction: 'Check robot status',
    observation: source,
    sourceObservation: source,
    robotStatus: statusOut.context,
    selectedTask: { program: null, taskDecision: null },
    routingAnalysis: { needsResponse: true, needsAction: false, taskContext: ['robotStatus'], conversationContext: ['robotStatus'] },
  }, { username: 'status-user', sessionId: source.sessionId } as any, { purpose: 'conversation' })
  assert.doesNotMatch(envOut.message, /measuredPhysicalMotion|physicalRestConfirmed|obstacleClearance|headingReference/)
})

test('M8 + H6: readRobotStatusLive ignores missing executions, bad steering JSON, and prototype-key robotIds', async () => {
  const source = observation()
  ;(source.state.body as any).robotId = '__proto__'
  reset(source)
  const username = 'resilient-live-user'
  const manager = getQueueManager()
  const orphanWork = manager.enqueue({
    type: 'environment_command',
    handler: 'environment.command',
    username,
    input: { id: randomUUID(), type: 'move', sessionId: source.sessionId },
    durable: { executionId: 'non-existent-execution-id', effectId: 'orphan-eff', recovery: 'reconcile' },
  })
  const store = openExecutionStore(username)
  const definition = { graphId: 'bad-json', graphHash: 'h', runtimeVersion: 'v', checkpointSchemaVersion: 1, nodeVersions: {} }
  const execution = store.create(username, definition)
  const lease = store.claim(execution.executionId, definition)
  try {
    const saver = new ExecutionCheckpointer(store, lease)
    await saver.put({ configurable: { thread_id: execution.executionId } }, {
      v: 4, id: randomUUID(), ts: new Date().toISOString(), channel_versions: {}, versions_seen: {},
      channel_values: {
        contextSnapshot: { activeTaskSessionId: source.sessionId, activeProgram: { steps: [{ kind: 'action', action: { type: 'move' } }] } },
        nodeEntries: [['step', { definition: { type: 'environment_active_task_step' }, endTime: Date.now(),
          outputs: { state: { stepIndex: 0, evidence: [], pendingControls: { controls: '{malformed' }, acknowledgedControls: 'not-json' } } }]],
        executionTransition: {
          transitionId: 'bad-json-step',
          task: {
            executionId: execution.executionId, objectiveId: randomUUID(), objective: 'Move safely',
            completionCriteria: 'Done', instruction: 'Move', source: 'user',
            decision: { outcome: 'act', reason: 'test', objectiveComplete: false },
            selectedAction: null, actionId: '', actionStatus: '', feedback: null, baselineFrame: null,
            updatedAt: new Date().toISOString(),
          },
        },
      },
    }, { source: 'loop', step: 0, parents: {} })

    const live = await readRobotStatusLive(username, source.sessionId)
    assert.equal(live.connection, 'connected')
    const validExec = live.executions.find(item => item.executionId === execution.executionId)
    assert.ok(validExec)
    assert.equal(validExec.behavior?.pendingSteering, null)
    assert.equal(validExec.behavior?.acknowledgedSteering, null)
    assert.equal(live.executions.some(item => item.executionId === 'non-existent-execution-id'), false)
  } finally {
    manager.complete(orphanWork.id, true, { fixture: true })
    store.release(lease)
    store.close()
  }
})

test('OBD-II warning lamps and DTC codes omit warnings when healthy or cleared and project compact warnings when active', async () => {
  const healthy = reset()
  const healthyLive = await readRobotStatusLive('obd-status-user', healthy.sessionId)
  assert.equal('warnings' in healthyLive, false, 'Healthy robot must emit zero warning tokens')

  const faulted = observation()
  ;(faulted.state.gateway.robots.p4 as any).obd2_summary = {
    mil: 'amber',
    active_count: 1,
    lamps: [{ key: 'service_soon', label: 'Paw-lignment', level: 'amber' }],
    codes: [{
      code: 'S0404',
      lamp: 'service_soon',
      severity: 'amber',
      title: 'Rear right carrier [J4 / PCA4 / C8] Saved NVS Calibration Out of Study-A Spec',
      joint_id: 4,
    }],
  }
  reset(faulted)
  const faultedLive = await readRobotStatusLive('obd-status-user', faulted.sessionId)
  assert.deepEqual(faultedLive.warnings, {
    mil: 'amber',
    activeCount: 1,
    lamps: [{ key: 'service_soon', label: 'Paw-lignment', level: 'amber' }],
    codes: [{
      code: 'S0404',
      lamp: 'service_soon',
      severity: 'amber',
      title: 'Rear right carrier [J4 / PCA4 / C8] Saved NVS Calibration Out of Study-A Spec',
      jointId: 4,
    }],
  })

  const statusOut = await robotStatusNode.execute({}, {
    username: 'obd-status-user',
    environmentObservation: faulted,
  } as any, {})
  assert.deepEqual((statusOut.context as any)?.live?.warnings?.codes?.[0]?.code, 'S0404')

  const cleared = observation()
  ;(cleared.state.gateway.robots.p4 as any).obd2_summary = null
  reset(cleared)
  const clearedLive = await readRobotStatusLive('obd-status-user', cleared.sessionId)
  assert.equal('warnings' in clearedLive, false, 'Mode $04 cleared state must omit warnings until re-triggered')
})
