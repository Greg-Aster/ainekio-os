/**
 * Graph Execution Engine for Cognitive Node System
 *
 * This module provides the runtime execution logic for cognitive graphs,
 * using native Svelte Flow format (string IDs, edges with handles).
 */

import type { SvelteFlowGraph, SvelteFlowNode } from './cognitive-graph-schema.js';
import { createLogger } from '../system/logger.js';
import { eventBus, EventTypes, generateRequestId } from '../infrastructure/event-bus/index.js';
import { writeGraphTrace } from '../reasoning-loop/graph-trace-writer.js';
import { Command, isGraphInterrupt } from '@langchain/langgraph';
import { ExecutionCheckpointer } from '../durable-execution/checkpointer.js';
import {
  executionAbortError,
  executionDefinition,
  graphContextSnapshot,
  type DurableGraphOptions,
  type GraphNodeExecution,
} from '../durable-execution/graph-contract.js';
import {
  formatThrownError,
  normalizeThrownError,
  getGraphOutput,
  formatExecutionState,
  type CachedGraphTopology,
  type ExecutionEvent,
  type ExecutionEventHandler,
  type ExecutionStatus,
  type GraphExecutionState,
  type GraphInvocationContext,
  type NodeExecutionState,
} from './graph-executor-types.js';
import {
  readOutputPath,
  scheduleLoopIteration,
  scheduleAcceptedOutput,
  getCompiledTopologyCacheStats,
  getValidatedGraphTopology,
} from './graph-executor-topology.js';
import { executeNodeByType } from './graph-executor-node.js';
import {
  Schedule,
  invocationStorage,
  sharedDelegatingCheckpointer,
  buildScheduleGraph,
  type CompiledScheduleProgram,
} from './graph-executor-schedule.js';

export type {
  ExecutionStatus,
  NodeExecutionState,
  GraphExecutionState,
  ExecutionEvent,
  ExecutionEventHandler,
};
export {
  readOutputPath,
  executeNodeByType,
  scheduleLoopIteration,
  scheduleAcceptedOutput,
  getCompiledTopologyCacheStats,
  getGraphOutput,
  formatExecutionState,
};

const log = createLogger('graph-pipeline');

function resolveTopology(graph: SvelteFlowGraph): CachedGraphTopology<CompiledScheduleProgram> {
  return getValidatedGraphTopology<CompiledScheduleProgram>(graph, () => {
    const callbacks = {
      getTopology: resolveTopology,
      executeChildGraph: (
        childGraph: SvelteFlowGraph,
        childContext: Record<string, any>,
        eventHandler?: ExecutionEventHandler,
        signal?: AbortSignal,
        durable?: DurableGraphOptions,
      ) => executeGraph(childGraph, childContext, eventHandler, signal, durable),
    };
    return {
      directProgram: buildScheduleGraph(callbacks).compile(),
      durableProgram: buildScheduleGraph(callbacks).compile({ checkpointer: sharedDelegatingCheckpointer }),
    };
  });
}

/**
 * Execute an entire graph
 * Accepts Svelte Flow format directly
 */
