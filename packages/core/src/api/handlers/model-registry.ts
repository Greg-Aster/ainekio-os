/**
 * Model Registry API Handlers
 *
 * Manages user's model registry for role assignments.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 *
 * CRITICAL: User's models.json is the ONLY source of truth.
 * System etc/models.json is ONLY used for one-time initialization of new users.
 * NEVER fall back to system config for existing users.
 */

import { startAssignedModelServices } from '../../llm-backend.js';
import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';
import { assertTrainingModelApproved } from '../../adapters.js';
import { syncPersonaPromptInjectionOnRoleChange } from '../../persona-lora-lifecycle.js';
import { resolveCredentials } from '../../llm-config.js';
import {
  systemPaths,
  audit,
  loadBackendConfig,
  storageClient,
  getBackendStatus,
  detectAvailableBackends,
  ollama,
} from '../../index.js';
import {
  isModelRole,
  BIG_BROTHER_MODEL_IDS,
  bigBrotherModelDefinition,
  isBigBrotherModelId,
  resolveModel,
  resolveModelForCognitiveMode,
  invalidateModelCache,
  migrateModelRegistry,
  parseModelRegistry,
  type ModelRegistry,
  type ModelDefinition,
  type ResolvedModel,
} from '../../model-resolver.js';
import {
  validateRemoteServerUrl,
  assertResolvedRemoteHostSafe,
  RemoteHostNotAllowedError,
} from '../../network-url-guard.js';
import type { CognitiveModeId } from '../../cognitive-mode.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { getLlamaCppAdapters } from '../../providers/llama-cpp.js';
import { compareEnvironmentSpecialistReports,
  type EnvironmentSpecialistEvaluationReport } from '../../environment-training-promotion.js';
import { loadGraphForMode } from '../../graph-streaming.js';
import type { SvelteFlowGraph } from '../../cognitive-graph-schema.js';
import { getNodeSchema } from '../../nodes/index.js';
import { loadRobotOperatorConfig } from '../../robot-operator.js';

/** Project configured nodes through the same resolver used by model calls. */
export interface WorkflowModelBinding {
  nodeId: string; label: string; role: string; modelId: string; selection: string;
  resolvedModelId?: string; model?: string; provider?: string; error?: string;
}
export function projectWorkflowModels(
  graph: SvelteFlowGraph,
  resolve: (role: string) => { id: string; model: string; provider: string },
) {
  return graph.nodes.flatMap<WorkflowModelBinding>(node => {
    const schema = getNodeSchema(node.data.nodeType);
    if (!schema?.propertySchemas?.role || !isModelRole(schema.properties?.role)) return [];
    const properties = { ...schema.properties, ...node.data.properties };
    const role = String(properties.role || (node.data.nodeType === 'orchestrator_llm' ? 'orchestrator' : 'persona'));
    const connectedRole = graph.edges.some(edge => edge.target === node.id && edge.targetHandle === 'role');
    const binding = { nodeId: node.id, label: node.data.label || schema.name, role, modelId: '',
      selection: connectedRole ? 'runtime-role' : 'role' };
    if (connectedRole) return [{ ...binding, model: 'Selected at runtime' }];
    try {
      const resolved = resolve(role);
      return [{ ...binding, modelId: resolved.id, resolvedModelId: resolved.id, model: resolved.model, provider: resolved.provider }];
    } catch (error) {
      return [{ ...binding, error: (error as Error).message }];
    }
  });
}

async function workflowModelBindings(mode: CognitiveModeId, username: string) {
  const config = mode === 'environment' ? loadRobotOperatorConfig() : null;
  const keys = new Set([mode, ...(config ? Object.entries(config)
    .filter(([key]) => key.endsWith('Graph')).map(([, value]) => String(value)) : [])]);
  return Promise.all([...keys].map(async key => {
    try {
      const { graph } = await loadGraphForMode(key);
      const models = projectWorkflowModels(graph, role => {
        if (!isModelRole(role)) throw new Error(`Unknown model role: ${role}`);
        return resolveModelForCognitiveMode(mode, role, username);
      });
      return { key, name: graph.name, models };
    } catch (error) {
      return { key, name: key, models: [], error: (error as Error).message };
    }
  }));
}

function llamaAdapterModelId(model: string, endpoint: string, adapterPath: string): string {
  return `llama-cpp-lora.${createHash('sha256').update(JSON.stringify([model, endpoint, adapterPath])).digest('hex').slice(0, 16)}`;
}

export const isRetiredDevelopmentModelId = (modelId: string): boolean => (
  modelId.startsWith('environment-classifier.')
  || modelId.startsWith('ollama.environment-classifier')
  || modelId === 'ollama.environment-action-selector-0.8b:v1'
);

const CONFIGURABLE_COGNITIVE_MODES = new Set<CognitiveModeId>([
  'dual',
  'agent',
  'emulation',
  'environment',
]);

export function isConfigurableCognitiveMode(value: unknown): value is CognitiveModeId {
  return typeof value === 'string'
    && CONFIGURABLE_COGNITIVE_MODES.has(value as CognitiveModeId);
}

export interface AvailableRegistryModel {
  id: string
  aliases?: string[]
  provider: string
  model: string
  roles: string[]
  capabilities: string[]
  description: string
  adapters: string[]
  baseModel: string | null
  metadata: Record<string, unknown>
  options: Record<string, unknown>
  source: 'user-registry' | 'runtime-discovery'
}

/**
 * Collapse registry aliases to one inventory record per provider/model pair.
 * Role-specific IDs remain valid in the profile, but they are not distinct
 * installed models and must not multiply the production inventory.
 */
