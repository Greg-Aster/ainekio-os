import type {
  EnvironmentAction,
  EnvironmentLocomotionGoal,
  EnvironmentLocomotionMeasurement,
} from './types.js'
import { normalizeEnvironmentTargetBox } from './visual-approach.js'
import {
  effectiveForwardClearanceMetres,
  hasFreshDepthSpatial,
  summarizeDepthSpatialClearance,
  summarizeEgocentricRingHazard,
  type DepthSpatialClearance,
  type EgocentricRingMotionMode,
} from './spatial-clearance.js'

/** Parse the goal-bearing action contract without deriving targets or units. */
export function normalizeLocomotionGoal(value: unknown): EnvironmentLocomotionGoal {
  const g = value as any
  const number = (v: unknown) => typeof v === 'number' && Number.isFinite(v)
  const positive = (v: unknown) => number(v) && (v as number) > 0
  if (!g || typeof g !== 'object') throw new Error('Locomotion requires locomotionGoal')
  if (g.kind === 'distance' && ['forward', 'back', 'left', 'right'].includes(g.direction)
    && positive(g.metres) && positive(g.tolerance) && g.tolerance < g.metres) return { kind: g.kind, direction: g.direction, metres: g.metres, tolerance: g.tolerance }
  if (g.kind === 'relativeTurn' && number(g.degrees) && g.degrees !== 0 && positive(g.tolerance) && g.tolerance < Math.abs(g.degrees))
    return { kind: g.kind, degrees: g.degrees, tolerance: g.tolerance }
  if (g.kind === 'visual' && typeof g.target === 'string' && g.target.trim()
    && typeof g.completionCriteria === 'string' && g.completionCriteria.trim())
    return { kind: g.kind, target: g.target, completionCriteria: g.completionCriteria }
  if (g.kind === 'approach' || g.kind === 'follow') {
    const t = g.target, p = g.proximity
    if (!t || typeof t.frameId !== 'string' || !t.frameId || !Number.isFinite(Date.parse(t.frameTimestamp))
      || !p || !positive(p.tolerance)) throw new Error('Locomotion target requires retained frame evidence and proximity')
    const target = { frameId: t.frameId, frameTimestamp: t.frameTimestamp, box: normalizeEnvironmentTargetBox(t.box),
      ...(typeof t.trackId === 'string' ? { trackId: t.trackId } : {}),
      ...(typeof t.queryId === 'string' ? { queryId: t.queryId } : {}),
      ...(t.groundContact ? { groundContact: { x: t.groundContact.x, y: t.groundContact.y } } : {}) }
    if (p.kind === 'metric' && (!positive(p.metres) || !target.groundContact
      || ![target.groundContact.x, target.groundContact.y].every(v => number(v) && v >= 0 && v <= 1)))
      throw new Error('Metric target proximity requires a selected ground contact point')
    if (p.kind !== 'metric' && !(p.kind === 'imageRelative' && positive(p.boxHeight) && p.boxHeight <= 1))
      throw new Error('Invalid locomotion proximity')
    const proximity = p.kind === 'metric' ? { kind: 'metric' as const, metres: p.metres, tolerance: p.tolerance }
      : { kind: 'imageRelative' as const, boxHeight: p.boxHeight, tolerance: p.tolerance }
    if (g.kind === 'follow') {
      if (typeof g.endingCondition !== 'string' || !g.endingCondition.trim()) throw new Error('Follow requires endingCondition')
      return { kind: 'follow', target, proximity, endingCondition: g.endingCondition }
    }
    return { kind: 'approach', target, proximity }
  }
  throw new Error('Invalid locomotionGoal')
}

const MIN_FORWARD_CLEARANCE_METRES = 0.30

export const IMAGE_RELATIVE_COAST_WINDOW_MS = 1_200
export const IMAGE_RELATIVE_SCAN_HALF_WINDOW_MS = 2_600
export const IMAGE_RELATIVE_REACQUIRE_WINDOW_MS = 4_000

export interface ImageRelativeTargetSighting {
  observedAtMs: number
  horizontalOffset: number
  boxHeight: number
}

