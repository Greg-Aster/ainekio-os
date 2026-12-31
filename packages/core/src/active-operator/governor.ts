import {
  isDesireStatus,
  recommendedOperationForStatus,
} from '../agency/lifecycle-policy.js'
import { loadBufferForUser } from '../buffers/conversation-buffer.js'
import { openExecutionStore } from '../durable-execution/storage.js'
import type { ExecutionStore } from '../durable-execution/store.js'
import type {
  ParallelReflexExecutionResult,
  ResumedObjectiveIntention,
} from '../environment-interface/parallel-reflex.js'
import type { EnvironmentObservation } from '../environment-interface/types.js'
import { isInnerMonologueSpeechAction } from '../nodes/output/robot-buffer.node.js'
import type { RobotAutonomyActivityRecord } from '../nodes/robot-operator/autonomy-activity-history.node.js'
import { readActiveQueueItems } from '../queue/queue-persister.js'
import type { QueuedTask } from '../queue/types.js'
import { getQueueManager } from '../queue/unified-queue-manager.js'
import {
  matchesEmbodiedScope,
  resolveExecutionEmbodiedScope,
  resolveObservationRobotId,
} from '../subconscious-governor/foreground-mind.js'
import type {
  CueRecalledDesire,
  DriveChannelId,
  SubconsciousHeadsOutput,
  SubconsciousSituationPacket,
} from '../subconscious-governor/types.js'

/**
 * Finite background operations that cannot be steered mid-run and must not be
 * stacked in duplicate while an instance for the same user is already queued or running.
 * (`robot-autonomy-executor` remains eligible so Active Operator can steer an active
 * embodied execution via `target: { kind: 'execution', executionId }`.)
 */
export const NON_STEERABLE_AUTONOMY_OPERATIONS = new Set<string>([
  'reflector',
  'train-of-thought',
  'curiosity',
  'curiosity-researcher',
  'inner-curiosity',
  'daydreamer',
  'dreamer',
  'desire-agent',
  'mood',
  'sleep-workflow',
  'lora-trainer',
])

/**
 * Private inner-dialogue operations that examine existing conversation/memory state
 * without producing external observations or outward replies. Repeating the same
 * inner operation before any external/embodied evidence changes causes rumination loops.
 */
export const INNER_RUMINATION_OPERATIONS = new Set<string>([
  'reflector',
  'train-of-thought',
  'curiosity',
  'inner-curiosity',
  'daydreamer',
  'dreamer',
])

/**
 * Background Cortex operations that contend on the local 9B GPU lane and must
 * be suppressed while an embodied `Environment Mode` execution is active.
 */
export const EMBODIED_LANE_BACKGROUND_OPERATIONS = new Set<string>([
  'curiosity',
  'inner-curiosity',
  'curiosity-researcher',
  'daydreamer',
  'dreamer',
  'train-of-thought',
  'reflector',
  'mood',
])

const HANDLER_TO_OPERATION_ID: Record<string, string> = {
  'environment.observation': 'robot-autonomy-executor',
  'agent.reflector': 'reflector',
  'agent.train-of-thought': 'train-of-thought',
  'agent.curiosity-service': 'curiosity',
  'agent.curiosity-researcher': 'curiosity-researcher',
  'agent.inner-curiosity': 'inner-curiosity',
  'agent.daydreamer': 'daydreamer',
  'agent.dreamer': 'dreamer',
  'agent.desire-generator': 'desire-agent',
  'agent.desire-planner': 'desire-agent',
  'agency.desire-execute': 'desire-agent',
  'agency.desire-outcome-review': 'desire-agent',
  'agency.desire-checkin': 'desire-agent',
  'agent.mood': 'mood',
  'workflow.sleep': 'sleep-workflow',
  'agent.lora-trainer': 'lora-trainer',
}

const CONTROLLER_NODE_TYPES = new Set([
  'robot_autonomy_task_catalog',
  'active_operator_dispatch',
  'salience_governor',
  'robot_autonomy_controller_parser',
])

const EMBODIED_NODE_TYPES = new Set([
  'environment_event_request',
  'environment_active_task',
  'embodied_tool_dispatch',
  'embodied_tool_wait',
])

function isControllerAssessmentExecution(graphId: string | undefined, nodeVersions: Record<string, string> | undefined): boolean {
  if (nodeVersions && Object.keys(nodeVersions).some(type => CONTROLLER_NODE_TYPES.has(type))) return true
  const normalized = (graphId ?? '').trim().toLowerCase()
  return normalized === 'active operator' || normalized === 'robot-autonomy-controller'
}

function isEmbodiedEnvironmentExecution(
  store: ExecutionStore,
  executionId: string,
  graphId: string | undefined,
  nodeVersions: Record<string, string> | undefined,
): boolean {
  if (isControllerAssessmentExecution(graphId, nodeVersions)) {
    return false
  }
  if (mapGraphIdToOperationId(graphId, store, executionId) !== null) {
    return false
  }
  const normalizedGraph = (graphId ?? '').trim().toLowerCase()
  if (
    normalizedGraph === 'environment conversation mode'
    || normalizedGraph === 'environment-conversation'
    || normalizedGraph === 'environment-conversation-mode'
  ) {
    return false
  }
  const hasEmbodiedNodes = Boolean(nodeVersions && Object.keys(nodeVersions).some(type => EMBODIED_NODE_TYPES.has(type)))
  const isEnvironmentGraph = normalizedGraph === 'environment mode'
    || normalizedGraph === 'environment'
    || normalizedGraph === 'environment-mode'
  if (hasEmbodiedNodes || isEnvironmentGraph) {
    return true
  }
  return store.entryOrNull(executionId, ['context', 'cognitiveMode']) === 'environment'
}

function classifyActiveEmbodiedExecution(
  store: ExecutionStore,
  executionId: string,
  graphId: string | undefined,
  nodeVersions: Record<string, string> | undefined,
  waitingReason: string | undefined,
): { embodied: boolean; steerable: boolean } {
  if (isControllerAssessmentExecution(graphId, nodeVersions)) {
    return { embodied: false, steerable: false }
  }
  if (waitingReason === 'user_or_autonomy') {
    const resumePending = store.dispatches(executionId).some(effect =>
      effect.kind === 'graph_resume' && ['pending', 'admitted', 'accepted'].includes(effect.status))
    if (!resumePending) return { embodied: false, steerable: false }
  }
  if (!isEmbodiedEnvironmentExecution(store, executionId, graphId, nodeVersions)) {
    return { embodied: false, steerable: false }
  }
  const eventInputNodeId = store.entryOrNull(executionId, ['graph', 'scheduler', 'eventInputNodeId'])
  const steerable = Boolean(
    (typeof eventInputNodeId === 'string' && eventInputNodeId.trim())
    || (nodeVersions && 'environment_event_request' in nodeVersions),
  )
  return { embodied: true, steerable }
}

