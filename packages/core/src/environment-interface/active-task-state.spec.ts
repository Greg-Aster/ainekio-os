import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import type { ActiveTaskState, EnvironmentTaskProgram } from './active-task.js'
import type { EnvironmentFeedback, EnvironmentObservation } from './types.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-task-state-'))
process.env.METAHUMAN_ROOT = root
globalThis.fetch = async () => { throw new Error('State tests prohibit network') }
const { eventBus } = await import('../infrastructure/event-bus/client.js')
eventBus.disconnect()
const { setAuditEnabled } = await import('../audit.js')
setAuditEnabled(false)
await import('../index.js')
const { recordEnvironmentObservation, subscribeEnvironmentActions, setEnvironmentBridgeEnabled } = await import('./store.js')
const { environmentActiveTaskStepNode: step, environmentActiveTaskWaitNode: wait } = await import('../nodes/environment/active-task.node.js')
after(() => fs.rmSync(root, { recursive: true, force: true }))

const decision = { outcome: 'act', objective: 'Find the red cup', completionCriteria: 'Identify the red cup in a fresh image',
  requiredCompletionBasis: 'visual_observation', reason: 'Owner request', objectiveComplete: false }
const motion = { type: 'move' as const, continuous: true, direction: 'forward' as const, speed: 60, forward: 80, turn: 20 }
const program: EnvironmentTaskProgram = { steps: [{ kind: 'action', action: motion }] }
const observation: EnvironmentObservation = { environmentId: 'fixture', adapter: 'ainekio-gateway', sessionId: 'state-fixture',
  timestamp: new Date().toISOString(), capabilities: { actions: ['move', 'captureImage', 'stop', 'requestMotion'] },
  state: { activeMovementUpdates: { version: 1, available: true, gatewayInstance: 'gateway', robotId: 'p4', epoch: 1,
    maxValidityMs: 2000, maxInFlight: 1, controls: ['speed', 'forward', 'turn'] } } }
recordEnvironmentObservation(observation)

function fixture(activeProgram = program) {
  const dispatches: any[] = []
  const statusEffects: any[] = []
  let task: any = null
  const context = { username: 'fixture', activeProgram, activeTaskDecision: decision, activeTaskSessionId: observation.sessionId,
    graphExecution: { executionId: 'execution', occurrenceId: 'occurrence', task: () => task,
      recordTask: (value: unknown) => { task = value }, recordFrames: () => {},
      dispatch: (value: any) => { (value.kind === 'robot_status' ? statusEffects : dispatches).push(value); return { effectId: `effect-${dispatches.length}` } },
      pendingEvents: () => [], waitForEvent: () => { throw new Error('WAIT') } } } as never
  const state: ActiveTaskState = { stepIndex: 0, evidence: [], updateRevision: 0, action: motion, motionId: 'motion', accepted: true }
  const first = activeProgram.steps[0]
  const goal = (first?.kind === 'action' ? first.action : first?.kind === 'behavior' ? first.motion : null)?.locomotionGoal
  if (goal?.kind === 'distance' || goal?.kind === 'visual' || (goal?.kind === 'approach' || goal?.kind === 'follow') && goal.proximity.kind === 'metric')
    state.depthDemand = { consumerId: 'already-running-navigation', ready: true }
  const advance = async (value: ActiveTaskState) => (await step.execute({ state: value }, context, {})).state as ActiveTaskState
  const receive = async (value: ActiveTaskState, actionId: string, type: EnvironmentFeedback['type'], data?: Record<string, unknown>) => {
    const feedback: EnvironmentFeedback = { id: `${actionId}-${type}`, actionId, type, message: `Explicit ${type}`, timestamp: new Date().toISOString(), data }
    return (await wait.execute({ state: { ...value, pendingEvents: [{ kind: 'physical_result', actionId, payload: { feedback } }] } }, context, {})).state as ActiveTaskState
  }
  return { state, advance, receive, context, dispatches, statusEffects, task: () => task }
}

test('steering has separate desired, pending and acknowledged controls', async () => {
  const f = fixture()
  const sent = await f.advance(f.state)
  assert.equal(sent.acknowledgedControls, undefined)
  assert.equal(sent.desiredControls, JSON.stringify({ speed: 60, forward: 80, turn: 20 }))
  assert.equal(sent.pendingControls?.commandId, f.dispatches[0].actionId)
  const acknowledged = await f.receive(sent, sent.pendingControls!.commandId, 'completed')
  assert.equal(acknowledged.acknowledgedControls, sent.desiredControls)
  assert.equal(acknowledged.pendingControls, undefined)
  assert.equal(acknowledged.done, undefined, 'Control acknowledgement cannot complete motion or the goal')
})

test('a terminal motion receipt is projected as physical evidence while its earlier steering receipt is retained', async () => {
  const f = fixture()
  const sent = await f.advance(f.state)
  const acknowledged = await f.receive(sent, sent.pendingControls!.commandId, 'completed')
  const moved = await f.receive(acknowledged, 'motion', 'completed')
  const final = await f.advance(moved)
  assert.equal(final.steeringResult?.actionId, sent.pendingControls!.commandId)
  assert.equal(f.task().actionId, 'motion')
  assert.equal(f.task().feedback.actionId, 'motion', 'Control acceptance must not replace the physical result')
  assert.equal(f.task().selectedAction.type, 'move', 'The terminal receipt retains the action it actually describes')
  assert.equal(final.action, undefined, 'Retaining receipt attribution does not retain active motion')
})

test('failed steering is visible without suppressing an explicitly renewed attempt', async () => {
  const f = fixture()
  const sent = await f.advance(f.state)
  const failed = await f.receive(sent, f.dispatches[0].actionId, 'failed')
  assert.equal(failed.steeringResult?.type, 'failed')
  assert.equal(failed.acknowledgedControls, undefined)
  await f.advance(failed)
  assert.equal(f.task().feedback.message, 'Explicit failed')
  assert.equal(f.dispatches.length, 1, 'A failure must not create a tight retry loop')
  const renewed = await f.advance({ ...failed, retrySteering: true })
  assert.equal(f.dispatches.length, 2)
  assert.equal(renewed.pendingControls?.revision, 2)
})

test('unknown or expired delivery blocks steering until its correlated terminal result', async () => {
  for (const type of ['outcome_unknown', 'expired'] as const) {
    const f = fixture()
    const sent = await f.advance(f.state)
    const uncertain = await f.receive(sent, f.dispatches[0].actionId, type)
    assert.equal(uncertain.steeringResult?.type, type)
    if (type === 'outcome_unknown') {
      assert.equal(uncertain.pendingControls?.commandId, f.dispatches[0].actionId)
      await f.advance({ ...uncertain, retrySteering: true })
      assert.equal(f.dispatches.length, 1)
      const reconciled = await f.receive(uncertain, f.dispatches[0].actionId, 'completed')
      assert.equal(reconciled.pendingControls, undefined)
      assert.equal(reconciled.acknowledgedControls, sent.desiredControls)
    }
  }
})

test('new desired controls do not become acknowledged by an older pending reply', async () => {
  const f = fixture()
  const sent = await f.advance(f.state)
  const revisedProgram: EnvironmentTaskProgram = { steps: [{ kind: 'action', action: { ...motion, turn: -30 } }] }
  const revised = fixture(revisedProgram)
  const pending = await revised.advance(sent)
  const acknowledged = await revised.receive(pending, f.dispatches[0].actionId, 'completed')
  assert.notEqual(acknowledged.acknowledgedControls, pending.desiredControls)
  await revised.advance(acknowledged)
  assert.equal(revised.dispatches[0].payload.input.movementUpdate.controls.turn, -30)
  await assert.rejects(() => revised.receive(acknowledged, 'unrelated-command', 'completed'), /WAIT/)
})

test('unsupported steering is an explicit planner result with no dispatch', async () => {
  recordEnvironmentObservation({ ...observation, state: { activeMovementUpdates: { version: 2, available: false } } })
  try {
    const f = fixture()
    const state = await f.advance(f.state)
    assert.equal(f.dispatches.length, 0)
    assert.equal(state.steeringResult?.type, 'rejected')
    assert.match(f.task().feedback.message, /steering.*v1/i)
  } finally { recordEnvironmentObservation(observation) }
})

test('capture receipt alone never satisfies a visual objective', async () => {
  const capture: EnvironmentTaskProgram = { steps: [{ kind: 'action', action: { type: 'captureImage' } }] }
  const f = fixture(capture)
  const state = { ...f.state, action: { type: 'captureImage' as const }, snapshotId: 'motion' }
  const captured = await f.receive(state, 'motion', 'completed')
  assert.equal(captured.stepIndex, 0)
  assert.equal(captured.done, undefined)
  assert.equal(captured.captureCompleted, true)
})

for (const action of [{ type: 'stop' as const }, { type: 'captureImage' as const }]) {
  test(`${action.type} program completion cannot establish a requested stretch`, async () => {
    const f = fixture({ steps: [{ kind: 'action', action }] })
    Object.assign(f.context, { activeTaskDecision: { outcome: 'act', objective: 'Perform the requested stretch.',
      completionCriteria: 'The requested stretch has a correlated physical effect.',
      requiredCompletionBasis: 'action_result', continuationPolicy: 'none', reason: 'Requested movement', objectiveComplete: false } })
    const state = await f.advance({ stepIndex: 1, updateRevision: 0, evidence: ['Selected action completed'],
      completedActionId: 'selected-action', feedback: { id: 'result', actionId: 'selected-action',
        type: 'completed', timestamp: new Date().toISOString(), message: action.type === 'stop' ? 'ack' : 'image captured' } })
    assert.equal(state.done, true)
    assert.equal(state.objectiveComplete, false)
    assert.equal(f.task().decision.outcome, 'act')
    assert.equal(f.task().decision.objectiveComplete, false)
    assert.equal(f.task().feedback.message, state.feedback?.message)
    assert.equal(f.dispatches.length, 0, 'Returned evidence does not execute an alternative program')
  })
}

test('program completion preserves a model-authored goal assessment and its evidence', async () => {
  const f = fixture({ steps: [{ kind: 'action', action: { type: 'stop' } }] })
  const assessed = { ...decision, outcome: 'complete', objectiveComplete: true,
    completionEvidence: 'The selected observation establishes the goal criterion.' }
  Object.assign(f.context, { activeTaskDecision: assessed })
  const state = await f.advance({ stepIndex: 1, updateRevision: 0, evidence: ['Stop acknowledged'] })
  assert.equal(state.done, true)
  assert.equal(state.objectiveComplete, true)
  assert.equal(f.task().decision.outcome, 'complete')
  assert.equal(f.task().decision.objectiveComplete, true)
  assert.equal(f.task().decision.completionEvidence, assessed.completionEvidence)
})

for (const basis of ['action_result', 'visual_observation', 'environment_state', 'response']) {
  test(`a finished finite program retains its objective decision (${basis})`, async () => {
    const f = fixture()
    Object.assign(f.context, { activeTaskDecision: { ...decision, requiredCompletionBasis: basis, continuationPolicy: 'none' } })
    const received = await f.receive(f.state, 'motion', 'completed')
    const state = await f.advance(received)
    assert.equal(state.done, true)
    assert.equal(state.objectiveComplete, false)
    assert.equal(f.task().decision.objective, decision.objective)
    assert.equal(f.task().decision.outcome, decision.outcome)
    assert.equal(f.task().actionStatus, 'completed', 'Physical result is independent of remaining objective interpretation')
    assert.deepEqual(f.task().feedback, { actionId: 'motion', type: 'completed', message: 'Explicit completed', observedAt: received.feedback!.timestamp })
    assert.equal(f.dispatches.length, 0)
    assert.deepEqual(await f.advance(state), state, 'Re-entry preserves the settled result without dispatch')
  })
}

test('multi-step program completion waits for every selected action and retains objective assessment', async () => {
  const f = fixture({ steps: [
    { kind: 'action', action: { type: 'requestMotion', description: 'bow' } },
    { kind: 'action', action: { type: 'requestMotion', description: 'wave' } },
  ] })
  Object.assign(f.context, { activeTaskDecision: { ...decision, requiredCompletionBasis: 'action_result', continuationPolicy: 'none' } })
  await assert.rejects(() => f.receive(f.state, 'unrelated', 'completed'), /WAIT/)
  const first = await f.receive(f.state, 'motion', 'completed')
  assert.equal(first.stepIndex, 1)
  assert.notEqual(first.objectiveComplete, true)
  const second = await f.receive({ ...first, motionId: 'second', action: { type: 'requestMotion', description: 'wave' } }, 'second', 'completed')
  const final = await f.advance(second)
  assert.equal(final.done, true)
  assert.equal(final.objectiveComplete, false)
  assert.equal(final.evidence.length, 2)
  assert.equal(f.task().feedback.actionId, 'second')
})

for (const type of ['failed', 'rejected', 'expired', 'cancelled', 'outcome_unknown'] as const) {
  test(`finite receipt objective does not complete on ${type}`, async () => {
    const f = fixture({ steps: [{ kind: 'action', action: { type: 'requestMotion', description: 'bow' } }] })
    Object.assign(f.context, { activeTaskDecision: { ...decision, requiredCompletionBasis: 'action_result', continuationPolicy: 'none' } })
    const result = await f.receive({ ...f.state, action: { type: 'requestMotion', description: 'bow' } }, 'motion', type)
    const final = await f.advance(result)
    assert.equal(final.objectiveComplete, false)
    assert.equal(f.task().decision.outcome, decision.outcome, 'The actual action failure does not select another objective outcome')
    assert.equal(f.task().actionStatus, type)
    assert.equal(f.task().feedback.type, type)
    assert.equal(f.dispatches.length, 0)
  })
}

test('bounded objectives remain open after one program returns', async () => {
  const f = fixture()
  Object.assign(f.context, { activeTaskDecision: { ...decision, requiredCompletionBasis: 'action_result', continuationPolicy: 'bounded' } })
  const result = await f.advance(await f.receive(f.state, 'motion', 'completed'))
  assert.equal(result.done, true)
  assert.equal(result.objectiveComplete, false)
  assert.equal(f.task().decision.outcome, decision.outcome)
})

test('a failed program preserves the selected goal decision without manufacturing continued pursuit', async () => {
  const f = fixture({ steps: [{ kind: 'action', action: { type: 'requestMotion', description: 'bow' } }] })
  Object.assign(f.context, { activeTaskDecision: { ...decision, requiredCompletionBasis: 'action_result', continuationPolicy: 'bounded' } })
  const result = await f.advance(await f.receive({ ...f.state, action: { type: 'requestMotion', description: 'bow' } }, 'motion', 'rejected'))
  assert.equal(result.done, true)
  assert.equal(result.objectiveComplete, false)
  assert.equal(f.task().decision.outcome, decision.outcome)
  assert.equal(f.task().feedback.type, 'rejected')
  assert.deepEqual(await f.advance(result), result)
  assert.equal(f.dispatches.length, 0, 'A retained goal does not dispatch another program on re-entry')
})

test('cancelled task state cannot consume late results or dispatch more work', async () => {
  const f = fixture()
  const sent = await f.advance(f.state)
  const result = await wait.execute({ state: { ...sent, done: true,
    pendingEvents: [{ kind: 'physical_result', actionId: f.dispatches[0].actionId, payload: { feedback: { type: 'completed' } } }] } }, f.context, {})
  assert.equal(result.continue, false)
  assert.equal(result.state.acknowledgedControls, undefined)
  await f.advance({ ...sent, done: true })
  assert.equal(f.dispatches.length, 1)
})

for (const imageFirst of [false, true]) {
  test(`capture completes its own step with receipt and image (imageFirst=${imageFirst})`, async () => {
    const capture: EnvironmentTaskProgram = { steps: [
      { kind: 'action', action: { type: 'captureImage' } },
      { kind: 'action', action: { type: 'requestMotion', description: 'wave' } },
    ] }
    const f = fixture(capture)
    let state: ActiveTaskState = { ...f.state, action: { type: 'captureImage' }, snapshotId: 'motion' }
    const image = { id: 'frame', timestamp: new Date().toISOString(), dataUrl: 'data:image/jpeg;base64,/9j/2Q==', metadata: { actionId: 'motion' } }
    const receiveImage = async () => { state = (await wait.execute({ state: { ...state, pendingEvents: [{ kind: 'observation_received',
      actionId: 'motion', payload: { environmentObservation: { ...observation, visual: image } } }] } }, f.context, {})).state }
    if (imageFirst) await receiveImage()
    else state = await f.receive(state, 'motion', 'completed')
    assert.equal(state.stepIndex, 0, 'Neither receipt nor image alone advances a capture')
    if (imageFirst) state = await f.receive(state, 'motion', 'completed')
    else await receiveImage()
    assert.equal(state.stepIndex, 1)
    assert.deepEqual(state.capturedFrameIds, ['frame'])
    assert.match(state.evidence[0], /frame/)
    assert.equal(f.dispatches.length, 0, 'Capture completion does not ask a model to prove later steps')
    // The integration test covers dispatch; here supply the later action receipt.
    state = await f.receive({ ...state, action: { type: 'requestMotion', description: 'wave' }, motionId: 'wave-action' }, 'wave-action', 'completed')
    state = await f.advance(state)
    assert.equal(state.done, true)
    assert.equal(state.objectiveComplete, false, 'The model-owned result review still receives captured evidence')
  })
}

test('duplicate and reordered update replies cannot acknowledge a newer revision', async () => {
  const f = fixture()
  const sent = await f.advance(f.state)
  const first = sent.pendingControls!
  const acknowledged = await f.receive(sent, first.commandId, 'completed')
  const second = { ...acknowledged, pendingControls: { ...first, commandId: 'new-command', revision: 2, controls: '{"turn":-20}' } }
  await assert.rejects(() => f.receive(second, first.commandId, 'completed'), /WAIT/)
  await assert.rejects(() => f.receive(second, 'new-command', 'completed', { movementUpdate: {
    version: 1, sessionId: observation.sessionId, actionId: 'motion', revision: 1 } }), /WAIT/)
  assert.equal(second.pendingControls.revision, 2)
  assert.equal(second.acknowledgedControls, first.controls)
})

test('stale image correlation is explicit before remote admission', async () => {
  const f = fixture({ steps: [{ kind: 'action', action: { type: 'captureImage' } }] })
  const state = { ...f.state, action: { type: 'captureImage' as const }, snapshotId: 'snapshot', captureRequestedAt: new Date().toISOString(),
    pendingEvents: [{ kind: 'observation_received', actionId: 'snapshot', payload: { environmentObservation: {
      ...observation, visual: { id: 'old', timestamp: '2020-01-01T00:00:00Z', dataUrl: 'data:image/jpeg;base64,/9j/2Q==' } } } }] }
  const received = (await wait.execute({ state }, f.context, {})).state as ActiveTaskState
  const final = await f.advance(received)
  assert.equal(final.perceptionOutcome, 'stale')
  assert.equal(final.objectiveComplete, false)
  assert.equal(f.dispatches.length, 0)
})

test('description-based motion is admitted through the bridge and user steering remains responsive', async t => {
  recordEnvironmentObservation({ ...observation, state: { ...observation.state, body: { authenticated: true } } })
  setEnvironmentBridgeEnabled(true)
  const disconnect = subscribeEnvironmentActions(observation.sessionId, () => {})
  t.after(() => { disconnect(); recordEnvironmentObservation(observation) })
  const f = fixture({ steps: [{ kind: 'action', action: { type: 'requestMotion', description: 'Wave at the owner' } }] })
  const pending = await f.advance({ stepIndex: 0, updateRevision: 0, evidence: [] })
  assert.equal(f.dispatches[0].payload.handler, 'environment.command')
  assert.equal(f.dispatches[0].payload.input.description, 'Wave at the owner')
  assert.equal(pending.motionId, f.dispatches[0].actionId)
  const received = await wait.execute({ state: { ...pending, pendingEvents: [{ kind: 'user_steering', payload: { userMessage: 'Cancel that request' } }] } }, f.context, {})
  assert.equal(received.continue, false, 'Direct steering hands off cleanly without retired environment.interpret sidecar')
  assert.equal(received.state.userInput.userMessage, 'Cancel that request')
  await assert.rejects(() => wait.execute({ state: { ...pending, pendingEvents: [{ kind: 'work_result',
    payload: { effectId: 'other-effect', result: { state: 'completed', result: { valid: true } } } }] } }, f.context, {}), /WAIT/)
})

test('a replacement program cannot bypass uncertain delivery from the earlier motion', async () => {
  const f = fixture()
  const sent = await f.advance(f.state)
  const uncertain = await f.receive(sent, f.dispatches[0].actionId, 'outcome_unknown')
  const replacement = fixture({ steps: [{ kind: 'action', action: { type: 'requestMotion', description: 'wave' } }] })
  await replacement.advance({ ...uncertain, awaitingReplacement: true, retrySteering: true })
  assert.equal(replacement.dispatches.length, 0)
  assert.equal(replacement.task().feedback.type, 'outcome_unknown')
})

test('a failed Body Control motion result reaches the planner without a generation retry', async t => {
  recordEnvironmentObservation({ ...observation, state: { ...observation.state, body: { authenticated: true } } })
  setEnvironmentBridgeEnabled(true)
  const disconnect = subscribeEnvironmentActions(observation.sessionId, () => {})
  t.after(() => { disconnect(); recordEnvironmentObservation(observation) })
  const f = fixture({ steps: [{ kind: 'action', action: { type: 'requestMotion', description: 'Wave at the owner' } }] })
  const pending = await f.advance({ stepIndex: 0, updateRevision: 0, evidence: [] })
  const received = await f.receive(pending, pending.motionId!, 'failed', { motionSystem: 'freestyle' })
  const final = await f.advance(received)
  assert.equal(final.done, true)
  assert.equal(final.objectiveComplete, false)
  assert.equal(f.task().decision.outcome, decision.outcome)
  assert.match(f.task().decision.reason, /Explicit failed/)
  assert.equal(f.dispatches.length, 1, 'Only the original Body Control request was admitted')
})

