/**
 * Direct TypeScript durable reasoning & tool-calling state machine over
 * `ExecutionStore.commitStep()` for `executionMode: 'capability-loop'` graphs.
 *
 * Zero LangGraph `Pregel`, zero `ExecutionCheckpointer`, zero `__pregel_scratchpad`.
 */

import type { SvelteFlowGraph } from '../graph/cognitive-graph-schema.js';
import { withDurableExecutionSession } from '../durable-execution/runtime.js';
import type { ExecutionStore } from '../durable-execution/store.js';
import {
  ExecutionDeliveryError,
  type ExecutionLease,
  type StepCursorPhase,
} from '../durable-execution/types.js';
import type { ExecutionEventHandler, GraphExecutionState, NodeExecutionState } from '../graph/graph-executor.js';
import type { GraphRunParams } from '../graph/graph-runtime.js';
import { eventBus, EventTypes, generateRequestId } from '../infrastructure/event-bus/index.js';
import { callLLM, type ModelRole, type RouterCallOptions, type RouterResponse } from '../models/model-router.js';
import { parseThinkingBlocks } from '../nodes/output/thinking-stripper.node.js';
import type { ProviderToolCall } from '../providers/types.js';
import { writeGraphTrace } from './graph-trace-writer.js';
import { resolveAgentCapabilities, type ResolvedAgentCapabilities } from './resolve-agent-capabilities.js';
import { deliverFinalOutputs } from './reasoning-turn-delivery.js';
import {
  emitNodeStart,
  initializeReasoningTurn,
  recordNodeCompleted,
  restoreNodesMap,
} from './reasoning-turn-init.js';
import { dispatchModelToolCalls, settlePendingReceipts } from './reasoning-turn-tools.js';
import type { ReasoningTurnSnapshot } from './reasoning-turn-types.js';
import {
  createStepCollector,
  type DurableStepHandle,
  type StepExecutionCollector,
} from './step-execution-adapter.js';

interface DurableRuntimeHandle extends DurableStepHandle {
  lease: ExecutionLease;
  relay(): Promise<void>;
}

function normalizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error), { cause: error });
}

function buildWaitingState(
  snapshot: ReasoningTurnSnapshot,
  nodesMap: Map<string, NodeExecutionState>,
  graph: SvelteFlowGraph,
  executionId: string | undefined,
  checkpointId: string | undefined,
  reason: string,
): GraphExecutionState {
  return {
    nodes: nodesMap,
    startTime: snapshot.startedAt,
    status: 'waiting',
    ...(executionId ? { executionId } : {}),
    ...(checkpointId ? { checkpointId } : {}),
    pending: [{ value: { reason } }],
    executedGraph: graph,
  };
}

async function commitAndRelay(
  durable: DurableRuntimeHandle | undefined,
  version: number,
  stepId: string,
  snapshot: ReasoningTurnSnapshot,
  cursorPhase: StepCursorPhase,
  collector: StepExecutionCollector,
): Promise<{ version: number; checkpointId?: string }> {
  if (!durable) return { version };
  const committed = durable.store.commitStep(durable.lease, {
    stepId,
    expectedVersion: version,
    nextState: snapshot,
    cursorPhase,
    executionKind: snapshot.isEmbodied ? 'reasoning_turn' : 'chat_turn',
    steerable: true,
    transition: collector.toTransition(stepId),
  });
  await durable.relay();
  return { version: committed.version, checkpointId: stepId };
}

