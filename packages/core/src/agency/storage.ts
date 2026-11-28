/**
 * Agency Storage Helpers
 *
 * Provides convenient methods for reading/writing agency data
 * using the centralized storage router.
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { getUserContext } from '../context.js';
import { audit } from '../audit.js';
import { eventBus } from '../infrastructure/event-bus/client.js';
import { deleteProfileData, storageClient, validateProfileDeletion } from '../storage-client.js';
import { ENCRYPTED_EXTENSION } from '../encryption.js';
import type {
  Desire,
  DesireStatus,
  DesirePlan,
  DesireReview,
  AgencyConfig,
  AgencyMetrics,
  DesireScratchpadEntry,
  DesireScratchpadSummary,
  DesireScratchpadEntryType,
  DesireOutcomeReview,
  DesireExecution,
  DesireMilestone,
  DesireGoalProgress,
  DesireEvidence,
} from './types.js';
import { statusToStage, initializeDesireMetrics } from './types.js';
import { isDesireActivationEligible } from './desire-strength.js';
import {
  ACTIVE_DESIRE_STATUSES,
  NEEDS_ACTION_DESIRE_STATUSES,
  OPEN_DESIRE_STATUSES,
  TERMINAL_DESIRE_STATUSES,
} from './lifecycle-policy.js';

// ============================================================================
// Constants
// ============================================================================

// Desires are stored under persona/desires/ (identity-related)
// Accessible via both config/desires and memory/agency routes
const CATEGORY = 'config' as const;
const SUBCATEGORY = 'desires' as const;

// Folder-based storage: each desire has its own folder at folders/{id}/
const FOLDER_BASE = 'folders';

function notifyAgencyChange(username?: string, desireId?: string): void {
  eventBus.emit('core', 'agency.changed', {
    username: username ?? getUserContext()?.username,
    desireId,
    revision: randomUUID(),
  });
}

/** Profile-relative Agency history for the existing confirmed memory reset. */
export function getAgencyHistoryResetPaths(username: string): string[] {
  const resolved = storageClient.resolvePath({ username, category: CATEGORY, subcategory: SUBCATEGORY });
  if (!resolved.success || !resolved.path || !resolved.profileRoot || resolved.error) {
    throw new Error(resolved.error || 'Agency storage is unavailable');
  }
  const relativeRoot = path.relative(resolved.profileRoot, resolved.path);
  validateProfileDeletion(username, [relativeRoot]);
  let entries: string[];
  try { entries = fs.readdirSync(resolved.path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  // Configuration is retained; manifests, plans, legacy copies, migration
  // backups, metrics and the generator's evidence history are erased together.
  return entries.filter(name => name !== 'config.json' && name !== `config.json${ENCRYPTED_EXTENSION}`)
    .map(name => path.join(relativeRoot, name));
}


// ============================================================================
// Desire Storage (Folder-Based)
// ============================================================================

/**
 * Get the folder path for a desire.
 */
export function getDesireFolderPath(desireId: string): string {
  return `${FOLDER_BASE}/${desireId}`;
}

/**
 * Ensure desire folder exists.
 */
async function ensureDesireFolder(desireId: string, username?: string): Promise<void> {
  const folderPath = getDesireFolderPath(desireId);
  const subdirs = ['scratchpad', 'plans', 'reviews', 'executions'];

  for (const subdir of subdirs) {
    const written = await storageClient.write({
      username,
      category: CATEGORY,
      subcategory: SUBCATEGORY,
      relativePath: `${folderPath}/${subdir}/.gitkeep`,
      data: '',
      encoding: 'utf8',
    });
    if (!written.success) throw new Error(written.error || 'Failed to persist Agency data');
  }
}

/**
 * Save a desire to storage.
 * Uses folder-based storage: folders/{id}/manifest.json
 */
export async function saveDesire(desire: Desire, username?: string): Promise<void> {
  const folderPath = getDesireFolderPath(desire.id);

  // Ensure folder exists
  await ensureDesireFolder(desire.id, username);

  // Save manifest
  const written = await storageClient.write({
    username,
    category: CATEGORY,
    subcategory: SUBCATEGORY,
    relativePath: `${folderPath}/manifest.json`,
    data: JSON.stringify({
      ...desire,
      folderPath,
      currentStage: statusToStage(desire.status),
      metrics: desire.metrics || initializeDesireMetrics(),
    }, null, 2),
    encoding: 'utf8',
  });
  if (!written.success) throw new Error(written.error || 'Failed to persist Agency data');
  notifyAgencyChange(username, desire.id);
}

/** Preserve the exact pre-migration manifest in an inert, timestamped backup. */
export async function saveDesireMigrationBackup(
  migrationId: string,
  desire: Desire,
  username?: string,
): Promise<void> {
  if (!/^[a-zA-Z0-9_-]+$/.test(migrationId)) throw new Error('Invalid Agency migration ID');
  const written = await storageClient.write({
    username,
    category: CATEGORY,
    subcategory: SUBCATEGORY,
    relativePath: `migration-backups/${migrationId}/${desire.id}.json`,
    data: JSON.stringify(desire, null, 2),
    encoding: 'utf8',
  });
  if (!written.success) throw new Error(written.error || 'Failed to persist Agency data');
}

/**
 * Load a desire by ID.
 * Loads from folder-based storage: folders/{id}/manifest.json
 */
export async function loadDesire(desireId: string, username?: string): Promise<Desire | null> {
  const folderPath = getDesireFolderPath(desireId);

  const result = await storageClient.read({
    username,
    category: CATEGORY,
    subcategory: SUBCATEGORY,
    relativePath: `${folderPath}/manifest.json`,
    encoding: 'utf8',
  });

  if (result.success && result.data) {
    return JSON.parse(result.data as string) as Desire;
  }

  return null;
}

/**
 * Delete a desire from storage.
 * Removes from both folder-based and legacy status-based storage.
 */
export async function deleteDesire(desire: Desire, username?: string): Promise<void> {
  const legacyStatuses = [
    'nascent', 'pending', 'evaluating', 'planning', 'questioning', 'reviewing',
    'approved', 'awaiting_approval', 'executing', 'awaiting_review',
    'needs_attention', 'paused', 'completed', 'rejected', 'abandoned',
    'archived', 'failed', 'active', 'executed',
  ];
  const paths = [
    `${getDesireFolderPath(desire.id)}/manifest.json`,
    ...legacyStatuses.flatMap(status => [`${status}/${desire.id}.json`, `desires/${status}/${desire.id}.json`]),
  ];
  for (const relativePath of paths) {
    const removed = await storageClient.delete({ username, category: CATEGORY, subcategory: SUBCATEGORY, relativePath });
    if (!removed.success) throw new Error(removed.error || 'Failed to delete desire');
  }
  // Plans, scratchpad and execution history remain for audit.
  notifyAgencyChange(username, desire.id);
}

/**
 * Prune terminal desire folders older than config.limits.retentionDays.
 * A retentionDays bucket set to 0 disables pruning for that bucket.
 */
export async function pruneExpiredDesires(
  username: string,
  config: AgencyConfig,
  nowIso = new Date().toISOString(),
): Promise<string[]> {
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(nowMs)) return [];
  const resolved = storageClient.resolvePath({ username, category: CATEGORY, subcategory: SUBCATEGORY });
  if (!resolved.success || !resolved.path || !resolved.profileRoot || resolved.error) return [];
  const relativeRoot = path.relative(resolved.profileRoot, resolved.path);

  const all = await listAllDesires(username);
  const prunedIds: string[] = [];
  for (const desire of all) {
    if (!TERMINAL_DESIRE_STATUSES.includes(desire.status)) continue;
    const days = desire.status === 'completed' || desire.status === 'failed'
      ? config.limits.retentionDays.completed
      : desire.status === 'rejected'
        ? config.limits.retentionDays.rejected
        : config.limits.retentionDays.abandoned;
    if (!Number.isInteger(days) || days <= 0) continue;
    const anchorMs = Date.parse(desire.completedAt || desire.updatedAt || desire.createdAt);
    if (!Number.isFinite(anchorMs) || nowMs - anchorMs <= days * 86_400_000) continue;

    const folderRel = path.join(relativeRoot, getDesireFolderPath(desire.id));
    await deleteProfileData(username, [folderRel]);
    await deleteDesire(desire, username);
    prunedIds.push(desire.id);
  }
  if (prunedIds.length > 0) {
    audit({
      category: 'agent',
      level: 'info',
      event: 'desires_retention_pruned',
      actor: 'desire-agent',
      details: { username, count: prunedIds.length, desireIds: prunedIds },
    });
    notifyAgencyChange(username);
  }
  return prunedIds;
}

/**
 * Move a desire to a new status.
 * With folder-based storage, this just updates the manifest - no file moving needed.
 */
export async function moveDesire(
  desire: Desire,
  _oldStatus: DesireStatus,
  _newStatus: DesireStatus,
  username?: string
): Promise<void> {
  // With folder-based storage, status is just a field in the manifest
  // No file moving needed - just save the updated desire
  await saveDesire(desire, username);
}

/**
 * List desires by status.
 * Reads the canonical folder records plus any not-yet-migrated legacy records.
 */
export async function listDesiresByStatus(
  status: DesireStatus,
  username?: string
): Promise<Desire[]> {
  // Get all desires from folders, filter by status
  const allDesires = await listAllDesires(username);
  return allDesires.filter(d => d.status === status);
}

/**
 * List all active desires (in evaluation, planning, reviewing, etc.).
 * Uses folder-based storage only.
 */
export async function listActiveDesires(username?: string): Promise<Desire[]> {
  const allDesires = await listAllDesires(username);
  return allDesires.filter(d => ACTIVE_DESIRE_STATUSES.includes(d.status));
}

export async function listOpenDesires(username?: string): Promise<Desire[]> {
  const allDesires = await listAllDesires(username);
  return allDesires.filter(d => OPEN_DESIRE_STATUSES.includes(d.status));
}

export async function listDesiresNeedingAction(username?: string): Promise<Desire[]> {
  const allDesires = await listAllDesires(username);
  return allDesires.filter(d => NEEDS_ACTION_DESIRE_STATUSES.includes(d.status));
}

export async function listTerminalDesires(username?: string): Promise<Desire[]> {
  const allDesires = await listAllDesires(username);
  return allDesires.filter(d => TERMINAL_DESIRE_STATUSES.includes(d.status));
}

/**
 * List all pending desires (waiting for threshold).
 */
export async function listPendingDesires(username?: string): Promise<Desire[]> {
  return listDesiresByStatus('pending', username);
}

/**
 * List all nascent desires (just generated).
 */
export async function listNascentDesires(username?: string): Promise<Desire[]> {
  return listDesiresByStatus('nascent', username);
}

/**
 * List all desires awaiting user approval.
 * Uses folder-based storage only.
 */
export async function listDesiresPendingApproval(username?: string): Promise<Desire[]> {
  return listDesiresByStatus('awaiting_approval', username);
}

/**
 * Get count of desires by status.
 */
export async function getDesireCount(status: DesireStatus, username?: string): Promise<number> {
  const desires = await listDesiresByStatus(status, username);
  return desires.length;
}

// ============================================================================
// Plan Storage
// ============================================================================

/**
 * Save a plan to storage.
 */
export async function savePlan(plan: DesirePlan, username?: string): Promise<void> {
  const written = await storageClient.write({
    username,
    category: CATEGORY,
    subcategory: SUBCATEGORY,
    relativePath: `plans/${plan.id}.json`,
    data: JSON.stringify(plan, null, 2),
    encoding: 'utf8',
  });
  if (!written.success) throw new Error(written.error || 'Failed to persist Agency data');
}

/**
 * Load a plan by ID.
 */
export async function loadPlan(planId: string, username?: string): Promise<DesirePlan | null> {
  const result = await storageClient.read({
    username,
    category: CATEGORY,
    subcategory: SUBCATEGORY,
    relativePath: `plans/${planId}.json`,
    encoding: 'utf8',
  });

  if (!result.success || !result.data) {
    return null;
  }

  return JSON.parse(result.data as string) as DesirePlan;
}

// ============================================================================
// Configuration Storage
// ============================================================================

/**
 * Load agency configuration.
 * First checks user profile, then falls back to system config.
 */
export async function loadAgencyConfig(username?: string): Promise<AgencyConfig | null> {
  // Try user-specific config first
  if (username) {
    const userResult = await storageClient.read({
      username,
      category: CATEGORY,
      subcategory: SUBCATEGORY,
      relativePath: 'config.json',
      encoding: 'utf8',
    });

    if (userResult.success && userResult.data) {
      return JSON.parse(userResult.data as string) as AgencyConfig;
    }

    if (!userResult.success && !userResult.error?.startsWith('File not found:')) {
      throw new Error(`Failed to load Agency configuration for ${username}: ${userResult.error || 'unknown storage error'}`);
    }
  }

  // Fall back to system config (etc/agency.json)
  // This is handled by the config module
  return null;
}

/**
 * Save agency configuration override for a user.
 */
export async function saveAgencyConfig(config: AgencyConfig, username?: string): Promise<void> {
  const written = await storageClient.write({
    username,
    category: CATEGORY,
    subcategory: SUBCATEGORY,
    relativePath: 'config.json',
    data: JSON.stringify(config, null, 2),
    encoding: 'utf8',
  });
  if (!written.success) throw new Error(written.error || 'Failed to persist Agency data');
  notifyAgencyChange(username, undefined);
}

// ============================================================================
// Metrics Storage
// ============================================================================

/**
 * Load agency metrics.
 */
export async function loadMetrics(username?: string): Promise<AgencyMetrics | null> {
  const result = await storageClient.read({
    username,
    category: CATEGORY,
    subcategory: SUBCATEGORY,
    relativePath: 'metrics/agency-stats.json',
    encoding: 'utf8',
  });

  if (!result.success || !result.data) {
    return null;
  }

  return JSON.parse(result.data as string) as AgencyMetrics;
}

/**
 * Save agency metrics.
 */
export async function saveMetrics(metrics: AgencyMetrics, username?: string): Promise<void> {
  const written = await storageClient.write({
    username,
    category: CATEGORY,
    subcategory: SUBCATEGORY,
    relativePath: 'metrics/agency-stats.json',
    data: JSON.stringify(metrics, null, 2),
    encoding: 'utf8',
  });
  if (!written.success) throw new Error(written.error || 'Failed to persist Agency data');
  notifyAgencyChange(username, undefined);
}

/**
 * Initialize metrics if they don't exist.
 */
export async function initializeMetrics(username?: string): Promise<AgencyMetrics> {
  const existing = await loadMetrics(username);
  if (existing) {
    return existing;
  }

  const initial: AgencyMetrics = {
    totalGenerated: 0,
    totalCompleted: 0,
    totalRejected: 0,
    totalAbandoned: 0,
    totalFailed: 0,
    completedToday: 0,
    avgActivationStrength: 0,
    avgTimeToCompletion: 0,
    successRate: 0,
    updatedAt: new Date().toISOString(),
  };

  await saveMetrics(initial, username);
  return initial;
}

/** Numeric metric keys for type safety */
type NumericMetricKey = Exclude<keyof AgencyMetrics, 'updatedAt'>;

/**
 * Update a specific numeric metric.
 */
export async function updateMetric(
  key: NumericMetricKey,
  value: number,
  username?: string
): Promise<void> {
  const metrics = await loadMetrics(username) || await initializeMetrics(username);

  // Create updated metrics object
  const updated: AgencyMetrics = {
    ...metrics,
    [key]: value,
    updatedAt: new Date().toISOString(),
  };

  await saveMetrics(updated, username);
}

/**
 * Increment a counter metric.
 */
export async function incrementMetric(
  key: NumericMetricKey,
  amount: number = 1,
  username?: string
): Promise<void> {
  const metrics = await loadMetrics(username) || await initializeMetrics(username);

  const current = metrics[key] || 0;
  const updated: AgencyMetrics = {
    ...metrics,
    [key]: current + amount,
    updatedAt: new Date().toISOString(),
  };

  await saveMetrics(updated, username);
}

// ============================================================================
// Utility Functions
// ============================================================================

/**
 * Check if agency storage exists for a user.
 */
export function agencyStorageExists(username?: string): boolean {
  return storageClient.exists({
    username,
    category: CATEGORY,
    subcategory: SUBCATEGORY,
  });
}

/**
 * Initialize agency storage directories.
 * Creates folder-based storage structure under persona/desires/folders/
 *
 * NOTE: Legacy status-based directories (nascent/, pending/, active/, etc.)
 * are no longer created. All desires now use folder-based storage at:
 *   folders/<desire-id>/manifest.json
 */
export async function initializeAgencyStorage(username?: string): Promise<void> {
  // Only create folder-based storage structure
  const dirs = [
    'folders',   // Main folder-based storage
    'metrics',   // Global metrics
  ];

  // Create a placeholder file in each directory to ensure they exist
  for (const dir of dirs) {
    const placeholderPath = `${dir}/.gitkeep`;
    if (!storageClient.exists({
      username,
      category: CATEGORY,
      subcategory: SUBCATEGORY,
      relativePath: placeholderPath,
    })) {
      const written = await storageClient.write({
        username,
        category: CATEGORY,
        subcategory: SUBCATEGORY,
        relativePath: placeholderPath,
        data: '',
        encoding: 'utf8',
      });
      if (!written.success) throw new Error(written.error || 'Failed to persist Agency data');
    }
  }
}

/**
 * Get all desires (across all statuses).
 * Uses folder-based storage with fallback to legacy status directories.
 * This read is deliberately side-effect free. Legacy migration is an explicit,
 * dry-run-first owner operation rather than a hidden consequence of listing.
 */
export async function listAllDesires(username?: string): Promise<Desire[]> {
  // First get desires from folder-based storage
  const folderDesires = await listDesiresFromFolders(username);
  const folderIds = new Set(folderDesires.map(d => d.id));

  // Then check legacy status directories for any not in folders
  const legacyDesires = await listDesiresFromLegacyDirectories(username);
  const missingById = new Map<string, Desire>();
  for (const desire of legacyDesires) {
    if (!folderIds.has(desire.id) && !missingById.has(desire.id)) {
      missingById.set(desire.id, desire);
    }
  }

  return [...folderDesires, ...missingById.values()];
}

/**
 * List desires from legacy status-based directories.
 * These are the old storage format where desires were stored in directories
 * named after their status (pending/, active/, etc.).
 */
async function listDesiresFromLegacyDirectories(username?: string): Promise<Desire[]> {
  // Note: 'active' is not a valid DesireStatus but exists as a legacy directory
  const legacyStatuses: string[] = [
    'nascent', 'pending', 'evaluating', 'planning', 'questioning', 'reviewing',
    'approved', 'awaiting_approval', 'executing', 'awaiting_review',
    'needs_attention', 'paused', 'completed', 'rejected', 'abandoned', 'archived', 'failed', 'active',
  ];

  const desires: Desire[] = [];

  for (const status of legacyStatuses) {
    try {
      const result = await storageClient.list({
        username,
        category: CATEGORY,
        subcategory: SUBCATEGORY,
        relativePath: status,
      });

      if (!result.success || !result.files) continue;

      for (const file of result.files) {
        if (!file.endsWith('.json')) continue;

        try {
          const content = await storageClient.read({
            username,
            category: CATEGORY,
            subcategory: SUBCATEGORY,
            relativePath: `${status}/${file}`,
            encoding: 'utf8',
          });

          if (content.success && content.data) {
            const desire = JSON.parse(content.data as string) as Desire;
            desires.push(desire);
          }
        } catch {
          // Skip malformed files
        }
      }
    } catch {
      // Directory might not exist
    }
  }

  // Also check nested desires/pending directory (known legacy location)
  try {
    const nestedResult = await storageClient.list({
      username,
      category: CATEGORY,
      subcategory: SUBCATEGORY,
      relativePath: 'desires/pending',
    });

    if (nestedResult.success && nestedResult.files) {
      for (const file of nestedResult.files) {
        if (!file.endsWith('.json')) continue;

        try {
          const content = await storageClient.read({
            username,
            category: CATEGORY,
            subcategory: SUBCATEGORY,
            relativePath: `desires/pending/${file}`,
            encoding: 'utf8',
          });

          if (content.success && content.data) {
            const desire = JSON.parse(content.data as string) as Desire;
            desires.push(desire);
          }
        } catch {
          // Skip malformed files
        }
      }
    }
  } catch {
    // Nested directory might not exist
  }

  return desires;
}

// ============================================================================
// Folder-Based Desire Storage (New Architecture)
// ============================================================================
// Each desire gets its own folder with structure:
//   desires/folders/<desire-id>/
//     manifest.json       - Core desire data (minimal, fast to load)
//     scratchpad/         - Individual event files
//       0001-origin.json
//       0002-reinforcement.json
//     plans/              - Versioned plans
//       v1.json
//       v2.json
//     reviews/            - Outcome reviews
//       outcome-001.json
//     executions/         - Execution attempts
//       attempt-001.json
// ============================================================================

import {
  getScratchpadEntryFilename,
  updateScratchpadSummary,
  initializeScratchpadSummary,
} from './types.js';

/**
 * Create desire folder structure
 */
export async function createDesireFolder(desireId: string, username?: string): Promise<string> {
  await ensureDesireFolder(desireId, username);
  return getDesireFolderPath(desireId);
}

/**
 * Save desire manifest (core data only, references other files)
 */
export async function saveDesireManifest(desire: Desire, username?: string): Promise<void> {
  await saveDesire(desire, username);
}

/**
 * Load desire from folder (manifest only)
 */
export async function loadDesireFromFolder(desireId: string, username?: string): Promise<Desire | null> {
  return loadDesire(desireId, username);
}

/**
 * Add a scratchpad entry to a desire's folder.
 * The explicit Agency migration owns legacy conversion; this writer only
 * appends to an existing canonical folder record.
 */
export async function addScratchpadEntryToFolder(
  desireId: string,
  entry: DesireScratchpadEntry,
  username?: string
): Promise<DesireScratchpadSummary> {
  const folderPath = getDesireFolderPath(desireId);

  // Load current manifest to get scratchpad summary
  let desire = await loadDesireFromFolder(desireId, username);

  if (!desire) {
    throw new Error(`Canonical desire ${desireId} not found`);
  }

  const idempotencyKey = typeof entry.data?.idempotencyKey === 'string'
    ? entry.data.idempotencyKey.trim()
    : '';
  if (idempotencyKey) {
    const filenames = await listScratchpadEntries(desireId, username);
    for (const filename of filenames) {
      const existing = await loadScratchpadEntry(desireId, filename, username);
      if (existing?.data?.idempotencyKey === idempotencyKey) {
        return desire.scratchpad || initializeScratchpadSummary();
      }
    }
  }

  // Update scratchpad summary
  const summary = desire.scratchpad || initializeScratchpadSummary();
  const entryNumber = summary.lastEntryNumber + 1;
  const filename = getScratchpadEntryFilename(entryNumber, entry.type as DesireScratchpadEntryType);

  // Save the entry file
  const written = await storageClient.write({
    username,
    category: CATEGORY,
    subcategory: SUBCATEGORY,
    relativePath: `${folderPath}/scratchpad/${filename}`,
    data: JSON.stringify(entry, null, 2),
    encoding: 'utf8',
  });
  if (!written.success) throw new Error(written.error || 'Failed to persist Agency data');

  // Update manifest with new summary
  desire.scratchpad = updateScratchpadSummary(summary, entry);
  await saveDesireManifest(desire, username);
  return desire.scratchpad;
}

/**
 * List scratchpad entries for a desire
 */
export async function listScratchpadEntries(desireId: string, username?: string): Promise<string[]> {
  const folderPath = getDesireFolderPath(desireId);

  const result = await storageClient.list({
    username,
    category: CATEGORY,
    subcategory: SUBCATEGORY,
    relativePath: `${folderPath}/scratchpad`,
  });

  if (!result.success || !result.files) {
    return [];
  }

  return result.files.filter(f => f.endsWith('.json')).sort();
}

/**
 * Load a specific scratchpad entry
 */
export async function loadScratchpadEntry(
  desireId: string,
  filename: string,
  username?: string
): Promise<DesireScratchpadEntry | null> {
  const folderPath = getDesireFolderPath(desireId);

  const result = await storageClient.read({
    username,
    category: CATEGORY,
    subcategory: SUBCATEGORY,
    relativePath: `${folderPath}/scratchpad/${filename}`,
    encoding: 'utf8',
  });

  if (!result.success || !result.data) {
    return null;
  }

  return JSON.parse(result.data as string) as DesireScratchpadEntry;
}

/**
 * Load all scratchpad entries for a desire (paginated)
 */
export async function loadScratchpadEntriesPaginated(
  desireId: string,
  offset: number = 0,
  limit: number = 10,
  username?: string
): Promise<{ entries: DesireScratchpadEntry[]; total: number }> {
  const files = await listScratchpadEntries(desireId, username);
  const total = files.length;

  // Get subset of files (most recent first)
  const reversed = files.slice().reverse();
  const subset = reversed.slice(offset, offset + limit);

  const entries: DesireScratchpadEntry[] = [];
  for (const filename of subset) {
    const entry = await loadScratchpadEntry(desireId, filename, username);
    if (entry) {
      entries.push(entry);
    }
  }

  return { entries, total };
}

/**
 * Save a plan to desire folder
 */
export async function savePlanToFolder(
  desireId: string,
  plan: DesirePlan,
  username?: string
): Promise<void> {
  const folderPath = getDesireFolderPath(desireId);

  const written = await storageClient.write({
    username,
    category: CATEGORY,
    subcategory: SUBCATEGORY,
    relativePath: `${folderPath}/plans/v${plan.version}.json`,
    data: JSON.stringify(plan, null, 2),
    encoding: 'utf8',
  });
  if (!written.success) throw new Error(written.error || 'Failed to persist Agency data');
  notifyAgencyChange(username, desireId);

  // Update manifest metrics
  const desire = await loadDesireFromFolder(desireId, username);
  if (desire && desire.metrics) {
    desire.metrics.planVersionCount++;
    await saveDesireManifest(desire, username);
  }
}

/**
 * List all plan versions for a desire
 */
export async function listPlanVersions(desireId: string, username?: string): Promise<string[]> {
  const folderPath = getDesireFolderPath(desireId);

  const result = await storageClient.list({
    username,
    category: CATEGORY,
    subcategory: SUBCATEGORY,
    relativePath: `${folderPath}/plans`,
  });

  if (!result.success || !result.files) {
    return [];
  }

  return result.files.filter(f => f.endsWith('.json')).sort();
}

/**
 * Load a specific plan version
 */
export async function loadPlanFromFolder(
  desireId: string,
  version: number,
  username?: string
): Promise<DesirePlan | null> {
  const folderPath = getDesireFolderPath(desireId);

  const result = await storageClient.read({
    username,
    category: CATEGORY,
    subcategory: SUBCATEGORY,
    relativePath: `${folderPath}/plans/v${version}.json`,
    encoding: 'utf8',
  });

  if (!result.success || !result.data) {
    return null;
  }

  return JSON.parse(result.data as string) as DesirePlan;
}

/** Save a plan or outcome review to the desire's canonical review folder. */
export async function saveDesireReviewToFolder(
  desireId: string,
  review: DesireReview | DesireOutcomeReview,
  username?: string
): Promise<void> {
  const folderPath = getDesireFolderPath(desireId);

  const written = await storageClient.write({
    username,
    category: CATEGORY,
    subcategory: SUBCATEGORY,
    relativePath: `${folderPath}/reviews/${review.id}.json`,
    data: JSON.stringify(review, null, 2),
    encoding: 'utf8',
  });
  if (!written.success) throw new Error(written.error || 'Failed to persist Agency data');
  notifyAgencyChange(username, desireId);
}

/** Load one plan or outcome review from the desire's canonical review folder. */
export async function loadDesireReviewFromFolder(
  desireId: string,
  reviewId: string,
  username?: string,
): Promise<DesireReview | DesireOutcomeReview | null> {
  const folderPath = getDesireFolderPath(desireId);
  const result = await storageClient.read({
    username,
    category: CATEGORY,
    subcategory: SUBCATEGORY,
    relativePath: `${folderPath}/reviews/${reviewId}.json`,
    encoding: 'utf8',
  });
  if (!result.success || !result.data) return null;
  return JSON.parse(result.data as string) as DesireReview | DesireOutcomeReview;
}

/**
 * Save an execution attempt to desire folder
 */
export async function saveExecutionToFolder(
  desireId: string,
  execution: DesireExecution,
  attemptNumber: number,
  username?: string
): Promise<void> {
  const folderPath = getDesireFolderPath(desireId);

  const written = await storageClient.write({
    username,
    category: CATEGORY,
    subcategory: SUBCATEGORY,
    relativePath: `${folderPath}/executions/attempt-${String(attemptNumber).padStart(3, '0')}.json`,
    data: JSON.stringify(execution, null, 2),
    encoding: 'utf8',
  });
  if (!written.success) throw new Error(written.error || 'Failed to persist Agency data');
  notifyAgencyChange(username, desireId);
}

/**
 * Load execution attempts from desire folder
 * Returns list of execution attempts, newest first
 */
export async function loadExecutionAttempts(
  desireId: string,
  username?: string
): Promise<DesireExecution[]> {
  const folderPath = getDesireFolderPath(desireId);

  const result = await storageClient.list({
    username,
    category: CATEGORY,
    subcategory: SUBCATEGORY,
    relativePath: `${folderPath}/executions`,
  });

  if (!result.success || !result.files) {
    return [];
  }

  const executionFiles = result.files
    .filter(f => f.startsWith('attempt-') && f.endsWith('.json'));

  const executions: DesireExecution[] = [];

  for (const file of executionFiles) {
    const readResult = await storageClient.read({
      username,
      category: CATEGORY,
      subcategory: SUBCATEGORY,
      relativePath: `${folderPath}/executions/${file}`,
    });

    if (readResult.success && readResult.data) {
      try {
        const dataStr = typeof readResult.data === 'string' ? readResult.data : readResult.data.toString('utf8');
        const execution = JSON.parse(dataStr);

        // Skip executions with garbage terminal output (escape codes)
        const hasGarbageContent = execution.stepResults?.some((r: any) => {
          const response = r.result?.response || r.output || '';
          return typeof response === 'string' && (
            response.includes('\u001b[') ||  // ANSI escape codes
            response.includes('Bypassing Permissions') ||
            response.includes('Reticulating…')
          );
        });

        if (!hasGarbageContent) {
          executions.push(execution);
        }
      } catch {
        // Skip malformed files
      }
    }
  }

  // Sort by startedAt timestamp descending (newest first)
  executions.sort((a, b) => {
    const dateA = a.startedAt ? new Date(a.startedAt).getTime() : 0;
    const dateB = b.startedAt ? new Date(b.startedAt).getTime() : 0;
    return dateB - dateA;
  });

  return executions;
}

/**
 * Load a specific execution attempt by number
 */
export async function loadExecutionAttempt(
  desireId: string,
  attemptNumber: number,
  username?: string
): Promise<DesireExecution | null> {
  const folderPath = getDesireFolderPath(desireId);

  const result = await storageClient.read({
    username,
    category: CATEGORY,
    subcategory: SUBCATEGORY,
    relativePath: `${folderPath}/executions/attempt-${String(attemptNumber).padStart(3, '0')}.json`,
  });

  if (!result.success || !result.data) {
    return null;
  }

  try {
    const dataStr = typeof result.data === 'string' ? result.data : result.data.toString('utf8');
    return JSON.parse(dataStr);
  } catch {
    return null;
  }
}

/**
 * Get folder size (rough metric of processing effort)
 */
export async function getDesireFolderSize(desireId: string, username?: string): Promise<number> {
  const folderPath = getDesireFolderPath(desireId);
  let totalSize = 0;

  const subdirs = ['scratchpad', 'plans', 'reviews', 'executions'];

  for (const subdir of subdirs) {
    const result = await storageClient.list({
      username,
      category: CATEGORY,
      subcategory: SUBCATEGORY,
      relativePath: `${folderPath}/${subdir}`,
    });

    if (result.success && result.files) {
      // Approximate: count files * average size estimate
      totalSize += result.files.filter(f => f.endsWith('.json')).length * 500; // ~500 bytes per file
    }
  }

  return totalSize;
}

/**
 * List all desire folders
 */
export async function listDesireFolders(username?: string): Promise<string[]> {
  const result = await storageClient.list({
    username,
    category: CATEGORY,
    subcategory: SUBCATEGORY,
    relativePath: FOLDER_BASE,
  });

  if (!result.success || !result.files) {
    return [];
  }

  // Filter to directories (those that don't have extensions)
  return result.files.filter(f => !f.includes('.'));
}

/**
 * Load all desires from folders
 */
export async function listDesiresFromFolders(username?: string): Promise<Desire[]> {
  const folderIds = await listDesireFolders(username);
  const desires: Desire[] = [];

  for (const folderId of folderIds) {
    const desire = await loadDesireFromFolder(folderId, username);
    if (desire) {
      desires.push(desire);
    }
  }

  return desires;
}

// ============================================================================
// Generator Scratchpad - Tracks Source Evidence Analysis Progress
// ============================================================================
// The generator scratchpad is a global tracking file (not per-desire). It
// records stable, content-aware evidence tokens so an unchanged goal, task,
// memory, reflection, curiosity item, or dream cannot inflate strength again.

export interface GeneratorScratchpad {
  /** Last time the generator ran */
  lastRunAt: string;
  /** Total number of distinct evidence observations analyzed */
  totalInputsAnalyzed: number;
  /** Stable source/id/content tokens already admitted to generation */
  analyzedInputTokens: string[];
  /** Maximum number of tokens to keep (rolling window) */
  maxTrackedIds: number;
}

interface LegacyGeneratorScratchpad {
  lastRunAt?: string;
  totalMemoriesAnalyzed?: number;
  analyzedMemoryIds?: string[];
  maxTrackedIds?: number;
}

const GENERATOR_SCRATCHPAD_PATH = 'generator-scratchpad.json';

/**
 * Load the generator scratchpad
 */
export async function loadGeneratorScratchpad(username?: string): Promise<GeneratorScratchpad> {
  const result = await storageClient.read({
    username,
    category: CATEGORY,
    subcategory: SUBCATEGORY,
    relativePath: GENERATOR_SCRATCHPAD_PATH,
    encoding: 'utf8',
  });

  if (result.success && result.data) {
    const parsed = JSON.parse(result.data as string) as Partial<GeneratorScratchpad> & LegacyGeneratorScratchpad;
    return {
      lastRunAt: parsed.lastRunAt || new Date().toISOString(),
      totalInputsAnalyzed: parsed.totalInputsAnalyzed ?? parsed.totalMemoriesAnalyzed ?? 0,
      analyzedInputTokens: parsed.analyzedInputTokens ?? parsed.analyzedMemoryIds ?? [],
      maxTrackedIds: parsed.maxTrackedIds ?? 10_000,
    };
  }

  // Return default scratchpad
  return {
    lastRunAt: new Date().toISOString(),
    totalInputsAnalyzed: 0,
    analyzedInputTokens: [],
    maxTrackedIds: 10_000,
  };
}

/**
 * Save the generator scratchpad
 */
export async function saveGeneratorScratchpad(
  scratchpad: GeneratorScratchpad,
  username?: string
): Promise<void> {
  // Trim to max size if needed
  if (scratchpad.analyzedInputTokens.length > scratchpad.maxTrackedIds) {
    scratchpad.analyzedInputTokens = scratchpad.analyzedInputTokens.slice(-scratchpad.maxTrackedIds);
  }

  const written = await storageClient.write({
    username,
    category: CATEGORY,
    subcategory: SUBCATEGORY,
    relativePath: GENERATOR_SCRATCHPAD_PATH,
    data: JSON.stringify(scratchpad, null, 2),
    encoding: 'utf8',
  });
  if (!written.success) throw new Error(written.error || 'Failed to persist Agency data');
}

/**
 * Mark stable input evidence tokens as analyzed in the generator scratchpad.
 */
export async function markGeneratorInputsAnalyzed(
  inputTokens: string[],
  username?: string
): Promise<void> {
  const scratchpad = await loadGeneratorScratchpad(username);

  const existingSet = new Set(scratchpad.analyzedInputTokens);
  let added = 0;
  for (const token of inputTokens) {
    if (!existingSet.has(token)) {
      scratchpad.analyzedInputTokens.push(token);
      existingSet.add(token);
      added++;
    }
  }

  scratchpad.totalInputsAnalyzed += added;
  scratchpad.lastRunAt = new Date().toISOString();

  await saveGeneratorScratchpad(scratchpad, username);
}

/**
 * Filter out evidence tokens that have already been analyzed.
 */
export async function filterUnanalyzedGeneratorInputs(
  inputTokens: string[],
  username?: string
): Promise<string[]> {
  const scratchpad = await loadGeneratorScratchpad(username);
  const analyzedSet = new Set(scratchpad.analyzedInputTokens);
  return inputTokens.filter(token => !analyzedSet.has(token));
}

// ============================================================================
// Similar Desire Detection
// ============================================================================
// Helps detect and upgrade similar desires instead of creating duplicates

/**
 * Calculate simple word overlap similarity between two strings.
 * Returns a score between 0 and 1.
 */
function calculateSimilarity(text1: string, text2: string): number {
  const words1 = new Set(text1.toLowerCase().split(/\s+/).filter(w => w.length > 2));
  const words2 = new Set(text2.toLowerCase().split(/\s+/).filter(w => w.length > 2));

  if (words1.size === 0 || words2.size === 0) return 0;

  let overlap = 0;
  for (const word of words1) {
    if (words2.has(word)) overlap++;
  }

  // Jaccard similarity: intersection / union
  const union = new Set([...words1, ...words2]).size;
  return overlap / union;
}

/**
 * Find existing desires similar to a new potential desire.
 * Used to determine if we should upgrade an existing desire vs create new.
 */
export async function findSimilarDesires(
  title: string,
  description: string,
  username?: string,
  options?: {
    minSimilarity?: number;
    excludeStatuses?: DesireStatus[];
    limit?: number;
  }
): Promise<Array<{ desire: Desire; similarity: number }>> {
  const minSimilarity = options?.minSimilarity ?? 0.4;
  const excludeStatuses = options?.excludeStatuses ?? ['completed', 'rejected', 'abandoned', 'archived', 'failed'];
  const limit = options?.limit ?? 5;

  const allDesires = await listDesiresFromFolders(username);

  const candidates: Array<{ desire: Desire; similarity: number }> = [];
  const searchText = `${title} ${description}`.toLowerCase();

  for (const desire of allDesires) {
    // Skip excluded statuses
    if (excludeStatuses.includes(desire.status)) continue;

    const desireText = `${desire.title} ${desire.description}`.toLowerCase();
    const similarity = calculateSimilarity(searchText, desireText);

    if (similarity >= minSimilarity) {
      candidates.push({ desire, similarity });
    }
  }

  // Sort by similarity descending and limit
  candidates.sort((a, b) => b.similarity - a.similarity);
  return candidates.slice(0, limit);
}

/** Apply a model-selected absolute strength once for its attributed evidence. */
export async function applyDesireRelevance(
  desireId: string,
  assessment: { targetStrength: number; reason: string; evidence: DesireEvidence },
  username?: string,
): Promise<Desire | null> {
  if (!Number.isFinite(assessment.targetStrength) || assessment.targetStrength < 0 || assessment.targetStrength > 1) {
    throw new Error('Desire target strength must be between zero and one');
  }
  const desire = await loadDesire(desireId, username);
  if (!desire || !OPEN_DESIRE_STATUSES.includes(desire.status)
    || desire.evidence?.some(item => item.id === assessment.evidence.id)) return desire;
  const now = new Date().toISOString();
  const previousStrength = desire.strength;
  const increased = assessment.targetStrength > previousStrength;
  const decreased = assessment.targetStrength < previousStrength;
  const metrics = desire.metrics || initializeDesireMetrics();
  desire.strength = assessment.targetStrength;
  desire.evidence = [...(desire.evidence || []), assessment.evidence];
  desire.lastReviewedAt = now;
  desire.lastDecayAt = now;
  desire.updatedAt = now;
  desire.runCount = (desire.runCount || 0) + 1;
  desire.reinforcements = (desire.reinforcements || 0) + Number(increased);
  desire.metrics = { ...metrics,
    reinforcementCount: metrics.reinforcementCount + Number(increased),
    decayCount: metrics.decayCount + Number(decreased),
    netReinforcement: metrics.netReinforcement + Number(increased) - Number(decreased),
    peakStrength: Math.max(metrics.peakStrength, desire.strength),
    troughStrength: Math.min(metrics.troughStrength, desire.strength),
    lastActivityAt: now,
  };
  if (desire.strength === 0) {
    desire.status = 'archived';
    desire.currentStage = 'archived';
    desire.dispositionReason = assessment.reason;
    desire.completedAt = now;
  }
  await saveDesireManifest(desire, username);
  await addScratchpadEntryToFolder(desireId, {
    timestamp: now, type: 'strength_adjusted', actor: 'system',
    description: assessment.reason,
    data: { previousStrength, targetStrength: desire.strength, evidenceId: assessment.evidence.id, kind: 'relevance' },
  }, username);
  return await loadDesire(desireId, username);
}

/** Persist a worker result without overwriting newer nurturing or archival. */
export async function saveDesireProgress(desire: Desire, username?: string, writesExecution = false): Promise<void> {
  const current = await loadDesire(desire.id, username);
  if (current) {
    Object.assign(desire, {
      strength: current.strength, evidence: current.evidence,
      lastReviewedAt: current.lastReviewedAt, lastDecayAt: current.lastDecayAt,
      reinforcements: current.reinforcements, runCount: current.runCount,
      scratchpad: current.scratchpad,
      ...(current.status === 'archived' && !writesExecution
        ? { execution: current.execution, executionHistory: current.executionHistory } : {}),
      metrics: { ...desire.metrics,
        reinforcementCount: current.metrics.reinforcementCount,
        decayCount: current.metrics.decayCount,
        netReinforcement: current.metrics.netReinforcement,
        peakStrength: current.metrics.peakStrength,
        troughStrength: current.metrics.troughStrength,
      },
      ...(current.status === 'archived' ? {
        status: current.status, currentStage: current.currentStage,
        dispositionReason: current.dispositionReason, completedAt: current.completedAt,
      } : {}),
    });
  }
  await saveDesireManifest(desire, username);
}

/**
 * Reinforce an existing desire's strength.
 * Called when similar content is detected that supports an existing desire.
 */
export async function reinforceDesire(
  desireId: string,
  reinforcementData: {
    boost: number;
    reason: string;
    sourceInput?: string;
    evidence?: DesireEvidence;
    activateWhenThresholdReached?: boolean;
  },
  username?: string
): Promise<Desire | null> {
  const desire = await loadDesireFromFolder(desireId, username);
  if (!desire) return null;

  if (reinforcementData.evidence
    && desire.evidence?.some(item => item.id === reinforcementData.evidence!.id)) {
    return desire;
  }

  const now = new Date().toISOString();
  const oldStrength = desire.strength;
  const newStrength = Math.min(1.0, desire.strength + reinforcementData.boost);

  // Update desire
  desire.strength = newStrength;
  desire.reinforcements = (desire.reinforcements || 0) + 1;
  desire.runCount = (desire.runCount || 0) + 1;
  desire.updatedAt = now;
  desire.lastReviewedAt = now;
  desire.lastDecayAt = now;
  desire.evidence = reinforcementData.evidence
    ? [...(desire.evidence || []), reinforcementData.evidence].slice(-200)
    : desire.evidence;

  // Update metrics
  const metrics = desire.metrics || initializeDesireMetrics();
  desire.metrics = {
    ...metrics,
    reinforcementCount: metrics.reinforcementCount + 1,
    netReinforcement: metrics.netReinforcement + 1,
    lastActivityAt: now,
    peakStrength: Math.max(metrics.peakStrength, newStrength),
  };
  if (reinforcementData.activateWhenThresholdReached
    && desire.status === 'nascent'
    && isDesireActivationEligible(desire)) {
    desire.status = 'pending';
    desire.currentStage = 'strengthening';
    desire.activatedAt = desire.activatedAt || now;
  }

  // Save manifest
  await saveDesireManifest(desire, username);

  // Add scratchpad entry
  await addScratchpadEntryToFolder(desireId, {
    timestamp: now,
    type: 'reinforcement',
    description: `Strength reinforced: ${oldStrength.toFixed(2)} → ${newStrength.toFixed(2)}. ${reinforcementData.reason}`,
    actor: 'system',
    data: {
      oldStrength,
      newStrength,
      boost: reinforcementData.boost,
      reason: reinforcementData.reason,
      sourceInput: reinforcementData.sourceInput,
      evidenceId: reinforcementData.evidence?.id,
    },
  }, username);

  return desire;
}

/**
 * Depreciate a desire's strength.
 * Called when context changes suggest the desire is no longer relevant.
 */
export async function depreciateDesire(
  desireId: string,
  depreciationData: {
    reduction: number;
    reason: string;
    terminalStatus?: 'abandoned' | 'archived';
  },
  username?: string
): Promise<Desire | null> {
  const desire = await loadDesireFromFolder(desireId, username);
  if (!desire) return null;

  const now = new Date().toISOString();
  const oldStrength = desire.strength;
  const newStrength = Math.max(0, desire.strength - depreciationData.reduction);

  // Update desire
  desire.strength = newStrength;
  desire.runCount = (desire.runCount || 0) + 1;
  desire.updatedAt = now;
  desire.lastReviewedAt = now;
  desire.lastDecayAt = now;

  // Update metrics
  const metrics = desire.metrics || initializeDesireMetrics();
  desire.metrics = {
    ...metrics,
    decayCount: metrics.decayCount + 1,
    netReinforcement: metrics.netReinforcement - 1,
    lastActivityAt: now,
    troughStrength: Math.min(metrics.troughStrength, newStrength),
  };

  // Time-based expiry archives the record while preserving its history.
  if (depreciationData.terminalStatus || newStrength <= 0) {
    const terminalStatus = depreciationData.terminalStatus || 'archived';
    desire.status = terminalStatus;
    desire.currentStage = terminalStatus;
    desire.dispositionReason = depreciationData.reason;
    desire.completedAt = now;
  }

  // Save manifest
  await saveDesireManifest(desire, username);

  // Add scratchpad entry
  await addScratchpadEntryToFolder(desireId, {
    timestamp: now,
    type: 'decay',
    description: `Strength depreciated: ${oldStrength.toFixed(2)} → ${newStrength.toFixed(2)}. ${depreciationData.reason}`,
    actor: 'system',
    data: {
      oldStrength,
      newStrength,
      reduction: depreciationData.reduction,
      reason: depreciationData.reason,
      terminalStatus: depreciationData.terminalStatus || (newStrength <= 0 ? 'archived' : undefined),
    },
  }, username);

  return desire;
}

// ============================================================================
// Long-Running Goal & Milestone Operations
// ============================================================================

/**
 * Update milestones for a long-running desire.
 */
export async function updateDesireMilestones(
  desireId: string,
  milestones: DesireMilestone[],
  username?: string
): Promise<Desire | null> {
  const desire = await loadDesireFromFolder(desireId, username);
  if (!desire) return null;

  const now = new Date().toISOString();

  // Update milestones
  desire.milestones = milestones;
  desire.updatedAt = now;

  // Update goal progress
  if (desire.goalProgress) {
    const completedCount = milestones.filter(m => m.status === 'completed').length;
    desire.goalProgress.totalMilestones = milestones.length;
    desire.goalProgress.completedMilestones = completedCount;
    desire.goalProgress.progressPercent = milestones.length > 0
      ? Math.round((completedCount / milestones.length) * 100)
      : 0;
  }

  await saveDesireManifest(desire, username);
  return desire;
}

/**
 * Advance to the next milestone for a long-running desire.
 * Marks the current milestone as completed and moves to the next.
 */
export async function advanceDesireMilestone(
  desireId: string,
  username?: string
): Promise<{ desire: Desire; completedMilestone: DesireMilestone; nextMilestone?: DesireMilestone } | null> {
  const desire = await loadDesireFromFolder(desireId, username);
  if (!desire || !desire.milestones || !desire.goalProgress) return null;

  const now = new Date().toISOString();
  const currentIndex = desire.goalProgress.currentMilestone;

  // Validate we have a current milestone
  if (currentIndex >= desire.milestones.length) {
    console.warn(`[agency:storage] Cannot advance: current milestone index ${currentIndex} >= total ${desire.milestones.length}`);
    return null;
  }

  // Mark current milestone as completed
  const completedMilestone = desire.milestones[currentIndex];
  completedMilestone.status = 'completed';
  completedMilestone.completedAt = now;

  // Update progress
  desire.goalProgress.completedMilestones++;
  desire.goalProgress.progressPercent = Math.round(
    (desire.goalProgress.completedMilestones / desire.goalProgress.totalMilestones) * 100
  );
  desire.goalProgress.lastCheckinAt = now;

  // Determine next milestone
  let nextMilestone: DesireMilestone | undefined;
  if (currentIndex + 1 < desire.milestones.length) {
    desire.goalProgress.currentMilestone = currentIndex + 1;
    nextMilestone = desire.milestones[currentIndex + 1];
    nextMilestone.status = 'in_progress';
  }

  desire.updatedAt = now;

  // Save manifest
  await saveDesireManifest(desire, username);

  // Add scratchpad entry
  await addScratchpadEntryToFolder(desireId, {
    timestamp: now,
    type: 'status_change',
    description: `Milestone ${currentIndex + 1} completed: "${completedMilestone.title}". Progress: ${desire.goalProgress.progressPercent}%`,
    actor: 'system',
    data: {
      completedMilestoneId: completedMilestone.id,
      completedMilestoneOrder: completedMilestone.order,
      nextMilestoneId: nextMilestone?.id,
      progressPercent: desire.goalProgress.progressPercent,
    },
  }, username);

  return { desire, completedMilestone, nextMilestone };
}

/**
 * Get all long-running desires that need check-in.
 * Returns desires in 'executing' status with goalType='long_running'.
 */
export async function listLongRunningDesiresNeedingCheckin(
  username?: string,
  maxAgeHours: number = 24
): Promise<Desire[]> {
  const allDesires = await listDesiresFromFolders(username);
  const now = Date.now();
  const maxAgeMs = maxAgeHours * 60 * 60 * 1000;

  return allDesires.filter(d => {
    // Must be long-running and executing
    if (d.goalType !== 'long_running') return false;
    if (d.status !== 'executing') return false;

    // Check if check-in is due
    if (!d.goalProgress?.lastCheckinAt) return true;

    const lastCheckin = new Date(d.goalProgress.lastCheckinAt).getTime();
    return (now - lastCheckin) > maxAgeMs;
  });
}

/**
 * Update goal progress check-in timestamp.
 */
export async function recordDesireCheckin(
  desireId: string,
  username?: string,
  notes?: string
): Promise<Desire | null> {
  const desire = await loadDesireFromFolder(desireId, username);
  if (!desire) return null;

  const now = new Date().toISOString();

  // Initialize goalProgress if missing
  if (!desire.goalProgress) {
    desire.goalProgress = {
      currentMilestone: 0,
      totalMilestones: desire.milestones?.length || 0,
      completedMilestones: 0,
      progressPercent: 0,
    };
  }

  desire.goalProgress.lastCheckinAt = now;
  desire.updatedAt = now;

  await saveDesireManifest(desire, username);

  // Add scratchpad entry
  await addScratchpadEntryToFolder(desireId, {
    timestamp: now,
    type: 'note',
    description: `Check-in recorded${notes ? `: ${notes}` : ''}`,
    actor: 'system',
    data: {
      progressPercent: desire.goalProgress.progressPercent,
      currentMilestone: desire.goalProgress.currentMilestone,
    },
  }, username);

  return desire;
}

/**
 * Check if a long-running desire has met its completion criteria.
 * Returns true only if all milestones are completed.
 */
export function isDesireComplete(desire: Desire): boolean {
  // One-time desires complete when execution finishes (existing behavior)
  if (!desire.goalType || desire.goalType === 'one_time') {
    return desire.execution?.status === 'completed';
  }

  // Recurring desires never complete by definition
  if (desire.goalType === 'recurring') {
    return false;
  }

  // Long-running desires complete when ALL milestones are done
  if (desire.goalType === 'long_running') {
    if (!desire.milestones || desire.milestones.length === 0) {
      // No milestones defined - fall back to execution status
      return desire.execution?.status === 'completed';
    }

    return desire.milestones.every(m => m.status === 'completed');
  }

  return false;
}
