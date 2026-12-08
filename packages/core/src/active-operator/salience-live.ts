import type { ExecutionStore } from '../durable-execution/store.js'
import type { EnvironmentObservation } from '../environment-interface/types.js'
import type { RobotAutonomyActivityRecord } from '../nodes/robot-operator/autonomy-activity-history.node.js'
import type { AutonomyMode, QueuedTask, TaskInput } from '../queue/types.js'
import {
  evaluateLiveSubconsciousGovernor,
  resetLiveSubconsciousGovernorState,
} from '../subconscious-governor/live-runtime.js'
import { getDefaultSubconsciousCoreModel } from '../subconscious-governor/neural-kernel.js'
import type {
  AutonomyGovernorEvaluation,
  SalienceGovernorRecommendation,
} from './governor.js'
import type {
  SalienceAffordanceSummary,
  SalienceObservationVector,
} from './salience-features.js'
import type { TextEmbeddingProvider } from './salience-novelty.js'

export function resetLiveSalienceGovernorState(username?: string): void {
  resetLiveSubconsciousGovernorState(username)
}

export interface EvaluateLiveSalienceParams {
  username: string
  mode?: AutonomyMode
  semiAssessmentMinutes?: number
  modeUpdatedAt?: string
  candidateTaskIds?: string[]
  sessionId?: string
  bodyConnected?: boolean
  observation?: EnvironmentObservation
  activity?: RobotAutonomyActivityRecord[]
  queueItems?: QueuedTask[]
  store?: ExecutionStore
  nowMs?: number
  switchingMargin?: number
  modelDir?: string
  subconsciousModelDir?: string
  dryRun?: boolean
  embedFn?: TextEmbeddingProvider
  enqueueWork?: (input: TaskInput) => Promise<QueuedTask>
}

export interface SemiSalienceAccumulationSnapshot {
  levelsBeforeReset: Record<string, number>
  levelsAfterReset: Record<string, number>
  triggeredOperationIds: string[]
}

export interface SalienceLiveEvidenceSummary {
  matchedPersonNames: string[]
  visibleObjectLabels: string[]
  topAffordance: SalienceAffordanceSummary | null
  unexploredSectors: number[]
  topDesire: { id: string; title: string; status: string; strength: number } | null
  activeFacet: string | null
  openUserRequest: boolean
  lastUserMessage: string | null
  secondsStationary: number | null
  secondsSinceHumanTurn: number | null
  recentFailureCount: number
}

export interface LiveSalienceEvaluationResult {
  gate: AutonomyGovernorEvaluation
  salience: SalienceGovernorRecommendation
  vector: SalienceObservationVector
  evidenceSummary: SalienceLiveEvidenceSummary
  semiAccumulation?: SemiSalienceAccumulationSnapshot
}

/**
 * Evaluate the live 5 Hz SubconsciousCore (`subconscious_core_v1`) neural governor.
 * Throws explicitly if the SubconsciousCore bundle is unavailable.
 */
export async function evaluateLiveSalienceGovernor(
  params: EvaluateLiveSalienceParams,
): Promise<LiveSalienceEvaluationResult> {
  const subconsciousDir = params.subconsciousModelDir ?? params.modelDir
  if (getDefaultSubconsciousCoreModel(subconsciousDir) === null) {
    throw new Error('SubconsciousCore model bundle (subconscious_core_v1) is unavailable')
  }
  return evaluateLiveSubconsciousGovernor({
    username: params.username,
    mode: params.mode,
    semiAssessmentMinutes: params.semiAssessmentMinutes,
    modeUpdatedAt: params.modeUpdatedAt,
    candidateTaskIds: params.candidateTaskIds,
    sessionId: params.sessionId,
    bodyConnected: params.bodyConnected,
    observation: params.observation,
    activity: params.activity,
    queueItems: params.queueItems,
    store: params.store,
    nowMs: params.nowMs,
    switchingMargin: params.switchingMargin,
    subconsciousModelDir: subconsciousDir,
    dryRun: params.dryRun,
    enqueueWork: params.enqueueWork,
  })
}
