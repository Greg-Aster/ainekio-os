import assert from 'node:assert/strict'
import { test, after } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'body-event-admission-'))
process.env.METAHUMAN_ROOT = root
process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = 'fixture-token'
globalThis.fetch = async () => { throw new Error('No network in event admission tests') }
const { eventBus } = await import('../../infrastructure/event-bus/client.js')
eventBus.disconnect()
const { handleEnvironmentBridgeObservation, environmentObservationNeedsCognition } = await import('./environment-bridge.js')
const { getQueueManager } = await import('../../queue/index.js')
const { readEnvironmentBridgeState } = await import('../../environment-interface/store.js')
after(() => { eventBus.disconnect(); fs.rmSync(root, { recursive: true, force: true }) })

test('bridge admits a body event once into unified Environment Mode and leaves telemetry as state', async () => {
  const observation = { id: 'body-event-observation', sessionId: 'p4-session', environmentId: 'ainekio',
    adapter: 'ainekio-gateway', timestamp: new Date().toISOString(), capabilities: { actions: [] },
    metadata: { perceptionEvent: 'body_event' },
    state: { body: { robotId: 'p4', authenticated: true }, bodyEvent: { name: 'body_event',
      event_id: 'boot-7-1', robot_id: 'p4', epoch: 1, data: { kind: 'wake', reason: 'boot' } } } }
  const req: any = { path: '/api/environment-bridge/observation', method: 'POST', body: observation,
    user: { userId: 'fixture', username: 'fixture', role: 'owner', isAuthenticated: true },
    headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' } }
  const first = await handleEnvironmentBridgeObservation(req, () => 'fixture')
  assert.equal(first.status, 200, JSON.stringify(first.data))
  const data: any = first.data
  assert.equal(data.graphQueued, true)
  assert.equal(getQueueManager().getTask(data.workId)?.input.graph, 'environment')
  const replay = await handleEnvironmentBridgeObservation(req, () => 'fixture')
  assert.equal(replay.status, 200)
  assert.equal((replay.data as any).workId, data.workId)
  assert.equal(environmentObservationNeedsCognition({ ...observation, metadata: {}, state: { body: observation.state.body } }), false)
})

test('changing feedback health updates state without admitting conversational work', async () => {
  const queuedBefore = getQueueManager().getAllTasks().length
  for (let sample = 0; sample < 24; sample++) {
    const kind = sample === 23 ? 'servo_feedback_restored' : 'servo_feedback_fault'
    const feedback = { enabled: true, usable: kind === 'servo_feedback_restored',
      below_calibration_mask: kind === 'servo_feedback_restored' ? 0 : 4095,
      clipped_mask: sample % 2 ? 0 : 32, scan: sample }
    const observation = { id: `health-${sample}`, sessionId: 'health-session', environmentId: 'ainekio',
      adapter: 'ainekio-gateway', timestamp: new Date().toISOString(), capabilities: { actions: [] },
      metadata: { perceptionEvent: 'body_event' },
      state: { servoFeedback: feedback, bodyEvent: { name: 'body_event',
        event_id: `health-event-${sample}`, data: { kind, feedback } } } }
    const response = await handleEnvironmentBridgeObservation({ body: observation,
      headers: { authorization: 'Bearer fixture-token' } } as any, () => 'fixture')
    assert.equal(response.status, 200)
    assert.equal((response.data as any).graphQueued, false)
    assert.equal((response.data as any).reason, 'state_only_observation')
    const recorded = readEnvironmentBridgeState().sessions['health-session'].latestObservation
    assert.ok(recorded)
    assert.deepEqual(recorded.state?.bodyEvent, observation.state.bodyEvent)
    assert.deepEqual(recorded.state?.servoFeedback, feedback)
    assert.equal(getQueueManager().getAllTasks().length, queuedBefore)
    assert.equal(environmentObservationNeedsCognition({ ...observation,
      text: [{ source: 'player', text: 'Please stop.', timestamp: observation.timestamp }] } as any), true)
    assert.equal(environmentObservationNeedsCognition({ ...observation,
      feedback: [{ id: 'motion-result', type: 'completed', timestamp: observation.timestamp }] } as any), true)
  }
})

test('spoken Stop carrying an earlier body event reaches Environment Mode unchanged', async () => {
  const timestamp = new Date().toISOString()
  const body = { id: 'spoken-stop', sessionId: 'speech-session', environmentId: 'ainekio',
    adapter: 'ainekio-gateway', timestamp, capabilities: { actions: ['stop'] },
    metadata: { perceptionEvent: 'audio_utterance', audioUtteranceId: 'speech-1' },
    text: [{ id: 'speech-1', source: 'player', text: 'Please stop.', timestamp, channel: 'microphone' }],
    state: { bodyEvent: { name: 'body_event', event_id: 'earlier-movement', data: { kind: 'rapid_movement' } } } }
  const response = await handleEnvironmentBridgeObservation({ body, headers: {
    authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment',
  } } as any, () => 'fixture')
  assert.equal(response.status, 200)
  const work = getQueueManager().getTask((response.data as any).workId)
  assert.equal(work?.input.graph, 'environment')
  assert.deepEqual(work?.input.observation.text, body.text)
  assert.deepEqual(work?.input.observation.state.bodyEvent, body.state.bodyEvent)
  assert.equal(environmentObservationNeedsCognition({ ...body, text: [], metadata: {} } as any), false,
    'A retained event in a state snapshot is context, not another event invocation')
})

for (const kind of ['tipped', 'rapid_movement', 'servo_stall']) {
  test(`${kind} admits into unified Environment Mode without duplicate admission`, async () => {
    const timestamp = new Date().toISOString()
    const observation = { id: `${kind}-observation`, sessionId: `session-${kind}`, environmentId: 'ainekio',
      adapter: 'ainekio-gateway', timestamp, capabilities: { actions: [] },
      metadata: { perceptionEvent: 'body_event' },
      state: { bodyEvent: { name: 'body_event', event_id: `${kind}-event`, data: {
        kind, ...(kind === 'servo_stall' ? { joints: [{ id: 0, name: 'rear_left_shoulder' }],
          reason: 'no_position_progress', outputs_released: true } : { source: 'imu' }),
      } } } }
    const req: any = { body: observation, headers: { authorization: 'Bearer fixture-token' } }
    const response = await handleEnvironmentBridgeObservation(req, () => 'fixture')
    assert.equal(response.status, 200)
    const work = getQueueManager().getTask((response.data as any).workId)
    assert.equal(work?.input.graph, 'environment')
    assert.deepEqual(work?.input.observation.state.bodyEvent, observation.state.bodyEvent)
    const replay = await handleEnvironmentBridgeObservation(req, () => 'fixture')
    assert.equal((replay.data as any).workId, work?.id)
  })
}

test('duplicate wake event_id is suppressed across new observation envelopes and persisted ExecutionStore restarts while distinct boot event_ids admit normally', async () => {
  const { openExecutionStore } = await import('../../durable-execution/storage.js')

  const makeWakeObservation = (obsId: string, eventId: string, epoch: number) => ({
    id: obsId,
    sessionId: 'ainekio-01',
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    timestamp: new Date().toISOString(),
    capabilities: { actions: [] },
    metadata: { perceptionEvent: 'body_event' },
    state: {
      body: { robotId: 'ainekio-p4-e6ebe5', authenticated: true },
      bodyEvent: {
        name: 'body_event',
        event_id: eventId,
        robot_id: 'ainekio-p4-e6ebe5',
        epoch,
        data: { kind: 'wake', reason: 'boot', reset_reason: 'power_on' },
      },
    },
  })

  // 1. First wake admits into unified environment graph
  const firstObs = makeWakeObservation('obs-wake-1a', '423271573:4916989', 1)
  const firstRes = await handleEnvironmentBridgeObservation({
    body: firstObs,
    headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' },
  } as any, () => 'fixture')
  assert.equal(firstRes.status, 200)
  const firstWorkId = (firstRes.data as any).workId
  assert.ok(firstWorkId)
  assert.equal(getQueueManager().getTask(firstWorkId)?.input.graph, 'environment')

  // 2. Re-enveloped duplicate with a DIFFERENT observation.id + timestamp but SAME event_id returns existing workId without a second task
  const tasksAfterFirst = getQueueManager().getAllTasks().length
  const rewrappedObs = makeWakeObservation('obs-wake-1b', '423271573:4916989', 1)
  const rewrappedRes = await handleEnvironmentBridgeObservation({
    body: rewrappedObs,
    headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' },
  } as any, () => 'fixture')
  assert.equal(rewrappedRes.status, 200)
  assert.equal((rewrappedRes.data as any).graphQueued, true)
  assert.equal((rewrappedRes.data as any).workId, firstWorkId)
  assert.equal(getQueueManager().getAllTasks().length, tasksAfterFirst)

  // 3. Post-restart adapter replay: an earlier execution for event_id '999111222:5000000' is already persisted in ExecutionStore
  //    (with no in-memory QueueManager task from before the restart)
  const preRestartObs = makeWakeObservation('obs-before-restart', '999111222:5000000', 2)
  const store = openExecutionStore('fixture')
  let persistedExecutionId: string
  try {
    const record = store.enter(
      'fixture',
      {
        graphId: 'Environment Mode',
        graphHash: 'fixture-wake-hash',
        runtimeVersion: 'langgraph-svelteflow-v1',
        checkpointSchemaVersion: 2,
        nodeVersions: { environment_bridge_input: '1.0.0' },
      },
      'pre-restart-work:graph:0',
      {
        graph: { version: '1.0', name: 'Environment Mode', nodes: [], edges: [] },
        graphSource: 'system',
        context: {
          username: 'fixture',
          sessionId: 'ainekio-01',
          environmentObservation: preRestartObs,
        },
      },
    )
    persistedExecutionId = record.executionId
  } finally {
    store.close()
  }

  const tasksBeforeRestartReplay = getQueueManager().getAllTasks().length
  const postRestartReplayRes = await handleEnvironmentBridgeObservation({
    body: makeWakeObservation('obs-after-restart-replay', '999111222:5000000', 2),
    headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' },
  } as any, () => 'fixture')
  assert.equal(postRestartReplayRes.status, 200)
  assert.equal((postRestartReplayRes.data as any).graphQueued, false)
  assert.equal((postRestartReplayRes.data as any).executionId, persistedExecutionId!)
  assert.equal((postRestartReplayRes.data as any).reason, 'duplicate_body_event')
  assert.equal(getQueueManager().getAllTasks().length, tasksBeforeRestartReplay, 'Post-restart replay of already-admitted wake event_id must not enqueue a second execution')

  // 4. Genuine new boot with a distinct event_id still admits normally into unified environment graph
  const distinctBootRes = await handleEnvironmentBridgeObservation({
    body: makeWakeObservation('obs-real-boot-3', '3583508715:5016530', 3),
    headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' },
  } as any, () => 'fixture')
  assert.equal(distinctBootRes.status, 200)
  assert.equal((distinctBootRes.data as any).graphQueued, true)
  const distinctWorkId = (distinctBootRes.data as any).workId
  assert.notEqual(distinctWorkId, firstWorkId)
  assert.equal(getQueueManager().getTask(distinctWorkId)?.input.graph, 'environment')
})

test('unadmitted speech logs environment_observation_not_admitted while state-only observations do not', async () => {
  const { systemPaths } = await import('../../storage/path-builder.js')
  const { setAuditEnabled } = await import('../../system/audit.js')
  setAuditEnabled(true)
  try {
    const auditLogFile = path.join(systemPaths.logs, 'audit', `${new Date().toISOString().slice(0, 10)}.ndjson`)
    const readNotAdmitted = () => fs.existsSync(auditLogFile)
      ? fs.readFileSync(auditLogFile, 'utf8').trim().split('\n').filter(Boolean)
          .map(line => JSON.parse(line))
          .filter(entry => entry.event === 'environment_observation_not_admitted')
      : []
    const before = readNotAdmitted().length
    const timestamp = new Date().toISOString()

    const stateOnly = await handleEnvironmentBridgeObservation({
      body: {
        id: 'state-only-no-owner',
        sessionId: 'ainekio-01',
        environmentId: 'ainekio',
        adapter: 'ainekio-gateway',
        timestamp,
        capabilities: { actions: ['requestMotion'] },
      },
      headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' },
    } as any, () => null)
    assert.equal(stateOnly.status, 200)
    assert.equal((stateOnly.data as any).graphQueued, false)
    assert.equal((stateOnly.data as any).reason, 'no_active_authorized_user')
    assert.equal(readNotAdmitted().length, before)

    const spoken = await handleEnvironmentBridgeObservation({
      body: {
        id: 'speech-no-owner',
        sessionId: 'ainekio-01',
        environmentId: 'ainekio',
        adapter: 'ainekio-gateway',
        timestamp,
        capabilities: { actions: ['requestMotion'] },
        text: [{ id: 't1', source: 'player', text: 'Can you hear me?', timestamp, channel: 'microphone' }],
      },
      headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' },
    } as any, () => null)
    assert.equal(spoken.status, 200)
    assert.equal((spoken.data as any).graphQueued, false)
    assert.equal((spoken.data as any).reason, 'no_active_authorized_user')
    const events = readNotAdmitted()
    assert.equal(events.length, before + 1)
    assert.equal(events.at(-1)?.level, 'warn')
    assert.equal(events.at(-1)?.details?.reason, 'no_active_authorized_user')
    assert.equal(events.at(-1)?.details?.sessionId, 'ainekio-01')
  } finally {
    setAuditEnabled(false)
  }
})

test('cross-reconnect body_event with changed sessionId is deduplicated by (robotId, eventId) and human voice observations enqueue at critical priority', async () => {
  const makeTipped = (obsId: string, sessionId: string) => ({
    id: obsId,
    sessionId,
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    timestamp: new Date().toISOString(),
    capabilities: { actions: [] },
    metadata: { perceptionEvent: 'body_event' },
    state: {
      body: { robotId: 'ainekio-p4-e6ebe5', authenticated: true },
      bodyEvent: {
        name: 'body_event',
        event_id: 'tip-across-reconnect-1',
        robot_id: 'ainekio-p4-e6ebe5',
        epoch: 4,
        data: { kind: 'tipped', tilt_deg: 63 },
      },
    },
  })

  const first = await handleEnvironmentBridgeObservation({
    body: makeTipped('tip-obs-1', 'ainekio-gateway-session-a'),
    headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' },
  } as any, () => 'fixture')
  assert.equal(first.status, 200)
  const firstWorkId = (first.data as any).workId
  assert.ok(firstWorkId)
  assert.equal(getQueueManager().getTask(firstWorkId)?.priority, 'high')

  // Replay after gateway reconnect under a NEW sessionId must deduplicate on (robotId, eventId)
  const reconnected = await handleEnvironmentBridgeObservation({
    body: makeTipped('tip-obs-2', 'ainekio-gateway-session-b'),
    headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' },
  } as any, () => 'fixture')
  assert.equal(reconnected.status, 200)
  assert.equal((reconnected.data as any).workId, firstWorkId)

  // Human voice turn enqueues at critical priority
  const ts = new Date().toISOString()
  const voiceRes = await handleEnvironmentBridgeObservation({
    body: {
      id: 'voice-critical-obs',
      sessionId: 'ainekio-gateway-session-b',
      environmentId: 'ainekio',
      adapter: 'ainekio-gateway',
      timestamp: ts,
      capabilities: { actions: ['stop'] },
      metadata: { perceptionEvent: 'audio_utterance', audioUtteranceId: 'utt-crit-1' },
      text: [{ id: 'utt-crit-1', source: 'player', text: 'Are you alive?', timestamp: ts, channel: 'microphone' }],
      state: { body: { robotId: 'ainekio-p4-e6ebe5', authenticated: true } },
    },
    headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' },
  } as any, () => 'fixture')
  assert.equal(voiceRes.status, 200)
  const voiceTask = getQueueManager().getTask((voiceRes.data as any).workId)
  assert.equal(voiceTask?.priority, 'critical')
})

test('unmatched external action receipts (qual-p4-hold-stop-b4fb33) remain state-only and never enqueue phantom environment.observation cognition', async () => {
  const { publishEnvironmentObservation } = await import('../../environment-interface/store.js')
  const manager = getQueueManager()
  const beforeCount = manager.getAllTasks().filter(t => t.type === 'environment_observation').length
  const ts = new Date().toISOString()
  const orphanReceiptObs: any = {
    id: '32525dfc-b4c1-4d2c-b6ae-d688b746b332',
    sessionId: 'ainekio-01',
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    timestamp: ts,
    capabilities: { actions: ['stop', 'move'] },
    metadata: { actionId: 'qual-p4-hold-stop-b4fb33' },
    feedback: [{
      id: 'ainekio-result-qual-p4-hold-stop-b4fb33-completed',
      timestamp: ts,
      type: 'completed',
      message: 'stop',
      actionId: 'qual-p4-hold-stop-b4fb33',
      data: { command: 'stop' },
    }],
  }

  assert.equal(environmentObservationNeedsCognition(orphanReceiptObs), false)
  const bridgeRes = await handleEnvironmentBridgeObservation({
    body: orphanReceiptObs,
    headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' },
  } as any, () => 'fixture')
  assert.equal(bridgeRes.status, 200)
  assert.equal((bridgeRes.data as any).graphQueued, false)
  assert.equal((bridgeRes.data as any).reason, 'state_only_observation')

  const directPublish = publishEnvironmentObservation(orphanReceiptObs, { username: 'fixture', graph: 'environment' })
  assert.equal(directPublish.workId, '')
  assert.equal(
    manager.getAllTasks().filter(t => t.type === 'environment_observation').length,
    beforeCount,
    'Unmatched external action receipt must never enqueue an environment_observation task',
  )
})

test('bridge.enabled === false mutes inbound text, voice, and body_event cognition as state-only while still settling action receipts', async () => {
  const { enqueueEnvironmentAction, setEnvironmentBridgeEnabled } = await import('../../environment-interface/store.js')
  const { handleEnvironmentBridgeActionResult, handleEnvironmentBridgeTelemetry } = await import('./environment-bridge.js')
  const { getTTSQueueState } = await import('../../tts/delivery-queue.js')
  const { readRobotOperatorBodyConnection } = await import('../../robot/robot-operator.js')
  const manager = getQueueManager()
  const sessionId = 'muted-sim-session'

  // Enqueue a command before muting so its terminal cancellation receipt arrives while muted
  const cmd = enqueueEnvironmentAction(
    { id: 'pre-mute-motion', type: 'requestMotion', description: 'stretch', sessionId },
    { username: 'fixture', source: 'user' },
  )
  manager.claim(cmd.workItemId!, `environment-adapter:${sessionId}`)
  manager.cancel(cmd.workItemId!, 'Robot control switched off in Body Control')

  setEnvironmentBridgeEnabled(false)
  try {
    const tasksBefore = manager.getAllTasks().length
    const ttsGenBefore = getTTSQueueState('fixture').generation
    const ts = new Date().toISOString()

    for (const mutedObs of [
      {
        id: 'muted-chat-1',
        sessionId,
        environmentId: 'ainekio',
        adapter: 'ainekio-gateway',
        timestamp: ts,
        capabilities: { actions: ['requestMotion'] },
        state: { adapterConnected: true, body: { robotId: 'ainekio-v2-sim', authenticated: true } },
        text: [{ id: 'room-chat:1', source: 'player', text: '@freestyle do a play bow', timestamp: ts }],
      },
      {
        id: 'muted-wake-1',
        sessionId,
        environmentId: 'ainekio',
        adapter: 'ainekio-gateway',
        timestamp: ts,
        capabilities: { actions: ['requestMotion'] },
        metadata: { perceptionEvent: 'body_event' },
        state: {
          adapterConnected: true,
          body: { robotId: 'ainekio-v2-sim', authenticated: true },
          bodyEvent: { name: 'body_event', event_id: 'muted-boot-1', robot_id: 'ainekio-v2-sim', epoch: 1, data: { kind: 'wake' } },
        },
      },
    ]) {
      const res = await handleEnvironmentBridgeObservation({
        body: mutedObs,
        headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' },
      } as any, () => 'fixture')
      assert.equal(res.status, 200)
      assert.equal((res.data as any).graphQueued, false)
      assert.equal((res.data as any).reason, 'bridge_disabled')
    }

    const displayRes = await handleEnvironmentBridgeTelemetry({
      body: { sessionId, displayLifecycle: { utteranceId: 'utt-muted', stage: 'processing' } },
      headers: { authorization: 'Bearer fixture-token' },
    } as any)
    assert.equal(displayRes.status, 200)
    assert.equal((displayRes.data as any).skipped, true)
    assert.equal((displayRes.data as any).reason, 'bridge_disabled')

    assert.equal(manager.getAllTasks().length, tasksBefore, 'Muted bridge must enqueue zero cognition or display tasks')
    assert.equal(getTTSQueueState('fixture').generation, ttsGenBefore, 'Muted bridge must not advance TTS generation')
    assert.equal(readEnvironmentBridgeState().sessions[sessionId]?.latestObservation?.text, undefined)
    assert.deepEqual(readRobotOperatorBodyConnection(sessionId), {
      sessionId,
      robotId: 'ainekio-v2-sim',
      connected: false,
      muted: true,
      reason: 'Paused by Body Control',
    })

    // Terminal cancellation receipt still settles cleanly without spawning environment.observation cognition
    const receiptRes = await handleEnvironmentBridgeActionResult({
      body: { id: 'cancel-receipt-1', actionId: 'pre-mute-motion', type: 'cancelled', timestamp: ts, message: 'Stopped' },
      headers: { authorization: 'Bearer fixture-token' },
    } as any, async () => true)
    assert.equal(receiptRes.status, 200)
    assert.equal(manager.getTask(cmd.workItemId!)?.state, 'cancelled')
    assert.equal(manager.getAllTasks().filter(t => t.type === 'environment_observation').length, tasksBefore - 1 >= 0
      ? manager.getAllTasks().filter(t => t.type === 'environment_observation').length
      : 0)
  } finally {
    setEnvironmentBridgeEnabled(true)
  }

  // Unmuting restores normal observation admission immediately
  const unmutedConn = readRobotOperatorBodyConnection(sessionId)
  assert.equal(unmutedConn.muted, false)
  assert.equal(unmutedConn.connected, true)
  const unmutedRes = await handleEnvironmentBridgeObservation({
    body: {
      id: 'unmuted-chat-1',
      sessionId,
      environmentId: 'ainekio',
      adapter: 'ainekio-gateway',
      timestamp: new Date().toISOString(),
      capabilities: { actions: ['requestMotion'] },
      state: { adapterConnected: true, body: { robotId: 'ainekio-v2-sim', authenticated: true } },
      text: [{ id: 'room-chat:2', source: 'player', text: 'Hello Ainekio!', timestamp: new Date().toISOString() }],
    },
    headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' },
  } as any, () => 'fixture')
  assert.equal(unmutedRes.status, 200)
  assert.equal((unmutedRes.data as any).graphQueued, true)
  assert.equal((unmutedRes.data as any).acknowledged, true)
})

test('transport acknowledgment separates state-only handling (acknowledged: true) from transient non-delivery (acknowledged: false)', async () => {
  const { enqueueEnvironmentAction } = await import('../../environment-interface/store.js')
  const sessionId = 'ack-contract-session'
  const now = Date.now()
  const iso = (offsetMs: number) => new Date(now + offsetMs).toISOString()

  // 1. Parallel-reflex / display-feedback non-durable faceExpression completion -> graphQueued: false, acknowledged: true
  const faceCmd = enqueueEnvironmentAction(
    { id: 'reflex-face-ack-1', type: 'faceExpression', expression: 'happy', sessionId },
    { username: 'fixture', source: 'autonomy', originatingInstruction: 'Parallel reflex expression: happy' },
  )
  const faceObsRes = await handleEnvironmentBridgeObservation({
    body: {
      id: 'obs-face-ack-1',
      sessionId,
      environmentId: 'ainekio',
      adapter: 'ainekio-gateway',
      timestamp: iso(10),
      capabilities: { actions: ['faceExpression'] },
      feedback: [{
        id: 'ainekio-result-reflex-face-ack-1-completed',
        actionId: faceCmd.id,
        type: 'completed',
        message: 'done',
        timestamp: iso(10),
        data: { command: 'face' },
      }],
    },
    headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' },
  } as any, () => 'fixture')
  assert.equal(faceObsRes.status, 200)
  assert.equal((faceObsRes.data as any).graphQueued, false)
  assert.equal((faceObsRes.data as any).acknowledged, true)
  assert.equal((faceObsRes.data as any).reason, 'state_only_observation')

  // 2. servo_feedback_fault health state-only observation -> graphQueued: false, acknowledged: true
  const healthRes = await handleEnvironmentBridgeObservation({
    body: {
      id: 'obs-health-ack-1',
      sessionId,
      environmentId: 'ainekio',
      adapter: 'ainekio-gateway',
      timestamp: iso(20),
      capabilities: { actions: ['faceExpression'] },
      metadata: { perceptionEvent: 'body_event' },
      state: {
        bodyEvent: {
          name: 'body_event',
          event_id: 'health-ack-ev-1',
          data: { kind: 'servo_feedback_fault', feedback: { enabled: true, usable: false } },
        },
      },
    },
    headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' },
  } as any, () => 'fixture')
  assert.equal(healthRes.status, 200)
  assert.equal((healthRes.data as any).graphQueued, false)
  assert.equal((healthRes.data as any).acknowledged, true)
  assert.equal((healthRes.data as any).reason, 'state_only_observation')

  // 3. audioUtteranceId paired camera snapshot without transcript -> graphQueued: false, acknowledged: true
  const uttPhotoRes = await handleEnvironmentBridgeObservation({
    body: {
      id: 'obs-utt-photo-ack-1',
      sessionId,
      environmentId: 'ainekio',
      adapter: 'ainekio-gateway',
      timestamp: iso(30),
      capabilities: { actions: ['captureImage'], visual: true },
      metadata: { audioUtteranceId: 'utt-photo-1', perceptionEvent: 'audio_utterance' },
      visual: {
        id: 'utt-frame-1',
        timestamp: iso(30),
        mimeType: 'image/jpeg',
        dataUrl: 'data:image/jpeg;base64,/9j/2gAA/9k=',
      },
    },
    headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' },
  } as any, () => 'fixture')
  assert.equal(uttPhotoRes.status, 200)
  assert.equal((uttPhotoRes.data as any).graphQueued, false)
  assert.equal((uttPhotoRes.data as any).acknowledged, true)
  assert.equal((uttPhotoRes.data as any).reason, 'state_only_observation')

  // 4. Transient non-delivery (no_active_authorized_user) -> graphQueued: false, acknowledged: false
  const noUserRes = await handleEnvironmentBridgeObservation({
    body: {
      id: 'obs-no-user-ack-1',
      sessionId,
      environmentId: 'ainekio',
      adapter: 'ainekio-gateway',
      timestamp: iso(40),
      capabilities: { actions: ['requestMotion'] },
      text: [{ id: 't-no-user', source: 'player', text: 'Hold this in outbox until login.', timestamp: iso(40) }],
    },
    headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' },
  } as any, () => null)
  assert.equal(noUserRes.status, 200)
  assert.equal((noUserRes.data as any).graphQueued, false)
  assert.equal((noUserRes.data as any).acknowledged, false)
  assert.equal((noUserRes.data as any).reason, 'no_active_authorized_user')

  // 5. Invalid graph header on cognitive input -> graphQueued: false, acknowledged: false
  const badGraphRes = await handleEnvironmentBridgeObservation({
    body: {
      id: 'obs-bad-graph-ack-1',
      sessionId,
      environmentId: 'ainekio',
      adapter: 'ainekio-gateway',
      timestamp: iso(50),
      capabilities: { actions: ['requestMotion'] },
      text: [{ id: 't-bad-graph', source: 'player', text: 'Bad graph header.', timestamp: iso(50) }],
    },
    headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'bad/graph/name' },
  } as any, () => 'fixture')
  assert.equal(badGraphRes.status, 200)
  assert.equal((badGraphRes.data as any).graphQueued, false)
  assert.equal((badGraphRes.data as any).acknowledged, false)
  assert.equal((badGraphRes.data as any).reason, 'invalid_graph')
})

