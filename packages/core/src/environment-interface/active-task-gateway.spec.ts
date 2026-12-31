/** Paired software qualification. Requires the sibling gateway test harness;
 * includes the existing graph/Coordinator suite whose fixture is reused here. */
import assert from 'node:assert/strict'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import type { EnvironmentCommandWork } from './types.js'
import { fixture, route, decision, replies, calls, core, manager, username, withUserContext,
  openExecutionStore, executeWork, instruction } from './active-task.spec.js'

const { interpretationBody, evaluateLocomotionGoal, summarizeDepthSpatialClearance, hasFreshDepthSpatial } = await import('./active-task.js')
const { loadGraphForMode } = await import('../graph/graph-streaming.js')
const { runDurableGraph, withGraphWork } = await import('../durable-execution/runtime.js')

async function simulatedBody() {
  const gateway = process.env.AINEKIO_SOFTWARE_TEST_GATEWAY
  assert.ok(gateway, 'Set AINEKIO_SOFTWARE_TEST_GATEWAY to the paired Ainekio checkout')
  const pythonBin = process.env.AINEKIO_PYTHON || 'python3'
  const child = spawn(pythonBin, ['-u', '-m', 'tests.program_ownership_harness'], {
    cwd: path.resolve(gateway), env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1',
      PYTHONPATH: 'Master:Slave/software:.:tests', AINEKIO_TEST_SESSION: `paired-${randomUUID()}` },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stderr = ''
  child.stderr.on('data', data => { stderr += data })
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  const read = async () => {
    const timer = setTimeout(() => child.kill(), 10000)
    try {
      const line = await lines.next()
      assert.equal(line.done, false, stderr)
      const value = JSON.parse(line.value!)
      assert.equal(value.error, undefined, value.error)
      return value
    } finally { clearTimeout(timer) }
  }
  let snapshot = (await read()).ready
  const updates = new Map<string, string>()
  const accept = async (value: any) => {
    snapshot = value
    core.recordEnvironmentObservation(value.observation)
    for (const event of value.events) {
      if (event.type === 'environment.feedback') core.recordEnvironmentActionResult(event.feedback)
      if (event.type === 'environment.action.update.result') {
        const requestId = updates.get(`${event.actionId}:${event.revision}`)
        assert.ok(requestId, 'An update reply must belong to a test-dispatched control request')
        core.recordEnvironmentActionResult({ id: `update:${requestId}:${event.status}`, timestamp: event.timestamp,
          type: event.status === 'acknowledged' ? 'completed' : event.status === 'outcome_unknown' ? 'outcome_unknown' : 'rejected',
          actionId: requestId, message: event.message, data: { movementUpdate: event } })
      }
      if (event.type === 'environment.telemetry' && event.telemetry?.locomotionMeasurement)
        await core.recordEnvironmentLocomotionMeasurement(value.observation.sessionId, event.telemetry.locomotionMeasurement,
          async input => manager.enqueue(input), username)
    }
    return value
  }
  return {
    get snapshot() { return snapshot },
    async request(op: string, fields: Record<string, unknown> = {}) {
      if (op === 'update') {
        const action = fields.action as EnvironmentCommandWork
        const update = action.movementUpdate!
        const owner = snapshot.observation.state.activeMovementUpdates
        updates.set(`${update.actionId}:${update.revision}`, action.id)
        fields = { update: { type: 'environment.action.update', version: 1, sessionId: action.sessionId,
          gatewayInstance: owner.gatewayInstance, robotId: owner.robotId, epoch: owner.epoch,
          actionId: update.actionId, bodyLease: action.bodyLease, revision: update.revision,
          validForMs: owner.maxValidityMs, controls: update.controls } }
      }
      child.stdin.write(JSON.stringify({ id: randomUUID(), op, ...fields }) + '\n')
      return accept((await read()).result)
    },
    async close() { child.stdin.end(); await new Promise<void>(resolve => child.once('exit', () => resolve())) },
  }
}

async function acknowledgeControls(f: ReturnType<typeof fixture>, body: Awaited<ReturnType<typeof simulatedBody>>, executionId: string) {
  for (const action of f.received.splice(0)) {
    assert.ok(action.movementUpdate, 'Only steering updates may remain after the original gait starts')
    await body.request('update', { action })
    await body.request('complete', { sequence: body.snapshot.wire.at(-1).seq, kind: 'ack' })
    await body.request('state')
    await f.run(executionId)
  }
  assert.equal(f.received.length, 0, 'Acknowledged unchanged controls do not generate another update')
}

const oneShotRoute = route
const multiStepRoute = { route: 'multi_step_loop', needsMemory: false, needsToolUse: false }
const wave = { kind: 'action', action: { type: 'requestMotion', description: 'wave' } }
const turnGoal = { type: 'move', direction: 'left', continuous: true, durationMs: 0, speed: 40, locomotionGoal: { kind: 'relativeTurn', degrees: 90, tolerance: 2 } }

function toolCallReply(
  callsSpec: Array<{ id?: string; name: string; args: Record<string, unknown> }>,
  thinking = 'Considering the next embodied step.',
  content = '',
) {
  return {
    content,
    thinking,
    finishReason: 'tool_calls',
    timings: { cacheN: 420, promptN: 64, predictedN: 32, promptMs: 12, predictedMs: 80 },
    toolCalls: callsSpec.map((item, idx) => ({
      id: item.id ?? `call_${idx + 1}_${randomUUID().slice(0, 6)}`,
      type: 'function',
      function: { name: item.name, arguments: JSON.stringify(item.args) },
    })),
  }
}

// Bootstrap a wave through the real 17-node environment-mode.json to establish
// the gateway's interpretationBody fence, then run the fenced multi-step
// [wave, next] program through robot-active-task-mode.json durable checkpoints.
async function fencedProgram(body: Awaited<ReturnType<typeof simulatedBody>>, next: object) {
  const sessionId = body.snapshot.observation.sessionId
  const f = fixture(sessionId, false, body.snapshot.observation)
  replies.push(
    multiStepRoute,
    toolCallReply([{ id: 'call_boot_wave', name: 'control_posture_or_expression', args: { kind: 'freestyle_gesture', description: 'wave' } }]),
  )
  const initial = await f.run(undefined, { userMessage: 'Wave hello.' })
  const bootstrapId = initial.executionId!
  const bootstrap = f.received.shift()!
  assert.equal(bootstrap.type, 'requestMotion')
  assert.equal(bootstrap.description, 'wave')
  await body.request('action', { action: bootstrap })
  await body.request('complete', { actionId: bootstrap.id })
  const bootstrapFence = body.snapshot.receipts[bootstrap.id].data.interpretationBody
  assert.ok(Array.isArray(bootstrapFence), 'Gateway receipt must carry interpretationBody ownership fence')
  assert.equal(interpretationBody(body.snapshot.observation), JSON.stringify(bootstrapFence))
  replies.push(
    toolCallReply([{ id: 'call_boot_done', name: 'complete_or_park_objective', args: { status: 'completed', summary: 'Completed bootstrap wave.' } }]),
  )
  assert.equal((await f.run(bootstrapId)).status, 'completed')

  const activeTaskGraph = (await loadGraphForMode('robot-active-task', username)).graph
  const runActiveTask = async (executionId?: string) => {
    core.touchEnvironmentSession(sessionId)
    const work = manager.enqueue({ type: 'generic', handler: 'graph.resume',
      resource: executionId ? `execution:${executionId}` : 'local-llm', username, source: 'user', maxAttempts: 1,
      input: { requestId: randomUUID() } })
    assert.ok(manager.claim(work.id))
    const result = await withGraphWork(work, execId => manager.attachExecution(work.id, execId),
      () => runDurableGraph({
        graph: activeTaskGraph,
        executionId,
        context: {
          username, userId: username, sessionId, cognitiveMode: 'environment' as const,
          userMessage: decision.objective, recordPersonaMemory: false,
          activeProgram: { steps: [wave, { kind: 'action', action: next }] },
          activeTaskDecision: decision,
          activeTaskSessionId: sessionId,
          activeTaskInitialState: { stepIndex: 0, updateRevision: 0, evidence: [], interpretationFence: JSON.stringify(bootstrapFence) },
        },
      }),
      async input => manager.enqueue(input))
    let ranCleanup = false
    for (const cleanup of manager.getAllTasks().filter(task => task.handler === 'environment.cancel-owned-work'
      && task.durable?.executionId === result.executionId && task.state === 'queued')) {
      await executeWork(cleanup)
      ranCleanup = true
    }
    manager.complete(work.id, result.status !== 'failed', { status: result.status })
    assert.notEqual(result.status, 'failed', result.error?.stack)
    await new Promise(resolve => setImmediate(resolve))
    if (ranCleanup && result.status === 'waiting' && result.executionId) {
      return runActiveTask(result.executionId)
    }
    return result
  }

  const started = await runActiveTask()
  const id = started.executionId!
  const command = f.received.shift()!
  assert.equal(command.description, 'wave')
  assert.deepEqual(command.metadata?.interpretationBody, bootstrapFence)
  await body.request('action', { action: command })
  await body.request('complete', { actionId: command.id })
  return { f, id, command, runActiveTask }
}

const pairedSkip = !process.env.AINEKIO_SOFTWARE_TEST_GATEWAY
  ? 'Opt-in paired gateway qualification (set AINEKIO_SOFTWARE_TEST_GATEWAY)'
  : false

for (const next of [{ type: 'stop' }, turnGoal]) {
  for (const takeover of ['none', 'manual', 'manual-reconnect'] as const) {
    test(`paired interpreted wave -> ${takeover} -> ${next.type} preserves program ownership through recovered checkpoints`, { skip: pairedSkip }, async () => {
      await withUserContext({ username, userId: username, role: 'owner' }, async () => {
        const body = await simulatedBody()
        await body.request('measurement', { measurement: { yaw: { degrees: 0 } } })
        let f: ReturnType<typeof fixture> | undefined
        let id: string | undefined
        try {
          const started = await fencedProgram(body, next)
          f = started.f; id = started.id
          const ownedFence = body.snapshot.receipts[started.command.id].data.interpretationBody
          if (takeover !== 'none') await body.request('manual')
          if (takeover === 'manual-reconnect') { await body.request('recover'); await body.request('reconnect') }
          const before = body.snapshot.wire.length
          // runActiveTask reopens SQLite and resumes the durable checkpoint.
          await started.runActiveTask(id)
          const later = f.received.shift()!
          assert.equal(later.type, next.type)
          await body.request('action', { action: later })
          if (takeover === 'none') {
            assert.deepEqual(later.metadata?.interpretationBody, ownedFence)
            assert.equal(body.snapshot.wire.length, before + 1)
            if (later.type === 'move') {
              await body.request('complete', { actionId: later.id, kind: 'ack' })
              await body.request('measurement', { measurement: { yaw: { degrees: 90 } } })
              await started.runActiveTask(id)
              const finish = f.received.shift()!
              assert.equal(finish.movementUpdate?.controls.speed, 0)
              await body.request('update', { action: finish })
              await body.request('complete', { sequence: body.snapshot.wire.at(-1).seq, kind: 'ack' })
              await body.request('state')
              await started.runActiveTask(id)
              const pending = openExecutionStore(username)
              try { assert.notEqual(pending.get(id).status, 'completed') } finally { pending.close() }
            }
            await body.request('complete', { actionId: later.id })
            assert.equal((await started.runActiveTask(id)).status, 'completed')
            assert.equal(body.snapshot.receipts[later.id].type, 'completed')
          } else {
            assert.equal(body.snapshot.wire.length, before, 'Neither old Stop nor old movement reaches the body')
            assert.deepEqual(later.metadata?.interpretationBody, ownedFence)
            assert.notEqual(body.snapshot.receipts[later.id].type, 'completed')
            assert.match(body.snapshot.receipts[later.id].message, /ended body owner or session/)
            const store = openExecutionStore(username)
            try { store.cancel(id, { eventId: randomUUID(), kind: 'user_cancelled', payload: {} }) } finally { store.close() }
          }
        } finally { f?.unsubscribe(); await body.close() }
      })
    })
  }
}

for (const disposition of ['cancel', 'steer'] as const) {
  test(`paired spoken Stop routed as ${disposition} reaches cancellation without claiming the original gait stopped`, { skip: pairedSkip }, async () => {
    await withUserContext({ username, userId: username, role: 'owner' }, async () => {
      const body = await simulatedBody()
      await body.request('measurement', { measurement: { yaw: { degrees: 0 } } })
      const f = fixture(body.snapshot.observation.sessionId, false, body.snapshot.observation)
      try {
        assert.ok(body.snapshot.observation.capabilities.actions.includes('move'), 'The real adapter advertises its implemented goal-directed walking route')
        assert.ok(body.snapshot.observation.capabilities.actions.includes('requestMotion'), 'Freestyle remains the gesture owner')
        assert.equal(body.snapshot.observation.capabilities.actions.includes('robotCommand'), false)
        const { beginAuthenticatedRuntime, createSession, selectAuthenticatedSession } = await import('../auth/sessions.js')
        const { getUserByUsername } = await import('../auth/users.js')
        const { recoverDurableExecutions } = await import('../durable-execution/recovery.js')
        beginAuthenticatedRuntime()
        selectAuthenticatedSession(createSession(getUserByUsername(username)!.id, 'owner').id)
        replies.push(
          multiStepRoute,
          toolCallReply([{ id: 'call_turn_1', name: 'move_body', args: { mode: 'relative_turn', degrees: 90, speed: 40 } }]),
        )
        const initial = await f.run(undefined, { userMessage: 'Turn left 90 degrees.' })
        const id = initial.executionId!
        const motion = f.received.shift()!
        assert.equal(motion.type, 'move')
        assert.deepEqual(motion.locomotionGoal, { kind: 'relativeTurn', degrees: 90, tolerance: 8 })
        await body.request('action', { action: motion })
        const walk = body.snapshot.wire.at(-1)
        assert.equal(walk.name, 'walk')
        await body.request('complete', { actionId: motion.id, kind: 'ack' })
        await f.run(id)
        await acknowledgeControls(f, body, id)
        assert.ok(body.snapshot.wire.some((command: any) => command.update === walk.seq), 'Goal steering updates the original Walk owner')
        const beforeStop = body.snapshot.wire.length
        const owned = manager.findTask(task => task.type === 'environment_command' && task.input.id === motion.id)!
        if (disposition === 'cancel') {
          const cancelStore = openExecutionStore(username)
          try {
            cancelStore.cancel(id, { eventId: randomUUID(), kind: 'user_cancelled', payload: { userMessage: 'Stop what you are doing' } })
          } finally { cancelStore.close() }
          // This is the normal Coordinator recovery/reconciliation owner, not
          // a direct emergency-stop call or a test-issued body command.
          await recoverDurableExecutions(manager, 30)
          const cancellation = core.pendingEnvironmentCancellations(f.observation.sessionId).find(item => item.actionId === motion.id)
          assert.ok(cancellation)
          await body.request('cancel', { cancellation })
          await body.request('complete', { sequence: body.snapshot.wire.at(-1).seq, kind: 'ack' })
          await body.request('state', { wait: .1 })
          assert.equal(body.snapshot.receipts[motion.id].type, 'outcome_unknown')
          const store = openExecutionStore(username)
          try {
            assert.equal(store.get(id).status, 'cancelled')
            assert.equal(store.dispatch(owned.durable!.effectId).status, 'outcome_unknown')
          } finally { store.close() }
        } else {
          // Deliver live user steering into the active native tool loop so the
          // reasoning model receives the instruction and selects move_body(stop).
          instruction(id, f.observation.sessionId, 'Stop what you are doing')
          replies.push(() => {
            const steerMessages = calls.at(-1).messages
            const turnToolMsg = steerMessages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'call_turn_1')
            assert.ok(turnToolMsg, 'Active locomotion tool delta must be present on steering turn')
            const turnDelta = JSON.parse(typeof turnToolMsg.content === 'string' ? turnToolMsg.content : turnToolMsg.content[0].text)
            assert.equal(turnDelta.action_id, motion.id)
            assert.equal(turnDelta.status, 'incomplete', 'Steered active gait must report incomplete, never completed or cancelled')
            assert.equal(turnDelta.live_user_steering?.[0]?.text, 'Stop what you are doing')
            return toolCallReply([{ id: 'call_stop_1', name: 'move_body', args: { mode: 'stop' } }], 'User asked to stop immediately.')
          })
          assert.equal((await f.run(id)).status, 'waiting')
          const stop = f.received.shift()!
          assert.equal(stop.type, 'stop')
          await body.request('action', { action: stop })
          await body.request('complete', { actionId: stop.id })
          // Confirm the Stop receipt in the native loop without confusing the
          // Stop acknowledgement with a terminal receipt for the original gait.
          replies.push(() => {
            const postStopMessages = calls.at(-1).messages
            const stopToolMsg = postStopMessages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'call_stop_1')
            assert.ok(stopToolMsg, 'Stop tool receipt must be returned to the reasoning loop')
            const stopDelta = JSON.parse(typeof stopToolMsg.content === 'string' ? stopToolMsg.content : stopToolMsg.content[0].text)
            assert.equal(stopDelta.action_id, stop.id)
            assert.equal(stopDelta.status, 'completed')
            return toolCallReply([{
              id: 'call_done_stop',
              name: 'complete_or_park_objective',
              args: { status: 'completed', summary: `Stop command ${stop.id} acknowledged; this does not establish the original gait outcome.` },
            }], 'Stop command acknowledged; awaiting original gait termination.')
          })
          assert.equal((await f.run(id)).status, 'waiting', 'Original unresolved gait keeps the execution waiting')
          assert.equal(body.snapshot.receipts[stop.id].type, 'completed')
          assert.equal(body.snapshot.receipts[motion.id].type, 'accepted', 'Stop receipt is not the original gait terminal receipt')
          const store = openExecutionStore(username)
          try { assert.equal(store.dispatch(owned.durable!.effectId).status, 'accepted') } finally { store.close() }
        }
        assert.equal(body.snapshot.wire.length, beforeStop + 1, 'Exactly one stop follows the acknowledged motion and steering update; no emergency API is invoked')
        await body.request('complete', { actionId: motion.id, kind: 'cancelled' })
        assert.equal(body.snapshot.receipts[motion.id].type, 'cancelled')
        const settled = openExecutionStore(username)
        try {
          assert.equal(settled.dispatch(owned.durable!.effectId).status, 'completed')
          assert.equal(settled.events(id).filter(event => event.kind === 'physical_result'
            && event.actionId === motion.id && (event.payload as any).feedback.type === 'cancelled').length, 1)
        } finally { settled.close() }
        if (disposition === 'steer') {
          for (const deadline of manager.getAllTasks().filter(task => task.handler === 'environment.active-task-deadline'
            && task.durable?.executionId === id && task.state === 'queued')) {
            if (deadline.notBefore) {
              const waitMs = Date.parse(deadline.notBefore) - Date.now() + 10
              if (waitMs > 0) await new Promise(resolve => setTimeout(resolve, waitMs))
            }
            await executeWork(deadline)
          }
          assert.equal((await f.run(id)).status, 'completed')
        }
        assert.equal(f.received.length, 0, 'Late original reconciliation cannot start another movement')
      } finally { f.unsubscribe(); await body.close() }
    })
  })
}

