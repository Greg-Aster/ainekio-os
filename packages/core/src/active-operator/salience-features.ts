import type { EnvironmentObservation } from '../environment-interface/types.js'
import { isImplausibleCompanionAffordanceLabel } from '../types/environment.js'
import type { CompactTurnSignals } from './salience-novelty.js'

export const SALIENCE_FEATURE_VERSION = 1 as const

export type SalienceFeatureGroup =
  | 'time_circadian'
  | 'human_attention'
  | 'novelty_rumination'
  | 'body_spatial'
  | 'compute_overload'
  | 'operation_readiness'

export interface SalienceFeatureDescriptor {
  index: number
  name: string
  group: SalienceFeatureGroup
  description: string
}

const RAW_SPEC: ReadonlyArray<Omit<SalienceFeatureDescriptor, 'index'>> = [
  // Group 1: Time & Circadian (0..5)
  { name: 'sin_local_hour', group: 'time_circadian', description: 'sin(2π * localHour / 24) in [-1, 1]' },
  { name: 'cos_local_hour', group: 'time_circadian', description: 'cos(2π * localHour / 24) in [-1, 1]' },
  { name: 'dt_log1p', group: 'time_circadian', description: 'log1p(dtSeconds) / log1p(60) clamped to [0, 1]' },
  { name: 'sec_since_human_turn_log', group: 'time_circadian', description: 'log1p(secSinceHumanTurn) / log1p(3600) in [0, 1]' },
  { name: 'sec_since_assistant_turn_log', group: 'time_circadian', description: 'log1p(secSinceAssistantTurn) / log1p(3600) in [0, 1]' },
  { name: 'sec_since_any_progress_log', group: 'time_circadian', description: 'log1p(secSinceProgress) / log1p(3600) in [0, 1]' },

  // Group 2: Human Attention & Interaction (6..13)
  { name: 'person_visible', group: 'human_attention', description: '1 when camera perception currently tracks >= 1 person' },
  { name: 'person_count_norm', group: 'human_attention', description: 'min(personCount, 4) / 4 in [0, 1]' },
  { name: 'named_person_matched', group: 'human_attention', description: '1 when YuNet/SFace matched a known person identity' },
  { name: 'named_person_confidence', group: 'human_attention', description: 'Face-match confidence in [0, 1] when matched' },
  { name: 'person_appeared_pulse', group: 'human_attention', description: '1 on transition from 0 -> >=1 visible persons' },
  { name: 'voice_active', group: 'human_attention', description: '1 when microphone VAD / speech input is active' },
  { name: 'human_turn_new_pulse', group: 'human_attention', description: '1 when a new human utterance arrived since previous tick' },
  { name: 'open_user_request_flag', group: 'human_attention', description: '1 when latest human request has no subsequent assistant reply yet' },

  // Group 3: Conversation Cues & Novelty / Rumination (14..21)
  { name: 'human_turn_novelty', group: 'novelty_rumination', description: '1 - maxSimilarity of latest human turn vs rolling window in [0, 1]' },
  { name: 'inner_rumination_score', group: 'novelty_rumination', description: 'maxSimilarity of latest inner reflection/thought vs rolling window in [0, 1]' },
  { name: 'consecutive_same_op_norm', group: 'novelty_rumination', description: 'min(consecutiveSameOperation, 5) / 5 in [0, 1]' },
  { name: 'inner_runs_since_external_norm', group: 'novelty_rumination', description: 'min(innerRunsSinceExternalEvidence, 4) / 4 in [0, 1]' },
  { name: 'speaker_wish_confidence', group: 'novelty_rumination', description: 'Attributed first-person speaker wish confidence in [0, 1]' },
  { name: 'request_confidence', group: 'novelty_rumination', description: 'Latest human turn request confidence in [0, 1]' },
  { name: 'correction_or_cancel_confidence', group: 'novelty_rumination', description: 'Latest human correction/negation confidence in [0, 1]' },
  { name: 'frustration_confidence', group: 'novelty_rumination', description: 'Latest human expressed frustration signal in [0, 1]' },

  // Group 4: Body, Pose, & Spatial Curiosity (22..31)
  { name: 'body_connected', group: 'body_spatial', description: '1 when selected robot body is online and authenticated' },
  { name: 'body_moving', group: 'body_spatial', description: '1 when locomotion or active motion is currently moving the body' },
  { name: 'body_tipped', group: 'body_spatial', description: '1 when body IMU reports tipped state' },
  { name: 'servo_fault_or_stall', group: 'body_spatial', description: '1 when servo stall or output_fault is active' },
  { name: 'battery_voltage_norm', group: 'body_spatial', description: '(vbat - 6.0) / 2.4 in [0, 1], valid ONLY when power_monitor_ready is true' },
  { name: 'imu_angular_rate_norm', group: 'body_spatial', description: 'min(rotationDps, 360) / 360 in [0, 1]' },
  { name: 'depth_clearance_m_norm', group: 'body_spatial', description: 'min(depthClearanceMeters, 3.0) / 3.0 in [0, 1], valid ONLY when depth is fresh' },
  { name: 'sec_stationary_log', group: 'body_spatial', description: 'log1p(secondsStationary) / log1p(1800) in [0, 1]' },
  { name: 'unexplored_sector_ratio', group: 'body_spatial', description: 'Fraction of spatialCuriosity sectors unvisited/stale in [0, 1]' },
  { name: 'top_sector_priority', group: 'body_spatial', description: 'Highest spatialCuriosity sector priority in [0, 1]' },

  // Group 5: Compute, Queue, & Overload (32..37)
  { name: 'local_llm_in_flight_norm', group: 'compute_overload', description: 'min(localLlmInFlightCount, 4) / 4 in [0, 1]' },
  { name: 'autonomy_in_flight_norm', group: 'compute_overload', description: 'min(autonomousInFlightCount, 4) / 4 in [0, 1]' },
  { name: 'pending_user_turn_age_log', group: 'compute_overload', description: 'log1p(pendingUserTurnAgeSec) / log1p(120) in [0, 1]' },
  { name: 'last_model_latency_norm', group: 'compute_overload', description: 'min(lastModelLatencySec, 30) / 30 in [0, 1]' },
  { name: 'active_embodied_execution', group: 'compute_overload', description: '1 when an embodied Environment Mode execution is running/waiting' },
  { name: 'active_execution_steerable', group: 'compute_overload', description: '1 when an active embodied execution accepts live steering' },

  // Group 6: Operation Readiness & Recency (38..43)
  { name: 'curiosity_capacity_ratio', group: 'operation_readiness', description: '(maxOpen - openQuestions) / maxOpen in [0, 1]' },
  { name: 'eligible_desires_norm', group: 'operation_readiness', description: 'min(eligibleDesireCount, 5) / 5 in [0, 1]' },
  { name: 'sec_since_executor_log', group: 'operation_readiness', description: 'log1p(secSinceExecutorRun) / log1p(3600) in [0, 1]' },
  { name: 'sec_since_reflection_log', group: 'operation_readiness', description: 'log1p(secSinceReflectionOrThought) / log1p(3600) in [0, 1]' },
  { name: 'sec_since_curiosity_log', group: 'operation_readiness', description: 'log1p(secSinceCuriosityRun) / log1p(3600) in [0, 1]' },
  { name: 'sleep_window_eligible', group: 'operation_readiness', description: '1 when local clock is within sleep window and sleep is not active' },
]

