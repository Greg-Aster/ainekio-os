import type {
  EnvironmentFeedback,
  EnvironmentObservation,
  EnvironmentVisualFrame,
} from '../../environment-interface/index.js'
import {
  loadRobotStatus,
  robotStatusPath,
  buildRobotStatusProjection,
  type RobotStatusAction,
  type RobotStatusBody,
  type RobotStatusSnapshot,
  type RobotStatusTask,
  type RobotStatusTaskAction,
  type RobotStatusSituationEvidence,
} from '../../robot/robot-status.js'
import { defineNode, type NodeExecutionContext } from '../types.js'
import { randomUUID } from 'node:crypto'
import type { ExecutionObjective } from '../../durable-execution/types.js'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function cleanText(value: unknown, maxLength: number): string {
  return typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim().slice(0, maxLength)
    : ''
}

function taskAction(value: unknown): RobotStatusTaskAction | null {
  if (!isRecord(value)) return null
  const type = cleanText(value.type, 80)
  if (!type) return null
  const metadata = isRecord(value.metadata) ? value.metadata : null
  const description = typeof value.description === 'string' ? value.description : cleanText(metadata?.motionSummary, 500)
  return {
    type,
    ...(cleanText(value.direction, 80) ? { direction: cleanText(value.direction, 80) } : {}),
    ...(cleanText(value.target, 200) ? { target: cleanText(value.target, 200) } : {}),
    ...(description ? { description } : {}),
  }
}

function firstRecord(value: unknown): Record<string, unknown> | null {
  return Array.isArray(value) ? value.find(isRecord) ?? null : null
}

function currentAction(inputs: Record<string, unknown>): Record<string, unknown> | null {
  const bridgeRecord = isRecord(inputs.bridgeRecord) ? inputs.bridgeRecord : null
  const actionContext = isRecord(inputs.actionContext) ? inputs.actionContext : null
  return firstRecord(bridgeRecord?.requestedActions)
    ?? firstRecord(inputs.actions)
    ?? firstRecord(inputs.generatedActions)
    ?? (isRecord(actionContext?.requested) ? actionContext.requested : null)
}

function actionId(inputs: Record<string, unknown>): string {
  const terminal = isRecord(inputs.terminalFeedback) ? inputs.terminalFeedback : null
  const actionContext = isRecord(inputs.actionContext) ? inputs.actionContext : null
  const bridgeRecord = isRecord(inputs.bridgeRecord) ? inputs.bridgeRecord : null
  const command = firstRecord(bridgeRecord?.commands)
  return cleanText(terminal?.actionId, 200)
    || cleanText(actionContext?.actionId, 200)
    || cleanText(command?.id, 200)
}

function lastAction(
  inputs: Record<string, unknown>,
  previous: RobotStatusSnapshot | null,
  observedAt: string,
): RobotStatusAction | null {
  const selected = currentAction(inputs)
  const terminal = isRecord(inputs.terminalFeedback) ? inputs.terminalFeedback : null
  const bridgeRecord = isRecord(inputs.bridgeRecord) ? inputs.bridgeRecord : null
  const id = actionId(inputs)
  const currentObservation = inputs.observation as EnvironmentObservation | undefined
  const currentRobotId = cleanText((currentObservation?.state?.body as Record<string, unknown> | undefined)?.robotId, 160)
  const previousAction = previous?.lastAction
  const sameRobotPreviousAction = previousAction
    && (!currentRobotId || !previousAction.robotId || previousAction.robotId === currentRobotId)
    ? previousAction
    : null
  const matchingPrevious = sameRobotPreviousAction && (!id || sameRobotPreviousAction.actionId === id)
    ? sameRobotPreviousAction
    : null
  const compact = taskAction(selected)
  if (!compact && !terminal) return sameRobotPreviousAction ?? null
  return {
    actionId: id || matchingPrevious?.actionId || '',
    type: compact?.type || matchingPrevious?.type || '',
    description: compact?.description || matchingPrevious?.description || compact?.direction || compact?.target || '',
    status: cleanText(terminal?.type, 80)
      || cleanText(bridgeRecord?.status, 80)
      || matchingPrevious?.status
      || '',
    message: cleanText(terminal?.message, 500)
      || cleanText(bridgeRecord?.message, 500)
      || matchingPrevious?.message
      || '',
    completedAt: terminal ? cleanText(terminal.timestamp, 80) || observedAt : matchingPrevious?.completedAt || '',
    observedAt,
    sessionId: cleanText((inputs.observation as EnvironmentObservation | undefined)?.sessionId, 160),
    robotId: cleanText(((inputs.observation as EnvironmentObservation | undefined)?.state?.body as Record<string, unknown> | undefined)?.robotId, 160),
  }
}

