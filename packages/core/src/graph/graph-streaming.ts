/**
 * Shared cognitive graph loading and caching helpers.
 *
 * Chat and graph API streaming live with their owning handlers.
 */

import type { SvelteFlowGraph } from './cognitive-graph-schema.js';
import { ROOT } from '../storage/path-builder.js';
import { lstat, readFile, readlink, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

// ============================================================================
// Types
// ============================================================================

export interface LoadedGraph {
  graph: SvelteFlowGraph;
  source: string;
}

// ============================================================================
// Graph Loading & Caching
// ============================================================================

const VALID_GRAPH_KEY_RE = /^[a-z0-9_-]+$/i;
const FORBIDDEN_CACHE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export type CachedGraphEntry = {
  source: string;
  mtimeMs: number;
  ctimeMs: number;
  size: number;
} & ({ graph: SvelteFlowGraph } | { error: GraphConfigurationError });

export type GraphCacheStore = Map<string, CachedGraphEntry> | Record<string, CachedGraphEntry | null>;

const graphCache = new Map<string, CachedGraphEntry>();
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

function isMissingFileError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function isPathWithinDirectory(baseDir: string, targetPath: string): boolean {
  const relative = path.relative(baseDir, targetPath);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function readCacheEntry(cache: GraphCacheStore | undefined, key: string): CachedGraphEntry | undefined {
  if (!cache) return undefined;
  if (cache instanceof Map) return cache.get(key);
  if (FORBIDDEN_CACHE_KEYS.has(key)) return undefined;
  return Object.hasOwn(cache, key) ? (cache[key] ?? undefined) : undefined;
}

function writeCacheEntry(cache: GraphCacheStore | undefined, key: string, entry: CachedGraphEntry): void {
  if (!cache) return;
  if (cache instanceof Map) {
    cache.set(key, entry);
    return;
  }
  if (FORBIDDEN_CACHE_KEYS.has(key)) return;
  Object.defineProperty(cache, key, {
    value: entry,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function cloneLoadedGraph(graph: SvelteFlowGraph, source: string): LoadedGraph {
  const cloned = structuredClone(graph);
  graphSources.set(cloned, source);
  return { graph: cloned, source };
}

async function verifyContainedGraphPath(
  filePath: string,
  allowedRoot: string,
  logPrefix?: string,
): Promise<'ok' | 'missing'> {
  const resolvedRoot = path.resolve(allowedRoot);
  const resolvedPath = path.resolve(filePath);
  if (!isPathWithinDirectory(resolvedRoot, resolvedPath)) {
    throw new GraphConfigurationError(
      filePath,
      new Error('Workflow path escapes cognitive-graphs directory'),
      logPrefix,
    );
  }

  let linkStat;
  try {
    linkStat = await lstat(resolvedPath);
  } catch (error) {
    if (isMissingFileError(error)) return 'missing';
    throw error;
  }

  let realRoot: string;
  try {
    realRoot = await realpath(resolvedRoot);
  } catch (error) {
    if (isMissingFileError(error)) return 'missing';
    throw error;
  }

  try {
    const realTarget = await realpath(resolvedPath);
    if (!isPathWithinDirectory(realRoot, realTarget)) {
      throw new GraphConfigurationError(
        filePath,
        new Error('Workflow path escapes cognitive-graphs directory via symlink'),
        logPrefix,
      );
    }
    return 'ok';
  } catch (error) {
    if (error instanceof GraphConfigurationError) throw error;
    if (isMissingFileError(error)) {
      if (linkStat.isSymbolicLink()) {
        try {
          const linkTarget = await readlink(resolvedPath);
          const resolvedLinkTarget = path.resolve(path.dirname(resolvedPath), linkTarget);
          if (!isPathWithinDirectory(realRoot, resolvedLinkTarget) && !isPathWithinDirectory(resolvedRoot, resolvedLinkTarget)) {
            throw new GraphConfigurationError(
              filePath,
              new Error('Workflow symlink escapes cognitive-graphs directory'),
              logPrefix,
            );
          }
        } catch (linkError) {
          if (linkError instanceof GraphConfigurationError) throw linkError;
        }
      }
      return 'missing';
    }
    throw error;
  }
}

/** Shared file-loading owner for named workflows and explicitly configured graph files. */
export async function loadGraphFile(
  filePath: string,
  options: {
    cache?: GraphCacheStore;
    cacheKey?: string;
    logPrefix?: string;
    allowedRoot?: string;
  } = {},
): Promise<LoadedGraph | null> {
  const { cache, cacheKey = filePath, logPrefix, allowedRoot } = options;

  if (allowedRoot) {
    const status = await verifyContainedGraphPath(filePath, allowedRoot, logPrefix);
    if (status === 'missing') return null;
  }

  let stats;
  try {
    stats = await stat(filePath);
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }
  if (!stats.isFile()) return null;

  const cached = readCacheEntry(cache, cacheKey);
  if (cached && cached.source === filePath && cached.mtimeMs === stats.mtimeMs
    && cached.ctimeMs === stats.ctimeMs && cached.size === stats.size) {
    if ('error' in cached) throw cached.error;
    return cloneLoadedGraph(cached.graph, filePath);
  }

  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (isMissingFileError(error)) return null;
    throw error;
  }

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
      writeCacheEntry(cache, cacheKey, {
        source: filePath,
        mtimeMs: stats.mtimeMs,
        ctimeMs: stats.ctimeMs,
        size: stats.size,
        error: failure,
      });
      throw failure;
    }
    throw error;
  }

  const cachedCopy = structuredClone(graph);
  writeCacheEntry(cache, cacheKey, {
    source: filePath,
    mtimeMs: stats.mtimeMs,
    ctimeMs: stats.ctimeMs,
    size: stats.size,
    graph: cachedCopy,
  });
  return cloneLoadedGraph(cachedCopy, filePath);
}

/** Interactive modes consolidated into unified dual-mode.json when no custom/mode-specific file exists. */
const MODE_GRAPH_FALLBACKS = new Map<string, string>([
  ['agent', 'dual-mode'],
  ['emulation', 'dual-mode'],
  ['response-pipeline', 'dual-mode'],
]);

/**
 * Load a cognitive graph by mode name with caching
 * @param graphKey - The cognitive mode key (e.g., 'dual', 'agent', 'emulation', 'environment')
 * @param _username - Deprecated: Big Brother routing now handled at LLM call level
 */
export async function loadGraphForMode(graphKey: string, _username?: string): Promise<LoadedGraph> {
  if (typeof graphKey !== 'string' || !graphKey.trim()) {
    throw new GraphConfigurationError('cognitive-graphs', new Error('A workflow name is required'));
  }
  if (!VALID_GRAPH_KEY_RE.test(graphKey) || FORBIDDEN_CACHE_KEYS.has(graphKey)) {
    throw new GraphConfigurationError('cognitive-graphs', new Error(`Invalid workflow name: ${graphKey}`));
  }

  const normalizedKey = graphKey.toLowerCase();
  const graphsRoot = path.resolve(ROOT, 'etc', 'cognitive-graphs');

  // Big Brother follows model-role assignments through the shared provider bridge.
  // Separate -bigbrother graph variants are no longer used. Interactive chat modes
  // ('dual', 'agent', 'emulation') and card replies share unified dual-mode.json.
  const baseName = `${normalizedKey}-mode`;
  const fallbackBaseName = MODE_GRAPH_FALLBACKS.get(normalizedKey);
  const pathsToCheck = [
    path.join(graphsRoot, 'custom', `${baseName}.json`),
    path.join(graphsRoot, `${baseName}.json`),
    ...(fallbackBaseName
      ? [
          path.join(graphsRoot, 'custom', `${fallbackBaseName}.json`),
          path.join(graphsRoot, `${fallbackBaseName}.json`),
        ]
      : []),
  ];

  for (const filePath of pathsToCheck) {
    const loaded = await loadGraphFile(filePath, {
      cache: graphCache,
      cacheKey: normalizedKey,
      allowedRoot: graphsRoot,
    });
    if (loaded) return loaded;
  }

  throw new GraphConfigurationError(pathsToCheck.join(' or '), new Error(`Workflow not found: ${graphKey}`));
}

/**
 * Clear the graph cache (useful for hot-reloading)
 */
export function clearGraphCache(graphKey?: string): void {
  if (typeof graphKey === 'string' && graphKey.trim()) {
    graphCache.delete(graphKey.trim().toLowerCase());
    return;
  }
  graphCache.clear();
}
