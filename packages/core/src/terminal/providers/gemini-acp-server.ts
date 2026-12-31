import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { createInterface, type Interface as ReadlineInterface } from 'node:readline'
import { loadFreshOperatorConfig } from '../../settings/config.js'
import type { EscalationOptions } from '../../models/escalation-backend.js'
import {
  DEFAULT_PROVIDER_IMAGE_POLICY,
  parseProviderImageDataUrl,
  type ProviderMessage,
} from '../../providers/types.js'
import { loadToolExecutorConfig, type CLIBackendConfig } from '../../tools/tool-executor-config.js'
import { terminalJobs } from '../paths.js'
import { formatProviderDisplay, terminalHeading } from '../presentation.js'
import { TerminalProcess } from '../process.js'
import {
  buildSanitizedChildEnv,
  prepareIsolatedGeminiHome,
  providerLabel,
  validateCliToken,
  type BigBrotherSessionResult,
  type ParsedBigBrotherEvent,
} from './cli.js'

const MAX_RESULT = 4 * 1024 * 1024
const WARM_SESSION_POOL_SIZE = 2
const ACP_INITIALIZE_TIMEOUT_MS = 30_000
const ACP_SESSION_CLOSE_TIMEOUT_MS = 3_000
const RM_RETRY_OPTIONS = { maxRetries: 5, retryDelay: 50 } as const
const SAFE_SESSION_ID = /^[A-Za-z0-9._-]+$/

type AcpTrustMode = 'pure' | 'read-only' | 'full'

interface AcpRpcMessage {
  id?: number | string
  method?: string
  params?: Record<string, any>
  result?: unknown
  error?: { code?: number; message?: string; data?: unknown }
}

interface WarmAcpSession {
  modelId: string
  promise: Promise<{ sessionId: string; modelId: string }>
}

interface ActiveAcpDaemon {
  key: string
  command: string
  trustMode: AcpTrustMode
  allowSkipPermissions: boolean
  child: ChildProcessWithoutNullStreams
  reader: ReadlineInterface
  owned: TerminalProcess
  tempRoot: string
  isolatedAgyDir: string
  ready: Promise<void>
  closed: boolean
  sequence: number
  pending: Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>
  sessionListeners: Map<string, (update: Record<string, any>) => void>
  warmSessions: WarmAcpSession[]
  lastModelId: string
  teardown?: Promise<void>
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('Big Brother cancelled')
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    promise.catch(() => {})
    return Promise.reject(abortReason(signal))
  }
  let onAbort!: () => void
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortReason(signal))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  promise.catch(() => {})
  return Promise.race([promise, abortPromise]).finally(() => {
    signal.removeEventListener('abort', onAbort)
  })
}

function messageParts(message: ProviderMessage) {
  if (message.content == null) return []
  return typeof message.content === 'string'
    ? [{ type: 'text' as const, text: message.content }]
    : message.content
}

function formatRolePrefix(message: ProviderMessage): string {
  if (message.role === 'system') return '[System]: '
  if (message.role === 'assistant') return '[Assistant]: '
  if (message.role === 'tool') {
    const meta = [message.name, message.tool_call_id ? `id=${message.tool_call_id}` : ''].filter(Boolean).join(' ')
    return meta ? `[Tool (${meta})]: ` : '[Tool]: '
  }
  return '[User]: '
}

function firstTopLevelJsonEnd(text: string): number {
  let depth = 0
  let inString = false
  let escaped = false
  let started = false
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
      continue
    }
    if (ch === '"') {
      inString = true
      started = true
      continue
    }
    if (ch === '{' || ch === '[') {
      depth += 1
      started = true
    } else if (ch === '}' || ch === ']') {
      depth -= 1
      if (started && depth === 0) return i + 1
      if (depth < 0) return -1
    }
  }
  return -1
}

function parseValidJson(text: string): { text: string; canonical: string } | null {
  try {
    const parsed = JSON.parse(text)
    return { text, canonical: JSON.stringify(parsed) }
  } catch {
    return null
  }
}

function containsJsonStart(text: string): boolean {
  return text.includes('{') || text.includes('[')
}

