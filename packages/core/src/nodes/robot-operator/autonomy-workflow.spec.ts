import { parseContext } from '../../context-serialization.js'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after, mock } from 'node:test'
import type { NodeExecutor } from '../types.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-autonomy-workflow-'))
process.env.METAHUMAN_ROOT = root
globalThis.fetch = async () => { throw new Error('No network or robot dispatch in autonomy workflow tests') }
const { eventBus } = await import('../../infrastructure/event-bus/client.js')
eventBus.disconnect()
const { setAuditEnabled } = await import('../../audit.js')
setAuditEnabled(false)
const { executeGraph } = await import('../../graph-executor.js')
const { nodeRegistry, nodeExecutors } = await import('../index.js')
const { selectedEnvironmentRoutes } = await import('../environment/context-routing.js')
const { environmentContextBuilderNode } = await import('../environment/context-builder.node.js')
const { prepareConversationEntries } = await import('../output/conversation-buffer.node.js')
const { environmentConversationResultNode } = await import('../environment/conversation.node.js')
const graph = JSON.parse(fs.readFileSync(new URL('../../../../../etc/cognitive-graphs/environment-mode.json', import.meta.url), 'utf8'))
const timestamp = '2026-10-08T18:00:00.000Z'
const plannerDecision = { observed: 'The body is idle.', instruction: 'Perform a bow.', reason: 'Selected by the controller.', decidedAt: timestamp }
const robotObserver = { cycleId: 'fixture-cycle', step: 1, triggerSource: 'autonomy', requestedBy: 'robot-autonomy-controller', graph: 'environment' }
const observation = { adapter: 'fixture', environmentId: 'fixture', sessionId: 'fixture-body', timestamp,
  capabilities: { actions: ['requestMotion', 'faceExpression'], expressionLibrary: [{ name: 'neutral', label: 'Neutral' }, { name: 'happy', label: 'Happy' }] },
  state: { body: { authenticated: true } }, feedback: [] }
const decision = { objective: 'Perform a bow.', completionCriteria: 'Bow receipt', outcome: 'act', reason: 'Selected motion.', continuationPolicy: 'none', requiredCompletionBasis: 'action_result' }
const program = { steps: [{ kind: 'action', action: { type: 'requestMotion', description: 'bow' } }] }
after(() => { eventBus.disconnect(); mock.restoreAll(); fs.rmSync(root, { recursive: true, force: true }) })

