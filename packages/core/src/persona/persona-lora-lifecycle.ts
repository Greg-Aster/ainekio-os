/**
 * Robot Persona LoRA Lifecycle & Prompt-Injection Owner
 *
 * Owns the 4-stage Persona LoRA lifecycle (`bootstrap_prompt`, `accumulating_experience`,
 * `lora_graduated`, `continual_sleep_evolution`), symmetric role promotion/rollback across
 * `persona` + `autonomy`, and request-local `llama.cpp` multi-LoRA composition.
 */

import fs from 'node:fs';
import path from 'node:path';
import { ENCRYPTED_EXTENSION, isProfileEncrypted, isProfileUnlocked } from '../security/encryption.js';
import { loadBackendConfig } from '../models/llm-backend.js';
import {
  loadModelRegistry,
  type ModelDefinition,
  type ModelRegistry,
  type ModelRole,
  type ResolvedModel,
} from '../models/model-resolver.js';
import type { ProviderOptions } from '../providers/types.js';
import { storageClient } from '../storage/storage-client.js';

export type PersonaLoraLifecycleStage =
  | 'bootstrap_prompt'
  | 'accumulating_experience'
  | 'lora_graduated'
  | 'continual_sleep_evolution';

export interface ActivePersonaLoraDescriptor {
  runLabel?: string;
  adapterPath?: string;
  baseModel?: string;
  model?: string;
  endpoint?: string;
}

export interface PersonaLoraLifecycleState {
  stage: PersonaLoraLifecycleStage;
  includePersonaSummary: boolean;
  trainableSamples: number;
  activePersonaLora: ActivePersonaLoraDescriptor | null;
  acceptedPersonaLoraCount: number;
}

const ENVIRONMENT_ONLY_SPECIALISTS = new Set([
  'tool-loop', 'triage', 'task', 'task_action', 'intent', 'intent_router',
]);

const ADAPTER_DATE_DIR_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const ADAPTER_RUN_DIR_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function normalizeComparablePath(inputPath: string): string {
  const resolved = path.resolve(inputPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function normalizeEndpointUrl(endpoint: unknown): string | undefined {
  const text = nonEmptyString(endpoint);
  return text ? text.replace(/\/+$/, '') : undefined;
}

function isPersonalizationAdapterGgufPath(value: string): boolean {
  const normalized = value.replace(/\\/g, '/');
  return (
    (normalized.includes('/out/adapters/') || normalized.startsWith('out/adapters/'))
    && /\/adapter\.gguf$/i.test(normalized)
  );
}

/** Normalize raw `options.lora` entries into validated ProviderOptions['lora']. */
export function normalizeLoraOptions(rawLora: unknown): ProviderOptions['lora'] {
  if (rawLora === undefined) return undefined;
  if (!Array.isArray(rawLora)) {
    throw new Error('Invalid lora option: expected an array of adapter descriptors');
  }
  return rawLora.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`Invalid lora[${index}] entry: expected an object`);
    }
    const record = entry as { id?: unknown; path?: unknown; scale?: unknown };
    const scale = record.scale === undefined ? 1 : record.scale;
    if (typeof scale !== 'number' || !Number.isFinite(scale)) {
      throw new Error(`Invalid lora[${index}].scale: expected a finite number`);
    }
    if (record.id !== undefined && (typeof record.id !== 'number' || !Number.isInteger(record.id) || record.id < 0)) {
      throw new Error(`Invalid lora[${index}].id: expected a non-negative integer`);
    }
    if (record.path !== undefined && (typeof record.path !== 'string' || !record.path.trim())) {
      throw new Error(`Invalid lora[${index}].path: expected a non-empty string`);
    }
    return {
      ...(record.id !== undefined ? { id: record.id } : {}),
      ...(record.path !== undefined ? { path: record.path } : {}),
      scale,
    };
  });
}

