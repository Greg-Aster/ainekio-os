import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import ts from 'typescript'
import { TerminalController } from './controller.js'

class Source extends EventTarget {
  static readonly CONNECTING = 0
  static readonly OPEN = 1
  static readonly CLOSED = 2
  static all: Source[] = []
  readyState = Source.OPEN
  onopen?: () => void
  onerror?: (() => void) | null
  onmessage?: ((event: { data: string }) => void) | null
  constructor(readonly url: string) { super(); Source.all.push(this) }
  close() { this.readyState = Source.CLOSED }
  send(value: unknown) { this.onmessage?.({ data: JSON.stringify(value) }) }
}
const originalFetch = globalThis.fetch
const originalSource = globalThis.EventSource
globalThis.EventSource = Source as unknown as typeof EventSource
const state = {
  status: 'running',
  toolSessionId: 'one',
  sessions: [{
    id: 'one',
    mode: 'tool',
    username: 'fixture',
    phase: 'running',
    title: 'Big Brother Tools',
    cols: 80,
    rows: 24,
    diagnostic: { pending: 0 },
  }],
}
function reply(value: unknown, status = 200) { return new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } }) }
const settle = () => new Promise(resolve => setImmediate(resolve))

function terminalChatFixture() {
  const svelte = readFileSync(new URL('./TerminalChat.svelte', import.meta.url), 'utf8')
  const script = svelte.match(/<script lang="ts">([\s\S]*?)<\/script>/)![1]
  const ast = ts.createSourceFile('TerminalChat.ts', script, ts.ScriptTarget.Latest, true)
  let mountCb: (() => void | (() => void)) | undefined
  let unmountCb: (() => void) | undefined
  const context = vm.createContext({
    TerminalController,
    onMount(cb: () => void | (() => void)) { mountCb = cb },
  })
  const body = ast.statements
    .filter(node => !ts.isImportDeclaration(node) && !ts.isLabeledStatement(node))
    .map(node => node.getText(ast).replace(/^export\s+/, ''))
    .join('\n')
  vm.runInContext(ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, context)
  return {
    svelte,
    context,
    field: (expr: string) => vm.runInContext(expr, context),
    mount() {
      const cleanup = mountCb?.()
      if (typeof cleanup === 'function') unmountCb = cleanup
    },
    unmount() {
      unmountCb?.()
      unmountCb = undefined
    },
  }
}

test.after(() => { globalThis.fetch = originalFetch; globalThis.EventSource = originalSource })

test('late initial response after disposal cannot subscribe or create a session', async () => {
  let resolve!: (value: Response) => void
  const urls: string[] = []
  globalThis.fetch = async url => { urls.push(String(url)); return new Promise<Response>(r => { resolve = r }) }
  const events: unknown[] = []
  const controller = new TerminalController(event => events.push(event), () => {})
  const pending = controller.refresh()
  controller.dispose()
  resolve(reply(state))
  await assert.rejects(pending, /aborted/)
  assert.deepEqual(urls, ['/api/terminal/state'])
  assert.deepEqual(events, [])
  assert.equal(Source.all.filter(source => source.readyState !== 2).length, 0)
})

test('stopped status creates no subscription; hide closes one stream without closing its shell', async () => {
  const calls: string[] = []
  globalThis.fetch = async url => { calls.push(String(url)); return reply({ status: 'stopped', sessions: [] }) }
  const controller = new TerminalController(() => {}, () => {})
  await controller.refresh()
  assert.equal(Source.all.filter(source => source.readyState !== 2).length, 0)
  globalThis.fetch = async url => { calls.push(String(url)); return reply(state) }
  await controller.refresh()
  assert.equal(Source.all.filter(source => source.readyState !== 2).length, 1)
  controller.dispose()
  assert.equal(Source.all.filter(source => source.readyState !== 2).length, 0)
  assert.deepEqual(calls, ['/api/terminal/state', '/api/terminal/state'])
})

