import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import { ROOT } from '../storage/path-builder.js'
import { withUserContext } from '../storage/context.js'
import { getNode } from '../nodes/index.js'
import { listUsers } from '../auth/users.js'
import { executeDesireExecutionWork } from './desire-execution-handler.js'
import { executeDesireOutcomeReviewWork } from './desire-outcome-handler.js'
import { executeDesireCheckinWork } from './desire-checkin-handler.js'
import { registerDomainWorkHandlers } from '../coordinator/register-domain-handlers.js'
import { ExecutionEngine } from '../queue/execution-engine.js'
import { UnifiedQueueManager } from '../queue/unified-queue-manager.js'
import { DEFAULT_HANDLERS } from '../queue/types.js'
import { SLEEP_WORKFLOW_STAGES } from '../queue/sleep-workflow.js'
import { buildDesireAgentTaskInput } from '../queue/work-submission.js'
import {
  createApprovedDesireExecutor,
  type DesireExecutionDependencies,
} from './desire-execution-service.js'
import {
  buildDesireExecutionGraphContext,
  evaluateDesireExecutionGraph,
} from './executor.js'
import { initializeScratchpadSummary, type Desire, type DesireExecution } from './types.js'
import type { GraphExecutionState } from '../graph/graph-executor.js'

registerDomainWorkHandlers()

function approvedDesire(id = 'desire-1'): Desire {
  return {
    id,
    title: 'Test desire',
    description: 'Exercise the canonical execution path',
    reason: 'Contract test',
    source: 'user',
    status: 'approved',
    currentStage: 'executing',
    strength: 1,
    risk: 'low',
    createdAt: '2026-08-25T00:00:00.000Z',
    updatedAt: '2026-08-25T00:00:00.000Z',
    plan: {
      id: 'plan-1',
      version: 1,
      completionCriteria: "An action receipt confirms the named test action",
      steps: [{
        order: 1,
        executionTarget: "operator",
        action: 'Perform test action',
        expectedOutcome: 'Action completes',
        risk: 'low',
        requiresApproval: false,
      }],
      estimatedRisk: 'low',
      requiredSkills: [],
      requiredTrustLevel: 'suggest',
      operatorGoal: 'Complete the test action',
      createdAt: '2026-08-25T00:00:00.000Z',
    },
    review: {
      id: `review-${id}-v1`,
      verdict: 'approve',
      reasoning: 'The plan passed review.',
      riskAssessment: 'Low risk',
      alignmentScore: 0.9,
      reviewedAt: '2026-08-25T00:00:30.000Z',
      planId: 'plan-1',
      planVersion: 1,
      autoApprove: true,
      autoApproveReason: 'Test policy permits it',
    },
  } as unknown as Desire
}

function completedExecution(): DesireExecution {
  return {
    startedAt: '2026-08-25T00:00:00.000Z',
    completedAt: '2026-08-25T00:01:00.000Z',
    status: 'completed',
    stepsCompleted: 1,
    stepsTotal: 1,
    stepResults: [],
  }
}

function completedGraphState(
  overrides: Partial<Record<'desire_executor' | 'system_buffer', Record<string, unknown>>> = {},
): GraphExecutionState {
  const outputs = {
    desire_executor: { success: true, execution: completedExecution() },
    system_buffer: { saved: true, persisted: true, savedCount: 1 },
    ...overrides,
  }
  return {
    status: 'completed',
    startTime: 0,
    endTime: 1,
    nodes: new Map(Object.entries(outputs).map(([type, nodeOutputs]) => [type, {
      nodeId: type,
      status: 'completed' as const,
      outputs: nodeOutputs,
      definition: { type },
    }])),
  }
}

function asProfileAOwner<T>(fn: () => Promise<T>): Promise<T> {
  return withUserContext(
    { userId: 'owner-profile-a', username: 'profile-a', role: 'owner' },
    fn,
  )
}

