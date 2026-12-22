import type { EnvironmentLocomotionMeasurement } from './types.js'

const MIN_RING_WALK_CLEARANCE_METRES = 0.28
const MIN_RING_TURN_SWEEP_CLEARANCE_METRES = 0.20
const MIN_RING_PURE_TURN_SWEEP_CLEARANCE_METRES = 0.15
export const PRE_DISPATCH_TRANSLATION_CLEARANCE_METRES = 0.35
const MAX_RING_SECTOR_AGE_SECONDS = 12
const NOMINAL_FOOT_SUPPORT_GROUND_Z_METRES = -0.115
const MIN_FLOOR_PROTRUSION_METRES = 0.030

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

    const rawAttitude = (position as Record<string, any> | undefined)?.attitude
    const rawQuat = rawAttitude && typeof rawAttitude === 'object' && rawAttitude.available !== false
      ? rawAttitude.orientation_wxyz
      : null
    let levelPoint: ((xb: number, yb: number, zb: number) => { x: number; y: number; z: number }) | null = null
    if (
      Array.isArray(rawQuat)
      && rawQuat.length === 4
      && rawQuat.every(v => typeof v === 'number' && Number.isFinite(v))
    ) {
      const qNorm = Math.hypot(rawQuat[0], rawQuat[1], rawQuat[2], rawQuat[3])
      if (qNorm > 1e-6) {
        const w = rawQuat[0] / qNorm
        const qx = rawQuat[1] / qNorm
        const qy = rawQuat[2] / qNorm
        const qz = rawQuat[3] / qNorm
        const r00 = 1 - 2 * (qy * qy + qz * qz)
        const r01 = 2 * (qx * qy - w * qz)
        const r02 = 2 * (qx * qz + w * qy)
        const r10 = 2 * (qx * qy + w * qz)
        const r11 = 1 - 2 * (qx * qx + qz * qz)
        const r12 = 2 * (qy * qz - w * qx)
        const r20 = 2 * (qx * qz - w * qy)
        const r21 = 2 * (qy * qz + w * qx)
        const r22 = 1 - 2 * (qx * qx + qy * qy)
        const yawRad = Math.atan2(r10, r00)
        const cyaw = Math.cos(-yawRad)
        const syaw = Math.sin(-yawRad)
        levelPoint = (xb, yb, zb) => {
          const xw = r00 * xb + r01 * yb + r02 * zb
          const yw = r10 * xb + r11 * yb + r12 * zb
          const zw = r20 * xb + r21 * yb + r22 * zb
          return {
            x: cyaw * xw - syaw * yw,
            y: syaw * xw + cyaw * yw,
            z: zw,
          }
        }
      }
    }
    const camMountLevelX = levelPoint
      ? levelPoint(rawT[0][3], rawT[1][3], rawT[2][3]).x
      : rawT[0][3]

    type ProjectedCell = { zOpt: number; fwdRange: number; xBody: number; yBody: number; zBody: number }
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
        const xb = rawT[0][0] * xCam + rawT[0][1] * yCam + rawT[0][2] * zCam + rawT[0][3]
        const yb = rawT[1][0] * xCam + rawT[1][1] * yCam + rawT[1][2] * zCam + rawT[1][3]
        const zb = rawT[2][0] * xCam + rawT[2][1] * yCam + rawT[2][2] * zCam + rawT[2][3]
        const leveled = levelPoint ? levelPoint(xb, yb, zb) : { x: xb, y: yb, z: zb }
        const fwdRange = levelPoint ? Math.max(0.01, leveled.x - camMountLevelX) : val
        cells[r][c] = { zOpt: val, fwdRange, xBody: leveled.x, yBody: leveled.y, zBody: leveled.z }
      }
    }

    const nearProjectedRegion = (rows: number[], cols: number[]): number | null => {
      const samples: number[] = []
      for (const r of rows) {
        for (const c of cols) {
          const cell = cells[r][c]
          if (cell && Number.isFinite(cell.fwdRange) && cell.fwdRange > 0) {
            samples.push(cell.fwdRange)
          }
        }
      }
      if (!samples.length) return null
      samples.sort((a, b) => a - b)
      if (hasDensePatchMin) return samples[0]
      if (samples.length >= 4) return samples[Math.max(1, Math.floor((samples.length - 1) * 0.125))]
      const mid = Math.floor(samples.length / 2)
      return samples.length % 2 === 1 ? samples[mid] : (samples[mid - 1] + samples[mid]) / 2
    }

    // Use rows [2, 3, 4] for upper-corridor clearance so pitched-down flat floor in row 5
    // never contaminates centerMetres, while low obstacles in rows [5, 6, 7] are evaluated
    // via IMU-leveled 3D foot-support ground-plane protrusion and vertical wall slope below.
    const centerMetres = nearProjectedRegion([2, 3, 4], [2, 3, 4, 5]) ?? nearProjectedRegion([2, 3, 4, 5], [2, 3, 4, 5])
    const leftMetres = nearProjectedRegion([2, 3, 4], [0, 1]) ?? nearProjectedRegion([2, 3, 4, 5], [0, 1])
    const rightMetres = nearProjectedRegion([2, 3, 4], [6, 7]) ?? nearProjectedRegion([2, 3, 4, 5], [6, 7])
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
      if (prev === undefined || cell.fwdRange < prev) flagged.set(key, cell.fwdRange)
    }

    for (const r of [5, 6, 7]) {
      const baseline = computeRowFloorBaseline(cells[r])
      for (const c of [2, 3, 4, 5]) {
        const cell = cells[r][c]
        if (!cell) continue
        const aboveFootGroundPlane = cell.fwdRange < 0.40
          && cell.zBody - NOMINAL_FOOT_SUPPORT_GROUND_Z_METRES >= MIN_FLOOR_PROTRUSION_METRES
        const aboveRowBaseline = Boolean(
          baseline && cell.zBody - (baseline.intercept + baseline.slope * cell.yBody) >= MIN_FLOOR_PROTRUSION_METRES,
        )
        if (aboveFootGroundPlane || aboveRowBaseline) {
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

  const isPureTurn = motionMode === 'turn_left'
    || motionMode === 'turn_right'
    || (
      typeof motionMode === 'object'
      && (!motionMode.forward || motionMode.forward === 0)
      && typeof motionMode.turn === 'number'
      && Number.isFinite(motionMode.turn)
      && motionMode.turn !== 0
    )
  const flankMinBearingDeg = isPureTurn ? 55 : 30
  const flankMaxBearingDeg = isPureTurn ? 125 : 120
  const flankThresholdMetres = isPureTurn
    ? MIN_RING_PURE_TURN_SWEEP_CLEARANCE_METRES
    : MIN_RING_TURN_SWEEP_CLEARANCE_METRES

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
    if (checkLeftFlank && bearing >= flankMinBearingDeg && bearing <= flankMaxBearingDeg) {
      consider('left_flank', sectorIndex, bearing, rawDist, flankThresholdMetres, ageSeconds, inCurrentFov)
    }
    if (checkRightFlank && bearing >= -flankMaxBearingDeg && bearing <= -flankMinBearingDeg) {
      consider('right_flank', sectorIndex, bearing, rawDist, flankThresholdMetres, ageSeconds, inCurrentFov)
    }
  }

  return worst
}

export interface PreDispatchTranslationObstacleBlock {
  arc: 'front' | 'rear'
  clearanceMetres: number
  thresholdMetres: number
  bearingDeg?: number
  openTurnDirection?: 'left' | 'right'
  reason: 'forward_obstacle_too_close' | 'rear_obstacle_too_close'
  error: string
}

/**
 * Evaluates pre-dispatch `< 0.35 m` forward or rear obstacle clearance before
 * admitting translational locomotion (`walk(forward)`, `walk(backward)`, or `approach`).
 */
export function evaluatePreDispatchTranslationObstacle(
  measurementOrPosition: EnvironmentLocomotionMeasurement | EnvironmentLocomotionMeasurement['position'] | Record<string, unknown> | null | undefined,
  direction: 'forward' | 'back',
  now = Date.now(),
): PreDispatchTranslationObstacleBlock | null {
  if (!measurementOrPosition || typeof measurementOrPosition !== 'object') return null
  const record = measurementOrPosition as Record<string, any>
  const position = (record.position && typeof record.position === 'object'
    ? record.position
    : record) as EnvironmentLocomotionMeasurement['position']

  let bestDist: number | null = null
  let bestBearing: number | undefined
  let openTurnDirection: 'left' | 'right' | undefined

  if (direction === 'forward' && hasFreshDepthSpatial(position, now)) {
    const grid = summarizeDepthSpatialClearance(position)
    if (grid) {
      const fwd = effectiveForwardClearanceMetres(grid)
      if (Number.isFinite(fwd) && fwd < PRE_DISPATCH_TRANSLATION_CLEARANCE_METRES) {
        bestDist = fwd
        openTurnDirection = grid.openTurnDirection
      }
    }
  }

  const ring = extractEgocentricObstacleRing(measurementOrPosition)
  if (ring) {
    for (const raw of ring.sectors) {
      if (!raw || typeof raw !== 'object') continue
      const rawBearing = (raw as Record<string, unknown>).centerBearingDeg
      const rawDist = (raw as Record<string, unknown>).distanceMetres
      const rawAge = (raw as Record<string, unknown>).ageSeconds
      if (typeof rawBearing !== 'number' || !Number.isFinite(rawBearing)) continue
      if (typeof rawDist !== 'number' || !Number.isFinite(rawDist) || rawDist <= 0) continue
      if (
        rawAge !== null
        && rawAge !== undefined
        && (typeof rawAge !== 'number' || !Number.isFinite(rawAge) || rawAge < 0 || rawAge > MAX_RING_SECTOR_AGE_SECONDS)
      ) {
        continue
      }
      const bearing = normalizeSignedBearingDeg(rawBearing)
      const inArc = direction === 'forward'
        ? (bearing >= -35 && bearing <= 35)
        : (Math.abs(bearing) >= 135)
      if (!inArc) continue
      if (rawDist < PRE_DISPATCH_TRANSLATION_CLEARANCE_METRES && (bestDist === null || rawDist < bestDist)) {
        bestDist = rawDist
        bestBearing = bearing
      }
    }
  }

  if (bestDist === null) return null
  const rounded = Number(bestDist.toFixed(2))
  if (direction === 'forward') {
    const turnHint = openTurnDirection ? ` (suggestedTurn=${openTurnDirection})` : ''
    const bearingNote = bestBearing !== undefined ? `, bearing=${formatBearingDeg(bestBearing)}` : ''
    return {
      arc: 'front',
      clearanceMetres: rounded,
      thresholdMetres: PRE_DISPATCH_TRANSLATION_CLEARANCE_METRES,
      ...(bestBearing !== undefined ? { bearingDeg: bestBearing } : {}),
      ...(openTurnDirection ? { openTurnDirection } : {}),
      reason: 'forward_obstacle_too_close',
      error: `Forward path blocked at ${rounded.toFixed(2)}m (< ${PRE_DISPATCH_TRANSLATION_CLEARANCE_METRES.toFixed(2)}m pre-dispatch clearance${bearingNote})${turnHint}; rotate in place toward open space instead of walking forward.`,
    }
  }
  const bearingNote = bestBearing !== undefined ? ` (bearing=${formatBearingDeg(bestBearing)})` : ''
  return {
    arc: 'rear',
    clearanceMetres: rounded,
    thresholdMetres: PRE_DISPATCH_TRANSLATION_CLEARANCE_METRES,
    ...(bestBearing !== undefined ? { bearingDeg: bestBearing } : {}),
    reason: 'rear_obstacle_too_close',
    error: `Rear path blocked in egocentric obstacle ring at ${rounded.toFixed(2)}m (< ${PRE_DISPATCH_TRANSLATION_CLEARANCE_METRES.toFixed(2)}m${bearingNote}); rotate in place instead of backing up.`,
  }
}
