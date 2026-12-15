import { defineNode } from '../types.js'
import {
  isDesireStatus,
  recommendedOperationForStatus,
  type DesireRecommendedOperation,
} from '../../agency/lifecycle-policy.js'
import {
  selectActivatedOperations,
  type ActivationAssessment,
  type ActivationUpdate,
  type AutonomyTarget,
} from '../../active-operator/activation.js'
import { loadConfig as loadActiveOperatorConfig } from '../../active-operator/state-persister.js'
import {
  evaluateDesirePursuitApprovalBoundary,
  type AutonomyGovernorEvaluation,
  type SalienceGovernorRecommendation,
} from '../../active-operator/governor.js'
import {
  evaluateLiveSalienceGovernor,
  type SalienceLiveEvidenceSummary,
  type SemiSalienceAccumulationSnapshot,
} from '../../active-operator/salience-live.js'
import { extractObservationSalienceEvidence } from '../../active-operator/salience-features.js'
import type {
  ParallelReflexExecutionResult,
  ResumedObjectiveIntention,
} from '../../environment-interface/parallel-reflex.js'
import type { EnvironmentObservation } from '../../environment-interface/types.js'
import type { AutonomyMode } from '../../queue/types.js'
import { readForegroundMindState } from '../../subconscious-governor/foreground-mind.js'
import type {
  CueRecalledDesire,
  DriveChannelId,
  ForegroundMindState,
  SubconsciousHeadsOutput,
  SubconsciousSituationPacket,
} from '../../subconscious-governor/types.js'
import type { RobotAutonomyTaskDescriptor } from './autonomy-task-options.js'

const OVERNIGHT_DREAM_RESIDUE_MS = 18 * 3_600_000
const DAYDREAM_RESIDUE_MS = 4 * 3_600_000

