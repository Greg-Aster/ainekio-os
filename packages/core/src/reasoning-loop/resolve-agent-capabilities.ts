/**
 * Minimal, zero-framework Scope 4 capability resolver for cognitive graphs.
 *
 * Purely inspects any loaded SvelteFlowGraph (both existing `environment-mode.json`
 * and declarative Scope 4 capability-connected graphs) and produces an immutable,
 * Owner-inspectable capability snapshot with canonical KV-cache-stable tool ordering.
 */

import { createHash } from 'node:crypto';
import type { SvelteFlowGraph, SvelteFlowNode } from '../graph/cognitive-graph-schema.js';
import { canonicalJSON } from '../durable-execution/store.js';
import { EMBODIED_NATIVE_TOOLS } from '../environment-interface/tool-loop.js';
import { CANONICAL_TOOL_LOOP_TOOL_NAMES, matchesToolLoopToolContract } from '../persona/persona-lora-lifecycle.js';
import type { ProviderToolDefinition } from '../providers/types.js';

export type ToolDefinition = ProviderToolDefinition;

export interface ResolvedModelConfig {
  readonly nodeId: string;
  readonly label: string;
  readonly role: string;
  readonly temperature: number;
  readonly maxTokens: number;
  readonly repeatPenalty: number;
  readonly cachePrompt: boolean;
  readonly enableThinkingDefault: boolean;
}

export interface ResolvedHistoryPolicy {
  readonly nodeId: string;
  readonly mode: string;
  readonly limit: number;
  readonly blockStride: number;
  readonly includeInnerDialogue: boolean;
}

export interface ResolvedContextSource {
  readonly nodeId: string;
  readonly nodeType: string;
  readonly label: string;
  readonly zone: 'prefix' | 'turn_envelope';
  readonly properties: Readonly<Record<string, unknown>>;
}

export interface ResolvedOutputsConfig {
  readonly conversationTts: { readonly enabled: boolean; readonly muted: boolean; readonly nodeId?: string };
  readonly thoughtTts: { readonly enabled: boolean; readonly muted: boolean; readonly nodeId?: string };
  readonly conversationBuffer: boolean;
  readonly episodicMemory: boolean;
  readonly innerDialogue: boolean;
  readonly imageOutput: { readonly enabled: boolean; readonly showDetections: boolean; readonly showDepth: boolean };
  readonly robotStatus: boolean;
}

export interface ResolvedAgentCapabilities {
  readonly model: ResolvedModelConfig;
  readonly historyPolicy: ResolvedHistoryPolicy | null;
  readonly contextSources: readonly ResolvedContextSource[];
  readonly tools: readonly ToolDefinition[];
  readonly toolNames: readonly string[];
  readonly matchesToolLoopContract: boolean;
  readonly outputs: ResolvedOutputsConfig;
  readonly kvPrefixFingerprint: string;
}

const CANONICAL_TOOL_RANK = new Map<string, number>(CANONICAL_TOOL_LOOP_TOOL_NAMES.map((name, i) => [name, i]));
const CANONICAL_TOOL_REGISTRY = new Map<string, ToolDefinition>(EMBODIED_NATIVE_TOOLS.map(t => [t.function.name, t]));
const PREFIX_ZONE_TYPES = new Set(['conversation_history', 'environment_context_builder', 'persona_loader', 'persona_formatter', 'system_prompt']);

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value);
    for (const child of Object.values(value as Record<string, unknown>)) deepFreeze(child);
  }
  return value;
}

function isNodeMuted(node: SvelteFlowNode): boolean {
  return node.data.muted === true || node.data.properties?.muted === true;
}

