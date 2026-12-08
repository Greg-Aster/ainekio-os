import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, mock, test } from 'node:test'

const repo = path.resolve(import.meta.dirname, '../../../../..')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-tool-use-'))
process.env.METAHUMAN_ROOT = root
globalThis.fetch = async () => { throw new Error('Tool workflow tests prohibit network') }
fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
fs.cpSync(path.join(repo, 'etc/cognitive-graphs'), path.join(root, 'etc/cognitive-graphs'), { recursive: true })
for (const name of ['agents.json', 'services.json']) fs.copyFileSync(path.join(repo, 'etc', name), path.join(root, 'etc', name))
const { eventBus } = await import('../../infrastructure/event-bus/client.js')
eventBus.disconnect()
const { setAuditEnabled } = await import('../../audit.js')
setAuditEnabled(false)
let fullGraphRun = false
let failed = false
let calls = 0
let customBigBrotherCapture: ((request: any) => any) | undefined
const modelInputs: any[] = []
let autonomousScenario: { instruction: string; tools: boolean } | undefined
const voice = await import('../../tts/robot-speech.js')
mock.module(new URL('../../tts/robot-speech.ts', import.meta.url).href, { namedExports: {
  ...voice,
  getSpeechOutputSettings: () => ({ provider: 'kokoro', outputTarget: 'robot', speechDisabled: false }),
  getRobotSpeakerSession: () => 'fixture-body',
} })
const terminal = await import('../../terminal/client.js')
mock.module(new URL('../../terminal/client.ts', import.meta.url).href, { namedExports: { ...terminal,
  executeBigBrotherTool: async (request: any) => {
    calls++
    if (customBigBrotherCapture) return customBigBrotherCapture(request)
    if (autonomousScenario) {
      assert.equal(request.data.request, autonomousScenario.instruction)
      assert.equal(request.data.selectedContext.inputSource, 'autonomy')
      assert.equal(request.data.selectedContext.plannerDecision.instruction, autonomousScenario.instruction)
      return { success: true, output: 'The requested local file is /tmp/fixture.txt.', executionTime: 10, metadata: {} }
    }
    assert.equal(request.data.request, 'Inspect the requested file.')
    if (fullGraphRun) {
      assert.equal(request.data.selectedContext.activePersona, null)
      assert.equal(loadBufferForUser('tool-full-graph', 'conversation').messages.at(-1)?.content, 'I will look into it.')
    } else assert.equal(request.data.selectedContext.marker, 'selected-context')
    assert.equal(request.reasoning, true)
    assert.equal(request.model, 'fixture-codex')
    return { success: !failed, output: failed ? '' : 'Located /tmp/fixture.txt; source: local filesystem.',
      error: failed ? 'Fixture provider failed' : undefined, executionTime: 10, metadata: {} }
  },
} })
const router = await import('../../model-router.js')
mock.module(new URL('../../model-router.ts', import.meta.url).href, { namedExports: { ...router,
  callLLM: async (input: any) => {
    modelInputs.push(input)
    if (autonomousScenario) {
      if (input.role === 'orchestrator') {
        assert.match(input.messages[0].content, /internally authored planner intention/)
        assert.equal(input.messages[1].content, `Internal planner intention: ${autonomousScenario.instruction}\nSupplied context availability: {}`)
        return { content: JSON.stringify({ needsResponse: true, needsAction: false, needsGoalReview: false,
          needsToolUse: autonomousScenario.tools, taskPlanner: 'specialist', taskContext: [], conversationContext: [] }) }
      }
      assert.equal(input.role, 'persona', 'Conversation-only intentions never call the Task or Planner model')
      const evidence = JSON.parse(input.messages[1].content)
      assert.equal(evidence.currentInstruction, autonomousScenario.instruction)
      assert.equal(evidence.inputSource, 'autonomy')
      assert.equal(evidence.plannerDecision.instruction, autonomousScenario.instruction)
      return { content: evidence.toolWork?.state === 'completed' ? 'The file is /tmp/fixture.txt.'
        : autonomousScenario.tools ? 'I will look into it.' : 'The room is quiet; I am enjoying your company.' }
    }
    if (fullGraphRun && ['orchestrator'].includes(input.role)) return { content: JSON.stringify({
      needsResponse: true, needsAction: false, needsGoalReview: false, needsToolUse: true, taskPlanner: 'specialist',
      taskContext: [], conversationContext: ['persona.personality'],
    }) }
    const evidence = JSON.parse(input.messages[1].content)
    assert.equal(evidence.currentInstruction, 'Inspect the requested file.')
    if (fullGraphRun) {
      assert.equal(evidence.activePersona, 'conversation-only-persona')
      if (evidence.toolWork.state === 'selected') return { content: 'I will look into it.' }
    }
    assert.equal(evidence.toolWork.state, failed ? 'failed' : 'completed', evidence.toolWork.error)
    return { content: failed ? 'The delegated request failed.' : 'The file is /tmp/fixture.txt.' }
  },
} })
const { defineNode, nodeExecutors, nodeRegistry } = await import('../index.js')
const testToolJsonParser = defineNode({
  id: 'test_tool_use_json_parser',
  name: 'Test JSON Parser',
  category: 'utility',
  description: 'Test-only JSON parser for tool-use workflow fixtures',
  inputs: [{ name: 'text', type: 'string' }],
  outputs: [{ name: 'data', type: 'any' }],
  async execute(inputs) { return { data: JSON.parse(String(inputs.text)) } },
})
nodeRegistry.set(testToolJsonParser.id, testToolJsonParser)
nodeExecutors.set(testToolJsonParser.id, testToolJsonParser.execute)
const realTts = nodeExecutors.get('tts')!
nodeExecutors.set('tts', async () => ({ spoken: false }))
const { createUser } = await import('../../users.js')
const { systemPaths } = await import('../../path-builder.js')
const resetUsersDb = () => fs.rmSync(systemPaths.usersDb, { force: true })
const { runDurableGraph, withGraphWork } = await import('../../durable-execution/runtime.js')
const { validateSvelteFlowGraph, DEFAULT_GRAPH_SCHEDULER } = await import('../../cognitive-graph-schema.js')
const { getQueueManager } = await import('../../queue/unified-queue-manager.js')
const { ExecutionEngine } = await import('../../queue/execution-engine.js')
const { openExecutionStore } = await import('../../durable-execution/storage.js')
const { deliverDurableWorkReceipt } = await import('../../durable-execution/work-results.js')
const { loadBufferForUser } = await import('../../conversation-buffer.js')
const { setEnvironmentBridgeEnabled } = await import('../../environment-interface/store.js')
const { withUserContext } = await import('../../context.js')
const manager = getQueueManager()
const engine = new ExecutionEngine({}, manager)
after(() => {
  nodeRegistry.delete(testToolJsonParser.id)
  nodeExecutors.delete(testToolJsonParser.id)
  eventBus.disconnect()
  fs.rmSync(root, { recursive: true, force: true })
})

