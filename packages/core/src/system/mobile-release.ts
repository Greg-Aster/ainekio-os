import fs from 'node:fs'
import path from 'node:path'

import { systemPaths } from '../storage/path-builder.js'

const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const CHECKSUM_PATTERN = /^[a-f0-9]{64}$/i
const OPEN_NOFOLLOW_FLAGS = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0)
const RELEASE_FIELDS = new Set([
  'version',
  'versionCode',
  'releaseDate',
  'releaseNotes',
  'minAndroidVersion',
  'fileSize',
  'checksum',
])

interface MobileReleaseMetadata {
  version: string
  versionCode: number
  releaseDate: string
  releaseNotes: string
  minAndroidVersion: number
  fileSize: number
  checksum?: string
}

export interface MobileRelease extends MobileReleaseMetadata {
  apkPath: string
}

export class MobileReleaseError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 500) {
    super(message)
    this.name = 'MobileReleaseError'
  }
}

function requireObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new MobileReleaseError('Mobile release metadata must be a JSON object', 500)
  }
  return value as Record<string, unknown>
}

function requireString(record: Record<string, unknown>, field: string): string {
  const value = record[field]
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new MobileReleaseError(`Mobile release ${field} must be a non-empty string`, 500)
  }
  return value.trim()
}

function requirePositiveInteger(record: Record<string, unknown>, field: string): number {
  const value = record[field]
  if (!Number.isInteger(value) || (value as number) <= 0) {
    throw new MobileReleaseError(`Mobile release ${field} must be a positive integer`, 500)
  }
  return value as number
}

function parseMetadata(value: unknown): Omit<MobileReleaseMetadata, 'fileSize'> & { fileSize?: number } {
  const record = requireObject(value)
  const unknownFields = Object.keys(record).filter(field => !RELEASE_FIELDS.has(field))
  if (unknownFields.length > 0) {
    throw new MobileReleaseError(`Mobile release metadata contains unsupported fields: ${unknownFields.join(', ')}`, 500)
  }

  const version = requireString(record, 'version')
  if (!VERSION_PATTERN.test(version)) {
    throw new MobileReleaseError('Mobile release version must use semantic version syntax', 500)
  }

  const releaseDate = requireString(record, 'releaseDate')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(releaseDate) || Number.isNaN(Date.parse(`${releaseDate}T00:00:00Z`))) {
    throw new MobileReleaseError('Mobile release releaseDate must use YYYY-MM-DD syntax', 500)
  }

  const checksum = record.checksum
  if (checksum !== undefined && (typeof checksum !== 'string' || !CHECKSUM_PATTERN.test(checksum))) {
    throw new MobileReleaseError('Mobile release checksum must be a SHA-256 hex digest', 500)
  }

  const declaredSize = record.fileSize
  if (declaredSize !== undefined && (!Number.isInteger(declaredSize) || (declaredSize as number) <= 0)) {
    throw new MobileReleaseError('Mobile release fileSize must be a positive integer', 500)
  }

  return {
    version,
    versionCode: requirePositiveInteger(record, 'versionCode'),
    releaseDate,
    releaseNotes: requireString(record, 'releaseNotes'),
    minAndroidVersion: requirePositiveInteger(record, 'minAndroidVersion'),
    fileSize: declaredSize as number | undefined,
    checksum: checksum as string | undefined,
  }
}

function resolveReleasesDirectory(): string {
  let realDir: string
  try {
    realDir = fs.realpathSync(systemPaths.mobileReleases)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new MobileReleaseError('No mobile release has been published', 404)
    }
    console.error('[mobile-release] Failed to resolve mobile release directory:', error)
    throw new MobileReleaseError('Mobile release storage is unavailable', 500)
  }

  let dirStat: fs.Stats
  try {
    dirStat = fs.statSync(realDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new MobileReleaseError('No mobile release has been published', 404)
    }
    console.error('[mobile-release] Failed to inspect mobile release directory:', error)
    throw new MobileReleaseError('Mobile release storage is unavailable', 500)
  }

  if (!dirStat.isDirectory()) {
    throw new MobileReleaseError('Mobile release storage is invalid', 500)
  }

  return realDir
}

