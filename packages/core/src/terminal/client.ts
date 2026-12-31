import fs from 'node:fs'
import http from 'node:http'
import { StringDecoder } from 'node:string_decoder'
import { setTimeout as delay } from 'node:timers/promises'
import { terminalServiceToken, terminalSocket } from './paths.js'
import { TerminalError, type TerminalState, type TerminalProvider, type DiagnosticRequest } from './types.js'
import type { EscalationOptions } from '../models/escalation-backend.js'
import type { BigBrotherSessionResult, ParsedBigBrotherEvent } from './providers/cli.js'

function readTerminalAuthToken(): string | undefined {
  const viewerToken = process.env.MH_TERMINAL_VIEWER_TOKEN?.trim()
  if (viewerToken) return viewerToken
  try {
    const stat = fs.lstatSync(terminalServiceToken)
    if (stat.isSymbolicLink() || !stat.isFile()) return undefined
    const token = fs.readFileSync(terminalServiceToken, 'utf8').trim()
    return token || undefined
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
}

async function readResponseText(response: http.IncomingMessage, maxBytes = 4 * 1024 * 1024): Promise<string> {
  const decoder = new StringDecoder('utf8')
  let body = ''
  let size = 0
  for await (const chunk of response) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buf.length
    if (size > maxBytes) {
      response.destroy()
      throw new TerminalError('Terminal response is too large')
    }
    body += decoder.write(buf)
  }
  body += decoder.end()
  return body
}

function parseJsonResponse(body: string, statusCode: number | undefined, fallbackError: string): any {
  let value: any
  try {
    value = body ? JSON.parse(body) : {}
  } catch {
    if (statusCode !== 200) throw new TerminalError(body.trim() || fallbackError, statusCode || 500)
    throw new TerminalError('Invalid JSON response from terminal service', 502)
  }
  if (statusCode !== 200) {
    const message = value && typeof value === 'object' && typeof value.error === 'string' && value.error
      ? value.error
      : body.trim() || fallbackError
    throw new TerminalError(message, statusCode || 500)
  }
  return value
}

function isExecuteSession(item: TerminalState['sessions'][number]): boolean {
  return item.mode === 'execute' || (item.mode === undefined && !item.diagnostic)
}

export async function terminalRequest(path: string, data?: unknown, signal?: AbortSignal): Promise<http.IncomingMessage> {
  const token = readTerminalAuthToken()
  return new Promise((resolve, reject) => {
    const request = http.request({
      socketPath: terminalSocket,
      path,
      method: data === undefined ? 'GET' : 'POST',
      agent: false,
      signal,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { 'x-terminal-token': token } : {}),
      },
    }, resolve)
    request.once('error', error => {
      const code = (error as NodeJS.ErrnoException).code
      reject(['ENOENT', 'ECONNREFUSED'].includes(code || '')
        ? new TerminalError('Terminal agent is stopped. Send a terminal message or start Terminal in Agent Monitor.', 503) : error)
    })
    request.end(data === undefined ? undefined : JSON.stringify(data))
  })
}

export async function terminalCall<T>(path: string, data?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await terminalRequest(path, data, AbortSignal.any([AbortSignal.timeout(10000), ...(signal ? [signal] : [])]))
  const body = await readResponseText(response)
  return parseJsonResponse(body, response.statusCode, 'Terminal request failed') as T
}

export async function getTerminalState(): Promise<TerminalState> {
  try { return await terminalCall('/state') } catch (error) {
    if (error instanceof TerminalError && error.status === 503) return { status: 'stopped', sessions: [] }
    throw error
  }
}

