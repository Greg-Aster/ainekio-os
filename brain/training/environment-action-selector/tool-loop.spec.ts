import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildEmbodiedNativeTools,
  buildToolLoopInitialUserMessage,
} from '@metahuman/core/environment-interface'
import { generateToolLoopDataset } from './generate-tool-loop-trajectories.js'
import {
  EMBODIED_NATIVE_TOOLS,
  EMBODIED_TOOL_NAMES,
  TOOL_LOOP_SYSTEM_HEADER,
  buildTrajectoryTools,
  orderToolArguments,
  parseQwenToolOutput,
  validateToolCallArguments,
  validateToolLoopTrajectory,
} from './tool-loop-contract.js'

test('exact 6 embodied native tools match 05 §2.2 contract, capability-filtered V2 tools match runtime buildEmbodiedNativeTools, and required-before-optional order holds', () => {
  assert.deepEqual(EMBODIED_NATIVE_TOOLS.map(t => t.function.name), [
    'sense_environment',
    'move_body',
    'control_posture_or_expression',
    'speak_aloud',
    'delegate_operator',
    'complete_or_park_objective',
  ])
  assert.deepEqual(
    buildTrajectoryTools(true),
    buildEmbodiedNativeTools({ actions: ['requestMotion', 'look', 'move', 'stop'] } as any),
  )
  assert.deepEqual(
    buildTrajectoryTools(false),
    buildEmbodiedNativeTools({ actions: ['sendText', 'faceExpression', 'requestMotion', 'stop', 'move', 'captureImage'] } as any),
  )
  const ordered = orderToolArguments('move_body', { degrees: 90, mode: 'relative_turn' })
  assert.deepEqual(Object.keys(ordered), ['mode', 'degrees'])
  assert.deepEqual(validateToolCallArguments('move_body', ordered, true), [])
  assert.ok(validateToolCallArguments('move_body', { degrees: 90, mode: 'relative_turn' }, true).some(e => /appears after optional/.test(e)))
  assert.ok(validateToolCallArguments('complete_or_park_objective', { summary: 'done' }, true).some(e => /missing required/.test(e)))
})

test('parseQwenToolOutput validates lowercase JSON booleans, numbers, arrays, and qwen3-coder.cpp ordering', () => {
  const validRaw = `<think>
Inspect live camera frame and project 2D key point into MoGe-2.
</think>

<tool_call>
<function=sense_environment>
<parameter=inspect_frame>
true
</parameter>
<parameter=points>
[{"label":"keys","point":[520,710]}]
</parameter>
</function>
</tool_call>`
  const parsed = parseQwenToolOutput(validRaw)
  assert.equal(parsed.formatErrors.length, 0)
  assert.equal(parsed.toolCalls.length, 1)
  assert.equal(parsed.toolCalls[0]!.name, 'sense_environment')
  assert.deepEqual(parsed.toolCalls[0]!.arguments, {
    inspect_frame: true,
    points: [{ label: 'keys', point: [520, 710] }],
  })
  assert.deepEqual(parsed.toolCalls[0]!.errors, [])

  const validApproach = `<tool_call>
<function=move_body>
<parameter=mode>
approach
</parameter>
<parameter=target_point>
[480,740]
</parameter>
<parameter=stop_meters>
0.4
</parameter>
</function>
</tool_call>`
  const parsedApproach = parseQwenToolOutput(validApproach)
  assert.equal(parsedApproach.formatErrors.length, 0)
  assert.deepEqual(parsedApproach.toolCalls[0]!.errors, [])
  assert.deepEqual(parsedApproach.toolCalls[0]!.arguments, {
    mode: 'approach',
    target_point: [480, 740],
    stop_meters: 0.4,
  })

  const badPythonBool = validRaw.replace('\ntrue\n', '\nTrue\n')
  const parsedBad = parseQwenToolOutput(badPythonBool)
  assert.ok(parsedBad.toolCalls[0]!.errors.some(e => /non-JSON boolean/.test(e)))
})