export class LocomotionStallTracker {
  private readonly motionSamples: Array<{ atMs: number; forward: number; turn: number }> = []
  private readonly displacementSamples: Array<{ atMs: number; metres: number }> = []
  private readonly targetDisplacementSamples: Array<{ atMs: number; metres: number }> = []
  private readonly visionSightings: ImageRelativeTargetSighting[] = []
  private lastDisplacementAtMs: number | null = null
  private lastTargetDisplacementAtMs: number | null = null
  private lastVisualTarget: string | null = null
  private lastVisualTargetAtMs: number | null = null
  private stalledSinceMs: number | null = null

  observeMotion(atMs: number, forward: number, turn: number): void {
    const sample = { atMs, forward, turn }
    this.motionSamples.push(sample)
    const cutoff = atMs - 30_000
    while (this.motionSamples.length > 2 && this.motionSamples[0].atMs < cutoff) this.motionSamples.shift()
  }

  observeDisplacement(atMs: number, metres: number): void {
    this.displacementSamples.push({ atMs, metres })
    const cutoff = atMs - 30_000
    while (this.displacementSamples.length > 2 && this.displacementSamples[0].atMs < cutoff) this.displacementSamples.shift()
  }

  observeTargetDisplacement(atMs: number, metres: number): void {
    this.targetDisplacementSamples.push({ atMs, metres })
    const cutoff = atMs - 30_000
    while (this.targetDisplacementSamples.length > 2 && this.targetDisplacementSamples[0].atMs < cutoff) this.targetDisplacementSamples.shift()
  }

  observeVisualTarget(atMs: number, target: string, offset: number, boxHeight: number): void {
    this.visionSightings.push({ observedAtMs: atMs, horizontalOffset: offset, boxHeight })
    const cutoff = atMs - IMAGE_RELATIVE_REACQUIRE_WINDOW_MS
    while (this.visionSightings.length > 4 && this.visionSightings[0].observedAtMs < cutoff) this.visionSightings.shift()
    if (target !== this.lastVisualTarget) {
      this.lastVisualTarget = target
      this.lastVisualTargetAtMs = atMs
    } else if (this.lastVisualTargetAtMs !== null && this.lastVisualTargetAtMs < atMs - IMAGE_RELATIVE_COAST_WINDOW_MS) {
      this.lastVisualTargetAtMs = null
    }
  }

  evaluate(atMs: number, goal: EnvironmentLocomotionGoal, measurement: EnvironmentLocomotionMeasurement | null): 'stalled' | 'image_relative_coast' | 'image_relative_reacquire' | 'visual_target_recently_lost' | null {
    const window = this.motionSamples.filter(sample => sample.atMs >= atMs - 12_000)
    if (window.length >= 3) {
      const travel = window.reduce((sum, sample) => sum + Math.abs(sample.forward) + Math.abs(sample.turn), 0)
      const span = window.at(-1).atMs - window[0].atMs
      if (travel < 0.025 && span >= 4_000) {
        this.stalledSinceMs ??= window[0].atMs
        if (atMs - this.stalledSinceMs >= 4_000) return 'stalled'
      } else this.stalledSinceMs = null
    }

    const displacementWindow = this.displacementSamples.filter(sample => sample.atMs >= atMs - 12_000)
    const lastDisplacement = displacementWindow.at(-1) ?? null
    this.lastDisplacementAtMs = lastDisplacement?.atMs ?? null
    if (lastDisplacement && atMs - lastDisplacement.atMs >= 4_000
      && displacementWindow.reduce((sum, sample) => sum + Math.abs(sample.metres), 0) < 0.05) return 'stalled'

    const targetWindow = this.targetDisplacementSamples.filter(sample => sample.atMs >= atMs - 12_000)
    const lastTargetDisplacement = targetWindow.at(-1) ?? null
    this.lastTargetDisplacementAtMs = lastTargetDisplacement?.atMs ?? null
    if (goal.kind === 'approach' && goal.proximity.kind === 'metric' && lastTargetDisplacement
      && atMs - lastTargetDisplacement.atMs >= 4_000
      && targetWindow.reduce((sum, sample) => sum + Math.abs(sample.metres), 0) < 0.08) return 'stalled'

    const recentVisual = this.visionSightings.some(sample => sample.observedAtMs >= atMs - IMAGE_RELATIVE_SCAN_HALF_WINDOW_MS)
    const recentVisualTarget = this.lastVisualTargetAtMs !== null && this.lastVisualTargetAtMs >= atMs - IMAGE_RELATIVE_COAST_WINDOW_MS
    if (goal.kind === 'approach' && goal.proximity.kind === 'imageRelative' && recentVisual && recentVisualTarget
      && measurement?.depthSpatial?.fresh === true && measurement.depthSpatial.forwardMetres <= goal.proximity.metres * 0.35) return 'image_relative_coast'

    if (goal.kind === 'approach' && goal.proximity.kind === 'imageRelative' && recentVisual && !recentVisualTarget
      && this.lastVisualTargetAtMs !== null && this.lastVisualTargetAtMs >= atMs - IMAGE_RELATIVE_REACQUIRE_WINDOW_MS) return 'image_relative_reacquire'

    if (goal.kind === 'visual' && this.lastVisualTargetAtMs !== null && this.lastVisualTargetAtMs < atMs - 10_000) return 'visual_target_recently_lost'
    return null
  }
}

