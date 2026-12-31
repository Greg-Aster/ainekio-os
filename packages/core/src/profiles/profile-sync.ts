import fs from 'node:fs'
import path from 'node:path'
import { audit } from '../system/audit.js'
import { invalidateOperatorConfig } from '../settings/config.js'
import { isProfileEncrypted } from '../security/encryption.js'
import { isBackendId } from '../models/escalation-constants.js'
import { loadBackendConfig, saveBackendConfig, type RemoteProviderType } from '../models/llm-backend.js'
import { systemPaths } from '../storage/path-builder.js'
import { storageClient, type StorageRequest } from '../storage/storage-client.js'
import { touchBufferNotification, type CanonicalBufferMode } from '../buffers/conversation-buffer.js'
import { withBufferLock } from '../buffers/buffer-locks.js'
import { getProfileStorageConfig, getUserByUsername } from '../auth/users.js'

export class SyncValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SyncValidationError'
  }
}

export function isProfileLockedError(error: unknown): boolean {
  return error instanceof Error && /profile is locked|please unlock/i.test(error.message)
}

export const PROFILE_SYNC_BUNDLE_VERSION = '1.0.0'
export const MAX_PROFILE_SYNC_FILES = 256
export const MAX_PROFILE_SYNC_FILE_BYTES = 2 * 1024 * 1024
export const MAX_PROFILE_SYNC_BUNDLE_BYTES = 20 * 1024 * 1024

const SYNC_CONFIG_FILE = 'sync-server.json'
const TEXT_EXTENSIONS = new Set(['.json', '.md', '.txt', '.yaml', '.yml', '.toml', '.csv'])
const PERSONA_BINARY_EXTENSIONS = new Set(['.gif', '.jpeg', '.jpg', '.png', '.webp'])
const REMOTE_PROVIDER_TYPES = new Set<RemoteProviderType>(['claude', 'runpod', 'openrouter', 'openai', 'server'])
const EXCLUDED_CONFIG_FILES = new Set([
  'etc/llm-backend.json',
  'etc/llm-credentials.json',
  'etc/operator.json',
  'etc/remote-server.json',
  'etc/runpod.json',
  `etc/${SYNC_CONFIG_FILE}`,
])

export interface ProfileSyncConfig {
  serverUrl: string
  username: string
  password: string
  lastSyncAt?: string
  lastMemorySyncAt?: string
}

export interface ProfileSyncConfigSummary {
  configured: boolean
  serverUrl?: string
  username?: string
  lastSyncAt?: string
  lastMemorySyncAt?: string
}

export interface ProfileSyncFile {
  path: string
  content: string
  isBase64?: boolean
}

export interface ProfileSyncBundle {
  version: string
  exportedAt: string
  username: string
  files: ProfileSyncFile[]
  stats?: {
    totalFiles: number
    totalSize: number
    excludedFiles: number
  }
}

export interface ProfileImportOutcome {
  path: string
  status: 'imported' | 'skipped' | 'failed'
  bytes: number
  error?: string
}

export interface ProfileImportResult {
  success: boolean
  imported: number
  skipped: number
  failed: number
  outcomes: ProfileImportOutcome[]
  errors: string[]
}

export interface ProfileImportOptions {
  skipConfig?: boolean
  skipPersona?: boolean
  expectedSourceUsername?: string
}

export interface SyncableCredentials {
  runpod?: {
    apiKey: string | null
    endpointId: string | null
    templateId: string | null
    gpuType: string | null
  }
  bigBrother?: {
    enabled: boolean
    provider: string
    model?: string
    reasoningEffort?: string
    delegateAll: boolean
    escalateOnStuck: boolean
    escalateOnRepeatedFailures: boolean
    maxRetries: number
    includeFullScratchpad: boolean
    autoApplySuggestions: boolean
  }
  remote?: {
    provider: string
    serverUrl: string
    model: string
  }
}

export interface CredentialsApplyResult {
  success: boolean
  saved: string[]
  errors: string[]
}

export interface ProfileSyncDependencies {
  write: typeof storageClient.write
  read: typeof storageClient.read
  remove: typeof storageClient.delete
  resolveProfileRoot: typeof storageClient.resolveProfileRoot
  loadBackendConfig?: typeof loadBackendConfig
  saveBackendConfig?: typeof saveBackendConfig
  invalidateOperatorConfig?: typeof invalidateOperatorConfig
  isAesEncrypted?: (username: string, profileRoot: string) => boolean
  getUserByUsername?: typeof getUserByUsername
}

