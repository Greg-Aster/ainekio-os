import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after, mock } from 'node:test'
import type { SvelteFlowGraph } from '../../cognitive-graph-schema.js'

const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'environment-request-routing-'))
process.env.METAHUMAN_ROOT = isolatedRoot
globalThis.fetch = async () => { throw new Error('Network access is forbidden in routing tests') }

const router = await import('../../model-router.js')
const calls: any[] = []
let triageResult: Record<string, any> = { route: 'simple_chat', needsMemory: false, needsToolUse: false }
let oneShotResult: any = { program: null, taskDecision: null }
let reasoningTurns: Array<Record<string, any>> = []
let reasoningIndex = 0

mock.module('../../model-router.js', {
  namedExports: {
    ...router,
    callLLM: async (options: any) => {
      calls.push(structuredClone({
        role: options.role,
        modelId: options.modelId,
        messages: options.messages,
        tools: options.tools,
        options: options.options,
      }))
      if (options.role === 'orchestrator') {
        return { content: JSON.stringify(triageResult) }
      }
      if (options.role === 'environmentActionSelector') {
        return { content: JSON.stringify(oneShotResult) }
      }
      const turn = reasoningTurns[reasoningIndex] ?? {
        content: 'Done.',
        thinking: '',
        toolCalls: [],
        finishReason: 'stop',
      }
      reasoningIndex += 1
      return turn
    },
  },
})

const { OrchestratorLLMNode, SLIM_TRIAGE_SYSTEM_HEADER, SLIM_TRIAGE_JSON_SCHEMA } = await import('../../nodes/llm/orchestrator-llm.node.js')
const { executeGraph } = await import('../../graph-executor.js')
const { nodeExecutors } = await import('../../nodes/index.js')
const { ExecutionStore } = await import('../../durable-execution/store.js')
const { executionDefinition } = await import('../../durable-execution/graph-contract.js')
const { eventBus } = await import('../../infrastructure/event-bus/client.js')
eventBus.disconnect()

after(() => {
  eventBus.disconnect()
  mock.restoreAll()
  fs.rmSync(isolatedRoot, { recursive: true, force: true })
})

const envGraph = JSON.parse(
  fs.readFileSync(new URL('../../../../../etc/cognitive-graphs/environment-mode.json', import.meta.url), 'utf8'),
) as SvelteFlowGraph
fs.mkdirSync(path.join(isolatedRoot, 'etc/cognitive-graphs'), { recursive: true })
fs.copyFileSync(
  new URL('../../../../../etc/cognitive-graphs/robot-active-task-mode.json', import.meta.url),
  path.join(isolatedRoot, 'etc/cognitive-graphs/robot-active-task-mode.json'),
)
fs.copyFileSync(
  new URL('../../../../../etc/cognitive-graphs/environment-conversation-mode.json', import.meta.url),
  path.join(isolatedRoot, 'etc/cognitive-graphs/environment-conversation-mode.json'),
)
const { setEnvironmentBridgeEnabled, subscribeEnvironmentActions, recordEnvironmentObservation } = await import('../../environment-interface/store.js')
const triageProperties = {
  role: 'orchestrator',
  outputContract: 'slim_triage',
  temperature: 0,
  maxTokens: -1,
  enableThinking: false,
}

const observation = {
  sessionId: 'robot-1',
  environmentId: 'fixture',
  timestamp: '2026-11-27T12:00:00Z',
  capabilities: {
    actions: ['requestMotion', 'move', 'captureImage', 'faceExpression', 'stop'],
    expressionLibrary: [{ name: 'happy', label: 'Warm smile' }],
    locomotion: { gaits: ['walk', 'trot'], directions: ['fwd', 'back', 'left', 'right', 'stop'] },
  },
  state: {
    body: { authenticated: true, robotId: 'ainekio-v2' },
    spatialCuriosity: { currentSector: 2, headingDeg: 90, sectors: [{ sector: 2, visits: 1, objects: ['desk'] }] },
  },
}

test('input received during recall reaches active-task initial state before any program phase runs', async () => {
  const { environmentActiveTaskNode } = await import('./active-task.node.js')
  const userInput = { userMessage: 'A later input', timestamp: 456 }
  let childContext: any
  const result = await environmentActiveTaskNode.execute(
    {
      program: { steps: [{ kind: 'action', action: { type: 'requestMotion', description: 'wave' } }] },
      sessionId: 'robot-1',
      userInput,
    },
    {
      username: 'routing-fixture',
      graphExecution: {
        callGraph: async (_graph: unknown, context: any) => {
          childContext = context
          return {
            nodes: new Map([['wait', {
              definition: { type: 'environment_active_task_wait' },
              status: 'completed',
              outputs: { state: context.activeTaskInitialState },
            }]]),
          }
        },
        task: () => null,
        frame: () => undefined,
      },
    } as any,
    {},
  )
  assert.deepEqual(childContext.activeTaskInitialState.userInput, userInput)
  assert.equal(childContext.activeTaskInitialState.instructionRevision, 1)
  assert.equal(childContext.activeTaskInitialState.stepIndex, 0)
  assert.deepEqual(result.userInput, userInput)
  assert.equal(result.finished, false)
})

test('slim 4-way triage classifies routes cleanly and uses SLIM_TRIAGE_SYSTEM_HEADER when promptDistilled', async () => {
  calls.length = 0
  triageResult = { route: 'multi_step_loop', needsMemory: true, needsToolUse: false, memoryQuery: 'keys location' }
  const normal = await OrchestratorLLMNode.execute({ message: 'Find my keys' }, {}, triageProperties)
  assert.equal(normal.route, 'multi_step_loop')
  assert.equal(normal.isMultiStepLoop, true)
  assert.equal(normal.isEmbodiedReply, false)
  assert.equal(normal.isOneShotAction, false)
  assert.equal(normal.isSimpleChat, false)
  assert.equal(normal.needsMemory, true)
  assert.equal(normal.memoryQuery, 'keys location')
  assert.deepEqual(calls[0].options.jsonSchema, SLIM_TRIAGE_JSON_SCHEMA)

  triageResult = { route: 'embodied_reply', needsMemory: false, needsToolUse: false }
  const embodied = await OrchestratorLLMNode.execute(
    { message: 'Wave hello and say good morning' },
    { promptDistilledOrchestrator: true } as any,
    triageProperties,
  )
  assert.equal(calls[1].messages[0].content, SLIM_TRIAGE_SYSTEM_HEADER)
  assert.equal(embodied.route, 'embodied_reply')
  assert.equal(embodied.isEmbodiedReply, true)
  assert.equal(embodied.isOneShotAction, false)
  assert.equal(embodied.isSimpleChat, false)
  assert.equal(embodied.isMultiStepLoop, false)
  assert.equal(embodied.needsResponse, true)
  assert.equal(embodied.needsAction, true)
})

test('unified environment-mode runs direct native tool loop for physical gestures without waking 0.8B triage or 1-shot selector', async () => {
  setEnvironmentBridgeEnabled(true)
  recordEnvironmentObservation(observation as any)
  const unsubscribe = subscribeEnvironmentActions('robot-1', () => {})
  const runTurn = async (turns: Array<Record<string, any>>) => {
    calls.length = 0
    reasoningTurns = turns
    reasoningIndex = 0
    const spoken: string[] = []
    const spokenThoughts: string[] = []
    const dispatchOrder: string[] = []
    const store = new ExecutionStore(':memory:')
    const definition = executionDefinition(envGraph)
    const execution = store.create('routing-fixture', definition)
    const lease = store.claim(execution.executionId, definition)
    const replacements: Record<string, (...args: any[]) => Promise<any>> = {
      environment_bridge_input: async () => ({ observation, sessionId: 'robot-1', isTriggeringObservation: false }),
      conversation_history: async () => ({ history: [] }),
      inner_dialogue_buffer: async (inputs: any) => ({ saved: true, persisted: true, entries: inputs.entries ?? [], passthrough: inputs.passthrough }),
      tts: async (inputs: any) => {
        if (inputs.conversation) {
          spoken.push(String(inputs.conversation))
          dispatchOrder.push(`conversation:${inputs.conversation}`)
        }
        if (inputs.innerDialogue) {
          spokenThoughts.push(String(inputs.innerDialogue))
          dispatchOrder.push(`inner:${inputs.innerDialogue}`)
        }
        return { queued: true, itemId: 'tts-1' }
      },
      workflow_call: async () => ({ executed: true }),
      robot_status_out: async () => ({ persisted: true }),
    }
    const originals = new Map(Object.keys(replacements).map(key => [key, nodeExecutors.get(key)!]))
    for (const [key, fn] of Object.entries(replacements)) nodeExecutors.set(key, fn)
    try {
      let state = await executeGraph(envGraph, {
        username: 'routing-fixture',
        userMessage: 'Wave hello!',
        cognitiveMode: 'environment',
        currentTime: '2026-11-27T12:00:00Z',
      }, undefined, undefined, { store, lease })
      if (state.status === 'waiting') {
        const dispatch = store.pendingDispatches().find(d => d.kind === 'coordinator_work' && d.actionId)
        if (dispatch) {
          const ev = store.appendEvent(execution.executionId, {
            eventId: 'ev-wave-done',
            kind: 'physical_result',
            actionId: dispatch.actionId ?? 'wave-act',
            payload: { feedback: { actionId: dispatch.actionId ?? 'wave-act', type: 'completed', message: 'Wave finished' } },
          })
          state = await executeGraph(envGraph, {}, undefined, undefined, { store, lease, resumeEventId: ev.eventId })
        }
      }
      return { state, spoken, spokenThoughts, dispatchOrder }
    } finally {
      for (const [key, fn] of originals) nodeExecutors.set(key, fn)
      store.close()
    }
  }

  try {
    // Direct gesture through native control_posture_or_expression (ZERO orchestrator / environmentActionSelector calls)
    const direct = await runTurn([
      {
        content: '',
        thinking: '',
        toolCalls: [{
          id: 'tc_wave_1',
          type: 'function',
          function: {
            name: 'control_posture_or_expression',
            arguments: JSON.stringify({ kind: 'freestyle_gesture', description: 'wave' }),
          },
        }],
        finishReason: 'tool_calls',
      },
      {
        content: '',
        thinking: '',
        toolCalls: [{
          id: 'tc_wave_done',
          type: 'function',
          function: {
            name: 'complete_or_park_objective',
            arguments: JSON.stringify({ status: 'completed', summary: 'Waved hello.' }),
          },
        }],
        finishReason: 'tool_calls',
      },
    ])
    assert.equal(direct.state.status, 'completed', direct.state.error?.stack)
    assert.deepEqual(calls.map(c => c.role), ['persona', 'persona'])
    assert.deepEqual(calls.map(c => c.options.enableThinking), [false, false])
    assert.deepEqual(calls.map(c => c.options.reasoningEffort), [undefined, undefined])
    assert.deepEqual(direct.spoken, [])

    // Direct plain-text reply runs in a single persona call with immediate enableThinking=false;
    // raw <think> scratchpads stay silent on tts-thinking-out while deliberate speak_aloud(mode: "inner") voices ahead of outward speech.
    const directChat = await runTurn([{
      content: 'Sure thing, waving now!',
      thinking: 'Scratchpad reasoning stays in Inner Buffer without KLC2 playback.',
      toolCalls: [],
      finishReason: 'stop',
    }])
    assert.equal(directChat.state.status, 'completed', directChat.state.error?.stack)
    assert.deepEqual(calls.map(c => c.role), ['persona'])
    assert.equal(calls[0].options.enableThinking, false, 'Interactive human iteration 1 runs with immediate enableThinking=false')
    assert.equal(calls[0].options.reasoningEffort, undefined)
    assert.deepEqual(directChat.spoken, ['Sure thing, waving now!'])
    assert.deepEqual(directChat.spokenThoughts, [])
    assert.deepEqual(directChat.dispatchOrder, ['conversation:Sure thing, waving now!'])

    const deliberateInnerAndOutward = await runTurn([
      {
        content: '',
        thinking: 'Tool planning scratchpad.',
        toolCalls: [
          { id: 'tc_in_1', type: 'function', function: { name: 'speak_aloud', arguments: JSON.stringify({ text: 'Replying warmly.', mode: 'inner' }) } },
          { id: 'tc_out_1', type: 'function', function: { name: 'speak_aloud', arguments: JSON.stringify({ text: 'Sure thing, waving now!', mode: 'conversation' }) } },
        ],
        finishReason: 'tool_calls',
      },
      {
        content: '',
        thinking: '',
        toolCalls: [
          { id: 'tc_done_1', type: 'function', function: { name: 'complete_or_park_objective', arguments: JSON.stringify({ status: 'completed', summary: 'Replied warmly.' }) } },
        ],
        finishReason: 'tool_calls',
      },
    ])
    assert.equal(deliberateInnerAndOutward.state.status, 'completed', deliberateInnerAndOutward.state.error?.stack)
    assert.deepEqual(deliberateInnerAndOutward.spokenThoughts, ['Replying warmly.'])
    assert.deepEqual(
      deliberateInnerAndOutward.dispatchOrder,
      ['inner:Replying warmly.', 'conversation:Sure thing, waving now!'],
      'tts-thinking-out dispatches deliberate role:thought ahead of tts-out via topological control edge for same-step Kiolec -> Kokoro FIFO ordering',
    )
  } finally {
    unsubscribe()
  }
})

