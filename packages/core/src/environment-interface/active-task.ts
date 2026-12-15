import type { EnvironmentAction, EnvironmentFeedback, EnvironmentObservation, EnvironmentVisualFrame, EnvironmentNormalizedBox, EnvironmentLocomotionGoal, EnvironmentLocomotionMeasurement } from './types.js'
import { recognitionImageAssociation, type EnvironmentPerception } from './perception.js'
import { normalizeEnvironmentTargetBox } from './visual-approach.js'
import { callLLM } from '../model-router.js'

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
const MIN_RING_WALK_CLEARANCE_METRES = 0.28
const MIN_RING_TURN_SWEEP_CLEARANCE_METRES = 0.20
const MAX_RING_SECTOR_AGE_SECONDS = 12
export const IMAGE_RELATIVE_COAST_WINDOW_MS = 1_200
export const IMAGE_RELATIVE_SCAN_HALF_WINDOW_MS = 2_600
export const IMAGE_RELATIVE_REACQUIRE_WINDOW_MS = 4_000

export interface ImageRelativeTargetSighting {
  observedAtMs: number
  horizontalOffset: number
  boxHeight: number
}

export interface DepthSpatialClearance {
  centerMetres: number
  leftMetres: number
  rightMetres: number
  nearFloorMetres: number | null
  openTurnDirection: 'left' | 'right'
}

export function effectiveForwardClearanceMetres(clearance: DepthSpatialClearance): number {
  return clearance.nearFloorMetres !== null
    ? Math.min(clearance.centerMetres, clearance.nearFloorMetres)
    : clearance.centerMetres
}

