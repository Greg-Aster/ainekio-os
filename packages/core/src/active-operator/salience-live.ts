import fs from 'node:fs'
import path from 'node:path'
import { listActiveDesires, listNascentDesires } from '../agency/storage.js'
import { DEFAULT_ROBOT_AUTONOMY_TASK_IDS } from '../nodes/robot-operator/autonomy-task-options.js'
import {
  readRobotAutonomyActivity,
  type RobotAutonomyActivityRecord,
} from '../nodes/robot-operator/autonomy-activity-history.node.js'
import { resolveControllerAdmissibleTaskIds } from '../nodes/robot-operator/task-catalog.node.js'
import { loadCuriosityConfig } from '../config.js'
import { loadBufferForUser } from '../conversation-buffer.js'
import { curiosityQuestionStore } from '../curiosity-questions.js'
import { openExecutionStore } from '../durable-execution/storage.js'
import type { ExecutionStore } from '../durable-execution/store.js'
import { getLatestEnvironmentObservation } from '../environment-interface/store.js'
import type { EnvironmentObservation } from '../environment-interface/types.js'
import { getActiveFacet } from '../identity.js'
import { readActiveQueueItems } from '../queue/queue-persister.js'
import type { AutonomyMode, QueuedTask } from '../queue/types.js'
import { getQueueManager } from '../queue/unified-queue-manager.js'
import { readRobotOperatorBodyConnection } from '../robot-operator.js'
import { isWithinSleepWindow, loadSleepConfig } from '../sleep-config.js'
import { isSleepRuntimeActive } from '../sleep-runtime.js'
import {
  evaluateAutonomyGovernorGate,
  INNER_RUMINATION_OPERATIONS,
  type AutonomyGovernorEvaluation,
  type SalienceGovernorRecommendation,
} from './governor.js'
import {
  extractObservationSalienceEvidence,
  extractSalienceObservationVector,
  type SalienceAffordanceSummary,
  type SalienceObservationVector,
  type SalienceTickInput,
} from './salience-features.js'
import {
  createSalienceGruPolicyEvaluator,
  getDefaultSalienceGruModel,
  type SalienceGruModel,
} from './salience-gru.js'
import {
  extractCompactTurnSignals,
  scoreRollingNoveltyAndRumination,
  type TextEmbeddingProvider,
} from './salience-novelty.js'
import { defaultSaliencePolicyEvaluator } from './salience-replay.js'
import { getDefaultSubconsciousCoreModel } from '../subconscious-governor/neural-kernel.js'

let cachedSubconsciousRuntime: typeof import('../subconscious-governor/live-runtime.js') | null = null

function parseTsMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw)
    if (Number.isFinite(num) && num > 0) return num
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return null
}

function activityLatestMs(item: RobotAutonomyActivityRecord): number | null {
  let best = parseTsMs(item.completedAt) ?? parseTsMs(item.createdAt)
  const executions = Array.isArray(item.result?.executions) ? item.result.executions : []
  for (const exec of executions) {
    if (!exec || typeof exec !== 'object') continue
    const rec = exec as Record<string, unknown>
    for (const candidate of [
      rec.updatedAt,
      (rec.objective as Record<string, unknown> | null | undefined)?.updatedAt,
    ]) {
      const ts = parseTsMs(candidate)
      if (ts !== null && (best === null || ts > best)) best = ts
    }
    const results = Array.isArray(rec.results) ? rec.results : []
    const tail = results.at(-1) as Record<string, unknown> | undefined
    const tailTs = parseTsMs(tail?.receivedAt ?? tail?.timestamp)
    if (tailTs !== null && (best === null || tailTs > best)) best = tailTs
  }
  return best
}

interface CachedCompanionState {
  fetchedAtMs: number
  eligibleDesireCount: number | null
  topDesire: { id: string; title: string; status: string; strength: number } | null
  sleepWindowEligible: boolean
  activeFacet: string | null
}

