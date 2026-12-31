/**
 * Pure leaf registry for domain-provided durable-execution runtime hooks
 * (dependency inversion).
 *
 * IMPORTANT: Keep this module strictly type-only (`import type` only, zero
 * runtime imports) so domain modules (`nodes/index.ts`,
 * `environment-interface/store.ts`, `coordinator/register-domain-handlers.ts`)
 * can register hooks during module initialization without ESM circular-init or
 * TDZ issues.
 */

import type { QueuedTask } from '../queue/types.js';
import type { UnifiedQueueManager } from '../queue/unified-queue-manager.js';
import type { SvelteFlowGraph } from '../graph/cognitive-graph-schema.js';

export interface ExecutableNodeContract {
  id: string;
  version?: string;
  inputs: unknown;
  outputs: unknown;
  execution: {
    activation?: unknown;
    requiredInputs?: unknown;
  };
  propertySchemas?: Record<string, any>;
  properties?: Record<string, any>;
}

export interface NodeContractResolver {
  getNode(nodeType: string): ExecutableNodeContract | undefined;
  materializeNodeProperties(
    node: Pick<ExecutableNodeContract, 'properties' | 'propertySchemas'>,
    overrides?: Record<string, any>,
  ): Record<string, any>;
  validateGraph(graph: unknown): SvelteFlowGraph;
}

export interface EnvironmentTextStreamRequest {
  id?: string;
  sessionId?: string;
  text: string;
  role?: 'assistant' | 'user' | 'system';
  source?: string;
  cognitiveMode?: string;
  executionId?: string;
  timestamp?: string;
}

export type EnvironmentTextStreamSink = (input: EnvironmentTextStreamRequest) => unknown;

export type VisualReadReconciler = (task: QueuedTask, manager: UnifiedQueueManager) => void;

let nodeContractResolver: NodeContractResolver | null = null;
let environmentTextStreamSink: EnvironmentTextStreamSink | null = null;
let visualReadReconciler: VisualReadReconciler | null = null;

export function registerNodeContractResolver(resolver: NodeContractResolver): void {
  nodeContractResolver = resolver;
}

export function getNodeContractResolver(): NodeContractResolver | null {
  return nodeContractResolver;
}

export function registerEnvironmentTextStreamSink(sink: EnvironmentTextStreamSink): void {
  environmentTextStreamSink = sink;
}

export function getEnvironmentTextStreamSink(): EnvironmentTextStreamSink | null {
  return environmentTextStreamSink;
}

export function registerVisualReadReconciler(reconciler: VisualReadReconciler): void {
  visualReadReconciler = reconciler;
}

export function getVisualReadReconciler(): VisualReadReconciler | null {
  return visualReadReconciler;
}
