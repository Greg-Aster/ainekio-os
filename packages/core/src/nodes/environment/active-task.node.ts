import { recognitionImageAssociation } from '../../environment-interface/perception.js'
import { randomUUID } from 'node:crypto'
import { defineNode, type NodeExecutionContext } from '../types.js'
import { getLatestEnvironmentObservation, getEnvironmentPerception, prepareEnvironmentCommand, getActiveEnvironmentDepthConsumer } from '../../environment-interface/store.js'
import type { EnvironmentTaskProgram, ActiveTaskState, ActiveTaskContinuation, EnvironmentTaskSteering, ImageRelativeTargetSighting } from '../../environment-interface/active-task.js'
import { observeSinglePerson, personFrameKey, evaluateLocomotionGoal, trackLocomotionProgress, summarizeDepthSpatialClearance, effectiveForwardClearanceMetres, hasFreshDepthSpatial, interpretationBody, IMAGE_RELATIVE_COAST_WINDOW_MS, IMAGE_RELATIVE_SCAN_HALF_WINDOW_MS, IMAGE_RELATIVE_REACQUIRE_WINDOW_MS } from '../../environment-interface/active-task.js'
import { environmentActionHasEnded } from '../../environment-interface/types.js'
import { validEnvironmentJpegDataUrl } from '../../environment-interface/visual-correlation.js'
import type { EnvironmentAction, EnvironmentObservation, EnvironmentVisualFrame, EnvironmentLocomotionMeasurement } from '../../environment-interface/types.js'
import type { EnvironmentTaskDecision } from '../../environment-interface/task-selection.js'
import { loadGraphForMode } from '../../graph-streaming.js'
import { requireGraphNodeOutput } from '../../graph-runtime.js'
import { environmentSendActionNode } from './send-action.node.js'
import { environmentFaceExpressionNode } from './expression.node.js'
import { resolveModelForCognitiveMode, type ModelProvider } from '../../model-resolver.js'

const LOCAL_VISION_PROVIDERS = new Set<ModelProvider>(['llama-cpp', 'ollama'])

function identifyQueueResource(username?: string): 'local-llm' | 'remote-llm' {
  try {
    const resolved = resolveModelForCognitiveMode('environment', 'environmentVision', username)
    return LOCAL_VISION_PROVIDERS.has(resolved.provider) ? 'local-llm' : 'remote-llm'
  } catch {
    return 'local-llm'
  }
}

const INTERPRETATION_OWNER_CHANGED = 'Body ownership or session changed while interpreting; pending instructions were not applied'
const FINISH_TIMEOUT_MS = 5_000
const CANCELLATION_CONFIRMATION_MS = 2_000

// The graph records cancellation intent; only the existing Coordinator mutates
// work ownership. This also works when a graph runs outside that owner process.
function cancelOwnedWork(context: NodeExecutionContext, input: Record<string, unknown>) {
  return context.graphExecution!.dispatch({ kind: 'coordinator_work', payload: {
    type: 'generic', handler: 'environment.cancel-owned-work', resource: `environment-cleanup:${context.activeTaskSessionId}`,
    source: 'environment', username: context.username, priority: 'critical', maxAttempts: 1,
    input: { ...input, sessionId: context.activeTaskSessionId },
  } })
}
function hasQueuedTerminalReceipt(
  state: ActiveTaskState,
  execution: NonNullable<NodeExecutionContext['graphExecution']>,
): boolean {
  if (!state.motionId) return false
  const pending = [
    ...(state.pendingEvents ?? []),
    ...(typeof execution.pendingEvents === 'function' ? execution.pendingEvents() : []),
  ]
  return pending.some(event => {
    if (event.kind !== 'physical_result' || event.actionId !== state.motionId) return false
    const feedback = (event.payload as { feedback?: import('../../environment-interface/types.js').EnvironmentFeedback } | undefined)?.feedback
    return Boolean(feedback && feedback.actionId === state.motionId && environmentActionHasEnded(feedback))
  })
}

function clearDeadline(state: ActiveTaskState, context: NodeExecutionContext) {
  if (state.deadlineEffectId) cancelOwnedWork(context, { deadlineEffectId: state.deadlineEffectId })
  delete state.deadlineEffectId; delete state.deadlineAt
}

function markInspectedTracks(state: ActiveTaskState, context: NodeExecutionContext, targetHint?: string, explicitTrackId?: string) {
  const spatial = state.observation?.state?.spatialCuriosity
  if (!spatial || !Array.isArray(spatial.trackedObjects)) return
  const candidates = new Set<string>()
  if (explicitTrackId?.trim()) candidates.add(explicitTrackId.trim())
  const normalizedTarget = targetHint?.trim().toLowerCase()
  if (normalizedTarget && Array.isArray(state.perception?.objects)) {
    for (const obj of state.perception.objects) {
      if (obj.trackId && obj.label.toLowerCase() === normalizedTarget) candidates.add(obj.trackId)
    }
  }
  const uninspected = spatial.trackedObjects
    .filter(item => item && item.inspected !== true && typeof item.trackId === 'string' && candidates.has(item.trackId))
    .map(item => item.trackId)
  if (!uninspected.length) return
  context.graphExecution!.dispatch({ kind: 'coordinator_work', payload: {
    type: 'generic', handler: 'environment.visual-read', resource: `environment-mark-inspected:${context.activeTaskSessionId}`,
    source: 'environment', username: context.username, maxAttempts: 1, executionScope: 'independent',
    input: { sessionId: context.activeTaskSessionId, vision: { operation: 'markInspected', trackIds: uninspected } },
  } })
}

function releaseDepth(state: ActiveTaskState, context: NodeExecutionContext) {
  if (!state.depthDemand) return
  context.graphExecution!.dispatch({ kind: 'coordinator_work', payload: {
    type: 'generic', handler: 'environment.visual-read', resource: `environment-depth-release:${state.depthDemand.consumerId}`,
    source: 'environment', username: context.username, maxAttempts: 1, executionScope: 'independent',
    input: { sessionId: context.activeTaskSessionId, vision: { operation: 'depthDemand',
      consumerId: state.depthDemand.consumerId, enabled: false } },
  } })
  delete state.depthDemand
}

function stepNeedsDepth(step: EnvironmentTaskProgram['steps'][number] | undefined): boolean {
  const goal = step?.kind === 'action' ? step.action.locomotionGoal : step?.kind === 'behavior' ? step.motion?.locomotionGoal : undefined
  return goal?.kind === 'distance' || goal?.kind === 'relativeTurn' || goal?.kind === 'visual' || ((goal?.kind === 'approach' || goal?.kind === 'follow') && goal.proximity.kind === 'metric')
}

// A terminal receipt settles command identity before input may reuse a program.
// Keep the receipt/failure as evidence, never as an active movement to adopt.
// Retain depthDemand across step transitions so MoGe stays warm within the execution.
function settleAction(state: ActiveTaskState, context: NodeExecutionContext) {
  clearDeadline(state, context)
  if (state.motionId) state.completedActionId = state.motionId
  for (const field of ['motionId', 'action', 'accepted', 'coarticulationGated', 'actuationStartedAtMs', 'snapshotId', 'identificationEffectId', 'identificationRequest', 'image', 'identification', 'lastIdentifiedFrame', 'finishRequestedAt', 'cancellationRequestedAt', 'stopReason', 'pendingControls', 'desiredControls', 'acknowledgedControls', 'retrySteering', 'steeringOffset', 'captureRequestedAt', 'captureCompleted', 'visionEffectId', 'targetFrameEffectId', 'targetFrameLookupAttempted', 'locomotion', 'locomotionTargetAcquired'] as const) delete state[field]
  state.updateRevision = 0
}

// Only a correlated receipt from the existing gateway wire owner can move this
// program's fence. Observations may describe manual control and are never authority.
function advanceInterpretationFence(state: ActiveTaskState, feedback: import('../../environment-interface/types.js').EnvironmentFeedback) {
  if (!state.interpretationFence) return
  const previous = JSON.parse(state.interpretationFence) as unknown[]
  const next = feedback.data?.interpretationBody
  if (!Array.isArray(next) || next.length !== 5 || next.slice(0, 4).some((value, index) => value !== previous[index])
    || !Number.isSafeInteger(next[4]) || (typeof previous[4] === 'number' && next[4] < previous[4])) return
  state.interpretationFence = JSON.stringify(next)
}

function observationReference(observation: EnvironmentObservation): EnvironmentObservation {
  const reference = ({ dataUrl: _pixels, ...frame }: EnvironmentVisualFrame) => frame
  return { ...observation, visual: observation.visual ? reference(observation.visual) : undefined,
    visuals: observation.visuals?.map(reference) }
}

function pickFresherLocomotionEvidence<T extends { observedAt?: string }>(
  prior: T | undefined,
  incoming: T | undefined,
): T | undefined {
  if (!incoming) return prior
  if (!prior) return incoming
  const priorMs = typeof prior.observedAt === 'string' ? Date.parse(prior.observedAt) : Number.NaN
  const incomingMs = typeof incoming.observedAt === 'string' ? Date.parse(incoming.observedAt) : Number.NaN
  if (Number.isFinite(priorMs) && Number.isFinite(incomingMs)) {
    if (incomingMs < priorMs) return prior
    if (incomingMs > priorMs) return incoming
    const priorFc = (prior as Record<string, unknown>).frameCounter
    const incomingFc = (incoming as Record<string, unknown>).frameCounter
    if (typeof priorFc === 'number' && typeof incomingFc === 'number' && incomingFc < priorFc) {
      return prior
    }
  }
  return incoming
}