function mapGraphIdToOperationId(graphId: string | undefined, store?: ExecutionStore, executionId?: string): string | null {
  if (!graphId) return null
  const normalized = graphId.trim().toLowerCase()
  if (normalized.includes('train of thought') || normalized === 'train-of-thought') return 'train-of-thought'
  if (normalized.includes('reflector') || normalized === 'reflector-mode') return 'reflector'
  if (normalized.includes('mood') || normalized === 'mood-review') return 'mood'
  if (normalized.includes('desire')) return 'desire-agent'
  if (normalized.includes('curiosity')) {
    const mode = executionId && store
      ? store.entryOrNull(executionId, ['context', 'curiosityMode'])
      : null
    if (mode === 'inner') return 'inner-curiosity'
    if (mode === 'research') return 'curiosity-researcher'
    return 'curiosity'
  }
  if (normalized.includes('dreamer')) {
    const mode = executionId && store
      ? (store.entryOrNull(executionId, ['context', 'mode']) ?? store.entryOrNull(executionId, ['context', 'dreamerMode']))
      : null
    return mode === 'dream' ? 'dreamer' : 'daydreamer'
  }
  return null
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return raw
  if (typeof raw === 'string' && raw.trim()) {
    const numeric = Number(raw)
    if (Number.isFinite(numeric) && numeric > 0) return numeric
    const parsed = Date.parse(raw)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return null
}

export interface InFlightAutonomySnapshot {
  inFlightOperationIds: string[]
  localLlmInFlightCount: number
  autonomousInFlightCount: number
  activeExecutionIds: string[]
  steerableExecutionIds: string[]
}

export function collectInFlightAutonomyOperations(
  username: string, options?: { queueItems?: QueuedTask[]; store?: ExecutionStore },
): InFlightAutonomySnapshot {
  const normalizedUser = username.trim()
  if (!normalizedUser || normalizedUser === 'anonymous') {
    return { inFlightOperationIds: [], localLlmInFlightCount: 0, autonomousInFlightCount: 0, activeExecutionIds: [], steerableExecutionIds: [] }
  }
  const inMemoryTasks = options?.queueItems ? null : getQueueManager().getAllTasks()
  const tasks = options?.queueItems ?? (inMemoryTasks && inMemoryTasks.length > 0 ? inMemoryTasks : readActiveQueueItems())
  const inFlightOps = new Set<string>()
  const activeTaskExecutionIds = new Set<string>()
  let localLlmInFlightCount = 0
  let autonomousInFlightCount = 0

  for (const task of tasks) {
    if (!['queued', 'leased', 'waiting'].includes(task.state)) continue
    for (const id of [task.activeGraphExecutionId, task.durable?.executionId, task.input?.executionId, ...(Array.isArray(task.graphExecutions) ? task.graphExecutions : [])]) {
      if (typeof id === 'string' && id.trim()) activeTaskExecutionIds.add(id.trim())
    }
    if (task.handler === 'workflow.robot-autonomy-controller') continue
    if (task.resource === 'local-llm' || task.input?.usesLLM === true) localLlmInFlightCount += 1
    if (task.username !== normalizedUser) continue
    if (task.source === 'autonomy') autonomousInFlightCount += 1
    const candidateAgent = typeof task.metadata?.selectedAgent === 'string' && task.metadata.selectedAgent.trim()
      ? task.metadata.selectedAgent.trim()
      : typeof task.input?.agentId === 'string' && task.input.agentId.trim()
        ? task.input.agentId.trim()
        : HANDLER_TO_OPERATION_ID[task.handler] ?? ''
    if (candidateAgent && (NON_STEERABLE_AUTONOMY_OPERATIONS.has(candidateAgent) || candidateAgent === 'robot-autonomy-executor')) {
      inFlightOps.add(candidateAgent)
    }
  }

  const activeExecutionIds: string[] = []
  const steerableExecutionIds: string[] = []
  const nowMs = Date.now()
  const ownStore = options?.store ? null : openExecutionStore(normalizedUser)
  const store = options?.store ?? ownStore
  try {
    if (store) {
      for (const record of store.active(normalizedUser)) {
        if (!['running', 'waiting'].includes(record.status)) continue
        if (record.status === 'waiting' && record.waitingReason === 'attempt_failed') {
          const hasActiveLease = Boolean(record.owner && typeof record.leaseUntil === 'number' && record.leaseUntil > nowMs)
          if (!hasActiveLease && !activeTaskExecutionIds.has(record.executionId)) continue
        }
        const mapped = mapGraphIdToOperationId(record.definition?.graphId, store, record.executionId)
        if (mapped && NON_STEERABLE_AUTONOMY_OPERATIONS.has(mapped)) {
          inFlightOps.add(mapped)
          continue
        }
        const embodiedState = classifyActiveEmbodiedExecution(
          store, record.executionId, record.definition?.graphId, record.definition?.nodeVersions, record.waitingReason,
        )
        if (embodiedState.embodied) {
          activeExecutionIds.push(record.executionId)
          if (embodiedState.steerable) steerableExecutionIds.push(record.executionId)
        }
      }
    }
  } finally {
    ownStore?.close()
  }
  return {
    inFlightOperationIds: [...inFlightOps], localLlmInFlightCount, autonomousInFlightCount, activeExecutionIds, steerableExecutionIds,
  }
}

export function isAutonomyAgentInFlight(
  username: string,
  operationId: string,
  options?: { queueItems?: QueuedTask[]; store?: ExecutionStore },
): boolean {
  if (!NON_STEERABLE_AUTONOMY_OPERATIONS.has(operationId)) return false
  const snapshot = collectInFlightAutonomyOperations(username, options)
  return snapshot.inFlightOperationIds.includes(operationId)
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isAutonomousConversationBufferEntry(entry: { role?: string; meta?: unknown } | undefined): boolean {
  if (!entry || entry.role !== 'assistant' || !isRecordObject(entry.meta)) return false
  const meta = entry.meta
  if (meta.origin === 'autonomy' || meta.autonomy === true) return true
  if (meta.source === 'autonomy' || meta.source === 'parallel-reflex') return true
  if (meta.type === 'curiosity' || meta.isCuriosityQuestion === true) return true
  if (typeof meta.idempotencyKey === 'string' && meta.idempotencyKey.startsWith('curiosity:')) return true
  if (meta.dialogueSource === 'robot-autonomy-controller' || meta.dialogueSource === 'robot-wake-up'
    || meta.dialogueSource === 'curiosity' || meta.dialogueSource === 'inner-curiosity') return true
  if (isRecordObject(meta.embodiedTurn) && meta.embodiedTurn.origin === 'autonomy') return true
  if (isRecordObject(meta.taskLifecycle) && meta.taskLifecycle.source === 'autonomy') return true
  return false
}

function isSelfGeneratedRobotBufferEntry(entry: { meta?: unknown } | undefined): boolean {
  const meta = isRecordObject(entry?.meta) ? entry.meta : undefined
  const bridgeRecord = isRecordObject(meta?.bridgeRecord) ? meta.bridgeRecord : undefined
  const action = isRecordObject(bridgeRecord?.action) ? bridgeRecord.action : undefined
  if (isInnerMonologueSpeechAction(action)) return true
  if (action?.type === 'speak' || action?.type === 'faceExpression') return true
  if (bridgeRecord?.origin === 'autonomy') return true
  if (bridgeRecord?.source === 'autonomy' || bridgeRecord?.source === 'system') return true
  if (bridgeRecord?.commandSource === 'autonomy' || bridgeRecord?.commandSource === 'system') return true
  if (isRecordObject(action?.metadata)) {
    const actionSource = action.metadata.source ?? action.metadata.commandSource
    if (actionSource === 'autonomy' || actionSource === 'system') return true
  }
  const candidateTaskIds = [
    typeof action?.workItemId === 'string' ? action.workItemId : '',
    typeof bridgeRecord?.actionId === 'string' ? bridgeRecord.actionId : '',
    typeof meta?.actionId === 'string' ? meta.actionId : '',
  ].filter(Boolean)
  if (candidateTaskIds.length > 0) {
    try {
      const queue = getQueueManager()
      for (const taskId of candidateTaskIds) {
        const task = queue.getTask(taskId)
        if (task && (task.source === 'autonomy' || task.source === 'system')) return true
      }
    } catch {
      // Ignore queue lookup failures in isolated unit fixtures
    }
  }
  return false
}

const VISUAL_PERSON_TRACK_STALE_MS = 15_000
interface VisualPersonScopeState {
  activeTracks: Map<string, { firstSeenMs: number; lastSeenMs: number; recognizedKey: string | null }>
  lastArrivalMs: number | null
}
const visualPersonStateByScope = new Map<string, VisualPersonScopeState>()

function extractVisualPersonArrivalMs(scopeKey: string, observation: EnvironmentObservation | undefined, nowMs: number): number | null {
  if (!observation || !isRecordObject(observation.state)) return null
  const state = observation.state
  const body = isRecordObject(state.body) ? state.body : null
  if (body?.authenticated === false || body?.cameraReady === false) return null
  const candidates: number[] = []
  const pe = isRecordObject(observation.metadata?.perceptionEvent) ? observation.metadata.perceptionEvent : null
  if (pe) {
    const kind = String(pe.kind ?? pe.type ?? '').trim().toLowerCase()
    const label = String(pe.label ?? '').trim().toLowerCase()
    if (label === 'person' || kind.includes('person') || kind.includes('face') || pe.justAppeared === true) {
      const evTs = parseTimestampMs(pe.timestamp ?? observation.timestamp)
      if (evTs !== null && evTs <= nowMs + 5_000) candidates.push(evTs)
    }
  }
  const gateway = isRecordObject(state.gateway) ? state.gateway : null
  const robots = isRecordObject(gateway?.robots) ? gateway.robots : null
  const robotId = typeof body?.robotId === 'string' ? body.robotId : null
  const selectedRobot = isRecordObject(gateway?.selectedRobot) ? gateway.selectedRobot
    : (robotId && isRecordObject(robots?.[robotId]) ? (robots[robotId] as Record<string, unknown>) : null)
  const perc = isRecordObject(state.perception) ? state.perception
    : isRecordObject(state.recognition) ? state.recognition
    : isRecordObject(selectedRobot?.perception) ? selectedRobot.perception : null

  if (perc && Array.isArray(perc.objects)) {
    const observedMs = parseTimestampMs(perc.observedAt ?? observation.timestamp)
    const expiresMs = parseTimestampMs(perc.expiresAt)
    if (observedMs !== null && observedMs <= nowMs + 5_000 && (expiresMs === null || expiresMs >= observedMs)) {
      let scope = visualPersonStateByScope.get(scopeKey)
      if (!scope) {
        scope = { activeTracks: new Map(), lastArrivalMs: null }
        visualPersonStateByScope.set(scopeKey, scope)
      }
      for (const [k, trk] of scope.activeTracks.entries()) {
        if (observedMs < trk.firstSeenMs || Math.max(nowMs, observedMs) - trk.lastSeenMs > VISUAL_PERSON_TRACK_STALE_MS) scope.activeTracks.delete(k)
      }
      if (scope.lastArrivalMs !== null && observedMs < scope.lastArrivalMs) scope.lastArrivalMs = null
      const seenKeys = new Set<string>()
      let personIdx = 0
      for (const rawObj of perc.objects) {
        if (!isRecordObject(rawObj)) continue
        const label = typeof rawObj.label === 'string' ? rawObj.label.trim().toLowerCase() : ''
        const ident = isRecordObject(rawObj.identity) ? rawObj.identity : null
        const identState = typeof ident?.state === 'string' ? ident.state : ''
        if (label !== 'person' && identState !== 'face_match' && identState !== 'tracked') continue
        const recognizedId = (identState === 'face_match' || identState === 'tracked')
          ? String(ident?.personId ?? ident?.name ?? '').trim().toLowerCase() || null : null
        const rawTrackId = typeof rawObj.trackId === 'string' && rawObj.trackId.trim() ? rawObj.trackId.trim()
          : (typeof ident?.trackId === 'string' && ident.trackId.trim() ? ident.trackId.trim() : '')
        const trackKey = rawTrackId || (recognizedId ? `person:${recognizedId}` : `person-slot:${personIdx}`)
        personIdx += 1
        seenKeys.add(trackKey)
        const explicitMs = parseTimestampMs(rawObj.firstSeenAt ?? rawObj.appearedAt ?? rawObj.enteredAt)
        const arrivalMs = explicitMs !== null && explicitMs <= nowMs + 5_000 ? explicitMs : observedMs
        const prev = scope.activeTracks.get(trackKey)
        const freshIdentity = Boolean(prev && recognizedId && prev.recognizedKey !== recognizedId)
        if (!prev || rawObj.justAppeared === true || explicitMs !== null || freshIdentity) {
          scope.activeTracks.set(trackKey, { firstSeenMs: arrivalMs, lastSeenMs: observedMs, recognizedKey: recognizedId ?? prev?.recognizedKey ?? null })
          if (scope.lastArrivalMs === null || arrivalMs > scope.lastArrivalMs) scope.lastArrivalMs = arrivalMs
          candidates.push(arrivalMs)
        } else {
          prev.lastSeenMs = Math.max(prev.lastSeenMs, observedMs)
          candidates.push(prev.firstSeenMs)
        }
      }
      if (seenKeys.size === 0) scope.activeTracks.clear()
      else for (const k of [...scope.activeTracks.keys()]) if (!seenKeys.has(k)) scope.activeTracks.delete(k)
      if (scope.lastArrivalMs !== null && scope.lastArrivalMs <= nowMs + 5_000) candidates.push(scope.lastArrivalMs)
    }
  } else if (isRecordObject(state.spatialCuriosity) && Array.isArray(state.spatialCuriosity.trackedObjects)) {
    const obsMs = parseTimestampMs(observation.timestamp)
    for (const rawTrack of state.spatialCuriosity.trackedObjects) {
      if (!isRecordObject(rawTrack) || String(rawTrack.label ?? '').trim().toLowerCase() !== 'person') continue
      const explicitMs = parseTimestampMs(rawTrack.firstSeenAt ?? rawTrack.appearedAt ?? rawTrack.enteredAt)
      if (explicitMs !== null && explicitMs <= nowMs + 5_000) candidates.push(explicitMs)
      else if (rawTrack.justAppeared === true && obsMs !== null && obsMs <= nowMs + 5_000) candidates.push(obsMs)
    }
  }
  return candidates.length > 0 ? Math.max(...candidates) : null
}

/**
 * Computes the most recent external or user-initiated embodied evidence timestamp (ms):
 * - Human `conversation` buffer turns and non-autonomous companion replies,
 * - User-initiated `robot` action buffer entries (excluding self-generated autonomous/system commands, TTS, and expressions),
 * - Physical `bodyEvent` timestamp from Bridge observation,
 * - Fresh visual/camera person arrivals (`justAppeared` / newly detected or recognized person sightings).
 *
 * Excludes `inner` buffer entries and autonomous self-generated outputs so internal
 * reflections, parallel reflexes, and autonomous motor receipts never advance their
 * own external-evidence watermark or reset quiet-idle pacing.
 */
export function measureLatestExternalEvidenceMs(
  username: string | undefined,
  observation?: EnvironmentObservation,
  nowMs = Date.now(),
): number | null {
  const candidates: number[] = []
  const normalizedUser = typeof username === 'string' ? username.trim() : ''
  if (normalizedUser && normalizedUser !== 'anonymous') {
    for (const mode of ['conversation', 'robot'] as const) {
      try {
        const messages = loadBufferForUser(normalizedUser, mode).messages
        for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
          const entry = messages[idx]
          if (mode === 'conversation' && isAutonomousConversationBufferEntry(entry)) continue
          if (mode === 'robot' && isSelfGeneratedRobotBufferEntry(entry)) continue
          const ts = parseTimestampMs(entry?.timestamp)
          if (ts !== null && ts <= nowMs + 5_000) {
            candidates.push(ts)
            break
          }
        }
      } catch {
        // Ignore unreadable buffer in isolated fixtures
      }
    }
  }

  const bodyEventTs = parseTimestampMs(
    (observation?.state?.bodyEvent as Record<string, unknown> | undefined)?.timestamp,
  )
  if (bodyEventTs !== null && bodyEventTs <= nowMs + 5_000) candidates.push(bodyEventTs)

  const visualScopeKey = `${normalizedUser || 'anonymous'}:${observation?.sessionId ?? 'default'}`
  const visualPersonArrivalTs = extractVisualPersonArrivalMs(visualScopeKey, observation, nowMs)
  if (visualPersonArrivalTs !== null && visualPersonArrivalTs <= nowMs + 5_000) {
    candidates.push(visualPersonArrivalTs)
  }

  return candidates.length > 0 ? Math.max(...candidates) : null
}

function collectRecentCompletedInnerRuns(
  username: string,
  store: ExecutionStore | undefined,
  activity: RobotAutonomyActivityRecord[],
  sinceMs: number,
  candidateTaskIds?: ReadonlySet<string>,
  nowMs = Date.now(),
  innerCuriositySinceMs = sinceMs,
): Map<string, { count: number; latestAtMs: number }> {
  const stats = new Map<string, { count: number; latestAtMs: number }>()
  const floorForOp = (opId: string) => (opId === 'inner-curiosity' ? innerCuriositySinceMs : sinceMs)
  const recordRun = (opId: string, atMs: number) => {
    if (!INNER_RUMINATION_OPERATIONS.has(opId) || atMs <= floorForOp(opId)) return
    const prev = stats.get(opId)
    if (!prev) {
      stats.set(opId, { count: 1, latestAtMs: atMs })
    } else {
      prev.count += 1
      if (atMs > prev.latestAtMs) prev.latestAtMs = atMs
    }
  }

  for (const item of activity) {
    if (item.state !== 'completed' && item.state !== 'failed') continue
    const atMs = parseTimestampMs(item.completedAt ?? item.createdAt)
    if (atMs !== null && atMs <= nowMs + 5_000) recordRun(item.capabilityId, atMs)
  }

  // Also inspect durable graph completions/failures (e.g. Reflector-chained Train of Thought)
  // that were not directly listed as top-level Coordinator tasks.
  const queryFloorMs = Math.min(sinceMs, innerCuriositySinceMs)
  if (store && username) {
    try {
      const rows = store.stmt(
        `SELECT execution_id, definition, status, updated_at
         FROM executions
         WHERE username = ? AND status IN ('completed', 'failed') AND updated_at > ? AND updated_at <= ?
         ORDER BY updated_at DESC LIMIT 24`,
      ).all(username, queryFloorMs, nowMs + 5_000) as Array<{
        execution_id: string
        definition: string
        status: string
        updated_at: number
      }>
      for (const row of rows) {
        let graphId: string | undefined
        try {
          graphId = (JSON.parse(row.definition) as { graphId?: string })?.graphId
        } catch {
          graphId = undefined
        }
        let mapped = mapGraphIdToOperationId(graphId, store, row.execution_id)
        if (
          mapped === 'daydreamer'
          && candidateTaskIds
          && candidateTaskIds.has('dreamer')
          && !candidateTaskIds.has('daydreamer')
        ) {
          mapped = 'dreamer'
        }
        if (mapped && INNER_RUMINATION_OPERATIONS.has(mapped) && row.updated_at > floorForOp(mapped)) {
          const existing = stats.get(mapped)
          if (!existing) {
            stats.set(mapped, { count: 1, latestAtMs: row.updated_at })
          } else if (row.updated_at > existing.latestAtMs) {
            existing.latestAtMs = row.updated_at
          }
        }
      }
    } catch {
      // Ignore schema/mock differences in minimal unit fixtures
    }
  }

  const innerStat = stats.get('inner-curiosity')
  if (innerStat) {
    let newestCatalystMs = innerCuriositySinceMs
    for (const [opId, stat] of stats.entries()) {
      if (opId !== 'inner-curiosity' && opId !== 'train-of-thought' && stat.latestAtMs > newestCatalystMs) {
        newestCatalystMs = stat.latestAtMs
      }
    }
    if (innerStat.latestAtMs <= newestCatalystMs) {
      stats.delete('inner-curiosity')
    }
  }

  return stats
}

const SPATIAL_POSE_ACTION_TYPES = new Set(['move', 'requestMotion', 'look'])
export const WATCHFUL_POST_MOVE_REST_MS = 60_000

function isAutonomousExecutionObserver(store: ExecutionStore, executionId: string): boolean {
  if (store.entryOrNull(executionId, ['context', 'origin']) === 'autonomy') return true
  const observer = store.entryOrNull(executionId, ['context', 'robotOperatorContext', 'robotObserver'])
  return isRecordObject(observer)
    && (observer.triggerSource === 'autonomy' || observer.requestedBy === 'robot-autonomy-controller')
}

function hasFreshInScopeParkedGoal(
  store: ExecutionStore, username: string, observation: EnvironmentObservation, afterMs: number, latestExecId: string,
): boolean {
  const currentScope = { sessionId: observation.sessionId ?? null, robotId: resolveObservationRobotId(observation) }
  return store.projectedTasks(username, { robotId: currentScope.robotId }).parkedGoals.some(goal => {
    if (goal.executionId === latestExecId) return false
    const isAuto = goal.source === 'autonomy' || isAutonomousExecutionObserver(store, goal.executionId)
    if (isAuto && !store.events(goal.executionId).some(e => e.kind === 'subconscious_park')) return false
    const updatedMs = parseTimestampMs(goal.updatedAt)
    return updatedMs !== null && updatedMs > afterMs
      && matchesEmbodiedScope(resolveExecutionEmbodiedScope(store, goal.executionId), currentScope)
  })
}

function hasZeroChangeAutonomousExecutorSaturation(params: {
  username: string; store: ExecutionStore | undefined; activity: RobotAutonomyActivityRecord[]
  observation: EnvironmentObservation | undefined; baselineFloorMs: number; quietReentryMs: number; nowMs: number
}): { saturated: boolean; latestAtMs: number | null } {
  const { username, store, activity, observation, baselineFloorMs, quietReentryMs, nowMs } = params
  if (!observation) return { saturated: false, latestAtMs: null }
  if (store) {
    try {
      const rows = store.stmt(
        `SELECT execution_id, definition, status, updated_at FROM executions
         WHERE username = ? AND status IN ('completed', 'failed') AND updated_at > ? AND updated_at <= ?
         ORDER BY updated_at DESC LIMIT 12`,
      ).all(username, baselineFloorMs, nowMs + 5_000) as Array<{
        execution_id: string; definition: string; status: string; updated_at: number
      }>
      const currentScope = { sessionId: observation.sessionId ?? null, robotId: resolveObservationRobotId(observation) }
      for (const row of rows) {
        let def: { graphId?: string; nodeVersions?: Record<string, string> } | undefined
        try { def = JSON.parse(row.definition) } catch { def = undefined }
        if (!isEmbodiedEnvironmentExecution(store, row.execution_id, def?.graphId, def?.nodeVersions)) continue
        if (!matchesEmbodiedScope(resolveExecutionEmbodiedScope(store, row.execution_id), currentScope)) continue
        if (row.status !== 'completed' || nowMs - row.updated_at >= quietReentryMs) return { saturated: false, latestAtMs: null }
        if (!isAutonomousExecutionObserver(store, row.execution_id)) return { saturated: false, latestAtMs: null }
        if (store.events(row.execution_id).some(e => e.kind === 'subconscious_park')) return { saturated: false, latestAtMs: null }
        const task = store.task(row.execution_id)
        const selfParked = Boolean(task && (
          task.decision.continuationPolicy === 'parked' || task.decision.outcome === 'wait' || task.decision.outcome === 'request_user'
        ))
        const isNativeToolLoop = Boolean(def?.nodeVersions && ('embodied_tool_dispatch' in def.nodeVersions || 'embodied_tool_wait' in def.nodeVersions))
        const movedInOutbox = store.dispatches(row.execution_id).some(d => {
          if (d.kind !== 'coordinator_work' || !isRecordObject(d.payload)) return false
          const input = isRecordObject(d.payload.input) ? d.payload.input : null
          return typeof input?.type === 'string' && SPATIAL_POSE_ACTION_TYPES.has(input.type)
        })
        if (movedInOutbox && !selfParked) {
          if (!isNativeToolLoop || nowMs - row.updated_at >= Math.min(quietReentryMs, WATCHFUL_POST_MOVE_REST_MS)) {
            return { saturated: false, latestAtMs: null }
          }
        }
        if (hasFreshInScopeParkedGoal(store, username, observation, row.updated_at, row.execution_id)) {
          return { saturated: false, latestAtMs: null }
        }
        return { saturated: true, latestAtMs: row.updated_at }
      }
    } catch {
      // Fall through to activity inspection
    }
  }
  for (const item of activity) {
    if (item.capabilityId !== 'robot-autonomy-executor') continue
    if (item.state !== 'completed') return { saturated: false, latestAtMs: null }
    const atMs = extractActivityTimestampMs(item)
    if (atMs === null || atMs <= baselineFloorMs || nowMs - atMs >= quietReentryMs) {
      return { saturated: false, latestAtMs: null }
    }
    const execs = Array.isArray((item.result as Record<string, unknown> | undefined)?.executions)
      ? ((item.result as Record<string, unknown>).executions as Array<Record<string, unknown>>)
      : null
    if (!execs || execs.length === 0) return { saturated: false, latestAtMs: null }
    const movedInExecs = execs.some(ex => Array.isArray(ex.results) && ex.results.some((r: unknown) => {
      const req = isRecordObject(r) && isRecordObject(r.requested) ? r.requested : null
      return typeof req?.type === 'string' && SPATIAL_POSE_ACTION_TYPES.has(req.type)
    }))
    return movedInExecs ? { saturated: false, latestAtMs: null } : { saturated: true, latestAtMs: atMs }
  }
  return { saturated: false, latestAtMs: null }
}

export const EXECUTOR_FAILURE_BACKOFF_BASE_MS = 15_000
export const EXECUTOR_FAILURE_BACKOFF_MAX_MS = 300_000

export function computeExecutorFailureBackoffMs(consecutiveFailures: number): number {
  if (!Number.isFinite(consecutiveFailures) || consecutiveFailures < 1) return 0
  return Math.min(EXECUTOR_FAILURE_BACKOFF_MAX_MS, EXECUTOR_FAILURE_BACKOFF_BASE_MS * Math.pow(2, consecutiveFailures - 1))
}

function measureLatestHumanInteractionMs(username: string | undefined, nowMs = Date.now()): number | null {
  const normalizedUser = typeof username === 'string' ? username.trim() : ''
  if (!normalizedUser || normalizedUser === 'anonymous') return null
  try {
    const messages = loadBufferForUser(normalizedUser, 'conversation').messages
    for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
      const entry = messages[idx]
      if (!entry || entry.role !== 'user') continue
      const ts = parseTimestampMs(entry.timestamp)
      if (ts !== null && ts <= nowMs + 5_000) return ts
    }
  } catch { /* Ignore unreadable buffer in isolated fixtures */ }
  return null
}

