/** Bounded, profile-scoped memory sampling shared by curiosity workflows. */

import path from 'node:path'
import { loadBufferForUser } from './conversation-buffer.js'
import { ENCRYPTED_EXTENSION, isProfileEncrypted, isProfileUnlocked } from './encryption.js'
import { scanEpisodicMemoryRecords } from './memory.js'
import { storageClient } from './storage-client.js'

export const DEFAULT_CURIOSITY_SAMPLE_SIZE = 5
export const DEFAULT_CURIOSITY_DECAY_DAYS = 14
export const DEFAULT_CURIOSITY_CANDIDATE_LIMIT = 250
export const DEFAULT_CURIOSITY_MEMORY_BYTES = 256_000
export const MAX_CURIOSITY_SAMPLE_SIZE = 20
export const MAX_CURIOSITY_CANDIDATE_LIMIT = 1_000

const GENERATED_INNER_TYPES = new Set([
  'curiosity_question',
  'daydream',
  'dream',
  'inner_dialogue',
  'reasoning',
  'reflection',
  'reflection_summary',
])

const TECHNICAL_KEYWORDS = [
  'metahuman', 'ai agent', 'organizer', 'reflector', 'boredom-service',
  'llm', 'ollama', 'typescript', 'package.json', 'astro', 'dev server',
  'audit', 'persona', 'memory system', 'cli', 'codebase', 'development',
]

export interface CuriosityMemoryEvidence {
  __memoryId: string
  id: string
  timestamp: string
  type: string
  content: string
  role?: string
  source?: string
  cognitiveMode?: string
}

export interface CuriosityMemorySamplingDiagnostics {
  filesConsidered: number
  filesRead: number
  skippedMalformed: number
  skippedOversize: number
  skippedGenerated: number
  skippedEmpty: number
}

export interface CuriosityMemorySample {
  memories: CuriosityMemoryEvidence[]
  diagnostics: CuriosityMemorySamplingDiagnostics
}

export interface CuriosityMemorySamplingOptions {
  username: string
  sampleSize?: number
  decayDays?: number
  candidateLimit?: number
  maxFileBytes?: number
  now?: number
  random?: () => number
}

function positiveInteger(value: number | undefined, fallback: number, maximum: number, field: string): number {
  const resolved = value ?? fallback
  if (!Number.isInteger(resolved) || resolved <= 0 || resolved > maximum) {
    throw new Error(`${field} must be a positive integer no greater than ${maximum}`)
  }
  return resolved
}

function positiveNumber(value: number | undefined, fallback: number, field: string): number {
  const resolved = value ?? fallback
  if (!Number.isFinite(resolved) || resolved <= 0) {
    throw new Error(`${field} must be a positive number`)
  }
  return resolved
}

function normalizeType(memory: Record<string, unknown>): string {
  const metadata = memory.metadata && typeof memory.metadata === 'object'
    ? memory.metadata as Record<string, unknown>
    : undefined
  const value = memory.type ?? metadata?.type ?? 'observation'
  return typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : 'observation'
}

function fallbackMemoryId(relativePath: string): string {
  const withoutEnc = relativePath.endsWith(ENCRYPTED_EXTENSION)
    ? relativePath.slice(0, -ENCRYPTED_EXTENSION.length)
    : relativePath
  return path.basename(withoutEnc, '.json')
}

function weightedIndex(weights: number[], random: () => number): number {
  const sample = random()
  if (!Number.isFinite(sample) || sample < 0 || sample >= 1) {
    throw new Error('Curiosity memory random source must return a number from 0 up to but not including 1')
  }
  const total = weights.reduce((sum, weight) => sum + weight, 0)
  if (total <= 0) return -1
  let cursor = sample * total
  for (let index = 0; index < weights.length; index += 1) {
    cursor -= weights[index]
    if (cursor <= 0) return index
  }
  return weights.length - 1
}

export function selectCuriosityMemories(
  candidates: CuriosityMemoryEvidence[],
  sampleSize: number,
  decayDays: number,
  now: number,
  random: () => number = Math.random,
): CuriosityMemoryEvidence[] {
  positiveInteger(sampleSize, DEFAULT_CURIOSITY_SAMPLE_SIZE, MAX_CURIOSITY_SAMPLE_SIZE, 'sampleSize')
  positiveNumber(decayDays, DEFAULT_CURIOSITY_DECAY_DAYS, 'decayDays')
  if (!Number.isFinite(now) || now < 0) throw new Error('now must be a non-negative timestamp')
  const remaining = [...candidates]
  const selected: CuriosityMemoryEvidence[] = []

  while (remaining.length > 0 && selected.length < sampleSize) {
    const weights = remaining.map(memory => {
      const ageDays = Math.max(0, now - Date.parse(memory.timestamp)) / 86_400_000
      let weight = Math.exp(-ageDays / decayDays)
      const content = memory.content.toLowerCase()
      if (TECHNICAL_KEYWORDS.some(keyword => content.includes(keyword))) weight *= 0.3
      return weight
    })
    const index = weightedIndex(weights, random)
    if (index < 0) break
    selected.push(remaining.splice(index, 1)[0])
  }

  return selected
}

/**
 * Read only the newest bounded candidate set through the canonical profile-scoped,
 * encryption-aware episodic scanner, then select distinct memories by recency weight.
 * Locked or unavailable profiles fail closed; unreadable records are counted explicitly.
 */