test('multi-step Find my keys loop fires mid-loop TTS immediately, preserves KV prefix under Guardrail D3 steering, and reports factual duplicate calls without Gate 3 caps', async () => {
  setEnvironmentBridgeEnabled(true)
  recordEnvironmentObservation(observation as any)
  const unsubscribe = subscribeEnvironmentActions('robot-1', () => {})
  calls.length = 0
  triageResult = { route: 'multi_step_loop', needsMemory: false, needsToolUse: false }
  const testJpeg = 'data:image/jpeg;base64,/9j/2gAA/9k='
  reasoningTurns = [
    // Step 1: sense_environment (curiosity_sectors baseline)
    {
      content: '',
      thinking: 'Check what is currently visible before moving.',
      toolCalls: [{ id: 'tc_1', type: 'function', function: { name: 'sense_environment', arguments: JSON.stringify({ curiosity_sectors: true }) } }],
      finishReason: 'tool_calls',
    },
    // Step 2: identical duplicate sense_environment + deliberate inner thought + mid-loop speak_aloud
    {
      content: '',
      thinking: 'Check again and tell the user I am searching.',
      toolCalls: [
        { id: 'tc_2a', type: 'function', function: { name: 'sense_environment', arguments: JSON.stringify({ curiosity_sectors: true }) } },
        { id: 'tc_2_inner', type: 'function', function: { name: 'speak_aloud', arguments: JSON.stringify({ text: 'Maybe the keys are near the desk.', mode: 'inner' }) } },
        { id: 'tc_2b', type: 'function', function: { name: 'speak_aloud', arguments: JSON.stringify({ text: 'Looking around for your keys now.' }) } },
      ],
      finishReason: 'tool_calls',
    },
    // Step 3: capture_photo -> waits on captureImage receipt + drains additive user_steering into role:'tool'
    {
      content: '',
      thinking: 'Capture a photo to inspect the desk.',
      toolCalls: [{ id: 'tc_3', type: 'function', function: { name: 'sense_environment', arguments: JSON.stringify({ capture_photo: true }) } }],
      finishReason: 'tool_calls',
    },
    // Step 4: complete_or_park_objective with speak_final
    {
      content: '',
      thinking: 'Found the keys on the desk.',
      toolCalls: [{
        id: 'tc_4',
        type: 'function',
        function: {
          name: 'complete_or_park_objective',
          arguments: JSON.stringify({
            status: 'completed',
            summary: 'Located keys on the desk.',
            speak_final: 'Found your keys right on the desk!',
          }),
        },
      }],
      finishReason: 'tool_calls',
    },
  ]
  reasoningIndex = 0

  const spokenTimeline: Array<{ step: number; text: string }> = []
  const thinkingTimeline: Array<{ step: number; text: string }> = []
  const combinedTimeline: Array<{ step: number; mode: 'inner' | 'conversation'; text: string }> = []
  const recordedInnerEntries: any[] = []
  let deliveryCalls = 0
  let statusCalls = 0
  const store = new ExecutionStore(':memory:')
  const definition = executionDefinition(envGraph)
  const execution = store.create('routing-fixture', definition)
  const lease = store.claim(execution.executionId, definition)

  const replacements: Record<string, (...args: any[]) => Promise<any>> = {
    environment_bridge_input: async () => ({ observation, sessionId: 'robot-1', isTriggeringObservation: false }),
    conversation_history: async () => ({ history: [{ role: 'user', content: 'Earlier turn.' }] }),
    inner_dialogue_buffer: async (inputs: any) => {
      if (Array.isArray(inputs.entries)) recordedInnerEntries.push(...inputs.entries)
      return { saved: true, persisted: true, entries: inputs.entries ?? [], passthrough: inputs.passthrough }
    },
    tts: async (inputs: any) => {
      if (inputs.conversation) {
        const text = String(inputs.conversation)
        spokenTimeline.push({ step: reasoningIndex, text })
        combinedTimeline.push({ step: reasoningIndex, mode: 'conversation', text })
        return { queued: true, itemId: `tts-${spokenTimeline.length}`, delivery: { accepted: true, route: 'robot' } }
      }
      if (inputs.innerDialogue) {
        const text = String(inputs.innerDialogue)
        thinkingTimeline.push({ step: reasoningIndex, text })
        combinedTimeline.push({ step: reasoningIndex, mode: 'inner', text })
        return { queued: true, itemId: `tts-inner-${thinkingTimeline.length}`, delivery: { accepted: true, route: 'robot' } }
      }
      return { queued: false, itemId: '' }
    },
    workflow_call: async (inputs: any, _ctx: any, props: any) => {
      if (props?.graph === 'environment-conversation') {
        deliveryCalls += 1
        assert.equal(inputs.context.environmentConversationSpeak, false, 'Parent tts-out already spoke final text')
      }
      return { executed: true }
    },
    robot_status_out: async () => { statusCalls += 1; return { persisted: true } },
  }
  const originals = new Map(Object.keys(replacements).map(key => [key, nodeExecutors.get(key)!]))
  for (const [key, fn] of Object.entries(replacements)) nodeExecutors.set(key, fn)

  try {
    let state = await executeGraph(envGraph, {
      username: 'routing-fixture',
      userMessage: 'Find my keys',
      cognitiveMode: 'environment',
      currentTime: '2026-11-27T12:00:00Z',
    }, undefined, undefined, { store, lease })

    // Step 3 waits on captureImage physical command; inject additive user_steering while waiting!
    assert.equal(state.status, 'waiting', 'Step 3 pauses awaiting captureImage physical receipt')
    assert.equal(spokenTimeline.length, 1, 'Mid-loop speak_aloud fired TTS immediately on Step 2 before Step 3')
    assert.equal(spokenTimeline[0].text, 'Looking around for your keys now.')
    assert.deepEqual(
      thinkingTimeline.map(item => item.text),
      ['Maybe the keys are near the desk.'],
      'Inner Kiolec TTS fires strictly on deliberate role:thought outputs (never raw <think> scratchpads), ordered ahead of Step 2 outward Kokoro speech',
    )
    assert.deepEqual(
      combinedTimeline.filter(item => item.step === 2),
      [
        { step: 2, mode: 'inner', text: 'Maybe the keys are near the desk.' },
        { step: 2, mode: 'conversation', text: 'Looking around for your keys now.' },
      ],
    )

    // Verify duplicate call metadata on Step 2's tc_2a without triggering any Gate 3 breaker
    const step3InputMessages = calls.filter(c => c.role === 'persona')[2].messages
    const dupToolMsg = step3InputMessages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'tc_2a')
    assert.ok(dupToolMsg)
    const dupBody = JSON.parse(dupToolMsg.content)
    assert.equal(dupBody.duplicate_of_call_id, 'tc_1')

    // Deliver additive user_steering + captureImage completion receipt + correlated observation_received JPEG frame
    store.appendEvent(execution.executionId, {
      eventId: 'steer-1',
      kind: 'user_steering',
      payload: { userMessage: 'Check near the lamp too', speaker: 'Greg' },
    })
    const captureDispatch = store.pendingDispatches().find(d => d.kind === 'coordinator_work' && d.actionId)!
    assert.ok(captureDispatch)
    const captureActionId = captureDispatch.actionId ?? 'cap-1'
    store.appendEvent(execution.executionId, {
      eventId: 'capture-obs',
      kind: 'observation_received',
      actionId: captureActionId,
      payload: {
        environmentObservation: {
          ...observation,
          visual: {
            id: 'frame-keys-1',
            timestamp: '2026-11-27T12:00:05Z',
            dataUrl: testJpeg,
            mimeType: 'image/jpeg',
            metadata: { actionId: captureActionId },
          },
        },
      },
    })
    const captureEvent = store.appendEvent(execution.executionId, {
      eventId: 'capture-done',
      kind: 'physical_result',
      actionId: captureActionId,
      payload: {
        feedback: { actionId: captureActionId, type: 'completed', message: 'Captured' },
      },
    })

    state = await executeGraph(envGraph, {}, undefined, undefined, { store, lease, resumeEventId: captureEvent.eventId })
    assert.equal(state.status, 'completed', state.error?.stack)

    // Verify Step 4 messages preserved immutable messages[0], attached JPEG + live_user_steering inside role:'tool' (zero extra role:'user'!)
    assert.equal(calls.filter(c => c.role === 'orchestrator').length, 0, 'Environment Mode enters reasoning-model directly without fast-triage')
    const personaCalls = calls.filter(c => c.role === 'persona')
    assert.equal(personaCalls.length, 4)
    assert.deepEqual(
      personaCalls.map(c => ({ enableThinking: c.options.enableThinking, reasoningEffort: c.options.reasoningEffort })),
      [
        { enableThinking: false, reasoningEffort: undefined },
        { enableThinking: true, reasoningEffort: 'low' },
        { enableThinking: true, reasoningEffort: 'low' },
        { enableThinking: true, reasoningEffort: 'low' },
      ],
      'Interactive human turn enters Step 1 with enableThinking=false, then enables purposeful thinking (reasoningEffort="low") on Steps 2..4 after sense_environment',
    )
    assert.equal(personaCalls[0].messages[0].content, personaCalls[3].messages[0].content, 'messages[0] stays byte-identical across all loop turns')
    const initialUserMsgCount = personaCalls[0].messages.filter((m: any) => m.role === 'user').length
    const step4Messages = personaCalls[3].messages
    assert.equal(
      step4Messages.filter((m: any) => m.role === 'user').length,
      initialUserMsgCount,
      'Guardrail D3: additive steering must not append a mid-loop role:user message',
    )
    assert.deepEqual(
      step4Messages.slice(0, personaCalls[0].messages.length),
      personaCalls[0].messages,
      'Prefix messages (system + dialogue prefix + active turn envelope) stay byte-identical across all 4 steps',
    )
    const captureToolMsg = step4Messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'tc_3')
    assert.ok(captureToolMsg)
    const toolText = typeof captureToolMsg.content === 'string'
      ? captureToolMsg.content
      : captureToolMsg.content.find((p: any) => p.type === 'text')?.text
    const toolJson = JSON.parse(toolText)
    assert.equal(toolJson.live_user_steering?.[0]?.text, 'Check near the lamp too')
    if (Array.isArray(captureToolMsg.content)) {
      assert.equal(captureToolMsg.content.some((p: any) => p.type === 'image_url' && p.image_url?.url === testJpeg), true)
    }

    assert.equal(spokenTimeline.length, 2)
    assert.equal(spokenTimeline[1].text, 'Found your keys right on the desk!')
    assert.equal(thinkingTimeline.length, 1, 'Raw <think> on Steps 1, 3, and 4 is never vocalized via KLC2')
    assert.deepEqual(
      combinedTimeline.filter(item => item.step === 4),
      [
        { step: 4, mode: 'conversation', text: 'Found your keys right on the desk!' },
      ],
    )
    assert.equal(recordedInnerEntries.length, 5, 'Inner Dialogue Buffer records all 4 reasoning entries plus Step 2 deliberate thought')
    assert.equal(recordedInnerEntries[0].role, 'reasoning')
    assert.equal(deliveryCalls, 2, 'Mid-loop speak_aloud and terminal speak_final each deliver once in real time')
    assert.equal(statusCalls, 1)
    assert.equal(envGraph.scheduler?.maxLoopIterations, 0)
  } finally {
    unsubscribe()
    for (const [key, fn] of originals) nodeExecutors.set(key, fn)
    store.close()
  }
})

