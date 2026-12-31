/**
 * Graph Execution Engine for Cognitive Node System
 *
 * This module provides the runtime execution logic for cognitive graphs,
 * using native Svelte Flow format (string IDs, edges with handles).
 */

import {
  validateSvelteFlowGraph,
  type GraphOutputCondition,
  type SvelteFlowGraph,
  type SvelteFlowNode,
  type SvelteFlowEdge,
} from './cognitive-graph-schema.js';
import { createLogger } from '../system/logger.js';
import { eventBus, EventTypes, generateRequestId } from '../infrastructure/event-bus/index.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { getNode, getNodeExecutor, materializeNodeProperties } from '../nodes/index.js';
import { writeGraphTrace } from '../reasoning-loop/graph-trace-writer.js';
import { NodeInputValidationError, type ModelOutputFeedback } from '../nodes/types.js';
import { Annotation, Command, END, START, StateGraph, interrupt, isGraphInterrupt } from '@langchain/langgraph';
import {
  BaseCheckpointSaver,
  type ChannelVersions,
  type Checkpoint,
  type CheckpointListOptions,
  type CheckpointMetadata,
  type CheckpointTuple,
  type PendingWrite,
} from '@langchain/langgraph-checkpoint';
import { ExecutionCheckpointer, type CheckpointConfig } from '../durable-execution/checkpointer.js';
import { contentHash } from '../durable-execution/store.js';
import { executionAbortError, executionDefinition, graphContextSnapshot, resolveExecutionGraph, type DurableGraphOptions, type GraphNodeExecution } from '../durable-execution/graph-contract.js';
import type { CheckpointTransition, DispatchIntent } from '../durable-execution/types.js';

const log = createLogger('graph-pipeline');

function formatThrownError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeThrownError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error), { cause: error });
}

export type ExecutionStatus = 'pending' | 'running' | 'waiting' | 'completed' | 'skipped' | 'failed';

export interface NodeExecutionState {
  nodeId: string;
  status: ExecutionStatus;
  startTime?: number;
  endTime?: number;
  inputs?: Record<string, any>;
  outputs?: Record<string, any>;
  skipReason?: string;
  error?: Error;
  /** Node definition from graph (schema) - used for output node detection */
  definition?: {
    type?: string;
    isOutputNode?: boolean;
    [key: string]: any;
  };
}

export interface GraphExecutionState {
  nodes: Map<string, NodeExecutionState>;
  startTime: number;
  endTime?: number;
  currentNodeId?: string;
  status: ExecutionStatus;
  executionId?: string;
  checkpointId?: string;
  pending?: unknown[];
  error?: Error;
  /** Exact graph snapshot that actually executed (including pinned durable child snapshots). */
  executedGraph?: SvelteFlowGraph;
}

export interface ExecutionEvent {
  type: 'node_start' | 'node_complete' | 'node_skip' | 'node_error' | 'node_reasoning' | 'node_tool_call' | 'node_tool_result' | 'node_progress' | 'graph_complete' | 'graph_error';
  nodeId?: string;
  data?: any;
  timestamp: number;
}

export type ExecutionEventHandler = (event: ExecutionEvent) => void;

/**
 * Generate unique edge key that includes source handle
 * This allows distinguishing between edges with same source/target but different handles
 */
function getEdgeKey(edge: SvelteFlowEdge): string {
  return edge.id;
}

function identifyBackEdges(graph: SvelteFlowGraph): Set<string> {
  return new Set(
    graph.edges.filter(edge => edge.data?.loop === true).map(getEdgeKey),
  );
}

/** Topological sort for execution order, excluding explicit loop back-edges. */
function topologicalSort(graph: SvelteFlowGraph): string[] {
  const nodeIds = graph.nodes.map(n => n.id);
  const adjacencyList = new Map<string, string[]>(nodeIds.map(id => [id, []]));
  const inDegree = new Map<string, number>(nodeIds.map(id => [id, 0]));
  const backEdges = identifyBackEdges(graph);
  const addDependency = (source: string, target: string): void => {
    const neighbors = adjacencyList.get(source);
    if (!neighbors || neighbors.includes(target)) return;
    neighbors.push(target);
    inDegree.set(target, (inDegree.get(target) || 0) + 1);
  };
  for (const edge of graph.edges) {
    if (!backEdges.has(getEdgeKey(edge))) addDependency(edge.source, edge.target);
  }
  for (const node of graph.nodes) {
    for (const condition of node.data.activation?.when ?? []) addDependency(condition.nodeId, node.id);
  }
  const queue: string[] = [];
  for (const [nodeId, degree] of inDegree) { if (degree === 0) queue.push(nodeId); }
  const sorted: string[] = [];
  while (queue.length > 0) {
    const nodeId = queue.shift()!;
    sorted.push(nodeId);
    for (const neighbor of adjacencyList.get(nodeId) ?? []) {
      const next = (inDegree.get(neighbor) || 0) - 1;
      inDegree.set(neighbor, next);
      if (next === 0) queue.push(neighbor);
    }
  }
  if (sorted.length !== nodeIds.length) {
    throw new Error(`Graph contains invalid cycles. Missing nodes: ${nodeIds.filter(id => !sorted.includes(id)).join(', ')}`);
  }
  return sorted;
}

