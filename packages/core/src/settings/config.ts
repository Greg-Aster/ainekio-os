/**
 * User-Specific Configuration Loading
 *
 * Helper functions for loading and saving configuration files that are
 * user-specific (stored in profiles/{username}/etc/).
 *
 * These functions automatically use the current user context to resolve
 * the correct config file path via the encryption-aware storage client.
 *
 * ╔═══════════════════════════════════════════════════════════════════════════╗
 * ║  IMPORTANT: NO SILENT DEFAULTS POLICY                                     ║
 * ╠═══════════════════════════════════════════════════════════════════════════╣
 * ║  This system NEVER uses default values silently.                          ║
 * ║                                                                           ║
 * ║  If a config file is missing from a user's profile:                       ║
 * ║  1. Copy from system template (etc/<file>.template or etc/<file>)         ║
 * ║  2. OR generate default and SAVE to user's profile                        ║
 * ║  3. THEN load from user's profile                                         ║
 * ║                                                                           ║
 * ║  The getDefault*() functions are ONLY for generating initial templates.   ║
 * ║  They should NEVER be returned directly to callers.                       ║
 * ╚═══════════════════════════════════════════════════════════════════════════╝
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { ENCRYPTED_EXTENSION, isProfileEncrypted } from '../security/encryption.js';
import { systemPaths } from '../storage/path-builder.js';
import { storageClient } from '../storage/storage-client.js';
import {
  backupFile,
  listFileBackups,
  restoreFromBackup,
  recoverCorruptedFiles,
  isValidJSON,
} from '../storage/safe-file.js';
import type { TrustLevel } from '../tools/skills.js';

/**
 * Validate a profile etc/ config filename against traversal and separator injection.
 */
function assertValidConfigFilename(filename: string): string {
  if (
    typeof filename !== 'string'
    || !filename.trim()
    || filename !== filename.trim()
    || filename.includes('\0')
    || filename.includes('/')
    || filename.includes('\\')
    || filename.includes('..')
    || filename === '.'
    || path.basename(filename) !== filename
  ) {
    throw new Error(`Invalid config filename: ${String(filename)}`);
  }
  return filename;
}

/**
 * Resolve a profile's etc/ directory or file path via the storage router.
 * Fails closed if user context is missing, profile is in read-only fallback mode,
 * or profile encryption is locked.
 */
function resolveEtcLocation(username?: string, filename?: string): { path: string; profileRoot: string } {
  const validFilename = filename !== undefined ? assertValidConfigFilename(filename) : undefined;
  const result = storageClient.resolvePath({
    username,
    category: 'config',
    subcategory: 'etc',
    ...(validFilename ? { relativePath: validFilename } : {}),
  });

  if (!result.success || !result.path || !result.profileRoot) {
    throw new Error(`Cannot resolve config path: ${result.error || 'No authenticated user context'}`);
  }
  if (result.usingFallback) {
    throw new Error(
      `Profile config storage unavailable (fallback blocked): ${result.error || 'primary storage unavailable'}`,
    );
  }

  const status = storageClient.status(username);
  if (!status.available) {
    throw new Error(status.error || 'Profile config storage is locked or unavailable');
  }

  return { path: result.path, profileRoot: result.profileRoot };
}

/**
 * Get the system-level etc/ directory path (for templates)
 */
function getSystemEtcPath(): string {
  return systemPaths.etc;
}

/**
 * Ensure a user config file exists by seeding from system template if missing.
 * Routes all profile writes through storageClient so AES-256 profiles stay encrypted.
 *
 * @param filename - Config filename (e.g., 'runtime.json')
 * @param defaultGenerator - Function to generate default config if no template exists
 * @param username - Optional username for user-specific config
 * @returns true if config was created, false if already existed
 */
