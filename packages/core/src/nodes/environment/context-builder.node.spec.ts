import assert from 'node:assert/strict'
import fs, { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'

import type { EnvironmentObservation, EnvironmentVisualFrame } from '../../environment-interface/index.js'

const tmpSpecRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-context-builder-spec-'))
process.env.METAHUMAN_ROOT = tmpSpecRoot
after(() => { fs.rmSync(tmpSpecRoot, { recursive: true, force: true }) })

const { projectRobotStatusContext } = await import('../../robot-status.js')
const { parseContext } = await import('../../context-serialization.js')
const { executionEventContext } = await import('../../durable-execution/execution-context-helpers.js')
const { environmentContextBuilderNode } = await import('./context-builder.node.js')
const { environmentImageInputNode } = await import('./image-input.node.js')
const { buildEnvironmentSelectorEnvelope, buildEnvironmentSelectorJsonSchema } = await import('../../environment-interface/task-selection.js')
const { getNodeSchema } = await import('../index.js')
const { validateSvelteFlowGraph } = await import('../../cognitive-graph-schema.js')

const TEST_JPEG = 'data:image/jpeg;base64,/9j/2gAA/9k='

test('Environment model context carries local clock and timezone alongside the same UTC instant', async () => {
  const previousTimezone = process.env.TZ
  try {
    for (const [timeZone, currentTime, expectedLocal] of [
      ['America/Los_Angeles', '2026-10-27T22:14:25.377Z', /Oct 27 2026 15:14:25 GMT-0700/],
      ['America/Los_Angeles', '2026-12-27T22:14:25.377Z', /Dec 27 2026 14:14:25 GMT-0800/],
      ['America/Los_Angeles', '2026-10-28T01:14:25.377Z', /Oct 27 2026 18:14:25 GMT-0700/],
      ['Asia/Calcutta', '2026-10-27T22:14:25.377Z', /Oct 28 2026 03:44:25 GMT\+0530/],
      ['UTC', '2026-10-27T22:14:25.377Z', /Oct 27 2026 22:14:25 GMT\+0000/],
    ] as const) {
      process.env.TZ = timeZone
      const inputs = { userInstruction: 'What time is it?',
        routingAnalysis: { needsResponse: true, needsAction: false, taskContext: [], conversationContext: [] } }
      for (const purpose of ['task', 'conversation']) {
        const result = await environmentContextBuilderNode.execute(inputs, { currentTime },
          { purpose, systemPrompt: 'Unchanged instructions.' })
        const supplied = JSON.parse(result.messages[1].content)
        assert.equal(supplied.currentTime, currentTime)
        assert.equal(supplied.timeZone, timeZone)
        assert.match(supplied.localTime, expectedLocal)
        assert.equal(Date.parse(supplied.localTime), Date.parse(currentTime) - 377)
        assert.equal(result.messages[0].content, 'Unchanged instructions.')
      }
    }
  } finally {
    if (previousTimezone === undefined) delete process.env.TZ
    else process.env.TZ = previousTimezone
  }
})

test('Environment task-to-conversation handoff retains the clock metadata', async () => {
  const task = await environmentContextBuilderNode.execute({ userInstruction: 'What time is it?' },
    { currentTime: '2026-10-27T22:14:25.377Z' }, { purpose: 'task', systemPrompt: 'Fixture' })
  const conversation = await environmentContextBuilderNode.execute({
    userInstruction: 'What time is it?', selectedContext: task.selectedContext,
  }, {}, { purpose: 'conversation', systemPrompt: 'Fixture' })
  const supplied = JSON.parse(conversation.messages[1].content)
  assert.equal(typeof supplied.localTime, 'string')
  assert.equal(supplied.localTime, task.selectedContext.localTime)
  assert.equal(supplied.timeZone, task.selectedContext.timeZone)
  assert.equal(supplied.currentTime, task.selectedContext.currentTime)
})

test('wake-up keeps the dated status interpretation separate from the current image evidence', async () => {
  const recorded = { updatedAt: '2026-10-26T17:15:29.304Z',
    sourceUpdatedAt: { environment: '2026-10-26T17:15:10Z' },
    visualFrames: [{ id: 'previous-connection-frame', timestamp: '2026-10-26T17:15:10Z' }],
    situation: { environmentDescription: 'The person may be Greg.',
      uncertainties: ['Identity is unverified.'], currentGoal: '', currentIntent: '' }, task: null,
    live: { readAt: '2026-10-26T17:48:49Z', recognition: { status: 'fresh' } } }
  const result = await environmentContextBuilderNode.execute({
    sourceObservation: observation(), observationCurrent: true,
    event: { kind: 'wake' }, robotStatus: recorded, images: [], frames: [],
  }, {}, { purpose: 'conversation', systemPrompt: 'Unchanged startup instructions.' })
  const serialized = JSON.parse(result.message)
  const expand = (item: any): any => item && typeof item === 'object'
    ? item.$ref ? expand(item.$ref.slice(2).split('/').reduce((value: any, key: string) => value[key], serialized))
      : Array.isArray(item) ? item.map(expand) : Object.fromEntries(Object.entries(item).map(([key, value]) => [key, expand(value)]))
    : item
  const supplied = expand(serialized).robotStatus
  assert.equal(supplied.situation.environmentDescription, undefined)
  assert.equal(supplied.recordedSituation.environmentDescription, recorded.situation.environmentDescription)
  assert.deepEqual(supplied.recordedSituation.uncertainties, recorded.situation.uncertainties)
  assert.equal(supplied.recordedSituation.updatedAt, undefined)
  assert.equal(supplied.recordedSituation.evidence.environmentDescription, null)
  assert.equal(supplied.recordedSituation.evidence.uncertainties, null)
  assert.deepEqual(supplied.live, recorded.live)
  assert.deepEqual(JSON.parse(JSON.stringify(projectRobotStatusContext(supplied, false))), supplied, 'Repeated projection preserves attribution')
  assert.equal(result.messages[0].content, 'Unchanged startup instructions.')
})

test('status context retains execution provenance and full outcomes without a second raw gateway event', () => {
  const snapshot = {
    projection: { executionId: 'other-execution', effectId: 'other-effect' },
    updatedAt: '2026-10-15T03:51:00Z', sourceUpdatedAt: { environment: '2026-10-15T03:50:00Z' },
    body: { sessionId: 'body', environmentId: 'room', connectionStatus: 'connected',
      observationAt: '2026-10-15T03:50:00Z', telemetryAt: '2026-10-15T03:50:00Z', battery: { voltage: 7 },
      motion: { activity: 'unknown' }, state: { bodyEvent: { data: { kind: 'tipped' } }, gateway: { robots: {} } } },
    task: { objectiveId: 'old-goal', executionId: 'other-execution', executionStatus: 'waiting',
      completionCriteria: 'Correlated result', objective: 'Earlier objective', instruction: 'Earlier instruction',
      source: 'autonomy', decision: { outcome: 'continue', reason: 'rejected', objectiveComplete: false,
        continuationPolicy: 'none', requiredCompletionBasis: 'action_result', observationSummary: 'No movement',
        completionEvidence: '', nestedEvidence: Array.from({ length: 30 }, (_, i) => ({ i, value: 'Full evidence' })) },
      selectedAction: { type: 'requestMotion', description: 'stretch' }, actionId: 'stretch', actionStatus: 'rejected',
      feedback: { type: 'rejected', actionId: 'stretch', message: 'Motion mapping failed', observedAt: '2026-10-15T03:50:59Z' },
      baselineFrame: null, updatedAt: '2026-10-15T03:51:00Z' },
    situation: { uncertainties: Array.from({ length: 20 }, (_, i) => `Uncertainty ${i}`) },
  }
  const result = projectRobotStatusContext(snapshot) as any
  assert.deepEqual(result.projection, snapshot.projection)
  assert.deepEqual(result.task, snapshot.task)
  assert.deepEqual(result.recordedSituation.uncertainties, snapshot.situation.uncertainties)
  assert.equal(result.body.observationAt, snapshot.body.observationAt)
  assert.equal('state' in result.body, false)
  assert.equal(snapshot.body.state.bodyEvent.data.kind, 'tipped')
})

test('unselected environment evidence does not remove advertised tracking operations', async () => {
  for (const visionOperations of [['search', 'select', 'release'], ['release'], []]) {
    const current = observation()
    current.state = { recognition: { visionOperations, visionTarget: { description: 'private scene evidence' } } }
    const result = await environmentContextBuilderNode.execute({
      userInstruction: 'Track the chair while stationary.', observation: current,
      routingAnalysis: { needsAction: false, needsResponse: true, taskContext: [], conversationContext: [] },
    }, {}, { purpose: 'task' })
    const activity = result.jsonSchema.anyOf.find((branch: any) => branch.properties.program.type === 'object')
    const steps = activity.properties.program.properties.steps.items.anyOf
    const operations = steps.filter((step: any) => step.properties.kind.const === 'vision')
      .map((step: any) => step.properties.operation.const)
    assert.deepEqual(operations, ['acquire', ...visionOperations])
    const referenceDescription = steps.find((step: any) => step.properties.operation?.const === 'acquire')
      .properties.referenceFrameId.description
    assert.ok(result.planningMessages[1].content.includes(referenceDescription))
    assert.ok(result.messages[1].content.includes(referenceDescription))
    const acquisitionDescription = steps.find((step: any) => step.properties.operation?.const === 'acquire')
      .properties.operation.description
    assert.ok(result.planningMessages[1].content.includes(acquisitionDescription))
    assert.equal(JSON.stringify(result.selectedContext).includes('private scene evidence'), false)
  }
})

test('selector follows the adapter-selected V1 or V2 body without losing model or live gait controls', () => {
  const robots = {
    v1: { connected: true, connection_state: 'online', epoch: 1, next_sequence: 20,
      profile: 'home', mode: 'normal', transport: 'wifi', features: ['motion_plan_v1'], model: 'v1-8servo' },
    v2: { connected: true, connection_state: 'online', epoch: 3, next_sequence: 42,
      profile: 'tether', mode: 'normal', transport: 'wifi', features: ['body_capabilities_v1'], model: 'v2-12servo',
      active_walk: { t: 'intent', name: 'walk', dir: 'fwd', steps: 0, gait: 'walk', speed: 150 } },
  }
  for (const robotId of ['v1', 'v2', 'v1'] as const) {
    const v2 = robotId === 'v2'
    const current = observation()
    current.capabilities = { actions: v2 ? ['move', 'requestMotion'] : ['requestMotion'] }
    current.state = { body: { authenticated: true, robotId }, gateway: {
      connected: true, transport: 'protocol-v1', uptime: 100, instance: 'fixture',
      joint_contract: { version: 1, joints: ['R1', 'R2', 'L1', 'L2', 'R4', 'R3', 'L3', 'L4'] }, robots },
      activeMovementUpdates: { version: 1, available: v2, gatewayInstance: 'fixture', maxValidityMs: 2000,
        controls: v2 ? ['speed', 'stride', 'rate', 'forward', 'turn'] : [], robotId, epoch: 3, maxInFlight: 1 } }
    const envelope = JSON.parse(buildEnvironmentSelectorEnvelope({ instruction: 'Use this robot.', observation: current }))
    assert.equal(envelope.currentEnvironment.state.gateway.selectedRobot.model, robots[robotId].model)
    assert.equal(envelope.currentEnvironment.state.gateway.selectedRobot.profile, robots[robotId].profile)
    assert.equal('joint_contract' in envelope.currentEnvironment.state.gateway, false)
    assert.equal('robots' in envelope.currentEnvironment.state.gateway, false)
    assert.deepEqual(envelope.currentEnvironment.state.activeMovementUpdates.controls,
      v2 ? ['speed', 'stride', 'rate', 'forward', 'turn'] : [])
    assert.equal(envelope.currentEnvironment.capabilities.actions.includes('requestMotion'), true)
    assert.equal(envelope.currentEnvironment.capabilities.actions.includes('move'), v2)
    if (v2) assert.equal(envelope.currentEnvironment.state.gateway.selectedRobot.activeWalk.speed, 150)
  }
})

test('depth preview pixels stay in source evidence, not the textual task envelope', () => {
  const current = observation()
  const position = { available: true, x: 1, z: 2, observedAt: '2026-10-22T23:01:00Z',
    sourceRobotId: 'body', uncertainty: 'relative', depthPreview: 'data:image/png;base64,' + 'a'.repeat(86000) }
  current.state = { locomotionMeasurement: { position, yaw: { available: false, reason: 'not_reported' } } }
  const envelope = JSON.parse(buildEnvironmentSelectorEnvelope({ instruction: 'Please wave.', observation: current }))
  const { depthPreview, ...measurement } = position
  assert.deepEqual(envelope.currentEnvironment.state.locomotionMeasurement, {
    position: measurement, yaw: { available: false, reason: 'not_reported' },
  })
  assert.equal((current.state.locomotionMeasurement as { position: typeof position }).position.depthPreview, depthPreview)
  assert.equal(JSON.stringify(envelope).includes('data:image/png;base64,'), false)
})

test('an unselected gateway does not lend another robot its model', () => {
  const current = observation()
  current.state = { body: { authenticated: false, robotId: null },
    gateway: { robots: { other: { model: 'v2-12servo' } } } }
  const envelope = JSON.parse(buildEnvironmentSelectorEnvelope({ instruction: 'Which body?', observation: current }))
  assert.equal(envelope.currentEnvironment.state.gateway.selectedRobot, null)
})

function observation(): EnvironmentObservation {
  return {
    environmentId: 'robot-environment',
    adapter: 'robot-adapter',
    sessionId: 'robot-1',
    timestamp: '2026-09-02T12:00:00.000Z',
    capabilities: {
      actions: ['requestMotion', 'captureImage'],
      motionClasses: ['body_local'],
      text: true,
      movement: true,
      visual: true,
      map: false,
    },
    state: { posture: 'standing', body: { motionAvailable: true } },
    feedback: [],
    visual: {
      id: 'visual-1',
      timestamp: '2026-09-02T12:00:00.000Z',
      mimeType: 'image/jpeg',
      dataUrl: TEST_JPEG,
      source: 'robot-camera',
      metadata: { correlationId: 'cycle-1' },
    },
    metadata: { correlationId: 'cycle-1' },
  }
}

const robotStatus = {
  updatedAt: '2026-09-02T11:59:00.000Z',
  body: {
    sessionId: 'robot-1',
    battery: { voltage: 7.4, observedAt: '2026-09-02T11:59:00.000Z' },
    motion: { available: true, activity: 'idle', observedAt: '2026-09-02T11:59:00.000Z' },
  },
  lastAction: {
    actionId: 'action-1',
    type: 'requestMotion',
    description: 'stand',
    status: 'completed',
  },
  task: {
    objective: 'Continue looking for the cat.',
    instruction: 'Look around until you see the cat.',
    source: 'autonomy',
    decision: {
      outcome: 'act',
      reason: 'Another viewpoint is needed.',
      objectiveComplete: false,
      continuationPolicy: 'bounded',
      requiredCompletionBasis: 'visual_observation',
    },
    selectedAction: { type: 'requestMotion', description: 'stand' },
    actionId: 'action-1',
    actionStatus: 'completed',
    feedback: null,
    baselineFrame: null,
    updatedAt: '2026-09-02T11:59:00.000Z',
  },
  situation: {
    currentGoal: 'Continue looking for the cat.',
    currentIntent: 'Inspect the current view.',
    userContext: '',
    uncertainties: ['The cat has not been located.'],
  },
  agency: { activeDesires: [] },
}

test('selected dialogue reaches the selector without a second hidden history window or text cutoff', async () => {
  const history = Array.from({ length: 8 }, (_, index) => ({
    role: index % 2 ? 'assistant' : 'user',
    content: `${index}: ${'Detail retained by Buffer History. '.repeat(8)}Final requirement ${index}.`,
  }))
  const result = await environmentContextBuilderNode.execute({
    userInstruction: 'Continue that activity.',
    conversationHistory: history,
    routingAnalysis: { needsConversationHistory: true },
  }, {}, {})
  assert.deepEqual(JSON.parse(result.message).recentConversation, history)
})

test('Environment Context Builder packages only orchestrator-selected context and current-run vision', async () => {
  const result = await environmentContextBuilderNode.execute({
    observation: observation(),
    observationCurrent: true,
    instruction: 'Please raise a leg.',
    userInstruction: 'Please raise a leg.',
    routingAnalysis: {
      needsResponse: false,
      needsConversationHistory: true,
      needsMemory: true,
      needsRobotStatus: true,
      needsEnvironment: true,
      needsVision: true,
      needsAction: true,
    },
    images: [{ type: 'image_url', image_url: { url: TEST_JPEG } }],
    frames: [observation().visual],
    conversationHistory: [
      { role: 'user', content: 'What can you do?' },
      { role: 'assistant', content: 'I can use my advertised motions.' },
    ],
    personaText: 'Ainekio is curious and direct.',
    robotStatus,
  }, { username: 'owner' }, {
    systemPrompt: 'Return one Environment decision.',
  })

  const envelope = JSON.parse(String(result.message))
  assert.equal(result.currentInstruction, 'Please raise a leg.')
  assert.equal(result.instructionSource, 'user')
  assert.equal(envelope.currentInstruction, 'Please raise a leg.')
  assert.equal(envelope.inputSource, 'user')
  assert.equal(envelope.selectedRoutes.needsAction, true)
  assert.equal(envelope.evidenceAvailability.environmentObservation, 'triggering')
  assert.equal(envelope.evidenceAvailability.currentVision, true)
  assert.equal(envelope.currentEnvironment.state.posture, 'standing')
  assert.deepEqual(envelope.currentEnvironment.capabilities.actions, ['requestMotion', 'captureImage'])
  assert.equal(envelope.robotStatus.body.battery.voltage, 7.4)
  assert.equal(envelope.robotStatus.lastAction.description, 'stand')
  assert.equal(envelope.robotStatus.task.objective, 'Continue looking for the cat.')
  assert.deepEqual(envelope.recentConversation.map((entry: any) => entry.content), [
    'What can you do?',
    'I can use my advertised motions.',
  ])
  assert.equal('taskState' in envelope, false)
  assert.equal('decisionRequirements' in envelope, false)
  assert.equal(result.images.length, 1)
})

test('Environment Context Builder does not present a saved camera frame as current typed-chat evidence', async () => {
  const savedObservation = observation()
  savedObservation.visuals = [
    { ...savedObservation.visual!, id: 'older-a', timestamp: '2026-09-02T11:57:00.000Z' },
    { ...savedObservation.visual!, id: 'older-b', timestamp: '2026-09-02T11:58:00.000Z' },
  ]
  savedObservation.feedback = [{
    id: 'old-feedback',
    timestamp: '2026-09-02T11:59:00.000Z',
    type: 'completed',
    message: 'An earlier action completed.',
    actionId: 'old-action',
  }]
  savedObservation.metadata = { correlationId: 'old-cycle', actionId: 'old-action' }
  const imageSelection = await environmentImageInputNode.execute({
    visual: savedObservation.visual,
    visuals: savedObservation.visuals,
    observationCurrent: false,
  }, {}, {})
  assert.equal(imageSelection.images.length, 1, 'A saved frame remains available with its recorded time')
  assert.equal(imageSelection.current, false)

  const staleVision = await environmentContextBuilderNode.execute({
    observation: savedObservation,
    observationCurrent: false,
    instruction: 'Inspect the current view.',
    userInstruction: 'Inspect the current view.',
    routingAnalysis: {
      needsResponse: true,
      needsConversationHistory: false,
      needsMemory: false,
      needsRobotStatus: false,
      needsEnvironment: true,
      needsVision: true,
      needsAction: false,
    },
    images: imageSelection.images,
    frames: imageSelection.frames,
  }, { username: 'owner' }, {
    systemPrompt: 'Return one Environment decision.',
  })

  const staleEnvelope = JSON.parse(String(staleVision.message))
  assert.equal(staleEnvelope.evidenceAvailability.environmentObservation, 'saved')
  assert.equal(staleEnvelope.evidenceAvailability.currentVision, false)
  assert.equal(staleEnvelope.currentEnvironment.visualFrames[0].id, savedObservation.visual!.id)
  assert.equal(staleEnvelope.currentEnvironment.visualFrames[0].timestamp, savedObservation.visual!.timestamp)
  assert.equal(staleEnvelope.currentEnvironment.visualFrames.length, 1, 'Metadata describes the selected image, not unselected candidates')
  assert.deepEqual(staleEnvelope.currentEnvironment.feedback, [])
  assert.equal('actionId' in staleEnvelope.currentEnvironment, false)
  assert.equal('correlationId' in staleEnvelope.currentEnvironment, false)
  assert.deepEqual(staleVision.images, imageSelection.images, 'Selected dated evidence is retained, not relabelled as current')
  assert.match(staleVision.messages[1].content[0].text, /visualFrames times/)
  assert.equal(staleVision.context.contextAdmission.actionContracts, true, 'A fresh capture remains available')

  const conversationOnly = await environmentContextBuilderNode.execute({
    instruction: 'A conversational turn.',
    userInstruction: 'A conversational turn.',
    routingAnalysis: {
      needsResponse: true,
      needsConversationHistory: false,
      needsMemory: false,
      needsRobotStatus: false,
      needsEnvironment: false,
      needsVision: false,
      needsAction: false,
    },
  }, { username: 'owner' }, { systemPrompt: 'Return one Environment decision.' })
  const conversationEnvelope = JSON.parse(String(conversationOnly.message))
  assert.equal(conversationEnvelope.currentEnvironment, null)
  assert.equal(conversationOnly.messages.length, 2)
  assert.deepEqual((conversationOnly.jsonSchema as any).anyOf[0].properties.taskDecision.anyOf.map((branch: any) => branch.type),
    ['null', 'object'], 'Goal decisions belong to the informed selector even when no action route was selected')
})

test('Environment selector schema describes conversation or an ordered program with evidence-based task completion', () => {
  const capabilities = { actions: ['requestMotion', 'faceExpression'], expressions: ['happy', 'thinking'] }
  const schema = buildEnvironmentSelectorJsonSchema(capabilities) as any
  assert.equal('properties' in schema, false, 'Provider alternatives are complete object contracts')
  assert.equal('allOf' in schema, false)
  for (const route of schema.anyOf) {
    assert.equal(route.type, 'object')
    assert.equal(route.additionalProperties, false)
    assert.deepEqual(route.required, ['taskDecision', 'program', 'response'])
    assert.deepEqual(Object.keys(route.properties), ['taskDecision', 'program', 'response'],
      'The provider grammar selects objective state before its program and speech')
    assert.equal('allOf' in route, false)
    assert.equal(route.properties.response.type, 'string')
  }
  const conversation = schema.anyOf.find((route: any) => route.properties.program.type === 'null')
  const activity = schema.anyOf.find((route: any) => route.properties.program.type === 'object')
  assert.ok(conversation)
  assert.ok(activity)
  assert.deepEqual(conversation.properties.taskDecision.anyOf[0], { type: 'null' })
  assert.equal(conversation.properties.taskDecision.anyOf[1].properties.outcome.enum.includes('act'), false)
  const program = activity.properties.program
  assert.equal(program.additionalProperties, false)
  assert.deepEqual(program.required, ['steps'])
  assert.equal(program.properties.steps.type, 'array')
  assert.equal(program.properties.steps.minItems, 1)
  assert.equal('maxItems' in program.properties.steps, false, 'The program can express every ordered phase')
  const steps = program.properties.steps.items.anyOf
  assert.deepEqual(steps.map((step: any) => step.properties.kind.const), ['action'])
  for (const step of steps) assert.equal(step.additionalProperties, false)
  const [action] = steps
  assert.deepEqual(action.required, ['kind', 'action'])
  const [request, face] = action.properties.action.anyOf
  assert.deepEqual(request.required, ['type', 'description'])
  assert.equal(request.properties.description.minLength, 1)
  assert.deepEqual(face.required, ['type', 'expression'])
  assert.deepEqual(face.properties.expression.enum, capabilities.expressions)
  assert.equal(activity.properties.taskDecision.type, 'object', 'A physical program requires its objective decision')
  assert.equal(activity.properties.taskDecision.additionalProperties, false)
  const outcomes = activity.properties.taskDecision.properties.outcome.enum
  assert.ok(outcomes.includes('act'))
  assert.equal(outcomes.includes('continue'), false)
  assert.equal(outcomes.includes('complete'), false, 'Selecting a program is not proof of execution')
  const required = buildEnvironmentSelectorJsonSchema({ ...capabilities, requireAction: true }) as any
  assert.deepEqual(required.anyOf, [activity], 'Requiring action uses the same complete program contract')
})

test('program steps remain restricted to advertised generation, locomotion and feedback capabilities', () => {
  for (const [actions, expectedKinds, expectedActions] of [
    [[], [], []],
    [['requestMotion'], ['action'], ['requestMotion']],
    [['move'], ['action'], ['move']],
    [['captureImage'], ['action', 'vision', 'behavior'], ['captureImage']],
    [['move', 'captureImage'], ['action', 'vision', 'behavior'], ['move', 'captureImage']],
    [['requestMotion', 'move', 'captureImage', 'faceExpression'], ['action', 'vision', 'behavior'], ['move', 'captureImage', 'requestMotion', 'faceExpression']],
  ] as const) {
    const schema = buildEnvironmentSelectorJsonSchema({ actions, expressions: ['happy'] }) as any
    const activity = schema.anyOf.find((route: any) => route.properties.program.type === 'object')
    const steps = activity?.properties.program.properties.steps.items.anyOf ?? []
    assert.deepEqual(steps.map((step: any) => step.properties.kind.const), [...expectedKinds], JSON.stringify(actions))
    const action = steps.find((step: any) => step.properties.kind.const === 'action')?.properties.action
    const choices = action ? action.anyOf ?? [action] : []
    assert.deepEqual([...new Set(choices.flatMap((choice: any) => choice.properties.type.enum))].sort(), [...expectedActions].sort())
    for (const choice of choices) {
      assert.equal(choice.additionalProperties, false)
      if (choice.properties.expression) assert.deepEqual(choice.properties.expression.enum, ['happy'])
    }
    const behavior = steps.find((step: any) => step.properties.kind.const === 'behavior')
    if (behavior) {
      assert.equal(behavior.additionalProperties, false)
      assert.deepEqual(behavior.required, ['kind', 'target', 'completionCriteria', 'motion', 'candidateLabels', 'identifyEveryFrames', 'steering'])
      assert.equal(behavior.properties.target.minLength, 1)
      assert.equal(behavior.properties.completionCriteria.minLength, 1)
      const motionChoices = behavior.properties.motion.anyOf
      assert.equal(motionChoices[0].type, 'null')
      assert.equal(motionChoices.length, actions.some(value => value === 'move') ? 2 : 1)
      if (motionChoices.length === 2) {
        assert.equal(motionChoices[1].properties.type.const, 'move')
        assert.equal(motionChoices[1].properties.continuous.const, true)
      }
      const vision = steps.find((step: any) => step.properties.kind.const === 'vision')
      assert.equal(vision.properties.operation.const, 'acquire')
      assert.equal(behavior.properties.identifyEveryFrames.minimum, 1)
    }
    const disabled = buildEnvironmentSelectorJsonSchema({ actions, actionRouteSelected: false, requireAction: true }) as any
    assert.ok(disabled.anyOf.every((route: any) => route.properties.program.type === 'null'))
    assert.ok(disabled.anyOf.every((route: any) => !route.properties.taskDecision.anyOf[1].properties.outcome.enum.includes('act')))
  }
})

test('Environment returned camera captures receive the declared program result through the saved graph', () => {
  const runtimePort = environmentImageInputNode.inputs.find(input => input.name === 'taskResult')
  assert.ok(runtimePort)
  assert.deepEqual(getNodeSchema(environmentImageInputNode.id)!.inputs.find(input => input.name === 'taskResult'), runtimePort)
  const graph = JSON.parse(readFileSync(new URL('../../../../../etc/cognitive-graphs/environment-mode.json', import.meta.url), 'utf8'))
  validateSvelteFlowGraph(graph)
  assert.equal(graph.edges.filter((edge: { source: string; sourceHandle: string; target: string; targetHandle: string }) =>
    edge.source === 'tool-dispatch' && edge.sourceHandle === 'dispatchState'
      && edge.target === 'tool-wait' && edge.targetHandle === 'dispatchState').length, 1)
})

test('Environment returned camera captures retain every image and timestamp through conversation', async () => {
  for (const count of [1, 2]) {
    const returned = observation()
    const captures = Array.from({ length: count }, (_, index) => ({
      ...returned.visual!, id: `capture-${index + 1}`,
      timestamp: `2026-10-29T22:20:${index === 0 ? '21.657' : '25.228'}Z`,
      metadata: { actionId: `capture-action-${index + 1}`, correlationId: 'comparison-execution' },
    }))
    returned.visual = captures.at(-1)
    const unrelated = { ...captures[0], id: 'unrelated-cache', timestamp: '2026-10-29T22:21:00Z' }
    returned.visuals = [unrelated, ...captures, { ...captures[0], id: 'invalid-image', dataUrl: 'not-a-jpeg' }]
    const taskResult = { done: true, capturedFrameIds: captures.map(frame => frame.id) }
    const selected = await environmentImageInputNode.execute({ observation: returned, taskResult }, {}, {})
    assert.deepEqual(selected.frames.map((frame: EnvironmentVisualFrame) => frame.id), captures.map(frame => frame.id))
    assert.deepEqual(selected.frames.map((frame: EnvironmentVisualFrame) => frame.timestamp), captures.map(frame => frame.timestamp))
    assert.equal(selected.images.length, count)
    assert.equal(selected.rejectedCount, 1)
    assert.equal(selected.current, true)
    assert.equal(selected.verified, true)

    const conversation = await environmentContextBuilderNode.execute({
      userInstruction: 'Take two fresh pictures, one after the other, and tell me whether the scene changed between them.',
      observation: returned, resultImages: selected.images, resultFrames: selected.frames,
      taskResult,
    }, {}, { purpose: 'conversation', systemPrompt: 'Fixture' })
    const parts = conversation.messages[1].content
    assert.ok(Array.isArray(parts))
    assert.deepEqual(parts.filter(part => part.type === 'image_url'), selected.images)
    const supplied = JSON.parse(conversation.message)
    assert.deepEqual(supplied.currentEnvironment.visualFrames.map((frame: any) => ({
      id: frame.id, timestamp: frame.timestamp, actionId: frame.actionId,
    })), captures.map(frame => ({ id: frame.id, timestamp: frame.timestamp, actionId: frame.metadata.actionId })))

    for (const capturedFrameIds of [[], ['missing-capture'], [captures[0].id, 'missing-capture']]) {
      const partial = await environmentImageInputNode.execute({ observation: returned,
        taskResult: { done: true, capturedFrameIds },
      }, {}, {})
      assert.deepEqual(partial.frames.map((frame: EnvironmentVisualFrame) => frame.id),
        capturedFrameIds.length ? capturedFrameIds.filter(id => id === captures[0].id) : [unrelated.id])
      assert.equal(partial.verified, capturedFrameIds.length !== 1 || capturedFrameIds[0] !== 'missing-capture')
    }
  }
})

test('Environment Image Input distinguishes a saved view from evidence for a specific action', async () => {
  const savedObservation = observation()
  savedObservation.visual = { ...savedObservation.visual!,
    metadata: { correlationId: 'action-cycle-1', actionId: 'action-1' } }
  const available = await environmentImageInputNode.execute({
    visual: savedObservation.visual, observationCurrent: false, execution: { task: null },
  }, {}, {})
  assert.equal(available.current, false)
  assert.equal(available.verified, true)
  assert.equal(available.images.length, 1)

  for (const actionId of ['action-1', 'different-action']) {
    const selected = await environmentImageInputNode.execute({
      visual: savedObservation.visual, observationCurrent: false, actionId, correlationId: 'action-cycle-1',
      terminalFeedback: { type: 'completed', actionId },
      taskResult: { capturedFrameIds: [savedObservation.visual.id] },
    }, {}, {})
    assert.equal(selected.current, false)
    assert.equal(selected.verified, actionId === 'action-1')
    assert.equal(selected.images.length, actionId === 'action-1' ? 1 : 0,
      'A matching cycle cannot turn a different action image into proof of this result')
  }
})

test('dated inner dreams and retrieved memories survive Environment context without becoming user speech', async () => {
  const result = await environmentContextBuilderNode.execute({
    instruction: 'What did you dream about last night?', userInstruction: 'What did you dream about last night?',
    routingAnalysis: { needsConversationHistory: true, needsMemory: true },
    conversationHistory: [
      { role: 'system', content: '[Inner thought - dream]: A blue creature floated above the keys.', timestamp: '2026-09-29T22:11:55Z',
        meta: { isInnerDialogue: true, originalRole: 'dream', dialogueSource: 'dreamer' } },
      { role: 'user', content: 'Hello.', timestamp: '2026-10-07T21:40:00Z' },
      { role: 'assistant', content: 'Hello.' },
    ],
    memories: [{ id: 'dream-record', type: 'dream', timestamp: '2026-09-29T22:11:55Z', content: 'The floor rippled.' }],
  }, { currentTime: '2026-10-07T21:43:00Z' }, { systemPrompt: 'Fixture' });
  const envelope = JSON.parse(result.message);
  assert.equal(envelope.innerDialogue[0].type, 'dream');
  assert.equal(envelope.innerDialogue[0].timestamp, '2026-09-29T22:11:55Z');
  assert.match(envelope.innerDialogue[0].content, /blue creature/);
  assert.equal(envelope.currentTime, '2026-10-07T21:43:00Z');
  assert.equal(envelope.memories[0].id, 'dream-record');
  assert.equal(envelope.memories[0].timestamp, '2026-09-29T22:11:55Z');
  assert.deepEqual(envelope.recentConversation.map((m: any) => m.role), ['user', 'assistant']);
  assert.equal(envelope.recentConversation[0].timestamp, '2026-10-07T21:40:00Z');
});

test('idle selected body has unknown posture unless posture evidence is supplied', () => {
  const current = observation();
  current.state = { body: { robotId: 'body' }, gateway: { robots: { body: { active_walk: null } } } };
  const envelope = JSON.parse(buildEnvironmentSelectorEnvelope({ observation: current, instruction: 'Please stand up' }));
  assert.equal(envelope.currentEnvironment.state.gateway.selectedRobot.posture, null);
  assert.equal(envelope.currentEnvironment.state.gateway.selectedRobot.activeWalk, null);
});

test('selected Robot Status retains bounded history, summaries, and source times', async () => {
  const status = { ...robotStatus, sourceUpdatedAt: { telemetry: '2026-09-02T11:59:00Z', robotHistory: '2026-09-02T11:58:00Z' },
    history: [{ updatedAt: '2026-09-02T11:58:00Z', situationalSummary: 'Previously reported situation', lastActionStatus: 'completed' }],
    situation: { ...robotStatus.situation, situationalSummary: 'Reported situation', environmentDescription: 'Earlier description' } }
  const result = await environmentContextBuilderNode.execute({ userInstruction: 'Current request', robotStatus: status,
    routingAnalysis: { needsResponse: true, needsAction: false, taskContext: ['robotStatus'], conversationContext: [] },
  }, {}, { purpose: 'task' })
  const selected = JSON.parse(result.message).robotStatus
  assert.deepEqual(selected.history, status.history)
  assert.deepEqual(selected.sourceUpdatedAt, status.sourceUpdatedAt)
  assert.equal(selected.recordedSituation.situationalSummary, 'Reported situation')
  assert.equal(selected.recordedSituation.environmentDescription, 'Earlier description')
})

test('conversation excludes images selected only for task reasoning', async () => {
  const result = await environmentContextBuilderNode.execute({ userInstruction: 'Current request', sourceObservation: observation(),
    images: [{ type: 'image_url', image_url: { url: TEST_JPEG } }], frames: [observation().visual],
    routingAnalysis: { needsResponse: true, needsAction: false, taskContext: ['vision'], conversationContext: [] },
    selectedTask: { program: null, taskDecision: null },
  }, {}, { purpose: 'conversation' })
  assert.equal(typeof result.messages[1].content, 'string')
  assert.deepEqual(JSON.parse(result.message).currentEnvironment.visualFrames, [])
})

test('an interrupted program hands off before joining conversation recall', async () => {
  const result = await environmentContextBuilderNode.execute({ program: { steps: [] }, taskResult: { done: false },
    memoryWork: { effectId: 'pending' }, routingAnalysis: { needsResponse: true, needsAction: true, taskContext: [], conversationContext: ['memory'] },
  }, {}, { purpose: 'conversation' })
  assert.deepEqual(result, {})
})

test('conversation retains acquisition, configuration and correlated tracking evidence as distinct returned facts', async () => {
  const acquisition = { purpose: 'locate', outcome: 'found', frame: { id: 'acquired-frame' }, candidates: [
    { box: { x: .2, y: .3, width: .1, height: .2 }, description: 'striped cup', evidence: 'One striped cup is visible.' },
  ] }
  const visionResult = { queryId: 'selected-query', operation: 'select' }
  const perception = { queryId: 'selected-query', observedAt: '2030-01-15T12:00:02.000Z',
    objects: [{ trackId: 'selected-query:1', label: 'striped cup' }] }
  for (const returned of [
    { done: true, objectiveComplete: false, planningRequired: true, acquisition },
    { done: true, objectiveComplete: false, visionResult, queryId: 'selected-query' },
    { done: true, objectiveComplete: true, visionResult, queryId: 'selected-query', perception },
  ]) {
    const result = await environmentContextBuilderNode.execute({ userInstruction: 'Track the striped cup without moving.',
      sourceObservation: observation(), taskResult: returned,
      routingAnalysis: { needsResponse: true, needsAction: true, taskContext: [], conversationContext: [] },
      selectedTask: { program: null, taskDecision: null },
    }, {}, { purpose: 'conversation' })
    assert.deepEqual(JSON.parse(result.message).taskResult, returned)
  }
})

test('recall receipts already consumed by task execution can be reused without another event wait', async () => {
  const result = await environmentContextBuilderNode.execute({ userInstruction: 'Current request', sourceObservation: observation(),
    memoryWork: { effectId: 'recall-effect', threshold: .65 },
    routingAnalysis: { needsResponse: true, needsAction: false, taskContext: [], conversationContext: ['memory'] },
    selectedTask: { program: null, taskDecision: null },
  }, { graphExecution: {
    events: () => [{ eventId: 'receipt', kind: 'work_result', payload: { effectId: 'recall-effect', result: {
      state: 'completed', result: [{ score: .9, item: { id: 'memory', text: 'Earlier receipt', memoryType: 'conversation' } }],
    } } }], pendingEvents: () => [], waitForEvent: () => { throw new Error('Receipt must be reused') },
  } }, { purpose: 'conversation' })
  assert.equal(JSON.parse(result.message).memories[0].content, 'Earlier receipt')
})


test('selected body motor evidence survives model context without changing capability or borrowing another body', () => {
  const current = observation()
  const timestamp = '2026-10-14T22:58:49.076903+00:00'
  const motorOutput = { output_ready: false, servoPwmOutputEnabled: false, output_fault: 1, timestamp }
  const rawStatus = { output_ready: false, output_armed: false, output_fault: 1, status_received_at: timestamp }
  current.state = { body: { robotId: 'selected', motionAvailable: true }, gateway: { robots: {
    selected: { status: rawStatus }, other: { status: { output_ready: true, output_armed: true, output_fault: 0 } },
  } } }
  const envelope = JSON.parse(buildEnvironmentSelectorEnvelope({ instruction: 'Report body state.', observation: current,
    robotStatus: { live: { movement: { motorOutput } } } }))
  assert.deepEqual(envelope.currentEnvironment.state.gateway.selectedRobot.motorOutput, motorOutput)
  assert.equal(envelope.currentEnvironment.state.body.motionAvailable, true)
  assert.deepEqual(envelope.currentEnvironment.capabilities.actions, current.capabilities.actions)
  assert.deepEqual(envelope.robotStatus.live.movement.motorOutput, motorOutput)
  current.state = { body: { robotId: 'missing' }, gateway: { robots: { other: { status: rawStatus } } } }
  const missing = JSON.parse(buildEnvironmentSelectorEnvelope({ instruction: 'Report body state.', observation: current }))
  assert.equal(missing.currentEnvironment.state.gateway.selectedRobot, null)
})

test('selected body status retains complete reported samples without inventing sample freshness', () => {
  const current = observation()
  const status = {
    output_ready: true, output_armed: false, output_fault: 0,
    status_received_at: '2026-10-26T17:19:25Z',
    imu: { timestamp_us: 1596000000, received_at: '2026-10-26T17:19:28Z' },
    servo_feedback: { enabled: true, usable: true, scan: 59906, clock_us: 1302014762,
      calibrated_mask: 4095, unavailable_mask: 0, clipped_mask: 0,
      below_calibration_mask: 0, above_calibration_mask: 0, adc_error: 'ESP_OK',
      supply_voltage_available: false, signal_millivolts: Array.from({ length: 12 }, (_, i) => 1000 + i) },
    reportedDetails: Array.from({ length: 40 }, (_, i) => ({ index: i, value: `Reported detail ${i}` })),
  }
  const original = structuredClone(status)
  current.state = { body: { robotId: 'selected', motionAvailable: true }, gateway: { robots: {
    selected: { epoch: 3, status }, other: { epoch: 7, status: { servo_feedback: { usable: false } } },
  } } }
  const envelope = () => JSON.parse(buildEnvironmentSelectorEnvelope({ instruction: 'Report body state.', observation: current }))
  const selected = envelope().currentEnvironment.state.gateway.selectedRobot
  assert.equal(selected.epoch, 3)
  assert.deepEqual(selected.status, original)
  assert.deepEqual(selected.motorOutput, { output_ready: true, servoPwmOutputEnabled: false, output_fault: 0,
    timestamp: status.status_received_at })
  assert.equal('received_at' in selected.status.servo_feedback, false, 'Other telemetry cannot date an older sample')
  assert.deepEqual(status, original, 'Projection does not mutate the recorded evidence')

  current.state = { body: { robotId: 'selected' }, gateway: { robots: {
    selected: { epoch: 3 }, other: { epoch: 7, status },
  } } }
  assert.equal('status' in envelope().currentEnvironment.state.gateway.selectedRobot, false)
  current.state = { body: { robotId: 'selected' }, gateway: { robots: { selected: { status } } } }
  assert.equal('epoch' in envelope().currentEnvironment.state.gateway.selectedRobot, false)
  current.state = { body: { robotId: 'missing' }, gateway: { robots: { other: { status } } } }
  assert.equal(envelope().currentEnvironment.state.gateway.selectedRobot, null)
})

test('locomotion capability schema stays in planningSchema without duplicating 13 KB programSteps into prompt text', async () => {
  const current = observation()
  current.capabilities.actions = ['move', 'requestMotion', 'captureImage']
  current.capabilities.locomotion = { commands: ['walk'], goalKinds: ['distance', 'relativeTurn', 'approach', 'follow', 'visual'] }
  const result = await environmentContextBuilderNode.execute({ userInstruction: 'Execute the selected locomotion goal.', observation: current,
    routingAnalysis: { needsAction: true, taskContext: ['environment'], conversationContext: [] } }, {}, { purpose: 'task' })
  assert.equal(JSON.parse(result.message).currentEnvironment.capabilities.locomotion.programSteps, undefined,
    'Gate 1: do not dump 13 KB locomotion.programSteps AST into prompt JSON')
  const branch = result.planningSchema.anyOf.find((entry: any) => entry.properties.program.type === 'object')
  const executable = branch.properties.program.properties.steps.items.anyOf
  const behavior = executable.find((step: any) => step.properties.kind.const === 'behavior')
  const action = executable.find((step: any) => step.properties.kind.const === 'action').properties.action
  const expectedMoves = (action.anyOf ?? [action]).filter((choice: any) => choice.properties.type.enum.includes('move'))
  for (const move of [...expectedMoves, ...behavior.properties.motion.anyOf.filter((choice: any) => choice.type === 'object')]) {
    const keys = Object.keys(move.properties)
    assert.equal(keys[0], 'type', 'Constrained decoding selects the action type before its goal')
    assert.equal(keys.at(-1), 'locomotionGoal', 'Goal parameters follow the ordinary gait controls')
  }
})

test('conversation context retains the prose producer and acquisition evidence across handoff', async () => {
  const evidence = { recordedAt: '2026-10-26T17:15:29.304Z',
    sourceUpdatedAt: { environment: '2026-10-26T17:15:10Z' },
    visualFrames: [{ id: 'earlier-frame', timestamp: '2026-10-26T17:15:10Z' }] }
  const task = await environmentContextBuilderNode.execute({ userInstruction: 'What did you see?',
    routingAnalysis: { needsRobotStatus: true },
    robotStatus: { updatedAt: '2026-10-27T22:14:25.377Z',
      situation: { environmentDescription: 'An earlier scene', uncertainties: ['Identity unknown'] },
      situationEvidence: { environmentDescription: evidence, uncertainties: evidence } },
  }, {}, { purpose: 'task', systemPrompt: 'Fixture' })
  const conversation = await environmentContextBuilderNode.execute({ userInstruction: 'What did you see?',
    selectedContext: task.selectedContext }, {}, { purpose: 'conversation', systemPrompt: 'Fixture' })
  const { parseContext } = await import('../../context-serialization.js')
  const status = parseContext(conversation.messages[1].content).robotStatus
  assert.deepEqual(status.recordedSituation.evidence.environmentDescription, evidence)
  assert.deepEqual(status.recordedSituation.evidence.uncertainties, evidence)
  assert.equal(status.recordedSituation.environmentDescription, 'An earlier scene')
  assert.equal(status.recordedSituation.updatedAt, undefined)
})

test('conversation context strips action catalogs, raw body status, and persona bookkeeping while retaining selected task details and motor output', async () => {
  const current = observation()
  current.capabilities.expressionLibrary = [{ name: 'happy', label: 'Warm smile' }]
  current.capabilities.locomotion = { commands: ['walk'], goalKinds: ['distance'] }
  current.state = {
    body: { robotId: 'selected', motionAvailable: true },
    locomotionMeasurement: { position: { available: false }, yaw: { available: false } },
    gateway: {
      robots: {
        selected: {
          epoch: 2,
          status: { output_ready: true, output_armed: true, output_fault: 0, status_received_at: '2026-10-26T17:19:25Z', servo_feedback: { signal_millivolts: [1000, 1001] } },
        },
      },
    },
  }
  const conversation = await environmentContextBuilderNode.execute({
    sourceObservation: current,
    observationCurrent: true,
    event: { kind: 'wake' },
    persona: {
      $schema: 'https://metahuman.local/schemas/persona-core.json',
      version: '0.1.0',
      lastUpdated: '2026-10-16T00:00:00Z',
      identity: { name: 'Ainekio', role: 'Companion' },
      personality: { summary: 'Playful and direct' },
      notes: 'Internal note',
    },
    robotStatus: {
      updatedAt: '2026-10-26T17:19:25Z',
      situation: { currentGoal: '', currentIntent: '' },
      parkedGoals: [{ executionId: 'exec-1', objectiveId: 'obj-1', objective: 'Earlier parked goal', instruction: 'Full verbose instruction', decision: { outcome: 'wait' }, updatedAt: '2026-10-26T17:10:00Z' }],
    },
    selectedTask: {
      program: { steps: [{ kind: 'action', action: { type: 'requestMotion', description: 'stand' } }] },
    },
  }, {}, { purpose: 'conversation', systemPrompt: 'Fixture' })
  const { parseContext } = await import('../../context-serialization.js')
  const payload = parseContext(conversation.message)
  assert.equal(payload.currentEnvironment.capabilities.expressionLibrary, undefined)
  assert.equal(payload.currentEnvironment.capabilities.locomotion.programSteps, undefined)
  assert.equal(payload.currentEnvironment.state.gateway.selectedRobot.status, undefined)
  assert.deepEqual(payload.currentEnvironment.state.gateway.selectedRobot.motorOutput, {
    output_ready: true,
    servoPwmOutputEnabled: true,
    output_fault: 0,
    timestamp: '2026-10-26T17:19:25Z',
  })
  assert.equal(payload.selectedTask.program.steps[0].action.description, 'stand')
  assert.equal(payload.activePersona.identity.name, 'Ainekio')
  assert.equal(payload.activePersona.$schema, undefined)
  assert.equal(payload.activePersona.notes, undefined)
  assert.deepEqual(payload.robotStatus.parkedGoals, [{
    executionId: 'exec-1',
    objectiveId: 'obj-1',
    objective: 'Earlier parked goal',
    updatedAt: '2026-10-26T17:10:00Z',
  }])
})

test('delegated task context keeps specialist messages text-only while preserving multimodal planningMessages', async () => {
  const current = observation()
  const frame = { id: 'cam-frame-1', timestamp: current.timestamp, dataUrl: 'data:image/jpeg;base64,/9j/2Q==' }
  const result: any = await environmentContextBuilderNode.execute({
    userInstruction: 'Are you sure? Can you see me? What model are you running now?',
    observation: current,
    frames: [frame],
    images: [{ type: 'image_url', image_url: { url: frame.dataUrl } }],
    routingAnalysis: {
      needsVision: true,
      needsAction: true,
      taskPlanner: 'specialist',
      taskContext: ['environment', 'vision'],
      conversationContext: ['vision'],
    },
  }, {}, { purpose: 'task', planningDelegation: true, specialistPrompt: 'Delegate visual tasks.' })
  assert.equal(typeof result.messages[1].content, 'string', 'text-only action selector must not receive image_url parts')
  assert.ok(Array.isArray(result.planningMessages[1].content), 'delegated planner must still receive multimodal frames')
  assert.ok(result.planningMessages[1].content.some((part: any) => part.type === 'image_url'))
  assert.ok(result.jsonSchema.anyOf.some((branch: any) => branch.properties?.delegatePlanning?.const === true))
})

test('conversation context compacts locomotion telemetry and unrequested sensor ticks across execution, environment, and taskResult evidence', async () => {
  const makeTelemetry = (xMetres: number, degrees: number, observedAt: string) => ({
    position: {
      available: true, source: 'camera_optical_flow_depth', scaleSource: 'calibrated',
      xMetres, yMetres: 0.02, zMetres: 0, path_length_m: xMetres, headingDegrees: degrees,
      depth: { available: true, minMetres: 0.5, centerMetres: 1.4 },
      depthSpatial: { rows: 8, cols: 8, values: Array.from({ length: 64 }, (_, i) => i * 0.05), valid: Array(64).fill(true) },
      attitude: { orientation_wxyz: [1, 0, 0, 0], bracket_us: [100, 200], bracket_quality: ['good', 'good'] },
      intrinsics: { fx: 512, fy: 512, cx: 320, cy: 240 },
      calibrationId: 'cal-v2-1', modelId: 'depth-anything-metric',
      distanceDefinition: 'integrated_body_displacement',
      motionClock: { tick: 42 }, receivedAtMonotonic: 9876543, inferenceMs: 14.2,
      observedAt,
    },
    yaw: {
      available: true, degrees, uncertaintyDegrees: 1.2, observedAt,
      bootId: 42, timestampUs: 888888,
      imu: { joint_feedback: Array.from({ length: 12 }, (_, i) => ({ id: i, raw_adc: 500 + i, mv: 7400 })) },
    },
    camera: { available: true, frameId: 'frame-1', observedAt, receivedAtMonotonic: 9876500 },
  })
  const initialMeasurement = makeTelemetry(0, 0, '2026-11-12T01:00:00Z')
  const finalMeasurement = makeTelemetry(0.45, 2.5, '2026-11-12T01:00:08Z')
  const obsWithTelemetry = {
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    sessionId: 'robot-1',
    timestamp: '2026-11-12T01:00:08Z',
    capabilities: {
      actions: ['getStatus', 'move', 'requestMotion'],
      visual: true,
      movement: true,
      expressionLibrary: Array.from({ length: 20 }, (_, i) => ({ name: `expr-${i}`, description: 'Expression entry '.repeat(10) })),
    },
    state: {
      body: { authenticated: true, robotId: 'body', posture: 'standing', voltage: 7.4 },
      gateway: {
        selectedRobot: {
          model: 'v2-12servo', connection_state: 'online', posture: 'standing',
          status: { imu: { roll: 0.1 }, servos: Array.from({ length: 12 }, (_, i) => ({ id: i, position: 500 })) },
        },
      },
      freestyleMovement: { active: false, phase: 'idle' },
      locomotionMeasurement: finalMeasurement,
    },
  }
  const termination = {
    type: 'completed', actionId: 'act-walk', motionId: 'motion-1',
    reason: 'target_distance_reached', movedMetres: 0.45, timestamp: '2026-11-12T01:00:08Z',
  }
  const rawEvents: any[] = [
    { eventId: 'e1', executionId: 'exec-walk', sequence: 1, createdAt: 1, kind: 'action_accepted', actionId: 'act-status', payload: { action: { type: 'getStatus' } } },
    { eventId: 'e2', executionId: 'exec-walk', sequence: 2, createdAt: 2, kind: 'physical_result', actionId: 'act-status', payload: { feedback: { type: 'completed', actionId: 'act-status' } } },
    { eventId: 'e3', executionId: 'exec-walk', sequence: 3, createdAt: 3, kind: 'work_result', actionId: 'act-status', payload: { effectId: 'eff-1', result: { state: 'completed' } } },
    {
      eventId: 'e4', executionId: 'exec-walk', sequence: 4, createdAt: 4, kind: 'observation_received', actionId: 'act-status',
      payload: {
        environmentObservation: {
          ...structuredClone(obsWithTelemetry),
          feedback: { type: 'completed', actionId: 'act-status' },
          state: { ...structuredClone(obsWithTelemetry.state), locomotionMeasurement: initialMeasurement },
        },
      },
    },
    {
      eventId: 'e5', executionId: 'exec-walk', sequence: 5, createdAt: 5, kind: 'work_result',
      payload: { effectId: 'eff-depth', result: { state: 'completed', result: { vision: { operation: 'depthDemand', enabled: true, locomotionMeasurement: initialMeasurement } } } },
    },
    { eventId: 'e6', executionId: 'exec-walk', sequence: 6, createdAt: 6, kind: 'work_result', payload: { effectId: 'eff-2', result: { state: 'completed' } } },
    { eventId: 'e7', executionId: 'exec-walk', sequence: 7, createdAt: 7, kind: 'action_accepted', actionId: 'act-walk', payload: { action: { type: 'move', goal: { forwardMetres: 0.45 } } } },
    { eventId: 'e8', executionId: 'exec-walk', sequence: 8, createdAt: 8, kind: 'resume_result', payload: { status: 'waiting_for_motion' } },
    { eventId: 'e9', executionId: 'exec-walk', sequence: 9, createdAt: 9, kind: 'resume_result', payload: { status: 'waiting_for_motion' } },
    { eventId: 'e10', executionId: 'exec-walk', sequence: 10, createdAt: 10, kind: 'physical_result', actionId: 'act-walk', payload: { feedback: { type: 'started', actionId: 'act-walk' } } },
    ...Array.from({ length: 8 }, (_, index) => ({
      eventId: `ep-${index}`, executionId: 'exec-walk', sequence: 11 + index * 2, createdAt: 11 + index * 2,
      kind: 'perception_received',
      payload: { sessionId: 'robot-1', locomotionMeasurement: makeTelemetry((index + 1) * 0.05, index * 0.3, `2026-11-12T01:00:0${index}Z`) },
    })),
    { eventId: 'e12', executionId: 'exec-walk', sequence: 12, createdAt: 12, kind: 'resume_result', payload: { status: 'continuing' } },
    { eventId: 'e15', executionId: 'exec-walk', sequence: 15, createdAt: 15, kind: 'physical_result', actionId: 'act-walk', payload: { feedback: { type: 'progress', movedMetres: 0.2 } } },
    { eventId: 'e17', executionId: 'exec-walk', sequence: 17, createdAt: 17, kind: 'work_result', payload: { effectId: 'eff-3', result: { state: 'completed' } } },
    { eventId: 'e19', executionId: 'exec-walk', sequence: 19, createdAt: 19, kind: 'resume_result', payload: { status: 'continuing' } },
    { eventId: 'e21', executionId: 'exec-walk', sequence: 21, createdAt: 21, kind: 'resume_result', payload: { status: 'continuing' } },
    { eventId: 'e23', executionId: 'exec-walk', sequence: 23, createdAt: 23, kind: 'physical_result', actionId: 'act-walk', payload: { feedback: termination } },
    { eventId: 'e24', executionId: 'exec-walk', sequence: 24, createdAt: 24, kind: 'work_result', payload: { effectId: 'eff-4', result: { state: 'completed' } } },
    { eventId: 'e26', executionId: 'exec-walk', sequence: 26, createdAt: 26, kind: 'work_result', payload: { effectId: 'eff-5', result: { state: 'completed' } } },
    { eventId: 'e27', executionId: 'exec-walk', sequence: 27, createdAt: 27, kind: 'resume_result', payload: { status: 'completed' } },
  ].sort((a, b) => a.sequence - b.sequence)

  const execution = { executionId: 'exec-walk', latestEventSequence: 27, events: executionEventContext(rawEvents) }
  const taskResult = {
    done: true,
    objectiveComplete: true,
    stepIndex: 1,
    evidence: [JSON.stringify({
      locomotionGoal: { forwardMetres: 0.45 },
      initial: initialMeasurement,
      latest: finalMeasurement,
      reached: true,
      incomplete: false,
      progress: { movedMetres: 0.45, rotatedDegrees: 2.5, stalled: false, measurement: finalMeasurement },
      termination,
    })],
  }

  const defaultResult = await environmentContextBuilderNode.execute({
    userInstruction: 'Walk forward a little bit.',
    routingAnalysis: {
      needsExecutionContext: false, needsEnvironment: false, needsRobotStatus: false,
      needsVision: false, needsAction: true, needsResponse: true, needsPersona: true,
      conversationContext: [],
    },
    selectedTask: { action: 'move', program: { steps: [{ kind: 'action', action: { type: 'move' } }] } },
    taskResult,
    execution,
    observation: obsWithTelemetry as unknown as EnvironmentObservation,
  }, {}, { purpose: 'conversation' })

  for (const rawField of ['depthSpatial', 'joint_feedback', 'bracket_us', 'calibrationId', 'intrinsics', 'receivedAtMonotonic', 'expressionLibrary', 'freestyleMovement']) {
    assert.equal(defaultResult.message.includes(rawField), false, `conversation payload must omit ${rawField}`)
  }

  const parsedDefault = parseContext(defaultResult.message)
  assert.equal(parsedDefault.execution.events.some((event: any) => event.kind === 'perception_received'), false)
  assert.equal(parsedDefault.execution.events.length, 19, 'action, work, physical, resume, and action-linked observation events stay intact')
  assert.equal(parsedDefault.currentEnvironment.state.locomotionMeasurement.position.xMetres, 0.45)
  assert.equal(parsedDefault.currentEnvironment.state.locomotionMeasurement.yaw.degrees, 2.5)
  assert.equal(parsedDefault.taskResult.evidence[0].progress.measurement, undefined, 'duplicate progress.measurement omitted when latest is present')
  assert.equal(parsedDefault.taskResult.evidence[0].progress.movedMetres, 0.45)
  assert.equal(parsedDefault.taskResult.evidence[0].initial.position.xMetres, 0)
  assert.equal(parsedDefault.taskResult.evidence[0].latest.position.xMetres, 0.45)
  assert.deepEqual(parsedDefault.taskResult.evidence[0].termination, termination)

  const rawUncompactedSize = JSON.stringify({ execution: { executionId: 'exec-walk', events: rawEvents }, taskResult, currentEnvironment: obsWithTelemetry }).length
  assert.ok(defaultResult.message.length < rawUncompactedSize * 0.45, `expected substantial payload reduction, got ${defaultResult.message.length} vs ${rawUncompactedSize}`)

  const requestedExecResult = await environmentContextBuilderNode.execute({
    userInstruction: 'Walk forward a little bit.',
    routingAnalysis: {
      needsExecutionContext: true, needsEnvironment: false, needsRobotStatus: false,
      needsVision: false, needsAction: true, needsResponse: true, needsPersona: true,
      conversationContext: ['execution'],
    },
    selectedTask: { action: 'move', program: { steps: [{ kind: 'action', action: { type: 'move' } }] } },
    taskResult,
    execution,
    observation: obsWithTelemetry as unknown as EnvironmentObservation,
  }, {}, { purpose: 'conversation' })

  const parsedRequested = parseContext(requestedExecResult.message)
  assert.equal(parsedRequested.execution.events.filter((event: any) => event.kind === 'perception_received').length, 8,
    'requested executionContext keeps compacted/diffed trajectory ticks')
  assert.equal(requestedExecResult.message.includes('depthSpatial'), false)
  assert.equal(requestedExecResult.message.includes('joint_feedback'), false)

  const churnedExecution = {
    executionId: 'exec-walk',
    latestEventSequence: 500,
    events: [
      ...execution.events,
      ...Array.from({ length: 80 }, (_, idx) => ({
        eventId: `churn-cancel-${idx}`, executionId: 'exec-walk', sequence: 100 + idx, createdAt: 100 + idx,
        kind: 'resume_result', payload: { effectId: `exec-walk:resume:${idx}`, result: { state: 'cancelled', error: null } },
      })),
      ...Array.from({ length: 30 }, (_, idx) => ({
        eventId: `churn-deadline-${idx}`, executionId: 'exec-walk', sequence: 200 + idx, createdAt: 200 + idx,
        kind: 'work_result', payload: { effectId: `exec-walk:deadline:${idx}`, result: { state: 'completed', result: { sessionId: 'robot-1', actionId: 'act-walk' } } },
      })),
    ],
  }
  const churnedConversationResult = await environmentContextBuilderNode.execute({
    userInstruction: 'Walk forward a little bit.',
    routingAnalysis: {
      needsExecutionContext: false, needsEnvironment: false, needsRobotStatus: false,
      needsVision: false, needsAction: true, needsResponse: true, needsPersona: true,
      conversationContext: [],
    },
    selectedTask: { action: 'move', program: { steps: [{ kind: 'action', action: { type: 'move' } }] } },
    taskResult,
    execution: churnedExecution,
    observation: obsWithTelemetry as unknown as EnvironmentObservation,
  }, {}, { purpose: 'conversation' })
  assert.equal(parseContext(churnedConversationResult.message).execution.events.length, 19,
    'compactExecution strips cancelled resume_result and active-task-deadline work_result churn from long walks')

  const delegatedTask = await environmentContextBuilderNode.execute({
    userInstruction: 'Pretend to serve drinks at a busy counter.',
    routingAnalysis: {
      needsAction: true, needsResponse: true,
      taskContext: ['environment'], conversationContext: ['persona.personality'],
    },
    observation: {
      ...structuredClone(obsWithTelemetry),
      capabilities: {
        actions: ['faceExpression', 'requestMotion', 'stop', 'move', 'captureImage'],
        visual: true,
        movement: true,
        locomotion: { commands: ['walk', 'crawl', 'run', 'crab'], goalKinds: ['distance', 'relativeTurn', 'approach', 'follow', 'visual'], lateral: true },
        expressionLibrary: [
          { name: 'happy', label: 'Warm smile', group: 'Expressions', builtin: true },
          { name: 'surprised', label: 'Wide-eyed surprise', group: 'Expressions', builtin: true },
        ],
      },
      state: {
        ...structuredClone(obsWithTelemetry.state),
        gateway: {
          robots: {
            body: {
              epoch: 1, model: 'v2-12servo', profile: 'home', mode: 'active', connection_state: 'online',
              posture: 'stand', active_walk: null,
              status: {
                output_ready: true, output_armed: true, output_fault: 0, status_received_at: '2026-11-12T01:00:08Z',
                imu: { covariance: Array.from({ length: 36 }, (_, i) => i * 0.01) },
                locomotionMeasurement: finalMeasurement,
              },
            },
          },
        },
        spatialCuriosity: { headingDeg: 90, sectors: Array.from({ length: 8 }, (_, i) => ({ sector: i, visits: i })) },
        lastAudioResult: { ok: true },
        lastAudioUtterance: { durationMs: 1200 },
        recognition: {
          enabled: true, visionOperations: ['release', 'search', 'select'],
          processedFps: 0.95, freshFps: 0.95, receivedFrames: 184, queueWaitMs: 2.6,
        },
      },
    } as unknown as EnvironmentObservation,
  }, {}, { purpose: 'task', planningDelegation: true, systemPrompt: 'Task system', specialistPrompt: 'Delegate visual tasks.' })

  const specialistPayload = parseContext(delegatedTask.messages[1].content as string)
  const planningPayload = parseContext(delegatedTask.planningMessages[1].content as string)
  assert.equal(specialistPayload.currentEnvironment.state.gateway.selectedRobot.status, undefined)
  assert.deepEqual(specialistPayload.currentEnvironment.state.gateway.selectedRobot.motorOutput, {
    output_ready: true, servoPwmOutputEnabled: true, output_fault: 0, timestamp: '2026-11-12T01:00:08Z',
  })
  assert.equal(specialistPayload.currentEnvironment.state.spatialCuriosity, undefined)
  assert.equal(specialistPayload.currentEnvironment.state.freestyleMovement, undefined)
  assert.equal(specialistPayload.currentEnvironment.state.lastAudioResult, undefined)
  assert.equal(specialistPayload.currentEnvironment.state.lastAudioUtterance, undefined)
  assert.equal(specialistPayload.currentEnvironment.state.recognition.processedFps, undefined)
  assert.deepEqual(specialistPayload.currentEnvironment.state.recognition.visionOperations, ['release', 'search', 'select'])
  assert.equal(specialistPayload.currentEnvironment.state.locomotionMeasurement.position.xMetres, 0.45)
  assert.equal(specialistPayload.currentEnvironment.state.locomotionMeasurement.position.depthSpatial, undefined)
  assert.equal(specialistPayload.currentEnvironment.capabilities.locomotion.programSteps, undefined,
    'Specialist receives schema constraints via response_format rather than duplicating 8 KB of programSteps AST')
  assert.equal(planningPayload.currentEnvironment.capabilities.locomotion.programSteps, undefined,
    'Gate 1: planningMessages omit inline 13 KB programSteps AST dump')
  assert.deepEqual(specialistPayload.currentEnvironment.capabilities.expressionLibrary, [
    { name: 'happy', label: 'Warm smile' },
    { name: 'surprised', label: 'Wide-eyed surprise' },
  ])
})

test('prompt-distilled specialist mode strips static prompt and capabilityRules from 0.8B messages while preserving full planningMessages', async () => {
  const obs = {
    adapter: 'ainekio-bridge',
    environmentId: 'studio',
    sessionId: 'sess-distill',
    timestamp: '2026-11-26T20:00:00Z',
    capabilities: {
      actions: ['move', 'stop', 'requestMotion'],
      locomotion: { gaits: ['walk'], directions: ['fwd', 'stop'] },
      expressionLibrary: [{ name: 'happy', label: 'Warm smile' }],
    },
    state: {},
  } as unknown as EnvironmentObservation

  const result = await environmentContextBuilderNode.execute(
    {
      userInstruction: 'Do a happy wiggle.',
      observation: obs,
      routingAnalysis: { needsAction: true, needsResponse: true, taskContext: ['environment'], conversationContext: [] },
    },
    { currentTime: '2026-11-26T20:00:01Z', promptDistilledSpecialist: true } as any,
    { purpose: 'task', planningDelegation: true, systemPrompt: 'LONG STATIC SYSTEM PROMPT', specialistPrompt: 'Delegate visual tasks.' },
  )

  assert.equal(result.messages[0].content, 'Role: environment_task_specialist')
  const distilledPayload = parseContext(result.messages[1].content as string)
  assert.equal(distilledPayload.capabilityRules, undefined)
  assert.equal(distilledPayload.currentEnvironment.capabilities.locomotion.programSteps, undefined)
  assert.equal(distilledPayload.currentInstruction, 'Do a happy wiggle.')

  assert.match(result.planningMessages[0].content as string, /LONG STATIC SYSTEM PROMPT/)
  const fullPlanningPayload = parseContext(result.planningMessages[1].content as string)
  assert.ok(fullPlanningPayload.capabilityRules !== undefined)
  assert.equal(fullPlanningPayload.currentEnvironment.capabilities.locomotion.programSteps, undefined)
})

test('tool_loop purpose builds immutable timestamp-free messages[0], 6 compact tools, factual quiet hours, and omits programSteps', async () => {
  const v2Obs = {
    adapter: 'ainekio-gateway',
    environmentId: 'studio',
    sessionId: 'ainekio-v2',
    timestamp: '2026-11-27T21:00:00Z',
    capabilities: {
      actions: ['move', 'stop', 'requestMotion', 'captureImage', 'faceExpression'],
      locomotion: {
        gaits: ['walk', 'trot'],
        directions: ['fwd', 'back', 'left', 'right', 'stop'],
        programSteps: Array.from({ length: 20 }, (_, i) => ({ kind: `step_${i}`, detail: 'x'.repeat(200) })),
      },
      expressionLibrary: [{ name: 'happy', label: 'Warm smile' }],
    },
    state: {
      body: { authenticated: true, robotId: 'v2' },
      spatialCuriosity: { currentSector: 3, headingDeg: 135, sectors: [{ sector: 3, visits: 2, objects: ['mug'] }] },
    },
  } as unknown as EnvironmentObservation

  const t1 = await environmentContextBuilderNode.execute(
    {
      origin: 'human',
      instruction: 'Find my keys',
      triageRoute: 'multi_step_loop',
      observation: v2Obs,
      conversationHistory: [
        ...Array.from({ length: 8 }, (_, i) => ({
          role: 'system',
          content: `[Inner thought - reasoning]: thought-${i}`,
          timestamp: `2026-11-27T20:5${i}:00Z`,
          meta: { isInnerDialogue: true, originalRole: 'reasoning', dialogueSource: 'environment-mode' },
        })),
        ...Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `turn-${i}` })),
      ],
    },
    { currentTime: '2026-11-27T21:00:01Z' },
    { purpose: 'tool_loop' },
  )
  const t2 = await environmentContextBuilderNode.execute(
    {
      origin: 'human',
      instruction: 'Find my keys',
      triageRoute: 'multi_step_loop',
      observation: v2Obs,
      conversationHistory: [],
    },
    { currentTime: '2026-11-27T23:59:59Z' },
    { purpose: 'tool_loop' },
  )

  assert.equal(t1.modelRole, 'persona', 'Human tool-loop turns resolve to persona role for dynamic 9B Persona LoRA')
  assert.equal(t1.messages[0].role, 'system')
  assert.equal(t1.messages[0].content, t2.messages[0].content, 'messages[0] must be byte-identical across timestamps for KV prefix caching')
  assert.equal(String(t1.messages[0].content).includes('2026-11-27'), false, 'messages[0] must contain zero timestamps')
  assert.equal(String(t1.messages[0].content).includes('programSteps'), false)
  assert.equal(String(t1.messages.at(-1)?.content).includes('programSteps'), false)

  assert.equal(t1.tools.length, 6)
  assert.deepEqual(
    t1.tools.map((t: any) => t.function.name),
    [
      'sense_environment',
      'move_body',
      'control_posture_or_expression',
      'speak_aloud',
      'delegate_operator',
      'complete_or_park_objective',
    ],
  )
  const moveParams = t1.tools.find((t: any) => t.function.name === 'move_body').function.parameters
  assert.equal(moveParams.properties.mode.enum.includes('head_pan_tilt'), false, 'V2 without look capability omits head_pan_tilt')

  assert.equal(t1.messages.length, 12, 'system + 10 native dialogue prefix turns + 1 active turn user envelope')
  assert.deepEqual(
    t1.messages.slice(1, 11),
    Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `turn-${i}` })),
    'Tool loop emits prior dialogue turns as native KV-cacheable user/assistant prefix messages',
  )
  const userPayload = JSON.parse(String(t1.messages[11].content))
  assert.equal(userPayload.origin, 'human')
  assert.equal('recent_dialogue' in userPayload, false, 'recent_dialogue JSON field is removed in favor of native prefix turns')
  assert.equal(userPayload.recent_inner_dialogue.length, 8, 'Tool loop preserves all non-duplicate inner dialogue entries supplied by Conversation History')
  assert.equal(userPayload.recent_inner_dialogue[0].content, '[Inner thought - reasoning]: thought-0')
  assert.equal(userPayload.recent_inner_dialogue[7].content, '[Inner thought - reasoning]: thought-7')
  assert.equal(Object.keys(userPayload).at(-1), 'timestamp', 'Mutable timestamp stays at the tail of the active user envelope')
  assert.equal(typeof userPayload.quiet_hours?.active, 'boolean', 'Quiet hours is exposed factually without silent suppression')

  const longDesireDescription = 'D'.repeat(260)
  const autoTurn = await environmentContextBuilderNode.execute(
    {
      origin: 'autonomy',
      instruction: 'Explore the room',
      observation: {
        ...v2Obs,
        state: {
          ...v2Obs.state,
          gateway: { robots: { v2: { status: { vbat: 8.15, state: 'standing' } } } },
        },
      },
      memories: Array.from({ length: 5 }, (_, i) => `memory-${i}`),
      activeDesires: Array.from({ length: 7 }, (_, i) => ({
        id: `d-${i}`,
        title: `Desire ${i}`,
        status: 'active',
        description: i === 0 ? longDesireDescription : `desc-${i}`,
      })),
    },
    { currentTime: '2026-11-27T21:00:01Z' },
    { purpose: 'tool_loop' },
  )
  assert.equal(autoTurn.modelRole, 'autonomy', 'Autonomous tool-loop turns resolve to autonomy role')
  const autoPayload = JSON.parse(String(autoTurn.messages[1].content))
  assert.equal(autoPayload.recalled_memories.length, 5, 'Tool loop preserves all recalled memories supplied by upstream')
  assert.equal(autoPayload.autonomy.active_desires.length, 7, 'Tool loop preserves all active desires without 5-desire cap')
  assert.equal(autoPayload.autonomy.active_desires[0].description, longDesireDescription, 'Desire descriptions are not truncated at 200 chars')
  assert.equal(autoPayload.robot.battery_v, 8.15, 'compactRobotBaseline falls back to gateway robot status vbat when batteryVoltage input is omitted')
  assert.equal(autoPayload.robot.body_state, 'standing', 'compactRobotBaseline falls back to gateway robot status state when bodyState input is omitted')

  const distilled = await environmentContextBuilderNode.execute(
    { origin: 'human', instruction: 'Find my keys', triageRoute: 'multi_step_loop', observation: v2Obs },
    { currentTime: '2026-11-27T21:00:01Z', promptDistilledToolLoop: true } as any,
    { purpose: 'tool_loop' },
  )
  assert.equal(distilled.messages[0].content, 'Role: embodied_tool_loop_specialist')
})

