/**
 * Tool-call dispatch and durable receipt settlement helpers for `runReasoningTurn()`.
 */

import { CANONICAL_EMBODIED_TOOL_NAMES } from '../graph/cognitive-graph-contract.js';
import type { SvelteFlowGraph } from '../graph/cognitive-graph-schema.js';
import type { ExecutionEvent } from '../durable-execution/types.js';
import type { ExecutionEventHandler, NodeExecutionState } from '../graph/graph-executor.js';
import { embodiedToolDispatchNode } from '../nodes/environment/embodied-tool-dispatch.node.js';
import { embodiedToolWaitNode } from '../nodes/environment/embodied-tool-wait.node.js';
import type { ProviderToolCall } from '../providers/types.js';
import type { ResolvedAgentCapabilities } from './resolve-agent-capabilities.js';
import { deliverMidLoopOutputs } from './reasoning-turn-delivery.js';
import { emitNodeStart, recordNodeCompleted } from './reasoning-turn-init.js';
import type {
  PendingCustomToolCall,
  ReasoningToolExecutor,
  ReasoningTurnSnapshot,
} from './reasoning-turn-types.js';
import { isStepWaitSignal, type StepExecutionCollector } from './step-execution-adapter.js';

const CANONICAL_EMBODIED_TOOL_SET = new Set<string>(CANONICAL_EMBODIED_TOOL_NAMES);

function parseToolArgs(raw: string | Record<string, unknown> | undefined): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function hasStagedAsyncEmbodiedItems(pendingItems: unknown): boolean {
  if (!Array.isArray(pendingItems)) return false;
  return pendingItems.some((item: any) => {
    if (!item || typeof item !== 'object') return false;
    if (item.kind === 'environment_action' && item.actionId) return true;
    if (item.kind === 'capture_photo' && (item.actionId || (Array.isArray(item.extraEffectIds) && item.extraEffectIds.length > 0))) return true;
    if ((item.kind === 'visual_read' || item.kind === 'memory_search') && item.effectId) return true;
    if (item.kind === 'terminal' && Array.isArray(item.extraEffectIds) && item.extraEffectIds.length > 0) return true;
    return false;
  });
}

function findToolCapabilityNodeId(graph: SvelteFlowGraph, toolName: string): string | undefined {
  const match = graph.nodes.find(n => {
    const raw = (n.data as Record<string, unknown>).toolName
      ?? n.data.properties?.toolName
      ?? (n.data.properties?.toolDefinition as { function?: { name?: string } } | undefined)?.function?.name;
    return typeof raw === 'string' && raw.trim() === toolName;
  });
  return match?.id;
}

function matchReceiptEvent(call: PendingCustomToolCall, events: readonly ExecutionEvent[]): ExecutionEvent | undefined {
  for (const ev of events) {
    if (ev.kind === 'user_cancelled') continue;
    if (call.actionId && ev.actionId === call.actionId && ['observation_received', 'physical_result', 'work_result', 'tool_result'].includes(ev.kind)) {
      return ev;
    }
    if (call.effectId && ev.kind === 'work_result' && (ev.payload as Record<string, unknown> | null)?.effectId === call.effectId) {
      return ev;
    }
  }
  return undefined;
}

function applyEmbodiedWaitOutput(snapshot: ReasoningTurnSnapshot, waitOut: Record<string, any>): void {
  if (Array.isArray(waitOut.messages)) snapshot.messages = waitOut.messages;
  snapshot.embodiedLoopState = waitOut.loopState ?? null;
  snapshot.embodiedDispatchState = null;
  snapshot.awaitingTtsResult = null;
  if (typeof waitOut.enableThinking === 'boolean') snapshot.enableThinking = waitOut.enableThinking;
  if ('reasoningEffort' in waitOut) {
    snapshot.reasoningEffort = typeof waitOut.reasoningEffort === 'string' && waitOut.reasoningEffort.trim()
      ? waitOut.reasoningEffort.trim()
      : undefined;
  }
  if (waitOut.observation) snapshot.embodiedObservation = waitOut.observation;
  if (waitOut.bridgeRecord) snapshot.embodiedBridgeRecord = waitOut.bridgeRecord;
  if (waitOut.terminalFeedback) snapshot.embodiedTerminalFeedback = waitOut.terminalFeedback;
  if (waitOut.taskDecision) snapshot.embodiedTaskDecision = waitOut.taskDecision;
  if (waitOut.visualObservation) snapshot.embodiedVisualObservation = waitOut.visualObservation;
}

