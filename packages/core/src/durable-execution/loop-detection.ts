import { createHash } from 'node:crypto'
import type { ExecutionEvent } from './types.js'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function canonicalJson(value: unknown): string {
  if (value === undefined) return 'null'
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .filter(key => !['actionId', 'decidedAt', 'timestamp', 'id', 'requestId', 'observedAt', 'createdAt', 'timing'].includes(key))
    .filter(key => {
      const entry = (value as Record<string, unknown>)[key]
      return entry !== undefined && typeof entry !== 'function' && typeof entry !== 'symbol'
    })
    .map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
  return `{${entries.join(',')}}`
}

export function hashStepSignature(value: unknown): string {
  const normalized = typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim().toLowerCase()
    : canonicalJson(value)
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16)
}

function finiteNumber(...candidates: unknown[]): number | null {
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return Math.abs(candidate)
  }
  return null
}

function feedbackProgressed(feedback: Record<string, unknown> | null): boolean {
  if (!feedback || feedback.type !== 'completed') return false
  const data = isPlainRecord(feedback.data) ? feedback.data : null
  const progress = isPlainRecord(data?.progress)
    ? data.progress
    : isPlainRecord(feedback.progress)
      ? feedback.progress
      : null
  if (data?.stalled === true || progress?.stalled === true
    || Boolean(data?.stalledReason || progress?.stalledReason)) {
    return false
  }
  const moved = finiteNumber(
    feedback.movedMetres,
    data?.movedMetres,
    data?.distanceMetres,
    progress?.movedMetres,
  )
  const rotated = finiteNumber(
    feedback.rotatedDegrees,
    feedback.turnedDegrees,
    data?.rotatedDegrees,
    data?.turnedDegrees,
    progress?.rotatedDegrees,
    progress?.turnedDegrees,
  )
  if (moved !== null || rotated !== null) {
    return (moved !== null && moved >= 0.05) || (rotated !== null && rotated >= 5)
  }
  return true
}

export interface LoopGuardAssessment {
  blocked: boolean
  repeatCount: number
  signature: string
  reason?: string
}

/**
 * Deterministic Gemini-CLI-style loop detector over durable execution events.
 * Prevents iterative objective loops from repeating identical unprogressing
 * actions or instructions indefinitely without arbitrary wall-clock cutoffs.
 */
export function evaluateExecutionLoopGuard(
  events: ExecutionEvent[],
  nextContinuation?: Record<string, unknown> | null,
  maxIdenticalRepeats = 3,
): LoopGuardAssessment {
  const nextDecision = isPlainRecord(nextContinuation?.robotOperatorContext)
    && isPlainRecord(nextContinuation.robotOperatorContext.plannerDecision)
    ? nextContinuation.robotOperatorContext.plannerDecision
    : null
  const nextInstruction = typeof nextDecision?.instruction === 'string'
    ? nextDecision.instruction.replace(/\s+/g, ' ').trim()
    : ''

  // 1. Check consecutive identical failed/incomplete physical actions in durable history.
  const actionOutcomes = new Map<string, boolean>()
  const actionsByActionId = new Map<string, unknown>()
  for (const event of events) {
    if (!isPlainRecord(event.payload)) continue
    if (event.kind === 'physical_result' && event.actionId) {
      const feedback = isPlainRecord(event.payload.feedback) ? event.payload.feedback : null
      actionOutcomes.set(event.actionId, feedbackProgressed(feedback))
      if (event.payload.action !== undefined) {
        actionsByActionId.set(event.actionId, event.payload.action)
      }
    } else if (event.kind === 'action_accepted' && event.actionId && event.payload.action !== undefined) {
      if (!actionsByActionId.has(event.actionId)) {
        actionsByActionId.set(event.actionId, event.payload.action)
      }
    }
  }

  const actionAttempts: Array<{ actionId?: string; action: unknown }> = []
  const seenActionIds = new Set<string>()
  for (const event of events) {
    if ((event.kind !== 'action_accepted' && event.kind !== 'physical_result') || !isPlainRecord(event.payload)) {
      continue
    }
    if (event.actionId) {
      if (seenActionIds.has(event.actionId)) continue
      const action = actionsByActionId.get(event.actionId)
      if (action === undefined) continue
      seenActionIds.add(event.actionId)
      actionAttempts.push({ actionId: event.actionId, action })
    } else if (event.payload.action !== undefined) {
      actionAttempts.push({ action: event.payload.action })
    }
  }

  if (actionAttempts.length >= maxIdenticalRepeats) {
    const tail = actionAttempts.slice(-maxIdenticalRepeats)
    const sigs = tail.map(attempt => hashStepSignature(attempt.action))
    const allSame = sigs.every(sig => sig === sigs[0])
    const noneProgressed = tail.every(attempt => !attempt.actionId || actionOutcomes.get(attempt.actionId) !== true)
    if (allSame && noneProgressed) {
      return {
        blocked: true,
        repeatCount: maxIdenticalRepeats,
        signature: sigs[0],
        reason: `Loop guard stopped repetition after ${maxIdenticalRepeats} identical non-progressing actions (${sigs[0]})`,
      }
    }
  }

  // 2. Check consecutive identical continuation instructions without intervening action progress.
  if (nextInstruction) {
    const targetSig = hashStepSignature(nextInstruction)
    let consecutive = 1
    for (let idx = events.length - 1; idx >= 0; idx -= 1) {
      const ev = events[idx]
      if (ev.kind === 'physical_result' && ev.actionId && actionOutcomes.get(ev.actionId) === true) {
        break
      }
      if (ev.kind === 'autonomy_trigger' && isPlainRecord(ev.payload)
        && isPlainRecord(ev.payload.robotOperatorContext)
        && isPlainRecord(ev.payload.robotOperatorContext.plannerDecision)) {
        const prevInst = ev.payload.robotOperatorContext.plannerDecision.instruction
        if (typeof prevInst === 'string' && hashStepSignature(prevInst) === targetSig) {
          consecutive += 1
        } else {
          break
        }
      }
    }
    if (consecutive > maxIdenticalRepeats) {
      return {
        blocked: true,
        repeatCount: consecutive,
        signature: targetSig,
        reason: `Loop guard stopped identical continuation instruction repeated ${consecutive} times without physical progress`,
      }
    }
    return { blocked: false, repeatCount: consecutive, signature: targetSig }
  }

  return { blocked: false, repeatCount: 0, signature: '' }
}