function extractActivityTimestampMs(item: RobotAutonomyActivityRecord): number | null {
  const result = isRecordObject(item.result) ? item.result : undefined
  const executions = Array.isArray(result?.executions) ? result.executions : undefined
  const firstExec = executions && isRecordObject(executions[0]) ? executions[0] : undefined
  return parseTimestampMs(firstExec?.updatedAt) ?? parseTimestampMs(result?.updatedAt)
    ?? parseTimestampMs(item.completedAt) ?? parseTimestampMs(item.createdAt)
}

function extractActivityExecutionIds(item: RobotAutonomyActivityRecord): string[] {
  const ids: string[] = []
  const record = item as unknown as Record<string, unknown>
  if (typeof record.executionId === 'string' && record.executionId.trim()) {
    ids.push(record.executionId.trim())
  }
  const result = isRecordObject(item.result) ? item.result : undefined
  if (typeof result?.executionId === 'string' && result.executionId.trim()) {
    ids.push(result.executionId.trim())
  }
  if (Array.isArray(result?.executions)) {
    for (const exec of result.executions) {
      if (isRecordObject(exec) && typeof exec.executionId === 'string' && exec.executionId.trim()) {
        ids.push(exec.executionId.trim())
      }
    }
  }
  return ids
}

function collectTrailingExecutorFailures(
  username: string, store: ExecutionStore | undefined, activity: RobotAutonomyActivityRecord[],
  latestHumanMs: number | null, nowMs = Date.now(),
): { consecutiveFailures: number; latestFailedAtMs: number | null } {
  type ExecutorOutcome = { state: 'completed' | 'failed'; atMs: number }
  const outcomes: ExecutorOutcome[] = []
  const storeExecIds = new Set<string>()
  const storeOutcomes: ExecutorOutcome[] = []

  if (store && username) {
    try {
      const rows = store.stmt(
        `SELECT execution_id, definition, status, updated_at FROM executions
         WHERE username = ? AND status IN ('completed', 'failed') AND updated_at <= ?
         ORDER BY updated_at DESC LIMIT 24`,
      ).all(username, nowMs + 5_000) as Array<{ execution_id: string; definition: string; status: string; updated_at: number }>
      for (const row of rows) {
        if (row.status !== 'completed' && row.status !== 'failed') continue
        let parsedDef: { graphId?: string; nodeVersions?: Record<string, string> } | undefined
        try { parsedDef = JSON.parse(row.definition) } catch { parsedDef = undefined }
        if (!isEmbodiedEnvironmentExecution(store, row.execution_id, parsedDef?.graphId, parsedDef?.nodeVersions)) continue
        const entry: ExecutorOutcome = { state: row.status, atMs: row.updated_at }
        storeExecIds.add(row.execution_id)
        storeOutcomes.push(entry)
        outcomes.push(entry)
      }
    } catch { /* Ignore schema/mock differences in minimal unit fixtures */ }
  }

  for (const item of activity) {
    if (item.capabilityId !== 'robot-autonomy-executor' || (item.state !== 'completed' && item.state !== 'failed')) continue
    const atMs = extractActivityTimestampMs(item)
    if (atMs === null || atMs > nowMs + 5_000) continue
    const execIds = extractActivityExecutionIds(item)
    if (execIds.some(id => storeExecIds.has(id))) continue
    if (execIds.length === 0 && storeOutcomes.some(s => s.state === item.state && Math.abs(s.atMs - atMs) <= 2_000)) continue
    outcomes.push({ state: item.state, atMs })
  }
  outcomes.sort((a, b) => b.atMs - a.atMs)

  let consecutiveFailures = 0
  let latestFailedAtMs: number | null = null
  for (const outcome of outcomes) {
    if (latestHumanMs !== null && outcome.atMs <= latestHumanMs) break
    if (outcome.state === 'completed') break
    consecutiveFailures += 1
    if (latestFailedAtMs === null || outcome.atMs > latestFailedAtMs) latestFailedAtMs = outcome.atMs
  }
  return { consecutiveFailures, latestFailedAtMs }
}

