/**
 * Memory Router Node
 *
 * AI-driven memory routing using orchestrator hints.
 * Uses semantic search to retrieve relevant memories based on orchestrator guidance.
 */

import { defineNode, type NodeDefinition, type NodeExecutor } from '../types.js';
import { suppliedContextSource, selectedEnvironmentRoutes } from '../environment/context-routing.js';
import { workResultWaitNode } from '../utility/work-result-wait.node.js';
import { queryIndexWithReconciliation } from '../../memory/vector-index.js';
import { readSleepRuntimeState } from '../../settings/sleep-runtime.js';

export function normalizeRequestedMemoryTypes(value: unknown): string[] | undefined {
  const values = Array.isArray(value)
    ? value
    : (typeof value === 'string' ? [value] : []);
  const normalized = values
    .filter((type): type is string => typeof type === 'string')
    .map(type => type.trim().toLowerCase())
    .filter(Boolean);

  return normalized.length > 0 ? [...new Set(normalized)] : undefined;
}

function formatMemoryResults(results: Awaited<ReturnType<typeof queryIndexWithReconciliation>>, memoryOrder?: 'relevance' | 'newest') {
  return results.map(({ item, score }) => ({
    content: item.text || '', timestamp: item.timestamp, type: item.memoryType || item.type || 'observation', id: item.id,
    ...(memoryOrder !== 'newest' ? { score } : {}),
    ...(item.role !== undefined ? { role: item.role } : {}),
    ...(item.source !== undefined ? { source: item.source } : {}),
    ...(item.sleepSessionId !== undefined ? { sleepSessionId: item.sleepSessionId } : {}),
  }));
}

/** Join the existing Coordinator lookup only at a consumer that selected memory. */
export async function resolveMemoryWork(work: Record<string, any>, context: Parameters<NodeExecutor>[1]) {
  const result = await workResultWaitNode.execute({ work }, context, {});
  const receipt = result.result.result;
  if (receipt.state !== 'completed') throw new Error(`Memory search ${receipt.state}: ${JSON.stringify(receipt.error ?? '')}`);
  return { memories: formatMemoryResults(receipt.result, work.memoryOrder),
    ...(work.selectedSleepCycle !== undefined ? { selectedSleepCycle: work.selectedSleepCycle } : {}), receivedInput: result.userInput };
}

