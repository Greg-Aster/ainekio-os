/**
 * Owner-authorized server update transport.
 *
 * GET checks the configured upstream without converting transport failures into
 * an "up to date" result. POST permits one fast-forward update at a time and
 * reports success only after dependencies, full verification, and the production build complete.
 */

import { execFile, spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

import { systemPaths } from '../../storage/paths.js'
import type { UnifiedRequest, UnifiedResponse } from '../types.js'
import { successResponse } from '../types.js'

const execFileAsync = promisify(execFile)
const GIT_BUFFER_LIMIT = 2 * 1024 * 1024
const STREAM_TAIL_LIMIT_BYTES = 32 * 1024
const MAX_ERROR_OUTPUT_BYTES = 4096
const COMMIT_HASH_PATTERN = /^[0-9a-f]{40}$/
const KILL_GRACE_MS = 2000

let audit: typeof import('../../system/audit.js').audit | null = null
let updateInProgress = false
let restartInProgress = false
let restartCooldownTimer: ReturnType<typeof setTimeout> | null = null
let lastVerifyFailed = false
let pendingInstallRetry = false

async function ensureAudit(): Promise<void> {
  if (!audit) {
    const module = await import('../../system/audit.js')
    audit = module.audit
  }
}

export function sanitizeCommandOutput(text: string, maxBytes = MAX_ERROR_OUTPUT_BYTES): string {
  const redacted = text.replace(/:\/\/[^/@\s]+@/g, '://***@').trim()
  if (maxBytes <= 0) return ''
  const buf = Buffer.from(redacted, 'utf8')
  if (buf.byteLength <= maxBytes) return redacted
  const prefix = '...[truncated]\n'
  const prefixBytes = Buffer.byteLength(prefix, 'utf8')
  if (maxBytes <= prefixBytes) {
    return buf.subarray(buf.byteLength - maxBytes).toString('utf8').replace(/^\uFFFD+/, '')
  }
  const tail = buf.subarray(buf.byteLength - (maxBytes - prefixBytes)).toString('utf8')
  return prefix + tail.replace(/^\uFFFD+/, '')
}

class RollingTailBuffer {
  private chunks: Buffer[] = []
  private totalBytes = 0

  constructor(private readonly maxBytes: number) {}

  append(chunk: Buffer): void {
    if (chunk.byteLength === 0) return
    if (chunk.byteLength >= this.maxBytes) {
      this.chunks = [Buffer.from(chunk.subarray(chunk.byteLength - this.maxBytes))]
      this.totalBytes = this.maxBytes
      return
    }
    this.chunks.push(Buffer.from(chunk))
    this.totalBytes += chunk.byteLength
    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      const excess = this.totalBytes - this.maxBytes
      const head = this.chunks[0]!
      if (head.byteLength <= excess) {
        this.chunks.shift()
        this.totalBytes -= head.byteLength
      } else {
        this.chunks[0] = head.subarray(excess)
        this.totalBytes -= excess
        break
      }
    }
  }

  toString(): string {
    if (this.chunks.length === 0) return ''
    return Buffer.concat(this.chunks, this.totalBytes).toString('utf8').replace(/^\uFFFD+/, '')
  }
}

export interface ServerUpdateDependencies {
  gitDirectoryExists(): boolean
  getPackageVersion(): string
  runGit(args: string[]): Promise<string>
  runPnpm(args: string[], timeoutMs: number): Promise<string>
}

export interface ServerRestartDependencies {
  launcherPidExists(): boolean
  startScriptExists(): boolean
  requestAppRestart(): Promise<string>
  restartCooldownMs?: number
}

async function runGitCommand(args: string[], timeoutMs: number): Promise<string> {
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd: systemPaths.root,
      encoding: 'utf8',
      maxBuffer: GIT_BUFFER_LIMIT,
      timeout: timeoutMs,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    })
    return String(stdout).trim()
  } catch (error) {
    const execErr = error as Error & { stderr?: string; stdout?: string }
    const detail = [execErr.stderr, execErr.message].filter(Boolean).join('\n') || String(error)
    throw new Error(sanitizeCommandOutput(`git ${args.join(' ')} failed: ${detail}`, MAX_ERROR_OUTPUT_BYTES))
  }
}