interface LiveUserSalienceState {
  prevTickInput: SalienceTickInput | null
  lastTickAtMs: number
  lastSemiTickAtMs: number
  lastMode?: AutonomyMode
  lastModeUpdatedAt?: string
  boundModel: SalienceGruModel | null
  gruEvaluator: ReturnType<typeof createSalienceGruPolicyEvaluator> | null
  noveltyKey: string
  cachedNovelty: { humanTurnNovelty: number | null; innerRuminationScore: number | null }
  companionCache: CachedCompanionState | null
  semiAccumulatedLevels: Record<string, number>
}

const liveUserStates = new Map<string, LiveUserSalienceState>()

export function resetLiveSalienceGovernorState(username?: string): void {
  if (username) liveUserStates.delete(username.trim())
  else liveUserStates.clear()
  cachedSubconsciousRuntime?.resetLiveSubconsciousGovernorState(username)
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

export async function evaluateLiveSalienceGovernor(
  params: EvaluateLiveSalienceParams,
): Promise<LiveSalienceEvaluationResult> {
  const explicitLegacyGruDir = Boolean(
    params.modelDir
    && !params.subconsciousModelDir
    && !fs.existsSync(path.join(params.modelDir, 'subconscious_core_v1.manifest.json')),
  )
  if (!explicitLegacyGruDir) {
    const subconsciousDir = params.subconsciousModelDir ?? params.modelDir
    if (getDefaultSubconsciousCoreModel(subconsciousDir) !== null) {
      cachedSubconsciousRuntime ??= await import('../subconscious-governor/live-runtime.js')
      return cachedSubconsciousRuntime.evaluateLiveSubconsciousGovernor({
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
      })
    }
  }

  const nowMs = params.nowMs ?? Date.now()
  const username = params.username.trim()
  let candidateIds: string[]
  if (params.candidateTaskIds && params.candidateTaskIds.length > 0) {
    candidateIds = params.candidateTaskIds
  } else {
    const resolved = await resolveControllerAdmissibleTaskIds(
      username && username !== 'anonymous' ? username : undefined,
    )
    candidateIds = resolved.length > 0 ? resolved : [...DEFAULT_ROBOT_AUTONOMY_TASK_IDS]
  }

  const bodyConn = typeof params.bodyConnected === 'boolean'
    ? { connected: params.bodyConnected, sessionId: params.sessionId ?? null }
    : readRobotOperatorBodyConnection(params.sessionId)
  const observation = params.observation ?? getLatestEnvironmentObservation(bodyConn.sessionId ?? undefined)

  const ownStore = params.store || !username || username === 'anonymous' ? null : openExecutionStore(username)
  const store = params.store ?? ownStore ?? undefined
  let activity: RobotAutonomyActivityRecord[] = params.activity ?? []
  let gate: AutonomyGovernorEvaluation
  try {
    if (params.activity === undefined && store && username && username !== 'anonymous') {
      try {
        const candidateSet = new Set(candidateIds)
        const inMemory = params.queueItems ? null : getQueueManager().getAllTasks()
        const activeWork = params.queueItems ?? (inMemory && inMemory.length > 0 ? inMemory : readActiveQueueItems())
        const historyWork = getQueueManager().getHistory()
        const work = [...activeWork, ...historyWork].filter(item =>
          item.username === username
          && (candidateSet.has(String(item.input?.agentId ?? ''))
            || candidateSet.has(String(item.metadata?.selectedAgent ?? ''))))
        activity = await readRobotAutonomyActivity(store, username, work, 10, candidateIds)
      } catch {
        activity = []
      }
    }

    gate = evaluateAutonomyGovernorGate({
      username,
      candidateTaskIds: candidateIds,
      observation,
      activity,
      queueItems: params.queueItems,
      store,
      nowMs,
    })
  } finally {
    ownStore?.close()
  }

  let state = liveUserStates.get(username)
  if (!state) {
    state = {
      prevTickInput: null,
      lastTickAtMs: 0,
      lastSemiTickAtMs: 0,
      boundModel: null,
      gruEvaluator: null,
      noveltyKey: '',
      cachedNovelty: { humanTurnNovelty: null, innerRuminationScore: null },
      companionCache: null,
      semiAccumulatedLevels: {},
    }
    liveUserStates.set(username, state)
  }
  if (
    (params.mode !== undefined && params.mode !== state.lastMode)
    || (params.modeUpdatedAt !== undefined && params.modeUpdatedAt !== state.lastModeUpdatedAt)
  ) {
    state.lastMode = params.mode
    state.lastModeUpdatedAt = params.modeUpdatedAt
    state.semiAccumulatedLevels = {}
    state.lastSemiTickAtMs = 0
  }

  let userTurns: Array<{ ts: number; content: string }> = []
  let assistantTurns: Array<{ ts: number; content: string }> = []
  let innerEntries: Array<{ ts: number; content: string }> = []
  try {
    const conv = loadBufferForUser(username, 'conversation').messages
    for (const msg of conv.slice(-16)) {
      const ts = parseTsMs(msg?.timestamp)
      const content = typeof msg?.content === 'string' ? msg.content.trim() : ''
      if (ts !== null && content) {
        if (msg.role === 'user') userTurns.push({ ts, content })
        else if (msg.role === 'assistant') assistantTurns.push({ ts, content })
      }
    }
    const inner = loadBufferForUser(username, 'inner').messages
    const collectedInner: Array<{ ts: number; content: string }> = []
    for (let idx = inner.length - 1; idx >= 0 && collectedInner.length < 12; idx -= 1) {
      const msg = inner[idx]
      const role = typeof msg?.role === 'string' ? msg.role.trim().toLowerCase() : ''
      if (!role || role === 'reasoning') continue
      const ts = parseTsMs(msg?.timestamp)
      const content = typeof msg?.content === 'string' ? msg.content.trim() : ''
      if (ts !== null && content) collectedInner.push({ ts, content })
    }
    innerEntries = collectedInner.reverse()
  } catch {
    userTurns = []
    assistantTurns = []
    innerEntries = []
  }

  const lastUser = userTurns.at(-1) ?? null
  const lastAssistant = assistantTurns.at(-1) ?? null
  const lastInner = innerEntries.at(-1) ?? null

  const noveltyKey = `${userTurns.length}:${lastUser?.ts ?? 0}:${innerEntries.length}:${lastInner?.ts ?? 0}`
  if (noveltyKey !== state.noveltyKey) {
    state.cachedNovelty = await scoreRollingNoveltyAndRumination({
      userMessages: userTurns.slice(-6).map(u => u.content),
      innerMessages: innerEntries.slice(-6).map(i => i.content),
      embedFn: params.embedFn,
    })
    state.noveltyKey = noveltyKey
  }

  let curiosityOpenQuestions: number | null = null
  let curiosityMaxOpenQuestions: number | null = null
  try {
    const curCfg = loadCuriosityConfig(username)
    curiosityMaxOpenQuestions = curCfg.maxOpenQuestions
    curiosityOpenQuestions = await curiosityQuestionStore.countPending(username)
  } catch {
    curiosityOpenQuestions = null
    curiosityMaxOpenQuestions = null
  }

  const latestByPred = (pred: (capId: string) => boolean): number | null => {
    let best: number | null = null
    for (const item of activity) {
      if (!pred(item.capabilityId) || item.state === 'failed' || item.state === 'cancelled') continue
      const ts = activityLatestMs(item)
      if (ts !== null && (best === null || ts > best)) best = ts
    }
    return best !== null ? Math.max(0, (nowMs - best) / 1000) : null
  }

  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  if (!state.companionCache || nowMs - state.companionCache.fetchedAtMs >= 5_000) {
    let eligibleDesireCount: number | null = null
    let topDesire: CachedCompanionState['topDesire'] = null
    if (username && username !== 'anonymous') {
      try {
        const [activeDesires, nascentDesires] = await Promise.all([
          listActiveDesires(username),
          listNascentDesires(username),
        ])
        const allDesires = [...activeDesires, ...nascentDesires].sort((a, b) => b.strength - a.strength)
        eligibleDesireCount = allDesires.length
        if (allDesires[0]) {
          topDesire = {
            id: allDesires[0].id,
            title: allDesires[0].title,
            status: allDesires[0].status,
            strength: allDesires[0].strength,
          }
        }
      } catch {
        eligibleDesireCount = null
      }
    }
    let sleepWindowEligible = false
    try {
      if (username && username !== 'anonymous' && !isSleepRuntimeActive()) {
        const sleepCfg = loadSleepConfig(username)
        if (sleepCfg.enabled && sleepCfg.window) {
          sleepWindowEligible = isWithinSleepWindow(sleepCfg.window, timeZone, new Date(nowMs))
        }
      }
    } catch {
      sleepWindowEligible = false
    }
    let activeFacet: string | null = null
    try {
      activeFacet = username && username !== 'anonymous' ? getActiveFacet(username) : null
    } catch {
      activeFacet = null
    }
    state.companionCache = {
      fetchedAtMs: nowMs,
      eligibleDesireCount,
      topDesire,
      sleepWindowEligible,
      activeFacet,
    }
  }

  const CONSECUTIVE_STREAK_WINDOW_MS = 900_000
  const RECENT_FAILURE_WINDOW_MS = 600_000
  const sortedActivity = [...activity].sort((a, b) => (activityLatestMs(b) ?? 0) - (activityLatestMs(a) ?? 0))
  const streakEligible = sortedActivity.filter(item => {
    if (item.state === 'failed' || item.state === 'cancelled') return false
    const ts = activityLatestMs(item)
    if (ts === null || nowMs - ts > CONSECUTIVE_STREAK_WINDOW_MS) return false
    if (lastUser && ts <= lastUser.ts) return false
    return true
  })
  let consecutiveSame = 0
  const topCap = streakEligible[0]?.capabilityId
  if (topCap) {
    for (const item of streakEligible) {
      if (item.capabilityId !== topCap) break
      consecutiveSame += 1
    }
  }

  const RECENT_LATENCY_WINDOW_MS = 120_000
  let lastModelLatencySec: number | null = null
  let recentFailureCount = 0
  for (const item of sortedActivity.slice(0, 6)) {
    const itemTs = activityLatestMs(item)
    if (item.state === 'failed') {
      if (itemTs !== null && nowMs - itemTs <= RECENT_FAILURE_WINDOW_MS) {
        recentFailureCount += 1
      }
      continue
    }
    if (item.state === 'cancelled') continue
    if (lastModelLatencySec === null && item.createdAt && item.completedAt) {
      const startTs = parseTsMs(item.createdAt)
      // Use initial turn settlement (`item.completedAt`) rather than multi-minute physical expedition span
      const turnEndTs = parseTsMs(item.completedAt)
      if (
        startTs !== null
        && turnEndTs !== null
        && turnEndTs >= startTs
        && nowMs - (itemTs ?? turnEndTs) <= RECENT_LATENCY_WINDOW_MS
      ) {
        lastModelLatencySec = (turnEndTs - startTs) / 1000
      }
    }
  }

  const hasActiveUserQueueTask = (params.queueItems ?? []).some(
    t => t.username === username && t.type === 'user_message' && (t.state === 'queued' || t.state === 'leased' || t.state === 'waiting'),
  )
  const openUserRequest = Boolean(
    hasActiveUserQueueTask
    || (lastUser && lastUser.ts > (lastAssistant?.ts ?? 0) && (nowMs - lastUser.ts) <= 90_000),
  )
  const secSinceHuman = lastUser ? Math.max(0, (nowMs - lastUser.ts) / 1000) : null
  const secSinceAssistant = lastAssistant ? Math.max(0, (nowMs - lastAssistant.ts) / 1000) : null
  const obsEvidence = extractObservationSalienceEvidence(observation, bodyConn.connected, nowMs)
  const bodyFields = obsEvidence.bodyFields
  const activeEmbodied = gate.inFlightOperationIds.includes('robot-autonomy-executor') || gate.activeExecutionIds.length > 0
  const activeSteerable = gate.steerableExecutionIds.length > 0

  const baseSignals = lastUser ? extractCompactTurnSignals(lastUser.content, 'user') : null
  const latestTurnSignals = baseSignals && recentFailureCount >= 2
    ? {
        ...baseSignals,
        frustrationConfidence: Math.min(1, Math.max(baseSignals.frustrationConfidence, 0.35 + 0.15 * recentFailureCount)),
      }
    : baseSignals

  // Account for active multi-step embodied loops even between individual LLM calls
  const effectiveLlmInFlight = gate.localLlmInFlightCount + (gate.activeExecutionIds.length > 0 && gate.localLlmInFlightCount === 0 ? 1 : 0)

  const tickInput: SalienceTickInput = {
    timestampMs: nowMs,
    timeZone,
    secondsSinceHumanTurn: secSinceHuman,
    secondsSinceAssistantTurn: secSinceAssistant,
    secondsSinceProgress: secSinceAssistant ?? secSinceHuman,
    ...bodyFields,
    latestHumanTurnAtMs: lastUser?.ts ?? null,
    openUserRequest,
    pendingUserTurnAgeSec: openUserRequest && secSinceHuman !== null ? secSinceHuman : 0,
    latestTurnSignals,
    humanTurnNovelty: state.cachedNovelty.humanTurnNovelty,
    innerRuminationScore: state.cachedNovelty.innerRuminationScore
      ?? (username && username !== 'anonymous' ? 0.05 : null),
    consecutiveSameOperation: consecutiveSame,
    innerRunsSinceExternalEvidence: gate.saturatedOperationIds.length,
    localLlmInFlightCount: effectiveLlmInFlight,
    autonomousInFlightCount: gate.autonomousInFlightCount + gate.activeExecutionIds.length,
    lastModelLatencySec,
    activeEmbodiedExecution: activeEmbodied,
    activeExecutionSteerable: activeSteerable,
    curiosityOpenQuestions,
    curiosityMaxOpenQuestions,
    eligibleDesireCount: state.companionCache.eligibleDesireCount,
    secondsSinceExecutorRun: latestByPred(id => id === 'robot-autonomy-executor'),
    secondsSinceReflectionRun: latestByPred(id => INNER_RUMINATION_OPERATIONS.has(id)),
    secondsSinceCuriosityRun: latestByPred(id => id === 'curiosity'),
    sleepWindowEligible: state.companionCache.sleepWindowEligible,
  }

  const dtSeconds = state.lastTickAtMs > 0 ? Math.max(0.05, (nowMs - state.lastTickAtMs) / 1000) : 1.0
  const vector = extractSalienceObservationVector(tickInput, state.prevTickInput, dtSeconds)
  state.prevTickInput = tickInput
  state.lastTickAtMs = nowMs

  const gruModel = getDefaultSalienceGruModel(params.modelDir)
  let policyId = 'governor_v0_heuristic'
  let evalResult: ReturnType<typeof defaultSaliencePolicyEvaluator>

  if (gruModel) {
    if (state.boundModel !== gruModel || !state.gruEvaluator) {
      state.boundModel = gruModel
      state.gruEvaluator = createSalienceGruPolicyEvaluator(gruModel)
    }
    policyId = gruModel.manifest.modelId
    evalResult = state.gruEvaluator({
      vector,
      tickInput,
      candidateOperationIds: candidateIds,
      gatedOperations: gate.gatedOperations,
      activeOperationIds: gate.inFlightOperationIds,
      switchingMargin: params.switchingMargin ?? 12,
    })
  } else {
    evalResult = defaultSaliencePolicyEvaluator({
      vector,
      tickInput,
      candidateOperationIds: candidateIds,
      gatedOperations: gate.gatedOperations,
      activeOperationIds: gate.inFlightOperationIds,
      switchingMargin: params.switchingMargin ?? 12,
    })
  }

  const salience: SalienceGovernorRecommendation = {
    policyId,
    action: evalResult.action,
    continueScore: evalResult.continueScore,
    stayAvailableScore: evalResult.stayAvailableScore,
    selectedOperationId: evalResult.selectedOperationId,
    operationScores: evalResult.operationScores,
    reason: evalResult.reason,
  }
  gate.salience = salience

  const evidenceSummary: SalienceLiveEvidenceSummary = {
    matchedPersonNames: obsEvidence.matchedPersonNames,
    visibleObjectLabels: obsEvidence.visibleObjectLabels,
    topAffordance: obsEvidence.topAffordance,
    unexploredSectors: obsEvidence.unexploredSectors,
    topDesire: state.companionCache.topDesire,
    activeFacet: state.companionCache.activeFacet,
    openUserRequest,
    lastUserMessage: lastUser?.content ?? null,
    secondsStationary: bodyFields.secondsStationary ?? null,
    secondsSinceHumanTurn: secSinceHuman,
    recentFailureCount,
  }

  let semiAccumulation: SemiSalienceAccumulationSnapshot | undefined
  if (params.mode === 'semi') {
    const semiDtSec = state.lastSemiTickAtMs > 0
      ? Math.min(3600, Math.max(0, (nowMs - state.lastSemiTickAtMs) / 1000))
      : 0
    state.lastSemiTickAtMs = nowMs
    const horizonSec = Math.max(1, (params.semiAssessmentMinutes ?? 5) * 60)
    const holdForLiveSpeech = openUserRequest || bodyFields.voiceActive === true
    const nextLevels: Record<string, number> = {}
    const candidatesAtHundred: string[] = []

    for (const opId of candidateIds) {
      const prevLevel = state.semiAccumulatedLevels[opId] ?? 0
      if (opId in gate.gatedOperations) {
        nextLevels[opId] = gate.gatedOperations[opId] === 'in_flight' ? 0 : prevLevel
        continue
      }
      if (holdForLiveSpeech || semiDtSec <= 0) {
        nextLevels[opId] = prevLevel
        continue
      }
      const rawScore = Math.max(0, salience.operationScores[opId] ?? 0)
      const advanced = Math.max(0, Math.min(100, prevLevel + (rawScore / horizonSec) * semiDtSec))
      nextLevels[opId] = advanced
      if (advanced >= 99.95) {
        candidatesAtHundred.push(opId)
      }
    }

    candidatesAtHundred.sort((a, b) => (salience.operationScores[b] ?? 0) - (salience.operationScores[a] ?? 0))
    const winner = candidatesAtHundred[0] ?? null
    const triggeredOperationIds = winner ? [winner] : []
    const levelsBeforeReset: Record<string, number> = {}
    const levelsAfterReset: Record<string, number> = {}

    for (const opId of candidateIds) {
      const val = nextLevels[opId] ?? 0
      if (winner && opId === winner) {
        levelsBeforeReset[opId] = 100
        levelsAfterReset[opId] = 0
        state.semiAccumulatedLevels[opId] = 0
      } else if (winner && candidatesAtHundred.includes(opId)) {
        levelsBeforeReset[opId] = 99
        levelsAfterReset[opId] = 99
        state.semiAccumulatedLevels[opId] = 99
      } else {
        const rounded = Math.round(val)
        levelsBeforeReset[opId] = rounded
        levelsAfterReset[opId] = rounded
        state.semiAccumulatedLevels[opId] = val
      }
    }

    semiAccumulation = {
      levelsBeforeReset,
      levelsAfterReset,
      triggeredOperationIds,
    }
  }

  return {
    gate,
    salience,
    vector,
    evidenceSummary,
    ...(semiAccumulation ? { semiAccumulation } : {}),
  }
}
