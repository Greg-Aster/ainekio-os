/**
 * Graph Executor — LangGraph Schedule State Machine & Delegating Checkpointer
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { Annotation, END, START, StateGraph, interrupt } from '@langchain/langgraph';
import {
  BaseCheckpointSaver,
  type ChannelVersions,
  type Checkpoint,
  type CheckpointListOptions,
  type CheckpointMetadata,
  type CheckpointTuple,
  type PendingWrite,
} from '@langchain/langgraph-checkpoint';
import type { SvelteFlowGraph } from './cognitive-graph-schema.js';
import { createLogger } from '../system/logger.js';
import { getNode } from '../nodes/index.js';
import { NodeInputValidationError, type ModelOutputFeedback } from '../nodes/types.js';
import { ExecutionCheckpointer, type CheckpointConfig } from '../durable-execution/checkpointer.js';
import { contentHash } from '../durable-execution/store.js';
import { resolveExecutionGraph, type DurableGraphOptions, type GraphNodeExecution } from '../durable-execution/graph-contract.js';
import type { CheckpointTransition, DispatchIntent } from '../durable-execution/types.js';
import type {
  ActiveNodeCursor,
  CachedGraphTopology,
  ExecutionEvent,
  ExecutionEventHandler,
  GraphExecutionState,
  GraphInvocationContext,
  NodeEntriesDelta,
  NodeEntriesUpdate,
  NodeExecutionState,
  PregelScratchpadLike,
} from './graph-executor-types.js';
import {
  getActivationDependents,
  getNodeReadiness,
  isEdgeActive,
  readOutputPath,
  scheduleAcceptedOutput,
  scheduleLoopIteration,
} from './graph-executor-topology.js';
import { executeInlineLeafChildGraph, executeNode, skipNode } from './graph-executor-node.js';

const log = createLogger('graph-pipeline');

function applyNodeEntriesUpdate(
  current: Array<[string, NodeExecutionState]> | undefined,
  update: NodeEntriesUpdate,
): Array<[string, NodeExecutionState]> {
  if (Array.isArray(update)) return update;
  const map = new Map<string, NodeExecutionState>(current ?? []);
  if (update.remove) {
    for (const id of update.remove) map.delete(id);
  }
  if (update.upsert) {
    for (const [id, state] of update.upsert) map.set(id, state);
  }
  return [...map];
}

export const Schedule = Annotation.Root({
  queue: Annotation<string[]>(),
  counts: Annotation<Record<string, number>>(),
  nodeEntries: Annotation<Array<[string, NodeExecutionState]>, NodeEntriesUpdate>({
    reducer: applyNodeEntriesUpdate,
    default: () => [],
  }),
  modelFeedback: Annotation<Record<string, ModelOutputFeedback>>(),
  contextSnapshot: Annotation<Record<string, any>>(),
  executionTransition: Annotation<CheckpointTransition | undefined>(),
  processedSequence: Annotation<number | undefined>(),
  startedAt: Annotation<number>(),
});

export const invocationStorage = new AsyncLocalStorage<GraphInvocationContext>();

class DelegatingCheckpointer extends BaseCheckpointSaver {
  private activeContext(): GraphInvocationContext {
    const current = invocationStorage.getStore();
    if (!current?.checkpointer) throw new Error('Durable graph checkpointer invoked outside an active graph execution');
    return current;
  }

  private active(): ExecutionCheckpointer {
    return this.activeContext().checkpointer!;
  }

  private serializeWrite<T>(operation: (checkpointer: ExecutionCheckpointer) => Promise<T>): Promise<T> {
    const context = this.activeContext();
    const checkpointer = context.checkpointer!;
    const run = context.writeChain.then(() => operation(checkpointer));
    context.writeChain = run.then(() => undefined, () => undefined);
    return run;
  }

  override getTuple(config: CheckpointConfig): Promise<CheckpointTuple | undefined> {
    return this.active().getTuple(config);
  }

  override list(config: CheckpointConfig, options?: CheckpointListOptions): AsyncGenerator<CheckpointTuple> {
    return this.active().list(config, options);
  }

  override put(
    config: CheckpointConfig,
    checkpoint: Checkpoint,
    metadata: CheckpointMetadata,
    _newVersions: ChannelVersions,
  ): Promise<CheckpointConfig> {
    return this.serializeWrite(checkpointer => checkpointer.put(config, checkpoint, metadata));
  }

  override putWrites(config: CheckpointConfig, writes: PendingWrite[], taskId: string): Promise<void> {
    return this.serializeWrite(checkpointer => checkpointer.putWrites(config, writes, taskId));
  }

  override deleteThread(threadId: string): Promise<void> {
    return this.active().deleteThread(threadId);
  }

  override getNextVersion(current: number | undefined): number {
    return this.active().getNextVersion(current);
  }
}

export const sharedDelegatingCheckpointer = new DelegatingCheckpointer();

export interface ScheduleRuntimeCallbacks {
  getTopology: (graph: SvelteFlowGraph) => CachedGraphTopology;
  executeChildGraph: (
    graph: SvelteFlowGraph,
    contextData: Record<string, any>,
    eventHandler?: ExecutionEventHandler,
    signal?: AbortSignal,
    durable?: DurableGraphOptions,
  ) => Promise<GraphExecutionState>;
}

export function buildScheduleGraph(callbacks: ScheduleRuntimeCallbacks) {
  return new StateGraph(Schedule).addNode('execute', async (schedule, runtimeConfig) => {
    const invocation = invocationStorage.getStore();
    if (!invocation) throw new Error('Graph schedule node invoked outside an active graph execution');
    const {
      graph, nodesById, contextData, eventHandler, signal, durable, readExecution,
      executionState, graphState, requestId, topology,
    } = invocation;
    const { executionOrder, incomingEdgesByNode, outgoingLoopEdgesByNode, loopNodesBySource, outputPathNodesBySource, perIterationNodesBySource } = topology;
    const maxLoopIterations = graph.scheduler.maxLoopIterations;

    signal?.throwIfAborted();
    if (invocation.correctionError) throw invocation.correctionError;
    if (durable) {
      durable.store.assertLease(durable.lease);
      if (durable.store.get(durable.lease.executionId).cancelledAt !== null) throw new DOMException('Graph execution cancelled', 'AbortError');
    }
    const executionQueue = [...schedule.queue];
    const executedCount = new Map(Object.entries(schedule.counts));
    const modelFeedback = { ...schedule.modelFeedback };
    executionState.clear();
    schedule.nodeEntries.forEach(([id, state]) => executionState.set(id, state));
    const upsertedIds = new Set<string>();
    const removedIds = new Set<string>();
    let selected: { node: SvelteFlowGraph['nodes'][number]; inputs: Record<string, any> } | undefined;

    while (executionQueue.length) {
      signal?.throwIfAborted();
      const nodeId = executionQueue.shift()!;
      const node = nodesById.get(nodeId);
      if (!node) throw new Error(`Node ${nodeId} not found in graph`);
      graphState.currentNodeId = nodeId;
      const readiness = getNodeReadiness(node, graph, executionState, incomingEdgesByNode);
      if (!node.data.muted && readiness.ready) {
        selected = { node, inputs: readiness.inputs };
        break;
      }
      skipNode(
        node,
        executionState,
        readiness.inputs,
        node.data.muted ? 'Muted by graph configuration' : readiness.reason || 'Node was not activated',
        eventHandler,
      );
      upsertedIds.add(node.id);
      if (outgoingLoopEdgesByNode.has(node.id)) {
        const deferredOutputPath = outputPathNodesBySource.get(node.id) ?? [];
        const missingDeferred = executionOrder.filter(id =>
          deferredOutputPath.includes(id)
          && !executionQueue.includes(id)
          && !executionState.has(id));
        if (missingDeferred.length > 0) {
          executionQueue.push(...missingDeferred);
        }
      }
    }
    const buildDelta = (): NodeEntriesDelta => ({
      __mhNodeEntriesDelta: true,
      ...(upsertedIds.size > 0
        ? { upsert: [...upsertedIds].filter(id => !removedIds.has(id) && executionState.has(id)).map(id => [id, executionState.get(id)!] as [string, NodeExecutionState]) }
        : {}),
      ...(removedIds.size > 0 ? { remove: [...removedIds] } : {}),
    });
    if (!selected) return { queue: executionQueue, counts: Object.fromEntries(executedCount), nodeEntries: buildDelta() };
    const { node, inputs } = selected;
    const nodeId = node.id;

    const iterCount = (executedCount.get(nodeId) || 0) + 1;
    executedCount.set(nodeId, iterCount);
    const dispatches: DispatchIntent[] = [];
    const baseProcessedSequence = durable
      ? (typeof schedule.processedSequence === 'number'
          ? schedule.processedSequence
          : durable.store.get(durable.lease.executionId).lastProcessedSequence)
      : 0;
    const cursor: ActiveNodeCursor = {
      consumedSequence: baseProcessedSequence,
      uncommittedEventIds: [],
    };
    let taskUpdate: import('../durable-execution/types.js').ExecutionObjective | undefined;
    const frames: import('../environment-interface/types.js').EnvironmentVisualFrame[] = [];
    const observations: import('../robot/visual-observation.js').VisualObservationRecord[] = [];
    const retainedObservations: import('../robot/visual-observation.js').VisualObservationRecord[] = [];
    let childIndex = 0;
    const executionId = durable?.lease.executionId ?? requestId;
    const occurrenceId = `${executionId}:${contentHash([executionId, durable?.invocationId ?? '', nodeId, iterCount])}`;
    const nodeExecution: GraphNodeExecution | undefined = durable ? {
      executionId: durable.lease.executionId,
      occurrenceId,
      activeExecutions: () => durable.store.active(durable.store.get(durable.lease.executionId).username)
        .filter(record => record.executionId !== durable.lease.executionId)
        .map(record => {
          const saved = durable.store.entry(record.executionId);
          const entry = saved.context;
          let resumeError: string | undefined;
          try { resolveExecutionGraph(durable.store, record.executionId); }
          catch (error) { resumeError = error instanceof Error ? error.message : String(error); }
          return {
            executionId: record.executionId,
            status: record.status,
            graphId: record.definition.graphId,
            waitingReason: record.waitingReason,
            task: durable.store.task(record.executionId),
            ...(entry.environmentObservation ? {
              sourceObservation: {
                id: entry.environmentObservation.id,
                sessionId: entry.environmentObservation.sessionId,
                timestamp: entry.environmentObservation.timestamp,
                bodyEvent: entry.environmentObservation.state?.bodyEvent,
              },
            } : {}),
            canSteer: !resumeError && Boolean(saved.graph.scheduler.eventInputNodeId),
            ...(resumeError ? { resumeError } : {}),
            instruction: entry.userMessage || entry.robotOperatorContext?.plannerDecision?.instruction || '',
          };
        }),
      task: () => taskUpdate ?? durable.store.task(durable.lease.executionId),
      recordTask: task => { taskUpdate = task; },
      events: () => durable.store.events(durable.lease.executionId),
      pendingEvents: () => durable.store.events(
        durable.lease.executionId,
        Math.max(durable.store.get(durable.lease.executionId).lastProcessedSequence, cursor.consumedSequence),
      ),
      frame: id => frames.find(frame => frame.id === id) ?? durable.store.frame(durable.lease.executionId, id),
      recordFrames: supplied => { frames.push(...supplied); },
      observationHistory: query => {
        const history = durable.store.readObservationHistory(executionId, query);
        frames.push(...history.frames);
        retainedObservations.push(...history.observations);
        return history.observations;
      },
      recordObservation: observation => { observations.push(observation); },
      dispatch: intent => {
        const dispatch = { ...intent, effectId: `${occurrenceId}:effect:${dispatches.length}` };
        dispatches.push(dispatch);
        return dispatch;
      },
      callGraph: async (childGraph, childContext) => {
        const childInvocationId = `${occurrenceId}:child:${childIndex++}`;
        const runtimeConfigurable = runtimeConfig?.configurable as Record<string, any> | undefined;
        const parentScratchpad = runtimeConfigurable?.['__pregel_scratchpad'] as PregelScratchpadLike | undefined;
        let childConfig: CheckpointConfig | undefined = runtimeConfig;
        let savedChild: CheckpointTuple | undefined;
        if (runtimeConfigurable && parentScratchpad && invocation.checkpointer) {
          const baseNamespace = typeof runtimeConfigurable.checkpoint_ns === 'string' ? runtimeConfigurable.checkpoint_ns : '';
          const subgraphCounter = typeof parentScratchpad.subgraphCounter === 'number' ? parentScratchpad.subgraphCounter : 0;
          const childNamespace = subgraphCounter > 0 ? `${baseNamespace}|${subgraphCounter}` : baseNamespace;
          savedChild = await invocation.checkpointer.getTuple({
            configurable: { thread_id: durable.lease.executionId, checkpoint_ns: childNamespace },
          });
          const savedChildQueue = (savedChild?.checkpoint?.channel_values as { queue?: unknown } | undefined)?.queue;
          const isChildResuming = Boolean(
            savedChild && (savedChild.pendingWrites?.some(([, channel]) => channel === '__interrupt__') || (Array.isArray(savedChildQueue) && savedChildQueue.length > 0)),
          );
          if (!isChildResuming && parentScratchpad.nullResume !== undefined) {
            const isolatedScratchpad: PregelScratchpadLike = { ...parentScratchpad, nullResume: undefined };
            parentScratchpad.subgraphCounter = subgraphCounter + 1;
            childConfig = { ...runtimeConfig, configurable: { ...runtimeConfigurable, __pregel_scratchpad: isolatedScratchpad } };
          }
        }
        let child: GraphExecutionState;
        const effectiveChildGraph = durable.store.graphSnapshot(durable.lease.executionId, childInvocationId) ?? childGraph;
        const childTopology = (!savedChild && !durable.afterCheckpoint && !durable.externalChild && !childContext.environmentConversationWork)
          ? callbacks.getTopology(effectiveChildGraph)
          : undefined;
        if (childTopology?.inlineLeafEligible) {
          child = await executeInlineLeafChildGraph({
            childGraph: effectiveChildGraph,
            childTopology,
            childContext,
            childInvocationId,
            parentInvocation: invocation,
            durable,
            parentExecution: nodeExecution!,
            dispatches,
            signal: childContext.abortSignal ?? signal,
            eventHandler,
          });
        } else {
          child = await callbacks.executeChildGraph(effectiveChildGraph, childContext, eventHandler, childContext.abortSignal ?? signal, {
            store: durable.store,
            lease: durable.lease,
            afterCheckpoint: durable.afterCheckpoint,
            checkpointNamespace: durable.checkpointNamespace,
            config: childConfig,
            invocationId: childInvocationId,
          });
        }
        if (child.status === 'failed') {
          throw child.error ?? [...child.nodes.values()].find(n => n.error)?.error
            ?? new Error(`Child graph ${effectiveChildGraph.name} failed`);
        }
        if (typeof parentScratchpad?.nullResume === 'string') {
          const resumedEvent = durable.store.findEvent(durable.lease.executionId, parentScratchpad.nullResume);
          if (resumedEvent && resumedEvent.sequence <= cursor.consumedSequence) {
            parentScratchpad.consumeNullResume?.();
          }
        }
        return child;
      },
      waitForEvent: (reason = 'external_event') => {
        const owner = durable.store.get(durable.lease.executionId);
        const sequence = cursor.consumedSequence + 1;
        const existing = durable.store.events(owner.executionId, sequence - 1)[0];
        const scratchpad = (runtimeConfig?.configurable as Record<string, any> | undefined)?.['__pregel_scratchpad'] as
          | PregelScratchpadLike
          | undefined;
        if (!existing) {
          if (scratchpad) {
            if (scratchpad.nullResume !== undefined) scratchpad.consumeNullResume?.();
            if (scratchpad.interruptCounter + 1 < scratchpad.resume.length) {
              scratchpad.interruptCounter = scratchpad.resume.length - 1;
            }
          }
          interrupt({ executionId: owner.executionId, occurrenceId, reason, sequence });
        } else if (scratchpad) {
          const nextIdx = scratchpad.interruptCounter + 1;
          if (nextIdx < scratchpad.resume.length && scratchpad.resume[nextIdx] === existing.eventId) {
            interrupt({ executionId: owner.executionId, occurrenceId, reason, sequence });
          } else if (nextIdx === scratchpad.resume.length && scratchpad.nullResume === existing.eventId) {
            interrupt({ executionId: owner.executionId, occurrenceId, reason, sequence });
          } else if (scratchpad.nullResume === existing.eventId) {
            scratchpad.consumeNullResume?.();
          }
        }
        const admitted = existing ?? durable.store.events(owner.executionId, sequence - 1)[0];
        if (!admitted || admitted.sequence !== sequence) throw new Error('Resume event is not the next admitted execution event');
        cursor.consumedSequence = admitted.sequence;
        cursor.uncommittedEventIds.push(admitted.eventId);
        return admitted;
      },
    } : undefined;

    const nodeContext = {
      ...(durable ? schedule.contextSnapshot : contextData),
      ...Object.fromEntries(Object.entries(contextData).filter(([, value]) => typeof value === 'function')),
      abortSignal: signal,
      graphExecution: nodeExecution ?? readExecution,
      _graphExecutorIteration: iterCount,
      modelOutputFeedback: modelFeedback[nodeId],
      emitEvent: eventHandler
        ? (type: ExecutionEvent['type'], data: any) => eventHandler({ type, data, nodeId, timestamp: Date.now() })
        : undefined,
    };

    const previousCursor = invocation.activeCursor;
    invocation.activeCursor = cursor;
    try {
      await executeNode(nodeId, graph, executionState, inputs, nodeContext, eventHandler, topology, nodesById);
      upsertedIds.add(nodeId);
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof NodeInputValidationError) || !durable) throw error;
      upsertedIds.add(nodeId);
      const sources = graph.edges.filter(edge => edge.target === nodeId
        && edge.targetHandle === error.input && isEdgeActive(edge, executionState));
      const source = sources.length === 1 ? graph.nodes.find(n => n.id === sources[0].source) : undefined;
      const output = source && getNode(source.data.nodeType)?.execution.modelOutput;
      const response = source && output ? readOutputPath(executionState.get(source.id)?.outputs ?? {}, output).value : undefined;
      const alreadyEvaluated = source && (graph.edges.some(edge => edge.source === source.id
        && edge.target !== nodeId && executionState.has(edge.target))
        || graph.nodes.some(n => n.id !== nodeId && executionState.has(n.id)
          && n.data.activation?.when?.some(condition => condition.nodeId === source.id)));
      if (!source || !output || sources[0].sourceHandle !== output || typeof response !== 'string'
        || alreadyEvaluated || dispatches.length || taskUpdate || cursor.uncommittedEventIds.length || frames.length || observations.length || retainedObservations.length || childIndex) throw error;
      modelFeedback[source.id] = { response, error: error.message, consumerId: nodeId };
      invocation.correctionError = error;
      return {
        queue: [source.id, nodeId, ...executionQueue],
        counts: Object.fromEntries(executedCount),
        nodeEntries: buildDelta(),
        modelFeedback,
        executionTransition: durable ? { transitionId: `${occurrenceId}:validation-feedback` } : undefined,
      };
    } finally {
      invocation.activeCursor = previousCursor;
    }
    delete modelFeedback[nodeId];
    signal?.throwIfAborted();
    const transitionProcessedEventIds = cursor.uncommittedEventIds.length > 0
      ? [...new Set([...invocation.ancestorUncommittedEventIds, ...cursor.uncommittedEventIds])]
      : [];
    const nextProcessedSequence = durable
      ? Math.max(cursor.consumedSequence, durable.store.get(durable.lease.executionId).lastProcessedSequence)
      : undefined;
    const transition: CheckpointTransition | undefined = durable ? {
      transitionId: occurrenceId,
      dispatches,
      processedEventIds: transitionProcessedEventIds,
      frames,
      observations,
      retainedObservations,
      ...(taskUpdate ? { task: taskUpdate } : {}),
    } : undefined;

    const outgoingLoopEdges = outgoingLoopEdgesByNode.get(nodeId) ?? [];
    if (outgoingLoopEdges.length === 0) {
      return { queue: executionQueue, counts: Object.fromEntries(executedCount), nodeEntries: buildDelta(), modelFeedback, executionTransition: transition, processedSequence: nextProcessedSequence };
    }

    const activeLoopEdges = outgoingLoopEdges.filter(edge => isEdgeActive(edge, executionState));
    const sortedPerIterationNodes = perIterationNodesBySource.get(nodeId) ?? [];
    if (activeLoopEdges.length > 0) {
      if (maxLoopIterations > 0 && iterCount >= maxLoopIterations) {
        throw new Error(`Loop at node ${nodeId} exceeded maximum iterations (${maxLoopIterations})`);
      }

      const sortedLoopNodes = loopNodesBySource.get(nodeId) ?? [];
      if (sortedLoopNodes.length === 0) {
        throw new Error(`Active loop edge from node ${nodeId} has no schedulable loop body`);
      }

      sortedPerIterationNodes.forEach(id => { executionState.delete(id); removedIds.add(id); });
      sortedLoopNodes.forEach(id => { executionState.delete(id); removedIds.add(id); });
      const outputPathNodes = outputPathNodesBySource.get(nodeId) ?? [];
      const scheduledQueue = scheduleLoopIteration(
        executionQueue,
        sortedLoopNodes,
        outputPathNodes,
        nodeId,
        sortedPerIterationNodes,
      );
      executionQueue.length = 0;
      executionQueue.push(...scheduledQueue);
      log.debug(`   Explicit loop ${nodeId}: scheduled iteration ${iterCount + 1}`);
    } else {
      const outputPathNodes = outputPathNodesBySource.get(nodeId) ?? [];
      const finalSet = new Set([...sortedPerIterationNodes, ...outputPathNodes]);
      const sortedFinalNodes = executionOrder.filter(id => finalSet.has(id));
      sortedFinalNodes.forEach(id => { executionState.delete(id); removedIds.add(id); });
      const scheduledQueue = scheduleAcceptedOutput(executionQueue, sortedFinalNodes);
      executionQueue.length = 0;
      executionQueue.push(...scheduledQueue);
    }
    return { queue: executionQueue, counts: Object.fromEntries(executedCount), nodeEntries: buildDelta(), modelFeedback, executionTransition: transition, processedSequence: nextProcessedSequence };
  }).addNode('receive_input', () => {
    const invocation = invocationStorage.getStore();
    if (!invocation) throw new Error('Graph receive_input invoked outside an active graph execution');
    const { graph, durable, topology } = invocation;
    const receiver = graph.scheduler.eventInputNodeId;
    if (!durable || !receiver) throw new Error('Graph has no declared event input node');
    const activationDependents = getActivationDependents(graph);
    const reachable = new Set<string>([receiver]);
    const pending = [receiver];
    while (pending.length) {
      const source = pending.pop()!;
      for (const edge of graph.edges.filter(edge => edge.source === source)) {
        if (!reachable.has(edge.target)) { reachable.add(edge.target); pending.push(edge.target); }
      }
      for (const dependentId of activationDependents.get(source) ?? []) {
        if (!reachable.has(dependentId)) { reachable.add(dependentId); pending.push(dependentId); }
      }
    }
    return {
      queue: topology.executionOrder.filter(id => reachable.has(id)),
      nodeEntries: { __mhNodeEntriesDelta: true as const, remove: [...reachable] },
      executionTransition: undefined,
      processedSequence: durable.store.get(durable.lease.executionId).lastProcessedSequence,
    };
  }).addEdge('receive_input', 'execute')
    .addConditionalEdges(START, schedule => schedule.queue.length ? 'execute' : END)
    .addConditionalEdges('execute', schedule => schedule.queue.length ? 'execute' : END);
}

export type CompiledScheduleProgram = ReturnType<ReturnType<typeof buildScheduleGraph>['compile']>;
