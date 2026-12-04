import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import { dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const ACTION_SELECTOR_DIRECTORY = dirname(fileURLToPath(import.meta.url))
export const REPOSITORY_ROOT = resolve(ACTION_SELECTOR_DIRECTORY, '../../..')
const PRIOR_HELD_OUT_LOCK_PATH = resolve(
  REPOSITORY_ROOT,
  'brain/training/environment-action-selector/prior-context-router-held-out.lock.json',
)

export interface PriorHeldOutLock {
  version: number
  caseIds: string[]
  digest: string
}

export interface PriorOneShotReceipt {
  status: 'completed'
  heldOutDigest: string
  heldOutCaseCount: number
  completedAt: string
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, canonical(entry)]),
    )
  }
  return value
}

export function sha256(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
}

async function resolveEffectiveRealPath(targetPath: string): Promise<string> {
  const resolved = resolve(targetPath)
  let probe = resolved
  while (true) {
    try {
      const realAnchor = await realpath(probe)
      const tail = relative(probe, resolved)
      return tail ? resolve(realAnchor, tail) : realAnchor
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
      const parent = dirname(probe)
      if (parent === probe) return resolved
      probe = parent
    }
  }
}

/** Verify both lexical and realpath containment under rootPath (preventing symlink escapes). */
export async function assertContainedPath(
  targetPath: string,
  rootPath: string,
  label: string,
  options: { allowEqual?: boolean } = {},
): Promise<string> {
  const resolvedRoot = resolve(rootPath)
  const resolvedTarget = resolve(targetPath)
  const lexicallyInside = resolvedTarget.startsWith(`${resolvedRoot}${sep}`)
    || (options.allowEqual === true && resolvedTarget === resolvedRoot)
  if (!lexicallyInside) {
    throw new Error(`${label} must remain under ${resolvedRoot}`)
  }
  const [realRoot, realTarget] = await Promise.all([
    resolveEffectiveRealPath(resolvedRoot),
    resolveEffectiveRealPath(resolvedTarget),
  ])
  const reallyInside = realTarget.startsWith(`${realRoot}${sep}`)
    || (options.allowEqual === true && realTarget === realRoot)
  if (!reallyInside) {
    throw new Error(`${label} resolves outside ${resolvedRoot}`)
  }
  return realTarget
}

/** Link process SIGTERM/SIGINT and an optional caller signal to one AbortController. */
export async function withProcessAbortSignal<T>(
  externalSignal: AbortSignal | undefined,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  const onExternalAbort = () => {
    if (!controller.signal.aborted) {
      controller.abort(externalSignal?.reason ?? new Error('Operation was aborted'))
    }
  }
  const onProcessSignal = (sig: NodeJS.Signals) => {
    if (!controller.signal.aborted) {
      controller.abort(new Error(`Interrupted by ${sig}`))
    }
  }
  if (externalSignal?.aborted) {
    onExternalAbort()
  } else {
    externalSignal?.addEventListener('abort', onExternalAbort, { once: true })
  }
  process.on('SIGTERM', onProcessSignal)
  process.on('SIGINT', onProcessSignal)
  try {
    return await work(controller.signal)
  } finally {
    process.removeListener('SIGTERM', onProcessSignal)
    process.removeListener('SIGINT', onProcessSignal)
    externalSignal?.removeEventListener('abort', onExternalAbort)
  }
}

/** Spawn a child process, forward abort/signals with SIGTERM, and await 'close' cleanly. */
export async function runChildProcess(options: {
  command: string
  args: string[]
  cwd?: string
  env?: NodeJS.ProcessEnv
  label: string
  signal?: AbortSignal
}): Promise<void> {
  options.signal?.throwIfAborted()
  const child = spawn(options.command, options.args, {
    cwd: options.cwd ?? REPOSITORY_ROOT,
    env: options.env ?? process.env,
    stdio: 'inherit',
  })

  let abortReason: unknown
  let spawnError: Error | undefined
  const forwardKill = (reason: unknown) => {
    if (abortReason === undefined) abortReason = reason
    try {
      child.kill?.('SIGTERM')
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ESRCH') throw error
    }
  }
  const onAbort = () => forwardKill(options.signal?.reason ?? new Error(`${options.label}: aborted`))
  const onProcessSignal = (sig: NodeJS.Signals) => forwardKill(new Error(`${options.label}: interrupted by ${sig}`))

  if (options.signal) {
    if (options.signal.aborted) onAbort()
    else options.signal.addEventListener('abort', onAbort, { once: true })
  } else {
    process.on('SIGTERM', onProcessSignal)
    process.on('SIGINT', onProcessSignal)
  }

  try {
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveClose, rejectClose) => {
      child.once('error', error => {
        spawnError = error
        rejectClose(error)
      })
      child.once('close', (code, sig) => resolveClose({ code, signal: sig }))
    })
    if (abortReason !== undefined) {
      throw abortReason instanceof Error ? abortReason : new Error(String(abortReason))
    }
    if (spawnError) throw spawnError
    if (result.signal) {
      throw new Error(`${options.label}: exited with signal ${result.signal}`)
    }
    if ((result.code ?? 1) !== 0) {
      throw new Error(`${options.label}: exited with code ${result.code ?? 1}`)
    }
  } finally {
    if (options.signal) {
      options.signal.removeEventListener('abort', onAbort)
    } else {
      process.removeListener('SIGTERM', onProcessSignal)
      process.removeListener('SIGINT', onProcessSignal)
    }
  }
}

const MANIFEST_PATH = resolve(
  REPOSITORY_ROOT,
  'brain/training/environment-action-selector/development-training.manifest.json',
)

export async function loadPriorEvaluationEvidence(): Promise<{
  lock: PriorHeldOutLock
  receipt: PriorOneShotReceipt
}> {
  const lockText = await readFile(PRIOR_HELD_OUT_LOCK_PATH, 'utf8')
  const lock = JSON.parse(lockText) as PriorHeldOutLock
  const manifest = JSON.parse(await readFile(MANIFEST_PATH, 'utf8')) as {
    priorLockedDigest?: string
    priorLockedCaseCount?: number
    priorOneShotCompletedAt?: string
    priorLockedCasesUsed?: boolean
  }
  if (manifest.priorLockedCasesUsed !== false || !manifest.priorOneShotCompletedAt) {
    throw new Error('Development manifest is missing retired one-shot evaluation provenance')
  }
  const receipt: PriorOneShotReceipt = {
    status: 'completed',
    heldOutDigest: manifest.priorLockedDigest ?? '',
    heldOutCaseCount: manifest.priorLockedCaseCount ?? -1,
    completedAt: manifest.priorOneShotCompletedAt,
  }
  if (
    receipt.status !== 'completed'
    || receipt.heldOutDigest !== lock.digest
    || receipt.heldOutCaseCount !== lock.caseIds.length
  ) {
    throw new Error('The retired classifier one-shot evaluation receipt does not match its lock')
  }
  return { lock, receipt }
}
