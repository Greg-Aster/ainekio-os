/**
 * Capability-governed mid-loop and final output delivery for `runReasoningTurn()`.
 *
 * Single TTS Owner Law: all outward conversation speech and dev thought
 * speech flow exclusively through `TTSNode.execute(...)`.
 */

import type { ResponseEntryReference } from '../graph/cognitive-graph-contract.js';
import type { SvelteFlowGraph } from '../graph/cognitive-graph-schema.js';
import type { ConversationMessage } from '../buffers/conversation-buffer.js';
import type { ExecutionEventHandler, NodeExecutionState } from '../graph/graph-executor.js';
import { ConversationBufferNode } from '../nodes/output/conversation-buffer.node.js';
import { ImageOutputNode } from '../nodes/output/image-output.node.js';
import { InnerDialogueBufferNode } from '../nodes/output/inner-dialogue-buffer.node.js';
import { MemoryCaptureNode } from '../nodes/output/memory-capture.node.js';
import { parseThinkingBlocks } from '../nodes/output/thinking-stripper.node.js';
import { TTSNode } from '../nodes/output/tts.node.js';
import { robotStatusOutNode } from '../nodes/robot-status/out.node.js';
import type { ResolvedAgentCapabilities } from './resolve-agent-capabilities.js';
import {
  emitNodeStart,
  findGraphNode,
  isGuestContext,
  recordNodeCompleted,
  recordNodeSkipped,
} from './reasoning-turn-init.js';
import type { ReasoningTurnSnapshot } from './reasoning-turn-types.js';
import type { StepExecutionCollector } from './step-execution-adapter.js';

export async function deliverMidLoopOutputs(params: {
  graph: SvelteFlowGraph;
  capabilities: ResolvedAgentCapabilities;
  context: Record<string, any>;
  collector: StepExecutionCollector;
  snapshot: ReasoningTurnSnapshot;
  dispatchOut: Record<string, any>;
  nodesMap: Map<string, NodeExecutionState>;
  eventHandler?: ExecutionEventHandler;
  signal?: AbortSignal;
}): Promise<{ ttsQueued?: boolean; ttsItemId?: string; ttsDelivery?: unknown; spokeOutward: boolean }> {
  const { graph, capabilities, context, collector, snapshot, dispatchOut, nodesMap, eventHandler, signal } = params;
  const stepCtx = { ...context, graphExecution: collector.execution, abortSignal: signal };
  const innerCompose = context.composeTarget === 'inner';
  const sessionId = typeof dispatchOut.sessionId === 'string' ? dispatchOut.sessionId : snapshot.sessionId;

  if (dispatchOut.hasInnerThoughts && capabilities.outputs.innerDialogue && !isGuestContext(context)) {
    const innerNode = findGraphNode(graph, 'inner_dialogue_buffer');
    const nodeId = innerNode?.id ?? 'inner-dialogue-out';
    const t0 = emitNodeStart(eventHandler, nodeId, 'inner_dialogue_buffer');
    const out = await InnerDialogueBufferNode.execute(
      { entries: dispatchOut.innerEntries, passthrough: dispatchOut.innerSpeechText },
      stepCtx,
      innerNode?.data.properties ?? {},
    );
    recordNodeCompleted(nodesMap, snapshot.nodeStates, nodeId, 'inner_dialogue_buffer', out, t0, false, eventHandler);
  }

  let spokeOutward = false;
  let ttsResult: Record<string, any> | null = null;
  const convTts = capabilities.outputs.conversationTts;
  if (dispatchOut.speechText && !innerCompose) {
    const ttsNode = convTts.nodeId ? graph.nodes.find(n => n.id === convTts.nodeId) : undefined;
    if (convTts.enabled && !convTts.muted) {
      const nodeId = convTts.nodeId ?? 'tts-out';
      const t0 = emitNodeStart(eventHandler, nodeId, 'tts');
      ttsResult = await TTSNode.execute(
        { conversation: dispatchOut.speechText, sessionId },
        stepCtx,
        ttsNode?.data.properties ?? { defaultMode: 'conversation' },
      );
      spokeOutward = ttsResult.queued === true;
      recordNodeCompleted(nodesMap, snapshot.nodeStates, nodeId, 'tts', ttsResult, t0, false, eventHandler);
    } else if (convTts.nodeId) {
      recordNodeSkipped(nodesMap, snapshot.nodeStates, convTts.nodeId, 'tts', 'TTS node is muted', eventHandler);
    }
  }

  const thoughtTts = capabilities.outputs.thoughtTts;
  if (!spokeOutward && dispatchOut.innerSpeechText) {
    const ttsNode = thoughtTts.nodeId ? graph.nodes.find(n => n.id === thoughtTts.nodeId) : undefined;
    if (thoughtTts.enabled && !thoughtTts.muted) {
      const nodeId = thoughtTts.nodeId ?? 'tts-thinking-out';
      const t0 = emitNodeStart(eventHandler, nodeId, 'tts');
      const out = await TTSNode.execute(
        { innerDialogue: dispatchOut.innerSpeechText, sessionId },
        stepCtx,
        ttsNode?.data.properties ?? { defaultMode: 'inner' },
      );
      recordNodeCompleted(nodesMap, snapshot.nodeStates, nodeId, 'tts', out, t0, false, eventHandler);
    } else if (thoughtTts.nodeId) {
      recordNodeSkipped(nodesMap, snapshot.nodeStates, thoughtTts.nodeId, 'tts', 'Thought TTS node is muted', eventHandler);
    }
  }

  return {
    ...(ttsResult ? { ttsQueued: ttsResult.queued === true, ttsItemId: ttsResult.itemId, ttsDelivery: ttsResult.delivery } : {}),
    spokeOutward,
  };
}

