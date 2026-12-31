/**
 * Storage Router Client
 *
 * Centralized storage API for profile file I/O. Routes reads/writes to the
 * correct profile location based on user context, storage configuration, and
 * file category.
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { audit } from '../system/audit.js'
import { getUserContext } from './context.js'
import {
  decrypt,
  encrypt,
  ENCRYPTED_EXTENSION,
  getCachedKey,
  isProfileUnlocked,
} from '../security/encryption.js'
import {
  getDefaultProfilePath,
  resolveProfileRoot as pathBuilderResolveProfileRoot,
  systemPaths,
} from './path-builder.js'
import { getProfileStorageConfig, getUsersMutationEpoch, listUsers, type ProfileStorageConfig } from '../auth/users.js'
import { assertProfileMemoryAvailable } from '../system/locks.js'

/**
 * File categories supported by the storage router
 */
export type FileCategory =
  | 'memory'
  | 'voice'
  | 'config'
  | 'output'
  | 'training'
  | 'cache'
  | 'state'

export type MemorySubcategory = 'episodic' | 'semantic' | 'procedural' | 'tasks' | 'inbox' | 'agency'
export type ConfigSubcategory = 'persona' | 'etc' | 'sessions' | 'desires'
export type VoiceSubcategory = 'inbox' | 'transcripts' | 'archive' | 'training-data' | 'models' | 'cache'
export type TrainingSubcategory = 'datasets' | 'adapters' | 'runs' | 'models'
export type OutputSubcategory = 'fine-tuned-models' | 'drafts' | 'artifacts' | 'cache'
export type StateSubcategory = 'agency' | 'curiosity' | 'sessions'

/**
 * Storage request for routing
 */
export interface StorageRequest {
  username?: string
  category: FileCategory
  subcategory?: string
  relativePath?: string
}

/**
 * Storage response with resolved path
 */
export interface StorageResponse {
  success: boolean
  path?: string
  profileRoot?: string
  storageType?: ProfileStorageConfig['type']
  usingFallback?: boolean
  error?: string
}

/**
 * Write request
 */
export interface WriteRequest extends StorageRequest {
  data: Buffer | string
  encoding?: BufferEncoding
  /** Optional POSIX file mode (e.g. 0o600) applied to the temp file before atomic rename. */
  mode?: number
}

/**
 * Read request
 */
export interface ReadRequest extends StorageRequest {
  encoding?: BufferEncoding
  /** Optional byte limit enforced against fstat(fd) before reading file content into memory. */
  maxBytes?: number
}

/**
 * Write result
 */
export interface WriteResult {
  success: boolean
  path?: string
  bytesWritten?: number
  error?: string
}

/**
 * Read result
 */
export interface ReadResult {
  success: boolean
  data?: Buffer | string
  path?: string
  mtimeMs?: number
  error?: string
}

const DEFAULT_FILE_MODE = 0o600
const DEFAULT_DIR_MODE = 0o700

function resolveCanonicalRoot(profileRoot: string): string {
  const resolvedRoot = path.resolve(profileRoot)
  if (fs.existsSync(resolvedRoot)) {
    return fs.realpathSync(resolvedRoot)
  }
  const suffix: string[] = []
  let cursor = resolvedRoot
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor)
    if (parent === cursor) return resolvedRoot
    suffix.unshift(path.basename(cursor))
    cursor = parent
  }
  return path.join(fs.realpathSync(cursor), ...suffix)
}

