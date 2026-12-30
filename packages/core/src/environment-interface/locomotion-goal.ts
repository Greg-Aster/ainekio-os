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
const MAX_STRAIGHT_WALK_YAW_DEFLECTION_DEG = 40
const MAX_PROGRESS_RESET_YAW_TWIST_DEG = 20

function wrapSignedAngleDeg(degrees: number): number {
  const wrapped = ((((degrees % 360) + 540) % 360) - 180)
  return wrapped === -180 ? 180 : wrapped
}

export const IMAGE_RELATIVE_COAST_WINDOW_MS = 1_200
export const IMAGE_RELATIVE_SCAN_HALF_WINDOW_MS = 2_600
export const IMAGE_RELATIVE_REACQUIRE_WINDOW_MS = 4_000

export interface ImageRelativeTargetSighting {
  observedAtMs: number
  horizontalOffset: number
  boxHeight: number
}

export interface LocomotionStallTracker {
  bestRemaining: number
  lastSampleKey: string
  stalledSamples: number
  startedAtMs: number
  initialHeadingDeg?: number
  initialXMetres?: number
  initialYMetres?: number
  initialPosReferenceId?: string
  initialYawDeg?: number
  initialYawReferenceId?: string
}

export function trackLocomotionProgress(
  goal: EnvironmentLocomotionGoal,
  progress: Record<string, unknown>,
  measurement: EnvironmentLocomotionMeasurement,
  previous: LocomotionStallTracker | undefined,
  nowMs = Date.now(),
  initial?: EnvironmentLocomotionMeasurement,
  gait?: EnvironmentAction['gait'],
  actuationStartedAtMs?: number,
): { tracker?: LocomotionStallTracker; stalledReason?: string } {
  let remaining: number
  let epsilon: number
  let source: Record<string, any> | undefined
  const pos = measurement.position as Record<string, any> | undefined
  const yaw = measurement.yaw as Record<string, any> | undefined
  const initPos = initial?.position as Record<string, any> | undefined
  const initYaw = initial?.yaw as Record<string, any> | undefined

  const baseHeadingDeg = typeof previous?.initialHeadingDeg === 'number'
    ? previous.initialHeadingDeg
    : typeof initPos?.headingDegrees === 'number' && Number.isFinite(initPos.headingDegrees)
      ? initPos.headingDegrees
      : typeof pos?.headingDegrees === 'number' && Number.isFinite(pos.headingDegrees)
        ? pos.headingDegrees
        : undefined
  const basePosRef = previous?.initialPosReferenceId
    ?? (typeof initPos?.referenceId === 'string' ? initPos.referenceId : undefined)
    ?? (typeof pos?.referenceId === 'string' ? pos.referenceId : undefined)
  const baseX = typeof previous?.initialXMetres === 'number'
    ? previous.initialXMetres
    : typeof initPos?.xMetres === 'number' && Number.isFinite(initPos.xMetres)
      ? initPos.xMetres
      : typeof pos?.xMetres === 'number' && Number.isFinite(pos.xMetres)
        ? pos.xMetres
        : undefined
  const baseY = typeof previous?.initialYMetres === 'number'
    ? previous.initialYMetres
    : typeof initPos?.yMetres === 'number' && Number.isFinite(initPos.yMetres)
      ? initPos.yMetres
      : typeof pos?.yMetres === 'number' && Number.isFinite(pos.yMetres)
        ? pos.yMetres
        : undefined
  const baseYawDeg = typeof previous?.initialYawDeg === 'number'
    ? previous.initialYawDeg
    : initYaw?.available !== false && typeof initYaw?.degrees === 'number' && Number.isFinite(initYaw.degrees)
      ? initYaw.degrees
      : yaw?.available !== false && typeof yaw?.degrees === 'number' && Number.isFinite(yaw.degrees)
        ? yaw.degrees
        : undefined
  const baseYawRef = previous?.initialYawReferenceId
    ?? (typeof initYaw?.referenceId === 'string' ? initYaw.referenceId : undefined)
    ?? (typeof yaw?.referenceId === 'string' ? yaw.referenceId : undefined)

  let yawDeflectionDeg: number | null = null
  if (goal.kind === 'distance') {
    const dirOffset = ({ forward: 0, back: 180, left: 90, right: -90 } as const)[goal.direction]
    if (
      typeof baseHeadingDeg === 'number'
      && typeof baseX === 'number'
      && typeof baseY === 'number'
      && pos?.available !== false
      && typeof pos?.xMetres === 'number' && Number.isFinite(pos.xMetres)
      && typeof pos?.yMetres === 'number' && Number.isFinite(pos.yMetres)
      && (!basePosRef || !pos.referenceId || pos.referenceId === basePosRef)
    ) {
      const cmdAngle = (baseHeadingDeg + dirOffset) * Math.PI / 180
      const alongCommanded = (pos.xMetres - baseX) * Math.cos(cmdAngle) + (pos.yMetres - baseY) * Math.sin(cmdAngle)
      remaining = Math.max(0, goal.metres - alongCommanded)
    } else {
      remaining = Number(progress.remainingMetres)
    }
    if (gait !== 'crab' && (goal.direction === 'forward' || goal.direction === 'back')) {
      const imuDelta = typeof baseYawDeg === 'number'
        && yaw?.available !== false
        && typeof yaw?.degrees === 'number' && Number.isFinite(yaw.degrees)
        && (!baseYawRef || !yaw.referenceId || yaw.referenceId === baseYawRef)
        ? wrapSignedAngleDeg(yaw.degrees - baseYawDeg)
        : null
      const odomDelta = typeof baseHeadingDeg === 'number'
        && pos?.available !== false
        && typeof pos?.headingDegrees === 'number' && Number.isFinite(pos.headingDegrees)
        && (!basePosRef || !pos.referenceId || pos.referenceId === basePosRef)
        ? wrapSignedAngleDeg(pos.headingDegrees - baseHeadingDeg)
        : null
      if (imuDelta !== null && odomDelta !== null) {
        yawDeflectionDeg = Math.abs(imuDelta) >= Math.abs(odomDelta) ? imuDelta : odomDelta
      } else {
        yawDeflectionDeg = imuDelta ?? odomDelta
      }
    }
    epsilon = 0.025
    source = pos
  } else if (goal.kind === 'relativeTurn') {
    remaining = Math.abs(Number(progress.remainingDegrees))
    epsilon = 3.0
    source = yaw
  } else if (goal.kind === 'approach') {
    remaining = goal.proximity.kind === 'metric'
      ? Math.abs(Number(progress.proximity) - goal.proximity.metres)
      : Math.abs(goal.proximity.boxHeight - Number(progress.proximity))
    epsilon = goal.proximity.kind === 'metric' ? 0.025 : 0.02
    source = measurement.target as Record<string, any> | undefined
  } else {
    return {}
  }

  const anchorFields = {
    ...(typeof baseHeadingDeg === 'number' ? { initialHeadingDeg: baseHeadingDeg } : {}),
    ...(typeof baseX === 'number' ? { initialXMetres: baseX } : {}),
    ...(typeof baseY === 'number' ? { initialYMetres: baseY } : {}),
    ...(basePosRef ? { initialPosReferenceId: basePosRef } : {}),
    ...(typeof baseYawDeg === 'number' ? { initialYawDeg: baseYawDeg } : {}),
    ...(baseYawRef ? { initialYawReferenceId: baseYawRef } : {}),
  }

  const sampleKey = String(source?.frameId ?? source?.frameCounter ?? source?.timestampUs ?? source?.observedAt ?? '')
  if (!sampleKey || !Number.isFinite(remaining)) {
    if (yawDeflectionDeg !== null && Math.abs(yawDeflectionDeg) > MAX_STRAIGHT_WALK_YAW_DEFLECTION_DEG) {
      const sign = yawDeflectionDeg >= 0 ? '+' : ''
      return {
        tracker: previous,
        stalledReason: `Locomotion halted: uncommanded yaw deflection of ${sign}${yawDeflectionDeg.toFixed(1)}° exceeded ${MAX_STRAIGHT_WALK_YAW_DEFLECTION_DEG}° straight-walk limit (obstructed or externally moved)`,
      }
    }
    return { tracker: previous }
  }
  const parsedSampleMs = Date.parse(String(source?.observedAt ?? ''))
  const rawSampleMs = Number.isFinite(parsedSampleMs) ? parsedSampleMs : nowMs
  const hasActuationFloor = typeof actuationStartedAtMs === 'number' && Number.isFinite(actuationStartedAtMs)
  const sampleMs = hasActuationFloor ? Math.max(rawSampleMs, actuationStartedAtMs) : rawSampleMs
  const effectivePreviousStartedAtMs = previous
    ? (hasActuationFloor ? Math.max(previous.startedAtMs, actuationStartedAtMs) : previous.startedAtMs)
    : sampleMs

  if (yawDeflectionDeg !== null && Math.abs(yawDeflectionDeg) > MAX_STRAIGHT_WALK_YAW_DEFLECTION_DEG) {
    const sign = yawDeflectionDeg >= 0 ? '+' : ''
    const clearance = progress.clearance as DepthSpatialClearance | undefined
    const clearanceNote = clearance ? `; suggestedTurn=${clearance.openTurnDirection}` : ''
    return {
      tracker: {
        bestRemaining: previous ? Math.min(previous.bestRemaining, remaining) : remaining,
        lastSampleKey: sampleKey,
        stalledSamples: (previous?.stalledSamples ?? 0) + 1,
        startedAtMs: effectivePreviousStartedAtMs,
        ...anchorFields,
      },
      stalledReason: `Locomotion halted: uncommanded yaw deflection of ${sign}${yawDeflectionDeg.toFixed(1)}° exceeded ${MAX_STRAIGHT_WALK_YAW_DEFLECTION_DEG}° straight-walk limit (obstructed or externally moved${clearanceNote})`,
    }
  }

  if (!previous) {
    return { tracker: { bestRemaining: remaining, lastSampleKey: sampleKey, stalledSamples: 0, startedAtMs: sampleMs, ...anchorFields } }
  }
  if (sampleKey === previous.lastSampleKey) {
    return { tracker: previous }
  }
  const allowProgressReset = yawDeflectionDeg === null || Math.abs(yawDeflectionDeg) <= MAX_PROGRESS_RESET_YAW_TWIST_DEG
  if (allowProgressReset && remaining <= previous.bestRemaining - epsilon) {
    return { tracker: { bestRemaining: remaining, lastSampleKey: sampleKey, stalledSamples: 0, startedAtMs: sampleMs, ...anchorFields } }
  }

  const stalledSamples = previous.stalledSamples + 1
  const tracker: LocomotionStallTracker = {
    bestRemaining: allowProgressReset ? Math.min(previous.bestRemaining, remaining) : previous.bestRemaining,
    lastSampleKey: sampleKey,
    stalledSamples,
    startedAtMs: effectivePreviousStartedAtMs,
    ...anchorFields,
  }
  const elapsedMs = Math.max(nowMs, sampleMs) - effectivePreviousStartedAtMs
  if (stalledSamples >= 4 && elapsedMs >= 3_500) {
    const stalledJoints = (measurement.yaw as Record<string, any> | undefined)?.imu?.joint_feedback?.stalled_joints
    const jointNote = typeof stalledJoints === 'number' && stalledJoints !== 0 ? `; stalledJointsMask=${stalledJoints}` : ''
    const clearance = progress.clearance as DepthSpatialClearance | undefined
    const clearanceNote = clearance ? `; suggestedTurn=${clearance.openTurnDirection}` : ''
    return {
      tracker,
      stalledReason: `Locomotion progress stalled (${stalledSamples} consecutive measurements over ${(elapsedMs / 1000).toFixed(1)}s without progress; remaining=${remaining.toFixed(3)}${jointNote}${clearanceNote})`,
    }
  }
  return { tracker }
}