function bodyFromObservation(
  observation: EnvironmentObservation | null,
  previous: RobotStatusSnapshot | null,
): RobotStatusBody | null {
  if (!observation) return previous?.body ?? null
  const previousBody = previous?.body?.sessionId === observation.sessionId
    ? previous.body
    : null
  const state = isRecord(observation.state) ? observation.state : {}
  const body = isRecord(state.body) ? state.body : {}
  const motionAvailable = typeof body.motionAvailable === 'boolean'
    ? body.motionAvailable
    : previousBody?.motion.available ?? null
  return {
    sessionId: observation.sessionId,
    environmentId: observation.environmentId,
    connectionStatus: previousBody?.connectionStatus ?? '',
    observationAt: observation.timestamp,
    telemetryAt: previousBody?.telemetryAt ?? '',
    battery: previousBody?.battery ?? { voltage: null, observedAt: '' },
    motion: {
      available: motionAvailable,
      activity: previousBody?.motion.activity ?? '',
      observedAt: previousBody?.motion.observedAt ?? '',
    },
    state,
    telemetry: previousBody?.telemetry ?? {},
    capabilities: observation.capabilities as unknown as Record<string, unknown>,
  }
}

function selectedFrame(value: unknown): EnvironmentVisualFrame | null {
  if (!Array.isArray(value)) return null
  return value.find(frame => isRecord(frame) && cleanText(frame.id, 200)) as EnvironmentVisualFrame | undefined ?? null
}