export type GovernorSuppressionReason = 'in_flight' | 'saturated_unchanged_evidence' | 'embodied_lane_active' | 'failure_backoff'

export interface DesirePursuitBoundaryInput {
  selectedOperationId: string | null
  dominantDrive?: DriveChannelId | string | null
  driveScores?: Partial<Record<DriveChannelId, number>> | null
  reason?: string | null
  cueRecalledDesires?: ReadonlyArray<Pick<CueRecalledDesire, 'desireId' | 'status'>>
  activeDesires?: ReadonlyArray<{ id?: unknown; status?: unknown }>
  targetDesireStatus?: string | null
  hasResumedObjective?: boolean
  bodyConnected?: boolean
  sleepWindowActive?: boolean
  candidateTaskIds: ReadonlyArray<string>
  gatedOperations?: Record<string, GovernorSuppressionReason>
}

export function hasExecutableOrReviewableActiveDesire(
  activeDesires?: ReadonlyArray<{ id?: unknown; status?: unknown }>,
  cueRecalledDesires?: ReadonlyArray<Pick<CueRecalledDesire, 'desireId' | 'status'>>,
): boolean {
  const hasAuthoritativeActiveList = Array.isArray(activeDesires)
  const activeStatusById = new Map<string, string>()
  for (const item of activeDesires ?? []) {
    if (!item || typeof item !== 'object') continue
    const status = typeof item.status === 'string' ? item.status.trim() : ''
    if (!status) continue
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (id) activeStatusById.set(id, status)
    if (status === 'approved' || status === 'awaiting_review') return true
  }
  for (const cue of cueRecalledDesires ?? []) {
    if (!cue) continue
    const id = typeof cue.desireId === 'string' ? cue.desireId.trim() : ''
    const status = hasAuthoritativeActiveList
      ? (id && activeStatusById.has(id) ? activeStatusById.get(id)! : '')
      : (typeof cue.status === 'string' ? cue.status.trim() : '')
    if (status === 'approved' || status === 'awaiting_review') return true
  }
  return false
}