test('paired manual takeover invalidates a still-pending provider and its late Stop proposal', { skip: pairedSkip }, async () => {
  await withUserContext({ username, userId: username, role: 'owner' }, async () => {
    const body = await simulatedBody()
    await body.request('measurement', { measurement: { yaw: { degrees: 0 } } })
    const f = fixture(body.snapshot.observation.sessionId, false, body.snapshot.observation)
    let release!: () => void, entered!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    const reached = new Promise<void>(resolve => { entered = resolve })
    let worker: Promise<void> | undefined
    let resumeWorkId: string | undefined
    let returned = false
    let workerError: unknown
    try {
      replies.push(
        multiStepRoute,
        toolCallReply([{ id: 'call_turn_manual', name: 'move_body', args: { mode: 'relative_turn', degrees: 90, speed: 40 } }]),
      )
      const started = await f.run(undefined, { userMessage: 'Turn left 90 degrees.' })
      const id = started.executionId!
      const motion = f.received.shift()!
      await body.request('action', { action: motion })
      await body.request('complete', { actionId: motion.id, kind: 'ack' })
      await f.run(id)
      await acknowledgeControls(f, body, id)
      const beforeStop = body.snapshot.wire.length
      instruction(id, f.observation.sessionId, 'Stop what you are doing')
      replies.push(async () => {
        entered()
        await blocked
        returned = true
        return toolCallReply([{ id: 'call_late_stop', name: 'move_body', args: { mode: 'stop' } }], 'Late Stop proposal after manual takeover.')
      })
      const envGraph = (await loadGraphForMode('environment', username)).graph
      const resumeWork = manager.enqueue({ type: 'generic', handler: 'graph.resume', resource: `execution:${id}`,
        username, source: 'user', maxAttempts: 1, input: { requestId: randomUUID(), executionId: id } })
      resumeWorkId = resumeWork.id
      assert.ok(manager.claim(resumeWork.id))
      worker = withGraphWork(resumeWork, execId => manager.attachExecution(resumeWork.id, execId),
        () => runDurableGraph({
          graph: envGraph,
          executionId: id,
          context: { username, userId: username, sessionId: f.observation.sessionId, userMessage: decision.objective,
            cognitiveMode: 'environment' as const, environmentObservation: f.observation, environmentObservationCurrent: true, recordPersonaMemory: false },
        }),
        async input => manager.enqueue(input))
        .then(result => {
          if (result.status === 'failed') workerError = result.error
        })
        .catch(error => { workerError = error })
      await reached
      await body.request('manual')
      await body.request('complete', { actionId: motion.id, kind: 'cancelled' })
      const cancelStore = openExecutionStore(username)
      try {
        cancelStore.cancel(id, { eventId: randomUUID(), kind: 'user_cancelled', payload: { reason: 'Manual takeover' } })
      } finally { cancelStore.close() }
      manager.cancel(resumeWork.id, 'Manual takeover invalidated in-flight reasoning')
      manager.acknowledgeCancellation(resumeWork.id)
      assert.equal(returned, false, 'Provider remains pending after local cancellation releases its slot')
      assert.equal(manager.getTask(resumeWork.id)?.state, 'cancelled')
      assert.equal(f.received.length, 0)
      release()
      await worker
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(returned, true, 'Late provider resolved after cancellation')
      assert.ok(workerError, 'Cancelled durable execution must reject the late provider transition')
      assert.equal(f.received.length, 0, 'Even a late queued Stop proposal cannot override manual control')
      assert.equal(body.snapshot.wire.length, beforeStop + 1, 'Manual takeover adds only its stop; late proposals add no command')
      const settled = openExecutionStore(username)
      try {
        assert.equal(settled.get(id).status, 'cancelled')
        assert.equal(settled.pendingDispatches(id).length, 0)
      } finally { settled.close() }
    } finally {
      release?.()
      await worker
      if (resumeWorkId && manager.getTask(resumeWorkId)?.state === 'leased') {
        manager.complete(resumeWorkId, false, { cancelled: true })
      }
      f.unsubscribe()
      await body.close()
    }
  })
})