/**
 * Read a dotted output path while preserving false, zero, and empty strings.
 */
export function readOutputPath(outputs: Record<string, any>, outputPath: string): { found: boolean; value?: any } {
  const parts = outputPath.split('.');
  let current: any = outputs;
  for (const part of parts) {
    if (!current || typeof current !== 'object' || !Object.prototype.hasOwnProperty.call(current, part)) {
      return { found: false };
    }
    current = current[part];
  }
  return { found: true, value: current };
}

function matchesOutputCondition(outputs: Record<string, any>, condition: GraphOutputCondition): boolean {
  const result = readOutputPath(outputs, condition.output);
  if (!result.found) return false;
  if ('equals' in condition) return Object.is(result.value, condition.equals);
  if ('notEquals' in condition) return !Object.is(result.value, condition.notEquals);
  return Boolean(result.value) === condition.truthy;
}

function isEdgeActive(
  edge: SvelteFlowEdge,
  executionState: Map<string, NodeExecutionState>,
): boolean {
  const sourceState = executionState.get(edge.source);
  if (sourceState?.status !== 'completed' || !sourceState.outputs) return false;
  if (edge.data?.when && !matchesOutputCondition(sourceState.outputs, edge.data.when)) return false;
  if (edge.data?.kind === 'control') return true;
  const output = readOutputPath(sourceState.outputs, edge.sourceHandle);
  return output.found && output.value !== undefined && output.value !== null;
}

interface NodeReadiness {
  ready: boolean;
  inputs: Record<string, any>;
  reason?: string;
}

function getNodeReadiness(
  node: SvelteFlowNode,
  graph: SvelteFlowGraph,
  executionState: Map<string, NodeExecutionState>,
  incomingEdgesByNode?: Map<string, SvelteFlowEdge[]>,
): NodeReadiness {
  const definition = getNode(node.data.nodeType);
  if (!definition) {
    return { ready: false, inputs: {}, reason: `No registered definition for ${node.data.nodeType}` };
  }
  if (definition.editorOnly) {
    return { ready: false, inputs: {}, reason: 'Editor-only annotation' };
  }

  for (const condition of node.data.activation?.when || []) {
    const conditionState = executionState.get(condition.nodeId);
    if (conditionState?.status !== 'completed' || !conditionState.outputs
      || !matchesOutputCondition(conditionState.outputs, condition)) {
      return {
        ready: false,
        inputs: {},
        reason: `Activation condition from node ${condition.nodeId} was not selected`,
      };
    }
  }

  const incomingEdges = incomingEdgesByNode?.get(node.id) ?? graph.edges.filter(edge => edge.target === node.id);
  const activeEdges = incomingEdges.filter(edge => isEdgeActive(edge, executionState));
  const inputs: Record<string, any> = {};
  const activeInputHandles = new Set<string>();

  // Apply loop values after forward values so re-entry owns a shared handle.
  const orderedEdges = [...activeEdges].sort((a, b) => Number(a.data?.loop === true) - Number(b.data?.loop === true));
  for (const edge of orderedEdges) {
    if (edge.data?.kind === 'control') continue;
    const output = readOutputPath(executionState.get(edge.source)!.outputs!, edge.sourceHandle);
    inputs[edge.targetHandle] = output.value;
    activeInputHandles.add(edge.targetHandle);
  }

  const activation = node.data.activation?.mode ?? definition.execution.activation;
  const requiredInputs = node.data.activation?.requiredInputs ?? definition.execution.requiredInputs;
  if (activation === 'always') return { ready: true, inputs };

  if (activation === 'required-inputs') {
    const missing = requiredInputs.filter(input => !activeInputHandles.has(input));
    if (missing.length > 0) {
      return { ready: false, inputs, reason: `Required input(s) inactive: ${missing.join(', ')}` };
    }
    return { ready: true, inputs };
  }

  if (incomingEdges.length === 0 || activeEdges.length > 0) return { ready: true, inputs };
  return { ready: false, inputs, reason: 'All incoming branches were inactive' };
}

/**
 * Execute a single node
 */
async function executeNode(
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

  // Extract node definition/schema for output detection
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

      // Emit reasoning event if node produced thinking output
      // This captures reasoning from all LLM nodes that use callLLM() or have thinking output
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
        data: { error: formatThrownError(error), durationMs: state.endTime - state.startTime!,
          ...(error instanceof NodeInputValidationError ? { validationInput: error.input } : {}),
          ...(normalizedError.name === 'AbortError' ? { interrupted: true } : {}) },
        timestamp: Date.now(),
      });
    }

    throw normalizedError;
  }
}

