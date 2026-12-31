import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import test, { after, mock } from 'node:test'
import type http from 'node:http'
import type { UnifiedRequest } from '../types.js'

const isolatedRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-terminal-handlers-'))
process.env.METAHUMAN_ROOT = isolatedRoot

const { setAuditEnabled } = await import('../../system/audit.js')
setAuditEnabled(false)
const { eventBus } = await import('../../infrastructure/event-bus/client.js')
eventBus.disconnect()

const { registerProfileStorageConfigGetter } = await import('../../storage/path-builder.js')
const { createUser, getProfileStorageConfig, updateProfileStorage } = await import('../../auth/users.js')
const { initializeEncryption, lockProfile, unlockProfile } = await import('../../security/encryption.js')
const { closeSessionDatabase, createSession, deleteSession } = await import('../../auth/sessions.js')
const { TerminalError } = await import('../../terminal/types.js')

const submittedWork: any[] = []
const workMock = mock.module('../../queue/index.js', {
  namedExports: {
    submitCoordinatorWork: async (input: unknown) => {
      submittedWork.push(input)
      return { id: `bb-task-${submittedWork.length}` }
    },
  },
})

registerProfileStorageConfigGetter(getProfileStorageConfig)

interface MockIncomingMessage extends PassThrough {
  statusCode?: number
}

function createMockResponse(statusCode = 200): MockIncomingMessage {
  const stream = new PassThrough() as MockIncomingMessage
  stream.statusCode = statusCode
  return stream
}

let stateImpl: () => Promise<any> = async () => ({ status: 'running', sessions: [] })
let startImpl: (actor?: string) => Promise<any> = async () => ({ status: 'running', sessions: [] })
let callImpl: (endpoint: string, data?: unknown, signal?: AbortSignal) => Promise<any> = async () => ({ success: true })
let requestImpl: (endpoint: string, data?: unknown, signal?: AbortSignal) => Promise<http.IncomingMessage> = async () =>
  createMockResponse(200) as unknown as http.IncomingMessage

const callHistory: Array<{ endpoint: string; data?: unknown }> = []
const requestHistory: Array<{ endpoint: string; data?: unknown }> = []
const startHistory: Array<string | undefined> = []

const realClient = await import('../../terminal/client.js')
const clientMock = mock.module('../../terminal/client.js', {
  namedExports: {
    ...realClient,
    getTerminalState: async () => stateImpl(),
    startTerminalService: async (actor?: string) => {
      startHistory.push(actor)
      return startImpl(actor)
    },
    terminalCall: async (endpoint: string, data?: unknown, signal?: AbortSignal) => {
      callHistory.push({ endpoint, data })
      return callImpl(endpoint, data, signal)
    },
    terminalRequest: async (endpoint: string, data?: unknown, signal?: AbortSignal) => {
      requestHistory.push({ endpoint, data })
      return requestImpl(endpoint, data, signal)
    },
  },
})

const {
  handleTerminalState,
  handleTerminalSession,
  handleTerminalMessage,
  handleTerminalInput,
  handleTerminalEvents,
  handleTerminalProcesses,
  handleTerminalProcessStream,
} = await import('./terminal.js')

const { loadBufferForUser } = await import('../../buffers/conversation-buffer.js')
const lockedDirs = new Set<string>()
after(() => {
  workMock.restore()
  clientMock.restore()
  for (const dir of lockedDirs) lockProfile(dir)
  closeSessionDatabase()
  eventBus.disconnect()
  fs.rmSync(isolatedRoot, { recursive: true, force: true })
})

function createAccount(
  username: string,
  role: 'owner' | 'standard' | 'guest',
  options: { encrypted?: boolean; password?: string } = {},
) {
  const user = createUser(username, role === 'guest' ? '' : 'login-pass-123', role)
  const profileDir = path.join(isolatedRoot, 'profiles', username)
  fs.mkdirSync(profileDir, { recursive: true })
  const encPassword = options.password ?? 'enc-pass-123'
  if (options.encrypted) {
    initializeEncryption(profileDir, encPassword)
    updateProfileStorage(user.id, {
      path: profileDir,
      type: 'encrypted',
      encryption: { type: 'aes256', unlocked: true },
    })
    lockedDirs.add(profileDir)
  } else {
    updateProfileStorage(user.id, {
      path: profileDir,
      type: 'internal',
    })
  }
  return { user, profileDir, encPassword }
}