for (const fail of [false, true]) {
  test(`independent tool workflow returns ${fail ? 'failure' : 'success'} after its parent finishes without another user turn`, async () => {
    failed = fail
    calls = 0
    modelInputs.length = 0
    const username = `tool-fixture-${fail}`
    resetUsersDb()
    createUser(username, 'fixture-password', 'owner')
    await withUserContext({ username, userId: username, role: 'owner' }, async () => {
      const graph = validateSvelteFlowGraph({ name: 'Tool admission fixture', version: '1.0', format: 'svelte-flow',
        scheduler: DEFAULT_GRAPH_SCHEDULER,
        nodes: [
          { id: 'request', type: 'inputNode', position: { x: 0, y: 0 }, data: { nodeType: 'text_input', properties: { message: 'Inspect the requested file.' } } },
          { id: 'evidence', type: 'inputNode', position: { x: 0, y: 0 }, data: { nodeType: 'text_input', properties: { message: JSON.stringify({ marker: 'selected-context', currentInstruction: 'Inspect the requested file.' }) } } },
          { id: 'json', type: 'utilityNode', position: { x: 0, y: 0 }, data: { nodeType: testToolJsonParser.id, properties: {} } },
          { id: 'tool', type: 'utilityNode', position: { x: 0, y: 0 }, data: { nodeType: 'big_brother_tool_request', properties: { model: 'fixture-codex' } } },
        ], edges: [
          { id: 'request-tool', source: 'request', sourceHandle: 'text', target: 'tool', targetHandle: 'request' },
          { id: 'evidence-json', source: 'evidence', sourceHandle: 'text', target: 'json', targetHandle: 'text' },
          { id: 'json-tool', source: 'json', sourceHandle: 'data', target: 'tool', targetHandle: 'selectedContext' },
        ] })
      const parent = manager.enqueue({ type: 'generic', username, input: {}, maxAttempts: 1 })
      manager.claim(parent.id)
      const initial = await withGraphWork(parent, id => manager.attachExecution(parent.id, id),
        () => runDurableGraph({ graph, context: { username, userId: username, recordPersonaMemory: false } }),
        async input => manager.enqueue(input))
      assert.equal(initial.status, 'completed', initial.error?.stack)
      assert.equal(calls, 0, 'Admission does not wait for or call Codex')
      const work = manager.getAllTasks().find(task => task.username === username && task.handler === 'environment.tools')!
      assert.equal(work.durable?.scope, 'independent')
      assert.equal(work.durable?.recovery, 'reconcile', 'Interrupted external work is not blindly replayed')
      manager.complete(parent.id, true, {})
      manager.claim(work.id)
      await (engine as any).execute(work)
      assert.equal(calls, 1)
      assert.equal(modelInputs.length, 1)
      assert.equal(manager.getTask(work.id)?.state, fail ? 'failed' : 'completed')
      const buffer = loadBufferForUser(username, 'conversation').messages
      assert.equal(buffer.filter(entry => entry.role === 'user').length, 0, 'The result is not synthetic user input')
      assert.equal(buffer.filter(entry => entry.role === 'assistant').length, 1)
      assert.equal(buffer[0].meta?.taskId, work.id)
      assert.equal(buffer[0].meta?.state, fail ? 'failed' : 'completed')
      const store = openExecutionStore(username)
      try {
        assert.equal(store.get(initial.executionId!).status, 'completed')
        assert.ok(manager.getTask(work.id)?.graphExecutions?.some(id => id !== initial.executionId))
      } finally { store.close() }
    })
  })
}


test('Environment Mode delegates Big Brother tool work via delegate_operator and delivers reply cleanly', async () => {
  fullGraphRun = true
  failed = false
  calls = 0
  modelInputs.length = 0
  const username = 'tool-full-graph'
  resetUsersDb()
  createUser(username, 'fixture-password', 'owner')
  const graph = validateSvelteFlowGraph(JSON.parse(fs.readFileSync(path.join(repo, 'etc/cognitive-graphs/environment-mode.json'), 'utf8')))
  let plannerStep = 0
  const modelOrig = nodeExecutors.get('model_router')!
  const orchOrig = nodeExecutors.get('orchestrator_llm')!
  const replacements: Record<string, any> = {
    environment_bridge_input: async () => ({ observation: { sessionId: 'fixture', timestamp: new Date().toISOString(), capabilities: { actions: [] } }, sessionId: 'fixture' }),
    conversation_history: async () => ({ history: [] }),
    robot_status_out: async () => ({ persisted: true }),
    orchestrator_llm: async (inputs: any) => {
      modelInputs.push({ role: 'orchestrator', message: inputs.message })
      return {
        route: 'multi_step_loop',
        isSimpleChat: false,
        isOneShotAction: false,
        isMultiStepLoop: true,
        needsMemory: false,
        needsToolUse: true,
        analysis: { route: 'multi_step_loop', needsMemory: false, needsToolUse: true },
      }
    },
    model_router: async (_inputs: any, _ctx: any, props: any) => {
      modelInputs.push({ role: props?.role ?? 'planner', step: plannerStep })
      if (plannerStep === 0) {
        plannerStep += 1
        return {
          response: '',
          thinking: 'Delegate file inspection to Big Brother and let the user know.',
          toolCalls: [
            { id: 'tc_speak', type: 'function', function: { name: 'speak_aloud', arguments: JSON.stringify({ text: 'I will look into it.' }) } },
            { id: 'tc_bb', type: 'function', function: { name: 'delegate_operator', arguments: JSON.stringify({ target: 'big_brother_tool', request: 'Inspect the requested file.' }) } },
          ],
          finishReason: 'tool_calls',
        }
      }
      plannerStep += 1
      return {
        response: '',
        thinking: 'Delegated.',
        toolCalls: [{
          id: 'tc_done',
          type: 'function',
          function: {
            name: 'complete_or_park_objective',
            arguments: JSON.stringify({ status: 'completed', summary: 'Delegated to Big Brother.', speak_final: 'I have handed that off to Big Brother.' }),
          },
        }],
        finishReason: 'tool_calls',
      }
    },
  }
  const originals = new Map(Object.keys(replacements).map(key => [key, nodeExecutors.get(key)!]))
  for (const [key, value] of Object.entries(replacements)) nodeExecutors.set(key, value)
  try {
    await withUserContext({ username, userId: username, role: 'owner' }, async () => {
      const parent = manager.enqueue({ type: 'generic', username, input: {}, maxAttempts: 1 })
      manager.claim(parent.id)
      try {
        const finished = await withGraphWork(parent, id => manager.attachExecution(parent.id, id),
          () => runDurableGraph({ graph, context: { username, userId: username, userMessage: 'Inspect the requested file.', recordPersonaMemory: false } }),
          async input => manager.enqueue(input))
        assert.equal(finished.status, 'completed', finished.error?.stack)
        const work = manager.getAllTasks().find(task => task.username === username && task.handler === 'environment.tools')!
        assert.ok(work, 'Big Brother tool work admitted independently via delegate_operator')
        assert.equal(work.durable?.scope, 'independent')
        assert.equal(work.input.request, 'Inspect the requested file.')
        const convMessages = loadBufferForUser(username, 'conversation').messages.map(entry => entry.content)
        assert.equal(convMessages.includes('I will look into it.'), true)
        assert.equal(convMessages.includes('I have handed that off to Big Brother.'), true)
      } finally {
        manager.complete(parent.id, true, {})
      }
    })
  } finally {
    nodeExecutors.set('model_router', modelOrig)
    nodeExecutors.set('orchestrator_llm', orchOrig)
    for (const [key, value] of originals) nodeExecutors.set(key, value)
    fullGraphRun = false
  }
})