const DEFAULT_DEPENDENCIES: ProfileSyncDependencies = {
  write: storageClient.write,
  read: storageClient.read,
  remove: storageClient.delete,
  resolveProfileRoot: storageClient.resolveProfileRoot,
}

function configRequest(username: string, relativePath: string): StorageRequest {
  return { username, category: 'config', subcategory: 'etc', relativePath }
}

function isIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value))
}

function isBlockedSyncHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '')
  if (!host) return true
  if (
    host === '0.0.0.0' ||
    host === '::' ||
    host === '0:0:0:0:0:0:0:0' ||
    host === '::ffff:0:0' ||
    host === '::ffff:0.0.0.0' ||
    host === 'metadata.google.internal'
  ) {
    return true
  }
  // IPv4 link-local & cloud metadata (169.254.0.0/16) and IPv4-mapped IPv6 forms
  if (host.startsWith('169.254.') || host.startsWith('::ffff:169.254.') || host.startsWith('::ffff:a9fe:')) {
    return true
  }
  // IPv6 link-local (fe80::/10 -> fe80..febf)
  if (/^fe[89ab][0-9a-f]:/i.test(host)) {
    return true
  }
  return false
}

export function normalizeServerUrl(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new SyncValidationError('Sync server URL is required')
  let parsed: URL
  try {
    parsed = new URL(value.trim())
  } catch {
    throw new SyncValidationError('Sync server URL must be a valid URL')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new SyncValidationError('Sync server URL must use http or https')
  }
  if (parsed.username || parsed.password) {
    throw new SyncValidationError('Sync server URL must not contain embedded credentials')
  }
  if (isBlockedSyncHost(parsed.hostname)) {
    throw new SyncValidationError('Sync server URL targets a disallowed host address')
  }
  parsed.username = ''
  parsed.password = ''
  parsed.pathname = parsed.pathname.replace(/\/+$/, '')
  parsed.search = ''
  parsed.hash = ''
  return parsed.toString().replace(/\/$/, '')
}