const ownerA = createAccount('owner-a', 'owner')
const ownerB = createAccount('owner-b', 'standard')
const encryptedOwner = createAccount('encrypted-owner', 'standard', { encrypted: true })
const standardUser = createAccount('standard-user', 'standard')
const guestUser = createAccount('guest-user', 'guest')

function makeReq(overrides: Partial<UnifiedRequest> = {}): UnifiedRequest {
  return {
    path: '/api/terminal/state',
    method: 'GET',
    user: {
      userId: ownerA.user.id,
      username: ownerA.user.username,
      role: 'owner',
      isAuthenticated: true,
    },
    ...overrides,
  }
}

function resetMocks() {
  callHistory.length = 0
  requestHistory.length = 0
  startHistory.length = 0
  stateImpl = async () => ({ status: 'running', sessions: [] })
  startImpl = async () => ({ status: 'running', sessions: [] })
  callImpl = async () => ({ success: true })
  requestImpl = async () => createMockResponse(200) as unknown as http.IncomingMessage
}

test('rejects unauthenticated (401) and non-owner (403) requests across all four terminal handlers', async () => {
  resetMocks()
  const handlers = [
    { name: 'state', fn: handleTerminalState, extra: {} },
    { name: 'session', fn: handleTerminalSession, extra: { method: 'POST' as const, body: { action: 'close', id: 'sess-1' } } },
    { name: 'message', fn: handleTerminalMessage, extra: { method: 'POST' as const, body: { message: 'hello' } } },
    { name: 'input', fn: handleTerminalInput, extra: { method: 'POST' as const, body: { id: 'sess-1', message: 'follow-up' } } },
    { name: 'events', fn: handleTerminalEvents, extra: { sessionId: 'some-session' } },
    { name: 'processes', fn: handleTerminalProcesses, extra: {} },
    { name: 'process-stream', fn: handleTerminalProcessStream, extra: { sessionId: 'some-session', query: { id: 'node-server' } } },
  ]

  const unauthUsers: Array<any> = [
    undefined,
    { userId: 'u', username: 'owner-a', role: 'owner', isAuthenticated: false },
    { userId: 'u', username: 'anonymous', role: 'anonymous', isAuthenticated: true },
    { userId: 'u', username: '', role: 'owner', isAuthenticated: true },
    { userId: 'u', username: '   ', role: 'owner', isAuthenticated: true },
  ]

  for (const h of handlers) {
    for (const user of unauthUsers) {
      const res = await h.fn(makeReq({ ...h.extra, user }))
      assert.equal(res.status, 401, `${h.name} should return 401 for unauthenticated user`)
      assert.equal(res.stream, undefined)
    }
    for (const nonOwner of [
      { userId: standardUser.user.id, username: standardUser.user.username, role: 'standard' as const, isAuthenticated: true },
      { userId: guestUser.user.id, username: guestUser.user.username, role: 'guest' as const, isAuthenticated: true },
    ]) {
      const res = await h.fn(makeReq({ ...h.extra, user: nonOwner }))
      assert.equal(res.status, 403, `${h.name} should return 403 for ${nonOwner.role}`)
      assert.equal(res.stream, undefined)
    }
  }
  assert.equal(callHistory.length, 0)
  assert.equal(requestHistory.length, 0)
  assert.equal(startHistory.length, 0)
})

test('handleTerminalEvents validates sessionId ownership and owner role before opening upstream socket', async () => {
  resetMocks()
  const ownerBSession = createSession(ownerB.user.id, 'owner')
  const standardSession = createSession(standardUser.user.id, 'standard')
  const revokedSession = createSession(ownerA.user.id, 'owner')
  deleteSession(revokedSession.id)

  for (const sessionId of [undefined, '', 'nonexistent', revokedSession.id, ownerBSession.id, standardSession.id]) {
    const res = await handleTerminalEvents(makeReq({ sessionId }))
    assert.equal(res.status, 401, `expected 401 for sessionId=${String(sessionId)}`)
    assert.equal(res.stream, undefined)
  }
  assert.equal(requestHistory.length, 0, 'invalid sessions must never open upstream socket')

  deleteSession(ownerBSession.id)
  deleteSession(standardSession.id)
})