test('desire graph context preserves authenticated identity and Agent mode', async () => {
  const desire = approvedDesire('desire-context')
  await withUserContext(
    { userId: 'account-id-123', username: 'profile-a', role: 'owner' },
    async () => {
      const context = buildDesireExecutionGraphContext(desire, 'profile-a')
      assert.equal(context.userId, 'account-id-123')
      assert.equal(context.username, 'profile-a')
      assert.equal(context.cognitiveMode, 'agent')
      assert.equal(context.recordPersonaMemory, true)
      assert.equal(context.desire, desire)
      assert.throws(
        () => buildDesireExecutionGraphContext(desire, 'different-profile'),
        /does not own profile different-profile|owner role/i,
      )
    },
  )
  await withUserContext(
    { userId: 'standard-1', username: 'profile-a', role: 'standard' },
    async () => {
      assert.throws(
        () => buildDesireExecutionGraphContext(desire, 'profile-a'),
        /requires owner role/i,
      )
    },
  )
})

test('desire graph completion requires system-buffer status persistence', () => {
  assert.deepEqual(evaluateDesireExecutionGraph(completedGraphState()), {
    success: true,
    graphCompleted: true,
    execution: completedExecution(),
    error: undefined,
  })
  assert.throws(
    () => evaluateDesireExecutionGraph(completedGraphState({
      system_buffer: { saved: false, persisted: false, reason: 'buffer unavailable' },
    })),
    /system-buffer persistence failed: buffer unavailable/,
  )
  assert.throws(
    () => evaluateDesireExecutionGraph(completedGraphState({
      system_buffer: { saved: true, persisted: true, savedCount: 0 },
    })),
    /system buffer did not confirm an admitted summary/,
  )
})

test('pre-aborted desire work cannot claim or execute an external action', async () => {
  let loadCalls = 0
  let saveCalls = 0
  let graphCalls = 0
  const controller = new AbortController()
  controller.abort(new DOMException('cancelled before admission', 'AbortError'))
  const execute = createApprovedDesireExecutor({
    loadDesire: async () => {
      loadCalls += 1
      return approvedDesire('desire-cancelled')
    },
    listApproved: async () => [approvedDesire('desire-cancelled')],
    saveManifest: async () => {
      saveCalls += 1
    },
    addScratchpadEntry: async () => initializeScratchpadSummary(),
    executeGraph: async () => {
      graphCalls += 1
      return { success: true, graphCompleted: true, execution: completedExecution() }
    },
  })

  await assert.rejects(
    asProfileAOwner(() => execute({ username: 'profile-a', desireId: 'desire-cancelled', signal: controller.signal })),
    error => error instanceof DOMException
      && error.name === 'AbortError'
      && error.message === 'cancelled before admission',
  )
  assert.equal(loadCalls, 0)
  assert.equal(saveCalls, 0)
  assert.equal(graphCalls, 0)
})

test('approved desire execution claims once and reports the durable graph result', async () => {
  let stored = approvedDesire()
  const savedStatuses: string[] = []
  const deps: Partial<DesireExecutionDependencies> = {
    loadDesire: async () => structuredClone(stored),
    listApproved: async () => [structuredClone(stored)],
    saveManifest: async desire => {
      savedStatuses.push(desire.status)
      stored = structuredClone(desire)
    },
    addScratchpadEntry: async () => initializeScratchpadSummary(),
    executeGraph: async desire => {
      assert.equal(desire.status, 'executing')
      stored = { ...structuredClone(desire), status: 'awaiting_review', execution: completedExecution() }
      return { success: true, graphCompleted: true, execution: completedExecution() }
    },
  }

  const execute = createApprovedDesireExecutor(deps)
  const result = await asProfileAOwner(() => execute({ username: 'profile-a' }))

  assert.deepEqual(result, {
    considered: 1,
    executed: 1,
    succeeded: 1,
    failed: 0,
    skipped: 0,
    waiting: 0,
    desireIds: ['desire-1'],
    skippedReasons: {},
  })
  assert.deepEqual(savedStatuses, ['executing'])
  assert.equal(stored.status, 'awaiting_review')
})

