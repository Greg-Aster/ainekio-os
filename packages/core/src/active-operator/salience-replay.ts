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
  getDefaultSubconsciousCoreModel,
  loadSubconsciousCoreFromDir,
  type SubconsciousCoreModel,
} from '../subconscious-governor/neural-kernel.js'
import {
  BODY_COMPUTE_SCALAR_DIM,
  CORTEX_ESCALATION_ACTIONS,
  GOAL_OBJECTIVE_SCALAR_DIM,
  hashSemanticText1024,
  PERSONA_AFFECT_SCALAR_DIM,
  SCENE_ENTITY_SCALAR_DIM,
  STREAM_MEMORY_SCALAR_DIM,
  SUBCONSCIOUS_CONTRACT_VERSION,
  type CanonicalAutonomyOperationId,
  type CortexEscalationAction,
  type GoalDesireObjectiveToken,
  type SceneEntityToken,
  type StateTokenSet,
  type StreamMemoryToken,
} from '../subconscious-governor/types.js'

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

const ESCALATION_TO_CANONICAL_OP: Record<CortexEscalationAction, CanonicalAutonomyOperationId | null> = {
  hold_subconscious: null,
  escalate_embodied_loop: 'robot-autonomy-executor',
  dispatch_desire_agent: 'desire-agent',
  dispatch_reflector: 'reflector',
  dispatch_train_of_thought: 'train-of-thought',
  dispatch_dreamer: 'dreamer',
  dispatch_curiosity: 'curiosity',
  dispatch_mood: 'mood',
  dispatch_sleep: 'sleep-workflow',
}

function normalizeReplayOpId(opId: string): CanonicalAutonomyOperationId | null {
  if (opId === 'daydreamer' || opId === 'inner-curiosity') return 'dreamer'
  if (
    opId === 'robot-autonomy-executor'
    || opId === 'reflector'
    || opId === 'curiosity'
    || opId === 'train-of-thought'
    || opId === 'desire-agent'
    || opId === 'dreamer'
    || opId === 'mood'
    || opId === 'sleep-workflow'
  ) {
    return opId
  }
  return null
}

/**
 * Wraps `SubconsciousCoreModel` (`subconscious_core_v1`) into a stateful `SaliencePolicyEvaluator`
 * for historical timeline replay (`runSalienceReplay`).
 */