function assertSafeReleaseFile(
  filePath: string,
  releasesDirReal: string,
  missingMessage: string,
  label: string,
): { realPath: string; stats: fs.Stats } {
  let stats: fs.Stats
  try {
    stats = fs.lstatSync(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new MobileReleaseError(missingMessage, 404)
    }
    console.error(`[mobile-release] Failed to stat ${label}:`, error)
    throw new MobileReleaseError(`${label} is unreadable`, 500)
  }

  if (stats.isSymbolicLink() || !stats.isFile()) {
    throw new MobileReleaseError(`${label} must be a regular file`, 500)
  }

  let realPath: string
  try {
    realPath = fs.realpathSync(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new MobileReleaseError(missingMessage, 404)
    }
    console.error(`[mobile-release] Failed to resolve ${label}:`, error)
    throw new MobileReleaseError(`${label} is unreadable`, 500)
  }

  const relative = path.relative(releasesDirReal, realPath)
  if (
    !relative
    || relative.startsWith('..')
    || path.isAbsolute(relative)
    || !realPath.startsWith(`${releasesDirReal}${path.sep}`)
  ) {
    throw new MobileReleaseError(`${label} resolves outside the mobile release directory`, 500)
  }

  return { realPath, stats }
}

export function loadLatestMobileRelease(): MobileRelease {
  const releasesDirReal = resolveReleasesDirectory()
  const versionPath = path.join(releasesDirReal, 'version.json')
  const { realPath: versionRealPath } = assertSafeReleaseFile(
    versionPath,
    releasesDirReal,
    'No mobile release has been published',
    'Mobile release metadata',
  )

  let versionText: string
  let versionFd: number | null = null
  try {
    versionFd = fs.openSync(versionRealPath, OPEN_NOFOLLOW_FLAGS)
    const fdStats = fs.fstatSync(versionFd)
    if (!fdStats.isFile()) {
      throw new MobileReleaseError('Mobile release metadata must be a regular file', 500)
    }
    versionText = fs.readFileSync(versionFd, 'utf8')
  } catch (error) {
    if (error instanceof MobileReleaseError) throw error
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') {
      throw new MobileReleaseError('No mobile release has been published', 404)
    }
    if (code === 'ELOOP') {
      throw new MobileReleaseError('Mobile release metadata must be a regular file', 500)
    }
    console.error('[mobile-release] Failed to read version metadata:', error)
    throw new MobileReleaseError('Mobile release metadata is unreadable', 500)
  } finally {
    if (versionFd !== null) {
      try {
        fs.closeSync(versionFd)
      } catch {
        // Ignore close errors
      }
    }
  }

  let raw: unknown
  try {
    raw = JSON.parse(versionText)
  } catch (error) {
    console.error('[mobile-release] Failed to parse version metadata:', error)
    throw new MobileReleaseError('Mobile release metadata is unreadable', 500)
  }

  const metadata = parseMetadata(raw)
  const apkPath = path.join(releasesDirReal, `metahuman-${metadata.version}.apk`)
  const { realPath: apkRealPath, stats: apkStats } = assertSafeReleaseFile(
    apkPath,
    releasesDirReal,
    `Mobile release ${metadata.version} APK is missing`,
    'Mobile release APK',
  )

  const fileSize = apkStats.size
  if (metadata.fileSize !== undefined && metadata.fileSize !== fileSize) {
    throw new MobileReleaseError(
      `Mobile release ${metadata.version} size does not match version metadata`,
      500,
    )
  }

  return {
    ...metadata,
    fileSize,
    apkPath: apkRealPath,
  }
}

export async function openMobileReleaseApkStream(
  requestedVersion?: string,
): Promise<{ release: MobileRelease; size: number; stream: fs.ReadStream }> {
  if (requestedVersion !== undefined && !VERSION_PATTERN.test(requestedVersion)) {
    throw new MobileReleaseError('Requested mobile version must use semantic version syntax', 400)
  }

  const release = loadLatestMobileRelease()
  if (requestedVersion !== undefined && requestedVersion !== release.version) {
    throw new MobileReleaseError(`Mobile release ${requestedVersion} is not available`, 404)
  }

  let fh: fs.promises.FileHandle | null = null
  try {
    fh = await fs.promises.open(release.apkPath, OPEN_NOFOLLOW_FLAGS)
    const stats = await fh.stat()
    if (!stats.isFile()) {
      throw new MobileReleaseError('Mobile release APK must be a regular file', 500)
    }
    if (stats.size !== release.fileSize) {
      throw new MobileReleaseError(
        `Mobile release ${release.version} size does not match version metadata`,
        500,
      )
    }
    const stream = fh.createReadStream({ autoClose: true })
    fh = null
    return {
      release,
      size: stats.size,
      stream,
    }
  } catch (error) {
    if (fh) {
      await fh.close().catch(() => {})
    }
    if (error instanceof MobileReleaseError) {
      throw error
    }
    const code = (error as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') {
      throw new MobileReleaseError(`Mobile release ${release.version} APK is missing`, 404)
    }
    if (code === 'ELOOP') {
      throw new MobileReleaseError('Mobile release APK must be a regular file', 500)
    }
    console.error('[mobile-release] Failed to open APK stream:', error)
    throw new MobileReleaseError('Failed to read mobile release APK', 500)
  }
}
