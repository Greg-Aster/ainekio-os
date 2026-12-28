/** Transport for an externally managed llama-server. Process ownership stays with its launcher. */
import { Agent as HttpAgent, request as requestHttp } from 'node:http'
import { request as requestHttps } from 'node:https'
import { assertResolvedRemoteHostSafe, validateRemoteServerUrl } from '../network-url-guard.js'
import {
  inspectProviderMessages,
  providerImagePolicyFromOptions,
  ProviderInputError,
  type ProviderMessage,
  type ProviderOptions,
  type ProviderResponse,
  type ProviderProgressCallback,
  type ProviderTimings,
  type ProviderToolCall,
} from './types.js'

const LLAMA_CPP_ALIAS_CACHE_TTL_MS = 5 * 60_000
export const LLAMA_CPP_ADAPTER_CACHE_TTL_MS = 5 * 60_000
const adapterCache = new Map<string, { adapters: Array<{ id: number; path: string; scale: number }>; cachedAt: number }>()
const verifiedAliasCache = new Map<string, number>()
const loopbackKeepAliveAgent = new HttpAgent({
  keepAlive: true,
  maxSockets: 16,
  keepAliveMsecs: 30_000,
})
type LlamaCppCacheInvalidationListener = (scope: { endpoint?: string; model?: string }) => void
const cacheInvalidationListeners = new Set<LlamaCppCacheInvalidationListener>()

/** Subscribe to synchronous llama.cpp cache invalidation events (e.g. approval cache). */
export function registerLlamaCppCacheInvalidationListener(
  listener: LlamaCppCacheInvalidationListener,
): () => void {
  cacheInvalidationListeners.add(listener)
  return () => { cacheInvalidationListeners.delete(listener) }
}

function notifyCacheInvalidation(scope: { endpoint?: string; model?: string }): void {
  for (const listener of cacheInvalidationListeners) {
    try { listener(scope) } catch { /* listeners must not break transport cleanup */ }
  }
}

function normalizeEndpoint(endpoint: string): string {
  return endpoint.replace(/\/$/, '')
}

function adapterCacheKey(endpoint: string, model: string): string {
  return `${normalizeEndpoint(endpoint)}\0${model}`
}

function aliasCacheKey(endpoint: string, responseModel: string, requestedModel: string): string {
  return `${normalizeEndpoint(endpoint)}\0${responseModel}\0${requestedModel}`
}

/** Clear cached adapter and alias discovery entries (used on errors or fixture swaps). */
export function clearLlamaCppCaches(endpoint?: string): void {
  if (!endpoint) {
    adapterCache.clear()
    verifiedAliasCache.clear()
    loopbackKeepAliveAgent.destroy()
    notifyCacheInvalidation({})
    return
  }
  const prefix = `${normalizeEndpoint(endpoint)}\0`
  for (const key of adapterCache.keys()) {
    if (key.startsWith(prefix)) adapterCache.delete(key)
  }
  for (const key of verifiedAliasCache.keys()) {
    if (key.startsWith(prefix)) verifiedAliasCache.delete(key)
  }
  notifyCacheInvalidation({ endpoint })
}

function invalidateEndpointModelCaches(endpoint: string, model: string): void {
  adapterCache.delete(adapterCacheKey(endpoint, model))
  const prefix = `${normalizeEndpoint(endpoint)}\0`
  const suffix = `\0${model}`
  for (const key of verifiedAliasCache.keys()) {
    if (key.startsWith(prefix) && key.endsWith(suffix)) verifiedAliasCache.delete(key)
  }
  notifyCacheInvalidation({ endpoint, model })
}

