import assert from 'node:assert/strict'
import test, { after, mock } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type { SvelteFlowGraph } from './cognitive-graph-schema.js'
import type { NodeDefinition } from '../nodes/types.js'

const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-executor-contracts-'))
process.env.METAHUMAN_ROOT = isolatedRoot
globalThis.fetch = async () => { throw new Error('Network access is forbidden in executor contract tests') }
const { ROOT } = await import('../storage/path-builder.js')
assert.equal(ROOT, isolatedRoot)
const { eventBus } = await import('../infrastructure/event-bus/client.js')
eventBus.disconnect()
const { executeGraph, getCompiledTopologyCacheStats } = await import('./graph-executor.js')
const { sourceExecutableHash } = await import('../durable-execution/executable-version.js')
const { nodeExecutors, nodeRegistry } = await import('../nodes/index.js')
const { defineNode, NodeInputValidationError } = await import('../nodes/types.js')
const { ExecutionCheckpointer } = await import('../durable-execution/checkpointer.js')
const { ExecutionStore } = await import('../durable-execution/store.js')
const { executionAbortError, executionDefinition } = await import('../durable-execution/graph-contract.js')
const { runGraph } = await import('./graph-runtime.js')
const { openExecutionStore } = await import('../durable-execution/storage.js')
const { withGraphWork } = await import('../durable-execution/runtime.js')
const { getQueueManager } = await import('../queue/unified-queue-manager.js')
after(() => eventBus.disconnect())

test('work cancellation logs a notice and rethrows the original reason', async (t) => {
  const { withUserContext } = await import('../storage/context.js')
  const user = { userId: 'cancel-log-fixture', username: 'cancel-log-fixture', role: 'owner' }
  const info = t.mock.method(console, 'info', () => {})
  const errors = t.mock.method(console, 'error', () => {})
  const reason = 'Cancelled by owner'
  const signal = AbortSignal.abort(reason)
  const wrapped = executionAbortError(reason)
  const failure = new Error('Workflow failed during cancellation')

  for (const error of [reason, wrapped, failure]) {
    await assert.rejects(() => withUserContext(user, async () => { throw error }, signal),
      caught => caught === error)
  }

  assert.deepEqual(info.mock.calls.map(call => call.arguments), [
    ['[context] Function execution cancelled:', reason],
    ['[context] Function execution cancelled:', reason],
  ])
  assert.deepEqual(errors.mock.calls.map(call => call.arguments), [
    ['[context] Function execution failed within context:', failure],
  ])
})

function testNode(
  id: string,
  inputs: NodeDefinition['inputs'],
  outputs: NodeDefinition['outputs'],
  execute: NodeDefinition['execute'],
): NodeDefinition {
  return defineNode({
    id,
    name: id,
    category: 'utility',
    inputs,
    outputs,
    description: `Scheduler test node ${id}`,
    execute,
  })
}

async function withTestNodes<T>(nodes: NodeDefinition[], run: () => Promise<T>): Promise<T> {
  for (const node of nodes) {
    nodeRegistry.set(node.id, node)
    nodeExecutors.set(node.id, node.execute)
  }

  try {
    return await run()
  } finally {
    for (const node of nodes) {
      nodeRegistry.delete(node.id)
      nodeExecutors.delete(node.id)
    }
  }
}

function graph(
  nodes: Array<{ id: string; nodeType: string; activation?: Record<string, unknown> }>,
  edges: SvelteFlowGraph['edges'],
): SvelteFlowGraph {
  return {
    version: '1.0',
    format: 'svelte-flow',
    name: 'scheduler-test',
    scheduler: {
      version: 1,
      activation: 'demand',
      skippedState: 'explicit',
      sideEffectOrder: 'serial-topological',
      maxLoopIterations: 5,
    },
    nodes: nodes.map((node, index) => ({
      id: node.id,
      type: 'genericNode',
      position: { x: index * 100, y: 0 },
      data: {
        label: node.id,
        nodeType: node.nodeType,
        properties: {},
        activation: node.activation,
      },
    })),
    edges,
  }
}

test('string cancellation reasons remain typed errors through the scheduler and durable facade', async () => {
  const reason = 'Robot Operator disabled by Active Operator reactive mode'
  let controller = new AbortController()
  let calls = 0
  const events: any[] = []
  const aborted = testNode('test_string_cancellation', [], [], async (_inputs, context) => {
    calls++
    return new Promise((_resolve, reject) => {
      context.abortSignal.addEventListener('abort', () => reject(context.abortSignal.reason), { once: true })
      queueMicrotask(() => controller.abort(reason))
    })
  })
  await withTestNodes([aborted], async () => {
    const workflow = graph([{ id: 'abort', nodeType: aborted.id }], [])
    const result = await executeGraph(workflow, {}, event => events.push(event), controller.signal)
    assert.equal(result.status, 'failed')
    assert.ok(result.error instanceof Error)
    assert.equal(result.error.name, 'AbortError')
    assert.equal(result.error.message, reason)
    assert.equal(result.nodes.get('abort')?.error?.message, reason)
    assert.equal(events.find(event => event.type === 'graph_error')?.data.error, reason)

    controller = new AbortController()
    controller.abort(reason)
    const beforeStart = await executeGraph(workflow, {}, undefined, controller.signal)
    assert.equal(calls, 1, 'A pre-aborted graph must not enter a node')
    assert.equal(beforeStart.error?.name, 'AbortError')
    assert.equal(beforeStart.error?.message, reason)

    controller = new AbortController()
    const leaseFailure = new Error('Execution lease lost')
    controller.abort(leaseFailure)
    const originalError = await executeGraph(workflow, {}, undefined, controller.signal)
    assert.equal(originalError.error, leaseFailure, 'Existing Error identity must survive signal forwarding')
    assert.equal(calls, 1)

    controller = new AbortController()
    const username = 'abort-fixture'
    fs.mkdirSync(path.join(isolatedRoot, 'profiles', username), { recursive: true })
    const manager = getQueueManager()
    const work = manager.enqueue({ type: 'generic', handler: 'graph.resume', source: 'user', username,
      maxAttempts: 1, input: {} })
    assert.ok(manager.claim(work.id))
    await assert.rejects(() => withGraphWork(work, id => manager.attachExecution(work.id, id),
      () => runGraph({ graph: workflow, context: { username, userId: username }, signal: controller.signal }),
      async input => manager.enqueue(input)),
      error => error instanceof Error && error.name === 'AbortError' && error.message === reason)
    manager.cancel(work.id, reason)
    manager.acknowledgeCancellation(work.id)
    const store = openExecutionStore(username)
    try {
      const [execution] = store.list()
      assert.equal(execution.status, 'waiting', 'Worker cancellation parks the execution rather than inventing semantic cancellation')
      assert.equal(execution.waitingReason, 'interrupted')
    } finally { store.close() }
  })
})

function testResultWaitNode() {
  return testNode('test_result_wait', [{ name: 'commands', type: 'array' }], [{ name: 'events', type: 'array' }, { name: 'context', type: 'object' }], async (inputs, context) => {
    const ids = new Set((inputs.commands as Array<{ id: string }>).map(c => c.id))
    const collected: any[] = []
    let completed = false
    let failed = false
    let sawImage = false
    while (!failed && !(completed && sawImage)) {
      const event = context.graphExecution.waitForEvent('robot_result')
      collected.push(event)
      if (event.kind === 'physical_result' && ids.has(event.actionId)) {
        const type = event.payload?.feedback?.type
        if (type === 'completed') completed = true
        else if (['failed', 'rejected', 'expired', 'cancelled'].includes(type)) failed = true
      } else if (event.kind === 'observation_received' && ids.has(event.actionId) && event.payload?.environmentObservation?.visual) {
        sawImage = true
      }
    }
    return { events: collected, context: { environmentObservationCurrent: sawImage } }
  })
}

test('saved waits reject invalid wake metadata and interrupted workers cannot admit pending actions', async () => {
  const username = 'wait-admission-fixture'
  fs.mkdirSync(path.join(isolatedRoot, 'profiles', username), { recursive: true })
  let plans = 0
  const plan = testNode('test_wait_admission_plan', [], [{ name: 'commands', type: 'array' }], async (_inputs, context) => {
    plans++
    context.graphExecution.dispatch({ kind: 'coordinator_work', actionId: 'waiting-action', payload: {
      type: 'generic', handler: 'test.effect', source: 'system', resource: 'system', username, input: {},
    } })
    return { commands: [{ id: 'waiting-action' }] }
  })
  const waitNode = testResultWaitNode()
  await withTestNodes([plan, waitNode], async () => {
    const workflow = graph([{ id: 'plan', nodeType: plan.id }, { id: 'wait', nodeType: waitNode.id }], [
      { id: 'commands', source: 'plan', sourceHandle: 'commands', target: 'wait', targetHandle: 'commands' },
    ])
    const store = openExecutionStore(username)
    try {
      const definition = executionDefinition(workflow)
      const record = store.enter(username, definition, 'wait-admission', { graph: workflow, context: { username } })
      const lease = store.claim(record.executionId, definition)
      const first = await executeGraph(workflow, { username }, undefined, undefined, { store, lease })
      assert.equal(first.status, 'waiting', first.error?.stack)
      const checkpointVersion = store.get(record.executionId).checkpointVersion
      store.settle(lease, 'waiting', 'robot_result')
      const abort = new AbortController()
      abort.abort('Worker interrupted at saved wait')
      const direct = await executeGraph(workflow, { username }, undefined, abort.signal, { store, lease, resume: true })
      assert.equal(direct.status, 'failed')
      assert.equal(direct.error?.name, 'AbortError')
      assert.equal(direct.error?.message, 'Worker interrupted at saved wait')
      store.release(lease)

      const enqueued: string[] = []
      const manager = getQueueManager()
      const invoke = async (resumeEventId?: string, signal?: AbortSignal) => {
        const work = manager.enqueue({ type: 'generic', handler: 'graph.resume', source: 'user', username, maxAttempts: 1, input: {} })
        assert.ok(manager.claim(work.id))
        try {
          return await withGraphWork(work, id => manager.attachExecution(work.id, id),
            () => runGraph({ graph: workflow, context: { username }, executionId: record.executionId, resumeEventId, signal }),
            async input => { enqueued.push(input.handler!); return manager.enqueue(input) })
        } finally {
          manager.cancel(work.id, 'Isolated invocation finished')
          manager.acknowledgeCancellation(work.id)
        }
      }
      const foreign = store.create(username, definition)
      store.appendEvent(foreign.executionId, { eventId: 'foreign-wake', kind: 'observation_received', payload: {} })
      await assert.rejects(() => invoke('foreign-wake'), /Unknown execution event foreign-wake/)
      assert.equal(store.get(record.executionId).status, 'waiting', 'Invalid admission metadata must not terminally fail the objective')
      assert.equal(store.get(record.executionId).checkpointVersion, checkpointVersion)
      assert.equal(store.get(record.executionId).lastProcessedSequence, 0)
      assert.equal(store.get(record.executionId).owner, null)
      assert.deepEqual(enqueued, [])

      const admissionsBefore = store.list().length
      await assert.rejects(() => runGraph({ graph: workflow, context: { username }, resumeEventId: 'foreign-wake' }), /event wake requires an execution identity/)
      assert.equal(store.list().length, admissionsBefore, 'A wake without execution identity must not create an orphan execution')

      await assert.rejects(() => invoke(undefined, abort.signal), error =>
        error instanceof Error && error.name === 'AbortError' && error.message === 'Worker interrupted at saved wait')
      assert.equal(store.get(record.executionId).status, 'waiting')
      assert.equal(store.get(record.executionId).waitingReason, 'interrupted')
      assert.equal(store.get(record.executionId).cancelledAt, null, 'Worker interruption is not semantic cancellation')
      assert.equal(store.get(record.executionId).checkpointVersion, checkpointVersion)
      assert.equal(plans, 1, 'A saved wait never repeats the action-producing node')
      assert.deepEqual(enqueued, [], 'A pre-aborted worker cannot admit pending actions or recovery work')
      const intents = store.dispatches(record.executionId)
      assert.equal(intents.find(intent => intent.actionId === 'waiting-action')?.status, 'pending')
      assert.ok(intents.some(intent => intent.kind === 'graph_resume' && intent.status === 'pending'), 'Recovery remains committed for the existing maintenance owner')
    } finally { store.close() }
  })
})

