import { bodyEventContextSchema, bodyEventDecisionSchema, environmentEventRequestSchema } from './body-event.schemas.js'
import { defineNode, NodeInputValidationError } from '../types.js'
import { readRobotStatusLive } from '../../robot-status-live.js'
import { loadRobotStatus, projectRobotStatusContext } from '../../robot-status.js'
import { loadBufferForUser } from '../../conversation-buffer.js'
import { ConversationBufferNode, prepareConversationEntries } from '../output/conversation-buffer.node.js'
import { MemoryCaptureNode } from '../output/memory-capture.node.js'
import { parseRobotObserverCycle } from '../../robot-operator.js'
import { resolveEnvironmentSessionId } from '../../environment-interface/store.js'

export const bodyEventContextNode = defineNode({
  ...bodyEventContextSchema,
  async execute(_inputs, context, properties) {
    const observation = context.environmentObservation
    const event = observation?.state?.bodyEvent
    if (!event) throw new Error('Body Event Context requires an attributed body event')
    const robotStatus = { saved: projectRobotStatusContext(loadRobotStatus(context.username)),
      live: await readRobotStatusLive(context.username, observation.sessionId) }
    // Bounded dialogue slice (<= 6 turns) prevents unbounded conversation buffer dumps.
    const recentConversation = loadBufferForUser(context.username, 'conversation').messages.slice(-6)
    return { event, messages: [
      { role: 'system', content: properties?.systemPrompt || '' },
      { role: 'user', content: JSON.stringify({ event, sourceObservationAt: observation.timestamp,
        sessionId: observation.sessionId, robotStatus,
        executionId: context.graphExecution?.executionId ?? null,
        currentTask: context.graphExecution?.task() ?? null,
        activeExecutions: context.graphExecution?.activeExecutions() ?? null,
        recentConversation }) },
    ] }
  },
})

export const bodyEventDecisionNode = defineNode({
  ...bodyEventDecisionSchema,
  async execute(inputs, context) {
    let decision
    try { decision = JSON.parse(inputs.response) }
    catch { throw new NodeInputValidationError('response', 'Event decision must be JSON') }
    if (!decision || !['delegate', 'none'].includes(decision.decision)
      || (typeof decision.instruction !== 'string' && !(decision.decision === 'none' && decision.instruction === null))
      || typeof decision.reason !== 'string'
      || (decision.decision === 'delegate' && !decision.instruction.trim())) {
      throw new NodeInputValidationError('response', 'Event decision requires decision, instruction and reason')
    }
    const delegate = decision.decision === 'delegate'
    return { delegate, decision, invocation: delegate ? { graph: 'environment', context: {
      userMessage: '', userMessageEntry: undefined,
      robotOperatorContext: undefined,
      environmentObservation: { ...context.environmentObservation, text: [] },
      environmentObservationCurrent: true,
      bodyEventDecision: { ...decision, event: context.environmentObservation?.state?.bodyEvent,
        sourceObservationAt: context.environmentObservation?.timestamp },
    } } : null }
  },
})