test('move_body(approach) returns target_not_visible without starting blind walk when target is absent, and records visualFrame when visible', async () => {
  const { embodiedToolDispatchNode, formatSpeakableThought } = await import('./embodied-tool-dispatch.node.js')
  setEnvironmentBridgeEnabled(true)
  const now = new Date().toISOString()
  const frame = {
    id: 'ainekio-camera-gw-1-ainekio-v2-1-1',
    timestamp: now,
    mimeType: 'image/jpeg',
    dataUrl: 'data:image/jpeg;base64,/9j/2gAA/9k=',
  }
  recordEnvironmentObservation({
    ...(observation as any),
    timestamp: now,
    visual: frame,
    state: {
      ...observation.state,
      body: { authenticated: true, robotId: 'ainekio-v2', cameraReady: true },
      gateway: { robots: { 'ainekio-v2': { epoch: 1, connection_state: 'online' } } },
      activeMovementUpdates: { gatewayInstance: 'gw-1' },
    },
  })
  const unsubscribe = subscribeEnvironmentActions('robot-1', () => {})
  try {
    const recordedFrames: any[] = []
    const dispatches: any[] = []
    const execCtx: any = {
      username: 'routing-fixture',
      graphExecution: {
        executionId: 'exec-approach',
        occurrenceId: 'occ-1',
        dispatch: (d: any) => { dispatches.push(d); return { effectId: `eff-${dispatches.length}` } },
        recordFrames: (frames: any[]) => recordedFrames.push(...frames),
        frame: (id: string) => recordedFrames.find(f => f.id === id),
      },
    }

    // Case 1: target absent from perception -> immediate target_not_visible, zero active_task / blind visual walk!
    const absentRes: any = await embodiedToolDispatchNode.execute({
      sessionId: 'robot-1',
      origin: 'autonomy',
      instruction: 'Approach the mug',
      thinking: 'Trying to approach the unseen mug.',
      toolCalls: [{
        id: 'tc_absent',
        type: 'function',
        function: { name: 'move_body', arguments: JSON.stringify({ mode: 'approach', target_label_or_id: 'e2d916dd:1' }) },
      }],
    }, execCtx, {})
    assert.equal(absentRes.dispatchState.pendingItems.length, 1)
    assert.equal(absentRes.dispatchState.pendingItems[0].kind, 'immediate')
    assert.equal(absentRes.dispatchState.pendingItems[0].immediateResult.status, 'target_not_visible')
    assert.equal(absentRes.dispatchState.pendingItems[0].immediateResult.target, 'e2d916dd:1')
    assert.match(absentRes.dispatchState.pendingItems[0].immediateResult.hint, /sense_environment/)
    assert.equal(dispatches.length, 0)
    assert.equal(absentRes.hasInnerThoughts, true)
    assert.equal(absentRes.hasConversationSpeech, false)
    assert.equal(absentRes.innerEntries[0].role, 'reasoning')

    // Case 2: target visible in perception -> valid kind:'approach' active_task + frame recorded!
    const { recordEnvironmentPerception } = await import('../../environment-interface/store.js')
    await recordEnvironmentPerception('robot-1', {
      version: 1,
      robotId: 'ainekio-v2',
      epoch: 1,
      gatewayInstance: 'gw-1',
      frameCounter: 1,
      timeBasis: 'gateway_receipt',
      observedAt: now,
      expiresAt: new Date(Date.now() + 10_000).toISOString(),
      backend: 'rt-detr',
      model: 'owlv2',
      summary: 'Red mug visible',
      objects: [{ trackId: 'q1:7', label: 'red mug', box: { x: 0.3, y: 0.4, width: 0.2, height: 0.25 } }],
      uncertainties: [],
    })
    const visibleRes: any = await embodiedToolDispatchNode.execute({
      sessionId: 'robot-1',
      origin: 'human',
      instruction: 'Approach the red mug',
      thinking: '',
      toolCalls: [{
        id: 'tc_visible',
        type: 'function',
        function: { name: 'move_body', arguments: JSON.stringify({ mode: 'approach', target_label_or_id: 'q1:7', stop_meters: 0.4 }) },
      }],
    }, execCtx, {})
    assert.equal(visibleRes.dispatchState.pendingItems[0].kind, 'active_task')
    assert.equal(visibleRes.dispatchState.pendingItems[0].activeTaskProgram.steps[0].action.locomotionGoal.kind, 'approach')
    assert.equal(
      visibleRes.dispatchState.pendingItems[0].activeTaskProgram.steps[0].action.locomotionGoal.target.frameId,
      'ainekio-camera-gw-1-ainekio-v2-1-1',
    )
    assert.equal(
      recordedFrames.some(f => f.id === 'ainekio-camera-gw-1-ainekio-v2-1-1'),
      true,
      'Visible approach must record matching perception visualFrame on graphExecution',
    )

    // Verify formatSpeakableThought cleans markdown/JSON and bounds at sentence boundary <= 320 chars
    const longThought = '**Step 1**: Let me look near the desk. {"mode":"walk","meters":0.5} '
      + 'I see a lamp and a notebook near the left corner. '
      + 'Perhaps the keys slid behind the monitor stand while you were working earlier today. '
      + 'I will turn slightly left and take a closer photograph of the far edge of the desk so I can be completely sure before saying anything else about what is over there.'
    const spokenThought = formatSpeakableThought(longThought)
    assert.ok(spokenThought.length > 0 && spokenThought.length <= 320)
    assert.equal(spokenThought.includes('**'), false)
    assert.equal(spokenThought.includes('{"mode"'), false)
    assert.equal(spokenThought.endsWith('.'), true)
  } finally {
    unsubscribe()
  }
})

test('Web Chat sessionId resolves to connected Environment Bridge session across turn-input, robot-state, tool-dispatch, and tts-out', async () => {
  const { environmentEventRequestNode } = await import('./body-event.node.js')
  const { environmentBridgeInputNode } = await import('./bridge-input.node.js')
  const { embodiedToolDispatchNode } = await import('./embodied-tool-dispatch.node.js')
  const { resolveEnvironmentSessionId } = await import('../../environment-interface/store.js')

  const webChatSessionId = '1788301024970-qpj1h3'
  const now = new Date().toISOString()
  setEnvironmentBridgeEnabled(true)
  recordEnvironmentObservation({
    ...(observation as any),
    sessionId: 'ainekio-01',
    adapter: 'ainekio-gateway',
    timestamp: now,
    state: {
      ...observation.state,
      adapterConnected: true,
      body: { authenticated: true, robotId: 'ainekio-v2', speakerReady: true },
    },
  })

  assert.equal(resolveEnvironmentSessionId(webChatSessionId), 'ainekio-01')
  assert.equal(resolveEnvironmentSessionId('conv-1788301024970-abc123'), 'ainekio-01')
  assert.equal(resolveEnvironmentSessionId(webChatSessionId, { fallbackToConnected: false }), '')
  assert.equal(resolveEnvironmentSessionId('ainekio-01'), 'ainekio-01')

  // 1. Turn Input keeps context.sessionId untouched while emitting Environment Bridge sessionId
  const turnContext: Record<string, any> = {
    username: 'routing-fixture',
    userMessage: 'Good morning, how are you?',
    sessionId: webChatSessionId,
    cognitiveMode: 'environment',
  }
  const turnResult = await environmentEventRequestNode.execute({}, turnContext, { saveToBuffer: false, saveToLongTermMemory: false })
  assert.equal(turnContext.sessionId, webChatSessionId, 'Web Chat context.sessionId stays intact for Conversation Buffer history')
  assert.equal(turnResult.sessionId, 'ainekio-01')

  // 2. Robot State resolves both the emitted bridge sessionId and a raw Web Chat sessionId to connected bridge observation
  const stateFromResolved = await environmentBridgeInputNode.execute({ sessionId: turnResult.sessionId }, {}, { sessionId: '' })
  assert.equal(stateFromResolved.connected, true)
  assert.equal(stateFromResolved.sessionId, 'ainekio-01')
  assert.equal(stateFromResolved.observation?.sessionId, 'ainekio-01')

  const stateFromWebChatId = await environmentBridgeInputNode.execute({ sessionId: webChatSessionId }, {}, { sessionId: '' })
  assert.equal(stateFromWebChatId.connected, true)
  assert.equal(stateFromWebChatId.sessionId, 'ainekio-01')
  assert.equal(stateFromWebChatId.observation?.sessionId, 'ainekio-01')

  // 3. Embodied Tool Dispatch resolves a Web Chat sessionId to connected bridge sessionId and emits it to tts-out
  const dispatchFromWebChat = await embodiedToolDispatchNode.execute({
    sessionId: webChatSessionId,
    origin: 'human',
    instruction: 'Good morning, how are you?',
    response: 'Good morning! I am doing great.',
    thinking: '',
    toolCalls: [],
  }, { username: 'routing-fixture' }, {})
  assert.equal(dispatchFromWebChat.sessionId, 'ainekio-01')
  assert.equal(dispatchFromWebChat.dispatchState.sessionId, 'ainekio-01')
  assert.equal(dispatchFromWebChat.hasConversationSpeech, true)
  assert.equal(dispatchFromWebChat.speechText, 'Good morning! I am doing great.')
})