export function summarizeDepthSpatialClearance(
  position: EnvironmentLocomotionMeasurement['position'],
): DepthSpatialClearance | null {
  const spatial = (position as Record<string, any> | undefined)?.depthSpatial
  if (!spatial || typeof spatial !== 'object' || spatial.available !== true
    || spatial.schema !== 'ainekio-depth-grid-v1' || spatial.rows !== 8 || spatial.columns !== 8
    || !Array.isArray(spatial.values) || !Array.isArray(spatial.valid)
    || spatial.values.length < 64 || spatial.valid.length < 64) {
    return null
  }
  const hasDensePatchMin = Array.isArray(spatial.cellMinValues) && spatial.cellMinValues.length >= 64
  const depthValues = hasDensePatchMin ? spatial.cellMinValues : spatial.values
  const depthValid = hasDensePatchMin && Array.isArray(spatial.cellMinValid) && spatial.cellMinValid.length >= 64
    ? spatial.cellMinValid
    : spatial.valid

  const isValidMatrix = (value: unknown, rows: number, cols: number): value is number[][] =>
    Array.isArray(value)
    && value.length === rows
    && value.every(row =>
      Array.isArray(row)
      && row.length === cols
      && row.every(v => typeof v === 'number' && Number.isFinite(v)),
    )

  const rawK = spatial.cameraMatrix ?? (position as Record<string, any> | undefined)?.intrinsics
  const rawT = spatial.cameraToBody ?? (position as Record<string, any> | undefined)?.cameraToBody
  const hasCalibration = isValidMatrix(rawK, 3, 3)
    && rawK[0][0] > 0
    && rawK[1][1] > 0
    && isValidMatrix(rawT, 4, 4)

  const nearQuantileRegion = (rows: number[], cols: number[]): number | null => {
    const samples: number[] = []
    for (const r of rows) {
      for (const c of cols) {
        const idx = r * 8 + c
        const val = depthValues[idx]
        if (depthValid[idx] === true && typeof val === 'number' && Number.isFinite(val) && val > 0) {
          samples.push(val)
        }
      }
    }
    if (!samples.length) return null
    samples.sort((a, b) => a - b)
    if (hasDensePatchMin) {
      return samples[0]
    }
    if (samples.length >= 4) {
      return samples[Math.max(1, Math.floor((samples.length - 1) * 0.125))]
    }
    const mid = Math.floor(samples.length / 2)
    return samples.length % 2 === 1 ? samples[mid] : (samples[mid - 1] + samples[mid]) / 2
  }

  if (hasCalibration) {
    const fx = rawK[0][0]
    const fy = rawK[1][1]
    const cx = rawK[0][2]
    const cy = rawK[1][2]
    const imgW = Array.isArray(spatial.imageSize) && spatial.imageSize.length === 2
      && typeof spatial.imageSize[0] === 'number' && Number.isFinite(spatial.imageSize[0]) && spatial.imageSize[0] > 0
      ? spatial.imageSize[0]
      : 640
    const imgH = Array.isArray(spatial.imageSize) && spatial.imageSize.length === 2
      && typeof spatial.imageSize[1] === 'number' && Number.isFinite(spatial.imageSize[1]) && spatial.imageSize[1] > 0
      ? spatial.imageSize[1]
      : 480
    const densePixels = hasDensePatchMin && Array.isArray(spatial.cellMinPixels) && spatial.cellMinPixels.length >= 64
      ? spatial.cellMinPixels as unknown[]
      : null
    const legacyPixels = Array.isArray(spatial.samplePixels) && spatial.samplePixels.length >= 64
      ? spatial.samplePixels as unknown[]
      : null
    const isPixelPair = (px: unknown): px is [number, number] =>
      Array.isArray(px) && px.length === 2
      && typeof px[0] === 'number' && Number.isFinite(px[0])
      && typeof px[1] === 'number' && Number.isFinite(px[1])

    type ProjectedCell = { zOpt: number; xBody: number; yBody: number; zBody: number }
    const cells: Array<Array<ProjectedCell | null>> = Array.from({ length: 8 }, () => new Array<ProjectedCell | null>(8).fill(null))
    for (let r = 0; r < 8; r += 1) {
      for (let c = 0; c < 8; c += 1) {
        const idx = r * 8 + c
        const val = depthValues[idx]
        if (depthValid[idx] !== true || typeof val !== 'number' || !Number.isFinite(val) || val <= 0) continue
        const px = isPixelPair(densePixels?.[idx]) ? densePixels![idx]
          : isPixelPair(legacyPixels?.[idx]) ? legacyPixels![idx]
          : null
        const u = px ? px[0] : ((c + 0.5) / 8) * imgW
        const v = px ? px[1] : ((r + 0.5) / 8) * imgH
        const xCam = ((u - cx) * val) / fx
        const yCam = ((v - cy) * val) / fy
        const zCam = val
        const xBody = rawT[0][0] * xCam + rawT[0][1] * yCam + rawT[0][2] * zCam + rawT[0][3]
        const yBody = rawT[1][0] * xCam + rawT[1][1] * yCam + rawT[1][2] * zCam + rawT[1][3]
        const zBody = rawT[2][0] * xCam + rawT[2][1] * yCam + rawT[2][2] * zCam + rawT[2][3]
        cells[r][c] = { zOpt: val, xBody, yBody, zBody }
      }
    }

    // Use rows [2, 3, 4] for upper-corridor clearance so pitched-down flat floor in row 5
    // never contaminates centerMetres, while low obstacles in rows [5, 6, 7] are evaluated
    // via 3D floor-plane protrusion and vertical wall slope below.
    const centerMetres = nearQuantileRegion([2, 3, 4], [2, 3, 4, 5]) ?? nearQuantileRegion([2, 3, 4, 5], [2, 3, 4, 5])
    const leftMetres = nearQuantileRegion([2, 3, 4], [0, 1]) ?? nearQuantileRegion([2, 3, 4, 5], [0, 1])
    const rightMetres = nearQuantileRegion([2, 3, 4], [6, 7]) ?? nearQuantileRegion([2, 3, 4, 5], [6, 7])
    if (centerMetres === null || leftMetres === null || rightMetres === null) return null

    const computeRowFloorBaseline = (rowCells: Array<ProjectedCell | null>): { intercept: number; slope: number } | null => {
      const validCells = rowCells.filter((cell): cell is ProjectedCell => cell !== null)
      if (validCells.length < 4) return null
      const slopes: number[] = []
      for (let i = 0; i < validCells.length; i += 1) {
        for (let j = i + 1; j < validCells.length; j += 1) {
          const dy = validCells[j].yBody - validCells[i].yBody
          if (Math.abs(dy) >= 0.01) {
            slopes.push((validCells[j].zBody - validCells[i].zBody) / dy)
          }
        }
      }
      let slope = 0
      if (slopes.length > 0) {
        slopes.sort((a, b) => a - b)
        const mid = Math.floor(slopes.length / 2)
        const rawSlope = slopes.length % 2 === 1 ? slopes[mid] : (slopes[mid - 1] + slopes[mid]) / 2
        slope = Math.max(-0.25, Math.min(0.25, rawSlope))
      }
      const intercepts = validCells.map(cell => cell.zBody - slope * cell.yBody).sort((a, b) => a - b)
      const intercept = intercepts[Math.floor((intercepts.length - 1) * 0.25)]
      return { intercept, slope }
    }

    const isVerticalStep = (lower: ProjectedCell, upper: ProjectedCell): boolean => {
      const dz = upper.zBody - lower.zBody
      const dx = upper.xBody - lower.xBody
      return dz >= 0.020 && (dx <= 0 || dz / Math.max(0.01, dx) > 0.45)
    }

    const flagged = new Map<number, number>()
    const markFlagged = (r: number, c: number, cell: ProjectedCell) => {
      if (r < 5 || r > 7 || c < 2 || c > 5) return
      const key = r * 8 + c
      const prev = flagged.get(key)
      if (prev === undefined || cell.zOpt < prev) flagged.set(key, cell.zOpt)
    }

    for (const r of [5, 6, 7]) {
      const baseline = computeRowFloorBaseline(cells[r])
      for (const c of [2, 3, 4, 5]) {
        const cell = cells[r][c]
        if (!cell) continue
        if (baseline && cell.zBody - (baseline.intercept + baseline.slope * cell.yBody) >= 0.030) {
          markFlagged(r, c, cell)
        }
        const upper = cells[r - 1][c]
        if (upper && isVerticalStep(cell, upper)) {
          if (r - 1 >= 5) {
            markFlagged(r - 1, c, upper)
          }
          if (Math.abs(upper.xBody - cell.xBody) <= 0.08) {
            markFlagged(r, c, cell)
          }
        }
      }
    }

    let nearFloorMetres: number | null = null
    if (hasDensePatchMin ? flagged.size >= 1 : flagged.size >= 2) {
      const samples = [...flagged.values()].sort((a, b) => a - b)
      nearFloorMetres = hasDensePatchMin
        ? samples[0]
        : (samples.length >= 4
            ? samples[Math.max(1, Math.floor((samples.length - 1) * 0.125))]
            : samples[1])
    }
    return {
      centerMetres,
      leftMetres,
      rightMetres,
      nearFloorMetres,
      openTurnDirection: leftMetres >= rightMetres ? 'left' : 'right',
    }
  }

  const centerMetres = nearQuantileRegion([2, 3, 4, 5], [2, 3, 4, 5])
  const leftMetres = nearQuantileRegion([2, 3, 4, 5], [0, 1])
  const rightMetres = nearQuantileRegion([2, 3, 4, 5], [6, 7])
  const nearFloorMetres = nearQuantileRegion([5, 6, 7], [2, 3, 4, 5])
  if (centerMetres === null || leftMetres === null || rightMetres === null) return null
  return {
    centerMetres,
    leftMetres,
    rightMetres,
    nearFloorMetres,
    openTurnDirection: leftMetres >= rightMetres ? 'left' : 'right',
  }
}

