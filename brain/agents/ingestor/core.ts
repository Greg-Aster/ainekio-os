/** Finite, profile-scoped generic inbox ingestion. */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import {
  acquireLock,
  assertProfileMemoryAvailable,
  audit,
  auditAction,
  captureEventWithDetails,
  getTargetUser,
  getUserContext,
  storageClient,
  withUserContext,
  type CaptureResult,
} from '@metahuman/core'
import type { AgentContext, AgentInput, AgentResult } from '@metahuman/agent-runtime'

const DEFAULT_CHUNK_CHARS = 2_000
const MAX_CHUNK_CHARS = 50_000
export const MAX_CHUNKS_PER_FILE = 500
export const MAX_FILE_BYTES = 1_000_000
const MAX_FILES_PER_RUN = 1_000
const SUPPORTED_INGESTOR_EXTENSIONS = ['.json', '.md', '.txt'] as const

const SUPPORTED_EXTENSIONS = new Set<string>(SUPPORTED_INGESTOR_EXTENSIONS)

export interface IngestorOptions {
  username?: string
  maxChars?: number
  limit?: number
  signal?: AbortSignal
}

type IngestedChunkStatus = 'created' | 'deduplicated' | 'failed'

interface IngestedChunkOutcome {
  index: number
  total: number
  status: IngestedChunkStatus
  idempotencyKey: string
  eventId?: string
  filePath?: string
  error?: string
}

interface IngestedFileOutcome {
  file: string
  status: 'processed' | 'failed'
  bytes: number
  contentHash?: string
  archivePath?: string
  chunks: IngestedChunkOutcome[]
  warnings: string[]
  error?: string
}

export interface IngestorResult {
  success: boolean
  username?: string
  filesDiscovered: number
  filesProcessed: number
  filesFailed: number
  chunksCreated: number
  chunksDeduplicated: number
  outcomes: IngestedFileOutcome[]
  errors: string[]
}

export interface IngestorInboxStorage {
  assertReady(username?: string): void
  listFiles(username?: string): Promise<string[]>
  readFile(fileName: string, username?: string): Promise<{ data: Buffer; mtime: Date }>
  archiveFile(
    fileName: string,
    archiveRelativePath: string,
    sourceHash: string,
    username?: string,
  ): Promise<void>
}

export interface IngestorDependencies {
  captureEvent: (content: string, options: Parameters<typeof captureEventWithDetails>[1]) => CaptureResult
  inboxStorage: IngestorInboxStorage
  recordAction: typeof auditAction
  now: () => Date
}

function resolveEffectiveUsername(username?: string): string {
  const explicit = typeof username === 'string' ? username.trim() : ''
  if (explicit) return explicit
  const active = getUserContext()?.username?.trim() || ''
  if (active && active !== 'anonymous') return active
  throw new Error('Ingestor requires an authenticated profile username')
}