test('M10 + L12 + H6: autonomy-vs-human precedence, cyclic send-text guard, and prototype-key rejection', async () => {
  const { environmentEventRequestNode } = await import('./body-event.node.js')
  const { environmentSendTextNode } = await import('./send-text.node.js')
  const { suppliedContextSource } = await import('./context-routing.js')
  const { compactRobotBaseline, describePendingToolActivity } = await import('../../environment-interface/tool-loop.js')

  // M10: stale context.userMessage must not hijack an autonomous turn with context.autonomy or robotOperatorContext.plannerDecision
  const autoWithStaleMsg = await environmentEventRequestNode.execute(
    {},
    {
      userMessage: 'Stale earlier human message',
      autonomy: true,
      robotOperatorContext: { plannerDecision: { instruction: 'Inspect corner', reason: 'Curiosity' } },
    } as any,
    {},
  )
  assert.equal(autoWithStaleMsg.origin, 'autonomy')
  assert.equal(autoWithStaleMsg.isHuman, false)
  assert.equal(autoWithStaleMsg.message, 'Inspect corner')

  // L12: cyclic input objects in environment_send_text do not cause stack overflow
  const cyclic: Record<string, unknown> = {}
  cyclic.message = cyclic
  const sendRes = await environmentSendTextNode.execute({ text: cyclic }, {}, {})
  assert.equal(sendRes.sent, false)
  assert.equal(sendRes.status, 'empty')

  // L13: describePendingToolActivity recognizes sense_environment(depth: true)
  assert.match(
    describePendingToolActivity([{
      toolCallId: 'c1',
      toolName: 'sense_environment',
      canonicalKey: 'sense_environment:{"depth":true}',
      args: { depth: true },
      kind: 'visual_read',
    }], 1),
    /Checking depth clearance/,
  )

  // H6: suppliedContextSource and compactRobotBaseline reject prototype keys
  assert.equal(suppliedContextSource({ sources: {} }, 'toString', {}), undefined)
  assert.equal(suppliedContextSource({ sources: {} }, '__proto__', {}), undefined)
  const protoObs = {
    ...observation(),
    state: { body: { robotId: 'constructor' }, gateway: { robots: {} } },
  }
  const protoBaseline = compactRobotBaseline(protoObs) as any
  assert.equal(protoBaseline.battery_v, undefined)
  assert.equal(protoBaseline.body_state, undefined)

  // Unattached physical battery monitor (`power_monitor_ready: false, vbat: 0`) must omit `battery_v`
  // rather than reporting `battery_v: 0` (which caused tool-loop to park for a drained 0V battery).
  const unattachedBatteryObs = {
    ...observation(),
    state: {
      body: { authenticated: true, robotId: 'ainekio-p4-e6ebe5', cameraReady: true, motionAvailable: true },
      robotStatus: { robot_id: 'ainekio-p4-e6ebe5', vbat: 0, power_monitor_ready: false, state: 'active' },
      gateway: {
        robots: {
          'ainekio-p4-e6ebe5': {
            status: { vbat: 0, power_monitor_ready: false, state: 'active' },
          },
        },
      },
    },
  }
  const unattachedBaseline = compactRobotBaseline(unattachedBatteryObs as any, 0, 'active') as any
  assert.equal(unattachedBaseline.battery_v, undefined, 'unready power monitor must omit battery_v even if batteryVoltage=0 is passed')
  assert.equal(unattachedBaseline.body_state, 'active')

  const attachedBatteryObs = {
    ...unattachedBatteryObs,
    state: {
      ...unattachedBatteryObs.state,
      robotStatus: { robot_id: 'ainekio-p4-e6ebe5', vbat: 7.85, power_monitor_ready: true, state: 'active' },
      gateway: {
        robots: {
          'ainekio-p4-e6ebe5': {
            status: { vbat: 7.85, power_monitor_ready: true, state: 'active' },
          },
        },
      },
    },
  }
  const attachedBaseline = compactRobotBaseline(attachedBatteryObs as any, null, 'active') as any
  assert.equal(attachedBaseline.battery_v, 7.85, 'ready power monitor reports measured vbat')
})

