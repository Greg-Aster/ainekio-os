import assert from 'node:assert/strict'
import test from 'node:test'
import { buildEnvironmentSelectorJsonSchema, validateEnvironmentSelectorOutput } from '../../environment-interface/task-selection.js'
import { environmentActionParserNode } from './action-parser.node.js'
import { prepareEnvironmentCommand } from '../../environment-interface/store.js'

const description = 'Raise the right front leg, hold it beside the body, then lower it slowly.'
const selection = { response: '', taskDecision: { outcome: 'act', objective: description,
  completionCriteria: 'The requested movement finishes.', reason: 'The requested movement.',
  continuationPolicy: 'none', requiredCompletionBasis: 'action_result' }, program: { steps: [
  { kind: 'action', action: { type: 'requestMotion', description } },
] } }
const observation = { sessionId: 'p4', environmentId: 'ainekio', timestamp: new Date().toISOString(),
  capabilities: { actions: ['requestMotion', 'stop'] } }

test('the model can select an unrestricted movement description without a named-motion or joint planner', async () => {
  const schema = buildEnvironmentSelectorJsonSchema({ actions: observation.capabilities.actions })
  assert.equal(JSON.stringify(schema).includes('generatedMotion'), false)
  assert.equal(JSON.stringify(schema).includes('robotMotionPlan'), false)
  assert.equal(JSON.stringify(schema).includes('requestMotion'), true)
  const output = validateEnvironmentSelectorOutput(JSON.stringify(selection), 'p4')
  assert.deepEqual(output.errors, [])
  assert.equal(output.value?.program?.steps[0].kind, 'action')
  const parsed = await environmentActionParserNode.execute({ response: JSON.stringify(selection), observation,
    routingAnalysis: { needsAction: true }, sessionId: 'p4' }, {}, {})
  assert.equal(parsed.valid, true)
  assert.equal(parsed.program.steps[0].action.description, description)
  assert.equal(parsed.program.steps[0].action.sessionId, 'p4')
  const work = prepareEnvironmentCommand(parsed.program.steps[0].action, { sessionId: 'p4' })
  assert.equal(work.input.type, 'requestMotion')
  assert.equal(work.input.description, description)
  assert.equal('frames' in work.input, false)
  assert.equal('endPose' in work.input, false)
})

test('the retired joint-plan action is absent from command admission', () => {
  assert.throws(() => prepareEnvironmentCommand(JSON.parse(JSON.stringify({
    type: 'robotMotionPlan', sessionId: 'p4',
    frames: [{ durationMs: 300, targets: ['R1', 'R2', 'L1', 'L2', 'R4', 'R3', 'L3', 'L4']
      .map(joint => ({ joint, degrees: 90 })) }], endPose: 'hold',
  }))), /Invalid environment action type/)
})

test('motion descriptions use the advertised action contract and require their actual payload', async () => {
  const unavailable = await environmentActionParserNode.execute({ response: JSON.stringify(selection),
    observation: { ...observation, capabilities: { actions: ['stop'] } }, sessionId: 'p4' }, {}, {})
  assert.equal(unavailable.valid, false)
  assert.equal(unavailable.actionAdmission.reason, 'action_capability_unavailable')
  for (const action of [{ type: 'requestMotion' }, { type: 'requestMotion', description: '' },
    { type: 'requestMotion', description, command: 'wave' }]) {
    const parsed = validateEnvironmentSelectorOutput(JSON.stringify({ response: '', taskDecision: selection.taskDecision,
      program: { steps: [{ kind: 'action', action }] } }), 'p4')
    assert.ok(parsed.errors.length)
  }
})