async function executeReasoningStateMachine(params: {
  graph: SvelteFlowGraph;
  capabilities: ResolvedAgentCapabilities;
  context: Record<string, any>;
  eventHandler?: ExecutionEventHandler;
  signal?: AbortSignal;
  durable?: DurableRuntimeHandle;
}): Promise<GraphExecutionState> {
  const { graph, capabilities, context, eventHandler, signal, durable } = params;
  const startedAt = Date.now();
  const requestId = typeof context.requestId === 'string' && context.requestId ? context.requestId : generateRequestId();
  const sessionId = typeof context.sessionId === 'string' ? context.sessionId : undefined;
  const userId = typeof context.userId === 'string' ? context.userId : undefined;
  const executionId = durable?.executionId;
  const nodesMap = new Map<string, NodeExecutionState>();

  writeGraphTrace({
    timestamp: new Date().toISOString(),
    mode: graph.cognitiveMode,
    graph: graph.name,
    sessionId,
    requestId,
    status: 'started',
  });
  eventBus.emit('graph', EventTypes.GRAPH_EXECUTION_STARTED, {
    graphName: graph.name,
    executionMode: 'capability-loop',
    nodeCount: graph.nodes.length,
  }, { requestId, sessionId, userId });

  try {
    signal?.throwIfAborted();
    const savedStep = durable ? durable.store.readStepState<ReasoningTurnSnapshot>(durable.executionId) : null;
    let version = savedStep?.version ?? (durable ? durable.store.get(durable.executionId).checkpointVersion : 0);
    let lastCheckpointId = savedStep?.stepId;
    let snapshot: ReasoningTurnSnapshot;

    if (savedStep) {
      snapshot = structuredClone(savedStep.state);
      for (const [id, st] of restoreNodesMap(snapshot.nodeStates)) nodesMap.set(id, st);
    } else {
      const initCollector = createStepCollector(durable, 'init', 0, signal);
      snapshot = await initializeReasoningTurn({
        graph,
        capabilities,
        context,
        collector: initCollector,
        nodesMap,
        eventHandler,
        signal,
        startedAt,
      });
      const committed = await commitAndRelay(durable, version, `init:v${version}`, snapshot, 'running', initCollector);
      version = committed.version;
      lastCheckpointId = committed.checkpointId;
    }

    const configuredMax = graph.scheduler?.maxLoopIterations;
    const maxIterations = typeof configuredMax === 'number' && configuredMax > 0 ? configuredMax : 64;
    let carriedCollector: StepExecutionCollector | undefined;

    while (snapshot.phase !== 'completed') {
      signal?.throwIfAborted();

      if (snapshot.phase === 'await_receipts') {
        const waitCollector = createStepCollector(durable, `wait:${snapshot.stepCount}`, snapshot.lastProcessedSeq, signal);
        const disp = await settlePendingReceipts({
          graph,
          capabilities,
          context,
          snapshot,
          waitCollector,
          nodesMap,
          maxIterations,
          eventHandler,
          signal,
        });
        if (disp.action === 'wait') {
          return buildWaitingState(snapshot, nodesMap, graph, executionId, lastCheckpointId, disp.reason);
        }
        if (disp.action === 'deliver') {
          carriedCollector = waitCollector;
        } else if (disp.needsCommit) {
          const committed = await commitAndRelay(durable, version, `receipts:${snapshot.stepCount}:v${version}`, snapshot, 'running', waitCollector);
          version = committed.version;
          lastCheckpointId = committed.checkpointId;
        }
        continue;
      }

      if (snapshot.phase === 'model_turn') {
        snapshot.stepCount += 1;
        const modelNodeId = capabilities.model.nodeId;
        const tModel = emitNodeStart(eventHandler, modelNodeId, 'model_router');
        const invokeModel: (opts: RouterCallOptions) => Promise<RouterResponse> =
          typeof context.callLLM === 'function' ? context.callLLM : callLLM;
        const llmResponse = await invokeModel({
          role: snapshot.modelRole as ModelRole,
          messages: snapshot.messages,
          userId: context.username || context.userId,
          cognitiveMode: context.cognitiveMode,
          options: {
            ...(capabilities.tools.length > 0 ? { tools: [...capabilities.tools] } : {}),
            cachePrompt: capabilities.model.cachePrompt,
            temperature: capabilities.model.temperature,
            ...(capabilities.model.maxTokens > 0 ? { maxTokens: capabilities.model.maxTokens } : {}),
            repeatPenalty: capabilities.model.repeatPenalty,
            enableThinking: snapshot.enableThinking,
            ...(snapshot.enableThinking && snapshot.reasoningEffort ? { reasoningEffort: snapshot.reasoningEffort } : {}),
          },
          onProgress: context.emitProgress,
          signal,
        });
        signal?.throwIfAborted();

        const parsed = parseThinkingBlocks(llmResponse.content || '');
        const thinkingParts = [llmResponse.thinking?.trim(), parsed.thinking?.trim()].filter((v): v is string => Boolean(v));
        const thinkingText = thinkingParts.length > 0 ? [...new Set(thinkingParts)].join('\n\n') : '';
        const strippedText = parsed.stripped;
        const toolCalls: ProviderToolCall[] = Array.isArray(llmResponse.toolCalls) ? llmResponse.toolCalls : [];

        if (thinkingText) {
          eventHandler?.({ type: 'node_reasoning', nodeId: modelNodeId, data: { thinking: thinkingText }, timestamp: Date.now() });
        }
        recordNodeCompleted(nodesMap, snapshot.nodeStates, modelNodeId, 'model_router', {
          response: strippedText,
          thinking: thinkingText || null,
          toolCalls,
          finishReason: llmResponse.finishReason ?? null,
          timings: llmResponse.timings ?? null,
        }, tModel, false, eventHandler);

        if (toolCalls.length === 0) {
          snapshot.messages.push({ role: 'assistant', content: strippedText });
          snapshot.lastReplyText = strippedText;
          snapshot.lastReasoning = thinkingText || snapshot.lastReasoning;
          snapshot.phase = 'deliver';
          continue;
        }

        const stepCollector = createStepCollector(durable, `step:${snapshot.stepCount}`, snapshot.lastProcessedSeq, signal);
        const disp = await dispatchModelToolCalls({
          graph,
          capabilities,
          context,
          snapshot,
          stepCollector,
          nodesMap,
          toolCalls,
          strippedText,
          thinkingText,
          finishReason: llmResponse.finishReason,
          timings: llmResponse.timings,
          maxIterations,
          eventHandler,
          signal,
        });

        if (disp.action === 'wait') {
          if (disp.needsCommit) {
            const committed = await commitAndRelay(durable, version, `step:${snapshot.stepCount}:v${version}`, snapshot, 'waiting_event', stepCollector);
            version = committed.version;
            lastCheckpointId = committed.checkpointId;
          }
          return buildWaitingState(snapshot, nodesMap, graph, executionId, lastCheckpointId, disp.reason);
        }
        if (disp.action === 'deliver') {
          carriedCollector = stepCollector;
        } else if (disp.needsCommit) {
          const committed = await commitAndRelay(durable, version, `step:${snapshot.stepCount}:v${version}`, snapshot, 'running', stepCollector);
          version = committed.version;
          lastCheckpointId = committed.checkpointId;
        }
        continue;
      }

      if (snapshot.phase === 'deliver') {
        const deliverCollector = createStepCollector(durable, `deliver:${snapshot.stepCount}`, snapshot.lastProcessedSeq, signal);
        if (carriedCollector) {
          deliverCollector.mergeFrom(carriedCollector);
          carriedCollector = undefined;
        }
        const { hasAwaitedDeliveryEffects } = await deliverFinalOutputs({
          graph,
          capabilities,
          context,
          collector: deliverCollector,
          snapshot,
          nodesMap,
          eventHandler,
          signal,
        });
        snapshot.phase = 'completed';
        const cursorPhase: StepCursorPhase = hasAwaitedDeliveryEffects ? 'draining' : 'completed';
        const committed = await commitAndRelay(durable, version, `deliver:v${version}`, snapshot, cursorPhase, deliverCollector);
        version = committed.version;
        lastCheckpointId = committed.checkpointId;
      }
    }

    const endTime = Date.now();
    const duration = endTime - startedAt;
    const skippedNodes = [...nodesMap.values()].filter(n => n.status === 'skipped').length;
    writeGraphTrace({
      timestamp: new Date().toISOString(),
      mode: graph.cognitiveMode,
      graph: graph.name,
      sessionId,
      requestId,
      status: 'completed',
      durationMs: duration,
      eventCount: nodesMap.size,
    });
    eventBus.emit('graph', EventTypes.GRAPH_EXECUTION_COMPLETED, {
      graphName: graph.name,
      executionMode: 'capability-loop',
      durationMs: duration,
      totalExecutions: nodesMap.size,
      skippedNodes,
    }, { requestId, sessionId, userId, durationMs: duration });
    eventHandler?.({
      type: 'graph_complete',
      data: { duration, iterations: snapshot.stepCount, skippedNodes },
      timestamp: endTime,
    });

    return {
      nodes: nodesMap,
      startTime: snapshot.startedAt,
      endTime,
      status: 'completed',
      ...(executionId ? { executionId } : {}),
      ...(lastCheckpointId ? { checkpointId: lastCheckpointId } : {}),
      executedGraph: graph,
    };
  } catch (error) {
    if (error instanceof ExecutionDeliveryError) {
      return {
        nodes: nodesMap,
        startTime: startedAt,
        endTime: Date.now(),
        status: 'failed',
        ...(executionId ? { executionId } : {}),
        error,
        executedGraph: graph,
      };
    }
    const normalized = normalizeError(error);
    const endTime = Date.now();
    const duration = endTime - startedAt;
    const interrupted = normalized.name === 'AbortError' || signal?.aborted === true;

    writeGraphTrace({
      timestamp: new Date().toISOString(),
      mode: graph.cognitiveMode,
      graph: graph.name,
      sessionId,
      requestId,
      status: 'failed',
      durationMs: duration,
      error: normalized,
    });
    eventBus.emit('graph', EventTypes.GRAPH_NODE_ERROR, {
      graphName: graph.name,
      error: normalized.message,
      durationMs: duration,
    }, { requestId, sessionId, userId, level: interrupted ? 'info' : 'error' });
    eventHandler?.({
      type: 'graph_error',
      data: { error: normalized.message, ...(interrupted ? { interrupted: true } : {}) },
      timestamp: endTime,
    });

    return {
      nodes: nodesMap,
      startTime: startedAt,
      endTime,
      status: 'failed',
      ...(executionId ? { executionId } : {}),
      error: normalized,
      executedGraph: graph,
    };
  }
}

