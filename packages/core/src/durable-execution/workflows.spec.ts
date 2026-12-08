import assert from 'node:assert/strict'
import { after, afterEach, mock, test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import type { EnvironmentCommandWork, EnvironmentObservation } from '../environment-interface/types.js'

// Real saved graphs, node implementations, router, SQLite and Coordinator.
// Only the provider/voice transport is replaced; all runtime files are isolated.
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const restartRequest = process.env.METAHUMAN_WORKFLOW_TEST_RESUME
  ? JSON.parse(fs.readFileSync(process.env.METAHUMAN_WORKFLOW_TEST_RESUME, 'utf8'))
  : null
const root: string = restartRequest?.root ?? fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-workflow-integration-'))
assert.equal(path.dirname(root), os.tmpdir())
assert.ok(path.basename(root).startsWith('metahuman-workflow-integration-'))
const marker = path.join(root, '.isolated-workflow-fixture')
if (restartRequest) assert.ok(fs.existsSync(marker), 'A restart may only open this test fixture')
else fs.writeFileSync(marker, '')
process.env.METAHUMAN_ROOT = root
globalThis.fetch = async () => { throw new Error('Network access is forbidden in the workflow fixture') }
const { eventBus } = await import('../infrastructure/event-bus/client.js')
eventBus.disconnect()
const { setAuditEnabled } = await import('../audit.js')
setAuditEnabled(false)
const replies: unknown[] = []
afterEach(() => { replies.length = 0 })
const calls: { provider: string; messages: any[]; options: any }[] = []
let configuredProvider = 'ollama'
let configuredModel = 'fixture-model'
const provider = await import('../providers/bridge.js')
mock.module(new URL('../providers/bridge.ts', import.meta.url).href, { namedExports: {
  ...provider,
  callProvider: async (provider: string, messages: any[], options: any) => {
    calls.push({ provider, messages: structuredClone(messages), options: structuredClone(options) })
    assert.equal(provider, configuredProvider, 'Every model role must use the configured provider')
    assert.equal(options.model, configuredModel, 'Every model role must use the configured model')
    assert.ok(replies.length, 'Every model call must have an explicit fixture reply')
    let reply = replies.shift()
    if (typeof reply === 'function') reply = await reply()
    if (reply instanceof Error) throw reply
    if (reply && typeof reply === 'object' && ('toolCalls' in reply || 'thinking' in reply || 'finishReason' in reply)) {
      const r = reply as any
      return {
        provider,
        model: options.model,
        content: typeof r.content === 'string' ? r.content : '',
        ...(r.thinking !== undefined ? { thinking: r.thinking } : {}),
        ...(Array.isArray(r.toolCalls) ? { toolCalls: r.toolCalls } : {}),
        finishReason: r.finishReason ?? (r.toolCalls?.length ? 'tool_calls' : 'stop'),
        usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 },
      }
    }
    return { provider, model: options.model, content: typeof reply === 'string' ? reply : JSON.stringify(reply),
      usage: { promptTokens: 10, completionTokens: 10, totalTokens: 20 } }
  },
} })
let robotSpeechEnabled = false
const voice = await import('../tts/robot-speech.js')
mock.module(new URL('../tts/robot-speech.ts', import.meta.url).href, { namedExports: {
  ...voice, getSpeechOutputSettings: () => robotSpeechEnabled
    ? { speechDisabled: false, outputTarget: 'robot', provider: 'kokoro' }
    : { speechDisabled: true, outputTarget: 'local' },
} })

const { getQueueManager } = await import('../queue/unified-queue-manager.js')
const manager = getQueueManager()
const { runDurableGraph, withGraphWork } = await import('./runtime.js')
const { deliverDurableWorkReceipt } = await import('./work-results.js')
const { openExecutionStore } = await import('./storage.js')
const { withUserContext } = await import('../context.js')
const { getProfilePaths } = await import('../path-builder.js')
const { recordEnvironmentObservation, subscribeEnvironmentActions, dispatchEnvironmentActions,
  recordEnvironmentActionResult, publishEnvironmentObservation, setEnvironmentBridgeEnabled } = await import('../environment-interface/store.js')
