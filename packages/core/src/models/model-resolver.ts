/**
 * Model Resolver
 *
 * Resolves model roles to concrete model configurations from the registry.
 * Enables configuration-driven model selection and hot-swapping.
 */

import fs from 'node:fs';
import { getUserContext } from '../storage/context.js';
import type { OperatorConfig } from '../settings/config.js';
import { ENCRYPTED_EXTENSION } from '../security/encryption.js';
import { storageClient } from '../storage/storage-client.js';
import { loadToolExecutorConfig, type CLIBackendConfig } from '../tools/tool-executor-config.js';
import { getUserByUsername } from '../auth/users.js';
import { MODEL_ROLES, type ModelRole } from './model-roles.js';
export { MODEL_ROLES, isModelRole, normalizeModelRole, type ModelRole } from './model-roles.js';
import {
  DEFAULT_ENVIRONMENT_ACTION_SELECTOR_MODEL,
  DEFAULT_ENVIRONMENT_ACTION_SELECTOR_MODEL_ID,
  LEGACY_ENVIRONMENT_ACTION_SELECTOR_MODEL_ID,
  LEGACY_ENVIRONMENT_ROUTER_ROLE,
} from './model-defaults.js';

const LOG_PREFIX = '[model-resolver]';

export const VALID_MODEL_PROVIDERS = [
  'big-brother',
  'llama-cpp',
  'ollama',
  'openai',
  'openrouter',
  'claude',
  'gemini',
  'local',
  'runpod_serverless',
  'remote-server',
] as const;

export type ModelProvider = (typeof VALID_MODEL_PROVIDERS)[number];
export type ModelCapability = 'text' | 'image';