function mergeLocomotionMeasurement(
  prior: EnvironmentLocomotionMeasurement | undefined,
  incoming: EnvironmentLocomotionMeasurement | undefined,
): EnvironmentLocomotionMeasurement {
  if (!incoming) return prior ? { ...prior } : {}
  if (!prior) return { ...incoming }
  const camera = pickFresherLocomotionEvidence(prior.camera, incoming.camera)
  const position = pickFresherLocomotionEvidence(prior.position, incoming.position)
  const yaw = pickFresherLocomotionEvidence(prior.yaw, incoming.yaw)
  const target = pickFresherLocomotionEvidence(prior.target, incoming.target)
  return {
    ...(camera ? { camera } : {}),
    ...(position ? { position } : {}),
    ...(yaw ? { yaw } : {}),
    ...(target ? { target } : {}),
  }
}

export const environmentActiveTaskNode = defineNode({
  id: 'environment_active_task', name: 'Execute Robot Task', category: 'environment', version: '2.2.0',
  description: 'Owns the complete task program within the existing durable execution.',
  inputs: [{ name: 'program', type: 'object', description: 'MetaHuman-selected ordered actions and ongoing behaviors' },
    { name: 'taskDecision', type: 'object', description: 'Whole objective and completion criteria' },
    { name: 'sessionId', type: 'string', description: 'Current body session' },
    { name: 'userInput', type: 'object', optional: true, description: 'Input received while preparing the selected program' }],
  outputs: [{ name: 'finished', type: 'boolean', description: 'Program reached completion or a reported physical failure' },
    { name: 'completed', type: 'boolean', description: 'All task phases completed' },
    { name: 'result', type: 'object', description: 'Execution progress and phase evidence' },
    { name: 'userInput', type: 'object', description: 'New instruction returned to existing intent routing' },
    { name: 'planningResult', type: 'object', description: 'Acquisition evidence returned to the existing task workflow' },
    { name: 'taskDecision', type: 'object', description: 'Decision from this execution' },
    { name: 'observation', type: 'object', description: 'Latest observation references' },
    { name: 'resultObservation', type: 'object', description: 'Returned observation with captured frames resolved from this execution' },
    { name: 'resultContext', type: 'object', description: 'Observed results returned to the existing objective review' }],
  async execute(inputs, context) {
    const continuation = context.activeTaskContinuation as ActiveTaskContinuation | undefined
    const selected = inputs.program as EnvironmentTaskProgram
    let initial: ActiveTaskState | undefined
    // A pending restricted attempt must remain with its receipt owner, even if
    // interpretation proposes a replacement. Only an explicit operator event
    // in that owner can select a candidate and resume.
    if (continuation?.state.personLoss) throw new Error('Single-person attempt requires operator selection and termination reconciliation')
    if (continuation && JSON.stringify(selected) === JSON.stringify(continuation.program)) {
      initial = { ...continuation.state }; delete initial.userInput
    } else if (continuation) {
      const first = selected.steps[0]
      const nextMotion = first?.kind === 'behavior' ? first.motion
        : first?.kind === 'action' && (first.action.continuous || first.action.locomotionGoal) ? first.action : null
      const currentMotion = continuation.state.action
      if (nextMotion && currentMotion?.continuous && nextMotion.type === currentMotion.type
        && nextMotion.gait === currentMotion.gait) {
        const current = continuation.program.steps[continuation.state.stepIndex]
        const sameBehavior = first.kind === 'behavior' && current?.kind === 'behavior'
          && first.target === current.target && first.completionCriteria === current.completionCriteria
          && JSON.stringify(first.motion?.locomotionGoal) === JSON.stringify(current.motion?.locomotionGoal)
        initial = { ...(sameBehavior ? continuation.state : {}), stepIndex: 0, evidence: [], motionId: continuation.state.motionId,
          accepted: continuation.state.accepted, coarticulationGated: continuation.state.coarticulationGated,
          actuationStartedAtMs: continuation.state.actuationStartedAtMs, action: nextMotion,
          updateRevision: continuation.state.updateRevision, desiredControls: continuation.state.desiredControls,
          acknowledgedControls: continuation.state.acknowledgedControls, pendingControls: continuation.state.pendingControls,
          steeringResult: continuation.state.steeringResult }
      }
      if (!initial && continuation.state.pendingControls) initial = {
        stepIndex: 0, evidence: [], updateRevision: continuation.state.updateRevision,
        motionId: continuation.state.motionId, accepted: continuation.state.accepted,
        coarticulationGated: continuation.state.coarticulationGated,
        actuationStartedAtMs: continuation.state.actuationStartedAtMs,
        pendingControls: continuation.state.pendingControls, steeringResult: continuation.state.steeringResult,
        awaitingReplacement: true,
      }
    }
    const targetSessionId = (inputs.sessionId ?? continuation?.state.observation?.sessionId ?? context.sessionId) as string | undefined
    if (continuation?.state.deadlineEffectId && initial?.deadlineEffectId !== continuation.state.deadlineEffectId)
      clearDeadline({ ...continuation.state }, { ...context, activeTaskSessionId: targetSessionId })
    if (continuation?.state.depthDemand) {
      const sameSession = !continuation.state.observation?.sessionId || continuation.state.observation.sessionId === targetSessionId
      const liveDepthConsumer = Boolean(
        targetSessionId
        && context.graphExecution?.executionId
        && getActiveEnvironmentDepthConsumer(targetSessionId, context.graphExecution.executionId),
      )
      const keepForMotion = initial?.motionId === continuation.state.motionId && Boolean(initial?.motionId)
      const keepForProgram = sameSession && liveDepthConsumer && selected.steps.slice(initial?.stepIndex ?? 0).some(stepNeedsDepth)
      if (sameSession && (keepForMotion || keepForProgram)) {
        initial ??= { stepIndex: 0, evidence: [], updateRevision: 0 }
        initial.depthDemand = continuation.state.depthDemand
      } else if (liveDepthConsumer && initial?.depthDemand?.consumerId !== continuation.state.depthDemand.consumerId) {
        releaseDepth({ ...continuation.state }, { ...context, activeTaskSessionId: targetSessionId })
      }
    }
    if (continuation?.state.visionResult) {
      const sameSession = !continuation.state.observation?.sessionId || continuation.state.observation.sessionId === targetSessionId
      if (sameSession) {
        initial ??= { stepIndex: 0, evidence: [], updateRevision: 0 }
        initial.visionResult ??= continuation.state.visionResult
        initial.queryId ??= continuation.state.queryId
      }
    }
    if (initial?.identificationRequest) initial.identificationRequest = { ...initial.identificationRequest, stepIndex: initial.stepIndex }
    if (context.environmentInterpretation) {
      initial ??= { stepIndex: 0, evidence: [], updateRevision: 0 }
      initial.instructionRevision = continuation?.state.instructionRevision
      initial.interpretationFence = context.environmentInterpretation.body
    }
    // Recall may have received newer input before a program was admitted.
    // Preserve it as a new revision in the existing active-task interpreter.
    if (inputs.userInput) {
      initial = { stepIndex: 0, evidence: [], updateRevision: 0, ...initial,
        instructionRevision: (initial?.instructionRevision ?? 0) + 1, userInput: inputs.userInput }
      delete initial.interpretationError
    }
    if (initial) initial.retrySteering = true
    if (initial) initial.pendingEvents = [...(initial.pendingEvents ?? []),
      ...((context.executionEvents as ActiveTaskState['pendingEvents']) ?? []).filter(event => event.kind !== 'user_steering')]
    const loaded = await loadGraphForMode('robot-active-task', context.username)
    const child = await context.graphExecution!.callGraph(loaded.graph, { ...context, graphExecution: undefined,
      environmentObservation: undefined, activeProgram: inputs.program,
      activeTaskDecision: inputs.taskDecision ?? continuation?.decision, activeTaskSessionId: inputs.sessionId ?? continuation?.state.observation?.sessionId ?? context.sessionId,
      activeTaskInitialState: initial, activeTaskContinuation: undefined, environmentInterpretation: undefined, precomputedEnvironmentPlan: undefined, pendingInstructionTurns: undefined })
    const result = requireGraphNodeOutput(child, 'environment_active_task_wait').state as ActiveTaskState
    const frames = (result.capturedFrameIds ?? []).map(id => context.graphExecution!.frame(id))
      .filter((frame): frame is EnvironmentVisualFrame => Boolean(frame));
    const resultObservation = result.observation && { ...result.observation,
      ...(frames.length ? { visual: frames.at(-1), visuals: frames } : {}) };
    return { finished: result.done === true, completed: result.objectiveComplete === true, result, userInput: result.userInput,
      planningResult: result.planningRequired && !result.userInput ? {
        environmentTaskEvidence: result.acquisition
          ? { kind: 'vision_acquisition', acquisition: result.acquisition }
          : { kind: 'vision_result', visionResult: result.visionResult,
            queryId: result.queryId, perception: result.perception, trackingFeedback: result.trackingFeedback,
            motionId: result.motionId, evidence: result.evidence },
        activeTaskContinuation: { program: selected, decision: context.graphExecution!.task()?.decision,
          state: { ...result, planningRequired: undefined } },
        environmentObservation: resultObservation, environmentObservationCurrent: false,
      } : null,
      taskDecision: context.graphExecution!.task()?.decision, observation: result.observation, resultObservation,
      resultContext: resultObservation ? { environmentObservation: resultObservation, environmentObservationCurrent: false } : {} }
  },
})

