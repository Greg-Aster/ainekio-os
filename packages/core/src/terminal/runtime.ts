import { EventEmitter } from 'node:events'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { spawn } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import { systemCodeReviewAuthorization } from '../help-tickets/code-review.js'
import { ROOT } from '../path-builder.js'
import { loadFreshOperatorConfig } from '../config.js'
import { loadBackendConfig } from '../llm-backend.js'
import { resolveModelForCognitiveMode } from '../model-resolver.js'
import { loadToolExecutorConfig } from '../tool-executor-config.js'
import { getUserByUsername, listUsers } from '../users.js'
import { getUserContext } from '../context.js'
import { storageClient } from '../storage-client.js'
import { isProfileLockedError } from '../profile-sync.js'
import { getBufferPathForUser } from '../conversation-buffer.js'
import type { EscalationOptions } from '../escalation-backend.js'
import { audit } from '../audit.js'
import { eventBus } from '../infrastructure/event-bus/client.js'
import { EventTypes } from '../infrastructure/event-bus/schema.js'
import { TerminalScreen } from './screen.js'
import { TerminalProcess } from './process.js'
import { TerminalError, type TerminalEvent, type TerminalSession, type TerminalState, type TerminalProvider, type DiagnosticRequest, type DiagnosticReceipt } from './types.js'
import { GeminiAcpServer } from './providers/gemini-acp-server.js'
import { runProvider } from './providers/session.js'
import { terminalHeading } from './presentation.js'
import { admitTerminalResponse } from './response.js'
import { resolveTerminalTrustPolicy } from './trust-policy.js'
import {
  isTerminalBigBrotherProviderInstalled,
  providerLabel,
  type BigBrotherSessionResult,
  type ParsedBigBrotherEvent,
  type TerminalProviderOptions,
} from './providers/cli.js'

interface OwnedSession {
  info: TerminalSession
  screen: TerminalScreen
  createdAt: number
  completedAt?: number
  close: () => Promise<void>
  closing?: Promise<void>
  ready?: Promise<void>
  diagnostic?: {
    active?: boolean
    toolTaskId?: string
    request: DiagnosticRequest
    pending: Array<{ id: string; receivedAt: string; request: DiagnosticRequest; complete?: (result: BigBrotherSessionResult) => void }>
    abort: AbortController
    finished?: Promise<void>
    cleanup?: () => Promise<void>
  }
}

function tokensEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function readBigBrotherInstructions(): string {
  const instructionsPath = path.join(ROOT, 'agents_big_brother')
  try {
    return fs.readFileSync(instructionsPath, 'utf8')
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    throw new Error(`Cannot read Big Brother instructions at ${instructionsPath}: ${detail}`)
  }
}

function isValidTerminalProvider(value: unknown): value is TerminalProvider {
  return value === 'claude-code' || value === 'codex' || value === 'gemini' || value === 'qwen-code'
}

function isLocalLlamaCppActive(username?: string): boolean {
  if (username && username.trim() && username !== 'anonymous' && username !== 'guest') {
    try {
      if (resolveModelForCognitiveMode('agent', 'coder', username).provider === 'llama-cpp') {
        return true
      }
    } catch {
      // Profile model registry may be uninitialized or locked; fall through to backend config.
    }
  }
  try {
    const backend = loadBackendConfig(true)
    if (backend.activeBackend === 'llama-cpp') return true
    if (backend.activeBackend === 'auto' && backend.preferredLocalBackend === 'llama-cpp') return true
  } catch {
    // Fall through to default when backend config is unreadable.
  }
  return false
}

function isQwenCodeAvailable(): boolean {
  try {
    const backend = loadToolExecutorConfig().backends['qwen-code']
    if (backend && backend.enabled === false) return false
  } catch {
    return false
  }
  return isTerminalBigBrotherProviderInstalled('qwen-code')
}

export function resolveInteractiveProvider(username?: string, requested?: TerminalProvider): TerminalProvider {
  if (isValidTerminalProvider(requested)) return requested
  let bigBrotherEnabled = false
  if (username && username.trim() && username !== 'anonymous' && username !== 'guest') {
    try {
      if (storageClient.exists({ username, category: 'config', relativePath: 'operator.json' })) {
        const bigBrother = loadFreshOperatorConfig(username).bigBrotherMode
        if (bigBrother?.enabled) {
          bigBrotherEnabled = true
          if (isValidTerminalProvider(bigBrother.provider)) {
            return bigBrother.provider
          }
        }
      }
    } catch {
      // Fall back when profile is uninitialized or locked
    }
  }
  if (!bigBrotherEnabled && isLocalLlamaCppActive(username) && isQwenCodeAvailable()) {
    return 'qwen-code'
  }
  return 'codex'
}

