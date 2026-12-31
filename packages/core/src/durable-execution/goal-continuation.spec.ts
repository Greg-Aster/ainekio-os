import assert from 'node:assert/strict'
import { after, afterEach, mock, test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import type { EnvironmentCommandWork, EnvironmentObservation } from '../environment-interface/types.js'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const restartRequest = process.env.METAHUMAN_GOAL_TEST_RESUME
  ? JSON.parse(fs.readFileSync(process.env.METAHUMAN_GOAL_TEST_RESUME, 'utf8'))
  : null
const root: string = restartRequest?.root ?? fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-goal-continuation-'))
assert.equal(path.dirname(root), os.tmpdir())
assert.ok(path.basename(root).startsWith('metahuman-goal-continuation-'))
const marker = path.join(root, '.isolated-workflow-fixture')
if (restartRequest) assert.ok(fs.existsSync(marker), 'A restart may only open this test fixture')
else fs.writeFileSync(marker, '')
process.env.METAHUMAN_ROOT = root
globalThis.fetch = async () => { throw new Error('Network access is forbidden in the workflow fixture') }
const { eventBus } = await import('../infrastructure/event-bus/client.js')
eventBus.disconnect()
const { setAuditEnabled } = await import('../system/audit.js')
setAuditEnabled(false)
const replies: unknown[] = []
afterEach(() => {
  replies.length = 0
  const store = openExecutionStore(username)
  try {
    for (const record of store.list(username)) {
      if (record.status === 'waiting' || record.status === 'idle') {
        store.cancel(record.executionId, { eventId: randomUUID(), kind: 'user_cancelled', payload: { reason: 'Isolated test cleanup' } })
      }
    }
  } finally { store.close() }
})
const calls: { provider: string; messages: any[]; options: any }[] = []
const provider = await import('../providers/bridge.js')
mock.module(new URL('../providers/bridge.ts', import.meta.url).href, { namedExports: {
  ...provider,
  callProvider: async (provider: string, messages: any[], options: any) => {
    calls.push({ provider, messages: structuredClone(messages), options: structuredClone(options) })
    assert.equal(provider, 'ollama')
    assert.equal(options.model, 'fixture-model')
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
const voice = await import('../tts/robot-speech.js')
mock.module(new URL('../tts/robot-speech.ts', import.meta.url).href, { namedExports: {
  ...voice, getSpeechOutputSettings: () => ({ speechDisabled: true, outputTarget: 'local' }),
} })

const { getQueueManager } = await import('../queue/unified-queue-manager.js')
const manager = getQueueManager()
const { runDurableGraph, withGraphWork } = await import('./runtime.js')
const { openExecutionStore } = await import('./storage.js')
const { withUserContext } = await import('../storage/context.js')
const { getProfilePaths } = await import('../storage/path-builder.js')
const { recordEnvironmentObservation, subscribeEnvironmentActions, dispatchEnvironmentActions,
  recordEnvironmentActionResult, publishEnvironmentObservation, setEnvironmentBridgeEnabled } = await import('../environment-interface/store.js')
const { validateSvelteFlowGraph } = await import('../graph/cognitive-graph-schema.js')
const { invalidateModelCache } = await import('../models/model-resolver.js')
const { loadRobotStatus } = await import('../robot/robot-status.js')
const { loadBufferForUser } = await import('../buffers/conversation-buffer.js')
const username = 'workflow-fixture'
const { createUser } = await import('../auth/users.js')
if (!restartRequest) createUser(username, 'fixture-only-password', 'owner')
const profile = getProfilePaths(username)
const { saveIndex } = await import('../memory/vector-index.js')
if (!restartRequest) saveIndex({ meta: { model: 'fixture', provider: 'fixture', createdAt: new Date().toISOString(), items: 0 }, data: [] }, undefined, username)
const { createDefaultPersonaFacetConfig } = await import('../persona/persona-facets.js')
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
  const roles = { autonomy: 'fixture', orchestrator: 'fixture', persona: 'fixture', planner: 'fixture', psychotherapist: 'fixture', environmentActionSelector: 'fixture', environmentVision: 'fixture' }
  fs.writeFileSync(path.join(profile.etc, 'models.json'), JSON.stringify({
    version: '1', description: 'Isolated provider selection', defaults: roles,
    cognitiveModeMappings: { environment: roles, agent: roles },
    roleHierarchy: Object.fromEntries(Object.keys(roles).map(role => [role, ['fixture']])),
    models: { fixture: { provider: 'ollama', model: 'fixture-model', adapters: [], roles: Object.keys(roles),
      capabilities: ['text', 'image'], description: 'Controlled transport', options: {} } },
  }))
}
invalidateModelCache()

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

function toolReply(callsSpec: Array<{ id?: string; name: string; args: Record<string, unknown> }>) {
  return {
    content: '',
    thinking: 'Evaluating embodied step.',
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
  setEnvironmentBridgeEnabled(true)
  assert.equal(adapterActions.has(sessionId), false)
  const received: EnvironmentCommandWork[] = []
  adapterActions.set(sessionId, received)
  const dispatch = () => { received.push(...dispatchEnvironmentActions(sessionId, 10)) }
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
  assert.ok(received)
  return received.splice(0, limit)
}

function completeAction(current: EnvironmentObservation, expectedType: string, frameId: string, completion: 'completed' | 'failed' | 'rejected' = 'completed') {
  const actions = takeAdapterActions(current.sessionId!, 10)
  assert.equal(actions.length, 1)
  const action = actions[0]
  assert.equal(action.type, expectedType)
  const result = { id: randomUUID(), actionId: action.id, type: completion,
    timestamp: new Date().toISOString(), message: `Fixture effect ${completion}` }
  recordEnvironmentActionResult({ ...result, id: randomUUID(), type: 'accepted' })
  recordEnvironmentActionResult(result)
  const after: EnvironmentObservation = { ...current, timestamp: new Date().toISOString(),
    metadata: { actionId: action.id }, feedback: [result],
    visual: { ...observation.visual, id: frameId, timestamp: new Date().toISOString(), metadata: { actionId: action.id } } }
  publishEnvironmentObservation(after, { username })
  return { action, after }
}

function snapshot(id: string) {
  const store = openExecutionStore(username)
  try { return { record: store.get(id), task: store.task(id), events: store.events(id) } }
  finally { store.close() }
}

if (restartRequest) {
  await withUserContext(user, async () => {
    replies.push(...restartRequest.replies)
    const result = await run({ graph: graph(restartRequest.graphName), context: { username, userId: username, environment: 'server' }, executionId: restartRequest.executionId })
    fs.writeFileSync(restartRequest.output, JSON.stringify({ status: result.status, error: result.error?.message, saved: snapshot(result.executionId!), calls }))
  })
  process.exit(0)
}

test('greeting has no durable goal and executes only reasoning-model directly', async () => {
  await withUserContext(user, async () => {
    const current = freshObservation('greeting')
    recordEnvironmentObservation(current)
    const before = calls.length
    replies.push('Doing great, thanks!')
    const state = await run({ graph: graph('environment'), context: { ...context(current), userMessage: 'How are you today?' } })
    assert.equal(state.status, 'completed', state.error?.stack)
    assert.equal(snapshot(state.executionId!).task, null)
    assert.equal(calls.length - before, 1)
  })
})

test('multi-step capture + complete_or_park_objective commits completion and delivers final reply once', async () => {
  await withUserContext(user, async () => {
    const current = freshObservation('multi-step-complete')
    recordEnvironmentObservation(current)
    const disconnect = connectAdapter(current.sessionId!)
    try {
      const ctx = { ...context(current), userMessage: 'Find the fixture box and tell me where it is.' }
      const before = calls.length
      replies.push(
        toolReply([{ id: 'c1', name: 'sense_environment', args: { capture_photo: true } }]),
      )
      let state = await run({ graph: graph('environment'), context: ctx })
      assert.equal(state.status, 'waiting', state.error?.stack)
      completeAction(current, 'captureImage', 'returned-result-frame')
      replies.push(
        toolReply([{
          id: 'c2',
          name: 'complete_or_park_objective',
          args: { status: 'completed', summary: 'Found target beside blue box.', evidence_frame_id: 'returned-result-frame', speak_final: 'The target is beside the blue box.' },
        }]),
      )
      state = await run({ graph: graph('environment'), context: ctx, executionId: state.executionId })
      assert.equal(state.status, 'completed', state.error?.stack)
      assert.equal(calls.length - before, 2, 'Direct Step 1 + Step 2 only')
      assert.equal(snapshot(state.executionId!).task?.decision.objectiveComplete, true)
      assert.equal(loadBufferForUser(username, 'conversation').messages.filter(e => e.content === 'The target is beside the blue box.').length, 1)
      // Replay must not re-run any model call or duplicate reply
      await run({ graph: graph('environment'), context: ctx, executionId: state.executionId })
      assert.equal(calls.length - before, 2)
      assert.equal(loadBufferForUser(username, 'conversation').messages.filter(e => e.content === 'The target is beside the blue box.').length, 1)
    } finally { disconnect() }
  })
})

for (const status of ['parked', 'await_user'] as const) {
  test(`complete_or_park_objective(${status}) persists unresolved goal without fabricating completion`, async () => {
    await withUserContext(user, async () => {
      const current = freshObservation(`park-${status}`)
      recordEnvironmentObservation(current)
      replies.push(
        toolReply([{
          id: 'p1',
          name: 'complete_or_park_objective',
          args: {
            status,
            summary: 'Need more information before continuing.',
            next_hint: 'Check hallway next.',
            speak_final: status === 'await_user' ? 'Which room should I check?' : 'I will pause here for now.',
          },
        }]),
      )
      const state = await run({ graph: graph('environment'), context: { ...context(current), userMessage: 'Search for my keys.' } })
      assert.equal(state.status, 'completed', state.error?.stack)
      const saved = snapshot(state.executionId!)
      assert.equal(saved.task?.objective, 'Search for my keys.')
      assert.equal(saved.task?.decision.objectiveComplete, false)
      assert.equal(saved.task?.decision.outcome, status === 'parked' ? 'wait' : 'request_user')
      assert.equal(saved.task?.decision.nextInstruction, 'Check hallway next.')
      assert.ok(loadRobotStatus(username), 'Robot Status snapshot is persisted cleanly')
    })
  })
}

test('rejected physical posture motion ends as failed without fabricating objective completion or retrying', async () => {
  await withUserContext(user, async () => {
    const current = freshObservation('rejected-posture')
    recordEnvironmentObservation(current)
    const disconnect = connectAdapter(current.sessionId!)
    try {
      const before = calls.length
      replies.push(
        toolReply([{ id: 'rej_1', name: 'control_posture_or_expression', args: { kind: 'posture', description: 'stand' } }]),
      )
      let state = await run({ graph: graph('environment'), context: { ...context(current), userMessage: 'Stand up.' } })
      assert.equal(state.status, 'waiting', state.error?.stack)
      completeAction(current, 'requestMotion', 'rejected-stand', 'rejected')
      replies.push(
        toolReply([{ id: 'rej_2', name: 'complete_or_park_objective', args: { status: 'failed', summary: 'Stand motion was rejected.' } }]),
      )
      state = await run({ graph: graph('environment'), context: context(current), executionId: state.executionId })
      assert.equal(state.status, 'completed', state.error?.stack)
      assert.equal(calls.length - before, 2)
      const saved = snapshot(state.executionId!)
      assert.equal(saved.task?.decision.outcome, 'failed')
      assert.equal(saved.task?.decision.objectiveComplete, false)
      assert.ok(
        saved.events.some(event => event.kind === 'physical_result' && (event.payload as any)?.feedback?.type === 'rejected'),
        'Durable execution retains the correlated rejected physical_result event',
      )
      const step2Messages = calls.at(-1)!.messages
      const rejectedToolMsg = step2Messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'rej_1')
      assert.ok(rejectedToolMsg && JSON.parse(rejectedToolMsg.content).status === 'rejected', 'Model receives factual rejected tool receipt before committing failed')
      assert.equal(takeAdapterActions(current.sessionId!).length, 0)
    } finally { disconnect() }
  })
})

test('fresh process restores mid-loop tool checkpoint and runs only the next reasoning iteration', async () => {
  await withUserContext(user, async () => {
    const current = freshObservation('restart-goal')
    recordEnvironmentObservation(current)
    const disconnect = connectAdapter(current.sessionId!)
    try {
      replies.push(
        toolReply([{ id: 'r1', name: 'sense_environment', args: { capture_photo: true } }]),
      )
      const started = await run({ graph: graph('environment'), context: context(current) })
      assert.equal(started.status, 'waiting', started.error?.stack)
      completeAction(current, 'captureImage', 'restart-after')
      const requestPath = path.join(root, 'restart-probe.json')
      const output = path.join(root, 'restart-result.json')
      fs.writeFileSync(requestPath, JSON.stringify({
        root,
        graphName: 'environment',
        executionId: started.executionId,
        replies: [toolReply([{ id: 'r2', name: 'complete_or_park_objective', args: { status: 'completed', summary: 'Located after restart.', evidence_frame_id: 'restart-after', speak_final: 'Found it!' } }])],
        output,
      }))
      const child = spawnSync(process.execPath, ['--experimental-test-module-mocks', '--import', 'tsx', fileURLToPath(import.meta.url)], {
        cwd: repo, env: { ...process.env, METAHUMAN_GOAL_TEST_RESUME: requestPath }, encoding: 'utf8', timeout: 30000,
      })
      fs.writeFileSync(path.join(root, 'restart-probe.log'), `${child.stdout ?? ''}\n${child.stderr ?? ''}`)
      assert.equal(child.status, 0, child.stderr)
      const result = JSON.parse(fs.readFileSync(output, 'utf8'))
      assert.equal(result.status, 'completed', result.error)
      assert.equal(result.saved.task.decision.objectiveComplete, true)
      assert.equal(result.calls.length, 1, 'Only the resumed tool-loop iteration should call the fixture model')
      assert.equal(loadBufferForUser(username, 'conversation').messages.filter(e => e.content === 'Found it!').length, 1)
    } finally { disconnect() }
  })
})

after(() => {
  eventBus.disconnect()
  mock.restoreAll()
  fs.rmSync(root, { recursive: true, force: true })
})