export const environmentActiveTaskStepNode = defineNode({
  id: 'environment_active_task_step', name: 'Advance Active Task', category: 'environment', version: '2.2.0',
  execution: { activation: 'always' },
  description: 'Advances task phases and updates the admitted gait without waiting for remote inference.',
  inputs: [{ name: 'state', type: 'object', optional: true, description: 'Saved active task state' }],
  outputs: [{ name: 'state', type: 'object', description: 'Current phase, movement and image references' }],
  async execute(inputs, context) {
    const execution = context.graphExecution!
    const program = context.activeProgram as EnvironmentTaskProgram
    const decision = context.activeTaskDecision as EnvironmentTaskDecision
    const sessionId = context.activeTaskSessionId as string
    const state: ActiveTaskState = structuredClone(inputs.state ?? context.activeTaskInitialState ?? { stepIndex: 0, updateRevision: 0, evidence: [] })
    context.abortSignal?.throwIfAborted()
    const observation = getLatestEnvironmentObservation(sessionId)
    state.perception = getEnvironmentPerception(sessionId) ?? undefined
    if (observation) {
      state.observation = observationReference(observation)
      execution.recordFrames([observation.visual, ...(observation.visuals ?? [])].filter((frame): frame is EnvironmentVisualFrame => Boolean(frame)))
    }
    const previous = execution.task()
    const record = () => {
      if (state.done && state.objectiveComplete === true) releaseDepth(state, context)
      const feedback = (state.feedback?.type === 'outcome_unknown' ? state.feedback : state.failure) ?? (state.completedActionId && state.feedback?.actionId === state.completedActionId
        ? state.feedback : state.steeringResult ?? state.feedback)
      const loss = state.personLoss
      const lossReason = loss && `${state.identificationError}; ${loss.windowExpired ? 'target-lost: observation window expired'
        : loss.candidateFrame ? `candidate person available in frame ${loss.candidateFrame}; identity unverified`
        : `observing candidate persons (${loss.consecutive} distinct successive fresh frames)`}`
      const reason = state.interpretationError ?? lossReason ?? state.failure?.message ?? state.identificationError?.toString()
        ?? state.steeringResult?.message ?? state.identification?.evidence
      const task = { ...previous,
      objectiveId: previous?.objectiveId ?? execution.occurrenceId, executionId: execution.executionId,
      objective: previous?.desireId ? previous.objective : decision.objective!,
      completionCriteria: previous?.desireId ? previous.completionCriteria : decision.completionCriteria!,
      instruction: previous?.instruction ?? context.userMessage ?? decision.objective!, source: previous?.source ?? 'environment',
      decision: { ...decision,
        ...(reason ? { reason } : {}),
        observationSummary: state.perception?.summary ?? state.identification?.description ?? decision.observationSummary },
      personResume: loss ? {
        sessionId, candidateFrame: loss.candidateFrame,
        observedAt: state.perception?.observedAt, frameExpiresAt: state.perception?.expiresAt,
        windowExpiresAt: new Date(loss.expiresAt).toISOString(),
        terminationConfirmed: !state.motionId && (!state.completedActionId || state.feedback?.actionId === state.completedActionId
          && environmentActionHasEnded(state.feedback)),
        rejection: loss.resumeRejection,
      } : undefined,
      selectedAction: state.action ? { type: state.action.type!, description: state.action.description, direction: state.action.direction, target: state.action.target }
        : state.completedActionId && previous?.actionId === state.completedActionId ? previous.selectedAction : null,
      actionId: state.motionId ?? state.completedActionId ?? '', actionStatus: state.feedback?.type === 'outcome_unknown' ? 'outcome_unknown' : state.failure?.type
        ?? (state.completedActionId && state.feedback?.actionId === state.completedActionId ? state.feedback.type : 'active'),
      feedback: feedback ? { ...(feedback.data?.executionEnded === true ? { executionEnded: true } : {}), type: feedback.type, actionId: feedback.actionId ?? '', message: feedback.message, observedAt: feedback.timestamp } : null,
      baselineFrame: previous?.baselineFrame ?? null, updatedAt: new Date().toISOString() }
      execution.recordTask(task)
    }
    const send = async (action: Partial<EnvironmentAction>): Promise<string> => {
      const guarded = state.interpretationFence && !['captureImage', 'sendText'].includes(action.type!)
      const output = action.type === 'faceExpression'
        ? await environmentFaceExpressionNode.execute({ expression: action.expression, sessionId }, context, environmentFaceExpressionNode.properties)
        : await environmentSendActionNode.execute({ action: { ...action, id: undefined, sessionId,
        metadata: { ...action.metadata, ...(guarded ? { interpretationBody: JSON.parse(state.interpretationFence!) } : {}) } },
        sessionId, instruction: decision.objective }, context,
        { allowedActions: [action.type!], maxDurationMs: Number.MAX_SAFE_INTEGER, defaultDurationMs: 0 })
      if (!output.count) throw new Error(String(output.message || 'Task action was not admitted'))
      return (output.commands as Array<{ id: string }>)[0].id
    }
    if (state.userInput) {
      if (state.userInput.sessionId && state.userInput.sessionId !== sessionId) {
        state.interpretationError = INTERPRETATION_OWNER_CHANGED
      }
    }
    if (state.done) { record(); return { state } }
    const scheduleDeadline = (at: number, replace = false) => {
      // Keep an earlier wake when fresh frames extend validity; do not create
      // timer/cancellation work for every perception frame.
      if (!replace && state.deadlineEffectId && state.deadlineAt !== undefined && state.deadlineAt <= at) return
      if (state.deadlineEffectId && state.deadlineAt === at) return
      clearDeadline(state, context)
      state.deadlineAt = at
      state.deadlineEffectId = execution.dispatch({ kind: 'coordinator_work', payload: {
        type: 'generic', handler: 'environment.active-task-deadline', resource: `environment-feedback:${sessionId}`,
        source: 'environment', username: context.username, maxAttempts: 1, notBefore: new Date(at).toISOString(),
        input: { sessionId, actionId: state.motionId },
      } }).effectId
    }
    const scheduleFinishDeadline = () => {
      state.finishRequestedAt ??= Date.now()
      const finishDeadline = state.finishRequestedAt + FINISH_TIMEOUT_MS
      if (Date.now() < finishDeadline) scheduleDeadline(finishDeadline, true)
    }
    let trackingGapChanged = false
    const phase = program.steps[state.stepIndex]
    // The model already selects the steering target. Person steering uses the
    // approved single-candidate policy through this same execution owner.
    const personSteering = phase?.kind === 'behavior' && phase.motion !== null && phase.steering?.label.toLowerCase() === 'person'
    if (personSteering) {
      state.interpretationFence ??= interpretationBody(observation ?? undefined)
      observeSinglePerson(state, Date.now())
    }
    if (phase?.kind === 'behavior' && phase.motion !== null
      && (phase.motion.locomotionGoal?.kind !== 'visual' || personSteering)
      && !state.finishRequestedAt && !state.failure && !state.identificationError) {
      const status = state.perception ? 'current' : 'unavailable'
      trackingGapChanged = status === 'unavailable' && (state.trackingFeedback?.status !== status
        || state.trackingFeedback?.queryId !== state.queryId)
      state.trackingFeedback = { status, queryId: state.queryId,
        observedAt: state.perception?.observedAt ?? state.trackingFeedback?.observedAt,
        expiresAt: state.perception?.expiresAt ?? state.trackingFeedback?.expiresAt }
      // Expiry wakes the owner to report a changed observation, not to cancel
      // the model's movement. An absent first frame has no arbitrary deadline.
      if (state.perception) scheduleDeadline(Date.parse(state.perception.expiresAt))
    }
    const finishReceiptQueued = Boolean(state.finishRequestedAt && hasQueuedTerminalReceipt(state, execution))
    if (state.finishRequestedAt && !state.cancellationRequestedAt && !finishReceiptQueued && Date.now() >= state.finishRequestedAt + FINISH_TIMEOUT_MS)
      state.identificationError ??= 'Finish did not receive the original motion terminal receipt within 5 seconds'
    if (state.failure || state.identificationError) {
      state.objectiveComplete = false
      const confirmed = state.feedback && state.feedback.actionId === state.motionId && environmentActionHasEnded(state.feedback)
      if (!state.motionId || !state.action?.continuous || confirmed) {
        if (confirmed) settleAction(state, context)
        else if (!state.personLoss || state.personLoss.windowExpired) clearDeadline(state, context)
        if (!state.personLoss) state.done = true
      } else {
        if (!state.cancellationRequestedAt) {
          cancelOwnedWork(context, { actionId: state.motionId,
            reason: String(state.identificationError ?? state.failure?.message ?? 'Required feedback failed') })
          state.cancellationRequestedAt = Date.now()
        }
        const expires = state.cancellationRequestedAt + CANCELLATION_CONFIRMATION_MS
        if (Date.now() < expires) scheduleDeadline(expires, true)
        else {
          clearDeadline(state, context)
          state.feedback = { id: `termination-unknown:${state.motionId}`, actionId: state.motionId, type: 'outcome_unknown',
            timestamp: new Date().toISOString(), message: 'Cancellation requested; original command termination is unconfirmed' }
        }
      }
      // The observation window does not own movement settlement. Expiring it
      // leaves an unknown command and its original receipt path intact.
      if (state.personLoss && !state.personLoss.windowExpired) scheduleDeadline(state.personLoss.expiresAt)
      record(); return { state }
    }
    if (finishReceiptQueued) { record(); return { state } }
    if (state.motionId && state.cancellationRequestedAt) {
      if (!hasQueuedTerminalReceipt(state, execution)) {
        const expires = state.cancellationRequestedAt + CANCELLATION_CONFIRMATION_MS
        if (Date.now() < expires) scheduleDeadline(expires, true)
        else {
          clearDeadline(state, context)
          state.feedback = { id: `termination-unknown:${state.motionId}`, actionId: state.motionId, type: 'outcome_unknown',
            timestamp: new Date().toISOString(), message: 'Cancellation requested; original command termination is unconfirmed' }
        }
      }
      record(); return { state }
    }
    if (state.planningRequired && !state.userInput) { record(); return { state } }
    if (state.userInput && !state.motionId) { record(); return { state } }
    if (state.awaitingReplacement) {
      if (state.pendingControls) { record(); return { state } }
      delete state.awaitingReplacement; delete state.motionId; delete state.accepted
    }
    const identify = (target: string, completionCriteria: string, purpose: 'evaluate' | 'locate' = 'evaluate', referenceImage?: EnvironmentVisualFrame) => {
      if (!state.image || state.identificationEffectId) return
      execution.recordFrames([state.image])
      state.capturedFrameIds = [...new Set([...(state.capturedFrameIds ?? []), state.image.id])]
      const effect = execution.dispatch({ kind: 'coordinator_work', payload: {
        type: 'generic', handler: 'environment.identify', resource: identifyQueueResource(context.username), source: 'environment',
        username: context.username, maxAttempts: 1,
        input: { target, objective: decision.objective, completionCriteria, purpose, referenceImage, image: state.image, perception: state.perception },
        metadata: { producer: 'environment-active-task', sessionId },
      } })
      const owner = observation?.state?.activeMovementUpdates as Record<string, unknown> | undefined
      state.identificationEffectId = effect.effectId
      state.identificationRequest = { effectId: effect.effectId, frameId: state.image.id, stepIndex: state.stepIndex,
        gatewayInstance: owner?.gatewayInstance, epoch: owner?.epoch, expiresAt: phase?.kind === 'behavior' && (phase.motion === null || phase.motion.locomotionGoal?.kind === 'visual') ? undefined : state.perception?.expiresAt }
      delete state.image
    }
    const updateMovement = (motion: Partial<EnvironmentAction>, steering: EnvironmentTaskSteering | null = null) => {
      const controls: Record<string, number> = motion.stride !== undefined && motion.rate !== undefined
        ? { stride: motion.stride, rate: motion.rate }
        : motion.type === 'move' || motion.speed !== undefined ? { speed: motion.speed ?? 100 } : {}
      const lateralAvailable = observation?.capabilities.locomotion?.lateral === true
      if (motion.type === 'move' && (motion.gait !== 'crab' || lateralAvailable)) {
        controls.forward = motion.forward ?? (motion.direction === 'back' ? -100 : motion.direction === 'forward' ? 100 : 0)
        controls.turn = motion.turn ?? (motion.direction === 'left' ? 100 : motion.direction === 'right' ? -100 : 0)
      } else if (motion.gait !== 'crab' && motion.forward !== undefined && motion.turn !== undefined) {
        controls.forward = motion.forward; controls.turn = motion.turn
      }
      if (lateralAvailable && motion.lateral !== undefined) controls.lateral = motion.lateral
      if (!Object.keys(controls).length) return
      const object = steering && state.perception?.objects.find(object => object.box && (steering.trackId
        ? object.trackId === steering.trackId : object.label.toLowerCase() === steering.label.toLowerCase()))
      if (object?.box && steering) state.steeringOffset = (0.5 - object.box.x - object.box.width / 2) * steering.gain
      // Only fresh evidence changes the steering offset. A gap retains the
      // last commanded turn, while explicit model changes to speed/direction
      // still apply through the same movement owner.
      if (steering) controls.turn = Math.max(-100, Math.min(100, controls.turn + (state.steeringOffset ?? 0)))
      const encoded = JSON.stringify(controls)
      const changed = state.desiredControls !== encoded
      state.desiredControls = encoded
      if (!state.accepted || state.coarticulationGated || state.cancellationRequestedAt || state.pendingControls || state.acknowledgedControls === encoded) return
      const support = observation?.state?.activeMovementUpdates as Record<string, unknown> | undefined
      if (support?.version !== 1 || support.available !== true) {
        state.steeringResult = { id: `unsupported:${state.motionId}`, actionId: state.motionId, type: 'rejected',
          timestamp: new Date().toISOString(), message: 'Active steering v1 is unsupported or unavailable on this body session' }
        return
      }
      if (state.steeringResult && state.steeringResult.type !== 'completed' && !changed && !state.retrySteering) return
      state.retrySteering = false
      const commandId = randomUUID(); state.updateRevision += 1
      state.pendingControls = { commandId, motionId: state.motionId!, revision: state.updateRevision, controls: encoded }
      execution.dispatch({ kind: 'coordinator_work', actionId: commandId, payload: {
          type: 'environment_command', handler: 'environment.command', resource: `environment-update:${sessionId}`,
          source: 'environment', username: context.username, maxAttempts: 1,
          input: { id: commandId, type: 'move', sessionId,
            movementUpdate: { actionId: state.motionId, revision: state.updateRevision, controls } },
      } })
    }
    const isZeroSpeedControls = (encodedControls: string | undefined): boolean => {
      if (!encodedControls) return false
      try {
        return (JSON.parse(encodedControls) as Record<string, unknown>).speed === 0
      } catch {
        return false
      }
    }
    const stopActiveMotion = (
      motionToStop: Partial<EnvironmentAction>,
      reason: string,
      arrived: boolean,
    ) => {
      const hadPriorFinishAttempt = state.finishRequestedAt !== undefined
      state.finishRequestedAt ??= Date.now()
      state.stopReason = arrived ? (state.stopReason ?? 'arrived') : 'interrupted'
      const support = observation?.state?.activeMovementUpdates as Record<string, unknown> | undefined
      const updatesAvailable = support?.version === 1 && support.available === true
      const pendingIsFinish = isZeroSpeedControls(state.pendingControls?.controls)
      const acknowledgedIsFinish = isZeroSpeedControls(state.acknowledgedControls)
      const finishUpdateFailed = hadPriorFinishAttempt && Boolean(
        (pendingIsFinish && state.steeringResult && state.pendingControls
          && state.steeringResult.actionId === state.pendingControls.commandId && state.steeringResult.type !== 'completed')
        || (!state.pendingControls && !acknowledgedIsFinish && isZeroSpeedControls(state.desiredControls)
          && state.steeringResult && state.steeringResult.type !== 'completed'),
      )
      if (state.accepted && !state.coarticulationGated && updatesAvailable && !finishUpdateFailed && (!state.pendingControls || pendingIsFinish)) {
        scheduleFinishDeadline()
        updateMovement({ ...motionToStop, stride: undefined, rate: undefined, speed: 0,
          ...(observation?.capabilities.locomotion?.lateral === true ? { lateral: 0 } : {}) }, null)
        return
      }
      cancelOwnedWork(context, { actionId: state.motionId, reason })
      state.cancellationRequestedAt = Date.now()
      const expires = state.cancellationRequestedAt + CANCELLATION_CONFIRMATION_MS
      if (Date.now() < expires) scheduleDeadline(expires, true)
    }
    const step = program.steps[state.stepIndex]
    if (!step) {
      state.done = true
      // Correlated results complete the selected program. Whether that program
      // fulfilled the originating instruction belongs to the existing review.
      state.objectiveComplete = decision.objectiveComplete === true
      record(); return { state }
    }
    if (step.kind === 'vision') {
      if (step.operation === 'acquire' && state.image) {
        const reference = step.referenceFrameId ? execution.frame(step.referenceFrameId) : undefined
        if (step.referenceFrameId && !reference?.dataUrl) {
          state.identificationError = 'Requested reference frame is not retained by this execution'
          state.done = true
          state.objectiveComplete = false
          record(); return { state }
        }
        identify(step.target, decision.completionCriteria ?? '', 'locate', reference)
      } else if (!state.visionEffectId && !state.identificationEffectId) {
        const { kind: _kind, ...operation } = step
        let vision: Record<string, unknown> | undefined
        if (step.operation !== 'acquire') {
          vision = { ...operation }
          if (step.operation === 'select') {
            const frame = execution.frame(step.frameId)
            if (!frame?.dataUrl) {
              state.identificationError = 'Selected source frame is not retained by this execution'
              state.done = true
              state.objectiveComplete = false
              record(); return { state }
            }
            vision.frame = frame
            delete vision.frameId
          }
        }
        state.visionEffectId = execution.dispatch({ kind: 'coordinator_work', payload: {
          type: 'generic', handler: 'environment.visual-read', resource: `environment-visual-read:${sessionId}`,
          source: 'environment', username: context.username, maxAttempts: 1, input: { sessionId, ...(vision ? { vision } : {}) },
        } }).effectId
      }
      record(); return { state }
    }
    const requestedMotion = step.kind === 'action' ? step.action : step.kind === 'behavior' ? step.motion : null
    const goal = requestedMotion?.locomotionGoal
    let locomotionControls: { forward?: number; turn?: number; lateral?: number } | undefined
    if (goal?.kind === 'distance' && requestedMotion?.gait === 'crab'
      && observation?.capabilities.locomotion?.lateral !== true && !state.motionId) {
      state.identificationError = 'Measured Crab movement requires negotiated lateral control'
      state.done = true; state.objectiveComplete = false; record(); return { state }
    }
    if (step.kind === 'action' && goal?.kind === 'visual') {
      state.identificationError = 'Visual search locomotionGoal requires a behavior step with identification, not a bare action step'
      state.done = true; state.objectiveComplete = false; record(); return { state }
    }
    if (goal?.kind === 'visual') {
      const measurement = observation?.state?.locomotionMeasurement as EnvironmentLocomotionMeasurement | undefined
      const camera = measurement?.camera
      const available = camera?.available === true && Number.isFinite(Date.parse(camera.observedAt))
        && Date.parse(camera.observedAt) <= Date.now() && (!camera.expiresAt || Date.now() < Date.parse(camera.expiresAt))
      if (!available || state.locomotion?.incomplete) {
        state.locomotion = { initial: state.locomotion?.initial ?? {}, latest: measurement ?? {}, reached: false,
          incomplete: state.locomotion?.incomplete ?? camera?.reason ?? 'Visual goal evidence is unavailable' }
        if (!state.motionId) { state.identificationError = state.locomotion.incomplete; state.done = true; state.objectiveComplete = false; record(); return { state } }
        stopActiveMotion(requestedMotion!, state.locomotion.incomplete!, false)
        record(); return { state }
      }
    }
    const needsDepth = stepNeedsDepth(step)
    const nonBlockingTurnDepth = goal?.kind === 'relativeTurn'
    if (
      needsDepth
      && !state.depthDemand?.ready
      && (!nonBlockingTurnDepth || (observation?.capabilities.visual === true && !state.motionId && !state.stopReason && !state.finishRequestedAt))
    ) {
      if (!state.depthDemand) {
        const existingConsumer = getActiveEnvironmentDepthConsumer(sessionId, execution.executionId)
        const warmPosition = (observation?.state?.locomotionMeasurement as EnvironmentLocomotionMeasurement | undefined)?.position
        const warmNowMs = Date.now()
        const warmExpiresMs = warmPosition?.expiresAt ? Date.parse(warmPosition.expiresAt) : Number.NaN
        const warmPositionFresh = warmPosition?.available === true
          && (!warmPosition.expiresAt || warmNowMs < warmExpiresMs)
        const warmDistancePositionFresh = warmPosition?.available === true
          && (!warmPosition.expiresAt || (Number.isFinite(warmExpiresMs) && warmExpiresMs - warmNowMs >= 1_200))
        const warmReady = goal?.kind === 'distance'
          ? warmDistancePositionFresh
          : (warmPositionFresh || hasFreshDepthSpatial(warmPosition, warmNowMs))
        if (existingConsumer && warmReady) {
          state.depthDemand = { consumerId: existingConsumer, ready: true }
        } else {
          const consumerId = existingConsumer ?? `${execution.executionId}:${randomUUID()}`
          const dispatched = execution.dispatch({ kind: 'coordinator_work', payload: {
            type: 'generic', handler: 'environment.visual-read', resource: `environment-depth-acquire:${consumerId}`,
            ...(nonBlockingTurnDepth ? { executionScope: 'independent' as const } : {}),
            source: 'environment', username: context.username, maxAttempts: 1,
            input: { sessionId, vision: { operation: 'depthDemand', consumerId, enabled: true } },
          } })
          state.depthDemand = nonBlockingTurnDepth
            ? { consumerId, ready: true }
            : { consumerId, ready: false, effectId: dispatched.effectId }
        }
      }
      if (!state.depthDemand.ready) {
        record(); return { state }
      }
    }
    if (goal?.kind === 'visual') {
      const measurement = observation?.state?.locomotionMeasurement as EnvironmentLocomotionMeasurement | undefined
      const camera = measurement?.camera!
      state.locomotion = { initial: state.locomotion?.initial ?? measurement!, latest: measurement!, reached: false }
      const visualPos = measurement?.position
      const visualPosValid = visualPos?.available === true && Number.isFinite(Date.parse(visualPos.observedAt))
        && Date.parse(visualPos.observedAt) <= Date.now() && (!visualPos.expiresAt || Date.now() < Date.parse(visualPos.expiresAt))
      const visualClearance = (visualPosValid || hasFreshDepthSpatial(visualPos)) && (!requestedMotion?.direction || requestedMotion.direction === 'forward')
        ? summarizeDepthSpatialClearance(visualPos)
        : null
      const visualForwardMetres = visualClearance ? effectiveForwardClearanceMetres(visualClearance) : null
      if (visualClearance && visualForwardMetres !== null && visualForwardMetres < 0.30) {
        state.locomotion.incomplete = `Forward path blocked at ${visualForwardMetres.toFixed(2)}m (left=${visualClearance.leftMetres.toFixed(2)}m, right=${visualClearance.rightMetres.toFixed(2)}m; suggestedTurn=${visualClearance.openTurnDirection})`
        if (!state.motionId) { state.identificationError = state.locomotion.incomplete; state.done = true; state.objectiveComplete = false; record(); return { state } }
        stopActiveMotion(requestedMotion!, state.locomotion.incomplete, false)
        record(); return { state }
      }
      if (!state.finishRequestedAt && camera.expiresAt) scheduleDeadline(Date.parse(camera.expiresAt))
    }
    if (goal && goal.kind !== 'visual') {
      if ((goal.kind === 'approach' || goal.kind === 'follow') && !state.motionId && !execution.frame(goal.target.frameId)?.dataUrl) {
        if (sessionId && observation?.capabilities.visual && state.targetFrameLookupAttempted !== goal.target.frameId) {
          if (!state.targetFrameEffectId) {
            state.targetFrameEffectId = execution.dispatch({ kind: 'coordinator_work', payload: {
              type: 'generic', handler: 'environment.visual-read', resource: `environment-visual-read:${sessionId}`,
              source: 'environment', username: context.username, maxAttempts: 1,
              input: { sessionId, frameId: goal.target.frameId },
            } }).effectId
          }
          record(); return { state }
        }
        state.identificationError = 'Selected locomotion target frame is not retained'; state.done = true; state.objectiveComplete = false; record(); return { state }
      }
      if ((goal.kind === 'approach' || goal.kind === 'follow') && goal.proximity.kind === 'imageRelative'
        && !goal.target.trackId && !state.motionId
        && !(state.visionResult?.operation === 'select' && state.visionResult?.referenceFrameId === goal.target.frameId)) {
        if (!state.visionEffectId) {
          state.visionEffectId = execution.dispatch({ kind: 'coordinator_work', payload: {
            type: 'generic', handler: 'environment.visual-read', resource: `environment-visual-read:${sessionId}`,
            source: 'environment', username: context.username, maxAttempts: 1,
            input: { sessionId, vision: { operation: 'select', frame: execution.frame(goal.target.frameId),
              box: goal.target.box, description: decision.objective } },
          } }).effectId
        }
        record(); return { state }
      }
      if ((goal.kind === 'approach' || goal.kind === 'follow') && goal.proximity.kind === 'metric'
        && !state.locomotionTargetAcquired && !state.motionId) {
        if (!state.visionEffectId) {
          const frame = execution.frame(goal.target.frameId)
          if (!frame?.dataUrl) { state.identificationError = 'Selected ground-contact frame is not retained'; state.done = true; record(); return { state } }
          state.visionEffectId = execution.dispatch({ kind: 'coordinator_work', payload: {
            type: 'generic', handler: 'environment.visual-read', resource: `environment-visual-read:${sessionId}`,
            source: 'environment', username: context.username, maxAttempts: 1,
            input: { sessionId, vision: { operation: 'groundRange', frameId: goal.target.frameId,
              sourceFrame: { frameId: frame.id, robotId: frame.metadata?.robotId, epoch: frame.metadata?.epoch,
                gatewayInstance: frame.metadata?.gatewayInstance, frameCounter: frame.metadata?.counter,
                jpeg: frame.dataUrl.slice(frame.dataUrl.indexOf(',') + 1), frameTimestamp: frame.timestamp },
              groundContact: goal.target.groundContact, trackId: goal.target.trackId, queryId: goal.target.queryId } },
          } }).effectId
        }
        record(); return { state }
      }
      const nowMs = Date.now()
      const measurement = mergeLocomotionMeasurement(
        state.locomotion?.latest,
        observation?.state?.locomotionMeasurement as EnvironmentLocomotionMeasurement | undefined,
      )
      let lastSeenTarget: ImageRelativeTargetSighting | undefined = state.locomotion?.lastSeenTarget
      if ((goal.kind === 'approach' || goal.kind === 'follow') && goal.proximity.kind === 'imageRelative') {
        const perception = state.perception
        const object = goal.target.trackId ? perception?.objects.find(object => object.trackId === goal.target.trackId) : undefined
        const matches = perception && recognitionImageAssociation({ robotId: perception.robotId, gatewayInstance: perception.gatewayInstance,
          epoch: perception.epoch, counter: perception.frameCounter }, [observation?.visual, ...(observation?.visuals ?? [])].filter((v): v is EnvironmentVisualFrame => Boolean(v)))
        if (perception && object?.box && (!goal.target.queryId || perception.queryId === goal.target.queryId)) {
          const horizontalOffset = 0.5 - object.box.x - object.box.width / 2
          measurement.target = { available: true, source: 'visual-tracking', robotId: perception.robotId,
            referenceId: personFrameKey(perception), observedAt: perception.observedAt, expiresAt: perception.expiresAt,
            frameId: matches?.matchingVisualFrameIds[0] ?? personFrameKey(perception), trackId: object.trackId,
            queryId: perception.queryId, boxHeight: object.box.height, horizontalOffset,
            uncertaintyMetres: null }
          const observedAtMs = Date.parse(perception.observedAt)
          if (Number.isFinite(observedAtMs) && observedAtMs <= nowMs && (!perception.expiresAt || nowMs < Date.parse(perception.expiresAt))) {
            lastSeenTarget = { observedAtMs, horizontalOffset, boxHeight: object.box.height }
          }
        } else {
          measurement.target = { available: false, reason: 'Selected target is absent from current perception', source: 'visual-tracking',
            robotId: perception?.robotId ?? '', referenceId: perception ? personFrameKey(perception) : '',
            observedAt: perception?.observedAt ?? observation?.timestamp ?? '', expiresAt: perception?.expiresAt,
            frameId: goal.target.frameId, trackId: goal.target.trackId, queryId: perception?.queryId, uncertaintyMetres: null }
        }
      }
      let initial = state.locomotion?.initial ?? measurement
      let awaitingStartupReferenceId = state.locomotion?.awaitingStartupReferenceId
      let startupReanchorCount = state.locomotion?.startupReanchorCount ?? 0
      const priorAlongTrackMetres = typeof state.locomotion?.progress?.alongTrackMetres === 'number'
        && Number.isFinite(state.locomotion.progress.alongTrackMetres)
        ? state.locomotion.progress.alongTrackMetres
        : 0
      if (goal.kind === 'distance') {
        const pos = measurement.position
        const posFreshAndValid = pos?.available === true
          && typeof pos.observedAt === 'string'
          && Number.isFinite(Date.parse(pos.observedAt))
          && Date.parse(pos.observedAt) <= nowMs
          && (!pos.expiresAt || nowMs < Date.parse(pos.expiresAt))
          && [pos.xMetres, pos.yMetres, pos.headingDegrees].every(v => typeof v === 'number' && Number.isFinite(v))
        const completingStartupReanchor = Boolean(
          awaitingStartupReferenceId && posFreshAndValid && pos!.referenceId === awaitingStartupReferenceId,
        )
        const latchingColdInitialPosition = Boolean(
          posFreshAndValid && initial.position?.available !== true && Math.abs(priorAlongTrackMetres) <= 0.03,
        )
        if (completingStartupReanchor || latchingColdInitialPosition) {
          initial = { ...initial, position: pos }
          if (completingStartupReanchor) {
            startupReanchorCount += 1
          }
          awaitingStartupReferenceId = undefined
        }
      }
      let result = evaluateLocomotionGoal(goal, measurement, initial, nowMs, requestedMotion?.gait)
      let recoveringStartupReference = false
      if (
        goal.kind === 'distance'
        && !state.finishRequestedAt
        && !state.locomotion?.incomplete
        && startupReanchorCount < 1
        && Math.abs(priorAlongTrackMetres) <= 0.03
        && measurement.position?.available === false
        && typeof measurement.position.reason === 'string'
        && /new local reference established/i.test(measurement.position.reason)
        && typeof measurement.position.referenceId === 'string'
        && measurement.position.referenceId.length > 0
        && typeof measurement.position.observedAt === 'string'
        && Number.isFinite(Date.parse(measurement.position.observedAt))
        && Date.parse(measurement.position.observedAt) <= nowMs
        && typeof measurement.position.expiresAt === 'string'
        && Number.isFinite(Date.parse(measurement.position.expiresAt))
        && nowMs < Date.parse(measurement.position.expiresAt)
        && !result.reason?.startsWith('Forward path blocked')
      ) {
        recoveringStartupReference = true
        awaitingStartupReferenceId = measurement.position.referenceId
        result = {
          reached: false,
          forward: 0,
          turn: 0,
          ...(requestedMotion?.gait === 'crab' ? { lateral: 0 } : {}),
          progress: { ...result.progress, awaitingStartupReferenceId },
        }
        scheduleDeadline(Date.parse(measurement.position.expiresAt) + 1)
      }
      let recoveringTargetDropout = false
      if (
        (goal.kind === 'approach' || goal.kind === 'follow')
        && goal.proximity.kind === 'imageRelative'
        && measurement.target?.available === false
        && state.motionId
        && state.accepted
        && !state.coarticulationGated
        && !state.finishRequestedAt
        && !state.locomotion?.incomplete
        && lastSeenTarget
      ) {
        const dropoutMs = nowMs - lastSeenTarget.observedAtMs
        const clearance = hasFreshDepthSpatial(measurement.position, nowMs)
          ? summarizeDepthSpatialClearance(measurement.position)
          : null
        const forwardSafe = !clearance || effectiveForwardClearanceMetres(clearance) >= 0.30
        if (dropoutMs >= 0 && dropoutMs <= IMAGE_RELATIVE_COAST_WINDOW_MS) {
          recoveringTargetDropout = true
          const coastTurn = Math.max(-100, Math.min(100, Math.round(lastSeenTarget.horizontalOffset * 100)))
          result = {
            reached: false,
            forward: forwardSafe ? 35 : 0,
            turn: coastTurn,
            progress: { ...result.progress, targetCoasting: true, dropoutMs },
          }
          scheduleDeadline(lastSeenTarget.observedAtMs + IMAGE_RELATIVE_COAST_WINDOW_MS + 1)
        } else if (dropoutMs > IMAGE_RELATIVE_COAST_WINDOW_MS && dropoutMs <= IMAGE_RELATIVE_REACQUIRE_WINDOW_MS) {
          recoveringTargetDropout = true
          const scanSign = lastSeenTarget.horizontalOffset < 0 ? -1 : 1
          const scanTurn = dropoutMs <= IMAGE_RELATIVE_SCAN_HALF_WINDOW_MS ? scanSign * 45 : -scanSign * 45
          result = {
            reached: false,
            forward: 0,
            turn: scanTurn,
            progress: { ...result.progress, targetReacquiringScan: true, dropoutMs, scanTurn },
          }
          scheduleDeadline(
            lastSeenTarget.observedAtMs
            + (dropoutMs <= IMAGE_RELATIVE_SCAN_HALF_WINDOW_MS ? IMAGE_RELATIVE_SCAN_HALF_WINDOW_MS : IMAGE_RELATIVE_REACQUIRE_WINDOW_MS)
            + 1,
          )
        }
      }
      const measuredSource = goal.kind === 'distance' ? measurement.position : goal.kind === 'relativeTurn' ? measurement.yaw : measurement.target
      if (!result.reason && !recoveringTargetDropout && !recoveringStartupReference && !state.finishRequestedAt && measuredSource?.expiresAt) scheduleDeadline(Date.parse(measuredSource.expiresAt))
      const stalled = state.motionId && state.accepted && !state.coarticulationGated && !state.finishRequestedAt && !result.reached && !result.reason && !recoveringTargetDropout && !recoveringStartupReference && !state.locomotion?.incomplete
        ? trackLocomotionProgress(goal, result.progress, measurement, state.locomotion?.stall, nowMs, initial, requestedMotion?.gait, state.actuationStartedAtMs)
        : { tracker: state.locomotion?.stall }
      state.locomotion = { initial, latest: measurement, reached: state.locomotion?.reached || result.reached,
        incomplete: state.locomotion?.incomplete ?? (state.locomotion?.reached ? undefined : (result.reason ?? stalled.stalledReason)),
        progress: result.progress, ...(stalled.tracker ? { stall: stalled.tracker } : {}),
        ...(lastSeenTarget ? { lastSeenTarget } : {}),
        ...(awaitingStartupReferenceId ? { awaitingStartupReferenceId } : {}),
        ...(startupReanchorCount > 0 ? { startupReanchorCount } : {}) }
      locomotionControls = { forward: result.forward, turn: result.turn, lateral: result.lateral }
      if (recoveringStartupReference && !state.motionId) {
        record(); return { state }
      }
      if (state.locomotion.incomplete && !state.motionId) {
        state.identificationError = state.locomotion.incomplete; state.done = true; state.objectiveComplete = false; record(); return { state }
      }
      if (state.locomotion.reached || state.locomotion.incomplete) {
        if (!state.motionId) {
          const incompleteReason = state.locomotion.incomplete
          state.evidence.push(JSON.stringify({ locomotionGoal: goal, ...state.locomotion }))
          settleAction(state, context)
          state.stepIndex += 1
          if (!program.steps[state.stepIndex]) {
            state.done = true
            state.objectiveComplete = !incompleteReason && decision.objectiveComplete === true
            if (incompleteReason) state.identificationError ??= incompleteReason
          }
          record()
          return { state }
        }
        const arrived = Boolean(state.locomotion.reached && !state.locomotion.incomplete)
        stopActiveMotion(
          requestedMotion!,
          state.locomotion.incomplete ?? 'Locomotion endpoint reached; stopping gait in standing hold',
          arrived,
        )
        record(); return { state }
      }
    }
    if (step.kind !== 'behavior') {
      if (!state.motionId) {
        delete state.feedback
        delete state.actuationStartedAtMs
        if (step.kind === 'action') state.action = goal ? { ...step.action, continuous: true, durationMs: 0, ...locomotionControls } : step.action
        if (state.action?.coarticulation) state.coarticulationGated = true
        else delete state.coarticulationGated
        state.motionId = await send(state.action!)
        if (state.action?.type === 'captureImage') {
          state.snapshotId = state.motionId; state.captureRequestedAt = new Date().toISOString()
        }
      }
      if (step.kind === 'action' && (step.action.continuous || goal)) updateMovement({ ...step.action, ...locomotionControls })
      record(); return { state }
    }
    if (step.motion === null && state.identification) { record(); return { state } }
    if (step.motion && state.identification?.matchesTarget && state.identification.completionSatisfied) {
      // Finish is a speed-zero update of the original gait when the update
      // channel is clear; if an earlier steering ACK is missing, stop via the
      // existing standing-hold cancellation owner and await the gait receipt.
      stopActiveMotion(step.motion, 'Visual behavior completion satisfied; stopping gait in standing hold', true)
      record(); return { state }
    }
    if (personSteering && !state.perception) {
      if (trackingGapChanged) state.planningRequired = true
      record(); return { state }
    }
    identify(goal?.kind === 'visual' ? goal.target : step.target, goal?.kind === 'visual' ? goal.completionCriteria : goal?.kind === 'follow' ? goal.endingCondition : step.completionCriteria)
    if (step.motion !== null) {
      if (!state.motionId) {
        delete state.feedback
        delete state.actuationStartedAtMs
        state.action = { ...step.motion, ...locomotionControls }
        if (state.action.coarticulation) state.coarticulationGated = true
        else delete state.coarticulationGated
        state.motionId = await send(state.action)
        state.accepted = false
      }
      updateMovement({ ...step.motion, ...locomotionControls }, step.steering)
    }
    const frame = state.perception?.frameCounter
    const periodic = state.lastIdentifiedFrame === undefined || (frame !== undefined && ((frame - state.lastIdentifiedFrame) >>> 0) >= step.identifyEveryFrames)
    const candidate = state.perception?.objects.some(object => step.candidateLabels.some(label => label.toLowerCase() === object.label.toLowerCase()))
    if (!state.snapshotId && !state.identificationEffectId && !state.image && (periodic || (candidate && frame !== state.lastIdentifiedFrame))) {
      const capture = prepareEnvironmentCommand({ type: 'captureImage', sessionId }, { username: context.username, originatingInstruction: decision.objective })
      execution.dispatch({ kind: 'coordinator_work', actionId: capture.input.id as string, payload: capture })
      state.snapshotId = capture.input.id as string; state.lastIdentifiedFrame = frame
      state.captureRequestedAt = new Date().toISOString()
    }
    if (trackingGapChanged) state.planningRequired = true
    record(); return { state }
  },
})