export type LocomotionGoalEvaluation = {
  reached: boolean
  reason: string
  forward: number
  turn: number
  progress: {
    metricProximityMetres?: number
    metricProximityToleranceMetres?: number
    metricForwardClearanceMetres?: number
    metricForwardClearanceToleranceMetres?: number
    metricForwardClearanceSource?: 'depth_spatial' | 'egocentric_ring_hazard'
    imageRelativeTarget?: ImageRelativeTargetSighting
    imageRelativeTargetBoxHeight?: number
    imageRelativeTargetHorizontalOffset?: number
    imageRelativeTargetObservedAtMs?: number
    imageRelativeTargetBoxHeightTolerance?: number
    imageRelativeTargetHorizontalOffsetTolerance?: number
    imageRelativeTargetObservedAtMsTolerance?: number
    lastDisplacementAtMs?: number | null
    lastTargetDisplacementAtMs?: number | null
    egocentricRingHazard?: ReturnType<typeof summarizeEgocentricRingHazard>
    depthSpatialClearance?: DepthSpatialClearance
    depthSpatialClearanceForwardMin?: number
    depthSpatialClearanceForwardMax?: number
    depthSpatialClearanceForwardMedian?: number
    depthSpatialClearanceUncertainMin?: number
    depthSpatialClearanceUncertainMax?: number
  }
}

export function trackLocomotionProgress(
  tracker: LocomotionStallTracker,
  goal: EnvironmentLocomotionGoal,
  measurement: EnvironmentLocomotionMeasurement | null,
  atMs = Date.now(),
): 'stalled' | 'image_relative_coast' | 'image_relative_reacquire' | 'visual_target_recently_lost' | null {
  if (measurement?.depthSpatial?.fresh === true) {
    const clearance = summarizeDepthSpatialClearance(measurement.depthSpatial, { forward: 1 })
    const previous = tracker.lastTargetDisplacementAtMs
    if (previous !== null && atMs - previous >= 2_000 && clearance.forwardMetres <= clearance.forwardUncertainMetres + 0.05) {
      tracker.observeTargetDisplacement(atMs, Math.max(0, previous - clearance.forwardMetres))
    }
  }
  return tracker.evaluate(atMs, goal, measurement)
}

