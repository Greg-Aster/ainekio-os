import { loadBufferForUser } from '../conversation-buffer.js'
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
])

/**
 * Private inner-dialogue operations that examine existing conversation/memory state
 * without producing external observations or outward replies. Repeating the same
 * inner operation before any external/embodied evidence changes causes rumination loops.
 */
export const INNER_RUMINATION_OPERATIONS = new Set<string>([
  'reflector',
  'train-of-thought',
  'inner-curiosity',
  'daydreamer',
  'dreamer',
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
  'fast_body_event_context',
])

function isControllerAssessmentExecution(graphId: string | undefined, nodeVersions: Record<string, string> | undefined): boolean {
  if (nodeVersions && Object.keys(nodeVersions).some(type => CONTROLLER_NODE_TYPES.has(type))) return true
  const normalized = (graphId ?? '').trim().toLowerCase()
  return normalized === 'active operator' || normalized === 'robot-autonomy-controller'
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
  const hasEmbodiedNodes = Boolean(nodeVersions && Object.keys(nodeVersions).some(type => EMBODIED_NODE_TYPES.has(type)))
  const normalizedGraph = (graphId ?? '').trim().toLowerCase()
  if (
    normalizedGraph === 'environment conversation mode'
    || normalizedGraph === 'environment-conversation'
    || normalizedGraph === 'environment-conversation-mode'
  ) {
    return { embodied: false, steerable: false }
  }
  const isEnvironmentGraph = normalizedGraph === 'environment mode'
    || normalizedGraph === 'environment'
    || normalizedGraph === 'environment-mode'
    || normalizedGraph === 'fast body event'
    || normalizedGraph === 'robot wake-up'
  const cognitiveMode = store.entryOrNull(executionId, ['context', 'cognitiveMode'])
  if (!hasEmbodiedNodes && !isEnvironmentGraph && cognitiveMode !== 'environment') {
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
  username: string,
  options?: {
    queueItems?: QueuedTask[]
    store?: ExecutionStore
  },
): InFlightAutonomySnapshot {
  const normalizedUser = username.trim()
  if (!normalizedUser || normalizedUser === 'anonymous') {
    return {
      inFlightOperationIds: [],
      localLlmInFlightCount: 0,
      autonomousInFlightCount: 0,
      activeExecutionIds: [],
      steerableExecutionIds: [],
    }
  }

  const inMemoryTasks = options?.queueItems ? null : getQueueManager().getAllTasks()
  const tasks = options?.queueItems ?? (inMemoryTasks && inMemoryTasks.length > 0 ? inMemoryTasks : readActiveQueueItems())
  const inFlightOps = new Set<string>()
  const activeTaskExecutionIds = new Set<string>()
  let localLlmInFlightCount = 0
  let autonomousInFlightCount = 0

  for (const task of tasks) {
    if (!['queued', 'leased', 'waiting'].includes(task.state)) continue
    if (typeof task.activeGraphExecutionId === 'string' && task.activeGraphExecutionId.trim()) {
      activeTaskExecutionIds.add(task.activeGraphExecutionId.trim())
    }
    if (Array.isArray(task.graphExecutions)) {
      for (const id of task.graphExecutions) {
        if (typeof id === 'string' && id.trim()) activeTaskExecutionIds.add(id.trim())
      }
    }
    if (typeof task.durable?.executionId === 'string' && task.durable.executionId.trim()) {
      activeTaskExecutionIds.add(task.durable.executionId.trim())
    }
    if (typeof task.input?.executionId === 'string' && task.input.executionId.trim()) {
      activeTaskExecutionIds.add(task.input.executionId.trim())
    }
    // Exclude Active Operator's own assessment wrapper so inside-assessment and
    // pre-assessment snapshots report identical workload and child-operation counts.
    if (task.handler === 'workflow.robot-autonomy-controller') continue
    if (task.resource === 'local-llm' || task.input?.usesLLM === true) {
      localLlmInFlightCount += 1
    }
    if (task.username !== normalizedUser) continue
    if (task.source === 'autonomy') {
      autonomousInFlightCount += 1
    }
    const candidateAgent = typeof task.metadata?.selectedAgent === 'string' && task.metadata.selectedAgent.trim()
      ? task.metadata.selectedAgent.trim()
      : typeof task.input?.agentId === 'string' && task.input.agentId.trim()
        ? task.input.agentId.trim()
        : HANDLER_TO_OPERATION_ID[task.handler] ?? ''
    if (
      candidateAgent
      && (NON_STEERABLE_AUTONOMY_OPERATIONS.has(candidateAgent) || candidateAgent === 'robot-autonomy-executor')
    ) {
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
          const hasActiveLease = Boolean(
            record.owner
            && typeof record.leaseUntil === 'number'
            && record.leaseUntil > nowMs,
          )
          if (!hasActiveLease && !activeTaskExecutionIds.has(record.executionId)) {
            continue
          }
        }
        const mapped = mapGraphIdToOperationId(record.definition?.graphId, store, record.executionId)
        if (mapped && NON_STEERABLE_AUTONOMY_OPERATIONS.has(mapped)) {
          inFlightOps.add(mapped)
          continue
        }
        const embodiedState = classifyActiveEmbodiedExecution(
          store,
          record.executionId,
          record.definition?.graphId,
          record.definition?.nodeVersions,
          record.waitingReason,
        )
        if (embodiedState.embodied) {
          activeExecutionIds.push(record.executionId)
          if (embodiedState.steerable) {
            steerableExecutionIds.push(record.executionId)
          }
        }
      }
    }
  } finally {
    ownStore?.close()
  }

  return {
    inFlightOperationIds: [...inFlightOps],
    localLlmInFlightCount,
    autonomousInFlightCount,
    activeExecutionIds,
    steerableExecutionIds,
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
  if (!entry || entry.role !== 'assistant') return false
  if (!isRecordObject(entry.meta)) return false
  const meta = entry.meta
  if (meta.origin === 'autonomy' || meta.autonomy === true) return true
  if (meta.source === 'autonomy' || meta.source === 'parallel-reflex') return true
  if (meta.dialogueSource === 'robot-autonomy-controller' || meta.dialogueSource === 'robot-wake-up') return true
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

/**
 * Computes the most recent external or user-initiated embodied evidence timestamp (ms):
 * - Human `conversation` buffer turns and non-autonomous companion replies,
 * - User-initiated `robot` action buffer entries (excluding self-generated autonomous/system commands, TTS, and expressions),
 * - Physical `bodyEvent` timestamp from Bridge observation.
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

  return candidates.length > 0 ? Math.max(...candidates) : null
}

function collectRecentCompletedInnerRuns(
  username: string,
  store: ExecutionStore | undefined,
  activity: RobotAutonomyActivityRecord[],
  sinceMs: number,
  candidateTaskIds?: ReadonlySet<string>,
  nowMs = Date.now(),
): Map<string, { count: number; latestAtMs: number }> {
  const stats = new Map<string, { count: number; latestAtMs: number }>()
  const recordRun = (opId: string, atMs: number) => {
    if (!INNER_RUMINATION_OPERATIONS.has(opId) || atMs <= sinceMs) return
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
  if (store && username) {
    try {
      const rows = store.stmt(
        `SELECT execution_id, definition, status, updated_at
         FROM executions
         WHERE username = ? AND status IN ('completed', 'failed') AND updated_at > ? AND updated_at <= ?
         ORDER BY updated_at DESC LIMIT 24`,
      ).all(username, sinceMs, nowMs + 5_000) as Array<{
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
        if (mapped && INNER_RUMINATION_OPERATIONS.has(mapped)) {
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

  return stats
}

export type GovernorSuppressionReason = 'in_flight' | 'saturated_unchanged_evidence'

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
      admittedTaskIds: [...params.candidateTaskIds],
      gatedOperations: {},
      inFlightOperationIds: [],
      activeExecutionIds: [],
      steerableExecutionIds: [],
      saturatedOperationIds: [],
      localLlmInFlightCount: 0,
      autonomousInFlightCount: 0,
      latestExternalEvidenceAt: null,
      latestDesireAttemptAt: null,
    }
  }

  const ownStore = params.store ? null : openExecutionStore(normalizedUser)
  const store = params.store ?? ownStore ?? undefined
  try {
    const inFlight = collectInFlightAutonomyOperations(normalizedUser, {
      queueItems: params.queueItems,
      store,
    })
    const inFlightSet = new Set(inFlight.inFlightOperationIds)
    const latestExternalMs = measureLatestExternalEvidenceMs(normalizedUser, params.observation, nowMs)
    const baselineFloorMs = latestExternalMs ?? (nowMs - quietReentryMs)
    const candidateSet = new Set(params.candidateTaskIds)
    const innerRuns = collectRecentCompletedInnerRuns(
      normalizedUser,
      store,
      params.activity ?? [],
      baselineFloorMs,
      candidateSet,
      nowMs,
    )
    let latestInnerAtMs = 0
    for (const stat of innerRuns.values()) {
      if (stat.latestAtMs > latestInnerAtMs) latestInnerAtMs = stat.latestAtMs
    }
    let latestDesireRunAtMs: number | null = null
    for (const item of params.activity ?? []) {
      if (item.capabilityId !== 'desire-agent') continue
      if (item.state !== 'completed' && item.state !== 'failed') continue
      const atMs = parseTimestampMs(item.completedAt ?? item.createdAt)
      if (atMs !== null && atMs <= nowMs + 5_000 && (latestDesireRunAtMs === null || atMs > latestDesireRunAtMs)) {
        latestDesireRunAtMs = atMs
      }
    }
    if (store && normalizedUser) {
      try {
        const desireRows = store.stmt(
          `SELECT execution_id, definition, status, updated_at
           FROM executions
           WHERE username = ? AND status IN ('completed', 'failed') AND updated_at > ? AND updated_at <= ?
           ORDER BY updated_at DESC LIMIT 24`,
        ).all(normalizedUser, nowMs - quietReentryMs, nowMs + 5_000) as Array<{
          execution_id: string
          definition: string
          status: string
          updated_at: number
        }>
        for (const row of desireRows) {
          let graphId: string | undefined
          try {
            graphId = (JSON.parse(row.definition) as { graphId?: string })?.graphId
          } catch {
            graphId = undefined
          }
          if (mapGraphIdToOperationId(graphId, store, row.execution_id) === 'desire-agent') {
            if (latestDesireRunAtMs === null || row.updated_at > latestDesireRunAtMs) {
              latestDesireRunAtMs = row.updated_at
            }
          }
        }
      } catch {
        // Ignore schema/mock differences in minimal unit fixtures
      }
    }

    const gatedOperations: Record<string, GovernorSuppressionReason> = {}
    const saturatedOperationIds: string[] = []

    const hasUnsteerableEmbodiedInFlight = (
      inFlightSet.has('robot-autonomy-executor') || inFlight.activeExecutionIds.length > 0
    ) && inFlight.steerableExecutionIds.length === 0

    for (const id of params.candidateTaskIds) {
      if (id === 'robot-autonomy-executor' && hasUnsteerableEmbodiedInFlight) {
        gatedOperations[id] = 'in_flight'
        continue
      }
      if (inFlightSet.has(id) && NON_STEERABLE_AUTONOMY_OPERATIONS.has(id)) {
        gatedOperations[id] = 'in_flight'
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

    // Never leave the controller with zero tasks when at least one candidate was configured:
    // if every configured task was gated (e.g. an inner-only test fixture), release the
    // oldest saturated task first (or first candidate if all are in-flight).
    if (admittedTaskIds.length === 0 && params.candidateTaskIds.length > 0) {
      const saturatedFallback = params.candidateTaskIds
        .filter(id => gatedOperations[id] === 'saturated_unchanged_evidence')
        .sort((a, b) => (innerRuns.get(a)?.latestAtMs ?? 0) - (innerRuns.get(b)?.latestAtMs ?? 0))[0]
      const fallbackId = saturatedFallback ?? params.candidateTaskIds[0]
      delete gatedOperations[fallbackId]
      const satIdx = saturatedOperationIds.indexOf(fallbackId)
      if (satIdx >= 0) saturatedOperationIds.splice(satIdx, 1)
      admittedTaskIds = [fallbackId]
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
