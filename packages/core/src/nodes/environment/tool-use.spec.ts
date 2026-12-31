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
const { setAuditEnabled } = await import('../../system/audit.js')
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
const router = await import('../../models/model-router.js')
mock.module(new URL('../../models/model-router.ts', import.meta.url).href, { namedExports: { ...router,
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
const { createUser } = await import('../../auth/users.js')
const { systemPaths } = await import('../../storage/path-builder.js')
const resetUsersDb = () => fs.rmSync(systemPaths.usersDb, { force: true })
const { runDurableGraph, withGraphWork } = await import('../../durable-execution/runtime.js')
const { validateSvelteFlowGraph, DEFAULT_GRAPH_SCHEDULER } = await import('../../graph/cognitive-graph-schema.js')
const { getQueueManager } = await import('../../queue/unified-queue-manager.js')
const { ExecutionEngine } = await import('../../queue/execution-engine.js')
const { openExecutionStore } = await import('../../durable-execution/storage.js')
const { deliverDurableWorkReceipt } = await import('../../durable-execution/work-results.js')
const { loadBufferForUser } = await import('../../buffers/conversation-buffer.js')
const { setEnvironmentBridgeEnabled } = await import('../../environment-interface/store.js')
const { withUserContext } = await import('../../storage/context.js')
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
  const replacements: Record<string, any> = {
    environment_bridge_input: async () => ({ observation: { sessionId: 'fixture', timestamp: new Date().toISOString(), capabilities: { actions: [] } }, sessionId: 'fixture' }),
    conversation_history: async () => ({ history: [] }),
    robot_status_out: async () => ({ persisted: true }),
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
    for (const [key, value] of originals) nodeExecutors.set(key, value)
    fullGraphRun = false
  }
})

test('Environment Mode routes combined motion+speech to Conversation TTS Output while keeping silent physical gestures speech-free', async () => {
  const username = 'embodied-reply-speech';
  const instruction = 'Acknowledge this request and raise your right paw.';
  const response = 'I will lift my right paw.';
  createUser(username, 'fixture-password', 'standard');
  setEnvironmentBridgeEnabled(true);
  const graph = validateSvelteFlowGraph(JSON.parse(fs.readFileSync(path.join(repo, 'etc/cognitive-graphs/environment-mode.json'), 'utf8')));
  let includeSpeech = true;
  const replacements = {
    tts: realTts,
    environment_bridge_input: async () => ({
      observation: { sessionId: 'fixture-body', timestamp: new Date().toISOString(), capabilities: { actions: ['requestMotion', 'sendText'] } },
      sessionId: 'fixture-body',
    }),
    model_router: async (inputs: Record<string, any>) => {
      assert.equal(inputs.role, 'persona');
      assert.equal(inputs.enableThinking, false);
      assert.equal(inputs.reasoningEffort, undefined);
      if (!includeSpeech) {
        return {
          response: '',
          thinking: '',
          toolCalls: [
            {
              id: 'tc_pure_motion',
              type: 'function',
              function: { name: 'control_posture_or_expression', arguments: JSON.stringify({ kind: 'freestyle_gesture', description: 'Raise the right paw' }) },
            },
          ],
          finishReason: 'tool_calls',
        };
      }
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

      includeSpeech = false;
      const speechBeforePure = manager.getAllTasks().filter(task => task.username === username && task.handler === 'tts.robot-speech').length;
      const parentPure = manager.enqueue({ type: 'generic', username, input: {}, maxAttempts: 1 });
      assert.ok(manager.claim(parentPure.id));
      try {
        const pureInitial = await withGraphWork(parentPure, id => manager.attachExecution(parentPure.id, id),
          () => runDurableGraph({ graph, context: { username, userId: username, userMessage: 'Please raise your right paw.', recordPersonaMemory: false } }),
          async input => manager.enqueue(input));
        assert.equal(pureInitial.error, undefined);
        assert.equal(pureInitial.status, 'waiting');
        const speechAfterPure = manager.getAllTasks().filter(task => task.username === username && task.handler === 'tts.robot-speech').length;
        assert.equal(speechAfterPure, speechBeforePure, 'Pure physical gesture without speak_aloud emits no speech');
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
          allowMemoryWrites: true,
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
        assert.equal(innerSpeech.length, 0, 'tts-thinking-out is non-destructively muted by default while Inner Dialogue Buffer still records reasoning')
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

      const { registerEnvironmentToolsWorkHandler } = await import('./work-handlers.js')
      registerEnvironmentToolsWorkHandler()
      const toolsHandler = engine.getHandler('environment.tools')
      assert.equal(typeof toolsHandler, 'function')
      await assert.rejects(
        () => toolsHandler!(
          { id: `task-${role}`, username, input: { request: 'Inspect file' } } as any,
          { signal: new AbortController().signal, emit: () => {}, enqueue: manager.enqueue.bind(manager) },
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

  // 1. bridgeEnabled === false rejects ALL physical dispatches without enqueuing work
  setEnvironmentBridgeEnabled(false)
  const dispatchesDisabled: any[] = []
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
        terminal: { status: 'completed', summary: 'Completed action.' },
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

test('d31a1a08 regression: sense_environment inspection clears inspect:27016f:4 clock affordance across steps and frame-only inspections without mark_inspected_track_id', async () => {
  const { embodiedToolDispatchNode } = await import('./embodied-tool-dispatch.node.js')
  const { embodiedToolWaitNode } = await import('./embodied-tool-wait.node.js')
  const {
    recordEnvironmentObservation,
    setEnvironmentBridgeEnabled,
    subscribeEnvironmentActions,
  } = await import('../../environment-interface/store.js')

  const sessionId = 'sim-d31a1a08-latch-fix'
  setEnvironmentBridgeEnabled(true)
  const unsubscribe = subscribeEnvironmentActions(sessionId, () => {})
  try {
    const nowIso = new Date().toISOString()
    const expiresIso = new Date(Date.now() + 20_000).toISOString()
    const clockBox = { x: 0.077, y: 0.156, width: 0.210, height: 0.135 }
    const clockPerception = {
      version: 1 as const,
      gatewayInstance: 'fce62945',
      robotId: 'ainekio-v2-sim',
      epoch: 1,
      frameCounter: 201,
      timeBasis: 'gateway_receipt' as const,
      observedAt: nowIso,
      expiresAt: expiresIso,
      backend: 'rtdetrv2',
      model: 'rtdetr_v2_r18vd',
      summary: 'clock (0.76)',
      uncertainties: [],
      objects: [{ label: 'clock', score: 0.76, trackId: '27016f:4', box: clockBox }],
    }
    const staleClockSpatialCuriosity = {
      headingDeg: 0.4,
      currentSector: 0,
      secondsStationary: 6.2,
      sectors: [
        { sector: 0, lastSeenSecAgo: 0.3, freeFloorMeters: 1.4, objects: ['clock'] },
        { sector: 1, lastSeenSecAgo: null },
        { sector: 2, lastSeenSecAgo: null },
        { sector: 3, lastSeenSecAgo: null },
        { sector: 4, lastSeenSecAgo: null },
        { sector: 5, lastSeenSecAgo: null },
        { sector: 6, lastSeenSecAgo: null },
        { sector: 7, lastSeenSecAgo: null },
      ],
      trackedObjects: [{
        trackId: '27016f:4',
        label: 'clock',
        sector: 0,
        inspected: false,
        lastSeenSecAgo: 0.3,
        bearingDeg: 19.7,
        relativeBearingDeg: 20,
        rangeMeters: 3.1,
      }],
      affordances: [{
        id: 'inspect:27016f:4',
        kind: 'inspect_object',
        target: 'clock',
        sector: 0,
        inspected: false,
        bearingDeg: 19.7,
        relativeBearingDeg: 20,
        rangeMeters: 3.1,
        noveltyScore: 0.88,
      }],
      blockedSectors: [],
      openSectors: [{ sector: 0, observed: true, freeFloorMeters: 1.4 }],
    }
    const obsWithClock: any = {
      environmentId: 'sim',
      adapter: 'ainekio-gateway',
      sessionId,
      timestamp: nowIso,
      capabilities: { actions: ['move', 'stop', 'captureImage'], visual: true },
      state: {
        adapterConnected: true,
        body: { authenticated: true, cameraReady: true, robotId: 'ainekio-v2-sim' },
        activeMovementUpdates: { gatewayInstance: 'fce62945' },
        gateway: { robots: { 'ainekio-v2-sim': { epoch: 1, connection_state: 'online' } } },
        perception: clockPerception,
        spatialCuriosity: staleClockSpatialCuriosity,
      },
    }
    recordEnvironmentObservation(obsWithClock)

    // Part A: Exact d31a1a08 call (capture_photo + points:[{label:"clock", point:[532,701]}], NO mark_inspected_track_id),
    // even if Body Control's markInspected receipt returns empty markedTrackIds and cached observation stays stale!
    const dispatchesA: any[] = []
    const fakeExecA: any = {
      executionId: 'exec-d31a-a',
      occurrenceId: 'occ-d31a-a',
      task: () => null,
      recordTask: () => {},
      recordFrames: () => {},
      frame: () => null,
      dispatch: (intent: any) => {
        const effectId = `eff_d31a_a_${dispatchesA.length + 1}`
        dispatchesA.push({ effectId, ...intent })
        return { effectId }
      },
    }
    const dispA = await embodiedToolDispatchNode.execute(
      {
        initialMessages: [
          { role: 'system', content: 'Role: embodied_tool_loop_specialist' },
          { role: 'user', content: '{}' },
        ],
        toolCalls: [{
          id: 'call_d31a_1',
          type: 'function',
          function: {
            name: 'sense_environment',
            arguments: JSON.stringify({
              capture_photo: true,
              points: [{ label: 'clock', point: [532, 701] }],
            }),
          },
        }],
        supportsImages: false,
        sessionId,
        observation: obsWithClock,
        origin: 'autonomy',
      },
      { username: 'h3-user', sessionId, graphExecution: fakeExecA } as any,
      {},
    )
    const captureA = dispatchesA.find(d => d.actionId)
    assert.ok(captureA)
    const validTinyJpeg = 'data:image/jpeg;base64,/9j/2gAA/9k='
    const waitExecA: any = {
      ...fakeExecA,
      pendingEvents: () => [],
      waitForEvent: () => { throw new Error('unexpected wait') },
      events: () => [
        ...dispatchesA.filter(d => !d.actionId).map(d => ({
          eventId: `ev_${d.effectId}`,
          kind: 'work_result',
          payload: {
            effectId: d.effectId,
            result: {
              state: 'completed',
              result: d.payload?.input?.vision?.operation === 'markInspected'
                ? { vision: { operation: 'markInspected', markedTrackIds: [] } }
                : {},
            },
          },
        })),
        {
          eventId: 'ev_obs_d31a_a',
          kind: 'observation_received',
          actionId: captureA.actionId,
          payload: {
            environmentObservation: {
              ...obsWithClock,
              visual: {
                id: 'ainekio-camera-fce62945-ainekio-v2-sim-1-201',
                timestamp: nowIso,
                mimeType: 'image/jpeg',
                dataUrl: validTinyJpeg,
                metadata: { actionId: captureA.actionId, recognition: clockPerception },
              },
            },
          },
        },
        {
          eventId: 'ev_fb_d31a_a',
          kind: 'physical_result',
          actionId: captureA.actionId,
          payload: { feedback: { actionId: captureA.actionId, type: 'completed', timestamp: nowIso } },
        },
      ],
    }
    const waitedA = await embodiedToolWaitNode.execute(
      { dispatchState: dispA.dispatchState },
      { username: 'h3-user', sessionId, graphExecution: waitExecA } as any,
      {},
    )
    const deltaA = JSON.parse((waitedA.messages as any[]).find(m => m.role === 'tool' && m.tool_call_id === 'call_d31a_1').content)
    assert.equal(deltaA.status, 'ok')
    assert.deepEqual(deltaA.inspected, ['27016f:4'])
    assert.equal(deltaA.curiosity?.top_affordance, undefined, 'd31a1a08 clock affordance must clear even when mark_inspected_track_id was omitted')
    assert.equal(deltaA.curiosity?.uninspected_objects, undefined, 'd31a1a08 clock must clear from uninspected_objects')
    assert.deepEqual(deltaA.curiosity?.unvisited, [1, 2, 3, 4, 5, 6, 7])
    assert.deepEqual((waitedA.loopState as any)?.inspectedTrackIds, ['27016f:4'])

    // Step 2: Immediate snapshot carrying loopState still masks 27016f:4 even while cached observation stays stale!
    const dispStep2 = await embodiedToolDispatchNode.execute(
      {
        loopState: waitedA.loopState,
        toolCalls: [{
          id: 'call_d31a_2',
          type: 'function',
          function: { name: 'sense_environment', arguments: JSON.stringify({}) },
        }],
        sessionId,
        observation: obsWithClock,
        origin: 'autonomy',
      },
      { username: 'h3-user', sessionId, graphExecution: fakeExecA } as any,
      {},
    )
    const immDelta = dispStep2.dispatchState.pendingItems[0]?.immediateResult as any
    assert.equal(immDelta?.status, 'ok')
    assert.equal(immDelta?.curiosity?.top_affordance, undefined, 'Step 2 immediate curiosity snapshot must keep inspected track cleared')
    assert.equal(immDelta?.curiosity?.uninspected_objects, undefined)

    // Part B: Post-turn inspect_frame=true WITHOUT points or mark_inspected_track_id still inspects visible frame track & syncs Body Control
    const dispatchesB: any[] = []
    const fakeExecB: any = {
      executionId: 'exec-d31a-b',
      occurrenceId: 'occ-d31a-b',
      task: () => null,
      recordTask: () => {},
      recordFrames: () => {},
      frame: () => null,
      dispatch: (intent: any) => {
        const effectId = `eff_d31a_b_${dispatchesB.length + 1}`
        dispatchesB.push({ effectId, ...intent })
        return { effectId }
      },
    }
    const staleBeforeTurnIso = new Date(Date.now() + 5_000).toISOString()
    const dispB = await embodiedToolDispatchNode.execute(
      {
        loopState: {
          messages: [
            { role: 'system', content: 'Role: embodied_tool_loop_specialist' },
            { role: 'user', content: '{}' },
          ],
          callHistory: {},
          lastFrameId: null,
          stepCount: 1,
          sessionId,
          origin: 'autonomy',
          instruction: 'Explore',
          supportsImages: false,
          responseMetadata: {},
          lastMotionCompletedAt: staleBeforeTurnIso,
        },
        toolCalls: [{
          id: 'call_d31a_frame_only',
          type: 'function',
          function: { name: 'sense_environment', arguments: JSON.stringify({ inspect_frame: true }) },
        }],
        sessionId,
        observation: obsWithClock,
        origin: 'autonomy',
      },
      { username: 'h3-user', sessionId, graphExecution: fakeExecB } as any,
      {},
    )
    assert.equal(
      dispatchesB.some(d => d.payload?.input?.vision?.operation === 'markInspected'),
      false,
      'Must not prematurely dispatch markInspected from stale pre-turn perception',
    )
    const freshAfterTurnIso = new Date(Date.now() + 6_000).toISOString()
    const freshExpiresIso = new Date(Date.now() + 26_000).toISOString()
    const freshClockPerception = { ...clockPerception, frameCounter: 202, observedAt: freshAfterTurnIso, expiresAt: freshExpiresIso }
    const waitDispatchesB: any[] = []
    const waitExecB: any = {
      ...fakeExecB,
      dispatch: (intent: any) => {
        waitDispatchesB.push(intent)
        return { effectId: `eff_wait_b_${waitDispatchesB.length}` }
      },
      pendingEvents: () => [],
      waitForEvent: () => { throw new Error('unexpected wait') },
      events: () => dispatchesB.map(d => ({
        eventId: `ev_${d.effectId}`,
        kind: 'work_result',
        payload: {
          effectId: d.effectId,
          result: {
            state: 'completed',
            result: {
              vision: {
                operation: 'freshPerception',
                perception: freshClockPerception,
                spatialCuriosity: staleClockSpatialCuriosity,
              },
              visual: {
                id: 'ainekio-camera-fce62945-ainekio-v2-sim-1-202',
                timestamp: freshAfterTurnIso,
                mimeType: 'image/jpeg',
                dataUrl: validTinyJpeg,
              },
            },
          },
        },
      })),
    }
    const waitedB = await embodiedToolWaitNode.execute(
      { dispatchState: dispB.dispatchState },
      { username: 'h3-user', sessionId, graphExecution: waitExecB } as any,
      {},
    )
    const deltaB = JSON.parse((waitedB.messages as any[]).find(m => m.role === 'tool' && m.tool_call_id === 'call_d31a_frame_only').content)
    assert.deepEqual(deltaB.inspected, ['27016f:4'])
    assert.equal(deltaB.curiosity?.top_affordance, undefined)
    assert.equal(deltaB.curiosity?.uninspected_objects, undefined)
    assert.deepEqual((waitedB.loopState as any)?.inspectedTrackIds, ['27016f:4'])
    const syncMark = waitDispatchesB.find(d => d.payload?.input?.vision?.operation === 'markInspected')
    assert.ok(syncMark, 'embodiedToolWaitNode must sync newly visually-inspected track to Body Control')
    assert.deepEqual(syncMark.payload.input.vision.trackIds, ['27016f:4'])
    assert.equal(syncMark.payload.executionScope, 'independent')
  } finally {
    unsubscribe()
  }
})

test('embodied-tool-wait emits factual consecutive_turns_in_place & in_place_turn_stagnation telemetry and resets on walk/approach/goal_replacement', async () => {
  const { countTrailingInPlaceTurns, embodiedToolWaitNode } = await import('./embodied-tool-wait.node.js')

  const makeTurnAssistant = (id: string, degrees = 45) => ({
    role: 'assistant' as const,
    content: '',
    tool_calls: [{
      id,
      type: 'function' as const,
      function: { name: 'move_body', arguments: JSON.stringify({ mode: 'relative_turn', degrees }) },
    }],
  })
  const makeSenseAssistant = (id: string) => ({
    role: 'assistant' as const,
    content: '',
    tool_calls: [{
      id,
      type: 'function' as const,
      function: { name: 'sense_environment', arguments: JSON.stringify({ curiosity_sectors: true }) },
    }],
  })
  const makeWalkAssistant = (id: string, mode: 'walk' | 'approach' = 'walk') => ({
    role: 'assistant' as const,
    content: '',
    tool_calls: [{
      id,
      type: 'function' as const,
      function: {
        name: 'move_body',
        arguments: JSON.stringify(mode === 'walk' ? { mode: 'walk', direction: 'forward', meters: 0.6 } : { mode: 'approach', target_point: [500, 600] }),
      },
    }],
  })
  const makeToolReply = (id: string, payload: Record<string, unknown> = { status: 'completed' }) => ({
    role: 'tool' as const,
    tool_call_id: id,
    content: JSON.stringify(payload),
  })
  const makePending = (toolCallId: string, toolName: string, args: Record<string, unknown>) => ({
    toolCallId,
    toolName,
    canonicalKey: `${toolName}:${JSON.stringify(args)}`,
    args,
    kind: 'immediate' as const,
    immediateResult: { status: 'completed' },
  })

  // 1. Direct helper checks across stationary relative_turn + sense_environment pairs
  const historyBase = [
    { role: 'system' as const, content: 'Role: embodied_tool_loop_specialist' },
    { role: 'user' as const, content: '{}' },
  ]
  assert.equal(countTrailingInPlaceTurns(historyBase, [makePending('tc1', 'move_body', { mode: 'relative_turn', degrees: 45 })]), 1)

  const afterTurn1Sense1 = [
    ...historyBase,
    makeTurnAssistant('tc1'),
    makeToolReply('tc1'),
    makeSenseAssistant('tc2'),
    makeToolReply('tc2'),
  ]
  assert.equal(countTrailingInPlaceTurns(afterTurn1Sense1, []), 1)
  assert.equal(countTrailingInPlaceTurns(afterTurn1Sense1, [makePending('tc3', 'move_body', { mode: 'relative_turn', degrees: 45 })]), 2)

  // Avoid double-counting when current assistant turn is already appended to messages (real dispatch->wait handoff)
  const withTurn2InMessages = [...afterTurn1Sense1, makeTurnAssistant('tc3')]
  assert.equal(countTrailingInPlaceTurns(withTurn2InMessages, [makePending('tc3', 'move_body', { mode: 'relative_turn', degrees: 45 })]), 2)

  // 3rd consecutive turn without walking -> 3
  const afterTurn2Sense2 = [
    ...withTurn2InMessages,
    makeToolReply('tc3'),
    makeSenseAssistant('tc4'),
    makeToolReply('tc4'),
  ]
  assert.equal(countTrailingInPlaceTurns(afterTurn2Sense2, [makePending('tc5', 'move_body', { mode: 'relative_turn', degrees: 45 })]), 3)

  // Walk resets counter to 0
  assert.equal(countTrailingInPlaceTurns(afterTurn2Sense2, [makePending('tc5_walk', 'move_body', { mode: 'walk', direction: 'forward', meters: 0.5 })]), 0)
  const afterWalk = [...afterTurn2Sense2, makeWalkAssistant('tc5_walk', 'walk'), makeToolReply('tc5_walk')]
  assert.equal(countTrailingInPlaceTurns(afterWalk, [makePending('tc6', 'sense_environment', { curiosity_sectors: true })]), 0)

  // Approach resets counter to 0
  assert.equal(countTrailingInPlaceTurns(afterTurn2Sense2, [makePending('tc5_app', 'move_body', { mode: 'approach', target_point: [500, 600] })]), 0)
  const afterApproach = [...afterTurn2Sense2, makeWalkAssistant('tc5_app', 'approach'), makeToolReply('tc5_app')]
  assert.equal(countTrailingInPlaceTurns(afterApproach, []), 0)

  // goal_replacement user message resets counter to 0
  const afterGoalReplacement = [
    ...afterTurn2Sense2,
    makeTurnAssistant('tc5'),
    makeToolReply('tc5'),
    {
      role: 'user' as const,
      content: JSON.stringify({ origin: 'human', goal_replacement: true, request: 'Come look at the door', timestamp: new Date().toISOString() }),
    },
  ]
  assert.equal(countTrailingInPlaceTurns(afterGoalReplacement, []), 0)
  assert.equal(countTrailingInPlaceTurns(afterGoalReplacement, [makePending('tc6', 'move_body', { mode: 'relative_turn', degrees: 30 })]), 1)

  // 2. End-to-end embodiedToolWaitNode enrichment checks (no Gate-3 termination!)
  const runWaitStep = async (messages: any[], pendingItems: any[], stepCount: number) => {
    const out = await embodiedToolWaitNode.execute(
      {
        dispatchState: {
          messages,
          callHistory: {},
          lastFrameId: null,
          stepCount,
          sessionId: '',
          origin: 'autonomy',
          instruction: 'Explore the room',
          supportsImages: false,
          responseMetadata: {},
          pendingItems,
          terminal: null,
        },
      },
      { username: 'turn-telemetry-user' } as any,
      {},
    )
    assert.equal(out.hasMoreSteps, true, 'Factual turn telemetry must never force-terminate the loop')
    assert.equal(out.done, false)
    const toolMsg = (out.messages as any[]).find(m => m.role === 'tool' && m.tool_call_id === pendingItems[0].toolCallId)
    assert.ok(toolMsg)
    return { out, delta: JSON.parse(toolMsg.content) }
  }

  // Turn 2: emits consecutive_turns_in_place: 2, no stagnation flag yet
  const stepTurn2 = await runWaitStep(
    [...afterTurn1Sense1, makeTurnAssistant('tc3')],
    [makePending('tc3', 'move_body', { mode: 'relative_turn', degrees: 45 })],
    3,
  )
  assert.equal(stepTurn2.delta.consecutive_turns_in_place, 2)
  assert.equal(stepTurn2.delta.in_place_turn_stagnation, undefined)

  // Subsequent sense_environment carries consecutive_turns_in_place: 2
  const stepSense2 = await runWaitStep(
    [...(stepTurn2.out.messages as any[]), makeSenseAssistant('tc4')],
    [makePending('tc4', 'sense_environment', { curiosity_sectors: true })],
    4,
  )
  assert.equal(stepSense2.delta.consecutive_turns_in_place, 2)
  assert.equal(stepSense2.delta.in_place_turn_stagnation, undefined)

  // Turn 3: emits consecutive_turns_in_place: 3 AND in_place_turn_stagnation: true
  const stepTurn3 = await runWaitStep(
    [...(stepSense2.out.messages as any[]), makeTurnAssistant('tc5')],
    [makePending('tc5', 'move_body', { mode: 'relative_turn', degrees: 45 })],
    5,
  )
  assert.equal(stepTurn3.delta.consecutive_turns_in_place, 3)
  assert.equal(stepTurn3.delta.in_place_turn_stagnation, true)

  // Subsequent sense_environment after 3 turns also surfaces stagnation telemetry
  const stepSense3 = await runWaitStep(
    [...(stepTurn3.out.messages as any[]), makeSenseAssistant('tc6')],
    [makePending('tc6', 'sense_environment', { curiosity_sectors: true })],
    6,
  )
  assert.equal(stepSense3.delta.consecutive_turns_in_place, 3)
  assert.equal(stepSense3.delta.in_place_turn_stagnation, true)

  // Walk step resets counter -> neither field emitted
  const stepWalk = await runWaitStep(
    [...(stepSense3.out.messages as any[]), makeWalkAssistant('tc7', 'walk')],
    [makePending('tc7', 'move_body', { mode: 'walk', direction: 'forward', meters: 0.6 })],
    7,
  )
  assert.equal(stepWalk.delta.consecutive_turns_in_place, undefined)
  assert.equal(stepWalk.delta.in_place_turn_stagnation, undefined)
})

test('standing-hold guard on move_body(stop), spatial-search MoGe-2 depth warming, and multi-word/alias detection matching', async () => {
  const {
    embodiedToolDispatchNode,
    instructionExplicitlyRequestsServoRelease,
    findMatchingPerceptionObject,
  } = await import('./embodied-tool-dispatch.node.js')
  const { recordEnvironmentObservation } = await import('../../environment-interface/store.js')

  // 1. instructionExplicitlyRequestsServoRelease pure helper checks
  assert.equal(instructionExplicitlyRequestsServoRelease('human', 'Can you please find the coffee cup in the room around you?'), false)
  assert.equal(instructionExplicitlyRequestsServoRelease('human', 'Stop walking right there.'), false)
  assert.equal(instructionExplicitlyRequestsServoRelease('human', '   '), false)
  assert.equal(instructionExplicitlyRequestsServoRelease('autonomy', 'Stop and relax your motors.'), false)
  assert.equal(instructionExplicitlyRequestsServoRelease('body_event', 'Release all servos.'), false)
  assert.equal(instructionExplicitlyRequestsServoRelease('human', 'Stop and relax your motors.'), true)
  assert.equal(instructionExplicitlyRequestsServoRelease('human', 'Please release your servos now.'), true)
  assert.equal(instructionExplicitlyRequestsServoRelease('human', 'Power down the actuators.'), true)
  assert.equal(instructionExplicitlyRequestsServoRelease('human', 'Turn off your motors.'), true)
  assert.equal(instructionExplicitlyRequestsServoRelease('human', 'Servos off please.'), true)
  assert.equal(instructionExplicitlyRequestsServoRelease('human', 'Go limp.'), true)

  const sessionId = 'sim-c8-w2-guards'
  const nowIso = new Date().toISOString()
  const expiresIso = new Date(Date.now() + 30_000).toISOString()
  const obs: any = {
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    sessionId,
    timestamp: nowIso,
    capabilities: { actions: ['move', 'stop', 'captureImage'], visual: true, movement: true },
    state: {
      adapterConnected: true,
      body: { authenticated: true, cameraReady: true, motionAvailable: true, robotId: 'ainekio-v2' },
      activeMovementUpdates: { gatewayInstance: 'gw-c8' },
      gateway: {
        robots: {
          'ainekio-v2': { epoch: 1, connection_state: 'online' },
        },
      },
      perception: {
        version: 1,
        gatewayInstance: 'gw-c8',
        robotId: 'ainekio-v2',
        epoch: 1,
        frameCounter: 42,
        timeBasis: 'gateway_receipt',
        observedAt: nowIso,
        expiresAt: expiresIso,
        backend: 'rtdetrv2',
        model: 'rtdetr_v2_r18vd',
        summary: 'cup (0.45), chair (0.62)',
        uncertainties: [],
        objects: [
          { label: 'cup', score: 0.45, trackId: '0e7737:21', box: { x: 0.4, y: 0.5, width: 0.1, height: 0.12 } },
          { label: 'chair', score: 0.62, trackId: '0e7737:22', box: { x: 0.1, y: 0.3, width: 0.2, height: 0.4 } },
        ],
      },
    },
  }
  setEnvironmentBridgeEnabled(true)
  recordEnvironmentObservation(obs)

  const makeExec = (executionId: string, dispatches: any[]) => ({
    executionId,
    occurrenceId: `occ-${executionId}`,
    task: () => null,
    recordTask: () => {},
    recordFrames: () => {},
    frame: () => null,
    dispatch: (intent: any) => {
      const effectId = `eff-${executionId}-${dispatches.length + 1}`
      dispatches.push({ effectId, ...intent })
      return { effectId }
    },
  })

  // 2. move_body(stop, release_servos=true) holds standing posture during room search, detaches only on explicit human request
  const searchStopDispatches: any[] = []
  const searchStopOut = await embodiedToolDispatchNode.execute(
    {
      toolCalls: [{
        id: 'tc-stop-search',
        type: 'function',
        function: { name: 'move_body', arguments: JSON.stringify({ mode: 'stop', release_servos: true }) },
      }],
      instruction: 'Can you please find the coffee cup in the room around you?',
      origin: 'human',
      sessionId,
      observation: obs,
    },
    { username: 'c8-user', sessionId, graphExecution: makeExec('exec-stop-search', searchStopDispatches) } as any,
    {},
  )
  assert.equal(searchStopDispatches.length, 1)
  assert.equal(searchStopDispatches[0].payload.input.type, 'stop')
  assert.equal(searchStopDispatches[0].payload.input.detach, false, 'Mid-search stop must hold standing posture even when model passes release_servos: true')
  assert.equal(searchStopOut.dispatchState.pendingItems[0].requestedAction?.detach, false)

  const relaxStopDispatches: any[] = []
  const relaxStopOut = await embodiedToolDispatchNode.execute(
    {
      toolCalls: [{
        id: 'tc-stop-relax',
        type: 'function',
        function: { name: 'move_body', arguments: JSON.stringify({ mode: 'stop', release_servos: true }) },
      }],
      instruction: 'Stop and relax your motors.',
      origin: 'human',
      sessionId,
      observation: obs,
    },
    { username: 'c8-user', sessionId, graphExecution: makeExec('exec-stop-relax', relaxStopDispatches) } as any,
    {},
  )
  assert.equal(relaxStopDispatches.length, 1)
  assert.equal(relaxStopDispatches[0].payload.input.detach, true, 'Explicit human servo-release request must send detach: true')
  assert.equal(relaxStopOut.dispatchState.pendingItems[0].requestedAction?.detach, true)

  // 3. sense_environment depthDemand warming: inspect_frame & curiosity_sectors warm MoGe-2 immediately, while standalone capture_photo and immediate status checks stay unloaded
  const photoDispatches: any[] = []
  await embodiedToolDispatchNode.execute(
    {
      toolCalls: [{
        id: 'tc-photo-only',
        type: 'function',
        function: { name: 'sense_environment', arguments: JSON.stringify({ capture_photo: true }) },
      }],
      origin: 'human',
      sessionId,
      observation: obs,
    },
    { username: 'c8-user', sessionId, graphExecution: makeExec('exec-photo-only', photoDispatches) } as any,
    {},
  )
  assert.equal(photoDispatches.some(d => d.payload?.input?.vision?.operation === 'depthDemand'), false, 'Standalone capture_photo must not load MoGe-2')

  const immediateStatusDispatches: any[] = []
  await embodiedToolDispatchNode.execute(
    {
      toolCalls: [{
        id: 'tc-immediate-status',
        type: 'function',
        function: { name: 'sense_environment', arguments: JSON.stringify({}) },
      }],
      origin: 'human',
      sessionId,
      observation: obs,
    },
    { username: 'c8-user', sessionId, graphExecution: makeExec('exec-immediate-status', immediateStatusDispatches) } as any,
    {},
  )
  assert.equal(immediateStatusDispatches.some(d => d.payload?.input?.vision?.operation === 'depthDemand'), false, 'Pure immediate sense_environment status check must not load MoGe-2')

  const initialInspectDispatches: any[] = []
  await embodiedToolDispatchNode.execute(
    {
      toolCalls: [{
        id: 'tc-initial-inspect',
        type: 'function',
        function: { name: 'sense_environment', arguments: JSON.stringify({ inspect_frame: true }) },
      }],
      origin: 'human',
      sessionId,
      observation: obs,
    },
    { username: 'c8-user', sessionId, graphExecution: makeExec('exec-initial-inspect', initialInspectDispatches) } as any,
    {},
  )
  const initialInspectDepth = initialInspectDispatches.find(d => d.payload?.input?.vision?.operation === 'depthDemand')
  assert.ok(initialInspectDepth, 'Initial non-motion inspect_frame must warm MoGe-2 depthDemand so depth_clearance_m and frame_history are ready')
  assert.equal(initialInspectDepth.payload.input.vision.consumerId, 'exec-initial-inspect:sense-depth')
  assert.equal(initialInspectDepth.payload.input.vision.enabled, true)

  const curiosityDispatches: any[] = []
  await embodiedToolDispatchNode.execute(
    {
      toolCalls: [{
        id: 'tc-curiosity-search',
        type: 'function',
        function: { name: 'sense_environment', arguments: JSON.stringify({ inspect_frame: true, curiosity_sectors: true }) },
      }],
      origin: 'human',
      sessionId,
      observation: obs,
    },
    { username: 'c8-user', sessionId, graphExecution: makeExec('exec-curiosity-search', curiosityDispatches) } as any,
    {},
  )
  const curiosityDepth = curiosityDispatches.find(d => d.payload?.input?.vision?.operation === 'depthDemand')
  assert.ok(curiosityDepth, 'curiosity_sectors: true must warm MoGe-2 depthDemand')
  assert.equal(curiosityDepth.payload.input.vision.consumerId, 'exec-curiosity-search:sense-depth')
  assert.equal(curiosityDepth.payload.input.vision.enabled, true)

  const postMotionDispatches: any[] = []
  await embodiedToolDispatchNode.execute(
    {
      loopState: {
        messages: [],
        callHistory: {},
        lastFrameId: null,
        stepCount: 2,
        sessionId,
        origin: 'human',
        instruction: 'Find the coffee cup',
        supportsImages: true,
        responseMetadata: {},
        lastMotionCompletedAt: nowIso,
      },
      toolCalls: [{
        id: 'tc-post-motion-inspect',
        type: 'function',
        function: { name: 'sense_environment', arguments: JSON.stringify({ inspect_frame: true }) },
      }],
      origin: 'human',
      sessionId,
      observation: obs,
    },
    { username: 'c8-user', sessionId, graphExecution: makeExec('exec-post-motion', postMotionDispatches) } as any,
    {},
  )
  const postMotionDepth = postMotionDispatches.find(d => d.payload?.input?.vision?.operation === 'depthDemand')
  assert.ok(postMotionDepth, 'Post-motion inspect_frame must warm MoGe-2 depthDemand')
  assert.equal(postMotionDepth.payload.input.vision.consumerId, 'exec-post-motion:sense-depth')

  // 4. findMatchingPerceptionObject & move_body(approach, target_label_or_id: "coffee cup")
  const sampleObjects: any[] = [
    { label: 'cup', score: 0.45, trackId: '0e7737:21', box: { x: 0.4, y: 0.5, width: 0.1, height: 0.12 } },
    { label: 'cup', score: 0.81, trackId: '0e7737:29', box: { x: 0.6, y: 0.5, width: 0.1, height: 0.12 } },
    { label: 'couch', score: 0.72, trackId: 'trk-couch', box: { x: 0.1, y: 0.2, width: 0.4, height: 0.4 } },
    { label: 'tvmonitor', score: 0.66, trackId: 'trk-tv', box: { x: 0.2, y: 0.1, width: 0.3, height: 0.25 } },
    { label: 'cell phone', score: 0.58, trackId: 'trk-phone', box: { x: 0.5, y: 0.6, width: 0.05, height: 0.08 } },
    { label: 'potted plant', score: 0.61, trackId: 'trk-plant', box: { x: 0.7, y: 0.2, width: 0.15, height: 0.3 } },
    { label: 'dining table', score: 0.70, trackId: 'trk-table', box: { x: 0.2, y: 0.5, width: 0.5, height: 0.3 } },
    { label: 'chair', score: 0.62, trackId: 'trk-chair', box: { x: 0.1, y: 0.3, width: 0.2, height: 0.4 } },
    { label: 'person', score: 0.90, trackId: 'trk-person', identity: { name: 'Greggles' }, box: { x: 0.3, y: 0.2, width: 0.2, height: 0.6 } },
  ]
  assert.equal(findMatchingPerceptionObject(sampleObjects, '0e7737:21')?.trackId, '0e7737:21')
  assert.equal(findMatchingPerceptionObject(sampleObjects, 'Greggles')?.trackId, 'trk-person')
  assert.equal(findMatchingPerceptionObject(sampleObjects, 'coffee cup')?.trackId, '0e7737:29')
  assert.equal(findMatchingPerceptionObject(sampleObjects, 'ceramic mug')?.trackId, '0e7737:29')
  assert.equal(findMatchingPerceptionObject(sampleObjects, 'living room sofa')?.trackId, 'trk-couch')
  assert.equal(findMatchingPerceptionObject(sampleObjects, 'computer monitor')?.trackId, 'trk-tv')
  assert.equal(findMatchingPerceptionObject(sampleObjects, 'my smartphone')?.trackId, 'trk-phone')
  assert.equal(findMatchingPerceptionObject(sampleObjects, 'green houseplant')?.trackId, 'trk-plant')
  assert.equal(findMatchingPerceptionObject(sampleObjects, 'office desk')?.trackId, 'trk-table')
  assert.equal(findMatchingPerceptionObject(sampleObjects, 'wooden chair')?.trackId, 'trk-chair')
  assert.equal(findMatchingPerceptionObject(sampleObjects, 'cupboard'), undefined, 'Partial substring "cupboard" must never match "cup"')
  assert.equal(findMatchingPerceptionObject(sampleObjects, 'backpack'), undefined)

  const approachOut = await embodiedToolDispatchNode.execute(
    {
      toolCalls: [{
        id: 'tc-approach-cup',
        type: 'function',
        function: { name: 'move_body', arguments: JSON.stringify({ mode: 'approach', target_label_or_id: 'coffee cup', stop_meters: 0.45 }) },
      }],
      instruction: 'Can you please find the coffee cup in the room around you?',
      origin: 'human',
      sessionId,
      observation: obs,
    },
    { username: 'c8-user', sessionId, graphExecution: makeExec('exec-approach-cup', []) } as any,
    {},
  )
  const approachItem = approachOut.dispatchState.pendingItems[0]
  assert.equal(approachItem.kind, 'active_task', 'move_body(approach, "coffee cup") must match visible "cup" detection')
  const approachGoal = (approachItem.activeTaskProgram?.steps[0] as any)?.action?.locomotionGoal
  assert.equal(approachGoal?.kind, 'approach')
  assert.equal(approachGoal?.target?.trackId, '0e7737:21')
})

test('C10: robot-autonomy-controller routes dispatches exclusively to system_buffer, inspect_frame retains exact frame for target_point approach, and stalled locomotion marks snagged sector obstructed', async () => {
  const { embodiedToolDispatchNode } = await import('./embodied-tool-dispatch.node.js')
  const {
    applyObstructedSectorsToSpatialCuriosity,
    embodiedToolWaitNode,
  } = await import('./embodied-tool-wait.node.js')
  const { recordEnvironmentObservation, setEnvironmentBridgeEnabled } = await import('../../environment-interface/store.js')

  // 1. robot-autonomy-controller-mode.json routes operational dispatches solely to system_buffer (zero inner_dialogue_buffer or tts)
  const autonomyGraph = JSON.parse(
    fs.readFileSync(path.join(repo, 'etc/cognitive-graphs/robot-autonomy-controller-mode.json'), 'utf8'),
  )
  const systemOutNode = autonomyGraph.nodes.find((n: any) => n.id === 'autonomy-system-output')
  assert.ok(systemOutNode, 'autonomy-system-output system_buffer node must be present')
  assert.equal(systemOutNode.data?.nodeType, 'system_buffer')
  assert.equal(
    autonomyGraph.nodes.some((n: any) =>
      n.data?.nodeType === 'tts'
      || n.data?.nodeType === 'inner_dialogue_buffer'
      || n.data?.nodeType === 'inner_dialogue_saver'
    ),
    false,
    'robot-autonomy-controller-mode.json must not route operational dispatches to inner_dialogue_buffer, inner_dialogue_saver, or tts',
  )
  assert.ok(
    autonomyGraph.edges.some(
      (e: any) =>
        e.source === 'activation-dispatch'
        && e.sourceHandle === 'systemEvents'
        && e.target === 'autonomy-system-output'
        && e.targetHandle === 'events',
    ),
    'activation-dispatch.systemEvents must wire into autonomy-system-output.events',
  )

  // 2. Non-motion sense_environment(inspect_frame=true) retains exact frame for next turn move_body(approach, target_point)
  const sessionId = 'sim-c10-frame-and-stall'
  const nowIso = new Date(Date.now() - 2_000).toISOString()
  const expiresIso = new Date(Date.now() + 20_000).toISOString()
  const validTinyJpeg = 'data:image/jpeg;base64,/9j/2gAA/9k='
  const frameId = 'ainekio-camera-gw-c10-ainekio-v2-2-329'
  const obs: any = {
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    sessionId,
    timestamp: nowIso,
    capabilities: { actions: ['move', 'stop', 'captureImage'], visual: true, movement: true },
    state: {
      adapterConnected: true,
      body: { authenticated: true, cameraReady: true, motionAvailable: true, robotId: 'ainekio-v2' },
      activeMovementUpdates: { gatewayInstance: 'gw-c10' },
      gateway: { robots: { 'ainekio-v2': { epoch: 2, connection_state: 'online' } } },
    },
  }
  setEnvironmentBridgeEnabled(true)
  recordEnvironmentObservation(obs)

  const retainedFrames = new Map<string, any>()
  const inspectDispatches: any[] = []
  const execWithFrameStore = {
    executionId: 'exec-c10-9bb1',
    occurrenceId: 'occ-c10-9bb1',
    task: () => null,
    recordTask: () => {},
    recordFrames: (frames: any[]) => {
      for (const f of frames) {
        if (f?.id) retainedFrames.set(f.id, f)
      }
    },
    frame: (id: string) => retainedFrames.get(id),
    dispatch: (intent: any) => {
      const effectId = `eff-c10-${inspectDispatches.length + 1}`
      inspectDispatches.push({ effectId, ...intent })
      return { effectId }
    },
  }

  const dispInspect = await embodiedToolDispatchNode.execute(
    {
      initialMessages: [
        { role: 'system', content: 'Role: embodied_tool_loop_specialist' },
        { role: 'user', content: '{}' },
      ],
      toolCalls: [{
        id: 'tc-inspect-329',
        type: 'function',
        function: { name: 'sense_environment', arguments: JSON.stringify({ inspect_frame: true }) },
      }],
      supportsImages: true,
      origin: 'human',
      sessionId,
      observation: obs,
    },
    { username: 'c10-user', sessionId, graphExecution: execWithFrameStore } as any,
    {},
  )
  assert.ok(
    inspectDispatches.some(d => d.payload?.input?.vision?.operation === 'depthDemand'),
    'Non-motion inspect_frame must warm depthDemand',
  )
  const freshReadDispatch = inspectDispatches.find(d => d.payload?.input?.vision?.operation === 'freshPerception')
  assert.ok(freshReadDispatch)

  // Verify embodiedToolWaitNode records the resolved frame even if it came via immediateFrame or work result
  const waitInspect = await embodiedToolWaitNode.execute(
    { dispatchState: dispInspect.dispatchState },
    {
      username: 'c10-user',
      sessionId,
      graphExecution: {
        ...execWithFrameStore,
        pendingEvents: () => [],
        waitForEvent: () => { throw new Error('unexpected wait') },
        events: () => inspectDispatches.map(d => ({
          eventId: `ev_${d.effectId}`,
          kind: 'work_result',
          payload: {
            effectId: d.effectId,
            result: {
              state: 'completed',
              result: d.effectId === freshReadDispatch.effectId
                ? {
                    vision: { operation: 'freshPerception', perception: { version: 1, gatewayInstance: 'gw-c10', robotId: 'ainekio-v2', epoch: 2, frameCounter: 329, timeBasis: 'gateway_receipt', observedAt: nowIso, expiresAt: expiresIso, backend: 'rtdetrv2', model: 'rtdetr', summary: '', uncertainties: [], objects: [] } },
                    visual: { id: frameId, timestamp: nowIso, mimeType: 'image/jpeg', dataUrl: validTinyJpeg },
                  }
                : { vision: { operation: 'depthDemand', enabled: true } },
            },
          },
        })),
      },
    } as any,
    {},
  )
  assert.equal((waitInspect.loopState as any)?.lastFrameId, frameId)
  assert.equal(retainedFrames.get(frameId)?.dataUrl, validTinyJpeg, 'Exact source frame must be retained in graphExecution frame store')

  const approachNextTurn = await embodiedToolDispatchNode.execute(
    {
      loopState: waitInspect.loopState,
      toolCalls: [{
        id: 'tc-approach-point',
        type: 'function',
        function: { name: 'move_body', arguments: JSON.stringify({ mode: 'approach', target_point: [580, 680], stop_meters: 0.45 }) },
      }],
      origin: 'human',
      sessionId,
      observation: obs,
    },
    { username: 'c10-user', sessionId, graphExecution: execWithFrameStore } as any,
    {},
  )
  const approachPending = approachNextTurn.dispatchState.pendingItems[0]
  assert.equal(approachPending.kind, 'active_task')
  assert.equal((approachPending.activeTaskProgram?.steps[0] as any)?.action?.locomotionGoal?.target?.frameId, frameId)

  // 3. applyObstructedSectorsToSpatialCuriosity helper checks
  const rawCuriosity = {
    headingDeg: 258,
    currentSector: 6,
    secondsStationary: 3.0,
    sectors: [
      { sector: 0, lastSeenSecAgo: null },
      { sector: 1, lastSeenSecAgo: 10, freeFloorMeters: 1.5 },
      { sector: 2, lastSeenSecAgo: 10, freeFloorMeters: 1.5 },
      { sector: 3, lastSeenSecAgo: 10, freeFloorMeters: 1.5 },
      { sector: 4, lastSeenSecAgo: 10, freeFloorMeters: 1.5 },
      { sector: 5, lastSeenSecAgo: null },
      { sector: 6, lastSeenSecAgo: 0, freeFloorMeters: 1.2 },
      { sector: 7, lastSeenSecAgo: null, freeFloorMeters: 1.8 },
    ],
    blockedSectors: [],
    openSectors: [
      { sector: 5, observed: false, freeFloorMeters: 1.5 },
      { sector: 6, observed: true, freeFloorMeters: 1.2 },
      { sector: 7, observed: false, freeFloorMeters: 1.8 },
    ],
  }
  const patchedRaw = applyObstructedSectorsToSpatialCuriosity(rawCuriosity, [7], 'left') as any
  assert.deepEqual(patchedRaw.blocked, [7])
  assert.equal(patchedRaw.sectors.find((s: any) => s.sector === 7)?.freeFloorMeters, 0.25)
  assert.equal(patchedRaw.openSectors.some((s: any) => s.sector === 7), false)

  // 4. Stalled relative_turn marks snagged adjacent sector obstructed, dispatches fire-and-forget markObstructed,
  //    reorders unvisited_turns away from blocked side, and persists loopState.obstructedSectors across steps!
  const stallDispatches: any[] = []
  const stalledTurnObs = {
    ...obs,
    state: {
      ...obs.state,
      spatialCuriosity: rawCuriosity,
    },
  }
  recordEnvironmentObservation(stalledTurnObs)
  const stalledTurnWait = await embodiedToolWaitNode.execute(
    {
      dispatchState: {
        messages: [
          { role: 'system', content: 'Role: embodied_tool_loop_specialist' },
          { role: 'user', content: '{}' },
        ],
        callHistory: {},
        lastFrameId: frameId,
        stepCount: 18,
        sessionId,
        origin: 'autonomy',
        instruction: 'Explore room',
        supportsImages: false,
        responseMetadata: {},
        pendingItems: [{
          toolCallId: 'tc-stall-turn',
          toolName: 'move_body',
          canonicalKey: 'move_body:{"degrees":63,"mode":"relative_turn"}',
          args: { mode: 'relative_turn', degrees: 63 },
          kind: 'active_task',
          activeTaskProgram: {
            steps: [{
              kind: 'action',
              action: { type: 'move', direction: 'left', continuous: true, durationMs: 0, locomotionGoal: { kind: 'relativeTurn', degrees: 63, tolerance: 8 } },
            }],
          },
          activeTaskDecision: {
            outcome: 'act',
            objective: 'Turn 63 degrees',
            completionCriteria: 'Turn completes',
            reason: 'Explore sector 7',
            objectiveComplete: false,
          },
          sessionId,
        }],
        terminal: null,
      },
    },
    {
      username: 'c10-user',
      sessionId,
      graphExecution: {
        executionId: 'exec-c10-stall',
        occurrenceId: 'occ-c10-stall',
        events: () => [],
        pendingEvents: () => [],
        task: () => null,
        recordTask: () => {},
        recordFrames: () => {},
        frame: () => null,
        dispatch: (intent: any) => {
          stallDispatches.push(intent)
          return { effectId: `eff-stall-${stallDispatches.length}` }
        },
        callGraph: async () => ({
          status: 'completed',
          nodes: new Map([
            ['wait', {
              definition: { type: 'environment_active_task_wait' },
              status: 'completed',
              outputs: {
                state: {
                  stepIndex: 0,
                  evidence: [],
                  done: true,
                  objectiveComplete: false,
                  observation: stalledTurnObs,
                  failure: {
                    id: 'fb-stall-1',
                    actionId: 'act-stall-1',
                    type: 'failed',
                    timestamp: nowIso,
                    message: 'Locomotion progress stalled (4 consecutive measurements over 6.0s without progress; remaining=61.000)',
                  },
                  locomotion: {
                    initial: { yaw: { available: true, degrees: 258, observedAt: nowIso } },
                    latest: { yaw: { available: true, degrees: 260, observedAt: nowIso } },
                    reached: false,
                  },
                },
              },
            }],
          ]),
        }),
      },
    } as any,
    {},
  )

  const stallToolMsg = (stalledTurnWait.messages as any[]).find(m => m.role === 'tool' && m.tool_call_id === 'tc-stall-turn')
  assert.ok(stallToolMsg)
  const stallDelta = JSON.parse(stallToolMsg.content)
  assert.equal(stallDelta.stalled_turn_direction, 'left')
  assert.equal(stallDelta.consecutive_locomotion_stalls, 1)
  assert.equal(stallDelta.obstructed_sector, undefined, 'Pure relative_turn stall must NOT synthesize or poison neighbor obstructed_sector')
  assert.deepEqual(stallDelta.curiosity?.blocked, [])
  assert.ok(Array.isArray(stallDelta.curiosity?.unvisited_turns) && stallDelta.curiosity.unvisited_turns.length >= 2)
  assert.equal(
    stallDelta.curiosity.unvisited_turns[0].turn_deg < 0,
    true,
    'unvisited_turns[0] still recommends turning RIGHT (negative degrees) away from stalled_turn_direction left',
  )
  assert.equal(stallDelta.curiosity.unvisited_turns[0].sector, 5)
  assert.deepEqual((stalledTurnWait.loopState as any)?.obstructedSectors, [])
  assert.equal((stalledTurnWait.loopState as any)?.consecutiveLocomotionStalls, 1)

  const markObstructedDispatch = stallDispatches.find(d => d.payload?.input?.vision?.operation === 'markObstructed')
  assert.equal(markObstructedDispatch, undefined, 'Pure relative_turn stall must not dispatch synthetic markObstructed to Body Control')

  // 5. Stalled forward walk marks currentSector (6) obstructed without stalled_turn_direction
  const walkStallDispatches: any[] = []
  const stalledWalkWait = await embodiedToolWaitNode.execute(
    {
      dispatchState: {
        messages: [
          { role: 'system', content: 'Role: embodied_tool_loop_specialist' },
          { role: 'user', content: '{}' },
        ],
        callHistory: {},
        lastFrameId: frameId,
        stepCount: 19,
        sessionId,
        origin: 'autonomy',
        instruction: 'Explore room',
        supportsImages: false,
        responseMetadata: {},
        pendingItems: [{
          toolCallId: 'tc-stall-walk',
          toolName: 'move_body',
          canonicalKey: 'move_body:{"direction":"forward","meters":0.6,"mode":"walk"}',
          args: { mode: 'walk', direction: 'forward', meters: 0.6 },
          kind: 'active_task',
          activeTaskProgram: {
            steps: [{
              kind: 'action',
              action: { type: 'move', direction: 'forward', continuous: true, durationMs: 0, locomotionGoal: { kind: 'distance', direction: 'forward', metres: 0.6, tolerance: 0.1 } },
            }],
          },
          activeTaskDecision: {
            outcome: 'act',
            objective: 'Walk forward 0.6m',
            completionCriteria: 'Walk completes',
            reason: 'Explore forward',
            objectiveComplete: false,
          },
          sessionId,
        }],
        terminal: null,
      },
    },
    {
      username: 'c10-user',
      sessionId,
      graphExecution: {
        executionId: 'exec-c10-walk-stall',
        occurrenceId: 'occ-c10-walk-stall',
        events: () => [],
        pendingEvents: () => [],
        task: () => null,
        recordTask: () => {},
        recordFrames: () => {},
        frame: () => null,
        dispatch: (intent: any) => {
          walkStallDispatches.push(intent)
          return { effectId: `eff-walk-stall-${walkStallDispatches.length}` }
        },
        callGraph: async () => ({
          status: 'completed',
          nodes: new Map([
            ['wait', {
              definition: { type: 'environment_active_task_wait' },
              status: 'completed',
              outputs: {
                state: {
                  stepIndex: 0,
                  evidence: [],
                  done: true,
                  objectiveComplete: false,
                  observation: stalledTurnObs,
                  failure: {
                    id: 'fb-walk-stall-1',
                    actionId: 'act-walk-stall-1',
                    type: 'failed',
                    timestamp: nowIso,
                    message: 'Locomotion progress stalled (4 consecutive measurements over 5.8s without progress; remaining=0.590)',
                  },
                },
              },
            }],
          ]),
        }),
      },
    } as any,
    {},
  )
  const walkStallMsg = (stalledWalkWait.messages as any[]).find(m => m.role === 'tool' && m.tool_call_id === 'tc-stall-walk')
  assert.ok(walkStallMsg)
  const walkStallDelta = JSON.parse(walkStallMsg.content)
  assert.equal(walkStallDelta.obstructed_sector, 6)
  assert.equal(walkStallDelta.stalled_turn_direction, undefined)
  assert.deepEqual(walkStallDelta.curiosity?.blocked, [6])
  assert.deepEqual((stalledWalkWait.loopState as any)?.obstructedSectors, [6])
  const walkMarkObstructed = walkStallDispatches.find(d => d.payload?.input?.vision?.operation === 'markObstructed')
  assert.ok(walkMarkObstructed)
  assert.equal(walkMarkObstructed.payload.input.vision.sector, 6)
  assert.equal(walkMarkObstructed.payload.input.vision.headingDeg, 270)
})

test('C12: mark_inspected_track_id requires view presence on fresh sense_environment and filters implausible passive COCO labels while keeping VLM image attached', async () => {
  const { embodiedToolDispatchNode } = await import('./embodied-tool-dispatch.node.js')
  const { embodiedToolWaitNode } = await import('./embodied-tool-wait.node.js')
  const {
    recordEnvironmentObservation,
    setEnvironmentBridgeEnabled,
    subscribeEnvironmentActions,
  } = await import('../../environment-interface/store.js')

  const sessionId = 'sim-c12-sense-guard'
  setEnvironmentBridgeEnabled(true)
  const unsubscribe = subscribeEnvironmentActions(sessionId, () => {})
  try {
    const nowIso = new Date().toISOString()
    const expiresIso = new Date(Date.now() + 20_000).toISOString()
    const validTinyJpeg = 'data:image/jpeg;base64,/9j/2gAA/9k='

    const obsEmptyFresh: any = {
      environmentId: 'sim',
      adapter: 'ainekio-gateway',
      sessionId,
      timestamp: nowIso,
      capabilities: { actions: ['move', 'stop', 'captureImage'], visual: true },
      state: {
        adapterConnected: true,
        body: { authenticated: true, cameraReady: true, robotId: 'ainekio-v2-sim' },
        activeMovementUpdates: { gatewayInstance: 'gw-c12' },
        gateway: { robots: { 'ainekio-v2-sim': { epoch: 1, connection_state: 'online' } } },
        perception: {
          version: 1,
          gatewayInstance: 'gw-c12',
          robotId: 'ainekio-v2-sim',
          epoch: 1,
          frameCounter: 611,
          timeBasis: 'gateway_receipt',
          observedAt: nowIso,
          expiresAt: expiresIso,
          backend: 'rtdetrv2',
          model: 'rtdetr_v2_r18vd',
          summary: 'aeroplane (0.62), fire hydrant (0.71)',
          uncertainties: [],
          objects: [
            { label: 'aeroplane', score: 0.62, trackId: '11af2b:56', box: { x: 0.2, y: 0.2, width: 0.2, height: 0.2 } },
            { label: 'fire hydrant', score: 0.71, trackId: '11af2b:57', box: { x: 0.5, y: 0.3, width: 0.1, height: 0.2 } },
          ],
        },
        spatialCuriosity: {
          headingDeg: 90,
          currentSector: 2,
          secondsStationary: 2.0,
          sectors: Array.from({ length: 8 }, (_, s) => ({ sector: s, lastSeenSecAgo: s === 2 ? 0.1 : null, objects: [] })),
          trackedObjects: [
            { trackId: '11af2b:56', label: 'aeroplane', sector: 4, inspected: false, lastSeenSecAgo: 5.0 },
          ],
          affordances: [],
          blockedSectors: [],
          openSectors: [{ sector: 2, observed: true }],
        },
      },
    }
    recordEnvironmentObservation(obsEmptyFresh)

    // 1. capture_photo + mark_inspected_track_id for phantom/absent/implausible track "11af2b:56"
    //    must NOT eagerly dispatch markInspected, must NOT echo inspected: ["11af2b:56"],
    //    must filter implausible COCO hints from detections, and MUST still attach the JPEG for VLM!
    const dispatchesA: any[] = []
    const fakeExecA: any = {
      executionId: 'exec-c12-a',
      occurrenceId: 'occ-c12-a',
      task: () => null,
      recordTask: () => {},
      recordFrames: () => {},
      frame: () => null,
      dispatch: (intent: any) => {
        const effectId = `eff_c12_a_${dispatchesA.length + 1}`
        dispatchesA.push({ effectId, ...intent })
        return { effectId }
      },
    }
    const dispA = await embodiedToolDispatchNode.execute(
      {
        initialMessages: [{ role: 'system', content: 'sys' }, { role: 'user', content: '{}' }],
        toolCalls: [{
          id: 'tc_c12_phantom',
          type: 'function',
          function: {
            name: 'sense_environment',
            arguments: JSON.stringify({ capture_photo: true, mark_inspected_track_id: '11af2b:56' }),
          },
        }],
        supportsImages: true,
        sessionId,
        observation: obsEmptyFresh,
        origin: 'autonomy',
      },
      { username: 'c12-user', sessionId, graphExecution: fakeExecA } as any,
      {},
    )
    assert.equal(
      dispatchesA.some(d => d.payload?.input?.vision?.operation === 'markInspected'),
      false,
      'Absent/implausible mark_inspected_track_id must not eagerly dispatch markInspected',
    )
    const captureA = dispatchesA.find(d => d.actionId)
    assert.ok(captureA)
    assert.equal(dispA.dispatchState.pendingItems[0].attachImage, true)

    const waitDispatchesA: any[] = []
    const waitExecA: any = {
      ...fakeExecA,
      dispatch: (intent: any) => {
        waitDispatchesA.push(intent)
        return { effectId: `eff_wait_a_${waitDispatchesA.length}` }
      },
      pendingEvents: () => [],
      waitForEvent: () => { throw new Error('unexpected wait') },
      events: () => [
        {
          eventId: 'ev_obs_c12_a',
          kind: 'observation_received',
          actionId: captureA.actionId,
          payload: {
            environmentObservation: {
              ...obsEmptyFresh,
              visual: {
                id: 'ainekio-camera-gw-c12-ainekio-v2-sim-1-611',
                timestamp: nowIso,
                mimeType: 'image/jpeg',
                dataUrl: validTinyJpeg,
                metadata: { actionId: captureA.actionId, recognition: obsEmptyFresh.state.perception },
              },
            },
          },
        },
        {
          eventId: 'ev_fb_c12_a',
          kind: 'physical_result',
          actionId: captureA.actionId,
          payload: { feedback: { actionId: captureA.actionId, type: 'completed', timestamp: nowIso } },
        },
      ],
    }
    const waitedA = await embodiedToolWaitNode.execute(
      { dispatchState: dispA.dispatchState },
      { username: 'c12-user', sessionId, graphExecution: waitExecA } as any,
      {},
    )
    const toolMsgA = (waitedA.messages as any[]).find(m => m.role === 'tool' && m.tool_call_id === 'tc_c12_phantom')
    assert.ok(Array.isArray(toolMsgA.content), 'VLM image must remain attached when supportsImages=true')
    assert.ok(toolMsgA.content.some((p: any) => p.type === 'image_url' && typeof p.image_url?.url === 'string'))
    const deltaA = JSON.parse(toolMsgA.content.find((p: any) => p.type === 'text').text)
    assert.deepEqual(deltaA.detections, [], 'Implausible COCO hallucinations must be filtered out of detections')
    assert.equal(deltaA.inspected, undefined, 'Phantom/absent track must never be echoed in delta.inspected')
    assert.equal(
      waitDispatchesA.some(d => d.payload?.input?.vision?.operation === 'markInspected'),
      false,
      'Phantom track must not be synced to Body Control markInspected',
    )

    // 2. Legitimate track present in current frame detections IS verified, reported in delta.inspected, and synced!
    const obsWithCup: any = {
      ...obsEmptyFresh,
      state: {
        ...obsEmptyFresh.state,
        perception: {
          ...obsEmptyFresh.state.perception,
          frameCounter: 612,
          summary: 'cup (0.78), baseball bat (0.61)',
          objects: [
            { label: 'cup', score: 0.78, trackId: 'trk-cup-9', box: { x: 0.4, y: 0.5, width: 0.12, height: 0.15 } },
            { label: 'baseball bat', score: 0.61, trackId: 'trk-bat-9', box: { x: 0.1, y: 0.2, width: 0.1, height: 0.4 } },
          ],
        },
        spatialCuriosity: {
          ...obsEmptyFresh.state.spatialCuriosity,
          trackedObjects: [
            { trackId: 'trk-cup-9', label: 'cup', sector: 2, inspected: false, lastSeenSecAgo: 0.1 },
          ],
        },
      },
    }
    recordEnvironmentObservation(obsWithCup)
    const dispatchesB: any[] = []
    const fakeExecB: any = {
      ...fakeExecA,
      executionId: 'exec-c12-b',
      dispatch: (intent: any) => {
        const effectId = `eff_c12_b_${dispatchesB.length + 1}`
        dispatchesB.push({ effectId, ...intent })
        return { effectId }
      },
    }
    const dispB = await embodiedToolDispatchNode.execute(
      {
        initialMessages: [{ role: 'system', content: 'sys' }, { role: 'user', content: '{}' }],
        toolCalls: [{
          id: 'tc_c12_real_cup',
          type: 'function',
          function: {
            name: 'sense_environment',
            arguments: JSON.stringify({ capture_photo: true, mark_inspected_track_id: 'trk-cup-9' }),
          },
        }],
        supportsImages: false,
        sessionId,
        observation: obsWithCup,
        origin: 'autonomy',
      },
      { username: 'c12-user', sessionId, graphExecution: fakeExecB } as any,
      {},
    )
    const captureB = dispatchesB.find(d => d.actionId)
    assert.ok(captureB)
    const markB = dispatchesB.find(d => d.payload?.input?.vision?.operation === 'markInspected')
    assert.ok(markB, 'Legitimate track present in current view may dispatch markInspected')
    assert.deepEqual(markB.payload.input.vision.trackIds, ['trk-cup-9'])

    const waitedB = await embodiedToolWaitNode.execute(
      { dispatchState: dispB.dispatchState },
      {
        username: 'c12-user',
        sessionId,
        graphExecution: {
          ...fakeExecB,
          pendingEvents: () => [],
          waitForEvent: () => { throw new Error('unexpected wait') },
          events: () => [
            {
              eventId: 'ev_mark_b',
              kind: 'work_result',
              payload: {
                effectId: markB.effectId,
                result: { state: 'completed', result: { vision: { operation: 'markInspected', markedTrackIds: ['trk-cup-9'] } } },
              },
            },
            {
              eventId: 'ev_obs_b',
              kind: 'observation_received',
              actionId: captureB.actionId,
              payload: {
                environmentObservation: {
                  ...obsWithCup,
                  visual: {
                    id: 'ainekio-camera-gw-c12-ainekio-v2-sim-1-612',
                    timestamp: nowIso,
                    mimeType: 'image/jpeg',
                    dataUrl: validTinyJpeg,
                    metadata: { actionId: captureB.actionId, recognition: obsWithCup.state.perception },
                  },
                },
              },
            },
            {
              eventId: 'ev_fb_b',
              kind: 'physical_result',
              actionId: captureB.actionId,
              payload: { feedback: { actionId: captureB.actionId, type: 'completed', timestamp: nowIso } },
            },
          ],
        },
      } as any,
      {},
    )
    const toolMsgB = (waitedB.messages as any[]).find(m => m.role === 'tool' && m.tool_call_id === 'tc_c12_real_cup')
    const deltaB = JSON.parse(toolMsgB.content)
    assert.deepEqual(deltaB.detections.map((d: any) => d.label), ['cup'])
    assert.deepEqual(deltaB.inspected, ['trk-cup-9'])
  } finally {
    unsubscribe()
  }
})

test('C13: photo_captured attribution, prefix-preserving intra-goal image window, stationary vs post-motion dark-scene duplicate handling, and passive speckle hygiene', async () => {
  const {
    DEFAULT_INTRA_GOAL_IMAGE_WINDOW,
    evictSupersededStepImages,
  } = await import('../../environment-interface/tool-loop.js')
  const { embodiedToolDispatchNode } = await import('./embodied-tool-dispatch.node.js')
  const {
    embodiedToolWaitNode,
    filterPlausiblePassiveDetections,
  } = await import('./embodied-tool-wait.node.js')
  const {
    recordEnvironmentObservation,
    setEnvironmentBridgeEnabled,
    subscribeEnvironmentActions,
  } = await import('../../environment-interface/store.js')

  // 1. Passive non-person speckle & sub-threshold hygiene (while keeping person & valid room detections)
  const rawObjects = [
    { label: 'sports ball', score: 0.72, trackId: 'spk-1', box: { x: 0.81, y: 0.04, width: 0.016, height: 0.021 } }, // area 0.000336 < 0.001
    { label: 'clock', score: 0.44, trackId: 'clk-low-1', box: { x: 0.3, y: 0.2, width: 0.1, height: 0.1 } }, // score < 0.55
    { label: 'clock', score: 0.52, trackId: 'clk-low-2', box: { x: 0.3, y: 0.2, width: 0.12, height: 0.12 } }, // score < 0.55
    { label: 'aeroplane', score: 0.91, trackId: 'air-1', box: { x: 0.1, y: 0.1, width: 0.3, height: 0.2 } }, // implausible label
    { label: 'person', score: 0.35, trackId: 'per-1', box: { x: 0.4, y: 0.3, width: 0.01, height: 0.02 } }, // person untouched
    { label: 'chair', score: 0.55, trackId: 'chr-1', box: { x: 0.1, y: 0.4, width: 0.04, height: 0.03 } }, // score >= 0.55, area 0.0012 >= 0.001
    { label: 'cup', score: 0.78, trackId: 'cup-1', box: { x: 0.5, y: 0.6, width: 0.08, height: 0.1 } }, // valid room object
    { label: 'book', score: 0.61, trackId: 'bk-1' }, // no box, valid score
  ]
  const filtered = filterPlausiblePassiveDetections(rawObjects)
  assert.deepEqual(
    filtered.map(o => o.trackId),
    ['per-1', 'chr-1', 'cup-1', 'bk-1'],
    'Must filter skybox speckles (<0.001 area), sub-threshold (<0.55) non-persons, and implausible COCO labels while keeping person and valid room objects',
  )

  // 2. Direct unit checks on evictSupersededStepImages (lossless text, frame_id vs generic note, keepLatestImages=0)
  const makeImgToolMsg = (callId: string, payload: Record<string, unknown>, url: string) => ({
    role: 'tool' as const,
    tool_call_id: callId,
    content: [
      { type: 'text' as const, text: JSON.stringify(payload) },
      { type: 'image_url' as const, image_url: { url } },
    ],
  })
  const sampleMsgs = [
    { role: 'system' as const, content: 'sys' },
    { role: 'user' as const, content: '{}' },
    makeImgToolMsg('c1', { status: 'ok', frame_id: 'f-1', note: 'first' }, 'data:image/jpeg;base64,AAA1'),
    makeImgToolMsg('c2', { status: 'ok', note: 'no-id' }, 'data:image/jpeg;base64,AAA2'),
    makeImgToolMsg('c3', { status: 'ok', frame_id: 'f-3', note: 'third' }, 'data:image/jpeg;base64,AAA3'),
  ]
  assert.equal(DEFAULT_INTRA_GOAL_IMAGE_WINDOW, 16)
  const keptDefault = evictSupersededStepImages(sampleMsgs)
  assert.ok(
    Array.isArray(keptDefault[2].content) && Array.isArray(keptDefault[3].content) && Array.isArray(keptDefault[4].content),
    'Default 16-image window must leave 3-image intra-goal prefix untouched so llama.cpp KV cache is preserved',
  )

  const evictedTwo = evictSupersededStepImages(sampleMsgs, 2)
  assert.equal(typeof evictedTwo[2].content, 'string')
  assert.equal(
    evictedTwo[2].content,
    `${JSON.stringify({ status: 'ok', frame_id: 'f-1', note: 'first' })}\n[frame f-1 retained in execution store]`,
  )
  assert.ok(Array.isArray(evictedTwo[3].content), 'Second-newest image must remain attached')
  assert.ok(Array.isArray(evictedTwo[4].content), 'Newest image must remain attached')

  const seventeenMsgs = [
    { role: 'system' as const, content: 'sys' },
    { role: 'user' as const, content: '{}' },
    ...Array.from({ length: 17 }, (_, i) =>
      makeImgToolMsg(`c_${i + 1}`, { status: 'ok', frame_id: `f-${i + 1}` }, `data:image/jpeg;base64,AAA${i + 1}`),
    ),
  ]
  const evictedOverflow = evictSupersededStepImages(seventeenMsgs)
  assert.equal(typeof evictedOverflow[2].content, 'string')
  assert.equal(
    evictedOverflow[2].content,
    `${JSON.stringify({ status: 'ok', frame_id: 'f-1' })}\n[frame f-1 retained in execution store]`,
  )
  assert.equal(
    evictedOverflow.filter(m => Array.isArray(m.content)).length,
    16,
    'Overflowing 16 intra-goal frames must evict the oldest image cleanly to lossless text',
  )

  const evictedOne = evictSupersededStepImages(sampleMsgs, 1)
  assert.equal(
    evictedOne[3].content,
    `${JSON.stringify({ status: 'ok', note: 'no-id' })}\n[camera frame retained in execution store]`,
  )
  assert.ok(Array.isArray(evictedOne[4].content))

  const evictedZero = evictSupersededStepImages(sampleMsgs, 0)
  assert.equal(evictedZero.filter(m => Array.isArray(m.content)).length, 0)

  // 3. End-to-end 4-step intra-goal sequence + photo_captured attribution + stationary duplicate suppression
  const sessionId = 'sim-c13-window-photo'
  setEnvironmentBridgeEnabled(true)
  const unsubscribe = subscribeEnvironmentActions(sessionId, () => {})
  try {
    const validTinyJpeg = 'data:image/jpeg;base64,/9j/2gAA/9k='
    const nowIso = new Date().toISOString()
    const expiresIso = new Date(Date.now() + 30_000).toISOString()
    const makeObs = (frameCounter: number, yawDeg = 78) => ({
      environmentId: 'sim',
      adapter: 'ainekio-gateway',
      sessionId,
      timestamp: nowIso,
      capabilities: { actions: ['move', 'stop', 'captureImage'], visual: true, movement: true },
      state: {
        adapterConnected: true,
        body: { authenticated: true, cameraReady: true, motionAvailable: true, robotId: 'ainekio-v2-sim' },
        activeMovementUpdates: { gatewayInstance: 'gw-c13' },
        gateway: { robots: { 'ainekio-v2-sim': { epoch: 1, connection_state: 'online' } } },
        locomotionMeasurement: {
          yaw: { available: true, degrees: yawDeg, observedAt: nowIso, expiresAt: expiresIso },
        },
        perception: {
          version: 1 as const,
          gatewayInstance: 'gw-c13',
          robotId: 'ainekio-v2-sim',
          epoch: 1,
          frameCounter,
          timeBasis: 'gateway_receipt' as const,
          observedAt: nowIso,
          expiresAt: expiresIso,
          backend: 'rtdetrv2',
          model: 'rtdetr_v2_r18vd',
          summary: 'cup (0.76), sports ball (0.68), clock (0.48)',
          uncertainties: [],
          objects: [
            { label: 'cup', score: 0.76, trackId: 'trk-cup-c13', box: { x: 0.4, y: 0.5, width: 0.1, height: 0.12 } },
            { label: 'sports ball', score: 0.68, trackId: 'trk-speckle', box: { x: 0.9, y: 0.05, width: 0.016, height: 0.021 } },
            { label: 'clock', score: 0.48, trackId: 'trk-low-clock', box: { x: 0.2, y: 0.2, width: 0.1, height: 0.12 } },
          ],
        },
      },
    })

    const retainedFrames = new Map<string, any>()
    let dispatchCounter = 0
    const makeExec = (dispatches: any[]) => ({
      executionId: 'exec-c13-window',
      occurrenceId: 'occ-c13-window',
      task: () => null,
      recordTask: () => {},
      recordFrames: (frames: any[]) => {
        for (const f of frames) {
          if (f?.id) retainedFrames.set(f.id, f)
        }
      },
      frame: (id: string) => retainedFrames.get(id),
      dispatch: (intent: any) => {
        dispatchCounter += 1
        const effectId = `eff-c13-${dispatchCounter}`
        dispatches.push({ effectId, ...intent })
        return { effectId }
      },
    })

    let loopState: any = undefined
    const steps: Array<{ callId: string; args: Record<string, unknown>; frameCounter: number; expectPhoto: boolean }> = [
      { callId: 'tc_c13_1', args: { inspect_frame: true }, frameCounter: 701, expectPhoto: false },
      { callId: 'tc_c13_2', args: { capture_photo: true }, frameCounter: 702, expectPhoto: true },
      { callId: 'tc_c13_3', args: { inspect_frame: true, depth: true }, frameCounter: 703, expectPhoto: false },
      { callId: 'tc_c13_4', args: { capture_photo: true, curiosity_sectors: true }, frameCounter: 704, expectPhoto: true },
    ]

    let lastWaitOut: any = null
    for (const s of steps) {
      const obs = makeObs(s.frameCounter)
      recordEnvironmentObservation(obs as any)
      const dispatches: any[] = []
      const exec = makeExec(dispatches)
      const disp = await embodiedToolDispatchNode.execute(
        {
          ...(loopState
            ? { loopState }
            : { initialMessages: [{ role: 'system', content: 'sys' }, { role: 'user', content: '{}' }] }),
          toolCalls: [{
            id: s.callId,
            type: 'function',
            function: { name: 'sense_environment', arguments: JSON.stringify(s.args) },
          }],
          supportsImages: true,
          sessionId,
          observation: obs,
          origin: 'human',
        },
        { username: 'c13-user', sessionId, graphExecution: exec } as any,
        {},
      )
      const frameId = `ainekio-camera-gw-c13-ainekio-v2-sim-1-${s.frameCounter}`
      const captureDispatch = dispatches.find(d => d.actionId)
      const events: any[] = dispatches
        .filter(d => !d.actionId)
        .map(d => ({
          eventId: `ev_${d.effectId}`,
          kind: 'work_result',
          payload: {
            effectId: d.effectId,
            result: {
              state: 'completed',
              result: d.payload?.input?.vision?.operation === 'freshPerception'
                ? {
                    vision: { operation: 'freshPerception', perception: obs.state.perception },
                    visual: { id: frameId, timestamp: nowIso, mimeType: 'image/jpeg', dataUrl: validTinyJpeg },
                  }
                : { vision: { operation: d.payload?.input?.vision?.operation ?? 'depthDemand', enabled: true } },
            },
          },
        }))
      if (captureDispatch) {
        events.push(
          {
            eventId: `ev_obs_${s.frameCounter}`,
            kind: 'observation_received',
            actionId: captureDispatch.actionId,
            payload: {
              environmentObservation: {
                ...obs,
                visual: {
                  id: frameId,
                  timestamp: nowIso,
                  mimeType: 'image/jpeg',
                  dataUrl: validTinyJpeg,
                  metadata: { actionId: captureDispatch.actionId, recognition: obs.state.perception },
                },
              },
            },
          },
          {
            eventId: `ev_fb_${s.frameCounter}`,
            kind: 'physical_result',
            actionId: captureDispatch.actionId,
            payload: { feedback: { actionId: captureDispatch.actionId, type: 'completed', timestamp: nowIso } },
          },
        )
      }
      lastWaitOut = await embodiedToolWaitNode.execute(
        { dispatchState: disp.dispatchState },
        {
          username: 'c13-user',
          sessionId,
          graphExecution: {
            ...exec,
            pendingEvents: () => [],
            waitForEvent: () => { throw new Error('unexpected wait') },
            events: () => events,
          },
        } as any,
        {},
      )
      loopState = lastWaitOut.loopState

      const latestToolMsg = (lastWaitOut.messages as any[]).find(m => m.role === 'tool' && m.tool_call_id === s.callId)
      assert.ok(Array.isArray(latestToolMsg.content), `Step ${s.callId} must attach its fresh image`)
      const delta = JSON.parse(latestToolMsg.content.find((p: any) => p.type === 'text').text)
      assert.equal(delta.status, 'ok')
      assert.equal(delta.frame_id, frameId)
      if (s.expectPhoto) {
        assert.equal(delta.photo_captured, true, `capture_photo step ${s.callId} must stamp photo_captured: true`)
      } else {
        assert.equal(delta.photo_captured, undefined, `inspect_frame step ${s.callId} must NOT stamp photo_captured`)
      }
      assert.deepEqual(
        delta.detections.map((d: any) => d.label),
        ['cup'],
        'Passive speckle (sports ball) and sub-threshold clock must be filtered from tool delta detections',
      )
    }

    // Verify all 4 distinct intra-goal image_url attachments remain append-only in messages (KV-cache prefix intact!) AND in ExecutionStore & observedFramesById
    const finalMessages = lastWaitOut.messages as any[]
    const liveImageToolMsgs = finalMessages.filter(
      m => m.role === 'tool' && Array.isArray(m.content) && m.content.some((p: any) => p.type === 'image_url'),
    )
    assert.deepEqual(
      liveImageToolMsgs.map(m => m.tool_call_id),
      ['tc_c13_1', 'tc_c13_2', 'tc_c13_3', 'tc_c13_4'],
      'Intra-goal working window (16) must keep all 4 distinct step images append-only without mutating early prefix messages',
    )
    for (const fc of [701, 702, 703, 704]) {
      const fid = `ainekio-camera-gw-c13-ainekio-v2-sim-1-${fc}`
      assert.ok(retainedFrames.has(fid), `ExecutionStore must retain full-resolution ${fid}`)
      assert.ok((loopState.observedFramesById as Record<string, unknown>)[fid], `observedFramesById must retain ${fid}`)
    }

    // 4. Stationary duplicate sense_environment call (unchanged_since_frame_id set) suppresses duplicate image_url attachment
    const dupObs = makeObs(704, 78)
    recordEnvironmentObservation(dupObs as any)
    const dupDispatches: any[] = []
    const dupExec = makeExec(dupDispatches)
    const dupDisp = await embodiedToolDispatchNode.execute(
      {
        loopState,
        toolCalls: [{
          id: 'tc_c13_dup',
          type: 'function',
          function: { name: 'sense_environment', arguments: JSON.stringify({ capture_photo: true, curiosity_sectors: true }) },
        }],
        supportsImages: true,
        sessionId,
        observation: dupObs,
        origin: 'human',
      },
      { username: 'c13-user', sessionId, graphExecution: dupExec } as any,
      {},
    )
    assert.ok(dupDisp.dispatchState.pendingItems[0].duplicateMeta?.unchanged_since_frame_id, 'Duplicate stationary call must carry unchanged_since_frame_id')
    const dupCapture = dupDispatches.find(d => d.actionId)
    assert.ok(dupCapture)
    const dupEvents: any[] = [
      ...dupDispatches.filter(d => !d.actionId).map(d => ({
        eventId: `ev_${d.effectId}`,
        kind: 'work_result',
        payload: { effectId: d.effectId, result: { state: 'completed', result: { vision: { enabled: true } } } },
      })),
      {
        eventId: 'ev_obs_dup',
        kind: 'observation_received',
        actionId: dupCapture.actionId,
        payload: {
          environmentObservation: {
            ...dupObs,
            visual: {
              id: 'ainekio-camera-gw-c13-ainekio-v2-sim-1-704',
              timestamp: nowIso,
              mimeType: 'image/jpeg',
              dataUrl: validTinyJpeg,
              metadata: { actionId: dupCapture.actionId, recognition: dupObs.state.perception },
            },
          },
        },
      },
      {
        eventId: 'ev_fb_dup',
        kind: 'physical_result',
        actionId: dupCapture.actionId,
        payload: { feedback: { actionId: dupCapture.actionId, type: 'completed', timestamp: nowIso } },
      },
    ]
    const dupWaitOut = await embodiedToolWaitNode.execute(
      { dispatchState: dupDisp.dispatchState },
      {
        username: 'c13-user',
        sessionId,
        graphExecution: {
          ...dupExec,
          pendingEvents: () => [],
          waitForEvent: () => { throw new Error('unexpected wait') },
          events: () => dupEvents,
        },
      } as any,
      {},
    )
    const dupToolMsg = (dupWaitOut.messages as any[]).find(m => m.role === 'tool' && m.tool_call_id === 'tc_c13_dup')
    assert.equal(typeof dupToolMsg.content, 'string', 'Stationary duplicate call must NOT attach another duplicate image_url')
    const dupDelta = JSON.parse(dupToolMsg.content)
    assert.equal(dupDelta.image_already_in_context, true)
    assert.equal(dupDelta.photo_captured, true)
    assert.equal(
      (dupWaitOut.messages as any[]).filter(
        m => m.role === 'tool' && Array.isArray(m.content) && m.content.some((p: any) => p.type === 'image_url'),
      ).length,
      4,
      'Existing live images in messages remain untouched when duplicate image attachment is skipped',
    )

    // 5. Dark-scene post-rotation sense_environment (yaw 78° -> 13° + lastMotionCompletedAt updated, even with identical dark JPEG bytes / NCC=1.0 & MAD=0.0) MUST attach the new JPEG and NEVER claim image_already_in_context or unchanged_since_frame_id
    const rotatedMotionTs = new Date(Date.now() + 2_000).toISOString()
    const postTurnLoopState = {
      ...dupWaitOut.loopState,
      lastMotionCompletedAt: rotatedMotionTs,
    }
    const darkTurnObs = makeObs(705, 13)
    recordEnvironmentObservation(darkTurnObs as any)
    const turnSenseDispatches: any[] = []
    const turnSenseExec = makeExec(turnSenseDispatches)
    const turnSenseDisp = await embodiedToolDispatchNode.execute(
      {
        loopState: postTurnLoopState,
        toolCalls: [{
          id: 'tc_c13_post_dark_turn',
          type: 'function',
          function: { name: 'sense_environment', arguments: JSON.stringify({ inspect_frame: true }) },
        }],
        supportsImages: true,
        sessionId,
        observation: darkTurnObs,
        origin: 'human',
      },
      { username: 'c13-user', sessionId, graphExecution: turnSenseExec } as any,
      {},
    )
    assert.equal(
      turnSenseDisp.dispatchState.pendingItems[0].duplicateMeta?.unchanged_since_frame_id,
      null,
      'Post-motion sense_environment must NEVER stamp pre-motion unchanged_since_frame_id at dispatch',
    )
    const darkFrameId = 'ainekio-camera-gw-c13-ainekio-v2-sim-1-705'
    const turnSenseEvents: any[] = turnSenseDispatches
      .filter(d => !d.actionId)
      .map(d => ({
        eventId: `ev_${d.effectId}`,
        kind: 'work_result',
        payload: {
          effectId: d.effectId,
          result: {
            state: 'completed',
            result: d.payload?.input?.vision?.operation === 'freshPerception'
              ? {
                  vision: { operation: 'freshPerception', perception: darkTurnObs.state.perception },
                  visual: { id: darkFrameId, timestamp: rotatedMotionTs, mimeType: 'image/jpeg', dataUrl: validTinyJpeg },
                }
              : { vision: { operation: d.payload?.input?.vision?.operation ?? 'depthDemand', enabled: true } },
          },
        },
      }))
    const turnSenseWaitOut = await embodiedToolWaitNode.execute(
      { dispatchState: turnSenseDisp.dispatchState },
      {
        username: 'c13-user',
        sessionId,
        graphExecution: {
          ...turnSenseExec,
          pendingEvents: () => [],
          waitForEvent: () => { throw new Error('unexpected wait') },
          events: () => turnSenseEvents,
        },
      } as any,
      {},
    )
    const postTurnToolMsg = (turnSenseWaitOut.messages as any[]).find(
      m => m.role === 'tool' && m.tool_call_id === 'tc_c13_post_dark_turn',
    )
    assert.ok(
      Array.isArray(postTurnToolMsg.content) && postTurnToolMsg.content.some((p: any) => p.type === 'image_url'),
      'Dark-scene post-rotation sense_environment MUST attach the new post-turn JPEG even when dark pixels yield high NCC / low MAD',
    )
    const postTurnDelta = JSON.parse(postTurnToolMsg.content.find((p: any) => p.type === 'text').text)
    assert.equal(postTurnDelta.frame_id, darkFrameId)
    assert.equal(postTurnDelta.yaw_deg, 13)
    assert.equal(postTurnDelta.unchanged_since_frame_id, null)
    assert.equal(postTurnDelta.image_already_in_context, undefined)
  } finally {
    unsubscribe()
  }
})

test('C14-W2: embodied-tool-wait tracks cumulative walk_odometry_drop_count and repeated_walk_odometry_drops across intervening sense_environment steps and resets only on walk success', async () => {
  const { embodiedToolDispatchNode } = await import('./embodied-tool-dispatch.node.js')
  const { embodiedToolWaitNode } = await import('./embodied-tool-wait.node.js')
  const {
    recordEnvironmentObservation,
    setEnvironmentBridgeEnabled,
    subscribeEnvironmentActions,
  } = await import('../../environment-interface/store.js')

  const sessionId = 'sim-c14-walk-odom-drops'
  setEnvironmentBridgeEnabled(true)
  const unsubscribe = subscribeEnvironmentActions(sessionId, () => {})
  try {
    const nowIso = new Date().toISOString()
    const obs: any = {
      environmentId: 'ainekio',
      adapter: 'ainekio-gateway',
      sessionId,
      timestamp: nowIso,
      capabilities: { actions: ['move', 'stop', 'captureImage'], visual: true, movement: true },
      state: {
        adapterConnected: true,
        body: { authenticated: true, cameraReady: true, motionAvailable: true, robotId: 'ainekio-p4-e6ebe5' },
        activeMovementUpdates: { gatewayInstance: 'gw-c14' },
        gateway: { robots: { 'ainekio-p4-e6ebe5': { epoch: 1, connection_state: 'online' } } },
      },
    }
    recordEnvironmentObservation(obs)

    let loopState: any = undefined
    const runWalkStep = async (
      callId: string,
      outcome: { status: 'completed' } | { status: 'failed'; error: string },
      mode: 'walk' | 'relative_turn' = 'walk',
    ) => {
      const args = mode === 'walk'
        ? { mode: 'walk', direction: 'forward', meters: 0.2 }
        : { mode: 'relative_turn', degrees: 45 }
      const dispatches: any[] = []
      const exec: any = {
        executionId: 'exec-c14-odom',
        occurrenceId: 'occ-c14-odom',
        events: () => [],
        pendingEvents: () => [],
        task: () => null,
        recordTask: () => {},
        recordFrames: () => {},
        frame: () => null,
        dispatch: (intent: any) => {
          const effectId = `eff-c14-odom-${dispatches.length + 1}`
          dispatches.push({ effectId, ...intent })
          return { effectId }
        },
        callGraph: async () => ({
          status: 'completed',
          nodes: new Map([
            ['wait', {
              definition: { type: 'environment_active_task_wait' },
              status: 'completed',
              outputs: {
                state: outcome.status === 'completed'
                  ? {
                      stepIndex: 1,
                      evidence: [],
                      done: true,
                      objectiveComplete: true,
                      observation: obs,
                      completedActionId: `act-${callId}`,
                      feedback: { id: `fb-${callId}`, actionId: `act-${callId}`, type: 'completed', message: 'done', timestamp: nowIso },
                    }
                  : {
                      stepIndex: 0,
                      evidence: [],
                      done: true,
                      objectiveComplete: false,
                      observation: obs,
                      identificationError: outcome.error,
                    },
              },
            }],
          ]),
        }),
      }
      const disp = await embodiedToolDispatchNode.execute(
        {
          ...(loopState
            ? { loopState }
            : { initialMessages: [{ role: 'system', content: 'Role: embodied_tool_loop_specialist' }, { role: 'user', content: '{}' }] }),
          toolCalls: [{
            id: callId,
            type: 'function',
            function: { name: 'move_body', arguments: JSON.stringify(args) },
          }],
          sessionId,
          observation: obs,
          origin: 'autonomy',
        },
        { username: 'c14-user', sessionId, graphExecution: exec } as any,
        {},
      )
      const waited = await embodiedToolWaitNode.execute(
        { dispatchState: disp.dispatchState },
        { username: 'c14-user', sessionId, graphExecution: exec } as any,
        {},
      )
      assert.equal(waited.hasMoreSteps, true, 'Factual odometry-drop attribution must never force-terminate the loop')
      assert.equal(waited.done, false)
      loopState = waited.loopState
      const toolMsg = (waited.messages as any[]).find(m => m.role === 'tool' && m.tool_call_id === callId)
      assert.ok(toolMsg)
      return { waited, delta: JSON.parse(toolMsg.content) }
    }

    const runSenseStep = async (callId: string) => {
      const senseDispatches: any[] = []
      const exec: any = {
        executionId: 'exec-c14-odom',
        occurrenceId: 'occ-c14-odom',
        events: () => senseDispatches.map(d => ({
          eventId: `ev-${d.effectId}`,
          kind: 'work_result',
          payload: {
            effectId: d.effectId,
            result: {
              state: 'completed',
              result: { vision: { operation: d.payload?.input?.vision?.operation ?? 'freshPerception', enabled: true } },
            },
          },
        })),
        pendingEvents: () => [],
        waitForEvent: () => { throw new Error('unexpected wait') },
        task: () => null,
        recordTask: () => {},
        recordFrames: () => {},
        frame: () => null,
        dispatch: (intent: any) => {
          const effectId = `eff-sense-${callId}-${senseDispatches.length + 1}`
          senseDispatches.push({ effectId, ...intent })
          return { effectId }
        },
      }
      const disp = await embodiedToolDispatchNode.execute(
        {
          loopState,
          toolCalls: [{
            id: callId,
            type: 'function',
            function: { name: 'sense_environment', arguments: JSON.stringify({}) },
          }],
          sessionId,
          observation: obs,
          origin: 'autonomy',
        },
        { username: 'c14-user', sessionId, graphExecution: exec } as any,
        {},
      )
      const waited = await embodiedToolWaitNode.execute(
        { dispatchState: disp.dispatchState },
        { username: 'c14-user', sessionId, graphExecution: exec } as any,
        {},
      )
      loopState = waited.loopState
      return waited
    }

    // 1st walk odometry drop -> count = 1, no repeated_walk_odometry_drops yet
    const w1 = await runWalkStep('tc_w1', { status: 'failed', error: 'Camera observation exceeds configured camera freshness' })
    assert.equal(w1.delta.walk_odometry_drop_count, 1)
    assert.equal(w1.delta.repeated_walk_odometry_drops, undefined)
    assert.equal(loopState.walkOdometryDropCount, 1)

    // Intervening stationary sense_environment steps (3x, matching incident 041b703e) must NOT reset counter
    for (const sid of ['tc_s1', 'tc_s2', 'tc_s3']) {
      await runSenseStep(sid)
      assert.equal(loopState.walkOdometryDropCount, 1, `sense_environment (${sid}) must not reset walkOdometryDropCount`)
    }

    // 2nd walk odometry drop -> count = 2 AND repeated_walk_odometry_drops = 2
    const w2 = await runWalkStep('tc_w2', { status: 'failed', error: 'Camera tracking lost; new local reference established' })
    assert.equal(w2.delta.walk_odometry_drop_count, 2)
    assert.equal(w2.delta.repeated_walk_odometry_drops, 2)
    assert.equal(loopState.walkOdometryDropCount, 2)

    // Non-odometry walk failure (obstacle block) and relative_turn failure do not increment or reset counter
    const wObs = await runWalkStep('tc_w_obs', { status: 'failed', error: 'Forward path blocked at 0.21m (left=0.80m, right=0.25m; suggestedTurn=left)' })
    assert.equal(wObs.delta.walk_odometry_drop_count, undefined)
    assert.equal(wObs.delta.repeated_walk_odometry_drops, undefined)
    assert.equal(loopState.walkOdometryDropCount, 2)

    const turnFail = await runWalkStep('tc_t_fail', { status: 'failed', error: 'Orientation evidence unavailable' }, 'relative_turn')
    assert.equal(turnFail.delta.walk_odometry_drop_count, undefined)
    assert.equal(loopState.walkOdometryDropCount, 2)

    // Intervening sense_environment + 3rd walk odometry drop -> count = 3 AND repeated_walk_odometry_drops = 3
    await runSenseStep('tc_s4')
    const w3 = await runWalkStep('tc_w3', { status: 'failed', error: 'Position evidence unavailable or reference changed' })
    assert.equal(w3.delta.walk_odometry_drop_count, 3)
    assert.equal(w3.delta.repeated_walk_odometry_drops, 3)
    assert.equal(loopState.walkOdometryDropCount, 3)

    // Successful walk resets counter to 0
    const wOk = await runWalkStep('tc_w_ok', { status: 'completed' })
    assert.equal(wOk.delta.walk_odometry_drop_count, undefined)
    assert.equal(wOk.delta.repeated_walk_odometry_drops, undefined)
    assert.equal(loopState.walkOdometryDropCount, 0)

    // Next drop after a successful walk starts fresh at 1
    const wAfterOk = await runWalkStep('tc_w4', { status: 'failed', error: 'No metric camera observation' })
    assert.equal(wAfterOk.delta.walk_odometry_drop_count, 1)
    assert.equal(wAfterOk.delta.repeated_walk_odometry_drops, undefined)
    assert.equal(loopState.walkOdometryDropCount, 1)
  } finally {
    unsubscribe()
  }
})

test('C16: move_body(relative_turn) scales fine-turn tolerance proportionally so 0 < tolerance < |degrees|', async () => {
  const { embodiedToolDispatchNode } = await import('./embodied-tool-dispatch.node.js')
  const { normalizeLocomotionGoal, evaluateLocomotionGoal } = await import('../../environment-interface/active-task.js')
  const { recordEnvironmentObservation, setEnvironmentBridgeEnabled } = await import('../../environment-interface/store.js')

  const sessionId = 'sim-c16-fine-turn'
  setEnvironmentBridgeEnabled(true)
  const nowIso = new Date().toISOString()
  const expIso = new Date(Date.now() + 10_000).toISOString()
  const obs: any = {
    environmentId: 'ainekio',
    adapter: 'ainekio-gateway',
    sessionId,
    timestamp: nowIso,
    capabilities: { actions: ['move', 'stop'], visual: true, movement: true },
    state: {
      adapterConnected: true,
      body: { authenticated: true, cameraReady: true, motionAvailable: true, robotId: 'ainekio-p4-e6ebe5' },
      gateway: { robots: { 'ainekio-p4-e6ebe5': { epoch: 1, connection_state: 'online' } } },
    },
  }
  recordEnvironmentObservation(obs)

  const cases: Array<[number, number]> = [
    [90, 8],
    [-45, 8],
    [15, 5.25],
    [8, 2.8],
    [-5, 1.75],
    [3, 1.5],
    [1, 0.5],
  ]

  for (const [degrees, expectedTolerance] of cases) {
    const out = await embodiedToolDispatchNode.execute(
      {
        initialMessages: [{ role: 'system', content: 'Role: embodied_tool_loop_specialist' }, { role: 'user', content: '{}' }],
        toolCalls: [{
          id: `tc_turn_${degrees}`,
          type: 'function',
          function: { name: 'move_body', arguments: JSON.stringify({ mode: 'relative_turn', degrees }) },
        }],
        sessionId,
        observation: obs,
        origin: 'human',
      },
      {
        username: 'c16-user',
        sessionId,
        graphExecution: {
          executionId: 'exec-c16-turn',
          occurrenceId: 'occ-c16-turn',
          dispatch: () => ({ effectId: 'eff-turn' }),
        } as any,
      } as any,
      {},
    )
    const item = out.dispatchState.pendingItems[0]
    assert.equal(item.kind, 'active_task')
    const goal = (item.activeTaskProgram.steps[0] as any).action.locomotionGoal
    assert.equal(goal.kind, 'relativeTurn')
    assert.equal(goal.degrees, degrees)
    assert.equal(goal.tolerance, expectedTolerance, `degrees=${degrees} expected tolerance ${expectedTolerance}, got ${goal.tolerance}`)
    assert.ok(goal.tolerance > 0 && goal.tolerance < Math.abs(degrees))
    assert.doesNotThrow(() => normalizeLocomotionGoal(goal))

    // Initial evaluation at 0° turned must NOT short-circuit as reached=true!
    const initialYaw = {
      yaw: {
        available: true as const,
        source: 'body-imu',
        robotId: 'ainekio-p4-e6ebe5',
        referenceId: 'yaw-ref',
        degrees: 0,
        uncertaintyDegrees: null,
        observedAt: nowIso,
        expiresAt: expIso,
      },
    }
    const evalInitial = evaluateLocomotionGoal(goal, initialYaw, initialYaw)
    assert.equal(evalInitial.reached, false, `degrees=${degrees} must physically execute rather than short-circuiting as reached`)
    assert.notEqual(evalInitial.turn, 0)
  }
})

test('delegate_operator faithfully dispatches every model-selected delegation with factual state receipts while isolating child Big Brother delivery idempotency keys in Persona Memory', async () => {
  const username = 'bb-faithful-dispatch-and-child-identity'
  resetUsersDb()
  createUser(username, 'fixture-password', 'owner')
  const { getProfilePaths } = await import('../../storage/path-builder.js')
  const profilePaths = getProfilePaths(username)
  fs.mkdirSync(profilePaths.episodic, { recursive: true })

  const userInstruction = 'please write a file named code and in it tell me how your architecture works'
  const parentTurnKey = 'persona-chat:session-arch:1700000000000:turn1'
  const parentTurnTimestamp = 1700000000000
  const graph = validateSvelteFlowGraph(
    JSON.parse(fs.readFileSync(path.join(repo, 'etc/cognitive-graphs/environment-mode.json'), 'utf8')),
  )

  const seenPlannerMessages: any[][] = []
  const executedRequests: any[] = []
  let plannerStep = 0
  const modelOrig = nodeExecutors.get('model_router')!
  const replacements: Record<string, any> = {
    environment_bridge_input: async () => ({
      observation: { sessionId: 'fixture-faithful', timestamp: new Date().toISOString(), capabilities: { actions: [] } },
      sessionId: 'fixture-faithful',
    }),
    conversation_history: async () => ({ history: [] }),
    robot_status_out: async () => ({ persisted: true }),
    model_router: async (inputs: any, _ctx: any, props: any) => {
      const role = props?.role ?? inputs?.role ?? 'planner'
      // Child Big Brother Tool Workflow uses role='persona' without embodied tools
      if (role === 'persona' && (!Array.isArray(inputs.tools) || inputs.tools.length === 0)) {
        const payload = JSON.parse(String(inputs.messages?.[1]?.content ?? '{}'))
        assert.equal(payload.currentInstruction, payload.toolWork?.request, 'Child result workflow scopes currentInstruction to delegatedRequest')
        assert.equal(payload.originatingUserTurn, userInstruction, 'Child result workflow preserves originatingUserTurn provenance separately')
        return {
          response: `Completed delegated task: ${payload.toolWork?.request} -> ${payload.toolWork?.result}`,
          thinking: '',
          finishReason: 'stop',
        }
      }
      seenPlannerMessages.push(structuredClone(inputs.messages ?? []))
      if (plannerStep === 0) {
        plannerStep += 1
        return {
          response: '',
          thinking: 'Dispatch file creation via Big Brother and start background sleep check.',
          toolCalls: [
            {
              id: 'tc_bb_first',
              type: 'function',
              function: {
                name: 'delegate_operator',
                arguments: JSON.stringify({
                  target: 'big_brother_tool',
                  request: 'write text to code.txt',
                  read_only: false,
                }),
              },
            },
            {
              id: 'tc_bg_missing_id',
              type: 'function',
              function: {
                name: 'delegate_operator',
                arguments: JSON.stringify({
                  target: 'background_agent',
                  request: 'consolidate recent notes',
                }),
              },
            },
          ],
          finishReason: 'tool_calls',
        }
      }
      if (plannerStep === 1) {
        plannerStep += 1
        return {
          response: '',
          thinking: 'Supply background_agent agent_id and dispatch a second Big Brother inspection.',
          toolCalls: [
            {
              id: 'tc_bg_valid',
              type: 'function',
              function: {
                name: 'delegate_operator',
                arguments: JSON.stringify({
                  target: 'background_agent',
                  agent_id: 'sleep',
                  request: 'consolidate recent notes',
                }),
              },
            },
            {
              id: 'tc_bb_second',
              type: 'function',
              function: {
                name: 'delegate_operator',
                arguments: JSON.stringify({
                  target: 'big_brother_tool',
                  request: 'inspect packages/core/package.json',
                  read_only: true,
                }),
              },
            },
          ],
          finishReason: 'tool_calls',
        }
      }
      plannerStep += 1
      return {
        response: 'I queued both tasks in Big Brother and will share the results as they finish.',
        thinking: 'Done.',
        toolCalls: [],
        finishReason: 'stop',
      }
    },
  }

  customBigBrotherCapture = (req: any) => {
    executedRequests.push(req)
    return {
      success: true,
      output: `Executed "${req.data.request}" cleanly.`,
      executionTime: 12,
      metadata: {},
    }
  }

  const originals = new Map(Object.keys(replacements).map(key => [key, nodeExecutors.get(key)!]))
  for (const [key, value] of Object.entries(replacements)) nodeExecutors.set(key, value)

  try {
    await withUserContext({ username, userId: username, role: 'owner' }, async () => {
      const parent = manager.enqueue({ type: 'generic', username, input: {}, maxAttempts: 1 })
      manager.claim(parent.id)
      let finishedExecutionId = ''
      try {
        const finished = await withGraphWork(
          parent,
          id => manager.attachExecution(parent.id, id),
          () => runDurableGraph({
            graph,
            context: {
              username,
              userId: username,
              cognitiveMode: 'environment',
              userMessage: userInstruction,
              idempotencyKey: parentTurnKey,
              memoryTimestamp: parentTurnTimestamp,
              recordPersonaMemory: true,
              allowMemoryWrites: true,
            },
          }),
          async input => manager.enqueue(input),
        )
        assert.equal(finished.status, 'completed', finished.error?.stack)
        finishedExecutionId = finished.executionId!
      } finally {
        manager.complete(parent.id, true, {})
      }

      assert.ok(finishedExecutionId)
      const step3Messages = seenPlannerMessages[2] ?? []
      const toolResultFor = (callId: string) => {
        const msg = step3Messages.find((m: any) => m.role === 'tool' && m.tool_call_id === callId)
        assert.ok(msg, `Expected tool receipt for ${callId}`)
        return JSON.parse(String(msg.content))
      }

      const firstBbReceipt = toolResultFor('tc_bb_first')
      const missingBgReceipt = toolResultFor('tc_bg_missing_id')
      const validBgReceipt = toolResultFor('tc_bg_valid')
      const secondBbReceipt = toolResultFor('tc_bb_second')

      assert.equal(firstBbReceipt.admitted, true)
      assert.equal(firstBbReceipt.handoff_completed, true)
      assert.equal(firstBbReceipt.pollable_in_current_turn, false)
      assert.equal(firstBbReceipt.result_delivery, 'delivered_directly_to_user_on_completion')
      assert.equal(firstBbReceipt.completed, undefined, 'Delegation receipt must never emit completed=false which misleads the planner into polling')
      assert.match(firstBbReceipt.summary, /Task queued in Big Brother/)

      assert.equal(missingBgReceipt.admitted, false)
      assert.ok(
        Array.isArray(missingBgReceipt.available_agent_ids) && missingBgReceipt.available_agent_ids.includes('sleep-workflow'),
        'Missing agent_id receipt exposes factual available_agent_ids from the catalog',
      )

      assert.equal(validBgReceipt.admitted, true)
      assert.equal(validBgReceipt.handoff_completed, true)
      assert.equal(validBgReceipt.pollable_in_current_turn, false)

      assert.equal(secondBbReceipt.admitted, true)
      assert.equal(secondBbReceipt.handoff_completed, true)
      assert.equal(secondBbReceipt.pollable_in_current_turn, false)
      assert.notEqual(secondBbReceipt.work_item_id, firstBbReceipt.work_item_id, 'Each dispatched Big Brother call receives its own work_item_id')

      const bbTasks = manager.getAllTasks().filter(task => task.username === username && task.handler === 'environment.tools')
      assert.equal(bbTasks.length, 2, 'Both model-selected Big Brother delegations are faithfully dispatched')
      const sleepTasks = manager.getAllTasks().filter(task => task.username === username && task.handler === 'workflow.sleep')
      assert.equal(sleepTasks.length, 1)

      for (const work of bbTasks) {
        assert.equal(work.input.selectedContext?.currentInstruction, userInstruction)
        assert.equal(work.input.inReplyTo, `${parentTurnKey}:user`)
        assert.equal(work.input.graphContext?.idempotencyKey, undefined, 'Parent turn idempotencyKey must not leak into child graphContext')
        assert.equal(work.input.graphContext?.memoryTimestamp, undefined, 'Parent turn memoryTimestamp must not leak into child graphContext')
      }

      // Execute BOTH independent child Big Brother Tool Workflows with recordPersonaMemory=true!
      for (const work of bbTasks) {
        assert.ok(manager.claim(work.id))
        await (engine as any).execute(work)
        assert.equal(manager.getTask(work.id)?.state, 'completed')
      }
      assert.equal(executedRequests.length, 2)

      const bufferEntries = loadBufferForUser(username, 'conversation').messages
      const childBufferReplies = bufferEntries.filter(
        entry => entry.role === 'assistant' && String(entry.meta?.idempotencyKey ?? '').startsWith('big-brother-tools:'),
      )
      assert.equal(childBufferReplies.length, 2, 'Both Big Brother completions persist independently to conversation buffer')
      assert.notEqual(childBufferReplies[0].meta?.idempotencyKey, childBufferReplies[1].meta?.idempotencyKey)
      for (const reply of childBufferReplies) {
        assert.equal(reply.meta?.inReplyTo, `${parentTurnKey}:user`)
        assert.ok(Number(reply.timestamp) > parentTurnTimestamp, 'Child completion timestamp reflects actual completion, not backdated parent turn')
      }

      const collectEpisodicJson = (dir: string): string[] => {
        if (!fs.existsSync(dir)) return []
        return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
          const target = path.join(dir, entry.name)
          if (entry.isDirectory()) return collectEpisodicJson(target)
          return entry.isFile() && entry.name.endsWith('.json') ? [target] : []
        })
      }
      const savedEpisodicEvents = collectEpisodicJson(profilePaths.episodic).map(file =>
        JSON.parse(fs.readFileSync(file, 'utf8')),
      )
      const childEpisodicReplies = savedEpisodicEvents.filter(event =>
        String(event.content ?? '').startsWith('Completed delegated task:'),
      )
      assert.equal(
        childEpisodicReplies.length,
        2,
        'Both Big Brother completions save to long-term Persona Memory without idempotency key conflicts',
      )
    })
  } finally {
    customBigBrotherCapture = undefined
    nodeExecutors.set('model_router', modelOrig)
    for (const [key, value] of originals) nodeExecutors.set(key, value)
  }
})

test('Defect C: composeTarget=inner routes embodied replies strictly to inner dialogue and suppresses outward speech/delivery', async () => {
  const { embodiedToolDispatchNode } = await import('./embodied-tool-dispatch.node.js')
  const { embodiedToolWaitNode } = await import('./embodied-tool-wait.node.js')

  const dispatchedEffects: Array<{ kind: string; payload: any }> = []
  const graphExecution = {
    executionId: 'exec-inner-compose',
    occurrenceId: 'occ-inner-compose',
    pendingEvents: () => [],
    task: () => null,
    recordTask: () => {},
    recordFrames: () => {},
    events: () => [],
    dispatch: (effect: { kind: string; payload: any }) => {
      dispatchedEffects.push(effect)
      return { effectId: `eff-${dispatchedEffects.length}` }
    },
    waitForEvent: () => { throw new Error('unexpected wait') },
  } as any

  // 1. Plain assistant reply (no tool calls) under composeTarget='inner'
  const plainDispatch = await embodiedToolDispatchNode.execute(
    {
      response: 'This is a private reflection that must never be spoken aloud.',
      thinking: 'Considering the unvoiced thought quietly.',
      toolCalls: [],
      instruction: 'Just thinking privately',
      origin: 'human',
      initialMessages: [{ role: 'user', content: 'Just thinking privately' }],
    },
    { username: 'inner-user', composeTarget: 'inner', graphExecution } as any,
    {},
  )

  assert.equal(plainDispatch.hasConversationSpeech, false)
  assert.equal(plainDispatch.speechText, '')
  assert.equal(plainDispatch.hasInnerThoughts, true)
  assert.equal(plainDispatch.innerSpeechText, 'This is a private reflection that must never be spoken aloud.')
  assert.ok(
    plainDispatch.innerEntries.some(
      (entry: { role: string; content: string }) =>
        entry.role === 'thought' && entry.content === 'This is a private reflection that must never be spoken aloud.',
    ),
    'Assistant text must be recorded in innerEntries as a thought entry',
  )
  assert.ok(
    plainDispatch.innerEntries.some(
      (entry: { role: string; content: string }) =>
        entry.role === 'reasoning' && entry.content === 'Considering the unvoiced thought quietly.',
    ),
    'Assistant thinking must also remain preserved in innerEntries',
  )
  assert.equal('escalateToLoop' in plainDispatch.dispatchState, false)
  assert.equal('oneShotMode' in plainDispatch.dispatchState, false)

  const plainWait = await embodiedToolWaitNode.execute(
    { dispatchState: plainDispatch.dispatchState },
    { username: 'inner-user', composeTarget: 'inner', graphExecution } as any,
    {},
  )
  assert.equal(plainWait.done, true)
  assert.equal(plainWait.hasFinalReply, false)
  assert.equal(plainWait.deliveryContext, null)

  // 2. Native tool calls (speak_aloud + complete_or_park_objective with speak_final) under composeTarget='inner'
  dispatchedEffects.length = 0
  const toolDispatch = await embodiedToolDispatchNode.execute(
    {
      response: '',
      thinking: '',
      toolCalls: [
        {
          id: 'tc-inner-speak',
          type: 'function',
          function: {
            name: 'speak_aloud',
            arguments: JSON.stringify({ text: 'Mid-loop private thought', mode: 'conversation' }),
          },
        },
        {
          id: 'tc-inner-complete',
          type: 'function',
          function: {
            name: 'complete_or_park_objective',
            arguments: JSON.stringify({
              status: 'completed',
              summary: 'Reflected internally.',
              speak_final: 'Final private reflection',
            }),
          },
        },
      ],
      instruction: 'Think privately about the room',
      origin: 'human',
      initialMessages: [{ role: 'user', content: 'Think privately about the room' }],
    },
    { username: 'inner-user', composeTarget: 'inner', graphExecution } as any,
    {},
  )

  assert.equal(toolDispatch.hasConversationSpeech, false)
  assert.equal(toolDispatch.speechText, '')
  assert.equal(toolDispatch.hasInnerThoughts, true)
  assert.match(toolDispatch.innerSpeechText, /Mid-loop private thought/)
  assert.match(toolDispatch.innerSpeechText, /Final private reflection/)
  assert.equal(
    dispatchedEffects.some(effect => effect.kind === 'conversation_feed'),
    false,
    'Inner compose turn must never emit outward conversation_feed effects',
  )

  const toolWait = await embodiedToolWaitNode.execute(
    { dispatchState: toolDispatch.dispatchState },
    { username: 'inner-user', composeTarget: 'inner', graphExecution } as any,
    {},
  )
  assert.equal(toolWait.done, true)
  assert.equal(toolWait.hasFinalReply, false)
  assert.equal(toolWait.deliveryContext, null)
})

test('direct terminal Big Brother work routes completion to terminal buffer without raw result in meta, and embodiedToolWait stamps meta.body', async () => {
  const { embodiedToolDispatchNode } = await import('./embodied-tool-dispatch.node.js')
  const { embodiedToolWaitNode } = await import('./embodied-tool-wait.node.js')
  const { getProfilePaths } = await import('../../storage/path-builder.js')
  const username = 'wave2a-terminal-body-user'
  resetUsersDb()
  createUser(username, 'fixture-password', 'owner')
  const profilePaths = getProfilePaths(username)
  fs.mkdirSync(profilePaths.state, { recursive: true })

  // 1. Direct terminal work via environment.tools -> terminal buffer only, no raw result in meta
  const modelOrig = nodeExecutors.get('model_router')!
  const rawAuditOutput = 'DETAILED RAW DIFF OUTPUT\n'.repeat(120)
  nodeExecutors.set('model_router', async (inputs: any) => {
    const payload = JSON.parse(String(inputs.messages?.[1]?.content ?? '{}'))
    assert.equal(payload.toolWork?.result, rawAuditOutput, 'Model synthesis still receives full toolWork.result')
    return { response: 'Audit finished: found 0 regressions.', thinking: '', finishReason: 'stop' }
  })
  customBigBrotherCapture = () => ({
    success: true,
    output: rawAuditOutput,
    executionTime: 10,
    metadata: {},
  })
  try {
    await withUserContext({ username, userId: username, role: 'owner' }, async () => {
      const task = manager.enqueue({
        type: 'big_brother_escalation',
        handler: 'environment.tools',
        resource: 'big-brother-tools',
        executionScope: 'independent',
        source: 'user',
        username,
        maxAttempts: 1,
        input: {
          request: 'Audit packages/core/src',
          selectedContext: {
            currentInstruction: 'Audit packages/core/src',
            delegatedRequest: 'Audit packages/core/src',
            directUserRequest: true,
          },
          responseContext: {
            currentInstruction: 'Audit packages/core/src',
            delegatedRequest: 'Audit packages/core/src',
          },
          requestedAt: new Date().toISOString(),
          inReplyTo: 'terminal-direct:sub-wave2a:user',
          graphContext: { username, userId: username, userRole: 'owner' },
        },
      })
      assert.ok(manager.claim(task.id))
      await (engine as any).execute(task)
      assert.equal(manager.getTask(task.id)?.state, 'completed')

      const termMessages = loadBufferForUser(username, 'terminal').messages
      assert.equal(termMessages.length, 1, 'Direct terminal reply persists to terminal buffer')
      assert.equal(termMessages[0]!.content, 'Audit finished: found 0 regressions.')
      assert.equal(termMessages[0]!.meta?.directTerminal, true)
      assert.equal(termMessages[0]!.meta?.channel, 'terminal')
      assert.equal(termMessages[0]!.meta?.source, 'big-brother-tools')
      assert.equal(termMessages[0]!.meta?.result, undefined, 'Buffer meta must not duplicate raw toolWork.result')
      assert.equal(
        loadBufferForUser(username, 'conversation').messages.length,
        0,
        'Direct terminal completion must not pollute conversation buffer',
      )
    })
  } finally {
    customBigBrotherCapture = undefined
    nodeExecutors.set('model_router', modelOrig)
  }

  // 2. embodiedToolWaitNode stamps meta.body onto delivered conversation metadata
  const physicalObs: any = {
    id: 'obs-wait-hw',
    sessionId: 'ainekio-01',
    environmentId: 'attic-studio',
    timestamp: new Date().toISOString(),
    capabilities: { actions: [] },
    state: { body: { robotId: 'hw-1', simulated: false } },
  }
  const graphExecution = {
    executionId: 'exec-body-meta-1',
    occurrenceId: 'occ-body-meta-1',
    pendingEvents: () => [],
    dispatch: () => ({ effectId: 'eff-1' }),
    events: () => [],
    task: () => null,
    recordTask: () => {},
    recordFrames: () => {},
    frame: () => null,
    waitForEvent: () => { throw new Error('unexpected wait') },
  } as any
  const dispatchOut = await embodiedToolDispatchNode.execute(
    {
      response: 'I see your workbench right in front of me.',
      thinking: '',
      toolCalls: [],
      instruction: 'What do you see?',
      origin: 'human',
      observation: physicalObs,
      initialMessages: [{ role: 'user', content: 'What do you see?' }],
    },
    { username, sessionId: 'ainekio-01', graphExecution } as any,
    {},
  )
  const waitOut = await embodiedToolWaitNode.execute(
    { dispatchState: dispatchOut.dispatchState, observation: physicalObs },
    { username, sessionId: 'ainekio-01', graphExecution } as any,
    {},
  )
  assert.equal(waitOut.hasFinalReply, true)
  assert.deepEqual(waitOut.deliveryContext?.environmentConversationMetadata?.body, {
    robotId: 'hw-1',
    environmentSessionId: 'ainekio-01',
    environmentId: 'attic-studio',
    isSimulated: false,
  })
  assert.equal(waitOut.deliveryContext?.environmentConversationMetadata?.terminalReply, true)
  assert.deepEqual(waitOut.deliveryContext?.environmentConversationMetadata?.embodiedTurn, {
    origin: 'human',
    objectiveStatus: 'completed',
    stepCount: 1,
    toolsExecuted: [],
    hadPhysicalActionReceipt: false,
    hadVisualFrameReceipt: false,
  })

  // Multi-step turn with sense_environment + control_posture_or_expression records factual tool & receipt provenance
  const { recordEnvironmentObservation, subscribeEnvironmentActions } = await import('../../environment-interface/store.js')
  const attrSessionId = 'sim-turn-attr-session'
  setEnvironmentBridgeEnabled(true)
  const unsubscribeAttr = subscribeEnvironmentActions(attrSessionId, () => {})
  try {
    const actionEvents: any[] = []
    let dispatchedCount = 0
    const multiStepExec = {
      executionId: 'exec-turn-attr-2',
      occurrenceId: 'occ-turn-attr-2',
      pendingEvents: () => [],
      dispatch: () => ({ effectId: `eff-attr-${++dispatchedCount}` }),
      events: () => actionEvents,
      task: () => null,
      recordTask: () => {},
      recordFrames: () => {},
      frame: () => null,
      waitForEvent: () => { throw new Error('unexpected wait') },
    } as any
    const richObs: any = {
      id: 'obs-attr-rich',
      environmentId: 'attic-studio',
      adapter: 'ainekio-gateway',
      sessionId: attrSessionId,
      timestamp: new Date().toISOString(),
      capabilities: { actions: ['requestMotion', 'faceExpression'], visual: true, movement: true },
      state: { body: { robotId: 'hw-1', simulated: false, authenticated: true, cameraReady: true } },
      visual: {
        id: 'ainekio-camera-attr-frame-1',
        mimeType: 'image/jpeg',
        timestamp: new Date().toISOString(),
        dataUrl: 'data:image/jpeg;base64,/9j/2gAA/9k=',
      },
    }
    recordEnvironmentObservation(richObs)

    const step1Dispatch = await embodiedToolDispatchNode.execute(
      {
        response: '',
        thinking: '',
        toolCalls: [
          {
            id: 'call_sense_1',
            type: 'function',
            function: { name: 'sense_environment', arguments: JSON.stringify({ inspect_frame: true }) },
          },
          {
            id: 'call_speak_1',
            type: 'function',
            function: { name: 'speak_aloud', arguments: JSON.stringify({ text: 'Checking ahead now.', mode: 'conversation' }) },
          },
        ],
        instruction: 'Look ahead and bow.',
        origin: 'human',
        observation: richObs,
        initialMessages: [{ role: 'user', content: 'Look ahead and bow.' }],
      },
      { username, sessionId: attrSessionId, graphExecution: multiStepExec } as any,
      {},
    )
    for (let idx = 1; idx <= dispatchedCount; idx += 1) {
      actionEvents.push({
        eventId: `evt-vis-${idx}`,
        kind: 'work_result',
        payload: {
          effectId: `eff-attr-${idx}`,
          result: {
            state: 'completed',
            result: {
              visual: richObs.visual,
            },
          },
        },
      })
    }
    const step1Wait = await embodiedToolWaitNode.execute(
      { dispatchState: step1Dispatch.dispatchState, observation: richObs },
      { username, sessionId: attrSessionId, graphExecution: multiStepExec } as any,
      {},
    )
    assert.equal(step1Wait.deliveryContext?.environmentConversationMetadata?.progressUpdate, true)
    assert.equal(step1Wait.deliveryContext?.environmentConversationMetadata?.embodiedTurn?.objectiveStatus, 'in_progress')
    assert.equal(step1Wait.deliveryContext?.environmentConversationMetadata?.embodiedTurn?.hadVisualFrameReceipt, true)

    // Step 2: execute posture + complete_or_park_objective with physical_result receipt
    const step2Dispatch = await embodiedToolDispatchNode.execute(
      {
        response: '',
        thinking: '',
        toolCalls: [
          {
            id: 'call_bow_2',
            type: 'function',
            function: { name: 'control_posture_or_expression', arguments: JSON.stringify({ kind: 'posture', preset: 'bow' }) },
          },
          {
            id: 'call_done_2',
            type: 'function',
            function: {
              name: 'complete_or_park_objective',
              arguments: JSON.stringify({
                status: 'completed',
                summary: 'Inspected ahead and bowed.',
                speak_final: 'All clear ahead—taking a bow for you!',
              }),
            },
          },
        ],
        observation: richObs,
        loopState: step1Wait.loopState,
      },
      { username, sessionId: attrSessionId, graphExecution: multiStepExec } as any,
      {},
    )
    for (const item of step2Dispatch.dispatchState.pendingItems) {
      if (item.actionId) {
        actionEvents.push({
          eventId: `evt-phys-${item.actionId}`,
          kind: 'physical_result',
          actionId: item.actionId,
          payload: {
            feedback: {
              id: `fb-${item.actionId}`,
              actionId: item.actionId,
              type: 'completed',
              timestamp: new Date().toISOString(),
            },
          },
        })
      }
    }
    const step2Wait = await embodiedToolWaitNode.execute(
      { dispatchState: step2Dispatch.dispatchState, observation: richObs },
      { username, sessionId: attrSessionId, graphExecution: multiStepExec } as any,
      {},
    )
    assert.equal(step2Wait.done, true)
    assert.equal(step2Wait.hasFinalReply, true)
    const terminalMeta = step2Wait.deliveryContext?.environmentConversationMetadata
    assert.equal(terminalMeta?.terminalReply, true)
    assert.equal(terminalMeta?.embodiedTurn?.objectiveStatus, 'completed')
    assert.equal(terminalMeta?.embodiedTurn?.stepCount, 2)
    assert.equal(terminalMeta?.embodiedTurn?.hadVisualFrameReceipt, true)
    assert.equal(terminalMeta?.embodiedTurn?.hadPhysicalActionReceipt, true)
    assert.deepEqual(
      terminalMeta?.embodiedTurn?.toolsExecuted?.map((t: any) => ({ tool: t.tool, mode: t.mode, action: t.action, status: t.status })),
      [
        { tool: 'sense_environment', mode: 'inspect_frame', action: undefined, status: 'ok' },
        { tool: 'speak_aloud', mode: 'conversation', action: undefined, status: 'submitted_to_local_playback' },
        { tool: 'control_posture_or_expression', mode: 'posture', action: 'bow', status: 'admitted' },
        { tool: 'complete_or_park_objective', mode: 'completed', action: undefined, status: 'completed' },
      ],
    )
  } finally {
    unsubscribeAttr()
  }
})

test('autonomy tool-free Case A routes unvoiced deliberation to inner thought instead of outward TTS/conversation while human and body_event retain outward delivery and live_body_events drain into role:tool', async () => {
  const { embodiedToolDispatchNode } = await import('./embodied-tool-dispatch.node.js')
  const { embodiedToolWaitNode } = await import('./embodied-tool-wait.node.js')

  // 1. Autonomy Case A (no tool calls) -> inner thought ONLY, zero outward speech or conversation buffer delivery
  const autoDispatch = await embodiedToolDispatchNode.execute(
    {
      origin: 'autonomy',
      instruction: 'Full Auto curiosity wakeup',
      response: 'I have been still for 276 seconds and want to explore around my room.',
      toolCalls: [],
      initialMessages: [
        { role: 'system', content: 'System' },
        { role: 'user', content: '{}' },
      ],
      sessionId: 'auto-case-a-session',
    },
    { username: 'h3-user', sessionId: 'auto-case-a-session' } as any,
    {},
  )
  assert.equal(autoDispatch.hasConversationSpeech, false)
  assert.equal(autoDispatch.speechText, '')
  assert.equal(autoDispatch.hasInnerThoughts, true)
  assert.equal(autoDispatch.innerEntries.length, 1)
  assert.equal(autoDispatch.innerEntries[0].content, 'I have been still for 276 seconds and want to explore around my room.')

  const autoWait = await embodiedToolWaitNode.execute(
    { dispatchState: autoDispatch.dispatchState },
    { username: 'h3-user', sessionId: 'auto-case-a-session' } as any,
    {},
  )
  assert.equal(autoWait.done, true)
  assert.equal(autoWait.hasFinalReply, false, 'Tool-free autonomy deliberation must not write to outward Conversation Buffer')

  // 2. Human & body_event Case A -> retain outward conversation speech delivery
  for (const outwardOrigin of ['human', 'body_event'] as const) {
    const outDispatch = await embodiedToolDispatchNode.execute(
      {
        origin: outwardOrigin,
        instruction: 'hello',
        response: `Outward ${outwardOrigin} reply`,
        toolCalls: [],
        initialMessages: [
          { role: 'system', content: 'System' },
          { role: 'user', content: '{}' },
        ],
        sessionId: 'outward-case-a-session',
      },
      { username: 'h3-user', sessionId: 'outward-case-a-session' } as any,
      {},
    )
    assert.equal(outDispatch.hasConversationSpeech, true)
    assert.equal(outDispatch.speechText, `Outward ${outwardOrigin} reply`)
    const outWait = await embodiedToolWaitNode.execute(
      { dispatchState: outDispatch.dispatchState },
      { username: 'h3-user', sessionId: 'outward-case-a-session' } as any,
      {},
    )
    assert.equal(outWait.hasFinalReply, true)
    assert.equal(outWait.finalReply, `Outward ${outwardOrigin} reply`)
  }

  // 3. Live body_event (rapid_movement) during an active tool step drains into role:'tool' live_body_events
  const waitWithBodyEvent = await embodiedToolWaitNode.execute(
    {
      dispatchState: {
        messages: [
          { role: 'system', content: 'System' },
          { role: 'user', content: '{"origin":"human","request":"pretend you are a cat"}' },
          {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'tc-sense-cat', type: 'function', function: { name: 'sense_environment', arguments: '{}' } }],
          },
        ],
        callHistory: {},
        lastFrameId: null,
        stepCount: 1,
        sessionId: 'cat-live-body-session',
        origin: 'human',
        instruction: 'pretend you are a cat',
        supportsImages: false,
        responseMetadata: {},
        pendingItems: [{
          toolCallId: 'tc-sense-cat',
          toolName: 'sense_environment',
          canonicalKey: 'sense_environment:{}',
          args: {},
          kind: 'immediate',
          immediateResult: { status: 'ok' },
          sessionId: 'cat-live-body-session',
        }],
        terminal: null,
      },
    },
    {
      username: 'h3-user',
      graphExecution: {
        executionId: 'exec-cat-live',
        occurrenceId: 'occ-cat-live',
        pendingEvents: () => [],
        task: () => null,
        recordTask: () => {},
        recordFrames: () => {},
        dispatch: () => ({ effectId: 'eff-unused' }),
        events: () => [{
          eventId: 'be-rapid-1',
          kind: 'body_event',
          createdAt: 1797826668275,
          payload: {
            kind: 'rapid_movement',
            bodyEvent: {
              data: {
                kind: 'rapid_movement',
                rotation_dps: 190.939,
                acceleration_change_g: 0.008,
                tilt_degrees: 3.024,
              },
            },
          },
        }],
        waitForEvent: () => { throw new Error('unexpected wait') },
      } as any,
    } as any,
    {},
  )
  const toolMsg = (waitWithBodyEvent.messages as any[]).find(m => m.role === 'tool')
  const parsedTool = JSON.parse(String(toolMsg.content))
  assert.equal(parsedTool.live_body_events?.length, 1)
  assert.equal(parsedTool.live_body_events[0].event_id, 'be-rapid-1')
  assert.equal(parsedTool.live_body_events[0].kind, 'rapid_movement')
  assert.equal(parsedTool.live_body_events[0].rotation_dps, 190.94)
})

test('delegate_operator(background_agent) gates duplicate in-flight jobs and blocks autonomous unchanged-evidence rumination bypasses', async () => {
  const { embodiedToolDispatchNode } = await import('./embodied-tool-dispatch.node.js')
  const { getBufferPathForUser, loadBufferForUser: readBuf } = await import('../../buffers/conversation-buffer.js')
  const username = 'bg-gov-gate-owner'
  resetUsersDb()
  createUser(username, 'fixture-password', 'owner')
  for (const agentDir of ['inner-curiosity', 'daydreamer']) {
    const cliFile = path.join(root, 'brain', 'agents', agentDir, 'cli.ts')
    fs.mkdirSync(path.dirname(cliFile), { recursive: true })
    fs.writeFileSync(cliFile, '// fixture\n')
  }

  const bufPath = getBufferPathForUser(username, 'conversation')
  fs.mkdirSync(path.dirname(bufPath), { recursive: true })
  const initialBuf = readBuf(username, 'conversation')
  const userTurnMs = Date.now() - 120_000
  initialBuf.messages.push({
    role: 'user',
    content: 'Quiet afternoon.',
    timestamp: userTurnMs,
  } as any)
  initialBuf.lastUpdated = new Date(userTurnMs).toISOString()
  fs.writeFileSync(bufPath, JSON.stringify(initialBuf, null, 2))

  const dispatchBg = async (
    origin: 'human' | 'autonomy',
    toolCalls: Array<{ id: string; agent_id: string; request: string }>,
    executionId = 'exec-bg-caller',
  ) => {
    const dispatched: any[] = []
    const out = await embodiedToolDispatchNode.execute(
      {
        origin,
        instruction: origin === 'human' ? 'run helper' : 'autonomous turn',
        toolCalls: toolCalls.map(tc => ({
          id: tc.id,
          type: 'function',
          function: {
            name: 'delegate_operator',
            arguments: JSON.stringify({ target: 'background_agent', agent_id: tc.agent_id, request: tc.request }),
          },
        })),
      },
      {
        username,
        userId: username,
        graphExecution: {
          executionId,
          occurrenceId: `${executionId}-occ`,
          dispatch: (intent: any) => {
            dispatched.push(intent)
            return { effectId: `eff-bg-${dispatched.length}` }
          },
        } as any,
      },
      {},
    )
    return { out, dispatched }
  }

  // 1. In-flight background agent is rejected across both human and autonomy turns, and same-batch duplicates do not stack
  const queuedInner = manager.enqueue({
    type: 'generic',
    handler: 'agent.inner-curiosity',
    source: 'autonomy',
    username,
    input: { agentId: 'inner-curiosity', usesLLM: true },
    metadata: { selectedAgent: 'inner-curiosity', producer: 'robot-autonomy-controller' },
    maxAttempts: 1,
  })
  try {
    await withUserContext({ username, userId: username, role: 'owner' }, async () => {
      for (const turnOrigin of ['human', 'autonomy'] as const) {
        const res = await dispatchBg(turnOrigin, [
          { id: `tc-inflight-${turnOrigin}`, agent_id: 'inner-curiosity', request: 'ask another private question' },
        ])
        assert.equal(res.dispatched.length, 0)
        assert.equal(res.out.dispatchState.pendingItems[0].immediateResult?.admitted, false)
        assert.equal(res.out.dispatchState.pendingItems[0].immediateResult?.reason, 'in_flight')
      }

      const batchDup = await dispatchBg('human', [
        { id: 'tc-batch-1', agent_id: 'daydreamer', request: 'first daydream' },
        { id: 'tc-batch-2', agent_id: 'daydreamer', request: 'duplicate daydream in same step' },
      ])
      assert.equal(batchDup.dispatched.length, 1, 'Only first daydreamer call in batch may dispatch')
      assert.equal(batchDup.out.dispatchState.pendingItems[0].immediateResult?.admitted, true)
      assert.equal(batchDup.out.dispatchState.pendingItems[1].immediateResult?.admitted, false)
      assert.equal(batchDup.out.dispatchState.pendingItems[1].immediateResult?.reason, 'in_flight')
    })
  } finally {
    manager.cancel(queuedInner.id, 'test cleanup')
  }

  // 2. Completed inner-curiosity run after latest external evidence saturates autonomous delegate_operator
  //    while leaving fresh daydreamer admissible and allowing explicit human requests when not in-flight
  const store = openExecutionStore(username)
  try {
    const completedAtMs = Date.now() - 20_000
    const entered = store.enter(
      username,
      {
        graphId: 'Unified Curiosity Workflow',
        graphHash: 'fixture',
        runtimeVersion: '1',
        checkpointSchemaVersion: 1,
        nodeVersions: {},
      },
      'fixture-inner-curiosity-1',
      { context: { curiosityMode: 'inner' } },
    )
    store.stmt('UPDATE executions SET status = ?, updated_at = ? WHERE execution_id = ?').run(
      'completed',
      completedAtMs,
      entered.executionId,
    )
  } finally {
    store.close()
  }

  await withUserContext({ username, userId: username, role: 'owner' }, async () => {
    const autoSaturated = await dispatchBg('autonomy', [
      { id: 'tc-sat-inner', agent_id: 'inner-curiosity', request: 'ruminate again on unchanged room' },
    ])
    assert.equal(autoSaturated.dispatched.length, 0, 'Autonomous Environment Mode must not bypass saturated_unchanged_evidence')
    assert.equal(autoSaturated.out.dispatchState.pendingItems[0].immediateResult?.admitted, false)
    assert.equal(autoSaturated.out.dispatchState.pendingItems[0].immediateResult?.reason, 'saturated_unchanged_evidence')

    const autoFreshDaydream = await dispatchBg('autonomy', [
      { id: 'tc-fresh-daydream', agent_id: 'daydreamer', request: 'gentle waking daydream' },
    ])
    assert.equal(autoFreshDaydream.dispatched.length, 1, 'Unsaturated enrichment agent remains admissible')
    assert.equal(autoFreshDaydream.out.dispatchState.pendingItems[0].immediateResult?.admitted, true)

    const humanExplicit = await dispatchBg('human', [
      { id: 'tc-human-inner', agent_id: 'inner-curiosity', request: 'explicitly requested inner curiosity' },
    ])
    assert.equal(humanExplicit.dispatched.length, 1, 'Explicit human request is not blocked by autonomous saturation')
    assert.equal(humanExplicit.out.dispatchState.pendingItems[0].immediateResult?.admitted, true)
  })
})

test('DEFAULT_TOOL_LOOP_SYSTEM_PROMPT and EMBODIED_NATIVE_TOOLS clarify physical quadruped actuation vs TTS speech without stage directions, and free-form freestyle_gesture accepts cycles/side', async () => {
  const {
    DEFAULT_TOOL_LOOP_SYSTEM_PROMPT,
    EMBODIED_NATIVE_TOOLS,
  } = await import('../../environment-interface/tool-loop.js')
  const { extractToolMotionIntent } = await import('../../environment-interface/posture-intent.js')

  assert.match(DEFAULT_TOOL_LOOP_SYSTEM_PROMPT, /not a silent task appliance or a text-only roleplay chatbot/)
  assert.match(DEFAULT_TOOL_LOOP_SYSTEM_PROMPT, /voice synthesizer: express physical postures, front-paw waves\/stomps, body gestures, and facial expressions by calling control_posture_or_expression rather than writing \*asterisk\* or \(parenthetical\) stage directions/)
  const postureTool = EMBODIED_NATIVE_TOOLS.find(t => t.function.name === 'control_posture_or_expression')
  const speakTool = EMBODIED_NATIVE_TOOLS.find(t => t.function.name === 'speak_aloud')
  const completeTool = EMBODIED_NATIVE_TOOLS.find(t => t.function.name === 'complete_or_park_objective')
  assert.match(postureTool?.function.description ?? '', /instead of writing \*stage directions\* in text/)
  assert.match(speakTool?.function.description ?? '', /without \*asterisk\* stage directions/)
  assert.match(completeTool?.function.description ?? '', /no \*stage directions\*/)

  const freeWithCycles = extractToolMotionIntent({
    kind: 'freestyle_gesture',
    description: 'Raise front paw and stomp dramatically',
    cycles: 1,
  })
  assert.equal(freeWithCycles.error, undefined)
  assert.equal(freeWithCycles.intent, undefined)
  assert.equal(freeWithCycles.freeFormDescription, 'Raise front paw and stomp dramatically')

  const numericAngleWithCycles = extractToolMotionIntent({
    kind: 'freestyle_gesture',
    description: 'tilt head 15 degrees',
    cycles: 3,
  })
  assert.equal(numericAngleWithCycles.error, undefined)
  assert.equal(numericAngleWithCycles.freeFormDescription, 'tilt head 15 degrees (3 cycles)')

  const nonEnglishWithCycles = extractToolMotionIntent({
    kind: 'freestyle_gesture',
    description: 'saludo rápido con la pata',
    side: 'right',
    cycles: 2,
  })
  assert.equal(nonEnglishWithCycles.error, undefined)
  assert.equal(nonEnglishWithCycles.freeFormDescription, 'saludo rápido con la pata (right side, 2 cycles)')

  const expectedDslDesc = "Optional compact freestyle-dsl-v1 semicolon script (e.g. 'face happy; knead fl+fr z=26 n=3 hz=1.8; hold 0.4') for <2ms multi-beat choreography; prefer description when unsure of exact DSL syntax."
  const postureProps = (postureTool?.function.parameters?.properties ?? {}) as Record<string, Record<string, unknown>>
  assert.equal(postureProps.dsl?.type, 'string')
  assert.equal(postureProps.dsl?.description, expectedDslDesc)
  assert.equal(DEFAULT_TOOL_LOOP_SYSTEM_PROMPT.includes('freestyle-dsl-v1'), false, 'System prompt stays unbloated')

  const dslExtracted = extractToolMotionIntent({
    kind: 'freestyle_gesture',
    dsl: 'face happy; knead fl+fr z=26 n=3 hz=1.8; hold 0.4',
    description: 'kneading biscuits',
    cycles: 3,
  })
  assert.equal(dslExtracted.error, undefined)
  assert.equal(dslExtracted.intent, undefined)
  assert.equal(dslExtracted.dsl, 'face happy; knead fl+fr z=26 n=3 hz=1.8; hold 0.4')
  assert.equal(dslExtracted.freeFormDescription, 'kneading biscuits')
})

test('embodied_tool_wait validates freshPerception visual TTL at receipt arrival (event.createdAt) so slow parallel MoGe-2 depthDemand never falsely marks a fresh JPEG visual_unavailable', async () => {
  const { embodiedToolDispatchNode } = await import('./embodied-tool-dispatch.node.js')
  const { embodiedToolWaitNode } = await import('./embodied-tool-wait.node.js')
  const {
    recordEnvironmentObservation,
    setEnvironmentBridgeEnabled,
    subscribeEnvironmentActions,
  } = await import('../../environment-interface/store.js')

  const sessionId = 'p4-ttl-race-fix'
  setEnvironmentBridgeEnabled(true)
  const unsubscribe = subscribeEnvironmentActions(sessionId, () => {})
  try {
    // Capture occurred 15 seconds ago in wall-clock time because parallel MoGe-2 cold load took 15s,
    // while freshPerception work_result arrived 420ms after capture (well inside the 2.5s expiresAt TTL).
    const baseCaptureMs = Date.now() - 15_000
    const capturedIso = new Date(baseCaptureMs).toISOString()
    const expiresIso = new Date(baseCaptureMs + 2_500).toISOString()
    const freshReceiptAtMs = baseCaptureMs + 420
    const depthReceiptAtMs = baseCaptureMs + 14_500
    const validTinyJpeg = 'data:image/jpeg;base64,/9j/2gAA/9k='
    const frameId = 'ainekio-camera-a40fa315-ainekio-p4-e6ebe5-5-35'

    const obs: any = {
      environmentId: 'ainekio',
      adapter: 'ainekio-gateway',
      sessionId,
      timestamp: new Date().toISOString(),
      capabilities: { actions: ['move', 'stop', 'captureImage'], visual: true },
      state: {
        adapterConnected: true,
        body: { authenticated: true, cameraReady: true, robotId: 'ainekio-p4-e6ebe5' },
        activeMovementUpdates: { gatewayInstance: 'a40fa315' },
        gateway: { robots: { 'ainekio-p4-e6ebe5': { epoch: 5, connection_state: 'online' } } },
      },
    }
    recordEnvironmentObservation(obs)

    const retainedFrames = new Map<string, any>()
    const dispatches: any[] = []
    const execCtx: any = {
      executionId: 'exec-ttl-race',
      occurrenceId: 'occ-ttl-race',
      task: () => null,
      recordTask: () => {},
      recordFrames: (frames: any[]) => {
        for (const f of frames) if (f?.id) retainedFrames.set(f.id, f)
      },
      frame: (id: string) => retainedFrames.get(id) ?? null,
      dispatch: (intent: any) => {
        const effectId = `eff-ttl-${dispatches.length + 1}`
        dispatches.push({ effectId, ...intent })
        return { effectId }
      },
    }

    const disp = await embodiedToolDispatchNode.execute(
      {
        toolCalls: [{
          id: 'tc_boot_inspect',
          type: 'function',
          function: { name: 'sense_environment', arguments: JSON.stringify({ inspect_frame: true, curiosity_sectors: true }) },
        }],
        sessionId,
        observation: obs,
        origin: 'body_event',
        supportsImages: true,
      },
      { username: 'ttl-owner', sessionId, graphExecution: execCtx } as any,
      {},
    )
    const freshDisp = dispatches.find(d => d.payload?.input?.vision?.operation === 'freshPerception')
    const depthDisp = dispatches.find(d => d.payload?.input?.vision?.operation === 'depthDemand')
    assert.ok(freshDisp && depthDisp)

    const waitRes = await embodiedToolWaitNode.execute(
      { dispatchState: disp.dispatchState },
      {
        username: 'ttl-owner',
        sessionId,
        graphExecution: {
          ...execCtx,
          pendingEvents: () => [],
          waitForEvent: () => { throw new Error('unexpected wait') },
          events: () => [
            {
              eventId: 'ev-fresh',
              kind: 'work_result',
              createdAt: freshReceiptAtMs,
              payload: {
                effectId: freshDisp.effectId,
                result: {
                  state: 'completed',
                  result: {
                    vision: {
                      operation: 'freshPerception',
                      frameId,
                      perception: {
                        version: 1,
                        gatewayInstance: 'a40fa315',
                        robotId: 'ainekio-p4-e6ebe5',
                        epoch: 5,
                        frameCounter: 35,
                        timeBasis: 'gateway_receipt',
                        observedAt: capturedIso,
                        expiresAt: expiresIso,
                        backend: 'rtdetrv2+sface',
                        model: 'person-identity',
                        summary: '0 people',
                        objects: [],
                        uncertainties: [],
                      },
                    },
                    visual: {
                      id: frameId,
                      timestamp: capturedIso,
                      mimeType: 'image/jpeg',
                      dataUrl: validTinyJpeg,
                      source: 'robot-camera',
                    },
                  },
                },
              },
            },
            {
              eventId: 'ev-depth',
              kind: 'work_result',
              createdAt: depthReceiptAtMs,
              payload: {
                effectId: depthDisp.effectId,
                result: {
                  state: 'completed',
                  result: { vision: { operation: 'depthDemand', enabled: true } },
                },
              },
            },
          ],
        },
      } as any,
      {},
    )

    const toolMsg = (waitRes.messages as any[]).find(m => m.role === 'tool' && m.tool_call_id === 'tc_boot_inspect')
    assert.ok(toolMsg)
    const textBlock = Array.isArray(toolMsg.content)
      ? toolMsg.content.find((part: any) => part.type === 'text')?.text
      : toolMsg.content
    const parsed = JSON.parse(String(textBlock))
    assert.equal(parsed.frame_id, frameId)
    assert.equal(parsed.visual_unavailable, undefined, 'Fresh JPEG at receipt time must not expire during parallel MoGe-2 cold load')
    assert.equal(retainedFrames.get(frameId)?.dataUrl, validTinyJpeg)
  } finally {
    unsubscribe()
  }
})

test('Slice 2 floor-incident repairs: relative_turn direction/speed normalization, <0.35m pre-dispatch refusal, and SpatialCuriosity human scoping', async () => {
  const { embodiedToolDispatchNode } = await import('./embodied-tool-dispatch.node.js')
  const { embodiedToolWaitNode } = await import('./embodied-tool-wait.node.js')
  const { buildToolLoopInitialUserMessage } = await import('../../environment-interface/tool-loop.js')
  const {
    recordEnvironmentObservation,
    setEnvironmentBridgeEnabled,
    subscribeEnvironmentActions,
  } = await import('../../environment-interface/store.js')
  const sessionId = 'slice2-floor-repairs'
  const nowIso = new Date().toISOString()
  const expIso = new Date(Date.now() + 15_000).toISOString()
  setEnvironmentBridgeEnabled(true)
  const unsubscribe = subscribeEnvironmentActions(sessionId, () => {})
  try {
    const blockedObs = {
      sessionId,
      environmentId: 'env-slice2',
      adapter: 'ainekio-gateway',
      timestamp: nowIso,
      capabilities: {
        actions: ['move', 'stop', 'requestMotion', 'faceExpression', 'captureImage'],
        visual: true,
        movement: true,
        locomotion: { commands: ['walk'], goalKinds: ['distance', 'relativeTurn', 'approach'] },
      },
      state: {
        adapterConnected: true,
        body: { authenticated: true, cameraReady: true, motionAvailable: true, robotId: 'ainekio-p4' },
        spatialCuriosity: {
          currentSector: 1,
          headingDeg: 45,
          sectors: Array.from({ length: 8 }, (_, idx) => ({
            sector: idx,
            headingDeg: idx * 45,
            observed: idx === 1,
            freeFloorMeters: idx === 5 ? 0.2 : 1.2,
          })),
          blockedSectors: [{ sector: 5, freeFloorMeters: 0.2 }],
          openSectors: [{ sector: 1, freeFloorMeters: 1.2 }],
        },
        locomotionMeasurement: {
          yaw: { available: true, degrees: 45, observedAt: nowIso },
          position: {
            available: true,
            frameCurrent: true,
            observedAt: nowIso,
            expiresAt: expIso,
            xMetres: 0,
            yMetres: 0,
            headingDegrees: 45,
            depthSpatial: {
              schema: 'ainekio-depth-grid-v1',
              available: true,
              rows: 8,
              columns: 8,
              values: new Array(64).fill(0.22),
              valid: new Array(64).fill(true),
            },
            egocentricObstacleRing: {
              schema: 'ainekio-egocentric-ring-v1',
              available: true,
              sectors: [
                { sector: 0, centerBearingDeg: 0, distanceMetres: 0.22, ageSeconds: 0.3, inCurrentFov: true },
                { sector: 6, centerBearingDeg: 180, distanceMetres: 0.28, ageSeconds: 1.0, inCurrentFov: false },
              ],
            },
          },
        },
      },
    } as any
    recordEnvironmentObservation(blockedObs)

    // 1. Human envelope omits robot.curiosity, while autonomy envelope includes it
    const humanEnv = JSON.parse(buildToolLoopInitialUserMessage({
      origin: 'human',
      speaker: 'Greg',
      request: 'Pretend you are in a dance club',
      observation: blockedObs,
      timestamp: nowIso,
    }))
    assert.equal(humanEnv.robot.curiosity, undefined, 'Human turn must not inject SpatialCuriosity unvisited_turns')
    const autoEnv = JSON.parse(buildToolLoopInitialUserMessage({
      origin: 'autonomy',
      request: 'Explore unvisited sectors',
      observation: blockedObs,
      timestamp: nowIso,
    }))
    assert.ok(autoEnv.robot.curiosity, 'Autonomy turn preserves SpatialCuriosity')

    const dispatchedEffects: string[] = []
    const mockExec = {
      executionId: 'exec-slice2',
      occurrenceId: 'occ-slice2',
      events: () => dispatchedEffects.map((effectId, idx) => ({
        eventId: `ev-slice2-${idx}`,
        kind: 'work_result',
        createdAt: Date.now(),
        payload: {
          effectId,
          result: { state: 'completed', result: { vision: { operation: 'depthDemand', enabled: true } } },
        },
      })),
      pendingEvents: () => [],
      waitForEvent: () => { throw new Error('unexpected wait') },
      task: () => null,
      recordTask: () => {},
      recordFrames: () => {},
      frame: () => null,
      dispatch: () => {
        const effectId = `eff-slice2-${dispatchedEffects.length}`
        dispatchedEffects.push(effectId)
        return { effectId }
      },
    }

    // 2. relative_turn honors direction: 'right' with positive degrees: 90 -> -90 deg, and fractional speed: 0.35 -> 35%
    const turnDisp = await embodiedToolDispatchNode.execute(
      {
        initialMessages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'turn right 90' }],
        toolCalls: [{
          id: 'tc_turn_right_90',
          type: 'function',
          function: {
            name: 'move_body',
            arguments: JSON.stringify({ mode: 'relative_turn', degrees: 90, direction: 'right', speed: 0.35 }),
          },
        }],
        origin: 'human',
        sessionId,
        observation: blockedObs,
      },
      { username: 'slice2-user', sessionId, graphExecution: mockExec } as any,
      {},
    )
    const turnStep = turnDisp.dispatchState.pendingItems[0]?.activeTaskProgram?.steps[0] as any
    assert.equal(turnStep.action.direction, 'right')
    assert.equal(turnStep.action.speed, 35)
    assert.equal(turnStep.action.locomotionGoal.degrees, -90)

    // 3. Pre-dispatch < 0.35m refusal blocks forward walk AND backward walk, attributing consecutive_locomotion_stalls
    const blockedDisp = await embodiedToolDispatchNode.execute(
      {
        initialMessages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'walk' }],
        toolCalls: [
          {
            id: 'tc_fwd_blocked',
            type: 'function',
            function: { name: 'move_body', arguments: JSON.stringify({ mode: 'walk', direction: 'forward', meters: 0.5 }) },
          },
          {
            id: 'tc_back_blocked',
            type: 'function',
            function: { name: 'move_body', arguments: JSON.stringify({ mode: 'walk', direction: 'backward', meters: 0.5 }) },
          },
          {
            id: 'tc_sense_human_default',
            type: 'function',
            function: { name: 'sense_environment', arguments: JSON.stringify({}) },
          },
          {
            id: 'tc_sense_human_explicit',
            type: 'function',
            function: { name: 'sense_environment', arguments: JSON.stringify({ curiosity_sectors: true }) },
          },
        ],
        origin: 'human',
        sessionId,
        observation: blockedObs,
      },
      { username: 'slice2-user', sessionId, graphExecution: mockExec } as any,
      {},
    )
    const blockedWait = await embodiedToolWaitNode.execute(
      { dispatchState: blockedDisp.dispatchState },
      { username: 'slice2-user', sessionId, graphExecution: mockExec } as any,
      {},
    )
    const toolById = (id: string) => JSON.parse(
      String((blockedWait.messages as any[]).find(m => m.role === 'tool' && m.tool_call_id === id)?.content),
    )
    const fwdReceipt = toolById('tc_fwd_blocked')
    assert.equal(fwdReceipt.status, 'obstacle_blocked')
    assert.equal(fwdReceipt.reason, 'forward_obstacle_too_close')
    assert.equal(fwdReceipt.clearance_m, 0.22)
    assert.equal(fwdReceipt.consecutive_locomotion_stalls, 1)

    const backReceipt = toolById('tc_back_blocked')
    assert.equal(backReceipt.status, 'obstacle_blocked')
    assert.equal(backReceipt.reason, 'rear_obstacle_too_close')
    assert.equal(backReceipt.rear_clearance_m, 0.28)
    assert.equal(backReceipt.obstructed_rear_sector, 5)
    assert.equal(backReceipt.consecutive_locomotion_stalls, 2)

    assert.equal(toolById('tc_sense_human_default').curiosity, undefined, 'Human sense_environment without curiosity_sectors omits curiosity')
    assert.ok(toolById('tc_sense_human_explicit').curiosity, 'Explicit sense_environment(curiosity_sectors: true) includes curiosity')
  } finally {
    unsubscribe()
  }
})

