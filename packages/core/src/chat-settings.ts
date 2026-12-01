/**
 * Chat Settings Management
 *
 * Configurable parameters that control how context, history, and personality
 * influence chat responses. All profile-scoped reads and writes route through
 * `storageClient` so AES-256 encryption, lock enforcement, read-only fallback
 * blocking, and atomic persistence apply uniformly.
 */

import fs from 'node:fs';
import path from 'node:path';
import { systemPaths } from './paths.js';
import { getUserContext } from './context.js';
import { audit } from './audit.js';
import { storageClient } from './storage-client.js';

export interface ChatSettings {
  contextInfluence: number;
  historyInfluence: number;
  facetInfluence: number;
  temperature: number;
  semanticSearchThreshold: number;
  maxContextChars: number;
  conversationBufferLimit: number;
  innerBufferLimit: number;
  systemBufferLimit: number;
  robotBufferLimit: number;
  userInputPriority: boolean;
  unifiedConsciousness: boolean;
}

export interface ChatSettingsConfig {
  version: string;
  description: string;
  lastUpdated: string;
  settings: Record<string, {
    description: string;
    value: any;
    min?: number;
    max?: number;
    step?: number;
    notes?: string;
  }>;
  presets: Record<string, Partial<ChatSettings>>;
  activePreset: string;
}

export class ChatSettingsValidationError extends Error {
  readonly code = 'CHAT_SETTINGS_VALIDATION_ERROR';
  readonly statusCode = 400;

  constructor(message: string) {
    super(message);
    this.name = 'ChatSettingsValidationError';
  }
}

type NumericSettingSpec = { kind: 'number'; min: number; max: number; integer?: boolean };
type BooleanSettingSpec = { kind: 'boolean' };
type SettingSpec = NumericSettingSpec | BooleanSettingSpec;

const CHAT_SETTING_SPECS: Readonly<Record<keyof ChatSettings, SettingSpec>> = Object.freeze({
  contextInfluence: { kind: 'number', min: 0, max: 1 },
  historyInfluence: { kind: 'number', min: 0, max: 1 },
  facetInfluence: { kind: 'number', min: 0, max: 1 },
  temperature: { kind: 'number', min: 0, max: 1 },
  semanticSearchThreshold: { kind: 'number', min: 0, max: 1 },
  maxContextChars: { kind: 'number', min: 200, max: 4000, integer: true },
  conversationBufferLimit: { kind: 'number', min: 5, max: 500, integer: true },
  innerBufferLimit: { kind: 'number', min: 20, max: 500, integer: true },
  systemBufferLimit: { kind: 'number', min: 20, max: 500, integer: true },
  robotBufferLimit: { kind: 'number', min: 20, max: 500, integer: true },
  userInputPriority: { kind: 'boolean' },
  unifiedConsciousness: { kind: 'boolean' },
});

function getGlobalSettingsPath(): string {
  return path.join(systemPaths.root, 'etc', 'chat-settings.json');
}

function userSettingsRequest(username: string) {
  return {
    username,
    category: 'config' as const,
    subcategory: 'etc',
    relativePath: 'chat-settings.json',
  };
}

function isNotFoundError(error?: string): boolean {
  return typeof error === 'string' && error.startsWith('File not found:');
}

function resolveOptionalUsername(explicitUsername?: string): string | null {
  if (explicitUsername !== undefined) {
    const trimmed = explicitUsername.trim();
    if (!trimmed || trimmed === 'anonymous') {
      throw new Error('Chat settings require an authenticated profile username');
    }
    return trimmed;
  }
  const ctx = getUserContext();
  if (!ctx) {
    return null;
  }
  const trimmed = typeof ctx.username === 'string' ? ctx.username.trim() : '';
  if (!trimmed || trimmed === 'anonymous') {
    throw new Error('Chat settings require an authenticated user context');
  }
  return trimmed;
}

function requireTargetUsername(explicitUsername?: string): string {
  const username = resolveOptionalUsername(explicitUsername);
  if (!username) {
    throw new Error('Writing chat settings requires an authenticated user profile');
  }
  return username;
}

function cloneConfigValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Validate chat setting updates strictly against the ChatSettings allowlist.
 * Rejects arrays, unknown keys, prototype-pollution keys, invalid types, and out-of-range numbers.
 */