test('paired lost terminal receipt and cancellation settle on authenticated reconnect without replaying motion', { skip: pairedSkip }, async () => {
  await withUserContext({ username, userId: username, role: 'owner' }, async () => {
    const body = await simulatedBody()
    await body.request('measurement', { measurement: { yaw: { degrees: 0 } } })
    const f = fixture(body.snapshot.observation.sessionId, false, body.snapshot.observation)
    try {
      replies.push(
        multiStepRoute,
        toolCallReply([{ id: 'call_turn_reconnect', name: 'move_body', args: { mode: 'relative_turn', degrees: 90, speed: 40 } }]),
      )
      const initial = await f.run(undefined, { userMessage: 'Turn left 90 degrees.' })
      const id = initial.executionId!
      const motion = f.received.shift()!
      await body.request('action', { action: motion })
      await body.request('complete', { actionId: motion.id, kind: 'ack' })
      const owned = manager.findTask(task => task.type === 'environment_command' && task.input.id === motion.id)!
      const store = openExecutionStore(username)
      try { store.cancel(id, { eventId: randomUUID(), kind: 'user_cancelled', payload: {} }) } finally { store.close() }
      manager.cancel(owned.id, 'User cancelled the old task')
      const cancellation = core.pendingEnvironmentCancellations(f.observation.sessionId).find(item => item.actionId === motion.id)!
      assert.ok(cancellation)
      await body.request('cancel', { cancellation })
      await body.request('complete', { sequence: body.snapshot.wire.at(-1).seq, kind: 'ack' })
      await body.request('state', { wait: .1 })
      assert.equal(owned.state, 'waiting')
      const unknown = body.snapshot.receipts[motion.id]
      assert.equal(unknown.type, 'outcome_unknown')
      assert.notEqual(unknown.data.executionEnded, true)
      replies.push(oneShotRoute, { response: '', program: { steps: [wave] }, taskDecision: { ...decision, objective: 'Please wave' } })
      const next = await f.run(undefined, { userMessage: 'Please wave' })
      assert.equal(f.received.length, 0, 'The original command is still unresolved before reconnection')
      await body.request('reconnect')
      const ended = body.snapshot.receipts[motion.id]
      assert.equal(ended.type, 'outcome_unknown')
      assert.equal(ended.data.executionEnded, true)
      assert.equal(ended.data.priorOutcome.id, unknown.id)
      assert.equal(owned.state, 'failed')
      assert.equal(manager.hasCurrentBodyLease(owned.id), false)
      const settled = openExecutionStore(username)
      try {
        assert.equal(settled.get(id).status, 'cancelled')
        assert.equal(settled.dispatch(owned.durable!.effectId).status, 'completed')
        assert.equal((settled.findEvent(id, unknown.id)!.payload as any).feedback.type, 'outcome_unknown')
        assert.equal((settled.findEvent(id, ended.id)!.payload as any).feedback.type, 'outcome_unknown')
        assert.equal(settled.events(id).some(event => event.actionId === motion.id
          && (event.payload as any)?.feedback?.type === 'completed'), false)
      } finally { settled.close() }
      core.recordEnvironmentActionResult(ended)
      const replayed = openExecutionStore(username)
      try {
        assert.equal(replayed.events(id).filter(event => event.eventId === ended.id).length, 1)
        assert.equal(replayed.dispatch(owned.durable!.effectId).status, 'completed')
      } finally { replayed.close() }
      const replacement = f.received.shift() ?? core.dispatchEnvironmentActions(f.observation.sessionId, 10)[0]
      assert.equal(replacement.description, 'wave')
      assert.equal(body.snapshot.wire.length, 2, 'Reconnection sends no automatic motion or stop')
      await body.request('action', { action: replacement })
      await body.request('complete', { actionId: replacement.id })
      assert.equal(body.snapshot.wire.length, 3)
      const lateSession = { ...ended, actionId: replacement.id, id: `${replacement.id}-session-ended` }
      core.recordEnvironmentActionResult(lateSession)
      const afterCompleted = openExecutionStore(username)
      try {
        assert.equal(afterCompleted.findEvent(next.executionId!, lateSession.id)?.kind, 'delivery_result')
        const results = afterCompleted.events(next.executionId!).filter(event => event.kind === 'physical_result'
          && event.actionId === replacement.id)
        assert.equal((results.at(-1)!.payload as any).feedback.type, 'completed')
      } finally { afterCompleted.close() }
      await body.request('recover')
      assert.equal(body.snapshot.wire.length, 3, 'Recovery cannot replay either command')
      const late = { ...ended, id: `${ended.id}-late`, type: 'cancelled' as const,
        message: 'Original body cancellation receipt recovered', data: { sequence: ended.data.sequence, epoch: ended.data.epoch } }
      core.recordEnvironmentActionResult(late)
      const reconciled = openExecutionStore(username)
      try {
        assert.equal(reconciled.findEvent(id, late.id)?.parentEventId, ended.id)
        assert.equal((reconciled.findEvent(id, ended.id)!.payload as any).feedback.type, 'outcome_unknown')
      } finally { reconciled.close() }
      assert.equal(f.received.length, 0)
      const cleanup = openExecutionStore(username)
      try { cleanup.cancel(next.executionId!, { eventId: randomUUID(), kind: 'user_cancelled', payload: {} }) } finally { cleanup.close() }
    } finally { f.unsubscribe(); await body.close() }
  })
})