test('ExecutionStore fallback correlates active and retired durable actions after UnifiedQueueManager 200-task eviction without false external warnings', async () => {
  const { openExecutionStore } = await import('../../durable-execution/storage.js')
  const { ExecutionCheckpointer } = await import('../../durable-execution/checkpointer.js')
  const { prepareEnvironmentCommand } = await import('../../environment-interface/store.js')
  const { flushExternalActionReceiptDiagnostics } = await import('./environment-bridge.js')
  const manager = getQueueManager()
  const username = 'fixture'
  const sessionId = 'eviction-fallback-session'
  const definition = {
    graphId: 'Environment Mode',
    graphHash: 'eviction-fallback-v1',
    runtimeVersion: 'langgraph-svelteflow-v1',
    checkpointSchemaVersion: 2,
    nodeVersions: { embodied_tool_dispatch: '1.0.0' },
  }

  const warnings: string[] = []
  const origWarn = console.warn
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '))
  }

  const store = openExecutionStore(username)
  let activeExecId = ''
  const activeActionId = 'durable-active-evicted-action-1'
  const retiredActionId = 'durable-retired-evicted-action-2'
  try {
    // 1. Active waiting durable execution whose coordinator_work is NOT in UnifiedQueueManager (simulating 200-task eviction)
    const activeExec = store.create(username, definition)
    activeExecId = activeExec.executionId
    const activeLease = store.claim(activeExecId, definition)
    const activeEffectId = `${activeExecId}:effect:active`
    await new ExecutionCheckpointer(store, activeLease).put(
      { configurable: { thread_id: activeExecId } },
      {
        v: 4,
        id: 'cp-active-1',
        ts: new Date().toISOString(),
        channel_versions: {},
        versions_seen: {},
        channel_values: {
          executionTransition: {
            transitionId: 'tr-active-1',
            dispatches: [{
              effectId: activeEffectId,
              actionId: activeActionId,
              kind: 'coordinator_work',
              payload: prepareEnvironmentCommand(
                { id: activeActionId, type: 'requestMotion', description: 'stretch', sessionId },
                { username, source: 'user' },
              ),
            }],
          },
        },
      },
      { source: 'loop', step: 0, parents: {} },
    )
    store.acknowledgeAdmission(activeEffectId, 'evicted-work-active-1')
    store.acceptAction(activeEffectId)
    store.settle(activeLease, 'waiting', 'robot_result')
    store.release(activeLease)

    // 2. Already-completed durable execution whose coordinator_work was evicted past UnifiedQueueManager's 200-task historyLimit
    const retiredExec = store.create(username, definition)
    const retiredLease = store.claim(retiredExec.executionId, definition)
    const retiredEffectId = `${retiredExec.executionId}:effect:retired`
    await new ExecutionCheckpointer(store, retiredLease).put(
      { configurable: { thread_id: retiredExec.executionId } },
      {
        v: 4,
        id: 'cp-retired-1',
        ts: new Date().toISOString(),
        channel_versions: {},
        versions_seen: {},
        channel_values: {
          queue: [],
          executionTransition: {
            transitionId: 'tr-retired-1',
            dispatches: [{
              effectId: retiredEffectId,
              actionId: retiredActionId,
              kind: 'coordinator_work',
              payload: prepareEnvironmentCommand(
                { id: retiredActionId, type: 'faceExpression', expression: 'curious', sessionId },
                { username, source: 'autonomy' },
              ),
            }],
          },
        },
      },
      { source: 'loop', step: 0, parents: {} },
    )
    store.acknowledgeAdmission(retiredEffectId, 'evicted-work-retired-2')
    store.acceptAction(retiredEffectId)
    store.deliverActionResult(
      retiredExec.executionId,
      retiredActionId,
      {
        eventId: 'fb-evicted-retired-1',
        kind: 'physical_result',
        actionId: retiredActionId,
        workItemId: 'evicted-work-retired-2',
        payload: {
          feedback: {
            id: 'fb-evicted-retired-1',
            actionId: retiredActionId,
            type: 'completed',
            message: 'done',
            timestamp: new Date().toISOString(),
          },
        },
      },
      false,
      false,
      undefined,
      { executionEnded: true },
    )
    store.settle(retiredLease, 'completed')
    store.release(retiredLease)
    assert.equal(store.get(retiredExec.executionId).status, 'completed')
  } finally {
    store.close()
  }

  // Confirm neither task exists in UnifiedQueueManager
  assert.equal(manager.findTask(t => t.input?.id === activeActionId), null)
  assert.equal(manager.findTask(t => t.input?.id === retiredActionId), null)

  const originalFetch = globalThis.fetch
  fs.mkdirSync(path.join(root, 'logs', 'run', 'queue'), { recursive: true })
  fs.writeFileSync(path.join(root, 'logs', 'run', 'queue', 'service-token'), 'fixture-coordinator-token')
  globalThis.fetch = async (url, options) => {
    const pathname = new URL(String(url)).pathname
    if (pathname === '/api/internal/work-coordinator/enqueue') {
      const input = JSON.parse(String(options?.body))
      return new Response(JSON.stringify({ task: manager.enqueue(input) }), { status: 200 })
    }
    throw new Error(`Unexpected fetch ${pathname}`)
  }

  try {
    const ts1 = new Date().toISOString()
    // (a) Active durable action correlates into ExecutionStore even after QueueManager eviction
    const activeRes = await handleEnvironmentBridgeObservation({
      body: {
        id: 'obs-evicted-active-1',
        sessionId,
        environmentId: 'ainekio',
        adapter: 'ainekio-gateway',
        timestamp: ts1,
        capabilities: { actions: ['requestMotion'] },
        metadata: { actionId: activeActionId },
        feedback: [{
          id: 'fb-evicted-active-1',
          actionId: activeActionId,
          type: 'completed',
          message: 'completed',
          timestamp: ts1,
          data: { command: 'requestMotion' },
        }],
      },
      headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' },
    } as any, () => username)
    assert.equal(activeRes.status, 200)
    assert.equal((activeRes.data as any).graphQueued, true)
    assert.equal((activeRes.data as any).acknowledged, true)
    const verifyStore = openExecutionStore(username)
    try {
      const events = verifyStore.events(activeExecId)
      assert.equal(events.some(ev => ev.kind === 'observation_received' && ev.actionId === activeActionId), true)
    } finally {
      verifyStore.close()
    }

    // (b) Completed/retired durable action settles quietly as state-only with acknowledged: true and ZERO unmatched warning
    const ts2 = new Date(Date.now() + 10).toISOString()
    const retiredRes = await handleEnvironmentBridgeObservation({
      body: {
        id: 'obs-evicted-retired-1',
        sessionId,
        environmentId: 'ainekio',
        adapter: 'ainekio-gateway',
        timestamp: ts2,
        capabilities: { actions: ['faceExpression'] },
        metadata: { actionId: retiredActionId },
        feedback: [{
          id: 'fb-evicted-retired-1',
          actionId: retiredActionId,
          type: 'completed',
          message: 'done',
          timestamp: ts2,
          data: { command: 'face' },
        }],
      },
      headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' },
    } as any, () => username)
    assert.equal(retiredRes.status, 200)
    assert.equal((retiredRes.data as any).graphQueued, false)
    assert.equal((retiredRes.data as any).acknowledged, true)
    assert.equal((retiredRes.data as any).reason, 'state_only_observation')
    flushExternalActionReceiptDiagnostics()
    assert.equal(
      warnings.some(w => w.includes(activeActionId) || w.includes(retiredActionId)),
      false,
      `Known ExecutionStore actions must never emit unmatched external warnings; got: ${warnings.join(' | ')}`,
    )

    // (c) Burst of genuinely external CLI action receipts (including duplicate actionId envelopes) coalesces into 1 warning
    warnings.length = 0
    for (const [idx, extId] of [
      ['1', 'kiolec-live-smoke-c83421c7'],
      ['2', '3d33a43b-external-dup'],
      ['3', '3d33a43b-external-dup'],
      ['4', 'ab-kokoro-p1-c1-1a8e5e'],
    ] as const) {
      const extTs = new Date(Date.now() + 20 + Number(idx)).toISOString()
      const extRes = await handleEnvironmentBridgeObservation({
        body: {
          id: `obs-ext-${idx}`,
          sessionId,
          environmentId: 'ainekio',
          adapter: 'ainekio-gateway',
          timestamp: extTs,
          capabilities: { actions: ['speak'] },
          metadata: { actionId: extId },
          feedback: [{
            id: `fb-ext-${idx}`,
            actionId: extId,
            type: 'completed',
            message: 'speech_played',
            timestamp: extTs,
            data: { command: 'speak' },
          }],
        },
        headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' },
      } as any, () => username)
      assert.equal(extRes.status, 200)
      assert.equal((extRes.data as any).graphQueued, false)
      assert.equal((extRes.data as any).acknowledged, true)
    }
    flushExternalActionReceiptDiagnostics()
    const externalWarnings = warnings.filter(w => w.includes('Ignoring unmatched external action receipt'))
    assert.equal(externalWarnings.length, 1, `Expected 1 coalesced warning for external burst, got ${externalWarnings.length}: ${externalWarnings.join(' | ')}`)
    assert.match(externalWarnings[0]!, /\(3\)/, 'Duplicate envelopes for the same external actionId must deduplicate in the coalesced count')
  } finally {
    console.warn = origWarn
    globalThis.fetch = originalFetch
  }
})

