import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test, { after } from 'node:test'
import { randomUUID } from 'node:crypto'

const repo = path.resolve(import.meta.dirname, '../../../../..')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-autonomy-intention-'))
process.env.METAHUMAN_ROOT = root
fs.mkdirSync(path.join(root, 'logs/run/queue'), { recursive: true })
fs.writeFileSync(path.join(root, 'logs/run/queue/service-token'), 'fixture-service-token\n', { mode: 0o600 })
globalThis.fetch = async (url) => {
  assert.match(String(url), /unified-queue|work-coordinator\/enqueue/)
  return new Response(JSON.stringify({ task: { id: 'fixture-index' } }), {
    status: 200, headers: { 'content-type': 'application/json' },
  })
}
const { eventBus } = await import('../../infrastructure/event-bus/client.js')
eventBus.disconnect()
const { setAuditEnabled } = await import('../../system/audit.js')
setAuditEnabled(false)
const { withUserContext } = await import('../../storage/context.js')
const { loadBufferForUser } = await import('../../buffers/conversation-buffer.js')
const { runDurableGraph } = await import('../../durable-execution/runtime.js')
const { validateSvelteFlowGraph } = await import('../../graph/cognitive-graph-schema.js')
const { getProfilePaths } = await import('../../storage/path-builder.js')
const { defineNode, nodeExecutors, nodeRegistry } = await import('../index.js')

const testAutonomyJsonParser = defineNode({
  id: 'test_autonomy_json_parser',
  name: 'Test JSON Parser',
  category: 'utility',
  description: 'Test-only JSON parser for autonomy intention fixtures',
  inputs: [{ name: 'text', type: 'string' }],
  outputs: [{ name: 'data', type: 'any' }],
  async execute(inputs) { return { data: JSON.parse(String(inputs.text)) } },
})
nodeRegistry.set(testAutonomyJsonParser.id, testAutonomyJsonParser)
nodeExecutors.set(testAutonomyJsonParser.id, testAutonomyJsonParser.execute)

const observedAt = '2026-10-15T17:22:00.000Z'
const decision = {
  instruction: 'Inspect the desk from the doorway.',
  reason: 'The latest observation does not resolve the object on the desk.',
}
const observation = {
  environmentId: 'fixture',
  adapter: 'fixture',
  sessionId: 'fixture-body',
  timestamp: observedAt,
  capabilities: { actions: ['move', 'requestMotion'], movement: true },
  state: { body: { authenticated: true, robotId: 'p4' }, gateway: { robots: { p4: { connection_state: 'online' } } } },
}

function controllerDispatchGraph(selected: boolean) {
  const source = JSON.parse(fs.readFileSync(path.join(repo, 'etc/cognitive-graphs/robot-autonomy-controller-mode.json'), 'utf8'))
  const keep = new Set(['activation-dispatch', 'autonomy-system-output'])
  const graph = {
    ...source,
    nodes: source.nodes.filter((node: any) => keep.has(node.id)),
    edges: source.edges.filter((edge: any) => keep.has(edge.source) && keep.has(edge.target)),
    scheduler: { ...source.scheduler, eventInputNodeId: undefined },
  }
  const assessment = selected
    ? {
        executionId: 'fixture-assessment',
        assessedAt: observedAt,
        mode: 'full',
        assessmentReason: 'Evaluating room desk.',
        updates: [{ operationId: 'robot-autonomy-executor', activation: 85, reason: decision.reason, instruction: decision.instruction, target: null }],
        selected: [{ operationId: 'robot-autonomy-executor', activation: 85, reason: decision.reason, instruction: decision.instruction, target: null }],
      }
    : null
  const availableTasks = [
    { id: 'robot-autonomy-executor', name: 'Robot Autonomy Executor', kind: 'environment-executor', handler: 'environment.observation', taskType: 'generic', priority: 'normal', tags: [] },
  ]
  for (const [field, value] of Object.entries({
    assessment,
    availableTasks,
    observation,
    robotObserver: { cycleId: 'cycle-controller', step: 1, requestedBy: 'robot-autonomy-controller', triggerSource: 'autonomy', graph: 'robot-autonomy-controller' },
  })) {
    graph.nodes.push(
      { id: field, type: 'genericNode', position: { x: 0, y: 0 }, data: { nodeType: 'text_input', properties: { message: JSON.stringify(value) } } },
      { id: `${field}-json`, type: 'genericNode', position: { x: 0, y: 0 }, data: { nodeType: 'test_autonomy_json_parser', properties: {} } },
    )
    graph.edges.push(
      { id: `${field}-parse`, source: field, sourceHandle: 'text', target: `${field}-json`, targetHandle: 'text' },
      { id: `${field}-dispatch`, source: `${field}-json`, sourceHandle: 'data', target: 'activation-dispatch', targetHandle: field },
    )
  }
  return validateSvelteFlowGraph(graph)
}