test('failed close preserves selection; reconnect replaces the stream and stale events are ignored', async () => {
  globalThis.fetch = async () => reply(state)
  const events: unknown[] = []
  const errors: string[] = []
  const controller = new TerminalController(event => events.push(event), error => errors.push(error))
  try {
    await controller.refresh()
    const first = Source.all.at(-1)!
    globalThis.fetch = async () => reply({ error: 'permission denied' }, 500)
    await assert.rejects(controller.close(), /permission denied/)
    assert.equal(controller.selected, 'one')
    assert.equal(first.readyState, 2, 'failed control request replaces its released viewer')
    assert.equal(Source.all.at(-1)!.readyState, 1)
    Source.all.at(-1)!.onerror!()
    assert.equal(Source.all.filter(source => source.readyState !== 2).length, 1, 'native EventSource retains reconnect ownership')
    globalThis.fetch = async () => reply(state)
    await controller.refresh()
    const count = events.length
    first.send({ type: 'error', error: 'stale callback' })
    assert.equal(events.length, count)
    assert.equal(Source.all.filter(source => source.readyState !== 2).length, 1)
    assert.equal(errors.length, 1)
  } finally { controller.dispose() }
})

test('messages use shared admission and reattach to the same session without shell input', async () => {
  const writes: unknown[] = []
  globalThis.fetch = async (url, init) => {
    writes.push({ url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined })
    return reply({ sessionId: 'one', submissionId: 'receipt', status: 'submitted' })
  }
  const controller = new TerminalController(() => {}, () => {})
  try {
    await controller.send('first\nmessage')
    const first = Source.all.at(-1)!
    await controller.send('follow-up')
    assert.equal(first.readyState, 2)
    assert.equal(controller.selected, 'one')
    assert.equal(Source.all.at(-1)!.url, '/api/terminal/events?id=one')
    assert.deepEqual(writes, [
      { url: '/api/terminal/message', body: { message: 'first\nmessage' } },
      { url: '/api/terminal/message', body: { message: 'follow-up' } },
    ])
    globalThis.fetch = async () => reply({ error: 'provider unavailable' }, 500)
    await assert.rejects(controller.send('third'), /provider unavailable/)
    assert.equal(controller.selected, 'one')
  } finally { controller.dispose() }
})

test('terminal opens alongside existing streams and disposal closes only its own stream', async () => {
  globalThis.fetch = async () => reply(state)
  const background = Array.from({ length: 12 }, (_, i) => new Source(`/fixture-${i}`))
  const controller = new TerminalController(() => {}, () => {})
  try {
    await controller.refresh()
    const terminal = Source.all.at(-1)!
    assert.equal(terminal.url, '/api/terminal/events?id=one')
    assert.equal(terminal.readyState, 1)
    assert.ok(background.every(source => source.readyState === 1))
    controller.dispose()
    assert.equal(terminal.readyState, 2)
    assert.ok(background.every(source => source.readyState === 1))
  } finally { controller.dispose(); background.forEach(source => source.close()) }
})

test('a delayed initial state cannot detach a newly submitted terminal session', async () => {
  let release!: (response: Response) => void
  globalThis.fetch = async url => String(url).endsWith('/state')
    ? new Promise<Response>(resolve => { release = resolve })
    : reply({ sessionId: 'new-chat', submissionId: 'first', status: 'submitted' })
  const controller = new TerminalController(() => {}, () => {})
  try {
    const initial = controller.refresh()
    await controller.send('first message')
    release(reply({ status: 'stopped', sessions: [] }))
    await initial
    assert.equal(controller.selected, 'new-chat')
    assert.equal(Source.all.at(-1)!.url, '/api/terminal/events?id=new-chat')
    assert.equal(Source.all.at(-1)!.readyState, 1)
  } finally { controller.dispose() }
})