test('a durable robot wait remains executing and is not an infrastructure failure', async () => {
  let stored = approvedDesire('desire-waiting')
  const execute = createApprovedDesireExecutor({
    loadDesire: async () => structuredClone(stored),
    listApproved: async () => [structuredClone(stored)],
    saveManifest: async desire => { stored = structuredClone(desire) },
    addScratchpadEntry: async () => initializeScratchpadSummary(),
    executeGraph: async () => ({ success: false, graphCompleted: false, waiting: true }),
  })
  const result = await asProfileAOwner(() => execute({ username: 'profile-a', desireId: stored.id }))
  assert.equal(result.waiting, 1)
  assert.equal(result.failed, 0)
  assert.equal(result.succeeded, 0)
  assert.equal(stored.status, 'executing')
  assert.equal(stored.execution?.status, 'in_progress')
  assert.equal(stored.execution?.planId, stored.plan?.id)
  const repeat = await asProfileAOwner(() => execute({ username: 'profile-a', desireId: stored.id }))
  assert.equal(repeat.executed, 0)
})

test('concurrent admission cannot execute the same profile desire twice', async () => {
  let stored = approvedDesire('desire-concurrent')
  let releaseExecution!: () => void
  const executionStarted = new Promise<void>(resolve => {
    releaseExecution = resolve
  })
  let continueExecution!: () => void
  const executionGate = new Promise<void>(resolve => {
    continueExecution = resolve
  })
  let graphCalls = 0
  const execute = createApprovedDesireExecutor({
    loadDesire: async () => structuredClone(stored),
    listApproved: async () => [structuredClone(stored)],
    saveManifest: async desire => {
      stored = structuredClone(desire)
    },
    addScratchpadEntry: async () => initializeScratchpadSummary(),
    executeGraph: async desire => {
      graphCalls += 1
      releaseExecution()
      await executionGate
      stored = { ...structuredClone(desire), status: 'awaiting_review', execution: completedExecution() }
      return { success: true, graphCompleted: true, execution: completedExecution() }
    },
  })

  const first = asProfileAOwner(() => execute({ username: 'profile-a', desireId: stored.id }))
  await executionStarted
  const second = await asProfileAOwner(() => execute({ username: 'profile-a', desireId: stored.id }))
  continueExecution()
  const firstResult = await first

  assert.equal(graphCalls, 1)
  assert.equal(firstResult.executed, 1)
  assert.equal(second.executed, 0)
  assert.equal(second.skipped, 1)
})

test('graph infrastructure failure is durably handed to outcome review and rejects work', async () => {
  let stored = approvedDesire('desire-failure')
  const scratchpadTypes: string[] = []
  const execute = createApprovedDesireExecutor({
    loadDesire: async () => structuredClone(stored),
    listApproved: async () => [structuredClone(stored)],
    saveManifest: async desire => {
      stored = structuredClone(desire)
    },
    addScratchpadEntry: async (_id, entry) => {
      scratchpadTypes.push(entry.type)
      return initializeScratchpadSummary()
    },
    executeGraph: async () => ({
      success: false,
      graphCompleted: false,
      error: 'executor node persistence failed',
    }),
  })

  await assert.rejects(
    asProfileAOwner(() => execute({ username: 'profile-a', desireId: stored.id })),
    /executor node persistence failed/,
  )
  assert.equal(stored.status, 'awaiting_review')
  assert.equal(stored.execution?.status, 'failed')
  assert.equal(stored.currentStage, 'outcome_review')
  assert.deepEqual(scratchpadTypes, ['execution_failed'])
})

test('execution rejects understated aggregate risk before claiming or invoking the graph', async () => {
  const stored = approvedDesire('desire-understated-risk')
  stored.plan!.steps[0].risk = 'high'
  stored.plan!.steps[0].requiresApproval = true
  stored.plan!.estimatedRisk = 'low'
  stored.review!.autoApprove = false
  let saveCalls = 0
  let graphCalls = 0
  const execute = createApprovedDesireExecutor({
    loadDesire: async () => structuredClone(stored),
    listApproved: async () => [structuredClone(stored)],
    saveManifest: async () => { saveCalls += 1 },
    addScratchpadEntry: async () => initializeScratchpadSummary(),
    executeGraph: async () => {
      graphCalls += 1
      return { success: true, graphCompleted: true, execution: completedExecution() }
    },
  })

  await assert.rejects(
    asProfileAOwner(() => execute({ username: 'profile-a', desireId: stored.id })),
    /lower than highest step risk/,
  )
  assert.equal(saveCalls, 1, "Invalid approved plans are moved to owner attention before any action")
  assert.equal(graphCalls, 0)
})