export const SALIENCE_FEATURE_SPEC_V1: readonly SalienceFeatureDescriptor[] = RAW_SPEC.map((entry, index) => ({
  index,
  ...entry,
}))

export const SALIENCE_FEATURE_COUNT = SALIENCE_FEATURE_SPEC_V1.length

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, value))
}

function logNorm(seconds: number | null | undefined, horizonSeconds: number): { value: number; valid: boolean } {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) {
    return { value: 0, valid: false }
  }
  return {
    value: clamp01(Math.log1p(seconds) / Math.log1p(horizonSeconds)),
    valid: true,
  }
}

export interface SalienceTickInput {
  timestampMs: number
  timeZone?: string
  // Timing
  secondsSinceHumanTurn?: number | null
  secondsSinceAssistantTurn?: number | null
  secondsSinceProgress?: number | null
  // Human & Speech
  personCount?: number | null
  namedPersonMatched?: boolean | null
  namedPersonConfidence?: number | null
  voiceActive?: boolean | null
  latestHumanTurnAtMs?: number | null
  openUserRequest?: boolean
  pendingUserTurnAgeSec?: number | null
  latestTurnSignals?: CompactTurnSignals | null
  // Novelty & Rumination
  humanTurnNovelty?: number | null
  innerRuminationScore?: number | null
  consecutiveSameOperation?: number
  innerRunsSinceExternalEvidence?: number
  // Body & Spatial (`null`/`undefined` = connectivity unknown -> validMask=0; `false` = verified disconnected)
  bodyConnected?: boolean | null
  bodyMoving?: boolean | null
  bodyTipped?: boolean | null
  servoFaultOrStall?: boolean | null
  powerMonitorReady?: boolean
  batteryVoltage?: number | null
  imuRotationDps?: number | null
  depthClearanceMeters?: number | null
  secondsStationary?: number | null
  unexploredSectorRatio?: number | null
  topSectorPriority?: number | null
  // Compute & Queue
  localLlmInFlightCount?: number
  autonomousInFlightCount?: number
  lastModelLatencySec?: number | null
  activeEmbodiedExecution?: boolean
  activeExecutionSteerable?: boolean
  // Operation Readiness
  curiosityOpenQuestions?: number | null
  curiosityMaxOpenQuestions?: number | null
  eligibleDesireCount?: number | null
  secondsSinceExecutorRun?: number | null
  secondsSinceReflectionRun?: number | null
  secondsSinceCuriosityRun?: number | null
  sleepWindowEligible?: boolean | null
}

