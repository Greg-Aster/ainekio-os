/**
 * Graph Executor — Single-Node Execution, Skipping, and Inline Leaf Child Runner
 */

import type { SvelteFlowGraph, SvelteFlowNode } from './cognitive-graph-schema.js';
import { createLogger } from '../system/logger.js';
import { eventBus, EventTypes, generateRequestId } from '../infrastructure/event-bus/index.js';
import { getNode, getNodeExecutor, materializeNodeProperties } from '../nodes/index.js';
import { writeGraphTrace } from '../reasoning-loop/graph-trace-writer.js';
import { NodeInputValidationError } from '../nodes/types.js';
import { isGraphInterrupt } from '@langchain/langgraph';
import { contentHash } from '../durable-execution/store.js';
import {
  executionAbortError,
  executionDefinition,
  type DurableGraphOptions,
  type GraphNodeExecution,
} from '../durable-execution/graph-contract.js';
import type { DispatchIntent } from '../durable-execution/types.js';
import {
  formatThrownError,
  normalizeThrownError,
  type CachedGraphTopology,
  type ExecutionEvent,
  type ExecutionEventHandler,
  type GraphExecutionState,
  type GraphInvocationContext,
  type NodeExecutionState,
} from './graph-executor-types.js';
import { getNodeReadiness, isEdgeActive } from './graph-executor-topology.js';

const log = createLogger('graph-pipeline');

/**
 * Execute a single node
 */
export async function executeNode(
  nodeId: string,
  graph: SvelteFlowGraph,
  executionState: Map<string, NodeExecutionState>,
  inputs: Record<string, any>,
  contextData: Record<string, any>,
  eventHandler?: ExecutionEventHandler,
  topology?: CachedGraphTopology,
  nodesById?: Map<string, SvelteFlowNode>,
): Promise<void> {
  const node = nodesById?.get(nodeId) ?? graph.nodes.find(n => n.id === nodeId);
  if (!node) {
    throw new Error(`Node ${nodeId} not found in graph`);
  }

  const nodeType = node.data.nodeType;
  const nodeDefinition = {
    type: node.data.schema?.type || node.data.nodeType,
    isOutputNode: node.data.schema?.isOutputNode || false,
    ...node.data.schema,
  };

  const state: NodeExecutionState = {
    nodeId,
    status: 'running',
    startTime: Date.now(),
    definition: nodeDefinition,
  };

  executionState.set(nodeId, state);

  const iteration = typeof contextData._graphExecutorIteration === 'number' ? contextData._graphExecutorIteration : 1;

  if (eventHandler) {
    eventHandler({
      type: 'node_start',
      nodeId,
      data: { nodeType, iteration },
      timestamp: Date.now(),
    });
  }

  try {
    // Build graphNode view using precomputed static topology descriptors when available.
    const staticMeta = topology?.staticNodeMetaById.get(nodeId);
    const graphNode = staticMeta ? {
      graphName: graph.name,
      graphDescription: graph.description,
      id: staticMeta.id,
      type: staticMeta.type,
      label: node.data.label,
      name: staticMeta.name,
      description: staticMeta.description,
      inputs: staticMeta.inputs.map(desc => {
        const recorded = executionState.get(desc.sourceId);
        return {
          edgeId: desc.edgeId, input: desc.input, output: desc.output,
          source: { id: desc.sourceId, type: desc.sourceNodeType, label: nodesById?.get(desc.sourceId)?.data.label, name: desc.sourceName, description: desc.sourceDescription },
          outputDescription: desc.outputDescription,
          active: isEdgeActive(desc.edge, executionState), kind: desc.kind,
          status: recorded?.status ?? 'pending',
          startedAt: recorded?.startTime, endedAt: recorded?.endTime,
          durationMs: recorded?.endTime !== undefined && recorded.startTime !== undefined ? recorded.endTime - recorded.startTime : undefined,
          skipReason: recorded?.skipReason, error: recorded?.error?.message,
        };
      }),
    } : {
      graphName: graph.name,
      graphDescription: graph.description,
      id: node.id, type: nodeType, label: node.data.label,
      name: getNode(nodeType)?.name, description: getNode(nodeType)?.description,
      inputs: [],
    };
    const outputs = await executeNodeByType(node, inputs, { ...contextData, graphNode });

    const outputSummary = typeof outputs === 'object' ? `{${Object.keys(outputs).join(',')}}` : outputs;
    const duration = Date.now() - state.startTime!;
    log.debug(`   Node ${nodeId} (${nodeType}) DONE (${duration}ms)`);
    log.debug(`     Outputs: ${outputSummary}`);

    state.inputs = inputs;
    state.outputs = outputs;
    state.status = 'completed';
    state.endTime = Date.now();

    if (eventHandler) {
      eventHandler({
        type: 'node_complete',
        nodeId,
        data: { outputs, durationMs: duration, iteration },
        timestamp: Date.now(),
      });

      const thinking = outputs?.thinking || outputs?.response?.thinking;
      if (thinking && typeof thinking === 'string' && thinking.length > 0) {
        eventHandler({
          type: 'node_reasoning',
          nodeId,
          data: {
            nodeType,
            thinking,
            thinkingLength: thinking.length,
          },
          timestamp: Date.now(),
        });
      }
    }
  } catch (error) {
    if (isGraphInterrupt(error)) throw error;
    const normalizedError = normalizeThrownError(error);
    state.status = 'failed';
    state.error = normalizedError;
    state.endTime = Date.now();

    if (eventHandler) {
      eventHandler({
        type: 'node_error',
        nodeId,
        data: {
          error: formatThrownError(error),
          durationMs: state.endTime - state.startTime!,
          ...(error instanceof NodeInputValidationError ? { validationInput: error.input } : {}),
          ...(normalizedError.name === 'AbortError' ? { interrupted: true } : {}),
        },
        timestamp: Date.now(),
      });
    }

    throw normalizedError;
  }
}