export function hasFreshDepthSpatial(
  position: EnvironmentLocomotionMeasurement['position'],
  now = Date.now(),
): boolean {
  if (!position || typeof position !== 'object') return false
  if ((position as Record<string, any>).frameCurrent === false) return false
  if (typeof position.observedAt !== 'string') return false
  const observedAtMs = Date.parse(position.observedAt)
  if (!Number.isFinite(observedAtMs) || observedAtMs > now) return false
  if (position.expiresAt && !(now < Date.parse(position.expiresAt))) return false
  return summarizeDepthSpatialClearance(position) !== null
}

export type EgocentricRingMotionMode =
  | 'forward'
  | 'back'
  | 'turn_left'
  | 'turn_right'
  | 'any'
  | { forward?: number; turn?: number }

export interface EgocentricRingHazard {
  arc: 'front' | 'rear' | 'left_flank' | 'right_flank'
  sector: number
  centerBearingDeg: number
  distanceMetres: number
  thresholdMetres: number
  ageSeconds: number | null
  inCurrentFov: boolean
  reason: string
}

function normalizeSignedBearingDeg(degrees: number): number {
  const wrapped = ((((degrees % 360) + 540) % 360) - 180)
  return wrapped === -180 ? 180 : wrapped
}

function formatBearingDeg(degrees: number): string {
  const rounded = Math.round(degrees * 10) / 10
  if (rounded > 0 && rounded < 180) return `+${rounded}°`
  return `${rounded}°`
}

function extractEgocentricObstacleRing(source: unknown): Record<string, any> | null {
  if (!source || typeof source !== 'object') return null
  const record = source as Record<string, any>
  const candidates = [
    record.position && typeof record.position === 'object' ? (record.position as Record<string, any>).egocentricObstacleRing : null,
    record.egocentricObstacleRing,
    record.schema === 'ainekio-egocentric-ring-v1' ? record : null,
  ]
  for (const candidate of candidates) {
    if (
      candidate
      && typeof candidate === 'object'
      && candidate.schema === 'ainekio-egocentric-ring-v1'
      && candidate.available === true
      && Array.isArray(candidate.sectors)
    ) {
      return candidate as Record<string, any>
    }
  }
  return null
}

