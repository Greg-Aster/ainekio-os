import type { ExecutionEvent } from '../durable-execution/types.js'
import type { ProviderMessage } from '../providers/types.js'
import { deriveRobotPostureStance } from './posture-intent.js'
import type { EnvironmentObservation } from './types.js'

export interface LiveBodyEventNotice {
  event_id: string
  kind: string
  rotation_dps?: number
  acceleration_change_g?: number
  tilt_degrees?: number
  unexpected_tilt_degrees?: number
  timestamp: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function roundTenths(val: unknown): number | undefined {
  if (typeof val !== 'number' || !Number.isFinite(val)) return undefined
  const rounded = Math.round(val * 10) / 10
  return Object.is(rounded, -0) ? 0 : rounded
}

function roundHundredths(val: unknown): number | undefined {
  if (typeof val !== 'number' || !Number.isFinite(val)) return undefined
  const rounded = Math.round(val * 100) / 100
  return Object.is(rounded, -0) ? 0 : rounded
}

function eulerFromQuaternionWxyz(q: unknown): { roll_deg: number; pitch_deg: number; yaw_deg: number } | null {
  if (!Array.isArray(q) || q.length !== 4 || !q.every(v => typeof v === 'number' && Number.isFinite(v))) {
    return null
  }
  const [w, x, y, z] = q as [number, number, number, number]
  const norm = Math.hypot(w, x, y, z)
  if (!(norm > 1e-8)) return null
  const nw = w / norm, nx = x / norm, ny = y / norm, nz = z / norm
  const roll = Math.atan2(2 * (nw * nx + ny * nz), 1 - 2 * (nx * nx + ny * ny)) * (180 / Math.PI)
  const sinp = Math.max(-1, Math.min(1, 2 * (nw * ny - nz * nx)))
  const pitch = Math.asin(sinp) * (180 / Math.PI)
  const yaw = Math.atan2(2 * (nw * nz + nx * ny), 1 - 2 * (ny * ny + nz * nz)) * (180 / Math.PI)
  return {
    roll_deg: roundTenths(roll) ?? 0,
    pitch_deg: roundTenths(pitch) ?? 0,
    yaw_deg: roundTenths(yaw) ?? 0,
  }
}

/**
 * Projects a raw `body_event` payload for the model's initial user envelope:
 * preserves attributed event kind, dynamics, attitude, derived stance, and named
 * faulted joints while stripping raw 12-servo `raw_adc` / `signal_millivolts` /
 * `sampled_us` telemetry blobs.
 */
export function compactBodyEventForEnvelope(rawBodyEvent: Record<string, unknown>): Record<string, unknown> {
  const data = isRecord(rawBodyEvent.data) ? rawBodyEvent.data : rawBodyEvent
  const kind = (typeof rawBodyEvent.kind === 'string' && rawBodyEvent.kind.trim())
    || (typeof data.kind === 'string' && data.kind.trim())
    || (typeof rawBodyEvent.name === 'string' && rawBodyEvent.name.trim())
    || ''
  const eventId = (typeof rawBodyEvent.event_id === 'string' && rawBodyEvent.event_id.trim())
    || (typeof rawBodyEvent.eventId === 'string' && rawBodyEvent.eventId.trim())
    || (typeof data.event_id === 'string' && data.event_id.trim())
    || undefined
  const reason = (typeof data.reason === 'string' && data.reason.trim())
    || (typeof rawBodyEvent.reason === 'string' && rawBodyEvent.reason.trim())
    || undefined
  const rotationDps = roundHundredths(data.rotation_dps ?? rawBodyEvent.rotation_dps ?? rawBodyEvent.rotationDps)
  const accelG = roundHundredths(
    data.acceleration_change_g ?? rawBodyEvent.acceleration_change_g ?? rawBodyEvent.accelerationChangeG,
  )
  const tiltDeg = roundHundredths(data.tilt_degrees ?? rawBodyEvent.tilt_degrees ?? rawBodyEvent.tiltDegrees)
  const unexpectedTiltDeg = roundHundredths(
    data.unexpected_tilt_degrees ?? rawBodyEvent.unexpected_tilt_degrees ?? rawBodyEvent.unexpectedTiltDegrees,
  )

  const imuSource = isRecord(data.imu)
    ? data.imu
    : (isRecord(rawBodyEvent.imu) ? rawBodyEvent.imu : null)
  const attitudeSource = isRecord(imuSource?.attitude) ? imuSource!.attitude : imuSource
  let rollDeg = roundTenths(attitudeSource?.roll_deg ?? attitudeSource?.roll ?? attitudeSource?.rollDeg)
  let pitchDeg = roundTenths(attitudeSource?.pitch_deg ?? attitudeSource?.pitch ?? attitudeSource?.pitchDeg)
  let yawDeg = roundTenths(attitudeSource?.yaw_deg ?? attitudeSource?.yaw ?? attitudeSource?.yawDeg)
  if (rollDeg === undefined && pitchDeg === undefined && yawDeg === undefined && imuSource) {
    const derived = eulerFromQuaternionWxyz(
      attitudeSource?.orientation_wxyz ?? imuSource.orientation_wxyz ?? attitudeSource?.quaternion,
    )
    if (derived) {
      rollDeg = derived.roll_deg
      pitchDeg = derived.pitch_deg
      yawDeg = derived.yaw_deg
    }
  }
  const imu: Record<string, number> = {
    ...(rollDeg !== undefined ? { roll_deg: rollDeg } : {}),
    ...(pitchDeg !== undefined ? { pitch_deg: pitchDeg } : {}),
    ...(yawDeg !== undefined ? { yaw_deg: yawDeg } : {}),
  }
  const stance = imuSource ? deriveRobotPostureStance(imuSource, false) : undefined

  const rawJoints = Array.isArray(data.joints)
    ? data.joints
    : (Array.isArray(rawBodyEvent.joints) ? rawBodyEvent.joints : null)
  const faultedJoints = rawJoints
    ? rawJoints
        .filter(isRecord)
        .slice(0, 12)
        .map(j => ({
          ...(typeof j.id === 'number' && Number.isInteger(j.id) ? { id: j.id } : {}),
          ...(typeof j.name === 'string' && j.name.trim() ? { name: j.name.trim() } : {}),
          ...(Array.isArray(j.reasons)
            ? { reasons: j.reasons.filter((r): r is string => typeof r === 'string' && Boolean(r.trim())) }
            : {}),
        }))
        .filter(j => Boolean(j.name || j.id !== undefined))
    : undefined

  const jointMask = typeof data.joint_mask === 'number' && Number.isFinite(data.joint_mask)
    ? data.joint_mask
    : (typeof rawBodyEvent.joint_mask === 'number' && Number.isFinite(rawBodyEvent.joint_mask)
        ? rawBodyEvent.joint_mask
        : undefined)
  const stallMask = typeof data.stall_mask === 'number' && Number.isFinite(data.stall_mask)
    ? data.stall_mask
    : (typeof rawBodyEvent.stall_mask === 'number' && Number.isFinite(rawBodyEvent.stall_mask)
        ? rawBodyEvent.stall_mask
        : undefined)
  const timestamp = (typeof rawBodyEvent.timestamp === 'string' && rawBodyEvent.timestamp.trim())
    || (typeof data.timestamp === 'string' && data.timestamp.trim())
    || undefined

  const hasNestedData = isRecord(rawBodyEvent.data)
  const compactDetails: Record<string, unknown> = {
    ...(kind ? { kind } : {}),
    ...(reason ? { reason } : {}),
    ...(rotationDps !== undefined ? { rotation_dps: rotationDps } : {}),
    ...(accelG !== undefined ? { acceleration_change_g: accelG } : {}),
    ...(tiltDeg !== undefined ? { tilt_degrees: tiltDeg } : {}),
    ...(unexpectedTiltDeg !== undefined ? { unexpected_tilt_degrees: unexpectedTiltDeg } : {}),
    ...(Object.keys(imu).length > 0 ? { attitude: imu } : {}),
    ...(stance ? { stance } : {}),
    ...(jointMask !== undefined ? { joint_mask: jointMask } : {}),
    ...(stallMask !== undefined ? { stall_mask: stallMask } : {}),
    ...(faultedJoints && faultedJoints.length > 0 ? { faulted_joints: faultedJoints } : {}),
    ...(timestamp ? { timestamp } : {}),
  }
  if (hasNestedData) {
    return {
      ...(eventId ? { event_id: eventId } : {}),
      ...(kind ? { kind } : {}),
      data: compactDetails,
    }
  }
  return {
    ...(eventId ? { event_id: eventId } : {}),
    ...compactDetails,
  }
}

/**
 * All physical body events (`wake`, `tipped`, `rapid_movement`, `servo_stall`, and custom
 * body events) route into unified `Environment Mode` (`origin: "body_event"`).
 */
export function resolveBodyEventGraph(_observation: EnvironmentObservation): 'environment' {
  return 'environment'
}

export function collectSurfacedBodyEventIds(messages: readonly ProviderMessage[]): Set<string> {
  const ids = new Set<string>()
  for (const msg of messages) {
    if (msg.role !== 'tool') continue
    const rawText = typeof msg.content === 'string'
      ? msg.content
      : Array.isArray(msg.content)
        ? (msg.content.find(part => part.type === 'text') as { text?: string } | undefined)?.text ?? ''
        : ''
    if (!rawText.includes('live_body_events')) continue
    try {
      const parsed = JSON.parse(rawText) as Record<string, unknown>
      if (Array.isArray(parsed.live_body_events)) {
        for (const entry of parsed.live_body_events) {
          if (isRecord(entry) && typeof entry.event_id === 'string' && entry.event_id) {
            ids.add(entry.event_id)
          }
        }
      }
    } catch {
      // Ignore non-JSON tool payloads.
    }
  }
  return ids
}

export function extractLiveBodyEvent(event: ExecutionEvent): LiveBodyEventNotice | null {
  if (event.kind !== 'body_event') return null
  const payload = isRecord(event.payload) ? event.payload : {}
  const rawBodyEvent = isRecord(payload.bodyEvent) ? payload.bodyEvent : payload
  const data = isRecord(rawBodyEvent.data) ? rawBodyEvent.data : payload
  const kind = typeof payload.kind === 'string' && payload.kind.trim()
    ? payload.kind.trim()
    : (typeof data.kind === 'string' && data.kind.trim() ? data.kind.trim() : '')
  if (!kind) return null
  const round2 = (val: unknown): number | undefined =>
    typeof val === 'number' && Number.isFinite(val) ? Number(val.toFixed(2)) : undefined
  const rotationDps = round2(data.rotation_dps ?? payload.rotationDps)
  const accelG = round2(data.acceleration_change_g ?? payload.accelerationChangeG)
  const tiltDeg = round2(data.tilt_degrees ?? payload.tiltDegrees)
  const unexpectedTiltDeg = round2(data.unexpected_tilt_degrees ?? payload.unexpectedTiltDegrees)
  const timestamp = typeof payload.timestamp === 'string' && payload.timestamp.trim()
    ? payload.timestamp.trim()
    : (typeof event.createdAt === 'number' ? new Date(event.createdAt).toISOString() : new Date().toISOString())
  return {
    event_id: event.eventId,
    kind,
    ...(rotationDps !== undefined ? { rotation_dps: rotationDps } : {}),
    ...(accelG !== undefined ? { acceleration_change_g: accelG } : {}),
    ...(tiltDeg !== undefined ? { tilt_degrees: tiltDeg } : {}),
    ...(unexpectedTiltDeg !== undefined ? { unexpected_tilt_degrees: unexpectedTiltDeg } : {}),
    timestamp,
  }
}