export interface DesirePursuitBoundaryDecision {
  isDesirePursuit: boolean
  hasApprovedDesire: boolean
  blockedEmbodiedDesirePursuit: boolean
  rerouteOperationId: 'desire-agent' | null
  hasEligibleUnapprovedLifecycleDesire: boolean
}

export function resolveDominantDrive(params: {
  dominantDrive?: DriveChannelId | string | null
  driveScores?: Partial<Record<DriveChannelId, number>> | null
  reason?: string | null
}): string | null {
  if (typeof params.dominantDrive === 'string' && params.dominantDrive.trim()) {
    return params.dominantDrive.trim().toLowerCase()
  }
  if (params.driveScores && typeof params.driveScores === 'object') {
    let bestKey: string | null = null
    let bestVal = -Infinity
    for (const [key, val] of Object.entries(params.driveScores)) {
      if (typeof val === 'number' && Number.isFinite(val) && val > bestVal) {
        bestVal = val
        bestKey = key
      }
    }
    if (bestKey !== null && bestVal > 0) {
      return bestKey.toLowerCase()
    }
  }
  if (typeof params.reason === 'string') {
    const match = /\bdrive=([a-z0-9_]+)\b/i.exec(params.reason)
    if (match?.[1]) return match[1].toLowerCase()
  }
  return null
}

