import {
  cosineSimilarityFloat32,
  getSemanticEmbeddingSync,
} from '../subconscious-governor/semantic-cache.js'
import type { CueRecalledDesire } from '../subconscious-governor/types.js'
import { desirePlanExecutionErrors } from './plan-policy.js'
import type { Desire, DesireStatus } from './types.js'

export const DESIRE_STATUSES: readonly DesireStatus[] = [
  'nascent', 'pending', 'evaluating', 'planning', 'questioning', 'reviewing',
  'awaiting_approval', 'approved', 'executing', 'awaiting_review',
  'needs_attention', 'paused', 'completed', 'rejected', 'abandoned', 'archived', 'failed',
]

export const OPEN_DESIRE_STATUSES: readonly DesireStatus[] = [
  'nascent', 'pending', 'evaluating', 'planning', 'questioning', 'reviewing',
  'awaiting_approval', 'approved', 'executing', 'awaiting_review',
  'needs_attention', 'paused',
]

/** Desires committed to the operational lifecycle and visible to Robot Status. */
export const ACTIVE_DESIRE_STATUSES: readonly DesireStatus[] = [
  'pending', 'evaluating', 'planning', 'questioning', 'reviewing',
  'awaiting_approval', 'approved', 'executing', 'awaiting_review', 'needs_attention',
]

export const NEEDS_ACTION_DESIRE_STATUSES: readonly DesireStatus[] = [
  'questioning', 'awaiting_approval', 'needs_attention',
]

/** Mutually exclusive dashboard bucket for work progressing without owner input. */
export const IN_PROGRESS_DESIRE_STATUSES: readonly DesireStatus[] = [
  'evaluating', 'planning', 'reviewing', 'approved', 'executing', 'awaiting_review',
]

/** Mutually exclusive dashboard bucket for dormant or not-yet-admitted work. */
export const WAITING_DESIRE_STATUSES: readonly DesireStatus[] = [
  'nascent', 'pending', 'paused',
]

export const TERMINAL_DESIRE_STATUSES: readonly DesireStatus[] = [
  'completed', 'rejected', 'abandoned', 'archived', 'failed',
]

export type DesireStatusGroup = 'all' | 'open' | 'active' | 'waiting' | 'needs_action' | 'completed' | 'archived'

const STATUS_GROUPS: Record<Exclude<DesireStatusGroup, 'all'>, readonly DesireStatus[]> = {
  open: OPEN_DESIRE_STATUSES,
  active: ACTIVE_DESIRE_STATUSES,
  waiting: WAITING_DESIRE_STATUSES,
  needs_action: NEEDS_ACTION_DESIRE_STATUSES,
  completed: ['completed', 'failed'],
  archived: ['rejected', 'abandoned', 'archived'],
}

export function isDesireStatus(value: string): value is DesireStatus {
  return DESIRE_STATUSES.includes(value as DesireStatus)
}

export function statusesForDesireGroup(group: DesireStatusGroup): readonly DesireStatus[] {
  return group === 'all' ? DESIRE_STATUSES : STATUS_GROUPS[group]
}

export function isOpenDesire(desire: Pick<Desire, 'status'>): boolean {
  return OPEN_DESIRE_STATUSES.includes(desire.status)
}

export function isActiveDesire(desire: Pick<Desire, 'status'>): boolean {
  return ACTIVE_DESIRE_STATUSES.includes(desire.status)
}

/** Awareness only. Full intentions and plans belong to the selected Agency workflow. */
export type DesireRecommendedOperation = 'nurture' | 'plan' | 'execute' | 'review' | null

export interface DesireAwareness {
  id: string
  title: string
  status: DesireStatus
  strength?: number
  nextAction: 'desire-agent' | 'owner_input' | 'execution_result'
  recommendedOperation?: DesireRecommendedOperation
  resonanceScore?: number
  cueSource?: string
  updatedAt: string
}

export function recommendedOperationForStatus(status: DesireStatus): DesireRecommendedOperation {
  if (status === 'nascent' || status === 'evaluating') return 'nurture'
  if (status === 'pending' || status === 'planning' || status === 'reviewing') return 'plan'
  if (status === 'approved') return 'execute'
  if (status === 'awaiting_review') return 'review'
  return null
}

