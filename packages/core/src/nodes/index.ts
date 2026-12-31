/**
 * Node Registry
 *
 * Central registry that collects all node definitions and provides
 * lookup utilities for both frontend (schemas) and backend (executors).
 *
 * This follows the industry standard pattern from ComfyUI/Node-RED:
 * - Each node is a self-contained file with schema + executor
 * - Categories are organized in subdirectories
 * - This index auto-collects and exports everything
 */

import type { NodeDefinition, NodeSchema, NodeExecutor } from './types.js';
import { extractSchema, isNodeDefinition, materializeNodeProperties } from './types.js';
import { registerNodeContractResolver } from '../durable-execution/runtime-hooks.js';
import { registerEnvironmentToolsWorkHandler } from './environment/work-handlers.js';
import { validateSvelteFlowGraph } from '../graph/cognitive-graph-schema.js';

// Re-export types
export * from './types.js';
export { isPlanningDelegation } from '../environment-interface/task-selection.js';
export { environmentActionParserNode } from './environment/action-parser.node.js';
export {
  parseEnvironmentIntentRouting,
  ENVIRONMENT_REQUEST_INTENT_JSON_SCHEMA,
  parseAutonomyContext,
  AUTONOMY_CONTEXT_JSON_SCHEMA,
  parseSlimTriageOutput,
  SLIM_TRIAGE_JSON_SCHEMA,
  SLIM_TRIAGE_SYSTEM_HEADER,
} from './llm/orchestrator-llm.node.js';
export {
  parseDesireCandidates,
  parseReinforcementResponse,
  validateCandidateSources,
} from './agency/desire-generation.node.js';
export type { DesireReinforcementDecision } from './agency/desire-generation.node.js';
export { parseFeasibilityResponse } from './agency/desire-feasibility.node.js';
export type { DesireFeasibilityResult } from './agency/desire-feasibility.node.js';
export {
  parseDesireCheckinEvaluation,
  validateDesireCheckinEvaluation,
} from './agency/desire-checkin-evaluator.node.js';
export type { DesireCheckinEvaluation } from './agency/desire-checkin-evaluator.node.js';

// ============================================================================
// IMPORT ALL NODE CATEGORIES
// ============================================================================

// Input nodes
import * as inputNodes from './input/index.js';

// Output nodes
import * as outputNodes from './output/index.js';

// Context nodes
import * as contextNodes from './context/index.js';

// Environment interface nodes
import * as environmentNodes from './environment/index.js';

// LLM nodes
import * as llmNodes from './llm/index.js';

// Control flow nodes
import * as controlFlowNodes from './control-flow/index.js';

// Agent nodes
import * as agentNodes from './agent/index.js';

// Utility nodes
import * as utilityNodes from './utility/index.js';

// Persona nodes
import * as personaNodes from './persona/index.js';

// Thought nodes
import * as thoughtNodes from './thought/index.js';

// Dreamer nodes
import * as dreamerNodes from './dreamer/index.js';

// Curiosity nodes
import * as curiosityNodes from './curiosity/index.js';

// Curator nodes
import * as curatorNodes from './curator/index.js';

// Agency nodes
import * as agencyNodes from './agency/index.js';

// Cognitive nodes
import * as cognitiveNodes from './cognitive/index.js';

// Memory nodes
import * as memoryNodes from './memory/index.js';

// Active Operator nodes
import * as activeOperatorNodes from './active-operator/index.js';

// Robot Operator nodes
import * as robotOperatorNodes from './robot-operator/index.js';

// Robot Status nodes
import * as robotStatusNodes from './robot-status/index.js';

// Response Pipeline nodes
import * as responseNodes from './response/index.js';

// Tool Capability nodes (Scope 4)
import * as toolNodes from './tools/index.js';

// ============================================================================
// COLLECT ALL NODES
// ============================================================================

function collectNodes(...modules: Record<string, unknown>[]): NodeDefinition[] {
  const nodes: NodeDefinition[] = [];
  for (const mod of modules) {
    for (const exported of Object.values(mod)) {
      if (isNodeDefinition(exported)) {
        nodes.push(exported);
      }
    }
  }
  return nodes;
}