function enforceSensitiveFileMode(writtenPath: string | undefined): void {
  if (!writtenPath) return
  try {
    if (fs.existsSync(writtenPath)) {
      fs.chmodSync(writtenPath, 0o600)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export function validateProfileSyncConfig(value: unknown): ProfileSyncConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SyncValidationError('Sync server configuration must be an object')
  }
  const input = value as Record<string, unknown>
  if (typeof input.username !== 'string' || !input.username.trim()) {
    throw new SyncValidationError('Sync server username is required')
  }
  if (typeof input.password !== 'string' || !input.password) {
    throw new SyncValidationError('Sync server password is required')
  }
  if (input.lastSyncAt !== undefined && !isIsoTimestamp(input.lastSyncAt)) {
    throw new SyncValidationError('Sync server lastSyncAt must be an ISO timestamp')
  }
  if (input.lastMemorySyncAt !== undefined && !isIsoTimestamp(input.lastMemorySyncAt)) {
    throw new SyncValidationError('Sync server lastMemorySyncAt must be an ISO timestamp')
  }
  return {
    serverUrl: normalizeServerUrl(input.serverUrl),
    username: input.username.trim(),
    password: input.password,
    lastSyncAt: input.lastSyncAt as string | undefined,
    lastMemorySyncAt: input.lastMemorySyncAt as string | undefined,
  }
}

export async function loadProfileSyncConfig(
  username: string,
  dependencies: ProfileSyncDependencies = DEFAULT_DEPENDENCIES,
): Promise<ProfileSyncConfig | null> {
  const response = await dependencies.read({ ...configRequest(username, SYNC_CONFIG_FILE), encoding: 'utf8' })
  if (!response.success) {
    if (response.error?.startsWith('File not found:')) return null
    throw new Error(response.error || 'Cannot read sync server configuration')
  }
  try {
    return validateProfileSyncConfig(JSON.parse(String(response.data)))
  } catch (error) {
    throw new Error(`Invalid sync server configuration: ${(error as Error).message}`)
  }
}

export async function saveProfileSyncConfig(
  username: string,
  input: unknown,
  dependencies: ProfileSyncDependencies = DEFAULT_DEPENDENCIES,
): Promise<ProfileSyncConfigSummary> {
  const config = validateProfileSyncConfig(input)
  const result = await dependencies.write({
    ...configRequest(username, SYNC_CONFIG_FILE),
    data: JSON.stringify(config, null, 2),
    encoding: 'utf8',
  })
  if (!result.success) throw new Error(result.error || 'Cannot save sync server configuration')
  enforceSensitiveFileMode(result.path)
  audit({
    level: 'info',
    category: 'data_change',
    event: 'profile_sync_config_saved',
    actor: username,
    details: { username, serverUrl: config.serverUrl },
  })
  return profileSyncConfigSummary(config)
}

export async function clearProfileSyncConfig(
  username: string,
  dependencies: ProfileSyncDependencies = DEFAULT_DEPENDENCIES,
): Promise<void> {
  const result = await dependencies.remove(configRequest(username, SYNC_CONFIG_FILE))
  if (!result.success) throw new Error(result.error || 'Cannot clear sync server configuration')
  audit({
    level: 'info',
    category: 'data_change',
    event: 'profile_sync_config_cleared',
    actor: username,
    details: { username },
  })
}

export function profileSyncConfigSummary(config: ProfileSyncConfig | null): ProfileSyncConfigSummary {
  if (!config) return { configured: false }
  return {
    configured: true,
    serverUrl: config.serverUrl,
    username: config.username,
    lastSyncAt: config.lastSyncAt,
    lastMemorySyncAt: config.lastMemorySyncAt,
  }
}

export async function updateProfileSyncCheckpoint(
  username: string,
  completedAt: string,
  memoryCompletedAt: string | undefined,
  dependencies: ProfileSyncDependencies = DEFAULT_DEPENDENCIES,
): Promise<void> {
  if (!isIsoTimestamp(completedAt)) throw new SyncValidationError('Sync completion timestamp must be valid')
  if (memoryCompletedAt !== undefined && !isIsoTimestamp(memoryCompletedAt)) {
    throw new SyncValidationError('Memory sync completion timestamp must be valid')
  }
  const current = await loadProfileSyncConfig(username, dependencies)
  if (!current) throw new Error('Cannot update a missing sync server configuration')
  await saveProfileSyncConfig(username, {
    ...current,
    lastSyncAt: completedAt,
    lastMemorySyncAt: memoryCompletedAt ?? current.lastMemorySyncAt,
  }, dependencies)
}

function normalizedBundlePath(value: unknown): string {
  if (typeof value !== 'string' || !value || value.includes('\0') || value.includes('\\')) {
    throw new SyncValidationError('Profile bundle paths must be non-empty POSIX paths')
  }
  if (path.posix.isAbsolute(value)) throw new SyncValidationError(`Profile bundle path must be relative: ${value}`)
  const normalized = path.posix.normalize(value)
  if (normalized !== value || normalized === '.' || normalized.startsWith('../') || normalized.includes('/../')) {
    throw new SyncValidationError(`Profile bundle path escapes the profile root: ${value}`)
  }
  if (normalized.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new SyncValidationError(`Invalid profile bundle path: ${value}`)
  }
  return normalized
}

function profileBufferMode(relativePath: string): CanonicalBufferMode | undefined {
  return /^state\/conversation-buffer-(conversation|inner|system|robot|terminal)\.json$/.exec(relativePath)?.[1] as CanonicalBufferMode | undefined
}

function isAllowedProfilePath(relativePath: string): boolean {
  const lower = relativePath.toLowerCase()
  if (lower.includes('/.backups/') || lower.startsWith('.backups/')) return false
  if (EXCLUDED_CONFIG_FILES.has(lower)) return false
  const extension = path.posix.extname(relativePath).toLowerCase()
  if (relativePath.startsWith('persona/')) {
    return TEXT_EXTENSIONS.has(extension) || PERSONA_BINARY_EXTENSIONS.has(extension)
  }
  if (relativePath.startsWith('etc/')) return TEXT_EXTENSIONS.has(extension)
  return profileBufferMode(relativePath) !== undefined
}

function decodeBundleFile(file: ProfileSyncFile): Buffer {
  let content: Buffer
  const extension = path.posix.extname(file.path).toLowerCase()
  if (file.isBase64) {
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(file.content) || file.content.length % 4 !== 0) {
      throw new SyncValidationError(`Invalid base64 content for ${file.path}`)
    }
    content = Buffer.from(file.content, 'base64')
    if (content.toString('base64') !== file.content) throw new SyncValidationError(`Invalid base64 content for ${file.path}`)
  } else {
    content = Buffer.from(file.content, 'utf8')
    if (!TEXT_EXTENSIONS.has(extension)) throw new SyncValidationError(`Binary profile file must use base64: ${file.path}`)
  }
  if (content.byteLength > MAX_PROFILE_SYNC_FILE_BYTES) {
    throw new SyncValidationError(`Profile file exceeds ${MAX_PROFILE_SYNC_FILE_BYTES} bytes: ${file.path}`)
  }
  if (TEXT_EXTENSIONS.has(extension)) {
    if (content.includes(0)) throw new SyncValidationError(`Profile text file contains binary data: ${file.path}`)
    const text = content.toString('utf8')
    if (!Buffer.from(text, 'utf8').equals(content)) throw new SyncValidationError(`Profile text file is not valid UTF-8: ${file.path}`)
    if (extension === '.json') {
      try {
        JSON.parse(text)
      } catch {
        throw new SyncValidationError(`Profile JSON file is malformed: ${file.path}`)
      }
    }
  }
  return content
}