test('prepareEnvironmentCommand admits structured EnvironmentMotionIntent and synthesizes deterministic description', () => {
  const work = prepareEnvironmentCommand(
    { type: 'requestMotion', intent: { preset: 'nod', yaw_deg: -14, cycles: 2 } },
    { sessionId: 'p4' },
  )
  assert.equal(work.input.type, 'requestMotion')
  assert.equal(work.input.description, 'nod (yaw=-14.0, cycles=2)')
  assert.deepEqual(work.input.intent, { preset: 'nod', yaw_deg: -14, cycles: 2 })

  assert.throws(
    () => prepareEnvironmentCommand({ type: 'requestMotion', intent: { preset: 'backflip' as any } }, { sessionId: 'p4' }),
    /Unsupported motion intent preset/,
  )
  assert.throws(
    () => prepareEnvironmentCommand({ type: 'requestMotion', intent: { cycles: 2 } }, { sessionId: 'p4' }),
    /requires a preset or attitude offset/,
  )
  assert.throws(
    () => prepareEnvironmentCommand({ type: 'stop', intent: { preset: 'stand' } }, { sessionId: 'p4' }),
    /only valid for requestMotion/,
  )

  const dslOnly = prepareEnvironmentCommand(
    { type: 'requestMotion', dsl: 'face happy; knead fl+fr z=26 n=3 hz=1.8; hold 0.4' },
    { sessionId: 'p4' },
  )
  assert.equal(dslOnly.input.type, 'requestMotion')
  assert.equal(dslOnly.input.dsl, 'face happy; knead fl+fr z=26 n=3 hz=1.8; hold 0.4')
  assert.equal(dslOnly.input.description, 'dsl: face happy; knead fl+fr z=26 n=3 hz=1.8; hold 0.4')
  assert.equal('intent' in dslOnly.input, false)

  const dslWithDescription = prepareEnvironmentCommand(
    {
      type: 'requestMotion',
      description: 'Knead biscuits happily',
      dsl: 'face happy\nknead amp=18 n=3 hz=1.6\nhold 0.4',
    },
    { sessionId: 'p4' },
  )
  assert.equal(dslWithDescription.input.dsl, 'face happy\nknead amp=18 n=3 hz=1.6\nhold 0.4')
  assert.equal(dslWithDescription.input.description, 'Knead biscuits happily')

  assert.throws(
    () => prepareEnvironmentCommand({ type: 'stop', dsl: 'face stand' }, { sessionId: 'p4' }),
    /only valid for requestMotion/,
  )
})

test('compactRobotBaseline projects factual robot.stance from joint_feedback and omits it when absent', async () => {
  const { buildToolLoopInitialUserMessage } = await import('../../environment-interface/tool-loop.js')
  const makeEnvelope = (imu?: Record<string, unknown>, outputsReleased = false) =>
    JSON.parse(
      buildToolLoopInitialUserMessage({
        origin: 'human',
        speaker: 'Owner',
        request: 'Hi',
        observation: {
          sessionId: 'p4',
          environmentId: 'ainekio',
          adapter: 'ainekio-gateway',
          timestamp: '2026-12-20T12:00:00Z',
          capabilities: { actions: ['requestMotion', 'move', 'stop'] },
          state: {
            adapterConnected: true,
            body: { authenticated: true, robotId: 'p4', cameraReady: true, motionAvailable: true },
            gateway: {
              robots: {
                p4: {
                  status: {
                    ...(outputsReleased ? { outputs_released: true } : {}),
                    ...(imu ? { imu } : {}),
                  },
                },
              },
            },
          },
        } as any,
        quietHours: { enabled: false, active: false },
        timestamp: '2026-12-20T12:00:00Z',
      }),
    )

  // Absent joint_feedback -> stance omitted
  assert.equal('stance' in makeEnvelope().robot, false)

  // Standing, seated, crouched, prone, and released stances
  const standAngles = [0, -5.46, -62.08, 0, -5.46, -62.08, 0, -5.46, -62.08, 0, -5.46, -62.08]
  const sitAngles = [0, -21.8, -10.64, 0, -21.8, -10.64, 0, 13.74, -65.79, 0, 13.74, -65.79]
  const crouchAngles = [0, -21.5, -36.0, 0, -21.5, -36.0, 0, -21.5, -36.0, 0, -21.5, -36.0]
  const proneAngles = [-28, 33.34, 50.91, -28, 33.34, 50.91, -28, 33.34, 50.91, -28, 33.34, 50.91]

  assert.equal(makeEnvelope({ joint_feedback: { filtered_model_deg: standAngles, usable_mask: 0xfff } }).robot.stance, 'stand')
  assert.equal(makeEnvelope({ joint_feedback: { filtered_model_deg: sitAngles, usable_mask: 0xfff } }).robot.stance, 'sit')
  assert.equal(makeEnvelope({ joint_feedback: { filtered_model_deg: crouchAngles, usable_mask: 0xfff } }).robot.stance, 'crouch')
  assert.equal(makeEnvelope({ joint_feedback: { filtered_model_deg: proneAngles, usable_mask: 0xfff } }).robot.stance, 'prone')
  assert.equal(makeEnvelope({ joint_feedback: { filtered_model_deg: sitAngles, usable_mask: 0xfff } }, true).robot.stance, 'released')
})