test('rejects locked AES-256 profiles with 423 on all four handlers and allows unlocked profiles', async () => {
  resetMocks()
  const encSession = createSession(encryptedOwner.user.id, 'owner')
  const encUser = {
    userId: encryptedOwner.user.id,
    username: encryptedOwner.user.username,
    role: 'owner' as const,
    isAuthenticated: true,
  }
  stateImpl = async () => ({
    status: 'running',
    sessions: [
      { id: 'enc-tool', title: 'Big Brother Tools', mode: 'tool', phase: 'running', cols: 100, rows: 30, username: encryptedOwner.user.username },
    ],
  })

  lockProfile(encryptedOwner.profileDir)
  try {
    assert.equal((await handleTerminalState(makeReq({ user: encUser }))).status, 423)
    assert.equal((await handleTerminalSession(makeReq({ user: encUser, method: 'POST', body: { action: 'close', id: 'enc-tool' } }))).status, 423)
    assert.equal((await handleTerminalMessage(makeReq({ user: encUser, method: 'POST', body: { message: 'hi' } }))).status, 423)
    assert.equal((await handleTerminalEvents(makeReq({ user: encUser, sessionId: encSession.id }))).status, 423)
    assert.equal(callHistory.length, 0)
    assert.equal(requestHistory.length, 0)
    assert.equal(startHistory.length, 0)

    unlockProfile(encryptedOwner.profileDir, encryptedOwner.encPassword)
    assert.equal((await handleTerminalState(makeReq({ user: encUser }))).status, 200)
    assert.equal((await handleTerminalSession(makeReq({ user: encUser, method: 'POST', body: { action: 'close', id: 'enc-tool' } }))).status, 200)
    const msgRes = await handleTerminalMessage(makeReq({ user: encUser, method: 'POST', body: { message: 'hi from terminal' } }))
    assert.equal(msgRes.status, 200)
    assert.equal((msgRes.data as any).sessionId, 'enc-tool')
    assert.equal(submittedWork.at(-1)?.type, 'big_brother_escalation')
    assert.equal(submittedWork.at(-1)?.handler, 'environment.tools')
    assert.ok(loadBufferForUser(encryptedOwner.user.username, 'terminal').messages.some(m => m.role === 'user' && m.content === 'hi from terminal'))
    assert.equal(loadBufferForUser(encryptedOwner.user.username, 'conversation').messages.some(m => m.content === 'hi from terminal'), false)
    const upstream = createMockResponse(200)
    requestImpl = async () => upstream as unknown as http.IncomingMessage
    const ev = await handleTerminalEvents(makeReq({ user: encUser, sessionId: encSession.id }))
    assert.equal(ev.status, 200)
    upstream.end()
    for await (const _ of ev.stream!) {
      // drain
    }
  } finally {
    unlockProfile(encryptedOwner.profileDir, encryptedOwner.encPassword)
    deleteSession(encSession.id)
  }
})