export function validateProfileSyncBundle(
  value: unknown,
  options: { expectedSourceUsername?: string } = {},
): ProfileSyncBundle {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new SyncValidationError('Profile bundle must be an object')
  }
  const input = value as Record<string, unknown>
  if (input.version !== PROFILE_SYNC_BUNDLE_VERSION) {
    throw new SyncValidationError(`Unsupported profile bundle version: ${String(input.version)}`)
  }
  if (!isIsoTimestamp(input.exportedAt)) throw new SyncValidationError('Profile bundle exportedAt must be an ISO timestamp')
  if (typeof input.username !== 'string' || !input.username.trim()) throw new SyncValidationError('Profile bundle username is required')
  if (options.expectedSourceUsername && input.username !== options.expectedSourceUsername) {
    throw new SyncValidationError(`Profile bundle belongs to ${input.username}, not ${options.expectedSourceUsername}`)
  }
  if (!Array.isArray(input.files) || input.files.length > MAX_PROFILE_SYNC_FILES) {
    throw new SyncValidationError(`Profile bundle must contain at most ${MAX_PROFILE_SYNC_FILES} files`)
  }

  const seen = new Set<string>()
  let totalBytes = 0
  const files = input.files.map((raw, index): ProfileSyncFile => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new SyncValidationError(`Profile bundle file ${index} must be an object`)
    }
    const record = raw as Record<string, unknown>
    const relativePath = normalizedBundlePath(record.path)
    if (!isAllowedProfilePath(relativePath)) throw new SyncValidationError(`Unsupported profile bundle path: ${relativePath}`)
    if (seen.has(relativePath)) throw new SyncValidationError(`Duplicate profile bundle path: ${relativePath}`)
    seen.add(relativePath)
    if (typeof record.content !== 'string') throw new SyncValidationError(`Profile bundle content must be a string: ${relativePath}`)
    if (record.isBase64 !== undefined && typeof record.isBase64 !== 'boolean') {
      throw new SyncValidationError(`Profile bundle isBase64 must be boolean: ${relativePath}`)
    }
    const file = { path: relativePath, content: record.content, isBase64: record.isBase64 as boolean | undefined }
    totalBytes += decodeBundleFile(file).byteLength
    if (totalBytes > MAX_PROFILE_SYNC_BUNDLE_BYTES) {
      throw new SyncValidationError(`Profile bundle exceeds ${MAX_PROFILE_SYNC_BUNDLE_BYTES} bytes`)
    }
    return file
  })
  return {
    version: PROFILE_SYNC_BUNDLE_VERSION,
    exportedAt: input.exportedAt,
    username: input.username.trim(),
    files,
    stats: input.stats as ProfileSyncBundle['stats'],
  }
}

function storageRequestForProfileFile(username: string, relativePath: string): StorageRequest {
  if (relativePath.startsWith('persona/')) {
    return { username, category: 'config', subcategory: 'persona', relativePath: relativePath.slice('persona/'.length) }
  }
  if (relativePath.startsWith('etc/')) {
    return { username, category: 'config', subcategory: 'etc', relativePath: relativePath.slice('etc/'.length) }
  }
  return { username, category: 'state', relativePath: relativePath.slice('state/'.length) }
}

