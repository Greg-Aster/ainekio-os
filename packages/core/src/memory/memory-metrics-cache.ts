/**
 * Memory Metrics Cache
 *
 * Provides stale-but-fast memory metrics by computing them through the
 * canonical profile-scoped, encryption-aware episodic scanner and vector index
 * status owner, and persisting state/memory-metrics.json through storageClient.
 */

import type { getProfilePaths } from '../storage/paths.js';
import { audit } from '../system/audit.js';
import { isProfileEncrypted, isProfileUnlocked } from '../security/encryption.js';
import { scanEpisodicMemoryRecords } from './memory.js';
import { storageClient } from '../storage/storage-client.js';
import { getIndexStatus } from './vector-index.js';

type ProfilePaths = ReturnType<typeof getProfilePaths>;

export interface MemoryMetrics {
  totalMemories: number;
  memoriesByType: Record<string, number>;
  vectorIndexCoverage: number; // Percentage of memories with embeddings
  lastCaptureTimestamp: string;
  conversationSummaries: number;
  recentToolInvocations: number;
  recentFileOperations: number;
  memoryGrowthRate: number; // Memories per day (last 7 days)
  lastUpdated: string;
  computationTimeMs: number;
}

const CACHE_FILE_NAME = 'memory-metrics.json';
const CACHE_UPDATE_INTERVAL = 5 * 60 * 1000; // 5 minutes

// Coalesce concurrent in-flight metrics computations per profile.
const inFlightComputations = new Map<string, Promise<MemoryMetrics>>();

export interface MemoryMetricsOptions {
  forceFresh?: boolean;
  profilePaths?: ProfilePaths;
  profileName?: string;
}

function assertProfileMetricsReady(
  profileName: string,
  options: { write?: boolean } = {},
): string {
  const normalized = typeof profileName === 'string' ? profileName.trim() : '';
  if (!normalized || normalized === 'anonymous') {
    throw new Error('Memory metrics require an authenticated profile username');
  }
  const resolved = storageClient.resolveProfileRoot(normalized);
  if (!resolved.success || !resolved.profileRoot) {
    throw new Error(resolved.error || `Cannot resolve profile root for ${normalized}`);
  }
  if (options.write && resolved.usingFallback) {
    throw new Error(
      `Write blocked: profile is in read-only fallback mode (${resolved.error || 'primary storage unavailable'})`
    );
  }
  const status = storageClient.status(normalized);
  if (!status.available && !resolved.usingFallback) {
    throw new Error(status.error || 'Profile is locked. Please unlock with your encryption password.');
  }
  if (isProfileEncrypted(resolved.profileRoot) && !isProfileUnlocked(resolved.profileRoot)) {
    throw new Error('Profile is locked. Please unlock with your encryption password.');
  }
  return normalized;
}

function runComputeMemoryMetrics(profileName: string): MemoryMetrics {
  const startTime = Date.now();
  assertProfileMetricsReady(profileName);

  const indexStatus = getIndexStatus(undefined, profileName);

  let totalMemories = 0;
  const memoriesByType: Record<string, number> = {
    conversation: 0,
    chat: 0,
    inner_dialogue: 0,
    reflection: 0,
    observation: 0,
    dream: 0,
    action: 0,
    journal: 0,
    summary: 0,
    tool_invocation: 0,
    file_read: 0,
    file_write: 0,
    unknown: 0,
  };
  let lastCaptureTimestamp = '';
  let recentToolInvocations = 0;
  let recentFileOperations = 0;
  let conversationSummaries = 0;
  const memoryTimestamps: string[] = [];
  const now = Date.now();

  for (const outcome of scanEpisodicMemoryRecords(profileName)) {
    if (outcome.status === 'failed') {
      if (/locked/i.test(outcome.error)) {
        throw new Error(outcome.error);
      }
      continue;
    }

    const event = outcome.record.event;
    totalMemories++;

    const type = event.type || 'unknown';
    memoriesByType[type] = (memoriesByType[type] || 0) + 1;

    if (type === 'summary') {
      conversationSummaries++;
    }

    if (event.timestamp) {
      memoryTimestamps.push(event.timestamp);

      const tsMs = Date.parse(event.timestamp);
      const ageMs = now - tsMs;
      if (type === 'tool_invocation' && Number.isFinite(ageMs) && ageMs >= 0 && ageMs < 86_400_000) {
        recentToolInvocations++;
      }

      if ((type === 'file_read' || type === 'file_write') && Number.isFinite(ageMs) && ageMs >= 0 && ageMs < 86_400_000) {
        recentFileOperations++;
      }

      if (!lastCaptureTimestamp || event.timestamp > lastCaptureTimestamp) {
        lastCaptureTimestamp = event.timestamp;
      }
    }
  }

  const indexedItems = indexStatus.exists ? indexStatus.items : 0;
  const vectorIndexCoverage = indexStatus.exists && totalMemories > 0
    ? Math.round((indexedItems / totalMemories) * 100)
    : 0;

  const sevenDaysAgo = now - (7 * 86_400_000);
  const recentMemories = memoryTimestamps.filter(ts => {
    const tsMs = Date.parse(ts);
    return Number.isFinite(tsMs) && tsMs > sevenDaysAgo;
  });
  const memoryGrowthRate = Math.round((recentMemories.length / 7) * 10) / 10;

  return {
    totalMemories,
    memoriesByType,
    vectorIndexCoverage,
    lastCaptureTimestamp,
    conversationSummaries,
    recentToolInvocations,
    recentFileOperations,
    memoryGrowthRate,
    lastUpdated: new Date().toISOString(),
    computationTimeMs: Date.now() - startTime,
  };
}