const DEFAULT_INBOX_STORAGE: IngestorInboxStorage = {
  assertReady(username?: string): void {
    const resolvedUsername = resolveEffectiveUsername(username)
    const resolved = storageClient.resolvePath({
      username: resolvedUsername,
      category: 'memory',
      subcategory: 'inbox',
    })
    if (!resolved.success || !resolved.path) {
      throw new Error(resolved.error || 'Cannot resolve the profile memory inbox')
    }
    if (resolved.usingFallback) {
      throw new Error(
        `Ingestor blocked: profile is in read-only fallback mode (${resolved.error || 'primary storage unavailable'})`,
      )
    }
    const status = storageClient.status(resolvedUsername)
    if (!status.available) {
      throw new Error(status.error || `Profile storage is unavailable for "${resolvedUsername}"`)
    }
    assertProfileMemoryAvailable(resolvedUsername)
  },

  async listFiles(username?: string): Promise<string[]> {
    const resolvedUsername = resolveEffectiveUsername(username)
    const listed = await storageClient.list({
      username: resolvedUsername,
      category: 'memory',
      subcategory: 'inbox',
    })
    if (!listed.success) {
      throw new Error(listed.error || 'Cannot list the profile memory inbox')
    }
    const candidates: string[] = []
    for (const name of listed.files ?? []) {
      if (!name || name === '_archive') continue
      const entryPath = storageClient.resolvePath({
        username: resolvedUsername,
        category: 'memory',
        subcategory: 'inbox',
        relativePath: name,
      })
      if (!entryPath.success || !entryPath.path) continue
      try {
        if (fs.lstatSync(entryPath.path).isDirectory()) continue
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') continue
      }
      candidates.push(name)
    }
    return candidates.sort((left, right) => left.localeCompare(right))
  },

  async readFile(fileName: string, username?: string): Promise<{ data: Buffer; mtime: Date }> {
    const resolvedUsername = resolveEffectiveUsername(username)
    const resolved = storageClient.resolvePath({
      username: resolvedUsername,
      category: 'memory',
      subcategory: 'inbox',
      relativePath: fileName,
    })
    if (!resolved.success || !resolved.path) {
      throw new Error(resolved.error || `Cannot resolve inbox file: ${fileName}`)
    }
    for (const candidate of [`${resolved.path}.enc`, resolved.path]) {
      try {
        const stat = fs.lstatSync(candidate)
        if (!stat.isFile()) {
          throw new Error(`${fileName} is not a regular file`)
        }
        const maxPhysicalBytes = candidate.endsWith('.enc')
          ? MAX_FILE_BYTES * 2 + 4096
          : MAX_FILE_BYTES
        if (stat.size > maxPhysicalBytes) {
          throw new Error(`${fileName} exceeds the ${MAX_FILE_BYTES}-byte ingestion limit`)
        }
        break
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue
        throw error
      }
    }

    const read = await storageClient.read({
      username: resolvedUsername,
      category: 'memory',
      subcategory: 'inbox',
      relativePath: fileName,
    })
    if (!read.success || read.data === undefined) {
      throw new Error(read.error || `Cannot read inbox file: ${fileName}`)
    }
    const data = Buffer.isBuffer(read.data) ? read.data : Buffer.from(read.data, 'utf8')
    const physicalStat = read.path ? fs.statSync(read.path) : undefined
    if (physicalStat && !physicalStat.isFile()) {
      throw new Error(`${fileName} is not a regular file`)
    }
    return {
      data,
      mtime: physicalStat?.mtime ?? new Date(),
    }
  },

  async archiveFile(
    fileName: string,
    archiveRelativePath: string,
    sourceHash: string,
    username?: string,
  ): Promise<void> {
    const resolvedUsername = resolveEffectiveUsername(username)
    const currentRead = await storageClient.read({
      username: resolvedUsername,
      category: 'memory',
      subcategory: 'inbox',
      relativePath: fileName,
    })
    if (!currentRead.success || currentRead.data === undefined) {
      throw new Error(currentRead.error || `Cannot verify ${fileName} before archiving`)
    }
    const currentBuffer = Buffer.isBuffer(currentRead.data)
      ? currentRead.data
      : Buffer.from(currentRead.data, 'utf8')
    if (hashBuffer(currentBuffer) !== sourceHash) {
      throw new Error(`${fileName} changed while it was being ingested`)
    }

    const archiveRequest = {
      username: resolvedUsername,
      category: 'memory' as const,
      subcategory: 'inbox',
      relativePath: archiveRelativePath,
    }
    if (storageClient.exists(archiveRequest)) {
      const existingRead = await storageClient.read(archiveRequest)
      if (!existingRead.success || existingRead.data === undefined) {
        throw new Error(
          existingRead.error || `Cannot verify existing archive ${path.basename(archiveRelativePath)}`,
        )
      }
      const existingBuffer = Buffer.isBuffer(existingRead.data)
        ? existingRead.data
        : Buffer.from(existingRead.data, 'utf8')
      if (hashBuffer(existingBuffer) !== sourceHash) {
        throw new Error(`Archive collision at ${path.basename(archiveRelativePath)}`)
      }
    } else {
      const write = await storageClient.write({
        ...archiveRequest,
        data: currentBuffer,
      })
      if (!write.success) {
        throw new Error(write.error || `Cannot archive ${fileName}`)
      }
    }

    const removed = await storageClient.delete({
      username: resolvedUsername,
      category: 'memory',
      subcategory: 'inbox',
      relativePath: fileName,
    })
    if (!removed.success) {
      throw new Error(removed.error || `Cannot remove archived inbox file ${fileName}`)
    }
  },
}

const DEFAULT_DEPENDENCIES: IngestorDependencies = {
  captureEvent: captureEventWithDetails,
  inboxStorage: DEFAULT_INBOX_STORAGE,
  recordAction: auditAction,
  now: () => new Date(),
}

interface InboxFile {
  content: string
  contentHash: string
  sourceHash: string
  bytes: number
  timestamp: string
}

function emptyResult(username?: string): IngestorResult {
  return {
    success: false,
    username,
    filesDiscovered: 0,
    filesProcessed: 0,
    filesFailed: 0,
    chunksCreated: 0,
    chunksDeduplicated: 0,
    outcomes: [],
    errors: [],
  }
}

