import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { setTimeout as delay } from 'node:timers/promises'
import { loadBackendConfig } from '../../models/llm-backend.js'
import { resolveModelForCognitiveMode } from '../../models/model-resolver.js'
import { ROOT } from '../../storage/path-builder.js'
import { TerminalProcess } from '../process.js'
import { terminalJobs } from '../paths.js'
import { formatProviderDisplay, sanitizeTerminalText, terminalHeading } from '../presentation.js'
import { wrapInvocationWithBubblewrap } from '../bwrap-confinement.js'
import type { TerminalPolicyTier, TerminalProvider } from '../types.js'
import { runCodexModelTurn } from './codex-app-server.js'
import {
  buildBigBrotherCLIInvocation,
  buildSanitizedChildEnv,
  parseBigBrotherTerminalEvent,
  prepareIsolatedGeminiHome,
  prepareIsolatedQwenHome,
  providerLabel,
  type BigBrotherSessionResult,
  type ParsedBigBrotherEvent,
  type TerminalProviderOptions,
} from './cli.js'

const MAX_RESULT = 4 * 1024 * 1024
const GRANDCHILD_STDIO_IDLE_GRACE_MS = 200
const MAX_PROXY_REQUEST_BYTES = 64 * 1024 * 1024

const HOP_BY_HOP_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailers',
  'upgrade',
])

export interface LlamaCppLoraAdapterSpec {
  path?: string
  id?: number
  scale: number
}

export interface EphemeralLlamaCppLoraProxyOptions {
  upstreamEndpoint: string
  model: string
  loraAdapters: LlamaCppLoraAdapterSpec[]
  enableThinking?: boolean
}

export interface EphemeralLlamaCppLoraProxy {
  port: number
  endpoint: string
  baseUrl: string
  close: () => Promise<void>
}

interface LoadedLlamaAdapter {
  id: number
  path: string
  scale: number
}

function sendProxyJson(res: http.ServerResponse, status: number, payload: unknown): void {
  if (res.destroyed || res.writableEnded) return
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8')
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': String(body.length),
    Connection: 'close',
  })
  res.end(body)
}

function normalizeAdapterPath(value: string): string {
  return path.resolve(value)
}

function extractLoraAdaptersFromModel(resolved: {
  options?: Record<string, unknown>
  adapters?: string[]
  metadata?: Record<string, unknown>
}): LlamaCppLoraAdapterSpec[] {
  const result: LlamaCppLoraAdapterSpec[] = []
  const rawLora = resolved.options?.lora
  if (Array.isArray(rawLora) && rawLora.length > 0) {
    for (const entry of rawLora) {
      if (!entry || typeof entry !== 'object') continue
      const record = entry as Record<string, unknown>
      const scale = typeof record.scale === 'number' && Number.isFinite(record.scale) ? record.scale : 1
      if (typeof record.path === 'string' && record.path.trim()) {
        result.push({ path: record.path.trim(), scale })
      } else if (typeof record.id === 'number' && Number.isInteger(record.id) && record.id >= 0) {
        result.push({ id: record.id, scale })
      }
    }
    if (result.length > 0) return result
  }

  if (Array.isArray(resolved.adapters) && resolved.adapters.length > 0) {
    for (const adapterPath of resolved.adapters) {
      if (typeof adapterPath === 'string' && adapterPath.trim()) {
        result.push({ path: adapterPath.trim(), scale: 1 })
      }
    }
    if (result.length > 0) return result
  }

  const artifactPath = resolved.metadata?.artifactPath
  if (typeof artifactPath === 'string' && artifactPath.trim().endsWith('.gguf')) {
    result.push({ path: artifactPath.trim(), scale: 1 })
  }

  return result
}

export interface QwenLocalLlamaCppTarget {
  upstreamEndpoint: string
  model: string
  loraAdapters: LlamaCppLoraAdapterSpec[]
  contextWindow?: number
  enableThinking?: boolean
}

