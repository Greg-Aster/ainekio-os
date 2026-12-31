/**
 * Non-Blocking Event-Cached Semantic Embeddings (`SEMANTIC_EMBED_DIM = 1024`)
 *
 * Guarantees `< 0.3 ms` synchronous hot-path lookup on every 5 Hz (`200 ms`)
 * `SubconsciousCore` tick while asynchronously upgrading entries to neural
 * embeddings through the canonical `callEmbeddings` router (`../model-router.js`).
 */

import { callEmbeddings } from '../models/model-router.js';
import { hashSemanticText1024, SEMANTIC_EMBED_DIM } from './types.js';

export type SemanticEmbeddingSource = 'embedder' | 'hash_fallback';

export interface GetSemanticEmbeddingOptions {
  username?: string;
  triggerWarm?: boolean;
}

export interface SemanticEmbeddingCacheEntry {
  vector: Float32Array;
  source: SemanticEmbeddingSource;
  updatedAtMs: number;
  lastWarmFailedAtMs?: number;
}

const MAX_LRU_ENTRIES = 2_048;
const MAX_CONCURRENT_WARMS = 2;
const MAX_QUEUED_WARMS = 256;
const OFFLINE_RETRY_BACKOFF_MS = 30_000;

const ZERO_EMBEDDING_1024 = new Float32Array(SEMANTIC_EMBED_DIM);

interface QueuedWarmTask {
  key: string;
  rawText: string;
  username: string;
  epoch: number;
  deferred: Promise<void>;
  resolve: () => void;
}

const lruCache = new Map<string, SemanticEmbeddingCacheEntry>();
const inFlightTasks = new Map<string, Promise<void>>();
const queuedTasks = new Map<string, QueuedWarmTask>();
let activeWarmCount = 0;
let cacheEpoch = 0;