/** Classifies the 4-stage Robot Persona LoRA lifecycle from experience and active LoRA state. */
export function resolvePersonaLoraLifecycleStage(params: {
  trainableSamples: number;
  activePersonaLora: ActivePersonaLoraDescriptor | null;
  acceptedPersonaLoraCount?: number;
}): PersonaLoraLifecycleState {
  const trainableSamples = Number.isFinite(params.trainableSamples) && params.trainableSamples > 0
    ? Math.floor(params.trainableSamples) : 0;
  const acceptedPersonaLoraCount = typeof params.acceptedPersonaLoraCount === 'number'
    && Number.isFinite(params.acceptedPersonaLoraCount) && params.acceptedPersonaLoraCount > 0
    ? Math.floor(params.acceptedPersonaLoraCount) : (params.activePersonaLora ? 1 : 0);
  if (params.activePersonaLora) {
    return {
      stage: acceptedPersonaLoraCount > 1 ? 'continual_sleep_evolution' : 'lora_graduated',
      includePersonaSummary: false,
      trainableSamples,
      activePersonaLora: params.activePersonaLora,
      acceptedPersonaLoraCount,
    };
  }
  return {
    stage: trainableSamples > 0 ? 'accumulating_experience' : 'bootstrap_prompt',
    includePersonaSummary: true,
    trainableSamples,
    activePersonaLora: null,
    acceptedPersonaLoraCount: 0,
  };
}

/** True when a model definition carries an active Persona LoRA (`trainingRunLabel` or `personaLoraPath`). */
export function isPersonaLoraModelDefinition(
  definition: Pick<ModelDefinition, 'metadata' | 'options' | 'adapters'> | ResolvedModel | null | undefined,
): boolean {
  if (!definition || typeof definition !== 'object') return false;
  const metadata = definition.metadata as Record<string, unknown> | undefined;
  if (nonEmptyString(metadata?.trainingRunLabel) || nonEmptyString(metadata?.personaLoraPath)) return true;
  const specialist = nonEmptyString(metadata?.specialist);
  if (specialist && ENVIRONMENT_ONLY_SPECIALISTS.has(specialist)) return false;
  return false;
}

function extractPersonaLoraDescriptor(definition: ModelDefinition): ActivePersonaLoraDescriptor | null {
  if (!isPersonaLoraModelDefinition(definition)) return null;
  const metadata = definition.metadata as Record<string, unknown> | undefined;
  const runLabel = nonEmptyString(metadata?.trainingRunLabel);
  const explicitPersonaLoraPath = nonEmptyString(metadata?.personaLoraPath);

  let adapterPath = explicitPersonaLoraPath;
  if (!adapterPath && runLabel) {
    const rawLora = definition.options?.lora;
    if (Array.isArray(rawLora)) {
      for (const entry of rawLora) {
        const candidatePath = entry && typeof entry === 'object'
          ? nonEmptyString((entry as { path?: unknown }).path)
          : undefined;
        if (candidatePath && isPersonalizationAdapterGgufPath(candidatePath)) {
          adapterPath = candidatePath;
          break;
        }
      }
    }
  }

  if (!adapterPath) return null;

  const baseModel = nonEmptyString(definition.baseModel);
  const model = nonEmptyString(definition.model);
  const endpoint = normalizeEndpointUrl(definition.options?.endpoint);
  return {
    ...(runLabel ? { runLabel } : {}),
    adapterPath,
    ...(baseModel ? { baseModel } : {}),
    ...(model ? { model } : {}),
    ...(endpoint ? { endpoint } : {}),
  };
}

export const PERSONA_LORA_COGNITIVE_MODES = ['dual', 'environment', 'agent', 'emulation'] as const;
export const PERSONA_LORA_ROLES = ['persona', 'autonomy'] as const;

function normalizePosixAdapterPath(value: string): string {
  return path.resolve(value).replace(/\\/g, '/');
}

function isProfileOwnedPersonaAdapterPath(
  candidatePath: string,
  profileAdaptersRoots: readonly string[],
  previousPersonaLoraPath?: string,
): boolean {
  const normalized = normalizePosixAdapterPath(candidatePath);
  if (previousPersonaLoraPath && normalized === normalizePosixAdapterPath(previousPersonaLoraPath)) return true;
  if (!normalized.endsWith('/adapter.gguf')) return false;
  return profileAdaptersRoots.some(root => normalized.startsWith(`${normalizePosixAdapterPath(root)}/`));
}