function validateChatSettingsUpdates(updates: unknown): Partial<ChatSettings> {
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
    throw new ChatSettingsValidationError('Chat settings updates must be a plain object');
  }

  const record = updates as Record<string, unknown>;
  const validated: Record<string, number | boolean> = Object.create(null);

  for (const key of Object.getOwnPropertyNames(record)) {
    if (!Object.hasOwn(CHAT_SETTING_SPECS, key)) {
      throw new ChatSettingsValidationError(`Unknown chat setting: "${key}"`);
    }

    const spec = CHAT_SETTING_SPECS[key as keyof ChatSettings];
    const value = record[key];

    if (spec.kind === 'boolean') {
      if (typeof value !== 'boolean') {
        throw new ChatSettingsValidationError(`Chat setting "${key}" must be a boolean`);
      }
      validated[key] = value;
      continue;
    }

    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new ChatSettingsValidationError(`Chat setting "${key}" must be a finite number`);
    }
    if (spec.integer && !Number.isInteger(value)) {
      throw new ChatSettingsValidationError(`Chat setting "${key}" must be an integer`);
    }
    if (value < spec.min || value > spec.max) {
      throw new ChatSettingsValidationError(
        `Chat setting "${key}" must be between ${spec.min} and ${spec.max}`,
      );
    }
    validated[key] = value;
  }

  return validated as Partial<ChatSettings>;
}

/**
 * Add settings introduced after a user profile was created without replacing
 * any saved values. This keeps old profiles writable as the settings schema grows.
 */
function hydrateMissingConfigEntries(config: ChatSettingsConfig): ChatSettingsConfig {
  const globalPath = getGlobalSettingsPath();
  if (!fs.existsSync(globalPath)) return config;

  const template = JSON.parse(fs.readFileSync(globalPath, 'utf-8')) as ChatSettingsConfig;
  config.settings ||= {};
  config.presets ||= {};

  const hadConversationLimit = Object.hasOwn(config.settings, 'conversationBufferLimit') && Boolean(config.settings.conversationBufferLimit);
  const hadInnerLimit = Object.hasOwn(config.settings, 'innerBufferLimit') && Boolean(config.settings.innerBufferLimit);
  const hadSystemLimit = Object.hasOwn(config.settings, 'systemBufferLimit') && Boolean(config.settings.systemBufferLimit);
  const legacyHistoryLimit = Number(config.settings.maxHistoryMessages?.value);
  const legacyInnerLimit = Number(config.settings.innerDialogHistoryLimit?.value);

  for (const [key, definition] of Object.entries(template.settings || {})) {
    if (!Object.hasOwn(config.settings, key) || !config.settings[key]) {
      config.settings[key] = cloneConfigValue(definition);
    }
  }

  if (Number.isFinite(legacyHistoryLimit)) {
    if (!hadConversationLimit) {
      config.settings.conversationBufferLimit.value = legacyHistoryLimit;
    }
    if (!hadSystemLimit) {
      config.settings.systemBufferLimit.value = legacyHistoryLimit;
    }
  }
  if (Number.isFinite(legacyInnerLimit) && !hadInnerLimit) {
    config.settings.innerBufferLimit.value = legacyInnerLimit;
  }

  delete config.settings.maxHistoryMessages;
  delete config.settings.innerDialogHistoryLimit;
  delete config.settings.innerDialogHistoryDays;

  for (const [presetName, templatePreset] of Object.entries(template.presets || {})) {
    if (!Object.hasOwn(config.presets, presetName)) continue;
    const preset = config.presets[presetName];
    if (!preset) continue;

    const legacyPreset = preset as Record<string, unknown>;
    const hadPresetConversationLimit = typeof legacyPreset.conversationBufferLimit === 'number';
    const hadPresetInnerLimit = typeof legacyPreset.innerBufferLimit === 'number';
    const hadPresetSystemLimit = typeof legacyPreset.systemBufferLimit === 'number';
    const legacyPresetHistoryLimit = legacyPreset.maxHistoryMessages;
    const legacyPresetInnerLimit = legacyPreset.innerDialogHistoryLimit;

    for (const [key, value] of Object.entries(templatePreset)) {
      if (!Object.hasOwn(preset, key)) {
        legacyPreset[key] = cloneConfigValue(value);
      }
    }

    if (typeof legacyPresetHistoryLimit === 'number') {
      if (!hadPresetConversationLimit) {
        legacyPreset.conversationBufferLimit = legacyPresetHistoryLimit;
      }
      if (!hadPresetSystemLimit) {
        legacyPreset.systemBufferLimit = legacyPresetHistoryLimit;
      }
    }
    if (typeof legacyPresetInnerLimit === 'number' && !hadPresetInnerLimit) {
      legacyPreset.innerBufferLimit = legacyPresetInnerLimit;
    }
    delete legacyPreset.maxHistoryMessages;
    delete legacyPreset.innerDialogHistoryLimit;
    delete legacyPreset.innerDialogHistoryDays;
  }

  return config;
}

