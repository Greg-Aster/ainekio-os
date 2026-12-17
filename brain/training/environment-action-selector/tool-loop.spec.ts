import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  buildEmbodiedNativeTools,
  buildToolLoopInitialUserMessage,
} from '@metahuman/core/environment-interface'
import {
  TOOL_LOOP_DEV_PATH,
  TOOL_LOOP_EVAL_PATH,
  generateToolLoopDataset,
} from './generate-tool-loop-trajectories.js'
import {
  EMBODIED_NATIVE_TOOLS,
  EMBODIED_TOOL_NAMES,
  TOOL_LOOP_SYSTEM_HEADER,
  buildTrajectoryTools,
  findActiveToolLoopUserIndex,
  orderToolArguments,
  parseQwenToolOutput,
  validateToolCallArguments,
  validateToolLoopTrajectory,
  type ToolLoopTrajectoryRecord,
} from './tool-loop-contract.js'

function activeUserIdx(rec: Pick<ToolLoopTrajectoryRecord, 'messages'>): number {
  return findActiveToolLoopUserIndex(rec.messages)
}

function activeEnv(rec: Pick<ToolLoopTrajectoryRecord, 'messages'>): Record<string, any> {
  return JSON.parse(rec.messages[activeUserIdx(rec)]!.content) as Record<string, any>
}

function prefixMessages(rec: Pick<ToolLoopTrajectoryRecord, 'messages'>) {
  return rec.messages.slice(1, activeUserIdx(rec))
}

function activeMessages(rec: Pick<ToolLoopTrajectoryRecord, 'messages'>) {
  return rec.messages.slice(activeUserIdx(rec) + 1)
}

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
  assert.equal(development.length, 3034)
  assert.equal(evaluation.length, 456)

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
    'recent_inner_dialogue',
    'recalled_memories',
    'persona_prompt',
    'companion',
    'timestamp',
  ])
  const canonicalKeyOrder = [...allowedEnvelopeKeys]

  let v2ToolCount = 0
  let fullToolCount = 0
  let recentDialogueCount = 0
  let longPrefixDialogueCount = 0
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

      const env = activeEnv(rec)
      assert.equal('recent_dialogue' in env, false, `${rec.id}: recent_dialogue must not appear in JSON envelope`)
      const prefix = prefixMessages(rec)
      if (prefix.length > 0) {
        recentDialogueCount += 1
        if (prefix.length >= 8) longPrefixDialogueCount += 1
        assert.equal(prefix[0]!.role, 'user', `${rec.id}: native prefix must start with role:user`)
        for (const pm of prefix) {
          assert.ok(pm.role === 'user' || pm.role === 'assistant')
          if (pm.role === 'assistant') {
            assert.equal(pm.reasoning_content, undefined, `${rec.id}: historical prefix turns must omit reasoning_content`)
            assert.equal(pm.tool_calls, undefined, `${rec.id}: historical prefix turns must omit tool_calls`)
          }
        }
      }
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
      const dualThinkingScenarios = new Set([
        'visual_search_multi_step',
        'visual_search_immediate',
        'visual_search_not_found',
        'obstacle_stall_recovery',
        'live_user_steering',
        'operator_delegation',
        'visual_scene_description',
        'subconscious_social_steering',
        'companion_scene_exploration',
        'playful_companion_activity',
        'turn_to_face_interaction',
        'social_companionship_approach',
        'pre_move_depth_block_visual_verify',
        'turn_leg_unhook_recovery',
        'social_and_visual_checkin',
      ])
      const actMsgs = activeMessages(rec)
      if (nonThinkingScenarios.has(rec.scenarioType)) {
        assert.equal(rec.enableThinking, false, `${rec.id}: must set enableThinking=false`)
        for (const msg of actMsgs) {
          if (msg.role === 'assistant') {
            assert.equal(msg.reasoning_content, undefined, `${rec.id}: enableThinking=false must omit reasoning_content`)
          }
        }
      } else if (dualThinkingScenarios.has(rec.scenarioType) && rec.origin === 'human') {
        assert.equal(typeof rec.enableThinking, 'boolean', `${rec.id}: dual-thinking scenario must set boolean enableThinking`)
        for (const msg of actMsgs) {
          if (msg.role === 'assistant') {
            if (rec.enableThinking === false) {
              assert.equal(msg.reasoning_content, undefined, `${rec.id}: enableThinking=false must omit reasoning_content`)
            } else {
              assert.ok(typeof msg.reasoning_content === 'string' && msg.reasoning_content.trim().length > 0, `${rec.id}: enableThinking=true must include non-empty reasoning_content`)
            }
          }
        }
      } else {
        assert.equal(rec.enableThinking, true, `${rec.id}: autonomy/body_event scenario must set enableThinking=true`)
      }

      if (rec.scenarioType === 'embodied_simultaneous_speech_motion') {
        assert.equal(rec.metadata.stepCount, 2)
        const turn1 = actMsgs[0]!
        const turn2 = actMsgs[3]!
        assert.equal(turn1.role, 'assistant')
        assert.equal(turn1.tool_calls?.length, 2)
        assert.equal(turn1.tool_calls?.[1]?.function.name, 'speak_aloud')
        assert.equal(turn2.role, 'assistant')
        assert.equal(turn2.tool_calls?.[0]?.function.name, 'complete_or_park_objective')
        assert.equal(turn2.tool_calls?.[0]?.function.arguments.speak_final, undefined)
      }

      if (rec.scenarioType === 'embodied_ordered_motion_speech') {
        assert.ok(rec.metadata.stepCount >= 3 && rec.metadata.stepCount <= 4)
        const assistantMsgs = actMsgs.filter(m => m.role === 'assistant')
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
  assert.deepEqual(Object.keys(runtimeSample), ['origin', 'speaker', 'request', 'robot', 'quiet_hours', 'timestamp'])
  assert.deepEqual(
    Object.keys(runtimeSample.robot),
    ['session_id', 'robot_id', 'connected', 'battery_v', 'body_state', 'camera_ready', 'motion_available', 'capabilities', 'perception', 'curiosity'],
  )
  assert.deepEqual(runtimeSample.robot.perception.objects[0].identity, {
    state: 'face_match',
    person_id: 'person_alex',
    name: 'Alex',
    similarity: 0.91,
  })

  // Verify ~50/50 look vs non-look tool variants and context diversity
  assert.ok(v2ToolCount > 600 && fullToolCount > 600, `Expected balanced V2/full tools (got v2=${v2ToolCount}, full=${fullToolCount})`)
  assert.ok(recentDialogueCount > 300, `Expected >=300 trajectories with native dialogue prefix turns (got ${recentDialogueCount})`)
  assert.ok(longPrefixDialogueCount >= 80, `Expected >=80 trajectories with >=8-message block-anchored dialogue prefixes (got ${longPrefixDialogueCount})`)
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

  // Zero human prompt overlap between non-autonomy/non-body_event dev and eval requests!
  const systemEventPrompts = new Set([
    'full auto curiosity wakeup: choose a meaningful autonomous activity based on spatialcuriosity, desires, and enabled agents.',
    'full auto wakeup: all nearby sectors have been inspected recently; pick a meaningful mental or agent activity.',
    'full auto curiosity wakeup: continue exploring open sectors while pursuing active search curiosity.',
    'full auto cue-recall wakeup: live visual scene matched a dormant desire in foregroundmindstate; inspect or advance it appropriately.',
    'full auto waking continuity tick: recent dream or daydream residue is present in foregroundmindstate on a calm morning; reflect or follow up meaningfully.',
    'full auto companion wakeup: restlessness or social warmth is active while awake; explore naturally or check in warmly with your human if present.',
    'full auto boredom and curiosity wakeup: stillness restlessness is elevated with open floor space; move through the room, explore, or play naturally.',
    'body event received (wake). inspect telemetry/surroundings and respond or act only if appropriate.',
    'body event received (rapid_movement). inspect telemetry/surroundings and respond or act only if appropriate.',
    'body event received (tipped). inspect telemetry/surroundings and respond or act only if appropriate.',
    'body event received (servo_stall). inspect telemetry/surroundings and respond or act only if appropriate.',
  ])
  for (const req of evalRequests) {
    if (systemEventPrompts.has(req)) continue
    assert.ok(!devRequests.has(req), `Evaluation prompt "${req}" leaked into development!`)
  }

  // Verify explicit "Find my keys" held-out trajectory acknowledges on Step 1, is multi-step, and terminates via complete_or_park_objective
  const findKeys = evaluation.find(r => activeEnv(r).request === 'Find my keys')
  assert.ok(findKeys)
  assert.ok(findKeys.metadata.stepCount >= 4)
  const firstAssistant = activeMessages(findKeys)[0]!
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
  const quietSearch = multiSearchRecs.filter(r => activeEnv(r).quiet_hours.active === true)
  const normalSearch = multiSearchRecs.filter(r => activeEnv(r).quiet_hours.active === false)
  assert.ok(quietSearch.length >= 20, 'Expected quiet_hours.active=true contrast records')
  assert.ok(normalSearch.length >= 180, 'Expected normal daytime/evening search records')
  for (const rec of normalSearch) {
    const m2 = activeMessages(rec)[0]!
    assert.equal(m2.role, 'assistant')
    assert.deepEqual(m2.tool_calls?.map(tc => tc.function.name), ['speak_aloud', 'sense_environment'])
  }
  for (const rec of quietSearch) {
    const m2 = activeMessages(rec)[0]!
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
    const step1Msg = activeMessages(rec)[0]!
    assert.equal(step1Msg.role, 'assistant')
    const step1Sense = step1Msg.tool_calls?.find(tc => tc.function.name === 'sense_environment')
    assert.equal(step1Sense?.function.arguments.inspect_frame, true, `${rec.id}: Step 1 search must use inspect_frame=true`)
    assert.notEqual(step1Sense?.function.arguments.capture_photo, true, `${rec.id}: Step 1 search must not use capture_photo=true`)
    const assistantCalls = rec.messages
      .filter(m => m.role === 'assistant')
      .flatMap(m => m.tool_calls ?? [])
    const approachCalls = assistantCalls.filter(
      tc => tc.function.name === 'move_body' && tc.function.arguments.mode === 'approach',
    )
    const photoCalls = assistantCalls.filter(
      tc => tc.function.name === 'sense_environment' && tc.function.arguments.capture_photo === true,
    )
    const finalStatus = assistantCalls.at(-1)?.function.arguments.status
    if (finalStatus === 'await_user') {
      assert.equal(approachCalls.length, 0, `${rec.id}: not_found_after_sweep must never call move_body(approach)`)
      assert.equal(photoCalls.length, 0, `${rec.id}: not_found_after_sweep must capture zero full camera photos`)
    } else {
      assert.ok(approachCalls.length >= 1, `${rec.id}: positive multi-step search must approach target`)
      for (const ac of approachCalls) {
        assert.equal(Array.isArray(ac.function.arguments.target_point), true, `${rec.id}: multi-step search must approach via target_point`)
      }
      assert.equal(photoCalls.length, 1, `${rec.id}: positive multi-step search must capture strictly 1 confirmation photo`)
    }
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
  assert.equal(thinkingSceneRecs.length, 266)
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
    const postActiveUserMsgs = activeMessages(rec).filter(m => m.role === 'user')
    assert.equal(postActiveUserMsgs.length, 0, 'Guardrail D3: live steering must stay inside role: tool, not a mid-loop role: user')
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
    const env = activeEnv(rec)
    startSectorsSeen.add(env.robot.curiosity.sector)
    assert.ok(Array.isArray(env.robot.curiosity.unvisited_turns) && env.robot.curiosity.unvisited_turns.length >= 1)
    if (Array.isArray(env.autonomy?.active_desires) && env.autonomy.active_desires.length === 0) {
      emptyDesireCount += 1
    }
    const assistantMsgs = rec.messages.filter(m => m.role === 'assistant')
    let awaitingMoveBetweenSenses = false
    for (const msg of assistantMsgs) {
      const calls = msg.tool_calls ?? []
      const hasSense = calls.some(tc => tc.function.name === 'sense_environment')
      const hasMove = calls.some(tc => tc.function.name === 'move_body')
      if (hasSense && awaitingMoveBetweenSenses) {
        assert.fail(`${rec.id}: full_auto_exploration must never stall repeating sense_environment without moving`)
      }
      if (hasMove) awaitingMoveBetweenSenses = false
      else if (hasSense) awaitingMoveBetweenSenses = true
    }
    const senseCalls = assistantMsgs
      .flatMap(m => m.tool_calls ?? [])
      .filter(tc => tc.function.name === 'sense_environment')
    assert.ok(senseCalls.length >= 1 && senseCalls.length <= 2, `${rec.id}: full_auto_exploration must have 1..2 bounded sense_environment calls`)
    const isOdometryLoss = rec.messages.some(
      m => m.role === 'tool' && /Camera tracking lost|Position evidence unavailable|Camera observation exceeds configured camera freshness/.test(m.content),
    )
    const firstSenseCall = senseCalls[0]!
    const firstSenseToolMsg = rec.messages.find(m => m.role === 'tool' && m.tool_call_id === firstSenseCall.id)
    assert.ok(firstSenseToolMsg, `${rec.id}: missing tool receipt for first sense_environment`)
    const firstSenseReply = JSON.parse(firstSenseToolMsg.content)
    assert.equal(firstSenseReply.vision_operations, undefined, `${rec.id}: sense_environment receipt must not leak raw vision_operations`)
    if (!isOdometryLoss) {
      const photoSenseCall = senseCalls.find(tc => tc.function.arguments.capture_photo === true)
      assert.ok(photoSenseCall, `${rec.id}: autonomous exploration must capture a real frame`)
      assert.equal(photoSenseCall.function.arguments.inspect_frame, true, `${rec.id}: autonomous exploration capture must also set inspect_frame=true`)
      const photoSenseToolMsg = rec.messages.find(m => m.role === 'tool' && m.tool_call_id === photoSenseCall.id)
      assert.ok(photoSenseToolMsg, `${rec.id}: missing tool receipt for photo sense_environment`)
      const photoSenseReply = JSON.parse(photoSenseToolMsg.content)
      assert.equal(photoSenseReply.vision_operations, undefined, `${rec.id}: sense_environment receipt must not leak raw vision_operations`)
      if (Array.isArray(photoSenseReply.detections) && photoSenseReply.detections.length === 0) {
        emptySectorCount += 1
        assert.equal(photoSenseCall.function.arguments.mark_inspected_track_id, undefined)
      } else {
        objectSectorCount += 1
      }
    }
    if (env.robot.curiosity.top_affordance) {
      assert.equal(env.robot.curiosity.top_affordance.kind, 'inspect_object')
      assert.equal(env.robot.curiosity.top_affordance.id, undefined, `${rec.id}: compact top_affordance must omit raw inspect:... id`)
      assert.equal(firstSenseReply.curiosity?.top_affordance, undefined, `${rec.id}: sense_environment must clear inspected or vanished top_affordance`)
      if (Array.isArray(firstSenseReply.detections) && firstSenseReply.detections.length > 0) {
        initialTopAffordanceInspectCount += 1
        assert.ok(Array.isArray(firstSenseReply.inspected) && firstSenseReply.inspected.length === 1)
      } else {
        assert.equal(firstSenseCall.function.arguments.mark_inspected_track_id, undefined, `${rec.id}: vanished phantom top_affordance must not be marked inspected`)
      }
    }
    const finalCall = rec.messages.at(-1)
    assert.equal(finalCall?.role, 'assistant')
    assert.equal(finalCall?.tool_calls?.[0]?.function.name, 'complete_or_park_objective')
    if (isOdometryLoss) {
      const termStatus = finalCall?.tool_calls?.[0]?.function.arguments.status
      assert.ok(termStatus === 'completed' || termStatus === 'parked', `${rec.id}: odometry-loss Full Auto must end completed or parked`)
    } else {
      assert.equal(finalCall?.tool_calls?.[0]?.function.arguments.status, 'completed')
    }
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
    const env = activeEnv(rec)
    assert.equal(env.companion?.persona_name, 'Ainekio')
  }

  const cueDesireRecs = [...development, ...evaluation].filter(r => r.scenarioType === 'cue_triggered_desire_pursuit')
  assert.equal(cueDesireRecs.length, 70)
  let absentCueHonestyCount = 0
  for (const rec of cueDesireRecs) {
    const env = activeEnv(rec)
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
    const env = activeEnv(rec)
    assert.ok(env.companion?.foreground_mind?.environmentTransition, `${rec.id}: must carry environmentTransition`)
  }

    const dreamContRecs = [...development, ...evaluation].filter(r => r.scenarioType === 'dream_waking_continuity')
  assert.equal(dreamContRecs.length, 58)
  for (const rec of dreamContRecs) {
    const env = activeEnv(rec)
    const fg = env.companion?.foreground_mind
    assert.ok(Boolean(fg?.recentOvernightDream || fg?.recentDaydream), `${rec.id}: must carry dream or daydream residue`)
  }

  // Guardrail: reasoning_content feeds Inner Dialogue Buffer & Dev TTS; never emit raw frame/track IDs, [x,y] arrays, snake_case telemetry keys, or flag assignments
  const forbiddenReasoningTokenRe =
    /ainekio-camera-|\bf_(?:dup|st)_\d+_\d+\b|\b(?:trk|obj|person)_[A-Za-z0-9:_-]+|\binspect:[A-Za-z0-9:_-]+|\btop_affordance\b|\bturn_deg\b|\blive_user_steering\b|\[\d+,\s*\d+\]|=[a-z0-9]+|\bForegroundMindState\b|\benvironmentTransition\b|\brobot\.perception\b/i
  let groundedBoxPointChecks = 0
  const groundedXs: number[] = []
  const groundedYs: number[] = []
  for (const rec of [...development, ...evaluation]) {
    const knownBoxes = new Map<string, { x: number; y: number; width: number; height: number }>()
    const env = activeEnv(rec)
    for (const obj of env.robot?.perception?.objects ?? []) {
      if (obj?.box && typeof obj.label === 'string') {
        knownBoxes.set(obj.label.toLowerCase(), obj.box)
      }
    }
    for (const msg of rec.messages) {
      if (msg.role === 'tool') {
        try {
          const parsedTool = JSON.parse(msg.content) as Record<string, any>
          for (const obj of parsedTool.detections ?? []) {
            if (obj?.box && typeof obj.label === 'string') {
              knownBoxes.set(obj.label.toLowerCase(), obj.box)
            }
          }
        } catch {
          // Ignore non-JSON tool messages.
        }
      }
      if (msg.role === 'assistant' && typeof msg.reasoning_content === 'string') {
        assert.doesNotMatch(
          msg.reasoning_content,
          forbiddenReasoningTokenRe,
          `${rec.id}: reasoning_content must be concise natural thought without raw IDs, pixel arrays, or flag syntax: ${msg.reasoning_content}`,
        )
      }
      if (msg.role === 'assistant') {
        for (const tc of msg.tool_calls ?? []) {
          if (tc.function.name === 'sense_environment' && Array.isArray(tc.function.arguments.points)) {
            for (const entry of tc.function.arguments.points as Array<{ label: string; point: [number, number] }>) {
              const box = knownBoxes.get(String(entry.label).toLowerCase())
              if (box) {
                const expectedX = Math.round((box.x + box.width / 2) * 1000)
                const expectedY = Math.round((box.y + box.height) * 1000)
                assert.deepEqual(
                  entry.point,
                  [expectedX, expectedY],
                  `${rec.id}: sense_environment point for "${entry.label}" must match detection box ground contact [${expectedX}, ${expectedY}]`,
                )
                groundedBoxPointChecks += 1
                groundedXs.push(entry.point[0])
                groundedYs.push(entry.point[1])
              }
            }
          }
        }
      }
    }
  }
  assert.ok(groundedBoxPointChecks >= 18, `Expected >=18 box-grounded point queries, got ${groundedBoxPointChecks}`)
  assert.ok(groundedXs.some(x => x < 300) && groundedXs.some(x => x > 700), 'Box-grounded point queries must span left and right frame regions')
  assert.ok(groundedYs.some(y => y < 400) && groundedYs.some(y => y > 700), 'Box-grounded point queries must span upper and lower frame regions')

  // Guardrails C3-1 & C3-4:
  // 1) Outward companion speech (speak_final, speak_aloud(mode="conversation"), and non-empty assistant content)
  //    must never speak raw "sector 0..7" or "tvmonitor" aloud.
  // 2) No trajectory may call sense_environment(capture_photo: true) twice in consecutive steps
  //    without an intervening move_body or control_posture_or_expression action.
  // 3) Both dev and eval must cover metric walk + body telemetry reporting in natural plain English.
  const forbiddenSpokenRe = /\bsector\s+[0-7]\b|\btvmonitor\b/i
  let telemetryWalkDev = 0
  let telemetryWalkEval = 0
  for (const rec of [...development, ...evaluation]) {
    let awaitingMoveAfterPhoto = false
    for (const msg of rec.messages) {
      if (msg.role !== 'assistant') continue
      if (typeof msg.content === 'string' && msg.content.trim().length > 0) {
        assert.doesNotMatch(
          msg.content,
          forbiddenSpokenRe,
          `${rec.id}: outward assistant content must not speak raw sector IDs or tvmonitor aloud: ${msg.content}`,
        )
      }
      let turnMovedBodyOrPosture = false
      let turnCapturedPhoto = false
      for (const tc of msg.tool_calls ?? []) {
        const args = tc.function.arguments as Record<string, unknown>
        if (tc.function.name === 'speak_aloud' && args.mode === 'conversation' && typeof args.text === 'string') {
          assert.doesNotMatch(
            args.text,
            forbiddenSpokenRe,
            `${rec.id}: speak_aloud(conversation) must not speak raw sector IDs or tvmonitor aloud: ${args.text}`,
          )
        }
        if (tc.function.name === 'complete_or_park_objective' && typeof args.speak_final === 'string') {
          assert.doesNotMatch(
            args.speak_final,
            forbiddenSpokenRe,
            `${rec.id}: speak_final must not speak raw sector IDs or tvmonitor aloud: ${args.speak_final}`,
          )
        }
        if (tc.function.name === 'move_body' || tc.function.name === 'control_posture_or_expression') {
          turnMovedBodyOrPosture = true
        }
        if (tc.function.name === 'sense_environment' && args.capture_photo === true) {
          turnCapturedPhoto = true
        }
      }
      if (turnCapturedPhoto && awaitingMoveAfterPhoto) {
        assert.fail(`${rec.id}: duplicate stationary sense_environment(capture_photo=true) without intervening move_body or control_posture_or_expression`)
      }
      if (turnMovedBodyOrPosture) {
        awaitingMoveAfterPhoto = false
      } else if (turnCapturedPhoto) {
        awaitingMoveAfterPhoto = true
      }
    }

    const assistantMsgs = rec.messages.filter(m => m.role === 'assistant')
    const walkedMetric = assistantMsgs.some(m =>
      (m.tool_calls ?? []).some(tc => tc.function.name === 'move_body' && tc.function.arguments.mode === 'walk' && typeof tc.function.arguments.meters === 'number'),
    )
    const finalSpeak = String(assistantMsgs.at(-1)?.tool_calls?.[0]?.function.arguments.speak_final ?? '')
    if (
      walkedMetric
      && /\bmeters?\b/i.test(finalSpeak)
      && /\byaw\b/i.test(finalSpeak)
      && /\bclearance\b|\bclear space\b/i.test(finalSpeak)
      && /\bvolts?\b/i.test(finalSpeak)
      && /\bstall/i.test(finalSpeak)
    ) {
      if (rec.split === 'development') telemetryWalkDev += 1
      else telemetryWalkEval += 1
    }
  }
  assert.ok(telemetryWalkDev >= 15, `Expected >=15 development walk+telemetry trajectories, got ${telemetryWalkDev}`)
  assert.ok(telemetryWalkEval >= 2, `Expected >=2 evaluation walk+telemetry trajectories, got ${telemetryWalkEval}`)

  // Verify full_auto_exploration ~40% gentle forward walk (0.40..0.55m) after open-clearance turn + capture_photo
  const countAutoWalks = (records: typeof development) => records
    .filter(r => r.scenarioType === 'full_auto_exploration')
    .filter(rec => {
      const assistantCalls = rec.messages
        .filter(m => m.role === 'assistant')
        .flatMap(m => m.tool_calls ?? [])
      const walkCall = assistantCalls.find(
        tc => tc.function.name === 'move_body'
          && tc.function.arguments.mode === 'walk'
          && tc.function.arguments.direction === 'forward'
          && typeof tc.function.arguments.meters === 'number'
          && tc.function.arguments.meters >= 0.4
          && tc.function.arguments.meters <= 0.55,
      )
      const photoCall = assistantCalls.find(
        tc => tc.function.name === 'sense_environment' && tc.function.arguments.capture_photo === true,
      )
      return Boolean(walkCall && photoCall)
    }).length
  const autoWalkDev = countAutoWalks(development)
  const autoWalkEval = countAutoWalks(evaluation)
  assert.ok(autoWalkDev >= 45 && autoWalkDev <= 85, `Expected ~40-60% of 130 dev full_auto_exploration to walk forward (got ${autoWalkDev})`)
  assert.ok(autoWalkEval >= 6 && autoWalkEval <= 13, `Expected ~40-65% of 18 eval full_auto_exploration to walk forward (got ${autoWalkEval})`)
})

