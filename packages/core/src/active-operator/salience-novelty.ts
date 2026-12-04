import { createHash } from 'node:crypto'

export type TextEmbeddingProvider = (text: string) => Promise<number[]>

const EMBEDDING_CACHE_LIMIT = 256
const embeddingCache = new Map<string, number[]>()

function normalizeText(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase()
}

function cacheKey(text: string): string {
  return createHash('sha1').update(normalizeText(text)).digest('hex')
}

function getCachedEmbedding(key: string): number[] | undefined {
  const hit = embeddingCache.get(key)
  if (hit) {
    embeddingCache.delete(key)
    embeddingCache.set(key, hit)
  }
  return hit
}

function setCachedEmbedding(key: string, vector: number[]): void {
  if (embeddingCache.has(key)) {
    embeddingCache.delete(key)
  } else if (embeddingCache.size >= EMBEDDING_CACHE_LIMIT) {
    const oldest = embeddingCache.keys().next().value
    if (oldest !== undefined) embeddingCache.delete(oldest)
  }
  embeddingCache.set(key, vector)
}

export function clearSalienceEmbeddingCache(): void {
  embeddingCache.clear()
}

export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  const len = Math.min(a.length, b.length)
  if (len === 0) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < len; i += 1) {
    const va = a[i]
    const vb = b[i]
    dot += va * vb
    normA += va * va
    normB += vb * vb
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB)
  if (!Number.isFinite(denom) || denom <= 1e-12) return 0
  return Math.max(-1, Math.min(1, dot / denom))
}