export const environmentEventRequestNode = defineNode({
  ...environmentEventRequestSchema,
  async execute(inputs, context, properties) {
    const decision = context.bodyEventDecision
    const robotOpCtx = context.robotOperatorContext && typeof context.robotOperatorContext === 'object'
      ? context.robotOperatorContext as Record<string, unknown>
      : null
    const explicitBridgeSession = (typeof robotOpCtx?.sessionId === 'string' && robotOpCtx.sessionId.trim())
      || (typeof context.environmentObservation?.sessionId === 'string' && context.environmentObservation.sessionId.trim())
      || ''
    // context.sessionId belongs to conversation chat history (ConversationBufferNode),
    // never to the Environment Bridge robot session output port.
    const sessionId = explicitBridgeSession || resolveEnvironmentSessionId()
    const cleared = {
      selectedContext: null,
      autonomy: false,
      origin: 'human',
      isHuman: true,
      sessionId,
      userMessageEntry: undefined as unknown,
      currentMemoryId: undefined as string | undefined,
      robotObserver: null,
      autonomyTasks: [] as unknown[],
      activeDesires: [] as unknown[],
      activationState: null as unknown,
      bodyEvent: null as unknown,
      memories: [] as unknown[],
      sourceObservationAt: '',
      responseMetadata: {},
    }

    // 1. Human input retains authority and never inherits previous autonomous/event fields.
    const explicitMessage = typeof inputs.message === 'string' && inputs.message.trim()
      ? inputs.message
      : (typeof context.userMessage === 'string' && context.userMessage.trim() && !inputs.plannerDecision && context.origin !== 'autonomy')
        ? context.userMessage
        : ''
    if (explicitMessage) {
      const entry = context.userMessageEntry?.content === explicitMessage ? context.userMessageEntry : undefined
      let userMessageEntry = entry
      let currentMemoryId: string | undefined
      const username = typeof context.username === 'string' ? context.username.trim() : ''
      if (username && username !== 'anonymous' && properties?.saveToBuffer === true) {
        const storageInputs = { userMessage: explicitMessage, entry }
        const admission = await ConversationBufferNode.execute(storageInputs, context, {})
        const entries = admission?.entries ?? (properties?.saveToLongTermMemory === true
          ? prepareConversationEntries(storageInputs, context) : [])
        const memory = properties?.saveToLongTermMemory === true
          ? await MemoryCaptureNode.execute({ entries }, context, {})
          : null
        userMessageEntry = admission?.entry ?? entries.at(-1) ?? entry
        currentMemoryId = memory?.saved === true ? memory.eventIds?.at(-1) : undefined
      }
      return {
        ...cleared,
        message: explicitMessage,
        plannerDecision: null,
        userMessageEntry,
        currentMemoryId,
      }
    }

    // 2. Autonomy turn (direct from Option B thin robot-autonomy-controller or plannerDecision handoff)
    const plannerDecision = inputs.plannerDecision ?? robotOpCtx?.plannerDecision ?? null
    const robotObserver = inputs.robotObserver ?? parseRobotObserverCycle(robotOpCtx?.robotObserver)
    const isAutonomy = Boolean(
      plannerDecision
      || context.origin === 'autonomy'
      || context.autonomy === true
      || robotObserver?.triggerSource === 'autonomy',
    )
    if (isAutonomy) {
      const autonomyTasks = Array.isArray(context.autonomyTasks) ? context.autonomyTasks : []
      const activeDesires = Array.isArray(context.activeDesires) ? context.activeDesires : []
      const activationState = context.activationState ?? null
      const defaultAutonomyMessage = 'Autonomous tick: inspect current environment, spatial curiosity sectors, active desires, and available tasks, then select and carry out meaningful activity.'
      const message = typeof (plannerDecision as any)?.instruction === 'string' && (plannerDecision as any).instruction.trim()
        ? (plannerDecision as any).instruction.trim()
        : (typeof context.autonomyInstruction === 'string' && context.autonomyInstruction.trim()
          ? context.autonomyInstruction.trim()
          : defaultAutonomyMessage)
      const responseMetadata = inputs.responseMetadata
        ?? (robotObserver?.triggerSource === 'autonomy'
          ? {
              source: 'autonomy',
              dialogueSource: robotObserver.requestedBy,
              correlationId: robotObserver.cycleId,
              tags: ['robot-operator', robotObserver.requestedBy, 'autonomy-trigger'],
            }
          : { source: 'autonomy', dialogueSource: 'robot-autonomy-controller', tags: ['autonomy-trigger'] })
      return {
        ...cleared,
        selectedContext: inputs.selectedContext ?? robotOpCtx?.selectedContext ?? null,
        message,
        origin: 'autonomy',
        isHuman: false,
        autonomy: true,
        plannerDecision,
        robotObserver,
        autonomyTasks,
        activeDesires,
        activationState,
        memories: inputs.memories ?? (Array.isArray(robotOpCtx?.memories) ? robotOpCtx.memories : []),
        sourceObservationAt: inputs.sourceObservationAt ?? (typeof robotOpCtx?.sourceObservationAt === 'string' ? robotOpCtx.sourceObservationAt : ''),
        responseMetadata,
      }
    }

    // 3. Body event turn (absorbed directly from retired body-event-trigger-mode.json!)
    const rawBodyEvent = decision?.event ?? context.environmentObservation?.state?.bodyEvent ?? null
    if (decision || rawBodyEvent) {
      const eventData = (rawBodyEvent as Record<string, any>)?.data ?? {}
      const eventKind = typeof eventData.kind === 'string' ? eventData.kind : 'body_event'
      const requestText = typeof eventData.request === 'string' && eventData.request.trim()
        ? eventData.request.trim()
        : ''
      const message = decision?.instruction
        || requestText
        || `Body event received (${eventKind}). Inspect telemetry/surroundings and respond or act only if appropriate.`
      const sourceObservationAt = decision?.sourceObservationAt ?? context.environmentObservation?.timestamp ?? ''
      return {
        ...cleared,
        origin: 'body_event',
        isHuman: false,
        autonomy: true,
        sourceObservationAt,
        message,
        bodyEvent: rawBodyEvent,
        plannerDecision: decision ? {
          instruction: decision.instruction,
          reason: decision.reason,
          event: decision.event,
          source: 'body-event-trigger',
          sourceObservationAt,
        } : null,
        responseMetadata: {
          source: 'autonomy',
          dialogueSource: 'body-event',
          tags: ['body-event', eventKind],
        },
      }
    }

    return { ...cleared, message: '', isHuman: false, plannerDecision: null }
  },
})
