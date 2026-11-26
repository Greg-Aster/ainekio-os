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

async function simulate(options: { action: boolean; response: boolean; failure?: boolean; interrupted?: boolean; visionPlanner?: boolean; human?: boolean }) {
  const order: string[] = []
  const instruction = options.human ? 'Please bow for me now.' : plannerDecision.instruction
  const source = options.human ? 'user' : 'autonomy'
  let taskContext: any
  let conversationContext: any
  let responseMetadata: any
  const receipt = { actionId: 'simulated-bow', type: options.failure ? 'failed' : 'completed', message: options.failure ? 'Motor reported failure' : 'Bow completed' }
  const overrides: Record<string, NodeExecutor> = {
    environment_bridge_input: async () => ({ observation, sessionId: observation.sessionId, isTriggeringObservation: true }),
    orchestrator_llm: async inputs => {
      order.push('intent')
      assert.equal(inputs.message, instruction)
      assert.equal(inputs.autonomy, !options.human)
      assert.equal(inputs.conversationHistory, undefined)
      const analysis = { needsAction: options.action, needsResponse: options.response,
        taskContext: ['robotStatus', 'environment', 'executionContext'], conversationContext: ['conversationHistory'] }
      return { ...selectedEnvironmentRoutes(analysis), analysis, useVisionPlanner: options.visionPlanner === true }
    },
    model_router: async (inputs, _context, properties) => {
      assert.equal(properties?.role, options.visionPlanner ? 'environmentVision' : 'environmentActionSelector')
      order.push('task')
      const taskProperties = graph.nodes.find((node: any) => node.id === '3').data.properties
      assert.ok(inputs.messages[0].content.includes(options.human ? taskProperties.systemPrompt : taskProperties.autonomySystemPrompt))
      taskContext = parseContext(inputs.messages[1].content)
      return { response: JSON.stringify({ taskDecision: options.action ? decision : null, program: options.action ? program : null }) }
    },
    conversation_history: async () => ({ history: [
      { role: 'user', content: 'Earlier human words.', timestamp },
      { role: 'system', content: 'A recorded dream.', timestamp, meta: { isInnerDialogue: true, originalRole: 'dream', dialogueSource: 'dreamer' } },
    ] }),
    robot_status: async () => ({ context: { updatedAt: timestamp, lastAction: null } }),
    robot_status_out: async inputs => {
      if (inputs.instruction) assert.equal(inputs.inputSource, source)
      return { persisted: true }
    },
    execution_context: async () => ({ context: { executionId: 'fixture', task: null, events: [] }, needsGoalReview: false, awaitContext: false }),
    observation_history: async () => ({ observations: [] }),
    environment_active_task: async inputs => {
      order.push('action')
      assert.equal(inputs.program.steps[0].action.type, 'requestMotion')
      assert.equal(inputs.program.steps[0].action.description, 'bow')
      return { finished: !options.interrupted,
        result: { done: !options.interrupted, objectiveComplete: !options.failure, evidence: [receipt],
          failure: options.failure ? receipt.message : undefined, stepIndex: 1 },
        resultObservation: { ...observation, feedback: [receipt] } }
    },
    environment_conversation: async inputs => {
      order.push('conversation')
      const conversationProperties = graph.nodes.find((node: any) => node.id === 'conversation-context').data.properties
      assert.equal(inputs.messages[0].content, options.human ? conversationProperties.systemPrompt.trim() : conversationProperties.autonomySystemPrompt.trim())
      conversationContext = parseContext(inputs.messages[1].content)
      responseMetadata = inputs.metadata
      return { work: { effectId: 'simulated-conversation' } }
    },
    environment_conversation_delivery: async () => { order.push('delivery'); return { result: { done: true } } },
    environment_expression_feedback: async inputs => ({ control: inputs.control, token: 'simulated-display', feedback: {} }),
    environment_face_expression: async inputs => ({ control: inputs.control, status: 'simulated' }),
    execution_event_wait: async () => ({ invocation: null }),
  }
  const originals = new Map<string, NodeExecutor>()
  for (const [id, execute] of Object.entries(overrides)) {
    originals.set(id, nodeRegistry.get(id)!.execute)
    nodeRegistry.get(id)!.execute = execute
    nodeExecutors.set(id, execute)
  }
  try {
    const state = await executeGraph(graph, { currentTime: timestamp, cognitiveMode: 'environment', username: 'fixture', userMessage: options.human ? instruction : '',
      robotOperatorContext: { robotObserver, plannerDecision, memories: ['A delegated historical memory.'] } })
    assert.equal(state.status, 'completed', state.error?.stack)
    assert.equal(state.nodes.get(options.visionPlanner ? '4' : 'vision-planner')?.status, 'skipped')
    if (options.action) {
      assert.equal(taskContext.currentInstruction, instruction)
      assert.equal(taskContext.inputSource, source)
      if (options.human) {
        assert.equal(taskContext.plannerDecision, undefined)
        assert.equal(taskContext.delegatedMemories, undefined)
      } else {
        assert.deepEqual(taskContext.plannerDecision, plannerDecision)
        assert.deepEqual(taskContext.delegatedMemories, ['A delegated historical memory.'])
      }
      assert.deepEqual(taskContext.currentEnvironment.capabilities.actions, ['requestMotion', 'faceExpression'])
    } else assert.equal(taskContext, undefined, 'Conversation-only input must not invoke Task')
    if (options.response && !options.interrupted) {
      assert.equal(conversationContext.inputSource, source)
      assert.deepEqual(conversationContext.plannerDecision, options.human ? undefined : plannerDecision)
      assert.match(JSON.stringify(conversationContext), /A recorded dream/)
      assert.match(JSON.stringify(conversationContext), /dreamer/)
      assert.match(JSON.stringify(conversationContext), /2026-10-08T18:00:00/)
      assert.equal(responseMetadata.correlationId, options.human ? undefined : robotObserver.cycleId)
      if (options.action) {
        assert.ok(order.indexOf('action') < order.indexOf('conversation'))
        assert.deepEqual(conversationContext.taskResult.evidence, [receipt])
        assert.equal(conversationContext.taskResult.failure, options.failure ? receipt.message : undefined)
      }
    } else assert.equal(conversationContext, undefined)
    assert.equal(order.includes('action'), options.action)
    assert.equal(order.includes('conversation'), options.response && !options.interrupted)
    return order
  } finally {
    for (const [id, execute] of originals) { nodeRegistry.get(id)!.execute = execute; nodeExecutors.set(id, execute) }
  }
}