export async function importProfileSyncBundle(
  username: string,
  value: unknown,
  options: ProfileImportOptions = {},
  dependencies: ProfileSyncDependencies = DEFAULT_DEPENDENCIES,
): Promise<ProfileImportResult> {
  const bundle = validateProfileSyncBundle(value, { expectedSourceUsername: options.expectedSourceUsername })
  const outcomes: ProfileImportOutcome[] = []
  const errors: string[] = []

  for (const file of bundle.files) {
    const content = decodeBundleFile(file)
    if ((options.skipConfig && file.path.startsWith('etc/'))
      || (options.skipPersona && file.path.startsWith('persona/'))) {
      outcomes.push({ path: file.path, status: 'skipped', bytes: content.byteLength })
      continue
    }
    const mode = profileBufferMode(file.path)
    const persist = () => dependencies.write({
      ...storageRequestForProfileFile(username, file.path),
      data: content,
    })
    const write = mode ? await withBufferLock(username, mode, 'profile_sync_import', persist) : await persist()
    if (!write?.success) {
      const error = `${file.path}: ${write?.error || (mode && !write ? 'Could not acquire profile buffer lock' : 'profile write failed')}`
      errors.push(error)
      outcomes.push({ path: file.path, status: 'failed', bytes: content.byteLength, error })
    } else {
      if (mode) touchBufferNotification(username, mode)
      outcomes.push({ path: file.path, status: 'imported', bytes: content.byteLength })
    }
  }

  const imported = outcomes.filter(outcome => outcome.status === 'imported').length
  const skipped = outcomes.filter(outcome => outcome.status === 'skipped').length
  const failed = outcomes.filter(outcome => outcome.status === 'failed').length
  return { success: failed === 0, imported, skipped, failed, outcomes, errors }
}

function parseOptionalJson(value: string | Buffer | undefined, label: string): Record<string, unknown> | null {
  if (value === undefined) return null
  try {
    const parsed = JSON.parse(String(value))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('must be an object')
    return parsed as Record<string, unknown>
  } catch (error) {
    throw new Error(`Invalid ${label}: ${(error as Error).message}`)
  }
}

async function readOptionalConfig(
  username: string,
  fileName: string,
  dependencies: ProfileSyncDependencies,
): Promise<Record<string, unknown> | null> {
  const result = await dependencies.read({ ...configRequest(username, fileName), encoding: 'utf8' })
  if (!result.success) {
    if (result.error?.startsWith('File not found:')) return null
    throw new Error(result.error || `Cannot read ${fileName}`)
  }
  return parseOptionalJson(result.data, fileName)
}

async function writeConfig(
  username: string,
  fileName: string,
  value: unknown,
  dependencies: ProfileSyncDependencies,
  options: { sensitive?: boolean } = {},
): Promise<void> {
  const result = await dependencies.write({
    ...configRequest(username, fileName),
    data: JSON.stringify(value, null, 2),
    encoding: 'utf8',
  })
  if (!result.success) throw new Error(result.error || `Cannot write ${fileName}`)
  if (options.sensitive) {
    enforceSensitiveFileMode(result.path)
  }
}

function validateNullableString(value: unknown, field: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string') {
    throw new SyncValidationError(`${field} must be a string or null`)
  }
  return value
}