function runStreamingCommand(command: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const detached = process.platform !== 'win32'
    const child = spawn(command, args, {
      cwd: systemPaths.root,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
      detached,
    })

    const stdoutTail = new RollingTailBuffer(STREAM_TAIL_LIMIT_BYTES)
    const combinedTail = new RollingTailBuffer(STREAM_TAIL_LIMIT_BYTES)
    let timedOut = false
    let settled = false
    let killTimer: ReturnType<typeof setTimeout> | null = null

    const signalTree = (sig: NodeJS.Signals) => {
      if (!child.pid) return
      try {
        process.kill(detached ? -child.pid : child.pid, sig)
      } catch {
        try {
          process.kill(child.pid, sig)
        } catch {
          // Process may already have exited
        }
      }
    }

    const timeoutHandle = setTimeout(() => {
      timedOut = true
      signalTree('SIGTERM')
      killTimer = setTimeout(() => {
        signalTree('SIGKILL')
      }, KILL_GRACE_MS)
      killTimer.unref()
    }, timeoutMs)
    timeoutHandle.unref()

    const clearTimers = () => {
      clearTimeout(timeoutHandle)
      if (killTimer) {
        clearTimeout(killTimer)
        killTimer = null
      }
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutTail.append(chunk)
      combinedTail.append(chunk)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      combinedTail.append(chunk)
    })

    child.once('error', (error) => {
      if (settled) return
      settled = true
      clearTimers()
      reject(new Error(sanitizeCommandOutput(`${command} ${args.join(' ')} failed: ${error.message}`, MAX_ERROR_OUTPUT_BYTES)))
    })

    child.once('close', (code, signal) => {
      if (settled) return
      settled = true
      clearTimers()
      if (timedOut) {
        const output = combinedTail.toString()
        const detail = output
          ? `${command} ${args.join(' ')} timed out after ${timeoutMs}ms:\n${output}`
          : `${command} ${args.join(' ')} timed out after ${timeoutMs}ms`
        reject(new Error(sanitizeCommandOutput(detail, MAX_ERROR_OUTPUT_BYTES)))
        return
      }
      if (code !== 0) {
        const reason = signal ? `signal ${signal}` : `exit code ${code}`
        const output = combinedTail.toString()
        const detail = output
          ? `${command} ${args.join(' ')} failed (${reason}):\n${output}`
          : `${command} ${args.join(' ')} failed (${reason})`
        reject(new Error(sanitizeCommandOutput(detail, MAX_ERROR_OUTPUT_BYTES)))
        return
      }
      resolve(sanitizeCommandOutput(stdoutTail.toString(), MAX_ERROR_OUTPUT_BYTES))
    })
  })
}

function readPackageVersion(): string {
  const packagePath = path.join(systemPaths.root, 'package.json')
  const parsed = JSON.parse(readFileSync(packagePath, 'utf8')) as { version?: unknown }
  if (typeof parsed.version !== 'string' || parsed.version.trim().length === 0) {
    throw new Error('Root package.json must contain a non-empty version')
  }
  return parsed.version.trim()
}

const DEFAULT_DEPENDENCIES: ServerUpdateDependencies = {
  gitDirectoryExists: () => existsSync(path.join(systemPaths.root, '.git')),
  getPackageVersion: readPackageVersion,
  runGit: args => runGitCommand(args, 30_000),
  runPnpm: (args, timeoutMs) => runStreamingCommand('pnpm', args, timeoutMs),
}

const DEFAULT_RESTART_DEPENDENCIES: ServerRestartDependencies = {
  launcherPidExists: () => existsSync(path.join(systemPaths.root, 'logs', 'run', 'web-launcher.pid')),
  startScriptExists: () => existsSync(path.join(systemPaths.root, 'start.sh')),
  requestAppRestart: async () => {
    try {
      const { stdout } = await execFileAsync(
        path.join(systemPaths.root, 'start.sh'),
        ['--restart-app'],
        {
          cwd: systemPaths.root,
          encoding: 'utf8',
          maxBuffer: 1024 * 1024,
          timeout: 10_000,
        },
      )
      return String(stdout).trim()
    } catch (error) {
      const execErr = error as Error & { stderr?: string; stdout?: string }
      const detail = [execErr.stderr, execErr.stdout, execErr.message].filter(Boolean).join('\n') || String(error)
      throw new Error(sanitizeCommandOutput(detail, MAX_ERROR_OUTPUT_BYTES))
    }
  },
  restartCooldownMs: 15_000,
}

