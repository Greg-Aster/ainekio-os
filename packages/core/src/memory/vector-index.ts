import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import Database from 'better-sqlite3'
import { audit } from '../system/audit.js'
import { getUserContext } from '../storage/context.js'
import { ENCRYPTED_EXTENSION, getCachedKey, isProfileUnlocked } from '../security/encryption.js'
import { assertProfileMemoryAvailable } from '../system/locks.js'
import { getDefaultProfilePath } from '../storage/path-builder.js'
import { profileDataCodec, storageClient } from '../storage/storage-client.js'
import { cosineSimilarity } from '../models/embeddings.js'
import { extractMemoryContent, type ContentMode } from './memory-content-filter.js'
import { scanEpisodicMemoryRecords } from './memory.js'
import { callEmbeddings, isEmbeddingServiceAvailable } from '../models/model-router.js'
import { ROOT } from '../storage/paths.js'
import { getProfileStorageConfig } from '../auth/users.js'

// ============================================================================
// Index Content Mode Configuration
// ============================================================================

/**
 * Load the index content mode from embeddings.json
 * Controls what content types are included in the vector index
 */
function loadIndexContentMode(): ContentMode {
  try {
    const embeddingsPath = path.join(ROOT, 'etc', 'embeddings.json')
    const config = JSON.parse(fs.readFileSync(embeddingsPath, 'utf-8'))
    const mode = config.indexContentMode || 'user'
    if (['user', 'all', 'agent'].includes(mode)) {
      return mode as ContentMode
    }
  } catch {
    console.warn('[vector-index] Could not load indexContentMode, using default "user"')
  }
  return 'user'
}

interface ResolvedMemoryPaths {
  username: string
  profileRoot: string
  usingFallback: boolean
  fallbackReason?: string
  episodic: string
  tasks: string
  semantic: string
  indexDir: string
  functions: string
}

function resolveIndexUsername(username?: string): string {
  const explicit = typeof username === 'string' ? username.trim() : ''
  if (explicit) return explicit
  const ctx = getUserContext()
  if (ctx?.username && ctx.username !== 'anonymous') {
    return ctx.username
  }
  throw new Error('Cannot resolve memory paths via storage router')
}

/**
 * Resolve user-specific memory paths via storage router without creating directories.
 * @param username - Optional explicit username (use when context isn't available, e.g., CLI)
 */
function resolveMemoryPaths(username?: string): ResolvedMemoryPaths {
  const resolvedUsername = resolveIndexUsername(username)
  const episodicResult = storageClient.resolvePath({ username: resolvedUsername, category: 'memory', subcategory: 'episodic' })
  const tasksResult = storageClient.resolvePath({ username: resolvedUsername, category: 'memory', subcategory: 'tasks' })
  const semanticResult = storageClient.resolvePath({ username: resolvedUsername, category: 'memory', subcategory: 'semantic' })
  const functionsResult = storageClient.resolvePath({ username: resolvedUsername, category: 'memory', subcategory: 'functions' })
  const indexResult = storageClient.resolvePath({ username: resolvedUsername, category: 'memory', subcategory: 'index' })

  if (!episodicResult.success || !tasksResult.success || !indexResult.success || !indexResult.profileRoot) {
    throw new Error(indexResult.error || episodicResult.error || 'Cannot resolve memory paths via storage router')
  }

  return {
    username: resolvedUsername,
    profileRoot: indexResult.profileRoot,
    usingFallback: Boolean(indexResult.usingFallback),
    fallbackReason: indexResult.error,
    episodic: episodicResult.path!,
    tasks: tasksResult.path!,
    semantic: semanticResult.path || path.join(indexResult.profileRoot, 'memory', 'semantic'),
    indexDir: indexResult.path!,
    functions: functionsResult.path || path.join(indexResult.profileRoot, 'memory', 'functions'),
  }
}

/**
 * Verify profile encryption readiness and return a key fingerprint for cache validation.
 * Evicts any cached index immediately if the profile is locked.
 */
function verifyProfileIndexAccess(username: string, profileRoot: string): string {
  const storageConfig = getProfileStorageConfig(username)
  if (storageConfig?.encryption?.type !== 'aes256') {
    return 'plaintext'
  }
  const aesRoot = storageConfig.path ? profileRoot : getDefaultProfilePath(username)
  if (!isProfileUnlocked(aesRoot)) {
    indexCache = null
    throw new Error('Profile is locked. Please unlock with your encryption password.')
  }
  const key = getCachedKey(aesRoot)
  if (!key) {
    indexCache = null
    throw new Error('Profile is locked. Please unlock first.')
  }
  return createHash('sha256').update(key).digest('hex')
}

function assertIndexWritable(paths: ResolvedMemoryPaths): string {
  if (paths.usingFallback) {
    throw new Error(
      `Write blocked: profile is in read-only fallback mode (${paths.fallbackReason || 'primary storage unavailable'})`,
    )
  }
  assertProfileMemoryAvailable(paths.username)
  return verifyProfileIndexAccess(paths.username, paths.profileRoot)
}

/**
 * Vector Index Module - Semantic Search
 *
 * All index files resolve through the profile-aware storage owner. Callers must
 * provide a username or establish user context before reading or writing memory.
 */

export interface VectorIndexItem {
  id: string
  path: string
  type: 'episodic' | 'task' | 'function'
  memoryType?: string
  role?: string
  source?: string
  sleepSessionId?: string
  timestamp?: string
  text: string
  vector: number[]
}

export interface VectorIndexMeta {
  model: string
  provider: string  // 'llama-cpp', 'ollama', etc.
  createdAt: string
  items: number
  dimensions?: number
}

export interface VectorIndexFile {
  meta: VectorIndexMeta
  data: VectorIndexItem[]
}

export type MemoryIndexUnavailableReason = 'missing' | 'legacy' | 'corrupt'

export interface LegacyMemoryIndex {
  fileName: string
  model?: string
  provider?: string
  createdAt?: string
  items?: number
}

export type MemoryIndexStatus =
  | {
      exists: false
      reason?: MemoryIndexUnavailableReason
      legacyIndexes?: LegacyMemoryIndex[]
    }
  | {
      exists: true
      model: string
      provider: string
      items: number
      dimensions?: number
      createdAt: string
      legacyIndexes?: LegacyMemoryIndex[]
    }

export interface MemoryIndexQueryOptions {
  currentMemoryId?: string
  model?: string
  topK?: number
  username?: string
  hybridWeight?: number
  memoryTypes?: string[]
  memoryOrder?: 'relevance' | 'newest'
  memoryTimeRange?: { from?: string; before?: string }
  sleepSessionId?: string
}

export class MemoryIndexUnavailableError extends Error {
  readonly code = 'MEMORY_INDEX_UNAVAILABLE'