test('control_posture_or_expression routes parameterized NeuralPose intents concurrently on 1-pass terminal speech and blocks on mid-loop or free-form choreography', async () => {
  const { setEnvironmentBridgeEnabled } = await import('../../environment-interface/store.js')
  await import('../index.js')
  const { embodiedToolDispatchNode } = await import('./embodied-tool-dispatch.node.js')
  const { embodiedToolWaitNode } = await import('./embodied-tool-wait.node.js')

  setEnvironmentBridgeEnabled(true)
  const fullObs = {
    environmentId: 'fixture',
    adapter: 'ainekio-gateway',
    sessionId: 'p4-emote',
    timestamp: new Date().toISOString(),
    capabilities: {
      actions: ['requestMotion', 'move', 'stop', 'faceExpression', 'captureImage'],
      expressionLibrary: [{ name: 'happy' }, { name: 'curious' }, { name: 'nod' }],
      visual: true,
      movement: true,
    },
    state: {
      adapterConnected: true,
      body: { authenticated: true, cameraReady: true, motionAvailable: true, robotId: 'p4' },
    },
  }

  // 1. 1-pass terminal speech + parameterized NeuralPose emote exits non-blocking with executionScope: 'independent'
  const dispatches1: any[] = []
  let waitForEventCalled = false
  const exec1 = {
    executionId: 'exec-emote-1',
    occurrenceId: 'occ-emote-1',
    events: () => [],
    pendingEvents: () => [],
    waitForEvent: () => {
      waitForEventCalled = true
      throw new Error('Must not block on physical completion for 1-pass concurrent terminal emote')
    },
    task: () => null,
    recordTask: () => {},
    recordFrames: () => {},
    dispatch: (intent: any) => {
      dispatches1.push(intent)
      return { effectId: `eff-${dispatches1.length}` }
    },
  }

  const disp1 = await embodiedToolDispatchNode.execute(
    {
      initialMessages: [{ role: 'system', content: 'sys' }, { role: 'user', content: '{}' }],
      toolCalls: [
        {
          id: 'c-nod',
          type: 'function',
          function: {
            name: 'control_posture_or_expression',
            arguments: JSON.stringify({
              kind: 'freestyle_gesture',
              preset: 'nod',
              expression: 'happy',
              yaw_deg: -14,
              pitch_deg: 5,
              cycles: 2,
            }),
          },
        },
        {
          id: 'c-done',
          type: 'function',
          function: {
            name: 'complete_or_park_objective',
            arguments: JSON.stringify({
              status: 'completed',
              summary: 'Oriented toward speaker and nodded hello.',
              speak_final: 'Hey there, good to see you!',
            }),
          },
        },
      ],
      observation: fullObs,
      sessionId: 'p4-emote',
      origin: 'human',
    },
    { username: 'emote-test-user', graphExecution: exec1 } as any,
    {},
  )

  assert.equal(disp1.speechText, 'Hey there, good to see you!')
  const workDispatches1 = dispatches1.filter(d => d.kind === 'coordinator_work')
  assert.equal(workDispatches1.length, 1)
  assert.equal(workDispatches1[0].payload.executionScope, 'independent')
  assert.deepEqual(workDispatches1[0].payload.input.intent, {
    preset: 'nod',
    yaw_deg: -14,
    pitch_deg: 5,
    cycles: 2,
    face: 'happy',
  })

  const wait1 = await embodiedToolWaitNode.execute(
    { dispatchState: disp1.dispatchState, observation: fullObs },
    { username: 'emote-test-user', graphExecution: exec1 } as any,
    {},
  )
  assert.equal(waitForEventCalled, false)
  assert.equal(wait1.done, true)
  assert.equal(wait1.hasMoreSteps, false)
  assert.equal(wait1.finalReply, 'Hey there, good to see you!')
  assert.equal(wait1.bridgeRecord?.status, 'admitted')
  const nodToolMsg = wait1.messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'c-nod')
  assert.ok(nodToolMsg)
  const nodDelta = JSON.parse(String(nodToolMsg.content))
  assert.equal(nodDelta.status, 'admitted')
  assert.equal(nodDelta.applied, false)
  assert.equal(nodDelta.concurrent_with_speech, true)

  // 2. Free-form description without structured parameters omits intent (routes to :8794/generate) and keeps blocking wait
  const dispatches2: any[] = []
  const exec2 = {
    ...exec1,
    executionId: 'exec-emote-2',
    dispatch: (intent: any) => {
      dispatches2.push(intent)
      return { effectId: `eff2-${dispatches2.length}` }
    },
  }
  const disp2 = await embodiedToolDispatchNode.execute(
    {
      initialMessages: [{ role: 'system', content: 'sys' }, { role: 'user', content: '{}' }],
      toolCalls: [
        {
          id: 'c-free',
          type: 'function',
          function: {
            name: 'control_posture_or_expression',
            arguments: JSON.stringify({ kind: 'freestyle_gesture', description: 'do an improvised moonwalk flourish' }),
          },
        },
        {
          id: 'c-done-2',
          type: 'function',
          function: {
            name: 'complete_or_park_objective',
            arguments: JSON.stringify({
              status: 'completed',
              summary: 'Performed moonwalk.',
              speak_final: 'Watch this!',
            }),
          },
        },
      ],
      observation: fullObs,
      sessionId: 'p4-emote',
      origin: 'human',
    },
    { username: 'emote-test-user', graphExecution: exec2 } as any,
    {},
  )
  const workDispatches2 = dispatches2.filter(d => d.kind === 'coordinator_work')
  assert.equal(workDispatches2.length, 1)
  assert.equal(workDispatches2[0].payload.executionScope, undefined)
  assert.equal('intent' in workDispatches2[0].payload.input, false)
  assert.equal(disp2.dispatchState.pendingItems[0]?.nonBlocking, undefined)

  // 3. Free-form freestyle_gesture with auxiliary cycles/side/expression (and no preset/attitude)
  //    routes cleanly to free-form requestMotion instead of failing with invalid_arguments!
  const dispatches3: any[] = []
  const exec3 = {
    ...exec1,
    executionId: 'exec-emote-3',
    dispatch: (intent: any) => {
      dispatches3.push(intent)
      return { effectId: `eff3-${dispatches3.length}` }
    },
  }
  const disp3 = await embodiedToolDispatchNode.execute(
    {
      initialMessages: [{ role: 'system', content: 'sys' }, { role: 'user', content: '{}' }],
      toolCalls: [
        {
          id: 'c-kanzigeroth',
          type: 'function',
          function: {
            name: 'control_posture_or_expression',
            arguments: JSON.stringify({
              kind: 'freestyle_gesture',
              description: 'Raise both front legs high above head in a menacing pose, then slam them down slowly like crushing something beneath paws',
              cycles: 1,
            }),
          },
        },
        {
          id: 'c-stomp-mod',
          type: 'function',
          function: {
            name: 'control_posture_or_expression',
            arguments: JSON.stringify({
              kind: 'freestyle_gesture',
              description: 'stomp front paw fiercely',
              side: 'right',
              cycles: 2,
              expression: 'curious',
            }),
          },
        },
      ],
      observation: fullObs,
      sessionId: 'p4-emote',
      origin: 'human',
    },
    { username: 'emote-test-user', graphExecution: exec3 } as any,
    {},
  )
  const workDispatches3 = dispatches3.filter(d => d.kind === 'coordinator_work')
  assert.equal(workDispatches3.length, 2, 'Both free-form freestyle_gesture calls with cycles/side must dispatch cleanly')
  assert.equal('intent' in workDispatches3[0].payload.input, false)
  assert.equal(
    workDispatches3[0].payload.input.description,
    'Raise both front legs high above head in a menacing pose, then slam them down slowly like crushing something beneath paws',
  )
  assert.equal('intent' in workDispatches3[1].payload.input, false)
  assert.equal(
    workDispatches3[1].payload.input.description,
    'stomp front paw fiercely (right side, 2 cycles, curious expression)',
  )
  assert.equal(disp3.dispatchState.pendingItems.every((item: any) => item.kind === 'environment_action'), true)

  // Missing description, dsl, and primary preset/attitude still rejects with invalid_arguments
  const dispInvalid = await embodiedToolDispatchNode.execute(
    {
      initialMessages: [{ role: 'system', content: 'sys' }, { role: 'user', content: '{}' }],
      toolCalls: [
        {
          id: 'c-bad-empty',
          type: 'function',
          function: {
            name: 'control_posture_or_expression',
            arguments: JSON.stringify({ kind: 'freestyle_gesture', cycles: 2 }),
          },
        },
      ],
      observation: fullObs,
      sessionId: 'p4-emote',
      origin: 'human',
    },
    { username: 'emote-test-user', graphExecution: exec3 } as any,
    {},
  )
  assert.equal(dispInvalid.dispatchState.pendingItems[0]?.kind, 'immediate')
  assert.equal(dispInvalid.dispatchState.pendingItems[0]?.immediateResult?.status, 'invalid_arguments')

  // 4. Optional `dsl` passthrough forwards non-empty freestyle-dsl-v1 script (and preserves description if also supplied)
  //    without triggering structured preset/torso-angle invalid_arguments even when auxiliary cycles/side are present
  const dispatches4: any[] = []
  const exec4 = {
    ...exec1,
    executionId: 'exec-emote-4',
    dispatch: (intent: any) => {
      dispatches4.push(intent)
      return { effectId: `eff4-${dispatches4.length}` }
    },
  }
  const disp4 = await embodiedToolDispatchNode.execute(
    {
      initialMessages: [{ role: 'system', content: 'sys' }, { role: 'user', content: '{}' }],
      toolCalls: [
        {
          id: 'c-dsl-only',
          type: 'function',
          function: {
            name: 'control_posture_or_expression',
            arguments: JSON.stringify({
              kind: 'freestyle_gesture',
              dsl: 'face happy; knead fl+fr z=26 n=3 hz=1.8; hold 0.4',
              cycles: 3,
            }),
          },
        },
        {
          id: 'c-dsl-with-desc',
          type: 'function',
          function: {
            name: 'control_posture_or_expression',
            arguments: JSON.stringify({
              kind: 'freestyle_gesture',
              description: 'making biscuits and tea',
              dsl: 'face happy; knead amp=18 n=3 hz=1.6; stir fr x=25 y=-6 z=34 r=10 n=3; hold 0.35',
              side: 'right',
            }),
          },
        },
      ],
      observation: fullObs,
      sessionId: 'p4-emote',
      origin: 'human',
    },
    { username: 'emote-test-user', graphExecution: exec4 } as any,
    {},
  )
  const workDispatches4 = dispatches4.filter(d => d.kind === 'coordinator_work')
  assert.equal(workDispatches4.length, 2)
  assert.equal(workDispatches4[0].payload.input.dsl, 'face happy; knead fl+fr z=26 n=3 hz=1.8; hold 0.4')
  assert.equal(workDispatches4[0].payload.input.description, 'dsl: face happy; knead fl+fr z=26 n=3 hz=1.8; hold 0.4')
  assert.equal('intent' in workDispatches4[0].payload.input, false)
  assert.equal(workDispatches4[1].payload.input.dsl, 'face happy; knead amp=18 n=3 hz=1.6; stir fr x=25 y=-6 z=34 r=10 n=3; hold 0.35')
  assert.equal(workDispatches4[1].payload.input.description, 'making biscuits and tea')
  assert.equal('intent' in workDispatches4[1].payload.input, false)
  assert.equal(disp4.dispatchState.pendingItems.every((item: any) => item.kind === 'environment_action'), true)
})