async function simulate(options: { action: boolean; response: boolean; failure?: boolean; human?: boolean }) {
  const order: string[] = []
  const instruction = options.human ? 'Please bow for me now.' : plannerDecision.instruction
  const expectedOrigin = options.human ? 'human' : 'autonomy'
  let loopMessages: any[] = []
  let loopTools: any[] = []
  let statusInput: any = null
  const spoken: string[] = []
  const delivered: any[] = []
  let reasoningTurn = 0
  const overrides: Record<string, NodeExecutor> = {
    environment_bridge_input: async () => ({ observation, sessionId: observation.sessionId, isTriggeringObservation: true }),
    orchestrator_llm: async inputs => {
      order.push('triage')
      assert.equal(inputs.message, instruction)
      return {
        route: 'multi_step_loop',
        isSimpleChat: false,
        isOneShotAction: false,
        isMultiStepLoop: true,
        needsMemory: false,
        needsToolUse: options.action,
        analysis: { route: 'multi_step_loop', needsMemory: false, needsToolUse: options.action },
      }
    },
    conversation_history: async () => ({ history: [
      { role: 'user', content: 'Earlier human words.', timestamp },
    ] }),
    model_router: async (inputs, _context, properties) => {
      assert.equal(properties?.role, 'persona')
      assert.equal(properties?.enableThinking, false)
      assert.equal(inputs.role, options.human ? 'persona' : 'autonomy')
      assert.equal(inputs.enableThinking, true)
      order.push(`reasoning-${reasoningTurn}`)
      loopMessages = inputs.messages
      loopTools = inputs.tools ?? []
      if (reasoningTurn === 0 && options.action) {
        reasoningTurn += 1
        return {
          response: '',
          thinking: 'Performing a bow posture now.',
          toolCalls: [{
            id: 'call_bow_1',
            type: 'function',
            function: { name: 'control_posture_or_expression', arguments: JSON.stringify({ gesture: 'bow' }) },
          }],
          finishReason: 'tool_calls',
        }
      }
      reasoningTurn += 1
      return {
        response: '',
        thinking: 'Objective complete.',
        toolCalls: [{
          id: 'call_complete_1',
          type: 'function',
          function: {
            name: 'complete_or_park_objective',
            arguments: JSON.stringify({
              status: options.failure ? 'failed' : 'completed',
              summary: options.failure ? 'Bow failed' : 'Bow completed.',
              ...(options.response ? { speak_final: options.failure ? 'The bow failed.' : 'I took a bow!' } : {}),
            }),
          },
        }],
        finishReason: 'tool_calls',
      }
    },
    inner_dialogue_buffer: async inputs => ({
      saved: true,
      savedCount: Array.isArray(inputs.entries) ? inputs.entries.length : 0,
      text: inputs.entries?.[0]?.content ?? '',
      entries: inputs.entries ?? [],
    }),
    tts: async (inputs, _context, properties) => {
      if (properties?.defaultMode !== 'inner') {
        order.push('tts')
        spoken.push(String(inputs.conversation || ''))
      }
      return { queued: true, itemId: 'tts-1', delivery: { accepted: true, route: 'robot' } }
    },
    workflow_call: async (inputs, _context, properties) => {
      if (properties?.graph === 'environment-conversation') {
        order.push('deliver-reply')
        delivered.push(inputs.context)
      }
      return { executed: true, summary: 'Delivered.' }
    },
    robot_status_out: async inputs => {
      order.push('status-out')
      statusInput = inputs
      return { persisted: true }
    },
  }
  const originals = new Map<string, NodeExecutor>()
  for (const [id, execute] of Object.entries(overrides)) {
    originals.set(id, nodeRegistry.get(id)!.execute)
    nodeRegistry.get(id)!.execute = execute
    nodeExecutors.set(id, execute)
  }
  try {
    const state = await executeGraph(graph, {
      currentTime: timestamp,
      cognitiveMode: 'environment',
      username: 'fixture',
      userMessage: options.human ? instruction : '',
      robotOperatorContext: options.human ? undefined : { robotObserver, plannerDecision },
      ...(options.human ? {} : { origin: 'autonomy', instruction }),
      graphExecution: {
        executionId: 'sim-exec-1',
        occurrenceId: 'sim-occ-1',
        task: () => null,
        events: () => [],
        pendingEvents: () => [],
        waitForEvent: () => ({
          eventId: 'ev-bow',
          kind: 'physical_result',
          actionId: 'act-bow',
          createdAt: Date.now(),
          payload: {
            feedback: {
              actionId: 'act-bow',
              type: options.failure ? 'failed' : 'completed',
              message: options.failure ? 'Motor reported failure' : 'Bow completed',
            },
          },
        }),
        dispatch: (effect: any) => ({
          effectId: `eff-${effect.kind}-${order.length}`,
          actionId: 'act-bow',
          ...effect,
        }),
      } as any,
    })
    assert.equal(state.status, 'completed', state.error?.stack)
    assert.equal(state.nodes.get('turn-input')?.outputs?.origin, expectedOrigin)
    if (options.human) assert.ok(order.includes('triage'), 'Human turns run slim triage')
    else assert.equal(order.includes('triage'), false, 'Autonomy turns bypass slim triage')
    assert.equal(loopTools.length, 6, 'Unified native loop supplies the 6 compact embodied tools')
    assert.equal(loopMessages[0].role, 'system')
    assert.equal(statusInput?.inputSource, options.human ? 'user' : 'autonomy')
    if (options.response) {
      assert.equal(spoken.length, 1)
      assert.equal(delivered.length, 1)
      assert.equal(delivered[0].environmentConversationSpeak, false, 'Parent already spoke via visible tts-out; child must not double-speak')
    } else {
      assert.equal(spoken.length, 0)
      assert.equal(delivered.length, 0)
    }
    return order
  } finally {
    for (const [id, execute] of originals) { nodeRegistry.get(id)!.execute = execute; nodeExecutors.set(id, execute) }
  }
}

test('shared graph autonomy input routes directly into the native tool loop without triage', async () => {
  assert.deepEqual(await simulate({ action: true, response: true }), ['reasoning-0', 'reasoning-1', 'tts', 'deliver-reply', 'status-out'])
  await simulate({ action: true, response: true, failure: true })
  await simulate({ action: false, response: true })
  await simulate({ action: true, response: false })
})

test('shared graph accepts a new human turn with triage and without inheriting autonomous authorship', async () => {
  assert.deepEqual(await simulate({ action: true, response: true, human: true }), ['triage', 'reasoning-0', 'reasoning-1', 'tts', 'deliver-reply', 'status-out'])
})