function ensureUserConfig<T>(filename: string, defaultGenerator: () => T, username?: string): boolean {
  const validFilename = assertValidConfigFilename(filename);
  resolveEtcLocation(username, validFilename);

  if (storageClient.exists({
    username,
    category: 'config',
    subcategory: 'etc',
    relativePath: validFilename,
  })) {
    return false;
  }

  const systemEtcPath = getSystemEtcPath();
  const templatePath = path.join(systemEtcPath, `${validFilename}.template`);
  const systemConfigPath = path.join(systemEtcPath, validFilename);

  let serialized: string;
  let sourceLabel: string;
  if (fs.existsSync(templatePath)) {
    serialized = fs.readFileSync(templatePath, 'utf8');
    sourceLabel = 'from template';
  } else if (fs.existsSync(systemConfigPath)) {
    serialized = fs.readFileSync(systemConfigPath, 'utf8');
    sourceLabel = 'from system config';
  } else {
    const defaultConfig = defaultGenerator();
    const json = JSON.stringify(defaultConfig, null, 2);
    if (json === undefined) {
      throw new Error(`Failed to serialize default ${validFilename}: value is not JSON-serializable`);
    }
    serialized = json;
    sourceLabel = 'from generated default';
  }

  const writeResult = storageClient.writeSync({
    username,
    category: 'config',
    subcategory: 'etc',
    relativePath: validFilename,
    data: serialized,
    encoding: 'utf8',
  });
  if (!writeResult.success) {
    throw new Error(writeResult.error || `Failed to create ${validFilename} for user profile`);
  }

  console.log(`[config] ✓ Created ${validFilename} ${sourceLabel} for user profile`);
  return true;
}

function readUserConfigJSON<T>(filename: string, username?: string): T {
  const validFilename = assertValidConfigFilename(filename);
  const { path: resolvedPath } = resolveEtcLocation(username, validFilename);

  const readResult = storageClient.readSync({
    username,
    category: 'config',
    subcategory: 'etc',
    relativePath: validFilename,
    encoding: 'utf8',
  });
  if (!readResult.success || typeof readResult.data !== 'string') {
    throw new Error(readResult.error || `Failed to read ${validFilename}`);
  }

  try {
    if (!readResult.data.trim()) {
      throw new Error(`Config file is empty: ${validFilename}`);
    }
    return JSON.parse(readResult.data) as T;
  } catch (parseError) {
    const isEncryptedFile = Boolean(readResult.path?.endsWith(ENCRYPTED_EXTENSION));
    if (!isEncryptedFile && restoreFromBackup(readResult.path ?? resolvedPath)) {
      const recovered = storageClient.readSync({
        username,
        category: 'config',
        subcategory: 'etc',
        relativePath: validFilename,
        encoding: 'utf8',
      });
      if (recovered.success && typeof recovered.data === 'string' && recovered.data.trim()) {
        return JSON.parse(recovered.data) as T;
      }
    }
    throw parseError;
  }
}

/**
 * Load user-specific config file
 *
 * Resolves to the authenticated user's etc/ directory through storageClient
 * (AES-256 aware, fail-closed on locked or fallback storage). The system etc/
 * directory is used only to seed a missing profile file.
 *
 * @param filename - Config filename (e.g., 'models.json', 'training.json')
 * @param defaultValue - Default value used to GENERATE config if template missing (NOT returned directly)
 * @param username - Optional explicit username; otherwise uses the active user context
 * @returns Parsed JSON config from user's profile
 */
export function loadUserConfig<T = any>(filename: string, defaultValue: T, username?: string): T {
  const validFilename = assertValidConfigFilename(filename);
  ensureUserConfig(validFilename, () => defaultValue, username);
  return readUserConfigJSON<T>(validFilename, username);
}

/**
 * Save user-specific config file through storageClient (AES-256 aware, atomic, fail-closed).
 *
 * @param filename - Config filename (e.g., 'models.json', 'training.json')
 * @param data - Data to save (will be JSON.stringify'd)
 * @param username - Optional explicit username; otherwise uses the active user context
 */
export function saveUserConfig<T = any>(filename: string, data: T, username?: string): void {
  const validFilename = assertValidConfigFilename(filename);
  const { path: resolvedPath, profileRoot } = resolveEtcLocation(username, validFilename);

  let jsonString: string | undefined;
  try {
    jsonString = JSON.stringify(data, null, 2);
  } catch (error) {
    throw new Error(`Failed to serialize ${validFilename}: ${(error as Error).message}`);
  }
  if (jsonString === undefined) {
    throw new Error(`Failed to serialize ${validFilename}: value is not JSON-serializable`);
  }

  // Keep backup recovery for plaintext profiles without ever writing plaintext backups for AES-256 profiles.
  if (!isProfileEncrypted(profileRoot) && fs.existsSync(resolvedPath)) {
    backupFile(resolvedPath);
  }

  const writeResult = storageClient.writeSync({
    username,
    category: 'config',
    subcategory: 'etc',
    relativePath: validFilename,
    data: jsonString,
    encoding: 'utf8',
  });
  if (!writeResult.success) {
    console.error(`[config] Failed to save ${validFilename}:`, writeResult.error);
    throw new Error(writeResult.error || `Failed to save ${validFilename}`);
  }
  console.log(`[config] ✓ Saved config to: ${writeResult.path ?? resolvedPath}`);
}