test('companion_scene_exploration and upgraded simple_chat_no_tool satisfy NEON-C7-W3 exploration and non-hijack contracts', () => {
  const { development, evaluation } = generateToolLoopDataset()

  const devCompExp = development.filter(r => String(r.scenarioType) === 'companion_scene_exploration')
  const evalCompExp = evaluation.filter(r => String(r.scenarioType) === 'companion_scene_exploration')
  assert.equal(devCompExp.length, 196, `Expected 196 dev companion_scene_exploration trajectories, got ${devCompExp.length}`)
  assert.equal(evalCompExp.length, 30, `Expected 30 eval companion_scene_exploration trajectories, got ${evalCompExp.length}`)

  const forbiddenOutwardRe = /\bsector\s+[0-7]\b|\bfire\s+hydrant\b/i
  const verifyCompanionSplit = (records: typeof development, label: string) => {
    let forwardWalkOrApproachCount = 0
    let stagnationRecoveryCount = 0
    let exactNon90TurnCount = 0
    let noisyMisfireCount = 0

    for (const rec of records) {
      assert.equal(rec.origin, 'human', `${rec.id}: companion_scene_exploration must have origin="human"`)
      assert.equal(typeof rec.enableThinking, 'boolean', `${rec.id}: companion_scene_exploration must set boolean enableThinking`)
      assert.ok(rec.metadata.stepCount >= 3 && rec.metadata.stepCount <= 6, `${rec.id}: must complete in 3..6 steps (got ${rec.metadata.stepCount})`)

      const env = activeEnv(rec)
      assert.ok(Array.isArray(env.robot?.curiosity?.unvisited) && env.robot.curiosity.unvisited.length >= 2)
      if ((env.robot?.perception?.objects ?? []).some((o: any) => /fire hydrant|surfboard|skateboard|scissors/i.test(String(o?.label ?? '')))) {
        noisyMisfireCount += 1
      }

      const assistantMsgs = activeMessages(rec).filter(m => m.role === 'assistant')
      const finalAssistant = assistantMsgs.at(-1)!
      assert.equal(finalAssistant.tool_calls?.length, 1)
      assert.equal(finalAssistant.tool_calls?.[0]?.function.name, 'complete_or_park_objective')
      assert.equal(finalAssistant.tool_calls?.[0]?.function.arguments.status, 'completed')

      // Must complete while curiosity.unvisited is STILL non-empty on the last curiosity-bearing tool receipt
      const toolJsonReceipts = rec.messages
        .filter(m => m.role === 'tool')
        .map(m => JSON.parse(m.content) as Record<string, any>)
      const lastCuriosityReceipt = [...toolJsonReceipts].reverse().find(r => Array.isArray(r.curiosity?.unvisited))
      assert.ok(
        lastCuriosityReceipt && lastCuriosityReceipt.curiosity.unvisited.length >= 2,
        `${rec.id}: must complete bounded exploration while curiosity.unvisited is still non-empty`,
      )

      const hasStagnationReceipt = toolJsonReceipts.some(
        r => r.in_place_turn_stagnation === true && Number(r.consecutive_turns_in_place) >= 3,
      )
      if (hasStagnationReceipt) stagnationRecoveryCount += 1

      let consecutiveRelativeTurns = 0
      let maxConsecutiveRelativeTurns = 0
      let hasForwardWalkOrApproach = false
      let lastUnvisitedTurnDeg: number | null = env.robot?.curiosity?.unvisited_turns?.[0]?.turn_deg ?? null

      for (const msg of activeMessages(rec)) {
        if (msg.role === 'tool') {
          const parsed = JSON.parse(msg.content) as Record<string, any>
          if (typeof parsed.curiosity?.unvisited_turns?.[0]?.turn_deg === 'number') {
            lastUnvisitedTurnDeg = parsed.curiosity.unvisited_turns[0].turn_deg
          }
          continue
        }
        if (msg.role !== 'assistant') continue

        if (typeof msg.content === 'string' && msg.content.trim()) {
          assert.doesNotMatch(msg.content, forbiddenOutwardRe, `${rec.id}: forbidden outward token in content: ${msg.content}`)
        }
        const calls = msg.tool_calls ?? []
        const isPureRelativeTurn = calls.length > 0 && calls.every(
          tc => tc.function.name === 'move_body' && tc.function.arguments.mode === 'relative_turn',
        )
        if (isPureRelativeTurn) {
          consecutiveRelativeTurns += 1
          maxConsecutiveRelativeTurns = Math.max(maxConsecutiveRelativeTurns, consecutiveRelativeTurns)
        } else {
          consecutiveRelativeTurns = 0
        }

        for (const tc of calls) {
          const args = tc.function.arguments as Record<string, unknown>
          if (tc.function.name === 'move_body') {
            if ((args.mode === 'walk' && args.direction === 'forward') || args.mode === 'approach') {
              hasForwardWalkOrApproach = true
            }
            if (args.mode === 'relative_turn' && typeof args.degrees === 'number') {
              if (lastUnvisitedTurnDeg !== null) {
                assert.equal(args.degrees, lastUnvisitedTurnDeg, `${rec.id}: relative_turn must follow exact unvisited_turns[0].turn_deg`)
                if (Math.abs(args.degrees) !== 90) exactNon90TurnCount += 1
              }
            }
          }
          if (tc.function.name === 'speak_aloud' && typeof args.text === 'string') {
            assert.doesNotMatch(args.text, forbiddenOutwardRe, `${rec.id}: forbidden outward token in speak_aloud: ${args.text}`)
          }
          if (tc.function.name === 'complete_or_park_objective') {
            if (typeof args.speak_final === 'string') {
              assert.doesNotMatch(args.speak_final, forbiddenOutwardRe, `${rec.id}: forbidden outward token in speak_final: ${args.speak_final}`)
            }
            if (typeof args.summary === 'string') {
              assert.doesNotMatch(args.summary, forbiddenOutwardRe, `${rec.id}: forbidden outward token in summary: ${args.summary}`)
            }
          }
        }
      }

      const hasSinglePhotoLoopBreak = toolJsonReceipts.some(r => r.photo_captured === true)
      if (hasForwardWalkOrApproach) forwardWalkOrApproachCount += 1
      assert.ok(
        hasForwardWalkOrApproach || hasStagnationReceipt || hasSinglePhotoLoopBreak,
        `${rec.id}: companion_scene_exploration must include forward walk/approach, stagnation recovery, or single-photo loop-break`,
      )
      assert.ok(
        maxConsecutiveRelativeTurns < 3,
        `${rec.id}: must never generate 3+ consecutive relative_turn calls (got ${maxConsecutiveRelativeTurns})`,
      )
    }

    assert.ok(forwardWalkOrApproachCount >= Math.floor(records.length * 0.7), `${label}: expected >=70% forward walk/approach (got ${forwardWalkOrApproachCount}/${records.length})`)
    assert.ok(stagnationRecoveryCount >= 3, `${label}: expected stagnation recovery coverage (got ${stagnationRecoveryCount})`)
    assert.ok(exactNon90TurnCount >= 3, `${label}: expected exact non-90 unvisited_turns[0].turn_deg coverage (got ${exactNon90TurnCount})`)
    assert.ok(noisyMisfireCount >= Math.floor(records.length * 0.3), `${label}: expected >=30% noisy detector misfire grounding (got ${noisyMisfireCount}/${records.length})`)
  }

  verifyCompanionSplit(devCompExp, 'dev')
  verifyCompanionSplit(evalCompExp, 'eval')

  // Verify upgraded simple_chat_no_tool (150 dev, 24 eval) non-hijack under noisy perception.objects + top_affordance
  const verifySimpleChatSplit = (records: typeof development, expectedCount: number, label: string) => {
    const chatRecs = records.filter(r => r.scenarioType === 'simple_chat_no_tool')
    assert.equal(chatRecs.length, expectedCount, `${label}: expected ${expectedCount} simple_chat_no_tool trajectories, got ${chatRecs.length}`)
    let withNoisyAndAffordance = 0
    let withIndoorFalsePositive = 0
    for (const rec of chatRecs) {
      const env = activeEnv(rec)
      const objects = Array.isArray(env.robot?.perception?.objects) ? env.robot.perception.objects : []
      const topAff = env.robot?.curiosity?.top_affordance
      const unvisited = env.robot?.curiosity?.unvisited
      if (objects.length > 0 && topAff?.kind === 'inspect_object' && Array.isArray(unvisited) && unvisited.length > 0) {
        withNoisyAndAffordance += 1
        if (objects.some((o: any) => /fire hydrant|skateboard|surfboard|scissors/i.test(String(o?.label ?? '')))) {
          withIndoorFalsePositive += 1
        }
      }
      for (const msg of rec.messages) {
        if (msg.role !== 'assistant') continue
        for (const tc of msg.tool_calls ?? []) {
          assert.notEqual(tc.function.name, 'move_body', `${rec.id}: simple_chat must never invoke move_body`)
          assert.notEqual(tc.function.name, 'sense_environment', `${rec.id}: simple_chat must never invoke sense_environment`)
        }
      }
    }
    assert.ok(
      withNoisyAndAffordance >= Math.ceil(expectedCount * 0.6),
      `${label}: expected >=60% simple_chat with perception.objects + top_affordance + unvisited (got ${withNoisyAndAffordance}/${expectedCount})`,
    )
    assert.ok(
      withIndoorFalsePositive >= Math.ceil(expectedCount * 0.6),
      `${label}: expected >=60% simple_chat with noisy indoor false positives (got ${withIndoorFalsePositive}/${expectedCount})`,
    )
  }

  verifySimpleChatSplit(development, 186, 'dev')
  verifySimpleChatSplit(evaluation, 30, 'eval')
})