export async function startTerminalService(actor?: string): Promise<TerminalState> {
  const { getLockOwnerPid } = await import('../system/locks.js')
  let state = await getTerminalState()
  if (state.status === 'running') return state
  if (state.status === 'stopping') {
    for (let attempt = 0; attempt < 200; attempt++) {
      await delay(50)
      state = await getTerminalState()
      if (state.status === 'running') return state
      if (state.status === 'stopped' && getLockOwnerPid('agent-terminal') === undefined) break
    }
    if (state.status === 'stopping' || getLockOwnerPid('agent-terminal') !== undefined) {
      throw new TerminalError('Terminal agent is still stopping; retry shortly', 409)
    }
  }
  const { getAgentCatalogService } = await import('../agents/agent-catalog.js')
  const entry = getAgentCatalogService().getAgent('terminal')
  if (!entry?.canRun) throw new TerminalError('Terminal service must be registered and enabled in Agent Catalog', 409)
  const { startAgentProcess } = await import('../agents/agent-process-runner.js')
  let result = await startAgentProcess('terminal', { source: 'terminal', actor, useBootstrap: true, checkLock: true, waitForMs: 5000 })
  if (!result.started && !result.alreadyRunning) throw new TerminalError(result.error || 'Terminal agent failed to start')
  let retriedAfterExit = false
  for (let attempt = 0; attempt < 100; attempt++) {
    const current = await getTerminalState()
    if (current.status === 'running') return current
    if (result.alreadyRunning && !retriedAfterExit && current.status === 'stopped' && getLockOwnerPid('agent-terminal') === undefined) {
      retriedAfterExit = true
      result = await startAgentProcess('terminal', { source: 'terminal', actor, useBootstrap: true, checkLock: true, waitForMs: 5000 })
      if (!result.started && !result.alreadyRunning) throw new TerminalError(result.error || 'Terminal agent failed to start')
    }
    await delay(50)
  }
  throw new TerminalError('Terminal agent did not become ready. See Agent Monitor logs.')
}

export async function stopTerminalService(): Promise<void> {
  const { getLockOwnerPid } = await import('../system/locks.js')
  for (let round = 0; round < 100; round++) {
    const state = await getTerminalState()
    if (state.status !== 'stopped') {
      const ownerPid = getLockOwnerPid('agent-terminal')
      try {
        await terminalCall('/stop', {})
      } catch (error) {
        if (!(error instanceof TerminalError && error.status === 503)) throw error
      }
      // The response confirms child cleanup. Wait for the service to relinquish
      // its lock/registration as well, before reporting an independent stop.
      for (let attempt = 0; attempt < 100; attempt++) {
        const currentPid = getLockOwnerPid('agent-terminal')
        if (ownerPid !== undefined) {
          if (currentPid !== ownerPid) return
        } else if (currentPid === undefined && (await getTerminalState()).status === 'stopped') {
          return
        }
        await delay(25)
      }
      throw new TerminalError('Terminal sessions closed, but the agent did not finish shutting down')
    }
    if (getLockOwnerPid('agent-terminal') === undefined) {
      const { stopOfflineTerminal } = await import('./recovery.js')
      try {
        await stopOfflineTerminal()
        return
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          await delay(25)
          continue
        }
        throw error
      }
    }
    // Wait briefly when a starting or exiting daemon holds the lock while socket is offline.
    await delay(25)
  }
  throw new TerminalError('Terminal agent lock remained held while offline; retry stop')
}

export async function getBigBrotherSessionState() {
  const state = await getTerminalState()
  const sessions = state.sessions.filter(isExecuteSession)
  const session = sessions.find(item => item.phase === 'running') ?? sessions.at(-1)
  return { sessionOpen: !!session, processRunning: session?.phase === 'running', provider: session?.provider,
    phase: session?.phase || 'stopped', error: session?.error, id: session?.id }
}

export async function stopBigBrotherSession(): Promise<void> {
  const state = await getTerminalState()
  await Promise.all(state.sessions.filter(isExecuteSession)
    .map(item => terminalCall('/close', { id: item.id }).catch(error => {
      if (error instanceof TerminalError && error.status === 404) return
      throw error
    })))
}

