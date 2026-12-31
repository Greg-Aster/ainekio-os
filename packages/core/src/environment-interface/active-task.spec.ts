import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { after, mock, test } from 'node:test'
import type { EnvironmentObservation, EnvironmentCommandWork } from './types.js'

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-active-task-'))
process.env.METAHUMAN_ROOT = root
const nativeFetch = globalThis.fetch
const { eventBus } = await import('../infrastructure/event-bus/client.js')
eventBus.disconnect()
const { setAuditEnabled } = await import('../system/audit.js')
setAuditEnabled(false)
const calls: any[] = []
const replies: any[] = []
const provider = await import('../providers/bridge.js')
mock.module(new URL('../providers/bridge.ts', import.meta.url).href, { namedExports: { ...provider,
  callProvider: async (provider: string, messages: any[], options: any) => {
    calls.push({ provider, messages: structuredClone(messages), options: structuredClone(options) })
    if (options.executionTarget === 'remote' || provider === 'remote-server') return remoteProvider(provider as any, messages, options)
    assert.equal(provider, 'ollama')
    assert.equal(options.model, 'fixture-model')
    assert.ok(replies.length, 'Every model call needs an explicit fixture response')
    const reply = replies.shift()
    const result = typeof reply === 'function' ? await reply() : reply
    if (result instanceof Error) throw result
    if (result && typeof result === 'object' && ('toolCalls' in result || 'thinking' in result || 'finishReason' in result)) {
      return {
        provider,
        model: options.model,
        content: typeof result.content === 'string' ? result.content : '',
        ...(result.thinking !== undefined ? { thinking: result.thinking } : {}),
        ...(Array.isArray(result.toolCalls) ? { toolCalls: result.toolCalls } : {}),
        finishReason: result.finishReason ?? (result.toolCalls?.length ? 'tool_calls' : 'stop'),
        ...(result.timings ? { timings: result.timings } : {}),
      }
    }
    return { provider, model: options.model, content: typeof result === 'string' ? result : JSON.stringify(result) }
  } } })
const voice = await import('../tts/robot-speech.js')
let speechDisabled = true
mock.module(new URL('../tts/robot-speech.ts', import.meta.url).href, { namedExports: { ...voice,
  getSpeechOutputSettings: () => ({ speechDisabled, outputTarget: 'local' }) } })
const core = await import('./index.js')
const { getQueueManager } = await import('../queue/unified-queue-manager.js')
const { ExecutionEngine } = await import('../queue/execution-engine.js')
const { runDurableGraph, withGraphWork } = await import('../durable-execution/runtime.js')
const { openExecutionStore } = await import('../durable-execution/storage.js')
const { validateSvelteFlowGraph } = await import('../graph/cognitive-graph-schema.js')
const { getProfilePaths } = await import('../storage/path-builder.js')
const { withUserContext } = await import('../storage/context.js')
const { createDefaultPersonaFacetConfig } = await import('../persona/persona-facets.js')
const { validateEnvironmentSelectorOutput } = await import('./task-selection.js')
const { identifyActiveTaskImage, normalizeLocomotionGoal, evaluateLocomotionGoal, trackLocomotionProgress } = await import('./active-task.js')
const manager = getQueueManager()
const engine = new ExecutionEngine({}, manager)
const username = 'active-task-fixture'
const { createUser } = await import('../auth/users.js')
createUser(username, 'fixture-only-password', 'owner')
const profile = getProfilePaths(username)
fs.mkdirSync(profile.etc, { recursive: true })
fs.mkdirSync(profile.persona, { recursive: true })
fs.writeFileSync(path.join(profile.persona, 'facets.json'), JSON.stringify(createDefaultPersonaFacetConfig()))
fs.writeFileSync(path.join(profile.persona, 'core.json'), JSON.stringify({ identity: { name: 'Fixture' },
  personality: { traits: [] }, values: [], goals: [], preferences: {}, communication: {} }))
fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
fs.cpSync(path.join(repo, 'etc/cognitive-graphs'), path.join(root, 'etc/cognitive-graphs'), { recursive: true })
const environmentGraphPath = path.join(root, 'etc/cognitive-graphs/environment-mode.json')
const environmentGraph = JSON.parse(fs.readFileSync(environmentGraphPath, 'utf8'))
for (const node of environmentGraph.nodes) {
  if (node.data.properties?.modelId) node.data.properties.modelId = 'fixture'
}
fs.writeFileSync(environmentGraphPath, JSON.stringify(environmentGraph))
fs.copyFileSync(path.join(repo, 'etc/agents.json'), path.join(root, 'etc/agents.json'))
fs.copyFileSync(path.join(repo, 'etc/services.json'), path.join(root, 'etc/services.json'))
fs.writeFileSync(path.join(root, 'etc/llm-backend.json'), JSON.stringify({ activeBackend: 'ollama',
  remote: { provider: 'server', model: 'fixture-remote-vision' } }))