export function summarizeEgocentricRingHazard(
  positionOrMeasurement: EnvironmentLocomotionMeasurement['position'] | EnvironmentLocomotionMeasurement | Record<string, unknown> | undefined,
  motionMode: EgocentricRingMotionMode,
): EgocentricRingHazard | null {
  const ring = extractEgocentricObstacleRing(positionOrMeasurement)
  if (!ring) return null

  const checkFront = motionMode === 'forward' || motionMode === 'any'
    || (typeof motionMode === 'object' && typeof motionMode.forward === 'number' && Number.isFinite(motionMode.forward) && motionMode.forward > 0)
  const checkRear = motionMode === 'back' || motionMode === 'any'
    || (typeof motionMode === 'object' && typeof motionMode.forward === 'number' && Number.isFinite(motionMode.forward) && motionMode.forward < 0)
  const checkLeftFlank = motionMode === 'turn_left' || motionMode === 'any'
    || (typeof motionMode === 'object' && typeof motionMode.turn === 'number' && Number.isFinite(motionMode.turn) && motionMode.turn > 0)
  const checkRightFlank = motionMode === 'turn_right' || motionMode === 'any'
    || (typeof motionMode === 'object' && typeof motionMode.turn === 'number' && Number.isFinite(motionMode.turn) && motionMode.turn < 0)

  if (!checkFront && !checkRear && !checkLeftFlank && !checkRightFlank) return null

  let worst: EgocentricRingHazard | null = null
  const consider = (
    arc: EgocentricRingHazard['arc'],
    sectorIndex: number,
    centerBearingDeg: number,
    distanceMetres: number,
    thresholdMetres: number,
    ageSeconds: number | null,
    inCurrentFov: boolean,
  ) => {
    if (distanceMetres >= thresholdMetres) return
    if (worst && distanceMetres >= worst.distanceMetres) return
    const bearingLabel = formatBearingDeg(centerBearingDeg)
    const ageNote = ageSeconds !== null ? `, age=${ageSeconds.toFixed(1)}s` : ''
    const reason = arc === 'front'
      ? `Forward path blocked by egocentric obstacle ring at ${distanceMetres.toFixed(2)}m (bearing=${bearingLabel}, inCurrentFov=${inCurrentFov}${ageNote})`
      : arc === 'rear'
        ? `Rear path blocked by egocentric obstacle ring at ${distanceMetres.toFixed(2)}m (bearing=${bearingLabel}, inCurrentFov=${inCurrentFov}${ageNote})`
        : `Turn paused: ${arc === 'left_flank' ? 'left' : 'right'} flank leg-sweep obstacle in egocentric obstacle ring at ${distanceMetres.toFixed(2)}m (bearing=${bearingLabel}, inCurrentFov=${inCurrentFov}${ageNote})`
    worst = {
      arc,
      sector: sectorIndex,
      centerBearingDeg,
      distanceMetres,
      thresholdMetres,
      ageSeconds,
      inCurrentFov,
      reason,
    }
  }

  for (let i = 0; i < ring.sectors.length; i += 1) {
    const raw = ring.sectors[i]
    if (!raw || typeof raw !== 'object') continue
    const rawBearing = (raw as Record<string, unknown>).centerBearingDeg
    const rawDist = (raw as Record<string, unknown>).distanceMetres
    const rawAge = (raw as Record<string, unknown>).ageSeconds
    if (typeof rawBearing !== 'number' || !Number.isFinite(rawBearing)) continue
    if (typeof rawDist !== 'number' || !Number.isFinite(rawDist) || rawDist <= 0) continue
    let ageSeconds: number | null
    if (rawAge === null || rawAge === undefined) {
      ageSeconds = null
    } else if (typeof rawAge === 'number' && Number.isFinite(rawAge) && rawAge >= 0 && rawAge <= MAX_RING_SECTOR_AGE_SECONDS) {
      ageSeconds = rawAge
    } else {
      continue
    }
    const bearing = normalizeSignedBearingDeg(rawBearing)
    const rawSector = (raw as Record<string, unknown>).sector
    const sectorIndex = typeof rawSector === 'number' && Number.isFinite(rawSector) ? rawSector : i
    const inCurrentFov = (raw as Record<string, unknown>).inCurrentFov === true

    if (checkFront && bearing >= -35 && bearing <= 35) {
      consider('front', sectorIndex, bearing, rawDist, MIN_RING_WALK_CLEARANCE_METRES, ageSeconds, inCurrentFov)
    }
    if (checkRear && Math.abs(bearing) >= 145) {
      consider('rear', sectorIndex, bearing, rawDist, MIN_RING_WALK_CLEARANCE_METRES, ageSeconds, inCurrentFov)
    }
    if (checkLeftFlank && bearing >= 30 && bearing <= 120) {
      consider('left_flank', sectorIndex, bearing, rawDist, MIN_RING_TURN_SWEEP_CLEARANCE_METRES, ageSeconds, inCurrentFov)
    }
    if (checkRightFlank && bearing >= -120 && bearing <= -30) {
      consider('right_flank', sectorIndex, bearing, rawDist, MIN_RING_TURN_SWEEP_CLEARANCE_METRES, ageSeconds, inCurrentFov)
    }
  }

  return worst
}