function skipNode(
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
  context: Record<string, any>
): Promise<Record<string, any>> {
  // Get node type without prefix
  let nodeType = node.data.nodeType;
  if (nodeType.includes('/')) {
    nodeType = nodeType.split('/').pop()!;
  }

  // Check if environment is explicitly set to 'server' in context
  const forceServerExecution = context.environment === 'server';

  // Check if we're in a browser environment (and not forcing server execution)
  const isBrowser = typeof window !== 'undefined' && !forceServerExecution;

  if (isBrowser) {
    // In browser: Use mock executors (visual testing only)
    log.debug(`     Browser mode: Using mock executor for ${nodeType}`);
    return {
      mockOutput: `Mock output from ${nodeType}`,
      nodeType,
      executed: true,
      timestamp: new Date().toISOString(),
    };
  }

  // In Node.js (or forced server mode): use the canonical node registry.
  log.debug(`     Server mode: Using real executor for ${nodeType}`);
  // Get the executor for this node type
  const executor = getNodeExecutor(nodeType);
  const nodeDefinition = getNode(nodeType);
  const effectiveProperties = nodeDefinition
    ? materializeNodeProperties(nodeDefinition, node.data.properties)
    : (node.data.properties || {});

  if (executor) {
    const startTime = Date.now();
    if (process.env.DEBUG_GRAPH) console.log(`[EXEC_START] Node ${node.id} (${nodeType}) starting`);

    // The execution owner controls cancellation; elapsed time does not cancel valid work.
    const signal = context.abortSignal ?? new AbortController().signal;
    const execution = context.graphExecution as GraphNodeExecution | undefined;
    const scopedContext = {
      ...context, abortSignal: signal,
      ...(execution ? { graphExecution: {
        ...execution,
        dispatch: (...args: Parameters<GraphNodeExecution['dispatch']>) => { signal.throwIfAborted(); return execution.dispatch(...args); },
        recordTask: (...args: Parameters<GraphNodeExecution['recordTask']>) => { signal.throwIfAborted(); return execution.recordTask(...args); },
        recordFrames: (...args: Parameters<GraphNodeExecution['recordFrames']>) => { signal.throwIfAborted(); return execution.recordFrames(...args); },
        waitForEvent: (reason?: string) => { signal.throwIfAborted(); return execution.waitForEvent(reason); },
        callGraph: (graph: SvelteFlowGraph, childContext: Record<string, any>) => {
          signal.throwIfAborted();
          return execution.callGraph(graph, { ...childContext, abortSignal: signal });
        },
      } } : {}),
    };

    signal.throwIfAborted();
    let onAbort: () => void = () => {};
    const cancelled = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason ?? new DOMException('Node execution cancelled', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
      if (signal.aborted) onAbort();
    });
    // Prevent unhandled rejection if executor throws synchronously before Promise.race attaches.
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

function isPerIterationEdge(edge: SvelteFlowEdge): boolean {
  return edge.data?.perIteration === true;
}

function getActivationDependents(graph: SvelteFlowGraph): Map<string, string[]> {
  const dependents = new Map<string, string[]>();
  for (const node of graph.nodes) {
    for (const condition of node.data.activation?.when || []) {
      const list = dependents.get(condition.nodeId) ?? [];
      if (!list.includes(node.id)) list.push(node.id);
      dependents.set(condition.nodeId, list);
    }
  }
  return dependents;
}

function getDirectPerIterationOnlyTargets(
  loopSourceId: string,
  graph: SvelteFlowGraph,
  backEdges: Set<string>,
): Set<string> {
  const perIterTargets = new Set<string>();
  const normalTargets = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.source !== loopSourceId || backEdges.has(getEdgeKey(edge))) continue;
    if (isPerIterationEdge(edge)) perIterTargets.add(edge.target);
    else normalTargets.add(edge.target);
  }
  for (const target of normalTargets) {
    perIterTargets.delete(target);
  }
  return perIterTargets;
}

function collectDownstream(
  seeds: readonly string[],
  graph: SvelteFlowGraph,
  backEdges: Set<string>,
  activationDependents: Map<string, string[]>,
  excluded: ReadonlySet<string>,
): string[] {
  const visited = new Set<string>();
  const queue = [...seeds];
  while (queue.length > 0) {
    const nodeId = queue.shift()!;
    if (visited.has(nodeId) || excluded.has(nodeId)) continue;
    visited.add(nodeId);
    for (const edge of graph.edges) {
      if (edge.source === nodeId && !excluded.has(edge.target) && !backEdges.has(getEdgeKey(edge))) queue.push(edge.target);
    }
    for (const dependentId of activationDependents.get(nodeId) ?? []) {
      if (!excluded.has(dependentId)) queue.push(dependentId);
    }
  }
  return Array.from(visited);
}

/** Nodes reachable from a loop source's explicit re-entry edge, excluding post-loop sinks and direct perIteration leaves. */
function getLoopNodes(
  loopSourceId: string,
  graph: SvelteFlowGraph,
  backEdges: Set<string>,
  outputPathNodes: readonly string[] = [],
  activationDependents: Map<string, string[]> = getActivationDependents(graph),
): string[] {
  const loopTargets = graph.edges
    .filter(edge => edge.source === loopSourceId && backEdges.has(getEdgeKey(edge)))
    .map(edge => edge.target);
  if (loopTargets.length === 0) return [];
  const excluded = new Set<string>([loopSourceId, ...outputPathNodes, ...getDirectPerIterationOnlyTargets(loopSourceId, graph, backEdges)]);
  return collectDownstream(loopTargets, graph, backEdges, activationDependents, excluded);
}