export function evaluateLocomotionGoal(goal: EnvironmentLocomotionGoal, measurement: EnvironmentLocomotionMeasurement,
  initial: EnvironmentLocomotionMeasurement = measurement, now = Date.now(), gait?: EnvironmentAction['gait']): {
    reached: boolean; reason?: string; forward?: number; turn?: number; lateral?: number; progress: Record<string, unknown>
  } {
  const valid = (value: EnvironmentLocomotionMeasurement['position'] | EnvironmentLocomotionMeasurement['yaw'] | EnvironmentLocomotionMeasurement['target']) =>
    value?.available === true && Number.isFinite(Date.parse(value.observedAt)) && Date.parse(value.observedAt) <= now
      && (!value.expiresAt || now < Date.parse(value.expiresAt))
  const unavailable = (reason: string) => ({ reached: false, reason, progress: { measurement } })
  if (goal.kind === 'distance') {
    const p = measurement.position, start = initial.position
    const earlyClearance = goal.direction === 'forward' && hasFreshDepthSpatial(p, now)
      ? summarizeDepthSpatialClearance(p)
      : null
    if (!valid(p) || !start || ![p?.xMetres, p?.yMetres, p?.headingDegrees, start.xMetres, start.yMetres, start.headingDegrees].every(v => typeof v === 'number' && Number.isFinite(v)) || p!.referenceId !== start.referenceId || p!.robotId !== start.robotId) {
      const earlyForwardMetres = earlyClearance ? effectiveForwardClearanceMetres(earlyClearance) : null
      if (earlyClearance && earlyForwardMetres !== null && earlyForwardMetres < MIN_FORWARD_CLEARANCE_METRES) {
        return {
          reached: false,
          reason: `Forward path blocked at ${earlyForwardMetres.toFixed(2)}m (left=${earlyClearance.leftMetres.toFixed(2)}m, right=${earlyClearance.rightMetres.toFixed(2)}m; suggestedTurn=${earlyClearance.openTurnDirection})`,
          forward: 0,
          turn: 0,
          progress: { clearance: earlyClearance, measurement },
        }
      }
      const earlyRingMode: EgocentricRingMotionMode | null = goal.direction === 'forward'
        ? 'forward'
        : goal.direction === 'back'
          ? 'back'
          : null
      const ringPositionFresh = !p || (
        (p as Record<string, any>).frameCurrent !== false
        && (!p.observedAt || (Number.isFinite(Date.parse(p.observedAt)) && Date.parse(p.observedAt) <= now))
        && (!p.expiresAt || now < Date.parse(p.expiresAt))
      )
      const earlyRingHazard = earlyRingMode && ringPositionFresh
        ? summarizeEgocentricRingHazard(measurement, earlyRingMode)
        : null
      if (earlyRingHazard) {
        return {
          reached: false,
          reason: earlyRingHazard.reason,
          forward: 0,
          turn: 0,
          ...(gait === 'crab' ? { lateral: 0 } : {}),
          progress: { ...(earlyClearance ? { clearance: earlyClearance } : {}), egocentricRingHazard: earlyRingHazard, measurement },
        }
      }
      return unavailable(p?.reason ?? 'Position evidence unavailable or reference changed')
    }
    const angle = (start.headingDegrees + ({ forward: 0, back: 180, left: 90, right: -90 }[goal.direction])) * Math.PI / 180
    const targetX = start.xMetres + Math.cos(angle) * goal.metres, targetY = start.yMetres + Math.sin(angle) * goal.metres
    const travelX = p!.xMetres - start.xMetres, travelY = p!.yMetres - start.yMetres
    const alongTrackMetres = travelX * Math.cos(angle) + travelY * Math.sin(angle)
    const crossTrackMetres = -travelX * Math.sin(angle) + travelY * Math.cos(angle)
    const remainingMetres = Math.max(0, goal.metres - alongTrackMetres)
    const reached = remainingMetres <= goal.tolerance
    const clearance = summarizeDepthSpatialClearance(p)
    const progress = { remainingMetres, alongTrackMetres, crossTrackMetres, targetX, targetY, ...(clearance ? { clearance } : {}), measurement }
    const forwardMetres = clearance ? effectiveForwardClearanceMetres(clearance) : null
    if (goal.direction === 'forward' && !reached && clearance && forwardMetres !== null && forwardMetres < MIN_FORWARD_CLEARANCE_METRES) {
      return {
        reached: false,
        reason: `Forward path blocked at ${forwardMetres.toFixed(2)}m (left=${clearance.leftMetres.toFixed(2)}m, right=${clearance.rightMetres.toFixed(2)}m; suggestedTurn=${clearance.openTurnDirection})`,
        forward: 0,
        turn: 0,
        progress,
      }
    }
    if (gait === 'crab') {
      if (reached) {
        return { reached: true, forward: 0, lateral: 0, turn: 0, progress }
      }
      const dxAlong = Math.cos(angle) * remainingMetres
      const dyAlong = Math.sin(angle) * remainingMetres
      const heading = p!.headingDegrees * Math.PI / 180
      const scale = remainingMetres > 0 ? 100 / remainingMetres : 0
      const forward = Math.max(-100, Math.min(100, (dxAlong * Math.cos(heading) + dyAlong * Math.sin(heading)) * scale))
      const lateral = Math.max(-100, Math.min(100, (-dxAlong * Math.sin(heading) + dyAlong * Math.cos(heading)) * scale))
      const ringHazard = summarizeEgocentricRingHazard(measurement, {
        forward: Math.abs(forward) > 1e-6 ? forward : 0,
        turn: 0,
      })
      if (ringHazard) {
        return {
          reached: false,
          reason: ringHazard.reason,
          forward: 0,
          lateral: 0,
          turn: 0,
          progress: { ...progress, egocentricRingHazard: ringHazard },
        }
      }
      return {
        reached: false,
        forward,
        lateral,
        turn: 0,
        progress,
      }
    }
    const reverse = goal.direction === 'back'
    const desiredHeading = start.headingDegrees + (goal.direction === 'left' ? 90 : goal.direction === 'right' ? -90 : 0)
    const headingError = ((((desiredHeading - p!.headingDegrees) % 360) + 540) % 360) - 180
    const forwardMagnitude = Math.max(35, Math.cos(Math.min(70, Math.abs(headingError)) * Math.PI / 180) * 100)
    const forward = reached ? 0 : (reverse ? -forwardMagnitude : forwardMagnitude)
    const turn = reached ? 0 : Math.max(-60, Math.min(60, headingError))
    if (!reached) {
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
    return {
      reached,
      forward,
      turn,
      progress,
    }
  }
  if (goal.kind === 'relativeTurn') {
    const y = measurement.yaw, start = initial.yaw
    if (!valid(y) || !start || ![y?.degrees, start.degrees].every(v => typeof v === 'number' && Number.isFinite(v)) || y!.referenceId !== start.referenceId || y!.robotId !== start.robotId)
      return unavailable(y?.reason ?? 'Orientation evidence unavailable or reference changed')
    const turnedDegrees = y!.degrees - start.degrees, remainingDegrees = goal.degrees - turnedDegrees
    const reached = Math.abs(remainingDegrees) <= goal.tolerance
    const turnMagnitude = reached ? 0 : Math.max(25, Math.min(100, Math.round(Math.abs(remainingDegrees) * 1.25)))
    const turn = Math.sign(remainingDegrees) * turnMagnitude
    const progress = { turnedDegrees, remainingDegrees, measurement }
    if (!reached && turn !== 0) {
      const ringHazard = summarizeEgocentricRingHazard(measurement, { forward: 0, turn })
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
    return { reached, forward: 0, turn, progress }
  }
  if (goal.kind === 'visual') return { reached: false, progress: { measurement } }
  const t = measurement.target
  if (!valid(t) || !t || (goal.target.trackId ? t.trackId !== goal.target.trackId : (t.frameId !== goal.target.frameId && t.referenceFrameId !== goal.target.frameId))
    || goal.target.queryId && t.queryId !== goal.target.queryId)
    return unavailable(t?.reason ?? 'Selected target evidence unavailable')
  const actual = goal.proximity.kind === 'metric' ? t.rangeMetres : t.boxHeight
  if (typeof actual !== 'number' || !Number.isFinite(actual)) return unavailable('Selected target proximity is unavailable')
  const contact = t.referencePoint ?? t.groundContact
  if (goal.proximity.kind === 'metric' && (!contact || !goal.target.groundContact
    || contact.x !== goal.target.groundContact.x || contact.y !== goal.target.groundContact.y))
    return unavailable('Selected ground-contact evidence is unavailable')
  const error = goal.proximity.kind === 'metric' ? actual - goal.proximity.metres : goal.proximity.boxHeight - actual
  const satisfied = Math.abs(error) <= goal.proximity.tolerance
  const clearance = (valid(measurement.position) || hasFreshDepthSpatial(measurement.position, now))
    ? summarizeDepthSpatialClearance(measurement.position)
    : null
  const progress = { proximity: actual, satisfied, ...(clearance ? { clearance } : {}), measurement }
  const forwardMetres = clearance ? effectiveForwardClearanceMetres(clearance) : null
  if (!satisfied && error > 0 && clearance && forwardMetres !== null && forwardMetres < MIN_FORWARD_CLEARANCE_METRES) {
    return {
      reached: false,
      reason: `Forward path blocked at ${forwardMetres.toFixed(2)}m (left=${clearance.leftMetres.toFixed(2)}m, right=${clearance.rightMetres.toFixed(2)}m; suggestedTurn=${clearance.openTurnDirection})`,
      forward: 0,
      turn: 0,
      progress,
    }
  }
  const forward = satisfied ? 0 : Math.sign(error) * 100
  const turn = typeof t.horizontalOffset === 'number' && Number.isFinite(t.horizontalOffset)
    ? Math.max(-100, Math.min(100, t.horizontalOffset * 100))
    : 0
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