export function skipNode(
  node: SvelteFlowNode,
  executionState: Map<string, NodeExecutionState>,
  inputs: Record<string, any>,
  reason: string,
  eventHandler?: ExecutionEventHandler,
): void {
  const now = Date.now();
  executionState.set(node.id, {
    nodeId: node.id,
    status: 'skipped',
    startTime: now,
    endTime: now,
    inputs,
    skipReason: reason,
    definition: {
      type: node.data.schema?.type || node.data.nodeType,
      isOutputNode: node.data.schema?.isOutputNode || false,
      ...node.data.schema,
    },
  });
  log.debug(`   Node ${node.id} (${node.data.nodeType}) SKIPPED: ${reason}`);
  eventHandler?.({
    type: 'node_skip',
    nodeId: node.id,
    data: { nodeType: node.data.nodeType, reason },
    timestamp: now,
  });
}

/**
 * Execute a node based on its type
 * This integrates with the actual cognitive system
 */
export async function executeNodeByType(
  node: SvelteFlowNode,
  inputs: Record<string, any>,
  context: Record<string, any>,
): Promise<Record<string, any>> {
  let nodeType = node.data.nodeType;
  if (nodeType.includes('/')) {
    nodeType = nodeType.split('/').pop()!;
  }

  const forceServerExecution = context.environment === 'server';
  const isBrowser = typeof window !== 'undefined' && !forceServerExecution;

  if (isBrowser) {
    log.debug(`     Browser mode: Using mock executor for ${nodeType}`);
    return {
      mockOutput: `Mock output from ${nodeType}`,
      nodeType,
      executed: true,
      timestamp: new Date().toISOString(),
    };
  }

  log.debug(`     Server mode: Using real executor for ${nodeType}`);
  const executor = getNodeExecutor(nodeType);
  const nodeDefinition = getNode(nodeType);
  const effectiveProperties = nodeDefinition
    ? materializeNodeProperties(nodeDefinition, node.data.properties)
    : (node.data.properties || {});

  if (executor) {
    const startTime = Date.now();
    if (process.env.DEBUG_GRAPH) console.log(`[EXEC_START] Node ${node.id} (${nodeType}) starting`);

    const signal = context.abortSignal ?? new AbortController().signal;
    const execution = context.graphExecution as GraphNodeExecution | undefined;
    const scopedContext = {
      ...context,
      abortSignal: signal,
      ...(execution ? {
        graphExecution: {
          ...execution,
          dispatch: (...args: Parameters<GraphNodeExecution['dispatch']>) => { signal.throwIfAborted(); return execution.dispatch(...args); },
          recordTask: (...args: Parameters<GraphNodeExecution['recordTask']>) => { signal.throwIfAborted(); return execution.recordTask(...args); },
          recordFrames: (...args: Parameters<GraphNodeExecution['recordFrames']>) => { signal.throwIfAborted(); return execution.recordFrames(...args); },
          waitForEvent: (reason?: string) => { signal.throwIfAborted(); return execution.waitForEvent(reason); },
          callGraph: (graph: SvelteFlowGraph, childContext: Record<string, any>) => {
            signal.throwIfAborted();
            return execution.callGraph(graph, { ...childContext, abortSignal: signal });
          },
        },
      } : {}),
    };

    signal.throwIfAborted();
    let onAbort: () => void = () => {};
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason ?? new DOMException('Node execution cancelled', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    cancelled.catch(() => {});
    let result: unknown;
    try {
      signal.throwIfAborted();
      result = await Promise.race([executor(inputs, scopedContext, effectiveProperties), cancelled]);
      signal.throwIfAborted();
    } finally {
      signal.removeEventListener('abort', onAbort);
    }

    const duration = Date.now() - startTime;
    if (process.env.DEBUG_GRAPH) console.log(`[EXEC_END] Node ${node.id} (${nodeType}) completed in ${duration}ms`);

    return result as Record<string, any>;
  }

  throw new Error(`No executor registered for node type ${nodeType}`);
}

/**
 * Execute a proven zero-wait deterministic leaf child graph inline under the
 * parent node's single atomic checkpoint transaction, avoiding redundant per-node
 * SQLite checkpoints and macrotask yields while preserving pinGraph, dispatches,
 * occurrenceId idempotency, and event/trace reporting.
 */
export async function executeInlineLeafChildGraph(params: {
  childGraph: SvelteFlowGraph;
  childTopology: CachedGraphTopology;
  childContext: Record<string, any>;
  childInvocationId: string;
  parentInvocation: GraphInvocationContext;
  durable: DurableGraphOptions;
  parentExecution: GraphNodeExecution;
  dispatches: DispatchIntent[];
  signal?: AbortSignal;
  eventHandler?: ExecutionEventHandler;
}): Promise<GraphExecutionState> {
  const { childGraph, childTopology, childContext, childInvocationId, parentInvocation, durable, parentExecution, dispatches, eventHandler } = params;
  if (parentInvocation.callStack.has(childTopology.topologyHash)) {
    throw new Error(`Recursive workflow_call cycle detected for graph "${childGraph.name}"`);
  }
  durable.store.pinGraph(durable.lease, childInvocationId, executionDefinition(childGraph), childGraph);
  durable.store.assertLease(durable.lease);

  const executionState = new Map<string, NodeExecutionState>();
  const graphState: GraphExecutionState = {
    nodes: executionState,
    startTime: Date.now(),
    status: 'running',
    executionId: durable.lease.executionId,
    executedGraph: childGraph,
  };
  const requestId = childContext.requestId || generateRequestId();
  const { sessionId, userId } = childContext;
  writeGraphTrace({ timestamp: new Date().toISOString(), mode: childGraph.cognitiveMode, graph: childGraph.name, sessionId, requestId, status: 'started' });
  eventBus.emit('graph', EventTypes.GRAPH_EXECUTION_STARTED, {
    graphName: childGraph.name,
    graphVersion: childGraph.version,
    nodeCount: childGraph.nodes.length,
    edgeCount: childGraph.edges.length,
    cognitiveMode: childGraph.cognitiveMode,
  }, { requestId, sessionId, userId });

  const sourceSignal = params.signal;
  let signal = sourceSignal;
  let forwardAbort: (() => void) | undefined;
  try {
    if (sourceSignal) {
      const controller = new AbortController();
      forwardAbort = () => controller.abort(executionAbortError(sourceSignal.reason));
      sourceSignal.addEventListener('abort', forwardAbort, { once: true });
      if (sourceSignal.aborted) forwardAbort();
      signal = controller.signal;
    }
    const nodesById = new Map<string, SvelteFlowNode>(childGraph.nodes.map(n => [n.id, n]));
    let totalExecutions = 0;
    for (const nodeId of childTopology.executionOrder) {
      signal?.throwIfAborted();
      durable.store.assertLease(durable.lease);
      if (durable.store.get(durable.lease.executionId).cancelledAt !== null) throw new DOMException('Graph execution cancelled', 'AbortError');
      const node = nodesById.get(nodeId);
      if (!node) throw new Error(`Node ${nodeId} not found in graph`);
      graphState.currentNodeId = nodeId;
      const readiness = getNodeReadiness(node, childGraph, executionState, childTopology.incomingEdgesByNode);
      if (node.data.muted || !readiness.ready) {
        skipNode(node, executionState, readiness.inputs, node.data.muted ? 'Muted by graph configuration' : readiness.reason || 'Node was not activated', eventHandler);
        continue;
      }
      const childOccurrenceId = `${durable.lease.executionId}:${contentHash([durable.lease.executionId, childInvocationId, nodeId, 1])}`;
      let nodeDispatchCount = 0;
      const childNodeExecution: GraphNodeExecution = {
        ...parentExecution,
        occurrenceId: childOccurrenceId,
        dispatch: intent => {
          const item = { ...intent, effectId: `${childOccurrenceId}:effect:${nodeDispatchCount++}` };
          dispatches.push(item);
          return item;
        },
        waitForEvent: () => { throw new Error(`Inline leaf child node ${nodeId} cannot call waitForEvent`); },
        callGraph: () => { throw new Error(`Inline leaf child node ${nodeId} cannot call nested callGraph`); },
      };
      const nodeContext = {
        ...childContext,
        abortSignal: signal,
        graphExecution: childNodeExecution,
        _graphExecutorIteration: 1,
        emitEvent: eventHandler ? (type: ExecutionEvent['type'], data: any) => eventHandler({ type, data, nodeId, timestamp: Date.now() }) : undefined,
      };
      await executeNode(nodeId, childGraph, executionState, readiness.inputs, nodeContext, eventHandler, childTopology, nodesById);
      totalExecutions += 1;
    }
    graphState.status = 'completed';
    graphState.endTime = Date.now();
    const duration = graphState.endTime - graphState.startTime;
    const skippedNodes = Array.from(executionState.values()).filter(n => n.status === 'skipped').length;
    log.info(`COMPLETE (inline leaf): ${totalExecutions} executions, ${skippedNodes} skipped in ${duration}ms`);
    writeGraphTrace({ timestamp: new Date().toISOString(), mode: childGraph.cognitiveMode, graph: childGraph.name, sessionId, requestId, status: 'completed', durationMs: duration, eventCount: totalExecutions });
    eventBus.emit('graph', EventTypes.GRAPH_EXECUTION_COMPLETED, { graphName: childGraph.name, durationMs: duration, totalExecutions, loopedNodes: 0, skippedNodes }, { requestId, sessionId, userId, durationMs: duration });
    eventHandler?.({ type: 'graph_complete', data: { duration, iterations: totalExecutions, skippedNodes }, timestamp: Date.now() });
    return graphState;
  } catch (error) {
    const normalizedError = normalizeThrownError(error);
    const errorMessage = formatThrownError(error);
    graphState.error = normalizedError;
    graphState.status = 'failed';
    graphState.endTime = Date.now();
    const duration = graphState.endTime - graphState.startTime;
    const interrupted = normalizedError.name === 'AbortError';
    writeGraphTrace({ timestamp: new Date().toISOString(), mode: childGraph.cognitiveMode, graph: childGraph.name, sessionId, requestId, status: 'failed', durationMs: duration, error });
    eventBus.emit('graph', EventTypes.GRAPH_NODE_ERROR, { graphName: childGraph.name, error: errorMessage, durationMs: duration }, { requestId, sessionId, userId, level: interrupted ? 'info' : 'error' });
    eventHandler?.({ type: 'graph_error', data: { error: errorMessage, ...(interrupted ? { interrupted: true } : {}) }, timestamp: Date.now() });
    return graphState;
  } finally {
    if (forwardAbort) sourceSignal?.removeEventListener('abort', forwardAbort);
  }
}
