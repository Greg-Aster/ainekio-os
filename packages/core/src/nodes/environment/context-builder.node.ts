import { compactLiveRobotStatusForModel } from '../../robot/robot-status.js';
import { readRobotStatusLive } from '../../robot/robot-status-live.js';
import { selectedEnvironmentRoutes } from './context-routing.js';
import { resolveMemoryWork } from '../memory/memory-router.node.js';
import { buildConversationContextResult } from './context-conversation-builder.js';
import { executeToolLoopContextInit } from './context-tool-loop-init.js';
import {
  conversationMessages,
  filterOperationalInnerHistoryEntries,
  isRecord,
  relevantMemoryItems,
} from './context-builder-helpers.js';
export {
  resolveToolLoopHumanChannel,
  resolveToolLoopHumanSpeaker,
} from './context-tool-loop-companion.js';
import { defineNode } from '../types.js';
import type { EnvironmentObservation, EnvironmentVisualFrame } from '../../environment-interface/index.js';
import {
  buildEnvironmentSelectorEnvelope,
  projectEnvironmentHistory,
  type EnvironmentExecutionTarget,
} from '../../environment-interface/task-selection.js';
import { TOOL_LOOP_SYSTEM_HEADER } from '../../environment-interface/tool-loop.js';

export const PROMPT_DISTILLED_SPECIALIST_HEADERS = {
  intent: 'Role: environment_intent_specialist',
  'autonomy-context': 'Role: autonomy_context_specialist',
  task: 'Role: environment_task_specialist',
  'tool-loop': TOOL_LOOP_SYSTEM_HEADER,
} as const;

