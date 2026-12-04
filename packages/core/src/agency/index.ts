/**
 * Agency System
 *
 * Synthesizes outputs from services (curiosity, dreams, episodic memory,
 * tasks, persona) into desires - autonomous intentions that the system
 * can plan, review, and execute within trust boundaries.
 *
 * @example
 * ```typescript
 * import { agency } from '@metahuman/core';
 *
 * // Check if agency is enabled
 * const enabled = await agency.isEnabled('profile-user');
 *
 * // Load all active desires
 * const desires = await agency.storage.listActiveDesires('profile-user');
 *
 * // Get configuration
 * const config = await agency.config.loadConfig('profile-user');
 * ```
 */

// Types
export * from './types.js';

// Storage
export * as agencyStorage from './storage.js';

// Config
export * as agencyConfig from './config.js';

// Question generation service
export * from './desire-questions.js';

// Long-running goal check-in service
export * from './desire-checkin.js';
export * from './desire-outcome-service.js';
export * from './desire-outcome-transition.js';
export * from './desire-plan-review-transition.js';
export * from './lifecycle-policy.js';
export * from './desire-strength.js';
export * from './migration.js';
export * from './user-approval-transition.js';

// Re-export common functions at top level for convenience
export {
  assertAgencyOwner,
  loadConfig,
  isAgencyEnabled,
  getEnabledSources,
  canAutoApprove,
  isRiskBlocked,
  DEFAULT_AGENCY_CONFIG,
} from './config.js';

export type { TrustDegradationConfig } from './config.js';

export {
  // Canonical folder-based storage
  saveDesire,
  saveDesireMigrationBackup,
  loadDesire,
  deleteDesire,
  pruneExpiredDesires,
  moveDesire,
  listActiveDesires,
  listPendingDesires,
  listNascentDesires,
  listDesiresByStatus,
  listAllDesires,
  loadMetrics,
  incrementMetric,
  initializeAgencyStorage,
  saveAgencyConfig,
  getDesireFolderPath,
  saveDesireManifest,
  saveDesireProgress,
  loadDesireFromFolder,
  addScratchpadEntryToFolder,
  listScratchpadEntries,
  loadScratchpadEntry,
  loadScratchpadEntriesPaginated,
  savePlanToFolder,
  listPlanVersions,
  loadPlanFromFolder,
  saveDesireReviewToFolder,
  loadDesireReviewFromFolder,
  saveExecutionToFolder,
  loadExecutionAttempts,
  loadExecutionAttempt,
  listDesiresFromFolders,
  applyDesireRelevance,
  depreciateDesire,
  filterUnanalyzedGeneratorInputs,
  markGeneratorInputsAnalyzed,
  // Long-running goal functions
  advanceDesireMilestone,
  listLongRunningDesiresNeedingCheckin,
  recordDesireCheckin,
} from './storage.js';

// Convenience namespace
import * as storage from './storage.js';
import * as config from './config.js';

export const agency = {
  storage,
  config,
  isEnabled: config.isAgencyEnabled,
};

export { readDesireOperationalContext } from './operational-context.js';