/**
 * Check if user-specific config file exists
 *
 * @param filename - Config filename to check
 * @param username - Optional username to check config for
 * @returns true if file exists
 */
export function userConfigExists(filename: string, username?: string): boolean {
  const validFilename = assertValidConfigFilename(filename);
  resolveEtcLocation(username, validFilename);
  return storageClient.exists({
    username,
    category: 'config',
    subcategory: 'etc',
    relativePath: validFilename,
  });
}

// ============================================================================
// Operator Configuration (Phase 6)
// ============================================================================

export interface OperatorConfig {
  version: string;
  scratchpad: {
    maxSteps: number;
    trimToLastN: number;
    enableVerbatimMode: boolean;
    enableErrorRetry: boolean;
  };
  models: {
    useSingleModel: boolean;
    planningModel: string;
    responseModel: string;
  };
  logging: {
    enableScratchpadDump: boolean;
    logDirectory: string;
    verboseErrors: boolean;
  };
  bigBrotherMode?: {
    enabled: boolean;
    provider: 'claude-code' | 'codex' | 'gemini' | 'qwen-code';
    model?: string; // Model passed to the selected CLI provider
    reasoningEffort?: string; // Codex/Gemini reasoning effort; otherwise use tool-executor configuration
    delegateAll?: boolean; // Route inference through the selected CLI provider
    escalateOnStuck: boolean;
    escalateOnRepeatedFailures: boolean;
    maxRetries: number;
    includeFullScratchpad: boolean;
    autoApplySuggestions: boolean;
    executionTimeout?: number; // Timeout in ms for desire execution (default: 600000 = 10 min)
  };
  humanInTheLoop?: {
    enabled: boolean;
    requireApproval: boolean;
    proposalExpiry: number; // ms before proposal expires
    showPostExecutionFeedback: boolean;
    feedbackBackend: {
      provider: 'memory' | 'big-brother' | 'runpod';
      availableProviders: string[];
      escalateRejections: boolean;
      escalateNegativeFeedback: boolean;
      escalationThreshold: number; // number of negative feedbacks before escalation
    };
    approvalByTrustLevel: Record<string, 'block' | 'require' | 'low_risk_auto' | 'medium_risk_auto' | 'auto_with_feedback'>;
  };
}

// Per-user cache for operator config
const operatorConfigCache = new Map<string, OperatorConfig>();

/**
 * Load operator configuration for a user
 *
 * @param username - REQUIRED: Username to load config for. All configs are user-specific.
 * @param skipCache - If true, bypass cache and reload from disk
 */
export function loadOperatorConfig(username: string, skipCache = false): OperatorConfig {
  if (!skipCache) {
    const cached = operatorConfigCache.get(username);
    if (cached) return cached;
  }

  const config = loadUserConfig<OperatorConfig>('operator.json', getDefaultOperatorConfig(), username);
  operatorConfigCache.set(username, config);
  return config;
}

/**
 * Load operator config with guaranteed fresh state (always skips cache).
 *
 * @param username - Username to load config for
 * @returns Fresh OperatorConfig (never from cache)
 */
export function loadFreshOperatorConfig(username: string): OperatorConfig {
  return loadOperatorConfig(username, true);
}

/**
 * Invalidate operator config cache for a user (or all users)
 * Call this after config file changes to ensure fresh config is loaded
 */
export function invalidateOperatorConfigCache(username?: string): void {
  if (username) {
    operatorConfigCache.delete(username);
    console.log(`[config] Cache invalidated for user: ${username}`);
  } else {
    operatorConfigCache.clear();
    console.log(`[config] All operator config caches cleared`);
  }
}

/**
 * Get default operator configuration
 *
 * ⚠️  WARNING: TEMPLATE GENERATOR ONLY ⚠️
 * This function is ONLY for generating initial templates.
 * Do NOT return this directly to callers - always save to user profile first.
 * See ensureUserConfig() for proper usage.
 *
 * @internal Use loadOperatorConfig() instead for runtime config access
 */