test('the canonical executor resumes saved nodes with their persisted properties and original inputs', async () => {
  let plans = 0
  let fail = true
  const plan = defineNode({
    id: 'test_durable_plan', name: 'durable plan', category: 'utility', description: 'Durable owner fixture',
    inputs: [], outputs: [{ name: 'value', type: 'number' }],
    propertySchemas: { value: { type: 'number', default: 1 } },
    execute: async (_inputs, context, properties) => {
      plans++
      context.graphExecution.dispatch({ kind: 'test-effect', actionId: 'durable-test-action', payload: { value: properties?.value } })
      return { value: properties?.value }
    },
  })
  const review = testNode('test_durable_review', [{ name: 'value', type: 'number' }], [{ name: 'response', type: 'string' }], async (inputs, context) => {
    if (fail) throw new Error('Injected interruption before review succeeds')
    return { response: `${context.userMessage}:${inputs.value}` }
  })
  await withTestNodes([plan, review], async () => {
    const workflow = graph([{ id: 'plan', nodeType: plan.id }, { id: 'review', nodeType: review.id }], [
      { id: 'value', source: 'plan', sourceHandle: 'value', target: 'review', targetHandle: 'value' },
    ])
    workflow.nodes[0].data.properties = { value: 7 }
    const filename = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-durable-graph-')), 'execution.sqlite')
    let store = new ExecutionStore(filename)
    const definition = executionDefinition(workflow)
    const execution = store.create('test-user', definition)
    let lease = store.claim(execution.executionId, definition)
    const first = await executeGraph(workflow, { userMessage: 'original input' }, undefined, undefined, { store, lease })
    assert.equal(first.status, 'failed')
    assert.equal(plans, 1)
    assert.equal(store.pendingDispatches().length, 1)
    store.release(lease)
    store.close()

    fail = false
    store = new ExecutionStore(filename)
    lease = store.claim(execution.executionId, definition)
    const second = await executeGraph(workflow, { userMessage: 'unrelated new context' }, undefined, undefined, { store, lease, resume: true })
    assert.equal(second.status, 'completed')
    assert.equal(second.nodes.get('review')?.outputs?.response, 'original input:7')
    assert.equal(plans, 1, 'checkpointed successful node is not executed again')
    assert.equal(store.pendingDispatches().length, 1, 'dispatch intent is not duplicated')
    store.release(lease)
    store.close()
  })
})

test('input admitted at finalization resumes only the graph-declared input tail, including after reopen', async () => {
  let decisions = 0
  const handled: string[] = []
  const plan = testNode('test_input_tail_plan', [], [{ name: 'ready', type: 'boolean' }], async () => {
    decisions++
    return { ready: true }
  })
  const receive = defineNode({
    id: 'test_input_tail_receive',
    name: 'Test Input Tail Receive',
    category: 'utility',
    description: 'Test-only event input receiver for late-input tail tests',
    execution: { eventInput: true },
    inputs: [],
    outputs: [{ name: 'invocation', type: 'object' }],
    properties: { drain: true, userGraph: 'environment' },
    propertySchemas: {
      drain: { type: 'boolean', default: true },
      userGraph: { type: 'string', default: 'environment' },
    },
    async execute(_inputs, context, properties) {
      const pending = context.graphExecution?.pendingEvents?.() ?? []
      if (!pending.length) return { invocation: null }
      const event = context.graphExecution?.waitForEvent?.('pending_input')
      if (!event) return { invocation: null }
      return {
        invocation: {
          graph: properties?.userGraph ?? 'environment',
          context: event.payload,
        },
      }
    },
  })
  const handle = testNode('test_input_tail_handle', [{ name: 'invocation', type: 'object' }], [], async inputs => {
    handled.push(inputs.invocation.context.userMessage)
    return {}
  })
  await withTestNodes([plan, receive, handle], async () => {
    const workflow = graph([{ id: 'plan', nodeType: plan.id },
      { id: 'receive', nodeType: receive.id, activation: { mode: 'always' } },
      { id: 'handle', nodeType: handle.id }], [
      { id: 'order', source: 'plan', sourceHandle: 'ready', target: 'receive', targetHandle: 'control',
        data: { kind: 'control', when: { output: 'ready', truthy: true } } },
      { id: 'input', source: 'receive', sourceHandle: 'invocation', target: 'handle', targetHandle: 'invocation' },
    ])
    workflow.scheduler.eventInputNodeId = 'receive'
    workflow.nodes[1].data.properties = { drain: true, userGraph: 'environment' }
    const filename = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-late-input-')), 'execution.sqlite')
    let store = new ExecutionStore(filename)
    const definition = executionDefinition(workflow)
    const record = store.enter('test-user', definition, 'late-input', { graph: workflow, context: {} })
    let lease = store.claim(record.executionId, definition)
    // Graph completion is reported before the runtime's atomic settle. Exercise
    // that exact gap, not just an event delivered while a node is still running.
    for (let attempt = 0; attempt < 3; attempt++) {
      const finished = await executeGraph(workflow, {}, event => {
        if (event.type === 'graph_complete' && attempt < 2) store.deliverEvent(record.executionId, {
          eventId: `late-${attempt}`, kind: 'user_steering', payload: { userMessage: `input-${attempt}` },
        })
      }, undefined, { store, lease, resume: attempt > 0 })
      assert.equal(finished.status, 'completed', finished.error?.stack)
      store.settle(lease, 'completed')
      assert.equal(store.get(record.executionId).status, attempt < 2 ? 'waiting' : 'completed')
      assert.equal(decisions, 1, 'Earlier decisions and effects never rerun for new input')
      assert.deepEqual(handled, Array.from({ length: attempt }, (_, index) => `input-${index}`))
      store.release(lease)
      store.close()
      if (attempt < 2) {
        store = new ExecutionStore(filename)
        lease = store.claim(record.executionId, definition)
      }
    }
  })
})

test('invalid model output yields a durable correction instead of holding the worker indefinitely', async () => {
  let calls = 0
  const controller = new AbortController()
  const model = defineNode({
    id: 'test_invalid_model', name: 'Invalid model', category: 'model', description: 'Rejected output fixture',
    execution: { modelOutput: 'response' }, inputs: [], outputs: [{ name: 'response', type: 'string' }],
    async execute(_inputs, context) {
      if (++calls > 2) controller.abort('Test detected an inline correction loop')
      if (calls > 1) assert.deepEqual(context.modelOutputFeedback,
        { response: 'invalid', error: 'Expected an action object', consumerId: 'validate' })
      return { response: 'invalid' }
    },
  })
  const validate = testNode('test_invalid_validator', [{ name: 'response', type: 'string' }], [], async () => {
    throw new NodeInputValidationError('response', 'Expected an action object')
  })
  await withTestNodes([model, validate], async () => {
    const workflow = graph([{ id: 'model', nodeType: model.id }, { id: 'validate', nodeType: validate.id }], [
      { id: 'response', source: 'model', sourceHandle: 'response', target: 'validate', targetHandle: 'response' },
    ])
    workflow.scheduler.maxLoopIterations = 0
    const store = new ExecutionStore(path.join(isolatedRoot, 'invalid-model.sqlite'))
    const definition = executionDefinition(workflow)
    const execution = store.create('test-user', definition)
    const lease = store.claim(execution.executionId, definition)
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await executeGraph(workflow, {}, undefined, controller.signal,
          { store, lease, resume: attempt > 0 })
        assert.equal(result.status, 'failed')
        assert.ok(result.error instanceof NodeInputValidationError, result.error?.stack)
        assert.equal(calls, attempt + 1, 'Each rejected inference returns control to the existing work retry owner')
        const saved = await new ExecutionCheckpointer(store, lease).getTuple({ configurable: { thread_id: execution.executionId } })
        assert.deepEqual(saved?.checkpoint.channel_values.queue, ['model', 'validate'])
        assert.deepEqual(saved?.checkpoint.channel_values.modelFeedback,
          { model: { response: 'invalid', error: 'Expected an action object', consumerId: 'validate' } })
        assert.equal(store.pendingDispatches().length, 0)
      }
    } finally { store.release(lease); store.close() }
  })
})

