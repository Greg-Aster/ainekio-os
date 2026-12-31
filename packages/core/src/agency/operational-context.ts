import { readRobotStatusLive } from '../robot/robot-status-live.js'
import { readEnvironmentBridgeState } from '../environment-interface/store.js'
import { projectSpatialAffordances } from '../environment-interface/task-selection.js'
import { openExecutionStore } from '../durable-execution/storage.js'
import { ExecutionCheckpointer } from '../durable-execution/checkpointer.js'
import { executionEventContext } from '../durable-execution/execution-context-helpers.js'
import type { ExecutionEvent, ExecutionObjective, ExecutionRecord, StepExecutionSnapshot } from '../durable-execution/types.js'

type SavedNode = {
  nodeId?: string; definition?: { type?: string }; status?: string;
  startTime?: number; endTime?: number; outputs?: Record<string, any>;
}
type SavedCheckpoint = { namespace: string; checkpointId: string; nodes: Array<[string, SavedNode]> }

function compactDesireCapabilities(caps: unknown): unknown {
  if (!caps || typeof caps !== 'object' || Array.isArray(caps)) return caps
  const { expressionLibrary: _expressionLibrary, ...rest } = caps as Record<string, unknown>
  const locomotion = rest.locomotion && typeof rest.locomotion === 'object' && !Array.isArray(rest.locomotion)
    ? (() => {
        const { programSteps: _programSteps, ...restLocomotion } = rest.locomotion as Record<string, unknown>
        return restLocomotion
      })()
    : rest.locomotion
  return {
    ...rest,
    ...(locomotion !== undefined ? { locomotion } : {}),
  }
}

const EMBEDDING_ARRAY_KEYS = new Set(['vector', 'embedding', 'embeddings'])

function isDisplayIndicatorChrome(payload: Record<string, any> | undefined): boolean {
  const action = payload?.action
  if (action && typeof action === 'object' && action.type === 'faceExpression' && Boolean(action.displayToken || action.displayIfToken)) {
    return true
  }
  const command = payload?.feedback?.data?.command
  return command === 'faceExpression' && payload?.feedback?.type === 'accepted'
}

function isMovementSteeringChrome(ev: ExecutionEvent, payload: Record<string, any> | undefined): boolean {
  const nested = payload?.result?.result
  return Boolean(
    payload?.action?.movementUpdate
    || payload?.feedback?.data?.movementUpdate
    || nested?.action?.movementUpdate
    || nested?.feedback?.data?.movementUpdate
    || (typeof ev.eventId === 'string' && ev.eventId.startsWith('update:')),
  )
}

function isInternalFrameCaptureChrome(payload: Record<string, any> | undefined): boolean {
  const nested = payload?.result?.result
  return payload?.action?.type === 'captureImage'
    || payload?.feedback?.data?.command === 'captureImage'
    || nested?.action?.type === 'captureImage'
    || nested?.feedback?.data?.command === 'captureImage'
}

function isNumericEmbeddingArray(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0 && value.every(item => typeof item === 'number')
}

function stripNumericEmbeddings(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(item => stripNumericEmbeddings(item))
  }
  if (!value || typeof value !== 'object') return value
  const sanitized: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (EMBEDDING_ARRAY_KEYS.has(key) && isNumericEmbeddingArray(entry)) continue
    sanitized[key] = stripNumericEmbeddings(entry)
  }
  return sanitized
}

