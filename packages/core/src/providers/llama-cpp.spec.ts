import assert from 'node:assert/strict'
import dns from 'node:dns'
import { once } from 'node:events'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { after, afterEach, mock, test } from 'node:test'
import {
  callLlamaCpp,
  clearLlamaCppCaches,
  DEFAULT_LLAMA_CPP_CONFIG,
  getLlamaCppAdapters,
  getLlamaCppProperties,
  LLAMA_CPP_ADAPTER_CACHE_TTL_MS,
  registerLlamaCppCacheInvalidationListener,
} from './llama-cpp.js'

let rawHandler: ((req: IncomingMessage, res: ServerResponse) => void) | undefined

const server = createServer((req, res) => {
  if (rawHandler) {
    rawHandler(req, res)
    return
  }
  res.writeHead(404)
  res.end('{}')
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const port = (server.address() as import('node:net').AddressInfo).port
const endpoint = `http://127.0.0.1:${port}`
const baseConfig = {
  ...DEFAULT_LLAMA_CPP_CONFIG,
  endpoint,
  model: 'fixture-model',
}

afterEach(() => {
  rawHandler = undefined
  mock.restoreAll()
  clearLlamaCppCaches()
})

after(async () => {
  clearLlamaCppCaches()
  server.closeAllConnections()
  await new Promise<void>(resolve => server.close(() => resolve()))
})

test('literal loopback IP endpoints bypass DNS lookup while disallowed hosts remain rejected', async () => {
  let dnsLookups = 0
  mock.method(dns.promises, 'lookup', async () => {
    dnsLookups++
    throw new Error('DNS lookup should not run for literal loopback IPs')
  })

  rawHandler = (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.url?.startsWith('/props')) {
      res.end(JSON.stringify({
        model_path: '/base.gguf',
        model_alias: 'fixture-model',
        chat_template: 'tmpl',
        default_generation_settings: { n_ctx: 4096 },
      }))
      return
    }
    res.end(JSON.stringify({
      model: 'fixture-model',
      choices: [{ message: { content: 'pong' }, finish_reason: 'stop' }],
    }))
  }

  const props = await getLlamaCppProperties(baseConfig)
  assert.equal(props.model_alias, 'fixture-model')
  const completion = await callLlamaCpp(baseConfig, [{ role: 'user', content: 'ping' }])
  assert.equal(completion.content, 'pong')
  assert.equal(dnsLookups, 0, '127.0.0.1 requests must not perform DNS lookup')

  // Disallowed SSRF targets are still blocked before transport
  await assert.rejects(
    getLlamaCppProperties({ ...baseConfig, endpoint: 'http://169.254.169.254' }),
    /not allowed/i,
  )
  await assert.rejects(
    getLlamaCppProperties({ ...baseConfig, endpoint: 'http://0.0.0.0:8080' }),
    /not allowed/i,
  )
  await assert.rejects(
    getLlamaCppProperties({ ...baseConfig, endpoint: 'http://metadata.google.internal' }),
    /not allowed/i,
  )
})

test('loopback GET metadata routes reuse keep-alive sockets and retry stale closes while POST inference uses dedicated sockets', async () => {
  const getSockets = new Set<unknown>()
  const postSockets = new Set<unknown>()
  const getConnections: Array<string | undefined> = []
  const postConnections: Array<string | undefined> = []

  rawHandler = (req, res) => {
    res.setHeader('Content-Type', 'application/json')
    if (req.method === 'GET') {
      getSockets.add(req.socket)
      getConnections.push(req.headers.connection)
      if (req.url?.startsWith('/props')) {
        res.end(JSON.stringify({
          model_path: '/base.gguf',
          model_alias: 'fixture-model',
          chat_template: 'tmpl',
          default_generation_settings: { n_ctx: 4096 },
        }))
        return
      }
      res.end(JSON.stringify([{ id: 1, path: '/models/a.gguf', scale: 0 }]))
      return
    }
    postSockets.add(req.socket)
    postConnections.push(req.headers.connection)
    res.end(JSON.stringify({
      model: 'fixture-model',
      choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
    }))
  }

  for (let i = 0; i < 4; i++) {
    await getLlamaCppProperties(baseConfig)
    await getLlamaCppAdapters(baseConfig)
  }
  assert.equal(getSockets.size, 1, 'sequential loopback GET metadata requests should reuse the keep-alive socket')
  assert.ok(getConnections.every(header => header === 'keep-alive'))

  for (let i = 0; i < 3; i++) {
    await callLlamaCpp(baseConfig, [{ role: 'user', content: 'hi' }])
  }
  assert.equal(postSockets.size, 3, 'POST /v1/chat/completions must retain dedicated connections')
  assert.ok(postConnections.every(header => header === 'close'))

  // Stale reused socket reset on GET recovers transparently via 1x fresh-socket retry
  let getAttempts = 0
  rawHandler = (req, res) => {
    getAttempts++
    if (getAttempts === 1) {
      // Simulate server dropping an idle keep-alive socket before writing headers
      req.socket.destroy()
      return
    }
    res.setHeader('Content-Type', 'application/json')
    res.end(JSON.stringify([{ id: 2, path: '/models/b.gguf', scale: 0 }]))
  }
  const adapters = await getLlamaCppAdapters(baseConfig)
  assert.equal(getAttempts, 2)
  assert.equal(adapters[0]?.id, 2)
})

test('adapter cache TTL is 5 minutes, forwards id_slot, and invalidates caches and listeners on HTTP/adapter errors', async () => {
  assert.equal(LLAMA_CPP_ADAPTER_CACHE_TTL_MS, 5 * 60_000)

  const invalidations: Array<{ endpoint?: string; model?: string }> = []
  const unsubscribe = registerLlamaCppCacheInvalidationListener(scope => invalidations.push(scope))
  try {
    let adapterLookups = 0
    let failChat = false
    const seenBodies: any[] = []

    rawHandler = (req, res) => {
      void (async () => {
        let body = ''
        for await (const chunk of req) body += chunk
        res.setHeader('Content-Type', 'application/json')
        if (req.url?.startsWith('/lora-adapters')) {
          adapterLookups++
          res.end(JSON.stringify([{ id: 4, path: '/models/slot-adapter.gguf', scale: 0 }]))
          return
        }
        if (req.url === '/v1/chat/completions') {
          seenBodies.push(JSON.parse(body))
          if (failChat) {
            res.writeHead(503)
            res.end('overloaded')
            return
          }
          res.end(JSON.stringify({
            model: 'fixture-model',
            choices: [{ message: { content: 'slot-ok' }, finish_reason: 'stop' }],
          }))
          return
        }
        res.writeHead(404)
        res.end('{}')
      })().catch(error => {
        res.writeHead(500)
        res.end(String(error))
      })
    }

    await callLlamaCpp(baseConfig, [{ role: 'user', content: 'turn 1' }], {
      lora: [{ path: '/models/slot-adapter.gguf', scale: 1 }],
      idSlot: 0,
    })
    await callLlamaCpp(baseConfig, [{ role: 'user', content: 'turn 2' }], {
      lora: [{ path: '/models/slot-adapter.gguf', scale: 1 }],
      idSlot: 2,
    })
    assert.equal(adapterLookups, 1, 'adapter IDs remain cached within 5 min TTL')
    assert.equal(seenBodies[0].id_slot, 0)
    assert.equal(seenBodies[1].id_slot, 2)

    // HTTP error immediately clears adapter cache and triggers invalidation listeners
    failChat = true
    await assert.rejects(
      callLlamaCpp(baseConfig, [{ role: 'user', content: 'fail' }], {
        lora: [{ path: '/models/slot-adapter.gguf', scale: 1 }],
      }),
      /HTTP 503/,
    )
    assert.ok(
      invalidations.some(item => item.endpoint === endpoint && item.model === 'fixture-model'),
      'HTTP error must notify cache invalidation listeners for (endpoint, model)',
    )

    failChat = false
    await callLlamaCpp(baseConfig, [{ role: 'user', content: 'recover' }], {
      lora: [{ path: '/models/slot-adapter.gguf', scale: 1 }],
    })
    assert.equal(adapterLookups, 2, 'adapter cache must refresh immediately after transport error')

    // Missing adapter error also triggers invalidation listener
    const beforeMissing = invalidations.length
    await assert.rejects(
      callLlamaCpp(baseConfig, [{ role: 'user', content: 'missing' }], {
        lora: [{ path: '/models/missing.gguf', scale: 1 }],
      }),
      /not loaded/,
    )
    assert.ok(invalidations.length > beforeMissing, 'missing adapter must notify invalidation listeners')
  } finally {
    unsubscribe()
  }
})

test('chat_template_kwargs forwards reasoning_effort only when enableThinking is true (avoiding Qwen4 Jinja conflict)', async () => {
  const seenKwargs: Array<Record<string, unknown>> = []
  rawHandler = (req, res) => {
    void (async () => {
      let body = ''
      for await (const chunk of req) body += chunk
      res.setHeader('Content-Type', 'application/json')
      if (req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(body)
        seenKwargs.push(parsed.chat_template_kwargs)
        res.end(JSON.stringify({
          model: 'fixture-model',
          choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
        }))
        return
      }
      res.writeHead(404)
      res.end('{}')
    })()
  }

  await callLlamaCpp(baseConfig, [{ role: 'user', content: 'autonomy turn' }], {
    enableThinking: true,
    reasoningEffort: 'low',
  })
  await callLlamaCpp(baseConfig, [{ role: 'user', content: 'fast body_event turn' }], {
    enableThinking: false,
    reasoningEffort: 'low',
  })
  await callLlamaCpp(baseConfig, [{ role: 'user', content: 'default human turn' }], {
    enableThinking: false,
  })

  assert.deepEqual(seenKwargs, [
    { enable_thinking: true, reasoning_effort: 'low' },
    { enable_thinking: false },
    { enable_thinking: false },
  ])
})