test('Environment Mode Stage 1/2 injects formatted persona_prompt in messages[1] and Stage 3/4 suppresses persona_prompt and activePersona', async () => {
  const { getProfilePaths } = await import('../../path-builder.js')
  const { getDefaultPersonaCore } = await import('../../identity.js')
  const { createDefaultPersonaFacetConfig } = await import('../../persona-facets.js')
  const { invalidateModelCache, migrateModelRegistry } = await import('../../model-resolver.js')
  const { DEFAULT_TOOL_LOOP_SYSTEM_PROMPT, TOOL_LOOP_SYSTEM_HEADER } = await import('../../environment-interface/tool-loop.js')

  const username = 'stage-env-owner'
  const profile = getProfilePaths(username)
  try {
    fs.mkdirSync(profile.etc, { recursive: true })
    fs.mkdirSync(profile.persona, { recursive: true })

    const persona = getDefaultPersonaCore()
    persona.identity.name = 'Ainekio'
    persona.identity.role = "Greg's familiar"
    persona.background = 'You are Ainekio, curious and grounded with dry humor.'
    persona.personality.interests = ['exploration', 'making things']
    fs.writeFileSync(path.join(profile.persona, 'core.json'), JSON.stringify(persona, null, 2))
    fs.writeFileSync(path.join(profile.persona, 'facets.json'), JSON.stringify(createDefaultPersonaFacetConfig(), null, 2))

    const writeModels = (includePersonaSummary: boolean) => {
      fs.writeFileSync(
        path.join(profile.etc, 'models.json'),
        JSON.stringify(migrateModelRegistry({
          version: '1.0.0',
          description: 'Stage fixture',
          globalSettings: { includePersonaSummary },
          defaults: { persona: 'base', autonomy: 'base', environmentActionSelector: 'base' },
          models: {
            base: {
              provider: 'llama-cpp',
              model: 'qwen3.5:9b',
              adapters: [],
              roles: ['persona', 'autonomy', 'environmentActionSelector'],
              capabilities: ['text', 'image'],
              description: 'Base 9B',
              options: { endpoint: 'http://127.0.0.1:8080', lora: [] },
            },
          },
          cognitiveModeMappings: {
            environment: { persona: 'base', autonomy: 'base', environmentActionSelector: 'base' },
          },
        } as any).registry),
      )
      invalidateModelCache()
    }

    const v2Obs = {
      ...observation(),
      capabilities: {
        actions: ['move', 'stop', 'requestMotion', 'captureImage', 'faceExpression'],
      },
      state: { body: { authenticated: true, robotId: 'v2' } },
    }

    // Stage 1/2: includePersonaSummary === true -> persona_prompt injected before companion and timestamp
    writeModels(true)
    const stage12Full = await environmentContextBuilderNode.execute(
      { origin: 'human', instruction: 'How are you doing?', triageRoute: 'simple_chat', observation: v2Obs },
      { username, cognitiveMode: 'environment', currentTime: '2026-12-08T10:00:00.000Z' },
      { purpose: 'tool_loop' },
    )
    assert.equal(stage12Full.messages[0].content, DEFAULT_TOOL_LOOP_SYSTEM_PROMPT)
    const envFull = JSON.parse(String(stage12Full.messages[1].content))
    assert.match(envFull.persona_prompt, /Name: Ainekio/)
    assert.match(envFull.persona_prompt, /Interests: exploration, making things/)
    const fullKeys = Object.keys(envFull)
    assert.ok(fullKeys.indexOf('persona_prompt') < fullKeys.indexOf('companion'))
    assert.equal(fullKeys.at(-1), 'timestamp')

    // Stage 1/2 distilled tool-loop also receives persona_prompt while messages[0] stays TOOL_LOOP_SYSTEM_HEADER
    const stage12Distilled = await environmentContextBuilderNode.execute(
      { origin: 'autonomy', instruction: 'Look around the room', observation: v2Obs },
      { username, cognitiveMode: 'environment', currentTime: '2026-12-08T10:00:01.000Z', promptDistilledToolLoop: true } as any,
      { purpose: 'tool_loop' },
    )
    assert.equal(stage12Distilled.messages[0].content, TOOL_LOOP_SYSTEM_HEADER)
    const envDistilled = JSON.parse(String(stage12Distilled.messages[1].content))
    assert.match(envDistilled.persona_prompt, /Name: Ainekio/)

    // Stage 1/2 conversation (wake-up) keeps activePersona
    const stage12Conv = await environmentContextBuilderNode.execute(
      { sourceObservation: v2Obs, observationCurrent: true, event: { kind: 'wake' }, persona },
      { username, cognitiveMode: 'environment', currentTime: '2026-12-08T10:00:02.000Z' },
      { purpose: 'conversation', systemPrompt: 'Wake up' },
    )
    assert.equal(JSON.parse(stage12Conv.message).activePersona.identity.name, 'Ainekio')

    // Stage 3/4: includePersonaSummary === false -> persona_prompt AND activePersona suppressed
    writeModels(false)
    const stage34Full = await environmentContextBuilderNode.execute(
      { origin: 'human', instruction: 'How are you doing?', triageRoute: 'simple_chat', observation: v2Obs, personaText: 'Explicit persona' },
      { username, cognitiveMode: 'environment', currentTime: '2026-12-08T10:00:03.000Z' },
      { purpose: 'tool_loop' },
    )
    assert.equal(stage34Full.messages[0].content, DEFAULT_TOOL_LOOP_SYSTEM_PROMPT)
    const envStage34 = JSON.parse(String(stage34Full.messages[1].content))
    assert.equal('persona_prompt' in envStage34, false)

    const stage34Conv = await environmentContextBuilderNode.execute(
      { sourceObservation: v2Obs, observationCurrent: true, event: { kind: 'wake' }, persona },
      { username, cognitiveMode: 'environment', currentTime: '2026-12-08T10:00:04.000Z' },
      { purpose: 'conversation', systemPrompt: 'Wake up' },
    )
    assert.equal('activePersona' in JSON.parse(stage34Conv.message), false)
  } finally {
    invalidateModelCache()
    fs.rmSync(profile.root, { recursive: true, force: true })
  }
})