test('Purposeful Reasoning across human, body_event, and autonomy turns preserves token-0 KV cache (plus bounded recentInnerDialogue)', async () => {
  setEnvironmentBridgeEnabled(true)
  recordEnvironmentObservation(observation as any)
  const unsubscribe = subscribeEnvironmentActions('robot-1', () => {})

  const hugeThinkMonologue = `<think>${'Analyzing every motor torque curve and sensor edge case in extreme detail. '.repeat(40)}</think>\nI checked the desk earlier and noticed a yellow duck near the monitor stand. `.repeat(4)

  const runScenario = async (options: {
    context: Record<string, any>
    turns: Array<Record<string, any>>
    history?: any[]
  }) => {
    calls.length = 0
    reasoningTurns = options.turns
    reasoningIndex = 0
    const store = new ExecutionStore(':memory:')
    const definition = executionDefinition(envGraph)
    const execution = store.create('routing-fixture', definition)
    const lease = store.claim(execution.executionId, definition)
    const replacements: Record<string, (...args: any[]) => Promise<any>> = {
      environment_bridge_input: async () => ({ observation, sessionId: 'robot-1', isTriggeringObservation: false }),
      conversation_history: async () => ({ history: options.history ?? [] }),
      inner_dialogue_buffer: async (inputs: any) => ({ saved: true, persisted: true, entries: inputs.entries ?? [], passthrough: inputs.passthrough }),
      inner_dialogue_saver: async (inputs: any) => ({ saved: true, savedCount: Array.isArray(inputs.entries) ? inputs.entries.length : 0 }),
      tts: async () => ({ queued: true, itemId: 'tts-sel-1' }),
      workflow_call: async () => ({ executed: true }),
      robot_status_out: async () => ({ persisted: true }),
    }
    const originals = new Map(Object.keys(replacements).map(key => [key, nodeExecutors.get(key)!]))
    for (const [key, fn] of Object.entries(replacements)) nodeExecutors.set(key, fn)
    try {
      const state = await executeGraph(envGraph, {
        username: 'routing-fixture',
        cognitiveMode: 'environment',
        currentTime: '2026-11-28T14:00:00Z',
        ...options.context,
      }, undefined, undefined, { store, lease })
      assert.equal(state.status, 'completed', state.error?.stack)
      return { state, recordedCalls: structuredClone(calls) }
    } finally {
      for (const [key, fn] of originals) nodeExecutors.set(key, fn)
      store.close()
    }
  }

  try {
    // 1. Direct interactive human chat turn -> 1 persona call with immediate enableThinking === false, reasoningEffort omitted + recentInnerDialogue stripped & bounded <= 320 chars
    const chatRes = await runScenario({
      context: { userMessage: 'sorry about the shake. you are in a virtual world' },
      history: [
        { role: 'user', content: 'Hello there!' },
        {
          role: 'system',
          content: hugeThinkMonologue,
          meta: { isInnerDialogue: true, originalRole: 'reasoning', dialogueSource: 'environment-mode' },
          timestamp: '2026-11-28T13:58:00Z',
        },
      ],
      turns: [{ content: 'No worries at all, glad to know I am safe in a virtual world!', thinking: '', toolCalls: [], finishReason: 'stop' }],
    })
    assert.deepEqual(chatRes.recordedCalls.map(c => c.role), ['persona'])
    const chatReasoningCalls = chatRes.recordedCalls.filter(c => c.role === 'persona')
    assert.equal(chatReasoningCalls.length, 1)
    assert.equal(chatReasoningCalls[0].options.enableThinking, false, 'Interactive human turn must invoke reasoning-model with immediate enableThinking === false')
    assert.equal(chatReasoningCalls[0].options.reasoningEffort, undefined, 'Interactive human turn must omit reasoningEffort when enableThinking === false')
    assert.deepEqual(chatReasoningCalls[0].messages[1], { role: 'user', content: 'Hello there!' })
    const chatUserEnvelope = JSON.parse(String(chatReasoningCalls[0].messages.at(-1)?.content))
    assert.equal('recent_dialogue' in chatUserEnvelope, false)
    assert.equal(chatUserEnvelope.recent_inner_dialogue.length, 1)
    assert.ok(
      chatUserEnvelope.recent_inner_dialogue[0].content.length <= 320,
      `recent_inner_dialogue entry must be <= 320 chars (got ${chatUserEnvelope.recent_inner_dialogue[0].content.length})`,
    )
    assert.equal(chatUserEnvelope.recent_inner_dialogue[0].content.includes('<think>'), false)
    assert.equal(chatUserEnvelope.recent_inner_dialogue[0].content.includes('</think>'), false)

    // 2. Idle physical body_event turn -> immediate enableThinking === false, reasoningEffort omitted
    const bodyEventRes = await runScenario({
      context: {
        origin: 'body_event',
        userMessage: '',
        bodyEventDecision: {
          instruction: 'Notice a slight bump on the chassis.',
          reason: 'IMU reported minor bump.',
          event: { kind: 'bump', timestamp: '2026-11-28T14:00:00Z' },
        },
      },
      turns: [{ content: 'Whoa, felt a tiny bump.', thinking: '', toolCalls: [], finishReason: 'stop' }],
    })
    const bodyEventCalls = bodyEventRes.recordedCalls.filter(c => c.role === 'persona')
    assert.equal(bodyEventCalls.length, 1)
    assert.equal(bodyEventCalls[0].options.enableThinking, false, 'Idle body_event without interrupted goal must invoke reasoning-model with enableThinking === false')
    assert.equal(bodyEventCalls[0].options.reasoningEffort, undefined, 'Idle body_event must omit reasoningEffort when enableThinking === false')

    // 3. Direct multi-step human tool loop -> Step 1 enableThinking === false, Step 2 after sense_environment escalates to enableThinking === true, reasoningEffort === 'low'
    const multiStepRes = await runScenario({
      context: { userMessage: 'can you help me find the duck in the scene' },
      turns: [
        {
          content: '',
          thinking: '',
          toolCalls: [{ id: 'tc_duck_1', type: 'function', function: { name: 'sense_environment', arguments: JSON.stringify({ curiosity_sectors: true }) } }],
          finishReason: 'tool_calls',
        },
        {
          content: '',
          thinking: '',
          toolCalls: [{
            id: 'tc_duck_2',
            type: 'function',
            function: {
              name: 'complete_or_park_objective',
              arguments: JSON.stringify({ status: 'completed', summary: 'Checked sectors for duck.', speak_final: 'I checked the room sectors to help find the duck!' }),
            },
          }],
          finishReason: 'tool_calls',
        },
      ],
    })
    assert.deepEqual(multiStepRes.recordedCalls.map(c => c.role), ['persona', 'persona'])
    const multiStepCalls = multiStepRes.recordedCalls.filter(c => c.role === 'persona')
    assert.deepEqual(
      multiStepCalls.map(c => c.options.enableThinking),
      [false, true],
      'Interactive human loop enters Step 1 with enableThinking === false and escalates to true on Step 2 to evaluate sense_environment',
    )
    assert.deepEqual(
      multiStepCalls.map(c => c.options.reasoningEffort),
      [undefined, 'low'],
      'Interactive human loop omits reasoningEffort on Step 1 and carries reasoningEffort === "low" on Step 2',
    )

    // 4. origin: "autonomy" turn -> enableThinking === true and reasoningEffort === "low" across loop iterations
    const autonomyRes = await runScenario({
      context: {
        origin: 'autonomy',
        userMessage: '',
        instruction: 'Explore the desk area curiously.',
        robotOperatorContext: {
          plannerDecision: {
            observed: 'Room is calm.',
            instruction: 'Explore the desk area curiously.',
            reason: 'Self-directed curiosity.',
            decidedAt: '2026-11-28T14:00:00Z',
          },
          robotObserver: { cycleId: 'sel-auto-1', step: 1, triggerSource: 'autonomy', requestedBy: 'robot-autonomy-controller', graph: 'environment' },
        },
      },
      turns: [
        {
          content: '',
          thinking: 'Checking current sectors before deciding what to inspect.',
          toolCalls: [{ id: 'tc_auto_1', type: 'function', function: { name: 'sense_environment', arguments: JSON.stringify({ curiosity_sectors: true }) } }],
          finishReason: 'tool_calls',
        },
        {
          content: '',
          thinking: 'Wrapping up autonomous check.',
          toolCalls: [{
            id: 'tc_auto_2',
            type: 'function',
            function: { name: 'complete_or_park_objective', arguments: JSON.stringify({ status: 'completed', summary: 'Checked desk sectors.' }) },
          }],
          finishReason: 'tool_calls',
        },
      ],
    })
    const autonomyCalls = autonomyRes.recordedCalls.filter(c => c.role === 'autonomy')
    assert.equal(autonomyCalls.length, 2)
    assert.deepEqual(
      autonomyCalls.map(c => c.options.enableThinking),
      [true, true],
      'origin="autonomy" must invoke reasoning-model with enableThinking === true across every loop step',
    )
    assert.deepEqual(
      autonomyCalls.map(c => c.options.reasoningEffort),
      ['low', 'low'],
      'origin="autonomy" must carry reasoningEffort === "low" across every loop step',
    )
  } finally {
    unsubscribe()
  }
})