export function isDesirePursuitDrive(params: {
  dominantDrive?: DriveChannelId | string | null
  driveScores?: Partial<Record<DriveChannelId, number>> | null
  reason?: string | null
}): boolean {
  return resolveDominantDrive(params) === 'desire_pursuit'
}

/**
 * Single authoritative Agency Approval & Horizon Boundary for embodied desire pursuit:
 * unapproved desires (`nascent`, `pending`, `planning`, `reviewing`, `questioning`,
 * `awaiting_approval`, etc.) are never executed as `robot-autonomy-executor` room-search
 * loops; they are eligible only for `desire-agent` lifecycle progression when
 * `recommendedOperationForStatus` returns a non-null operation and `desire-agent` is admissible.
 */
export function evaluateDesirePursuitApprovalBoundary(
  params: DesirePursuitBoundaryInput,
): DesirePursuitBoundaryDecision {
  const resolvedDrive = resolveDominantDrive({
    dominantDrive: params.dominantDrive,
    driveScores: params.driveScores,
    reason: params.reason,
  })
  const isDesirePursuit = resolvedDrive === 'desire_pursuit'
  const hasAuthoritativeActiveList = Array.isArray(params.activeDesires)
  const activeStatusById = new Map<string, string>()
  const activeStatuses: string[] = []
  for (const item of params.activeDesires ?? []) {
    if (!item || typeof item !== 'object') continue
    const status = typeof item.status === 'string' ? item.status.trim() : ''
    if (!status) continue
    activeStatuses.push(status)
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (id) activeStatusById.set(id, status)
  }

  const resolvedCueStatuses: string[] = []
  for (const cue of params.cueRecalledDesires ?? []) {
    if (!cue) continue
    const id = typeof cue.desireId === 'string' ? cue.desireId.trim() : ''
    const status = hasAuthoritativeActiveList
      ? (id && activeStatusById.has(id) ? activeStatusById.get(id)! : '')
      : (typeof cue.status === 'string' ? cue.status.trim() : '')
    if (status) resolvedCueStatuses.push(status)
  }

  const targetStatus = typeof params.targetDesireStatus === 'string' ? params.targetDesireStatus.trim() : ''
  const hasApprovedCue = resolvedCueStatuses.some(s => s === 'approved')
  const targetIsApproved = targetStatus === 'approved'
  const hasApprovedActive = activeStatuses.some(s => s === 'approved')
  const hasApprovedDesire = hasApprovedCue
    || targetIsApproved
    || (resolvedCueStatuses.length === 0 && hasApprovedActive)

  const hasUnapprovedCueRecall = resolvedCueStatuses.length > 0 && !hasApprovedCue
  const effectiveDesirePursuit = isDesirePursuit
    || (
      hasUnapprovedCueRecall
      && !hasApprovedDesire
      && resolvedDrive !== 'spatial_exploration'
      && resolvedDrive !== 'social_engagement'
    )

  const candidateLifecycleStatuses = resolvedCueStatuses.length > 0
    ? resolvedCueStatuses.filter(s => s !== 'approved')
    : [
        ...(targetStatus && targetStatus !== 'approved' ? [targetStatus] : []),
        ...activeStatuses.filter(s => s !== 'approved'),
      ]
  const hasEligibleUnapprovedLifecycleDesire = candidateLifecycleStatuses.some(
    status => isDesireStatus(status) && recommendedOperationForStatus(status) !== null,
  )

  const blockedEmbodiedDesirePursuit = Boolean(
    params.selectedOperationId === 'robot-autonomy-executor'
    && !params.hasResumedObjective
    && effectiveDesirePursuit
    && !hasApprovedDesire,
  )

  const desireAgentAdmissible = Boolean(
    params.candidateTaskIds.includes('desire-agent')
    && !(params.gatedOperations && 'desire-agent' in params.gatedOperations),
  )

  const downtimeDesireLifecycleAllowed = params.bodyConnected !== true || params.sleepWindowActive === true

  const rerouteOperationId: 'desire-agent' | null = (
    blockedEmbodiedDesirePursuit
    && downtimeDesireLifecycleAllowed
    && hasEligibleUnapprovedLifecycleDesire
    && desireAgentAdmissible
  )
    ? 'desire-agent'
    : null

  return {
    isDesirePursuit: effectiveDesirePursuit,
    hasApprovedDesire,
    blockedEmbodiedDesirePursuit,
    rerouteOperationId,
    hasEligibleUnapprovedLifecycleDesire,
  }
}

