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
const { nodeExecutors } = await import('../index.js')
const realTts = nodeExecutors.get('tts')!
nodeExecutors.set('tts', async () => ({ spoken: false }))
const { createUser } = await import('../../users.js')
const { runDurableGraph, withGraphWork } = await import('../../durable-execution/runtime.js')
const { validateSvelteFlowGraph, DEFAULT_GRAPH_SCHEDULER } = await import('../../cognitive-graph-schema.js')
const { getQueueManager } = await import('../../queue/unified-queue-manager.js')
const { ExecutionEngine } = await import('../../queue/execution-engine.js')
const { openExecutionStore } = await import('../../durable-execution/storage.js')
const { deliverDurableWorkReceipt } = await import('../../durable-execution/work-results.js')
const { loadBufferForUser } = await import('../../conversation-buffer.js')
const { withUserContext } = await import('../../context.js')
const manager = getQueueManager()
const engine = new ExecutionEngine({}, manager)
after(() => { eventBus.disconnect(); fs.rmSync(root, { recursive: true, force: true }) })

for (const fail of [false, true]) {
  test(`independent tool workflow returns ${fail ? 'failure' : 'success'} after its parent finishes without another user turn`, async () => {
    failed = fail
    calls = 0
    modelInputs.length = 0
    const username = `tool-fixture-${fail}`
    createUser(username, 'fixture-password', 'standard')
    await withUserContext({ username, userId: username, role: 'standard' }, async () => {
      const graph = validateSvelteFlowGraph({ name: 'Tool admission fixture', version: '1.0', format: 'svelte-flow',
        scheduler: DEFAULT_GRAPH_SCHEDULER,
        nodes: [
          { id: 'request', type: 'inputNode', position: { x: 0, y: 0 }, data: { nodeType: 'text_input', properties: { message: 'Inspect the requested file.' } } },
          { id: 'evidence', type: 'inputNode', position: { x: 0, y: 0 }, data: { nodeType: 'text_input', properties: { message: JSON.stringify({ marker: 'selected-context', currentInstruction: 'Inspect the requested file.' }) } } },
          { id: 'json', type: 'utilityNode', position: { x: 0, y: 0 }, data: { nodeType: 'json_parser', properties: {} } },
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
  createUser(username, 'fixture-password', 'standard')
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
    await withUserContext({ username, userId: username, role: 'standard' }, async () => {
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
    await withUserContext({ username, userId: username, role: 'standard' }, async () => {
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
    createUser(username, 'fixture-password', 'standard')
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
      await withUserContext({ username, userId: username, role: 'standard' }, async () => {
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
