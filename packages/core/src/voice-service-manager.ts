import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import dns from 'node:dns'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { systemPaths } from './path-builder.js'

export type VoiceServiceId = 'kokoro' | 'whisper'

export interface VoiceServiceStatus {
  id: VoiceServiceId
  installed: boolean
  running: boolean
  healthy: boolean
  readiness: 'stopped' | 'loading' | 'ready' | 'error'
  target?: 'local' | 'remote'
  remoteUrl?: string
  pid?: number
  url: string
  health?: Record<string, unknown>
  error?: string
}

export interface VoiceServiceConfig {
  enabled: boolean
  startOnSystemBoot: boolean
  port: number
  device: 'cpu' | 'cuda' | 'auto'
  target?: 'local' | 'remote'
  remoteUrl?: string
  model?: string
  computeType?: 'int8' | 'float16' | 'float32'
  langCode?: string
}

export interface VoiceServiceDeviceUpdate {
  changed: boolean
  restarted: boolean
  config: VoiceServiceConfig
  status: VoiceServiceStatus
}

interface VoiceServiceSpec {
  cwd: string
  command: string
  scriptPath: string
  args: string[]
  pidFile: string
  logFile: string
  config: VoiceServiceConfig
}

interface HealthResult {
  responding: boolean
  healthy: boolean
  health?: Record<string, unknown>
  error?: string
}

const CONFIG_FILE = 'voice-servers.json'
const READY_TIMEOUT_MS = 60_000
const READY_POLL_MS = 250
const LOCK_POLL_MS = 50
const CORRUPT_LOCK_GRACE_MS = 1000
const MAX_VOICE_LOG_BYTES = 5 * 1024 * 1024

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason
  return new DOMException(
    typeof signal?.reason === 'string' ? signal.reason : 'The operation was aborted.',
    'AbortError',
  )
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createAbortError(signal)
}

function delayWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(createAbortError(signal))
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(createAbortError(signal))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(createAbortError(signal))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(createAbortError(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function rotateOversizedLog(filePath: string): void {
  try {
    if (fs.statSync(filePath).size >= MAX_VOICE_LOG_BYTES) {
      fs.renameSync(filePath, `${filePath}.1`)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

const serviceMutationTails: Record<VoiceServiceId, Promise<void>> = {
  kokoro: Promise.resolve(),
  whisper: Promise.resolve(),
}
let configMutationTail: Promise<void> = Promise.resolve()

const DEFAULTS: Record<VoiceServiceId, VoiceServiceConfig> = {
  kokoro: {
    enabled: true,
    startOnSystemBoot: true,
    port: 9882,
    device: 'cpu',
    langCode: 'a',
  },
  whisper: {
    enabled: true,
    startOnSystemBoot: true,
    port: 9883,
    device: 'cpu',
    model: 'base.en',
    computeType: 'int8',
  },
}

function isExecutableFile(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK)
    return fs.statSync(filePath).isFile()
  } catch {
    return false
  }
}

/** Canonical single runtime installation check for Kokoro. */
export function isKokoroRuntimeInstalled(): boolean {
  const kokoroDir = path.join(systemPaths.root, 'external', 'kokoro')
  return isExecutableFile(path.join(kokoroDir, 'venv', 'bin', 'python3'))
    && fs.existsSync(path.join(kokoroDir, 'kokoro_server.py'))
    && fs.existsSync(path.join(kokoroDir, 'models', 'kokoro-v1.0.onnx'))
    && fs.existsSync(path.join(kokoroDir, 'models', 'voices-v1.0.bin'))
}

function isServiceRuntimeInstalled(id: VoiceServiceId, spec: VoiceServiceSpec): boolean {
  if (id === 'kokoro') return isKokoroRuntimeInstalled()
  return isExecutableFile(spec.command) && fs.existsSync(spec.scriptPath)
}

function normalizeHostname(hostname: string): string {
  const lower = hostname.trim().toLowerCase()
  const unbracketed = lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower
  return unbracketed.replace(/\.+$/, '')
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  const octets: number[] = []
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null
    const num = Number(part)
    if (num < 0 || num > 255) return null
    octets.push(num)
  }
  return [octets[0], octets[1], octets[2], octets[3]]
}

function isDisallowedIpv4Octets([a, b]: [number, number, number, number]): boolean {
  // Unspecified 0.0.0.0/8
  if (a === 0) return true
  // Link-local & cloud IMDS 169.254.0.0/16 (includes 169.254.169.254)
  if (a === 169 && b === 254) return true
  return false
}

function parseIpv6Groups(raw: string): number[] | null {
  const zoneIndex = raw.indexOf('%')
  const ip = zoneIndex >= 0 ? raw.slice(0, zoneIndex) : raw
  if (!ip.includes(':')) return null

  let normalized = ip
  const lastColon = ip.lastIndexOf(':')
  const tail = ip.slice(lastColon + 1)
  if (tail.includes('.')) {
    const octets = parseIpv4Octets(tail)
    if (!octets) return null
    const hi = ((octets[0] << 8) | octets[1]).toString(16)
    const lo = ((octets[2] << 8) | octets[3]).toString(16)
    normalized = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`
  }

  const halves = normalized.split('::')
  if (halves.length > 2) return null

  const left = halves[0] ? halves[0].split(':') : []
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : []
  const missing = halves.length === 2 ? 8 - (left.length + right.length) : 0
  if (halves.length === 2 ? missing < 0 : left.length !== 8) return null

  const parts = halves.length === 2
    ? [...left, ...Array<string>(missing).fill('0'), ...right]
    : left
  if (parts.length !== 8) return null

  const groups: number[] = []
  for (const part of parts) {
    if (!/^[0-9a-f]{1,4}$/i.test(part)) return null
    groups.push(parseInt(part, 16))
  }
  return groups
}

function isDisallowedIpv6Groups(groups: number[]): boolean {
  // Unspecified address (::)
  if (groups.every(g => g === 0)) return true
  // IPv6 link-local (fe80::/10)
  if ((groups[0] & 0xffc0) === 0xfe80) return true
  // AWS EC2 IPv6 IMDS (fd00:ec2::254)
  if (
    groups[0] === 0xfd00
    && groups[1] === 0x0ec2
    && groups[2] === 0
    && groups[3] === 0
    && groups[4] === 0
    && groups[5] === 0
    && groups[6] === 0
    && groups[7] === 0x0254
  ) {
    return true
  }

  // IPv4-mapped (::ffff:a.b.c.d), IPv4-translated (::ffff:0:a.b.c.d),
  // NAT64 well-known prefix (64:ff9b::a.b.c.d), and IPv4-compatible (::a.b.c.d, excluding ::1)
  const isIpv4Mapped = groups[0] === 0 && groups[1] === 0 && groups[2] === 0
    && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff
  const isIpv4Translated = groups[0] === 0 && groups[1] === 0 && groups[2] === 0
    && groups[3] === 0 && groups[4] === 0xffff && groups[5] === 0
  const isNat64WellKnown = groups[0] === 0x0064 && groups[1] === 0xff9b && groups[2] === 0
    && groups[3] === 0 && groups[4] === 0 && groups[5] === 0
  const isIpv4Compatible = groups[0] === 0 && groups[1] === 0 && groups[2] === 0
    && groups[3] === 0 && groups[4] === 0 && groups[5] === 0 && !(groups[6] === 0 && groups[7] === 1)

  if (isIpv4Mapped || isIpv4Translated || isNat64WellKnown || isIpv4Compatible) {
    const octets: [number, number, number, number] = [
      (groups[6] >> 8) & 0xff,
      groups[6] & 0xff,
      (groups[7] >> 8) & 0xff,
      groups[7] & 0xff,
    ]
    if (isDisallowedIpv4Octets(octets)) return true
  }

  return false
}

function isDisallowedVoiceRemoteHost(hostname: string): boolean {
  const bare = normalizeHostname(hostname)
  if (!bare) return true

  if (
    bare === 'metadata.google.internal'
    || bare.endsWith('.metadata.google.internal')
    || bare === 'metadata.goog'
  ) {
    return true
  }

  const ipv4 = parseIpv4Octets(bare)
  if (ipv4) return isDisallowedIpv4Octets(ipv4)

  const ipv6 = parseIpv6Groups(bare)
  if (ipv6) return isDisallowedIpv6Groups(ipv6)

  return false
}

/**
 * Validate and normalize a remote voice service URL.
 * Allows http/https origins targeting loopback, LAN, or public hosts while
 * rejecting credentials, paths, query/fragment strings, IMDS, link-local,
 * and unspecified addresses.
 */
export function validateVoiceServiceRemoteUrl(rawUrl: string): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new Error('Remote voice service URL must be a non-empty string')
  }

  const trimmed = rawUrl.trim()
  if (trimmed.includes('?') || trimmed.includes('#')) {
    throw new Error('Remote voice service URL must not contain query parameters or fragments')
  }

  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    throw new Error('Invalid remote voice service URL format')
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Remote voice service URL must use http or https protocol')
  }

  if (parsed.username || parsed.password) {
    throw new Error('Remote voice service URL must not contain embedded credentials')
  }

  if (parsed.search || parsed.hash) {
    throw new Error('Remote voice service URL must not contain query parameters or fragments')
  }

  if (parsed.pathname && parsed.pathname !== '/') {
    throw new Error('Remote voice service URL must not contain a non-root path')
  }

  if (isDisallowedVoiceRemoteHost(parsed.hostname)) {
    throw new Error('Remote voice service URL host is not allowed')
  }

  return parsed.origin
}

/**
 * Resolve DNS for a remote voice service URL and ensure no returned address
 * targets cloud IMDS, link-local, or unspecified networks (prevents DNS rebinding).
 */
export async function assertVoiceServiceRemoteHostSafe(url: string): Promise<void> {
  const origin = validateVoiceServiceRemoteUrl(url)
  const parsed = new URL(origin)
  const host = normalizeHostname(parsed.hostname)
  if (isDisallowedVoiceRemoteHost(host)) {
    throw new Error('Remote voice service URL host is not allowed')
  }

  // Literal IP addresses were statically checked above.
  if (net.isIP(host) !== 0) {
    return
  }

  let addresses: Array<{ address: string; family: number }>
  try {
    addresses = await dns.promises.lookup(host, { all: true, verbatim: true })
  } catch (error) {
    throw new Error(`Failed to resolve remote voice service host: ${(error as Error).message || 'DNS lookup failed'}`)
  }

  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new Error('Failed to resolve remote voice service host: no DNS records returned')
  }

  for (const entry of addresses) {
    if (!entry?.address || isDisallowedVoiceRemoteHost(entry.address)) {
      throw new Error('Remote voice service URL resolves to a disallowed host address')
    }
  }
}

function readLinuxProcInfo(pid: number): { state: string; startTime: string } | null {
  if (process.platform !== 'linux') return null
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const closeParen = stat.lastIndexOf(')')
    if (closeParen === -1) return null
    const fields = stat.slice(closeParen + 2).trim().split(/\s+/)
    if (fields.length < 20) return null
    return { state: fields[0], startTime: fields[19] }
  } catch {
    return null
  }
}

function isLockOwnerAlive(pid: unknown, recordedStartTime?: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    if (code !== 'EPERM') return false
  }
  const procInfo = readLinuxProcInfo(pid)
  if (procInfo) {
    if (procInfo.state === 'Z' || procInfo.state === 'X' || procInfo.state === 'x') return false
    if (typeof recordedStartTime === 'string' && recordedStartTime.length > 0 && procInfo.startTime !== recordedStartTime) {
      return false
    }
  }
  return true
}

function unlinkIfSameInode(filePath: string, expected: fs.Stats): boolean {
  try {
    const current = fs.lstatSync(filePath)
    if (current.dev !== expected.dev || current.ino !== expected.ino) return false
    fs.unlinkSync(filePath)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

function inspectAdvisoryLock(lockPath: string):
  | { status: 'missing' }
  | { status: 'live'; stat: fs.Stats }
  | { status: 'stale'; stat: fs.Stats } {
  let fd: number | undefined
  let stat: fs.Stats
  let content: string
  try {
    fd = fs.openSync(lockPath, 'r')
    stat = fs.fstatSync(fd)
    content = fs.readFileSync(fd, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' }
    throw error
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
  }

  let parsed: { pid?: unknown; procStartTime?: unknown }
  try {
    const raw = JSON.parse(content)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid lock payload')
    parsed = raw as { pid?: unknown; procStartTime?: unknown }
  } catch {
    if (Date.now() - stat.mtimeMs > CORRUPT_LOCK_GRACE_MS) return { status: 'stale', stat }
    return { status: 'live', stat }
  }

  if (!isLockOwnerAlive(parsed.pid, parsed.procStartTime)) {
    return { status: 'stale', stat }
  }
  return { status: 'live', stat }
}

async function acquireAdvisoryFileLock(lockPath: string, signal?: AbortSignal): Promise<() => void> {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true })

  while (true) {
    throwIfAborted(signal)
    let fd: number | undefined
    let createdStat: fs.Stats | undefined
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600)
      createdStat = fs.fstatSync(fd)
      const procStartTime = readLinuxProcInfo(process.pid)?.startTime
      const payload = JSON.stringify({
        pid: process.pid,
        acquiredAt: new Date().toISOString(),
        ...(procStartTime ? { procStartTime } : {}),
      })
      fs.writeFileSync(fd, payload)
      fs.closeSync(fd)
      fd = undefined

      const identity = createdStat
      let released = false
      const release = () => {
        if (released) return
        released = true
        process.removeListener('exit', release)
        try { unlinkIfSameInode(lockPath, identity) } catch {}
      }
      process.once('exit', release)
      return release
    } catch (error) {
      if (fd !== undefined) {
        try { fs.closeSync(fd) } catch {}
        if (createdStat) {
          try { unlinkIfSameInode(lockPath, createdStat) } catch {}
        } else {
          try { fs.unlinkSync(lockPath) } catch {}
        }
      }
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        const inspection = inspectAdvisoryLock(lockPath)
        if (inspection.status === 'missing') continue
        if (inspection.status === 'stale') {
          unlinkIfSameInode(lockPath, inspection.stat)
          continue
        }
        await delayWithSignal(LOCK_POLL_MS, signal)
        continue
      }
      throw error
    }
  }
}

function readServiceEntry(id: VoiceServiceId): Record<string, unknown> {
  try {
    const configPath = path.join(systemPaths.etc, CONFIG_FILE)
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8')) as {
      servers?: Record<string, Record<string, unknown>>
    }
    return parsed.servers?.[id] ?? {}
  } catch {
    return {}
  }
}

function environmentDeviceSetting(id: VoiceServiceId): { variable: string; value: string } | undefined {
  const variable = `MH_${id.toUpperCase()}_DEVICE`
  const value = process.env[variable]
  return value === undefined ? undefined : { variable, value }
}

function environmentTargetSetting(id: VoiceServiceId): { variable: string; value: string } | undefined {
  const variable = `MH_${id.toUpperCase()}_TARGET`
  const value = process.env[variable]
  return value === undefined ? undefined : { variable, value }
}

function environmentRemoteUrlSetting(id: VoiceServiceId): { variable: string; value: string } | undefined {
  const variable = `MH_${id.toUpperCase()}_REMOTE_URL`
  const value = process.env[variable]
  return value === undefined ? undefined : { variable, value }
}

export function isVoiceServiceDeviceEnvironmentControlled(id: VoiceServiceId): boolean {
  return environmentDeviceSetting(id) !== undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function withVoiceServiceDevice(
  document: unknown,
  id: VoiceServiceId,
  device: 'cpu' | 'cuda' | 'auto',
): Record<string, unknown> {
  if (id === 'whisper' && device === 'auto') throw new Error('Whisper does not support automatic device selection')
  if (!isRecord(document) || !isRecord(document.servers)) {
    throw new Error(`etc/${CONFIG_FILE} must contain a servers object`)
  }

  const entry = document.servers[id]
  if (!isRecord(entry)) {
    throw new Error(`etc/${CONFIG_FILE} must contain a ${id} server entry`)
  }

  return {
    ...document,
    servers: {
      ...document.servers,
      [id]: {
        ...entry,
        device,
      },
    },
  }
}

export function withVoiceServiceTarget(
  document: unknown,
  id: VoiceServiceId,
  target: 'local' | 'remote',
  remoteUrl?: string,
): Record<string, unknown> {
  if (target !== 'local' && target !== 'remote') {
    throw new Error('Voice service target must be local or remote')
  }
  if (!isRecord(document) || !isRecord(document.servers)) {
    throw new Error(`etc/${CONFIG_FILE} must contain a servers object`)
  }

  const entry = document.servers[id]
  if (!isRecord(entry)) {
    throw new Error(`etc/${CONFIG_FILE} must contain a ${id} server entry`)
  }

  const nextEntry: Record<string, unknown> = {
    ...entry,
    target,
  }
  if (remoteUrl !== undefined) {
    const trimmed = remoteUrl.trim()
    if (trimmed) {
      nextEntry.remoteUrl = validateVoiceServiceRemoteUrl(trimmed)
    } else {
      delete nextEntry.remoteUrl
    }
  }

  return {
    ...document,
    servers: {
      ...document.servers,
      [id]: nextEntry,
    },
  }
}

function writeVoiceServerConfig(document: Record<string, unknown>): void {
  const configPath = path.join(systemPaths.etc, CONFIG_FILE)
  const tempPath = `${configPath}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`
  try {
    fs.writeFileSync(tempPath, `${JSON.stringify(document, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
    })
    fs.renameSync(tempPath, configPath)
  } finally {
    fs.rmSync(tempPath, { force: true })
  }
}

function readVoiceServerConfigForUpdate(): Record<string, unknown> {
  const configPath = path.join(systemPaths.etc, CONFIG_FILE)
  let parsed: unknown
  try {
    parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  } catch (error) {
    throw new Error(`Cannot update etc/${CONFIG_FILE}: ${(error as Error).message}`)
  }
  if (!isRecord(parsed)) throw new Error(`etc/${CONFIG_FILE} must contain a JSON object`)
  return parsed
}

async function withVoiceServerConfigLock<T>(task: () => T | Promise<T>, signal?: AbortSignal): Promise<T> {
  throwIfAborted(signal)
  const previous = configMutationTail
  let releaseInProcess!: () => void
  configMutationTail = new Promise<void>(resolve => {
    releaseInProcess = resolve
  })

  try {
    if (signal) await raceWithAbort(previous, signal)
    else await previous
  } catch (error) {
    previous.finally(() => releaseInProcess())
    throw error
  }

  let releaseFileLock: (() => void) | undefined
  try {
    throwIfAborted(signal)
    const lockPath = path.join(systemPaths.logs, 'run', 'voice-servers-config.lock')
    releaseFileLock = await acquireAdvisoryFileLock(lockPath, signal)
    return await task()
  } finally {
    releaseFileLock?.()
    releaseInProcess()
  }
}

async function withServiceMutation<T>(
  id: VoiceServiceId,
  task: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  throwIfAborted(signal)
  const previous = serviceMutationTails[id]
  let releaseInProcess!: () => void
  serviceMutationTails[id] = new Promise<void>(resolve => {
    releaseInProcess = resolve
  })

  try {
    if (signal) await raceWithAbort(previous, signal)
    else await previous
  } catch (error) {
    previous.finally(() => releaseInProcess())
    throw error
  }

  let releaseFileLock: (() => void) | undefined
  try {
    throwIfAborted(signal)
    const lockPath = path.join(systemPaths.logs, 'run', `${id}-server.lock`)
    releaseFileLock = await acquireAdvisoryFileLock(lockPath, signal)
    return await task()
  } finally {
    releaseFileLock?.()
    releaseInProcess()
  }
}

function positivePort(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : fallback
}

function isProcessRunning(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
      if (stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z ')) return false
    }
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EPERM') return true
    if (code === 'ESRCH' || code === 'ENOENT') return false
    throw error
  }
}

function isExpectedServiceProcess(pid: number, expectedScriptPath: string): boolean {
  if (!isProcessRunning(pid)) return false

  const resolvedExpected = path.resolve(expectedScriptPath)
  let realExpected: string | undefined
  try {
    realExpected = fs.realpathSync(resolvedExpected)
  } catch {}

  const matchesPath = (candidate: string): boolean => {
    if (candidate === resolvedExpected || (realExpected !== undefined && candidate === realExpected)) {
      return true
    }
    if (path.isAbsolute(candidate)) {
      const normalized = path.resolve(candidate)
      if (normalized === resolvedExpected || (realExpected !== undefined && normalized === realExpected)) {
        return true
      }
      try {
        const realCandidate = fs.realpathSync(normalized)
        if (realCandidate === resolvedExpected || (realExpected !== undefined && realCandidate === realExpected)) {
          return true
        }
      } catch {}
    }
    return false
  }

  if (process.platform === 'linux') {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8')
      const argv = raw.split('\0').filter(Boolean)
      if (argv.length === 0) return false
      return argv.some(arg => matchesPath(arg))
    } catch {
      return false
    }
  }

  // Non-Linux fallback: verify via `ps` failing closed on error.
  try {
    const command = execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (!command) return false
    return command.includes(resolvedExpected) || (realExpected !== undefined && command.includes(realExpected))
  } catch {
    return false
  }
}

