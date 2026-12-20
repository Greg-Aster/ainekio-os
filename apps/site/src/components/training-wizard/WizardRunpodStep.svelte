<script lang="ts">
  import { RUNPOD_GPU_TYPES, type RunpodConfig } from './types';

  export let runpodConfig: RunpodConfig;
  export let customGpuType: string;
  export let useCustomGpu: boolean;
  export let runpodConfigError: string;
  export let runpodConfigLoaded: boolean;
  export let savedRunpodKeyPreview: string;
  export let validatingRunpod: boolean;
  export let runpodValid: boolean;
  export let loadRunpodConfig: () => void | Promise<void>;
  export let validateRunpod: () => void | Promise<void>;
  export let handleRunpodApiKeyInput: () => void;
  export let handleTemplateIdInput: () => void;
  export let handleGpuTypeChange: () => void;
  export let handleCustomGpuInput: () => void;
</script>

<div>
  <p class="text-base text-gray-500 mb-8 text-center">
    Configure your RunPod credentials for cloud training. Don't have an account?
    <a href="https://runpod.io" target="_blank" rel="noopener noreferrer" class="text-emerald-500 hover:underline">Sign up here</a>
  </p>
  {#if runpodConfigError}
    <div class="banner banner-error mb-6" role="alert">
      <p>{runpodConfigError}</p>
      <button type="button" class="btn-secondary mt-2" on:click={loadRunpodConfig}>Retry saved RunPod configuration</button>
    </div>
  {/if}

  {#if runpodConfigLoaded}
    <div class="banner banner-success mb-6 flex items-center gap-3">
      <span class="text-xl font-bold">✓</span>
      <span>RunPod configuration auto-loaded from your saved settings</span>
    </div>
  {/if}

  <form class="max-w-[600px] mx-auto" on:submit|preventDefault={validateRunpod}>
    <div class="form-group">
      <label class="form-label" for="apiKey">RunPod API Key *</label>
      <input
        type="password"
        id="apiKey"
        class="input-field"
        bind:value={runpodConfig.apiKey}
        on:input={handleRunpodApiKeyInput}
        placeholder={runpodConfigLoaded
          ? (savedRunpodKeyPreview ? `Saved key (${savedRunpodKeyPreview}) — leave blank to reuse` : 'Saved RunPod key on server — leave blank to reuse')
          : 'Enter your RunPod API key'}
        required={!runpodConfigLoaded}
      />
      <small class="block mt-2 text-sm text-gray-500">Get your API key from the <a href="https://www.runpod.io/console/user/settings" target="_blank" rel="noopener noreferrer" class="text-emerald-500 hover:underline">RunPod Dashboard</a></small>
    </div>

    <div class="form-group">
      <label class="form-label" for="templateId">Template ID</label>
      <input
        type="text"
        id="templateId"
        class="input-field"
        bind:value={runpodConfig.templateId}
        on:input={handleTemplateIdInput}
        placeholder="metahuman-runpod-trainer"
      />
      <small class="block mt-2 text-sm text-gray-500">Uses <code class="bg-black/20 px-1.5 py-0.5 rounded text-xs font-mono">docker.io/gregoryaster/metahuman-runpod-trainer:v3-xformers-5090</code></small>
    </div>

    <div class="form-group">
      <label class="form-label" for="gpuType">Preferred GPU Type</label>
      <select id="gpuType" class="select-field w-full" bind:value={runpodConfig.gpuType} on:change={handleGpuTypeChange}>
        {#each RUNPOD_GPU_TYPES as gpu}
          <option value={gpu.value}>{gpu.label}</option>
        {/each}
        <option value="custom">Custom GPU Type...</option>
      </select>
      <small class="block mt-2 text-sm text-gray-500">Higher-end GPUs are faster but more expensive. <a href="https://docs.runpod.io/references/gpu-types" target="_blank" rel="noopener noreferrer" class="text-emerald-500 hover:underline">View all GPU types</a></small>
    </div>

    {#if useCustomGpu}
      <div class="form-group">
        <label class="form-label" for="customGpuType">Custom GPU Type</label>
        <input
          type="text"
          id="customGpuType"
          class="input-field"
          bind:value={customGpuType}
          placeholder="e.g., NVIDIA L40S"
          on:input={handleCustomGpuInput}
        />
        <small class="block mt-2 text-sm text-gray-500">Enter the exact GPU name as it appears in RunPod</small>
      </div>
    {/if}

    <button type="submit" class="btn-primary w-full py-4 text-base" disabled={validatingRunpod || (!runpodConfig.apiKey && !runpodConfigLoaded)}>
      {#if validatingRunpod}
        Validating...
      {:else if runpodValid}
        ✅ Valid - Continue
      {:else}
        Validate API Key
      {/if}
    </button>
  </form>
</div>