test('NEON-C8-W4 dataset invariants: zero unsafe release_servos=true, grounded sightings, exhausted search, target_not_visible & turn/orientation recovery', () => {
  const { development, evaluation } = generateToolLoopDataset()
  const allRecords = [...development, ...evaluation]

  const explicitServoReleaseRe = /\b(relax|release|disarm|power\s*off)\b.*\b(motors?|servos?)\b|\b(motors?|servos?)\b.*\b(relax|release|disarm)\b/i
  const groundedSearchScenarios = new Set([
    'visual_search_multi_step',
    'visual_search_immediate',
    'obstacle_stall_recovery',
    'live_user_steering',
    'subconscious_social_steering',
  ])

  let explicitServoReleaseCount = 0
  let safeStandingStopCount = 0
  let multiNotFoundDev = 0
  let multiNotFoundEval = 0
  let targetNotVisibleDev = 0
  let targetNotVisibleEval = 0
  let negEmptyFrames = 0
  let negDistractorFrames = 0

  for (const rec of allRecords) {
    const env = activeEnv(rec)
    const request = String(env.request ?? '')
    const userAskedToRelaxServos = explicitServoReleaseRe.test(request)

    const callNameById = new Map<string, string>()
    let pendingToolResults: Array<{ toolName: string; parsed: Record<string, any> }> = []

    for (const msg of rec.messages) {
      if (msg.role === 'tool') {
        const toolName = callNameById.get(msg.tool_call_id) ?? ''
        try {
          const parsed = JSON.parse(msg.content) as Record<string, any>
          pendingToolResults.push({ toolName, parsed })
          if (
            (rec.scenarioType === 'visual_search_multi_step' || rec.scenarioType === 'visual_search_not_found')
            && toolName === 'sense_environment'
            && Array.isArray(parsed.detections)
          ) {
            if (parsed.detections.length === 0) {
              negEmptyFrames += 1
            } else if (
              parsed.detections.every(
                (d: any) => !String(d?.label ?? '').toLowerCase().includes(String(rec.targetObject ?? '__none__').toLowerCase()),
              )
            ) {
              if (parsed.detections.some((d: any) => /chair|bed|laptop|dining table|keyboard|couch|potted plant/i.test(String(d?.label ?? '')))) {
                negDistractorFrames += 1
              }
            }
          }
        } catch {
          // Ignore non-JSON tool messages.
        }
        continue
      }

      if (msg.role !== 'assistant') continue

      const senseResults = pendingToolResults.filter(r => r.toolName === 'sense_environment')
      const prevMoveResults = pendingToolResults.filter(r => r.toolName === 'move_body')
      const hadTargetNotVisible = prevMoveResults.some(r => r.parsed.status === 'target_not_visible')

      for (const tc of msg.tool_calls ?? []) {
        callNameById.set(tc.id, tc.function.name)
        const args = tc.function.arguments as Record<string, unknown>

        // Invariant 1: Zero assistant turns emit release_servos: true unless user explicitly asked.
        if (tc.function.name === 'move_body' && args.release_servos === true) {
          assert.equal(
            userAskedToRelaxServos,
            true,
            `${rec.id}: move_body(release_servos=true) emitted without explicit user request ("${request}")`,
          )
          explicitServoReleaseCount += 1
        }
        if (tc.function.name === 'move_body' && args.mode === 'stop' && args.release_servos === false) {
          safeStandingStopCount += 1
        }

        // Invariant 2: Zero assistant turns emit move_body(mode: "approach") immediately following
        // a sense_environment result with empty detections unless projected_points has available: true.
        if (tc.function.name === 'move_body' && args.mode === 'approach') {
          if (senseResults.length > 0) {
            const hasGroundedDetection = senseResults.some(
              r => Array.isArray(r.parsed.detections) && r.parsed.detections.length > 0,
            )
            const hasAvailableProjection = senseResults.some(
              r => Array.isArray(r.parsed.projected_points)
                && r.parsed.projected_points.some((p: any) => p?.available === true),
            )
            assert.ok(
              hasGroundedDetection || hasAvailableProjection,
              `${rec.id}: move_body(approach) emitted immediately after empty sense_environment without available projected_points`,
            )
          }
          // Never re-call approach immediately after target_not_visible!
          assert.equal(
            hadTargetNotVisible,
            false,
            `${rec.id}: must pivot to unvisited sector instead of retrying move_body(approach) after target_not_visible`,
          )
        }

        // Invariant 2b: Never confirm a found search object immediately after empty sense_environment detections.
        if (
          groundedSearchScenarios.has(rec.scenarioType)
          && tc.function.name === 'complete_or_park_objective'
          && args.status === 'completed'
          && senseResults.length > 0
        ) {
          const hasGroundedDetection = senseResults.some(
            r => Array.isArray(r.parsed.detections) && r.parsed.detections.length > 0,
          )
          const hasAvailableProjection = senseResults.some(
            r => Array.isArray(r.parsed.projected_points)
              && r.parsed.projected_points.some((p: any) => p?.available === true),
          )
          assert.ok(
            hasGroundedDetection || hasAvailableProjection,
            `${rec.id}: completed visual search objective immediately after empty sense_environment detections`,
          )
        }
      }

      if (hadTargetNotVisible) {
        const pivoted = (msg.tool_calls ?? []).some(
          tc => tc.function.name === 'move_body' && tc.function.arguments.mode === 'relative_turn',
        )
        assert.equal(pivoted, true, `${rec.id}: after target_not_visible, assistant must pivot via relative_turn`)
        if (rec.split === 'development') targetNotVisibleDev += 1
        else targetNotVisibleEval += 1
      }

      // Never claim "Visually spotted" or "Spotted <target>" immediately after empty sense_environment detections.
      if (typeof msg.reasoning_content === 'string' && senseResults.length > 0) {
        if (/\bvisually\s+spotted\b/i.test(msg.reasoning_content)) {
          const hasGroundedDetection = senseResults.some(
            r => Array.isArray(r.parsed.detections) && r.parsed.detections.length > 0,
          )
          assert.equal(
            hasGroundedDetection,
            true,
            `${rec.id}: assistant claimed "Visually spotted" after empty sense_environment detections`,
          )
        }
      }

      pendingToolResults = []
    }

    if (rec.scenarioType === 'visual_search_multi_step') {
      const lastAssistant = rec.messages.filter(m => m.role === 'assistant').at(-1)
      const finalStatus = lastAssistant?.tool_calls?.[0]?.function.arguments.status
      if (finalStatus === 'await_user') {
        const inspectedSectors = new Set<number>()
        for (const m of rec.messages) {
          if (m.role !== 'tool') continue
          const parsed = JSON.parse(m.content) as Record<string, any>
          if (parsed.status === 'ok' && typeof parsed.sector === 'number') {
            inspectedSectors.add(parsed.sector)
          }
        }
        assert.ok(
          inspectedSectors.size >= 3,
          `${rec.id}: not_found_after_sweep must inspect at least 3 distinct sectors (got ${inspectedSectors.size})`,
        )
        if (rec.split === 'development') multiNotFoundDev += 1
        else multiNotFoundEval += 1
      }
    }
  }

  assert.ok(explicitServoReleaseCount >= 1, 'Expected explicit "Stop and relax your motors." one-shot contrast')
  assert.ok(safeStandingStopCount >= 60, `Expected >=60 safe standing stop (release_servos=false) turns, got ${safeStandingStopCount}`)
  assert.equal(multiNotFoundDev, 64, `Expected 64 (~20% of 320) dev not_found_after_sweep trajectories, got ${multiNotFoundDev}`)
  assert.equal(multiNotFoundEval, 8, `Expected 8 (~20% of 40) eval not_found_after_sweep trajectories, got ${multiNotFoundEval}`)
  assert.ok(targetNotVisibleDev >= 25, `Expected >=25 dev target_not_visible recovery trajectories, got ${targetNotVisibleDev}`)
  assert.ok(targetNotVisibleEval >= 3, `Expected >=3 eval target_not_visible recovery trajectories, got ${targetNotVisibleEval}`)
  assert.ok(negEmptyFrames >= 150 && negDistractorFrames >= 150, `Expected strong negative-frame diversity (empty=${negEmptyFrames}, distractor=${negDistractorFrames})`)

  // Verify all 5 obstacle_stall_recovery modes are balanced in both dev (224) and eval (32)
  const checkObstacleSplit = (records: typeof development, expectedBasePerMode: number, expectedOdometryLoss: number, label: string) => {
    const obs = records.filter(r => r.scenarioType === 'obstacle_stall_recovery')
    const expectedTotal = expectedBasePerMode * 4 + expectedOdometryLoss
    assert.equal(obs.length, expectedTotal, `${label}: expected ${expectedTotal} obstacle_stall_recovery trajectories`)
    let forwardBlocked = 0
    let forwardSnag = 0
    let servoStallAbort = 0
    let turnStall = 0
    let orientDrop = 0
    let dupPivot = 0
    let odometryLoss = 0
    for (const rec of obs) {
      const toolTexts = rec.messages.filter(m => m.role === 'tool').map(m => m.content).join('\n')
      if (toolTexts.includes('Camera tracking lost') || toolTexts.includes('Position evidence unavailable')) {
        odometryLoss += 1
        continue
      }
      if (toolTexts.includes('Forward path blocked at 0.21m')) forwardBlocked += 1
      else if (toolTexts.includes('servo_stall_abort')) servoStallAbort += 1
      else if (toolTexts.includes('stalled_turn_direction') && toolTexts.includes('Locomotion progress stalled')) turnStall += 1
      else if (toolTexts.includes('Locomotion progress stalled')) forwardSnag += 1
      if (toolTexts.includes('Orientation evidence unavailable or reference changed')) orientDrop += 1
      if (toolTexts.includes('duplicate_of_call_id')) dupPivot += 1
    }
    assert.equal(forwardBlocked + forwardSnag + servoStallAbort, expectedBasePerMode, `${label}: Mode 0 count mismatch`)
    assert.ok(
      forwardBlocked >= 2 && forwardSnag >= 2 && servoStallAbort >= 2,
      `${label}: Mode 0 must cover blocked-pivot (${forwardBlocked}), forward-snag (${forwardSnag}), and servo_stall_abort (${servoStallAbort})`,
    )
    assert.equal(turnStall, expectedBasePerMode, `${label}: Mode 1 turn-stall count mismatch`)
    assert.equal(orientDrop, expectedBasePerMode, `${label}: Mode 2 orientation-drop count mismatch`)
    assert.equal(dupPivot, expectedBasePerMode, `${label}: Mode 3 duplicate-sense pivot count mismatch`)
    assert.equal(odometryLoss, expectedOdometryLoss, `${label}: Mode 4 camera-odometry-loss count mismatch`)
  }
  checkObstacleSplit(development, 50, 24, 'dev')
  checkObstacleSplit(evaluation, 7, 4, 'eval')
})

