import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { assertNotSymlink, ensurePrivateDirectory } from './paths.js'

interface Identity { pid: number; session: number; started: string; state: string }
interface Receipt extends Identity { boot: string }
function bootIdentity(): string { return fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() }
function identity(pid: number): Identity | null {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const closeParen = stat.lastIndexOf(')')
    if (closeParen === -1) return null
    const fields = stat.slice(closeParen + 2).split(' ')
    if (fields.length < 20) return null
    return { pid, state: fields[0], session: Number(fields[3]), started: fields[19] }
  } catch (error) {
    if (['ENOENT', 'ESRCH', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code || '')) return null
    throw error
  }
}

function isValidReceipt(value: unknown): value is Receipt {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const owner = value as Partial<Receipt>
  return Number.isInteger(owner.pid)
    && (owner.pid as number) >= 2
    && owner.session === owner.pid
    && typeof owner.started === 'string'
    && /^\d+$/.test(owner.started)
    && typeof owner.boot === 'string'
    && owner.boot.length > 0
}

function quarantineCorruptReceipt(directory: string, file: string, receipt: string, reason: string): void {
  const quarantineDir = path.join(path.dirname(directory), 'quarantined-receipts')
  ensurePrivateDirectory(quarantineDir)
  const target = path.join(quarantineDir, `${file}.${Date.now()}.${randomBytes(4).toString('hex')}.corrupt`)
  try {
    fs.renameSync(receipt, target)
    try { fs.chmodSync(target, 0o600) } catch {}
    console.warn(`[terminal] Quarantined corrupt process receipt ${file} to ${target}: ${reason}`)
  } catch (moveError) {
    console.warn(`[terminal] Failed to quarantine corrupt process receipt ${file}: ${reason} (${moveError instanceof Error ? moveError.message : String(moveError)})`)
    fs.rmSync(receipt, { force: true })
  }
}

/** Linux session identity includes foreground/background job-control groups. */
export class TerminalProcess {
  private stopping?: Promise<void>
  private constructor(private owner: Receipt, private receipt: string) {}

  static record(pid: number, directory: string): TerminalProcess {
    ensurePrivateDirectory(directory)
    const processIdentity = identity(pid)
    if (!processIdentity) throw new Error('Terminal child exited before ownership could be recorded')
    // forkpty can return before the child finishes setsid(). Record the exact
    // child identity now and its eventual session ID, never the parent's session.
    const owner: Receipt = { ...processIdentity, session: pid, boot: bootIdentity() }
    const receipt = path.join(directory, `${pid}.json`)
    const tempReceipt = path.join(directory, `.${pid}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`)
    try {
      const existing = assertNotSymlink(receipt)
      if (existing) {
        const error = new Error(`Terminal process receipt already exists: ${receipt}`) as NodeJS.ErrnoException
        error.code = 'EEXIST'
        throw error
      }
      fs.writeFileSync(tempReceipt, JSON.stringify(owner), { flag: 'wx', mode: 0o600 })
      fs.chmodSync(tempReceipt, 0o600)
      fs.renameSync(tempReceipt, receipt)
    } catch (error) {
      try { fs.unlinkSync(tempReceipt) } catch {}
      try { process.kill(processIdentity.session === pid ? -pid : pid, 'SIGKILL') } catch {}
      throw error
    }
    return new TerminalProcess(owner, receipt)
  }

  static async recover(directory: string): Promise<void> {
    ensurePrivateDirectory(directory)
    for (const file of fs.readdirSync(directory)) {
      const entryPath = path.join(directory, file)
      if (file.startsWith('.') && file.endsWith('.tmp')) {
        assertNotSymlink(entryPath)
        fs.rmSync(entryPath, { force: true })
        continue
      }
      if (!/^\d+\.json$/.test(file)) continue
      assertNotSymlink(entryPath)
      let parsed: unknown
      try {
        parsed = JSON.parse(fs.readFileSync(entryPath, 'utf8'))
      } catch (error) {
        quarantineCorruptReceipt(directory, file, entryPath, error instanceof Error ? error.message : String(error))
        continue
      }
      if (!isValidReceipt(parsed)) {
        quarantineCorruptReceipt(directory, file, entryPath, 'invalid terminal process receipt schema')
        continue
      }
      await new TerminalProcess(parsed, entryPath).stop()
    }
  }

  private members(): Identity[] {
    if (this.owner.boot !== bootIdentity()) return []
    const leader = identity(this.owner.pid)
    if (leader && leader.started !== this.owner.started) {
      // PID reuse proves the old session has gone; never signal its replacement.
      return []
    }
    if (leader && leader.session !== this.owner.pid && leader.state !== 'Z') return [leader]
    return fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))
      .map(name => identity(Number(name)))
      .filter((item): item is Identity => !!item && item.session === this.owner.pid && item.state !== 'Z')
  }

  stop(): Promise<void> {
    if (!this.stopping) this.stopping = this.terminate().finally(() => { this.stopping = undefined })
    return this.stopping
  }

  private async terminate(): Promise<void> {
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      const deadline = Date.now() + 1500
      const signaled = new Set<string>()
      let pollDelayMs = 50
      // Recheck membership while shutting down: children can fork during SIGTERM.
      do {
        const members = this.members()
        if (!members.length) {
          fs.rmSync(this.receipt, { force: true })
          return
        }
        for (const member of members) {
          const key = `${member.pid}:${member.started}`
          if (signaled.has(key)) continue
          if (identity(member.pid)?.started !== member.started) continue
          try {
            process.kill(member.pid, signal)
            signaled.add(key)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
          }
        }
        const remaining = deadline - Date.now()
        if (remaining <= 0) break
        await delay(Math.min(pollDelayMs, remaining))
        pollDelayMs = Math.min(100, pollDelayMs + 25)
      } while (Date.now() < deadline)
    }
    if (this.members().length) throw new Error(`Terminal process session ${this.owner.pid} did not stop`)
    fs.rmSync(this.receipt, { force: true })
  }
}