test('enforces strict per-user session isolation, strips internal fields, and never forwards extra close fields', async () => {
  resetMocks()
  stateImpl = async () => ({
    status: 'running',
    sessions: [
      {
        id: 'sess-a-exec',
        kind: 'provider',
        title: 'Execute Session',
        mode: 'execute',
        username: ownerA.user.username,
        provider: 'codex',
        phase: 'running',
        cols: 100,
        rows: 30,
        internalSocketPath: '/run/secret.sock',
        diagnostic: { pending: 1, submissionId: 'sub-a', threadId: 'thr-a', repairLog: '/home/secret/repair.log' },
      },
      {
        id: 'sess-a-tool',
        kind: 'provider',
        title: 'Big Brother Tools',
        mode: 'tool',
        username: ownerA.user.username,
        provider: 'codex',
        phase: 'completed',
        cols: 100,
        rows: 30,
      },
      {
        id: 'sess-b-tool',
        kind: 'provider',
        title: 'Big Brother Tools',
        mode: 'tool',
        username: ownerB.user.username,
        provider: 'codex',
        phase: 'running',
        cols: 100,
        rows: 30,
        diagnostic: { pending: 0, repairLog: '/home/owner-b/repair.log' },
      },
    ],
  })

  // State returns only owner-a's sessions, sanitized, with single toolSessionId
  const stateRes = await handleTerminalState(makeReq())
  assert.equal(stateRes.status, 200)
  assert.equal(stateRes.data.toolSessionId, 'sess-a-tool')
  assert.deepEqual(stateRes.data.sessions.map((s: any) => s.id), ['sess-a-exec', 'sess-a-tool'])
  assert.equal('kind' in stateRes.data.sessions[0], false)
  assert.equal('internalSocketPath' in stateRes.data.sessions[0], false)
  assert.equal('repairLog' in stateRes.data.sessions[0].diagnostic, false)
  assert.deepEqual(stateRes.data.sessions[0].diagnostic, { pending: 1, submissionId: 'sub-a', threadId: 'thr-a' })

  // Closing another user's session returns 404 and never calls /close
  const crossClose = await handleTerminalSession(makeReq({
    method: 'POST',
    body: { action: 'close', id: 'sess-b-tool' },
  }))
  assert.equal(crossClose.status, 404)
  assert.equal(callHistory.length, 0)

  // Invalid actions and missing IDs return 400
  assert.equal((await handleTerminalSession(makeReq({ method: 'POST', body: { action: 'stop', id: 'sess-a-tool' } }))).status, 400)
  assert.equal((await handleTerminalSession(makeReq({ method: 'POST', body: { action: 'close', id: '   ' } }))).status, 400)

  // Closing own session forwards ONLY { id } and strips extra body fields
  const ownClose = await handleTerminalSession(makeReq({
    method: 'POST',
    body: { action: 'close', id: 'sess-a-tool', extra: 'must-not-forward', force: true },
  }))
  assert.equal(ownClose.status, 200)
  assert.deepEqual(callHistory, [{ endpoint: '/close', data: { id: 'sess-a-tool' } }])

  // Events with ?id=<other-user-session> returns 404 BEFORE opening upstream socket
  const sessionA = createSession(ownerA.user.id, 'owner')
  try {
    const crossEvents = await handleTerminalEvents(makeReq({
      sessionId: sessionA.id,
      query: { id: 'sess-b-tool' },
    }))
    assert.equal(crossEvents.status, 404)
    assert.equal(requestHistory.length, 0)

    const emptyIdEvents = await handleTerminalEvents(makeReq({
      sessionId: sessionA.id,
      query: { id: '  ' },
    }))
    assert.equal(emptyIdEvents.status, 400)
    assert.equal(requestHistory.length, 0)

    // Events without ?id filters state frames AND drops other users' output/screen frames
    const upstream = createMockResponse(200)
    requestImpl = async () => upstream as unknown as http.IncomingMessage
    const allEvents = await handleTerminalEvents(makeReq({ sessionId: sessionA.id }))
    assert.equal(allEvents.status, 200)
    const iter = allEvents.stream![Symbol.asyncIterator]()

    upstream.write(`data: ${JSON.stringify({ type: 'state', state: await stateImpl() })}\n\n`)
    upstream.write(`data: ${JSON.stringify({ type: 'output', id: 'sess-b-tool', data: 'SECRET OWNER B OUTPUT' })}\n\n`)
    upstream.write(`data: ${JSON.stringify({ type: 'screen', id: 'sess-b-tool', data: 'SECRET SCREEN', text: 'SECRET', cols: 100, rows: 30 })}\n\n`)
    upstream.write(`data: ${JSON.stringify({ type: 'output', id: 'sess-a-tool', data: 'OWNER A OUTPUT' })}\n\n`)
    upstream.end()

    const received: any[] = []
    for await (const frame of { [Symbol.asyncIterator]: () => iter }) {
      assert.ok(frame.startsWith('data: '))
      received.push(JSON.parse(frame.slice(6)))
    }
    assert.equal(received.length, 2)
    assert.equal(received[0].type, 'state')
    assert.deepEqual(received[0].state.sessions.map((s: any) => s.id), ['sess-a-exec', 'sess-a-tool'])
    assert.equal('repairLog' in received[0].state.sessions[0].diagnostic, false)
    assert.equal(received[1].type, 'output')
    assert.equal(received[1].id, 'sess-a-tool')
    assert.equal(received[1].data, 'OWNER A OUTPUT')
  } finally {
    deleteSession(sessionA.id)
  }
})