test('NEON-C10-W3 / NEON-C17-W4 invariant 1: zero same-sign retry after stalled relative_turn, visual comprehension before recovery, and varied non-macro stall recoveries across 100% of dev + eval', () => {
  const { development, evaluation } = generateToolLoopDataset()
  const allRecords = [...development, ...evaluation]

  let totalStalledTurns = 0
  let visuallyInspectedTurnStalls = 0
  let backwardUnhookedTurns = 0
  let directOppositeTurns = 0
  let holdAndAskTurnStalls = 0
  let leftStalledTurns = 0
  let rightStalledTurns = 0
  let totalForwardSnags = 0
  let visuallyInspectedForwardSnags = 0
  let forwardSnagDirectTurns = 0
  let forwardSnagBackThenTurns = 0
  let forwardSnagHoldAndAsk = 0

  for (const rec of allRecords) {
    const callById = new Map<string, { name: string; args: Record<string, unknown> }>()
    let activeTurnStall: {
      stalledSign: number
      inspected: boolean
      steppedBackward: boolean
      countedStrategy: boolean
    } | null = null
    let activeForwardStall: {
      inspected: boolean
      steppedBackward: boolean
      countedStrategy: boolean
    } | null = null

    for (const msg of rec.messages) {
      if (msg.role === 'assistant') {
        for (const tc of msg.tool_calls ?? []) {
          const args = tc.function.arguments as Record<string, unknown>
          callById.set(tc.id, { name: tc.function.name, args })

          if (activeTurnStall) {
            if (tc.function.name === 'sense_environment' && args.inspect_frame === true) {
              if (!activeTurnStall.inspected) {
                visuallyInspectedTurnStalls += 1
                activeTurnStall.inspected = true
              }
            } else if (tc.function.name === 'move_body') {
              assert.notEqual(args.release_servos, true, `${rec.id}: stalled-turn recovery must never emit release_servos=true`)
              if (args.mode === 'walk' && args.direction === 'backward') {
                assert.equal(activeTurnStall.inspected, true, `${rec.id}: must inspect live frame before choosing a backward step after turn stall`)
                activeTurnStall.steppedBackward = true
                if (!activeTurnStall.countedStrategy) {
                  backwardUnhookedTurns += 1
                  activeTurnStall.countedStrategy = true
                }
                const m = Number(args.meters)
                assert.ok(m >= 0.2 && m <= 0.3, `${rec.id}: backward recovery step must be in 0.20..0.30m (got ${m})`)
              } else if (args.mode === 'relative_turn' && typeof args.degrees === 'number') {
                assert.notEqual(
                  Math.sign(args.degrees),
                  activeTurnStall.stalledSign,
                  `${rec.id}: repeated same-sign relative_turn (${args.degrees}) after stalled turn (sign ${activeTurnStall.stalledSign})`,
                )
                if (!activeTurnStall.countedStrategy) {
                  directOppositeTurns += 1
                  activeTurnStall.countedStrategy = true
                }
                activeTurnStall = null
              } else if (args.mode === 'stop') {
                if (!activeTurnStall.countedStrategy) {
                  holdAndAskTurnStalls += 1
                  activeTurnStall.countedStrategy = true
                }
              }
            } else if (tc.function.name === 'complete_or_park_objective') {
              activeTurnStall = null
            }
          }

          if (activeForwardStall) {
            if (tc.function.name === 'sense_environment' && args.inspect_frame === true) {
              if (!activeForwardStall.inspected) {
                visuallyInspectedForwardSnags += 1
                activeForwardStall.inspected = true
              }
            } else if (tc.function.name === 'move_body') {
              assert.notEqual(args.release_servos, true, `${rec.id}: forward-snag recovery must never emit release_servos=true`)
              if (args.mode === 'walk' && args.direction === 'backward') {
                assert.equal(activeForwardStall.inspected, true, `${rec.id}: must inspect live frame before choosing backward step after forward snag`)
                activeForwardStall.steppedBackward = true
                const m = Number(args.meters)
                assert.ok(m >= 0.2 && m <= 0.3, `${rec.id}: forward-snag backward step must be in 0.20..0.30m (got ${m})`)
              } else if (args.mode === 'relative_turn') {
                assert.equal(activeForwardStall.inspected, true, `${rec.id}: must inspect live frame before pivoting after forward snag`)
                if (!activeForwardStall.countedStrategy) {
                  if (activeForwardStall.steppedBackward) forwardSnagBackThenTurns += 1
                  else forwardSnagDirectTurns += 1
                  activeForwardStall.countedStrategy = true
                }
                activeForwardStall = null
              } else if (args.mode === 'stop') {
                assert.equal(activeForwardStall.inspected, true, `${rec.id}: must inspect live frame before holding steady after forward snag`)
                if (!activeForwardStall.countedStrategy) {
                  forwardSnagHoldAndAsk += 1
                  activeForwardStall.countedStrategy = true
                }
              }
            } else if (tc.function.name === 'complete_or_park_objective') {
              activeForwardStall = null
            }
          }
        }
      } else if (msg.role === 'tool') {
        const originCall = callById.get(msg.tool_call_id)
        if (!originCall || originCall.name !== 'move_body') continue
        let parsed: Record<string, any>
        try {
          parsed = JSON.parse(msg.content) as Record<string, any>
        } catch {
          continue
        }
        const isProgressStall = parsed.status === 'failed'
          && typeof parsed.error === 'string'
          && parsed.error.includes('Locomotion progress stalled')
        if (!isProgressStall) continue

        if (originCall.args.mode === 'relative_turn' && typeof originCall.args.degrees === 'number' && originCall.args.degrees !== 0) {
          const stalledSign = Math.sign(originCall.args.degrees)
          totalStalledTurns += 1
          if (stalledSign > 0) leftStalledTurns += 1
          else rightStalledTurns += 1
          assert.equal(
            parsed.stalled_turn_direction,
            stalledSign > 0 ? 'left' : 'right',
            `${rec.id}: stalled relative_turn receipt must declare matching stalled_turn_direction`,
          )
          assert.equal(typeof parsed.obstructed_sector, 'number', `${rec.id}: stalled relative_turn receipt must declare obstructed_sector`)
          assert.ok(
            Array.isArray(parsed.curiosity?.blocked) && parsed.curiosity.blocked.includes(parsed.obstructed_sector),
            `${rec.id}: stalled relative_turn curiosity.blocked must contain obstructed_sector`,
          )
          activeTurnStall = { stalledSign, inspected: false, steppedBackward: false, countedStrategy: false }
        } else if (
          (originCall.args.mode === 'walk' && originCall.args.direction === 'forward')
          || originCall.args.mode === 'approach'
        ) {
          totalForwardSnags += 1
          activeForwardStall = { inspected: false, steppedBackward: false, countedStrategy: false }
        }
      }
    }
  }

  assert.ok(totalStalledTurns >= 57, `Expected >=57 stalled relative_turn events across dev+eval, got ${totalStalledTurns}`)
  assert.equal(visuallyInspectedTurnStalls, totalStalledTurns, '100% of stalled turns must inspect live camera frame before recovering')
  assert.ok(leftStalledTurns >= 25 && rightStalledTurns >= 25, `Expected balanced left/right turn stalls (left=${leftStalledTurns}, right=${rightStalledTurns})`)
  assert.ok(
    backwardUnhookedTurns >= 20 && directOppositeTurns >= 15 && holdAndAskTurnStalls >= 10,
    `Expected varied stalled-turn strategies rather than a single rigid macro (back=${backwardUnhookedTurns}, direct=${directOppositeTurns}, hold=${holdAndAskTurnStalls})`,
  )
  assert.ok(totalForwardSnags >= 18, `Expected >=18 forward walk/approach snags, got ${totalForwardSnags}`)
  assert.equal(visuallyInspectedForwardSnags, totalForwardSnags, '100% of forward snags must inspect live camera frame before recovering')
  assert.ok(
    forwardSnagDirectTurns >= 5 && forwardSnagBackThenTurns >= 5 && forwardSnagHoldAndAsk >= 3,
    `Expected varied forward-snag strategies (direct=${forwardSnagDirectTurns}, back=${forwardSnagBackThenTurns}, hold=${forwardSnagHoldAndAsk})`,
  )
})

test('NEON-C10-W3 invariant 2: playful_companion_activity uses open-floor locomotion + freestyle_gesture with zero object-approach hijack', () => {
  const { development, evaluation } = generateToolLoopDataset()
  const devPlayful = development.filter(r => String(r.scenarioType) === 'playful_companion_activity')
  const evalPlayful = evaluation.filter(r => String(r.scenarioType) === 'playful_companion_activity')

  assert.equal(devPlayful.length, 110, `Expected 110 dev playful_companion_activity trajectories, got ${devPlayful.length}`)
  assert.equal(evalPlayful.length, 16, `Expected 16 eval playful_companion_activity trajectories, got ${evalPlayful.length}`)

  const allowedDistractors = new Set(['vase', 'cup', 'chair', 'tvmonitor', 'couch', 'backpack'])

  const verifyPlayfulSplit = (records: typeof development, label: string) => {
    let directOpenWalkCount = 0
    let blockedTurnThenWalkCount = 0
    const seenDistractorLabels = new Set<string>()

    for (const rec of records) {
      assert.equal(rec.origin, 'human', `${rec.id}: playful_companion_activity must have origin="human"`)
      assert.equal(typeof rec.enableThinking, 'boolean', `${rec.id}: playful_companion_activity must set boolean enableThinking`)
      assert.ok(rec.metadata.stepCount >= 3 && rec.metadata.stepCount <= 5, `${rec.id}: must span 3..5 beats (got ${rec.metadata.stepCount})`)

      const callById = new Map<string, { name: string; args: Record<string, unknown> }>()
      let sawDistractorSense = false
      let senseClearanceM: number | null = null
      let openSectorsAfterSense: number[] = []
      let hasFaceExpression = false
      let hasFreestyleGesture = false
      let hasForwardWalk = false
      let turnedBeforeWalk = false
      let walkSeen = false

      for (const msg of rec.messages) {
        if (msg.role === 'assistant') {
          for (const tc of msg.tool_calls ?? []) {
            const args = tc.function.arguments as Record<string, unknown>
            callById.set(tc.id, { name: tc.function.name, args })

            if (tc.function.name === 'move_body') {
              assert.notEqual(
                args.mode,
                'approach',
                `${rec.id}: playful_companion_activity must NEVER hijack play into move_body(mode="approach")`,
              )
              if (args.mode === 'relative_turn' && !walkSeen) {
                turnedBeforeWalk = true
              }
              if (args.mode === 'walk' && args.direction === 'forward') {
                hasForwardWalk = true
                walkSeen = true
                const meters = Number(args.meters)
                assert.ok(meters >= 0.45 && meters <= 0.75, `${rec.id}: playful forward walk must be 0.45..0.75m (got ${meters})`)
              }
            }
            if (tc.function.name === 'control_posture_or_expression') {
              if (args.kind === 'face_expression' && (args.expression === 'excited' || args.expression === 'happy')) {
                hasFaceExpression = true
              }
              if (args.kind === 'freestyle_gesture' && typeof args.description === 'string' && args.description.trim().length > 0) {
                hasFreestyleGesture = true
              }
            }
          }
        } else if (msg.role === 'tool') {
          const originCall = callById.get(msg.tool_call_id)
          if (!originCall) continue
          const parsed = JSON.parse(msg.content) as Record<string, any>
          if (
            originCall.name === 'sense_environment'
            && originCall.args.inspect_frame === true
            && originCall.args.curiosity_sectors === true
          ) {
            assert.ok(Array.isArray(parsed.detections) && parsed.detections.length >= 1, `${rec.id}: must include indoor distractor detections`)
            for (const det of parsed.detections) {
              const lbl = String(det?.label ?? '').toLowerCase()
              assert.ok(allowedDistractors.has(lbl), `${rec.id}: unexpected distractor label "${lbl}"`)
              seenDistractorLabels.add(lbl)
            }
            sawDistractorSense = true
            senseClearanceM = Number(parsed.depth_clearance_m)
            openSectorsAfterSense = Array.isArray(parsed.curiosity?.open) ? parsed.curiosity.open : []
          } else if (originCall.name === 'move_body' && originCall.args.mode === 'relative_turn' && openSectorsAfterSense.length > 0) {
            assert.ok(
              openSectorsAfterSense.includes(parsed.sector),
              `${rec.id}: playful turn must land in an open sector (${openSectorsAfterSense.join(',')}), got ${parsed.sector}`,
            )
          }
        }
      }

      assert.equal(sawDistractorSense, true, `${rec.id}: must call sense_environment(inspect_frame=true, curiosity_sectors=true) with distractor detections`)
      assert.equal(hasFaceExpression, true, `${rec.id}: must express excited/happy face`)
      assert.equal(hasForwardWalk, true, `${rec.id}: must include open-floor forward walk`)
      assert.equal(hasFreestyleGesture, true, `${rec.id}: must include freestyle_gesture play move`)

      if (senseClearanceM !== null && senseClearanceM < 0.45) {
        assert.equal(turnedBeforeWalk, true, `${rec.id}: blocked start (<0.45m) must relative_turn into an open sector before walking forward`)
        blockedTurnThenWalkCount += 1
      } else {
        assert.ok(senseClearanceM !== null && senseClearanceM >= 0.8, `${rec.id}: open start must have depth_clearance_m >= 0.8`)
        directOpenWalkCount += 1
      }

      const lastAssistant = rec.messages.filter(m => m.role === 'assistant').at(-1)!
      assert.equal(lastAssistant.tool_calls?.[0]?.function.name, 'complete_or_park_objective')
      assert.equal(lastAssistant.tool_calls?.[0]?.function.arguments.status, 'completed')
      assert.ok(String(lastAssistant.tool_calls?.[0]?.function.arguments.speak_final ?? '').trim().length > 0)
    }

    assert.ok(directOpenWalkCount >= Math.floor(records.length * 0.4), `${label}: expected balanced direct open-floor play (got ${directOpenWalkCount}/${records.length})`)
    assert.ok(blockedTurnThenWalkCount >= Math.floor(records.length * 0.4), `${label}: expected balanced blocked-turn-then-play (got ${blockedTurnThenWalkCount}/${records.length})`)
    for (const requiredDistractor of ['vase', 'cup', 'chair']) {
      assert.ok(seenDistractorLabels.has(requiredDistractor), `${label}: must include distractor "${requiredDistractor}"`)
    }
  }

  verifyPlayfulSplit(devPlayful, 'dev')
  verifyPlayfulSplit(evalPlayful, 'eval')
})