test('execution rejects auto-approval when any step requires explicit user approval', async () => {
  const stored = approvedDesire('desire-manual-step')
  stored.plan!.steps[0].requiresApproval = true
  stored.review!.autoApprove = true
  let graphCalls = 0
  const execute = createApprovedDesireExecutor({
    loadDesire: async () => structuredClone(stored),
    listApproved: async () => [structuredClone(stored)],
    saveManifest: async () => undefined,
    addScratchpadEntry: async () => initializeScratchpadSummary(),
    executeGraph: async () => {
      graphCalls += 1
      return { success: true, graphCompleted: true, execution: completedExecution() }
    },
  })

  await assert.rejects(
    asProfileAOwner(() => execute({ username: 'profile-a', desireId: stored.id })),
    /step requiring user approval was auto-approved/,
  )
  assert.equal(graphCalls, 0)
})

test('infrastructure failure after starting a robot step preserves an unknown outcome', async () => {
  let stored = approvedDesire('desire-native-interrupted')
  stored.plan!.steps[0].executionTarget = 'robot'
  const execute = createApprovedDesireExecutor({
    loadDesire: async () => structuredClone(stored),
    listApproved: async () => [structuredClone(stored)],
    saveManifest: async desire => { stored = structuredClone(desire) },
    addScratchpadEntry: async () => initializeScratchpadSummary(),
    executeGraph: async () => {
      stored.execution!.currentStep = 1
      return { success: false, graphCompleted: false, error: 'Interrupted before a receipt was recorded' }
    },
  })
  await assert.rejects(asProfileAOwner(() => execute({ username: 'profile-a', desireId: stored.id })), /Interrupted before a receipt/)
  assert.equal(stored.status, 'awaiting_review')
  assert.equal(stored.execution?.status, 'outcome_unknown')
})

test('an explicit Agency YOLO policy can execute an auto-approved manual step after review', async () => {
  const stored = approvedDesire('desire-yolo-step')
  stored.plan!.steps[0].requiresApproval = true
  stored.review!.autoApprove = true
  let graphCalls = 0
  const execute = createApprovedDesireExecutor({
    loadDesire: async () => structuredClone(stored),
    listApproved: async () => [structuredClone(stored)],
    saveManifest: async () => undefined,
    addScratchpadEntry: async () => initializeScratchpadSummary(),
    allowAutoApprovedManualSteps: async () => true,
    executeGraph: async () => {
      graphCalls += 1
      return { success: true, graphCompleted: true, execution: completedExecution() }
    },
  })
  const result = await asProfileAOwner(() => execute({ username: 'profile-a', desireId: stored.id }))
  assert.equal(result.executed, 1)
  assert.equal(graphCalls, 1)
})

test('configured daily execution capacity reports a skipped desire without claiming it', async () => {
  const stored = approvedDesire('desire-daily-limit')
  let graphCalls = 0
  const execute = createApprovedDesireExecutor({
    loadDesire: async () => structuredClone(stored),
    listApproved: async () => [structuredClone(stored)],
    saveManifest: async () => undefined,
    addScratchpadEntry: async () => initializeScratchpadSummary(),
    remainingDailyExecutions: async () => 0,
    executeGraph: async () => {
      graphCalls += 1
      return { success: true, graphCompleted: true, execution: completedExecution() }
    },
  })
  const result = await asProfileAOwner(() => execute({ username: 'profile-a', desireId: stored.id }))
  assert.equal(result.executed, 0)
  assert.equal(result.skipped, 1)
  assert.match(result.skippedReasons[stored.id], /maximum daily/)
  assert.equal(graphCalls, 0)
})