const { loadRobotStatus } = await import('../robot-status.js')
const { validateSvelteFlowGraph } = await import('../cognitive-graph-schema.js')
const { invalidateModelCache } = await import('../model-resolver.js')
const username = 'workflow-fixture'
const { createUser } = await import('../users.js')
if (!restartRequest) createUser(username, 'fixture-only-password', 'owner')
const profile = getProfilePaths(username)
const { createDefaultPersonaFacetConfig } = await import('../persona-facets.js')
if (!restartRequest) {
  fs.mkdirSync(profile.etc, { recursive: true })
  fs.mkdirSync(profile.persona, { recursive: true })
  fs.writeFileSync(path.join(profile.persona, 'facets.json'), JSON.stringify(createDefaultPersonaFacetConfig()))
  fs.writeFileSync(path.join(profile.persona, 'core.json'), JSON.stringify({
    identity: { name: 'Fixture Robot', role: 'Companion' }, personality: { traits: ['curious'] },
    values: [], goals: [], preferences: {}, communication: {},
  }))
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  fs.cpSync(path.join(repo, 'etc/cognitive-graphs'), path.join(root, 'etc/cognitive-graphs'), { recursive: true })
  fs.copyFileSync(path.join(repo, 'etc/agents.json'), path.join(root, 'etc/agents.json'))
  fs.copyFileSync(path.join(repo, 'etc/services.json'), path.join(root, 'etc/services.json'))
  fs.writeFileSync(path.join(root, 'etc/active-operator.json'), JSON.stringify({ autonomyMode: 'full' }))
  fs.mkdirSync(path.join(root, 'brain'), { recursive: true })
  fs.symlinkSync(path.join(repo, 'brain/agents'), path.join(root, 'brain/agents'), 'dir')
}
function configureProvider(provider = 'ollama', model = 'fixture-model') {
  configuredProvider = provider
  configuredModel = model
  const roles = { orchestrator: 'fixture', persona: 'fixture', planner: 'fixture', autonomy: 'fixture', environmentActionSelector: 'fixture' }
  fs.writeFileSync(path.join(profile.etc, 'models.json'), JSON.stringify({
    version: '1', description: 'Isolated provider selection', defaults: roles,
    cognitiveModeMappings: { environment: roles, agent: roles },
    roleHierarchy: Object.fromEntries(Object.keys(roles).map(role => [role, ['fixture']])),
    models: { fixture: { provider, model, adapters: [], roles: Object.keys(roles),
      capabilities: ['text', 'image'], description: 'Controlled transport', options: {} } },
  }))
  invalidateModelCache()
}
if (!restartRequest) configureProvider()
else invalidateModelCache()
after(() => fs.writeFileSync(path.join(root, 'model-call-evidence.json'), JSON.stringify(calls)))
const graph = (name: string) => validateSvelteFlowGraph(JSON.parse(fs.readFileSync(path.join(root, 'etc/cognitive-graphs', `${name}-mode.json`), 'utf8')))
const user = { username, userId: username, role: 'owner' as const }
async function run(params: Parameters<typeof runDurableGraph>[0]) {
  const work = manager.enqueue({ type: 'generic', handler: 'graph.resume', source: 'user',
    username, maxAttempts: 1, input: { requestId: randomUUID() } })
  assert.ok(manager.claim(work.id))
  const result = await withGraphWork(work, id => manager.attachExecution(work.id, id),
    () => runDurableGraph(params), async input => manager.enqueue(input))
  manager.complete(work.id, result.status !== 'failed', { executionId: result.executionId, status: result.status })
  return result
}

const oneShotRoute = { route: 'one_shot_action', needsMemory: false, needsToolUse: false }
const simpleChatRoute = { route: 'simple_chat', needsMemory: false, needsToolUse: false }
const multiStepRoute = { route: 'multi_step_loop', needsMemory: false, needsToolUse: false }
const objective = 'Locate the fixture target and report its location.'
const observation = {
  environmentId: 'fixture-room', adapter: 'ainekio-gateway', sessionId: 'fixture-body', timestamp: new Date().toISOString(),
  capabilities: { actions: ['captureImage', 'requestMotion', 'sendText', 'move'], visual: true, movement: true },
  state: { body: { authenticated: true, cameraReady: true, motionAvailable: true } },
  visual: { id: 'fixture-before', mimeType: 'image/jpeg', dataUrl: 'data:image/jpeg;base64,/9j/2gAA/9k=', timestamp: new Date().toISOString() },
  metadata: {}, feedback: [],
} satisfies EnvironmentObservation
const context = (current: EnvironmentObservation = observation) => ({ username, userId: username, sessionId: current.sessionId, requestId: randomUUID(),
  userMessage: objective, cognitiveMode: 'environment' as const, environment: 'server', operatorMode: 'full',
  recordPersonaMemory: false, environmentObservation: current, environmentObservationCurrent: true })

function freshObservation(label: string): EnvironmentObservation {
  return { ...structuredClone(observation), sessionId: `fixture-${label}-${randomUUID()}`,
    timestamp: new Date().toISOString(), visual: { ...observation.visual, id: `${label}-before` } }
}

function controllerContext(current: EnvironmentObservation) {
  return { ...context(current), userMessage: '', autonomy: true, robotOperatorContext: {
    robotObserver: { cycleId: randomUUID(), step: 1, triggerSource: 'autonomy',
      graph: 'robot-autonomy-controller', requestedBy: 'robot-autonomy-controller' },
    stimulusAgent: 'robot-autonomy-controller', sessionId: current.sessionId,
    sourceObservationAt: current.timestamp, currentVisualEvidence: true,
  } }
}

function presetChoice() {
  return { response: '', program: { steps: [{ kind: 'action', action: { type: 'requestMotion', description: 'walk' } }] },
    taskDecision: { outcome: 'act', objective, completionCriteria: 'The walk motion completes.',
      reason: 'Inspect a different area.',
      requiredCompletionBasis: 'action_result', continuationPolicy: 'none' } }
}

function toolReply(callsSpec: Array<{ id?: string; name: string; args: Record<string, unknown> }>) {
  return {
    content: '',
    thinking: 'Planning embodied tool step.',
    finishReason: 'tool_calls',
    toolCalls: callsSpec.map((item, idx) => ({
      id: item.id ?? `call_${idx + 1}`,
      type: 'function',
      function: { name: item.name, arguments: JSON.stringify(item.args) },
    })),
  }
}

