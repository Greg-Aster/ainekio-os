import fs from 'node:fs'
import path from 'node:path'
import process from 'node:process'
import { createHash } from 'node:crypto'
import { systemPaths } from '../storage/path-builder.js'

export interface LockHandle {
  name: string
  path: string
  release: () => void
}

export interface AcquireLockOptions {
  exitOnSignal?: boolean
}

export interface WithLockOptions extends AcquireLockOptions {
  waitMs?: number
  retryIntervalMs?: number
}

const DEFAULT_LOCK_WAIT_MS = 2_000
const DEFAULT_LOCK_RETRY_INTERVAL_MS = 15
const LOCK_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4))

/** Shared with memory producers and Coordinator admission during an explicit reset. */
export function profileMemoryResetLockName(username: string): string {
  if (!username.trim()) throw new Error('Memory reset requires a profile')
  return `memory-reset-${createHash('sha256').update(username).digest('hex')}`
}

export function assertProfileMemoryAvailable(username: string): void {
  if (isLocked(profileMemoryResetLockName(username))) {
    throw new Error('This profile is resetting its memory. Retry after the reset completes.')
  }
}

const MAX_ACQUIRE_ATTEMPTS = 10
const CORRUPT_LOCK_GRACE_MS = 1000
const STALE_RECLAIM_DIR_MS = 10_000

interface ProcInfo {
  state: string
  startTime: string
}

type LockInspection =
  | { status: 'missing' }
  | { status: 'symlink'; stat: fs.Stats }
  | { status: 'live'; pid?: number; stat: fs.Stats }
  | { status: 'stale'; stat: fs.Stats }

