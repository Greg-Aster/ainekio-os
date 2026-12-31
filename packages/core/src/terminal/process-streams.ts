/**
 * Allowlisted live process terminal output discovery and SSE streaming for the
 * MetaHuman OS Terminal panel (Node.js server, llama.cpp, Event Bus, voice, tunnels).
 */

import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { ROOT } from '../storage/path-builder.js'
import { sanitizeTerminalText } from './presentation.js'
import {
  TerminalError,
  type TerminalProcessStreamDescriptor,
  type TerminalProcessStreamEvent,
} from './types.js'

const MAX_TAIL_BYTES = 128 * 1024
const MAX_APPEND_CHUNK_BYTES = 64 * 1024
const DEFAULT_LINES = 200
const MIN_LINES = 20
const MAX_LINES = 2000
const HEARTBEAT_INTERVAL_MS = 15_000
const FILE_POLL_INTERVAL_MS = 800

interface CatalogEntry {
  id: string
  label: string
  detail: string
  systemdUnit?: string
  logRelPath?: string
  pidRelPath?: string
  alwaysPresent?: boolean
  selfProcess?: boolean
}

const PROCESS_STREAM_CATALOG: readonly CatalogEntry[] = [
  {
    id: 'node-server',
    label: 'Node.js App',
    detail: 'MetaHuman OS web & graph server (logs/server.log)',
    logRelPath: 'logs/server.log',
    alwaysPresent: true,
    selfProcess: true,
  },
  {
    id: 'llama-cpp',
    label: 'llama.cpp',
    detail: 'Local llama-server router & GPU workers',
    systemdUnit: 'llama-cpp.service',
    logRelPath: 'logs/run/local-models.log',
  },
  {
    id: 'event-bus',
    label: 'Event Bus',
    detail: 'Internal event bus daemon (logs/run/event-bus.log)',
    logRelPath: 'logs/run/event-bus.log',
    pidRelPath: 'logs/run/event-bus.pid',
  },
  {
    id: 'kokoro-tts',
    label: 'Kokoro TTS',
    detail: 'Local speech synthesis server (logs/run/kokoro-server.log)',
    logRelPath: 'logs/run/kokoro-server.log',
    pidRelPath: 'logs/run/kokoro-server.pid',
  },
  {
    id: 'whisper-stt',
    label: 'Whisper STT',
    detail: 'Local speech transcription server (logs/run/whisper-server.log)',
    logRelPath: 'logs/run/whisper-server.log',
    pidRelPath: 'logs/run/whisper-server.pid',
  },
  {
    id: 'web-tunnel',
    label: 'Web Tunnel',
    detail: 'Cloudflare web & body control tunnel',
    systemdUnit: 'ainekio-web-tunnel.service',
  },
  {
    id: 'robot-relay',
    label: 'Robot Relay',
    detail: 'Robot gateway WebSocket relay',
    systemdUnit: 'ainekio-robot-relay.service',
  },
]

const CATALOG_BY_ID = new Map(PROCESS_STREAM_CATALOG.map(entry => [entry.id, entry]))

export function parseProcessTailLines(raw: string | undefined): number {
  if (raw === undefined || !raw.trim()) return DEFAULT_LINES
  if (!/^\d+$/.test(raw.trim())) {
    throw new TerminalError(`lines must be an integer between ${MIN_LINES} and ${MAX_LINES}`, 400)
  }
  const parsed = Number(raw.trim())
  if (!Number.isSafeInteger(parsed) || parsed < MIN_LINES || parsed > MAX_LINES) {
    throw new TerminalError(`lines must be an integer between ${MIN_LINES} and ${MAX_LINES}`, 400)
  }
  return parsed
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function readRunningPidFile(filePath: string): number | undefined {
  try {
    const stat = fs.lstatSync(filePath)
    if (stat.isSymbolicLink() || !stat.isFile()) return undefined
    const raw = fs.readFileSync(filePath, 'utf8').trim()
    if (!raw) return undefined
    let pid: number
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as { pid?: unknown }
      pid = typeof parsed.pid === 'number' ? parsed.pid : Number(parsed.pid)
    } else {
      pid = Number(raw)
    }
    return Number.isInteger(pid) && pid > 0 && isPidAlive(pid) ? pid : undefined
  } catch {
    return undefined
  }
}