export function projectDesireAwareness(
  value: unknown,
  limit = 5,
  options?: {
    includeNascent?: boolean
    includeStrength?: boolean
    includeRecommendedOperation?: boolean
    cueRecalledById?: ReadonlyMap<string, CueRecalledDesire>
  },
): DesireAwareness[] {
  if (!Array.isArray(value)) return []
  const text = (v: unknown, length: number) => typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, length) : ''
  const includeNascent = options?.includeNascent === true
  const includeStrength = options?.includeStrength === true
  const includeRecommendedOperation = options?.includeRecommendedOperation === true
  const cueRecalledById = options?.cueRecalledById
  return value.flatMap(item => {
    if (!item || typeof item !== 'object') return []
    const id = text((item as Record<string, unknown>).id, 160)
    const title = text((item as Record<string, unknown>).title, 120)
    if (!id || !title) return []
    const recalled = cueRecalledById?.get(id)
    const allowed = isActiveDesire(item as Pick<Desire, 'status'>)
      || (includeNascent && (item as Pick<Desire, 'status'>).status === 'nascent')
      || (Boolean(recalled) && isOpenDesire(item as Pick<Desire, 'status'>))
    if (!allowed) return []
    const status = (item as Pick<Desire, 'status'>).status
    const rawStrength = includeStrength ? (item as Record<string, unknown>).strength : undefined
    const strength = typeof rawStrength === 'number' && Number.isFinite(rawStrength)
      ? Math.round(rawStrength * 1000) / 1000
      : undefined
    return [{
      id, title, status,
      ...(strength !== undefined ? { strength } : {}),
      nextAction: NEEDS_ACTION_DESIRE_STATUSES.includes(status) ? 'owner_input' as const
        : status === 'executing' ? 'execution_result' as const : 'desire-agent' as const,
      ...(includeRecommendedOperation ? { recommendedOperation: recommendedOperationForStatus(status) } : {}),
      ...(recalled
        ? {
            resonanceScore: Math.round(recalled.resonanceScore * 1000) / 1000,
            cueSource: text(recalled.cueSource, 120),
          }
        : {}),
      updatedAt: text((item as Record<string, unknown>).updatedAt, 80),
    }]
  }).slice(0, limit)
}

const CUE_STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'around', 'as', 'at', 'be', 'been', 'by', 'can', 'do',
  'for', 'from', 'go', 'has', 'have', 'in', 'into', 'is', 'it', 'its', 'my', 'near',
  'of', 'on', 'or', 'our', 'out', 'over', 'some', 'that', 'the', 'their', 'them',
  'there', 'these', 'this', 'those', 'to', 'under', 'up', 'was', 'we', 'were',
  'with', 'you', 'your',
])

function stemCueToken(word: string): string {
  if (word.length <= 3) return word
  if (word.endsWith('ies') && word.length > 4) return `${word.slice(0, -3)}y`
  if (word.endsWith('es') && (word.endsWith('ches') || word.endsWith('shes') || word.endsWith('xes') || word.endsWith('zes') || word.endsWith('sses'))) {
    return word.slice(0, -2)
  }
  if (word.endsWith('s') && !word.endsWith('ss') && !word.endsWith('us') && !word.endsWith('is')) {
    return word.slice(0, -1)
  }
  return word
}

function extractCueContentTokens(raw: string): string[] {
  const cleaned = raw.toLowerCase().replace(/[^a-z0-9\s]/g, ' ')
  const tokens: string[] = []
  const seen = new Set<string>()
  for (const part of cleaned.split(/\s+/)) {
    if (part.length < 2 || CUE_STOPWORDS.has(part)) continue
    const stemmed = stemCueToken(part)
    if (stemmed.length < 2 || CUE_STOPWORDS.has(stemmed) || seen.has(stemmed)) continue
    seen.add(stemmed)
    tokens.push(stemmed)
  }
  return tokens
}