/** Nodes downstream of a loop source via non-loop, non-perIteration edges and activation.when dependencies. */
function getOutputPathNodes(
  loopSourceId: string,
  graph: SvelteFlowGraph,
  backEdges: Set<string>,
  activationDependents: Map<string, string[]> = getActivationDependents(graph),
): string[] {
  const perIterOnlyTargets = getDirectPerIterationOnlyTargets(loopSourceId, graph, backEdges);
  const outputTargets = graph.edges
    .filter(edge => edge.source === loopSourceId && !backEdges.has(getEdgeKey(edge)) && !isPerIterationEdge(edge))
    .map(edge => edge.target);
  for (const dependentId of activationDependents.get(loopSourceId) ?? []) {
    if (!perIterOnlyTargets.has(dependentId)) outputTargets.push(dependentId);
  }
  if (outputTargets.length === 0) return [];
  return collectDownstream(outputTargets, graph, backEdges, activationDependents, new Set([loopSourceId]));
}

/** Leaf/isolated side-effect nodes attached via edge.data.perIteration === true that never touch loop or output nodes. */
function getPerIterationNodes(
  loopSourceId: string,
  graph: SvelteFlowGraph,
  backEdges: Set<string>,
  loopNodes: readonly string[],
  outputPathNodes: readonly string[],
  activationDependents: Map<string, string[]> = getActivationDependents(graph),
): string[] {
  const perIterTargets = graph.edges
    .filter(edge => edge.source === loopSourceId && !backEdges.has(getEdgeKey(edge)) && isPerIterationEdge(edge))
    .map(edge => edge.target);
  if (perIterTargets.length === 0) return [];
  const forbidden = new Set<string>([loopSourceId, ...loopNodes, ...outputPathNodes]);
  const perIterSet = new Set<string>();
  for (const target of perIterTargets) {
    if (forbidden.has(target)) continue;
    const subgraph = new Set<string>();
    const queue = [target];
    let touchesForbidden = false;
    while (queue.length > 0) {
      const nodeId = queue.shift()!;
      if (forbidden.has(nodeId)) { touchesForbidden = true; break; }
      if (subgraph.has(nodeId)) continue;
      subgraph.add(nodeId);
      for (const edge of graph.edges) {
        if (edge.source === nodeId && !backEdges.has(getEdgeKey(edge))) queue.push(edge.target);
      }
      for (const dependentId of activationDependents.get(nodeId) ?? []) queue.push(dependentId);
    }
    if (!touchesForbidden) subgraph.forEach(id => perIterSet.add(id));
  }
  return Array.from(perIterSet);
}

/** @internal Pure queue helper exported for loop-scheduling regression tests. */
export function scheduleLoopIteration(
  executionQueue: string[],
  sortedLoopNodes: string[],
  outputPathNodes: string[],
  loopSourceId: string,
  sortedPerIterationNodes: string[] = [],
): string[] {
  const deferredNodeSet = new Set([
    ...sortedPerIterationNodes,
    ...sortedLoopNodes,
    ...outputPathNodes,
    loopSourceId,
  ]);
  const remainingQueue = executionQueue.filter(id => !deferredNodeSet.has(id));
  return [...sortedPerIterationNodes, ...sortedLoopNodes, loopSourceId, ...remainingQueue];
}

/** @internal Pure queue helper exported for loop-scheduling regression tests. */
export function scheduleAcceptedOutput(
  executionQueue: string[],
  sortedOutputPathNodes: string[],
): string[] {
  const outputPathSet = new Set(sortedOutputPathNodes);
  const remainingQueue = executionQueue.filter(id => !outputPathSet.has(id));
  return [...sortedOutputPathNodes, ...remainingQueue];
}

interface NodeEntriesDelta {
  __mhNodeEntriesDelta: true;
  upsert?: Array<[string, NodeExecutionState]>;
  remove?: string[];
}

type NodeEntriesUpdate = Array<[string, NodeExecutionState]> | NodeEntriesDelta;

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