/**
 * Resolves the profile's `coder` role for local `qwen-code` runs.
 * Returns a local llama.cpp proxy target only when `coder` resolves to `provider === 'llama-cpp'`.
 */
export function resolveQwenLocalLlamaCppTarget(
  username: string | undefined,
  options: TerminalProviderOptions,
): QwenLocalLlamaCppTarget | null {
  const owner = typeof username === 'string' ? username.trim() : ''
  if (!owner || owner === 'anonymous' || owner === 'guest') return null
  let resolved
  try {
    resolved = resolveModelForCognitiveMode('agent', 'coder', owner)
  } catch {
    return null
  }
  if (resolved.provider !== 'llama-cpp') return null

  const backendConfig = loadBackendConfig()
  const upstreamEndpoint = (
    typeof resolved.options?.endpoint === 'string' && resolved.options.endpoint.trim()
      ? resolved.options.endpoint.trim()
      : backendConfig.llamaCpp.endpoint
  ).replace(/\/+$/, '')
  const model = options.diagnostic?.model?.trim()
    || options.model?.trim()
    || resolved.model?.trim()
    || backendConfig.llamaCpp.model?.trim()
  if (!upstreamEndpoint || !model) return null

  const contextWindow = typeof resolved.options?.contextWindow === 'number'
    && Number.isInteger(resolved.options.contextWindow)
    && resolved.options.contextWindow > 0
    ? resolved.options.contextWindow
    : backendConfig.llamaCpp.contextWindow
  const enableThinking = options.enableThinking !== undefined
    ? options.enableThinking
    : typeof resolved.options?.enableThinking === 'boolean'
      ? resolved.options.enableThinking
      : options.diagnostic?.reasoning
        ? true
        : backendConfig.llamaCpp.enableThinking

  return {
    upstreamEndpoint,
    model,
    loraAdapters: extractLoraAdaptersFromModel(resolved),
    contextWindow,
    enableThinking,
  }
}

/**
 * Zero-dependency loopback (`127.0.0.1`, ephemeral port `0`) OpenAI-compatible HTTP proxy
 * for `qwen-code` -> `llama-server`. Maps configured LoRA adapter file paths to native
 * integer adapter IDs via `GET /lora-adapters?model=...` (cached once per model with
 * automatic refresh on mismatch or upstream error), injects `"lora"` and `"cache_prompt": true`,
 * and forwards JSON and SSE streaming responses transparently.
 */
