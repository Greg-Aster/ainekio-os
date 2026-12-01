import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { selectActivatedOperations, type ActivationUpdate } from './activation.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'activation-'))
process.env.METAHUMAN_ROOT = root
const { registerProfileStorageConfigGetter } = await import('../path-builder.js')
registerProfileStorageConfigGetter(username => ({ path: path.join(root, 'profiles', username), type: 'internal' }))
const { eventBus } = await import('../infrastructure/event-bus/client.js')
eventBus.disconnect()

const update = (operationId: string, activation: number): ActivationUpdate => ({
  operationId,
  activation,
  reason: 'Recorded context',
  instruction: 'Full unchanged intention',
})
const operations = [{ id: 'reflector' }, { id: 'daydreamer' }, { id: 'curiosity' }]

function connection(online: boolean, sessionId = 'fixture-body') {
  const now = new Date().toISOString()
  fs.mkdirSync(path.join(root, 'logs/run'), { recursive: true })
  fs.writeFileSync(path.join(root, 'logs/run/environment-bridge-state.json'), JSON.stringify({
    enabled: true,
    updatedAt: now,
    feedback: [],
    sessions: {
      [sessionId]: {
        sessionId,
        environmentId: 'fixture',
        adapter: 'ainekio',
        status: 'connected',
        firstSeenAt: now,
        lastSeenAt: now,
        latestObservation: {
          sessionId,
          timestamp: now,
          state: {
            adapterConnected: true,
            body: { authenticated: online, robotId: 'p4' },
            gateway: { robots: { p4: { connection_state: online ? 'online' : 'offline' } } },
          },
        },
      },
    },
  }))
}
connection(true)

const levels = [update('reflector', 99.9), update('daydreamer', 100), update('curiosity', 100)]

test('mode rules cover Semi boundary, all qualifying operations, Full ties, empty choices and Reactive', () => {
  assert.deepEqual(selectActivatedOperations(levels, 'semi'), levels.slice(1))
  assert.deepEqual(selectActivatedOperations(levels, 'full'), [levels[1]])
  assert.deepEqual(selectActivatedOperations([update('reflector', 0), update('daydreamer', 0)], 'full'), [])
  assert.deepEqual(selectActivatedOperations([update('reflector', 24), update('daydreamer', 41)], 'full'), [update('daydreamer', 41)])
  assert.deepEqual(selectActivatedOperations(levels, 'reactive'), [])
  assert.deepEqual(selectActivatedOperations([], 'full'), [])
})

