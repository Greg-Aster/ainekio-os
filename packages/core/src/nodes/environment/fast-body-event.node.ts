import { openExecutionStore } from '../../durable-execution/storage.js'
import type { DispatchRecord } from '../../durable-execution/types.js'
import { defineNode, NodeInputValidationError } from '../types.js'
import { fastBodyEventContextSchema, fastBodyEventResponseSchema } from './fast-body-event.schemas.js'

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function recentReactionLimit(value: unknown): number {
  const parsed = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(parsed) ? Math.max(0, Math.min(20, Math.trunc(parsed))) : 6
}

function normalizePhraseKey(speech: string): string {
  return speech.trim().replace(/\s+/g, ' ').toLowerCase()
}

function positiveRounded(value: unknown, decimals: number): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  const factor = 10 ** decimals
  return Math.round(value * factor) / factor
}

function formatJointLabel(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const cleaned = raw.trim().replace(/_/g, ' ').replace(/\s+/g, ' ')
  return cleaned || null
}

function extractActiveMotionCommand(motion: unknown): string | undefined {
  if (!motion || typeof motion !== 'object') return undefined
  const record = motion as Record<string, unknown>
  const phase = typeof record.phase === 'string' ? record.phase : ''
  if (!['entry', 'motion', 'replanning', 'hold'].includes(phase)) return undefined
  const command = typeof record.command === 'string' && record.command.trim()
    ? record.command.trim()
    : typeof record.activity === 'string' && record.activity.trim() && record.activity !== 'idle'
      ? record.activity.trim()
      : ''
  return command || undefined
}

function extractFastReactionSpeech(dispatches: DispatchRecord[]): { speech: string; timestamp?: number } | null {
  for (const effect of dispatches) {
    if (effect.status === 'cancelled') continue
    if (effect.kind === 'conversation_feed') {
      const payload = effect.payload as { content?: unknown; timestamp?: unknown } | null
      if (typeof payload?.content === 'string' && payload.content.trim()) {
        return { speech: payload.content, ...(typeof payload.timestamp === 'number' ? { timestamp: payload.timestamp } : {}) }
      }
    }
    if (effect.kind === 'local_tts') {
      const payload = effect.payload as { text?: unknown } | null
      if (typeof payload?.text === 'string' && payload.text.trim()) return { speech: payload.text }
    }
    if (effect.kind === 'coordinator_work') {
      const payload = effect.payload as { handler?: unknown; input?: { text?: unknown } } | null
      if (payload?.handler === 'tts.robot-speech' && typeof payload.input?.text === 'string' && payload.input.text.trim()) {
        return { speech: payload.input.text }
      }
    }
  }
  return null
}

/**
 * Reads up to `limit` deduplicated recent Fast Body Event spoken lines so a
 * previously repeated utterance cannot fill multiple slots or act as a few-shot
 * input->output pattern across distinct event kinds.
 */
export function readRecentFastBodyReactionPhrases(username: string, limit: number, currentExecutionId?: string): string[] {
  if (!username || limit <= 0) return []
  const store = openExecutionStore(username)
  try {
    const phrases: string[] = []
    const seen = new Set<string>()
    let scanned = 0
    const maxScan = Math.max(limit * 8, 40)
    for (const record of store.iterateNodeExecutions(username, 'fast_body_event_response', true)) {
      if (record.executionId === currentExecutionId || record.cancelledAt !== null) continue
      if (++scanned > maxScan) break
      const extracted = extractFastReactionSpeech(store.dispatches(record.executionId))
      if (!extracted) continue
      const trimmed = extracted.speech.trim()
      const key = normalizePhraseKey(trimmed)
      if (!key || seen.has(key)) continue
      seen.add(key)
      phrases.push(trimmed)
      if (phrases.length >= limit) break
    }
    return phrases.reverse()
  } finally { store.close() }
}

