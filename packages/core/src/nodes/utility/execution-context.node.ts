import { defineNode } from '../types.js'
import { isDeepStrictEqual } from 'node:util'
import type { ExecutionEvent } from '../../durable-execution/types.js'
import { projectSelectorState } from '../../environment-interface/task-selection.js'

export const EXECUTION_OBSERVATION_ENCODING = 'First observation is complete; later observationChanges replace or remove the named path relative to the previous observation. Image references retain their recorded time.'

// Lossless changes avoid repeating an entire capability/body envelope after
// every action. This is a model-context representation, not another event store.
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function observationChanges(before: any, after: any, path: string[] = []): Array<Record<string, unknown>> {
  if (isDeepStrictEqual(before, after)) return []
  if (isPlainObject(before) && isPlainObject(after)) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])].flatMap(key => (
      key in after ? observationChanges(before[key], after[key], [...path, key])
        : [{ path: [...path, key], removed: true }]
    ))
  }
  if (Array.isArray(before) && Array.isArray(after)
    && before.length === after.length && before.length > 0
    && before.every(isPlainObject) && after.every(isPlainObject)) {
    return before.flatMap((item, index) => observationChanges(item, after[index], [...path, String(index)]))
  }
  return [{ path, value: after }]
}

function compactFeedbackEntry(feedback: unknown): unknown {
  if (!isPlainObject(feedback) || !isPlainObject(feedback.data) || !isPlainObject(feedback.data.observation)) {
    return feedback
  }
  const nestedObs = feedback.data.observation
  if ('joints' in nestedObs || 'imu' in nestedObs || 'capabilities' in nestedObs || 'state' in nestedObs) {
    const obsRef: Record<string, unknown> = {}
    for (const key of ['id', 'sessionId', 'timestamp', 'epoch', 'mode', 'posture'] as const) {
      if (nestedObs[key] !== undefined) obsRef[key] = nestedObs[key]
    }
    return {
      ...feedback,
      data: {
        ...feedback.data,
        observation: obsRef,
      },
    }
  }
  return feedback
}

// Execution text carries camera references. Pixel bytes remain in durable
// receipts/frames and reach models only through the selected image-input path.
export function executionPayloadContext(value: any): any {
  if (!value || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(executionPayloadContext)
  const isFrame = typeof value.id === 'string' && typeof value.timestamp === 'string'
    && ('dataUrl' in value || typeof value.mimeType === 'string' && value.mimeType.startsWith('image/'))
  return Object.fromEntries(Object.entries(value)
    .filter(([key, child]) => !(isFrame && key === 'dataUrl')
      && !(key === 'url' && typeof child === 'string' && child.startsWith('data:image/')))
    .map(([key, child]) => [key, executionPayloadContext(child)]))
}

const RAW_POSITION_TELEMETRY_KEYS = new Set([
  'depthSpatial', 'depthPreview', 'attitude', 'intrinsics',
  'calibrationId', 'modelId', 'distanceDefinition',
  'motionClock', 'receivedAtMonotonic', 'inferenceMs',
])
const RAW_YAW_TELEMETRY_KEYS = new Set(['imu', 'bootId', 'timestampUs'])
const RAW_CAMERA_TELEMETRY_KEYS = new Set(['receivedAtMonotonic'])

function omitKeys(value: unknown, keys: Set<string>): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(([key]) => !keys.has(key)))
}

/**
 * Strips raw sensor grids, IMU/servo buffers, and camera calibration metadata
 * from a locomotion measurement while retaining semantic pose, heading,
 * validity, uncertainty, and provenance fields.
 */