function extractSingleJsonText(raw: string): string | null {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (parseValidJson(trimmed)) return trimmed

  const fencePattern = /```(?:json)?\s*([\s\S]*?)```/gi
  const fencedJson: Array<{ text: string; canonical: string }> = []
  let outsideFences = ''
  let cursor = 0
  for (const match of trimmed.matchAll(fencePattern)) {
    const index = match.index ?? 0
    outsideFences += trimmed.slice(cursor, index)
    cursor = index + match[0].length
    const inner = match[1].trim()
    const parsed = parseValidJson(inner)
    if (parsed) {
      fencedJson.push(parsed)
    } else if (containsJsonStart(inner)) {
      return null
    }
  }
  outsideFences += trimmed.slice(cursor)
  if (fencedJson.length > 0) {
    const canonical = fencedJson[0].canonical
    if (
      fencedJson.every(item => item.canonical === canonical)
      && !containsJsonStart(outsideFences)
    ) {
      return fencedJson[0].text
    }
    return null
  }

  const start = trimmed.search(/[{[]/)
  if (start < 0) return null
  const slice = trimmed.slice(start)
  const firstEnd = firstTopLevelJsonEnd(slice)
  if (firstEnd <= 0) return null
  const first = slice.slice(0, firstEnd).trim()
  const parsedFirst = parseValidJson(first)
  if (!parsedFirst) return null

  let rest = slice.slice(firstEnd).trim()
  while (rest.startsWith(first)) {
    rest = rest.slice(first.length).trim()
  }
  if (!containsJsonStart(rest)) {
    return first
  }

  return null
}

export function normalizeAcpTurnOutput(raw: string, responseInstructions?: string): string {
  const trimmed = raw.trim()
  if (!trimmed || !responseInstructions || !/\bjson\b/i.test(responseInstructions)) {
    return trimmed
  }
  return extractSingleJsonText(trimmed) ?? trimmed
}

function removePathBestEffort(targetPath: string, recursive = false): void {
  try {
    fs.rmSync(targetPath, {
      force: true,
      ...RM_RETRY_OPTIONS,
      ...(recursive ? { recursive: true } : {}),
    })
  } catch {
    // Best-effort cleanup; daemon teardown removes the isolated tempRoot after stopping processes.
  }
}

function validateAcpSessionId(sessionId: unknown): string {
  if (
    typeof sessionId !== 'string'
    || !sessionId
    || sessionId === '.'
    || sessionId === '..'
    || !SAFE_SESSION_ID.test(sessionId)
  ) {
    throw new Error('Invalid Gemini ACP sessionId')
  }
  return sessionId
}

function assertStrictlyInside(parentDir: string, targetPath: string): string {
  const resolvedParent = path.resolve(parentDir)
  const resolvedTarget = path.resolve(targetPath)
  if (resolvedTarget === resolvedParent || !resolvedTarget.startsWith(`${resolvedParent}${path.sep}`)) {
    throw new Error('Gemini ACP artifact path escaped isolated directory')
  }
  return resolvedTarget
}

/** Delete closed per-turn ACP history artifacts so a warm daemon never bloats disk or SQLite. */
export function purgeClosedSessionArtifacts(isolatedAgyDir: string, sessionId: string): void {
  const safeId = validateAcpSessionId(sessionId)
  const rootDir = path.resolve(isolatedAgyDir)
  const conversationsDir = path.join(rootDir, 'conversations')
  const brainDir = path.join(rootDir, 'brain')
  const annotationsDir = path.join(rootDir, 'annotations')

  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const dbFile = assertStrictlyInside(conversationsDir, path.join(conversationsDir, `${safeId}.db${suffix}`))
    assertStrictlyInside(rootDir, dbFile)
    removePathBestEffort(dbFile)
  }
  const brainPath = assertStrictlyInside(brainDir, path.join(brainDir, safeId))
  assertStrictlyInside(rootDir, brainPath)
  removePathBestEffort(brainPath, true)

  const annotationPath = assertStrictlyInside(annotationsDir, path.join(annotationsDir, `${safeId}.pbtxt`))
  assertStrictlyInside(rootDir, annotationPath)
  removePathBestEffort(annotationPath)
}

function resolveGeminiAcpModelId(
  configuredModel: string | undefined,
  options: EscalationOptions,
  backend: CLIBackendConfig,
  fallbackEffort: string | undefined,
): string {
  const base = (configuredModel || backend.modelId || '').trim()
  if (!base) return ''
  validateCliToken(base, 'model')

  const effort = options.enableThinking === true
    ? 'high'
    : options.enableThinking === false
      ? 'low'
      : (options.reasoningEffort && options.reasoningEffort !== 'none'
          ? options.reasoningEffort
          : fallbackEffort && fallbackEffort !== 'none'
            ? fallbackEffort
            : 'low')

  const effortPrefixes = backend.effortVariantPrefixes || []
  if (effortPrefixes.some(prefix => base.startsWith(prefix))) {
    const stem = base.replace(/-(low|medium|high|xhigh|max)$/, '')
    const xhighPrefixes = backend.xhighVariantPrefixes || []
    const supportsXhigh = xhighPrefixes.some(prefix => base.startsWith(prefix))
    const normalizedEffort = effort === 'xhigh' && supportsXhigh
      ? 'xhigh'
      : effort === 'medium' || effort === 'high'
        ? effort
        : 'low'
    return `${stem}-${normalizedEffort}`
  }
  return base
}

/**
 * Persistent warm `agy acp` stdio server(s) owned by TerminalRuntime, scoped per
 * trust boundary (`pure` | `read-only` | `full`), user, and backend command.
 *
 * Construction starts nothing. Turns boot isolated `agy acp` processes (using the
 * operator's Google subscription login without user MCP servers or historical SQLite
 * reconciliation) and multiplex isolated `session/new` -> `session/prompt` -> `session/close`
 * turns over JSON-RPC.
 */
export class GeminiAcpServer {
  private daemons = new Map<string, ActiveAcpDaemon>()
  private starting = new Map<string, { promise: Promise<ActiveAcpDaemon>; abort: AbortController }>()
  private teardowns = new Set<Promise<void>>()
  private stopped = false

  constructor(private readonly receipts: string) {}

  private isDaemonUsable(daemon: ActiveAcpDaemon | undefined): boolean {
    return Boolean(
      daemon
      && !daemon.closed
      && daemon.child.exitCode === null
      && !daemon.child.killed
      && !daemon.child.stdin.destroyed
      && !daemon.child.stdin.writableEnded
      && daemon.child.stdin.writable,
    )
  }

  private failDaemon(daemon: ActiveAcpDaemon, error: Error): void {
    if (daemon.closed) return
    daemon.closed = true
    if (this.daemons.get(daemon.key) === daemon) this.daemons.delete(daemon.key)
    for (const waiter of daemon.pending.values()) waiter.reject(error)
    daemon.pending.clear()
    daemon.sessionListeners.clear()
    daemon.warmSessions.length = 0
    void this.teardownDaemon(daemon).catch(teardownError => {
      console.error('[gemini-acp-server] Failed to tear down ACP daemon:', teardownError)
    })
  }

  private writeDaemonStdin(daemon: ActiveAcpDaemon, payload: string): boolean {
    if (!this.isDaemonUsable(daemon)) {
      this.failDaemon(daemon, new Error('Gemini ACP server stdin is closed'))
      return false
    }
    try {
      daemon.child.stdin.write(`${payload}\n`, err => {
        if (err) {
          this.failDaemon(daemon, err instanceof Error ? err : new Error(String(err)))
        }
      })
      return true
    } catch (err) {
      this.failDaemon(daemon, err instanceof Error ? err : new Error(String(err)))
      return false
    }
  }

  private async ensureDaemon(
    key: string,
    command: string,
    trustMode: AcpTrustMode,
    allowSkipPermissions: boolean,
    initialModelId: string,
    signal?: AbortSignal,
  ): Promise<ActiveAcpDaemon> {
    if (this.stopped) throw new Error('Gemini ACP server is stopped')
    signal?.throwIfAborted()

    const existing = this.daemons.get(key)
    if (existing && this.isDaemonUsable(existing)) {
      await raceAbort(existing.ready, signal)
      if (this.stopped) throw new Error('Gemini ACP server is stopped')
      if (this.daemons.get(key) === existing && this.isDaemonUsable(existing)) {
        return existing
      }
    }

    const inFlight = this.starting.get(key)
    if (inFlight) {
      return raceAbort(inFlight.promise, signal)
    }

    const bootAbort = new AbortController()
    const bootPromise = (async (): Promise<ActiveAcpDaemon> => {
      if (this.stopped || bootAbort.signal.aborted) {
        throw new Error('Gemini ACP server is stopped')
      }
      const stale = this.daemons.get(key)
      if (stale) await this.teardownDaemon(stale)
      if (this.stopped || bootAbort.signal.aborted) {
        throw new Error('Gemini ACP server is stopped')
      }

      fs.mkdirSync(terminalJobs, { recursive: true, mode: 0o700 })
      const tempRoot = fs.mkdtempSync(path.join(terminalJobs, 'metahuman-gemini-acp-'))
      let isolatedHome: string
      let isolatedAgyDir: string
      try {
        const prepared = prepareIsolatedGeminiHome(tempRoot, {
          allowNonWorkspaceAccess: allowSkipPermissions,
        })
        isolatedHome = prepared.isolatedHome
        isolatedAgyDir = prepared.isolatedAgyDir
      } catch (error) {
        removePathBestEffort(tempRoot, true)
        throw error
      }

      const acpArgs = [
        'acp',
        ...(allowSkipPermissions ? ['--dangerously-skip-permissions'] : []),
        '--include-default-customizations=false',
      ]

      const child = spawn(command, acpArgs, {
        cwd: tempRoot,
        detached: true,
        env: buildSanitizedChildEnv('gemini', isolatedHome),
        stdio: ['pipe', 'pipe', 'pipe'],
      })

      try {
        await raceAbort(
          new Promise<void>((resolve, reject) => {
            child.once('spawn', resolve)
            child.once('error', reject)
          }),
          bootAbort.signal,
        )
      } catch (error) {
        try {
          if (child.pid && child.exitCode === null && !child.killed) {
            process.kill(-child.pid, 'SIGKILL')
          }
        } catch {
          try { child.kill('SIGKILL') } catch {}
        }
        removePathBestEffort(tempRoot, true)
        throw error
      }

      let owned: TerminalProcess
      try {
        owned = TerminalProcess.record(child.pid!, this.receipts)
      } catch (error) {
        removePathBestEffort(tempRoot, true)
        throw error
      }

      let stderrTail = ''
      child.stderr.setEncoding('utf8')
      child.stderr.on('data', chunk => {
        stderrTail = (stderrTail + String(chunk)).slice(-4096)
      })

      const reader = createInterface({ input: child.stdout, crlfDelay: Infinity })
      const daemon: ActiveAcpDaemon = {
        key,
        command,
        trustMode,
        allowSkipPermissions,
        child,
        reader,
        owned,
        tempRoot,
        isolatedAgyDir,
        ready: Promise.resolve(),
        closed: false,
        sequence: 0,
        pending: new Map(),
        sessionListeners: new Map(),
        warmSessions: [],
        lastModelId: initialModelId,
      }

      child.stdin.on('error', error => this.failDaemon(daemon, error))
      child.stdin.once('close', () => this.failDaemon(daemon, new Error('Gemini ACP server stdin closed')))
      child.once('error', error => this.failDaemon(daemon, error))
      child.once('close', code => {
        const detail = stderrTail.trim() ? `: ${stderrTail.trim()}` : ''
        this.failDaemon(daemon, new Error(`Gemini ACP server exited (code ${code ?? 'null'})${detail}`))
      })

      const onBootAbort = () => {
        this.failDaemon(daemon, new Error('Gemini ACP server stopped'))
      }
      bootAbort.signal.addEventListener('abort', onBootAbort, { once: true })
      if (this.stopped || bootAbort.signal.aborted) {
        bootAbort.signal.removeEventListener('abort', onBootAbort)
        await this.teardownDaemon(daemon)
        throw new Error('Gemini ACP server is stopped')
      }

      void (async () => {
        try {
          for await (const line of reader) {
            if (!line.trim()) continue
            const parsed: unknown = JSON.parse(line)
            if (!isPlainObject(parsed)) {
              throw new Error('Gemini ACP emitted a non-object JSON-RPC message')
            }
            const msg = parsed as AcpRpcMessage

            // Server-to-client JSON-RPC request: reject cleanly with Method Not Found so agy acp never hangs.
            if (msg.id !== undefined && typeof msg.method === 'string') {
              this.writeDaemonStdin(daemon, JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                error: {
                  code: -32601,
                  message: `Method not supported: ${msg.method}`,
                },
              }))
              continue
            }

            if (msg.id !== undefined && !msg.method) {
              const waiter = typeof msg.id === 'number' ? daemon.pending.get(msg.id) : undefined
              if (!waiter) continue
              daemon.pending.delete(msg.id as number)
              if (msg.error !== undefined) {
                const errCode = isPlainObject(msg.error) && msg.error.code !== undefined ? msg.error.code : 'unknown'
                const errMsg = isPlainObject(msg.error) && typeof msg.error.message === 'string'
                  ? msg.error.message
                  : String(msg.error)
                waiter.reject(new Error(`Gemini ACP ${errCode}: ${errMsg}`))
              } else if (!isPlainObject(msg.result)) {
                waiter.reject(new Error('Gemini ACP returned a non-object RPC result'))
              } else {
                waiter.resolve(msg.result)
              }
              continue
            }

            if (
              msg.method === 'session/update'
              && isPlainObject(msg.params)
              && typeof msg.params.sessionId === 'string'
              && isPlainObject(msg.params.update)
            ) {
              const listener = daemon.sessionListeners.get(msg.params.sessionId)
              if (listener) {
                try {
                  listener(msg.params.update)
                } catch {
                  // Individual turn listeners isolate and fail their own turn without crashing the shared daemon.
                }
              }
            }
          }
          this.failDaemon(daemon, new Error('Gemini ACP stdout closed unexpectedly'))
        } catch (error) {
          this.failDaemon(daemon, error instanceof Error ? error : new Error(String(error)))
        }
      })()

      daemon.ready = raceAbort(
        this.rpcWithTimeout(
          daemon,
          'initialize',
          {
            protocolVersion: 1,
            clientCapabilities: {},
          },
          ACP_INITIALIZE_TIMEOUT_MS,
          `Gemini ACP initialize timed out after ${ACP_INITIALIZE_TIMEOUT_MS}ms`,
        ),
        bootAbort.signal,
      ).then(() => {})

      try {
        await daemon.ready
      } catch (error) {
        bootAbort.signal.removeEventListener('abort', onBootAbort)
        await this.teardownDaemon(daemon)
        throw error
      }
      bootAbort.signal.removeEventListener('abort', onBootAbort)

      if (this.stopped || !this.isDaemonUsable(daemon)) {
        await this.teardownDaemon(daemon)
        throw new Error(this.stopped ? 'Gemini ACP server is stopped' : 'Gemini ACP server closed during initialization')
      }

      this.daemons.set(key, daemon)
      if (trustMode === 'pure') {
        this.replenishWarmSessions(daemon, initialModelId)
      }
      return daemon
    })().finally(() => {
      if (this.starting.get(key)?.promise === bootPromise) {
        this.starting.delete(key)
      }
    })

    // Prevent unhandled rejection if caller aborts before boot finishes and boot later rejects.
    bootPromise.catch(() => {})
    this.starting.set(key, { promise: bootPromise, abort: bootAbort })
    return raceAbort(bootPromise, signal)
  }

  private async closeAndPurgeSession(daemon: ActiveAcpDaemon, sessionId: string): Promise<boolean> {
    if (daemon.closed) return false
    let closedCleanly = false
    try {
      await this.rpcWithTimeout(
        daemon,
        'session/close',
        { sessionId },
        ACP_SESSION_CLOSE_TIMEOUT_MS,
        `Gemini ACP session/close timed out after ${ACP_SESSION_CLOSE_TIMEOUT_MS}ms`,
      )
      closedCleanly = true
    } catch {
      closedCleanly = false
    }
    if (!closedCleanly) {
      await this.teardownDaemon(daemon)
      return false
    }
    try {
      purgeClosedSessionArtifacts(daemon.isolatedAgyDir, sessionId)
    } catch (error) {
      console.error('[gemini-acp-server] Failed to purge closed session artifacts:', error)
    }
    return true
  }

  private async createPureSession(
    daemon: ActiveAcpDaemon,
    modelId: string,
    systemPromptAppend?: string,
  ): Promise<{ sessionId: string; modelId: string }> {
    const created = await this.rpc<{ sessionId?: string }>(daemon, 'session/new', {
      cwd: daemon.tempRoot,
      mcpServers: [],
      _meta: {
        antigravity: {
          disableBuiltInTools: true,
          ...(systemPromptAppend ? { systemPrompt: { append: systemPromptAppend } } : {}),
        },
      },
    })
    const sessionId = validateAcpSessionId(created.sessionId)
    if (modelId) {
      try {
        await this.rpc(daemon, 'session/set_model', {
          sessionId,
          modelId,
        })
      } catch (error) {
        await this.closeAndPurgeSession(daemon, sessionId).catch(() => {})
        throw error
      }
    }
    if (daemon.closed) {
      throw new Error('Gemini ACP server is closed')
    }
    return { sessionId, modelId }
  }

  private replenishWarmSessions(daemon: ActiveAcpDaemon, modelId = daemon.lastModelId): void {
    if (daemon.closed || daemon.trustMode !== 'pure' || this.stopped) return
    daemon.lastModelId = modelId
    while (daemon.warmSessions.length < WARM_SESSION_POOL_SIZE) {
      const entry: WarmAcpSession = {
        modelId,
        promise: this.createPureSession(daemon, modelId),
      }
      entry.promise.catch(() => {
        const idx = daemon.warmSessions.indexOf(entry)
        if (idx !== -1) daemon.warmSessions.splice(idx, 1)
      })
      daemon.warmSessions.push(entry)
    }
  }

  private async claimPureSession(daemon: ActiveAcpDaemon, modelId: string): Promise<string> {
    daemon.lastModelId = modelId
    let idx = daemon.warmSessions.findIndex(entry => entry.modelId === modelId)
    if (idx === -1 && daemon.warmSessions.length > 0) idx = 0

    if (idx !== -1) {
      const [entry] = daemon.warmSessions.splice(idx, 1)
      let warm: { sessionId: string; modelId: string } | undefined
      try {
        warm = await entry.promise
        if (modelId && warm.modelId !== modelId) {
          await this.rpc(daemon, 'session/set_model', { sessionId: warm.sessionId, modelId })
        }
        return warm.sessionId
      } catch (error) {
        if (warm && !daemon.closed) {
          await this.closeAndPurgeSession(daemon, warm.sessionId).catch(() => {})
        }
        if (daemon.closed) throw error
      }
    }

    const fresh = await this.createPureSession(daemon, modelId)
    return fresh.sessionId
  }

  private rpc<T = Record<string, any>>(
    daemon: ActiveAcpDaemon,
    method: string,
    params: Record<string, unknown>,
  ): Promise<T> {
    if (!this.isDaemonUsable(daemon)) {
      if (!daemon.closed) {
        this.failDaemon(daemon, new Error('Gemini ACP server stdin is closed'))
      }
      return Promise.reject(new Error('Gemini ACP server is closed'))
    }
    return new Promise<T>((resolve, reject) => {
      const id = ++daemon.sequence
      daemon.pending.set(id, { resolve, reject })
      this.writeDaemonStdin(daemon, JSON.stringify({ jsonrpc: '2.0', id, method, params }))
    })
  }

  private rpcWithTimeout<T = Record<string, any>>(
    daemon: ActiveAcpDaemon,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    timeoutMessage: string,
  ): Promise<T> {
    if (!this.isDaemonUsable(daemon)) {
      if (!daemon.closed) {
        this.failDaemon(daemon, new Error('Gemini ACP server stdin is closed'))
      }
      return Promise.reject(new Error('Gemini ACP server is closed'))
    }
    return new Promise<T>((resolve, reject) => {
      const id = ++daemon.sequence
      const timer = setTimeout(() => {
        if (daemon.pending.delete(id)) {
          reject(new Error(timeoutMessage))
        }
      }, timeoutMs)
      daemon.pending.set(id, {
        resolve: value => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: error => {
          clearTimeout(timer)
          reject(error)
        },
      })
      this.writeDaemonStdin(daemon, JSON.stringify({ jsonrpc: '2.0', id, method, params }))
    })
  }

  private notify(daemon: ActiveAcpDaemon, method: string, params: Record<string, unknown>): void {
    if (!this.isDaemonUsable(daemon)) {
      if (!daemon.closed) {
        this.failDaemon(daemon, new Error('Gemini ACP server stdin is closed'))
      }
      return
    }
    this.writeDaemonStdin(daemon, JSON.stringify({ jsonrpc: '2.0', method, params }))
  }

  private async teardownDaemon(daemon: ActiveAcpDaemon): Promise<void> {
    daemon.closed = true
    if (this.daemons.get(daemon.key) === daemon) this.daemons.delete(daemon.key)
    const closedError = new Error('Gemini ACP server is closed')
    for (const waiter of daemon.pending.values()) waiter.reject(closedError)
    daemon.pending.clear()
    daemon.sessionListeners.clear()
    daemon.reader.close()
    if (!daemon.teardown) {
      const warmPromises = daemon.warmSessions.splice(0).map(entry => entry.promise)
      const task = (async () => {
        await Promise.allSettled(warmPromises)
        await daemon.owned.stop()
        removePathBestEffort(daemon.tempRoot, true)
      })()
      daemon.teardown = task
      this.teardowns.add(task)
      void task.finally(() => {
        this.teardowns.delete(task)
      })
    }
    await daemon.teardown
  }

  async stop(): Promise<void> {
    this.stopped = true
    const inFlightBoots = [...this.starting.values()]
    for (const entry of inFlightBoots) {
      entry.abort.abort(new Error('Gemini ACP server stopped'))
    }
    if (inFlightBoots.length > 0) {
      await Promise.allSettled(inFlightBoots.map(entry => entry.promise))
    }
    const active = [...this.daemons.values()]
    if (active.length > 0) {
      await Promise.allSettled(active.map(daemon => this.teardownDaemon(daemon)))
    }
    if (this.teardowns.size > 0) {
      await Promise.allSettled([...this.teardowns])
    }
  }

  private resolveTargetConfig(options: EscalationOptions = {}): {
    command: string
    modelId: string
    trustMode: AcpTrustMode
    allowSkipPermissions: boolean
    daemonKey: string
  } {
    const config = loadToolExecutorConfig()
    const backend = config.backends.gemini as CLIBackendConfig
    if (!backend?.enabled) {
      throw new Error(`${providerLabel('gemini')} is disabled in tool-executor configuration`)
    }
    const command = validateCliToken(backend.command, `${providerLabel('gemini')} command`)
    const bigBrother = options.username
      ? loadFreshOperatorConfig(options.username).bigBrotherMode
      : undefined
    const configuredModel = options.model || (bigBrother?.provider === 'gemini' ? bigBrother.model : undefined)
    const fallbackEffort = bigBrother?.provider === 'gemini' ? bigBrother.reasoningEffort : backend.reasoningEffort
    const modelId = resolveGeminiAcpModelId(configuredModel, options, backend, fallbackEffort)
    const trustMode: AcpTrustMode = !options.toolAccess
      ? 'pure'
      : options.toolAccess === 'read-only'
        ? 'read-only'
        : 'full'
    const allowSkipPermissions = trustMode === 'full' && Boolean(backend.dangerouslySkipPermissions)
    const daemonKey = `${trustMode}:${allowSkipPermissions ? 'skip' : 'safe'}:${options.username || ''}:${command}`
    return { command, modelId, trustMode, allowSkipPermissions, daemonKey }
  }

  async warmup(options: EscalationOptions = {}): Promise<{ modelId: string }> {
    if (this.stopped) throw new Error('Gemini ACP server is stopped')
    options.signal?.throwIfAborted()
    const { command, modelId, trustMode, allowSkipPermissions, daemonKey } = this.resolveTargetConfig(options)
    const daemon = await this.ensureDaemon(daemonKey, command, trustMode, allowSkipPermissions, modelId, options.signal)
    options.signal?.throwIfAborted()
    if (trustMode !== 'pure') {
      return { modelId }
    }
    daemon.lastModelId = modelId
    for (const entry of daemon.warmSessions) {
      if (modelId && entry.modelId !== modelId) {
        entry.modelId = modelId
        entry.promise = entry.promise.then(async warm => {
          if (warm.modelId !== modelId && !daemon.closed) {
            try {
              await this.rpc(daemon, 'session/set_model', { sessionId: warm.sessionId, modelId })
            } catch (error) {
              await this.closeAndPurgeSession(daemon, warm.sessionId).catch(() => {})
              throw error
            }
          }
          return { sessionId: warm.sessionId, modelId }
        })
        entry.promise.catch(() => {
          const idx = daemon.warmSessions.indexOf(entry)
          if (idx !== -1) daemon.warmSessions.splice(idx, 1)
        })
      }
    }
    this.replenishWarmSessions(daemon, modelId)
    await raceAbort(Promise.all(daemon.warmSessions.map(entry => entry.promise)), options.signal)
    return { modelId }
  }

  async executeTurn(
    options: EscalationOptions,
    signal: AbortSignal,
    display: (data: string) => Promise<void>,
    observe: (event: ParsedBigBrotherEvent) => void,
  ): Promise<BigBrotherSessionResult> {
    const started = Date.now()
    if (this.stopped) throw new Error('Gemini ACP server is stopped')
    const request = options.modelRequest
    if (!request) throw new Error('Gemini ACP requires modelRequest messages')

    const { command, modelId, trustMode, allowSkipPermissions, daemonKey } = this.resolveTargetConfig(options)

    signal.throwIfAborted()

    // Extract leading system messages and validate/build prompt blocks BEFORE allocating any turn directory or session.
    const history = [...request.messages]
    const systemBlocks: string[] = []
    while (history[0]?.role === 'system' && messageParts(history[0]).every(p => p.type === 'text')) {
      const text = messageParts(history.shift()!).map(p => (p.type === 'text' ? p.text : '')).join('\n').trim()
      if (text) systemBlocks.push(text)
    }
    if (request.responseInstructions) systemBlocks.push(request.responseInstructions)

    const promptBlocks: Array<Record<string, unknown>> = []
    const singleUserTurn = history.length === 1 && history[0]?.role === 'user'

    for (const message of history) {
      const rolePrefix = singleUserTurn ? '' : formatRolePrefix(message)
      let prefixApplied = false
      for (const part of messageParts(message)) {
        if (part.type === 'text') {
          const text = prefixApplied ? part.text : `${rolePrefix}${part.text}`
          prefixApplied = true
          if (text) promptBlocks.push({ type: 'text', text })
        } else if (part.type === 'image_url') {
          const parsed = parseProviderImageDataUrl(part.image_url?.url, DEFAULT_PROVIDER_IMAGE_POLICY)
          if (!prefixApplied && rolePrefix) {
            promptBlocks.push({ type: 'text', text: rolePrefix.trim() })
            prefixApplied = true
          }
          promptBlocks.push({
            type: 'image',
            mimeType: parsed.mimeType,
            data: parsed.base64,
          })
        }
      }

      if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
        const toolCallsText = message.tool_calls
          .map(tc => `[Tool Call: ${tc.function.name} (id=${tc.id})]\n${tc.function.arguments}`)
          .join('\n')
        const text = prefixApplied ? toolCallsText : `${rolePrefix}${toolCallsText}`
        prefixApplied = true
        promptBlocks.push({ type: 'text', text })
      }

      if (message.role === 'tool' && !prefixApplied && rolePrefix) {
        promptBlocks.push({ type: 'text', text: rolePrefix.trim() })
      }
    }
    if (promptBlocks.length === 0) {
      promptBlocks.push({ type: 'text', text: '' })
    }

    const isPureSession = trustMode === 'pure'
    const usePureWarmSession = isPureSession && systemBlocks.length === 0
    const label = providerLabel('gemini')

    await display(terminalHeading(`MetaHuman Big Brother — ${label} (ACP warm)`))
    signal.throwIfAborted()

    let daemon: ActiveAcpDaemon | undefined
    let turnDir: string | undefined
    let sessionId: string | undefined
    let finalText = ''
    let timeoutHandle: NodeJS.Timeout | undefined
    const timeoutMs = typeof options.timeout === 'number' && options.timeout > 0 ? options.timeout : 0
    let timedOut = false
    let turnAbandoned = false
    let abortReject: (() => void) | undefined
    let turnFailReject: ((error: Error) => void) | undefined
    let turnFailure: Error | undefined

    const abortTurn = () => {
      if (daemon && sessionId) {
        this.notify(daemon, 'session/cancel', { sessionId })
      }
      abortReject?.()
    }
    signal.addEventListener('abort', abortTurn, { once: true })

    try {
      const abortPromise = new Promise<never>((_, reject) => {
        const rejectAborted = () => reject(abortReason(signal))
        if (signal.aborted) {
          rejectAborted()
          return
        }
        abortReject = rejectAborted
      })
      abortPromise.catch(() => {})

      const turnFailurePromise = new Promise<never>((_, reject) => {
        turnFailReject = reject
      })
      turnFailurePromise.catch(() => {})

      const failTurn = (error: Error) => {
        if (turnFailure) return
        turnFailure = error
        if (daemon && sessionId) {
          daemon.sessionListeners.delete(sessionId)
          if (!daemon.closed) {
            this.notify(daemon, 'session/cancel', { sessionId })
          }
        }
        turnFailReject?.(error)
      }

      daemon = await this.ensureDaemon(daemonKey, command, trustMode, allowSkipPermissions, modelId, signal)
      signal.throwIfAborted()

      if (!isPureSession && !options.workingDirectory) {
        fs.mkdirSync(terminalJobs, { recursive: true, mode: 0o700 })
        turnDir = fs.mkdtempSync(path.join(terminalJobs, 'metahuman-gemini-turn-'))
      }

      const activeDaemon = daemon
      let acquireSession: Promise<string>
      if (usePureWarmSession) {
        acquireSession = this.claimPureSession(activeDaemon, modelId)
      } else if (isPureSession) {
        acquireSession = this.createPureSession(activeDaemon, modelId, systemBlocks.join('\n\n'))
          .then(created => created.sessionId)
      } else {
        acquireSession = this.rpc<{ sessionId?: string }>(activeDaemon, 'session/new', {
          cwd: options.workingDirectory || turnDir!,
          mcpServers: [],
          ...(systemBlocks.length > 0
            ? { _meta: { antigravity: { systemPrompt: { append: systemBlocks.join('\n\n') } } } }
            : {}),
        }).then(created => validateAcpSessionId(created.sessionId))
      }

      // If caller aborts while session/new is still in flight, close & purge the orphaned session when it arrives.
      acquireSession.then(
        acquiredId => {
          if (turnAbandoned && acquiredId && !activeDaemon.closed) {
            void this.closeAndPurgeSession(activeDaemon, acquiredId).catch(() => {})
          }
        },
        () => {},
      )

      sessionId = await Promise.race([acquireSession, abortPromise])

      let displayQueue: Promise<void> = Promise.resolve()
      let activeStreamKind: 'text' | 'thought' | null = null
      const enqueueDisplay = (chunk: string) => {
        displayQueue = displayQueue
          .then(() => display(chunk))
          .catch(err => failTurn(err instanceof Error ? err : new Error(String(err))))
      }
      const enqueueEventDisplay = (ev: ParsedBigBrotherEvent) => {
        if (!ev.displayLines.length) return
        if (ev.isDelta) {
          let out = ''
          for (const line of ev.displayLines) {
            const kind: 'text' | 'thought' = line.startsWith('💭 ') ? 'thought' : 'text'
            const continuation = activeStreamKind === kind
            if (activeStreamKind && !continuation) out += '\r\n'
            activeStreamKind = kind
            out += formatProviderDisplay(label, [line], { streaming: true, continuation })
          }
          if (out) enqueueDisplay(out)
          return
        }
        const prefix = activeStreamKind ? '\r\n' : ''
        activeStreamKind = null
        enqueueDisplay(prefix + formatProviderDisplay(label, ev.displayLines))
      }

      const initEvent: ParsedBigBrotherEvent = {
        threadId: sessionId,
        displayLines: [`[Gemini ACP] Session ${sessionId}${modelId ? ` (${modelId})` : ''}`],
        reasoningSteps: [],
      }
      enqueueEventDisplay(initEvent)
      observe(initEvent)

      activeDaemon.sessionListeners.set(sessionId, update => {
        if (turnFailure) return
        try {
          const kind = update.sessionUpdate
          if (kind === 'user_message_chunk' && finalText.length > 0) {
            // An internal ACP stream retry replays the prompt before re-streaming the assistant reply.
            finalText = ''
            return
          }
          if (kind === 'agent_message_chunk' && typeof update.content?.text === 'string' && update.content.text) {
            const delta = String(update.content.text)
            finalText += delta
            if (finalText.length > MAX_RESULT) {
              failTurn(new Error('Big Brother response exceeds 4 MiB'))
              return
            }
            const ev: ParsedBigBrotherEvent = { displayLines: [delta], isDelta: true, reasoningSteps: [] }
            enqueueEventDisplay(ev)
            observe(ev)
          } else if (kind === 'agent_thought_chunk' && typeof update.content?.text === 'string' && update.content.text) {
            const thought = String(update.content.text)
            const ev: ParsedBigBrotherEvent = {
              displayLines: [`💭 ${thought}`],
              isDelta: true,
              reasoningSteps: [{ type: 'thought', content: thought, timestamp: new Date().toISOString() }],
            }
            enqueueEventDisplay(ev)
            observe(ev)
          } else if (kind === 'tool_call' && typeof update.title === 'string') {
            const ev: ParsedBigBrotherEvent = {
              displayLines: [`[Tool] ${update.title}`],
              reasoningSteps: [{
                type: 'tool_use',
                toolName: String(update.toolCallId || update.title),
                content: String(update.title),
                timestamp: new Date().toISOString(),
              }],
            }
            enqueueEventDisplay(ev)
            observe(ev)
          }
        } catch (err) {
          failTurn(err instanceof Error ? err : new Error(String(err)))
        }
      })

      if (!isPureSession) {
        if (modelId) {
          await raceAbort(this.rpc(activeDaemon, 'session/set_model', { sessionId, modelId }), signal)
        }
        if (trustMode === 'read-only') {
          await raceAbort(this.rpc(activeDaemon, 'session/set_mode', { sessionId, modeId: 'plan' }), signal)
        }
      }

      if (signal.aborted) abortTurn()
      signal.throwIfAborted()
      if (turnFailure) throw turnFailure

      const promptPromise = this.rpc<{ stopReason?: string }>(activeDaemon, 'session/prompt', {
        sessionId,
        prompt: promptBlocks,
      })
      promptPromise.catch(() => {})
      if (usePureWarmSession) {
        this.replenishWarmSessions(activeDaemon, modelId)
      }

      const timeoutPromise = timeoutMs > 0
        ? new Promise<never>((_, reject) => {
            timeoutHandle = setTimeout(() => {
              timedOut = true
              abortTurn()
              reject(new Error(`Timed out after ${timeoutMs}ms`))
            }, timeoutMs)
          })
        : undefined

      await Promise.race([
        promptPromise,
        abortPromise,
        turnFailurePromise,
        ...(timeoutPromise ? [timeoutPromise] : []),
      ])

      await Promise.race([
        displayQueue,
        abortPromise,
        turnFailurePromise,
      ])
      if (turnFailure) throw turnFailure

      const trimmed = normalizeAcpTurnOutput(finalText, request.responseInstructions)
      if (!trimmed) {
        return {
          success: false,
          output: '',
          error: 'Gemini ACP completed without a final message',
          executionTime: Date.now() - started,
          metadata: { threadId: sessionId, model: modelId },
        }
      }

      return {
        success: true,
        output: trimmed,
        executionTime: Date.now() - started,
        metadata: { threadId: sessionId, model: modelId },
      }
    } catch (error) {
      if (!sessionId) turnAbandoned = true
      const message = timedOut
        ? `Timed out after ${timeoutMs}ms`
        : error instanceof Error
          ? error.message
          : String(error)
      return {
        success: false,
        output: finalText.trim(),
        error: message,
        executionTime: Date.now() - started,
        metadata: { ...(sessionId ? { threadId: sessionId } : {}), model: modelId },
      }
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle)
      signal.removeEventListener('abort', abortTurn)
      if (!sessionId) {
        turnAbandoned = true
      } else if (daemon) {
        daemon.sessionListeners.delete(sessionId)
        if (!daemon.closed) {
          const closedCleanly = await this.closeAndPurgeSession(daemon, sessionId)
          if (closedCleanly && usePureWarmSession && !daemon.closed) {
            this.replenishWarmSessions(daemon, modelId)
          }
        }
      }
      if (turnDir) removePathBestEffort(turnDir, true)
    }
  }
}