test('Environment Mode routes combined motion+speech via embodied_reply to Conversation TTS Output while keeping one_shot_action response-free', async () => {
  const username = 'embodied-reply-speech';
  const instruction = 'Acknowledge this request and raise your right paw.';
  const response = 'I will lift my right paw.';
  createUser(username, 'fixture-password', 'standard');
  setEnvironmentBridgeEnabled(true);
  const graph = validateSvelteFlowGraph(JSON.parse(fs.readFileSync(path.join(repo, 'etc/cognitive-graphs/environment-mode.json'), 'utf8')));
  let routeMode: 'embodied_reply' | 'one_shot_action' = 'embodied_reply';
  const replacements = {
    tts: realTts,
    environment_bridge_input: async () => ({
      observation: { sessionId: 'fixture-body', timestamp: new Date().toISOString(), capabilities: { actions: ['requestMotion', 'sendText'] } },
      sessionId: 'fixture-body',
    }),
    orchestrator_llm: async () => ({ route: routeMode, needsMemory: false, needsToolUse: false }),
    model_router: async (inputs: Record<string, any>, _context: unknown, properties?: Record<string, any>) => {
      if (routeMode === 'one_shot_action') {
        assert.equal(properties?.role, 'environmentActionSelector');
        assert.equal(inputs.jsonSchema.anyOf.some((branch: Record<string, any>) => branch.properties?.response), false);
        assert.equal(JSON.stringify(inputs.jsonSchema).includes('"sendText"'), false);
        return { response: JSON.stringify({
          taskDecision: {
            objective: 'Raise the right paw',
            completionCriteria: 'The motion receives a completion result.',
            outcome: 'act',
            reason: 'User requested pure gesture.',
            continuationPolicy: 'none',
            requiredCompletionBasis: 'action_result',
          },
          program: { steps: [{ kind: 'action', action: { type: 'requestMotion', description: 'Raise the right paw' } }] },
        }) };
      }
      assert.equal(inputs.role, 'persona');
      assert.equal(inputs.enableThinking, false);
      return {
        response: '',
        thinking: '',
        toolCalls: [
          {
            id: 'tc_ack_speak',
            type: 'function',
            function: { name: 'speak_aloud', arguments: JSON.stringify({ text: response, mode: 'conversation' }) },
          },
          {
            id: 'tc_ack_motion',
            type: 'function',
            function: { name: 'control_posture_or_expression', arguments: JSON.stringify({ kind: 'freestyle_gesture', description: 'Raise the right paw' }) },
          },
        ],
        finishReason: 'tool_calls',
      };
    },
  };
  const originals = new Map(Object.keys(replacements).map(key => [key, nodeExecutors.get(key)!]));
  for (const [key, replacement] of Object.entries(replacements)) nodeExecutors.set(key, replacement);
  try {
    await withUserContext({ username, userId: username, role: 'owner' }, async () => {
      const parent = manager.enqueue({ type: 'generic', username, input: {}, maxAttempts: 1 });
      assert.ok(manager.claim(parent.id));
      try {
        const initial = await withGraphWork(parent, id => manager.attachExecution(parent.id, id),
          () => runDurableGraph({ graph, context: { username, userId: username, userMessage: instruction, recordPersonaMemory: false } }),
          async input => manager.enqueue(input));
        assert.equal(initial.error, undefined);
        assert.equal(initial.status, 'waiting');
        const tasks = manager.getAllTasks().filter(task => task.username === username);
        assert.deepEqual(tasks.filter(task => task.handler === 'tts.robot-speech').map(task => task.input.text), [response]);
        assert.deepEqual(tasks.filter(task => task.handler === 'environment.command').map(task => task.input.type), ['requestMotion']);
      } finally {
        manager.complete(parent.id, true, {});
      }

      routeMode = 'one_shot_action';
      const parentPure = manager.enqueue({ type: 'generic', username, input: {}, maxAttempts: 1 });
      assert.ok(manager.claim(parentPure.id));
      try {
        const pureInitial = await withGraphWork(parentPure, id => manager.attachExecution(parentPure.id, id),
          () => runDurableGraph({ graph, context: { username, userId: username, userMessage: 'Please raise your right paw.', recordPersonaMemory: false } }),
          async input => manager.enqueue(input));
        assert.equal(pureInitial.error, undefined);
        assert.equal(pureInitial.status, 'waiting');
      } finally {
        manager.complete(parentPure.id, true, {});
      }
    });
  } finally {
    for (const [key, original] of originals) nodeExecutors.set(key, original);
  }
});

for (const scenario of [
  { tools: false, speechOutcome: 'completed' },
  { tools: true, speechOutcome: 'completed' },
  { tools: true, speechOutcome: 'failed' },
  { tools: true, speechOutcome: 'cancelled' },
] as const) {
  const { tools, speechOutcome } = scenario
  test(`autonomous ${tools ? 'tool' : 'conversation'} intention preserves output and ${speechOutcome} speech without a human input or motion`, async () => {
    const username = `autonomy-output-${tools}-${speechOutcome}`
    const role = tools ? 'owner' : 'standard'
    resetUsersDb()
    createUser(username, 'fixture-password', role)
    const instruction = tools ? 'Inspect the requested file.' : 'Share a thought about the quiet room.'
    calls = 0
    modelInputs.length = 0
    const graph = validateSvelteFlowGraph(JSON.parse(fs.readFileSync(path.join(repo, 'etc/cognitive-graphs/environment-mode.json'), 'utf8')))
    const now = new Date().toISOString()
    const plannerDecision = { observed: 'A quiet room was reported.', instruction, reason: 'Autonomy tick.', decidedAt: now }
    const cycleId = `autonomy-cycle-${tools}`
    const speechStub = nodeExecutors.get('tts')!
    const modelOrig = nodeExecutors.get('model_router')!
    const bridgeOrig = nodeExecutors.get('environment_bridge_input')!
    const statusOrig = nodeExecutors.get('robot_status_out')!
    nodeExecutors.set('tts', realTts)
    nodeExecutors.set('environment_bridge_input', async () => ({
      observation: { environmentId: 'fixture', adapter: 'fixture', sessionId: 'fixture-body', timestamp: now,
        capabilities: { actions: [], text: true, movement: false, visual: false }, state: {}, text: [], feedback: [] },
      sessionId: 'fixture-body',
    }))
    nodeExecutors.set('robot_status_out', async () => ({ persisted: true }))
    let step = 0
    nodeExecutors.set('model_router', async (_inputs: any, _ctx: any, props: any) => {
      modelInputs.push({ role: props?.role })
      if (tools && step === 0) {
        step += 1
        return {
          response: '',
          thinking: 'Delegate to Big Brother.',
          toolCalls: [{
            id: 'tc_auto_bb',
            type: 'function',
            function: { name: 'delegate_operator', arguments: JSON.stringify({ target: 'big_brother_tool', request: instruction }) },
          }],
          finishReason: 'tool_calls',
        }
      }
      step += 1
      return {
        response: '',
        thinking: 'Speak final reflection.',
        toolCalls: [{
          id: 'tc_auto_done',
          type: 'function',
          function: {
            name: 'complete_or_park_objective',
            arguments: JSON.stringify({
              status: 'completed',
              summary: 'Autonomy turn completed.',
              speak_final: tools ? 'I will look into it.' : 'The room is quiet; I am enjoying your company.',
            }),
          },
        }],
        finishReason: 'tool_calls',
      }
    })
    try {
      await withUserContext({ username, userId: username, role }, async () => {
        const parent = manager.enqueue({ type: 'generic', username, input: {}, maxAttempts: 1 })
        assert.ok(manager.claim(parent.id))
        const context = {
          username,
          userId: username,
          cognitiveMode: 'environment' as const,
          origin: 'autonomy',
          instruction,
          userMessage: '',
          sessionId: 'fixture-body',
          allowMemoryWrites: false,
          recordPersonaMemory: false,
          robotOperatorContext: {
            plannerDecision,
            sessionId: 'fixture-body',
            sourceObservationAt: now,
            robotObserver: { cycleId, step: 1, triggerSource: 'autonomy' as const, graph: 'environment', requestedBy: 'robot-autonomy-controller' },
          },
        }
        const initial = await withGraphWork(parent, id => manager.attachExecution(parent.id, id),
          () => runDurableGraph({ graph, context }), async input => manager.enqueue(input))
        assert.equal(initial.error, undefined)
        const firstReply = tools ? 'I will look into it.' : 'The room is quiet; I am enjoying your company.'
        const entries = loadBufferForUser(username, 'conversation').messages
        assert.deepEqual(entries.map(entry => entry.content), [firstReply])
        assert.equal(entries[0].role, 'assistant')
        assert.equal(entries[0].meta?.origin, 'autonomy')
        const allSpeech = manager.getAllTasks().filter(task => task.username === username && task.handler === 'tts.robot-speech')
        const speech = allSpeech.filter(task => task.input?.mode === 'conversation')
        const innerSpeech = allSpeech.filter(task => task.input?.mode === 'inner')
        assert.equal(speech.length, 1, 'Visible tts-out node admits conversation speech once without child double-speak or inner TTS override')
        assert.equal(innerSpeech.length, tools ? 1 : 0, 'Silent tool step admits dev inner TTS while final spoken step suppresses competing inner TTS')
        assert.equal(speech[0].input.text, firstReply)
        const innerEntries = loadBufferForUser(username, 'inner').messages
        assert.ok(innerEntries.some(entry => entry.role === 'reasoning' && entry.content === 'Speak final reflection.'), 'Inner Dialogue Buffer records internal reasoning')
        const toolWork = manager.getAllTasks().filter(task => task.username === username && task.handler === 'environment.tools')
        assert.equal(toolWork.length, tools ? 1 : 0)
        assert.equal(manager.getAllTasks().some(task => task.username === username && task.handler === 'environment.command'), false)
        assert.equal(loadBufferForUser(username, 'conversation').messages.some(entry => entry.role === 'user'), false)
        manager.wait(parent.id, 'durable_execution')
        const rendering = speech[0]!
        const executionId = rendering.durable!.executionId
        if (speechOutcome === 'cancelled') manager.cancel(rendering.id, 'Fixture renderer cancellation')
        else {
          assert.ok(manager.claim(rendering.id))
          manager.complete(rendering.id, speechOutcome === 'completed', speechOutcome === 'completed'
            ? { rendered: true } : { code: 'fixture_renderer_failure', message: 'Fixture renderer failure' })
        }
        const receipt = manager.getTask(rendering.id)!
        await deliverDurableWorkReceipt(receipt, manager)
        await deliverDurableWorkReceipt(receipt, manager)
        const afterStore = openExecutionStore(username)
        try {
          const results = afterStore.events(executionId).filter(event => event.workItemId === rendering.id && event.kind === 'work_result')
          assert.equal(results.length, 1, 'Repeated receipt delivery retains one attributed result')
          assert.equal((results[0].payload as any).result.state, speechOutcome)
          if (speechOutcome === 'failed') assert.equal((results[0].payload as any).result.error.message, 'Fixture renderer failure')
        } finally { afterStore.close() }
      })
    } finally {
      nodeExecutors.set('tts', speechStub)
      nodeExecutors.set('model_router', modelOrig)
      nodeExecutors.set('environment_bridge_input', bridgeOrig)
      nodeExecutors.set('robot_status_out', statusOrig)
      autonomousScenario = undefined
    }
  })
}