const adapterActions = new Map<string, EnvironmentCommandWork[]>()
function connectAdapter(sessionId: string) {
  assert.equal(adapterActions.has(sessionId), false, 'Each fixture body has one accepting adapter')
  const received: EnvironmentCommandWork[] = []
  adapterActions.set(sessionId, received)
  const dispatch = () => received.push(...dispatchEnvironmentActions(sessionId, 10))
  const unsubscribe = subscribeEnvironmentActions(sessionId, dispatch)
  dispatch()
  return () => {
    unsubscribe()
    adapterActions.delete(sessionId)
    assert.equal(received.length, 0, 'Every dispatched fixture command must be inspected')
  }
}

function takeAdapterActions(sessionId: string, limit = 10) {
  const received = adapterActions.get(sessionId)
  assert.ok(received, 'The fixture adapter must be connected before taking commands')
  return received.splice(0, limit)
}

function completeAction(current: EnvironmentObservation, expectedType: string, frameId: string, completion: 'completed' | 'failed' = 'completed') {
  const actions = takeAdapterActions(current.sessionId!, 10)
  assert.equal(actions.length, 1, 'Exactly one chosen physical effect should be dispatched')
  const action = actions[0]
  assert.equal(action.type, expectedType)
  const result = { id: randomUUID(), actionId: action.id, type: completion,
    timestamp: new Date().toISOString(), message: 'Fixture effect completed' }
  recordEnvironmentActionResult({ ...result, id: randomUUID(), type: 'accepted' })
  recordEnvironmentActionResult(result)
  const after: EnvironmentObservation = { ...current, timestamp: new Date().toISOString(),
    metadata: { actionId: action.id }, feedback: [result],
    visual: { ...current.visual!, id: frameId, timestamp: new Date().toISOString(), metadata: { actionId: action.id } } }
  publishEnvironmentObservation(after, { username })
  return { action, after }
}

function assertParticipatingGraphs(executionId: string, names: string[], objectiveComplete = true) {
  const store = openExecutionStore(username)
  try {
    const definitions = store.db.prepare('SELECT definition FROM execution_graphs WHERE execution_id = ?')
      .all(executionId) as { definition: string }[]
    const actual = new Set([store.get(executionId).definition.graphId,
      ...definitions.map(row => store.codec.decode(row.definition).graphId)])
    for (const name of names) assert.ok(actual.has(graph(name).name), `The actual ${name} graph must belong to the parent execution`)
    assert.equal(store.get(executionId)?.status, 'completed')
    assert.equal(store.task(executionId)?.decision.objectiveComplete, objectiveComplete)
  } finally { store.close() }
}

if (restartRequest) {
  await withUserContext(user, async () => {
    replies.push(...restartRequest.replies)
    const result = await run({ graph: graph(restartRequest.graphName),
      context: { username, userId: username, environment: 'server', requestId: randomUUID() },
      executionId: restartRequest.executionId })
    fs.writeFileSync(restartRequest.output, JSON.stringify({ status: result.status,
      error: result.error?.message, executionId: result.executionId, calls,
      physicalJobs: manager.getAllTasks().filter(task => task.type === 'environment_command').length,
      remainingReplies: replies.length }))
  })
  process.exit(0)
}

test('an edited template resumes the saved Environment graph without replaying its action', async () => {
  await withUserContext(user, async () => {
    const { loadGraphForMode, clearGraphCache } = await import('../graph-streaming.js')
    const { executionDefinition, resolveExecutionGraph } = await import('./graph-contract.js')
    const { getNode, materializeNodeProperties } = await import('../nodes/index.js')
    const loaded = await loadGraphForMode('environment', username)
    const original = fs.readFileSync(loaded.source, 'utf8')
    const edited = structuredClone(loaded.graph)
    edited.description = 'Rearranged in the visual editor'
    edited.last_modified = new Date().toISOString()
    for (const node of edited.nodes) {
      const definition = getNode(node.data.nodeType)!
      node.position = { x: node.position.x + 300, y: node.position.y + 200 }
      node.type = 'expandedNode'
      node.width = 360
      node.height = 200
      node.data.label = `Display: ${node.data.label}`
      node.data.comment = 'An editor annotation, not an instruction'
      node.data.properties = materializeNodeProperties(definition, node.data.properties)
      node.data.muted = node.data.muted ?? false
      node.data.activation = { mode: definition.execution.activation,
        requiredInputs: definition.execution.requiredInputs, ...node.data.activation }
    }
    for (const edge of edited.edges) {
      Object.assign(edge, { type: 'flowEdge', animated: true })
      edge.data = { kind: 'data', loop: false, ...edge.data, comment: 'Display annotation' }
    }
    Object.assign(edited, { viewport: { x: 100, y: 200, zoom: 0.75 } })
    const definition = executionDefinition(loaded.graph)
    assert.deepEqual(executionDefinition(edited), definition,
      'Layout and materialized defaults must have the same executable identity')
    const current = freshObservation('editor-save')
    recordEnvironmentObservation(current)
    setEnvironmentBridgeEnabled(true)
    const unsubscribe = connectAdapter(current.sessionId!)
    try {
      replies.push(oneShotRoute, presetChoice())
      const started = await run({ graph: loaded.graph, context: context(current) })
      assert.equal(started.status, 'waiting', started.error?.stack)
      const executionId = started.executionId!
      completeAction(current, 'requestMotion', 'editor-save-after')
      const store = openExecutionStore(username)
      try {
        edited.nodes.find(node => node.id === 'fast-one-shot')!.data.properties.maxTokens++
        fs.writeFileSync(loaded.source, JSON.stringify(edited))
        assert.notEqual(executionDefinition(edited).graphHash, definition.graphHash)
        assert.deepEqual(resolveExecutionGraph(store, executionId).definition, definition)
        for (const change of ['property', 'activation', 'edge', 'scheduler', 'output', 'muted']) {
          const changed = structuredClone(edited)
          if (change === 'property') changed.nodes.find(node => node.id === 'fast-one-shot')!.data.properties.maxTokens++
          if (change === 'activation') changed.nodes[0].data.activation!.when = [{ nodeId: 'fast-one-shot', output: 'response', truthy: true }]
          if (change === 'edge') changed.edges.find(edge => edge.data?.kind !== 'control')!.data!.kind = 'control'
          if (change === 'scheduler') changed.scheduler.maxLoopIterations++
          if (change === 'output') changed.nodes[0].data.schema = { isOutputNode: true }
          if (change === 'muted') changed.nodes[0].data.muted = true
          assert.throws(() => store.assertDefinition(executionId, executionDefinition(changed)), /does not match/, change)
        }
        const beforeResumeCalls = calls.length
        const resumed = await run({ graph: edited, context: context(current), executionId })
        assert.equal(resumed.status, 'completed', resumed.error?.stack)
        assert.equal(calls.length, beforeResumeCalls, 'Resuming the completed 1-shot action needs no extra model call')
        assert.equal(store.task(executionId)?.decision.objectiveComplete, true)
        assert.equal(takeAdapterActions(current.sessionId!, 10).length, 0, 'The earlier action is not replayed')
        assert.equal(replies.length, 0)
      } finally { store.close() }
    } finally { fs.writeFileSync(loaded.source, original); clearGraphCache(); unsubscribe() }
  })
})