export function resolveActivePersonaLoraDescriptor(
  registry: ModelRegistry,
  cognitiveMode?: string,
): ActivePersonaLoraDescriptor | null {
  if (!registry || !registry.models) return null;
  if (cognitiveMode && registry.cognitiveModeMappings?.[cognitiveMode]?.persona === null) return null;

  const candidateIds: string[] = [];
  const pushId = (value: string | null | undefined) => {
    const id = nonEmptyString(value);
    if (id && !candidateIds.includes(id)) candidateIds.push(id);
  };
  if (cognitiveMode) {
    pushId(registry.cognitiveModeMappings?.[cognitiveMode]?.persona);
    pushId(registry.cognitiveModeMappings?.[cognitiveMode]?.autonomy);
  }
  pushId(registry.defaults?.persona);
  pushId(registry.defaults?.autonomy);
  for (const mode of PERSONA_LORA_COGNITIVE_MODES) {
    pushId(registry.cognitiveModeMappings?.[mode]?.persona);
    pushId(registry.cognitiveModeMappings?.[mode]?.autonomy);
  }
  for (const modelId of candidateIds) {
    const definition = registry.models[modelId];
    const descriptor = definition ? extractPersonaLoraDescriptor(definition) : null;
    if (descriptor) return descriptor;
  }
  return null;
}

/** Synchronizes `globalSettings.includePersonaSummary` from `persona`/`autonomy` assignments across all modes. */
export function syncPersonaPromptInjectionOnRoleChange(registry: ModelRegistry): boolean {
  const assignedIds = [
    registry.defaults?.persona,
    registry.defaults?.autonomy,
    ...PERSONA_LORA_COGNITIVE_MODES.flatMap(mode => [
      registry.cognitiveModeMappings?.[mode]?.persona,
      registry.cognitiveModeMappings?.[mode]?.autonomy,
    ]),
  ].filter((id): id is string => Boolean(nonEmptyString(id)));
  const includePersonaSummary = !assignedIds.some(id => isPersonaLoraModelDefinition(registry.models?.[id]));
  registry.globalSettings = { ...registry.globalSettings, includePersonaSummary };
  return includePersonaSummary;
}

function mapPersonaAutonomySlots(
  registry: ModelRegistry,
  transform: (currentId: string | null | undefined) => string,
): void {
  registry.defaults = registry.defaults ?? {};
  for (const role of PERSONA_LORA_ROLES) {
    registry.defaults[role] = transform(registry.defaults[role]);
  }
  registry.cognitiveModeMappings = registry.cognitiveModeMappings ?? {};
  for (const mode of PERSONA_LORA_COGNITIVE_MODES) {
    const modeMap = { ...(registry.cognitiveModeMappings[mode] ?? {}) };
    for (const role of PERSONA_LORA_ROLES) {
      if (modeMap[role] !== null) modeMap[role] = transform(modeMap[role]);
    }
    registry.cognitiveModeMappings[mode] = modeMap;
  }
}

/**
 * Promotes `personaModelId` across `defaults.{persona,autonomy}` and
 * `cognitiveModeMappings.{dual,environment,agent,emulation}.{persona,autonomy}`,
 * preserving and co-loading orthogonal `tool-loop` or `coder` specialist definitions.
 */
export function applyPersonaLoraRoleMappings(params: {
  registry: ModelRegistry;
  personaModelId: string;
  adapterGgufPath: string;
  llamaModelName: string;
  runLabel: string;
  activatedAt: string;
  profileAdaptersRoots: readonly string[];
}): void {
  const { registry, personaModelId, adapterGgufPath, llamaModelName, runLabel, activatedAt, profileAdaptersRoots } = params;
  const normalizedNext = normalizePosixAdapterPath(adapterGgufPath);
  const updatedSpecialists = new Set<string>();

  mapPersonaAutonomySlots(registry, currentId => {
    const id = nonEmptyString(currentId);
    const def = id ? registry.models?.[id] : undefined;
    if (!id || !def || id === personaModelId) return personaModelId;

    const existingLoras = Array.isArray(def.options?.lora)
      ? (def.options.lora as Array<{ path?: string; scale?: number }>) : [];
    const prevPersonaPath = nonEmptyString((def.metadata as Record<string, unknown> | undefined)?.personaLoraPath);
    const preservedLoras = existingLoras.filter(entry =>
      typeof entry?.path === 'string' && entry.path.trim().length > 0
      && normalizePosixAdapterPath(entry.path) !== normalizedNext
      && !isProfileOwnedPersonaAdapterPath(entry.path, profileAdaptersRoots, prevPersonaPath),
    );
    const specialistTag = nonEmptyString((def.metadata as Record<string, unknown> | undefined)?.specialist);
    const isOrthogonalSpecialist = def.provider === 'llama-cpp' && def.model === llamaModelName
      && (specialistTag === 'tool-loop' || specialistTag === 'coder' || preservedLoras.length > 0);
    if (!isOrthogonalSpecialist) return personaModelId;

    if (!updatedSpecialists.has(id)) {
      updatedSpecialists.add(id);
      const preservedAdapters = (def.adapters ?? []).filter(entry =>
        typeof entry === 'string' && entry.trim().length > 0
        && normalizePosixAdapterPath(entry) !== normalizedNext
        && !isProfileOwnedPersonaAdapterPath(entry, profileAdaptersRoots, prevPersonaPath),
      );
      def.adapters = [adapterGgufPath, ...preservedAdapters];
      def.options = {
        ...def.options,
        lora: [{ path: adapterGgufPath, scale: 1 }, ...preservedLoras.map(e => ({ path: e.path!, scale: e.scale ?? 1 }))],
      };
      def.metadata = {
        ...(def.metadata ?? {}),
        personaLoraPath: adapterGgufPath,
        personaLoraSource: 'sleep-workflow',
        trainingRunLabel: runLabel,
        trainingActivatedAt: activatedAt,
      };
    }
    return id;
  });
  syncPersonaPromptInjectionOnRoleChange(registry);
}

