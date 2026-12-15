import readline from 'node:readline'
import { audit } from '@metahuman/core/audit'
import { terminalRequest, terminalCall } from '@metahuman/core/terminal'
import type { TerminalEvent, DiagnosticReceipt } from '@metahuman/core/terminal/types'

const VT_ESCAPE_PATTERN =
  /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[PX^_][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[@-Z\\-_]|\x1b|[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f-\x9f]/g
const SAFE_SGR_PATTERN = /^\x1b\[[0-9;:]*m$/

function sanitizeTerminalOutput(text: string): string {
  return text.replace(VT_ESCAPE_PATTERN, match => (SAFE_SGR_PATTERN.test(match) ? match : ''))
}

function nextFrameBoundary(buffered: string): { index: number; length: number } | null {
  const lf = buffered.indexOf('\n\n')
  const crlf = buffered.indexOf('\r\n\r\n')
  if (lf < 0 && crlf < 0) return null
  if (lf >= 0 && (crlf < 0 || lf < crlf)) return { index: lf, length: 2 }
  return { index: crlf, length: 4 }
}

/** Native terminal display/input only. The Terminal service owns all Codex work. */
export async function terminalView(id: string): Promise<void> {
  if (typeof id !== 'string' || !id.trim()) {
    throw new Error('Cannot attach diagnostic terminal: missing session id')
  }
  const response = await terminalRequest(`/events?id=${encodeURIComponent(id)}`)
  response.setEncoding('utf8')
  if (response.statusCode !== 200) {
    let body = ''
    try {
      for await (const chunk of response) body += chunk
    } finally {
      response.destroy()
    }
    throw new Error(`Cannot attach diagnostic terminal: ${body}`)
  }
  const color = (code: string, text: string) => process.stdout.isTTY ? `\x1b[${code}m${text}\x1b[0m` : text
  const input = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: color('1;32', 'You › ') })
  let closed = false
  let lineOpen = false
  const writeNotice = (text: string) => {
    if (closed) return
    if (lineOpen) {
      process.stdout.write('\n')
      lineOpen = false
    } else if (process.stdout.isTTY) {
      readline.cursorTo(process.stdout, 0)
      readline.clearLine(process.stdout, 0)
    }
    process.stdout.write(text)
    if (!text.endsWith('\n')) {
      process.stdout.write('\n')
    }
    input.prompt(true)
  }
  const writeOutput = (raw: string) => {
    if (closed) return
    const text = sanitizeTerminalOutput(raw)
    if (!text) return
    if (!lineOpen && process.stdout.isTTY) {
      readline.cursorTo(process.stdout, 0)
      readline.clearLine(process.stdout, 0)
    }
    process.stdout.write(text)
    if (text.endsWith('\n')) {
      lineOpen = false
      input.prompt(true)
    } else {
      lineOpen = true
    }
  }
  let closedByOwner = false
  let closure: { cause: string; signal?: string; error?: string; errorCode?: string } | undefined
  const close = (cause: string, signal?: string) => {
    closed = true
    closure ??= { cause, signal }
    response.destroy()
  }
  const inputClosed = () => close('input_closed')
  const interrupted = () => close('signal', 'SIGINT')
  const terminated = () => close('signal', 'SIGTERM')
  const hungUp = () => close('signal', 'SIGHUP')
  let pendingInput: Promise<void> = Promise.resolve()
  input.on('line', line => {
    if (closed) return
    if (!line.trim()) {
      if (!closed && !lineOpen) input.prompt()
      return
    }
    pendingInput = pendingInput.then(async () => {
      if (closed) return
      try {
        const receipt = await terminalCall<DiagnosticReceipt>('/diagnostic-input', { id, message: line })
        writeNotice(`\n${color('1;32', 'Follow-up queued')} ${color('2', receipt.submissionId)}\n`)
      } catch (error) {
        const message = sanitizeTerminalOutput(error instanceof Error ? error.message : String(error))
        writeNotice(`\n${color('1;31', message)}\n`)
      }
    })
  })
  input.once('close', inputClosed)
  input.once('SIGINT', interrupted)
  process.once('SIGINT', interrupted)
  process.once('SIGTERM', terminated)
  process.once('SIGHUP', hungUp)
  let buffered = ''
  let lastStatus = ''
  const rawProvider = process.env.MH_TERMINAL_PROVIDER
  const bannerProvider = rawProvider === 'qwen-code'
    ? 'Qwen Code'
    : rawProvider === 'claude-code'
      ? 'Claude Code'
      : rawProvider === 'gemini'
        ? 'Gemini'
        : 'Codex'
  try {
    writeNotice(`${color('1;36', `Big Brother · ${bannerProvider}`)}\n${color('2', 'Type a follow-up and press Enter. Follow-ups run after the current turn. Closing this window stops this session.')}\n\n`)
    for await (const chunk of response) {
      buffered += chunk
      let boundary: { index: number; length: number } | null
      while ((boundary = nextFrameBoundary(buffered)) !== null) {
        const frame = buffered.slice(0, boundary.index).replace(/\r\n/g, '\n')
        buffered = buffered.slice(boundary.index + boundary.length)
        const dataLines = frame
          .split('\n')
          .filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).replace(/^ /, ''))
        if (dataLines.length === 0) continue
        const event: TerminalEvent = JSON.parse(dataLines.join('\n'))
        if (event.type === 'error') throw new Error(event.error)
        if (event.type === 'state' && !event.state.sessions.some(session => session.id === id)) {
          closed = true
          closedByOwner = true
          closure ??= { cause: 'owner_closed' }
          return
        }
        if (event.type === 'state') {
          const session = event.state.sessions.find(session => session.id === id)!
          const pending = session.diagnostic?.pending ?? 0
          const trustBadge = session.trust?.summary ? ` · ${sanitizeTerminalOutput(session.trust.summary)}` : ''
          const status = `${session.phase === 'completed' ? 'Idle · ready for another message' : session.phase} · ${pending} queued${trustBadge}`
          if (status !== lastStatus) {
            lastStatus = status
            writeNotice(`\n${color(session.phase === 'failed' ? '1;31' : '2', status)}\n`)
          }
        }
        if ((event.type === 'screen' || event.type === 'output') && event.id === id) {
          writeOutput(event.data)
        }
      }
    }
  } catch (error) {
    if (closed && closure) return
    closed = true
    closure ??= { cause: 'viewer_error' }
    closure.error = error instanceof Error ? error.message : String(error)
    closure.errorCode = (error as NodeJS.ErrnoException)?.code
    throw error
  } finally {
    closed = true
    audit({ level: closure?.error || !closure ? 'warn' : 'info', category: 'system',
      event: 'big_brother_terminal_view_closed', actor: 'terminal',
      details: { sessionId: id, viewerPid: process.pid, closedByOwner,
        ...(closure ?? { cause: 'stream_ended' }) } })
    input.off('close', inputClosed)
    input.off('SIGINT', interrupted)
    input.close()
    response.destroy()
    process.off('SIGINT', interrupted)
    process.off('SIGTERM', terminated)
    process.off('SIGHUP', hungUp)
    if (!closedByOwner) {
      try {
        await terminalCall('/close', { id })
      } catch (closeError) {
        if (!closure?.error) {
          console.error('[terminal-view] Failed to close terminal session:', closeError instanceof Error ? closeError.message : String(closeError))
        }
      }
    }
  }
}
