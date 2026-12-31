import assert from 'node:assert/strict'
import { after, mock, test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { UnifiedRequest } from '../types.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-remote-chat-'))
process.env.METAHUMAN_ROOT = root
globalThis.fetch = async () => { throw new Error('Network access is forbidden in the remote chat handler fixture') }
const { eventBus } = await import('../../infrastructure/event-bus/client.js')
eventBus.disconnect()
const backend = await import('../../models/llm-backend.js')
let backendCalls = 0
let availableBackend: { resolvedBackend: string | null; model: string | null } = { resolvedBackend: 'ollama', model: 'server-vision' }
mock.module(new URL('../../models/llm-backend.ts', import.meta.url).href, { namedExports: { ...backend,
  getBackendStatus: async () => { backendCalls++; return availableBackend },
} })
const bridge = await import('../../providers/bridge.js')
const { ProviderInputError } = await import('../../providers/types.js')
const calls: any[] = []
let failure: Error | undefined
let providerReply: Record<string, unknown> = { content: '{"matchesTarget":true}' }
mock.module(new URL('../../providers/bridge.ts', import.meta.url).href, { namedExports: { ...bridge,
  callProvider: async (provider: string, messages: unknown[], options: any) => {
    calls.push({ provider, messages, options })
    if (failure) throw failure
    return { provider, model: options.model, ...providerReply }
  },
} })
const { handleLlmChat } = await import('./llm-proxy.js')
after(() => fs.rmSync(root, { recursive: true, force: true }))
const messages = [{ role: 'user', content: [{ type: 'text', text: 'Identify the requested object.' },
  { type: 'image_url', image_url: { url: 'data:image/jpeg;base64,/9j/2gAA/9k=' } }] }]
const schema = { type: 'object', required: ['matchesTarget'], properties: { matchesTarget: { type: 'boolean' } } }
const request = (body: unknown, signal?: AbortSignal): UnifiedRequest => ({ path: '/api/llm/chat', method: 'POST',
  user: { isAuthenticated: true, username: 'server-fixture', userId: 'server-fixture', role: 'owner' }, body, signal,
})

test('remote chat forwards images, structured perception schema, thinking and cancellation to the actual server provider', async () => {
  const controller = new AbortController()
  const result = await handleLlmChat(request({ model: 'explicit-server-vision', messages,
    options: { format: schema, think: false, num_ctx: 4096, num_predict: 150 } }, controller.signal))
  assert.equal(result.status, 200)
  const call = calls.at(-1)
  assert.equal(call.provider, 'ollama')
  assert.equal(call.options.model, 'explicit-server-vision')
  assert.deepEqual(call.messages, messages)
  assert.deepEqual(call.options.jsonSchema, schema)
  assert.equal(call.options.enableThinking, false)
  assert.equal(call.options.contextWindow, 4096)
  assert.equal(call.options.maxTokens, 150)
  assert.equal(call.options.signal, controller.signal)
})

test('remote chat default model selects the configured server model', async () => {
  const result = await handleLlmChat(request({ model: 'default', messages }))
  assert.equal(result.status, 200)
  assert.equal(calls.at(-1)?.options.model, 'server-vision')
})

test('remote chat sanitizes unexpected 500 failures and preserves typed ProviderInputError as 400', async () => {
  failure = new Error('Simulated server inference outage at /secret/host/path')
  try {
    const result = await handleLlmChat(request({ model: 'server-vision', messages }))
    assert.equal(result.status, 500)
    assert.equal(result.data, undefined)
    assert.equal(result.error, 'LLM chat request failed')
    assert.equal(result.error?.includes('/secret/host/path'), false)
  } finally { failure = undefined }

  failure = new ProviderInputError('Unsupported image MIME type')
  try {
    const result = await handleLlmChat(request({ model: 'server-vision', messages }))
    assert.equal(result.status, 400)
    assert.equal(result.error, 'Unsupported image MIME type')
  } finally { failure = undefined }
})

test('remote chat requires authenticated owner before contacting any backend', async () => {
  const before = backendCalls
  const input = request({ messages })
  const unauth = await handleLlmChat({ ...input, user: { ...input.user, isAuthenticated: false } })
  assert.equal(unauth.status, 401)
  const guest = await handleLlmChat({ ...input, user: { ...input.user, role: 'guest' } })
  assert.equal(guest.status, 403)
  const standard = await handleLlmChat({ ...input, user: { ...input.user, role: 'standard' } })
  assert.equal(standard.status, 403)
  assert.equal(backendCalls, before)
})