export interface SalienceObservationVector {
  version: typeof SALIENCE_FEATURE_VERSION
  timestampMs: number
  dtSeconds: number
  features: Float32Array
  validMask: Uint8Array
  named: Record<string, { value: number; valid: boolean }>
}

function resolveLocalFractionalHour(timestampMs: number, timeZone?: string): number {
  const date = new Date(timestampMs)
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timeZone || 'UTC',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(date)
    const hour = Number(parts.find(p => p.type === 'hour')?.value ?? 0)
    const minute = Number(parts.find(p => p.type === 'minute')?.value ?? 0)
    const second = Number(parts.find(p => p.type === 'second')?.value ?? 0)
    return hour + minute / 60 + second / 3600
  } catch {
    return date.getUTCHours() + date.getUTCMinutes() / 60 + date.getUTCSeconds() / 3600
  }
}

export function extractSalienceObservationVector(
  input: SalienceTickInput,
  previous?: SalienceTickInput | null,
  dtSeconds = 1.0,
): SalienceObservationVector {
  const features = new Float32Array(SALIENCE_FEATURE_COUNT)
  const validMask = new Uint8Array(SALIENCE_FEATURE_COUNT)
  const named: Record<string, { value: number; valid: boolean }> = {}

  const set = (index: number, value: number, valid: boolean) => {
    const safeVal = valid && Number.isFinite(value) ? value : 0
    features[index] = safeVal
    validMask[index] = valid ? 1 : 0
    named[SALIENCE_FEATURE_SPEC_V1[index].name] = { value: safeVal, valid }
  }

  // Group 1: Time & Circadian
  const fracHour = resolveLocalFractionalHour(input.timestampMs, input.timeZone)
  const rad = (2 * Math.PI * fracHour) / 24
  set(0, Math.sin(rad), true)
  set(1, Math.cos(rad), true)
  const safeDt = Number.isFinite(dtSeconds) && dtSeconds >= 0 ? dtSeconds : 0
  set(2, clamp01(Math.log1p(safeDt) / Math.log1p(60)), true)

  const hTurn = logNorm(input.secondsSinceHumanTurn, 3600)
  set(3, hTurn.value, hTurn.valid)
  const aTurn = logNorm(input.secondsSinceAssistantTurn, 3600)
  set(4, aTurn.value, aTurn.valid)
  const prog = logNorm(input.secondsSinceProgress, 3600)
  set(5, prog.value, prog.valid)

  // Group 2: Human Attention & Interaction
  const hasPersonObs = typeof input.personCount === 'number' && Number.isFinite(input.personCount)
  const personCount = hasPersonObs ? Math.max(0, input.personCount!) : 0
  set(6, personCount > 0 ? 1 : 0, hasPersonObs)
  set(7, clamp01(personCount / 4), hasPersonObs)

  const hasNamed = typeof input.namedPersonMatched === 'boolean'
  set(8, input.namedPersonMatched ? 1 : 0, hasNamed)
  const hasNamedConf = typeof input.namedPersonConfidence === 'number' && Number.isFinite(input.namedPersonConfidence)
  set(9, hasNamedConf ? clamp01(input.namedPersonConfidence!) : 0, hasNamedConf)

  const prevPersonCount = typeof previous?.personCount === 'number' ? previous.personCount : null
  const appearedPulse = hasPersonObs && prevPersonCount !== null ? (prevPersonCount === 0 && personCount > 0 ? 1 : 0) : 0
  set(10, appearedPulse, hasPersonObs && prevPersonCount !== null)

  const hasVoice = typeof input.voiceActive === 'boolean'
  set(11, input.voiceActive ? 1 : 0, hasVoice)

  const newHumanTurn = typeof input.latestHumanTurnAtMs === 'number'
    && Number.isFinite(input.latestHumanTurnAtMs)
    && (previous ? input.latestHumanTurnAtMs > (previous.latestHumanTurnAtMs ?? 0) : false)
  set(12, newHumanTurn ? 1 : 0, true)
  set(13, input.openUserRequest ? 1 : 0, true)

  // Group 3: Conversation Cues & Novelty / Rumination
  const hasNovelty = typeof input.humanTurnNovelty === 'number' && Number.isFinite(input.humanTurnNovelty)
  set(14, hasNovelty ? clamp01(input.humanTurnNovelty!) : 0, hasNovelty)
  const hasRumination = typeof input.innerRuminationScore === 'number' && Number.isFinite(input.innerRuminationScore)
  set(15, hasRumination ? clamp01(input.innerRuminationScore!) : 0, hasRumination)

  set(16, clamp01((input.consecutiveSameOperation ?? 0) / 5), true)
  set(17, clamp01((input.innerRunsSinceExternalEvidence ?? 0) / 4), true)

  const cues = input.latestTurnSignals
  const cueAgeSec = typeof input.secondsSinceHumanTurn === 'number'
    && Number.isFinite(input.secondsSinceHumanTurn)
    && input.secondsSinceHumanTurn >= 0
    ? input.secondsSinceHumanTurn
    : 0
  // Already-answered requests decay rapidly so historical imperative turns do not trigger on cold start,
  // while speaker wishes persist across the settle window before fading gradually.
  const wishDecay = Math.exp(-Math.max(0, cueAgeSec - 45) / 180)
  const reqDecay = input.openUserRequest ? 1.0 : Math.exp(-cueAgeSec / 10)
  const cancelDecay = Math.exp(-cueAgeSec / 90)
  const frustDecay = Math.exp(-cueAgeSec / 120)

  set(18, cues ? clamp01(cues.speakerWishConfidence * wishDecay) : 0, Boolean(cues))
  set(19, cues ? clamp01(cues.requestConfidence * reqDecay) : 0, Boolean(cues))
  set(20, cues ? clamp01(cues.correctionOrCancelConfidence * cancelDecay) : 0, Boolean(cues))
  set(21, cues ? clamp01(cues.frustrationConfidence * frustDecay) : 0, Boolean(cues))

  // Group 4: Body, Pose, & Spatial Curiosity
  const hasConnEvidence = typeof input.bodyConnected === 'boolean'
  const connected = input.bodyConnected === true
  set(22, connected ? 1 : 0, hasConnEvidence)
  set(23, input.bodyMoving ? 1 : 0, connected && typeof input.bodyMoving === 'boolean')
  set(24, input.bodyTipped ? 1 : 0, connected && typeof input.bodyTipped === 'boolean')
  set(25, input.servoFaultOrStall ? 1 : 0, connected && typeof input.servoFaultOrStall === 'boolean')

  const batteryValid = connected
    && input.powerMonitorReady === true
    && typeof input.batteryVoltage === 'number'
    && Number.isFinite(input.batteryVoltage)
    && input.batteryVoltage > 0
  set(26, batteryValid ? clamp01((input.batteryVoltage! - 6.0) / 2.4) : 0, batteryValid)

  const imuValid = connected && typeof input.imuRotationDps === 'number' && Number.isFinite(input.imuRotationDps)
  set(27, imuValid ? clamp01(Math.abs(input.imuRotationDps!) / 360) : 0, imuValid)

  const depthValid = connected && typeof input.depthClearanceMeters === 'number' && Number.isFinite(input.depthClearanceMeters) && input.depthClearanceMeters >= 0
  set(28, depthValid ? clamp01(input.depthClearanceMeters! / 3.0) : 0, depthValid)

  const stat = logNorm(connected ? input.secondsStationary : null, 1800)
  set(29, stat.value, stat.valid)

  const unexpValid = connected && typeof input.unexploredSectorRatio === 'number' && Number.isFinite(input.unexploredSectorRatio)
  set(30, unexpValid ? clamp01(input.unexploredSectorRatio!) : 0, unexpValid)

  const topPriValid = connected && typeof input.topSectorPriority === 'number' && Number.isFinite(input.topSectorPriority)
  set(31, topPriValid ? clamp01(input.topSectorPriority!) : 0, topPriValid)

  // Group 5: Compute, Queue, & Overload
  set(32, clamp01((input.localLlmInFlightCount ?? 0) / 4), true)
  set(33, clamp01((input.autonomousInFlightCount ?? 0) / 4), true)
  const pendingAge = logNorm(input.pendingUserTurnAgeSec ?? 0, 120)
  set(34, pendingAge.value, input.openUserRequest ? pendingAge.valid : true)
  const latValid = typeof input.lastModelLatencySec === 'number' && Number.isFinite(input.lastModelLatencySec) && input.lastModelLatencySec >= 0
  set(35, latValid ? clamp01(input.lastModelLatencySec! / 30) : 0, latValid)
  set(36, input.activeEmbodiedExecution ? 1 : 0, true)
  set(37, input.activeExecutionSteerable ? 1 : 0, true)

  // Group 6: Operation Readiness & Recency
  const curCapValid = typeof input.curiosityOpenQuestions === 'number'
    && typeof input.curiosityMaxOpenQuestions === 'number'
    && input.curiosityMaxOpenQuestions > 0
  set(
    38,
    curCapValid
      ? clamp01((input.curiosityMaxOpenQuestions! - input.curiosityOpenQuestions!) / input.curiosityMaxOpenQuestions!)
      : 0,
    curCapValid,
  )
  const desValid = typeof input.eligibleDesireCount === 'number' && Number.isFinite(input.eligibleDesireCount)
  set(39, desValid ? clamp01(input.eligibleDesireCount! / 5) : 0, desValid)

  const execRec = logNorm(input.secondsSinceExecutorRun, 3600)
  set(40, execRec.value, execRec.valid)
  const reflRec = logNorm(input.secondsSinceReflectionRun, 3600)
  set(41, reflRec.value, reflRec.valid)
  const curRec = logNorm(input.secondsSinceCuriosityRun, 3600)
  set(42, curRec.value, curRec.valid)
  set(43, input.sleepWindowEligible ? 1 : 0, typeof input.sleepWindowEligible === 'boolean')

  return {
    version: SALIENCE_FEATURE_VERSION,
    timestampMs: input.timestampMs,
    dtSeconds: safeDt,
    features,
    validMask,
    named,
  }
}

