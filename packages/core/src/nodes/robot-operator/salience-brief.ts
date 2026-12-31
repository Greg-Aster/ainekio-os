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
  if (innerThread && !/^(?:Internal attention shift\s*\(drive:|Autonomous state snapshot\s*\()/i.test(innerThread)) {
    parts.push(`inner thread "${innerThread}"`)
  }
  if (parts.length > 0) return parts.join('; ')
  return hasSec ? `quiet for ${Math.round(sec!)}s` : 'no active dialogue thread'
}

function formatFactualHumanSnapshot(params: {
  matchedName: string | null
  visibleBearingDeg?: number | null
  visibleRangeMeters?: number | null
  evidence: SalienceLiveEvidenceSummary | null
  foregroundMind?: ForegroundMindState | null
  subconsciousSituation?: SubconsciousSituationPacket | null
  nowMs: number
}): string {
  const hp = params.subconsciousSituation?.humanPresence ?? params.foregroundMind?.humanPresence ?? null
  const unanswered = hp?.unansweredAutonomousCount ?? 0
  const heardSec = typeof hp?.secondsSinceLastHeard === 'number' && Number.isFinite(hp.secondsSinceLastHeard)
    ? Math.max(0, Math.round(hp.secondsSinceLastHeard))
    : (hp?.lastHeardAt && Number.isFinite(Date.parse(hp.lastHeardAt))
        ? Math.max(0, Math.round((params.nowMs - Date.parse(hp.lastHeardAt)) / 1000))
        : (typeof params.evidence?.secondsSinceHumanTurn === 'number' && Number.isFinite(params.evidence.secondsSinceHumanTurn) && params.evidence.secondsSinceHumanTurn >= 0
            ? Math.round(params.evidence.secondsSinceHumanTurn)
            : null))

  if (params.matchedName) {
    const details: string[] = []
    const bearing = typeof params.visibleBearingDeg === 'number' && Number.isFinite(params.visibleBearingDeg)
      ? params.visibleBearingDeg
      : hp?.egocentricBearingDeg
    const range = typeof params.visibleRangeMeters === 'number' && Number.isFinite(params.visibleRangeMeters)
      ? params.visibleRangeMeters
      : hp?.rangeMeters
    if (typeof bearing === 'number' && Number.isFinite(bearing)) details.push(`bearing ${Number(bearing.toFixed(1))}°`)
    if (typeof range === 'number' && Number.isFinite(range)) details.push(`${Number(range.toFixed(2))}m`)
    if (heardSec !== null) details.push(`last heard ${heardSec}s ago`)
    details.push(`unanswered autonomous utterances: ${unanswered}`)
    return `${params.matchedName} visible (${details.join(', ')})`
  }

  if (hp && (hp.currentlyVisible || typeof hp.secondsSinceLastSeen === 'number' || hp.lastSeenAt || typeof hp.egocentricBearingDeg === 'number')) {
    const details: string[] = []
    const seenSec = typeof hp.secondsSinceLastSeen === 'number' && Number.isFinite(hp.secondsSinceLastSeen)
      ? Math.max(0, Math.round(hp.secondsSinceLastSeen))
      : (hp.lastSeenAt && Number.isFinite(Date.parse(hp.lastSeenAt))
          ? Math.max(0, Math.round((params.nowMs - Date.parse(hp.lastSeenAt)) / 1000))
          : null)
    if (seenSec !== null) details.push(`last seen ${seenSec}s ago`)
    if (typeof hp.egocentricBearingDeg === 'number' && Number.isFinite(hp.egocentricBearingDeg)) {
      details.push(`last-seen bearing ${Number(hp.egocentricBearingDeg.toFixed(1))}°`)
    }
    if (heardSec !== null) details.push(`last heard ${heardSec}s ago`)
    details.push(`unanswered autonomous utterances: ${unanswered}`)
    return `${hp.personName} not in view (${details.join(', ')})`
  }

  const details: string[] = []
  if (heardSec !== null) details.push(`last heard ${heardSec}s ago`)
  details.push(`unanswered autonomous utterances: ${unanswered}`)
  return `none in view (${details.join(', ')})`
}

function formatFactualBodySnapshot(params: {
  evidence: SalienceLiveEvidenceSummary | null
  foregroundMind?: ForegroundMindState | null
  subconsciousSituation?: SubconsciousSituationPacket | null
}): string {
  const stance = (params.subconsciousSituation?.bodyStance || 'stand').trim()
  const stationarySec = params.evidence?.secondsStationary
  const statClause = typeof stationarySec === 'number' && Number.isFinite(stationarySec) && stationarySec >= 0
    ? `, stationary ${Math.round(stationarySec)}s`
    : ''
  const latestOutcome = params.foregroundMind?.recentShortTermOutcomes?.[0]
  const receipt = params.subconsciousSituation?.lastMoveReceipt?.trim()
    || (latestOutcome
        ? `${latestOutcome.status} ("${trimSnippet(latestOutcome.summary, 64)}")`
        : ((params.evidence?.recentFailureCount ?? 0) > 0
            ? `recent failures: ${params.evidence!.recentFailureCount}`
            : 'none'))
  return `stance ${stance}${statClause}, last move receipt: ${receipt}`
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
    const target: AutonomyTarget | null = resumedObjective
      ? (explicitTarget !== undefined ? explicitTarget : null)
      : (explicitTarget !== undefined
        ? explicitTarget
        : (steerableExecutionIds.length > 0 ? { kind: 'execution', executionId: steerableExecutionIds[0]! } : null))

    if (overrideInstruction?.trim()) {
      return { instruction: overrideInstruction.trim(), reason: salienceReason, target }
    }

    const visiblePerson = subconsciousSituation?.visiblePeople?.find(p => p.name && p.name !== 'unknown')
    const matchedName = evidence?.matchedPersonNames?.[0] ?? visiblePerson?.name ?? null
    const humanSnapshot = formatFactualHumanSnapshot({
      matchedName,
      visibleBearingDeg: visiblePerson && visiblePerson.name === matchedName ? visiblePerson.bearingDeg : null,
      visibleRangeMeters: visiblePerson && visiblePerson.name === matchedName ? visiblePerson.rangeMeters : null,
      evidence,
      foregroundMind,
      subconsciousSituation,
      nowMs,
    })
    const bodySnapshot = formatFactualBodySnapshot({ evidence, foregroundMind, subconsciousSituation })

    let reason = salienceReason
    const contextExtras: string[] = []
    if (resumedObjective) {
      const nextHint = resumedObjective.nextHint?.trim()
      contextExtras.push(
        nextHint
          ? `parked objective "${trimSnippet(resumedObjective.objective, 96)}" (${trimSnippet(nextHint, 80)})`
          : `parked objective "${trimSnippet(resumedObjective.objective, 96)}"`,
      )
    } else if (topApprovedCueDesire) {
      const cueLabel = extractNaturalCueLabel(topApprovedCueDesire.cueSource)
      contextExtras.push(
        cueLabel
          ? `approved cue-recalled desire "${topApprovedCueDesire.title}" cued by ${cueLabel}`
          : `approved cue-recalled desire "${topApprovedCueDesire.title}"`,
      )
      reason = `${salienceReason} (cue-recalled desire: "${topApprovedCueDesire.title}")`
    }

    const objectAffordance = resolveSpecificObjectAffordanceFocus({ evidence, subconsciousSituation, dominantDrive })
    const topAff = evidence?.topAffordance ?? null
    const unexploredCount = Array.isArray(evidence?.unexploredSectors) ? evidence!.unexploredSectors.length : null

    const visibleEntities: string[] = []
    if (objectAffordance) {
      const cleanObj = objectAffordance.focus.replace(/\bnovelty\s+\d+(?:\.\d+)?(?:,\s*)?/i, '').replace(/\(\s*\)/g, '').trim()
      visibleEntities.push(cleanObj)
      if (!topApprovedCueDesire && (dominantDrive === 'object_inspection' || !matchedName)) {
        reason = objectAffordance.noveltyScore !== null
          ? `${salienceReason} (affordance ${objectAffordance.targetLabel}, novelty ${objectAffordance.noveltyScore.toFixed(2)})`
          : `${salienceReason} (affordance ${objectAffordance.targetLabel})`
      }
    }
    if (Array.isArray(evidence?.visibleObjectLabels)) {
      for (const rawLabel of evidence!.visibleObjectLabels) {
        const l = typeof rawLabel === 'string' ? rawLabel.trim() : ''
        if (!l || l.toLowerCase() === 'person' || /^sector_\d+/i.test(l)) continue
        if (objectAffordance && l.toLowerCase() === objectAffordance.targetLabel.toLowerCase()) continue
        if (!visibleEntities.includes(l)) visibleEntities.push(l)
        if (visibleEntities.length >= 4) break
      }
    }

    if (matchedName && !topApprovedCueDesire && !objectAffordance) {
      reason = `${salienceReason} (recognized ${matchedName} in view)`
    } else if (!topApprovedCueDesire && !objectAffordance && topAff && topAff.noveltyScore >= 0.45 && topAff.target) {
      reason = `${salienceReason} (affordance ${topAff.target}, novelty ${topAff.noveltyScore.toFixed(2)})`
    } else if (!topApprovedCueDesire && !objectAffordance && unexploredCount !== null && unexploredCount > 0) {
      reason = `${salienceReason} (unexplored sectors: ${evidence!.unexploredSectors.join(', ')})`
    }

    const clampedUnobserved = unexploredCount !== null ? Math.min(8, Math.max(0, unexploredCount)) : null
    const sectorCountsText = clampedUnobserved !== null
      ? `sectors ${8 - clampedUnobserved}/8 observed, ${clampedUnobserved}/8 unobserved`
      : 'sectors unknown'
    const spatialSnapshot = `visible entities: ${visibleEntities.length > 0 ? visibleEntities.join(', ') : 'none'}, ${sectorCountsText}`
    const fullContextSummary = contextExtras.length > 0
      ? `${contextExtras.join('; ')}; ${recentContextSummary}`
      : recentContextSummary

    const instruction = `Autonomous state snapshot (human: ${humanSnapshot}; body: ${bodySnapshot}; affect: ${affectSummary}; spatial: ${spatialSnapshot}; context: ${fullContextSummary}).`
    return { instruction, reason, target }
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