  constructor(readonly status: Extract<MemoryIndexStatus, { exists: false }>) {
    const reason = status.reason ?? 'missing'
    const detail = reason === 'legacy'
      ? ` Legacy index files: ${(status.legacyIndexes ?? []).map(index => index.fileName).join(', ') || 'unknown'}.`
      : ''
    super(`Semantic memory index is ${reason}; a profile-scoped rebuild is required.${detail}`)
    this.name = 'MemoryIndexUnavailableError'
  }
}

export class MemoryIndexIncompatibleError extends Error {
  readonly code = 'MEMORY_INDEX_INCOMPATIBLE'

  constructor(message = 'The configured embedding route does not match the current semantic memory index') {
    super(`${message}; a profile-scoped rebuild is required`)
    this.name = 'MemoryIndexIncompatibleError'
  }
}

export class MemoryIndexReconciliationQueuedError extends Error {
  readonly code = 'MEMORY_INDEX_RECONCILIATION_QUEUED'

  constructor(
    message: string,
    readonly taskId: string,
    options?: { cause?: unknown },
  ) {
    super(`${message} Reconciliation was queued as ${taskId}.`, options)
    this.name = 'MemoryIndexReconciliationQueuedError'
  }
}

export interface MemoryIndexRefreshOptions {
  username: string
  force?: boolean
  maxAgeHours?: number
  source?: string
}

export interface MemoryIndexRefreshResult {
  username: string
  rebuilt: boolean
  skipped: boolean
  reason: 'forced' | 'missing' | 'legacy' | 'corrupt' | 'stale' | 'recent'
  indexPath?: string
  status: MemoryIndexStatus
}

// Default model name for index filename
const DEFAULT_INDEX_MODEL = 'qwen3-embedding-0.6b'

function indexFilePathFromDir(indexDir: string, model?: string): string {
  const modelName = model || DEFAULT_INDEX_MODEL
  const safe = modelName.replace(/[^a-z0-9_.-]/gi, '_')
  return path.join(indexDir, `embeddings-${safe}.sqlite`)
}

export function indexFilePath(model?: string, username?: string): string {
  const { indexDir } = resolveMemoryPaths(username)
  return indexFilePathFromDir(indexDir, model)
}

function readStorageJSON<T>(
  username: string,
  subcategory: string,
  relativePath: string,
  required = true,
): T | null {
  const result = storageClient.readSync({
    username,
    category: 'memory',
    subcategory,
    relativePath,
    encoding: 'utf8',
  })
  if (!result.success) {
    if (!required && result.error?.startsWith('File not found:')) {
      return null
    }
    throw new Error(result.error || `Failed to read memory/${subcategory}/${relativePath}`)
  }
  return JSON.parse(String(result.data)) as T
}

function listLegacyIndexes(paths: ResolvedMemoryPaths, model?: string): LegacyMemoryIndex[] {
  const { indexDir, username } = paths
  if (!fs.existsSync(indexDir)) return []

  const canonicalPath = indexFilePathFromDir(indexDir, model)
  const canonicalName = path.basename(canonicalPath).replace(/\.sqlite$/, '.json')
  const legacyIndexes: LegacyMemoryIndex[] = []
  const seen = new Set<string>()

  for (const rawName of fs.readdirSync(indexDir).sort()) {
    const fileName = rawName.endsWith(ENCRYPTED_EXTENSION)
      ? rawName.slice(0, -ENCRYPTED_EXTENSION.length)
      : rawName
    if (!fileName.startsWith('embeddings-') || !fileName.endsWith('.json') || fileName === canonicalName) continue
    if (seen.has(fileName)) continue
    seen.add(fileName)

    let parsed: VectorIndexFile | null = null
    try {
      parsed = readStorageJSON<VectorIndexFile>(username, 'index', fileName, false)
    } catch {
      parsed = null
    }
    legacyIndexes.push({
      fileName,
      ...(parsed?.meta?.model ? { model: parsed.meta.model } : {}),
      ...(parsed?.meta?.provider ? { provider: parsed.meta.provider } : {}),
      ...(parsed?.meta?.createdAt ? { createdAt: parsed.meta.createdAt } : {}),
      ...(Number.isInteger(parsed?.meta?.items) ? { items: parsed!.meta.items } : {}),
    })
  }

  return legacyIndexes
}

type DataCodec = ReturnType<typeof profileDataCodec>

function isCorruptionError(error: unknown): boolean {
  if (error instanceof SyntaxError) return true
  const code = (error as { code?: string } | null)?.code ?? ''
  return code === 'SQLITE_CORRUPT' || code === 'SQLITE_NOTADB'
}

function decodeIndexMeta(codec: DataCodec, document: string): VectorIndexMeta {
  const parsed = codec.decode(document) as Partial<VectorIndexMeta> | null
  if (
    !parsed
    || typeof parsed !== 'object'
    || Array.isArray(parsed)
    || typeof parsed.model !== 'string'
    || typeof parsed.provider !== 'string'
  ) {
    throw new SyntaxError('Corrupt vector index metadata')
  }
  return parsed as VectorIndexMeta
}

function decodeIndexItem(codec: DataCodec, document: string): VectorIndexItem {
  const parsed = codec.decode(document) as Partial<VectorIndexItem> | null
  if (
    !parsed
    || typeof parsed !== 'object'
    || Array.isArray(parsed)
    || typeof parsed.id !== 'string'
    || !Array.isArray(parsed.vector)
  ) {
    throw new SyntaxError('Corrupt vector index item')
  }
  return parsed as VectorIndexItem
}

function validateIndexFile(parsed: unknown): VectorIndexFile {
  const candidate = parsed as Partial<VectorIndexFile> | null
  if (
    !candidate
    || typeof candidate !== 'object'
    || !candidate.meta
    || typeof candidate.meta !== 'object'
    || typeof candidate.meta.model !== 'string'
    || !Array.isArray(candidate.data)
  ) {
    throw new SyntaxError('Corrupt vector index file')
  }
  return candidate as VectorIndexFile
}

function openIndex(dest: string): Database.Database {
  const db = new Database(dest)
  try {
    db.pragma('busy_timeout = 5000')
    db.pragma('journal_mode = WAL')
    db.pragma('synchronous = FULL')
    db.exec(`CREATE TABLE IF NOT EXISTS index_meta (id INTEGER PRIMARY KEY CHECK(id=1), revision TEXT NOT NULL, document TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS index_items (position INTEGER PRIMARY KEY, id TEXT NOT NULL, document TEXT NOT NULL, added_at INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS index_item_identity ON index_items(id);`)
    const columns = db.prepare('PRAGMA table_info(index_items)').all() as Array<{ name: string }>
    if (!columns.some(column => column.name === 'added_at')) {
      db.exec('ALTER TABLE index_items ADD COLUMN added_at INTEGER NOT NULL DEFAULT 0')
    }
    return db
  } catch (error) { db.close(); throw error }
}

