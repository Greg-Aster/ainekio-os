import {
  getModelRoleLabel,
  isEmbedderOnlyModel,
  resolveLocalPresetModel,
  resolveRemotePresetModel,
} from './model-routing';
import { isModelConfigurationMode } from './status-helpers';
import {
  MODEL_CONFIGURATION_MODES,
  type ApiFetchFn,
  type AvailableModel,
  type LLMBackendInfo,
  type ModelCategories,
  type ModelConfigurationMode,
  type ModelPresetId,
  type ModelRoleInfo,
  type ModelRoleSection,
  type ReadJsonFn,
  type WorkflowModelSummary,
} from './types';

export async function fetchModelRegistryForMode(params: {
  apiFetch: ApiFetchFn;
  readJson: ReadJsonFn;
  mode: ModelConfigurationMode;
  signal: AbortSignal;
}): Promise<{
  availableModels: AvailableModel[];
  resolvedRoleModels: Record<string, ModelRoleInfo>;
  workflowModels: WorkflowModelSummary[];
  roleAssignments: Record<string, string>;
  defaultRoleAssignments: Record<string, string>;
  cognitiveModeMappings: Record<string, Record<string, string | null | undefined>>;
  modelCategories?: ModelCategories;
}> {
  const queryParams = `?cognitiveMode=${encodeURIComponent(params.mode)}&_t=${Date.now()}`;
  const response = await params.apiFetch(`/api/model-registry${queryParams}`, {
    cache: 'no-store',
    signal: params.signal,
  });
  const data = await params.readJson(response);
  if (!response.ok || !data?.success) {
    throw new Error(data?.error || `Failed to load ${params.mode}-mode model assignments (HTTP ${response.status})`);
  }
  return {
    availableModels: data.availableModels || [],
    resolvedRoleModels: data.resolvedRoles || {},
    workflowModels: data.workflowModels || [],
    roleAssignments: { ...(data.roleAssignments || {}) },
    defaultRoleAssignments: data.defaults && typeof data.defaults === 'object' ? { ...data.defaults } : {},
    cognitiveModeMappings: data.cognitiveModeMappings && typeof data.cognitiveModeMappings === 'object'
      ? { ...data.cognitiveModeMappings }
      : {},
    modelCategories: data.modelCategories
      ? {
          local: data.modelCategories.local || [],
          remote: data.modelCategories.remote || [],
          bigBrother: data.modelCategories.bigBrother || [],
        }
      : undefined,
  };
}