export interface ModelDefinition {
  provider: ModelProvider;
  model: string;
  adapters: string[];
  baseModel?: string;
  roles: string[];
  /** Input modalities supported by this model, from config or provider discovery. */
  capabilities?: ModelCapability[];
  description: string;
  options: {
    contextWindow?: number;
    temperature?: number;
    topP?: number;
    repeatPenalty?: number;
    // Additional model-specific options - intentionally flexible
    [key: string]: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
  metadata?: {
    priority?: 'high' | 'medium' | 'low';
    alwaysLoaded?: boolean;
    estimatedLatency?: 'fast' | 'medium' | 'slow';
    adapterLoadTime?: number;
    trainedOn?: string;
    // Additional metadata fields - intentionally flexible for different model types
    [key: string]: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  };
}

export interface ModelRegistry {
  version: string;
  description: string;
  globalSettings?: {
    includePersonaSummary?: boolean;
  };
  defaults: Partial<Record<ModelRole, string>>;
  models: Record<string, ModelDefinition>;
  roleHierarchy?: Partial<Record<ModelRole, string[]>>;
  cognitiveModeMappings?: Record<string, Record<string, string | null | undefined>>;
  providers?: Partial<Record<ModelProvider, {
    baseUrl: string;
    timeout: number;
    retries: number;
  }>>;
}

/** The selectable CLI deployment follows Backend Settings; roles own its use. */
export const BIG_BROTHER_MODEL_ID = 'big-brother.configured';
export const BIG_BROTHER_CODEX_MODEL_ID = 'big-brother.codex';
export const BIG_BROTHER_GEMINI_MODEL_ID = 'big-brother.gemini';
export const BIG_BROTHER_QWEN_MODEL_ID = 'big-brother.qwen-code';
export const BIG_BROTHER_MODEL_IDS = [
  BIG_BROTHER_MODEL_ID,
  BIG_BROTHER_CODEX_MODEL_ID,
  BIG_BROTHER_GEMINI_MODEL_ID,
  BIG_BROTHER_QWEN_MODEL_ID,
] as const;

export function isBigBrotherModelId(modelId: string): boolean {
  return (BIG_BROTHER_MODEL_IDS as readonly string[]).includes(modelId);
}

function readBigBrotherModeConfig(username?: string): OperatorConfig['bigBrotherMode'] | undefined {
  const owner = username ?? getUserContext()?.username;
  if (!owner || owner === 'anonymous') return undefined;
  const readResult = storageClient.readSync({
    username: owner,
    category: 'config',
    subcategory: 'etc',
    relativePath: 'operator.json',
    encoding: 'utf8',
  });
  if (!readResult.success || typeof readResult.data !== 'string') {
    if (readResult.error && !readResult.error.startsWith('File not found:')) {
      throw new Error(readResult.error);
    }
    return undefined;
  }
  try {
    const parsed = JSON.parse(readResult.data) as Partial<OperatorConfig>;
    return parsed?.bigBrotherMode;
  } catch {
    return undefined;
  }
}

function readToolExecutorBackend(
  provider: 'claude-code' | 'codex' | 'gemini' | 'qwen-code',
  username?: string,
): CLIBackendConfig | undefined {
  try {
    return loadToolExecutorConfig().backends?.[provider];
  } catch {
    return undefined;
  }
}

export function configuredBigBrotherModel(username?: string): ModelDefinition {
  const owner = username ?? getUserContext()?.username;
  const config = readBigBrotherModeConfig(owner);
  let toolConfig: ReturnType<typeof loadToolExecutorConfig> | undefined;
  try {
    toolConfig = loadToolExecutorConfig();
  } catch {
    toolConfig = undefined;
  }
  const provider: 'claude-code' | 'codex' | 'gemini' | 'qwen-code' = config?.provider
    || toolConfig?.escalation?.defaultBackend
    || (toolConfig?.activeBackend === 'claude-code'
      || toolConfig?.activeBackend === 'codex'
      || toolConfig?.activeBackend === 'gemini'
      || toolConfig?.activeBackend === 'qwen-code'
      ? toolConfig.activeBackend
      : 'codex');
  const backend = toolConfig?.backends?.[provider];
  const model = config?.model?.trim() || backend?.modelId?.trim() || '';
  const reasoningEffort = config?.reasoningEffort || backend?.reasoningEffort;
  return {
    provider: 'big-brother',
    model,
    adapters: [],
    roles: [],
    capabilities: (provider === 'codex' || provider === 'gemini' || provider === 'qwen-code') ? ['text', 'image'] : ['text'],
    description: model ? `Big Brother (${provider}: ${model})` : `Big Brother (${provider})`,
    options: {},
    metadata: {
      cliProvider: provider,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    },
  };
}

export function bigBrotherModelDefinition(modelId: string, username?: string): ModelDefinition {
  const owner = username ?? getUserContext()?.username;
  const config = readBigBrotherModeConfig(owner);
  if (modelId === BIG_BROTHER_CODEX_MODEL_ID) {
    const backend = readToolExecutorBackend('codex', owner);
    const model = (config?.provider === 'codex' && config?.model?.trim())
      ? config.model.trim()
      : (backend?.modelId?.trim() || '');
    const reasoningEffort = (config?.provider === 'codex' && config?.reasoningEffort)
      ? config.reasoningEffort
      : (backend?.reasoningEffort || 'low');
    return {
      provider: 'big-brother',
      model,
      baseModel: 'BB-Codex',
      adapters: [],
      roles: [],
      capabilities: ['text', 'image'],
      description: model
        ? `BB-Codex (${model}, reasoning ${reasoningEffort})`
        : `BB-Codex (configured default, reasoning ${reasoningEffort})`,
      options: {},
      metadata: { cliProvider: 'codex', reasoningEffort, preset: 'bb-codex' },
    };
  }
  if (modelId === BIG_BROTHER_GEMINI_MODEL_ID) {
    const backend = readToolExecutorBackend('gemini', owner);
    const model = (config?.provider === 'gemini' && config?.model?.trim())
      ? config.model.trim()
      : (backend?.modelId?.trim() || '');
    const reasoningEffort = (config?.provider === 'gemini' && config?.reasoningEffort)
      ? config.reasoningEffort
      : (backend?.reasoningEffort || 'low');
    return {
      provider: 'big-brother',
      model,
      baseModel: 'BB-Gemini',
      adapters: [],
      roles: [],
      capabilities: ['text', 'image'],
      description: model
        ? `BB-Gemini (${model}, effort ${reasoningEffort})`
        : `BB-Gemini (configured default, effort ${reasoningEffort})`,
      options: {},
      metadata: { cliProvider: 'gemini', reasoningEffort, preset: 'bb-gemini' },
    };
  }
  if (modelId === BIG_BROTHER_QWEN_MODEL_ID) {
    const backend = readToolExecutorBackend('qwen-code', owner);
    const model = (config?.provider === 'qwen-code' && config?.model?.trim())
      ? config.model.trim()
      : (backend?.modelId?.trim() || 'qwen4-35b-a3b');
    return {
      provider: 'big-brother',
      model,
      baseModel: 'BB-Qwen (Local 35B LoRA)',
      adapters: [],
      roles: [],
      capabilities: ['text', 'image'],
      description: `BB-Qwen (${model} + Local Coding LoRA)`,
      options: {},
      metadata: { cliProvider: 'qwen-code', preset: 'bb-qwen' },
    };
  }
  return configuredBigBrotherModel(username);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function parseModelRegistry(value: unknown): ModelRegistry {
  if (!isRecord(value)) throw new Error('Invalid model registry: expected an object');
  if (typeof value.version !== 'string' || !value.version) {
    throw new Error('Invalid model registry: version must be a non-empty string');
  }
  if (typeof value.description !== 'string') {
    throw new Error('Invalid model registry: description must be a string');
  }
  if (!isRecord(value.defaults) || !isRecord(value.models)) {
    throw new Error('Invalid model registry: missing required fields (defaults, models)');
  }
  return value as unknown as ModelRegistry;
}

export interface ResolvedModel {
  id: string;
  provider: ModelProvider;
  model: string;
  adapters: string[];
  baseModel?: string;
  roles: string[];
  capabilities: ModelCapability[];
  options: Record<string, unknown>; // Model options - intentionally flexible
  metadata: Record<string, unknown>; // Model metadata - intentionally flexible
}

const registryCache = new Map<string, { registry: ModelRegistry; revision: string }>();

function registryRevision(registryPath: string): string {
  const stat = fs.statSync(registryPath, { bigint: true });
  return `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export interface ModelRegistryMigrationResult {
  registry: ModelRegistry;
  changed: boolean;
}

/**
 * Migrate the retired advisory Environment Router role to the one full-output
 * action-selector role. The text-only 0.8B selector is also retired from this
 * role because direct Environment observations require image input.
 */
export function migrateModelRegistry(
  input: ModelRegistry,
): ModelRegistryMigrationResult {
  const registry = structuredClone(input);
  const before = JSON.stringify(registry);
  const defaults = registry.defaults as Record<string, string>;
  delete defaults[LEGACY_ENVIRONMENT_ROUTER_ROLE];
  if (
    !defaults.environmentActionSelector
    || defaults.environmentActionSelector === LEGACY_ENVIRONMENT_ACTION_SELECTOR_MODEL_ID
  ) defaults.environmentActionSelector = DEFAULT_ENVIRONMENT_ACTION_SELECTOR_MODEL_ID;

  const mappings = registry.cognitiveModeMappings ?? {};
  for (const mapping of Object.values(mappings)) {
    delete mapping[LEGACY_ENVIRONMENT_ROUTER_ROLE];
  }
  mappings.environment ??= {};
  if (
    !mappings.environment.environmentActionSelector
    || mappings.environment.environmentActionSelector === LEGACY_ENVIRONMENT_ACTION_SELECTOR_MODEL_ID
  ) mappings.environment.environmentActionSelector = DEFAULT_ENVIRONMENT_ACTION_SELECTOR_MODEL_ID;
  registry.cognitiveModeMappings = mappings;

  const hierarchy = (registry.roleHierarchy ?? {}) as Record<string, string[]>;
  delete hierarchy[LEGACY_ENVIRONMENT_ROUTER_ROLE];
  hierarchy.environmentActionSelector = Array.from(new Set(
    (hierarchy.environmentActionSelector ?? [DEFAULT_ENVIRONMENT_ACTION_SELECTOR_MODEL_ID])
      .map(id => id === LEGACY_ENVIRONMENT_ACTION_SELECTOR_MODEL_ID
        ? DEFAULT_ENVIRONMENT_ACTION_SELECTOR_MODEL_ID
        : id),
  ));
  registry.roleHierarchy = hierarchy as ModelRegistry['roleHierarchy'];

  for (const [id, definition] of Object.entries(registry.models)) {
    const hadLegacyRole = definition.roles.includes(LEGACY_ENVIRONMENT_ROUTER_ROLE);
    definition.roles = Array.from(new Set(
      definition.roles.filter(role => (
        role !== LEGACY_ENVIRONMENT_ROUTER_ROLE
        && !(id === LEGACY_ENVIRONMENT_ACTION_SELECTOR_MODEL_ID && role === 'environmentActionSelector')
      )),
    ));
    if ((hadLegacyRole || id === LEGACY_ENVIRONMENT_ACTION_SELECTOR_MODEL_ID) && definition.roles.length === 0) {
      delete registry.models[id];
    }
  }
  registry.models[DEFAULT_ENVIRONMENT_ACTION_SELECTOR_MODEL_ID] ??= {
    provider: 'ollama',
    model: DEFAULT_ENVIRONMENT_ACTION_SELECTOR_MODEL,
    adapters: [],
    roles: ['environmentActionSelector'],
    capabilities: ['text', 'image'],
    description: 'Vision-capable orchestrator used by the universal Environment selector',
    options: {
      contextWindow: 2048,
      temperature: 0.1,
      topP: 0.9,
      repeatPenalty: 1.05,
      enableThinking: false,
    },
    metadata: {
      priority: 'high',
      alwaysLoaded: true,
      estimatedLatency: 'fast',
      purpose: 'Vision-grounded Environment intent and typed action selection',
      systemOwned: true,
    },
  };
  const selectorDefinition = registry.models[DEFAULT_ENVIRONMENT_ACTION_SELECTOR_MODEL_ID]!;
  selectorDefinition.roles = Array.from(new Set([
    ...selectorDefinition.roles,
    'environmentActionSelector',
  ]));
  selectorDefinition.capabilities = Array.from(new Set([
    ...(selectorDefinition.capabilities ?? []),
    'text',
    'image',
  ]));

  // Consolidate request routing under orchestrator, preserving the old Intent
  // assignment rather than the unrelated general-orchestration assignment.
  const hadIntentDefault = Object.hasOwn(defaults, 'environmentIntent');
  if (hadIntentDefault) defaults.orchestrator = defaults.environmentIntent;
  delete defaults.environmentIntent;
  for (const mapping of Object.values(mappings)) {
    if (Object.hasOwn(mapping, 'environmentIntent')) {
      mapping.orchestrator = mapping.environmentIntent;
    } else if (hadIntentDefault) {
      // An omitted old Intent assignment inherited its default even when the
      // former general orchestrator had a mode-specific override.
      delete mapping.orchestrator;
    }
    delete mapping.environmentIntent;
  }
  if (Object.hasOwn(hierarchy, 'environmentIntent')) hierarchy.orchestrator = hierarchy.environmentIntent;
  delete hierarchy.environmentIntent;
  for (const definition of Object.values(registry.models)) {
    definition.roles = Array.from(new Set(definition.roles.map(role => role === 'environmentIntent' ? 'orchestrator' : role)));
  }

  // The autonomous planners previously selected Persona. Preserve that exact
  // assignment (including per-mode disabled/inherited choices) until reassigned.
  if (!Object.hasOwn(defaults, 'autonomy') && Object.hasOwn(defaults, 'persona')) {
    defaults.autonomy = defaults.persona;
    for (const mapping of Object.values(mappings)) {
      if (!Object.hasOwn(mapping, 'autonomy') && Object.hasOwn(mapping, 'persona')) {
        mapping.autonomy = mapping.persona;
      }
    }
  }

  return {
    registry,
    changed: before !== JSON.stringify(registry),
  };
}

function assertRegistryUsername(username?: string): string {
  // Username is REQUIRED - no fallback to system config
  if (!username) {
    throw new Error('Username is required to load model registry. System fallback is disabled.');
  }

  // Validate username to prevent path traversal attacks
  if (typeof username !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(username) || username.length > 50) {
    throw new Error('Invalid username: must be alphanumeric with underscores/hyphens, max 50 chars');
  }

  return username;
}

function canPersistRegistryMigration(username: string, usingFallback: boolean): boolean {
  if (usingFallback || username === 'guest') return false;
  const ctx = getUserContext();
  if (ctx?.role === 'guest') return false;
  const targetUser = getUserByUsername(username);
  if (targetUser?.role === 'guest') return false;
  const status = storageClient.status(username);
  return status.available;
}

function persistMigratedRegistry(username: string, registry: ModelRegistry): string | undefined {
  const writeResult = storageClient.writeSync({
    username,
    category: 'config',
    subcategory: 'etc',
    relativePath: 'models.json',
    data: `${JSON.stringify(registry, null, 2)}\n`,
    encoding: 'utf8',
  });
  if (!writeResult.success) {
    throw new Error(writeResult.error || `Failed to persist migrated model registry for '${username}'`);
  }
  return writeResult.path;
}

/**
 * Invalidate the model registry cache
 * Call this after updating the registry to force a reload
 */
export function invalidateModelCache(): void {
  registryCache.clear();
}

/** All persona controls update the same profile registry; model selection belongs to role assignments. */
export function updateModelGlobalSettings(username: string, settings: unknown): NonNullable<ModelRegistry['globalSettings']> {
  const validUsername = assertRegistryUsername(username);
  if (!isRecord(settings) || Object.keys(settings).some(key => key !== 'includePersonaSummary')
      || typeof settings.includePersonaSummary !== 'boolean') {
    throw new Error('Supply includePersonaSummary as a boolean. Select trained models through Model Settings role assignments.');
  }
  const registry = loadModelRegistry(true, validUsername);
  registry.globalSettings = { includePersonaSummary: settings.includePersonaSummary };
  const writeResult = storageClient.writeSync({
    username: validUsername,
    category: 'config',
    subcategory: 'etc',
    relativePath: 'models.json',
    data: `${JSON.stringify(registry, null, 2)}\n`,
    encoding: 'utf8',
  });
  if (!writeResult.success) {
    throw new Error(writeResult.error || `Failed to save model global settings for '${validUsername}'`);
  }
  invalidateModelCache();
  return { ...registry.globalSettings };
}

/**
 * Load and parse the model registry from the user's profile etc/models.json via storageClient.
 *
 * Enforces AES-256 decryption, fail-closed locked-profile checks, and never writes
 * migrations for read-only/guest/locked/fallback contexts.
 *
 * @param forceFresh - If true, bypass cache and reload from disk
 * @param username - Explicit username for the profile registry
 */
export function loadModelRegistry(forceFresh = false, username?: string): ModelRegistry {
  const validUsername = assertRegistryUsername(username);
  const storageReq = {
    username: validUsername,
    category: 'config' as const,
    subcategory: 'etc',
    relativePath: 'models.json',
  };
  const pathInfo = storageClient.resolvePath(storageReq);
  if (!pathInfo.success || !pathInfo.path) {
    throw new Error(pathInfo.error || `Failed to resolve user models.json path for '${validUsername}'`);
  }

  const usingFallback = Boolean(pathInfo.usingFallback);
  if (!usingFallback) {
    const status = storageClient.status(validUsername);
    if (!status.available) {
      throw new Error(status.error || `Profile storage for '${validUsername}' is locked or unavailable`);
    }
  }

  const encryptedPath = `${pathInfo.path}${ENCRYPTED_EXTENSION}`;
  const statPath = fs.existsSync(encryptedPath) ? encryptedPath : pathInfo.path;
  const cacheKey = `${validUsername}\0${statPath}`;

  if (!forceFresh && !usingFallback && fs.existsSync(statPath)) {
    try {
      const revision = registryRevision(statPath);
      const cached = registryCache.get(cacheKey);
      if (cached?.revision === revision) {
        return structuredClone(cached.registry);
      }
    } catch {
      // Fall through to authoritative read via storageClient
    }
  }

  const readResult = storageClient.readSync({
    ...storageReq,
    encoding: 'utf8',
  });
  if (!readResult.success || typeof readResult.data !== 'string') {
    if (readResult.error?.startsWith('File not found:')) {
      throw new Error(`User models.json not found at ${pathInfo.path}`);
    }
    throw new Error(readResult.error || `Failed to read model registry at ${pathInfo.path}`);
  }

  const effectivePath = readResult.path ?? statPath;
  try {
    const parsedRegistry = parseModelRegistry(JSON.parse(readResult.data));
    const migration = migrateModelRegistry(parsedRegistry);
    const registry = migration.registry;

    let cachedPath = effectivePath;
    if (migration.changed && canPersistRegistryMigration(validUsername, usingFallback)) {
      cachedPath = persistMigratedRegistry(validUsername, registry) ?? effectivePath;
    }

    if (!usingFallback && fs.existsSync(cachedPath)) {
      registryCache.set(`${validUsername}\0${cachedPath}`, {
        registry: structuredClone(registry),
        revision: registryRevision(cachedPath),
      });
    }

    return structuredClone(registry);
  } catch (error) {
    console.error(`${LOG_PREFIX} Failed to load model registry from ${effectivePath}:`, error);
    throw new Error(`Failed to load model registry: ${(error as Error).message}`);
  }
}

function resolveModelDefinition(
  modelId: string,
  savedModel: ModelDefinition | undefined,
  username?: string,
): ModelDefinition | undefined {
  if (!isBigBrotherModelId(modelId) && savedModel?.provider !== 'big-brother') {
    return savedModel;
  }
  const base = bigBrotherModelDefinition(modelId, username);
  if (!savedModel) {
    return base;
  }
  const baseMetadata = base.metadata ?? {};
  const savedMetadata = savedModel.metadata ?? {};
  const mergedMetadata = modelId === BIG_BROTHER_MODEL_ID
    ? { ...savedMetadata, ...baseMetadata }
    : isBigBrotherModelId(modelId)
      ? { ...baseMetadata, ...savedMetadata, ...(baseMetadata.cliProvider ? { cliProvider: baseMetadata.cliProvider } : {}) }
      : { ...baseMetadata, ...savedMetadata };
  return {
    ...base,
    model: base.model || savedModel.model || '',
    roles: Array.isArray(savedModel.roles) ? [...savedModel.roles] : [...base.roles],
    adapters: Array.isArray(savedModel.adapters) ? [...savedModel.adapters] : [...base.adapters],
    capabilities: Array.isArray(savedModel.capabilities) && savedModel.capabilities.length > 0
      ? [...savedModel.capabilities]
      : [...(base.capabilities ?? [])],
    options: {
      ...base.options,
      ...(savedModel.options ?? {}),
    },
    metadata: mergedMetadata,
  };
}

function buildResolvedModel(
  modelId: string,
  modelDef: ModelDefinition,
  overrides?: Partial<ResolvedModel>,
): ResolvedModel {
  const resolved: ResolvedModel = {
    id: modelId,
    provider: modelDef.provider,
    model: modelDef.model,
    adapters: [...(modelDef.adapters || [])],
    baseModel: modelDef.baseModel,
    roles: [...(modelDef.roles || [])],
    capabilities: [...(modelDef.capabilities || [])],
    options: structuredClone(modelDef.options || {}),
    metadata: structuredClone(modelDef.metadata || {}),
  };

  if (overrides) {
    const clonedOverrides = structuredClone(overrides);
    Object.assign(resolved, clonedOverrides);
    if (clonedOverrides.options) {
      resolved.options = { ...structuredClone(modelDef.options || {}), ...clonedOverrides.options };
    }
    if (clonedOverrides.metadata) {
      resolved.metadata = { ...structuredClone(modelDef.metadata || {}), ...clonedOverrides.metadata };
    }
  }

  return resolved;
}

/**
 * Resolve a model role to its concrete configuration
 */
export function resolveModel(
  role: ModelRole,
  overrides?: Partial<ResolvedModel>,
  username?: string
): ResolvedModel {
  // Input validation
  if (!role || typeof role !== 'string') {
    throw new Error(`Invalid role parameter: ${role}`);
  }
  if (username !== undefined && typeof username !== 'string') {
    throw new Error(`Invalid username parameter: ${username}`);
  }

  const registry = loadModelRegistry(false, username);

  // Get the default model ID for this role
  const defaultModelId = registry.defaults[role];
  if (!defaultModelId) {
    throw new Error(`No default model configured for role: ${role}`);
  }

  // Look up the model definition
  const modelDef = resolveModelDefinition(defaultModelId, registry.models[defaultModelId], username);
  if (!modelDef) {
    throw new Error(`Model definition not found for ID: ${defaultModelId}`);
  }

  // Preserve the saved deployment; only explicit dynamic slots follow backend settings.
  return buildResolvedModel(defaultModelId, modelDef, overrides);
}

/**
 * Resolve a model by ID instead of role
 */
export function resolveModelById(modelId: string, username?: string): ResolvedModel {
  // Input validation
  if (!modelId || typeof modelId !== 'string') {
    throw new Error(`Invalid modelId parameter: ${modelId}`);
  }
  if (username !== undefined && typeof username !== 'string') {
    throw new Error(`Invalid username parameter: ${username}`);
  }

  const registry = loadModelRegistry(false, username);

  const modelDef = resolveModelDefinition(modelId, registry.models[modelId], username);
  if (!modelDef) {
    throw new Error(`Model definition not found for ID: ${modelId}`);
  }

  // Preserve the saved deployment; only explicit dynamic slots follow backend settings.
  return buildResolvedModel(modelId, modelDef);
}

/**
 * Resolve model based on cognitive mode
 */
export function resolveModelForCognitiveMode(
  cognitiveMode: string,
  role: ModelRole,
  username?: string
): ResolvedModel {
  // Input validation
  if (!cognitiveMode || typeof cognitiveMode !== 'string') {
    throw new Error(`Invalid cognitiveMode parameter: ${cognitiveMode}`);
  }
  if (!role || typeof role !== 'string') {
    throw new Error(`Invalid role parameter: ${role}`);
  }
  if (username !== undefined && typeof username !== 'string') {
    throw new Error(`Invalid username parameter: ${username}`);
  }

  const registry = loadModelRegistry(false, username);

  // Check if there's a cognitive mode mapping
  if (registry.cognitiveModeMappings && registry.cognitiveModeMappings[cognitiveMode]) {
    const mapping = registry.cognitiveModeMappings[cognitiveMode];
    const modelId = mapping[role];

    // If null, this role is disabled for this cognitive mode
    if (modelId === null) {
      throw new Error(`Role ${role} is disabled in cognitive mode: ${cognitiveMode}`);
    }

    // If specific model ID provided, use it
    if (modelId && typeof modelId === 'string') return resolveModelById(modelId, username);

    // Cognitive-mode mappings override defaults. Roles omitted from the mode
    // continue through their normal default assignment.
    return resolveModel(role, undefined, username);
  } else {
    return resolveModel(role, undefined, username);
  }
}

/**
 * Validate a model registry object or a user's persisted profile registry for correctness.
 */
export function validateRegistry(
  usernameOrRegistry?: string | ModelRegistry,
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];

  try {
    const registry = typeof usernameOrRegistry === 'object' && usernameOrRegistry !== null
      ? parseModelRegistry(usernameOrRegistry)
      : loadModelRegistry(true, usernameOrRegistry);

    const hasModelRef = (modelId: string): boolean =>
      Boolean(registry.models[modelId]) || isBigBrotherModelId(modelId);

    // Check that all default roles point to existing models (or built-in Big Brother slots)
    for (const [role, modelId] of Object.entries(registry.defaults)) {
      if (typeof modelId !== 'string' || !hasModelRef(modelId)) {
        errors.push(`Default role '${role}' references non-existent model: ${String(modelId)}`);
      }
    }

    // Check that all role hierarchy references exist
    if (registry.roleHierarchy) {
      for (const [role, modelIds] of Object.entries(registry.roleHierarchy)) {
        if (!Array.isArray(modelIds)) {
          errors.push(`Role hierarchy '${role}' must be an array of model IDs`);
          continue;
        }
        for (const modelId of modelIds) {
          if (!hasModelRef(modelId)) {
            errors.push(`Role hierarchy '${role}' references non-existent model: ${modelId}`);
          }
        }
      }
    }

    // Check that all cognitive mode mappings are valid
    if (registry.cognitiveModeMappings) {
      for (const [mode, mapping] of Object.entries(registry.cognitiveModeMappings)) {
        for (const [role, modelId] of Object.entries(mapping)) {
          if (role === 'description') continue; // Skip description field
          if (modelId !== null && typeof modelId === 'string' && !hasModelRef(modelId)) {
            errors.push(`Cognitive mode '${mode}' role '${role}' references non-existent model: ${modelId}`);
          }
        }
      }
    }

    // Check that all models have required fields and valid providers
    for (const [modelId, def] of Object.entries(registry.models)) {
      if (!def.provider) {
        errors.push(`Model '${modelId}' missing required field: provider`);
      } else if (!(VALID_MODEL_PROVIDERS as readonly string[]).includes(def.provider)) {
        errors.push(`Model '${modelId}' uses unsupported provider: ${def.provider}`);
      }
      if (!def.model && def.provider !== 'big-brother') {
        errors.push(`Model '${modelId}' missing required field: model`);
      }
      if (!Array.isArray(def.roles)) {
        errors.push(`Model '${modelId}' missing roles array`);
      }
    }
  } catch (error) {
    errors.push(`Failed to load registry: ${(error as Error).message}`);
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

/** Effective Status-widget assignments only; inventory and legacy fallback entries are not startup requests. */
export function resolveAssignedModels(username: string, cognitiveMode?: string, roles: readonly ModelRole[] = MODEL_ROLES): ResolvedModel[] {
  const registry = loadModelRegistry(false, username);
  const mapping = cognitiveMode ? registry.cognitiveModeMappings?.[cognitiveMode] : undefined;
  return roles.filter(role => mapping?.[role] !== null && Boolean(mapping?.[role] || registry.defaults[role])).map(role => cognitiveMode
    ? resolveModelForCognitiveMode(cognitiveMode, role, username)
    : resolveModel(role, undefined, username));
}

const DELEGATION_CANDIDATE_ROLES: readonly ModelRole[] = [
  'coder',
  'planner',
  'orchestrator',
  'persona',
  'autonomy',
  'curator',
];

function toResolvedBigBrotherModel(def: ModelDefinition): ResolvedModel {
  return {
    id: BIG_BROTHER_MODEL_ID,
    provider: def.provider,
    model: def.model,
    adapters: [...def.adapters],
    ...(def.baseModel ? { baseModel: def.baseModel } : {}),
    roles: [...def.roles],
    capabilities: [...(def.capabilities ?? ['text'])],
    options: { ...def.options },
    metadata: { ...(def.metadata ?? {}) },
  };
}

/**
 * Resolves the active Big Brother CLI model for delegated tool/research/operator
 * execution from the profile's backend model selector (`models.json` role
 * assignments, falling back to `operator.json` `bigBrotherMode.enabled`).
 * Returns `null` when the profile is configured for Local / non-Big-Brother
 * inference so background workflows never invoke external CLI terminals unprompted.
 */
export function resolveBigBrotherDelegationModel(
  username?: string,
  cognitiveMode?: string,
): ResolvedModel | null {
  const owner = (username ?? getUserContext()?.username ?? '').trim();
  if (!owner || owner === 'anonymous' || owner === 'guest') return null;

  try {
    loadModelRegistry(false, owner);
    for (const role of DELEGATION_CANDIDATE_ROLES) {
      try {
        const resolved = cognitiveMode
          ? resolveModelForCognitiveMode(cognitiveMode, role, owner)
          : resolveModel(role, undefined, owner);
        if (resolved.provider === 'big-brother') {
          return resolved;
        }
      } catch {
        // Role disabled or unassigned in this mode; check remaining candidate roles.
      }
    }
    const bbConfig = readBigBrotherModeConfig(owner);
    if (bbConfig?.enabled === true) {
      return toResolvedBigBrotherModel(configuredBigBrotherModel(owner));
    }
    return null;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (!msg.includes('models.json not found')) {
      return null;
    }
    const bbConfig = readBigBrotherModeConfig(owner);
    if (bbConfig !== undefined && bbConfig.enabled !== true) {
      return null;
    }
    return toResolvedBigBrotherModel(configuredBigBrotherModel(owner));
  }
}