function replaceIndex(
  db: Database.Database,
  index: VectorIndexFile,
  codec: DataCodec,
  preserveAppendedSince?: number,
): void {
  db.transaction(() => {
    const mergedItems: Array<{ item: VectorIndexItem; addedAt: number }> = index.data.map(item => ({
      item,
      addedAt: 0,
    }))

    if (preserveAppendedSince !== undefined) {
      const existingMetaRow = db.prepare('SELECT document FROM index_meta WHERE id=1').get() as { document: string } | undefined
      if (existingMetaRow) {
        let existingMeta: VectorIndexMeta | null = null
        try {
          existingMeta = decodeIndexMeta(codec, existingMetaRow.document)
        } catch (error) {
          if (!isCorruptionError(error)) throw error
        }

        const compatible = Boolean(
          existingMeta
          && existingMeta.model === index.meta.model
          && existingMeta.provider === index.meta.provider
          && (!existingMeta.dimensions || !index.meta.dimensions || existingMeta.dimensions === index.meta.dimensions),
        )

        if (compatible) {
          const builtIds = new Set(index.data.map(item => item.id))
          const concurrentRows = db.prepare(
            'SELECT id, document, added_at FROM index_items WHERE added_at >= ? ORDER BY position',
          ).all(preserveAppendedSince) as Array<{ id: string; document: string; added_at: number }>

          for (const row of concurrentRows) {
            if (builtIds.has(row.id)) continue
            let decoded: VectorIndexItem
            try {
              decoded = decodeIndexItem(codec, row.document)
            } catch (error) {
              if (isCorruptionError(error)) continue
              throw error
            }
            if (index.meta.dimensions && decoded.vector.length !== index.meta.dimensions) {
              continue
            }
            builtIds.add(decoded.id)
            mergedItems.push({ item: decoded, addedAt: row.added_at })
          }
        }
      }
    }

    const mergedMeta: VectorIndexMeta = {
      ...index.meta,
      items: mergedItems.length,
    }

    db.prepare('DELETE FROM index_items').run()
    const put = db.prepare('INSERT INTO index_items (position, id, document, added_at) VALUES (?, ?, ?, ?)')
    mergedItems.forEach(({ item, addedAt }, position) => {
      put.run(position, item.id, codec.encode(item), addedAt)
    })
    db.prepare('INSERT OR REPLACE INTO index_meta VALUES (1, ?, ?)').run(randomUUID(), codec.encode(mergedMeta))
  }).immediate()
}

/** The same owner handles full rebuilds and incremental memory admission. */
export function saveIndex(
  index: VectorIndexFile,
  model?: string,
  username?: string,
  options: { preserveAppendedSince?: number } = {},
): void {
  const paths = resolveMemoryPaths(username)
  assertIndexWritable(paths)
  fs.mkdirSync(paths.indexDir, { recursive: true })
  const dest = indexFilePathFromDir(paths.indexDir, model)
  const codec = profileDataCodec(paths.username)
  const db = openIndex(dest)
  try {
    replaceIndex(db, index, codec, options.preserveAppendedSince)
  } finally {
    db.close()
  }
  const legacyPath = dest.replace(/\.sqlite$/, '.json')
  fs.rmSync(legacyPath, { force: true })
  fs.rmSync(legacyPath + ENCRYPTED_EXTENSION, { force: true })
  clearIndexCache()
}

/** Import the prior canonical file once, and retire it only after the database commit. */
function existingIndex(dest: string, paths: ResolvedMemoryPaths, codec: DataCodec): Database.Database | null {
  const legacyFileName = path.basename(dest).replace(/\.sqlite$/, '.json')
  const legacy = path.join(paths.indexDir, legacyFileName)
  const legacyEnc = legacy + ENCRYPTED_EXTENSION
  const hasDb = fs.existsSync(dest)
  const hasLegacy = fs.existsSync(legacy) || fs.existsSync(legacyEnc)
  if (!hasDb && !hasLegacy) return null
  if (!hasDb && hasLegacy) {
    assertIndexWritable(paths)
    fs.mkdirSync(paths.indexDir, { recursive: true })
  }
  const db = openIndex(dest)
  try {
    if (!db.prepare('SELECT 1 FROM index_meta WHERE id=1').get()) {
      const present = db.transaction(() => {
        if (db.prepare('SELECT 1 FROM index_meta WHERE id=1').get()) return true
        if (!fs.existsSync(legacy) && !fs.existsSync(legacyEnc)) return false
        const legacyIndex = validateIndexFile(readStorageJSON<VectorIndexFile>(paths.username, 'index', legacyFileName, true))
        replaceIndex(db, legacyIndex, codec)
        return true
      }).immediate()
      if (!present) { db.close(); return null }
    }
    if (hasLegacy && !paths.usingFallback) {
      fs.rmSync(legacy, { force: true })
      fs.rmSync(legacyEnc, { force: true })
    }
    return db
  } catch (error) { db.close(); throw error }
}

// ============================================================================
// In-Memory Index Cache (prevents 59MB JSON parse on every query)
// ============================================================================
interface IndexCacheEntry {
  path: string
  username: string
  revision: string
  keyFingerprint: string
  index: VectorIndexFile
}

let indexCache: IndexCacheEntry | null = null

/**
 * Clear the index cache (call after rebuilding index)
 */
export function clearIndexCache(): void {
  indexCache = null
  console.log('[vector-index] Index cache cleared')
}

function walkLogicalJsonFiles(baseDir: string, suffix = '.json'): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  const encSuffix = `${suffix}${ENCRYPTED_EXTENSION}`

  const go = (dir: string) => {
    if (!fs.existsSync(dir)) return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.name.startsWith('.')) continue
      const fullPath = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        go(fullPath)
      } else if (entry.isFile()) {
        let logicalFull: string | null = null
        if (entry.name.endsWith(encSuffix)) {
          logicalFull = fullPath.slice(0, -ENCRYPTED_EXTENSION.length)
        } else if (entry.name.endsWith(suffix)) {
          logicalFull = fullPath
        }
        if (logicalFull) {
          const rel = path.relative(baseDir, logicalFull)
          if (!seen.has(rel)) {
            seen.add(rel)
            out.push(rel)
          }
        }
      }
    }
  }

  go(baseDir)
  return out
}

/**
 * Build the memory index using embeddings from the model router.
 *
 * The model router automatically resolves the 'embedder' role from
 * the user's profile models.json, routing to the shared native llama.cpp service
 * or other configured providers.
 *
 * @param options.include - Which memory types to include
 */
