import { defineNode } from '../types.js'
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
  SubconsciousHeadsOutput,
  SubconsciousSituationPacket,
} from '../../subconscious-governor/types.js'
import type { RobotAutonomyTaskDescriptor } from './autonomy-task-options.js'
import {
  buildGroundedSalienceBrief,
  latestMessageContent,
  resolveCueDesireStatus,
} from './salience-brief.js'

export { buildGroundedSalienceBrief }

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
          dominantDrive: salience.subconsciousHeads?.driveSalience?.dominantDrive ?? null,
          driveScores: overrideObj?.driveScores ?? salience.driveScores ?? salience.subconsciousHeads?.driveSalience?.driveScores ?? null,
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
        dominantDrive: salience.subconsciousHeads?.driveSalience?.dominantDrive ?? null,
        driveScores: overrideObj?.driveScores ?? salience.driveScores ?? salience.subconsciousHeads?.driveSalience?.driveScores ?? null,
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
