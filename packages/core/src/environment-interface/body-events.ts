import type { ExecutionEvent } from '../durable-execution/types.js'
import type { ProviderMessage } from '../providers/types.js'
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