test('Slice 3B: companion inner thoughts stamp source:agent, emit same-step innerSpeechText alongside outward speech, and strip *asterisk* stage directions', async () => {
  const { embodiedToolDispatchNode } = await import('./embodied-tool-dispatch.node.js')
  const { DEFAULT_TOOL_LOOP_SYSTEM_PROMPT } = await import('../../environment-interface/tool-loop.js')
  const { stripAssistantStageDirections } = await import('../../environment-interface/coarticulation.js')

  assert.match(
    DEFAULT_TOOL_LOOP_SYSTEM_PROMPT,
    /on origin="autonomy" turns, plain text without tool calls stays an unvoiced inner thought, so use speak_aloud\(mode="conversation"\) or complete_or_park_objective\(speak_final=\.\.\.\) whenever speaking aloud to someone\./,
  )

  // Unit-check stage direction stripping while preserving **bold**
  assert.equal(
    stripAssistantStageDirections('*strolls forward a few steps*\nHello **Greg**!', false),
    'Hello **Greg**!',
  )
  assert.equal(
    stripAssistantStageDirections('*strolls forward a few steps*', false),
    '',
  )
  assert.equal(
    stripAssistantStageDirections('Hi *tilts head* **there**!', true),
    'Hi **there**!',
  )

  // 1. Same-step speak_aloud(mode="inner") + speak_aloud(mode="conversation") + *stage direction* in response
  const sameStep = await embodiedToolDispatchNode.execute(
    {
      initialMessages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }],
      response: '*strolls forward a few steps*',
      thinking: 'Notice Greg waving near the desk.',
      toolCalls: [
        {
          id: 'tc_inner_1',
          type: 'function',
          function: {
            name: 'speak_aloud',
            arguments: JSON.stringify({ text: 'Greg looks ready to test.', mode: 'inner' }),
          },
        },
        {
          id: 'tc_out_1',
          type: 'function',
          function: {
            name: 'speak_aloud',
            arguments: JSON.stringify({ text: 'Hey Greg, ready when you are!', mode: 'conversation' }),
          },
        },
      ],
      origin: 'human',
      sessionId: 'robot-slice3b',
    },
    {
      username: 'slice3b-user',
      sessionId: 'robot-slice3b',
      graphExecution: {
        executionId: 'exec-slice3b',
        occurrenceId: 'occ-slice3b',
        events: () => [],
        pendingEvents: () => [],
        waitForEvent: () => { throw new Error('unexpected') },
        task: () => null,
        recordTask: () => {},
        recordFrames: () => {},
        frame: () => null,
        dispatch: () => ({ effectId: 'eff-1' }),
      },
    } as any,
    {},
  )

  assert.equal(sameStep.hasConversationSpeech, true)
  assert.equal(sameStep.speechText, 'Hey Greg, ready when you are!', 'Stage direction line *strolls forward* is stripped from outward speech')
  assert.equal(sameStep.innerSpeechText, 'Greg looks ready to test.', 'Same-step innerSpeechText is preserved instead of blanked by hasConversationSpeech')
  assert.equal(sameStep.speechBeats.length, 1)
  assert.equal(sameStep.speechBeats[0]?.text, 'Hey Greg, ready when you are!')
  const thoughtEntries = (sameStep.innerEntries as any[]).filter(e => e.role === 'thought')
  const reasoningEntries = (sameStep.innerEntries as any[]).filter(e => e.role === 'reasoning')
  assert.equal(thoughtEntries.length, 1)
  assert.equal(thoughtEntries[0]?.meta?.source, 'agent')
  assert.equal(thoughtEntries[0]?.meta?.type, 'inner_thought')
  assert.equal(reasoningEntries[0]?.meta?.source, 'agent')
  assert.equal(reasoningEntries[0]?.meta?.type, 'reasoning')

  // 2. Tool-free origin="autonomy" plain text stays a private companion thought with source='agent'
  const autoThought = await embodiedToolDispatchNode.execute(
    {
      initialMessages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'auto' }],
      response: 'The corner by the desk is quiet right now.',
      thinking: '',
      toolCalls: [],
      origin: 'autonomy',
      sessionId: 'robot-slice3b',
    },
    { username: 'slice3b-user', sessionId: 'robot-slice3b' } as any,
    {},
  )
  assert.equal(autoThought.hasConversationSpeech, false)
  assert.equal(autoThought.speechText, '')
  assert.equal(autoThought.innerSpeechText, 'The corner by the desk is quiet right now.')
  assert.equal(autoThought.innerEntries.length, 1)
  assert.equal(autoThought.innerEntries[0]?.role, 'thought')
  assert.equal(autoThought.innerEntries[0]?.meta?.source, 'agent')
  assert.equal(autoThought.innerEntries[0]?.meta?.type, 'inner_thought')

  // 3. composeTarget="inner" reply stamps source='agent' and routes strictly through innerEntries / innerSpeechText
  const innerReply = await embodiedToolDispatchNode.execute(
    {
      initialMessages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'inner ping' }],
      response: 'Hearing your quiet thought clearly.',
      thinking: '',
      toolCalls: [],
      origin: 'human',
      sessionId: 'robot-slice3b',
    },
    { username: 'slice3b-user', sessionId: 'robot-slice3b', composeTarget: 'inner' } as any,
    {},
  )
  assert.equal(innerReply.hasConversationSpeech, false)
  assert.equal(innerReply.innerSpeechText, 'Hearing your quiet thought clearly.')
  assert.equal(innerReply.innerEntries[0]?.role, 'thought')
  assert.equal(innerReply.innerEntries[0]?.meta?.source, 'agent')
})

