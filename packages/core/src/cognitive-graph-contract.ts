/**
 * Browser-safe cognitive graph contracts.
 *
 * This module has no runtime dependencies so editors and the engine share one
 * persisted contract and one set of defaults.
 */

/** The actual saved entry presented by a streamed graph response. */
export interface ResponseEntryReference {
  mode: 'conversation' | 'inner';
  id: string;
}

export type GraphConditionValue = string | number | boolean | null;

/** Tests one output without treating false, zero, or empty strings as absent. */
export interface GraphOutputCondition {
  output: string;
  equals?: GraphConditionValue;
  notEquals?: GraphConditionValue;
  truthy?: boolean;
}

export interface GraphNodeActivation {
  mode?: 'required-inputs' | 'any-input' | 'always';
  requiredInputs?: string[];
  /** All conditions must match before this node is eligible to run. */
  when?: Array<GraphOutputCondition & { nodeId: string }>;
}

export type GraphExecutionMode = 'superstep-graph' | 'capability-loop';

/** Canonical Zone-0 tool ordering shared by Core capability resolution and the browser inspector. */
export const CANONICAL_EMBODIED_TOOL_NAMES = [
  'sense_environment',
  'move_body',
  'control_posture_or_expression',
  'speak_aloud',
  'delegate_operator',
  'complete_or_park_objective',
] as const;

export type CanonicalEmbodiedToolName = (typeof CANONICAL_EMBODIED_TOOL_NAMES)[number];

export interface GraphSchedulerContract {
  version: 1;
  activation: 'demand';
  skippedState: 'explicit';
  sideEffectOrder: 'serial-topological';
  /** 0 permits an ongoing event-driven behavior; positive values bound graph loops. */
  maxLoopIterations: number;
  /** Explicit input tail to resume when new input arrives as this invocation finishes. */
  eventInputNodeId?: string;
  /** Execution runtime mode; defaults to 'superstep-graph' when omitted. */
  executionMode?: GraphExecutionMode;
}

export function resolveGraphExecutionMode(
  scheduler?: Pick<GraphSchedulerContract, 'executionMode'> | null,
): GraphExecutionMode {
  return scheduler?.executionMode === 'capability-loop' ? 'capability-loop' : 'superstep-graph';
}

export const DEFAULT_GRAPH_SCHEDULER: GraphSchedulerContract = {
  version: 1,
  activation: 'demand',
  skippedState: 'explicit',
  sideEffectOrder: 'serial-topological',
  maxLoopIterations: 5,
};