const Schedule = Annotation.Root({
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

interface ActiveNodeCursor {
  consumedSequence: number;
  uncommittedEventIds: string[];
}

interface PregelScratchpadLike {
  interruptCounter: number;
  resume: unknown[];
  nullResume?: unknown;
  subgraphCounter?: number;
  consumeNullResume?: () => unknown;
}

interface GraphInvocationContext {
  graph: SvelteFlowGraph;
  nodesById: Map<string, SvelteFlowNode>;
  contextData: Record<string, any>;
  eventHandler?: ExecutionEventHandler;
  signal?: AbortSignal;
  durable?: DurableGraphOptions;
  readExecution?: GraphNodeExecution;
  executionState: Map<string, NodeExecutionState>;
  graphState: GraphExecutionState;
  requestId: string;
  topology: CachedGraphTopology;
  checkpointer?: ExecutionCheckpointer;
  correctionError?: NodeInputValidationError;
  callStack: ReadonlySet<string>;
  writeChain: Promise<unknown>;
  activeCursor?: ActiveNodeCursor;
  ancestorUncommittedEventIds: readonly string[];
}

const invocationStorage = new AsyncLocalStorage<GraphInvocationContext>();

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

const sharedDelegatingCheckpointer = new DelegatingCheckpointer();

function buildScheduleGraph() {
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
    // The preceding synchronous checkpoint saved the rejected output and its
    // correction position. Return this attempt's error to the Work Coordinator;
    // its next invocation resumes that position under the existing retry policy.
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
    // Inactive branches perform no node work. Carry their visible skipped
    // state into the next executed node's checkpoint instead of creating a
    // LangGraph execution/write/checkpoint cycle for each inactive node.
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
      // If a loop source is skipped after an earlier iteration deferred its post-loop output path,
      // re-enqueue those deferred output nodes so they are explicitly evaluated (and marked skipped
      // when inactive) instead of disappearing silently without an explicit state.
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
    // Parentage lives in the saved graph/checkpoint records. An occurrence is
    // an opaque, replay-stable identity, not a recursively expanded call path.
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
          return { executionId: record.executionId, status: record.status, graphId: record.definition.graphId,
            waitingReason: record.waitingReason, task: durable.store.task(record.executionId),
            ...(entry.environmentObservation ? { sourceObservation: {
              id: entry.environmentObservation.id,
              sessionId: entry.environmentObservation.sessionId,
              timestamp: entry.environmentObservation.timestamp,
              bodyEvent: entry.environmentObservation.state?.bodyEvent,
            } } : {}),
            canSteer: !resumeError && Boolean(saved.graph.scheduler.eventInputNodeId),
            ...(resumeError ? { resumeError } : {}),
            instruction: entry.userMessage || entry.robotOperatorContext?.plannerDecision?.instruction || '' };
        }),
      task: () => taskUpdate ?? durable.store.task(durable.lease.executionId),
      recordTask: task => { taskUpdate = task; },
      events: () => durable.store.events(durable.lease.executionId),
      pendingEvents: () => durable.store.events(durable.lease.executionId,
        Math.max(durable.store.get(durable.lease.executionId).lastProcessedSequence, cursor.consumedSequence)),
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
            // Isolate unconsumed parent nullResume on a fresh/settled child while preserving subgraphCounter.
            const isolatedScratchpad: PregelScratchpadLike = { ...parentScratchpad, nullResume: undefined };
            parentScratchpad.subgraphCounter = subgraphCounter + 1;
            childConfig = { ...runtimeConfig, configurable: { ...runtimeConfigurable, __pregel_scratchpad: isolatedScratchpad } };
          }
        }
        let child: GraphExecutionState;
        const effectiveChildGraph = durable.store.graphSnapshot(durable.lease.executionId, childInvocationId) ?? childGraph;
        const childTopology = (!savedChild && !durable.afterCheckpoint && !durable.externalChild && !childContext.environmentConversationWork)
          ? getValidatedGraphTopology(effectiveChildGraph)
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
          child = await executeGraph(effectiveChildGraph, childContext, eventHandler, childContext.abortSignal ?? signal, {
            store: durable.store, lease: durable.lease, afterCheckpoint: durable.afterCheckpoint,
            checkpointNamespace: durable.checkpointNamespace,
            config: childConfig, invocationId: childInvocationId,
          });
        }
        if (child.status === 'failed') throw child.error ?? [...child.nodes.values()].find(node => node.error)?.error
          ?? new Error(`Child graph ${effectiveChildGraph.name} failed`);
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
          // If an earlier interrupt's resume token in this node was bypassed on
          // replay (e.g. a node pre-scanned execution.events()), clear stale
          // scratchpad resume entries so LangGraph pauses at this new wait.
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

    // Inject iteration count into context for loop-aware nodes
    // Also add emitEvent for nodes to emit arbitrary events (e.g., Claude CLI streaming)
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

    // Execute the node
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
      const source = sources.length === 1 ? graph.nodes.find(node => node.id === sources[0].source) : undefined;
      const output = source && getNode(source.data.nodeType)?.execution.modelOutput;
      const response = source && output ? readOutputPath(executionState.get(source.id)?.outputs ?? {}, output).value : undefined;
      // Regenerate only an explicitly declared model output that no other
      // consumer has evaluated (including inactive branches). Never change a
      // committed branch decision, rewind an effect, or replay a child.
      const alreadyEvaluated = source && (graph.edges.some(edge => edge.source === source.id
        && edge.target !== nodeId && executionState.has(edge.target))
        || graph.nodes.some(node => node.id !== nodeId && executionState.has(node.id)
          && node.data.activation?.when?.some(condition => condition.nodeId === source.id)));
      if (!source || !output || sources[0].sourceHandle !== output || typeof response !== 'string'
        || alreadyEvaluated || dispatches.length || taskUpdate || cursor.uncommittedEventIds.length || frames.length || observations.length || retainedObservations.length || childIndex) throw error;
      modelFeedback[source.id] = { response, error: error.message, consumerId: nodeId };
      invocation.correctionError = error;
      // The rejected answer remains in earlier immutable checkpoints. This
      // checkpoint records the feedback and the next model occurrence together,
      // so recovery cannot replay a parser against the same rejected answer.
      return { queue: [source.id, nodeId, ...executionQueue], counts: Object.fromEntries(executedCount),
        nodeEntries: buildDelta(), modelFeedback,
        executionTransition: durable ? { transitionId: `${occurrenceId}:validation-feedback` } : undefined };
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
      transitionId: occurrenceId, dispatches, processedEventIds: transitionProcessedEventIds, frames, observations, retainedObservations, ...(taskUpdate ? { task: taskUpdate } : {}),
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
    // Only the declared input tail runs again. The earlier decisions, effects
    // and result interpretation retain their immutable checkpointed outputs.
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

