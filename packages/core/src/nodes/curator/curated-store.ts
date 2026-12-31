import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import * as storage from '../../storage/storage-client.js'
import { matchesEpisodicSourceHash } from '../../memory/memory.js'
import {
  CURATOR_POLICY_VERSION,
  detectPersonalizationHygieneRejection,
  isMemoryTypeExcludedByPolicy,
  isUnpromptedAutonomousConversation,
  loadProfileMemoryTypePolicy,
   parseStoredCuratedMemory,
  resolveCuratorMemoryType,
  type CuratedMemory,
  type EpisodicMemory,
} from './contracts.js'

const SUBCATEGORY = 'curated/conversations'
class InvalidCuratedRecordError extends Error {}

function isWithinRoot(target: string, root: string): boolean {
  return target === root || target.startsWith(root + path.sep)
}

function assertCuratedStorageAvailable(username: string): { directory: string; profileRoot: string } {
  const status = storage.getStorageStatus(username)
  if (!status.available) {
    throw new Error(status.error || 'Curated memory storage is unavailable')
  }
  const result = storage.resolvePath({ username, category: 'memory', subcategory: SUBCATEGORY })
  if (!result.success || !result.path || !result.profileRoot) {
    throw new Error(result.error || 'Cannot resolve curated memory storage')
  }
  if (result.usingFallback) {
    throw new Error(result.error || 'Curated memory storage is in read-only fallback mode')
  }
  return { directory: result.path, profileRoot: result.profileRoot }
}

