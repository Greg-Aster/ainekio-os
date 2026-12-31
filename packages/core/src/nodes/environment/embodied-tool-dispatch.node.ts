import { randomUUID } from 'node:crypto';
import { defineNode } from '../types.js';
import {
  canonicalToolCallKey,
  describePendingToolActivity,
  emitConversationLoopActivity,
  type EmbodiedTerminalObjective,
  type EmbodiedTurnOrigin,
  type PendingToolDispatchItem,
  type ToolCallHistoryEntry,
} from '../../environment-interface/tool-loop.js';
import { shouldDispatchConcurrentTerminalEmote } from '../../environment-interface/posture-intent.js';
import { planEmbodiedToolStepCoarticulation } from '../../environment-interface/coarticulation.js';
import type { EnvironmentObservation } from '../../environment-interface/types.js';
import type { ProviderMessage, ProviderTimings, ProviderToolCall } from '../../providers/types.js';
import {
  findMatchingPerceptionObject,
  instructionExplicitlyRequestsServoRelease,
  type EmbodiedDispatchStateWithObstructions,
  type EmbodiedLoopStateWithObstructions,
} from './embodied-loop-helpers.js';
import {
  buildInnerThoughtOutputs,
  buildPlainAssistantDispatchResult,
  copySafeFrameMap,
  dispatchCompleteOrParkObjectiveTool,
  dispatchSpeakAloudTool,
  formatSpeakableThought,
  isConversationSpeechDeliveryEnabled,
  isRecord,
  parseToolArgs,
  resolveBodyAvailability,
} from './embodied-dispatch-speech.js';
import { dispatchSenseEnvironmentTool } from './embodied-dispatch-sense.js';
import { dispatchMoveBodyTool } from './embodied-dispatch-motion.js';
import { dispatchPostureOrExpressionTool } from './embodied-dispatch-posture.js';
import { dispatchDelegateOperatorTool } from './embodied-dispatch-delegation.js';

export {
  findMatchingPerceptionObject,
  formatSpeakableThought,
  instructionExplicitlyRequestsServoRelease,
};

/**
 * First half of the Guardrail D1+D2 2-node loop body (`embodied_tool_dispatch` -> `tts-out` -> `embodied_tool_wait`).
 *
 * Strictly dispatches outbox intents and emits `speechText` on its output port,
 * returning normally so `graph-executor.ts` commits `execution_outbox` and
 * runs `tts-out` immediately on this superstep before `embodied_tool_wait`
 * ever invokes `waitForEvent()`.
 */