test('C2 + L5: Big Brother enforces owner role across nodes/engine/runtime, forwards readOnly, preserves node properties, and uses orange tool palette', async () => {
  const { bigBrotherToolRequestNode, bigBrotherToolExecutionNode } = await import('../utility/big-brother-tools.node.js')
  const { embodiedToolDispatchNode } = await import('./embodied-tool-dispatch.node.js')
  const { TerminalRuntime } = await import('../../terminal/runtime.js')

  // L5: Tool/skill palette is Orange (#fb923c / #9a3412)
  assert.equal(bigBrotherToolRequestNode.color, '#fb923c')
  assert.equal(bigBrotherToolRequestNode.bgColor, '#9a3412')
  assert.equal(bigBrotherToolExecutionNode.color, '#fb923c')
  assert.equal(bigBrotherToolExecutionNode.bgColor, '#9a3412')

  const ownerName = 'c2-owner'
  const stdName = 'c2-standard'
  const guestName = 'c2-guest'
  resetUsersDb()
  createUser(ownerName, 'fixture-password', 'owner')
  createUser(stdName, 'fixture-password', 'standard')
  createUser(guestName, 'fixture-password', 'guest')

  // 1. Standard and guest users are rejected by big_brother_tool_request, big_brother_tool_execution, embodied_tool_dispatch, environment.tools, and TerminalRuntime.executeTool
  for (const [username, role] of [[stdName, 'standard'], [guestName, 'guest']] as const) {
    await withUserContext({ username, userId: username, role }, async () => {
      await assert.rejects(
        () => bigBrotherToolRequestNode.execute(
          { request: 'Inspect file' },
          { username, userId: username, graphExecution: { dispatch: () => {} } as any },
          {},
        ),
        /owner role/i,
        `${role} must be rejected by big_brother_tool_request`,
      )

      await assert.rejects(
        () => bigBrotherToolExecutionNode.execute(
          { work: { request: 'Inspect file' } },
          { username, userId: username },
          {},
        ),
        /owner role/i,
        `${role} must be rejected by big_brother_tool_execution`,
      )

      const dispatchOut = await embodiedToolDispatchNode.execute(
        {
          toolCalls: [{
            id: 'tc-deny-bb',
            type: 'function',
            function: {
              name: 'delegate_operator',
              arguments: JSON.stringify({ target: 'big_brother_tool', request: 'Read system files' }),
            },
          }],
        },
        { username, userId: username, graphExecution: { dispatch: () => {} } as any },
        {},
      )
      assert.equal(dispatchOut.dispatchState.pendingItems.length, 1)
      assert.equal(dispatchOut.dispatchState.pendingItems[0].kind, 'immediate')
      assert.match(String(dispatchOut.dispatchState.pendingItems[0].immediateResult?.error ?? ''), /owner role/i)

      const toolsHandler = (engine as any).handlers.get('environment.tools')
      await assert.rejects(
        () => toolsHandler(
          { id: `task-${role}`, username, input: { request: 'Inspect file' } },
          { signal: new AbortController().signal },
        ),
        /owner role/i,
        `${role} must be rejected by ExecutionEngine environment.tools handler`,
      )

      const runtime = new TerminalRuntime(path.join(root, 'terminal-receipts'))
      await assert.rejects(
        () => runtime.executeTool(
          { username, prompt: 'Inspect file', access: 'read-only', data: {}, reasoning: false },
          new AbortController().signal,
        ),
        /owner role/i,
        `${role} must be rejected by TerminalRuntime.executeTool`,
      )
    })
  }

  // 2. readOnly forwarding & node property preservation on big_brother_tool_execution
  const capturedRequests: any[] = []
  customBigBrotherCapture = (request: any) => {
    capturedRequests.push(request)
    return { success: true, output: 'read-only ok', executionTime: 5, metadata: {} }
  }
  try {
    await withUserContext({ username: ownerName, userId: ownerName, role: 'owner' }, async () => {
      // Case A: selectedContext.readOnly === true forces access: 'read-only' and preserves edited node properties when work.options is empty
      const resA = await bigBrotherToolExecutionNode.execute(
        {},
        {
          username: ownerName,
          userId: ownerName,
          environmentToolWork: {
            request: 'Inspect logs safely',
            selectedContext: { readOnly: true, marker: 'ro' },
            options: {},
          },
        },
        { prompt: 'Edited node prompt', model: 'edited-node-model', reasoning: false },
      )
      assert.equal(resA.toolWork.state, 'completed')
      assert.equal(capturedRequests.at(-1)?.access, 'read-only', 'selectedContext.readOnly must enforce read-only access')
      assert.equal(capturedRequests.at(-1)?.prompt, 'Edited node prompt', 'Edited node prompt property must be preserved')
      assert.equal(capturedRequests.at(-1)?.model, 'edited-node-model', 'Edited node model property must be preserved')
      assert.equal(capturedRequests.at(-1)?.reasoning, false, 'Edited node reasoning property must be preserved')

      // Case B: explicit non-undefined work.options overrides node properties, while undefined fields do NOT clobber them
      const resB = await bigBrotherToolExecutionNode.execute(
        {},
        {
          username: ownerName,
          userId: ownerName,
          environmentToolWork: {
            request: 'Inspect with explicit override',
            options: { access: 'read-only', prompt: 'Explicit work prompt', model: undefined, reasoning: undefined },
          },
        },
        { prompt: 'Ignored node prompt', model: 'kept-node-model', reasoning: false },
      )
      assert.equal(resB.toolWork.state, 'completed')
      assert.equal(capturedRequests.at(-1)?.access, 'read-only')
      assert.equal(capturedRequests.at(-1)?.prompt, 'Explicit work prompt')
      assert.equal(capturedRequests.at(-1)?.model, 'kept-node-model')
      assert.equal(capturedRequests.at(-1)?.reasoning, false)
    })
  } finally {
    customBigBrotherCapture = undefined
  }
})