test('Active Operator assesses activation with one LLM call, dispatches autonomous Environment Mode, and resumes across process restart', async () => {
  await withUserContext(user, async () => {
    const current = freshObservation('controller-restart')
    recordEnvironmentObservation(current)
    setEnvironmentBridgeEnabled(true)
    const unsubscribe = connectAdapter(current.sessionId!)
    try {
      const beforeControllerCalls = calls.length
      const assessed = await run({
        graph: graph('robot-autonomy-controller'),
        context: {
          ...controllerContext(current),
          robotOperatorContext: {
            ...controllerContext(current).robotOperatorContext,
            salienceProposal: {
              policyId: 'subconscious_core_v1',
              action: 'propose_switch',
              continueScore: 5,
              stayAvailableScore: 15,
              selectedOperationId: 'robot-autonomy-executor',
              operationScores: { 'robot-autonomy-executor': 100 },
              reason: 'Inspect the room autonomously.',
              instruction: 'Capture a photo to check the scene.',
            },
          },
        },
      })
      assert.equal(assessed.status, 'completed', assessed.error?.stack)
      assert.equal(calls.length, beforeControllerCalls, 'Active Operator Salience Governor makes zero LLM calls')

      const dispatched = manager.getAllTasks().find(task =>
        task.handler === 'environment.observation'
        && task.durable?.executionId === assessed.executionId)
      assert.ok(dispatched, 'Active Operator dispatches independent environment.observation Coordinator work')
      assert.equal(dispatched.correlationId, assessed.executionId)
      assert.equal(dispatched.source, 'autonomy')
      assert.equal(dispatched.durable?.scope, 'independent')
      assert.equal(dispatched.input.graph, 'environment')
      assert.equal(dispatched.input.plannerDecision?.instruction, 'Capture a photo to check the scene.')
      assert.ok(dispatched.input.robotOperatorContext?.plannerDecision)

      assert.ok(manager.claim(dispatched.id))
      const beforeEnvCalls = calls.length
      replies.push(toolReply([{ id: 'auto_cap_1', name: 'sense_environment', args: { capture_photo: true } }]))
      const started = await withGraphWork(
        dispatched,
        id => manager.attachExecution(dispatched.id, id),
        () => runDurableGraph({
          graph: graph(String(dispatched.input.graph ?? 'environment')),
          context: {
            ...context(current),
            userMessage: '',
            autonomy: true,
            plannerDecision: dispatched.input.plannerDecision,
            environmentObservation: dispatched.input.observation ?? current,
            environmentObservationCurrent: dispatched.input.observationCurrent === true,
            robotOperatorContext: dispatched.input.robotOperatorContext,
          },
        }),
        async input => manager.enqueue(input),
      )
      manager.complete(dispatched.id, started.status !== 'failed', { executionId: started.executionId, status: started.status })
      assert.equal(started.status, 'waiting', started.error?.stack)
      assert.notEqual(started.executionId, assessed.executionId, 'Dispatched autonomous execution owns an independent execution ID')
      assert.equal(started.nodes.get('fast-triage')?.status, 'skipped')
      assert.equal(calls.length, beforeEnvCalls + 1, 'Autonomous Environment Mode skips fast-triage and calls reasoning-model directly')
      const executionId = started.executionId!
      const { action } = completeAction(current, 'captureImage', 'controller-restart-after')
      assert.equal(action.executionId, executionId)

      const requestPath = path.join(root, 'process-restart-request.json')
      const outputPath = path.join(root, 'process-restart-result.json')
      fs.writeFileSync(requestPath, JSON.stringify({
        root,
        graphName: 'environment',
        executionId,
        replies: [toolReply([{ id: 'auto_done_1', name: 'complete_or_park_objective', args: { status: 'completed', summary: 'Scene checked autonomously.', evidence_frame_id: 'controller-restart-after' } }])],
        output: outputPath,
      }))
      const child = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--import', 'tsx', fileURLToPath(import.meta.url)], {
        cwd: repo, env: { ...process.env, METAHUMAN_WORKFLOW_TEST_RESUME: requestPath },
        encoding: 'utf8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024,
      })
      fs.writeFileSync(path.join(root, 'process-restart.log'), `${child.stdout ?? ''}\n${child.stderr ?? ''}`)
      assert.equal(child.status, 0, `${child.error?.message ?? ''}\n${child.stderr}`)
      const resumed = JSON.parse(fs.readFileSync(outputPath, 'utf8'))
      assert.equal(resumed.status, 'completed', resumed.error)
      assert.equal(resumed.executionId, executionId)
      assert.equal(resumed.calls.length, 1, 'Only the next reasoning-loop turn runs after restart')
      assert.equal(resumed.physicalJobs, 0, 'The completed capture must not be admitted again')
      assert.equal(resumed.remainingReplies, 0)
      assertParticipatingGraphs(executionId, ['environment'])
      assert.equal(takeAdapterActions(current.sessionId!, 10).length, 0)
      assert.equal(replies.length, 0)
    } finally { unsubscribe() }
  })
})

