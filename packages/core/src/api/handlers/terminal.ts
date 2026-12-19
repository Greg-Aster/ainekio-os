import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import type { UnifiedHandler, UnifiedRequest } from '../types.js'
import { errorResponse, streamResponse } from '../types.js'
import { admitBufferEntry } from '../../conversation-buffer.js'
import { isProfileEncrypted, isProfileUnlocked } from '../../encryption.js'
import { resolveBigBrotherDelegationModel } from '../../model-resolver.js'
import { isProfileLockedError } from '../../profile-sync.js'
import { submitCoordinatorWork } from '../../queue/index.js'
import { validateSession } from '../../sessions.js'
import { storageClient } from '../../storage-client.js'
import { getTerminalState, startTerminalService, terminalCall, terminalRequest } from '../../terminal/client.js'
import {
  createTerminalProcessSseStream,
  listTerminalProcessStreams,
  parseProcessTailLines,
  resolveProcessStreamTarget,
} from '../../terminal/process-streams.js'
import { isRemoteTerminalHttpRequest } from '../../terminal/trust-policy.js'
import { TerminalError, type TerminalEvent, type TerminalSession, type TerminalState } from '../../terminal/types.js'
import { beginTTSUserTurn } from '../../tts/delivery-queue.js'
import { audit } from '../../audit.js'

const ERROR_BODY_TIMEOUT_MS = 5_000

function getProfileLockReason(username: string): string | null {
  const status = storageClient.status(username)
  if (!status.available && status.error && isProfileLockedError(new Error(status.error))) {
    return status.error
  }
  const resolved = storageClient.resolvePath({
    username,
    category: 'state',
    relativePath: 'conversation-buffer-conversation.json',
  })
  if (!resolved.success && resolved.error && isProfileLockedError(new Error(resolved.error))) {
    return resolved.error
  }
  if (
    resolved.success
    && resolved.profileRoot
    && isProfileEncrypted(resolved.profileRoot)
    && !isProfileUnlocked(resolved.profileRoot)
  ) {
    return 'Profile is locked. Please unlock with your encryption password.'
  }
  return null
}

function requireTerminalAccess(req: UnifiedRequest): string {
  if (
    !req?.user
    || !req.user.isAuthenticated
    || (req.user.role as string) === 'anonymous'
    || typeof req.user.username !== 'string'
    || !req.user.username.trim()
  ) {
    throw new TerminalError('Authentication required', 401)
  }
  if (req.user.role !== 'owner') {
    throw new TerminalError('Owner permissions required', 403)
  }
  const lockReason = getProfileLockReason(req.user.username)
  if (lockReason) {
    throw new TerminalError(lockReason, 423)
  }
  return req.user.username
}

function isOwnedBy(session: TerminalSession, username: string): boolean {
  return session.username === username
}

function sanitizeSession(session: TerminalSession): TerminalSession {
  const diagnostic = session.diagnostic
    ? {
        pending: session.diagnostic.pending,
        ...(session.diagnostic.submissionId !== undefined ? { submissionId: session.diagnostic.submissionId } : {}),
        ...(session.diagnostic.threadId !== undefined ? { threadId: session.diagnostic.threadId } : {}),
      }
    : undefined
  const trust = session.trust
    ? {
        trustLevel: session.trust.trustLevel,
        ...(session.trust.yoloMode !== undefined ? { yoloMode: session.trust.yoloMode } : {}),
        effectiveTier: session.trust.effectiveTier,
        onlineExposed: session.trust.onlineExposed,
        ...(session.trust.exposureSource !== undefined ? { exposureSource: session.trust.exposureSource } : {}),
        ...(session.trust.clampedReason !== undefined ? { clampedReason: session.trust.clampedReason } : {}),
        summary: session.trust.summary,
      }
    : undefined
  return {
    id: session.id,
    title: session.title,
    ...(session.mode !== undefined ? { mode: session.mode } : {}),
    ...(session.username !== undefined ? { username: session.username } : {}),
    ...(session.provider !== undefined ? { provider: session.provider } : {}),
    phase: session.phase,
    cols: session.cols,
    rows: session.rows,
    ...(session.error !== undefined ? { error: session.error } : {}),
    ...(diagnostic ? { diagnostic } : {}),
    ...(trust ? { trust } : {}),
  }
}

function filterStateForUser(state: TerminalState, username: string): TerminalState {
  const sessions = state.sessions
    .filter(session => isOwnedBy(session, username))
    .map(sanitizeSession)
  return {
    status: state.status,
    sessions,
    toolSessionId: sessions.find(session => session.mode === 'tool')?.id,
  }
}