test('C2: delegate_operator enforces shared authorization across background_agent, workflow.sleep, memory_search, and cross-user boundaries', async () => {
  const { embodiedToolDispatchNode } = await import('./embodied-tool-dispatch.node.js')
  const ownerA = 'c2-owner-a'
  const stdUser = 'c2-std-del'
  const guestUser = 'c2-guest-del'
  resetUsersDb()
  createUser(ownerA, 'fixture-password', 'owner')
  createUser(stdUser, 'fixture-password', 'standard')
  createUser(guestUser, 'fixture-password', 'guest')

  const makeDispatch = (args: Record<string, unknown>, username: string) => {
    const dispatched: any[] = []
    return embodiedToolDispatchNode.execute(
      {
        toolCalls: [{
          id: 'tc-del',
          type: 'function',
          function: { name: 'delegate_operator', arguments: JSON.stringify(args) },
        }],
      },
      {
        username,
        userId: username,
        graphExecution: {
          executionId: 'exec-c2',
          occurrenceId: 'occ-c2',
          dispatch: (intent: any) => { dispatched.push(intent); return { effectId: `eff-${dispatched.length}` } },
        } as any,
      },
      {},
    ).then(out => ({ out, dispatched }))
  }

  // 1. Guests and non-owners cannot invoke privileged/owner-only background agents or workflow.sleep
  for (const [username, role] of [[stdUser, 'standard'], [guestUser, 'guest']] as const) {
    await withUserContext({ username, userId: username, role }, async () => {
      for (const agentId of ['system-code-review', 'profile-sync', 'curator', 'environment-training-trainer', 'sleep', 'workflow.sleep']) {
        const { out, dispatched } = await makeDispatch(
          { target: 'background_agent', agent_id: agentId, request: 'Run privileged agent' },
          username,
        )
        assert.equal(dispatched.length, 0, `${role} must not dispatch ${agentId}`)
        assert.equal(out.dispatchState.pendingItems[0].immediateResult?.admitted, false)
        assert.match(String(out.dispatchState.pendingItems[0].immediateResult?.error ?? ''), /owner role/i)
      }
    })
  }

  // 2. Guests / anonymous / blank cannot invoke memory_search or standard background agents
  for (const badUser of [guestUser, 'guest', 'anonymous', '']) {
    const role = badUser === guestUser ? 'guest' : 'anonymous'
    await withUserContext({ username: badUser || 'anonymous', userId: badUser || 'anonymous', role: role as any }, async () => {
      const { out: memOut, dispatched: memDispatched } = await makeDispatch(
        { target: 'memory_search', request: 'private secrets' },
        badUser,
      )
      assert.equal(memDispatched.length, 0, `${badUser || 'blank'} must not dispatch memory_search`)
      assert.equal(memOut.dispatchState.pendingItems[0].immediateResult?.admitted, false)

      const { out: bgOut, dispatched: bgDispatched } = await makeDispatch(
        { target: 'background_agent', agent_id: 'reflector', request: 'reflect' },
        badUser,
      )
      assert.equal(bgDispatched.length, 0, `${badUser || 'blank'} must not dispatch reflector`)
      assert.equal(bgOut.dispatchState.pendingItems[0].immediateResult?.admitted, false)
    })
  }

  // 3. Cross-user ALS boundary is rejected on big_brother_tool, memory_search, and background_agent
  await withUserContext({ username: ownerA, userId: ownerA, role: 'owner' }, async () => {
    for (const args of [
      { target: 'big_brother_tool', request: 'Inspect files' },
      { target: 'memory_search', request: 'Read memories' },
      { target: 'background_agent', agent_id: 'sleep', request: 'Run sleep' },
    ]) {
      const { out, dispatched } = await makeDispatch(args, stdUser)
      assert.equal(dispatched.length, 0, `Cross-user delegation (${args.target}) must be blocked`)
      assert.match(String(out.dispatchState.pendingItems[0].immediateResult?.error ?? ''), /cross authenticated user/i)
    }
  })
  await withUserContext({ username: stdUser, userId: stdUser, role: 'standard' }, async () => {
    for (const args of [
      { target: 'big_brother_tool', request: 'Inspect files' },
      { target: 'memory_search', request: 'Read memories' },
      { target: 'background_agent', agent_id: 'sleep', request: 'Run sleep' },
    ]) {
      const { out, dispatched } = await makeDispatch(args, ownerA)
      assert.equal(dispatched.length, 0, `Cross-user delegation (${args.target}) from standard to owner must be blocked`)
      assert.match(String(out.dispatchState.pendingItems[0].immediateResult?.error ?? ''), /cross authenticated user/i)
    }
  })

  // 4. Owner can invoke workflow.sleep when enabled, and is rejected when disabled in agents.json
  const agentsPath = path.join(root, 'etc', 'agents.json')
  const originalAgentsJson = fs.readFileSync(agentsPath, 'utf8')
  try {
    await withUserContext({ username: ownerA, userId: ownerA, role: 'owner' }, async () => {
      const enabledRes = await makeDispatch({ target: 'background_agent', agent_id: 'sleep', request: 'Start sleep' }, ownerA)
      assert.equal(enabledRes.dispatched.length, 1)
      assert.equal(enabledRes.out.dispatchState.pendingItems[0].immediateResult?.admitted, true)

      const parsedAgents = JSON.parse(originalAgentsJson)
      parsedAgents.agents['sleep-workflow'].enabled = false
      fs.writeFileSync(agentsPath, JSON.stringify(parsedAgents, null, 2))
      const { getTriggerConfigService } = await import('../../queue/trigger-config-service.js')
      getTriggerConfigService().reload()

      const disabledRes = await makeDispatch({ target: 'background_agent', agent_id: 'sleep', request: 'Start sleep' }, ownerA)
      assert.equal(disabledRes.dispatched.length, 0, 'Disabled sleep-workflow must not be admitted')
      assert.equal(disabledRes.out.dispatchState.pendingItems[0].immediateResult?.admitted, false)
      assert.match(String(disabledRes.out.dispatchState.pendingItems[0].immediateResult?.error ?? ''), /disabled|unavailable/i)
    })
  } finally {
    fs.writeFileSync(agentsPath, originalAgentsJson)
    const { getTriggerConfigService } = await import('../../queue/trigger-config-service.js')
    getTriggerConfigService().reload()
  }
})