test('active task updates ExecutionStore task state without dispatching competing robot_status projections', async () => {
  const f = fixture();
  const running = await f.advance(f.state);
  assert.equal(f.statusEffects.length, 0, 'robot_status_out in Environment Mode is the sole robot-status.json writer');
  assert.equal(f.task().actionId, 'motion');
  assert.equal(f.task().actionStatus, 'active');
  const completed = await f.receive(running, 'motion', 'completed');
  await f.advance(completed);
  assert.equal(f.statusEffects.length, 0);
  assert.equal(f.task().actionId, 'motion');
  assert.equal(f.task().actionStatus, 'completed');
});

const search: EnvironmentTaskProgram = { steps: [{ kind: 'behavior', motion, target: 'cup',
  completionCriteria: 'cup visible', candidateLabels: ['cup'], identifyEveryFrames: 3, steering: null }] }
const identified = { matchesTarget: true, completionSatisfied: true, outcome: 'positive' as const,
  description: 'Cup visible', evidence: 'Correlated cup image' }

test('Finish waits for the original gait terminal receipt, not its control ACK', async () => {
  const f = fixture(search)
  const finishing = await f.advance({ ...f.state, identification: identified })
  const update = f.dispatches.find(item => item.payload.input.movementUpdate)
  assert.equal(update.payload.input.movementUpdate.actionId, 'motion')
  assert.equal(update.payload.input.movementUpdate.controls.speed, 0)
  assert.equal(f.dispatches.some(item => item.payload.input.type === 'stop'), false)
  const accepted = await f.receive(finishing, update.actionId, 'completed')
  assert.equal(accepted.stepIndex, 0)
  assert.equal(accepted.done, undefined)
  const complete = await f.receive(accepted, 'motion', 'completed')
  assert.equal(complete.stepIndex, 1)
  assert.equal(complete.visualCompletionSatisfied, true)
})

for (const reason of ['failed', 'finish-timeout'] as const) {
  test(`${reason} requires bounded cancellation confirmation and retains unknown until a late terminal receipt`, async () => {
    const f = fixture(search)
    const state = { ...f.state, ...(reason === 'failed' ? { identificationError: 'Required remote inference failed' }
      : { finishRequestedAt: Date.now() - 6000, identification: identified }) }
    const cancelling = await f.advance(state)
    assert.ok(cancelling.cancellationRequestedAt)
    assert.equal(cancelling.done, undefined)
    assert.equal(cancelling.objectiveComplete, false)
    const deadline = f.dispatches.find(item => item.payload.handler === 'environment.active-task-deadline')
    assert.ok(Date.parse(deadline.payload.notBefore) <= Date.now() + 2000)
    const unknown = await f.advance({ ...cancelling, cancellationRequestedAt: Date.now() - 3000 })
    assert.equal(unknown.feedback?.type, 'outcome_unknown')
    assert.equal(unknown.done, undefined)
    const terminal = await f.receive(unknown, 'motion', 'cancelled')
    const failed = await f.advance(terminal)
    assert.equal(failed.done, true)
    assert.equal(failed.objectiveComplete, false)
  })
}

test('missing tracking feedback returns evidence to planning without cancelling commanded movement', async () => {
  const f = fixture(search)
  const first = await f.advance({ ...f.state, snapshotId: 'pending-capture' })
  assert.equal(first.identificationError, undefined)
  assert.equal(first.cancellationRequestedAt, undefined)
  assert.equal(first.motionId, 'motion')
  assert.equal(first.planningRequired, true)
  assert.equal(first.trackingFeedback?.status, 'unavailable')
  assert.equal(f.dispatches.some(item => item.payload.handler === 'environment.active-task-deadline'), false)
  assert.equal(f.dispatches.some(item => item.payload.handler === 'environment.cancel-owned-work'), false)
  const continued = await f.advance({ ...first, planningRequired: undefined })
  assert.equal(continued.planningRequired, undefined, 'An unchanged gap does not repeatedly invoke the planner')
  assert.equal(continued.motionId, 'motion')
})

test('a slow camera gap keeps the last turn, reports the gap once and steers again on fresh evidence', async () => {
  const realNow = Date.now
  let now = realNow()
  Date.now = () => now
  const f = fixture({ steps: [{ ...search.steps[0], steering: { label: 'cup', gain: 100 } } as any] })
  const frame = (counter: number, x: number) => recordEnvironmentObservation({ ...observation,
    timestamp: new Date(now).toISOString(), state: { ...observation.state,
      body: { authenticated: true, cameraReady: true, robotId: 'p4' },
      gateway: { robots: { p4: { epoch: 1, connection_state: 'online' } } },
      perception: { version: 1, timeBasis: 'gateway_receipt', robotId: 'p4', epoch: 1, gatewayInstance: 'gateway',
        frameCounter: counter, observedAt: new Date(now).toISOString(), expiresAt: new Date(now + 1000).toISOString(),
        backend: 'fixture', model: 'fixture', summary: 'Cup',
        objects: [{ label: 'cup', box: { x, y: .2, width: .2, height: .4 } }], uncertainties: [] },
    } })
  try {
    frame(1, .1)
    let state = await f.advance({ ...f.state, snapshotId: 'pending-capture' })
    assert.equal(JSON.parse(state.pendingControls!.controls).turn, 50)
    state = await f.receive(state, state.pendingControls!.commandId, 'completed')
    const updates = () => f.dispatches.filter(item => item.payload.input.movementUpdate)
    now += 1600 // The next frame arrives later than the previous frame's validity.
    state = await f.advance(state)
    assert.equal(state.identificationError, undefined)
    assert.equal(state.cancellationRequestedAt, undefined)
    assert.equal(state.planningRequired, true)
    assert.equal(state.trackingFeedback?.status, 'unavailable')
    assert.equal(updates().length, 1, 'Expiry does not reset the turn to the unsteered base motion')
    now += 20000
    state = await f.advance({ ...state, planningRequired: undefined })
    assert.equal(state.planningRequired, undefined)
    assert.equal(state.motionId, 'motion')
    assert.equal(f.dispatches.some(item => item.payload.handler === 'environment.cancel-owned-work'
      && item.payload.input.actionId === 'motion'), false)
    frame(2, .7)
    state = await f.advance(state)
    assert.equal(state.trackingFeedback?.status, 'current')
    assert.ok(Math.abs(JSON.parse(state.pendingControls!.controls).turn + 10) < 1e-8)
    assert.equal(state.motionId, 'motion', 'Recovery updates the original movement, without restart')
  } finally { Date.now = realNow; recordEnvironmentObservation(observation) }
})

test('expired image interpretation with a detector gap cannot cancel the active movement', async () => {
  const f = fixture(search)
  const state = { ...f.state, snapshotId: 'pending-capture', identificationEffectId: 'slow-image', lastIdentifiedFrame: 1,
    identificationRequest: { effectId: 'slow-image', frameId: 'old-image', stepIndex: 0,
      gatewayInstance: 'gateway', epoch: 1, expiresAt: new Date(Date.now() - 1).toISOString() },
    pendingEvents: [{ kind: 'work_result', payload: { effectId: 'slow-image', result: { state: 'completed', result: identified } } }] }
  const received = (await wait.execute({ state }, f.context, {})).state as ActiveTaskState
  assert.equal(received.perceptionOutcome, 'stale')
  assert.equal(received.identification, undefined, 'Old image evidence cannot establish current completion')
  assert.equal(received.identificationError, undefined)
  const continued = await f.advance(received)
  assert.equal(continued.motionId, 'motion')
  assert.equal(continued.cancellationRequestedAt, undefined)
  assert.equal(continued.planningRequired, true)
})

test('the existing task planning handoff carries missing feedback and the original motion identity', async () => {
  const { environmentActiveTaskNode } = await import('../nodes/environment/active-task.node.js')
  const graphDir = path.join(root, 'etc', 'cognitive-graphs')
  fs.mkdirSync(graphDir, { recursive: true })
  fs.copyFileSync(new URL('../../../../etc/cognitive-graphs/robot-active-task-mode.json', import.meta.url),
    path.join(graphDir, 'robot-active-task-mode.json'))
  const state: ActiveTaskState = { stepIndex: 0, evidence: [], updateRevision: 3,
    motionId: 'original-motion', action: motion, accepted: true, planningRequired: true,
    trackingFeedback: { status: 'unavailable', queryId: 'selected-target' } }
  const output = await environmentActiveTaskNode.execute({ program: search, taskDecision: decision,
    sessionId: observation.sessionId }, { username: 'fixture', graphExecution: {
      callGraph: async () => ({ nodes: new Map([['wait', { definition: { type: 'environment_active_task_wait' },
        status: 'completed', outputs: { state } }]]) }), frame: () => undefined, task: () => ({ decision }),
    } } as any, {})
  assert.equal(output.finished, false)
  assert.equal(output.completed, false)
  assert.deepEqual(output.planningResult.environmentTaskEvidence.trackingFeedback, state.trackingFeedback)
  assert.equal(output.planningResult.environmentTaskEvidence.motionId, 'original-motion')
  assert.equal(output.planningResult.activeTaskContinuation.state.motionId, 'original-motion')
  assert.equal(output.planningResult.activeTaskContinuation.state.planningRequired, undefined)
})

test('deadline events and late original results cannot change a replacement action', async () => {
  const f = fixture()
  const state = { ...f.state, motionId: 'replacement', deadlineEffectId: 'new-deadline', pendingEvents: [
    { kind: 'work_result', payload: { effectId: 'old-deadline', result: { state: 'completed' } } },
    { kind: 'physical_result', actionId: 'motion', payload: { feedback: { actionId: 'motion', type: 'cancelled' } } },
  ] }
  await assert.rejects(() => wait.execute({ state }, f.context, {}), /WAIT/)
  assert.equal(f.dispatches.length, 0)
})

test('delayed image inference discards expired evidence while fresh local feedback keeps the gait usable', async () => {
  const now = Date.now()
  recordEnvironmentObservation({ ...observation, state: { ...observation.state,
    body: { authenticated: true, cameraReady: true, robotId: 'p4' },
    gateway: { robots: { p4: { epoch: 1, connection_state: 'online' } } },
    perception: { version: 1, timeBasis: 'gateway_receipt', robotId: 'p4', epoch: 1, gatewayInstance: 'gateway',
      frameCounter: 2, observedAt: new Date(now).toISOString(), expiresAt: new Date(now + 10000).toISOString(),
      backend: 'fixture', model: 'fixture', summary: 'Fresh local feedback', objects: [], uncertainties: [] },
  } })
  try {
    const f = fixture(search)
    const state = { ...f.state, identificationEffectId: 'slow-image', lastIdentifiedFrame: 1,
      identificationRequest: { effectId: 'slow-image', frameId: 'old-image', stepIndex: 0,
        gatewayInstance: 'gateway', epoch: 1, expiresAt: new Date(now - 1).toISOString() },
      pendingEvents: [{ kind: 'work_result', payload: { effectId: 'slow-image', result: { state: 'completed', result: identified } } }] }
    const received = (await wait.execute({ state }, f.context, {})).state as ActiveTaskState
    assert.equal(received.identificationError, undefined)
    assert.equal(received.identification, undefined, 'Expired evidence cannot finish the objective')
    assert.equal(received.lastIdentifiedFrame, undefined, 'A new image must be identified')
    assert.equal(received.cancellationRequestedAt, undefined)
    assert.equal(received.motionId, 'motion')
    const active = await f.advance({ ...f.state, snapshotId: 'pending-capture' })
    const previous = (await import('./store.js')).getLatestEnvironmentObservation(observation.sessionId)!
    recordEnvironmentObservation({ ...previous, state: { ...previous.state, perception: {
      ...(previous.state!.perception as object), frameCounter: 3, expiresAt: new Date(now + 20000).toISOString(),
    } } })
    const refreshed = await f.advance(active)
    assert.equal(refreshed.deadlineEffectId, active.deadlineEffectId, 'Fresh frames reuse the existing earlier deadline')
    assert.equal(f.dispatches.filter(item => item.payload.handler === 'environment.active-task-deadline').length, 1)
  } finally { recordEnvironmentObservation(observation) }
})

test('visual locomotion goals acquire MoGe depthDemand automatically when starting fresh', async () => {
  const now = Date.now()
  recordEnvironmentObservation({
    ...observation,
    state: {
      ...observation.state,
      body: { authenticated: true, cameraReady: true, robotId: 'p4' },
      locomotionMeasurement: {
        camera: {
          available: true,
          source: 'camera',
          robotId: 'p4',
          observedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 10_000).toISOString(),
        },
      },
    },
  })
  try {
    const f = fixture({
      steps: [{
        kind: 'behavior',
        target: 'red mug',
        completionCriteria: 'Red mug clearly visible',
        motion: { ...motion, locomotionGoal: { kind: 'visual', target: 'red mug', completionCriteria: 'Red mug clearly visible' } },
        candidateLabels: ['mug'],
        identifyEveryFrames: 5,
        steering: null,
      }],
    })
    const fresh = await f.advance({ stepIndex: 0, updateRevision: 0, evidence: [] })
    assert.equal(fresh.depthDemand?.ready, false)
    assert.equal(f.dispatches.length, 1)
    assert.equal(f.dispatches[0].payload.handler, 'environment.visual-read')
    assert.equal(f.dispatches[0].payload.input.vision.operation, 'depthDemand')
    assert.equal(f.dispatches[0].payload.input.vision.enabled, true)
  } finally {
    recordEnvironmentObservation(observation)
  }
})

test('bare action step with visual locomotionGoal is rejected immediately without starting an uncompletable walk', async () => {
  const now = Date.now()
  recordEnvironmentObservation({
    ...observation,
    state: {
      ...observation.state,
      body: { authenticated: true, cameraReady: true, robotId: 'p4' },
      locomotionMeasurement: {
        camera: {
          available: true,
          source: 'camera',
          robotId: 'p4',
          observedAt: new Date(now).toISOString(),
          expiresAt: new Date(now + 10_000).toISOString(),
        },
      },
    },
  })
  try {
    const f = fixture({ steps: [{ kind: 'action', action: { ...motion, locomotionGoal: { kind: 'visual', target: 'red mug', completionCriteria: 'Red mug clearly visible' } } }] })
    const rejected = await f.advance({ stepIndex: 0, updateRevision: 0, evidence: [] })
    assert.equal(rejected.done, true)
    assert.equal(rejected.objectiveComplete, false)
    assert.match(String(rejected.identificationError), /behavior step/)
    assert.equal(rejected.motionId, undefined)
    assert.equal(f.dispatches.length, 0)
  } finally {
    recordEnvironmentObservation(observation)
  }
})

test('user_steering during active task never dispatches retired environment.interpret sidecar and hands off directly after termination', async () => {
  for (const termination of ['finish', 'cancel'] as const) {
    const f = fixture({ steps: [...search.steps, ...search.steps] })
    let state = await f.advance({ ...f.state, ...(termination === 'finish'
      ? { identification: identified } : { identificationError: 'Required feedback failed' }) })
    const instructions = ['Tell me what happened.', 'Actually, stay here and explain.'].map((userMessage, index) => ({
      kind: 'user_steering', payload: { userMessage, ttsGeneration: index + 1, sessionId: observation.sessionId },
    }))
    state = (await wait.execute({ state: { ...state, pendingEvents: instructions } }, f.context, {})).state
    state = await f.advance(state)
    assert.equal(f.dispatches.some(d => d.payload.handler === 'environment.interpret'), false, 'environment.interpret sidecar is retired')
    state = await f.receive(state, 'motion', 'outcome_unknown')
    state = await f.advance(state)
    assert.equal(state.done, undefined)
    state = await f.receive(state, 'motion', termination === 'finish' ? 'completed' : 'cancelled')
    state = await f.advance(state)
    const handedOff = await wait.execute({ state }, f.context, {})
    assert.equal(handedOff.continue, false)
    assert.equal(handedOff.state.userInput.ttsGeneration, 2)
    assert.deepEqual(
      handedOff.state.userInput.pendingInstructionTurns.map((turn: any) => turn.userMessage),
      instructions.map(event => event.payload.userMessage),
    )
    assert.equal(f.dispatches.some(item => item.payload.input.type === 'move' && !item.payload.input.movementUpdate), false)
  }
})

test('routing combined input to another execution preserves the existing active owner', async () => {
  const { environmentActionParserNode } = await import('../nodes/environment/action-parser.node.js')
  const f = fixture()
  const continuation = { program, decision, state: f.state }
  const selection = await environmentActionParserNode.execute({
    response: JSON.stringify({ executionDisposition: 'steer', targetExecutionId: 'other', response: '', program: null, taskDecision: null }),
    activeExecutions: [{ executionId: 'other', canSteer: true }],
  }, { ...(f.context as any), activeTaskContinuation: continuation, environmentInterpretation: { executionId: 'execution' } }, {})
  assert.deepEqual(selection.program, program)
  assert.equal(selection.continueHere, true)
  assert.equal((selection.executionSelection as any)?.executionId, 'other')
  assert.equal(f.state.motionId, 'motion')
})

for (const nextAction of [{ type: 'stop' as const }, { type: 'move' as const, direction: 'forward' as const, continuous: true, durationMs: 0, locomotionGoal: { kind: 'relativeTurn' as const, degrees: 90, tolerance: 2 } }]) {
  test(`interpreted wave retains correlated ownership for later ${nextAction.type} across checkpoint and manual takeover`, async () => {
    const bridge = await import('./store.js')
    bridge.setEnvironmentBridgeEnabled(true)
    const unsubscribe = bridge.subscribeEnvironmentActions(observation.sessionId, () => {})
    const before = [observation.sessionId, 'gateway', 'p4', 1, 10]
    const owned = [...before.slice(0, 4), 11]
    const live = (sequence: number) => ({ ...observation,
      state: { ...observation.state, body: { authenticated: true, robotId: 'p4' },
        gateway: { robots: { p4: { epoch: 1, body_command_sequence: sequence } } },
        locomotionMeasurement: { yaw: { available: true, source: 'imu', robotId: 'p4', referenceId: 'boot', observedAt: new Date().toISOString(), degrees: 0, uncertaintyDegrees: null } } } })
    recordEnvironmentObservation(live(10))
    try {
      const f = fixture({ steps: [{ kind: 'action', action: { type: 'requestMotion', description: 'wave' } },
        { kind: 'action', action: nextAction }] })
      let state = await f.advance({ stepIndex: 0, evidence: [], updateRevision: 0, interpretationFence: JSON.stringify(before) })
      assert.equal(state.interpretationFence, JSON.stringify(before), 'Admission must not consume program ownership')
      assert.deepEqual(f.dispatches[0].payload.input.metadata.interpretationBody, before)
      state = await f.receive(state, state.motionId!, 'completed', { interpretationBody: owned })
      assert.equal(state.interpretationFence, JSON.stringify(owned), 'Only this action receipt advances expected ownership')
      // A recovered checkpoint sees a newer live command from the manual path.
      // Gateway regressions drive that actual path; Core must not adopt it here.
      state = JSON.parse(JSON.stringify(state))
      recordEnvironmentObservation(live(12))
      state = await f.advance(state)
      assert.deepEqual(f.dispatches.at(-1).payload.input.metadata.interpretationBody, owned)
      assert.equal(state.interpretationFence, JSON.stringify(owned))
    } finally { unsubscribe(); recordEnvironmentObservation(observation) }
  })
}

test('unrelated, reordered and reconnected receipts cannot advance interpreted program ownership', async () => {
  const f = fixture()
  const before = [observation.sessionId, 'gateway', 'p4', 1, 10]
  const state = { ...f.state, interpretationFence: JSON.stringify(before) }
  await assert.rejects(() => f.receive(state, 'other-execution-action', 'completed', {
    interpretationBody: [...before.slice(0, 4), 90] }), /WAIT/)
  for (const receipt of [[...before.slice(0, 4), 9], [observation.sessionId, 'gateway', 'p4', 2, 90],
    ['other-session', 'gateway', 'p4', 1, 90], [observation.sessionId, 'other-gateway', 'p4', 1, 90],
    [observation.sessionId, 'gateway', 'p4', 1, '90']]) {
    const received = await f.receive(state, 'motion', 'status', { interpretationBody: receipt })
    assert.equal(received.interpretationFence, state.interpretationFence)
  }
  const pending = { ...state, pendingControls: { commandId: 'update', motionId: 'motion', revision: 2, controls: '{}' } }
  await assert.rejects(() => f.receive(pending, 'update', 'completed', { interpretationBody: [...before.slice(0, 4), 90],
    movementUpdate: { actionId: 'motion', revision: 1, sessionId: observation.sessionId, version: 1 } }), /WAIT/)
  const unknown = await f.receive(state, 'motion', 'outcome_unknown', { interpretationBody: [...before.slice(0, 4), 11] })
  assert.equal(unknown.feedback?.type, 'outcome_unknown')
  assert.equal(unknown.stepIndex, 0, 'Owned dispatch evidence is never terminal motion evidence')
})

// Restricted demo tests exercise the existing step/wait owner. Observations and
// receipts here are synthetic; the separate paired replay runs the real detector.
async function singlePersonFixture(run: (f: any) => Promise<void>) {
  const realNow = Date.now
  let clock = realNow()
  Date.now = () => clock
  const { interpretationBody } = await import('./active-task.js')
  const { personFrameKey } = await import('./active-task.js')
  const f = fixture({ steps: [{ ...search.steps[0], target: 'candidate person',
    motion: { ...motion, locomotionGoal: { kind: 'visual', target: 'candidate person', completionCriteria: 'Observe the selected person' } },
    candidateLabels: ['person'], steering: { label: 'person', gain: 100 } } as any] })
  const { setEnvironmentBridgeEnabled, subscribeEnvironmentActions } = await import('./store.js')
  setEnvironmentBridgeEnabled(true)
  const unsubscribe = subscribeEnvironmentActions(observation.sessionId, () => {})
  const frame = (counter: number, count: number, offset = 0, ttl = 1000, x = .2) => {
    const at = clock + offset
    const perception = { version: 1, timeBasis: 'gateway_receipt', robotId: 'p4', epoch: 1, gatewayInstance: 'gateway',
      frameCounter: counter, observedAt: new Date(at).toISOString(), expiresAt: new Date(at + ttl).toISOString(),
      backend: 'synthetic', model: 'count-only', summary: 'Candidate persons, identity unknown',
      objects: Array.from({ length: count }, () => ({ label: 'person', box: { x, y: .2, width: .2, height: .4 } })), uncertainties: [] }
    recordEnvironmentObservation({ ...observation, state: { ...observation.state,
      body: { authenticated: true, cameraReady: true, robotId: 'p4' },
      gateway: { robots: { p4: { epoch: 1, connection_state: 'online' } } },
      locomotionMeasurement: {
        camera: {
          available: true,
          source: 'camera',
          robotId: 'p4',
          observedAt: new Date(at).toISOString(),
          expiresAt: new Date(at + ttl).toISOString(),
        },
      },
      perception } })
    return personFrameKey(perception as any)
  }
  frame(1, 1)
  let state: ActiveTaskState = { ...f.state, snapshotId: 'pending-capture',
    interpretationFence: interpretationBody(observation) }
  const advance = async () => { state = await f.advance(state); return state }
  const terminal = async (type = 'cancelled') => { state = await f.receive(state, 'motion', type as any); return advance() }
  const resume = async (candidateFrame = state.personLoss?.candidateFrame, extra = {}) => {
    state = (await wait.execute({ state: { ...state, pendingEvents: [{ kind: 'single_person_resume', payload: {
      executionId: 'execution', sessionId: observation.sessionId, confirmCandidate: true, resume: true, candidateFrame, ...extra },
    }] } }, f.context, {})).state
    return state
  }
  try { await run({ ...f, frame, advance, terminal, resume, state: () => state,
    tick: (ms: number) => { clock += ms }, replace: (value: ActiveTaskState) => { state = value }, now: () => clock }) }
  finally { Date.now = realNow; unsubscribe(); recordEnvironmentObservation(observation) }
}

