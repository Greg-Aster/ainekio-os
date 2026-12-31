import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { selectActivatedOperations, type ActivationUpdate } from './activation.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'activation-'))
process.env.METAHUMAN_ROOT = root
const { registerProfileStorageConfigGetter } = await import('../storage/path-builder.js')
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
  const { saveActiveOperatorConfig } = await import('./index.js')
  const { robotAutonomyTaskCatalogNode } = await import('../nodes/robot-operator/task-catalog.node.js')
  for (const mode of ['full', 'semi'] as const) {
    saveActiveOperatorConfig({ autonomyMode: mode, semiAssessmentMinutes: 5 })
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
  const { saveActiveOperatorConfig } = await import('./index.js')
  const assessment = { executionId: 'assessment', assessedAt: '2026-10-15T12:00:00Z', mode: 'full', updates: levels, levels: {}, selected: [levels[1]] }
  saveActiveOperatorConfig({ autonomyMode: 'semi', semiAssessmentMinutes: 5 })
  const result = await activeOperatorDispatchNode.execute({ assessment, availableTasks: tasks }, context, {})
  assert.deepEqual(calls.map(effect => effect.payload.input.agentId), ['daydreamer', 'curiosity'])
  assert.ok(calls.every(effect => effect.payload.executionScope === 'independent'))
  assert.equal(result.systemEvents.length, 2)
  assert.ok(result.systemEvents.every((entry: any) =>
    entry.role === 'system'
    && entry.meta.source === 'robot-autonomy-controller'
    && entry.meta.type === 'autonomy_dispatch'
  ))
  assert.equal(result.requests[0].input.graphContext.taskBrief, JSON.stringify(result.requests[0].input.plannerDecision))
  saveActiveOperatorConfig({ autonomyMode: 'reactive', semiAssessmentMinutes: 5 })
  const dormant = await activeOperatorDispatchNode.execute({ assessment, availableTasks: tasks }, context, {})
  assert.equal(dormant.requests.length, 0)
  assert.equal(calls.length, 2)
})