export function normalizeSemanticCacheKey(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

function l2NormalizeInPlace(vec: Float32Array): Float32Array {
  let normSq = 0;
  for (let i = 0; i < vec.length; i += 1) {
    const v = vec[i]!;
    normSq += v * v;
  }
  if (normSq > 1e-12) {
    const inv = 1 / Math.sqrt(normSq);
    for (let i = 0; i < vec.length; i += 1) {
      vec[i]! *= inv;
    }
  }
  return vec;
}

/**
 * Deterministically maps any finite numeric vector `raw` of length `D > 0` into
 * an L2-normalized `Float32Array(1024)`:
 * - `D === 1024`: direct copy + L2 normalization
 * - `0 < D < 1024`: cyclic tiling across all 1024 slots + L2 normalization
 * - `D > 1024`: signed block folding (`+1 / -1` per 1024-element block) + L2 normalization
 */
export function foldEmbeddingTo1024(raw: ArrayLike<number>): Float32Array {
  const out = new Float32Array(SEMANTIC_EMBED_DIM);
  const len = raw.length;
  if (len <= 0) return out;

  if (len === SEMANTIC_EMBED_DIM) {
    for (let i = 0; i < SEMANTIC_EMBED_DIM; i += 1) {
      const v = raw[i]!;
      out[i] = Number.isFinite(v) ? v : 0;
    }
    return l2NormalizeInPlace(out);
  }

  if (len < SEMANTIC_EMBED_DIM) {
    for (let i = 0; i < SEMANTIC_EMBED_DIM; i += 1) {
      const v = raw[i % len]!;
      out[i] = Number.isFinite(v) ? v : 0;
    }
    return l2NormalizeInPlace(out);
  }

  for (let i = 0; i < len; i += 1) {
    const v = raw[i]!;
    if (!Number.isFinite(v)) continue;
    const block = (i / SEMANTIC_EMBED_DIM) | 0;
    const sign = block & 1 ? -1 : 1;
    out[i & (SEMANTIC_EMBED_DIM - 1)] += sign * v;
  }
  return l2NormalizeInPlace(out);
}

function getLru(key: string): SemanticEmbeddingCacheEntry | undefined {
  const hit = lruCache.get(key);
  if (!hit) return undefined;
  lruCache.delete(key);
  lruCache.set(key, hit);
  return hit;
}

function setLru(key: string, entry: SemanticEmbeddingCacheEntry): void {
  if (lruCache.has(key)) {
    lruCache.delete(key);
  } else if (lruCache.size >= MAX_LRU_ENTRIES) {
    const oldestKey = lruCache.keys().next().value;
    if (oldestKey !== undefined) {
      lruCache.delete(oldestKey);
    }
  }
  lruCache.set(key, entry);
}

function pumpWarmQueue(): void {
  while (activeWarmCount < MAX_CONCURRENT_WARMS && queuedTasks.size > 0) {
    const nextKey = queuedTasks.keys().next().value;
    if (nextKey === undefined) break;
    const task = queuedTasks.get(nextKey)!;
    queuedTasks.delete(nextKey);

    activeWarmCount += 1;
    const runPromise = (async () => {
      try {
        if (task.epoch !== cacheEpoch) return;
        const response = await callEmbeddings({
          text: task.rawText,
          userId: task.username,
          cognitiveMode: 'environment',
        });
        if (task.epoch !== cacheEpoch) return;
        if (Array.isArray(response.embeddings) && response.embeddings.length > 0) {
          const normalizedVec = foldEmbeddingTo1024(response.embeddings);
          setLru(task.key, {
            vector: normalizedVec,
            source: 'embedder',
            updatedAtMs: Date.now(),
          });
        }
      } catch {
        if (task.epoch === cacheEpoch) {
          const current = lruCache.get(task.key);
          if (current && current.source === 'hash_fallback') {
            current.lastWarmFailedAtMs = Date.now();
          }
        }
      } finally {
        activeWarmCount = Math.max(0, activeWarmCount - 1);
        inFlightTasks.delete(task.key);
        task.resolve();
        pumpWarmQueue();
      }
    })();

    inFlightTasks.set(task.key, runPromise);
  }
}

function enqueueWarm(
  key: string,
  rawText: string,
  username: string,
  forceRetry = false,
): Promise<void> | null {
  const trimmedUser = username.trim();
  if (!trimmedUser || trimmedUser === 'anonymous') return null;

  const existingInFlight = inFlightTasks.get(key);
  if (existingInFlight) return existingInFlight;

  const existingQueued = queuedTasks.get(key);
  if (existingQueued) return existingQueued.deferred;

  const cached = lruCache.get(key);
  if (cached?.source === 'embedder') {
    return Promise.resolve();
  }
  if (
    !forceRetry
    && cached?.lastWarmFailedAtMs !== undefined
    && Date.now() - cached.lastWarmFailedAtMs < OFFLINE_RETRY_BACKOFF_MS
  ) {
    return null;
  }

  if (queuedTasks.size >= MAX_QUEUED_WARMS) {
    if (!forceRetry) return null;
    const dropKey = queuedTasks.keys().next().value;
    if (dropKey !== undefined) {
      const dropped = queuedTasks.get(dropKey);
      queuedTasks.delete(dropKey);
      dropped?.resolve();
    }
  }

  let resolveFn!: () => void;
  const deferred = new Promise<void>(resolve => {
    resolveFn = resolve;
  });
  queuedTasks.set(key, {
    key,
    rawText: rawText.trim(),
    username: trimmedUser,
    epoch: cacheEpoch,
    deferred,
    resolve: resolveFn,
  });
  pumpWarmQueue();
  return inFlightTasks.get(key) ?? deferred;
}

/**
 * Synchronous `< 0.3 ms` embedding lookup for the 5 Hz SubconsciousCore loop:
 * - Returns cached L2-normalized neural embedding (`source: 'embedder'`) in O(1) when available.
 * - On miss, computes and caches `hashSemanticText1024(text)` (`source: 'hash_fallback'`)
 *   immediately and schedules a non-blocking background `callEmbeddings` upgrade when
 *   `options.username` is supplied and `options.triggerWarm !== false`.
 */
export function getSemanticEmbeddingSync(
  text: string,
  options?: GetSemanticEmbeddingOptions,
): Float32Array {
  const key = normalizeSemanticCacheKey(text);
  if (!key) {
    return new Float32Array(ZERO_EMBEDDING_1024);
  }

  const cached = getLru(key);
  if (cached) {
    if (
      cached.source === 'hash_fallback'
      && options?.username
      && options.triggerWarm !== false
    ) {
      void enqueueWarm(key, text, options.username, false);
    }
    return cached.vector;
  }

  const fallbackVector = hashSemanticText1024(text);
  setLru(key, {
    vector: fallbackVector,
    source: 'hash_fallback',
    updatedAtMs: Date.now(),
  });

  if (options?.username && options.triggerWarm !== false) {
    void enqueueWarm(key, text, options.username, false);
  }

  return fallbackVector;
}

/**
 * Explicitly warms one or more texts in the semantic embedding LRU cache
 * and awaits completion of their `callEmbeddings` requests (silently retaining
 * `hash_fallback` if the embedder is offline or unavailable).
 */
export async function warmSemanticEmbeddings(
  texts: string[],
  username?: string,
): Promise<void> {
  const pending: Promise<void>[] = [];
  for (const rawText of texts) {
    if (typeof rawText !== 'string') continue;
    const key = normalizeSemanticCacheKey(rawText);
    if (!key) continue;
    if (!lruCache.has(key)) {
      setLru(key, {
        vector: hashSemanticText1024(rawText),
        source: 'hash_fallback',
        updatedAtMs: Date.now(),
      });
    }
    if (username && username.trim() && username.trim() !== 'anonymous') {
      const task = enqueueWarm(key, rawText, username, true);
      if (task) pending.push(task);
    }
  }
  if (pending.length > 0) {
    await Promise.all(pending);
  }
}

/**
 * Fast Float32 cosine similarity in `[-1, 1]` (`0` when either vector has zero norm).
 */
export function cosineSimilarityFloat32(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) return 0;

  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < len; i += 1) {
    const va = a[i]!;
    const vb = b[i]!;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (!Number.isFinite(denom) || denom <= 1e-12) return 0;
  return Math.max(-1, Math.min(1, dot / denom));
}

export function getSemanticEmbeddingSource(text: string): SemanticEmbeddingSource | null {
  const key = normalizeSemanticCacheKey(text);
  if (!key) return null;
  return lruCache.get(key)?.source ?? null;
}

export function getSemanticEmbeddingCacheStats(): {
  size: number;
  inFlightCount: number;
  queuedCount: number;
  maxEntries: number;
} {
  return {
    size: lruCache.size,
    inFlightCount: inFlightTasks.size,
    queuedCount: queuedTasks.size,
    maxEntries: MAX_LRU_ENTRIES,
  };
}

/**
 * Resets the LRU cache and invalidates any in-flight background requests for deterministic tests.
 */
export function resetSemanticEmbeddingCache(): void {
  cacheEpoch += 1;
  lruCache.clear();
  for (const task of queuedTasks.values()) {
    task.resolve();
  }
  queuedTasks.clear();
  inFlightTasks.clear();
  activeWarmCount = 0;
}