function nextFrameBoundary(buffered: string): { index: number; length: number } | null {
  const lf = buffered.indexOf('\n\n')
  const crlf = buffered.indexOf('\r\n\r\n')
  if (lf < 0 && crlf < 0) return null
  if (lf >= 0 && (crlf < 0 || lf < crlf)) return { index: lf, length: 2 }
  return { index: crlf, length: 4 }
}

function failure(error: unknown) {
  if (isProfileLockedError(error)) {
    return errorResponse((error as Error).message, 423)
  }
  if (error instanceof TerminalError) {
    if (error.status >= 400 && error.status < 500) {
      return errorResponse(error.message, error.status)
    }
    if (error.status === 503) {
      if (/^Terminal agent is stopped\b/.test(error.message)) {
        return errorResponse(error.message, 503)
      }
      console.error('[terminal-api] Terminal service unavailable:', error)
      return errorResponse('Terminal service is unavailable', 503)
    }
  }
  console.error('[terminal-api] Terminal operation failed:', error)
  return errorResponse('Terminal operation failed', 500)
}

export const handleTerminalState: UnifiedHandler = async req => {
  try {
    const username = requireTerminalAccess(req)
    const state = await getTerminalState()
    return { status: 200, data: filterStateForUser(state, username) }
  } catch (error) { return failure(error) }
}

export const handleTerminalSession: UnifiedHandler = async req => {
  try {
    const username = requireTerminalAccess(req)
    const body = req.body
    if (!body || typeof body !== 'object' || Array.isArray(body) || body.action !== 'close') {
      throw new TerminalError('Invalid terminal action', 400)
    }
    if (typeof body.id !== 'string' || !body.id.trim()) {
      throw new TerminalError('Expected a terminal session id', 400)
    }
    const targetId = body.id.trim()
    const state = await getTerminalState()
    const target = state.sessions.find(session => session.id === targetId)
    if (!target || !isOwnedBy(target, username)) {
      throw new TerminalError('Terminal session no longer exists', 404)
    }
    const result = await terminalCall('/close', { id: target.id }, req.signal)
    audit({ level: 'info', category: 'action', event: 'terminal_session_close', actor: username, details: { id: target.id } })
    return { status: 200, data: result }
  } catch (error) { return failure(error) }
}

export const handleTerminalMessage: UnifiedHandler = async req => {
  try {
    const username = requireTerminalAccess(req)
    const remoteCheck = isRemoteTerminalHttpRequest(req)
    if (remoteCheck.remote) {
      audit({
        level: 'warn',
        category: 'security',
        event: 'terminal_remote_execution_blocked',
        actor: username,
        details: { reason: remoteCheck.reason, path: req.path },
      })
      throw new TerminalError(
        'Remote terminal execution is blocked over external network or tunnel connections.',
        403,
      )
    }
    const rawMessage = typeof req.body?.message === 'string' ? req.body.message : ''
    if (!rawMessage.trim()) {
      throw new TerminalError('Expected a terminal message', 400)
    }
    const chatSessionId = typeof req.body?.sessionId === 'string' && req.body.sessionId.trim()
      ? req.body.sessionId.trim()
      : undefined
    await startTerminalService(username)

    const nowMs = Date.now()
    const requestedAt = new Date(nowMs).toISOString()
    const submissionId = randomUUID()
    const userEntryKey = `terminal-direct:${submissionId}:user`
    await admitBufferEntry(username, 'terminal', {
      role: 'user',
      content: rawMessage,
      timestamp: nowMs,
      meta: {
        source: 'big-brother-tools',
        channel: 'terminal',
        speaker: username,
        directTerminal: true,
        idempotencyKey: userEntryKey,
        ...(chatSessionId ? { sessionId: chatSessionId } : {}),
      },
    })
    beginTTSUserTurn(username, 'user-input')

    const delegationModel = resolveBigBrotherDelegationModel(username)
    const task = await submitCoordinatorWork({
      type: 'big_brother_escalation',
      handler: 'environment.tools',
      resource: 'big-brother-tools',
      executionScope: 'independent',
      source: 'user',
      priority: 'critical',
      username,
      maxAttempts: 1,
      input: {
        request: rawMessage,
        selectedContext: {
          currentInstruction: rawMessage,
          delegatedRequest: rawMessage,
          directUserRequest: true,
        },
        responseContext: {
          currentInstruction: rawMessage,
          delegatedRequest: rawMessage,
        },
        requestedAt,
        inReplyTo: userEntryKey,
        options: {
          ...(delegationModel?.provider ? { provider: delegationModel.provider } : {}),
          ...(delegationModel?.model ? { model: delegationModel.model } : {}),
        },
        graphContext: {
          username,
          userId: req.user.userId,
          userRole: req.user.role,
          ...(chatSessionId ? { sessionId: chatSessionId } : {}),
        },
      },
    })

    let toolSessionId = (await getTerminalState()).sessions.find(
      session => session.mode === 'tool' && isOwnedBy(session, username),
    )?.id
    for (let attempt = 0; !toolSessionId && attempt < 4; attempt++) {
      await delay(25)
      toolSessionId = (await getTerminalState()).sessions.find(
        session => session.mode === 'tool' && isOwnedBy(session, username),
      )?.id
    }

    const receipt = {
      sessionId: toolSessionId || '',
      submissionId: task.id,
      taskId: task.id,
      status: 'submitted' as const,
    }
    audit({ level: 'info', category: 'action', event: 'terminal_message_submitted', actor: username, details: receipt })
    return { status: 200, data: receipt }
  } catch (error) { return failure(error) }
}

