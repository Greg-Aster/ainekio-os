/** Terminal-only presentation. Model results and saved evidence remain plain text. */
import { stripVTControlCharacters } from 'node:util'

const paint = (code: string, text: string) => `\x1b[${code}m${text}\x1b[0m`

export interface FormatProviderDisplayOptions {
  streaming?: boolean
  continuation?: boolean
}

/**
 * Strip untrusted ANSI/VT escape sequences (including full OSC/DCS/APC payloads)
 * and residual C0/C1 control characters (preserving \n and \t, normalizing CRLF to LF,
 * and dropping bare \r).
 */
export function sanitizeTerminalText(text: string): string {
  const withoutStrings = text
    // OSC (7-bit ESC ] or 8-bit 0x9D) terminated by BEL, ST (ESC \), or 8-bit ST (0x9C)
    .replace(/(?:\x1b\]|\x9d)[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/g, '')
    // DCS / SOS / PM / APC string sequences terminated by ST
    .replace(/(?:\x1b[PX^_]|[\x90\x98\x9e\x9f])[^\x1b\x9c]*(?:\x1b\\|\x9c)/g, '')
  return stripVTControlCharacters(withoutStrings)
    .replace(/\r\n/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '')
}

export function terminalHeading(text: string, tone: 'info' | 'success' | 'error' = 'info'): string {
  const safe = sanitizeTerminalText(text).replace(/\n/g, '\r\n')
  return `\r\n${paint(tone === 'error' ? '1;31' : tone === 'success' ? '1;32' : '1;36', safe)}\r\n`
}

function inline(text: string): string {
  return text.replace(/`([^`]+)`|\*\*([^*]+)\*\*|\[([^\]]+)\]\(([^)]+)\)/g,
    (_match, code, bold, label, target) => code !== undefined ? paint('36', code)
      : bold !== undefined ? paint('1', bold) : `${paint('4;36', label)} ${paint('2', `(${target})`)}`)
}

function markdown(text: string): string {
  let fence: string | undefined
  return text.split('\n').map(line => {
    const marker = line.match(/^\s*(`{3,}|~{3,})(.*)$/)
    if (marker && (!fence || marker[1][0] === fence[0] && marker[1].length >= fence.length)) {
      fence = fence ? undefined : marker[1]
      return paint('2', line)
    }
    if (fence) return paint(line.startsWith('+') ? '32' : line.startsWith('-') ? '31' : '36', line)
    const heading = line.match(/^#{1,6}\s+(.+)$/)
    return heading ? paint('1;36', heading[1]) : inline(line)
  }).join('\r\n')
}

export function formatProviderDisplay(
  provider: string,
  lines: string[],
  options?: FormatProviderDisplayOptions,
): string {
  const safeProvider = sanitizeTerminalText(provider).replace(/\n/g, ' ')

  if (options?.streaming) {
    let continuation = Boolean(options.continuation)
    return lines.map(raw => {
      const text = sanitizeTerminalText(raw)
      if (!text) return ''
      if (text.startsWith('💭 ')) {
        const content = text.slice(3).replace(/\n/g, '\r\n')
        if (continuation) return content
        continuation = true
        return `\r\n${paint('1;35', 'Reasoning')}\r\n${content}`
      }
      const content = text.replace(/\n/g, '\r\n')
      if (continuation) return content
      continuation = true
      return `\r\n${paint('1;36', safeProvider)}\r\n${content}`
    }).join('')
  }

  return lines.map(raw => {
    const text = sanitizeTerminalText(raw)
    const [first, ...rest] = text.split('\n')
    const body = rest.length ? `${rest.join('\r\n')}\r\n` : ''
    if (first.startsWith('$ ') || first.startsWith('🔧 ')) {
      return `\r\n${paint('1;33', first)}\r\n${body}`
    }
    if (first.startsWith('💭 ')) {
      return `\r\n${paint('1;35', 'Reasoning')}\r\n${markdown(text.slice(3))}\r\n`
    }
    if (first.startsWith('❌ ')) return terminalHeading(text, 'error')
    if (/^\[(Codex|Claude|Gemini|Gemini ACP|Qwen)\]/.test(first)) {
      return `\r\n${paint(/Completed/.test(first) ? '1;32' : '2', first)}\r\n${body}`
    }
    if (first.startsWith('↳ ')) return `${paint('2', first)}\r\n${body}`
    return `\r\n${paint('1;36', safeProvider)}\r\n${markdown(text)}\r\n`
  }).join('')
}