for (const count of [0, 2]) test(`single-person behavior cancels on first fresh ${count}-person observation without steering`, async () => {
  await singlePersonFixture(async f => {
    f.frame(2, count)
    const state = await f.advance()
    assert.equal(state.personLoss.startedAt, f.now())
    assert.equal(state.personLoss.expiresAt, f.now() + 3000)
    assert.equal(state.cancellationRequestedAt, f.now())
    assert.equal(state.objectiveComplete, false)
    assert.equal(f.dispatches.filter((d: any) => d.payload.handler === 'environment.cancel-owned-work' && d.payload.input.actionId === 'motion').length, 1)
    assert.equal(f.dispatches.some((d: any) => d.payload.input.movementUpdate), false)
    await f.advance()
    assert.equal(f.dispatches.filter((d: any) => d.payload.handler === 'environment.cancel-owned-work' && d.payload.input.actionId === 'motion').length, 1)
  })
})

test('restricted reacquisition counts three distinct successive fresh frames spanning one second', async () => {
  await singlePersonFixture(async f => {
    f.frame(2, 0); await f.advance(); await f.terminal()
    f.tick(100); f.frame(3, 1); await f.advance()
    f.tick(600); await f.advance(); await f.advance()
    assert.equal(f.state().personLoss.consecutive, 1, 'Repeated reads of the same frame do not count')
    f.frame(4, 1); await f.advance()
    assert.equal(f.state().personLoss.candidateFrame, undefined)
    f.tick(500); const candidate = f.frame(5, 1); await f.advance()
    assert.equal(f.state().personLoss.consecutive, 3)
    assert.equal(f.state().personLoss.candidateFrame, candidate)
    assert.equal(f.state().motionId, undefined, 'Reappearance never resumes movement')
    await f.resume('old-frame')
    assert.ok(f.state().personLoss.resumeRejection)
    await f.resume(candidate, { resume: false })
    assert.ok(f.state().personLoss)
    await f.resume(candidate)
    assert.equal(f.state().personLoss, undefined)
    assert.equal(f.state().completedActionId, 'motion')
    const resumed = await f.advance()
    assert.ok(resumed.motionId)
    assert.notEqual(resumed.motionId, 'motion')
    assert.equal(f.dispatches.filter((d: any) => d.payload.input.type === 'move' && !d.payload.input.movementUpdate).length, 1)
    await assert.rejects(() => f.resume(candidate), /WAIT/)
    assert.equal(f.dispatches.filter((d: any) => d.payload.input.type === 'move' && !d.payload.input.movementUpdate).length, 1)
  })
})

test('stale frames and a new ambiguous frame break the candidate streak without extending its window', async () => {
  await singlePersonFixture(async f => {
    f.frame(2, 0); await f.advance(); await f.terminal()
    const end = f.state().personLoss.expiresAt
    f.tick(100); f.frame(3, 1); await f.advance()
    f.tick(600); f.frame(4, 1, -2000); await f.advance()
    assert.equal(f.state().personLoss.consecutive, 0)
    assert.equal(f.state().personLoss.candidateFrame, undefined)
    f.frame(5, 1); await f.advance()
    f.tick(500); f.frame(6, 2); await f.advance()
    assert.equal(f.state().personLoss.consecutive, 0)
    assert.equal(f.state().personLoss.expiresAt, end)
    f.tick(2000); f.frame(7, 1); await f.advance()
    assert.equal(f.state().personLoss.windowExpired, true)
    assert.equal(f.state().personLoss.candidateFrame, undefined)
    assert.equal(f.state().objectiveComplete, false)
  })
})

test('missing original terminal survives window expiry and later receipt reconciliation; Stop ACK cannot resume', async () => {
  await singlePersonFixture(async f => {
    f.frame(2, 0); await f.advance()
    for (const [counter, delay] of [[3, 100], [4, 600], [5, 500]]) {
      f.tick(delay); f.frame(counter, 1); await f.advance()
    }
    const candidate = f.state().personLoss.candidateFrame
    assert.ok(candidate)
    await assert.rejects(() => f.receive(f.state(), 'stop-command', 'completed'), /WAIT/)
    await f.resume(candidate)
    assert.equal(f.state().motionId, 'motion')
    f.tick(1900); f.frame(6, 1); await f.advance()
    assert.equal(f.state().personLoss.windowExpired, true)
    assert.equal(f.state().feedback.type, 'outcome_unknown')
    assert.equal(f.state().motionId, 'motion')
    assert.equal(f.state().done, undefined)
    await f.resume(candidate)
    assert.ok(f.state().personLoss)
    await f.terminal()
    assert.equal(f.state().completedActionId, 'motion')
    assert.equal(f.state().motionId, undefined)
    assert.equal(f.state().feedback.type, 'cancelled')
    assert.equal(f.state().personLoss.windowExpired, true)
    assert.equal(f.dispatches.some((d: any) => d.payload.input.type === 'move'), false)
  })
})

for (const change of ['manual', 'reconnect']) test(`candidate resume cannot reclaim ownership after ${change}`, async () => {
  await singlePersonFixture(async f => {
    f.frame(2, 0); await f.advance(); await f.terminal()
    for (const [counter, delay] of [[3, 100], [4, 600], [5, 500]]) {
      f.tick(delay); f.frame(counter, 1); await f.advance()
    }
    const { getLatestEnvironmentObservation } = await import('./store.js')
    const current = getLatestEnvironmentObservation(observation.sessionId)!
    if (change === 'manual') (current.state!.gateway as any).robots.p4.body_command_sequence = 999
    else (current.state!.activeMovementUpdates as any).epoch = 2
    recordEnvironmentObservation(current)
    await f.resume()
    assert.ok(f.state().personLoss.resumeRejection)
    assert.equal(f.state().motionId, undefined)
  })
})

test('checkpoint recovery preserves the loss window and unknown receipt identity', async () => {
  await singlePersonFixture(async f => {
    f.frame(2, 0); await f.advance()
    const saved = JSON.parse(JSON.stringify(f.state()))
    f.tick(3100); f.replace(saved); await f.advance()
    assert.equal(f.state().personLoss.startedAt, saved.personLoss.startedAt)
    assert.equal(f.state().motionId, saved.motionId)
    assert.equal(f.state().feedback.type, 'outcome_unknown')
    await f.terminal()
    assert.equal(f.state().feedback.actionId, saved.motionId)
    assert.equal(f.state().objectiveComplete, false)
  })
})

test('IDENTITY LIMITATION: one person replacing another evades the count-only rule', async () => {
  await singlePersonFixture(async f => {
    const first = await f.advance()
    f.tick(100); f.frame(2, 1, 0, 1000, .7)
    f.replace(await f.receive(first, first.pendingControls.commandId, 'completed'))
    const replaced = await f.advance()
    assert.equal(replaced.personLoss, undefined)
    assert.equal(replaced.cancellationRequestedAt, undefined)
    assert.notEqual(replaced.desiredControls, first.desiredControls)
    // This explicitly demonstrates a limitation, not stable-target qualification.
    assert.equal(replaced.motionId, first.motionId)
  })
})

test('owned cancellation advances the resume fence only from its correlated terminal receipt', async () => {
  await singlePersonFixture(async f => {
    f.frame(2, 0); await f.advance()
    const { getLatestEnvironmentObservation } = await import('./store.js')
    const { interpretationBody } = await import('./active-task.js')
    const current = getLatestEnvironmentObservation(observation.sessionId)!
    ;(current.state!.gateway as any).robots.p4.body_command_sequence = 1
    recordEnvironmentObservation(current)
    const fence = JSON.parse(interpretationBody(current))
    f.replace(await f.receive(f.state(), 'motion', 'cancelled', { interpretationBody: fence, cancellationBody: fence }))
    await f.advance()
    for (const [counter, delay] of [[3, 100], [4, 600], [5, 500]]) {
      f.tick(delay); f.frame(counter, 1)
      const next = getLatestEnvironmentObservation(observation.sessionId)!
      ;(next.state!.gateway as any).robots.p4.body_command_sequence = 1
      recordEnvironmentObservation(next)
      await f.advance()
    }
    assert.equal(f.state().interpretationFence, JSON.stringify(fence))
    await f.resume()
    assert.equal(f.state().personLoss, undefined)
    const resumed = await f.advance()
    assert.notEqual(resumed.motionId, 'motion')
    const command = f.dispatches.find((d: any) => d.payload.input.id === resumed.motionId)
    assert.deepEqual(command.payload.input.metadata.interpretationBody, fence)
  })
})

test('restricted loss cannot advance to a later phase or apply an interpreted replacement', async () => {
  await singlePersonFixture(async f => {
    ;(f.context as any).activeProgram.steps.push({ kind: 'action', action: { type: 'requestMotion', description: 'wave' } })
    f.frame(2, 2); await f.advance(); await f.terminal()
    f.tick(3100); await f.advance()
    assert.equal(f.state().stepIndex, 0)
    assert.equal(f.state().objectiveComplete, false)
    assert.equal(f.dispatches.some((d: any) => d.payload.input.description === 'wave'), false)
    const { environmentActiveTaskNode } = await import('../nodes/environment/active-task.node.js')
    await assert.rejects(() => environmentActiveTaskNode.execute({ program }, {
      ...(f.context as any), activeTaskContinuation: { program, state: f.state(), decision },
    }, {}), /operator selection and termination reconciliation/)
  })
})


test('person steering reports missing initial feedback and retains the existing perception subscription', async () => {
  const f = fixture({ steps: [{ ...search.steps[0], steering: { label: 'person', gain: 100 } } as any] })
  const initial: ActiveTaskState = { stepIndex: 0, evidence: [], updateRevision: 0 }
  const state = await f.advance(initial)
  assert.equal(state.motionId, undefined, 'No movement is admitted before a fresh candidate')
  assert.equal(state.planningRequired, true)
  assert.equal(state.trackingFeedback?.status, 'unavailable')
  assert.equal(f.dispatches.some(effect => effect.payload.handler === 'environment.active-task-deadline'), false)
  let reason: string | undefined
  ;(f.context as any).graphExecution.waitForEvent = (value: string) => { reason = value; throw new Error('WAIT') }
  await assert.rejects(wait.execute({ state: { ...state, planningRequired: undefined } }, f.context, {}), /WAIT/)
  assert.equal(reason, `active_task:${observation.sessionId}:perception`)
  assert.equal(f.dispatches.some(effect => effect.payload.type === 'environment_command'), false)
})

for (const outcome of ['resume', 'unknown', 'manual', 'reconnect', 'expired', 'stale'] as const) {
  test(`operator candidate HTTP request reaches existing owner: ${outcome}`, async () => {
    const { openExecutionStore } = await import('../durable-execution/storage.js')
    const { getQueueSystem } = await import('../queue/queue-system.js')
    const { handleHttpRequest } = await import('../api/adapters/http.js')
    const { handleConfirmQueueCandidate } = await import('../api/handlers/unified-queue.js')
    const { beginAuthenticatedRuntime, getAuthenticatedRuntimeId } = await import('../sessions.js')
    if (!getAuthenticatedRuntimeId()) beginAuthenticatedRuntime()
    fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
    fs.copyFileSync(new URL('../../../../etc/queue.json', import.meta.url), path.join(root, 'etc/queue.json'))
    const system = getQueueSystem()
    await singlePersonFixture(async f => {
      const store = openExecutionStore('fixture')
      try {
        const definition = { graphId: 'operator-candidate-fixture', graphHash: 'test', runtimeVersion: 'test', checkpointSchemaVersion: 1, nodeVersions: {} }
        const execution = store.create('fixture', definition)
        f.context.graphExecution.executionId = execution.executionId
        const lease = store.claim(execution.executionId, definition)
        store.settle(lease, 'waiting', `active_task:${observation.sessionId}:perception`); store.release(lease)
        f.frame(2, 0); await f.advance()
        if (outcome === 'unknown') await f.terminal('outcome_unknown')
        else await f.terminal()
        f.tick(100); f.frame(3, 1); await f.advance()
        f.tick(500); f.frame(4, 1); await f.advance()
        f.tick(500); f.frame(5, 1); await f.advance()
        const projected = f.task()
        assert.ok(projected.personResume.candidateFrame)
        assert.equal(projected.personResume.terminationConfirmed, outcome !== 'unknown')
        store.db.transaction(() => store.commitTransition(execution.executionId, 'candidate-checkpoint', {
          transitionId: 'candidate-projection', task: projected,
        }))()
        // The existing queue view reads the committed projection, not a UI state store.
        assert.deepEqual(system.getExecutions('fixture').find(item => item.executionId === execution.executionId)?.personResume, JSON.parse(JSON.stringify(projected.personResume)))
        const body = { action: 'confirm_person_candidate', sessionId: observation.sessionId,
          candidateFrame: projected.personResume.candidateFrame, confirmCandidate: true, resume: true }
        const user = { userId: 'fixture', username: 'fixture', role: 'owner' as const, isAuthenticated: true }
        const request = { path: `/api/unified-queue/executions/${execution.executionId}`, method: 'POST' as const,
          params: { id: execution.executionId }, user, body }
        assert.equal((await handleConfirmQueueCandidate({ ...request, user: { ...user, isAuthenticated: false } })).status, 401)
        assert.equal((await handleConfirmQueueCandidate({ ...request, user: { ...user, role: 'standard' } })).status, 403)
        assert.equal((await handleConfirmQueueCandidate({ ...request, user: { ...user, username: 'other-profile' } })).status, 404)
        assert.equal((await handleConfirmQueueCandidate({ ...request, body: { ...body, resume: false } })).status, 400)
        const response = await handleHttpRequest({ path: request.path, method: 'POST', body,
          headers: { host: '127.0.0.1:4321' }, resolvedUser: user, userContextEstablished: true })
        assert.equal(response.status, 202, String(response.body))
        const admitted = JSON.parse(String(response.body))
        assert.equal(admitted.status, 'requested', 'Admission does not claim resumed movement')
        const event = store.event(execution.executionId, admitted.eventId)
        assert.equal(event.kind, 'single_person_resume')
        const wakes = () => system.getAllTasks().filter(work => work.handler === 'graph.resume'
          && work.input.executionId === execution.executionId)
        assert.equal(wakes().length, 1, 'The existing Coordinator owns the wake')
        assert.equal((await handleConfirmQueueCandidate(request)).status, 202)
        assert.equal(wakes().length, 1, 'Repeated confirmation cannot enqueue another resume')
        assert.equal(f.dispatches.filter((d: any) => d.payload.input.type === 'move').length, 0)
        if (outcome === 'expired') f.tick(3000)
        if (outcome === 'stale') { f.tick(1); f.frame(6, 1) }
        if (outcome === 'manual' || outcome === 'reconnect') {
          const { getLatestEnvironmentObservation } = await import('./store.js')
          const current = getLatestEnvironmentObservation(observation.sessionId)!
          recordEnvironmentObservation({ ...current, state: { ...current.state,
            gateway: { robots: { p4: { body_command_sequence: 99 } } },
            ...(outcome === 'reconnect' ? { activeMovementUpdates: { ...current.state?.activeMovementUpdates as object, epoch: 2 } } : {}) } })
        }
        // Recovered state consumes the exact durable HTTP event through the real
        // active-task wait/step owners. No motion can be sent by the HTTP handler.
        const received = await wait.execute({ state: { ...JSON.parse(JSON.stringify(f.state())), pendingEvents: [event] } }, f.context, {})
        f.replace(received.state); await f.advance()
        const motions = () => f.dispatches.filter((d: any) => d.payload.input.type === 'move' && !d.payload.input.movementUpdate)
        assert.equal(motions().length, outcome === 'resume' ? 1 : 0)
        if (outcome === 'resume') {
          assert.notEqual(f.state().motionId, 'motion')
          assert.equal(f.task().personResume, undefined)
          await assert.rejects(() => wait.execute({ state: { ...f.state(), pendingEvents: [event] } }, f.context, {}), /WAIT/)
          assert.equal(motions().length, 1)
        } else {
          assert.ok(f.state().personLoss.resumeRejection)
          if (outcome === 'unknown') assert.equal(f.state().feedback.type, 'outcome_unknown')
        }
        system.cancelExecution('fixture', execution.executionId, 'Isolated test complete')
        assert.equal((await handleConfirmQueueCandidate(request)).status, 409)
      } finally { store.close() }
    })
    await system.dispose()
  })
}


const visionFrame = { id: 'retained-source-frame', timestamp: new Date().toISOString(),
  dataUrl: 'data:image/jpeg;base64,/9j/2Q==', metadata: { robotId: 'p4', gatewayInstance: 'gateway', epoch: 1, counter: 12 } }
const emptyVisionState = (): ActiveTaskState => ({ stepIndex: 0, updateRevision: 0, evidence: [] })
async function visionWorkResult(f: ReturnType<typeof fixture>, state: ActiveTaskState, effectId: string, result: unknown) {
  return (await wait.execute({ state: { ...state, pendingEvents: [{ kind: 'work_result', payload: {
    effectId, result: { state: 'completed', result },
  } }] } }, f.context, {})).state as ActiveTaskState
}

test('finite acquisition reads then reasons under the same task without movement or completion authority', async () => {
  const f = fixture({ steps: [{ kind: 'vision', operation: 'acquire', target: 'my keys' }] })
  const reading = await f.advance(emptyVisionState())
  assert.equal(f.dispatches[0].payload.handler, 'environment.visual-read')
  const read = await visionWorkResult(f, reading, reading.visionEffectId!, { visual: visionFrame })
  const identifying = await f.advance(read)
  assert.equal(f.dispatches[1].payload.handler, 'environment.identify')
  assert.equal(f.dispatches[1].payload.input.purpose, 'locate')
  assert.deepEqual(f.dispatches[1].payload.input.image, visionFrame)
  const acquisition = { purpose: 'locate', outcome: 'found', frame: { id: visionFrame.id, timestamp: visionFrame.timestamp, metadata: visionFrame.metadata },
    candidates: [{ box: { x: .1, y: .2, width: .3, height: .4 }, description: 'keys', evidence: 'Visible keyring' }] }
  const received = await visionWorkResult(f, identifying, identifying.identificationEffectId!, acquisition)
  assert.equal(received.stepIndex, 1)
  assert.deepEqual(received.acquisition, acquisition)
  assert.deepEqual(received.capturedFrameIds, [visionFrame.id])
  const planning = await f.advance(received)
  assert.equal(planning.planningRequired, true)
  assert.notEqual(planning.done, true)
  const handoff = await wait.execute({ state: planning }, f.context, {})
  assert.equal(handoff.continue, false)
  assert.notEqual(planning.objectiveComplete, true)
  assert.ok(f.dispatches.every(work => work.payload.type === 'generic'))
})

test('visual selection sends retained source bytes and joins the existing bridge result', async () => {
  const f = fixture({ steps: [{ kind: 'vision', operation: 'select', frameId: visionFrame.id,
    description: 'keys', box: { x: .1, y: .2, width: .3, height: .4 } }] })
  ;(f.context as any).graphExecution.frame = (id: string) => id === visionFrame.id ? visionFrame : undefined
  const sent = await f.advance(emptyVisionState())
  assert.equal(f.dispatches[0].payload.handler, 'environment.visual-read')
  assert.deepEqual(f.dispatches[0].payload.input.vision.frame, visionFrame)
  assert.equal(f.dispatches[0].payload.input.vision.frameId, undefined)
  const result = { operation: 'select', queryId: 'selected-keys', referenceFrameId: visionFrame.id }
  const received = await visionWorkResult(f, sent, sent.visionEffectId!, { vision: result })
  assert.equal(received.stepIndex, 1)
  assert.equal(received.queryId, 'selected-keys')
  assert.deepEqual(received.visionResult, result)
  assert.ok(f.dispatches.every(work => work.payload.type === 'generic'))
})

test('finished vision configuration returns evidence for planning without interrupting remaining program steps', async () => {
  for (const trailing of [false, true]) {
    const search = { kind: 'vision', operation: 'search', labels: ['chair'] } as const
    const f = fixture({ steps: [{ ...search, labels: [...search.labels] },
      ...(trailing ? [{ kind: 'vision' as const, operation: 'release' as const }] : [])] })
    const sent = await f.advance(emptyVisionState())
    const result = { operation: 'search', queryId: 'chair-search', classes: ['chair'], tracking: true }
    const received = await visionWorkResult(f, sent, sent.visionEffectId!, { vision: result })
    assert.deepEqual(received.visionResult, result)
    assert.equal(received.planningRequired === true, !trailing)
    assert.notEqual(received.objectiveComplete, true)
    const next = await f.advance(received)
    if (trailing) {
      assert.equal(f.dispatches[1].payload.input.vision.operation, 'release')
    } else {
      assert.equal((await wait.execute({ state: next }, f.context, {})).continue, false)
      assert.notEqual(next.done, true)
      assert.equal(f.dispatches.length, 1)
    }
  }
})