test('assessment survives process reopening and unrelated queue-history eviction', async () => {
  const { openExecutionStore } = await import('../durable-execution/storage.js')
  const { ExecutionCheckpointer } = await import('../durable-execution/checkpointer.js')
  fs.mkdirSync(path.join(root, 'profiles/fixture'), { recursive: true })
  const store = openExecutionStore('fixture')
  const definition = {
    graphId: 'operator',
    graphHash: 'fixture',
    runtimeVersion: 'fixture',
    checkpointSchemaVersion: 1,
    nodeVersions: { active_operator_dispatch: '1' },
  }
  const record = store.enter('fixture', definition, 'assessment', {
    graph: { name: 'Active Operator' },
    context: {
      username: 'fixture',
      robotOperatorContext: { robotObserver: { requestedBy: 'robot-autonomy-controller' } },
    },
  })
  const lease = store.claim(record.executionId, definition)
  const assessment = {
    executionId: record.executionId,
    mode: 'full',
    assessmentReason: 'Preserve the selected intention and its basis.',
    memoryRequest: { memoryQuery: 'Prior selected topic' },
    assessedAt: '2026-10-15T12:00:00Z',
    updates: levels,
    levels: {
      reflector: { ...levels[0], assessedAt: '2026-10-15T12:00:00Z', mode: 'full' },
      daydreamer: { ...levels[1], assessedAt: '2026-10-14T12:00:00Z' },
    },
    selected: levels.slice(1),
  }
  await new ExecutionCheckpointer(store, lease).put(
    { configurable: { thread_id: record.executionId } },
    {
      v: 4,
      id: randomUUID(),
      ts: new Date().toISOString(),
      channel_versions: {},
      versions_seen: {},
      channel_values: {
        nodeEntries: [['editable-id', {
          status: 'completed',
          definition: { type: 'robot_autonomy_controller_parser' },
          outputs: { assessment },
        }]],
      },
    },
    { source: 'loop', step: 0, parents: {} },
  )
  store.settle(lease, 'completed')
  store.release(lease)
  const failed = store.enter('fixture', definition, 'later-failed-assessment', {
    graph: { name: 'Active Operator' },
    context: {
      username: 'fixture',
      robotOperatorContext: { robotObserver: { requestedBy: 'robot-autonomy-controller' } },
    },
  })
  const failedLease = store.claim(failed.executionId, definition)
  store.settle(failedLease, 'failed')
  store.release(failedLease)
  store.close()
  const { readActivationAssessments } = await import('./activation-history.js')
  assert.deepEqual(await readActivationAssessments('fixture', 1), [assessment])
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  fs.copyFileSync(new URL('../../../../etc/agents.json', import.meta.url), path.join(root, 'etc/agents.json'))
  const { robotAutonomyTaskCatalogNode } = await import('../nodes/robot-operator/task-catalog.node.js')
  for (const mode of ['full', 'semi']) {
    fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
    fs.writeFileSync(path.join(root, 'etc/active-operator.json'), JSON.stringify({ autonomyMode: mode }))
    const catalog = await robotAutonomyTaskCatalogNode.execute({}, { username: 'fixture' }, { taskIds: [] })
    assert.deepEqual(
      catalog.activationState.previous,
      mode === 'full' ? assessment : null,
    )
    assert.deepEqual(
      catalog.memoryHints,
      mode === 'full' ? { needsMemory: true, memoryQuery: 'Prior selected topic' } : { needsMemory: false },
    )
    assert.equal(catalog.loopContext.origin, 'autonomy')
    assert.equal(catalog.loopContext.autonomyMode, mode)
  }
})

test('Semi admits multiple selected jobs independently; mode changes are applied at dispatch', async () => {
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  fs.copyFileSync(new URL('../../../../etc/agents.json', import.meta.url), path.join(root, 'etc/agents.json'))
  const { activeOperatorDispatchNode } = await import('../nodes/robot-operator/activation-dispatch.node.js')
  const tasks = operations.map(operation => ({
    ...operation,
    name: operation.id,
    kind: 'agent',
    handler: `agent.${operation.id}`,
    taskType: 'generic',
    priority: 'low',
    tags: [],
  }))
  const calls: any[] = []
  const context = {
    username: 'fixture',
    graphExecution: {
      executionId: 'assessment',
      dispatch: (effect: any) => {
        calls.push(effect)
        return { effectId: `effect-${calls.length}` }
      },
    },
  } as any
  const assessment = { executionId: 'assessment', assessedAt: '2026-10-15T12:00:00Z', mode: 'full', updates: levels, levels: {}, selected: [levels[1]] }
  fs.writeFileSync(path.join(root, 'etc/active-operator.json'), JSON.stringify({ autonomyMode: 'semi' }))
  const result = await activeOperatorDispatchNode.execute({ assessment, availableTasks: tasks }, context, {})
  assert.deepEqual(calls.map(effect => effect.payload.input.agentId), ['daydreamer', 'curiosity'])
  assert.ok(calls.every(effect => effect.payload.executionScope === 'independent'))
  assert.equal(result.innerEntries.length, 2)
  assert.ok(result.innerEntries.every((entry: any) => entry.meta.source === 'autonomy'))
  assert.equal(result.requests[0].input.graphContext.taskBrief, JSON.stringify(result.requests[0].input.plannerDecision))
  fs.writeFileSync(path.join(root, 'etc/active-operator.json'), JSON.stringify({ autonomyMode: 'reactive' }))
  const dormant = await activeOperatorDispatchNode.execute({ assessment, availableTasks: tasks }, context, {})
  assert.equal(dormant.requests.length, 0)
  assert.equal(calls.length, 2)
})

