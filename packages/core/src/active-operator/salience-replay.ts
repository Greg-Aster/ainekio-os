import { performance } from 'node:perf_hooks'
import { loadBufferForUser } from '../conversation-buffer.js'
import { ExecutionCheckpointer } from '../durable-execution/checkpointer.js'
import { openExecutionStore } from '../durable-execution/storage.js'
import type { EnvironmentObservation } from '../environment-interface/types.js'
import { readActivationAssessment } from './activation-history.js'
import { INNER_RUMINATION_OPERATIONS, NON_STEERABLE_AUTONOMY_OPERATIONS } from './governor.js'
import {
  extractSalienceObservationVector,
  projectObservationToSalienceBodyFields,
  type SalienceObservationVector,
  type SalienceTickInput,
} from './salience-features.js'
import {
  extractCompactTurnSignals,
  scoreRollingNoveltyAndRumination,
  type TextEmbeddingProvider,
} from './salience-novelty.js'
import {
  createSalienceGruPolicyEvaluator,
  getDefaultSalienceGruModel,
} from './salience-gru.js'

export type GovernorGateAction = 'continue' | 'stay_available' | 'propose_switch'

export interface SalienceTimelineTurn {
  timestampMs: number
  role: 'user' | 'assistant'
  content: string
}

export interface SalienceTimelineInnerEntry {
  timestampMs: number
  role: string
  content: string
  operationId?: string
}

export interface SalienceTimelineExecution {
  executionId: string
  graphId: string
  operationId: string | null
  status: string
  createdAtMs: number
  updatedAtMs: number
  selectedOperationId?: string | null
  selectedActivation?: number | null
  isAutonomousAssessment?: boolean
}

export interface SalienceTimelineBodySample {
  timestampMs: number
  bodyConnected: boolean | null
  bodyMoving?: boolean
  bodyTipped?: boolean
  servoFaultOrStall?: boolean
  powerMonitorReady?: boolean
  batteryVoltage?: number
  imuRotationDps?: number
  depthClearanceMeters?: number
  secondsStationary?: number
  secondsSinceHumanActivity?: number
  unexploredSectorRatio?: number
  topSectorPriority?: number
  personCount?: number
  namedPersonMatched?: boolean
  namedPersonConfidence?: number
  voiceActive?: boolean
}