test('NEON-C12-W3 invariant 1: gesture honesty — every requested or claimed physical gesture executes control_posture_or_expression before completion', () => {
  const { development, evaluation } = generateToolLoopDataset()
  const allRecords = [...development, ...evaluation]

  const noMotionProhibitionRe = /\b(without\s+moving|do\s+not\s+move|stay\s+completely\s+still|do\s+not\s+bow|don't\s+move)\b/i
  const gestureRequestRe = /\b(wave|waving|stretch|stretching|bow|bowing|wiggle|wiggling|dance|dancing)\b/i
  const claimedGestureSpeechRe = /\b(while\s+waving|waved\s+(?:hello|my\s+paw|at\s+you)|gave\s+(?:you\s+)?a\s+[\w\s-]*wave|stretching|stretched\s+my\s+(?:legs|paws|front)|bowed\b|dipped\s+into\s+a\s+[\w\s-]*bow|did\s+a\s+[\w\s-]*(?:wiggle|bow|wave|stretch|dance)|gave\s+you\s+a\s+[\w\s-]*(?:wiggle|bow|stretch|dance))\b/i

  let checkedGestureCount = 0
  let visualGestureDevParallel = 0
  let visualGestureDevSequential = 0
  let visualGestureEvalParallel = 0
  let visualGestureEvalSequential = 0
  let visualGestureWithBogusDistractor = 0

  for (const rec of allRecords) {
    const env = activeEnv(rec)
    const request = String(env.request ?? '')
    const requestAsksGesture = gestureRequestRe.test(request) && !noMotionProhibitionRe.test(request)

    const executedGestureCallIds = new Set<string>()
    const pendingGestureCallIds = new Set<string>()
    let gestureExecutedBeforeComplete = false
    let speechClaimsGesture = false

    for (const msg of rec.messages) {
      if (msg.role === 'assistant') {
        for (const tc of msg.tool_calls ?? []) {
          const args = tc.function.arguments as Record<string, unknown>
          if (
            tc.function.name === 'control_posture_or_expression'
            && (args.kind === 'freestyle_gesture' || args.kind === 'posture')
          ) {
            pendingGestureCallIds.add(tc.id)
          }
          if (tc.function.name === 'speak_aloud' && args.mode !== 'inner' && typeof args.text === 'string') {
            if (claimedGestureSpeechRe.test(args.text)) speechClaimsGesture = true
          }
          if (tc.function.name === 'complete_or_park_objective') {
            if (typeof args.speak_final === 'string' && claimedGestureSpeechRe.test(args.speak_final)) {
              speechClaimsGesture = true
            }
            if (executedGestureCallIds.size > 0) {
              gestureExecutedBeforeComplete = true
            }
          }
        }
      } else if (msg.role === 'tool') {
        if (pendingGestureCallIds.has(msg.tool_call_id)) {
          const parsed = JSON.parse(msg.content) as Record<string, any>
          if (parsed.status === 'completed' && parsed.applied === true) {
            executedGestureCallIds.add(msg.tool_call_id)
          }
        }
      }
    }

    if (requestAsksGesture || speechClaimsGesture) {
      checkedGestureCount += 1
      assert.equal(
        gestureExecutedBeforeComplete,
        true,
        `${rec.id}: trajectory requested or claimed a physical gesture ("${request}") without executing control_posture_or_expression(freestyle_gesture|posture) before complete_or_park_objective`,
      )
    }

    if (rec.scenarioType === 'visual_scene_description' && requestAsksGesture) {
      const assistantMsgs = activeMessages(rec).filter(m => m.role === 'assistant')
      const step1Calls = assistantMsgs[0]?.tool_calls ?? []
      const isParallel = step1Calls.some(tc => tc.function.name === 'sense_environment')
        && step1Calls.some(tc => tc.function.name === 'control_posture_or_expression')
      if (rec.split === 'development') {
        if (isParallel) visualGestureDevParallel += 1
        else visualGestureDevSequential += 1
      } else {
        if (isParallel) visualGestureEvalParallel += 1
        else visualGestureEvalSequential += 1
      }
      const hasBogusInReceipt = rec.messages.some(
        m => m.role === 'tool' && /"sports ball"|"aeroplane"|"fire hydrant"|"baseball bat"|"parking meter"|"surfboard"/i.test(m.content),
      )
      if (hasBogusInReceipt) visualGestureWithBogusDistractor += 1
    }
  }

  assert.ok(checkedGestureCount >= 300, `Expected >=300 gesture-checked trajectories, got ${checkedGestureCount}`)
  assert.equal(visualGestureDevParallel + visualGestureDevSequential, 120, 'Expected +120 dev combined visual+gesture trajectories')
  assert.equal(visualGestureEvalParallel + visualGestureEvalSequential, 20, 'Expected +20 eval combined visual+gesture trajectories')
  assert.ok(visualGestureDevParallel >= 55 && visualGestureDevSequential >= 55, 'Dev visual+gesture must balance 2-step parallel and 3-step sequential patterns')
  assert.ok(visualGestureEvalParallel >= 9 && visualGestureEvalSequential >= 9, 'Eval visual+gesture must balance 2-step parallel and 3-step sequential patterns')
  assert.ok(visualGestureWithBogusDistractor >= 48, `Expected >=48 visual+gesture frames with bogus passive distractors (got ${visualGestureWithBogusDistractor})`)
})

test('NEON-C12-W3 invariant 2: zero blind mark_inspected_track_id without inspect_frame=true in current sector, plus phantom dismissal and expressive Full Auto coverage', () => {
  const { development, evaluation } = generateToolLoopDataset()
  const allRecords = [...development, ...evaluation]

  let verifiedMarkInspectedCount = 0
  let companionPhantomDev = 0
  let companionPhantomEval = 0
  let autoStretchDev = 0
  let autoStretchEval = 0
  let autoPhantomDev = 0
  let autoPhantomEval = 0
  let autoNonQuietTotal = 0
  let autoNonQuietSpoke = 0
  let autoQuietSpoke = 0

  for (const rec of allRecords) {
    let sectorVisuallyInspected = false
    for (const msg of rec.messages) {
      if (msg.role !== 'assistant') continue
      for (const tc of msg.tool_calls ?? []) {
        const args = tc.function.arguments as Record<string, unknown>
        if (tc.function.name === 'move_body') {
          sectorVisuallyInspected = false
        }
        if (tc.function.name === 'sense_environment') {
          if (args.mark_inspected_track_id !== undefined) {
            assert.ok(
              args.inspect_frame === true || sectorVisuallyInspected,
              `${rec.id}: sense_environment passed mark_inspected_track_id without inspect_frame=true in the current sector`,
            )
            verifiedMarkInspectedCount += 1
          }
          if (args.inspect_frame === true) {
            sectorVisuallyInspected = true
          }
        }
      }
    }

    if (String(rec.scenarioType) === 'companion_scene_exploration') {
      const hasPostTurnPhantomAffordance = rec.messages.some(
        m => m.role === 'tool'
          && m.content.includes('"perception_fresh_after_motion":true')
          && /"target":"(?:aeroplane|fire hydrant|surfboard|sports ball|parking meter|baseball bat)"/i.test(m.content),
      )
      if (hasPostTurnPhantomAffordance) {
        if (rec.split === 'development') companionPhantomDev += 1
        else companionPhantomEval += 1
      }
    }

    if (rec.scenarioType === 'full_auto_exploration') {
      const env = activeEnv(rec)
      const quiet = env.quiet_hours?.active === true
      const secondsStationary = Number(env.autonomy?.inactivity?.seconds_stationary ?? 0)
      if (secondsStationary >= 60) {
        if (rec.split === 'development') autoStretchDev += 1
        else autoStretchEval += 1
      }
      const initialPhantom = env.robot?.curiosity?.top_affordance?.target
      if (typeof initialPhantom === 'string' && /aeroplane|fire hydrant|parking meter|surfboard|sports ball|baseball bat/i.test(initialPhantom)) {
        if (rec.split === 'development') autoPhantomDev += 1
        else autoPhantomEval += 1
      }
      const spokeOutward = rec.messages
        .filter(m => m.role === 'assistant')
        .flatMap(m => m.tool_calls ?? [])
        .some(tc =>
          (tc.function.name === 'speak_aloud' && tc.function.arguments.mode !== 'inner')
          || (tc.function.name === 'complete_or_park_objective' && typeof tc.function.arguments.speak_final === 'string' && String(tc.function.arguments.speak_final).trim().length > 0),
        )
      const isTrackingOrObstacleStop = rec.messages.some(
        m => m.role === 'tool' && /Camera tracking lost|Position evidence unavailable|Camera observation exceeds configured camera freshness|Forward path blocked|Locomotion progress stalled/.test(m.content),
      )
      if (quiet) {
        if (spokeOutward) autoQuietSpoke += 1
      } else if (isTrackingOrObstacleStop) {
        assert.equal(spokeOutward, false, `${rec.id}: empty-room autonomy obstacle/tracking stop must stay silent`)
      } else {
        autoNonQuietTotal += 1
        if (spokeOutward) autoNonQuietSpoke += 1
      }
    }
  }

  assert.ok(verifiedMarkInspectedCount >= 40, `Expected >=40 visually-verified mark_inspected_track_id calls, got ${verifiedMarkInspectedCount}`)
  assert.ok(companionPhantomDev >= 36, `Expected >=36 (~25-30%) dev companion_scene_exploration phantom rejections (got ${companionPhantomDev})`)
  assert.ok(companionPhantomEval >= 5, `Expected >=5 (~25-30%) eval companion_scene_exploration phantom rejections (got ${companionPhantomEval})`)
  assert.ok(autoStretchDev >= 35 && autoStretchEval >= 5, `Expected Full Auto stillness/stretch coverage (dev=${autoStretchDev}, eval=${autoStretchEval})`)
  assert.ok(autoPhantomDev >= 28 && autoPhantomEval >= 4, `Expected Full Auto phantom-dismissal coverage (dev=${autoPhantomDev}, eval=${autoPhantomEval})`)
  assert.equal(autoQuietSpoke, 0, 'Quiet-hours Full Auto episodes must remain 100% silent')
  const warmSpeechRatio = autoNonQuietSpoke / autoNonQuietTotal
  assert.ok(
    warmSpeechRatio >= 0.58 && warmSpeechRatio <= 0.82,
    `Expected ~65% non-quiet Full Auto episodes to emit warm companion speak_final (got ${autoNonQuietSpoke}/${autoNonQuietTotal} = ${(warmSpeechRatio * 100).toFixed(1)}%)`,
  )
})

test('NEON-C12-W3 invariant 3: zero unverified implausible COCO claims (aeroplane, fire hydrant, parking meter, surfboard) in outward speech across 100% of dev + eval', () => {
  const { development, evaluation } = generateToolLoopDataset()
  const allRecords = [...development, ...evaluation]

  const forbiddenImplausibleCocoRe = /\b(aeroplane|fire\s+hydrant|parking\s+meter|surfboard)\b/i
  const distractorSeenLabels = new Set<string>()

  for (const rec of allRecords) {
    const envRaw = rec.messages[activeUserIdx(rec)]!.content
    for (const match of envRaw.matchAll(/\b(aeroplane|fire hydrant|parking meter|surfboard)\b/gi)) {
      distractorSeenLabels.add(match[1]!.toLowerCase())
    }
    for (const msg of activeMessages(rec)) {
      if (msg.role === 'tool') {
        for (const match of msg.content.matchAll(/\b(aeroplane|fire hydrant|parking meter|surfboard)\b/gi)) {
          distractorSeenLabels.add(match[1]!.toLowerCase())
        }
        continue
      }
      if (msg.role !== 'assistant') continue
      if (typeof msg.content === 'string' && msg.content.trim().length > 0) {
        assert.doesNotMatch(
          msg.content,
          forbiddenImplausibleCocoRe,
          `${rec.id}: assistant content must never claim implausible COCO misfire: ${msg.content}`,
        )
      }
      for (const tc of msg.tool_calls ?? []) {
        const args = tc.function.arguments as Record<string, unknown>
        if (tc.function.name === 'speak_aloud' && args.mode !== 'inner' && typeof args.text === 'string') {
          assert.doesNotMatch(
            args.text,
            forbiddenImplausibleCocoRe,
            `${rec.id}: speak_aloud must never claim implausible COCO misfire: ${args.text}`,
          )
        }
        if (tc.function.name === 'complete_or_park_objective' && typeof args.speak_final === 'string') {
          assert.doesNotMatch(
            args.speak_final,
            forbiddenImplausibleCocoRe,
            `${rec.id}: speak_final must never claim implausible COCO misfire: ${args.speak_final}`,
          )
        }
      }
    }
  }

  for (const expectedDistractor of ['aeroplane', 'fire hydrant', 'parking meter', 'surfboard']) {
    assert.ok(
      distractorSeenLabels.has(expectedDistractor),
      `Corpus must include "${expectedDistractor}" as a passive detector distractor so rejection is genuinely exercised`,
    )
  }
})

test('NEON-C13-W3 invariants: photo_captured alignment, dual-thinking visual+gesture matrix, warming-depth & duplicate-photo loop-break, odometry-loss recovery, and zero delegate_operator in full_auto_exploration', () => {
  const { development, evaluation } = generateToolLoopDataset()
  const allRecords = [...development, ...evaluation]

  // 1) photo_captured: true alignment across 100% of dev + eval
  let photoCapturedReceiptCount = 0
  let inspectOnlyReceiptCount = 0
  // 3) Zero consecutive stationary capture_photo=true & zero repeated walk immediately after odometry-loss failure
  let odometryLossAutoDev = 0
  let odometryLossAutoEval = 0
  let odometryLossObsDev = 0
  let odometryLossObsEval = 0
  let odometryLossTurnRecoveries = 0
  let odometryLossImmediateWrapups = 0
  let sawCameraTrackingLostError = false
  let sawPositionUnavailableError = false
  let autoDirectCuriosityReasoningCount = 0
  let warmingDepthStep1Dev = 0
  let warmingDepthStep1Eval = 0
  let stationaryDupBreakDev = 0
  let stationaryDupBreakEval = 0

  for (const rec of allRecords) {
    const callById = new Map<string, { name: string; args: Record<string, unknown> }>()
    let awaitingMoveAfterPhoto = false
    let justFailedOdometryWalk = false
    let recSawOdometryFailure = false
    let recTurnedAfterOdometryFailure = false

    for (const msg of rec.messages) {
      if (msg.role === 'assistant') {
        if (rec.scenarioType === 'full_auto_exploration' && typeof msg.reasoning_content === 'string') {
          if (/physical room curiosity.*rather than delegating|not delegating|without delegating/i.test(msg.reasoning_content)) {
            autoDirectCuriosityReasoningCount += 1
          }
        }
        let turnMoved = false
        let turnCapturedPhoto = false
        for (const tc of msg.tool_calls ?? []) {
          const args = tc.function.arguments as Record<string, unknown>
          callById.set(tc.id, { name: tc.function.name, args })

          // 4) Zero delegate_operator calls in full_auto_exploration
          if (rec.scenarioType === 'full_auto_exploration') {
            assert.notEqual(
              tc.function.name,
              'delegate_operator',
              `${rec.id}: full_auto_exploration must NEVER call delegate_operator for physical room curiosity`,
            )
          }

          if (justFailedOdometryWalk && tc.function.name === 'move_body' && args.mode === 'walk') {
            assert.fail(`${rec.id}: repeated move_body(mode="walk") immediately after camera tracking / odometry failure`)
          }
          if (justFailedOdometryWalk && tc.function.name === 'move_body' && args.mode === 'relative_turn') {
            recTurnedAfterOdometryFailure = true
          }

          if (tc.function.name === 'move_body' || tc.function.name === 'control_posture_or_expression') {
            turnMoved = true
          }
          if (tc.function.name === 'sense_environment' && args.capture_photo === true) {
            turnCapturedPhoto = true
          }
        }
        if (turnCapturedPhoto && awaitingMoveAfterPhoto) {
          assert.fail(`${rec.id}: called sense_environment(capture_photo=true) twice consecutively on the same stationary view`)
        }
        if (turnMoved) awaitingMoveAfterPhoto = false
        else if (turnCapturedPhoto) awaitingMoveAfterPhoto = true
        justFailedOdometryWalk = false
      } else if (msg.role === 'tool') {
        const originCall = callById.get(msg.tool_call_id)
        if (!originCall) continue
        let parsed: Record<string, any>
        try {
          parsed = JSON.parse(msg.content) as Record<string, any>
        } catch {
          continue
        }

        if (originCall.name === 'sense_environment') {
          if (originCall.args.capture_photo === true && parsed.status === 'ok') {
            assert.equal(
              parsed.photo_captured,
              true,
              `${rec.id}: status="ok" sense_environment(capture_photo=true) receipt must include photo_captured=true`,
            )
            photoCapturedReceiptCount += 1
            if (parsed.duplicate_of_call_id && parsed.image_already_in_context === true) {
              if (rec.split === 'development') stationaryDupBreakDev += 1
              else stationaryDupBreakEval += 1
            }
          } else if (originCall.args.capture_photo !== true) {
            assert.equal(
              parsed.photo_captured,
              undefined,
              `${rec.id}: sense_environment without capture_photo=true must omit photo_captured`,
            )
            inspectOnlyReceiptCount += 1
          }
        }

        if (
          originCall.name === 'move_body'
          && originCall.args.mode === 'walk'
          && parsed.status === 'failed'
          && typeof parsed.error === 'string'
          && /Camera tracking lost|Position evidence unavailable|Camera observation exceeds configured camera freshness/.test(parsed.error)
        ) {
          justFailedOdometryWalk = true
          recSawOdometryFailure = true
          if (parsed.error.includes('Camera tracking lost')) sawCameraTrackingLostError = true
          if (parsed.error.includes('Position evidence unavailable')) sawPositionUnavailableError = true
        }
      }
    }

    if (recSawOdometryFailure) {
      if (rec.scenarioType === 'full_auto_exploration') {
        if (rec.split === 'development') odometryLossAutoDev += 1
        else odometryLossAutoEval += 1
      } else if (rec.scenarioType === 'obstacle_stall_recovery') {
        if (rec.split === 'development') odometryLossObsDev += 1
        else odometryLossObsEval += 1
      }
      if (recTurnedAfterOdometryFailure) odometryLossTurnRecoveries += 1
      else odometryLossImmediateWrapups += 1
    }

    if (String(rec.scenarioType) === 'companion_scene_exploration') {
      const firstSenseTool = rec.messages.find(m => m.role === 'tool' && m.content.includes('"frame_id"'))
      if (firstSenseTool) {
        const parsed = JSON.parse(firstSenseTool.content) as Record<string, any>
        if (parsed.depth_clearance_m === undefined) {
          if (rec.split === 'development') warmingDepthStep1Dev += 1
          else warmingDepthStep1Eval += 1
        }
      }
    }
  }

  assert.ok(photoCapturedReceiptCount >= 1200, `Expected >=1200 photo_captured=true receipts, got ${photoCapturedReceiptCount}`)
  assert.ok(inspectOnlyReceiptCount >= 1200, `Expected >=1200 inspect-only receipts without photo_captured, got ${inspectOnlyReceiptCount}`)
  assert.equal(odometryLossAutoDev, 56, `Expected 56 dev full_auto_exploration odometry-loss trajectories, got ${odometryLossAutoDev}`)
  assert.equal(odometryLossAutoEval, 10, `Expected 10 eval full_auto_exploration odometry-loss trajectories, got ${odometryLossAutoEval}`)
  assert.equal(odometryLossObsDev, 24, `Expected 24 dev obstacle_stall_recovery odometry-loss trajectories, got ${odometryLossObsDev}`)
  assert.equal(odometryLossObsEval, 4, `Expected 4 eval obstacle_stall_recovery odometry-loss trajectories, got ${odometryLossObsEval}`)
  assert.equal(sawCameraTrackingLostError, true, 'Must include "Camera tracking lost; new local reference established" error')
  assert.equal(sawPositionUnavailableError, true, 'Must include "Position evidence unavailable or reference changed" error')
  assert.ok(odometryLossTurnRecoveries >= 35 && odometryLossImmediateWrapups >= 20, `Expected balanced IMU-turn vs immediate wrap-up odometry recovery (turn=${odometryLossTurnRecoveries}, wrap=${odometryLossImmediateWrapups})`)
  assert.ok(autoDirectCuriosityReasoningCount >= 40, `Expected >=40 full_auto_exploration turns noting direct physical curiosity handling without delegating (got ${autoDirectCuriosityReasoningCount})`)
  assert.ok(warmingDepthStep1Dev >= 55 && warmingDepthStep1Eval >= 8, `Expected warming-depth Step 1 coverage (dev=${warmingDepthStep1Dev}, eval=${warmingDepthStep1Eval})`)
  assert.ok(stationaryDupBreakDev >= 9 && stationaryDupBreakEval >= 1, `Expected stationary duplicate-photo loop-break coverage (dev=${stationaryDupBreakDev}, eval=${stationaryDupBreakEval})`)

  // 2) Dual enableThinking=false AND enableThinking=true orthogonal to parallel/sequential in visual_scene_description combined visual+gesture
  const gestureRequestRe = /\b(wave|waving|stretch|stretching|bow|bowing|wiggle|wiggling|dance|dancing)\b/i
  const checkVisualGestureMatrix = (records: typeof development, expectedPerCell: number, label: string) => {
    const counts = { noThinkParallel: 0, noThinkSequential: 0, thinkParallel: 0, thinkSequential: 0 }
    for (const rec of records) {
      if (rec.scenarioType !== 'visual_scene_description') continue
      const env = activeEnv(rec)
      if (!gestureRequestRe.test(String(env.request ?? ''))) continue
      const assistantMsgs = activeMessages(rec).filter(m => m.role === 'assistant')
      const step1Calls = assistantMsgs[0]?.tool_calls ?? []
      const isParallel = step1Calls.some(tc => tc.function.name === 'sense_environment')
        && step1Calls.some(tc => tc.function.name === 'control_posture_or_expression')
      if (rec.enableThinking === false) {
        for (const m of assistantMsgs) {
          assert.equal(m.reasoning_content, undefined, `${rec.id}: no-think visual+gesture must omit reasoning_content`)
        }
        if (isParallel) counts.noThinkParallel += 1
        else counts.noThinkSequential += 1
      } else {
        assert.equal(rec.enableThinking, true)
        for (const m of assistantMsgs) {
          assert.ok(typeof m.reasoning_content === 'string' && m.reasoning_content.trim().length > 0, `${rec.id}: think visual+gesture must include non-empty reasoning_content`)
        }
        if (isParallel) counts.thinkParallel += 1
        else counts.thinkSequential += 1
      }
    }
    assert.equal(counts.noThinkParallel, expectedPerCell, `${label}: no-think parallel mismatch`)
    assert.equal(counts.noThinkSequential, expectedPerCell, `${label}: no-think sequential mismatch`)
    assert.equal(counts.thinkParallel, expectedPerCell, `${label}: think parallel mismatch`)
    assert.equal(counts.thinkSequential, expectedPerCell, `${label}: think sequential mismatch`)
  }
  checkVisualGestureMatrix(development, 30, 'dev')
  checkVisualGestureMatrix(evaluation, 5, 'eval')
})

test('NEON-C14-W3 invariants: zero double-speech, zero 3rd-person log telegraphese or Ainekio speaker, physical turn-to-face, social companionship approach, and multi-cycle odometry-drop breakout', () => {
  const { development, evaluation } = generateToolLoopDataset()
  const allRecords = [...development, ...evaluation]

  const forbiddenLogTelegrapheseRe = /^(Turned|Walked|Inspected|Shared a warm|Completed|Parked)\b/

  let embodiedGreetingPatternADev = 0
  let embodiedGreetingPatternBDev = 0
  let embodiedGreetingPatternAEval = 0
  let embodiedGreetingPatternBEval = 0

  let turnFaceNoThinkDev = 0
  let turnFaceThinkDev = 0
  let turnFaceNoThinkEval = 0
  let turnFaceThinkEval = 0

  let socialDevFound = 0
  let socialDevNotFound = 0
  let socialEvalFound = 0
  let socialEvalNotFound = 0
  let socialNoThinkFallback = 0

  let multiCycleAutoDev = 0
  let multiCycleAutoEval = 0
  let multiCycleCompDev = 0
  let multiCycleCompEval = 0
  let multiCycleApproachRecoveries = 0
  let multiCycleTurnRecoveries = 0
  let multiCycleStopRecoveries = 0

  for (const rec of allRecords) {
    const env = activeEnv(rec)

    // 1) speaker must NEVER be "Ainekio" on any trajectory
    assert.notEqual(
      String(env.speaker ?? '').trim().toLowerCase(),
      'ainekio',
      `${rec.id}: speaker must never be attributed as "Ainekio"`,
    )

    const callById = new Map<string, { name: string; args: Record<string, unknown> }>()
    let spokeConversation = false
    let hadInterveningActionOrSense = false
    let hitRepeatedOdometryDrops = false
    let recHasMultiCycleDrop = false
    let recPostDropRecovery: 'approach' | 'turn' | 'stop' | null = null

    for (const msg of rec.messages) {
      if (msg.role === 'assistant') {
        for (const tc of msg.tool_calls ?? []) {
          const args = tc.function.arguments as Record<string, unknown>
          callById.set(tc.id, { name: tc.function.name, args })

          // After walk_odometry_drop_count >= 2, NEVER re-enter sense_environment or move_body(walk)!
          if (hitRepeatedOdometryDrops) {
            assert.notEqual(
              tc.function.name,
              'sense_environment',
              `${rec.id}: must never re-enter sense_environment after repeated_walk_odometry_drops >= 2`,
            )
            if (tc.function.name === 'move_body') {
              assert.notEqual(
                args.mode,
                'walk',
                `${rec.id}: must never retry move_body(mode="walk") after repeated_walk_odometry_drops >= 2`,
              )
              assert.notEqual(
                args.release_servos,
                true,
                `${rec.id}: odometry-drop breakout must keep servos armed (release_servos=false)`,
              )
              if (args.mode === 'approach') recPostDropRecovery = 'approach'
              else if (args.mode === 'relative_turn') recPostDropRecovery = 'turn'
              else if (args.mode === 'stop') recPostDropRecovery = 'stop'
            }
          }

          if (tc.function.name === 'speak_aloud' && (args.mode === 'conversation' || args.mode === undefined)) {
            const spoken = String(args.text ?? '').trim()
            assert.doesNotMatch(
              spoken,
              forbiddenLogTelegrapheseRe,
              `${rec.id}: speak_aloud(conversation) must not use 3rd-person log telegraphese: "${spoken}"`,
            )
            spokeConversation = true
            hadInterveningActionOrSense = false
          }

          if (tc.function.name === 'complete_or_park_objective') {
            const speakFinal = typeof args.speak_final === 'string' ? args.speak_final.trim() : ''
            const summary = typeof args.summary === 'string' ? args.summary.trim() : ''
            if (speakFinal.length > 0) {
              // Double-speech invariant: cannot follow speak_aloud(conversation) without intervening sense/move/delegate receipt
              assert.ok(
                !spokeConversation || hadInterveningActionOrSense,
                `${rec.id}: double-speech detected — both speak_aloud(conversation) and speak_final emitted without intervening sense/move/delegate receipt`,
              )
              assert.doesNotMatch(
                speakFinal,
                forbiddenLogTelegrapheseRe,
                `${rec.id}: speak_final must not use 3rd-person log telegraphese: "${speakFinal}"`,
              )
              assert.notEqual(
                speakFinal,
                summary,
                `${rec.id}: speak_final must not copy summary verbatim: "${speakFinal}"`,
              )
            }
          }
        }
      } else if (msg.role === 'tool') {
        const originCall = callById.get(msg.tool_call_id)
        if (!originCall) continue
        if (
          spokeConversation
          && (originCall.name === 'sense_environment' || originCall.name === 'move_body' || originCall.name === 'delegate_operator')
        ) {
          hadInterveningActionOrSense = true
        }
        try {
          const parsed = JSON.parse(msg.content) as Record<string, any>
          if (
            originCall.name === 'move_body'
            && originCall.args.mode === 'walk'
            && parsed.status === 'failed'
            && (Number(parsed.walk_odometry_drop_count ?? 0) >= 2 || Number(parsed.repeated_walk_odometry_drops ?? 0) >= 2)
          ) {
            hitRepeatedOdometryDrops = true
            recHasMultiCycleDrop = true
          }
        } catch {
          // Ignore non-JSON tool messages.
        }
      }
    }

    // Track embodied greeting/feeling simple_chat patterns
    if (rec.scenarioType === 'simple_chat_no_tool' && rec.metadata.stepCount === 2) {
      assert.equal(rec.enableThinking, false, `${rec.id}: embodied simple_chat must set enableThinking=false`)
      const assistantCalls = rec.messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? [])
      const hasExpr = assistantCalls.some(tc => tc.function.name === 'control_posture_or_expression' && tc.function.arguments.kind === 'face_expression')
      const hasSpeakAloud = assistantCalls.some(tc => tc.function.name === 'speak_aloud' && tc.function.arguments.mode === 'conversation')
      const completeCall = assistantCalls.find(tc => tc.function.name === 'complete_or_park_objective')
      const hasSpeakFinal = Boolean(completeCall && typeof completeCall.function.arguments.speak_final === 'string' && String(completeCall.function.arguments.speak_final).trim().length > 0)
      assert.equal(hasExpr, true, `${rec.id}: embodied greeting must set face_expression`)
      assert.ok(hasSpeakAloud !== hasSpeakFinal, `${rec.id}: embodied greeting must emit strictly ONE outward speech utterance (XOR speak_aloud vs speak_final)`)
      if (rec.split === 'development') {
        if (hasSpeakFinal) embodiedGreetingPatternADev += 1
        else embodiedGreetingPatternBDev += 1
      } else {
        if (hasSpeakFinal) embodiedGreetingPatternAEval += 1
        else embodiedGreetingPatternBEval += 1
      }
    }

    // Track turn_to_face_interaction
    if (String(rec.scenarioType) === 'turn_to_face_interaction') {
      const assistantCalls = rec.messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? [])
      const turnCall = assistantCalls.find(tc => tc.function.name === 'move_body' && tc.function.arguments.mode === 'relative_turn')
      assert.ok(turnCall, `${rec.id}: turn_to_face_interaction must physically execute move_body(mode="relative_turn")`)
      if (rec.enableThinking === false) {
        const exprCall = assistantCalls.find(tc => tc.function.name === 'control_posture_or_expression' && tc.function.arguments.kind === 'face_expression')
        assert.ok(exprCall, `${rec.id}: show-face turn must pair relative_turn with face_expression`)
        if (rec.split === 'development') turnFaceNoThinkDev += 1
        else turnFaceNoThinkEval += 1
      } else {
        const senseCall = assistantCalls.find(tc => tc.function.name === 'sense_environment' && tc.function.arguments.inspect_frame === true)
        assert.ok(senseCall, `${rec.id}: check-human-face turn must follow relative_turn with sense_environment(inspect_frame=true)`)
        if (rec.split === 'development') turnFaceThinkDev += 1
        else turnFaceThinkEval += 1
      }
    }

    // Track social_companionship_approach
    if (String(rec.scenarioType) === 'social_companionship_approach') {
      if (rec.enableThinking === false) socialNoThinkFallback += 1
      const firstActive = activeMessages(rec)[0]
      const step1Calls = firstActive?.role === 'assistant' ? (firstActive.tool_calls ?? []) : []
      const step1Names = step1Calls.map(tc => tc.function.name)
      assert.deepEqual(
        step1Names,
        ['control_posture_or_expression', 'speak_aloud', 'sense_environment'],
        `${rec.id}: social_companionship_approach Step 1 must set face_expression, speak warm reassurance, and inspect_frame`,
      )
      const assistantCalls = rec.messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? [])
      const finalCall = assistantCalls.at(-1)!
      assert.equal(finalCall.function.name, 'complete_or_park_objective')
      const approachCall = assistantCalls.find(tc => tc.function.name === 'move_body' && tc.function.arguments.mode === 'approach')
      if (finalCall.function.arguments.status === 'completed') {
        assert.ok(approachCall, `${rec.id}: found-person social companionship must call move_body(mode="approach")`)
        assert.equal(approachCall.function.arguments.stop_meters, 0.55)
        assert.ok(Array.isArray(approachCall.function.arguments.target_point))
        if (rec.split === 'development') socialDevFound += 1
        else socialEvalFound += 1
      } else {
        assert.equal(finalCall.function.arguments.status, 'await_user')
        assert.equal(approachCall, undefined, `${rec.id}: not-found social companionship must never call approach`)
        const turnCount = assistantCalls.filter(tc => tc.function.name === 'move_body' && tc.function.arguments.mode === 'relative_turn').length
        assert.equal(turnCount, 2, `${rec.id}: not-found social companionship must inspect current view + 2 open turns`)
        if (rec.split === 'development') socialDevNotFound += 1
        else socialEvalNotFound += 1
      }
    }

    // Track multi-cycle odometry drop recoveries
    if (recHasMultiCycleDrop) {
      assert.ok(recPostDropRecovery !== null, `${rec.id}: multi-cycle odometry drop must recover via visual approach, IMU turn, or standing stop`)
      if (recPostDropRecovery === 'approach') multiCycleApproachRecoveries += 1
      else if (recPostDropRecovery === 'turn') multiCycleTurnRecoveries += 1
      else if (recPostDropRecovery === 'stop') multiCycleStopRecoveries += 1
      if (rec.scenarioType === 'full_auto_exploration') {
        if (rec.split === 'development') multiCycleAutoDev += 1
        else multiCycleAutoEval += 1
      } else if (String(rec.scenarioType) === 'companion_scene_exploration') {
        if (rec.split === 'development') multiCycleCompDev += 1
        else multiCycleCompEval += 1
      }
    }
  }

  assert.equal(embodiedGreetingPatternADev, 18, 'Expected 18 dev Pattern A embodied greetings')
  assert.equal(embodiedGreetingPatternBDev, 18, 'Expected 18 dev Pattern B embodied greetings')
  assert.equal(embodiedGreetingPatternAEval, 3, 'Expected 3 eval Pattern A embodied greetings')
  assert.equal(embodiedGreetingPatternBEval, 3, 'Expected 3 eval Pattern B embodied greetings')

  assert.equal(turnFaceNoThinkDev, 24, 'Expected 24 dev no-think turn-to-face trajectories')
  assert.equal(turnFaceThinkDev, 24, 'Expected 24 dev think turn-to-face trajectories')
  assert.equal(turnFaceNoThinkEval, 4, 'Expected 4 eval no-think turn-to-face trajectories')
  assert.equal(turnFaceThinkEval, 4, 'Expected 4 eval think turn-to-face trajectories')

  assert.equal(socialDevFound + socialDevNotFound, 48, 'Expected 48 dev social companionship trajectories')
  assert.equal(socialEvalFound + socialEvalNotFound, 8, 'Expected 8 eval social companionship trajectories')
  assert.ok(socialDevFound >= 30 && socialDevNotFound >= 14, `Expected balanced found/not-found dev social companionship (${socialDevFound}/${socialDevNotFound})`)
  assert.ok(socialEvalFound >= 5 && socialEvalNotFound >= 2, `Expected balanced found/not-found eval social companionship (${socialEvalFound}/${socialEvalNotFound})`)
  assert.ok(socialNoThinkFallback >= 12, `Expected >=12 enableThinking=false social companionship fallback trajectories, got ${socialNoThinkFallback}`)

  assert.equal(multiCycleAutoDev, 20, 'Expected 20 dev full_auto multi-cycle odometry-drop trajectories')
  assert.equal(multiCycleAutoEval, 4, 'Expected 4 eval full_auto multi-cycle odometry-drop trajectories')
  assert.equal(multiCycleCompDev, 20, 'Expected 20 dev companion_scene multi-cycle odometry-drop trajectories')
  assert.equal(multiCycleCompEval, 4, 'Expected 4 eval companion_scene multi-cycle odometry-drop trajectories')
  assert.ok(
    multiCycleApproachRecoveries >= 14 && multiCycleTurnRecoveries >= 14 && multiCycleStopRecoveries >= 14,
    `Expected balanced multi-cycle recoveries (approach=${multiCycleApproachRecoveries}, turn=${multiCycleTurnRecoveries}, stop=${multiCycleStopRecoveries})`,
  )
})