export function collapseModelInventory(models: AvailableRegistryModel[]): AvailableRegistryModel[] {
  const inventory = new Map<string, AvailableRegistryModel>()

  for (const model of models) {
    const key = JSON.stringify([
      model.provider,
      model.model,
      model.adapters || [],
      model.options?.endpoint || null,
      model.options?.lora ?? null,
      model.provider === 'big-brother' ? model.id : null,
    ])
    const existing = inventory.get(key)
    if (!existing) {
      inventory.set(key, {
        ...model,
        aliases: Array.from(new Set([...(model.aliases || []), model.id])),
        roles: [...model.roles],
        capabilities: [...model.capabilities],
        adapters: [...model.adapters],
        metadata: { ...model.metadata },
        options: { ...model.options },
      })
      continue
    }

    const previousId = existing.id
    existing.aliases = Array.from(new Set([
      ...(existing.aliases || []),
      previousId,
      ...(model.aliases || []),
      model.id,
    ]))
    existing.roles = Array.from(new Set([...existing.roles, ...model.roles]))
    existing.capabilities = Array.from(new Set([...existing.capabilities, ...model.capabilities]))
    existing.adapters = Array.from(new Set([...existing.adapters, ...model.adapters]))
    if (!existing.description && model.description) existing.description = model.description
    if (!existing.baseModel && model.baseModel) existing.baseModel = model.baseModel

    if (existing.source !== 'user-registry' && model.source === 'user-registry') {
      existing.source = 'user-registry'
      existing.id = model.id
    } else if (
      model.id === `${model.provider}.${model.model}`
      && (existing.source !== 'user-registry' || model.source === 'user-registry')
    ) {
      // Prefer the provider-native ID over legacy role aliases such as
      // default.orchestrator only when both entries share the same persistence
      // tier; never replace a persisted user-registry key with an unpersisted runtime ID.
      existing.id = model.id
    }
  }

  return Array.from(inventory.values())
}

class ProfileStorageLockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProfileStorageLockedError';
  }
}

class ProfileStorageReadOnlyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProfileStorageReadOnlyError';
  }
}

class ModelRegistryReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ModelRegistryReadError';
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isProfileLockedMessage(message?: string): boolean {
  return Boolean(message && /profile is locked|please unlock/i.test(message));
}

function isProfileReadOnlyMessage(message?: string): boolean {
  return Boolean(message && /read-only fallback mode|write blocked/i.test(message));
}

function modelsStorageRequest(username: string) {
  return {
    username,
    category: 'config' as const,
    subcategory: 'etc',
    relativePath: 'models.json',
  };
}

function mapRegistryError(error: unknown, fallbackMessage: string): UnifiedResponse {
  if (error instanceof ProfileStorageLockedError) {
    return { status: 423, error: 'Profile is locked. Please unlock with your encryption password.' };
  }
  if (error instanceof ProfileStorageReadOnlyError) {
    return { status: 403, error: 'Write blocked: profile is in read-only fallback mode' };
  }
  if (error instanceof ModelRegistryReadError) {
    return { status: 500, error: error.message };
  }
  return { status: 500, error: fallbackMessage };
}

function sanitizeAdapterLabel(value: string): string {
  if (value.includes('/') || value.includes('\\')) {
    return path.basename(value);
  }
  return value;
}

function sanitizeMetadataForResponse(metadata: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!isPlainObject(metadata)) return {};
  const cleaned: Record<string, unknown> = { ...metadata };
  delete cleaned.artifactPath;
  delete cleaned.evaluationReport;
  delete cleaned.baseArtifact;
  delete cleaned.trainingProvenance;
  if (isPlainObject(cleaned.promotionDecision)) {
    const decision = { ...cleaned.promotionDecision };
    delete decision.currentReport;
    cleaned.promotionDecision = decision;
  }
  return cleaned;
}

function sanitizeOptionsForResponse(options: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!isPlainObject(options)) return {};
  const cleaned: Record<string, unknown> = { ...options };
  if (Array.isArray(cleaned.lora)) {
    cleaned.lora = cleaned.lora.map(entry => {
      if (isPlainObject(entry) && typeof entry.path === 'string') {
        return { ...entry, path: sanitizeAdapterLabel(entry.path) };
      }
      return entry;
    });
  }
  return cleaned;
}

function sanitizeAvailableModelForResponse(model: AvailableRegistryModel): AvailableRegistryModel {
  return {
    ...model,
    adapters: (model.adapters || []).map(sanitizeAdapterLabel),
    metadata: sanitizeMetadataForResponse(model.metadata),
    options: sanitizeOptionsForResponse(model.options),
  };
}

function sanitizeResolvedModelForResponse(resolved: ResolvedModel): ResolvedModel {
  return {
    ...resolved,
    adapters: (resolved.adapters || []).map(sanitizeAdapterLabel),
    metadata: sanitizeMetadataForResponse(resolved.metadata),
    options: sanitizeOptionsForResponse(resolved.options),
  };
}

function sanitizeModelDefinitionForResponse(def: ModelDefinition): ModelDefinition {
  return {
    ...def,
    adapters: (def.adapters || []).map(sanitizeAdapterLabel),
    ...(def.metadata ? { metadata: sanitizeMetadataForResponse(def.metadata) } : {}),
    options: sanitizeOptionsForResponse(def.options),
  };
}

function sanitizeRoleResolutionError(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (
    /^Role .+ is disabled in cognitive mode:/i.test(message)
    || /^No default model configured for role:/i.test(message)
    || /^Model definition not found for ID:/i.test(message)
  ) {
    return message;
  }
  return 'Failed to resolve model for role';
}

function buildInitialUserRegistry(): ModelRegistry {
  const systemPath = path.join(systemPaths.etc, 'models.json');
  let userRegistry: ModelRegistry = {
    version: '1.0.0',
    description: 'User model registry',
    globalSettings: {},
    defaults: {},
    models: {},
    roleHierarchy: {},
    cognitiveModeMappings: {},
    providers: {}
  };

  if (fs.existsSync(systemPath)) {
    try {
      const systemRegistry = parseModelRegistry(JSON.parse(fs.readFileSync(systemPath, 'utf-8')));

      userRegistry = {
        version: systemRegistry.version || '1.0.0',
        description: systemRegistry.description,
        globalSettings: { ...(systemRegistry.globalSettings || {}) },
        defaults: { ...(systemRegistry.defaults || {}) },
        models: { ...(systemRegistry.models || {}) },
        roleHierarchy: { ...(systemRegistry.roleHierarchy || {}) },
        cognitiveModeMappings: { ...(systemRegistry.cognitiveModeMappings || {}) },
        providers: { ...(systemRegistry.providers || {}) }
      };
    } catch (err) {
      throw new ModelRegistryReadError('Cannot initialize model registry: ' + (err as Error).message);
    }
  }

  return migrateModelRegistry(userRegistry).registry;
}