function normalizeNodeType(nodeType: string | undefined): string {
  return typeof nodeType === 'string' ? nodeType.replace(/^[a-z_]+\//, '') : '';
}

function getToolCapabilityName(node: SvelteFlowNode): string | undefined {
  const raw = (node.data as Record<string, unknown>).toolName ?? node.data.properties?.toolName
    ?? (node.data.properties?.toolDefinition as ToolDefinition | undefined)?.function?.name;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

function isToolCapabilityNode(node: SvelteFlowNode): boolean {
  return Boolean(getToolCapabilityName(node) || normalizeNodeType(node.data.nodeType) === 'tool_capability' || node.type === 'toolNode');
}

function selectModelNode(graph: SvelteFlowGraph): SvelteFlowNode {
  const active = graph.nodes.filter(n => !isNodeMuted(n));
  const pick = (pool: SvelteFlowNode[]) =>
    pool.find(n => n.data.nodeType === 'model_router')
    ?? pool.find(n => n.type === 'llmNode')
    ?? pool.find(n => n.data.nodeType === 'orchestrator_llm');
  const found = pick(active) ?? pick(graph.nodes);
  if (!found) throw new Error(`Graph "${graph.name}" has no model node for capability resolution`);
  return found;
}

function traverseGraph(
  graph: SvelteFlowGraph,
  rootId: string,
  direction: 'upstream' | 'downstream',
): Set<string> {
  const nodesById = new Map(graph.nodes.map(n => [n.id, n]));
  const adj = new Map<string, string[]>();
  const add = (from: string, to: string) => {
    const list = adj.get(from) ?? [];
    if (!list.includes(to)) list.push(to);
    adj.set(from, list);
  };
  for (const edge of graph.edges) {
    if (edge.data?.loop === true) continue;
    if (direction === 'upstream') add(edge.target, edge.source);
    else add(edge.source, edge.target);
  }
  if (direction === 'downstream') {
    for (const node of graph.nodes) {
      for (const cond of node.data.activation?.when ?? []) add(cond.nodeId, node.id);
    }
  }
  const visited = new Set<string>();
  const queue = [...(adj.get(rootId) ?? [])];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id) || id === rootId) continue;
    const node = nodesById.get(id);
    if (!node) continue;
    const muted = isNodeMuted(node);
    // Downstream retains muted terminal leaves (e.g. muted TTS) without walking past muted intermediates.
    if (muted && direction === 'upstream') continue;
    visited.add(id);
    if (muted) continue;
    for (const next of adj.get(id) ?? []) queue.push(next);
  }
  return visited;
}

function resolveToolDef(name: string, node?: SvelteFlowNode): ToolDefinition | null {
  const custom = node?.data.properties?.toolDefinition as ToolDefinition | undefined;
  if (custom?.type === 'function' && typeof custom.function?.name === 'string') return structuredClone(custom);
  const customJson = node?.data.properties?.customSchemaJson;
  if (typeof customJson === 'string' && customJson.trim()) {
    try {
      const parsed = JSON.parse(customJson) as ToolDefinition;
      if (parsed?.type === 'function' && typeof parsed.function?.name === 'string') return parsed;
    } catch {
      // Fall through to canonical registry lookup if customSchemaJson is invalid.
    }
  }
  const canonical = CANONICAL_TOOL_REGISTRY.get(name);
  return canonical ? structuredClone(canonical) : null;
}

function sortToolsCanonically(tools: ToolDefinition[]): ToolDefinition[] {
  const deduped = new Map<string, ToolDefinition>();
  for (const tool of tools) if (!deduped.has(tool.function.name)) deduped.set(tool.function.name, tool);
  return [...deduped.values()].sort((a, b) => {
    const ra = CANONICAL_TOOL_RANK.get(a.function.name);
    const rb = CANONICAL_TOOL_RANK.get(b.function.name);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return a.function.name.localeCompare(b.function.name);
  });
}

function resolveTools(graph: SvelteFlowGraph, modelNode: SvelteFlowNode, upstreamIds: Set<string>, downstreamIds: Set<string>): ToolDefinition[] {
  const allToolNodes = graph.nodes.filter(isToolCapabilityNode);
  if (allToolNodes.length > 0) {
    const anchors = new Set<string>([modelNode.id, ...upstreamIds]);
    const activeConnected = allToolNodes.filter(node =>
      !isNodeMuted(node)
      && graph.edges.some(e => (e.source === node.id && anchors.has(e.target)) || (e.target === node.id && anchors.has(e.source))),
    );
    return sortToolsCanonically(
      activeConnected.map(n => { const name = getToolCapabilityName(n); return name ? resolveToolDef(name, n) : null; })
        .filter((t): t is ToolDefinition => t !== null),
    );
  }
  const initNode = graph.nodes.find(n => upstreamIds.has(n.id) && n.data.nodeType === 'environment_context_builder');
  const explicit = Array.isArray(modelNode.data.properties?.enabledTools)
    ? modelNode.data.properties.enabledTools
    : Array.isArray(initNode?.data.properties?.enabledTools) ? initNode.data.properties.enabledTools : null;
  if (explicit) {
    return sortToolsCanonically(
      explicit.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
        .map(name => resolveToolDef(name.trim()))
        .filter((t): t is ToolDefinition => t !== null),
    );
  }
  const hasToolLoop = initNode?.data.properties?.purpose === 'tool_loop'
    || graph.nodes.some(n => downstreamIds.has(n.id) && !isNodeMuted(n) && n.data.nodeType === 'embodied_tool_dispatch');
  return hasToolLoop ? sortToolsCanonically(EMBODIED_NATIVE_TOOLS.map(t => structuredClone(t))) : [];
}