function validateSyncableCredentials(credentials: unknown): {
  runpod?: NonNullable<SyncableCredentials['runpod']>
  bigBrother?: NonNullable<SyncableCredentials['bigBrother']>
  remote?: { provider: RemoteProviderType; serverUrl?: string; model?: string }
} {
  if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) {
    throw new SyncValidationError('Synced credentials must be an object')
  }
  const input = credentials as Record<string, unknown>
  const validated: {
    runpod?: NonNullable<SyncableCredentials['runpod']>
    bigBrother?: NonNullable<SyncableCredentials['bigBrother']>
    remote?: { provider: RemoteProviderType; serverUrl?: string; model?: string }
  } = {}

  if (input.runpod !== undefined) {
    if (!input.runpod || typeof input.runpod !== 'object' || Array.isArray(input.runpod)) {
      throw new SyncValidationError('runpod credentials must be an object')
    }
    const raw = input.runpod as Record<string, unknown>
    if (raw.apiKey !== null && (typeof raw.apiKey !== 'string' || !raw.apiKey.trim())) {
      throw new SyncValidationError('runpod.apiKey must be a non-empty string or null')
    }
    validated.runpod = {
      apiKey: raw.apiKey === null ? null : raw.apiKey,
      endpointId: validateNullableString(raw.endpointId, 'runpod.endpointId'),
      templateId: validateNullableString(raw.templateId, 'runpod.templateId'),
      gpuType: validateNullableString(raw.gpuType, 'runpod.gpuType'),
    }
  }

  if (input.remote !== undefined) {
    if (!input.remote || typeof input.remote !== 'object' || Array.isArray(input.remote)) {
      throw new SyncValidationError('remote credentials must be an object')
    }
    const raw = input.remote as Record<string, unknown>
    if (typeof raw.provider !== 'string' || !REMOTE_PROVIDER_TYPES.has(raw.provider as RemoteProviderType)) {
      throw new SyncValidationError('remote.provider must be a supported remote provider')
    }
    let serverUrl: string | undefined
    if (raw.serverUrl !== undefined && raw.serverUrl !== null && raw.serverUrl !== '') {
      serverUrl = normalizeServerUrl(raw.serverUrl)
    } else if (raw.serverUrl !== undefined && raw.serverUrl !== null && typeof raw.serverUrl !== 'string') {
      throw new SyncValidationError('remote.serverUrl must be a string')
    }
    if (raw.model !== undefined && typeof raw.model !== 'string') {
      throw new SyncValidationError('remote.model must be a string')
    }
    validated.remote = {
      provider: raw.provider as RemoteProviderType,
      ...(serverUrl !== undefined ? { serverUrl } : {}),
      ...(raw.model !== undefined ? { model: raw.model } : {}),
    }
  }

  if (input.bigBrother !== undefined) {
    if (!input.bigBrother || typeof input.bigBrother !== 'object' || Array.isArray(input.bigBrother)) {
      throw new SyncValidationError('bigBrother credentials must be an object')
    }
    const raw = input.bigBrother as Record<string, unknown>
    if (!isBackendId(raw.provider)) {
      throw new SyncValidationError('bigBrother.provider must be a supported backend id')
    }
    const boolFields = [
      'enabled',
      'delegateAll',
      'escalateOnStuck',
      'escalateOnRepeatedFailures',
      'includeFullScratchpad',
      'autoApplySuggestions',
    ] as const
    for (const field of boolFields) {
      if (typeof raw[field] !== 'boolean') {
        throw new SyncValidationError(`bigBrother.${field} must be a boolean`)
      }
    }
    if (typeof raw.maxRetries !== 'number' || !Number.isInteger(raw.maxRetries) || raw.maxRetries < 0) {
      throw new SyncValidationError('bigBrother.maxRetries must be a non-negative integer')
    }
    if (raw.model !== undefined && typeof raw.model !== 'string') {
      throw new SyncValidationError('bigBrother.model must be a string')
    }
    if (raw.reasoningEffort !== undefined && typeof raw.reasoningEffort !== 'string') {
      throw new SyncValidationError('bigBrother.reasoningEffort must be a string')
    }
    validated.bigBrother = {
      enabled: raw.enabled as boolean,
      provider: raw.provider,
      ...(raw.model !== undefined ? { model: raw.model } : {}),
      ...(raw.reasoningEffort !== undefined ? { reasoningEffort: raw.reasoningEffort } : {}),
      delegateAll: raw.delegateAll as boolean,
      escalateOnStuck: raw.escalateOnStuck as boolean,
      escalateOnRepeatedFailures: raw.escalateOnRepeatedFailures as boolean,
      maxRetries: raw.maxRetries,
      includeFullScratchpad: raw.includeFullScratchpad as boolean,
      autoApplySuggestions: raw.autoApplySuggestions as boolean,
    }
  }

  return validated
}