test('H3 + M10: embodied_tool_dispatch gates bridgeEnabled, capabilities, invalid prepare args, honest 1-shot failures, and missing capture frames', async () => {
  const { embodiedToolDispatchNode } = await import('./embodied-tool-dispatch.node.js')
  const { embodiedToolWaitNode } = await import('./embodied-tool-wait.node.js')
  const fullObs = {
    environmentId: 'fixture',
    adapter: 'ainekio-gateway',
    sessionId: 'fixture-body',
    timestamp: new Date().toISOString(),
    capabilities: { actions: ['requestMotion', 'move', 'stop', 'faceExpression', 'captureImage'], visual: true, movement: true },
    state: { body: { authenticated: true, cameraReady: true, motionAvailable: true, robotId: 'p4' } },
  }
  const makeExec = (dispatches: any[]) => ({
    executionId: 'exec-h3',
    occurrenceId: 'occ-h3',
    events: () => [],
    pendingEvents: () => [],
    task: () => null,
    recordTask: () => {},
    recordFrames: () => {},
    dispatch: (intent: any) => { dispatches.push(intent); return { effectId: `eff-${dispatches.length}` } },
  })

  // 1. bridgeEnabled === false rejects ALL physical dispatches without enqueuing work, and 1-shot commits failed
  setEnvironmentBridgeEnabled(false)
  const dispatchesDisabled: any[] = []
  const oneShotDisabled = await embodiedToolDispatchNode.execute(
    {
      oneShotResponse: JSON.stringify({
        taskDecision: { objective: 'Wave', completionCriteria: 'Done', outcome: 'act', reason: 'Wave', continuationPolicy: 'none', requiredCompletionBasis: 'action_result' },
        program: { steps: [{ kind: 'action', action: { type: 'requestMotion', description: 'Wave' } }] },
      }),
      observation: fullObs,
      sessionId: 'fixture-body',
      origin: 'human',
    },
    { username: 'h3-user', graphExecution: makeExec(dispatchesDisabled) } as any,
    {},
  )
  assert.equal(dispatchesDisabled.length, 0, 'bridgeEnabled=false must not dispatch 1-shot physical commands')
  assert.equal(oneShotDisabled.dispatchState.pendingItems[0].immediateResult?.reason, 'environment_bridge_disabled')
  assert.equal(oneShotDisabled.dispatchState.terminal?.status, 'failed')
  const waitedOneShot = await embodiedToolWaitNode.execute(
    { dispatchState: oneShotDisabled.dispatchState },
    { username: 'h3-user', graphExecution: makeExec(dispatchesDisabled) } as any,
    {},
  )
  assert.equal(waitedOneShot.taskDecision.outcome, 'failed')
  assert.equal(waitedOneShot.taskDecision.objectiveComplete, false)

  const loopDisabled = await embodiedToolDispatchNode.execute(
    {
      toolCalls: [
        { id: 'c-photo', type: 'function', function: { name: 'sense_environment', arguments: JSON.stringify({ capture_photo: true }) } },
        { id: 'c-stop', type: 'function', function: { name: 'move_body', arguments: JSON.stringify({ mode: 'stop' }) } },
        { id: 'c-walk', type: 'function', function: { name: 'move_body', arguments: JSON.stringify({ mode: 'walk', meters: 0.5 }) } },
        { id: 'c-face', type: 'function', function: { name: 'control_posture_or_expression', arguments: JSON.stringify({ kind: 'face_expression', expression: 'happy' }) } },
        { id: 'c-pose', type: 'function', function: { name: 'control_posture_or_expression', arguments: JSON.stringify({ kind: 'posture', description: 'sit' }) } },
      ],
      observation: fullObs,
      sessionId: 'fixture-body',
      origin: 'human',
    },
    { username: 'h3-user', graphExecution: makeExec(dispatchesDisabled) } as any,
    {},
  )
  assert.equal(dispatchesDisabled.length, 0, 'bridgeEnabled=false must not dispatch any physical tool call')
  for (const item of loopDisabled.dispatchState.pendingItems) {
    assert.equal(item.kind, 'immediate')
    assert.equal(item.immediateResult?.reason, 'environment_bridge_disabled')
  }

  // 2. Missing capabilities reject without dispatching
  setEnvironmentBridgeEnabled(true)
  const noCapObs = { ...fullObs, capabilities: { actions: [], visual: false, movement: false } }
  const dispatchesNoCap: any[] = []
  const noCapRes = await embodiedToolDispatchNode.execute(
    {
      toolCalls: [
        { id: 'nc-photo', type: 'function', function: { name: 'sense_environment', arguments: JSON.stringify({ capture_photo: true }) } },
        { id: 'nc-stop', type: 'function', function: { name: 'move_body', arguments: JSON.stringify({ mode: 'stop' }) } },
        { id: 'nc-face', type: 'function', function: { name: 'control_posture_or_expression', arguments: JSON.stringify({ kind: 'face_expression', expression: 'happy' }) } },
        { id: 'nc-pose', type: 'function', function: { name: 'control_posture_or_expression', arguments: JSON.stringify({ kind: 'posture', description: 'sit' }) } },
      ],
      observation: noCapObs,
      sessionId: 'fixture-body',
      origin: 'human',
    },
    { username: 'h3-user', graphExecution: makeExec(dispatchesNoCap) } as any,
    {},
  )
  assert.equal(dispatchesNoCap.length, 0)
  for (const item of noCapRes.dispatchState.pendingItems) {
    assert.equal(item.immediateResult?.reason, 'capability_unavailable')
  }

  // 3. M10: capture_photo clears pendingCaptureActionIds and returns missing_frame error when observation_received has no valid frame
  const capDispatches: any[] = []
  const capDispatch = await embodiedToolDispatchNode.execute(
    {
      initialMessages: [{ role: 'system', content: 'sys' }, { role: 'user', content: '{}' }],
      toolCalls: [{ id: 'c-miss', type: 'function', function: { name: 'sense_environment', arguments: JSON.stringify({ capture_photo: true }) } }],
      observation: fullObs,
      sessionId: 'fixture-body',
      origin: 'human',
    },
    { username: 'h3-user', graphExecution: makeExec(capDispatches) } as any,
    {},
  )
  const capActionId = capDispatch.dispatchState.pendingItems[0].actionId!
  assert.ok(capActionId)
  const waitMissExec = {
    ...makeExec([]),
    events: () => [
      { eventId: 'ev-fb', kind: 'physical_result', actionId: capActionId, payload: { feedback: { id: 'fb1', actionId: capActionId, type: 'completed', timestamp: new Date().toISOString() } } },
      { eventId: 'ev-obs', kind: 'observation_received', actionId: capActionId, payload: { environmentObservation: { ...fullObs, visual: undefined, visuals: [] } } },
    ],
    waitForEvent: () => { throw new Error('waitForEvent must not hang when correlated observation_received lacks a frame') },
  }
  const waitMissOut = await embodiedToolWaitNode.execute(
    { dispatchState: capDispatch.dispatchState },
    { username: 'h3-user', graphExecution: waitMissExec } as any,
    {},
  )
  const toolMsg = (waitMissOut.messages as any[]).find(m => m.role === 'tool')
  const parsedMiss = JSON.parse(toolMsg.content)
  assert.equal(parsedMiss.status, 'missing_frame')
  assert.match(String(parsedMiss.error ?? ''), /valid JPEG frame/i)

  // 4. H3: 1-shot active_task failing via identificationError (without latestFeedback) commits failed, never completed
  const failedActiveTaskState = {
    stepIndex: 0,
    evidence: [],
    done: true,
    objectiveComplete: false,
    identificationError: 'Lateral Crab motion is unsupported on this body',
  }
  const oneShotActiveWait = await embodiedToolWaitNode.execute(
    {
      dispatchState: {
        messages: [],
        callHistory: {},
        lastFrameId: null,
        stepCount: 1,
        sessionId: 'fixture-body',
        origin: 'human',
        instruction: 'Sidestep left',
        supportsImages: false,
        responseMetadata: {},
        pendingItems: [{
          toolCallId: 'oneshot:program:crab',
          toolName: 'move_body',
          canonicalKey: 'one_shot_program:crab',
          args: {},
          kind: 'active_task',
          activeTaskProgram: { steps: [{ kind: 'action', action: { type: 'move', direction: 'left' } }] },
          activeTaskDecision: {
            outcome: 'act',
            objective: 'Sidestep left',
            completionCriteria: 'Done',
            reason: '1-shot move',
            objectiveComplete: false,
          },
          sessionId: 'fixture-body',
        }],
        terminal: { status: 'completed', summary: 'Completed 1-shot action.' },
        escalateToLoop: false,
        oneShotMode: true,
        oneShotTaskDecision: {
          outcome: 'act',
          objective: 'Sidestep left',
          completionCriteria: 'Done',
          reason: '1-shot move',
          objectiveComplete: false,
        },
      },
    },
    {
      username: 'h3-user',
      graphExecution: {
        ...makeExec([]),
        callGraph: async () => ({
          status: 'completed',
          nodes: new Map([
            ['wait', { definition: { type: 'environment_active_task_wait' }, status: 'completed', outputs: { state: failedActiveTaskState } }],
          ]),
        }),
      },
    } as any,
    {},
  )
  assert.equal(oneShotActiveWait.taskDecision.outcome, 'failed')
  assert.equal(oneShotActiveWait.taskDecision.objectiveComplete, false)
  assert.match(String(oneShotActiveWait.taskDecision.reason ?? ''), /Lateral Crab motion/i)

  // 5. M9: abortSignal.throwIfAborted() is honored at entry of embodiedToolDispatchNode & embodiedToolWaitNode
  const abortController = new AbortController()
  abortController.abort(new Error('turn aborted'))
  await assert.rejects(
    () => embodiedToolDispatchNode.execute({}, { username: 'h3-user', abortSignal: abortController.signal } as any, {}),
    /turn aborted/,
  )
  await assert.rejects(
    () => embodiedToolWaitNode.execute({ dispatchState: capDispatch.dispatchState }, { username: 'h3-user', abortSignal: abortController.signal } as any, {}),
    /turn aborted/,
  )
})