export function getDefaultOperatorConfig(): OperatorConfig {
  return {
    version: '2.0',
    scratchpad: {
      maxSteps: 10,
      trimToLastN: 10,
      enableVerbatimMode: true,
      enableErrorRetry: true
    },
    models: {
      useSingleModel: false,
      planningModel: 'default.coder',
      responseModel: 'persona'
    },
    logging: {
      enableScratchpadDump: false,
      logDirectory: 'logs/run/agents',
      verboseErrors: true
    },
    bigBrotherMode: {
      enabled: false,
      provider: 'claude-code',
      delegateAll: false,
      escalateOnStuck: true,
      escalateOnRepeatedFailures: true,
      maxRetries: 1,
      includeFullScratchpad: true,
      autoApplySuggestions: false,
      executionTimeout: 600000 // 10 minutes
    }
  };
}

/**
 * Invalidate operator config cache (for testing)
 */
export function invalidateOperatorConfig(username?: string): void {
  if (username) {
    operatorConfigCache.delete(username);
  } else {
    operatorConfigCache.clear();
  }
}

// ============================================================================
// Runtime Configuration
// ============================================================================

export interface RuntimeConfig {
  [key: string]: any;
}

/**
 * Load runtime configuration for a user
 *
 * @param username - REQUIRED: Username to load config for. All configs are user-specific.
 */
export function loadRuntimeConfig(username: string): RuntimeConfig {
  return loadUserConfig<RuntimeConfig>('runtime.json', {}, username);
}

/**
 * List all config files in user's etc/ directory
 *
 * @param username - Optional username to list configs for
 * @returns Array of logical config filenames
 */
export function listUserConfigs(username?: string): string[] {
  const { path: etcDir } = resolveEtcLocation(username);

  if (!fs.existsSync(etcDir)) {
    return [];
  }

  try {
    const seen = new Set<string>();
    const results: string[] = [];
    for (const name of fs.readdirSync(etcDir)) {
      const logical = name.endsWith(ENCRYPTED_EXTENSION)
        ? name.slice(0, -ENCRYPTED_EXTENSION.length)
        : name;
      if (logical.endsWith('.json') && !seen.has(logical)) {
        seen.add(logical);
        results.push(logical);
      }
    }
    return results;
  } catch (error) {
    console.warn(`[config] Failed to list configs:`, error);
    return [];
  }
}

// ============================================================================
// Curiosity Configuration
// ============================================================================

export interface CuriosityConfig {
  maxOpenQuestions: number;          // 0 = off, 1 = gentle, 3 = chatty
  researchMode: 'off' | 'local' | 'web';
  innerQuestionMode: 'off' | 'local' | 'web';
  minTrustLevel: TrustLevel;
}

const curiosityConfigCache = new Map<string, CuriosityConfig>();
const CURIOSITY_CONFIG_FIELDS = new Set<keyof CuriosityConfig>([
  'maxOpenQuestions',
  'researchMode',
  'innerQuestionMode',
  'minTrustLevel',
]);
const LEGACY_CURIOSITY_CONFIG_FIELDS = new Set([
  '_TEMPLATE_WARNING',
  '_TEMPLATE_WARNING2',
  '_TEMPLATE_WARNING3',
  '_TEMPLATE_WARNING4',
  'inactivityThresholdSeconds',
  'questionTopics',
  'questionIntervalSeconds',
  'innerQuestionIntervalSeconds',
]);
const CURIOSITY_TRUST_LEVELS = new Set<CuriosityConfig['minTrustLevel']>([
  'observe',
  'suggest',
  'supervised_auto',
  'bounded_auto',
  'adaptive_auto',
]);

export function parseCuriosityConfig(value: unknown, options: { allowLegacy?: boolean } = {}): CuriosityConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('curiosity.json must contain an object');
  }
  const raw = value as Record<string, unknown>;
  for (const field of Object.keys(raw)) {
    const isCanonical = CURIOSITY_CONFIG_FIELDS.has(field as keyof CuriosityConfig);
    const isKnownLegacy = options.allowLegacy && LEGACY_CURIOSITY_CONFIG_FIELDS.has(field);
    if (!isCanonical && !isKnownLegacy) {
      throw new Error(`Unknown curiosity configuration field: ${field}`);
    }
  }
  if (!Number.isInteger(raw.maxOpenQuestions) || (raw.maxOpenQuestions as number) < 0 || (raw.maxOpenQuestions as number) > 5) {
    throw new Error('maxOpenQuestions must be an integer between 0 and 5');
  }
  if (raw.researchMode !== 'off' && raw.researchMode !== 'local' && raw.researchMode !== 'web') {
    throw new Error('researchMode must be off, local, or web');
  }
  const innerQuestionMode = raw.innerQuestionMode
    ?? (options.allowLegacy ? getDefaultCuriosityConfig().innerQuestionMode : undefined);
  if (innerQuestionMode !== 'off' && innerQuestionMode !== 'local' && innerQuestionMode !== 'web') {
    throw new Error('innerQuestionMode must be off, local, or web');
  }
  if (!CURIOSITY_TRUST_LEVELS.has(raw.minTrustLevel as CuriosityConfig['minTrustLevel'])) {
    throw new Error('minTrustLevel is not a supported trust level');
  }
  return {
    maxOpenQuestions: raw.maxOpenQuestions as number,
    researchMode: raw.researchMode,
    innerQuestionMode,
    minTrustLevel: raw.minTrustLevel as CuriosityConfig['minTrustLevel'],
  };
}

