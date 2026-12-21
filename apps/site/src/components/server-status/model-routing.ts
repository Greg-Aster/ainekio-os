import {
  CONFIGURABLE_MODEL_ROLES,
  MODEL_CONFIGURATION_MODES,
  type AvailableModel,
  type BackendAvailability,
  type LLMBackendInfo,
  type ModelCategories,
  type ModelConfigurationMode,
  type ModelRoleInfo,
  type ModelRolePresentation,
  type ModelRoleSection,
} from './types';

export function isLocalProvider(provider?: string): boolean {
  return provider === 'llama-cpp' || provider === 'ollama' || provider === 'local';
}

export function isEmbedderOnlyModel(model: AvailableModel): boolean {
  return model.id === 'default.embedder'
    || model.model.toLowerCase().includes('embedding')
    || (Array.isArray(model.roles) && model.roles.length > 0 && model.roles.every(r => r === 'embedder'));
}

export function findAssignedModelInPools(
  modelId: string,
  availableModels: AvailableModel[],
  discoveredModels: AvailableModel[],
): AvailableModel | undefined {
  return availableModels.find(model => (
    model.id === modelId || model.aliases?.includes(modelId)
  )) || discoveredModels.find(model => model.id === modelId);
}

export function findRolePresentation(
  sections: ModelRoleSection[],
  role: string,
): ModelRolePresentation | undefined {
  return sections.flatMap(section => section.roles).find(p => p.role === role);
}

export function getModelRoleLabel(sections: ModelRoleSection[], role: string): string {
  return findRolePresentation(sections, role)?.label || role;
}

export function getModelRoleDescription(sections: ModelRoleSection[], role: string): string {
  return findRolePresentation(sections, role)?.description || role;
}

export function getModelRoleTooltip(
  sections: ModelRoleSection[],
  role: string,
  info: ModelRoleInfo,
): string {
  return [
    getModelRoleDescription(sections, role),
    info.unavailableReason || info.error,
    `Assignment: ${info.modelId || 'unassigned'}`,
  ].filter(Boolean).join('\n');
}

export function buildSyncedModelRoles(params: {
  assignments: Record<string, string>;
  configurableRoles: string[];
  resolvedRoleModels: Record<string, ModelRoleInfo>;
  modelConfigurationMode: ModelConfigurationMode;
  availableModels: AvailableModel[];
  discoveredModels: AvailableModel[];
}): Record<string, ModelRoleInfo> {
  const { assignments, configurableRoles, resolvedRoleModels, modelConfigurationMode, availableModels, discoveredModels } = params;
  const next: Record<string, ModelRoleInfo> = {};
  for (const role of configurableRoles) {
    const modelId = assignments[role];
    if (resolvedRoleModels[role]) {
      next[role] = { ...resolvedRoleModels[role], modelId };
      continue;
    }
    if (!modelId) {
      next[role] = {
        needsConfig: true,
        unavailableReason: `No ${modelConfigurationMode}-mode model is assigned to ${role}`,
      };
      continue;
    }
    const selectedModel = findAssignedModelInPools(modelId, availableModels, discoveredModels);
    if (!selectedModel) {
      next[role] = {
        modelId,
        model: modelId,
        needsConfig: true,
        unavailableReason: `Configured model ${modelId} is not present in this profile registry`,
      };
      continue;
    }
    next[role] = {
      modelId,
      provider: selectedModel.provider,
      model: selectedModel.model,
      capabilities: selectedModel.capabilities ?? [],
      adapters: selectedModel.adapters ?? [],
      baseModel: selectedModel.baseModel ?? undefined,
      temperature: Number(selectedModel.options?.temperature) || undefined,
    };
  }
  return next;
}