function writePidFileAtomically(pidFile: string, pid: number): void {
  fs.mkdirSync(path.dirname(pidFile), { recursive: true })
  const tempPath = `${pidFile}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`
  try {
    fs.writeFileSync(tempPath, `${pid}\n`, { encoding: 'utf8', flag: 'wx' })
    fs.renameSync(tempPath, pidFile)
  } catch (error) {
    fs.rmSync(tempPath, { force: true })
    throw error
  }
}

function removePidFileIfMatches(pidFile: string, expectedRaw: string | number): void {
  try {
    const current = fs.readFileSync(pidFile, 'utf8').trim()
    const matches = typeof expectedRaw === 'number'
      ? Number(current) === expectedRaw
      : current === expectedRaw
    if (matches) fs.rmSync(pidFile, { force: true })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export function normalizeVoiceServiceConfig(
  id: VoiceServiceId,
  entry: Record<string, unknown>,
  environment: NodeJS.ProcessEnv = process.env,
): VoiceServiceConfig {
  const defaults = DEFAULTS[id]
  const envPrefix = `MH_${id.toUpperCase()}`
  const requestedDevice = environment[`${envPrefix}_DEVICE`] ?? entry.device
  const device = requestedDevice === 'cuda' ? 'cuda' : id === 'kokoro' && requestedDevice === 'auto' ? 'auto' : 'cpu'
  const port = positivePort(environment[`${envPrefix}_PORT`] ?? entry.port, defaults.port)
  const requestedTarget = environment[`${envPrefix}_TARGET`] ?? entry.target
  const target: 'local' | 'remote' | undefined =
    requestedTarget === 'remote' ? 'remote' : requestedTarget === 'local' ? 'local' : undefined
  const requestedRemoteUrl = environment[`${envPrefix}_REMOTE_URL`] ?? entry.remoteUrl
  const remoteUrl = typeof requestedRemoteUrl === 'string' && requestedRemoteUrl.trim()
    ? requestedRemoteUrl.trim().replace(/\/$/, '')
    : undefined
  const shared: Pick<VoiceServiceConfig, 'enabled' | 'startOnSystemBoot' | 'port' | 'device' | 'target' | 'remoteUrl'> = {
    enabled: typeof entry.enabled === 'boolean' ? entry.enabled : defaults.enabled,
    startOnSystemBoot: typeof entry.startOnSystemBoot === 'boolean'
      ? entry.startOnSystemBoot
      : defaults.startOnSystemBoot,
    port,
    device,
    ...(target ? { target } : {}),
    ...(remoteUrl ? { remoteUrl } : {}),
  }

  if (id === 'whisper') {
    const requestedCompute = environment.MH_WHISPER_COMPUTE_TYPE ?? entry.computeType
    const computeType = requestedCompute === 'float16' || requestedCompute === 'float32'
      ? requestedCompute
      : 'int8'
    return {
      ...shared,
      model: String(environment.MH_WHISPER_MODEL ?? entry.model ?? defaults.model),
      computeType: device === 'cuda' && computeType === 'int8' ? 'float16' : computeType,
    }
  }

  return {
    ...shared,
    langCode: String(environment.MH_KOKORO_LANG ?? entry.langCode ?? defaults.langCode),
  }
}

export function getVoiceServiceConfig(id: VoiceServiceId): VoiceServiceConfig {
  return normalizeVoiceServiceConfig(id, readServiceEntry(id))
}

function resolveDefaultRemoteHost(): string | undefined {
  if (process.env.MH_REMOTE_VOICE_HOST?.trim()) {
    return process.env.MH_REMOTE_VOICE_HOST.trim()
  }
  try {
    const backendPath = path.join(systemPaths.etc, 'llm-backend.json')
    if (fs.existsSync(backendPath)) {
      const parsed = JSON.parse(fs.readFileSync(backendPath, 'utf8')) as {
        remote?: { serverUrl?: string }
      }
      if (parsed.remote?.serverUrl?.trim()) {
        return parsed.remote.serverUrl.trim()
      }
    }
  } catch {}
  return undefined
}

export function resolveRemoteVoiceServiceUrl(
  id: VoiceServiceId,
  config: VoiceServiceConfig = getVoiceServiceConfig(id),
): string {
  if (config.remoteUrl) return validateVoiceServiceRemoteUrl(config.remoteUrl)
  const remoteHost = resolveDefaultRemoteHost()
  if (remoteHost) {
    const parsed = new URL(remoteHost.includes('://') ? remoteHost : `http://${remoteHost}`)
    return validateVoiceServiceRemoteUrl(`${parsed.protocol}//${parsed.hostname}:${config.port}`)
  }
  return `http://127.0.0.1:${config.port}`
}

export function getVoiceServiceUrl(id: VoiceServiceId): string {
  const config = getVoiceServiceConfig(id)
  if (config.target === 'remote') {
    return resolveRemoteVoiceServiceUrl(id, config)
  }
  return `http://127.0.0.1:${config.port}`
}

function getVoiceServiceSpec(id: VoiceServiceId): VoiceServiceSpec {
  const config = getVoiceServiceConfig(id)
  const runDir = path.join(systemPaths.logs, 'run')

  if (id === 'whisper') {
    const command = path.join(systemPaths.root, 'venv', 'bin', 'python3')
    const script = path.join(systemPaths.root, 'external', 'whisper', 'whisper_server.py')
    return {
      cwd: systemPaths.root,
      command,
      scriptPath: script,
      args: [
        script,
        '--model', config.model!,
        '--device', config.device,
        '--compute-type', config.computeType!,
        '--port', String(config.port),
      ],
      pidFile: path.join(runDir, 'whisper-server.pid'),
      logFile: path.join(runDir, 'whisper-server.log'),
      config,
    }
  }

  const cwd = path.join(systemPaths.root, 'external', 'kokoro')
  const command = path.join(cwd, 'venv', 'bin', 'python3')
  const script = path.join(cwd, 'kokoro_server.py')
  return {
    cwd,
    command,
    scriptPath: script,
    args: [script, '--port', String(config.port), '--lang', config.langCode!, '--device', config.device],
    pidFile: path.join(runDir, 'kokoro-server.pid'),
    logFile: path.join(runDir, 'kokoro-server.log'),
    config,
  }
}

function readManagedPid(pidFile: string, expectedScriptPath: string): number | undefined {
  let raw: string
  try {
    raw = fs.readFileSync(pidFile, 'utf8').trim()
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const pid = Number(raw)
  if (Number.isInteger(pid) && pid > 1 && isExpectedServiceProcess(pid, expectedScriptPath)) {
    return pid
  }
  removePidFileIfMatches(pidFile, raw)
  return undefined
}

async function readHealth(id: VoiceServiceId, signal?: AbortSignal): Promise<HealthResult> {
  throwIfAborted(signal)
  const config = getVoiceServiceConfig(id)
  let url: string
  try {
    url = getVoiceServiceUrl(id)
    validateVoiceServiceRemoteUrl(url)
    if (config.target === 'remote') {
      await assertVoiceServiceRemoteHostSafe(url)
    }
  } catch (error) {
    return { responding: false, healthy: false, error: (error as Error).message }
  }

  throwIfAborted(signal)
  const timeoutSignal = AbortSignal.timeout(1500)
  const fetchSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal

  try {
    const response = await fetch(`${url}/health`, {
      signal: fetchSignal,
      redirect: 'error',
    })
    let health: Record<string, unknown> | undefined
    try {
      const parsed = await response.json()
      if (isRecord(parsed)) health = parsed
    } catch {}
    const state = String(health?.status ?? '').toLowerCase()
    return {
      responding: true,
      health,
      healthy: response.ok && (
        state === 'ready'
        || state === 'ok'
        || state === 'healthy'
      ),
    }
  } catch (error) {
    if (signal?.aborted) throw createAbortError(signal)
    return { responding: false, healthy: false }
  }
}

export async function getVoiceServiceStatus(
  id: VoiceServiceId,
  options?: { signal?: AbortSignal },
): Promise<VoiceServiceStatus> {
  const spec = getVoiceServiceSpec(id)
  if (spec.config.target === 'remote') {
    let url: string
    try {
      url = getVoiceServiceUrl(id)
    } catch (error) {
      return {
        id,
        installed: true,
        running: false,
        healthy: false,
        readiness: 'error',
        target: 'remote',
        ...(spec.config.remoteUrl ? { remoteUrl: spec.config.remoteUrl } : {}),
        url: spec.config.remoteUrl ?? '',
        error: (error as Error).message,
      }
    }
    const { responding, healthy, health, error } = await readHealth(id, options?.signal)
    const state = String(health?.status ?? '').toLowerCase()
    const readiness = healthy
      ? 'ready'
      : responding && state === 'loading'
        ? 'loading'
        : responding || error
          ? 'error'
          : 'stopped'
    return {
      id,
      installed: true,
      running: responding,
      healthy,
      readiness,
      target: 'remote',
      ...(spec.config.remoteUrl ? { remoteUrl: spec.config.remoteUrl } : {}),
      url,
      health,
      error: error ?? (responding ? undefined : `Remote ${id} server at ${url} is unreachable`),
    }
  }

  const installed = isServiceRuntimeInstalled(id, spec)
  const pid = readManagedPid(spec.pidFile, spec.scriptPath)
  const { responding, healthy, health } = await readHealth(id, options?.signal)
  const running = Boolean(pid || responding)
  const state = String(health?.status ?? '').toLowerCase()
  const readiness = healthy
    ? 'ready'
    : running && (!responding || state === 'loading')
      ? 'loading'
      : running
        ? 'error'
        : 'stopped'

  return {
    id,
    installed,
    running,
    healthy,
    readiness,
    ...(spec.config.target ? { target: spec.config.target } : {}),
    ...(spec.config.remoteUrl ? { remoteUrl: spec.config.remoteUrl } : {}),
    pid,
    url: getVoiceServiceUrl(id),
    health,
    error: installed ? undefined : `Required ${id} server files are not installed`,
  }
}

export async function ensureVoiceServiceRunning(
  id: VoiceServiceId,
  options?: { signal?: AbortSignal },
): Promise<VoiceServiceStatus> {
  return withServiceMutation(id, () => ensureVoiceServiceRunningUnlocked(id, options), options?.signal)
}

async function ensureVoiceServiceRunningUnlocked(
  id: VoiceServiceId,
  options?: { signal?: AbortSignal },
): Promise<VoiceServiceStatus> {
  throwIfAborted(options?.signal)
  const current = await getVoiceServiceStatus(id, options)
  if (current.target === 'remote') {
    if (current.healthy) return current
    if (current.running) return waitForVoiceServiceReady(id, options)
    throw new Error(current.error || `Remote ${id} server at ${current.url} is not reachable`)
  }
  if (current.running) return !current.healthy ? waitForVoiceServiceReady(id, options) : current

  const spec = getVoiceServiceSpec(id)
  if (!spec.config.enabled) throw new Error(`${id} service is disabled in etc/${CONFIG_FILE}`)
  if (!current.installed) throw new Error(current.error)

  throwIfAborted(options?.signal)
  fs.mkdirSync(path.dirname(spec.pidFile), { recursive: true })
  rotateOversizedLog(spec.logFile)
  const logFd = fs.openSync(spec.logFile, 'a')
  let child
  try {
    child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: process.env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', logFd, logFd],
    })
  } finally {
    fs.closeSync(logFd)
  }

  const spawnedPid = child.pid
  if (!spawnedPid) throw new Error(`Failed to start ${id} server`)
  writePidFileAtomically(spec.pidFile, spawnedPid)
  child.unref()

  try {
    await delayWithSignal(300, options?.signal)
    const status = await getVoiceServiceStatus(id, options)
    if (!status.running) {
      throw new Error(`${id} server exited during startup; check ${spec.logFile}`)
    }
    return !status.healthy ? await waitForVoiceServiceReady(id, options) : status
  } catch (error) {
    try {
      await terminateManagedPid(spawnedPid, spec.scriptPath)
    } catch {}
    removePidFileIfMatches(spec.pidFile, spawnedPid)
    throw error
  }
}

function signalManagedProcess(pid: number, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    }
  }
  try { process.kill(pid, signal) }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
}