interface GitStatus {
  currentCommit: string
  currentBranch: string
  upstream: string
  remoteCommit: string
  ahead: number
  behind: number
  hasChanges: boolean
}

interface UpdateInfo {
  updateAvailable: boolean
  updateInProgress?: boolean
  lastVerifyFailed?: boolean
  currentVersion: string
  latestVersion: string | null
  commitsAhead: number
  commitsBehind: number
  changesSummary: string[]
  canUpdate: boolean
  reason?: string
}

function parseAheadBehind(raw: string): { ahead: number; behind: number } {
  const parts = raw.trim().split(/\s+/)
  if (parts.length !== 2 || parts.some(part => !/^\d+$/.test(part))) {
    throw new Error(`Git returned an invalid ahead/behind count: ${raw}`)
  }
  return { ahead: Number(parts[0]), behind: Number(parts[1]) }
}

async function getGitStatus(dependencies: ServerUpdateDependencies): Promise<GitStatus> {
  const currentCommit = (await dependencies.runGit(['rev-parse', 'HEAD'])).trim()
  if (!COMMIT_HASH_PATTERN.test(currentCommit)) {
    throw new Error('Git returned an invalid local commit hash')
  }

  const currentBranch = (await dependencies.runGit(['rev-parse', '--abbrev-ref', 'HEAD'])).trim()
  if (currentBranch === 'HEAD') {
    throw new Error('Server updates require a checked-out branch, not detached HEAD')
  }

  const upstream = (await dependencies.runGit([
    'rev-parse',
    '--abbrev-ref',
    '--symbolic-full-name',
    '@{upstream}',
  ])).trim()
  const hasChanges = (await dependencies.runGit(['status', '--porcelain'])).length > 0

  await dependencies.runGit(['fetch', '--quiet'])
  const remoteCommit = (await dependencies.runGit(['rev-parse', upstream])).trim()
  if (!COMMIT_HASH_PATTERN.test(remoteCommit)) {
    throw new Error('Git returned an invalid upstream commit hash')
  }

  const { ahead, behind } = parseAheadBehind(
    await dependencies.runGit(['rev-list', '--left-right', '--count', `HEAD...${upstream}`]),
  )

  return {
    currentCommit,
    currentBranch,
    upstream,
    remoteCommit,
    ahead,
    behind,
    hasChanges,
  }
}

async function getChangesSummary(
  dependencies: ServerUpdateDependencies,
  gitStatus: GitStatus,
): Promise<string[]> {
  if (gitStatus.behind === 0) return []
  const logs = await dependencies.runGit([
    'log',
    '--oneline',
    `HEAD..${gitStatus.upstream}`,
    '-10',
  ])
  return logs.split('\n').map(line => line.trim()).filter(Boolean)
}

function containsDependencyChanges(changedFiles: string[]): boolean {
  return changedFiles.some(file => file === 'pnpm-lock.yaml' || file.endsWith('/package.json') || file === 'package.json')
}

function actorFor(req: UnifiedRequest): string {
  return req.user?.username || 'system'
}