type CompiledScheduleProgram = ReturnType<ReturnType<typeof buildScheduleGraph>['compile']>;

interface StaticInputEdgeDescriptor {
  edge: SvelteFlowEdge;
  edgeId: string;
  input: string;
  output: string;
  sourceId: string;
  sourceNodeType: string;
  sourceName?: string;
  sourceDescription?: string;
  outputDescription?: string;
  kind: string;
}

interface StaticNodeDescriptor {
  id: string;
  type: string;
  name?: string;
  description?: string;
  inputs: StaticInputEdgeDescriptor[];
}

interface CachedGraphTopology {
  topologyHash: string;
  backEdges: Set<string>;
  executionOrder: string[];
  incomingEdgesByNode: Map<string, SvelteFlowEdge[]>;
  staticNodeMetaById: Map<string, StaticNodeDescriptor>;
  nodeTypes: Set<string>;
  validatedGraphHashes: Set<string>;
  inlineLeafEligible: boolean;
  outgoingLoopEdgesByNode: Map<string, SvelteFlowEdge[]>;
  loopNodesBySource: Map<string, string[]>;
  outputPathNodesBySource: Map<string, string[]>;
  perIterationNodesBySource: Map<string, string[]>;
  directProgram: CompiledScheduleProgram;
  durableProgram: CompiledScheduleProgram;
}

/** Proven zero-wait deterministic leaf node types eligible for atomic inline child execution. */
const ZERO_WAIT_LEAF_NODE_TYPES = new Set<string>([
  'environment_conversation_result', 'conversation_buffer', 'memory_capture',
  'environment_send_text', 'stream_writer', 'tts',
  'inner_dialogue_buffer', 'inner_dialogue_saver', 'image_output',
  'robot_status_out', 'text_input', 'thinking_stripper',
]);

const COMPILED_TOPOLOGY_CACHE_LIMIT = 256;
const compiledTopologyCache = new Map<string, CachedGraphTopology>();
let compiledTopologyHits = 0;
let compiledTopologyCompilations = 0;

/** @internal Read-only cache statistics for topology caching regression tests. */
export function getCompiledTopologyCacheStats(): { size: number; hits: number; compilations: number } {
  return { size: compiledTopologyCache.size, hits: compiledTopologyHits, compilations: compiledTopologyCompilations };
}

function graphTopologyHash(graph: SvelteFlowGraph): string {
  return contentHash({
    name: graph.name,
    scheduler: graph.scheduler,
    nodes: graph.nodes.map(node => ({ id: node.id, nodeType: node.data.nodeType, muted: Boolean(node.data.muted), activation: node.data.activation })),
    edges: graph.edges.map(edge => ({ id: edge.id, source: edge.source, target: edge.target, sourceHandle: edge.sourceHandle, targetHandle: edge.targetHandle, data: edge.data })),
  });
}