after(() => {
  nodeRegistry.delete(testAutonomyJsonParser.id)
  nodeExecutors.delete(testAutonomyJsonParser.id)
  eventBus.disconnect()
  fs.rmSync(root, { recursive: true, force: true })
})

test('robot-autonomy-controller records dispatches exclusively in system buffer without polluting inner buffer or episodic memory', async () => {
  const username = 'robot-autonomy-controller'
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  fs.copyFileSync(path.join(repo, 'etc/agents.json'), path.join(root, 'etc/agents.json'))
  fs.writeFileSync(path.join(root, 'etc/active-operator.json'), JSON.stringify({ autonomyMode: 'full' }))
  fs.mkdirSync(path.join(root, 'logs/run'), { recursive: true })
  fs.writeFileSync(path.join(root, 'logs/run/environment-bridge-state.json'), JSON.stringify({
    enabled: true,
    updatedAt: observedAt,
    feedback: [],
    sessions: {
      [observation.sessionId]: {
        sessionId: observation.sessionId,
        environmentId: 'fixture',
        adapter: 'fixture',
        status: 'connected',
        firstSeenAt: observedAt,
        lastSeenAt: observedAt,
        latestObservation: observation,
      },
    },
  }))
  await withUserContext({ userId: username, username, role: 'owner' }, async () => {
    fs.mkdirSync(getProfilePaths(username).etc, { recursive: true })
    const graph = controllerDispatchGraph(true)
    const context = {
      username,
      userId: username,
      cognitiveMode: 'environment' as const,
      environment: 'server' as const,
      operatorMode: 'full',
      recordPersonaMemory: true,
    }
    const result = await runDurableGraph({ graph, context: { ...context, requestId: randomUUID() } })
    assert.equal(result.status, 'completed', result.error?.stack)
    const systemMessages = loadBufferForUser(username, 'system').messages
    assert.equal(systemMessages.length, 1)
    const entry = systemMessages[0]
    assert.match(entry.content, new RegExp(decision.instruction))
    assert.match(entry.content, new RegExp(decision.reason))
    assert.equal(entry.role, 'system')
    assert.equal(entry.meta?.source, 'robot-autonomy-controller')
    assert.equal(entry.meta?.type, 'autonomy_dispatch')
    assert.ok(entry.meta?.tags?.includes('autonomy-dispatch'))
    assert.equal(loadBufferForUser(username, 'inner').messages.length, 0, 'Operational dispatches must never enter inner buffer')
    assert.equal(loadBufferForUser(username, 'conversation').messages.length, 0, 'No public response or TTS is introduced')

    const replay = await runDurableGraph({ graph, context, executionId: result.executionId })
    assert.equal(replay.status, 'completed', replay.error?.stack)
    assert.equal(loadBufferForUser(username, 'system').messages.length, 1, 'A saved execution does not publish its dispatch again')
  })
})

test('an empty controller dispatch produces neither a system entry nor an inner entry', async () => {
  const username = 'empty-handoff'
  fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
  fs.copyFileSync(path.join(repo, 'etc/agents.json'), path.join(root, 'etc/agents.json'))
  fs.writeFileSync(path.join(root, 'etc/active-operator.json'), JSON.stringify({ autonomyMode: 'full' }))
  await withUserContext({ userId: username, username, role: 'owner' }, async () => {
    const result = await runDurableGraph({
      graph: controllerDispatchGraph(false),
      context: { username, userId: username, environment: 'server', recordPersonaMemory: true, requestId: randomUUID() },
    })
    assert.equal(result.status, 'completed', result.error?.stack)
    assert.equal(result.nodes.get('autonomy-system-output')?.outputs?.savedCount ?? 0, 0)
    assert.equal(loadBufferForUser(username, 'system').messages.length, 0)
    assert.equal(loadBufferForUser(username, 'inner').messages.length, 0)
  })
})

