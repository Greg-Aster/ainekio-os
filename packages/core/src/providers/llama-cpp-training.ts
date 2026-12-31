import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

import { loadBackendConfig } from '../models/llm-backend.js'

const execFileAsync = promisify(execFile)

const LLAMA_CPP_UNLOAD_TIMEOUT_MS = 5_000
const LLAMA_CPP_VRAM_RELEASE_TIMEOUT_MS = 30_000
const LLAMA_CPP_VRAM_POLL_INTERVAL_MS = 1_000
const LLAMA_CPP_WARMUP_LOAD_TIMEOUT_MS = 60_000
export const MIN_LOCAL_TRAINING_CUDA0_FREE_MIB = 14_848 // 14.5 GiB

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>
export type Cuda0FreeVramQuery = () => Promise<number | null>

function resolveLlamaCppEndpoint(override?: string): string {
  if (typeof override === 'string' && override.trim()) {
    return override.trim().replace(/\/+$/, '')
  }
  try {
    const endpoint = loadBackendConfig().llamaCpp.endpoint
    if (typeof endpoint === 'string' && endpoint.trim()) {
      return endpoint.trim().replace(/\/+$/, '')
    }
  } catch {
    // Allow hermetic environments without etc/llm-backend.json to fall back to loopback default.
  }
  return 'http://127.0.0.1:8080'
}

function withBestEffortTimeout(parentSignal?: AbortSignal, timeoutMs = LLAMA_CPP_UNLOAD_TIMEOUT_MS): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return parentSignal ? AbortSignal.any([parentSignal, timeout]) : timeout
}

export async function defaultQueryCuda0FreeVramMiB(): Promise<number | null> {
  try {
    const { stdout } = await execFileAsync(
      'nvidia-smi',
      ['--query-gpu=memory.free', '--format=csv,noheader,nounits', '-i', '0'],
      { timeout: 5_000 },
    )
    const freeMiB = Number(stdout.trim().split('\n')[0]?.trim())
    return Number.isFinite(freeMiB) ? freeMiB : null
  } catch {
    return null
  }
}

interface LlamaCppModelEntry {
  id: string
  status?: {
    value?: string
    args?: unknown
    preset?: unknown
  }
  memory?: {
    min?: {
      devices?: Array<{ kind?: unknown; name?: unknown }>
    }
  }
}

function parseLlamaCppModelEntries(payload: unknown): LlamaCppModelEntry[] {
  const rawEntries = Array.isArray((payload as { data?: unknown })?.data)
    ? (payload as { data: unknown[] }).data
    : Array.isArray((payload as { models?: unknown })?.models)
      ? (payload as { models: unknown[] }).models
      : Array.isArray(payload)
        ? payload
        : []
  return rawEntries.filter((entry): entry is LlamaCppModelEntry => {
    if (!entry || typeof entry !== 'object') return false
    const id = (entry as { id?: unknown }).id
    return typeof id === 'string' && id.trim().length > 0
  })
}

