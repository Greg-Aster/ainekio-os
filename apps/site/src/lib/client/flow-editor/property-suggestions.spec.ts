import assert from 'node:assert/strict'
import test from 'node:test'
import {
  loadPropertySuggestions,
  parseEnvironmentSessionSuggestions,
  parseExpressionSuggestions,
} from './property-suggestions.js'

test('expression dropdown uses advertised library identifiers without interpreting motion names', () => {
  assert.deepEqual(parseExpressionSuggestions({ expressionLibrary: [
    { name: 'bow', label: 'Bow', group: 'Motion faces' },
    { name: 'thinking', label: 'Thinking', group: 'Expressions' },
  ] }), [{ value: 'bow', label: 'Bow' }, { value: 'thinking', label: 'Thinking' }])
  assert.deepEqual(parseExpressionSuggestions({ expressionLibrary: [] }), [])
})

test('parseExpressionSuggestions trims valid entries and rejects whitespace-only or malformed items', () => {
  assert.deepEqual(parseExpressionSuggestions({
    expressionLibrary: [
      { name: '  wave  ', label: '  Wave  ' },
      { name: '   ', label: 'Blank name' },
      { name: 'blank-label', label: '   ' },
      { name: '', label: '' },
      { name: 42, label: 'Numeric name' },
      null,
      'invalid',
      [],
    ],
  }), [{ value: 'wave', label: 'Wave' }])
  assert.deepEqual(parseExpressionSuggestions(null), [])
  assert.deepEqual(parseExpressionSuggestions([]), [])
  assert.deepEqual(parseExpressionSuggestions({ expressionLibrary: 'invalid' }), [])
})

test('environment session suggestions retain stable IDs and useful live labels', () => {
  assert.deepEqual(parseEnvironmentSessionSuggestions({
    sessions: [
      {
        sessionId: 'robot-1',
        environmentId: 'ainekio',
        adapter: 'ainekio-gateway',
        status: 'connected',
      },
      { sessionId: 'sim-1', status: 'stale' },
      { sessionId: '' },
      null,
    ],
  }), [
    { value: 'robot-1', label: 'ainekio · ainekio-gateway · connected' },
    { value: 'sim-1', label: 'stale' },
  ])
})

test('invalid environment session payloads produce no suggestions', () => {
  assert.deepEqual(parseEnvironmentSessionSuggestions(null), [])
  assert.deepEqual(parseEnvironmentSessionSuggestions({ sessions: 'invalid' }), [])
})

test('loadPropertySuggestions forwards AbortSignal, aborts cleanly, and handles non-JSON 502 errors', async () => {
  const originalFetch = globalThis.fetch
  try {
    // 1. Pre-aborted signal rejects without invoking fetch
    let fetchCalls = 0
    globalThis.fetch = (async () => {
      fetchCalls += 1
      return new Response('{}', { status: 200 })
    }) as typeof fetch
    const preAborted = new AbortController()
    preAborted.abort()
    await assert.rejects(
      () => loadPropertySuggestions('environment-sessions', preAborted.signal),
      (error: unknown) => error instanceof Error && error.name === 'AbortError',
    )
    assert.equal(fetchCalls, 0)

    // 2. Active signal is forwarded to fetch and aborts an in-flight request
    let receivedSignal: AbortSignal | undefined
    globalThis.fetch = ((_url: unknown, init?: RequestInit) => new Promise((_resolve, reject) => {
      receivedSignal = init?.signal ?? undefined
      init?.signal?.addEventListener('abort', () => {
        reject(new DOMException('Aborted', 'AbortError'))
      })
    })) as typeof fetch
    const controller = new AbortController()
    const pending = loadPropertySuggestions('environment-expressions', controller.signal)
    controller.abort()
    assert.equal(receivedSignal, controller.signal)
    await assert.rejects(
      () => pending,
      (error: unknown) => error instanceof Error && error.name === 'AbortError',
    )

    // 3. Non-JSON 502 proxy error page surfaces status message instead of JSON SyntaxError
    globalThis.fetch = (async () => new Response('<html>502 Bad Gateway</html>', {
      status: 502,
      headers: { 'Content-Type': 'text/html' },
    })) as typeof fetch
    await assert.rejects(
      () => loadPropertySuggestions('environment-sessions'),
      /Environment sessions are unavailable \(502\)/,
    )
  } finally {
    globalThis.fetch = originalFetch
  }
})
