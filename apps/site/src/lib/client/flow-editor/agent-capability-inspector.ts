/**
 * Browser-safe Scope 4 Agent Capability Inspector.
 *
 * Mirrors Core's `resolveAgentCapabilities` on the live SvelteFlowGraph in the
 * editor without importing Node runtime modules.
 */

import { CANONICAL_EMBODIED_TOOL_NAMES, resolveGraphExecutionMode, type GraphExecutionMode } from '@metahuman/core/cognitive-graph-contract';
import type { SvelteFlowGraph } from './template-converter';

export interface BrowserModelConfig {
  nodeId: string; label: string; role: string; temperature: number; maxTokens: number;
  repeatPenalty: number; cachePrompt: boolean; enableThinking: boolean;
}
export interface BrowserHistoryPolicy {
  nodeId: string; mode: string; limit: number; blockStride: number; includeInnerDialogue: boolean;
}
export interface BrowserContextSource {
  nodeId: string; nodeType: string; label: string; zone: 'prefix' | 'turn_envelope';
}
export interface BrowserToolBinding {
  toolName: string; canonical: boolean; nodeId?: string; label?: string;
  source: 'tool_capability' | 'enabled_tools' | 'embodied_default';
}
export interface BrowserOutputStatus { enabled: boolean; muted: boolean; nodeId?: string; }
export interface BrowserImageOutputStatus extends BrowserOutputStatus { showDetections: boolean; showDepth: boolean; }
export interface BrowserOutputsConfig {
  conversationTts: BrowserOutputStatus; thoughtTts: BrowserOutputStatus;
  conversationBuffer: BrowserOutputStatus; episodicMemory: BrowserOutputStatus;
  innerDialogue: BrowserOutputStatus; imageOutput: BrowserImageOutputStatus;
  robotStatus: BrowserOutputStatus;
}
export interface AgentCapabilityInspection {
  executionMode: GraphExecutionMode;
  model: BrowserModelConfig;
  historyPolicy: BrowserHistoryPolicy | null;
  contextSources: BrowserContextSource[];
  tools: BrowserToolBinding[];
  toolNames: string[];
  matchesToolLoopContract: boolean;
  outputs: BrowserOutputsConfig;
  kvPrefixFingerprint: string;
}

type InspectableNode = { id: string; type?: string; data?: Record<string, any> };
type InspectableEdge = { source: string; target: string; sourceHandle?: string | null; targetHandle?: string | null; data?: Record<string, any> };
export type InspectableGraph = Pick<SvelteFlowGraph, 'scheduler'> & { name?: string; nodes: InspectableNode[]; edges: InspectableEdge[] };

const CANONICAL_TOOL_RANK = new Map<string, number>(CANONICAL_EMBODIED_TOOL_NAMES.map((name, i) => [name, i]));
const PREFIX_ZONE_TYPES = new Set(['conversation_history', 'environment_context_builder', 'persona_loader', 'persona_formatter', 'system_prompt']);

const normalizeType = (node: InspectableNode): string => String(node.data?.schema?.id ?? node.data?.nodeType ?? '').replace(/^[a-z_]+\//, '');
const getLabel = (node: InspectableNode): string => String(node.data?.title || node.data?.label || node.data?.schema?.name || node.id);
const isMuted = (node: InspectableNode): boolean => node.data?.muted === true || node.data?.properties?.muted === true;

function getToolName(node: InspectableNode): string | undefined {
  const props = node.data?.properties as Record<string, any> | undefined;
  const raw = node.data?.toolName ?? props?.toolName ?? props?.toolDefinition?.function?.name;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
}

function isToolNode(node: InspectableNode): boolean {
  return Boolean(getToolName(node) || normalizeType(node) === 'tool_capability' || node.type === 'toolNode');
}

function selectModelNode(nodes: InspectableNode[]): InspectableNode | null {
  const pick = (pool: InspectableNode[]) =>
    pool.find(n => normalizeType(n) === 'model_router')
    ?? pool.find(n => n.type === 'llmNode')
    ?? pool.find(n => normalizeType(n) === 'orchestrator_llm')
    ?? null;
  return pick(nodes.filter(n => !isMuted(n))) ?? pick(nodes);
}

function traverseGraph(graph: InspectableGraph, rootId: string, direction: 'upstream' | 'downstream'): Set<string> {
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
      for (const cond of Array.isArray(node.data?.activation?.when) ? node.data.activation.when : []) {
        if (typeof cond?.nodeId === 'string') add(cond.nodeId, node.id);
      }
    }
  }
  const visited = new Set<string>();
  const queue = [...(adj.get(rootId) ?? [])];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (visited.has(id) || id === rootId) continue;
    const node = nodesById.get(id);
    if (!node) continue;
    const muted = isMuted(node);
    if (muted && direction === 'upstream') continue;
    visited.add(id);
    if (!muted) for (const next of adj.get(id) ?? []) queue.push(next);
  }
  return visited;
}