function normalizeLlamaCppToolCalls(raw: unknown): ProviderToolCall[] {
  if (!Array.isArray(raw)) return []
  const normalized: ProviderToolCall[] = []
  for (let index = 0; index < raw.length; index++) {
    const entry = raw[index] as Record<string, unknown> | null | undefined
    if (!entry || typeof entry !== 'object') {
      throw new Error('llama.cpp returned an invalid tool call entry')
    }
    const fn = entry.function as Record<string, unknown> | null | undefined
    const name = typeof fn?.name === 'string' ? fn.name.trim() : ''
    if (!name) {
      throw new Error('llama.cpp returned a tool call without a function name')
    }
    const id = typeof entry.id === 'string' && entry.id.trim()
      ? entry.id
      : `call_${index}`
    const rawArgs = fn?.arguments
    const args = typeof rawArgs === 'string'
      ? rawArgs
      : rawArgs !== undefined
        ? JSON.stringify(rawArgs)
        : '{}'
    normalized.push({
      id,
      type: 'function',
      function: { name, arguments: args },
    })
  }
  return normalized
}

function normalizeLlamaCppTimings(raw: unknown): ProviderTimings | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const source = raw as Record<string, unknown>
  const timings: ProviderTimings = {}
  const readFinite = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isFinite(value) ? value : undefined
  const cacheN = readFinite(source.cache_n ?? source.cacheN)
  const promptN = readFinite(source.prompt_n ?? source.promptN)
  const promptMs = readFinite(source.prompt_ms ?? source.promptMs)
  const predictedN = readFinite(source.predicted_n ?? source.predictedN)
  const predictedMs = readFinite(source.predicted_ms ?? source.predictedMs)
  if (cacheN !== undefined) timings.cacheN = cacheN
  if (promptN !== undefined) timings.promptN = promptN
  if (promptMs !== undefined) timings.promptMs = promptMs
  if (predictedN !== undefined) timings.predictedN = predictedN
  if (predictedMs !== undefined) timings.predictedMs = predictedMs
  return Object.keys(timings).length > 0 ? timings : undefined
}

export interface LlamaCppConfig {
  endpoint: string
  model: string
  contextWindow: number
  maxTokens: number
  temperature: number
  topP: number
  enableThinking: boolean
  capabilities: Array<'text' | 'image'>
}

export const DEFAULT_LLAMA_CPP_CONFIG: LlamaCppConfig = {
  endpoint: 'http://127.0.0.1:8080',
  model: '',
  contextWindow: 4096,
  maxTokens: -1,
  temperature: 0.7,
  topP: 0.9,
  enableThinking: false,
  capabilities: ['text'],
}

function validateLlamaCppEndpoint(endpoint: string): void {
  const validated = validateRemoteServerUrl(endpoint, { allowPath: false, label: 'llama.cpp endpoint' })
  if (!validated.ok) {
    if (validated.error.includes('non-root path')) {
      throw new Error('llama.cpp endpoint must be the server root URL (without /v1)')
    }
    if (
      validated.error.includes('http or https')
      || validated.error.includes('embedded credentials')
      || validated.error.includes('query parameters')
    ) {
      throw new Error('llama.cpp endpoint must be an HTTP(S) server URL without credentials, query or fragment')
    }
    throw new Error(validated.error)
  }
}

function validateLoadedAdapters(raw: unknown): Array<{ id: number; path: string; scale: number }> {
  if (!Array.isArray(raw)) {
    throw new Error('llama.cpp /lora-adapters returned a non-array response')
  }
  const adapters: Array<{ id: number; path: string; scale: number }> = []
  for (const item of raw) {
    const entry = item as Record<string, unknown> | null | undefined
    if (
      !entry
      || typeof entry !== 'object'
      || !Number.isInteger(entry.id)
      || typeof entry.path !== 'string'
      || !entry.path.length
      || typeof entry.scale !== 'number'
      || !Number.isFinite(entry.scale)
    ) {
      throw new Error('llama.cpp /lora-adapters returned an invalid adapter entry')
    }
    adapters.push({ id: entry.id as number, path: entry.path, scale: entry.scale })
  }
  return adapters
}