/**
 * Read model registry from user's profile through storageClient (AES-256 & fallback aware).
 * Initializes from system defaults ONE TIME if missing.
 */
function readModelRegistry(username: string): ModelRegistry {
  const readResult = storageClient.readSync({
    ...modelsStorageRequest(username),
    encoding: 'utf8',
  });

  if (!readResult.success) {
    if (isProfileLockedMessage(readResult.error)) {
      throw new ProfileStorageLockedError(readResult.error || 'Profile is locked. Please unlock with your encryption password.');
    }
    if (readResult.error?.startsWith('File not found:')) {
      const initialized = buildInitialUserRegistry();
      writeModelRegistry(username, initialized);
      return initialized;
    }
    throw new ModelRegistryReadError('Cannot read the profile model registry; existing assignments were preserved');
  }

  let parsed: ModelRegistry;
  try {
    parsed = parseModelRegistry(JSON.parse(String(readResult.data)));
  } catch {
    throw new ModelRegistryReadError('Cannot read the profile model registry; existing assignments were preserved');
  }

  const migration = migrateModelRegistry(parsed);
  if (migration.changed) {
    writeModelRegistry(username, migration.registry);
  }
  return migration.registry;
}

/**
 * Write model registry to user's profile through storageClient (AES-256 & fallback aware).
 */
function writeModelRegistry(username: string, registry: ModelRegistry): void {
  const result = storageClient.writeSync({
    ...modelsStorageRequest(username),
    data: `${JSON.stringify(registry, null, 2)}\n`,
    encoding: 'utf8',
  });
  if (!result.success) {
    if (isProfileLockedMessage(result.error)) {
      throw new ProfileStorageLockedError(result.error || 'Profile is locked. Please unlock with your encryption password.');
    }
    if (isProfileReadOnlyMessage(result.error)) {
      throw new ProfileStorageReadOnlyError(result.error || 'Write blocked: profile is in read-only fallback mode');
    }
    throw new Error(result.error || 'Failed to write profile model registry');
  }
  // Invalidate model cache to force reload
  invalidateModelCache();
}

async function validateLlamaCppEndpoint(rawEndpoint: unknown): Promise<{ ok: true; endpoint: string } | { ok: false; error: string }> {
  const validated = validateRemoteServerUrl(rawEndpoint, { label: 'options.endpoint' });
  if (!validated.ok) {
    return { ok: false, error: validated.error };
  }
  try {
    const safeUrl = await assertResolvedRemoteHostSafe(validated.origin, undefined, { label: 'options.endpoint' });
    return { ok: true, endpoint: safeUrl };
  } catch (error) {
    if (error instanceof RemoteHostNotAllowedError) {
      return { ok: false, error: error.message };
    }
    return { ok: false, error: 'options.endpoint host could not be resolved' };
  }
}

function resolvePersistedModelIds(registry: ModelRegistry, modelId: string): string[] {
  if (registry.models?.[modelId]) {
    return [modelId];
  }
  const dotIndex = modelId.indexOf('.');
  if (dotIndex <= 0) return [];
  const provider = modelId.slice(0, dotIndex);
  const modelName = modelId.slice(dotIndex + 1);
  if (!modelName) return [];

  return Object.entries(registry.models || {})
    .filter(([, def]) => (
      def.provider === provider
      && def.model === modelName
      && (!def.adapters || def.adapters.length === 0)
      && (!Array.isArray(def.options?.lora) || def.options.lora.length === 0)
    ))
    .map(([id]) => id);
}

/** Commit an evaluated Environment LoRA through the profile's existing role owner. */
export async function promoteEnvironmentSpecialist(input: {
  username: string;
  specialist: 'intent' | 'task';
  previousModelId: string;
  artifactPath: string;
  run: string;
  currentReport: string;
  evaluationReport: string;
  ownerApproval?: { reason: string };
}): Promise<string> {
  const currentEvidence = JSON.parse(fs.readFileSync(input.currentReport, 'utf8')) as EnvironmentSpecialistEvaluationReport;
  const candidateEvidence = JSON.parse(fs.readFileSync(input.evaluationReport, 'utf8')) as EnvironmentSpecialistEvaluationReport;
  const comparison = compareEnvironmentSpecialistReports(currentEvidence, candidateEvidence);
  const ownerApproval = input.ownerApproval?.reason.trim()
    ? { reason: input.ownerApproval.reason.trim() } : undefined;
  if (candidateEvidence.specialist !== input.specialist
    || (!comparison.promote && !ownerApproval)) {
    throw new Error('Environment candidate does not beat the current adapter under the approved comparison rule');
  }
  const role = input.specialist === 'intent' ? 'orchestrator' : 'environmentActionSelector';
  const registry = readModelRegistry(input.username);
  const assigned = registry.cognitiveModeMappings?.environment?.[role];
  if (assigned !== input.previousModelId) throw new Error('Environment model role changed during training');
  const previous = registry.models[input.previousModelId];
  if (!previous || previous.provider !== 'llama-cpp' || typeof previous.options.endpoint !== 'string') {
    throw new Error('Active Environment specialist is not a configured llama.cpp model');
  }
  const loaded = await getLlamaCppAdapters({ ...loadBackendConfig().llamaCpp,
    endpoint: previous.options.endpoint, model: previous.model });
  if (!loaded.some(adapter => adapter.path === input.artifactPath)) {
    throw new Error('New Environment LoRA is not loaded by the selected llama.cpp service');
  }
  const metadata = { ...previous.metadata };
  // Registration annotations describe the previous artifact, not its successor.
  delete metadata.trainingProvenance;
  delete metadata.qualificationStatus;
  const modelId = llamaAdapterModelId(previous.model, previous.options.endpoint, input.artifactPath);
  registry.models[modelId] = {
    ...previous,
    adapters: [input.artifactPath],
    roles: [role],
    description: `Environment ${input.specialist} specialist from ${input.run}`,
    options: { ...previous.options, lora: [{ path: input.artifactPath, scale: 1 }] },
    metadata: { ...metadata, specialist: input.specialist, run: input.run,
      artifactPath: input.artifactPath, evaluationReport: input.evaluationReport,
      artifactSha256: createHash('sha256').update(fs.readFileSync(input.artifactPath)).digest('hex'),
      promotionDecision: { comparison, currentReport: input.currentReport, ownerApproval: ownerApproval ?? null },
      activatedAt: new Date().toISOString() },
  };
  registry.cognitiveModeMappings ??= {};
  registry.cognitiveModeMappings.environment ??= {};
  registry.cognitiveModeMappings.environment[role] = modelId;
  writeModelRegistry(input.username, registry);
  return modelId;
}

