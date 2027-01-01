/**
 * Graph Executor — Topology Analysis, Readiness, Loop Scheduling & Caching
 */

import {
  validateSvelteFlowGraph,
  type GraphOutputCondition,
  type SvelteFlowGraph,
  type SvelteFlowNode,
  type SvelteFlowEdge,
} from './cognitive-graph-schema.js';
import { getNode } from '../nodes/index.js';
import { contentHash } from '../durable-execution/store.js';
import type {
  CachedGraphTopology,
  NodeExecutionState,
  NodeReadiness,
  StaticNodeDescriptor,
} from './graph-executor-types.js';

function getEdgeKey(edge: SvelteFlowEdge): string {
  return edge.id;
}

export function identifyBackEdges(graph: SvelteFlowGraph): Set<string> {
  return new Set(
    graph.edges.filter(edge => edge.data?.loop === true).map(getEdgeKey),
  );
}

/** Topological sort for execution order, excluding explicit loop back-edges. */
export function topologicalSort(graph: SvelteFlowGraph): string[] {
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

export function isEdgeActive(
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

export function getNodeReadiness(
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

function isPerIterationEdge(edge: SvelteFlowEdge): boolean {
  return edge.data?.perIteration === true;
}

export function getActivationDependents(graph: SvelteFlowGraph): Map<string, string[]> {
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

export function getValidatedGraphTopology<TProgram>(
  graph: SvelteFlowGraph,
  compilePrograms: () => { directProgram: TProgram; durableProgram: TProgram },
): CachedGraphTopology<TProgram> {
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
    return cached as CachedGraphTopology<TProgram>;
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

  const { directProgram, durableProgram } = compilePrograms();
  compiledTopologyCompilations += 1;

  const entry: CachedGraphTopology<TProgram> = {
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