test('a disconnected body remains reported while model-selected nonphysical activity proceeds', async () => {
  const { readRobotOperatorBodyConnection } = await import('../robot-operator.js')
  const { activeOperatorDispatchNode } = await import('../nodes/robot-operator/activation-dispatch.node.js')
  const { robotAutonomyTaskCatalogNode } = await import('../nodes/robot-operator/task-catalog.node.js')
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  fs.copyFileSync(new URL('../../../../etc/agents.json', import.meta.url), path.join(root, 'etc/agents.json'))
  fs.writeFileSync(path.join(root, 'etc/active-operator.json'), JSON.stringify({ autonomyMode: 'full' }))
  connection(false)
  assert.equal(readRobotOperatorBodyConnection('fixture-body').connected, false, 'A connected gateway is insufficient')
  const catalog = await robotAutonomyTaskCatalogNode.execute(
    {},
    { username: 'fixture', robotOperatorContext: { sessionId: 'fixture-body' } } as any,
    { taskIds: [], includeActivityHistory: false },
  )
  const choice = { ...update('reflector', 80), target: null }
  const tasks = [{
    id: 'reflector',
    name: 'Reflection',
    kind: 'agent',
    handler: 'agent.reflector',
    taskType: 'reflection',
    priority: 'low',
    tags: [],
  }]
  const effects: any[] = []
  const dispatch = await activeOperatorDispatchNode.execute(
    {
      assessment: { executionId: 'late', assessedAt: '2026-10-25T12:00:00Z', mode: 'full', updates: [choice], selected: [choice] },
      availableTasks: tasks,
      observation: { sessionId: 'fixture-body' },
    },
    { username: 'fixture', graphExecution: { dispatch(effect: any) { effects.push(effect) } } } as any,
    {},
  )
  assert.equal(dispatch.requests.length, 1)
  assert.equal(effects[0].payload.input.agentId, 'reflector')
  assert.equal(catalog.activationState.bodyConnection.connected, false)
  connection(true, 'different-body')
  assert.equal(readRobotOperatorBodyConnection('fixture-body').connected, false)
  connection(true)
  assert.equal(readRobotOperatorBodyConnection('fixture-body').connected, true)
})

