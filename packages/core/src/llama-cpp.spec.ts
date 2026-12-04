import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, afterEach, beforeEach, mock, test } from 'node:test'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-llama-cpp-'))
process.env.METAHUMAN_ROOT = root
fs.mkdirSync(path.join(root, 'etc'), { recursive: true })
// Observe the systemd launch boundary without starting installed services or models.
fs.mkdirSync(path.join(root, 'bin'), { recursive: true })
const launches = path.join(root, 'launches.jsonl')
fs.writeFileSync(path.join(root, 'bin/llama-cpp-services'), `#!/usr/bin/env python3
import json, sys
from pathlib import Path
with (Path(__file__).parent.parent / 'launches.jsonl').open('a') as output:
    output.write(json.dumps(sys.argv[1:]) + chr(10))
`, { mode: 0o755 })
const { setAuditEnabled } = await import('./audit.js')
const { OllamaClient } = await import('./ollama.js')
setAuditEnabled(false)
const { eventBus } = await import('./infrastructure/event-bus/client.js')
const { callLlamaCpp, clearLlamaCppCaches, embedWithLlamaCpp, getLlamaCppStatus, DEFAULT_LLAMA_CPP_CONFIG } = await import('./providers/llama-cpp.js')
const { saveBackendConfig, loadBackendConfig, getBackendStatus, ensureBackendRunning, startAssignedModelServices, getLoadedModelContextSize } = await import('./llm-backend.js')
const { resolveModel, resolveModelById, resolveModelForCognitiveMode, invalidateModelCache, MODEL_ROLES } = await import('./model-resolver.js')
const { getProfilePaths } = await import('./path-builder.js')
const { callProvider } = await import('./providers/bridge.js')
const { handleGetModelRegistry, handleAssignModelRole } = await import('./api/handlers/model-registry.js')
const { handleSetLlmBackendConfig } = await import('./api/handlers/llm-backend-config.js')
eventBus.disconnect()
const fetchOriginal = globalThis.fetch
let respond: typeof fetch
let rawHandler: ((request: IncomingMessage, response: ServerResponse) => void) | undefined
const endpoints: string[] = []
const servers: ReturnType<typeof createServer>[] = []
for (let index = 0; index < 4; index++) {
  const server = createServer((request, response) => {
    if (rawHandler) { rawHandler(request, response); return }
    void (async () => {
      let body = ''
      for await (const chunk of request) body += chunk
      const result = await respond(`${endpoints[index]}${request.url}`, {
        method: request.method, ...(body ? { body } : {}),
      })
      response.writeHead(result.status, Object.fromEntries(result.headers))
      response.end(Buffer.from(await result.arrayBuffer()))
    })().catch(error => { response.writeHead(503); response.end(error.message) })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  endpoints.push(`http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`)
  servers.push(server)
}
let ollamaStartAttempts = 0
beforeEach(() => {
  ollamaStartAttempts = 0
  mock.method(OllamaClient.prototype, 'startService', async () => {
    ollamaStartAttempts++
    throw new Error('This fixture must not start a host Ollama service')
  })
})
afterEach(() => {
  globalThis.fetch = fetchOriginal; rawHandler = undefined; mock.restoreAll(); clearLlamaCppCaches()
  assert.equal(ollamaStartAttempts, 0, 'Serving readiness must be supplied by this test fixture')
})
after(async () => {
  eventBus.disconnect()
  await Promise.all(servers.map(server => new Promise<void>(resolve => {
    server.closeAllConnections(); server.close(() => resolve())
  })))
  fs.rmSync(root, { recursive: true, force: true })
})

const config = { ...DEFAULT_LLAMA_CPP_CONFIG, endpoint: endpoints[0], model: 'fixture-model', capabilities: ['text', 'image'] as Array<'text' | 'image'> }
const messages = [{ role: 'user' as const, content: 'Synthetic greeting' }]
const imageMessages = [{ role: 'user' as const, content: [
  { type: 'text' as const, text: 'Describe this synthetic image' },
  { type: 'image_url' as const, image_url: { url: 'data:image/png;base64,AAAA' } },
] }]
const success = { model: config.model, choices: [{ message: { content: 'OK', reasoning_content: 'Reason' }, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } }
const requests: { url: string; body?: any }[] = []
function healthyFetch() {
  requests.length = 0
  respond = async (url, init) => {
    requests.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined })
    if (new URL(String(url)).pathname === '/lora-adapters') return Response.json([])
    if (String(url).endsWith('/health')) return Response.json({ status: 'ok' })
    if (String(url).endsWith('/v1/models')) return Response.json({ data: [{ id: config.model }] })
    if (String(url).endsWith('/v1/chat/completions')) return Response.json(success)
    throw new Error(`Unexpected transport: ${String(url)}`)
  }
}

test('preserves text/image messages, structured output, options and token usage', async () => {
  healthyFetch()
  const schema = { type: 'object', properties: { answer: { type: 'string' } } }
  const result = await callLlamaCpp(config, imageMessages, { maxTokens: 32, temperature: 0, jsonSchema: schema })
  assert.equal(result.provider, 'llama-cpp')
  assert.equal(result.content, 'OK')
  assert.equal(result.thinking, 'Reason')
  assert.deepEqual(result.usage, { promptTokens: 4, completionTokens: 2, totalTokens: 6 })
  assert.deepEqual(requests[0].body.messages, imageMessages)
  assert.deepEqual(requests[0].body.response_format.json_schema.schema, schema)
  assert.equal(requests[0].body.temperature, 0)
  assert.equal(requests[0].body.max_tokens, 32)
  assert.equal(requests[0].body.chat_template_kwargs.enable_thinking, false)
  await callLlamaCpp(config, messages, { format: 'json' })
  assert.deepEqual(requests[1].body.response_format, { type: 'json_object', schema: { type: 'object' } })
})

test('unlimited generation survives defaults, explicit options and saved backend config', async () => {
  healthyFetch()
  await callLlamaCpp(config, messages)
  assert.equal(requests[0].body.max_tokens, -1)
  await callLlamaCpp({ ...config, maxTokens: 32 }, messages, { maxTokens: -1 })
  assert.equal(requests[1].body.max_tokens, -1)
  assert.deepEqual(requests[1].body.messages, messages)
  saveBackendConfig({ llamaCpp: { ...config, maxTokens: -1 } })
  assert.equal(loadBackendConfig(true).llamaCpp.maxTokens, -1)
  await assert.rejects(callLlamaCpp(config, messages, { maxTokens: -2 }), /output tokens/)
  assert.equal(requests.length, 2)
})

test('per-model JSON-object mode overrides native schema constraint without changing other models', async () => {
  healthyFetch()
  const schema = { type: 'object', properties: { needsAction: { type: 'boolean' } } }
  await callLlamaCpp(config, messages, { jsonSchema: schema, jsonSchemaMode: 'json-object' })
  assert.deepEqual(requests[0].body.response_format, { type: 'json_object', schema: { type: 'object' } })
  await callLlamaCpp(config, messages, { jsonSchema: schema })
  assert.deepEqual(requests[1].body.response_format, {
    type: 'json_schema', json_schema: { name: 'response', schema },
  })
})

test('rejects unsupported images, invalid endpoints and invalid budgets before transport', async () => {
  healthyFetch()
  await assert.rejects(callLlamaCpp({ ...config, capabilities: ['text'] }, imageMessages), /image input/)
  await assert.rejects(callLlamaCpp({ ...config, endpoint: 'file:///tmp/model' }, messages), /HTTP/)
  await assert.rejects(callLlamaCpp({ ...config, endpoint: 'http://localhost:8080/v1' }, messages), /root URL/)
  await assert.rejects(callLlamaCpp(config, messages, { maxTokens: config.contextWindow }), /context window/)
  await assert.rejects(callLlamaCpp(config, [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.test/private' } }] }]), /data URL/)
  assert.equal(requests.length, 0)
})

test('HTTP errors, malformed responses and absent model are reported without fallback', async () => {
  respond = async () => new Response('model unavailable', { status: 503 })
  await assert.rejects(callLlamaCpp(config, messages), /HTTP 503/)
  respond = async () => new Response('not JSON')
  await assert.rejects(callLlamaCpp(config, messages), /invalid JSON/)
  respond = async () => Response.json({ choices: [{ message: { content: '' } }] })
  await assert.rejects(callLlamaCpp(config, messages), /no assistant text/)
  respond = async url => Response.json(String(url).endsWith('/health') ? { status: 'ok' } : { data: [{ id: 'different-model' }] })
  assert.match((await getLlamaCppStatus(config)).error!, /not serving/)
})

test('cancellation is honored before transport and while consuming the body', async () => {
  healthyFetch()
  const before = new AbortController()
  before.abort(new Error('cancelled before request'))
  await assert.rejects(callLlamaCpp(config, messages, { signal: before.signal }), /cancelled before/)
  assert.equal(requests.length, 0)
  for (const writeBody of [false, true]) {
    const during = new AbortController()
    rawHandler = (_request, response) => {
      if (writeBody) { response.writeHead(200); response.write('{') }
      setImmediate(() => during.abort(new Error('cancelled during request')))
    }
    await assert.rejects(callLlamaCpp(config, messages, { signal: during.signal }), /cancelled during request/)
  }
})

test('inference has no provider deadline and retains caller cancellation', async () => {
  healthyFetch()
  const deadlines: number[] = []
  const timeout = AbortSignal.timeout
  mock.method(AbortSignal, 'timeout', (ms: number) => { deadlines.push(ms); return timeout(ms) })
  const caller = new AbortController()
  assert.equal((await callLlamaCpp(config, messages, { signal: caller.signal })).content, 'OK')
  assert.equal((await callLlamaCpp(config, messages)).content, 'OK')
  assert.deepEqual(deadlines, [], 'Inference must not manufacture a wall-clock deadline')
})

test('native response aliases must match the advertised selected deployment', async () => {
  for (const advertised of [true, false]) {
    clearLlamaCppCaches()
    respond = async url => new URL(String(url)).pathname === '/v1/models'
      ? Response.json({ data: [{ id: 'canonical-name', aliases: advertised ? [config.model] : ['another-model'] }] })
      : Response.json({ ...success, model: 'canonical-name' })
    if (advertised) assert.equal((await callLlamaCpp(config, messages)).model, config.model)
    else await assert.rejects(callLlamaCpp(config, messages), /different model/)
  }
})

test('sleeping native router stays available through non-loading discovery and exact aliases', async () => {
  const paths: string[] = []
  respond = async url => {
    const route = new URL(String(url)).pathname
    paths.push(route)
    if (route === '/health') return Response.json({ status: 'ok' })
    if (route === '/v1/models') return Response.json({ data: [{ id: 'canonical-name', aliases: [config.model], status: { value: 'unloaded' } }] })
    throw Error(`Health must not wake a model through ${route}`)
  }
  assert.deepEqual(await getLlamaCppStatus(config), { running: true })
  assert.deepEqual(paths, ['/health', '/v1/models'])
})

test('sequential native router calls use dedicated HTTP connections', async () => {
  const sockets = new Set<unknown>()
  rawHandler = (request, response) => {
    assert.equal(request.headers.connection, 'close')
    sockets.add(request.socket)
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify(success))
  }
  for (let index = 0; index < 3; index++) await callLlamaCpp(config, messages)
  assert.equal(sockets.size, 3)
})

test('native embeddings preserve complete input, model identity and vectors without a health probe or inference deadline', async () => {
  const text = 'fixture '.repeat(8000)
  const expected = [0.1, -0.2, 0.3]
  const deadlines: number[] = []
  const timeout = AbortSignal.timeout
  mock.method(AbortSignal, 'timeout', (ms: number) => { deadlines.push(ms); return timeout(ms) })
  rawHandler = (request, response) => {
    void (async () => {
      assert.equal(request.url, '/v1/embeddings')
      let body = ''
      for await (const chunk of request) body += chunk
      assert.deepEqual(JSON.parse(body), { model: 'embedding-fixture', input: text, encoding_format: 'float' })
      response.end(JSON.stringify({ data: [{ index: 0, embedding: expected }] }))
    })().catch(error => { response.writeHead(500); response.end(String(error)) })
  }
  assert.deepEqual(await embedWithLlamaCpp(text, { endpoint: config.endpoint, model: 'embedding-fixture' }), expected)
  assert.deepEqual(deadlines, [])
  rawHandler = (_request, response) => { response.writeHead(503); response.end('model unavailable') }
  await assert.rejects(embedWithLlamaCpp(text, config), /model unavailable/)
  const caller = new AbortController()
  rawHandler = () => { setImmediate(() => caller.abort(new Error('cancelled embedding'))) }
  await assert.rejects(embedWithLlamaCpp(text, config, caller.signal), /cancelled embedding/)
})

const bodyRepository = fileURLToPath(new URL('../../../../Ainekio/', import.meta.url))
test('MetaHuman and standalone Freestyle share one API with concurrent model and adapter isolation', {
  skip: !fs.existsSync(path.join(bodyRepository, 'experiments/freestyle/generator.py')),
}, async () => {
  const contract = path.join(root, 'freestyle-contract')
  fs.mkdirSync(contract, { recursive: true })
  fs.writeFileSync(path.join(contract, 'system.txt'), 'test system')
  fs.writeFileSync(path.join(contract, 'tools.json'), '[]')
  const received: any[] = []
  const pending: ServerResponse[] = []
  rawHandler = (request, response) => {
    void (async () => {
      const url = new URL(request.url!, config.endpoint)
      response.setHeader('Content-Type', 'application/json')
      if (url.pathname === '/lora-adapters') {
        assert.equal(url.searchParams.get('model'), 'brain')
        response.end(JSON.stringify([{ id: 7, path: '/brain-adapter.gguf', scale: 0 }]))
        return
      }
      assert.equal(url.pathname, '/v1/chat/completions')
      let body = ''
      for await (const chunk of request) body += chunk
      received.push(JSON.parse(body))
      pending.push(response)
      // Both real clients must reach the server before either request finishes.
      if (pending.length === 2) for (let i = 0; i < pending.length; i++) {
        pending[i].end(JSON.stringify({ ...success, model: received[i].model,
          choices: [{ finish_reason: 'stop', message: { content: received[i].model === 'motion' ? '[]' : 'OK' } }] }))
      }
    })().catch(error => { response.writeHead(500); response.end(String(error)) })
  }
  const [brain, motion] = await Promise.all([
    callLlamaCpp({ ...config, model: 'brain' }, messages, { lora: [{ path: '/brain-adapter.gguf', scale: 1 }] }),
    promisify(execFile)('python3', ['-c', `
import asyncio, json, sys
from experiments.freestyle.generator import Generator
async def main():
    generator = Generator(sys.argv[1] + '/v1', 'motion', sys.argv[2])
    result = await generator.async_generate('new', history=[{'note': 'x' * 1100000}])
    print(json.dumps(result['program']))
asyncio.run(main())
`, config.endpoint, contract], { cwd: bodyRepository }),
  ])
  assert.equal(brain.model, 'brain')
  assert.deepEqual(JSON.parse(motion.stdout), [])
  assert.deepEqual(received.find(body => body.model === 'brain').lora, [{ id: 7, scale: 1 }])
  const body = received.find(body => body.model === 'motion')
  assert.deepEqual(body.lora, [])
  assert.equal(Object.hasOwn(body, 'max_tokens'), false)
  assert.equal(JSON.parse(body.messages[1].content).history[0].note.length, 1100000)
  // A failed connection is reported; reconnect uses the same selected host/model.
  rawHandler = (_request, response) => { response.destroy() }
  await assert.rejects(callLlamaCpp({ ...config, model: 'brain' }, messages), /failed/)
  rawHandler = undefined
  healthyFetch()
  assert.equal((await callLlamaCpp(config, messages)).content, 'OK')
})

test('adapter cold loading keeps the selected model and caller cancellation without a health deadline', async () => {
  const deadlines: number[] = []
  const timeout = AbortSignal.timeout
  mock.method(AbortSignal, 'timeout', (ms: number) => { deadlines.push(ms); return timeout(ms) })
  const caller = new AbortController()
  rawHandler = (request, _response) => {
    assert.equal(request.url, `/lora-adapters?model=${encodeURIComponent(config.model)}`)
    setImmediate(() => caller.abort(new Error('cancelled cold load')))
  }
  await assert.rejects(callLlamaCpp(config, messages, {
    lora: [{ path: '/fixture.gguf', scale: 1 }], signal: caller.signal,
  }), /cancelled cold load/)
  assert.deepEqual(deadlines, [])
})

test('health timeout covers a stalled body and reports offline', async () => {
  rawHandler = (_request, response) => { response.writeHead(200); response.write('{') }
  const result = await getLlamaCppStatus(config)
  assert.equal(result.running, false)
  assert.match(result.error!, /timed out/)
})

test('a broken response body reports failure rather than partial success', async () => {
  rawHandler = (_request, response) => {
    response.writeHead(200, { 'Content-Length': '1000' }); response.write('{')
    setImmediate(() => response.destroy())
  }
  await assert.rejects(callLlamaCpp(config, messages), /failed/)
})

test('backend config validates at its owner, disables other startup flags, and resolves live status', async () => {
  healthyFetch()
  saveBackendConfig({ activeBackend: 'llama-cpp', preferredLocalBackend: 'llama-cpp', llamaCpp: config })
  assert.equal(loadBackendConfig(true).ollama.autoStart, false)
  assert.throws(() => saveBackendConfig({ llamaCpp: { ...config, maxTokens: -2 } }), /maxTokens/)
  assert.equal(loadBackendConfig(true).llamaCpp.maxTokens, config.maxTokens)
  assert.equal((await getBackendStatus()).resolvedBackend, 'llama-cpp')
  assert.equal((await ensureBackendRunning()).running, true)
  saveBackendConfig({ activeBackend: 'auto' })
  assert.equal((await getBackendStatus()).resolvedBackend, 'llama-cpp')
  assert(requests.every(r => r.url.startsWith(config.endpoint)))
})

test('settings API accepts llama.cpp and rejects bad values or non-owner edits', async () => {
  const request = { method: 'PUT', user: { isAuthenticated: true, username: 'fixture', role: 'owner' }, body: { activeBackend: 'llama-cpp', llamaCpp: config } }
  assert.equal((await handleSetLlmBackendConfig(request as any)).status, 200)
  assert.equal((await handleSetLlmBackendConfig({ ...request, body: { llamaCpp: { maxTokens: 0 } } } as any)).status, 400)
  assert.equal((await handleSetLlmBackendConfig({ ...request, user: { ...request.user, role: 'standard' } } as any)).status, 403)
})

test('saved role assignments survive unrelated deployment backend settings', async () => {
  healthyFetch()
  saveBackendConfig({ activeBackend: 'llama-cpp', llamaCpp: config })
  const profile = getProfilePaths('fixture')
  fs.mkdirSync(profile.etc, { recursive: true })
  const file = path.join(profile.etc, 'models.json')
  const registry = { version: '1.0.0', description: 'Synthetic registry', defaults: { orchestrator: 'old', embedder: 'embed', coder: 'cloud' },
    models: {
      old: { provider: 'ollama', model: 'desktop-model', roles: ['orchestrator'], options: {}, capabilities: ['text'] },
      embed: { provider: 'llama-cpp', model: 'embedding', roles: ['embedder'], options: {} },
      cloud: { provider: 'runpod_serverless', model: 'cloud-model', roles: ['coder'], options: {} },
    } }
  fs.writeFileSync(file, JSON.stringify(registry))
  const resolved = resolveModel('orchestrator', undefined, 'fixture')
  assert.equal(resolved.provider, 'ollama')
  assert.equal(resolved.model, 'desktop-model')
  assert.equal(resolveModelById('old', 'fixture').model, 'desktop-model')
  assert.equal(resolveModelById('old', 'fixture').provider, 'ollama')
  assert.deepEqual(resolved.capabilities, ['text'])
  assert.equal(resolveModelForCognitiveMode('environment', 'environmentActionSelector', 'fixture').provider, 'ollama')
  assert.equal(resolveModel('embedder', undefined, 'fixture').provider, 'llama-cpp')
  assert.equal(resolveModel('coder', undefined, 'fixture').provider, 'runpod_serverless')
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).models.old.model, 'desktop-model')
  for (const provider of ['local', 'llama-cpp'] as const) {
    const result = await callProvider(provider, imageMessages, { model: config.model, modelCapabilities: ['text', 'image'] })
    assert.equal(result.provider, 'llama-cpp')
  }
  assert(requests.every(request => request.url.startsWith(config.endpoint)))
  const inventory = await handleGetModelRegistry({ method: 'GET', user: { username: 'fixture', isAuthenticated: true }, query: {} } as any)
  assert.equal(inventory.status, 200)
  const data = inventory.data as any
  assert.equal(data.localModel.provider, 'llama-cpp')
  const servedModel = data.modelCategories.local.find((model: any) => model.model === config.model)
  assert.ok(servedModel)
  assert(!servedModel.aliases.includes('old'))
  respond = async () => { throw new Error('server disconnected') }
  await assert.rejects(callProvider('llama-cpp', messages, {}), /[Nn]o.*backend|offline|not.*running|unavailable|disconnected/)
})

test('role-selected llama.cpp deployment preserves model, endpoint and request adapters', async () => {
  const selected = 'specialist'
  respond = async (url, init) => {
    if (String(url).includes('/lora-adapters')) {
      return Response.json([{ id: 1, path: '/models/specialist.gguf', scale: 0 }])
    }
    assert.equal(String(url), `${endpoints[1]}/v1/chat/completions`)
    const body = JSON.parse(String(init?.body))
    assert.equal(body.model, selected)
    assert.deepEqual(body.lora, [{ id: 1, scale: 0.8 }])
    return Response.json({ ...success, model: selected })
  }
  const result = await callProvider('llama-cpp', messages, {
    model: selected, endpoint: endpoints[1],
    modelCapabilities: ['text'], lora: [{ path: '/models/specialist.gguf', scale: 0.8 }],
  })
  assert.equal(result.model, selected)
})

test('explicit registry selection carries its JSON-object mode through the model router', async () => {
  const { callLLM } = await import('./model-router.js')
  const file = path.join(getProfilePaths('fixture').etc, 'models.json')
  const registry = JSON.parse(fs.readFileSync(file, 'utf8'))
  const id = 'llama-cpp.synthetic-json-model'
  registry.models[id] = {
    provider: 'llama-cpp', model: 'synthetic-json-model', adapters: [], roles: [], capabilities: ['text'],
    description: 'Synthetic intent model',
    options: { endpoint: endpoints[3], contextWindow: 4096, jsonSchemaMode: 'json-object' },
  }
  fs.writeFileSync(file, JSON.stringify(registry))
  const schema = { type: 'object', properties: { needsAction: { type: 'boolean' } } }
  respond = async (url, init) => {
    assert.equal(String(url), `${endpoints[3]}/v1/chat/completions`)
    const body = JSON.parse(String(init?.body))
    assert.equal(body.model, 'synthetic-json-model')
    assert.deepEqual(body.response_format, { type: 'json_object', schema: { type: 'object' } })
    return Response.json({ ...success, model: 'synthetic-json-model' })
  }
  const result = await callLLM({ role: 'orchestrator', modelId: id, userId: 'fixture',
    cognitiveMode: 'environment', messages, options: { format: 'json', jsonSchema: schema } })
  assert.equal(result.modelId, id)
})

test('assigning a discovered model persists the role and invalidates cached resolution', async () => {
  healthyFetch()
  const file = path.join(getProfilePaths('fixture').etc, 'models.json')
  const before = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.throws(() => resolveModelForCognitiveMode('environment', 'persona', 'fixture'), /No default model/)
  const result = await handleAssignModelRole({ user: { username: 'fixture', isAuthenticated: true },
    body: { role: 'persona', modelId: `llama-cpp.${config.model}`, cognitiveMode: 'environment' } } as any)
  assert.equal(result.status, 200)
  const after = JSON.parse(fs.readFileSync(file, 'utf8'))
  assert.deepEqual(after.defaults, before.defaults)
  assert.equal(after.cognitiveModeMappings.environment.persona, `llama-cpp.${config.model}`)
  assert.equal(resolveModelForCognitiveMode('environment', 'persona', 'fixture').id, `llama-cpp.${config.model}`)
})

test('saved specialist role changes reach the newly assigned endpoint and adapters on the next call', async () => {
  const { callLLM } = await import('./model-router.js')
  const file = path.join(getProfilePaths('fixture').etc, 'models.json')
  const registry = JSON.parse(fs.readFileSync(file, 'utf8'))
  for (const [index, name] of ['intent-v1', 'intent-v2'].entries()) {
    registry.models[name] = { provider: 'llama-cpp', model: name, roles: ['orchestrator'], capabilities: ['text'],
      options: { endpoint: endpoints[index + 1], lora: [{ path: `/models/${name}.gguf`, scale: 0.8 }] } }
  }
  fs.writeFileSync(file, JSON.stringify(registry))
  const dispatched: any[] = []
  respond = async (url, init) => {
    const target = String(url)
    if (target.includes('/lora-adapters')) {
      return Response.json([
        { id: 0, path: '/models/intent-v1.gguf', scale: 0 },
        { id: 1, path: '/models/intent-v2.gguf', scale: 0 },
      ])
    }
    assert(target.endsWith('/v1/chat/completions'))
    const body = JSON.parse(String(init?.body))
    dispatched.push({ url: target, model: body.model, lora: body.lora })
    return Response.json({ ...success, model: body.model })
  }
  for (const name of ['intent-v1', 'intent-v2']) {
    const result = await handleAssignModelRole({ user: { username: 'fixture', isAuthenticated: true },
      body: { role: 'orchestrator', modelId: name, cognitiveMode: 'environment' } } as any)
    assert.equal(result.status, 200)
    const resolved = resolveModelForCognitiveMode('environment', 'orchestrator', 'fixture')
    assert.equal(resolved.model, name)
    const response = await callLLM({ userId: 'fixture', role: 'orchestrator', cognitiveMode: 'environment', messages })
    assert.equal(response.model, name)
  }
  assert.deepEqual(dispatched, [
    { url: `${endpoints[1]}/v1/chat/completions`, model: 'intent-v1', lora: [{ id: 0, scale: 0.8 }] },
    { url: `${endpoints[2]}/v1/chat/completions`, model: 'intent-v2', lora: [{ id: 1, scale: 0.8 }] },
  ])
  // A separate server process cannot call this process's invalidation function.
  const externalUpdate = JSON.parse(fs.readFileSync(file, 'utf8'))
  externalUpdate.cognitiveModeMappings.environment.orchestrator = 'intent-v1'
  fs.writeFileSync(`${file}.updated`, JSON.stringify(externalUpdate))
  fs.renameSync(`${file}.updated`, file)
  assert.equal(resolveModelForCognitiveMode('environment', 'orchestrator', 'fixture').model, 'intent-v1')
  assert.equal(resolveModelForCognitiveMode('environment', 'persona', 'fixture').model, config.model);
  fs.writeFileSync(file, JSON.stringify(registry))
})

test('router honors Ollama selections by ID and role while the deployment default is llama.cpp', async t => {
  t.mock.method(OllamaClient.prototype, 'isRunning', async () => true)
  const { callLLM } = await import('./model-router.js')
  const dispatched: string[] = []
  respond = async (url, init) => {
    const route = String(url)
    if (route.endsWith('/api/version')) return Response.json({ version: 'fixture' })
    if (route.endsWith('/api/ps')) return Response.json({ models: [{ name: 'desktop-model' }] })
    if (route.endsWith('/api/chat')) {
      const body = JSON.parse(String(init?.body))
      dispatched.push(body.model)
      return Response.json({ model: body.model, message: { role: 'assistant', content: 'small response' }, done: true })
    }
    if (route.endsWith('/health')) return Response.json({ status: 'ok' })
    if (route.endsWith('/v1/models')) return Response.json({ data: [{ id: config.model }] })
    if (route.endsWith('/v1/chat/completions')) {
      dispatched.push(JSON.parse(String(init?.body)).model)
      return Response.json(success)
    }
    throw new Error(`Unexpected route: ${route}`)
  }
  globalThis.fetch = (url, init) => respond(url, init)
  const small = await callLLM({ modelId: 'old', userId: 'fixture', role: 'orchestrator', cognitiveMode: 'environment', messages })
  const inherited = await callLLM({ userId: 'fixture', role: 'orchestrator', cognitiveMode: 'environment', messages })
  assert.equal(small.provider, 'ollama')
  assert.equal(small.model, 'desktop-model')
  assert.equal(inherited.provider, 'ollama')
  assert.equal(inherited.model, 'desktop-model')
  assert.deepEqual(dispatched, ['desktop-model', 'desktop-model'])
  await assert.rejects(callLLM({ modelId: 'old', userId: 'fixture', role: 'persona', messages: imageMessages }), /not configured for image/)
  assert.equal(dispatched.length, 2)
})

test('opening model inventory does not load registered local adapters', async () => {
  healthyFetch()
  saveBackendConfig({ activeBackend: 'llama-cpp', llamaCpp: config })
  const response = await handleGetModelRegistry({ method: 'GET', path: '/api/model-registry',
    query: { cognitiveMode: 'environment' },
    user: { username: 'fixture', userId: 'fixture', role: 'owner', isAuthenticated: true },
  } as any)
  assert.equal(response.status, 200)
  assert.equal(requests.some(request => new URL(request.url).pathname === '/lora-adapters'), false)
  assert.equal(requests.some(request => new URL(request.url).pathname === '/v1/chat/completions'), false)
})

test('named llama.cpp adapter selection resolves the current server ID after reload', async () => {
  respond = async (url, init) => {
    if (new URL(String(url)).pathname === '/lora-adapters') return Response.json([{ id: 7, path: '/models/specialist.gguf', scale: 0 }])
    assert.deepEqual(JSON.parse(String(init?.body)).lora, [{ id: 7, scale: 1 }])
    return Response.json(success)
  }
  await callLlamaCpp(config, messages, { lora: [{ path: '/models/specialist.gguf', scale: 1 }] })
  await assert.rejects(callLlamaCpp(config, messages, { lora: [{ path: '/models/missing.gguf', scale: 1 }] }), /not loaded/)
})

test('graph Reasoning overrides model defaults per call and preserves prompts and final output', async () => {
  healthyFetch()
  saveBackendConfig({ activeBackend: 'llama-cpp', llamaCpp: { ...config, enableThinking: true } })
  const profile = getProfilePaths('reasoning-fixture')
  fs.mkdirSync(profile.etc, { recursive: true })
  fs.writeFileSync(path.join(profile.etc, 'models.json'), JSON.stringify({
    version: '1.0.0', description: 'Reasoning fixture', defaults: { persona: 'fixture' }, models: {
      fixture: { provider: 'llama-cpp', model: config.model, roles: ['persona'],
        options: { enableThinking: true }, capabilities: ['text'] },
    },
  }))
  const { ModelRouterNode } = await import('./nodes/llm/model-router.node.js')
  const { environmentConversationNode } = await import('./nodes/environment/conversation.node.js')
  const { getNodeSchema } = await import('./nodes/index.js')
  for (const node of [ModelRouterNode, environmentConversationNode]) {
    assert.equal(node.propertySchemas?.enableThinking?.type, 'boolean')
    assert.equal(node.properties?.enableThinking, false)
    assert.deepEqual(getNodeSchema(node.id)?.propertySchemas?.enableThinking, node.propertySchemas?.enableThinking)
  }
  for (const flag of [true, false, undefined, true]) {
    const result = await ModelRouterNode.execute!({ messages }, { username: 'reasoning-fixture' },
      { maxTokens: 256, ...(flag === undefined ? {} : { enableThinking: flag }) })
    const request = requests.filter(request => request.url.endsWith('/v1/chat/completions')).at(-1)!.body
    assert.equal(request.chat_template_kwargs.enable_thinking, flag === true)
    assert.deepEqual(request.messages, messages)
    assert.equal(result.response, 'OK', 'Reasoning stays separate from the final answer')
    assert.equal(result.response.includes('Reason'), false)
    assert.equal(result.thinking, 'Reason')
  }
})

test('image input never substitutes another category and Vision retains its endpoint and adapter', async () => {
  const { callLLM } = await import('./model-router.js')
  const file = path.join(getProfilePaths('fixture').etc, 'models.json')
  const original = fs.readFileSync(file, 'utf8')
  const registry = JSON.parse(original)
  registry.models['text-task'] = { provider: 'llama-cpp', model: 'text-task', adapters: [],
    roles: ['environmentActionSelector'], capabilities: ['text'], options: { endpoint: endpoints[1] } }
  registry.models['selected-vision'] = { provider: 'llama-cpp', model: 'selected-vision', adapters: ['/vision.gguf'],
    roles: ['environmentVision'], capabilities: ['text', 'image'],
    options: { endpoint: endpoints[2], lora: [{ path: '/vision.gguf', scale: 0.7 }] } }
  registry.cognitiveModeMappings.environment.environmentActionSelector = 'text-task'
  registry.cognitiveModeMappings.environment.environmentVision = 'selected-vision'
  registry.cognitiveModeMappings.environment.orchestrator = `llama-cpp.${config.model}`
  fs.writeFileSync(file, JSON.stringify(registry))
  const calls: Array<{ url: string; body: any }> = []
  respond = async (url, init) => {
    const request = { url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined }
    calls.push(request)
    if (new URL(request.url).pathname === '/lora-adapters') return Response.json([{ id: 9, path: '/vision.gguf', scale: 0 }])
    return Response.json({ ...success, model: request.body.model })
  }
  try {
    await assert.rejects(callLLM({ userId: 'fixture', cognitiveMode: 'environment',
      role: 'environmentActionSelector', messages: imageMessages }), /not configured for image/)
    assert.equal(calls.length, 0, 'unsupported selected Task does not dispatch to the image-capable Orchestrator')
    const response = await callLLM({ userId: 'fixture', cognitiveMode: 'environment',
      role: 'environmentVision', messages: imageMessages })
    assert.equal(response.modelId, 'selected-vision')
    assert.equal(response.model, 'selected-vision')
    assert.deepEqual(calls.map(call => call.url), [`${endpoints[2]}/lora-adapters?model=selected-vision`, `${endpoints[2]}/v1/chat/completions`])
    assert.deepEqual(calls[1].body.messages, imageMessages)
    assert.deepEqual(calls[1].body.lora, [{ id: 9, scale: 0.7 }])
  } finally { fs.writeFileSync(file, original) }
})


test('Autonomy adapter assignment is isolated from Persona on the same llama.cpp service', async () => {
  healthyFetch()
  saveBackendConfig({ activeBackend: 'llama-cpp', llamaCpp: config })
  const profile = getProfilePaths('autonomy-fixture')
  fs.mkdirSync(profile.etc, { recursive: true })
  fs.writeFileSync(path.join(profile.etc, 'models.json'), JSON.stringify({
    version: '1.0.0', description: 'Autonomy isolation fixture', defaults: { persona: 'base' },
    models: {
      base: { provider: 'llama-cpp', model: config.model, roles: ['persona'], adapters: [],
        capabilities: ['text'], options: { endpoint: config.endpoint, lora: [] } },
      trained: { provider: 'llama-cpp', model: config.model, roles: ['autonomy'], adapters: ['/autonomy.gguf'],
        capabilities: ['text'], options: { endpoint: config.endpoint, lora: [{ path: '/autonomy.gguf', scale: 1 }] } },
    }, cognitiveModeMappings: { environment: { persona: 'base' } },
  }))
  const assigned = await handleAssignModelRole({ method: 'POST',
    user: { isAuthenticated: true, username: 'autonomy-fixture', role: 'owner' },
    body: { cognitiveMode: 'environment', role: 'autonomy', modelId: 'trained' } } as any)
  assert.equal(assigned.status, 200)
  const originalRespond = respond
  respond = async (url, init) => new URL(String(url)).pathname === '/lora-adapters'
    ? Response.json([{ id: 4, path: '/autonomy.gguf', scale: 0 }]) : originalRespond(url, init)
  const { ModelRouterNode } = await import('./nodes/llm/model-router.node.js')
  for (const role of ['autonomy', 'persona', 'autonomy', 'persona']) {
    const result = await ModelRouterNode.execute!({ messages },
      { username: 'autonomy-fixture', cognitiveMode: 'environment' }, { role, maxTokens: -1 })
    assert.equal(result.response, 'OK')
    const body = requests.filter(request => request.url.endsWith('/v1/chat/completions')).at(-1)!.body
    assert.deepEqual(body.lora, role === 'autonomy' ? [{ id: 4, scale: 1 }] : [])
    assert.equal(body.max_tokens, -1)
  }
  assert.equal(resolveModelForCognitiveMode('environment', 'persona', 'autonomy-fixture').id, 'base')
  assert.equal(resolveModelForCognitiveMode('environment', 'autonomy', 'autonomy-fixture').id, 'trained')
})

test('Lightweight uses the shared unadapted base while Intent and Task retain their own adapters', async () => {
  healthyFetch()
  saveBackendConfig({ activeBackend: 'llama-cpp', llamaCpp: config })
  const username = 'lightweight-fixture'
  const profile = getProfilePaths(username)
  fs.mkdirSync(profile.etc, { recursive: true })
  const registryPath = path.join(profile.etc, 'models.json')
  const shared = { provider: 'llama-cpp', model: config.model, capabilities: ['text'] }
  fs.writeFileSync(registryPath, JSON.stringify({
    version: '1.0.0', description: 'Independent Lightweight fixture',
    defaults: { orchestrator: 'intent', environmentActionSelector: 'task' },
    models: {
      base: { ...shared, roles: [], adapters: [], options: { endpoint: config.endpoint, lora: [] } },
      intent: { ...shared, roles: ['orchestrator'], adapters: ['/intent.gguf'],
        options: { endpoint: config.endpoint, lora: [{ path: '/intent.gguf', scale: 1 }] } },
      task: { ...shared, roles: ['environmentActionSelector'], adapters: ['/task.gguf'],
        options: { endpoint: config.endpoint, lora: [{ path: '/task.gguf', scale: 1 }] } },
    },
    cognitiveModeMappings: { environment: { orchestrator: 'intent', environmentActionSelector: 'task' },
      agent: { orchestrator: 'intent', environmentActionSelector: 'task' } },
  }))
  assert.throws(() => resolveModelForCognitiveMode('environment', 'lightweight', username), /No default model/)
  const before = JSON.parse(fs.readFileSync(registryPath, 'utf8'))
  const assigned = await handleAssignModelRole({ method: 'POST',
    user: { isAuthenticated: true, username, role: 'owner' },
    body: { cognitiveMode: 'environment', role: 'lightweight', modelId: 'base' } } as any)
  assert.equal(assigned.status, 200)
  const expected = structuredClone(before)
  expected.models.base.roles.push('lightweight')
  expected.cognitiveModeMappings.environment.lightweight = 'base'
  assert.deepEqual(JSON.parse(fs.readFileSync(registryPath, 'utf8')), expected)
  assert.throws(() => resolveModelForCognitiveMode('agent', 'lightweight', username), /No default model/)
  const originalRespond = respond
  respond = async (url, init) => new URL(String(url)).pathname === '/lora-adapters'
    ? Response.json([{ id: 2, path: '/intent.gguf', scale: 0 }, { id: 3, path: '/task.gguf', scale: 0 }])
    : originalRespond(url, init)
  const { ModelRouterNode } = await import('./nodes/llm/model-router.node.js')
  for (const role of ['orchestrator', 'lightweight', 'environmentActionSelector', 'lightweight'] as const) {
    const result = await ModelRouterNode.execute!({ messages },
      { username, cognitiveMode: 'environment' }, { role, maxTokens: -1 })
    assert.equal(result.response, 'OK')
    const request = requests.filter(item => item.url.endsWith('/v1/chat/completions')).at(-1)!
    assert.equal(request.url, `${config.endpoint}/v1/chat/completions`)
    assert.equal(request.body.model, config.model)
    assert.deepEqual(request.body.lora, role === 'lightweight' ? []
      : [{ id: role === 'orchestrator' ? 2 : 3, scale: 1 }])
  }
})

test('router preserves per-model topK and seed, per-call zero overrides and absent sampling options', async () => {
  healthyFetch()
  saveBackendConfig({ activeBackend: 'llama-cpp', llamaCpp: config })
  const { callLLM } = await import('./model-router.js')
  const username = 'sampling-fixture'
  const profile = getProfilePaths(username)
  fs.mkdirSync(profile.etc, { recursive: true })
  const registryPath = path.join(profile.etc, 'models.json')
  const shared = { provider: 'llama-cpp', model: config.model, capabilities: ['text'] }
  fs.writeFileSync(registryPath, JSON.stringify({
    version: '1.0.0', description: 'Sampling isolation fixture',
    defaults: { lightweight: 'base', orchestrator: 'intent', environmentActionSelector: 'task' },
    models: {
      base: { ...shared, roles: ['lightweight'], adapters: [],
        options: { endpoint: config.endpoint, lora: [], topK: 40, seed: 71 } },
      intent: { ...shared, roles: ['orchestrator'], adapters: ['/intent.gguf'],
        options: { endpoint: config.endpoint, lora: [{ path: '/intent.gguf', scale: 1 }], topK: 1, seed: 5 } },
      task: { ...shared, roles: ['environmentActionSelector'], adapters: ['/task.gguf'],
        options: { endpoint: config.endpoint, lora: [{ path: '/task.gguf', scale: 1 }], topK: 8, seed: 19 } },
      unconfigured: { ...shared, roles: [], adapters: [], options: { endpoint: config.endpoint, lora: [] } },
    },
  }))
  const originalRespond = respond
  respond = async (url, init) => new URL(String(url)).pathname === '/lora-adapters'
    ? Response.json([{ id: 2, path: '/intent.gguf', scale: 0 }, { id: 3, path: '/task.gguf', scale: 0 }])
    : originalRespond(url, init)
  const configured = {
    lightweight: { topK: 40, seed: 71, lora: [] },
    orchestrator: { topK: 1, seed: 5, lora: [{ id: 2, scale: 1 }] },
    environmentActionSelector: { topK: 8, seed: 19, lora: [{ id: 3, scale: 1 }] },
  }
  for (const role of ['lightweight', 'orchestrator', 'environmentActionSelector', 'lightweight'] as const) {
    await callLLM({ userId: username, role, messages })
    const request = requests.filter(item => item.url.endsWith('/v1/chat/completions')).at(-1)!
    assert.equal(request.url, `${config.endpoint}/v1/chat/completions`)
    assert.equal(request.body.top_k, configured[role].topK)
    assert.equal(request.body.seed, configured[role].seed)
    assert.deepEqual(request.body.lora, configured[role].lora)
  }
  const saved = fs.readFileSync(registryPath, 'utf8')
  await callLLM({ userId: username, role: 'lightweight', messages, options: { topK: 0, seed: 0 } })
  const zero = requests.at(-1)!.body
  assert.equal(zero.top_k, 0)
  assert.equal(zero.seed, 0)
  await callLLM({ userId: username, role: 'lightweight', messages, options: { seed: 123 } })
  assert.equal(requests.at(-1)!.body.top_k, 40)
  assert.equal(requests.at(-1)!.body.seed, 123)
  await callLLM({ userId: username, role: 'lightweight', modelId: 'unconfigured', messages })
  assert.equal(Object.hasOwn(requests.at(-1)!.body, 'top_k'), false)
  assert.equal(Object.hasOwn(requests.at(-1)!.body, 'seed'), false)
  assert.equal(fs.readFileSync(registryPath, 'utf8'), saved, 'per-call options do not change saved sampling settings')
})

test('startup uses only effective Status assignments; inventory and another mode cannot start models', async () => {
  const username = 'startup-fixture'
  const profile = getProfilePaths(username)
  fs.mkdirSync(profile.etc, { recursive: true })
  fs.mkdirSync(profile.persona, { recursive: true })
  const file = path.join(profile.etc, 'models.json')
  const modeFile = path.join(profile.persona, 'cognitive-mode.json')
  const registry = {
    version: '1.0.0', description: 'Startup ownership fixture',
    defaults: Object.fromEntries(MODEL_ROLES.map(role => [role, 'cloud'])),
    models: {
      cloud: { provider: 'openai', model: 'cloud-model', roles: [], options: {} },
      selected: { provider: 'llama-cpp', model: 'selected-base', roles: ['persona'],
        options: { endpoint: 'http://127.0.0.1:8081', lora: [{ path: '/selected.gguf', scale: 1 }] } },
      unused: { provider: 'llama-cpp', model: 'unused-base', roles: [], options: { endpoint: 'http://127.0.0.1:8083' } },
    },
    cognitiveModeMappings: { environment: { persona: 'cloud' as string | null }, agent: { persona: 'unused' } },
  }
  registry.defaults.persona = 'unused'
  const save = () => { fs.writeFileSync(file, JSON.stringify(registry)); invalidateModelCache() }
  save()
  fs.writeFileSync(modeFile, JSON.stringify({ currentMode: 'environment' }))
  fs.rmSync(launches, { force: true })
  await startAssignedModelServices(username)
  await startAssignedModelServices(username)
  assert.equal(fs.existsSync(launches), false, 'cloud assignments never start backend inventory')
  registry.cognitiveModeMappings.environment.persona = 'selected'
  save()
  await startAssignedModelServices(username)
  const readLaunches = () => fs.readFileSync(launches, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(readLaunches(), [['start', JSON.stringify([{ endpoint: 'http://127.0.0.1:8081', model: 'selected-base' }])]])
  assert.deepEqual(resolveModelForCognitiveMode('environment', 'persona', username).options.lora, [{ path: '/selected.gguf', scale: 1 }])
  registry.cognitiveModeMappings.environment.persona = null
  save()
  await startAssignedModelServices(username)
  assert.equal(readLaunches().length, 1, 'disabled roles do not start their defaults')
  registry.cognitiveModeMappings.environment.persona = 'cloud'
  save()
  await startAssignedModelServices(username)
  assert.equal(readLaunches().length, 1, 'switching back to cloud cannot restart the previous local model')
  const assigned = await handleAssignModelRole({ method: 'POST',
    user: { isAuthenticated: true, username, role: 'owner' },
    body: { role: 'persona', modelId: 'selected', cognitiveMode: 'environment' },
  } as any)
  assert.equal(assigned.status, 200)
  assert.equal(readLaunches().length, 2, 'Status assignment prepares its selected endpoint through the same startup owner')
  assert.equal(resolveModelForCognitiveMode('environment', 'persona', username).id, 'selected')
  const { handleSetCognitiveMode } = await import('./api/handlers/cognitive-mode.js')
  const changedMode = await handleSetCognitiveMode({ method: 'POST',
    user: { isAuthenticated: true, userId: username, username, role: 'owner' }, body: { mode: 'agent' },
  } as any)
  assert.equal(changedMode.status, 200)
  assert.deepEqual(JSON.parse(readLaunches().at(-1)[1]), [{ endpoint: 'http://127.0.0.1:8083', model: 'unused-base' }],
    'changing mode starts only its saved deployment')
  fs.writeFileSync(path.join(root, 'bin/llama-cpp-services'), '#!/bin/sh\necho startup-failed >&2\nexit 1\n', { mode: 0o755 })
  try {
    await assert.rejects(startAssignedModelServices(username), /startup-failed/)
  } finally {
    fs.writeFileSync(path.join(root, 'bin/llama-cpp-services'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
  }
})

test('authenticated startup follows committed profile selection, including browser restoration', { timeout: 15000 }, async () => {
  const { startAuthenticatedModelServices } = await import('./llm-backend.js')
  const { claimWorkCoordinatorOwnership } = await import('./queue/work-coordinator-ownership.js')
  const { beginAuthenticatedRuntime, createSession, selectAuthenticatedSession, restoreAuthenticatedSession } = await import('./sessions.js')
  const { createUser } = await import('./users.js')
  const users = ['boot-profile-a', 'boot-profile-b'].map((name, index) => createUser(name, 'fixture-only-password', index ? 'standard' : 'owner'))
  for (const user of users) {
    const profile = getProfilePaths(user.username)
    fs.mkdirSync(profile.etc, { recursive: true })
    fs.mkdirSync(profile.persona, { recursive: true })
    fs.writeFileSync(path.join(profile.etc, 'models.json'), JSON.stringify({
      version: '1.0.0', description: 'Authentication startup fixture',
      defaults: Object.fromEntries(MODEL_ROLES.map(role => [role, 'selected'])),
      models: { selected: { provider: 'llama-cpp', model: user.username, roles: [],
        options: { endpoint: 'http://127.0.0.1:8081' } } },
    }))
    fs.writeFileSync(path.join(profile.persona, 'cognitive-mode.json'), JSON.stringify({ currentMode: 'conversation' }))
  }
  invalidateModelCache()
  const launcher = path.join(root, 'bin/llama-cpp-services')
  const saved = fs.readFileSync(launcher)
  fs.writeFileSync(launches, '')
  fs.writeFileSync(launcher, `#!/usr/bin/env python3
import json, sys
with open(${JSON.stringify(launches)}, 'a') as output: output.write(json.dumps(sys.argv[1:]) + chr(10))
`, { mode: 0o755 })
  const read = () => fs.readFileSync(launches, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  const expectCount = async (count: number) => {
    const deadline = Date.now() + 3000
    while (read().length < count && Date.now() < deadline) await delay(10)
    assert.equal(read().length, count)
  }
  claimWorkCoordinatorOwnership()
  const sessions = users.map(user => createSession(user.id, user.role))
  const dispose = startAuthenticatedModelServices()
  try {
    await delay(30)
    assert.equal(read().length, 0, 'Persisted sessions and a default profile are not authentication')
    selectAuthenticatedSession(sessions[0].id)
    await expectCount(1)
    selectAuthenticatedSession(sessions[0].id)
    await restoreAuthenticatedSession(sessions[0].id, users[0].id)
    await delay(30)
    assert.equal(read().length, 1, 'Repeated authenticated requests do not restart services')
    selectAuthenticatedSession(sessions[1].id)
    await expectCount(2)
    selectAuthenticatedSession(null)
    await delay(30)
    assert.equal(read().length, 2, 'Logout does not read an unavailable profile')
    beginAuthenticatedRuntime()
    await restoreAuthenticatedSession(sessions[0].id, users[0].id)
    await expectCount(3)
    assert.deepEqual(read().map(args => JSON.parse(args[1])[0].model),
      [users[0].username, users[1].username, users[0].username])
  } finally { dispose(); selectAuthenticatedSession(null); fs.writeFileSync(launcher, saved) }
})

test('native OpenAI tool-calling accepts empty content with tool_calls, reasoning_content, timings.cache_n, and role tool multimodal deltas', async () => {
  const { callLLM, normalizeProviderReasoningResponse } = await import('./model-router.js')
  const { inspectProviderMessages, DEFAULT_PROVIDER_IMAGE_POLICY } = await import('./providers/types.js')
  const tools = [{
    type: 'function' as const,
    function: {
      name: 'sense_environment',
      description: 'Capture a photo or query visual detections.',
      parameters: { type: 'object', properties: { capture_photo: { type: 'boolean' } } },
    },
  }]
  const toolCalls = [{
    id: 'call_sense_1',
    type: 'function' as const,
    function: { name: 'sense_environment', arguments: '{"capture_photo":true}' },
  }]
  const loopMessages = [
    { role: 'system' as const, content: 'Companion system prompt.' },
    { role: 'user' as const, content: 'Find my keys' },
    { role: 'assistant' as const, content: null, reasoning_content: 'Scan sector 0 first.', tool_calls: toolCalls },
    {
      role: 'tool' as const,
      tool_call_id: 'call_sense_1',
      content: [
        { type: 'text' as const, text: '{"frame_id":"f_1","detections":[]}' },
        { type: 'image_url' as const, image_url: { url: 'data:image/jpeg;base64,/9j/2Q==' } },
      ],
    },
  ]
  const inspected = inspectProviderMessages(loopMessages, DEFAULT_PROVIDER_IMAGE_POLICY)
  assert.equal(inspected.imageCount, 1)
  assert.throws(
    () => inspectProviderMessages([{ role: 'tool', content: 'missing id' }], DEFAULT_PROVIDER_IMAGE_POLICY),
    /tool_call_id/,
  )
  assert.throws(
    () => inspectProviderMessages([{ role: 'assistant', content: null }], DEFAULT_PROVIDER_IMAGE_POLICY),
    /Message content must be text/,
  )

  const seenBodies: any[] = []
  respond = async (url, init) => {
    const pathname = new URL(String(url)).pathname
    assert.equal(pathname, '/v1/chat/completions')
    const body = JSON.parse(String(init?.body))
    seenBodies.push(body)
    return Response.json({
      model: config.model,
      choices: [{
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: '',
          reasoning_content: 'Need to turn left 90 degrees to inspect sector 2.',
          tool_calls: [{ id: 'call_move_2', type: 'function', function: { name: 'move_body', arguments: '{"mode":"relative_turn","degrees":90}' } }],
        },
      }],
      usage: { prompt_tokens: 1200, completion_tokens: 45, total_tokens: 1245 },
      timings: { cache_n: 1140, prompt_n: 60, prompt_ms: 98.5, predicted_n: 45, predicted_ms: 610.2 },
    })
  }

  const direct = await callLlamaCpp(config, loopMessages, {
    tools,
    toolChoice: 'auto',
    parallelToolCalls: true,
    cachePrompt: true,
    idSlot: 0,
    format: 'json',
    jsonSchema: { type: 'object' },
  })
  assert.equal(direct.content, '')
  assert.equal(direct.thinking, 'Need to turn left 90 degrees to inspect sector 2.')
  assert.equal(direct.finishReason, 'tool_calls')
  assert.deepEqual(direct.toolCalls, [{
    id: 'call_move_2',
    type: 'function',
    function: { name: 'move_body', arguments: '{"mode":"relative_turn","degrees":90}' },
  }])
  assert.deepEqual(direct.timings, {
    cacheN: 1140,
    promptN: 60,
    promptMs: 98.5,
    predictedN: 45,
    predictedMs: 610.2,
  })
  assert.deepEqual(seenBodies[0].tools, tools)
  assert.equal(seenBodies[0].tool_choice, 'auto')
  assert.equal(seenBodies[0].parallel_tool_calls, true)
  assert.equal(seenBodies[0].cache_prompt, true)
  assert.equal(seenBodies[0].id_slot, 0)
  assert.equal(Object.hasOwn(seenBodies[0], 'response_format'), false, 'response_format must not conflict with tools')

  // Verify model-router does NOT fabricate [Response incomplete...] when toolCalls are present,
  // and populates cached=true from timings.cacheN > 0.
  assert.deepEqual(
    normalizeProviderReasoningResponse({ content: '', thinking: 'Thinking only', toolCalls }),
    { thinking: 'Thinking only', stripped: '' },
  )
  assert.deepEqual(
    normalizeProviderReasoningResponse({ content: '', thinking: 'Thinking only' }),
    { thinking: 'Thinking only', stripped: '[Response incomplete - thinking exceeded token limit]' },
  )

  const profile = getProfilePaths('tool-loop-fixture')
  fs.mkdirSync(profile.etc, { recursive: true })
  fs.writeFileSync(path.join(profile.etc, 'models.json'), JSON.stringify({
    version: '1.0.0',
    description: 'Tool loop fixture',
    defaults: { planner: 'vision-loop' },
    models: {
      'vision-loop': {
        provider: 'llama-cpp',
        model: config.model,
        roles: ['planner'],
        capabilities: ['text', 'image'],
        options: { endpoint: config.endpoint, enableThinking: true },
      },
    },
  }))
  invalidateModelCache()
  const routed = await callLLM({
    role: 'planner',
    userId: 'tool-loop-fixture',
    messages: loopMessages,
    options: { tools, toolChoice: 'auto', parallelToolCalls: false, cachePrompt: true, idSlot: 0 },
  })
  assert.equal(routed.content, '')
  assert.equal(routed.thinking, 'Need to turn left 90 degrees to inspect sector 2.')
  assert.equal(routed.cached, true)
  assert.equal(routed.finishReason, 'tool_calls')
  assert.equal(routed.toolCalls?.length, 1)
  assert.equal(routed.timings?.cacheN, 1140)
})

test('caches /lora-adapters per (endpoint, model) with error/miss invalidation and caches case-insensitive /v1/models aliases', async () => {
  let adapterLookups = 0
  let modelLookups = 0
  let failCompletions = false
  respond = async (url, init) => {
    const pathname = new URL(String(url)).pathname
    if (pathname === '/lora-adapters') {
      adapterLookups++
      return Response.json([{ id: 3, path: '/models/triage.gguf', scale: 0 }])
    }
    if (pathname === '/v1/models') {
      modelLookups++
      return Response.json({
        data: [
          { id: 'qwen3.5:9B', aliases: ['qwen3.5:9b'], status: { value: 'loaded' } },
          { id: 'unloaded-model', status: { value: 'unloaded' } },
        ],
      })
    }
    if (pathname === '/props') {
      const requested = new URL(String(url)).searchParams.get('model')
      if (requested === 'unloaded-model') throw new Error('Must not query /props for an unloaded model')
      return Response.json({ default_generation_settings: { n_ctx: 16384 } })
    }
    if (pathname === '/v1/chat/completions') {
      if (failCompletions) return new Response('transient backend failure', { status: 500 })
      const body = JSON.parse(String(init?.body))
      return Response.json({
        ...success,
        model: body.model === 'qwen3.5:9b' ? 'qwen3.5:9B' : body.model,
      })
    }
    throw new Error(`Unexpected route: ${pathname}`)
  }

  // Case-insensitive alias verification (qwen3.5:9b vs qwen3.5:9B) caches after 1 /v1/models lookup.
  const aliasConfig = { ...config, model: 'qwen3.5:9b' }
  for (let i = 0; i < 3; i++) {
    const res = await callLlamaCpp(aliasConfig, messages)
    assert.equal(res.model, 'qwen3.5:9b')
  }
  assert.equal(modelLookups, 1, 'Repeated qwen3.5:9b vs qwen3.5:9B calls must not re-query /v1/models')

  // LoRA adapter discovery caches across calls and refreshes on completion error or missing adapter.
  for (let i = 0; i < 3; i++) {
    await callLlamaCpp(config, messages, { lora: [{ path: '/models/triage.gguf', scale: 1 }] })
  }
  assert.equal(adapterLookups, 1, 'Repeated LoRA calls for the same (endpoint, model) must reuse cached adapter IDs')

  failCompletions = true
  await assert.rejects(
    callLlamaCpp(config, messages, { lora: [{ path: '/models/triage.gguf', scale: 1 }] }),
    /HTTP 500/,
  )
  failCompletions = false
  await callLlamaCpp(config, messages, { lora: [{ path: '/models/triage.gguf', scale: 1 }] })
  assert.equal(adapterLookups, 2, 'Transport error must invalidate cached LoRA adapter IDs')

  await assert.rejects(
    callLlamaCpp(config, messages, { lora: [{ path: '/models/not-present.gguf', scale: 1 }] }),
    /not loaded/,
  )
  assert.equal(adapterLookups, 3, 'Missing adapter path must trigger a fresh /lora-adapters check')

  // getLoadedModelContextSize queries /props only for loaded models and never wakes unloaded presets.
  assert.equal(await getLoadedModelContextSize(config.endpoint, 'qwen3.5:9b'), 16384)
  assert.equal(await getLoadedModelContextSize(config.endpoint, 'unloaded-model'), null)
  assert.equal(await getLoadedModelContextSize(config.endpoint, 'unknown-model'), null)
})