export interface LocomotionStallTracker {
  bestRemaining: number
  lastSampleKey: string
  stalledSamples: number
  startedAtMs: number
}

export function trackLocomotionProgress(
  goal: EnvironmentLocomotionGoal,
  progress: Record<string, unknown>,
  measurement: EnvironmentLocomotionMeasurement,
  previous: LocomotionStallTracker | undefined,
  nowMs = Date.now(),
): { tracker?: LocomotionStallTracker; stalledReason?: string } {
  let remaining: number
  let epsilon: number
  let source: Record<string, any> | undefined
  if (goal.kind === 'distance') {
    remaining = Number(progress.remainingMetres)
    epsilon = 0.025
    source = measurement.position as Record<string, any> | undefined
  } else if (goal.kind === 'relativeTurn') {
    remaining = Math.abs(Number(progress.remainingDegrees))
    epsilon = 3.0
    source = measurement.yaw as Record<string, any> | undefined
  } else if (goal.kind === 'approach') {
    remaining = goal.proximity.kind === 'metric'
      ? Math.abs(Number(progress.proximity) - goal.proximity.metres)
      : Math.abs(goal.proximity.boxHeight - Number(progress.proximity))
    epsilon = goal.proximity.kind === 'metric' ? 0.025 : 0.02
    source = measurement.target as Record<string, any> | undefined
  } else {
    return {}
  }

  const sampleKey = String(source?.frameId ?? source?.frameCounter ?? source?.timestampUs ?? source?.observedAt ?? '')
  if (!sampleKey || !Number.isFinite(remaining)) return { tracker: previous }
  const parsedSampleMs = Date.parse(String(source?.observedAt ?? ''))
  const sampleMs = Number.isFinite(parsedSampleMs) ? parsedSampleMs : nowMs

  if (!previous) {
    return { tracker: { bestRemaining: remaining, lastSampleKey: sampleKey, stalledSamples: 0, startedAtMs: sampleMs } }
  }
  if (sampleKey === previous.lastSampleKey) {
    return { tracker: previous }
  }
  if (remaining <= previous.bestRemaining - epsilon) {
    return { tracker: { bestRemaining: remaining, lastSampleKey: sampleKey, stalledSamples: 0, startedAtMs: sampleMs } }
  }

  const stalledSamples = previous.stalledSamples + 1
  const tracker: LocomotionStallTracker = {
    bestRemaining: Math.min(previous.bestRemaining, remaining),
    lastSampleKey: sampleKey,
    stalledSamples,
    startedAtMs: previous.startedAtMs,
  }
  const elapsedMs = Math.max(nowMs, sampleMs) - previous.startedAtMs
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

export type EnvironmentVisionStep =
  | { kind: 'vision'; operation: 'acquire'; target: string; referenceFrameId?: string }
  | { kind: 'vision'; operation: 'search'; labels: string[] }
  | { kind: 'vision'; operation: 'select'; frameId: string; box: EnvironmentNormalizedBox; description: string }
  | { kind: 'vision'; operation: 'release' }
export type EnvironmentTaskSteering = { label: string; gain: number; trackId?: string }

/** One complete program, owned by the existing MetaHuman execution. */
export type EnvironmentTaskStep =
  | EnvironmentVisionStep
  | { kind: 'action'; action: Partial<EnvironmentAction> }
  | { kind: 'behavior'; target: string; completionCriteria: string;
      motion: Partial<EnvironmentAction> | null; candidateLabels: string[];
      identifyEveryFrames: number; steering: EnvironmentTaskSteering | null }
export interface EnvironmentTaskProgram { steps: EnvironmentTaskStep[] }
export interface ActiveTaskIdentification {
  matchesTarget: boolean
  completionSatisfied: boolean
  outcome: 'positive' | 'negative' | 'ambiguous'
  description: string
  evidence: string
}
export interface ActiveTaskContinuation {
  program: EnvironmentTaskProgram
  decision: import('./task-selection.js').EnvironmentTaskDecision
  state: ActiveTaskState
}
export interface InstructionInterpretation {
  executionId: string
  sessionId: string
  revision: number
  motionId?: string
  stepIndex: number
  body: string
  route?: Record<string, unknown>
  response?: string
  memory?: Record<string, unknown>
}

/** The existing gateway dispatch fence includes manual commands and reconnects. */
export function interpretationBody(observation?: EnvironmentObservation): string {
  const updates = observation?.state?.activeMovementUpdates as Record<string, any> | undefined
  const gateway = observation?.state?.gateway as any
  const robots = gateway?.robots && typeof gateway.robots === 'object' && !Array.isArray(gateway.robots)
    ? gateway.robots as Record<string, any>
    : undefined
  const robotId = typeof updates?.robotId === 'string' ? updates.robotId : undefined
  const robot = robotId && robotId !== '__proto__' && robotId !== 'constructor' && robotId !== 'prototype'
    && robots && Object.hasOwn(robots, robotId)
    ? robots[robotId]
    : undefined
  return JSON.stringify([observation?.sessionId, updates?.gatewayInstance, updates?.robotId,
    updates?.epoch, robot?.body_command_sequence])
}

export interface ActiveTaskState {
  depthDemand?: { consumerId: string; effectId?: string; ready: boolean };
  locomotionTargetAcquired?: boolean;
  locomotion?: { initial: EnvironmentLocomotionMeasurement; latest: EnvironmentLocomotionMeasurement;
    reached: boolean; incomplete?: string; progress?: Record<string, unknown>; stall?: LocomotionStallTracker;
    lastSeenTarget?: ImageRelativeTargetSighting; awaitingStartupReferenceId?: string; startupReanchorCount?: number };

  personLoss?: {
    startedAt: number
    expiresAt: number
    reason: 'absent' | 'ambiguous'
    lastFrame?: string
    lastObservedAt?: number
    lastExpiresAt?: number
    firstObservedAt?: number
    consecutive: number
    candidateFrame?: string
    windowExpired?: boolean
    resumeRejection?: string
  }
  stepIndex: number
  completedActionId?: string
  motionId?: string
  action?: Partial<EnvironmentAction>
  accepted?: boolean
  snapshotId?: string
  identificationEffectId?: string
  visionEffectId?: string
  targetFrameEffectId?: string
  targetFrameLookupAttempted?: string
  planningRequired?: boolean
  acquisition?: ActiveTaskAcquisition
  visionResult?: Record<string, unknown>
  queryId?: string
  image?: EnvironmentVisualFrame
  perception?: EnvironmentPerception
  trackingFeedback?: { status: 'current' | 'unavailable'; queryId?: string; observedAt?: string; expiresAt?: string }
  steeringOffset?: number
  lastIdentifiedFrame?: number
  identification?: ActiveTaskIdentification
  updateRevision: number
  desiredControls?: string
  acknowledgedControls?: string
  pendingControls?: { commandId: string; motionId: string; revision: number; controls: string }
  awaitingReplacement?: boolean
  steeringResult?: EnvironmentFeedback
  retrySteering?: boolean
  captureCompleted?: boolean
  captureRequestedAt?: string
  identificationRequest?: { effectId: string; frameId: string; stepIndex: number; gatewayInstance?: unknown; epoch?: unknown; expiresAt?: string }
  perceptionOutcome?: ActiveTaskIdentification['outcome'] | 'failed' | 'stale'
  visualCompletionSatisfied?: boolean
  objectiveComplete?: boolean
  finishRequestedAt?: number
  cancellationRequestedAt?: number
  stopReason?: 'arrived' | 'interrupted'
  deadlineEffectId?: string
  deadlineAt?: number
  done?: boolean
  interpretationFence?: string
  instructionRevision?: number
  interpretation?: InstructionInterpretation & { effectId: string }
  interpretationResult?: InstructionInterpretation
  interpretationError?: string
  userInput?: Record<string, unknown>
  observation?: EnvironmentObservation
  feedback?: EnvironmentFeedback
  failure?: EnvironmentFeedback
  identificationError?: unknown
  pendingEvents?: Array<{ kind: string; payload: unknown; actionId?: string }>
  capturedFrameIds?: string[]
  evidence: string[]
}

/** A source-frame identity, scoped across gateway restarts and reconnects. */
export function personFrameKey(perception: EnvironmentPerception): string {
  return JSON.stringify([perception.gatewayInstance, perception.robotId, perception.epoch, perception.frameCounter])
}

/** Update only the existing execution checkpoint; recognition never grants resume. */
export function observeSinglePerson(state: ActiveTaskState, now: number): void {
  const perception = state.perception
  const fresh = perception && Date.parse(perception.observedAt) <= now && now < Date.parse(perception.expiresAt)
  const people = fresh ? perception.objects.filter(object => object.label.toLowerCase() === 'person') : []
  if (!state.personLoss && fresh && people.length !== 1) {
    state.personLoss = { startedAt: now, expiresAt: now + 3000,
      reason: people.length === 0 ? 'absent' : 'ambiguous', consecutive: 0 }
    state.identificationError = 'Single-person behavior lost an unambiguous candidate; owned cancellation required'
    state.objectiveComplete = false
  }
  const loss = state.personLoss
  if (!loss) return
  if (now >= loss.expiresAt) loss.windowExpired = true
  if (!fresh || loss.windowExpired) {
    loss.consecutive = 0; delete loss.firstObservedAt; delete loss.candidateFrame
    return
  }
  const key = personFrameKey(perception)
  // Re-reading a frame cannot count as more evidence or renew the window.
  if (key === loss.lastFrame) return
  const observedAt = Date.parse(perception.observedAt)
  const previousTuple = loss.lastFrame
    ? JSON.parse(loss.lastFrame) as [unknown, unknown, unknown, number]
    : null
  const sameSource = Boolean(
    previousTuple
    && previousTuple[0] === perception.gatewayInstance
    && previousTuple[1] === perception.robotId
    && previousTuple[2] === perception.epoch,
  )
  const advance = previousTuple ? (perception.frameCounter - previousTuple[3]) >>> 0 : 1
  if (sameSource && (advance === 0 || advance >= 0x80000000 || observedAt <= loss.lastObservedAt!)) return
  const consecutive = loss.lastObservedAt !== undefined && observedAt > loss.lastObservedAt
    && observedAt <= loss.lastExpiresAt!
    && sameSource
  if (people.length !== 1 || !people[0].box || !consecutive) {
    loss.consecutive = 0; delete loss.firstObservedAt; delete loss.candidateFrame
  }
  // An older source frame cannot qualify a candidate, even if delivered late.
  if (people.length === 1 && people[0].box && (loss.lastObservedAt === undefined || observedAt > loss.lastObservedAt)) {
    loss.firstObservedAt ??= observedAt
    loss.consecutive += 1
    if (loss.consecutive >= 3 && observedAt - loss.firstObservedAt >= 1000) loss.candidateFrame = key
  }
  loss.lastFrame = key; loss.lastObservedAt = observedAt; loss.lastExpiresAt = Date.parse(perception.expiresAt)
}

export interface ActiveTaskImageRequest {
  target: string; objective: string; completionCriteria: string
  image: EnvironmentVisualFrame; perception?: EnvironmentPerception
  purpose?: 'evaluate' | 'locate'
  referenceImage?: EnvironmentVisualFrame
}
export interface ActiveTaskAcquisition {
  purpose: 'locate'
  frame: Pick<EnvironmentVisualFrame, 'id' | 'timestamp' | 'metadata'>
  outcome: 'found' | 'not_found' | 'ambiguous'
  candidates: Array<{ box: EnvironmentNormalizedBox; description: string; evidence: string }>
}

// Owner-approved wording: Ainekio docs/audits/VISION_TRACKING_INTEGRATION.md.
const TARGET_ACQUISITION_INSTRUCTION = 'Locate the requested target in the supplied robot image. The target description and any supplied reference image describe what is being sought. Return an outcome of found, not_found, or ambiguous, and candidates with normalized image boxes (x, y, width, height), a description, and visible supporting evidence. Coordinates refer to the supplied robot image. Distinguish identifying an object category from identifying the particular object requested. Use the supplied image association when interpreting detector metadata. Report ambiguity when the image does not establish which candidate is intended. This result describes this image; it does not establish current tracking, physical location, task completion, or robot movement. For every box, x and y are the left and top edges divided by the image width and height; width and height are the box dimensions divided by those same image dimensions. All four values are fractions between 0 and 1, and x + width and y + height must not exceed 1. For example, a box covering the middle half of the image is {"x":0.25,"y":0.25,"width":0.5,"height":0.5}. Do not return pixel coordinates, a 0–1000 coordinate scale, or right/bottom edges in the width/height fields.';

export function identifyActiveTaskImage(input: ActiveTaskImageRequest & { purpose: 'locate' }, signal: AbortSignal): Promise<ActiveTaskAcquisition>
export function identifyActiveTaskImage(input: ActiveTaskImageRequest & { purpose?: 'evaluate' }, signal: AbortSignal): Promise<ActiveTaskIdentification>
export function identifyActiveTaskImage(input: ActiveTaskImageRequest, signal: AbortSignal): Promise<ActiveTaskIdentification | ActiveTaskAcquisition>
/** One finite Coordinator job; it has no command or task-completion authority. */
export async function identifyActiveTaskImage(input: ActiveTaskImageRequest, signal: AbortSignal): Promise<ActiveTaskIdentification | ActiveTaskAcquisition> {
  if (!input.image.dataUrl) throw new Error('Image identification requires the correlated image bytes')
  const response = await callLLM({
    role: 'environmentVision', cognitiveMode: 'environment', signal,
    messages: [
      { role: 'system', content: input.purpose === 'locate' ? TARGET_ACQUISITION_INSTRUCTION : 'Evaluate the supplied target and completion criteria using this image. Detector labels are hints, never evidence of identity. Return matchesTarget, completionSatisfied, outcome (positive, negative, or ambiguous), description, and evidence. Positive requires visible evidence of the target AND satisfaction of the supplied completion criteria. Negative and ambiguous cannot satisfy completion. A capture receipt is not evidence of finding a target. Describe uncertainty explicitly. You do not command the robot.' },
      { role: 'user', content: [
        { type: 'text', text: JSON.stringify({ target: input.target, objective: input.objective,
          completionCriteria: input.completionCriteria, perception: input.perception,
          ...recognitionImageAssociation(input.perception ? {
            robotId: input.perception.robotId, gatewayInstance: input.perception.gatewayInstance,
            epoch: input.perception.epoch, counter: input.perception.frameCounter,
          } : null, [input.image]),
          frame: { id: input.image.id, timestamp: input.image.timestamp, metadata: input.image.metadata },
          ...(input.referenceImage ? { referenceImage: { id: input.referenceImage.id, timestamp: input.referenceImage.timestamp } } : {}) }) },
        { type: 'image_url', image_url: { url: input.image.dataUrl! } },
        ...(input.referenceImage?.dataUrl ? [{ type: 'image_url' as const, image_url: { url: input.referenceImage.dataUrl } }] : []),
      ] },
    ],
    options: { enableThinking: false, format: 'json', jsonSchema: input.purpose === 'locate' ? {
      type: 'object', additionalProperties: false, required: ['outcome', 'candidates'],
      properties: {
        outcome: { type: 'string', enum: ['found', 'not_found', 'ambiguous'] },
        candidates: { type: 'array', items: { type: 'object', additionalProperties: false,
          required: ['box', 'description', 'evidence'], properties: {
            box: { type: 'object', additionalProperties: false, required: ['x', 'y', 'width', 'height'],
              properties: Object.fromEntries(['x', 'y', 'width', 'height'].map(key => [key, { type: 'number', minimum: 0, maximum: 1 }])) },
            description: { type: 'string' }, evidence: { type: 'string' },
          } } },
      },
    } : { type: 'object', additionalProperties: false,
      required: ['matchesTarget', 'completionSatisfied', 'outcome', 'description', 'evidence'], properties: {
        matchesTarget: { type: 'boolean' }, description: { type: 'string' }, evidence: { type: 'string' },
        completionSatisfied: { type: 'boolean' }, outcome: { type: 'string', enum: ['positive', 'negative', 'ambiguous'] },
      } } },
  })
  if (input.purpose === 'locate') {
    const result = JSON.parse(response.content) as ActiveTaskAcquisition
    if (!result || !['found', 'not_found', 'ambiguous'].includes(result.outcome)
      || !Array.isArray(result.candidates) || result.candidates.some(candidate => !candidate
        || typeof candidate.description !== 'string' || typeof candidate.evidence !== 'string')) {
      throw new Error('Target acquisition returned an invalid result')
    }
    return { purpose: 'locate', outcome: result.outcome,
      frame: { id: input.image.id, timestamp: input.image.timestamp, metadata: input.image.metadata },
      candidates: result.candidates.map(candidate => ({ box: normalizeEnvironmentTargetBox(candidate.box),
        description: candidate.description, evidence: candidate.evidence })) }
  }
  const result = JSON.parse(response.content) as ActiveTaskIdentification
  if (!result || typeof result.matchesTarget !== 'boolean' || typeof result.description !== 'string' || !result.description.trim()
    || typeof result.evidence !== 'string' || !result.evidence.trim() || typeof result.completionSatisfied !== 'boolean'
    || !['positive', 'negative', 'ambiguous'].includes(result.outcome)
    || (result.outcome === 'positive' ? !result.matchesTarget || !result.completionSatisfied : result.completionSatisfied)) {
    throw new Error('Image identification returned an invalid or contradictory result')
  }
  return result
}