function getValidatedGraphTopology(graph: SvelteFlowGraph): CachedGraphTopology {
  if (!graph || typeof graph !== 'object' || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges) || !graph.scheduler || typeof graph.scheduler !== 'object') {
    validateSvelteFlowGraph(graph);
  }
  const topologyHash = graphTopologyHash(graph);
  const validationHash = contentHash({ version: graph.version, format: graph.format, scheduler: graph.scheduler, nodes: graph.nodes, edges: graph.edges });
  const cached = compiledTopologyCache.get(topologyHash);
  if (cached) {
    let allRegistered = true;
    for (const nodeType of cached.nodeTypes) {
      if (!getNode(nodeType)) { allRegistered = false; break; }
    }
    if (!allRegistered || !cached.validatedGraphHashes.has(validationHash)) {
      validateSvelteFlowGraph(graph);
      if (cached.validatedGraphHashes.size >= 32) {
        const oldest = cached.validatedGraphHashes.values().next().value;
        if (oldest !== undefined) cached.validatedGraphHashes.delete(oldest);
      }
      cached.validatedGraphHashes.add(validationHash);
    }
    compiledTopologyHits += 1;
    return cached;
  }

  validateSvelteFlowGraph(graph);
  const backEdges = identifyBackEdges(graph);
  const executionOrder = topologicalSort(graph);
  const incomingEdgesByNode = new Map<string, SvelteFlowEdge[]>();
  const outgoingLoopEdgesByNode = new Map<string, SvelteFlowEdge[]>();
  const loopNodesBySource = new Map<string, string[]>();
  const outputPathNodesBySource = new Map<string, string[]>();
  const perIterationNodesBySource = new Map<string, string[]>();
  const nodeById = new Map<string, SvelteFlowNode>(graph.nodes.map(n => [n.id, n]));
  const nodeTypes = new Set<string>(graph.nodes.map(n => n.data.nodeType));

  for (const edge of graph.edges) {
    const incoming = incomingEdgesByNode.get(edge.target) ?? [];
    incoming.push(edge);
    incomingEdgesByNode.set(edge.target, incoming);
    if (edge.data?.loop === true) {
      const list = outgoingLoopEdgesByNode.get(edge.source) ?? [];
      list.push(edge);
      outgoingLoopEdgesByNode.set(edge.source, list);
    }
  }

  const staticNodeMetaById = new Map<string, StaticNodeDescriptor>();
  for (const node of graph.nodes) {
    const def = getNode(node.data.nodeType);
    const incoming = incomingEdgesByNode.get(node.id) ?? [];
    staticNodeMetaById.set(node.id, {
      id: node.id,
      type: node.data.nodeType,
      name: def?.name,
      description: def?.description,
      inputs: incoming.map(edge => {
        const source = nodeById.get(edge.source)!;
        const sourceDef = getNode(source.data.nodeType);
        const outputName = edge.sourceHandle.split('.')[0];
        return {
          edge, edgeId: edge.id, input: edge.targetHandle, output: edge.sourceHandle,
          sourceId: source.id, sourceNodeType: source.data.nodeType,
          sourceName: sourceDef?.name, sourceDescription: sourceDef?.description,
          outputDescription: sourceDef?.outputs.find(slot => slot.name === outputName)?.description,
          kind: edge.data?.kind ?? 'data',
        };
      }),
    });
  }

  const inlineLeafEligible = backEdges.size === 0
    && !graph.scheduler.eventInputNodeId
    && graph.nodes.every(node => {
      const def = getNode(node.data.nodeType);
      return Boolean(def && !def.execution.modelOutput && !def.execution.eventInput && ZERO_WAIT_LEAF_NODE_TYPES.has(def.id));
    });

  const activationDependents = getActivationDependents(graph);
  for (const loopSourceId of outgoingLoopEdgesByNode.keys()) {
    const outputPathNodes = getOutputPathNodes(loopSourceId, graph, backEdges, activationDependents);
    const loopNodes = getLoopNodes(loopSourceId, graph, backEdges, outputPathNodes, activationDependents);
    const loopNodeSet = new Set(loopNodes);
    const sortedLoopNodes = executionOrder.filter(id => loopNodeSet.has(id));
    const perIterationNodes = getPerIterationNodes(loopSourceId, graph, backEdges, sortedLoopNodes, outputPathNodes, activationDependents);
    const perIterationSet = new Set(perIterationNodes);
    loopNodesBySource.set(loopSourceId, sortedLoopNodes);
    outputPathNodesBySource.set(loopSourceId, outputPathNodes);
    perIterationNodesBySource.set(loopSourceId, executionOrder.filter(id => perIterationSet.has(id)));
  }

  const directProgram = buildScheduleGraph().compile();
  const durableProgram = buildScheduleGraph().compile({ checkpointer: sharedDelegatingCheckpointer });
  compiledTopologyCompilations += 1;

  const entry: CachedGraphTopology = {
    topologyHash, backEdges, executionOrder, incomingEdgesByNode, staticNodeMetaById,
    nodeTypes, validatedGraphHashes: new Set([validationHash]), inlineLeafEligible,
    outgoingLoopEdgesByNode, loopNodesBySource, outputPathNodesBySource, perIterationNodesBySource,
    directProgram, durableProgram,
  };
  if (compiledTopologyCache.size >= COMPILED_TOPOLOGY_CACHE_LIMIT) {
    const oldestKey = compiledTopologyCache.keys().next().value;
    if (oldestKey !== undefined) compiledTopologyCache.delete(oldestKey);
  }
  compiledTopologyCache.set(topologyHash, entry);
  return entry;
}

/**
 * Execute a proven zero-wait deterministic leaf child graph inline under the
 * parent node's single atomic checkpoint transaction (e.g. deliver-reply ->
 * environment-conversation-mode.json), avoiding redundant per-node SQLite
 * checkpoints and macrotask yields while preserving pinGraph, dispatches,
 * occurrenceId idempotency, and event/trace reporting.
 */