test('every terminal browser request is registered in Core behind the shared Astro transport', async () => {
  const { readFileSync } = await import('node:fs')
  const transport = readFileSync(new URL('../../pages/api/[...path].ts', import.meta.url), 'utf8')
  assert.match(transport, /@metahuman\/core\/api\/adapters\/astro/)
  assert.match(transport, /export const ALL = astroHandler/)
  const router = readFileSync(new URL('../../../../../packages/core/src/api/router.ts', import.meta.url), 'utf8')
  for (const [name, method] of [
    ['state', 'GET'],
    ['sessions', 'POST'],
    ['message', 'POST'],
    ['input', 'POST'],
    ['events', 'GET'],
    ['processes', 'GET'],
    ['process-stream', 'GET'],
  ]) {
    assert.ok(router.includes(`method: '${method}', pattern: '/api/terminal/${name}'`),
      `${method} /api/terminal/${name} must not fall through to an HTML 404`)
  }
})

test('follow-up admission, reconnect and close release their own stream before competing for an HTTP connection', async () => {
  const background = Array.from({ length: 5 }, (_, i) => new Source(`/occupied-${i}`))
  const requests: string[] = []
  globalThis.fetch = async (url, init) => {
    assert.ok(Source.all.filter(source => source.readyState !== 2).length < 6,
      'the terminal must release its viewer before a finite HTTP request can obtain a connection')
    requests.push(String(url))
    const body = init?.body ? JSON.parse(String(init.body)) : null
    if (String(url).endsWith('/message')) return reply({ sessionId: 'one', submissionId: body.message, status: 'submitted' })
    return reply(state)
  }
  const controller = new TerminalController(() => {}, () => {})
  try {
    await controller.refresh()
    for (const message of ['first follow-up', 'second follow-up']) {
      const previous = Source.all.at(-1)!
      assert.equal(Source.all.filter(source => source.readyState !== 2).length, 6)
      await controller.send(message)
      assert.equal(previous.readyState, 2)
      assert.equal(controller.selected, 'one')
    }
    await controller.refresh()
    await controller.close()
    assert.ok(requests.filter(url => url.endsWith('/message')).length === 2)
    assert.ok(background.every(source => source.readyState === 1), 'only this view releases its own stream')
  } finally { controller.dispose(); background.forEach(source => source.close()) }
})

test('non-JSON HTTP error and malformed 200 responses surface clean errors without SyntaxError', async () => {
  const controller = new TerminalController(() => {}, () => {})
  try {
    globalThis.fetch = async () => new Response('<html><body>502 Bad Gateway</body></html>', {
      status: 502,
      headers: { 'Content-Type': 'text/html' },
    })
    await assert.rejects(controller.refresh(), (err: unknown) => {
      assert.ok(err instanceof Error && !(err instanceof SyntaxError))
      assert.match(err.message, /502/)
      return true
    })

    globalThis.fetch = async () => new Response('Service temporarily unavailable', {
      status: 503,
      headers: { 'Content-Type': 'text/plain' },
    })
    await assert.rejects(controller.send('hello'), (err: unknown) => {
      assert.ok(err instanceof Error && !(err instanceof SyntaxError))
      assert.match(err.message, /unavailable/i)
      return true
    })

    globalThis.fetch = async () => new Response('Locked', { status: 423 })
    await assert.rejects(controller.refresh(), /Profile is locked/i)

    globalThis.fetch = async () => new Response('Unauthorized', { status: 401 })
    await assert.rejects(controller.refresh(), /access expired|sign in/i)

    globalThis.fetch = async () => new Response('<html>Login</html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html' },
    })
    await assert.rejects(controller.refresh(), (err: unknown) => {
      assert.ok(err instanceof Error && !(err instanceof SyntaxError))
      assert.match(err.message, /Invalid terminal response \(200\)/)
      return true
    })
  } finally { controller.dispose() }
})