export function resolveLocalPresetModel(params: {
  role: string;
  targetMode: ModelConfigurationMode;
  localFamily?: '9b' | '35b';
  availableModels: AvailableModel[];
  modelCategories: ModelCategories;
  defaultRoleAssignments: Record<string, string>;
  cognitiveModeMappings: Record<string, Record<string, string | null | undefined>>;
}): string | undefined {
  const { role, targetMode, localFamily, availableModels, modelCategories, defaultRoleAssignments, cognitiveModeMappings } = params;
  const localPoolAll = [...modelCategories.local, ...availableModels].filter(m => isLocalProvider(m.provider));
  if (role === 'embedder') {
    const qwenCpuEmbedder = localPoolAll.find(m => m.provider === 'llama-cpp' && m.model === 'qwen3-embedding-0.6b');
    if (qwenCpuEmbedder) return qwenCpuEmbedder.id;
    const defaultEmbedder = localPoolAll.find(m => m.id === 'default.embedder' || m.aliases?.includes('default.embedder'));
    if (defaultEmbedder) return defaultEmbedder.id;
    return localPoolAll.find(m => isEmbedderOnlyModel(m))?.id;
  }
  const isRetired08b = (m: AvailableModel): boolean => m.model === 'environment-0.8b-base';
  const baseQwen35b = localPoolAll.find(
    m => m.provider === 'llama-cpp'
      && !isEmbedderOnlyModel(m)
      && !(m.adapters?.length || m.options?.lora?.length)
      && m.model === 'qwen4-35b-a3b',
  );
  const hasRegisteredQwen35b = Boolean(baseQwen35b) || localPoolAll.some(
    m => m.provider === 'llama-cpp' && !isEmbedderOnlyModel(m) && m.model === 'qwen4-35b-a3b',
  );
  const effectiveFamily: '9b' | '35b' = localFamily ?? (hasRegisteredQwen35b ? '35b' : '9b');

  const isRolledBackOrSuperseded = (m: AvailableModel): boolean =>
    m.metadata?.rolledBack === true
    || Boolean(typeof m.metadata?.rolledBackAt === 'string' && m.metadata.rolledBackAt.trim())
    || m.metadata?.lineageActive === false;

  if (effectiveFamily === '35b') {
    const activePersonaIds = [defaultRoleAssignments?.persona, cognitiveModeMappings?.dual?.persona]
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
    const standalonePersona35bLoras = availableModels.filter(
      m => m.provider === 'llama-cpp'
        && m.model === 'qwen4-35b-a3b'
        && !isRolledBackOrSuperseded(m)
        && !m.metadata?.specialist
        && typeof m.metadata?.trainingRunLabel === 'string'
        && m.metadata.trainingRunLabel.trim().length > 0,
    );
    const preferredPersona35b = standalonePersona35bLoras.find(
      m => activePersonaIds.includes(m.id) || (Array.isArray(m.aliases) && m.aliases.some(alias => activePersonaIds.includes(alias))),
    ) ?? standalonePersona35bLoras.at(-1);

    if (role === 'persona' || (targetMode === 'environment' && role === 'autonomy')) {
      return preferredPersona35b?.id ?? baseQwen35b?.id;
    }
    if (role === 'coder') {
      const activeCoderIds = [
        defaultRoleAssignments?.coder,
        cognitiveModeMappings?.[targetMode]?.coder,
        cognitiveModeMappings?.agent?.coder,
        cognitiveModeMappings?.dual?.coder,
      ].filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
      const coder35bLoras = availableModels.filter(
        m => m.provider === 'llama-cpp'
          && m.model === 'qwen4-35b-a3b'
          && !isRolledBackOrSuperseded(m)
          && Boolean(m.adapters?.length || m.options?.lora?.length)
          && (
            m.metadata?.specialist === 'coder'
            || m.metadata?.specialist === 'coding-agent'
            || (Array.isArray(m.roles) && m.roles.includes('coder') && !m.metadata?.specialist && !m.metadata?.trainingRunLabel)
          ),
      );
      const preferredCoder35b = coder35bLoras.find(
        m => activeCoderIds.includes(m.id)
          || (Array.isArray(m.aliases) && m.aliases.some(alias => activeCoderIds.includes(alias)))
          || m.metadata?.lineageActive === true,
      ) ?? coder35bLoras.at(-1);
      return preferredCoder35b?.id ?? baseQwen35b?.id;
    }
    return baseQwen35b?.id;
  }

  if (role === 'persona' || (targetMode === 'environment' && role === 'autonomy')) {
    const activePersonaIds = [defaultRoleAssignments?.persona, cognitiveModeMappings?.dual?.persona]
      .filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
    const standalonePersona9bLoras = availableModels.filter(
      m => m.provider === 'llama-cpp'
        && m.model === 'qwen3.5:9b'
        && !isRolledBackOrSuperseded(m)
        && !m.metadata?.specialist
        && typeof m.metadata?.trainingRunLabel === 'string'
        && m.metadata.trainingRunLabel.trim().length > 0,
    );
    const activePersonaLora = standalonePersona9bLoras.find(
      m => activePersonaIds.includes(m.id) || (Array.isArray(m.aliases) && m.aliases.some(alias => activePersonaIds.includes(alias))),
    );
    if (activePersonaLora) return activePersonaLora.id;
    const any9bPersonaLora = standalonePersona9bLoras.at(-1);
    if (any9bPersonaLora) return any9bPersonaLora.id;
  }
  const qwen9b = localPoolAll.find(
    m => m.provider === 'llama-cpp' && !isEmbedderOnlyModel(m) && !(m.adapters?.length || m.options?.lora?.length) && m.model === 'qwen3.5:9b',
  );
  if (qwen9b) return qwen9b.id;
  const primaryLlama = localPoolAll.find(
    m => m.provider === 'llama-cpp' && !isEmbedderOnlyModel(m) && !isRetired08b(m) && !(m.adapters?.length || m.options?.lora?.length),
  );
  if (primaryLlama) return primaryLlama.id;
  const defaultRoleModel = availableModels.find(
    m => m.id === `default.${role}` && isLocalProvider(m.provider) && !isEmbedderOnlyModel(m) && !isRetired08b(m),
  );
  if (defaultRoleModel) return defaultRoleModel.id;
  return localPoolAll.find(m => !isEmbedderOnlyModel(m) && !isRetired08b(m))?.id;
}

