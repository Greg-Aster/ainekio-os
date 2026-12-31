/**
 * Agency Configuration
 *
 * Loads and manages agency configuration from etc/agency.json
 * with user-specific overrides from profile storage.
 */

import fs from 'node:fs';
import path from 'node:path';
import type {
  AgencyConfig,
  Desire,
  DesireDecayConfig,
  DesireMetrics,
  DesireSource,
  DesireSourceConfig,
} from './types.js';
import { DESIRE_SOURCE_WEIGHTS } from './types.js';
import { loadAgencyConfig as loadUserConfig } from './storage.js';
import { getUserContext } from '../storage/context.js';
import { getUserByUsername } from '../auth/users.js';
import { meetsMinTrustLevel } from '../security/policy.js';

// ============================================================================
// Path Resolution
// ============================================================================

/**
 * Find the repository root.
 */
function findRepoRoot(): string {
  let dir = path.dirname(new URL(import.meta.url).pathname);
  const fsRoot = path.parse(dir).root;
  while (true) {
    if (fs.existsSync(path.join(dir, 'pnpm-workspace.yaml'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir || dir === fsRoot) break;
    dir = parent;
  }
  return process.env.METAHUMAN_ROOT || path.join(process.env.HOME || '/home', 'metahuman');
}

const REPO_ROOT = findRepoRoot();
const SYSTEM_CONFIG_PATH = path.join(REPO_ROOT, 'etc', 'agency.json');

// ============================================================================
// Default Configuration
// ============================================================================

/**
 * Generate default source configurations from weights.
 */
function getDefaultSourceConfigs(): Record<DesireSource, DesireSourceConfig> {
  const sources: Record<DesireSource, DesireSourceConfig> = {} as Record<DesireSource, DesireSourceConfig>;

  for (const [source, weight] of Object.entries(DESIRE_SOURCE_WEIGHTS)) {
    sources[source as DesireSource] = {
      enabled: true,
      weight,
    };
  }

  return sources;
}

/**
 * Default agency configuration.
 */
export const DEFAULT_AGENCY_CONFIG: AgencyConfig = {
  enabled: true,
  mode: 'supervised',

  thresholds: {
    activation: 0.7,
    autoApprove: 0.85,
    decay: {
      enabled: true,
      ratePerDay: 0.03,        // Strength lost per elapsed day without reinforcement
      initialStrength: 0.15,   // New desires start small and grow
    },
  },

  sources: getDefaultSourceConfigs(),

  limits: {
    maxActiveDesires: 10,
    maxPendingDesires: 50,
    maxDailyExecutions: 20,
    retentionDays: {
      completed: 90,
      rejected: 30,
      abandoned: 7,
    },
  },

  riskPolicy: {
    reviewBypass: 'trust_based',
    autoApproveRisk: ['none', 'low'],
    requireApprovalRisk: ['medium', 'high', 'critical'],
    blockRisk: ['critical'],
    autoApproveTrustLevel: 'bounded_auto',
  },

  execution: {
    preferredBackend: 'codex',
    fallbackBackend: 'gemini',
    feasibilityCheckEnabled: true,
    maxPlanRetries: 3,
  },

  logging: {
    verbose: true,
    logToInnerDialogue: true,
  },
};

// ============================================================================
// Configuration Loading
// ============================================================================

/** Cached system config */
let systemConfigCache: AgencyConfig | null = null;
let systemConfigMtime: number = 0;

/**
 * Load system configuration from etc/agency.json.
 */
function loadSystemConfig(): AgencyConfig {
  try {
    // Check if file has changed
    const stats = fs.statSync(SYSTEM_CONFIG_PATH);
    if (systemConfigCache && stats.mtimeMs === systemConfigMtime) {
      return systemConfigCache;
    }

    const content = fs.readFileSync(SYSTEM_CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(content) as Partial<AgencyConfig>;

    // Merge with defaults
    systemConfigCache = mergeConfig(DEFAULT_AGENCY_CONFIG, parsed);
    const validation = validateConfig(systemConfigCache);
    if (!validation.valid) {
      throw new Error(`Invalid Agency configuration: ${validation.errors.join('; ')}`);
    }
    systemConfigMtime = stats.mtimeMs;

    return systemConfigCache;
  } catch (error) {
    throw new Error(
      `Failed to load agency configuration from ${SYSTEM_CONFIG_PATH}: ${(error as Error).message}`,
      { cause: error },
    );
  }
}

/**
 * Load configuration for a specific user.
 * Merges system config with user overrides.
 */
export async function loadConfig(username?: string): Promise<AgencyConfig> {
  const systemConfig = loadSystemConfig();

  if (!username) {
    return systemConfig;
  }

  const userConfig = await loadUserConfig(username);
  if (!userConfig) {
    return systemConfig;
  }

  // Merge user overrides with system config
  const merged = mergeConfig(systemConfig, userConfig);
  const validation = validateConfig(merged);
  if (!validation.valid) {
    throw new Error(`Invalid Agency profile configuration: ${validation.errors.join('; ')}`);
  }
  return merged;
}

/**
 * Deep merge two configurations.
 */
function mergeConfig(base: AgencyConfig, override: Partial<AgencyConfig>): AgencyConfig {
  const result = { ...base };

  if (override.enabled !== undefined) result.enabled = override.enabled;
  if (override.mode !== undefined) result.mode = override.mode;

  if (override.thresholds) {
    const decayOverride = override.thresholds.decay as (Partial<DesireDecayConfig> & {
      ratePerRun?: number;
      minStrength?: number;
      reinforcementBoost?: number;
    }) | undefined;
    const {
      ratePerRun: legacyRatePerRun,
      minStrength: _legacyMinStrength,
      reinforcementBoost: _legacyReinforcementBoost,
      ...canonicalDecayOverride
    } = decayOverride || {};
    result.thresholds = {
      ...result.thresholds,
      ...override.thresholds,
      decay: {
        ...result.thresholds.decay,
        ...canonicalDecayOverride,
        ...(canonicalDecayOverride.ratePerDay === undefined && legacyRatePerRun !== undefined
          ? { ratePerDay: legacyRatePerRun }
          : {}),
      },
    };
  }

  if (override.sources) {
    const mergedSources = { ...result.sources };
    for (const [key, value] of Object.entries(override.sources)) {
      if (Object.hasOwn(override.sources, key) && value !== undefined) {
        (mergedSources as Record<string, DesireSourceConfig>)[key] = value;
      }
    }
    result.sources = mergedSources;
  }

  if (override.limits) {
    result.limits = {
      ...result.limits,
      ...override.limits,
      retentionDays: {
        ...result.limits.retentionDays,
        ...(override.limits.retentionDays || {}),
      },
    };
  }

  if (override.riskPolicy) {
    result.riskPolicy = {
      ...result.riskPolicy,
      ...override.riskPolicy,
    };
  }

  if (override.execution) {
    result.execution = {
      ...result.execution,
      ...override.execution,
    };
  }

  if (override.logging) {
    const loggingOverride = override.logging as Partial<AgencyConfig['logging']> & { logToTerminal?: boolean };
    const { logToTerminal: _legacyLogToTerminal, ...canonicalLoggingOverride } = loggingOverride;
    result.logging = {
      ...result.logging,
      ...canonicalLoggingOverride,
    };
  }

  return result;
}

// ============================================================================
// Configuration Validation
// ============================================================================

/**
 * Validate agency configuration.
 */
export function validateConfig(config: AgencyConfig): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const riskValues = new Set(['none', 'low', 'medium', 'high', 'critical']);
  const trustValues = new Set(['observe', 'suggest', 'supervised_auto', 'bounded_auto', 'adaptive_auto']);
  const isUnitInterval = (value: unknown): value is number => (
    typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
  );
  const isNonNegativeInteger = (value: unknown): value is number => (
    typeof value === 'number' && Number.isInteger(value) && value >= 0
  );

  if (typeof config.enabled !== 'boolean') {
    errors.push('enabled must be boolean');
  }

  if (!['off', 'supervised', 'autonomous', 'yolo'].includes(config.mode)) {
    errors.push(`unsupported agency mode '${config.mode}'`);
  }

  // Validate thresholds
  if (!isUnitInterval(config.thresholds.activation)) {
    errors.push('activation threshold must be between 0 and 1');
  }
  if (!isUnitInterval(config.thresholds.autoApprove)) {
    errors.push('autoApprove threshold must be between 0 and 1');
  }
  if (isUnitInterval(config.thresholds.activation)
    && isUnitInterval(config.thresholds.autoApprove)
    && config.thresholds.activation > config.thresholds.autoApprove) {
    errors.push('activation threshold should be less than or equal to autoApprove');
  }

  // Validate decay
  if (typeof config.thresholds.decay.enabled !== 'boolean') {
    errors.push('decay enabled must be boolean');
  }
  if (!isUnitInterval(config.thresholds.decay.ratePerDay)) {
    errors.push('decay rate must be between 0 and 1');
  }
  if (!isUnitInterval(config.thresholds.decay.initialStrength)) {
    errors.push('initial strength must be between 0 and 1');
  }

  // Validate source weights
  const expectedSources = Object.keys(DESIRE_SOURCE_WEIGHTS) as DesireSource[];
  for (const source of expectedSources) {
    const sourceConfig = Object.hasOwn(config.sources, source) ? config.sources[source] : undefined;
    if (!sourceConfig) {
      errors.push(`source ${source} configuration is required`);
      continue;
    }
    if (typeof sourceConfig.enabled !== 'boolean') {
      errors.push(`source ${source} enabled must be boolean`);
    }
    if (!isUnitInterval(sourceConfig.weight)) {
      errors.push(`source ${source} weight must be between 0 and 1`);
    }
  }
  for (const source of Object.keys(config.sources)) {
    if (!Object.hasOwn(DESIRE_SOURCE_WEIGHTS, source)) {
      errors.push(`source ${source} is not supported`);
    }
  }

  if (!['never', 'trust_based', 'always'].includes(config.riskPolicy.reviewBypass)) {
    errors.push('reviewBypass must be never, trust_based, or always');
  }
  for (const [name, values] of Object.entries({
    autoApproveRisk: config.riskPolicy.autoApproveRisk,
    requireApprovalRisk: config.riskPolicy.requireApprovalRisk,
    blockRisk: config.riskPolicy.blockRisk,
  })) {
    if (!Array.isArray(values) || values.some(value => !riskValues.has(value))) {
      errors.push(`${name} contains an unsupported risk level`);
    }
  }
  if (!trustValues.has(config.riskPolicy.autoApproveTrustLevel)) {
    errors.push('autoApproveTrustLevel is not a supported trust level');
  }

  // Validate limits
  if (!isNonNegativeInteger(config.limits.maxActiveDesires)
    || config.limits.maxActiveDesires < 1) {
    errors.push('maxActiveDesires must be at least 1');
  }
  if (!isNonNegativeInteger(config.limits.maxPendingDesires)
    || config.limits.maxPendingDesires < 1) {
    errors.push('maxPendingDesires must be at least 1');
  }
  if (!isNonNegativeInteger(config.limits.maxDailyExecutions)) {
    errors.push('maxDailyExecutions must be a non-negative integer');
  }
  for (const [status, days] of Object.entries(config.limits.retentionDays)) {
    if (!isNonNegativeInteger(days)) {
      errors.push(`retentionDays.${status} must be a non-negative integer`);
    }
  }

  if (typeof config.execution.preferredBackend !== 'string'
    || !config.execution.preferredBackend.trim()) {
    errors.push('preferred execution backend is required');
  }
  if (typeof config.execution.fallbackBackend !== 'string'
    || !config.execution.fallbackBackend.trim()) {
    errors.push('fallback execution backend is required');
  }
  if (typeof config.execution.feasibilityCheckEnabled !== 'boolean') {
    errors.push('feasibilityCheckEnabled must be boolean');
  }
  if (!Number.isInteger(config.execution.maxPlanRetries)
    || config.execution.maxPlanRetries < 0) {
    errors.push('maxPlanRetries must be a non-negative integer');
  }
  for (const [name, value] of Object.entries(config.logging)) {
    if (typeof value !== 'boolean') {
      errors.push(`logging.${name} must be boolean`);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

// ============================================================================
// Configuration Helpers
// ============================================================================

/**
 * Check if agency is enabled.
 */
export async function isAgencyEnabled(username?: string): Promise<boolean> {
  const config = await loadConfig(username);
  return config.enabled && config.mode !== 'off';
}

/**
 * Verify that the target profile and active user context both satisfy owner RBAC.
 * Fails closed for unauthenticated, guest, anonymous, or non-owner accounts.
 */
export function assertAgencyOwner(username: string | undefined, action = 'Agency operation'): string {
  const trimmed = typeof username === 'string' ? username.trim() : '';
  if (!trimmed || trimmed === 'guest' || trimmed === 'anonymous') {
    throw new Error(`${action} requires an authenticated owner user`);
  }

  const activeUser = getUserContext();
  if (activeUser && activeUser.username && activeUser.username !== 'anonymous') {
    if (activeUser.role !== 'owner') {
      throw new Error(`${action} requires owner role`);
    }
    if (activeUser.username !== trimmed && activeUser.activeProfile !== trimmed) {
      throw new Error(`${action} context does not own profile ${trimmed}`);
    }
  }

  const registered = getUserByUsername(trimmed);
  if (registered) {
    if (registered.role !== 'owner') {
      throw new Error(`${action} requires owner role`);
    }
    return registered.username;
  }

  // Isolated unit tests may execute against a synthetic profile name not present in persona/users.json,
  // provided an explicit owner ALS context attests ownership of that exact profile.
  if (activeUser && activeUser.role === 'owner' && (activeUser.username === trimmed || activeUser.activeProfile === trimmed)) {
    return trimmed;
  }

  throw new Error(`${action} requires an authenticated owner user`);
}

function verifyAgencyOwnerForAutoApprove(username?: string): { ok: true } | { ok: false; reason: string } {
  const activeUser = getUserContext();
  if (activeUser && activeUser.username && activeUser.username !== 'anonymous' && activeUser.role !== 'owner') {
    return { ok: false, reason: 'Auto-approval requires owner role' };
  }

  const effectiveUsername = (typeof username === 'string' ? username.trim() : '')
    || (activeUser?.username && activeUser.username !== 'anonymous' ? activeUser.username : '');
  if (!effectiveUsername || effectiveUsername === 'guest' || effectiveUsername === 'anonymous') {
    return { ok: false, reason: 'Auto-approval requires an authenticated owner user' };
  }
  if (activeUser && activeUser.username && activeUser.username !== 'anonymous'
    && activeUser.username !== effectiveUsername && activeUser.activeProfile !== effectiveUsername) {
    return { ok: false, reason: `Auto-approval context does not own profile ${effectiveUsername}` };
  }

  const registered = getUserByUsername(effectiveUsername);
  if (registered) {
    if (registered.role !== 'owner') {
      return { ok: false, reason: 'Auto-approval requires owner role' };
    }
    return { ok: true };
  }

  if (activeUser && activeUser.role === 'owner'
    && (activeUser.username === effectiveUsername || activeUser.activeProfile === effectiveUsername)) {
    return { ok: true };
  }

  return { ok: false, reason: 'Auto-approval requires an authenticated owner user' };
}

/**
 * Get enabled sources.
 */
export async function getEnabledSources(username?: string): Promise<DesireSource[]> {
  const config = await loadConfig(username);
  return Object.entries(config.sources)
    .filter(([, cfg]) => cfg.enabled)
    .map(([source]) => source as DesireSource);
}

/**
 * Trust level hierarchy for comparison.
 */
const TRUST_LEVEL_ORDER: Record<string, number> = {
  'observe': 0,
  'suggest': 1,
  'supervised_auto': 2,
  'bounded_auto': 3,
  'adaptive_auto': 4,
};

/**
 * Reverse lookup: order number to trust level name.
 */
const TRUST_LEVEL_NAMES: Record<number, string> = {
  0: 'observe',
  1: 'suggest',
  2: 'supervised_auto',
  3: 'bounded_auto',
  4: 'adaptive_auto',
};

export function resolveAutoApprovalTrustRequirement(
  config: AgencyConfig,
  strength: number,
  desire?: Desire,
): { requiredTrust: string; reduction: number; reason: string } {
  const configuredOrder = Object.hasOwn(TRUST_LEVEL_ORDER, config.riskPolicy.autoApproveTrustLevel)
    ? TRUST_LEVEL_ORDER[config.riskPolicy.autoApproveTrustLevel]
    : 3;
  const desireOrder = desire
    && typeof desire.requiredTrustLevel === 'string'
    && Object.hasOwn(TRUST_LEVEL_ORDER, desire.requiredTrustLevel)
    ? TRUST_LEVEL_ORDER[desire.requiredTrustLevel]
    : 0;
  const baseOrder = Math.max(configuredOrder, desireOrder);
  const maturity = desire ? calculateEffectiveTrustLevel(desire) : undefined;
  const strengthReduction = strength >= 0.98 ? 2 : strength >= 0.95 ? 1 : 0;
  const reduction = Math.min(2, (maturity?.reduction || 0) + strengthReduction);
  const requiredOrder = Math.max(TRUST_LEVEL_ORDER.suggest, baseOrder - reduction);
  const reasons = [
    ...(maturity?.reduction ? [maturity.reason] : []),
    ...(strengthReduction ? [`very strong desire (${strength.toFixed(2)}) reduced trust by ${strengthReduction}`] : []),
  ];
  return {
    requiredTrust: Object.hasOwn(TRUST_LEVEL_NAMES, requiredOrder)
      ? TRUST_LEVEL_NAMES[requiredOrder]
      : config.riskPolicy.autoApproveTrustLevel,
    reduction,
    reason: reasons.join('; ') || 'No trust reduction',
  };
}

// ============================================================================
// Trust Degradation - Maturity Lowers Required Trust
// ============================================================================

/**
 * Thresholds for trust level reduction based on desire maturity.
 * A desire can earn up to 2 levels of trust reduction.
 */
export interface TrustDegradationConfig {
  /** Reinforcements needed for 1st trust level reduction */
  reinforcementsForLevel1: number;
  /** Successful cycles needed for 1st trust level reduction */
  cyclesForLevel1: number;
  /** User approvals needed for 1st trust level reduction */
  approvalsForLevel1: number;
  /** Reinforcements needed for 2nd trust level reduction */
  reinforcementsForLevel2: number;
  /** Combined score (reinforcements + cycles + approvals) for 2nd reduction */
  combinedScoreForLevel2: number;
  /** Floor - never reduce below this level */
  minimumTrustLevel: string;
}

/**
 * Default trust degradation thresholds.
 */
const DEFAULT_TRUST_DEGRADATION: TrustDegradationConfig = {
  reinforcementsForLevel1: 3,    // 3+ reinforcements = drop 1 level
  cyclesForLevel1: 2,            // 2+ successful cycles = drop 1 level
  approvalsForLevel1: 2,         // 2+ user approvals = drop 1 level
  reinforcementsForLevel2: 8,    // 8+ reinforcements = drop 2nd level
  combinedScoreForLevel2: 10,    // 10+ combined score = drop 2nd level
  minimumTrustLevel: 'suggest',  // Never drop below 'suggest'
};

/**
 * Calculate the effective trust level required for a desire based on its maturity.
 *
 * As desires prove themselves through reinforcements, successful executions,
 * and user approvals, they earn trust and require less oversight.
 *
 * @param desire - The desire to evaluate
 * @param config - Optional custom degradation config
 * @returns The effective (potentially lower) trust level required
 */
function calculateEffectiveTrustLevel(
  desire: Desire,
  config: TrustDegradationConfig = DEFAULT_TRUST_DEGRADATION
): { effectiveLevel: string; reduction: number; reason: string } {
  const baseLevel = desire.requiredTrustLevel || 'supervised_auto';
  const baseLevelOrder = Object.hasOwn(TRUST_LEVEL_ORDER, baseLevel) ? TRUST_LEVEL_ORDER[baseLevel] : 2;
  const minLevelOrder = Object.hasOwn(TRUST_LEVEL_ORDER, config.minimumTrustLevel)
    ? TRUST_LEVEL_ORDER[config.minimumTrustLevel]
    : 1;

  // Get metrics (with safe defaults)
  const metrics: DesireMetrics = desire.metrics || {
    reinforcementCount: 0,
    cycleCount: 0,
    userApprovalCount: 0,
    executionSuccessCount: 0,
  } as DesireMetrics;

  const reinforcements = metrics.reinforcementCount || 0;
  const cycles = metrics.cycleCount || 0;
  const approvals = metrics.userApprovalCount || 0;
  const successRate = metrics.executionSuccessCount > 0
    ? metrics.executionSuccessCount / (metrics.executionAttemptCount || 1)
    : 0;

  // Calculate trust reduction (0, 1, or 2 levels)
  let reduction = 0;
  const reasons: string[] = [];

  // First level reduction: any one of these conditions
  if (reinforcements >= config.reinforcementsForLevel1) {
    reduction = Math.max(reduction, 1);
    reasons.push(`${reinforcements} reinforcements`);
  }
  if (cycles >= config.cyclesForLevel1 && successRate >= 0.5) {
    reduction = Math.max(reduction, 1);
    reasons.push(`${cycles} successful cycles`);
  }
  if (approvals >= config.approvalsForLevel1) {
    reduction = Math.max(reduction, 1);
    reasons.push(`${approvals} user approvals`);
  }

  // Second level reduction: requires more maturity
  const combinedScore = reinforcements + cycles + approvals;
  if (reinforcements >= config.reinforcementsForLevel2) {
    reduction = Math.max(reduction, 2);
    reasons.push(`high reinforcement (${reinforcements})`);
  }
  if (combinedScore >= config.combinedScoreForLevel2 && successRate >= 0.7) {
    reduction = Math.max(reduction, 2);
    reasons.push(`mature desire (score: ${combinedScore})`);
  }

  // Apply reduction but respect minimum
  const effectiveLevelOrder = Math.max(minLevelOrder, baseLevelOrder - reduction);
  const effectiveLevel = TRUST_LEVEL_NAMES[effectiveLevelOrder] || baseLevel;

  const reason = reduction > 0
    ? `Trust reduced by ${reduction} level(s): ${reasons.join(', ')}`
    : 'No trust reduction (desire not yet mature)';

  return { effectiveLevel, reduction, reason };
}

/**
 * Check if a desire can be auto-approved based on review bypass settings.
 *
 * @param risk - Risk level of the plan
 * @param strength - Strength of the desire
 * @param currentTrustLevel - Current user trust level (from identity kernel)
 * @param username - Optional username for user-specific config
 * @param desire - Optional desire for trust degradation calculation
 * @returns Whether the desire can skip the manifest-owned user approval state
 */
export async function canAutoApprove(
  risk: string,
  strength: number,
  currentTrustLevel?: string,
  username?: string,
  desire?: Desire
): Promise<{ autoApprove: boolean; reason: string; trustDegradation?: { effectiveLevel: string; reduction: number; degradationReason: string } }> {
  const config = await loadConfig(username);

  if (config.mode === 'off') {
    return { autoApprove: false, reason: 'Agency is off' };
  }
  if (config.mode === 'supervised') {
    return { autoApprove: false, reason: 'Agency supervised mode requires owner approval' };
  }

  // Non-owners can never auto-approve under any Agency mode or bypass setting.
  const ownerCheck = verifyAgencyOwnerForAutoApprove(username);
  if (!ownerCheck.ok) {
    return { autoApprove: false, reason: ownerCheck.reason };
  }

  if (config.mode === 'yolo') {
    return { autoApprove: true, reason: 'Agency YOLO mode bypasses user approval after plan review' };
  }

  // Check review bypass setting
  if (config.riskPolicy.reviewBypass === 'never') {
    return { autoApprove: false, reason: 'Review bypass disabled (never)' };
  }

  if (config.riskPolicy.reviewBypass === 'always') {
    return { autoApprove: true, reason: 'Review bypass enabled (always)' };
  }

  // Trust-based logic
  const trustLevel = currentTrustLevel || 'supervised_auto';

  if (config.riskPolicy.requireApprovalRisk.includes(
    risk as typeof config.riskPolicy.requireApprovalRisk[number]
  )) {
    return { autoApprove: false, reason: `Risk level "${risk}" is configured to require owner approval` };
  }

  // Check if risk is in auto-approve list
  const riskAllowed = config.riskPolicy.autoApproveRisk.includes(
    risk as typeof config.riskPolicy.autoApproveRisk[number]
  );

  if (!riskAllowed) {
    return { autoApprove: false, reason: `Risk level "${risk}" requires manual approval` };
  }

  // Trust level affects strength threshold:
  // - adaptive_auto: 50% (most trusting - low bar)
  // - bounded_auto: 65%
  // - supervised_auto: 85% (default config threshold)
  // - suggest: only exceptionally strong desires after required-trust reduction
  // - observe: no auto-approval
  const trustStrengthThresholds: Record<string, number> = {
    adaptive_auto: 0.50,
    bounded_auto: 0.65,
    supervised_auto: config.thresholds.autoApprove, // default 0.85
    suggest: 0.98,
  };

  const effectiveThreshold = Object.hasOwn(trustStrengthThresholds, trustLevel)
    ? trustStrengthThresholds[trustLevel]
    : undefined;

  // If trust level doesn't allow auto-approve at all (suggest, observe)
  if (effectiveThreshold === undefined) {
    return {
      autoApprove: false,
      reason: `Trust level "${trustLevel}" requires manual approval for all desires`,
    };
  }

  // Check strength threshold (adjusted by trust level)
  if (strength < effectiveThreshold) {
    return {
      autoApprove: false,
      reason: `Strength ${strength.toFixed(2)} below threshold ${effectiveThreshold.toFixed(2)} for trust "${trustLevel}"`,
    };
  }

  // Mature or exceptionally strong desires can lower the configured trust
  // requirement by at most two levels, never below suggest. Observe remains
  // approval-only regardless of strength.
  let trustDegradation: { effectiveLevel: string; reduction: number; degradationReason: string } | undefined;
  const trustRequirement = resolveAutoApprovalTrustRequirement(config, strength, desire);
  const requiredTrust = trustRequirement.requiredTrust;
  if (trustRequirement.reduction > 0) {
    trustDegradation = {
      effectiveLevel: requiredTrust,
      reduction: trustRequirement.reduction,
      degradationReason: trustRequirement.reason,
    };
  }

  if (!meetsMinTrustLevel(trustLevel, requiredTrust)) {
    return {
      autoApprove: false,
      reason: `Trust level "${trustLevel}" below required "${requiredTrust}"`,
      trustDegradation,
    };
  }

  // All checks passed
  const degradationNote = trustDegradation
    ? ` (trust degraded: ${trustDegradation.degradationReason})`
    : '';
  return {
    autoApprove: true,
    reason: `Auto-approved: risk=${risk}, strength=${strength.toFixed(2)}, trust=${trustLevel}${degradationNote}`,
    trustDegradation,
  };
}

/**
 * Check if a risk level is blocked.
 */
export async function isRiskBlocked(risk: string, username?: string): Promise<boolean> {
  const config = await loadConfig(username);
  if (config.mode === 'yolo') return false;
  return config.riskPolicy.blockRisk.includes(risk as typeof config.riskPolicy.blockRisk[number]);
}