/**
 * Symmetrically restores `restoredModelId` / `restoredAdapterPath` across all 10
 * `persona` + `autonomy` slots while preserving orthogonal `tool-loop` / `coder` specialists.
 */
export function rollbackPersonaLoraRoleMappings(params: {
  registry: ModelRegistry;
  rolledBackModelId: string;
  rolledBackAdapterPath: string;
  restoredModelId: string;
  restoredAdapterPath: string | null;
  llamaModelName: string;
}): void {
  const { registry, rolledBackModelId, rolledBackAdapterPath, restoredModelId, restoredAdapterPath, llamaModelName } = params;
  const normalizedBad = normalizePosixAdapterPath(rolledBackAdapterPath);
  const normalizedRestored = restoredAdapterPath ? normalizePosixAdapterPath(restoredAdapterPath) : null;
  const restoredMeta = (registry.models?.[restoredModelId]?.metadata ?? {}) as Record<string, unknown>;
  const updatedSpecialists = new Set<string>();

  mapPersonaAutonomySlots(registry, currentId => {
    const id = nonEmptyString(currentId);
    const def = id ? registry.models?.[id] : undefined;
    if (!id || !def || id === rolledBackModelId) return restoredModelId;

    const specialistTag = nonEmptyString((def.metadata as Record<string, unknown> | undefined)?.specialist);
    const existingLoras = Array.isArray(def.options?.lora)
      ? (def.options.lora as Array<{ path?: string; scale?: number }>) : [];
    const preservedLoras = existingLoras.filter(
      entry => typeof entry?.path === 'string' && normalizePosixAdapterPath(entry.path) !== normalizedBad,
    );
    const isOrthogonalSpecialist = def.provider === 'llama-cpp' && def.model === llamaModelName
      && (specialistTag === 'tool-loop' || specialistTag === 'coder' || preservedLoras.length > 0);
    if (!isOrthogonalSpecialist) return restoredModelId;

    if (!updatedSpecialists.has(id)) {
      updatedSpecialists.add(id);
      const preservedAdapters = (def.adapters ?? []).filter(
        entry => typeof entry === 'string' && normalizePosixAdapterPath(entry) !== normalizedBad,
      );
      def.adapters = restoredAdapterPath
        ? [restoredAdapterPath, ...preservedAdapters.filter(p => normalizePosixAdapterPath(p) !== normalizedRestored)]
        : preservedAdapters;
      def.options = {
        ...def.options,
        lora: restoredAdapterPath
          ? [{ path: restoredAdapterPath, scale: 1 }, ...preservedLoras.filter(e => normalizePosixAdapterPath(e.path!) !== normalizedRestored).map(e => ({ path: e.path!, scale: e.scale ?? 1 }))]
          : preservedLoras.map(e => ({ path: e.path!, scale: e.scale ?? 1 })),
      };
      const nextMeta: Record<string, unknown> = { ...(def.metadata ?? {}) };
      if (restoredAdapterPath) {
        nextMeta.personaLoraPath = restoredAdapterPath;
        const restoredRunLabel = nonEmptyString(restoredMeta.trainingRunLabel);
        if (restoredRunLabel) nextMeta.trainingRunLabel = restoredRunLabel;
        else if (nextMeta.personaLoraSource === 'sleep-workflow') delete nextMeta.trainingRunLabel;
      } else {
        if (nextMeta.personaLoraSource === 'sleep-workflow') {
          delete nextMeta.trainingRunLabel;
          delete nextMeta.trainingActivatedAt;
        }
        delete nextMeta.personaLoraPath;
        delete nextMeta.personaLoraSource;
      }
      def.metadata = nextMeta;
    }
    return id;
  });
  if (rolledBackModelId !== restoredModelId) delete registry.models?.[rolledBackModelId];
  syncPersonaPromptInjectionOnRoleChange(registry);
}

