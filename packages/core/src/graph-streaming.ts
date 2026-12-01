/**
 * Graph loading and cancellation helpers.
 *
 * Chat and graph API streaming now live with their owning handlers. This module
 * only owns shared graph lookup/cache and request cancellation state.
 */

import type { SvelteFlowGraph } from './cognitive-graph-schema.js';
import { ROOT } from './path-builder.js';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

// ============================================================================
// Types
// ============================================================================

export interface LoadedGraph {
  graph: SvelteFlowGraph;
  source: string;
}

// ============================================================================
// Cancellation Management
// ============================================================================

const activeCancellations = new Map<string, { cancelled: boolean; reason?: string }>();
const cancellationListeners = new Map<string, Set<(reason?: string) => void>>();

/**
 * Request cancellation of a streaming operation
 */
export function requestCancellation(requestId: string, reason: string = 'User requested stop'): void {
  activeCancellations.set(requestId, { cancelled: true, reason });
  console.log(`[graph-streaming] Request ${requestId} marked for cancellation: ${reason}`);
  const listeners = cancellationListeners.get(requestId);
  if (listeners) {
    for (const listener of [...listeners]) {
      try {
        listener(reason);
      } catch (error) {
        console.error(`[graph-streaming] Cancellation listener error for ${requestId}:`, error);
      }
    }
  }
}

/**
 * Subscribe to immediate cancellation notifications for a request/session ID.
 */
export function onCancellation(requestId: string, listener: (reason?: string) => void): () => void {
  const existing = activeCancellations.get(requestId);
  if (existing?.cancelled) {
    listener(existing.reason);
    return () => {};
  }
  let listeners = cancellationListeners.get(requestId);
  if (!listeners) {
    listeners = new Set();
    cancellationListeners.set(requestId, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = cancellationListeners.get(requestId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) cancellationListeners.delete(requestId);
  };
}

/**
 * Check if a request has been cancelled
 */
export function checkCancellation(requestId: string): { cancelled: boolean; reason?: string } {
  return activeCancellations.get(requestId) || { cancelled: false };
}

/**
 * Clear cancellation status for a request
 */
export function clearCancellation(requestId: string): void {
  activeCancellations.delete(requestId);
}

// ============================================================================
// Graph Loading & Caching
// ============================================================================

export type CachedGraphEntry = {
  source: string;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
} & ({ graph: SvelteFlowGraph } | { error: GraphConfigurationError });

const graphCache: Record<string, CachedGraphEntry | null> = {};
const graphSources = new WeakMap<SvelteFlowGraph, string>();

export function loadedGraphSource(graph: SvelteFlowGraph): string | undefined {
  return graphSources.get(graph);
}

/**
 * Read and validate a Svelte Flow graph from a file
 */
export class GraphConfigurationError extends Error {
  constructor(readonly source: string, cause: Error, logPrefix = '[graph-streaming]') {
    super(`${logPrefix} Invalid workflow ${source}: ${cause.message}`, { cause });
    this.name = 'GraphConfigurationError';
  }
}

/** Shared file-loading owner for named workflows and explicitly configured graph files. */
export async function loadGraphFile(
  filePath: string,
  options: { cache?: Record<string, CachedGraphEntry | null>; cacheKey?: string; logPrefix?: string } = {},
): Promise<LoadedGraph | null> {
  const { cache, cacheKey = filePath, logPrefix } = options;
  if (!existsSync(filePath)) return null;
  const stats = await stat(filePath);
  const cached = cache?.[cacheKey];
  if (cached && cached.source === filePath && cached.mtimeMs === stats.mtimeMs
    && cached.ctimeMs === stats.ctimeMs && cached.size === stats.size) {
    if ('error' in cached) throw cached.error;
    return { graph: cached.graph, source: filePath };
  }
  const raw = await readFile(filePath, 'utf8');
  // Validation needs the node registry; importing a loader/error contract does
  // not. Keep Coordinator and individual node imports independent of registry
  // initialization order.
  const { validateSvelteFlowGraph, GraphValidationError } = await import('./cognitive-graph-schema.js');
  let graph: SvelteFlowGraph;
  try {
    graph = validateSvelteFlowGraph(JSON.parse(raw));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof GraphValidationError) {
      const failure = new GraphConfigurationError(filePath, error, logPrefix);
      if (cache) cache[cacheKey] = { source: filePath, mtimeMs: stats.mtimeMs, ctimeMs: stats.ctimeMs, size: stats.size, error: failure };
      throw failure;
    }
    throw error;
  }
  graphSources.set(graph, filePath);
  if (cache) cache[cacheKey] = { source: filePath, mtimeMs: stats.mtimeMs, ctimeMs: stats.ctimeMs, size: stats.size, graph };
  return { graph, source: filePath };
}

/** Interactive modes consolidated into unified dual-mode.json when no custom/mode-specific file exists. */
const MODE_GRAPH_FALLBACKS: Record<string, string> = {
  agent: 'dual-mode',
  emulation: 'dual-mode',
  'response-pipeline': 'dual-mode',
};

/**
 * Load a cognitive graph by mode name with caching
 * @param graphKey - The cognitive mode key (e.g., 'dual', 'agent', 'emulation', 'environment')
 * @param _username - Deprecated: Big Brother routing now handled at LLM call level
 */
export async function loadGraphForMode(graphKey: string, _username?: string): Promise<LoadedGraph> {
  if (!graphKey) {
    throw new GraphConfigurationError('cognitive-graphs', new Error('A workflow name is required'));
  }

  const normalizedKey = graphKey.toLowerCase();

  // Big Brother follows model-role assignments through the shared provider bridge.
  // Separate -bigbrother graph variants are no longer used. Interactive chat modes
  // ('dual', 'agent', 'emulation') and card replies share unified dual-mode.json.
  const baseName = `${normalizedKey}-mode`;
  const fallbackBaseName = MODE_GRAPH_FALLBACKS[normalizedKey];
  const pathsToCheck = [
    path.join(ROOT, 'etc', 'cognitive-graphs', 'custom', `${baseName}.json`),
    path.join(ROOT, 'etc', 'cognitive-graphs', `${baseName}.json`),
    ...(fallbackBaseName
      ? [
          path.join(ROOT, 'etc', 'cognitive-graphs', 'custom', `${fallbackBaseName}.json`),
          path.join(ROOT, 'etc', 'cognitive-graphs', `${fallbackBaseName}.json`),
        ]
      : []),
  ];

  for (const filePath of pathsToCheck) {
    const loaded = await loadGraphFile(filePath, { cache: graphCache, cacheKey: normalizedKey });
    if (loaded) return loaded;
  }

  throw new GraphConfigurationError(pathsToCheck.join(' or '), new Error(`Workflow not found: ${graphKey}`));
}

/**
 * Clear the graph cache (useful for hot-reloading)
 */
export function clearGraphCache(): void {
  Object.keys(graphCache).forEach(key => delete graphCache[key]);
}