for (const outcome of ['interrupted', 'arrived'] as const) {
  test(`paired missing steering ACK does not block standing-hold stop (${outcome}), fences late steering updates, and admits next backup motion`, { skip: pairedSkip }, async () => {
    await withUserContext({ username, userId: username, role: 'owner' }, async () => {
      const body = await simulatedBody()
      const nowIso = new Date().toISOString()
      const expIso = new Date(Date.now() + 15_000).toISOString()
      const openGrid = {
        available: true,
        schema: 'ainekio-depth-grid-v1',
        rows: 8,
        columns: 8,
        values: new Array<number>(64).fill(1.6),
        valid: new Array<boolean>(64).fill(true),
      }
      await body.request('measurement', {
        measurement: {
          yaw: { degrees: 0 },
          position: { xMetres: 0, yMetres: 0, headingDegrees: 0, expiresAt: expIso, depthSpatial: openGrid },
        },
      })
      const f = fixture(body.snapshot.observation.sessionId, false, body.snapshot.observation)
      try {
        replies.push(
          multiStepRoute,
          toolCallReply([{ id: 'call_turn_73', name: 'move_body', args: { mode: 'relative_turn', degrees: 73, speed: 50 } }]),
        )
        const initial = await f.run(undefined, { userMessage: 'Explore left and back up if needed.' })
        const id = initial.executionId!
        const motion = f.received.shift()!
        assert.equal(motion.type, 'move')
        assert.equal(motion.locomotionGoal?.kind, 'relativeTurn')
        assert.ok(motion.bodyLease?.generation, 'Initial turn claims a body lease generation')

        await body.request('action', { action: motion })
        const walkWire = body.snapshot.wire.at(-1)
        assert.equal(walkWire.name, 'walk')
        await body.request('complete', { actionId: motion.id, kind: 'ack' })
        await f.run(id)

        // Dispatch steering update revision 1 to Body Control, but intentionally omit its wire ACK!
        const steeringUpdate = f.received.shift()!
        assert.ok(steeringUpdate?.movementUpdate, 'Expected initial steering movementUpdate')
        assert.equal(steeringUpdate.movementUpdate.actionId, motion.id)
        assert.equal(steeringUpdate.movementUpdate.revision, 1)
        await body.request('update', { action: steeringUpdate })
        const updateWire = body.snapshot.wire.at(-1)
        assert.equal(updateWire.update, walkWire.seq)

        // Trigger stop while steeringUpdate ACK is still missing (pendingControls is active!)
        if (outcome === 'arrived') {
          await body.request('measurement', { measurement: { yaw: { degrees: 73 } } })
        } else {
          await body.request('measurement', { measurement: { yaw: { degrees: 14, available: false } } })
        }
        await f.run(id)

        assert.equal(f.received.length, 0, 'Must not block behind pendingControls or emit another movementUpdate')
        const cancellation = core.pendingEnvironmentCancellations(f.observation.sessionId).find(item => item.actionId === motion.id)
        assert.ok(cancellation, 'Standing-hold cancellation must be immediately ready for Body Control')

        // Stop reaches Body Control independently without servo release (detach absent/false)
        const wireBeforeStop = body.snapshot.wire.length
        await body.request('cancel', { cancellation })
        assert.equal(body.snapshot.wire.length, wireBeforeStop + 1)
        const stopWire = body.snapshot.wire.at(-1)
        assert.equal(stopWire.t, 'stop')
        assert.notEqual(stopWire.detach, true, 'Standing-hold stop must never release servos')

        // Complete stop + original walk cancelled receipt on Body Control
        await body.request('complete', { sequence: stopWire.seq, kind: 'ack' })
        await body.request('complete', { actionId: motion.id, kind: 'cancelled' })
        assert.equal(body.snapshot.receipts[motion.id].type, 'cancelled')

        // Any delayed/late steering update for the ended move is fenced out by Body Control (in-flight & post-timeout)
        const wireAfterStop = body.snapshot.wire.length
        const lateUpdate1 = {
          ...steeringUpdate,
          id: randomUUID(),
          movementUpdate: { actionId: motion.id, revision: 2, controls: { speed: 60, forward: 100, turn: -50 } },
        }
        const lateSnap1 = await body.request('update', { action: lateUpdate1 })
        assert.equal(body.snapshot.wire.length, wireAfterStop, 'Late steering while update 1 times out emits zero wire commands')
        assert.ok(
          lateSnap1.events.some((ev: any) => ev.type === 'environment.action.update.result' && ev.revision === 2 && ev.status === 'rejected'),
          'In-flight walk-update slot rejects concurrent late steering revision',
        )

        // Even after revision 1 finishes timing out, a delayed steering packet for motion.id is fenced by cancelled receipt / body_command_sequence
        const lateUpdate2 = {
          ...steeringUpdate,
          id: randomUUID(),
          movementUpdate: { actionId: motion.id, revision: 3, controls: { speed: 60, forward: 100, turn: 40 } },
        }
        const lateSnap2 = await body.request('update', { action: lateUpdate2 })
        assert.equal(body.snapshot.wire.length, wireAfterStop, 'Delayed steering after stop is fenced and cannot restart the ended move')
        const lateResult2 = lateSnap2.events.find((ev: any) => ev.type === 'environment.action.update.result' && ev.revision === 3)
        assert.equal(lateResult2?.status, 'rejected')
        assert.match(String(lateResult2?.message), /not active|ongoing walk/)

        // Restore fresh IMU + position telemetry and verify arrived vs interrupted delta + immediate next backup motion admission!
        await body.request('measurement', {
          measurement: {
            yaw: { degrees: outcome === 'arrived' ? 73 : 14, available: true },
            position: { xMetres: 0, yMetres: 0, headingDegrees: outcome === 'arrived' ? 73 : 14, observedAt: nowIso, expiresAt: expIso, depthSpatial: openGrid },
          },
        })
        replies.push(() => {
          const msgs = calls.at(-1).messages
          const turnToolMsg = msgs.find((m: any) => m.role === 'tool' && m.tool_call_id === 'call_turn_73')
          assert.ok(turnToolMsg, 'Turn tool result must be delivered to reasoning loop')
          const turnDelta = JSON.parse(typeof turnToolMsg.content === 'string' ? turnToolMsg.content : turnToolMsg.content[0].text)
          assert.equal(turnDelta.action_id, motion.id)
          if (outcome === 'arrived') {
            assert.equal(turnDelta.status, 'completed', 'Arrived turn stopped via standing-hold cancel must report completed')
            assert.equal(turnDelta.error, undefined)
          } else {
            assert.equal(turnDelta.status, 'failed', 'Interrupted turn must report failed/interrupted, never completed')
            assert.ok(turnDelta.error, 'Interrupted turn must include factual error reason')
          }
          return toolCallReply([{ id: 'call_next_walk_30cm', name: 'move_body', args: { mode: 'walk', direction: 'forward', meters: 0.3, speed: 45 } }])
        })

        assert.equal((await f.run(id)).status, 'waiting')
        // Drain depthDemand visual-read if requested before next walk admission
        for (const readReq of core.dispatchEnvironmentVisualReads(f.observation.sessionId)) {
          core.recordEnvironmentVisualReadResult({
            ...readReq,
            type: 'environment.visual.result',
            vision: {
              operation: readReq.operation,
              consumerId: readReq.consumerId,
              enabled: readReq.enabled,
              locomotionMeasurement: body.snapshot.observation.state.locomotionMeasurement,
            },
          })
        }
        if (f.received.length === 0) {
          await f.run(id)
        }

        const nextMove = f.received.shift()!
        assert.ok(nextMove, 'Next 0.30m walk motion must be admitted and dispatched without bodyLease deadlock')
        assert.equal(nextMove.type, 'move')
        assert.equal(nextMove.direction, 'forward')
        assert.ok(
          (nextMove.bodyLease?.generation ?? 0) > (motion.bodyLease?.generation ?? 0),
          'Next motion claims a fresh bodyLease generation after prior parent + timed-out steering update settled',
        )

        const wireBeforeNextMove = body.snapshot.wire.length
        await body.request('action', { action: nextMove })
        assert.equal(body.snapshot.wire.length, wireBeforeNextMove + 1)
        const nextMoveWire = body.snapshot.wire.at(-1)
        assert.equal(nextMoveWire.name, 'walk')
        assert.equal(nextMoveWire.dir, 'fwd')
        await body.request('complete', { actionId: nextMove.id, kind: 'ack' })

        // Clean up active execution in fixture
        const cleanup = openExecutionStore(username)
        try { cleanup.cancel(id, { eventId: randomUUID(), kind: 'user_cancelled', payload: {} }) } finally { cleanup.close() }
        const nextMoveTask = manager.findTask(task => task.type === 'environment_command' && task.input.id === nextMove.id)
        if (nextMoveTask) {
          manager.cancel(nextMoveTask.id, 'Fixture cleanup')
          manager.acknowledgeCancellation(nextMoveTask.id)
        }
      } finally {
        f.unsubscribe()
        await body.close()
      }
    })
  })
}