export async function startEphemeralLlamaCppLoraProxy(
  options: EphemeralLlamaCppLoraProxyOptions,
): Promise<EphemeralLlamaCppLoraProxy> {
  const upstreamUrl = new URL(options.upstreamEndpoint)
  if (upstreamUrl.protocol !== 'http:' && upstreamUrl.protocol !== 'https:') {
    throw new Error(`Unsupported llama.cpp upstream protocol: ${upstreamUrl.protocol}`)
  }
  const upstreamBase = upstreamUrl.origin
  const requestUpstream = upstreamUrl.protocol === 'https:' ? https.request : http.request
  const adapterCache = new Map<string, LoadedLlamaAdapter[]>()
  const inflightUpstream = new Set<http.ClientRequest>()
  let closed = false

  async function fetchLoadedAdapters(targetModel: string): Promise<LoadedLlamaAdapter[]> {
    const route = `/lora-adapters?model=${encodeURIComponent(targetModel)}`
    let lastError = ''
    for (let attempt = 0; attempt < 4; attempt++) {
      if (closed) throw new Error('Ephemeral llama.cpp LoRA proxy closed')
      const response = await new Promise<{ statusCode: number; body: string }>((resolve, reject) => {
        const req = requestUpstream(new URL(`${upstreamBase}${route}`), {
          method: 'GET',
          agent: false,
          headers: { Accept: 'application/json', Connection: 'close' },
        }, res => {
          res.setEncoding('utf8')
          let body = ''
          res.on('data', chunk => { body += chunk })
          res.on('end', () => resolve({ statusCode: res.statusCode ?? 0, body }))
          res.on('error', reject)
        })
        inflightUpstream.add(req)
        req.once('close', () => inflightUpstream.delete(req))
        req.once('error', reject)
        req.end()
      })

      if (response.statusCode === 503 && attempt < 3) {
        lastError = response.body.slice(0, 300)
        await delay(250 * (attempt + 1))
        continue
      }
      if (response.statusCode < 200 || response.statusCode >= 300) {
        throw new Error(`GET ${route} returned HTTP ${response.statusCode}: ${response.body.slice(0, 300)}`)
      }
      const parsed = JSON.parse(response.body)
      if (!Array.isArray(parsed)) {
        throw new Error(`GET ${route} returned a non-array response`)
      }
      const adapters: LoadedLlamaAdapter[] = []
      for (const item of parsed) {
        if (
          !item
          || typeof item !== 'object'
          || !Number.isInteger((item as Record<string, unknown>).id)
          || typeof (item as Record<string, unknown>).path !== 'string'
        ) {
          throw new Error(`GET ${route} returned an invalid adapter entry`)
        }
        const entry = item as { id: number; path: string; scale?: unknown }
        adapters.push({
          id: entry.id,
          path: entry.path,
          scale: typeof entry.scale === 'number' && Number.isFinite(entry.scale) ? entry.scale : 0,
        })
      }
      adapterCache.set(targetModel, adapters)
      return adapters
    }
    throw new Error(`GET ${route} returned HTTP 503 after retries: ${lastError}`)
  }

  function matchAdapters(
    specs: readonly LlamaCppLoraAdapterSpec[],
    loaded: readonly LoadedLlamaAdapter[],
  ): Array<{ id: number; scale: number }> | null {
    const resolved: Array<{ id: number; scale: number }> = []
    for (const spec of specs) {
      if (typeof spec.path === 'string' && spec.path.length > 0) {
        const normalizedTarget = normalizeAdapterPath(spec.path)
        const matched = loaded.find(entry => (
          entry.path === spec.path || normalizeAdapterPath(entry.path) === normalizedTarget
        ))
        if (!matched) return null
        resolved.push({ id: matched.id, scale: spec.scale })
      } else if (typeof spec.id === 'number' && Number.isInteger(spec.id)) {
        resolved.push({ id: spec.id, scale: spec.scale })
      }
    }
    return resolved
  }

  async function resolveLoraPayload(targetModel: string): Promise<Array<{ id: number; scale: number }>> {
    if (options.loraAdapters.length === 0) return []
    const needsPathLookup = options.loraAdapters.some(spec => typeof spec.path === 'string' && spec.path.length > 0)
    if (!needsPathLookup) {
      return options.loraAdapters
        .filter((spec): spec is LlamaCppLoraAdapterSpec & { id: number } => Number.isInteger(spec.id))
        .map(spec => ({ id: spec.id, scale: spec.scale }))
    }

    const cached = adapterCache.get(targetModel)
    if (cached) {
      const fromCache = matchAdapters(options.loraAdapters, cached)
      if (fromCache) return fromCache
    }

    const fresh = await fetchLoadedAdapters(targetModel)
    const fromFresh = matchAdapters(options.loraAdapters, fresh)
    if (!fromFresh) {
      const missing = options.loraAdapters
        .filter(spec => spec.path && !fresh.some(entry => (
          entry.path === spec.path || normalizeAdapterPath(entry.path) === normalizeAdapterPath(spec.path!)
        )))
        .map(spec => spec.path)
      throw new Error(`llama.cpp adapter(s) not loaded for model ${targetModel}: ${missing.join(', ')}`)
    }
    return fromFresh
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      const method = req.method || 'GET'
      const rawUrl = req.url || '/'
      const pathname = rawUrl.split('?', 1)[0].replace(/\/+$/, '')

      const bodyChunks: Buffer[] = []
      let bodyBytes = 0
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        bodyBytes += buf.length
        if (bodyBytes > MAX_PROXY_REQUEST_BYTES) {
          sendProxyJson(res, 413, { error: { message: 'Request body exceeds proxy limit' } })
          return
        }
        bodyChunks.push(buf)
      }

      let forwardBody = Buffer.concat(bodyChunks)
      let modelForInvalidation: string | undefined

      if (method === 'POST' && pathname.endsWith('/chat/completions') && forwardBody.length > 0) {
        let parsed: unknown
        try {
          parsed = JSON.parse(forwardBody.toString('utf8'))
        } catch (error) {
          sendProxyJson(res, 400, {
            error: { message: `Invalid JSON body: ${error instanceof Error ? error.message : String(error)}` },
          })
          return
        }
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const payload = { ...(parsed as Record<string, unknown>) }
          const targetModel = typeof payload.model === 'string' && payload.model.trim()
            ? payload.model.trim()
            : options.model
          if (!payload.model && targetModel) payload.model = targetModel
          if (payload.cache_prompt === undefined) payload.cache_prompt = true
          if (options.enableThinking !== undefined) {
            const existingKwargs = payload.chat_template_kwargs
              && typeof payload.chat_template_kwargs === 'object'
              && !Array.isArray(payload.chat_template_kwargs)
              ? { ...(payload.chat_template_kwargs as Record<string, unknown>) }
              : {}
            existingKwargs.enable_thinking = options.enableThinking
            payload.chat_template_kwargs = existingKwargs
            if ('enable_thinking' in payload) {
              payload.enable_thinking = options.enableThinking
            }
          }
          modelForInvalidation = targetModel
          if (options.loraAdapters.length > 0) {
            try {
              const resolvedLora = await resolveLoraPayload(targetModel)
              if (resolvedLora.length > 0) payload.lora = resolvedLora
            } catch (error) {
              adapterCache.delete(targetModel)
              sendProxyJson(res, 502, {
                error: {
                  message: error instanceof Error ? error.message : String(error),
                  type: 'lora_resolution_error',
                },
              })
              return
            }
          }
          forwardBody = Buffer.from(JSON.stringify(payload), 'utf8')
        }
      }

      const forwardHeaders: http.OutgoingHttpHeaders = {}
      for (const [key, value] of Object.entries(req.headers)) {
        if (value === undefined || HOP_BY_HOP_HEADERS.has(key.toLowerCase())) continue
        forwardHeaders[key] = value
      }
      forwardHeaders.host = upstreamUrl.host
      forwardHeaders.connection = 'close'
      if (forwardBody.length > 0) {
        forwardHeaders['content-length'] = String(forwardBody.length)
      }

      const targetUrl = new URL(`${upstreamBase}${rawUrl}`)
      const upstreamReq = requestUpstream(targetUrl, {
        method,
        headers: forwardHeaders,
        agent: false,
      }, upstreamRes => {
        const statusCode = upstreamRes.statusCode ?? 502
        if (statusCode >= 400 && modelForInvalidation) {
          adapterCache.delete(modelForInvalidation)
        }
        const responseHeaders: http.OutgoingHttpHeaders = {}
        for (const [key, value] of Object.entries(upstreamRes.headers)) {
          if (value === undefined) continue
          const lower = key.toLowerCase()
          if (lower === 'connection' || lower === 'keep-alive') continue
          responseHeaders[key] = value
        }
        responseHeaders.connection = 'close'
        if (!res.destroyed && !res.headersSent) {
          res.writeHead(statusCode, responseHeaders)
        }
        upstreamRes.pipe(res)
        upstreamRes.once('error', () => {
          if (!res.destroyed) res.destroy()
        })
      })

      inflightUpstream.add(upstreamReq)
      upstreamReq.once('close', () => inflightUpstream.delete(upstreamReq))
      upstreamReq.once('error', error => {
        if (modelForInvalidation) adapterCache.delete(modelForInvalidation)
        if (!res.headersSent) {
          sendProxyJson(res, 502, {
            error: { message: `Upstream llama.cpp error: ${error.message}` },
          })
        } else if (!res.destroyed) {
          res.destroy()
        }
      })

      res.once('close', () => {
        if (!res.writableEnded) upstreamReq.destroy()
      })

      if (forwardBody.length > 0) {
        upstreamReq.end(forwardBody)
      } else {
        upstreamReq.end()
      }
    })().catch(error => {
      if (!res.headersSent) {
        sendProxyJson(res, 500, {
          error: { message: error instanceof Error ? error.message : String(error) },
        })
      } else if (!res.destroyed) {
        res.destroy()
      }
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })

  const address = server.address()
  if (!address || typeof address === 'string') {
    server.close()
    throw new Error('Failed to obtain ephemeral port for llama.cpp LoRA proxy')
  }

  let closing: Promise<void> | undefined
  const close = (): Promise<void> => {
    if (closing) return closing
    closed = true
    for (const req of inflightUpstream) {
      req.destroy()
    }
    inflightUpstream.clear()
    closing = new Promise<void>(resolve => {
      server.close(() => resolve())
      server.closeAllConnections?.()
    })
    return closing
  }

  const endpoint = `http://127.0.0.1:${address.port}`
  return {
    port: address.port,
    endpoint,
    baseUrl: `${endpoint}/v1`,
    close,
  }
}