for (const outcome of ['positive', 'negative', 'ambiguous'] as const) {
  test(`stationary visual behavior returns its ${outcome} assessment without another capture or goal completion`, async () => {
    const f = fixture({ steps: [{ kind: 'behavior', target: 'keys', completionCriteria: 'Keys are visible',
      motion: null, candidateLabels: ['keys'], identifyEveryFrames: 1, steering: null }] })
    const previousFeedback: EnvironmentFeedback = { id: 'previous-completed', actionId: 'previous-action', type: 'completed',
      message: 'Previous action completed', timestamp: new Date().toISOString() }
    const sent = await f.advance({ ...emptyVisionState(), image: visionFrame, completedActionId: 'previous-action',
      feedback: previousFeedback, evidence: ['Previous action completed'] })
    assert.equal(sent.identificationError, undefined)
    assert.equal(sent.motionId, undefined)
    assert.equal(sent.identificationRequest?.expiresAt, undefined)
    assert.equal(f.dispatches.length, 1)
    assert.equal(f.dispatches[0].payload.handler, 'environment.identify')
    const assessment = { matchesTarget: outcome === 'positive', completionSatisfied: outcome === 'positive', outcome,
      description: 'Returned image assessment', evidence: 'Evidence from this captured frame' }
    const identified = await visionWorkResult(f, sent, sent.identificationEffectId!, assessment)
    const ready = await f.advance(identified)
    assert.equal(f.dispatches.length, 1, 'An accepted stationary assessment returns to planning before another capture')
    const finishedPhase = (await wait.execute({ state: ready }, f.context, {})).state as ActiveTaskState
    assert.equal(finishedPhase.stepIndex, 1)
    assert.equal(finishedPhase.visualCompletionSatisfied, outcome === 'positive')
    assert.equal(finishedPhase.planningRequired, true)
    assert.deepEqual(JSON.parse(finishedPhase.evidence[1]).result, assessment)
    assert.deepEqual(JSON.parse(finishedPhase.evidence[1]).frameIds, [visionFrame.id])
    assert.equal(finishedPhase.completedActionId, 'previous-action')
    assert.deepEqual(finishedPhase.feedback, previousFeedback)
    const final = await f.advance(finishedPhase)
    assert.equal((await wait.execute({ state: final }, f.context, {})).continue, false)
    assert.notEqual(final.objectiveComplete, true, 'Finishing an observation is not proof of whole-goal success')
    assert.equal(f.task().decision.objectiveComplete, false)
    assert.equal(f.dispatches.length, 1, 'Stationary assessment cannot issue Finish or other servo work')
    const { environmentActiveTaskNode } = await import('../nodes/environment/active-task.node.js')
    const graphDir = path.join(root, 'etc', 'cognitive-graphs')
    fs.mkdirSync(graphDir, { recursive: true })
    fs.copyFileSync(new URL('../../../../etc/cognitive-graphs/robot-active-task-mode.json', import.meta.url),
      path.join(graphDir, 'robot-active-task-mode.json'))
    const output = await environmentActiveTaskNode.execute({ program: (f.context as any).activeProgram,
      taskDecision: decision, sessionId: observation.sessionId }, { username: 'fixture', graphExecution: {
      callGraph: async () => ({ nodes: new Map([['wait', { definition: { type: 'environment_active_task_wait' },
        status: 'completed', outputs: { state: final } }]]) }),
      frame: (id: string) => id === visionFrame.id ? visionFrame : undefined, task: f.task,
    } } as any, {})
    assert.equal(output.completed, false)
    assert.deepEqual(JSON.parse(output.planningResult.environmentTaskEvidence.evidence[1]).result, assessment)
    assert.deepEqual(output.planningResult.activeTaskContinuation.state.feedback, previousFeedback)
    assert.equal(output.planningResult.activeTaskContinuation.state.planningRequired, undefined)
    assert.equal(output.resultObservation.visual.id, visionFrame.id)
  })
}

test('stationary assessment preserves remaining programmed steps before the planning handoff', async () => {
  const f = fixture({ steps: [{ kind: 'behavior', target: 'keys', completionCriteria: 'Keys are visible',
    motion: null, candidateLabels: ['keys'], identifyEveryFrames: 1, steering: null },
    { kind: 'vision', operation: 'release' }] })
  const sent = await f.advance({ ...emptyVisionState(), image: visionFrame })
  const assessment = { matchesTarget: false, completionSatisfied: false, outcome: 'negative',
    description: 'No keys visible', evidence: 'No matching target in this frame' }
  const identified = await visionWorkResult(f, sent, sent.identificationEffectId!, assessment)
  const ready = await f.advance(identified)
  assert.equal(f.dispatches.length, 1)
  const observed = (await wait.execute({ state: ready }, f.context, {})).state as ActiveTaskState
  assert.equal(observed.stepIndex, 1)
  assert.notEqual(observed.planningRequired, true)
  const releasing = await f.advance(observed)
  assert.equal(f.dispatches.length, 2)
  assert.equal(f.dispatches[1].payload.input.vision.operation, 'release')
  const released = await visionWorkResult(f, releasing, releasing.visionEffectId!, { vision: { operation: 'release' } })
  assert.equal(released.stepIndex, 2)
  assert.equal(released.planningRequired, true)
  assert.deepEqual(JSON.parse(released.evidence[0]).result, assessment)
  assert.deepEqual(JSON.parse(released.evidence[1]).result, { operation: 'release' })
  assert.notEqual(released.objectiveComplete, true)
})

test('selected-track steering follows that instance across reordered same-class detections', async () => {
  const f = fixture({ steps: [{ ...search.steps[0], steering: { label: 'cup', gain: 100, trackId: 'query-a:2' } } as any] })
  const objects = [
    { label: 'cup', trackId: 'query-a:1', box: { x: .1, y: .2, width: .2, height: .3 } },
    { label: 'cup', trackId: 'query-a:2', box: { x: .7, y: .2, width: .2, height: .3 } },
  ]
  const observe = (counter: number, items: typeof objects) => {
    const now = Date.now()
    recordEnvironmentObservation({ ...observation, state: { ...observation.state,
      body: { authenticated: true, cameraReady: true, robotId: 'p4' },
      gateway: { robots: { p4: { epoch: 1, connection_state: 'online' } } }, perception: {
      version: 1, timeBasis: 'gateway_receipt', robotId: 'p4', epoch: 1, gatewayInstance: 'gateway',
      frameCounter: counter, queryId: 'selected-cup', observedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + 1000).toISOString(), backend: 'fixture', model: 'fixture',
      summary: 'Two cups', objects: items, uncertainties: [],
    } } })
  }
  try {
    observe(1, objects)
    const sent = await f.advance({ ...f.state, snapshotId: 'pending-capture' })
    const updates = () => f.dispatches.filter(item => item.payload.input?.movementUpdate)
    assert.equal(updates().length, 1)
    assert.equal(updates()[0].payload.input.movementUpdate.actionId, 'motion')
    assert.ok(Math.abs(updates()[0].payload.input.movementUpdate.controls.turn - (-10)) < 1e-9)
    const acknowledged = await f.receive(sent, sent.pendingControls!.commandId, 'completed')
    observe(2, [objects[1], objects[0]])
    await f.advance(acknowledged)
    assert.equal(updates().length, 1, 'Detection order cannot change selected-instance steering')
    observe(3, [{ ...objects[1], box: { ...objects[1].box, x: .3 } }, objects[0]])
    await f.advance(acknowledged)
    assert.equal(updates().length, 2)
    assert.ok(Math.abs(updates()[1].payload.input.movementUpdate.controls.turn - 30) < 1e-9)
    assert.equal(updates()[1].payload.input.movementUpdate.revision, 2)
    assert.equal(updates()[1].payload.input.movementUpdate.actionId, 'motion')
  } finally { recordEnvironmentObservation(observation) }
})


test('ended-session evidence releases a continuous task without completing its objective or running its next step', async () => {
  const f = fixture({ steps: [...program.steps, { kind: 'action', action: { type: 'requestMotion', description: 'wave' } }] })
  let state = await f.receive(f.state, 'motion', 'outcome_unknown')
  state = await f.advance(state)
  assert.equal(state.done, undefined)
  const ended = await f.receive(state, 'motion', 'outcome_unknown', { executionEnded: true,
    sessionReplacement: { previous: { gatewayInstance: 'gateway', epoch: 1 }, current: { gatewayInstance: 'gateway', epoch: 2 } } })
  const before = f.dispatches.length
  const finished = await f.advance(ended)
  assert.equal(finished.done, true)
  assert.equal(finished.objectiveComplete, false)
  assert.equal(finished.motionId, undefined)
  assert.equal(finished.feedback?.type, 'outcome_unknown')
  assert.equal(f.task().feedback.executionEnded, true)
  assert.equal(finished.stepIndex, 0)
  assert.equal(f.dispatches.slice(before).some(item => item.payload.type === 'environment_command'), false)
})

for (const operation of ['acquire', 'select'] as const) {
  test(`unretained ${operation} reference returns failure evidence without retrying or dispatching`, async () => {
    const f = fixture({ steps: [operation === 'acquire'
      ? { kind: 'vision', operation, target: 'user', referenceFrameId: 'None' }
      : { kind: 'vision', operation, frameId: 'None', description: 'user', box: { x: .1, y: .2, width: .3, height: .4 } }] })
    ;(f.context as any).graphExecution.frame = () => undefined
    const result = await f.advance({ ...emptyVisionState(), image: visionFrame })
    assert.equal(result.done, true)
    assert.equal(result.objectiveComplete, false)
    assert.equal(typeof result.identificationError, 'string')
    assert.match(String(result.identificationError), /not retained by this execution/)
    assert.equal(result.failure, undefined, 'A missing reference is not a physical receipt')
    assert.equal(f.dispatches.length, 0)
    assert.equal((await wait.execute({ state: result }, f.context, {})).continue, false)
    const replay = await f.advance(result)
    assert.equal(replay.identificationError, result.identificationError)
    assert.equal(f.dispatches.length, 0)
  })
}

test('locomotion endpoint requests Finish once and requires original terminal receipt, not update ACK', async () => {
  const goal = { kind: 'distance' as const, direction: 'forward' as const, metres: 1, tolerance: .05 }
  const action = { ...motion, locomotionGoal: goal }
  const f = fixture({ steps: [{ kind: 'action', action }] })
  const source = { available: true, source: 'calibrated-ground-plane', robotId: 'p4', referenceId: 'plane', observedAt: new Date().toISOString(),
    xMetres: 0, yMetres: 0, headingDegrees: 0, uncertaintyMetres: .02 }
  recordEnvironmentObservation({ ...observation, state: { ...observation.state, locomotionMeasurement: { position: { ...source, xMetres: 1 } } } })
  const state = { ...f.state, action, locomotion: { initial: { position: source }, latest: { position: source }, reached: false } }
  let result = await f.advance(state)
  assert.equal(result.locomotion?.reached, true)
  assert.equal(JSON.parse(result.pendingControls!.controls).speed, 0)
  const finishId = result.pendingControls!.commandId
  result = await f.advance(result)
  assert.equal(f.dispatches.filter(d => d.payload.handler === 'environment.command').length, 1, 'repeated observation does not issue another Finish while the exact update is pending')
  assert.equal(f.dispatches.filter(d => d.payload.handler === 'environment.active-task-deadline').length, 1, 'Finish schedules a single terminal-receipt deadline')
  result = await f.receive(result, finishId, 'completed')
  assert.equal(result.stepIndex, 0)
  result = await f.receive(result, 'motion', 'completed')
  assert.equal(result.stepIndex, 1)
  assert.match(result.evidence.join('\n'), /locomotionGoal/)
  recordEnvironmentObservation(observation)
})

test('locomotion missing evidence does not start; evidence loss finishes existing motion and remains incomplete', async () => {
  const action = { ...motion, locomotionGoal: { kind: 'relativeTurn' as const, degrees: 90, tolerance: 2 } }
  const f = fixture({ steps: [{ kind: 'action', action }] })
  recordEnvironmentObservation({ ...observation, state: { ...observation.state, locomotionMeasurement: { yaw: { available: false, reason: 'IMU unavailable' } } } })
  const notStarted = await f.advance({ stepIndex: 0, updateRevision: 0, evidence: [] })
  assert.equal(notStarted.done, true)
  assert.equal(f.dispatches.length, 0)
  assert.equal(notStarted.objectiveComplete, false)
  let running = await f.advance({ ...f.state, action })
  assert.equal(JSON.parse(running.pendingControls!.controls).speed, 0)
  running = await f.receive(running, 'motion', 'completed')
  assert.equal(running.stepIndex, 0)
  assert.equal(running.objectiveComplete, false)
  assert.match(running.identificationError!.toString(), /IMU unavailable/)
  recordEnvironmentObservation(observation)
})

test('locomotion uses the source expiry deadline to finish when telemetry falls silent', async t => {
  const now = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now })
  const action = { ...motion, locomotionGoal: { kind: 'relativeTurn' as const, degrees: 90, tolerance: 2 } }
  const f = fixture({ steps: [{ kind: 'action', action }] })
  const source = { available: true, source: 'imu', robotId: 'p4', referenceId: 'boot', observedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 50).toISOString(), degrees: 0, uncertaintyDegrees: null }
  recordEnvironmentObservation({ ...observation, timestamp: new Date(now).toISOString(), state: { ...observation.state, locomotionMeasurement: { yaw: source } } })
  let result = await f.advance({ ...f.state, action })
  assert.equal(result.deadlineAt, now + 50)
  const wake = result.deadlineEffectId
  if (result.pendingControls) result = await f.receive(result, result.pendingControls.commandId, 'completed')
  t.mock.timers.setTime(now + 51)
  result = (await wait.execute({ state: { ...result, pendingEvents: [{ kind: 'work_result', payload: { effectId: wake, result: { state: 'completed' } } }] } }, f.context, {})).state
  result = await f.advance(result)
  assert.equal(JSON.parse(result.pendingControls!.controls).speed, 0)
  assert.equal(result.locomotion?.reached, false)
  assert.match(result.locomotion!.incomplete!, /unavailable/)
  t.mock.timers.reset()
  recordEnvironmentObservation(observation)
})

test('locomotion wait subscribes only to its selected sensor event channel', async () => {
  const action = { ...motion, locomotionGoal: { kind: 'relativeTurn' as const, degrees: 90, tolerance: 2 } }
  const f = fixture({ steps: [{ kind: 'action', action }] })
  let reason = ''
  ;(f.context as any).graphExecution.waitForEvent = (value: string) => { reason = value; throw new Error('WAIT') }
  await assert.rejects(wait.execute({ state: { ...f.state, action } }, f.context, {}), /WAIT/)
  assert.equal(reason, `active_task:${observation.sessionId}:perception:locomotion`)
})

test('distance navigation acquires its depth before motion and releases after failed measurement', async () => {
  const action = { ...motion, locomotionGoal: { kind: 'distance' as const, direction: 'forward' as const, metres: 1, tolerance: .1 } }
  const f = fixture({ steps: [{ kind: 'action', action }] })
  let state = await f.advance({ stepIndex: 0, updateRevision: 0, evidence: [] })
  assert.equal(f.dispatches.length, 1)
  assert.equal(f.dispatches[0].payload.input.vision.operation, 'depthDemand')
  assert.equal(f.dispatches[0].payload.input.vision.enabled, true)
  assert.equal(state.motionId, undefined)
  const consumerId = state.depthDemand!.consumerId
  state = (await wait.execute({ state: { ...state, pendingEvents: [{ kind: 'work_result', payload: {
    effectId: state.depthDemand!.effectId, result: { state: 'failed', error: { message: 'No camera measurement' } },
  } }] } }, f.context, {})).state
  assert.equal(state.done, true)
  assert.equal(state.objectiveComplete, false)
  assert.equal(state.depthDemand, undefined)
  assert.deepEqual(f.dispatches[1].payload.input.vision, { operation: 'depthDemand', consumerId, enabled: false })
  assert.equal(f.dispatches.some(d => d.payload.handler === 'environment.command'), false)
})

test('distance navigation starts from the measurement returned by its depth acquisition', async () => {
  const action = { ...motion, locomotionGoal: { kind: 'distance' as const, direction: 'forward' as const, metres: 1, tolerance: .1 } }
  const f = fixture({ steps: [{ kind: 'action', action }] })
  const measurement = { position: { available: true, source: 'fixture-depth', robotId: 'p4', referenceId: 'fresh-map',
    observedAt: new Date().toISOString(), xMetres: 0, yMetres: 0, headingDegrees: 0, uncertaintyMetres: null } }
  recordEnvironmentObservation({ ...observation, state: { ...observation.state,
    body: { authenticated: true, robotId: 'p4' }, locomotionMeasurement: measurement } })
  setEnvironmentBridgeEnabled(true)
  const disconnect = subscribeEnvironmentActions(observation.sessionId, () => {})
  try {
    let state = await f.advance({ stepIndex: 0, updateRevision: 0, evidence: [] })
    state = (await wait.execute({ state: { ...state, pendingEvents: [{ kind: 'work_result', payload: {
      effectId: state.depthDemand!.effectId, result: { state: 'completed', result: { vision: { enabled: true, locomotionMeasurement: measurement } } },
    } }] } }, f.context, {})).state
    state = await f.advance(state)
    assert.equal(state.locomotion?.initial.position?.referenceId, 'fresh-map')
    assert.equal(state.depthDemand?.ready, true)
    assert.ok(state.motionId)
    assert.equal(f.dispatches.filter(d => d.payload.handler === 'environment.command').length, 1)
  } finally { disconnect(); recordEnvironmentObservation(observation) }
})

test('locomotion metric target acquisition sends the exact retained frame before any gait admission', async () => {
  const target = { frameId: 'retained-source', frameTimestamp: new Date().toISOString(), box: { x: .1, y: .2, width: .3, height: .4 },
    groundContact: { x: .25, y: .6 } }
  const action = { ...motion, locomotionGoal: { kind: 'approach' as const, target, proximity: { kind: 'metric' as const, metres: 1, tolerance: .1 } } }
  const f = fixture({ steps: [{ kind: 'action', action }] })
  ;(f.context as any).graphExecution.frame = (id: string) => id === target.frameId ? { id, timestamp: target.frameTimestamp,
    dataUrl: 'data:image/jpeg;base64,c291cmNl', metadata: { robotId: 'p4', epoch: 3 } } : undefined
  let result = await f.advance({ stepIndex: 0, updateRevision: 0, evidence: [] })
  assert.equal(f.dispatches[0].payload.input.vision.operation, 'depthDemand')
  result = (await wait.execute({ state: { ...result, pendingEvents: [{ kind: 'work_result', payload: {
    effectId: result.depthDemand!.effectId, result: { state: 'completed', result: { vision: { enabled: true } } },
  } }] } }, f.context, {})).state
  result = await f.advance(result)
  const request = f.dispatches[1].payload
  assert.equal(request.handler, 'environment.visual-read')
  assert.deepEqual(request.input.vision.groundContact, target.groundContact)
  assert.equal(request.input.vision.sourceFrame.jpeg, 'c291cmNl')
  assert.equal(request.input.vision.sourceFrame.frameId, 'retained-source')
  assert.equal(result.motionId, undefined)
  result = (await wait.execute({ state: { ...result, pendingEvents: [{ kind: 'work_result', payload: {
    effectId: result.visionEffectId, result: { state: 'completed', result: { vision: { locomotionMeasurement: { target: {
      available: false, reason: 'Ground point could not be tracked', source: 'calibrated-ground-plane', robotId: 'p4', referenceId: 'plane',
      frameId: target.frameId, observedAt: target.frameTimestamp, uncertaintyMetres: null,
    } } } } } } }] } }, f.context, {})).state
  assert.equal(result.stepIndex, 0, 'Range acquisition is not completion of the selected approach')
  result = await f.advance(result)
  assert.equal(result.done, true)
  assert.equal(result.objectiveComplete, false)
  assert.equal(f.dispatches.filter(d => d.payload.handler === 'environment.command').length, 0)
})

test('locomotion follow passes its selected ending condition to the existing asynchronous evaluator', async () => {
  const now = new Date().toISOString()
  const target = { frameId: 'target-frame', frameTimestamp: now, box: { x: .2, y: .2, width: .3, height: .4 }, trackId: 'track', groundContact: { x: .3, y: .6 } }
  const goal = { kind: 'follow' as const, target, proximity: { kind: 'metric' as const, metres: 1, tolerance: .1 }, endingCondition: 'The target reaches the doorway' }
  const action = { ...motion, locomotionGoal: goal }
  const f = fixture({ steps: [{ kind: 'behavior', motion: action, target: 'selected target', completionCriteria: 'Different phase text', candidateLabels: [], identifyEveryFrames: 10, steering: null }] })
  const measurement = { target: { available: true, source: 'calibrated-ground-plane', robotId: 'p4', referenceId: 'plane',
    frameId: 'current-frame', observedAt: now, trackId: 'track', groundContact: target.groundContact, rangeMetres: 1, uncertaintyMetres: .02 } }
  recordEnvironmentObservation({ ...observation, state: { ...observation.state, locomotionMeasurement: measurement } })
  const state = { ...f.state, action, locomotionTargetAcquired: true, image: { id: 'current-frame', timestamp: now, dataUrl: 'data:image/jpeg;base64,c291cmNl' } }
  const result = await f.advance(state)
  const inference = f.dispatches.find(d => d.payload?.handler === 'environment.identify')
  assert.equal(inference.payload.input.completionCriteria, goal.endingCondition)
  assert.equal(result.locomotion?.reached, false)
  assert.equal(result.finishRequestedAt, undefined)
  recordEnvironmentObservation(observation)
})