export function validateLlamaCppConfig(config: LlamaCppConfig): void {
  validateLlamaCppEndpoint(config.endpoint)
  if (typeof config.model !== 'string' || !config.model.trim() || config.model.length > 256) {
    throw new Error('llama.cpp model must be a non-empty served model name')
  }
  if (!Number.isInteger(config.contextWindow) || config.contextWindow < 256 || config.contextWindow > 1048576) {
    throw new Error('llama.cpp contextWindow must be an integer between 256 and 1048576')
  }
  if (!Number.isInteger(config.maxTokens) || (config.maxTokens !== -1 && (config.maxTokens < 1 || config.maxTokens >= config.contextWindow))) {
    throw new Error('llama.cpp maxTokens must be -1 (unlimited) or positive and smaller than contextWindow')
  }
  if (!Number.isFinite(config.temperature) || config.temperature < 0 || config.temperature > 5
    || !Number.isFinite(config.topP) || config.topP < 0 || config.topP > 1) {
    throw new Error('llama.cpp temperature must be between 0 and 5 and topP between 0 and 1')
  }
  if (typeof config.enableThinking !== 'boolean') throw new Error('llama.cpp enableThinking must be a boolean')
  if (!Array.isArray(config.capabilities) || !config.capabilities.includes('text')
    || config.capabilities.some(value => value !== 'text' && value !== 'image')) {
    throw new Error('llama.cpp capabilities must include text and may include image')
  }
}

function isLiteralLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase()
  return normalized === '127.0.0.1' || normalized === '::1' || normalized === '[::1]'
}

function isLoopbackHttpUrl(url: URL): boolean {
  if (url.protocol !== 'http:') return false
  const host = url.hostname.trim().toLowerCase()
  return host === '127.0.0.1' || host === '::1' || host === '[::1]' || host === 'localhost'
}

function hasActiveHttpProxyEnv(): boolean {
  return Boolean(process.env.HTTP_PROXY?.trim() || process.env.http_proxy?.trim())
}

async function resolveSafeLlamaCppEndpoint(endpoint: string): Promise<string> {
  const validated = validateRemoteServerUrl(endpoint, { allowPath: false, label: 'llama.cpp endpoint' })
  if (validated.ok) {
    const parsed = new URL(validated.origin)
    if (isLiteralLoopbackHostname(parsed.hostname)) {
      return validated.normalizedUrl
    }
  }
  return assertResolvedRemoteHostSafe(endpoint, undefined, { allowPath: false, label: 'llama.cpp endpoint' })
}

function isRetryableReusedSocketError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const code = (error as NodeJS.ErrnoException).code
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ECONNABORTED') return true
  return /socket hang up/i.test(error.message)
}

async function executeHttpJsonRequest(
  url: URL,
  route: string,
  init: { method?: string; headers?: Record<string, string>; body?: string },
  signal: AbortSignal | undefined,
  agent: HttpAgent | false,
): Promise<{ text: string; reusedSocket: boolean }> {
  return new Promise<{ text: string; reusedSocket: boolean }>((resolve, reject) => {
    let responseStarted = false
    const request = (url.protocol === 'https:' ? requestHttps : requestHttp)(url, {
      method: init.method,
      headers: init.headers,
      signal,
      agent,
    }, response => {
      responseStarted = true
      response.setEncoding('utf8')
      void (async () => {
        let body = ''
        for await (const chunk of response) body += chunk
        if ((response.statusCode ?? 0) < 200 || (response.statusCode ?? 0) >= 300) {
          throw new Error(`llama.cpp ${route} returned HTTP ${response.statusCode}: ${body.slice(0, 512)}`)
        }
        resolve({ text: body, reusedSocket: Boolean(request.reusedSocket) })
      })().catch(reject)
    })
    request.on('error', error => {
      const wrapped = error as Error & { _reusedBeforeResponse?: boolean }
      if (!responseStarted && request.reusedSocket) {
        wrapped._reusedBeforeResponse = true
      }
      reject(wrapped)
    })
    request.end(init.body)
  })
}

