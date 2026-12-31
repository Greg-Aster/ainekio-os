import { environmentEventRequestSchema } from './body-event.schemas.js'
import { defineNode } from '../types.js'
import { ConversationBufferNode, prepareConversationEntries } from '../output/conversation-buffer.node.js'
import { MemoryCaptureNode } from '../output/memory-capture.node.js'
import { parseRobotObserverCycle } from '../../robot/robot-operator.js'
import { resolveEnvironmentSessionId } from '../../environment-interface/store.js'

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
      origin: 'none',
      isHuman: false,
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

    const plannerDecision = inputs.plannerDecision ?? robotOpCtx?.plannerDecision ?? null
    const robotObserver = inputs.robotObserver ?? parseRobotObserverCycle(robotOpCtx?.robotObserver)

    // 1. Human input retains authority and never inherits previous autonomous/event fields.
    const explicitMessage = typeof inputs.message === 'string' && inputs.message.trim()
      ? inputs.message
      : (typeof context.userMessage === 'string'
        && context.userMessage.trim()
        && !plannerDecision
        && context.autonomy !== true
        && context.origin !== 'autonomy'
        && robotObserver?.triggerSource !== 'autonomy')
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
        origin: 'human',
        isHuman: true,
        message: explicitMessage,
        plannerDecision: null,
        userMessageEntry,
        currentMemoryId,
      }
    }

    // 2. Autonomy turn (direct from Option B thin robot-autonomy-controller or plannerDecision handoff)
    const isAutonomy = Boolean(
      plannerDecision
      || context.origin === 'autonomy'
      || context.autonomy === true
      || robotObserver?.triggerSource === 'autonomy',
    )
    if (isAutonomy) {
      const autonomyTasks = Array.isArray(context.autonomyTasks)
        ? context.autonomyTasks
        : (Array.isArray(robotOpCtx?.autonomyTasks) ? robotOpCtx.autonomyTasks : [])
      const activeDesires = Array.isArray(context.activeDesires)
        ? context.activeDesires
        : (Array.isArray(robotOpCtx?.activeDesires) ? robotOpCtx.activeDesires : [])
      const activationState = context.activationState ?? robotOpCtx?.activationState ?? null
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

    // 3. Body event turn (unified across wake, tipped, rapid_movement, servo_stall, and custom body events)
    const obsPerceptionEvent = typeof context.environmentObservation?.metadata?.perceptionEvent === 'string'
      ? context.environmentObservation.metadata.perceptionEvent.trim()
      : ''
    const candidateStateBodyEvent = (!obsPerceptionEvent || obsPerceptionEvent === 'body_event')
      ? context.environmentObservation?.state?.bodyEvent
      : null
    const validStateBodyEvent = candidateStateBodyEvent
      && typeof candidateStateBodyEvent === 'object'
      && !Array.isArray(candidateStateBodyEvent)
      && (
        (candidateStateBodyEvent as Record<string, any>).name === 'body_event'
        || typeof (candidateStateBodyEvent as Record<string, any>).data?.kind === 'string'
      )
      ? candidateStateBodyEvent
      : null
    const rawBodyEvent = decision?.event ?? validStateBodyEvent ?? null
    if (decision || rawBodyEvent) {
      const eventData = (rawBodyEvent as Record<string, any>)?.data ?? {}
      const eventKind = typeof eventData.kind === 'string' && eventData.kind.trim()
        ? eventData.kind.trim()
        : 'body_event'
      const requestText = typeof eventData.request === 'string' && eventData.request.trim()
        ? eventData.request.trim()
        : ''
      const defaultBodyEventMessage = eventKind === 'wake'
        ? 'Body startup wake event received. Review live scene, recent conversation/inner context, and body state; stay quietly watchful if alone or respond naturally with continuity if someone is present.'
        : `Physical body event received (${eventKind}). Consider any interrupted activity, inspect surroundings if needed, and react or adapt naturally in context.`
      const message = decision?.instruction
        || requestText
        || defaultBodyEventMessage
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

    return { ...cleared, origin: 'none', message: '', isHuman: false, plannerDecision: null }
  },
})