function isSafeRegularLogFile(filePath: string): boolean {
  try {
    const stat = fs.lstatSync(filePath)
    return !stat.isSymbolicLink() && stat.isFile()
  } catch {
    return false
  }
}

async function querySystemdUserUnits(units: readonly string[]): Promise<Map<string, boolean>> {
  const result = new Map<string, boolean>()
  if (process.platform !== 'linux' || units.length === 0) return result
  if (process.env.MH_DISABLE_SYSTEMD_PROCESS_STREAMS === '1') return result

  return new Promise(resolve => {
    execFile(
      'systemctl',
      ['--user', 'is-active', ...units],
      { timeout: 1500, encoding: 'utf8' },
      (_error, stdout) => {
        const lines = String(stdout || '')
          .split(/\r?\n/)
          .map(line => line.trim())
          .filter(Boolean)
        for (let i = 0; i < units.length; i++) {
          result.set(units[i], lines[i] === 'active' || lines[i] === 'activating')
        }
        resolve(result)
      },
    )
  })
}

export async function listTerminalProcessStreams(
  rootDir = ROOT,
): Promise<TerminalProcessStreamDescriptor[]> {
  const units = PROCESS_STREAM_CATALOG
    .map(entry => entry.systemdUnit)
    .filter((unit): unit is string => Boolean(unit))
  const unitStates = await querySystemdUserUnits(units)
  const descriptors: TerminalProcessStreamDescriptor[] = []

  for (const entry of PROCESS_STREAM_CATALOG) {
    if (entry.selfProcess) {
      descriptors.push({
        id: entry.id,
        label: entry.label,
        source: 'log',
        status: 'running',
        pid: process.pid,
        detail: entry.detail,
      })
      continue
    }

    if (entry.systemdUnit && unitStates.get(entry.systemdUnit) === true) {
      descriptors.push({
        id: entry.id,
        label: entry.label,
        source: 'systemd',
        status: 'running',
        detail: `${entry.detail} (${entry.systemdUnit})`,
      })
      continue
    }

    if (entry.logRelPath) {
      const logPath = path.join(rootDir, entry.logRelPath)
      const pid = entry.pidRelPath ? readRunningPidFile(path.join(rootDir, entry.pidRelPath)) : undefined
      const hasLog = isSafeRegularLogFile(logPath)
      if (pid !== undefined || (entry.alwaysPresent && hasLog)) {
        descriptors.push({
          id: entry.id,
          label: entry.label,
          source: 'log',
          status: pid !== undefined ? 'running' : 'stopped',
          ...(pid !== undefined ? { pid } : {}),
          detail: entry.detail,
        })
      } else if (entry.id === 'llama-cpp' && hasLog) {
        descriptors.push({
          id: entry.id,
          label: entry.label,
          source: 'log',
          status: 'stopped',
          detail: entry.detail,
        })
      }
    }
  }

  return descriptors
}

function readLogFileTail(filePath: string, maxLines: number): { text: string; offset: number } {
  let fd: number | undefined
  try {
    const lstat = fs.lstatSync(filePath)
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      return { text: '', offset: 0 }
    }
    fd = fs.openSync(filePath, 'r')
    const stat = fs.fstatSync(fd)
    const size = stat.size
    if (size <= 0) return { text: '', offset: 0 }
    const start = Math.max(0, size - MAX_TAIL_BYTES)
    const length = size - start
    const buffer = Buffer.alloc(length)
    const bytesRead = fs.readSync(fd, buffer, 0, length, start)
    let text = sanitizeTerminalText(buffer.subarray(0, bytesRead).toString('utf8'))
    if (start > 0) {
      const firstNewline = text.indexOf('\n')
      if (firstNewline >= 0) text = text.slice(firstNewline + 1)
    }
    const allLines = text.split('\n')
    const clipped = allLines.length > maxLines ? allLines.slice(-maxLines).join('\n') : text
    return { text: clipped, offset: size }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { text: '', offset: 0 }
    }
    throw error
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
  }
}