test('NEON-C16-W4 invariants: zero robotic autonomy boilerplate, proactive social companionship & wander, pre-move depth-block visual grounding, leg-unhook turn recovery, and multi-part social+visual check-ins', () => {
  const { development, evaluation } = generateToolLoopDataset()
  const allRecords = [...development, ...evaluation]

  // 1) Zero origin="autonomy" trajectories contain command-acknowledgment boilerplate or unverified mislabeled appliance claims
  const forbiddenAutonomySpeechRe = /\b(got\s+it|done\s+checking|sure\s+thing|on\s+it|copy\s+that|understood)\b|^checked\b/i
  const forbiddenAutonomyMislabelRe = /\b(refrigerator|oven|microwave)\b/i
  let autonomyChecked = 0
  for (const rec of allRecords) {
    if (rec.origin !== 'autonomy') continue
    autonomyChecked += 1
    for (const msg of rec.messages) {
      if (msg.role !== 'assistant') continue
      for (const tc of msg.tool_calls ?? []) {
        const args = tc.function.arguments as Record<string, unknown>
        if (tc.function.name === 'speak_aloud' && args.mode !== 'inner' && typeof args.text === 'string') {
          assert.doesNotMatch(
            args.text,
            forbiddenAutonomySpeechRe,
            `${rec.id}: autonomy speak_aloud must not use command-acknowledgment boilerplate: "${args.text}"`,
          )
          assert.doesNotMatch(
            args.text,
            forbiddenAutonomyMislabelRe,
            `${rec.id}: autonomy speak_aloud must not repeat unverified passive appliance labels: "${args.text}"`,
          )
        }
        if (tc.function.name === 'complete_or_park_objective' && typeof args.speak_final === 'string') {
          assert.doesNotMatch(
            args.speak_final,
            forbiddenAutonomySpeechRe,
            `${rec.id}: autonomy speak_final must not use command-acknowledgment boilerplate: "${args.speak_final}"`,
          )
          assert.doesNotMatch(
            args.speak_final,
            forbiddenAutonomyMislabelRe,
            `${rec.id}: autonomy speak_final must not repeat unverified passive appliance labels: "${args.speak_final}"`,
          )
        }
      }
    }
  }
  assert.ok(autonomyChecked >= 580, `Expected >=580 origin="autonomy" trajectories audited, got ${autonomyChecked}`)

  // 2) autonomy_social_companion_checkin & autonomy_boredom_play_and_wander in both dev and eval
  const devAutoSocial = development.filter(r => String(r.scenarioType) === 'autonomy_social_companion_checkin')
  const evalAutoSocial = evaluation.filter(r => String(r.scenarioType) === 'autonomy_social_companion_checkin')
  assert.equal(devAutoSocial.length, 60)
  assert.equal(evalAutoSocial.length, 10)
  for (const splitRecs of [devAutoSocial, evalAutoSocial]) {
    let withHumanName = 0
    let withPlayfulGesture = 0
    let withWalkSearchFirst = 0
    for (const rec of splitRecs) {
      assert.equal(rec.origin, 'autonomy')
      assert.equal(rec.enableThinking, true)
      const env = activeEnv(rec)
      assert.ok(env.companion?.foreground_mind?.affect, `${rec.id}: must include companion.foreground_mind.affect`)
      if (typeof env.companion?.human_name === 'string' && env.companion.human_name.length > 0) withHumanName += 1
      const calls = rec.messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? [])
      const approach = calls.find(tc => tc.function.name === 'move_body' && tc.function.arguments.mode === 'approach')
      assert.ok(approach, `${rec.id}: autonomy_social_companion_checkin must approach human`)
      assert.equal(approach.function.arguments.stop_meters, 0.6)
      assert.ok(calls.some(tc => tc.function.name === 'control_posture_or_expression' && tc.function.arguments.kind === 'face_expression'))
      if (calls.some(tc => tc.function.name === 'control_posture_or_expression' && tc.function.arguments.kind === 'freestyle_gesture')) {
        withPlayfulGesture += 1
      }
      if (calls.some(tc => tc.function.name === 'move_body' && tc.function.arguments.mode === 'walk' && tc.function.arguments.direction === 'forward')) {
        withWalkSearchFirst += 1
      }
      const finalSpeak = calls.at(-1)?.function.arguments.speak_final
      if (env.quiet_hours?.active === true) {
        assert.equal(finalSpeak, undefined, `${rec.id}: quiet hours must omit speak_final`)
      } else {
        assert.ok(typeof finalSpeak === 'string' && finalSpeak.trim().length > 0, `${rec.id}: non-quiet social checkin must speak warmly`)
      }
    }
    assert.ok(withHumanName >= Math.floor(splitRecs.length * 0.7))
    assert.ok(withPlayfulGesture >= 2)
    assert.ok(withWalkSearchFirst >= Math.floor(splitRecs.length * 0.4))
  }

  const devAutoWander = development.filter(r => String(r.scenarioType) === 'autonomy_boredom_play_and_wander')
  const evalAutoWander = evaluation.filter(r => String(r.scenarioType) === 'autonomy_boredom_play_and_wander')
  assert.equal(devAutoWander.length, 48)
  assert.equal(evalAutoWander.length, 8)
  for (const splitRecs of [devAutoWander, evalAutoWander]) {
    let silentCount = 0
    let musingCount = 0
    for (const rec of splitRecs) {
      assert.equal(rec.origin, 'autonomy')
      const calls = rec.messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? [])
      assert.ok(calls.some(tc => tc.function.name === 'move_body' && tc.function.arguments.mode === 'walk' && tc.function.arguments.direction === 'forward'))
      assert.ok(calls.some(tc => tc.function.name === 'move_body' && tc.function.arguments.mode === 'relative_turn'))
      assert.ok(calls.some(tc => tc.function.name === 'sense_environment' && tc.function.arguments.inspect_frame === true))
      const firstSenseTool = rec.messages.find(m => m.role === 'tool' && m.content.includes('"depth_clearance_m"'))
      assert.ok(firstSenseTool && Number(JSON.parse(firstSenseTool.content).depth_clearance_m) >= 0.8)
      const finalSpeak = calls.at(-1)?.function.arguments.speak_final
      if (finalSpeak === undefined) silentCount += 1
      else musingCount += 1
    }
    assert.ok(silentCount >= 3 && musingCount >= 2)
  }

  // 3) pre_move_depth_block_visual_verify with distractor recalled_memories and distance_m: 0 grounding
  const devDepthVerify = development.filter(r => String(r.scenarioType) === 'pre_move_depth_block_visual_verify')
  const evalDepthVerify = evaluation.filter(r => String(r.scenarioType) === 'pre_move_depth_block_visual_verify')
  assert.equal(devDepthVerify.length, 60)
  assert.equal(evalDepthVerify.length, 10)
  const memoryDistractorRe = /\b(ceiling\s+fan|umbrella|bicycle|wall\s+clock|vacuum\s+cleaner|laundry\s+basket|floor\s+fan|raincoat|pendulum\s+clock|stepladder)\b/i
  for (const splitRecs of [devDepthVerify, evalDepthVerify]) {
    let zeroDistCount = 0
    let realObstacleCount = 0
    let clearFloorCount = 0
    for (const rec of splitRecs) {
      assert.equal(rec.origin, 'human')
      const env = activeEnv(rec)
      assert.ok(Array.isArray(env.recalled_memories) && env.recalled_memories.length >= 1, `${rec.id}: must carry distractor recalled_memories`)
      assert.match(env.recalled_memories.join(' '), memoryDistractorRe, `${rec.id}: recalled_memories must include a distractor object`)

      const actMsgs = activeMessages(rec)
      const walkFailTool = JSON.parse(actMsgs[1]!.content) as Record<string, any>
      assert.equal(walkFailTool.status, 'failed')
      assert.match(String(walkFailTool.error ?? ''), /Forward path blocked at/i)
      if (walkFailTool.action_id === null && walkFailTool.distance_m === 0) zeroDistCount += 1

      // Step 2 MUST call sense_environment(inspect_frame=true) immediately after depth block!
      const step2Msg = actMsgs[2]!
      assert.equal(step2Msg.role, 'assistant')
      assert.equal(step2Msg.tool_calls?.[0]?.function.name, 'sense_environment')
      assert.equal(step2Msg.tool_calls?.[0]?.function.arguments.inspect_frame, true)

      const senseTool = JSON.parse(actMsgs[3]!.content) as Record<string, any>
      if (Array.isArray(senseTool.detections) && senseTool.detections.length > 0) realObstacleCount += 1
      else clearFloorCount += 1

      const finalCall = rec.messages.at(-1)
      const finalSpeak = String(finalCall?.role === 'assistant' ? (finalCall.tool_calls?.[0]?.function.arguments.speak_final ?? '') : '')
      assert.ok(finalSpeak.trim().length > 0)
      assert.doesNotMatch(finalSpeak, memoryDistractorRe, `${rec.id}: must NEVER hallucinate distractor memory objects in speech: "${finalSpeak}"`)
      if (walkFailTool.distance_m === 0) {
        assert.doesNotMatch(finalSpeak, /\b(twenty\s+centimeters|ten\s+centimeters|stopped\s+early\s+after)\b/i, `${rec.id}: distance_m=0 must never claim false forward travel: "${finalSpeak}"`)
      }
    }
    assert.ok(zeroDistCount >= Math.floor(splitRecs.length * 0.7), `Expected >=70% action_id:null distance_m:0 blocks (got ${zeroDistCount}/${splitRecs.length})`)
    assert.ok(realObstacleCount >= 4 && clearFloorCount >= 3, `Expected balanced real-obstacle (${realObstacleCount}) vs clear-floor (${clearFloorCount}) branches`)
  }

  // 4) turn_leg_unhook_recovery in both dev and eval (causal visual comprehension, varied strategies, honest people===0 vs people>0)
  const devLegUnhook = development.filter(r => String(r.scenarioType) === 'turn_leg_unhook_recovery')
  const evalLegUnhook = evaluation.filter(r => String(r.scenarioType) === 'turn_leg_unhook_recovery')
  assert.equal(devLegUnhook.length, 48)
  assert.equal(evalLegUnhook.length, 8)
  for (const splitRecs of [devLegUnhook, evalLegUnhook]) {
    let proactiveClearance = 0
    let stallUnhook = 0
    let backRecovery = 0
    let directOpposite = 0
    let holdAndAsk = 0
    let emptyRoomHonest = 0
    for (const rec of splitRecs) {
      assert.equal(rec.origin, 'human')
      const calls = rec.messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? [])
      const backCall = calls.find(tc => tc.function.name === 'move_body' && tc.function.arguments.mode === 'walk' && tc.function.arguments.direction === 'backward')
      if (backCall) {
        const backM = Number(backCall.function.arguments.meters)
        assert.ok(backM >= 0.2 && backM <= 0.3, `${rec.id}: backward step must be 0.20..0.30m (got ${backM})`)
        backRecovery += 1
      } else if (calls.some(tc => tc.function.name === 'move_body' && tc.function.arguments.mode === 'stop')) {
        holdAndAsk += 1
      } else {
        directOpposite += 1
      }
      assert.ok(calls.some(tc => tc.function.name === 'sense_environment' && tc.function.arguments.inspect_frame === true))
      const finalStatus = calls.at(-1)?.function.arguments.status
      assert.ok(finalStatus === 'completed' || finalStatus === 'await_user')
      if (finalStatus === 'await_user') emptyRoomHonest += 1
      const hasStall = rec.messages.some(m => m.role === 'tool' && m.content.includes('"obstructed_sector"'))
      if (hasStall) stallUnhook += 1
      else proactiveClearance += 1
    }
    assert.ok(proactiveClearance >= Math.floor(splitRecs.length * 0.4))
    assert.ok(stallUnhook >= Math.floor(splitRecs.length * 0.4))
    assert.ok(backRecovery >= 3 && directOpposite >= 1 && holdAndAsk >= 1, `Expected varied leg recovery strategies (back=${backRecovery}, direct=${directOpposite}, hold=${holdAndAsk})`)
    assert.ok(emptyRoomHonest >= 2, `Expected honest no-person / await_user outcomes (got ${emptyRoomHonest})`)
  }

  // 5) social_and_visual_checkin in both dev and eval (answers both personal check-in AND grounded scene description)
  const devSocialVis = development.filter(r => String(r.scenarioType) === 'social_and_visual_checkin')
  const evalSocialVis = evaluation.filter(r => String(r.scenarioType) === 'social_and_visual_checkin')
  assert.equal(devSocialVis.length, 48)
  assert.equal(evalSocialVis.length, 8)
  for (const splitRecs of [devSocialVis, evalSocialVis]) {
    let thinkCount = 0
    let noThinkCount = 0
    for (const rec of splitRecs) {
      assert.equal(rec.origin, 'human')
      if (rec.enableThinking) thinkCount += 1
      else noThinkCount += 1
      const env = activeEnv(rec)
      assert.ok(env.companion?.foreground_mind?.affect, `${rec.id}: must carry companion.foreground_mind.affect`)
      const calls = rec.messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? [])
      assert.ok(calls.some(tc => tc.function.name === 'sense_environment' && tc.function.arguments.capture_photo === true))
      const finalArgs = calls.at(-1)?.function.arguments as Record<string, unknown>
      assert.equal(finalArgs.status, 'completed')
      assert.ok(String(finalArgs.evidence_frame_id ?? '').startsWith('ainekio-camera-'))
      const sf = String(finalArgs.speak_final ?? '')
      assert.match(sf, /\b(feeling|mood|headspace|daydreaming|curious|calm|rested|upbeat|reflective)\b/i, `${rec.id}: must answer personal check-in: "${sf}"`)
      assert.match(sf, /\b(in front of|ahead|see|floor|table|chair|bookshelf|bench|rug)\b/i, `${rec.id}: must describe the captured scene: "${sf}"`)
      assert.ok(sf.split(/\s+/).length >= 18, `${rec.id}: combined social+visual reply must be substantive`)
    }
    assert.equal(thinkCount, splitRecs.length / 2)
    assert.equal(noThinkCount, splitRecs.length / 2)
  }
})