test('Coordinator retries saved corrections and releases local inference capacity for a second message', async () => {
  const { UnifiedQueueManager } = await import('../queue/unified-queue-manager.js')
  const { ExecutionEngine } = await import('../queue/execution-engine.js')
  for (const nested of [false, true]) for (const corrects of [false, true]) {
    const username = `correction-coordinator-${nested}-${corrects}`
    fs.mkdirSync(path.join(isolatedRoot, 'profiles', username), { recursive: true })
    let badCalls = 0
    let goodCalls = 0
    const model = defineNode({
      id: 'test_coordinator_model', name: 'Coordinator model', category: 'model', description: 'Inference fixture',
      execution: { modelOutput: 'response' }, inputs: [], outputs: [{ name: 'response', type: 'string' }],
      async execute(_inputs, context) {
        if (context.userMessage === 'Second message unchanged') { goodCalls++; return { response: 'valid' } }
        assert.equal(context.userMessage, 'Original objective unchanged')
        if (++badCalls > 1) assert.equal(context.modelOutputFeedback?.response, 'invalid')
        return { response: corrects && badCalls > 1 ? 'valid' : 'invalid' }
      },
    })
    const validate = testNode('test_coordinator_validator', [{ name: 'response', type: 'string' }], [], async inputs => {
      if (inputs.response !== 'valid') throw new NodeInputValidationError('response', 'Expected valid output')
      return { accepted: true }
    })
    const child = graph([{ id: 'model', nodeType: model.id }, { id: 'validate', nodeType: validate.id }], [
        { id: 'response', source: 'model', sourceHandle: 'response', target: 'validate', targetHandle: 'response' },
    ])
    child.scheduler.maxLoopIterations = 0
    const call = testNode('test_correction_child', [], [], async (_inputs, context) => {
      const result = await context.graphExecution.callGraph(child, { userMessage: context.userMessage })
      return result.nodes.get('validate').outputs
    })
    await withTestNodes([model, validate, call], async () => {
      const workflow = nested ? graph([{ id: 'validate', nodeType: call.id }], []) : child
      workflow.scheduler.maxLoopIterations = 0
      const manager = new UnifiedQueueManager()
      const engine = new ExecutionEngine({ wakeFallbackMs: 10 }, manager)
      engine.registerHandler('test.correction', async (task, context) => {
        const state = await runGraph({ graph: workflow, context: { username, userMessage: task.input.message },
          signal: AbortSignal.any([context.signal, AbortSignal.timeout(5_000)]) })
        if (state.status === 'failed') throw state.error
        return { accepted: state.nodes.get('validate')?.outputs?.accepted }
      })
      const first = manager.enqueue({ type: 'generic', handler: 'test.correction', source: 'user', resource: 'local-llm',
        username, input: { message: 'Original objective unchanged' } })
      const second = manager.enqueue({ type: 'generic', handler: 'test.correction', source: 'user', resource: 'local-llm',
        username, input: { message: 'Second message unchanged' } })
      engine.start()
      try {
        const deadline = Date.now() + 5_000
        while (![first, second].every(task => ['completed', 'failed'].includes(manager.getTask(task.id)!.state))) {
          assert.ok(Date.now() < deadline, 'Another message must not be starved by invalid inference')
          await new Promise(resolve => setTimeout(resolve, 10))
        }
        assert.equal(manager.getTask(first.id)?.state, corrects ? 'completed' : 'failed')
        assert.equal(badCalls, corrects ? 2 : first.maxAttempts, 'Corrections use the existing Coordinator attempt policy')
        assert.equal(manager.getTask(second.id)?.state, 'completed')
        assert.equal(manager.getTask(second.id)?.result?.accepted, true)
        assert.equal(goodCalls, 1)
        const store = openExecutionStore(username)
        try {
          assert.equal(store.list().length, 2, 'Retries and child graphs retain the original execution identity')
          assert.equal(store.list().filter(record => record.status === 'failed').length, corrects ? 0 : 1)
          assert.ok(store.list().every(record => record.owner === null), 'Every attempt releases its execution lease')
        } finally { store.close() }
      } finally { await engine.stop() }
    })
  }
})

test('model correction survives both feedback and corrected-output checkpoints without replaying committed effects', async () => {
  for (const crashAt of ['feedback', 'corrected-output']) {
    let modelCalls = 0
    let preparations = 0
    let stopped = false
    const prepare = testNode('test_correction_prepare', [], [{ name: 'request', type: 'string' }], async (_inputs, context) => {
      preparations++
      context.graphExecution.dispatch({ kind: 'test-effect', payload: {}, actionId: 'prior-effect' })
      return { request: context.userMessage }
    })
    const model = defineNode({
      id: 'test_correction_model', name: 'Correction model', category: 'model', description: 'Pure inference fixture',
      execution: { modelOutput: 'response' },
      inputs: [{ name: 'request', type: 'string' }], outputs: [{ name: 'response', type: 'llm_response' }],
      async execute(inputs, context) {
        modelCalls++
        assert.equal(inputs.request, 'Original objective and complete success criteria')
        if (modelCalls === 1) return { response: 'invalid' }
        assert.deepEqual(context.modelOutputFeedback, { response: 'invalid', error: 'Expected an action object', consumerId: 'validate' })
        return { response: '{"action":"chosen"}' }
      },
    })
    const validate = testNode('test_correction_validate', [{ name: 'response', type: 'string' }], [{ name: 'action', type: 'string' }], async inputs => {
      if (inputs.response === 'invalid') throw new NodeInputValidationError('response', 'Expected an action object')
      return JSON.parse(inputs.response)
    })
    const effect = testNode('test_correction_effect', [{ name: 'action', type: 'string' }], [], async (inputs, context) => {
      context.graphExecution.dispatch({ kind: 'test-effect', payload: inputs, actionId: 'chosen-effect' })
      return {}
    })
    await withTestNodes([prepare, model, validate, effect], async () => {
      const workflow = graph([
        { id: 'prepare', nodeType: prepare.id }, { id: 'model', nodeType: model.id },
        { id: 'validate', nodeType: validate.id }, { id: 'effect', nodeType: effect.id },
      ], [
        { id: 'request', source: 'prepare', sourceHandle: 'request', target: 'model', targetHandle: 'request' },
        { id: 'response', source: 'model', sourceHandle: 'response', target: 'validate', targetHandle: 'response' },
        { id: 'action', source: 'validate', sourceHandle: 'action', target: 'effect', targetHandle: 'action' },
      ])
      const filename = path.join(isolatedRoot, `correction-${crashAt}.sqlite`)
      let store = new ExecutionStore(filename)
      const definition = executionDefinition(workflow)
      const execution = store.create('test-user', definition)
      let lease = store.claim(execution.executionId, definition)
      const options = {
        store, lease, afterCheckpoint: async () => {
          const saved = await new ExecutionCheckpointer(store, lease).getTuple({ configurable: { thread_id: execution.executionId } })
          const values = saved?.checkpoint.channel_values
          const nodes = new Map(values?.nodeEntries as any)
          const reached = crashAt === 'feedback' ? Boolean((values?.modelFeedback as any)?.model)
            : (nodes.get('model') as any)?.outputs?.response === '{"action":"chosen"}'
          if (reached && !stopped) { stopped = true; throw new Error('Process interrupted at committed correction boundary') }
        },
      }
      const first = await executeGraph(workflow, { userMessage: 'Original objective and complete success criteria' }, undefined, undefined, options)
      assert.equal(first.status, 'failed')
      if (crashAt === 'corrected-output') {
        assert.ok(first.error instanceof NodeInputValidationError)
        assert.equal(modelCalls, 1, 'Correction must leave the original worker before another inference')
        const nextAttempt = await executeGraph(workflow, {}, undefined, undefined, { ...options, resume: true })
        assert.equal(nextAttempt.status, 'failed')
        assert.match(nextAttempt.error!.message, /committed correction boundary/)
      } else assert.match(first.error!.message, /committed correction boundary/)
      assert.equal(store.pendingDispatches().length, 1, 'Rejected output cannot dispatch an action')
      store.release(lease)
      store.close()

      store = new ExecutionStore(filename)
      lease = store.claim(execution.executionId, definition)
      try {
        const resumed = await executeGraph(workflow, { userMessage: 'Unrelated restart input' }, undefined, undefined, { store, lease, resume: true })
        assert.equal(resumed.status, 'completed', resumed.error?.stack)
        assert.equal(preparations, 1)
        assert.equal(modelCalls, 2, 'Only rejected inference is repeated; committed corrected output is reused')
        assert.deepEqual(store.pendingDispatches().map(item => item.actionId).sort(), ['chosen-effect', 'prior-effect'])
      } finally { store.release(lease); store.close() }
    })
  }
})

test('output correction cannot replace a decision already evaluated by another branch', async () => {
  for (const selected of [false, true]) {
    let calls = 0
    let effects = 0
    const model = defineNode({
      id: 'test_shared_model', name: 'Shared model', category: 'model', description: 'Pure inference fixture',
      execution: { modelOutput: 'response' }, inputs: [], outputs: [{ name: 'response', type: 'string' }],
      async execute() { return { response: ++calls === 1 ? 'invalid' : 'valid' } },
    })
    const sibling = testNode('test_shared_effect', [{ name: 'response', type: 'string' }], [], async () => { effects++; return {} })
    const validate = testNode('test_shared_validation', [{ name: 'response', type: 'string' }], [], async inputs => {
      if (inputs.response !== 'valid') throw new NodeInputValidationError('response', 'Expected valid output')
      return {}
    })
    await withTestNodes([model, sibling, validate], async () => {
      const result = await executeGraph(graph([
        { id: 'model', nodeType: model.id }, { id: 'sibling', nodeType: sibling.id }, { id: 'validate', nodeType: validate.id },
      ], [
        { id: 'sibling', source: 'model', sourceHandle: 'response', target: 'sibling', targetHandle: 'response',
          data: { when: { output: 'response', equals: selected ? 'invalid' : 'valid' } } },
        { id: 'validation', source: 'model', sourceHandle: 'response', target: 'validate', targetHandle: 'response' },
      ]), {})
      assert.equal(result.status, 'failed', 'The graph cannot claim completion with contradictory branch decisions')
      assert.ok(result.error instanceof NodeInputValidationError)
      assert.equal(calls, 1, 'An output already consumed or skipped elsewhere cannot be replaced')
      assert.equal(effects, selected ? 1 : 0, 'No effect can be replayed or fabricated')
    })
  }
})

test('actual child graphs retain their template across waits and recover without repeating a dispatch', async () => {
  let plans = 0
  let reviews = 0
  const plan = testNode('test_child_plan', [], [{ name: 'action', type: 'object' }], async (_inputs, context) => {
    plans++
    const action = context.graphExecution.dispatch({ kind: 'test-action', payload: { objective: context.userMessage }, actionId: 'child-action' })
    return { action }
  })
  const wait = testNode('test_child_wait', [{ name: 'action', type: 'object' }], [{ name: 'result', type: 'object' }], async (_inputs, context) => ({ result: context.graphExecution.waitForEvent() }))
  const review = testNode('test_child_result', [{ name: 'result', type: 'object' }], [{ name: 'response', type: 'string' }], async (inputs, context, properties) => {
    reviews++
    return { response: `${context.userMessage}:${inputs.result.payload.evidence}:${properties?.prompt}` }
  })
  review.properties = { prompt: 'original' }
  review.propertySchemas = { prompt: { type: 'text', default: 'original', label: 'Fixture prompt' } }
  const child = graph([{ id: 'plan', nodeType: plan.id }, { id: 'wait', nodeType: wait.id }, { id: 'review', nodeType: review.id }], [
    { id: 'plan-wait', source: 'plan', sourceHandle: 'action', target: 'wait', targetHandle: 'action' },
    { id: 'wait-review', source: 'wait', sourceHandle: 'result', target: 'review', targetHandle: 'result' },
  ])
  child.name = 'child-workflow'
  child.nodes.find(node => node.id === 'review')!.data.properties = { prompt: 'original' }
  const call = testNode('test_parent_call', [], [{ name: 'response', type: 'string' }], async (_inputs, context) => {
    const result = await context.graphExecution.callGraph(child, { userMessage: context.userMessage })
    return result.nodes.get('review').outputs
  })
  await withTestNodes([plan, wait, review, call], async () => {
    const parent = graph([{ id: 'call', nodeType: call.id }], [])
    parent.name = 'parent-workflow'
    const filename = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-child-workflows-')), 'execution.sqlite')
    let store = new ExecutionStore(filename)
    const definition = executionDefinition(parent)
    const execution = store.create('fixture', definition)
    let lease = store.claim(execution.executionId, definition)
    const paused = await executeGraph(parent, { userMessage: 'locate object' }, undefined, undefined, { store, lease })
    assert.equal(paused.status, 'waiting')
    assert.equal(plans, 1)
    assert.equal(reviews, 0)
    assert.equal(store.pendingDispatches().length, 1)
    const namespaces = store.db.prepare('SELECT DISTINCT checkpoint_ns FROM checkpoints').all() as any[]
    assert.ok(namespaces.some(row => row.checkpoint_ns !== ''))
    store.release(lease)
    store.close()
    child.nodes.find(node => node.id === 'review')!.data.properties = { prompt: 'edited' }
    store = new ExecutionStore(filename)
    lease = store.claim(execution.executionId, definition)
    store.appendEvent(execution.executionId, { eventId: 'physical-result', kind: 'physical_result', actionId: 'child-action', payload: { evidence: 'observed' } })
    const resumed = await executeGraph(parent, { userMessage: 'unrelated replacement' }, undefined, undefined, { store, lease, resumeEventId: 'physical-result' })
    assert.equal(resumed.status, 'completed')
    assert.equal(resumed.nodes.get('call')?.outputs?.response, 'locate object:observed:original')
    assert.equal(plans, 1)
    assert.equal(reviews, 1)
    assert.equal(store.get(execution.executionId).lastProcessedSequence, 1)
    store.release(lease)
    store.close()
  })
})