function extractShingles(text: string): Set<string> {
  const cleaned = normalizeText(text).replace(/[^\p{L}\p{N}\s']/gu, ' ')
  const tokens = cleaned.split(/\s+/).filter(Boolean)
  const shingles = new Set<string>()
  for (const tok of tokens) {
    if (tok.length >= 2) shingles.add(`w:${tok}`)
  }
  const compact = tokens.join(' ')
  for (let idx = 0; idx + 4 <= compact.length; idx += 1) {
    shingles.add(`c:${compact.slice(idx, idx + 4)}`)
  }
  return shingles
}

/**
 * Deterministic CPU lexical/character-shingle Jaccard similarity in `[0, 1]`.
 * Used when no embedding service is supplied or when running offline replay tests.
 */
export function shingleSimilarity(textA: string, textB: string): number {
  const normA = normalizeText(textA)
  const normB = normalizeText(textB)
  if (!normA || !normB) return 0
  if (normA === normB) return 1
  const setA = extractShingles(normA)
  const setB = extractShingles(normB)
  if (setA.size === 0 || setB.size === 0) return 0
  let intersection = 0
  for (const item of setA) {
    if (setB.has(item)) intersection += 1
  }
  const union = setA.size + setB.size - intersection
  return union > 0 ? intersection / union : 0
}

export async function embedTextCached(
  text: string,
  embedFn: TextEmbeddingProvider,
): Promise<number[] | null> {
  const normalized = normalizeText(text)
  if (!normalized) return null
  const key = cacheKey(normalized)
  const cached = getCachedEmbedding(key)
  if (cached) return cached
  try {
    const vector = await embedFn(text.trim())
    if (Array.isArray(vector) && vector.length > 0 && vector.every(v => typeof v === 'number' && Number.isFinite(v))) {
      setCachedEmbedding(key, vector)
      return vector
    }
    return null
  } catch {
    return null
  }
}

export async function computePairSimilarity(
  textA: string,
  textB: string,
  embedFn?: TextEmbeddingProvider,
): Promise<number> {
  if (!textA.trim() || !textB.trim()) return 0
  if (normalizeText(textA) === normalizeText(textB)) return 1
  if (embedFn) {
    const [vecA, vecB] = await Promise.all([
      embedTextCached(textA, embedFn),
      embedTextCached(textB, embedFn),
    ])
    if (vecA && vecB && vecA.length === vecB.length) {
      // Map cosine [-1, 1] -> [0, 1] with 0 floor for orthogonal/unrelated embeddings
      return Math.max(0, Math.min(1, cosineSimilarity(vecA, vecB)))
    }
  }
  return shingleSimilarity(textA, textB)
}

export interface RollingNoveltyScores {
  /** `1 - maxSimilarity` of latest human turn vs preceding human turns (`null` when < 2 user turns). */
  humanTurnNovelty: number | null
  /** `maxSimilarity` of latest inner thought/reflection vs preceding inner entries (`null` when < 2 inner entries). */
  innerRuminationScore: number | null
}

export async function scoreRollingNoveltyAndRumination(params: {
  userMessages: string[]
  innerMessages: string[]
  windowSize?: number
  embedFn?: TextEmbeddingProvider
}): Promise<RollingNoveltyScores> {
  const windowSize = Math.max(1, Math.min(12, Math.trunc(params.windowSize ?? 5)))
  const cleanUsers = params.userMessages.map(m => m.trim()).filter(Boolean)
  const cleanInner = params.innerMessages.map(m => m.trim()).filter(Boolean)

  let humanTurnNovelty: number | null = null
  if (cleanUsers.length >= 2) {
    const latestUser = cleanUsers[cleanUsers.length - 1]
    const priorUsers = cleanUsers.slice(Math.max(0, cleanUsers.length - 1 - windowSize), -1)
    const sims = await Promise.all(priorUsers.map(prev => computePairSimilarity(latestUser, prev, params.embedFn)))
    const maxSim = sims.length > 0 ? Math.max(...sims) : 0
    humanTurnNovelty = Math.max(0, Math.min(1, 1 - maxSim))
  }

  let innerRuminationScore: number | null = null
  if (cleanInner.length >= 2) {
    const latestInner = cleanInner[cleanInner.length - 1]
    const priorInner = cleanInner.slice(Math.max(0, cleanInner.length - 1 - windowSize), -1)
    const sims = await Promise.all(priorInner.map(prev => computePairSimilarity(latestInner, prev, params.embedFn)))
    innerRuminationScore = sims.length > 0 ? Math.max(0, Math.min(1, Math.max(...sims))) : 0
  }

  return { humanTurnNovelty, innerRuminationScore }
}

export interface CompactTurnSignals {
  speaker: 'user' | 'assistant' | 'other'
  addressedRobot: boolean
  requestConfidence: number
  /** Active first-person wish from the speaker (0 when negated or attributed to a third party). */
  speakerWishConfidence: number
  wishAttribution: 'none' | 'speaker' | 'third_party' | 'negated'
  correctionOrCancelConfidence: number
  frustrationConfidence: number
}

const THIRD_PARTY_WISH_RE = /\b(?:he|she|they|my\s+(?:friend|partner|wife|husband|kid|sister|brother|mom|dad))\s+(?:really\s+)?(?:wants?|wished|wishes|would\s+love|is\s+hoping\s+for)\b/i
const NEGATED_WISH_RE = /\b(?:i\s+(?:don'?t|do\s+not|no\s+longer)\s+(?:really\s+)?(?:want|wish|need|care\s+for)|never\s*mind|changed\s+my\s+mind|not\s+anymore)\b/i
const SPEAKER_WISH_RE = /\b(?:i\s+(?:really\s+)?(?:wish|would\s+love|wanna|want\s+to\s+have|hope\s+i\s+can)|i'?d\s+love\s+(?:to|some|a)|if\s+only\s+i\s+had)\b/i
const REQUEST_RE = /(?:\?$|\b(?:can\s+you|could\s+you|please|would\s+you|help\s+me|show\s+me|tell\s+me|look\s+for|find\s+the|walk|turn|come\s+here|stop)\b)/i
const CORRECTION_RE = /\b(?:no[,\s]+(?:not\s+that|i\s+meant|stop)|wait[,\s]|actually[,\s]+i\s+meant|that'?s\s+(?:wrong|not\s+what\s+i)|don'?t\s+do\s+that|cancel\s+that|stop\s+doing)\b/i
const FRUSTRATION_RE = /\b(?:ugh+|seriously\??|why\s+do\s+you\s+keep|you\s+keep\s+repeating|broken|annoying|stop\s+repeating|wtf|frustrat(?:ed|ing))\b/i
const ADDRESSED_ROBOT_RE = /\b(?:ainekio|hey\s+buddy|hey\s+robot|can\s+you|could\s+you|look\s+at\s+me)\b/i

/**
 * Extracts attribution-preserving conversational cues without an extra LLM call:
 * preserves speaker vs. third-party wishes ("She wants ice cream") and wish negation
 * ("I don't want ice cream anymore").
 */
export function extractCompactTurnSignals(
  utterance: string,
  speaker: 'user' | 'assistant' | 'other' = 'user',
): CompactTurnSignals {
  const trimmed = utterance.trim()
  if (!trimmed) {
    return {
      speaker,
      addressedRobot: false,
      requestConfidence: 0,
      speakerWishConfidence: 0,
      wishAttribution: 'none',
      correctionOrCancelConfidence: 0,
      frustrationConfidence: 0,
    }
  }

  let wishAttribution: CompactTurnSignals['wishAttribution'] = 'none'
  let speakerWishConfidence = 0

  if (NEGATED_WISH_RE.test(trimmed)) {
    wishAttribution = 'negated'
    speakerWishConfidence = 0
  } else if (THIRD_PARTY_WISH_RE.test(trimmed) && !SPEAKER_WISH_RE.test(trimmed)) {
    wishAttribution = 'third_party'
    speakerWishConfidence = 0
  } else if (speaker === 'user' && SPEAKER_WISH_RE.test(trimmed)) {
    wishAttribution = 'speaker'
    speakerWishConfidence = 0.85
  }

  const requestConfidence = speaker === 'user' && REQUEST_RE.test(trimmed) ? 0.85 : 0
  const correctionOrCancelConfidence = speaker === 'user' && CORRECTION_RE.test(trimmed)
    ? 0.9
    : wishAttribution === 'negated'
      ? 0.75
      : 0
  const frustrationConfidence = speaker === 'user' && FRUSTRATION_RE.test(trimmed) ? 0.85 : 0
  const addressedRobot = speaker === 'user' && (ADDRESSED_ROBOT_RE.test(trimmed) || requestConfidence > 0)

  return {
    speaker,
    addressedRobot,
    requestConfidence,
    speakerWishConfidence,
    wishAttribution,
    correctionOrCancelConfidence,
    frustrationConfidence,
  }
}