export const embodiedToolDispatchNode = defineNode({
  id: 'embodied_tool_dispatch',
  name: 'Embodied Tool Dispatch',
  category: 'skill',
  description: 'Executes native embodied tool calls by dispatching canonical Coordinator intents and emitting speech to the visible TTS Output node.',
  execution: {
    activation: 'any-input',
    requiredInputs: [],
  },
  inputs: [
    { name: 'response', type: 'string', optional: true, description: 'Assistant text returned by the reasoning model.' },
    { name: 'thinking', type: 'string', optional: true, description: 'Verbatim model reasoning_content preserved across intra-goal tool steps.' },
    { name: 'toolCalls', type: 'array', optional: true, description: 'OpenAI-compatible tool_calls returned by the reasoning model.' },
    { name: 'finishReason', type: 'string', optional: true, description: 'Provider finish reason for the latest model turn.' },
    { name: 'timings', type: 'object', optional: true, description: 'Provider KV-cache and token timing telemetry.' },
    { name: 'initialMessages', type: 'array', optional: true, description: 'Initial messages[0..1] built once by Loop Context Init.' },
    { name: 'supportsImages', type: 'boolean', optional: true, description: 'Whether the active loop model supports multimodal image_url tool responses.' },
    { name: 'modelRole', type: 'string', optional: true, description: 'Semantic role resolved for the active reasoning loop.' },
    { name: 'enableThinking', type: 'boolean', optional: true, description: 'Initial selective thinking flag from Loop Context Init.' },
    { name: 'reasoningEffort', type: 'string', optional: true, description: 'Initial reasoning effort tier from Loop Context Init.' },
    { name: 'loopState', type: 'object', optional: true, description: 'Carried append-only loop state from the previous embodied_tool_wait iteration.' },
    { name: 'observation', type: 'object', optional: true, description: 'Current Environment Bridge observation.' },
    { name: 'sessionId', type: 'string', optional: true, description: 'Target Environment Bridge session ID.' },
    { name: 'instruction', type: 'string', optional: true, description: 'Originating human request or autonomy intention.' },
    { name: 'origin', type: 'string', optional: true, description: 'Turn provenance: human, body_event, or autonomy.' },
    { name: 'responseMetadata', type: 'object', optional: true, description: 'Origin metadata attached to final conversation delivery.' },
    { name: 'userMessageEntry', type: 'message', optional: true, description: 'Admitted user entry identity for reply threading.' },
  ],
  outputs: [
    { name: 'dispatchState', type: 'object', description: 'Committed dispatch handles and loop state passed to Embodied Tool Wait.' },
    { name: 'hasSpeech', type: 'boolean', description: 'True when this step emitted conversation or inner speech for TTS Output.' },
    { name: 'hasConversationSpeech', type: 'boolean', description: 'True when this step emitted outward conversation speech for Conversation TTS Output.' },
    { name: 'hasInnerThoughts', type: 'boolean', description: 'True when this step emitted internal reasoning or inner thoughts for Inner Dialogue Buffer.' },
    { name: 'innerEntries', type: 'array', description: 'Ordered typed inner-dialogue entries for Inner Dialogue Buffer.' },
    { name: 'speechText', type: 'string', description: 'Conversation speech emitted strictly to the visible Conversation TTS Output node (empty when silent).' },
    { name: 'speechBeats', type: 'array', optional: true, description: 'Ordered coarticulated outward conversation speech beats for Conversation TTS Output.' },
    { name: 'innerSpeechText', type: 'string', description: 'Speakable inner thought text emitted for Inner Dialogue Buffer passthrough / Thinking Aloud TTS Output (empty when silent).' },
    { name: 'sessionId', type: 'string', description: 'Target robot session ID for TTS delivery.' },
  ],
  properties: {},
  propertySchemas: {},
  async execute(inputs, context) {
    context.abortSignal?.throwIfAborted();
    const prior = isRecord(inputs.loopState) ? inputs.loopState as unknown as EmbodiedLoopStateWithObstructions : null;
    if (!prior && (inputs.origin === 'none' || (!Array.isArray(inputs.initialMessages) && !inputs.response && !Array.isArray(inputs.toolCalls)))) {
      return {
        dispatchState: null, hasSpeech: false, hasConversationSpeech: false, hasInnerThoughts: false,
        innerEntries: [], speechText: '', speechBeats: [], innerSpeechText: '',
        sessionId: typeof inputs.sessionId === 'string' ? inputs.sessionId : '',
      };
    }

    const origin: EmbodiedTurnOrigin = prior?.origin
      ?? (inputs.origin === 'autonomy' || inputs.origin === 'body_event' ? inputs.origin : 'human');
    const instruction = prior?.instruction
      ?? (typeof inputs.instruction === 'string' ? inputs.instruction : typeof context.userMessage === 'string' ? context.userMessage : '');
    const supportsImages = prior?.supportsImages ?? inputs.supportsImages === true;
    const responseMetadata = prior?.responseMetadata ?? (isRecord(inputs.responseMetadata) ? inputs.responseMetadata : {});
    const userMessageEntry = prior?.userMessageEntry ?? (isRecord(inputs.userMessageEntry) ? inputs.userMessageEntry : undefined);
    const modelRole = prior?.modelRole ?? (typeof inputs.modelRole === 'string' ? inputs.modelRole : undefined);
    const enableThinking = prior?.enableThinking ?? (inputs.enableThinking === true);
    const reasoningEffort = prior?.reasoningEffort
      ?? (typeof inputs.reasoningEffort === 'string' && inputs.reasoningEffort.trim()
        ? inputs.reasoningEffort.trim()
        : undefined);

    const suppliedObs = isRecord(inputs.observation) ? inputs.observation as unknown as EnvironmentObservation : null;
    const bodyInfo = resolveBodyAvailability(
      prior?.sessionId || (typeof inputs.sessionId === 'string' ? inputs.sessionId : ''),
      suppliedObs,
    );
    const sessionId = bodyInfo.targetSessionId;
    const observation = bodyInfo.observation;
    const capabilities = bodyInfo.capabilities;

    const messages: ProviderMessage[] = prior?.messages
      ? structuredClone(prior.messages)
      : Array.isArray(inputs.initialMessages)
        ? structuredClone(inputs.initialMessages as ProviderMessage[])
        : [];
    const callHistory: Record<string, ToolCallHistoryEntry> = prior?.callHistory
      ? structuredClone(prior.callHistory)
      : {};
    const lastFrameId = prior?.lastFrameId ?? observation?.visual?.id ?? null;
    const stepCount = (prior?.stepCount ?? 0) + 1;
    const timings = isRecord(inputs.timings) ? inputs.timings as ProviderTimings : null;
    const spokenConversationParts = [...(prior?.spokenConversationParts ?? [])];
    const deliveredConversationCount = prior?.deliveredConversationCount ?? 0;

    const baseState: EmbodiedLoopStateWithObstructions = {
      messages,
      callHistory,
      lastFrameId,
      stepCount,
      sessionId,
      origin,
      instruction,
      supportsImages,
      responseMetadata,
      userMessageEntry,
      modelRole,
      enableThinking,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      spokenConversationParts,
      deliveredConversationCount,
      ...(prior?.lastDeliveredKey ? { lastDeliveredKey: prior.lastDeliveredKey } : {}),
      lastMotionCompletedAt: prior?.lastMotionCompletedAt ?? null,
      observedFramesById: copySafeFrameMap(prior?.observedFramesById),
      pendingVisualReferentFrameId: prior?.pendingVisualReferentFrameId ?? null,
      inspectedTrackIds: [...(prior?.inspectedTrackIds ?? [])],
      obstructedSectors: [...(prior?.obstructedSectors ?? [])],
      priorStepWasSoloConversationSpeech: prior?.priorStepWasSoloConversationSpeech === true,
      ...(prior?.lastConversationUtteranceId ? { lastConversationUtteranceId: prior.lastConversationUtteranceId } : {}),
    };

    const assistantText = typeof inputs.response === 'string' ? inputs.response : '';
    const assistantThinking = typeof inputs.thinking === 'string' ? inputs.thinking : '';
    const isInnerCompose = context.composeTarget === 'inner';
    const toolCalls: ProviderToolCall[] = Array.isArray(inputs.toolCalls)
      ? (inputs.toolCalls as ProviderToolCall[]).filter(tc => Boolean(tc?.function?.name))
      : [];

    messages.push({
      role: 'assistant',
      content: assistantText,
      ...(assistantThinking ? { reasoning_content: assistantThinking } : {}),
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    });

    if (toolCalls.length === 0) {
      return buildPlainAssistantDispatchResult({
        assistantText, assistantThinking, origin, isInnerCompose, prior,
        spokenConversationParts, stepCount, baseState, timings, context, sessionId,
      });
    }

    const pendingItems: PendingToolDispatchItem[] = [];
    const speechParts: string[] = [];
    const innerSpeechParts: string[] = [];
    let terminal: EmbodiedTerminalObjective | null = null;
    const concurrentTerminalEmote = shouldDispatchConcurrentTerminalEmote(toolCalls, { isInnerCompose, assistantText, origin });
    const parsedToolCalls = toolCalls.map(tc => ({
      callId: tc.id || `call_${randomUUID().slice(0, 8)}`,
      toolName: tc.function.name,
      parsed: parseToolArgs(tc.function.arguments),
    }));
    const speechDeliveryEnabled = context.graphExecution
      ? await isConversationSpeechDeliveryEnabled(context.username, isInnerCompose, (context as Record<string, unknown>).ttsMuted === true)
      : false;
    const {
      speechBeats,
      coarticulationByIndex,
      speechUtteranceIdByIndex,
      leadingAssistantSpeechText,
      lastConversationUtteranceId: runningLastUtteranceId,
    } = planEmbodiedToolStepCoarticulation({
      executionId: context.graphExecution?.executionId,
      stepCount,
      parsedToolCalls,
      priorSpokenConversationParts: spokenConversationParts,
      priorStepWasSoloConversationSpeech: prior?.priorStepWasSoloConversationSpeech === true,
      priorLastConversationUtteranceId: prior?.lastConversationUtteranceId,
      assistantText,
      origin,
      isInnerCompose,
      speechDeliveryEnabled,
    });
    if (leadingAssistantSpeechText) {
      speechParts.push(leadingAssistantSpeechText);
      spokenConversationParts.push(leadingAssistantSpeechText);
    }
    let standaloneFaceQueuedInStep = false;

    for (let tcIndex = 0; tcIndex < parsedToolCalls.length; tcIndex++) {
      const { callId, toolName, parsed } = parsedToolCalls[tcIndex]!;
      const plannedCoarticulation = coarticulationByIndex.get(tcIndex);
      const plannedSpeechUtteranceId = speechUtteranceIdByIndex.get(tcIndex);
      if (parsed.error) {
        pendingItems.push({
          toolCallId: callId,
          toolName,
          canonicalKey: canonicalToolCallKey(toolName, { raw: toolCalls[tcIndex]?.function.arguments ?? '' }),
          args: {},
          kind: 'immediate',
          immediateResult: { status: 'invalid_arguments', error: parsed.error },
        });
        continue;
      }

      const args = parsed.args;
      const canonicalKey = canonicalToolCallKey(toolName, args);
      const prevEntry = callHistory[canonicalKey];
      const motionChangedSincePrev = Boolean(
        prevEntry && (prior?.lastMotionCompletedAt ?? null) !== (prevEntry.lastMotionCompletedAt ?? null),
      );
      const duplicateMeta = prevEntry
        ? {
            duplicate_of_call_id: prevEntry.callId,
            previous_status: prevEntry.status,
            unchanged_since_frame_id:
              !motionChangedSincePrev && prevEntry.frameId === lastFrameId ? lastFrameId : null,
          }
        : undefined;
      const common = { callId, toolName, canonicalKey, args, duplicateMeta };

      if (toolName === 'speak_aloud') {
        pendingItems.push(dispatchSpeakAloudTool({
          common, isInnerCompose, plannedSpeechUtteranceId, speechParts, innerSpeechParts, spokenConversationParts,
        }));
        continue;
      }

      if (toolName === 'complete_or_park_objective') {
        const out = dispatchCompleteOrParkObjectiveTool({
          common, assistantText, toolCalls, origin, isInnerCompose, prior,
          bodyInfo, sessionId, context, speechParts, innerSpeechParts, spokenConversationParts,
        });
        terminal = out.terminal;
        pendingItems.push(out.item);
        continue;
      }

      if (toolName === 'sense_environment') {
        pendingItems.push(dispatchSenseEnvironmentTool({
          common, origin, instruction, sessionId, observation, capabilities,
          bodyInfo, supportsImages, prior, baseState, context,
        }));
        continue;
      }

      if (toolName === 'move_body') {
        pendingItems.push(dispatchMoveBodyTool({
          common, origin, instruction, sessionId, observation,
          lastFrameId, bodyInfo, baseState, plannedCoarticulation, context,
        }));
        continue;
      }

      if (toolName === 'control_posture_or_expression') {
        const postureOut = dispatchPostureOrExpressionTool({
          common, origin, instruction, sessionId, capabilities, bodyInfo,
          plannedCoarticulation, concurrentTerminalEmote, standaloneFaceQueuedInStep, context,
        });
        standaloneFaceQueuedInStep = postureOut.standaloneFaceQueuedInStep;
        pendingItems.push(postureOut.item);
        continue;
      }

      if (toolName === 'delegate_operator') {
        pendingItems.push(await dispatchDelegateOperatorTool({
          common, origin, instruction, sessionId, observation,
          userMessageEntry, pendingItems, context,
        }));
        continue;
      }

      pendingItems.push({
        toolCallId: callId, toolName, canonicalKey, args, duplicateMeta, kind: 'immediate',
        immediateResult: { status: 'unknown_tool', error: `Tool "${toolName}" is not supported` },
      });
    }

    const speechText = speechParts.join(' ').trim();
    const stepDeliveryKey = speechText && context.graphExecution
      ? `${context.graphExecution.executionId}:step:${stepCount}:assistant`
      : undefined;

    if (!terminal && context.graphExecution) {
      if (speechText) {
        context.graphExecution.dispatch({
          kind: 'conversation_feed',
          payload: {
            content: speechText,
            timestamp: Date.now(),
            cognitiveMode: 'environment',
            ...(stepDeliveryKey ? { idempotencyKey: stepDeliveryKey } : {}),
          },
        });
      }
      emitConversationLoopActivity(context.username, {
        executionId: context.graphExecution.executionId,
        ...(typeof context.sessionId === 'string' && context.sessionId ? { chatSessionId: context.sessionId } : {}),
        origin,
        active: true,
        step: stepCount,
        phase: 'dispatch',
        message: describePendingToolActivity(pendingItems, stepCount),
      });
    }

    const dispatchState: EmbodiedDispatchStateWithObstructions = {
      ...baseState,
      spokenConversationParts: [...spokenConversationParts],
      pendingItems,
      terminal,
      timings,
      lastToolCalls: toolCalls,
      stepSpeechText: speechText,
      ...(stepDeliveryKey ? { stepDeliveryKey } : {}),
      ...(runningLastUtteranceId ? { lastConversationUtteranceId: runningLastUtteranceId } : {}),
    };

    const inner = buildInnerThoughtOutputs(assistantThinking, innerSpeechParts, stepCount, origin);
    return {
      dispatchState,
      hasSpeech: Boolean(speechText || inner.innerSpeechText),
      hasConversationSpeech: Boolean(speechText),
      hasInnerThoughts: inner.hasInnerThoughts,
      innerEntries: inner.innerEntries,
      speechText,
      speechBeats,
      innerSpeechText: inner.innerSpeechText,
      sessionId,
    };
  },
});