test('robot result waits preserve event order when reports and images arrive in separate invocations', async () => {
  let plans = 0
  const plan = testNode('test_separate_result_plan', [], [{ name: 'commands', type: 'array' }], async () => {
    plans++
    return { commands: [{ id: 'separate-action' }] }
  })
  const waitNode = testResultWaitNode()
  await withTestNodes([plan, waitNode], async () => {
    const workflow = graph([{ id: 'plan', nodeType: plan.id }, { id: 'wait', nodeType: waitNode.id }], [
      { id: 'commands', source: 'plan', sourceHandle: 'commands', target: 'wait', targetHandle: 'commands' },
    ])
    for (const earlyEvent of [false, true]) {
      const filename = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-separate-results-')), 'execution.sqlite')
      let store = new ExecutionStore(filename)
      const definition = executionDefinition(workflow)
      const execution = store.create('fixture', definition)
      let lease = store.claim(execution.executionId, definition)
      if (earlyEvent) store.appendEvent(execution.executionId, { eventId: 'unrelated', kind: 'autonomy_trigger', payload: {} })
      const plannedBefore = plans
      const initial = await executeGraph(workflow, {}, undefined, undefined, { store, lease })
      assert.equal(initial.status, 'waiting', initial.error?.stack)
      const report = store.appendEvent(execution.executionId, { eventId: 'report', kind: 'physical_result', actionId: 'separate-action',
        payload: { feedback: { type: 'completed' } } })
      const withoutImage = await executeGraph(workflow, {}, undefined, undefined, { store, lease, resumeEventId: report.eventId })
      assert.equal(withoutImage.status, 'waiting', withoutImage.error?.stack)
      assert.equal(store.get(execution.executionId).lastProcessedSequence, 0, 'The unfinished wait has no committed result yet')
      // A repeated wake-up does not replay a consumed interrupt value as a new event.
      const duplicateWake = await executeGraph(workflow, {}, undefined, undefined, { store, lease, resumeEventId: report.eventId })
      assert.equal(duplicateWake.status, 'waiting', duplicateWake.error?.stack)
      store.release(lease)
      store.close()
      store = new ExecutionStore(filename)
      lease = store.claim(execution.executionId, definition)
      const image = store.appendEvent(execution.executionId, { eventId: 'image', kind: 'observation_received', actionId: 'separate-action',
        payload: { environmentObservation: { sessionId: 'fixture-body', timestamp: new Date().toISOString(), feedback: [],
          visual: { id: 'after-image', mimeType: 'image/jpeg' } } } })
      const completed = await executeGraph(workflow, {}, undefined, undefined, { store, lease, resumeEventId: image.eventId })
      assert.equal(completed.status, 'completed', completed.error?.stack)
      assert.deepEqual(completed.nodes.get('wait')?.outputs?.events.map((event: any) => event.eventId),
        earlyEvent ? ['unrelated', 'report', 'image'] : ['report', 'image'])
      assert.equal(store.get(execution.executionId).lastProcessedSequence, earlyEvent ? 3 : 2)
      assert.equal(plans, plannedBefore + 1, 'Waiting never repeats the action-producing node')
      store.release(lease)
      store.close()
    }
  })
})

test('definitive action failure reaches review without an unavailable after-image', async () => {
  const plan = testNode('test_failed_result_plan', [], [{ name: 'commands', type: 'array' }], async () => ({ commands: [{ id: 'failed-action' }] }))
  const waitNode = testResultWaitNode()
  await withTestNodes([plan, waitNode], async () => {
    const workflow = graph([{ id: 'plan', nodeType: plan.id }, { id: 'wait', nodeType: waitNode.id }], [
      { id: 'commands', source: 'plan', sourceHandle: 'commands', target: 'wait', targetHandle: 'commands' },
    ])
    for (const type of ['failed', 'rejected', 'expired', 'cancelled', 'outcome_unknown']) {
      const filename = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-failed-result-')), 'execution.sqlite')
      const store = new ExecutionStore(filename)
      const definition = executionDefinition(workflow)
      const execution = store.create('fixture', definition)
      const lease = store.claim(execution.executionId, definition)
      store.appendEvent(execution.executionId, { eventId: type, kind: 'physical_result', actionId: 'failed-action',
        payload: { feedback: { type } } })
      const result = await executeGraph(workflow, {}, undefined, undefined, { store, lease })
      assert.equal(result.status, type === 'outcome_unknown' ? 'waiting' : 'completed', result.error?.stack)
      if (type !== 'outcome_unknown') {
        assert.equal(result.nodes.get('wait')?.outputs?.events[0].payload.feedback.type, type)
        assert.equal(result.nodes.get('wait')?.outputs?.context.environmentObservationCurrent, false)
        assert.equal(store.get(execution.executionId).lastProcessedSequence, 1)
      }
      assert.equal(store.task(execution.executionId), null, 'A transport failure cannot fabricate objective completion')
      store.release(lease)
      store.close()
    }
  })
})

test('scheduler invokes only the selected branch and reports the other branch as skipped', async () => {
  const calls: string[] = []
  const events: string[] = []
  const nodes = [
    testNode('test_branch_source', [], [
      { name: 'branch', type: 'string' },
      { name: 'value', type: 'number' },
    ], async () => {
      calls.push('source')
      return { branch: 'left', value: 0 }
    }),
    testNode('test_left_effect', [{ name: 'value', type: 'number' }], [{ name: 'done', type: 'boolean' }], async (inputs) => {
      calls.push(`left:${inputs.value}`)
      return { done: true }
    }),
    testNode('test_right_effect', [{ name: 'value', type: 'number' }], [{ name: 'done', type: 'boolean' }], async () => {
      calls.push('right')
      return { done: true }
    }),
  ]

  await withTestNodes(nodes, async () => {
    const state = await executeGraph(graph([
      { id: 'source', nodeType: 'test_branch_source' },
      { id: 'left', nodeType: 'test_left_effect' },
      { id: 'right', nodeType: 'test_right_effect' },
    ], [
      {
        id: 'left-edge', source: 'source', target: 'left', sourceHandle: 'value', targetHandle: 'value',
        data: { when: { output: 'branch', equals: 'left' } },
      },
      {
        id: 'right-edge', source: 'source', target: 'right', sourceHandle: 'value', targetHandle: 'value',
        data: { when: { output: 'branch', equals: 'right' } },
      },
    ]), {}, event => events.push(`${event.type}:${event.nodeId ?? ''}`))

    assert.equal(state.status, 'completed')
    assert.deepEqual(calls, ['source', 'left:0'])
    assert.equal(state.nodes.get('left')?.status, 'completed')
    assert.equal(state.nodes.get('right')?.status, 'skipped')
    assert.match(state.nodes.get('right')?.skipReason ?? '', /inactive/i)
    assert.ok(events.includes('node_skip:right'))
  })
})

test('context join receives all selected results, waits for the slow result, and never runs an unselected producer', async () => {
  let release!: () => void
  let started!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  const slowStarted = new Promise<void>(resolve => { started = resolve })
  let joins = 0
  const nodes = [
    testNode('test_join_intent', [], [{ name: 'analysis', type: 'object' }], async () => ({
      analysis: { history: true, memory: true, vision: false },
    })),
    testNode('test_join_history', [], [{ name: 'result', type: 'object' }], async () => ({ result: { history: 'recent conversation' } })),
    testNode('test_join_memory', [], [{ name: 'result', type: 'object' }], async () => {
      started()
      await pending
      return { result: { memory: 'dated recalled fact' } }
    }),
    testNode('test_join_vision', [], [{ name: 'result', type: 'object' }], async () => {
      assert.fail('Unselected vision must never start or await a camera')
    }),
    testNode('test_join_context', [
      { name: 'routingAnalysis', type: 'object' },
      { name: 'history', type: 'object', optional: true },
      { name: 'memory', type: 'object', optional: true },
      { name: 'vision', type: 'object', optional: true },
    ], [{ name: 'context', type: 'object' }], async inputs => {
      joins++
      return { context: inputs }
    }),
  ]
  await withTestNodes(nodes, async () => {
    const selected = (output: string) => ({ mode: 'always', when: [{ nodeId: 'intent', output: `analysis.${output}`, equals: true }] })
    const workflow = graph([
      { id: 'context', nodeType: 'test_join_context' },
      { id: 'intent', nodeType: 'test_join_intent' },
      { id: 'history', nodeType: 'test_join_history', activation: selected('history') },
      { id: 'memory', nodeType: 'test_join_memory', activation: selected('memory') },
      { id: 'vision', nodeType: 'test_join_vision', activation: selected('vision') },
    ], [
      { id: 'routes', source: 'intent', sourceHandle: 'analysis', target: 'context', targetHandle: 'routingAnalysis' },
      ...['history', 'memory', 'vision'].map(source => ({ id: source, source, sourceHandle: 'result', target: 'context', targetHandle: source })),
    ])
    const running = executeGraph(workflow, {})
    await slowStarted
    assert.equal(joins, 0, 'The context builder cannot run while selected memory is pending')
    release()
    const state = await running
    assert.equal(state.status, 'completed')
    assert.equal(joins, 1)
    assert.equal(state.nodes.get('vision')?.status, 'skipped')
    assert.deepEqual(state.nodes.get('context')?.outputs?.context, {
      routingAnalysis: { history: true, memory: true, vision: false },
      history: { history: 'recent conversation' }, memory: { memory: 'dated recalled fact' },
    })
  })
})