export type ToolStepDisposition =
  | { action: 'wait'; reason: string; needsCommit: boolean }
  | { action: 'continue_model'; needsCommit: boolean }
  | { action: 'deliver' };

export async function settlePendingReceipts(params: {
  graph: SvelteFlowGraph;
  capabilities: ResolvedAgentCapabilities;
  context: Record<string, any>;
  snapshot: ReasoningTurnSnapshot;
  waitCollector: StepExecutionCollector;
  nodesMap: Map<string, NodeExecutionState>;
  maxIterations: number;
  eventHandler?: ExecutionEventHandler;
  signal?: AbortSignal;
}): Promise<ToolStepDisposition> {
  const { graph, capabilities, context, snapshot, waitCollector, nodesMap, maxIterations, eventHandler, signal } = params;

  if (snapshot.pendingCustomCalls && snapshot.pendingCustomCalls.length > 0) {
    const pendingEvents = waitCollector.pendingEvents();
    const allEvents = waitCollector.events();
    const cancelled = pendingEvents.some(ev => ev.kind === 'user_cancelled');
    const matched: Array<{ call: PendingCustomToolCall; event?: ExecutionEvent }> = [];

    for (const call of snapshot.pendingCustomCalls) {
      const ev = matchReceiptEvent(call, pendingEvents) ?? matchReceiptEvent(call, allEvents);
      if (!ev && !cancelled) {
        return { action: 'wait', reason: snapshot.awaitingWaitReason || 'tool_receipt', needsCommit: false };
      }
      matched.push({ call, event: ev });
    }

    const steeringEvents = pendingEvents.filter(ev => ev.kind === 'user_steering');
    const consumedEvents = [
      ...matched.map(m => m.event).filter((e): e is ExecutionEvent => Boolean(e)),
      ...steeringEvents,
      ...pendingEvents.filter(ev => ev.kind === 'user_cancelled'),
    ];
    waitCollector.markConsumedThrough(consumedEvents);

    for (const { call, event } of matched) {
      const payload = event ? event.payload : { status: 'cancelled' };
      snapshot.messages.push({
        role: 'tool',
        tool_call_id: call.toolCallId,
        name: call.toolName,
        content: JSON.stringify(payload),
      });
      eventHandler?.({
        type: 'node_tool_result',
        nodeId: findToolCapabilityNodeId(graph, call.toolName) ?? capabilities.model.nodeId,
        data: { toolName: call.toolName, toolCallId: call.toolCallId, result: payload },
        timestamp: Date.now(),
      });
    }
    for (const steer of steeringEvents) {
      const p = steer.payload as Record<string, unknown> | null;
      const text = typeof p?.userMessage === 'string' ? p.userMessage.trim() : typeof p?.text === 'string' ? p.text.trim() : '';
      if (text) snapshot.messages.push({ role: 'user', content: text });
    }

    snapshot.pendingCustomCalls = undefined;
    snapshot.awaitingWaitReason = undefined;
    snapshot.lastProcessedSeq = waitCollector.getConsumedSeq();
    if (cancelled) {
      snapshot.phase = 'deliver';
      return { action: 'deliver' };
    }
    snapshot.phase = 'model_turn';
    return { action: 'continue_model', needsCommit: true };
  }

  if (snapshot.embodiedDispatchState) {
    const waitNodeId = graph.nodes.find(n => n.data.nodeType === 'embodied_tool_wait')?.id ?? 'tool-wait';
    const t0 = emitNodeStart(eventHandler, waitNodeId, 'embodied_tool_wait');
    try {
      const waitOut = await embodiedToolWaitNode.execute(
        { dispatchState: snapshot.embodiedDispatchState, ...(snapshot.awaitingTtsResult ?? {}) },
        { ...context, graphExecution: waitCollector.execution, abortSignal: signal },
        {},
      );
      applyEmbodiedWaitOutput(snapshot, waitOut);
      snapshot.lastProcessedSeq = waitCollector.getConsumedSeq();
      recordNodeCompleted(nodesMap, snapshot.nodeStates, waitNodeId, 'embodied_tool_wait', waitOut, t0, false, eventHandler);

      if (waitOut.done || !waitOut.hasMoreSteps || snapshot.stepCount >= maxIterations) {
        snapshot.lastReplyText = typeof waitOut.finalReply === 'string' && waitOut.finalReply
          ? waitOut.finalReply
          : (snapshot.lastReplyText ?? '');
        snapshot.phase = 'deliver';
        return { action: 'deliver' };
      }
      snapshot.phase = 'model_turn';
      return { action: 'continue_model', needsCommit: true };
    } catch (err) {
      if (isStepWaitSignal(err)) {
        return { action: 'wait', reason: err.reason, needsCommit: false };
      }
      throw err;
    }
  }

  snapshot.phase = 'deliver';
  return { action: 'deliver' };
}