export function compactLocomotionMeasurement(measurement: unknown): unknown {
  if (!measurement || typeof measurement !== 'object' || Array.isArray(measurement)) return measurement
  const record = measurement as Record<string, unknown>
  return {
    ...record,
    ...(record.position !== undefined ? { position: omitKeys(record.position, RAW_POSITION_TELEMETRY_KEYS) } : {}),
    ...(record.yaw !== undefined ? { yaw: omitKeys(record.yaw, RAW_YAW_TELEMETRY_KEYS) } : {}),
    ...(record.camera !== undefined ? { camera: omitKeys(record.camera, RAW_CAMERA_TELEMETRY_KEYS) } : {}),
  }
}

function isDeadlineWatchdogWorkResult(payload: unknown): boolean {
  if (!isPlainObject(payload) || !isPlainObject(payload.result)) return false
  const result = payload.result
  if (Array.isArray(result.graphResults) && result.graphResults.length > 0) return false
  if (result.state === 'cancelled' && result.error == null && result.result == null) return true
  if (result.state === 'completed' && isPlainObject(result.result)) {
    const keys = Object.keys(result.result)
    return keys.length > 0 && keys.every(key => key === 'sessionId' || key === 'actionId')
  }
  return false
}

/**
 * Strips internal durable-scheduler loop churn (cancelled/duplicate wakeups,
 * superseded intermediate locomotion polling resumes, and 2s active-task-deadline
 * watchdog ticks) from model-facing execution context while preserving all real
 * actions, observations, perception diffs, physical receipts, and specialist results.
 */
export function filterExecutionLoopChurn(events: ExecutionEvent[]): ExecutionEvent[] {
  const latestLocomotionResumeByPrefix = new Map<string, number>()
  events.forEach((event, index) => {
    if (event?.kind !== 'resume_result' || !isPlainObject(event.payload)) return
    const effectId = typeof event.payload.effectId === 'string' ? event.payload.effectId : ''
    const markerIndex = effectId.indexOf(':resume:locomotion:')
    if (markerIndex === -1) return
    if (isPlainObject(event.payload.result) && event.payload.result.state === 'cancelled') return
    latestLocomotionResumeByPrefix.set(effectId.slice(0, markerIndex), index)
  })

  return events.filter((event, index) => {
    if (!event || !isPlainObject(event.payload)) return true
    if (event.kind === 'resume_result') {
      const result = isPlainObject(event.payload.result) ? event.payload.result : undefined
      if (result?.state === 'cancelled') return false
      if (isPlainObject(result?.result) && result.result.alreadyCommitted === true) return false
      const effectId = typeof event.payload.effectId === 'string' ? event.payload.effectId : ''
      const markerIndex = effectId.indexOf(':resume:locomotion:')
      if (markerIndex !== -1) {
        return latestLocomotionResumeByPrefix.get(effectId.slice(0, markerIndex)) === index
      }
      return true
    }
    if (event.kind === 'work_result' && isDeadlineWatchdogWorkResult(event.payload)) {
      return false
    }
    return true
  })
}