function resolveOutputs(graph: SvelteFlowGraph, downstreamIds: Set<string>): ResolvedOutputsConfig {
  const downstream = graph.nodes.filter(n => downstreamIds.has(n.id));
  const active = downstream.filter(n => !isNodeMuted(n));
  const tts = downstream.filter(n => n.data.nodeType === 'tts');
  const toTts = (node?: SvelteFlowNode) => !node ? { enabled: false, muted: false } : { enabled: !isNodeMuted(node), muted: isNodeMuted(node), nodeId: node.id };
  const hasEnvConv = active.some(n => n.data.nodeType === 'workflow_call' && String(n.data.properties?.graph ?? '').trim() === 'environment-conversation');
  const imageNode = active.find(n => n.data.nodeType === 'image_output');
  return {
    conversationTts: toTts(tts.find(n => n.data.properties?.defaultMode !== 'inner')),
    thoughtTts: toTts(tts.find(n => n.data.properties?.defaultMode === 'inner')),
    conversationBuffer: hasEnvConv || active.some(n => n.data.nodeType === 'conversation_buffer'),
    episodicMemory: hasEnvConv || active.some(n => n.data.nodeType === 'memory_capture'),
    innerDialogue: active.some(n => n.data.nodeType === 'inner_dialogue_buffer' || n.data.nodeType === 'inner_dialogue_saver'),
    imageOutput: {
      enabled: Boolean(imageNode),
      showDetections: imageNode ? imageNode.data.properties?.showDetections !== false : false,
      showDepth: imageNode ? imageNode.data.properties?.showDepth !== false : false,
    },
    robotStatus: active.some(n => n.data.nodeType === 'robot_status_out'),
  };
}

/** Purely resolves model, history, context sources, canonically ordered tools, outputs, and KV-prefix fingerprint from any SvelteFlowGraph. */
export function resolveAgentCapabilities(graph: SvelteFlowGraph): ResolvedAgentCapabilities {
  const modelNode = selectModelNode(graph);
  const mp = modelNode.data.properties ?? {};
  const model: ResolvedModelConfig = {
    nodeId: modelNode.id,
    label: modelNode.data.label || modelNode.id,
    role: String(mp.role ?? 'persona'),
    temperature: typeof mp.temperature === 'number' ? mp.temperature : 0.7,
    maxTokens: typeof mp.maxTokens === 'number' ? mp.maxTokens : -1,
    repeatPenalty: typeof mp.repeatPenalty === 'number' ? mp.repeatPenalty : 1.05,
    cachePrompt: mp.cachePrompt !== false,
    enableThinkingDefault: Boolean(mp.enableThinking),
  };

  const upstreamIds = traverseGraph(graph, modelNode.id, 'upstream');
  const downstreamIds = traverseGraph(graph, modelNode.id, 'downstream');
  const historyNode = graph.nodes.find(n => upstreamIds.has(n.id) && n.data.nodeType === 'conversation_history');
  const historyPolicy: ResolvedHistoryPolicy | null = historyNode ? {
    nodeId: historyNode.id,
    mode: String(historyNode.data.properties?.mode ?? 'conversation'),
    limit: typeof historyNode.data.properties?.limit === 'number' ? historyNode.data.properties.limit : 24,
    blockStride: typeof historyNode.data.properties?.blockStride === 'number' ? historyNode.data.properties.blockStride : 8,
    includeInnerDialogue: Boolean(historyNode.data.properties?.includeInnerDialogue),
  } : null;

  const contextSources: ResolvedContextSource[] = graph.nodes
    .filter(n => upstreamIds.has(n.id) && !isToolCapabilityNode(n))
    .map(n => {
      const properties = structuredClone(n.data.properties ?? {}) as Record<string, unknown>;
      const explicit = properties.zone === 'prefix' || properties.zone === 'turn_envelope' ? properties.zone : undefined;
      const zone: 'prefix' | 'turn_envelope' = explicit ?? (PREFIX_ZONE_TYPES.has(n.data.nodeType) ? 'prefix' : 'turn_envelope');
      return {
        nodeId: n.id,
        nodeType: n.data.nodeType,
        label: n.data.label || n.id,
        zone,
        properties,
      };
    })
    .sort((a, b) => a.zone.localeCompare(b.zone) || a.nodeType.localeCompare(b.nodeType) || a.nodeId.localeCompare(b.nodeId));

  const tools = resolveTools(graph, modelNode, upstreamIds, downstreamIds);
  const toolNames = tools.map(t => t.function.name);
  const matchesToolLoopContract = matchesToolLoopToolContract(toolNames);
  const outputs = resolveOutputs(graph, downstreamIds);
  const kvPrefixFingerprint = createHash('sha256').update(canonicalJSON({
    tools,
    model: {
      role: model.role, temperature: model.temperature, maxTokens: model.maxTokens,
      repeatPenalty: model.repeatPenalty, cachePrompt: model.cachePrompt,
      enableThinkingDefault: model.enableThinkingDefault,
      systemPrompt: typeof mp.systemPrompt === 'string' ? mp.systemPrompt : '',
    },
    historyBlockStride: historyPolicy?.blockStride ?? null,
  })).digest('hex');

  return deepFreeze({ model, historyPolicy, contextSources, tools, toolNames, matchesToolLoopContract, outputs, kvPrefixFingerprint });
}