/**
 * Compute memory metrics for a user profile using the canonical episodic
 * scanner and vector index status owner. Concurrent in-flight calls for the
 * same profile coalesce onto one computation.
 */
export async function computeMemoryMetrics(profileName: string): Promise<MemoryMetrics>;
export async function computeMemoryMetrics(
  profilePaths: ProfilePaths,
  profileName: string,
): Promise<MemoryMetrics>;
export async function computeMemoryMetrics(
  profilePathsOrName: ProfilePaths | string,
  maybeProfileName?: string,
): Promise<MemoryMetrics> {
  const rawName = typeof profilePathsOrName === 'string' ? profilePathsOrName : maybeProfileName ?? '';
  const profileName = assertProfileMetricsReady(rawName);

  const existing = inFlightComputations.get(profileName);
  if (existing) {
    return existing;
  }

  const computation = Promise.resolve().then(() => runComputeMemoryMetrics(profileName));
  inFlightComputations.set(profileName, computation);
  try {
    return await computation;
  } finally {
    if (inFlightComputations.get(profileName) === computation) {
      inFlightComputations.delete(profileName);
    }
  }
}

/**
 * Write metrics to state/memory-metrics.json through storageClient
 * (atomic, encryption-aware, lock-enforcing, blocking fallback writes).
 */
export async function writeMetricsToCache(
  profileName: string,
  metrics: MemoryMetrics,
): Promise<void>;
export async function writeMetricsToCache(
  profilePaths: ProfilePaths,
  profileName: string,
  metrics: MemoryMetrics,
): Promise<void>;
export async function writeMetricsToCache(
  profilePathsOrName: ProfilePaths | string,
  profileNameOrMetrics: string | MemoryMetrics,
  maybeMetrics?: MemoryMetrics,
): Promise<void> {
  const rawName = typeof profilePathsOrName === 'string'
    ? profilePathsOrName
    : (profileNameOrMetrics as string);
  const metrics = typeof profilePathsOrName === 'string'
    ? (profileNameOrMetrics as MemoryMetrics)
    : maybeMetrics!;

  const profileName = assertProfileMetricsReady(rawName, { write: true });
  const writeResult = storageClient.writeSync({
    username: profileName,
    category: 'state',
    relativePath: CACHE_FILE_NAME,
    data: JSON.stringify(metrics, null, 2),
    encoding: 'utf8',
  });

  if (!writeResult.success) {
    audit({
      level: 'warn',
      category: 'system',
      event: 'memory_metrics_cache_write_failed',
      details: {
        profile: profileName,
        error: writeResult.error || 'Unknown storage write error',
      },
      actor: 'system',
    });
    throw new Error(writeResult.error || 'Failed to write memory metrics cache');
  }

  audit({
    level: 'info',
    category: 'system',
    event: 'memory_metrics_cache_updated',
    details: {
      profile: profileName,
      metrics,
    },
    actor: 'system',
  });
}

/**
 * Read metrics from state/memory-metrics.json through storageClient.
 * Propagates locked-profile errors; returns null only on cache miss or corrupt cache.
 */