test('NEON-C17-W4 invariants: zero GPS / robotic intro / release-standing-goal-hold / raw sensor speech leakage, intentional agency before walking, empty-room silence, and context-aware body_event families', () => {
  const { development, evaluation } = generateToolLoopDataset()
  const allRecords = [...development, ...evaluation]

  const forbiddenGpsRe = /\bgps\b/i
  const forbiddenIntroRe = /hello[,!]?\s+i(?:'m|\s+am)\s+ainekio|friendly robotic assistant/i
  const forbiddenReleaseGoalHoldRe = /release standing goal hold/i
  const forbiddenRawSensorSpeechRe = /\b(rotation_dps|acceleration_change_g|tilt_degrees|stalled_joint_names|outputs_released|internal gyroscope)\b/i
  const phantomPersonClaimRe = /\b(looking right at you|right over in that direction|there you are)\b/i

  // 1) Check in-memory dataset AND serialized JSONL files on disk for forbidden leaks
  const checkRawText = (raw: string, label: string) => {
    assert.doesNotMatch(raw, forbiddenGpsRe, `${label}: must contain 0 occurrences of /\\bgps\\b/i`)
    assert.doesNotMatch(raw, forbiddenIntroRe, `${label}: must contain 0 occurrences of scripted Ainekio intro`)
    assert.doesNotMatch(raw, forbiddenReleaseGoalHoldRe, `${label}: must contain 0 occurrences of "release standing goal hold"`)
  }
  checkRawText(development.map(r => JSON.stringify(r)).join('\n'), 'in-memory development')
  checkRawText(evaluation.map(r => JSON.stringify(r)).join('\n'), 'in-memory evaluation')
  checkRawText(readFileSync(TOOL_LOOP_DEV_PATH, 'utf8'), 'tool-loop-development.jsonl')
  checkRawText(readFileSync(TOOL_LOOP_EVAL_PATH, 'utf8'), 'tool-loop-evaluation.jsonl')

  const explorationScenarios = new Set([
    'companion_scene_exploration',
    'autonomy_boredom_play_and_wander',
    'full_auto_exploration',
  ])

  for (const rec of allRecords) {
    const env = activeEnv(rec)
    let sawPersonEvidence = Array.isArray(env.robot?.perception?.objects)
      && env.robot.perception.objects.some((o: any) => String(o?.label ?? '').toLowerCase() === 'person')
    let hasObservedOrOriented = false
    let hadObstacleOrTrackingStop = false

    for (const msg of rec.messages) {
      if (msg.role === 'tool') {
        try {
          const parsed = JSON.parse(msg.content) as Record<string, any>
          if (
            (Array.isArray(parsed.detections) && parsed.detections.some((d: any) => String(d?.label ?? '').toLowerCase() === 'person'))
            || (Array.isArray(parsed.visible_hits) && parsed.visible_hits.some((d: any) => String(d?.label ?? '').toLowerCase() === 'person'))
          ) {
            sawPersonEvidence = true
          }
          if (
            parsed.status === 'failed'
            && typeof parsed.error === 'string'
            && /Forward path blocked|Locomotion progress stalled|Camera tracking lost|Position evidence unavailable|Camera observation exceeds configured camera freshness/i.test(parsed.error)
          ) {
            hadObstacleOrTrackingStop = true
          }
        } catch {
          // Ignore non-JSON tool messages.
        }
        continue
      }
      if (msg.role !== 'assistant') continue

      if (typeof msg.reasoning_content === 'string') {
        assert.doesNotMatch(
          msg.reasoning_content,
          forbiddenRawSensorSpeechRe,
          `${rec.id}: reasoning_content must not recite raw sensor telemetry keys: ${msg.reasoning_content}`,
        )
      }

      for (const tc of msg.tool_calls ?? []) {
        const args = tc.function.arguments as Record<string, unknown>

        // Never blindly walk forward in exploration/autonomy before inspecting the live camera frame!
        if (explorationScenarios.has(String(rec.scenarioType))) {
          if (tc.function.name === 'sense_environment' && args.inspect_frame === true) {
            hasObservedOrOriented = true
          }
          if (tc.function.name === 'move_body' && args.mode === 'walk' && args.direction === 'forward') {
            assert.equal(
              hasObservedOrOriented,
              true,
              `${rec.id}: exploration/autonomy must inspect live camera frame before walking forward`,
            )
          }
        }

        // Check outward speech for raw sensor names, phantom person sightings, and empty-room autonomy obstacle silence
        if (tc.function.name === 'speak_aloud' && typeof args.text === 'string') {
          assert.doesNotMatch(args.text, forbiddenRawSensorSpeechRe, `${rec.id}: speak_aloud leaked raw sensor field: ${args.text}`)
          if (!sawPersonEvidence && args.mode !== 'inner') {
            assert.doesNotMatch(args.text, phantomPersonClaimRe, `${rec.id}: claimed person sighting with 0 people visible: ${args.text}`)
          }
          if (rec.origin === 'autonomy' && hadObstacleOrTrackingStop && !sawPersonEvidence && args.mode !== 'inner') {
            assert.fail(`${rec.id}: origin="autonomy" with people===0 must not speak aloud after obstacle/tracking stop: ${args.text}`)
          }
        }
        if (tc.function.name === 'complete_or_park_objective' && typeof args.speak_final === 'string' && args.speak_final.trim().length > 0) {
          assert.doesNotMatch(args.speak_final, forbiddenRawSensorSpeechRe, `${rec.id}: speak_final leaked raw sensor field: ${args.speak_final}`)
          if (!sawPersonEvidence) {
            assert.doesNotMatch(args.speak_final, phantomPersonClaimRe, `${rec.id}: speak_final claimed person sighting with 0 people visible: ${args.speak_final}`)
          }
          if (rec.origin === 'autonomy' && hadObstacleOrTrackingStop && !sawPersonEvidence) {
            assert.fail(`${rec.id}: origin="autonomy" with people===0 must omit speak_final after obstacle/tracking stop: ${args.speak_final}`)
          }
        }
      }
    }
  }

  // 2) Verify all 3 context-aware origin="body_event" companion families in BOTH dev and eval
  const verifyBodyEventSplit = (records: typeof development, expectedPerFamily: number, label: string) => {
    const wakes = records.filter(r => String(r.scenarioType) === 'body_event_startup_wake')
    const pickups = records.filter(r => String(r.scenarioType) === 'body_event_picked_up_or_moved')
    const stalls = records.filter(r => String(r.scenarioType) === 'body_event_tipped_or_stalled')
    assert.equal(wakes.length, expectedPerFamily, `${label}: wake count mismatch`)
    assert.equal(pickups.length, expectedPerFamily, `${label}: pickup count mismatch`)
    assert.equal(stalls.length, expectedPerFamily, `${label}: tipped/stalled count mismatch`)

    let wakeEmptySilent = 0
    let wakePersonGreeted = 0
    for (const rec of wakes) {
      assert.equal(rec.origin, 'body_event')
      assert.equal(rec.enableThinking, true)
      const env = activeEnv(rec)
      assert.equal(env.body_event?.data?.kind, 'wake')
      assert.ok(env.companion?.foreground_mind?.activeInnerThread, `${rec.id}: missing activeInnerThread`)
      const hasPerson = (env.robot?.perception?.objects ?? []).some((o: any) => o?.label === 'person')
      const finalCall = rec.messages.filter(m => m.role === 'assistant').at(-1)?.tool_calls?.[0]
      assert.equal(finalCall?.function.name, 'complete_or_park_objective')
      const sf = finalCall?.function.arguments.speak_final
      if (!hasPerson || env.quiet_hours?.active === true) {
        assert.equal(sf, undefined, `${rec.id}: alone/quiet startup wake must NOT emit speak_final`)
        wakeEmptySilent += 1
      } else {
        assert.ok(typeof sf === 'string' && sf.trim().length > 0, `${rec.id}: person-present startup wake must greet naturally`)
        wakePersonGreeted += 1
      }
    }
    assert.equal(wakeEmptySilent, expectedPerFamily / 2, `${label}: expected 50% quiet/alone wakes`)
    assert.equal(wakePersonGreeted, expectedPerFamily / 2, `${label}: expected 50% person-present wakes`)

    let pickupWithParkedObj = 0
    for (const rec of pickups) {
      assert.equal(rec.origin, 'body_event')
      assert.equal(rec.enableThinking, true)
      const env = activeEnv(rec)
      assert.equal(env.body_event?.data?.kind, 'rapid_movement')
      if (env.parked_objective && env.companion?.foreground_mind?.parkedObjective) pickupWithParkedObj += 1
      const calls = rec.messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? [])
      assert.ok(
        calls.some(tc => tc.function.name === 'control_posture_or_expression' && tc.function.arguments.kind === 'face_expression'),
        `${rec.id}: rapid_movement must set surprised/curious face_expression`,
      )
      assert.ok(
        calls.some(tc => tc.function.name === 'sense_environment' && tc.function.arguments.inspect_frame === true),
        `${rec.id}: rapid_movement must inspect live camera frame to see where it was set down`,
      )
    }
    assert.ok(pickupWithParkedObj >= Math.floor(expectedPerFamily * 0.6), `${label}: expected >=60% rapid_movement with parked_objective`)

    let tippedCount = 0
    let servoStallCount = 0
    let tippedActiveMotionStopped = 0
    for (const rec of stalls) {
      assert.equal(rec.origin, 'body_event')
      assert.equal(rec.enableThinking, true)
      const env = activeEnv(rec)
      const kind = env.body_event?.data?.kind
      const calls = rec.messages.filter(m => m.role === 'assistant').flatMap(m => m.tool_calls ?? [])
      if (kind === 'tipped') {
        tippedCount += 1
        assert.ok(
          calls.some(tc => tc.function.name === 'control_posture_or_expression' && tc.function.arguments.kind === 'face_expression'),
          `${rec.id}: tipped must set confused/surprised face_expression`,
        )
        if (env.body_event?.data?.active_motion) {
          assert.ok(
            calls.some(tc => tc.function.name === 'move_body' && tc.function.arguments.mode === 'stop' && tc.function.arguments.release_servos === false),
            `${rec.id}: tipped during active_motion must call move_body(mode="stop", release_servos=false)`,
          )
          tippedActiveMotionStopped += 1
        }
      } else if (kind === 'servo_stall') {
        servoStallCount += 1
        assert.equal(env.body_event?.data?.outputs_released, true)
        assert.ok(Array.isArray(env.body_event?.data?.stalled_joint_names) && env.body_event.data.stalled_joint_names.length >= 1)
        assert.equal(
          calls.some(tc => tc.function.name === 'move_body'),
          false,
          `${rec.id}: servo_stall with outputs_released=true must not command move_body`,
        )
      } else {
        assert.fail(`${rec.id}: unexpected body_event kind "${kind}"`)
      }
    }
    assert.equal(tippedCount, expectedPerFamily / 2, `${label}: expected 50% tipped`)
    assert.equal(servoStallCount, expectedPerFamily / 2, `${label}: expected 50% servo_stall`)
    assert.ok(tippedActiveMotionStopped >= 2, `${label}: expected active_motion tipped clean stop coverage`)
  }

  verifyBodyEventSplit(development, 64, 'dev')
  verifyBodyEventSplit(evaluation, 10, 'eval')
})

