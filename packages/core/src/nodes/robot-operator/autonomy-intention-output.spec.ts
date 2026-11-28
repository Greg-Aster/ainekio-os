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
const { setAuditEnabled } = await import('../../audit.js')
setAuditEnabled(false)
const { withUserContext } = await import('../../context.js')
const { loadBufferForUser } = await import('../../conversation-buffer.js')
const { runDurableGraph } = await import('../../durable-execution/runtime.js')
const { validateSvelteFlowGraph } = await import('../../cognitive-graph-schema.js')
const { getProfilePaths } = await import('../../path-builder.js')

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
  const keep = new Set(['activation-dispatch', 'autonomy-inner-output', 'autonomy-intention-memory'])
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
      { id: `${field}-json`, type: 'genericNode', position: { x: 0, y: 0 }, data: { nodeType: 'json_parser', properties: {} } },
    )
    graph.edges.push(
      { id: `${field}-parse`, source: field, sourceHandle: 'text', target: `${field}-json`, targetHandle: 'text' },
      { id: `${field}-dispatch`, source: `${field}-json`, sourceHandle: 'data', target: 'activation-dispatch', targetHandle: field },
    )
  }
  return validateSvelteFlowGraph(graph)
}

after(() => {
  eventBus.disconnect()
  fs.rmSync(root, { recursive: true, force: true })
})

test('robot-autonomy-controller records its exact intention and reason in inner buffer and autonomy memory', async () => {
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
    const buffer = loadBufferForUser(username, 'inner').messages
    assert.equal(buffer.length, 1)
    const entry = buffer[0]
    assert.match(entry.content, new RegExp(decision.instruction))
    assert.match(entry.content, new RegExp(decision.reason))
    assert.equal(entry.role, 'reflection')
    assert.equal(entry.meta?.source, 'autonomy')
    assert.ok(entry.meta?.tags?.includes('autonomy'))
    const saved = result.nodes.get('autonomy-intention-memory')!.outputs!
    assert.equal(saved.savedCount, 1)
    const memory = JSON.parse(fs.readFileSync(saved.eventPath, 'utf8'))
    assert.equal(memory.type, 'inner_dialogue')
    assert.ok(memory.tags.includes('autonomy'))
    assert.equal(memory.content, entry.content)
    assert.equal(loadBufferForUser(username, 'conversation').messages.length, 0, 'No public response or TTS is introduced')

    const replay = await runDurableGraph({ graph, context, executionId: result.executionId })
    assert.equal(replay.status, 'completed', replay.error?.stack)
    assert.equal(loadBufferForUser(username, 'inner').messages.length, 1, 'A saved execution does not publish its intention again')
  })
})

test('an empty controller dispatch produces neither an inner entry nor a memory', async () => {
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
    assert.equal(result.nodes.get('autonomy-inner-output')?.outputs?.savedCount ?? 0, 0)
    assert.equal(result.nodes.get('autonomy-intention-memory')?.outputs?.savedCount ?? 0, 0)
    assert.equal(loadBufferForUser(username, 'inner').messages.length, 0)
  })
})