test('speech and movement release only their own ended execution and retain unknown results', async () => {
  const { UnifiedQueueManager } = await import('../queue/unified-queue-manager.js')
  const sessionId = `channels-${randomUUID()}`
  const enqueue = (type: string) => manager.enqueue({ type: 'environment_command', handler: 'environment.command',
    resource: `${type}:${sessionId}`, source: 'environment', username,
    input: { id: randomUUID(), sessionId, type, description: type === 'requestMotion' ? 'wave' : undefined } })
  const movement = enqueue('requestMotion'), speech = enqueue('speak')
  assert.ok(manager.claim(movement.id)); assert.ok(manager.claim(speech.id))
  const nextMovement = enqueue('requestMotion'), nextSpeech = enqueue('speak')
  const feedback = (task: typeof speech, ended = false) => core.recordEnvironmentActionResult({
    id: randomUUID(), actionId: task.input.id, type: 'outcome_unknown', timestamp: new Date().toISOString(),
    message: ended ? 'Session ended; physical outcome remains unknown' : 'Disconnected',
    ...(ended ? { data: { executionEnded: true } } : {}),
  })
  feedback(movement); feedback(speech)
  assert.equal(manager.claim(nextMovement.id), null, 'movement keeps its body lease until executionEnded is reported')
  assert.equal(speech.state, 'failed', 'unknown speech outcome settles terminally instead of parking in waiting')
  assert.equal(speech.error?.code, 'outcome_unknown')
  assert.ok(manager.claim(nextSpeech.id), 'replacement speech may proceed immediately after uncertain speech settles')
  assert.equal(manager.claim(nextMovement.id), null, 'replacement speech does not release movement lease')
  feedback(speech, true)
  assert.equal(speech.state, 'failed'); assert.equal(speech.error?.code, 'outcome_unknown')
  assert.equal(manager.claim(nextMovement.id), null)
  feedback(movement, true)
  assert.equal(movement.state, 'failed'); assert.equal(movement.error?.code, 'outcome_unknown')
  assert.ok(manager.claim(nextMovement.id))
  manager.cancel(nextMovement.id); manager.acknowledgeCancellation(nextMovement.id)
  manager.cancel(nextSpeech.id); manager.acknowledgeCancellation(nextSpeech.id)
  const restarted = new UnifiedQueueManager()
  restarted.importState(JSON.parse(JSON.stringify(manager.exportState())))
  assert.equal(restarted.getTask(movement.id)?.state, 'failed')
  assert.equal(restarted.getTask(speech.id)?.state, 'failed')
  assert.equal(restarted.hasCurrentBodyLease(movement.id), false)
  assert.equal(restarted.hasCurrentBodyLease(speech.id), false)
})