test('locomotion image-relative target loss cannot reuse an earlier matching box as current evidence', async () => {
  const now = Date.now()
  const target = { frameId: 'selected', frameTimestamp: new Date(now).toISOString(), box: { x: .2, y: .2, width: .2, height: .2 }, trackId: 'chosen' }
  const action = { ...motion, locomotionGoal: { kind: 'approach' as const, target, proximity: { kind: 'imageRelative' as const, boxHeight: .5, tolerance: .02 } } }
  const f = fixture({ steps: [{ kind: 'action', action }] })
  const oldTarget = { available: true, source: 'visual-tracking', robotId: 'p4', referenceId: 'old', frameId: 'selected', trackId: 'chosen',
    observedAt: new Date(now - 1).toISOString(), expiresAt: new Date(now + 1000).toISOString(), boxHeight: .2, uncertaintyMetres: null }
  const perception = { version: 1, robotId: 'p4', epoch: 1, gatewayInstance: 'gateway', frameCounter: 2, timeBasis: 'gateway_receipt',
    observedAt: new Date(now).toISOString(), expiresAt: new Date(now + 1000).toISOString(), backend: 'fixture', model: 'fixture', summary: 'No matching target', objects: [], uncertainties: [] }
  recordEnvironmentObservation({ ...observation, state: { ...observation.state, perception, locomotionMeasurement: { target: oldTarget } } })
  let state = await f.advance({ ...f.state, action, locomotion: { initial: { target: oldTarget }, latest: { target: oldTarget }, reached: false } })
  assert.equal(JSON.parse(state.pendingControls!.controls).speed, 0)
  assert.match(state.locomotion!.incomplete!, /absent/)
  state = await f.receive(state, 'motion', 'completed')
  assert.equal(state.objectiveComplete, false)
  assert.equal(state.stepIndex, 0)
  recordEnvironmentObservation(observation)
})

test('active image-relative locomotion coasts through <1200ms tracker dropout, yaw-scans 1200-4000ms, resumes on reacquisition, and halts after >4000ms', async () => {
  const now = Date.now()
  const target = { frameId: 'selected', frameTimestamp: new Date(now - 500).toISOString(), box: { x: 0.55, y: 0.2, width: 0.2, height: 0.2 }, trackId: 'cone-1' }
  const action = { ...motion, locomotionGoal: { kind: 'approach' as const, target, proximity: { kind: 'imageRelative' as const, boxHeight: 0.5, tolerance: 0.02 } } }
  const f = fixture({ steps: [{ kind: 'action', action }] })

  const withPerception = (perception: any) => ({
    ...observation,
    state: {
      ...observation.state,
      body: { authenticated: true, cameraReady: true, robotId: 'p4' },
      gateway: { robots: { p4: { epoch: 1, connection_state: 'online' } } },
      perception,
    },
  })

  // 1. Live sighting establishes verified lastSeenTarget (center x = 0.65 -> horizontalOffset = -0.15 -> right turn -15).
  const seenPerception = {
    version: 1, robotId: 'p4', epoch: 1, gatewayInstance: 'gateway', frameCounter: 10, timeBasis: 'gateway_receipt',
    observedAt: new Date(now - 400).toISOString(), expiresAt: new Date(now + 1600).toISOString(),
    backend: 'fixture', model: 'fixture', summary: 'Cone visible',
    objects: [{ label: 'traffic cone', score: 0.9, trackId: 'cone-1', box: { x: 0.55, y: 0.2, width: 0.2, height: 0.2 } }],
    uncertainties: [],
  }
  recordEnvironmentObservation(withPerception(seenPerception))
  let state = await f.advance({ ...f.state, action })
  state = await f.receive(state, state.pendingControls!.commandId, 'completed')
  assert.ok(state.locomotion?.lastSeenTarget)
  assert.equal(state.locomotion?.incomplete, undefined)

  // 2. <1200ms dropout (~400ms since sighting): gentle coasting without aborting gait.
  const dropoutPerception = {
    ...seenPerception, frameCounter: 11, observedAt: new Date(now).toISOString(),
    summary: 'Transient detector dropout', objects: [],
  }
  recordEnvironmentObservation(withPerception(dropoutPerception))
  state = await f.advance(state)
  assert.equal(state.locomotion?.incomplete, undefined)
  assert.equal(state.locomotion?.progress?.targetCoasting, true)
  const coastControls = JSON.parse(state.pendingControls!.controls)
  assert.equal(coastControls.forward, 35)
  assert.equal(coastControls.turn, -15)
  state = await f.receive(state, state.pendingControls!.commandId, 'completed')

  // 3. 1200-2600ms dropout (~1800ms since sighting): in-place local yaw scan toward last seen side (-45).
  state = await f.advance({
    ...state,
    locomotion: { ...state.locomotion!, lastSeenTarget: { ...state.locomotion!.lastSeenTarget!, observedAtMs: Date.now() - 1_800 } },
  })
  assert.equal(state.locomotion?.incomplete, undefined)
  assert.equal(state.locomotion?.progress?.targetReacquiringScan, true)
  const firstScanControls = JSON.parse(state.pendingControls!.controls)
  assert.equal(firstScanControls.forward, 0)
  assert.equal(firstScanControls.turn, -45)
  state = await f.receive(state, state.pendingControls!.commandId, 'completed')

  // 4. 2600-4000ms dropout (~3200ms since sighting): sweeps opposite yaw direction (+45).
  state = await f.advance({
    ...state,
    locomotion: { ...state.locomotion!, lastSeenTarget: { ...state.locomotion!.lastSeenTarget!, observedAtMs: Date.now() - 3_200 } },
  })
  assert.equal(state.locomotion?.incomplete, undefined)
  const oppositeScanControls = JSON.parse(state.pendingControls!.controls)
  assert.equal(oppositeScanControls.forward, 0)
  assert.equal(oppositeScanControls.turn, 45)
  state = await f.receive(state, state.pendingControls!.commandId, 'completed')

  // 5. Reacquisition during scan resumes normal forward approach.
  const reacquiredPerception = {
    ...seenPerception, frameCounter: 15, observedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 2000).toISOString(),
    objects: [{ label: 'traffic cone', score: 0.92, trackId: 'cone-1', box: { x: 0.4, y: 0.2, width: 0.2, height: 0.25 } }],
  }
  recordEnvironmentObservation(withPerception(reacquiredPerception))
  state = await f.advance(state)
  assert.equal(state.locomotion?.incomplete, undefined)
  assert.equal(state.locomotion?.progress?.targetCoasting, undefined)
  assert.equal(state.locomotion?.progress?.targetReacquiringScan, undefined)
  const resumedControls = JSON.parse(state.pendingControls!.controls)
  assert.equal(resumedControls.forward, 100)
  state = await f.receive(state, state.pendingControls!.commandId, 'completed')

  // 6. >4000ms absence halts gait (speed: 0) and marks objective incomplete.
  recordEnvironmentObservation(withPerception({ ...dropoutPerception, frameCounter: 20, observedAt: new Date().toISOString() }))
  state = await f.advance({
    ...state,
    locomotion: { ...state.locomotion!, lastSeenTarget: { ...state.locomotion!.lastSeenTarget!, observedAtMs: Date.now() - 4_500 } },
  })
  assert.equal(JSON.parse(state.pendingControls!.controls).speed, 0)
  assert.match(String(state.locomotion?.incomplete), /absent/)
  state = await f.receive(state, 'motion', 'completed')
  assert.equal(state.objectiveComplete, false)
  recordEnvironmentObservation(observation)
})

for (const failed of [false, true]) test(`locomotion frame-box selection ${failed ? 'failure stays incomplete' : 'returns actual receipt for track selection'} without starting a gait`, async () => {
  const target = { frameId: 'exact-source', frameTimestamp: new Date().toISOString(), box: { x: .2, y: .3, width: .1, height: .2 } }
  const goal = { kind: 'approach' as const, target, proximity: { kind: 'imageRelative' as const, boxHeight: .5, tolerance: .05 } }
  const f = fixture({ steps: [{ kind: 'action', action: { ...motion, locomotionGoal: goal } }] })
  const frame = { id: target.frameId, timestamp: target.frameTimestamp, dataUrl: 'data:image/jpeg;base64,c291cmNl' }
  ;(f.context as any).graphExecution.frame = (id: string) => id === frame.id ? frame : undefined
  let state = await f.advance({ stepIndex: 0, updateRevision: 0, evidence: [] })
  assert.deepEqual(f.dispatches[0].payload.input.vision, { operation: 'select', frame, box: target.box, description: decision.objective })
  assert.equal(state.motionId, undefined)
  const receipt = { operation: 'select', queryId: 'actual-query', referenceFrameId: frame.id, tracking: true }
  const result = failed ? { state: 'failed', error: { message: 'Selected source could not be decoded' } }
    : { state: 'completed', result: { vision: receipt } }
  state = (await wait.execute({ state: { ...state, pendingEvents: [{ kind: 'work_result', payload: { effectId: state.visionEffectId, result } }] } }, f.context, {})).state
  state = await f.advance(state)
  assert.equal(state.stepIndex, 0, 'Selection does not fulfill the movement goal')
  assert.equal(state.motionId, undefined)
  assert.equal(f.dispatches.filter(d => d.payload.handler === 'environment.command').length, 0)
  if (failed) {
    assert.match(String(state.identificationError), /could not be decoded/)
    assert.equal(state.objectiveComplete, false)
  } else {
    assert.deepEqual(state.visionResult, receipt)
    assert.equal(state.queryId, receipt.queryId)
    assert.equal(state.planningRequired, true)
    assert.equal(JSON.parse(state.evidence.at(-1)!).motionStarted, false)
    assert.deepEqual(JSON.parse(state.evidence.at(-1)!).locomotionGoal, goal)
    assert.equal(f.dispatches.length, 1, 'Returning for planning never reissues selection or starts a gait')

    const resumedWithoutTrack = await f.advance({ ...state, planningRequired: undefined })
    assert.equal(f.dispatches.length, 1, 'Re-entry on the same referenceFrameId without a trackId must not re-dispatch select')
    assert.equal(resumedWithoutTrack.done, true)
    assert.equal(resumedWithoutTrack.objectiveComplete, false)
    assert.match(String(resumedWithoutTrack.identificationError), /Selected target is absent from current perception/)
  }
})

for (const lateral of [true, false]) test(`locomotion Crab correction preserves motion ownership with lateral support ${lateral}`, async () => {
  const now = new Date().toISOString()
  const position = { available: true, source: 'calibrated-ground-plane', robotId: 'p4', referenceId: 'plane', observedAt: now,
    xMetres: 0, yMetres: 0, headingDegrees: 0, uncertaintyMetres: null }
  const action = { ...motion, gait: 'crab' as const, direction: 'left' as const,
    locomotionGoal: { kind: 'distance' as const, direction: 'left' as const, metres: 1, tolerance: .05 } }
  const f = fixture({ steps: [{ kind: 'action', action }] })
  recordEnvironmentObservation({ ...observation, capabilities: { ...observation.capabilities,
    locomotion: { commands: ['crab'], goalKinds: ['distance'], lateral } },
    state: { ...observation.state, locomotionMeasurement: { position: { ...position, xMetres: 0.2, yMetres: 0.6 } } } })
  const state = await f.advance(lateral ? { ...f.state, action, locomotion: { initial: { position }, latest: { position }, reached: false } }
    : { stepIndex: 0, updateRevision: 0, evidence: [] })
  if (!lateral) {
    assert.equal(state.done, true)
    assert.equal(state.objectiveComplete, false)
    assert.match(String(state.identificationError), /requires negotiated lateral/)
    assert.equal(f.dispatches.length, 0)
    recordEnvironmentObservation(observation)
    return
  }
  const controls = JSON.parse(state.pendingControls!.controls)
  assert.equal(state.motionId, 'motion')
  assert.equal(state.pendingControls!.motionId, 'motion')
  assert.equal(state.objectiveComplete, undefined)
  assert.equal(state.finishRequestedAt, undefined)
  if (lateral) {
    assert.equal(controls.lateral, 100)
    assert.ok(Math.abs(controls.forward) < 1e-12)
    assert.equal(controls.turn, 0)
  }
  // Overshooting 1.0m to 1.2m completes cleanly via Finish (speed=0) rather than reversing lateral to -100
  recordEnvironmentObservation({ ...observation, capabilities: { ...observation.capabilities,
    locomotion: { commands: ['crab'], goalKinds: ['distance'], lateral } },
    state: { ...observation.state, locomotionMeasurement: { position: { ...position, xMetres: 0.2, yMetres: 1.2 } } } })
  const overshot = await f.advance({ ...state, pendingControls: undefined, acknowledgedControls: state.pendingControls?.controls })
  assert.ok(typeof overshot.finishRequestedAt === 'number', 'Overshot 1D Crab distance must request Finish cleanly')
  assert.equal(JSON.parse(overshot.pendingControls!.controls).speed, 0)
  recordEnvironmentObservation(observation)
})

test('supported lateral updates retain simultaneous forward and turn under the original command', async () => {
  recordEnvironmentObservation({ ...observation, capabilities: { ...observation.capabilities,
    locomotion: { commands: ['crab'], goalKinds: ['visual'], lateral: true } } })
  const action = { ...motion, gait: 'crab' as const, forward: 40, turn: -20, lateral: 35 }
  const f = fixture({ steps: [{ kind: 'action', action }] })
  const state = await f.advance({ ...f.state, action })
  assert.deepEqual(JSON.parse(state.pendingControls!.controls), { speed: motion.speed, forward: 40, turn: -20, lateral: 35 })
  assert.equal(state.pendingControls!.motionId, 'motion')
  recordEnvironmentObservation(observation)
})

for (const available of [true, false]) test(`locomotion visual goal uses camera availability ${available} without recognition`, async () => {
  const bridge = await import('./store.js')
  bridge.setEnvironmentBridgeEnabled(true)
  const unsubscribe = bridge.subscribeEnvironmentActions(observation.sessionId, () => {})
  const now = Date.now()
  const camera = { available, source: 'camera-frame', robotId: 'p4', referenceId: 'camera-session', frameId: 'frame',
    observedAt: new Date(now).toISOString(), expiresAt: new Date(now + 10000).toISOString(), ...(!available ? { reason: 'camera unavailable' } : {}) }
  const action = { ...motion, locomotionGoal: { kind: 'visual' as const, target: 'selected target', completionCriteria: 'Selected view is visible' } }
  const f = fixture({ steps: [{ kind: 'behavior', motion: action, target: 'selected target', completionCriteria: 'Selected view is visible',
    candidateLabels: [], identifyEveryFrames: 10, steering: null }] })
  recordEnvironmentObservation({ ...observation, state: { ...observation.state, body: { authenticated: true, robotId: 'p4' }, locomotionMeasurement: { camera } } })
  let state = await f.advance({ stepIndex: 0, updateRevision: 0, evidence: [] })
  assert.equal(state.perception, undefined)
  if (available) {
    assert.ok(state.depthDemand?.effectId, 'Visual locomotion goals acquire MoGe depthDemand before starting motion')
    state = await f.advance({ ...state, depthDemand: { ...state.depthDemand, ready: true, effectId: undefined } })
    assert.ok(state.motionId)
    assert.ok(state.snapshotId)
    assert.equal(state.planningRequired, undefined, 'No recognition gap is invented for a camera-only goal')
    assert.equal(state.deadlineAt, Date.parse(camera.expiresAt))
  } else {
    assert.equal(state.motionId, undefined)
    assert.equal(state.objectiveComplete, false)
    assert.equal(state.done, true)
    assert.equal(f.dispatches.length, 0)
  }
  unsubscribe()
  bridge.setEnvironmentBridgeEnabled(false)
  recordEnvironmentObservation(observation)
})

test('locomotion visual camera loss during inference requests Finish but waits for original termination', async () => {
  const action = { ...motion, locomotionGoal: { kind: 'visual' as const, target: 'selected target', completionCriteria: 'Selected view is visible' } }
  const f = fixture({ steps: [{ kind: 'behavior', motion: action, target: 'selected target', completionCriteria: 'Selected view is visible',
    candidateLabels: [], identifyEveryFrames: 10, steering: null }] })
  const camera = { available: true, source: 'camera-frame', robotId: 'p4', referenceId: 'camera-session',
    observedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 10000).toISOString() }
  recordEnvironmentObservation({ ...observation, state: { ...observation.state, body: { authenticated: true, robotId: 'p4' }, locomotionMeasurement: { camera } } })
  const image = { id: 'original-evaluator-frame', timestamp: new Date(Date.now() - 10000).toISOString(), dataUrl: 'data:image/jpeg;base64,c291cmNl' }
  let state = await f.advance({ ...f.state, action, image })
  assert.ok(state.identificationEffectId)
  assert.equal(state.identificationRequest?.expiresAt, undefined, 'Current camera freshness is separate from the historical inference image')
  state = await f.advance(state)
  assert.equal(state.finishRequestedAt, undefined, 'Slow inference does not imply loss of the live camera')
  recordEnvironmentObservation({ ...observation, state: { ...observation.state, locomotionMeasurement: { camera: { ...camera, available: false, reason: 'camera stream lost' } } } })
  // Acknowledge the in-flight steering update before observing the requested Finish.
  if (state.pendingControls) state = await f.receive(state, state.pendingControls.commandId, 'completed')
  state = await f.advance(state)
  assert.equal(JSON.parse(state.pendingControls!.controls).speed, 0)
  assert.match(state.locomotion!.incomplete!, /camera stream lost/)
  state = await f.receive(state, state.pendingControls!.commandId, 'completed')
  recordEnvironmentObservation({ ...observation, state: { ...observation.state, locomotionMeasurement: { camera } } })
  state = await f.advance(state)
  assert.match(state.locomotion!.incomplete!, /camera stream lost/, 'Recovered camera does not erase the interrupted goal outcome')
  assert.equal(state.done, undefined, 'Finish ACK is not original gait termination')
  state = await f.receive(state, 'motion', 'completed')
  assert.equal(state.done, true)
  assert.equal(state.objectiveComplete, false)
  recordEnvironmentObservation(observation)
})

for (const selectedLateral of [undefined, 35]) test(`locomotion Finish clears ${selectedLateral === undefined ? 'controller-derived' : 'model-selected'} lateral while retaining original receipt ownership`, async () => {
  const position = { available: true, source: 'calibrated-ground-plane', robotId: 'p4', referenceId: 'plane', observedAt: new Date().toISOString(),
    xMetres: 0, yMetres: 0, headingDegrees: 0, uncertaintyMetres: null }
  const action = { ...motion, gait: 'crab' as const, lateral: selectedLateral,
    locomotionGoal: { kind: 'distance' as const, direction: 'left' as const, metres: 1, tolerance: .05 } }
  const f = fixture({ steps: [{ kind: 'action', action }] })
  recordEnvironmentObservation({ ...observation, capabilities: { ...observation.capabilities,
    locomotion: { commands: ['crab'], goalKinds: ['distance'], lateral: true } },
    state: { ...observation.state, locomotionMeasurement: { position: { ...position, yMetres: 1 } } } })
  let state = await f.advance({ ...f.state, action, locomotion: { initial: { position }, latest: { position }, reached: false } })
  assert.equal(JSON.parse(state.pendingControls!.controls).lateral, 0)
  assert.equal(JSON.parse(state.pendingControls!.controls).speed, 0)
  state = await f.receive(state, state.pendingControls!.commandId, 'completed')
  assert.equal(state.stepIndex, 0)
  state = await f.receive(state, 'motion', 'completed')
  assert.equal(state.stepIndex, 1)
  recordEnvironmentObservation(observation)
})

test('short-horizon multi-step distance navigation retains warm depthDemand across steps and releases only on objectiveComplete', async () => {
  const shortStep = { ...motion, locomotionGoal: { kind: 'distance' as const, direction: 'forward' as const, metres: 0.45, tolerance: 0.08 } }
  const multiStep: EnvironmentTaskProgram = {
    steps: [
      { kind: 'action', action: shortStep },
      { kind: 'action', action: { type: 'captureImage' } },
      { kind: 'action', action: shortStep },
    ],
  }
  const f = fixture(multiStep)
  ;(f.context as any).activeTaskDecision = { ...decision, objectiveComplete: true }
  const nowMs = Date.now()
  const posAt = (xMetres: number, counter: number) => ({
    position: {
      available: true, source: 'moge2-imu-landmark-odometry', robotId: 'p4', referenceId: 'room-ref',
      frameCounter: counter, frameId: `f-${counter}`, observedAt: new Date(nowMs).toISOString(),
      xMetres, yMetres: 0, headingDegrees: 0, uncertaintyMetres: null,
    } as any,
  })
  recordEnvironmentObservation({ ...observation, state: { ...observation.state, body: { authenticated: true, cameraReady: true, robotId: 'p4' }, locomotionMeasurement: posAt(0, 1) } })
  setEnvironmentBridgeEnabled(true)
  const disconnect = subscribeEnvironmentActions(observation.sessionId, () => {})
  try {
    let state = await f.advance({ stepIndex: 0, updateRevision: 0, evidence: [] })
    assert.equal(f.dispatches.filter(d => d.payload.input?.vision?.operation === 'depthDemand' && d.payload.input.vision.enabled === true).length, 1)
    state = (await wait.execute({ state: { ...state, pendingEvents: [{ kind: 'work_result', payload: {
      effectId: state.depthDemand!.effectId, result: { state: 'completed', result: { vision: { enabled: true, locomotionMeasurement: posAt(0, 1) } } },
    } }] } }, f.context, {})).state
    state = await f.advance(state)
    const firstMoveId = state.motionId!
    assert.ok(firstMoveId)
    state = (await wait.execute({ state: { ...state, pendingEvents: [{ kind: 'action_accepted', actionId: firstMoveId, payload: {} }] } }, f.context, {})).state

    // Reach 0.45m endpoint on Step 0
    recordEnvironmentObservation({ ...observation, state: { ...observation.state, body: { authenticated: true, cameraReady: true, robotId: 'p4' }, locomotionMeasurement: posAt(0.45, 2) } })
    state = await f.advance(state)
    if (state.pendingControls) state = await f.receive(state, state.pendingControls.commandId, 'completed')
    state = await f.receive(state, firstMoveId, 'completed')
    assert.equal(state.stepIndex, 1)
    assert.equal(state.depthDemand?.ready, true, 'settleAction must keep depthDemand warm for subsequent steps')
    assert.equal(f.dispatches.some(d => d.payload.input?.vision?.operation === 'depthDemand' && d.payload.input.vision.enabled === false), false)

    // Step 1: captureImage
    state = await f.advance(state)
    const snapId = state.motionId!
    state = (await wait.execute({ state: { ...state, pendingEvents: [
      { kind: 'observation_received', actionId: snapId, payload: { environmentObservation: { ...observation, visual: { id: 'snap-1', timestamp: new Date(Date.now() + 5).toISOString(), mimeType: 'image/jpeg', dataUrl: 'data:image/jpeg;base64,/9j/2Q==', metadata: { actionId: snapId } } } } },
    ] } }, f.context, {})).state
    state = await f.receive(state, snapId, 'completed')
    assert.equal(state.stepIndex, 2)
    assert.equal(state.depthDemand?.ready, true)

    // Step 2: second 0.45m step from x=0.45 -> x=0.90 WITHOUT re-acquiring depthDemand
    state = await f.advance(state)
    assert.equal(f.dispatches.filter(d => d.payload.input?.vision?.operation === 'depthDemand' && d.payload.input.vision.enabled === true).length, 1, 'Second step must reuse warm depthDemand')
    const secondMoveId = state.motionId!
    assert.ok(secondMoveId && secondMoveId !== firstMoveId)
    recordEnvironmentObservation({ ...observation, state: { ...observation.state, body: { authenticated: true, cameraReady: true, robotId: 'p4' }, locomotionMeasurement: posAt(0.90, 3) } })
    state = (await wait.execute({ state: { ...state, pendingEvents: [{ kind: 'action_accepted', actionId: secondMoveId, payload: {} }] } }, f.context, {})).state
    state = await f.advance(state)
    if (state.pendingControls) state = await f.receive(state, state.pendingControls.commandId, 'completed')
    state = await f.receive(state, secondMoveId, 'completed')
    state = await f.advance(state)
    assert.equal(state.done, true)
    assert.equal(state.objectiveComplete, true)
    assert.equal(state.depthDemand, undefined)
    assert.equal(f.dispatches.filter(d => d.payload.input?.vision?.operation === 'depthDemand' && d.payload.input.vision.enabled === false).length, 1)
  } finally {
    disconnect()
    setEnvironmentBridgeEnabled(false)
    recordEnvironmentObservation(observation)
  }
})