function readLogFileAppend(filePath: string, fromOffset: number): {
  reset: boolean
  chunk: string
  nextOffset: number
} {
  let fd: number | undefined
  try {
    const lstat = fs.lstatSync(filePath)
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      return { reset: false, chunk: '', nextOffset: fromOffset }
    }
    fd = fs.openSync(filePath, 'r')
    const stat = fs.fstatSync(fd)
    if (stat.size < fromOffset) {
      return { reset: true, chunk: '', nextOffset: 0 }
    }
    if (stat.size === fromOffset) {
      return { reset: false, chunk: '', nextOffset: fromOffset }
    }
    const readLen = Math.min(stat.size - fromOffset, MAX_APPEND_CHUNK_BYTES)
    const buffer = Buffer.alloc(readLen)
    const bytesRead = fs.readSync(fd, buffer, 0, readLen, fromOffset)
    return {
      reset: false,
      chunk: sanitizeTerminalText(buffer.subarray(0, bytesRead).toString('utf8')),
      nextOffset: fromOffset + bytesRead,
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { reset: fromOffset > 0, chunk: '', nextOffset: 0 }
    }
    return { reset: false, chunk: '', nextOffset: fromOffset }
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
  }
}

function encodeSseEvent(event: TerminalProcessStreamEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`
}

export async function resolveProcessStreamTarget(
  id: string,
  rootDir = ROOT,
): Promise<
  | { kind: 'systemd'; entry: CatalogEntry; unit: string; status: 'running' }
  | { kind: 'file'; entry: CatalogEntry; filePath: string; status: 'running' | 'stopped' }
> {
  const entry = CATALOG_BY_ID.get(id)
  if (!entry) {
    throw new TerminalError(`Unknown terminal process stream: ${id}`, 404)
  }

  if (entry.systemdUnit) {
    const states = await querySystemdUserUnits([entry.systemdUnit])
    if (states.get(entry.systemdUnit) === true) {
      return { kind: 'systemd', entry, unit: entry.systemdUnit, status: 'running' }
    }
  }

  if (entry.logRelPath) {
    const filePath = path.join(rootDir, entry.logRelPath)
    const pid = entry.selfProcess
      ? process.pid
      : entry.pidRelPath
        ? readRunningPidFile(path.join(rootDir, entry.pidRelPath))
        : undefined
    return {
      kind: 'file',
      entry,
      filePath,
      status: pid !== undefined ? 'running' : 'stopped',
    }
  }

  throw new TerminalError(`Process "${entry.label}" is not currently running`, 404)
}

export function createTerminalProcessSseStream(options: {
  id: string
  target:
    | { kind: 'systemd'; entry: CatalogEntry; unit: string; status: 'running' }
    | { kind: 'file'; entry: CatalogEntry; filePath: string; status: 'running' | 'stopped' }
  lines: number
  signal?: AbortSignal
  checkAccess: () => string | null
}): AsyncGenerator<string> {
  const { id, target, lines, signal, checkAccess } = options

  if (target.kind === 'file') {
    return (async function* () {
      if (signal?.aborted) return
      const queue: string[] = []
      let wake: (() => void) | undefined
      let done = false
      const notify = () => {
        const fn = wake
        wake = undefined
        fn?.()
      }

      const initial = readLogFileTail(target.filePath, lines)
      let offset = initial.offset
      const initialText = initial.text
        || `[${target.entry.label}] Waiting for output (${path.relative(ROOT, target.filePath) || target.filePath})…\n`
      yield encodeSseEvent({
        type: 'snapshot',
        id,
        status: target.status,
        text: initialText,
      })

      const pollChanges = () => {
        if (done) return
        while (!done) {
          const next = readLogFileAppend(target.filePath, offset)
          if (next.reset) {
            const resetSnap = readLogFileTail(target.filePath, lines)
            offset = resetSnap.offset
            queue.push(encodeSseEvent({
              type: 'snapshot',
              id,
              status: target.status,
              text: resetSnap.text,
            }))
            notify()
            break
          }
          if (!next.chunk && next.nextOffset === offset) break
          offset = next.nextOffset
          if (next.chunk) {
            queue.push(encodeSseEvent({ type: 'append', id, text: next.chunk }))
            notify()
          }
        }
      }

      let watcher: fs.FSWatcher | undefined
      const dirPath = path.dirname(target.filePath)
      const baseName = path.basename(target.filePath)
      try {
        if (fs.existsSync(dirPath)) {
          watcher = fs.watch(dirPath, (_eventType, filename) => {
            if (!filename || filename === baseName) pollChanges()
          })
          watcher.on('error', () => {})
        }
      } catch {
        // Fallback interval below still observes appends if fs.watch is unavailable.
      }

      const pollTimer = setInterval(pollChanges, FILE_POLL_INTERVAL_MS)
      pollTimer.unref?.()
      const heartbeatTimer = setInterval(() => {
        queue.push(': heartbeat\n\n')
        notify()
      }, HEARTBEAT_INTERVAL_MS)
      heartbeatTimer.unref?.()

      const onAbort = () => {
        done = true
        notify()
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      try {
        while (!done && !signal?.aborted) {
          if (queue.length === 0) {
            await new Promise<void>(resolve => { wake = resolve })
          }
          while (queue.length > 0 && !done && !signal?.aborted) {
            const denial = checkAccess()
            if (denial) {
              yield encodeSseEvent({ type: 'error', error: denial })
              return
            }
            yield queue.shift()!
          }
        }
      } finally {
        done = true
        signal?.removeEventListener('abort', onAbort)
        clearInterval(pollTimer)
        clearInterval(heartbeatTimer)
        watcher?.close()
      }
    })()
  }

  // Systemd journald live stream (`journalctl --user -u <unit> -n <lines> -f`)
  return (async function* () {
    if (signal?.aborted) return
    const queue: string[] = []
    let wake: (() => void) | undefined
    let done = false
    let sentSnapshot = false
    const notify = () => {
      const fn = wake
      wake = undefined
      fn?.()
    }

    const child = spawn(
      'journalctl',
      ['--user', '-u', target.unit, '-n', String(lines), '-f', '-o', 'short-iso', '--no-pager'],
      { stdio: ['ignore', 'pipe', 'pipe'] },
    )
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')

    const pushChunk = (raw: string) => {
      const clean = sanitizeTerminalText(raw)
      if (!clean) return
      if (!sentSnapshot) {
        sentSnapshot = true
        queue.push(encodeSseEvent({ type: 'snapshot', id, status: 'running', text: clean }))
      } else {
        queue.push(encodeSseEvent({ type: 'append', id, text: clean }))
      }
      notify()
    }

    child.stdout.on('data', chunk => pushChunk(String(chunk)))
    child.stderr.on('data', chunk => pushChunk(String(chunk)))
    child.once('error', error => {
      queue.push(encodeSseEvent({ type: 'error', error: `Failed to stream ${target.unit}: ${error.message}` }))
      done = true
      notify()
    })
    child.once('close', () => {
      if (!sentSnapshot) {
        sentSnapshot = true
        queue.push(encodeSseEvent({
          type: 'snapshot',
          id,
          status: 'running',
          text: `[${target.entry.label}] Stream ended.\n`,
        }))
      }
      done = true
      notify()
    })

    // Emit an empty snapshot promptly if journald has zero buffered lines yet
    const initialSnapshotTimer = setTimeout(() => {
      if (!sentSnapshot && !done) {
        sentSnapshot = true
        queue.push(encodeSseEvent({
          type: 'snapshot',
          id,
          status: 'running',
          text: `[${target.entry.label}] Attached to ${target.unit} (waiting for new entries)…\n`,
        }))
        notify()
      }
    }, 250)
    initialSnapshotTimer.unref?.()

    const heartbeatTimer = setInterval(() => {
      queue.push(': heartbeat\n\n')
      notify()
    }, HEARTBEAT_INTERVAL_MS)
    heartbeatTimer.unref?.()

    const stopChild = () => {
      done = true
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM')
      }
      notify()
    }
    signal?.addEventListener('abort', stopChild, { once: true })

    try {
      while (!signal?.aborted) {
        if (queue.length === 0) {
          if (done) break
          await new Promise<void>(resolve => { wake = resolve })
        }
        while (queue.length > 0 && !signal?.aborted) {
          const denial = checkAccess()
          if (denial) {
            yield encodeSseEvent({ type: 'error', error: denial })
            return
          }
          yield queue.shift()!
        }
        if (done && queue.length === 0) break
      }
    } finally {
      clearTimeout(initialSnapshotTimer)
      clearInterval(heartbeatTimer)
      signal?.removeEventListener('abort', stopChild)
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGTERM')
      }
    }
  })()
}