function depthGridPosition(
  observedAt: string,
  {
    left,
    center,
    right,
    nearFloor = 0.65,
  }: { left: number; center: number; right: number; nearFloor?: number },
) {
  const values = new Array<number>(64).fill(1.2)
  const valid = new Array<boolean>(64).fill(true)
  for (const row of [2, 3, 4]) {
    for (const col of [0, 1]) values[row * 8 + col] = left
    for (const col of [2, 3, 4, 5]) values[row * 8 + col] = center
    for (const col of [6, 7]) values[row * 8 + col] = right
  }
  for (const row of [5, 6]) {
    for (const col of [2, 3, 4, 5]) values[row * 8 + col] = nearFloor
  }
  return {
    available: true as const,
    source: 'moge2-depth',
    observedAt,
    referenceId: 'depth-obstacle-ref',
    robotId: 'robot',
    xMetres: 0,
    yMetres: 0,
    headingDegrees: 0,
    uncertaintyMetres: null,
    depthSpatial: {
      available: true,
      schema: 'ainekio-depth-grid-v1',
      rows: 8,
      columns: 8,
      values,
      valid,
    },
  }
}

test('distance forward walk halts immediately when center depth clearance is below 0.30m', () => {
  const observedAt = '2026-12-08T17:00:00.000Z'
  const nowMs = Date.parse(observedAt) + 50
  const goal = { kind: 'distance' as const, direction: 'forward' as const, metres: 0.8, tolerance: 0.05 }

  for (const scenario of [
    { left: 0.85, center: 0.22, right: 0.26, expectedTurn: 'left' as const },
    { left: 0.21, center: 0.19, right: 0.78, expectedTurn: 'right' as const },
  ]) {
    const position = depthGridPosition(observedAt, scenario)
    const clearance = summarizeDepthSpatialClearance(position)
    assert.deepEqual(clearance, {
      centerMetres: scenario.center,
      leftMetres: scenario.left,
      rightMetres: scenario.right,
      nearFloorMetres: 0.65,
      openTurnDirection: scenario.expectedTurn,
    })

    const result = evaluateLocomotionGoal(goal, { position }, { position }, nowMs)
    assert.equal(result.reached, false)
    assert.equal(result.forward, 0)
    assert.equal(result.turn, 0)
    assert.match(result.reason ?? '', new RegExp(`Forward path blocked at ${scenario.center.toFixed(2)}m`))
    assert.match(result.reason ?? '', new RegExp(`suggestedTurn=${scenario.expectedTurn}`))
  }

  // Exact 0.30m center clearance is not blocked and continues forward.
  const clearPosition = depthGridPosition(observedAt, { left: 0.8, center: 0.30, right: 0.8 })
  const clearResult = evaluateLocomotionGoal(goal, { position: clearPosition }, { position: clearPosition }, nowMs)
  assert.equal(clearResult.reached, false)
  assert.equal(clearResult.forward, 100)
  assert.equal(clearResult.turn, 0)
  assert.equal(clearResult.reason, undefined)
})