function assertPathContained(
  targetPath: string,
  profileRoot: string,
): { ok: true; realRoot: string } | { ok: false; error: string } {
  if (targetPath.includes('\0') || profileRoot.includes('\0')) {
    return { ok: false, error: 'Invalid storage path: null byte is not allowed' }
  }
  const normalizedRoot = path.resolve(profileRoot)
  const normalizedTarget = path.resolve(targetPath)
  if (!isPathWithin(normalizedTarget, normalizedRoot)) {
    return { ok: false, error: 'Invalid storage path: escapes profile root' }
  }
  const realRoot = resolveCanonicalRoot(normalizedRoot)
  const relative = path.relative(normalizedRoot, normalizedTarget)
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    return { ok: false, error: 'Invalid storage path: escapes profile root' }
  }
  const segments = relative ? relative.split(path.sep).filter(Boolean) : []
  let cursor = realRoot
  let lastExisting = fs.existsSync(realRoot) ? realRoot : ''
  for (const segment of segments) {
    cursor = path.join(cursor, segment)
    try {
      const stat = fs.lstatSync(cursor)
      if (stat.isSymbolicLink()) {
        return {
          ok: false,
          error: `Refusing to follow symbolic link inside profile storage: ${relative}`,
        }
      }
      lastExisting = cursor
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        break
      }
      return {
        ok: false,
        error: `Failed to verify storage path containment: ${(error as Error).message}`,
      }
    }
  }
  if (lastExisting) {
    try {
      const realExisting = fs.realpathSync(lastExisting)
      if (!isPathWithin(realExisting, realRoot)) {
        return {
          ok: false,
          error: `Storage path escapes profile root: ${relative}`,
        }
      }
    } catch (error) {
      return {
        ok: false,
        error: `Failed to verify canonical storage path: ${(error as Error).message}`,
      }
    }
  }
  return { ok: true, realRoot }
}

function ensureContainedDirectory(dirPath: string, profileRoot: string): void {
  const normalizedRoot = path.resolve(profileRoot)
  const normalizedDir = path.resolve(dirPath)
  if (!isPathWithin(normalizedDir, normalizedRoot)) {
    throw new Error('Storage directory escapes profile root')
  }
  if (!fs.existsSync(normalizedRoot)) {
    fs.mkdirSync(normalizedRoot, { recursive: true, mode: DEFAULT_DIR_MODE })
    try { fs.chmodSync(normalizedRoot, DEFAULT_DIR_MODE) } catch {}
  }
  const realRoot = fs.realpathSync(normalizedRoot)
  const relative = path.relative(normalizedRoot, normalizedDir)
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error('Storage directory escapes profile root')
  }
  const segments = relative ? relative.split(path.sep).filter(Boolean) : []
  let cursor = realRoot
  for (const segment of segments) {
    cursor = path.join(cursor, segment)
    try {
      const stat = fs.lstatSync(cursor)
      if (stat.isSymbolicLink()) {
        throw new Error(`Refusing to follow symbolic link inside profile storage: ${relative}`)
      }
      if (!stat.isDirectory()) {
        throw new Error(`Storage parent path is not a directory: ${relative}`)
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      fs.mkdirSync(cursor, { mode: DEFAULT_DIR_MODE })
      try { fs.chmodSync(cursor, DEFAULT_DIR_MODE) } catch {}
    }
  }
}

function readRegularFileNoFollow(
  filePath: string,
  options: { maxBytes?: number; encrypted?: boolean } = {},
): { buffer: Buffer; mtimeMs: number } {
  const noFollowFlag = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | noFollowFlag)
  try {
    const stat = fs.fstatSync(fd)
    if (stat.isDirectory()) {
      const err = new Error(`EISDIR: illegal operation on a directory, read '${filePath}'`) as NodeJS.ErrnoException
      err.code = 'EISDIR'
      throw err
    }
    if (!stat.isFile()) {
      throw new Error(`Refusing to read non-regular file: ${filePath}`)
    }
    if (options.maxBytes !== undefined) {
      const maxPhysicalBytes = options.encrypted
        ? options.maxBytes * 2 + 4096
        : options.maxBytes
      if (stat.size > maxPhysicalBytes) {
        throw new Error(`File exceeds the ${options.maxBytes}-byte limit`)
      }
    }
    return { buffer: fs.readFileSync(fd), mtimeMs: stat.mtimeMs }
  } finally {
    fs.closeSync(fd)
  }
}

function nonSymlinkExists(filePath: string): boolean {
  try {
    return !fs.lstatSync(filePath).isSymbolicLink()
  } catch {
    return false
  }
}

function isPathWithin(target: string, root: string): boolean {
  const normalizedTarget = path.resolve(target)
  const normalizedRoot = path.resolve(root)
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(normalizedRoot + path.sep)
}