function resolveCommonGitDir(repoRoot: string): string | null {
  const dotGit = path.join(repoRoot, '.git')
  try {
    const stat = fs.lstatSync(dotGit)
    if (stat.isDirectory()) return fs.realpathSync(dotGit)
    if (!stat.isFile()) return null
    const raw = fs.readFileSync(dotGit, 'utf8')
    const match = /^gitdir:\s*(.+)$/m.exec(raw)
    if (!match) return null
    const gitDir = fs.realpathSync(path.resolve(repoRoot, match[1].trim()))
    const commonFile = path.join(gitDir, 'commondir')
    if (fs.existsSync(commonFile)) {
      const relCommon = fs.readFileSync(commonFile, 'utf8').trim()
      if (relCommon) return fs.realpathSync(path.resolve(gitDir, relCommon))
    }
    return gitDir
  } catch {
    return null
  }
}

function isRegisteredWorktreeOf(candidateDir: string, repoRoot: string): boolean {
  const commonGitDir = resolveCommonGitDir(repoRoot)
  if (!commonGitDir) return false
  const worktreesDir = path.join(commonGitDir, 'worktrees')
  let realWorktreesDir: string
  try {
    realWorktreesDir = fs.realpathSync(worktreesDir)
  } catch {
    return false
  }
  const dotGit = path.join(candidateDir, '.git')
  try {
    const stat = fs.lstatSync(dotGit)
    if (!stat.isFile() || stat.isSymbolicLink()) return false
    const match = /^gitdir:\s*(.+)$/m.exec(fs.readFileSync(dotGit, 'utf8'))
    if (!match) return false
    const realGitDir = fs.realpathSync(path.resolve(candidateDir, match[1].trim()))
    if (!realGitDir.startsWith(`${realWorktreesDir}${path.sep}`)) return false
    const backPointer = fs.readFileSync(path.join(realGitDir, 'gitdir'), 'utf8').trim()
    if (!backPointer) return false
    return fs.realpathSync(path.dirname(backPointer)) === candidateDir
  } catch {
    return false
  }
}

function resolveValidatedToolWorkingDirectory(request: DiagnosticRequest): string | undefined {
  if (!request.data || typeof request.data !== 'object' || Array.isArray(request.data)) {
    return undefined
  }
  const record = request.data as Record<string, unknown>
  let raw: unknown = record.workingDirectory
  if (
    raw === undefined
    && record.selectedContext
    && typeof record.selectedContext === 'object'
    && !Array.isArray(record.selectedContext)
  ) {
    raw = (record.selectedContext as Record<string, unknown>).workingDirectory
  }
  if (raw === undefined) return undefined
  if (typeof raw !== 'string' || !raw.trim() || !path.isAbsolute(raw) || raw.includes('\0')) {
    throw new TerminalError('Invalid tool workingDirectory', 400)
  }
  let resolvedDir: string
  try {
    resolvedDir = fs.realpathSync(raw)
    if (!fs.statSync(resolvedDir).isDirectory()) {
      throw new TerminalError('Tool workingDirectory is not a directory', 400)
    }
  } catch (error) {
    if (error instanceof TerminalError) throw error
    throw new TerminalError('Tool workingDirectory does not exist', 400)
  }
  const realRoot = fs.realpathSync(ROOT)
  if (resolvedDir === realRoot || resolvedDir.startsWith(`${realRoot}${path.sep}`)) {
    return resolvedDir
  }
  if (isRegisteredWorktreeOf(resolvedDir, realRoot)) {
    return resolvedDir
  }
  throw new TerminalError('Unauthorized tool workingDirectory outside workspace or registered worktree', 403)
}

/** Service-local owner. Construction starts no shells, timers, listeners, or providers. */
export class TerminalRuntime extends EventEmitter {
  private sessions = new Map<string, OwnedSession>()
  private viewerTokens = new Map<string, string>()
  private status: TerminalState['status'] = 'running'
  private geminiAcp: GeminiAcpServer
  constructor(readonly receipts: string) {
    super()
    this.setMaxListeners(0)
    this.geminiAcp = new GeminiAcpServer(receipts)
  }