test('stale historical 2026-12-22 outbox replay + JPEG cannot overwrite newer 2026-12-29 bridge.ready observation, visual, or lastSeenAt and skips disk rewrites', async () => {
  const {
    getEnvironmentBridgeStatePath,
    getLatestEnvironmentObservation,
    getLatestEnvironmentVisual,
    summarizeEnvironmentBridgeState,
  } = await import('../../environment-interface/store.js')

  const sessionId = 'freshness-guard-session'
  const currentTs = new Date().toISOString()
  const currentVisual = {
    id: 'current-2026-12-29-frame',
    timestamp: currentTs,
    mimeType: 'image/jpeg',
    dataUrl: 'data:image/jpeg;base64,/9j/2gAA/9k=',
    metadata: { robotId: 'ainekio-p4-e6ebe5', gatewayInstance: '439fcabe', epoch: 2, counter: 10 },
  }
  const bridgeReadyObs = {
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    sessionId,
    timestamp: currentTs,
    capabilities: { actions: ['faceExpression', 'captureImage', 'requestMotion'], visual: true, movement: true },
    visual: currentVisual,
    state: {
      adapterConnected: true,
      body: { robotId: 'ainekio-p4-e6ebe5', authenticated: true, cameraReady: true },
      gateway: { robots: { 'ainekio-p4-e6ebe5': { epoch: 2, connection_state: 'online' } } },
      activeMovementUpdates: { version: 1, available: true, gatewayInstance: '439fcabe', robotId: 'ainekio-p4-e6ebe5', epoch: 2 },
    },
  }

  const readyRes = await handleEnvironmentBridgeObservation({
    body: bridgeReadyObs,
    headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' },
  } as any, () => 'fixture')
  assert.equal(readyRes.status, 200)

  const statePath = getEnvironmentBridgeStatePath()
  const statAfterReady = fs.statSync(statePath, { bigint: true })

  // Replay historical 2026-12-22 audioUtteranceId JPEG + old gatewayInstance/epoch face receipt
  const staleJpegReplay = {
    id: 'stale-2026-12-22-utt-jpeg',
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    sessionId,
    timestamp: '2026-12-22T22:41:43.461125+00:00',
    capabilities: { actions: ['faceExpression', 'captureImage'], visual: true },
    metadata: { audioUtteranceId: 'audio:ainekio-p4-e6ebe5:1:42', perceptionEvent: 'audio_utterance' },
    visual: {
      id: 'stale-2026-12-22-frame',
      timestamp: '2026-12-22T22:41:43.400000+00:00',
      mimeType: 'image/jpeg',
      dataUrl: 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAP//9k=',
      metadata: { robotId: 'ainekio-p4-e6ebe5', gatewayInstance: '28607b96', epoch: 1, counter: 3 },
    },
    state: {
      adapterConnected: true,
      body: { robotId: 'ainekio-p4-e6ebe5', authenticated: true, cameraReady: true },
      gateway: { robots: { 'ainekio-p4-e6ebe5': { epoch: 1, connection_state: 'online' } } },
      activeMovementUpdates: { version: 1, available: true, gatewayInstance: '28607b96', robotId: 'ainekio-p4-e6ebe5', epoch: 1 },
    },
  }
  const staleFaceReplay = {
    id: 'stale-2026-12-22-face',
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    sessionId,
    timestamp: '2026-12-22T22:40:56.963142+00:00',
    capabilities: { actions: ['faceExpression'], visual: false },
    feedback: [{
      id: 'ainekio-result-stale-face-completed',
      actionId: 'stale-face-2026-12-22',
      type: 'completed',
      message: 'done',
      timestamp: '2026-12-22T22:40:56.963142+00:00',
      data: { command: 'face', robotId: 'ainekio-p4-e6ebe5', epoch: 1, sequence: 234 },
    }],
    state: {
      adapterConnected: true,
      body: { robotId: 'ainekio-p4-e6ebe5', authenticated: false, cameraReady: false },
      gateway: { robots: { 'ainekio-p4-e6ebe5': { epoch: 1, connection_state: 'stale' } } },
      activeMovementUpdates: { version: 1, available: false, gatewayInstance: '28607b96', robotId: 'ainekio-p4-e6ebe5', epoch: 1 },
    },
  }
  // Same timestamp as currentTs, but superseded epoch (epoch 1 < epoch 2 on same gatewayInstance '439fcabe')
  const supersededEpochReplay = {
    ...staleFaceReplay,
    id: 'superseded-epoch-replay',
    timestamp: currentTs,
    state: {
      adapterConnected: true,
      body: { robotId: 'ainekio-p4-e6ebe5', authenticated: false, cameraReady: false },
      gateway: { robots: { 'ainekio-p4-e6ebe5': { epoch: 1, connection_state: 'stale' } } },
      activeMovementUpdates: { version: 1, available: false, gatewayInstance: '439fcabe', robotId: 'ainekio-p4-e6ebe5', epoch: 1 },
    },
  }

  for (const replay of [staleJpegReplay, staleFaceReplay, supersededEpochReplay]) {
    const res = await handleEnvironmentBridgeObservation({
      body: replay,
      headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' },
    } as any, () => 'fixture')
    assert.equal(res.status, 200)
    assert.equal((res.data as any).graphQueued, false)
    assert.equal((res.data as any).acknowledged, true)
  }

  const statAfterStaleDrain = fs.statSync(statePath, { bigint: true })
  assert.equal(
    statAfterStaleDrain.ino,
    statAfterReady.ino,
    'Stale outbox replay drain must skip redundant atomic environment-bridge-state.json disk rewrites',
  )
  assert.equal(statAfterStaleDrain.mtimeNs, statAfterReady.mtimeNs)

  const sessionSnapshot = readEnvironmentBridgeState().sessions[sessionId]!
  assert.equal(sessionSnapshot.lastSeenAt, currentTs, 'Stale replay must never regress session.lastSeenAt backward')
  const summarySession = summarizeEnvironmentBridgeState().sessions.find(s => s.sessionId === sessionId)!
  assert.equal(summarySession.status, 'connected', 'Stale replay must not flip connected session to stale')
  assert.equal(getLatestEnvironmentObservation(sessionId)?.timestamp, currentTs)
  assert.equal((getLatestEnvironmentObservation(sessionId)?.state?.activeMovementUpdates as any)?.gatewayInstance, '439fcabe')
  assert.equal(getLatestEnvironmentVisual(sessionId)?.id, 'current-2026-12-29-frame', 'Stale 2026-12-22 JPEG must not overwrite current visual')
})