test('Slice A: factual humanPresence projection across Stages 1-4 without mutating messages[0] or blockStride:8 prefix, and stationary depthDemand suspension', async () => {
  const { embodiedToolDispatchNode } = await import('./embodied-tool-dispatch.node.js')
  const { embodiedToolWaitNode } = await import('./embodied-tool-wait.node.js')
  const { executeToolLoopContextInit } = await import('./context-tool-loop-init.js')
  const {
    DEFAULT_TOOL_LOOP_SYSTEM_PROMPT,
    EMBODIED_NATIVE_TOOLS,
  } = await import('../../environment-interface/tool-loop.js')
  const {
    dispatchEnvironmentVisualReads,
    getActiveEnvironmentDepthConsumer,
    recordEnvironmentObservation,
    recordEnvironmentVisualReadResult,
    subscribeEnvironmentActions,
    writeEnvironmentBridgeState,
  } = await import('../../environment-interface/store.js')
  const {
    evolveHomeostaticAffect,
    readForegroundMindState,
    recordHumanPresenceInForegroundMind,
  } = await import('../../subconscious-governor/foreground-mind.js')
  const { getProfilePaths } = await import('../../storage/paths.js')

  // 1. Baseline schema & system prompt check (zero companion_stance / stance_note / behavioral steering bullet)
  const termSchema = EMBODIED_NATIVE_TOOLS.find(t => t.function.name === 'complete_or_park_objective')!
  const termProps = termSchema.function.parameters!.properties as Record<string, any>
  assert.deepEqual(Object.keys(termProps), ['status', 'summary', 'evidence_frame_id', 'next_hint', 'speak_final'])
  assert.equal(DEFAULT_TOOL_LOOP_SYSTEM_PROMPT.includes('companion_stance'), false)

  const sliceAUser = 'slice-a-familiar-owner'
  createUser(sliceAUser, 'fixture-password', 'standard')
  const sliceASession = 'slice-a-robot-session'
  const baseNowIso = '2026-12-30T19:00:00.000Z'
  const obs = {
    id: 'obs-slice-a-1',
    sessionId: sliceASession,
    environmentId: 'loft-studio',
    adapter: 'ainekio-gateway',
    timestamp: baseNowIso,
    capabilities: { actions: ['move', 'requestMotion', 'captureImage', 'faceExpression', 'stop'] },
    state: {
      adapterConnected: true,
      body: { authenticated: true, robotId: 'ainekio-v2', cameraReady: true, motionAvailable: true, stance: 'sit' },
      spatialCuriosity: { currentSector: 2, headingDeg: 90, secondsStationary: 30, sectors: [{ sector: 2, observed: true }] },
    },
  }

  writeEnvironmentBridgeState({ enabled: true, updatedAt: baseNowIso, sessions: {}, feedback: [] })
  const unsub = subscribeEnvironmentActions(sliceASession, () => {})
  const execStore = openExecutionStore(sliceAUser)
  const waitRecord = execStore.create(sliceAUser, {
    graphId: 'slice-a-wait-depth',
    graphHash: 'slice-a-v1',
    runtimeVersion: 'fixture',
    checkpointSchemaVersion: 1,
    nodeVersions: {},
  })
  execStore.db.prepare("UPDATE executions SET status='waiting' WHERE execution_id=?").run(waitRecord.executionId)

  const profileModelsPath = path.join(getProfilePaths(sliceAUser).etc, 'models.json')
  fs.mkdirSync(path.dirname(profileModelsPath), { recursive: true })
  const baseModelsJson = JSON.parse(fs.readFileSync(path.join(repo, 'etc/models.json'), 'utf8'))
  const writeProfileModelsStage = (includePersonaSummary: boolean) => {
    fs.writeFileSync(
      profileModelsPath,
      JSON.stringify({
        ...baseModelsJson,
        globalSettings: { ...(baseModelsJson.globalSettings ?? {}), includePersonaSummary },
      }),
    )
  }

  try {
    recordEnvironmentObservation(obs as any)

    // 2. Stationary MoGe-2 depthDemand suspension on non-terminal Embodied Tool Wait -> Embodied Reasoning Loop boundary
    manager.enqueue({
      type: 'generic',
      handler: 'environment.visual-read',
      resource: 'environment-depth-acquire:slice-a-depth',
      source: 'environment',
      username: sliceAUser,
      input: {
        sessionId: sliceASession,
        depthExecutionId: waitRecord.executionId,
        vision: { operation: 'depthDemand', consumerId: 'slice-a-depth', enabled: true },
      },
    })
    const [acq] = dispatchEnvironmentVisualReads(sliceASession, 'slice-a-conn')
    assert.equal(acq.enabled, true)
    recordEnvironmentVisualReadResult({ ...acq, vision: { enabled: true } })
    assert.equal(getActiveEnvironmentDepthConsumer(sliceASession, waitRecord.executionId), 'slice-a-depth')

    const midStepDispatch = await embodiedToolDispatchNode.execute(
      {
        initialMessages: [{ role: 'system', content: DEFAULT_TOOL_LOOP_SYSTEM_PROMPT }, { role: 'user', content: '{"origin":"autonomy"}' }],
        response: '',
        thinking: 'Think quietly before deciding.',
        toolCalls: [{ id: 'tc_inner_sa', type: 'function', function: { name: 'speak_aloud', arguments: JSON.stringify({ text: 'Greg is reading nearby.', mode: 'inner' }) } }],
        origin: 'autonomy',
        sessionId: sliceASession,
      },
      { username: sliceAUser, sessionId: sliceASession } as any,
      {},
    )
    const midStepWait = await embodiedToolWaitNode.execute(
      { dispatchState: midStepDispatch.dispatchState },
      {
        username: sliceAUser,
        sessionId: sliceASession,
        graphExecution: {
          executionId: waitRecord.executionId,
          occurrenceId: 'occ-sa-1',
          events: () => [],
          pendingEvents: () => [],
          waitForEvent: () => { throw new Error('unexpected wait') },
          task: () => null,
          recordTask: () => {},
          recordFrames: () => {},
          frame: () => null,
        },
      } as any,
      {},
    )
    assert.equal(midStepWait.hasMoreSteps, true)
    assert.equal(
      getActiveEnvironmentDepthConsumer(sliceASession, waitRecord.executionId),
      undefined,
      'Stationary non-terminal Embodied Tool Wait -> Embodied Reasoning Loop turn must suspend active depthDemand',
    )
    const [rel] = dispatchEnvironmentVisualReads(sliceASession, 'slice-a-conn')
    assert.ok(rel && rel.enabled === false)
    recordEnvironmentVisualReadResult({ ...rel, vision: { enabled: false } })

    // 3. Seed raw factual humanPresence (zero decay curves or scripted affect deductions)
    evolveHomeostaticAffect(sliceAUser, {}, 0, undefined, { persistToDisk: true })
    recordHumanPresenceInForegroundMind(sliceAUser, {
      personName: 'Greg',
      relationship: 'owner',
      currentlyVisible: false,
      lastSeenAt: '2026-12-30T18:58:00.000Z',
      lastHeardAt: '2026-12-30T18:57:00.000Z',
      egocentricBearingDeg: 35,
      worldDirectionDeg: 125,
      rangeMeters: 1.4,
      unansweredAutonomousCount: 1,
    })

    const termDispatch = await embodiedToolDispatchNode.execute(
      {
        loopState: midStepWait.loopState,
        response: '',
        thinking: 'Conclude episode with spoken check-in.',
        toolCalls: [{
          id: 'tc_term_sa',
          type: 'function',
          function: {
            name: 'complete_or_park_objective',
            arguments: JSON.stringify({
              status: 'completed',
              summary: 'Checked the studio corner.',
              speak_final: 'All quiet over here.',
            }),
          },
        }],
        origin: 'autonomy',
        sessionId: sliceASession,
      },
      { username: sliceAUser, sessionId: sliceASession } as any,
      {},
    )
    const termWait = await embodiedToolWaitNode.execute(
      { dispatchState: termDispatch.dispatchState },
      {
        username: sliceAUser,
        sessionId: sliceASession,
        currentTime: baseNowIso,
        graphExecution: {
          executionId: waitRecord.executionId,
          occurrenceId: 'occ-sa-2',
          events: () => [],
          pendingEvents: () => [],
          waitForEvent: () => { throw new Error('unexpected wait') },
          task: () => null,
          recordTask: () => {},
          recordFrames: () => {},
          frame: () => null,
        },
      } as any,
      {},
    )
    assert.equal(termWait.done, true)

    // 4. Raw factual humanPresence projection across Stage 1-2 (includePersonaSummary: true) AND compact Stage 3-4 (includePersonaSummary: false)
    // while keeping messages[0] and blockStride:8 historical dialogue prefix byte-identical across turns!
    const history8 = [
      ...Array.from({ length: 8 }, (_, idx) => ({
        role: idx % 2 === 0 ? 'user' : 'assistant',
        content: `Dialogue turn ${idx + 1}`,
        timestamp: new Date(Date.parse('2026-12-30T18:40:00.000Z') + idx * 5_000).toISOString(),
        meta: {},
      })),
      {
        role: 'assistant',
        content: 'Quiet autonomous check-in.',
        timestamp: '2026-12-30T18:41:00.000Z',
        meta: { origin: 'autonomy' },
      },
    ]

    writeProfileModelsStage(true)
    const stage1TurnA = await executeToolLoopContextInit(
      {
        origin: 'autonomy',
        instruction: 'Autonomous state snapshot.',
        personaText: 'Ainekio is a watchful quadruped companion.',
        observation: obs,
        conversationHistory: history8,
      },
      { username: sliceAUser, sessionId: sliceASession, currentTime: '2026-12-30T19:00:10.000Z' } as any,
    )
    const stage1EnvA = JSON.parse(String(stage1TurnA.loopMessages.at(-1)!.content))
    assert.equal(stage1EnvA.persona_prompt, 'Ainekio is a watchful quadruped companion.')
    assert.equal(stage1EnvA.companion?.foreground_mind?.humanPresence?.person, 'Greg')
    assert.equal(stage1EnvA.companion?.foreground_mind?.humanPresence?.visible, false)
    assert.equal(stage1EnvA.companion?.foreground_mind?.humanPresence?.egocentricBearingDeg, 35)
    assert.equal(stage1EnvA.companion?.foreground_mind?.humanPresence?.secondsSinceLastSeen, 130)
    assert.equal(stage1EnvA.companion?.foreground_mind?.humanPresence?.unansweredAutonomousCount, 1)

    // Rotate robot heading from 90° to 70° (worldDirectionDeg = 125° -> new IMU-compensated egocentricBearingDeg = 55°)
    // and add a fresh user reply (resetting unansweredAutonomousCount to 0) while preserving messages[0] & blockStride:8 prefix!
    const obsRotated = {
      ...obs,
      state: {
        ...obs.state,
        spatialCuriosity: { ...obs.state.spatialCuriosity, headingDeg: 70 },
      },
    }
    writeProfileModelsStage(false)
    const stage3TurnA = await executeToolLoopContextInit(
      {
        origin: 'autonomy',
        instruction: 'Autonomous state snapshot.',
        personaText: 'Ainekio is a watchful quadruped companion.',
        observation: obs,
        conversationHistory: history8,
      },
      { username: sliceAUser, sessionId: sliceASession, currentTime: '2026-12-30T19:00:30.000Z' } as any,
    )
    const stage3TurnB = await executeToolLoopContextInit(
      {
        origin: 'autonomy',
        instruction: 'Autonomous state snapshot.',
        personaText: 'Ainekio is a watchful quadruped companion.',
        observation: obsRotated,
        conversationHistory: [
          ...history8,
          { role: 'user', content: 'Hold on one sec', timestamp: '2026-12-30T19:00:40.000Z' },
          { role: 'assistant', content: 'Holding steady.', timestamp: '2026-12-30T19:00:45.000Z' },
        ],
      },
      { username: sliceAUser, sessionId: sliceASession, currentTime: '2026-12-30T19:01:05.000Z' } as any,
    )
    assert.equal(
      stage3TurnA.loopMessages[0].content,
      stage3TurnB.loopMessages[0].content,
      'Stage 3-4 messages[0] (<|im_start|>system) must stay byte-identical across turns',
    )
    const sharedPrefixLen = Math.min(stage3TurnA.loopMessages.length - 1, stage3TurnB.loopMessages.length - 1)
    assert.ok(sharedPrefixLen >= 5)
    assert.deepEqual(
      stage3TurnA.loopMessages.slice(1, sharedPrefixLen),
      stage3TurnB.loopMessages.slice(1, sharedPrefixLen),
      'Stage 3-4 blockStride:8 historical dialogue prefix must stay byte-identical across turns',
    )
    const stage3EnvA = JSON.parse(String(stage3TurnA.loopMessages.at(-1)!.content))
    const stage3EnvB = JSON.parse(String(stage3TurnB.loopMessages.at(-1)!.content))
    assert.equal(stage3EnvA.persona_prompt, undefined, 'Stage 3-4 omits full persona_prompt while retaining compact companion projection')
    assert.equal(stage3EnvA.companion?.foreground_mind?.humanPresence?.person, 'Greg')
    assert.equal(stage3EnvA.companion?.foreground_mind?.humanPresence?.egocentricBearingDeg, 35)
    assert.equal(stage3EnvB.companion?.foreground_mind?.humanPresence?.egocentricBearingDeg, 55)
    assert.equal(stage3EnvB.companion?.foreground_mind?.humanPresence?.unansweredAutonomousCount, 0)
  } finally {
    execStore.close()
    unsub()
  }
})