test('mid-stream SSE profile lock and session revocation close cleanly on frame boundaries without splicing', async () => {
  resetMocks()
  const encSession = createSession(encryptedOwner.user.id, 'owner')
  const encUser = {
    userId: encryptedOwner.user.id,
    username: encryptedOwner.user.username,
    role: 'owner' as const,
    isAuthenticated: true,
  }
  const ownedSession = {
    id: 'enc-sess-1',
    title: 'Big Brother Tools',
    mode: 'tool',
    phase: 'running',
    cols: 100,
    rows: 30,
    username: encryptedOwner.user.username,
  }
  stateImpl = async () => ({ status: 'running', sessions: [ownedSession] })

  // 1) Mid-frame chunk split + profile lock before frame completes
  const upstream1 = createMockResponse(200)
  requestImpl = async () => upstream1 as unknown as http.IncomingMessage
  try {
    const res = await handleTerminalEvents(makeReq({
      user: encUser,
      sessionId: encSession.id,
      query: { id: 'enc-sess-1' },
    }))
    assert.equal(res.status, 200)
    const iter = res.stream![Symbol.asyncIterator]()

    upstream1.write(`data: ${JSON.stringify({ type: 'state', state: { status: 'running', sessions: [ownedSession] } })}\n\n`)
    const first = await iter.next()
    assert.equal(first.done, false)
    assert.equal(JSON.parse(first.value.slice(6)).type, 'state')

    // Send first half of an output frame (no \n\n yet), then lock profile, then complete the frame
    const fullFrame = `data: ${JSON.stringify({ type: 'output', id: 'enc-sess-1', data: 'classified output' })}\n\n`
    upstream1.write(fullFrame.slice(0, 20))
    lockProfile(encryptedOwner.profileDir)
    upstream1.write(fullFrame.slice(20))

    const lockedFrame = await iter.next()
    assert.equal(lockedFrame.done, false)
    assert.ok(lockedFrame.value.startsWith('data: ') && lockedFrame.value.endsWith('\n\n'))
    const parsed = JSON.parse(lockedFrame.value.slice(6))
    assert.equal(parsed.type, 'error')
    assert.match(parsed.error, /locked|unlock/i)
    assert.equal((await iter.next()).done, true)
    assert.equal(upstream1.destroyed, true)
  } finally {
    unlockProfile(encryptedOwner.profileDir, encryptedOwner.encPassword)
  }

  // 2) Heartbeat triggers session revocation check
  const upstream2 = createMockResponse(200)
  requestImpl = async () => upstream2 as unknown as http.IncomingMessage
  const res2 = await handleTerminalEvents(makeReq({
    user: encUser,
    sessionId: encSession.id,
    query: { id: 'enc-sess-1' },
  }))
  assert.equal(res2.status, 200)
  const iter2 = res2.stream![Symbol.asyncIterator]()
  upstream2.write(': heartbeat\n\n')
  assert.equal((await iter2.next()).value, ': heartbeat\n\n')
  deleteSession(encSession.id)
  upstream2.write(': heartbeat\n\n')
  const revokedFrame = await iter2.next()
  assert.equal(revokedFrame.done, false)
  const parsedRevoked = JSON.parse(revokedFrame.value.slice(6))
  assert.equal(parsedRevoked.type, 'error')
  assert.match(parsedRevoked.error, /access expired/i)
  assert.equal((await iter2.next()).done, true)
  assert.equal(upstream2.destroyed, true)
})