async function buildMemoryIndex(options: {
  include?: { episodic?: boolean; tasks?: boolean; curated?: boolean; functions?: boolean }
  username?: string  // Explicit username (use when context isn't available, e.g., CLI)
} = {}): Promise<string> {
  const includeEpisodic = options.include?.episodic !== false
  const includeTasks = options.include?.tasks !== false
  const includeCurated = options.include?.curated !== false
  const includeFunctions = options.include?.functions !== false
  const username = options.username

  const memPaths = resolveMemoryPaths(username)
  assertIndexWritable(memPaths)
  const buildStartedAt = Date.now()

  const items: VectorIndexItem[] = []
  const indexingErrors: Array<{ path: string; message: string }> = []
  let dimensions = 0
  let embeddingModel: string | undefined
  let embeddingProvider: string | undefined

  // Load content mode from config - determines what content types to index
  const indexContentMode = loadIndexContentMode()
  console.log(`[vector-index] Index content mode: ${indexContentMode}`)

  // Helper to get embedding and track dimensions
  const getEmbedding = async (text: string): Promise<number[]> => {
    const response = await callEmbeddings({ text: text, userId: memPaths.username })
    if (!embeddingModel) {
      embeddingModel = response.model
      embeddingProvider = response.provider
      dimensions = response.dimensions
    } else if (
      embeddingModel !== response.model
      || embeddingProvider !== response.provider
      || dimensions !== response.dimensions
    ) {
      throw new Error('Embedding route changed during index build')
    }
    return response.embeddings
  }

  if (includeEpisodic) {
    if (!username) throw new Error('A username is required to rebuild episodic memory indexes')
    console.log('[vector-index] Processing profile-scoped episodic memories...')
    let processed = 0
    let considered = 0
    let skippedLLM = 0
    let embeddingErrors = 0
    for (const outcome of scanEpisodicMemoryRecords(username)) {
      considered++
      if (outcome.status === 'failed') {
        embeddingErrors++
        indexingErrors.push({ path: outcome.relativePath, message: outcome.error })
        if (embeddingErrors <= 3) {
          console.error(`[vector-index] Episodic record error: ${outcome.relativePath}: ${outcome.error}`)
        }
        continue
      }

      const obj = outcome.record.event
      const recordPath = path.join(memPaths.episodic, outcome.record.relativePath)
      try {
        // Skip LLM-generated memory types when in 'user' mode
        const memType = obj.type?.toLowerCase() || ''
        const llmGeneratedTypes = [
          'inner_dialogue',     // LLM internal thoughts
          'reflection',         // LLM reflections on memories
          'reflection_summary', // LLM summaries of reflections
          'summary',            // LLM summaries
        ]
        // In 'user' mode, skip all LLM types. In 'agent' mode, we want these.
        // In 'all' mode, include everything.
        if (indexContentMode === 'user' && llmGeneratedTypes.includes(memType)) {
          skippedLLM++
          continue
        }

        // Extract content using configured mode (handles all formats)
        const extractedContent = extractMemoryContent(obj, indexContentMode)
        if (!extractedContent) {
          // Skip memories with no relevant content for this mode
          continue
        }

        const tags = Array.isArray(obj.tags) ? obj.tags.join(' ') : ''
        const entities = Array.isArray(obj.entities) ? obj.entities.join(' ') : ''
        const text = [extractedContent, tags ? `Tags: ${tags}` : '', entities ? ` Entities: ${entities}` : '']
          .filter(Boolean)
          .join(' ')
        const vector = await getEmbedding(text)
        items.push({
          id: obj.id,
          path: recordPath,
          type: 'episodic',
          memoryType: memType || 'observation',
          ...(typeof obj.metadata?.role === 'string' ? { role: obj.metadata.role } : {}),
          ...(typeof obj.metadata?.source === 'string' ? { source: obj.metadata.source } : {}),
          ...(typeof obj.metadata?.sleepSessionId === 'string' ? { sleepSessionId: obj.metadata.sleepSessionId } : {}),
          timestamp: obj.timestamp,
          text,
          vector,
        })
        processed++
        if (processed % 50 === 0) {
          console.log(`[vector-index]   ...processed ${processed}/${considered} episodic`)
        }
      } catch (err) {
        embeddingErrors++
        indexingErrors.push({ path: outcome.record.relativePath, message: (err as Error).message })
        // Log first few errors then summarize
        if (embeddingErrors <= 3) {
          console.error(`[vector-index] Embedding error: ${(err as Error).message}`)
        }
      }
    }
    if (embeddingErrors > 3) {
      console.error(`[vector-index] ...and ${embeddingErrors - 3} more embedding errors`)
    }
    console.log(`[vector-index] ✓ Indexed ${processed}/${considered} episodic memories (skipped ${skippedLLM} LLM-generated, ${embeddingErrors} errors)`)
  }

  if (includeTasks) {
    const taskFiles = [
      ...walkLogicalJsonFiles(path.join(memPaths.tasks, 'active')).map(rel => path.join('active', rel)),
      ...walkLogicalJsonFiles(path.join(memPaths.tasks, 'completed')).map(rel => path.join('completed', rel)),
    ]
    console.log(`[vector-index] Processing ${taskFiles.length} tasks...`)
    let processed = 0
    for (const relPath of taskFiles) {
      const fullPath = path.join(memPaths.tasks, relPath)
      try {
        const obj = readStorageJSON<any>(memPaths.username, 'tasks', relPath, true)
        if (!obj || !obj.id || !obj.title) continue
        const tags = Array.isArray(obj.tags) ? obj.tags.join(' ') : ''
        const text = [obj.title, obj.description || '', tags ? `Tags: ${tags}` : ''].join(' ').trim()
        const vector = await getEmbedding(text)
        items.push({ id: obj.id, path: fullPath, type: 'task', timestamp: obj.updated || obj.created, text, vector })
        processed++
      } catch (error) {
        indexingErrors.push({ path: fullPath, message: (error as Error).message })
      }
    }
    console.log(`[vector-index] ✓ Indexed ${processed} tasks`)
  }

  if (includeFunctions) {
    try {
      const functionFiles = [
        ...walkLogicalJsonFiles(path.join(memPaths.functions, 'verified')).map(rel => path.join('verified', rel)),
        ...walkLogicalJsonFiles(path.join(memPaths.functions, 'drafts')).map(rel => path.join('drafts', rel)),
      ]
      console.log(`[vector-index] Processing ${functionFiles.length} functions...`)
      let processed = 0
      for (const relPath of functionFiles) {
        const fullPath = path.join(memPaths.functions, relPath)
        try {
          const obj = readStorageJSON<any>(memPaths.username, 'functions', relPath, true)
          if (!obj || !obj.id || !obj.title) continue
          const tags = Array.isArray(obj.tags) ? obj.tags.join(' ') : ''
          const skillsUsed = Array.isArray(obj.skillsUsed) ? obj.skillsUsed.join(' ') : ''
          const examples = Array.isArray(obj.examples)
            ? obj.examples.map((ex: any) => `Example: ${ex.query || ''}`).join(' ')
            : ''
          const text = [
            obj.title,
            obj.summary || '',
            obj.description || '',
            tags ? `Tags: ${tags}` : '',
            skillsUsed ? `Skills: ${skillsUsed}` : '',
            examples,
          ].join(' ').trim()
          const vector = await getEmbedding(text)
          items.push({
            id: obj.id,
            path: fullPath,
            type: 'function',
            timestamp: obj.metadata?.createdAt,
            text,
            vector,
          })
          processed++
        } catch (error) {
          indexingErrors.push({ path: fullPath, message: (error as Error).message })
        }
      }
      console.log(`[vector-index] ✓ Indexed ${processed} functions`)
    } catch (error) {
      indexingErrors.push({ path: memPaths.functions, message: (error as Error).message })
    }
  }

  if (includeCurated) {
    const curatedFiles = walkLogicalJsonFiles(path.join(memPaths.semantic, 'curated'), '.meta.json')
      .map(rel => path.join('curated', rel))
    console.log(`[vector-index] Processing ${curatedFiles.length} curated items...`)
    let processed = 0
    for (const relPath of curatedFiles) {
      const fullPath = path.join(memPaths.semantic, relPath)
      try {
        const baseRel = relPath.replace(/\.meta\.json$/, '')
        const meta = readStorageJSON<any>(memPaths.username, 'semantic', relPath, true)
        if (!meta) continue
        const highlights = readStorageJSON<string[]>(memPaths.username, 'semantic', `${baseRel}.highlights.json`, false) || []
        const title = meta.title || path.basename(baseRel)
        const abstract = meta.abstract || ''
        const tags = Array.isArray(meta.tags) ? meta.tags.join(' ') : ''
        const text = [title, abstract, highlights.length ? `Highlights: ${highlights.join(' ')}` : '', tags ? `Tags: ${tags}` : ''].join(' ').trim()
        const vector = await getEmbedding(text)
        items.push({ id: `cur-${path.basename(baseRel)}`, path: fullPath, type: 'episodic', timestamp: meta?.timestamp, text, vector })
        processed++
      } catch (error) {
        indexingErrors.push({ path: fullPath, message: (error as Error).message })
      }
    }
    console.log(`[vector-index] ✓ Indexed ${processed} curated items`)
  }

  const model = embeddingModel || DEFAULT_INDEX_MODEL
  const provider = embeddingProvider || 'unknown'

  const out: VectorIndexFile = {
    meta: {
      model,
      provider,
      createdAt: new Date().toISOString(),
      items: items.length,
      dimensions,
    },
    data: items,
  }

  if (indexingErrors.length > 0) {
    const examples = indexingErrors
      .slice(0, 3)
      .map(error => `${path.basename(error.path)}: ${error.message}`)
      .join('; ')
    throw new Error(`Index build failed for ${indexingErrors.length} item(s); existing index preserved. ${examples}`)
  }

  // The canonical index filename is a stable role slot. The actual configured
  // model and provider are recorded in metadata and may change between builds.
  const dest = indexFilePath(undefined, memPaths.username)
  saveIndex(out, undefined, memPaths.username, { preserveAppendedSince: buildStartedAt })

  console.log(`[vector-index] ✓ Index saved: ${items.length} items, ${dimensions} dimensions`)

  return dest
}

