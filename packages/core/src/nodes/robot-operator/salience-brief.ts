import {
  isDesireStatus,
  recommendedOperationForStatus,
  type DesireRecommendedOperation,
} from '../../agency/lifecycle-policy.js'
import type { AutonomyTarget } from '../../active-operator/activation.js'
import { resolveDominantDrive } from '../../active-operator/governor.js'
import type { SalienceLiveEvidenceSummary } from '../../active-operator/salience-live.js'
import type { ResumedObjectiveIntention } from '../../environment-interface/parallel-reflex.js'
import type {
  CueRecalledDesire,
  DriveChannelId,
  ForegroundMindState,
  SubconsciousSituationPacket,
} from '../../subconscious-governor/types.js'

const OVERNIGHT_DREAM_RESIDUE_MS = 18 * 3_600_000
const DAYDREAM_RESIDUE_MS = 4 * 3_600_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function trimSnippet(raw: unknown, maxLen = 140): string {
  if (typeof raw !== 'string') return ''
  const cleaned = raw.replace(/\s+/g, ' ').trim()
  if (!cleaned) return ''
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned
}

export function latestMessageContent(history: unknown, roleFilter?: string): string {
  if (!Array.isArray(history)) return ''
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const item = history[i]
    if (!isRecord(item)) continue
    if (roleFilter && item.role !== roleFilter) continue
    const text = trimSnippet(item.content, 120)
    if (text) return text
  }
  return ''
}

function isTimestampFresh(isoRaw: string | undefined | null, maxAgeMs: number, nowMs: number): boolean {
  if (!isoRaw || typeof isoRaw !== 'string') return false
  const parsed = Date.parse(isoRaw)
  if (!Number.isFinite(parsed)) return false
  const age = nowMs - parsed
  return age >= -60_000 && age <= maxAgeMs
}

function resolveFreshDreamResidueSummary(
  foregroundMind: ForegroundMindState | null | undefined,
  subconsciousSituation: SubconsciousSituationPacket | null | undefined,
  nowMs = Date.now(),
): string {
  if (subconsciousSituation?.recentDreamSummary?.trim()) {
    return subconsciousSituation.recentDreamSummary.trim()
  }
  if (
    foregroundMind?.recentOvernightDream?.summary
    && isTimestampFresh(foregroundMind.recentOvernightDream.recordedAt, OVERNIGHT_DREAM_RESIDUE_MS, nowMs)
  ) {
    return foregroundMind.recentOvernightDream.summary.trim()
  }
  if (subconsciousSituation?.recentDaydreamSummary?.trim()) {
    return subconsciousSituation.recentDaydreamSummary.trim()
  }
  if (
    foregroundMind?.recentDaydream?.summary
    && isTimestampFresh(foregroundMind.recentDaydream.recordedAt, DAYDREAM_RESIDUE_MS, nowMs)
  ) {
    return foregroundMind.recentDaydream.summary.trim()
  }
  return ''
}

export function resolveCueDesireStatus(
  cue: CueRecalledDesire,
  activeDesires: Array<Record<string, unknown>>,
): string {
  const matched = activeDesires.find(d => typeof d?.id === 'string' && d.id.trim() === cue.desireId)
  if (matched && typeof matched.status === 'string' && matched.status.trim()) {
    return matched.status.trim()
  }
  return cue.status
}

function extractNaturalCueLabel(cueSource: unknown): string | null {
  if (typeof cueSource !== 'string') return null
  const trimmed = cueSource.trim()
  if (!trimmed || trimmed.toLowerCase() === 'dormant') return null
  const viaMatch = /\bvia\s+(.+)$/i.exec(trimmed)
  const raw = viaMatch
    ? viaMatch[1]!
    : trimmed.replace(/^(?:scene|memory|dialogue|cue)\s*:\s*/i, '')
  const cleaned = raw.replace(/\s*\([^)]*%\s*\)/g, '').replace(/[._]+/g, ' ').trim()
  return cleaned || null
}