export interface SalienceReplayTimeline {
  username: string
  timeZone: string
  startMs: number
  endMs: number
  conversationTurns: SalienceTimelineTurn[]
  innerEntries: SalienceTimelineInnerEntry[]
  executions: SalienceTimelineExecution[]
  bodySamples: SalienceTimelineBodySample[]
  curiosityOpenQuestions?: number
  curiosityMaxOpenQuestions?: number
  eligibleDesireCount?: number
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  if (typeof raw === 'string' && raw.trim()) {
    const n = Number(raw)
    if (Number.isFinite(n) && n > 0) return n
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return null
}

function inferOperationIdFromGraphId(graphId: string): string | null {
  const g = graphId.trim().toLowerCase()
  if (g === 'active operator' || g === 'robot-autonomy-controller') return 'robot-autonomy-controller'
  if (g.includes('train of thought') || g === 'train-of-thought') return 'train-of-thought'
  if (g.includes('reflector') || g === 'reflector-mode') return 'reflector'
  if (g.includes('curiosity')) return 'curiosity'
  if (g.includes('dreamer')) return 'dreamer'
  if (g.includes('desire')) return 'desire-agent'
  if (g.includes('mood')) return 'mood'
  if (g.includes('environment mode') || g === 'environment') return 'robot-autonomy-executor'
  return null
}

/**
 * Loads a recorded session window from profile buffers and `executions.sqlite`
 * so the 1 Hz replay harness can benchmark recorded Active Operator behavior
 * against candidate Governor policies on real historical episodes.
 */
export async function loadSessionTimelineFromProfile(
  username: string,
  window: { startMs: number; endMs: number; lookbackMs?: number },
): Promise<SalienceReplayTimeline> {
  const lookbackMs = Math.max(0, window.lookbackMs ?? 30 * 60_000)
  const earliestMs = window.startMs - lookbackMs

  const convMessages = loadBufferForUser(username, 'conversation').messages
  const conversationTurns: SalienceTimelineTurn[] = []
  for (const msg of convMessages) {
    if (msg?.role !== 'user' && msg?.role !== 'assistant') continue
    const ts = parseTimestampMs(msg.timestamp)
    const content = typeof msg.content === 'string' ? msg.content.trim() : ''
    if (ts !== null && ts >= earliestMs && ts <= window.endMs && content) {
      conversationTurns.push({ timestampMs: ts, role: msg.role, content })
    }
  }
  conversationTurns.sort((a, b) => a.timestampMs - b.timestampMs)

  const rawInner = loadBufferForUser(username, 'inner').messages
  const innerEntries: SalienceTimelineInnerEntry[] = []
  for (const msg of rawInner) {
    const role = typeof msg?.role === 'string' ? msg.role.trim().toLowerCase() : ''
    if (!role || role === 'reasoning') continue
    const ts = parseTimestampMs(msg.timestamp)
    const content = typeof msg.content === 'string' ? msg.content.trim() : ''
    if (ts !== null && ts >= earliestMs && ts <= window.endMs && content) {
      const meta = msg.meta && typeof msg.meta === 'object' ? (msg.meta as Record<string, unknown>) : null
      innerEntries.push({
        timestampMs: ts,
        role,
        content,
        ...(typeof meta?.operationId === 'string' ? { operationId: meta.operationId } : {}),
      })
    }
  }
  innerEntries.sort((a, b) => a.timestampMs - b.timestampMs)

  const executions: SalienceTimelineExecution[] = []
  const bodySamples: SalienceTimelineBodySample[] = []
  const seenConvKeys = new Set(conversationTurns.map(t => `${t.role}:${t.timestampMs}:${t.content}`))
  const seenInnerKeys = new Set(innerEntries.map(e => `${e.timestampMs}:${e.content}`))

  const extractMessagesArray = (raw: unknown): Array<Record<string, unknown>> => {
    if (Array.isArray(raw)) return raw.filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
    if (raw && typeof raw === 'object' && Array.isArray((raw as { messages?: unknown }).messages)) {
      return ((raw as { messages: unknown[] }).messages).filter(
        (m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'),
      )
    }
    return []
  }

  const store = openExecutionStore(username)
  try {
    const reader = new ExecutionCheckpointer(store, { executionId: '', generation: 0, owner: 'read-only' })
    const rows = store.stmt(
      `SELECT execution_id, definition, status, created_at, updated_at
       FROM executions
       WHERE username = ? AND updated_at >= ? AND created_at <= ?
       ORDER BY created_at ASC`,
    ).all(username, earliestMs, window.endMs) as Array<{
      execution_id: string
      definition: string
      status: string
      created_at: number
      updated_at: number
    }>
    for (const row of rows) {
      let graphId = 'unknown'
      try {
        graphId = (JSON.parse(row.definition) as { graphId?: string })?.graphId ?? 'unknown'
      } catch {
        graphId = 'unknown'
      }
      const opId = inferOperationIdFromGraphId(graphId)
      const isAssessment = opId === 'robot-autonomy-controller'
      let selectedOperationId: string | null = null
      let selectedActivation: number | null = null
      if (isAssessment) {
        const assessment = await readActivationAssessment(reader, row.execution_id)
        const top = assessment?.selected?.[0]
        if (top?.operationId) selectedOperationId = top.operationId
        if (typeof top?.activation === 'number') selectedActivation = top.activation
      }

      // Recover saved EnvironmentObservation, connectivity, inactivity, and buffer snapshots from checkpoints
      if (isAssessment || opId === 'robot-autonomy-executor') {
        try {
          const saved = await reader.getTuple({ configurable: { thread_id: row.execution_id } })
          const nodes = (saved?.checkpoint?.channel_values?.nodeEntries ?? []) as Array<
            [string, { definition?: { type?: string }; outputs?: Record<string, unknown> }]
          >
          const obsNode = nodes.find(([, n]) => n?.definition?.type === 'environment_bridge_input')?.[1]
          const catNode = nodes.find(([, n]) => n?.definition?.type === 'robot_autonomy_task_catalog')?.[1]
          const convNode = nodes.find(([id]) => id === 'conversation-history')?.[1]
          const innerNode = nodes.find(([id]) => id === 'inner-history')?.[1]

          const rawObs = (obsNode?.outputs?.observation ?? null) as EnvironmentObservation | null
          const actState = (catNode?.outputs?.activationState ?? null) as Record<string, unknown> | null
          const bodyConnRec = (actState?.bodyConnection ?? null) as { connected?: unknown } | null
          const inactivityRec = (actState?.inactivity ?? null) as {
            secondsSinceHumanInteraction?: unknown
            secondsStationary?: unknown
          } | null

          const connKnown = typeof bodyConnRec?.connected === 'boolean'
            ? bodyConnRec.connected
            : rawObs
              ? true
              : null

          if (rawObs || connKnown !== null) {
            const obsTs = parseTimestampMs(rawObs?.timestamp) ?? row.created_at
            const projected = projectObservationToSalienceBodyFields(rawObs, connKnown)
            const secHumanAct = typeof rawObs?.state?.spatialCuriosity?.secondsSinceHumanActivity === 'number'
              ? rawObs.state.spatialCuriosity.secondsSinceHumanActivity
              : typeof inactivityRec?.secondsSinceHumanInteraction === 'number'
                ? inactivityRec.secondsSinceHumanInteraction
                : undefined
            const secStat = projected.secondsStationary
              ?? (typeof inactivityRec?.secondsStationary === 'number' ? inactivityRec.secondsStationary : undefined)

            bodySamples.push({
              timestampMs: obsTs,
              bodyConnected: projected.bodyConnected ?? connKnown,
              ...(typeof projected.bodyMoving === 'boolean' ? { bodyMoving: projected.bodyMoving } : {}),
              ...(typeof projected.bodyTipped === 'boolean' ? { bodyTipped: projected.bodyTipped } : {}),
              ...(typeof projected.servoFaultOrStall === 'boolean' ? { servoFaultOrStall: projected.servoFaultOrStall } : {}),
              ...(typeof projected.powerMonitorReady === 'boolean' ? { powerMonitorReady: projected.powerMonitorReady } : {}),
              ...(typeof projected.batteryVoltage === 'number' ? { batteryVoltage: projected.batteryVoltage } : {}),
              ...(typeof projected.imuRotationDps === 'number' ? { imuRotationDps: projected.imuRotationDps } : {}),
              ...(typeof projected.depthClearanceMeters === 'number' ? { depthClearanceMeters: projected.depthClearanceMeters } : {}),
              ...(typeof secStat === 'number' ? { secondsStationary: secStat } : {}),
              ...(typeof secHumanAct === 'number' && Number.isFinite(secHumanAct) && secHumanAct >= 0
                ? { secondsSinceHumanActivity: secHumanAct }
                : {}),
              ...(typeof projected.unexploredSectorRatio === 'number' ? { unexploredSectorRatio: projected.unexploredSectorRatio } : {}),
              ...(typeof projected.topSectorPriority === 'number' ? { topSectorPriority: projected.topSectorPriority } : {}),
              ...(typeof projected.personCount === 'number' ? { personCount: projected.personCount } : {}),
              ...(typeof projected.namedPersonMatched === 'boolean' ? { namedPersonMatched: projected.namedPersonMatched } : {}),
              ...(typeof projected.namedPersonConfidence === 'number' ? { namedPersonConfidence: projected.namedPersonConfidence } : {}),
              ...(typeof projected.voiceActive === 'boolean' ? { voiceActive: projected.voiceActive } : {}),
            })
          }

          for (const msg of extractMessagesArray(convNode?.outputs?.history)) {
            const role = msg.role === 'user' || msg.role === 'assistant' ? msg.role : null
            const ts = parseTimestampMs(msg.timestamp)
            const content = typeof msg.content === 'string' ? msg.content.trim() : ''
            if (role && ts !== null && ts >= earliestMs && ts <= window.endMs && content) {
              const key = `${role}:${ts}:${content}`
              if (!seenConvKeys.has(key)) {
                seenConvKeys.add(key)
                conversationTurns.push({ timestampMs: ts, role, content })
              }
            }
          }

          for (const msg of extractMessagesArray(innerNode?.outputs?.history)) {
            const role = typeof msg.role === 'string' ? msg.role.trim().toLowerCase() : ''
            if (!role || role === 'reasoning') continue
            const ts = parseTimestampMs(msg.timestamp)
            const content = typeof msg.content === 'string' ? msg.content.trim() : ''
            if (ts !== null && ts >= earliestMs && ts <= window.endMs && content) {
              const key = `${ts}:${content}`
              if (!seenInnerKeys.has(key)) {
                seenInnerKeys.add(key)
                innerEntries.push({ timestampMs: ts, role, content })
              }
            }
          }
        } catch {
          // Ignore unreadable individual checkpoints
        }
      }

      executions.push({
        executionId: row.execution_id,
        graphId,
        operationId: opId,
        status: row.status,
        createdAtMs: row.created_at,
        updatedAtMs: Math.max(row.created_at, row.updated_at),
        selectedOperationId,
        selectedActivation,
        isAutonomousAssessment: isAssessment,
      })
    }
  } finally {
    store.close()
  }

  conversationTurns.sort((a, b) => a.timestampMs - b.timestampMs)
  innerEntries.sort((a, b) => a.timestampMs - b.timestampMs)
  bodySamples.sort((a, b) => a.timestampMs - b.timestampMs)

  return {
    username,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
    startMs: window.startMs,
    endMs: window.endMs,
    conversationTurns,
    innerEntries,
    executions,
    bodySamples,
  }
}

export interface GovernorDecisionTick {
  timestampMs: number
  action: GovernorGateAction
  continueScore: number
  stayAvailableScore: number
  operationScores: Record<string, number>
  selectedOperationId: string | null
  gatedOperations: Record<string, string>
  reason: string
  observationVector: SalienceObservationVector
}

export interface SaliencePolicyEvaluator {
  (params: {
    vector: SalienceObservationVector
    tickInput: SalienceTickInput
    candidateOperationIds: string[]
    gatedOperations: Record<string, string>
    activeOperationIds: string[]
    switchingMargin: number
  }): Omit<GovernorDecisionTick, 'timestampMs' | 'observationVector'>
}

/**
 * Reference salience scorer (`governor_v0`) implementing the Option-Critic /
 * Expected-Value-of-Control baseline before Phase 3 ONNX GRU weights are loaded.
 * Scores `continue` and `stay_available` alongside candidate operations in `[0, 100]`,
 * enforcing a switching margin and Layer A admission gates.
 */
export const defaultSaliencePolicyEvaluator: SaliencePolicyEvaluator = ({
  vector,
  tickInput,
  candidateOperationIds,
  gatedOperations,
  activeOperationIds,
  switchingMargin,
}) => {
  const n = vector.named
  const overload = Math.max(n.local_llm_in_flight_norm.value, n.autonomy_in_flight_norm.value)
  const rumination = n.inner_rumination_score.valid ? n.inner_rumination_score.value : 0
  const secHuman = tickInput.secondsSinceHumanTurn ?? 600
  const hasNewHuman = n.human_turn_new_pulse.value > 0
  const openUserReq = n.open_user_request_flag.value > 0
  const voiceActive = n.voice_active.valid && n.voice_active.value > 0
  const personAppeared = n.person_appeared_pulse.value > 0
  const wishSignal = n.speaker_wish_confidence.value
  const frustSignal = n.frustration_confidence.value
  const unexpRatio = n.unexplored_sector_ratio.valid ? n.unexplored_sector_ratio.value : 0
  const topSector = n.top_sector_priority.valid ? n.top_sector_priority.value : 0
  const liveUserExchange = openUserReq || voiceActive

  // 1. Score `continue` (high when autonomous/embodied work is actively making progress)
  const hasActiveWork = activeOperationIds.length > 0 || tickInput.activeEmbodiedExecution === true
  let continueScore = hasActiveWork ? 78 : 15
  if (hasActiveWork && !personAppeared) {
    continueScore += 8
  }
  if (overload >= 0.5 && hasActiveWork) {
    continueScore = Math.max(continueScore, 88)
  }

  // 2. Score `stay_available` (high during live user exchange, right after an exchange settles, during overload, or when rumination is high without external cues)
  let stayAvailableScore = 52
  if (liveUserExchange) stayAvailableScore = 90
  else if (secHuman < 25) stayAvailableScore = 76
  if (rumination >= 0.7 && !personAppeared && topSector < 0.4) {
    stayAvailableScore = Math.max(stayAvailableScore, 78)
  }
  if (overload >= 0.5) {
    stayAvailableScore = Math.max(stayAvailableScore, 88)
  }

  // 3. Score candidate operations in [0, 100]
  const operationScores: Record<string, number> = {}
  for (const opId of candidateOperationIds) {
    if (opId in gatedOperations || liveUserExchange) {
      operationScores[opId] = liveUserExchange ? 10 : 0
      continue
    }
    let score = 20
    if (opId === 'robot-autonomy-executor') {
      const executorAlreadyRunning = activeOperationIds.includes('robot-autonomy-executor') || tickInput.activeEmbodiedExecution === true
      const secSinceExec = tickInput.secondsSinceExecutorRun ?? 999
      if (executorAlreadyRunning) {
        score = 15
      } else if (personAppeared && secHuman >= 65) {
        score = 88
      } else if (
        tickInput.bodyConnected
        && secHuman >= 120
        && (topSector >= 0.5 || unexpRatio >= 0.5)
        && (tickInput.secondsStationary ?? 0) >= 45
        && secSinceExec >= 360
      ) {
        score = 68 + Math.round(20 * Math.max(topSector, unexpRatio))
      } else if (tickInput.bodyConnected && secHuman >= 180 && secSinceExec >= 360) {
        score = 66
      }
    } else if (opId === 'desire-agent') {
      if (wishSignal >= 0.6 && secHuman >= 30) score = 84
      else if ((tickInput.eligibleDesireCount ?? 0) > 0 && secHuman >= 90) score = 70
    } else if (opId === 'mood') {
      if (frustSignal >= 0.4 && secHuman >= 40) score = 82
    } else if (opId === 'reflector') {
      if (secHuman >= 180 && rumination < 0.65 && (tickInput.secondsSinceReflectionRun ?? 999) >= 300) {
        score = 68
      }
    } else if (opId === 'train-of-thought') {
      if (secHuman >= 240 && rumination < 0.6 && (tickInput.secondsSinceReflectionRun ?? 999) >= 300) {
        score = 62
      }
    } else if (opId === 'curiosity') {
      const cap = n.curiosity_capacity_ratio.valid ? n.curiosity_capacity_ratio.value : 0.5
      if (cap > 0 && secHuman >= 300 && (tickInput.secondsSinceCuriosityRun ?? 999) >= 600) {
        score = 64 + Math.round(12 * cap)
      }
    } else if (opId === 'dreamer' || opId === 'daydreamer' || opId === 'inner-curiosity') {
      if (secHuman >= 420 && rumination < 0.6) score = 60
    } else if (opId === 'sleep-workflow') {
      if (tickInput.sleepWindowEligible && secHuman >= 900) score = 90
    }

    // Penalize optional background work under compute overload
    if (overload >= 0.25) {
      score = Math.max(0, Math.round(score * (1 - 0.7 * overload)))
    }
    operationScores[opId] = Math.max(0, Math.min(100, score))
  }

  let bestOp: string | null = null
  let bestScore = 0
  for (const [opId, score] of Object.entries(operationScores)) {
    if (score > bestScore) {
      bestScore = score
      bestOp = opId
    }
  }

  const holdBaseline = Math.max(continueScore, stayAvailableScore)
  if (bestOp && bestScore >= holdBaseline + switchingMargin) {
    return {
      action: 'propose_switch',
      continueScore,
      stayAvailableScore,
      operationScores,
      selectedOperationId: bestOp,
      gatedOperations,
      reason: `Selected ${bestOp} (${bestScore} >= hold ${holdBaseline} + margin ${switchingMargin})`,
    }
  }

  if (hasActiveWork && continueScore >= stayAvailableScore) {
    return {
      action: 'continue',
      continueScore,
      stayAvailableScore,
      operationScores,
      selectedOperationId: null,
      gatedOperations,
      reason: `Continuing active work (${continueScore} vs best switch ${bestScore})`,
    }
  }

  return {
    action: 'stay_available',
    continueScore,
    stayAvailableScore,
    operationScores,
    selectedOperationId: null,
    gatedOperations,
    reason: `Staying available (${stayAvailableScore} vs best switch ${bestScore})`,
  }
}

export interface SalienceReplayOptions {
  opportunities?: readonly SalienceReplayOpportunity[]
  hz?: number
  switchingMargin?: number
  quietReentrySeconds?: number
  bodySampleMaxAgeSec?: number
  simulatedOperationDurationSec?: Record<string, number>
  candidateOperationIds?: string[]
  embedFn?: TextEmbeddingProvider
  evaluator?: SaliencePolicyEvaluator
  policyMode?: 'auto' | 'gru' | 'heuristic'
  modelDir?: string
  retainAllTicks?: boolean
}

export interface SalienceReplayOpportunity {
  id: string
  startMs: number
  endMs: number
  acceptableOperationIds: readonly string[]
}

export interface SalienceOpportunitySummary {
  totalOpportunities: number
  matchedCount: number
  missedCount: number
  matchRate: number
  proposalsOutsideOpportunities: number
}

export interface SalienceReplayReport {
  username: string
  policyId: string
  startMs: number
  endMs: number
  tickCount: number
  hz: number
  baselineMetrics: {
    llmAssessmentCount: number
    dispatchedOperations: string[]
    duplicateConsecutiveSelections: number
    maxConcurrentAutonomousWorkflows: number
  }
  governorMetrics: {
    proposedLlmCalls: number
    continueTicks: number
    stayAvailableTicks: number
    proposedOperations: string[]
    duplicateConsecutiveSelections: number
    ruminationSuppressedTicks: number
    overloadSuppressedTicks: number
    avgTickComputeMs: number
  }
  decisions: GovernorDecisionTick[]
  opportunityResults?: Array<{ id: string; matchedOperationId: string | null; latencyMs: number | null }>
  opportunitySummary?: SalienceOpportunitySummary
}

const DEFAULT_CANDIDATE_OPS = [
  'robot-autonomy-executor',
  'reflector',
  'curiosity',
  'train-of-thought',
  'desire-agent',
  'dreamer',
  'mood',
]

const DEFAULT_SIM_DURATION_SEC: Record<string, number> = {
  'robot-autonomy-executor': 25,
  reflector: 35,
  'train-of-thought': 45,
  curiosity: 25,
  'desire-agent': 30,
  dreamer: 35,
  daydreamer: 35,
  mood: 20,
  'inner-curiosity': 30,
}

export async function runSalienceReplay(
  timeline: SalienceReplayTimeline,
  options?: SalienceReplayOptions,
): Promise<SalienceReplayReport> {
  const hz = options?.hz && options.hz > 0 ? options.hz : 1
  const stepMs = Math.round(1000 / hz)
  const dtSeconds = stepMs / 1000
  const switchingMargin = options?.switchingMargin ?? 12
  const quietReentryMs = (options?.quietReentrySeconds ?? 300) * 1000
  const bodyMaxAgeMs = (options?.bodySampleMaxAgeSec ?? 600) * 1000
  const candidateOps = options?.candidateOperationIds ?? DEFAULT_CANDIDATE_OPS
  const policyMode = options?.policyMode ?? 'auto'
  let evaluator: SaliencePolicyEvaluator
  let policyId: string
  if (options?.evaluator) {
    evaluator = options.evaluator
    policyId = 'custom_evaluator'
  } else if (policyMode !== 'heuristic') {
    const gruModel = getDefaultSalienceGruModel(options?.modelDir)
    if (gruModel) {
      evaluator = createSalienceGruPolicyEvaluator(gruModel)
      policyId = gruModel.manifest.modelId
    } else if (policyMode === 'gru') {
      throw new Error('Requested policyMode="gru" but no salience_gru_v1 bundle was found')
    } else {
      evaluator = defaultSaliencePolicyEvaluator
      policyId = 'governor_v0_heuristic'
    }
  } else {
    evaluator = defaultSaliencePolicyEvaluator
    policyId = 'governor_v0_heuristic'
  }
  const simDurations = { ...DEFAULT_SIM_DURATION_SEC, ...(options?.simulatedOperationDurationSec ?? {}) }

  // Compute Recorded Baseline metrics inside [startMs, endMs]
  const windowExecs = timeline.executions.filter(e => e.createdAtMs >= timeline.startMs && e.createdAtMs <= timeline.endMs)
  const assessments = windowExecs.filter(e => e.isAutonomousAssessment)
  const baselineOps = assessments.map(a => a.selectedOperationId).filter((id): id is string => Boolean(id))
  let baselineDuplicates = 0
  for (let i = 1; i < baselineOps.length; i += 1) {
    if (baselineOps[i] === baselineOps[i - 1]) baselineDuplicates += 1
  }

  let maxConcurrentAutonomous = 0
  for (let t = timeline.startMs; t <= timeline.endMs; t += stepMs) {
    const activeCount = timeline.executions.filter(
      e => e.operationId !== null && e.createdAtMs <= t && e.updatedAtMs >= t,
    ).length
    if (activeCount > maxConcurrentAutonomous) maxConcurrentAutonomous = activeCount
  }

  // Step Governor replay across [startMs, endMs]
  let prevTickInput: SalienceTickInput | null = null
  const simulatedRuns: Array<{ operationId: string; startMs: number; endMs: number }> = []
  const decisions: GovernorDecisionTick[] = []
  const proposedEntries: Array<{ opId: string; timestampMs: number; externalWatermarkMs: number }> = []
  let continueTicks = 0
  let stayAvailableTicks = 0
  let ruminationSuppressedTicks = 0
  let overloadSuppressedTicks = 0
  let totalComputeMs = 0
  let tickCount = 0

  let cachedNoveltyKey = ''
  let cachedNovelty = { humanTurnNovelty: null as number | null, innerRuminationScore: null as number | null }

  for (let nowMs = timeline.startMs; nowMs <= timeline.endMs; nowMs += stepMs) {
    const t0 = performance.now()
    tickCount += 1

    const turnsSoFar = timeline.conversationTurns.filter(t => t.timestampMs <= nowMs)
    const userTurns = turnsSoFar.filter(t => t.role === 'user')
    const assistantTurns = turnsSoFar.filter(t => t.role === 'assistant')
    const innerSoFar = timeline.innerEntries.filter(e => e.timestampMs <= nowMs)

    const lastUser = userTurns.at(-1) ?? null
    const lastAssistant = assistantTurns.at(-1) ?? null

    // Add simulated outward executor dispatch/completion as owning the current user request
    // unless a newer mid-run steering utterance arrived after `startMs`.
    const latestSimulatedExecutorHandledMs = simulatedRuns
      .filter(r => r.operationId === 'robot-autonomy-executor' && r.startMs <= nowMs)
      .reduce((max, r) => Math.max(max, r.endMs <= nowMs ? r.endMs : r.startMs), 0)
    const effectiveAssistantMs = Math.max(lastAssistant?.timestampMs ?? 0, latestSimulatedExecutorHandledMs)

    const noveltyKey = `${userTurns.length}:${lastUser?.timestampMs ?? 0}:${innerSoFar.length}:${innerSoFar.at(-1)?.timestampMs ?? 0}`
    if (noveltyKey !== cachedNoveltyKey) {
      cachedNovelty = await scoreRollingNoveltyAndRumination({
        userMessages: userTurns.slice(-6).map(u => u.content),
        innerMessages: innerSoFar.slice(-6).map(i => i.content),
        embedFn: options?.embedFn,
      })
      cachedNoveltyKey = noveltyKey
    }

    const activeSimRuns = simulatedRuns.filter(r => r.startMs <= nowMs && r.endMs > nowMs)
    const activeOpIds = [...new Set(activeSimRuns.map(r => r.operationId))]
    const latestExternalMs = Math.max(lastUser?.timestampMs ?? 0, effectiveAssistantMs)

    // Layer A deterministic governor gating in replay
    const gatedOperations: Record<string, string> = {}
    let ruminationBlockedThisTick = false
    for (const opId of candidateOps) {
      if (NON_STEERABLE_AUTONOMY_OPERATIONS.has(opId) && activeOpIds.includes(opId)) {
        gatedOperations[opId] = 'in_flight'
        continue
      }
      if (INNER_RUMINATION_OPERATIONS.has(opId)) {
        const completedSinceExternal = simulatedRuns.filter(
          r => r.operationId === opId && r.endMs <= nowMs && r.startMs > latestExternalMs && nowMs - r.endMs < quietReentryMs,
        )
        if (completedSinceExternal.length >= 1) {
          gatedOperations[opId] = 'saturated_unchanged_evidence'
          ruminationBlockedThisTick = true
        }
      }
    }
    if (ruminationBlockedThisTick) ruminationSuppressedTicks += 1

    const rawBodySample = timeline.bodySamples.filter(b => b.timestampMs <= nowMs).at(-1) ?? null
    const bodySample = rawBodySample && (nowMs - rawBodySample.timestampMs <= bodyMaxAgeMs) ? rawBodySample : null
    const bodyAgeSec = bodySample ? Math.max(0, (nowMs - bodySample.timestampMs) / 1000) : 0

    const openUserRequest = Boolean(
      lastUser
      && lastUser.timestampMs > effectiveAssistantMs
      && (nowMs - lastUser.timestampMs) <= 90_000,
    )
    const secSinceHuman = lastUser
      ? (nowMs - lastUser.timestampMs) / 1000
      : (typeof bodySample?.secondsSinceHumanActivity === 'number'
          ? bodySample.secondsSinceHumanActivity + bodyAgeSec
          : null)
    const secSinceAssistant = effectiveAssistantMs > 0 ? (nowMs - effectiveAssistantMs) / 1000 : null

    const lastExecRun = simulatedRuns.filter(r => r.operationId === 'robot-autonomy-executor' && r.endMs <= nowMs).at(-1)
    const lastReflRun = simulatedRuns.filter(r => INNER_RUMINATION_OPERATIONS.has(r.operationId) && r.endMs <= nowMs).at(-1)
    const lastCurRun = simulatedRuns.filter(r => r.operationId === 'curiosity' && r.endMs <= nowMs).at(-1)

    let consecutiveSame = 0
    const lastProposed = proposedEntries.at(-1)?.opId
    if (lastProposed) {
      for (let idx = proposedEntries.length - 1; idx >= 0; idx -= 1) {
        if (proposedEntries[idx].opId !== lastProposed) break
        consecutiveSame += 1
      }
    }

    const innerRunsSinceExt = simulatedRuns.filter(
      r => INNER_RUMINATION_OPERATIONS.has(r.operationId) && r.startMs > latestExternalMs && r.startMs <= nowMs,
    ).length

    const tickInput: SalienceTickInput = {
      timestampMs: nowMs,
      timeZone: timeline.timeZone,
      secondsSinceHumanTurn: secSinceHuman,
      secondsSinceAssistantTurn: secSinceAssistant,
      secondsSinceProgress: effectiveAssistantMs > 0 ? (nowMs - effectiveAssistantMs) / 1000 : secSinceHuman,
      personCount: bodySample?.personCount ?? null,
      namedPersonMatched: bodySample?.namedPersonMatched ?? null,
      namedPersonConfidence: bodySample?.namedPersonConfidence ?? null,
      voiceActive: bodySample?.voiceActive ?? null,
      latestHumanTurnAtMs: lastUser?.timestampMs ?? null,
      openUserRequest,
      pendingUserTurnAgeSec: openUserRequest && secSinceHuman !== null ? secSinceHuman : 0,
      latestTurnSignals: lastUser ? extractCompactTurnSignals(lastUser.content, 'user') : null,
      humanTurnNovelty: cachedNovelty.humanTurnNovelty,
      innerRuminationScore: cachedNovelty.innerRuminationScore,
      consecutiveSameOperation: consecutiveSame,
      innerRunsSinceExternalEvidence: innerRunsSinceExt,
      bodyConnected: bodySample ? bodySample.bodyConnected : null,
      bodyMoving: bodySample?.bodyMoving ?? null,
      bodyTipped: bodySample?.bodyTipped ?? null,
      servoFaultOrStall: bodySample?.servoFaultOrStall ?? null,
      powerMonitorReady: bodySample?.powerMonitorReady ?? false,
      batteryVoltage: bodySample?.batteryVoltage ?? null,
      imuRotationDps: bodySample?.imuRotationDps ?? null,
      depthClearanceMeters: bodySample?.depthClearanceMeters ?? null,
      secondsStationary: typeof bodySample?.secondsStationary === 'number'
        ? (bodySample.bodyMoving ? 0 : bodySample.secondsStationary + bodyAgeSec)
        : null,
      unexploredSectorRatio: bodySample?.unexploredSectorRatio ?? null,
      topSectorPriority: bodySample?.topSectorPriority ?? null,
      localLlmInFlightCount: activeSimRuns.length,
      autonomousInFlightCount: activeSimRuns.length,
      activeEmbodiedExecution: activeOpIds.includes('robot-autonomy-executor'),
      activeExecutionSteerable: activeOpIds.includes('robot-autonomy-executor'),
      curiosityOpenQuestions: timeline.curiosityOpenQuestions ?? null,
      curiosityMaxOpenQuestions: timeline.curiosityMaxOpenQuestions ?? null,
      eligibleDesireCount: timeline.eligibleDesireCount ?? null,
      secondsSinceExecutorRun: lastExecRun ? (nowMs - lastExecRun.endMs) / 1000 : null,
      secondsSinceReflectionRun: lastReflRun ? (nowMs - lastReflRun.endMs) / 1000 : null,
      secondsSinceCuriosityRun: lastCurRun ? (nowMs - lastCurRun.endMs) / 1000 : null,
      sleepWindowEligible: false,
    }

    const vector = extractSalienceObservationVector(tickInput, prevTickInput, dtSeconds)
    if (activeSimRuns.length >= 2) overloadSuppressedTicks += 1

    const evalOut = evaluator({
      vector,
      tickInput,
      candidateOperationIds: candidateOps,
      gatedOperations,
      activeOperationIds: activeOpIds,
      switchingMargin,
    })

    if (evalOut.action === 'propose_switch' && evalOut.selectedOperationId) {
      const opId = evalOut.selectedOperationId
      proposedEntries.push({ opId, timestampMs: nowMs, externalWatermarkMs: latestExternalMs })
      const durMs = (simDurations[opId] ?? 30) * 1000
      simulatedRuns.push({ operationId: opId, startMs: nowMs, endMs: nowMs + durMs })
    } else if (evalOut.action === 'continue') {
      continueTicks += 1
    } else {
      stayAvailableTicks += 1
    }

    if (options?.retainAllTicks || evalOut.action === 'propose_switch' || decisions.length === 0) {
      decisions.push({
        timestampMs: nowMs,
        ...evalOut,
        observationVector: vector,
      })
    }

    prevTickInput = tickInput
    totalComputeMs += performance.now() - t0
  }

  const proposedOperations = proposedEntries.map(e => e.opId)
  let govDuplicates = 0
  for (let i = 1; i < proposedEntries.length; i += 1) {
    if (
      proposedEntries[i].opId === proposedEntries[i - 1].opId
      && proposedEntries[i].externalWatermarkMs === proposedEntries[i - 1].externalWatermarkMs
    ) {
      govDuplicates += 1
    }
  }

  return {
    username: timeline.username,
    policyId,
    startMs: timeline.startMs,
    endMs: timeline.endMs,
    tickCount,
    hz,
    baselineMetrics: {
      llmAssessmentCount: assessments.length,
      dispatchedOperations: baselineOps,
      duplicateConsecutiveSelections: baselineDuplicates,
      maxConcurrentAutonomousWorkflows: maxConcurrentAutonomous,
    },
    governorMetrics: {
      proposedLlmCalls: proposedOperations.length,
      continueTicks,
      stayAvailableTicks,
      proposedOperations,
      duplicateConsecutiveSelections: govDuplicates,
      ruminationSuppressedTicks,
      overloadSuppressedTicks,
      avgTickComputeMs: tickCount > 0 ? Math.round((totalComputeMs / tickCount) * 1000) / 1000 : 0,
    },
    decisions,
    ...(options?.opportunities && (() => {
      const opportunityResults = options.opportunities.map(opportunity => {
        const match = decisions.find(decision =>
          decision.action === 'propose_switch'
          && decision.timestampMs >= opportunity.startMs
          && decision.timestampMs <= opportunity.endMs
          && decision.selectedOperationId !== null
          && opportunity.acceptableOperationIds.includes(decision.selectedOperationId),
        )
        return {
          id: opportunity.id,
          matchedOperationId: match?.selectedOperationId ?? null,
          latencyMs: match ? match.timestampMs - opportunity.startMs : null,
        }
      })
      const matchedCount = opportunityResults.filter(r => r.matchedOperationId !== null).length
      const proposalsOutsideOpportunities = proposedEntries.filter(p =>
        !options.opportunities!.some(
          opp => p.timestampMs >= opp.startMs
            && p.timestampMs <= opp.endMs
            && opp.acceptableOperationIds.includes(p.opId),
        ),
      ).length
      return {
        opportunityResults,
        opportunitySummary: {
          totalOpportunities: opportunityResults.length,
          matchedCount,
          missedCount: opportunityResults.length - matchedCount,
          matchRate: opportunityResults.length > 0
            ? Math.round((matchedCount / opportunityResults.length) * 10000) / 10000
            : 1,
          proposalsOutsideOpportunities,
        },
      }
    })()),
  }
}