function assertContainedExistingFile(filePath: string, realProfileRoot: string, label: string): void {
  let lstat: fs.Stats
  try {
    lstat = fs.lstatSync(filePath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new Error(`${label} escapes its profile directory`)
  }
  const realFile = fs.realpathSync(filePath)
  if (!isWithinRoot(realFile, realProfileRoot) || realFile === realProfileRoot) {
    throw new Error(`${label} escapes its profile directory`)
  }
}

function assertContainedDirectoryIfExists(directory: string, profileRoot: string): string | null {
  let lstat: fs.Stats
  try {
    lstat = fs.lstatSync(directory)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
    throw new Error('Curated memory directory escapes its profile directory')
  }
  const realProfileRoot = fs.realpathSync(profileRoot)
  const realDirectory = fs.realpathSync(directory)
  if (!isWithinRoot(realDirectory, realProfileRoot) || realDirectory === realProfileRoot) {
    throw new Error('Curated memory directory escapes its profile directory')
  }
  return realDirectory
}

function checkFilename(filename: string): void {
  if (!/^[A-Za-z0-9._-]+\.json$/.test(filename) || filename.startsWith('.')) {
    throw new Error('Curated memory filename must be a plain JSON filename')
  }
}

export function readCuratedMemory(username: string, filename: string): CuratedMemory {
  checkFilename(filename)
  const { directory, profileRoot } = assertCuratedStorageAvailable(username)
  const realDirectory = assertContainedDirectoryIfExists(directory, profileRoot)
  if (realDirectory) {
    const realProfileRoot = fs.realpathSync(profileRoot)
    assertContainedExistingFile(path.join(realDirectory, filename), realProfileRoot, `Curator record ${filename}`)
    assertContainedExistingFile(path.join(realDirectory, `${filename}.enc`), realProfileRoot, `Curator record ${filename}`)
  }
  const result = storage.readFileSync({
    username, category: 'memory', subcategory: SUBCATEGORY, relativePath: filename, encoding: 'utf8',
  })
  if (!result.success) throw new Error(`Cannot read Curator record ${filename}: ${result.error}`)
  try {
    return parseStoredCuratedMemory(JSON.parse(String(result.data)), `Curator record ${filename}`)
  } catch (error) {
    throw new InvalidCuratedRecordError((error as Error).message)
  }
}

export function writeCuratedMemory(username: string, memory: CuratedMemory): string {
  const validated = parseStoredCuratedMemory(memory)
  if (validated.provenance?.policyVersion !== CURATOR_POLICY_VERSION) {
    throw new Error('New Curator records require current review provenance')
  }
  const { directory, profileRoot } = assertCuratedStorageAvailable(username)
  const filename = curatedRecordFilename(validated)
  checkFilename(filename)
  const realDirectory = assertContainedDirectoryIfExists(directory, profileRoot)
  if (realDirectory) {
    const realProfileRoot = fs.realpathSync(profileRoot)
    assertContainedExistingFile(path.join(realDirectory, filename), realProfileRoot, `Curator record ${filename}`)
    assertContainedExistingFile(path.join(realDirectory, `${filename}.enc`), realProfileRoot, `Curator record ${filename}`)
  }
  const result = storage.writeFileSync({
    username, category: 'memory', subcategory: SUBCATEGORY, relativePath: filename,
    data: JSON.stringify(validated, null, 2) + '\n',
    encoding: 'utf8',
    mode: 0o600,
  })
  if (!result.success || !result.path) throw new Error(`Cannot save Curator record ${filename}: ${result.error}`)
  return result.path
}

export type CuratedMemoryScanOutcome =
  | { status: 'record'; filename: string; memory: CuratedMemory }
  | { status: 'failed'; filename: string; error: string }

export function* scanCuratedMemories(username: string): Generator<CuratedMemoryScanOutcome> {
  const { directory, profileRoot } = assertCuratedStorageAvailable(username)
  const realDirectory = assertContainedDirectoryIfExists(directory, profileRoot)
  if (!realDirectory) return
  const entries = fs.readdirSync(realDirectory, { withFileTypes: true })
  const filenamesSet = new Set<string>()
  for (const entry of entries) {
    if (entry.name.startsWith('.') || !/\.json(?:\.enc)?$/.test(entry.name)) continue
    if (entry.isSymbolicLink() || !entry.isFile()) {
      throw new Error(`Curator record ${entry.name} escapes its profile directory`)
    }
    filenamesSet.add(entry.name.replace(/\.enc$/, ''))
  }
  const filenames = [...filenamesSet].sort()
  for (const filename of filenames) {
    try {
      yield { status: 'record', filename, memory: readCuratedMemory(username, filename) }
    } catch (error) {
      if (error instanceof InvalidCuratedRecordError) {
        yield { status: 'failed', filename, error: error.message }
        continue
      }
      throw error
    }
  }
}

/** Missing, old or changed decisions are eligible for review again, never for silent reuse. */
export function sourceCurationStatus(
  username: string,
  memory: EpisodicMemory,
  exact?: { recordId: string; recordFile: string },
): { current: boolean; reason?: string } {
  const metadata = memory.metadata
  if (!metadata?.curated) return { current: false, reason: 'unreviewed' }
  const reviews = metadata.curatorReviews && typeof metadata.curatorReviews === 'object' && !Array.isArray(metadata.curatorReviews)
    ? metadata.curatorReviews as Record<string, Record<string, unknown>> : {}
  const entries = Object.entries(reviews)
  if (typeof metadata.curatorRecordId === 'string' && !Object.hasOwn(reviews, metadata.curatorRecordId)) {
    entries.push([metadata.curatorRecordId, {
      recordFile: metadata.curatorRecordFile, sourceHash: metadata.curatorSourceHash,
      policyVersion: metadata.curatorPolicyVersion, status: metadata.curationStatus,
    }])
  }
  const selected = exact ? entries.filter(([id, review]) => id === exact.recordId && review?.recordFile === exact.recordFile) : entries
  let result: { current: boolean; reason?: string } = { current: false, reason: 'missing-record-reference' }
  for (const [id, review] of selected) {
    result = review && typeof review === 'object' && !Array.isArray(review)
      ? reviewCurationStatus(username, memory, id, review)
      : { current: false, reason: 'invalid-record-reference' }
    if (result.current) return result
  }
  return result
}

function reviewCurationStatus(username: string, memory: EpisodicMemory, recordId: string, review: Record<string, unknown>): { current: boolean; reason?: string } {
  if (review.policyVersion !== CURATOR_POLICY_VERSION) return { current: false, reason: 'obsolete-policy' }
  if (typeof review.sourceHash !== 'string' || !matchesEpisodicSourceHash(memory, review.sourceHash)) {
    return { current: false, reason: 'source-changed' }
  }
  const filename = review.recordFile
  if (typeof filename !== 'string') return { current: false, reason: 'missing-record-reference' }
  try { checkFilename(filename) } catch { return { current: false, reason: 'invalid-record-reference' } }
  const { directory, profileRoot } = assertCuratedStorageAvailable(username)
  const realDirectory = assertContainedDirectoryIfExists(directory, profileRoot)
  if (!realDirectory) {
    return { current: false, reason: 'missing-record' }
  }
  if (!fs.existsSync(path.join(realDirectory, filename)) && !fs.existsSync(path.join(realDirectory, filename + '.enc'))) {
    return { current: false, reason: 'missing-record' }
  }
  let record: CuratedMemory
  try {
    record = readCuratedMemory(username, filename)
  } catch (error) {
    if (error instanceof InvalidCuratedRecordError) return { current: false, reason: 'invalid-record' }
    throw error
  }
  if (record.id !== recordId || record.provenance?.policyVersion !== CURATOR_POLICY_VERSION
      || !Object.hasOwn(record.provenance.sourceHashes, memory.id)
      || !matchesEpisodicSourceHash(memory, record.provenance.sourceHashes[memory.id]!)
      || review.status !== (record.suitableForTraining ? 'accepted' : 'rejected')
      || (record.suitableForTraining && isUnpromptedAutonomousConversation(memory))
      || (record.provenance.kind === 'synthetic-exchange'
          && record.suitableForTraining
          && !memory.response?.trim()
          && (record.assistantResponse !== memory.content
              || /^(?:none|n\/a|null)\b/i.test(record.userMessage ?? '')
              || (record.userMessage ?? '').trim() === memory.content.trim()))) {
    return { current: false, reason: 'decision-mismatch' }
  }
  const resolvedType = resolveCuratorMemoryType(memory)
  const sourceMeta = memory.metadata && typeof memory.metadata === 'object' && !Array.isArray(memory.metadata)
    ? memory.metadata as Record<string, unknown>
    : null
  if (record.suitableForTraining && detectPersonalizationHygieneRejection({
    text: memory.content,
    userMessage: record.userMessage,
    assistantResponse: record.assistantResponse,
    memoryType: record.memoryType,
    tags: memory.tags,
    flags: record.flags,
    metadata: sourceMeta,
  })) {
    return { current: false, reason: 'hygiene-invalidated' }
  }
  if (!record.suitableForTraining && record.flags.includes('excluded-memory-type')) {
    const policy = loadProfileMemoryTypePolicy(username)
    if (!isMemoryTypeExcludedByPolicy(policy, resolvedType) && !detectPersonalizationHygieneRejection({
      text: memory.content,
      assistantResponse: memory.response ?? memory.content,
      userMessage: memory.response ? memory.content : undefined,
      memoryType: resolvedType,
      tags: memory.tags,
      metadata: sourceMeta,
    })) {
      return { current: false, reason: 'policy-re-enabled' }
    }
  }
  return { current: true }
}

export function curatedRecordFilename(
  memory: Pick<CuratedMemory, 'id' | 'originalTimestamp'>,
): string {
  const timestamp = new Date(memory.originalTimestamp)
  if (Number.isNaN(timestamp.getTime())) {
    throw new Error(`Curated memory ${memory.id} has an invalid original timestamp`)
  }
  const date = timestamp.toISOString().slice(0, 10)
  if (/^[A-Za-z0-9._-]{1,120}$/.test(memory.id)) return `${date}-${memory.id}.json`

  const digest = createHash('sha256').update(memory.id).digest('hex').slice(0, 12)
  const safeId = `${encodeURIComponent(memory.id).replace(/%/g, '_').slice(0, 96)}-${digest}`
  if (!safeId) throw new Error(`Curated memory ${memory.id} has an invalid id`)
  return `${date}-${safeId}.json`
}
