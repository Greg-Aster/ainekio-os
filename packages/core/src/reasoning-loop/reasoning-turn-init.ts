/**
 * Turn initialization, context-source gathering, and node-state/event helpers
 * for direct `capability-loop` reasoning turns.
 */

import type { SvelteFlowGraph, SvelteFlowNode } from '../graph/cognitive-graph-schema.js';
import type { ConversationMessage } from '../buffers/conversation-buffer.js';
import type { ExecutionEventHandler, NodeExecutionState } from '../graph/graph-executor.js';
import { ConversationHistoryNode } from '../nodes/context/conversation-history.node.js';
import { environmentBridgeInputNode } from '../nodes/environment/bridge-input.node.js';
import { environmentEventRequestNode } from '../nodes/environment/body-event.node.js';
import { executeToolLoopContextInit } from '../nodes/environment/context-tool-loop-init.js';
import { UserInputNode } from '../nodes/input/user-input.node.js';
import { ConversationBufferNode } from '../nodes/output/conversation-buffer.node.js';
import { MemoryCaptureNode } from '../nodes/output/memory-capture.node.js';
import { PersonaLoaderNode } from '../nodes/persona/persona-loader.node.js';
import { robotStatusNode } from '../nodes/robot-status/status.node.js';
import type { ProviderMessage } from '../providers/types.js';
import type { ResolvedAgentCapabilities } from './resolve-agent-capabilities.js';
import type { ReasoningTurnSnapshot, SerializedCapabilityNodeState } from './reasoning-turn-types.js';
import type { StepExecutionCollector } from './step-execution-adapter.js';

export function isGuestContext(context: Record<string, any>): boolean {
  const username = typeof context.username === 'string' ? context.username.trim().toLowerCase() : '';
  return context.userRole === 'guest'
    || username === 'guest'
    || (context.cognitiveMode === 'emulation' && context.allowMemoryWrites === false);
}

export function findGraphNode(
  graph: SvelteFlowGraph,
  nodeType: string,
  predicate?: (node: SvelteFlowNode) => boolean,
): SvelteFlowNode | undefined {
  return graph.nodes.find(n => n.data.nodeType === nodeType && (!predicate || predicate(n)));
}

export function emitNodeStart(
  eventHandler: ExecutionEventHandler | undefined,
  nodeId: string,
  nodeType: string,
): number {
  const startTime = Date.now();
  eventHandler?.({ type: 'node_start', nodeId, data: { nodeType }, timestamp: startTime });
  return startTime;
}

export function recordNodeCompleted(
  nodesMap: Map<string, NodeExecutionState>,
  nodeStates: Record<string, SerializedCapabilityNodeState>,
  nodeId: string,
  nodeType: string,
  outputs: Record<string, any>,
  startTime: number,
  isOutputNode: boolean,
  eventHandler?: ExecutionEventHandler,
): void {
  const endTime = Date.now();
  nodesMap.set(nodeId, {
    nodeId,
    status: 'completed',
    startTime,
    endTime,
    outputs,
    definition: { type: nodeType, ...(isOutputNode ? { isOutputNode: true } : {}) },
  });
  nodeStates[nodeId] = { nodeId, nodeType, status: 'completed', startTime, endTime, ...(isOutputNode ? { isOutputNode: true } : {}), outputs };
  eventHandler?.({ type: 'node_complete', nodeId, data: { nodeType, outputs, duration: endTime - startTime }, timestamp: endTime });
}

export function recordNodeSkipped(
  nodesMap: Map<string, NodeExecutionState>,
  nodeStates: Record<string, SerializedCapabilityNodeState>,
  nodeId: string,
  nodeType: string,
  reason: string,
  eventHandler?: ExecutionEventHandler,
): void {
  const now = Date.now();
  nodesMap.set(nodeId, {
    nodeId,
    status: 'skipped',
    startTime: now,
    endTime: now,
    skipReason: reason,
    definition: { type: nodeType },
  });
  nodeStates[nodeId] = { nodeId, nodeType, status: 'skipped', startTime: now, endTime: now, skipReason: reason };
  eventHandler?.({ type: 'node_skip', nodeId, data: { nodeType, reason }, timestamp: now });
}