function isMissingRegistryError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  if (/locked|fallback|unavailable/i.test(error.message)) return false;
  return /not found|ENOENT/i.test(error.message);
}

/**
 * Reads whether bootstrap persona prompt injection is currently enabled for a
 * profile. Defaults to `true` when anonymous or when no profile `models.json`
 * exists (e.g. isolated unit tests). Never swallows locked-profile errors.
 */
export function isPersonaPromptInjectionEnabled(username?: string, _cognitiveMode?: string): boolean {
  const owner = nonEmptyString(username);
  if (!owner || owner === 'anonymous') {
    return true;
  }
  const hasRegistry = storageClient.exists({
    username: owner,
    category: 'config',
    subcategory: 'etc',
    relativePath: 'models.json',
  });
  if (!hasRegistry) {
    return true;
  }
  try {
    const registry = loadModelRegistry(false, owner);
    return registry.globalSettings?.includePersonaSummary !== false;
  } catch (error) {
    if (isMissingRegistryError(error)) {
      return true;
    }
    throw error;
  }
}

/**
 * Counts unique Persona LoRA training runs with an accepted `review.json`
 * receipt under `<adaptersRoot>/<YYYY-MM-DD>/<runLabel>/review.json`.
 * Returns `0` for empty/anonymous usernames or when no adapters directory
 * exists yet, while preserving fail-closed locked-profile checks.
 */