function statusTask(
  inputs: Record<string, unknown>,
  previousTask: ExecutionObjective | null,
  now: string,
  executionId: string,
): ExecutionObjective | undefined {
  const decision = isRecord(inputs.taskDecision) ? inputs.taskDecision : null
  const terminal = isRecord(inputs.terminalFeedback)
    ? inputs.terminalFeedback as unknown as EnvironmentFeedback
    : null
  const bridgeRecord = isRecord(inputs.bridgeRecord) ? inputs.bridgeRecord : null
  const dispatchedId = cleanText(firstRecord(bridgeRecord?.commands)?.id, 200)
  // This task belongs to the current execution, not the shared status snapshot.
  // Dispatch and matching receipts advance its action facts independently of an
  // optional model decision about the objective itself.
  if (!decision && (!previousTask || (!dispatchedId && terminal?.actionId !== previousTask.actionId))) return undefined
  const userInstruction = cleanText(inputs.userInstruction, 4_000)
  const objective = previousTask?.desireId ? previousTask.objective : decision ? cleanText(decision.objective, 1_000) : previousTask!.objective
  if (!objective) return undefined
  const suppliedInstruction = cleanText(inputs.instruction, 4_000) || userInstruction
  const newUserTurn = !previousTask
  const instruction = previousTask?.instruction || suppliedInstruction || objective
  const selected = taskAction(currentAction(inputs))
  const id = actionId(inputs)
  const sameAction = Boolean(previousTask && (!id || id === previousTask.actionId))
  const frame = selectedFrame(inputs.frames)
  const previousBaseline = !newUserTurn ? previousTask?.baselineFrame ?? null : null
  return {
    objectiveId: previousTask?.objectiveId ?? randomUUID(),
    executionId,
    ...(previousTask?.desireId ? { desireId: previousTask.desireId, desirePlanId: previousTask.desirePlanId, desirePlanVersion: previousTask.desirePlanVersion, desireStepOrder: previousTask.desireStepOrder } : {}),
    completionCriteria: previousTask?.desireId ? previousTask.completionCriteria : cleanText(decision?.completionCriteria, 2_000) || previousTask?.completionCriteria || objective,
    objective,
    instruction: instruction || objective,
    source: previousTask?.source || (inputs.inputSource === 'autonomy' ? 'autonomy' : 'user'),
    decision: decision ? {
      outcome: cleanText(decision.outcome, 80),
      reason: cleanText(decision.reason, 1_000),
      objectiveComplete: decision.objectiveComplete === true,
      ...(cleanText(decision.continuationPolicy, 80) ? { continuationPolicy: cleanText(decision.continuationPolicy, 80) } : {}),
      ...(cleanText(decision.requiredCompletionBasis, 80) ? { requiredCompletionBasis: cleanText(decision.requiredCompletionBasis, 80) } : {}),
      ...(cleanText(decision.motionClass, 80) ? { motionClass: cleanText(decision.motionClass, 80) } : {}),
      ...(cleanText(decision.actionPurpose, 80) ? { actionPurpose: cleanText(decision.actionPurpose, 80) } : {}),
      ...(cleanText(decision.observationSummary, 500) ? { observationSummary: cleanText(decision.observationSummary, 500) } : {}),
      ...(cleanText(decision.visualEvidenceMode, 80) ? { visualEvidenceMode: cleanText(decision.visualEvidenceMode, 80) } : {}),
      ...(cleanText(decision.completionEvidence, 1_000) ? { completionEvidence: cleanText(decision.completionEvidence, 1_000) } : {}),
      ...(cleanText(decision.nextInstruction, 1_000) ? { nextInstruction: cleanText(decision.nextInstruction, 1_000) } : {}),
    } : previousTask!.decision,
    selectedAction: selected ?? (!newUserTurn ? previousTask?.selectedAction ?? null : null),
    actionId: id || (!newUserTurn ? previousTask?.actionId ?? '' : ''),
    actionStatus: cleanText(terminal?.type, 80)
      || cleanText(bridgeRecord?.status, 80)
      || (sameAction ? previousTask?.actionStatus ?? '' : ''),
    feedback: terminal
      ? {
          type: terminal.type,
          actionId: terminal.actionId ?? id,
          message: cleanText(terminal.message, 500),
          observedAt: now,
        }
      : sameAction
        ? previousTask?.feedback ?? null
        : null,
    baselineFrame: decision?.visualEvidenceMode === 'comparison' && frame
      ? {
          id: frame.id,
          timestamp: frame.timestamp,
          ...(frame.source ? { source: frame.source } : {}),
          ...(cleanText(frame.metadata?.correlationId, 200)
            ? { correlationId: cleanText(frame.metadata?.correlationId, 200) }
            : {}),
        }
      : previousBaseline,
    updatedAt: now,
  }
}