export function buildGroundedSalienceBrief(params: {
  operationId: string
  salienceReason: string
  evidence: SalienceLiveEvidenceSummary | null
  activeDesires: Array<Record<string, unknown>>
  conversationHistory: unknown
  innerHistory: unknown
  steerableExecutionIds: string[]
  overrideInstruction?: string
  overrideTarget?: AutonomyTarget | null
  resumedObjective?: ResumedObjectiveIntention['resumedObjective'] | null
  cueRecalledDesires?: CueRecalledDesire[]
  foregroundMind?: ForegroundMindState | null
  subconsciousSituation?: SubconsciousSituationPacket | null
  dominantDrive?: DriveChannelId | string | null
  driveScores?: Partial<Record<DriveChannelId, number>> | null
  nowMs?: number
}): { instruction: string; reason: string; target: AutonomyTarget | null } {
  const {
    operationId,
    salienceReason,
    evidence,
    activeDesires,
    conversationHistory,
    innerHistory,
    steerableExecutionIds,
    overrideInstruction,
    overrideTarget,
    resumedObjective,
    cueRecalledDesires,
    foregroundMind,
    subconsciousSituation,
    dominantDrive: rawDominantDrive,
    driveScores,
    nowMs = Date.now(),
  } = params

  const explicitTarget = overrideTarget !== undefined ? overrideTarget : undefined
  const recentUserSnippet = trimSnippet(evidence?.lastUserMessage, 110) || latestMessageContent(conversationHistory, 'user')
  const recentInnerSnippet = latestMessageContent(innerHistory)
  const allCueDesires = (cueRecalledDesires && cueRecalledDesires.length > 0)
    ? cueRecalledDesires
    : (foregroundMind?.cueRecalledDesires ?? [])
  const topCueDesire = allCueDesires[0] ?? null
  const topApprovedCueDesire = allCueDesires.find(
    d => Boolean(d?.desireId) && resolveCueDesireStatus(d, activeDesires) === 'approved',
  ) ?? null

  if (operationId === 'robot-autonomy-executor') {
    if (resumedObjective) {
      const nextHint = resumedObjective.nextHint?.trim()
      const resumeInstruction = overrideInstruction?.trim()
        || (nextHint
          ? `Resume parked objective "${resumedObjective.objective}": ${nextHint}`
          : `Resume parked objective: ${resumedObjective.objective}`)
      return {
        instruction: resumeInstruction,
        reason: salienceReason,
        target: explicitTarget !== undefined ? explicitTarget : null,
      }
    }

    const target: AutonomyTarget | null = explicitTarget !== undefined
      ? explicitTarget
      : (steerableExecutionIds.length > 0 ? { kind: 'execution', executionId: steerableExecutionIds[0]! } : null)
    if (overrideInstruction && overrideInstruction.trim()) {
      return { instruction: overrideInstruction.trim(), reason: salienceReason, target }
    }
    if (topApprovedCueDesire) {
      const cueLabel = extractNaturalCueLabel(topApprovedCueDesire.cueSource)
      return {
        instruction: cueLabel
          ? `Pursue cue-recalled desire "${topApprovedCueDesire.title}" after noticing ${cueLabel}.`
          : `Pursue cue-recalled desire "${topApprovedCueDesire.title}".`,
        reason: `${salienceReason} (cue-recalled desire: "${topApprovedCueDesire.title}")`,
        target,
      }
    }
    const curiosityWakeup = 'Full Auto curiosity wakeup: choose a meaningful autonomous activity based on SpatialCuriosity, desires, and enabled agents.'
    const settledWakeup = 'Full Auto wakeup: all nearby sectors have been inspected recently; pick a meaningful mental or agent activity.'
    const matchedName = evidence?.matchedPersonNames?.[0]
      ?? subconsciousSituation?.visiblePeople?.find(p => p.name && p.name !== 'unknown')?.name
      ?? null
    const dominantDrive = resolveDominantDrive({
      dominantDrive: rawDominantDrive,
      driveScores,
      reason: subconsciousSituation?.reason || salienceReason,
    })
    if (matchedName) {
      const socialInstruction = recentUserSnippet
        ? `Full Auto social check-in: ${matchedName} is in view and recently said "${recentUserSnippet}". Decide whether any follow-up, observation, or quiet availability is appropriate.`
        : `Full Auto social check-in: ${matchedName} is in view. Decide whether any follow-up, observation, or quiet availability is appropriate.`
      return {
        instruction: socialInstruction,
        reason: `${salienceReason} (recognized ${matchedName} in view)`,
        target,
      }
    }
    if (dominantDrive === 'social_engagement') {
      const socialInstruction = recentUserSnippet
        ? `Full Auto social check-in: recent human turn was "${recentUserSnippet}". Decide whether any follow-up, observation, or quiet availability is appropriate.`
        : 'Full Auto social check-in: social engagement drive escalated. Decide whether any follow-up, observation, or quiet availability is appropriate.'
      return {
        instruction: socialInstruction,
        reason: salienceReason,
        target,
      }
    }
    const topAff = evidence?.topAffordance ?? null
    if (topAff && topAff.noveltyScore >= 0.45 && topAff.target) {
      return {
        instruction: curiosityWakeup,
        reason: `${salienceReason} (affordance ${topAff.target}, novelty ${topAff.noveltyScore.toFixed(2)})`,
        target,
      }
    }
    if (evidence?.unexploredSectors && evidence.unexploredSectors.length > 0) {
      return {
        instruction: curiosityWakeup,
        reason: `${salienceReason} (unexplored sectors: ${evidence.unexploredSectors.join(', ')})`,
        target,
      }
    }
    const allNearbyInspected = Array.isArray(evidence?.unexploredSectors) && evidence.unexploredSectors.length === 0
    return {
      instruction: allNearbyInspected ? settledWakeup : curiosityWakeup,
      reason: salienceReason,
      target,
    }
  }

  if (operationId === 'desire-agent') {
    const resolveCandidateOp = (rawStatus: unknown): DesireRecommendedOperation => {
      if (typeof rawStatus === 'string' && isDesireStatus(rawStatus)) {
        return recommendedOperationForStatus(rawStatus)
      }
      return null
    }

    const candidates: Array<{ id?: unknown; title?: unknown; status?: unknown }> = []
    if (topCueDesire) {
      const matchedActiveCue = activeDesires.find(d => typeof d?.id === 'string' && d.id.trim() === topCueDesire.desireId)
      if (matchedActiveCue) {
        candidates.push(matchedActiveCue)
      } else {
        candidates.push({ id: topCueDesire.desireId, title: topCueDesire.title, status: topCueDesire.status })
      }
    }
    for (const d of activeDesires) {
      if (typeof d?.id === 'string' && d.id.trim().length > 0) candidates.push(d)
    }
    if (evidence?.topDesire) candidates.push(evidence.topDesire)

    const firstDesire = candidates.find(d =>
      typeof d?.id === 'string' && d.id.trim().length > 0 && resolveCandidateOp(d.status) !== null,
    ) ?? null

    const desireId = typeof firstDesire?.id === 'string' ? firstDesire.id.trim() : ''
    const desireTitle = trimSnippet(firstDesire?.title, 100)
    const recommendedOp = firstDesire ? resolveCandidateOp(firstDesire.status) : null

    const target: AutonomyTarget | null = explicitTarget !== undefined
      ? explicitTarget
      : (desireId && (recommendedOp === 'plan' || recommendedOp === 'execute' || recommendedOp === 'review')
          ? {
              kind: 'desire',
              desireId,
              operation: recommendedOp,
            }
          : null)

    const freshDaydream = foregroundMind?.recentDaydream
      && isTimestampFresh(foregroundMind.recentDaydream.recordedAt, DAYDREAM_RESIDUE_MS, nowMs)
      ? foregroundMind.recentDaydream
      : null
    const daydreamSeed = trimSnippet(
      freshDaydream?.desireSeed
        || freshDaydream?.summary
        || subconsciousSituation?.recentDaydreamSummary,
      180,
    )

    let instruction: string
    let reason = salienceReason
    if (overrideInstruction?.trim()) {
      instruction = overrideInstruction.trim()
    } else if (desireTitle && recommendedOp) {
      instruction = recommendedOp === 'execute'
        ? `Execute approved desire "${desireTitle}".`
        : recommendedOp === 'plan'
          ? `Plan desire "${desireTitle}".`
          : recommendedOp === 'review'
            ? `Review outcome of desire "${desireTitle}".`
            : `Nurture and evaluate desire "${desireTitle}" against current context.`
    } else if (daydreamSeed) {
      instruction = `Evaluate whether a companion desire should be formed from recent waking daydream wish seed: "${daydreamSeed}".`
      reason = `${salienceReason} (daydream seed: "${daydreamSeed}")`
    } else if (topCueDesire) {
      const cueLabel = extractNaturalCueLabel(topCueDesire.cueSource)
      instruction = cueLabel
        ? `Evaluate recalled desire "${topCueDesire.title}" after noticing ${cueLabel}.`
        : `Evaluate recalled desire "${topCueDesire.title}".`
      reason = `${salienceReason} (cue: "${topCueDesire.title}")`
    } else if (recentUserSnippet) {
      instruction = `Evaluate whether a companion desire should be formed or reinforced from recent exchange: "${recentUserSnippet}".`
    } else {
      instruction = 'Review active and nascent companion desires for timely progression.'
    }

    return { instruction, reason, target }
  }

  if (operationId === 'reflector') {
    const contextCue = recentUserSnippet ? ` around "${recentUserSnippet}"` : ''
    const dreamSummary = resolveFreshDreamResidueSummary(foregroundMind, subconsciousSituation, nowMs)
    const dreamTag = dreamSummary
      ? `[Recent dream residue (dream, not physical event): "${trimSnippet(dreamSummary, 220)}"]`
      : ''
    const baseInstruction = overrideInstruction?.trim()
      || `Reflect privately on recent experiences${contextCue} and distill one grounded personal insight without repeating earlier thoughts.`
    const instruction = dreamTag && !baseInstruction.includes('[Recent dream residue')
      ? `${baseInstruction} ${dreamTag}`
      : baseInstruction
    const reason = dreamTag && !salienceReason.includes('[Recent dream residue')
      ? `${salienceReason} ${dreamTag}`
      : salienceReason
    return {
      instruction,
      reason,
      target: null,
    }
  }

  if (operationId === 'train-of-thought') {
    const seedCue = recentInnerSnippet ? ` building beyond "${recentInnerSnippet}"` : ''
    return {
      instruction: overrideInstruction?.trim()
        || `Follow an associative private train of thought${seedCue} linking recent observations and long-term memories.`,
      reason: salienceReason,
      target: null,
    }
  }

  if (operationId === 'curiosity') {
    return {
      instruction: overrideInstruction?.trim()
        || 'Formulate one concise, natural text-only conversational question grounded in saved memories and open threads.',
      reason: salienceReason,
      target: null,
    }
  }

  if (operationId === 'inner-curiosity') {
    return {
      instruction: overrideInstruction?.trim()
        || 'Explore one genuine self-directed question in private inner dialogue grounded in recent observations and saved memories.',
      reason: salienceReason,
      target: null,
    }
  }

  if (operationId === 'dreamer' || operationId === 'daydreamer') {
    return {
      instruction: overrideInstruction?.trim()
        || 'Drift through a calm waking daydream connecting recent impressions with episodic memories.',
      reason: salienceReason,
      target: null,
    }
  }

  if (operationId === 'mood') {
    const facetNote = evidence?.activeFacet && evidence.activeFacet !== 'default'
      ? ` while in a ${evidence.activeFacet} mood`
      : ''
    return {
      instruction: overrideInstruction?.trim()
        || `Assess current companion mood and persona facet${facetNote} in light of recent interaction tone and task outcomes.`,
      reason: salienceReason,
      target: null,
    }
  }

  if (operationId === 'sleep-workflow') {
    return {
      instruction: overrideInstruction?.trim()
        || 'Execute scheduled sleep-window memory organization, curation, dreaming, and indexing.',
      reason: salienceReason,
      target: null,
    }
  }

  return {
    instruction: overrideInstruction?.trim() || `Run autonomous operation ${operationId}.`,
    reason: salienceReason,
    target: explicitTarget ?? null,
  }
}