function isPinnedExclusivelyOffCuda0(entry: LlamaCppModelEntry): boolean {
  const preset = typeof entry.status?.preset === 'string' ? entry.status.preset : ''
  const presetDeviceMatch = preset.match(/^\s*device\s*=\s*([^\r\n#]+)/im)
  if (presetDeviceMatch) {
    const devices = presetDeviceMatch[1]!.split(',').map(part => part.trim().toUpperCase()).filter(Boolean)
    if (devices.length > 0 && !devices.includes('CUDA0')) {
      return true
    }
  }
  if (Array.isArray(entry.status?.args)) {
    const args = entry.status!.args.map(item => String(item))
    const devIdx = args.indexOf('--device')
    if (devIdx !== -1 && typeof args[devIdx + 1] === 'string') {
      const devices = args[devIdx + 1]!.split(',').map(part => part.trim().toUpperCase()).filter(Boolean)
      if (devices.length > 0 && !devices.includes('CUDA0')) {
        return true
      }
    }
  }
  const memDevices = entry.memory?.min?.devices
  if (Array.isArray(memDevices) && memDevices.length > 0) {
    const gpuNames = memDevices
      .filter(dev => dev && dev.kind === 'device' && typeof dev.name === 'string')
      .map(dev => String(dev.name).trim().toUpperCase())
    if (gpuNames.length > 0 && !gpuNames.includes('CUDA0')) {
      return true
    }
    if (gpuNames.length === 0 && memDevices.every(dev => dev && dev.kind === 'host')) {
      return true
    }
  }
  return false
}

/**
 * Best-effort pre-training GPU0 unload for local Unsloth LoRA jobs: queries `${endpoint}/models`
 * with a 5s timeout and sends `POST ${endpoint}/models/unload` for every `CUDA0` model whose
 * `status.value` is `'loaded'` or `'loading'` (preserving `CUDA1`/CPU workers such as
 * `[environment-0.8b-base]` and `[qwen3-embedding-0.6b]`). Non-fatal if `llama-server` is offline.
 */
export async function unloadLoadedLlamaCppModelsForLocalTraining(options: {
  endpoint?: string
  signal?: AbortSignal
  fetch?: FetchLike
  timeoutMs?: number
} = {}): Promise<string[]> {
  options.signal?.throwIfAborted()
  const endpoint = resolveLlamaCppEndpoint(options.endpoint)
  const fetchImpl: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
  const timeoutMs = options.timeoutMs ?? LLAMA_CPP_UNLOAD_TIMEOUT_MS

  let payload: unknown
  try {
    const response = await fetchImpl(`${endpoint}/models`, {
      method: 'GET',
      signal: withBestEffortTimeout(options.signal, timeoutMs),
    })
    if (!response.ok) return []
    payload = await response.json()
  } catch (error) {
    if (options.signal?.aborted) throw error
    return []
  }

  const modelsToUnload = parseLlamaCppModelEntries(payload)
    .filter(entry => {
      const state = entry.status?.value
      if (state !== 'loaded' && state !== 'loading') return false
      return !isPinnedExclusivelyOffCuda0(entry)
    })
    .map(entry => entry.id)

  const unloaded: string[] = []
  for (const modelId of modelsToUnload) {
    options.signal?.throwIfAborted()
    try {
      const unloadResponse = await fetchImpl(`${endpoint}/models/unload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: modelId }),
        signal: withBestEffortTimeout(options.signal, timeoutMs),
      })
      if (unloadResponse.ok) {
        unloaded.push(modelId)
      }
    } catch (error) {
      if (options.signal?.aborted) throw error
    }
  }
  return unloaded
}

/**
 * Polls `${endpoint}/models` and `CUDA0` free VRAM (`>= 14.5 GiB`) for up to 30s
 * after `/models/unload` so the `llama-server` worker child has completely exited
 * and released GPU 0 before `train_unsloth.py` allocates CUDA memory.
 */
export async function waitForLlamaCppCuda0Release(options: {
  unloadedModels: readonly string[]
  endpoint?: string
  signal?: AbortSignal
  fetch?: FetchLike
  queryCuda0FreeMiB?: Cuda0FreeVramQuery
  minFreeMiB?: number
  maxWaitMs?: number
  pollIntervalMs?: number
}): Promise<void> {
  options.signal?.throwIfAborted()
  const unloadedSet = new Set(options.unloadedModels)
  if (unloadedSet.size === 0 && !options.queryCuda0FreeMiB) return
  const endpoint = resolveLlamaCppEndpoint(options.endpoint)
  const fetchImpl: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
  const minFreeMiB = options.minFreeMiB ?? MIN_LOCAL_TRAINING_CUDA0_FREE_MIB
  const maxWaitMs = options.maxWaitMs ?? LLAMA_CPP_VRAM_RELEASE_TIMEOUT_MS
  const pollIntervalMs = options.pollIntervalMs ?? LLAMA_CPP_VRAM_POLL_INTERVAL_MS
  const deadline = Date.now() + maxWaitMs
  let lastFreeMiB: number | null = null
  let stillLoaded: string[] = []

  while (true) {
    options.signal?.throwIfAborted()
    stillLoaded = []
    if (unloadedSet.size > 0) {
      try {
        const resp = await fetchImpl(`${endpoint}/models`, {
          method: 'GET',
          signal: withBestEffortTimeout(options.signal, LLAMA_CPP_UNLOAD_TIMEOUT_MS),
        })
        if (resp.ok) {
          const payload = await resp.json()
          stillLoaded = parseLlamaCppModelEntries(payload)
            .filter(entry => unloadedSet.has(entry.id) && (entry.status?.value === 'loaded' || entry.status?.value === 'loading'))
            .map(entry => entry.id)
        }
      } catch (error) {
        if (options.signal?.aborted) throw error
      }
    }

    if (options.queryCuda0FreeMiB) {
      lastFreeMiB = await options.queryCuda0FreeMiB()
    }
    const vramReady = !options.queryCuda0FreeMiB || lastFreeMiB === null || lastFreeMiB >= minFreeMiB
    if (stillLoaded.length === 0 && vramReady) {
      return
    }
    if (Date.now() >= deadline) {
      if (options.queryCuda0FreeMiB && lastFreeMiB !== null && lastFreeMiB < minFreeMiB) {
        throw new Error(
          `CUDA0 free VRAM (${lastFreeMiB} MiB) did not reach ${minFreeMiB} MiB within ${Math.round(maxWaitMs / 1000)}s after llama-server unload`,
        )
      }
      if (stillLoaded.length > 0) {
        throw new Error(
          `llama-server models [${stillLoaded.join(', ')}] remained loaded after ${Math.round(maxWaitMs / 1000)}s unload wait`,
        )
      }
      return
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        options.signal?.removeEventListener('abort', onAbort)
        resolve()
      }, pollIntervalMs)
      const onAbort = () => {
        clearTimeout(timer)
        reject(options.signal?.reason ?? new Error('Aborted waiting for CUDA0 release'))
      }
      options.signal?.addEventListener('abort', onAbort, { once: true })
    })
  }
}

/**
 * Best-effort post-training hot-load of the primary reasoning model (`qwen4-35b-a3b`)
 * so Sleep Stages 8–9 (`run-desire-agent`, `dream`) and daytime turns have `CUDA0`
 * warm even when local training fails or rejects a candidate.
 */
export async function warmLlamaCppModelAfterLocalTraining(options: {
  model: string
  endpoint?: string
  signal?: AbortSignal
  fetch?: FetchLike
  timeoutMs?: number
  retryCount?: number
  retryDelayMs?: number
}): Promise<boolean> {
  const model = options.model.trim()
  if (!model || options.signal?.aborted) return false
  const endpoint = resolveLlamaCppEndpoint(options.endpoint)
  const fetchImpl: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init))
  const timeoutMs = options.timeoutMs ?? LLAMA_CPP_WARMUP_LOAD_TIMEOUT_MS
  const retryCount = options.retryCount ?? 5
  const retryDelayMs = options.retryDelayMs ?? 1_000

  for (let attempt = 0; attempt < retryCount; attempt++) {
    if (options.signal?.aborted) return false
    try {
      const loadResp = await fetchImpl(`${endpoint}/models/load`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model }),
        signal: withBestEffortTimeout(options.signal, timeoutMs),
      })
      if (loadResp.ok) return true
      if (loadResp.status === 404 || loadResp.status === 405) {
        const wakeupResp = await fetchImpl(`${endpoint}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            model,
            messages: [{ role: 'user', content: 'ping' }],
            max_tokens: 1,
            temperature: 0,
          }),
          signal: withBestEffortTimeout(options.signal, timeoutMs),
        })
        if (wakeupResp.ok) return true
      }
    } catch {
      // Retry briefly if llama-cpp.service is restarting after models.ini update.
    }
    if (attempt + 1 < retryCount && retryDelayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, retryDelayMs))
    }
  }
  return false
}