function positiveInteger(value: unknown, field: string, maximum: number): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0 || value > maximum) {
    throw new Error(`${field} must be a positive integer no greater than ${maximum}`)
  }
  return value
}

export function parseIngestorOptions(
  args: string[] = [],
  structured: Record<string, unknown> = {},
): Pick<IngestorOptions, 'limit' | 'maxChars'> {
  const parsed: Pick<IngestorOptions, 'limit' | 'maxChars'> = {
    limit: positiveInteger(structured.limit, 'limit', MAX_FILES_PER_RUN),
    maxChars: positiveInteger(structured.maxChars, 'maxChars', MAX_CHUNK_CHARS),
  }

  for (const argument of args) {
    if (argument === '--') continue
    const match = /^--(limit|max-chars)=(.+)$/.exec(argument)
    if (!match) throw new Error(`Unknown ingestor option: ${argument}`)
    const value = Number(match[2])
    if (match[1] === 'limit') parsed.limit = positiveInteger(value, 'limit', MAX_FILES_PER_RUN)
    else parsed.maxChars = positiveInteger(value, 'maxChars', MAX_CHUNK_CHARS)
  }

  return parsed
}

function hashBuffer(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex')
}

function decodeUtf8(buffer: Buffer, fileName: string): string {
  if (buffer.includes(0)) throw new Error(`${fileName} contains binary data`)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer)
  } catch {
    throw new Error(`${fileName} is not valid UTF-8 text`)
  }
}

async function readInboxFile(
  fileName: string,
  username: string | undefined,
  inboxStorage: IngestorInboxStorage,
): Promise<InboxFile> {
  const extension = path.extname(fileName).toLowerCase()
  if (!SUPPORTED_EXTENSIONS.has(extension)) {
    throw new Error(
      `${fileName} has unsupported extension ${extension || '(none)'}; supported extensions: ${SUPPORTED_INGESTOR_EXTENSIONS.join(', ')}`,
    )
  }

  const { data: source, mtime } = await inboxStorage.readFile(fileName, username)
  if (source.byteLength > MAX_FILE_BYTES) {
    throw new Error(`${fileName} exceeds the ${MAX_FILE_BYTES}-byte ingestion limit`)
  }
  const decoded = decodeUtf8(source, fileName)
  let content = decoded
  if (extension === '.json') {
    let parsed: unknown
    try {
      parsed = JSON.parse(decoded)
    } catch (error) {
      throw new Error(`${fileName} contains malformed JSON: ${(error as Error).message}`)
    }
    content = typeof parsed === 'string'
      ? parsed
      : parsed && typeof parsed === 'object' && typeof (parsed as { content?: unknown }).content === 'string'
        ? (parsed as { content: string }).content
        : JSON.stringify(parsed, null, 2)
  }

  if (!content.trim()) throw new Error(`${fileName} contains no ingestible text`)

  return {
    content,
    contentHash: hashBuffer(content),
    sourceHash: hashBuffer(source),
    bytes: source.byteLength,
    timestamp: mtime.toISOString(),
  }
}

export function chunkText(text: string, maxChars = DEFAULT_CHUNK_CHARS): string[] {
  positiveInteger(maxChars, 'maxChars', MAX_CHUNK_CHARS)
  const total = Math.ceil(text.length / maxChars)
  if (total > MAX_CHUNKS_PER_FILE) {
    throw new Error(`Content requires ${total} chunks; maximum is ${MAX_CHUNKS_PER_FILE}`)
  }
  const chunks: string[] = []
  for (let offset = 0; offset < text.length; offset += maxChars) {
    chunks.push(text.slice(offset, offset + maxChars))
  }
  return chunks
}

function idempotencyKey(fileName: string, contentHash: string, index: number, total: number): string {
  const identity = `${fileName}\0${contentHash}\0${index}\0${total}`
  return `ingestor:${hashBuffer(identity)}`
}

function archiveName(fileName: string, sourceHash: string): string {
  const extension = path.extname(fileName)
  const stem = path.basename(fileName, extension)
  return `${stem}.${sourceHash.slice(0, 12)}${extension}`
}

function failedFile(file: string, error: unknown, partial: Partial<IngestedFileOutcome> = {}): IngestedFileOutcome {
  return {
    file,
    status: 'failed',
    bytes: partial.bytes ?? 0,
    contentHash: partial.contentHash,
    chunks: partial.chunks ?? [],
    warnings: partial.warnings ?? [],
    error: error instanceof Error ? error.message : String(error),
  }
}

