import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import { setTimeout as delay } from 'node:timers/promises'
import { ROOT } from '../../path-builder.js'
import { TerminalProcess } from '../process.js'
import { terminalJobs } from '../paths.js'
import { formatProviderDisplay, sanitizeTerminalText, terminalHeading } from '../presentation.js'
import type { TerminalProvider } from '../types.js'
import { runCodexModelTurn } from './codex-app-server.js'
import {
  buildBigBrotherCLIInvocation,
  buildSanitizedChildEnv,
  parseBigBrotherTerminalEvent,
  prepareIsolatedGeminiHome,
  providerLabel,
  type BigBrotherSessionResult,
  type ParsedBigBrotherEvent,
  type TerminalProviderOptions,
} from './cli.js'

const MAX_RESULT = 4 * 1024 * 1024
const GRANDCHILD_STDIO_IDLE_GRACE_MS = 200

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
  let finalText = ''
  let stderr = ''
  let failure: string | undefined
  let eventError: string | undefined
  let stdinError: Error | undefined
  let timer: NodeJS.Timeout | undefined
  let cancellation: Promise<void> | undefined
  let modelTurnCompleted = false
  const cleanup = async () => {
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

    const readOnly = options.toolAccess === 'read-only' || options.diagnostic?.access === 'read-only'
    let isolatedHome: string | undefined
    if (provider === 'gemini' && !options.diagnostic && !options.session) {
      isolatedHome = prepareIsolatedGeminiHome(invocation.tempDir, {
        allowNonWorkspaceAccess: !readOnly,
      }).isolatedHome
    }
    const childEnv = buildSanitizedChildEnv(provider, isolatedHome)

    const child = spawn(invocation.command, invocation.args, {
      cwd: invocation.cwd || options.workingDirectory || ROOT,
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
    const displayEvent = async (parsed: ParsedBigBrotherEvent) => {
      if (!parsed.displayLines.length) return
      if (parsed.isDelta) {
        let out = ''
        for (const line of parsed.displayLines) {
          const kind: 'text' | 'thought' = line.startsWith('💭 ') ? 'thought' : 'text'
          const continuation = activeStreamKind === kind
          if (activeStreamKind && !continuation) out += '\r\n'
          activeStreamKind = kind
          out += formatProviderDisplay(label, [line], { streaming: true, continuation })
        }
        if (out) await display(out)
        return
      }
      const prefix = activeStreamKind ? '\r\n' : ''
      activeStreamKind = null
      await display(prefix + formatProviderDisplay(label, parsed.displayLines))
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