test('compactSpatialCuriosity and embodiedToolWaitNode wrap cumulative IMU yaw, compute relative unvisited_turns, and suppress shifting explore_sector top_affordance', async () => {
  const { compactSpatialCuriosity, wrapSignedYawDeg } = await import('../../environment-interface/tool-loop.js')
  const { embodiedToolWaitNode } = await import('./embodied-tool-wait.node.js')
  const { recordEnvironmentObservation, setEnvironmentBridgeEnabled } = await import('../../environment-interface/store.js')

  assert.equal(wrapSignedYawDeg(977), -103)
  assert.equal(wrapSignedYawDeg(359), -1)
  assert.equal(wrapSignedYawDeg(258), -102)
  assert.equal(wrapSignedYawDeg(180), 180)

  // 1. With unvisited sectors [1, 7] at heading 258° (sector 6, -102°), unvisited_turns reports exact relative angles
  //    and explore_sector is omitted from top_affordance while inspect_object is preserved:
  const curiosityWithUnvisited = compactSpatialCuriosity({
    headingDeg: 258,
    currentSector: 6,
    secondsStationary: 3.6,
    sectors: [
      { sector: 0, lastSeenSecAgo: 12 },
      { sector: 1, lastSeenSecAgo: null },
      { sector: 2, lastSeenSecAgo: 20, freeFloorMeters: 0.2 },
      { sector: 3, lastSeenSecAgo: 18 },
      { sector: 4, lastSeenSecAgo: 15 },
      { sector: 5, lastSeenSecAgo: 9 },
      { sector: 6, lastSeenSecAgo: 0 },
      { sector: 7, lastSeenSecAgo: null },
    ],
    affordances: [
      { id: 'explore:s1', kind: 'explore_sector', target: 'sector_1_45deg', sector: 1, bearingDeg: 45, noveltyScore: 0.9 },
      { id: 'inspect:mug', kind: 'inspect_object', target: 'mug', trackId: 'trk_mug', sector: 6, noveltyScore: 0.85 },
    ],
  })
  assert.ok(curiosityWithUnvisited)
  assert.equal(curiosityWithUnvisited.yaw_deg, -102)
  assert.deepEqual(curiosityWithUnvisited.unvisited, [1, 7])
  assert.deepEqual(curiosityWithUnvisited.unvisited_turns, [
    { sector: 7, turn_deg: 57 },
    { sector: 1, turn_deg: 147 },
  ])
  assert.equal((curiosityWithUnvisited.top_affordance as any)?.kind, 'inspect_object')
  assert.equal((curiosityWithUnvisited.top_affordance as any)?.id, undefined, 'top_affordance must omit internal inspect:... id')
  assert.equal((curiosityWithUnvisited.top_affordance as any)?.track_id, 'trk_mug')

  // 2. Once all 8 sectors have been visited (unvisited: []), explore_sector affordances are completely absent:
  const curiosityAllVisited = compactSpatialCuriosity({
    headingDeg: 258,
    currentSector: 6,
    secondsStationary: 0,
    sectors: Array.from({ length: 8 }, (_, idx) => ({ sector: idx, lastSeenSecAgo: 10, freeFloorMeters: 1.3 })),
    affordances: [
      { id: 'explore:s0', kind: 'explore_sector', target: 'sector_0_0deg', sector: 0, bearingDeg: 0, noveltyScore: 0.66 },
    ],
  })
  assert.ok(curiosityAllVisited)
  assert.deepEqual(curiosityAllVisited.unvisited, [])
  assert.equal(curiosityAllVisited.unvisited_turns, undefined)
  assert.equal(curiosityAllVisited.top_affordance, undefined)

  // 3. embodiedToolWaitNode wraps cumulative 977° locomotionMeasurement.yaw.degrees in visual_read deltas:
  setEnvironmentBridgeEnabled(true)
  recordEnvironmentObservation({
    environmentId: 'sim',
    adapter: 'ainekio-gateway',
    sessionId: 'yaw-wrap-sim',
    timestamp: '2026-12-03T19:47:00.450Z',
    capabilities: { actions: ['move', 'stop', 'captureImage'] },
    state: {
      adapterConnected: true,
      body: { authenticated: true, robotId: 'sim-v2' },
      locomotionMeasurement: {
        yaw: { available: true, degrees: 977 },
      },
    } as any,
  })
  const waitOut = await embodiedToolWaitNode.execute(
    {
      dispatchState: {
        messages: [],
        callHistory: {},
        lastFrameId: null,
        stepCount: 1,
        sessionId: 'yaw-wrap-sim',
        origin: 'autonomy',
        instruction: 'Full Auto curiosity wakeup',
        supportsImages: false,
        responseMetadata: {},
        pendingItems: [{
          toolCallId: 'tc-sense-wrap',
          toolName: 'sense_environment',
          canonicalKey: 'sense_environment:{"capture_photo":false}',
          args: { capture_photo: false },
          kind: 'visual_read',
          effectId: 'eff-sense-wrap',
          sessionId: 'yaw-wrap-sim',
        }],
        terminal: null,
        escalateToLoop: false,
      },
    },
    {
      username: 'h3-user',
      graphExecution: {
        executionId: 'exec-wrap',
        occurrenceId: 'occ-wrap',
        pendingEvents: () => [],
        task: () => null,
        recordTask: () => {},
        recordFrames: () => {},
        dispatch: () => ({ effectId: 'eff-unused' }),
        events: () => [{
          eventId: 'ev-wr-wrap',
          kind: 'work_result',
          payload: {
            effectId: 'eff-sense-wrap',
            result: { state: 'completed', result: {} },
          },
        }],
        waitForEvent: () => { throw new Error('unexpected wait') },
      } as any,
    } as any,
    {},
  )
  const senseDelta = JSON.parse((waitOut.messages as any[]).find(m => m.role === 'tool').content)
  assert.equal(senseDelta.yaw_deg, -103, 'Cumulative unwrapped IMU yaw (977°) must wrap into [-180, 180]')
})

