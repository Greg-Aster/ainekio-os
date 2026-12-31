import fs from 'node:fs'
import path from 'node:path'
import { systemPaths } from '../storage/path-builder.js'

export const terminalDirectory = path.join(systemPaths.run, 'terminal')
export const terminalSocket = path.join(terminalDirectory, 'service.sock')
export const terminalServiceToken = path.join(terminalDirectory, 'service.token')
export const terminalReceipts = path.join(terminalDirectory, 'processes')
export const terminalJobs = path.join(terminalDirectory, 'jobs')

export function assertNotSymlink(targetPath: string): fs.Stats | null {
  try {
    const stat = fs.lstatSync(targetPath)
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing to use symlinked terminal path: ${targetPath}`)
    }
    return stat
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

export function ensurePrivateDirectory(dirPath: string): void {
  const existing = assertNotSymlink(dirPath)
  if (existing && !existing.isDirectory()) {
    throw new Error(`Expected terminal directory at ${dirPath}`)
  }
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 })
  const created = assertNotSymlink(dirPath)
  if (!created?.isDirectory()) {
    throw new Error(`Expected terminal directory at ${dirPath}`)
  }
  fs.chmodSync(dirPath, 0o700)
}
