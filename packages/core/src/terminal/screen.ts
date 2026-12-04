import { createRequire } from 'node:module'

// The service runs through both ESM and tsx's CommonJS entrypoint. Load the
// packages' Node exports consistently in both launch paths.
const require = createRequire(import.meta.url)
const { Terminal } = require('@xterm/headless') as typeof import('@xterm/headless')
const { SerializeAddon } = require('@xterm/addon-serialize') as typeof import('@xterm/addon-serialize')

/** A bounded, parsed screen. Slow viewers reconnect to a snapshot, never an output log. */
export class TerminalScreen {
  private terminal: InstanceType<typeof Terminal>
  private serializer = new SerializeAddon()
  private pending: Promise<void> = Promise.resolve()
  private inFlight = new Set<() => void>()
  private disposed = false
  private lastSnapshot = ''
  private lastText = ''

  constructor(cols: number, rows: number) {
    this.terminal = new Terminal({ cols, rows, scrollback: 2000, allowProposedApi: true })
    this.terminal.loadAddon(this.serializer)
  }

  private readText(): string {
    const buffer = this.terminal.buffer.active
    const lines: string[] = []
    for (let index = 0; index < buffer.length; index++) {
      const line = buffer.getLine(index)
      if (!line) continue
      if (line.isWrapped && lines.length) lines[lines.length - 1] += line.translateToString(true)
      else lines.push(line.translateToString(true))
    }
    return lines.join('\n').trimEnd()
  }

  write(data: string): Promise<void> {
    if (this.disposed) return Promise.resolve()
    const run = this.pending.then(() => {
      if (this.disposed) return
      return new Promise<void>((resolve, reject) => {
        const finish = () => {
          this.inFlight.delete(finish)
          resolve()
        }
        this.inFlight.add(finish)
        try {
          this.terminal.write(data, finish)
        } catch (error) {
          this.inFlight.delete(finish)
          reject(error)
        }
      })
    })
    // Isolate errors so one failed write never permanently poisons subsequent writes.
    this.pending = run.catch(() => {})
    return run
  }

  async snapshot(): Promise<string> {
    await this.pending
    if (this.disposed) return this.lastSnapshot
    this.lastSnapshot = this.serializer.serialize()
    return this.lastSnapshot
  }

  async text(): Promise<string> {
    await this.pending
    if (this.disposed) return this.lastText
    this.lastText = this.readText()
    return this.lastText
  }

  dispose(): void {
    if (this.disposed) return
    try {
      this.lastSnapshot = this.serializer.serialize()
      this.lastText = this.readText()
    } catch {
      // Retain previously captured state if the terminal buffer is already unusable.
    }
    this.disposed = true
    for (const finish of [...this.inFlight]) finish()
    this.inFlight.clear()
    this.terminal.dispose()
  }
}