export async function executeGraph(
  graph: SvelteFlowGraph,
  contextData: Record<string, any>,
  eventHandler?: ExecutionEventHandler,
  signal?: AbortSignal,
  durable?: DurableGraphOptions,
  readExecution?: GraphNodeExecution,
): Promise<GraphExecutionState> {
  if (durable?.invocationId) {
    graph = durable.store.graphSnapshot(durable.lease.executionId, durable.invocationId) ?? graph;
  }
  const topology = resolveTopology(graph);
  if (durable) {
    if (durable.invocationId) durable.store.pinGraph(durable.lease, durable.invocationId, executionDefinition(graph), graph);
    else durable.store.assertDefinition(durable.lease.executionId, executionDefinition(graph));
    durable.store.assertLease(durable.lease);
  }
  const executionState = new Map<string, NodeExecutionState>();
  const graphState: GraphExecutionState = {
    nodes: executionState,
    startTime: Date.now(),
    status: 'running',
    executionId: durable?.lease.executionId,
    executedGraph: graph,
  };

  log.info(`Starting execution: ${graph.name} v${graph.version}`);
  log.debug(`   Nodes: ${graph.nodes.length}, Edges: ${graph.edges.length}`);
  log.debug(`   Cognitive Mode: ${graph.cognitiveMode || 'default'}`);
  log.debug(`   Context: userId=${contextData.userId}, sessionId=${contextData.sessionId}`);

  const requestId = contextData.requestId || generateRequestId();
  const sessionId = contextData.sessionId;
  const userId = contextData.userId;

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
    graphVersion: graph.version,
    nodeCount: graph.nodes.length,
    edgeCount: graph.edges.length,
    cognitiveMode: graph.cognitiveMode,
  }, { requestId, sessionId, userId });

  const sourceSignal = signal;
  let forwardAbort: (() => void) | undefined;
  try {
    if (sourceSignal) {
      const controller = new AbortController();
      forwardAbort = () => controller.abort(executionAbortError(sourceSignal.reason));
      sourceSignal.addEventListener('abort', forwardAbort, { once: true });
      if (sourceSignal.aborted) forwardAbort();
      signal = controller.signal;
    }
    signal?.throwIfAborted();
    const parentInvocation = invocationStorage.getStore();
    if (parentInvocation?.callStack.has(topology.topologyHash)) {
      throw new Error(`Recursive workflow_call cycle detected for graph "${graph.name}"`);
    }
    const callStack = new Set<string>(parentInvocation?.callStack ?? []);
    callStack.add(topology.topologyHash);
    const { backEdges, executionOrder } = topology;
    if (backEdges.size > 0) log.debug(`   Detected ${backEdges.size} explicit loop edge(s)`);
    log.debug(`   Execution Order: ${executionOrder.length} nodes`);
    console.log(`[GraphExecutor] Topological order: ${executionOrder.join(' → ')}`);

    const maxLoopIterations = graph.scheduler.maxLoopIterations;
    const checkpointer = durable
      ? new ExecutionCheckpointer(durable.store, durable.lease, durable.afterCheckpoint, durable.checkpointNamespace)
      : undefined;
    const program = durable ? topology.durableProgram : topology.directProgram;
    const config = {
      ...durable?.config,
      configurable: { ...durable?.config?.configurable, ...(durable ? { thread_id: durable.lease.executionId } : {}) },
      durability: 'sync' as const,
      recursionLimit: maxLoopIterations === 0 ? Number.MAX_SAFE_INTEGER : graph.nodes.length * (maxLoopIterations + 1) + 2,
    };
    const ownsInvocation = durable && (!durable.invocationId || durable.externalChild);
    if (durable?.resumeEventId) durable.store.event(durable.lease.executionId, durable.resumeEventId);
    const parentCursor = (durable && !ownsInvocation && parentInvocation?.durable?.lease.executionId === durable.lease.executionId)
      ? parentInvocation.activeCursor
      : undefined;
    const ancestorUncommittedEventIds = (durable && !ownsInvocation && parentInvocation?.durable?.lease.executionId === durable.lease.executionId)
      ? [...parentInvocation.ancestorUncommittedEventIds, ...(parentCursor?.uncommittedEventIds ?? [])]
      : [];
    const initialProcessedSequence = durable
      ? Math.max(durable.store.get(durable.lease.executionId).lastProcessedSequence, parentCursor?.consumedSequence ?? 0)
      : undefined;

    const invocation: GraphInvocationContext = {
      graph,
      nodesById: new Map<string, SvelteFlowNode>(graph.nodes.map(n => [n.id, n])),
      contextData,
      eventHandler,
      signal,
      durable,
      readExecution,
      executionState,
      graphState,
      requestId,
      topology,
      checkpointer,
      callStack,
      writeChain: Promise.resolve(),
      ancestorUncommittedEventIds,
    };

    const { finished, savedWaiting } = await invocationStorage.run(invocation, async () => {
      const previous = ownsInvocation && (durable.resume || durable.resumeEventId) ? await program.getState(config) : undefined;
      const hasSavedCheckpoint = Boolean(previous?.config?.configurable?.checkpoint_id);
      let resultState = previous?.tasks.some(task => task.interrupts?.length)
        ? previous.values as typeof Schedule.State
        : await program.invoke((durable?.resume || durable?.resumeEventId) && hasSavedCheckpoint ? null : {
            queue: executionOrder,
            counts: {},
            nodeEntries: [],
            modelFeedback: {},
            contextSnapshot: durable ? graphContextSnapshot(contextData) : {},
            startedAt: graphState.startTime,
            executionTransition: durable?.initialTransition,
            processedSequence: initialProcessedSequence,
          }, config);
      if (ownsInvocation) {
        for (;;) {
          const saved = await program.getState(config);
          const pending = saved.tasks.flatMap(task => task.interrupts ?? []);
          if (!pending.length) {
            if (!saved.next.length && graph.scheduler.eventInputNodeId && durable.store.hasPendingInput(durable.lease.executionId)) {
              resultState = await program.invoke(new Command({ goto: 'receive_input' }), config);
              continue;
            }
            break;
          }
          const wait = pending[0].value as { executionId: string; sequence: number };
          if (wait.executionId !== durable.lease.executionId || !Number.isSafeInteger(wait.sequence) || wait.sequence < 1) {
            throw new Error('Saved event wait does not identify this execution sequence');
          }
          const event = durable.store.events(wait.executionId, wait.sequence - 1)[0];
          if (!event) break;
          resultState = await program.invoke(new Command({ resume: event.eventId }), config);
        }
      }
      signal?.throwIfAborted();
      const finalSaved = ownsInvocation ? await program.getState(config) : undefined;
      return { finished: resultState, savedWaiting: finalSaved };
    });

    if (parentCursor && typeof finished.processedSequence === 'number' && finished.processedSequence > parentCursor.consumedSequence) {
      parentCursor.consumedSequence = finished.processedSequence;
    }

    signal?.throwIfAborted();
    executionState.clear();
    finished.nodeEntries.forEach(([id, state]) => executionState.set(id, state));
    graphState.startTime = finished.startedAt;
    if (ownsInvocation && savedWaiting) {
      signal?.throwIfAborted();
      graphState.checkpointId = savedWaiting.config.configurable?.checkpoint_id;
      if (savedWaiting.next.length > 0 || savedWaiting.tasks.some(task => task.interrupts?.length)) {
        graphState.status = 'waiting';
        graphState.pending = savedWaiting.tasks.flatMap(task => task.interrupts ?? []);
        return graphState;
      }
    }
    const executedCount = new Map(Object.entries(finished.counts));

    graphState.status = 'completed';
    graphState.endTime = Date.now();

    const duration = graphState.endTime - graphState.startTime;
    const totalExecutions = Array.from(executedCount.values()).reduce((a, b) => a + b, 0);
    const skippedNodes = Array.from(executionState.values()).filter(node => node.status === 'skipped').length;
    log.info(`COMPLETE: ${totalExecutions} executions, ${skippedNodes} skipped in ${duration}ms`);

    const loopedNodes = Array.from(executedCount.entries()).filter(([_, count]) => count > 1);
    if (loopedNodes.length > 0) {
      log.info(`   Iterations: ${loopedNodes.map(([id, count]) => `node${id}x${count}`).join(', ')}`);
    }

    writeGraphTrace({
      timestamp: new Date().toISOString(),
      mode: graph.cognitiveMode,
      graph: graph.name,
      sessionId,
      requestId,
      status: 'completed',
      durationMs: duration,
      eventCount: totalExecutions,
    });

    eventBus.emit('graph', EventTypes.GRAPH_EXECUTION_COMPLETED, {
      graphName: graph.name,
      durationMs: duration,
      totalExecutions,
      loopedNodes: loopedNodes.length,
      skippedNodes,
    }, { requestId, sessionId, userId, durationMs: duration });

    if (eventHandler) {
      eventHandler({
        type: 'graph_complete',
        data: { duration: graphState.endTime - graphState.startTime, iterations: totalExecutions, skippedNodes },
        timestamp: Date.now(),
      });
    }

    return graphState;
  } catch (error) {
    if (isGraphInterrupt(error)) throw error;
    const normalizedError = normalizeThrownError(error);
    const errorMessage = formatThrownError(error);
    graphState.error = normalizedError;
    graphState.status = 'failed';
    graphState.endTime = Date.now();
    const duration = graphState.endTime - graphState.startTime;
    const interrupted = normalizedError.name === 'AbortError';
    if ((!durable?.invocationId || durable.externalChild) && !interrupted) {
      console.error(`[GraphExecutor] ${graph.name} failed at node ${graphState.currentNodeId ?? 'entry'}:`, error);
    }

    writeGraphTrace({
      timestamp: new Date().toISOString(),
      mode: graph.cognitiveMode,
      graph: graph.name,
      sessionId,
      requestId,
      status: 'failed',
      durationMs: duration,
      error,
    });

    eventBus.emit('graph', EventTypes.GRAPH_NODE_ERROR, {
      graphName: graph.name,
      error: errorMessage,
      durationMs: duration,
    }, { requestId, sessionId, userId, level: interrupted ? 'info' : 'error' });

    if (eventHandler) {
      eventHandler({
        type: 'graph_error',
        data: { error: errorMessage, ...(interrupted ? { interrupted: true } : {}) },
        timestamp: Date.now(),
      });
    }
    return graphState;
  } finally {
    if (forwardAbort) sourceSignal?.removeEventListener('abort', forwardAbort);
  }
}