export async function executeApplyModelPreset(params: {
  preset: ModelPresetId;
  mode: ModelConfigurationMode;
  configurableRoles: string[];
  modelRoleSections: ModelRoleSection[];
  availableModels: AvailableModel[];
  discoveredModels: AvailableModel[];
  modelCategories: ModelCategories;
  roleAssignments: Record<string, string>;
  defaultRoleAssignments: Record<string, string>;
  cognitiveModeMappings: Record<string, Record<string, string | null | undefined>>;
  llmBackend: LLMBackendInfo | null;
  apiFetch: ApiFetchFn;
  readJson: ReadJsonFn;
}): Promise<string> {
  const {
    preset,
    mode,
    configurableRoles,
    modelRoleSections,
    availableModels,
    discoveredModels,
    modelCategories,
    roleAssignments,
    defaultRoleAssignments,
    cognitiveModeMappings,
    llmBackend,
    apiFetch,
    readJson,
  } = params;

  const allRoles = Array.from(new Set([
    ...configurableRoles,
    ...modelRoleSections.flatMap(section => section.roles.map(r => r.role)),
    'fallback',
  ]));
  const isLocalFamilyPreset = preset === 'local' || preset === 'local-35b' || preset === 'local-9b';
  const hasRegisteredQwen35b = [...modelCategories.local, ...availableModels].some(
    m => m.provider === 'llama-cpp' && !isEmbedderOnlyModel(m) && m.model === 'qwen4-35b-a3b',
  );
  const localFamily: '9b' | '35b' = preset === 'local-35b'
    ? '35b'
    : preset === 'local-9b'
      ? '9b'
      : (hasRegisteredQwen35b ? '35b' : '9b');
  const targetRoles = isLocalFamilyPreset ? allRoles : allRoles.filter(role => role !== 'embedder');
  const resolveLocal = (role: string, targetMode: ModelConfigurationMode, fam?: '9b' | '35b') =>
    resolveLocalPresetModel({
      role,
      targetMode,
      localFamily: fam,
      availableModels,
      modelCategories,
      defaultRoleAssignments,
      cognitiveModeMappings,
    });

  if (isLocalFamilyPreset) {
    const defaultPlan: Array<{ role: string; modelId: string }> = [];
    const modePlan: Array<{ role: string; modelId: string; mode: ModelConfigurationMode }> = [];
    for (const role of targetRoles) {
      const label = getModelRoleLabel(modelRoleSections, role);
      const defaultModelId = resolveLocal(role, 'dual', localFamily);
      if (!defaultModelId) {
        throw new Error(
          localFamily === '35b'
            ? `No local Qwen4-35B-A3B model is registered for role "${label}"`
            : `No local model is registered for role "${label}"`,
        );
      }
      defaultPlan.push({ role, modelId: defaultModelId });
    }
    for (const modeOption of MODEL_CONFIGURATION_MODES) {
      for (const role of targetRoles) {
        const label = getModelRoleLabel(modelRoleSections, role);
        const targetModelId = resolveLocal(role, modeOption.id, localFamily);
        if (!targetModelId) {
          throw new Error(
            localFamily === '35b'
              ? `No local Qwen4-35B-A3B model is registered for role "${label}" in ${modeOption.label} mode`
              : `No local model is registered for role "${label}" in ${modeOption.label} mode`,
          );
        }
        modePlan.push({ role, modelId: targetModelId, mode: modeOption.id });
      }
    }

    const targetLlamaModel = localFamily === '35b' ? 'qwen4-35b-a3b' : 'qwen3.5:9b';
    const needsBackendSwitch = Boolean(llmBackend && llmBackend.activeBackend === 'remote');
    const needsLlamaDefaultUpdate = Boolean(
      llmBackend?.llamaCpp?.configured
      && (localFamily === '35b' || llmBackend?.llamaCpp?.model === 'qwen4-35b-a3b')
      && llmBackend?.llamaCpp?.model !== targetLlamaModel,
    );
    if (needsBackendSwitch || needsLlamaDefaultUpdate) {
      const backendPayload: Record<string, any> = needsBackendSwitch
        ? { activeBackend: 'llama-cpp', preferredLocalBackend: 'llama-cpp' }
        : {};
      if (needsLlamaDefaultUpdate) {
        backendPayload.llamaCpp = { model: targetLlamaModel, contextWindow: localFamily === '35b' ? 32768 : 262144 };
      }
      const backendRes = await apiFetch('/api/llm-backend/config', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(backendPayload),
      });
      const backendData = await readJson(backendRes);
      if (!backendRes.ok || backendData?.success === false) {
        throw new Error(backendData?.error || `Failed to switch default backend to llama.cpp (HTTP ${backendRes.status})`);
      }
    }

    const bbDisableRes = await apiFetch('/api/big-brother-config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled: false }),
    });
    const bbDisableData = await readJson(bbDisableRes);
    if (!bbDisableRes.ok || bbDisableData?.success === false) {
      throw new Error(bbDisableData?.error || `Failed to disable Big Brother (HTTP ${bbDisableRes.status})`);
    }

    const bbStopRes = await apiFetch('/api/big-brother-status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'stop' }),
    });
    const bbStopData = await readJson(bbStopRes);
    if (!bbStopRes.ok || bbStopData?.success === false) {
      throw new Error(bbStopData?.error || `Failed to stop Big Brother session (HTTP ${bbStopRes.status})`);
    }

    for (const { role, modelId } of defaultPlan) {
      const response = await apiFetch('/api/model-registry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role, modelId }),
      });
      const result = await readJson(response);
      if (!response.ok || !result?.success) {
        throw new Error(result?.error || `Failed to assign default ${role} (HTTP ${response.status})`);
      }
    }
    for (const { role, modelId, mode: targetMode } of modePlan) {
      const response = await apiFetch('/api/model-registry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role, modelId, cognitiveMode: targetMode }),
      });
      const result = await readJson(response);
      if (!response.ok || !result?.success) {
        throw new Error(result?.error || `Failed to assign ${role} for ${targetMode} (HTTP ${response.status})`);
      }
    }
  } else {
    const hybridRemoteTarget = preset === 'hybrid'
      ? resolveRemotePresetModel(discoveredModels, modelCategories.remote)
      : undefined;
    if (preset === 'bb-codex' || preset === 'bb-gemini' || hybridRemoteTarget === 'big-brother.gemini') {
      const bbPayload = preset === 'bb-codex'
        ? { enabled: true, provider: 'codex', model: 'gpt-6.2-sol', reasoningEffort: 'xhigh' }
        : { enabled: true, provider: 'gemini', model: 'gemini-4-hydrogen-low', reasoningEffort: 'low' };
      const bbRes = await apiFetch('/api/big-brother-config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bbPayload),
      });
      const bbData = await readJson(bbRes);
      if (!bbRes.ok || !bbData?.success) {
        throw new Error(bbData?.error || `Failed to update Big Brother provider configuration (HTTP ${bbRes.status})`);
      }
    }

    for (const role of targetRoles) {
      const targetModelId = preset === 'hybrid'
        ? (hybridRemoteTarget || resolveLocal(role, mode))
        : preset === 'bb-codex'
          ? 'big-brother.codex'
          : 'big-brother.gemini';
      if (!targetModelId || roleAssignments[role] === targetModelId) continue;
      const response = await apiFetch('/api/model-registry', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ role, modelId: targetModelId, cognitiveMode: mode }),
      });
      const result = await readJson(response);
      if (!response.ok || !result?.success) {
        throw new Error(result?.error || `Failed to assign ${role} (HTTP ${response.status})`);
      }
    }
  }

  const presetLabel = preset === 'local'
    ? 'Local (all cognitive modes)'
    : preset === 'local-35b'
      ? 'Local 35B (Qwen4-35B-A3B across all cognitive modes)'
      : preset === 'local-9b'
        ? 'Local 9B (Qwen3.5-9B across all cognitive modes)'
        : preset === 'hybrid'
          ? 'Hybrid (Remote / BB-Gemini ACP)'
          : preset === 'bb-codex'
            ? 'BB-Codex'
            : 'BB-Gemini';
  return preset === 'local'
    ? 'Local preset applied across all cognitive modes; Big Brother escalation disabled.'
    : preset === 'local-35b'
      ? 'Local 35B (Qwen4-35B-A3B) preset applied across all cognitive modes; Big Brother escalation disabled.'
      : preset === 'local-9b'
        ? 'Local 9B (Qwen3.5-9B) preset applied across all cognitive modes; Big Brother escalation disabled.'
        : `${presetLabel} preset loaded for ${MODEL_CONFIGURATION_MODES.find(item => item.id === mode)?.label || mode}.`;
}