export const environmentActiveTaskWaitNode = defineNode({
  id: 'environment_active_task_wait', name: 'Receive Active Task Event', category: 'environment', version: '2.2.0',
  description: 'Consumes observations and physical results within the current task phase.',
  inputs: [{ name: 'state', type: 'object', description: 'Current task phase and requests' }],
  outputs: [{ name: 'state', type: 'object', description: 'Updated task progress' },
    { name: 'continue', type: 'boolean', description: 'Advance the same execution' }],
  async execute(inputs, context) {
    const state = structuredClone(inputs.state) as ActiveTaskState
    context.abortSignal?.throwIfAborted()
    const execution = context.graphExecution!
    const program = context.activeProgram as EnvironmentTaskProgram
    const bufferInput = (event: NonNullable<ActiveTaskState['pendingEvents']>[number]) => {
      state.instructionRevision = (state.instructionRevision ?? 0) + 1
      delete state.interpretationError
      const turn = event.payload as Record<string, any>
      const payload = { ...turn, userMessageEntry: turn.userMessageEntry ?? {
        role: 'user', content: turn.userMessage, timestamp: turn.memoryTimestamp ?? Date.now(),
        meta: { idempotencyKey: `${execution.executionId}:instruction:${(event as { eventId?: string }).eventId ?? `${execution.occurrenceId}:${state.instructionRevision}`}`,
          sessionId: turn.sessionId, replyToQuestionId: turn.replyToQuestionId, replyToContent: turn.replyToContent },
      } }
      state.userInput = { ...payload, executionEvents: [
        ...((state.userInput?.executionEvents as unknown[]) ?? []), { ...event, payload },
      ] }
    }
    const routeInput = () => {
      // Input may be queued immediately after the terminal receipt. Receive it
      // before another phase can dispatch, retaining other events for that phase.
      const pending = state.pendingEvents ?? []
      if (execution.pendingEvents().some((event: { kind: string }) => event.kind === 'user_steering')) {
        while (execution.pendingEvents().length) pending.push(execution.waitForEvent('pending_input'))
      }
      state.pendingEvents = pending.filter(event => {
        if (event.kind !== 'user_steering') return true
        bufferInput(event); return false
      })
      if (state.personLoss || !state.userInput) return false
      if (state.pendingEvents?.length || execution.pendingEvents().length) return false
      if (state.finishRequestedAt || state.cancellationRequestedAt || state.feedback?.type === 'outcome_unknown') return false
      state.userInput.pendingInstructionTurns = ((state.userInput.executionEvents as Array<{ kind: string; payload: unknown }>) ?? [])
        .filter(event => event.kind === 'user_steering').map(event => event.payload)
      // Build this only at the handoff, after phase advancement or termination
      // reconciliation. An arrival-time snapshot could resurrect the old gait.
      state.userInput.activeTaskContinuation = { program, decision: execution.task()?.decision ?? context.activeTaskDecision,
        state: { ...state, userInput: undefined, interpretationError: undefined } }
      return true
    }
    const enteringRevision = state.instructionRevision
    if (routeInput()) return { state, continue: false }
    if (state.instructionRevision !== enteringRevision) return { state, continue: true }
    if ((state.done || state.planningRequired) && !state.userInput) return { state, continue: false }
    const advance = (evidence: string) => {
      settleAction(state, context)
      state.evidence = [...state.evidence, evidence]; state.stepIndex += 1
      return { state, continue: !routeInput() }
    }
    const phase = program.steps[state.stepIndex]
    if (phase?.kind === 'behavior' && phase.motion === null && state.identification) {
      state.visualCompletionSatisfied = state.identification.matchesTarget && state.identification.completionSatisfied
      if (state.visualCompletionSatisfied) markInspectedTracks(state, context, phase.target, phase.steering?.trackId)
      if (state.stepIndex + 1 === program.steps.length) state.planningRequired = true
      return advance(JSON.stringify({ type: 'visual_observation', result: state.identification,
        frameIds: state.capturedFrameIds }))
    }
    const captureResult = () => {
      if (!state.captureCompleted || !state.image) return { state, continue: true }
      execution.recordFrames([state.image])
      state.capturedFrameIds = [...(state.capturedFrameIds ?? []), state.image.id]
      return advance(JSON.stringify({ actionId: state.motionId, type: 'captureImage', status: 'completed',
        frameId: state.image.id, observedAt: state.image.timestamp }))
    }
    while (true) {
      const revision = state.instructionRevision
      if (routeInput()) return { state, continue: false }
      if (state.instructionRevision !== revision) return { state, continue: true }
      const step = program.steps[state.stepIndex]
      const usesPerception = step?.kind === 'behavior' || step?.kind === 'action' && (step.action.continuous || Boolean(step.action.locomotionGoal))
      const locomotionGoal = step?.kind === 'action' ? step.action.locomotionGoal : step?.kind === 'behavior' ? step.motion?.locomotionGoal : undefined
      const event = state.pendingEvents?.shift() ?? execution.waitForEvent(
        `active_task:${context.activeTaskSessionId}${locomotionGoal ? ':perception:locomotion' : usesPerception ? ':perception' : ''}`)
      const payload = event.payload as Record<string, any>
      if (event.kind === 'single_person_resume' && state.personLoss) {
        // This is an explicit operator event, not model text or a selector
        // output. Resolve the candidate again at consumption, never at enqueue.
        state.perception = getEnvironmentPerception(context.activeTaskSessionId as string) ?? undefined
        observeSinglePerson(state, Date.now())
        const loss = state.personLoss
        const body = interpretationBody(getLatestEnvironmentObservation(context.activeTaskSessionId as string) ?? undefined)
        const terminal = !state.motionId && (!state.completedActionId || state.feedback?.actionId === state.completedActionId
          && environmentActionHasEnded(state.feedback))
        if (payload.executionId !== execution.executionId || payload.sessionId !== context.activeTaskSessionId
          || payload.confirmCandidate !== true || payload.resume !== true || !loss.candidateFrame
          || payload.candidateFrame !== loss.candidateFrame || !state.perception
          || personFrameKey(state.perception) !== loss.candidateFrame || !terminal
          || body !== state.interpretationFence) {
          loss.resumeRejection = 'Resume requires explicit selection of the current fresh candidate, confirmed prior termination and unchanged ownership'
          return { state, continue: true }
        }
        state.evidence.push(`Operator selected candidate person in ${loss.candidateFrame}; identity continuity is unverified`)
        // Invalidate pre-loss image/completion evidence. The next step admits a
        // new action identity; it never adopts or replays the cancelled gait.
        settleAction(state, context)
        for (const field of ['personLoss', 'identificationError', 'failure', 'done', 'interpretationError', 'visualCompletionSatisfied'] as const) delete state[field]
        state.objectiveComplete = false
        return { state, continue: true }
      }
      if (event.kind === 'work_result' && payload.effectId === state.deadlineEffectId) {
        delete state.deadlineEffectId; delete state.deadlineAt
        return { state, continue: true }
      }
      if (event.kind === 'user_steering') {
        bufferInput(event)
        routeInput() // Drain the currently queued turns into one ordered request.
        return { state, continue: true }
      }
      if (event.kind === 'observation_received' && state.action?.locomotionGoal && payload.environmentObservation?.state?.locomotionMeasurement) {
        state.observation = observationReference(payload.environmentObservation); return { state, continue: true }
      }
      if (event.kind === 'perception_received') { state.retrySteering = true; return { state, continue: true } }
      if (event.kind === 'work_result' && payload.effectId === state.depthDemand?.effectId) {
        delete state.depthDemand!.effectId
        if (payload.result.state !== 'completed') {
          state.identificationError = payload.result.error?.message ?? 'Depth acquisition failed'
          state.done = true; state.objectiveComplete = false
          releaseDepth(state, context)
        } else {
          state.depthDemand!.ready = true
          const measurement = payload.result.result?.vision?.locomotionMeasurement
          if (measurement) state.locomotion = { initial: measurement, latest: measurement, reached: false }
        }
        return { state, continue: true }
      }
      if (event.kind === 'action_accepted' && event.actionId === state.motionId) {
        const acceptedFeedback = payload?.feedback as import('../../environment-interface/types.js').EnvironmentFeedback | undefined
        const acceptedData = acceptedFeedback?.data && typeof acceptedFeedback.data === 'object'
          ? acceptedFeedback.data as Record<string, unknown>
          : undefined
        state.accepted = true
        if (acceptedData?.coarticulationGated === true || acceptedData?.actuating === false) {
          state.coarticulationGated = true
        } else {
          const wasGated = state.coarticulationGated === true
          delete state.coarticulationGated
          state.actuationStartedAtMs ??= Date.now()
          if (wasGated && state.locomotion) delete state.locomotion.stall
        }
        return { state, continue: true }
      }
      if (event.kind === 'work_result' && payload.effectId === state.targetFrameEffectId) {
        const targetGoal = (step?.kind === 'action' ? step.action : step?.kind === 'behavior' ? step.motion : null)?.locomotionGoal
        const requestedFrameId = (targetGoal?.kind === 'approach' || targetGoal?.kind === 'follow') ? targetGoal.target.frameId : undefined
        delete state.targetFrameEffectId
        if (requestedFrameId) state.targetFrameLookupAttempted = requestedFrameId
        if (payload.result.state === 'completed') {
          const vis = payload.result.result?.visual as EnvironmentVisualFrame | null | undefined
          if (vis?.id && validEnvironmentJpegDataUrl(vis.dataUrl)) {
            execution.recordFrames([vis])
            return { state, continue: true }
          }
        }
        state.identificationError = 'Selected locomotion target frame is not retained'
        state.done = true
        state.objectiveComplete = false
        return { state, continue: true }
      }
      if (event.kind === 'work_result' && payload.effectId === state.visionEffectId) {
        delete state.visionEffectId
        if (payload.result.state !== 'completed') {
          state.identificationError = payload.result.error?.message ?? 'Vision operation failed'
          return { state, continue: true }
        }
        if (step.kind === 'vision' && step.operation === 'acquire') {
          const image = payload.result.result.visual as EnvironmentVisualFrame | null
          if (image?.dataUrl) state.image = image
          else state.identificationError = 'No current camera image is available for acquisition'
          return { state, continue: true }
        }
        if (step.kind !== 'vision') {
          const goal = (step.kind === 'action' ? step.action : step.kind === 'behavior' ? step.motion : null)?.locomotionGoal
          if ((goal?.kind === 'approach' || goal?.kind === 'follow') && goal.proximity.kind === 'imageRelative') {
            state.visionResult = payload.result.result.vision
            state.queryId = typeof state.visionResult?.queryId === 'string' ? state.visionResult.queryId : undefined
            state.evidence.push(JSON.stringify({ type: 'vision', result: state.visionResult, locomotionGoal: goal, motionStarted: false }))
            state.planningRequired = true
            return { state, continue: true }
          }
          state.locomotionTargetAcquired = true
          const measured = payload.result.result.vision?.locomotionMeasurement as EnvironmentLocomotionMeasurement | undefined
          if (measured) state.locomotion = { initial: measured, latest: measured, reached: false }
          else state.identificationError = 'Selected ground-contact measurement was not returned'
          return { state, continue: true }
        }
        state.visionResult = payload.result.result.vision
        state.queryId = typeof state.visionResult?.queryId === 'string' ? state.visionResult.queryId : undefined
        // Return the finished sensing program's result to its planner, as acquisition does.
        // A configuration receipt is not a decision that the whole objective is complete.
        if (state.stepIndex + 1 === program.steps.length) state.planningRequired = true
        return advance(JSON.stringify({ type: 'vision', result: state.visionResult }))
      }
      if (event.kind === 'work_result' && payload.effectId === state.identificationEffectId) {
        delete state.identificationEffectId
        const request = state.identificationRequest
        const current = getLatestEnvironmentObservation(context.activeTaskSessionId as string)?.state?.activeMovementUpdates as Record<string, unknown> | undefined
        delete state.identificationRequest
        if (step.kind === 'vision' && step.operation === 'acquire') {
          if (payload.result.state === 'completed') {
            state.acquisition = payload.result.result
            state.planningRequired = true
            return advance(JSON.stringify({ type: 'acquisition', result: state.acquisition }))
          }
          state.identificationError = payload.result.error?.message ?? 'Target acquisition failed'
          return { state, continue: true }
        }
        if (!request || request.stepIndex !== state.stepIndex || request.gatewayInstance !== current?.gatewayInstance
          || request.epoch !== current?.epoch) {
          state.perceptionOutcome = 'stale'
          state.identificationError = 'Image evidence belongs to a different task phase or ended body session'
          delete state.identification
        } else if (request.expiresAt && Date.parse(request.expiresAt) <= Date.now()) {
          // Late image interpretation cannot establish current completion.
          // Camera freshness does not grant authority to cancel movement.
          state.perceptionOutcome = 'stale'
          delete state.lastIdentifiedFrame
          delete state.identification
        } else if (payload.result.state === 'completed') {
          state.identification = payload.result.result; state.perceptionOutcome = state.identification?.outcome
        } else {
          state.perceptionOutcome = 'failed'; state.identificationError = payload.result.error?.message ?? 'Remote perception failed'
          delete state.identification
        }
        return { state, continue: true }
      }
      if (event.kind === 'observation_received' && event.actionId === state.snapshotId) {
        const observation = payload.environmentObservation as EnvironmentObservation
        const image = [observation.visual, ...(observation.visuals ?? [])].find(frame => frame
          && (!frame.metadata?.actionId || frame.metadata.actionId === event.actionId))
        if (observation.sessionId !== context.activeTaskSessionId || !image?.dataUrl
          || !Number.isFinite(Date.parse(image.timestamp)) || state.captureRequestedAt && Date.parse(image.timestamp) < Date.parse(state.captureRequestedAt)) {
          state.perceptionOutcome = 'stale'; state.identificationError = 'Capture returned missing, stale or uncorrelated image evidence'
        } else state.image = image
        state.observation = observationReference(observation)
        delete state.snapshotId
        return state.action?.type === 'captureImage' && state.image ? captureResult() : { state, continue: true }
      }
      if (event.kind !== 'physical_result') continue
      const feedback = payload.feedback as import('../../environment-interface/types.js').EnvironmentFeedback
      if (feedback.actionId !== event.actionId) continue
      if (state.pendingControls && event.actionId === state.pendingControls.commandId) {
        const pending = state.pendingControls
        const reply = feedback.data?.movementUpdate as Record<string, unknown> | undefined
        if (pending.motionId !== state.motionId || reply && (reply.actionId !== pending.motionId
          || reply.revision !== pending.revision || reply.sessionId !== context.activeTaskSessionId || reply.version !== 1)) continue
        if (!['completed', 'failed', 'rejected', 'expired', 'cancelled', 'outcome_unknown'].includes(feedback.type)) continue
        advanceInterpretationFence(state, feedback)
        state.steeringResult = feedback
        state.retrySteering = false
        if (feedback.type === 'completed') state.acknowledgedControls = pending.controls
        if (environmentActionHasEnded(feedback)) delete state.pendingControls
        return { state, continue: true }
      }
      if (event.actionId === state.motionId) {
        advanceInterpretationFence(state, feedback)
        state.feedback = feedback
        if (feedback.type === 'accepted' || feedback.type === 'status') {
          const fbData = feedback.data && typeof feedback.data === 'object'
            ? feedback.data as Record<string, unknown>
            : undefined
          state.accepted = true
          if (fbData?.coarticulationGated === true || fbData?.actuating === false) {
            state.coarticulationGated = true
          } else {
            const wasGated = state.coarticulationGated === true
            delete state.coarticulationGated
            state.actuationStartedAtMs ??= Date.now()
            if (wasGated) {
              if (state.locomotion) delete state.locomotion.stall
              state.retrySteering = true
              if (state.steeringResult && state.steeringResult.type !== 'completed') {
                delete state.steeringResult
              }
            }
          }
          return { state, continue: true }
        }
        const arrivedStopConfirmed = feedback.type === 'completed'
          || (feedback.type === 'cancelled'
            && state.stopReason === 'arrived'
            && Boolean(state.cancellationRequestedAt)
            && !state.identificationError
            && !state.failure
            && feedback.data?.code !== 'servo_stall'
            && feedback.data?.outputs_released !== true)
        if (state.action?.locomotionGoal && environmentActionHasEnded(feedback)) {
          state.evidence.push(JSON.stringify({ locomotionGoal: state.action.locomotionGoal, ...state.locomotion, termination: feedback }))
          if (arrivedStopConfirmed && state.finishRequestedAt && state.locomotion?.reached && !state.locomotion.incomplete) {
            if (state.action.locomotionGoal.kind === 'approach' && state.action.locomotionGoal.target.trackId) {
              markInspectedTracks(state, context, undefined, state.action.locomotionGoal.target.trackId)
            }
            return advance(feedback.type === 'completed'
              ? (feedback.message || 'Locomotion endpoint and gait termination recorded')
              : 'Locomotion endpoint reached and gait stopped in standing hold')
          }
          if (state.locomotion?.incomplete || state.action.locomotionGoal.kind !== 'visual' && state.action.locomotionGoal.kind !== 'follow') {
            if (!state.locomotion?.incomplete && ['failed', 'rejected', 'expired', 'cancelled', 'outcome_unknown'].includes(feedback.type)) {
              state.failure = feedback
            }
            clearDeadline(state, context)
            state.completedActionId = state.motionId
            for (const field of ['motionId', 'accepted', 'coarticulationGated', 'actuationStartedAtMs', 'finishRequestedAt', 'cancellationRequestedAt', 'stopReason', 'pendingControls', 'desiredControls', 'acknowledgedControls', 'retrySteering'] as const) delete state[field]
            state.identificationError = state.locomotion?.incomplete ?? 'Gait ended without locomotion endpoint evidence'
            state.done = true; state.objectiveComplete = false; return { state, continue: true }
          }
        }
        if (program.steps[state.stepIndex].kind === 'behavior' && state.finishRequestedAt
          && !state.identificationError && !state.failure && !state.locomotion?.incomplete && arrivedStopConfirmed) {
          state.visualCompletionSatisfied = state.identification?.completionSatisfied === true
          return advance(state.identification!.evidence)
        }
        if (program.steps[state.stepIndex].kind === 'behavior'
          && ['completed', 'failed', 'rejected', 'expired', 'cancelled', 'outcome_unknown'].includes(feedback.type)) {
          state.failure = feedback; return { state, continue: true }
        }
        if (program.steps[state.stepIndex].kind !== 'behavior') {
          if (feedback.type === 'completed') {
            if (state.action?.type === 'captureImage') { state.captureCompleted = true; return captureResult() }
            return advance(feedback.message || `Action ${event.actionId} completed`)
          }
          if (['failed', 'rejected', 'expired', 'cancelled', 'outcome_unknown'].includes(feedback.type)) {
            state.failure = feedback; return { state, continue: true }
          }
        }
      }
      if (event.actionId === state.snapshotId
        && ['failed', 'rejected', 'expired', 'cancelled', 'outcome_unknown'].includes(feedback.type)) {
        state.feedback = feedback; state.failure = feedback; return { state, continue: true }
      }
    }
  },
})