async function executeInlineLeafChildGraph(params: {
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
    nodes: executionState, startTime: Date.now(), status: 'running',
    executionId: durable.lease.executionId, executedGraph: childGraph,
  };
  const requestId = childContext.requestId || generateRequestId();
  const { sessionId, userId } = childContext;
  writeGraphTrace({ timestamp: new Date().toISOString(), mode: childGraph.cognitiveMode, graph: childGraph.name, sessionId, requestId, status: 'started' });
  eventBus.emit('graph', EventTypes.GRAPH_EXECUTION_STARTED, {
    graphName: childGraph.name, graphVersion: childGraph.version,
    nodeCount: childGraph.nodes.length, edgeCount: childGraph.edges.length, cognitiveMode: childGraph.cognitiveMode,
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
        ...childContext, abortSignal: signal, graphExecution: childNodeExecution, _graphExecutorIteration: 1,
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
  const topology = getValidatedGraphTopology(graph);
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

  // Generate request ID for tracing if not provided
  const requestId = contextData.requestId || generateRequestId();
  const sessionId = contextData.sessionId;
  const userId = contextData.userId;

  // Write trace start and publish to event bus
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
      // This is the existing saved graph loop bound, not an additional behavior limit.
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
      // A queue receipt wakes an execution; its event may already have been read
      // by this waiting node. The saved interrupt identifies the next event needed.
      let resultState = previous?.tasks.some(task => task.interrupts?.length)
        ? previous.values as typeof Schedule.State
        : await program.invoke((durable?.resume || durable?.resumeEventId) && hasSavedCheckpoint ? null : {
        queue: executionOrder, counts: {}, nodeEntries: [], modelFeedback: {}, contextSnapshot: durable ? graphContextSnapshot(contextData) : {},
        startedAt: graphState.startTime, executionTransition: durable?.initialTransition, processedSequence: initialProcessedSequence,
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

    // Log execution summary
    const duration = graphState.endTime - graphState.startTime;
    const totalExecutions = Array.from(executedCount.values()).reduce((a, b) => a + b, 0);
    const skippedNodes = Array.from(executionState.values()).filter(node => node.status === 'skipped').length;
    log.info(`COMPLETE: ${totalExecutions} executions, ${skippedNodes} skipped in ${duration}ms`);

    // Show iteration counts for looped nodes
    const loopedNodes = Array.from(executedCount.entries()).filter(([_, count]) => count > 1);
    if (loopedNodes.length > 0) {
      log.info(`   Iterations: ${loopedNodes.map(([id, count]) => `node${id}x${count}`).join(', ')}`);
    }

    // Write trace completion and publish to event bus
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
    // Child failures retain their original error through the call chain. Only
    // the invoked root reports it to the terminal, and preemption is not a fault.
    if ((!durable?.invocationId || durable.externalChild) && !interrupted) {
      console.error(`[GraphExecutor] ${graph.name} failed at node ${graphState.currentNodeId ?? 'entry'}:`, error);
    }

    // Write trace failure and publish to event bus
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

/** Node output info for getGraphOutput priority selection */
type NodeOutputInfo = { id: string; outputs: Record<string, any> };

/** Get the final output from a graph execution (explicit output > stream_writer > response/output > last completed). */
export function getGraphOutput(state: GraphExecutionState): Record<string, any> | null {
  let explicitOutputNode: NodeOutputInfo | null = null;
  let writerNode: NodeOutputInfo | null = null;
  let responseNode: NodeOutputInfo | null = null;
  let lastCompletedNode: NodeOutputInfo | null = null;

  for (const [nodeId, nodeState] of state.nodes) {
    if (nodeState.status !== 'completed' || !nodeState.outputs) continue;
    if (nodeState.definition?.isOutputNode) explicitOutputNode = { id: nodeId, outputs: nodeState.outputs };
    if (nodeState.definition?.type === 'stream_writer') writerNode = { id: nodeId, outputs: nodeState.outputs };
    if (nodeState.outputs.output !== undefined || nodeState.outputs.response !== undefined) responseNode = { id: nodeId, outputs: nodeState.outputs };
    lastCompletedNode = { id: nodeId, outputs: nodeState.outputs };
  }

  const selected: NodeOutputInfo | null = explicitOutputNode || writerNode || responseNode || lastCompletedNode;
  log.debug('[getGraphOutput] Selected output:', selected?.id ?? null);
  return selected?.outputs ?? null;
}

/** Format execution state for debugging. */
export function formatExecutionState(state: GraphExecutionState): string {
  const lines = [
    `Graph Execution (${state.status})`,
    `Duration: ${state.endTime ? state.endTime - state.startTime : 'ongoing'}ms`,
    '',
    'Nodes:',
  ];
  state.nodes.forEach((nodeState, nodeId) => {
    const duration = nodeState.endTime && nodeState.startTime ? nodeState.endTime - nodeState.startTime : 'N/A';
    lines.push(`  ${nodeId}: ${nodeState.status} (${duration}ms)`);
    if (nodeState.error) lines.push(`    Error: ${nodeState.error.message}`);
    if (nodeState.skipReason) lines.push(`    Skip reason: ${nodeState.skipReason}`);
  });
  return lines.join('\n');
}