test('sanitizes 500 errors, handles non-200 upstream responses safely, and prevents unstarted-generator socket leaks', async () => {
  resetMocks()
  const sessionA = createSession(ownerA.user.id, 'owner')
  try {
    // 500 internal error must never leak raw paths or details
    stateImpl = async () => { throw new Error('ENOENT: /home/secret/private.sock internal failure') }
    const internalErr = await handleTerminalState(makeReq())
    assert.equal(internalErr.status, 500)
    assert.equal(internalErr.error, 'Terminal operation failed')
    assert.equal(internalErr.error?.includes('/home/secret'), false)

    // TerminalError 500 is also sanitized
    stateImpl = async () => { throw new TerminalError('SQLITE_CORRUPT at /var/private/db.sqlite', 500) }
    const terminal500 = await handleTerminalState(makeReq())
    assert.equal(terminal500.status, 500)
    assert.equal(terminal500.error, 'Terminal operation failed')

    // Safe 503 stopped message is preserved
    startImpl = async () => {
      throw new TerminalError('Terminal agent is stopped. Send a terminal message or start Terminal in Agent Monitor.', 503)
    }
    const stopped = await handleTerminalMessage(makeReq({ method: 'POST', body: { message: 'hello' } }))
    assert.equal(stopped.status, 503)
    assert.match(stopped.error || '', /^Terminal agent is stopped/)

    // Non-200 upstream /events with non-JSON 500 body does not crash JSON.parse or leak body
    stateImpl = async () => ({ status: 'running', sessions: [] })
    requestImpl = async () => {
      const resp = createMockResponse(500)
      queueMicrotask(() => resp.end('<html>/secret/stacktrace</html>'))
      return resp as unknown as http.IncomingMessage
    }
    const badUpstream = await handleTerminalEvents(makeReq({ sessionId: sessionA.id }))
    assert.equal(badUpstream.status, 500)
    assert.equal(badUpstream.error, 'Terminal operation failed')

    // Pre-aborted signal returns empty stream without opening upstream socket
    requestHistory.length = 0
    const preAborted = new AbortController()
    preAborted.abort()
    const abortedRes = await handleTerminalEvents(makeReq({ sessionId: sessionA.id, signal: preAborted.signal }))
    assert.equal(abortedRes.status, 200)
    assert.equal(requestHistory.length, 0)

    // Unstarted generator still destroys upstream socket immediately when client aborts
    const upstream = createMockResponse(200)
    requestImpl = async () => upstream as unknown as http.IncomingMessage
    const clientAbort = new AbortController()
    const unstartedRes = await handleTerminalEvents(makeReq({ sessionId: sessionA.id, signal: clientAbort.signal }))
    assert.equal(unstartedRes.status, 200)
    assert.equal(upstream.destroyed, false)
    clientAbort.abort()
    assert.equal(upstream.destroyed, true, 'aborting before iterating must immediately destroy upstream socket')
  } finally {
    deleteSession(sessionA.id)
  }
})

test('handleTerminalInput enforces ownership, mode eligibility, and remote-tunnel blocking while forwarding operator input to tool and chat sessions', async () => {
  resetMocks()
  stateImpl = async () => ({
    status: 'running',
    sessions: [
      { id: 'bb-tool-a', mode: 'tool', username: ownerA.user.username, title: 'Big Brother Tools', phase: 'running', cols: 100, rows: 30 },
      { id: 'exec-only-a', mode: 'execute', username: ownerA.user.username, title: 'Execute', phase: 'running', cols: 100, rows: 30 },
      { id: 'bb-tool-b', mode: 'tool', username: ownerB.user.username, title: 'Other Tool', phase: 'running', cols: 100, rows: 30 },
    ],
  })
  callImpl = async (_endpoint, data: any) => ({ sessionId: data.id, submissionId: 'sub-42', status: 'submitted' })

  // Remote / Cloudflare-tunneled requests are blocked with 403
  const remoteRes = await handleTerminalInput(makeReq({
    path: '/api/terminal/input',
    method: 'POST',
    headers: { 'cf-connecting-ip': '203.0.113.9' },
    body: { id: 'bb-tool-a', message: 'remote attempt' },
  }))
  assert.equal(remoteRes.status, 403)
  assert.equal(callHistory.length, 0)

  // Cross-user session returns 404
  const crossRes = await handleTerminalInput(makeReq({
    path: '/api/terminal/input',
    method: 'POST',
    body: { id: 'bb-tool-b', message: 'cross attempt' },
  }))
  assert.equal(crossRes.status, 404)

  // Non-interactive execute session returns 400
  const execRes = await handleTerminalInput(makeReq({
    path: '/api/terminal/input',
    method: 'POST',
    body: { id: 'exec-only-a', message: 'exec attempt' },
  }))
  assert.equal(execRes.status, 400)

  // Owned Big Brother tool session forwards to /diagnostic-input
  const okRes = await handleTerminalInput(makeReq({
    path: '/api/terminal/input',
    method: 'POST',
    body: { id: 'bb-tool-a', message: 'check GPU 1 too' },
  }))
  assert.equal(okRes.status, 200)
  assert.deepEqual(callHistory, [{ endpoint: '/diagnostic-input', data: { id: 'bb-tool-a', message: 'check GPU 1 too' } }])
})

