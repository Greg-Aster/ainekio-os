<script lang="ts">
  import {
    adapterChoiceForAssignment,
    modelAdapterLabel,
    modelChoiceForAssignment,
  } from '../../lib/client/model-role-presentation';
  import { getModelRoleTooltip } from './model-routing';
  import {
    MODEL_CONFIGURATION_MODES,
    type BaseModelChoice,
    type ModelConfigurationMode,
    type ModelPresetId,
    type ModelRoleInfo,
    type ModelRoleSection,
    type WorkflowModelSummary,
  } from './types';

  export let hasModelRegistry = false;
  export let loadingModelRegistry = false;
  export let savingModelRole: string | null = null;
  export let modelConfigurationMode: ModelConfigurationMode = 'dual';
  export let modelConfigurationError = '';
  export let modelConfigurationNotice = '';
  export let activePreset = 'custom';
  export let modelRoleSections: ModelRoleSection[] = [];
  export let modelRoles: Record<string, ModelRoleInfo> = {};
  export let roleAssignments: Record<string, string> = {};
  export let loraEnabled: Record<string, boolean> = {};
  export let baseModelChoices: BaseModelChoice[] = [];
  export let workflowModels: WorkflowModelSummary[] = [];
  export let isOwnerAccess = false;
  export let canWriteAccess = true;
  export let graphEditorUrl = '?workspace=graph-editor';

  export let onApplyModelPreset: (preset: ModelPresetId) => void;
  export let onSelectMode: (event: Event) => void;
  export let onSelectBaseModel: (role: string, key: string) => Promise<void>;
  export let onToggleRoleLora: (role: string, checked: boolean, choice: BaseModelChoice) => Promise<void>;
  export let onAssignModelToRole: (role: string, modelId: string) => Promise<void>;
  export let onRefreshRegistry: () => void;

  const presetButtons: Array<{ id: ModelPresetId; label: string; title: string }> = [
    {
      id: 'local',
      label: 'Local',
      title: 'Run all roles on local llama.cpp (unified Qwen4-35B-A3B with Persona/Tool-Loop LoRAs, falling back to Qwen3.5-9B on single-GPU hosts)',
    },
    {
      id: 'local-9b',
      label: '9B',
      title: 'Run all roles on local llama.cpp Qwen3.5-9B (single-GPU fallback with Persona/Tool-Loop LoRAs)',
    },
    {
      id: 'hybrid',
      label: 'Hybrid',
      title: 'Hybrid: Remote compute node / warm BB-Gemini ACP with local Qwen4-35B-A3B fallback',
    },
    {
      id: 'bb-codex',
      label: 'BB-Codex',
      title: 'Route roles to Big Brother Codex (gpt-6.2-sol, xhigh)',
    },
    {
      id: 'bb-gemini',
      label: 'BB-Gemini',
      title: 'Route all roles to warm BB-Gemini ACP server on your paid Google subscription (gemini-4-hydrogen-low)',
    },
  ];
</script>

