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

const { setAuditEnabled } = await import('../../audit.js')
setAuditEnabled(false)
const { eventBus } = await import('../../infrastructure/event-bus/client.js')
eventBus.disconnect()

const { registerProfileStorageConfigGetter } = await import('../../path-builder.js')
const { createUser, getProfileStorageConfig, updateProfileStorage } = await import('../../users.js')
const { initializeEncryption, lockProfile, unlockProfile } = await import('../../encryption.js')
const { closeSessionDatabase, createSession, deleteSession } = await import('../../sessions.js')
const { TerminalError } = await import('../../terminal/types.js')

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
  handleTerminalEvents,
} = await import('./terminal.js')

const lockedDirs = new Set<string>()
after(() => {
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
    { name: 'events', fn: handleTerminalEvents, extra: { sessionId: 'some-session' } },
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
      { id: 'enc-chat', title: 'Codex Terminal', phase: 'running', cols: 100, rows: 30, chat: { username: encryptedOwner.user.username } },
    ],
  })

  lockProfile(encryptedOwner.profileDir)
  try {
    assert.equal((await handleTerminalState(makeReq({ user: encUser }))).status, 423)
    assert.equal((await handleTerminalSession(makeReq({ user: encUser, method: 'POST', body: { action: 'close', id: 'enc-chat' } }))).status, 423)
    assert.equal((await handleTerminalMessage(makeReq({ user: encUser, method: 'POST', body: { message: 'hi' } }))).status, 423)
    assert.equal((await handleTerminalEvents(makeReq({ user: encUser, sessionId: encSession.id }))).status, 423)
    assert.equal(callHistory.length, 0)
    assert.equal(requestHistory.length, 0)
    assert.equal(startHistory.length, 0)

    unlockProfile(encryptedOwner.profileDir, encryptedOwner.encPassword)
    assert.equal((await handleTerminalState(makeReq({ user: encUser }))).status, 200)
    assert.equal((await handleTerminalSession(makeReq({ user: encUser, method: 'POST', body: { action: 'close', id: 'enc-chat' } }))).status, 200)
    assert.equal((await handleTerminalMessage(makeReq({ user: encUser, method: 'POST', body: { message: 'hi' } }))).status, 200)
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
        id: 'sess-a-chat',
        kind: 'provider',
        title: 'Codex Terminal',
        mode: 'chat',
        username: ownerA.user.username,
        chat: { username: ownerA.user.username },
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
        id: 'sess-b-chat',
        kind: 'provider',
        title: 'Codex Terminal',
        mode: 'chat',
        username: ownerB.user.username,
        chat: { username: ownerB.user.username },
        provider: 'codex',
        phase: 'running',
        cols: 100,
        rows: 30,
        diagnostic: { pending: 0, repairLog: '/home/owner-b/repair.log' },
      },
    ],
  })

  // State returns only owner-a's sessions, sanitized
  const stateRes = await handleTerminalState(makeReq())
  assert.equal(stateRes.status, 200)
  assert.equal(stateRes.data.chatSessionId, 'sess-a-chat')
  assert.deepEqual(stateRes.data.sessions.map((s: any) => s.id), ['sess-a-chat', 'sess-a-tool'])
  assert.equal('kind' in stateRes.data.sessions[0], false)
  assert.equal('internalSocketPath' in stateRes.data.sessions[0], false)
  assert.equal('repairLog' in stateRes.data.sessions[0].diagnostic, false)
  assert.deepEqual(stateRes.data.sessions[0].diagnostic, { pending: 1, submissionId: 'sub-a', threadId: 'thr-a' })

  // Closing another user's session returns 404 and never calls /close
  const crossClose = await handleTerminalSession(makeReq({
    method: 'POST',
    body: { action: 'close', id: 'sess-b-chat' },
  }))
  assert.equal(crossClose.status, 404)
  assert.equal(callHistory.length, 0)

  // Invalid actions and missing IDs return 400
  assert.equal((await handleTerminalSession(makeReq({ method: 'POST', body: { action: 'stop', id: 'sess-a-chat' } }))).status, 400)
  assert.equal((await handleTerminalSession(makeReq({ method: 'POST', body: { action: 'close', id: '   ' } }))).status, 400)

  // Closing own session forwards ONLY { id } and strips extra body fields
  const ownClose = await handleTerminalSession(makeReq({
    method: 'POST',
    body: { action: 'close', id: 'sess-a-chat', extra: 'must-not-forward', force: true },
  }))
  assert.equal(ownClose.status, 200)
  assert.deepEqual(callHistory, [{ endpoint: '/close', data: { id: 'sess-a-chat' } }])

  // Events with ?id=<other-user-session> returns 404 BEFORE opening upstream socket
  const sessionA = createSession(ownerA.user.id, 'owner')
  try {
    const crossEvents = await handleTerminalEvents(makeReq({
      sessionId: sessionA.id,
      query: { id: 'sess-b-chat' },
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
    upstream.write(`data: ${JSON.stringify({ type: 'output', id: 'sess-b-chat', data: 'SECRET OWNER B OUTPUT' })}\n\n`)
    upstream.write(`data: ${JSON.stringify({ type: 'screen', id: 'sess-b-chat', data: 'SECRET SCREEN', text: 'SECRET', cols: 100, rows: 30 })}\n\n`)
    upstream.write(`data: ${JSON.stringify({ type: 'output', id: 'sess-a-chat', data: 'OWNER A OUTPUT' })}\n\n`)
    upstream.end()

    const received: any[] = []
    for await (const frame of { [Symbol.asyncIterator]: () => iter }) {
      assert.ok(frame.startsWith('data: '))
      received.push(JSON.parse(frame.slice(6)))
    }
    assert.equal(received.length, 2)
    assert.equal(received[0].type, 'state')
    assert.deepEqual(received[0].state.sessions.map((s: any) => s.id), ['sess-a-chat', 'sess-a-tool'])
    assert.equal('repairLog' in received[0].state.sessions[0].diagnostic, false)
    assert.equal(received[1].type, 'output')
    assert.equal(received[1].id, 'sess-a-chat')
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
    title: 'Codex Terminal',
    phase: 'running',
    cols: 100,
    rows: 30,
    chat: { username: encryptedOwner.user.username },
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
