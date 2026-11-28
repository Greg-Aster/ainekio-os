import { createHash } from 'node:crypto'
import type { ExecutionEvent } from './types.js'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  const entries = Object.keys(value as Record<string, unknown>)
    .sort()
    .filter(key => !['actionId', 'decidedAt', 'timestamp', 'id', 'requestId', 'observedAt'].includes(key))
    .map(key => `${JSON.stringify(key)}:${canonicalJson((value as Record<string, unknown>)[key])}`)
  return `{${entries.join(',')}}`
}

export function hashStepSignature(value: unknown): string {
  const normalized = typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim().toLowerCase()
    : canonicalJson(value)
  return createHash('sha256').update(normalized).digest('hex').slice(0, 16)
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
  for (const event of events) {
    if (event.kind === 'physical_result' && event.actionId && isPlainRecord(event.payload)) {
      const feedback = isPlainRecord(event.payload.feedback) ? event.payload.feedback : null
      const moved = typeof feedback?.movedMetres === 'number' ? Math.abs(feedback.movedMetres) : null
      const progressed = feedback?.type === 'completed' && (moved === null || moved >= 0.05)
      actionOutcomes.set(event.actionId, progressed)
    }
  }

  const acceptedActions = events.filter(event => event.kind === 'action_accepted' && isPlainRecord(event.payload))
  if (acceptedActions.length >= maxIdenticalRepeats) {
    const tail = acceptedActions.slice(-maxIdenticalRepeats)
    const sigs = tail.map(event => hashStepSignature((event.payload as Record<string, unknown>).action))
    const allSame = sigs.every(sig => sig === sigs[0])
    const noneProgressed = tail.every(event => !event.actionId || actionOutcomes.get(event.actionId) !== true)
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