function readGlobalSettingsConfig(): ChatSettingsConfig | null {
  const globalPath = getGlobalSettingsPath();
  if (!fs.existsSync(globalPath)) {
    return null;
  }
  const raw = fs.readFileSync(globalPath, 'utf-8');
  return hydrateMissingConfigEntries(JSON.parse(raw) as ChatSettingsConfig);
}

function readUserSettingsConfig(username: string): { config: ChatSettingsConfig; path: string } | null {
  const result = storageClient.readSync({
    ...userSettingsRequest(username),
    encoding: 'utf8',
  });
  if (!result.success) {
    if (isNotFoundError(result.error)) {
      return null;
    }
    throw new Error(result.error || `Failed to read chat settings for ${username}`);
  }
  const parsed = JSON.parse(String(result.data)) as ChatSettingsConfig;
  return {
    config: hydrateMissingConfigEntries(parsed),
    path: result.path!,
  };
}

function loadGlobalDefaultSettings(): ChatSettings {
  try {
    const globalConfig = readGlobalSettingsConfig();
    return globalConfig ? extractSettings(globalConfig) : getDefaultSettings();
  } catch (error) {
    console.error('[chat-settings] Failed to read global settings defaults:', error);
    return getDefaultSettings();
  }
}

/**
 * Load chat settings (merges global defaults with user overrides).
 * Propagates profile lock and storage access errors instead of masking them.
 */
export function loadChatSettings(username?: string): ChatSettings {
  const globalSettings = loadGlobalDefaultSettings();
  const targetUsername = resolveOptionalUsername(username);
  if (!targetUsername) {
    return globalSettings;
  }

  const userRecord = readUserSettingsConfig(targetUsername);
  if (!userRecord) {
    return globalSettings;
  }

  return { ...globalSettings, ...extractSettings(userRecord.config) };
}

/**
 * Load settings for an explicit profile without relying on request context.
 * Background agents and graph nodes use this entry point so compatibility
 * migration, encryption readiness, and defaults remain owned by this module.
 */
export function loadChatSettingsForUser(username: string): ChatSettings {
  return loadChatSettings(username);
}

/**
 * Extract settings object from config
 */
function extractSettings(config: ChatSettingsConfig): ChatSettings {
  const settings = config.settings || {};
  return {
    contextInfluence: settings.contextInfluence?.value ?? 0.5,
    historyInfluence: settings.historyInfluence?.value ?? 0.6,
    facetInfluence: settings.facetInfluence?.value ?? 0.7,
    temperature: settings.temperature?.value ?? 0.6,
    semanticSearchThreshold: settings.semanticSearchThreshold?.value ?? 0.62,
    maxContextChars: settings.maxContextChars?.value ?? 900,
    conversationBufferLimit: settings.conversationBufferLimit?.value
      ?? settings.maxHistoryMessages?.value
      ?? 30,
    innerBufferLimit: settings.innerBufferLimit?.value
      ?? settings.innerDialogHistoryLimit?.value
      ?? 80,
    systemBufferLimit: settings.systemBufferLimit?.value
      ?? settings.maxHistoryMessages?.value
      ?? 100,
    robotBufferLimit: settings.robotBufferLimit?.value ?? 100,
    userInputPriority: settings.userInputPriority?.value ?? true,
    unifiedConsciousness: settings.unifiedConsciousness?.value ?? false,
  };
}

function loadWritableUserConfig(username: string): ChatSettingsConfig {
  const existing = readUserSettingsConfig(username);
  if (existing) {
    return existing.config;
  }

  const template = readGlobalSettingsConfig();
  if (!template) {
    throw new Error('Global chat settings template not found');
  }
  return cloneConfigValue(template);
}

/**
 * Save chat settings to the authenticated user's profile storage atomically.
 * Never falls back to global installation settings on profile storage failure.
 */