const execute: NodeExecutor = async (inputs, context, properties) => {
  const signal = (context.abortSignal ?? context.signal) as AbortSignal | undefined;
  signal?.throwIfAborted();
  if (context.environmentInterpretation?.memory) return context.environmentInterpretation.memory;
  // Extract inputs
  const orchestratorHints = inputs.orchestratorHints ?? inputs[0] ?? {};

  // user_input node returns an object { message, inputSource, ... } not a plain string
  const userInputRaw = inputs.userMessage ?? inputs[1];
  const userMessage = typeof userInputRaw === 'string'
    ? userInputRaw
    : (userInputRaw?.message || context.userMessage || '');

  // Extract properties
  const topK = properties?.topK ?? 8;

  // Check if orchestrator says we need memory
  const needsMemory = selectedEnvironmentRoutes(orchestratorHints).needsMemory ?? true; // Default to true for safety
  const memoryTier = orchestratorHints.memoryTier ?? 'normal';

  // memoryQuery can be string or object - extract string value
  let memoryQuery = orchestratorHints.memoryQuery;
  if (typeof memoryQuery === 'object' && memoryQuery !== null) {
    memoryQuery = memoryQuery.query || memoryQuery.text || JSON.stringify(memoryQuery);
  }
  memoryQuery = memoryQuery || userMessage;

  // If orchestrator explicitly says no memory needed, return empty
  if (needsMemory === false) {
    return {
      memories: [],
      searchPerformed: false,
      reason: 'orchestrator_skip',
    };
  }

  // Determine search depth based on memory tier
  let searchTopK = topK;
  if (memoryTier === 'shallow') {
    searchTopK = Math.min(topK, 4);
  } else if (memoryTier === 'deep') {
    searchTopK = Math.max(topK, 12);
  } else if (memoryTier === 'exhaustive') {
    searchTopK = Math.max(topK, 20);
  }

  // Search the vector index
  try {
    let query = memoryQuery || userMessage;

    // Ensure query is a string
    if (typeof query !== 'string') {
      query = String(query);
    }
    query = query.trim();

    if (!query || query === 'undefined' || query === 'null') {
      return {
        memories: [],
        searchPerformed: false,
        reason: 'no_query',
      };
    }

    // Semantic memory scope is selected by the orchestrator LLM. This node
    // only normalizes and executes that decision; it does not infer intent.
    const memoryTypes = normalizeRequestedMemoryTypes(orchestratorHints.memoryTypes);

    const username = typeof context.username === 'string' ? context.username.trim() : '';
    if (!username || username === 'anonymous') {
      throw new Error('Memory Router requires an authenticated profile username');
    }
    const currentMemoryId = inputs.currentMemoryId;
    const memoryOrder = orchestratorHints.memoryOrder;
    const memoryTimeRange = orchestratorHints.memoryTimeRange;
    const memorySleepCycle = orchestratorHints.memorySleepCycle;
    let selectedSleepCycle;
    if (memorySleepCycle === 'latest') {
      const runtime = readSleepRuntimeState();
      const latest = [runtime.currentSession, ...runtime.recentSessions]
        .filter(session => session?.username === username)
        .sort((a, b) => Date.parse(b!.startedAt) - Date.parse(a!.startedAt))[0];
      selectedSleepCycle = latest ? { id: latest.id, startedAt: latest.startedAt,
        ...(latest.completedAt !== undefined ? { completedAt: latest.completedAt } : {}), state: latest.state } : null;
    }
    const sleepSessionId = selectedSleepCycle?.id;
    const scope = { query, searchTopK, memoryTypes, memoryOrder, memoryTimeRange, memorySleepCycle, sleepSessionId, currentMemoryId };
    const supplied = inputs.selectedContext?.sources?.memory;
    const reused = suppliedContextSource(inputs.selectedContext, 'memory', { ...scope,
      searchTopK: supplied?.scope?.searchTopK });
    if (reused !== undefined && supplied.scope.searchTopK >= searchTopK
      && memoryOrder !== 'newest' && memorySleepCycle !== 'latest') {
      const candidates = reused.memories.slice(0, searchTopK);
      return { ...reused, memories: candidates, resultCount: candidates.length, memoryTier, searchPerformed: false, selectedContext: inputs.selectedContext };
    }
    if (properties?.dispatch === true) {
      if (!context.graphExecution) {
        throw new Error('Memory Router parallel dispatch requires an active graphExecution context');
      }
      const work = context.graphExecution.dispatch({ kind: 'coordinator_work', payload: {
        type: 'semantic_search', username, source: 'environment', maxAttempts: 1,
        input: { query, limit: searchTopK, currentMemoryId, memoryTypes, memoryOrder, memoryTimeRange, memorySleepCycle, sleepSessionId },
        metadata: { producer: 'memory-router' },
      } });
      return { work: { effectId: work.effectId, memoryOrder,
        ...(selectedSleepCycle !== undefined ? { selectedSleepCycle } : {}) }, query, searchPerformed: false };
    }
    signal?.throwIfAborted();
    const results = memorySleepCycle === 'latest' && !selectedSleepCycle ? [] : await queryIndexWithReconciliation(query, {
      topK: searchTopK,
      username,
      memoryTypes,
      memoryOrder,
      memoryTimeRange,
      sleepSessionId,
      currentMemoryId,
      reconciliationSource: 'memory-router',
    });
    signal?.throwIfAborted();

    const memories = formatMemoryResults(results, memoryOrder);

    const result = {
      memories,
      ...(selectedSleepCycle !== undefined ? { selectedSleepCycle } : {}),
      searchPerformed: true,
      query,
      resultCount: memories.length,
      memoryTier,
      memoryTypes: memoryTypes || [],
    };
    return { ...result, selectedContext: { sources: { memory: { value: result, scope } } } };
  } catch (error) {
    console.error('[memory_router] Search error:', error);
    throw error;
  }
};

export const MemoryRouterNode: NodeDefinition = defineNode({
  id: 'memory_router',
  name: 'Memory Router',
  category: 'memory',
  inputs: [
    { name: 'selectedContext', type: 'object', optional: true, description: 'Attributed context already selected and read for the originating assessment.' },
    { name: 'orchestratorHints', type: 'object', optional: true, description: 'LLM-selected memory routing hints (needsMemory, memoryTier, memoryQuery, memoryTypes)' },
    { name: 'userMessage', type: 'string', description: 'User message as fallback query' },
    { name: 'currentMemoryId', type: 'string', optional: true, description: 'Saved memory record ID of the current input.' },
  ],
  outputs: [
    { name: 'selectedContext', type: 'object', description: 'Attributed context already selected and read for the originating assessment.' },
    { name: 'work', type: 'object', description: 'Identified Coordinator memory lookup for a selected context consumer' },
    { name: 'memories', type: 'array', description: 'Retrieved memories' },
    { name: 'searchPerformed', type: 'boolean', description: 'Whether search was actually performed' },
    { name: 'query', type: 'string', description: 'Query used for search' },
    { name: 'resultCount', type: 'number', description: 'Number of results found' },
  ],
  properties: {
    dispatch: false,
    topK: 8,
  },
  propertySchemas: {
    dispatch: { type: 'toggle', default: false, label: 'Lookup in Parallel', description: 'Dispatch through the Work Coordinator; selected context builders join the result' },
    topK: {
      type: 'slider',
      default: 8,
      label: 'Top K Results',
      min: 1,
      max: 20,
      step: 1,
    },
  },
  description: 'AI-driven memory routing using orchestrator hints',
  execute,
});