test('permanent EventSource.CLOSED clears Reconnecting into an error state and surfaces 423/401/ended reasons', async () => {
  for (const scenario of [
    {
      name: 'profile locked 423',
      probe: () => reply({ error: 'Profile is locked. Unlock to continue.' }, 423),
      expect: /Profile is locked/i,
    },
    {
      name: 'auth expired 401',
      probe: () => new Response('Unauthorized', { status: 401 }),
      expect: /access expired|sign in/i,
    },
    {
      name: 'forbidden 403',
      probe: () => new Response('Forbidden', { status: 403 }),
      expect: /access denied/i,
    },
    {
      name: 'service unavailable 503',
      probe: () => reply({ error: 'Terminal service unavailable' }, 503),
      expect: /unavailable/i,
    },
    {
      name: 'session ended (404 on events, empty sessions on state)',
      probe: () => reply({ status: 'running', sessions: [] }),
      expect: /session ended/i,
    },
  ]) {
    const errors: string[] = []
    const events: unknown[] = []
    globalThis.fetch = async () => reply(state)
    const controller = new TerminalController(event => events.push(event), message => errors.push(message))
    try {
      await controller.refresh()
      const source = Source.all.at(-1)!
      const countBeforeClose = Source.all.length
      // Simulate prior transient blip showing Reconnecting…
      source.readyState = Source.CONNECTING
      source.onerror!()
      assert.match(errors.at(-1)!, /Reconnecting…/)

      // Browser then permanently closes EventSource on 401/403/404/423/503
      globalThis.fetch = async () => scenario.probe()
      source.readyState = Source.CLOSED
      source.onerror!()
      assert.equal(controller.selected, '', `${scenario.name}: must detach closed stream`)
      assert.doesNotMatch(errors.at(-1)!, /Reconnecting…/, `${scenario.name}: must immediately leave Reconnecting state`)

      await settle()
      assert.match(errors.at(-1)!, scenario.expect, `${scenario.name}: must surface concrete error reason`)
      assert.doesNotMatch(errors.at(-1)!, /Reconnecting…/)
      assert.equal(Source.all.length, countBeforeClose, `${scenario.name}: must not spin up a reconnect loop`)
    } finally { controller.dispose() }
  }

  // Explicit server type:'error' frame detaches and cannot be overwritten by a late onerror
  const errors: string[] = []
  const events: Array<{ type: string; error?: string }> = []
  globalThis.fetch = async () => reply(state)
  const controller = new TerminalController(event => events.push(event as any), message => errors.push(message))
  try {
    await controller.refresh()
    const source = Source.all.at(-1)!
    source.send({ type: 'error', error: 'Terminal access expired. Sign in again.' })
    assert.equal(controller.selected, '')
    assert.equal(source.readyState, Source.CLOSED)
    assert.equal(events.at(-1)?.type, 'error')
    assert.equal(events.at(-1)?.error, 'Terminal access expired. Sign in again.')
    source.onerror?.()
    assert.deepEqual(errors, [], 'closed error frame must not trigger Reconnecting…')
  } finally { controller.dispose() }
})

test('refresh sets controller.selected before emitting the state event', async () => {
  globalThis.fetch = async () => reply(state)
  const observedSelection: string[] = []
  const controller = new TerminalController(event => {
    if (event.type === 'state') observedSelection.push(controller.selected)
  }, () => {})
  try {
    await controller.refresh()
    assert.deepEqual(observedSelection, ['one'])

    globalThis.fetch = async () => reply({ status: 'stopped', sessions: [] })
    await controller.refresh()
    assert.deepEqual(observedSelection, ['one', ''])
  } finally { controller.dispose() }
})