function applyQwenProxyArgs(args: readonly string[], proxyBaseUrl: string, model: string): string[] {
  const next = [...args]
  const stripFlag = (flags: readonly string[]) => {
    for (let i = next.length - 1; i >= 0; i--) {
      if (flags.includes(next[i])) {
        next.splice(i, i + 1 < next.length ? 2 : 1)
      } else if (flags.some(flag => next[i].startsWith(`${flag}=`))) {
        next.splice(i, 1)
      }
    }
  }
  stripFlag(['--auth-type', '--openai-base-url', '--openai-api-key', '--model', '-m'])
  const promptIndex = next.findIndex(arg => arg === '-p' || arg === '--prompt')
  const insertAt = promptIndex >= 0 ? promptIndex : next.length
  next.splice(
    insertAt,
    0,
    '--auth-type', 'openai',
    '--model', model,
    '--openai-base-url', proxyBaseUrl,
    '--openai-api-key', 'local',
  )
  return next
}

/** Runs the one provider invocation inside the Terminal agent; no worker or file polling. */
export async function runProvider(
  provider: TerminalProvider, prompt: string, options: TerminalProviderOptions,
  receipts: string, signal: AbortSignal,
  display: (data: string) => Promise<void>, observe: (event: ParsedBigBrotherEvent) => void,
  onOwned: (cleanup: () => Promise<void>) => void,
): Promise<BigBrotherSessionResult> {
  const started = Date.now()
  fs.mkdirSync(terminalJobs, { recursive: true, mode: 0o700 })
  const invocation = buildBigBrotherCLIInvocation(provider, prompt, options, terminalJobs)
  let owned: TerminalProcess | undefined
  let loraProxy: EphemeralLlamaCppLoraProxy | undefined
  let finalText = ''
  let stderr = ''
  let failure: string | undefined
  let eventError: string | undefined
  let stdinError: Error | undefined
  let timer: NodeJS.Timeout | undefined
  let cancellation: Promise<void> | undefined
  let modelTurnCompleted = false
  const cleanup = async () => {
    if (loraProxy) {
      const activeProxy = loraProxy
      loraProxy = undefined
      await activeProxy.close().catch(() => {})
    }
    if (owned) await owned.stop()
    try {
      fs.rmSync(invocation.tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    } catch (error) {
      console.error('[big-brother-session] Failed to remove tempDir:', error)
    }
  }
  const cancel = () => {
    failure ||= signal.reason instanceof Error ? signal.reason.message : 'Big Brother cancelled'
    if (owned && !cancellation) {
      cancellation = owned.stop()
      // The result path awaits this promise and reports cleanup errors.
      cancellation.catch(() => {})
    }
  }
  try {
    signal.throwIfAborted()
    const label = providerLabel(provider)
    await display(terminalHeading(`MetaHuman Big Brother — ${label}`))
    signal.throwIfAborted()

    const effectivePolicyTier: TerminalPolicyTier | undefined = options.policyTier
      ?? ((options.toolAccess === 'read-only' || options.diagnostic?.access === 'read-only') ? 'read-only' : undefined)
    const allowNonWorkspaceAccess = effectivePolicyTier !== 'read-only'
      && effectivePolicyTier !== 'edit-only'
      && effectivePolicyTier !== 'workspace-bounded'
    let isolatedHome: string | undefined
    let spawnArgs = invocation.args
    const extraEnv: Record<string, string> = {
      ...(invocation.env || {}),
    }

    if (provider === 'gemini' && !options.diagnostic && !options.session) {
      isolatedHome = prepareIsolatedGeminiHome(invocation.tempDir, {
        allowNonWorkspaceAccess,
      }).isolatedHome
    } else if (provider === 'qwen-code') {
      const qwenLocalTarget = resolveQwenLocalLlamaCppTarget(options.username, options)
      if (qwenLocalTarget) {
        loraProxy = await startEphemeralLlamaCppLoraProxy({
          upstreamEndpoint: qwenLocalTarget.upstreamEndpoint,
          model: qwenLocalTarget.model,
          loraAdapters: qwenLocalTarget.loraAdapters,
          enableThinking: qwenLocalTarget.enableThinking,
        })
        isolatedHome = prepareIsolatedQwenHome(invocation.tempDir, {
          baseUrl: loraProxy.baseUrl,
          model: qwenLocalTarget.model,
          contextWindow: qwenLocalTarget.contextWindow,
          enableThinking: qwenLocalTarget.enableThinking,
          linkSessions: Boolean(options.session || options.diagnostic),
        }).isolatedHome
        extraEnv.OPENAI_BASE_URL = loraProxy.baseUrl
        extraEnv.OPENAI_API_KEY = 'local'
        extraEnv.OPENAI_MODEL = qwenLocalTarget.model
        extraEnv.LOCAL_LLAMACPP_BASE_URL = loraProxy.baseUrl
        extraEnv.LOCAL_LLAMACPP_API_KEY = 'local'
        spawnArgs = applyQwenProxyArgs(invocation.args, loraProxy.baseUrl, qwenLocalTarget.model)
      }
    }
    const childEnv: NodeJS.ProcessEnv = {
      ...buildSanitizedChildEnv(provider, isolatedHome),
      ...extraEnv,
    }

    const effectiveCwd = invocation.cwd || options.workingDirectory || ROOT
    const wrapped = wrapInvocationWithBubblewrap({
      provider,
      command: invocation.command,
      args: spawnArgs,
      cwd: effectiveCwd,
      tempDir: invocation.tempDir,
      isolatedHome,
      policyTier: effectivePolicyTier,
      trustLevel: options.trustLevel,
      onlineExposed: options.onlineExposed,
    })

    if (wrapped.containerHome) {
      childEnv.HOME = wrapped.containerHome
      childEnv.XDG_CONFIG_HOME = path.join(wrapped.containerHome, '.config')
      childEnv.XDG_DATA_HOME = path.join(wrapped.containerHome, '.local', 'share')
      childEnv.XDG_CACHE_HOME = path.join(wrapped.containerHome, '.cache')
      childEnv.XDG_STATE_HOME = path.join(wrapped.containerHome, '.local', 'state')
    } else if (!wrapped.confined && isolatedHome) {
      const realHome = process.env.HOME || os.homedir()
      const realXdgData = process.env.XDG_DATA_HOME || path.join(realHome, '.local', 'share')
      childEnv.XDG_DATA_HOME = realXdgData
      try {
        const realTrash = path.join(realXdgData, 'Trash')
        const isoShare = path.join(isolatedHome, '.local', 'share')
        const isoTrash = path.join(isoShare, 'Trash')
        fs.mkdirSync(realTrash, { recursive: true })
        fs.mkdirSync(isoShare, { recursive: true })
        if (!fs.existsSync(isoTrash)) {
          fs.symlinkSync(realTrash, isoTrash, 'dir')
        }
      } catch {
        // Best-effort Trash link if host XDG_DATA_HOME is non-writable in test sandbox.
      }
    }

    const child = spawn(wrapped.command, wrapped.args, {
      cwd: effectiveCwd,
      detached: true,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    let exitInfo: { code: number | null; signal?: NodeJS.Signals | null; error?: Error } | undefined
    let streamsClosed = false
    let resolveExit!: (info: { code: number | null; signal?: NodeJS.Signals | null; error?: Error }) => void
    const exited = new Promise<{ code: number | null; signal?: NodeJS.Signals | null; error?: Error }>(resolve => {
      resolveExit = resolve
    })
    let resolveClose!: () => void
    const closed = new Promise<void>(resolve => {
      resolveClose = resolve
    })

    child.once('error', error => {
      exitInfo ||= { code: null, error }
      resolveExit(exitInfo)
      streamsClosed = true
      resolveClose()
    })
    child.once('exit', (code, exitSignal) => {
      exitInfo ||= { code, signal: exitSignal }
      resolveExit(exitInfo)
    })
    child.once('close', (code, exitSignal) => {
      exitInfo ||= { code, signal: exitSignal }
      resolveExit(exitInfo)
      streamsClosed = true
      resolveClose()
    })

    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
    owned = TerminalProcess.record(child.pid!, receipts)
    onOwned(cleanup)
    signal.addEventListener('abort', cancel, { once: true })
    if (signal.aborted) cancel()

    child.stdin.on('error', error => {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED') {
        stdinError ||= error
        return
      }
      failure ||= error.message
      cancel()
    })
    if (!invocation.appServer) child.stdin.end(invocation.stdin)
    if (invocation.timeout > 0) {
      timer = setTimeout(() => { failure = `Timed out after ${invocation.timeout}ms`; cancel() }, invocation.timeout)
    }

    let lastStreamActivity = Date.now()
    let activeStreamKind: 'text' | 'thought' | null = null
    let streamedTextSinceSummary = false
    let streamedThoughtSinceSummary = false
    const isStructuredSummaryLine = (line: string) => (
      line.startsWith('🔧 ')
      || line.startsWith('↳ ')
      || line.startsWith('$ ')
      || line.startsWith('❌ ')
      || /^\[(Codex|Claude|Gemini|Gemini ACP|Qwen)\]/.test(line)
    )
    const displayEvent = async (parsed: ParsedBigBrotherEvent) => {
      if (!parsed.displayLines.length) return
      if (parsed.isDelta) {
        let out = ''
        for (const line of parsed.displayLines) {
          const kind: 'text' | 'thought' = line.startsWith('💭 ') ? 'thought' : 'text'
          if (kind === 'thought') streamedThoughtSinceSummary = true
          else streamedTextSinceSummary = true
          const continuation = activeStreamKind === kind
          if (activeStreamKind && !continuation) out += '\r\n'
          activeStreamKind = kind
          out += formatProviderDisplay(label, [line], { streaming: true, continuation })
        }
        if (out) await display(out)
        return
      }
      const remainingLines = parsed.displayLines.filter(line => {
        if (line.startsWith('💭 ')) return !streamedThoughtSinceSummary
        if (isStructuredSummaryLine(line)) return true
        return !streamedTextSinceSummary
      })
      streamedTextSinceSummary = false
      streamedThoughtSinceSummary = false
      const prefix = activeStreamKind ? '\r\n' : ''
      activeStreamKind = null
      if (!remainingLines.length) {
        if (prefix) await display(prefix)
        return
      }
      await display(prefix + formatProviderDisplay(label, remainingLines))
    }

    const consume = async (line: string) => {
      const parsed = parseBigBrotherTerminalEvent(provider, line)
      if (parsed.error) eventError ||= parsed.error
      if (parsed.finalText) {
        if (parsed.finalText.length > MAX_RESULT) throw new Error('Big Brother response exceeds 4 MiB')
        finalText = parsed.finalText
      }
      await displayEvent(parsed)
      observe(parsed)
      if (parsed.turnCompleted) {
        modelTurnCompleted = true
        setTimeout(() => {
          if (owned && !streamsClosed) {
            owned.stop().catch(() => {})
          }
        }, 400).unref()
      }
    }
    const stdoutTask = invocation.appServer ? runCodexModelTurn(
      child,
      options.modelRequest!,
      invocation.appServer,
      invocation.cwd || options.workingDirectory || ROOT,
      async parsed => {
        lastStreamActivity = Date.now()
        if (parsed.error) eventError ||= parsed.error
        await displayEvent(parsed)
        observe(parsed)
      },
    ).then(async output => {
      finalText = output
      modelTurnCompleted = true
      await owned!.stop()
    }) : (async () => {
      const decoder = new StringDecoder('utf8')
      let buffered = ''
      for await (const chunk of child.stdout) {
        lastStreamActivity = Date.now()
        buffered += decoder.write(chunk)
        if (buffered.length > MAX_RESULT) throw new Error('Big Brother event exceeds 4 MiB')
        let newline: number
        while ((newline = buffered.indexOf('\n')) !== -1) {
          const line = buffered.slice(0, newline)
          buffered = buffered.slice(newline + 1)
          await consume(line)
        }
      }
      buffered += decoder.end()
      if (buffered.trim()) await consume(buffered)
    })()
    const stderrTask = (async () => {
      child.stderr.setEncoding('utf8')
      for await (const chunk of child.stderr) {
        lastStreamActivity = Date.now()
        if (modelTurnCompleted) continue
        const text = String(chunk)
        stderr = (stderr + text).slice(-8192)
        await display(sanitizeTerminalText(text).replace(/\n/g, '\r\n'))
      }
    })()
    const output = Promise.all([stdoutTask, stderrTask])
    output.catch(error => { failure ||= error.message; cancel() })
    const result = await exited
    if (!streamsClosed) {
      // Provider leader has already exited; drain remaining pipe bytes, and if a background
      // grandchild inherited stdio and keeps streams open while idle, stop the owned session.
      while (!streamsClosed) {
        const idleFor = Date.now() - lastStreamActivity
        const waitMs = Math.max(20, GRANDCHILD_STDIO_IDLE_GRACE_MS - idleFor)
        let settled = false
        await Promise.race([
          closed.then(() => { settled = true }),
          delay(waitMs),
        ])
        if (settled || streamsClosed) break
        if (Date.now() - lastStreamActivity >= GRANDCHILD_STDIO_IDLE_GRACE_MS) {
          await owned.stop()
          if (!streamsClosed) {
            child.stdout.destroy()
            child.stderr.destroy()
          }
          break
        }
      }
    }
    await output
    if (cancellation) await cancellation
    await owned.stop()
    if (invocation.resultFile) {
      let stat: fs.Stats | undefined
      try {
        stat = fs.lstatSync(invocation.resultFile)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      if (stat) {
        if (stat.isSymbolicLink() || !stat.isFile()) {
          throw new Error('Big Brother result file must be a regular non-symlink file')
        }
        if (stat.size > MAX_RESULT) throw new Error('Big Brother response exceeds 4 MiB')
        finalText = fs.readFileSync(invocation.resultFile, 'utf8').trim() || finalText
      }
    }
    failure ||= result.error?.message
      || eventError
      || (!modelTurnCompleted && result.code !== 0
          ? stderr.trim() || `Provider exited with code ${result.code}`
          : undefined)
      || (!modelTurnCompleted && result.code !== 0 ? stdinError?.message : undefined)
    return {
      success: !failure,
      output: finalText,
      error: failure,
      executionTime: Date.now() - started,
      metadata: { provider, exitCode: result.code },
    }
  } catch (error) {
    return {
      success: false,
      output: finalText,
      error: failure || (error as Error).message,
      executionTime: Date.now() - started,
      metadata: { provider },
    }
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
    // Keep invocation files and the receipt if process stop fails, so ownership is not lost.
    await cleanup()
  }
}