function normalizeProviderCapabilities(value: unknown): Array<'text' | 'image'> {
  if (!Array.isArray(value)) return []
  const capabilities = new Set<'text' | 'image'>()
  for (const capability of value) {
    const normalized = String(capability).toLowerCase()
    if (normalized === 'completion' || normalized === 'text') capabilities.add('text')
    if (normalized === 'vision' || normalized === 'image') capabilities.add('image')
  }
  return [...capabilities]
}

function readAdapterLineageStatusByModelId(username: string): Map<string, { rolledBack: boolean; rolledBackAt?: string; lineageActive: boolean }> {
  const statusById = new Map<string, { rolledBack: boolean; rolledBackAt?: string; lineageActive: boolean }>();
  const read = storageClient.readSync({ username, category: 'state', subcategory: 'training', relativePath: 'adapter-lineage.json', encoding: 'utf8' });
  if (!read.success || typeof read.data !== 'string' || !read.data.trim()) return statusById;
  try {
    const parsed = JSON.parse(read.data) as { entries?: Record<string, Array<{ modelId?: unknown; parentModelId?: unknown; rolledBackAt?: unknown }>> };
    for (const list of Object.values(parsed?.entries ?? {})) {
      if (!Array.isArray(list)) continue;
      const activeTip = [...list].reverse().find(item => typeof item?.modelId === 'string' && !(typeof item.rolledBackAt === 'string' && item.rolledBackAt.trim()));
      for (const item of list) {
        if (typeof item?.parentModelId === 'string' && item.parentModelId.startsWith('llama-cpp-lora.') && !statusById.has(item.parentModelId)) {
          statusById.set(item.parentModelId, { rolledBack: !activeTip, lineageActive: false });
        }
        if (typeof item?.modelId !== 'string' || !item.modelId.trim()) continue;
        const rolledBackAt = typeof item.rolledBackAt === 'string' && item.rolledBackAt.trim() ? item.rolledBackAt.trim() : undefined;
        statusById.set(item.modelId.trim(), { rolledBack: Boolean(rolledBackAt), ...(rolledBackAt ? { rolledBackAt } : {}), lineageActive: activeTip === item });
      }
    }
  } catch { /* ignore malformed optional lineage state */ }
  return statusById;
}

/**
 * GET /api/model-registry - Get model registry (owner or standard)
 */