test('send and close respect requestVersion so superseded responses cannot hijack newer state', async () => {
  // Delayed send superseded by refresh cannot reattach stale session
  let finishSend!: (res: Response) => void
  globalThis.fetch = async url => String(url).endsWith('/message')
    ? new Promise<Response>(resolve => { finishSend = resolve })
    : reply({ status: 'running', toolSessionId: 'newer', sessions: [{ ...state.sessions[0], id: 'newer' }] })
  const controller = new TerminalController(() => {}, () => {})
  try {
    const staleSend = controller.send('stale message')
    await controller.refresh()
    assert.equal(controller.selected, 'newer')
    finishSend(reply({ sessionId: 'stale-session', submissionId: 'sub-1', status: 'submitted' }))
    await staleSend
    assert.equal(controller.selected, 'newer')
    assert.equal(Source.all.at(-1)!.url, '/api/terminal/events?id=newer')
  } finally { controller.dispose() }

  // Delayed first send superseded by second send cannot reattach first session
  const sendResolvers: Array<(res: Response) => void> = []
  globalThis.fetch = async () => new Promise<Response>(resolve => { sendResolvers.push(resolve) })
  const controller2 = new TerminalController(() => {}, () => {})
  try {
    const first = controller2.send('first')
    const second = controller2.send('second')
    sendResolvers[1](reply({ sessionId: 'second-session', submissionId: 'sub-2', status: 'submitted' }))
    await second
    assert.equal(controller2.selected, 'second-session')
    sendResolvers[0](reply({ sessionId: 'first-session', submissionId: 'sub-1', status: 'submitted' }))
    await first
    assert.equal(controller2.selected, 'second-session')
    assert.equal(Source.all.at(-1)!.url, '/api/terminal/events?id=second-session')
  } finally { controller2.dispose() }

  // Delayed close superseded by send cannot clear the new session or trigger a stale refresh
  let finishClose!: (res: Response) => void
  const urls: string[] = []
  globalThis.fetch = async url => {
    urls.push(String(url))
    if (String(url).endsWith('/state')) return reply(state)
    if (String(url).endsWith('/sessions')) return new Promise<Response>(resolve => { finishClose = resolve })
    return reply({ sessionId: 'fresh-session', submissionId: 'sub-3', status: 'submitted' })
  }
  const controller3 = new TerminalController(() => {}, () => {})
  try {
    await controller3.refresh()
    urls.length = 0
    const closing = controller3.close()
    await controller3.send('keep going')
    assert.equal(controller3.selected, 'fresh-session')
    finishClose(reply({ success: true }))
    await closing
    assert.equal(controller3.selected, 'fresh-session')
    assert.deepEqual(urls, ['/api/terminal/sessions', '/api/terminal/message'])
  } finally { controller3.dispose() }
})