test('desire execution service and queue handlers enforce owner RBAC (C1)', async () => {
  let loadCalls = 0
  let graphCalls = 0
  const execute = createApprovedDesireExecutor({
    loadDesire: async () => {
      loadCalls += 1
      return approvedDesire('desire-rbac')
    },
    listApproved: async () => [approvedDesire('desire-rbac')],
    saveManifest: async () => undefined,
    addScratchpadEntry: async () => initializeScratchpadSummary(),
    executeGraph: async () => {
      graphCalls += 1
      return { success: true, graphCompleted: true, execution: completedExecution() }
    },
  })

  await assert.rejects(
    execute({ username: 'profile-a', desireId: 'desire-rbac' }),
    /requires (?:an authenticated owner|owner role)/i,
  )
  await assert.rejects(
    withUserContext(
      { userId: 'std-1', username: 'profile-a', role: 'standard' },
      () => execute({ username: 'profile-a', desireId: 'desire-rbac' }),
    ),
    /requires owner role/i,
  )
  await assert.rejects(
    withUserContext(
      { userId: 'guest-1', username: 'profile-a', role: 'guest' },
      () => execute({ username: 'profile-a', desireId: 'desire-rbac' }),
    ),
    /requires owner role/i,
  )
  assert.equal(loadCalls, 0)
  assert.equal(graphCalls, 0)

  const stubContext = {
    signal: new AbortController().signal,
    emit: () => undefined,
    enqueue: () => { throw new Error('must not enqueue') },
  } as any
  const makeTask = (username: string, handler: string) => ({
    id: `task-${handler}`,
    type: 'generic' as const,
    handler,
    username,
    priority: 'normal' as const,
    source: 'system' as const,
    resource: 'remote-llm' as const,
    state: 'leased' as const,
    createdAt: '2026-08-25T00:00:00.000Z',
    attempt: 1,
    maxAttempts: 1,
    input: {},
  })

  await assert.rejects(
    executeDesireExecutionWork(makeTask('nonexistent-user-rbac', 'agency.desire-execute'), stubContext),
    /user not found/i,
  )
  await assert.rejects(
    executeDesireOutcomeReviewWork(makeTask('nonexistent-user-rbac', 'agency.desire-outcome-review'), stubContext),
    /user not found/i,
  )
  await assert.rejects(
    executeDesireCheckinWork(makeTask('nonexistent-user-rbac', 'agency.desire-checkin'), stubContext),
    /user not found/i,
  )

  const nonOwner = listUsers().find(user => user.role !== 'owner')
  if (nonOwner) {
    await assert.rejects(
      executeDesireExecutionWork(makeTask(nonOwner.username, 'agency.desire-execute'), stubContext),
      /requires owner role/i,
    )
    await assert.rejects(
      executeDesireOutcomeReviewWork(makeTask(nonOwner.username, 'agency.desire-outcome-review'), stubContext),
      /requires owner role/i,
    )
    await assert.rejects(
      executeDesireCheckinWork(makeTask(nonOwner.username, 'agency.desire-checkin'), stubContext),
      /requires owner role/i,
    )
  }

  for (const handlerPath of [
    'packages/core/src/agency/desire-execution-handler.ts',
    'packages/core/src/agency/desire-outcome-handler.ts',
    'packages/core/src/agency/desire-checkin-handler.ts',
  ]) {
    const handlerSource = fs.readFileSync(`${ROOT}/${handlerPath}`, 'utf8')
    assert.match(handlerSource, /user\.role !== 'owner'/, `${handlerPath} enforces owner role`)
  }
})