export async function getSyncableCredentials(
  username: string,
  dependencies: ProfileSyncDependencies = DEFAULT_DEPENDENCIES,
): Promise<SyncableCredentials> {
  const credentials: SyncableCredentials = {}
  const runpod = await readOptionalConfig(username, 'runpod.json', dependencies)
  if (typeof runpod?.apiKey === 'string' && runpod.apiKey.length > 0) {
    credentials.runpod = {
      apiKey: runpod.apiKey,
      endpointId: typeof runpod.endpointId === 'string' ? runpod.endpointId : null,
      templateId: typeof runpod.templateId === 'string' ? runpod.templateId : null,
      gpuType: typeof runpod.gpuType === 'string' ? runpod.gpuType : null,
    }
  }
  const operator = await readOptionalConfig(username, 'operator.json', dependencies)
  const bigBrother = operator?.bigBrotherMode
  if (bigBrother && typeof bigBrother === 'object' && !Array.isArray(bigBrother)) {
    const value = bigBrother as Record<string, unknown>
    credentials.bigBrother = {
      enabled: value.enabled === true,
      provider: typeof value.provider === 'string' ? value.provider : 'claude-code',
      ...(typeof value.model === 'string' ? { model: value.model } : {}),
      ...(typeof value.reasoningEffort === 'string' ? { reasoningEffort: value.reasoningEffort } : {}),
      delegateAll: value.delegateAll === true,
      escalateOnStuck: value.escalateOnStuck !== false,
      escalateOnRepeatedFailures: value.escalateOnRepeatedFailures !== false,
      maxRetries: Number.isInteger(value.maxRetries) ? Number(value.maxRetries) : 1,
      includeFullScratchpad: value.includeFullScratchpad !== false,
      autoApplySuggestions: value.autoApplySuggestions === true,
    }
  }
  const backend = (dependencies.loadBackendConfig ?? loadBackendConfig)(true)
  const remote = backend?.remote
  if (remote && typeof remote === 'object' && !Array.isArray(remote)) {
    credentials.remote = {
      provider: typeof remote.provider === 'string' ? remote.provider : 'runpod',
      serverUrl: typeof remote.serverUrl === 'string' ? remote.serverUrl : '',
      model: typeof remote.model === 'string' ? remote.model : '',
    }
  }
  return credentials
}

export async function applySyncableCredentials(
  username: string,
  credentials: SyncableCredentials,
  dependencies: ProfileSyncDependencies = DEFAULT_DEPENDENCIES,
): Promise<CredentialsApplyResult> {
  const resolveUser = dependencies.getUserByUsername ?? getUserByUsername
  const user = resolveUser(username)
  if (!user || user.role !== 'owner') {
    throw new SyncValidationError('Owner role required to apply synced credentials')
  }
  const validated = validateSyncableCredentials(credentials)
  const saved: string[] = []
  const errors: string[] = []
  const attempt = async (name: string, operation: () => Promise<void>) => {
    try {
      await operation()
      saved.push(name)
    } catch (error) {
      errors.push(`${name}: ${(error as Error).message}`)
    }
  }
  if (validated.runpod) {
    await attempt('runpod', async () => {
      const current = await readOptionalConfig(username, 'runpod.json', dependencies) ?? {}
      await writeConfig(username, 'runpod.json', { ...current, ...validated.runpod }, dependencies, { sensitive: true })
    })
  }
  if (validated.remote) {
    await attempt('remote', async () => {
      if (!dependencies.saveBackendConfig) {
        fs.mkdirSync(systemPaths.etc, { recursive: true })
      }
      const saveRemote = dependencies.saveBackendConfig ?? saveBackendConfig
      saveRemote({ remote: validated.remote })
    })
  }
  if (validated.bigBrother) {
    await attempt('bigBrother', async () => {
      const current = await readOptionalConfig(username, 'operator.json', dependencies) ?? {}
      const existingBigBrother =
        current.bigBrotherMode && typeof current.bigBrotherMode === 'object' && !Array.isArray(current.bigBrotherMode)
          ? (current.bigBrotherMode as Record<string, unknown>)
          : {}
      await writeConfig(
        username,
        'operator.json',
        { ...current, bigBrotherMode: { ...existingBigBrother, ...validated.bigBrother } },
        dependencies,
      )
      ;(dependencies.invalidateOperatorConfig ?? invalidateOperatorConfig)(username)
    })
  }
  return { success: errors.length === 0, saved, errors }
}

interface CollectedProfileFile {
  logicalPath: string
  storageRequest: StorageRequest
}