test('ordered multi-beat coarticulation pairs posture/face with speechBeats, queues trailing post-speech posture, and fails open when muted', async () => {
  const { setEnvironmentBridgeEnabled } = await import('../../environment-interface/store.js')
  await import('../index.js')
  const { embodiedToolDispatchNode } = await import('./embodied-tool-dispatch.node.js')
  const { embodiedToolWaitNode } = await import('./embodied-tool-wait.node.js')
  const { TTSNode } = await import('../output/tts.node.js')
  const { reportLocalTTSPlaybackState, subscribeLocalTTSPlaybackState } = await import('../../tts/local-playback-state.js')

  setEnvironmentBridgeEnabled(true)
  const fullObs = {
    environmentId: 'fixture',
    adapter: 'ainekio-gateway',
    sessionId: 'p4-coart',
    timestamp: new Date().toISOString(),
    capabilities: {
      actions: ['requestMotion', 'move', 'stop', 'faceExpression'],
      expressionLibrary: [{ name: 'bored' }, { name: 'talk_angry' }, { name: 'shrug' }, { name: 'wave' }],
      visual: false,
      movement: true,
    },
    state: {
      adapterConnected: true,
      body: { authenticated: true, motionAvailable: true, speakerReady: true, robotId: 'p4' },
    },
  }

  const dispatches: any[] = []
  const makeExec = (executionId: string) => ({
    executionId,
    occurrenceId: `occ-${executionId}`,
    events: () => dispatches
      .filter(d => d.actionId)
      .map((d, i) => ({
        eventId: `ev-${i}`,
        kind: 'physical_result',
        actionId: d.actionId,
        payload: { feedback: { actionId: d.actionId, type: 'completed', message: 'ok' } },
      })),
    pendingEvents: () => [],
    waitForEvent: () => {
      throw new Error('Unexpected waitForEvent')
    },
    task: () => null,
    recordTask: () => {},
    recordFrames: () => {},
    dispatch: (intent: any) => {
      const effectId = `eff-${dispatches.length + 1}`
      dispatches.push({ ...intent, effectId })
      return { effectId }
    },
  })

  // Step 1: Beat 0 (face + sigh + speak), Beat 1 (wave + speak), Beat 2 (trailing turn-away after last speech!)
  const exec = makeExec('exec-dmv-coart')
  const disp = await embodiedToolDispatchNode.execute(
    {
      initialMessages: [{ role: 'system', content: 'sys' }, { role: 'user', content: '{}' }],
      toolCalls: [
        {
          id: 'tc-face0',
          type: 'function',
          function: { name: 'control_posture_or_expression', arguments: JSON.stringify({ kind: 'face_expression', expression: 'bored' }) },
        },
        {
          id: 'tc-pose0',
          type: 'function',
          function: { name: 'control_posture_or_expression', arguments: JSON.stringify({ kind: 'posture', preset: 'shrug' }) },
        },
        {
          id: 'tc-say0',
          type: 'function',
          function: { name: 'speak_aloud', arguments: JSON.stringify({ text: 'Look at this line...', mode: 'conversation' }) },
        },
        {
          id: 'tc-pose1',
          type: 'function',
          function: { name: 'control_posture_or_expression', arguments: JSON.stringify({ kind: 'freestyle_gesture', preset: 'wave', expression: 'talk_angry' }) },
        },
        {
          id: 'tc-say1',
          type: 'function',
          function: { name: 'speak_aloud', arguments: JSON.stringify({ text: 'Move along!', mode: 'conversation' }) },
        },
        {
          id: 'tc-trailing',
          type: 'function',
          function: { name: 'control_posture_or_expression', arguments: JSON.stringify({ kind: 'posture', preset: 'orient', yaw_deg: -16 }) },
        },
      ],
      observation: fullObs,
      sessionId: 'p4-coart',
      origin: 'human',
    },
    { username: 'coart-user', graphExecution: exec } as any,
    {},
  )

  assert.equal(disp.speechBeats.length, 2)
  assert.deepEqual(disp.speechBeats, [
    { text: 'Look at this line...', utteranceId: 'exec-dmv-coart:step:1:beat:0', executionId: 'exec-dmv-coart', beatIndex: 0 },
    { text: 'Move along!', utteranceId: 'exec-dmv-coart:step:1:beat:1', executionId: 'exec-dmv-coart', beatIndex: 1 },
  ])

  const actionWorks = dispatches.filter(d => d.kind === 'coordinator_work' && d.actionId)
  assert.equal(actionWorks.length, 4)

  // Beat 0 faceExpression: foreground layer (displayBackground: false), 15s hardware ceiling, speech_onset arm
  const face0Input = actionWorks[0].payload.input
  assert.equal(face0Input.type, 'faceExpression')
  assert.equal(face0Input.displayBackground, false)
  assert.equal(face0Input.displayTimeoutMs, 15_000)
  assert.deepEqual(face0Input.coarticulation, {
    utteranceId: 'exec-dmv-coart:step:1:beat:0',
    executionId: 'exec-dmv-coart',
    beatIndex: 0,
    syncOn: 'speech_onset',
    armTimeoutMs: 900,
    sustainFaceUntilSpeechEnd: true,
  })

  // Beat 0 posture: hasExplicitFace: true so shrug does not overwrite 'bored' face!
  const pose0Input = actionWorks[1].payload.input
  assert.equal(pose0Input.type, 'requestMotion')
  assert.deepEqual(pose0Input.coarticulation, {
    utteranceId: 'exec-dmv-coart:step:1:beat:0',
    executionId: 'exec-dmv-coart',
    beatIndex: 0,
    syncOn: 'speech_onset',
    armTimeoutMs: 900,
    sustainFaceUntilSpeechEnd: true,
    hasExplicitFace: true,
  })

  // Beat 1 wave: ordered after Beat 0, armed on Beat 1 speech_onset
  const pose1Input = actionWorks[2].payload.input
  assert.deepEqual(pose1Input.coarticulation, {
    utteranceId: 'exec-dmv-coart:step:1:beat:1',
    executionId: 'exec-dmv-coart',
    beatIndex: 1,
    afterUtteranceId: 'exec-dmv-coart:step:1:beat:0',
    syncOn: 'speech_onset',
    armTimeoutMs: 900,
    sustainFaceUntilSpeechEnd: true,
  })

  // Trailing orient after last speech call: subsequent beat 2 with syncOn: 'immediate' after Beat 1 finishes!
  const trailingInput = actionWorks[3].payload.input
  assert.deepEqual(trailingInput.coarticulation, {
    utteranceId: 'exec-dmv-coart:step:1:beat:2',
    executionId: 'exec-dmv-coart',
    beatIndex: 2,
    afterUtteranceId: 'exec-dmv-coart:step:1:beat:1',
    syncOn: 'immediate',
    armTimeoutMs: 0,
    sustainFaceUntilSpeechEnd: false,
  })

  // Visible TTSNode delivers both beats in order on local route and registers utterance correlation for Browser playback_state!
  const ttsOut = await TTSNode.execute(
    { conversation: disp.speechText, speechBeats: disp.speechBeats, sessionId: 'p4-coart' },
    { username: 'coart-user', graphExecution: exec } as any,
    { source: 'environment-mode', defaultMode: 'conversation', muted: false },
  )
  assert.equal(ttsOut.queued, true)
  assert.equal(ttsOut.delivery?.beatDeliveries?.length, 2)
  const localEffects = dispatches.filter(d => d.kind === 'local_tts')
  assert.equal(localEffects.length, 2)

  const transitions: any[] = []
  const unsub = subscribeLocalTTSPlaybackState(tr => transitions.push(tr))
  try {
    reportLocalTTSPlaybackState('coart-user', { active: true, requestId: localEffects[0].effectId })
    reportLocalTTSPlaybackState('coart-user', { active: true, requestId: localEffects[1].effectId })
    reportLocalTTSPlaybackState('coart-user', { active: false, requestId: localEffects[0].effectId }) // stale late close ignored!
    reportLocalTTSPlaybackState('coart-user', { active: false, requestId: localEffects[1].effectId })
  } finally {
    unsub()
  }
  assert.equal(transitions.length, 3)
  assert.equal(transitions[0].utteranceId, 'exec-dmv-coart:step:1:beat:0')
  assert.equal(transitions[0].active, true)
  assert.equal(transitions[1].utteranceId, 'exec-dmv-coart:step:1:beat:1')
  assert.equal(transitions[1].active, true)
  assert.equal(transitions[2].utteranceId, 'exec-dmv-coart:step:1:beat:1')
  assert.equal(transitions[2].active, false)

  // Step 2: loopState carries lastConversationUtteranceId so cross-iteration gestures serialize behind prior speech!
  const waitRes = await embodiedToolWaitNode.execute(
    { dispatchState: disp.dispatchState, ttsDelivery: ttsOut.delivery, ttsQueued: ttsOut.queued, ttsItemId: ttsOut.itemId, observation: fullObs },
    { username: 'coart-user', graphExecution: exec } as any,
    {},
  )
  assert.equal(waitRes.loopState.lastConversationUtteranceId, 'exec-dmv-coart:step:1:beat:2')

  // Muted TTS downgrades syncOn to 'immediate' with 0ms hold
  dispatches.length = 0
  await embodiedToolDispatchNode.execute(
    {
      initialMessages: [{ role: 'system', content: 'sys' }, { role: 'user', content: '{}' }],
      toolCalls: [
        {
          id: 'tc-muted-pose',
          type: 'function',
          function: { name: 'control_posture_or_expression', arguments: JSON.stringify({ kind: 'posture', preset: 'wave' }) },
        },
        {
          id: 'tc-muted-say',
          type: 'function',
          function: { name: 'speak_aloud', arguments: JSON.stringify({ text: 'Silent wave', mode: 'conversation' }) },
        },
      ],
      observation: fullObs,
      sessionId: 'p4-coart',
      origin: 'human',
    },
    { username: 'coart-user', ttsMuted: true, graphExecution: makeExec('exec-muted') } as any,
    {},
  )
  assert.equal(dispatches[0].payload.input.coarticulation.syncOn, 'immediate')
  assert.equal(dispatches[0].payload.input.coarticulation.armTimeoutMs, 0)
  assert.equal(dispatches[0].payload.input.coarticulation.sustainFaceUntilSpeechEnd, false)
})