test('handleTerminalProcesses and handleTerminalProcessStream discover running log streams, enforce allowlist, stream snapshot+append, and clean up on abort', async () => {
  resetMocks()
  const prevDisableSystemd = process.env.MH_DISABLE_SYSTEMD_PROCESS_STREAMS
  process.env.MH_DISABLE_SYSTEMD_PROCESS_STREAMS = '1'
  const sessionA = createSession(ownerA.user.id, 'owner')

  try {
    const logsDir = path.join(isolatedRoot, 'logs')
    const runDir = path.join(logsDir, 'run')
    fs.mkdirSync(runDir, { recursive: true })
    const serverLogPath = path.join(logsDir, 'server.log')
    fs.writeFileSync(serverLogPath, '[server] started on :4321\n')
    fs.writeFileSync(path.join(runDir, 'event-bus.log'), '[event-bus] ready\n')
    fs.writeFileSync(path.join(runDir, 'event-bus.pid'), JSON.stringify({ pid: process.pid }))

    const procRes = await handleTerminalProcesses(makeReq({ path: '/api/terminal/processes' }))
    assert.equal(procRes.status, 200)
    const ids = (procRes.data as any).processes.map((p: any) => p.id)
    assert.ok(ids.includes('node-server'))
    assert.ok(ids.includes('event-bus'))

    // Unknown / traversal IDs are rejected
    const traversal = await handleTerminalProcessStream(makeReq({
      path: '/api/terminal/process-stream',
      sessionId: sessionA.id,
      query: { id: '../etc/passwd' },
    }))
    assert.equal(traversal.status, 400)

    const unknown = await handleTerminalProcessStream(makeReq({
      path: '/api/terminal/process-stream',
      sessionId: sessionA.id,
      query: { id: 'not-in-catalog' },
    }))
    assert.equal(unknown.status, 404)

    // Live SSE snapshot + append on logs/server.log
    const abort = new AbortController()
    const streamRes = await handleTerminalProcessStream(makeReq({
      path: '/api/terminal/process-stream',
      sessionId: sessionA.id,
      query: { id: 'node-server', lines: '50' },
      signal: abort.signal,
    }))
    assert.equal(streamRes.status, 200)
    assert.ok(streamRes.stream)

    const iterator = streamRes.stream[Symbol.asyncIterator]()
    const firstFrame = await iterator.next()
    assert.equal(firstFrame.done, false)
    const snap = JSON.parse(String(firstFrame.value).replace(/^data:\s*/, '').trim())
    assert.equal(snap.type, 'snapshot')
    assert.equal(snap.id, 'node-server')
    assert.match(snap.text, /\[server\] started on :4321/)

    fs.appendFileSync(serverLogPath, '[graph-pipeline] COMPLETE in 42ms\n')
    const secondFrame = await iterator.next()
    assert.equal(secondFrame.done, false)
    const appended = JSON.parse(String(secondFrame.value).replace(/^data:\s*/, '').trim())
    assert.equal(appended.type, 'append')
    assert.match(appended.text, /\[graph-pipeline\] COMPLETE in 42ms/)

    abort.abort()
    const ended = await iterator.next()
    assert.equal(ended.done, true)
  } finally {
    deleteSession(sessionA.id)
    if (prevDisableSystemd === undefined) delete process.env.MH_DISABLE_SYSTEMD_PROCESS_STREAMS
    else process.env.MH_DISABLE_SYSTEMD_PROCESS_STREAMS = prevDisableSystemd
  }
})