export interface SalienceGovernorOverride {
  action?: 'continue' | 'stay_available' | 'propose_switch'
  selectedOperationId?: string | null
  operationScores?: Record<string, number>
  continueScore?: number
  stayAvailableScore?: number
  reason?: string
  policyId?: string
  instruction?: string
  target?: AutonomyTarget | null
  semiDeltas?: Record<string, number>
  semiTrigger?: SemiSalienceAccumulationSnapshot
  subconsciousHeads?: SubconsciousHeadsOutput
  subconsciousSituation?: SubconsciousSituationPacket
  resumedObjective?: ResumedObjectiveIntention['resumedObjective'] | null
  cueRecalledDesires?: CueRecalledDesire[]
  driveScores?: Record<DriveChannelId, number>
  parallelReflexResult?: ParallelReflexExecutionResult | null
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function trimSnippet(raw: unknown, maxLen = 140): string {
  if (typeof raw !== 'string') return ''
  const cleaned = raw.replace(/\s+/g, ' ').trim()
  if (!cleaned) return ''
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned
}

function latestMessageContent(history: unknown, roleFilter?: string): string {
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

function resolveCueDesireStatus(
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
    const matchedName = evidence?.matchedPersonNames?.[0] ?? null
    if (matchedName) {
      return {
        instruction: curiosityWakeup,
        reason: `${salienceReason} (recognized ${matchedName} in view)`,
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
    const desireStatus = typeof firstDesire?.status === 'string' ? firstDesire.status : 'nascent'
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

  if (operationId === 'dreamer') {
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

export const salienceGovernorNode = defineNode({
  id: 'salience_governor',
  name: 'Salience Governor',
  category: 'operator',
  inputs: [
    { name: 'availableTasks', type: 'array', description: 'Admissible catalog operations from Available Autonomy Tasks.' },
    { name: 'activationState', type: 'object', description: 'Mode, baseline levels, and live governor state from Available Autonomy Tasks.' },
    { name: 'observation', type: 'object', optional: true, description: 'Current Environment Bridge observation.' },
    { name: 'activeDesires', type: 'array', optional: true, description: 'Active and nascent desires from Agency.' },
    { name: 'conversationHistory', type: 'array', optional: true, description: 'Recent conversation turns.' },
    { name: 'innerHistory', type: 'array', optional: true, description: 'Recent inner dialogue entries.' },
    { name: 'salienceOverride', type: 'object', optional: true, description: 'Optional pre-evaluated Salience proposal or Semi delta override.' },
  ],
  outputs: [
    { name: 'assessment', type: 'object', description: 'Authoritative ActivationAssessment consumed by Request Activated Operations.' },
    { name: 'salience', type: 'object', description: 'Salience Governor gate action and per-operation salience scores.' },
  ],
  properties: {},
  propertySchemas: {},
  description: '5 Hz Multimodal Subconscious Neural Governor node (`SubconsciousCore`, `usesLLM: false`). Cross-attends live Body Control object/person tracks, proprioception, Persona affect, standing goals, active and dormant desires, durable objectives, dreams, and dialogue streams to govern Semi-Auto (`100%` drive integration) and Full Auto (`continue` / `stay_available` / `propose_switch`) without running a pre-dispatch selector LLM.',
  async execute(inputs, context) {
    const tasks = Array.isArray(inputs.availableTasks)
      ? (inputs.availableTasks as Array<Pick<RobotAutonomyTaskDescriptor, 'id'> & Partial<RobotAutonomyTaskDescriptor>>)
      : []
    const rawState = isRecord(inputs.activationState) ? inputs.activationState : {}
    const mode = (rawState.mode as AutonomyMode | undefined) ?? loadActiveOperatorConfig().autonomyMode
    const previous = (rawState.previous as ActivationAssessment | null | undefined) ?? null
    const nowMs = Date.now()
    const assessedAt = new Date(nowMs).toISOString()
    const executionId = context.graphExecution?.executionId ?? ''
    const rawObs = isRecord(inputs.observation) ? (inputs.observation as unknown as EnvironmentObservation) : undefined
    const activeDesires = Array.isArray(inputs.activeDesires)
      ? inputs.activeDesires.filter(isRecord)
      : []
    const resolvedUsername = typeof context.username === 'string' && context.username.trim()
      ? context.username.trim()
      : ''

    const operatorCtx = isRecord(context.robotOperatorContext) ? context.robotOperatorContext : null
    const overrideObj: SalienceGovernorOverride | null = isRecord(inputs.salienceOverride)
      ? (inputs.salienceOverride as SalienceGovernorOverride)
      : isRecord(operatorCtx?.salienceProposal)
        ? (operatorCtx!.salienceProposal as SalienceGovernorOverride)
        : null
    const semiTriggerFromCtx: SemiSalienceAccumulationSnapshot | null = (
      overrideObj?.semiTrigger
      ?? (isRecord(operatorCtx?.semiTrigger) ? (operatorCtx!.semiTrigger as unknown as SemiSalienceAccumulationSnapshot) : null)
      ?? (isRecord(rawState.semiAccumulation) ? (rawState.semiAccumulation as unknown as SemiSalienceAccumulationSnapshot) : null)
    )

    const govFromState = isRecord(rawState.governor)
      ? (rawState.governor as unknown as AutonomyGovernorEvaluation)
      : undefined
    let evidence: SalienceLiveEvidenceSummary | null = isRecord(rawState.salienceEvidence)
      ? (rawState.salienceEvidence as unknown as SalienceLiveEvidenceSummary)
      : null

    let salience: SalienceGovernorRecommendation | null = (
      overrideObj && (overrideObj.action || overrideObj.semiDeltas || overrideObj.selectedOperationId !== undefined)
        ? {
            policyId: overrideObj.policyId ?? govFromState?.salience?.policyId ?? 'salience_override',
            action: overrideObj.action ?? (overrideObj.selectedOperationId ? 'propose_switch' : 'stay_available'),
            continueScore: overrideObj.continueScore ?? govFromState?.salience?.continueScore ?? 0,
            stayAvailableScore: overrideObj.stayAvailableScore ?? govFromState?.salience?.stayAvailableScore ?? 0,
            selectedOperationId: overrideObj.selectedOperationId ?? null,
            operationScores: overrideObj.operationScores ?? govFromState?.salience?.operationScores ?? {},
            reason: overrideObj.reason ?? 'Explicit Salience Governor override',
            ...(overrideObj.instruction ?? govFromState?.salience?.instruction
              ? { instruction: overrideObj.instruction ?? govFromState?.salience?.instruction }
              : {}),
            ...(overrideObj.subconsciousHeads ?? govFromState?.salience?.subconsciousHeads
              ? { subconsciousHeads: overrideObj.subconsciousHeads ?? govFromState?.salience?.subconsciousHeads }
              : {}),
            ...(overrideObj.subconsciousSituation ?? govFromState?.salience?.subconsciousSituation
              ? { subconsciousSituation: overrideObj.subconsciousSituation ?? govFromState?.salience?.subconsciousSituation }
              : {}),
            ...(overrideObj.resumedObjective !== undefined || govFromState?.salience?.resumedObjective !== undefined
              ? { resumedObjective: overrideObj.resumedObjective ?? govFromState?.salience?.resumedObjective ?? null }
              : {}),
            ...(overrideObj.cueRecalledDesires ?? govFromState?.salience?.cueRecalledDesires
              ? { cueRecalledDesires: overrideObj.cueRecalledDesires ?? govFromState?.salience?.cueRecalledDesires }
              : {}),
            ...(overrideObj.driveScores ?? govFromState?.salience?.driveScores
              ? { driveScores: overrideObj.driveScores ?? govFromState?.salience?.driveScores }
              : {}),
            ...(overrideObj.parallelReflexResult !== undefined || govFromState?.salience?.parallelReflexResult !== undefined
              ? { parallelReflexResult: overrideObj.parallelReflexResult ?? govFromState?.salience?.parallelReflexResult ?? null }
              : {}),
          }
        : (govFromState?.salience ?? null)
    )

    let liveSemiAccumulation = semiTriggerFromCtx
    let steerableExecutionIds = govFromState?.steerableExecutionIds ?? []

    if (!salience) {
      const bodyConnected = isRecord(rawState.bodyConnection) && typeof rawState.bodyConnection.connected === 'boolean'
        ? rawState.bodyConnection.connected
        : rawObs
          ? true
          : undefined
      const liveEval = await evaluateLiveSalienceGovernor({
        username: resolvedUsername || 'owner',
        mode,
        semiAssessmentMinutes: loadActiveOperatorConfig().semiAssessmentMinutes,
        modeUpdatedAt: loadActiveOperatorConfig().modeUpdatedAt,
        candidateTaskIds: tasks.map(t => t.id),
        observation: rawObs,
        bodyConnected,
        dryRun: true,
      })
      salience = liveEval.salience
      evidence = liveEval.evidenceSummary
      steerableExecutionIds = liveEval.gate.steerableExecutionIds
      if (!liveSemiAccumulation && liveEval.semiAccumulation) {
        liveSemiAccumulation = liveEval.semiAccumulation
      }
    } else if (!evidence && rawObs) {
      const obsEv = extractObservationSalienceEvidence(rawObs, true)
      evidence = {
        matchedPersonNames: obsEv.matchedPersonNames,
        visibleObjectLabels: obsEv.visibleObjectLabels,
        topAffordance: obsEv.topAffordance,
        unexploredSectors: obsEv.unexploredSectors,
        topDesire: null,
        activeFacet: null,
        openUserRequest: false,
        lastUserMessage: latestMessageContent(inputs.conversationHistory, 'user') || null,
        secondsStationary: obsEv.bodyFields.secondsStationary ?? null,
        secondsSinceHumanTurn: null,
        recentFailureCount: 0,
      }
    }

    const foregroundMind = resolvedUsername && resolvedUsername !== 'anonymous'
      ? readForegroundMindState(resolvedUsername)
      : null
    const evaluatedMs = salience.subconsciousSituation?.evaluatedAt
      ? Date.parse(salience.subconsciousSituation.evaluatedAt)
      : NaN
    const briefRefNowMs = Number.isFinite(evaluatedMs) ? evaluatedMs : nowMs

    // Mode === 'semi': accumulate [0..100] levels from baseline/semiTrigger/semiDeltas, trigger at 100%, reset triggered to 0%
    if (mode === 'semi') {
      const prevLevels = previous?.levels ?? {}
      const updates: ActivationUpdate[] = []
      const levels: ActivationAssessment['levels'] = { ...prevLevels }

      for (const task of tasks) {
        const opId = task.id
        const prevAct = prevLevels[opId]?.activation ?? 0
        let nextAct: number
        let delta: number

        if (overrideObj?.semiDeltas && typeof overrideObj.semiDeltas[opId] === 'number') {
          delta = overrideObj.semiDeltas[opId]!
          nextAct = Math.max(0, Math.min(100, prevAct + delta))
        } else if (liveSemiAccumulation && typeof liveSemiAccumulation.levelsBeforeReset[opId] === 'number') {
          nextAct = Math.max(0, Math.min(100, liveSemiAccumulation.levelsBeforeReset[opId]!))
          delta = nextAct - prevAct
        } else {
          const rawScore = Math.max(0, Math.min(100, Math.round(salience.operationScores[opId] ?? 0)))
          delta = rawScore - prevAct
          nextAct = rawScore
        }

        const effectiveOverrideInstruction = opId === (overrideObj?.selectedOperationId ?? salience.selectedOperationId ?? opId)
          ? (overrideObj?.instruction ?? salience.instruction)
          : undefined

        const brief = buildGroundedSalienceBrief({
          operationId: opId,
          salienceReason: overrideObj?.reason ?? salience.reason,
          evidence,
          activeDesires,
          conversationHistory: inputs.conversationHistory,
          innerHistory: inputs.innerHistory,
          steerableExecutionIds,
          overrideInstruction: effectiveOverrideInstruction,
          overrideTarget: overrideObj?.target,
          resumedObjective: opId === 'robot-autonomy-executor' ? (salience.resumedObjective ?? null) : null,
          cueRecalledDesires: salience.cueRecalledDesires,
          foregroundMind,
          subconsciousSituation: salience.subconsciousSituation ?? null,
          nowMs: briefRefNowMs,
        })

        const update: ActivationUpdate = {
          operationId: opId,
          delta: delta === 0 && nextAct === 100 ? 100 : delta,
          activation: nextAct,
          reason: brief.reason,
          instruction: brief.instruction,
          ...(brief.target ? { target: brief.target } : {}),
        }
        updates.push(update)
      }

      const selected = selectActivatedOperations(updates, 'semi')
      const triggeredSet = new Set(selected.map(item => item.operationId))
      for (const update of updates) {
        const persistedLevel = triggeredSet.has(update.operationId)
          ? 0
          : (overrideObj?.semiDeltas
              ? update.activation
              : (liveSemiAccumulation?.levelsAfterReset[update.operationId] ?? update.activation))
        levels[update.operationId] = {
          ...update,
          activation: persistedLevel,
          assessedAt,
          mode: 'semi',
        }
      }

      const assessment: ActivationAssessment = {
        executionId,
        assessedAt,
        mode: 'semi',
        updates,
        levels,
        selected,
        assessmentReason: salience.reason,
      }
      return { assessment, salience }
    }

    // Mode === 'full' (or fallback): strictly honor `propose_switch` vs `continue` / `stay_available`
    const taskIds = new Set(tasks.map(t => t.id))
    if (
      !isRecord(inputs.salienceOverride)
      && salience.action === 'propose_switch'
      && salience.selectedOperationId
      && !taskIds.has(salience.selectedOperationId)
      && govFromState?.salience?.action === 'propose_switch'
      && govFromState.salience.selectedOperationId
      && taskIds.has(govFromState.salience.selectedOperationId)
    ) {
      salience = govFromState.salience
    }
    let winningOpId: string | null = (
      salience.action === 'propose_switch'
      && salience.selectedOperationId
      && taskIds.has(salience.selectedOperationId)
    )
      ? salience.selectedOperationId
      : null

    const bodyConnectedForBoundary = Boolean(
      (isRecord(rawState.bodyConnection) && typeof rawState.bodyConnection.connected === 'boolean'
        ? rawState.bodyConnection.connected
        : undefined)
      ?? (isRecord(rawObs?.state) && isRecord(rawObs!.state.body) && typeof rawObs!.state.body.authenticated === 'boolean'
        ? rawObs!.state.body.authenticated
        : undefined),
    )

    const boundary = evaluateDesirePursuitApprovalBoundary({
      selectedOperationId: winningOpId,
      dominantDrive: salience.subconsciousHeads?.driveSalience?.dominantDrive ?? null,
      driveScores: salience.driveScores ?? salience.subconsciousHeads?.driveSalience?.driveScores ?? null,
      reason: overrideObj?.reason ?? salience.reason,
      cueRecalledDesires: salience.cueRecalledDesires ?? foregroundMind?.cueRecalledDesires,
      activeDesires,
      hasResumedObjective: Boolean(salience.resumedObjective),
      bodyConnected: bodyConnectedForBoundary,
      candidateTaskIds: tasks.map(t => t.id),
      gatedOperations: govFromState?.gatedOperations,
    })

    let boundaryAdjustedReason: string | undefined
    if (boundary.blockedEmbodiedDesirePursuit && !overrideObj?.instruction?.trim()) {
      if (boundary.rerouteOperationId === 'desire-agent' && taskIds.has('desire-agent')) {
        winningOpId = 'desire-agent'
        boundaryAdjustedReason = 'Routing unapproved cue-recalled desire pursuit to desire-agent lifecycle'
        salience = {
          ...salience,
          action: 'propose_switch',
          selectedOperationId: 'desire-agent',
          operationScores: {
            ...salience.operationScores,
            'robot-autonomy-executor': 0,
            'desire-agent': Math.max(
              salience.operationScores['desire-agent'] ?? 0,
              salience.operationScores['robot-autonomy-executor'] ?? 0,
              1,
            ),
          },
          reason: boundaryAdjustedReason,
        }
      } else {
        winningOpId = null
        boundaryAdjustedReason = 'Holding embodied desire pursuit: no approved desire is eligible for embodied execution'
        const hasActiveWork = Boolean(
          (govFromState?.inFlightOperationIds?.length ?? 0) > 0
          || (govFromState?.activeExecutionIds?.length ?? 0) > 0,
        )
        salience = {
          ...salience,
          action: hasActiveWork ? 'continue' : 'stay_available',
          selectedOperationId: null,
          operationScores: {
            ...salience.operationScores,
            'robot-autonomy-executor': 0,
          },
          reason: boundaryAdjustedReason,
        }
      }
    }

    // Never forward unapproved cue-recalled desires into embodied `robot-autonomy-executor` dispatch context.
    if (winningOpId === 'robot-autonomy-executor') {
      const approvedCues = (salience.cueRecalledDesires ?? []).filter(
        d => resolveCueDesireStatus(d, activeDesires) === 'approved',
      )
      const approvedSituationCues = salience.subconsciousSituation
        ? salience.subconsciousSituation.cueRecalledDesires.filter(
            d => resolveCueDesireStatus(d, activeDesires) === 'approved',
          )
        : undefined
      salience = {
        ...salience,
        ...(salience.cueRecalledDesires ? { cueRecalledDesires: approvedCues } : {}),
        ...(salience.subconsciousSituation && approvedSituationCues
          ? {
              subconsciousSituation: {
                ...salience.subconsciousSituation,
                cueRecalledDesires: approvedSituationCues,
              },
            }
          : {}),
      }
    }

    const updates: ActivationUpdate[] = []
    const levels: ActivationAssessment['levels'] = { ...(previous?.levels ?? {}) }

    for (const task of tasks) {
      const opId = task.id
      const rawScore = Math.max(0, Math.min(100, Math.round(salience.operationScores[opId] ?? 0)))
      const isWinner = winningOpId === opId
      const effectiveActivation = isWinner ? Math.max(1, rawScore) : 0

      const brief = buildGroundedSalienceBrief({
        operationId: opId,
        salienceReason: boundaryAdjustedReason ?? overrideObj?.reason ?? salience.reason,
        evidence,
        activeDesires,
        conversationHistory: inputs.conversationHistory,
        innerHistory: inputs.innerHistory,
        steerableExecutionIds,
        overrideInstruction: isWinner ? (overrideObj?.instruction ?? salience.instruction) : undefined,
        overrideTarget: isWinner ? overrideObj?.target : undefined,
        resumedObjective: isWinner && opId === 'robot-autonomy-executor' ? (salience.resumedObjective ?? null) : null,
        cueRecalledDesires: salience.cueRecalledDesires,
        foregroundMind,
        subconsciousSituation: salience.subconsciousSituation ?? null,
        nowMs: briefRefNowMs,
      })

      const update: ActivationUpdate = {
        operationId: opId,
        activation: effectiveActivation,
        reason: brief.reason,
        instruction: brief.instruction,
        target: brief.target,
      }
      updates.push(update)
      levels[opId] = {
        ...update,
        activation: rawScore,
        assessedAt,
        mode: 'full',
      }
    }

    const selected = selectActivatedOperations(updates, 'full')
    const assessment: ActivationAssessment = {
      executionId,
      assessedAt,
      mode: 'full',
      updates,
      levels,
      selected,
      assessmentReason: salience.reason,
      memoryRequest: null,
    }
    return { assessment, salience }
  },
})