test('inactive nodes retain their visible state without individual durable execution steps', async () => {
  let calls = 0
  const action = testNode('test_inactive_step', [], [], async () => { calls++; return {} })
  await withTestNodes([action], async () => {
    const checkpoints: number[] = []
    for (const skipped of [0, 12]) {
      const workflow = graph(Array.from({ length: skipped + 2 }, (_, i) => ({ id: `node-${i}`, nodeType: action.id })), [])
      for (const node of workflow.nodes.slice(1, -1)) node.data.muted = true
      const store = new ExecutionStore(path.join(isolatedRoot, `inactive-${skipped}.sqlite`))
      try {
        const definition = executionDefinition(workflow)
        const record = store.create('fixture', definition)
        const lease = store.claim(record.executionId, definition)
        const events: string[] = []
        const state = await executeGraph(workflow, {}, event => events.push(`${event.type}:${event.nodeId}`), undefined, { store, lease })
        assert.equal(state.status, 'completed', state.error?.stack)
        assert.equal([...state.nodes.values()].filter(node => node.status === 'completed').length, 2)
        assert.equal([...state.nodes.values()].filter(node => node.status === 'skipped').length, skipped)
        assert.equal(events.filter(event => event.startsWith('node_skip:')).length, skipped)
        checkpoints.push(store.get(record.executionId).checkpointVersion)
        store.release(lease)
      } finally { store.close() }
    }
    assert.equal(calls, 4, 'No inactive executor or external effect ran')
    assert.equal(checkpoints[1], checkpoints[0], 'Inactive scheduler bookkeeping does not require its own commit per node')
  })
})

test('scheduler requires every declared input and treats false as active data', async () => {
  let sinkCalls = 0
  const nodes = [
    testNode('test_false_source', [], [{ name: 'value', type: 'boolean' }], async () => ({ value: false })),
    testNode('test_missing_source', [], [{ name: 'value', type: 'string', optional: true }], async () => ({})),
    testNode('test_required_sink', [
      { name: 'flag', type: 'boolean' },
      { name: 'message', type: 'string' },
    ], [{ name: 'done', type: 'boolean' }], async () => {
      sinkCalls++
      return { done: true }
    }),
  ]

  await withTestNodes(nodes, async () => {
    const state = await executeGraph(graph([
      { id: 'false-source', nodeType: 'test_false_source' },
      { id: 'missing-source', nodeType: 'test_missing_source' },
      { id: 'sink', nodeType: 'test_required_sink' },
    ], [
      { id: 'flag', source: 'false-source', target: 'sink', sourceHandle: 'value', targetHandle: 'flag' },
      { id: 'message', source: 'missing-source', target: 'sink', sourceHandle: 'value', targetHandle: 'message' },
    ]), {})

    assert.equal(sinkCalls, 0)
    assert.equal(state.nodes.get('sink')?.status, 'skipped')
    assert.match(state.nodes.get('sink')?.skipReason ?? '', /message/)
  })
})

test('node activation conditions gate an otherwise ready branch', async () => {
  let gatedCalls = 0
  const nodes = [
    testNode('test_gate_source', [], [
      { name: 'enabled', type: 'boolean' },
      { name: 'value', type: 'string' },
    ], async () => ({ enabled: false, value: 'available' })),
    testNode('test_gated_sink', [{ name: 'value', type: 'string' }], [{ name: 'done', type: 'boolean' }], async () => {
      gatedCalls++
      return { done: true }
    }),
  ]

  await withTestNodes(nodes, async () => {
    const state = await executeGraph(graph([
      { id: 'gate', nodeType: 'test_gate_source' },
      {
        id: 'gated',
        nodeType: 'test_gated_sink',
        activation: { when: [{ nodeId: 'gate', output: 'enabled', equals: true }] },
      },
    ], [
      { id: 'gate-data', source: 'gate', target: 'gated', sourceHandle: 'value', targetHandle: 'value' },
    ]), {})

    assert.equal(gatedCalls, 0)
    assert.equal(state.nodes.get('gated')?.status, 'skipped')
    assert.match(state.nodes.get('gated')?.skipReason ?? '', /condition/i)
  })
})

test('scheduler honors explicit loop edges and executes control dependencies serially', async () => {
  const calls: string[] = []
  let pass = 0
  const nodes = [
    testNode('test_loop_seed', [], [{ name: 'value', type: 'number' }], async () => ({ value: 1 })),
    testNode('test_loop_body', [{ name: 'value', type: 'number' }], [{ name: 'value', type: 'number' }], async () => {
      calls.push('body')
      return { value: ++pass }
    }),
    testNode('test_loop_router', [{ name: 'value', type: 'number' }], [
      { name: 'value', type: 'number' },
      { name: 'route', type: 'string' },
    ], async (inputs) => {
      calls.push('router')
      return { value: inputs.value, route: pass < 2 ? 'loop' : 'done' }
    }),
    testNode('test_effect_a', [{ name: 'value', type: 'number' }], [{ name: 'done', type: 'boolean' }], async () => {
      calls.push('effect-a')
      return { done: true }
    }),
    testNode('test_effect_b', [], [{ name: 'done', type: 'boolean' }], async () => {
      calls.push('effect-b')
      return { done: true }
    }),
  ]

  await withTestNodes(nodes, async () => {
    const state = await executeGraph(graph([
      { id: 'seed', nodeType: 'test_loop_seed' },
      { id: 'body', nodeType: 'test_loop_body' },
      { id: 'router', nodeType: 'test_loop_router' },
      { id: 'effect-a', nodeType: 'test_effect_a' },
      { id: 'effect-b', nodeType: 'test_effect_b' },
    ], [
      { id: 'seed-body', source: 'seed', target: 'body', sourceHandle: 'value', targetHandle: 'value' },
      { id: 'body-router', source: 'body', target: 'router', sourceHandle: 'value', targetHandle: 'value' },
      {
        id: 'router-loop', source: 'router', target: 'body', sourceHandle: 'value', targetHandle: 'value',
        data: { loop: true, when: { output: 'route', equals: 'loop' } },
      },
      {
        id: 'router-effect', source: 'router', target: 'effect-a', sourceHandle: 'value', targetHandle: 'value',
        data: { when: { output: 'route', equals: 'done' } },
      },
      {
        id: 'effects-order', source: 'effect-a', target: 'effect-b', sourceHandle: 'done', targetHandle: '',
        data: { kind: 'control' },
      },
    ]), {})

    assert.equal(state.status, 'completed')
    assert.deepEqual(calls, ['body', 'router', 'body', 'router', 'effect-a', 'effect-b'])
  })
})

test('legacy router names and comments cannot silently declare a loop', async () => {
  const nodes = [
    testNode('test_legacy_loop_a', [{ name: 'value', type: 'number' }], [{ name: 'value', type: 'number' }], async inputs => ({ value: inputs.value })),
    testNode('test_legacy_loop_b', [{ name: 'value', type: 'number' }], [{ name: 'value', type: 'number' }], async inputs => ({ value: inputs.value })),
  ]

  await withTestNodes(nodes, async () => {
    await assert.rejects(
      executeGraph(graph([
        { id: 'a', nodeType: 'test_legacy_loop_a' },
        { id: 'b', nodeType: 'test_legacy_loop_b' },
      ], [
        { id: 'a-b', source: 'a', target: 'b', sourceHandle: 'value', targetHandle: 'value' },
        {
          id: 'b-a', source: 'b', target: 'a', sourceHandle: 'value', targetHandle: 'value',
          data: { comment: 'BACK-EDGE' },
        },
      ]), {}),
      /undeclared circular dependency/i,
    )
  })
})

test('activation-only dependencies participate in cycle detection', async () => {
  const nodes = [
    testNode('test_activation_cycle_a', [], [{ name: 'ready', type: 'boolean' }], async () => ({ ready: true })),
    testNode('test_activation_cycle_b', [], [{ name: 'ready', type: 'boolean' }], async () => ({ ready: true })),
  ]

  await withTestNodes(nodes, async () => {
    await assert.rejects(
      executeGraph(graph([
        {
          id: 'a',
          nodeType: 'test_activation_cycle_a',
          activation: { when: [{ nodeId: 'b', output: 'ready', equals: true }] },
        },
        {
          id: 'b',
          nodeType: 'test_activation_cycle_b',
          activation: { when: [{ nodeId: 'a', output: 'ready', equals: true }] },
        },
      ], []), {}),
      /undeclared circular dependency/i,
    )
  })
})

test('editor-only annotations are reported as skipped and never invoke their executor', async () => {
  let calls = 0
  const annotation = defineNode({
    id: 'test_editor_annotation',
    name: 'editor annotation',
    category: 'utility',
    inputs: [],
    outputs: [],
    description: 'Scheduler test editor annotation',
    editorOnly: true,
    execute: async () => {
      calls++
      return {}
    },
  })

  await withTestNodes([annotation], async () => {
    const state = await executeGraph(graph([
      { id: 'annotation', nodeType: annotation.id },
    ], []), {})
    assert.equal(calls, 0)
    assert.equal(state.nodes.get('annotation')?.status, 'skipped')
    assert.match(state.nodes.get('annotation')?.skipReason || '', /editor-only/i)
  })
})

test('node completion events include the measured node duration', async () => {
  const durationNode = testNode('test_duration_event', [], [{ name: 'done', type: 'boolean' }], async () => ({ done: true }))
  await withTestNodes([durationNode], async () => {
    const events: any[] = []
    await executeGraph(graph([{ id: 'duration', nodeType: durationNode.id }], []), {}, event => events.push(event))
    const completed = events.find(event => event.type === 'node_complete')
    assert.equal(typeof completed?.data?.durationMs, 'number')
    assert(completed.data.durationMs >= 0)
  })
})


test('elapsed wall-clock time cannot cancel a running graph node', async () => {
  let entered!: () => void
  const ready = new Promise<void>(resolve => { entered = resolve })
  let finish!: () => void
  const pending = new Promise<void>(resolve => { finish = resolve })
  const node = testNode('test_unlimited_node', [], [{ name: 'result', type: 'string' }], async (_inputs, context) => {
    entered()
    await pending
    context.abortSignal.throwIfAborted()
    return { result: 'completed after former deadlines' }
  })
  await withTestNodes([node], async () => {
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      const execution = executeGraph(graph([{ id: 'slow', nodeType: node.id }], []), {})
      await ready
      mock.timers.tick(16 * 60 * 1000)
      finish()
      const result = await execution
      assert.equal(result.status, 'completed')
      assert.equal(result.nodes.get('slow')?.outputs?.result, 'completed after former deadlines')
    } finally { finish(); mock.timers.reset() }
  })
})