test('stalled Active Task distance step sends speed=0 Finish, records recovery evidence, and retains warm depthDemand for turn recovery', async t => {
  const baseMs = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: baseMs })
  const shortStep = { ...motion, locomotionGoal: { kind: 'distance' as const, direction: 'forward' as const, metres: 0.45, tolerance: 0.08 } }
  const f = fixture({ steps: [{ kind: 'action', action: shortStep }] })
  const mkObs = (fc: number, dtMs: number, xMetres: number) => ({
    ...observation,
    timestamp: new Date(baseMs + dtMs).toISOString(),
    state: {
      ...observation.state,
      body: { authenticated: true, robotId: 'p4' },
      locomotionMeasurement: {
        position: {
          available: true, source: 'moge2-imu-landmark-odometry', robotId: 'p4', referenceId: 'room-ref',
          frameCounter: fc, frameId: `f-${fc}`, observedAt: new Date(baseMs + dtMs).toISOString(),
          expiresAt: new Date(baseMs + dtMs + 5000).toISOString(),
          xMetres, yMetres: 0, headingDegrees: 0, uncertaintyMetres: null,
        } as any,
      },
    },
  })
  recordEnvironmentObservation(mkObs(10, 0, 0))
  try {
    let state = await f.advance({ ...f.state, action: shortStep, locomotion: undefined })
    if (state.pendingControls) state = await f.receive(state, state.pendingControls.commandId, 'completed')

    for (const [fc, dt] of [[11, 1500], [12, 3000], [13, 4500], [14, 6000]] as const) {
      t.mock.timers.setTime(baseMs + dt)
      recordEnvironmentObservation(mkObs(fc, dt, 0.01))
      state = await f.advance(state)
      if (state.pendingControls && !state.finishRequestedAt) {
        state = await f.receive(state, state.pendingControls.commandId, 'completed')
      }
    }
    assert.ok(state.finishRequestedAt, 'Stalled forward step must request speed=0 Finish')
    assert.equal(JSON.parse(state.pendingControls!.controls).speed, 0)
    assert.match(state.locomotion?.incomplete ?? '', /Locomotion progress stalled/)
    state = await f.receive(state, state.pendingControls!.commandId, 'completed')
    state = await f.receive(state, 'motion', 'completed')
    assert.equal(state.done, true)
    assert.equal(state.objectiveComplete, false)
    assert.equal(state.depthDemand?.ready, true, 'Incomplete stalled step retains warm depthDemand for turn recovery')
  } finally {
    t.mock.timers.reset()
    recordEnvironmentObservation(observation)
  }
})

test('relativeTurn Finish replaces earlier yaw deadline and settles cleanly when terminal receipt is already queued past 5s wall clock', async t => {
  const baseMs = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: baseMs })
  const goal = { kind: 'relativeTurn' as const, degrees: -71, tolerance: 8 }
  const action = { ...motion, direction: 'right' as const, locomotionGoal: goal }
  const f = fixture({ steps: [{ kind: 'action', action }] })
  const queuedEvents: any[] = []
  ;(f.context as any).graphExecution.pendingEvents = () => queuedEvents
  ;(f.context as any).graphExecution.waitForEvent = () => {
    if (!queuedEvents.length) throw new Error('WAIT')
    return queuedEvents.shift()
  }
  const mkYawObs = (dtMs: number, degrees: number, ttlMs = 1500) => ({
    ...observation,
    timestamp: new Date(baseMs + dtMs).toISOString(),
    state: {
      ...observation.state,
      locomotionMeasurement: {
        yaw: {
          available: true, source: 'imu', robotId: 'p4', referenceId: 'boot',
          observedAt: new Date(baseMs + dtMs).toISOString(),
          expiresAt: new Date(baseMs + dtMs + ttlMs).toISOString(),
          degrees, uncertaintyDegrees: null,
        },
      },
    },
  })
  try {
    // 1. Start turn at 0 deg -> schedules yaw expiry deadline at baseMs + 1500
    recordEnvironmentObservation(mkYawObs(0, 0, 1500))
    let state = await f.advance({ ...f.state, action })
    assert.equal(state.deadlineAt, baseMs + 1500)
    const earlierDeadlineId = state.deadlineEffectId
    assert.ok(earlierDeadlineId)
    if (state.pendingControls) state = await f.receive(state, state.pendingControls.commandId, 'completed')

    // 2. Reach -71 deg at +1800ms -> requests Finish and replaces earlier yaw deadline with finishRequestedAt + 5000
    t.mock.timers.setTime(baseMs + 1800)
    recordEnvironmentObservation(mkYawObs(1800, -71, 1500))
    state = await f.advance(state)
    assert.equal(state.locomotion?.reached, true)
    assert.equal(state.finishRequestedAt, baseMs + 1800)
    assert.equal(state.deadlineAt, baseMs + 1800 + 5000)
    assert.notEqual(state.deadlineEffectId, earlierDeadlineId)
    assert.equal(JSON.parse(state.pendingControls!.controls).speed, 0)
    assert.equal(
      f.dispatches.some(d => d.payload.handler === 'environment.cancel-owned-work' && d.payload.input?.deadlineEffectId === earlierDeadlineId),
      true,
      'Requesting Finish must cancel the superseded yaw-expiry deadline',
    )

    // 3. Finish update ACK arrives at +1850ms
    t.mock.timers.setTime(baseMs + 1850)
    state = await f.receive(state, state.pendingControls!.commandId, 'completed')

    // 4. Terminal physical_result for original motion is already queued in execution.pendingEvents()
    //    at +2200ms, but step does not execute until +7500ms (> 5s after finishRequestedAt & past yaw expiresAt)
    queuedEvents.push({
      kind: 'physical_result',
      actionId: 'motion',
      payload: {
        feedback: {
          id: 'motion-completed',
          actionId: 'motion',
          type: 'completed',
          message: 'done',
          timestamp: new Date(baseMs + 2200).toISOString(),
        },
      },
    })
    t.mock.timers.setTime(baseMs + 7500)
    state = await f.advance(state)
    assert.equal(state.identificationError, undefined, 'Queued terminal receipt must not trigger false 5s Finish timeout')
    assert.equal(state.cancellationRequestedAt, undefined)
    assert.equal(state.locomotion?.incomplete, undefined)

    // 5. Wait consumes the queued terminal receipt and completes the turn step cleanly
    const waited = await wait.execute({ state }, f.context, {})
    assert.equal(waited.state.stepIndex, 1)
    assert.equal(waited.state.identificationError, undefined)
    assert.equal(waited.state.failure, undefined)
    assert.equal(waited.state.feedback?.type, 'completed')
  } finally {
    t.mock.timers.reset()
    recordEnvironmentObservation(observation)
  }
})

test('C13: distance walk dispatches depthDemand refresh after landmark reset even when existingConsumer and depthSpatial are warm, and does not let stale cached observation overwrite fresh work_result', async () => {
  const {
    dispatchEnvironmentVisualReads,
    getActiveEnvironmentDepthConsumer,
    recordEnvironmentVisualReadResult,
  } = await import('./store.js')
  const { getQueueManager } = await import('../queue/unified-queue-manager.js')
  const { openExecutionStore } = await import('../durable-execution/storage.js')

  const baseMs = Date.now()
  const t0Iso = new Date(baseMs - 1000).toISOString()
  const t1Iso = new Date(baseMs - 500).toISOString()
  const t2Iso = new Date(baseMs).toISOString()
  const expiresIso = new Date(baseMs + 10_000).toISOString()
  const openDepthGrid = {
    available: true,
    schema: 'ainekio-depth-grid-v1',
    rows: 8,
    columns: 8,
    centerMetres: 1.85,
    values: Array.from({ length: 64 }, () => 1.85),
    valid: Array.from({ length: 64 }, () => true),
  }

  // 1. Register an active warm depth consumer for this execution (e.g. from prior turn/inspect_frame)
  const store = openExecutionStore('fixture')
  const execRecord = store.create('fixture', {
    graphId: 'c13-post-reset-depth-fixture',
    graphHash: 'c13-v1',
    runtimeVersion: 'fixture',
    checkpointSchemaVersion: 1,
    nodeVersions: {},
  })
  const resetObs = {
    ...observation,
    timestamp: t0Iso,
    state: {
      ...observation.state,
      body: { authenticated: true, cameraReady: true, robotId: 'p4' },
      locomotionMeasurement: {
        position: {
          available: false,
          reason: 'Camera tracking lost; new local reference established',
          source: 'moge2-imu-landmark-odometry',
          robotId: 'p4',
          referenceId: 'reset-795',
          frameCounter: 795,
          frameId: 'ainekio-camera-gw-p4-1-795',
          observedAt: t0Iso,
          expiresAt: expiresIso,
          depthSpatial: openDepthGrid,
        } as any,
      },
    },
  }
  recordEnvironmentObservation(resetObs)
  setEnvironmentBridgeEnabled(true)
  const disconnect = subscribeEnvironmentActions(observation.sessionId, () => {})
  const manager = getQueueManager()
  const warmConsumerId = `${execRecord.executionId}:sense-depth`
  manager.enqueue({
    type: 'generic',
    handler: 'environment.visual-read',
    resource: `environment-depth-acquire:${warmConsumerId}`,
    source: 'environment',
    username: 'fixture',
    maxAttempts: 1,
    input: {
      sessionId: observation.sessionId,
      depthExecutionId: execRecord.executionId,
      vision: { operation: 'depthDemand', consumerId: warmConsumerId, enabled: true },
    },
  })
  const [acquired] = dispatchEnvironmentVisualReads(observation.sessionId, 'conn-c13')
  assert.ok(acquired, 'Warm depthDemand acquisition must dispatch to adapter')
  recordEnvironmentVisualReadResult({ ...acquired, vision: { enabled: true } })
  assert.equal(getActiveEnvironmentDepthConsumer(observation.sessionId, execRecord.executionId), warmConsumerId)

  try {
    const walkAction = {
      ...motion,
      direction: 'forward' as const,
      locomotionGoal: { kind: 'distance' as const, direction: 'forward' as const, metres: 0.4, tolerance: 0.08 },
    }
    const f = fixture({ steps: [{ kind: 'action', action: walkAction }] })
    ;(f.context as any).graphExecution.executionId = execRecord.executionId
    ;(f.context as any).activeTaskDecision = { ...decision, objectiveComplete: true }

    // 2. Starting distance walk on stale available:false reset frame MUST NOT short-circuit depthDemand or fail in 0ms
    let state = await f.advance({ stepIndex: 0, updateRevision: 0, evidence: [] })
    assert.equal(state.done, undefined, 'Must not fail immediately against stale landmark-reset frame')
    assert.equal(state.identificationError, undefined)
    assert.equal(state.motionId, undefined)
    assert.equal(state.depthDemand?.consumerId, warmConsumerId)
    assert.equal(state.depthDemand?.ready, false)
    assert.ok(state.depthDemand?.effectId)
    assert.equal(f.dispatches.length, 1)
    assert.equal(f.dispatches[0].payload.handler, 'environment.visual-read')
    assert.deepEqual(f.dispatches[0].payload.input.vision, {
      operation: 'depthDemand',
      consumerId: warmConsumerId,
      enabled: true,
    })

    // 3. depthDemand work_result returns fresh post-reset position (available: true, frame 796),
    //    while cached bridge observation STILL holds stale reset frame 795 (available: false).
    const freshMeasurement = {
      position: {
        available: true,
        source: 'moge2-imu-landmark-odometry',
        robotId: 'p4',
        referenceId: 'post-reset-ref',
        frameCounter: 796,
        frameId: 'ainekio-camera-gw-p4-1-796',
        observedAt: t1Iso,
        expiresAt: expiresIso,
        xMetres: 0,
        yMetres: 0,
        headingDegrees: 0,
        uncertaintyMetres: null,
        depthSpatial: openDepthGrid,
      } as any,
    }
    state = (await wait.execute({
      state: {
        ...state,
        pendingEvents: [{
          kind: 'work_result',
          payload: {
            effectId: state.depthDemand!.effectId,
            result: { state: 'completed', result: { vision: { enabled: true, locomotionMeasurement: freshMeasurement } } },
          },
        }],
      },
    }, f.context, {})).state
    assert.equal(state.depthDemand?.ready, true)

    // Next advance must preserve fresh work_result measurement and start the walk cleanly!
    state = await f.advance(state)
    assert.equal(state.done, undefined)
    assert.equal(state.identificationError, undefined)
    assert.equal(state.locomotion?.initial.position?.referenceId, 'post-reset-ref')
    assert.equal(state.locomotion?.latest.position?.available, true)
    assert.ok(state.motionId, 'Distance walk must start cleanly on post-reset position')
    assert.equal(f.dispatches.filter(d => d.payload.handler === 'environment.command').length, 1)

    // 4. Subsequent fresh live observation reaching 0.4m finishes and completes the walk cleanly
    const moveId = state.motionId!
    state = (await wait.execute({
      state: { ...state, pendingEvents: [{ kind: 'action_accepted', actionId: moveId, payload: {} }] },
    }, f.context, {})).state
    recordEnvironmentObservation({
      ...resetObs,
      timestamp: t2Iso,
      state: {
        ...resetObs.state,
        locomotionMeasurement: {
          position: {
            ...freshMeasurement.position,
            frameCounter: 805,
            frameId: 'ainekio-camera-gw-p4-1-805',
            observedAt: t2Iso,
            xMetres: 0.4,
          },
        },
      },
    })
    state = await f.advance(state)
    assert.equal(state.locomotion?.reached, true)
    assert.equal(JSON.parse(state.pendingControls!.controls).speed, 0)
    state = await f.receive(state, state.pendingControls!.commandId, 'completed')
    state = await f.receive(state, moveId, 'completed')
    state = await f.advance(state)
    assert.equal(state.done, true)
    assert.equal(state.objectiveComplete, true)
  } finally {
    store.close()
    disconnect()
    setEnvironmentBridgeEnabled(false)
    recordEnvironmentObservation(observation)
  }
})