export async function handleGetServerUpdate(
  req: UnifiedRequest,
  dependencies: ServerUpdateDependencies = DEFAULT_DEPENDENCIES,
): Promise<UnifiedResponse> {
  await ensureAudit()

  try {
    if (updateInProgress) {
      const busyResponse: UpdateInfo = {
        updateAvailable: false,
        updateInProgress: true,
        lastVerifyFailed,
        currentVersion: dependencies.getPackageVersion(),
        latestVersion: null,
        commitsAhead: 0,
        commitsBehind: 0,
        changesSummary: [],
        canUpdate: false,
        reason: 'A server update is currently in progress',
      }
      return successResponse(busyResponse)
    }

    if (!dependencies.gitDirectoryExists()) {
      return successResponse({
        updateAvailable: false,
        currentVersion: dependencies.getPackageVersion(),
        latestVersion: null,
        commitsAhead: 0,
        commitsBehind: 0,
        changesSummary: [],
        canUpdate: false,
        reason: 'Not a git repository - updates must be performed by the installation owner',
      })
    }

    const gitStatus = await getGitStatus(dependencies)
    const hasDiverged = gitStatus.ahead > 0 && gitStatus.behind > 0
    const retryVerifyAvailable = lastVerifyFailed && !gitStatus.hasChanges && gitStatus.behind === 0 && gitStatus.ahead === 0

    const response: UpdateInfo = {
      updateAvailable: gitStatus.behind > 0 || retryVerifyAvailable,
      lastVerifyFailed,
      currentVersion: `${dependencies.getPackageVersion()} (${gitStatus.currentCommit.slice(0, 7)})`,
      latestVersion: gitStatus.remoteCommit.slice(0, 7),
      commitsAhead: gitStatus.ahead,
      commitsBehind: gitStatus.behind,
      changesSummary: await getChangesSummary(dependencies, gitStatus),
      canUpdate: (!gitStatus.hasChanges && gitStatus.behind > 0 && gitStatus.ahead === 0) || retryVerifyAvailable,
      reason: gitStatus.hasChanges
        ? 'Local changes detected - commit or stash before updating'
        : hasDiverged
          ? 'Local branch has diverged from its upstream - resolve the branch before updating'
        : retryVerifyAvailable
          ? 'Previous update pulled new commits, but verification failed - retry update to complete verification'
        : gitStatus.behind === 0
          ? gitStatus.ahead > 0
            ? 'Local branch is ahead of its upstream'
            : 'Already up to date'
          : undefined,
    }

    audit?.({
      event: 'server_update_check',
      category: 'system',
      level: 'info',
      actor: actorFor(req),
      details: {
        updateAvailable: response.updateAvailable,
        commitsBehind: response.commitsBehind,
        lastVerifyFailed,
      },
    })

    return successResponse(response)
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : 'Failed to check for updates'
    const message = sanitizeCommandOutput(rawMessage, MAX_ERROR_OUTPUT_BYTES) || 'Failed to check for updates'
    console.error('[server-update] Check failed:', message)
    audit?.({
      event: 'server_update_check_failed',
      category: 'system',
      level: 'error',
      actor: actorFor(req),
      details: { error: message },
    })
    return { status: 500, error: message }
  }
}

async function performServerUpdate(
  req: UnifiedRequest,
  dependencies: ServerUpdateDependencies,
): Promise<UnifiedResponse> {
  let repositoryUpdated = false
  let installRequired = pendingInstallRetry
  let installSucceeded = false

  try {
    if (!dependencies.gitDirectoryExists()) {
      return { status: 400, error: 'Not a git repository - updates must be performed by the installation owner' }
    }

    const gitStatus = await getGitStatus(dependencies)
    if (gitStatus.hasChanges) {
      return { status: 400, error: 'Local changes detected - commit or stash before updating' }
    }
    if (gitStatus.ahead > 0 && gitStatus.behind > 0) {
      return { status: 409, error: 'Local branch has diverged from its upstream - resolve the branch before updating' }
    }

    const retryingVerification = gitStatus.behind === 0 && lastVerifyFailed
    if (gitStatus.behind === 0 && !retryingVerification) {
      return successResponse({
        success: true,
        message: 'Already up to date',
        restarting: false,
        restartRequired: false,
      })
    }
    if (retryingVerification && gitStatus.ahead > 0) {
      return { status: 409, error: 'Local branch is ahead of its upstream - resolve the branch before retrying verification' }
    }

    if (!COMMIT_HASH_PATTERN.test(gitStatus.remoteCommit)) {
      throw new Error('Upstream commit hash failed validation')
    }

    audit?.({
      event: 'server_update_started',
      category: 'system',
      level: 'warn',
      actor: actorFor(req),
      details: {
        fromCommit: gitStatus.currentCommit.slice(0, 7),
        toCommit: gitStatus.remoteCommit.slice(0, 7),
        commitsBehind: gitStatus.behind,
        retryingVerification,
      },
    })

    let pullOutput = ''
    if (gitStatus.behind > 0) {
      pullOutput = sanitizeCommandOutput(
        await dependencies.runGit(['merge', '--ff-only', gitStatus.remoteCommit]),
        MAX_ERROR_OUTPUT_BYTES,
      )
      repositoryUpdated = true

      const changedFiles = (await dependencies.runGit([
        'diff',
        '--name-only',
        `${gitStatus.currentCommit}..HEAD`,
      ])).split('\n').map(file => file.trim()).filter(Boolean)
      installRequired = installRequired || containsDependencyChanges(changedFiles)
    } else {
      repositoryUpdated = true
    }

    if (installRequired) {
      pendingInstallRetry = true
      lastVerifyFailed = true
      await dependencies.runPnpm(['install', '--frozen-lockfile'], 120_000)
      installSucceeded = true
      pendingInstallRetry = false
    }

    lastVerifyFailed = true
    await dependencies.runPnpm(['verify'], 15 * 60_000)
    lastVerifyFailed = false
    pendingInstallRetry = false

    const newCommit = (await dependencies.runGit(['rev-parse', 'HEAD'])).trim()
    audit?.({
      event: 'server_update_completed',
      category: 'system',
      level: 'info',
      actor: actorFor(req),
      details: {
        fromCommit: gitStatus.currentCommit.slice(0, 7),
        toCommit: newCommit.slice(0, 7),
        needsPnpmInstall: installRequired,
        retryingVerification,
      },
    })

    return successResponse({
      success: true,
      message: 'Update built successfully',
      previousCommit: gitStatus.currentCommit.slice(0, 7),
      newCommit: newCommit.slice(0, 7),
      pullOutput,
      needsPnpmInstall: installRequired,
      restarting: false,
      restartRequired: true,
      restartMessage: 'Restart the server to activate the validated build',
    })
  } catch (error) {
    if (repositoryUpdated) {
      lastVerifyFailed = true
      if (installRequired && !installSucceeded) {
        pendingInstallRetry = true
      }
    }
    const rawMessage = error instanceof Error ? error.message : 'Update failed'
    const message = sanitizeCommandOutput(rawMessage, MAX_ERROR_OUTPUT_BYTES) || 'Update failed'
    console.error('[server-update] Update failed:', message)
    audit?.({
      event: 'server_update_failed',
      category: 'system',
      level: 'error',
      actor: actorFor(req),
      details: { error: message, repositoryUpdated },
    })
    return {
      status: 500,
      error: message,
      data: { repositoryUpdated },
    }
  }
}

