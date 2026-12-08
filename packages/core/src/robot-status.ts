import { storageClient } from './storage-client.js'
import { openExecutionStore } from './durable-execution/storage.js'
import type { ExecutionStatus } from './durable-execution/types.js'
import type { EnvironmentVisualFrame } from './environment-interface/types.js'
import { projectDesireAwareness, type DesireAwareness } from './agency/lifecycle-policy.js'

const ROBOT_STATUS_FILE = 'robot-status.json'
const ROBOT_STATUS_HISTORY_LIMIT = 8

export type RobotStatusDesireSummary = DesireAwareness

export interface RobotStatusAction {
  actionId: string
  type: string
  description: string
  status: string
  message: string
  completedAt: string
  observedAt?: string
  sessionId?: string
  robotId?: string
}

export interface RobotStatusMotion {
  available: boolean | null
  activity: string
  observedAt: string
}

export interface RobotStatusBattery {
  voltage: number | null
  observedAt: string
}

export interface RobotStatusBody {
  sessionId: string
  environmentId: string
  connectionStatus: string
  observationAt: string
  telemetryAt: string
  battery: RobotStatusBattery
  motion: RobotStatusMotion
  state: Record<string, unknown>
  telemetry: Record<string, unknown>
  capabilities: Record<string, unknown>
}

export interface RobotStatusSituation {
  situationalSummary: string
  environmentDescription: string
  currentGoal: string
  currentIntent: string
  userContext: string
  uncertainties: string[]
}

export const ROBOT_STATUS_PROSE_FIELDS = [
  'situationalSummary', 'environmentDescription', 'userContext', 'uncertainties',
] as const
export type RobotStatusSituationEvidence = Partial<Record<typeof ROBOT_STATUS_PROSE_FIELDS[number], {
  recordedAt: string
  sourceUpdatedAt: RobotStatusSnapshot['sourceUpdatedAt']
  visualFrames?: Array<Pick<EnvironmentVisualFrame, 'id' | 'timestamp'>>
}>>

export interface RobotStatusTaskDecision {
  outcome: string
  reason: string
  objectiveComplete: boolean
  continuationPolicy?: string
  requiredCompletionBasis?: string
  motionClass?: string
  actionPurpose?: string
  observationSummary?: string
  visualEvidenceMode?: string
  completionEvidence?: string
  nextInstruction?: string
}

export interface RobotStatusTaskAction {
  type: string
  direction?: string
  target?: string
  description?: string
}

export interface RobotStatusTaskFeedback {
  executionEnded?: boolean
  type: string
  actionId: string
  message: string
  observedAt: string
}

export interface RobotStatusTaskFrame {
  id: string
  timestamp: string
  source?: string
  correlationId?: string
}

export interface RobotStatusTask {
  objectiveId?: string
  executionId?: string
  /** Populated by the status projection; the execution record owns this state. */
  executionStatus?: ExecutionStatus
  completionCriteria?: string
  objective: string
  instruction: string
  source: string
  decision: RobotStatusTaskDecision
  selectedAction: RobotStatusTaskAction | null
  actionId: string
  actionStatus: string
  feedback: RobotStatusTaskFeedback | null
  baselineFrame: RobotStatusTaskFrame | null
  updatedAt: string
}

export interface RobotStatusHistoryEntry {
  updatedAt: string
  situationalSummary: string
  currentGoal: string
  currentIntent: string
  lastActionStatus: string
}

export interface RobotStatusSnapshot {
  visualFrames?: Array<ReturnType<typeof import('./environment-interface/perception.js').projectEnvironmentVisualFrame>>
  latestVisualObservation?: import('./visual-observation.js').VisualObservationRecord
  projection?: { executionId: string; effectId: string }
  version: 1
  updatedAt: string
  sourceUpdatedAt: {
    environment: string
    telemetry: string
    conversation: string
    robotHistory: string
    agency: string
  }
  body: RobotStatusBody | null
  lastAction: RobotStatusAction | null
  lastBodyAction?: RobotStatusAction | null
  task: RobotStatusTask | null
  parkedGoals: RobotStatusTask[]
  agency: {
    activeDesires: RobotStatusDesireSummary[]
  }
  situation: RobotStatusSituation
  situationEvidence?: RobotStatusSituationEvidence
  history: RobotStatusHistoryEntry[]
}