<!-- 2. Cognitive Role & Model Routing (Hybrid Local Q6A + Remote/Cloud) -->
{#if hasModelRegistry || loadingModelRegistry || modelConfigurationError}
  <div class="flex items-center gap-2 pt-1 font-semibold text-xs text-gray-500 dark:text-gray-400 uppercase tracking-wide">
    <span class="text-base">🧭</span>
    <span class="flex-1">Cognitive Role Routing</span>
  </div>

  <div class="border border-black/10 dark:border-white/10 rounded-lg p-3 bg-white dark:bg-gray-800 flex flex-col gap-2">
    <div class="grid grid-cols-5 gap-1 p-1 rounded-lg bg-black/5 dark:bg-white/5" role="group" aria-label="Backend model presets">
      {#each presetButtons as preset (preset.id)}
        <button
          type="button"
          class="py-1 px-1 rounded text-[0.65rem] font-semibold transition-all cursor-pointer border-0 truncate {activePreset === preset.id ? 'bg-violet-600 text-white shadow-sm' : 'bg-transparent text-gray-600 dark:text-gray-300 hover:bg-black/5 dark:hover:bg-white/5'}"
          disabled={loadingModelRegistry || Boolean(savingModelRole) || !isOwnerAccess}
          on:click={() => onApplyModelPreset(preset.id)}
          title={preset.title}
        >
          {preset.label}
        </button>
      {/each}
    </div>

    <div class="rounded-md border border-black/10 dark:border-white/10 bg-black/[0.03] dark:bg-white/[0.03] px-2 py-1.5">
      <label
        for="model-configuration-mode"
        class="flex items-center justify-between gap-2 text-[0.6875rem] text-gray-500 dark:text-gray-400"
        title="View configured workflow nodes and edit their role defaults."
      >
        <span class="font-medium shrink-0">Routing profile</span>
        <select
          id="model-configuration-mode"
          class="min-w-0 flex-1 rounded border border-gray-300 dark:border-white/15 bg-white dark:bg-gray-900 px-1.5 py-0.5 text-[0.6875rem] font-medium text-gray-800 dark:text-gray-100"
          value={modelConfigurationMode}
          on:change={onSelectMode}
          disabled={loadingModelRegistry || Boolean(savingModelRole)}
        >
          {#each MODEL_CONFIGURATION_MODES as mode}
            <option value={mode.id}>{mode.label}</option>
          {/each}
        </select>
      </label>
    </div>

    {#if loadingModelRegistry}
      <div class="px-1 py-0.5 text-[0.6875rem] text-gray-400">Loading mappings…</div>
    {/if}
    {#if modelConfigurationError}
      <div class="rounded border border-red-500/30 bg-red-500/10 px-2 py-1 text-[0.6875rem] text-red-600 dark:text-red-300" role="alert">
        {modelConfigurationError}
      </div>
    {:else if modelConfigurationNotice}
      <div class="rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-[0.6875rem] text-emerald-700 dark:text-emerald-300" role="status">
        {modelConfigurationNotice}
      </div>
    {/if}

    {#each modelRoleSections as section}
      <div class="flex flex-col gap-1">
        {#if section.label}
          <div class="flex items-center gap-1 px-1 pt-1 text-[0.68rem] font-semibold uppercase tracking-wide text-gray-500 dark:text-gray-400" title={section.description}>
            <span>{section.label}</span>
          </div>
        {/if}
        {#each section.roles as presentation}
          {@const role = presentation.role}
          {@const info = modelRoles[role]}
          {#if info}
            {@const choice = modelChoiceForAssignment(baseModelChoices, roleAssignments[role])}
            {@const adapter = choice && adapterChoiceForAssignment(choice, roleAssignments[role])}
            {@const useLora = loraEnabled[role] ?? Boolean(adapter)}
            <div class="flex flex-col items-stretch min-w-0 gap-1 py-1 px-1 rounded-md">
              <div class="flex items-center justify-between gap-1.5 min-w-0">
                <span class="text-gray-600 dark:text-gray-300 text-xs font-medium" title={presentation.description}>{presentation.label}</span>
                {#if info.provider}
                  <span class="text-[0.6rem] px-1.5 py-0.2 rounded bg-black/5 dark:bg-white/10 text-gray-500 dark:text-gray-400 font-mono">
                    {info.provider}
                  </span>
                {/if}
              </div>
              <div class="flex min-w-0 items-center gap-2">
                <select
                  class="text-gray-900 dark:text-gray-100 font-mono text-[0.7rem] font-medium bg-transparent border border-gray-200 dark:border-gray-700 rounded-md px-2 py-1 cursor-pointer flex-1 min-w-0 disabled:opacity-50 disabled:cursor-not-allowed"
                  aria-label={`Model for ${presentation.label}`}
                  title={getModelRoleTooltip(modelRoleSections, role, info)}
                  value={choice?.key || ''}
                  disabled={loadingModelRegistry || Boolean(savingModelRole) || !canWriteAccess}
                  on:change={async event => {
                    const input = event.currentTarget;
                    await onSelectBaseModel(role, input.value);
                    input.value = modelChoiceForAssignment(baseModelChoices, roleAssignments[role])?.key || '';
                  }}
                >
                  <option value="" disabled>Select model…</option>
                  {#each baseModelChoices as model (model.key)}
                    <option value={model.key}>
                      {model.label}{model.provider === 'big-brother' ? '' : ` · ${model.provider === 'llama-cpp' ? 'llama.cpp' : model.provider}`}
                      {baseModelChoices.some(other => other.key !== model.key && other.model === model.model && other.provider === model.provider) ? ` · ${model.endpoint}` : ''}
                    </option>
                  {/each}
                </select>
                <label class="flex shrink-0 items-center gap-1 text-[0.6875rem] text-gray-600 dark:text-gray-300">
                  <input
                    type="checkbox"
                    aria-label={`Use LoRA for ${presentation.label}`}
                    checked={useLora}
                    disabled={!choice?.adapters.length || loadingModelRegistry || Boolean(savingModelRole) || !canWriteAccess}
                    on:change={async event => {
                      const input = event.currentTarget;
                      if (choice) await onToggleRoleLora(role, input.checked, choice);
                      const savedChoice = modelChoiceForAssignment(baseModelChoices, roleAssignments[role]);
                      input.checked = loraEnabled[role] ?? Boolean(savedChoice && adapterChoiceForAssignment(savedChoice, roleAssignments[role]));
                    }}
                  />
                  LoRA
                </label>
              </div>
              {#if useLora && choice}
                <select
                  class="text-gray-900 dark:text-gray-100 font-mono text-[0.7rem] font-medium bg-transparent border border-gray-200 dark:border-gray-700 rounded-md px-2 py-1 cursor-pointer w-full disabled:opacity-50 disabled:cursor-not-allowed"
                  aria-label={`LoRA for ${presentation.label}`}
                  value={adapter?.id || ''}
                  disabled={loadingModelRegistry || Boolean(savingModelRole) || !canWriteAccess}
                  on:change={async event => {
                    const input = event.currentTarget;
                    await onAssignModelToRole(role, input.value);
                    const savedChoice = modelChoiceForAssignment(baseModelChoices, roleAssignments[role]);
                    input.value = savedChoice && adapterChoiceForAssignment(savedChoice, roleAssignments[role])?.id || '';
                  }}
                >
                  <option value="" disabled>Select LoRA…</option>
                  {#each choice.adapters as option (option.id)}
                    <option value={option.id}>{modelAdapterLabel(option)}</option>
                  {/each}
                </select>
              {/if}
              {#if info.needsConfig || info.error}
                <span class="text-[0.6875rem] text-red-500" role="alert">{info.unavailableReason || info.error}</span>
              {/if}
            </div>
          {/if}
        {/each}
      </div>
    {/each}

    <div class="flex items-center justify-between pt-1 border-t border-black/5 dark:border-white/10 text-[0.6875rem] text-gray-400">
      {#if isOwnerAccess}
        <a href={graphEditorUrl} target="_blank" rel="noopener noreferrer" class="underline">Inspect workflow roles</a>
      {:else}
        <span></span>
      {/if}
      <button type="button" class="underline bg-transparent border-0 p-0 cursor-pointer text-gray-400" on:click={onRefreshRegistry} disabled={loadingModelRegistry}>Refresh</button>
    </div>
    {#each workflowModels as workflow (workflow.key)}
      {#if workflow.error}
        <div class="px-2 py-1 text-[0.6875rem] text-red-300" role="alert">{workflow.name}: {workflow.error}</div>
      {/if}
      {#each workflow.models.filter(binding => binding.error || binding.selection === 'runtime-role') as binding (binding.nodeId)}
        <div class="px-2 py-1 text-[0.6875rem] text-gray-400" class:text-red-300={Boolean(binding.error)}>
          {workflow.name} · {binding.label}: {binding.error || 'role supplied at runtime'}
        </div>
      {/each}
    {/each}
  </div>
{/if}