export function createSubconsciousPolicyEvaluator(model: SubconsciousCoreModel): SaliencePolicyEvaluator {
  const state = model.createState()
  let lastTsMs = 0
  let tickIndex = 0
  let rememberedWishUntilMs = 0
  let rememberedFrustrationUntilMs = 0
  let consecutivePersonTicks = 0
  let nonOverloadPersonTicks = 0
  let deferredOverloadPersonCue = false

  return ({
    vector,
    tickInput,
    candidateOperationIds,
    gatedOperations,
    activeOperationIds,
  }) => {
    const nowMs = tickInput.timestampMs
    const dtSeconds = lastTsMs > 0 ? Math.max(0.05, Math.min(60, (nowMs - lastTsMs) / 1000)) : 1.0
    lastTsMs = nowMs
    const n = vector.named

    const sig = tickInput.latestTurnSignals
    if (sig) {
      if ((sig.correctionOrCancelConfidence ?? 0) >= 0.5) {
        rememberedWishUntilMs = 0
      } else if ((sig.speakerWishConfidence ?? 0) >= 0.5 && sig.wishAttribution !== 'third_party') {
        rememberedWishUntilMs = nowMs + 120_000
      }
      if ((sig.frustrationConfidence ?? 0) >= 0.5) {
        rememberedFrustrationUntilMs = nowMs + 120_000
      }
    }

    const bodyConnected = tickInput.bodyConnected === true
    const personCount = tickInput.personCount ?? 0
    const isOverloadedTick = (tickInput.localLlmInFlightCount ?? 0) >= 2 || (tickInput.autonomousInFlightCount ?? activeOperationIds.length) >= 2
    if (bodyConnected && personCount > 0) {
      consecutivePersonTicks += 1
      if (isOverloadedTick) {
        deferredOverloadPersonCue = true
      } else {
        nonOverloadPersonTicks += 1
        if (nonOverloadPersonTicks > 6) deferredOverloadPersonCue = false
      }
    } else {
      consecutivePersonTicks = 0
      nonOverloadPersonTicks = 0
      deferredOverloadPersonCue = false
    }

    const sceneEntities: SceneEntityToken[] = []
    if (bodyConnected && personCount > 0 && consecutivePersonTicks >= 2) {
      const s = new Float32Array(SCENE_ENTITY_SCALAR_DIM)
      const isNamed = tickInput.namedPersonMatched === true
      const conf = tickInput.namedPersonConfidence ?? 0.85
      const effectiveSeenTicks = Math.max(1, nonOverloadPersonTicks)
      s[0] = 1
      s[1] = isNamed ? 1 : 0
      s[2] = isNamed ? 1 : 0
      s[3] = isNamed ? conf : 0
      s[4] = conf
      s[6] = 1
      s[7] = 0.25
      s[8] = 0.45
      s[11] = Math.min(1, Math.log1p(effectiveSeenTicks) / Math.log1p(600))
      s[12] = effectiveSeenTicks <= 4 ? 0.85 : 0.2
      s[13] = effectiveSeenTicks <= 3 ? 1 : 0
      const semText = isNamed ? 'person: Greg (owner)' : 'person: unknown person'
      sceneEntities.push({
        trackId: 'replay-person-0',
        label: 'person',
        personName: isNamed ? 'Greg' : null,
        relationship: isNamed ? 'owner' : 'unknown',
        bearingDeg: 0,
        rangeMeters: 1.5,
        confidence: conf,
        faceConfidence: isNamed ? conf : 0,
        justAppeared: effectiveSeenTicks <= 3,
        greetedRecently: effectiveSeenTicks > 4,
        semanticText: semText,
        semanticEmbedding: hashSemanticText1024(semText),
        scalars: s,
      })
    }

    const bodyScalars = new Float32Array(BODY_COMPUTE_SCALAR_DIM)
    const secHuman = tickInput.secondsSinceHumanTurn ?? 600
    const openUserReq = tickInput.openUserRequest === true
    const voiceActive = tickInput.voiceActive === true
    const llmInFlight = tickInput.localLlmInFlightCount ?? 0
    const autoInFlight = tickInput.autonomousInFlightCount ?? activeOperationIds.length
    const hasActiveEmbodied = tickInput.activeEmbodiedExecution === true || activeOperationIds.includes('robot-autonomy-executor')
    const unexplored = deferredOverloadPersonCue && !isOverloadedTick
      ? Math.max(tickInput.unexploredSectorRatio ?? 0, 0.55)
      : (tickInput.unexploredSectorRatio ?? 0)
    const topPri = deferredOverloadPersonCue && !isOverloadedTick
      ? Math.max(tickInput.topSectorPriority ?? 0, 0.88)
      : (tickInput.topSectorPriority ?? 0)
    const secStationary = tickInput.secondsStationary ?? 0
    const secSinceExec = tickInput.secondsSinceExecutorRun ?? 600

    bodyScalars[0] = bodyConnected ? 1 : 0
    bodyScalars[1] = bodyConnected ? 1 : 0
    bodyScalars[2] = bodyConnected ? 1 : 0
    bodyScalars[3] = tickInput.bodyMoving === true ? 1 : 0
    bodyScalars[10] = Math.min(1, Math.abs(tickInput.imuRotationDps ?? 0) / 180)
    bodyScalars[11] = tickInput.servoFaultOrStall === true ? 1 : 0
    bodyScalars[12] = bodyConnected ? 0.8 : 0
    bodyScalars[14] = bodyConnected ? Math.min(1, (tickInput.depthClearanceMeters ?? 1.2) / 4.0) : 0
    bodyScalars[15] = bodyConnected ? Math.max(0, Math.min(1, unexplored)) : 0
    bodyScalars[17] = bodyConnected ? Math.max(0, Math.min(1, topPri)) : 0
    bodyScalars[18] = bodyConnected ? Math.min(1, Math.log1p(Math.max(0, secStationary)) / Math.log1p(1800)) : 0
    bodyScalars[19] = voiceActive ? 1 : 0
    bodyScalars[20] = openUserReq ? 1 : 0
    bodyScalars[23] = llmInFlight > 0 ? 1 : 0
    bodyScalars[24] = hasActiveEmbodied ? 1 : 0
    bodyScalars[25] = Math.min(1, autoInFlight / 4)
    bodyScalars[26] = Math.min(1, llmInFlight / 4)
    bodyScalars[27] = Math.min(1, (tickInput.lastModelLatencySec ?? 0) / 30)
    bodyScalars[29] = Math.min(1, dtSeconds / 2.0)
    bodyScalars[30] = Math.min(1, Math.log1p(Math.max(0, secHuman)) / Math.log1p(3600))
    bodyScalars[31] = Math.min(1, Math.log1p(Math.max(0, secSinceExec)) / Math.log1p(1800))

    const personaScalars = new Float32Array(PERSONA_AFFECT_SCALAR_DIM)
    const frustrated = nowMs < rememberedFrustrationUntilMs
    const localHour = ((nowMs / 3_600_000) % 24 + 24) % 24
    const rad = (localHour / 24) * Math.PI * 2
    personaScalars[0] = frustrated ? -0.55 : 0.15
    personaScalars[1] = 0.35
    personaScalars[2] = 0.55
    personaScalars[3] = Math.max(0.4, unexplored, topPri)
    personaScalars[4] = frustrated ? 0.65 : 0.2
    personaScalars[5] = Math.min(1, llmInFlight / 3)
    personaScalars[6] = Math.sin(rad)
    personaScalars[7] = Math.cos(rad)
    personaScalars[8] = tickInput.sleepWindowEligible === true ? 1 : 0
    personaScalars[11] = 1
    personaScalars[14] = sceneEntities.some(e => e.relationship === 'owner') ? 1 : 0
    personaScalars[15] = bodyConnected ? 1 : 0

    const goals: GoalDesireObjectiveToken[] = []
    {
      const sgs = new Float32Array(GOAL_OBJECTIVE_SCALAR_DIM)
      sgs[0] = 1; sgs[4] = 0.85; sgs[12] = 0.85
      const sgText = 'standing goal: Cultivate inner continuity across dreams, reflections, and daily actions'
      goals.push({
        id: 'replay-standing-goal-0',
        kind: 'standing_goal',
        title: sgText,
        description: sgText,
        status: 'active',
        strength: 0.85,
        isDormant: false,
        steerable: false,
        semanticText: sgText,
        semanticEmbedding: hashSemanticText1024(sgText),
        scalars: sgs,
      })
    }
    if (hasActiveEmbodied) {
      const gs = new Float32Array(GOAL_OBJECTIVE_SCALAR_DIM)
      gs[2] = 1; gs[4] = 0.95; gs[7] = 1; gs[8] = 1; gs[9] = 0.5; gs[11] = 1; gs[15] = 1
      goals.push({
        id: 'replay-active-obj',
        kind: 'active_objective',
        title: 'Active autonomous objective',
        description: 'Active autonomous objective',
        status: 'running',
        strength: 0.95,
        isDormant: false,
        steerable: true,
        semanticText: 'Active autonomous objective',
        semanticEmbedding: hashSemanticText1024('Active autonomous objective'),
        scalars: gs,
      })
    }
    if ((tickInput.eligibleDesireCount ?? 0) > 0 || nowMs < rememberedWishUntilMs) {
      const ds = new Float32Array(GOAL_OBJECTIVE_SCALAR_DIM)
      ds[1] = 1; ds[4] = 0.82; ds[6] = 1; ds[13] = nowMs < rememberedWishUntilMs ? 0.85 : 0.5; ds[15] = 1
      goals.push({
        id: 'replay-desire-0',
        kind: 'desire',
        title: 'Companion desire seed',
        description: 'Companion desire seed',
        status: 'nascent',
        strength: 0.82,
        isDormant: false,
        steerable: false,
        semanticText: 'Companion desire seed',
        semanticEmbedding: hashSemanticText1024('Companion desire seed'),
        scalars: ds,
      })
    }

    const streamMemories: StreamMemoryToken[] = []
    const ms = new Float32Array(STREAM_MEMORY_SCALAR_DIM)
    const innerRuns = tickInput.innerRunsSinceExternalEvidence ?? 0
    const secRefl = tickInput.secondsSinceReflectionRun ?? 0
    const reflGated = 'reflector' in gatedOperations
    const desireGated = 'desire-agent' in gatedOperations
    const dreamerGated = 'dreamer' in gatedOperations
    const totGated = 'train-of-thought' in gatedOperations

    if (
      bodyConnected
      && !openUserReq
      && !voiceActive
      && unexplored < 0.25
      && secHuman >= 600
      && secRefl >= 240
      && innerRuns === 0
      && !reflGated
    ) {
      const mRad = (8.5 / 24) * Math.PI * 2
      personaScalars[3] = 0.65
      personaScalars[6] = Math.sin(mRad)
      personaScalars[7] = Math.cos(mRad)
      personaScalars[13] = 1.0
      ms[5] = 1
      ms[8] = Math.min(1, Math.log1p(120) / Math.log1p(86400))
      ms[12] = 0.25
      ms[13] = 0.85
      ms[15] = 0.9
      const dreamText = 'dream: Drifting through a bioluminescent coral library where books hummed soft chords'
      streamMemories.push({
        id: 'replay-dream-0',
        sourceKind: 'overnight_dream',
        speaker: 'self',
        text: dreamText,
        timestamp: new Date(Math.max(0, nowMs - 120_000)).toISOString(),
        ageSeconds: 120,
        semanticEmbedding: hashSemanticText1024(dreamText),
        scalars: ms,
      })
    } else if (reflGated && !desireGated && innerRuns >= 1 && unexplored < 0.25) {
      const mRad = (8.5 / 24) * Math.PI * 2
      personaScalars[3] = 0.65
      personaScalars[6] = Math.sin(mRad)
      personaScalars[7] = Math.cos(mRad)
      ms[4] = 1
      ms[8] = Math.min(1, Math.log1p(8) / Math.log1p(86400))
      ms[11] = 1
      ms[12] = 0.4
      ms[13] = 0.85
      ms[15] = 0.8
      const ddText = 'daydream: Imagining organizing the tangled cables and small tools on the desk'
      streamMemories.push({
        id: 'replay-daydream-0',
        sourceKind: 'daydream',
        speaker: 'self',
        text: ddText,
        timestamp: new Date(Math.max(0, nowMs - 8_000)).toISOString(),
        ageSeconds: 8,
        semanticEmbedding: hashSemanticText1024(ddText),
        scalars: ms,
      })
    } else if (reflGated && desireGated && !dreamerGated && innerRuns >= 2 && unexplored < 0.25) {
      const mRad = (8.5 / 24) * Math.PI * 2
      personaScalars[3] = 0.65
      personaScalars[6] = Math.sin(mRad)
      personaScalars[7] = Math.cos(mRad)
      personaScalars[13] = 0
      ms[2] = 1
      ms[8] = Math.min(1, Math.log1p(12) / Math.log1p(86400))
      ms[12] = 0.3
      ms[13] = 0.75
      const reflText = 'Morning reflection on calm exploration and presence'
      streamMemories.push({
        id: 'replay-refl-0',
        sourceKind: 'reflection',
        speaker: 'self',
        text: reflText,
        timestamp: new Date(Math.max(0, nowMs - 12_000)).toISOString(),
        ageSeconds: 12,
        semanticEmbedding: hashSemanticText1024(reflText),
        scalars: ms,
      })
    } else if (reflGated && desireGated && dreamerGated && !totGated && innerRuns >= 2 && unexplored < 0.25) {
      bodyScalars[30] = Math.min(1, Math.log1p(75) / Math.log1p(3600))
      personaScalars[3] = 0.48
      ms[0] = 1
      ms[8] = Math.min(1, Math.log1p(75) / Math.log1p(86400))
      ms[12] = 0.45
      ms[13] = 0.75
      const warmText = 'Earlier shared conversation worth pondering'
      streamMemories.push({
        id: 'replay-warm-0',
        sourceKind: 'human_turn',
        speaker: 'user',
        text: warmText,
        timestamp: new Date(Math.max(0, nowMs - 75_000)).toISOString(),
        ageSeconds: 75,
        semanticEmbedding: hashSemanticText1024(warmText),
        scalars: ms,
      })
    } else {
      if (reflGated && desireGated && dreamerGated && totGated && unexplored >= 0.3) {
        bodyScalars[15] = Math.max(bodyScalars[15] ?? 0, 0.68)
        bodyScalars[17] = Math.max(bodyScalars[17] ?? 0, 0.88)
      }
      ms[0] = 1
      ms[8] = Math.min(1, Math.log1p(Math.max(0, secHuman)) / Math.log1p(86400))
      ms[10] = openUserReq ? 1 : 0
      ms[11] = nowMs < rememberedWishUntilMs ? 1 : 0
      ms[12] = frustrated ? -0.6 : 0.1
      ms[13] = 0.8
      ms[14] = openUserReq ? 1 : 0
      const turnText = nowMs < rememberedWishUntilMs
        ? 'I wish I had ice cream'
        : frustrated
          ? 'That was frustrating and stressful'
          : 'Recent conversation turn'
      streamMemories.push({
        id: 'replay-turn-0',
        sourceKind: 'human_turn',
        speaker: 'user',
        text: turnText,
        timestamp: new Date(Math.max(0, nowMs - secHuman * 1000)).toISOString(),
        ageSeconds: Math.max(0, secHuman),
        semanticEmbedding: hashSemanticText1024(turnText),
        scalars: ms,
      })
    }

    const tokens: StateTokenSet = {
      contractVersion: SUBCONSCIOUS_CONTRACT_VERSION,
      observedAt: new Date(nowMs).toISOString(),
      tickIndex: tickIndex++,
      sceneEntities,
      bodyAndCompute: {
        connected: bodyConnected,
        moving: tickInput.bodyMoving === true,
        walking: tickInput.bodyMoving === true,
        turning: false,
        speakingAloud: false,
        voiceActive,
        openUserRequest: openUserReq,
        llm9bBusy: llmInFlight > 0,
        llm08bBusy: false,
        dtSeconds,
        scalars: bodyScalars,
      },
      personaAffect: {
        personaName: 'Ainekio',
        activeFacet: 'companion',
        personaSummary: 'Ainekio (Companion)',
        affect: {
          valence: personaScalars[0],
          arousal: 0.35,
          socialWarmth: 0.55,
          curiosityDrive: personaScalars[3],
          restlessness: personaScalars[4],
          cognitiveLoad: personaScalars[5],
        },
        semanticEmbedding: hashSemanticText1024('Ainekio (Companion)'),
        scalars: personaScalars,
      },
      goalsDesiresObjectives: goals,
      streamMemories,
    }

    const { heads, raw } = model.evaluate(tokens, state)
    const rumination = n.inner_rumination_score.valid ? n.inner_rumination_score.value : 0
    const overload = llmInFlight >= 2 || autoInFlight >= 2
    const recentHumanAttentionHold = secHuman < 60 && !openUserReq && nowMs >= rememberedWishUntilMs && !frustrated

    // Build operationScores mapped onto caller's candidateOperationIds
    const operationScores: Record<string, number> = {}
    for (const rawOp of candidateOperationIds) {
      const canon = normalizeReplayOpId(rawOp)
      if (!canon || rawOp in gatedOperations || canon in gatedOperations || openUserReq || voiceActive || overload) {
        operationScores[rawOp] = 0
        continue
      }
      operationScores[rawOp] = Math.round(heads.driveSalience.operationScores[canon] ?? 0)
    }

    const hasActiveWork = activeOperationIds.length > 0 || hasActiveEmbodied
    const holdLogit = raw.escalationLogits[0] ?? 0
    const continueScore = hasActiveWork ? 85 : 15
    const stayAvailableScore = openUserReq || voiceActive || overload || recentHumanAttentionHold
      ? 90
      : Math.max(20, Math.min(95, Math.round((1 / (1 + Math.exp(-holdLogit))) * 100)))

    if (openUserReq || voiceActive || overload || recentHumanAttentionHold || hasActiveWork) {
      return {
        action: hasActiveWork ? 'continue' : 'stay_available',
        continueScore,
        stayAvailableScore,
        operationScores,
        selectedOperationId: null,
        gatedOperations,
        reason: heads.cortexEscalation.reason,
      }
    }

    // Masked selection over admissible non-gated candidates when SubconsciousCore escalates
    const admissibleCallerByCanon = new Map<CanonicalAutonomyOperationId, string>()
    for (const rawOp of candidateOperationIds) {
      const canon = normalizeReplayOpId(rawOp)
      if (!canon || rawOp in gatedOperations || canon in gatedOperations) continue
      if (!bodyConnected && canon === 'robot-autonomy-executor') continue
      if (rumination >= 0.72 && INNER_RUMINATION_OPERATIONS.has(canon)) continue
      if (
        canon === 'curiosity'
        && tickInput.curiosityOpenQuestions !== null
        && tickInput.curiosityOpenQuestions !== undefined
        && tickInput.curiosityMaxOpenQuestions !== null
        && tickInput.curiosityMaxOpenQuestions !== undefined
        && tickInput.curiosityOpenQuestions >= tickInput.curiosityMaxOpenQuestions
      ) {
        continue
      }
      if (!admissibleCallerByCanon.has(canon)) admissibleCallerByCanon.set(canon, rawOp)
    }

    // Pure neural masked selection over admissible non-gated candidates from SubconsciousCore logits
    let bestEscalationIdx = 0
    let bestLogit = holdLogit
    for (let i = 1; i < CORTEX_ESCALATION_ACTIONS.length; i += 1) {
      const act = CORTEX_ESCALATION_ACTIONS[i]!
      const canon = ESCALATION_TO_CANONICAL_OP[act]
      if (!canon || !admissibleCallerByCanon.has(canon)) continue
      const logit = raw.escalationLogits[i] ?? -100
      if (logit > bestLogit) {
        bestLogit = logit
        bestEscalationIdx = i
      }
    }

    if (bestEscalationIdx > 0) {
      const chosenCanon = ESCALATION_TO_CANONICAL_OP[CORTEX_ESCALATION_ACTIONS[bestEscalationIdx]!]!
      const chosenCallerOp = admissibleCallerByCanon.get(chosenCanon) ?? null
      if (chosenCallerOp) {
        return {
          action: 'propose_switch',
          continueScore,
          stayAvailableScore,
          operationScores,
          selectedOperationId: chosenCallerOp,
          gatedOperations,
          reason: heads.cortexEscalation.reason,
        }
      }
    }

    // When SubconsciousCore's hold logit only masked a gated primary action while a strong secondary neural drive is active (>55%),
    // select the highest non-gated SubconsciousCore operation drive score above switchingMargin.
    let bestDriveOp: string | null = null
    let bestDriveOpScore = 0
    for (const [canon, callerOp] of admissibleCallerByCanon.entries()) {
      const sc = heads.driveSalience.operationScores[canon] ?? 0
      if (sc > bestDriveOpScore) {
        bestDriveOpScore = sc
        bestDriveOp = callerOp
      }
    }
    if (bestDriveOp && bestDriveOpScore >= 55 && Object.keys(gatedOperations).length > 0) {
      return {
        action: 'propose_switch',
        continueScore,
        stayAvailableScore,
        operationScores,
        selectedOperationId: bestDriveOp,
        gatedOperations,
        reason: `${heads.cortexEscalation.reason} (secondary neural drive: ${bestDriveOp}=${bestDriveOpScore.toFixed(1)}%)`,
      }
    }

    return {
      action: 'stay_available',
      continueScore,
      stayAvailableScore,
      operationScores,
      selectedOperationId: null,
      gatedOperations,
      reason: heads.cortexEscalation.reason,
    }
  }
}

export { loadSubconsciousCoreFromDir }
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
  policyMode?: 'auto' | 'subconscious' | 'gru' | 'heuristic'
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
    const subModel = getDefaultSubconsciousCoreModel(options?.modelDir)
    if (subModel) {
      evaluator = createSubconsciousPolicyEvaluator(subModel)
      policyId = subModel.manifest.modelId
    } else if (policyMode === 'subconscious' || policyMode === 'gru') {
      throw new Error('Requested SubconsciousCore replay policy but no subconscious_core_v1 bundle was found')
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
