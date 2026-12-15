import crypto from 'node:crypto'
import http, { type ServerResponse } from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { acquireLock } from '../locks.js'
import { unregisterAgent } from '../agent-monitor-registry.js'
import type { EscalationOptions } from '../escalation-backend.js'
import { TerminalRuntime } from './runtime.js'
import { recoverTerminalProcesses } from './recovery.js'
import {
  assertNotSymlink,
  ensurePrivateDirectory,
  terminalDirectory,
  terminalReceipts,
  terminalServiceToken,
  terminalSocket,
} from './paths.js'
import {
  TerminalError,
  type DiagnosticRequest,
  type TerminalAccess,
  type TerminalEvent,
  type TerminalProvider,
} from './types.js'

const PROVIDERS = new Set<TerminalProvider>(['claude-code', 'codex', 'gemini', 'qwen-code'])
const ACCESS_MODES = new Set<TerminalAccess>(['read-only', 'repair'])
const USERNAME_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/
const ESCALATION_OPTION_KEYS = new Set([
  'toolAccess', 'model', 'reasoningEffort', 'enableThinking', 'timeout',
  'sessionId', 'workingDirectory', 'username', 'images', 'modelRequest',
])
const TOOL_REQUEST_KEYS = new Set([
  'provider', 'prompt', 'data', 'model', 'reasoning', 'username', 'source',
  'toolTaskId', 'access', 'codeReview', 'chat',
])

type RequestAuth =
  | { kind: 'service' }
  | { kind: 'viewer'; sessionId: string }

function tokensEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return crypto.timingSafeEqual(a, b)
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isValidUsername(value: unknown): value is string {
  return typeof value === 'string' && USERNAME_PATTERN.test(value)
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: ReadonlySet<string>, label: string): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) throw new TerminalError(`Unexpected ${label} field: ${key}`, 400)
  }
}

function parseProvider(value: unknown): TerminalProvider {
  if (typeof value !== 'string' || !PROVIDERS.has(value as TerminalProvider)) {
    throw new TerminalError('Invalid provider request', 400)
  }
  return value as TerminalProvider
}

function parseEscalationOptions(raw: unknown): EscalationOptions {
  if (raw === undefined) return {}
  if (!isPlainObject(raw)) throw new TerminalError('Invalid provider options', 400)
  assertAllowedKeys(raw, ESCALATION_OPTION_KEYS, 'provider option')
  if (raw.toolAccess !== undefined && raw.toolAccess !== 'read-only') {
    throw new TerminalError('Invalid provider toolAccess option', 400)
  }
  if (raw.model !== undefined && typeof raw.model !== 'string') {
    throw new TerminalError('Invalid provider model option', 400)
  }
  if (raw.reasoningEffort !== undefined && typeof raw.reasoningEffort !== 'string') {
    throw new TerminalError('Invalid provider reasoningEffort option', 400)
  }
  if (raw.enableThinking !== undefined && typeof raw.enableThinking !== 'boolean') {
    throw new TerminalError('Invalid provider enableThinking option', 400)
  }
  if (raw.timeout !== undefined && (typeof raw.timeout !== 'number' || !Number.isFinite(raw.timeout) || raw.timeout < 0)) {
    throw new TerminalError('Invalid provider timeout option', 400)
  }
  if (raw.sessionId !== undefined && typeof raw.sessionId !== 'string') {
    throw new TerminalError('Invalid provider sessionId option', 400)
  }
  if (raw.workingDirectory !== undefined && typeof raw.workingDirectory !== 'string') {
    throw new TerminalError('Invalid provider workingDirectory option', 400)
  }
  if (raw.username !== undefined && !isValidUsername(raw.username)) {
    throw new TerminalError('Invalid provider username option', 400)
  }
  if (raw.images !== undefined && !Array.isArray(raw.images)) {
    throw new TerminalError('Invalid provider images option', 400)
  }
  if (raw.modelRequest !== undefined) {
    if (!isPlainObject(raw.modelRequest) || !Array.isArray(raw.modelRequest.messages)) {
      throw new TerminalError('Invalid provider modelRequest option', 400)
    }
  }
  return { ...raw } as EscalationOptions
}