/** Project retained decisions separately from their actual returned evidence. */
export function projectDesireExecutionEvidence(
  record: ExecutionRecord,
  admission: { context?: Record<string, any> },
  task: ExecutionObjective | null,
  events: ExecutionEvent[],
  checkpoints: SavedCheckpoint[],
) {
  const instructions: Array<Record<string, unknown>> = []
  const selections: Array<Record<string, unknown>> = []
  for (const checkpoint of checkpoints) {
    for (const [nodeId, node] of checkpoint.nodes) {
      const output = node.outputs
      if (!output || node.status !== 'completed') continue
      const provenance = { nodeId, nodeType: node.definition?.type, checkpointId: checkpoint.checkpointId,
        namespace: checkpoint.namespace, startedAt: node.startTime, completedAt: node.endTime }
      if (node.definition?.type === 'user_input') {
        instructions.push({ ...provenance, message: output.message, entry: output.entry,
          instructionSource: output.instructionSource })
      } else if (node.definition?.type === 'environment_event_request') {
        instructions.push({ ...provenance, message: output.message, plannerDecision: output.plannerDecision })
      }
      if (node.definition?.type === 'embodied_tool_wait') {
        const hasTerminalReply = output.done === true && typeof output.finalReply === 'string' && output.finalReply.trim().length > 0
        if (output.taskDecision == null && output.objectiveCommitted !== true && !output.terminalStatus && !hasTerminalReply) {
          continue
        }
        selections.push({ ...provenance, taskDecision: output.taskDecision,
          bridgeRecord: output.bridgeRecord, terminalFeedback: output.terminalFeedback,
          finalReply: output.finalReply, done: output.done })
      } else if (node.definition?.type === 'embodied_tool_dispatch') {
        if (typeof output.speechText === 'string' && output.speechText.trim().length > 0) {
          selections.push({ ...provenance, speechText: output.speechText })
        }
      }
    }
  }
  const byTime = (a: Record<string, unknown>, b: Record<string, unknown>) => Number(a.startedAt ?? 0) - Number(b.startedAt ?? 0)
  // Retain all semantic execution evidence (actions, receipts, user inputs, work results,
  // visual/text observations, and boundary observations/perception) without internal
  // step-loop wakeups, duplicate command-delivery wrappers, transient display-token chrome,
  // continuous active-task steering ticks, internal frame-grab/vision-read plumbing,
  // or intermediate 10 Hz sensor ticks.
  const terminalPhysicalActionIds = new Set<string>()
  const suppressedChromeActionIds = new Set<string>()
  for (const ev of events) {
    const payload = ev.payload as Record<string, any> | undefined
    const actionId = ev.actionId ?? payload?.feedback?.actionId ?? payload?.result?.result?.feedback?.actionId
    if (typeof actionId !== 'string' || !actionId) continue
    if (ev.kind === 'physical_result' && isDisplayIndicatorChrome(payload)) {
      suppressedChromeActionIds.add(actionId)
      continue
    }
    if (isInternalFrameCaptureChrome(payload)) {
      suppressedChromeActionIds.add(actionId)
      continue
    }
    if (isMovementSteeringChrome(ev, payload)) {
      suppressedChromeActionIds.add(actionId)
      continue
    }
    if (ev.kind === 'physical_result') {
      terminalPhysicalActionIds.add(actionId)
    }
  }
  const firstObsIndex = events.findIndex(ev => ev.kind === 'observation_received')
  let lastObsIndex = -1
  let lastPerceptionIndex = -1
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (lastObsIndex === -1 && events[i]?.kind === 'observation_received') lastObsIndex = i
    if (lastPerceptionIndex === -1 && events[i]?.kind === 'perception_received') lastPerceptionIndex = i
    if (lastObsIndex !== -1 && lastPerceptionIndex !== -1) break
  }
  const relevantEvents = events.filter((ev, index) => {
    const payload = ev.payload as Record<string, any> | undefined
    const actionId = ev.actionId ?? payload?.feedback?.actionId ?? payload?.result?.result?.feedback?.actionId
    if (ev.kind !== 'observation_received' && typeof actionId === 'string' && suppressedChromeActionIds.has(actionId)) return false
    if (isDisplayIndicatorChrome(payload)) return false
    if (isMovementSteeringChrome(ev, payload)) return false
    if (isInternalFrameCaptureChrome(payload)) return false
    if (ev.kind === 'resume_result') return false
    if (ev.kind === 'action_accepted' && typeof actionId === 'string' && terminalPhysicalActionIds.has(actionId)) {
      return false
    }
    if (ev.kind === 'perception_received') return index === lastPerceptionIndex
    if (ev.kind === 'work_result') {
      if (payload?.handler === 'environment.visual-read' || payload?.handler === 'environment.cancel-owned-work') {
        return false
      }
      const workPayload = payload?.result?.result
      if (workPayload?.vision?.operation) return false
      if (typeof workPayload?.deliveryStatus === 'string' && typeof actionId === 'string' && terminalPhysicalActionIds.has(actionId)) {
        return false
      }
    }
    if (ev.kind === 'observation_received') {
      if (index === firstObsIndex || index === lastObsIndex) return true
      const obs = payload?.environmentObservation
      return Boolean(Array.isArray(obs?.text) && obs.text.length > 0)
    }
    return true
  })
  const sanitizedEvents = relevantEvents.map(ev => {
    const baseEvent = ev.kind === 'work_result' && ev.payload !== undefined
      ? { ...ev, payload: stripNumericEmbeddings(ev.payload) }
      : ev
    const payload = baseEvent.payload as Record<string, any> | undefined
    const obs = payload?.environmentObservation
    if (!obs || typeof obs !== 'object') return baseEvent
    const nextCaps = obs.capabilities !== undefined ? compactDesireCapabilities(obs.capabilities) : obs.capabilities
    const state = obs.state
    const nextState = state && typeof state === 'object' && !Array.isArray(state)
      ? (() => {
          const {
            spatialCuriosity: _sc,
            freestyleMovement: _fm,
            gateway: _gw,
            recognition: _rec,
            perception: _perc,
            activeMovementUpdates: _amu,
            locomotionMeasurement: _lm,
            ...restState
          } = state
          return restState
        })()
      : state
    const { visuals: _visuals, ...restObs } = obs
    return {
      ...baseEvent,
      payload: {
        ...payload,
        environmentObservation: {
          ...restObs,
          ...(nextCaps !== undefined ? { capabilities: nextCaps } : {}),
          ...(nextState !== undefined ? { state: nextState } : {}),
        },
      },
    }
  })
  return {
    executionId: record.executionId, source: 'durable-execution', graph: record.definition.graphId,
    status: record.status, waitingReason: record.waitingReason,
    createdAt: record.createdAt, updatedAt: record.updatedAt, cancelledAt: record.cancelledAt,
    admittedInput: { userMessage: admission.context?.userMessage, userMessageEntry: admission.context?.userMessageEntry,
      bodyEventDecision: admission.context?.bodyEventDecision, autonomyDecision: admission.context?.autonomyDecision },
    instructions: instructions.sort(byTime), selections: selections.sort(byTime),
    task, events: executionEventContext(sanitizedEvents),
  }
}