export const handleTerminalInput: UnifiedHandler = async req => {
  try {
    const username = requireTerminalAccess(req)
    const remoteCheck = isRemoteTerminalHttpRequest(req)
    if (remoteCheck.remote) {
      audit({
        level: 'warn',
        category: 'security',
        event: 'terminal_remote_execution_blocked',
        actor: username,
        details: { reason: remoteCheck.reason, path: req.path },
      })
      throw new TerminalError(
        'Remote terminal execution is blocked over external network or tunnel connections.',
        403,
      )
    }
    if (typeof req.body?.id !== 'string' || !req.body.id.trim()) {
      throw new TerminalError('Expected a terminal session id', 400)
    }
    if (typeof req.body?.message !== 'string' || !req.body.message.trim()) {
      throw new TerminalError('Expected a terminal message', 400)
    }
    const targetId = req.body.id.trim()
    const state = await getTerminalState()
    const target = state.sessions.find(session => session.id === targetId)
    if (!target || !isOwnedBy(target, username)) {
      throw new TerminalError('Terminal session no longer exists', 404)
    }
    if (target.mode !== 'tool') {
      throw new TerminalError('This terminal session does not accept interactive input', 400)
    }
    const receipt = await terminalCall(
      '/diagnostic-input',
      { id: target.id, message: req.body.message },
      req.signal,
    )
    audit({
      level: 'info',
      category: 'action',
      event: 'terminal_session_input_submitted',
      actor: username,
      details: { id: target.id, mode: target.mode, ...(receipt as Record<string, unknown>) },
    })
    return { status: 200, data: receipt }
  } catch (error) { return failure(error) }
}

export const handleTerminalProcesses: UnifiedHandler = async req => {
  try {
    requireTerminalAccess(req)
    const processes = await listTerminalProcessStreams()
    return { status: 200, data: { processes } }
  } catch (error) { return failure(error) }
}

export const handleTerminalProcessStream: UnifiedHandler = async req => {
  try {
    const username = requireTerminalAccess(req)
    const sessionId = req.sessionId || req.user.sessionId
    if (!sessionId) throw new TerminalError('Authentication required', 401)
    const authSession = validateSession(sessionId)
    if (!authSession || authSession.userId !== req.user.userId || authSession.role !== 'owner') {
      throw new TerminalError('Authentication required', 401)
    }
    const rawId = req.query?.id
    if (typeof rawId !== 'string' || !rawId.trim() || !/^[a-z0-9-]{1,64}$/.test(rawId.trim())) {
      throw new TerminalError('Invalid terminal process stream id', 400)
    }
    const id = rawId.trim()
    const lines = parseProcessTailLines(typeof req.query?.lines === 'string' ? req.query.lines : undefined)
    const target = await resolveProcessStreamTarget(id)
    const headers = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' }
    if (req.signal?.aborted) {
      return { ...streamResponse((async function* () {})()), headers }
    }
    const checkAccess = (): string | null => {
      const current = validateSession(sessionId)
      if (!current || current.userId !== req.user.userId || current.role !== 'owner') {
        return 'Terminal access expired. Sign in again.'
      }
      return getProfileLockReason(username)
    }
    const stream = createTerminalProcessSseStream({
      id,
      target,
      lines,
      signal: req.signal,
      checkAccess,
    })
    return { ...streamResponse(stream), headers }
  } catch (error) { return failure(error) }
}