export function saveChatSettings(
  updates: Partial<ChatSettings>,
  actor = 'system',
  username?: string,
): void {
  const validatedUpdates = validateChatSettingsUpdates(updates);
  const targetUsername = requireTargetUsername(username);
  const config = loadWritableUserConfig(targetUsername);

  for (const [key, value] of Object.entries(validatedUpdates)) {
    if (Object.hasOwn(CHAT_SETTING_SPECS, key) && Object.hasOwn(config.settings, key) && config.settings[key]) {
      config.settings[key].value = value;
    }
  }

  config.lastUpdated = new Date().toISOString();
  config.activePreset = 'custom';

  const writeResult = storageClient.writeSync({
    ...userSettingsRequest(targetUsername),
    data: JSON.stringify(config, null, 2),
    encoding: 'utf8',
  });
  if (!writeResult.success) {
    throw new Error(writeResult.error || `Failed to save chat settings for ${targetUsername}`);
  }

  audit({
    level: 'info',
    category: 'system',
    event: 'chat_settings_updated',
    details: {
      updates: { ...validatedUpdates },
      scope: 'user',
      username: targetUsername,
      path: writeResult.path,
      timestamp: config.lastUpdated,
    },
    actor,
  });
}

/**
 * Apply a named preset configuration to the authenticated user's profile storage.
 * Rejects unknown or prototype-inherited preset names with ChatSettingsValidationError.
 */
export function applyPreset(
  presetName: string,
  actor = 'system',
  username?: string,
): ChatSettings {
  if (typeof presetName !== 'string' || !presetName.trim()) {
    throw new ChatSettingsValidationError('Preset name must be a non-empty string');
  }

  const targetUsername = requireTargetUsername(username);
  const config = loadWritableUserConfig(targetUsername);

  if (!config.presets || !Object.hasOwn(config.presets, presetName)) {
    throw new ChatSettingsValidationError(`Preset "${presetName}" not found`);
  }

  const preset = config.presets[presetName];
  if (!preset || typeof preset !== 'object' || Array.isArray(preset)) {
    throw new ChatSettingsValidationError(`Preset "${presetName}" is invalid`);
  }

  for (const [key, value] of Object.entries(preset)) {
    if (
      Object.hasOwn(CHAT_SETTING_SPECS, key) &&
      Object.hasOwn(config.settings, key) &&
      config.settings[key]
    ) {
      config.settings[key].value = value;
    }
  }

  config.activePreset = presetName;
  config.lastUpdated = new Date().toISOString();

  const writeResult = storageClient.writeSync({
    ...userSettingsRequest(targetUsername),
    data: JSON.stringify(config, null, 2),
    encoding: 'utf8',
  });
  if (!writeResult.success) {
    throw new Error(writeResult.error || `Failed to apply chat preset for ${targetUsername}`);
  }

  audit({
    level: 'info',
    category: 'system',
    event: 'chat_preset_applied',
    details: {
      preset: presetName,
      scope: 'user',
      username: targetUsername,
      path: writeResult.path,
      timestamp: config.lastUpdated,
    },
    actor,
  });

  return loadChatSettings(targetUsername);
}

/**
 * Get default settings
 */
export function getDefaultSettings(): ChatSettings {
  return {
    contextInfluence: 0.5,
    historyInfluence: 0.6,
    facetInfluence: 0.7,
    temperature: 0.6,
    semanticSearchThreshold: 0.62,
    maxContextChars: 900,
    conversationBufferLimit: 30,
    innerBufferLimit: 80,
    systemBufferLimit: 100,
    robotBufferLimit: 100,
    userInputPriority: true,
    unifiedConsciousness: false,
  };
}

/**
 * Get full configuration (for UI display).
 * Returns user config when present; falls back to global template ONLY on ENOENT.
 * Profile lock and storage access errors propagate.
 */
export function getChatSettingsConfig(username?: string): ChatSettingsConfig {
  const targetUsername = resolveOptionalUsername(username);
  if (targetUsername) {
    const userRecord = readUserSettingsConfig(targetUsername);
    if (userRecord) {
      return userRecord.config;
    }
  }

  const globalConfig = readGlobalSettingsConfig();
  if (!globalConfig) {
    throw new Error('Settings file not found');
  }
  return globalConfig;
}

/**
 * Get scope info (for UI display).
 * Verifies profile storage readiness via storageClient rather than bypassing encryption/locks.
 */
export function getChatSettingsScope(username?: string): {
  scope: 'global' | 'user';
  path: string;
  hasUserOverride: boolean;
} {
  const targetUsername = resolveOptionalUsername(username);
  if (targetUsername) {
    const userRecord = readUserSettingsConfig(targetUsername);
    if (userRecord) {
      return { scope: 'user', path: userRecord.path, hasUserOverride: true };
    }
  }

  return { scope: 'global', path: getGlobalSettingsPath(), hasUserOverride: false };
}

/**
 * Reset to default preset
 */
export function resetToDefaults(actor = 'system', username?: string): ChatSettings {
  return applyPreset('balanced', actor, username);
}