export async function handleGetModelRegistry(req: UnifiedRequest): Promise<UnifiedResponse> {
  const user = req?.user;
  const query = req?.query;

  try {
    if (!user?.isAuthenticated) {
      return { status: 401, error: 'Authentication required' };
    }
    if (user.role === 'guest') {
      return { status: 403, error: 'Guest sessions cannot access model registry' };
    }

    // CRITICAL: Read ONLY from user's registry (initialized from system on first access)
    // DO NOT fall back to system registry here
    const registry = readModelRegistry(user.username);

    // Get ACTUAL backend status (checks if servers are running)
    const backendStatus = await getBackendStatus();

    // Process user registry models - this is the ONLY source of truth
    const lineageByModelId = readAdapterLineageStatusByModelId(user.username);
    let availableModels = collapseModelInventory(
      Object.entries(registry.models || {})
        .filter(([id]) => !isRetiredDevelopmentModelId(id))
        .map(([id, stored]) => {
          const config = isBigBrotherModelId(id) || stored.provider === 'big-brother'
            ? { ...bigBrotherModelDefinition(id, user.username), roles: stored.roles }
            : stored;
          const lineage = lineageByModelId.get(id);
          return {
            id,
            provider: config.provider,
            model: config.model,
            roles: Array.from(new Set<string>(config.roles || [])),
            capabilities: Array.from(new Set<string>(config.capabilities || [])),
            description: config.description || '',
            adapters: config.adapters || [],
            baseModel: config.baseModel || null,
            metadata: { ...(config.metadata || {}), ...(lineage || {}) },
            options: config.options || {},
            source: 'user-registry' as const
          };
        })
    )


    // Extract base role assignments (defaults)
    const defaults = registry.defaults || {};
    const cognitiveModeMappings = registry.cognitiveModeMappings || {};

    // Get current cognitive mode from query param
    const currentModeValue = query?.cognitiveMode;
    if (currentModeValue !== undefined && !isConfigurableCognitiveMode(currentModeValue)) {
      return { status: 400, error: `Unsupported cognitive mode: ${String(currentModeValue)}` };
    }
    const currentMode = currentModeValue;

    // Compute EFFECTIVE role assignments:
    // Start with defaults, then overlay cognitive mode specific mappings
    // This ensures the UI shows what will ACTUALLY be used
    let roleAssignments = { ...defaults };
    if (currentMode && cognitiveModeMappings[currentMode]) {
      roleAssignments = { ...defaults, ...cognitiveModeMappings[currentMode] };
    }
    const globalSettings = registry.globalSettings || {};

    // Use RESOLVED backend (what's actually running), not just configured
    const activeBackend = backendStatus.backend;
    const resolvedBackend = backendStatus.resolvedBackend;
    const availableBackends = await detectAvailableBackends();
    const isOllamaRunning = availableBackends.ollama.running;

    // Runtime discovery feeds the existing registry UI; it does not become a
    // second configuration source. A discovered model is persisted only when
    // the user assigns or edits it through this handler.
    let installedOllamaModels: AvailableRegistryModel[] = []
    if (isOllamaRunning) {
      try {
        const installed = await ollama.listModels()
        const productionModels = installed.filter(installedModel => (
          !isRetiredDevelopmentModelId(`ollama.${installedModel.name}`)
        ))
        const discovered = await Promise.all(productionModels.map(async installedModel => {
          const details = await ollama.showModel(installedModel.name).catch(() => ({})) as { capabilities?: string[] }
          return {
            id: `ollama.${installedModel.name}`,
            provider: 'ollama',
            model: installedModel.name,
            roles: [] as string[],
            capabilities: normalizeProviderCapabilities(details.capabilities),
            description: `Installed Ollama model ${installedModel.name}`,
            adapters: [] as string[],
            baseModel: null,
            metadata: { source: 'ollama-runtime-discovery' },
            options: {},
            source: 'runtime-discovery' as const,
          }
        }))

        availableModels = collapseModelInventory([...availableModels, ...discovered])

        const installedNames = new Set(discovered.map(model => model.model))
        installedOllamaModels = collapseModelInventory([
          ...availableModels.filter(model => model.provider === 'ollama' && installedNames.has(model.model)),
          ...discovered,
        ])
      } catch (error) {
        console.warn('[model-registry] Failed to discover Ollama models:', error)
      }
    }

    // Active externally managed llama.cpp deployment.
    let localModel: {
      id: string;
      name: string;
      provider: 'ollama' | 'llama-cpp';
      locked: boolean;
    } | null = null;

    // Registered llama.cpp deployments remain selectable independently of server state.
    const cloudProviderSet = new Set(['runpod_serverless', 'openai', 'openrouter', 'claude', 'gemini', 'remote-server']);
    const bigBrotherProviders = new Set(['big-brother']);
    const resolvedGemini = resolveCredentials(user.username, 'gemini');
    const hasGeminiApiKey = Boolean(
      (resolvedGemini?.provider === 'gemini' && Boolean(resolvedGemini.apiKey))
      || process.env.GOOGLE_API_KEY
      || process.env.GEMINI_API_KEY
    );
    if (hasGeminiApiKey) {
      for (const geminiModel of [
        { id: 'gemini.gemini-3.5-flash-lite', model: 'gemini-3.5-flash-lite', description: 'Gemini 3.5 Flash-Lite (Direct Free-Tier API, fast text + inline vision)' },
        { id: 'gemini.gemini-3.5-flash', model: 'gemini-3.5-flash', description: 'Gemini 3.5 Flash (Direct Free-Tier API, text + inline vision)' },
      ]) {
        if (!availableModels.some(entry => entry.id === geminiModel.id)) {
          availableModels.push({
            id: geminiModel.id,
            provider: 'gemini',
            model: geminiModel.model,
            roles: [],
            capabilities: ['text', 'image'],
            adapters: [],
            baseModel: null,
            description: geminiModel.description,
            options: {},
            metadata: { source: 'gemini-api-discovery' },
            source: 'runtime-discovery',
          });
        }
      }
    }
    for (const bbId of BIG_BROTHER_MODEL_IDS) {
      if (!availableModels.some(model => model.id === bbId)) {
        const cli = bigBrotherModelDefinition(bbId, user.username);
        availableModels.push({
          ...cli,
          id: bbId,
          capabilities: cli.capabilities ?? [],
          baseModel: cli.baseModel ?? null,
          metadata: cli.metadata ?? {},
          source: 'runtime-discovery',
        });
      }
    }

    const llamaConfig = loadBackendConfig().llamaCpp;
    if (llamaConfig.model) availableModels.push({
      id: `llama-cpp.${llamaConfig.model}`, provider: 'llama-cpp', model: llamaConfig.model,
      roles: [], capabilities: llamaConfig.capabilities, adapters: [], baseModel: null,
      description: 'Configured llama.cpp model', options: { ...llamaConfig, lora: [] },
      metadata: {}, source: 'runtime-discovery',
    });
    // Registered adapters remain visible while their model is unloaded. Inventory
    // reads must not call /lora-adapters: that endpoint can wake the model.

    availableModels = collapseModelInventory(availableModels);
    const sanitizedAvailableModels = availableModels.map(sanitizeAvailableModelForResponse);
    const sanitizedInstalledOllama = installedOllamaModels.map(sanitizeAvailableModelForResponse);
    const llamaModels = sanitizedAvailableModels.filter(model => model.provider === 'llama-cpp');
    if (resolvedBackend === 'llama-cpp' && llamaModels.length) {
      localModel = { id: `llama-cpp.${llamaConfig.model}`, name: backendStatus.model!, provider: 'llama-cpp', locked: true };
    }

    const bigBrotherOrder = new Map<string, number>(BIG_BROTHER_MODEL_IDS.map((id, idx) => [id, idx]));
    const modelCategories = {
      local: [...llamaModels, ...(activeBackend !== 'llama-cpp' && isOllamaRunning ? sanitizedInstalledOllama : [])],
      remote: sanitizedAvailableModels.filter(m => cloudProviderSet.has(m.provider)),
      bigBrother: sanitizedAvailableModels
        .filter(m => bigBrotherProviders.has(m.provider))
        .sort((a, b) => (bigBrotherOrder.get(a.id) ?? 99) - (bigBrotherOrder.get(b.id) ?? 99)),
    };

    await audit({
      category: 'action',
      level: 'info',
      action: 'model_registry_view',
      actor: user.username,
      details: {
        userId: user.id ?? user.userId,
        activeBackend
      }
    });

    return successResponse({
      success: true,
      availableModels: sanitizedAvailableModels,
      defaults,
      roleAssignments,
      resolvedRoles: Object.fromEntries(Object.keys(roleAssignments).filter(isModelRole).map(role => {
        try {
          const resolved = currentMode
            ? resolveModelForCognitiveMode(currentMode, role, user.username)
            : resolveModel(role, undefined, user.username);
          return [role, sanitizeResolvedModelForResponse(resolved)];
        } catch (error) {
          return [role, { error: sanitizeRoleResolutionError(error) }];
        }
      })),
      workflowModels: currentMode ? await workflowModelBindings(currentMode, user.username) : [],
      cognitiveModeMappings,
      globalSettings,
      version: registry.version || '1.0.0',
      activeBackend,
      resolvedBackend,
      localModel,
      modelCategories
    });
  } catch (error) {
    console.error('[model-registry] GET error:', error);
    return mapRegistryError(error, 'Failed to load model registry');
  }
}