test('a disconnected body remains reported while model-selected nonphysical activity proceeds', async () => {
  const { readRobotOperatorBodyConnection } = await import('../robot/robot-operator.js')
  const { activeOperatorDispatchNode } = await import('../nodes/robot-operator/activation-dispatch.node.js')
  const { robotAutonomyTaskCatalogNode } = await import('../nodes/robot-operator/task-catalog.node.js')
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  fs.copyFileSync(new URL('../../../../etc/agents.json', import.meta.url), path.join(root, 'etc/agents.json'))
  const { saveActiveOperatorConfig } = await import('./index.js')
  saveActiveOperatorConfig({ autonomyMode: 'full', semiAssessmentMinutes: 5 })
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
  const { ExecutionStore } = await import('../durable-execution/store.js')
  const { executionEventContext } = await import('../durable-execution/execution-context-helpers.js')
  connection(true)
  const { saveActiveOperatorConfig } = await import('./index.js')
  saveActiveOperatorConfig({ autonomyMode: 'full', semiAssessmentMinutes: 5 })
  const filename = path.join(root, 'continuation.sqlite')
  let store = new ExecutionStore(filename)
  const definition = {
    graphId: 'fixture',
    graphHash: 'fixture',
    runtimeVersion: 'fixture',
    checkpointSchemaVersion: 1,
    nodeVersions: { receive_fixture: 'fixture' },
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
    assert.equal(events[0].kind, 'autonomy_trigger')
    const deliveredPayload = events[0].payload as any
    assert.equal(deliveredPayload.robotOperatorContext.plannerDecision.instruction, intention)
    assert.equal(deliveredPayload.robotOperatorContext.robotObserver.triggerSource, 'autonomy')
    assert.deepEqual(store.task(receiver.executionId), objective, 'Admission does not replace or complete the objective')
    store.appendEvent(receiver.executionId, {
      eventId: 'camera-accepted',
      kind: 'physical_result',
      actionId: 'camera',
      payload: { feedback: { actionId: 'camera', type: 'completed', message: 'Capture command completed' } },
    })
    const projectedEvents = executionEventContext(store.events(receiver.executionId))
    const storedTask = store.task(receiver.executionId) as any
    assert.equal(storedTask.instruction, objective.instruction)
    assert.equal(storedTask.decision.outcome, 'continue')
    assert.equal((projectedEvents.at(-1)?.payload as any)?.feedback?.message, 'Capture command completed')
    assert.equal(storedTask.decision.requiredCompletionBasis, 'visual_observation')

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
  const { saveActiveOperatorConfig } = await import('./index.js')
  saveActiveOperatorConfig({ autonomyMode: 'full', semiAssessmentMinutes: 5 })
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

test('Active Operator graph runs Salience Governor without selector LLM and preserves inner dialogue and dev thinking-aloud TTS', () => {
  const graph = JSON.parse(fs.readFileSync(new URL('../../../../etc/cognitive-graphs/robot-autonomy-controller-mode.json', import.meta.url), 'utf8'))
  assert.equal(graph.nodes.filter((item: any) => item.data.nodeType === 'model_router').length, 0)
  assert.equal(graph.nodes.filter((item: any) => item.data.nodeType === 'orchestrator_llm').length, 0)
  assert.equal(graph.nodes.filter((item: any) => item.data.nodeType === 'salience_governor').length, 1)
  assert.equal(graph.nodes.filter((item: any) => item.data.nodeType === 'active_operator_dispatch').length, 1)
  assert.equal(graph.nodes.filter((item: any) => item.data.nodeType === 'inner_dialogue_buffer').length, 1)
  const devTts = graph.nodes.find((item: any) => item.id === 'tts-thinking-out')
  assert.equal(devTts?.data.nodeType, 'tts')
  assert.equal(devTts?.data.properties?.defaultMode, 'inner')
})

test('Salience Governor node accumulates Semi [0, 100] levels, resets triggered 100% operations to 0, and holds on Full continue/stay_available', async () => {
  const { salienceGovernorNode } = await import('../nodes/robot-operator/salience-governor.node.js')
  const tasks = [{ id: 'reflector' }, { id: 'curiosity' }]
  const step1 = await salienceGovernorNode.execute(
    {
      salienceOverride: {
        semiDeltas: { reflector: 60 },
        reason: 'Building reflection pressure',
        instruction: 'Reflect on recent chat',
      },
      availableTasks: tasks,
      activationState: { mode: 'semi', previous: null, assessedAt: '2026-11-28T10:00:00Z' },
    },
    { graphExecution: { executionId: 'semi-exec-1' } } as any,
    {},
  )
  const step1Refl = step1.assessment.updates.find((u: any) => u.operationId === 'reflector')!
  assert.equal(step1Refl.activation, 60)
  assert.deepEqual(step1.assessment.selected, [])
  assert.equal(step1.assessment.levels.reflector.activation, 60)

  const step2 = await salienceGovernorNode.execute(
    {
      salienceOverride: {
        semiDeltas: { reflector: 40, curiosity: 30 },
        reason: 'Ready to reflect now',
        instruction: 'Reflect on recent chat',
      },
      availableTasks: tasks,
      activationState: { mode: 'semi', previous: step1.assessment, assessedAt: '2026-11-28T10:05:00Z' },
    },
    { graphExecution: { executionId: 'semi-exec-2' } } as any,
    {},
  )
  const step2Refl = step2.assessment.updates.find((u: any) => u.operationId === 'reflector')!
  assert.equal(step2Refl.activation, 100)
  assert.deepEqual(step2.assessment.selected.map((item: any) => item.operationId), ['reflector'])
  assert.equal(step2.assessment.levels.reflector.activation, 0, 'Triggered Semi operation resets to 0 for the next cycle')
  assert.equal(step2.assessment.levels.curiosity.activation, 30, 'Non-triggered Semi operation retains accumulated activation')

  const fullHold = await salienceGovernorNode.execute(
    {
      salienceOverride: {
        action: 'continue',
        continueScore: 85,
        stayAvailableScore: 10,
        selectedOperationId: null,
        operationScores: { reflector: 72, curiosity: 40 },
        reason: 'Continuing active embodied objective',
      },
      availableTasks: tasks,
      activationState: { mode: 'full', previous: null, assessedAt: '2026-11-28T10:06:00Z' },
    },
    { graphExecution: { executionId: 'full-hold-1' } } as any,
    {},
  )
  assert.deepEqual(fullHold.assessment.selected, [], 'Full Auto continue must not select optional operations')
  assert.equal(fullHold.assessment.levels.reflector.activation, 72, 'Levels still record live salience scores for UI')
})

test('active_operator_dispatch allows environment-executor without a connected physical body observation', async () => {
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  fs.copyFileSync(new URL('../../../../etc/agents.json', import.meta.url), path.join(root, 'etc/agents.json'))
  const { saveActiveOperatorConfig } = await import('./index.js')
  saveActiveOperatorConfig({ autonomyMode: 'full', semiAssessmentMinutes: 5 })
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
  const { setAuditEnabled } = await import('../system/audit.js')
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
    const { saveActiveOperatorConfig } = await import('./index.js')
    saveActiveOperatorConfig({ autonomyMode: 'full', semiAssessmentMinutes: 5 })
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

    // Semi -> Full transition must NOT import stale Semi previousDecision or levels,
    // and saturated curiosity (max-open) must be excluded from executable tasks.
    await waitTick()
    await recordAssessment('semi-curiosity', 'semi', new Date().toISOString(), 'curiosity', 35)
    await waitTick()
    await controller.setMode('full', owner)
    const { saveUserConfig } = await import('../settings/config.js')
    const { curiosityQuestionStore } = await import('../curiosity/curiosity-questions.js')
    saveUserConfig('curiosity.json', {
      maxOpenQuestions: 2,
      researchMode: 'local',
      innerQuestionMode: 'local',
      minTrustLevel: 'observe',
    }, owner)
    await curiosityQuestionStore.create(owner, { id: 'cur-q-sat-1', question: 'First open question?', askedAt: new Date().toISOString(), seedMemories: [] })
    await curiosityQuestionStore.create(owner, { id: 'cur-q-sat-2', question: 'Second open question?', askedAt: new Date().toISOString(), seedMemories: [] })

    const fullCatalog = await robotAutonomyTaskCatalogNode.execute(
      {},
      { username: owner },
      { taskIds: ['robot-autonomy-executor', 'reflector', 'curiosity'], includeActivityHistory: false },
    )
    assert.equal(fullCatalog.activationState.previous, null, 'Entering Full must not import prior Semi assessment')
    assert.equal(fullCatalog.taskIds.includes('curiosity'), false, 'Saturated max-open curiosity must not be offered as executable')
    assert.equal(fullCatalog.unavailableTaskIds.includes('curiosity'), true)

    // H3: Full boot refresh clears pre-boot Full assessments, and UI status projection uses resolveActivationBaseline
    await waitTick()
    await recordAssessment('full-before-boot', 'full', new Date().toISOString(), 'reflector', 77)
    const { readActiveOperatorCatalogStatus } = await import('../nodes/robot-operator/task-catalog.node.js')
    const controllerGraphPath = path.join(root, 'etc/cognitive-graphs/robot-autonomy-controller-mode.json')
    fs.mkdirSync(path.dirname(controllerGraphPath), { recursive: true })
    fs.copyFileSync(new URL('../../../../etc/cognitive-graphs/robot-autonomy-controller-mode.json', import.meta.url), controllerGraphPath)
    const statusBeforeBoot = await readActiveOperatorCatalogStatus(owner, [], 12)
    assert.equal(statusBeforeBoot.operations.find((op: any) => op.id === 'reflector')?.activation, 77)

    await waitTick()
    await controller.applyConfiguredMode(owner)
    const statusAfterBoot = await readActiveOperatorCatalogStatus(owner, [], 12)
    assert.equal(
      statusAfterBoot.operations.find((op: any) => op.id === 'reflector')?.activation,
      0,
      'UI catalog status must not leak stale pre-boot Full activation levels after boot',
    )

    await controller.setMode('reactive', owner)
    const statusInReactive = await readActiveOperatorCatalogStatus(owner, [], 12)
    assert.equal(
      statusInReactive.operations.find((op: any) => op.id === 'reflector')?.activation,
      0,
      'UI catalog status must project 0% in Reactive mode',
    )
  } finally {
    await getQueueSystem().dispose()
  }
})

test.after(() => fs.rmSync(root, { recursive: true, force: true }))