/**
 * All registered node definitions
 */
export const allNodes: NodeDefinition[] = collectNodes(
  inputNodes,
  outputNodes,
  contextNodes,
  environmentNodes,
  llmNodes,
  controlFlowNodes,
  agentNodes,
  utilityNodes,
  personaNodes,
  thoughtNodes,
  dreamerNodes,
  curiosityNodes,
  curatorNodes,
  agencyNodes,
  cognitiveNodes,
  memoryNodes,
  activeOperatorNodes,
  robotOperatorNodes,
  robotStatusNodes,
  responseNodes,
  toolNodes,
);

// ============================================================================
// REGISTRY MAPS
// ============================================================================

/**
 * Map of node ID to full definition
 */
export const nodeRegistry: Map<string, NodeDefinition> = new Map();

/**
 * Map of node ID to executor function
 */
export const nodeExecutors: Map<string, NodeExecutor> = new Map();

/**
 * Map of node ID to schema (for frontend)
 */
export const nodeSchemas: Map<string, NodeSchema> = new Map();

// Populate registries
for (const node of allNodes) {
  nodeRegistry.set(node.id, node);
  nodeExecutors.set(node.id, node.execute);
  nodeSchemas.set(node.id, extractSchema(node));

  // Register aliases
  if (node.aliases) {
    for (const alias of node.aliases) {
      nodeRegistry.set(alias, node);
      nodeExecutors.set(alias, node.execute);
      nodeSchemas.set(alias, extractSchema(node));
    }
  }
}

// ============================================================================
// LOOKUP FUNCTIONS
// ============================================================================

/**
 * Strip any category prefix from node ID (e.g., "agency/desire_loader" → "desire_loader")
 */
function stripPrefix(id: string): string {
  return id.replace(/^[a-z_]+\//, '');
}

/**
 * Get a node definition by ID
 */
export function getNode(id: string): NodeDefinition | undefined {
  const cleanId = stripPrefix(id);
  return nodeRegistry.get(cleanId);
}

/**
 * Get a node executor by ID
 * Compatible with the old getNodeExecutor() function signature
 */
export function getNodeExecutor(nodeType: string): NodeExecutor | null {
  const cleanType = stripPrefix(nodeType);
  return nodeExecutors.get(cleanType) ?? null;
}

/**
 * Get a node schema by ID (for frontend)
 */
export function getNodeSchema(id: string): NodeSchema | undefined {
  const cleanId = stripPrefix(id);
  return nodeSchemas.get(cleanId);
}

/**
 * Get all node schemas as an array (for frontend palette)
 */
export function getAllSchemas(): NodeSchema[] {
  return allNodes.map(node => extractSchema(node));
}

/**
 * Get all node definitions
 */
export function getAllNodes(): NodeDefinition[] {
  return allNodes;
}

/**
 * Get nodes by category
 */
export function getNodesByCategory(category: string): NodeDefinition[] {
  return allNodes.filter((node) => node.category === category);
}

/**
 * Check if a node type exists
 */
export function hasNode(id: string): boolean {
  const cleanId = stripPrefix(id);
  return nodeRegistry.has(cleanId);
}

registerNodeContractResolver({
  getNode,
  materializeNodeProperties,
  validateGraph: validateSvelteFlowGraph,
});
registerEnvironmentToolsWorkHandler();


// ============================================================================
// DEBUG / INSPECTION
// ============================================================================

/**
 * Get registry statistics
 */
export function getRegistryStats(): {
  totalNodes: number;
  byCategory: Record<string, number>;
  withAliases: number;
  deprecated: number;
} {
  const byCategory: Record<string, number> = {};
  let withAliases = 0;
  let deprecated = 0;

  for (const node of allNodes) {
    byCategory[node.category] = (byCategory[node.category] || 0) + 1;
    if (node.aliases?.length) withAliases++;
    if (node.deprecated) deprecated++;
  }

  return {
    totalNodes: allNodes.length,
    byCategory,
    withAliases,
    deprecated,
  };
}