test('shared graph autonomy input routes a planner intention through task, simulated receipt and final conversation', async () => {
  assert.deepEqual(await simulate({ action: true, response: true }), ['intent', 'task', 'action', 'conversation', 'delivery'])
  await simulate({ action: true, response: true, failure: true })
  await simulate({ action: true, response: true, interrupted: true })
  await simulate({ action: false, response: true })
  await simulate({ action: true, response: false })
})

test('shared graph accepts a new human turn without inheriting autonomous authorship or speech provenance', async () => {
  assert.deepEqual(await simulate({ action: true, response: true, human: true }), ['intent', 'task', 'action', 'conversation', 'delivery'])
})

test('activation workflow reads current evidence and dispatches an independent intention without waiting', async () => {
  const controller = JSON.parse(fs.readFileSync(new URL('../../../../../etc/cognitive-graphs/robot-autonomy-controller-mode.json', import.meta.url), 'utf8'))
  const { environmentImageInputNode } = await import('../environment/image-input.node.js')
  const selectImage = environmentImageInputNode.execute
  const frame = { id: 'controller-camera', timestamp, dataUrl: 'data:image/jpeg;base64,/9j/2gAA/9k=',
    metadata: { robotId: 'p4', gatewayInstance: 'gateway', epoch: 2, counter: 20 } }
  fs.mkdirSync(path.join(root, 'logs/run'), { recursive: true })
  fs.writeFileSync(path.join(root, 'logs/run/environment-bridge-state.json'), JSON.stringify({ enabled: true, feedback: [],
    updatedAt: new Date().toISOString(), sessions: { [observation.sessionId]: { sessionId: observation.sessionId,
      environmentId: 'fixture', adapter: 'ainekio', status: 'connected', firstSeenAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(),
      latestObservation: { ...observation, state: { body: { authenticated: true, robotId: 'p4' }, gateway: { robots: { p4: { connection_state: 'online' } } } } } } } }))
  const intention = 'Visually track the ball while remaining stationary.'
  const memories = Array.from({ length: 12 }, (_, index) => ({ id: `memory-${index}`,
    content: index < 2 ? 'Identical words with different authors.' : 'Complete record. '.repeat(500),
    role: index % 2 ? 'assistant' : 'user', source: 'conversation', timestamp, type: 'conversation' }))
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  fs.writeFileSync(path.join(root, 'etc/active-operator.json'), JSON.stringify({ autonomyMode: 'full' }))
  fs.copyFileSync(new URL('../../../../../etc/agents.json', import.meta.url), path.join(root, 'etc/agents.json'))
  const { getDefaultPersonaCore } = await import('../../identity.js')
  let standingPersona: ReturnType<typeof getDefaultPersonaCore> | null = getDefaultPersonaCore()
  standingPersona.identity.name = 'Fixture standing persona'
  standingPersona.background = 'Fixture standing background'
  standingPersona.personality.narrativeStyle = 'Fixture personality for autonomous decisions'
  const formatter = nodeRegistry.get('persona_formatter')!.execute
  const formatProperties = controller.nodes.find((node: any) => node.id === 'persona-formatter').data.properties
  const expectedPersona = (await formatter({ persona: standingPersona }, {}, formatProperties)).formatted
  let personaReads = 0
  let assessmentMode: 'semi' | 'full' = 'full'
  let selectedSources = ['vision', 'memory'];
  const sourceReads: string[] = [];
  const order: string[] = []
  const requests: any[] = []
  const execution = { executionId: 'assessment-fixture', task: () => null,
    dispatch: (effect: any) => { order.push('delegate'); requests.push(effect.payload); return { effectId: 'simulated-admission' } } } as any
  const parse = nodeRegistry.get('robot_autonomy_controller_parser')!.execute
  const dispatch = nodeRegistry.get('active_operator_dispatch')!.execute
  const overrides: Record<string, NodeExecutor> = {
    orchestrator_llm: async (inputs, _context, properties) => {
      order.push('select');
      assert.equal(properties?.role, 'autonomy');
      assert.equal(properties?.outputContract, 'autonomy-context');
      assert.doesNotMatch(inputs.message, /Complete record/);
      const request = JSON.parse(inputs.message)
      assert.equal(request.activePersona, standingPersona ? expectedPersona : null,
        'Context selection must receive the standing persona before choosing optional evidence')
      assert.equal(request.sourceAvailability.persona, standingPersona !== null)
      const analysis = { contextSources: selectedSources, needsVision: selectedSources.includes('vision'),
        needsMemory: selectedSources.includes('memory'), needsConversationHistory: selectedSources.includes('conversationHistory') };
      return { ...analysis, analysis };
    },
    robot_autonomy_controller_parser: (inputs, context, properties) => parse(inputs, { ...context, graphExecution: execution }, properties),
    active_operator_dispatch: (inputs, context, properties) => dispatch(inputs, { ...context, graphExecution: execution }, properties),
    environment_bridge_input: async () => ({ observation, sessionId: observation.sessionId, isTriggeringObservation: false }),
    environment_visual_read: async inputs => {
      assert.equal(inputs.sessionId, observation.sessionId)
      order.push('read')
      return { work: { effectId: 'camera-read' } }
    },
    environment_image_input: async inputs => {
      assert.equal(inputs.work?.effectId, 'camera-read', 'Controller must join its dispatched camera read')
      order.push('join')
      return selectImage({ visual: frame, observationCurrent: false }, {})
    },
    memory_router: async inputs => {
      if (inputs.orchestratorHints?.needsMemory === false) return { memories: [], searchPerformed: false }
      assert.equal(inputs.orchestratorHints.needsMemory, true)
      return { memories, searchPerformed: true }
    },
    robot_autonomy_task_catalog: async () => ({ memoryHints: { needsMemory: false }, activationState: { mode: assessmentMode, previous: null, assessedAt: timestamp, operations: [] }, tasks: [{ id: 'robot-autonomy-executor', name: 'Executor',
      description: 'Existing executor.', kind: 'environment-executor', handler: 'environment.observation', taskType: 'generic', priority: 'normal', tags: [] }] }),
    model_router: async inputs => {
      order.push('decide')
      const content = inputs.messages[1].content
      const text = typeof content === 'string' ? content : content[0].text;
      if (selectedSources.includes('vision')) {
        assert.equal(content[1].image_url.url, frame.dataUrl)
        assert.ok(text.includes(frame.id))
        assert.ok(text.includes('gateway'))
      } else assert.equal(typeof content, 'string', 'Unselected vision must not attach an image');
      const envelope = parseContext(text.slice(text.indexOf('{')))
      assert.equal(envelope.robotOperatorContext.activePersona, standingPersona ? expectedPersona : null,
        'Activity selection must retain the standing persona even when no persona section is requested')
      if (selectedSources.includes('memory')) assert.deepEqual(envelope.robotOperatorContext.sampledMemories.entries, memories)
      else assert.doesNotMatch(text, /Complete record/);
      if (assessmentMode === 'semi') return { response: JSON.stringify({ updates: [{ operationId: 'robot-autonomy-executor', delta: 100,
        reason: 'Fixture selection.', instruction: intention }] }) }
      return { response: JSON.stringify({ updates: [{ operationId: 'robot-autonomy-executor', activation: 46,
        reason: 'Fixture selection.', instruction: intention, target: null }],
        assessmentReason: 'Current camera evidence supports the selected intention.', memoryRequest: null }) }
    },
    inner_dialogue_buffer: async inputs => { assert.equal(inputs.entries.length, 1); return { entries: inputs.entries } },
    inner_dialogue_saver: async inputs => { assert.equal(inputs.entries[0].meta.source, 'autonomy'); return { saved: true } },
    conversation_history: async (_inputs, _context, properties) => {
      sourceReads.push(properties?.mode ?? 'conversation');
      assert.equal(properties?.includeInnerDialogue, false, 'Selected conversation must not also read private thoughts');
      return { history: [] };
    },
    robot_status: async () => ({ context: {} }),
    robot_status_out: async () => ({ persisted: true, status: {} }),
    persona_loader: async () => { personaReads++; return { persona: standingPersona, inactive: standingPersona === null } },
    active_desires: async () => ({ desires: [] }),
    observation_history: async () => ({ observations: [] }),
    save_visual_observation: async () => ({ observation: null }),
    robot_autonomy_activity_history: async () => ({ history: [] }),
    execution_context: async () => ({ context: { task: null }, needsGoalReview: false, awaitContext: false }),
    execution_event_wait: async () => ({ invocation: null }),
    conversation_buffer: async () => ({ entries: [] }),
    memory_capture: async () => ({}),
    tts: async () => ({}),
  }
  const originals = new Map<string, NodeExecutor>()
  for (const [id, execute] of Object.entries(overrides)) {
    originals.set(id, nodeRegistry.get(id)!.execute)
    nodeRegistry.get(id)!.execute = execute
    nodeExecutors.set(id, execute)
  }
  try {
    const result = await executeGraph(controller, { username: 'fixture', currentTime: timestamp,
      robotOperatorContext: { robotObserver }, graphExecution: { executionId: 'assessment-fixture', task: () => null,
        dispatch: (effect: any) => { order.push('delegate'); requests.push(effect.payload); return { effectId: 'simulated-admission' } } } as any })
    assert.equal(result.status, 'completed', result.error?.stack)
    assert.deepEqual(order, ['select', 'read', 'join', 'decide', 'delegate'])
    assert.equal(requests.length, 1)
    assert.equal(requests[0].executionScope, 'independent')
    assert.equal(requests[0].handler, 'environment.observation')
    assert.equal(requests[0].input.robotOperatorContext.plannerDecision.instruction, intention)
    assert.equal(requests[0].input.robotOperatorContext.currentVisualEvidence, true)
    assert.deepEqual(requests[0].input.observation.visual, frame)
    assert.equal(requests[0].input.observationCurrent, false)
    assert.equal(controller.nodes.some((node: any) => ['workflow_call', 'work_result_wait', 'tts', 'conversation_buffer'].includes(node.data.nodeType)), false)
    const runSelection = async (sources: string[]) => {
      selectedSources = sources;
      order.length = 0;
      sourceReads.length = 0;
      personaReads = 0;
      const state = await executeGraph(controller, { username: 'fixture', currentTime: timestamp,
        robotOperatorContext: { robotObserver } });
      assert.equal(state.status, 'completed', state.error?.stack);
      assert.deepEqual(order, ['select', 'decide', 'delegate']);
      assert.equal(personaReads, 1, 'The existing loader reads standing persona once per assessment')
      assert.equal(state.nodes.get('persona-loader')?.status, 'completed')
      assert.equal(state.nodes.get('persona-formatter')?.status, standingPersona ? 'completed' : 'skipped')
      if (standingPersona) assert.deepEqual(requests.at(-1).input.robotOperatorContext.selectedContext.sources.persona.value, standingPersona,
        'The already-loaded canonical persona remains reusable by selected downstream work')
      for (const id of ['robot-status', 'active-desires', 'observation-history', 'execution', 'activity-history', 'recent-memories', 'read-camera'])
        assert.equal(state.nodes.get(id)?.status, 'skipped', `${id} must not read an unselected source`);
      return state;
    };
    await runSelection([]);
    assert.deepEqual(sourceReads, []);
    await runSelection(['conversationHistory']);
    assert.deepEqual(sourceReads, ['conversation']);
    await runSelection(['persona.values']);
    assessmentMode = 'semi';
    fs.writeFileSync(path.join(root, 'etc/active-operator.json'), JSON.stringify({ autonomyMode: 'semi' }))
    await runSelection([]);
    standingPersona = null;
    await runSelection([]);

  } finally {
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
  const ids = ['robot-autonomy-controller', 'robot-status', 'robot-goal-review', 'boredom-observer', 'boredom-movement', 'boredom-reflection'] as const
  const children = Object.fromEntries(ids.map(id => [id, { id, enabled: true, handler: `workflow.${id}`, graph: robotOperatorChildGraph(config, id) }])) as any
  writeRobotOperatorRuntimeState({ mode: 'full', lifecycle: 'failed', reason: 'Configured graph failed validation', children })
  assert.equal(readRobotOperatorRuntimeState()?.lifecycle, 'failed')
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  fs.writeFileSync(path.join(root, 'etc/active-operator.json'), JSON.stringify({ autonomyMode: 'full' }))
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
  const current = mock.method(manager, 'getAllTasks', () => [])
  const history = mock.method(manager, 'getHistory', () => [controller, child] as any)
  try {
    const { handleGetActiveOperatorStatus } = await import('../../api/handlers/active-operator.js')
    const response = await handleGetActiveOperatorStatus()
    assert.equal(response.status, 200)
    const episodes = (response.data as any).robotOperator.episodes
    assert.equal(episodes.length, 1)
    assert.equal(episodes[0].child, 'robot-autonomy-controller')
    assert.equal(episodes[0].state, 'failed')
    assert.equal(episodes[0].outcome, 'Selected work failed')
  } finally { current.mock.restore(); history.mock.restore() }
})

for (const mode of ['reactive', 'semi', 'full']) {
  for (const outcome of ['complete', 'wait', 'request_user', 'abandon']) {
    test(`Goal Review confirms ${outcome} without generating another activity in ${mode} mode`, async () => {
      fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
      fs.writeFileSync(path.join(root, 'etc/active-operator.json'), JSON.stringify({ autonomyMode: mode }))
      const review = JSON.parse(fs.readFileSync(new URL('../../../../../etc/cognitive-graphs/robot-goal-review-mode.json', import.meta.url), 'utf8'))
      const calls: string[] = []
      const overrides: Record<string, NodeExecutor> = {
        execution_event_wait: async () => { calls.push('wait'); return { invocation: null } },
        environment_bridge_input: async () => ({ observation, sessionId: observation.sessionId }),
        robot_status: async () => ({ context: {} }),
        conversation_history: async () => ({ history: [] }),
        persona_loader: async () => ({ persona: {} }),
        persona_formatter: async () => ({ formatted: '' }),
        active_desires: async () => ({ desires: [] }),
        observation_history: async () => ({ observations: [] }),
        save_visual_observation: async () => ({ observation: null }),
        robot_autonomy_activity_history: async () => ({ history: [] }),
        execution_context: async () => ({ context: { task: { objective: 'Original objective.' } }, needsGoalReview: false, awaitContext: false }),
        robot_goal_review_context: async () => ({ messages: [], frames: [] }),
        model_router: async () => ({ response: JSON.stringify({ outcome, objective: 'Reviewed objective.', completionCriteria: 'Recorded evidence establishes the outcome.',
          reason: 'Recorded model selection.', observationSummary: 'Recorded result.', completionEvidence: 'Recorded receipt.',
          requiredCompletionBasis: 'visual_observation' }) }),
        robot_status_out: async inputs => { calls.push('status'); return { persisted: true, status: inputs.taskDecision } },
        active_operator_dispatch: async () => { throw new Error('Review must not dispatch a new activity') },
        workflow_call: async () => { throw new Error('Goal Review cannot start another workflow') },
        conversation_buffer: async () => { throw new Error('Goal Review cannot publish conversation') },
        memory_capture: async () => { throw new Error('Goal Review cannot publish response memory') },
        tts: async () => { throw new Error('Goal Review cannot publish speech') },
        environment_expression_feedback: async inputs => ({ control: inputs.control, token: 'simulated-display', feedback: {} }),
        environment_face_expression: async inputs => ({ control: inputs.control, status: 'simulated' }),
      }
      const originals = new Map<string, NodeExecutor>()
      for (const [id, execute] of Object.entries(overrides)) {
        originals.set(id, nodeRegistry.get(id)!.execute)
        nodeRegistry.get(id)!.execute = execute
        nodeExecutors.set(id, execute)
      }
      try {
        const state = await executeGraph(review, { username: 'fixture', operatorMode: mode })
        assert.equal(state.status, 'completed', state.error?.stack)
        assert.equal(state.nodes.get('parser')?.status, 'completed')
        assert.deepEqual(calls, ['status'])
        const outputs = state.nodes.get('parser')!.outputs!
        assert.equal(outputs.assessment.outcome, outcome)
        assert.equal('invocation' in outputs, false)
        assert.equal('awaitContinuation' in outputs, false)
        assert.equal('response' in outputs, false)
      } finally {
        for (const [id, execute] of originals) { nodeRegistry.get(id)!.execute = execute; nodeExecutors.set(id, execute) }
      }
    })
  }
}

test('autonomous visual planning uses the selected vision role with the existing action and conversation owners', async () => {
  await simulate({ action: true, response: true, visionPlanner: true })
})

test('Goal Review outcome continue emits next-step continuation in Semi/Full and suppresses it in Reactive', async () => {
  const { robotGoalReviewParserNode } = await import('./goal-review-parser.node.js')
  const execution = { task: { objective: 'Approach red drawer and inspect TAG-00' } }
  const payload = {
    outcome: 'continue',
    objective: 'Approach red drawer and inspect TAG-00',
    completionCriteria: 'Close view of TAG-00 acquired and remarked upon',
    requiredCompletionBasis: 'visual_observation',
    reason: 'Turned left and spotted the red drawer; still need to walk closer and speak.',
    observationSummary: 'Red drawer visible ahead at medium range.',
    completionEvidence: '',
    nextStepInstruction: 'Walk closer to the red drawer, inspect TAG-00, and comment aloud on what you see.',
  }
  const fullOut = await robotGoalReviewParserNode.execute(
    { response: JSON.stringify(payload), execution },
    { operatorMode: 'full' } as any,
    {},
  )
  assert.equal(fullOut.taskDecision.outcome, 'continue')
  assert.equal(fullOut.taskDecision.objectiveComplete, false)
  assert.equal(fullOut.continuation?.autonomy, true)
  assert.equal(
    fullOut.continuation?.robotOperatorContext?.plannerDecision?.instruction,
    payload.nextStepInstruction,
  )

  const reactiveOut = await robotGoalReviewParserNode.execute(
    { response: JSON.stringify(payload), execution },
    { operatorMode: 'reactive' } as any,
    {},
  )
  assert.equal(reactiveOut.continuation, null)

  await assert.rejects(
    () => robotGoalReviewParserNode.execute(
      { response: JSON.stringify({ ...payload, nextStepInstruction: '' }), execution },
      { operatorMode: 'full' } as any,
      {},
    ),
    /non-empty nextStepInstruction/,
  )
})

test('Observer capture replaces old trigger evidence through the actual handoff into both consumer contexts', async () => {
  const observer = JSON.parse(fs.readFileSync(new URL('../../../../../etc/cognitive-graphs/boredom-observer-mode.json', import.meta.url), 'utf8'))
  const { environmentBridgeInputNode } = await import('../environment/bridge-input.node.js')
  const { environmentImageInputNode } = await import('../environment/image-input.node.js')
  const frame = { id: 'new-capture', timestamp: '2026-10-08T18:01:00.000Z', dataUrl: 'data:image/jpeg;base64,/9j/2gAA/9k=',
    metadata: { actionId: 'capture-1', robotId: 'p4', epoch: 2, counter: 22 } }
  const freshObservation = { ...observation, timestamp: frame.timestamp, visual: frame,
    feedback: [{ id: 'receipt', type: 'completed', actionId: 'capture-1', timestamp: frame.timestamp }] }
  const nodes = new Map(observer.nodes.map((node: any) => [node.id, node]))
  const results: Record<string, any> = { 'capture-result': { observation: freshObservation },
    'decision-parser': { decision: plannerDecision }, 'robot-operator-input': { robotObserver },
    execution: { context: { task: null } }, 'observation-status': { status: {} } }
  const calls: Record<string, any> = { 'captured-observation': environmentBridgeInputNode.execute,
    'image-input': environmentImageInputNode.execute,
    'environment-dispatch': nodeRegistry.get('robot_operator_environment_dispatch')!.execute }
  const context = { username: 'fixture', currentTime: frame.timestamp, environmentObservation: observation,
    environmentObservationCurrent: false, robotOperatorContext: { robotObserver } }
  for (const id of ['captured-observation', 'image-input', 'environment-dispatch']) {
    const inputs = Object.fromEntries(observer.edges.filter((edge: any) => edge.target === id)
      .map((edge: any) => [edge.targetHandle, results[edge.source]?.[edge.sourceHandle]]))
    results[id] = await calls[id](inputs, context, (nodes.get(id) as any).data.properties)
  }
  const handoff = results['environment-dispatch'].invocation.context
  assert.equal(handoff.environmentObservationCurrent, true)
  assert.equal(handoff.robotOperatorContext.currentVisualEvidence, true)
  assert.deepEqual(handoff.environmentObservation.visual, frame)
  assert.equal(handoff.environmentObservation.timestamp, frame.timestamp)
  const childObservation = await environmentBridgeInputNode.execute({}, handoff, {})
  const childImages = await environmentImageInputNode.execute({ visual: childObservation.visual,
    observationCurrent: childObservation.isTriggeringObservation }, {})
  assert.equal(childImages.current, true)
  for (const purpose of ['task', 'conversation']) {
    const result = await environmentContextBuilderNode.execute({ observation: childObservation.observation,
      sourceObservation: childObservation.observation, observationCurrent: childObservation.isTriggeringObservation,
      plannerDecision: handoff.robotOperatorContext.plannerDecision, robotObserver,
      images: childImages.images, frames: childImages.frames,
      routingAnalysis: { needsAction: true, needsResponse: true, taskContext: ['vision'], conversationContext: ['vision'] },
    }, { currentTime: frame.timestamp }, { purpose, systemPrompt: '' })
    assert.equal(result.selectedContext.inputSource, 'autonomy')
    assert.equal(result.selectedContext.evidenceAvailability.currentVision, true)
    assert.equal(result.selectedContext.currentEnvironment.visualFrames[0].id, frame.id)
    assert.equal(result.selectedContext.currentEnvironment.visualFrames[0].timestamp, frame.timestamp)
    assert.equal(result.messages[1].content[1].image_url.url, frame.dataUrl)
  }
})

test('input join preserves each source and producers replace inherited source-specific fields', async () => {
  const { environmentEventRequestNode, bodyEventDecisionNode } = await import('../environment/body-event.node.js')
  const { robotOperatorEnvironmentDispatchNode } = await import('./environment-dispatch.node.js')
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
  const eventRequest = await bodyEventDecisionNode.execute({ response: JSON.stringify({ decision: 'delegate',
    instruction: 'Inspect this new event', reason: 'New event evidence' }) },
    { environmentObservation: { ...observation, state: { bodyEvent: event } }, robotOperatorContext: inputs }, {})
  assert.equal(Object.hasOwn(eventRequest.invocation.context, 'robotOperatorContext'), true)
  assert.equal(eventRequest.invocation.context.robotOperatorContext, undefined)
  const dispatch = await robotOperatorEnvironmentDispatchNode.execute({ decision: plannerDecision, observation, robotObserver },
    { username: 'fixture', bodyEventDecision: oldEvent }, { graph: 'environment' })
  assert.equal(dispatch.invocation.graph, 'environment')
  assert.equal(Object.hasOwn(dispatch.invocation.context, 'bodyEventDecision'), true)
  assert.equal(dispatch.invocation.context.bodyEventDecision, undefined)
})

test('body event decisions preserve null instructions only for no-action results', async () => {
  const { bodyEventDecisionNode } = await import('../environment/body-event.node.js')
  for (const instruction of ['', null]) {
    const decision = { decision: 'none', instruction, reason: 'The supplied evidence does not require another response.' }
    const result = await bodyEventDecisionNode.execute({ response: JSON.stringify(decision) }, {}, {})
    assert.equal(result.delegate, false)
    assert.equal(result.invocation, null)
    assert.deepEqual(result.decision, decision, 'The parsed result is preserved without manufacturing an instruction')
  }
  for (const instruction of [null, '', '  ', undefined, 0, {}]) {
    await assert.rejects(() => bodyEventDecisionNode.execute({ response: JSON.stringify({ decision: 'delegate',
      instruction, reason: 'A response was selected.' }) }, {}, {}), /Event decision requires/)
  }
  for (const instruction of [undefined, 0, {}]) {
    await assert.rejects(() => bodyEventDecisionNode.execute({ response: JSON.stringify({ decision: 'none',
      instruction, reason: 'No response was selected.' }) }, {}, {}), /Event decision requires/)
  }
  await assert.rejects(() => bodyEventDecisionNode.execute({ response: JSON.stringify({ decision: 'none',
    instruction: null, reason: null }) }, {}, {}), /Event decision requires/)
})

test('autonomy memory and inactivity ports are visible in the browser schema', async () => {
  const { getNodeSchema } = await import('../schemas.js')
  const context = getNodeSchema('robot_autonomy_controller_context')!
  assert.ok(context.inputs.some(input => input.name === 'memoryContext'))
  assert.ok(getNodeSchema('active_operator_dispatch')!.outputs.some(output => output.name === 'inactiveReason'))
})

test('supplied context avoids duplicate reads only for matching downstream selections', async () => {
  const { environmentVisualReadNode, environmentImageInputNode } = await import('../environment/image-input.node.js');
  const { environmentEventRequestNode } = await import('../environment/body-event.node.js');
  let reads = 0;
  const context: any = { username: 'fixture', graphExecution: { dispatch: () => { reads++; return { effectId: 'next-read' } } } };
  const frame = { id: 'supplied-frame', timestamp, dataUrl: 'data:image/jpeg;base64,/9j/2gAA/9k=' };
  const memories = [{ id: 'remembered', content: 'The retained account.', role: 'user', source: 'conversation', timestamp, score: 0.9 }];
  const packet = { sources: {
    vision: { value: { frames: [frame], current: true }, scope: { sessionId: 'fixture-body' } },
    memory: { value: { memories, query: 'retained account', searchPerformed: true },
      scope: { query: 'retained account', searchTopK: 12 } },
    conversationHistory: { value: { history: [{ role: 'user', content: 'Original words.', timestamp }] },
      scope: { mode: 'conversation', limit: 8, includeInnerDialogue: false } },
  } };
  const joined = await environmentEventRequestNode.execute({ plannerDecision, selectedContext: packet }, {}, {});
  assert.deepEqual(joined.selectedContext, packet);
  const human = await environmentEventRequestNode.execute({ message: 'A new request.', plannerDecision, selectedContext: packet }, {}, {});
  assert.equal(human.selectedContext, null);
  assert.deepEqual(await environmentVisualReadNode.execute({ sessionId: 'fixture-body', selectedContext: packet }, context, {}), { work: null });
  const image = await environmentImageInputNode.execute({ sessionId: 'fixture-body', selectedContext: packet, observationCurrent: false }, {});
  assert.equal(image.frames[0].id, frame.id);
  assert.equal(image.frames[0].timestamp, timestamp);
  assert.equal(reads, 0);
  await environmentVisualReadNode.execute({ sessionId: 'other-body', selectedContext: packet }, context, {});
  assert.equal(reads, 1);
  const router = nodeRegistry.get('memory_router')!;
  const reused = await router.execute({ selectedContext: packet, orchestratorHints: { needsMemory: true, memoryQuery: 'retained account' } }, context, { dispatch: true, topK: 3 });
  assert.deepEqual(reused.memories, memories);
  assert.equal(reused.searchPerformed, false);
  assert.equal(reads, 1);
  await router.execute({ selectedContext: packet, orchestratorHints: { needsMemory: true, memoryQuery: 'a different account' } }, context, { dispatch: true, topK: 3 });
  assert.equal(reads, 2);
  const history = await nodeRegistry.get('conversation_history')!.execute({ selectedContext: packet }, context, { mode: 'conversation', limit: 8, includeInnerDialogue: false });
  assert.deepEqual(history.history, packet.sources.conversationHistory.value.history);
});


test('selected inactive persona remains an attributed completed read in the handoff', async () => {
  const context = nodeRegistry.get('robot_autonomy_controller_context')!
  const result = await context.execute({ instruction: 'Assess the supplied context.', observation, persona: null,
    contextSelection: { contextSources: ['persona.identity'] }, activationState: { mode: 'semi', operations: [] },
  }, {} as any, {})
  assert.equal(result.valid, true)
  assert.deepEqual(result.selectedContext.sources.persona, { value: null, scope: {} })
})

test('controller selection summarizes systemIssues compactly while assessment preserves all tickets without redundant history', async () => {
  const context = nodeRegistry.get('robot_autonomy_controller_context')!
  const largeIssues = Array.from({ length: 200 }, (_, index) => {
    const createdAt = new Date(Date.UTC(2026, 10, 13, 12, 0, index)).toISOString()
    const errorEvidence = {
      source: 'system',
      eventId: `evt-${index}`,
      message: `Unhandled subsystem failure #${index}: ${'stack-frame '.repeat(40)}`,
      stack: `Error: failure #${index}\n${'    at worker.ts:42:9\n'.repeat(12)}`,
      occurredAt: createdAt,
      taskId: `task-${index}`,
    }
    return {
      id: `ticket-${index}`,
      origin: 'system',
      createdAt,
      updatedAt: createdAt,
      status: 'new',
      feedbackTargetType: 'task',
      feedbackTargetId: `task-${index}`,
      category: 'system_error',
      priority: index === 37 ? 'critical' : index % 5 === 0 ? 'high' : 'medium',
      title: `Ticket ${index}`,
      description: `Detailed issue description ${index}`,
      errorEvidence,
      history: [{
        timestamp: createdAt,
        action: 'system_error_recorded',
        actor: 'system',
        details: { evidence: errorEvidence },
      }],
    }
  })
  const activationState = {
    mode: 'full',
    assessedAt: timestamp,
    localTime: '12:05:00',
    timeZone: 'America/Los_Angeles',
    bodyConnection: { connected: true, sessionId: observation.sessionId },
    systemIssues: largeIssues,
    operations: [],
  }

  const selection = await context.execute({ activationState, observation }, {} as any, { contextPurpose: 'selection' })
  assert.ok(selection.request.length < 2_000, `Selection request must remain compact (got ${selection.request.length} chars)`)
  const parsedSelection = JSON.parse(selection.request)
  assert.deepEqual(parsedSelection.systemIssues, {
    count: 200,
    highestPriority: 'critical',
    latestCreatedAt: largeIssues[199].createdAt,
  })
  assert.equal(selection.request.includes('ticket-0'), false)
  assert.equal(selection.request.includes('system_error_recorded'), false)

  const assessment = await context.execute({
    instruction: 'Assess operations.',
    fullInstruction: 'Assess Full Autonomy operations.',
    observation,
    activationState,
  }, {} as any, { contextPurpose: 'assessment' })
  assert.equal(assessment.valid, true)
  const envelope = parseContext(assessment.messages[1].content)
  assert.equal(envelope.activeOperator.systemIssues.length, 200)
  for (let i = 0; i < 200; i++) {
    const projected = envelope.activeOperator.systemIssues[i]
    const source = largeIssues[i]
    assert.equal(projected.id, source.id)
    assert.equal(projected.origin, source.origin)
    assert.equal(projected.createdAt, source.createdAt)
    assert.equal(projected.updatedAt, source.updatedAt)
    assert.equal(projected.status, source.status)
    assert.equal(projected.feedbackTargetType, source.feedbackTargetType)
    assert.equal(projected.feedbackTargetId, source.feedbackTargetId)
    assert.equal(projected.category, source.category)
    assert.equal(projected.priority, source.priority)
    assert.equal(projected.title, source.title)
    assert.equal(projected.description, source.description)
    assert.deepEqual(projected.errorEvidence, source.errorEvidence)
    assert.equal('history' in projected, false)
  }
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

test('Save Visual Observation records inner experiential takeaway on autonomous runs only', async () => {
  const { saveVisualObservationNode } = await import('../environment/save-visual-observation.node.js')
  const frame = { id: 'frame-auto-1', timestamp: '2026-10-08T18:05:00.000Z', source: 'robot-camera' }
  const dispatches: any[] = []
  const makeExec = () => ({
    executionId: 'exec-auto-1',
    occurrenceId: 'occ-auto-1',
    recordFrames: () => {},
    recordObservation: () => {},
    task: () => null,
    dispatch: (intent: any) => { dispatches.push(intent); return { effectId: 'eff-1', ...intent } },
  })
  await saveVisualObservationNode.execute({
    visualObservation: { summary: 'A bright green bar beside the red drawer unit', frameIds: ['frame-auto-1'], uncertainties: [] },
    frames: [frame],
    observation,
  }, {
    username: 'fixture',
    graphExecution: makeExec(),
    robotOperatorContext: { robotObserver },
  } as any)
  assert.equal(dispatches.length, 1)
  assert.equal(dispatches[0].kind, 'buffer_entry')
  assert.equal(dispatches[0].payload.mode, 'inner')
  assert.match(dispatches[0].payload.message.content, /\[Observed\] A bright green bar/)

  dispatches.length = 0
  await saveVisualObservationNode.execute({
    visualObservation: { summary: 'User requested look', frameIds: ['frame-auto-1'], uncertainties: [] },
    frames: [frame],
    observation,
  }, {
    username: 'fixture',
    graphExecution: makeExec(),
  } as any)
  assert.equal(dispatches.length, 0)
})
