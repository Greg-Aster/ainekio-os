import type { AutonomyMode } from '../queue/types.js'

export type AutonomyTarget =
  | { kind: 'execution'; executionId: string }
  | { kind: 'desire'; desireId: string; operation: 'plan' | 'execute' | 'review' | 'checkin' }

export interface AutonomyMemoryRequest {
  memoryQuery?: string
  memoryOrder?: 'relevance' | 'newest'
  memoryTypes?: string[]
  memoryTimeRange?: { from?: string; before?: string }
  memorySleepCycle?: 'latest'
}

export interface ActivationUpdate {
  operationId: string
  activation: number
  delta?: number
  reason: string
  instruction: string
  target?: AutonomyTarget | null
}

export interface ActivationAssessment {
  executionId: string
  assessedAt: string
  mode: AutonomyMode
  updates: ActivationUpdate[]
  levels: Record<string, ActivationUpdate & { assessedAt: string; mode?: AutonomyMode }>
  selected: ActivationUpdate[]
  assessmentReason?: string
  memoryRequest?: AutonomyMemoryRequest | null
}

/** Apply the Installation Owner's mode rule to the model's ordered updates. */
export function selectActivatedOperations(updates: ActivationUpdate[], mode: AutonomyMode): ActivationUpdate[] {
  if (mode === 'reactive') return []
  if (mode === 'semi') return updates.filter(update => update.activation === 100)
  const highest = updates.filter(update => update.activation > 0).reduce<ActivationUpdate | undefined>((best, update) => (
    !best || update.activation > best.activation ? update : best
  ), undefined)
  return highest ? [highest] : []
}

export interface EnvironmentalConditionSnapshot {
  connected: boolean
  sessionId: string | null
  posture: string | null
  mode: string | null
  outputFault: boolean
  detectedObjects: string[]
  latestEventFeedbackId: string | null
  stationaryMilestone: number
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** Project live Bridge session state into a compact environmental condition snapshot for Semi Auto triggers. */
export function extractEnvironmentalConditionSnapshot(bridgeState: unknown, preferredSessionId?: string): EnvironmentalConditionSnapshot {
  const root = isPlainRecord(bridgeState) ? bridgeState : null
  const sessions = isPlainRecord(root?.sessions) ? root.sessions : null
  const sessionEntries = sessions ? Object.values(sessions).filter(isPlainRecord) : []
  const selected = (preferredSessionId
    ? sessionEntries.find(entry => entry.sessionId === preferredSessionId)
    : undefined)
    ?? sessionEntries.find(entry => entry.status === 'connected')
    ?? sessionEntries[0]
    ?? null
  const connected = selected?.status === 'connected'
  const sessionId = typeof selected?.sessionId === 'string' ? selected.sessionId : null
  const obs = isPlainRecord(selected?.latestObservation) ? selected.latestObservation : null
  const state = isPlainRecord(obs?.state) ? obs.state : null
  const gateway = isPlainRecord(state?.gateway) ? state.gateway : null
  const robots = isPlainRecord(gateway?.robots) ? gateway.robots : null
  const body = isPlainRecord(state?.body) ? state.body : null
  const robot = typeof body?.robotId === 'string' && isPlainRecord(robots?.[body.robotId])
    ? robots[body.robotId] as Record<string, unknown>
    : null
  const robotStatus = isPlainRecord(robot?.status) ? robot.status : null
  const posture = typeof robot?.posture === 'string' ? robot.posture : (typeof obs?.posture === 'string' ? obs.posture : null)
  const mode = typeof robot?.mode === 'string' ? robot.mode : null
  const outputFault = Boolean(robotStatus?.output_fault)

  const objectSet = new Set<string>()
  const spatial = isPlainRecord(state?.spatialCuriosity) ? state.spatialCuriosity : null
  if (Array.isArray(spatial?.sectors)) {
    for (const sector of spatial.sectors) {
      if (isPlainRecord(sector) && Array.isArray(sector.objects)) {
        for (const obj of sector.objects) {
          if (typeof obj === 'string' && obj.trim()) objectSet.add(obj.trim().toLowerCase())
        }
      }
    }
  }
  const perception = isPlainRecord(state?.perception) ? state.perception : null
  for (const list of [perception?.objects, perception?.detections]) {
    if (!Array.isArray(list)) continue
    for (const det of list) {
      if (isPlainRecord(det) && typeof det.label === 'string' && det.label.trim()) {
        objectSet.add(det.label.trim().toLowerCase())
      }
    }
  }
  const stationarySec = typeof spatial?.secondsStationary === 'number' && Number.isFinite(spatial.secondsStationary)
    ? spatial.secondsStationary
    : 0
  const stationaryMilestone = Math.floor(Math.max(0, stationarySec) / 180)

  let latestEventFeedbackId: string | null = null
  if (Array.isArray(obs?.feedback)) {
    for (const fb of obs.feedback) {
      if (!isPlainRecord(fb) || typeof fb.id !== 'string') continue
      const fbType = typeof fb.type === 'string' ? fb.type.toLowerCase() : ''
      const data = isPlainRecord(fb.data) ? fb.data : null
      const cmd = typeof data?.command === 'string' ? data.command.toLowerCase() : ''
      if (['event', 'fault', 'stall', 'wake', 'tipping', 'disturbance', 'utterance', 'speech'].includes(fbType)
        || ['wake', 'stall', 'fault'].includes(cmd)) {
        latestEventFeedbackId = fb.id
      }
    }
  }

  return {
    connected,
    sessionId,
    posture,
    mode,
    outputFault,
    detectedObjects: [...objectSet].sort(),
    latestEventFeedbackId,
    stationaryMilestone,
  }
}

export const SEMI_ENVIRONMENTAL_DEBOUNCE_MS = 20_000

/** Determine whether an environmental transition warrants an immediate Semi Auto assessment. */
export function detectEnvironmentalConditionTrigger(
  previous: EnvironmentalConditionSnapshot | null,
  current: EnvironmentalConditionSnapshot,
  nowMs: number,
  lastAssessedAtMs: number,
  debounceMs = SEMI_ENVIRONMENTAL_DEBOUNCE_MS,
): string | null {
  if (!previous) return null
  if (previous.connected !== current.connected) {
    return current.connected ? 'body_connected' : 'body_disconnected'
  }
  if (nowMs - lastAssessedAtMs < debounceMs) return null
  if (previous.outputFault !== current.outputFault && current.outputFault) {
    return 'body_output_fault'
  }
  if (current.latestEventFeedbackId && current.latestEventFeedbackId !== previous.latestEventFeedbackId) {
    return `body_event:${current.latestEventFeedbackId}`
  }
  const prevObjects = new Set(previous.detectedObjects)
  const newObjects = current.detectedObjects.filter(label => !prevObjects.has(label))
  if (newObjects.length > 0) {
    return `novel_objects:${newObjects.slice(0, 4).join(',')}`
  }
  if (previous.posture !== current.posture && current.posture) {
    return `posture_changed:${current.posture}`
  }
  if (current.stationaryMilestone > previous.stationaryMilestone && current.stationaryMilestone >= 1) {
    return `prolonged_stationary:${current.stationaryMilestone * 180}s`
  }
  return null
}