test('an autonomous continuation keeps its execution goal, authorship and real outcome through durable delivery', async () => {
  const { activeOperatorDispatchNode } = await import('../nodes/robot-operator/activation-dispatch.node.js')
  const { executionEventWaitNode } = await import('../nodes/utility/execution-event-wait.node.js')
  const { ExecutionStore } = await import('../durable-execution/store.js')
  const { executionContextNode } = await import('../nodes/utility/execution-context.node.js')
  connection(true)
  fs.writeFileSync(path.join(root, 'etc/active-operator.json'), JSON.stringify({ autonomyMode: 'full' }))
  const filename = path.join(root, 'continuation.sqlite')
  let store = new ExecutionStore(filename)
  const definition = {
    graphId: 'fixture',
    graphHash: 'fixture',
    runtimeVersion: 'fixture',
    checkpointSchemaVersion: 1,
    nodeVersions: { execution_event_wait: 'fixture' },
  }
  const receiver = store.enter('fixture', definition, 'existing-work', {
    graph: { scheduler: { eventInputNodeId: 'receive' } },
    context: { userMessage: null },
  })
  const sender = store.create('fixture', definition)
  const objective = {
    objectiveId: 'same-visual-goal',
    executionId: receiver.executionId,
    instruction: 'Inspect the reflective object and obtain a clearer view.',
    source: 'autonomy',
    objective: 'A clearer view of the reflective object',
    completionCriteria: 'A returned image shows the object clearly.',
    decision: { outcome: 'continue', requiredCompletionBasis: 'visual_observation' },
    updatedAt: '2026-10-25T20:00:00Z',
  }
  store.db.transaction(() => store.commitTransition(receiver.executionId, 'original-task', { transitionId: 'original', task: objective as any }))()
  const calls: any[] = []
  const intention = 'Continue the same objective; the accepted camera command alone did not establish a clear view.'
  const result = await activeOperatorDispatchNode.execute({
    assessment: {
      executionId: sender.executionId,
      assessedAt: '2026-10-25T20:00:01Z',
      updates: [{
        ...update('robot-autonomy-executor', 90),
        instruction: intention,
        target: { kind: 'execution', executionId: receiver.executionId },
      }],
    },
    availableTasks: [{
      id: 'robot-autonomy-executor',
      name: 'Robot Autonomy Executor',
      kind: 'environment-executor',
      handler: 'environment.observation',
      taskType: 'environment_observation',
      priority: 'low',
    }],
    observation: {
      sessionId: 'fixture-body',
      timestamp: '2026-10-25T20:00:00Z',
      adapter: 'fixture',
      environmentId: 'fixture',
      capabilities: { actions: ['captureImage'] },
    },
  }, { username: 'fixture', graphExecution: { dispatch: (effect: any) => calls.push(effect) } } as any, {})
  assert.deepEqual(result.requests, [], 'Continuation creates no competing independent objective')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].kind, 'execution_event')
  assert.equal(calls[0].payload.kind, 'autonomy_trigger')
  const effect = { ...calls[0], effectId: 'continuation' }
  store.db.transaction(() => store.commitTransition(sender.executionId, 'selected', { transitionId: 'selected', dispatches: [effect] }))()
  store.deliverExecutionInput(effect.effectId)
  store.close()
  store = new ExecutionStore(filename)
  try {
    store.deliverExecutionInput(effect.effectId)
    const events = store.events(receiver.executionId)
    assert.equal(events.length, 1, 'Delivery retry does not replay the instruction')
    const passed = await executionEventWaitNode.execute(
      {},
      { graphExecution: { waitForEvent: () => events[0] } } as any,
      { autonomyGraph: 'environment', userGraph: 'environment' },
    )
    assert.equal(passed.invocation.graph, 'environment')
    assert.equal(passed.invocation.context.userMessage, null)
    assert.equal(passed.invocation.context.userMessageEntry, null)
    assert.equal(passed.invocation.context.robotOperatorContext.plannerDecision.instruction, intention)
    assert.equal(passed.invocation.context.robotOperatorContext.robotObserver.triggerSource, 'autonomy')
    assert.deepEqual(store.task(receiver.executionId), objective, 'Admission does not replace or complete the objective')
    store.appendEvent(receiver.executionId, {
      eventId: 'camera-accepted',
      kind: 'physical_result',
      actionId: 'camera',
      payload: { feedback: { actionId: 'camera', type: 'completed', message: 'Capture command completed' } },
    })
    const next = await executionContextNode.execute({}, {
      graphExecution: {
        executionId: receiver.executionId,
        task: () => store.task(receiver.executionId),
        events: () => store.events(receiver.executionId),
        activeExecutions: () => [],
      },
    } as any, {})
    assert.equal(next.context.task.instruction, objective.instruction)
    assert.equal(next.context.task.decision.outcome, 'continue')
    assert.equal(next.context.events.at(-1).payload.feedback.message, 'Capture command completed')
    assert.equal(next.context.task.decision.requiredCompletionBasis, 'visual_observation')

    const fallbackEffects: any[] = []
    await activeOperatorDispatchNode.execute({
      assessment: {
        executionId: 'sender-non-steerable',
        assessedAt: '2026-10-25T20:00:02Z',
        updates: [{
          ...update('robot-autonomy-executor', 95),
          instruction: 'Start a fresh room check.',
          target: { kind: 'execution', executionId: 'boredom-spin-1' },
        }],
      },
      availableTasks: [{
        id: 'robot-autonomy-executor',
        name: 'Robot Autonomy Executor',
        kind: 'environment-executor',
        handler: 'environment.observation',
        taskType: 'environment_observation',
        priority: 'low',
      }],
      observation: {
        sessionId: 'fixture-body',
        timestamp: '2026-10-25T20:00:00Z',
        adapter: 'fixture',
        environmentId: 'fixture',
        capabilities: { actions: ['captureImage'] },
      },
    }, {
      username: 'fixture',
      graphExecution: {
        activeExecutions: () => [{ executionId: 'boredom-spin-1', canSteer: false }],
        dispatch: (eff: any) => fallbackEffects.push(eff),
      },
    } as any, {})
    assert.equal(fallbackEffects.length, 1)
    assert.equal(
      fallbackEffects[0].kind,
      'coordinator_work',
      'Targeting a non-steerable execution falls back to independent work instead of throwing ExecutionConflictError',
    )
  } finally {
    store.close()
  }
})

