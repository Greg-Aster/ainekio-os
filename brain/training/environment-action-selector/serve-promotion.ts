import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import dns from 'node:dns'
import { chmod, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { isAbsolute, resolve } from 'node:path'

const SERVICE = 'llama-cpp.service'
const TRAINING_GPU_SERVICES = [SERVICE] as const
const SUPPORTED_BASE_MODELS = new Set([
  'unsloth/Qwen3.5-0.8B',
  'unsloth/Qwen3.5-2B',
  'unsloth/Qwen3.5-9B',
  'unsloth/Qwen4-35B-A3B',
])
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const LOOPBACK_RESOLVED_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const FORBIDDEN_ADAPTER_PATH_CHARS = /[\s\x00-\x1f\x7f,:%$'"`;\\]/

function normalizeHostname(hostname: string): string {
  const lower = hostname.trim().toLowerCase()
  const unbracketed = lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower
  return unbracketed.replace(/\.+$/, '')
}

/** Strict loopback-only HTTP endpoint check before any outbound fetch. */
export function validateLoopbackEndpoint(rawEndpoint: string): string {
  if (typeof rawEndpoint !== 'string' || !rawEndpoint.trim()) {
    throw new Error('llama.cpp endpoint must be a non-empty string')
  }
  const trimmed = rawEndpoint.trim()
  if (/[\x00-\x1f\x7f]/.test(trimmed) || trimmed.includes('?') || trimmed.includes('#')) {
    throw new Error('llama.cpp endpoint must not contain control characters, query parameters, or fragments')
  }
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error(`Invalid llama.cpp endpoint URL: ${trimmed}`)
  }
  if (parsed.protocol !== 'http:') {
    throw new Error('llama.cpp endpoint must use http protocol on loopback')
  }
  if (parsed.username || parsed.password) {
    throw new Error('llama.cpp endpoint must not contain embedded credentials')
  }
  if (parsed.search || parsed.hash) {
    throw new Error('llama.cpp endpoint must not contain query parameters or fragments')
  }
  if (parsed.pathname && parsed.pathname !== '/') {
    throw new Error('llama.cpp endpoint must not contain a non-root path')
  }
  const host = normalizeHostname(parsed.hostname)
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`llama.cpp endpoint must target loopback (127.0.0.1, localhost, or [::1]), got: ${parsed.hostname}`)
  }
  return parsed.origin
}

async function assertResolvedLoopbackEndpoint(rawEndpoint: string): Promise<string> {
  const origin = validateLoopbackEndpoint(rawEndpoint)
  const host = normalizeHostname(new URL(origin).hostname)
  if (host === 'localhost') {
    const records = await dns.promises.lookup(host, { all: true, verbatim: true })
    if (!Array.isArray(records) || records.length === 0) {
      throw new Error('Failed to resolve localhost endpoint')
    }
    for (const record of records) {
      const normalized = record?.address?.trim().toLowerCase()
      if (!normalized || !LOOPBACK_RESOLVED_IPS.has(normalized)) {
        throw new Error(`localhost resolved to non-loopback address: ${record?.address ?? 'unknown'}`)
      }
    }
  }
  return origin
}

/** Strictly validate an adapter file path before writing systemd units or llama.cpp presets. */
export function validateAdapterPath(rawPath: string, label = 'Adapter path'): string {
  if (typeof rawPath !== 'string' || !rawPath) {
    throw new Error(`${label} must be a non-empty string`)
  }
  if (!isAbsolute(rawPath)) {
    throw new Error(`${label} must be an absolute path`)
  }
  if (rawPath.includes('..')) {
    throw new Error(`${label} must not contain '..' path traversal segments`)
  }
  if (FORBIDDEN_ADAPTER_PATH_CHARS.test(rawPath)) {
    throw new Error(`${label} contains forbidden characters (whitespace, control characters, ',', ':', '%', quotes, or shell metacharacters)`)
  }
  return rawPath
}

function tokenizeExecStart(rawValue: string): string[] {
  let text = rawValue.trim()
  while (text && '@-:+!'.includes(text[0]!)) {
    text = text.slice(1)
  }
  const tokens: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  let escaped = false
  let inToken = false
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]!
    if (escaped) {
      current += ch
      escaped = false
      inToken = true
      continue
    }
    if (quote === '"') {
      if (ch === '\\') { escaped = true; continue }
      if (ch === '"') { quote = null; continue }
      current += ch
      continue
    }
    if (quote === "'") {
      if (ch === "'") { quote = null; continue }
      current += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      inToken = true
      continue
    }
    if (ch === '\\') {
      escaped = true
      inToken = true
      continue
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current.replace(/\$\$/g, '$').replace(/%%/g, '%'))
        current = ''
        inToken = false
      }
      continue
    }
    current += ch
    inToken = true
  }
  if (inToken) {
    tokens.push(current.replace(/\$\$/g, '$').replace(/%%/g, '%'))
  }
  return tokens
}