export const robotStatusOutNode = defineNode({
  id: 'robot_status_out',
  name: 'Robot Status Out',
  category: 'output',
  inputs: [
    { name: 'visualObservation', type: 'object', optional: true, description: 'Image-linked record from Save Visual Observation; source capture times remain unchanged' },
    { name: 'observation', type: 'object', optional: true, description: 'Current Environment Bridge observation' },
    { name: 'instruction', type: 'string', optional: true, description: 'Current resolved instruction' },
    { name: 'userInstruction', type: 'string', optional: true, description: 'Current human instruction, when present' },
    { name: 'inputSource', type: 'string', optional: true, description: 'Instruction provenance: user or autonomy' },
    { name: 'taskDecision', type: 'object', optional: true, description: 'Validated task decision authored by the Environment LLM' },
    { name: 'actions', type: 'array', optional: true, description: 'Validated advertised actions selected by the Environment LLM' },
    { name: 'generatedActions', type: 'array', optional: true, description: 'Validated freestyle actions from Movement Generator' },
    { name: 'response', type: 'string', optional: true, description: 'Model-authored conversational response' },
    { name: 'terminalFeedback', type: 'object', optional: true, description: 'Correlated terminal action feedback' },
    { name: 'actionContext', type: 'object', optional: true, description: 'Matched Work Coordinator record for the returning robot result' },
    { name: 'bridgeRecord', type: 'object', optional: true, description: 'Environment Bridge dispatch result when this pass sent an action' },
    { name: 'frames', type: 'array', optional: true, description: 'Validated current frame metadata' },
  ],
  outputs: [
    { name: 'status', type: 'object', description: 'Updated canonical Robot Status snapshot' },
    { name: 'context', type: 'object', description: 'Updated snapshot for downstream context' },
    { name: 'task', type: 'object', description: 'Current LLM-authored task record' },
    { name: 'lastAction', type: 'object', description: 'Latest selected or completed robot action' },
    { name: 'path', type: 'string', description: 'Profile-resolved Robot Status path' },
    { name: 'persisted', type: 'boolean', description: 'Whether Robot Status was atomically updated' },
  ],
  properties: {},
  description: 'Atomically updates the canonical Robot Status file from one completed Environment workflow pass. It does not call a model or choose an action.',
  async execute(inputs, context) {
    const username = cleanText(context.username, 160)
    if (!username) throw new Error('Robot Status Out requires an authenticated username')
    if (!context.graphExecution) throw new Error('Robot Status Out requires checkpointed execution')
    const task = statusTask(inputs, context.graphExecution.task(), new Date().toISOString(), context.graphExecution.executionId)
    if (task) context.graphExecution.recordTask(task)
    return projectRobotStatus(inputs, context, task)
  },
})