function writeAtomically(
  filePath: string,
  data: Buffer | string,
  encoding?: BufferEncoding,
  mode?: number,
): void {
  const temporary = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}`
  try {
    if (Buffer.isBuffer(data)) {
      fs.writeFileSync(temporary, data, mode !== undefined ? { mode } : undefined)
    } else {
      fs.writeFileSync(temporary, data, mode !== undefined ? { encoding: encoding ?? 'utf8', mode } : (encoding ?? 'utf8'))
    }
    if (mode !== undefined) {
      try { fs.chmodSync(temporary, mode) } catch {}
    }
    fs.renameSync(temporary, filePath)
  } catch (error) {
    try { fs.unlinkSync(temporary) } catch {}
    throw error
  }
}

function resolveUsername(username?: string): string | null {
  if (username) {
    return username
  }

  const context = getUserContext()
  if (context?.username && context.username !== 'anonymous') {
    return context.username
  }

  return null
}

function isAesEncryptionEnabled(
  username: string,
  storageConfig: ProfileStorageConfig | undefined = getProfileStorageConfig(username)
): boolean {
  return storageConfig?.encryption?.type === 'aes256'
}

function isProfileReady(
  username: string,
  storageConfig: ProfileStorageConfig | undefined = getProfileStorageConfig(username)
): { ready: boolean; error?: string } {
  const encType = storageConfig?.encryption?.type

  if (encType === 'aes256') {
    const root = storageConfig?.path
      ? pathBuilderResolveProfileRoot(username).root
      : getDefaultProfilePath(username)
    if (isProfileUnlocked(root)) {
      return { ready: true }
    }
    return { ready: false, error: 'Profile is locked. Please unlock with your encryption password.' }
  }

  // Volume-encryption readiness is enforced by pathBuilderResolveProfileRoot,
  // which verifies the live mount rather than trusting persisted metadata.
  return { ready: true }
}

/**
 * Resolve the profile root for a user based on their storage configuration.
 */
export function resolveProfileRoot(username?: string): StorageResponse {
  const resolvedUsername = resolveUsername(username)

  if (!resolvedUsername) {
    return {
      success: false,
      error: 'No username provided and no user context available',
    }
  }

  try {
    const resolution = pathBuilderResolveProfileRoot(resolvedUsername)
    const storageType = resolution.storageType === 'unknown' ? 'internal' : resolution.storageType

    return {
      success: true,
      path: resolution.root,
      profileRoot: resolution.root,
      storageType,
      usingFallback: resolution.usingFallback,
      error: resolution.usingFallback ? resolution.fallbackReason : undefined,
    }
  } catch (error) {
    return {
      success: false,
      error: `Failed to resolve profile root: ${(error as Error).message}`,
    }
  }
}

/**
 * Build the full path for a storage request.
 */
export function resolvePath(request: StorageRequest): StorageResponse {
  const { username, category, subcategory, relativePath } = request
  const profileResponse = resolveProfileRoot(username)

  if (!profileResponse.success) {
    return profileResponse
  }

  const profileRoot = profileResponse.profileRoot!
  let categoryPath: string

  switch (category) {
    case 'memory':
      categoryPath = subcategory === 'agency'
        ? path.join(profileRoot, 'persona', 'desires')
        : path.join(profileRoot, 'memory', subcategory || 'episodic')
      break
    case 'voice':
      categoryPath = subcategory === 'inbox' || subcategory === 'transcripts' || subcategory === 'archive'
        ? path.join(profileRoot, 'memory', 'audio', subcategory)
        : path.join(profileRoot, subcategory || 'training-data')
      break
    case 'config':
      if (subcategory === 'persona') {
        categoryPath = path.join(profileRoot, 'persona')
      } else if (subcategory === 'desires') {
        categoryPath = path.join(profileRoot, 'persona', 'desires')
      } else if (subcategory === 'etc') {
        categoryPath = path.join(profileRoot, 'etc')
      } else if (subcategory === 'sessions') {
        categoryPath = path.join(profileRoot, 'sessions')
      } else {
        categoryPath = path.join(profileRoot, 'etc')
      }
      break
    case 'output':
      categoryPath = path.join(profileRoot, 'out', subcategory || '')
      break
    case 'training':
      categoryPath = path.join(profileRoot, 'training-data', subcategory || '')
      break
    case 'cache':
      categoryPath = path.join(profileRoot, 'out', 'cache', subcategory || '')
      break
    case 'state':
      categoryPath = path.join(profileRoot, 'state', subcategory || '')
      break
    default:
      return {
        success: false,
        error: `Unknown file category: ${category}`,
      }
  }

  if (subcategory?.includes('\0') || relativePath?.includes('\0')) {
    return {
      success: false,
      error: 'Invalid storage path: null byte is not allowed',
    }
  }

  const resolvedCategoryPath = path.resolve(categoryPath)
  if (!isPathWithin(resolvedCategoryPath, profileRoot)) {
    return {
      success: false,
      error: 'Invalid storage subcategory: path traversal outside profile root',
    }
  }

  const finalPath = relativePath ? path.resolve(resolvedCategoryPath, relativePath) : resolvedCategoryPath
  if (!isPathWithin(finalPath, resolvedCategoryPath)) {
    return {
      success: false,
      error: 'Invalid relativePath: path traversal outside storage category',
    }
  }

  const containment = assertPathContained(finalPath, profileRoot)
  if (!containment.ok) {
    return {
      success: false,
      error: containment.error,
    }
  }

  return {
    success: true,
    path: finalPath,
    profileRoot,
    storageType: profileResponse.storageType,
    usingFallback: profileResponse.usingFallback,
    error: profileResponse.error,
  }
}

/**
 * Row-oriented stores use the same profile encryption policy as file storage.
 * Resolve the key on each operation so locking a profile also locks open stores.
 */
export function profileDataCodec(username: string): {
  encode(value: unknown): string
  decode(value: string): unknown
  digest(value: unknown): string
} {
  let cachedDbPath: string | undefined
  let cachedStatKey: string | undefined
  let cachedUsersEpoch = -1
  let lastStatCheckMs = -Infinity
  let cachedStorageConfig: ProfileStorageConfig | undefined
  let cachedAesRoot: string | undefined

  const getAesRoot = (): string | null => {
    const dbPath = systemPaths.usersDb
    const currentEpoch = getUsersMutationEpoch()
    const now = performance.now()
    if (dbPath === cachedDbPath && currentEpoch === cachedUsersEpoch && now - lastStatCheckMs < 50) {
      return cachedAesRoot ?? null
    }
    const stat = fs.statSync(dbPath, { bigint: true, throwIfNoEntry: false })
    const statKey = stat ? `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.size}` : 'missing'
    lastStatCheckMs = now
    cachedUsersEpoch = currentEpoch
    if (dbPath !== cachedDbPath || statKey !== cachedStatKey) {
      cachedDbPath = dbPath
      cachedStatKey = statKey
      cachedStorageConfig = getProfileStorageConfig(username)
      cachedAesRoot = cachedStorageConfig?.encryption?.type === 'aes256'
        ? (cachedStorageConfig.path ? pathBuilderResolveProfileRoot(username).root : getDefaultProfilePath(username))
        : undefined
    }
    return cachedAesRoot ?? null
  }

  const keyForOperation = () => {
    const root = getAesRoot()
    if (!root) return null
    if (!isProfileUnlocked(root)) {
      throw new Error('Profile is locked. Please unlock with your encryption password.')
    }
    const key = getCachedKey(root)
    if (!key) throw new Error('Profile is locked. Please unlock first.')
    return key
  }
  return {
    encode(value) {
      const key = keyForOperation()
      const json = JSON.stringify(value)
      return key ? JSON.stringify({ encrypted: encrypt(json, key) }) : json
    },
    decode(value) {
      const key = keyForOperation()
      const parsed = JSON.parse(value)
      if (key) {
        if (!parsed?.encrypted) throw new Error('Encrypted profile contains unencrypted execution data')
        return JSON.parse(decrypt(parsed.encrypted, key).toString('utf8'))
      }
      if (parsed?.encrypted) throw new Error('Encrypted execution data requires the profile key')
      return parsed
    },
    digest(value) {
      const key = keyForOperation()
      const json = JSON.stringify(value)
      if (json === undefined) throw new TypeError('Profile data must be JSON serializable')
      return key
        ? crypto.createHmac('sha256', key).update(json).digest('hex')
        : crypto.createHash('sha256').update(json).digest('hex')
    },
  }
}

/**
 * Write data to storage.
 */
export function writeFileSync(request: WriteRequest): WriteResult {
  const { username, data, encoding = 'utf8', mode } = request
  const resolvedUsername = resolveUsername(username)
  if (resolvedUsername && (request.category === 'memory'
    || (request.category === 'config' && request.subcategory === 'desires'))) {
    try { assertProfileMemoryAvailable(resolvedUsername) }
    catch (error) { return { success: false, error: (error as Error).message } }
  }
  const pathResponse = resolvePath(request)

  if (!pathResponse.success) {
    return {
      success: false,
      error: pathResponse.error,
    }
  }

  if (pathResponse.usingFallback) {
    return {
      success: false,
      error: `Write blocked: profile is in read-only fallback mode (${pathResponse.error || 'primary storage unavailable'})`,
    }
  }

  const storageConfig = resolvedUsername ? getProfileStorageConfig(resolvedUsername) : undefined
  if (resolvedUsername) {
    const readyStatus = isProfileReady(resolvedUsername, storageConfig)
    if (!readyStatus.ready) {
      return {
        success: false,
        error: readyStatus.error,
      }
    }
  }

  let filePath = pathResponse.path!
  const profileRoot = pathResponse.profileRoot!
  const effectiveMode = mode ?? DEFAULT_FILE_MODE
  const useAesEncryption = Boolean(resolvedUsername && isAesEncryptionEnabled(resolvedUsername, storageConfig))

  try {
    const targetCheck = assertPathContained(filePath, profileRoot)
    if (!targetCheck.ok) {
      return { success: false, error: targetCheck.error }
    }
    if (useAesEncryption) {
      const encCheck = assertPathContained(filePath + ENCRYPTED_EXTENSION, profileRoot)
      if (!encCheck.ok) {
        return { success: false, error: encCheck.error }
      }
    }

    const dir = path.dirname(filePath)
    ensureContainedDirectory(dir, profileRoot)

    let bytesWritten: number

    if (useAesEncryption) {
      const key = getCachedKey(profileRoot)
      if (!key) {
        return {
          success: false,
          error: 'Profile is locked. Please unlock first.',
        }
      }

      const dataBuffer = Buffer.isBuffer(data) ? data : Buffer.from(data, encoding)
      const encrypted = encrypt(dataBuffer, key)
      const encryptedPath = filePath + ENCRYPTED_EXTENSION
      writeAtomically(encryptedPath, JSON.stringify(encrypted), 'utf8', effectiveMode)
      if (nonSymlinkExists(filePath)) fs.unlinkSync(filePath)
      filePath = encryptedPath
      bytesWritten = dataBuffer.length
    } else {
      writeAtomically(filePath, data, encoding, effectiveMode)
      bytesWritten = Buffer.isBuffer(data) ? data.length : Buffer.byteLength(data, encoding)
    }

    audit({
      level: 'info',
      category: 'data',
      event: 'storage_write',
      details: {
        username: resolvedUsername,
        category: request.category,
        subcategory: request.subcategory,
        path: filePath,
        bytesWritten,
        storageType: pathResponse.storageType,
        encrypted: useAesEncryption,
      },
      actor: resolvedUsername || 'system',
    })

    return {
      success: true,
      path: filePath,
      bytesWritten,
    }
  } catch (error) {
    audit({
      level: 'error',
      category: 'data',
      event: 'storage_write_failed',
      details: {
        username: resolvedUsername,
        category: request.category,
        path: filePath,
        error: (error as Error).message,
      },
      actor: resolvedUsername || 'system',
    })

    return {
      success: false,
      error: `Failed to write file: ${(error as Error).message}`,
    }
  }
}

export async function writeFile(request: WriteRequest): Promise<WriteResult> {
  return writeFileSync(request)
}

/**
 * Read data from storage.
 */
export function readFileSync(request: ReadRequest): ReadResult {
  const { username, encoding } = request
  const resolvedUsername = resolveUsername(username)
  const pathResponse = resolvePath(request)

  if (!pathResponse.success) {
    return {
      success: false,
      error: pathResponse.error,
    }
  }

  const storageConfig = resolvedUsername ? getProfileStorageConfig(resolvedUsername) : undefined
  if (resolvedUsername) {
    const readyStatus = isProfileReady(resolvedUsername, storageConfig)
    if (!readyStatus.ready) {
      return {
        success: false,
        error: readyStatus.error,
      }
    }
  }

  const filePath = pathResponse.path!
  const profileRoot = pathResponse.profileRoot!
  const { maxBytes } = request
  const useAesEncryption = Boolean(resolvedUsername && isAesEncryptionEnabled(resolvedUsername, storageConfig))

  try {
    if (useAesEncryption) {
      const encryptedPath = filePath.endsWith(ENCRYPTED_EXTENSION)
        ? filePath
        : filePath + ENCRYPTED_EXTENSION
      const encCheck = assertPathContained(encryptedPath, profileRoot)
      if (!encCheck.ok) {
        return { success: false, error: encCheck.error }
      }

      if (nonSymlinkExists(encryptedPath)) {
        const key = getCachedKey(profileRoot)
        if (!key) {
          return {
            success: false,
            error: 'Profile is locked. Please unlock first.',
          }
        }

        const { buffer: encryptedBuf, mtimeMs } = readRegularFileNoFollow(encryptedPath, { maxBytes, encrypted: true })
        const encryptedData = JSON.parse(encryptedBuf.toString('utf8'))
        const decrypted = decrypt(encryptedData, key)
        if (maxBytes !== undefined && decrypted.byteLength > maxBytes) {
          return {
            success: false,
            error: `File exceeds the ${maxBytes}-byte limit`,
          }
        }

        return {
          success: true,
          data: encoding ? decrypted.toString(encoding) : decrypted,
          path: encryptedPath,
          mtimeMs,
        }
      }
    }

    const plainCheck = assertPathContained(filePath, profileRoot)
    if (!plainCheck.ok) {
      return { success: false, error: plainCheck.error }
    }

    let opened: { buffer: Buffer; mtimeMs: number }
    try {
      opened = readRegularFileNoFollow(filePath, { maxBytes, encrypted: false })
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === 'ENOENT') {
        return {
          success: false,
          error: `File not found: ${filePath}`,
        }
      }
      if (code === 'ELOOP') {
        return {
          success: false,
          error: `Refusing to follow symbolic link inside profile storage: ${filePath}`,
        }
      }
      throw error
    }

    return {
      success: true,
      data: encoding ? opened.buffer.toString(encoding) : opened.buffer,
      path: filePath,
      mtimeMs: opened.mtimeMs,
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ELOOP') {
      return {
        success: false,
        error: `Refusing to follow symbolic link inside profile storage: ${filePath}`,
      }
    }
    return {
      success: false,
      error: `Failed to read file: ${(error as Error).message}`,
    }
  }
}

export async function readFile(request: ReadRequest): Promise<ReadResult> {
  return readFileSync(request)
}

/**
 * Check if a path exists in storage.
 */
export function exists(request: StorageRequest): boolean {
  const resolvedUsername = resolveUsername(request.username)
  const pathResponse = resolvePath(request)
  if (!pathResponse.success || !pathResponse.path) {
    return false
  }
  const storageConfig = resolvedUsername ? getProfileStorageConfig(resolvedUsername) : undefined
  if (resolvedUsername && isAesEncryptionEnabled(resolvedUsername, storageConfig)) {
    const readyStatus = isProfileReady(resolvedUsername, storageConfig)
    if (!readyStatus.ready) return false
    const encryptedPath = pathResponse.path.endsWith(ENCRYPTED_EXTENSION)
      ? pathResponse.path
      : pathResponse.path + ENCRYPTED_EXTENSION
    const encCheck = assertPathContained(encryptedPath, pathResponse.profileRoot!)
    if (!encCheck.ok) return false
    return nonSymlinkExists(encryptedPath) || nonSymlinkExists(pathResponse.path)
  }
  return nonSymlinkExists(pathResponse.path)
}

/**
 * Delete a file from storage.
 */
export async function deleteFile(request: StorageRequest): Promise<WriteResult> {
  const { username } = request
  const resolvedUsername = resolveUsername(username)
  if (resolvedUsername && (request.category === 'memory'
    || (request.category === 'config' && request.subcategory === 'desires'))) {
    try { assertProfileMemoryAvailable(resolvedUsername) }
    catch (error) { return { success: false, error: (error as Error).message } }
  }
  const pathResponse = resolvePath(request)

  if (!pathResponse.success) {
    return {
      success: false,
      error: pathResponse.error,
    }
  }

  if (pathResponse.usingFallback) {
    return {
      success: false,
      error: `Delete blocked: profile is in read-only fallback mode (${pathResponse.error || 'primary storage unavailable'})`,
    }
  }

  const filePath = pathResponse.path!

  try {
    const storageConfig = resolvedUsername ? getProfileStorageConfig(resolvedUsername) : undefined
    if (resolvedUsername) {
      const readyStatus = isProfileReady(resolvedUsername, storageConfig)
      if (!readyStatus.ready) return { success: false, error: readyStatus.error }
    }
    const candidates = resolvedUsername && isAesEncryptionEnabled(resolvedUsername, storageConfig)
      ? [filePath + ENCRYPTED_EXTENSION, filePath]
      : [filePath]
    for (const candidate of candidates) {
      const check = assertPathContained(candidate, pathResponse.profileRoot!)
      if (!check.ok) {
        return { success: false, error: check.error }
      }
    }
    const existing = candidates.filter(candidate => nonSymlinkExists(candidate))
    if (existing.length === 0) {
      return {
        success: true,
        path: filePath,
      }
    }

    for (const candidate of existing) fs.unlinkSync(candidate)

    audit({
      level: 'info',
      category: 'data',
      event: 'storage_delete',
      details: {
        username: resolvedUsername,
        category: request.category,
        path: existing,
      },
      actor: resolvedUsername || 'system',
    })

    return {
      success: true,
      path: filePath,
    }
  } catch (error) {
    return {
      success: false,
      error: `Failed to delete file: ${(error as Error).message}`,
    }
  }
}

/** Validate an explicit deletion set without following profile-child symlinks or storage fallbacks. */
export function validateProfileDeletion(username: string, relativePaths: string[]): string[] {
  const resolved = resolveProfileRoot(username)
  if (!resolved.success || !resolved.profileRoot || resolved.error) {
    throw new Error(resolved.error || 'Profile storage is unavailable')
  }
  const ready = isProfileReady(username)
  if (!ready.ready) throw new Error(ready.error)
  const root = fs.realpathSync(resolved.profileRoot)
  const systemRoot = fs.realpathSync(systemPaths.root)
  if (root === systemRoot || systemRoot.startsWith(root + path.sep)) {
    throw new Error('Profile deletion cannot target system storage')
  }
  for (const user of listUsers()) {
    if (user.username === username) continue
    const configured = getProfileStorageConfig(user.username)?.path || getDefaultProfilePath(user.username)
    const otherRoot = fs.existsSync(configured) ? fs.realpathSync(configured) : path.resolve(configured)
    if (root === otherRoot || root.startsWith(otherRoot + path.sep) || otherRoot.startsWith(root + path.sep)) {
      throw new Error('Profile deletion cannot target storage shared with another account')
    }
  }
  return relativePaths.map(relative => {
    if (!relative || path.isAbsolute(relative) || relative.split(/[\\/]/).some(part => !part || part === '.' || part === '..')) {
      throw new Error('Deletion paths must name data inside the profile')
    }
    let target = root
    for (const part of relative.split(/[\\/]/)) {
      target = path.join(target, part)
      try {
        if (fs.lstatSync(target).isSymbolicLink()) throw new Error(`Reset cannot follow a symbolic link: ${relative}`)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    return target
  })
}

/** Recursive deletion stays at the encryption-aware storage owner, with an explicit profile-local scope. */
export async function deleteProfileData(username: string, relativePaths: string[], expectedPaths = validateProfileDeletion(username, relativePaths)): Promise<void> {
  for (const [index, relative] of relativePaths.entries()) {
    const [target] = validateProfileDeletion(username, [relative])
    if (target !== expectedPaths[index]) throw new Error('Profile storage changed during reset; deletion stopped')
    await fs.promises.rm(target, { recursive: true, force: true })
  }
}

/**
 * List files in a storage directory.
 */
export async function listFiles(request: StorageRequest): Promise<{
  success: boolean
  files?: string[]
  error?: string
}> {
  const resolvedUsername = resolveUsername(request.username)
  const pathResponse = resolvePath(request)

  if (!pathResponse.success) {
    return {
      success: false,
      error: pathResponse.error,
    }
  }

  const dirPath = pathResponse.path!

  try {
    const storageConfig = resolvedUsername ? getProfileStorageConfig(resolvedUsername) : undefined
    if (resolvedUsername) {
      const readyStatus = isProfileReady(resolvedUsername, storageConfig)
      if (!readyStatus.ready) return { success: false, error: readyStatus.error }
    }
    const dirCheck = assertPathContained(dirPath, pathResponse.profileRoot!)
    if (!dirCheck.ok) {
      return { success: false, error: dirCheck.error }
    }
    try {
      const dirStat = fs.lstatSync(dirPath)
      if (dirStat.isSymbolicLink()) {
        return {
          success: false,
          error: `Refusing to follow symbolic link inside profile storage: ${dirPath}`,
        }
      }
      if (!dirStat.isDirectory()) {
        return {
          success: false,
          error: `Storage path is not a directory: ${dirPath}`,
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return {
          success: true,
          files: [],
        }
      }
      throw error
    }

    const useAes = Boolean(resolvedUsername && isAesEncryptionEnabled(resolvedUsername, storageConfig))
    const rawNames = fs.readdirSync(dirPath, { withFileTypes: true }).map(entry => entry.name)
    if (!useAes) {
      return {
        success: true,
        files: rawNames,
      }
    }

    // Expose logical filenames for AES-256 profiles so callers filtering on extension
    // (e.g. .json) discover encrypted files and pass logical names back to readFileSync.
    const logicalNames: string[] = []
    const seen = new Set<string>()
    for (const name of rawNames) {
      const logical = name.endsWith(ENCRYPTED_EXTENSION)
        ? name.slice(0, -ENCRYPTED_EXTENSION.length)
        : name
      if (!seen.has(logical)) {
        seen.add(logical)
        logicalNames.push(logical)
      }
    }

    return {
      success: true,
      files: logicalNames,
    }
  } catch (error) {
    return {
      success: false,
      error: `Failed to list files: ${(error as Error).message}`,
    }
  }
}

/**
 * Get storage status for a user.
 */
export function getStorageStatus(username?: string): {
  configured: boolean
  available: boolean
  path?: string
  type?: ProfileStorageConfig['type']
  error?: string
} {
  const resolvedUsername = resolveUsername(username)

  if (!resolvedUsername) {
    return {
      configured: false,
      available: true,
      path: systemPaths.root,
      type: 'internal',
    }
  }

  const storageConfig = getProfileStorageConfig(resolvedUsername)

  if (!storageConfig?.path) {
    const readiness = isProfileReady(resolvedUsername, storageConfig)
    return {
      configured: Boolean(storageConfig?.encryption && storageConfig.encryption.type !== 'none'),
      available: readiness.ready,
      path: getDefaultProfilePath(resolvedUsername),
      type: storageConfig?.type ?? 'internal',
      error: readiness.error,
    }
  }

  const profileResponse = resolveProfileRoot(resolvedUsername)
  if (!profileResponse.success) {
    return {
      configured: true,
      available: false,
      path: storageConfig.path,
      type: storageConfig.type,
      error: profileResponse.error,
    }
  }
  if (profileResponse.usingFallback) {
    return {
      configured: true,
      available: false,
      path: storageConfig.path,
      type: storageConfig.type,
      error: profileResponse.error || 'Primary storage unavailable (read-only fallback active)',
    }
  }
  const readiness = isProfileReady(resolvedUsername, storageConfig)
  return {
    configured: true,
    available: readiness.ready,
    path: storageConfig.path,
    type: storageConfig.type,
    error: readiness.error,
  }
}

export const storage = {
  resolvePath,
  resolveProfileRoot,
  getProfileRoot: resolveProfileRoot,
  write: writeFile,
  writeSync: writeFileSync,
  read: readFile,
  readSync: readFileSync,
  delete: deleteFile,
  exists,
  list: listFiles,
  status: getStorageStatus,
  getStatus: getStorageStatus,
}

export const storageClient = storage

export default storageClient