/**
 * POST /api/model-registry - Assign model to role (owner or standard)
 */
export async function handleAssignModelRole(req: UnifiedRequest): Promise<UnifiedResponse> {
  const user = req?.user;
  const body = req?.body;

  try {
    if (!user?.isAuthenticated) {
      return { status: 401, error: 'Authentication required' };
    }
    if (user.role === 'guest') {
      return { status: 403, error: 'Guest sessions cannot modify model registry' };
    }
    if (!isPlainObject(body)) {
      return { status: 400, error: 'Request body must be a JSON object' };
    }

    const { role, modelId, cognitiveMode } = body;

    if (!role || !modelId) {
      return { status: 400, error: 'role and modelId are required' };
    }
    if (role === 'environmentRouter') {
      return {
        status: 400,
        error: 'environmentRouter is retired; assign the environmentActionSelector role instead',
      };
    }
    if (!isModelRole(role)) {
      return { status: 400, error: `Unsupported model role: ${String(role)}` };
    }
    if (typeof modelId !== 'string' || !modelId.trim()) {
      return { status: 400, error: 'modelId must be a non-empty string' };
    }
    if (cognitiveMode !== undefined && !isConfigurableCognitiveMode(cognitiveMode)) {
      return { status: 400, error: `Unsupported cognitive mode: ${String(cognitiveMode)}` };
    }
    if (isRetiredDevelopmentModelId(modelId)) {
      return {
        status: 400,
        error: 'The retired Environment Router artifact cannot serve the Environment action-selector contract',
      };
    }
    if (isBigBrotherModelId(modelId) && user.role !== 'owner') {
      return { status: 403, error: 'Owner role required to assign Big Brother models' };
    }

    // CRITICAL: User's registry is the ONLY source of truth (initialized from system on first access)
    const registry = readModelRegistry(user.username);
    registry.models = registry.models || {};

    if (registry.models[modelId]?.provider === 'big-brother' && user.role !== 'owner') {
      return { status: 403, error: 'Owner role required to assign Big Brother models' };
    }

    // Auto-register runtime-discovered models that aren't in user's registry
    // NO SYSTEM REGISTRY FALLBACK - only dynamic discovery types
    if (!registry.models[modelId]) {

      if (isBigBrotherModelId(modelId)) {
        registry.models[modelId] = bigBrotherModelDefinition(modelId, user.username);
      } else if (modelId.startsWith('llama-cpp-lora.')) {
        const config = loadBackendConfig().llamaCpp;
        const adapters = await getLlamaCppAdapters(config);
        const adapter = adapters.find(value => modelId === llamaAdapterModelId(config.model, config.endpoint, value.path));
        if (!adapter) return { status: 400, error: 'Unknown loaded llama.cpp adapter' };
        registry.models[modelId] = { provider: 'llama-cpp', model: config.model,
          roles: role ? [role] : [], capabilities: config.capabilities, adapters: [adapter.path], baseModel: config.model,
          description: `${config.model} + ${path.basename(adapter.path)}`,
          options: { ...config, lora: [{ path: adapter.path, scale: 1 }] } };
      } else if (modelId.startsWith('llama-cpp.')) {
        const config = loadBackendConfig().llamaCpp;
        if (modelId !== `llama-cpp.${config.model}`) return { status: 400, error: 'Unknown llama.cpp model' };
        registry.models[modelId] = { provider: 'llama-cpp', model: config.model,
          roles: role ? [role] : [], capabilities: config.capabilities, adapters: [],
          description: 'Configured llama.cpp model', options: { ...config, lora: [] } };
      } else if (modelId.startsWith('ollama.')) {
        // Ollama model - runtime discovery
        const rawName = modelId.slice('ollama.'.length);
        const inferredName = rawName.trim();
        if (!inferredName || inferredName !== rawName || inferredName.length > 256 || /[\x00-\x1f\x7f\s]/.test(inferredName)) {
          return { status: 400, error: 'Invalid Ollama model ID' };
        }
        let details: { capabilities?: string[] };
        try {
          details = await ollama.showModel(inferredName) as { capabilities?: string[] };
        } catch {
          return { status: 400, error: `Ollama model ${inferredName} was not found or could not be verified` };
        }
        registry.models[modelId] = {
          provider: 'ollama',
          model: inferredName,
          roles: role ? [role] : [],
          capabilities: normalizeProviderCapabilities(details?.capabilities),
          adapters: [],
          description: `Ollama model ${inferredName}`,
          options: {},
          metadata: { source: 'ollama-discovery' }
        };
      } else if (modelId.startsWith('gemini.')) {
        const rawName = modelId.slice('gemini.'.length);
        const geminiModelName = rawName.trim();
        if (!geminiModelName || geminiModelName !== rawName || geminiModelName.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(geminiModelName)) {
          return { status: 400, error: 'Invalid Gemini model ID' };
        }
        registry.models[modelId] = {
          provider: 'gemini',
          model: geminiModelName,
          roles: role ? [role] : [],
          capabilities: ['text', 'image'],
          adapters: [],
          description: `Direct Gemini API (${geminiModelName})`,
          options: {},
          metadata: { source: 'gemini-api-discovery' },
        };
      } else if (modelId.startsWith('remote-server:')) {
        // Remote server model - runtime discovery from connected remote server
        // ID format: remote-server:remote-ollama-modelname or remote-server:remote-llama-cpp-modelname
        const remoteId = modelId.slice('remote-server:'.length);
        const match = /^(remote-(?:ollama|llama-cpp))-(.+)$/.exec(remoteId);
        const remoteProvider = match?.[1];
        const rawModelName = match?.[2];
        const modelName = rawModelName?.trim();
        if (!remoteProvider || !modelName || modelName !== rawModelName || modelName.length > 256 || /[\x00-\x1f\x7f\s]/.test(modelName)) {
          return { status: 400, error: 'Invalid remote-server model ID' };
        }

        registry.models[modelId] = {
          provider: 'remote-server',
          model: modelName,
          roles: role ? [role] : [],
          capabilities: [],
          adapters: [],
          description: `Remote server model (${remoteProvider}): ${modelName}`,
          options: {},
          metadata: {
            source: 'remote-server-discovery',
            remoteProvider
          }
        };
      } else {
        // Unknown model ID - should already be in user's registry
        // User's registry was initialized from system, so cloud models should be there
        console.error(`[model-registry] Model ${modelId} not found in user registry`);
        return { status: 400, error: `Model ${modelId} not found in your model registry` };
      }
    }

    // Ensure role list includes this role
    const entry = registry.models[modelId];
    if (
      role !== 'embedder'
      && (modelId === 'default.embedder' || String(entry?.model || '').toLowerCase().includes('embedding'))
    ) {
      return {
        status: 400,
        error: `Embedding model ${modelId} can only be assigned to the embedder role`,
      };
    }
    let trainingCandidate: Awaited<ReturnType<typeof assertTrainingModelApproved>>;
    try {
      trainingCandidate = await assertTrainingModelApproved(user.username, entry.provider, entry.model,
        { endpoint: entry.options.endpoint, lora: entry.options.lora }, 'assignment');
    } catch (approvalError) {
      return { status: 400, error: (approvalError as Error).message || 'Training candidate is not approved for assignment' };
    }
    if (trainingCandidate) {
      entry.metadata = { ...entry.metadata, trainingRunLabel: trainingCandidate.runLabel,
        trainingActivatedAt: new Date().toISOString() };
    }
    if (!Array.isArray(entry.roles)) {
      entry.roles = [];
    }
    if (!entry.roles.includes(role)) {
      entry.roles.push(role);
    }

    // Update cognitive mode mapping or default role assignment
    if (cognitiveMode) {
      registry.cognitiveModeMappings = registry.cognitiveModeMappings || {};
      registry.cognitiveModeMappings[cognitiveMode] = registry.cognitiveModeMappings[cognitiveMode] || {};
      registry.cognitiveModeMappings[cognitiveMode][role] = modelId;
    } else if (isModelRole(role)) {
      registry.defaults = registry.defaults || {};
      registry.defaults[role] = modelId;
    }

    if (role === 'persona') {
      syncPersonaPromptInjectionOnRoleChange(registry);
    }

    writeModelRegistry(user.username, registry);

    // Only owners may trigger shared host model service launches.
    if (isModelRole(role) && user.role === 'owner') {
      await startAssignedModelServices(user.username, [role], cognitiveMode);
    }

    await audit({
      category: 'data_change',
      level: 'info',
      event: 'model_role_updated',
      action: 'model_role_updated',
      actor: user.username,
      userId: user.userId,
      metadata: {
        role,
        modelId,
        cognitiveMode: cognitiveMode || 'default',
      }
    });

    return successResponse({
      success: true,
      message: `Role ${role} assigned to model ${modelId}`,
      registry: {
        availableModels: Object.keys(registry.models || {}),
        roleAssignments: registry.defaults,
        cognitiveModeMappings: registry.cognitiveModeMappings
      }
    });
  } catch (error) {
    console.error('[model-registry] POST error:', error);
    return mapRegistryError(error, 'Failed to assign model role');
  }
}

