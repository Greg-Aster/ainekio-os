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

/**
 * Select the prior assessment eligible to supply baseline levels for the current mode.
 *
 * Semi-Auto accumulates signed deltas from 0% within the current Semi session only,
 * and Full-Auto only references prior decisions from the current Full session:
 * assessments from a different mode or predating `modeUpdatedAt` never bleed across
 * mode transitions or boots.
 */
export function resolveActivationBaseline(
  previous: ActivationAssessment | null,
  mode: AutonomyMode,
  modeUpdatedAt?: string,
): ActivationAssessment | null {
  if (!previous || mode === 'reactive') return null
  if (previous.mode !== mode) return null
  if (typeof modeUpdatedAt === 'string' && modeUpdatedAt.trim()) {
    const floorMs = Date.parse(modeUpdatedAt)
    if (Number.isFinite(floorMs)) {
      const assessedAtMs = Date.parse(previous.assessedAt)
      if (!Number.isFinite(assessedAtMs) || assessedAtMs < floorMs) {
        return null
      }
    }
  }
  const filteredLevels: ActivationAssessment['levels'] = {}
  for (const [operationId, entry] of Object.entries(previous.levels ?? {})) {
    if (entry && (!entry.mode || entry.mode === mode)) {
      filteredLevels[operationId] = entry
    }
  }
  if (Object.keys(filteredLevels).length === Object.keys(previous.levels ?? {}).length) {
    return previous
  }
  return { ...previous, levels: filteredLevels }
}