test('approach steers around a close center obstacle below 0.30m when an open side has at least 0.30m clearance', () => {
  const observedAt = '2026-12-08T17:00:00.000Z'
  const nowMs = Date.parse(observedAt) + 50
  const approachGoal = {
    kind: 'approach' as const,
    target: {
      frameId: 'frame-approach-1',
      frameTimestamp: observedAt,
      box: { x: 0.35, y: 0.25, width: 0.3, height: 0.3 },
      trackId: 'trk-1',
      groundContact: { x: 0.5, y: 0.55 },
    },
    proximity: { kind: 'metric' as const, metres: 0.45, tolerance: 0.05 },
  }
  const target = {
    available: true as const,
    source: 'moge2-target',
    robotId: 'robot',
    referenceId: 'depth-obstacle-ref',
    observedAt,
    frameId: 'frame-approach-1',
    trackId: 'trk-1',
    rangeMetres: 1.1,
    horizontalOffset: 0.05,
    groundContact: { x: 0.5, y: 0.55 },
    uncertaintyMetres: null,
  }

  for (const scenario of [
    { left: 0.75, center: 0.24, right: 0.20, expectedSide: 'left' as const },
    { left: 0.22, center: 0.24, right: 0.30, expectedSide: 'right' as const },
  ]) {
    const position = depthGridPosition(observedAt, scenario)
    const result = evaluateLocomotionGoal(approachGoal, { position, target }, { position, target }, nowMs)
    assert.equal(result.reached, false)
    assert.equal(result.forward, 0)
    assert.equal(result.turn, 0)
    assert.match(result.reason ?? '', new RegExp(`Forward path blocked at ${scenario.center.toFixed(2)}m.*suggestedTurn=${scenario.expectedSide}`))
    assert.equal(result.progress.obstacleAvoidanceTurn, undefined)
  }
})

test('approach halts at a close wall when center, left, and right clearances are all below 0.30m', () => {
  const observedAt = '2026-12-08T17:00:00.000Z'
  const nowMs = Date.parse(observedAt) + 50
  const approachGoal = {
    kind: 'approach' as const,
    target: {
      frameId: 'frame-wall-1',
      frameTimestamp: observedAt,
      box: { x: 0.35, y: 0.25, width: 0.3, height: 0.3 },
      trackId: 'trk-wall',
    },
    proximity: { kind: 'imageRelative' as const, boxHeight: 0.65, tolerance: 0.05 },
  }
  const target = {
    available: true as const,
    source: 'detector-target',
    robotId: 'robot',
    referenceId: 'depth-obstacle-ref',
    observedAt,
    frameId: 'frame-wall-1',
    trackId: 'trk-wall',
    boxHeight: 0.3,
    horizontalOffset: 0,
    uncertaintyMetres: null,
  }

  for (const scenario of [
    { left: 0.24, center: 0.18, right: 0.22, expectedTurn: 'left' as const },
    { left: 0.19, center: 0.17, right: 0.28, expectedTurn: 'right' as const },
  ]) {
    const position = depthGridPosition(observedAt, scenario)
    const result = evaluateLocomotionGoal(approachGoal, { position, target }, { position, target }, nowMs)
    assert.equal(result.reached, false)
    assert.equal(result.forward, 0)
    assert.equal(result.turn, 0)
    assert.match(result.reason ?? '', new RegExp(`Forward path blocked at ${scenario.center.toFixed(2)}m`))
    assert.match(result.reason ?? '', new RegExp(`suggestedTurn=${scenario.expectedTurn}`))
    assert.equal(result.progress.obstacleAvoidanceTurn, undefined)
  }
})

test('hasFreshDepthSpatial and evaluateLocomotionGoal preserve <0.30m obstacle clearance across landmark odometry dropouts', () => {
  const observedAt = '2026-12-08T17:00:00.000Z'
  const expiresAt = '2026-12-08T17:00:05.000Z'
  const nowMs = Date.parse(observedAt) + 50
  const expiredNowMs = Date.parse(expiresAt) + 50

  const lostOdometryWall = {
    ...depthGridPosition(observedAt, { left: 0.22, center: 0.18, right: 0.80 }),
    available: false as const,
    expiresAt,
    reason: 'Camera tracking lost; new local reference established',
  }
  assert.equal(hasFreshDepthSpatial(lostOdometryWall, nowMs), true)
  assert.equal(hasFreshDepthSpatial(lostOdometryWall, expiredNowMs), false)
  assert.equal(hasFreshDepthSpatial({ ...lostOdometryWall, frameCurrent: false } as any, nowMs), false)

  // 1. Forward distance goal surfaces obstacle block even when landmark odometry dropped on a close blank wall
  const distanceGoal = { kind: 'distance' as const, direction: 'forward' as const, metres: 0.6, tolerance: 0.05 }
  const initialPos = depthGridPosition(observedAt, { left: 1.2, center: 1.2, right: 1.2 })
  const blockedDistance = evaluateLocomotionGoal(
    distanceGoal,
    { position: lostOdometryWall },
    { position: initialPos },
    nowMs,
  )
  assert.equal(blockedDistance.reached, false)
  assert.equal(blockedDistance.forward, 0)
  assert.equal(blockedDistance.turn, 0)
  assert.match(blockedDistance.reason ?? '', /Forward path blocked at 0\.18m/)
  assert.match(blockedDistance.reason ?? '', /suggestedTurn=right/)
  assert.equal((blockedDistance.progress.clearance as any)?.centerMetres, 0.18)

  // Expired depthSpatial does not produce a false obstacle block; returns tracking-lost reason instead
  const expiredDistance = evaluateLocomotionGoal(
    distanceGoal,
    { position: lostOdometryWall },
    { position: initialPos },
    expiredNowMs,
  )
  assert.equal(expiredDistance.reason, 'Camera tracking lost; new local reference established')

  // 2. Approach goal steers around close wall or halts even when position.available === false
  const approachGoal = {
    kind: 'approach' as const,
    target: {
      frameId: 'frame-wall-dropout',
      frameTimestamp: observedAt,
      box: { x: 0.35, y: 0.25, width: 0.3, height: 0.3 },
      trackId: 'trk-dropout',
    },
    proximity: { kind: 'imageRelative' as const, boxHeight: 0.65, tolerance: 0.05 },
  }
  const target = {
    available: true as const,
    source: 'detector-target',
    robotId: 'robot',
    referenceId: 'depth-obstacle-ref',
    observedAt,
    expiresAt,
    frameId: 'frame-wall-dropout',
    trackId: 'trk-dropout',
    boxHeight: 0.3,
    horizontalOffset: 0,
    uncertaintyMetres: null,
  }

  const steeredApproach = evaluateLocomotionGoal(
    approachGoal,
    { position: lostOdometryWall, target },
    { position: initialPos, target },
    nowMs,
  )
  assert.equal(steeredApproach.reached, false)
  assert.equal(steeredApproach.forward, 0)
  assert.equal(steeredApproach.turn, 0)
  assert.match(steeredApproach.reason ?? '', /Forward path blocked at 0\.18m.*suggestedTurn=right/)
  assert.equal(steeredApproach.progress.obstacleAvoidanceTurn, undefined)

  const deadEndWall = {
    ...depthGridPosition(observedAt, { left: 0.20, center: 0.18, right: 0.24 }),
    available: false as const,
    expiresAt,
    reason: 'Camera tracking lost; new local reference established',
  }
  const haltedApproach = evaluateLocomotionGoal(
    approachGoal,
    { position: deadEndWall, target },
    { position: initialPos, target },
    nowMs,
  )
  assert.equal(haltedApproach.reached, false)
  assert.equal(haltedApproach.forward, 0)
  assert.equal(haltedApproach.turn, 0)
  assert.match(haltedApproach.reason ?? '', /Forward path blocked at 0\.18m/)
  assert.match(haltedApproach.reason ?? '', /suggestedTurn=right/)
})