/**
 * PUT /api/model-registry - Register llama.cpp deployments (owner) or update model options
 */
export async function handleUpdateModelSettings(req: UnifiedRequest): Promise<UnifiedResponse> {
  const user = req?.user;
  const body = req?.body;

  try {
    if (!user?.isAuthenticated) {
      return { status: 401, error: 'Authentication required' };
    }
    if (user.role === 'guest') {
      return { status: 403, error: 'Guest sessions cannot modify model settings' };
    }
    if (!isPlainObject(body)) {
      return { status: 400, error: 'Request body must be a JSON object' };
    }

    if (body.operation === 'register') {
      if (user.role !== 'owner') {
        return { status: 403, error: 'Owner role required to register llama.cpp models' };
      }
      const registry = readModelRegistry(user.username);
      const candidate = body.model as ModelDefinition | undefined;
      if (!candidate || candidate.provider !== 'llama-cpp'
        || typeof candidate.model !== 'string' || !candidate.model.trim()
        || typeof candidate.description !== 'string'
        || !Array.isArray(candidate.adapters) || candidate.adapters.some(value => typeof value !== 'string')
        || !Array.isArray(candidate.roles) || candidate.roles.some(value => typeof value !== 'string')
        || !candidate.options || typeof candidate.options !== 'object' || Array.isArray(candidate.options)) {
        return { status: 400, error: 'model must be an explicit llama-cpp ModelDefinition' };
      }
      const endpointCheck = await validateLlamaCppEndpoint(candidate.options.endpoint);
      if (!endpointCheck.ok) {
        return { status: 400, error: endpointCheck.error };
      }
      const endpoint = endpointCheck.endpoint;
      const rawLora = candidate.options.lora ?? [];
      if (!Array.isArray(rawLora) || rawLora.some(value => !isPlainObject(value)
        || typeof value.path !== 'string' || !value.path.trim()
        || (value.scale !== undefined && (typeof value.scale !== 'number' || !Number.isFinite(value.scale))))) {
        return { status: 400, error: 'options.lora must contain adapter paths and optional finite numeric scales' };
      }
      const normalizedLora = rawLora.map(entry => ({
        path: String(entry.path).trim(),
        scale: (entry.scale as number | undefined) ?? 1,
      }));
      const adapterIdentity = normalizedLora.length === 1
        ? normalizedLora[0].path
        : JSON.stringify(normalizedLora.map(value => value.path));
      const registeredId = normalizedLora.length
        ? llamaAdapterModelId(candidate.model, endpoint, adapterIdentity)
        : `llama-cpp.${candidate.model}`;
      const existing = registry.models[registeredId];
      const saved: ModelDefinition = {
        ...existing,
        ...candidate,
        options: {
          ...existing?.options,
          ...candidate.options,
          endpoint,
          lora: normalizedLora,
        },
        ...(existing?.metadata || candidate.metadata
          ? { metadata: { ...existing?.metadata, ...candidate.metadata } } : {}),
      };
      if (!isDeepStrictEqual(existing, saved)) {
        registry.models[registeredId] = saved;
        writeModelRegistry(user.username, registry);
        await audit({ category: 'data_change', level: 'info', action: 'model_registered', actor: user.username,
          details: { modelId: registeredId, provider: candidate.provider } });
      }
      return successResponse({ success: true, modelId: registeredId, model: sanitizeModelDefinitionForResponse(saved) });
    }

    const { modelId, capabilities, options } = body;
    if (modelId === undefined) {
      return { status: 400, error: 'modelId is required' };
    }
    if (typeof modelId !== 'string' || !modelId.trim()) {
      return { status: 400, error: 'modelId must be a non-empty string' };
    }

    const registry = readModelRegistry(user.username);
    const targetIds = resolvePersistedModelIds(registry, modelId);
    if (targetIds.length === 0) {
      return { status: 404, error: `Model ${modelId} is not registered. Assign it to a role before editing its options.` };
    }

    const targetModels = targetIds.map(id => registry.models[id]!);

    if (capabilities !== undefined) {
      if (!Array.isArray(capabilities)
        || capabilities.some((value: unknown) => value !== 'text' && value !== 'image')) {
        return { status: 400, error: 'capabilities may contain only text and image' };
      }
      const nextCapabilities = Array.from(new Set(capabilities));
      for (const model of targetModels) {
        model.capabilities = [...nextCapabilities];
      }
    }

    if (options !== undefined) {
      if (!isPlainObject(options)) {
        return { status: 400, error: 'options must be an object' };
      }

      const nextOptions: Record<string, unknown> = {};
      if (options.endpoint !== undefined) {
        if (user.role !== 'owner') {
          return { status: 403, error: 'Owner role required to change llama.cpp endpoints' };
        }
        if (targetModels.some(model => model.provider !== 'llama-cpp')) {
          return { status: 400, error: 'options.endpoint is supported only for llama-cpp models' };
        }
        const endpointCheck = await validateLlamaCppEndpoint(options.endpoint);
        if (!endpointCheck.ok) {
          return { status: 400, error: endpointCheck.error };
        }
        nextOptions.endpoint = endpointCheck.endpoint;
      }
      if (options.contextWindow !== undefined) {
        if (!Number.isInteger(options.contextWindow) || (options.contextWindow as number) < 512) {
          return { status: 400, error: 'options.contextWindow must be an integer of at least 512' };
        }
        nextOptions.contextWindow = options.contextWindow;
      }
      if (options.enableThinking !== undefined) {
        if (typeof options.enableThinking !== 'boolean') {
          return { status: 400, error: 'options.enableThinking must be a boolean' };
        }
        nextOptions.enableThinking = options.enableThinking;
      }
      if (options.maxImageBytes !== undefined) {
        if (!Number.isInteger(options.maxImageBytes) || (options.maxImageBytes as number) < 1 || (options.maxImageBytes as number) > 20 * 1024 * 1024) {
          return { status: 400, error: 'options.maxImageBytes must be an integer between 1 and 20971520' };
        }
        nextOptions.maxImageBytes = options.maxImageBytes;
      }
      if (options.allowedImageMimeTypes !== undefined) {
        if (!Array.isArray(options.allowedImageMimeTypes)
          || options.allowedImageMimeTypes.length === 0
          || options.allowedImageMimeTypes.some((value: unknown) => typeof value !== 'string' || !value.startsWith('image/'))) {
          return { status: 400, error: 'options.allowedImageMimeTypes must contain image MIME types' };
        }
        nextOptions.allowedImageMimeTypes = Array.from(new Set(options.allowedImageMimeTypes));
      }

      for (const model of targetModels) {
        const mergedModelOptions = { ...(model.options || {}), ...nextOptions };
        delete mergedModelOptions.maxImages;
        model.options = mergedModelOptions;
      }
    }

    const primaryId = targetIds[0]!;
    const primaryModel = registry.models[primaryId]!;

    writeModelRegistry(user.username, registry);
    await audit({
      category: 'data_change',
      level: 'info',
      event: 'model_options_updated',
      action: 'model_options_updated',
      actor: user.username,
      userId: user.userId,
      metadata: { modelId: primaryId, requestedModelId: modelId, capabilities: primaryModel.capabilities, options: sanitizeOptionsForResponse(primaryModel.options) },
    });

    return successResponse({
      success: true,
      message: `Model ${modelId} options updated`,
      model: {
        id: modelId,
        capabilities: primaryModel.capabilities || [],
        options: sanitizeOptionsForResponse(primaryModel.options),
      },
    });
  } catch (error) {
    console.error('[model-registry] PUT error:', error);
    return mapRegistryError(error, 'Failed to update model settings');
  }
}
