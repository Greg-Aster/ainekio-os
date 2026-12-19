/**
 * Robot Persona LoRA Lifecycle & Prompt-Injection Owner
 *
 * Single authoritative owner for the 4-stage Persona LoRA handoff contract:
 *   1. bootstrap_prompt          — zero trainable samples, no active Persona LoRA (prompt injection ON)
 *   2. accumulating_experience   — trainable samples > 0, no active Persona LoRA yet (prompt injection ON)
 *   3. lora_graduated            — first Persona LoRA active on `persona` (prompt injection OFF)
 *   4. continual_sleep_evolution — subsequent Sleep-cycle Persona LoRA active on `persona` (prompt injection OFF)
 *
 * Also owns request-local llama.cpp LoRA composition so Environment Mode's
 * `tool-loop` specialist co-loads an active Persona LoRA without zeroing it
 * out on non-tool calls.
 */

import fs from 'node:fs';
import path from 'node:path';
import { ENCRYPTED_EXTENSION, isProfileEncrypted, isProfileUnlocked } from './encryption.js';
import { loadBackendConfig } from './llm-backend.js';
import {
  loadModelRegistry,
  type ModelDefinition,
  type ModelRegistry,
  type ModelRole,
  type ResolvedModel,
} from './model-resolver.js';
import type { ProviderOptions } from './providers/types.js';
import { storageClient } from './storage-client.js';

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
  'tool-loop',
  'triage',
  'task',
  'task_action',
  'intent',
  'intent_router',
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

/**
 * Normalize raw `options.lora` entries into validated ProviderOptions['lora'].
 */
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

/**
 * Classifies the 4-stage Robot Persona LoRA lifecycle from factual experience
 * and active Persona LoRA deployment state.
 */
export function resolvePersonaLoraLifecycleStage(params: {
  trainableSamples: number;
  activePersonaLora: ActivePersonaLoraDescriptor | null;
  acceptedPersonaLoraCount?: number;
}): PersonaLoraLifecycleState {
  const trainableSamples = Number.isFinite(params.trainableSamples) && params.trainableSamples > 0
    ? Math.floor(params.trainableSamples)
    : 0;
  const acceptedPersonaLoraCount = typeof params.acceptedPersonaLoraCount === 'number'
    && Number.isFinite(params.acceptedPersonaLoraCount)
    && params.acceptedPersonaLoraCount > 0
    ? Math.floor(params.acceptedPersonaLoraCount)
    : (params.activePersonaLora ? 1 : 0);

  if (params.activePersonaLora) {
    const stage: PersonaLoraLifecycleStage = acceptedPersonaLoraCount > 1
      ? 'continual_sleep_evolution'
      : 'lora_graduated';
    return {
      stage,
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

/**
 * Returns true when a model definition carries an active personalization /
 * Persona LoRA (`metadata.trainingRunLabel` or `metadata.personaLoraPath`),
 * and NOT merely an environment specialist (`tool-loop`, `triage`, `task`,
 * `intent`) without personalization metadata.
 */
export function isPersonaLoraModelDefinition(
  definition: Pick<ModelDefinition, 'metadata' | 'options' | 'adapters'> | ResolvedModel | null | undefined,
): boolean {
  if (!definition || typeof definition !== 'object') return false;
  const metadata = definition.metadata as Record<string, unknown> | undefined;
  const hasTrainingRunLabel = Boolean(nonEmptyString(metadata?.trainingRunLabel));
  const hasPersonaLoraPath = Boolean(nonEmptyString(metadata?.personaLoraPath));
  if (hasTrainingRunLabel || hasPersonaLoraPath) {
    return true;
  }
  const specialist = nonEmptyString(metadata?.specialist);
  if (specialist && ENVIRONMENT_ONLY_SPECIALISTS.has(specialist)) {
    return false;
  }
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

/**
 * Inspects a profile's `models.json` for an active llama.cpp Persona LoRA
 * assigned to `persona` (checking `cognitiveModeMappings[cognitiveMode].persona`
 * when provided, then `defaults.persona`, `cognitiveModeMappings.dual.persona`,
 * and `cognitiveModeMappings.environment.persona`).
 */
export function resolveActivePersonaLoraDescriptor(
  registry: ModelRegistry,
  cognitiveMode?: string,
): ActivePersonaLoraDescriptor | null {
  if (!registry || !registry.models) return null;
  if (cognitiveMode && registry.cognitiveModeMappings?.[cognitiveMode]?.persona === null) {
    return null;
  }

  const candidateIds: string[] = [];
  const pushId = (value: string | null | undefined) => {
    const id = nonEmptyString(value);
    if (id && !candidateIds.includes(id)) {
      candidateIds.push(id);
    }
  };

  if (cognitiveMode) {
    pushId(registry.cognitiveModeMappings?.[cognitiveMode]?.persona);
  }
  pushId(registry.defaults?.persona);
  pushId(registry.cognitiveModeMappings?.dual?.persona);
  pushId(registry.cognitiveModeMappings?.environment?.persona);

  for (const modelId of candidateIds) {
    const definition = registry.models[modelId];
    if (!definition) continue;
    const descriptor = extractPersonaLoraDescriptor(definition);
    if (descriptor) {
      return descriptor;
    }
  }
  return null;
}

/**
 * Synchronizes `registry.globalSettings.includePersonaSummary` whenever a
 * `persona` role assignment changes:
 * - Persona LoRA active on `defaults.persona` or `cognitiveModeMappings.{dual,environment}.persona`
 *   => `includePersonaSummary: false` (Stage 3/4 graduation)
 * - No Persona LoRA active on `persona`
 *   => `includePersonaSummary: true` (Stage 1/2 bootstrap prompt injection)
 *
 * Returns the resulting `includePersonaSummary` value.
 */
export function syncPersonaPromptInjectionOnRoleChange(registry: ModelRegistry): boolean {
  const assignedIds = [
    registry.defaults?.persona,
    registry.cognitiveModeMappings?.dual?.persona,
    registry.cognitiveModeMappings?.environment?.persona,
  ].filter((id): id is string => Boolean(nonEmptyString(id)));

  const hasActivePersonaLora = assignedIds.some(id => isPersonaLoraModelDefinition(registry.models?.[id]));
  const includePersonaSummary = !hasActivePersonaLora;
  registry.globalSettings = {
    ...registry.globalSettings,
    includePersonaSummary,
  };
  return includePersonaSummary;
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

/**
 * Composes the request-local `lora` list for a model call:
 * 1. Explicit `callOptions.options.lora` is normalized and returned unchanged.
 * 2. For `llama-cpp`:
 *    - On `specialist === 'tool-loop'` when native tools are absent (`!hasNativeTools`)
 *      OR the supplied toolset does not match the 6-tool embodied contract
 *      (`matchesToolLoopContract === false` or non-matching `toolNames`),
 *      sets `scale: 0` ONLY on the `tool-loop` specialist adapter entry —
 *      never zeroing out any co-loaded Persona LoRA.
 *    - When `role === 'persona' || role === 'autonomy'` and the profile has an
 *      active `llama-cpp` Persona LoRA on the same `resolved.model` and
 *      endpoint, prepends `{ path: personaDescriptor.adapterPath, scale: 1 }`
 *      if not already present.
 */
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