export interface SalienceGovernorRecommendation {
  policyId: string
  action: 'continue' | 'stay_available' | 'propose_switch'
  continueScore: number
  stayAvailableScore: number
  selectedOperationId: string | null
  operationScores: Record<string, number>
  reason: string
  instruction?: string
  subconsciousHeads?: SubconsciousHeadsOutput
  subconsciousSituation?: SubconsciousSituationPacket
  resumedObjective?: ResumedObjectiveIntention['resumedObjective'] | null
  cueRecalledDesires?: CueRecalledDesire[]
  driveScores?: Record<DriveChannelId, number>
  parallelReflexResult?: ParallelReflexExecutionResult | null
}

export interface SalienceDecisionTrace {
  policyId: string
  shadowMode: boolean
  proposedAction: 'continue' | 'stay_available' | 'propose_switch'
  proposedOperationId: string | null
  proposedOperationScore: number | null
  llmSelectedOperationIds: string[]
  admittedOperationIds: string[]
  agreedWithProposal: boolean | null
  overrideReason: string | null
}

export function buildSalienceDecisionTrace(params: {
  recommendation?: SalienceGovernorRecommendation | null
  shadowMode?: boolean
  llmSelectedOperationIds: string[]
  admittedOperationIds: string[]
  llmReason?: string | null
}): SalienceDecisionTrace | null {
  const rec = params.recommendation
  if (!rec) return null
  const proposedOp = rec.selectedOperationId
  const agreed = proposedOp !== null
    ? params.llmSelectedOperationIds.includes(proposedOp)
    : rec.action !== 'propose_switch'
      ? params.llmSelectedOperationIds.length === 0
      : null
  return {
    policyId: rec.policyId,
    shadowMode: params.shadowMode === true,
    proposedAction: rec.action,
    proposedOperationId: proposedOp,
    proposedOperationScore: proposedOp && typeof rec.operationScores[proposedOp] === 'number'
      ? rec.operationScores[proposedOp]
      : null,
    llmSelectedOperationIds: [...params.llmSelectedOperationIds],
    admittedOperationIds: [...params.admittedOperationIds],
    agreedWithProposal: agreed,
    overrideReason: agreed === false ? (params.llmReason?.trim() || 'llm_selected_different_operation') : null,
  }
}

export interface AutonomyGovernorEvaluation {
  admittedTaskIds: string[]
  gatedOperations: Record<string, GovernorSuppressionReason>
  inFlightOperationIds: string[]
  activeExecutionIds: string[]
  steerableExecutionIds: string[]
  saturatedOperationIds: string[]
  localLlmInFlightCount: number
  autonomousInFlightCount: number
  latestExternalEvidenceAt: string | null
  latestDesireAttemptAt?: string | null
  salience?: SalienceGovernorRecommendation
}

export const DEFAULT_QUIET_REENTRY_SECONDS = 300