export const handleTerminalEvents: UnifiedHandler = async req => {
  try {
    const username = requireTerminalAccess(req)
    const sessionId = req.sessionId || req.user.sessionId
    if (!sessionId) throw new TerminalError('Authentication required', 401)
    const authSession = validateSession(sessionId)
    if (!authSession || authSession.userId !== req.user.userId || authSession.role !== 'owner') {
      throw new TerminalError('Authentication required', 401)
    }

    let requestedId: string | undefined
    if (req.query?.id !== undefined) {
      if (typeof req.query.id !== 'string' || !req.query.id.trim()) {
        throw new TerminalError('Invalid terminal session id', 400)
      }
      requestedId = req.query.id.trim()
      const state = await getTerminalState()
      const target = state.sessions.find(session => session.id === requestedId)
      if (!target || !isOwnedBy(target, username)) {
        throw new TerminalError('Terminal session no longer exists', 404)
      }
    }

    const headers = { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' }
    if (req.signal?.aborted) {
      return { ...streamResponse((async function* () {})()), headers }
    }

    const abort = new AbortController()
    const signal = req.signal ? AbortSignal.any([req.signal, abort.signal]) : abort.signal
    const response = await terminalRequest(
      `/events${requestedId ? `?id=${encodeURIComponent(requestedId)}` : ''}`,
      undefined,
      signal,
    )
    response.setEncoding('utf8')

    if (response.statusCode !== 200) {
      let data = ''
      const errorTimer = setTimeout(() => response.destroy(), ERROR_BODY_TIMEOUT_MS)
      errorTimer.unref?.()
      try {
        for await (const chunk of response) data += chunk
      } catch {
        // Ignore truncated or aborted error body reads; fall back cleanly below.
      } finally {
        clearTimeout(errorTimer)
        abort.abort()
        response.destroy()
      }
      let message = 'Terminal request failed'
      try {
        const parsed = JSON.parse(data) as { error?: unknown }
        if (typeof parsed?.error === 'string' && parsed.error.trim()) {
          message = parsed.error.trim()
        }
      } catch {
        // Non-JSON upstream error payload; keep safe fallback message.
      }
      throw new TerminalError(message, response.statusCode || 502)
    }

    let cleanedUp = false
    const cleanup = () => {
      if (cleanedUp) return
      cleanedUp = true
      req.signal?.removeEventListener('abort', onClientAbort)
      abort.abort()
      response.destroy()
    }
    const onClientAbort = () => cleanup()
    if (req.signal?.aborted) {
      cleanup()
    } else {
      req.signal?.addEventListener('abort', onClientAbort, { once: true })
    }

    const ownedSessionIds = new Set<string>(requestedId ? [requestedId] : [])
    const checkStreamAccess = (): string | null => {
      const current = validateSession(sessionId)
      if (!current || current.userId !== req.user.userId || current.role !== 'owner') {
        return 'Terminal access expired. Sign in again.'
      }
      return getProfileLockReason(username)
    }
    const processFrame = (rawFrame: string): string | null => {
      const normalized = rawFrame.replace(/\r\n/g, '\n')
      const lines = normalized.split('\n')
      const dataLines = lines
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).replace(/^ /, ''))
      if (dataLines.length === 0) {
        return `${normalized}\n\n`
      }
      let event: TerminalEvent
      try {
        event = JSON.parse(dataLines.join('\n')) as TerminalEvent
      } catch {
        return null
      }
      if (event.type === 'state') {
        const filtered = filterStateForUser(event.state, username)
        ownedSessionIds.clear()
        for (const session of filtered.sessions) ownedSessionIds.add(session.id)
        return `data: ${JSON.stringify({ type: 'state', state: filtered })}\n\n`
      }
      if (event.type === 'screen' || event.type === 'output') {
        if (requestedId && event.id !== requestedId) return null
        if (!ownedSessionIds.has(event.id)) return null
        return `data: ${JSON.stringify(event)}\n\n`
      }
      if (event.type === 'error') {
        const safeError = typeof event.error === 'string' && event.error.trim()
          ? event.error.trim()
          : 'Terminal stream error'
        return `data: ${JSON.stringify({ type: 'error', error: safeError })}\n\n`
      }
      return null
    }

    const stream = (async function* () {
      let buffered = ''
      try {
        if (cleanedUp || req.signal?.aborted) return
        for await (const chunk of response) {
          buffered += String(chunk)
          let boundary: { index: number; length: number } | null
          while ((boundary = nextFrameBoundary(buffered)) !== null) {
            const rawFrame = buffered.slice(0, boundary.index)
            buffered = buffered.slice(boundary.index + boundary.length)
            // Re-validate session and profile lock on every complete frame, including heartbeats.
            const denial = checkStreamAccess()
            if (denial) {
              yield `data: ${JSON.stringify({ type: 'error', error: denial })}\n\n`
              return
            }
            if (!rawFrame) continue
            const out = processFrame(rawFrame)
            if (out !== null) yield out
          }
        }
      } catch (error) {
        if (cleanedUp || req.signal?.aborted) return
        console.error('[terminal-api] Terminal event stream error:', error)
        yield `data: ${JSON.stringify({ type: 'error', error: 'Terminal connection interrupted' })}\n\n`
      } finally {
        cleanup()
      }
    })()

    return { ...streamResponse(stream), headers }
  } catch (error) { return failure(error) }
}