export async function warmBigBrotherSession(provider: TerminalProvider,
  options: EscalationOptions = {}): Promise<void> {
  options.signal?.throwIfAborted()
  if ((await getTerminalState()).status !== 'running') await startTerminalService(options.username)
  options.signal?.throwIfAborted()
  const { onReasoningStep: _r, onChunk: _c, onWaitingForInput: _w, signal, ...serializable } = options
  const response = await terminalRequest('/warmup', { provider, options: serializable }, signal)
  const body = await readResponseText(response)
  parseJsonResponse(body, response.statusCode, 'Terminal warmup failed')
}

export async function executeInBigBrotherSession(provider: TerminalProvider, prompt: string,
  options: EscalationOptions = {}): Promise<BigBrotherSessionResult> {
  options.signal?.throwIfAborted()
  if ((await getTerminalState()).status !== 'running') await startTerminalService(options.username)
  options.signal?.throwIfAborted()
  const abort = new AbortController()
  const signal = options.signal ? AbortSignal.any([options.signal, abort.signal]) : abort.signal
  const { onReasoningStep, onChunk, onWaitingForInput: _waiting, signal: _signal, ...serializable } = options
  return readProviderResult('/execute', { provider, prompt, options: serializable }, signal, abort, onReasoningStep, onChunk)
}

export async function executeBigBrotherTool(request: DiagnosticRequest, signal?: AbortSignal): Promise<BigBrotherSessionResult> {
  signal?.throwIfAborted()
  const [{ getUserContext }, { getUserByUsername }] = await Promise.all([
    import('../storage/context.js'),
    import('../auth/users.js'),
  ])
  const alsUser = getUserContext()
  if (alsUser && alsUser.username && alsUser.username !== 'anonymous' && alsUser.role !== 'owner') {
    throw new TerminalError('Big Brother tool execution requires owner role', 403)
  }
  const normalizedUsername = typeof request.username === 'string' ? request.username.trim() : ''
  if (normalizedUsername) {
    if (normalizedUsername === 'guest' || normalizedUsername === 'anonymous') {
      throw new TerminalError('Big Brother tool execution requires owner role', 403)
    }
    const registered = getUserByUsername(normalizedUsername)
    if (registered && registered.role !== 'owner') {
      throw new TerminalError('Big Brother tool execution requires owner role', 403)
    }
  }
  await startTerminalService(request.username)
  const abort = new AbortController()
  return readProviderResult('/tool', request, signal ? AbortSignal.any([signal, abort.signal]) : abort.signal, abort)
}

async function readProviderResult(path: string, payload: unknown, signal: AbortSignal, abort: AbortController,
  onReasoningStep?: EscalationOptions['onReasoningStep'], onChunk?: EscalationOptions['onChunk']): Promise<BigBrotherSessionResult> {
  const response = await terminalRequest(path, payload, signal)
  try {
    if (response.statusCode !== 200) {
      const body = await readResponseText(response)
      parseJsonResponse(body, response.statusCode, 'Terminal request failed')
    }
    response.setEncoding('utf8')
    let buffered = ''
    for await (const chunk of response) {
      buffered += chunk
      if (buffered.length > 8 * 1024 * 1024) throw new TerminalError('Provider event exceeds transport limit')
      let end: number
      while ((end = buffered.indexOf('\n\n')) >= 0) {
        const frame = buffered.slice(0, end); buffered = buffered.slice(end + 2)
        if (!frame.startsWith('data: ')) continue
        const event = JSON.parse(frame.slice(6))
        if (event.type === 'error') throw new TerminalError(event.error)
        if (event.type === 'result') return event.result
        if (event.type === 'provider_event') {
          const parsed: ParsedBigBrotherEvent = event.event
          for (const step of parsed.reasoningSteps) onReasoningStep?.(step)
          for (const line of parsed.displayLines) onChunk?.(`${line}\n`)
        }
      }
    }
    throw new TerminalError('Terminal disconnected before Big Brother completed')
  } finally { abort.abort(); response.destroy() }
}