test('Unified dual-mode delegates commands through big_brother_tool_request without keyword eligibility routing', async () => {
  const original = JSON.parse(fs.readFileSync(new URL('../../../../etc/cognitive-graphs/dual-mode.json', import.meta.url), 'utf8')) as SvelteFlowGraph
  const toolNode = original.nodes.find(node => node.data.nodeType === 'big_brother_tool_request')
  const triageNode = original.nodes.find(node => node.data.nodeType === 'orchestrator_llm')
  assert.ok(toolNode, 'Unified dual-mode must use big_brother_tool_request for delegated operator tools')
  assert.ok(triageNode, 'Unified dual-mode must use LLM semantic triage')
  assert.ok(!original.nodes.some(node => ['operator_eligibility', 'claude_full_task', 'react_planner', 'skill_executor'].includes(node.data.nodeType)))
  assert.ok(original.edges.some(edge => edge.source === toolNode.id && edge.sourceHandle === 'toolWork' && edge.targetHandle === 'toolWork'))

  const fakeTriage = testNode('test_dual_triage', [{ name: 'message', type: 'string' }],
    [{ name: 'needsToolUse', type: 'boolean' }, { name: 'analysis', type: 'object' }],
    async inputs => ({
      needsToolUse: inputs.message === 'List my files',
      analysis: { route: inputs.message === 'List my files' ? 'multi_step_loop' : 'simple_chat', needsMemory: false, needsToolUse: inputs.message === 'List my files' },
    }))
  const userInput = original.nodes.find(node => node.id === 'user-input')!
  const branch: SvelteFlowGraph = {
    ...original,
    nodes: [
      { ...userInput, data: { ...userInput.data, properties: { ...userInput.data.properties, saveToBuffer: false, saveToLongTermMemory: false } } },
      { ...triageNode, data: { ...triageNode.data, nodeType: fakeTriage.id, properties: {} } },
      toolNode,
    ],
    edges: [
      { id: 'e-in-triage', source: 'user-input', sourceHandle: 'message', target: triageNode.id, targetHandle: 'message' },
      { id: 'e-in-tool', source: 'user-input', sourceHandle: 'message', target: toolNode.id, targetHandle: 'request' },
      { id: 'e-triage-tool', source: triageNode.id, sourceHandle: 'analysis', target: toolNode.id, targetHandle: 'selectedContext' },
    ],
  }
  const bigBrotherGraphDir = path.join(isolatedRoot, 'etc', 'cognitive-graphs')
  fs.mkdirSync(bigBrotherGraphDir, { recursive: true })
  fs.copyFileSync(
    new URL('../../../../etc/cognitive-graphs/big-brother-tool-mode.json', import.meta.url),
    path.join(bigBrotherGraphDir, 'big-brother-tool-mode.json'),
  )
  const ownerProfile = path.join(isolatedRoot, 'profiles', 'owner')
  fs.mkdirSync(ownerProfile, { recursive: true })
  const { registerProfileStorageConfigGetter } = await import('../storage/path-builder.js')
  registerProfileStorageConfigGetter(candidate => candidate === 'owner' ? { path: ownerProfile, type: 'internal' } : undefined)

  await withTestNodes([fakeTriage], async () => {
    const { withUserContext } = await import('../storage/context.js')
    const manager = getQueueManager()
    const runWithManager = async (context: Record<string, unknown>) => {
      const work = manager.enqueue({ type: 'generic', handler: 'generic', username: 'owner', source: 'user', input: {}, maxAttempts: 1 })
      assert.ok(manager.claim(work.id))
      try {
        return await withGraphWork(
          work,
          id => manager.attachExecution(work.id, id),
          () => runGraph({ graph: branch, context }),
          async input => manager.enqueue(input),
        )
      } finally {
        manager.complete(work.id, true, {})
      }
    }
    await withUserContext({ userId: 'owner', username: 'owner', role: 'owner' }, async () => {
      const admitted = await runWithManager({
        username: 'owner', userId: 'owner', cognitiveMode: 'agent', useOperator: true,
        userMessage: 'List my files',
      })
      assert.equal(admitted.status, 'completed', admitted.error?.message)
      assert.equal(admitted.nodes.get(toolNode.id)?.status, 'completed')
      const admittedStore = openExecutionStore('owner')
      try {
        const dispatches = admittedStore.dispatches(admitted.executionId!)
        assert.equal(dispatches.length, 1)
        assert.equal((dispatches[0].payload as any).handler, 'environment.tools')
      } finally { admittedStore.close() }

      const emulation = await runWithManager({
        username: 'owner', userId: 'owner', cognitiveMode: 'emulation', useOperator: true,
        userMessage: 'List my files',
      })
      assert.equal(emulation.status, 'completed', emulation.error?.message)
      assert.equal(emulation.nodes.get(toolNode.id)?.status, 'skipped')

      const conversational = await runWithManager({
        username: 'owner', userId: 'owner', cognitiveMode: 'dual', useOperator: true,
        userMessage: 'I was running while listening to creative music',
      })
      assert.equal(conversational.status, 'completed', conversational.error?.message)
      assert.equal(conversational.nodes.get(toolNode.id)?.status, 'skipped')
    })
  })
})


test('Agency catalog and plan validation consume the surviving native task capability', async () => {
  const catalog = await nodeRegistry.get('tool_catalog_builder')!.execute({}, {}, {})
  assert.equal(catalog.toolCount, 1)
  assert.equal(catalog.entries[0].skill, 'big_brother_tool_execution')
  assert.equal(catalog.entries[0].description, nodeRegistry.get('big_brother_tool_execution')!.description)
  assert.match(catalog.catalog, /Skill: big_brother_tool_execution/)
  assert.doesNotMatch(catalog.catalog, /fs_read|task_create|claude_full_task/)
  const candidate = { id: 'catalog-plan', version: 1, operatorGoal: 'Verify the native task capability',
    completionCriteria: 'Native task result received', requiredSkills: ['big_brother_tool_execution'],
    requiredTrustLevel: 'suggest', estimatedRisk: 'low', createdAt: '2026-11-04T00:00:00Z',
    steps: [{ order: 1, action: 'Verify the native task', expectedOutcome: 'Native task verified',
      executionTarget: 'operator', skill: 'big_brother_tool_execution', risk: 'low', requiresApproval: false }] }
  const validator = nodeRegistry.get('plan_validator')!
  const valid = await validator.execute({ plan: candidate }, {}, { checkTrustLevel: false })
  assert.equal(valid.valid, true, JSON.stringify(valid.errors))
  const invalid = await validator.execute({ plan: { ...candidate, requiredSkills: ['fs_read'] } }, {}, { checkTrustLevel: false })
  assert.equal(invalid.valid, false)
  assert.ok(invalid.errors.includes("Plan requires unavailable skill 'fs_read'"))
})

test('45-node durable graph achieves O(N) checkpoint blob growth and caches compiled StateGraph topologies', async () => {
  const stepNode = testNode('test_linear_step', [{ name: 'prev', type: 'number', optional: true }], [{ name: 'next', type: 'number' }, { name: 'payload', type: 'string' }], async inputs => {
    const idx = typeof inputs.prev === 'number' ? inputs.prev + 1 : 0
    return { next: idx, payload: `step-${idx}:${'a'.repeat(1400)}` }
  })
  await withTestNodes([stepNode], async () => {
    const nodeCount = 45
    const workflow = graph(
      Array.from({ length: nodeCount }, (_, i) => ({ id: `n-${i}`, nodeType: stepNode.id })),
      Array.from({ length: nodeCount - 1 }, (_, i) => ({
        id: `e-${i}`,
        source: `n-${i}`,
        sourceHandle: 'next',
        target: `n-${i + 1}`,
        targetHandle: 'prev',
      })),
    )
    workflow.name = 'linear-45-node-o-n-check'

    const beforeStats = getCompiledTopologyCacheStats()
    const dbPath = path.join(isolatedRoot, 'linear-45.sqlite')
    const store = new ExecutionStore(dbPath)
    try {
      const def = executionDefinition(workflow)
      const first = store.create('fixture', def)
      const lease1 = store.claim(first.executionId, def)
      const result1 = await executeGraph(workflow, { userId: 'fixture' }, undefined, undefined, { store, lease: lease1 })
      assert.equal(result1.status, 'completed', result1.error?.stack)
      assert.equal(result1.nodes.size, nodeCount)
      assert.equal(result1.nodes.get(`n-${nodeCount - 1}`)?.outputs?.next, nodeCount - 1)
      store.settle(lease1, 'completed')
      store.release(lease1)

      const blobStats = store.db.prepare('SELECT COUNT(*) AS count, COALESCE(SUM(length(value)), 0) AS bytes FROM execution_blobs')
        .get() as { count: number; bytes: number }
      const writeStats = store.db.prepare("SELECT MAX(length(value)) AS maxBytes FROM writes WHERE channel = 'nodeEntries'")
        .get() as { maxBytes: number }
      // 45 nodes * ~1.5 KB raw payload ~= 68 KB; O(N^2) previously generated ~1.6-3.76 MB.
      assert.ok(blobStats.bytes < 140_000, `Expected O(N) execution_blobs (< 140 KB), got ${blobStats.bytes} B across ${blobStats.count} blobs`)
      assert.ok(writeStats.maxBytes < 5_000, `Expected incremental O(1) nodeEntries write delta (< 5 KB), got ${writeStats.maxBytes} B`)

      // Re-run identical topology and verify compiled StateGraph cache hit.
      const second = store.create('fixture', def)
      const lease2 = store.claim(second.executionId, def)
      const result2 = await executeGraph(workflow, { userId: 'fixture' }, undefined, undefined, { store, lease: lease2 })
      assert.equal(result2.status, 'completed', result2.error?.stack)
      store.settle(lease2, 'completed')
      store.release(lease2)

      const afterStats = getCompiledTopologyCacheStats()
      assert.equal(afterStats.compilations, beforeStats.compilations + 1, 'Repeated graph topology must not recompile StateGraph')
      assert.ok(afterStats.hits >= beforeStats.hits + 1, 'Repeated graph topology must hit compiled topology cache')
    } finally {
      store.close()
    }
  })
})