test('C14-W2: thin 2-cell chair legs, row-7 near-floor obstacles, instant depth-grid wake, and short-TTL distance depthDemand refresh', async () => {
  const {
    effectiveForwardClearanceMetres,
    evaluateLocomotionGoal,
    summarizeDepthSpatialClearance,
  } = await import('./active-task.js')
  const {
    dispatchEnvironmentVisualReads,
    getActiveEnvironmentDepthConsumer,
    recordEnvironmentLocomotionMeasurement,
    recordEnvironmentVisualReadResult,
  } = await import('./store.js')
  const { getQueueManager } = await import('../queue/unified-queue-manager.js')
  const { openExecutionStore } = await import('../durable-execution/storage.js')

  const baseMs = Date.now()
  const observedAt = new Date(baseMs).toISOString()
  const expiresIso = new Date(baseMs + 10_000).toISOString()
  const makeGridPos = (fillMetres: number, overrides: Array<[number, number, number]>, extra: Record<string, unknown> = {}) => {
    const values = new Array<number>(64).fill(fillMetres)
    const valid = new Array<boolean>(64).fill(true)
    for (const [r, c, v] of overrides) values[r * 8 + c] = v
    return {
      available: true as const,
      source: 'moge2-imu-landmark-odometry',
      robotId: 'p4',
      referenceId: 'c14-ref',
      observedAt,
      expiresAt: expiresIso,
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
      ...extra,
    } as any
  }

  // 1. Narrow 2-cell vertical chair leg in center (<0.30m) is caught while single-cell speckle is ignored
  const twoCellChairLeg = makeGridPos(1.8, [[2, 3, 0.22], [3, 3, 0.22]])
  const twoCellClearance = summarizeDepthSpatialClearance(twoCellChairLeg)!
  assert.equal(twoCellClearance.centerMetres, 0.22)
  assert.equal(effectiveForwardClearanceMetres(twoCellClearance), 0.22)
  const walkGoal = { kind: 'distance' as const, direction: 'forward' as const, metres: 0.6, tolerance: 0.05 }
  const blockedTwoCell = evaluateLocomotionGoal(walkGoal, { position: twoCellChairLeg }, { position: twoCellChairLeg }, baseMs + 50)
  assert.equal(blockedTwoCell.forward, 0)
  assert.match(blockedTwoCell.reason ?? '', /Forward path blocked at 0\.22m/)

  const singleSpeckle = makeGridPos(1.8, [[3, 3, 0.15]])
  const speckleClearance = summarizeDepthSpatialClearance(singleSpeckle)!
  assert.equal(speckleClearance.centerMetres, 1.8)
  const clearSpeckle = evaluateLocomotionGoal(walkGoal, { position: singleSpeckle }, { position: singleSpeckle }, baseMs + 50)
  assert.equal(clearSpeckle.forward, 100)
  assert.equal(clearSpeckle.reason, undefined)

  // 2. Bottom near-floor row 7 obstacle (<0.30m) with completely clear center (1.8m) blocks walk, steers/blocks approach, and halts visual/target-coast forward motion
  const row7ChairBase = makeGridPos(1.8, [[7, 3, 0.19], [7, 4, 0.19]])
  const row7Clearance = summarizeDepthSpatialClearance(row7ChairBase)!
  assert.equal(row7Clearance.centerMetres, 1.8)
  assert.equal(row7Clearance.nearFloorMetres, 0.19)
  assert.equal(effectiveForwardClearanceMetres(row7Clearance), 0.19)

  // 2a. In-flight forward distance walk halts on near-floor row 7
  const blockedRow7Walk = evaluateLocomotionGoal(walkGoal, { position: row7ChairBase }, { position: row7ChairBase }, baseMs + 50)
  assert.equal(blockedRow7Walk.forward, 0)
  assert.match(blockedRow7Walk.reason ?? '', /Forward path blocked at 0\.19m/)

  // 2b. Early clearance during odometry dropout halts on near-floor row 7
  const row7LostOdom = { ...row7ChairBase, available: false, reason: 'Camera tracking lost' }
  const blockedRow7Early = evaluateLocomotionGoal(walkGoal, { position: row7LostOdom }, { position: row7ChairBase }, baseMs + 50)
  assert.equal(blockedRow7Early.forward, 0)
  assert.match(blockedRow7Early.reason ?? '', /Forward path blocked at 0\.19m/)

  // 2c. Approach halts cleanly and reports suggestedTurn on near-floor obstacle (zero hardcoded detour)
  const approachGoal = {
    kind: 'approach' as const,
    target: { frameId: 'f-c14', frameTimestamp: observedAt, box: { x: 0.4, y: 0.3, width: 0.2, height: 0.2 }, trackId: 'trk-c14' },
    proximity: { kind: 'imageRelative' as const, boxHeight: 0.55, tolerance: 0.04 },
  }
  const targetMeas = {
    available: true as const, source: 'visual-tracking', robotId: 'p4', referenceId: 'c14-ref',
    frameId: 'f-c14', trackId: 'trk-c14', observedAt, expiresAt: expiresIso,
    boxHeight: 0.25, horizontalOffset: 0, uncertaintyMetres: null,
  }
  const steeredApproach = evaluateLocomotionGoal(approachGoal, { position: row7ChairBase, target: targetMeas }, { position: row7ChairBase, target: targetMeas }, baseMs + 50)
  assert.equal(steeredApproach.forward, 0)
  assert.equal(steeredApproach.turn, 0)
  assert.match(steeredApproach.reason ?? '', /Forward path blocked.*suggestedTurn=left/)
  assert.equal(steeredApproach.progress.obstacleAvoidanceTurn, undefined)

  const boxedRow7 = makeGridPos(0.22, [
    [2, 2, 1.8], [2, 3, 1.8], [2, 4, 1.8], [2, 5, 1.8],
    [3, 2, 1.8], [3, 3, 1.8], [3, 4, 1.8], [3, 5, 1.8],
    [4, 2, 1.8], [4, 3, 1.8], [4, 4, 1.8], [4, 5, 1.8],
    [5, 2, 1.8], [5, 3, 1.8], [5, 4, 1.8], [5, 5, 1.8],
    [6, 2, 1.8], [6, 3, 1.8], [6, 4, 1.8], [6, 5, 1.8],
    [7, 3, 0.19], [7, 4, 0.19],
  ])
  const haltedApproach = evaluateLocomotionGoal(approachGoal, { position: boxedRow7, target: targetMeas }, { position: boxedRow7, target: targetMeas }, baseMs + 50)
  assert.equal(haltedApproach.forward, 0)
  assert.match(haltedApproach.reason ?? '', /Forward path blocked at 0\.19m/)

  // 2d. Active-task visual walk & image-relative coast respect nearFloorMetres
  const visualAction = { ...motion, locomotionGoal: { kind: 'visual' as const, target: 'cup', completionCriteria: 'Cup visible' } }
  const fVisual = fixture({
    steps: [{
      kind: 'behavior', target: 'cup', completionCriteria: 'Cup visible',
      motion: visualAction, candidateLabels: ['cup'], identifyEveryFrames: 5, steering: null,
    }],
  })
  recordEnvironmentObservation({
    ...observation,
    state: {
      ...observation.state,
      body: { authenticated: true, cameraReady: true, robotId: 'p4' },
      locomotionMeasurement: {
        camera: { available: true, source: 'camera', robotId: 'p4', referenceId: 'cam', observedAt, expiresAt: expiresIso },
        position: boxedRow7,
      },
    },
  })
  const blockedVisual = await fVisual.advance({ ...fVisual.state, action: visualAction })
  assert.match(blockedVisual.locomotion?.incomplete ?? '', /Forward path blocked at 0\.19m/)
  assert.equal(JSON.parse(blockedVisual.pendingControls!.controls).speed, 0)

  const coastAction = { ...motion, locomotionGoal: approachGoal }
  const fCoast = fixture({ steps: [{ kind: 'action', action: coastAction }] })
  recordEnvironmentObservation({
    ...observation,
    state: {
      ...observation.state,
      body: { authenticated: true, cameraReady: true, robotId: 'p4' },
      gateway: { robots: { p4: { epoch: 1, connection_state: 'online' } } },
      perception: {
        version: 1, robotId: 'p4', epoch: 1, gatewayInstance: 'gateway', frameCounter: 50,
        timeBasis: 'gateway_receipt', observedAt, expiresAt: expiresIso,
        backend: 'fixture', model: 'fixture', summary: 'none', objects: [], uncertainties: [],
      },
      locomotionMeasurement: { position: row7ChairBase },
    },
  })
  const coastState = await fCoast.advance({
    ...fCoast.state,
    action: coastAction,
    locomotion: {
      initial: { target: targetMeas },
      latest: { target: targetMeas },
      reached: false,
      lastSeenTarget: { observedAtMs: Date.now() - 200, horizontalOffset: 0.1, boxHeight: 0.25 },
    },
  })
  assert.equal(coastState.locomotion?.progress?.targetCoasting, true)
  assert.equal(JSON.parse(coastState.pendingControls!.controls).forward, 0, 'Target coast must halt forward motion when nearFloorMetres < 0.30m')

  // 3. store.ts recordEnvironmentLocomotionMeasurement wakes active locomotion waiter immediately on ainekio-depth-grid-v1 < 0.30m obstacle
  const store = openExecutionStore('fixture')
  const wakeExec = store.create('fixture', {
    graphId: 'c14-depth-wake-fixture',
    graphHash: 'c14-v1',
    runtimeVersion: 'fixture',
    checkpointSchemaVersion: 1,
    nodeVersions: {},
  })
  const lease = store.claim(wakeExec.executionId, {
    graphId: 'c14-depth-wake-fixture',
    graphHash: 'c14-v1',
    runtimeVersion: 'fixture',
    checkpointSchemaVersion: 1,
    nodeVersions: {},
  })
  store.settle(lease, 'waiting', `active_task:${observation.sessionId}:perception:locomotion`)
  store.release(lease)

  const openPos = makeGridPos(1.8, [])
  recordEnvironmentObservation({
    ...observation,
    timestamp: observedAt,
    state: {
      ...observation.state,
      body: { authenticated: true, cameraReady: true, robotId: 'p4' },
      locomotionMeasurement: { position: openPos },
    },
  })
  const wokeCalls: any[] = []
  const fakeEnqueue = async (input: any) => { wokeCalls.push(input); return { id: `wake-${wokeCalls.length}` } as any }
  try {
    // First call establishes baseline wake snapshot with open clearance (1.8m)
    await recordEnvironmentLocomotionMeasurement(observation.sessionId, { position: openPos }, fakeEnqueue, 'fixture')
    assert.equal(wokeCalls.length, 1)

    // Consume the initial wake event and return execution to waiting (mirroring live graph.resume)
    const wakeEvents1 = store.events(wakeExec.executionId, 0)
    assert.equal(wakeEvents1.length, 1)
    const lease2 = store.claim(wakeExec.executionId, {
      graphId: 'c14-depth-wake-fixture',
      graphHash: 'c14-v1',
      runtimeVersion: 'fixture',
      checkpointSchemaVersion: 1,
      nodeVersions: {},
    })
    store.db.transaction(() => store.commitTransition(wakeExec.executionId, 'c14-wake-cp', {
      transitionId: 'c14-consume-wake-1',
      processedEventIds: wakeEvents1.map(e => e.eventId),
    }))()
    store.settle(lease2, 'waiting', `active_task:${observation.sessionId}:perception:locomotion`)
    store.release(lease2)

    // Second call <400ms later with unchanged posX/posY/yaw and open clearance does NOT wake
    await recordEnvironmentLocomotionMeasurement(observation.sessionId, { position: { ...openPos, frameCounter: 2 } }, fakeEnqueue, 'fixture')
    assert.equal(wokeCalls.length, 1, 'Unchanged open depth grid within 400ms stays coalesced')

    // Third call <400ms later with unchanged posX/posY/yaw and 2-cell near-floor chair leg (<0.30m) wakes IMMEDIATELY
    await recordEnvironmentLocomotionMeasurement(observation.sessionId, { position: { ...row7ChairBase, frameCounter: 3 } }, fakeEnqueue, 'fixture')
    assert.equal(wokeCalls.length, 2, 'Depth-grid <0.30m obstacle must wake locomotion waiters immediately without waiting 400ms')

    // 4. Distance walk refreshes depthDemand when warmPosition.expiresAt has < 1200ms TTL remaining, and reuses warm consumer when >= 1200ms
    const warmExec = store.create('fixture', {
      graphId: 'c14-ttl-fixture',
      graphHash: 'c14-v1',
      runtimeVersion: 'fixture',
      checkpointSchemaVersion: 1,
      nodeVersions: {},
    })
    setEnvironmentBridgeEnabled(true)
    const disconnect = subscribeEnvironmentActions(observation.sessionId, () => {})
    try {
      const manager = getQueueManager()
      const warmConsumerId = `${warmExec.executionId}:sense-depth`
      manager.enqueue({
        type: 'generic',
        handler: 'environment.visual-read',
        resource: `environment-depth-acquire:${warmConsumerId}`,
        source: 'environment',
        username: 'fixture',
        maxAttempts: 1,
        input: {
          sessionId: observation.sessionId,
          depthExecutionId: warmExec.executionId,
          vision: { operation: 'depthDemand', consumerId: warmConsumerId, enabled: true },
        },
      })
      const [acquired] = dispatchEnvironmentVisualReads(observation.sessionId, 'conn-c14-ttl')
      assert.ok(acquired)
      recordEnvironmentVisualReadResult({ ...acquired, vision: { enabled: true } })
      assert.equal(getActiveEnvironmentDepthConsumer(observation.sessionId, warmExec.executionId), warmConsumerId)

      const walkAction = { ...motion, direction: 'forward' as const, locomotionGoal: walkGoal }

      // 4a. Short TTL (500ms < 1200ms) -> must dispatch depthDemand refresh instead of launching immediately
      const shortTtlNow = Date.now()
      recordEnvironmentObservation({
        ...observation,
        timestamp: new Date(shortTtlNow).toISOString(),
        state: {
          ...observation.state,
          body: { authenticated: true, cameraReady: true, robotId: 'p4' },
          locomotionMeasurement: {
            position: {
              ...openPos,
              observedAt: new Date(shortTtlNow - 2_000).toISOString(),
              expiresAt: new Date(shortTtlNow + 500).toISOString(),
            },
          },
        },
      })
      const fShort = fixture({ steps: [{ kind: 'action', action: walkAction }] })
      ;(fShort.context as any).graphExecution.executionId = warmExec.executionId
      const shortState = await fShort.advance({ stepIndex: 0, updateRevision: 0, evidence: [] })
      assert.equal(shortState.depthDemand?.ready, false, 'Short <1200ms TTL warmPosition must trigger depthDemand refresh')
      assert.equal(shortState.motionId, undefined)
      assert.equal(fShort.dispatches.length, 1)
      assert.equal(fShort.dispatches[0].payload.input.vision.operation, 'depthDemand')

      // 4b. Sufficient TTL (2500ms >= 1200ms) -> reuses warm consumer directly without extra depthDemand refresh
      const freshTtlNow = Date.now()
      recordEnvironmentObservation({
        ...observation,
        timestamp: new Date(freshTtlNow).toISOString(),
        state: {
          ...observation.state,
          body: { authenticated: true, cameraReady: true, robotId: 'p4' },
          locomotionMeasurement: {
            position: {
              ...openPos,
              observedAt: new Date(freshTtlNow).toISOString(),
              expiresAt: new Date(freshTtlNow + 2_500).toISOString(),
            },
          },
        },
      })
      const fFresh = fixture({ steps: [{ kind: 'action', action: walkAction }] })
      ;(fFresh.context as any).graphExecution.executionId = warmExec.executionId
      const freshState = await fFresh.advance({ stepIndex: 0, updateRevision: 0, evidence: [] })
      assert.equal(freshState.depthDemand?.ready, true, 'Fresh >=1200ms TTL warmPosition reuses warm depthDemand')
      assert.ok(freshState.motionId, 'Distance walk launches immediately when warmPosition has sufficient TTL')
      assert.equal(fFresh.dispatches.some(d => d.payload.input?.vision?.operation === 'depthDemand'), false)
    } finally {
      disconnect()
      setEnvironmentBridgeEnabled(false)
    }
  } finally {
    store.close()
    recordEnvironmentObservation(observation)
  }
})

test('missing steering ACK never blocks stopping: requests standing-hold cancel immediately, fences late steering replies, and preserves arrived vs interrupted semantics', async t => {
  const baseMs = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: baseMs })
  const initialFence = [observation.sessionId, 'gateway', 'p4', 1, 20]
  const cancelledFence = [observation.sessionId, 'gateway', 'p4', 1, 25]
  const mkYawObs = (dtMs: number, degrees: number) => ({
    ...observation,
    timestamp: new Date(baseMs + dtMs).toISOString(),
    state: {
      ...observation.state,
      locomotionMeasurement: {
        yaw: {
          available: true,
          source: 'imu',
          robotId: 'p4',
          referenceId: 'boot',
          observedAt: new Date(baseMs + dtMs).toISOString(),
          expiresAt: new Date(baseMs + dtMs + 4_000).toISOString(),
          degrees,
          uncertaintyDegrees: null,
        },
      },
    },
  })

  try {
    // 1. ARRIVED locomotionGoal (73 deg turn) with missing steering ACK (both in-flight and outcome_unknown)
    for (const timedOutAck of [false, true]) {
      const turnAction = {
        ...motion,
        direction: 'left' as const,
        locomotionGoal: { kind: 'relativeTurn' as const, degrees: 73, tolerance: 5 },
      }
      const f = fixture({ steps: [{ kind: 'action', action: turnAction }] })
      ;(f.context as any).activeTaskDecision = { ...decision, objectiveComplete: true }

      recordEnvironmentObservation(mkYawObs(0, 0))
      let state = await f.advance({
        ...f.state,
        action: turnAction,
        interpretationFence: JSON.stringify(initialFence),
      })
      const unackedSteering = state.pendingControls!
      assert.ok(unackedSteering, 'Initial non-zero steering update is in flight')
      assert.notEqual(JSON.parse(unackedSteering.controls).speed, 0)
      if (timedOutAck) {
        state = await f.receive(state, unackedSteering.commandId, 'outcome_unknown')
        assert.equal(state.pendingControls?.commandId, unackedSteering.commandId)
      }

      // Endpoint reached at +600ms while steering ACK is still missing
      t.mock.timers.setTime(baseMs + 600)
      recordEnvironmentObservation(mkYawObs(600, 73))
      const dispatchesBeforeStop = f.dispatches.length
      state = await f.advance(state)

      const newDispatches = f.dispatches.slice(dispatchesBeforeStop)
      const cancelDispatch = newDispatches.find(d => d.payload.handler === 'environment.cancel-owned-work' && d.payload.input?.actionId === 'motion')
      assert.ok(cancelDispatch, 'Must dispatch standing-hold cancel-owned-work immediately without waiting 5s behind pendingControls')
      assert.equal(newDispatches.some(d => d.payload.input?.movementUpdate), false, 'Must not queue another movementUpdate behind unacknowledged steering')
      assert.equal(newDispatches.some(d => d.payload.input?.type === 'stop' && d.payload.input?.detach === true), false, 'Must never release/detach servos')
      assert.equal(state.stopReason, 'arrived')
      assert.equal(state.cancellationRequestedAt, baseMs + 600)
      assert.equal(state.deadlineAt, baseMs + 600 + 2_000)

      // Late steering ACK arriving after stop was requested cannot dispatch new steering or duplicate cancel
      state = await f.receive(state, unackedSteering.commandId, 'completed')
      assert.equal(state.pendingControls, undefined)
      const dispatchesAfterLateAck = f.dispatches.length
      t.mock.timers.setTime(baseMs + 750)
      recordEnvironmentObservation(mkYawObs(750, 74))
      state = await f.advance(state)
      assert.equal(
        f.dispatches.slice(dispatchesAfterLateAck).some(d => d.payload.handler === 'environment.command' || (d.payload.handler === 'environment.cancel-owned-work' && d.payload.input?.actionId === 'motion')),
        false,
        'Late steering ACK during active stop must not emit new steering or duplicate cancel',
      )

      // Correlated parent cancelled receipt advances fence, preserves raw receipt, and completes arrived objective
      state = await f.receive(state, 'motion', 'cancelled', { code: 'stop', interpretationBody: cancelledFence })
      assert.equal(state.stepIndex, 1)
      assert.equal(state.interpretationFence, JSON.stringify(cancelledFence))
      assert.equal(state.completedActionId, 'motion')
      assert.equal(state.feedback?.type, 'cancelled')
      state = await f.advance(state)
      assert.equal(state.done, true)
      assert.equal(state.objectiveComplete, true)
      assert.equal(state.identificationError, undefined)
      assert.equal(state.failure, undefined)
    }

    // 2. INTERRUPTED locomotionGoal (<0.30m obstacle block) with missing steering ACK preserves incomplete semantics and clears deadline
    const blockedGrid = (() => {
      const values = new Array<number>(64).fill(1.5)
      for (const r of [2, 3, 4]) for (const c of [2, 3, 4, 5]) values[r * 8 + c] = 0.21
      return { available: true, schema: 'ainekio-depth-grid-v1', rows: 8, columns: 8, values, valid: new Array<boolean>(64).fill(true) }
    })()
    const walkAction = {
      ...motion,
      direction: 'forward' as const,
      locomotionGoal: { kind: 'distance' as const, direction: 'forward' as const, metres: 0.5, tolerance: 0.05 },
    }
    const fBlocked = fixture({ steps: [{ kind: 'action', action: walkAction }] })
    ;(fBlocked.context as any).activeTaskDecision = { ...decision, objectiveComplete: true }
    const startPos = {
      available: true,
      source: 'calibrated-ground-plane',
      robotId: 'p4',
      referenceId: 'plane-1',
      observedAt: new Date(baseMs).toISOString(),
      expiresAt: new Date(baseMs + 4_000).toISOString(),
      xMetres: 0,
      yMetres: 0,
      headingDegrees: 0,
      uncertaintyMetres: 0.02,
    }
    recordEnvironmentObservation({
      ...observation,
      timestamp: new Date(baseMs).toISOString(),
      state: { ...observation.state, locomotionMeasurement: { position: startPos } },
    })
    let blockedState = await fBlocked.advance({
      ...fBlocked.state,
      action: walkAction,
      locomotion: { initial: { position: startPos }, latest: { position: startPos }, reached: false },
    })
    assert.ok(blockedState.pendingControls, 'Forward steering update in flight without ACK')

    t.mock.timers.setTime(baseMs + 300)
    recordEnvironmentObservation({
      ...observation,
      timestamp: new Date(baseMs + 300).toISOString(),
      state: {
        ...observation.state,
        locomotionMeasurement: {
          position: {
            ...startPos,
            observedAt: new Date(baseMs + 300).toISOString(),
            xMetres: 0.08,
            depthSpatial: blockedGrid,
          } as any,
        },
      },
    })
    const beforeObstacleDispatches = fBlocked.dispatches.length
    blockedState = await fBlocked.advance(blockedState)
    assert.equal(blockedState.stopReason, 'interrupted')
    assert.ok(
      fBlocked.dispatches.slice(beforeObstacleDispatches).some(d => d.payload.handler === 'environment.cancel-owned-work' && d.payload.input?.actionId === 'motion'),
      'Obstacle block with unacknowledged pendingControls must immediately request standing-hold cancel',
    )
    const activeDeadlineId = blockedState.deadlineEffectId
    assert.ok(activeDeadlineId)

    blockedState = await fBlocked.receive(blockedState, 'motion', 'cancelled', { code: 'stop' })
    assert.equal(blockedState.done, true)
    assert.equal(blockedState.objectiveComplete, false, 'Interrupted move must never report arrived/completed')
    assert.equal(blockedState.stepIndex, 0)
    assert.equal(blockedState.completedActionId, 'motion')
    assert.equal(blockedState.deadlineEffectId, undefined, 'Settling interrupted move must clear its confirmation deadline')
    assert.ok(
      fBlocked.dispatches.some(d => d.payload.handler === 'environment.cancel-owned-work' && d.payload.input?.deadlineEffectId === activeDeadlineId),
      'Confirmation deadline work item must be explicitly cancelled on parent termination',
    )
    assert.match(String(blockedState.identificationError), /Forward path blocked at 0\.21m/)

    // 3. Behavior visual completion with missing steering ACK completes on standing-hold stop, but rejects servo_stall release
    for (const hardwareStall of [false, true]) {
      const fBehavior = fixture(search)
      let bState = await fBehavior.advance({ ...fBehavior.state, snapshotId: 'pending-capture' })
      assert.ok(bState.pendingControls, 'Behavior steering update is unacknowledged')
      bState = await fBehavior.advance({ ...bState, planningRequired: undefined, identification: identified })
      assert.equal(bState.stopReason, 'arrived')
      assert.ok(fBehavior.dispatches.some(d => d.payload.handler === 'environment.cancel-owned-work' && d.payload.input?.actionId === 'motion'))
      bState = await fBehavior.receive(
        bState,
        'motion',
        'cancelled',
        hardwareStall ? { code: 'servo_stall', outputs_released: true } : { code: 'stop' },
      )
      if (hardwareStall) {
        assert.equal(bState.stepIndex, 0)
        assert.equal(bState.failure?.type, 'cancelled')
        bState = await fBehavior.advance(bState)
        assert.equal(bState.done, true)
        assert.equal(bState.objectiveComplete, false, 'Hardware servo_stall PWM release must never count as clean arrival')
      } else {
        assert.equal(bState.stepIndex, 1)
        assert.equal(bState.visualCompletionSatisfied, true)
      }
    }

    // 4. If Finish (speed: 0) was sent on a clear channel and its own ACK times out (outcome_unknown), escalate immediately to cancelOwnedWork
    const fFinishTimeout = fixture(search)
    let ftState = await fFinishTimeout.advance({ ...fFinishTimeout.state, identification: identified })
    const finishCmdId = ftState.pendingControls!.commandId
    assert.equal(JSON.parse(ftState.pendingControls!.controls).speed, 0)
    assert.equal(ftState.cancellationRequestedAt, undefined)
    ftState = await fFinishTimeout.receive(ftState, finishCmdId, 'outcome_unknown')
    ftState = await fFinishTimeout.advance(ftState)
    assert.ok(ftState.cancellationRequestedAt, 'Timed-out Finish ACK escalates immediately to standing-hold cancel')
    assert.ok(fFinishTimeout.dispatches.some(d => d.payload.handler === 'environment.cancel-owned-work' && d.payload.input?.actionId === 'motion'))
  } finally {
    t.mock.timers.reset()
    recordEnvironmentObservation(observation)
  }
})