export async function sampleCuriosityMemories(
  options: CuriosityMemorySamplingOptions,
): Promise<CuriosityMemorySample> {
  const username = options.username.trim()
  if (!username) throw new Error('Curiosity memory sampling requires a username')
  const sampleSize = positiveInteger(options.sampleSize, DEFAULT_CURIOSITY_SAMPLE_SIZE, MAX_CURIOSITY_SAMPLE_SIZE, 'sampleSize')
  const candidateLimit = positiveInteger(
    options.candidateLimit,
    DEFAULT_CURIOSITY_CANDIDATE_LIMIT,
    MAX_CURIOSITY_CANDIDATE_LIMIT,
    'candidateLimit',
  )
  if (candidateLimit < sampleSize) throw new Error('candidateLimit must be at least sampleSize')
  const decayDays = positiveNumber(options.decayDays, DEFAULT_CURIOSITY_DECAY_DAYS, 'decayDays')
  const maxFileBytes = positiveInteger(options.maxFileBytes, DEFAULT_CURIOSITY_MEMORY_BYTES, 10_000_000, 'maxFileBytes')
  const now = options.now ?? Date.now()
  if (!Number.isFinite(now) || now < 0) throw new Error('now must be a non-negative timestamp')

  const status = storageClient.status(username)
  if (!status.available) {
    throw new Error(status.error || `Profile storage is unavailable or locked for ${username}`)
  }

  const resolved = storageClient.resolvePath({ username, category: 'memory', subcategory: 'episodic' })
  if (!resolved.success || !resolved.path || !resolved.profileRoot) {
    throw new Error(resolved.error || `Cannot resolve episodic memory for ${username}`)
  }
  if (isProfileEncrypted(resolved.profileRoot) && !isProfileUnlocked(resolved.profileRoot)) {
    throw new Error('Profile is locked. Please unlock with your encryption password.')
  }

  const diagnostics: CuriosityMemorySamplingDiagnostics = {
    filesConsidered: 0,
    filesRead: 0,
    skippedMalformed: 0,
    skippedOversize: 0,
    skippedGenerated: 0,
    skippedEmpty: 0,
  }
  const candidates: CuriosityMemoryEvidence[] = []

  for (const outcome of scanEpisodicMemoryRecords(username, {
    maxFiles: candidateLimit,
    maxFileSizeBytes: maxFileBytes,
    newestFirst: true,
  })) {
    diagnostics.filesConsidered += 1
    if (outcome.status === 'failed') {
      if (/locked/i.test(outcome.error)) {
        throw new Error(outcome.error)
      }
      if (/exceeds \d+ bytes/i.test(outcome.error)) {
        diagnostics.skippedOversize += 1
        continue
      }
      diagnostics.filesRead += 1
      if (/Missing or invalid (content|timestamp) field/i.test(outcome.error)) {
        diagnostics.skippedEmpty += 1
      } else {
        diagnostics.skippedMalformed += 1
      }
      continue
    }

    diagnostics.filesRead += 1
    const memory = outcome.record.event as unknown as Record<string, unknown>
    const type = normalizeType(memory)
    if (GENERATED_INNER_TYPES.has(type)) {
      diagnostics.skippedGenerated += 1
      continue
    }
    const content = typeof memory.content === 'string' ? memory.content : ''
    const timestamp = typeof memory.timestamp === 'string' ? memory.timestamp : ''
    if (!content.trim() || !timestamp || Number.isNaN(Date.parse(timestamp))) {
      diagnostics.skippedEmpty += 1
      continue
    }
    const id = typeof memory.id === 'string' && memory.id.trim()
      ? memory.id.trim()
      : fallbackMemoryId(outcome.record.relativePath)
    const metadata = memory.metadata && typeof memory.metadata === 'object' && !Array.isArray(memory.metadata)
      ? memory.metadata as Record<string, unknown> : {}
    candidates.push({
      __memoryId: id,
      id,
      timestamp: new Date(timestamp).toISOString(),
      type,
      content,
      ...(typeof metadata.role === 'string' ? { role: metadata.role } : {}),
      ...(typeof metadata.source === 'string' ? { source: metadata.source } : {}),
      ...(typeof metadata.cognitiveMode === 'string' ? { cognitiveMode: metadata.cognitiveMode } : {}),
    })
  }

  try {
    const innerMessages = loadBufferForUser(username, 'inner').messages
    for (const msg of innerMessages.slice(-20)) {
      const tags = msg.meta && typeof msg.meta === 'object' && Array.isArray(msg.meta.tags)
        ? msg.meta.tags
        : []
      if (!tags.includes('visual-observation')) continue
      const content = typeof msg.content === 'string' ? msg.content.trim() : ''
      const tsIso = typeof msg.timestamp === 'number' && Number.isFinite(msg.timestamp)
        ? new Date(msg.timestamp).toISOString()
        : typeof msg.timestamp === 'string' && !Number.isNaN(Date.parse(msg.timestamp))
          ? new Date(msg.timestamp).toISOString()
          : ''
      if (!content || !tsIso) continue
      const id = typeof msg.meta?.idempotencyKey === 'string' && msg.meta.idempotencyKey.trim()
        ? msg.meta.idempotencyKey.trim()
        : `inner-obs:${tsIso}`
      if (candidates.some(c => c.id === id)) continue
      candidates.push({
        __memoryId: id,
        id,
        timestamp: tsIso,
        type: 'observation',
        content,
        source: 'autonomy',
        cognitiveMode: 'environment',
      })
    }
  } catch {
    // Profile inner buffer may not exist in isolated unit-test fixtures
  }

  candidates.sort((left, right) => right.timestamp.localeCompare(left.timestamp))
  return {
    memories: selectCuriosityMemories(candidates, sampleSize, decayDays, now, options.random),
    diagnostics,
  }
}