test('remote chat rejects offline, remote, and unavailable backends with 503', async () => {
  const before = calls.length
  const configured = availableBackend
  try {
    for (const candidate of [
      { resolvedBackend: null, model: null },
      { resolvedBackend: 'offline', model: 'server-vision' },
      { resolvedBackend: 'remote', model: 'server-vision' },
    ]) {
      availableBackend = candidate
      const result = await handleLlmChat(request({ model: 'default', messages }))
      assert.equal(result.status, 503, `Expected 503 for resolvedBackend=${String(candidate.resolvedBackend)}`)
      assert.match(result.error ?? '', /no configured and available inference backend or model/)
    }
    assert.equal(calls.length, before)
  } finally { availableBackend = configured }
})

test('remote chat validates model, messages, and lora paths and forwards tool/thinking/cache/slot/numeric-0 options', async () => {
  const before = calls.length
  for (const invalidBody of [
    null,
    [],
    { model: 123, messages },
    { model: '   ', messages },
    { messages: ['not-an-object'] },
    { messages: [{ content: 'missing role' }] },
    { messages: [{ role: 'admin', content: 'bad role' }] },
    { messages, options: 'not-an-object' },
    { messages, options: { lora: [{ id: 0, scale: 1 }] } },
    { messages, options: { lora: [{ path: '', scale: 1 }] } },
    { messages, options: { lora: [{ path: '/adapter.gguf', scale: Number.NaN }] } },
  ]) {
    const res = await handleLlmChat(request(invalidBody))
    assert.equal(res.status, 400, `Expected 400 for body=${JSON.stringify(invalidBody)}`)
  }
  assert.equal(calls.length, before)

  const toolMessages = [
    { role: 'user', content: 'Check weather' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"SF"}' } }],
    },
    { role: 'tool', tool_call_id: 'call_1', name: 'get_weather', content: '{"temp":62}' },
  ]
  const tools = [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } }]
  const expectedToolCalls = [{ id: 'call_2', type: 'function', function: { name: 'report', arguments: '{}' } }]
  const expectedTimings = { cacheN: 12, promptN: 40, promptMs: 25, predictedN: 10, predictedMs: 50 }
  providerReply = {
    content: '62F',
    thinking: 'checked weather',
    toolCalls: expectedToolCalls,
    finishReason: 'tool_calls',
    timings: expectedTimings,
  }
  try {
    const res = await handleLlmChat(request({
      model: 'server-vision',
      messages: toolMessages,
      options: {
        temperature: 0,
        top_p: 0,
        top_k: 0,
        min_p: 0,
        num_predict: 0,
        num_ctx: 2048,
        enableThinking: true,
        reasoningEffort: 'medium',
        tools,
        toolChoice: 'required',
        parallelToolCalls: false,
        cachePrompt: true,
        idSlot: 0,
        lora: [{ path: '/models/a.gguf', scale: 0.75 }],
      },
    }))
    assert.equal(res.status, 200)
    const call = calls.at(-1)
    assert.deepEqual(call.messages, toolMessages)
    assert.equal(call.options.username, 'server-fixture')
    assert.equal(call.options.temperature, 0)
    assert.equal(call.options.topP, 0)
    assert.equal(call.options.topK, 0)
    assert.equal(call.options.minP, 0)
    assert.equal(call.options.maxTokens, 0)
    assert.equal(call.options.contextWindow, 2048)
    assert.equal(call.options.enableThinking, true)
    assert.equal(call.options.reasoningEffort, 'medium')
    assert.deepEqual(call.options.tools, tools)
    assert.equal(call.options.toolChoice, 'required')
    assert.equal(call.options.parallelToolCalls, false)
    assert.equal(call.options.cachePrompt, true)
    assert.equal(call.options.idSlot, 0)
    assert.deepEqual(call.options.lora, [{ path: '/models/a.gguf', scale: 0.75 }])

    assert.equal(res.data.thinking, 'checked weather')
    assert.deepEqual(res.data.toolCalls, expectedToolCalls)
    assert.equal(res.data.finishReason, 'tool_calls')
    assert.deepEqual(res.data.timings, expectedTimings)
    assert.equal(res.data.message.reasoning_content, 'checked weather')
    assert.deepEqual(res.data.message.tool_calls, expectedToolCalls)
  } finally {
    providerReply = { content: '{"matchesTarget":true}' }
  }
})