export async function deliverFinalOutputs(params: {
  graph: SvelteFlowGraph;
  capabilities: ResolvedAgentCapabilities;
  context: Record<string, any>;
  collector: StepExecutionCollector;
  snapshot: ReasoningTurnSnapshot;
  nodesMap: Map<string, NodeExecutionState>;
  eventHandler?: ExecutionEventHandler;
  signal?: AbortSignal;
}): Promise<{ hasAwaitedDeliveryEffects: boolean }> {
  const { graph, capabilities, context, collector, snapshot, nodesMap, eventHandler, signal } = params;
  const stepCtx = { ...context, graphExecution: collector.execution, abortSignal: signal };
  const guest = isGuestContext(context);
  const innerCompose = context.composeTarget === 'inner';

  const parsed = parseThinkingBlocks(snapshot.lastReplyText ?? '');
  const finalReply = parsed.stripped;
  const thinkingParts = [snapshot.lastReasoning?.trim(), parsed.thinking?.trim()].filter((v): v is string => Boolean(v));
  const thinkingText = thinkingParts.length > 0 ? [...new Set(thinkingParts)].join('\n\n') : '';

  let responseEntry: ResponseEntryReference | undefined;
  let admittedAssistantEntry: ConversationMessage | undefined;
  let speechText = '';

  const convBufNode = findGraphNode(graph, 'conversation_buffer');
  const innerBufNode = findGraphNode(graph, 'inner_dialogue_buffer');
  const memNode = findGraphNode(graph, 'memory_capture');
  const streamWriterNode = findGraphNode(graph, 'stream_writer');

  if (innerCompose) {
    if (convBufNode) {
      recordNodeSkipped(nodesMap, snapshot.nodeStates, convBufNode.id, 'conversation_buffer', 'Inner compose turn', eventHandler);
    }
    if (capabilities.outputs.conversationTts.nodeId) {
      recordNodeSkipped(nodesMap, snapshot.nodeStates, capabilities.outputs.conversationTts.nodeId, 'tts', 'Inner compose suppresses outward speech', eventHandler);
    }
    if (!guest && finalReply.trim() && capabilities.outputs.innerDialogue) {
      const nodeId = innerBufNode?.id ?? 'inner-dialogue-out';
      const t0 = emitNodeStart(eventHandler, nodeId, 'inner_dialogue_buffer');
      const innerOut = await InnerDialogueBufferNode.execute(
        { text: finalReply, ...(thinkingText ? { thinking: thinkingText } : {}) },
        stepCtx,
        innerBufNode?.data.properties ?? { role: 'reflection' },
      );
      const id = innerOut?.entry?.meta?.idempotencyKey;
      if (innerOut?.persisted === true && typeof id === 'string' && id) {
        responseEntry = { mode: 'inner', id };
      }
      recordNodeCompleted(nodesMap, snapshot.nodeStates, nodeId, 'inner_dialogue_buffer', innerOut, t0, false, eventHandler);
    }
    const thoughtTts = capabilities.outputs.thoughtTts;
    if (finalReply.trim() && thoughtTts.enabled && !thoughtTts.muted) {
      const ttsNode = thoughtTts.nodeId ? graph.nodes.find(n => n.id === thoughtTts.nodeId) : undefined;
      const nodeId = thoughtTts.nodeId ?? 'tts-thinking-out';
      const t0 = emitNodeStart(eventHandler, nodeId, 'tts');
      const ttsOut = await TTSNode.execute(
        { innerDialogue: finalReply, sessionId: snapshot.sessionId },
        stepCtx,
        ttsNode?.data.properties ?? { defaultMode: 'inner' },
      );
      if (ttsOut.queued) speechText = finalReply;
      recordNodeCompleted(nodesMap, snapshot.nodeStates, nodeId, 'tts', ttsOut, t0, false, eventHandler);
    } else if (thoughtTts.nodeId) {
      recordNodeSkipped(nodesMap, snapshot.nodeStates, thoughtTts.nodeId, 'tts', 'Thought TTS node is muted', eventHandler);
    }
  } else {
    if (!guest && thinkingText && capabilities.outputs.innerDialogue) {
      const nodeId = innerBufNode?.id ?? 'inner-dialogue-out';
      const t0 = emitNodeStart(eventHandler, nodeId, 'inner_dialogue_buffer');
      const innerOut = await InnerDialogueBufferNode.execute({ thinking: thinkingText }, stepCtx, innerBufNode?.data.properties ?? {});
      recordNodeCompleted(nodesMap, snapshot.nodeStates, nodeId, 'inner_dialogue_buffer', innerOut, t0, false, eventHandler);
    }

    let admittedEntries: ConversationMessage[] = [];
    if (capabilities.outputs.conversationBuffer && finalReply.trim()) {
      const nodeId = convBufNode?.id ?? 'conversation-buffer';
      const t0 = emitNodeStart(eventHandler, nodeId, 'conversation_buffer');
      const bufOut = await ConversationBufferNode.execute(
        { response: finalReply, ...(snapshot.embodiedResponseMetadata ? { metadata: snapshot.embodiedResponseMetadata } : {}) },
        stepCtx,
        convBufNode?.data.properties ?? { mode: 'conversation' },
      );
      if (bufOut?.persisted === true && Array.isArray(bufOut.entries)) {
        admittedEntries = bufOut.entries;
        admittedAssistantEntry = admittedEntries.find(e => e.role === 'assistant');
        const id = admittedAssistantEntry?.meta?.idempotencyKey;
        if (typeof id === 'string' && id) responseEntry = { mode: 'conversation', id };
      }
      recordNodeCompleted(nodesMap, snapshot.nodeStates, nodeId, 'conversation_buffer', bufOut, t0, false, eventHandler);
    }

    if (capabilities.outputs.episodicMemory && admittedEntries.length > 0 && !guest) {
      const nodeId = memNode?.id ?? 'memory-capture';
      const t0 = emitNodeStart(eventHandler, nodeId, 'memory_capture');
      const memOut = await MemoryCaptureNode.execute({ entries: admittedEntries, passthrough: finalReply }, stepCtx, memNode?.data.properties ?? {});
      recordNodeCompleted(nodesMap, snapshot.nodeStates, nodeId, 'memory_capture', memOut, t0, false, eventHandler);
    }

    const convTts = capabilities.outputs.conversationTts;
    let spokeOutwardNow = false;
    if (convTts.enabled && !convTts.muted && finalReply.trim() && !snapshot.spokenMidLoop) {
      const ttsNode = convTts.nodeId ? graph.nodes.find(n => n.id === convTts.nodeId) : undefined;
      const nodeId = convTts.nodeId ?? 'tts-out';
      const t0 = emitNodeStart(eventHandler, nodeId, 'tts');
      const ttsOut = await TTSNode.execute(
        { conversation: finalReply, sessionId: snapshot.sessionId },
        stepCtx,
        ttsNode?.data.properties ?? { defaultMode: 'conversation' },
      );
      if (ttsOut.queued) {
        spokeOutwardNow = true;
        speechText = finalReply;
      }
      recordNodeCompleted(nodesMap, snapshot.nodeStates, nodeId, 'tts', ttsOut, t0, false, eventHandler);
    } else if (convTts.nodeId) {
      const reason = convTts.muted ? 'TTS node is muted' : snapshot.spokenMidLoop ? 'Already spoken mid-loop' : 'No speech text';
      recordNodeSkipped(nodesMap, snapshot.nodeStates, convTts.nodeId, 'tts', reason, eventHandler);
    }

    const thoughtTts = capabilities.outputs.thoughtTts;
    if (!spokeOutwardNow && thinkingText && thoughtTts.enabled && !thoughtTts.muted) {
      const ttsNode = thoughtTts.nodeId ? graph.nodes.find(n => n.id === thoughtTts.nodeId) : undefined;
      const nodeId = thoughtTts.nodeId ?? 'tts-thinking-out';
      const t0 = emitNodeStart(eventHandler, nodeId, 'tts');
      const ttsOut = await TTSNode.execute(
        { innerDialogue: thinkingText, sessionId: snapshot.sessionId },
        stepCtx,
        ttsNode?.data.properties ?? { defaultMode: 'inner' },
      );
      recordNodeCompleted(nodesMap, snapshot.nodeStates, nodeId, 'tts', ttsOut, t0, false, eventHandler);
    } else if (thoughtTts.nodeId) {
      recordNodeSkipped(nodesMap, snapshot.nodeStates, thoughtTts.nodeId, 'tts', thoughtTts.muted ? 'Thought TTS node is muted' : 'No thought speech', eventHandler);
    }

    if (capabilities.outputs.imageOutput.enabled && stepCtx.graphExecution) {
      const imageNode = findGraphNode(graph, 'image_output');
      const nodeId = imageNode?.id ?? 'image-output';
      if (snapshot.embodiedVisualObservation || (snapshot.embodiedFrames?.length && admittedAssistantEntry)) {
        const t0 = emitNodeStart(eventHandler, nodeId, 'image_output');
        const imgOut = await ImageOutputNode.execute(
          {
            ...(snapshot.embodiedVisualObservation ? { visualObservation: snapshot.embodiedVisualObservation } : {}),
            ...(snapshot.embodiedFrames?.length ? { frames: snapshot.embodiedFrames } : {}),
            ...(admittedAssistantEntry ? { entry: admittedAssistantEntry } : {}),
          },
          stepCtx,
          { showDetections: capabilities.outputs.imageOutput.showDetections, showDepth: capabilities.outputs.imageOutput.showDepth },
        );
        recordNodeCompleted(nodesMap, snapshot.nodeStates, nodeId, 'image_output', imgOut, t0, false, eventHandler);
      }
    }

    if (capabilities.outputs.robotStatus && stepCtx.graphExecution && !guest) {
      const statusNode = findGraphNode(graph, 'robot_status_out');
      const nodeId = statusNode?.id ?? 'robot-status-out';
      const t0 = emitNodeStart(eventHandler, nodeId, 'robot_status_out');
      const statusOut = await robotStatusOutNode.execute(
        {
          observation: snapshot.embodiedObservation,
          instruction: snapshot.userMessage,
          inputSource: snapshot.origin === 'autonomy' ? 'autonomy' : 'user',
          taskDecision: snapshot.embodiedTaskDecision,
          response: finalReply,
          terminalFeedback: snapshot.embodiedTerminalFeedback,
          bridgeRecord: snapshot.embodiedBridgeRecord,
          frames: snapshot.embodiedFrames,
        },
        stepCtx,
        statusNode?.data.properties ?? {},
      );
      recordNodeCompleted(nodesMap, snapshot.nodeStates, nodeId, 'robot_status_out', statusOut, t0, false, eventHandler);
    }
  }

  if (snapshot.isEmbodied && (snapshot.embodiedBridgeRecord || snapshot.embodiedTaskDecision)) {
    const waitNode = findGraphNode(graph, 'embodied_tool_wait');
    const waitNodeId = waitNode?.id ?? 'tool-wait';
    const existingWait = nodesMap.get(waitNodeId)?.outputs ?? {};
    recordNodeCompleted(nodesMap, snapshot.nodeStates, waitNodeId, 'embodied_tool_wait', {
      ...existingWait,
      done: true,
      finalReply,
      bridgeRecord: snapshot.embodiedBridgeRecord,
      taskDecision: snapshot.embodiedTaskDecision,
      terminalFeedback: snapshot.embodiedTerminalFeedback,
    }, Date.now(), false, eventHandler);
  }

  const terminalNode = streamWriterNode
    ?? (!innerCompose ? convBufNode : innerBufNode)
    ?? graph.nodes.find(n => n.id === capabilities.model.nodeId);
  const terminalId = terminalNode?.id ?? capabilities.model.nodeId;
  const terminalType = terminalNode?.data.nodeType ?? 'model_router';
  const existingTerminal = nodesMap.get(terminalId)?.outputs ?? {};
  recordNodeCompleted(nodesMap, snapshot.nodeStates, terminalId, terminalType, {
    ...existingTerminal,
    response: finalReply,
    output: finalReply,
    ...(responseEntry ? { responseEntry } : {}),
    ...(thinkingText ? { thinking: thinkingText } : {}),
  }, Date.now(), true, eventHandler);

  snapshot.turnOutcome = {
    userInput: snapshot.userMessage,
    finalReply,
    ...(speechText ? { speechText } : {}),
    ...(responseEntry ? { responseEntry } : {}),
    completedAt: new Date().toISOString(),
    ...(snapshot.embodiedTaskDecision ? { taskDecision: snapshot.embodiedTaskDecision } : {}),
    ...(snapshot.embodiedBridgeRecord ? { bridgeRecord: snapshot.embodiedBridgeRecord } : {}),
    ...(snapshot.embodiedTerminalFeedback ? { terminalFeedback: snapshot.embodiedTerminalFeedback } : {}),
    done: true,
  };
  snapshot.result = {
    response: finalReply,
    output: finalReply,
    ...(responseEntry ? { responseEntry } : {}),
  };

  const hasAwaitedDeliveryEffects = collector.dispatches.some(
    d => d.kind === 'coordinator_work' && (d.payload as { executionScope?: string } | undefined)?.executionScope !== 'independent',
  );
  return { hasAwaitedDeliveryEffects };
}