export interface SalienceAffordanceSummary {
  id: string
  kind: string
  target: string
  sector: number | null
  bearingDeg: number | null
  rangeMeters: number | null
  noveltyScore: number
}

export interface SalienceObservationEvidence {
  bodyFields: Partial<SalienceTickInput>
  matchedPersonNames: string[]
  visibleObjectLabels: string[]
  topAffordance: SalienceAffordanceSummary | null
  unexploredSectors: number[]
}

function asObj(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null
}

function finiteNum(val: unknown): number | null {
  return typeof val === 'number' && Number.isFinite(val) ? val : null
}

export function extractObservationSalienceEvidence(
  observation: EnvironmentObservation | null | undefined,
  bodyConnected: boolean | null | undefined,
  referenceTimeMs?: number,
): SalienceObservationEvidence {
  if (bodyConnected !== true || !observation?.state) {
    return {
      bodyFields: { bodyConnected: typeof bodyConnected === 'boolean' ? bodyConnected : null },
      matchedPersonNames: [],
      visibleObjectLabels: [],
      topAffordance: null,
      unexploredSectors: [],
    }
  }
  const st = observation.state as Record<string, unknown>
  const power = asObj(st.power)
  const imu = asObj(st.imu)
  const perception = asObj(st.perception)
  const gateway = asObj(st.gateway)
  const bodyInfo = asObj(st.body)
  const robotsMap = asObj(gateway?.robots)
  const robotId = typeof bodyInfo?.robotId === 'string' ? bodyInfo.robotId : null
  const selectedRobot = asObj(gateway?.selectedRobot) ?? (robotId ? asObj(robotsMap?.[robotId]) : null)
  const robotStatus = asObj(selectedRobot?.status)
  const robotImu = asObj(robotStatus?.imu)
  const robotBalance = asObj(robotStatus?.balance)
  const locoMeas = asObj(st.locomotionMeasurement)
  const locoTarget = asObj(locoMeas?.target)
  const spatial = observation.state.spatialCuriosity
  const spatialRec = asObj(spatial)

  // 1. Spatial curiosity sectors + affordances
  let unexploredSectorRatio: number | null = null
  let topSectorPriority: number | null = null
  const unexploredSectors: number[] = []
  let currentSectorClearance: number | null = null

  if (spatial && Array.isArray(spatial.sectors) && spatial.sectors.length > 0) {
    let staleCount = 0
    let bestPri = 0
    for (const sec of spatial.sectors) {
      if (typeof spatial.currentSector === 'number' && sec.sector === spatial.currentSector) {
        if (typeof sec.freeFloorMeters === 'number' && Number.isFinite(sec.freeFloorMeters) && sec.freeFloorMeters >= 0) {
          currentSectorClearance = sec.freeFloorMeters
        }
      }
      const stale = sec.lastSeenSecAgo === null || sec.lastSeenSecAgo > 180
      if (stale) {
        staleCount += 1
        unexploredSectors.push(sec.sector)
      }
      const ageScore = sec.lastSeenSecAgo === null ? 0.9 : Math.min(1, Math.max(0, sec.lastSeenSecAgo / 300))
      const clearFactor = typeof sec.freeFloorMeters === 'number' && sec.freeFloorMeters < 0.35 ? 0.25 : 1.0
      const pri = ageScore * clearFactor
      if (pri > bestPri) bestPri = pri
    }
    unexploredSectorRatio = staleCount / spatial.sectors.length
    topSectorPriority = bestPri
  }

  let topAffordance: SalienceAffordanceSummary | null = null
  const hasSectorTable = Boolean(spatial && Array.isArray(spatial.sectors) && spatial.sectors.length > 0)
  const rawAffordances = Array.isArray(spatialRec?.affordances) ? spatialRec!.affordances : []
  for (const rawAff of rawAffordances) {
    const aff = asObj(rawAff)
    if (!aff || aff.inspected === true) continue
    if (isImplausibleCompanionAffordanceLabel(aff.target) || isImplausibleCompanionAffordanceLabel(aff.label)) continue
    const affSector = finiteNum(aff.sector)
    if (aff.kind === 'explore_sector' && hasSectorTable && affSector !== null && !unexploredSectors.includes(affSector)) {
      continue
    }
    const novelty = finiteNum(aff.noveltyScore) ?? 0
    if (topSectorPriority === null || novelty > topSectorPriority) {
      topSectorPriority = clamp01(novelty)
    }
    if (!topAffordance || novelty > topAffordance.noveltyScore) {
      topAffordance = {
        id: typeof aff.id === 'string' ? aff.id : 'affordance',
        kind: typeof aff.kind === 'string' ? aff.kind : 'inspect_object',
        target: typeof aff.target === 'string' ? aff.target : 'object',
        sector: affSector,
        bearingDeg: finiteNum(aff.bearingDeg),
        rangeMeters: finiteNum(aff.rangeMeters),
        noveltyScore: clamp01(novelty),
      }
    }
  }

  // 2. Camera perception (`perception.objects[]` with `rtdetrv2+sface` identity, plus direct fixture fallback)
  let personCount: number | null = finiteNum(perception?.personCount)
  let namedPersonMatched: boolean | null = typeof perception?.namedPersonMatched === 'boolean'
    ? perception.namedPersonMatched
    : null
  let namedPersonConfidence: number | null = finiteNum(perception?.namedPersonConfidence)
  const matchedPersonNames: string[] = []
  const visibleObjectLabels: string[] = []

  if (perception && Array.isArray(perception.objects)) {
    const obsMs = Date.parse(observation.timestamp || '')
    const refMs = referenceTimeMs ?? (Number.isFinite(obsMs) ? obsMs : Date.now())
    const expiresMs = typeof perception.expiresAt === 'string' ? Date.parse(perception.expiresAt) : NaN
    // Allow a 15s live tick grace window while rejecting multi-minute stale perception snapshots
    const perceptionFresh = !Number.isFinite(expiresMs) || expiresMs >= refMs - 15_000
    if (perceptionFresh) {
      let count = 0
      let matchedAny = false
      let bestSim: number | null = null
      for (const rawObj of perception.objects) {
        const obj = asObj(rawObj)
        if (!obj) continue
        const label = typeof obj.label === 'string' ? obj.label.trim() : ''
        if (label && label.toLowerCase() !== 'person' && !isImplausibleCompanionAffordanceLabel(label) && !visibleObjectLabels.includes(label)) {
          visibleObjectLabels.push(label)
        }
        if (label.toLowerCase() === 'person') {
          count += 1
          const ident = asObj(obj.identity)
          if (ident) {
            if (ident.state === 'face_match') {
              matchedAny = true
              const sim = clamp01(finiteNum(ident.similarity) ?? 0.85)
              if (bestSim === null || sim > bestSim) bestSim = sim
              if (typeof ident.name === 'string' && ident.name.trim() && !matchedPersonNames.includes(ident.name.trim())) {
                matchedPersonNames.push(ident.name.trim())
              }
            } else if (ident.state === 'tracked') {
              matchedAny = true
              const ageMs = Math.max(0, finiteNum(ident.faceAgeMs) ?? 1000)
              const trackConf = clamp01(Math.max(0.55, 0.9 - ageMs / 10_000))
              if (bestSim === null || trackConf > bestSim) bestSim = trackConf
              if (typeof ident.name === 'string' && ident.name.trim() && !matchedPersonNames.includes(ident.name.trim())) {
                matchedPersonNames.push(ident.name.trim())
              }
            }
          }
        }
      }
      if (personCount === null) personCount = count
      if (namedPersonMatched === null && count > 0) namedPersonMatched = matchedAny
      if (namedPersonConfidence === null && matchedAny && bestSim !== null) namedPersonConfidence = bestSim
    }
  }

  // 3. Power, movement, IMU, and depth clearance across direct & gateway paths
  const powerMonitorReady = Boolean(
    st.powerMonitorReady ?? power?.power_monitor_ready ?? robotStatus?.power_monitor_ready,
  )
  const rawVbat = finiteNum(st.batteryVoltage)
    ?? finiteNum(power?.vbat)
    ?? finiteNum(robotStatus?.vbat)

  const bodyMoving: boolean | null = typeof st.moving === 'boolean'
    ? st.moving
    : typeof locoMeas?.moving === 'boolean'
      ? locoMeas.moving
      : st.activeMotion !== undefined
        ? Boolean(st.activeMotion)
        : selectedRobot
          ? Boolean(
              selectedRobot.active_walk
              || selectedRobot.active_motion
              || selectedRobot.mode === 'walking'
              || selectedRobot.mode === 'moving',
            )
          : null

  const bodyTipped: boolean | null = typeof st.tipped === 'boolean'
    ? st.tipped
    : typeof imu?.tipped === 'boolean'
      ? imu.tipped
      : typeof robotBalance?.tipped === 'boolean'
        ? robotBalance.tipped
        : typeof robotStatus?.state === 'string'
          ? (robotStatus.state === 'tipped' || robotStatus.state === 'fallen')
          : null

  let imuRotationDps: number | null = finiteNum(imu?.rotationDps) ?? finiteNum(robotImu?.rotation_dps) ?? finiteNum(robotImu?.gyro_dps)
  if (imuRotationDps === null && robotImu) {
    const gx = finiteNum(robotImu.gx ?? robotImu.gyro_x)
    const gy = finiteNum(robotImu.gy ?? robotImu.gyro_y)
    const gz = finiteNum(robotImu.gz ?? robotImu.gyro_z)
    if (gx !== null && gy !== null && gz !== null) {
      imuRotationDps = Math.hypot(gx, gy, gz)
    }
  }

  const depthClearanceMeters: number | null = finiteNum(st.depthClearanceMeters)
    ?? currentSectorClearance
    ?? finiteNum(locoTarget?.rangeMetres)

  return {
    bodyFields: {
      bodyConnected: true,
      bodyMoving,
      bodyTipped,
      servoFaultOrStall: Boolean(st.servoFault || st.outputFault || st.stalled || robotStatus?.output_fault),
      powerMonitorReady,
      batteryVoltage: rawVbat,
      imuRotationDps,
      depthClearanceMeters,
      secondsStationary: finiteNum(spatial?.secondsStationary),
      unexploredSectorRatio,
      topSectorPriority,
      personCount,
      namedPersonMatched,
      namedPersonConfidence,
      voiceActive: typeof st.voiceActive === 'boolean' ? st.voiceActive : null,
    },
    matchedPersonNames,
    visibleObjectLabels,
    topAffordance,
    unexploredSectors,
  }
}

/**
 * Shared projection from an `EnvironmentObservation` into normalized `SalienceTickInput`
 * body/perception/spatial fields so live Governor ticks and historical checkpoint replays
 * compute identical feature values and validity masks.
 */
export function projectObservationToSalienceBodyFields(
  observation: EnvironmentObservation | null | undefined,
  bodyConnected: boolean | null | undefined,
  referenceTimeMs?: number,
): Partial<SalienceTickInput> {
  return extractObservationSalienceEvidence(observation, bodyConnected, referenceTimeMs).bodyFields
}