function ensureLockDir(): string {
  const dir = path.join(systemPaths.run, 'locks')
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = fs.lstatSync(dir)
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Lock directory is not a regular directory: ${dir}`)
  }
  fs.chmodSync(dir, 0o700)
  return dir
}

function validateLockName(name: string): string {
  if (typeof name !== 'string' || !/^[A-Za-z0-9_.-]+$/.test(name) || name.includes('..') || name === '.') {
    throw new Error('Invalid lock name')
  }
  return name
}

function createLockHeldError(name: string): NodeJS.ErrnoException {
  const error = new Error(`Lock already held: ${name}`) as NodeJS.ErrnoException
  error.code = 'EEXIST'
  return error
}

function readLinuxProcInfo(pid: number): ProcInfo | null {
  if (process.platform !== 'linux') return null
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const closeParen = stat.lastIndexOf(')')
    if (closeParen === -1) return null
    const fields = stat.slice(closeParen + 2).trim().split(/\s+/)
    // /proc/<pid>/stat fields after ') ': [0]=field 3 (state), [19]=field 22 (starttime)
    if (fields.length < 20) return null
    return { state: fields[0], startTime: fields[19] }
  } catch {
    return null
  }
}

function isLockOwnerAlive(pid: unknown, recordedStartTime?: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) {
    return false
  }
  try {
    process.kill(pid, 0)
  } catch (error: any) {
    if (error?.code === 'ESRCH') return false
    if (error?.code !== 'EPERM') return false
  }
  const procInfo = readLinuxProcInfo(pid)
  if (procInfo) {
    if (procInfo.state === 'Z' || procInfo.state === 'X' || procInfo.state === 'x') {
      return false
    }
    if (typeof recordedStartTime === 'string' && recordedStartTime.length > 0 && procInfo.startTime !== recordedStartTime) {
      return false
    }
  }
  return true
}

function inspectLockFile(lockPath: string): LockInspection {
  let lstat: fs.Stats
  try {
    lstat = fs.lstatSync(lockPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' }
    throw error
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    return { status: 'symlink', stat: lstat }
  }

  let fd: number | undefined
  let stat: fs.Stats
  let content: string
  const readFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)
  try {
    fd = fs.openSync(lockPath, readFlags)
    stat = fs.fstatSync(fd)
    if (!stat.isFile()) {
      return { status: 'symlink', stat }
    }
    content = fs.readFileSync(fd, 'utf8')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { status: 'missing' }
    if (code === 'ELOOP') return { status: 'symlink', stat: lstat }
    throw error
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
  }

  let parsed: { pid?: unknown; procStartTime?: unknown }
  try {
    const raw = JSON.parse(content)
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('Invalid lock payload')
    }
    parsed = raw as { pid?: unknown; procStartTime?: unknown }
  } catch {
    // Only reclaim corrupt or 0-byte lock files once past the write-in-flight grace window.
    const ageMs = Date.now() - stat.mtimeMs
    if (ageMs > CORRUPT_LOCK_GRACE_MS) {
      return { status: 'stale', stat }
    }
    return { status: 'live', stat }
  }

  if (!isLockOwnerAlive(parsed.pid, parsed.procStartTime)) {
    return { status: 'stale', stat }
  }

  return { status: 'live', pid: parsed.pid as number, stat }
}

function unlinkIfSameInode(lockPath: string, expected: fs.Stats): boolean {
  try {
    const current = fs.lstatSync(lockPath)
    if (current.dev !== expected.dev || current.ino !== expected.ino) {
      return false
    }
    fs.unlinkSync(lockPath)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/**
 * Serialize stale-lock and symlink reclamation through a per-lock atomic
 * directory mutex so two processes can never race to unlink a freshly
 * acquired live lock file.
 */
function reclaimStaleLock(lockPath: string, expected: fs.Stats, expectSymlink = false): boolean {
  const reclaimDir = `${lockPath}.reclaim`
  let acquired = false
  try {
    fs.mkdirSync(reclaimDir, { mode: 0o700 })
    acquired = true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'EEXIST') {
      try {
        const dirStat = fs.lstatSync(reclaimDir)
        if (Date.now() - dirStat.mtimeMs > STALE_RECLAIM_DIR_MS) {
          fs.rmdirSync(reclaimDir)
        }
      } catch {}
      return false
    }
    throw error
  }

  try {
    const current = fs.lstatSync(lockPath)
    if (current.dev !== expected.dev || current.ino !== expected.ino) {
      return false
    }
    if (expectSymlink) {
      if (!current.isSymbolicLink() && current.isFile()) return false
      fs.unlinkSync(lockPath)
      return true
    }
    const reinspected = inspectLockFile(lockPath)
    if (
      reinspected.status !== 'stale'
      || reinspected.stat.dev !== expected.dev
      || reinspected.stat.ino !== expected.ino
    ) {
      return false
    }
    fs.unlinkSync(lockPath)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  } finally {
    if (acquired) {
      try { fs.rmdirSync(reclaimDir) } catch {}
    }
  }
}

/**
 * Acquire a simple file lock. Returns a handle or throws if already locked.
 */
export function acquireLock(name: string, options: AcquireLockOptions = {}): LockHandle {
  validateLockName(name)
  const dir = ensureLockDir()
  const lockPath = path.join(dir, `${name}.lock`)

  let identity: fs.Stats | undefined
  for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt++) {
    let fd: number | undefined
    let createdIdentity: fs.Stats | undefined
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600)
      fs.fchmodSync(fd, 0o600)
      createdIdentity = fs.fstatSync(fd)
      const procStartTime = readLinuxProcInfo(process.pid)?.startTime
      const payload = JSON.stringify({
        pid: process.pid,
        startedAt: new Date().toISOString(),
        name,
        ...(procStartTime ? { procStartTime } : {}),
      })
      fs.writeFileSync(fd, payload)
      fs.closeSync(fd)
      fd = undefined
      identity = createdIdentity
      break
    } catch (e: any) {
      if (fd !== undefined) {
        try { fs.closeSync(fd) } catch {}
        fd = undefined
        if (createdIdentity) {
          try { unlinkIfSameInode(lockPath, createdIdentity) } catch {}
        } else {
          try { fs.unlinkSync(lockPath) } catch {}
        }
      }

      if (e && e.code === 'EEXIST') {
        const inspection = inspectLockFile(lockPath)
        if (inspection.status === 'missing') {
          continue
        }
        if (inspection.status === 'symlink') {
          reclaimStaleLock(lockPath, inspection.stat, true)
          continue
        }
        if (inspection.status === 'stale') {
          reclaimStaleLock(lockPath, inspection.stat, false)
          continue
        }
        throw createLockHeldError(name)
      }
      throw e
    }
  }

  if (!identity) {
    throw createLockHeldError(name)
  }

  const lockIdentity = identity
  let released = false
  const onSignal = () => { release(); process.exit(1) }
  const release = () => {
    if (released) return
    released = true
    process.removeListener('exit', release)
    process.removeListener('SIGINT', onSignal)
    process.removeListener('SIGTERM', onSignal)
    unlinkIfSameInode(lockPath, lockIdentity)
  }

  process.once('exit', release)
  if (options.exitOnSignal === true) {
    process.once('SIGINT', onSignal)
    process.once('SIGTERM', onSignal)
  }

  return { name, path: lockPath, release }
}

/**
 * Execute a synchronous critical section under a named file lock, retrying
 * briefly on contention (`EEXIST`) before rethrowing.
 */
export function withLock<T>(
  name: string,
  operation: () => T,
  options: WithLockOptions = {},
): T {
  const waitMs = options.waitMs ?? DEFAULT_LOCK_WAIT_MS
  const retryIntervalMs = options.retryIntervalMs ?? DEFAULT_LOCK_RETRY_INTERVAL_MS
  const deadline = Date.now() + waitMs
  while (true) {
    try {
      const lock = acquireLock(name, { exitOnSignal: options.exitOnSignal ?? false })
      try {
        return operation()
      } finally {
        lock.release()
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && Date.now() < deadline) {
        Atomics.wait(LOCK_SLEEP_BUFFER, 0, 0, retryIntervalMs)
        continue
      }
      throw error
    }
  }
}

export function isLocked(name: string): boolean {
  validateLockName(name)
  const lockPath = path.join(systemPaths.run, 'locks', `${name}.lock`)

  try {
    const inspection = inspectLockFile(lockPath)
    if (inspection.status === 'missing') {
      return false
    }
    if (inspection.status === 'symlink') {
      try {
        reclaimStaleLock(lockPath, inspection.stat, true)
      } catch {}
      return false
    }
    if (inspection.status === 'stale') {
      try {
        reclaimStaleLock(lockPath, inspection.stat, false)
      } catch {}
      return false
    }
    return true
  } catch {
    // Other error (permissions, etc.) - assume locked to be safe
    return true
  }
}

/** Return the live process recorded by a lock, if one exists. */
export function getLockOwnerPid(name: string): number | undefined {
  validateLockName(name)
  const lockPath = path.join(systemPaths.run, 'locks', `${name}.lock`)
  try {
    const inspection = inspectLockFile(lockPath)
    if (inspection.status === 'symlink') {
      try {
        reclaimStaleLock(lockPath, inspection.stat, true)
      } catch {}
      return undefined
    }
    if (inspection.status === 'stale') {
      try {
        reclaimStaleLock(lockPath, inspection.stat, false)
      } catch {}
      return undefined
    }
    return inspection.status === 'live' ? inspection.pid : undefined
  } catch {
    return undefined
  }
}

/**
 * Clean up all stale lock files (where the process no longer exists).
 * Returns the number of stale locks removed.
 */
export function cleanupStaleLocks(): number {
  const lockDir = path.join(systemPaths.run, 'locks')

  if (!fs.existsSync(lockDir)) {
    return 0
  }

  const lockFiles = fs.readdirSync(lockDir).filter(f => f.endsWith('.lock'))
  let cleaned = 0

  for (const file of lockFiles) {
    const lockPath = path.join(lockDir, file)

    try {
      const inspection = inspectLockFile(lockPath)
      if (inspection.status === 'symlink' && reclaimStaleLock(lockPath, inspection.stat, true)) {
        cleaned++
      } else if (inspection.status === 'stale' && reclaimStaleLock(lockPath, inspection.stat, false)) {
        cleaned++
      }
    } catch {
      // Unreadable lock is not evidence of a stale lock.
    }
  }

  return cleaned
}