test('Guardrail D1: multi-iteration loop fires mid-loop side-effect (tts-out) on every speaking iteration for both 2-step loop body and perIteration leaf edge', async () => {
  // Topology A: 2-step tool-dispatch -> [tts-out] -> tool-wait loop body (tts-out inside getLoopNodes)
  {
    const spoken: string[] = []
    const trace: string[] = []
    let iter = 0
    const model = testNode('test_d1a_model', [{ name: 'state', type: 'number', optional: true }], [{ name: 'step', type: 'number' }], async () => {
      iter += 1
      trace.push(`model:${iter}`)
      return { step: iter }
    })
    const dispatch = testNode('test_d1a_dispatch', [{ name: 'step', type: 'number' }], [
      { name: 'speechText', type: 'string', optional: true },
      { name: 'pending', type: 'number' },
    ], async inputs => {
      trace.push(`dispatch:${inputs.step}`)
      const speechText = inputs.step === 1 ? 'Checking desk' : inputs.step === 3 ? 'Found keys!' : null
      return { speechText, pending: inputs.step }
    })
    const ttsOut = testNode('test_d1a_tts', [{ name: 'text', type: 'string' }], [{ name: 'queued', type: 'boolean' }], async inputs => {
      trace.push(`tts:${inputs.text}`)
      spoken.push(inputs.text)
      return { queued: true }
    })
    const wait = testNode('test_d1a_wait', [{ name: 'pending', type: 'number' }], [
      { name: 'state', type: 'number' },
      { name: 'hasMoreSteps', type: 'boolean' },
      { name: 'done', type: 'boolean' },
    ], async inputs => {
      trace.push(`wait:${inputs.pending}`)
      const more = inputs.pending < 3
      return { state: inputs.pending, hasMoreSteps: more, done: !more }
    })
    const deliver = testNode('test_d1a_deliver', [{ name: 'state', type: 'number' }], [{ name: 'delivered', type: 'boolean' }], async () => {
      trace.push('deliver')
      return { delivered: true }
    })
    await withTestNodes([model, dispatch, ttsOut, wait, deliver], async () => {
      const workflow = graph([
        { id: 'rm', nodeType: model.id, activation: { mode: 'always' } },
        { id: 'td', nodeType: dispatch.id },
        { id: 'tts', nodeType: ttsOut.id },
        { id: 'tw', nodeType: wait.id },
        { id: 'dr', nodeType: deliver.id },
      ], [
        { id: 'rm-td', source: 'rm', sourceHandle: 'step', target: 'td', targetHandle: 'step' },
        { id: 'td-tts', source: 'td', sourceHandle: 'speechText', target: 'tts', targetHandle: 'text', data: { when: { output: 'speechText', truthy: true } } },
        { id: 'td-tw', source: 'td', sourceHandle: 'pending', target: 'tw', targetHandle: 'pending' },
        { id: 'tts-tw', source: 'tts', sourceHandle: 'queued', target: 'tw', targetHandle: 'control', data: { kind: 'control' } },
        { id: 'tw-rm', source: 'tw', sourceHandle: 'state', target: 'rm', targetHandle: 'state', data: { loop: true, when: { output: 'hasMoreSteps', equals: true } } },
        { id: 'tw-dr', source: 'tw', sourceHandle: 'state', target: 'dr', targetHandle: 'state', data: { when: { output: 'done', equals: true } } },
      ])
      const result = await executeGraph(workflow, {})
      assert.equal(result.status, 'completed', result.error?.stack)
      assert.deepEqual(spoken, ['Checking desk', 'Found keys!'])
      assert.deepEqual(trace, [
        'model:1', 'dispatch:1', 'tts:Checking desk', 'wait:1',
        'model:2', 'dispatch:2', 'wait:2',
        'model:3', 'dispatch:3', 'tts:Found keys!', 'wait:3',
        'deliver',
      ])
    })
  }

  // Topology B: edge.data.perIteration === true leaf side-effect directly off loop source
  {
    const spoken: string[] = []
    const trace: string[] = []
    let iter = 0
    const model = testNode('test_d1b_model', [{ name: 'state', type: 'number', optional: true }], [{ name: 'step', type: 'number' }], async () => {
      iter += 1
      trace.push(`model:${iter}`)
      return { step: iter }
    })
    const dispatch = testNode('test_d1b_dispatch', [{ name: 'step', type: 'number' }], [
      { name: 'speechText', type: 'string', optional: true },
      { name: 'state', type: 'number' },
      { name: 'hasMoreSteps', type: 'boolean' },
      { name: 'done', type: 'boolean' },
    ], async inputs => {
      trace.push(`dispatch:${inputs.step}`)
      const more = inputs.step < 3
      const speechText = inputs.step === 1 ? 'Turning left' : inputs.step === 3 ? 'Found keys!' : null
      return { speechText, state: inputs.step, hasMoreSteps: more, done: !more }
    })
    const ttsOut = testNode('test_d1b_tts', [{ name: 'text', type: 'string' }], [{ name: 'queued', type: 'boolean' }], async inputs => {
      trace.push(`tts:${inputs.text}`)
      spoken.push(inputs.text)
      return { queued: true }
    })
    const deliver = testNode('test_d1b_deliver', [{ name: 'state', type: 'number' }], [{ name: 'delivered', type: 'boolean' }], async () => {
      trace.push('deliver')
      return { delivered: true }
    })
    await withTestNodes([model, dispatch, ttsOut, deliver], async () => {
      const workflow = graph([
        { id: 'rm', nodeType: model.id, activation: { mode: 'always' } },
        { id: 'td', nodeType: dispatch.id },
        { id: 'tts', nodeType: ttsOut.id },
        { id: 'dr', nodeType: deliver.id },
      ], [
        { id: 'rm-td', source: 'rm', sourceHandle: 'step', target: 'td', targetHandle: 'step' },
        {
          id: 'td-tts',
          source: 'td',
          sourceHandle: 'speechText',
          target: 'tts',
          targetHandle: 'text',
          data: { when: { output: 'speechText', truthy: true }, perIteration: true } as any,
        },
        { id: 'td-rm', source: 'td', sourceHandle: 'state', target: 'rm', targetHandle: 'state', data: { loop: true, when: { output: 'hasMoreSteps', equals: true } } },
        { id: 'td-dr', source: 'td', sourceHandle: 'state', target: 'dr', targetHandle: 'state', data: { when: { output: 'done', equals: true } } },
      ])
      const result = await executeGraph(workflow, {})
      assert.equal(result.status, 'completed', result.error?.stack)
      assert.deepEqual(spoken, ['Turning left', 'Found keys!'])
      assert.deepEqual(trace, [
        'model:1', 'dispatch:1', 'tts:Turning left',
        'model:2', 'dispatch:2',
        'model:3', 'dispatch:3', 'tts:Found keys!',
        'deliver',
      ])
    })
  }
})

test('runGraph supports durable: false for stateless 1-pass enrichers and sourceExecutableHash memoizes cleanly', async () => {
  const enrich = testNode('test_stateless_enrich', [], [{ name: 'enriched', type: 'string' }], async (_inputs, context) => ({
    enriched: `tag:${context.item}`,
  }))
  await withTestNodes([enrich], async () => {
    const workflow = graph([{ id: 'enrich', nodeType: enrich.id }], [])
    const result = await runGraph({ graph: workflow, context: { item: 'note-1' }, durable: false })
    assert.equal(result.status, 'completed')
    assert.equal(result.executionId, undefined)
    assert.equal(result.nodes.get('enrich')?.outputs?.enriched, 'tag:note-1')
    await assert.rejects(
      runGraph({ graph: workflow, context: { item: 'note-1' }, durable: false, executionId: 'exec-1' }),
      /Non-durable graph execution cannot specify executionId/,
    )
  })
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../../../..')
  const firstHash = sourceExecutableHash(repoRoot)
  const secondHash = sourceExecutableHash(repoRoot)
  assert.equal(firstHash, secondHash)
  assert.equal(firstHash.length, 64)
})

test('H1 + L1: pre-aborted AbortSignal causes zero UnhandledPromiseRejection, non-Error throws format cleanly, and trace log enforces permissions/redaction/rotation', async () => {
  const { executeNodeByType } = await import('./graph-executor.js')
  const unhandled: unknown[] = []
  const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
  process.on('unhandledRejection', onUnhandled)
  try {
    const slow = testNode('test_h1_preaborted', [], [{ name: 'ok', type: 'boolean' }], async () => ({ ok: true }))
    const stringThrower = testNode('test_l1_string_throw', [], [{ name: 'ok', type: 'boolean' }], async () => {
      throw 'raw string failure inside /home/alice/profiles/alice/secret.json'
    })
    await withTestNodes([slow, stringThrower], async () => {
      const controller = new AbortController()
      controller.abort(new DOMException('Already cancelled', 'AbortError'))
      await assert.rejects(
        () => executeNodeByType(
          { id: 'h1', type: 'genericNode', position: { x: 0, y: 0 }, data: { label: 'H1', nodeType: slow.id, properties: {} } },
          {},
          { abortSignal: controller.signal },
        ),
        /Already cancelled|AbortError/,
      )
      // Give the microtask queue a tick to surface any stray unhandled rejection
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(unhandled.length, 0, 'Pre-aborted AbortSignal must not trigger UnhandledPromiseRejection')

      // L1 + H1 trace permissions/redaction/rotation + test-env suppression
      const { flushGraphTraces } = await import('../reasoning-loop/graph-trace-writer.js')
      const tracePath = path.join(isolatedRoot, 'logs', 'graph-traces.ndjson')
      fs.rmSync(tracePath, { force: true })
      const failingGraph = graph([{ id: 'boom', nodeType: stringThrower.id }], [])
      const suppressed = await executeGraph(failingGraph, {})
      await flushGraphTraces()
      assert.equal(suppressed.status, 'failed')
      assert.equal(fs.existsSync(tracePath), false, 'Unit test runtime must skip writing global graph-traces.ndjson unless explicitly overridden')

      fs.mkdirSync(path.dirname(tracePath), { recursive: true })
      // Pre-seed > 2 MiB to verify rotation/trimming on next write
      fs.writeFileSync(tracePath, `${'{"old":true}\n'.repeat(180_000)}`, { mode: 0o644 })
      const prevTraceEnable = process.env.METAHUMAN_GRAPH_TRACE_ENABLE
      process.env.METAHUMAN_GRAPH_TRACE_ENABLE = '1'
      try {
        const failed = await executeGraph(failingGraph, {})
        await flushGraphTraces()
        assert.equal(failed.status, 'failed')
        assert.equal(failed.error?.message, 'raw string failure inside /home/alice/profiles/alice/secret.json')
      } finally {
        if (prevTraceEnable === undefined) delete process.env.METAHUMAN_GRAPH_TRACE_ENABLE
        else process.env.METAHUMAN_GRAPH_TRACE_ENABLE = prevTraceEnable
      }

      const dirStat = fs.statSync(path.dirname(tracePath))
      const fileStat = fs.statSync(tracePath)
      assert.equal(dirStat.mode & 0o777, 0o700, 'Trace log directory must enforce 0700 permissions')
      assert.equal(fileStat.mode & 0o777, 0o600, 'Trace log file must enforce 0600 permissions')
      assert.ok(fileStat.size <= 2 * 1024 * 1024, `Trace file must be rotated/bounded under 2 MiB (got ${fileStat.size})`)
      const lines = fs.readFileSync(tracePath, 'utf8').trim().split('\n')
      const lastTrace = JSON.parse(lines.at(-1)!)
      assert.equal(lastTrace.status, 'failed')
      assert.equal(lastTrace.error.includes('/home/alice/profiles/alice/secret.json'), false, 'Absolute profile paths must be redacted from global trace log')
      assert.ok(lastTrace.error.includes('[redacted-path]'))
    })
  } finally {
    process.off('unhandledRejection', onUnhandled)
  }
})