export function loadIndex(model?: string, username?: string): VectorIndexFile | null {
  const paths = resolveMemoryPaths(username)
  const keyFingerprint = verifyProfileIndexAccess(paths.username, paths.profileRoot)
  const p = indexFilePathFromDir(paths.indexDir, model)
  if (indexCache && indexCache.path === p && indexCache.keyFingerprint !== keyFingerprint) {
    indexCache = null
  }

  const codec = profileDataCodec(paths.username)
  const legacyFileName = path.basename(p).replace(/\.sqlite$/, '.json')
  const legacyPath = path.join(paths.indexDir, legacyFileName)
  const legacyEncPath = legacyPath + ENCRYPTED_EXTENSION
  if (!fs.existsSync(p) && paths.usingFallback && (fs.existsSync(legacyPath) || fs.existsSync(legacyEncPath))) {
    try {
      return validateIndexFile(readStorageJSON<VectorIndexFile>(paths.username, 'index', legacyFileName, true))
    } catch (error) {
      if (isCorruptionError(error)) return null
      throw error
    }
  }

  let db: Database.Database | null
  try {
    db = existingIndex(p, paths, codec)
  } catch (error) {
    if (isCorruptionError(error)) return null
    throw error
  }
  if (!db) return null
  try {
    return db.transaction(() => {
      const row = db.prepare('SELECT revision, document FROM index_meta WHERE id=1').get() as { revision: string; document: string } | undefined
      if (!row) return null
      if (
        indexCache?.path === p
        && indexCache.revision === row.revision
        && indexCache.keyFingerprint === keyFingerprint
      ) {
        return indexCache.index
      }
      const meta = decodeIndexMeta(codec, row.document)
      const data = (db.prepare('SELECT document FROM index_items ORDER BY position').all() as Array<{ document: string }>)
        .map(item => decodeIndexItem(codec, item.document))
      const index: VectorIndexFile = { meta, data }
      indexCache = { path: p, username: paths.username, revision: row.revision, keyFingerprint, index }
      return index
    }).deferred()
  } catch (error) {
    if (isCorruptionError(error)) return null
    throw error
  } finally {
    db.close()
  }
}

/**
 * Compute keyword overlap score between query and text.
 * Returns 0-1 based on what fraction of query words appear in text.
 */
function keywordScore(query: string, text: string): number {
  const queryWords = query.toLowerCase().split(/\s+/).filter(w => w.length > 2)
  if (queryWords.length === 0) return 0

  const textLower = text.toLowerCase()
  let matches = 0
  for (const word of queryWords) {
    if (textLower.includes(word)) matches++
  }
  return matches / queryWords.length
}