test('C3-2: filters operational Agency/controller inner entries and projects factual IMU attitude and outputs_released', async () => {
  const { buildToolLoopInitialUserMessage, compactRobotBaseline } = await import('../../environment-interface/tool-loop.js')

  const imuObs = {
    ...observation(),
    state: {
      body: { authenticated: true, robotId: 'ainekio-p4', cameraReady: true, motionAvailable: true },
      gateway: {
        robots: {
          'ainekio-p4': {
            status: {
              state: 'standing',
              outputs_released: true,
              imu: { roll_deg: 1.24, pitch_deg: -3.66 },
            },
          },
        },
      },
      locomotionMeasurement: {
        yaw: { available: true, degrees: 42.34, robotId: 'ainekio-p4' },
      },
    },
  } as unknown as EnvironmentObservation

  const result = await environmentContextBuilderNode.execute(
    {
      origin: 'human',
      instruction: 'What did your IMU report?',
      triageRoute: 'simple_chat',
      observation: imuObs,
      conversationHistory: [
        {
          role: 'system',
          content: '[Inner thought - inner]: Desire Agent reviewed 5 new evidence items: no new desires. Pending work is tracked by Agency; only an approved plan may execute.',
          timestamp: '2026-12-08T10:00:00Z',
          meta: { isInnerDialogue: true, originalRole: 'inner', dialogueSource: 'agency-system', agency: true },
        },
        {
          role: 'system',
          content: '[Inner thought - inner]: Full Auto curiosity wakeup: inspect the desk corner',
          timestamp: '2026-12-08T10:01:00Z',
          meta: { isInnerDialogue: true, originalRole: 'inner', dialogueSource: 'robot-autonomy-controller' },
        },
        {
          role: 'system',
          content: '[Inner thought - inner]: Nurture and evaluate desire "Help Greg organize" against current context.',
          timestamp: '2026-12-08T10:02:00Z',
          meta: { isInnerDialogue: true, originalRole: 'inner' },
        },
        {
          role: 'system',
          content: '[Inner thought - reflection]: The afternoon light across the bench feels calm today.',
          timestamp: '2026-12-08T10:03:00Z',
          meta: { isInnerDialogue: true, originalRole: 'reflection', dialogueSource: 'reflector' },
        },
      ],
    },
    { currentTime: '2026-12-08T10:04:00Z' },
    { purpose: 'tool_loop' },
  )

  const payload = JSON.parse(String(result.messages[1].content))
  assert.equal(payload.recent_inner_dialogue.length, 1)
  assert.match(payload.recent_inner_dialogue[0].content, /afternoon light across the bench/)
  assert.equal(result.context.recentInnerDialogueCount, 1)
  assert.deepEqual(payload.robot.imu, { roll_deg: 1.2, pitch_deg: -3.7, yaw_deg: 42.3 })
  assert.equal(payload.robot.outputs_released, true)

  // Direct buildToolLoopInitialUserMessage also filters operational entries and deduplicates foreground_mind summaries
  const directPayload = JSON.parse(buildToolLoopInitialUserMessage({
    origin: 'human',
    request: 'Status check',
    observation: imuObs,
    companionContext: {
      foreground_mind: {
        recentOvernightDream: 'Dreamed of silver lanterns drifting across a quiet canal...',
      },
    },
    recentInnerDialogue: [
      { content: 'Desire Agent reviewed 3 new evidence items: unchanged.' },
      { content: 'Tagged controller note', meta: { agentId: 'robot-autonomy-controller' } },
      { content: 'Source-tagged agency note', source: 'agency-system' },
      { type: 'dream', content: 'Dreamed of silver lanterns drifting across a quiet canal at dawn.', source: 'dreamer' },
      { type: 'dream', content: 'Dreamed of rain on copper roofs.', source: 'dreamer' },
    ],
    timestamp: '2026-12-08T10:05:00Z',
  }))
  assert.equal(directPayload.recent_inner_dialogue.length, 1, 'foreground_mind duplicate dream is deduplicated from recent_inner_dialogue')
  assert.equal(directPayload.recent_inner_dialogue[0].content, 'Dreamed of rain on copper roofs.')

  // Unavailable yaw does not invent yaw_deg, and absence of imu/outputs_released omits both keys
  const plainBaseline = compactRobotBaseline({
    ...observation(),
    state: {
      body: { authenticated: true, robotId: 'ainekio-p4' },
      gateway: { robots: { 'ainekio-p4': { status: { state: 'idle', outputs_released: false } } } },
      locomotionMeasurement: { yaw: { available: false, degrees: 99.9, reason: 'stale' } },
    },
  } as unknown as EnvironmentObservation) as any
  assert.equal(plainBaseline.imu, undefined)
  assert.equal(plainBaseline.outputs_released, undefined)
})