  resolveViewerSession(token: string): string | undefined {
    if (!token) return undefined
    let matched: string | undefined
    for (const [sessionId, expected] of this.viewerTokens.entries()) {
      if (tokensEqual(token, expected)) matched = sessionId
    }
    return matched
  }

  state(): TerminalState {
    return {
      status: this.status,
      sessions: [...this.sessions.values()].map(s => ({
        ...s.info,
        ...(s.info.chat ? { chat: { ...s.info.chat } } : {}),
        ...(s.info.diagnostic ? { diagnostic: { ...s.info.diagnostic } } : {}),
      })),
    }
  }

  private changed(): void { this.emit('event', { type: 'state', state: this.state() } satisfies TerminalEvent) }

  private async reapCompletedToolSessions(): Promise<void> {
    const attempted = new Set<string>()
    while (this.sessions.size >= 10) {
      const oldest = [...this.sessions.values()]
        .filter(item => item.info.mode === 'tool' && !item.closing && !attempted.has(item.info.id)
          && (item.info.phase === 'completed' || item.info.phase === 'failed'))
        .sort((a, b) => (a.completedAt ?? a.createdAt) - (b.completedAt ?? b.createdAt))[0]
      if (!oldest) {
        const closingTool = [...this.sessions.values()]
          .find(item => item.info.mode === 'tool' && item.closing && !attempted.has(item.info.id))
        if (closingTool?.closing) {
          attempted.add(closingTool.info.id)
          await closingTool.closing.catch(() => {})
          continue
        }
        break
      }
      attempted.add(oldest.info.id)
      try {
        await this.close(oldest.info.id)
      } catch (error) {
        if (error instanceof TerminalError && error.status === 404) continue
      }
    }
  }

  private async admit(): Promise<void> {
    if (this.status !== 'running') throw new TerminalError('Terminal agent is stopping', 409)
    if (this.sessions.size >= 10) await this.reapCompletedToolSessions()
    if (this.status !== 'running') throw new TerminalError('Terminal agent is stopping', 409)
    if (this.sessions.size >= 10) throw new TerminalError('Close a terminal before opening another (limit 10)', 409)
  }

  private findInteractiveSession(mode: 'chat' | 'tool', username: string | undefined, toolTaskId: string | undefined): OwnedSession | undefined {
    return [...this.sessions.values()].find(item =>
      item.diagnostic
      && !item.closing
      && item.info.mode === mode
      && item.info.username === username
      && item.diagnostic.toolTaskId === (mode === 'tool' ? toolTaskId : undefined),
    )
  }

  private get(id: string): OwnedSession {
    const session = this.sessions.get(id)
    if (!session) throw new TerminalError('Terminal session no longer exists', 404)
    return session
  }

  private async write(session: OwnedSession, data: string): Promise<void> {
    if (session.closing || !this.sessions.has(session.info.id)) return
    await session.screen.write(data)
    if (session.closing || !this.sessions.has(session.info.id)) return
    this.emit('event', { type: 'output', id: session.info.id, data, ...(session.info.chat ? { text: await session.screen.text() } : {}) } satisfies TerminalEvent)
  }

  async snapshot(id: string): Promise<TerminalEvent> {
    const session = this.get(id)
    return { type: 'screen', id, data: await session.screen.snapshot(), text: await session.screen.text(), cols: session.info.cols, rows: session.info.rows }
  }

  async close(id: string): Promise<void> {
    const session = this.get(id)
    if (session.closing) return session.closing
    session.info.phase = 'stopping'; this.changed()
    session.closing = (async () => {
      try {
        await session.close()
        await session.screen.snapshot() // drain pending writes before disposing
        session.screen.dispose()
        this.sessions.delete(id)
        this.viewerTokens.delete(id)
      } catch (error) {
        session.info.phase = 'failed'
        session.info.error = error instanceof Error ? error.message : String(error)
        session.completedAt = Date.now()
        throw error
      } finally { session.closing = undefined; this.changed() }
    })()
    return session.closing
  }