export async function queryIndex(
  query: string,
  options: MemoryIndexQueryOptions = {}
): Promise<Array<{ item: VectorIndexItem; score: number }>> {
  const totalStart = Date.now()
  const topK = options.topK ?? 10
  // Hybrid weight: 0 = pure vector, 1 = pure keyword, 0.3 = 70% vector + 30% keyword
  const hybridWeight = options.hybridWeight ?? 0.3

  const from = options.memoryTimeRange?.from === undefined ? undefined : Date.parse(options.memoryTimeRange.from)
  if (from !== undefined && !Number.isFinite(from)) {
    throw new Error(`Invalid memoryTimeRange.from date: ${String(options.memoryTimeRange?.from)}`)
  }
  const before = options.memoryTimeRange?.before === undefined ? undefined : Date.parse(options.memoryTimeRange.before)
  if (before !== undefined && !Number.isFinite(before)) {
    throw new Error(`Invalid memoryTimeRange.before date: ${String(options.memoryTimeRange?.before)}`)
  }

  // Step 1: Load index (cached after first call)
  const loadStart = Date.now()
  const idx = loadIndex(options.model, options.username)
  const loadTime = Date.now() - loadStart
  if (!idx) {
    const status = getIndexStatus(options.model, options.username)
    if (status.exists) throw new Error('Semantic memory index changed while it was being loaded; retry the search')
    throw new MemoryIndexUnavailableError(status)
  }
  if (idx.data.length === 0) return []

  const requestedMemoryTypes = new Set(
    (options.memoryTypes || []).map(type => type.trim().toLowerCase()).filter(Boolean)
  )
  const candidates = idx.data.filter(item => {
    if (options.currentMemoryId !== undefined && item.id === options.currentMemoryId) return false
    if (requestedMemoryTypes.size && (!item.memoryType || !requestedMemoryTypes.has(item.memoryType.toLowerCase()))) return false
    if (options.sleepSessionId !== undefined && item.sleepSessionId !== options.sleepSessionId) return false
    const time = Date.parse(item.timestamp ?? '')
    if (from !== undefined && !(time >= from)) return false
    if (before !== undefined && !(time < before)) return false
    return true
  })
  if (options.memoryOrder === 'newest') {
    return candidates.filter(item => Number.isFinite(Date.parse(item.timestamp ?? '')))
      .sort((a, b) => Date.parse(b.timestamp!) - Date.parse(a.timestamp!))
      .slice(0, topK).map(item => ({ item, score: 0 }))
  }
  if (candidates.length === 0) return []

  // Step 2: Generate embedding for query using model router
  const embedStart = Date.now()
  const queryEmbedding = await callEmbeddings({ text: query, userId: options.username })
  if (
    queryEmbedding.model !== idx.meta.model
    || queryEmbedding.provider !== idx.meta.provider
    || (idx.meta.dimensions && queryEmbedding.dimensions !== idx.meta.dimensions)
  ) {
    throw new MemoryIndexIncompatibleError()
  }
  const qvec = queryEmbedding.embeddings
  const embedTime = Date.now() - embedStart

  // Step 3: Compute HYBRID scores (vector + keyword)
  const scoreStart = Date.now()
  const scored = candidates.map(item => {
    const vectorSim = cosineSimilarity(qvec, item.vector)
    const kwScore = keywordScore(query, item.text)
    // Hybrid: combine vector and keyword scores
    const hybridScore = (1 - hybridWeight) * vectorSim + hybridWeight * kwScore
    return { item, score: hybridScore, vectorScore: vectorSim, keywordScore: kwScore }
  })
  scored.sort((a, b) => b.score - a.score)
  const scoreTime = Date.now() - scoreStart

  const totalTime = Date.now() - totalStart
  console.log(`[vector-index] queryIndex (hybrid): load=${loadTime}ms, embed=${embedTime}ms, score=${scoreTime}ms, total=${totalTime}ms (${candidates.length}/${idx.data.length} items)`)

  // Return with combined score
  return scored.slice(0, topK).map(s => ({ item: s.item, score: s.score }))
}

export function getIndexStatus(model?: string, username?: string): MemoryIndexStatus {
  const paths = resolveMemoryPaths(username)
  verifyProfileIndexAccess(paths.username, paths.profileRoot)
  const canonicalPath = indexFilePathFromDir(paths.indexDir, model)
  const canonicalLegacy = canonicalPath.replace(/\.sqlite$/, '.json')
  const legacyIndexes = listLegacyIndexes(paths, model)
  const idx = loadIndex(model, paths.username)
  if (!idx) {
    const hasCanonicalFile = fs.existsSync(canonicalPath)
      || fs.existsSync(canonicalLegacy)
      || fs.existsSync(canonicalLegacy + ENCRYPTED_EXTENSION)
    return {
      exists: false,
      reason: hasCanonicalFile
        ? 'corrupt'
        : legacyIndexes.length > 0 ? 'legacy' : 'missing',
      ...(legacyIndexes.length > 0 ? { legacyIndexes } : {}),
    }
  }
  return {
    exists: true,
    model: idx.meta.model,
    provider: idx.meta.provider,
    items: idx.meta.items,
    dimensions: idx.meta.dimensions,
    createdAt: idx.meta.createdAt,
    ...(legacyIndexes.length > 0 ? { legacyIndexes } : {}),
  }
}

export interface MemoryIndexReconciliationDependencies {
  query?: typeof queryIndex
  submitRefresh?: (input: {
    username: string
    source: 'system'
    force?: boolean
    metadata?: Record<string, any>
  }) => Promise<{ id: string }>
}

/**
 * Query one profile's canonical index. Missing, legacy, corrupt, or incompatible
 * indexes are admitted to the existing Work Coordinator before the search fails
 * visibly; callers never receive an empty result that disguises index failure.
 */
export async function queryIndexWithReconciliation(
  query: string,
  options: MemoryIndexQueryOptions & { username: string; reconciliationSource: string },
  dependencies: MemoryIndexReconciliationDependencies = {},
): Promise<Array<{ item: VectorIndexItem; score: number }>> {
  const username = options.username.trim()
  const reconciliationSource = options.reconciliationSource.trim()
  if (!username) throw new Error('Semantic memory search requires a profile username')
  if (!reconciliationSource) throw new Error('Semantic memory search requires a reconciliation source')

  try {
    return await (dependencies.query ?? queryIndex)(query, options)
  } catch (error) {
    if (!(error instanceof MemoryIndexUnavailableError)
        && !(error instanceof MemoryIndexIncompatibleError)) {
      throw error
    }

    let task
    try {
      const submitRefresh = dependencies.submitRefresh
        ?? (await import('../queue/work-submission.js')).submitMemoryIndexRefresh
      task = await submitRefresh({
        username,
        source: 'system',
        force: error instanceof MemoryIndexIncompatibleError,
        metadata: { producer: reconciliationSource, reason: error.code },
      })
    } catch (submissionError) {
      throw new Error(
        `${error.message} Reconciliation could not be queued: ${(submissionError as Error).message}`,
        { cause: error },
      )
    }
    throw new MemoryIndexReconciliationQueuedError(error.message, task.id, { cause: error })
  }
}

export function decideMemoryIndexRefresh(
  status: MemoryIndexStatus,
  options: Pick<MemoryIndexRefreshOptions, 'force' | 'maxAgeHours'> = {},
  now = Date.now(),
): { refresh: boolean; reason: MemoryIndexRefreshResult['reason'] } {
  if (options.force) return { refresh: true, reason: 'forced' }
  if (!status.exists) return { refresh: true, reason: status.reason ?? 'missing' }

  const maxAgeHours = options.maxAgeHours ?? 24
  if (!Number.isFinite(maxAgeHours) || maxAgeHours < 0) {
    throw new Error('maxAgeHours must be a non-negative number')
  }
  const createdAt = new Date(status.createdAt).getTime()
  const recent = Number.isFinite(createdAt) && now - createdAt < maxAgeHours * 60 * 60 * 1000
  return recent
    ? { refresh: false, reason: 'recent' }
    : { refresh: true, reason: 'stale' }
}

/**
 * Reconcile the complete memory index behind the coordinator-owned
 * `vector.index-build` handler.
 */
