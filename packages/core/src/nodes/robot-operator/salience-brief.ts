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

function formatLocationClause(bearingDeg?: number | null, rangeMeters?: number | null): string {
  const parts: string[] = []
  if (typeof bearingDeg === 'number' && Number.isFinite(bearingDeg)) parts.push(`bearing ${Number(bearingDeg.toFixed(0))}°`)
  if (typeof rangeMeters === 'number' && Number.isFinite(rangeMeters)) parts.push(`${Number(rangeMeters.toFixed(2))}m`)
  return parts.length > 0 ? `, ${parts.join(', ')}` : ''
}

function formatStationaryClause(secondsStationary?: number | null): string {
  return typeof secondsStationary === 'number' && Number.isFinite(secondsStationary) && secondsStationary >= 1
    ? `, stationary ${Math.round(secondsStationary)}s`
    : ''
}

function summarizeAffectState(
  foregroundMind: ForegroundMindState | null | undefined,
  subconsciousSituation: SubconsciousSituationPacket | null | undefined,
  evidence: SalienceLiveEvidenceSummary | null,
): string {
  const affect = subconsciousSituation?.affect ?? foregroundMind?.affect ?? null
  const rawFacet = (subconsciousSituation?.activeFacet || foregroundMind?.activeFacet || evidence?.activeFacet || '').trim()
  const facet = rawFacet && rawFacet !== 'default' ? rawFacet : ''
  const traits: string[] = []
  if (affect) {
    if (affect.curiosityDrive >= 0.65) traits.push('curious')
    if (affect.restlessness >= 0.55) traits.push('restless')
    if (affect.socialWarmth >= 0.65) traits.push('socially warm')
    if (affect.arousal >= 0.7) traits.push('alert')
    else if (affect.arousal <= 0.3) traits.push('calm')
    if (affect.valence <= -0.25) traits.push('subdued')
    else if (affect.valence >= 0.55) traits.push('upbeat')
    if (affect.cognitiveLoad >= 0.65) traits.push('focused load')
    if (traits.length === 0) traits.push('balanced')
  }
  if (facet) traits.push(`${facet} facet`)
  return traits.length > 0 ? traits.join(', ') : 'steady baseline'
}