async function requestJson(endpoint: string, route: string, init: {
  signal?: AbortSignal | null; method?: string; headers?: Record<string, string>; body?: string
}, timeoutMs?: number): Promise<any> {
  // Inference lifetime belongs to its caller. Health/discovery retain their own deadlines.
  // Native HTTP avoids fetch's independent response-header deadline during long prefill.
  const safeBase = await resolveSafeLlamaCppEndpoint(endpoint)
  const deadline = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs)
  const signal = deadline && init.signal ? AbortSignal.any([init.signal, deadline]) : deadline ?? init.signal ?? undefined
  try {
    signal?.throwIfAborted()
    const url = new URL(`${safeBase}${route}`)
    const method = (init.method ?? 'GET').toUpperCase()
    // Keep dedicated sockets (agent: false) for POST inference/embeddings so Node
    // never reuses a proxied router socket before the peer's close arrives.
    // Reuse a bounded keep-alive pool for idempotent loopback GET metadata/discovery
    // requests when no HTTP proxy is active, with 1x fresh-socket retry on stale reuse.
    const useLoopbackKeepAlive = method === 'GET' && isLoopbackHttpUrl(url) && !hasActiveHttpProxyEnv()
    let text: string
    if (useLoopbackKeepAlive) {
      try {
        text = (await executeHttpJsonRequest(url, route, init, signal, loopbackKeepAliveAgent)).text
      } catch (error) {
        const reusedBeforeResponse = Boolean((error as { _reusedBeforeResponse?: boolean })?._reusedBeforeResponse)
        if (!signal?.aborted && reusedBeforeResponse && isRetryableReusedSocketError(error)) {
          text = (await executeHttpJsonRequest(url, route, init, signal, false)).text
        } else {
          throw error
        }
      }
    } else {
      text = (await executeHttpJsonRequest(url, route, init, signal, false)).text
    }
    try { return JSON.parse(text) } catch { throw new Error(`llama.cpp ${route} returned invalid JSON`) }
  } catch (error) {
    init.signal?.throwIfAborted()
    if (deadline?.aborted) throw new Error(`llama.cpp ${route} timed out after ${timeoutMs}ms`)
    throw new Error(`llama.cpp ${route} failed: ${(error as Error).message}`, { cause: error })
  }
}

export async function getLlamaCppStatus(config: LlamaCppConfig): Promise<{ running: boolean; error?: string }> {
  try {
    validateLlamaCppConfig(config)
    const health = await requestJson(config.endpoint, '/health', {}, 2000)
    if (health?.status !== 'ok') throw new Error('llama.cpp is not ready')
    const models = await requestJson(config.endpoint, '/v1/models', {}, 2000)
    if (!Array.isArray(models?.data) || !models.data.some((model: { id?: string; aliases?: string[] }) => model?.id === config.model || model?.aliases?.includes(config.model))) {
      throw new Error(`llama.cpp is not serving the configured model ${config.model}`)
    }
    return { running: true }
  } catch (error) {
    if (typeof config?.endpoint === 'string') {
      clearLlamaCppCaches(config.endpoint)
    }
    return { running: false, error: (error as Error).message }
  }
}

export async function getLlamaCppAdapters(config: LlamaCppConfig, signal?: AbortSignal): Promise<Array<{ id: number; path: string; scale: number }>> {
  validateLlamaCppConfig(config)
  // Adapter discovery on an inference path may cold-load the model. Its caller
  // owns cancellation; the ordinary health-check deadline does not apply.
  const raw = await requestJson(config.endpoint, `/lora-adapters?model=${encodeURIComponent(config.model)}`, { signal })
  return validateLoadedAdapters(raw)
}

/** Serving identity for explicit training review; never starts or configures a server. */
export async function getLlamaCppProperties(config: LlamaCppConfig, signal?: AbortSignal): Promise<{
  model_path: string; model_alias: string; chat_template: string; default_generation_settings: unknown
}> {
  validateLlamaCppConfig(config)
  return requestJson(config.endpoint, `/props?model=${encodeURIComponent(config.model)}`, { signal })
}

/**
 * Query the live context window (`n_ctx`) for an already-loaded llama.cpp model.
 * Inspects `/v1/models` first so unloaded router presets are never woken.
 */