test('TerminalChat guards pre-mount/post-unmount close and send, tracks overlapping busy actions, clears stale transcript, and has zero {@html}', async () => {
  const ui = terminalChatFixture()
  assert.doesNotMatch(ui.svelte, /\{@html\b/, 'TerminalChat.svelte must never use {@html}')

  // Pre-mount calls are safely guarded
  await ui.context.close()
  assert.equal(ui.field('error'), '')
  assert.equal(ui.field('busy'), false)
  await assert.rejects(ui.context.send('too early'), /still loading/)

  // Mount with overlapping refresh + send: busy must stay true until BOTH complete
  let resolveInitialState!: (res: Response) => void
  let resolveSend!: (res: Response) => void
  let stateCalls = 0
  globalThis.fetch = async url => {
    if (String(url).endsWith('/state')) {
      stateCalls++
      if (stateCalls === 1) return new Promise<Response>(resolve => { resolveInitialState = resolve })
      return reply({ status: 'running', sessions: [] })
    }
    if (String(url).endsWith('/message')) return new Promise<Response>(resolve => { resolveSend = resolve })
    return reply({ success: true })
  }

  ui.mount()
  assert.equal(ui.field('busy'), true)
  const sending = ui.context.send('hello codex')
  assert.equal(ui.field('inFlightActions'), 2)
  assert.equal(ui.field('busy'), true)

  // Initial refresh finishes first while send is still pending
  resolveInitialState(reply(state))
  await settle()
  assert.equal(ui.field('inFlightActions'), 1)
  assert.equal(ui.field('busy'), true, 'busy must remain true while overlapping action is still in flight')

  resolveSend(reply({ sessionId: 'one', submissionId: 'sub-1', status: 'submitted' }))
  await sending
  assert.equal(ui.field('inFlightActions'), 0)
  assert.equal(ui.field('busy'), false)

  // Live session receives state and transcript, then disappears via SSE -> transcript & session cleared
  const liveSource = Source.all.at(-1)!
  liveSource.send({ type: 'state', state })
  liveSource.send({ type: 'screen', id: 'one', data: '', text: 'codex output line', cols: 80, rows: 24 })
  assert.equal(ui.field('session?.id'), 'one')
  assert.equal(ui.field('transcript'), 'codex output line')

  liveSource.send({ type: 'state', state: { status: 'running', sessions: [] } })
  assert.equal(ui.field('session'), undefined)
  assert.equal(ui.field('transcript'), '', 'stale transcript must clear when selected session disappears')
  assert.equal(liveSource.readyState, Source.CLOSED)

  // Re-establish session, populate transcript, then close() -> transcript cleared even if post-close refresh fails
  globalThis.fetch = async url => {
    if (String(url).endsWith('/state')) return reply(state)
    return reply({ success: true })
  }
  await ui.context.refresh()
  assert.equal(ui.field('session?.id'), 'one', 'refresh must populate session immediately on state event')
  Source.all.at(-1)!.send({ type: 'screen', id: 'one', data: '', text: 'before close', cols: 80, rows: 24 })
  assert.equal(ui.field('transcript'), 'before close')

  globalThis.fetch = async url => String(url).endsWith('/sessions')
    ? reply({ success: true })
    : new Response('Down', { status: 503 })
  await assert.rejects(ui.context.close(), /unavailable/i)
  assert.equal(ui.field('session'), undefined)
  assert.equal(ui.field('transcript'), '', 'transcript must clear after close even if follow-up refresh fails')

  // Post-unmount calls are safely guarded
  ui.unmount()
  await ui.context.close()
  await assert.rejects(ui.context.send('after unmount'), /still loading/)
})

test('TerminalSidebarPanel compiles cleanly, renders single Big Brother and Node.js App sub-tabs without duplicate CLI Terminal or {@html}, and opens zero streams during SSR', async () => {
  const { readFileSync } = await import('node:fs')
  const { compile } = await import('svelte/compiler')
  const { render } = await import('svelte/server')
  const { createRequire } = await import('node:module')
  const vm = await import('node:vm')

  const source = readFileSync(new URL('./TerminalSidebarPanel.svelte', import.meta.url), 'utf8')
  assert.doesNotMatch(source, /\{@html\b/, 'TerminalSidebarPanel.svelte must never use {@html}')

  const compiled = compile(source, { generate: 'server', css: 'injected', filename: 'TerminalSidebarPanel.svelte' }).js.code
  const ts = await import('typescript')
  const cjs = ts.default.transpileModule(compiled, {
    compilerOptions: { target: ts.default.ScriptTarget.ES2022, module: ts.default.ModuleKind.CommonJS },
  }).outputText

  const req = createRequire(import.meta.url)
  let ssrStreamCalls = 0
  const mod = { exports: {} as any }
  vm.runInNewContext(cjs, {
    module: mod,
    exports: mod.exports,
    require: (id: string) => {
      if (id === '../../lib/client/api-config') {
        return {
          apiEventSource: () => { ssrStreamCalls += 1; throw new Error('SSR must not open EventSource') },
          apiFetch: async () => reply({ status: 'stopped', sessions: [] }),
          readJsonSafe: async (r: Response) => r.json(),
        }
      }
      return req(id)
    },
  })

  const html = render(mod.exports.default).body
  assert.equal(ssrStreamCalls, 0)
  assert.match(html, /Big Brother/)
  assert.doesNotMatch(html, /CLI Terminal/)
  assert.match(html, /Node\.js App/)
})