export function evaluateLocomotionGoal(
  goal: EnvironmentLocomotionGoal,
  measurement: EnvironmentLocomotionMeasurement | null,
  atMs = Date.now(),
): LocomotionGoalEvaluation {
  const progress: LocomotionGoalEvaluation['progress'] = {}
  const satisfied = (delta: number, tolerance: number) => delta <= tolerance

  if (goal.kind === 'relativeTurn') {
    const delta = Math.abs(measurement?.turnDegrees ?? 0)
    progress.lastDisplacementAtMs = null
    progress.lastTargetDisplacementAtMs = null
    const reached = satisfied(delta, goal.tolerance)
    return { reached, reason: reached ? 'Heading within tolerance' : 'Heading outside tolerance',
      forward: 0, turn: reached ? 0 : Math.sign(goal.degrees), progress }
  }
  if (goal.kind === 'distance') {
    const delta = measurement?.forwardMetres ?? 0
    progress.lastDisplacementAtMs = null
    progress.lastTargetDisplacementAtMs = null
    const reached = satisfied(delta, goal.tolerance)
    return { reached, reason: reached ? 'Distance within tolerance' : 'Distance outside tolerance',
      forward: reached ? 0 : Math.sign(goal.metres), turn: 0, progress }
  }
  if (goal.kind === 'visual') {
    progress.lastDisplacementAtMs = null
    progress.lastTargetDisplacementAtMs = null
    if (!measurement?.visualTargetMatch?.frameId) return { reached: false, reason: 'No visual target confirmed', forward: 0, turn: 0, progress }
    return { reached: true, reason: 'Visual target confirmed', forward: 0, turn: 0, progress }
  }

  if (goal.proximity.kind === 'metric') {
    const delta = measurement?.forwardMetres ?? 0
    const reached = satisfied(delta, goal.proximity.tolerance)
    progress.metricProximityMetres = delta
    progress.metricProximityToleranceMetres = goal.proximity.tolerance
    progress.lastDisplacementAtMs = null
    progress.lastTargetDisplacementAtMs = null
    const forward = reached ? 0 : Math.sign(goal.proximity.metres)
    const turn = 0
    if (!(goal.kind === 'approach' && satisfied) && (forward !== 0 || turn !== 0)) {
      const ringHazard = summarizeEgocentricRingHazard(measurement, { forward, turn })
      if (ringHazard) {
        return {
          reached: false,
          reason: ringHazard.reason,
          forward: 0,
          turn: 0,
          progress: { ...progress, egocentricRingHazard: ringHazard },
        }
      }
    }
    return { reached: goal.kind === 'approach' && satisfied, forward, turn, progress }
  }

  const depth = measurement?.depthSpatial
  const depthSummary = summarizeDepthSpatialClearance(depth, { forward: 1 })
  const depthClearance = hasFreshDepthSpatial(depth) ? depthSummary.forwardMetres : null
  const depthUncertain = hasFreshDepthSpatial(depth) ? depthSummary.forwardUncertainMetres : null
  const depthUncertainMax = depthUncertain === null ? null : depthUncertain + 0.05
  const depthUncertainMin = depthUncertainMax === null ? null : depthUncertainMax - MIN_FORWARD_CLEARANCE_METRES
  const depthUncertainMedian = depthUncertainMin === null || depthUncertainMax === null ? null : (depthUncertainMin + depthUncertainMax) / 2
  const depthUncertainForwardMin = depthUncertainMin === null ? null : depthUncertainMin + MIN_FORWARD_CLEARANCE_METRES
  const depthUncertainForwardMax = depthUncertainMax === null ? null : depthUncertainMax + MIN_FORWARD_CLEARANCE_METRES
  const depthUncertainForwardMedian = depthUncertainForwardMin === null || depthUncertainForwardMax === null ? null : (depthUncertainForwardMin + depthUncertainForwardMax) / 2
  const depthUncertainClearance = depthUncertain === null ? null : depthUncertain + MIN_FORWARD_CLEARANCE_METRES
  const depthUncertainClearanceMedian = depthUncertainForwardMedian === null ? null : depthUncertainForwardMedian + MIN_FORWARD_CLEARANCE_METRES
  const depthUncertainClearanceMin = depthUncertainForwardMin === null ? null : depthUncertainForwardMin + MIN_FORWARD_CLEARANCE_METRES
  const depthUncertainClearanceMax = depthUncertainForwardMax === null ? null : depthUncertainForwardMax + MIN_FORWARD_CLEARANCE_METRES
  const ringHazard = summarizeEgocentricRingHazard(measurement, { forward: 1, turn: 0 })
  const effectiveDepthClearance = effectiveForwardClearanceMetres(depthSummary, ringHazard)
  progress.metricForwardClearanceSource = ringHazard ? 'egocentric_ring_hazard' : depthSummary.forwardMetres !== null ? 'depth_spatial' : undefined
  progress.metricForwardClearanceMetres = effectiveDepthClearance
  progress.metricForwardClearanceToleranceMetres = goal.proximity.tolerance
  progress.depthSpatialClearance = depthSummary
  progress.depthSpatialClearanceForwardMin = depthUncertainMin
  progress.depthSpatialClearanceForwardMax = depthUncertainMax
  progress.depthSpatialClearanceForwardMedian = depthUncertainMedian
  progress.depthSpatialClearanceUncertainMin = depthUncertainClearanceMin
  progress.depthSpatialClearanceUncertainMax = depthUncertainClearanceMax
  const target = measurement?.visualTargetMatch?.frameId ? {
    observedAtMs: measurement.visualTargetMatch.frameTimestampMs,
    horizontalOffset: measurement.visualTargetMatch.horizontalOffset,
    boxHeight: measurement.visualTargetMatch.boxHeight,
  } : null
  progress.imageRelativeTarget = target ?? undefined
  progress.imageRelativeTargetBoxHeight = target?.boxHeight
  progress.imageRelativeTargetHorizontalOffset = target?.horizontalOffset
  progress.imageRelativeTargetObservedAtMs = target?.observedAtMs
  progress.imageRelativeTargetBoxHeightTolerance = goal.proximity.boxHeight
  progress.imageRelativeTargetHorizontalOffsetTolerance = goal.proximity.tolerance
  progress.imageRelativeTargetObservedAtMsTolerance = goal.proximity.tolerance
  progress.lastDisplacementAtMs = null
  progress.lastTargetDisplacementAtMs = null

  if (target && depthClearance !== null && depthClearance <= goal.proximity.metres + goal.proximity.tolerance) {
    return { reached: true, reason: 'Image-relative target reached metric proximity', forward: 0, turn: 0, progress }
  }
  if (ringHazard) {
    return { reached: false, reason: ringHazard.reason, forward: 0, turn: 0, progress: { ...progress, egocentricRingHazard: ringHazard } }
  }
  if (depthClearance !== null && depthClearance <= goal.proximity.metres * 0.35) {
    return { reached: false, reason: 'Image-relative target is too close to approach', forward: 0, turn: 0, progress }
  }
  if (depthUncertainMin !== null && depthUncertainClearanceMin !== null && depthUncertainForwardMin !== null
    && depthUncertainForwardMin <= goal.proximity.metres + goal.proximity.tolerance) {
    return { reached: false, reason: 'Depth spatial clearance is uncertain near target proximity', forward: 0, turn: 0, progress }
  }
  if (depthClearance !== null && depthClearance <= goal.proximity.metres * 0.65) {
    return { reached: false, reason: 'Approach is too close for a clean image-relative sighting', forward: 0, turn: 0, progress }
  }
  if (depthClearance !== null && depthClearance <= goal.proximity.metres + goal.proximity.tolerance) {
    return { reached: true, reason: 'Depth spatial clearance reached target proximity', forward: 0, turn: 0, progress }
  }
  if (ringHazard) {
    return { reached: false, reason: ringHazard.reason, forward: 0, turn: 0, progress }
  }
  if (!target) {
    return { reached: false, reason: 'Image-relative target not visible', forward: 0, turn: 0, progress }
  }
  if (target.boxHeight < goal.proximity.boxHeight * 0.92) {
    return { reached: false, reason: 'Target is too far for an image-relative sighting', forward: 1, turn: 0, progress }
  }
  if (target.boxHeight > goal.proximity.boxHeight * 1.08) {
    return { reached: false, reason: 'Target is too close for an image-relative sighting', forward: -1, turn: 0, progress }
  }
  if (Math.abs(target.horizontalOffset) > goal.proximity.tolerance) {
    return { reached: false, reason: 'Target is outside horizontal tolerance', forward: 0, turn: -Math.sign(target.horizontalOffset), progress }
  }
  return { reached: true, reason: 'Target within image-relative tolerance', forward: 0, turn: 0, progress }
}