test('C14-W2: tool_loop disambiguates human speaker from robot self-name without altering system prompt', async () => {
  const { getProfilePaths } = await import('../../path-builder.js')
  const { getDefaultPersonaCore } = await import('../../identity.js')
  const { DEFAULT_TOOL_LOOP_SYSTEM_PROMPT } = await import('../../environment-interface/tool-loop.js')
  const { resolveToolLoopHumanSpeaker } = await import('./context-builder.node.js')

  const persona = getDefaultPersonaCore()
  persona.identity.name = 'Ainekio'

  const baseObs = {
    ...observation(),
    capabilities: { actions: ['move', 'stop', 'requestMotion', 'captureImage', 'faceExpression'] },
    state: { body: { authenticated: true, robotId: 'ainekio-p4-e6ebe5' } },
  } as unknown as EnvironmentObservation

  // 1. Profile username matching robot persona name ("Ainekio" == "Ainekio", case-insensitive) falls back to "user"
  const sameNameTurn = await environmentContextBuilderNode.execute(
    { origin: 'human', instruction: 'Can you turn right and show me a curious face?', triageRoute: 'multi_step_loop', observation: baseObs, persona },
    { username: 'Ainekio', currentTime: '2026-12-10T10:00:00Z' },
    { purpose: 'tool_loop' },
  )
  assert.equal(sameNameTurn.messages[0].content, DEFAULT_TOOL_LOOP_SYSTEM_PROMPT)
  assert.equal(JSON.parse(String(sameNameTurn.messages[1].content)).speaker, 'user')

  // Case-insensitive match with core.json on disk (no inputs.persona passed)
  const profile = getProfilePaths('ainekio')
  try {
    fs.mkdirSync(profile.persona, { recursive: true })
    fs.writeFileSync(path.join(profile.persona, 'core.json'), JSON.stringify(persona, null, 2))
    const loadedFromCore = await environmentContextBuilderNode.execute(
      { origin: 'human', instruction: 'Hello there', triageRoute: 'simple_chat', observation: baseObs },
      { username: 'ainekio', currentTime: '2026-12-10T10:00:01Z' },
      { purpose: 'tool_loop' },
    )
    assert.equal(JSON.parse(String(loadedFromCore.messages[1].content)).speaker, 'user')
  } finally {
    fs.rmSync(profile.root, { recursive: true, force: true })
  }

  // 2. Single enrolled recognized person identity in perception.objects attributes speaker to that person (both matched:true and state:face_match)
  const obsMatchedBool = {
    ...baseObs,
    text: [{ id: 't1', source: 'player', text: 'Hey', timestamp: '2026-12-10T10:00:02Z', senderName: 'robot microphone' }],
    state: {
      ...baseObs.state,
      perception: {
        objects: [
          { label: 'person', identity: { matched: true, name: 'Greg' } },
        ],
      },
    },
  } as unknown as EnvironmentObservation
  const matchedBoolTurn = await environmentContextBuilderNode.execute(
    { origin: 'human', instruction: 'Hey', triageRoute: 'simple_chat', observation: obsMatchedBool, persona },
    { username: 'Ainekio', currentTime: '2026-12-10T10:00:02Z' },
    { purpose: 'tool_loop' },
  )
  assert.equal(JSON.parse(String(matchedBoolTurn.messages[1].content)).speaker, 'Greg')

  const obsFaceMatch = {
    ...baseObs,
    state: {
      ...baseObs.state,
      perception: {
        objects: [
          { label: 'person', identity: { trackId: 'trk-1', state: 'face_match', personId: 'p-greg', name: 'Greg', faceAgeMs: 40, similarity: 0.91 } },
        ],
      },
    },
  } as unknown as EnvironmentObservation
  assert.equal(resolveToolLoopHumanSpeaker({ owner: 'Ainekio', personaName: 'Ainekio', observation: obsFaceMatch }), 'Greg')

  // 3. Multiple matched persons are ambiguous -> fall back to distinct owner or 'user'
  const obsTwoPeople = {
    ...baseObs,
    state: {
      ...baseObs.state,
      perception: {
        objects: [
          { label: 'person', identity: { matched: true, name: 'Greg' } },
          { label: 'person', identity: { matched: true, name: 'Alice' } },
        ],
      },
    },
  } as unknown as EnvironmentObservation
  assert.equal(resolveToolLoopHumanSpeaker({ owner: 'Ainekio', personaName: 'Ainekio', observation: obsTwoPeople }), 'user')
  assert.equal(resolveToolLoopHumanSpeaker({ owner: 'greggles', personaName: 'Ainekio', observation: obsTwoPeople }), 'greggles')

  // 4. observation.text senderName: real person name wins, generic device strings and personaName are ignored
  const obsNamedSender = {
    ...baseObs,
    text: [{ id: 't2', source: 'player', text: 'Hi', timestamp: '2026-12-10T10:00:03Z', senderName: 'Alice' }],
  } as unknown as EnvironmentObservation
  assert.equal(resolveToolLoopHumanSpeaker({ owner: 'Ainekio', personaName: 'Ainekio', observation: obsNamedSender }), 'Alice')

  for (const generic of ['robot microphone', 'player', 'microphone', 'Ainekio']) {
    const obsGenericSender = {
      ...baseObs,
      text: [{ id: 't3', source: 'player', text: 'Hi', timestamp: '2026-12-10T10:00:04Z', senderName: generic }],
    } as unknown as EnvironmentObservation
    assert.equal(resolveToolLoopHumanSpeaker({ owner: 'Ainekio', personaName: 'Ainekio', observation: obsGenericSender }), 'user', `senderName="${generic}" must fall back to "user"`)
  }

  // 5. Distinct profile owner not matching personaName is preserved
  const distinctOwnerTurn = await environmentContextBuilderNode.execute(
    { origin: 'human', instruction: 'How are you?', triageRoute: 'simple_chat', observation: baseObs, persona },
    { username: 'greggles', currentTime: '2026-12-10T10:00:05Z' },
    { purpose: 'tool_loop' },
  )
  assert.equal(JSON.parse(String(distinctOwnerTurn.messages[1].content)).speaker, 'greggles')
})