/**
 * Load curiosity configuration for a user
 *
 * @param username - REQUIRED: Username to load config for. All configs are user-specific.
 */
export function loadCuriosityConfig(username: string): CuriosityConfig {
  const cached = curiosityConfigCache.get(username);
  if (cached) return cached;

  ensureUserConfig('curiosity.json', getDefaultCuriosityConfig, username);
  const raw = readUserConfigJSON<unknown>('curiosity.json', username);
  const config = parseCuriosityConfig(raw, { allowLegacy: true });
  if (JSON.stringify(raw) !== JSON.stringify(config)) {
    console.log(`[config] Migrating legacy curiosity.json for ${username} to the canonical contract`);
    saveUserConfig('curiosity.json', config, username);
  }
  curiosityConfigCache.set(username, config);
  return config;
}

/**
 * Save curiosity configuration for a user
 *
 * @param config - Configuration to save
 * @param username - REQUIRED: Username to save config for. All configs are user-specific.
 */
export function saveCuriosityConfig(config: CuriosityConfig, username: string): void {
  const parsed = parseCuriosityConfig(config);
  saveUserConfig('curiosity.json', parsed, username);
  curiosityConfigCache.set(username, parsed);
}

/**
 * Get default curiosity configuration
 *
 * ⚠️  WARNING: TEMPLATE GENERATOR ONLY ⚠️
 * This function is ONLY for generating initial templates.
 * Do NOT return this directly to callers - always save to user profile first.
 * See ensureUserConfig() for proper usage.
 *
 * @internal Use loadCuriosityConfig() instead for runtime config access
 */
export function getDefaultCuriosityConfig(): CuriosityConfig {
  return {
    maxOpenQuestions: 1,
    researchMode: 'local',
    innerQuestionMode: 'local',
    minTrustLevel: 'observe'
  };
}

/**
 * Invalidate curiosity config cache (for testing)
 */
export function invalidateCuriosityConfig(username?: string): void {
  if (username) {
    curiosityConfigCache.delete(username);
  } else {
    curiosityConfigCache.clear();
  }
}

// ============================================================================
// Config Recovery Utilities
// ============================================================================

export { listFileBackups, restoreFromBackup, recoverCorruptedFiles, isValidJSON };

/**
 * Recover corrupted config files for a user from their backups
 *
 * @param username - Username whose configs to recover
 * @returns Object with arrays of recovered and failed file paths
 */
export function recoverUserConfigs(username: string): { recovered: string[]; failed: string[] } {
  const { path: etcPath } = resolveEtcLocation(username);
  console.log(`[config] Scanning ${etcPath} for corrupted configs...`);
  return recoverCorruptedFiles(etcPath);
}

/**
 * List available backups for a specific config file
 *
 * @param filename - Config filename (e.g., 'operator.json')
 * @param username - Username whose config to check
 * @returns Array of backup info objects
 */
export function listConfigBackups(filename: string, username: string): Array<{ path: string; timestamp: Date; size: number }> {
  const { path: configPath } = resolveEtcLocation(username, filename);
  return listFileBackups(configPath);
}

/**
 * Restore a specific config file from its most recent backup
 *
 * @param filename - Config filename (e.g., 'operator.json')
 * @param username - Username whose config to restore
 * @returns true if restored successfully
 */
export function restoreConfigFromBackup(filename: string, username: string): boolean {
  const validFilename = assertValidConfigFilename(filename);
  const { path: configPath } = resolveEtcLocation(username, validFilename);

  // Invalidate caches for this config
  if (validFilename === 'operator.json') {
    operatorConfigCache.delete(username);
  } else if (validFilename === 'curiosity.json') {
    curiosityConfigCache.delete(username);
  }

  return restoreFromBackup(configPath);
}