test('generated tool-loop dataset matches runtime buildToolLoopInitialUserMessage schema, covers simultaneous & ordered speech+motion with enableThinking=false, and has zero dev/eval or live-prompt leakage', () => {
  const { development, evaluation } = generateToolLoopDataset()
  assert.equal(development.length, 1750)
  assert.equal(evaluation.length, 250)

  const seenToolsDev = new Set<string>()
  const seenToolsEval = new Set<string>()
  const devTargets = new Set<string>()
  const evalTargets = new Set<string>()
  const devRequests = new Set<string>()
  const evalRequests = new Set<string>()

  const allowedEnvelopeKeys = new Set([
    'origin',
    'speaker',
    'request',
    'body_event',
    'autonomy',
    'parked_objective',
    'robot',
    'quiet_hours',
    'recent_dialogue',
    'recent_inner_dialogue',
    'recalled_memories',
    'companion',
    'timestamp',
  ])
  const canonicalKeyOrder = [...allowedEnvelopeKeys]

  let v2ToolCount = 0
  let fullToolCount = 0
  let recentDialogueCount = 0
  let recentInnerCount = 0
  let recalledMemCount = 0

  const fullToolsJson = JSON.stringify(buildTrajectoryTools(true))
  const v2ToolsJson = JSON.stringify(buildTrajectoryTools(false))

  const unseenLivePrompts = new Set([
    "execute this motion now: lift your front-right paw off the floor. as you do it, say aloud, 'here comes my right paw.'",
    'lift your front-left paw, recite the first five digits of pi, and dance.',
    'without moving at all, tell me the first five digits of pi.',
    'take one photo of what’s in front of you, describe what you see, and share the photo with me in chat.',
    "take one photo of what's in front of you, describe what you see, and share the photo with me in chat.",
    'please descibe what you see in the scene',
    'please describe what you see in the scene',
  ])

  const checkSplit = (records: typeof development, isDev: boolean) => {
    for (const rec of records) {
      assert.deepEqual(validateToolLoopTrajectory(rec), [])
      assert.equal(rec.messages[0]!.content, TOOL_LOOP_SYSTEM_HEADER)

      const toolsJson = JSON.stringify(rec.tools)
      if (toolsJson === v2ToolsJson) v2ToolCount += 1
      else if (toolsJson === fullToolsJson) fullToolCount += 1
      else assert.fail(`${rec.id}: unexpected tools schema`)

      const env = JSON.parse(rec.messages[1]!.content) as Record<string, any>
      const keys = Object.keys(env)
      for (const k of keys) {
        assert.ok(allowedEnvelopeKeys.has(k), `${rec.id}: unexpected drifted envelope key "${k}"`)
      }
      // Verify exact relative key order matches buildToolLoopInitialUserMessage
      let prevIdx = -1
      for (const k of keys) {
        const idx = canonicalKeyOrder.indexOf(k)
        assert.ok(idx > prevIdx, `${rec.id}: envelope key "${k}" out of runtime order (${keys.join(',')})`)
        prevIdx = idx
      }
      assert.equal(keys.at(-1), 'timestamp')
      assert.equal(typeof env.robot, 'object')
      assert.equal(env.robot.session_id, 'env_v2_sim')
      if (env.origin === 'human') {
        assert.notEqual(
          String(env.speaker).trim().toLowerCase(),
          'ainekio',
          `${rec.id}: human turn must never attribute speaker as "Ainekio"`,
        )
      }
      const robotKeys = Object.keys(env.robot)
      const capIdx = robotKeys.indexOf('capabilities')
      const percIdx = robotKeys.indexOf('perception')
      const curIdx = robotKeys.indexOf('curiosity')
      assert.ok(capIdx >= 0 && curIdx > capIdx, `${rec.id}: robot must order capabilities before curiosity`)
      if (percIdx >= 0) {
        assert.ok(percIdx > capIdx && percIdx < curIdx, `${rec.id}: robot.perception must sit between capabilities and curiosity`)
        assert.equal(typeof env.robot.perception.frame_id, 'string')
        assert.equal(typeof env.robot.perception.observed_at, 'string')
        assert.ok(Array.isArray(env.robot.perception.objects))
      }
      assert.equal(typeof env.quiet_hours.enabled, 'boolean')
      assert.equal(typeof env.quiet_hours.active, 'boolean')
      const hasLookInRobot = env.robot.capabilities.actions.includes('look')
      assert.equal(hasLookInRobot, toolsJson === fullToolsJson, `${rec.id}: robot.capabilities.actions look flag must match tools`)

      if (env.recent_dialogue) recentDialogueCount += 1
      if (env.recent_inner_dialogue) recentInnerCount += 1
      if (env.recalled_memories) recalledMemCount += 1

      const normReq = String(env.request).trim().toLowerCase()
      assert.equal(unseenLivePrompts.has(normReq), false, `${rec.id}: live V2 closed-loop prompt must stay unseen`)
      if (isDev) {
        devRequests.add(normReq)
        assert.equal(JSON.stringify(rec).toLowerCase().includes('here comes my right paw'), false)
        assert.equal(JSON.stringify(rec).toLowerCase().includes('first five digits of pi'), false)
      } else {
        evalRequests.add(normReq)
      }

      const nonThinkingScenarios = new Set([
        'one_shot_physical',
        'visual_scene_description_direct',
        'embodied_simultaneous_speech_motion',
        'embodied_ordered_motion_speech',
        'simple_chat_no_tool',
      ])
      if (nonThinkingScenarios.has(rec.scenarioType)) {
        assert.equal(rec.enableThinking, false, `${rec.id}: must set enableThinking=false`)
        for (const msg of rec.messages) {
          if (msg.role === 'assistant') {
            assert.equal(msg.reasoning_content, undefined, `${rec.id}: enableThinking=false must omit reasoning_content`)
          }
        }
      } else {
        assert.equal(rec.enableThinking, true, `${rec.id}: planning/autonomy scenario must set enableThinking=true`)
      }

      if (rec.scenarioType === 'embodied_simultaneous_speech_motion') {
        assert.equal(rec.metadata.stepCount, 2)
        const turn1 = rec.messages[2]!
        const turn2 = rec.messages[5]!
        assert.equal(turn1.role, 'assistant')
        assert.equal(turn1.tool_calls?.length, 2)
        assert.equal(turn1.tool_calls?.[1]?.function.name, 'speak_aloud')
        assert.equal(turn2.role, 'assistant')
        assert.equal(turn2.tool_calls?.[0]?.function.name, 'complete_or_park_objective')
        assert.equal(turn2.tool_calls?.[0]?.function.arguments.speak_final, undefined)
      }

      if (rec.scenarioType === 'embodied_ordered_motion_speech') {
        assert.ok(rec.metadata.stepCount >= 3 && rec.metadata.stepCount <= 4)
        const assistantMsgs = rec.messages.filter(m => m.role === 'assistant')
        for (const m of assistantMsgs) {
          assert.equal(m.tool_calls?.length, 1, `${rec.id}: ordered steps must dispatch strictly one tool per turn`)
        }
        const finalTurn = assistantMsgs.at(-1)!
        assert.equal(finalTurn.tool_calls?.[0]?.function.name, 'complete_or_park_objective')
        assert.equal(finalTurn.tool_calls?.[0]?.function.arguments.speak_final, undefined)
      }

      if (rec.targetObject) {
        if (isDev) devTargets.add(rec.targetObject)
        else evalTargets.add(rec.targetObject)
      }
      for (const msg of rec.messages) {
        if (msg.role === 'assistant') {
          for (const call of msg.tool_calls ?? []) {
            if (isDev) seenToolsDev.add(call.function.name)
            else seenToolsEval.add(call.function.name)
          }
        }
      }
    }
  }

  checkSplit(development, true)
  checkSplit(evaluation, false)

  // Verify runtime buildToolLoopInitialUserMessage key parity on a synthetic call
  const runtimeSample = JSON.parse(buildToolLoopInitialUserMessage({
    origin: 'human',
    speaker: 'Alex',
    request: 'Wave hello.',
    observation: {
      sessionId: 'env_v2_sim',
      environmentId: 'sim',
      timestamp: '2030-04-10T08:00:00Z',
      capabilities: {
        actions: ['sendText', 'faceExpression', 'requestMotion', 'stop', 'move', 'captureImage'],
        locomotion: { goalKinds: ['distance', 'relativeTurn', 'approach', 'follow', 'visual'], lateral: true } as any,
        expressionLibrary: [{ name: 'neutral' }, { name: 'happy' }],
      },
      state: {
        adapterConnected: true,
        body: { authenticated: true, robotId: 'ainekio', cameraReady: true, motionAvailable: true },
        activeMovementUpdates: { gatewayInstance: 'gw1' },
        gateway: { robots: { ainekio: { epoch: 1, connection_state: 'online' } } },
        recognition: { visionOperations: ['search', 'select', 'release'] },
        perception: {
          version: 1,
          gatewayInstance: 'gw1',
          robotId: 'ainekio',
          epoch: 1,
          frameCounter: 42,
          timeBasis: 'gateway_receipt',
          observedAt: '2030-04-10T08:00:00Z',
          expiresAt: '2030-04-10T08:00:05Z',
          backend: 'rtdetrv2',
          model: 'rtdetrv2_r18vd_640',
          summary: 'Alex (person, 0.93)',
          objects: [{
            trackId: 'person_42',
            label: 'person',
            score: 0.93,
            box: { x: 0.36, y: 0.14, width: 0.26, height: 0.72 },
            identity: {
              trackId: 'person_42',
              state: 'face_match',
              personId: 'person_alex',
              name: 'Alex',
              faceAgeMs: 0,
              similarity: 0.91,
            },
          }],
          uncertainties: [],
        },
        spatialCuriosity: { headingDeg: 0, currentSector: 0, sectors: [{ sector: 0, observed: true }, { sector: 1, observed: false }] },
      },
    } as any,
    batteryVoltage: 8.0,
    bodyState: 'standing',
    quietHours: { enabled: false, active: false },
    recentDialogue: [{ role: 'user', content: 'Hi' }],
    timestamp: '2030-04-10T08:00:00Z',
  }))
  assert.deepEqual(Object.keys(runtimeSample), ['origin', 'speaker', 'request', 'robot', 'quiet_hours', 'recent_dialogue', 'timestamp'])
  assert.deepEqual(
    Object.keys(runtimeSample.robot),
    ['session_id', 'connected', 'battery_v', 'body_state', 'camera_ready', 'motion_available', 'capabilities', 'perception', 'curiosity'],
  )
  assert.deepEqual(runtimeSample.robot.perception.objects[0].identity, {
    state: 'face_match',
    person_id: 'person_alex',
    name: 'Alex',
    similarity: 0.91,
  })

  // Verify ~50/50 look vs non-look tool variants and context diversity
  assert.ok(v2ToolCount > 600 && fullToolCount > 600, `Expected balanced V2/full tools (got v2=${v2ToolCount}, full=${fullToolCount})`)
  assert.ok(recentDialogueCount > 300, `Expected >=300 trajectories with recent_dialogue (got ${recentDialogueCount})`)
  assert.ok(recentInnerCount > 250, `Expected >=250 trajectories with recent_inner_dialogue (got ${recentInnerCount})`)
  assert.ok(recalledMemCount >= 30, `Expected >=30 trajectories with recalled_memories (got ${recalledMemCount})`)

  // Every single one of the 6 tools is exercised in both dev and eval
  for (const name of EMBODIED_TOOL_NAMES) {
    assert.ok(seenToolsDev.has(name), `Dev missing tool ${name}`)
    assert.ok(seenToolsEval.has(name), `Eval missing tool ${name}`)
  }

  // Zero target object overlap between development and held-out evaluation!
  for (const target of evalTargets) {
    assert.ok(!devTargets.has(target), `Target object "${target}" leaked into development!`)
  }
  assert.ok(evalTargets.has('keys'), 'Evaluation must include held-out "keys" search scenarios')
  assert.ok(!devTargets.has('keys'), 'Development must not memorize "keys" target')

  // Zero human prompt overlap between non-autonomy dev and eval requests!
  const autonomyPrompts = new Set([
    'full auto curiosity wakeup: choose a meaningful autonomous activity based on spatialcuriosity, desires, and enabled agents.',
    'full auto wakeup: all nearby sectors have been inspected recently; pick a meaningful mental or agent activity.',
    'full auto curiosity wakeup: continue exploring open sectors while pursuing active search curiosity.',
    'full auto cue-recall wakeup: live visual scene matched a dormant desire in foregroundmindstate; inspect or advance it appropriately.',
    'full auto waking continuity tick: recent dream or daydream residue is present in foregroundmindstate on a calm morning; reflect or follow up meaningfully.',
  ])
  for (const req of evalRequests) {
    if (autonomyPrompts.has(req)) continue
    assert.ok(!devRequests.has(req), `Evaluation prompt "${req}" leaked into development!`)
  }

  // Verify explicit "Find my keys" held-out trajectory acknowledges on Step 1, is multi-step, and terminates via complete_or_park_objective
  const findKeys = evaluation.find(r => JSON.parse(r.messages[1]!.content).request === 'Find my keys')
  assert.ok(findKeys)
  assert.ok(findKeys.metadata.stepCount >= 4)
  const firstAssistant = findKeys.messages[2]!
  assert.equal(firstAssistant.role, 'assistant')
  assert.deepEqual(
    firstAssistant.tool_calls?.map(tc => tc.function.name),
    ['speak_aloud', 'sense_environment'],
    'Human search trajectory must pair Step 1 speak_aloud acknowledgement with sense_environment',
  )
  const lastAssistant = findKeys.messages[findKeys.messages.length - 1]!
  assert.equal(lastAssistant.role, 'assistant')
  assert.equal(lastAssistant.tool_calls?.[0]?.function.name, 'complete_or_park_objective')
  assert.equal(lastAssistant.tool_calls?.[0]?.function.arguments.status, 'completed')

  // Verify quiet_hours.active contrast suppresses mid-loop speak_aloud on Step 1 while active=false includes it
  const multiSearchRecs = [...development, ...evaluation].filter(r => r.scenarioType === 'visual_search_multi_step')
  const quietSearch = multiSearchRecs.filter(r => JSON.parse(r.messages[1]!.content).quiet_hours.active === true)
  const normalSearch = multiSearchRecs.filter(r => JSON.parse(r.messages[1]!.content).quiet_hours.active === false)
  assert.ok(quietSearch.length >= 20, 'Expected quiet_hours.active=true contrast records')
  assert.ok(normalSearch.length >= 180, 'Expected normal daytime/evening search records')
  for (const rec of normalSearch) {
    const m2 = rec.messages[2]!
    assert.equal(m2.role, 'assistant')
    assert.deepEqual(m2.tool_calls?.map(tc => tc.function.name), ['speak_aloud', 'sense_environment'])
  }
  for (const rec of quietSearch) {
    const m2 = rec.messages[2]!
    assert.equal(m2.role, 'assistant')
    assert.deepEqual(m2.tool_calls?.map(tc => tc.function.name), ['sense_environment'])
  }

  // Verify live-preview + 2D pointing search discipline:
  // - visual_search_multi_step uses inspect_frame=true during Step 1 + sector sweeps, target_point=[x,y] on approach, and strictly 1 capture_photo=true at close-up confirmation
  // - visual_search_not_found uses inspect_frame=true across sectors and ZERO capture_photo=true calls
  let seenPointProjectionDev = false
  let seenPointProjectionEval = false
  let seenTargetPointDev = false
  let seenTargetPointEval = false
  for (const rec of [...development, ...evaluation]) {
    for (const msg of rec.messages) {
      if (msg.role !== 'assistant') continue
      for (const tc of msg.tool_calls ?? []) {
        assert.equal('owlv2_queries' in tc.function.arguments, false, `${rec.id}: owlv2_queries must not appear in tool-loop trajectories`)
        assert.equal('release_search' in tc.function.arguments, false, `${rec.id}: release_search must not appear in tool-loop trajectories`)
        if (tc.function.name === 'sense_environment' && Array.isArray(tc.function.arguments.points)) {
          if (rec.split === 'development') seenPointProjectionDev = true
          else seenPointProjectionEval = true
        }
        if (tc.function.name === 'move_body' && Array.isArray(tc.function.arguments.target_point)) {
          if (rec.split === 'development') seenTargetPointDev = true
          else seenTargetPointEval = true
        }
      }
    }
  }
  assert.equal(seenPointProjectionDev, true, 'Development must exercise sense_environment(points=[...])')
  assert.equal(seenPointProjectionEval, true, 'Evaluation must exercise sense_environment(points=[...])')
  assert.equal(seenTargetPointDev, true, 'Development must exercise move_body(mode="approach", target_point=[x,y])')
  assert.equal(seenTargetPointEval, true, 'Evaluation must exercise move_body(mode="approach", target_point=[x,y])')

  for (const rec of multiSearchRecs) {
    const step1Msg = rec.messages[2]!
    assert.equal(step1Msg.role, 'assistant')
    const step1Sense = step1Msg.tool_calls?.find(tc => tc.function.name === 'sense_environment')
    assert.equal(step1Sense?.function.arguments.inspect_frame, true, `${rec.id}: Step 1 search must use inspect_frame=true`)
    assert.notEqual(step1Sense?.function.arguments.capture_photo, true, `${rec.id}: Step 1 search must not use capture_photo=true`)
    const approachCall = rec.messages
      .filter(m => m.role === 'assistant')
      .flatMap(m => m.tool_calls ?? [])
      .find(tc => tc.function.name === 'move_body' && tc.function.arguments.mode === 'approach')
    assert.equal(Array.isArray(approachCall?.function.arguments.target_point), true, `${rec.id}: multi-step search must approach via target_point`)
    const photoCalls = rec.messages
      .filter(m => m.role === 'assistant')
      .flatMap(m => m.tool_calls ?? [])
      .filter(tc => tc.function.name === 'sense_environment' && tc.function.arguments.capture_photo === true)
    assert.equal(photoCalls.length, 1, `${rec.id}: multi-step search must capture strictly 1 confirmation photo`)
  }
  const notFoundRecs = [...development, ...evaluation].filter(r => r.scenarioType === 'visual_search_not_found')
  for (const rec of notFoundRecs) {
    const photoCalls = rec.messages
      .filter(m => m.role === 'assistant')
      .flatMap(m => m.tool_calls ?? [])
      .filter(tc => tc.function.name === 'sense_environment' && tc.function.arguments.capture_photo === true)
    assert.equal(photoCalls.length, 0, `${rec.id}: not-found search must capture zero full camera photos`)
  }

  // Verify face-recognition greetings and V2 Proving Lab visual elements stay strictly unseen in dev
  const devJsonLower = JSON.stringify(development).toLowerCase()
  assert.equal(devJsonLower.includes('person_jordan'), false)
  assert.equal(devJsonLower.includes('person_clara'), false)
  assert.equal(devJsonLower.includes('yellow duck'), false)
  assert.equal(devJsonLower.includes('proving lab'), false)
  assert.equal(devJsonLower.includes('glowing blue'), false)

  // Verify scene-description trajectories cover both enableThinking=true and enableThinking=false,
  // bind exact evidence_frame_id, and never emit bare caption-only speak_final replies
  const thinkingSceneRecs = [...development, ...evaluation].filter(r => r.scenarioType === 'visual_scene_description')
  const directSceneRecs = [...development, ...evaluation].filter(r => r.scenarioType === 'visual_scene_description_direct')
  assert.equal(thinkingSceneRecs.length, 126)
  assert.equal(directSceneRecs.length, 82)
  for (const rec of [...thinkingSceneRecs, ...directSceneRecs]) {
    const lastAssistant = rec.messages.filter(m => m.role === 'assistant').at(-1)!
    const termArgs = lastAssistant.tool_calls?.[0]?.function.arguments as Record<string, unknown>
    assert.equal(lastAssistant.tool_calls?.[0]?.function.name, 'complete_or_park_objective')
    assert.equal(termArgs.status, 'completed')
    assert.equal(typeof termArgs.evidence_frame_id, 'string')
    assert.ok(String(termArgs.evidence_frame_id).startsWith('ainekio-camera-'))
    const sf = String(termArgs.speak_final ?? '').trim()
    assert.ok(sf.split(/\s+/).length >= 12, `${rec.id}: speak_final must provide a substantive visual description`)
  }

  // Verify live_user_steering appears strictly inside role: "tool" JSON (Guardrail D3), never mid-loop role: "user"
  const steeringRecs = [...development, ...evaluation].filter(r => r.scenarioType === 'live_user_steering')
  assert.ok(steeringRecs.length >= 130)
  for (const rec of steeringRecs) {
    const userMsgs = rec.messages.filter(m => m.role === 'user')
    assert.equal(userMsgs.length, 1, 'Guardrail D3: live steering must stay inside role: tool, not a second role: user')
    const hasToolSteering = rec.messages.some(m => m.role === 'tool' && m.content.includes('"live_user_steering"'))
    assert.ok(hasToolSteering, `${rec.id}: missing live_user_steering inside role: tool`)
  }

  // Verify full_auto_exploration covers all 8 starting sectors, empty-desire and active-desire states,
  // both empty-sector (detections: []) and object-present outcomes, capture_photo=true, and unvisited_turns parity:
  assert.deepEqual(runtimeSample.robot.curiosity.unvisited_turns, [{ sector: 1, turn_deg: 45 }])
  const autoExpRecs = [...development, ...evaluation].filter(r => r.scenarioType === 'full_auto_exploration')
  const startSectorsSeen = new Set<number>()
  let emptySectorCount = 0
  let objectSectorCount = 0
  let emptyDesireCount = 0
  let initialTopAffordanceInspectCount = 0
  for (const rec of autoExpRecs) {
    const env = JSON.parse(rec.messages[1]!.content)
    startSectorsSeen.add(env.robot.curiosity.sector)
    assert.ok(Array.isArray(env.robot.curiosity.unvisited_turns) && env.robot.curiosity.unvisited_turns.length >= 1)
    if (Array.isArray(env.autonomy?.active_desires) && env.autonomy.active_desires.length === 0) {
      emptyDesireCount += 1
    }
    const senseCalls = rec.messages
      .filter(m => m.role === 'assistant')
      .flatMap(m => m.tool_calls ?? [])
      .filter(tc => tc.function.name === 'sense_environment')
    assert.equal(senseCalls.length, 1, `${rec.id}: full_auto_exploration must never stall repeating sense_environment`)
    const senseCall = senseCalls[0]
    assert.equal(senseCall?.function.arguments.capture_photo, true, `${rec.id}: autonomous exploration must capture a real frame`)
    const senseToolMsg = rec.messages.find(m => m.role === 'tool' && m.tool_call_id === senseCall?.id)
    assert.ok(senseToolMsg, `${rec.id}: missing tool receipt for sense_environment`)
    const senseReply = JSON.parse(senseToolMsg.content)
    assert.equal(senseReply.vision_operations, undefined, `${rec.id}: sense_environment receipt must not leak raw vision_operations`)
    if (env.robot.curiosity.top_affordance) {
      initialTopAffordanceInspectCount += 1
      assert.equal(env.robot.curiosity.top_affordance.kind, 'inspect_object')
      assert.equal(env.robot.curiosity.top_affordance.id, undefined, `${rec.id}: compact top_affordance must omit raw inspect:... id`)
      assert.ok(Array.isArray(senseReply.inspected) && senseReply.inspected.length === 1)
      assert.equal(senseReply.curiosity?.top_affordance, undefined, `${rec.id}: sense_environment must clear inspected top_affordance`)
    }
    if (Array.isArray(senseReply.detections) && senseReply.detections.length === 0) {
      emptySectorCount += 1
      assert.equal(senseCall?.function.arguments.mark_inspected_track_id, undefined)
    } else {
      objectSectorCount += 1
    }
    const finalCall = rec.messages.at(-1)
    assert.equal(finalCall?.role, 'assistant')
    assert.equal(finalCall?.tool_calls?.[0]?.function.name, 'complete_or_park_objective')
    assert.equal(finalCall?.tool_calls?.[0]?.function.arguments.status, 'completed')
    assert.ok(String(finalCall?.tool_calls?.[0]?.function.arguments.evidence_frame_id ?? '').startsWith('ainekio-camera-'))
  }
  assert.equal(startSectorsSeen.size, 8, 'full_auto_exploration must cover all 8 starting yaw sectors')
  assert.ok(emptySectorCount >= 35 && objectSectorCount >= 35, 'full_auto_exploration must balance empty-sector and object-present outcomes')
  assert.ok(emptyDesireCount >= 35, 'full_auto_exploration must cover empty active_desires=[]')
  assert.ok(initialTopAffordanceInspectCount >= 18, 'full_auto_exploration must cover initial-sector top_affordance inspect -> turn progression')

  // Verify new companion trajectory families (subconscious_social_steering, cue_triggered_desire_pursuit, dream_waking_continuity)
  const subSteerRecs = [...development, ...evaluation].filter(r => r.scenarioType === 'subconscious_social_steering')
  assert.equal(subSteerRecs.length, 70)
  for (const rec of subSteerRecs) {
    const hasSubObs = rec.messages.some(m => m.role === 'tool' && m.content.includes('"subconscious_observations"'))
    assert.ok(hasSubObs, `${rec.id}: must include subconscious_observations inside role: tool`)
    const env = JSON.parse(rec.messages[1]!.content)
    assert.equal(env.companion?.persona_name, 'Ainekio')
  }

  const cueDesireRecs = [...development, ...evaluation].filter(r => r.scenarioType === 'cue_triggered_desire_pursuit')
  assert.equal(cueDesireRecs.length, 70)
  let absentCueHonestyCount = 0
  for (const rec of cueDesireRecs) {
    const env = JSON.parse(rec.messages[1]!.content)
    assert.ok(Array.isArray(env.companion?.foreground_mind?.cueRecalledDesires))
    assert.equal(env.companion.foreground_mind.cueRecalledDesires.length, 1)
    const recalled = env.companion.foreground_mind.cueRecalledDesires[0]
    const approachedPhysically = rec.messages
      .filter(m => m.role === 'assistant')
      .flatMap(m => m.tool_calls ?? [])
      .some(tc => tc.function.name === 'move_body' && tc.function.arguments.mode === 'approach')
    if (approachedPhysically) {
      assert.equal(recalled.status, 'approved', `${rec.id}: physical cue pursuit requires approved desire status`)
    }
    const lastAssistant = rec.messages.filter(m => m.role === 'assistant').at(-1)
    const finalSummary = String(
      (lastAssistant?.role === 'assistant' ? lastAssistant.tool_calls?.[0]?.function.arguments.summary : '') ?? '',
    )
    if (finalSummary.includes('not present in this space')) {
      absentCueHonestyCount += 1
    }
  }
  assert.ok(absentCueHonestyCount >= 12, `Expected >=12 absent-cue honesty trajectories, got ${absentCueHonestyCount}`)

  const envTransRecs = [...development, ...evaluation].filter(
    r => r.scenarioType === 'environment_transition_companion_checkin',
  )
  assert.equal(envTransRecs.length, 48)
  for (const rec of envTransRecs) {
    const env = JSON.parse(rec.messages[1]!.content)
    assert.ok(env.companion?.foreground_mind?.environmentTransition, `${rec.id}: must carry environmentTransition`)
  }

    const dreamContRecs = [...development, ...evaluation].filter(r => r.scenarioType === 'dream_waking_continuity')
  assert.equal(dreamContRecs.length, 58)
  for (const rec of dreamContRecs) {
    const env = JSON.parse(rec.messages[1]!.content)
    const fg = env.companion?.foreground_mind
    assert.ok(Boolean(fg?.recentOvernightDream || fg?.recentDaydream), `${rec.id}: must carry dream or daydream residue`)
  }

  // Guardrail: reasoning_content feeds Inner Dialogue Buffer & Dev TTS; never emit raw frame/track IDs, [x,y] arrays, or flag assignments
  const forbiddenReasoningTokenRe =
    /ainekio-camera-|\b(?:trk|obj|person)_[A-Za-z0-9:_-]+|\binspect:[A-Za-z0-9:_-]+|\btop_affordance\b|\[\d+,\s*\d+\]|=[a-z0-9]+|\bForegroundMindState\b|\benvironmentTransition\b|\brobot\.perception\b/i
  for (const rec of [...development, ...evaluation]) {
    for (const msg of rec.messages) {
      if (msg.role === 'assistant' && typeof msg.reasoning_content === 'string') {
        assert.doesNotMatch(
          msg.reasoning_content,
          forbiddenReasoningTokenRe,
          `${rec.id}: reasoning_content must be concise natural thought without raw IDs, pixel arrays, or flag syntax: ${msg.reasoning_content}`,
        )
      }
    }
  }
})