/** Publish owned action facts without replacing the active executor's task. */
function projectRobotStatus(inputs: Record<string, unknown>, context: NodeExecutionContext, task?: ExecutionObjective) {
  const username = cleanText(context.username, 160)
  const previous = loadRobotStatus(username)
  const observation = isRecord(inputs.observation)
    ? inputs.observation as unknown as EnvironmentObservation
    : null
  const now = new Date().toISOString()
  const action = lastAction(inputs, previous, now)
  const decision = isRecord(inputs.taskDecision) ? inputs.taskDecision : null
  const response = cleanText(inputs.response, 1_000)
  const visualObservation = inputs.visualObservation as import('../../robot/visual-observation.js').VisualObservationRecord | null | undefined
  const userInstruction = cleanText(inputs.userInstruction, 500)
    || (inputs.inputSource === 'user' ? cleanText(inputs.instruction, 500) : '')
  const reportedEnvironment = cleanText(visualObservation?.summary, 1_000)
    || cleanText(decision?.observationSummary, 1_000)
  const reportedSummary = reportedEnvironment
    || response
    || cleanText(decision?.reason, 1_000)
    || userInstruction
  const semanticSummary = reportedSummary || previous?.situation.situationalSummary || ''
  const previousSituation = previous?.situation
  const obsState = observation && isRecord(observation.state) ? observation.state : null
  const obsBody = obsState && isRecord(obsState.body) ? obsState.body : null
  const currentRobotId = cleanText(obsBody?.robotId, 160)
  const previousBodyState = previous?.body?.state && isRecord(previous.body.state) ? previous.body.state : null
  const previousBodyRecord = previousBodyState && isRecord(previousBodyState.body) ? previousBodyState.body : null
  const previousRobotId = cleanText(previousBodyRecord?.robotId, 160) || cleanText(previous?.lastAction?.robotId, 160)
  const crossRobotChanged = Boolean(currentRobotId && previousRobotId && currentRobotId !== previousRobotId)
  const cameraOffline = obsBody?.cameraReady === false
  const livePerception = obsState && isRecord(obsState.perception) ? obsState.perception : null
  const livePerceptionSummary = !cameraOffline ? cleanText(livePerception?.summary, 1_000) : ''
  const retainedEnvironmentDescription = cameraOffline || crossRobotChanged
    ? ''
    : (previousSituation?.environmentDescription || '')
  const nextEnvironmentDescription = reportedEnvironment
    || livePerceptionSummary
    || retainedEnvironmentDescription
    || (!cameraOffline ? semanticSummary : '')
  const clearedStaleEnvironmentDescription = Boolean(
    (cameraOffline || crossRobotChanged)
    && previousSituation?.environmentDescription
    && !nextEnvironmentDescription,
  )
  const previousUncertaintyEnvAt = previous?.situationEvidence?.uncertainties?.sourceUpdatedAt.environment ?? ''
  const clearSupersededUncertainties = Boolean(
    visualObservation?.frames?.length
    && observation?.timestamp
    && obsBody?.authenticated === true
    && obsBody?.motionAvailable === true
    && (!previousUncertaintyEnvAt || observation.timestamp > previousUncertaintyEnvAt),
  )
  const nextSituation = {
    situationalSummary: semanticSummary,
    environmentDescription: nextEnvironmentDescription,
    currentGoal: task?.decision.objectiveComplete === true || task?.decision.outcome === 'abandon'
      ? ''
      : task?.objective || previousSituation?.currentGoal || '',
    currentIntent: cleanText(decision?.reason, 500)
      || context.graphExecution!.task()?.decision.reason
      || '',
    userContext: userInstruction || previousSituation?.userContext || '',
    uncertainties: clearSupersededUncertainties ? [] : (previousSituation?.uncertainties ?? []),
  }
  const situation = nextSituation
  const sourceUpdatedAt = previous?.sourceUpdatedAt ?? {
    environment: '',
    telemetry: '',
    conversation: '',
    robotHistory: '',
    agency: '',
  }
  const sources = {
    ...(visualObservation ? { latestVisualObservation: visualObservation } : {}),
    generatedAt: now,
    sourceUpdatedAt: {
      ...sourceUpdatedAt,
      environment: observation?.timestamp || sourceUpdatedAt.environment,
      conversation: userInstruction || response ? now : sourceUpdatedAt.conversation,
      robotHistory: isRecord(inputs.terminalFeedback) || isRecord(inputs.bridgeRecord) ? now : sourceUpdatedAt.robotHistory,
    },
    body: bodyFromObservation(observation, previous),
    lastAction: action,
    task,
    activeDesires: previous?.agency.activeDesires ?? [],
  }
  // Only an actual new semantic input renews its field's provenance. A receipt
  // can update the summary without making retained user facts or uncertainties new.
  const situationEvidence: RobotStatusSituationEvidence = {}
  const suppliedSummary = Boolean(reportedSummary)
  for (const field of [
    ...(suppliedSummary ? ['situationalSummary'] as const : []),
    ...(reportedEnvironment || livePerceptionSummary || clearedStaleEnvironmentDescription || (!previousSituation?.environmentDescription && suppliedSummary && !cameraOffline) ? ['environmentDescription'] as const : []),
    ...(userInstruction ? ['userContext'] as const : []),
    ...(clearSupersededUncertainties ? ['uncertainties'] as const : []),
  ]) situationEvidence[field] = {
    recordedAt: now,
    sourceUpdatedAt: sources.sourceUpdatedAt,
    visualFrames: visualObservation?.frames ?? [],
  }
  const attributedSources = { ...sources, situationEvidence }
  context.graphExecution!.dispatch({ kind: 'robot_status', payload: { situation, sources: attributedSources } })
  const status = buildRobotStatusProjection(previous, {
    currentTask: task ?? context.graphExecution!.task(),
    parkedGoals: (previous?.parkedGoals ?? []).filter(goal => goal.executionId !== context.graphExecution!.executionId),
  }, situation, attributedSources)
  return {
    status,
    context: status,
    task: task ?? context.graphExecution!.task(),
    lastAction: status.lastAction,
    path: robotStatusPath(username),
    persisted: true,
  }
}