function extractModelsPresetPath(unit: string): string | null {
  let inService = false
  const logicalLines: string[] = []
  let continuation = ''
  for (const rawLine of unit.split('\n')) {
    const stripped = rawLine.trim()
    if (!continuation && (!stripped || stripped.startsWith('#') || stripped.startsWith(';'))) continue
    if (rawLine.endsWith('\\')) {
      continuation += `${rawLine.slice(0, -1)} `
      continue
    }
    logicalLines.push(continuation + rawLine)
    continuation = ''
  }
  if (continuation) logicalLines.push(continuation)

  let execStartValue: string | null = null
  for (const line of logicalLines) {
    const stripped = line.trim()
    if (stripped.startsWith('[') && stripped.endsWith(']')) {
      inService = stripped === '[Service]'
      continue
    }
    if (!inService) continue
    const eq = stripped.indexOf('=')
    if (eq < 0) continue
    if (stripped.slice(0, eq).trim() === 'ExecStart') {
      const value = stripped.slice(eq + 1).trim()
      if (value) execStartValue = value
    }
  }
  if (!execStartValue) return null
  const tokens = tokenizeExecStart(execStartValue)
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!
    if (token === '--models-preset') {
      const value = tokens[index + 1]
      if (!value) throw new Error('Shared llama.cpp service --models-preset is missing a path')
      if (!isAbsolute(value) || value.includes('..') || /[\x00-\x1f\x7f]/.test(value)) {
        throw new Error(`Invalid --models-preset path in ${SERVICE}: ${value}`)
      }
      return value
    }
    if (token.startsWith('--models-preset=')) {
      const value = token.slice('--models-preset='.length)
      if (!value || !isAbsolute(value) || value.includes('..') || /[\x00-\x1f\x7f]/.test(value)) {
        throw new Error(`Invalid --models-preset path in ${SERVICE}: ${value}`)
      }
      return value
    }
  }
  return null
}

/** Change only the selected adapter in a llama.cpp models.ini preset file. */
export function replacePresetAdapter(preset: string, previousPath: string, nextPath: string): string {
  validateAdapterPath(previousPath, 'previousPath')
  validateAdapterPath(nextPath, 'nextPath')
  const lines = preset.split('\n')
  let matches = 0
  const updatedLines = lines.map(line => {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) return line
    const match = line.match(/^(\s*lora-scaled\s*=\s*)(.+)$/)
    if (!match) return line
    const entries = match[2]!.split(',').map(entry => entry.trim())
    let lineChanged = false
    const nextEntries = entries.map(entry => {
      if (!entry.startsWith(`${previousPath}:`)) return entry
      matches += 1
      lineChanged = true
      return `${nextPath}:${entry.slice(previousPath.length + 1)}`
    })
    return lineChanged ? `${match[1]}${nextEntries.join(',')}` : line
  })
  if (matches !== 1) {
    throw new Error('Active LoRA appears zero or multiple times in the shared service preset')
  }
  return updatedLines.join('\n')
}

/** Change only the selected adapter in the existing shared-server startup command. */
export function replaceStartupAdapter(unit: string, previousPath: string, nextPath: string): string {
  validateAdapterPath(previousPath, 'previousPath')
  validateAdapterPath(nextPath, 'nextPath')
  const line = unit.split('\n').find(value => value.startsWith('ExecStart='))
  if (!line) throw new Error('Shared llama.cpp service has no ExecStart')
  const match = line.match(/(^|\s)"?--lora-scaled"?\s+("?)([^\s"]+)\2/)
  if (!match) throw new Error('Shared llama.cpp service has no preloaded LoRA list')
  const rawList = match[3]!
  const entries = rawList.split(',')
  const index = entries.findIndex(entry => entry.startsWith(`${previousPath}:`))
  if (index < 0 || entries.filter(entry => entry.startsWith(`${previousPath}:`)).length !== 1) {
    throw new Error('Active LoRA appears zero or multiple times in the shared service')
  }
  entries[index] = `${nextPath}:${entries[index]!.slice(previousPath.length + 1)}`
  const updated = line.replace(rawList, entries.join(','))
  return unit.replace(line, updated)
}

async function systemctl(...arguments_: string[]): Promise<void> {
  const child = spawn('systemctl', ['--user', ...arguments_], { stdio: 'inherit' })
  const exitCode = await new Promise<number>((resolveExit, reject) => {
    child.once('error', reject)
    child.once('close', code => resolveExit(code ?? 1))
  })
  if (exitCode !== 0) throw new Error(`systemctl --user ${arguments_.join(' ')} exited with code ${exitCode}`)
}