test('live controller writes dispatches only to system buffer while autonomous environment.observation coordinator handlers persist spoken observations to Persona Memory', async () => {
  const { createUser } = await import('../../auth/users.js')
  const { UnifiedQueueManager } = await import('../../queue/unified-queue-manager.js')
  const { ExecutionEngine } = await import('../../queue/execution-engine.js')
  const { registerDomainWorkHandlers } = await import('../../coordinator/register-domain-handlers.js')
  registerDomainWorkHandlers()

  const user = createUser('autonomy-mem-owner', 'fixture-pass', 'owner')
  fs.mkdirSync(path.join(root, 'etc/cognitive-graphs'), { recursive: true })
  fs.copyFileSync(path.join(repo, 'etc/agents.json'), path.join(root, 'etc/agents.json'))
  fs.writeFileSync(path.join(root, 'etc/active-operator.json'), JSON.stringify({ autonomyMode: 'full' }))
  fs.writeFileSync(path.join(root, 'etc/robot-operator.json'), JSON.stringify({
    enabled: true,
    environmentGraph: 'fixture-env-mem',
  }))
  fs.writeFileSync(
    path.join(root, 'etc/cognitive-graphs/robot-autonomy-controller-mode.json'),
    JSON.stringify(controllerDispatchGraph(true)),
  )

  const envSource = JSON.parse(fs.readFileSync(path.join(repo, 'etc/cognitive-graphs/environment-conversation-mode.json'), 'utf8'))
  const envKeep = new Set(['conversation-buffer', 'memory-capture'])
  const envMemGraph = validateSvelteFlowGraph({
    ...envSource,
    name: 'Fixture Autonomous Environment Memory',
    nodes: [
      {
        id: 'reply-text',
        type: 'genericNode',
        position: { x: 0, y: 0 },
        data: {
          nodeType: 'text_input',
          properties: { message: 'I explored every direction around me and noticed the workbench!' },
        },
      },
      ...envSource.nodes.filter((node: any) => envKeep.has(node.id)),
    ],
    edges: [
      { id: 'e-reply', source: 'reply-text', sourceHandle: 'text', target: 'conversation-buffer', targetHandle: 'response' },
      ...envSource.edges.filter((edge: any) => envKeep.has(edge.source) && envKeep.has(edge.target)),
    ],
  })
  fs.writeFileSync(
    path.join(root, 'etc/cognitive-graphs/fixture-env-mem-mode.json'),
    JSON.stringify(envMemGraph),
  )

  const manager = new UnifiedQueueManager()
  const engine = new ExecutionEngine({}, manager)
  try {
    // 1. `workflow.robot-autonomy-controller` persists controller intention to Persona Memory (`allowMemoryWrites: true`)
    const ctrlWork = manager.enqueue({
      type: 'generic',
      handler: 'workflow.robot-autonomy-controller',
      source: 'autonomy',
      username: user.username,
      input: { agentId: 'robot-autonomy-controller', cycleId: 'cyc-live-mem-1' },
      maxAttempts: 1,
    })

    // 2. `environment.observation` with empty player text (`conversationInput === ''`) + `robotObserver`
    //    persists autonomous spoken/final observations to Persona Memory (`allowMemoryWrites: true`)
    const envTask = manager.enqueue({
      type: 'environment_observation',
      handler: 'environment.observation',
      source: 'autonomy',
      username: user.username,
      input: {
        graph: 'fixture-env-mem',
        observation: { ...observation, text: [] },
        observationCurrent: true,
        robotOperatorContext: {
          robotObserver: {
            cycleId: 'cyc-live-mem-1:0',
            step: 1,
            triggerSource: 'autonomy',
            graph: 'fixture-env-mem',
            requestedBy: 'robot-autonomy-controller',
          },
        },
      },
      maxAttempts: 1,
    })
    engine.start()
    const deadline = Date.now() + 8_000
    while (Date.now() < deadline) {
      const cState = manager.getTask(ctrlWork.id)?.state
      const eState = manager.getTask(envTask.id)?.state
      if (
        (cState === 'completed' || cState === 'failed')
        && (eState === 'completed' || eState === 'failed')
      ) {
        break
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    await engine.stop()

    const settledCtrl = manager.getTask(ctrlWork.id)
    assert.equal(settledCtrl?.state, 'completed', JSON.stringify(settledCtrl?.error))
    const settledEnv = manager.getTask(envTask.id)
    assert.equal(settledEnv?.state, 'completed', JSON.stringify(settledEnv?.error))

    // Controller dispatch lands exclusively in system buffer while autonomous observation (`conversation`) lands in episodic memory!
    assert.equal(loadBufferForUser(user.username, 'system').messages.length, 1)
    assert.equal(loadBufferForUser(user.username, 'inner').messages.length, 0)
    const episodicDir = getProfilePaths(user.username).episodic
    const savedFiles: string[] = []
    const walk = (dir: string) => {
      if (!fs.existsSync(dir)) return
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) walk(full)
        else if (entry.name.endsWith('.json')) savedFiles.push(full)
      }
    }
    walk(episodicDir)
    const savedTypes = savedFiles.map(file => JSON.parse(fs.readFileSync(file, 'utf8')).type)
    assert.equal(savedTypes.includes('inner_dialogue'), false, `controller dispatch must not persist as inner_dialogue memory, got ${JSON.stringify(savedTypes)}`)
    assert.ok(savedTypes.includes('conversation'), `expected autonomous observation memory on disk, got ${JSON.stringify(savedTypes)}`)
  } finally {
    await engine.stop()
    engine.dispose()
  }
})