  async execute(provider: TerminalProvider, prompt: string, options: EscalationOptions, signal: AbortSignal,
    observe: (event: ParsedBigBrotherEvent) => void): Promise<BigBrotherSessionResult> {
    if (this.status !== 'running') throw new TerminalError('Terminal agent is stopping', 409)
    const cancellation = new AbortController()
    const combined = AbortSignal.any([signal, cancellation.signal])
    let session: OwnedSession | undefined
    try {
      for (const old of [...this.sessions.values()]) {
        if (old.info.mode === 'execute' && !old.closing
          && (old.info.phase === 'completed' || old.info.phase === 'failed')) {
          try {
            await this.close(old.info.id)
          } catch (error) {
            if (error instanceof TerminalError && error.status === 404) continue
            throw error
          }
        }
      }
      combined.throwIfAborted()
      if (this.status !== 'running') throw new TerminalError('Terminal agent is stopping', 409)
      const id = randomUUID()
      const trustPolicy = resolveTerminalTrustPolicy({
        username: options.username,
        mode: 'execute',
        requestedAccess: options.toolAccess === 'read-only' ? 'read-only' : undefined,
      })
      const effectiveOptions: TerminalProviderOptions = {
        ...options,
        ...(trustPolicy.policyTier
          ? {
              policyTier: trustPolicy.policyTier,
              trustLevel: trustPolicy.trustLevel,
              onlineExposed: trustPolicy.onlineExposed,
              ...(trustPolicy.policyTier === 'read-only' ? { toolAccess: 'read-only' as const } : {}),
            }
          : {}),
      }
      session = {
        info: {
          id,
          mode: 'execute',
          ...(options.username ? { username: options.username } : {}),
          provider,
          title: `Big Brother · ${provider}`,
          phase: 'running',
          cols: 100,
          rows: 30,
          ...(trustPolicy.status ? { trust: trustPolicy.status } : {}),
        },
        screen: new TerminalScreen(100, 30),
        createdAt: Date.now(),
        close: async () => {},
      }
      const current = session
      this.sessions.set(id, current)
      if (trustPolicy.clamped) {
        audit({
          level: 'warn',
          category: 'security',
          event: 'terminal_trust_policy_clamped',
          actor: options.username || 'terminal',
          details: {
            provider,
            id,
            mode: 'execute',
            trustLevel: trustPolicy.trustLevel,
            effectiveTier: trustPolicy.policyTier,
            onlineExposed: trustPolicy.onlineExposed,
            exposureSource: trustPolicy.exposureSource,
            clampedReason: trustPolicy.clampedReason,
          },
        })
      }
      let cleanup: (() => Promise<void>) | undefined
      const finished = provider === 'gemini' && effectiveOptions.modelRequest
        ? this.geminiAcp.executeTurn(effectiveOptions, combined, data => this.write(current, data), observe)
        : runProvider(provider, prompt, effectiveOptions, this.receipts, combined,
            data => this.write(current, data), observe, release => { cleanup = release }).then(result => {
              cleanup = undefined
              return result
            })
      current.close = async () => {
        cancellation.abort(new Error('Big Brother terminal closed'))
        try {
          await finished
        } catch {
          // A failed stop retains the actual process owner for a later retry;
          // a settled turn with no process cleanup obligation is safe to reap.
          if (cleanup) {
            await cleanup()
            cleanup = undefined
          }
        }
      }
      audit({ level: 'info', category: 'action', event: 'big_brother_session_started', actor: options.username || 'terminal', details: { provider, id, sessionId: options.sessionId } })
      eventBus.emit('big-brother', EventTypes.BIG_BROTHER_ESCALATION_STARTED, { provider, id, username: options.username })
      this.changed()
      const result = await finished
      current.info.phase = result.success ? 'completed' : 'failed'
      current.info.error = result.error
      current.completedAt = Date.now()
      audit({ level: result.success ? 'info' : 'error', category: 'action', event: result.success ? 'big_brother_session_completed' : 'big_brother_session_failed', actor: options.username || 'terminal', details: { provider, id, error: result.error } })
      eventBus.emit('big-brother', EventTypes.BIG_BROTHER_ESCALATION_COMPLETED, { provider, id, success: result.success })
      await this.write(current, `\r\n${result.success ? 'Completed. Final response sent to chat.' : result.error}\r\n`)
      return result
    } catch (error) {
      if (session) {
        session.info.phase = 'failed'
        session.info.error = error instanceof Error ? error.message : String(error)
        session.completedAt = Date.now()
      }
      throw error
    } finally { this.changed() }
  }

  async warmup(provider: TerminalProvider, options: EscalationOptions = {}): Promise<void> {
    if (this.status !== 'running') throw new TerminalError('Terminal agent is stopping', 409)
    if (provider === 'gemini') {
      const { modelId } = await this.geminiAcp.warmup(options)
      audit({
        level: 'info',
        category: 'action',
        event: 'big_brother_provider_warmed',
        actor: options.username || 'terminal',
        details: { provider, model: modelId },
      })
    }
  }