async function isRunning(service: string): Promise<boolean> {
  const child = spawn('systemctl', ['--user', 'is-active', service], { stdio: ['ignore', 'pipe', 'pipe'] })
  const output: Buffer[] = []
  const errors: Buffer[] = []
  child.stdout.on('data', chunk => output.push(chunk as Buffer))
  child.stderr.on('data', chunk => errors.push(chunk as Buffer))
  await new Promise<void>((resolveExit, reject) => {
    child.once('error', reject)
    child.once('close', () => resolveExit())
  })
  const state = Buffer.concat(output).toString('utf8').trim()
  if (!['active', 'activating', 'inactive', 'failed'].includes(state)) {
    throw new Error(`Cannot determine ${service} activity: ${state || Buffer.concat(errors).toString('utf8').trim() || 'no status'}`)
  }
  return state === 'active' || state === 'activating'
}

/** Free GPU memory for one manual fit/evaluation cycle and restore prior service activity. */
export async function withTrainingGpuCapacity<T>(work: () => Promise<T>): Promise<T> {
  const running = (await Promise.all(TRAINING_GPU_SERVICES.map(async service => ({
    service, running: await isRunning(service),
  })))).filter(value => value.running).map(value => value.service)
  let result: T | undefined
  let workError: unknown
  try {
    if (running.length) await systemctl('stop', ...running)
    result = await work()
  } catch (error) { workError = error }
  try {
    if (running.length) await systemctl('start', ...running)
  } catch (restoreError) {
    if (workError) throw new AggregateError([workError, restoreError], 'Training failed and model services were not restored')
    throw restoreError
  }
  if (workError) throw workError
  return result as T
}

async function replaceFileAtomically(filePath: string, contents: string, mode: number): Promise<void> {
  const temporary = `${filePath}.tmp-${randomUUID()}`
  try {
    await writeFile(temporary, contents, { mode })
    await chmod(temporary, mode)
    await rename(temporary, filePath)
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}

async function awaitLoaded(endpoint: string, adapterPath: string): Promise<void> {
  const validatedOrigin = await assertResolvedLoopbackEndpoint(endpoint)
  const deadline = Date.now() + 30_000
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      const inventory = await fetch(new URL('/v1/models', validatedOrigin), { signal: AbortSignal.timeout(2_000) })
      if (!inventory.ok) throw new Error(`Model inventory returned HTTP ${inventory.status}`)
      const { data } = await inventory.json() as { data: Array<{ id: string }> }
      for (const model of data) {
        const url = new URL('/lora-adapters', validatedOrigin)
        url.searchParams.set('model', model.id)
        // This explicit qualification request may load a sleeping model. A health
        // probe's deadline must not interrupt native model loading.
        const response = await fetch(url)
        if (!response.ok) throw new Error(`Adapter list returned HTTP ${response.status}`)
        const adapters = await response.json() as Array<{ path?: string }>
        if (adapters.some(adapter => adapter.path === adapterPath)) return
      }
      lastError = new Error('New LoRA was absent from the loaded adapter list')
    } catch (error) { lastError = error }
    await new Promise(resolveWait => setTimeout(resolveWait, 300))
  }
  throw new Error(`Shared llama.cpp service did not load ${adapterPath}: ${String(lastError)}`)
}

/** Run the Core role-owner commit only after llama.cpp advertises the new adapter. */
export async function activateReviewedLora<T>(input: {
  baseModel: string
  previousPath: string
  nextPath: string
  endpoint: string
  commit: () => Promise<T>
}): Promise<T> {
  if (!SUPPORTED_BASE_MODELS.has(input.baseModel)) {
    throw new Error(`No specialist service configured for recorded base ${input.baseModel}`)
  }
  const previousPath = validateAdapterPath(input.previousPath, 'previousPath')
  const nextPath = validateAdapterPath(input.nextPath, 'nextPath')
  const endpoint = await assertResolvedLoopbackEndpoint(input.endpoint)

  const unitPath = resolve(process.env.XDG_CONFIG_HOME || resolve(homedir(), '.config'), 'systemd/user', SERVICE)
  const unitText = await readFile(unitPath, 'utf8')
  const presetPath = extractModelsPresetPath(unitText)
  const targetPath = presetPath ?? unitPath
  const original = presetPath ? await readFile(presetPath, 'utf8') : unitText
  const mode = (await stat(targetPath)).mode & 0o777
  const updated = presetPath
    ? replacePresetAdapter(original, previousPath, nextPath)
    : replaceStartupAdapter(original, previousPath, nextPath)

  const reloadAndRestart = async () => {
    if (!presetPath) await systemctl('daemon-reload')
    await systemctl('restart', SERVICE)
  }

  await replaceFileAtomically(targetPath, updated, mode)
  try {
    await reloadAndRestart()
    await awaitLoaded(endpoint, nextPath)
    return await input.commit()
  } catch (error) {
    try {
      await replaceFileAtomically(targetPath, original, mode)
      await reloadAndRestart()
      await awaitLoaded(endpoint, previousPath)
    } catch (rollbackError) {
      throw new AggregateError([error, rollbackError], 'Promotion and service restoration both failed')
    }
    throw error
  }
}