test('desire executor graph and coordinator configuration have one valid finalization path', () => {
  const graph = JSON.parse(fs.readFileSync(`${ROOT}/etc/cognitive-graphs/desire-executor.json`, 'utf8'))
  const executorNodeSource = fs.readFileSync(`${ROOT}/packages/core/src/nodes/agency/desire-executor.node.ts`, 'utf8')
  const nodeTypes = graph.nodes.map((node: any) => node.data.nodeType)
  assert.equal(nodeTypes.filter((type: string) => type === 'desire_executor').length, 1)
  const updaterNodes = graph.nodes.filter((node: any) => node.data.nodeType === 'desire_updater')
  assert.equal(updaterNodes.length, 1)
  assert.equal(updaterNodes[0].data.properties?.applyOutcomePolicy, true)
  assert.deepEqual(updaterNodes[0].data.activation?.when, [
    { nodeId: '1', output: 'stage', equals: 'outcome_review' },
  ])
  assert.equal(
    graph.edges.some((edge: any) => edge.source === '3' && edge.target === updaterNodes[0].id),
    false,
    'execute stage finalization must not route through desire_updater',
  )
  assert.equal(nodeTypes.includes('scratchpad_writer'), false)
  assert.equal(nodeTypes.includes('audit_logger'), false)
  assert.equal(JSON.stringify(graph).includes('"executed"'), false)
  assert.equal(JSON.stringify(graph).includes('slot_0'), false)
  assert.doesNotMatch(executorNodeSource, /\bescalate\s*\(/, 'desire-executor must not call unsandboxed escalate()')
  assert.match(executorNodeSource, /await deps\.executeTool\(/, 'desire-executor routes delegated steps through executeBigBrotherTool')
  assert.match(executorNodeSource, /configured fallback backend is unavailable/)
  assert.doesNotMatch(executorNodeSource, /context\.desire|inputs\['slot_0'\]|inputs\[0\]/)
  assert.ok(graph.edges.some((edge: any) =>
    edge.source === '1'
    && edge.sourceHandle === 'desire'
    && edge.target === 'prepare'
    && edge.targetHandle === 'desire'))
  const systemBufferNode = graph.nodes.find((node: any) => node.id === '7')
  assert.equal(systemBufferNode?.data?.nodeType, 'system_buffer')
  assert.equal(nodeTypes.includes('inner_dialogue_buffer'), false)
  assert.equal(nodeTypes.includes('inner_dialogue_saver'), false)
  assert.equal(nodeTypes.includes('tts'), false)
  assert.ok(graph.edges.some((edge: any) =>
    edge.source === '3'
    && edge.sourceHandle === 'summary'
    && edge.target === '7'
    && edge.targetHandle === 'text'))
  assert.ok(graph.edges.some((edge: any) =>
    edge.source === 'apply-outcome'
    && edge.sourceHandle === 'summary'
    && edge.target === '7'
    && edge.targetHandle === 'text'))

  const nodeById = new Map(graph.nodes.map((node: any) => [node.id, node]))
  for (const node of graph.nodes) {
    const definition = getNode(node.data.nodeType)
    assert.ok(definition, `registered node ${node.data.nodeType}`)
    for (const property of Object.keys(node.data.properties || {})) {
      assert.ok(definition!.propertySchemas?.[property], `${node.data.nodeType}.${property} property`)
    }
  }
  for (const edge of graph.edges) {
    const sourceNode = nodeById.get(edge.source) as any
    const targetNode = nodeById.get(edge.target) as any
    const sourceDefinition = getNode(sourceNode.data.nodeType)!
    const targetDefinition = getNode(targetNode.data.nodeType)!
    assert.ok(sourceDefinition.outputs.some(output => output.name === edge.sourceHandle), edge.id)
    assert.ok(targetDefinition.inputs.some(input => input.name === edge.targetHandle), edge.id)
  }

  assert.equal(DEFAULT_HANDLERS.desire_execute, 'agency.desire-execute')
  assert.equal(SLEEP_WORKFLOW_STAGES.some(stage => stage.type === 'desire_execute'), false)
  const admitted = buildDesireAgentTaskInput({
    operation: 'execute', username: 'profile-a', desireId: 'desire-1', source: 'user',
  })
  assert.equal(admitted.handler, 'agency.desire-execute')
  assert.equal(admitted.maxAttempts, 1)

  const agents = JSON.parse(fs.readFileSync(`${ROOT}/etc/agents.json`, 'utf8'))
  assert.equal(agents.agents['desire-agent'].handler, 'agent.desire-generator')
  assert.equal(agents.agents['desire-executor'], undefined)

  const engine = new ExecutionEngine()
  assert.equal(engine.hasHandler('agency.desire-execute'), true)
  assert.equal(engine.hasHandler('agent.desire-executor'), false)

  const queue = new UnifiedQueueManager()
  const queued = queue.enqueue({ ...admitted, maxAttempts: 9 })
  assert.equal(queued.maxAttempts, 1)
})