  async warmupConfiguredProviders(): Promise<void> {
    if (this.status !== 'running') return
    let users: Array<{ username: string }>
    try {
      users = listUsers()
    } catch {
      return
    }
    for (const user of users) {
      if (this.status !== 'running') return
      const username = user.username
      if (!username) continue
      try {
        if (!storageClient.exists({ username, category: 'config', relativePath: 'operator.json' })) continue
        const bigBrother = loadFreshOperatorConfig(username).bigBrotherMode
        if (!bigBrother?.enabled || bigBrother.provider !== 'gemini') continue
        await this.warmup('gemini', {
          username,
          model: bigBrother.model,
          reasoningEffort: bigBrother.reasoningEffort,
        })
      } catch (error) {
        if (isProfileLockedError(error)) continue
        audit({
          level: 'warn',
          category: 'system',
          event: 'big_brother_provider_warmup_failed',
          actor: username,
          details: { provider: 'gemini', error: error instanceof Error ? error.message : String(error) },
        })
      }
    }
  }

  async submitMessage(username: string, message: string): Promise<DiagnosticReceipt> {
    return this.submitInteractive('chat', { chat: true, prompt: message, data: null, reasoning: false, username })
  }

  private async submitInteractive(
    mode: 'chat' | 'tool',
    rawRequest: DiagnosticRequest,
    complete?: (result: BigBrotherSessionResult) => void,
  ): Promise<DiagnosticReceipt> {
    if (mode === 'chat' && (!rawRequest.username || !rawRequest.username.trim())) {
      throw new TerminalError('Expected a terminal message and username', 400)
    }
    const toolTaskId = mode === 'tool' ? rawRequest.toolTaskId?.trim() : undefined
    if (mode === 'tool' && !toolTaskId) {
      throw new TerminalError('Tool execution requires a non-empty toolTaskId', 400)
    }
    const request: DiagnosticRequest = mode === 'chat'
      ? { ...rawRequest, chat: true, toolTaskId: undefined }
      : { ...rawRequest, chat: undefined, toolTaskId }

    let session = this.findInteractiveSession(mode, request.username, toolTaskId)
    if (!session) {
      await this.admit()
      session = this.findInteractiveSession(mode, request.username, toolTaskId)
    }
    if (!session) {
      if (this.status !== 'running') throw new TerminalError('Terminal agent is stopping', 409)
      if (this.sessions.size >= 10) throw new TerminalError('Close a terminal before opening another (limit 10)', 409)
      const id = randomUUID()
      const viewerToken = randomBytes(32).toString('hex')
      const diagnostic: NonNullable<OwnedSession['diagnostic']> = {
        toolTaskId,
        request,
        pending: [],
        abort: new AbortController(),
      }
      const selectedProvider: TerminalProvider = resolveInteractiveProvider(
        request.username,
        mode === 'chat' ? undefined : request.provider,
      )
      const initialTrust = resolveTerminalTrustPolicy({
        username: request.username,
        mode,
        requestedAccess: request.access,
        isCodeReview: Boolean(request.codeReview),
        source: request.source,
      })
      session = {
        info: {
          id,
          mode,
          ...(request.username ? { username: request.username } : {}),
          provider: selectedProvider,
          title: mode === 'chat' ? `${providerLabel(selectedProvider)} Terminal` : 'Big Brother Tools',
          phase: 'completed',
          cols: 100,
          rows: 30,
          ...(mode === 'chat' ? { chat: { username: request.username! } } : {}),
          diagnostic: { pending: 0 },
          ...(initialTrust.status ? { trust: initialTrust.status } : {}),
        },
        screen: new TerminalScreen(100, 30),
        createdAt: Date.now(),
        diagnostic,
        close: async () => {},
      }
      const current = session
      this.sessions.set(id, current)
      this.viewerTokens.set(id, viewerToken)
      let desktop: TerminalProcess | undefined
      current.close = async () => {
        const errors: unknown[] = []
        diagnostic.abort.abort(new Error('Big Brother diagnostic terminal closed'))
        // Finish admission before releasing the desktop process acquired by it.
        if (current.ready) await Promise.allSettled([current.ready])
        if (diagnostic.finished) {
          const [settled] = await Promise.allSettled([diagnostic.finished])
          if (settled.status === 'rejected') errors.push(settled.reason)
        }
        if (diagnostic.cleanup) {
          try {
            await diagnostic.cleanup()
            diagnostic.cleanup = undefined
          } catch (error) {
            errors.push(error)
          }
        }
        if (desktop) {
          try {
            await desktop.stop()
            desktop = undefined
          } catch (error) {
            errors.push(error)
          }
        }
        for (const pending of diagnostic.pending.splice(0)) {
          try {
            pending.complete?.({ success: false, output: '', error: 'Terminal closed before this submission ran.', executionTime: 0, metadata: {} })
          } catch (error) {
            errors.push(error)
          }
        }
        current.info.diagnostic!.pending = 0
        if (errors.length === 1) throw errors[0]
        if (errors.length > 1) throw new AggregateError(errors, 'Failed to close terminal session')
      }
      current.ready = (async () => {
        // The desktop window is a view of this owner, not another provider process.
        const desktopEnv: NodeJS.ProcessEnv = {
          ...process.env,
          MH_TERMINAL_VIEWER_TOKEN: viewerToken,
          MH_TERMINAL_PROVIDER: selectedProvider,
        }
        const windowTitle = `MetaHuman Big Brother · ${providerLabel(selectedProvider)}`
        const child = spawn('x-terminal-emulator', ['-T', windowTitle, '-e',
          path.join(ROOT, 'bin', 'mh'), 'terminal', 'view', id], {
          cwd: ROOT, detached: true, env: desktopEnv, stdio: ['ignore', 'ignore', 'pipe'],
        })
        let stderr = ''
        child.stderr.setEncoding('utf8')
        child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8192) })
        const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
          child.once('close', (code, signal) => resolve({ code, signal }))
        })
        await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject) })
        try {
          desktop = TerminalProcess.record(child.pid!, this.receipts)
        } catch (recordError) {
          if (child.exitCode !== null || child.signalCode !== null
            || (recordError instanceof Error && recordError.message.includes('exited before ownership'))) {
            const { code, signal } = await closed
            if (code === 0 && signal === null) {
              audit({
                level: 'info', category: 'system', event: 'big_brother_desktop_exited',
                actor: request.username || 'terminal',
                details: {
                  sessionId: id, taskId: toolTaskId,
                  submissionId: current.info.diagnostic?.submissionId, threadId: current.info.diagnostic?.threadId,
                  desktopPid: child.pid, exitCode: code, signal, stderr: stderr.trim(),
                  ownerClosing: !!current.closing, sessionRetained: this.sessions.has(id),
                },
              })
              return
            }
            throw new Error(stderr.trim() || (signal ? `Desktop terminal exited with signal ${signal}` : `Desktop terminal exited with code ${code}`))
          }
          throw recordError
        }
        void closed.then(({ code, signal }) => {
          const desktopFailed = code !== 0 || signal !== null
          audit({ level: !desktopFailed || current.closing ? 'info' : 'error', category: 'system',
            event: 'big_brother_desktop_exited', actor: request.username || 'terminal',
            details: { sessionId: id, taskId: toolTaskId,
              submissionId: current.info.diagnostic?.submissionId, threadId: current.info.diagnostic?.threadId,
              desktopPid: child.pid, exitCode: code, signal, stderr: stderr.trim(),
              ownerClosing: !!current.closing, sessionRetained: this.sessions.has(id) } })
          if (current.closing || !this.sessions.has(id) || !desktopFailed) return
          current.info.error = stderr.trim() || (signal ? `Desktop terminal exited with signal ${signal}` : `Desktop terminal exited with code ${code}`)
          void this.close(id).catch(error => {
            current.info.error = error instanceof Error ? error.message : String(error)
            this.changed()
          })
        })
      })()
    }
    try { await session.ready }
    catch (error) {
      if (this.sessions.has(session.info.id)) await this.close(session.info.id)
      throw error
    }
    if (session.closing || !this.sessions.has(session.info.id) || this.status !== 'running') throw new TerminalError('Terminal session is closed or stopping', 409)
    const id = randomUUID()
    const diagnostic = session.diagnostic!
    diagnostic.pending.push({ id, receivedAt: new Date().toISOString(), request, complete })
    diagnostic.request = request
    session.info.diagnostic!.pending = diagnostic.pending.length
    this.changed()
    this.pumpDiagnostics()
    return { sessionId: session.info.id, submissionId: id, status: 'submitted' }
  }

  async executeTool(request: DiagnosticRequest, signal: AbortSignal): Promise<BigBrotherSessionResult> {
    signal.throwIfAborted()
    const alsUser = getUserContext()
    if (alsUser && alsUser.username && alsUser.username !== 'anonymous' && alsUser.role !== 'owner') {
      throw new TerminalError('Big Brother tool execution requires owner role', 403)
    }
    const requestedUsername = typeof request.username === 'string' ? request.username.trim() : ''
    if (requestedUsername === 'guest' || requestedUsername === 'anonymous') {
      throw new TerminalError('Big Brother tool execution requires owner role', 403)
    }
    const registeredUsers = listUsers()
    if (requestedUsername) {
      const registered = getUserByUsername(requestedUsername)
      if (registered && registered.role !== 'owner') {
        throw new TerminalError('Big Brother tool execution requires owner role', 403)
      }
      if (!registered && registeredUsers.length > 0) {
        throw new TerminalError('Big Brother tool execution requires an authenticated owner user', 403)
      }
    } else if (registeredUsers.length > 0) {
      throw new TerminalError('Big Brother tool execution requires an authenticated owner user', 403)
    }
    let complete!: (result: BigBrotherSessionResult) => void
    const finished = new Promise<BigBrotherSessionResult>(resolve => { complete = resolve })
    const receipt = await this.submitInteractive('tool', { ...request, chat: undefined }, complete)
    const cancel = () => {
      audit({ level: 'info', category: 'system', event: 'big_brother_tool_request_cancelled',
        actor: request.username || 'terminal', details: { sessionId: receipt.sessionId,
          taskId: request.toolTaskId, submissionId: receipt.submissionId,
          reason: signal.reason instanceof Error ? signal.reason.message : String(signal.reason) } })
      void this.close(receipt.sessionId).catch(error => {
        complete({ success: false, output: '', error: error instanceof Error ? error.message : String(error), executionTime: 0, metadata: {} })
      })
    }
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()
    try { return await finished } finally { signal.removeEventListener('abort', cancel) }
  }

  async diagnosticInput(id: string, message: string): Promise<DiagnosticReceipt> {
    const session = this.get(id)
    if (!session.diagnostic || (session.info.mode !== 'chat' && session.info.mode !== 'tool')) {
      throw new TerminalError('Not a diagnostic session', 400)
    }
    return this.submitInteractive(session.info.mode, {
      ...session.diagnostic.request,
      ...(session.info.mode === 'chat' ? { prompt: message } : { data: message }),
      source: { terminalSessionId: id, speaker: 'operator' },
    })
  }

  private pumpDiagnostics(): void {
    if (this.status !== 'running') return
    for (const session of this.sessions.values()) {
      if (session.diagnostic?.pending.length && !session.diagnostic.active && !session.closing) this.pumpDiagnosticSession(session)
    }
  }

  private pumpDiagnosticSession(session: OwnedSession): void {
    const diagnostic = session.diagnostic!
    const submission = diagnostic.pending.shift()!
    const state = session.info.diagnostic!
    const mode = session.info.mode === 'chat' ? 'chat' : 'tool'
    state.pending = diagnostic.pending.length
    state.submissionId = submission.id
    session.info.phase = 'running'
    session.info.error = undefined
    session.completedAt = undefined
    diagnostic.active = true
    this.changed()
    diagnostic.finished = (async () => {
      try {
        await diagnostic.cleanup?.()
        diagnostic.cleanup = undefined
        const request = submission.request
        const reviewAuthorization = request.codeReview ? systemCodeReviewAuthorization(request.username!) : undefined
        const trustPolicy = resolveTerminalTrustPolicy({
          username: request.username,
          mode,
          requestedAccess: reviewAuthorization?.access ?? request.access,
          isCodeReview: Boolean(request.codeReview),
          source: request.source,
        })
        session.info.trust = trustPolicy.status
        const workingDirectory = mode === 'tool' ? resolveValidatedToolWorkingDirectory(request) : undefined
        const chatPrompt = mode === 'chat' && !state.threadId ? [
          readBigBrotherInstructions().trimEnd(),
          JSON.stringify({ sessionContext: { workspace: ROOT, username: request.username,
            conversationBuffer: getBufferPathForUser(request.username!, 'conversation') } }, null, 2),
          request.prompt,
        ].join('\n\n') : request.prompt
        const prompt = mode === 'chat' ? chatPrompt : `${request.codeReview ? readBigBrotherInstructions() + '\n\n' : ''}${request.prompt}\n\n${JSON.stringify({
          ...(reviewAuthorization ? { repairAuthorization: reviewAuthorization } : {}),
          ...(workingDirectory ? { workspace: workingDirectory } : {}),
          taskId: request.toolTaskId, submissionId: submission.id,
          receivedAt: submission.receivedAt, source: request.source, data: request.data,
        }, null, 2)}`
        const runWithProvider: TerminalProvider = mode === 'chat'
          ? resolveInteractiveProvider(request.username)
          : (isValidTerminalProvider(request.provider)
              ? request.provider
              : (session.info.provider ?? resolveInteractiveProvider(request.username)))
        if (session.info.provider && session.info.provider !== runWithProvider && state.threadId) {
          state.threadId = undefined
        }
        session.info.provider = runWithProvider
        if (mode === 'chat') {
          session.info.title = `${providerLabel(runWithProvider)} Terminal`
        }
        this.changed()
        if (trustPolicy.clamped) {
          audit({
            level: 'warn',
            category: 'security',
            event: 'terminal_trust_policy_clamped',
            actor: request.username || 'terminal',
            details: {
              sessionId: session.info.id,
              submissionId: submission.id,
              provider: runWithProvider,
              mode,
              trustLevel: trustPolicy.trustLevel,
              effectiveTier: trustPolicy.policyTier,
              onlineExposed: trustPolicy.onlineExposed,
              exposureSource: trustPolicy.exposureSource,
              clampedReason: trustPolicy.clampedReason,
            },
          })
        }
        await this.write(session, terminalHeading(mode === 'chat' ? `You › ${request.prompt}` : `Tool task ${submission.id}`))
        if (trustPolicy.status) {
          await this.write(
            session,
            terminalHeading(
              `[Safety] ${trustPolicy.status.summary}`,
              trustPolicy.onlineExposed ? 'error' : undefined,
            ),
          )
        }
        const effectiveDiagnosticAccess = trustPolicy.policyTier === 'read-only'
          ? ('read-only' as const)
          : (reviewAuthorization?.access ?? request.access)
        const result = await runProvider(runWithProvider, prompt, {
          username: request.username,
          ...(workingDirectory ? { workingDirectory } : {}),
          ...(trustPolicy.policyTier
            ? {
                policyTier: trustPolicy.policyTier,
                trustLevel: trustPolicy.trustLevel,
                onlineExposed: trustPolicy.onlineExposed,
              }
            : {}),
          ...(mode === 'chat' ? { session: { threadId: state.threadId } }
            : { diagnostic: { model: request.model, reasoning: request.reasoning, threadId: state.threadId,
              access: effectiveDiagnosticAccess } }),
        }, this.receipts, diagnostic.abort.signal, data => this.write(session, data), event => {
          if (event.threadId) { state.threadId = event.threadId; this.changed() }
        }, cleanup => { diagnostic.cleanup = cleanup })
        if (reviewAuthorization) result.metadata.repairAuthorization = reviewAuthorization
        diagnostic.cleanup = undefined
        if (mode === 'chat' && !diagnostic.abort.signal.aborted) await admitTerminalResponse({ username: request.username!, sessionId: session.info.id,
          submissionId: submission.id, threadId: state.threadId, message: request.prompt,
          receivedAt: submission.receivedAt, result })
        session.info.phase = result.success ? 'completed' : 'failed'
        session.info.error = result.error
        session.completedAt = Date.now()
        await this.write(session, terminalHeading(result.success ? 'Agent turn completed.' : result.error || 'Agent turn failed.',
          result.success ? 'success' : 'error'))
        submission.complete?.(result)
      } catch (error) {
        session.info.phase = 'failed'
        session.info.error = error instanceof Error ? error.message : String(error)
        session.completedAt = Date.now()
        console.error('[big-brother-diagnostic]', error)
        submission.complete?.({ success: false, output: '', error: session.info.error, executionTime: 0, metadata: {} })
        await this.write(session, terminalHeading(session.info.error, 'error')).catch(() => {})
      } finally {
        diagnostic.active = false
        this.changed()
      }
    })()
    void diagnostic.finished.then(() => {
      // Do not lose a process receipt if the existing cleanup owner reports failure.
      if (!diagnostic.cleanup) this.pumpDiagnostics()
    }, error => { console.error('[big-brother-diagnostic] Terminal output failed:', error) })
  }

  async stop(): Promise<void> {
    this.status = 'stopping'; this.changed()
    const results = await Promise.allSettled([
      ...[...this.sessions.keys()].map(id => this.close(id)),
      this.geminiAcp.stop(),
    ])
    const failures = results.filter(result => result.status === 'rejected') as PromiseRejectedResult[]
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), 'Failed to stop terminal sessions')
    this.status = 'stopped'; this.changed()
  }
}