async function ingestFile(
  fileName: string,
  options: Pick<IngestorOptions, 'username' | 'maxChars' | 'signal'> = {},
  dependencies: IngestorDependencies = DEFAULT_DEPENDENCIES,
): Promise<IngestedFileOutcome> {
  let source: InboxFile
  try {
    source = await readInboxFile(fileName, options.username, dependencies.inboxStorage)
  } catch (error) {
    return failedFile(fileName, error)
  }

  let chunks: string[]
  try {
    chunks = chunkText(source.content, options.maxChars ?? DEFAULT_CHUNK_CHARS)
  } catch (error) {
    return failedFile(fileName, error, { bytes: source.bytes, contentHash: source.contentHash })
  }

  const outcomes: IngestedChunkOutcome[] = []
  const warnings: string[] = []
  for (let index = 0; index < chunks.length; index += 1) {
    if (options.signal?.aborted) {
      return failedFile(fileName, options.signal.reason || new DOMException('Ingestion cancelled', 'AbortError'), {
        bytes: source.bytes,
        contentHash: source.contentHash,
        chunks: outcomes,
        warnings,
      })
    }

    const key = idempotencyKey(fileName, source.contentHash, index, chunks.length)
    try {
      const capture = dependencies.captureEvent(chunks[index], {
        ...(options.username ? { username: options.username } : {}),
        type: 'observation',
        timestamp: source.timestamp,
        idempotencyKey: key,
        tags: ['ingested', 'inbox'],
        links: [{
          type: 'source',
          target: chunks.length > 1 ? `${fileName} [${index + 1}/${chunks.length}]` : fileName,
        }],
        metadata: {
          sourceFile: fileName,
          sourceHash: source.sourceHash,
          contentHash: source.contentHash,
          chunkIndex: index + 1,
          chunkTotal: chunks.length,
        },
      })
      const status: IngestedChunkStatus = capture.deduplicated ? 'deduplicated' : 'created'
      outcomes.push({
        index: index + 1,
        total: chunks.length,
        status,
        idempotencyKey: key,
        eventId: capture.eventId,
        filePath: capture.filePath || undefined,
      })
      dependencies.recordAction({
        skill: 'ingestor:capture',
        inputs: { file: fileName, chunk: index + 1, total: chunks.length, idempotencyKey: key },
        success: true,
        output: { eventId: capture.eventId, status, path: capture.filePath },
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      outcomes.push({
        index: index + 1,
        total: chunks.length,
        status: 'failed',
        idempotencyKey: key,
        error: message,
      })
      dependencies.recordAction({
        skill: 'ingestor:capture',
        inputs: { file: fileName, chunk: index + 1, total: chunks.length, idempotencyKey: key },
        success: false,
        error: message,
      })
      return failedFile(fileName, error, {
        bytes: source.bytes,
        contentHash: source.contentHash,
        chunks: outcomes,
        warnings,
      })
    }
  }

  const archiveRelativePath = path.posix.join(
    '_archive',
    dependencies.now().toISOString().slice(0, 10),
    archiveName(fileName, source.sourceHash),
  )
  try {
    await dependencies.inboxStorage.archiveFile(
      fileName,
      archiveRelativePath,
      source.sourceHash,
      options.username,
    )
    dependencies.recordAction({
      skill: 'ingestor:archive',
      inputs: { source: fileName, sourceHash: source.sourceHash },
      success: true,
      output: { archivePath: archiveRelativePath, chunks: chunks.length },
    })
  } catch (error) {
    dependencies.recordAction({
      skill: 'ingestor:archive',
      inputs: { source: fileName, sourceHash: source.sourceHash },
      success: false,
      error: error instanceof Error ? error.message : String(error),
    })
    return failedFile(fileName, error, {
      bytes: source.bytes,
      contentHash: source.contentHash,
      chunks: outcomes,
      warnings,
    })
  }

  return {
    file: fileName,
    status: 'processed',
    bytes: source.bytes,
    contentHash: source.contentHash,
    archivePath: archiveRelativePath,
    chunks: outcomes,
    warnings,
  }
}

export async function processInbox(
  options: Pick<IngestorOptions, 'username' | 'limit' | 'maxChars' | 'signal'> = {},
  dependencies: IngestorDependencies = DEFAULT_DEPENDENCIES,
): Promise<IngestorResult> {
  const limit = positiveInteger(options.limit, 'limit', MAX_FILES_PER_RUN)
  const maxChars = positiveInteger(options.maxChars, 'maxChars', MAX_CHUNK_CHARS) ?? DEFAULT_CHUNK_CHARS
  const result = emptyResult(options.username)
  if (options.signal?.aborted) {
    const reason = options.signal.reason instanceof Error
      ? options.signal.reason.message
      : 'Ingestion cancelled'
    result.errors.push(reason)
    return result
  }

  dependencies.inboxStorage.assertReady(options.username)
  const discovered = await dependencies.inboxStorage.listFiles(options.username)
  const files = limit === undefined ? discovered : discovered.slice(0, limit)
  result.filesDiscovered = discovered.length

  const cancellationErrors: string[] = []
  for (const fileName of files) {
    if (options.signal?.aborted) {
      const reason = options.signal.reason instanceof Error
        ? options.signal.reason.message
        : 'Ingestion cancelled'
      cancellationErrors.push(reason)
      break
    }
    const outcome = await ingestFile(
      fileName,
      { username: options.username, maxChars, signal: options.signal },
      dependencies,
    )
    result.outcomes.push(outcome)
    if (options.signal?.aborted) {
      break
    }
  }

  result.filesProcessed = result.outcomes.filter(outcome => outcome.status === 'processed').length
  result.filesFailed = result.outcomes.filter(outcome => outcome.status === 'failed').length
  result.chunksCreated = result.outcomes.flatMap(outcome => outcome.chunks)
    .filter(outcome => outcome.status === 'created').length
  result.chunksDeduplicated = result.outcomes.flatMap(outcome => outcome.chunks)
    .filter(outcome => outcome.status === 'deduplicated').length
  const outcomeErrors = result.outcomes.flatMap(outcome => outcome.error ? [`${outcome.file}: ${outcome.error}`] : [])
  result.errors = [...outcomeErrors, ...cancellationErrors]
  result.success = result.filesFailed === 0 && cancellationErrors.length === 0
  return result
}

export async function runIngestor(options: IngestorOptions = {}): Promise<IngestorResult> {
  const result = emptyResult(options.username)
  let target: ReturnType<typeof getTargetUser>
  try {
    positiveInteger(options.limit, 'limit', MAX_FILES_PER_RUN)
    positiveInteger(options.maxChars, 'maxChars', MAX_CHUNK_CHARS)
    if (options.username !== undefined && !options.username.trim()) {
      throw new Error('Ingestor requires a non-empty authenticated profile username')
    }
    target = getTargetUser({ username: options.username?.trim() })
    if (!target) throw new Error('Ingestor requires an explicit or active authenticated profile')
    if (target.role === 'guest' || target.username.trim().toLowerCase() === 'guest') {
      throw new Error('Guest profiles cannot run inbox ingestion')
    }
  } catch (error) {
    result.errors.push(error instanceof Error ? error.message : String(error))
    return result
  }

  result.username = target.username
  const lockName = `ingestor-${hashBuffer(target.username).slice(0, 16)}`
  let lock: ReturnType<typeof acquireLock> | undefined
  try {
    lock = acquireLock(lockName, { exitOnSignal: false })
    audit({
      level: 'info',
      category: 'action',
      event: 'agent_cycle_started',
      details: { agent: 'ingestor', mode: 'profile-scoped', username: target.username },
      actor: 'agent',
    })
    const processed = await withUserContext(
      { userId: target.userId, username: target.username, role: target.role },
      () => processInbox({ ...options, username: target.username }),
    )
    processed.username = target.username
    audit({
      level: processed.success ? 'info' : 'error',
      category: 'action',
      event: processed.success ? 'agent_cycle_completed' : 'agent_cycle_failed',
      details: {
        agent: 'ingestor',
        mode: 'profile-scoped',
        username: target.username,
        filesProcessed: processed.filesProcessed,
        filesFailed: processed.filesFailed,
        errors: processed.errors,
      },
      actor: 'agent',
    })
    return processed
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    result.errors.push(message)
    audit({
      level: 'error',
      category: 'action',
      event: 'agent_cycle_failed',
      details: { agent: 'ingestor', mode: 'profile-scoped', username: target.username, error: message },
      actor: 'agent',
    })
    return result
  } finally {
    lock?.release()
  }
}

export async function run(ctx: AgentContext, input: AgentInput): Promise<AgentResult> {
  const startedAt = Date.now()
  try {
    const username = typeof ctx.username === 'string' ? ctx.username.trim() : ''
    if (!username || username === 'anonymous' || username.toLowerCase() === 'guest') {
      throw new Error('Ingestor requires an explicit non-empty authenticated username')
    }
    const parsed = parseIngestorOptions(input.args, input.options)
    const result = await runIngestor({ ...parsed, username, signal: ctx.signal })
    return {
      success: result.success,
      data: result,
      error: result.errors.length > 0 ? result.errors.join('; ') : undefined,
      errors: result.errors,
      duration: Date.now() - startedAt,
      itemsProcessed: result.filesProcessed,
    }
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      duration: Date.now() - startedAt,
    }
  }
}