test('sense_environment point-query inspection auto-marks matching uninspected SpatialCuriosity track, clears top_affordance, and omits raw vision_operations bloat', async () => {
  const { embodiedToolDispatchNode } = await import('./embodied-tool-dispatch.node.js')
  const { embodiedToolWaitNode } = await import('./embodied-tool-wait.node.js')
  const {
    recordEnvironmentObservation,
    setEnvironmentBridgeEnabled,
    subscribeEnvironmentActions,
  } = await import('../../environment-interface/store.js')

  const sessionId = 'sim-sense-auto-mark-1'
  setEnvironmentBridgeEnabled(true)
  const unsubscribe = subscribeEnvironmentActions(sessionId, () => {})
  try {
    const nowIso = new Date().toISOString()
    const expiresIso = new Date(Date.now() + 20_000).toISOString()
    const obsWithClock: any = {
      environmentId: 'sim',
      adapter: 'ainekio-gateway',
      sessionId,
      timestamp: nowIso,
      capabilities: { actions: ['move', 'stop', 'captureImage'], visual: true },
      state: {
        adapterConnected: true,
        body: {
          authenticated: true,
          cameraReady: true,
          robotId: 'ainekio-v2-sim',
        },
        activeMovementUpdates: { gatewayInstance: 'fce62945' },
        gateway: {
          robots: {
            'ainekio-v2-sim': { epoch: 1, connection_state: 'online' },
          },
        },
        perception: {
          version: 1,
          gatewayInstance: 'fce62945',
          robotId: 'ainekio-v2-sim',
          epoch: 1,
          frameCounter: 101,
          timeBasis: 'gateway_receipt',
          observedAt: nowIso,
          expiresAt: expiresIso,
          backend: 'rtdetrv2',
          model: 'rtdetr_v2_r18vd',
          summary: 'clock (0.72)',
          uncertainties: [],
          objects: [
            {
              label: 'clock',
              score: 0.72,
              trackId: '27016f:4',
              box: { x: 0.48, y: 0.64, width: 0.09, height: 0.12 },
            },
          ],
        },
        spatialCuriosity: {
          headingDeg: 1.2,
          currentSector: 0,
          secondsStationary: 4.1,
          sectors: [
            { sector: 0, lastSeenSecAgo: 0.4, freeFloorMeters: 1.12, objects: ['clock'] },
            { sector: 1, lastSeenSecAgo: null },
            { sector: 2, lastSeenSecAgo: null },
            { sector: 3, lastSeenSecAgo: null },
            { sector: 4, lastSeenSecAgo: null },
            { sector: 5, lastSeenSecAgo: null },
            { sector: 6, lastSeenSecAgo: null },
            { sector: 7, lastSeenSecAgo: null },
          ],
          trackedObjects: [
            {
              trackId: '27016f:4',
              label: 'clock',
              sector: 0,
              inspected: false,
              lastSeenSecAgo: 0.4,
              bearingDeg: 20.2,
              relativeBearingDeg: 21,
              rangeMeters: 7.2,
            },
          ],
          affordances: [
            {
              id: 'inspect:27016f:4',
              kind: 'inspect_object',
              target: 'clock',
              trackId: '27016f:4',
              sector: 0,
              inspected: false,
              bearingDeg: 20.2,
              relativeBearingDeg: 21,
              rangeMeters: 7.2,
              clearanceMeters: 1.12,
              noveltyScore: 0.85,
            },
          ],
          blockedSectors: [],
          openSectors: [{ sector: 0, observed: true, freeFloorMeters: 1.12 }],
        },
      },
    }
    recordEnvironmentObservation(obsWithClock)

    const dispatches: any[] = []
    const fakeExec: any = {
      executionId: 'exec-auto-mark-1',
      occurrenceId: 'occ-auto-mark-1',
      task: () => null,
      recordTask: () => {},
      recordFrames: () => {},
      frame: () => null,
      dispatch: (intent: any) => {
        const effectId = `eff_am_${dispatches.length + 1}`
        dispatches.push({ effectId, ...intent })
        return { effectId }
      },
    }

    const disp = await embodiedToolDispatchNode.execute(
      {
        initialMessages: [
          { role: 'system', content: 'Role: embodied_tool_loop_specialist' },
          { role: 'user', content: '{}' },
        ],
        toolCalls: [{
          id: 'call_clock_1',
          type: 'function',
          function: {
            name: 'sense_environment',
            arguments: JSON.stringify({
              capture_photo: true,
              points: [{ label: 'clock', point: [534, 701] }],
            }),
          },
        }],
        supportsImages: false,
        sessionId,
        observation: obsWithClock,
        origin: 'autonomy',
      },
      { username: 'h3-user', sessionId, graphExecution: fakeExec } as any,
      {},
    )

    const markDispatch = dispatches.find(d => d.payload?.input?.vision?.operation === 'markInspected')
    assert.ok(markDispatch, 'sense_environment point query on uninspected track must dispatch markInspected')
    assert.deepEqual(markDispatch.payload.input.vision.trackIds, ['27016f:4'])
    assert.equal(markDispatch.payload.executionScope, undefined, 'markInspected must run in invocation scope so embodiedToolWaitNode awaits its receipt')

    const captureDispatch = dispatches.find(d => d.actionId)
    assert.ok(captureDispatch, 'capture_photo must dispatch captureImage command')

    const validTinyJpeg = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA='
    const waitExec: any = {
      ...fakeExec,
      pendingEvents: () => [],
      waitForEvent: () => { throw new Error('unexpected wait') },
      events: () => [
        ...dispatches
          .filter(d => !d.actionId)
          .map(d => {
            const op = d.payload?.input?.vision?.operation
            if (op === 'markInspected') {
              return {
                eventId: `ev_${d.effectId}`,
                kind: 'work_result',
                payload: {
                  effectId: d.effectId,
                  result: {
                    state: 'completed',
                    result: {
                      vision: {
                        operation: 'markInspected',
                        markedTrackIds: ['27016f:4'],
                      },
                    },
                  },
                },
              }
            }
            if (op === 'depthDemand') {
              return {
                eventId: `ev_${d.effectId}`,
                kind: 'work_result',
                payload: {
                  effectId: d.effectId,
                  result: {
                    state: 'completed',
                    result: {
                      vision: {
                        operation: 'depthDemand',
                        enabled: true,
                        locomotionMeasurement: {
                          position: {
                            depthSpatial: {
                              available: true,
                              centerMetres: 1.12,
                              rows: 7,
                              columns: 8,
                              values: Array.from({ length: 56 }, () => 1.12),
                              valid: Array.from({ length: 56 }, () => true),
                            },
                            joint_feedback: Array.from({ length: 12 }, (_, idx) => ({ id: idx + 1, raw_adc: 2048 })),
                          },
                        },
                      },
                    },
                  },
                },
              }
            }
            if (op === 'pointRanges') {
              return {
                eventId: `ev_${d.effectId}`,
                kind: 'work_result',
                payload: {
                  effectId: d.effectId,
                  result: {
                    state: 'completed',
                    result: {
                      vision: {
                        operation: 'pointRanges',
                        points: [{
                          label: 'clock',
                          point: [534, 701],
                          available: true,
                          range_m: 7.21,
                          bearing_deg: -2.1,
                          frame_id: 'ainekio-camera-fce62945-ainekio-v2-sim-1-102',
                        }],
                      },
                    },
                  },
                },
              }
            }
            return {
              eventId: `ev_${d.effectId}`,
              kind: 'work_result',
              payload: { effectId: d.effectId, result: { state: 'completed', result: {} } },
            }
          }),
        {
          eventId: 'ev_obs_cap',
          kind: 'observation_received',
          actionId: captureDispatch.actionId,
          payload: {
            environmentObservation: {
              ...obsWithClock,
              visual: {
                id: 'ainekio-camera-fce62945-ainekio-v2-sim-1-102',
                timestamp: nowIso,
                mimeType: 'image/jpeg',
                dataUrl: validTinyJpeg,
                metadata: { actionId: captureDispatch.actionId },
              },
            },
          },
        },
        {
          eventId: 'ev_fb_cap',
          kind: 'physical_result',
          actionId: captureDispatch.actionId,
          payload: {
            feedback: {
              actionId: captureDispatch.actionId,
              type: 'completed',
              timestamp: nowIso,
            },
          },
        },
      ],
    }

    const waited = await embodiedToolWaitNode.execute(
      { dispatchState: disp.dispatchState },
      { username: 'h3-user', sessionId, graphExecution: waitExec } as any,
      {},
    )
    const toolMsg = (waited.messages as any[]).find(m => m.role === 'tool' && m.tool_call_id === 'call_clock_1')
    assert.ok(toolMsg)
    const delta = JSON.parse(toolMsg.content)
    assert.equal(delta.vision_operations, undefined, '8.5 KB depthDemand/locomotionMeasurement must never leak into role: tool')
    assert.equal(delta.depth_clearance_m, 1.12)
    assert.deepEqual(delta.inspected, ['27016f:4'])
    assert.equal(delta.projected_points?.[0]?.range_m, 7.21)
    assert.equal(delta.curiosity?.top_affordance, undefined, 'Inspected track must immediately clear from curiosity.top_affordance')
    assert.equal(delta.curiosity?.uninspected_objects, undefined, 'Inspected track must immediately clear from curiosity.uninspected_objects')
  } finally {
    unsubscribe()
  }
})