test('a Desire target delegates its existing lifecycle operation without manufacturing robot work', async () => {
  connection(true)
  fs.writeFileSync(path.join(root, 'etc/active-operator.json'), JSON.stringify({ autonomyMode: 'full' }))
  const { activeOperatorDispatchNode } = await import('../nodes/robot-operator/activation-dispatch.node.js')
  for (const operation of ['plan', 'execute', 'review', 'checkin']) {
    const effects: any[] = []
    await activeOperatorDispatchNode.execute({
      assessment: {
        executionId: `selection-${operation}`,
        assessedAt: '2026-10-25T20:00:00Z',
        updates: [{ ...update('desire-agent', 80), target: { kind: 'desire', desireId: 'desire-existing', operation } }],
      },
      availableTasks: [{ id: 'desire-agent', name: 'Desire Agent', kind: 'agent' }],
    }, { username: 'fixture', graphExecution: { dispatch: (effect: any) => effects.push(effect) } } as any, {})
    assert.equal(effects.length, 1)
    assert.equal(effects[0].kind, 'coordinator_work')
    assert.equal(effects[0].payload.executionScope, 'independent')
    assert.equal(effects[0].payload.metadata.desireAgentOperation, operation)
    assert.equal(effects[0].payload.metadata.producer, 'desire-agent')
    assert.equal(effects[0].payload.source, 'autonomy')
    assert.equal(effects[0].payload.handler.startsWith('environment.'), false)
  }
})

test('Active Operator graph restores single-LLM activation assessment with inner dialogue and dev thinking-aloud TTS', () => {
  const graph = JSON.parse(fs.readFileSync(new URL('../../../../etc/cognitive-graphs/robot-autonomy-controller-mode.json', import.meta.url), 'utf8'))
  const modelRouters = graph.nodes.filter((item: any) => item.data.nodeType === 'model_router')
  assert.equal(modelRouters.length, 1)
  assert.equal(modelRouters[0].data.properties.role, 'autonomy')
  assert.equal(modelRouters[0].data.properties.format, 'json')
  assert.equal(graph.nodes.filter((item: any) => item.data.nodeType === 'orchestrator_llm').length, 0)
  assert.equal(graph.nodes.filter((item: any) => item.data.nodeType === 'robot_autonomy_controller_parser').length, 1)
  assert.equal(graph.nodes.filter((item: any) => item.data.nodeType === 'active_operator_dispatch').length, 1)
  assert.equal(graph.nodes.filter((item: any) => item.data.nodeType === 'inner_dialogue_buffer').length, 1)
  const devTts = graph.nodes.find((item: any) => item.id === 'tts-thinking-out')
  assert.equal(devTts?.data.nodeType, 'tts')
  assert.equal(devTts?.data.properties?.defaultMode, 'inner')
})