export async function executeAssignModelToRole(params: {
  role: string;
  modelId: string;
  modeCandidate: string;
  baseDefinition?: AvailableModel;
  modelRoleSections: ModelRoleSection[];
  apiFetch: ApiFetchFn;
  readJson: ReadJsonFn;
}): Promise<string> {
  const { role, modeCandidate, baseDefinition, modelRoleSections, apiFetch, readJson } = params;
  if (!isModelConfigurationMode(modeCandidate)) {
    throw new Error(`Unsupported model configuration mode: ${modeCandidate}`);
  }
  let targetModelId = params.modelId;
  if (baseDefinition) {
    const registration = await apiFetch('/api/model-registry', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ operation: 'register', model: baseDefinition }),
    });
    const registered = await readJson(registration);
    if (!registration.ok || !registered?.success) {
      throw new Error(registered?.error || `Failed to register base model (HTTP ${registration.status})`);
    }
    targetModelId = registered.modelId;
  }
  const response = await apiFetch('/api/model-registry', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role, modelId: targetModelId, cognitiveMode: modeCandidate }),
  });
  const result = await readJson(response);
  if (!response.ok || !result?.success) {
    throw new Error(result?.error || `Failed to save model assignment (HTTP ${response.status})`);
  }
  const roleLabel = getModelRoleLabel(modelRoleSections, role);
  const modeLabel = MODEL_CONFIGURATION_MODES.find(item => item.id === modeCandidate)?.label || modeCandidate;
  return `${roleLabel} saved for ${modeLabel}.`;
}