export async function refreshMemoryIndex(options: MemoryIndexRefreshOptions): Promise<MemoryIndexRefreshResult> {
  if (!/^[a-zA-Z0-9_-]{1,50}$/.test(options.username)) {
    throw new Error('A valid username is required to refresh the memory index')
  }

  const paths = resolveMemoryPaths(options.username)
  assertIndexWritable(paths)

  const status = getIndexStatus(undefined, options.username)
  const decision = decideMemoryIndexRefresh(status, options)
  if (!decision.refresh) {
    audit({
      level: 'info',
      category: 'system',
      event: 'memory_index_refresh_skipped',
      actor: options.username,
      details: { username: options.username, reason: decision.reason, source: options.source || 'unknown' },
    })
    return {
      username: options.username,
      rebuilt: false,
      skipped: true,
      reason: decision.reason,
      status,
    }
  }

  if (!await isEmbeddingServiceAvailable(options.username)) {
    const error = new Error(`Embedding service is unavailable for ${options.username}`)
    audit({
      level: 'error',
      category: 'system',
      event: 'memory_index_refresh_failed',
      actor: options.username,
      details: { username: options.username, reason: error.message, source: options.source || 'unknown' },
    })
    throw error
  }

  try {
    const indexPath = await buildMemoryIndex({ username: options.username })
    const refreshedStatus = getIndexStatus(undefined, options.username)
    if (!refreshedStatus.exists) throw new Error('Index build completed without a readable index')
    audit({
      level: 'info',
      category: 'action',
      event: 'memory_index_refreshed',
      actor: options.username,
      details: {
        username: options.username,
        reason: decision.reason,
        source: options.source || 'unknown',
        items: refreshedStatus.items,
        model: refreshedStatus.model,
      },
    })
    return {
      username: options.username,
      rebuilt: true,
      skipped: false,
      reason: decision.reason,
      indexPath,
      status: refreshedStatus,
    }
  } catch (error) {
    audit({
      level: 'error',
      category: 'system',
      event: 'memory_index_refresh_failed',
      actor: options.username,
      details: { username: options.username, reason: (error as Error).message, source: options.source || 'unknown' },
    })
    throw error
  }
}

export function buildRagContext(results: Array<{ item: VectorIndexItem; score: number }>, maxChars = 2000): string {
  let used = 0
  const lines: string[] = []
  for (const r of results) {
    const head = `# ${r.item.type} ${r.item.id} (${(r.score * 100).toFixed(1)}%)`
    const when = r.item.timestamp ? `\nWhen: ${r.item.timestamp}` : ''
    const body = `\nText: ${r.item.text}`
    const chunk = [head, when, body, `\nPath: ${r.item.path}`].join('')
    if (used + chunk.length > maxChars) break
    lines.push(chunk)
    used += chunk.length
  }
  return lines.join('\n\n')
}

export interface IndexableEpisodicEvent {
  id: string
  timestamp: string
  content: string
  type?: string
  tags?: string[]
  entities?: string[]
  metadata?: Record<string, any>
  path?: string
}

function buildEventIndexText(event: IndexableEpisodicEvent): string | null {
  const indexContentMode = loadIndexContentMode()
  const memType = event.type?.toLowerCase() || ''
  const llmGeneratedTypes = [
    'inner_dialogue',     // LLM internal thoughts
    'reflection',         // LLM reflections on memories
    'reflection_summary', // LLM summaries of reflections
    'summary',            // LLM summaries
  ]
  if (indexContentMode === 'user' && llmGeneratedTypes.includes(memType)) {
    console.log(`[vector-index] Skipping LLM-generated memory type: ${memType}`)
    return null
  }

  const extractedContent = extractMemoryContent(event, indexContentMode)
  if (!extractedContent) {
    console.log(`[vector-index] Skipping memory with no relevant content: ${event.id}`)
    return null
  }

  const tags = Array.isArray(event.tags) ? event.tags.join(' ') : ''
  const entities = Array.isArray(event.entities) ? event.entities.join(' ') : ''
  return [extractedContent, tags ? `Tags: ${tags}` : '', entities ? ` Entities: ${entities}` : '']
    .filter(Boolean)
    .join(' ')
}

function buildVectorItem(event: IndexableEpisodicEvent, text: string, vector: number[]): VectorIndexItem {
  return {
    id: event.id,
    path: event.path || '',
    type: 'episodic',
    memoryType: event.type || 'observation',
    ...(typeof event.metadata?.role === 'string' ? { role: event.metadata.role } : {}),
    ...(typeof event.metadata?.source === 'string' ? { source: event.metadata.source } : {}),
    ...(typeof event.metadata?.sleepSessionId === 'string' ? { sleepSessionId: event.metadata.sleepSessionId } : {}),
    timestamp: event.timestamp,
    text,
    vector,
  }
}

/**
 * Append a single episodic event to an existing index (if present).
 * Uses the model router to generate embeddings.
 * Returns true if appended (or already present), false if skipped by content policy.
 */
export async function appendEventToIndex(
  event: IndexableEpisodicEvent,
  options: { model?: string; username?: string } = {},
): Promise<boolean> {
  const paths = resolveMemoryPaths(options.username)
  assertIndexWritable(paths)

  const idx = loadIndex(options.model, paths.username)
  if (!idx) {
    const status = getIndexStatus(options.model, paths.username)
    if (status.exists) throw new Error('Semantic memory index changed while it was being loaded; retry the append')
    throw new MemoryIndexUnavailableError(status)
  }

  if (idx.data.some(item => item.id === event.id)) return true

  const text = buildEventIndexText(event)
  if (!text) return false

  // Use model router for embeddings
  const embedding = await callEmbeddings({ text: text, userId: paths.username })
  if (
    embedding.model !== idx.meta.model
    || embedding.provider !== idx.meta.provider
    || (idx.meta.dimensions && embedding.dimensions !== idx.meta.dimensions)
  ) {
    throw new MemoryIndexIncompatibleError()
  }
  const item = buildVectorItem(event, text, embedding.embeddings)

  const keyFingerprint = assertIndexWritable(paths)
  const codec = profileDataCodec(paths.username)
  const indexPath = indexFilePathFromDir(paths.indexDir, options.model)
  const db = existingIndex(indexPath, paths, codec)
  if (!db) throw new MemoryIndexUnavailableError({ exists: false, reason: 'missing' })
  try {
    const addedAt = Date.now()
    const committed = db.transaction(() => {
      const current = db.prepare('SELECT revision, document FROM index_meta WHERE id=1').get() as { revision: string; document: string }
      const meta = decodeIndexMeta(codec, current.document)
      if (embedding.model !== meta.model || embedding.provider !== meta.provider
        || (meta.dimensions && embedding.dimensions !== meta.dimensions)) throw new MemoryIndexIncompatibleError()
      if (db.prepare('SELECT 1 FROM index_items WHERE id=?').get(item.id)) return null
      db.prepare('INSERT INTO index_items (position, id, document, added_at) SELECT COALESCE(MAX(position), -1)+1, ?, ?, ? FROM index_items')
        .run(item.id, codec.encode(item), addedAt)
      meta.items++
      const revision = randomUUID()
      db.prepare('UPDATE index_meta SET revision=?, document=? WHERE id=1').run(revision, codec.encode(meta))
      return { priorRevision: current.revision, revision, meta }
    }).immediate()
    if (
      committed
      && indexCache?.path === indexPath
      && indexCache.revision === committed.priorRevision
      && indexCache.keyFingerprint === keyFingerprint
    ) {
      indexCache.index.data.push(item)
      indexCache.index.meta = committed.meta
      indexCache.revision = committed.revision
    } else if (committed && indexCache?.path === indexPath) {
      indexCache = null
    }
  } finally { db.close() }

  return true
}