export async function handlePostServerUpdate(
  req: UnifiedRequest,
  dependencies: ServerUpdateDependencies = DEFAULT_DEPENDENCIES,
): Promise<UnifiedResponse> {
  await ensureAudit()
  if (updateInProgress) {
    return { status: 409, error: 'A server update is already in progress' }
  }
  if (restartInProgress) {
    return { status: 409, error: 'A server restart is already in progress' }
  }

  updateInProgress = true
  try {
    return await performServerUpdate(req, dependencies)
  } finally {
    updateInProgress = false
  }
}

/**
 * Restart through the canonical repository launcher (`./start.sh --restart-app`),
 * signaling the active launcher without calling raw process.exit() or racing start.lock.
 */
export async function handleRestartServer(
  req: UnifiedRequest,
  dependencies: ServerRestartDependencies = DEFAULT_RESTART_DEPENDENCIES,
): Promise<UnifiedResponse> {
  await ensureAudit()

  if (process.env.METAHUMAN_MOBILE === 'true') {
    return { status: 501, error: 'Server restart is not available on mobile' }
  }
  if (updateInProgress) {
    return { status: 409, error: 'Cannot restart while a server update is in progress' }
  }
  if (restartInProgress) {
    return { status: 409, error: 'A server restart is already in progress' }
  }
  if (!dependencies.launcherPidExists() || !dependencies.startScriptExists()) {
    return {
      status: 409,
      error: 'Server was not started by ./start.sh (missing logs/run/web-launcher.pid). Restart the server manually.',
    }
  }

  restartInProgress = true
  audit?.({
    event: 'server_restart_requested',
    category: 'system',
    level: 'warn',
    actor: actorFor(req),
    details: {},
  })

  try {
    await dependencies.requestAppRestart()

    const cooldownMs = dependencies.restartCooldownMs ?? 15_000
    if (restartCooldownTimer) {
      clearTimeout(restartCooldownTimer)
    }
    restartCooldownTimer = setTimeout(() => {
      restartInProgress = false
      restartCooldownTimer = null
    }, cooldownMs)
    restartCooldownTimer.unref()

    return successResponse({
      success: true,
      message: 'Server restart initiated via launcher',
    })
  } catch (error) {
    restartInProgress = false
    const rawMessage = error instanceof Error ? error.message : 'Failed to initiate restart'
    const message = sanitizeCommandOutput(rawMessage, MAX_ERROR_OUTPUT_BYTES) || 'Failed to initiate restart'
    console.error('[server-update] Restart failed:', message)
    audit?.({
      event: 'server_restart_failed',
      category: 'system',
      level: 'error',
      actor: actorFor(req),
      details: { error: message },
    })
    return {
      status: 500,
      error: message,
    }
  }
}