test('Active Operator graph runs zero-LLM Salience Governor assessment, dispatches selected work, logs inner dialogue, and speaks thinking aloud', async () => {
  const controller = JSON.parse(fs.readFileSync(new URL('../../../../../etc/cognitive-graphs/robot-autonomy-controller-mode.json', import.meta.url), 'utf8'))
  assert.equal(controller.nodes.filter((node: any) => node.data.nodeType === 'model_router').length, 0,
    'Active Operator controller must run zero selector LLMs')
  assert.equal(controller.nodes.filter((node: any) => node.data.nodeType === 'orchestrator_llm').length, 0,
    'Active Operator must omit legacy 0.8B pre-router bloat')
  assert.equal(controller.nodes.filter((node: any) => node.data.nodeType === 'workflow_call').length, 0)
  assert.equal(controller.nodes.filter((node: any) => node.data.nodeType === 'salience_governor').length, 1)
  assert.equal(controller.nodes.filter((node: any) => node.data.nodeType === 'active_operator_dispatch').length, 1)

  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  fs.mkdirSync(path.join(root, 'brain/agents/reflector'), { recursive: true })
  fs.writeFileSync(path.join(root, 'brain/agents/reflector/cli.ts'), 'export {}\n')
  fs.mkdirSync(path.join(root, 'logs/run/queue'), { recursive: true })
  fs.writeFileSync(path.join(root, 'logs/run/queue/service-token'), 'fixture-service-token\n', { mode: 0o600 })
  const { saveActiveOperatorConfig } = await import('../../active-operator/index.js')
  saveActiveOperatorConfig({ autonomyMode: 'semi', semiAssessmentMinutes: 5 })
  fs.copyFileSync(new URL('../../../../../etc/agents.json', import.meta.url), path.join(root, 'etc/agents.json'))
  const { withUserContext } = await import('../../context.js')
  const { runDurableGraph } = await import('../../durable-execution/runtime.js')
  const { validateSvelteFlowGraph } = await import('../../cognitive-graph-schema.js')
  const { getProfilePaths } = await import('../../path-builder.js')
  const order: string[] = []
  const dispatched: any[] = []
  let savedEntries: any[] = []
  const spokenInner: string[] = []
  const previousFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /unified-queue|work-coordinator\/enqueue/)
    const body = JSON.parse(String(init?.body ?? '{}'))
    dispatched.push(body)
    return new Response(JSON.stringify({ task: { id: `fixture-work-${dispatched.length}`, ...body } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  const overrides: Record<string, NodeExecutor> = {
    environment_bridge_input: async () => ({ observation, sessionId: observation.sessionId, isTriggeringObservation: false, bridgeSummary: null }),
    active_desires: async () => { order.push('desires'); return { desires: [{ id: 'd-1', title: 'Explore bookshelf', status: 'active' }] } },
    conversation_history: async (_inputs, _context, props) => ({ mode: props?.mode ?? 'conversation', history: [] }),
    inner_dialogue_buffer: async inputs => {
      order.push('inner-buffer')
      const entry = inputs.entries?.[0]
      assert.ok(entry?.content?.includes('Reflect warmly on recent experiences.'))
      return { saved: true, savedCount: 1, text: entry.content, entries: [entry] }
    },
    inner_dialogue_saver: async inputs => {
      order.push('inner-saver')
      savedEntries = inputs.entries
      return { saved: true, savedCount: savedEntries.length }
    },
    tts: async inputs => {
      order.push('tts-thinking')
      spokenInner.push(String(inputs.innerDialogue || ''))
      return { queued: true, itemId: 'tts-inner-1' }
    },
  }
  const originals = new Map<string, NodeExecutor>()
  for (const [id, execute] of Object.entries(overrides)) {
    originals.set(id, nodeRegistry.get(id)!.execute)
    nodeRegistry.get(id)!.execute = execute
    nodeExecutors.set(id, execute)
  }
  try {
    await withUserContext({ userId: 'fixture', username: 'fixture', role: 'owner' }, async () => {
      fs.mkdirSync(getProfilePaths('fixture').etc, { recursive: true })
      const result = await runDurableGraph({
        graph: validateSvelteFlowGraph(controller),
        context: {
          username: 'fixture',
          userId: 'fixture',
          cognitiveMode: 'environment',
          environment: 'server',
          currentTime: timestamp,
          robotOperatorContext: {
            robotObserver,
            salienceProposal: {
              semiDeltas: { reflector: 100 },
              selectedOperationId: 'reflector',
              reason: 'Quiet moment fits companion reflection.',
              instruction: 'Reflect warmly on recent experiences.',
            },
          },
          requestId: 'assess-req-1',
        },
      })
      assert.equal(result.status, 'completed', result.error?.stack)
      assert.ok(order.includes('inner-buffer'))
      assert.ok(order.includes('inner-saver'))
      assert.ok(order.includes('tts-thinking'))
      assert.equal(dispatched.length, 1)
      assert.equal(dispatched[0].input.agentId, 'reflector')
      const assessment = result.nodes.get('salience-governor')?.outputs?.assessment
      const reflUpdate = assessment.updates.find((u: any) => u.operationId === 'reflector')
      assert.equal(reflUpdate.activation, 100)
      assert.equal(assessment.levels.reflector.activation, 0, 'Triggered Semi operation resets to 0')
      assert.equal(savedEntries.length, 1)
      assert.equal(spokenInner.length, 1)
      assert.ok(spokenInner[0].includes('Reflect warmly on recent experiences.'))
    })
  } finally {
    globalThis.fetch = previousFetch
    for (const [id, execute] of originals) { nodeRegistry.get(id)!.execute = execute; nodeExecutors.set(id, execute) }
  }
})

test('human input keeps its speaker even when a planner decision is also present', async () => {
  const result = await environmentContextBuilderNode.execute({ userInstruction: 'My actual words.', plannerDecision,
    routingAnalysis: { needsResponse: true, needsAction: false, taskContext: [], conversationContext: [] } }, {}, { purpose: 'task' })
  assert.equal(result.selectedContext.currentInstruction, 'My actual words.')
  assert.equal(result.selectedContext.inputSource, 'user')
  assert.equal(result.selectedContext.plannerDecision, undefined)
})

test('autonomy response delivery retains origin without manufacturing a human message', async () => {
  const metadata = { correlationId: 'fixture-cycle', dialogueSource: 'robot-autonomy-controller', tags: ['autonomy-trigger'] }
  const response = await environmentConversationResultNode.execute({}, {
    environmentConversationResponse: 'Recorded response.', environmentConversationMetadata: metadata,
  }, {})
  const entries = prepareConversationEntries(response, { memoryTimestamp: Date.parse(timestamp) })
  assert.equal(entries.length, 1)
  assert.equal(entries[0].role, 'assistant')
  assert.equal(entries[0].meta?.dialogueSource, metadata.dialogueSource)
  assert.equal(entries[0].meta?.correlationId, metadata.correlationId)
})

test('failed operator runtime remains visible and reports its cause', async () => {
  const { writeRobotOperatorRuntimeState, readRobotOperatorRuntimeState, loadRobotOperatorConfig, robotOperatorChildGraph } = await import('../../robot-operator.js')
  const config = loadRobotOperatorConfig()
  const ids = ['robot-autonomy-controller'] as const
  const children = Object.fromEntries(ids.map(id => [id, { id, enabled: true, handler: `workflow.${id}`, graph: robotOperatorChildGraph(config, id) }])) as any
  writeRobotOperatorRuntimeState({ mode: 'full', lifecycle: 'failed', reason: 'Configured graph failed validation', children })
  assert.equal(readRobotOperatorRuntimeState()?.lifecycle, 'failed')
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  const { saveActiveOperatorConfig } = await import('../../active-operator/index.js')
  saveActiveOperatorConfig({ autonomyMode: 'full', semiAssessmentMinutes: 5 })
  fs.copyFileSync(new URL('../../../../../etc/agents.json', import.meta.url), path.join(root, 'etc/agents.json'))
  const { ModeController } = await import('../../active-operator/mode-controller.js')
  const status = new ModeController().getStatus()
  assert.equal(status.health, 'degraded')
  assert.equal(status.healthMessage, 'Configured graph failed validation')
})

test('operator dashboard includes the controller and its correlated selected work', async () => {
  const { getQueueManager } = await import('../../queue/unified-queue-manager.js')
  const manager = getQueueManager()
  const controller = { id: 'controller', handler: 'workflow.robot-autonomy-controller', state: 'completed',
    source: 'autonomy', createdAt: timestamp, input: {}, correlationId: 'cycle' }
  const child = { id: 'selected', handler: 'agent.reflector', state: 'failed', source: 'autonomy',
    createdAt: timestamp, input: {}, correlationId: 'cycle', error: { message: 'Selected work failed' } }
  const controllerGraphDest = path.join(root, 'etc/cognitive-graphs/robot-autonomy-controller-mode.json')
  fs.mkdirSync(path.dirname(controllerGraphDest), { recursive: true })
  fs.copyFileSync(new URL('../../../../../etc/cognitive-graphs/robot-autonomy-controller-mode.json', import.meta.url), controllerGraphDest)
  const current = mock.method(manager, 'getAllTasks', () => [])
  const history = mock.method(manager, 'getHistory', () => [controller, child] as any)
  try {
    const { readActiveOperatorStatus } = await import('../../api/handlers/active-operator.js')
    const data = await readActiveOperatorStatus('fixture-owner', true)
    const episodes = (data as any).robotOperator.episodes
    assert.equal(episodes.length, 1)
    assert.equal(episodes[0].child, 'robot-autonomy-controller')
    assert.equal(episodes[0].state, 'failed')
    assert.equal(episodes[0].outcome, 'Selected work failed')
  } finally { current.mock.restore(); history.mock.restore() }
})

test('Goal Review graph is retired; terminal objective status is owned by embodied_tool_wait', async () => {
  assert.equal(
    fs.existsSync(new URL('../../../../../etc/cognitive-graphs/robot-goal-review-mode.json', import.meta.url)),
    false,
    'robot-goal-review-mode.json is retired under the unified native tool loop',
  )
  const { embodiedToolDispatchNode } = await import('../environment/embodied-tool-dispatch.node.js')
  const { embodiedToolWaitNode } = await import('../environment/embodied-tool-wait.node.js')
  for (const status of ['completed', 'parked', 'await_user', 'failed'] as const) {
    const dispatched = await embodiedToolDispatchNode.execute({
      initialMessages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'Find the keys' }],
      toolCalls: [{
        id: `call_${status}`,
        type: 'function',
        function: {
          name: 'complete_or_park_objective',
          arguments: JSON.stringify({
            status,
            summary: `Outcome ${status}`,
            ...(status === 'completed' ? { speak_final: 'Found them!' } : {}),
          }),
        },
      }],
      origin: 'human',
      instruction: 'Find the keys',
      sessionId: 'fixture-body',
      observation,
    }, { username: 'fixture' }, {})
    const waited = await embodiedToolWaitNode.execute({ dispatchState: dispatched.dispatchState }, { username: 'fixture' }, {})
    assert.equal(waited.done, true)
    assert.equal(waited.hasMoreSteps, false)
    assert.equal(waited.taskDecision.objectiveComplete, status === 'completed')
  }
})

