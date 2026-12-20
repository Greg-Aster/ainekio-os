<script lang="ts">
  import type { TrainingStreamConnectionState } from '../../lib/stores/training-stream';
  import type { MonitoringRead, WizardStep } from './types';

  export let currentStep: WizardStep;
  export let stepTitle: string;
  export let error: string;
  export let streamError: string;
  export let streamConnection: TrainingStreamConnectionState;
  export let monitoringErrors: Partial<Record<MonitoringRead, string>>;
  export let clearError: () => void;
  export let reconnectTrainingStream: () => void;
  export let retryMonitoringReads: () => void | Promise<void>;
</script>

<!-- Progress Indicator -->
<div class="flex justify-between mb-8 px-4">
  {#each [1, 2, 3, 4, 5] as step}
    <div class="flex flex-col items-center gap-2 flex-1 relative {step < 5 ? 'after:content-[\'\'] after:absolute after:top-4 after:left-1/2 after:w-full after:h-0.5 after:bg-gray-700 after:-z-10' : ''}">
      <div class="w-8 h-8 rounded-full flex items-center justify-center font-bold text-sm border-2
        {currentStep === step ? 'bg-emerald-600 border-emerald-600 text-white' : currentStep > step ? 'bg-emerald-600 border-emerald-600' : 'bg-gray-900 border-gray-700'}">
        {#if currentStep > step}
          <span class="text-white">✓</span>
        {:else}
          {step}
        {/if}
      </div>
      <div class="text-xs {currentStep === step ? 'text-white font-semibold' : 'text-gray-500'}">
        {#if step === 1}Method
        {:else if step === 2}RunPod
        {:else if step === 3}Dataset
        {:else if step === 4}Config
        {:else}Launch
        {/if}
      </div>
    </div>
  {/each}
</div>

<!-- Step Title -->
<h2 class="text-2xl font-bold mb-4 text-center text-gray-900 dark:text-gray-100">{stepTitle}</h2>

<!-- Error Display -->
{#if error}
  <div class="banner banner-error mb-6 flex items-center gap-3">
    <span class="text-xl">⚠️</span>
    <span class="flex-1">{error}</span>
    <button class="bg-transparent border-0 text-red-300 text-xl cursor-pointer p-1 hover:text-white" on:click={clearError}>✕</button>
  </div>
{/if}

{#if streamError}
  <div class="banner banner-error mb-6" role="alert">
    <p>{streamError}</p>
    <div class="flex gap-2 mt-2">
      {#if streamConnection === 'error'}
        <button type="button" class="btn-secondary" on:click={reconnectTrainingStream}>Reconnect stream</button>
      {/if}
      <button type="button" class="btn-secondary" on:click={retryMonitoringReads}>Refresh monitoring</button>
    </div>
  </div>
{/if}

{#if Object.keys(monitoringErrors).length > 0}
  <div class="banner banner-error mb-6" role="alert">
    <p>Some training observations could not be refreshed. Displayed observations may be from the last successful read.</p>
    {#each Object.entries(monitoringErrors) as [kind, message]}
      <p>{kind}: {message}</p>
    {/each}
    <button type="button" class="btn-secondary mt-2" on:click={retryMonitoringReads}>Retry monitoring reads</button>
  </div>
{/if}