export function evaluateAutonomyGovernorGate(params: {
  username?: string
  candidateTaskIds: string[]
  observation?: EnvironmentObservation
  activity?: RobotAutonomyActivityRecord[]
  queueItems?: QueuedTask[]
  store?: ExecutionStore
  nowMs?: number
  quietReentrySeconds?: number
}): AutonomyGovernorEvaluation {
  const nowMs = params.nowMs ?? Date.now()
  const quietReentryMs = Math.max(0, (params.quietReentrySeconds ?? DEFAULT_QUIET_REENTRY_SECONDS) * 1000)
  const normalizedUser = typeof params.username === 'string' ? params.username.trim() : ''

  if (!normalizedUser || normalizedUser === 'anonymous' || params.candidateTaskIds.length === 0) {
    return {
      admittedTaskIds: [...params.candidateTaskIds], gatedOperations: {},
      inFlightOperationIds: [], activeExecutionIds: [], steerableExecutionIds: [], saturatedOperationIds: [],
      localLlmInFlightCount: 0, autonomousInFlightCount: 0, latestExternalEvidenceAt: null, latestDesireAttemptAt: null,
    }
  }

  const ownStore = params.store ? null : openExecutionStore(normalizedUser)
  const store = params.store ?? ownStore ?? undefined
  try {
    const inFlight = collectInFlightAutonomyOperations(normalizedUser, { queueItems: params.queueItems, store })
    const inFlightSet = new Set(inFlight.inFlightOperationIds)
    const latestExternalMs = measureLatestExternalEvidenceMs(normalizedUser, params.observation, nowMs)
    const baselineFloorMs = latestExternalMs ?? (nowMs - quietReentryMs)
    const rawBodyEventMs = parseTimestampMs((params.observation?.state?.bodyEvent as Record<string, unknown> | undefined)?.timestamp)
    const bodyEventFloorMs = rawBodyEventMs !== null && rawBodyEventMs <= nowMs + 5_000 ? rawBodyEventMs : 0
    const innerCuriosityFloorMs = Math.max(nowMs - quietReentryMs, bodyEventFloorMs)
    const candidateSet = new Set(params.candidateTaskIds)
    const innerRuns = collectRecentCompletedInnerRuns(
      normalizedUser, store, params.activity ?? [], baselineFloorMs, candidateSet, nowMs, innerCuriosityFloorMs,
    )
    let latestInnerAtMs = 0
    for (const stat of innerRuns.values()) {
      if (stat.latestAtMs > latestInnerAtMs) latestInnerAtMs = stat.latestAtMs
    }
    let latestDesireRunAtMs: number | null = null
    for (const item of params.activity ?? []) {
      if (item.capabilityId !== 'desire-agent' || (item.state !== 'completed' && item.state !== 'failed')) continue
      const atMs = parseTimestampMs(item.completedAt ?? item.createdAt)
      if (atMs !== null && atMs <= nowMs + 5_000 && (latestDesireRunAtMs === null || atMs > latestDesireRunAtMs)) {
        latestDesireRunAtMs = atMs
      }
    }
    if (store && normalizedUser) {
      try {
        const desireRows = store.stmt(
          `SELECT execution_id, definition, status, updated_at FROM executions
           WHERE username = ? AND status IN ('completed', 'failed') AND updated_at > ? AND updated_at <= ?
           ORDER BY updated_at DESC LIMIT 24`,
        ).all(normalizedUser, nowMs - quietReentryMs, nowMs + 5_000) as Array<{
          execution_id: string; definition: string; status: string; updated_at: number
        }>
        for (const row of desireRows) {
          let graphId: string | undefined
          try { graphId = (JSON.parse(row.definition) as { graphId?: string })?.graphId } catch { graphId = undefined }
          if (mapGraphIdToOperationId(graphId, store, row.execution_id) === 'desire-agent') {
            if (latestDesireRunAtMs === null || row.updated_at > latestDesireRunAtMs) latestDesireRunAtMs = row.updated_at
          }
        }
      } catch {
        // Ignore schema/mock differences in minimal unit fixtures
      }
    }

    const gatedOperations: Record<string, GovernorSuppressionReason> = {}
    const saturatedOperationIds: string[] = []
    const hasEmbodiedInFlight = inFlightSet.has('robot-autonomy-executor') || inFlight.activeExecutionIds.length > 0
    const hasUnsteerableEmbodiedInFlight = hasEmbodiedInFlight && inFlight.steerableExecutionIds.length === 0
    const latestHumanMs = measureLatestHumanInteractionMs(normalizedUser, nowMs)
    const executorFailures = collectTrailingExecutorFailures(normalizedUser, store, params.activity ?? [], latestHumanMs, nowMs)
    const executorBackoffMs = computeExecutorFailureBackoffMs(executorFailures.consecutiveFailures)
    const executorInFailureBackoff = Boolean(
      executorFailures.consecutiveFailures >= 1
      && executorFailures.latestFailedAtMs !== null
      && nowMs - executorFailures.latestFailedAtMs < executorBackoffMs,
    )
    const executorZeroChange = !hasEmbodiedInFlight && !executorInFailureBackoff && candidateSet.has('robot-autonomy-executor')
      ? hasZeroChangeAutonomousExecutorSaturation({
          username: normalizedUser, store, activity: params.activity ?? [],
          observation: params.observation, baselineFloorMs, quietReentryMs, nowMs,
        })
      : { saturated: false, latestAtMs: null }

    for (const id of params.candidateTaskIds) {
      if (id === 'robot-autonomy-executor') {
        if (hasUnsteerableEmbodiedInFlight) {
          gatedOperations[id] = 'in_flight'
          continue
        }
        if (!hasEmbodiedInFlight && executorInFailureBackoff) {
          gatedOperations[id] = 'failure_backoff'
          continue
        }
        if (!hasEmbodiedInFlight && executorZeroChange.saturated) {
          gatedOperations[id] = 'saturated_unchanged_evidence'
          saturatedOperationIds.push(id)
          continue
        }
      }
      if (inFlightSet.has(id) && NON_STEERABLE_AUTONOMY_OPERATIONS.has(id)) {
        gatedOperations[id] = 'in_flight'
        continue
      }
      if (hasEmbodiedInFlight && EMBODIED_LANE_BACKGROUND_OPERATIONS.has(id)) {
        gatedOperations[id] = 'embodied_lane_active'
        continue
      }
      if (INNER_RUMINATION_OPERATIONS.has(id)) {
        const stat = innerRuns.get(id)
        if (stat && stat.count >= 1 && nowMs - stat.latestAtMs < quietReentryMs) {
          gatedOperations[id] = 'saturated_unchanged_evidence'
          saturatedOperationIds.push(id)
        }
        continue
      }
      if (id === 'desire-agent' && latestDesireRunAtMs !== null) {
        const desireEvidenceFloorMs = Math.max(baselineFloorMs, latestInnerAtMs)
        if (latestDesireRunAtMs > desireEvidenceFloorMs && nowMs - latestDesireRunAtMs < quietReentryMs) {
          gatedOperations[id] = 'saturated_unchanged_evidence'
          saturatedOperationIds.push(id)
        }
      }
    }

    let admittedTaskIds = params.candidateTaskIds.filter(id => !(id in gatedOperations))

    // If every configured candidate was gated solely due to unchanged-evidence saturation
    // (e.g. an inner-only fixture), release the oldest saturated task; never un-gate
    // `in_flight`, `embodied_lane_active`, or `failure_backoff` operations.
    if (
      admittedTaskIds.length === 0
      && params.candidateTaskIds.length > 0
      && !params.candidateTaskIds.includes('robot-autonomy-executor')
      && params.candidateTaskIds.every(id => gatedOperations[id] === 'saturated_unchanged_evidence')
    ) {
      const saturatedFallback = [...params.candidateTaskIds]
        .sort((a, b) => {
          const aAt = a === 'desire-agent' ? (latestDesireRunAtMs ?? 0) : (innerRuns.get(a)?.latestAtMs ?? 0)
          const bAt = b === 'desire-agent' ? (latestDesireRunAtMs ?? 0) : (innerRuns.get(b)?.latestAtMs ?? 0)
          return aAt - bAt
        })[0]
      if (saturatedFallback) {
        delete gatedOperations[saturatedFallback]
        const satIdx = saturatedOperationIds.indexOf(saturatedFallback)
        if (satIdx >= 0) saturatedOperationIds.splice(satIdx, 1)
        admittedTaskIds = [saturatedFallback]
      }
    }

    return {
      admittedTaskIds,
      gatedOperations,
      inFlightOperationIds: inFlight.inFlightOperationIds,
      activeExecutionIds: inFlight.activeExecutionIds,
      steerableExecutionIds: inFlight.steerableExecutionIds,
      saturatedOperationIds,
      localLlmInFlightCount: inFlight.localLlmInFlightCount,
      autonomousInFlightCount: inFlight.autonomousInFlightCount,
      latestExternalEvidenceAt: latestExternalMs !== null ? new Date(latestExternalMs).toISOString() : null,
      latestDesireAttemptAt: latestDesireRunAtMs !== null ? new Date(latestDesireRunAtMs).toISOString() : null,
    }
  } finally {
    ownStore?.close()
  }
}