export async function readMetricsFromCache(profileName: string): Promise<MemoryMetrics | null>;
export async function readMetricsFromCache(
  profilePaths: ProfilePaths,
  profileName: string,
): Promise<MemoryMetrics | null>;
export async function readMetricsFromCache(
  profilePathsOrName: ProfilePaths | string,
  maybeProfileName?: string,
): Promise<MemoryMetrics | null> {
  const rawName = typeof profilePathsOrName === 'string' ? profilePathsOrName : maybeProfileName ?? '';
  const profileName = assertProfileMetricsReady(rawName);

  const request = {
    username: profileName,
    category: 'state' as const,
    relativePath: CACHE_FILE_NAME,
  };
  if (!storageClient.exists(request)) {
    audit({
      level: 'info',
      category: 'system',
      event: 'memory_metrics_cache_miss',
      details: { profile: profileName, reason: 'cache_file_not_found' },
      actor: 'system',
    });
    return null;
  }

  const readResult = storageClient.readSync({ ...request, encoding: 'utf8' });
  if (!readResult.success || readResult.data === undefined) {
    if (/locked/i.test(readResult.error || '')) {
      throw new Error(readResult.error);
    }
    audit({
      level: 'warn',
      category: 'system',
      event: 'memory_metrics_cache_read_failed',
      details: {
        profile: profileName,
        error: readResult.error || 'Unknown storage read error',
      },
      actor: 'system',
    });
    return null;
  }

  try {
    return JSON.parse(String(readResult.data)) as MemoryMetrics;
  } catch (error) {
    audit({
      level: 'warn',
      category: 'system',
      event: 'memory_metrics_cache_read_failed',
      details: {
        profile: profileName,
        error: (error as Error).message,
      },
      actor: 'system',
    });
    return null;
  }
}

/**
 * Recompute and persist the metrics cache for a profile.
 * Propagates locked-profile and storage failures.
 */
export async function updateMetricsCache(
  username: string,
  options: { profilePaths?: ProfilePaths; profileName?: string } = {},
): Promise<void> {
  const profileName = options.profileName ?? username;
  try {
    const metrics = await computeMemoryMetrics(profileName);
    await writeMetricsToCache(profileName, metrics);
  } catch (error) {
    audit({
      level: 'error',
      category: 'system',
      event: 'memory_metrics_cache_update_failed',
      details: {
        profile: profileName,
        error: (error as Error).message,
      },
      actor: 'system',
    });
    throw error;
  }
}

/**
 * Get memory metrics with cache-first strategy.
 * Returns cached metrics if fresh (< 5 minutes old), otherwise recomputes
 * (coalescing concurrent in-flight computations per profile) and persists cache.
 * Propagates locked-profile errors without caching or fabricating zeros.
 */
export async function getMemoryMetrics(
  username: string,
  options: MemoryMetricsOptions = {},
): Promise<MemoryMetrics> {
  const profileName = assertProfileMetricsReady(options.profileName ?? username);

  if (!options.forceFresh) {
    const cached = await readMetricsFromCache(profileName);
    if (cached) {
      const cacheAge = Date.now() - Date.parse(cached.lastUpdated);
      if (Number.isFinite(cacheAge) && cacheAge >= 0 && cacheAge < CACHE_UPDATE_INTERVAL) {
        return cached;
      }
    }
  }

  const metrics = await computeMemoryMetrics(profileName);

  try {
    await writeMetricsToCache(profileName, metrics);
  } catch (error) {
    // Re-throw lock errors; tolerate read-only fallback cache-write refusal on reads
    if (/locked/i.test((error as Error).message)) {
      throw error;
    }
  }

  return metrics;
}

/**
 * Invalidate metrics cache for a user through storageClient.
 */
export async function invalidateMetricsCache(profileName: string): Promise<void>;
export async function invalidateMetricsCache(
  profilePaths: ProfilePaths,
  profileName: string,
): Promise<void>;
export async function invalidateMetricsCache(
  profilePathsOrName: ProfilePaths | string,
  maybeProfileName?: string,
): Promise<void> {
  const rawName = typeof profilePathsOrName === 'string' ? profilePathsOrName : maybeProfileName ?? '';
  const profileName = assertProfileMetricsReady(rawName, { write: true });

  const result = await storageClient.delete({
    username: profileName,
    category: 'state',
    relativePath: CACHE_FILE_NAME,
  });

  if (!result.success) {
    audit({
      level: 'warn',
      category: 'system',
      event: 'memory_metrics_cache_invalidation_failed',
      details: {
        profile: profileName,
        error: result.error || 'Unknown storage delete error',
      },
      actor: 'system',
    });
    if (/locked/i.test(result.error || '')) {
      throw new Error(result.error);
    }
    return;
  }

  audit({
    level: 'info',
    category: 'system',
    event: 'memory_metrics_cache_invalidated',
    details: { profile: profileName },
    actor: 'system',
  });
}