const remoteCalls: any[] = []
const server = createServer(async (request, response) => {
  try {
    assert.equal(request.url, '/api/llm/chat')
    assert.equal(request.headers.cookie, 'mh_session=fixture-session')
    let body = ''
    for await (const chunk of request) body += chunk
    const input = JSON.parse(body)
    remoteCalls.push(input)
    assert.equal(input.model, 'fixture-remote-vision')
    assert.equal(input.messages.at(-1).content.at(-1).type, 'image_url')
    assert.ok(replies.length)
    const reply = replies.shift()
    const result = typeof reply === 'function' ? await reply() : reply
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ model: 'fixture-remote-vision', message: { content: JSON.stringify(result) } }))
  } catch (error) { response.statusCode = 503; response.end(String(error)) }
})
await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
const serverUrl = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`
const forbiddenNetworkCalls: string[] = []
globalThis.fetch = async (url, options) => {
  if (!String(url).startsWith(`${serverUrl}/`)) {
    forbiddenNetworkCalls.push(String(url))
    throw new Error('Only the simulated remote backend may receive network requests')
  }
  return nativeFetch(url, options)
}
const { saveRemoteServerCredentials } = await import('../models/llm-config.js')
saveRemoteServerCredentials(username, serverUrl, 'fixture-session')
const remoteProvider = provider.callProvider
const roles = { psychotherapist: 'fixture', planner: 'fixture', autonomy: 'fixture', orchestrator: 'fixture', environmentActionSelector: 'fixture', persona: 'fixture', environmentVision: 'remote-vision' }
fs.writeFileSync(path.join(profile.etc, 'models.json'), JSON.stringify({ version: '1', description: 'Isolated local task fixture', defaults: roles,
  cognitiveModeMappings: { environment: roles }, roleHierarchy: Object.fromEntries(Object.keys(roles).map(role => [role, ['fixture']])),
  models: { fixture: { provider: 'ollama', model: 'fixture-model', adapters: [], roles: Object.keys(roles),
    capabilities: ['text', 'image'], description: 'Fixture model transport', options: {} },
    'remote-vision': { provider: 'remote-server', model: 'fixture-remote-vision', adapters: [], roles: ['environmentVision'],
      capabilities: ['text', 'image'], description: 'Configured vision transport', options: {} } } }))
after(async () => {
  server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()))
  fs.rmSync(root, { recursive: true, force: true })
  assert.deepEqual(forbiddenNetworkCalls, [], 'Remote work must never probe or fall back to a local inference backend')
})

test('target acquisition returns exact-frame boxes through existing remote work, independently of completion', async () => {
  await withUserContext({ username, userId: username, role: 'owner' }, async () => {
    const timestamp = new Date().toISOString()
    const source = { robotId: 'p4', gatewayInstance: 'fixture', epoch: 1, counter: 5 }
    const image = { id: 'current-image', timestamp, metadata: source, dataUrl: 'data:image/jpeg;base64,/9j/2Q==' }
    const perception: any = { version: 1, robotId: 'p4', gatewayInstance: 'fixture', epoch: 1, frameCounter: 4,
      timeBasis: 'gateway_receipt', observedAt: timestamp, expiresAt: timestamp,
      backend: 'fixture', model: 'fixture', summary: 'keys', objects: [], uncertainties: [] }
    const candidates = [{ box: { x: .3, y: .4, width: .002, height: .003 }, description: 'Keys with a red ring', evidence: 'A red loop and two metal keys' }]
    for (const outcome of ['found', 'not_found', 'ambiguous'] as const) {
      replies.push({ outcome, candidates: outcome === 'not_found' ? [] : candidates })
      const result = await identifyActiveTaskImage({ purpose: 'locate', target: 'my keys', objective: 'Find my keys',
        completionCriteria: 'Identify the keys', image, perception,
        referenceImage: { id: 'reference-keys', timestamp, dataUrl: 'data:image/jpeg;base64,/9j/2Q==' } }, new AbortController().signal)
      assert.equal(result.purpose, 'locate')
      assert.equal(result.outcome, outcome)
      assert.deepEqual(result.frame, { id: image.id, timestamp, metadata: source })
      assert.deepEqual(result.candidates, outcome === 'not_found' ? [] : candidates)
      assert.equal('completionSatisfied' in result, false)
      const sent = remoteCalls.at(-1)
      const content = sent.messages.find((message: any) => message.role === 'user').content
      const context = JSON.parse(content[0].text)
      assert.equal(context.imageAssociation, 'different_frame')
      assert.deepEqual(context.frame.metadata, source)
      assert.equal(context.referenceImage.id, 'reference-keys')
      assert.equal(content.filter((part: any) => part.type === 'image_url').length, 2)
    }
  })
})

test('remote perception uses the remote model even when the lightweight local role is text-only', async () => {
  await withUserContext({ username, userId: username, role: 'owner' }, async () => {
    replies.push({ matchesTarget: true, completionSatisfied: true, outcome: 'positive',
      description: 'The remote model sees the target.', evidence: 'The target is visible in the supplied image.' })
    const result = await remoteProvider('ollama', [{ role: 'user', content: [
      { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/2gAA/9k=' } },
    ] }], { model: 'lightweight-text-model', modelCapabilities: ['text'], executionTarget: 'remote' })
    assert.equal(result.provider, 'remote-server')
    assert.equal(result.model, 'fixture-remote-vision')
  })
})

test('image acquisition honors a local vision assignment without replacing intent or task models', async () => {
  const registryPath = path.join(profile.etc, 'models.json')
  const original = fs.readFileSync(registryPath, 'utf8')
  const registry = JSON.parse(original)
  registry.cognitiveModeMappings.environment.environmentVision = 'fixture'
  fs.writeFileSync(registryPath, JSON.stringify(registry))
  try {
    await withUserContext({ username, userId: username, role: 'owner' }, async () => {
      const before = remoteCalls.length
      replies.push({ outcome: 'found', candidates: [{ box: { x: .2, y: .3, width: .4, height: .5 },
        description: 'A chair', evidence: 'The chair back and legs are visible' }] })
      const result = await identifyActiveTaskImage({ purpose: 'locate', target: 'chair', objective: 'Locate chair',
        completionCriteria: 'Visible chair', image: { id: 'local-image', timestamp: new Date().toISOString(),
          dataUrl: 'data:image/jpeg;base64,/9j/2Q==' } }, new AbortController().signal)
      assert.equal(result.outcome, 'found')
      assert.equal(remoteCalls.length, before)
      assert.equal(calls.at(-1).provider, 'ollama')
      assert.equal(calls.at(-1).options.executionTarget, undefined)
      assert.equal(registry.cognitiveModeMappings.environment.environmentActionSelector, 'fixture')
      assert.equal(registry.cognitiveModeMappings.environment.orchestrator, 'fixture')
    })
  } finally { fs.writeFileSync(registryPath, original) }
})

const graph = validateSvelteFlowGraph(JSON.parse(fs.readFileSync(path.join(root, 'etc/cognitive-graphs/environment-mode.json'), 'utf8')))
const decision = { outcome: 'act', objective: 'Find the described object and greet it.', completionCriteria: 'Identify it, then complete the requested wave.',
  reason: 'Execute the complete instruction locally.', requiredCompletionBasis: 'action_result', continuationPolicy: 'bounded' }
const behavior = { kind: 'behavior', target: 'the distinctive object described by the owner', completionCriteria: 'Identify the described object in an image.',
  motion: { type: 'move', direction: 'forward', continuous: true, durationMs: 0, speed: 60, forward: 80, turn: 20,
    locomotionGoal: { kind: 'visual', target: 'the distinctive object described by the owner', completionCriteria: 'Identify the described object in an image.' } },
  candidateLabels: ['cup'], identifyEveryFrames: 3, steering: { label: 'cup', gain: 100 } }
const program = { steps: [behavior, { kind: 'action', action: { type: 'requestMotion', description: 'wave' } }] }
const route = { route: 'one_shot_action', needsMemory: false, needsToolUse: false }
const simpleChatRoute = { route: 'simple_chat', needsMemory: false, needsToolUse: false }
const multiStepRoute = { route: 'multi_step_loop', needsMemory: false, needsToolUse: false }

function toolCallReply(
  callsSpec: Array<{ id?: string; name: string; args: Record<string, unknown> }>,
  thinking = 'Considering the next embodied step.',
  content = '',
) {
  return {
    content,
    thinking,
    finishReason: 'tool_calls',
    timings: { cacheN: 420, promptN: 64, predictedN: 32, promptMs: 12, predictedMs: 80 },
    toolCalls: callsSpec.map((item, idx) => ({
      id: item.id ?? `call_${idx + 1}_${randomUUID().slice(0, 6)}`,
      type: 'function',
      function: { name: item.name, arguments: JSON.stringify(item.args) },
    })),
  }
}

function fixture(sessionId: string, _automaticInterpretation = true, suppliedObservation?: EnvironmentObservation) {
  const timestamp = new Date().toISOString()
  const observation: EnvironmentObservation = suppliedObservation ?? { adapter: 'ainekio-gateway', environmentId: 'fixture-room', sessionId, timestamp,
    capabilities: { actions: ['move', 'stop', 'captureImage', 'requestMotion', 'faceExpression'], visual: true, movement: true, expressionFeedback: true },
    state: { body: { authenticated: true, cameraReady: true, robotId: 'fixture-robot' },
      gateway: { robots: { 'fixture-robot': { epoch: 1, connection_state: 'online' } } },
      activeMovementUpdates: { version: 1, available: true, gatewayInstance: 'fixture-gateway', robotId: 'fixture-robot', epoch: 1,
        maxValidityMs: 2000, maxInFlight: 1, controls: ['speed', 'stride', 'rate', 'forward', 'turn'] } },
    visual: { id: 'before', mimeType: 'image/jpeg', timestamp, dataUrl: 'data:image/jpeg;base64,/9j/2gAA/9k=' } }
  const context = { username, userId: username, sessionId, userMessage: decision.objective,
    cognitiveMode: 'environment' as const, environmentObservation: observation, environmentObservationCurrent: true, recordPersonaMemory: false }
  const received: EnvironmentCommandWork[] = []
  core.recordEnvironmentObservation(observation); core.setEnvironmentBridgeEnabled(true)
  const unsubscribe = core.subscribeEnvironmentActions(sessionId, () => received.push(...core.dispatchEnvironmentActions(sessionId, 10)))
  let initialPerceptionRecorded = Boolean(suppliedObservation)
  async function run(executionId?: string, turnContext: Record<string, unknown> = {}) {
    core.touchEnvironmentSession(sessionId)
    if (!executionId && !initialPerceptionRecorded) {
      await perception(0, .4)
      initialPerceptionRecorded = true
    }
    const work = manager.enqueue({ type: 'generic', handler: 'graph.resume', resource: executionId ? `execution:${executionId}` : 'local-llm', username, source: 'user', maxAttempts: 1, input: { requestId: randomUUID() } })
    assert.ok(manager.claim(work.id))
    const result = await withGraphWork(work, id => manager.attachExecution(work.id, id),
      () => runDurableGraph({ graph, context: { ...context, ...turnContext }, executionId }), async input => manager.enqueue(input))
    for (const cleanup of manager.getAllTasks().filter(task => task.handler === 'environment.cancel-owned-work'
      && task.durable?.executionId === result.executionId && task.state === 'queued')) {
      assert.ok(manager.claim(cleanup.id))
      await (engine as unknown as { execute(task: typeof cleanup): Promise<void> }).execute(cleanup)
    }
    manager.complete(work.id, result.status !== 'failed', { status: result.status })
    assert.notEqual(result.status, 'failed', result.error?.stack)
    await new Promise(resolve => setImmediate(resolve))
    return result
  }
  function feedback(action: EnvironmentCommandWork, type: 'accepted' | 'completed' | 'cancelled' | 'outcome_unknown' | 'rejected') {
    core.recordEnvironmentActionResult({ id: randomUUID(), actionId: action.id, type, timestamp: new Date().toISOString(), message: type })
  }
  function complete(action: EnvironmentCommandWork) { feedback(action, 'accepted'); feedback(action, 'completed') }
  async function perception(frameCounter: number, x: number, ttlMs = 10000) {
    const now = Date.now()
    assert.equal(await core.recordEnvironmentPerception(sessionId, { version: 1, robotId: 'fixture-robot', epoch: 1,
      gatewayInstance: 'fixture-gateway', frameCounter, timeBasis: 'gateway_receipt', observedAt: new Date(now).toISOString(), expiresAt: new Date(now + ttlMs).toISOString(),
      backend: 'fixture', model: 'fixture', summary: 'An object is visible.', objects: [{ label: 'cup', box: { x, y: .2, width: .2, height: .2 } }], uncertainties: [] }, async input => manager.enqueue(input), username), true)
  }
  return { observation, received, run, feedback, complete, perception, unsubscribe }
}

test('complete programs are generic and the retired selector routes are rejected', () => {
  const result = validateEnvironmentSelectorOutput(JSON.stringify({ response: '', program, taskDecision: decision }), 'fixture-body')
  assert.equal(result.valid, true, result.errors.join('; '))
  assert.equal(result.value?.program?.steps.length, 2)
  assert.equal(validateEnvironmentSelectorOutput(JSON.stringify({ response: '', actions: [], movementRequest: null, localTask: {}, taskDecision: decision })).valid, false)
})

test('simple chat completes in one direct model call without physical work and replay does not regenerate', async () => {
  await withUserContext({ username, userId: username, role: 'owner' }, async () => {
    const f = fixture('greeting-body')
    const before = calls.length
    try {
      const message = 'Say hello without moving.'
      replies.push('Hello there!')
      const completed = await f.run(undefined, { userMessage: message })
      assert.equal(completed.status, 'completed', completed.error?.stack)
      assert.equal(f.received.length, 0)
      assert.equal(calls.length, before + 1, 'Only reasoning-model executes directly for simple chat')
      const { loadBufferForUser } = await import('../buffers/conversation-buffer.js')
      const delivered = () => loadBufferForUser(username, 'conversation').messages.filter(item => item.role === 'assistant' && item.content === 'Hello there!')
      assert.equal(delivered().length, 1)
      await f.run(completed.executionId)
      assert.equal(calls.length, before + 1, 'Re-entry must not regenerate the response')
      assert.equal(delivered().length, 1)
    } finally { f.unsubscribe() }
  })
})

test('native tool loop executes a timed face expression through the display owner without motion', async () => {
  await withUserContext({ username, userId: username, role: 'owner' }, async () => {
    const sessionId = 'expression-program-body'
    const timestamp = new Date().toISOString()
    const f = fixture(sessionId, true, { adapter: 'ainekio-gateway', environmentId: 'fixture', sessionId, timestamp,
      capabilities: { actions: ['faceExpression'], expressionFeedback: true,
        expressionLibrary: [{ name: 'bow', label: 'Bow' }] },
      state: { body: { authenticated: true } } })
    const before = calls.length
    try {
      replies.push(toolCallReply([{ id: 'face_1', name: 'control_posture_or_expression', args: { kind: 'face_expression', expression: 'bow' } }]))
      const started = await f.run(undefined, { userMessage: 'Show a bow face' })
      assert.equal(started.status, 'waiting', started.error?.stack)
      const [selected] = f.received.splice(0)
      assert.ok(selected)
      assert.equal(selected.type, 'faceExpression')
      assert.equal(selected.expression, 'bow')
      assert.equal(selected.displayTimeoutMs, 60000)
      assert.equal(selected.bodyLease?.channel, 'display')
      f.complete(selected)
      replies.push(toolCallReply([{ id: 'face_done', name: 'complete_or_park_objective', args: { status: 'completed', summary: 'Showed bow face.', speak_final: 'Showing bow face.' } }]))
      const finished = await f.run(started.executionId)
      assert.equal(finished.status, 'completed', finished.error?.stack)
      assert.equal(calls.length, before + 2, 'Direct reasoning-model tool call + completion')
      assert.equal(finished.nodes.get('reasoning-model')?.status, 'completed')
    } finally { f.unsubscribe() }
  })
})

test('turn then dance executes via native control_posture_or_expression tool calls and projects final Robot Status', async () => {
  await withUserContext({ username, userId: username, role: 'owner' }, async () => {
    const f = fixture('sequence-body')
    const before = calls.length
    try {
      replies.push(toolCallReply([{ id: 'seq_1', name: 'control_posture_or_expression', args: { kind: 'freestyle_gesture', description: 'turn_right_180' } }]))
      const started = await f.run(undefined, { userMessage: 'Turn around and dance.' })
      assert.equal(started.status, 'waiting', started.error?.stack)
      const [turn] = f.received.splice(0)
      assert.equal(turn.description, 'turn_right_180')
      f.complete(turn)
      replies.push(toolCallReply([
        { id: 'seq_2', name: 'control_posture_or_expression', args: { kind: 'freestyle_gesture', description: 'dance' } },
        { id: 'seq_done', name: 'complete_or_park_objective', args: { status: 'completed', summary: 'Turned around and danced.' } },
      ]))
      assert.equal((await f.run(started.executionId)).status, 'waiting')
      const [dance] = f.received.splice(0)
      assert.equal(dance.description, 'dance')
      f.complete(dance)
      assert.equal((await f.run(started.executionId)).status, 'completed')
      assert.equal(calls.length, before + 2)
      const { loadRobotStatus } = await import('../robot/robot-status.js')
      const status = loadRobotStatus(username)!
      assert.equal(status.lastAction?.actionId, dance.id)
      assert.equal(status.lastAction?.description, 'dance')
      assert.equal(status.lastAction?.status, 'completed')
      assert.equal(status.lastBodyAction?.actionId, dance.id)
      assert.equal(status.lastAction?.sessionId, f.observation.sessionId)
    } finally { f.unsubscribe() }
  })
})

test('direct native reasoning loop handles visual lookup directly without pre-triage or escalation', async () => {
  await withUserContext({ username, userId: username, role: 'owner' }, async () => {
    const f = fixture('direct-loop-body')
    const before = calls.length
    try {
      replies.push(
        toolCallReply([{ name: 'complete_or_park_objective', args: { status: 'completed', summary: 'Handled directly in reasoning loop', speak_final: 'Handled directly.' } }]),
      )
      const finished = await f.run(undefined, { userMessage: 'Look around and find my keys' })
      assert.equal(finished.status, 'completed', finished.error?.stack)
      assert.equal(calls.length, before + 1, 'Direct entry into reasoning-model without fast-triage or fast-one-shot')
      const { loadBufferForUser } = await import('../buffers/conversation-buffer.js')
      assert.ok(loadBufferForUser(username, 'conversation').messages.some(m => m.content === 'Handled directly.'))
    } finally { f.unsubscribe() }
  })
})

test('native tool loop captures a photo, attaches JPEG in role:tool, speaks once via visible tts-out, and commits completion', async () => {
  await withUserContext({ username, userId: username, role: 'owner' }, async () => {
    const { beginTTSUserTurn, claimNextTTS, peekTTSQueue } = await import('../tts/delivery-queue.js')
    const f = fixture('native-capture-body')
    speechDisabled = false
    try {
      const generation = beginTTSUserTurn(username)!.generation
      replies.push(
        toolCallReply([
          { id: 'call_speak_1', name: 'speak_aloud', args: { text: 'Let me take a look.' } },
          { id: 'call_sense_1', name: 'sense_environment', args: { capture_photo: true } },
        ], 'I will speak and capture a fresh photo.'),
      )
      const started = await f.run(undefined, { userMessage: 'Take a picture and tell me what you see.', ttsGeneration: generation })
      assert.equal(started.status, 'waiting', started.error?.stack)
      // Guardrail D1+D2: immediate TTS committed on superstep 1 before tool-wait parked on captureImage!
      const immediateSpeech = claimNextTTS(username, 'fixture-tts').item
      assert.ok(immediateSpeech, 'speak_aloud must commit immediately on the dispatch superstep')
      assert.equal(immediateSpeech.text, 'Let me take a look.')
      const [capture] = f.received.splice(0)
      assert.equal(capture.type, 'captureImage')
      f.complete(capture)
      const captured = {
        ...f.observation,
        id: 'native-capture-obs',
        metadata: { actionId: capture.id },
        visual: { ...f.observation.visual!, id: 'native-capture-frame', timestamp: new Date().toISOString(), metadata: { actionId: capture.id } },
      }
      core.publishEnvironmentObservation(captured, { username })
      replies.push(
        toolCallReply([{
          id: 'call_done_1',
          name: 'complete_or_park_objective',
          args: { status: 'completed', summary: 'Described the cup in frame.', evidence_frame_id: 'native-capture-frame', speak_final: 'I see a cup on the table.' },
        }], 'The cup is clearly visible in the photo.'),
      )
      const finished = await f.run(started.executionId)
      assert.equal(finished.status, 'completed', finished.error?.stack)
      const step2Messages = calls.at(-1).messages
      const assistantMsg = step2Messages.findLast((m: any) => m.role === 'assistant' && Array.isArray(m.tool_calls))
      assert.equal(assistantMsg?.reasoning_content, 'I will speak and capture a fresh photo.', 'Verbatim reasoning_content preserved for KV cache')
      const senseToolMsg = step2Messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'call_sense_1')
      assert.ok(Array.isArray(senseToolMsg.content), 'Multimodal image_url must be attached in role:tool')
      assert.ok(senseToolMsg.content.some((p: any) => p.type === 'image_url' && p.image_url.url === captured.visual.dataUrl))
      // Single TTS owner: deliver-reply must NOT double-speak what tts-out already spoke!
      const pendingSpeech = peekTTSQueue(username).filter(item => item.id !== immediateSpeech.id)
      assert.equal(pendingSpeech.length, 1, 'deliver-reply must not duplicate TTS already spoken by tts-out')
      assert.equal(pendingSpeech[0]?.text, 'I see a cup on the table.')
      const store = openExecutionStore(username)
      try { assert.equal(store.task(started.executionId!)?.decision.objectiveComplete, true) } finally { store.close() }
    } finally { speechDisabled = true; f.unsubscribe() }
  })
})

test('mid-loop additive user_steering drains into role:tool without appending role:user (Guardrail D3) and goal replacement evicts images', async () => {
  await withUserContext({ username, userId: username, role: 'owner' }, async () => {
    const f = fixture('steering-d3-body')
    try {
      replies.push(
        toolCallReply([{ id: 'call_cap_1', name: 'sense_environment', args: { capture_photo: true } }]),
      )
      const started = await f.run(undefined, { userMessage: 'Look for my mug.' })
      const id = started.executionId!
      assert.equal(started.status, 'waiting')
      const step1UserCount = calls.at(-1).messages.filter((m: any) => m.role === 'user').length
      assert.ok(step1UserCount >= 1)
      const [cap1] = f.received.splice(0)
      // Inject additive mid-loop user steering while capture is in flight
      instruction(id, f.observation.sessionId, 'Check near the lamp too.')
      f.complete(cap1)
      core.publishEnvironmentObservation({
        ...f.observation,
        id: 'd3-obs-1',
        metadata: { actionId: cap1.id },
        visual: { ...f.observation.visual!, id: 'd3-frame-1', timestamp: new Date().toISOString(), metadata: { actionId: cap1.id } },
      }, { username })
      replies.push(
        toolCallReply([{ id: 'call_cap_2', name: 'sense_environment', args: { capture_photo: true } }]),
      )
      assert.equal((await f.run(id)).status, 'waiting')
      const step2Messages = calls.at(-1).messages
      assert.equal(step2Messages.filter((m: any) => m.role === 'user').length, step1UserCount, 'Additive steering must NOT append role:user (preserves Qwen3.5 KV cache)')
      const tool1 = step2Messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'call_cap_1')
      const tool1Json = JSON.parse(Array.isArray(tool1.content) ? tool1.content[0].text : tool1.content)
      assert.equal(tool1Json.live_user_steering?.[0]?.text, 'Check near the lamp too.')

      // Now inject a goal-replacing steering event -> must evict old base64 images and append role:user!
      const [cap2] = f.received.splice(0)
      const store = openExecutionStore(username)
      try {
        store.deliverEvent(id, {
          eventId: randomUUID(),
          kind: 'user_steering',
          payload: { userMessage: 'Forget the mug, wave instead.', replaceGoal: true, sessionId: f.observation.sessionId },
        })
      } finally { store.close() }
      f.complete(cap2)
      core.publishEnvironmentObservation({
        ...f.observation,
        id: 'd3-obs-2',
        metadata: { actionId: cap2.id },
        visual: { ...f.observation.visual!, id: 'd3-frame-2', timestamp: new Date().toISOString(), metadata: { actionId: cap2.id } },
      }, { username })
      replies.push(
        toolCallReply([{ id: 'call_done_2', name: 'complete_or_park_objective', args: { status: 'completed', summary: 'Switched to new goal.', speak_final: 'Okay, switching gears!' } }]),
      )
      assert.equal((await f.run(id)).status, 'completed')
      const step3Messages = calls.at(-1).messages
      assert.equal(step3Messages.filter((m: any) => m.role === 'user').length, step1UserCount + 1, 'Goal replacement appends a new role:user turn')
      assert.equal(JSON.stringify(step3Messages).includes('data:image/jpeg;base64,'), false, 'Goal replacement evicts prior raw base64 images to text summaries')
      // Verify factual duplicate metadata on call_cap_2 (ZERO Gate-3 breaker!)
      const tool2 = step3Messages.find((m: any) => m.role === 'tool' && m.tool_call_id === 'call_cap_2')
      const tool2Text = typeof tool2.content === 'string' ? tool2.content : tool2.content[0].text
      assert.match(tool2Text, /duplicate_of_call_id/)
    } finally { f.unsubscribe() }
  })
})

test('a queued wave ignores camera wake-ups and still resumes on its physical result', async () => {
  await withUserContext({ username, userId: username, role: 'owner' }, async () => {
    const sessionId = 'queued-wave-body'
    const f = fixture(sessionId)
    const stopId = randomUUID()
    const stop = manager.enqueue({ type: 'environment_command', handler: 'environment.command',
      resource: `environment-stop:${sessionId}`, username, source: 'user', maxAttempts: 1,
      input: { id: stopId, type: 'stop', sessionId } })
    assert.ok(manager.claim(stop.id))
    manager.wait(stop.id, 'outcome_unknown: fixture reconnect')
    const before = calls.length
    const store = openExecutionStore(username)
    try {
      replies.push(toolCallReply([{ id: 'wave_1', name: 'control_posture_or_expression', args: { kind: 'freestyle_gesture', description: 'wave' } }]))
      const started = await f.run(undefined, { userMessage: 'Please wave.' })
      const executionId = started.executionId!
      assert.equal(started.status, 'waiting')
      assert.equal(f.received.length, 0, 'The simulated unresolved Stop still owns the body')
      const eventsBefore = store.events(executionId)
      for (let frame = 1; frame <= 5; frame++) await f.perception(frame, .4)
      assert.deepEqual(store.events(executionId), eventsBefore, 'Camera frames cannot wake this receipt-only wait')
      assert.equal(manager.getAllTasks().filter(task => task.handler === 'graph.resume'
        && task.durable?.executionId === executionId).length, 0)
      assert.equal(calls.length, before + 1)
      assert.equal(core.getEnvironmentPerception(sessionId)?.frameCounter, 5, 'Current sensor context still updates')

      core.recordEnvironmentActionResult({ id: randomUUID(), actionId: stopId, type: 'completed',
        timestamp: new Date().toISOString(), message: 'Simulated correlated Stop acknowledgement' })
      await new Promise(resolve => setImmediate(resolve))
      const [wave] = f.received.splice(0)
      assert.equal(wave.description, 'wave')
      f.complete(wave)
      replies.push(toolCallReply([{ id: 'wave_done', name: 'complete_or_park_objective', args: { status: 'completed', summary: 'Waved.' } }]))
      assert.equal((await f.run(executionId)).status, 'completed')
      assert.equal(calls.length, before + 2)
    } finally {
      store.close(); f.unsubscribe()
      manager.complete(stop.id, true, { simulatedCleanup: true })
    }
  })
})

test('a stalled remote inference request remains cancellable without calling local inference', async () => {
  await withUserContext({ username, userId: username, role: 'owner' }, async () => {
    let release!: (value: unknown) => void
    replies.push(() => new Promise(resolve => { release = resolve }))
    const controller = new AbortController()
    const callsBefore = remoteCalls.length
    const request = identifyActiveTaskImage({ target: 'red cup', objective: 'Find the red cup', completionCriteria: 'Identify it',
      image: { id: 'cancelled-frame', timestamp: new Date().toISOString(), dataUrl: 'data:image/jpeg;base64,/9j/2gAA/9k=' } }, controller.signal)
    const rejected = assert.rejects(request, error => error instanceof Error && error.name === 'AbortError')
    for (let i = 0; !release && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 1))
    assert.ok(release, 'The actual remote HTTP server must receive the request before cancellation')
    controller.abort()
    await rejected
    release({ matchesTarget: true, completionSatisfied: true, outcome: 'positive', description: 'Late result', evidence: 'Late image evidence' })
    assert.equal(remoteCalls.length, callsBefore + 1)
    assert.equal(calls.at(-1).provider, 'remote-server')
  })
})

function instruction(executionId: string, sessionId: string, userMessage: string, generation = 1) {
  const store = openExecutionStore(username)
  try { store.deliverEvent(executionId, { eventId: randomUUID(), kind: 'user_steering', payload: {
    userMessage, conversationInput: userMessage, sessionId, ttsGeneration: generation,
    memoryTimestamp: new Date().toISOString(), replyToQuestionId: `question-${generation}`,
  } }) } finally { store.close() }
}
function queuedInterpretation(executionId: string) {
  const job = manager.getAllTasks().find(task => task.handler === 'environment.interpret'
    && task.durable?.executionId === executionId && task.state === 'queued')
  assert.ok(job, 'Interpretation is finite Coordinator work belonging to the active execution')
  return job
}
async function executeWork(job: ReturnType<typeof queuedInterpretation>) {
  assert.ok(manager.claim(job.id))
  await (engine as unknown as { execute(task: typeof job): Promise<void> }).execute(job)
}

export { fixture, route, decision, replies, calls, core, manager, username, withUserContext, openExecutionStore, queuedInterpretation, executeWork, instruction }

test('trackLocomotionProgress flags zero-progress stalls cleanly at 3.5s (4 consecutive samples)', () => {
  const goal = normalizeLocomotionGoal({ kind: 'distance', direction: 'forward', metres: 0.5, tolerance: 0.08 })
  const baseMs = Date.parse('2026-11-16T18:00:00.000Z')
  const makeStep = (frameCounter: number, offsetMs: number, xMetres: number, stalledJoints = 0) => {
    const observedAt = new Date(baseMs + offsetMs).toISOString()
    const expiresAt = new Date(baseMs + offsetMs + 4_000).toISOString()
    const measurement = {
      position: {
        available: true,
        source: 'depth-odometry',
        robotId: 'p4',
        referenceId: 'odom-1',
        xMetres,
        yMetres: 0,
        headingDegrees: 0,
        frameCounter,
        frameId: `f-${frameCounter}`,
        observedAt,
        expiresAt,
      },
      yaw: {
        available: true,
        source: 'body-imu',
        robotId: 'p4',
        referenceId: 'yaw-1',
        degrees: 0,
        uncertaintyDegrees: null,
        observedAt,
        expiresAt,
        imu: { joint_feedback: { stalled_joints: stalledJoints } },
      },
    } as any
    const evalRes = evaluateLocomotionGoal(goal, measurement, startMeasurement, baseMs + offsetMs)
    return { measurement, evalRes, nowMs: baseMs + offsetMs }
  }
  const startMeasurement = {
    position: {
      available: true,
      source: 'depth-odometry',
      robotId: 'p4',
      referenceId: 'odom-1',
      xMetres: 0,
      yMetres: 0,
      headingDegrees: 0,
      frameCounter: 0,
      frameId: 'f-0',
      observedAt: new Date(baseMs).toISOString(),
      expiresAt: new Date(baseMs + 4_000).toISOString(),
    },
  } as any

  const s0 = makeStep(1, 0, 0.05)
  let tracked = trackLocomotionProgress(goal, s0.evalRes.progress, s0.measurement, undefined, s0.nowMs)
  assert.equal(tracked.stalledReason, undefined)

  for (const [fc, dt] of [[2, 800], [3, 1600], [4, 2400], [5, 3200]] as const) {
    const s = makeStep(fc, dt, 0.055, 4)
    tracked = trackLocomotionProgress(goal, s.evalRes.progress, s.measurement, tracked.tracker, s.nowMs)
    assert.equal(tracked.stalledReason, undefined, `must not cancel early at ${dt}ms (< 3.5s)`)
  }

  const sFinal = makeStep(6, 3600, 0.055, 4)
  tracked = trackLocomotionProgress(goal, sFinal.evalRes.progress, sFinal.measurement, tracked.tracker, sFinal.nowMs)
  assert.match(tracked.stalledReason!, /Locomotion progress stalled \(5 consecutive measurements over 3\.6s without progress.*stalledJointsMask=4/)
})

test('Conversation Image Output attaches candidate and confirmed exact-frame observations, serves binary frames, and turns off cleanly when removed from graph', async () => {
  await withUserContext({ username, userId: username, role: 'owner' }, async () => {
    const { loadBufferForUser, getBufferPathForUser } = await import('../buffers/conversation-buffer.js')
    const { routeRequest } = await import('../api/index.js')
    const f = fixture('image-out-body')
    try {
      const candFrameId = 'ainekio-camera-fixture-gateway-fixture-robot-1-77'
      const confFrameId = 'ainekio-camera-fixture-gateway-fixture-robot-1-78'
      const nowMs = Date.now()
      const obsIso = new Date(nowMs).toISOString()
      const expIso = new Date(nowMs + 10_000).toISOString()
      const candFrame = {
        id: candFrameId,
        mimeType: 'image/jpeg',
        timestamp: obsIso,
        dataUrl: 'data:image/jpeg;base64,/9j/2gAA/9k=',
      }
      const confPerception = {
        version: 1 as const,
        robotId: 'fixture-robot',
        gatewayInstance: 'fixture-gateway',
        epoch: 1,
        frameCounter: 78,
        observedAt: obsIso,
        expiresAt: expIso,
        timeBasis: 'gateway_receipt' as const,
        backend: 'owlv2',
        model: 'owlv2-base',
        summary: 'Confirmed yellow duck',
        uncertainties: [],
        objects: [{
          label: 'yellow duck',
          score: 0.91,
          box: { x: 0.35, y: 0.42, width: 0.22, height: 0.28 },
          trackId: 'trk-duck-1',
        }],
      }
      const confFrame = {
        id: confFrameId,
        mimeType: 'image/jpeg',
        timestamp: confPerception.observedAt,
        dataUrl: 'data:image/jpeg;base64,/9j/2gAA/9k=',
        metadata: { recognition: confPerception },
      }

      // Step 1: initial acknowledgement BEFORE seeing anything + live preview inspection (inspect_frame=true)
      replies.push(
        toolCallReply([
          { id: 'call_sp_1', name: 'speak_aloud', args: { text: 'Scanning for the yellow duck.' } },
          { id: 'call_se_1', name: 'sense_environment', args: { inspect_frame: true } },
        ]),
      )
      const step1 = await f.run(undefined, { userMessage: 'Find the yellow duck.' })
      assert.equal(step1.status, 'waiting', step1.error?.stack)
      const execId = step1.executionId!

      const [searchRead] = core.dispatchEnvironmentVisualReads(f.observation.sessionId)
      assert.ok(searchRead, 'Expected freshPerception visual read')
      assert.equal(searchRead.operation, 'freshPerception')
      assert.equal(searchRead.includeVisual, true)
      core.recordEnvironmentVisualReadResult({
        ...searchRead,
        type: 'environment.visual.result',
        visual: candFrame,
        vision: {
          operation: 'freshPerception',
          frameId: candFrameId,
          perception: {
            version: 1,
            robotId: 'fixture-robot',
            gatewayInstance: 'fixture-gateway',
            epoch: 1,
            frameCounter: 77,
            observedAt: candFrame.timestamp,
            expiresAt: expIso,
            timeBasis: 'gateway_receipt',
            backend: 'rtdetrv2',
            model: 'rtdetrv2_r18vd',
            summary: 'Candidate yellow duck',
            uncertainties: [],
            objects: [{
              label: 'yellow duck',
              score: 0.62,
              box: { x: 0.5, y: 0.55, width: 0.14, height: 0.16 },
              trackId: 'trk-duck-1',
            }],
          },
        },
      } as any)
      await new Promise(resolve => setImmediate(resolve))

      // Step 2: speaks about candidate on frame 77 and captures 960P confirmation photo (frame 78)
      replies.push(
        toolCallReply([
          { id: 'call_sp_2', name: 'speak_aloud', args: { text: 'I spotted a yellow candidate ahead—taking a photo to confirm.' } },
          { id: 'call_se_2', name: 'sense_environment', args: { capture_photo: true } },
        ]),
      )
      const step2 = await f.run(execId)
      assert.equal(step2.status, 'waiting', step2.error?.stack)

      const [capCmd] = f.received.splice(0)
      assert.equal(capCmd.type, 'captureImage')
      f.complete(capCmd)
      core.publishEnvironmentObservation({
        ...f.observation,
        id: 'conf-obs-78',
        metadata: { actionId: capCmd.id },
        visual: { ...confFrame, metadata: { ...confFrame.metadata, actionId: capCmd.id } },
        state: {
          ...f.observation.state,
          locomotionMeasurement: {
            position: {
              available: true,
              source: 'moge2',
              frameId: confFrameId,
              observedAt: confFrame.timestamp,
              depthSpatial: {
                available: true,
                schema: 'ainekio-depth-grid-v1',
                rows: 8,
                columns: 8,
                values: new Array(64).fill(1.2),
                valid: new Array(64).fill(true),
              },
            },
          },
        },
      } as any, { username })

      // Step 3: confirms match citing evidence_frame_id=confFrameId
      replies.push(
        toolCallReply([{
          id: 'call_done_duck',
          name: 'complete_or_park_objective',
          args: {
            status: 'completed',
            summary: 'Confirmed yellow duck.',
            evidence_frame_id: confFrameId,
            speak_final: 'Confirmed—it is the yellow duck right ahead!',
          },
        }]),
      )
      const step3 = await f.run(execId)
      assert.equal(step3.status, 'completed', step3.error?.stack)

      const rawBufferJson = fs.readFileSync(getBufferPathForUser(username, 'conversation'), 'utf8')
      assert.equal(rawBufferJson.includes('data:image'), false, 'Zero base64 image bytes may be written to conversation-buffer-conversation.json')

      const convMsgs = loadBufferForUser(username, 'conversation').messages
      const msg1 = convMsgs.find(m => m.content === 'Scanning for the yellow duck.')!
      const msg2 = convMsgs.find(m => m.content === 'I spotted a yellow candidate ahead—taking a photo to confirm.')!
      const msg3 = convMsgs.find(m => m.content === 'Confirmed—it is the yellow duck right ahead!')!
      assert.ok(msg1 && msg2 && msg3, 'All three spoken steps must be in Conversation Buffer')
      assert.equal(msg1.meta?.cameraObservations, undefined, 'Pre-scan acknowledgement must not attach an unreferenced frame')
      assert.equal(msg2.meta?.cameraObservations?.[0]?.frameId, candFrameId)
      assert.equal(msg2.meta?.cameraObservations?.[0]?.detections?.[0]?.status, 'candidate')
      assert.equal(msg3.meta?.cameraObservations?.[0]?.frameId, confFrameId)
      assert.equal(msg3.meta?.cameraObservations?.[0]?.detections?.[0]?.status, 'confirmed')
      assert.equal(msg3.meta?.cameraObservations?.[0]?.depth?.rows, 8)
      assert.equal(msg3.meta?.cameraObservations?.[0]?.depth?.clearanceM, 1.2)

      // Binary frame endpoint serves exact saved JPEG to owner, denies guest and other users
      const okRes = await routeRequest({
        method: 'GET',
        path: `/api/executions/${encodeURIComponent(execId)}/frames/${encodeURIComponent(confFrameId)}`,
        user: { userId: username, username, role: 'owner', isAuthenticated: true },
      })
      assert.equal(okRes.status, 200)
      assert.equal(okRes.contentType, 'image/jpeg')
      assert.ok(Buffer.isBuffer(okRes.binary) && okRes.binary.length > 0)

      const guestRes = await routeRequest({
        method: 'GET',
        path: `/api/executions/${encodeURIComponent(execId)}/frames/${encodeURIComponent(confFrameId)}`,
        user: { userId: 'g', username: 'guest', role: 'guest', isAuthenticated: true },
      })
      assert.equal(guestRes.status, 403)

      const otherUserRes = await routeRequest({
        method: 'GET',
        path: `/api/executions/${encodeURIComponent(execId)}/frames/${encodeURIComponent(confFrameId)}`,
        user: { userId: 'other', username: 'someone-else', role: 'standard', isAuthenticated: true },
      })
      assert.equal(otherUserRes.status, 403)

      const freshOwner = 'fresh-owner-no-db'
      const freshDbPath = path.join(root, 'profiles', freshOwner, 'state', 'sessions', 'executions.sqlite')
      const missingRes = await routeRequest({
        method: 'GET',
        path: `/api/executions/missing-exec/frames/missing-frame`,
        user: { userId: freshOwner, username: freshOwner, role: 'owner', isAuthenticated: true },
      })
      assert.equal(missingRes.status, 404)
      assert.equal(fs.existsSync(freshDbPath), false, '404 lookup must not create an empty executions.sqlite DB')
    } finally { f.unsubscribe() }

    // Removing image-out from environment-mode.json disables chat thumbnails cleanly without breaking text replies
    const envPath = path.join(root, 'etc/cognitive-graphs/environment-mode.json')
    const savedEnvJson = fs.readFileSync(envPath, 'utf8')
    const fNoImg = fixture('no-image-out-body')
    try {
      const parsedEnv = JSON.parse(savedEnvJson)
      parsedEnv.nodes = parsedEnv.nodes.filter((n: any) => n.id !== 'image-out')
      parsedEnv.edges = parsedEnv.edges.filter((e: any) => e.source !== 'image-out' && e.target !== 'image-out')
      const graphWithoutImageOut = validateSvelteFlowGraph(parsedEnv)

      replies.push(
        toolCallReply([{ id: 'call_noimg_cap', name: 'sense_environment', args: { capture_photo: true } }]),
      )
      const work1 = manager.enqueue({ type: 'generic', handler: 'graph.resume', resource: 'local-llm', username, source: 'user', maxAttempts: 1, input: { requestId: randomUUID() } })
      assert.ok(manager.claim(work1.id))
      let res = await withGraphWork(work1, id => manager.attachExecution(work1.id, id), () => runDurableGraph({
        graph: graphWithoutImageOut,
        context: {
          username,
          userId: username,
          sessionId: fNoImg.observation.sessionId,
          userMessage: 'Check the desk without image-out.',
          cognitiveMode: 'environment',
          environmentObservation: fNoImg.observation,
          environmentObservationCurrent: true,
          recordPersonaMemory: false,
        },
      }), async input => manager.enqueue(input))
      manager.complete(work1.id, true, {})
      assert.equal(res.status, 'waiting', res.error?.stack)
      const noImgExecId = res.executionId!

      const [capNoImg] = fNoImg.received.splice(0)
      fNoImg.complete(capNoImg)
      core.publishEnvironmentObservation({
        ...fNoImg.observation,
        id: 'noimg-obs',
        metadata: { actionId: capNoImg.id },
        visual: { ...fNoImg.observation.visual!, id: 'noimg-frame', timestamp: new Date().toISOString(), metadata: { actionId: capNoImg.id } },
      }, { username })

      replies.push(
        toolCallReply([{
          id: 'call_noimg_done',
          name: 'complete_or_park_objective',
          args: { status: 'completed', summary: 'Checked desk.', evidence_frame_id: 'noimg-frame', speak_final: 'Desk checked without chat thumbnail.' },
        }]),
      )
      const work2 = manager.enqueue({ type: 'generic', handler: 'graph.resume', resource: `execution:${noImgExecId}`, username, source: 'user', maxAttempts: 1, input: { requestId: randomUUID() } })
      assert.ok(manager.claim(work2.id))
      res = await withGraphWork(work2, id => manager.attachExecution(work2.id, id), () => runDurableGraph({
        graph: graphWithoutImageOut,
        executionId: noImgExecId,
        context: {
          username,
          userId: username,
          sessionId: fNoImg.observation.sessionId,
          userMessage: 'Check the desk without image-out.',
          cognitiveMode: 'environment',
          environmentObservation: fNoImg.observation,
          environmentObservationCurrent: true,
          recordPersonaMemory: false,
        },
      }), async input => manager.enqueue(input))
      manager.complete(work2.id, true, {})
      assert.equal(res.status, 'completed', res.error?.stack)

      const noImgMsg = loadBufferForUser(username, 'conversation').messages.find(
        m => m.content === 'Desk checked without chat thumbnail.',
      )!
      assert.ok(noImgMsg, 'Text reply must still deliver when image-out node is removed')
      assert.equal(noImgMsg.meta?.cameraObservations, undefined, 'Removing image-out must disable chat thumbnails')
      const checkStore = openExecutionStore(username)
      try {
        assert.ok(checkStore.frame(noImgExecId, 'noimg-frame')?.dataUrl, 'execution_frames retention stays intact')
      } finally { checkStore.close() }
    } finally {
      fs.writeFileSync(envPath, savedEnvJson)
      fNoImg.unsubscribe()
    }
  })
})

test('C16: pre-motion locomotion reached settles final step as done=true without deadlocking environment_active_task_wait', async () => {
  const { environmentActiveTaskStepNode, environmentActiveTaskWaitNode } = await import('../nodes/environment/active-task.node.js')
  const sessionId = 'pre-motion-reached-body'
  const nowIso = new Date().toISOString()
  const expIso = new Date(Date.now() + 10_000).toISOString()
  const preReachedObs: EnvironmentObservation = {
    adapter: 'ainekio-gateway',
    environmentId: 'fixture-room',
    sessionId,
    timestamp: nowIso,
    capabilities: { actions: ['move', 'stop'], visual: true, movement: true },
    state: {
      body: { authenticated: true, cameraReady: true, robotId: 'fixture-robot' },
      gateway: { robots: { 'fixture-robot': { epoch: 1, connection_state: 'online' } } },
      locomotionMeasurement: {
        yaw: {
          available: true,
          source: 'body-imu',
          robotId: 'fixture-robot',
          referenceId: 'yaw-pre-reached',
          degrees: 10,
          uncertaintyDegrees: null,
          observedAt: nowIso,
          expiresAt: expIso,
        },
      },
    },
  }
  core.recordEnvironmentObservation(preReachedObs)

  const singleStepProgram = {
    steps: [{
      kind: 'action' as const,
      action: {
        type: 'move' as const,
        direction: 'left' as const,
        continuous: true,
        durationMs: 0,
        locomotionGoal: { kind: 'relativeTurn' as const, degrees: 5, tolerance: 8 },
      },
    }],
  }
  const taskDecision = {
    outcome: 'act' as const,
    objective: 'Fine turn 5 degrees.',
    completionCriteria: 'Turn completes.',
    reason: 'Pre-motion reached regression.',
    objectiveComplete: true,
    continuationPolicy: 'bounded' as const,
    requiredCompletionBasis: 'action_result' as const,
  }
  let waitCalled = false
  const execContext: any = {
    username,
    userId: username,
    activeProgram: singleStepProgram,
    activeTaskDecision: taskDecision,
    activeTaskSessionId: sessionId,
    graphExecution: {
      executionId: 'exec-pre-reached',
      occurrenceId: 'occ-pre-reached',
      task: () => null,
      recordTask: () => {},
      recordFrames: () => {},
      pendingEvents: () => [],
      dispatch: () => ({ effectId: 'eff-unused' }),
      waitForEvent: () => {
        waitCalled = true
        throw new Error('environment_active_task_wait must NOT enter waitForEvent after final pre-motion reached step')
      },
    },
  }

  const stepped = await environmentActiveTaskStepNode.execute({}, execContext, {})
  assert.equal(stepped.state.stepIndex, 1)
  assert.equal(stepped.state.done, true, 'Final step already reached before motion must set done=true')
  assert.equal(stepped.state.objectiveComplete, true)
  assert.equal(stepped.state.evidence.length, 1)

  const waited = await environmentActiveTaskWaitNode.execute({ state: stepped.state }, execContext, {})
  assert.equal(waitCalled, false, 'Wait node must exit cleanly instead of hanging in waitForEvent')
  assert.equal(waited.continue, false)
  assert.equal(waited.state.done, true)
})

test('Slice 2A: concurrent speak_aloud (8-11s) + move_body(walk/relative_turn) omits afterUtteranceId barrier, suppresses pre-actuation walk_update spam, and measures stall elapsed time strictly after wire actuation', async () => {
  const { embodiedToolDispatchNode } = await import('../nodes/environment/embodied-tool-dispatch.node.js')
  const { environmentActiveTaskStepNode, environmentActiveTaskWaitNode } = await import('../nodes/environment/active-task.node.js')

  const sessionId = 'ainekio-concurrent-speech-walk'
  const baseMs = Date.now() - 12_000
  const makeObs = (offsetMs: number, yMetres: number, frameCounter: number): EnvironmentObservation => ({
    adapter: 'ainekio-gateway',
    environmentId: 'fixture-room',
    sessionId,
    timestamp: new Date(baseMs + offsetMs).toISOString(),
    capabilities: {
      actions: ['move', 'stop', 'requestMotion', 'faceExpression'],
      expressionLibrary: [{ name: 'happy', label: 'Happy' }],
      visual: true,
      movement: true,
    },
    state: {
      adapterConnected: true,
      body: { authenticated: true, cameraReady: true, motionAvailable: true, speakerReady: true, robotId: 'ainekio-p4-e6ebe5' },
      gateway: { robots: { 'ainekio-p4-e6ebe5': { epoch: 2, connection_state: 'online', body_command_sequence: 10 } } },
      activeMovementUpdates: {
        version: 1,
        available: true,
        gatewayInstance: 'gw-slice2a',
        robotId: 'ainekio-p4-e6ebe5',
        epoch: 2,
        maxValidityMs: 2000,
        maxInFlight: 1,
        controls: ['speed', 'stride', 'rate', 'forward', 'turn'],
      },
      locomotionMeasurement: {
        position: {
          available: true,
          source: 'calibrated-ground-plane',
          robotId: 'ainekio-p4-e6ebe5',
          referenceId: 'ref-slice2a',
          xMetres: 0,
          yMetres,
          headingDegrees: 90,
          uncertaintyMetres: 0.03,
          frameCounter,
          frameId: `f-${frameCounter}`,
          observedAt: new Date(baseMs + offsetMs).toISOString(),
          expiresAt: new Date(baseMs + offsetMs + 25_000).toISOString(),
        } as any,
        yaw: {
          available: true,
          source: 'body-imu',
          robotId: 'ainekio-p4-e6ebe5',
          referenceId: 'yaw-slice2a',
          degrees: 0,
          uncertaintyDegrees: null,
          observedAt: new Date(baseMs + offsetMs).toISOString(),
          expiresAt: new Date(baseMs + offsetMs + 25_000).toISOString(),
        },
      },
    },
  })

  core.setEnvironmentBridgeEnabled(true)
  const initialObs = makeObs(0, 0, 1)
  core.recordEnvironmentObservation(initialObs)
  const unsubSession = core.subscribeEnvironmentActions(sessionId, () => {})
  try {

  // 1. Verify speak_aloud (9-10s utterance) + move_body (walk & relative_turn) never attach afterUtteranceId barriers
  const savedSpeechDisabled = speechDisabled
  speechDisabled = false
  try {
  for (const moveArgs of [
    { mode: 'walk', direction: 'forward', distance_m: 0.8 },
    { mode: 'relative_turn', direction: 'left', degrees: 45 },
  ]) {
    const dispatched: any[] = []
    const mockExec: any = {
      executionId: `exec-slice2a-${moveArgs.mode}`,
      occurrenceId: `occ-slice2a-${moveArgs.mode}`,
      events: () => [],
      pendingEvents: () => [],
      waitForEvent: () => { throw new Error('unexpected wait') },
      task: () => null,
      recordTask: () => {},
      recordFrames: () => {},
      dispatch: (intent: any) => {
        const effectId = `eff-${dispatched.length + 1}`
        dispatched.push({ ...intent, effectId })
        return { effectId }
      },
    }

    const longSpeech = 'Now let me wander across the studio floor and take a good look at everything around the workbench while we chat together.'
    const out = await embodiedToolDispatchNode.execute(
      {
        initialMessages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'Walk and talk' }],
        response: '',
        toolCalls: [
          {
            id: 'tc-face',
            type: 'function',
            function: { name: 'control_posture_or_expression', arguments: JSON.stringify({ kind: 'face_expression', expression: 'happy' }) },
          },
          {
            id: 'tc-speak',
            type: 'function',
            function: { name: 'speak_aloud', arguments: JSON.stringify({ text: longSpeech, mode: 'conversation' }) },
          },
          {
            id: 'tc-move',
            type: 'function',
            function: { name: 'move_body', arguments: JSON.stringify(moveArgs) },
          },
        ],
        observation: initialObs,
        sessionId,
        origin: 'human',
      },
      { username, graphExecution: mockExec } as any,
      {},
    )

    assert.equal(out.hasConversationSpeech, true)
    assert.equal(out.speechBeats.length, 1)
    const faceWork = dispatched.find(d => d.kind === 'coordinator_work' && d.payload?.input?.type === 'faceExpression')
    assert.equal(faceWork?.payload?.input?.coarticulation?.syncOn, 'speech_onset')
    const moveItem = out.dispatchState.pendingItems.find((p: any) => p.toolName === 'move_body')
    const moveStep = moveItem?.activeTaskProgram?.steps[0] as any
    assert.equal(moveStep?.kind, 'action')
    assert.equal(
      moveStep.action.coarticulation,
      undefined,
      `Closed-loop move_body(${moveArgs.mode}) must execute concurrently with speech without afterUtteranceId blocking`,
    )
  }
  } finally {
    speechDisabled = savedSpeechDisabled
  }

  // 2. Verify active-task gated actuation hold: 9.5s coarticulation gate dispatches ZERO walk_update commands
  // and NEVER triggers premature 3.6s Locomotion progress stalled self-cancellation before wire status:started
  const gatedDispatches: any[] = []
  const queuedEvents: any[] = []
  const program = {
    steps: [{
      kind: 'action' as const,
      action: {
        type: 'move' as const,
        gait: 'walk' as const,
        direction: 'forward' as const,
        speed: 80,
        continuous: true,
        durationMs: 0,
        coarticulation: {
          utteranceId: 'utt-gated-walk',
          executionId: 'exec-gated-walk',
          beatIndex: 0,
          syncOn: 'speech_onset' as const,
          armTimeoutMs: 900,
          sustainFaceUntilSpeechEnd: false,
        },
        locomotionGoal: { kind: 'distance' as const, direction: 'forward' as const, metres: 0.8, tolerance: 0.08 },
      },
    }],
  }
  const taskDecision = {
    outcome: 'act' as const,
    objective: 'Walk forward 0.8m while speaking.',
    completionCriteria: 'Walk reaches 0.8m.',
    reason: 'Concurrent walk and speech regression.',
    objectiveComplete: true,
    continuationPolicy: 'bounded' as const,
    requiredCompletionBasis: 'environment_state' as const,
  }
  const taskContext: any = {
    username,
    userId: username,
    activeProgram: program,
    activeTaskDecision: taskDecision,
    activeTaskSessionId: sessionId,
    graphExecution: {
      executionId: 'exec-gated-walk',
      occurrenceId: 'occ-gated-walk',
      task: () => null,
      recordTask: () => {},
      recordFrames: () => {},
      pendingEvents: () => [],
      dispatch: (intent: any) => {
        const effectId = `eff-gated-${gatedDispatches.length + 1}`
        gatedDispatches.push({ ...intent, effectId })
        return { effectId }
      },
      waitForEvent: () => {
        const ev = queuedEvents.shift()
        assert.ok(ev, 'Expected queued event for active-task wait')
        return ev
      },
    },
  }

  // Step 0: dispatches depthDemand first, then walk command
  let stepOut = await environmentActiveTaskStepNode.execute({}, taskContext, {})
  const depthDispatch = gatedDispatches.find(d => d.payload?.input?.vision?.operation === 'depthDemand')
  if (depthDispatch) {
    queuedEvents.push({
      eventId: 'ev-depth-ready',
      kind: 'work_result',
      payload: {
        effectId: depthDispatch.effectId,
        result: { state: 'completed', result: { vision: { locomotionMeasurement: initialObs.state!.locomotionMeasurement } } },
      },
    })
    const waitDepth = await environmentActiveTaskWaitNode.execute({ state: stepOut.state }, taskContext, {})
    stepOut = await environmentActiveTaskStepNode.execute({ state: waitDepth.state }, taskContext, {})
  }

  const moveDispatch = gatedDispatches.find(d => d.payload?.input?.type === 'move' && !d.payload?.input?.movementUpdate)
  assert.ok(moveDispatch, 'Expected primary move command dispatch')
  assert.equal(stepOut.state.coarticulationGated, true)

  // Gateway sends transport-level `accepted` while still parked in `await_actuation_gate` (`coarticulationGated: true`)
  queuedEvents.push({
    eventId: 'ev-move-accepted-gated',
    kind: 'action_accepted',
    actionId: moveDispatch.actionId,
    payload: {
      feedback: {
        id: 'fb-accepted-gated',
        actionId: moveDispatch.actionId,
        type: 'accepted',
        message: 'accepted',
        timestamp: new Date(baseMs + 50).toISOString(),
        data: { command: 'move', coarticulationGated: true, actuating: false },
      },
    },
  })
  let waitOut = await environmentActiveTaskWaitNode.execute({ state: stepOut.state }, taskContext, {})
  assert.equal(waitOut.state.accepted, true)
  assert.equal(waitOut.state.coarticulationGated, true)
  assert.equal(waitOut.state.actuationStartedAtMs, undefined)

  // Simulate 9.5 seconds of stationary observations (8 frames at y=0) while still gated on speech
  for (let i = 1; i <= 8; i += 1) {
    const gatedObs = makeObs(i * 1_200, 0, i + 1)
    core.recordEnvironmentObservation(gatedObs)
    stepOut = await environmentActiveTaskStepNode.execute({ state: waitOut.state }, taskContext, {})
    assert.equal(stepOut.state.locomotion?.incomplete, undefined, `Must not stall at ${i * 1.2}s while coarticulationGated`)
    assert.equal(stepOut.state.cancellationRequestedAt, undefined)
    const walkUpdatesWhileGated = gatedDispatches.filter(d => Boolean(d.payload?.input?.movementUpdate))
    assert.equal(walkUpdatesWhileGated.length, 0, 'Must NOT dispatch walk_update before locomotion wire actuation starts')
    waitOut = { state: stepOut.state, continue: true } as any
  }

  // Now wire actuation starts: Gateway emits `status` (`actuating: true`, `sequence: 11`)
  queuedEvents.push({
    eventId: 'status:fb-wire-started',
    kind: 'physical_result',
    actionId: moveDispatch.actionId,
    payload: {
      feedback: {
        id: 'fb-wire-started',
        actionId: moveDispatch.actionId,
        type: 'status',
        message: 'started',
        timestamp: new Date(baseMs + 9_700).toISOString(),
        data: { command: 'move', phase: 'started', coarticulationGated: false, actuating: true, sequence: 11 },
      },
    },
  })
  waitOut = await environmentActiveTaskWaitNode.execute({ state: stepOut.state }, taskContext, {})
  assert.equal(waitOut.state.coarticulationGated, undefined)
  assert.equal(typeof waitOut.state.actuationStartedAtMs, 'number')

  // Immediately after wire actuation starts, walk_update steering dispatches and locomotion advances without premature stall
  const movingObs = makeObs(10_200, 0.35, 20)
  core.recordEnvironmentObservation(movingObs)
  stepOut = await environmentActiveTaskStepNode.execute({ state: waitOut.state }, taskContext, {})
  assert.equal(stepOut.state.locomotion?.incomplete, undefined)
  const walkUpdatesAfterStart = gatedDispatches.filter(d => Boolean(d.payload?.input?.movementUpdate))
  assert.equal(walkUpdatesAfterStart.length, 1, 'Expected walk_update once wire actuation is active')
  } finally {
    unsubSession()
  }
})