test('C16: tool_loop retains persona.identity.humanName in messages[1].companion.human_name across Stages 3-4 while keeping speaker="user" when unmatched', async () => {
  const { getProfilePaths } = await import('../../path-builder.js')
  const { getDefaultPersonaCore } = await import('../../identity.js')
  const { createDefaultPersonaFacetConfig } = await import('../../persona-facets.js')
  const { invalidateModelCache, migrateModelRegistry } = await import('../../model-resolver.js')
  const { DEFAULT_TOOL_LOOP_SYSTEM_PROMPT } = await import('../../environment-interface/tool-loop.js')

  const username = 'Ainekio'
  const profile = getProfilePaths(username)
  try {
    fs.mkdirSync(profile.etc, { recursive: true })
    fs.mkdirSync(profile.persona, { recursive: true })

    const persona = getDefaultPersonaCore()
    persona.identity.name = 'Ainekio'
    ;(persona.identity as Record<string, unknown>).humanName = 'Greg'
    persona.identity.role = "Greg's companion"
    fs.writeFileSync(path.join(profile.persona, 'core.json'), JSON.stringify(persona, null, 2))
    fs.writeFileSync(path.join(profile.persona, 'facets.json'), JSON.stringify(createDefaultPersonaFacetConfig(), null, 2))
    fs.writeFileSync(
      path.join(profile.etc, 'models.json'),
      JSON.stringify(migrateModelRegistry({
        version: '1.0.0',
        description: 'Stage 3-4 fixture',
        globalSettings: { includePersonaSummary: false },
        defaults: { persona: 'base', autonomy: 'base', environmentActionSelector: 'base' },
        models: {
          base: {
            provider: 'llama-cpp',
            model: 'qwen3.5:9b',
            adapters: [],
            roles: ['persona', 'autonomy', 'environmentActionSelector'],
            capabilities: ['text', 'image'],
            description: 'Base 9B',
            options: { endpoint: 'http://127.0.0.1:8080', lora: [] },
          },
        },
        cognitiveModeMappings: {
          environment: { persona: 'base', autonomy: 'base', environmentActionSelector: 'base' },
        },
      } as any).registry),
    )
    invalidateModelCache()

    const baseObs = {
      ...observation(),
      capabilities: { actions: ['move', 'stop', 'requestMotion', 'captureImage', 'faceExpression'] },
      state: { body: { authenticated: true, robotId: 'ainekio-p4-e6ebe5' } },
    } as unknown as EnvironmentObservation

    const res = await environmentContextBuilderNode.execute(
      { origin: 'human', instruction: 'Hey there', triageRoute: 'simple_chat', observation: baseObs },
      { username, cognitiveMode: 'environment', currentTime: '2026-12-13T16:30:00Z' },
      { purpose: 'tool_loop' },
    )
    assert.equal(res.messages[0].content, DEFAULT_TOOL_LOOP_SYSTEM_PROMPT)
    const payload = JSON.parse(String(res.messages[1].content))
    assert.equal('persona_prompt' in payload, false, 'Stage 3-4 suppresses persona_prompt')
    assert.equal(payload.speaker, 'Greg', 'Resolves configured companion human_name when profile owner matches personaName')
    assert.equal(payload.companion?.persona_name, 'Ainekio')
    assert.equal(payload.companion?.human_name, 'Greg')
  } finally {
    invalidateModelCache()
    fs.rmSync(profile.root, { recursive: true, force: true })
  }
})

