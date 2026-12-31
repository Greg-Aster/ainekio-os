/**
 * Ollama GGUF candidate packaging support.
 *
 * Packages a verified merged GGUF candidate into a normal Ollama model so it
 * can be inspected and reviewed through the standard Ollama serving path.
 */

import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { assertResolvedRemoteHostSafe, type RemoteHostLookup } from '../security/network-url-guard.js'
import { storageClient } from '../storage/storage-client.js'

const execFileAsync = promisify(execFile)
const OLLAMA_CANDIDATE_MODEL_PATTERN = /^[a-z0-9][a-z0-9._:/-]{0,119}$/
const DISALLOWED_MODELFILE_PATH_CHARS = /[\x00-\x1f\x7f"'\\]/

export interface CreateOllamaGgufModelOptions {
  signal?: AbortSignal
  username?: string
  lookup?: RemoteHostLookup
}

function isValidCandidateModelName(modelName: string): boolean {
  if (typeof modelName !== 'string' || !modelName) return false
  if (modelName !== modelName.trim()) return false
  if (modelName.includes('..') || modelName.startsWith('-') || modelName.endsWith('-') || modelName.endsWith('/') || modelName.endsWith('.')) {
    return false
  }
  return OLLAMA_CANDIDATE_MODEL_PATTERN.test(modelName)
}

function assertSafeModelfilePath(filePath: string, label: string): void {
  if (typeof filePath !== 'string' || !filePath.trim() || DISALLOWED_MODELFILE_PATH_CHARS.test(filePath)) {
    throw new Error(`Invalid ${label}`)
  }
}

function assertRealPathWithin(targetPath: string, rootPath: string, label: string): string {
  const realRoot = fs.realpathSync(rootPath)
  const resolved = fs.realpathSync(targetPath)
  if (resolved !== realRoot && !resolved.startsWith(realRoot + path.sep)) {
    throw new Error(`${label} escapes allowed directory`)
  }
  return resolved
}

function isAbortError(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true
  if (error instanceof Error) {
    return error.name === 'AbortError' || (error as NodeJS.ErrnoException).code === 'ABORT_ERR'
  }
  return false
}

export async function createOllamaGgufModel(
  modelName: string,
  ggufPath: string,
  endpoint: string,
  allowedRoot?: string,
  options: CreateOllamaGgufModelOptions = {},
): Promise<void> {
  options.signal?.throwIfAborted()

  if (options.username !== undefined) {
    const status = storageClient.status(options.username)
    if (!status.available) {
      throw new Error(status.error || 'Profile storage is locked or unavailable')
    }
    const profileRoot = storageClient.resolveProfileRoot(options.username)
    if (!profileRoot.success || profileRoot.usingFallback) {
      throw new Error(profileRoot.error || 'Profile storage is unavailable')
    }
  }

  if (!isValidCandidateModelName(modelName)) {
    throw new Error('Invalid candidate model name')
  }
  assertSafeModelfilePath(ggufPath, 'GGUF candidate path')

  const containmentRoot = allowedRoot ?? path.dirname(path.resolve(ggufPath))
  const realGgufPath = assertRealPathWithin(ggufPath, containmentRoot, 'GGUF candidate path')
  assertSafeModelfilePath(realGgufPath, 'GGUF candidate path')
  if (!fs.statSync(realGgufPath).isFile()) {
    throw new Error('GGUF candidate is missing')
  }

  const safeEndpoint = await assertResolvedRemoteHostSafe(endpoint, options.lookup, {
    allowPath: false,
    label: 'Ollama endpoint',
  })
  options.signal?.throwIfAborted()

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-ollama-import-'))
  try {
    fs.chmodSync(tempDir, 0o700)
    const modelfilePath = path.join(tempDir, 'Modelfile')
    fs.writeFileSync(modelfilePath, `FROM ${JSON.stringify(realGgufPath)}\n`, { mode: 0o600 })
    await execFileAsync('ollama', ['create', modelName, '-f', modelfilePath], {
      env: { ...process.env, OLLAMA_HOST: safeEndpoint },
      signal: options.signal,
      maxBuffer: 10 * 1024 * 1024,
    })
  } catch (error) {
    if (isAbortError(error, options.signal)) {
      throw options.signal?.reason ?? error
    }
    const failure = error as Error & { stderr?: string }
    throw new Error('Ollama import failed: ' + (failure.stderr?.trim() || failure.message))
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true })
  }
}