export async function getLoadedLlamaCppContextSize(
  endpoint: string,
  model: string,
  signal?: AbortSignal,
): Promise<number | null> {
  if (!endpoint?.trim() || !model?.trim()) return null
  validateLlamaCppEndpoint(endpoint)
  try {
    const inventory = await requestJson(endpoint, '/v1/models', { signal }, 2000)
    const entries = Array.isArray(inventory?.data) ? inventory.data : []
    const expectedLower = model.toLowerCase()
    const matched = entries.find((entry: { id?: string; aliases?: string[]; status?: { value?: string } }) => {
      if (typeof entry?.id !== 'string') return false
      if (entry.id === model || entry.id.toLowerCase() === expectedLower) return true
      return Array.isArray(entry.aliases) && entry.aliases.some(alias =>
        typeof alias === 'string' && (alias === model || alias.toLowerCase() === expectedLower))
    }) as { id?: string; status?: { value?: string } } | undefined
    if (!matched?.id) return null
    // In router mode, models advertise status.value ('loaded' | 'unloaded' | 'loading').
    // Never hit /props for an unloaded model because doing so wakes/cold-loads it.
    if (matched.status?.value !== undefined && matched.status.value !== 'loaded') {
      return null
    }
    const props = await requestJson(endpoint, `/props?model=${encodeURIComponent(matched.id)}`, { signal }, 2000)
    const nCtx = props?.default_generation_settings?.n_ctx ?? props?.n_ctx
    return typeof nCtx === 'number' && Number.isInteger(nCtx) && nCtx > 0 ? nCtx : null
  } catch {
    return null
  }
}

/** Embeddings use the same native host and select their own model preset. */
export async function embedWithLlamaCpp(
  text: string,
  config: Pick<LlamaCppConfig, 'endpoint' | 'model'>,
  signal?: AbortSignal,
): Promise<number[]> {
  validateLlamaCppEndpoint(config.endpoint)
  if (typeof config.model !== 'string' || !config.model.trim() || config.model.length > 256) {
    throw new Error('llama.cpp model must be a non-empty served model name')
  }
  const result = await requestJson(config.endpoint, '/v1/embeddings', {
    signal,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: config.model, input: text, encoding_format: 'float' }),
  })
  const embedding = result?.data?.[0]?.embedding
  if (!Array.isArray(embedding) || embedding.length === 0 || !embedding.every((v: unknown) => typeof v === 'number' && Number.isFinite(v))) {
    throw new Error('llama.cpp /v1/embeddings returned an invalid embedding vector')
  }
  return embedding
}

function isBodyEventTurnMessage(msg: ProviderMessage | undefined): boolean {
  if (!msg || msg.role !== 'user') return false
  const text = typeof msg.content === 'string' ? msg.content.trim()
    : Array.isArray(msg.content) ? (msg.content.find(p => p.type === 'text') as { text?: string } | undefined)?.text?.trim() ?? '' : ''
  if (!text.startsWith('{') || !text.includes('"body_event"')) return false
  try { return (JSON.parse(text) as { origin?: unknown }).origin === 'body_event' } catch { return false }
}

function shouldUseZeroThinkingPrefill(
  messages: readonly ProviderMessage[], options: ProviderOptions, enableThinking: boolean, hasTools: boolean,
): boolean {
  if (!enableThinking) return false
  if (typeof options.zeroThinkingPrefill === 'boolean') return options.zeroThinkingPrefill
  const last = messages.at(-1)
  return Boolean(hasTools && last && (last.role === 'tool' || isBodyEventTurnMessage(last)))
}