export function executionEventContext(events: ExecutionEvent[]) {
  let previousObservation: unknown
  let previousMeasurement: unknown
  return events.map(event => {
    let payload = executionPayloadContext(event.payload) as Record<string, any>
    event = { ...event, payload }
    if (event.kind === 'autonomy_trigger' && isPlainObject(payload?.robotOperatorContext)
      && 'selectedContext' in payload.robotOperatorContext) {
      const { selectedContext: _selectedContext, ...robotOperatorContext } = payload.robotOperatorContext
      payload = { ...payload, robotOperatorContext }
      event = { ...event, payload }
    }
    if (event.kind === 'work_result') {
      const processResult = payload?.result?.result
      if (payload?.result?.graphResults?.length && processResult && typeof processResult === 'object') {
        // Worker stdout remains in the work receipt. Actual graph returns, not
        // terminal logging, are the specialist's semantic result.
        payload = {
          ...payload,
          result: {
            ...payload.result,
            result: Object.fromEntries(Object.entries(processResult).filter(([key]) => key !== 'stdout' && key !== 'stderr')),
          },
        }
        event = { ...event, payload }
      }
      const vision = payload?.result?.result?.vision
      if (vision && typeof vision === 'object' && vision.locomotionMeasurement !== undefined) {
        payload = {
          ...payload,
          result: {
            ...payload.result,
            result: {
              ...payload.result.result,
              vision: {
                ...vision,
                locomotionMeasurement: compactLocomotionMeasurement(vision.locomotionMeasurement),
              },
            },
          },
        }
        event = { ...event, payload }
      }
    }
    if (event.kind === 'physical_result' && isPlainObject(payload?.feedback)) {
      const compacted = compactFeedbackEntry(payload.feedback)
      if (compacted !== payload.feedback) {
        payload = { ...payload, feedback: compacted }
        event = { ...event, payload }
      }
    }
    if (event.kind === 'perception_received' && payload?.locomotionMeasurement !== undefined) {
      const current = compactLocomotionMeasurement(payload.locomotionMeasurement)
      const projected = previousMeasurement
        ? { ...payload, locomotionMeasurement: undefined, observationChanges: observationChanges(previousMeasurement, current) }
        : { ...payload, locomotionMeasurement: current }
      previousMeasurement = current
      return { ...event, payload: projected }
    }
    const observation = payload?.environmentObservation
    if (!observation) return event
    const projectedState = projectSelectorState(observation.state)
    let state = projectedState && typeof projectedState === 'object'
      && 'locomotionMeasurement' in projectedState && projectedState.locomotionMeasurement !== undefined
      ? { ...projectedState, locomotionMeasurement: compactLocomotionMeasurement(projectedState.locomotionMeasurement) }
      : projectedState
    if (isPlainObject(state) && isPlainObject(state.gateway) && isPlainObject(state.gateway.selectedRobot)
      && 'status' in state.gateway.selectedRobot) {
      const { status: _rawStatus, ...selectedRobot } = state.gateway.selectedRobot
      state = { ...state, gateway: { ...state.gateway, selectedRobot } }
    }
    const feedback = Array.isArray(observation.feedback)
      ? observation.feedback.map(compactFeedbackEntry)
      : observation.feedback
    const current = {
      ...observation,
      state,
      ...(feedback !== undefined ? { feedback } : {}),
    }
    const projected = previousObservation
      ? { ...payload, environmentObservation: undefined, observationChanges: observationChanges(previousObservation, current) }
      : { ...payload, environmentObservation: current }
    previousObservation = current
    return { ...event, payload: projected }
  })
}