function sortBindingsCanonically(bindings: BrowserToolBinding[]): BrowserToolBinding[] {
  const deduped = new Map<string, BrowserToolBinding>();
  for (const item of bindings) if (!deduped.has(item.toolName)) deduped.set(item.toolName, item);
  return [...deduped.values()].sort((a, b) => {
    const ra = CANONICAL_TOOL_RANK.get(a.toolName);
    const rb = CANONICAL_TOOL_RANK.get(b.toolName);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return a.toolName.localeCompare(b.toolName);
  });
}

function resolveTools(graph: InspectableGraph, modelNode: InspectableNode, upstreamIds: Set<string>, downstreamIds: Set<string>) {
  const customSchemas: Record<string, string> = {};
  const allToolNodes = graph.nodes.filter(isToolNode);
  if (allToolNodes.length > 0) {
    const anchors = new Set<string>([modelNode.id, ...upstreamIds]);
    const connected = allToolNodes
      .filter(n => !isMuted(n) && graph.edges.some(e => (e.source === n.id && anchors.has(e.target)) || (e.target === n.id && anchors.has(e.source))))
      .sort((a, b) => a.id.localeCompare(b.id));
    const bindings: BrowserToolBinding[] = [];
    for (const node of connected) {
      const toolName = getToolName(node);
      if (!toolName) continue;
      const schemaRaw = typeof node.data?.properties?.customSchemaJson === 'string' ? node.data.properties.customSchemaJson.trim() : '';
      if (schemaRaw && !customSchemas[toolName]) customSchemas[toolName] = schemaRaw;
      bindings.push({ toolName, canonical: CANONICAL_TOOL_RANK.has(toolName), nodeId: node.id, label: getLabel(node), source: 'tool_capability' });
    }
    return { bindings: sortBindingsCanonically(bindings), customSchemas };
  }
  const initNode = graph.nodes.find(n => upstreamIds.has(n.id) && normalizeType(n) === 'environment_context_builder');
  const explicit = Array.isArray(modelNode.data?.properties?.enabledTools)
    ? modelNode.data.properties.enabledTools
    : Array.isArray(initNode?.data?.properties?.enabledTools) ? initNode.data.properties.enabledTools : null;
  if (explicit) {
    const bindings = explicit
      .filter((x: unknown): x is string => typeof x === 'string' && x.trim().length > 0)
      .map((raw: string) => ({ toolName: raw.trim(), canonical: CANONICAL_TOOL_RANK.has(raw.trim()), source: 'enabled_tools' as const }));
    return { bindings: sortBindingsCanonically(bindings), customSchemas };
  }
  const hasToolLoop = initNode?.data?.properties?.purpose === 'tool_loop'
    || graph.nodes.some(n => downstreamIds.has(n.id) && !isMuted(n) && normalizeType(n) === 'embodied_tool_dispatch');
  const bindings: BrowserToolBinding[] = hasToolLoop
    ? CANONICAL_EMBODIED_TOOL_NAMES.map(toolName => ({ toolName, canonical: true, source: 'embodied_default' }))
    : [];
  return { bindings, customSchemas };
}

function resolveOutputs(graph: InspectableGraph, downstreamIds: Set<string>): BrowserOutputsConfig {
  const downstream = graph.nodes.filter(n => downstreamIds.has(n.id)).sort((a, b) => a.id.localeCompare(b.id));
  const active = downstream.filter(n => !isMuted(n));
  const status = (node?: InspectableNode): BrowserOutputStatus => !node ? { enabled: false, muted: false } : { enabled: !isMuted(node), muted: isMuted(node), nodeId: node.id };
  const tts = downstream.filter(n => normalizeType(n) === 'tts');
  const envConv = active.find(n => normalizeType(n) === 'workflow_call' && String(n.data?.properties?.graph ?? '').trim() === 'environment-conversation');
  const pick = (types: string[], fallback?: InspectableNode): BrowserOutputStatus => {
    const match = active.find(n => types.includes(normalizeType(n))) ?? downstream.find(n => types.includes(normalizeType(n)));
    return match ? status(match) : (fallback ? { enabled: true, muted: false, nodeId: fallback.id } : { enabled: false, muted: false });
  };
  const imageNode = active.find(n => normalizeType(n) === 'image_output') ?? downstream.find(n => normalizeType(n) === 'image_output');
  const img = status(imageNode);
  return {
    conversationTts: status(tts.find(n => n.data?.properties?.defaultMode !== 'inner')),
    thoughtTts: status(tts.find(n => n.data?.properties?.defaultMode === 'inner')),
    conversationBuffer: pick(['conversation_buffer'], envConv),
    episodicMemory: pick(['memory_capture'], envConv),
    innerDialogue: pick(['inner_dialogue_buffer', 'inner_dialogue_saver']),
    imageOutput: { ...img, showDetections: img.enabled && imageNode?.data?.properties?.showDetections !== false, showDepth: img.enabled && imageNode?.data?.properties?.showDepth !== false },
    robotStatus: pick(['robot_status_out']),
  };
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const rec = value as Record<string, unknown>;
  return `{${Object.keys(rec).sort().map(k => `${JSON.stringify(k)}:${canonicalJson(rec[k])}`).join(',')}}`;
}