test('M1: Option A loop scoping excludes post-loop sinks fed by loop nodes, honors activation.when dependencies, and marks deferred outputs skipped when loopSource is skipped', async () => {
  // 1. Post-loop sink fed by BOTH a loop-body node AND loopSourceId must run ONCE after loop exit,
  //    while non-output loop-body side-effect descendants still run on every iteration (ROBOT_BIBLE inner-dialogue contract).
  {
    let step = 0
    const innerRuns: number[] = []
    const sinkRuns: number[] = []
    const model = testNode('test_m1_model', [{ name: 'state', type: 'number', optional: true }], [
      { name: 'thought', type: 'number' },
      { name: 'payload', type: 'number' },
    ], async () => {
      step += 1
      return { thought: step, payload: step * 10 }
    })
    const innerOut = testNode('test_m1_inner', [{ name: 'thought', type: 'number' }], [{ name: 'logged', type: 'boolean' }], async inputs => {
      innerRuns.push(inputs.thought)
      return { logged: true }
    })
    const gate = testNode('test_m1_gate', [{ name: 'payload', type: 'number' }], [
      { name: 'state', type: 'number' },
      { name: 'more', type: 'boolean' },
      { name: 'done', type: 'boolean' },
    ], async inputs => ({
      state: inputs.payload,
      more: inputs.payload < 30,
      done: inputs.payload >= 30,
    }))
    const finalSink = testNode('test_m1_sink', [
      { name: 'payload', type: 'number' },
      { name: 'state', type: 'number' },
    ], [{ name: 'ok', type: 'boolean' }], async inputs => {
      sinkRuns.push(inputs.payload)
      return { ok: true }
    })
    await withTestNodes([model, innerOut, gate, finalSink], async () => {
      const workflow = graph([
        { id: 'model', nodeType: model.id, activation: { mode: 'always' } },
        { id: 'inner', nodeType: innerOut.id },
        { id: 'gate', nodeType: gate.id },
        { id: 'sink', nodeType: finalSink.id },
      ], [
        { id: 'm-inner', source: 'model', sourceHandle: 'thought', target: 'inner', targetHandle: 'thought' },
        { id: 'm-gate', source: 'model', sourceHandle: 'payload', target: 'gate', targetHandle: 'payload' },
        { id: 'g-m', source: 'gate', sourceHandle: 'state', target: 'model', targetHandle: 'state', data: { loop: true, when: { output: 'more', equals: true } } },
        // Post-loop sink fed by BOTH loop-body `model` and loop-source `gate`
        { id: 'm-sink', source: 'model', sourceHandle: 'payload', target: 'sink', targetHandle: 'payload' },
        { id: 'g-sink', source: 'gate', sourceHandle: 'state', target: 'sink', targetHandle: 'state', data: { when: { output: 'done', equals: true } } },
      ])
      const result = await executeGraph(workflow, {})
      assert.equal(result.status, 'completed', result.error?.stack)
      assert.deepEqual(innerRuns, [1, 2, 3], 'Loop-body inner-dialogue descendant must still run on every iteration')
      assert.deepEqual(sinkRuns, [30], 'Post-loop output sink fed by both loop node and loopSource must run only once after loop exits')
    })
  }

  // 2. activation.when dependency on loopSourceId defers output node until loop finishes AND marks it skipped if loopSourceId is skipped
  {
    const postRuns: number[] = []
    let iter = 0
    const start = testNode('test_m1_when_start', [{ name: 'next', type: 'number', optional: true }], [{ name: 'val', type: 'number' }], async () => {
      iter += 1
      return { val: iter }
    })
    const branch = testNode('test_m1_when_branch', [{ name: 'val', type: 'number' }], [
      { name: 'goGate', type: 'boolean' },
      { name: 'val', type: 'number' },
    ], async inputs => ({
      goGate: inputs.val === 1,
      val: inputs.val,
    }))
    const loopGate = testNode('test_m1_when_gate', [{ name: 'val', type: 'number' }], [
      { name: 'next', type: 'number' },
      { name: 'again', type: 'boolean' },
      { name: 'finished', type: 'boolean' },
    ], async inputs => ({
      next: inputs.val,
      again: inputs.val === 1,
      finished: inputs.val > 1,
    }))
    const postWhenOnly = testNode('test_m1_when_post', [], [{ name: 'ran', type: 'boolean' }], async () => {
      postRuns.push(1)
      return { ran: true }
    })
    await withTestNodes([start, branch, loopGate, postWhenOnly], async () => {
      const workflow = graph([
        { id: 'start', nodeType: start.id, activation: { mode: 'always' } },
        { id: 'branch', nodeType: branch.id },
        { id: 'gate', nodeType: loopGate.id },
        {
          id: 'post',
          nodeType: postWhenOnly.id,
          activation: {
            mode: 'always',
            when: [{ nodeId: 'gate', output: 'finished', equals: true }],
          },
        },
      ], [
        { id: 's-b', source: 'start', sourceHandle: 'val', target: 'branch', targetHandle: 'val' },
        { id: 'b-g', source: 'branch', sourceHandle: 'val', target: 'gate', targetHandle: 'val', data: { when: { output: 'goGate', equals: true } } },
        { id: 'g-s', source: 'gate', sourceHandle: 'next', target: 'start', targetHandle: 'next', data: { loop: true, when: { output: 'again', equals: true } } },
      ])
      const result = await executeGraph(workflow, {})
      assert.equal(result.status, 'completed', result.error?.stack)
      assert.deepEqual(postRuns, [])
      assert.equal(result.nodes.get('gate')?.status, 'skipped')
      assert.equal(result.nodes.get('post')?.status, 'skipped', 'Deferred output node must be explicitly marked skipped when loopSource is skipped')
    })
  }
})

test('M2 + L3 + L5: executeGraph blocks recursive callStack cycles, work_result_wait preserves all user_steering events, and InnerDialogueSaver has green palette', async () => {
  const { workResultWaitNode } = await import('../nodes/utility/work-result-wait.node.js')
  const { InnerDialogueSaverNode } = await import('../nodes/cognitive/inner-dialogue-saver.node.js')

  // L5: InnerDialogueSaverNode uses Green output/memory-saver palette
  assert.equal(InnerDialogueSaverNode.color, '#4ade80')
  assert.equal(InnerDialogueSaverNode.bgColor, '#166534')

  // M2: Recursive callStack cycle detection inside executeGraph
  let recursiveWorkflow: any
  const recurse = testNode('test_m2_recurse', [], [{ name: 'ok', type: 'boolean' }], async () => {
    const nested = await executeGraph(recursiveWorkflow, {})
    if (nested.status === 'failed' && nested.error) throw nested.error
    return { ok: true }
  })
  await withTestNodes([recurse], async () => {
    recursiveWorkflow = graph([{ id: 'n', nodeType: recurse.id }], [])
    recursiveWorkflow.name = 'cycle-graph'
    const result = await executeGraph(recursiveWorkflow, {})
    assert.equal(result.status, 'failed')
    assert.match(result.error?.message ?? '', /Recursive workflow_call cycle detected/i)
  })

  // L3: work_result_wait retains all queued user_steering turns instead of overwriting earlier ones
  const events: any[] = [
    { kind: 'user_steering', payload: { userMessage: 'First turn', timestamp: 1 } },
    { kind: 'user_steering', payload: { userMessage: 'Second turn', timestamp: 2 } },
    { kind: 'work_result', workItemId: 'w-1', payload: { effectId: 'eff-1', result: { state: 'completed', result: { answer: 'done' } } } },
  ]
  const out = await workResultWaitNode.execute(
    { work: { effectId: 'eff-1' } },
    {
      graphExecution: {
        events: () => [],
        pendingEvents: () => events,
        waitForEvent: () => events.shift(),
      } as any,
    },
    {},
  )
  assert.deepEqual(out.userInput.steeringInputs.map((s: any) => s.userMessage), ['First turn', 'Second turn'])
  assert.equal(out.userInput.userMessage, 'Second turn')
  assert.deepEqual(out.userInput.pendingInstructionTurns.map((s: any) => s.userMessage), ['First turn', 'Second turn'])
})

test('zero-wait leaf workflow_call (deliver-reply -> environment-conversation) executes inline under parent checkpoint with pinGraph and responseEntry intact', async () => {
  const { createUser } = await import('../auth/users.js')
  const { withUserContext } = await import('../storage/context.js')
  const { validateSvelteFlowGraph } = await import('./cognitive-graph-schema.js')
  const username = 'leaf-delivery-fixture'
  createUser(username, 'leaf-password', 'owner')
  const graphsDir = path.join(isolatedRoot, 'etc', 'cognitive-graphs')
  fs.mkdirSync(graphsDir, { recursive: true })
  fs.copyFileSync(
    new URL('../../../../etc/cognitive-graphs/environment-conversation-mode.json', import.meta.url),
    path.join(graphsDir, 'environment-conversation-mode.json'),
  )
  const parentGraph = validateSvelteFlowGraph({
    version: '1.0',
    format: 'svelte-flow',
    name: 'leaf-delivery-parent',
    scheduler: { version: 1, activation: 'demand', skippedState: 'explicit', sideEffectOrder: 'serial-topological', maxLoopIterations: 0 },
    nodes: [{
      id: 'deliver-reply',
      type: 'utilityNode',
      position: { x: 0, y: 0 },
      data: { label: 'Deliver Final Reply', nodeType: 'workflow_call', properties: { graph: 'environment-conversation' } },
    }],
    edges: [],
  })
  const store = new ExecutionStore(path.join(isolatedRoot, 'leaf-delivery.sqlite'))
  const def = executionDefinition(parentGraph)
  try {
    await withUserContext({ username, userId: username, role: 'owner' }, async () => {
      const durations: number[] = []
      for (let i = 0; i < 3; i += 1) {
        const record = store.create(username, def)
        const lease = store.claim(record.executionId, def)
        const t0 = performance.now()
        const result = await executeGraph(parentGraph, {
          username,
          userId: username,
          cognitiveMode: 'environment',
          allowMemoryWrites: false,
          recordPersonaMemory: false,
          environmentConversationResponse: `Grounded reply ${i}`,
          environmentConversationSpeak: false,
          environmentConversationMetadata: { source: 'human' },
        }, undefined, undefined, { store, lease })
        durations.push(performance.now() - t0)
        assert.equal(result.status, 'completed', result.error?.stack)
        const deliverOut = result.nodes.get('deliver-reply')?.outputs
        assert.equal(deliverOut?.completed, true)
        assert.equal(deliverOut?.childResult?.output, `Grounded reply ${i}`)
        assert.equal(deliverOut?.responseEntry?.mode, 'conversation')
        assert.ok(typeof deliverOut?.responseEntry?.id === 'string' && deliverOut.responseEntry.id.length > 0)
        const cpCount = (store.db.prepare('SELECT COUNT(*) AS c FROM checkpoints WHERE thread_id = ?').get(record.executionId) as { c: number }).c
        assert.equal(cpCount, 3, 'Inline leaf child must not create per-node child SQLite checkpoints')
        const pinned = store.db.prepare('SELECT definition FROM execution_graphs WHERE execution_id = ?').all(record.executionId) as Array<{ definition: string }>
        assert.ok(pinned.some(row => store.codec.decode(row.definition).graphId === 'Environment Conversation Mode'), 'Child graph must remain pinned in execution_graphs')
        store.settle(lease, 'completed')
        store.release(lease)
      }
      assert.ok(durations[2] < 35, `Expected warm inline leaf deliver-reply < 35ms, got ${durations[2].toFixed(2)}ms`)
    })
  } finally {
    store.close()
  }
})