test('saved workflow exposes a current model-router provider error without dispatch or fabricated success', async () => {
  await withUserContext(user, async () => {
    const current = freshObservation('provider-error')
    recordEnvironmentObservation(current)
    const failure = new Error('Controlled action-selector transport failure')
    const beforeCalls = calls.length
    replies.push(oneShotRoute, failure)
    const result = await run({ graph: graph('environment'), context: context(current) })
    assert.equal(result.status, 'failed')
    assert.match(result.error?.message ?? '', /Controlled action-selector transport failure/)
    assert.equal(result.nodes.get('fast-one-shot')?.status, 'failed')
    const store = openExecutionStore(username)
    try { assert.equal(store.get(result.executionId!).status, 'failed') } finally { store.close() }
    assert.equal(calls.length, beforeCalls + 2)
    assert.equal(dispatchEnvironmentActions(current.sessionId!, 10).length, 0)
    assert.equal(replies.length, 0)
  })
})

test('a retryable saved workflow resumes the failed model node through the Coordinator attempt contract without rerunning triage', async () => {
  await withUserContext(user, async () => {
    const workflow = graph('environment')
    const beforeCalls = calls.length
    const work = manager.enqueue({ type: 'generic', handler: 'graph.resume', source: 'user', username,
      maxAttempts: 2, input: { requestId: randomUUID() } })
    const invoke = () => withGraphWork(work, id => manager.attachExecution(work.id, id),
      () => runDurableGraph({ graph: workflow, context: { ...context(), userMessage: 'How are you?' } }),
      async input => manager.enqueue(input))
    assert.ok(manager.claim(work.id))
    replies.push(simpleChatRoute, new Error('Temporary controlled transport failure'))
    const first = await invoke()
    assert.equal(first.status, 'failed')
    assert.equal(first.nodes.get('fast-triage')?.status, 'completed')
    assert.equal(first.nodes.get('reasoning-model')?.status, 'failed')
    let store = openExecutionStore(username)
    try {
      assert.equal(store.get(first.executionId!).status, 'waiting')
      assert.equal(store.get(first.executionId!).waitingReason, 'attempt_failed')
    } finally { store.close() }
    assert.equal(manager.requeue(work, { code: 'fixture_transport', message: 'Temporary controlled transport failure', retryable: true }), true)
    assert.equal(work.attempt, 1)
    assert.ok(manager.claim(work.id))
    replies.push('I am here with you.')
    const retried = await invoke()
    manager.complete(work.id, retried.status === 'completed', { executionId: retried.executionId })
    assert.equal(retried.status, 'completed', retried.error?.stack)
    assert.equal(retried.executionId, first.executionId)
    assert.equal(calls.length, beforeCalls + 3, 'A successful fast-triage decision must not rerun when only reasoning-model failed')
    store = openExecutionStore(username)
    try { assert.equal(store.get(first.executionId!).status, 'completed') } finally { store.close() }
    assert.equal(replies.length, 0)
  })
})

test('the same saved workflow follows a different profile-configured provider through the current model router', async () => {
  await withUserContext(user, async () => {
    const beforeCalls = calls.length
    configureProvider('openai', 'fixture-alternate-model')
    try {
      replies.push(simpleChatRoute, 'I am here with you.')
      const result = await run({ graph: graph('environment'), context: { ...context(), userMessage: 'How are you?' } })
      assert.equal(result.status, 'completed', result.error?.stack)
      assert.equal(calls.length, beforeCalls + 2)
      assert.ok(calls.slice(beforeCalls).every(call => call.provider === 'openai' && call.options.model === 'fixture-alternate-model'))
      assert.equal(result.nodes.get('fast-one-shot')?.status, 'skipped')
      assert.equal(replies.length, 0)
    } finally { configureProvider() }
  })
})