export const environmentContextBuilderNode = defineNode({
  id: 'environment_context_builder',
  name: 'Environment Context Builder',
  category: 'environment',
  inputs: [
    { name: 'origin', type: 'string', optional: true, description: 'Turn provenance: human, body_event, or autonomy.' },
    { name: 'autonomyTasks', type: 'array', optional: true, description: 'Available autonomy tasks supplied on an autonomous tick.' },
    { name: 'activeDesires', type: 'array', optional: true, description: 'Active desires supplied on an autonomous tick.' },
    { name: 'activationState', type: 'object', optional: true, description: 'Autonomy activation snapshot supplied on an autonomous tick.' },
    { name: 'batteryVoltage', type: 'number', optional: true, description: 'Reported battery voltage from Environment Bridge Input.' },
    { name: 'bodyState', type: 'string', optional: true, description: 'Reported body state string from Environment Bridge Input.' },
    { name: 'event', type: 'object', optional: true, description: 'Original autonomous event with its recorded source and time.' },
    { name: 'persona', type: 'object', optional: true, description: 'Active persona supplied by Persona Loader.' },
    { name: 'autonomy', type: 'boolean', optional: true, description: 'Select the saved autonomous-input instructions.' },
    { name: 'toolWork', type: 'object', optional: true, description: 'Attributed delegated-work identity, state, result, and error.' },
    { name: 'plannerDecision', type: 'object', optional: true, description: 'Internally authored intention with its recorded observation, reason and time' },
    { name: 'robotObserver', type: 'object', optional: true, description: 'Source and cycle identity of the internally authored intention' },
    { name: 'sourceObservationAt', type: 'string', optional: true, description: 'Recorded observation time supplied with the planner intention' },
    { name: 'delegatedMemories', type: 'array', optional: true, description: 'Historical memories supplied with the planner intention' },
    { name: 'memoryWork', type: 'object', optional: true, description: 'Coordinator lookup selected by intent' },
    { name: 'sourceObservation', type: 'object', optional: true, description: 'Environment observation supplied before task execution' },
    { name: 'sourceExecution', type: 'object', optional: true, description: 'Execution context supplied before task execution' },
    { name: 'selectedContext', type: 'object', optional: true, description: 'Already selected evidence package from the task context builder' },
    { name: 'continueHere', type: 'boolean', optional: true, description: 'Whether the task planner retained this turn instead of transferring it' },
    { name: 'selectedTask', type: 'object', optional: true, description: 'Parsed task selection and its admission result' },
    { name: 'program', type: 'object', optional: true, description: 'Program admitted by the task parser for execution, or null' },
    { name: 'taskResult', type: 'object', optional: true, description: 'Returned program progress, evidence and failure from the execution owner' },
    { name: 'goalAssessment', type: 'object', optional: true, description: 'Completed goal assessment supplied before final response generation' },
    { name: 'resultImages', type: 'array', optional: true, description: 'Validated camera images returned by the selected program' },
    { name: 'resultFrames', type: 'array', optional: true, description: 'Recorded identities and times of the returned images' },
    { name: 'activeExecutions', type: 'array', optional: true, description: 'Unfinished executions available for steering or cancellation' },
    { name: 'observationHistory', type: 'array', optional: true, description: 'Image-linked interpretations supplied by Observation History' },
    { name: 'execution', type: 'object', optional: true, description: 'Checkpointed objective and execution events' },
    { name: 'observation', type: 'object', optional: true, description: 'Environment observation selected for this turn' },
    { name: 'observationCurrent', type: 'boolean', optional: true, description: 'Whether the observation directly triggered this graph execution' },
    { name: 'instruction', type: 'string', optional: true, description: 'Additional task instruction' },
    { name: 'userInstruction', type: 'string', optional: true, description: 'Current human-authored instruction, when present' },
    { name: 'images', type: 'array', optional: true, description: 'Validated model image content parts' },
    { name: 'frames', type: 'array', optional: true, description: 'Frames selected alongside images, in the same order' },
    { name: 'conversationHistory', type: 'array', optional: true, description: 'Shared rolling conversation history' },
    { name: 'memories', type: 'array', optional: true, description: 'Relevant long-term conversational memories' },
    { name: 'personaText', type: 'string', optional: true, description: 'Formatted active persona supplied once to the selector' },
    { name: 'routingAnalysis', type: 'object', optional: true, description: 'Intent Orchestrator route switches for this turn' },
    { name: 'robotStatus', type: 'object', optional: true, description: 'Reusable Robot Status supporting context' },
  ],
  outputs: [
    { name: 'tools', type: 'array', description: 'Exact 6 native OpenAI tool definitions filtered to advertised body capabilities.' },
    { name: 'loopMessages', type: 'array', description: 'Immutable messages[0] + initial user messages[1] for native tool-loop execution.' },
    { name: 'supportsImages', type: 'boolean', description: 'Whether the resolved loop model advertises multimodal image capability.' },
    { name: 'modelRole', type: 'string', description: 'Resolved semantic role for the reasoning loop (persona, autonomy, or fallback planner).' },
    { name: 'enableThinking', type: 'boolean', description: 'Purposeful Reasoning Step-1 flag: false for human conversation/direct actions and idle body_event turns; true for autonomy deliberation and emergency/interrupted-goal body_event recovery.' },
    { name: 'reasoningEffort', type: 'string', optional: true, description: 'Provider reasoning effort ("low") emitted only when enableThinking is true.' },
    { name: 'activeExecutions', type: 'array', description: 'Execution targets supplied to this task decision and its parser' },
    { name: 'currentVisualEvidence', type: 'boolean', description: 'Current images supplied to this task decision' },
    { name: 'receivedInput', type: 'object', description: 'Input received while awaiting selected context' },
    { name: 'selectedContext', type: 'object', description: 'Selected evidence reused by the conversation context builder without new retrieval' },
    { name: 'precomputedResponse', type: 'string', optional: true, description: 'Saved task interpretation for the connected task model only' },
    { name: 'frames', type: 'array', description: 'Exact source frames attached to this model call' },
    { name: 'message', type: 'string', description: 'Prompt-ready environment message' },
    { name: 'messages', type: 'array', description: 'Compact action-selector message array' },
    { name: 'planningMessages', type: 'array', description: 'Original task messages for optional larger-model planning' },
    { name: 'planningSchema', type: 'object', description: 'Original task schema without delegation' },
    { name: 'jsonSchema', type: 'object', description: 'Provider schema constrained to currently advertised capabilities' },
    { name: 'context', type: 'object', description: 'Structured environment context package' },
    { name: 'currentInstruction', type: 'string', description: 'Current user message or internally authored intention' },
    { name: 'instructionSource', type: 'string', description: 'Instruction provenance: user or autonomy' },
    { name: 'location', type: 'object', description: 'Resolved location data' },
    { name: 'map', type: 'object', description: 'Resolved map data' },
    { name: 'images', type: 'array', description: 'Visual frames suitable for image-capable models' },
    { name: 'availableActions', type: 'array', description: 'Available action types' },
  ],
  properties: {
    purpose: 'conversation',
    systemPrompt: '',
  },
  propertySchemas: {
    autonomySystemPrompt: { type: 'text_multiline', default: '', label: 'Autonomy System Prompt', rows: 16 },
    purpose: { type: 'select', default: 'conversation', label: 'Context Purpose',
      description: 'Tool Loop builds an immutable KV-cacheable prefix and 6 compact tools; Conversation serves single-turn wake-up/delivery.',
      options: [
        { value: 'tool_loop', label: 'Native Tool Loop Init' },
        { value: 'conversation', label: 'Conversation' },
      ] },
    systemPrompt: {
      type: 'text_multiline',
      default: '',
      label: 'System Prompt',
      description: 'Editable instructions for the connected model call.',
      rows: 5,
    },
  },
  description: 'Builds native tool-loop context or single-turn conversation delivery context from shared sources and correlated recall.',
  async execute(inputs, context, properties) {
    context.abortSignal?.throwIfAborted();
    // ------------------------------------------------------------------------
    // Gate 1 Native Tool-Loop Init (`purpose: 'tool_loop'`)
    // ------------------------------------------------------------------------
    if (properties?.purpose === 'tool_loop') {
      return executeToolLoopContextInit(inputs, context, properties);
    }

    const userTurnRequestsReply = Boolean(typeof inputs.userInstruction === 'string' && inputs.userInstruction.trim())
      && (inputs.selectedTask?.taskDecision?.outcome === 'request_user'
        || inputs.goalAssessment?.outcome === 'request_user');
    const needsConversation = !isRecord(inputs.routingAnalysis)
      || inputs.routingAnalysis.needsResponse !== false
      || userTurnRequestsReply;
    // An interrupted program hands input to continuation before conversation recall.
    if (!needsConversation || inputs.continueHere === false || (inputs.program && inputs.taskResult?.done !== true)) return {};
    // Quiet hours are supplied as factual context rather than silently suppressing speech.
    const useTaskSelectedContext = !Array.isArray(inputs.routingAnalysis?.conversationContext)
      || (inputs.routingAnalysis.needsResponse === false && userTurnRequestsReply
        && inputs.routingAnalysis.conversationContext.length === 0 && isRecord(inputs.selectedContext));
    const directlyConnectedContext = !isRecord(inputs.routingAnalysis);
    const routingAnalysis = selectedEnvironmentRoutes(isRecord(inputs.routingAnalysis) ? inputs.routingAnalysis : {}, 'conversation');
    const recalled = routingAnalysis.needsMemory === true && inputs.memoryWork
      ? await resolveMemoryWork(inputs.memoryWork, context) : undefined;
    const environmentSelected = directlyConnectedContext || routingAnalysis.needsEnvironment === true || routingAnalysis.needsVision === true
      || (!Array.isArray(inputs.routingAnalysis?.conversationContext) && routingAnalysis.needsAction === true);
    const initialObservation = inputs.sourceObservation ?? (inputs.taskResult ? undefined : inputs.observation);
    const suppliedObservation = isRecord(initialObservation)
      ? initialObservation as unknown as EnvironmentObservation
      : null;
    // Intent selects optional evidence, not the interfaces the informed model
    // may use. Keep the adapter's capability catalog available after retrieval.
    const observation = suppliedObservation && (environmentSelected ? suppliedObservation : {
      adapter: suppliedObservation.adapter, environmentId: suppliedObservation.environmentId,
      sessionId: suppliedObservation.sessionId, timestamp: suppliedObservation.timestamp,
      capabilities: suppliedObservation.capabilities,
    });

    const images = Array.isArray(inputs.images)
      ? inputs.images.filter(part => isRecord(part) && part.type === 'image_url')
      : [];
    const effectiveObservation: EnvironmentObservation | null = observation;

    const systemPrompt = String((inputs.autonomy === true ? properties?.autonomySystemPrompt : properties?.systemPrompt) ?? '');
    const conversationalInstruction = typeof inputs.instruction === 'string'
      ? inputs.instruction.trim()
      : '';
    const personaText = (Array.isArray(inputs.routingAnalysis?.conversationContext) ? routingAnalysis.needsPersona : true) && typeof inputs.personaText === 'string'
      ? inputs.personaText.trim()
      : '';
    const liveStatus = (routingAnalysis.needsRobotStatus === true || environmentSelected
      || (Array.isArray(inputs.resultImages) && inputs.resultImages.length > 0)) && typeof context.username === 'string'
      ? await readRobotStatusLive(context.username, suppliedObservation?.sessionId ?? inputs.robotStatus?.body?.sessionId) : undefined;
    const robotStatus = routingAnalysis.needsRobotStatus === true
      ? { ...(isRecord(inputs.robotStatus) ? inputs.robotStatus : {}), ...(liveStatus ? { live: compactLiveRobotStatusForModel(liveStatus) } : {}) } : null;
    const userInstruction = typeof inputs.userInstruction === 'string'
      ? inputs.userInstruction.trim()
      : '';
    const plannerDecision = !userInstruction && !conversationalInstruction && isRecord(inputs.plannerDecision)
      && typeof inputs.plannerDecision.instruction === 'string' ? inputs.plannerDecision : null;
    const rawInstruction = conversationalInstruction || userInstruction
      || (typeof plannerDecision?.instruction === 'string' ? plannerDecision.instruction : '');
    const inputSource = plannerDecision || isRecord(inputs.event) && !userInstruction && !conversationalInstruction ? 'autonomy' : 'user';
    const directUserTurn = Boolean(userInstruction);
    const replyToContent = directUserTurn && typeof context.replyToContent === 'string'
      ? context.replyToContent.trim()
      : '';
    const includeRecentHistory = routingAnalysis.needsConversationHistory === true
      && (directUserTurn || Boolean(plannerDecision));
    const taskSelectedVision = useTaskSelectedContext
      && Array.isArray(inputs.routingAnalysis?.taskContext)
      && inputs.routingAnalysis.taskContext.includes('vision');
    const useImages = (directlyConnectedContext || routingAnalysis.needsVision === true || taskSelectedVision)
      && images.length > 0;
    const selectedImages = useImages ? images : [];
    const selectedFrames = useImages && Array.isArray(inputs.frames)
      ? inputs.frames as EnvironmentVisualFrame[] : [];
    const execution = routingAnalysis.needsExecutionContext === true ? (inputs.sourceExecution ?? inputs.execution) : null;
    const activeExecutions = routingAnalysis.needsExecutionContext === true && Array.isArray(inputs.activeExecutions)
      ? inputs.activeExecutions as EnvironmentExecutionTarget[] : [];
    const observationFrameIds = new Set([
      suppliedObservation?.visual?.id,
      ...(suppliedObservation?.visuals ?? []).map(frame => frame.id),
    ].filter(Boolean));
    const currentVision = useImages && inputs.observationCurrent === true
      && selectedFrames.some(frame => observationFrameIds.has(frame.id));
    const withoutUnselectedVision = effectiveObservation
      ? useImages
        ? effectiveObservation
        : { ...effectiveObservation, visual: undefined, visuals: undefined }
      : null;
    const promptObservation = withoutUnselectedVision && inputs.observationCurrent !== true
      ? {
          ...withoutUnselectedVision,
          feedback: [],
          metadata: {},
        }
      : withoutUnselectedVision;
    const suppliedHistory = projectEnvironmentHistory(filterOperationalInnerHistoryEntries(inputs.conversationHistory));
    const history = conversationMessages(
      suppliedHistory.conversation,
      includeRecentHistory,
      rawInstruction,
    );
    const routedMemories = routingAnalysis.needsMemory === true ? (recalled?.memories ?? inputs.memories) : [];
    const memoryItems = relevantMemoryItems(routedMemories);
    const envelope = buildEnvironmentSelectorEnvelope({
      execution: execution ?? null,
      activeExecutions,
      instruction: rawInstruction,
      observation: promptObservation,
      visualFrames: selectedFrames,
      observationHistory: environmentSelected && Array.isArray(inputs.observationHistory) ? inputs.observationHistory : [],
      recentConversation: history,
      innerDialogue: (directUserTurn || inputSource === 'autonomy')
        ? suppliedHistory.innerDialogue.slice(-8)
        : [],
      currentTime: typeof context.currentTime === 'string' ? context.currentTime : undefined,
      memories: memoryItems,
      personaText,
      robotStatus,
      recognition: liveStatus?.recognition,
      replyToContent,
      inputSource,
      routing: routingAnalysis as Record<string, boolean>,
      currentObservation: inputs.observationCurrent === true,
      currentVisionAvailable: currentVision,
    });
    const selectedSleepCycle = recalled?.selectedSleepCycle;
    const taskEnvelope = context.environmentTaskEvidence || selectedSleepCycle !== undefined
      ? JSON.stringify({ ...JSON.parse(envelope),
          ...(context.environmentTaskEvidence ? { taskResultEvidence: context.environmentTaskEvidence } : {}),
          ...(selectedSleepCycle !== undefined ? { selectedSleepCycle } : {}),
        }) : envelope;
    const message = plannerDecision ? JSON.stringify({ ...JSON.parse(taskEnvelope), plannerDecision,
      robotObserver: inputs.robotObserver ?? null,
      sourceObservationAt: inputs.sourceObservationAt ?? null,
      delegatedMemories: relevantMemoryItems(inputs.delegatedMemories),
    }) : taskEnvelope;

    return buildConversationContextResult({
      inputs,
      context,
      useTaskSelectedContext,
      message,
      liveStatus,
      rawInstruction,
      suppliedObservation,
      selectedFrames,
      selectedImages,
      receivedInput: recalled?.receivedInput,
      systemPrompt,
    });
  },
});