/** Project turnOutcome from direct execution_step_state into the checkpoint evidence format. */
function stepStateCheckpoints(
  step: { stepId: string; updatedAt: number; state: StepExecutionSnapshot } | null,
): SavedCheckpoint[] {
  const outcome = step?.state?.turnOutcome
  if (!outcome || typeof outcome !== 'object') return []
  const completedAtMs = typeof outcome.completedAt === 'string' && Number.isFinite(Date.parse(outcome.completedAt))
    ? Date.parse(outcome.completedAt)
    : step.updatedAt
  const nodes: Array<[string, SavedNode]> = []
  if (outcome.userInput !== undefined) {
    const inputObj = outcome.userInput && typeof outcome.userInput === 'object' && !Array.isArray(outcome.userInput)
      ? outcome.userInput as Record<string, unknown>
      : { message: outcome.userInput }
    nodes.push(['step-user-input', {
      definition: { type: 'user_input' },
      status: 'completed',
      startTime: completedAtMs,
      endTime: completedAtMs,
      outputs: {
        message: inputObj.message ?? outcome.userInput,
        entry: inputObj.entry,
        instructionSource: inputObj.instructionSource,
      },
    }])
  }
  const hasFinalReply = typeof outcome.finalReply === 'string' && outcome.finalReply.trim().length > 0
  if (outcome.taskDecision != null || outcome.objectiveCommitted === true || outcome.terminalStatus || hasFinalReply) {
    nodes.push(['step-turn-outcome', {
      definition: { type: 'embodied_tool_wait' },
      status: 'completed',
      startTime: completedAtMs,
      endTime: completedAtMs,
      outputs: {
        taskDecision: outcome.taskDecision,
        bridgeRecord: outcome.bridgeRecord,
        terminalFeedback: outcome.terminalFeedback,
        finalReply: outcome.finalReply,
        done: outcome.done ?? hasFinalReply,
        objectiveCommitted: outcome.objectiveCommitted,
        terminalStatus: outcome.terminalStatus,
      },
    }])
  }
  if (typeof outcome.speechText === 'string' && outcome.speechText.trim().length > 0) {
    nodes.push(['step-speech', {
      definition: { type: 'embodied_tool_dispatch' },
      status: 'completed',
      startTime: completedAtMs,
      endTime: completedAtMs,
      outputs: { speechText: outcome.speechText },
    }])
  }
  return nodes.length ? [{ namespace: '__step_state__', checkpointId: step.stepId, nodes }] : []
}