export interface RobotStatusSourceFacts {
  situationEvidence?: RobotStatusSituationEvidence
  visualFrames?: Array<ReturnType<typeof import('./environment-interface/perception.js').projectEnvironmentVisualFrame>>
  latestVisualObservation?: import('./visual-observation.js').VisualObservationRecord
  generatedAt?: string
  projection?: { executionId: string; effectId: string }
  sourceUpdatedAt: RobotStatusSnapshot['sourceUpdatedAt']
  body: RobotStatusBody | null
  lastAction: RobotStatusAction | null
  task?: RobotStatusTask | null
  activeDesires: RobotStatusDesireSummary[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function cleanText(value: unknown, maxLength: number): string {
  return typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim().slice(0, maxLength)
    : ''
}

function boundedRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {}
  return { ...value }
}

function normalizeMotion(value: unknown): RobotStatusMotion {
  const motion = isRecord(value) ? value : {}
  return {
    available: typeof motion.available === 'boolean' ? motion.available : null,
    activity: cleanText(motion.activity, 80),
    observedAt: cleanText(motion.observedAt, 80),
  }
}

function normalizeBattery(value: unknown): RobotStatusBattery {
  const battery = isRecord(value) ? value : {}
  return {
    voltage: typeof battery.voltage === 'number' && Number.isFinite(battery.voltage)
      ? battery.voltage
      : null,
    observedAt: cleanText(battery.observedAt, 80),
  }
}

function normalizeBody(value: unknown): RobotStatusBody | null {
  if (!isRecord(value)) return null
  const sessionId = cleanText(value.sessionId, 160)
  if (!sessionId) return null
  return {
    sessionId,
    environmentId: cleanText(value.environmentId, 160),
    connectionStatus: cleanText(value.connectionStatus, 40),
    observationAt: cleanText(value.observationAt, 80),
    telemetryAt: cleanText(value.telemetryAt, 80),
    battery: normalizeBattery(value.battery),
    motion: normalizeMotion(value.motion),
    state: boundedRecord(value.state),
    telemetry: boundedRecord(value.telemetry),
    capabilities: boundedRecord(value.capabilities),
  }
}

function mergeBody(previous: RobotStatusBody | null, value: unknown): RobotStatusBody | null {
  const current = normalizeBody(value)
  if (!previous) return current
  if (!current) return previous
  const observation = previous.observationAt > current.observationAt ? previous : current
  if (previous.sessionId !== current.sessionId || previous.environmentId !== current.environmentId) return observation
  const telemetry = previous.telemetryAt > current.telemetryAt ? previous : current
  return {
    ...observation,
    telemetryAt: telemetry.telemetryAt,
    telemetry: telemetry.telemetry,
    battery: previous.battery.observedAt > current.battery.observedAt ? previous.battery : current.battery,
    // Availability comes from the observation; activity comes from telemetry.
    // Carried activity must not inherit a newer observation's timestamp.
    motion: {
      available: observation.motion.available,
      activity: telemetry.motion.activity,
      observedAt: telemetry.telemetryAt,
    },
  }
}

function normalizeAction(value: unknown): RobotStatusAction | null {
  if (!isRecord(value)) return null
  const actionId = cleanText(value.actionId, 200)
  if (!actionId) return null
  return {
    actionId,
    type: cleanText(value.type, 80),
    description: typeof value.description === 'string' ? value.description : '',
    status: cleanText(value.status, 80),
    message: cleanText(value.message, 500),
    completedAt: cleanText(value.completedAt, 80),
    ...(value.observedAt ? { observedAt: cleanText(value.observedAt, 80) } : {}),
    ...(value.sessionId ? { sessionId: cleanText(value.sessionId, 160) } : {}),
    ...(value.robotId ? { robotId: cleanText(value.robotId, 160) } : {}),
  }
}

function optionalText(value: unknown, maxLength: number): string | undefined {
  const normalized = cleanText(value, maxLength)
  return normalized || undefined
}

function normalizeTaskAction(value: unknown): RobotStatusTaskAction | null {
  if (!isRecord(value)) return null
  const type = cleanText(value.type, 80)
  if (!type) return null
  return {
    type,
    ...(optionalText(value.direction, 80) ? { direction: optionalText(value.direction, 80) } : {}),
    ...(optionalText(value.target, 200) ? { target: optionalText(value.target, 200) } : {}),
    ...(typeof value.description === 'string' ? { description: value.description } : {}),
  }
}

function normalizeTaskDecision(value: unknown): RobotStatusTaskDecision | null {
  if (!isRecord(value)) return null
  const outcome = cleanText(value.outcome, 80)
  const reason = cleanText(value.reason, 1_000)
  if (!outcome || !reason || typeof value.objectiveComplete !== 'boolean') return null
  return {
    outcome,
    reason,
    objectiveComplete: value.objectiveComplete,
    ...(optionalText(value.continuationPolicy, 80) ? { continuationPolicy: optionalText(value.continuationPolicy, 80) } : {}),
    ...(optionalText(value.requiredCompletionBasis, 80) ? { requiredCompletionBasis: optionalText(value.requiredCompletionBasis, 80) } : {}),
    ...(optionalText(value.motionClass, 80) ? { motionClass: optionalText(value.motionClass, 80) } : {}),
    ...(optionalText(value.actionPurpose, 80) ? { actionPurpose: optionalText(value.actionPurpose, 80) } : {}),
    ...(optionalText(value.observationSummary, 500) ? { observationSummary: optionalText(value.observationSummary, 500) } : {}),
    ...(optionalText(value.visualEvidenceMode, 80) ? { visualEvidenceMode: optionalText(value.visualEvidenceMode, 80) } : {}),
    ...(optionalText(value.completionEvidence, 1_000) ? { completionEvidence: optionalText(value.completionEvidence, 1_000) } : {}),
    ...(optionalText(value.nextInstruction, 1_000) ? { nextInstruction: optionalText(value.nextInstruction, 1_000) } : {}),
  }
}

function normalizeTaskFeedback(value: unknown): RobotStatusTaskFeedback | null {
  if (!isRecord(value)) return null
  const type = cleanText(value.type, 80)
  if (!type) return null
  return {
    type,
    ...(value.executionEnded === true ? { executionEnded: true } : {}),
    actionId: cleanText(value.actionId, 200),
    message: cleanText(value.message, 500),
    observedAt: cleanText(value.observedAt, 80),
  }
}

function normalizeTaskFrame(value: unknown): RobotStatusTaskFrame | null {
  if (!isRecord(value)) return null
  const id = cleanText(value.id, 200)
  const timestamp = cleanText(value.timestamp, 80)
  if (!id || !timestamp) return null
  return {
    id,
    timestamp,
    ...(optionalText(value.source, 160) ? { source: optionalText(value.source, 160) } : {}),
    ...(optionalText(value.correlationId, 200) ? { correlationId: optionalText(value.correlationId, 200) } : {}),
  }
}

function normalizeTask(value: unknown): RobotStatusTask | null {
  if (!isRecord(value)) return null
  const decision = normalizeTaskDecision(value.decision)
  const objective = cleanText(value.objective, 1_000)
  if (!decision || !objective) return null
  return {
    ...(typeof value.objectiveId === 'string' ? { objectiveId: value.objectiveId } : {}),
    ...(typeof value.executionId === 'string' ? { executionId: value.executionId } : {}),
    ...(typeof value.executionStatus === 'string' ? { executionStatus: value.executionStatus as ExecutionStatus } : {}),
    ...(typeof value.completionCriteria === 'string' ? { completionCriteria: value.completionCriteria } : {}),
    objective,
    instruction: cleanText(value.instruction, 4_000),
    source: cleanText(value.source, 80),
    decision,
    selectedAction: normalizeTaskAction(value.selectedAction),
    actionId: cleanText(value.actionId, 200),
    actionStatus: cleanText(value.actionStatus, 80),
    feedback: normalizeTaskFeedback(value.feedback),
    baselineFrame: normalizeTaskFrame(value.baselineFrame),
    updatedAt: cleanText(value.updatedAt, 80),
  }
}

export function parseRobotStatusSituation(value: unknown, allowEmpty = false): RobotStatusSituation {
  if (!isRecord(value)) throw new Error('Robot Status model output must be a JSON object')
  const requiredFields = [
    'situationalSummary',
    'environmentDescription',
    'userContext',
    'uncertainties',
  ]
  const allowedFields = new Set([
    ...requiredFields,
    'currentGoal',
    'currentIntent',
  ])
  if (
    Object.keys(value).some(key => !allowedFields.has(key))
    || requiredFields.some(key => !Object.hasOwn(value, key))
  ) {
    throw new Error('Robot Status model output must contain only the valid situation fields')
  }
  const situationalSummary = cleanText(value.situationalSummary, 1_000)
  const environmentDescription = cleanText(value.environmentDescription, 1_000)
  if (!allowEmpty && !situationalSummary) throw new Error('Robot Status requires a situationalSummary')
  if (!allowEmpty && !environmentDescription) throw new Error('Robot Status requires an environmentDescription')
  if (!Array.isArray(value.uncertainties)) throw new Error('Robot Status uncertainties must be an array')
  const uncertainties = value.uncertainties
    .map(item => cleanText(item, 300))
    .filter(Boolean)
    .slice(0, 6)
  return {
    situationalSummary,
    environmentDescription,
    currentGoal: cleanText(value.currentGoal, 500),
    currentIntent: cleanText(value.currentIntent, 500),
    userContext: cleanText(value.userContext, 500),
    uncertainties,
  }
}

/** Omit hardcoded always-false sensor placeholders when projecting live status into model context. */
export function compactLiveRobotStatusForModel(value: unknown): unknown {
  if (!isRecord(value)) return value
  const next: Record<string, unknown> = { ...value }
  if (isRecord(next.movement)) {
    const movement: Record<string, unknown> = { ...next.movement }
    if (isRecord(movement.measuredPhysicalMotion) && movement.measuredPhysicalMotion.available === false) {
      delete movement.measuredPhysicalMotion
    }
    if (movement.physicalRestConfirmed === false) {
      delete movement.physicalRestConfirmed
    }
    next.movement = movement
  }
  if (isRecord(next.power)) {
    const power: Record<string, unknown> = { ...next.power }
    if (power.monitorReady === false || (typeof power.voltage === 'number' && power.voltage <= 0)) {
      power.voltage = null
    }
    next.power = power
  }
  if (isRecord(next.sensing)) {
    const sensing: Record<string, unknown> = { ...next.sensing }
    if (isRecord(sensing.distance) && sensing.distance.available === false) {
      delete sensing.distance
    }
    if (isRecord(sensing.obstacleClearance) && sensing.obstacleClearance.available === false) {
      delete sensing.obstacleClearance
    }
    if (isRecord(sensing.orientation) && sensing.orientation.headingReference === 'none') {
      const { headingReference: _hr, ...restOrientation } = sensing.orientation
      sensing.orientation = restOrientation
    }
    next.sensing = sensing
  }
  return next
}

/** Shared model projection: keep recorded interpretation separate from live observations. */
export function projectRobotStatusContext(value: unknown, includeAgencyPurpose = true): Record<string, unknown> | null {
  if (!isRecord(value)) return null
  const body = isRecord(value.body) ? value.body : null
  const lastAction = isRecord(value.lastAction) ? value.lastAction : null
  const situation = isRecord(value.situation) ? value.situation : null
  const agency = isRecord(value.agency) ? value.agency : null
  const task = isRecord(value.task) ? value.task : null
  return {
    ...(value.live ? { live: compactLiveRobotStatusForModel(value.live) } : {}),
    version: value.version,
    projection: value.projection,
    updatedAt: value.updatedAt,
    sourceUpdatedAt: value.sourceUpdatedAt,
    visualFrames: value.visualFrames,
    ...(value.history !== undefined ? { history: value.history } : {}),
    lastBodyAction: value.lastBodyAction ?? null,
    ...(value.latestVisualObservation ? { latestVisualObservation: value.latestVisualObservation } : {}),
    body: body
      ? {
          sessionId: body.sessionId,
          identity: body.identity ?? (isRecord(body.state) ? body.state.body : null) ?? null,
          environmentId: body.environmentId,
          connectionStatus: body.connectionStatus,
          observationAt: body.observationAt,
          telemetryAt: body.telemetryAt,
          battery: body.battery,
          motion: body.motion,
        }
      : null,
    lastAction: lastAction
      ? lastAction
      : null,
    task: task
      ? {
          objectiveId: task.objectiveId,
          executionId: task.executionId,
          executionStatus: task.executionStatus,
          completionCriteria: task.completionCriteria,
          objective: task.objective,
          instruction: task.instruction,
          source: task.source,
          decision: task.decision,
          selectedAction: task.selectedAction,
          actionId: task.actionId,
          actionStatus: task.actionStatus,
          feedback: task.feedback,
          baselineFrame: task.baselineFrame,
          updatedAt: task.updatedAt,
        }
      : null,
    parkedGoals: Array.isArray(value.parkedGoals)
      ? includeAgencyPurpose
        ? value.parkedGoals
        : value.parkedGoals.filter(isRecord).map(goal => ({
            executionId: goal.executionId,
            ...(goal.objectiveId !== undefined ? { objectiveId: goal.objectiveId } : {}),
            objective: goal.objective,
            updatedAt: goal.updatedAt,
          }))
      : [],
    // Goals are projected from durable execution at read time. The prose was
    // authored against the saved snapshot, not the live evidence beside it.
    situation: situation ? { currentGoal: situation.currentGoal, currentIntent: situation.currentIntent } : null,
    recordedSituation: situation || isRecord(value.recordedSituation) ? {
      ...Object.fromEntries(ROBOT_STATUS_PROSE_FIELDS.map(field => [field,
        (isRecord(value.recordedSituation) ? value.recordedSituation : situation)?.[field]])),
      evidence: Object.fromEntries(ROBOT_STATUS_PROSE_FIELDS.map(field => [field,
        (isRecord(value.recordedSituation) && isRecord(value.recordedSituation.evidence)
          ? value.recordedSituation.evidence[field] : (value.situationEvidence as RobotStatusSituationEvidence | undefined)?.[field]) ?? null])),
    } : null,

    agency: agency
      ? { ...(includeAgencyPurpose ? { purpose: 'Pending work for Desire Agent; never a body instruction or permission to act.' } : {}),
          activeDesires: projectDesireAwareness(agency.activeDesires) }
      : null,
  }
}


export function robotStatusPath(username: string): string {
  const resolved = storageClient.resolvePath({
    username,
    category: 'state',
    relativePath: ROBOT_STATUS_FILE,
  })
  if (!resolved.success || !resolved.path) {
    throw new Error(resolved.error || `Failed to resolve Robot Status path for ${username}`)
  }
  return resolved.path
}

function readRobotStatusSnapshot(username: string): RobotStatusSnapshot | null {
  const readResult = storageClient.readSync({
    username,
    category: 'state',
    relativePath: ROBOT_STATUS_FILE,
    encoding: 'utf8',
  })
  if (!readResult.success) {
    if (readResult.error?.startsWith('File not found:')) return null
    throw new Error(readResult.error || `Failed to read Robot Status snapshot for ${username}`)
  }
  const parsed = JSON.parse(String(readResult.data ?? '')) as RobotStatusSnapshot
  if (parsed.version !== 1 || !parsed.updatedAt || !parsed.situation) {
    throw new Error(`Invalid Robot Status snapshot for ${username}`)
  }
  // Older snapshots could date retained telemetry activity from an observation.
  return { ...parsed, body: parsed.body ? { ...parsed.body,
    motion: { ...parsed.body.motion, observedAt: cleanText(parsed.body.telemetryAt, 80) },
  } : parsed.body }
}

export function loadRobotStatus(username: string): RobotStatusSnapshot | null {
  const parsed = readRobotStatusSnapshot(username)
  if (!parsed) return null
  const store = openExecutionStore(username)
  try {
    const projection = store.projectedTasks(username)
    const task = normalizeTask(projection.currentTask)
    const parkedGoals = projection.parkedGoals.map(normalizeTask).filter((goal): goal is RobotStatusTask => goal !== null)
    return { ...parsed, agency: { activeDesires: projectDesireAwareness(parsed.agency?.activeDesires) }, task, parkedGoals,
      situation: { ...parsed.situation, currentGoal: currentGoal(task),
        currentIntent: currentGoal(task) ? task!.decision.reason : '' } }
  } finally { store.close() }
}

function currentGoal(task: RobotStatusTask | null): string {
  const active = task && (task.executionStatus === undefined || ['running', 'waiting'].includes(task.executionStatus))
    && !task.decision.objectiveComplete
    && !(task.decision.outcome === 'report' && task.decision.continuationPolicy === 'none')
    && !['abandon', 'cancel', 'complete', 'failed'].includes(task.decision.outcome)
  return active ? task.objective : ''
}

function previousHistoryEntry(snapshot: RobotStatusSnapshot): RobotStatusHistoryEntry {
  return {
    updatedAt: snapshot.updatedAt,
    situationalSummary: cleanText(snapshot.situation.situationalSummary, 500),
    currentGoal: cleanText(snapshot.situation.currentGoal, 300),
    currentIntent: cleanText(snapshot.situation.currentIntent, 300),
    lastActionStatus: cleanText(snapshot.lastAction?.status, 80),
  }
}

export function buildRobotStatusProjection(
  previous: RobotStatusSnapshot | null,
  tasks: { currentTask: RobotStatusTask | null; parkedGoals: RobotStatusTask[] },
  situation: RobotStatusSituation,
  sources: RobotStatusSourceFacts,
): RobotStatusSnapshot {
  const task = normalizeTask(tasks.currentTask)
  const now = sources.generatedAt ?? new Date().toISOString()
  const history = previous
    ? [...previous.history, previousHistoryEntry(previous)].slice(-ROBOT_STATUS_HISTORY_LIMIT)
    : []
  const body = mergeBody(previous?.body ?? null, sources.body)
  const visualObservations = [previous?.latestVisualObservation, sources.latestVisualObservation]
    .filter((item): item is NonNullable<typeof item> => {
      const robot = body?.state?.body as Record<string, unknown> | undefined
      return Boolean(item && item.environmentId === body?.environmentId
        && (robot?.robotId ? item.robotId === robot.robotId : item.sessionId === body?.sessionId))
    })
    .sort((a, b) => {
      const captured = (item: typeof a) => Math.max(...item.frames.map(frame => Date.parse(frame.timestamp)))
      return captured(b) - captured(a) || b.interpretedAt.localeCompare(a.interpretedAt)
    })
  const latestVisualObservation = visualObservations[0]
  const retainLastAction = previous?.lastAction && previous.sourceUpdatedAt.robotHistory > sources.sourceUpdatedAt.robotHistory
  const lastAction = retainLastAction ? previous.lastAction : normalizeAction(sources.lastAction)
  const lastBodyAction = lastAction && ['move', 'stop', 'requestMotion'].includes(lastAction.type)
    ? lastAction : previous?.lastBodyAction ?? null
  const situationEvidence: RobotStatusSituationEvidence = {}
  for (const field of ROBOT_STATUS_PROSE_FIELDS) {
    const supplied = sources.situationEvidence?.[field]
    const retained = previous?.situationEvidence?.[field]
    if (supplied) situationEvidence[field] = supplied
    else if (retained && JSON.stringify(situation[field]) === JSON.stringify(previous?.situation[field])) {
      situationEvidence[field] = retained
    }
  }
  const snapshot: RobotStatusSnapshot = {
    projection: sources.projection ?? previous?.projection,
    version: 1,
    updatedAt: now,
    sourceUpdatedAt: {
      environment: body?.observationAt ?? cleanText(sources.sourceUpdatedAt.environment, 80),
      telemetry: body?.telemetryAt ?? cleanText(sources.sourceUpdatedAt.telemetry, 80),
      conversation: cleanText(sources.sourceUpdatedAt.conversation, 80),
      robotHistory: retainLastAction ? previous.sourceUpdatedAt.robotHistory : cleanText(sources.sourceUpdatedAt.robotHistory, 80),
      agency: cleanText(sources.sourceUpdatedAt.agency, 80),
    },
    body,
    visualFrames: sources.visualFrames ?? [],
    ...(latestVisualObservation ? { latestVisualObservation } : {}),
    lastAction,
    lastBodyAction,
    task,
    parkedGoals: tasks.parkedGoals.map(normalizeTask).filter((goal): goal is RobotStatusTask => goal !== null),
    agency: { activeDesires: projectDesireAwareness(sources.activeDesires) },
    situationEvidence,
    situation: parseRobotStatusSituation({ ...situation, currentGoal: currentGoal(task),
      currentIntent: currentGoal(task) ? task!.decision.reason : '' }, true),
    history,
  }
  return snapshot
}

export function saveRobotStatus(username: string, situation: RobotStatusSituation, sources: RobotStatusSourceFacts): RobotStatusSnapshot {
  const store = openExecutionStore(username)
  try { return store.db.transaction(() => {
  const previous = readRobotStatusSnapshot(username)
  if (sources.projection && previous?.projection?.effectId === sources.projection.effectId) return previous
  const snapshot = buildRobotStatusProjection(previous, store.projectedTasks(username), situation, sources)
  const writeResult = storageClient.writeSync({
    username,
    category: 'state',
    relativePath: ROBOT_STATUS_FILE,
    data: `${JSON.stringify(snapshot, null, 2)}\n`,
    encoding: 'utf8',
    mode: 0o600,
  })
  if (!writeResult.success) {
    throw new Error(writeResult.error || `Failed to write Robot Status snapshot for ${username}`)
  }
  return snapshot
  }).immediate() } finally { store.close() }
}
