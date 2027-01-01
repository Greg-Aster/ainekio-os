/**
 * Graph Executor — Shared Types, Error Helpers, and Output Formatting
 */

import type {
  SvelteFlowGraph,
  SvelteFlowNode,
  SvelteFlowEdge,
} from './cognitive-graph-schema.js';
import { createLogger } from '../system/logger.js';
import type { ExecutionCheckpointer } from '../durable-execution/checkpointer.js';
import type { DurableGraphOptions, GraphNodeExecution } from '../durable-execution/graph-contract.js';
import type { NodeInputValidationError } from '../nodes/types.js';

const log = createLogger('graph-pipeline');

export function formatThrownError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function normalizeThrownError(error: unknown): Error {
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

export interface NodeReadiness {
  ready: boolean;
  inputs: Record<string, any>;
  reason?: string;
}

export interface NodeEntriesDelta {
  __mhNodeEntriesDelta: true;
  upsert?: Array<[string, NodeExecutionState]>;
  remove?: string[];
}

export type NodeEntriesUpdate = Array<[string, NodeExecutionState]> | NodeEntriesDelta;

export interface ActiveNodeCursor {
  consumedSequence: number;
  uncommittedEventIds: string[];
}

export interface PregelScratchpadLike {
  interruptCounter: number;
  resume: unknown[];
  nullResume?: unknown;
  subgraphCounter?: number;
  consumeNullResume?: () => unknown;
}

export interface StaticInputEdgeDescriptor {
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

export interface StaticNodeDescriptor {
  id: string;
  type: string;
  name?: string;
  description?: string;
  inputs: StaticInputEdgeDescriptor[];
}

export interface CachedGraphTopology<TProgram = any> {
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
  directProgram: TProgram;
  durableProgram: TProgram;
}

export interface GraphInvocationContext {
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