function matchesItemPath(itemPath: string, targetPath: string): boolean {
  if (!itemPath || !targetPath) return false
  const normalizedItem = path.normalize(itemPath)
  const normalizedTarget = path.normalize(targetPath)
  if (normalizedItem === normalizedTarget) return true
  const strippedTarget = normalizedTarget.replace(/^[\\/]+/, '')
  return Boolean(strippedTarget) && normalizedItem.endsWith(path.sep + strippedTarget)
}

/**
 * Remove a deleted memory event from an existing index by event ID (or path/relPath fallback).
 * Returns true if at least one item was removed, false if the index or item was absent.
 */
export function removeEventFromIndex(
  eventId: string,
  username?: string,
  options: { model?: string; path?: string } = {},
): boolean {
  const paths = resolveMemoryPaths(username)
  const keyFingerprint = assertIndexWritable(paths)
  const codec = profileDataCodec(paths.username)
  const indexPath = indexFilePathFromDir(paths.indexDir, options.model)
  const db = existingIndex(indexPath, paths, codec)
  if (!db) return false

  try {
    const committed = db.transaction(() => {
      const current = db.prepare('SELECT revision, document FROM index_meta WHERE id=1').get() as { revision: string; document: string } | undefined
      if (!current) return null
      const meta = decodeIndexMeta(codec, current.document)
      const removedIds = new Set<string>()
      const removedPositions = new Set<number>()

      if (eventId) {
        const result = db.prepare('DELETE FROM index_items WHERE id = ?').run(eventId)
        if (result.changes > 0) {
          removedIds.add(eventId)
        }
      }

      if (removedIds.size === 0 && options.path) {
        const rows = db.prepare('SELECT position, id, document FROM index_items ORDER BY position').all() as Array<{
          position: number
          id: string
          document: string
        }>
        const delByPosition = db.prepare('DELETE FROM index_items WHERE position = ?')
        for (const row of rows) {
          const decoded = decodeIndexItem(codec, row.document)
          if (matchesItemPath(decoded.path, options.path)) {
            delByPosition.run(row.position)
            removedPositions.add(row.position)
            removedIds.add(row.id)
          }
        }
      }

      if (removedIds.size === 0 && removedPositions.size === 0) return null

      const remaining = db.prepare('SELECT COUNT(*) AS count FROM index_items').get() as { count: number }
      meta.items = remaining.count
      const revision = randomUUID()
      db.prepare('UPDATE index_meta SET revision=?, document=? WHERE id=1').run(revision, codec.encode(meta))
      return { priorRevision: current.revision, revision, meta, removedIds }
    }).immediate()

    if (!committed) return false

    if (
      indexCache?.path === indexPath
      && indexCache.revision === committed.priorRevision
      && indexCache.keyFingerprint === keyFingerprint
    ) {
      indexCache.index.data = indexCache.index.data.filter(item => !committed.removedIds.has(item.id))
      indexCache.index.meta = committed.meta
      indexCache.revision = committed.revision
    } else if (indexCache?.path === indexPath) {
      indexCache = null
    }

    return true
  } finally {
    db.close()
  }
}

/**
 * Insert or update an episodic event in an existing index (e.g. after editing a memory).
 * If the edited event is no longer indexable under the active content mode, any stale entry is removed.
 */
export async function upsertEventInIndex(
  event: IndexableEpisodicEvent,
  options: { model?: string; username?: string } = {},
): Promise<boolean> {
  const paths = resolveMemoryPaths(options.username)
  assertIndexWritable(paths)

  const idx = loadIndex(options.model, paths.username)
  if (!idx) {
    const status = getIndexStatus(options.model, paths.username)
    if (status.exists) throw new Error('Semantic memory index changed while it was being loaded; retry the update')
    throw new MemoryIndexUnavailableError(status)
  }

  const text = buildEventIndexText(event)
  if (!text) {
    removeEventFromIndex(event.id, paths.username, { model: options.model, path: event.path })
    return false
  }

  const embedding = await callEmbeddings({ text, userId: paths.username })
  if (
    embedding.model !== idx.meta.model
    || embedding.provider !== idx.meta.provider
    || (idx.meta.dimensions && embedding.dimensions !== idx.meta.dimensions)
  ) {
    throw new MemoryIndexIncompatibleError()
  }
  const item = buildVectorItem(event, text, embedding.embeddings)

  const keyFingerprint = assertIndexWritable(paths)
  const codec = profileDataCodec(paths.username)
  const indexPath = indexFilePathFromDir(paths.indexDir, options.model)
  const db = existingIndex(indexPath, paths, codec)
  if (!db) throw new MemoryIndexUnavailableError({ exists: false, reason: 'missing' })

  try {
    const addedAt = Date.now()
    const committed = db.transaction(() => {
      const current = db.prepare('SELECT revision, document FROM index_meta WHERE id=1').get() as { revision: string; document: string }
      const meta = decodeIndexMeta(codec, current.document)
      if (embedding.model !== meta.model || embedding.provider !== meta.provider
        || (meta.dimensions && embedding.dimensions !== meta.dimensions)) throw new MemoryIndexIncompatibleError()

      const existing = db.prepare('SELECT position FROM index_items WHERE id = ?').get(item.id) as { position: number } | undefined
      if (existing) {
        db.prepare('UPDATE index_items SET document = ?, added_at = ? WHERE id = ?')
          .run(codec.encode(item), addedAt, item.id)
      } else {
        db.prepare('INSERT INTO index_items (position, id, document, added_at) SELECT COALESCE(MAX(position), -1)+1, ?, ?, ? FROM index_items')
          .run(item.id, codec.encode(item), addedAt)
      }

      const countRow = db.prepare('SELECT COUNT(*) AS count FROM index_items').get() as { count: number }
      meta.items = countRow.count
      const revision = randomUUID()
      db.prepare('UPDATE index_meta SET revision=?, document=? WHERE id=1').run(revision, codec.encode(meta))
      return { priorRevision: current.revision, revision, meta, replaced: Boolean(existing) }
    }).immediate()

    if (
      indexCache?.path === indexPath
      && indexCache.revision === committed.priorRevision
      && indexCache.keyFingerprint === keyFingerprint
    ) {
      if (committed.replaced) {
        const idxInCache = indexCache.index.data.findIndex(existing => existing.id === item.id)
        if (idxInCache >= 0) indexCache.index.data[idxInCache] = item
        else indexCache.index.data.push(item)
      } else {
        indexCache.index.data.push(item)
      }
      indexCache.index.meta = committed.meta
      indexCache.revision = committed.revision
    } else if (indexCache?.path === indexPath) {
      indexCache = null
    }
  } finally {
    db.close()
  }

  return true
}