function buildCompactEventDetails(kind: string, data: Record<string, unknown>): Record<string, unknown> {
  if (kind === 'tipped') {
    const tiltDegrees = positiveRounded(data.unexpected_tilt_degrees ?? data.tilt_degrees, 1)
    const activeMotion = extractActiveMotionCommand(data.motion)
    return {
      ...(tiltDegrees !== undefined ? { tilt_degrees: tiltDegrees } : {}),
      ...(activeMotion ? { active_motion: activeMotion } : {}),
    }
  }
  if (kind === 'rapid_movement') {
    const accelG = positiveRounded(data.acceleration_change_g, 2)
    const rotationDps = positiveRounded(data.rotation_dps, 1)
    const tiltDegrees = positiveRounded(data.tilt_degrees, 1)
    return {
      ...(accelG !== undefined ? { acceleration_change_g: accelG } : {}),
      ...(rotationDps !== undefined ? { rotation_dps: rotationDps } : {}),
      ...(tiltDegrees !== undefined && tiltDegrees >= 15 ? { tilt_degrees: tiltDegrees } : {}),
    }
  }
  if (kind === 'servo_stall') {
    const joints = data.joints
    const stalledJointNames = Array.isArray(joints)
      ? joints
          .map(item => (item && typeof item === 'object' ? formatJointLabel((item as Record<string, unknown>).name) : null))
          .filter((name): name is string => Boolean(name))
      : []
    const stoppedCommands = Array.isArray(data.stopped_commands)
      ? data.stopped_commands.filter((cmd): cmd is string => typeof cmd === 'string' && cmd.trim().length > 0)
      : []
    const hasExplicitStopped = typeof data.motion_stopped === 'boolean'
    const hasSequence = typeof data.command_sequence === 'number' && Number.isFinite(data.command_sequence)
    const motionStopped = hasExplicitStopped
      ? data.motion_stopped
      : stoppedCommands.length > 0
        ? true
        : hasSequence
          ? (data.command_sequence as number) > 0
          : undefined
    return {
      ...(joints !== undefined ? { joints } : {}),
      ...(stalledJointNames.length > 0 ? { stalled_joint_names: stalledJointNames } : {}),
      ...(data.reason !== undefined ? { reason: data.reason } : {}),
      ...(data.outputs_released !== undefined ? { outputs_released: data.outputs_released } : {}),
      ...(data.release_error !== undefined ? { release_error: data.release_error } : {}),
      ...(motionStopped === true ? { motion_stopped: true } : {}),
      ...(stoppedCommands.length > 0 ? { stopped_commands: stoppedCommands } : {}),
    }
  }
  return {}
}

export const fastBodyEventContextNode = defineNode({
  ...fastBodyEventContextSchema,
  async execute(_inputs, context, properties) {
    const observation = context.environmentObservation
    const event = observation?.state?.bodyEvent
    if (!event) throw new Error('Fast Body Event Context requires an attributed body event')
    const data = (event.data && typeof event.data === 'object' ? event.data : {}) as Record<string, unknown>
    const kind = String(data.kind ?? '')
    const prompts: Record<string, unknown> = {
      tipped: properties?.tippedPrompt,
      rapid_movement: properties?.rapidMovementPrompt,
      servo_stall: properties?.motorStallPrompt,
    }
    const systemPrompt = kind && !FORBIDDEN_OBJECT_KEYS.has(kind) && Object.hasOwn(prompts, kind)
      ? prompts[kind]
      : undefined
    if (typeof systemPrompt !== 'string' || !systemPrompt.trim()) {
      throw new Error('Fast Body Event Context requires its reaction prompt')
    }
    const username = typeof context.username === 'string' ? context.username.trim() : ''
    const avoidRepeatingPhrases = readRecentFastBodyReactionPhrases(
      username, recentReactionLimit(properties?.recentReactionLimit), context.graphExecution?.executionId)
    const details = buildCompactEventDetails(kind, data)
    return {
      event,
      eventKind: kind,
      sessionId: observation.sessionId,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: JSON.stringify({
          eventKind: kind,
          ...details,
          ...(avoidRepeatingPhrases.length ? { avoidRepeatingPhrases } : {}),
        }) },
      ],
      jsonSchema: {
        type: 'object', additionalProperties: false, required: ['speech'],
        properties: { speech: { type: 'string' } },
      },
    }
  },
})

export const fastBodyEventResponseNode = defineNode({
  ...fastBodyEventResponseSchema,
  async execute(inputs) {
    let response
    try { response = JSON.parse(inputs.response) }
    catch { throw new NodeInputValidationError('response', 'Body reaction must be JSON') }
    if (!response || typeof response.speech !== 'string') {
      throw new NodeInputValidationError('response', 'Body reaction requires speech')
    }
    return { speech: response.speech }
  },
})