test('unified body_event enters Environment Mode directly without fast-triage and receives attributed conversation history', async () => {
  await withUserContext(user, async () => {
    const { writeBufferEntry } = await import('../conversation-buffer.js')
    const stopEntry = { role: 'user' as const, content: 'please stop', timestamp: Date.now(),
      meta: { sessionId: 'body-after-stop', executionId: 'stop-execution' } }
    await writeBufferEntry(username, 'conversation', stopEntry)
    const current = freshObservation('body-after-stop')
    current.state = { ...current.state, bodyEvent: { name: 'body_event', event_id: 'after-stop',
      data: { kind: 'rapid_movement', rotation_dps: 191.665 } } }
    recordEnvironmentObservation(current)
    const before = calls.length
    replies.push(toolReply([{ id: 'be_done', name: 'complete_or_park_objective', args: { status: 'completed', summary: 'No action needed after recent stop.' } }]))
    const result = await run({ graph: graph('environment'), context: { ...context(current), userMessage: '', bodyEvent: current.state.bodyEvent } })
    assert.equal(result.status, 'completed', result.error?.stack)
    assert.equal(calls.length, before + 1, 'body_event skips fast-triage and goes straight to reasoning-model')
    assert.equal(result.nodes.get('fast-triage')?.status, 'skipped')
    const sent = JSON.stringify(calls[before].messages)
    assert.ok(sent.includes('rapid_movement'))
    assert.ok(sent.includes('please stop'))
  })
})

test('speech chunks admit during a live parent writer and replay without duplicate playback', async () => {
  await withUserContext(user, async () => {
    const current = freshObservation('speech-writer')
    current.state = { ...current.state, body: { ...(current.state?.body as object), speakerReady: true } }
    recordEnvironmentObservation(current)
    setEnvironmentBridgeEnabled(true)
    const unsubscribe = connectAdapter(current.sessionId!)
    robotSpeechEnabled = true
    const { KokoroService } = await import('../tts/providers/kokoro-service.js')
    fs.writeFileSync(profile.voiceConfig, JSON.stringify({ tts: { provider: 'kokoro', kokoro: { voice: 'af_heart', langCode: 'a', speed: 1 } }, cache: { enabled: false, directory: path.join(root, 'voice-cache') } }))
    const audio = Buffer.alloc(44 + 480)
    audio.write('RIFF'); audio.writeUInt32LE(audio.length - 8, 4)
    audio.write('WAVEfmt ', 8); audio.writeUInt32LE(16, 16)
    audio.writeUInt16LE(1, 20); audio.writeUInt16LE(1, 22)
    audio.writeUInt32LE(24000, 24); audio.writeUInt32LE(48000, 28)
    audio.writeUInt16LE(2, 32); audio.writeUInt16LE(16, 34)
    audio.write('data', 36); audio.writeUInt32LE(480, 40)
    const synthesis = mock.method(KokoroService.prototype, 'synthesizeStream', async function* () {
      yield { index: 0, total: 2, audio, text: 'first', isFinal: false, synthesisMs: 0, cacheHit: false }
      assert.equal(takeAdapterActions(current.sessionId!).length, 1)
      yield { index: 1, total: 2, audio, text: 'second', isFinal: true, synthesisMs: 0, cacheHit: false }
    })
    const store = openExecutionStore(username)
    let parentLease: ReturnType<typeof store.claim> | undefined
    let executionId: string | undefined
    try {
      const started = await run({ graph: graph('environment-conversation'), context: {
        ...context(current), environmentConversationResponse: 'A model-authored greeting.',
      } })
      assert.equal(started.status, 'waiting', started.error?.stack)
      executionId = started.executionId!
      const speechEffect = store.dispatches(executionId).find(effect => (effect.payload as any).handler === 'tts.robot-speech')!
      const task = manager.getTask(speechEffect.workItemId!)!
      assert.ok(manager.claim(task.id))
      parentLease = store.claim(executionId, store.get(executionId).definition)
      const parentHead = store.db.prepare("SELECT checkpoint_id FROM execution_heads WHERE execution_id=? AND namespace=''").get(executionId)
      const render = () => withGraphWork(task, id => manager.attachExecution(task.id, id),
        () => voice.runRobotSpeechWork(task.input as any, username, new AbortController().signal),
        async input => manager.enqueue(input))
      const rendered = await render()
      assert.equal(rendered.actionIds.length, 2)
      assert.equal(new Set(rendered.actionIds).size, 2)
      store.assertLease(parentLease)
      assert.equal(store.dispatches(executionId).filter(effect => effect.actionId).length, 2)
      const finalChunk = takeAdapterActions(current.sessionId!)
      assert.equal(finalChunk.length, 0, 'The speaker channel owns one chunk at a time')
      for (const actionId of rendered.actionIds) {
        dispatchEnvironmentActions(current.sessionId!, 10)
        recordEnvironmentActionResult({ id: randomUUID(), actionId, type: 'accepted', message: 'Fixture speech accepted', timestamp: new Date().toISOString() })
        recordEnvironmentActionResult({ id: randomUUID(), actionId, type: 'completed', message: 'Fixture speech completed', timestamp: new Date().toISOString() })
        takeAdapterActions(current.sessionId!)
      }
      synthesis.mock.restore()
      const replaySynthesis = mock.method(KokoroService.prototype, 'synthesizeStream', async function* () {
        for (let index = 0; index < 2; index++) yield { index, total: 2, audio, text: 'replay', isFinal: index === 1, synthesisMs: 0, cacheHit: false }
      })
      try {
        assert.deepEqual(await render(), rendered)
        assert.deepEqual(store.db.prepare("SELECT checkpoint_id FROM execution_heads WHERE execution_id=? AND namespace=''").get(executionId), parentHead)
        store.cancel(executionId, { eventId: 'explicit-speech-cancellation', kind: 'user_cancelled', payload: {} })
        await assert.rejects(render, /Execution cancelled/)
      } finally { replaySynthesis.mock.restore() }
      assert.equal(store.dispatches(executionId).filter(effect => effect.actionId).length, 2)
      assert.equal(takeAdapterActions(current.sessionId!).length, 0, 'A rendering replay does not replay physical speech')
      manager.complete(task.id, true, rendered)
      await deliverDurableWorkReceipt(manager.getTask(task.id)!, manager, store)
      assert.equal(voice.robotSpeechDeliveryProgress({ route: 'robot', deliveryId: speechEffect.effectId }, store.events(executionId)).status, 'completed')
      assert.ok(store.events(executionId).some(event => event.actionId === rendered.actionIds[0] && event.kind === 'physical_result'))
      store.assertLease(parentLease)
    } finally {
      synthesis.mock.restore()
      if (parentLease) store.release(parentLease)
      if (executionId) store.cancel(executionId, { eventId: 'speech-writer-cleanup', kind: 'user_cancelled', payload: {} })
      store.close()
      robotSpeechEnabled = false
      takeAdapterActions(current.sessionId!)
      unsubscribe()
    }
  })
})