export function countAcceptedPersonaLoraRuns(username: string): number {
  const owner = nonEmptyString(username);
  if (!owner || owner === 'anonymous') {
    return 0;
  }

  const pathInfo = storageClient.resolvePath({
    username: owner,
    category: 'output',
    subcategory: 'adapters',
  });
  if (!pathInfo.success || !pathInfo.path) {
    throw new Error(pathInfo.error || `Failed to resolve adapter storage for '${owner}'`);
  }

  const usingFallback = Boolean(pathInfo.usingFallback);
  if (!usingFallback) {
    const status = storageClient.status(owner);
    if (!status.available) {
      throw new Error(status.error || `Profile storage for '${owner}' is locked or unavailable`);
    }
  } else if (
    pathInfo.profileRoot
    && isProfileEncrypted(pathInfo.profileRoot)
    && !isProfileUnlocked(pathInfo.profileRoot)
  ) {
    throw new Error('Profile is locked. Please unlock with your encryption password.');
  }

  if (!fs.existsSync(pathInfo.path)) {
    return 0;
  }

  let adaptersLstat: fs.Stats;
  try {
    adaptersLstat = fs.lstatSync(pathInfo.path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
  if (adaptersLstat.isSymbolicLink() || !adaptersLstat.isDirectory()) {
    return 0;
  }

  const realAdaptersRoot = fs.realpathSync(pathInfo.path);
  const acceptedRunLabels = new Set<string>();

  for (const dateEntry of fs.readdirSync(realAdaptersRoot, { withFileTypes: true })) {
    if (dateEntry.isSymbolicLink() || !dateEntry.isDirectory() || !ADAPTER_DATE_DIR_PATTERN.test(dateEntry.name)) {
      continue;
    }
    const dateDir = path.join(realAdaptersRoot, dateEntry.name);
    let runEntries: fs.Dirent[];
    try {
      runEntries = fs.readdirSync(dateDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const runEntry of runEntries) {
      if (
        runEntry.isSymbolicLink()
        || !runEntry.isDirectory()
        || !ADAPTER_RUN_DIR_PATTERN.test(runEntry.name)
        || runEntry.name.includes('..')
      ) {
        continue;
      }

      const runDir = path.join(dateDir, runEntry.name);
      const plainReviewPath = path.join(runDir, 'review.json');
      const encReviewPath = path.join(runDir, `review.json${ENCRYPTED_EXTENSION}`);
      if (!fs.existsSync(plainReviewPath) && !fs.existsSync(encReviewPath)) {
        continue;
      }

      const readResult = storageClient.readSync({
        username: owner,
        category: 'output',
        subcategory: 'adapters',
        relativePath: `${dateEntry.name}/${runEntry.name}/review.json`,
        encoding: 'utf8',
      });
      if (!readResult.success || typeof readResult.data !== 'string') {
        if (readResult.error && /locked/i.test(readResult.error)) {
          throw new Error(readResult.error);
        }
        continue;
      }

      try {
        const parsed = JSON.parse(readResult.data) as { decision?: unknown } | null;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.decision === 'accepted') {
          acceptedRunLabels.add(runEntry.name);
        }
      } catch {
        // Skip malformed review.json receipts
      }
    }
  }

  return acceptedRunLabels.size;
}

/**
 * Resolves the complete 4-stage Robot Persona LoRA lifecycle state for a
 * profile from its model registry, accepted Persona LoRA review receipts,
 * and factual trainable sample count.
 */
export function getPersonaLoraLifecycleState(
  username: string,
  options?: {
    cognitiveMode?: string;
    trainableSamples?: number;
    registry?: ModelRegistry;
  },
): PersonaLoraLifecycleState {
  const owner = nonEmptyString(username);
  let registry: ModelRegistry | null = options?.registry ?? null;

  if (!registry && owner && owner !== 'anonymous') {
    const hasRegistry = storageClient.exists({
      username: owner,
      category: 'config',
      subcategory: 'etc',
      relativePath: 'models.json',
    });
    if (hasRegistry) {
      try {
        registry = loadModelRegistry(false, owner);
      } catch (error) {
        if (!isMissingRegistryError(error)) {
          throw error;
        }
      }
    } else {
      const pathInfo = storageClient.resolvePath({
        username: owner,
        category: 'config',
        subcategory: 'etc',
        relativePath: 'models.json',
      });
      if (!pathInfo.success) {
        throw new Error(pathInfo.error || `Failed to resolve user models.json path for '${owner}'`);
      }
      if (!pathInfo.usingFallback) {
        const status = storageClient.status(owner);
        if (!status.available) {
          throw new Error(status.error || `Profile storage for '${owner}' is locked or unavailable`);
        }
      } else if (
        pathInfo.profileRoot
        && isProfileEncrypted(pathInfo.profileRoot)
        && !isProfileUnlocked(pathInfo.profileRoot)
      ) {
        throw new Error('Profile is locked. Please unlock with your encryption password.');
      }
    }
  }

  const cognitiveMode = nonEmptyString(options?.cognitiveMode) ?? 'environment';
  const activePersonaLora = registry
    ? resolveActivePersonaLoraDescriptor(registry, cognitiveMode)
    : null;
  const acceptedPersonaLoraCount = activePersonaLora
    ? Math.max(1, countAcceptedPersonaLoraRuns(username))
    : 0;

  return resolvePersonaLoraLifecycleStage({
    trainableSamples: options?.trainableSamples ?? 0,
    activePersonaLora,
    acceptedPersonaLoraCount,
  });
}

function endpointsMatch(resolvedEndpoint: string | undefined, personaEndpoint: string | undefined): boolean {
  if (!resolvedEndpoint && !personaEndpoint) return true;
  if (resolvedEndpoint && personaEndpoint) {
    return resolvedEndpoint === personaEndpoint;
  }
  try {
    const defaultEndpoint = normalizeEndpointUrl(loadBackendConfig().llamaCpp.endpoint);
    return (resolvedEndpoint ?? defaultEndpoint) === (personaEndpoint ?? defaultEndpoint);
  } catch {
    return true;
  }
}

function isToolLoopAdapterEntry(
  entry: { path?: string },
  resolved: ResolvedModel,
): boolean {
  if (resolved.metadata?.specialist !== 'tool-loop') return false;
  const entryPath = nonEmptyString(entry.path);
  if (!entryPath) return false;

  const artifactPath = nonEmptyString(resolved.metadata?.artifactPath);
  if (artifactPath) {
    return normalizeComparablePath(entryPath) === normalizeComparablePath(artifactPath);
  }

  const personaLoraPath = nonEmptyString(resolved.metadata?.personaLoraPath);
  if (personaLoraPath && normalizeComparablePath(entryPath) === normalizeComparablePath(personaLoraPath)) {
    return false;
  }
  if (isPersonalizationAdapterGgufPath(entryPath)) {
    return false;
  }
  return true;
}

export const CANONICAL_TOOL_LOOP_TOOL_NAMES = [
  'sense_environment',
  'move_body',
  'control_posture_or_expression',
  'speak_aloud',
  'delegate_operator',
  'complete_or_park_objective',
] as const;

const CANONICAL_TOOL_LOOP_TOOL_SET = new Set<string>(CANONICAL_TOOL_LOOP_TOOL_NAMES);

/**
 * Returns true iff the supplied native tool names match the exact 6-tool
 * embodied `tool-loop` specialist contract (both V1 with `head_pan_tilt`
 * and V2 without `head_pan_tilt` expose these exact 6 top-level tools).
 */
export function matchesToolLoopToolContract(toolNames: readonly string[]): boolean {
  if (!Array.isArray(toolNames) || toolNames.length !== CANONICAL_TOOL_LOOP_TOOL_NAMES.length) {
    return false;
  }
  const seen = new Set<string>();
  for (const raw of toolNames) {
    const name = nonEmptyString(raw);
    if (!name || !CANONICAL_TOOL_LOOP_TOOL_SET.has(name) || seen.has(name)) {
      return false;
    }
    seen.add(name);
  }
  return seen.size === CANONICAL_TOOL_LOOP_TOOL_NAMES.length;
}

/** Composes the request-local `lora` list for a model call without zeroing co-loaded Persona LoRAs. */
export function composeRequestLoraAdapters(params: {
  resolved: ResolvedModel;
  username?: string;
  cognitiveMode?: string | null;
  role: ModelRole;
  hasNativeTools: boolean;
  matchesToolLoopContract?: boolean;
  toolNames?: readonly string[];
  explicitCallLora?: ProviderOptions['lora'];
}): ProviderOptions['lora'] {
  if (params.explicitCallLora !== undefined) {
    return normalizeLoraOptions(params.explicitCallLora);
  }

  const baseLora = normalizeLoraOptions(params.resolved.options?.lora);
  if (params.resolved.provider !== 'llama-cpp') {
    return baseLora;
  }

  let entries = baseLora ? baseLora.map(entry => ({ ...entry })) : undefined;

  const toolLoopContractCompatible = params.hasNativeTools && (
    params.matchesToolLoopContract !== undefined
      ? params.matchesToolLoopContract
      : params.toolNames !== undefined
        ? matchesToolLoopToolContract(params.toolNames)
        : true
  );

  if (params.resolved.metadata?.specialist === 'tool-loop' && !toolLoopContractCompatible && entries) {
    entries = entries.map(entry => (
      isToolLoopAdapterEntry(entry, params.resolved)
        ? { ...entry, scale: 0 }
        : entry
    ));
  }

  const owner = nonEmptyString(params.username);
  if (owner && owner !== 'anonymous' && (params.role === 'persona' || params.role === 'autonomy')) {
    const hasRegistry = storageClient.exists({
      username: owner,
      category: 'config',
      subcategory: 'etc',
      relativePath: 'models.json',
    });
    if (hasRegistry) {
      let registry: ModelRegistry | null = null;
      try {
        registry = loadModelRegistry(false, owner);
      } catch (error) {
        if (!isMissingRegistryError(error)) {
          throw error;
        }
      }
      if (registry) {
        const personaDescriptor = resolveActivePersonaLoraDescriptor(
          registry,
          nonEmptyString(params.cognitiveMode),
        );
        const personaAdapterPath = nonEmptyString(personaDescriptor?.adapterPath);
        const resolvedModelName = nonEmptyString(params.resolved.model);
        const personaModelName = nonEmptyString(personaDescriptor?.model);
        const resolvedEndpoint = normalizeEndpointUrl(params.resolved.options?.endpoint);
        const personaEndpoint = normalizeEndpointUrl(personaDescriptor?.endpoint);

        if (
          personaAdapterPath
          && resolvedModelName
          && personaModelName
          && resolvedModelName === personaModelName
          && endpointsMatch(resolvedEndpoint, personaEndpoint)
        ) {
          const targetCanonical = normalizeComparablePath(personaAdapterPath);
          const alreadyLoaded = Boolean(entries?.some(entry => (
            typeof entry.path === 'string'
            && normalizeComparablePath(entry.path) === targetCanonical
          )));
          if (!alreadyLoaded) {
            entries = [{ path: personaAdapterPath, scale: 1 }, ...(entries ?? [])];
          }
        }
      }
    }
  }

  return entries;
}