test('C22: distance walk latches first valid post-start MoGe reference across cold/pre-stride local-reference establishment while preserving honest mid-walk tracking loss', async t => {
  const baseMs = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: baseMs })
  const openDepthGrid = {
    available: true,
    schema: 'ainekio-depth-grid-v1',
    rows: 8,
    columns: 8,
    centerMetres: 1.9,
    values: Array.from({ length: 64 }, () => 1.9),
    valid: Array.from({ length: 64 }, () => true),
  }
  const walkGoal = { kind: 'distance' as const, direction: 'forward' as const, metres: 0.4, tolerance: 0.05 }
  const walkAction = { ...motion, direction: 'forward' as const, locomotionGoal: walkGoal }

  setEnvironmentBridgeEnabled(true)
  const disconnect = subscribeEnvironmentActions(observation.sessionId, () => {})
  try {
    // 1. Pre-stride 1-frame "Camera tracking lost; new local reference established" (< 0.03m alongTrack) pauses forward=0,
    //    then latches the newly established referenceId on the next valid keyframe and walks the full 0.40m cleanly.
    const preStridePos = {
      available: true,
      source: 'moge2-imu-landmark-odometry',
      robotId: 'p4',
      referenceId: 'pre-stride-ref',
      frameCounter: 705,
      observedAt: new Date(baseMs).toISOString(),
      expiresAt: new Date(baseMs + 2_500).toISOString(),
      xMetres: -0.01,
      yMetres: 0.01,
      headingDegrees: 0,
      uncertaintyMetres: null,
      depthSpatial: openDepthGrid,
    }
    recordEnvironmentObservation({
      ...observation,
      timestamp: new Date(baseMs).toISOString(),
      state: {
        ...observation.state,
        body: { authenticated: true, cameraReady: true, robotId: 'p4' },
        locomotionMeasurement: { position: preStridePos as any },
      },
    })
    const fStartup = fixture({ steps: [{ kind: 'action', action: walkAction }] })
    ;(fStartup.context as any).activeTaskDecision = { ...decision, objectiveComplete: true }
    let s = await fStartup.advance({
      ...fStartup.state,
      action: walkAction,
      depthDemand: { consumerId: 'c22-warm', ready: true },
      locomotion: { initial: { position: preStridePos as any }, latest: { position: preStridePos as any }, reached: false },
    })
    if (s.pendingControls) s = await fStartup.receive(s, s.pendingControls.commandId, 'completed')

    // First post-acceptance frame establishes a new local reference (priorAlongTrackMetres = 0 <= 0.03m)
    t.mock.timers.setTime(baseMs + 900)
    const startupResetPos = {
      available: false,
      reason: 'Camera tracking lost; new local reference established',
      source: 'moge2-imu-landmark-odometry',
      robotId: 'p4',
      referenceId: 'post-turn-ref',
      frameCounter: 708,
      observedAt: new Date(baseMs + 900).toISOString(),
      expiresAt: new Date(baseMs + 3_400).toISOString(),
      depthSpatial: openDepthGrid,
    }
    recordEnvironmentObservation({
      ...observation,
      timestamp: new Date(baseMs + 900).toISOString(),
      state: {
        ...observation.state,
        body: { authenticated: true, cameraReady: true, robotId: 'p4' },
        locomotionMeasurement: { position: startupResetPos as any },
      },
    })
    s = await fStartup.advance(s)
    assert.equal(s.locomotion?.incomplete, undefined, 'Startup 1-frame local reference establishment must not abort walk')
    assert.equal(s.finishRequestedAt, undefined)
    assert.equal(s.cancellationRequestedAt, undefined)
    assert.equal(s.locomotion?.awaitingStartupReferenceId, 'post-turn-ref')
    assert.equal(JSON.parse(s.pendingControls!.controls).forward, 0, 'Must hold forward=0 while awaiting post-reset keyframe')
    s = await fStartup.receive(s, s.pendingControls!.commandId, 'completed')

    // Next frame arrives on 'post-turn-ref' with available: true -> latches initial.position and resumes walking
    t.mock.timers.setTime(baseMs + 1_800)
    const postTurnOrigin = {
      available: true,
      source: 'moge2-imu-landmark-odometry',
      robotId: 'p4',
      referenceId: 'post-turn-ref',
      frameCounter: 709,
      observedAt: new Date(baseMs + 1_800).toISOString(),
      expiresAt: new Date(baseMs + 4_300).toISOString(),
      xMetres: 0.02,
      yMetres: -0.01,
      headingDegrees: 0,
      uncertaintyMetres: null,
      depthSpatial: openDepthGrid,
    }
    recordEnvironmentObservation({
      ...observation,
      timestamp: new Date(baseMs + 1_800).toISOString(),
      state: {
        ...observation.state,
        body: { authenticated: true, cameraReady: true, robotId: 'p4' },
        locomotionMeasurement: { position: postTurnOrigin as any },
      },
    })
    s = await fStartup.advance(s)
    assert.equal(s.locomotion?.initial.position?.referenceId, 'post-turn-ref')
    assert.equal(s.locomotion?.initial.position?.xMetres, 0.02)
    assert.equal(s.locomotion?.awaitingStartupReferenceId, undefined)
    assert.equal(s.locomotion?.startupReanchorCount, 1)
    assert.ok(JSON.parse(s.pendingControls!.controls).forward > 0, 'Walk resumes forward command from latched reference')
    s = await fStartup.receive(s, s.pendingControls!.commandId, 'completed')

    // Robot reaches 0.40m relative to latched postTurnOrigin (x = 0.02 + 0.40 = 0.42)
    t.mock.timers.setTime(baseMs + 3_000)
    recordEnvironmentObservation({
      ...observation,
      timestamp: new Date(baseMs + 3_000).toISOString(),
      state: {
        ...observation.state,
        body: { authenticated: true, cameraReady: true, robotId: 'p4' },
        locomotionMeasurement: {
          position: {
            ...postTurnOrigin,
            frameCounter: 711,
            observedAt: new Date(baseMs + 3_000).toISOString(),
            expiresAt: new Date(baseMs + 5_500).toISOString(),
            xMetres: 0.42,
          } as any,
        },
      },
    })
    s = await fStartup.advance(s)
    assert.equal(s.locomotion?.reached, true)
    assert.equal(s.stopReason, 'arrived')
    assert.equal(JSON.parse(s.pendingControls!.controls).speed, 0)

    // 2. Genuine mid-walk tracking loss AFTER measurable displacement (0.18m > 0.03m) MUST still stop honestly
    const fMidWalk = fixture({ steps: [{ kind: 'action', action: walkAction }] })
    t.mock.timers.setTime(baseMs + 5_500)
    const midStart = {
      ...postTurnOrigin,
      referenceId: 'mid-walk-ref',
      xMetres: 0,
      observedAt: new Date(baseMs + 5_000).toISOString(),
      expiresAt: new Date(baseMs + 7_500).toISOString(),
    }
    recordEnvironmentObservation({
      ...observation,
      timestamp: new Date(baseMs + 5_500).toISOString(),
      state: {
        ...observation.state,
        body: { authenticated: true, cameraReady: true, robotId: 'p4' },
        locomotionMeasurement: {
          position: {
            ...midStart,
            xMetres: 0.18,
            observedAt: new Date(baseMs + 5_500).toISOString(),
            expiresAt: new Date(baseMs + 8_000).toISOString(),
          } as any,
        },
      },
    })
    let mw = await fMidWalk.advance({
      ...fMidWalk.state,
      action: walkAction,
      depthDemand: { consumerId: 'c22-mid', ready: true },
      locomotion: { initial: { position: midStart as any }, latest: { position: midStart as any }, reached: false },
    })
    if (mw.pendingControls) mw = await fMidWalk.receive(mw, mw.pendingControls.commandId, 'completed')
    assert.ok((mw.locomotion?.progress?.alongTrackMetres as number) > 0.15)

    t.mock.timers.setTime(baseMs + 6_200)
    recordEnvironmentObservation({
      ...observation,
      timestamp: new Date(baseMs + 6_200).toISOString(),
      state: {
        ...observation.state,
        body: { authenticated: true, cameraReady: true, robotId: 'p4' },
        locomotionMeasurement: {
          position: {
            available: false,
            reason: 'Camera tracking lost; new local reference established',
            source: 'moge2-imu-landmark-odometry',
            robotId: 'p4',
            referenceId: 'mid-walk-reset-ref',
            observedAt: new Date(baseMs + 6_200).toISOString(),
            expiresAt: new Date(baseMs + 8_700).toISOString(),
            depthSpatial: openDepthGrid,
          } as any,
        },
      },
    })
    mw = await fMidWalk.advance(mw)
    assert.equal(mw.locomotion?.incomplete, 'Camera tracking lost; new local reference established')
    assert.equal(mw.stopReason, 'interrupted', 'Mid-walk tracking loss after >0.03m progress must halt honestly rather than double-walking')
    assert.equal(JSON.parse(mw.pendingControls!.controls).speed, 0)
  } finally {
    disconnect()
    t.mock.timers.reset()
    recordEnvironmentObservation(observation)
  }
})

test('P1B: dense cellMinValues thin chair leg and egocentricObstacleRing blind-spot hazards wake waiters immediately and halt walks/turns in standing hold', async t => {
  const {
    effectiveForwardClearanceMetres,
    summarizeDepthSpatialClearance,
  } = await import('./active-task.js')
  const { recordEnvironmentLocomotionMeasurement } = await import('./store.js')
  const { openExecutionStore } = await import('../durable-execution/storage.js')

  const baseMs = Date.now()
  t.mock.timers.enable({ apis: ['Date'], now: baseMs })
  const observedAt = new Date(baseMs).toISOString()
  const expiresAt = new Date(baseMs + 10_000).toISOString()

  const makeRing = (
    overrides: Array<{ centerBearingDeg: number; distanceMetres: number; ageSeconds: number | null; inCurrentFov: boolean }> = [],
  ) => {
    const bearings = [0, 30, 60, 90, 120, 150, 180, -150, -120, -90, -60, -30]
    return {
      schema: 'ainekio-egocentric-ring-v1',
      available: true,
      sectors: bearings.map((bearing, idx) => {
        const hit = overrides.find(item => item.centerBearingDeg === bearing)
        return {
          sector: idx,
          centerBearingDeg: bearing,
          distanceMetres: hit ? hit.distanceMetres : 2.2,
          ageSeconds: hit ? hit.ageSeconds : 0.4,
          inCurrentFov: hit ? hit.inCurrentFov : Math.abs(bearing) <= 30,
        }
      }),
    }
  }

  const makeDenseGrid = (overrides: Array<[number, number, number]> = []) => {
    const values = new Array<number>(64).fill(2.4)
    const cellMinValues = new Array<number>(64).fill(2.4)
    for (const [r, c, v] of overrides) cellMinValues[r * 8 + c] = v
    return {
      schema: 'ainekio-depth-grid-v1',
      available: true,
      rows: 8,
      columns: 8,
      values,
      valid: new Array<boolean>(64).fill(true),
      cellMinValues,
      cellMinValid: new Array<boolean>(64).fill(true),
    }
  }

  const basePos = {
    available: true as const,
    source: 'moge2-imu-landmark-odometry',
    robotId: 'p4',
    referenceId: 'p1b-ref',
    frameCounter: 1,
    observedAt,
    expiresAt,
    xMetres: 0,
    yMetres: 0,
    headingDegrees: 0,
    uncertaintyMetres: null,
    depthSpatial: makeDenseGrid(),
    egocentricObstacleRing: makeRing(),
  }

  const baseYaw = {
    available: true as const,
    source: 'imu',
    robotId: 'p4',
    referenceId: 'p1b-yaw-ref',
    observedAt,
    expiresAt,
    degrees: 0,
    uncertaintyDegrees: null,
  }

  const store = openExecutionStore('fixture')
  const wakeExec = store.create('fixture', {
    graphId: 'p1b-wake-fixture',
    graphHash: 'p1b-v1',
    runtimeVersion: 'fixture',
    checkpointSchemaVersion: 1,
    nodeVersions: {},
  })
  const parkWaiting = (seq: number) => {
    const pending = store.events(wakeExec.executionId, 0)
    const lease = store.claim(wakeExec.executionId, {
      graphId: 'p1b-wake-fixture',
      graphHash: 'p1b-v1',
      runtimeVersion: 'fixture',
      checkpointSchemaVersion: 1,
      nodeVersions: {},
    })
    if (pending.length) {
      store.db.transaction(() => store.commitTransition(wakeExec.executionId, `p1b-cp-${seq}`, {
        transitionId: `p1b-consume-${seq}`,
        processedEventIds: pending.map(e => e.eventId),
      }))()
    }
    store.settle(lease, 'waiting', `active_task:${observation.sessionId}:perception:locomotion`)
    store.release(lease)
  }

  const assertStandingHoldOnly = (dispatches: any[]) => {
    assert.equal(
      dispatches.some(d => d.payload.input?.type === 'stop' && d.payload.input?.detach === true),
      false,
      'Obstacle halts must never detach/release servos',
    )
  }

  try {
    parkWaiting(0)
    recordEnvironmentObservation({
      ...observation,
      timestamp: observedAt,
      state: {
        ...observation.state,
        body: { authenticated: true, cameraReady: true, robotId: 'p4' },
        locomotionMeasurement: { position: basePos, yaw: baseYaw },
      },
    })
    const wokeCalls: any[] = []
    const fakeEnqueue = async (input: any) => { wokeCalls.push(input); return { id: `p1b-wake-${wokeCalls.length}` } as any }

    // 1. store.ts immediate wake tests (< 400ms, unchanged posX/posY/yaw)
    assert.equal(
      await recordEnvironmentLocomotionMeasurement(observation.sessionId, { position: basePos, yaw: baseYaw }, fakeEnqueue, 'fixture'),
      true,
    )
    assert.equal(wokeCalls.length, 1, 'Initial measurement wakes waiter')
    parkWaiting(1)

    // 1a. Sub-400ms clear dense grid + clear ring stays coalesced
    t.mock.timers.setTime(baseMs + 100)
    assert.equal(
      await recordEnvironmentLocomotionMeasurement(observation.sessionId, {
        position: { ...basePos, frameCounter: 2, observedAt: new Date(baseMs + 100).toISOString() },
        yaw: { ...baseYaw, observedAt: new Date(baseMs + 100).toISOString() },
      }, fakeEnqueue, 'fixture'),
      true,
    )
    assert.equal(wokeCalls.length, 1, 'Clear dense grid + clear ring stays coalesced within 400ms')

    // 1b. Thin single-cell chair leg in cellMinValues[3 * 8 + 3] = 0.22 (while values are all 2.40m) wakes IMMEDIATELY
    t.mock.timers.setTime(baseMs + 150)
    const thinLegPos = {
      ...basePos,
      frameCounter: 3,
      observedAt: new Date(baseMs + 150).toISOString(),
      depthSpatial: makeDenseGrid([[3, 3, 0.22]]),
    }
    assert.ok(effectiveForwardClearanceMetres(summarizeDepthSpatialClearance(thinLegPos)!) <= 0.22)
    assert.equal(
      await recordEnvironmentLocomotionMeasurement(observation.sessionId, { position: thinLegPos, yaw: baseYaw }, fakeEnqueue, 'fixture'),
      true,
    )
    assert.equal(wokeCalls.length, 2, 'Dense cellMinValues thin chair leg < 0.30m must wake locomotion waiter immediately')
    parkWaiting(2)

    // 1c. Off-FOV front obstacle in egocentricObstacleRing (0° @ 0.24m) wakes IMMEDIATELY
    t.mock.timers.setTime(baseMs + 200)
    const frontBlindPos = {
      ...basePos,
      frameCounter: 4,
      observedAt: new Date(baseMs + 200).toISOString(),
      egocentricObstacleRing: makeRing([{ centerBearingDeg: 0, distanceMetres: 0.24, ageSeconds: 1.8, inCurrentFov: false }]),
    }
    assert.equal(
      await recordEnvironmentLocomotionMeasurement(observation.sessionId, { position: frontBlindPos, yaw: baseYaw }, fakeEnqueue, 'fixture'),
      true,
    )
    assert.equal(wokeCalls.length, 3, 'egocentricObstacleRing front blind-spot hazard must wake waiter immediately')
    parkWaiting(3)

    // 1d. Top-level egocentricObstacleRing leg-sweep flank hazard (+60° @ 0.17m) alongside yaw wakes IMMEDIATELY
    t.mock.timers.setTime(baseMs + 250)
    const flankRing = makeRing([{ centerBearingDeg: 60, distanceMetres: 0.17, ageSeconds: 1.2, inCurrentFov: false }])
    assert.equal(
      await recordEnvironmentLocomotionMeasurement(observation.sessionId, {
        yaw: { ...baseYaw, observedAt: new Date(baseMs + 250).toISOString() },
        egocentricObstacleRing: flankRing,
      }, fakeEnqueue, 'fixture'),
      true,
    )
    assert.equal(wokeCalls.length, 4, 'Top-level egocentricObstacleRing flank leg-sweep hazard must wake waiter immediately')

    // 2. Active Task integration: thin single-cell chair leg halts forward walk in standing hold (release_servos: false)
    t.mock.timers.setTime(baseMs + 300)
    const fwdWalkAction = {
      ...motion,
      direction: 'forward' as const,
      locomotionGoal: { kind: 'distance' as const, direction: 'forward' as const, metres: 0.5, tolerance: 0.05 },
    }
    const fThin = fixture({ steps: [{ kind: 'action', action: fwdWalkAction }] })
    recordEnvironmentObservation({
      ...observation,
      timestamp: new Date(baseMs + 300).toISOString(),
      state: {
        ...observation.state,
        body: { authenticated: true, cameraReady: true, robotId: 'p4' },
        locomotionMeasurement: { position: { ...thinLegPos, observedAt: new Date(baseMs + 300).toISOString() } },
      },
    })
    let thinState = await fThin.advance({
      ...fThin.state,
      action: fwdWalkAction,
      locomotion: { initial: { position: basePos }, latest: { position: basePos }, reached: false },
    })
    assert.equal(thinState.stopReason, 'interrupted')
    assert.equal(JSON.parse(thinState.pendingControls!.controls).speed, 0)
    assertStandingHoldOnly(fThin.dispatches)
    thinState = await fThin.receive(thinState, thinState.pendingControls!.commandId, 'completed')
    thinState = await fThin.receive(thinState, 'motion', 'completed')
    assert.equal(thinState.done, true)
    assert.equal(thinState.objectiveComplete, false)
    assert.match(String(thinState.identificationError), /Forward path blocked at 0\.22m/)

    // 3. Active Task integration: egocentricObstacleRing forward blind-spot (0° @ 0.24m, inCurrentFov=false) halts walk in standing hold
    t.mock.timers.setTime(baseMs + 350)
    const fFrontBlind = fixture({ steps: [{ kind: 'action', action: fwdWalkAction }] })
    recordEnvironmentObservation({
      ...observation,
      timestamp: new Date(baseMs + 350).toISOString(),
      state: {
        ...observation.state,
        body: { authenticated: true, cameraReady: true, robotId: 'p4' },
        locomotionMeasurement: { position: { ...frontBlindPos, observedAt: new Date(baseMs + 350).toISOString() } },
      },
    })
    let frontState = await fFrontBlind.advance({
      ...fFrontBlind.state,
      action: fwdWalkAction,
      locomotion: { initial: { position: basePos }, latest: { position: basePos }, reached: false },
    })
    assert.equal(frontState.stopReason, 'interrupted')
    assert.equal(JSON.parse(frontState.pendingControls!.controls).speed, 0)
    assertStandingHoldOnly(fFrontBlind.dispatches)
    frontState = await fFrontBlind.receive(frontState, frontState.pendingControls!.commandId, 'completed')
    frontState = await fFrontBlind.receive(frontState, 'motion', 'completed')
    assert.equal(frontState.done, true)
    assert.equal(frontState.objectiveComplete, false)
    assert.match(String(frontState.identificationError), /Forward path blocked.*0\.24m.*bearing=0°.*inCurrentFov=false/)

    // 4. Active Task integration: egocentricObstacleRing rear blind-spot (180° @ 0.24m, inCurrentFov=false) halts reverse walk in standing hold
    t.mock.timers.setTime(baseMs + 400)
    const backWalkAction = {
      ...motion,
      direction: 'back' as const,
      locomotionGoal: { kind: 'distance' as const, direction: 'back' as const, metres: 0.4, tolerance: 0.05 },
    }
    const rearPos = {
      ...basePos,
      frameCounter: 5,
      observedAt: new Date(baseMs + 400).toISOString(),
      egocentricObstacleRing: makeRing([{ centerBearingDeg: 180, distanceMetres: 0.24, ageSeconds: 2.5, inCurrentFov: false }]),
    }
    const fRear = fixture({ steps: [{ kind: 'action', action: backWalkAction }] })
    recordEnvironmentObservation({
      ...observation,
      timestamp: new Date(baseMs + 400).toISOString(),
      state: {
        ...observation.state,
        body: { authenticated: true, cameraReady: true, robotId: 'p4' },
        locomotionMeasurement: { position: rearPos },
      },
    })
    let rearState = await fRear.advance({
      ...fRear.state,
      action: backWalkAction,
      locomotion: { initial: { position: basePos }, latest: { position: basePos }, reached: false },
    })
    assert.equal(rearState.stopReason, 'interrupted')
    assert.equal(JSON.parse(rearState.pendingControls!.controls).speed, 0)
    assertStandingHoldOnly(fRear.dispatches)
    rearState = await fRear.receive(rearState, rearState.pendingControls!.commandId, 'completed')
    rearState = await fRear.receive(rearState, 'motion', 'completed')
    assert.equal(rearState.done, true)
    assert.equal(rearState.objectiveComplete, false)
    assert.match(String(rearState.identificationError), /Rear path blocked.*0\.24m.*bearing=180°.*inCurrentFov=false/)

    // 5. Active Task integration: egocentricObstacleRing left-flank leg-sweep hazard (+60° @ 0.13m, inCurrentFov=false) halts left relativeTurn in standing hold
    t.mock.timers.setTime(baseMs + 450)
    const leftTurnAction = {
      ...motion,
      direction: 'left' as const,
      locomotionGoal: { kind: 'relativeTurn' as const, degrees: 60, tolerance: 3 },
    }
    const pureTurnFlankRing = makeRing([{ centerBearingDeg: 60, distanceMetres: 0.13, ageSeconds: 1.2, inCurrentFov: false }])
    const flankPos = {
      ...basePos,
      frameCounter: 6,
      observedAt: new Date(baseMs + 450).toISOString(),
      egocentricObstacleRing: pureTurnFlankRing,
    }
    const fTurn = fixture({ steps: [{ kind: 'action', action: leftTurnAction }] })
    recordEnvironmentObservation({
      ...observation,
      timestamp: new Date(baseMs + 450).toISOString(),
      state: {
        ...observation.state,
        body: { authenticated: true, cameraReady: true, robotId: 'p4' },
        locomotionMeasurement: {
          yaw: { ...baseYaw, degrees: 5, observedAt: new Date(baseMs + 450).toISOString() },
          position: flankPos,
        },
      },
    })
    let turnState = await fTurn.advance({
      ...fTurn.state,
      action: leftTurnAction,
      locomotion: { initial: { yaw: baseYaw, position: basePos }, latest: { yaw: baseYaw, position: basePos }, reached: false },
    })
    assert.equal(turnState.stopReason, 'interrupted')
    assert.equal(JSON.parse(turnState.pendingControls!.controls).speed, 0)
    assertStandingHoldOnly(fTurn.dispatches)
    turnState = await fTurn.receive(turnState, turnState.pendingControls!.commandId, 'completed')
    turnState = await fTurn.receive(turnState, 'motion', 'completed')
    assert.equal(turnState.done, true)
    assert.equal(turnState.objectiveComplete, false)
    assert.match(String(turnState.identificationError), /Turn paused: left flank.*0\.13m.*bearing=\+60°.*inCurrentFov=false/)
    assert.ok(turnState.evidence.some(entry => entry.includes('egocentricRingHazard') && entry.includes('0.13')))
  } finally {
    store.close()
    t.mock.timers.reset()
    recordEnvironmentObservation(observation)
  }
})