test('input join preserves each source and producers replace inherited source-specific fields', async () => {
  const { environmentEventRequestNode } = await import('../environment/body-event.node.js')
  const event = { kind: 'fixture-body-event', timestamp }
  const oldEvent = { instruction: 'An earlier event intention', reason: 'Earlier evidence', event }
  const inputs = { plannerDecision, robotObserver, memories: ['Preserved planner memory'],
    sourceObservationAt: timestamp, responseMetadata: { source: 'autonomy', correlationId: robotObserver.cycleId } }
  const autonomous = await environmentEventRequestNode.execute(inputs, { bodyEventDecision: oldEvent }, {})
  assert.equal(autonomous.message, plannerDecision.instruction)
  assert.equal(autonomous.plannerDecision, plannerDecision)
  assert.equal(autonomous.autonomy, true)
  assert.equal(autonomous.sourceObservationAt, timestamp)
  const human = await environmentEventRequestNode.execute({ ...inputs, message: 'What did you dream about?' }, { bodyEventDecision: oldEvent }, {})
  assert.equal(human.message, 'What did you dream about?')
  assert.equal(human.plannerDecision, null)
  assert.equal(human.robotObserver, null)
  assert.deepEqual(human.memories, [])
  assert.deepEqual(human.responseMetadata, {})
  assert.equal(human.autonomy, false)
})