export async function callLlamaCpp(
  config: LlamaCppConfig,
  messages: ProviderMessage[],
  options: ProviderOptions = {},
  onProgress?: ProviderProgressCallback,
): Promise<ProviderResponse> {
  validateLlamaCppConfig(config)
  options.signal?.throwIfAborted()
  if (config.model.toLowerCase().includes('embedding')) {
    throw new ProviderInputError(`llama.cpp embedding model ${config.model} cannot be used for chat completions`)
  }
  const inspection = inspectProviderMessages(messages, providerImagePolicyFromOptions(options))
  if (inspection.imageCount && !config.capabilities.includes('image')) {
    throw new ProviderInputError(`llama.cpp model ${config.model} is not configured for image input`)
  }
  const maxTokens = options.maxTokens ?? config.maxTokens
  if (!Number.isInteger(maxTokens) || (maxTokens !== -1 && (maxTokens < 1 || maxTokens >= config.contextWindow))) {
    throw new ProviderInputError('Requested output tokens must be -1 (unlimited) or positive and smaller than the llama.cpp context window')
  }
  onProgress?.({ phase: 'running', message: `Generating with llama.cpp (${config.model})` })
  // Cache resolved adapter IDs per (endpoint, model) and refresh on miss, expiry, or error.
  const requestedPaths = (options.lora ?? []).map(a => a.path).filter((v): v is string => typeof v === 'string' && v.length > 0)
  let loadedAdapters: Array<{ id: number; path: string; scale: number }> = []
  if (requestedPaths.length > 0) {
    const key = adapterCacheKey(config.endpoint, config.model)
    const cached = adapterCache.get(key)
    if (cached && Array.isArray(cached.adapters) && Date.now() - cached.cachedAt < LLAMA_CPP_ADAPTER_CACHE_TTL_MS
        && requestedPaths.every(adapterPath => cached.adapters.some(loaded => loaded.path === adapterPath))) {
      loadedAdapters = cached.adapters
    } else {
      try {
        loadedAdapters = await getLlamaCppAdapters(config, options.signal)
        if (!Array.isArray(loadedAdapters)) throw new Error('llama.cpp /lora-adapters returned a non-array response')
        adapterCache.set(key, { adapters: loadedAdapters, cachedAt: Date.now() })
      } catch (error) {
        invalidateEndpointModelCaches(config.endpoint, config.model)
        throw error
      }
    }
  }
  const wireLora = (options.lora ?? []).map(adapter => {
    const match = adapter.path ? loadedAdapters.find(loaded => loaded.path === adapter.path) : loadedAdapters.find(loaded => loaded.id === adapter.id)
    const id = adapter.path ? match?.id : adapter.id
    if (id === undefined) {
      invalidateEndpointModelCaches(config.endpoint, config.model)
      throw new Error(`llama.cpp adapter is not loaded: ${adapter.path}`)
    }
    const resolvedPath = adapter.path ?? match?.path
    return { id, ...(resolvedPath ? { path: resolvedPath } : {}), scale: adapter.scale }
  })
  const lora = options.lora !== undefined ? wireLora.map(({ id, scale }) => ({ id, scale })) : undefined
  const hasTools = Array.isArray(options.tools) && options.tools.length > 0
  const enableThinking = options.enableThinking ?? config.enableThinking
  const reasoningEffort = enableThinking
    && typeof options.reasoningEffort === 'string'
    && options.reasoningEffort.trim()
    ? options.reasoningEffort.trim()
    : undefined
  const wireMessages = shouldUseZeroThinkingPrefill(messages, options, enableThinking, hasTools)
    ? [...messages, { role: 'assistant' as const, content: '\n', reasoning_content: '' }]
    : messages
  let response: any
  try {
    response = await requestJson(config.endpoint, '/v1/chat/completions', {
      signal: options.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: config.model,
        ...(lora !== undefined ? { lora } : {}),
        messages: wireMessages,
        stream: false,
        cache_prompt: options.cachePrompt ?? true,
        ...(options.idSlot !== undefined ? { id_slot: options.idSlot } : {}),
        ...(hasTools ? { tools: options.tools } : {}),
        ...(options.toolChoice !== undefined ? { tool_choice: options.toolChoice } : {}),
        ...(options.parallelToolCalls !== undefined ? { parallel_tool_calls: options.parallelToolCalls } : {}),
        max_tokens: maxTokens,
        temperature: options.temperature ?? config.temperature,
        top_p: options.topP ?? config.topP,
        ...(options.topK !== undefined ? { top_k: options.topK } : {}),
        ...(options.minP !== undefined ? { min_p: options.minP } : {}),
        ...(options.repeatPenalty !== undefined ? { repeat_penalty: options.repeatPenalty } : {}),
        ...(options.seed !== undefined ? { seed: options.seed } : {}),
        chat_template_kwargs: {
          enable_thinking: enableThinking,
          ...(reasoningEffort ? { reasoning_effort: reasoningEffort } : {}),
        },
        // Do not combine response_format JSON schema with native tools; let llama-server's
        // lazy tool grammar own tool-call formatting.
        // Some chat templates treat an empty schema as no output constraint.
        // Preserve JSON-object mode with an explicit object schema, without applying field constraints.
        ...(!hasTools ? (
          options.jsonSchema ? { response_format: options.jsonSchemaMode === 'json-object'
              ? { type: 'json_object', schema: { type: 'object' } }
              : { type: 'json_schema', json_schema: { name: 'response', schema: options.jsonSchema } } }
            : options.format === 'json' ? { response_format: { type: 'json_object', schema: { type: 'object' } } } : {}
        ) : {}),
      }),
    })
  } catch (error) {
    invalidateEndpointModelCaches(config.endpoint, config.model)
    throw error
  }
  const choice = response?.choices?.[0]
  const message = choice?.message
  const toolCalls = normalizeLlamaCppToolCalls(message?.tool_calls)
  const content = typeof message?.content === 'string' ? message.content : ''
  const reasoning = typeof message?.reasoning_content === 'string' ? message.reasoning_content.trim() : ''
  if (!content.trim() && toolCalls.length === 0) {
    const detail = reasoning ? `; thinking-only completion (${reasoning.length} chars)` : ''
    throw new Error(`llama.cpp returned no assistant text or tool calls (finish reason: ${choice?.finish_reason || 'missing'}${detail})`)
  }
  if (response.model && response.model !== config.model) {
    // Native router presets may canonicalize an identifier (including casing like
    // qwen3.5:9b vs qwen3.5:9B) while retaining the configured name as an alias.
    // Verify once against /v1/models and cache the confirmed alias pair.
    const key = aliasCacheKey(config.endpoint, response.model, config.model)
    const cachedAt = verifiedAliasCache.get(key)
    if (cachedAt === undefined || Date.now() - cachedAt >= LLAMA_CPP_ALIAS_CACHE_TTL_MS) {
      const inventory = await requestJson(config.endpoint, '/v1/models', { signal: options.signal })
      const expectedLower = config.model.toLowerCase()
      const matches = Array.isArray(inventory?.data) && inventory.data.some((model: { id?: string; aliases?: string[] }) => {
        if (typeof model?.id !== 'string' || model.id !== response.model) return false
        if (model.id.toLowerCase() === expectedLower) return true
        return Array.isArray(model.aliases) && model.aliases.some(alias =>
          typeof alias === 'string' && (alias === config.model || alias.toLowerCase() === expectedLower))
      })
      if (!matches) {
        invalidateEndpointModelCaches(config.endpoint, config.model)
        verifiedAliasCache.delete(key)
        throw new Error('llama.cpp returned a different model than requested')
      }
      verifiedAliasCache.set(key, Date.now())
    }
  }
  const usage = response.usage
  if (usage && ['prompt_tokens', 'completion_tokens', 'total_tokens'].some(key => !Number.isFinite(usage[key]) || usage[key] < 0)) {
    throw new Error('llama.cpp returned invalid token usage')
  }
  const timings = normalizeLlamaCppTimings(response.timings)
  const finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : undefined
  onProgress?.({ phase: 'completed', message: 'llama.cpp response received' })
  return {
    content,
    thinking: typeof message.reasoning_content === 'string' ? message.reasoning_content : undefined,
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    ...(finishReason !== undefined ? { finishReason } : {}),
    ...(timings ? { timings } : {}),
    wireLora,
    model: config.model,
    provider: 'llama-cpp',
    usage: usage ? { promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens, totalTokens: usage.total_tokens } : undefined,
  }
}