test('Semi parser accumulates [0, 100] deltas and resets triggered 100 operations back to 0 in persisted levels', async () => {
  const { robotAutonomyControllerParserNode } = await import('../nodes/robot-operator/autonomy-controller-parser.node.js')
  const tasks = [{ id: 'reflector' }, { id: 'curiosity' }]
  const step1 = await robotAutonomyControllerParserNode.execute(
    {
      response: JSON.stringify({
        updates: [{ operationId: 'reflector', delta: 60, reason: 'Building reflection pressure', instruction: 'Reflect on recent chat' }],
      }),
      availableTasks: tasks,
      activationState: { mode: 'semi', previous: null, assessedAt: '2026-11-28T10:00:00Z' },
    },
    { graphExecution: { executionId: 'semi-exec-1' } } as any,
    {},
  )
  assert.equal(step1.assessment.updates[0].activation, 60)
  assert.deepEqual(step1.assessment.selected, [])
  assert.equal(step1.assessment.levels.reflector.activation, 60)

  const step2 = await robotAutonomyControllerParserNode.execute(
    {
      response: JSON.stringify({
        updates: [
          { operationId: 'reflector', delta: 40, reason: 'Ready to reflect now', instruction: 'Reflect on recent chat' },
          { operationId: 'curiosity', delta: 30, reason: 'Mild curiosity', instruction: 'Wonder about the room' },
        ],
      }),
      availableTasks: tasks,
      activationState: { mode: 'semi', previous: step1.assessment, assessedAt: '2026-11-28T10:05:00Z' },
    },
    { graphExecution: { executionId: 'semi-exec-2' } } as any,
    {},
  )
  assert.equal(step2.assessment.updates[0].activation, 100)
  assert.deepEqual(step2.assessment.selected.map((item: any) => item.operationId), ['reflector'])
  assert.equal(step2.assessment.levels.reflector.activation, 0, 'Triggered Semi operation resets to 0 for the next cycle')
  assert.equal(step2.assessment.levels.curiosity.activation, 30, 'Non-triggered Semi operation retains accumulated activation')
})

test('active_operator_dispatch allows environment-executor without a connected physical body observation', async () => {
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  fs.copyFileSync(new URL('../../../../etc/agents.json', import.meta.url), path.join(root, 'etc/agents.json'))
  fs.writeFileSync(path.join(root, 'etc/active-operator.json'), JSON.stringify({ autonomyMode: 'full' }))
  const { activeOperatorDispatchNode } = await import('../nodes/robot-operator/activation-dispatch.node.js')
  const effects: any[] = []
  const choice = { ...update('robot-autonomy-executor', 90), instruction: 'Muse aloud to my companion.', target: null }
  const dispatch = await activeOperatorDispatchNode.execute(
    {
      assessment: { executionId: 'no-body-exec', assessedAt: '2026-11-28T10:00:00Z', mode: 'full', updates: [choice], selected: [choice] },
      availableTasks: [{
        id: 'robot-autonomy-executor',
        name: 'Robot Autonomy Executor',
        kind: 'environment-executor',
        handler: 'environment.observation',
        taskType: 'environment_observation',
        priority: 'low',
        tags: [],
      }],
    },
    { username: 'fixture', graphExecution: { executionId: 'no-body-exec', dispatch: (effect: any) => effects.push(effect) } } as any,
    {},
  )
  assert.equal(dispatch.requests.length, 1)
  assert.equal(effects.length, 1)
  assert.equal(effects[0].payload.input.observation, undefined)
  assert.equal(effects[0].payload.input.sessionId, undefined)
})

test('resolveActivationBaseline enforces 0% Semi baseline across Full carryover, mode re-entry, and tainted levels', async () => {
  const { resolveActivationBaseline } = await import('./activation.js')
  const fullAssessment = {
    executionId: 'full-1',
    assessedAt: '2026-11-27T20:00:00.000Z',
    mode: 'full' as const,
    updates: [update('robot-autonomy-executor', 88)],
    levels: {
      'robot-autonomy-executor': { ...update('robot-autonomy-executor', 88), assessedAt: '2026-11-27T20:00:00.000Z', mode: 'full' as const },
    },
    selected: [update('robot-autonomy-executor', 88)],
  }
  assert.equal(resolveActivationBaseline(fullAssessment, 'semi'), null, 'Full-mode assessments must never supply Semi baselines')
  assert.equal(resolveActivationBaseline(fullAssessment, 'semi', '2026-11-28T20:54:47.593Z'), null)
  assert.deepEqual(resolveActivationBaseline(fullAssessment, 'full'), fullAssessment)

  const priorSemi = {
    executionId: 'semi-old',
    assessedAt: '2026-11-28T20:50:00.000Z',
    mode: 'semi' as const,
    updates: [update('reflector', 60)],
    levels: {
      reflector: { ...update('reflector', 60), assessedAt: '2026-11-28T20:50:00.000Z', mode: 'semi' as const },
    },
    selected: [],
  }
  assert.equal(
    resolveActivationBaseline(priorSemi, 'semi', '2026-11-28T20:54:47.593Z'),
    null,
    'Semi assessments predating modeUpdatedAt must not carry into a newly entered Semi session',
  )
  assert.equal(
    resolveActivationBaseline({ ...priorSemi, assessedAt: 'not-a-timestamp' }, 'semi', '2026-11-28T20:54:47.593Z'),
    null,
    'Unparseable assessedAt must not bypass modeUpdatedAt floor',
  )

  const activeSemi = {
    executionId: 'semi-current',
    assessedAt: '2026-11-28T20:59:47.593Z',
    mode: 'semi' as const,
    updates: [update('reflector', 40)],
    levels: {
      reflector: { ...update('reflector', 40), assessedAt: '2026-11-28T20:59:47.593Z', mode: 'semi' as const },
      'robot-autonomy-executor': { ...update('robot-autonomy-executor', 88), assessedAt: '2026-11-27T20:00:00.000Z', mode: 'full' as const },
    },
    selected: [],
  }
  const filtered = resolveActivationBaseline(activeSemi, 'semi', '2026-11-28T20:54:47.593Z')
  assert.ok(filtered)
  assert.equal(filtered.levels.reflector?.activation, 40)
  assert.equal(filtered.levels['robot-autonomy-executor'], undefined, 'Non-semi level entries must be stripped from Semi baselines')
})