test('Issue #1 regression: direct tool loop handles simultaneous motion+speech, multi-step choreography+speech without double-speaking, and silent physical gestures', async () => {
  const obsWithSendText = {
    ...observation,
    capabilities: {
      ...observation.capabilities,
      actions: ['requestMotion', 'move', 'captureImage', 'faceExpression', 'stop', 'sendText'],
    },
  }
  setEnvironmentBridgeEnabled(true)
  recordEnvironmentObservation(obsWithSendText as any)
  const unsubscribe = subscribeEnvironmentActions('robot-1', () => {})

  const runEmbodiedGraph = async (options: {
    userMessage: string
    turns: Array<Record<string, any>>
  }) => {
    calls.length = 0
    reasoningTurns = options.turns
    reasoningIndex = 0
    const spoken: string[] = []
    const deliveredReplies: Array<{ response: string; speak: boolean }> = []
    const dispatchedActions: any[] = []
    const store = new ExecutionStore(':memory:')
    const definition = executionDefinition(envGraph)
    const execution = store.create('routing-fixture', definition)
    const lease = store.claim(execution.executionId, definition)
    const replacements: Record<string, (...args: any[]) => Promise<any>> = {
      environment_bridge_input: async () => ({
        observation: obsWithSendText,
        sessionId: 'robot-1',
        isTriggeringObservation: false,
      }),
      conversation_history: async () => ({ history: [] }),
      inner_dialogue_buffer: async (inputs: any) => ({
        saved: true,
        persisted: true,
        entries: inputs.entries ?? [],
        passthrough: inputs.passthrough,
      }),
      inner_dialogue_saver: async (inputs: any) => ({
        saved: true,
        savedCount: Array.isArray(inputs.entries) ? inputs.entries.length : 0,
      }),
      tts: async (inputs: any) => {
        if (inputs.conversation) spoken.push(String(inputs.conversation))
        return { queued: Boolean(inputs.conversation), itemId: `tts-${spoken.length}` }
      },
      workflow_call: async (inputs: any, _ctx: any, props: any) => {
        if (props?.graph === 'environment-conversation') {
          deliveredReplies.push({
            response: String(inputs.context?.environmentConversationResponse ?? ''),
            speak: Boolean(inputs.context?.environmentConversationSpeak),
          })
        }
        return { executed: true }
      },
      robot_status_out: async () => ({ persisted: true }),
    }
    const originals = new Map(Object.keys(replacements).map(key => [key, nodeExecutors.get(key)!]))
    for (const [key, fn] of Object.entries(replacements)) nodeExecutors.set(key, fn)

    const settledActionIds = new Set<string>()
    try {
      let state = await executeGraph(envGraph, {
        username: 'routing-fixture',
        userMessage: options.userMessage,
        cognitiveMode: 'environment',
        currentTime: '2026-11-29T18:00:00Z',
      }, undefined, undefined, { store, lease })

      let safetyGuard = 0
      while (state.status === 'waiting' && safetyGuard < 8) {
        safetyGuard += 1
        const pending = store.pendingDispatches().filter(
          d => d.kind === 'coordinator_work' && d.actionId && !settledActionIds.has(d.actionId),
        )
        assert.ok(pending.length > 0, 'Expected pending physical action dispatch while graph is waiting')
        let lastEventId = ''
        for (const dispatch of pending) {
          const actId = dispatch.actionId!
          settledActionIds.add(actId)
          dispatchedActions.push((dispatch.payload as any)?.input ?? dispatch.payload)
          const ev = store.appendEvent(execution.executionId, {
            eventId: `ev-${actId}`,
            kind: 'physical_result',
            actionId: actId,
            payload: {
              feedback: { actionId: actId, type: 'completed', message: 'Motion completed' },
            },
          })
          lastEventId = ev.eventId
        }
        state = await executeGraph(envGraph, {}, undefined, undefined, { store, lease, resumeEventId: lastEventId })
      }
      assert.equal(state.status, 'completed', state.error?.stack)
      return {
        state,
        spoken,
        deliveredReplies,
        dispatchedActions,
        recordedCalls: structuredClone(calls),
      }
    } finally {
      for (const [key, fn] of originals) nodeExecutors.set(key, fn)
      store.close()
    }
  }

  try {
    const pawPrompt = "Execute this motion now: lift your front-right paw off the floor. As you do it, say aloud, 'Here comes my right paw.'"

    // 1a. Simultaneous motion + speak_aloud on Step 1, then complete_or_park_objective WITHOUT speak_final on Step 2
    const simOmitFinal = await runEmbodiedGraph({
      userMessage: pawPrompt,
      turns: [
        {
          content: '',
          thinking: '',
          toolCalls: [
            {
              id: 'tc_paw_1',
              type: 'function',
              function: {
                name: 'control_posture_or_expression',
                arguments: JSON.stringify({ kind: 'freestyle_gesture', description: 'lift front-right paw off the floor' }),
              },
            },
            {
              id: 'tc_say_1',
              type: 'function',
              function: {
                name: 'speak_aloud',
                arguments: JSON.stringify({ text: 'Here comes my right paw.', mode: 'conversation' }),
              },
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          content: '',
          thinking: '',
          toolCalls: [
            {
              id: 'tc_done_1',
              type: 'function',
              function: {
                name: 'complete_or_park_objective',
                arguments: JSON.stringify({ status: 'completed', summary: 'Lifted front-right paw while speaking.' }),
              },
            },
          ],
          finishReason: 'tool_calls',
        },
      ],
    })
    assert.deepEqual(simOmitFinal.recordedCalls.map(c => c.role), ['persona', 'persona'])
    assert.deepEqual(
      simOmitFinal.recordedCalls.filter(c => c.role === 'persona').map(c => c.options.enableThinking),
      [false, false],
      'Direct embodied gesture+speech reply keeps immediate enableThinking=false across speech/expression-only steps',
    )
    assert.equal(simOmitFinal.dispatchedActions.length, 1)
    assert.equal(simOmitFinal.dispatchedActions[0].type, 'requestMotion')
    assert.deepEqual(simOmitFinal.spoken, ['Here comes my right paw.'], 'tts-out must fire exactly once')
    assert.deepEqual(simOmitFinal.deliveredReplies, [{ response: 'Here comes my right paw.', speak: false }])
    const waitOutputs1a = simOmitFinal.state.nodes.get('tool-wait')?.outputs as Record<string, any>
    assert.equal(waitOutputs1a?.finalReply, 'Here comes my right paw.')

    // 1b. Variant where Step 2 repeats speak_final: "Here comes my right paw." -> still speaks ONCE!
    const simRepeatFinal = await runEmbodiedGraph({
      userMessage: pawPrompt,
      turns: [
        {
          content: '',
          thinking: '',
          toolCalls: [
            {
              id: 'tc_paw_1b',
              type: 'function',
              function: {
                name: 'control_posture_or_expression',
                arguments: JSON.stringify({ kind: 'freestyle_gesture', description: 'lift front-right paw off the floor' }),
              },
            },
            {
              id: 'tc_say_1b',
              type: 'function',
              function: {
                name: 'speak_aloud',
                arguments: JSON.stringify({ text: 'Here comes my right paw.', mode: 'conversation' }),
              },
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          content: '',
          thinking: '',
          toolCalls: [
            {
              id: 'tc_done_1b',
              type: 'function',
              function: {
                name: 'complete_or_park_objective',
                arguments: JSON.stringify({
                  status: 'completed',
                  summary: 'Lifted front-right paw while speaking.',
                  speak_final: 'Here comes my right paw.',
                }),
              },
            },
          ],
          finishReason: 'tool_calls',
        },
      ],
    })
    assert.deepEqual(simRepeatFinal.spoken, ['Here comes my right paw.'], 'Repeated speak_final must NOT double-speak on tts-out')
    assert.deepEqual(simRepeatFinal.deliveredReplies, [{ response: 'Here comes my right paw.', speak: false }])

    // 1c. Non-terminal assistantMessage.content on human turns speaks in literal token order ahead of trailing tool calls,
    //     while internal `thinking` (reasoning_content) never leaks to tts-out.
    const simLeadingAssistantSpeech = await runEmbodiedGraph({
      userMessage: pawPrompt,
      turns: [
        {
          content: 'Lifting my paw first.',
          thinking: 'Internal reasoning_content accompanying tool call that must never leak to TTS.',
          toolCalls: [
            {
              id: 'tc_paw_1c',
              type: 'function',
              function: {
                name: 'control_posture_or_expression',
                arguments: JSON.stringify({ kind: 'freestyle_gesture', description: 'lift front-right paw off the floor' }),
              },
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          content: '',
          thinking: 'Finished lifting paw.',
          toolCalls: [
            {
              id: 'tc_done_1c',
              type: 'function',
              function: {
                name: 'complete_or_park_objective',
                arguments: JSON.stringify({
                  status: 'completed',
                  summary: 'Lifted front-right paw.',
                  speak_final: 'Here comes my right paw.',
                }),
              },
            },
          ],
          finishReason: 'tool_calls',
        },
      ],
    })
    assert.deepEqual(
      simLeadingAssistantSpeech.spoken,
      ['Lifting my paw first.', 'Here comes my right paw.'],
      'Non-terminal human-turn assistant.content delivers in token order while thinking stays silent',
    )
    assert.deepEqual(simLeadingAssistantSpeech.deliveredReplies, [
      { response: 'Lifting my paw first.', speak: false },
      { response: 'Here comes my right paw.', speak: false },
    ])

    // 2. Multi-step choreography + speech ("Lift your front-right paw, recite the first five digits of pi, and dance.")
    const piChoreo = await runEmbodiedGraph({
      userMessage: 'Lift your front-right paw, recite the first five digits of pi, and dance.',
      turns: [
        {
          content: '',
          thinking: '',
          toolCalls: [{
            id: 'tc_pi_1',
            type: 'function',
            function: {
              name: 'control_posture_or_expression',
              arguments: JSON.stringify({ kind: 'freestyle_gesture', description: 'lift front-right paw' }),
            },
          }],
          finishReason: 'tool_calls',
        },
        {
          content: '',
          thinking: '',
          toolCalls: [
            {
              id: 'tc_pi_2a',
              type: 'function',
              function: {
                name: 'speak_aloud',
                arguments: JSON.stringify({ text: '3.1415', mode: 'conversation' }),
              },
            },
            {
              id: 'tc_pi_2b',
              type: 'function',
              function: {
                name: 'control_posture_or_expression',
                arguments: JSON.stringify({ kind: 'freestyle_gesture', description: 'happy dance' }),
              },
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          content: '',
          thinking: '',
          toolCalls: [{
            id: 'tc_pi_3',
            type: 'function',
            function: {
              name: 'complete_or_park_objective',
              arguments: JSON.stringify({ status: 'completed', summary: 'Completed paw lift, pi recitation, and dance.' }),
            },
          }],
          finishReason: 'tool_calls',
        },
      ],
    })
    const piPersonaCalls = piChoreo.recordedCalls.filter(c => c.role === 'persona')
    assert.equal(piPersonaCalls.length, 3)
    assert.deepEqual(piPersonaCalls.map(c => c.options.enableThinking), [false, false, false])
    assert.deepEqual(
      piChoreo.dispatchedActions.map(a => a.description),
      ['lift front-right paw', 'happy dance'],
    )
    assert.deepEqual(piChoreo.spoken, ['3.1415'])
    assert.deepEqual(piChoreo.deliveredReplies, [{ response: '3.1415', speak: false }])
    const piWaitOutputs = piChoreo.state.nodes.get('tool-wait')?.outputs as Record<string, any>
    assert.equal(piWaitOutputs?.finalReply, '3.1415')

    // 3. Pure silent physical gesture ("Please wave"): executes via native control_posture_or_expression with zero speech or sendText
    const pureWave = await runEmbodiedGraph({
      userMessage: 'Please wave',
      turns: [
        {
          content: '',
          thinking: '',
          toolCalls: [{
            id: 'tc_pure_wave',
            type: 'function',
            function: {
              name: 'control_posture_or_expression',
              arguments: JSON.stringify({ kind: 'freestyle_gesture', description: 'wave' }),
            },
          }],
          finishReason: 'tool_calls',
        },
        {
          content: '',
          thinking: '',
          toolCalls: [{
            id: 'tc_pure_wave_done',
            type: 'function',
            function: {
              name: 'complete_or_park_objective',
              arguments: JSON.stringify({ status: 'completed', summary: 'Waved.' }),
            },
          }],
          finishReason: 'tool_calls',
        },
      ],
    })
    assert.deepEqual(pureWave.recordedCalls.map(c => c.role), ['persona', 'persona'])
    const waveEnvelope = JSON.parse(pureWave.recordedCalls[0].messages[1].content)
    assert.equal(waveEnvelope.robot.capabilities.actions.includes('sendText'), false, 'Tool loop capability projection excludes sendText')
    assert.equal(pureWave.dispatchedActions.length, 1)
    assert.equal(pureWave.dispatchedActions[0].type, 'requestMotion')
    assert.deepEqual(pureWave.spoken, [])
    assert.deepEqual(pureWave.deliveredReplies, [])
  } finally {
    unsubscribe()
  }
})

test('Issue #1 follow-up remediation: no mid-loop content TTS leak (human + autonomy), chronological finalReply preservation, truthful duplicate speak_aloud receipts, and non-blocking robot-speaker admission (solo and concurrent)', async () => {
  setEnvironmentBridgeEnabled(true)
  recordEnvironmentObservation(observation as any)
  const unsubscribe = subscribeEnvironmentActions('robot-1', () => {})

  try {
    // (a) Autonomy camera-sensing turn with ordinary assistantMessage.content alongside sense_environment must NOT leak to tts-out
    {
      calls.length = 0
      reasoningTurns = [
        {
          content: 'Let me snap a quick photo of sector 2 to see what is on the desk.',
          thinking: 'Capturing photo in sector 2.',
          toolCalls: [{
            id: 'tc_auto_cam_1',
            type: 'function',
            function: { name: 'sense_environment', arguments: JSON.stringify({ curiosity_sectors: true }) },
          }],
          finishReason: 'tool_calls',
        },
        {
          content: '',
          thinking: 'Done inspecting.',
          toolCalls: [{
            id: 'tc_auto_cam_2',
            type: 'function',
            function: { name: 'complete_or_park_objective', arguments: JSON.stringify({ status: 'completed', summary: 'Checked sector 2 silently.' }) },
          }],
          finishReason: 'tool_calls',
        },
      ]
      reasoningIndex = 0
      const spokenAuto: string[] = []
      const store = new ExecutionStore(':memory:')
      const definition = executionDefinition(envGraph)
      const execution = store.create('routing-fixture', definition)
      const lease = store.claim(execution.executionId, definition)
      const replacements: Record<string, (...args: any[]) => Promise<any>> = {
        environment_bridge_input: async () => ({ observation, sessionId: 'robot-1', isTriggeringObservation: false }),
        conversation_history: async () => ({ history: [] }),
        inner_dialogue_buffer: async (inputs: any) => ({ saved: true, persisted: true, entries: inputs.entries ?? [], passthrough: inputs.passthrough }),
        inner_dialogue_saver: async (inputs: any) => ({ saved: true, savedCount: Array.isArray(inputs.entries) ? inputs.entries.length : 0 }),
        tts: async (inputs: any) => {
          if (inputs.conversation) spokenAuto.push(String(inputs.conversation))
          return { queued: Boolean(inputs.conversation), itemId: 'tts-auto-1' }
        },
        workflow_call: async () => ({ executed: true }),
        robot_status_out: async () => ({ persisted: true }),
      }
      const originals = new Map(Object.keys(replacements).map(k => [k, nodeExecutors.get(k)!]))
      for (const [k, fn] of Object.entries(replacements)) nodeExecutors.set(k, fn)
      try {
        const state = await executeGraph(envGraph, {
          username: 'routing-fixture',
          cognitiveMode: 'environment',
          origin: 'autonomy',
          userMessage: '',
          instruction: 'Inspect sector 2 quietly.',
          currentTime: '2026-11-29T19:00:00Z',
        }, undefined, undefined, { store, lease })
        assert.equal(state.status, 'completed', state.error?.stack)
        assert.deepEqual(spokenAuto, [], 'Autonomous camera sensing content alongside tool call must NOT leak to tts-out')
        const waitOut = state.nodes.get('tool-wait')?.outputs as Record<string, any>
        assert.equal(waitOut?.finalReply, '')
      } finally {
        for (const [k, fn] of originals) nodeExecutors.set(k, fn)
        store.close()
      }
    }

    // (b) & (c) Distinct speak_final preserves BOTH utterances in chronological order in finalReply, and repeated speak_aloud returns queued:false, deduplicated:true, delivery_id:''
    {
      calls.length = 0
      triageResult = { route: 'embodied_reply', needsMemory: false, needsToolUse: false }
      reasoningTurns = [
        {
          content: '',
          thinking: '',
          toolCalls: [
            {
              id: 'tc_dup_1',
              type: 'function',
              function: { name: 'speak_aloud', arguments: JSON.stringify({ text: 'Checking my sensors first.', mode: 'conversation' }) },
            },
            {
              id: 'tc_dup_2',
              type: 'function',
              function: { name: 'speak_aloud', arguments: JSON.stringify({ text: 'Checking my sensors first.', mode: 'conversation' }) },
            },
            {
              id: 'tc_dup_sense',
              type: 'function',
              function: { name: 'sense_environment', arguments: JSON.stringify({ curiosity_sectors: true }) },
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          content: '',
          thinking: '',
          toolCalls: [{
            id: 'tc_dup_done',
            type: 'function',
            function: {
              name: 'complete_or_park_objective',
              arguments: JSON.stringify({
                status: 'completed',
                summary: 'Checked sensors and reported.',
                speak_final: 'Everything looks clear around the desk.',
              }),
            },
          }],
          finishReason: 'tool_calls',
        },
      ]
      reasoningIndex = 0
      const spokenOrder: string[] = []
      const delivered: Array<{ response: string; speak: boolean }> = []
      const store = new ExecutionStore(':memory:')
      const definition = executionDefinition(envGraph)
      const execution = store.create('routing-fixture', definition)
      const lease = store.claim(execution.executionId, definition)
      const replacements: Record<string, (...args: any[]) => Promise<any>> = {
        environment_bridge_input: async () => ({ observation, sessionId: 'robot-1', isTriggeringObservation: false }),
        conversation_history: async () => ({ history: [] }),
        inner_dialogue_buffer: async (inputs: any) => ({ saved: true, persisted: true, entries: inputs.entries ?? [], passthrough: inputs.passthrough }),
        inner_dialogue_saver: async () => ({ saved: true, savedCount: 0 }),
        tts: async (inputs: any) => {
          if (inputs.conversation) {
            spokenOrder.push(String(inputs.conversation))
            return {
              queued: true,
              itemId: `tts-ord-${spokenOrder.length}`,
              delivery: { accepted: true, deliveryId: `tts-ord-${spokenOrder.length}`, route: 'local' },
            }
          }
          return { queued: false, itemId: '' }
        },
        workflow_call: async (inputs: any, _ctx: any, props: any) => {
          if (props?.graph === 'environment-conversation') {
            delivered.push({
              response: String(inputs.context?.environmentConversationResponse ?? ''),
              speak: Boolean(inputs.context?.environmentConversationSpeak),
            })
          }
          return { executed: true }
        },
        robot_status_out: async () => ({ persisted: true }),
      }
      const originals = new Map(Object.keys(replacements).map(k => [k, nodeExecutors.get(k)!]))
      for (const [k, fn] of Object.entries(replacements)) nodeExecutors.set(k, fn)
      try {
        const state = await executeGraph(envGraph, {
          username: 'routing-fixture',
          userMessage: 'Check your sensors and tell me how it looks.',
          cognitiveMode: 'environment',
          currentTime: '2026-11-29T19:05:00Z',
        }, undefined, undefined, { store, lease })
        assert.equal(state.status, 'completed', state.error?.stack)
        assert.deepEqual(
          spokenOrder,
          ['Checking my sensors first.', 'Everything looks clear around the desk.'],
          'Repeated speak_aloud in Step 1 is spoken once, and Step 2 speaks only the new speak_final',
        )
        const waitOut = state.nodes.get('tool-wait')?.outputs as Record<string, any>
        assert.equal(
          waitOut?.finalReply,
          'Checking my sensors first. Everything looks clear around the desk.',
          'finalReply must preserve both utterances in chronological order',
        )
        assert.deepEqual(delivered, [
          {
            response: 'Checking my sensors first.',
            speak: false,
          },
          {
            response: 'Everything looks clear around the desk.',
            speak: false,
          },
        ], 'Mid-loop speak_aloud delivers immediately on Step 1, and Step 2 delivers only the new speak_final')

        const personaCalls = calls.filter(c => c.role === 'persona')
        assert.equal(personaCalls.length, 2)
        const step2Msgs = personaCalls[1].messages
        const firstReceipt = JSON.parse(step2Msgs.find((m: any) => m.role === 'tool' && m.tool_call_id === 'tc_dup_1').content)
        const dupReceipt = JSON.parse(step2Msgs.find((m: any) => m.role === 'tool' && m.tool_call_id === 'tc_dup_2').content)
        assert.equal(firstReceipt.queued, true)
        assert.equal(firstReceipt.delivery_id, 'tts-ord-1')
        assert.equal(firstReceipt.status, 'submitted_to_local_playback')
        assert.equal(dupReceipt.queued, false)
        assert.equal(dupReceipt.deduplicated, true)
        assert.equal(dupReceipt.delivery_id, '')
        assert.equal(dupReceipt.reason, 'already_spoken_in_turn')
      } finally {
        for (const [k, fn] of originals) nodeExecutors.set(k, fn)
        store.close()
      }
    }

    // (d) Solo and concurrent speak_aloud on route:'robot' admit speech asynchronously without blocking cognitive reasoning on synthesis or speaker playback completion!
    {
      // d1: Ordered 3-step paw -> spoken pi -> dance on robot speaker advances immediately after admitting speech
      calls.length = 0
      triageResult = { route: 'embodied_reply', needsMemory: false, needsToolUse: false }
      reasoningTurns = [
        {
          content: '',
          thinking: '',
          toolCalls: [{
            id: 'tc_seq_paw',
            type: 'function',
            function: {
              name: 'control_posture_or_expression',
              arguments: JSON.stringify({ kind: 'freestyle_gesture', description: 'lift front-left paw' }),
            },
          }],
          finishReason: 'tool_calls',
        },
        {
          content: '',
          thinking: '',
          toolCalls: [{
            id: 'tc_seq_pi',
            type: 'function',
            function: {
              name: 'speak_aloud',
              arguments: JSON.stringify({ text: '3.1415', mode: 'conversation' }),
            },
          }],
          finishReason: 'tool_calls',
        },
        {
          content: '',
          thinking: '',
          toolCalls: [{
            id: 'tc_seq_dance',
            type: 'function',
            function: {
              name: 'control_posture_or_expression',
              arguments: JSON.stringify({ kind: 'freestyle_gesture', description: 'celebratory dance' }),
            },
          }],
          finishReason: 'tool_calls',
        },
        {
          content: '',
          thinking: '',
          toolCalls: [{
            id: 'tc_seq_done',
            type: 'function',
            function: {
              name: 'complete_or_park_objective',
              arguments: JSON.stringify({ status: 'completed', summary: 'Completed paw, spoken pi, and dance in order.' }),
            },
          }],
          finishReason: 'tool_calls',
        },
      ]
      reasoningIndex = 0
      const timeline: string[] = []
      const store = new ExecutionStore(':memory:')
      const definition = executionDefinition(envGraph)
      const execution = store.create('routing-fixture', definition)
      const lease = store.claim(execution.executionId, definition)
      const replacements: Record<string, (...args: any[]) => Promise<any>> = {
        environment_bridge_input: async () => ({ observation, sessionId: 'robot-1', isTriggeringObservation: false }),
        conversation_history: async () => ({ history: [] }),
        inner_dialogue_buffer: async (inputs: any) => ({ saved: true, persisted: true, entries: inputs.entries ?? [], passthrough: inputs.passthrough }),
        inner_dialogue_saver: async () => ({ saved: true, savedCount: 0 }),
        tts: async (inputs: any, ctx: any) => {
          if (inputs.conversation) {
            timeline.push(`tts_dispatch:${inputs.conversation}`)
            const work = ctx.graphExecution.dispatch({
              kind: 'coordinator_work',
              payload: { type: 'generic', handler: 'tts.robot-speech', input: { text: inputs.conversation } },
            })
            return {
              queued: true,
              itemId: work.effectId,
              delivery: { accepted: true, deliveryId: work.effectId, route: 'robot' },
            }
          }
          return { queued: false, itemId: '' }
        },
        workflow_call: async () => ({ executed: true }),
        robot_status_out: async () => ({ persisted: true }),
      }
      const originals = new Map(Object.keys(replacements).map(k => [k, nodeExecutors.get(k)!]))
      for (const [k, fn] of Object.entries(replacements)) nodeExecutors.set(k, fn)
      try {
        // Run Step 1: dispatches paw motion and waits
        let state = await executeGraph(envGraph, {
          username: 'routing-fixture',
          userMessage: 'Lift your front-left paw, recite the first five digits of pi, and dance.',
          cognitiveMode: 'environment',
          currentTime: '2026-11-29T19:10:00Z',
        }, undefined, undefined, { store, lease })
        assert.equal(state.status, 'waiting', 'Step 1 awaits paw motion completion')
        assert.equal(calls.filter(c => c.role === 'persona').length, 1)
        const pawDispatch = store.pendingDispatches().find(d => d.kind === 'coordinator_work' && d.actionId)!
        assert.ok(pawDispatch)
        timeline.push('paw_dispatched')

        // Complete Step 1 paw motion -> Step 2 admits speak_aloud (`route: 'robot'`) and holds cross-step barrier until playback finishes!
        const pawDone = store.appendEvent(execution.executionId, {
          eventId: 'ev-seq-paw-done',
          kind: 'physical_result',
          actionId: pawDispatch.actionId!,
          payload: { feedback: { actionId: pawDispatch.actionId!, type: 'completed', message: 'Paw lift finished' } },
        })
        timeline.push('paw_completed')
        state = await executeGraph(envGraph, {}, undefined, undefined, { store, lease, resumeEventId: pawDone.eventId })
        assert.equal(state.status, 'waiting', 'Step 2 soloConversationSpeechStep awaits robot speech completion before Step 3 dance')
        assert.equal(calls.filter(c => c.role === 'persona').length, 2, 'Step 3 model turn must wait until Step 2 robot speech completes')

        const ttsWorkDispatch = store.pendingDispatches().find(
          d => d.kind === 'coordinator_work' && (d.payload as any)?.handler === 'tts.robot-speech',
        )!
        assert.ok(ttsWorkDispatch, 'Expected tts.robot-speech coordinator dispatch')

        // Complete tts.robot-speech render work + speaker physical_result -> now Step 3 (dance) dispatches with afterUtteranceId!
        store.appendEvent(execution.executionId, {
          eventId: 'ev-seq-pi-rendered',
          kind: 'work_result',
          payload: {
            effectId: ttsWorkDispatch.effectId,
            result: { state: 'completed', result: { actionId: 'spk-pi-1', actionIds: ['spk-pi-1'] } },
          },
        })
        const piPlayed = store.appendEvent(execution.executionId, {
          eventId: 'ev-seq-pi-played',
          kind: 'physical_result',
          actionId: 'spk-pi-1',
          payload: { feedback: { actionId: 'spk-pi-1', type: 'completed', message: 'speech_played' } },
        })
        timeline.push('tts_completed:3.1415')
        state = await executeGraph(envGraph, {}, undefined, undefined, { store, lease, resumeEventId: piPlayed.eventId })
        assert.equal(state.status, 'waiting', 'Graph advances to Step 3 dance wait after Step 2 speech finishes playing')

        const personaAfterPi = calls.filter(c => c.role === 'persona')
        assert.equal(personaAfterPi.length, 3)

        const piToolReceipt = JSON.parse(
          personaAfterPi[2].messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'tc_seq_pi').content,
        )
        assert.deepEqual(piToolReceipt, {
          queued: true,
          route: 'robot',
          delivery_id: ttsWorkDispatch.effectId,
          status: 'completed',
          already_delivered_to_user: true,
        })

        const danceDispatch = store.pendingDispatches().find(
          d => d.kind === 'coordinator_work' && d.actionId && d.actionId !== pawDispatch.actionId,
        )!
        assert.ok(danceDispatch)
        assert.equal(
          (danceDispatch.payload as any)?.input?.coarticulation?.afterUtteranceId,
          `${execution.executionId}:step:2:beat:0`,
          'Step 3 physical motion carries cross-step afterUtteranceId barrier',
        )
        timeline.push('dance_dispatched')
        const danceDone = store.appendEvent(execution.executionId, {
          eventId: 'ev-seq-dance-done',
          kind: 'physical_result',
          actionId: danceDispatch.actionId!,
          payload: { feedback: { actionId: danceDispatch.actionId!, type: 'completed', message: 'Dance finished' } },
        })
        state = await executeGraph(envGraph, {}, undefined, undefined, { store, lease, resumeEventId: danceDone.eventId })
        assert.equal(state.status, 'completed', state.error?.stack)
        assert.deepEqual(timeline, [
          'paw_dispatched',
          'paw_completed',
          'tts_dispatch:3.1415',
          'tts_completed:3.1415',
          'dance_dispatched',
        ])

        // d2: Simultaneous paw + speak_aloud in ONE turn on route:'robot' runs concurrently without blocking on tts.robot-speech!
        calls.length = 0
        reasoningTurns = [
          {
            content: '',
            thinking: '',
            toolCalls: [
              {
                id: 'tc_conc_paw',
                type: 'function',
                function: {
                  name: 'control_posture_or_expression',
                  arguments: JSON.stringify({ kind: 'freestyle_gesture', description: 'lift front-right paw' }),
                },
              },
              {
                id: 'tc_conc_say',
                type: 'function',
                function: {
                  name: 'speak_aloud',
                  arguments: JSON.stringify({ text: 'Here comes my right paw.', mode: 'conversation' }),
                },
              },
            ],
            finishReason: 'tool_calls',
          },
          {
            content: '',
            thinking: '',
            toolCalls: [{
              id: 'tc_conc_done',
              type: 'function',
              function: {
                name: 'complete_or_park_objective',
                arguments: JSON.stringify({ status: 'completed', summary: 'Lifted paw while speaking concurrently.' }),
              },
            }],
            finishReason: 'tool_calls',
          },
        ]
        reasoningIndex = 0
        const store2 = new ExecutionStore(':memory:')
        const exec2 = store2.create('routing-fixture', definition)
        const lease2 = store2.claim(exec2.executionId, definition)
        try {
          let state2 = await executeGraph(envGraph, {
            username: 'routing-fixture',
            userMessage: "Execute this motion now: lift your front-right paw off the floor. As you do it, say aloud, 'Here comes my right paw.'",
            cognitiveMode: 'environment',
            currentTime: '2026-11-29T19:15:00Z',
          }, undefined, undefined, { store: store2, lease: lease2 })
          assert.equal(state2.status, 'waiting')
          const concMotion = store2.pendingDispatches().find(d => d.kind === 'coordinator_work' && d.actionId)!
          const concSpeech = store2.pendingDispatches().find(
            d => d.kind === 'coordinator_work' && (d.payload as any)?.handler === 'tts.robot-speech',
          )!
          assert.ok(concMotion && concSpeech, 'Both motion and robot speech are admitted concurrently in Step 1')

          // Settle ONLY the motion physical_result (leave tts.robot-speech in-flight!) -> must advance immediately!
          const motionDone = store2.appendEvent(exec2.executionId, {
            eventId: 'ev-conc-paw-done',
            kind: 'physical_result',
            actionId: concMotion.actionId!,
            payload: { feedback: { actionId: concMotion.actionId!, type: 'completed', message: 'Paw finished' } },
          })
          state2 = await executeGraph(envGraph, {}, undefined, undefined, { store: store2, lease: lease2, resumeEventId: motionDone.eventId })
          assert.equal(state2.status, 'completed', 'Concurrent motion + speak_aloud must NOT block on robot speech playback')
          const concPersonaCalls = calls.filter(c => c.role === 'persona')
          assert.equal(concPersonaCalls.length, 2)
          const concSpeechReceipt = JSON.parse(
            concPersonaCalls[1].messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'tc_conc_say').content,
          )
          assert.deepEqual(concSpeechReceipt, {
            queued: true,
            route: 'robot',
            delivery_id: concSpeech.effectId,
            status: 'admitted_to_robot_speaker',
            already_delivered_to_user: true,
          })
        } finally {
          store2.close()
        }
      } finally {
        for (const [k, fn] of originals) nodeExecutors.set(k, fn)
        store.close()
      }
    }

    // (e) Multi-step search delivers model-chosen speak_aloud progress updates in real time (live conversation_feed + per-step deliver-reply with matching idempotencyKey) without duplicating at terminal exit
    {
      calls.length = 0
      triageResult = { route: 'multi_step_loop', needsMemory: false, needsToolUse: true }
      reasoningTurns = [
        {
          content: '',
          thinking: 'Acknowledge the search request and scan current sector for the yellow duck.',
          toolCalls: [
            {
              id: 'tc_duck_1_say',
              type: 'function',
              function: {
                name: 'speak_aloud',
                arguments: JSON.stringify({ text: 'On it — scanning around for the yellow duck now.', mode: 'conversation' }),
              },
            },
            {
              id: 'tc_duck_1_sense',
              type: 'function',
              function: {
                name: 'sense_environment',
                arguments: JSON.stringify({ curiosity_sectors: true }),
              },
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          content: '',
          thinking: 'Nothing in current sector; turn right silently.',
          toolCalls: [{
            id: 'tc_duck_2_turn',
            type: 'function',
            function: {
              name: 'control_posture_or_expression',
              arguments: JSON.stringify({ kind: 'freestyle_gesture', description: 'turn right to scan' }),
            },
          }],
          finishReason: 'tool_calls',
        },
        {
          content: '',
          thinking: 'Spotted candidate; update the user and approach.',
          toolCalls: [
            {
              id: 'tc_duck_3_say',
              type: 'function',
              function: {
                name: 'speak_aloud',
                arguments: JSON.stringify({ text: 'I spot a yellow duck candidate — moving closer to confirm.', mode: 'conversation' }),
              },
            },
            {
              id: 'tc_duck_3_sense',
              type: 'function',
              function: {
                name: 'sense_environment',
                arguments: JSON.stringify({ curiosity_sectors: true }),
              },
            },
          ],
          finishReason: 'tool_calls',
        },
        {
          content: '',
          thinking: 'Confirmed yellow duck; complete objective with final reply.',
          toolCalls: [{
            id: 'tc_duck_4_done',
            type: 'function',
            function: {
              name: 'complete_or_park_objective',
              arguments: JSON.stringify({
                status: 'completed',
                summary: 'Located and confirmed the yellow duck.',
                speak_final: 'Found the yellow duck right over here!',
              }),
            },
          }],
          finishReason: 'tool_calls',
        },
      ]
      reasoningIndex = 0
      const spokenDuck: Array<{ step: number; text: string }> = []
      const deliveredDuck: Array<{ step: number; response: string; speak: boolean; idempotencyKey?: string; progressUpdate?: boolean }> = []
      const storeDuck = new ExecutionStore(':memory:')
      const defDuck = executionDefinition(envGraph)
      const execDuck = storeDuck.create('routing-fixture', defDuck)
      const leaseDuck = storeDuck.claim(execDuck.executionId, defDuck)
      const replacements: Record<string, (...args: any[]) => Promise<any>> = {
        environment_bridge_input: async () => ({ observation, sessionId: 'robot-1', isTriggeringObservation: false }),
        conversation_history: async () => ({ history: [] }),
        inner_dialogue_buffer: async (inputs: any) => ({ saved: true, persisted: true, entries: inputs.entries ?? [], passthrough: inputs.passthrough }),
        inner_dialogue_saver: async () => ({ saved: true, savedCount: 0 }),
        tts: async (inputs: any) => {
          if (inputs.conversation) {
            spokenDuck.push({ step: reasoningIndex, text: String(inputs.conversation) })
            return { queued: true, itemId: `tts-duck-${spokenDuck.length}`, delivery: { accepted: true, deliveryId: `tts-duck-${spokenDuck.length}`, route: 'local' } }
          }
          return { queued: false, itemId: '' }
        },
        workflow_call: async (inputs: any, _ctx: any, props: any) => {
          if (props?.graph === 'environment-conversation') {
            deliveredDuck.push({
              step: reasoningIndex,
              response: String(inputs.context?.environmentConversationResponse ?? ''),
              speak: Boolean(inputs.context?.environmentConversationSpeak),
              idempotencyKey: inputs.context?.environmentConversationMetadata?.idempotencyKey,
              progressUpdate: inputs.context?.environmentConversationMetadata?.progressUpdate,
            })
          }
          return { executed: true }
        },
        robot_status_out: async () => ({ persisted: true }),
      }
      const originals = new Map(Object.keys(replacements).map(k => [k, nodeExecutors.get(k)!]))
      for (const [k, fn] of Object.entries(replacements)) nodeExecutors.set(k, fn)
      try {
        let stateDuck = await executeGraph(envGraph, {
          username: 'routing-fixture',
          userMessage: 'Can you help me find the yellow duck in the scene?',
          cognitiveMode: 'environment',
          currentTime: '2026-11-29T19:15:00Z',
        }, undefined, undefined, { store: storeDuck, lease: leaseDuck })

        // Before Step 2 turn finishes (while waiting on relative_turn!), Step 1's progress update is ALREADY delivered!
        assert.equal(stateDuck.status, 'waiting')
        assert.deepEqual(deliveredDuck, [{
          step: 1,
          response: 'On it — scanning around for the yellow duck now.',
          speak: false,
          idempotencyKey: `${execDuck.executionId}:step:1:assistant`,
          progressUpdate: true,
        }], 'Step 1 progress update must reach Conversation delivery BEFORE Step 2 motion completes')

        const feedDispatchesBeforeResume = storeDuck.pendingDispatches().filter(d => d.kind === 'conversation_feed')
        assert.equal(feedDispatchesBeforeResume.length, 1)
        assert.equal(
          (feedDispatchesBeforeResume[0].payload as any).idempotencyKey,
          `${execDuck.executionId}:step:1:assistant`,
          'Live conversation_feed shares exact idempotencyKey with deliver-reply for zero-duplicate reconciliation',
        )

        // Complete Step 2 relative_turn -> runs silent Step 2, sighting Step 3, and terminal Step 4!
        const turnDispatch = storeDuck.pendingDispatches().find(d => d.kind === 'coordinator_work')!
        assert.ok(turnDispatch, 'Expected coordinator_work dispatch for Step 2 relative_turn')
        // Check active_task or environment_command resume event
        const payload = turnDispatch.payload as any
        const resumeEv = turnDispatch.actionId
          ? storeDuck.appendEvent(execDuck.executionId, {
              eventId: 'ev-duck-turn-done',
              kind: 'physical_result',
              actionId: turnDispatch.actionId,
              payload: { feedback: { actionId: turnDispatch.actionId, type: 'completed', message: 'Turn completed' } },
            })
          : storeDuck.appendEvent(execDuck.executionId, {
              eventId: 'ev-duck-turn-work',
              kind: 'work_result',
              workItemId: 'wi-duck-turn',
              payload: { effectId: turnDispatch.effectId, result: { state: 'completed', result: { status: 'completed' } } },
            })
        void payload
        stateDuck = await executeGraph(envGraph, {}, undefined, undefined, {
          store: storeDuck,
          lease: leaseDuck,
          resumeEventId: resumeEv.eventId,
        })
        assert.equal(stateDuck.status, 'completed', stateDuck.error?.stack)
        assert.deepEqual(
          spokenDuck.map(s => s.text),
          [
            'On it — scanning around for the yellow duck now.',
            'I spot a yellow duck candidate — moving closer to confirm.',
            'Found the yellow duck right over here!',
          ],
          'Each progress remark and final outcome is spoken once on tts-out',
        )
        assert.deepEqual(
          deliveredDuck,
          [
            {
              step: 1,
              response: 'On it — scanning around for the yellow duck now.',
              speak: false,
              idempotencyKey: `${execDuck.executionId}:step:1:assistant`,
              progressUpdate: true,
            },
            {
              step: 3,
              response: 'I spot a yellow duck candidate — moving closer to confirm.',
              speak: false,
              idempotencyKey: `${execDuck.executionId}:step:3:assistant`,
              progressUpdate: true,
            },
            {
              step: 4,
              response: 'Found the yellow duck right over here!',
              speak: false,
              idempotencyKey: `${execDuck.executionId}:step:4:assistant`,
              progressUpdate: undefined,
            },
          ],
          'Silent Step 2 skips delivery, Step 3 delivers sighting update, and Step 4 delivers only speak_final with distinct step idempotency keys',
        )
      } finally {
        for (const [k, fn] of originals) nodeExecutors.set(k, fn)
        storeDuck.close()
      }
    }

    // (f) Solo speak_aloud(mode='conversation') followed immediately by a paraphrased terminal plain-text or speak_final exit (zero new sensor/world inputs in between) speaks ONCE without echoing
    {
      calls.length = 0
      reasoningTurns = [
        {
          content: '',
          thinking: '',
          toolCalls: [{
            id: 'tc_solo_speak',
            type: 'function',
            function: {
              name: 'speak_aloud',
              arguments: JSON.stringify({
                text: 'I see you clearly, Operator-V3 — an orange quadruped standing on the snowy hillside!',
                mode: 'conversation',
              }),
            },
          }],
          finishReason: 'tool_calls',
        },
        {
          content: 'I can see you, Operator-V3! You are that orange robot dog on the hillside.',
          thinking: '',
          toolCalls: [],
          finishReason: 'stop',
        },
      ]
      reasoningIndex = 0
      const spokenSolo: string[] = []
      const deliveredSolo: string[] = []
      const storeSolo = new ExecutionStore(':memory:')
      const defSolo = executionDefinition(envGraph)
      const execSolo = storeSolo.create('routing-fixture', defSolo)
      const leaseSolo = storeSolo.claim(execSolo.executionId, defSolo)
      const replacements: Record<string, (...args: any[]) => Promise<any>> = {
        environment_bridge_input: async () => ({ observation, sessionId: 'robot-1', isTriggeringObservation: false }),
        conversation_history: async () => ({ history: [] }),
        inner_dialogue_buffer: async (inputs: any) => ({ saved: true, persisted: true, entries: inputs.entries ?? [], passthrough: inputs.passthrough }),
        inner_dialogue_saver: async () => ({ saved: true, savedCount: 0 }),
        tts: async (inputs: any) => {
          if (inputs.conversation) {
            spokenSolo.push(String(inputs.conversation))
            return {
              queued: true,
              itemId: `tts-solo-${spokenSolo.length}`,
              delivery: { accepted: true, deliveryId: `tts-solo-${spokenSolo.length}`, route: 'local' },
            }
          }
          return { queued: false, itemId: '' }
        },
        workflow_call: async (inputs: any, _ctx: any, props: any) => {
          if (props?.graph === 'environment-conversation') {
            deliveredSolo.push(String(inputs.context?.environmentConversationResponse ?? ''))
          }
          return { executed: true }
        },
        robot_status_out: async () => ({ persisted: true }),
      }
      const originals = new Map(Object.keys(replacements).map(k => [k, nodeExecutors.get(k)!]))
      for (const [k, fn] of Object.entries(replacements)) nodeExecutors.set(k, fn)
      try {
        const stateSolo = await executeGraph(envGraph, {
          username: 'routing-fixture',
          userMessage: 'look at me, im an orange quadruped!',
          cognitiveMode: 'environment',
          currentTime: '2026-11-29T19:25:00Z',
        }, undefined, undefined, { store: storeSolo, lease: leaseSolo })
        assert.equal(stateSolo.status, 'completed', stateSolo.error?.stack)
        assert.deepEqual(
          spokenSolo,
          ['I see you clearly, Operator-V3 — an orange quadruped standing on the snowy hillside!'],
          'Solo speak_aloud followed by immediate zero-new-evidence terminal exit must speak once without echoing',
        )
        assert.deepEqual(
          deliveredSolo,
          ['I see you clearly, Operator-V3 — an orange quadruped standing on the snowy hillside!'],
          'Solo speak_aloud followed by immediate zero-new-evidence terminal exit must deliver once to Conversation Buffer',
        )
        const personaSoloCalls = calls.filter(c => c.role === 'persona')
        const step2Receipt = JSON.parse(personaSoloCalls[1].messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'tc_solo_speak').content)
        assert.equal(step2Receipt.already_delivered_to_user, true)
      } finally {
        for (const [k, fn] of originals) nodeExecutors.set(k, fn)
        storeSolo.close()
      }
    }

    // ------------------------------------------------------------------
    // Sub-case 5: Native model puts spoken reply in assistant.content (`response`)
    // while calling `complete_or_park_objective` without `speak_final` ->
    // MUST deliver both spoken TTS and conversation reply rather than going silent!
    // ------------------------------------------------------------------
    {
      calls.length = 0
      reasoningTurns = [
        {
          content: 'I see a large glowing teal sphere directly in front of me, with a cyan-ringed building behind it.',
          thinking: '',
          toolCalls: [
            {
              id: 'tc_native_content_done',
              type: 'function',
              function: {
                name: 'complete_or_park_objective',
                arguments: JSON.stringify({
                  status: 'completed',
                  summary: 'Inspected live camera view and described the teal sphere and building ahead.',
                }),
              },
            },
          ],
          finishReason: 'tool_calls',
        },
      ]
      reasoningIndex = 0
      const spokenContentDone: string[] = []
      const deliveredContentDone: string[] = []
      const storeCD = new ExecutionStore(':memory:')
      const defCD = executionDefinition(envGraph)
      const execCD = storeCD.create('routing-fixture', defCD)
      const leaseCD = storeCD.claim(execCD.executionId, defCD)
      const replacementsCD: Record<string, (...args: any[]) => Promise<any>> = {
        environment_bridge_input: async () => ({
          observation,
          sessionId: 'robot-1',
          isTriggeringObservation: false,
        }),
        conversation_history: async () => ({ history: [] }),
        inner_dialogue_buffer: async (inputs: any) => ({
          saved: true,
          persisted: true,
          entries: inputs.entries ?? [],
          passthrough: inputs.passthrough,
        }),
        inner_dialogue_saver: async () => ({ saved: true, savedCount: 0 }),
        tts: async (inputs: any) => {
          if (inputs.conversation) {
            spokenContentDone.push(String(inputs.conversation))
            return { queued: true, itemId: `tts-cd-${spokenContentDone.length}` }
          }
          return { queued: false, itemId: '' }
        },
        workflow_call: async (inputs: any, _ctx: any, props: any) => {
          if (props?.graph === 'environment-conversation') {
            deliveredContentDone.push(String(inputs.context?.environmentConversationResponse ?? ''))
          }
          return { executed: true }
        },
        robot_status_out: async () => ({ persisted: true }),
      }
      const originalsCD = new Map(Object.keys(replacementsCD).map(k => [k, nodeExecutors.get(k)!]))
      for (const [k, fn] of Object.entries(replacementsCD)) nodeExecutors.set(k, fn)
      try {
        const stateCD = await executeGraph(envGraph, {
          username: 'routing-fixture',
          userMessage: 'What do you see right now?',
          cognitiveMode: 'environment',
          currentTime: '2026-11-29T19:26:00Z',
        }, undefined, undefined, { store: storeCD, lease: leaseCD })
        assert.equal(stateCD.status, 'completed', stateCD.error?.stack)
        assert.deepEqual(
          spokenContentDone,
          ['I see a large glowing teal sphere directly in front of me, with a cyan-ringed building behind it.'],
          'Assistant content alongside complete_or_park_objective without speak_final must not be dropped silently',
        )
        assert.deepEqual(
          deliveredContentDone,
          ['I see a large glowing teal sphere directly in front of me, with a cyan-ringed building behind it.'],
          'Assistant content alongside complete_or_park_objective without speak_final must deliver to Conversation Buffer',
        )
      } finally {
        for (const [k, fn] of originalsCD) nodeExecutors.set(k, fn)
        storeCD.close()
      }
    }
  } finally {
    unsubscribe()
  }
})
