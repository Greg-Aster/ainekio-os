import { projectRobotStatusContext } from '../../robot-status.js'
import { parseContext } from '../../context-serialization.js'
import { executionEventContext } from '../../durable-execution/execution-context-helpers.js'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import type { EnvironmentObservation, EnvironmentVisualFrame } from '../../environment-interface/index.js'
import { environmentContextBuilderNode } from './context-builder.node.js'
import { environmentImageInputNode } from './image-input.node.js'
import { buildEnvironmentSelectorEnvelope, buildEnvironmentSelectorJsonSchema } from '../../environment-interface/task-selection.js'
import { getNodeSchema } from '../index.js'
import { validateSvelteFlowGraph } from '../../cognitive-graph-schema.js'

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
  assert.equal(String(t1.messages[1].content).includes('programSteps'), false)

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

  const userPayload = JSON.parse(String(t1.messages[1].content))
  assert.equal(userPayload.origin, 'human')
  assert.equal(userPayload.recent_dialogue.length, 10, 'Tool loop preserves all dialogue turns supplied by Conversation History without silent truncation')
  assert.equal(userPayload.recent_inner_dialogue.length, 8, 'Tool loop preserves all inner dialogue entries supplied by Conversation History without silent truncation')
  assert.equal(userPayload.recent_inner_dialogue[0].content, '[Inner thought - reasoning]: thought-0')
  assert.equal(userPayload.recent_inner_dialogue[7].content, '[Inner thought - reasoning]: thought-7')
  assert.equal(Object.keys(userPayload).at(-1), 'timestamp', 'Mutable timestamp stays at the tail of messages[1]')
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