test('autonomy memory and inactivity ports are visible in the browser schema', async () => {
  const { getNodeSchema } = await import('../index.js')
  const context = getNodeSchema('robot_autonomy_controller_context')!
  assert.ok(context.inputs.some(input => input.name === 'memoryContext'))
  assert.ok(getNodeSchema('active_operator_dispatch')!.outputs.some(output => output.name === 'inactiveReason'))
})

test('supplied context avoids duplicate reads only for matching downstream selections', async () => {
  const { environmentImageInputNode } = await import('../environment/image-input.node.js')
  const { environmentEventRequestNode } = await import('../environment/body-event.node.js')
  let reads = 0
  const context: any = { username: 'fixture', graphExecution: { dispatch: () => { reads++; return { effectId: 'next-read' } } } }
  const frame = { id: 'supplied-frame', timestamp, dataUrl: 'data:image/jpeg;base64,/9j/2gAA/9k=' }
  const memories = [{ id: 'remembered', content: 'The retained account.', role: 'user', source: 'conversation', timestamp, score: 0.9 }]
  const packet = { sources: {
    vision: { value: { frames: [frame], current: true }, scope: { sessionId: 'fixture-body' } },
    memory: { value: { memories, query: 'retained account', searchPerformed: true },
      scope: { query: 'retained account', searchTopK: 12 } },
    conversationHistory: { value: { history: [{ role: 'user', content: 'Original words.', timestamp }] },
      scope: { mode: 'conversation', limit: 8, includeInnerDialogue: false } },
  } }
  const joined = await environmentEventRequestNode.execute({ plannerDecision, selectedContext: packet }, {}, {})
  assert.deepEqual(joined.selectedContext, packet)
  const human = await environmentEventRequestNode.execute({ message: 'A new request.', plannerDecision, selectedContext: packet }, {}, {})
  assert.equal(human.selectedContext, null)
  const image = await environmentImageInputNode.execute({ sessionId: 'fixture-body', selectedContext: packet, observationCurrent: false }, {})
  assert.equal(image.frames[0].id, frame.id)
  assert.equal(image.frames[0].timestamp, timestamp)
  assert.equal(reads, 0)
  const router = nodeRegistry.get('memory_router')!
  const reused = await router.execute({ selectedContext: packet, orchestratorHints: { needsMemory: true, memoryQuery: 'retained account' } }, context, { dispatch: true, topK: 3 })
  assert.deepEqual(reused.memories, memories)
  assert.equal(reused.searchPerformed, false)
  assert.equal(reads, 0)
  await router.execute({ selectedContext: packet, orchestratorHints: { needsMemory: true, memoryQuery: 'a different account' } }, context, { dispatch: true, topK: 3 })
  assert.equal(reads, 1)
  const history = await nodeRegistry.get('conversation_history')!.execute({ selectedContext: packet }, context, { mode: 'conversation', limit: 8, includeInnerDialogue: false })
  assert.deepEqual(history.history, packet.sources.conversationHistory.value.history)
})

test('selected inactive persona remains an attributed completed read in the handoff', async () => {
  const context = nodeRegistry.get('robot_autonomy_controller_context')!
  const result = await context.execute({ instruction: 'Assess the supplied context.', observation, persona: null,
    contextSelection: { contextSources: ['persona.identity'] }, activationState: { mode: 'semi', operations: [] },
  }, {} as any, {})
  assert.equal(result.valid, true)
  assert.deepEqual(result.selectedContext.sources.persona, { value: null, scope: {} })
})