export async function dispatchModelToolCalls(params: {
  graph: SvelteFlowGraph;
  capabilities: ResolvedAgentCapabilities;
  context: Record<string, any>;
  snapshot: ReasoningTurnSnapshot;
  stepCollector: StepExecutionCollector;
  nodesMap: Map<string, NodeExecutionState>;
  toolCalls: ProviderToolCall[];
  strippedText: string;
  thinkingText: string;
  finishReason?: string;
  timings?: unknown;
  maxIterations: number;
  eventHandler?: ExecutionEventHandler;
  signal?: AbortSignal;
}): Promise<ToolStepDisposition> {
  const {
    graph, capabilities, context, snapshot, stepCollector, nodesMap,
    toolCalls, strippedText, thinkingText, finishReason, timings, maxIterations, eventHandler, signal,
  } = params;
  const modelNodeId = capabilities.model.nodeId;

  for (const tc of toolCalls) {
    const capNodeId = findToolCapabilityNodeId(graph, tc.function.name);
    eventHandler?.({
      type: 'node_tool_call',
      nodeId: capNodeId ?? modelNodeId,
      data: { toolName: tc.function.name, toolCallId: tc.id, arguments: tc.function.arguments },
      timestamp: Date.now(),
    });
    if (capNodeId) {
      const tTool = emitNodeStart(eventHandler, capNodeId, 'tool_capability');
      recordNodeCompleted(nodesMap, snapshot.nodeStates, capNodeId, 'tool_capability', {
        toolName: tc.function.name,
        toolCallId: tc.id,
      }, tTool, false, eventHandler);
    }
  }

  const toolExecutor = typeof context.toolExecutor === 'function'
    ? (context.toolExecutor as ReasoningToolExecutor)
    : undefined;
  const useCustomToolPath = Boolean(toolExecutor) || toolCalls.some(tc => !CANONICAL_EMBODIED_TOOL_SET.has(tc.function.name));

  if (useCustomToolPath) {
    snapshot.messages.push({
      role: 'assistant',
      content: strippedText || null,
      ...(thinkingText ? { reasoning_content: thinkingText } : {}),
      tool_calls: toolCalls,
    });
    const pendingCustomCalls: PendingCustomToolCall[] = [];
    let finishedByTool = false;

    for (const tc of toolCalls) {
      const args = parseToolArgs(tc.function.arguments);
      if (!toolExecutor) {
        const errRes = { status: 'unknown_tool', error: `No executor registered for tool "${tc.function.name}"` };
        snapshot.messages.push({ role: 'tool', tool_call_id: tc.id, name: tc.function.name, content: JSON.stringify(errRes) });
        continue;
      }
      const execRes = await toolExecutor({ id: tc.id, name: tc.function.name, args, execution: stepCollector.execution, signal, context });
      if (execRes.awaitReceipt) {
        pendingCustomCalls.push({
          toolCallId: tc.id,
          toolName: tc.function.name,
          args,
          actionId: execRes.awaitReceipt.actionId,
          effectId: execRes.awaitReceipt.effectId,
          reason: execRes.awaitReceipt.reason,
        });
      } else {
        snapshot.messages.push({
          role: 'tool',
          tool_call_id: tc.id,
          name: tc.function.name,
          content: JSON.stringify(execRes.result ?? { status: 'ok' }),
        });
        eventHandler?.({
          type: 'node_tool_result',
          nodeId: findToolCapabilityNodeId(graph, tc.function.name) ?? modelNodeId,
          data: { toolName: tc.function.name, toolCallId: tc.id, result: execRes.result ?? { status: 'ok' } },
          timestamp: Date.now(),
        });
      }
      if (execRes.done) {
        finishedByTool = true;
        snapshot.lastReplyText = execRes.finalReply ?? strippedText;
      }
    }

    if (pendingCustomCalls.length > 0) {
      const reason = pendingCustomCalls[0]!.reason || 'tool_receipt';
      snapshot.pendingCustomCalls = pendingCustomCalls;
      snapshot.awaitingWaitReason = reason;
      snapshot.phase = 'await_receipts';
      return { action: 'wait', reason, needsCommit: true };
    }
    if (finishedByTool || snapshot.stepCount >= maxIterations) {
      snapshot.phase = 'deliver';
      return { action: 'deliver' };
    }
    return { action: 'continue_model', needsCommit: true };
  }

  // Canonical embodied tool dispatch + mid-loop TTS/inner delivery
  const dispatchNodeId = graph.nodes.find(n => n.data.nodeType === 'embodied_tool_dispatch')?.id ?? 'tool-dispatch';
  const tDisp = emitNodeStart(eventHandler, dispatchNodeId, 'embodied_tool_dispatch');
  const dispatchOut = await embodiedToolDispatchNode.execute(
    {
      response: strippedText,
      thinking: thinkingText,
      toolCalls,
      finishReason,
      timings,
      initialMessages: snapshot.messages,
      supportsImages: snapshot.supportsImages,
      modelRole: snapshot.modelRole,
      enableThinking: snapshot.enableThinking,
      ...(snapshot.reasoningEffort ? { reasoningEffort: snapshot.reasoningEffort } : {}),
      loopState: snapshot.embodiedLoopState,
      observation: snapshot.embodiedObservation,
      sessionId: snapshot.sessionId,
      instruction: snapshot.userMessage,
      origin: snapshot.origin,
      responseMetadata: snapshot.embodiedResponseMetadata,
      userMessageEntry: snapshot.userMessageEntry,
    },
    { ...context, graphExecution: stepCollector.execution, abortSignal: signal },
    {},
  );
  recordNodeCompleted(nodesMap, snapshot.nodeStates, dispatchNodeId, 'embodied_tool_dispatch', dispatchOut, tDisp, false, eventHandler);

  const midLoop = await deliverMidLoopOutputs({
    graph,
    capabilities,
    context,
    collector: stepCollector,
    snapshot,
    dispatchOut,
    nodesMap,
    eventHandler,
    signal,
  });
  if (midLoop.spokeOutward) snapshot.spokenMidLoop = true;

  const dispatchState = dispatchOut.dispatchState as Record<string, unknown>;
  const awaitingTtsResult = { ttsQueued: midLoop.ttsQueued, ttsItemId: midLoop.ttsItemId, ttsDelivery: midLoop.ttsDelivery };
  if (hasStagedAsyncEmbodiedItems(dispatchState?.pendingItems)) {
    snapshot.embodiedDispatchState = dispatchState;
    snapshot.awaitingTtsResult = awaitingTtsResult;
    snapshot.awaitingWaitReason = 'embodied_tool_result';
    snapshot.phase = 'await_receipts';
    return { action: 'wait', reason: 'embodied_tool_result', needsCommit: true };
  }

  const waitNodeId = graph.nodes.find(n => n.data.nodeType === 'embodied_tool_wait')?.id ?? 'tool-wait';
  const tWait = emitNodeStart(eventHandler, waitNodeId, 'embodied_tool_wait');
  try {
    const waitOut = await embodiedToolWaitNode.execute(
      { dispatchState, ...awaitingTtsResult },
      { ...context, graphExecution: stepCollector.execution, abortSignal: signal },
      {},
    );
    applyEmbodiedWaitOutput(snapshot, waitOut);
    snapshot.lastProcessedSeq = stepCollector.getConsumedSeq();
    recordNodeCompleted(nodesMap, snapshot.nodeStates, waitNodeId, 'embodied_tool_wait', waitOut, tWait, false, eventHandler);

    if (waitOut.done || !waitOut.hasMoreSteps || snapshot.stepCount >= maxIterations) {
      snapshot.lastReplyText = typeof waitOut.finalReply === 'string' && waitOut.finalReply ? waitOut.finalReply : strippedText;
      snapshot.phase = 'deliver';
      return { action: 'deliver' };
    }
    return { action: 'continue_model', needsCommit: true };
  } catch (err) {
    if (isStepWaitSignal(err)) {
      snapshot.embodiedDispatchState = dispatchState;
      snapshot.awaitingTtsResult = awaitingTtsResult;
      snapshot.awaitingWaitReason = err.reason;
      snapshot.phase = 'await_receipts';
      return { action: 'wait', reason: err.reason, needsCommit: true };
    }
    throw err;
  }
}