/** Read existing selected-body facts and only current or explicitly linked executions. */
export async function readDesireOperationalContext(
  username: string,
  options: { executionIds?: string[]; sessionId?: string } = {},
) {
  const robotStatus = await readRobotStatusLive(username, options.sessionId)
  const bridge = readEnvironmentBridgeState()
  const session = robotStatus.sessionId ? bridge.sessions[robotStatus.sessionId] : undefined
  const ids = new Set([
    ...(options.executionIds ?? []),
    ...robotStatus.executions.map(execution => execution.executionId),
  ])
  const store = openExecutionStore(username)
  const executions: ReturnType<typeof projectDesireExecutionEvidence>[] = []
  const unavailableExecutionIds: string[] = []
  try {
    const known = new Map(store.list(username).map(record => [record.executionId, record]))
    for (const id of ids) {
      const record = known.get(id)
      if (!record) { unavailableExecutionIds.push(id); continue }
      const stepCheckpoints = stepStateCheckpoints(store.readStepState<StepExecutionSnapshot>(id))
      const reader = new ExecutionCheckpointer(store, { executionId: id, generation: 0, owner: 'desire-context-read' })
      const legacyCheckpoints = await reader.completedNodeOccurrences({
        user_input: ['message', 'entry', 'instructionSource'],
        environment_event_request: ['message', 'plannerDecision'],
        embodied_tool_wait: ['taskDecision', 'bridgeRecord', 'terminalFeedback', 'finalReply', 'done', 'objectiveCommitted', 'terminalStatus'],
        embodied_tool_dispatch: ['speechText'],
      })
      const checkpoints = [...stepCheckpoints, ...legacyCheckpoints]
      executions.push(projectDesireExecutionEvidence(record, store.entryOrNull(id) ?? {}, store.task(id), store.events(id), checkpoints))
    }
  } finally { store.close() }
  const spatialAffordances = session?.latestObservation?.state && typeof session.latestObservation.state === 'object'
    ? projectSpatialAffordances((session.latestObservation.state as Record<string, unknown>).spatialCuriosity)
    : undefined
  return { readAt: robotStatus.readAt, robotStatus,
    capabilities: session?.latestObservation ? {
      source: 'environment-bridge', sessionId: session.sessionId,
      observedAt: session.latestObservation.timestamp, values: compactDesireCapabilities(session.latestObservation.capabilities),
      ...(spatialAffordances ? { spatialAffordances } : {}),
    } : null,
    executions, unavailableExecutionIds, freshEventReferences: [] as string[] }
}