test('admitted root and child graphs retain exact prompts while fresh invocations use the edited template', async () => {
  await withUserContext(user, async () => {
    const { executionDefinition, resolveExecutionGraph } = await import('./graph-contract.js')
    const { executeGraph } = await import('../graph-executor.js')
    const { defineNode, nodeExecutors, nodeRegistry } = await import('../nodes/index.js')
    const parseNode = defineNode({
      id: 'test_workflow_json_parse',
      name: 'Test JSON Parse',
      category: 'utility',
      description: 'Test-only JSON parser for immutable prompt test',
      inputs: [{ name: 'text', type: 'string' }],
      outputs: [{ name: 'data', type: 'any' }],
      async execute(inputs) { return { data: JSON.parse(String(inputs.text)) } },
    })
    nodeRegistry.set(parseNode.id, parseNode)
    nodeExecutors.set(parseNode.id, parseNode.execute)
    const oldPrompt = 'Original fixture prompt'
    const newPrompt = 'Edited fixture prompt'
    const makeGraph = (prompt: string) => validateSvelteFlowGraph({
      version: '1.0', format: 'svelte-flow', name: 'immutable-prompt-fixture',
      scheduler: { version: 1, activation: 'demand', skippedState: 'explicit', sideEffectOrder: 'serial-topological', maxLoopIterations: 5 },
      nodes: [
        { id: 'input', type: 'genericNode', position: { x: 0, y: 0 }, data: { nodeType: 'text_input', label: 'Input', properties: { message: JSON.stringify([{ role: 'user', content: prompt }]) } } },
        { id: 'parse', type: 'genericNode', position: { x: 100, y: 0 }, data: { nodeType: parseNode.id, label: 'Parse', properties: {} } },
        { id: 'llm', type: 'genericNode', position: { x: 200, y: 0 }, data: { nodeType: 'model_router', label: 'LLM', properties: { role: 'persona' } } },
      ],
      edges: [
        { id: 'a', source: 'input', target: 'parse', sourceHandle: 'text', targetHandle: 'text' },
        { id: 'b', source: 'parse', target: 'llm', sourceHandle: 'data', targetHandle: 'messages' },
      ],
    })
    const original = makeGraph(oldPrompt)
    const edited = makeGraph(newPrompt)
    const store = openExecutionStore(username)
    const source = path.join(root, 'template-fixture.json')
    fs.writeFileSync(source, JSON.stringify(edited))
    const definition = executionDefinition(original)
    const rootRecord = store.enter(username, definition, randomUUID(), { graph: original, graphSource: source, context: { username } })
    try {
      assert.deepEqual(resolveExecutionGraph(store, rootRecord.executionId).graph, original)
      const lease = store.claim(rootRecord.executionId, definition)
      store.pinGraph(lease, 'child:existing', definition, original)
      const start = calls.length
      replies.push('Old answer')
      const result = await executeGraph(edited, { username }, undefined, undefined, { store, lease, invocationId: 'child:existing', checkpointNamespace: 'child:existing', externalChild: true })
      assert.equal(result.status, 'completed', result.error?.stack)
      assert.equal(calls.at(-1)!.messages[0].content, oldPrompt)
      const repeated = await executeGraph(edited, { username }, undefined, undefined, { store, lease, invocationId: 'child:existing', checkpointNamespace: 'child:existing', externalChild: true, resume: true })
      assert.equal(repeated.status, 'completed', repeated.error?.stack)
      assert.equal(calls.length, start + 1, 'Completed child inference is not replayed')
      replies.push('New answer')
      const fresh = await executeGraph(edited, { username }, undefined, undefined, { store, lease, invocationId: 'child:fresh', checkpointNamespace: 'child:fresh', externalChild: true })
      assert.equal(fresh.status, 'completed', fresh.error?.stack)
      assert.equal(calls.at(-1)!.messages[0].content, newPrompt)
      assert.deepEqual(store.graphSnapshot(rootRecord.executionId, 'child:existing'), original)
      assert.deepEqual(store.graphSnapshot(rootRecord.executionId, 'child:fresh'), edited)
      store.pinGraph(lease, 'child:legacy', definition)
      await assert.rejects(executeGraph(edited, { username }, undefined, undefined, { store, lease, invocationId: 'child:legacy' }), /does not match/)
      assert.equal(store.graphSnapshot(rootRecord.executionId, 'child:legacy'), null)
      store.release(lease)
      replies.push('Original root answer')
      const resumedRoot = await run({ graph: edited, context: { username }, executionId: rootRecord.executionId })
      assert.equal(resumedRoot.status, 'completed', resumedRoot.error?.stack)
      assert.equal(calls.at(-1)!.messages[0].content, oldPrompt)
      const beforeReplay = calls.length
      await run({ graph: edited, context: { username }, executionId: rootRecord.executionId })
      assert.equal(calls.length, beforeReplay)
      for (const field of ['runtimeVersion', 'checkpointSchemaVersion', 'nodeVersions'] as const) {
        const incompatible = structuredClone(definition)
        if (field === 'runtimeVersion') incompatible.runtimeVersion = 'old-executable'
        if (field === 'checkpointSchemaVersion') incompatible.checkpointSchemaVersion++
        if (field === 'nodeVersions') incompatible.nodeVersions.text_input = 'old-node'
        const stale = store.enter(username, incompatible, randomUUID(), { graph: original, context: { username } })
        assert.throws(() => resolveExecutionGraph(store, stale.executionId), /does not match/)
      }
      replies.push('Fresh root answer')
      const freshRoot = await run({ graph: edited, context: { username } })
      assert.equal(freshRoot.status, 'completed', freshRoot.error?.stack)
      assert.equal(calls.at(-1)!.messages[0].content, newPrompt)
      const requestId = randomUUID()
      replies.push('Idempotent root answer')
      const admitted = await runDurableGraph({ graph: original, context: { username, requestId } })
      assert.equal(admitted.status, 'completed', admitted.error?.stack)
      const beforeRetry = calls.length
      const retried = await runDurableGraph({ graph: edited, context: { username, requestId } })
      assert.equal(retried.executionId, admitted.executionId)
      assert.equal(retried.status, 'completed', retried.error?.stack)
      assert.equal(calls.length, beforeRetry, 'An admission retry retains its saved graph without repeating inference')
      assert.equal(replies.length, 0)
    } finally {
      nodeRegistry.delete(parseNode.id)
      nodeExecutors.delete(parseNode.id)
      store.close()
    }
  })
})