export const executionContextNode = defineNode({
  id: 'execution_context', name: 'Current Execution', category: 'context',
  description: 'Reads this execution’s checkpointed objective and ordered events. Robot Status and conversation history do not own or replace this task.',
  inputs: [
    { name: 'routingAnalysis', type: 'object', optional: true, description: 'Intent routing decision for this workflow pass' },
    { name: 'responseEntry', type: 'message', optional: true, description: 'Delivered response from this workflow pass' },
    { name: 'instructionEntry', type: 'message', optional: true, description: 'Original admitted input for continuation' },
    { name: 'resultContext', type: 'object', optional: true, description: 'Returned task observation context' },
    { name: 'taskResult', type: 'object', optional: true, description: 'Current program result, including an unfinished input or planning handoff' },
  ],
  outputs: [
    { name: 'reviewContext', type: 'object', description: 'Returned evidence and input provenance for the existing review workflow' },
    { name: 'context', type: 'object', description: 'Execution identity, task and recent event facts' },
    { name: 'task', type: 'object', description: 'Checkpointed task, or null for an execution without a task' },
    { name: 'activeExecutions', type: 'array', description: 'Other unfinished executions available for user steering' },
    { name: 'needsGoalReview', type: 'boolean', description: 'An unfinished non-Agency objective eligible for assessment by Robot Goal Review' },
    { name: 'awaitContext', type: 'boolean', description: 'The objective is awaiting new input, not another immediate review' },
    { name: 'hasActiveTask', type: 'boolean', description: 'Whether the saved LLM decision leaves an objective unfinished' },
  ],
  properties: {},
  propertySchemas: {},
  async execute(inputs, context) {
    if (!context.graphExecution) throw new Error('Current Execution requires the durable graph runtime')
    let task = context.graphExecution.task()
    const events = context.graphExecution.events()
    if (
      task
      && inputs.taskResult?.done === true
      && !task.decision.objectiveComplete
      && task.decision.continuationPolicy === 'none'
      && task.decision.requiredCompletionBasis === 'action_result'
      && !['wait', 'request_user', 'report', 'abandon', 'cancel', 'complete', 'failed'].includes(task.decision.outcome)
      && task.actionId
      && task.feedback?.actionId === task.actionId
    ) {
      if (
        task.feedback.type === 'completed'
        && !inputs.taskResult.failure
        && !inputs.taskResult.identificationError
        && task.selectedAction?.type !== 'stop'
      ) {
        const evidence = task.decision.completionEvidence?.trim()
          || task.feedback.message?.trim()
          || `Action ${task.actionId} (${task.selectedAction?.type ?? 'robot'}) completed`
        task = {
          ...task,
          decision: {
            ...task.decision,
            outcome: 'complete',
            objectiveComplete: true,
            completionEvidence: evidence,
          },
          updatedAt: new Date().toISOString(),
        }
        context.graphExecution.recordTask(task)
      } else if (['failed', 'rejected', 'expired', 'cancelled'].includes(task.feedback.type)) {
        task = {
          ...task,
          decision: {
            ...task.decision,
            outcome: 'failed',
            objectiveComplete: false,
          },
          updatedAt: new Date().toISOString(),
        }
        context.graphExecution.recordTask(task)
      }
    }
    const finishedReport = task?.decision.outcome === 'report' && task.decision.continuationPolicy === 'none'
    const hasActiveTask = Boolean(task && !task.decision.objectiveComplete && !finishedReport && !['abandon', 'cancel', 'complete', 'failed'].includes(task.decision.outcome))
    const awaitingInput = (
      ['wait', 'request_user'].includes(task?.decision.outcome ?? '')
      || !finishedReport && task?.decision.continuationPolicy === 'none' && task.decision.requiredCompletionBasis === 'user_input'
    )
    const allowDesireStepReview = Boolean(task?.desireId && (context.robotOperatorContext as Record<string, unknown> | undefined)?.desireStepReview === true)
    const hasReviewableGoal = hasActiveTask && (!task?.desireId || allowDesireStepReview)
    const responseEntry = inputs.responseEntry ?? context.environmentResponseEntry
    const routingAnalysis = inputs.routingAnalysis ?? context.environmentRoutingAnalysis
    const needsGoalReview = (routingAnalysis?.needsGoalReview === true || context.autonomy === true || Boolean(context.robotOperatorContext?.plannerDecision))
      && hasReviewableGoal
      && !awaitingInput && (!inputs.taskResult || inputs.taskResult.done === true)
    return {
      reviewContext: { ...inputs.resultContext,
        environmentRoutingAnalysis: routingAnalysis,
        userMessageEntry: inputs.instructionEntry ?? context.userMessageEntry,
        environmentResponseEntry: responseEntry },
      activeExecutions: context.graphExecution.activeExecutions(),
      context: { executionId: context.graphExecution.executionId, task,
        ...(routingAnalysis ? { routingAnalysis } : {}),
        ...(responseEntry ? { responseEntry } : {}),
        latestEventSequence: events.at(-1)?.sequence ?? 0,
        observationEncoding: EXECUTION_OBSERVATION_ENCODING,
        events: executionEventContext(filterExecutionLoopChurn(events)) },
      task,
      hasActiveTask,
      awaitContext: hasActiveTask && !task?.desireId && awaitingInput,
      needsGoalReview,
    }
  },
})