function fnv1a32(input: string, seed: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** Deterministic 64-bit Web-safe hex hash using dual-seed FNV-1a. */
export function computeKvPrefixFingerprint(payload: unknown): string {
  const text = canonicalJson(payload);
  return `${fnv1a32(text, 0x811c9dc5)}${fnv1a32(`kv2:${text}`, 0x9e3779b1)}`;
}

export function inspectAgentCapabilities(graph: InspectableGraph | null | undefined): AgentCapabilityInspection | null {
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) return null;
  const modelNode = selectModelNode(graph.nodes);
  if (!modelNode) return null;

  const mp = (modelNode.data?.properties ?? {}) as Record<string, unknown>;
  const model: BrowserModelConfig = {
    nodeId: modelNode.id,
    label: getLabel(modelNode),
    role: String(mp.role ?? 'persona'),
    temperature: typeof mp.temperature === 'number' ? mp.temperature : 0.7,
    maxTokens: typeof mp.maxTokens === 'number' ? mp.maxTokens : -1,
    repeatPenalty: typeof mp.repeatPenalty === 'number' ? mp.repeatPenalty : 1.05,
    cachePrompt: mp.cachePrompt !== false,
    enableThinking: Boolean(mp.enableThinking),
  };

  const upstreamIds = traverseGraph(graph, modelNode.id, 'upstream');
  const downstreamIds = traverseGraph(graph, modelNode.id, 'downstream');
  const historyNode = graph.nodes.find(n => upstreamIds.has(n.id) && normalizeType(n) === 'conversation_history');
  const historyPolicy: BrowserHistoryPolicy | null = historyNode ? {
    nodeId: historyNode.id,
    mode: String(historyNode.data?.properties?.mode ?? 'conversation'),
    limit: typeof historyNode.data?.properties?.limit === 'number' ? historyNode.data.properties.limit : 24,
    blockStride: typeof historyNode.data?.properties?.blockStride === 'number' ? historyNode.data.properties.blockStride : 8,
    includeInnerDialogue: Boolean(historyNode.data?.properties?.includeInnerDialogue),
  } : null;

  const contextSources: BrowserContextSource[] = graph.nodes
    .filter(n => upstreamIds.has(n.id) && !isToolNode(n))
    .map(n => {
      const nodeType = normalizeType(n);
      const explicitZone = n.data?.properties?.zone;
      const zone: 'prefix' | 'turn_envelope' = explicitZone === 'prefix' || explicitZone === 'turn_envelope'
        ? explicitZone : (PREFIX_ZONE_TYPES.has(nodeType) ? 'prefix' : 'turn_envelope');
      return { nodeId: n.id, nodeType, label: getLabel(n), zone };
    })
    .sort((a, b) => a.zone.localeCompare(b.zone) || a.nodeType.localeCompare(b.nodeType) || a.nodeId.localeCompare(b.nodeId));

  const { bindings: tools, customSchemas } = resolveTools(graph, modelNode, upstreamIds, downstreamIds);
  const toolNames = tools.map(t => t.toolName);
  const matchesToolLoopContract = toolNames.length === CANONICAL_EMBODIED_TOOL_NAMES.length
    && CANONICAL_EMBODIED_TOOL_NAMES.every((name, i) => toolNames[i] === name);
  const outputs = resolveOutputs(graph, downstreamIds);
  const kvPrefixFingerprint = computeKvPrefixFingerprint({
    toolNames,
    customSchemas,
    model: { role: model.role, temperature: model.temperature, maxTokens: model.maxTokens, repeatPenalty: model.repeatPenalty, cachePrompt: model.cachePrompt, enableThinking: model.enableThinking, systemPrompt: typeof mp.systemPrompt === 'string' ? mp.systemPrompt : '' },
    blockStride: historyPolicy?.blockStride ?? null,
  });

  return { executionMode: resolveGraphExecutionMode(graph.scheduler), model, historyPolicy, contextSources, tools, toolNames, matchesToolLoopContract, outputs, kvPrefixFingerprint };
}