test('current execution context exposes live peers without enumerating historical executions', async (t) => {
  await withUserContext(user, async () => {
    const { ExecutionStore } = await import('./store.js')
    const { executionDefinition } = await import('./graph-contract.js')
    const { defineNode, nodeExecutors, nodeRegistry } = await import('../nodes/index.js')
    const peerReaderNode = defineNode({
      id: 'test_workflow_active_executions',
      name: 'Test Active Executions',
      category: 'context',
      description: 'Test-only node reading activeExecutions from graphExecution',
      inputs: [],
      outputs: [{ name: 'activeExecutions', type: 'array' }],
      async execute(_inputs, context) {
        return { activeExecutions: context.graphExecution?.activeExecutions() ?? [] }
      },
    })
    nodeRegistry.set(peerReaderNode.id, peerReaderNode)
    nodeExecutors.set(peerReaderNode.id, peerReaderNode.execute)
    const savedGraph = { ...graph('environment'), name: 'Current execution context fixture',
      nodes: [{ id: 'current', type: 'contextNode', position: { x: 0, y: 0 },
        data: { label: 'Current Execution', nodeType: peerReaderNode.id, properties: {} } }],
      edges: [], scheduler: { ...graph('environment').scheduler, eventInputNodeId: undefined } }
    const definition = executionDefinition(savedGraph)
    const store = openExecutionStore(username)
    const admitted: string[] = []
    try {
      for (const state of ['waiting', 'completed'] as const) {
        const record = store.enter(username, definition, randomUUID(), {
          graph: savedGraph, context: { username, userId: user.userId, environment: 'server', userMessage: `Original ${state} instruction` },
        })
        admitted.push(record.executionId)
        const lease = store.claim(record.executionId, definition)
        store.settle(lease, state, state === 'waiting' ? 'user_input' : undefined)
        store.release(lease)
      }
      t.mock.method(ExecutionStore.prototype, 'list', () => { throw new Error('Current context must not enumerate historical executions') })
      const result = await runDurableGraph({ graph: savedGraph, context: {
        username, userId: user.userId, environment: 'server', requestId: randomUUID(),
      } })
      assert.equal(result.status, 'completed', result.error?.stack)
      const peers = result.nodes.get('current')!.outputs!.activeExecutions
      assert.equal(peers.some((entry: any) => entry.executionId === admitted[1]), false)
      assert.equal(peers.some((entry: any) => entry.executionId === result.executionId), false)
      const waiting = peers.find((entry: any) => entry.executionId === admitted[0])
      assert.equal(waiting.status, 'waiting')
      assert.equal(waiting.waitingReason, 'user_input')
      assert.equal(waiting.instruction, 'Original waiting instruction')
    } finally {
      nodeRegistry.delete(peerReaderNode.id)
      nodeExecutors.delete(peerReaderNode.id)
      for (const id of admitted) store.cancel(id, { eventId: randomUUID(), kind: 'user_cancelled', payload: { reason: 'Fixture cleanup' } })
      store.close()
    }
  })
})