test('Active Operator preserves body capabilities when environment state is unselected and exposes factual activitySummary', async () => {
  const { buildAutonomyOperations } = await import('./task-catalog.node.js')
  const nowIso = '2026-10-08T18:05:00.000Z'
  const operations = buildAutonomyOperations([
    { id: 'robot-autonomy-executor', name: 'Environment Mode', description: 'Embodied execution', kind: 'environment-executor', handler: 'environment.observation', taskType: 'generic', priority: 'normal', tags: [] },
    { id: 'train-of-thought', name: 'Train of Thought', description: 'Inner reasoning', kind: 'agent', handler: 'agent.train-of-thought', taskType: 'generic', priority: 'normal', tags: [] },
  ], null, [
    { taskId: 'run-3', capabilityId: 'robot-autonomy-executor', createdAt: '2026-10-08T18:04:00.000Z', state: 'completed' } as any,
    { taskId: 'run-2', capabilityId: 'robot-autonomy-executor', createdAt: '2026-10-08T18:03:00.000Z', state: 'completed' } as any,
    { taskId: 'run-1', capabilityId: 'train-of-thought', createdAt: '2026-10-08T18:01:00.000Z', state: 'completed' } as any,
  ], Date.parse(nowIso))
  const executorOp = operations.find(op => op.id === 'robot-autonomy-executor')!
  const thoughtOp = operations.find(op => op.id === 'train-of-thought')!
  assert.deepEqual(executorOp.activitySummary, {
    recentRuns: 2,
    consecutiveSelections: 2,
    lastSelectedAt: '2026-10-08T18:04:00.000Z',
    secondsSinceLastSelection: 60,
    lastState: 'completed',
  })
  assert.deepEqual(thoughtOp.activitySummary, {
    recentRuns: 1,
    consecutiveSelections: 0,
    lastSelectedAt: '2026-10-08T18:01:00.000Z',
    secondsSinceLastSelection: 240,
    lastState: 'completed',
  })

  const contextNode = nodeRegistry.get('robot_autonomy_controller_context')!
  const activationState = {
    mode: 'full',
    assessedAt: nowIso,
    localTime: '11:05:00',
    timeZone: 'America/Los_Angeles',
    bodyConnection: { connected: true, sessionId: observation.sessionId },
    systemIssues: [],
    operations,
  }
  const selection = await contextNode.execute({ activationState, observation }, {} as any, { contextPurpose: 'selection' })
  const parsedSelection = JSON.parse(selection.request)
  assert.equal(parsedSelection.operations[0].activitySummary.consecutiveSelections, 2)

  const assessment = await contextNode.execute({
    instruction: 'Assess operations.',
    fullInstruction: 'Assess Full Autonomy operations.',
    observation,
    activationState,
    contextSelection: { contextSources: ['innerDialogue'] },
  }, {} as any, { contextPurpose: 'assessment' })
  assert.equal(assessment.valid, true)
  const envelope = parseContext(assessment.messages[1].content)
  assert.ok(Array.isArray(envelope.robotStimulus.capabilities.actions))
  assert.ok(envelope.robotStimulus.capabilities.actions.length > 0, 'Body capabilities must remain visible even when environment state is omitted')
  assert.equal(envelope.robotStimulus.state, null)
  assert.equal(envelope.activeOperator.operations[0].activitySummary.consecutiveSelections, 2)
})