export function restoreNodesMap(
  nodeStates: Record<string, SerializedCapabilityNodeState> | undefined,
): Map<string, NodeExecutionState> {
  const map = new Map<string, NodeExecutionState>();
  if (!nodeStates) return map;
  for (const entry of Object.values(nodeStates)) {
    map.set(entry.nodeId, {
      nodeId: entry.nodeId,
      status: entry.status,
      startTime: entry.startTime,
      endTime: entry.endTime,
      ...(entry.outputs ? { outputs: entry.outputs } : {}),
      ...(entry.skipReason ? { skipReason: entry.skipReason } : {}),
      definition: { type: entry.nodeType, ...(entry.isOutputNode ? { isOutputNode: true } : {}) },
    });
  }
  return map;
}

export interface InitTurnParams {
  graph: SvelteFlowGraph;
  capabilities: ResolvedAgentCapabilities;
  context: Record<string, any>;
  collector: StepExecutionCollector;
  nodesMap: Map<string, NodeExecutionState>;
  eventHandler?: ExecutionEventHandler;
  signal?: AbortSignal;
  startedAt: number;
}

export async function initializeReasoningTurn(params: InitTurnParams): Promise<ReasoningTurnSnapshot> {
  const { graph, capabilities, context, collector, nodesMap, eventHandler, signal, startedAt } = params;
  signal?.throwIfAborted();
  const nodeStates: Record<string, SerializedCapabilityNodeState> = {};
  const stepCtx = { ...context, graphExecution: collector.execution, abortSignal: signal };
  const guest = isGuestContext(context);
  const innerCompose = context.composeTarget === 'inner';

  const sourceTypes = new Set(capabilities.contextSources.map(s => s.nodeType));
  const envReqNode = findGraphNode(graph, 'environment_event_request');
  const userInputNode = findGraphNode(graph, 'user_input');
  const isEmbodied = Boolean(
    envReqNode
    || sourceTypes.has('environment_bridge_input')
    || sourceTypes.has('environment_context_builder')
    || context.environmentObservation
    || context.cognitiveMode === 'environment',
  );

  let userMessage = typeof context.userMessage === 'string' ? context.userMessage : '';
  let userMessageEntry: ConversationMessage | undefined = context.userMessageEntry;
  let origin: 'human' | 'autonomy' | 'body_event' = 'human';
  let sessionId = typeof context.sessionId === 'string' ? context.sessionId : '';
  let embodiedResponseMetadata: Record<string, unknown> = {};
  let eventReqOut: Record<string, any> | null = null;
  const convBufNode = findGraphNode(graph, 'conversation_buffer');
  const convBufProps = convBufNode?.data.properties ?? { mode: 'conversation' };

  const admitUserTurn = async (text: string, existingEntry?: ConversationMessage) => {
    const admission = await ConversationBufferNode.execute({ userMessage: text, entry: existingEntry }, stepCtx, convBufProps);
    if (admission?.persisted && admission.entry) {
      userMessageEntry = admission.entry;
      if (capabilities.outputs.episodicMemory && Array.isArray(admission.entries) && admission.entries.length > 0) {
        await MemoryCaptureNode.execute({ entries: admission.entries }, stepCtx, {});
      }
    }
  };

  if (envReqNode) {
    const t0 = emitNodeStart(eventHandler, envReqNode.id, 'environment_event_request');
    const props = {
      ...(envReqNode.data.properties ?? {}),
      ...(guest || innerCompose ? { saveToBuffer: false, saveToLongTermMemory: false } : {}),
    };
    eventReqOut = await environmentEventRequestNode.execute({}, stepCtx, props);
    userMessage = typeof eventReqOut.message === 'string' ? eventReqOut.message : userMessage;
    userMessageEntry = eventReqOut.userMessageEntry ?? userMessageEntry;
    origin = eventReqOut.origin === 'autonomy' || eventReqOut.origin === 'body_event' ? eventReqOut.origin : 'human';
    sessionId = typeof eventReqOut.sessionId === 'string' && eventReqOut.sessionId ? eventReqOut.sessionId : sessionId;
    if (eventReqOut.responseMetadata && typeof eventReqOut.responseMetadata === 'object') {
      embodiedResponseMetadata = eventReqOut.responseMetadata;
    }
    recordNodeCompleted(nodesMap, nodeStates, envReqNode.id, 'environment_event_request', eventReqOut, t0, false, eventHandler);
  } else if (userInputNode) {
    const t0 = emitNodeStart(eventHandler, userInputNode.id, 'user_input');
    const props = {
      ...(userInputNode.data.properties ?? {}),
      ...(guest || innerCompose ? { saveToBuffer: false, saveToLongTermMemory: false } : {}),
    };
    const out = await UserInputNode.execute({}, stepCtx, props);
    userMessage = typeof out.message === 'string' ? out.message : userMessage;
    userMessageEntry = out.entry ?? userMessageEntry;
    sessionId = typeof out.sessionId === 'string' && out.sessionId ? out.sessionId : sessionId;
    if (!guest && !innerCompose && userMessage.trim() && !out.bufferSaved && capabilities.outputs.conversationBuffer && !userMessageEntry) {
      await admitUserTurn(userMessage, context.userMessageEntry);
    }
    recordNodeCompleted(nodesMap, nodeStates, userInputNode.id, 'user_input', out, t0, false, eventHandler);
  } else if (!guest && !innerCompose && userMessage.trim() && capabilities.outputs.conversationBuffer && !userMessageEntry) {
    await admitUserTurn(userMessage);
  }

  let historyResult: Record<string, any> | null = null;
  if (capabilities.historyPolicy) {
    const hp = capabilities.historyPolicy;
    const t0 = emitNodeStart(eventHandler, hp.nodeId, 'conversation_history');
    historyResult = await ConversationHistoryNode.execute({}, stepCtx, {
      mode: hp.mode,
      limit: hp.limit,
      blockStride: hp.blockStride,
      includeInnerDialogue: hp.includeInnerDialogue,
    });
    recordNodeCompleted(nodesMap, nodeStates, hp.nodeId, 'conversation_history', historyResult, t0, false, eventHandler);
  }

  let bridgeOut: Record<string, any> | null = null;
  const bridgeSrc = capabilities.contextSources.find(s => s.nodeType === 'environment_bridge_input');
  if (bridgeSrc) {
    const t0 = emitNodeStart(eventHandler, bridgeSrc.nodeId, 'environment_bridge_input');
    bridgeOut = await environmentBridgeInputNode.execute(
      { ...(sessionId ? { sessionId } : {}), ...(context.environmentObservation ? { observation: context.environmentObservation } : {}) },
      stepCtx,
      bridgeSrc.properties,
    );
    if (!sessionId && typeof bridgeOut?.observation?.sessionId === 'string') {
      sessionId = bridgeOut.observation.sessionId;
    }
    recordNodeCompleted(nodesMap, nodeStates, bridgeSrc.nodeId, 'environment_bridge_input', bridgeOut, t0, false, eventHandler);
  }

  const statusSrc = capabilities.contextSources.find(s => s.nodeType === 'robot_status');
  if (statusSrc) {
    const t0 = emitNodeStart(eventHandler, statusSrc.nodeId, 'robot_status');
    const out = await robotStatusNode.execute({}, stepCtx, statusSrc.properties);
    recordNodeCompleted(nodesMap, nodeStates, statusSrc.nodeId, 'robot_status', out, t0, false, eventHandler);
  }

  let personaData: unknown;
  let personaText = '';
  const personaSrc = capabilities.contextSources.find(s => s.nodeType === 'persona_loader');
  if (personaSrc) {
    const t0 = emitNodeStart(eventHandler, personaSrc.nodeId, 'persona_loader');
    const out = await PersonaLoaderNode.execute({}, stepCtx, { formatContext: true, ...personaSrc.properties });
    personaData = out.persona;
    personaText = typeof out.formatted === 'string' ? out.formatted.trim() : '';
    recordNodeCompleted(nodesMap, nodeStates, personaSrc.nodeId, 'persona_loader', out, t0, false, eventHandler);
  }

  const modelNode = graph.nodes.find(n => n.id === capabilities.model.nodeId);
  const modelSysPrompt = typeof modelNode?.data.properties?.systemPrompt === 'string'
    ? modelNode.data.properties.systemPrompt.trim()
    : '';
  let messages: ProviderMessage[];
  let modelRole = capabilities.model.role || 'persona';
  let enableThinking = capabilities.model.enableThinkingDefault;
  let reasoningEffort: string | undefined;
  let supportsImages = false;
  const embodiedObservation = (bridgeOut?.observation ?? context.environmentObservation ?? null) as Record<string, unknown> | null;
  let embodiedFrames: unknown[] = [];

  if (isEmbodied) {
    const ctxInitNode = findGraphNode(graph, 'environment_context_builder');
    const t0 = ctxInitNode ? emitNodeStart(eventHandler, ctxInitNode.id, 'environment_context_builder') : Date.now();
    const initOut = await executeToolLoopContextInit(
      {
        origin,
        instruction: userMessage,
        observation: embodiedObservation,
        conversationHistory: historyResult?.messages ?? historyResult?.history ?? context.conversationHistory ?? [],
        persona: personaData,
        personaText,
        batteryVoltage: bridgeOut?.batteryVoltage,
        bodyState: bridgeOut?.bodyState,
        event: eventReqOut?.bodyEvent ?? (origin === 'body_event' ? bridgeOut?.bodyEvent ?? null : null),
        autonomyTasks: eventReqOut?.autonomyTasks ?? context.autonomyTasks ?? [],
        activeDesires: eventReqOut?.activeDesires ?? context.activeDesires ?? [],
        activationState: eventReqOut?.activationState ?? context.activationState ?? null,
        memories: eventReqOut?.memories ?? context.memories ?? [],
        plannerDecision: eventReqOut?.plannerDecision ?? null,
      },
      stepCtx,
      { ...(ctxInitNode?.data.properties ?? {}), ...(modelSysPrompt ? { systemPrompt: modelSysPrompt } : {}) },
    );
    messages = Array.isArray(initOut.loopMessages) ? initOut.loopMessages : [];
    modelRole = origin === 'autonomy' ? 'autonomy' : (capabilities.model.role || initOut.modelRole || 'persona');
    enableThinking = typeof initOut.enableThinking === 'boolean'
      ? initOut.enableThinking
      : capabilities.model.enableThinkingDefault;
    reasoningEffort = enableThinking && typeof initOut.reasoningEffort === 'string' && initOut.reasoningEffort.trim()
      ? initOut.reasoningEffort.trim()
      : undefined;
    supportsImages = initOut.supportsImages === true;
    embodiedFrames = Array.isArray(initOut.frames) ? initOut.frames : [];
    if (ctxInitNode) {
      recordNodeCompleted(nodesMap, nodeStates, ctxInitNode.id, 'environment_context_builder', {
        ...initOut,
        tools: [...capabilities.tools],
      }, t0, false, eventHandler);
    }
  } else {
    const systemParts = [modelSysPrompt, typeof context.systemPrompt === 'string' ? context.systemPrompt.trim() : '', personaText].filter(Boolean);
    messages = systemParts.length > 0 ? [{ role: 'system', content: systemParts.join('\n\n') }] : [];
    const rawHistory = Array.isArray(historyResult?.messages)
      ? historyResult.messages
      : Array.isArray(context.conversationHistory) ? context.conversationHistory : [];
    const dedupedHistory = rawHistory.filter((entry: any, idx: number) => {
      if (!entry || typeof entry.content !== 'string' || !entry.content.trim()) return false;
      if (idx === rawHistory.length - 1 && entry.role === 'user' && userMessage.trim() && entry.content.trim() === userMessage.trim()) return false;
      return entry.role === 'system' || entry.role === 'user' || entry.role === 'assistant';
    });
    for (const entry of dedupedHistory) messages.push({ role: entry.role, content: entry.content });
    if (userMessage.trim()) messages.push({ role: 'user', content: userMessage });
  }

  return {
    phase: 'model_turn',
    isEmbodied,
    origin,
    userMessage,
    ...(userMessageEntry ? { userMessageEntry } : {}),
    sessionId,
    modelRole,
    enableThinking,
    ...(reasoningEffort ? { reasoningEffort } : {}),
    supportsImages,
    messages,
    tools: [...capabilities.tools],
    stepCount: 0,
    lastProcessedSeq: collector.getConsumedSeq(),
    spokenMidLoop: false,
    embodiedLoopState: null,
    embodiedDispatchState: null,
    embodiedObservation,
    embodiedBridgeRecord: null,
    embodiedTerminalFeedback: null,
    embodiedTaskDecision: null,
    embodiedVisualObservation: null,
    embodiedFrames,
    embodiedResponseMetadata,
    startedAt,
    nodeStates,
  };
}