test('C17-W3: unified body_event turns produce factual messages, enable thinking, and attach fresh inline visuals when image-capable', async () => {
  const { getProfilePaths } = await import('../../path-builder.js')
  const { invalidateModelCache, migrateModelRegistry } = await import('../../model-resolver.js')
  const { environmentEventRequestNode } = await import('./body-event.node.js')

  // 1. Factual non-scripted messages from environmentEventRequestNode
  const wakeOut = await environmentEventRequestNode.execute(
    {},
    {
      environmentObservation: {
        ...observation(),
        state: { bodyEvent: { name: 'body_event', event_id: 'wake-1', data: { kind: 'wake', reason: 'boot' } } },
      },
    },
    {},
  )
  assert.equal(wakeOut.origin, 'body_event')
  assert.equal(
    wakeOut.message,
    'Body startup wake event received. Review live scene, recent conversation/inner context, and body state; stay quietly watchful if alone or respond naturally with continuity if someone is present.',
  )
  assert.deepEqual(wakeOut.responseMetadata, {
    source: 'autonomy',
    dialogueSource: 'body-event',
    tags: ['body-event', 'wake'],
  })

  for (const kind of ['tipped', 'rapid_movement', 'servo_stall'] as const) {
    const out = await environmentEventRequestNode.execute(
      {},
      {
        environmentObservation: {
          ...observation(),
          state: { bodyEvent: { name: 'body_event', event_id: `${kind}-1`, data: { kind } } },
        },
      },
      {},
    )
    assert.equal(out.origin, 'body_event')
    assert.equal(
      out.message,
      `Physical body event received (${kind}). Consider any interrupted activity, inspect surroundings if needed, and react or adapt naturally in context.`,
    )
  }

  const customOut = await environmentEventRequestNode.execute(
    {},
    {
      bodyEventDecision: {
        instruction: 'Explicit caller instruction',
        reason: 'fixture',
        event: { name: 'body_event', data: { kind: 'tipped' } },
      },
    },
    {},
  )
  assert.equal(customOut.message, 'Explicit caller instruction')

  // 2. tool_loop enables thinking on body_event and attaches inline observation visual only when model supports images
  const username = 'c17-body-event-vision'
  const profile = getProfilePaths(username)
  const writeProfileModels = (capabilities: string[]) => {
    fs.mkdirSync(profile.etc, { recursive: true })
    fs.writeFileSync(
      path.join(profile.etc, 'models.json'),
      JSON.stringify(migrateModelRegistry({
        version: '1.0.0',
        description: 'C17 body-event fixture',
        globalSettings: { includePersonaSummary: false },
        defaults: { persona: 'base', autonomy: 'base', environmentActionSelector: 'base' },
        models: {
          base: {
            provider: 'llama-cpp',
            model: 'qwen3.5:9b',
            adapters: [],
            roles: ['persona', 'autonomy', 'environmentActionSelector'],
            capabilities,
            description: 'Fixture model',
            options: { endpoint: 'http://127.0.0.1:8080', lora: [] },
          },
        },
        cognitiveModeMappings: {
          environment: { persona: 'base', autonomy: 'base', environmentActionSelector: 'base' },
        },
      } as any).registry),
    )
    invalidateModelCache()
  }

  try {
    writeProfileModels(['text', 'image'])
    const wakeFrame: EnvironmentVisualFrame = {
      id: 'wake-frame-1',
      timestamp: '2026-12-14T10:00:00Z',
      mimeType: 'image/jpeg',
      dataUrl: TEST_JPEG,
    }
    const wakeObsWithVisual = {
      ...observation(),
      visual: wakeFrame,
      state: {
        body: { authenticated: true, robotId: 'ainekio-p4' },
        bodyEvent: { name: 'body_event', event_id: 'wake-vis-1', data: { kind: 'wake', reason: 'boot' } },
      },
    } as unknown as EnvironmentObservation

    const recordedFrames: EnvironmentVisualFrame[] = []
    const withVision = await environmentContextBuilderNode.execute(
      {
        origin: 'body_event',
        instruction: wakeOut.message,
        observation: wakeObsWithVisual,
        event: wakeObsWithVisual.state?.bodyEvent,
      },
      {
        username,
        cognitiveMode: 'environment',
        currentTime: '2026-12-14T10:00:01Z',
        graphExecution: {
          task: () => null,
          recordFrames: (frames: EnvironmentVisualFrame[]) => { recordedFrames.push(...frames) },
        } as any,
      },
      { purpose: 'tool_loop' },
    )
    assert.equal(withVision.enableThinking, true, 'body_event turns run with uniform enableThinking=true, reasoningEffort=low to preserve token-0 KV cache')
    assert.equal(withVision.reasoningEffort, 'low')
    assert.equal(withVision.supportsImages, true)
    assert.equal(Array.isArray(withVision.loopMessages[1].content), true, 'inline wake image must be attached as multimodal parts')
    const parts = withVision.loopMessages[1].content as Array<Record<string, any>>
    assert.equal(parts.length, 2)
    assert.equal(parts[0].type, 'image_url')
    assert.equal(parts[0].image_url.url, TEST_JPEG)
    assert.equal(parts[1].type, 'text')
    const parsedPayload = JSON.parse(parts[1].text)
    assert.equal(parsedPayload.origin, 'body_event')
    assert.equal(parsedPayload.body_event?.data?.kind, 'wake')
    assert.equal(recordedFrames.length, 1)
    assert.equal(recordedFrames[0].id, 'wake-frame-1')

    // observation.visuals[0] PNG fallback works identically
    const pngDataUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const visualsOnlyObs = {
      ...observation(),
      visual: undefined,
      visuals: [{ id: 'wake-png-1', timestamp: '2026-12-14T10:00:02Z', mimeType: 'image/png', dataUrl: pngDataUrl }],
      state: {
        bodyEvent: { name: 'body_event', event_id: 'wake-vis-2', data: { kind: 'rapid_movement' } },
      },
    } as unknown as EnvironmentObservation
    const withPng = await environmentContextBuilderNode.execute(
      { origin: 'body_event', instruction: 'Physical event', observation: visualsOnlyObs },
      { username, cognitiveMode: 'environment', currentTime: '2026-12-14T10:00:02Z' },
      { purpose: 'tool_loop' },
    )
    assert.equal(withPng.enableThinking, true)
    assert.equal(withPng.reasoningEffort, 'low')
    assert.equal(Array.isArray(withPng.loopMessages[1].content), true)
    assert.equal((withPng.loopMessages[1].content as any[])[0].image_url.url, pngDataUrl)

    // Without inline visual -> plain string content
    const noVisualObs = {
      ...observation(),
      visual: undefined,
      visuals: undefined,
      state: { bodyEvent: { name: 'body_event', event_id: 'stall-1', data: { kind: 'servo_stall' } } },
    } as unknown as EnvironmentObservation
    const withoutVisual = await environmentContextBuilderNode.execute(
      { origin: 'body_event', instruction: 'Physical event', observation: noVisualObs },
      { username, cognitiveMode: 'environment', currentTime: '2026-12-14T10:00:03Z' },
      { purpose: 'tool_loop' },
    )
    assert.equal(withoutVisual.enableThinking, true)
    assert.equal(withoutVisual.reasoningEffort, 'low')
    assert.equal(typeof withoutVisual.loopMessages[1].content, 'string')

    // Text-only model (supportsImages === false) -> falls back cleanly to plain string even when visual is present
    writeProfileModels(['text'])
    const textOnly = await environmentContextBuilderNode.execute(
      { origin: 'body_event', instruction: wakeOut.message, observation: wakeObsWithVisual },
      { username, cognitiveMode: 'environment', currentTime: '2026-12-14T10:00:04Z' },
      { purpose: 'tool_loop' },
    )
    assert.equal(textOnly.enableThinking, true)
    assert.equal(textOnly.reasoningEffort, 'low')
    assert.equal(textOnly.supportsImages, false)
    assert.equal(typeof textOnly.loopMessages[1].content, 'string')

    // Autonomy turn -> enables bounded thinking with reasoningEffort='low'
    const autonomyOut = await environmentContextBuilderNode.execute(
      { origin: 'autonomy', instruction: 'Explore nearby sector', observation: noVisualObs },
      { username, cognitiveMode: 'environment', currentTime: '2026-12-14T10:00:05Z' },
      { purpose: 'tool_loop' },
    )
    assert.equal(autonomyOut.enableThinking, true)
    assert.equal(autonomyOut.reasoningEffort, 'low')
    assert.equal(autonomyOut.context.reasoningEffort, 'low')
  } finally {
    invalidateModelCache()
    fs.rmSync(profile.root, { recursive: true, force: true })
  }
})