test('Semi controller workflow ignores prior Full 88% assessment on mode entry, accumulates from 0%, and triggers only at 100%', async () => {
  const controller = JSON.parse(fs.readFileSync(new URL('../../../../../etc/cognitive-graphs/robot-autonomy-controller-mode.json', import.meta.url), 'utf8'))
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  fs.mkdirSync(path.join(root, 'logs/run/queue'), { recursive: true })
  fs.writeFileSync(path.join(root, 'logs/run/queue/service-token'), 'fixture-service-token\n', { mode: 0o600 })
  fs.copyFileSync(new URL('../../../../../etc/agents.json', import.meta.url), path.join(root, 'etc/agents.json'))
  const { saveActiveOperatorConfig, updateActiveOperatorConfig } = await import('../../active-operator/index.js')
  saveActiveOperatorConfig({ autonomyMode: 'full', semiAssessmentMinutes: 5 })

  const { withUserContext } = await import('../../context.js')
  const { runDurableGraph } = await import('../../durable-execution/runtime.js')
  const { validateSvelteFlowGraph } = await import('../../cognitive-graph-schema.js')
  const { getProfilePaths } = await import('../../path-builder.js')
  const { openExecutionStore } = await import('../../durable-execution/storage.js')
  const { ExecutionCheckpointer } = await import('../../durable-execution/checkpointer.js')

  const owner = 'semi-full-carryover-fixture'
  fs.mkdirSync(getProfilePaths(owner).etc, { recursive: true })

  // Seed a prior Full-Auto assessment with robot-autonomy-executor at 88%.
  const store = openExecutionStore(owner)
  try {
    const def = {
      graphId: 'Active Operator',
      graphHash: 'prior-full',
      runtimeVersion: 'fixture',
      checkpointSchemaVersion: 1,
      nodeVersions: { active_operator_dispatch: '1', robot_autonomy_controller_parser: '1' },
    }
    const priorRecord = store.enter(owner, def, 'prior-full-88', {
      graph: { name: 'Active Operator' },
      context: {
        username: owner,
        robotOperatorContext: { robotObserver },
      },
    })
    const lease = store.claim(priorRecord.executionId, def)
    const fullAt = new Date(Date.now() - 60_000).toISOString()
    const fullEntry = {
      operationId: 'robot-autonomy-executor',
      activation: 88,
      reason: 'Prior Full-Auto exploration',
      instruction: 'Look around the room.',
    }
    await new ExecutionCheckpointer(store, lease).put(
      { configurable: { thread_id: priorRecord.executionId } },
      {
        v: 4,
        id: '0001-prior-full',
        ts: fullAt,
        channel_versions: {},
        versions_seen: {},
        channel_values: {
          nodeEntries: [['parser', {
            status: 'completed',
            definition: { type: 'robot_autonomy_controller_parser' },
            outputs: {
              assessment: {
                executionId: priorRecord.executionId,
                assessedAt: fullAt,
                mode: 'full',
                updates: [fullEntry],
                levels: { 'robot-autonomy-executor': { ...fullEntry, assessedAt: fullAt, mode: 'full' } },
                selected: [fullEntry],
              },
            },
          }]],
        },
      },
      { source: 'loop', step: 0, parents: {} },
    )
    store.settle(lease, 'completed')
    store.release(lease)
  } finally {
    store.close()
  }

  // Enter Semi mode cleanly.
  const semiConfig = updateActiveOperatorConfig({ autonomyMode: 'semi' })
  assert.ok(semiConfig.modeUpdatedAt)

  const dispatched: any[] = []
  let cycleDelta = 42
  const previousFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /unified-queue|work-coordinator\/enqueue/)
    const body = JSON.parse(String(init?.body ?? '{}'))
    dispatched.push(body)
    return new Response(JSON.stringify({ task: { id: `semi-work-${dispatched.length}`, ...body } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  const overrides: Record<string, NodeExecutor> = {
    environment_bridge_input: async () => ({ observation, sessionId: observation.sessionId, isTriggeringObservation: false, bridgeSummary: null }),
    active_desires: async () => ({ desires: [] }),
    conversation_history: async (_inputs, _context, props) => ({ mode: props?.mode ?? 'conversation', history: [] }),
    inner_dialogue_buffer: async inputs => ({
      saved: true,
      savedCount: Array.isArray(inputs.entries) ? inputs.entries.length : 0,
      text: inputs.entries?.[0]?.content ?? '',
      entries: inputs.entries ?? [],
    }),
    inner_dialogue_saver: async inputs => ({ saved: true, savedCount: Array.isArray(inputs.entries) ? inputs.entries.length : 0 }),
    tts: async () => ({ queued: true, itemId: 'tts-semi-1' }),
  }
  const originals = new Map<string, NodeExecutor>()
  for (const [id, execute] of Object.entries(overrides)) {
    originals.set(id, nodeRegistry.get(id)!.execute)
    nodeRegistry.get(id)!.execute = execute
    nodeExecutors.set(id, execute)
  }
  try {
    await withUserContext({ userId: owner, username: owner, role: 'owner' }, async () => {
      // Cycle 1: delta +42 must start from 0% -> 42% (not 88 + 42 = 100%) and dispatch nothing.
      const cycle1 = await runDurableGraph({
        graph: validateSvelteFlowGraph(controller),
        context: {
          username: owner,
          userId: owner,
          cognitiveMode: 'environment',
          environment: 'server',
          currentTime: new Date().toISOString(),
          robotOperatorContext: {
            robotObserver,
            salienceProposal: {
              semiDeltas: { 'robot-autonomy-executor': cycleDelta },
              reason: 'Gradual Semi curiosity build-up.',
              instruction: 'Observe the room briefly.',
            },
          },
          requestId: 'semi-cycle-1',
        },
      })
      assert.equal(cycle1.status, 'completed', cycle1.error?.stack)
      const assessment1 = cycle1.nodes.get('salience-governor')?.outputs?.assessment
      const execUpdate1 = assessment1.updates.find((u: any) => u.operationId === 'robot-autonomy-executor')
      assert.equal(execUpdate1.activation, 42, 'Semi cycle 1 must accumulate from 0%, ignoring prior Full 88%')
      assert.equal(assessment1.selected.length, 0)
      assert.equal(assessment1.levels['robot-autonomy-executor'].activation, 42)
      assert.equal(dispatched.length, 0)

      // Cycle 2: delta +58 in the same Semi session reaches 42 + 58 = 100%, dispatches once, and resets to 0%.
      cycleDelta = 58
      const cycle2 = await runDurableGraph({
        graph: validateSvelteFlowGraph(controller),
        context: {
          username: owner,
          userId: owner,
          cognitiveMode: 'environment',
          environment: 'server',
          currentTime: new Date().toISOString(),
          robotOperatorContext: {
            robotObserver,
            salienceProposal: {
              semiDeltas: { 'robot-autonomy-executor': cycleDelta },
              reason: 'Gradual Semi curiosity build-up.',
              instruction: 'Observe the room briefly.',
            },
          },
          requestId: 'semi-cycle-2',
        },
      })
      assert.equal(cycle2.status, 'completed', cycle2.error?.stack)
      const assessment2 = cycle2.nodes.get('salience-governor')?.outputs?.assessment
      const execUpdate2 = assessment2.updates.find((u: any) => u.operationId === 'robot-autonomy-executor')
      assert.equal(execUpdate2.activation, 100)
      assert.equal(assessment2.selected.length, 1)
      assert.equal(assessment2.levels['robot-autonomy-executor'].activation, 0, 'Triggered Semi operation resets to 0% for the next cycle')
      assert.equal(dispatched.length, 1)
    })
  } finally {
    globalThis.fetch = previousFetch
    for (const [id, execute] of originals) { nodeRegistry.get(id)!.execute = execute; nodeExecutors.set(id, execute) }
  }
})

test('Active Operator Full Auto Salience Governor holds cleanly on continue and stay_available and dispatches only on propose_switch', async () => {
  const controller = JSON.parse(fs.readFileSync(new URL('../../../../../etc/cognitive-graphs/robot-autonomy-controller-mode.json', import.meta.url), 'utf8'))
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  fs.mkdirSync(path.join(root, 'logs/run/queue'), { recursive: true })
  fs.writeFileSync(path.join(root, 'logs/run/queue/service-token'), 'fixture-service-token\n', { mode: 0o600 })
  fs.copyFileSync(new URL('../../../../../etc/agents.json', import.meta.url), path.join(root, 'etc/agents.json'))

  const { withUserContext } = await import('../../context.js')
  const { runDurableGraph } = await import('../../durable-execution/runtime.js')
  const { validateSvelteFlowGraph } = await import('../../cognitive-graph-schema.js')
  const { getProfilePaths } = await import('../../path-builder.js')
  const { updateActiveOperatorConfig } = await import('../../active-operator/index.js')

  const owner = 'salience-full-gate-fixture'
  fs.mkdirSync(getProfilePaths(owner).etc, { recursive: true })
  updateActiveOperatorConfig({ autonomyMode: 'full' })

  const dispatched: any[] = []
  const previousFetch = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    assert.match(String(url), /unified-queue|work-coordinator\/enqueue/)
    const body = JSON.parse(String(init?.body ?? '{}'))
    dispatched.push(body)
    return new Response(JSON.stringify({ task: { id: `full-work-${dispatched.length}`, ...body } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  const overrides: Record<string, NodeExecutor> = {
    environment_bridge_input: async () => ({ observation, sessionId: observation.sessionId, isTriggeringObservation: false, bridgeSummary: null }),
    active_desires: async () => ({ desires: [] }),
    conversation_history: async (_inputs, _context, props) => ({ mode: props?.mode ?? 'conversation', history: [] }),
    inner_dialogue_buffer: async inputs => ({
      saved: true,
      savedCount: Array.isArray(inputs.entries) ? inputs.entries.length : 0,
      text: inputs.entries?.[0]?.content ?? '',
      entries: inputs.entries ?? [],
    }),
    inner_dialogue_saver: async inputs => ({ saved: true, savedCount: Array.isArray(inputs.entries) ? inputs.entries.length : 0 }),
    tts: async () => ({ queued: true, itemId: 'tts-sel-mode-1' }),
  }
  const originals = new Map<string, NodeExecutor>()
  for (const [id, execute] of Object.entries(overrides)) {
    originals.set(id, nodeRegistry.get(id)!.execute)
    nodeRegistry.get(id)!.execute = execute
    nodeExecutors.set(id, execute)
  }
  try {
    await withUserContext({ userId: owner, username: owner, role: 'owner' }, async () => {
      for (const holdAction of ['continue', 'stay_available'] as const) {
        const holdRun = await runDurableGraph({
          graph: validateSvelteFlowGraph(controller),
          context: {
            username: owner,
            userId: owner,
            cognitiveMode: 'environment',
            environment: 'server',
            currentTime: new Date().toISOString(),
            robotOperatorContext: {
              robotObserver,
              salienceProposal: {
                policyId: 'subconscious_core_v1',
                action: holdAction,
                continueScore: 80,
                stayAvailableScore: 20,
                selectedOperationId: null,
                operationScores: { 'robot-autonomy-executor': 42 },
                reason: `Holding on ${holdAction}`,
              },
            },
            requestId: `controller-hold-${holdAction}`,
          },
        })
        assert.equal(holdRun.status, 'completed', holdRun.error?.stack)
      }
      assert.equal(dispatched.length, 0, 'continue and stay_available must never dispatch optional work')

      const switchRun = await runDurableGraph({
        graph: validateSvelteFlowGraph(controller),
        context: {
          username: owner,
          userId: owner,
          cognitiveMode: 'environment',
          environment: 'server',
          currentTime: new Date().toISOString(),
          robotOperatorContext: {
            robotObserver,
            salienceProposal: {
              policyId: 'subconscious_core_v1',
              action: 'propose_switch',
              continueScore: 5,
              stayAvailableScore: 15,
              selectedOperationId: 'robot-autonomy-executor',
              operationScores: { 'robot-autonomy-executor': 88 },
              reason: 'Unexplored sector warrants calm room scan',
            },
          },
          requestId: 'controller-propose-switch',
        },
      })
      assert.equal(switchRun.status, 'completed', switchRun.error?.stack)
      assert.equal(dispatched.length, 1)
      assert.equal(dispatched[0].handler, 'environment.observation')
    })
  } finally {
    globalThis.fetch = previousFetch
    for (const [id, execute] of originals) { nodeRegistry.get(id)!.execute = execute; nodeExecutors.set(id, execute) }
  }
})