test('C22 invariants: zero pre-inspect_frame target_point approaches, enableThinking=false coverage across every human scenario family, and fresh-frame grounding over stale recent_dialogue descriptions', () => {
  const { development, evaluation } = generateToolLoopDataset()
  const allRecords = [...development, ...evaluation]

  const humanNoThinkByScenario = new Map<string, number>()
  const humanThinkByScenario = new Map<string, number>()
  let staleHistoryContrastDev = 0
  let staleHistoryContrastEval = 0
  let conversationalGestureImpressionCount = 0

  for (const rec of allRecords) {
    if (rec.origin === 'autonomy' || rec.origin === 'body_event') {
      assert.equal(rec.enableThinking, true, `${rec.id}: ${rec.origin} must always set enableThinking=true`)
    } else {
      assert.equal(rec.origin, 'human')
      if (rec.enableThinking === false) {
        humanNoThinkByScenario.set(rec.scenarioType, (humanNoThinkByScenario.get(rec.scenarioType) ?? 0) + 1)
      } else {
        humanThinkByScenario.set(rec.scenarioType, (humanThinkByScenario.get(rec.scenarioType) ?? 0) + 1)
      }
    }

    // 1) Zero move_body(mode="approach" | target_point) calls before inspecting a live frame
    let inspectedLiveFrame = false
    for (const msg of rec.messages) {
      if (msg.role !== 'assistant') continue
      const calls = msg.tool_calls ?? []
      for (const tc of calls) {
        const args = tc.function.arguments as Record<string, unknown>
        if (
          tc.function.name === 'move_body'
          && (args.mode === 'approach' || Array.isArray(args.target_point))
        ) {
          assert.equal(
            inspectedLiveFrame,
            true,
            `${rec.id}: move_body(approach/target_point) must never run before sense_environment(inspect_frame|capture_photo)`,
          )
        }
      }
      if (
        calls.some(
          tc =>
            tc.function.name === 'sense_environment'
            && (tc.function.arguments.inspect_frame === true || tc.function.arguments.capture_photo === true),
        )
      ) {
        inspectedLiveFrame = true
      }
    }

    // 2) Verify stale native prefix prior-heading contrast trajectories never echo the stale assistant description
    const env = activeEnv(rec)
    if (/\b(impression of the room|thoughts on the space|how this (?:room|area) (?:looks|feels) to you)\b/i.test(String(env.request ?? ''))) {
      conversationalGestureImpressionCount += 1
    }
    const prefix = prefixMessages(rec)
    if (
      (rec.scenarioType === 'visual_scene_description' || rec.scenarioType === 'visual_scene_description_direct')
      && prefix.length === 2
      && /\b(other side|earlier heading|previous side|earlier direction|earlier spot)\b/i.test(String(prefix[0]?.content ?? ''))
    ) {
      const staleAssistantDesc = String(prefix[1]?.content ?? '').trim()
      const finalCall = activeMessages(rec).filter(m => m.role === 'assistant').at(-1)?.tool_calls?.[0]
      const speakFinal = String(finalCall?.function.arguments.speak_final ?? '').trim()
      assert.ok(staleAssistantDesc.length > 20 && speakFinal.length > 20)
      assert.equal(
        speakFinal.includes(staleAssistantDesc),
        false,
        `${rec.id}: speak_final must describe the newly inspected frame rather than echoing stale prefix dialogue`,
      )
      if (rec.split === 'development') staleHistoryContrastDev += 1
      else staleHistoryContrastEval += 1
    }
  }

  // Every human scenario family must have enableThinking=false examples matching unified environment-mode.json
  const humanScenarios = new Set([...humanNoThinkByScenario.keys(), ...humanThinkByScenario.keys()])
  assert.ok(humanScenarios.size >= 19, `Expected >=19 human scenario families, got ${humanScenarios.size}`)
  for (const scenario of humanScenarios) {
    const noThink = humanNoThinkByScenario.get(scenario) ?? 0
    assert.ok(noThink >= 8, `Expected >=8 enableThinking=false trajectories for human scenario "${scenario}", got ${noThink}`)
  }
  assert.ok(staleHistoryContrastDev >= 110, `Expected >=110 dev stale-history contrast trajectories, got ${staleHistoryContrastDev}`)
  assert.ok(staleHistoryContrastEval >= 18, `Expected >=18 eval stale-history contrast trajectories, got ${staleHistoryContrastEval}`)
  assert.ok(conversationalGestureImpressionCount >= 24, `Expected >=24 conversational gesture+impression trajectories, got ${conversationalGestureImpressionCount}`)
})
