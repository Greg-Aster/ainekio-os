import fs from 'node:fs'
import { acquireLock } from '../system/locks.js'
import { TerminalProcess } from './process.js'
import {
  assertNotSymlink,
  ensurePrivateDirectory,
  terminalDirectory,
  terminalJobs,
  terminalReceipts,
  terminalServiceToken,
  terminalSocket,
} from './paths.js'

function removeIfNotSymlink(targetPath: string, recursive = false): void {
  const stat = assertNotSymlink(targetPath)
  if (!stat) return
  fs.rmSync(targetPath, { recursive, force: true })
}

/** Called only with the Terminal service lock held. Never replays shell commands. */
export async function recoverTerminalProcesses(): Promise<void> {
  ensurePrivateDirectory(terminalDirectory)
  await TerminalProcess.recover(terminalReceipts)
  removeIfNotSymlink(terminalJobs, true)
}

export async function stopOfflineTerminal(): Promise<void> {
  const lock = acquireLock('agent-terminal', { exitOnSignal: false })
  try {
    await recoverTerminalProcesses()
    removeIfNotSymlink(terminalSocket)
    removeIfNotSymlink(terminalServiceToken)
  } finally { lock.release() }
}