test('summarizeDepthSpatialClearance catches thin chair/tripod legs and low crossbars without false-halting on a single outlier cell', () => {
  const observedAt = '2026-12-09T16:00:00.000Z'
  const nowMs = Date.parse(observedAt) + 50
  const distanceGoal = { kind: 'distance' as const, direction: 'forward' as const, metres: 0.8, tolerance: 0.05 }
  const approachGoal = {
    kind: 'approach' as const,
    target: {
      frameId: 'frame-thin-leg',
      frameTimestamp: observedAt,
      box: { x: 0.35, y: 0.25, width: 0.3, height: 0.3 },
      trackId: 'trk-thin-leg',
      groundContact: { x: 0.5, y: 0.55 },
    },
    proximity: { kind: 'metric' as const, metres: 0.45, tolerance: 0.05 },
  }
  const target = {
    available: true as const,
    source: 'moge2-target',
    robotId: 'robot',
    referenceId: 'depth-obstacle-ref',
    observedAt,
    frameId: 'frame-thin-leg',
    trackId: 'trk-thin-leg',
    rangeMetres: 1.5,
    horizontalOffset: 0,
    groundContact: { x: 0.5, y: 0.55 },
    uncertaintyMetres: null,
  }

  const makeCustomGridPosition = (fillMetres: number, overrides: Array<[number, number, number]>) => {
    const values = new Array<number>(64).fill(fillMetres)
    const valid = new Array<boolean>(64).fill(true)
    for (const [r, c, v] of overrides) {
      values[r * 8 + c] = v
    }
    return {
      available: true as const,
      source: 'moge2-depth',
      observedAt,
      referenceId: 'depth-obstacle-ref',
      robotId: 'robot',
      xMetres: 0,
      yMetres: 0,
      headingDegrees: 0,
      uncertaintyMetres: null,
      depthSpatial: {
        available: true,
        schema: 'ainekio-depth-grid-v1',
        rows: 8,
        columns: 8,
        values,
        valid,
      },
    }
  }

  // 1. Vertical tripod/chair leg: 4 cells at 0.22m in col 3, rows [2,3,4,5] against 3.50m background,
  //    with left open (3.50m) and right narrower (0.90m) -> halts forward walk and steers approach left.
  const verticalLegPos = makeCustomGridPosition(3.50, [
    [2, 3, 0.22], [3, 3, 0.22], [4, 3, 0.22], [5, 3, 0.22],
    [2, 6, 0.90], [3, 6, 0.90], [4, 6, 0.90], [5, 6, 0.90],
    [2, 7, 0.90], [3, 7, 0.90], [4, 7, 0.90], [5, 7, 0.90],
  ])
  const verticalClearance = summarizeDepthSpatialClearance(verticalLegPos)
  assert.ok(verticalClearance)
  assert.equal(verticalClearance.centerMetres, 0.22)
  assert.equal(verticalClearance.openTurnDirection, 'left')
  const haltedVerticalWalk = evaluateLocomotionGoal(distanceGoal, { position: verticalLegPos }, { position: verticalLegPos }, nowMs)
  assert.equal(haltedVerticalWalk.forward, 0)
  assert.equal(haltedVerticalWalk.turn, 0)
  assert.match(haltedVerticalWalk.reason ?? '', /Forward path blocked at 0\.22m/)
  const steeredVerticalApproach = evaluateLocomotionGoal(approachGoal, { position: verticalLegPos, target }, { position: verticalLegPos, target }, nowMs)
  assert.equal(steeredVerticalApproach.forward, 0)
  assert.equal(steeredVerticalApproach.turn, 0)
  assert.match(steeredVerticalApproach.reason ?? '', /Forward path blocked at 0\.22m.*suggestedTurn=left/)
  assert.equal(steeredVerticalApproach.progress.obstacleAvoidanceTurn, undefined)

  // 2. Low chair crossbar: 4 cells at 0.22m in row 5, cols [2,3,4,5] against 3.50m background,
  //    with right open (3.50m) and left narrower (0.80m) -> halts both forward walk and approach cleanly.
  const crossbarPos = makeCustomGridPosition(3.50, [
    [5, 2, 0.22], [5, 3, 0.22], [5, 4, 0.22], [5, 5, 0.22],
    [2, 0, 0.80], [3, 0, 0.80], [4, 0, 0.80], [5, 0, 0.80],
    [2, 1, 0.80], [3, 1, 0.80], [4, 1, 0.80], [5, 1, 0.80],
  ])
  const crossbarClearance = summarizeDepthSpatialClearance(crossbarPos)
  assert.ok(crossbarClearance)
  assert.equal(crossbarClearance.centerMetres, 0.22)
  assert.equal(crossbarClearance.openTurnDirection, 'right')
  const haltedCrossbarWalk = evaluateLocomotionGoal(distanceGoal, { position: crossbarPos }, { position: crossbarPos }, nowMs)
  assert.equal(haltedCrossbarWalk.forward, 0)
  assert.equal(haltedCrossbarWalk.turn, 0)
  assert.match(haltedCrossbarWalk.reason ?? '', /Forward path blocked at 0\.22m/)
  const steeredCrossbarApproach = evaluateLocomotionGoal(approachGoal, { position: crossbarPos, target }, { position: crossbarPos, target }, nowMs)
  assert.equal(steeredCrossbarApproach.forward, 0)
  assert.equal(steeredCrossbarApproach.turn, 0)
  assert.match(steeredCrossbarApproach.reason ?? '', /Forward path blocked at 0\.22m.*suggestedTurn=right/)
  assert.equal(steeredCrossbarApproach.progress.obstacleAvoidanceTurn, undefined)

  // 3. Single noisy outlier cell (1 of 16 cells at 0.15m, 15 cells at 2.50m) does NOT false-halt!
  const outlierPos = makeCustomGridPosition(2.50, [[3, 3, 0.15]])
  const outlierClearance = summarizeDepthSpatialClearance(outlierPos)
  assert.ok(outlierClearance)
  assert.equal(outlierClearance.centerMetres, 2.50)
  const clearWalk = evaluateLocomotionGoal(distanceGoal, { position: outlierPos }, { position: outlierPos }, nowMs)
  assert.equal(clearWalk.forward, 100)
  assert.equal(clearWalk.turn, 0)
  assert.equal(clearWalk.reason, undefined)
})