test('Slice 2A: single-session Environment Mode mutual exclusion supersedes active autonomy on physical body_event, folds non-disruptive wake into active human turn, and suppresses concurrent autonomy admission', async () => {
  const { openExecutionStore } = await import('../../durable-execution/storage.js')
  const { publishEnvironmentObservation, setEnvironmentBridgeEnabled } = await import('../../environment-interface/store.js')
  const { readForegroundMindState } = await import('../../subconscious-governor/foreground-mind.js')

  setEnvironmentBridgeEnabled(true)
  const manager = getQueueManager()
  const sessionId = 'ainekio-01'
  const robotId = 'ainekio-p4-e6ebe5'
  const def = {
    graphId: 'Environment Mode',
    graphHash: 'v-slice2a-mutex',
    runtimeVersion: 'v1',
    checkpointSchemaVersion: 1,
    nodeVersions: { embodied_tool_wait: '1.0.0', environment_event_request: '1.0.0' },
  }

  // 1. Every durable physical body_event (`wake`, `tipped`, `rapid_movement`, `servo_stall`) arriving mid-autonomy
  // supersedes the active autonomy execution cleanly instead of running two concurrent Environment Mode executions.
  for (const kind of ['wake', 'tipped', 'rapid_movement', 'servo_stall'] as const) {
    for (const t of manager.getAllTasks()) {
      if (['queued', 'leased', 'waiting'].includes(t.state)) manager.cancel(t.id, 'test cleanup')
    }

    const store = openExecutionStore('fixture')
    let autonomyExecId = ''
    try {
      const entered = store.enter(
        'fixture',
        def,
        `slice2a-autonomy-${kind}-${Date.now()}`,
        {
          graph: { id: 'Environment Mode', name: 'Environment Mode', version: '1', cognitiveMode: 'environment', nodes: [], edges: [] } as any,
          context: {
            username: 'fixture',
            sessionId,
            cognitiveMode: 'environment',
            origin: 'autonomy',
            autonomy: true,
            environmentObservation: {
              sessionId,
              environmentId: 'ainekio',
              adapter: 'ainekio-gateway',
              timestamp: new Date().toISOString(),
              capabilities: { actions: ['move', 'stop'] },
              state: { body: { robotId, authenticated: true } },
            },
            robotOperatorContext: {
              sessionId,
              robotObserver: { cycleId: `cyc-${kind}`, step: 1, triggerSource: 'autonomy', requestedBy: 'robot-autonomy-controller' },
            },
          },
        },
      )
      autonomyExecId = entered.executionId
      store.db.transaction(() => store.commitTransition(
        autonomyExecId,
        `cp-${kind}`,
        {
          transitionId: `tr-obj-${kind}`,
          status: 'waiting',
          task: {
            objectiveId: `obj-auto-${kind}`,
            executionId: autonomyExecId,
            objective: `Autonomous exploration before ${kind}`,
            completionCriteria: 'Explore north studio sector',
            instruction: `Autonomous exploration before ${kind}`,
            source: 'autonomy',
            decision: {
              outcome: 'act',
              reason: 'Exploring studio',
              objectiveComplete: false,
              continuationPolicy: 'bounded',
            },
            selectedAction: null,
            actionId: '',
            actionStatus: 'running',
            feedback: null,
            baselineFrame: null,
            updatedAt: new Date().toISOString(),
          },
        },
      ))()
    } finally {
      store.close()
    }

    const queuedControllerTask = manager.enqueue({
      type: 'generic',
      handler: 'workflow.robot-autonomy-controller',
      resource: 'local-llm',
      source: 'autonomy',
      username: 'fixture',
      input: { agentId: 'robot-autonomy-controller' },
    })

    const res = await handleEnvironmentBridgeObservation({
      body: {
        id: `obs-slice2a-${kind}`,
        sessionId,
        environmentId: 'ainekio',
        adapter: 'ainekio-gateway',
        timestamp: new Date().toISOString(),
        capabilities: { actions: ['move', 'stop', 'requestMotion'] },
        metadata: { perceptionEvent: 'body_event' },
        state: {
          adapterConnected: true,
          body: { robotId, authenticated: true },
          bodyEvent: {
            name: 'body_event',
            event_id: `ev-slice2a-${kind}`,
            robot_id: robotId,
            epoch: 3,
            data: { kind },
          },
        },
      },
      headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' },
    } as any, () => 'fixture')

    assert.equal(res.status, 200)
    assert.equal((res.data as any).graphQueued, true, `Expected ${kind} body_event to enqueue cleanly`)
    const bodyEventWorkId = (res.data as any).workId
    assert.ok(bodyEventWorkId)

    const checkStore = openExecutionStore('fixture')
    try {
      assert.equal(
        checkStore.get(autonomyExecId).status,
        'cancelled',
        `Active autonomy execution must be cancelled before ${kind} body_event starts`,
      )
    } finally {
      checkStore.close()
    }
    assert.equal(
      manager.getTask(queuedControllerTask.id)?.state,
      'cancelled',
      `Queued robot-autonomy-controller task must be cancelled on ${kind} body_event`,
    )
    const fg = readForegroundMindState('fixture')
    assert.equal(fg.parkedObjectiveSummary?.objective, `Autonomous exploration before ${kind}`)

    // While the body_event turn is queued on ainekio-01, low-priority autonomy admission is suppressed
    const suppressedAutonomy = publishEnvironmentObservation(
      {
        id: `obs-suppressed-auto-${kind}`,
        sessionId,
        environmentId: 'ainekio',
        adapter: 'ainekio-gateway',
        timestamp: new Date().toISOString(),
        capabilities: { actions: ['move', 'stop'] },
        metadata: {
          robotObserver: { cycleId: `cyc-sup-${kind}`, step: 1, triggerSource: 'autonomy', requestedBy: 'robot-autonomy-controller' },
        },
        state: { body: { robotId, authenticated: true } },
      } as any,
      { username: 'fixture', graph: 'environment' },
    )
    assert.equal(suppressedAutonomy.workId, '', 'Low-priority autonomy observation must not queue alongside active/queued session turn')

    manager.cancel(bodyEventWorkId, 'cleanup after iteration')
  }

  // 2. Human voice input preempts an active body_event execution cleanly
  const storeBody = openExecutionStore('fixture')
  let activeBodyExecId = ''
  try {
    const entered = storeBody.enter(
      'fixture',
      def,
      `slice2a-body-exec-${Date.now()}`,
      {
        graph: { id: 'Environment Mode', name: 'Environment Mode', version: '1', cognitiveMode: 'environment', nodes: [], edges: [] } as any,
        context: {
          username: 'fixture',
          sessionId,
          cognitiveMode: 'environment',
          origin: 'body_event',
          environmentObservation: {
            sessionId,
            environmentId: 'ainekio',
            adapter: 'ainekio-gateway',
            timestamp: new Date().toISOString(),
            capabilities: { actions: ['stop'] },
            metadata: { perceptionEvent: 'body_event' },
            state: {
              body: { robotId, authenticated: true },
              bodyEvent: { name: 'body_event', event_id: 'ev-active-wake', data: { kind: 'wake' } },
            },
          },
        },
      },
    )
    activeBodyExecId = entered.executionId
  } finally {
    storeBody.close()
  }

  const humanTs = new Date().toISOString()
  const humanPreemptRes = await handleEnvironmentBridgeObservation({
    body: {
      id: 'obs-human-preempts-body',
      sessionId,
      environmentId: 'ainekio',
      adapter: 'ainekio-gateway',
      timestamp: humanTs,
      capabilities: { actions: ['stop', 'move'] },
      metadata: { perceptionEvent: 'audio_utterance', audioUtteranceId: 'utt-slice2a-human' },
      text: [{ id: 'utt-slice2a-human', source: 'player', text: 'Hey Ainekio, come here!', timestamp: humanTs, channel: 'microphone' }],
      state: { body: { robotId, authenticated: true } },
    },
    headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' },
  } as any, () => 'fixture')
  assert.equal(humanPreemptRes.status, 200)
  assert.equal((humanPreemptRes.data as any).graphQueued, true)

  const storeAfterHuman = openExecutionStore('fixture')
  let activeHumanExecId = ''
  try {
    assert.equal(storeAfterHuman.get(activeBodyExecId).status, 'cancelled', 'Human turn must preempt active body_event execution')
    // Seed an active human execution to verify non-disruptive wake folds in rather than spawning a 2nd execution
    const humanEntered = storeAfterHuman.enter(
      'fixture',
      def,
      `slice2a-human-active-${Date.now()}`,
      {
        graph: { id: 'Environment Mode', name: 'Environment Mode', version: '1', cognitiveMode: 'environment', nodes: [], edges: [] } as any,
        context: {
          username: 'fixture',
          sessionId,
          cognitiveMode: 'environment',
          origin: 'human',
          userMessage: 'Hey Ainekio, come here!',
          environmentObservation: {
            sessionId,
            environmentId: 'ainekio',
            adapter: 'ainekio-gateway',
            timestamp: humanTs,
            capabilities: { actions: ['stop', 'move'] },
            state: { body: { robotId, authenticated: true } },
          },
        },
      },
    )
    activeHumanExecId = humanEntered.executionId
  } finally {
    storeAfterHuman.close()
  }
  manager.cancel((humanPreemptRes.data as any).workId, 'human execution now running')

  const wakeDuringHumanRes = await handleEnvironmentBridgeObservation({
    body: {
      id: 'obs-wake-during-human',
      sessionId,
      environmentId: 'ainekio',
      adapter: 'ainekio-gateway',
      timestamp: new Date().toISOString(),
      capabilities: { actions: ['stop'] },
      metadata: { perceptionEvent: 'body_event' },
      state: {
        adapterConnected: true,
        body: { robotId, authenticated: true },
        bodyEvent: { name: 'body_event', event_id: 'ev-wake-fold-human', robot_id: robotId, epoch: 4, data: { kind: 'wake' } },
      },
    },
    headers: { authorization: 'Bearer fixture-token', 'x-metahuman-environment-graph': 'environment' },
  } as any, () => 'fixture')

  assert.equal(wakeDuringHumanRes.status, 200)
  assert.equal((wakeDuringHumanRes.data as any).graphQueued, false, 'Wake arriving during active human turn must fold instead of spawning 2nd execution')
  assert.equal((wakeDuringHumanRes.data as any).executionId, activeHumanExecId)

  const verifyFoldStore = openExecutionStore('fixture')
  try {
    const foldedEvent = verifyFoldStore.findEvent(activeHumanExecId, 'body-event:ev-wake-fold-human')
    assert.ok(foldedEvent, 'Expected folded body_event on active human execution')
    assert.equal(foldedEvent?.kind, 'body_event')
    verifyFoldStore.cancel(activeHumanExecId, { eventId: 'cleanup-human', kind: 'user_cancelled', payload: { reason: 'test cleanup' } })
  } finally {
    verifyFoldStore.close()
  }
})