function parseToolRequest(data: Record<string, unknown>): DiagnosticRequest {
  assertAllowedKeys(data, TOOL_REQUEST_KEYS, 'tool request')
  const provider = data.provider !== undefined ? parseProvider(data.provider) : undefined
  if (typeof data.prompt !== 'string' || !data.prompt.trim()) {
    throw new TerminalError('Invalid tool request prompt', 400)
  }
  if (typeof data.reasoning !== 'boolean') {
    throw new TerminalError('Invalid tool request reasoning flag', 400)
  }
  if (typeof data.toolTaskId !== 'string' || !data.toolTaskId.trim()) {
    throw new TerminalError('Tool execution requires a non-empty toolTaskId', 400)
  }
  if (data.model !== undefined && (typeof data.model !== 'string' || !data.model.trim())) {
    throw new TerminalError('Invalid tool request model', 400)
  }
  if (data.username !== undefined && !isValidUsername(data.username)) {
    throw new TerminalError('Invalid tool request username', 400)
  }
  if (data.access !== undefined && (typeof data.access !== 'string' || !ACCESS_MODES.has(data.access as TerminalAccess))) {
    throw new TerminalError('Invalid tool request access', 400)
  }
  if (data.source !== undefined && !isPlainObject(data.source)) {
    throw new TerminalError('Invalid tool request source', 400)
  }
  if (data.chat !== undefined && typeof data.chat !== 'boolean') {
    throw new TerminalError('Invalid tool request chat flag', 400)
  }
  let codeReview: DiagnosticRequest['codeReview']
  if (data.codeReview !== undefined) {
    if (!isPlainObject(data.codeReview)) {
      throw new TerminalError('Invalid codeReview payload', 400)
    }
    assertAllowedKeys(data.codeReview, new Set(['executionId', 'issueIds']), 'codeReview')
    if (typeof data.codeReview.executionId !== 'string' || !data.codeReview.executionId.trim()) {
      throw new TerminalError('Invalid codeReview executionId', 400)
    }
    if (!Array.isArray(data.codeReview.issueIds)
      || data.codeReview.issueIds.some(item => typeof item !== 'string' || !item.trim())) {
      throw new TerminalError('Invalid codeReview issueIds', 400)
    }
    if (!data.username) {
      throw new TerminalError('Code review requires a valid username', 400)
    }
    codeReview = {
      executionId: data.codeReview.executionId.trim(),
      issueIds: [...data.codeReview.issueIds],
    }
  }
  // Explicitly omit `chat` on /tool so callers cannot smuggle chat-mode admission.
  return {
    ...(provider !== undefined ? { provider } : {}),
    prompt: data.prompt,
    data: data.data,
    ...(data.model !== undefined ? { model: data.model.trim() } : {}),
    reasoning: data.reasoning,
    ...(data.username !== undefined ? { username: data.username } : {}),
    ...(data.source !== undefined ? { source: { ...data.source } } : {}),
    toolTaskId: data.toolTaskId.trim(),
    ...(data.access !== undefined ? { access: data.access as TerminalAccess } : {}),
    ...(codeReview ? { codeReview } : {}),
  }
}

function writeServiceTokenAtomically(token: string): void {
  assertNotSymlink(terminalServiceToken)
  const tempToken = path.join(terminalDirectory, `.service.token.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`)
  try {
    fs.writeFileSync(tempToken, token, { flag: 'wx', mode: 0o600 })
    fs.chmodSync(tempToken, 0o600)
    fs.renameSync(tempToken, terminalServiceToken)
  } catch (error) {
    try { fs.unlinkSync(tempToken) } catch {}
    throw error
  }
}