export async function runReasoningTurn(params: GraphRunParams): Promise<GraphExecutionState> {
  const capabilities = resolveAgentCapabilities(params.graph);

  if (params.durable === false) {
    if (params.executionId || params.resumeEventId) {
      throw new Error('Non-durable graph execution cannot specify executionId or resumeEventId');
    }
    return executeReasoningStateMachine({
      graph: params.graph,
      capabilities,
      context: params.context,
      eventHandler: params.eventHandler,
      signal: params.signal,
    });
  }

  if (params.execution) {
    const store = params.execution.store;
    const lease = params.execution.lease;
    const username = typeof params.context.username === 'string' && params.context.username.trim()
      ? params.context.username.trim()
      : store.get(lease.executionId).username;
    return executeReasoningStateMachine({
      graph: params.graph,
      capabilities,
      context: params.context,
      eventHandler: params.eventHandler,
      signal: params.signal,
      durable: {
        store,
        lease,
        executionId: lease.executionId,
        username,
        relay: params.execution.afterCheckpoint ?? (async () => {}),
      },
    });
  }

  return withDurableExecutionSession(params, {
    onCompleted(store: ExecutionStore, record, rootGraph) {
      const saved = store.readStepState<ReasoningTurnSnapshot>(record.executionId);
      if (!saved) throw new Error('Completed reasoning execution has no step state');
      return {
        nodes: restoreNodesMap(saved.state.nodeStates),
        startTime: saved.state.startedAt,
        status: 'completed',
        executionId: record.executionId,
        checkpointId: saved.stepId,
        executedGraph: rootGraph,
      };
    },
    async run(session) {
      const resolvedCaps = session.invocationGraph === params.graph
        ? capabilities
        : resolveAgentCapabilities(session.invocationGraph);
      return executeReasoningStateMachine({
        graph: session.invocationGraph,
        capabilities: resolvedCaps,
        context: session.context,
        eventHandler: params.eventHandler,
        signal: session.signal,
        durable: {
          store: session.store,
          lease: session.lease,
          executionId: session.record.executionId,
          username: session.record.username,
          relay: session.relay,
        },
      });
    },
  });
}