function summarizeRecentContext(params: {
  recentUserSnippet: string
  recentInnerSnippet: string
  secondsSinceHumanTurn?: number | null
  activeInnerThread?: string | null
}): string {
  const parts: string[] = []
  const sec = params.secondsSinceHumanTurn
  const hasSec = typeof sec === 'number' && Number.isFinite(sec) && sec >= 0
  if (params.recentUserSnippet) {
    parts.push(`last human turn "${params.recentUserSnippet}"${hasSec ? ` (${Math.round(sec!)}s ago)` : ''}`)
  }
  const innerThread = params.recentInnerSnippet || trimSnippet(params.activeInnerThread, 100)
  if (innerThread && !/^Internal attention shift\s*\(drive:/i.test(innerThread)) {
    parts.push(`inner thread "${innerThread}"`)
  }
  if (parts.length > 0) return parts.join('; ')
  return hasSec ? `quiet for ${Math.round(sec!)}s` : 'no active dialogue thread'
}

function resolveSpecificObjectAffordanceFocus(params: {
  evidence: SalienceLiveEvidenceSummary | null
  subconsciousSituation?: SubconsciousSituationPacket | null
  dominantDrive?: string | null
}): { focus: string; targetLabel: string; noveltyScore: number | null } | null {
  const topAff = params.evidence?.topAffordance ?? null
  if (
    topAff?.target
    && topAff.kind !== 'explore_sector'
    && !/^sector_\d+/i.test(topAff.target.trim())
    && (topAff.noveltyScore >= 0.35 || params.dominantDrive === 'object_inspection')
  ) {
    const targetLabel = topAff.target.trim()
    const loc = formatLocationClause(topAff.bearingDeg, topAff.rangeMeters)
    return { focus: `${targetLabel} (novelty ${topAff.noveltyScore.toFixed(2)}${loc})`, targetLabel, noveltyScore: topAff.noveltyScore }
  }
  const salientObject = params.subconsciousSituation?.salientEntities?.find(ent => {
    const label = typeof ent?.label === 'string' ? ent.label.trim() : ''
    if (!label || /^person(?::|$)/i.test(label) || label.toLowerCase() === 'person' || /^sector_\d+/i.test(label)) return false
    return ent.novelty >= 0.35 || params.dominantDrive === 'object_inspection'
  })
  if (salientObject) {
    const targetLabel = salientObject.label.trim()
    const loc = formatLocationClause(salientObject.bearingDeg, salientObject.rangeMeters)
    return { focus: `${targetLabel} (novelty ${salientObject.novelty.toFixed(2)}${loc})`, targetLabel, noveltyScore: salientObject.novelty }
  }
  if (params.dominantDrive === 'object_inspection' && Array.isArray(params.evidence?.visibleObjectLabels)) {
    const visibleLabel = params.evidence.visibleObjectLabels
      .map(label => (typeof label === 'string' ? label.trim() : ''))
      .find(label => Boolean(label) && label.toLowerCase() !== 'person' && !/^sector_\d+/i.test(label))
    if (visibleLabel) return { focus: `${visibleLabel} in camera view`, targetLabel: visibleLabel, noveltyScore: null }
  }
  return null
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
    operationId, salienceReason, evidence, activeDesires, conversationHistory, innerHistory,
    steerableExecutionIds, overrideInstruction, overrideTarget, resumedObjective, cueRecalledDesires,
    foregroundMind, subconsciousSituation, dominantDrive: rawDominantDrive, driveScores, nowMs = Date.now(),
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
  const dominantDrive = resolveDominantDrive({
    dominantDrive: rawDominantDrive,
    driveScores,
    reason: subconsciousSituation?.reason || salienceReason,
  })
  const affectSummary = summarizeAffectState(foregroundMind, subconsciousSituation, evidence)
  const recentContextSummary = summarizeRecentContext({
    recentUserSnippet,
    recentInnerSnippet,
    secondsSinceHumanTurn: evidence?.secondsSinceHumanTurn,
    activeInnerThread: subconsciousSituation?.activeInnerThread || foregroundMind?.activeInnerThread,
  })
  const stationaryClause = formatStationaryClause(evidence?.secondsStationary)
  const shift = (drive: string, focus: string) =>
    `Internal attention shift (drive: ${drive}; focus: ${focus}; affect: ${affectSummary}; recent context: ${recentContextSummary}).`

  if (operationId === 'robot-autonomy-executor') {
    if (resumedObjective) {
      if (overrideInstruction?.trim()) {
        return { instruction: overrideInstruction.trim(), reason: salienceReason, target: explicitTarget !== undefined ? explicitTarget : null }
      }
      const nextHint = resumedObjective.nextHint?.trim()
      const focus = nextHint
        ? `parked objective "${resumedObjective.objective}" (${nextHint})`
        : `parked objective "${resumedObjective.objective}"`
      return {
        instruction: shift(dominantDrive || 'goal_continuation', focus),
        reason: salienceReason,
        target: explicitTarget !== undefined ? explicitTarget : null,
      }
    }

    const target: AutonomyTarget | null = explicitTarget !== undefined
      ? explicitTarget
      : (steerableExecutionIds.length > 0 ? { kind: 'execution', executionId: steerableExecutionIds[0]! } : null)
    if (overrideInstruction?.trim()) {
      return { instruction: overrideInstruction.trim(), reason: salienceReason, target }
    }
    if (topApprovedCueDesire) {
      const cueLabel = extractNaturalCueLabel(topApprovedCueDesire.cueSource)
      const focus = cueLabel
        ? `approved cue-recalled desire "${topApprovedCueDesire.title}" cued by ${cueLabel}`
        : `approved cue-recalled desire "${topApprovedCueDesire.title}"`
      return {
        instruction: shift(dominantDrive || 'desire_pursuit', focus),
        reason: `${salienceReason} (cue-recalled desire: "${topApprovedCueDesire.title}")`,
        target,
      }
    }

    const visiblePerson = subconsciousSituation?.visiblePeople?.find(p => p.name && p.name !== 'unknown')
    const matchedName = evidence?.matchedPersonNames?.[0] ?? visiblePerson?.name ?? null
    const personLoc = visiblePerson && visiblePerson.name === matchedName
      ? formatLocationClause(visiblePerson.bearingDeg, visiblePerson.rangeMeters)
      : ''
    const objectAffordance = resolveSpecificObjectAffordanceFocus({ evidence, subconsciousSituation, dominantDrive })

    if (objectAffordance && (dominantDrive === 'object_inspection' || (!matchedName && dominantDrive !== 'social_engagement'))) {
      const coPresentNote = matchedName ? `, ${matchedName} also in view` : ''
      const reasonSuffix = objectAffordance.noveltyScore !== null
        ? ` (affordance ${objectAffordance.targetLabel}, novelty ${objectAffordance.noveltyScore.toFixed(2)})`
        : ` (affordance ${objectAffordance.targetLabel})`
      return {
        instruction: shift(dominantDrive || 'object_inspection', `${objectAffordance.focus}${coPresentNote}${stationaryClause}`),
        reason: `${salienceReason}${reasonSuffix}`,
        target,
      }
    }
    if (matchedName) {
      const nearbyObjNote = objectAffordance ? `, ${objectAffordance.focus} nearby` : ''
      return {
        instruction: shift(dominantDrive || 'social_engagement', `${matchedName} in view${personLoc}${nearbyObjNote}${stationaryClause}`),
        reason: `${salienceReason} (recognized ${matchedName} in view)`,
        target,
      }
    }
    if (dominantDrive === 'social_engagement') {
      return {
        instruction: shift('social_engagement', `social presence and recent conversational context${stationaryClause}`),
        reason: salienceReason,
        target,
      }
    }

    const topAff = evidence?.topAffordance ?? null
    const unexploredCount = Array.isArray(evidence?.unexploredSectors) ? evidence!.unexploredSectors.length : null
    if (topAff && topAff.noveltyScore >= 0.45 && topAff.target) {
      const sectorLoc = formatLocationClause(topAff.bearingDeg, topAff.rangeMeters)
      const countPrefix = unexploredCount && unexploredCount > 0
        ? `${unexploredCount} unexplored nearby ${unexploredCount === 1 ? 'sector' : 'sectors'}`
        : 'unexplored nearby sector'
      return {
        instruction: shift(dominantDrive || 'spatial_exploration', `${countPrefix} (novelty ${topAff.noveltyScore.toFixed(2)}${sectorLoc})${stationaryClause}`),
        reason: `${salienceReason} (affordance ${topAff.target}, novelty ${topAff.noveltyScore.toFixed(2)})`,
        target,
      }
    }
    if (unexploredCount !== null && unexploredCount > 0) {
      return {
        instruction: shift(
          dominantDrive || 'spatial_exploration',
          `${unexploredCount} unexplored nearby ${unexploredCount === 1 ? 'sector' : 'sectors'} (${evidence!.unexploredSectors.join(', ')})${stationaryClause}`,
        ),
        reason: `${salienceReason} (unexplored sectors: ${evidence!.unexploredSectors.join(', ')})`,
        target,
      }
    }
    const focus = unexploredCount === 0
      ? `all nearby sectors recently observed${stationaryClause}`
      : `ambient room state${stationaryClause}`
    return { instruction: shift(dominantDrive || 'open_attention', focus), reason: salienceReason, target }
  }

  if (operationId === 'desire-agent') {
    const resolveCandidateOp = (rawStatus: unknown): DesireRecommendedOperation =>
      typeof rawStatus === 'string' && isDesireStatus(rawStatus) ? recommendedOperationForStatus(rawStatus) : null
    const candidates: Array<{ id?: unknown; title?: unknown; status?: unknown }> = []
    if (topCueDesire) {
      const matchedActiveCue = activeDesires.find(d => typeof d?.id === 'string' && d.id.trim() === topCueDesire.desireId)
      candidates.push(matchedActiveCue ?? { id: topCueDesire.desireId, title: topCueDesire.title, status: topCueDesire.status })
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
          ? { kind: 'desire', desireId, operation: recommendedOp }
          : null)

    if (overrideInstruction?.trim()) {
      return { instruction: overrideInstruction.trim(), reason: salienceReason, target }
    }

    const freshDaydream = foregroundMind?.recentDaydream
      && isTimestampFresh(foregroundMind.recentDaydream.recordedAt, DAYDREAM_RESIDUE_MS, nowMs)
      ? foregroundMind.recentDaydream
      : null
    const daydreamSeed = trimSnippet(
      freshDaydream?.desireSeed || freshDaydream?.summary || subconsciousSituation?.recentDaydreamSummary,
      180,
    )
    let focus: string
    let reason = salienceReason
    if (desireTitle && recommendedOp) {
      focus = recommendedOp === 'execute'
        ? `approved desire "${desireTitle}" ready for execution`
        : recommendedOp === 'plan'
          ? `desire "${desireTitle}" ready for planning`
          : recommendedOp === 'review'
            ? `desire "${desireTitle}" awaiting outcome review`
            : `desire "${desireTitle}" open for nurturing state review`
    } else if (daydreamSeed) {
      focus = `waking daydream wish seed "${daydreamSeed}"`
      reason = `${salienceReason} (daydream seed: "${daydreamSeed}")`
    } else if (topCueDesire) {
      const cueLabel = extractNaturalCueLabel(topCueDesire.cueSource)
      focus = cueLabel
        ? `recalled desire "${topCueDesire.title}" cued by ${cueLabel}`
        : `recalled desire "${topCueDesire.title}"`
      reason = `${salienceReason} (cue: "${topCueDesire.title}")`
    } else if (recentUserSnippet) {
      focus = 'recent conversational exchange relevant to long-horizon desires'
    } else {
      focus = 'active and nascent long-horizon companion desires'
    }
    return { instruction: shift(dominantDrive || 'desire_pursuit', focus), reason, target }
  }

  if (operationId === 'reflector') {
    const dreamSummary = resolveFreshDreamResidueSummary(foregroundMind, subconsciousSituation, nowMs)
    const dreamTag = dreamSummary
      ? `[Recent dream residue (dream, not physical event): "${trimSnippet(dreamSummary, 220)}"]`
      : ''
    const baseInstruction = overrideInstruction?.trim() || shift(dominantDrive || 'reflection', `lived experience reflection${stationaryClause}`)
    const instruction = dreamTag && !baseInstruction.includes('[Recent dream residue')
      ? `${baseInstruction} ${dreamTag}`
      : baseInstruction
    const reason = dreamTag && !salienceReason.includes('[Recent dream residue')
      ? `${salienceReason} ${dreamTag}`
      : salienceReason
    return { instruction, reason, target: null }
  }

  const staticCatalogFocus: Record<string, { drive: string; focus: string }> = {
    'train-of-thought': {
      drive: dominantDrive || 'train_of_thought',
      focus: `associative inner continuity across observations and memories${stationaryClause}`,
    },
    curiosity: {
      drive: dominantDrive || 'curiosity_question',
      focus: `conversational curiosity from open threads and saved memories${stationaryClause}`,
    },
    'inner-curiosity': {
      drive: dominantDrive || 'curiosity_question',
      focus: `self-directed epistemic inquiry across recent observations and memories${stationaryClause}`,
    },
    dreamer: {
      drive: dominantDrive || 'overnight_dream',
      focus: 'overnight dream imagery across episodic memories',
    },
    daydreamer: {
      drive: dominantDrive || 'waking_daydream',
      focus: `waking daydream imagery across recent impressions and memories${stationaryClause}`,
    },
    mood: {
      drive: dominantDrive || 'affect_regulation',
      focus: `companion mood and persona facet state${stationaryClause}`,
    },
    'sleep-workflow': {
      drive: 'sleep_consolidation',
      focus: 'sleep-window memory organization, curation, dreaming, and indexing',
    },
  }
  const entry = staticCatalogFocus[operationId]
  if (entry) {
    return {
      instruction: overrideInstruction?.trim() || shift(entry.drive, entry.focus),
      reason: salienceReason,
      target: null,
    }
  }

  return {
    instruction: overrideInstruction?.trim() || shift(dominantDrive || 'open_attention', `catalog state for ${operationId}${stationaryClause}`),
    reason: salienceReason,
    target: explicitTarget ?? null,
  }
}