test('ModeController transitions and boot reset Semi Task Catalog baseline to 0% while preserving within-session accumulation', async () => {
  const { setAuditEnabled } = await import('../audit.js')
  const { claimWorkCoordinatorOwnership } = await import('../queue/work-submission.js')
  const { getQueueSystem } = await import('../queue/queue-system.js')
  const { openExecutionStore } = await import('../durable-execution/storage.js')
  const { ExecutionCheckpointer } = await import('../durable-execution/checkpointer.js')
  const { ModeController, loadActiveOperatorConfig, updateActiveOperatorConfig } = await import('./index.js')
  const { robotAutonomyTaskCatalogNode } = await import('../nodes/robot-operator/task-catalog.node.js')

  setAuditEnabled(false)
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  fs.mkdirSync(path.join(root, 'brain/agents/reflector'), { recursive: true })
  fs.writeFileSync(path.join(root, 'brain/agents/reflector/cli.ts'), 'export {}\n')
  fs.copyFileSync(new URL('../../../../etc/agents.json', import.meta.url), path.join(root, 'etc/agents.json'))
  fs.copyFileSync(new URL('../../../../etc/queue.json', import.meta.url), path.join(root, 'etc/queue.json'))
  claimWorkCoordinatorOwnership()

  const owner = 'semi-baseline-owner'
  fs.mkdirSync(path.join(root, 'profiles', owner), { recursive: true })
  const definition = {
    graphId: 'Editable Active Operator',
    graphHash: 'semi-baseline-fixture',
    runtimeVersion: 'fixture',
    checkpointSchemaVersion: 1,
    nodeVersions: { active_operator_dispatch: '1', robot_autonomy_controller_parser: '1' },
  }
  const waitTick = () => new Promise(resolve => setTimeout(resolve, 15))

  async function recordAssessment(key: string, mode: 'full' | 'semi', assessedAt: string, operationId: string, activation: number) {
    const store = openExecutionStore(owner)
    try {
      const record = store.enter(owner, definition, key, {
        graph: { name: 'Active Operator' },
        context: {
          username: owner,
          robotOperatorContext: { robotObserver: { requestedBy: 'robot-autonomy-controller' } },
        },
      })
      const lease = store.claim(record.executionId, definition)
      const entry = { ...update(operationId, activation), assessedAt, mode }
      const assessment = {
        executionId: record.executionId,
        assessedAt,
        mode,
        updates: [update(operationId, activation)],
        levels: { [operationId]: entry },
        selected: mode === 'full' || activation === 100 ? [update(operationId, activation)] : [],
      }
      await new ExecutionCheckpointer(store, lease).put(
        { configurable: { thread_id: record.executionId } },
        {
          v: 4,
          id: randomUUID(),
          ts: assessedAt,
          channel_versions: {},
          versions_seen: {},
          channel_values: {
            nodeEntries: [['parser', {
              status: 'completed',
              definition: { type: 'robot_autonomy_controller_parser' },
              outputs: { assessment },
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
  }

  try {
    fs.writeFileSync(path.join(root, 'etc/active-operator.json'), JSON.stringify({ autonomyMode: 'full', semiAssessmentMinutes: 5 }))
    await recordAssessment('prior-full', 'full', new Date().toISOString(), 'robot-autonomy-executor', 88)
    await waitTick()

    const controller = new ModeController()
    await controller.setMode('semi', owner)
    const enteredConfig = loadActiveOperatorConfig()
    assert.equal(enteredConfig.autonomyMode, 'semi')
    assert.ok(enteredConfig.modeUpdatedAt, 'Entering Semi must stamp modeUpdatedAt')

    const afterEnteringSemi = await robotAutonomyTaskCatalogNode.execute(
      {},
      { username: owner },
      { taskIds: ['robot-autonomy-executor', 'reflector'], includeActivityHistory: false },
    )
    assert.equal(afterEnteringSemi.activationState.previous, null, 'Prior Full 88% assessment must be ignored upon entering Semi')
    assert.deepEqual(
      afterEnteringSemi.activationState.operations.map((op: any) => [op.id, op.activation]),
      [['robot-autonomy-executor', 0], ['reflector', 0]],
    )

    // A Semi assessment recorded within the same Semi session carries its accumulated level forward.
    await waitTick()
    await recordAssessment('semi-cycle-1', 'semi', new Date().toISOString(), 'reflector', 40)
    const withinSession = await robotAutonomyTaskCatalogNode.execute(
      {},
      { username: owner },
      { taskIds: ['robot-autonomy-executor', 'reflector'], includeActivityHistory: false },
    )
    assert.equal(withinSession.activationState.previous?.executionId !== undefined, true)
    assert.equal(withinSession.activationState.operations.find((op: any) => op.id === 'reflector')?.activation, 40)

    // Updating semiAssessmentMinutes preserves modeUpdatedAt and within-session levels.
    const edited = updateActiveOperatorConfig({ semiAssessmentMinutes: 10 })
    assert.equal(edited.modeUpdatedAt, enteredConfig.modeUpdatedAt)
    const afterIntervalEdit = await robotAutonomyTaskCatalogNode.execute(
      {},
      { username: owner },
      { taskIds: ['reflector'], includeActivityHistory: false },
    )
    assert.equal(afterIntervalEdit.activationState.operations[0].activation, 40)

    // Leaving Semi to Reactive and re-entering Semi resets baseline to 0%.
    await waitTick()
    await controller.setMode('reactive', owner)
    await waitTick()
    await controller.setMode('semi', owner)
    const afterReentry = await robotAutonomyTaskCatalogNode.execute(
      {},
      { username: owner },
      { taskIds: ['reflector'], includeActivityHistory: false },
    )
    assert.equal(afterReentry.activationState.previous, null, 'Semi -> Reactive -> Semi must reset Semi baseline to 0%')
    assert.equal(afterReentry.activationState.operations[0].activation, 0)

    // Recording a Semi level and then booting into Semi (applyConfiguredMode) resets to 0% on boot.
    await waitTick()
    await recordAssessment('semi-before-boot', 'semi', new Date().toISOString(), 'reflector', 55)
    const beforeBoot = await robotAutonomyTaskCatalogNode.execute(
      {},
      { username: owner },
      { taskIds: ['reflector'], includeActivityHistory: false },
    )
    assert.equal(beforeBoot.activationState.operations[0].activation, 55)
    await waitTick()
    await controller.applyConfiguredMode(owner)
    const afterBoot = await robotAutonomyTaskCatalogNode.execute(
      {},
      { username: owner },
      { taskIds: ['reflector'], includeActivityHistory: false },
    )
    assert.equal(afterBoot.activationState.previous, null, 'Operations must start at 0% on boot in Semi mode')
    assert.equal(afterBoot.activationState.operations[0].activation, 0)
  } finally {
    await getQueueSystem().dispose()
  }
})

test.after(() => fs.rmSync(root, { recursive: true, force: true }))