test('tool_loop envelope preserves multiplayer room speaker, channel, and robot_id factually', async () => {
  const obsRoom = {
    ...observation(),
    text: [{
      id: 'room-1',
      source: 'player',
      text: 'im the orange robot dog!',
      timestamp: '2026-12-15T20:06:00Z',
      senderName: 'Operator - V3',
      channel: 'multiplayer-room',
    }],
    state: {
      adapterConnected: true,
      body: { authenticated: true, robotId: 'ainekio-v2-sim', cameraReady: true, motionAvailable: true },
    },
  } as unknown as EnvironmentObservation
  const built = await environmentContextBuilderNode.execute(
    { origin: 'human', instruction: 'im the orange robot dog!', observation: obsRoom },
    { username: 'Ainekio', cognitiveMode: 'environment', currentTime: '2026-12-15T20:06:01Z' },
    { purpose: 'tool_loop' },
  )
  const envelope = JSON.parse(String(built.loopMessages[1].content))
  assert.equal(envelope.speaker, 'Operator - V3')
  assert.equal(envelope.channel, 'multiplayer-room')
  assert.equal(envelope.robot?.robot_id, 'ainekio-v2-sim')
})

test('tool_loop reports camera_offline perception attribution and maintains alternating user/assistant dialogue prefix', async () => {
  const { buildToolLoopDialoguePrefixMessages } = await import('../../environment-interface/tool-loop.js')
  const offlineObs = {
    ...observation(),
    state: {
      adapterConnected: true,
      body: { authenticated: true, robotId: 'ainekio-p4-e6ebe5', cameraReady: false, motionAvailable: true },
    },
  } as unknown as EnvironmentObservation
  const built = await environmentContextBuilderNode.execute(
    {
      origin: 'human',
      instruction: 'Are you alive?',
      observation: offlineObs,
      conversationHistory: [
        { role: 'assistant', content: 'Leading orphan assistant reply', timestamp: '2026-12-20T00:50:00Z' },
        { role: 'user', content: 'First prompt', timestamp: '2026-12-20T00:51:00Z' },
        { role: 'user', content: 'Follow-up prompt before reply', timestamp: '2026-12-20T00:51:05Z' },
        { role: 'assistant', content: 'Combined reply part 1', timestamp: '2026-12-20T00:51:10Z' },
        { role: 'assistant', content: 'Combined reply part 2', timestamp: '2026-12-20T00:51:12Z' },
      ],
    },
    { username: 'Ainekio', cognitiveMode: 'environment', currentTime: '2026-12-20T00:53:00Z' },
    { purpose: 'tool_loop' },
  )
  const roles = built.loopMessages.map((m: { role: string }) => m.role)
  assert.deepEqual(roles, ['system', 'user', 'assistant', 'user'], 'Dialogue prefix must coalesce consecutive same-role entries before final user envelope')
  const finalEnvelope = JSON.parse(String(built.loopMessages.at(-1)!.content))
  assert.deepEqual(finalEnvelope.robot?.perception, { available: false, reason: 'camera_offline' })

  const directPrefix = buildToolLoopDialoguePrefixMessages([
    { role: 'user', content: 'A' },
    { role: 'user', content: 'B' },
    { role: 'assistant', content: 'C' },
  ] as any)
  assert.deepEqual(directPrefix, [
    { role: 'user', content: 'A\n\nB' },
    { role: 'assistant', content: 'C' },
  ])
})

test('tool_loop ignores generic Body Control "Operator" senderName and excludes unsolicited autonomous monologues from synthetic dialogue prefixes', async () => {
  const { resolveToolLoopHumanSpeaker } = await import('./context-tool-loop-companion.js')
  const voiceObs = {
    ...observation(),
    text: [{
      id: 'voice-1',
      source: 'player',
      text: 'hello',
      timestamp: '2026-12-21T04:02:44Z',
      senderName: 'Operator',
      channel: 'body-control',
    }],
    state: {
      adapterConnected: true,
      body: { authenticated: true, robotId: 'ainekio-p4-e6ebe5', cameraReady: true, motionAvailable: true },
    },
  } as unknown as EnvironmentObservation

  const resolvedToHumanName = resolveToolLoopHumanSpeaker({
    owner: 'Ainekio',
    personaName: 'Ainekio',
    companionContext: { persona_name: 'Ainekio', human_name: 'Greg' },
    observation: voiceObs,
  })
  assert.equal(resolvedToHumanName, 'Greg', 'Generic "Operator" senderName must fall back to configured human_name')

  const resolvedToUserFallback = resolveToolLoopHumanSpeaker({
    owner: 'Ainekio',
    personaName: 'Ainekio',
    companionContext: { persona_name: 'Ainekio' },
    observation: voiceObs,
  })
  assert.equal(resolvedToUserFallback, 'user', 'Generic "Operator" senderName without human_name must fall back to "user"')

  const built = await environmentContextBuilderNode.execute(
    {
      origin: 'human',
      instruction: 'please wander around pretending you are a cat and make meowing noises',
      observation: voiceObs,
      conversationHistory: [
        {
          role: 'user',
          content: 'please wander around the room pretending you are a cat',
          timestamp: 1797826350541,
        },
        {
          role: 'assistant',
          content: 'I see someone standing near an open doorway in the room ahead.',
          timestamp: 1797826356065,
          meta: { origin: 'human' },
        },
        {
          role: 'assistant',
          content: 'Curious how deep the night room goes past that doorway — turning over toward sectors 4→5→3.',
          timestamp: 1797826405184,
          meta: { source: 'autonomy', dialogueSource: 'robot-autonomy-controller' },
        },
        {
          role: 'assistant',
          content: 'I have been still for 276 seconds and want to explore around my room.',
          timestamp: 1797826476930,
          meta: { source: 'autonomy', dialogueSource: 'robot-autonomy-controller' },
        },
      ],
    },
    { username: 'Ainekio', cognitiveMode: 'environment', currentTime: '2026-12-21T04:16:34Z' },
    { purpose: 'tool_loop' },
  )

  const dialoguePrefix = built.loopMessages.slice(1, -1)
  assert.deepEqual(dialoguePrefix, [
    { role: 'user', content: 'please wander around the room pretending you are a cat' },
    { role: 'assistant', content: 'I see someone standing near an open doorway in the room ahead.' },
  ], 'Autonomous monologues must never merge into synthetic multi-paragraph replies to prior human turns')
})