export function findCueMatchedDesires(params: {
  username: string
  desires: Desire[]
  cueTexts: Array<{ source: string; text: string }>
  minSimilarity?: number
  limit?: number
  triggerEmbeddingWarm?: boolean
}): CueRecalledDesire[] {
  const minSimilarity = params.minSimilarity ?? 0.22
  const limit = Math.max(1, params.limit ?? 5)
  const triggerWarm = params.triggerEmbeddingWarm === true
  const nowIso = new Date().toISOString()

  const validCues = params.cueTexts
    .map(cue => ({
      source: typeof cue?.source === 'string' && cue.source.trim() ? cue.source.trim() : 'scene',
      text: typeof cue?.text === 'string' ? cue.text.replace(/\s+/g, ' ').trim() : '',
    }))
    .filter(cue => cue.text.length > 0)

  if (validCues.length === 0 || !Array.isArray(params.desires) || params.desires.length === 0) {
    return []
  }

  const preparedCues = validCues.map(cue => ({
    ...cue,
    vec: getSemanticEmbeddingSync(cue.text, { username: params.username, triggerWarm }),
    tokens: extractCueContentTokens(cue.text),
  }))

  const bestById = new Map<string, { recalled: CueRecalledDesire; strength: number }>()

  for (const desire of params.desires) {
    if (!desire || typeof desire.id !== 'string' || !desire.id.trim()) continue
    if (!isOpenDesire(desire)) continue
    const title = typeof desire.title === 'string' ? desire.title.trim() : ''
    if (!title) continue
    const fullText = [title, desire.description, desire.reason]
      .filter((part): part is string => typeof part === 'string' && Boolean(part.trim()))
      .join(' — ')

    const titleVec = getSemanticEmbeddingSync(title, { username: params.username, triggerWarm })
    const fullVec = fullText !== title
      ? getSemanticEmbeddingSync(fullText, { username: params.username, triggerWarm })
      : titleVec
    const titleTokenSet = new Set(extractCueContentTokens(title))
    const fullTokenSet = new Set(extractCueContentTokens(fullText))

    let bestScore = 0
    let bestCueLabel = ''

    for (const cue of preparedCues) {
      const embSim = Math.max(
        0,
        cosineSimilarityFloat32(cue.vec, titleVec),
        cosineSimilarityFloat32(cue.vec, fullVec),
      )

      let matchedInFull = 0
      let matchedInTitle = 0
      for (const tok of cue.tokens) {
        if (fullTokenSet.has(tok)) matchedInFull += 1
        if (titleTokenSet.has(tok)) matchedInTitle += 1
      }
      const cueCoverage = cue.tokens.length > 0 ? matchedInFull / cue.tokens.length : 0
      const tokenBoost = matchedInFull > 0
        ? (0.45 * cueCoverage)
          + (matchedInTitle > 0 ? 0.16 : 0)
          + (matchedInFull >= 2 ? 0.1 : 0)
        : 0

      const resonance = Math.min(1, Number(Math.max(embSim, embSim * 0.55 + tokenBoost).toFixed(4)))
      if (resonance > bestScore) {
        bestScore = resonance
        bestCueLabel = `${cue.source}:${cue.text}`
      }
    }

    if (bestScore >= minSimilarity) {
      const prev = bestById.get(desire.id)
      const strength = typeof desire.strength === 'number' && Number.isFinite(desire.strength) ? desire.strength : 0
      if (!prev || bestScore > prev.recalled.resonanceScore) {
        bestById.set(desire.id, {
          strength,
          recalled: {
            desireId: desire.id,
            title,
            status: desire.status,
            resonanceScore: bestScore,
            cueSource: bestCueLabel,
            recalledAt: nowIso,
          },
        })
      }
    }
  }

  return Array.from(bestById.values())
    .sort((a, b) => b.recalled.resonanceScore - a.recalled.resonanceScore || b.strength - a.strength)
    .slice(0, limit)
    .map(entry => entry.recalled)
}

const OWNER_ADVANCE_TARGETS: Record<DesireStatus, DesireStatus[]> = {
  nascent: ['pending', 'planning', 'paused', 'archived', 'abandoned'],
  pending: ['planning', 'paused', 'archived', 'abandoned'],
  evaluating: ['planning', 'pending', 'paused', 'archived', 'abandoned'],
  planning: ['paused', 'archived', 'abandoned'],
  questioning: ['planning', 'paused', 'archived', 'abandoned'],
  reviewing: ['planning', 'paused', 'archived', 'abandoned'],
  awaiting_approval: ['planning', 'paused', 'archived', 'abandoned'],
  approved: ['planning', 'paused', 'archived', 'abandoned'],
  // Work Coordinator owns an active execution until it reaches outcome review.
  executing: [],
  awaiting_review: ['needs_attention', 'archived'],
  needs_attention: ['planning', 'paused', 'archived'],
  paused: ['nascent', 'pending', 'planning', 'archived'],
  completed: ['archived'],
  rejected: ['pending', 'archived'],
  abandoned: ['pending', 'archived'],
  archived: ['pending', 'planning'],
  failed: ['pending', 'needs_attention', 'archived'],
}

const OWNER_RESET_TARGETS: readonly DesireStatus[] = ['nascent', 'pending', 'planning', 'paused']

export function allowedOwnerAdvanceTargets(status: DesireStatus): readonly DesireStatus[] {
  return OWNER_ADVANCE_TARGETS[status]
}

export function canOwnerAdvanceDesire(from: DesireStatus, to: DesireStatus): boolean {
  return OWNER_ADVANCE_TARGETS[from].includes(to)
}

export function allowedOwnerResetTargets(): readonly DesireStatus[] {
  return OWNER_RESET_TARGETS
}

export function canOwnerResetDesireTo(status: DesireStatus): boolean {
  return OWNER_RESET_TARGETS.includes(status)
}

export function validateDesireForUserApproval(desire: Desire): string | null {
  if (desire.status !== 'awaiting_approval') {
    return `Cannot approve desire in '${desire.status}' status; canonical plan review must first produce 'awaiting_approval'.`
  }
  if (!desire.plan || !desire.review) {
    return 'Cannot approve desire without a persisted plan and review.'
  }
  const errors = desirePlanExecutionErrors(desire.plan)
  if (errors.length) return `Cannot approve desire: ${errors.join('; ')}`
  if (desire.review.planId !== desire.plan.id
    || desire.review.planVersion !== desire.plan.version
    || desire.review.verdict !== 'approve') {
    return 'Cannot approve desire because its persisted review does not match the current plan version.'
  }
  return null
}