function removeStaleSocketBeforeBind(): void {
  try {
    const stat = fs.lstatSync(terminalSocket)
    if (stat.isSymbolicLink() || stat.isSocket()) {
      fs.unlinkSync(terminalSocket)
      return
    }
    throw new Error(`Refusing to overwrite non-socket path at ${terminalSocket}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
}

function scopeEventForAuth(event: TerminalEvent, auth: RequestAuth): TerminalEvent {
  if (auth.kind === 'service' || event.type !== 'state') return event
  return {
    type: 'state',
    state: {
      ...event.state,
      sessions: event.state.sessions.filter(session => session.id === auth.sessionId),
    },
  }
}

function send(res: ServerResponse, value: unknown): void {
  if (res.destroyed || res.writableEnded) return
  if (res.writableLength > 1024 * 1024) { res.destroy(new Error('Terminal viewer is too slow; reconnect for a snapshot')); return }
  res.write(`data: ${JSON.stringify(value)}\n\n`)
}
function stream(res: ServerResponse): void {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' })
  res.flushHeaders()
}
async function body(req: http.IncomingMessage): Promise<Record<string, any>> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > 24 * 1024 * 1024) throw new TerminalError('Terminal request is too large', 413)
    chunks.push(chunk)
  }
  try {
    const value = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected an object')
    return value
  }
  catch { throw new TerminalError('Invalid JSON request', 400) }
}

/** Private Unix socket only; public authentication remains in the shared API router. */
export async function runTerminalService(): Promise<void> {
  if (process.platform !== 'linux') throw new Error('Terminal service requires Linux process-session ownership')
  const lock = acquireLock('agent-terminal', { exitOnSignal: false })
  const serviceToken = crypto.randomBytes(32).toString('hex')
  let wroteToken = false
  let boundSocket = false
  let runtime: TerminalRuntime | undefined
  let shutdown: Promise<void> | undefined
  let finished = false
  let resolveDone!: () => void
  const done = new Promise<void>(resolve => { resolveDone = resolve })
  const finish = () => {
    if (finished) return
    finished = true
    server.close()
    server.closeAllConnections()
    resolveDone()
  }
  const server = http.createServer(async (req, res) => {
    const abort = new AbortController()
    res.once('close', () => abort.abort(new Error('Terminal request disconnected')))
    try {
      const owner = runtime!
      const rawToken = req.headers['x-terminal-token']
      const presentedToken = typeof rawToken === 'string' ? rawToken : ''
      let auth: RequestAuth
      if (presentedToken && tokensEqual(presentedToken, serviceToken)) {
        auth = { kind: 'service' }
      } else {
        const viewerSessionId = owner.resolveViewerSession(presentedToken)
        if (!viewerSessionId) throw new TerminalError('Unauthorized terminal request', 401)
        auth = { kind: 'viewer', sessionId: viewerSessionId }
      }

      const url = new URL(req.url || '/', 'http://terminal')
      if (auth.kind === 'viewer') {
        const viewerAllowed = (req.method === 'GET' && url.pathname === '/events')
          || (req.method === 'POST' && (url.pathname === '/close' || url.pathname === '/diagnostic-input'))
        if (!viewerAllowed) throw new TerminalError('Forbidden terminal request', 403)
      }

      const data = req.method === 'POST' ? await body(req) : {}
      let result: unknown
      if (req.method === 'GET' && url.pathname === '/state') result = owner.state()
      else if (req.method === 'GET' && url.pathname === '/events') {
        const id = url.searchParams.get('id')
        if (id !== null && !id.trim()) throw new TerminalError('Invalid session id', 400)
        if (auth.kind === 'viewer' && id !== auth.sessionId) {
          throw new TerminalError('Forbidden terminal request', 403)
        }
        if (abort.signal.aborted || res.destroyed) return
        let ready = false
        const buffered: TerminalEvent[] = []
        let heartbeat: NodeJS.Timeout | undefined
        let cleanedUp = false
        const cleanupStream = () => {
          if (cleanedUp) return
          cleanedUp = true
          owner.off('event', onEvent)
          if (heartbeat) {
            clearInterval(heartbeat)
            heartbeat = undefined
          }
        }
        const onEvent = (event: TerminalEvent) => {
          if (event.type === 'output' && event.id !== id) return
          const scoped = scopeEventForAuth(event, auth)
          if (!ready) {
            buffered.push(scoped)
            return
          }
          send(res, scoped)
        }
        owner.on('event', onEvent)
        res.once('close', cleanupStream)
        res.once('error', cleanupStream)
        try {
          const snapshot = id ? await owner.snapshot(id) : undefined
          if (abort.signal.aborted || res.destroyed) {
            cleanupStream()
            return
          }
          stream(res)
          if (abort.signal.aborted || res.destroyed) {
            cleanupStream()
            return
          }
          send(res, scopeEventForAuth({ type: 'state', state: owner.state() }, auth))
          if (snapshot) send(res, snapshot)
          ready = true
          for (const event of buffered.splice(0)) {
            if (abort.signal.aborted || res.destroyed) break
            send(res, event)
          }
          if (abort.signal.aborted || res.destroyed) {
            cleanupStream()
            return
          }
          heartbeat = setInterval(() => {
            if (res.destroyed || res.writableEnded) {
              cleanupStream()
              return
            }
            res.write(': heartbeat\n\n')
          }, 15000)
          heartbeat.unref()
        } catch (error) {
          cleanupStream()
          if (abort.signal.aborted || res.destroyed) return
          throw error
        }
        return
      } else if (req.method === 'POST' && url.pathname === '/close') {
        assertAllowedKeys(data, new Set(['id']), 'close request')
        if (typeof data.id !== 'string' || !data.id.trim()) throw new TerminalError('Invalid session id', 400)
        if (auth.kind === 'viewer' && data.id !== auth.sessionId) {
          throw new TerminalError('Forbidden terminal request', 403)
        }
        await owner.close(data.id)
        result = { success: true }
      } else if (req.method === 'POST' && url.pathname === '/message') {
        assertAllowedKeys(data, new Set(['message', 'username']), 'message request')
        if (typeof data.message !== 'string' || !data.message.trim() || !isValidUsername(data.username)) {
          throw new TerminalError('Expected a terminal message and username', 400)
        }
        result = await owner.submitMessage(data.username, data.message)
      } else if (req.method === 'POST' && url.pathname === '/tool') {
        const request = parseToolRequest(data)
        stream(res)
        const execution = await owner.executeTool(request, abort.signal)
        send(res, { type: 'result', result: execution })
        res.end()
        return
      } else if (req.method === 'POST' && url.pathname === '/diagnostic-input') {
        assertAllowedKeys(data, new Set(['id', 'message']), 'diagnostic input request')
        if (typeof data.id !== 'string' || !data.id.trim()) throw new TerminalError('Invalid session id', 400)
        if (auth.kind === 'viewer' && data.id !== auth.sessionId) {
          throw new TerminalError('Forbidden terminal request', 403)
        }
        if (typeof data.message !== 'string' || !data.message.trim()) throw new TerminalError('Invalid diagnostic message', 400)
        result = await owner.diagnosticInput(data.id, data.message)
      } else if (req.method === 'POST' && url.pathname === '/warmup') {
        assertAllowedKeys(data, new Set(['provider', 'options']), 'warmup request')
        const provider = parseProvider(data.provider)
        const options = parseEscalationOptions(data.options)
        await owner.warmup(provider, options)
        result = { success: true }
      } else if (req.method === 'POST' && url.pathname === '/execute') {
        assertAllowedKeys(data, new Set(['provider', 'prompt', 'options']), 'execute request')
        const provider = parseProvider(data.provider)
        if (typeof data.prompt !== 'string') throw new TerminalError('Invalid provider request', 400)
        const options = parseEscalationOptions(data.options)
        stream(res)
        const execution = await owner.execute(provider, data.prompt, options, abort.signal,
          event => send(res, { type: 'provider_event', event }))
        send(res, { type: 'result', result: execution })
        res.end()
        return
      } else if (req.method === 'POST' && url.pathname === '/stop') {
        assertAllowedKeys(data, new Set(), 'stop request')
        await stopSessions()
        if (res.destroyed || res.writableEnded) {
          finish()
          return
        }
        res.once('finish', finish)
        res.once('close', finish)
        res.once('error', finish)
        res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' })
        res.end(JSON.stringify({ success: true }))
        if (res.destroyed) finish()
        return
      } else throw new TerminalError('Unknown terminal operation', 404)
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(result))
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (res.destroyed || res.writableEnded) return
      if (res.headersSent) { send(res, { type: 'error', error: message }); res.end() }
      else {
        const status = error instanceof TerminalError ? error.status : 500
        res.writeHead(status, { 'Content-Type': 'application/json', ...(status === 401 || status === 403 ? { Connection: 'close' } : {}) })
        res.end(JSON.stringify({ error: message }))
      }
    }
  })
  const stopSessions = (): Promise<void> => {
    if (!shutdown) shutdown = runtime!.stop().catch(error => { shutdown = undefined; throw error })
    return shutdown
  }
  const onSignal = () => {
    void stopSessions().then(finish, error => {
      // Stay alive with receipts intact so the operator can retry the failed stop.
      console.error('[terminal] Shutdown failed:', error)
    })
  }
  try {
    ensurePrivateDirectory(terminalDirectory)
    await recoverTerminalProcesses()
    writeServiceTokenAtomically(serviceToken)
    wroteToken = true
    runtime = new TerminalRuntime(terminalReceipts)
    removeStaleSocketBeforeBind()
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error)
      server.once('error', onError)
      server.listen(terminalSocket, () => {
        server.off('error', onError)
        try {
          const stat = assertNotSymlink(terminalSocket)
          if (!stat?.isSocket()) throw new Error(`Expected terminal Unix socket at ${terminalSocket}`)
          fs.chmodSync(terminalSocket, 0o600)
          boundSocket = true
          resolve()
        } catch (error) { reject(error) }
      })
    })
    process.on('SIGTERM', onSignal)
    process.on('SIGINT', onSignal)
    console.log('[terminal] Ready; checking configured provider warmup')
    void runtime.warmupConfiguredProviders().catch(error => {
      console.error('[terminal] Provider warmup failed:', error)
    })
    await done
  } finally {
    process.off('SIGTERM', onSignal)
    process.off('SIGINT', onSignal)
    server.close()
    server.closeAllConnections()
    if (boundSocket) {
      try {
        const stat = fs.lstatSync(terminalSocket)
        if (stat.isSocket()) fs.unlinkSync(terminalSocket)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[terminal] Failed to unlink socket:', error)
      }
    }
    if (wroteToken) {
      try {
        const stat = fs.lstatSync(terminalServiceToken)
        if (!stat.isSymbolicLink() && stat.isFile()) fs.unlinkSync(terminalServiceToken)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.error('[terminal] Failed to unlink service token:', error)
      }
    }
    // The runner may launch through a tsx wrapper. The exclusive service lock
    // proves this registration still belongs to us during shutdown.
    unregisterAgent('terminal')
    lock.release()
  }
}
