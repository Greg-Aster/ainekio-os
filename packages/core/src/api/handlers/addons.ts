/**
 * Optional voice runtime catalog and lifecycle.
 *
 * The catalog is maintained source. Installation state is derived from the
 * runtime filesystem and is never written back into the repository.
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawn, type ChildProcess } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'
import type { UnifiedRequest, UnifiedResponse } from '../types.js'
import { successResponse, streamResponse } from '../types.js'
import { systemPaths } from '../../storage/paths.js'
import { isKokoroRuntimeInstalled, stopVoiceService } from '../../tts/voice-service-manager.js'

type AddonId = 'kokoro'
type AddonOperationState = 'installing' | 'uninstalling'

interface AddonCatalogEntry {
  name: string
  description: string
  category: string
  size: string
  requirements: Record<string, string>
  dependencies?: {
    system?: string[]
  }
  note?: string
}

interface AddonCatalog {
  addons: Record<AddonId, AddonCatalogEntry>
  categories: Record<string, { name: string; description: string }>
}

export interface AddonInstaller {
  scriptPath: string
  args: string[]
}

export interface AddonHandlerDependencies {
  getInstaller?: (id: AddonId) => AddonInstaller
  stopVoiceService?: typeof stopVoiceService
  killGraceMs?: number
}

const DEFAULT_KILL_GRACE_MS = 2000
const activeAddonOperations = new Map<AddonId, AddonOperationState>()

function requireOwner(req: UnifiedRequest): UnifiedResponse | null {
  if (!req?.user?.isAuthenticated) {
    return { status: 401, error: 'Authentication required' }
  }
  if (req.user.role !== 'owner') {
    return { status: 403, error: 'Owner role required' }
  }
  return null
}

function loadCatalog(): AddonCatalog {
  const configPath = path.join(systemPaths.etc, 'addons.json')
  if (!fs.existsSync(configPath)) {
    throw new Error(`Add-on catalog not found at ${configPath}`)
  }

  return JSON.parse(fs.readFileSync(configPath, 'utf-8')) as AddonCatalog
}

function isAddonId(value: string): value is AddonId {
  return value === 'kokoro'
}

export function isAddonInstalled(id: string): boolean {
  if (id !== 'kokoro') {
    return false
  }
  const addonDir = path.join(systemPaths.root, 'external', 'kokoro')
  return fs.existsSync(path.join(addonDir, 'venv', '.installed-ok'))
    && isKokoroRuntimeInstalled()
}

function getDefaultInstaller(): AddonInstaller {
  return {
    scriptPath: path.join(systemPaths.root, 'bin', 'install-kokoro.sh'),
    args: ['--yes'],
  }
}

export async function handleGetAddons(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireOwner(req)
  if (authError) return authError

  try {
    const catalog = loadCatalog()
    const addons = Object.fromEntries(
      Object.entries(catalog.addons).map(([id, addon]) => [
        id,
        { ...addon, id, installed: isAddonInstalled(id) },
      ]),
    )

    return successResponse({ addons, categories: catalog.categories })
  } catch (error) {
    console.error('[addons-handler] Failed to load catalog:', error)
    return { status: 500, error: 'Failed to load addon catalog' }
  }
}

function event(name: string, data: unknown): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
}

function signalProcessGroup(proc: ChildProcess, detached: boolean, signal: NodeJS.Signals): boolean {
  if (!proc.pid) return false
  try {
    process.kill(detached ? -proc.pid : proc.pid, signal)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ESRCH') {
      return false
    }
    if (detached) {
      try {
        process.kill(proc.pid, signal)
        return true
      } catch {
        return false
      }
    }
    return false
  }
}

async function* streamInstaller(
  req: UnifiedRequest,
  addonId: AddonId,
  installer: AddonInstaller,
  killGraceMs: number,
  onGeneratorStarted: () => void,
): AsyncGenerator<string> {
  onGeneratorStarted()

  const detached = process.platform !== 'win32'
  let proc: ChildProcess | null = null
  let processExited = true
  let exited: Promise<void> = Promise.resolve()
  let onAbort: (() => void) | null = null
  let sigtermSentAt: number | null = null

  try {
    if (req.signal?.aborted) {
      return
    }

    yield event('start', { addonId, message: 'Installation started' })

    if (req.signal?.aborted) {
      return
    }

    proc = spawn('bash', [installer.scriptPath, ...installer.args], {
      cwd: systemPaths.root,
      stdio: 'pipe',
      detached,
    })
    processExited = false

    let resolveExit!: () => void
    exited = new Promise<void>((resolve) => {
      resolveExit = resolve
    })
    const markExited = (): void => {
      if (processExited) return
      processExited = true
      resolveExit()
    }

    const queue: string[] = []
    let done = false
    let aborted = false
    let wake: (() => void) | null = null

    const push = (chunk: string): void => {
      queue.push(chunk)
      wake?.()
      wake = null
    }
    const finish = (): void => {
      done = true
      wake?.()
      wake = null
    }

    const createLinePusher = (level: 'info' | 'error') => {
      const decoder = new StringDecoder('utf8')
      let remainder = ''

      return {
        write(data: Buffer): void {
          remainder += decoder.write(data)
          const lines = remainder.split(/\r?\n/)
          remainder = lines.pop() ?? ''
          for (const line of lines) {
            if (line.trim()) {
              push(event('log', { level, message: line }))
            }
          }
        },
        flush(): void {
          remainder += decoder.end()
          if (remainder.trim()) {
            push(event('log', { level, message: remainder }))
          }
          remainder = ''
        },
      }
    }

    const stdoutLines = createLinePusher('info')
    const stderrLines = createLinePusher('error')

    onAbort = () => {
      aborted = true
      if (proc && !processExited && sigtermSentAt === null) {
        sigtermSentAt = Date.now()
        signalProcessGroup(proc, detached, 'SIGTERM')
      }
      finish()
    }
    req.signal?.addEventListener('abort', onAbort, { once: true })

    proc.stdout?.on('data', (data: Buffer) => stdoutLines.write(data))
    proc.stderr?.on('data', (data: Buffer) => stderrLines.write(data))
    proc.on('close', (code) => {
      stdoutLines.flush()
      stderrLines.flush()
      markExited()
      if (!aborted) {
        if (code === 0 && isAddonInstalled(addonId)) {
          push(event('complete', { success: true, message: 'Installation completed successfully' }))
        } else {
          push(event('complete', {
            success: false,
            error: code === 0
              ? 'Installer exited successfully, but the runtime did not pass its installation check'
              : `Installation failed with exit code ${code}`,
          }))
        }
      }
      finish()
    })
    proc.on('error', (error) => {
      console.error('[addons-handler] Installer process error:', error)
      markExited()
      if (!aborted) {
        push(event('error', { message: 'Failed to run addon installer' }))
      }
      finish()
    })

    if (req.signal?.aborted) {
      onAbort()
    }

    while (!aborted && (!done || queue.length > 0)) {
      if (queue.length > 0) {
        yield queue.shift()!
        continue
      }
      await new Promise<void>((resolve) => {
        wake = resolve
      })
    }
  } finally {
    if (onAbort) {
      req.signal?.removeEventListener('abort', onAbort)
    }

    if (proc && !processExited) {
      let signaled = sigtermSentAt !== null
      if (!signaled) {
        sigtermSentAt = Date.now()
        signaled = signalProcessGroup(proc, detached, 'SIGTERM')
      }
      if (signaled) {
        const remainingGrace = Math.max(0, killGraceMs - (Date.now() - (sigtermSentAt ?? Date.now())))
        let killTimer: ReturnType<typeof setTimeout> | undefined
        const graceWait = new Promise<void>((resolve) => {
          killTimer = setTimeout(() => {
            if (proc && !processExited) {
              signalProcessGroup(proc, detached, 'SIGKILL')
            }
            resolve()
          }, remainingGrace)
          killTimer.unref()
        })
        await Promise.race([exited, graceWait])
        if (killTimer) clearTimeout(killTimer)
        if (!processExited) {
          let fallbackTimer: ReturnType<typeof setTimeout> | undefined
          const fallbackWait = new Promise<void>((resolve) => {
            fallbackTimer = setTimeout(resolve, 2000)
            fallbackTimer.unref()
          })
          await Promise.race([exited, fallbackWait])
          if (fallbackTimer) clearTimeout(fallbackTimer)
        }
      } else {
        let exitWaitTimer: ReturnType<typeof setTimeout> | undefined
        const exitWait = new Promise<void>((resolve) => {
          exitWaitTimer = setTimeout(resolve, 200)
          exitWaitTimer.unref()
        })
        await Promise.race([exited, exitWait])
        if (exitWaitTimer) clearTimeout(exitWaitTimer)
      }
    }

    activeAddonOperations.delete(addonId)
  }
}

export async function handleInstallAddonStream(
  req: UnifiedRequest,
  deps?: AddonHandlerDependencies,
): Promise<UnifiedResponse> {
  const authError = requireOwner(req)
  if (authError) return authError

  const addonId = (req.body as { addonId?: string } | undefined)?.addonId
  if (!addonId || !isAddonId(addonId)) {
    return { status: 400, error: 'A supported addonId is required' }
  }

  if (req.signal?.aborted) {
    return { status: 499, error: 'Installation cancelled' }
  }

  const activeState = activeAddonOperations.get(addonId)
  if (activeState) {
    return { status: 409, error: `${addonId} is already ${activeState}` }
  }

  const installer = deps?.getInstaller ? deps.getInstaller(addonId) : getDefaultInstaller()
  if (!fs.existsSync(installer.scriptPath)) {
    return { status: 500, error: `Installer not found: ${path.basename(installer.scriptPath)}` }
  }
  if (isAddonInstalled(addonId)) {
    return { status: 409, error: `${addonId} is already installed` }
  }

  activeAddonOperations.set(addonId, 'installing')
  let started = false
  const onEarlyAbort = () => {
    if (!started) {
      activeAddonOperations.delete(addonId)
    }
  }
  req.signal?.addEventListener('abort', onEarlyAbort, { once: true })

  const killGraceMs = deps?.killGraceMs ?? DEFAULT_KILL_GRACE_MS
  return streamResponse(
    streamInstaller(req, addonId, installer, killGraceMs, () => {
      started = true
      req.signal?.removeEventListener('abort', onEarlyAbort)
    }),
  )
}

async function uninstallAddon(
  stopService: typeof stopVoiceService,
): Promise<{ ok: true; message: string } | { ok: false; status: 409 | 500; error: string }> {
  const stopResult = await stopService('kokoro')
  if (!stopResult.success) {
    return {
      ok: false,
      status: 409,
      error: stopResult.message || 'Failed to stop kokoro service before uninstalling',
    }
  }

  const kokoroDir = path.join(systemPaths.root, 'external', 'kokoro')
  fs.rmSync(path.join(kokoroDir, 'venv'), { recursive: true, force: true })
  fs.rmSync(path.join(kokoroDir, '__pycache__'), { recursive: true, force: true })
  return {
    ok: true,
    message: 'Kokoro runtime uninstalled successfully; maintained integration source was preserved',
  }
}

export async function handleUninstallAddon(
  req: UnifiedRequest,
  deps?: AddonHandlerDependencies,
): Promise<UnifiedResponse> {
  const authError = requireOwner(req)
  if (authError) return authError

  const addonId = (req.body as { addonId?: string } | undefined)?.addonId
  if (!addonId || !isAddonId(addonId)) {
    return { status: 400, error: 'A supported addonId is required' }
  }

  const activeState = activeAddonOperations.get(addonId)
  if (activeState) {
    return { status: 409, error: `${addonId} is already ${activeState}` }
  }

  activeAddonOperations.set(addonId, 'uninstalling')
  try {
    if (!isAddonInstalled(addonId)) {
      return successResponse({ success: true, message: `${addonId} is already uninstalled` })
    }
    const result = await uninstallAddon(deps?.stopVoiceService ?? stopVoiceService)
    if (!result.ok) {
      return { status: result.status, error: result.error }
    }
    return successResponse({ success: true, message: result.message })
  } catch (error) {
    console.error('[addons-handler] Uninstall failed:', error)
    return { status: 500, error: 'Failed to uninstall addon' }
  } finally {
    activeAddonOperations.delete(addonId)
  }
}