export function resolveRemotePresetModel(
  discoveredModels: AvailableModel[],
  remoteCategoryModels: AvailableModel[],
): string {
  const remoteCandidate = [...discoveredModels, ...remoteCategoryModels].find(
    m => m.provider === 'remote-server' || m.provider === 'runpod_serverless',
  );
  return remoteCandidate ? remoteCandidate.id : 'big-brother.gemini';
}

export function detectActiveModelPreset(params: {
  configurableRoles?: string[];
  roleAssignments: Record<string, string>;
  defaultRoleAssignments: Record<string, string>;
  cognitiveModeMappings: Record<string, Record<string, string | null | undefined>>;
  availableModels: AvailableModel[];
  discoveredModels: AvailableModel[];
  modelCategories: ModelCategories;
  backendAvailability: BackendAvailability;
  llmBackend: LLMBackendInfo | null;
}): string {
  const {
    configurableRoles = CONFIGURABLE_MODEL_ROLES,
    roleAssignments,
    defaultRoleAssignments,
    cognitiveModeMappings,
    availableModels,
    discoveredModels,
    modelCategories,
    backendAvailability,
    llmBackend,
  } = params;
  const checkRoles = configurableRoles.filter(role => role !== 'embedder' && Boolean(roleAssignments[role]));
  const isLocalAssignment = (role: string, id: string): boolean => {
    const m = findAssignedModelInPools(id, availableModels, discoveredModels);
    if (!m || !isLocalProvider(m.provider)) return false;
    return role === 'embedder' ? true : !isEmbedderOnlyModel(m);
  };
  const isLocalNonEmbedder = (id: string): boolean => isLocalAssignment('persona', id);

  const allAssignmentPairs: Array<[string, string]> = [];
  const collectAssignments = (mapping: Record<string, string | null | undefined> | undefined) => {
    if (!mapping) return;
    for (const [role, id] of Object.entries(mapping)) {
      if (role === 'description' || typeof id !== 'string' || !id) continue;
      allAssignmentPairs.push([role, id]);
    }
  };
  collectAssignments(defaultRoleAssignments);
  collectAssignments(roleAssignments);
  for (const modeOption of MODEL_CONFIGURATION_MODES) {
    collectAssignments(cognitiveModeMappings[modeOption.id]);
  }

  if (checkRoles.length === 0 && allAssignmentPairs.length === 0) return 'custom';
  const assigned = checkRoles.map(role => roleAssignments[role]);
  if (assigned.length > 0 && assigned.every(id => id === 'big-brother.codex' || (id === 'big-brother.configured' && backendAvailability.bigBrother.provider === 'codex'))) {
    return 'bb-codex';
  }
  if (assigned.length > 0 && assigned.every(id => id === 'big-brother.gemini' || (id === 'big-brother.configured' && backendAvailability.bigBrother.provider === 'gemini'))) {
    return 'bb-gemini';
  }
  if (
    allAssignmentPairs.length > 0
    && allAssignmentPairs.every(([role, id]) => isLocalAssignment(role, id))
    && !backendAvailability.bigBrother.enabled
    && llmBackend?.activeBackend !== 'remote'
  ) {
    const hasRegisteredQwen35b = [...modelCategories.local, ...availableModels].some(
      m => m.provider === 'llama-cpp' && !isEmbedderOnlyModel(m) && m.model === 'qwen4-35b-a3b',
    );
    const nonEmbedderModels = allAssignmentPairs
      .filter(([role]) => role !== 'embedder')
      .map(([, id]) => findAssignedModelInPools(id, availableModels, discoveredModels))
      .filter((m): m is AvailableModel => Boolean(m));
    if (hasRegisteredQwen35b && nonEmbedderModels.length > 0 && nonEmbedderModels.every(m => m.model === 'qwen3.5:9b')) {
      return 'local-9b';
    }
    return 'local';
  }
  if (assigned.some(id => isLocalNonEmbedder(id)) && assigned.some(id => !isLocalNonEmbedder(id))) {
    return 'hybrid';
  }
  return 'custom';
}