function collectProfileFiles(
  root: string,
  username: string,
  aesEncrypted: boolean,
): { files: CollectedProfileFile[]; excluded: number } {
  const files: CollectedProfileFile[] = []
  const seen = new Set<string>()
  let excluded = 0
  const roots = [
    { directory: path.join(root, 'persona'), prefix: 'persona' },
    { directory: path.join(root, 'etc'), prefix: 'etc' },
    { directory: path.join(root, 'state'), prefix: 'state' },
  ]
  const walk = (directory: string, prefix: string): void => {
    let dirStat: fs.Stats
    try {
      dirStat = fs.lstatSync(directory)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
      throw error
    }
    if (dirStat.isSymbolicLink()) {
      excluded++
      return
    }
    if (!dirStat.isDirectory()) return

    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (entry.name === '.backups' || entry.name.startsWith('.')) {
        excluded++
        continue
      }
      const fullPath = path.join(directory, entry.name)
      if (entry.isSymbolicLink()) {
        excluded++
        continue
      }
      if (entry.isDirectory()) {
        walk(fullPath, `${prefix}/${entry.name}`)
        continue
      }
      if (!entry.isFile()) continue
      const rawPath = `${prefix}/${entry.name}`
      const logicalPath = aesEncrypted && rawPath.endsWith('.enc')
        ? rawPath.slice(0, -'.enc'.length)
        : rawPath
      if (!isAllowedProfilePath(logicalPath) || seen.has(logicalPath)) {
        excluded++
        continue
      }
      seen.add(logicalPath)
      files.push({ logicalPath, storageRequest: storageRequestForProfileFile(username, logicalPath) })
    }
  }
  for (const item of roots) walk(item.directory, item.prefix)
  files.sort((left, right) => left.logicalPath.localeCompare(right.logicalPath))
  return { files, excluded }
}

function defaultIsAesEncrypted(username: string, profileRoot: string): boolean {
  return getProfileStorageConfig(username)?.encryption?.type === 'aes256' || isProfileEncrypted(profileRoot)
}

export async function exportProfileSyncBundle(
  username: string,
  dependencies: ProfileSyncDependencies = DEFAULT_DEPENDENCIES,
): Promise<ProfileSyncBundle> {
  const root = dependencies.resolveProfileRoot(username)
  if (!root.success || !root.path) throw new Error(root.error || 'Cannot resolve profile root')
  const aesEncrypted = (dependencies.isAesEncrypted ?? defaultIsAesEncrypted)(username, root.path)
  const collected = collectProfileFiles(root.path, username, aesEncrypted)
  if (collected.files.length > MAX_PROFILE_SYNC_FILES) {
    throw new Error(`Profile contains more than ${MAX_PROFILE_SYNC_FILES} supported sync files`)
  }
  const files: ProfileSyncFile[] = []
  let totalSize = 0
  for (const item of collected.files) {
    const read = await dependencies.read(item.storageRequest)
    if (!read.success || read.data === undefined) throw new Error(read.error || `Cannot read ${item.logicalPath}`)
    const content = Buffer.isBuffer(read.data) ? read.data : Buffer.from(read.data)
    if (content.byteLength > MAX_PROFILE_SYNC_FILE_BYTES) {
      throw new Error(`Profile file exceeds ${MAX_PROFILE_SYNC_FILE_BYTES} bytes: ${item.logicalPath}`)
    }
    totalSize += content.byteLength
    if (totalSize > MAX_PROFILE_SYNC_BUNDLE_BYTES) {
      throw new Error(`Profile bundle exceeds ${MAX_PROFILE_SYNC_BUNDLE_BYTES} bytes`)
    }
    const extension = path.posix.extname(item.logicalPath).toLowerCase()
    const isBase64 = !TEXT_EXTENSIONS.has(extension)
    if (!isBase64 && !Buffer.from(content.toString('utf8'), 'utf8').equals(content)) {
      throw new Error(`Profile text file is not valid UTF-8: ${item.logicalPath}`)
    }
    files.push({
      path: item.logicalPath,
      content: isBase64 ? content.toString('base64') : content.toString('utf8'),
      isBase64: isBase64 || undefined,
    })
  }
  return validateProfileSyncBundle({
    version: PROFILE_SYNC_BUNDLE_VERSION,
    exportedAt: new Date().toISOString(),
    username,
    files,
    stats: { totalFiles: files.length, totalSize, excludedFiles: collected.excluded },
  })
}