async function terminateManagedPid(pid: number, expectedScriptPath: string): Promise<boolean> {
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    if (!isExpectedServiceProcess(pid, expectedScriptPath)) return true
    signalManagedProcess(pid, signal)
    const deadline = Date.now() + 5000
    while (isExpectedServiceProcess(pid, expectedScriptPath) && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
  return !isExpectedServiceProcess(pid, expectedScriptPath)
}

export async function stopVoiceService(id: VoiceServiceId): Promise<{ success: boolean; message: string }> {
  return withServiceMutation(id, () => stopVoiceServiceUnlocked(id))
}

async function stopVoiceServiceUnlocked(id: VoiceServiceId): Promise<{ success: boolean; message: string }> {
  const spec = getVoiceServiceSpec(id)
  const pid = readManagedPid(spec.pidFile, spec.scriptPath)
  if (!pid) {
    if (spec.config.target === 'remote') {
      return { success: true, message: `${id} uses a remote server (no local process to stop)` }
    }
    const status = await getVoiceServiceStatus(id)
    if (status.running) {
      return { success: false, message: `${id} is running outside the voice server manager` }
    }
    return { success: true, message: `${id} is not running` }
  }

  const terminated = await terminateManagedPid(pid, spec.scriptPath)
  if (!terminated) return { success: false, message: `${id} process ${pid} did not stop` }
  removePidFileIfMatches(spec.pidFile, pid)
  return { success: true, message: `Stopped ${id} server` }
}

export async function waitForVoiceServiceReady(
  id: VoiceServiceId,
  options?: { signal?: AbortSignal },
): Promise<VoiceServiceStatus> {
  throwIfAborted(options?.signal)
  const deadline = Date.now() + READY_TIMEOUT_MS
  let status = await getVoiceServiceStatus(id, options)
  while (!status.healthy && Date.now() < deadline) {
    throwIfAborted(options?.signal)
    if (!status.running || status.readiness === 'error') {
      throw new Error(`${id} server failed while waiting for readiness`)
    }
    await delayWithSignal(READY_POLL_MS, options?.signal)
    status = await getVoiceServiceStatus(id, options)
  }
  throwIfAborted(options?.signal)
  if (!status.healthy) {
    throw new Error(`${id} server did not become ready within ${READY_TIMEOUT_MS / 1000} seconds`)
  }
  return status
}

export async function updateVoiceServiceDevice(
  id: VoiceServiceId,
  device: 'cpu' | 'cuda' | 'auto',
): Promise<VoiceServiceDeviceUpdate> {
  if (id === 'whisper' && device === 'auto') throw new Error('Whisper does not support automatic device selection')
  return withServiceMutation(id, async () => {
    const override = environmentDeviceSetting(id)
    if (override && override.value !== device) {
      throw new Error(`${id} device is locked to ${override.value} by ${override.variable}`)
    }

    const activeConfig = getVoiceServiceConfig(id)
    if (activeConfig.target === 'remote') {
      const remoteUrl = activeConfig.remoteUrl ?? resolveRemoteVoiceServiceUrl(id, activeConfig)
      throw new Error(
        `${id} is configured for a remote server (${remoteUrl}); processing device can only be changed on the host running ${id}`,
      )
    }

    const document = readVoiceServerConfigForUpdate()
    if (!isRecord(document.servers) || !isRecord(document.servers[id])) {
      throw new Error(`etc/${CONFIG_FILE} must contain a ${id} server entry`)
    }

    const currentEntry = document.servers[id] as Record<string, unknown>
    const previousEntry = structuredClone(currentEntry)
    const previousDocument = structuredClone(document)
    const statusBefore = await getVoiceServiceStatus(id)
    const reportedDevice = statusBefore.health?.device
    const runtimeMatches = !statusBefore.running || (device === 'auto'
      ? statusBefore.health?.requested_device === 'auto'
      : reportedDevice === device)
    if (currentEntry.device === device && runtimeMatches) {
      return {
        changed: false,
        restarted: false,
        config: getVoiceServiceConfig(id),
        status: statusBefore,
      }
    }
    if (statusBefore.running && !statusBefore.pid) {
      throw new Error(`${id} is running outside the voice server manager and cannot be safely restarted`)
    }

    const changed = currentEntry.device !== device
    if (changed) {
      await withVoiceServerConfigLock(() => {
        const latest = readVoiceServerConfigForUpdate()
        writeVoiceServerConfig(withVoiceServiceDevice(latest, id, device))
      })
    }

    if (!statusBefore.running) {
      return {
        changed,
        restarted: false,
        config: getVoiceServiceConfig(id),
        status: await getVoiceServiceStatus(id),
      }
    }

    try {
      const stopped = await stopVoiceServiceUnlocked(id)
      if (!stopped.success) throw new Error(stopped.message)
      const status = await ensureVoiceServiceRunningUnlocked(id)
      return {
        changed,
        restarted: true,
        config: getVoiceServiceConfig(id),
        status,
      }
    } catch (restartError) {
      if (changed) {
        try {
          await withVoiceServerConfigLock(() => {
            try {
              const latest = readVoiceServerConfigForUpdate()
              if (isRecord(latest.servers)) {
                writeVoiceServerConfig({
                  ...latest,
                  servers: {
                    ...latest.servers,
                    [id]: previousEntry,
                  },
                })
                return
              }
            } catch {}
            writeVoiceServerConfig(previousDocument)
          })
        } catch {}
      }
      try {
        await ensureVoiceServiceRunningUnlocked(id)
      } catch {}
      throw restartError
    }
  })
}

export async function updateVoiceServiceTarget(
  id: VoiceServiceId,
  target: 'local' | 'remote',
  remoteUrl?: string,
): Promise<VoiceServiceDeviceUpdate> {
  if (target !== 'local' && target !== 'remote') {
    throw new Error('Voice service target must be local or remote')
  }
  return withServiceMutation(id, async () => {
    const targetOverride = environmentTargetSetting(id)
    if (targetOverride && targetOverride.value !== target) {
      throw new Error(`${id} target is locked to ${targetOverride.value} by ${targetOverride.variable}`)
    }

    let normalizedRemoteUrl: string | undefined
    if (remoteUrl !== undefined) {
      const trimmed = remoteUrl.trim()
      normalizedRemoteUrl = trimmed ? validateVoiceServiceRemoteUrl(trimmed) : ''
    }

    const remoteUrlOverride = environmentRemoteUrlSetting(id)
    if (remoteUrlOverride && normalizedRemoteUrl !== undefined) {
      const envNormalized = remoteUrlOverride.value.trim().replace(/\/$/, '')
      if (envNormalized !== normalizedRemoteUrl) {
        throw new Error(`${id} remoteUrl is locked by ${remoteUrlOverride.variable}`)
      }
    }

    const document = readVoiceServerConfigForUpdate()
    if (!isRecord(document.servers) || !isRecord(document.servers[id])) {
      throw new Error(`etc/${CONFIG_FILE} must contain a ${id} server entry`)
    }

    const currentEntry = document.servers[id] as Record<string, unknown>
    const currentTarget = currentEntry.target === 'remote' ? 'remote' : 'local'

    if (normalizedRemoteUrl) {
      await assertVoiceServiceRemoteHostSafe(normalizedRemoteUrl)
    }
    if (target === 'remote') {
      const existingEntryUrl = typeof currentEntry.remoteUrl === 'string' && currentEntry.remoteUrl.trim()
        ? currentEntry.remoteUrl.trim()
        : undefined
      const effectiveRemoteUrl = normalizedRemoteUrl
        || (normalizedRemoteUrl === '' ? undefined : existingEntryUrl)
        || resolveRemoteVoiceServiceUrl(id, {
          ...getVoiceServiceConfig(id),
          target: 'remote',
          remoteUrl: undefined,
        })
      validateVoiceServiceRemoteUrl(effectiveRemoteUrl)
      await assertVoiceServiceRemoteHostSafe(effectiveRemoteUrl)

      const spec = getVoiceServiceSpec(id)
      const pid = readManagedPid(spec.pidFile, spec.scriptPath)
      if (pid) {
        const stopResult = await stopVoiceServiceUnlocked(id)
        if (!stopResult.success) {
          throw new Error(stopResult.message || `Failed to stop local ${id} server before switching to remote`)
        }
      }
    }

    const changed = currentTarget !== target
      || (normalizedRemoteUrl !== undefined && (currentEntry.remoteUrl ?? '') !== normalizedRemoteUrl)
    if (changed) {
      await withVoiceServerConfigLock(() => {
        const latest = readVoiceServerConfigForUpdate()
        writeVoiceServerConfig(withVoiceServiceTarget(latest, id, target, normalizedRemoteUrl))
      })
    }

    return {
      changed,
      restarted: false,
      config: getVoiceServiceConfig(id),
      status: await getVoiceServiceStatus(id),
    }
  })
}
