<script lang="ts">
  import type { TrainingTarget } from '@metahuman/core/training-schema';
  import type { DatasetStats, RunpodConfig, TrainingConfig, TrainingMethod } from './types';

  export let selectedMethod: TrainingMethod;
  export let trainingTarget: TrainingTarget;
  export let trainingConfig: TrainingConfig;
  export let datasetStats: DatasetStats | null;
  export let useCustomGpu: boolean;
  export let customGpuType: string;
  export let runpodConfig: RunpodConfig;
  export let launching: boolean;
  export let trainingPid: number | null;
  export let username: string;
  export let copyNotice: string;
  export let prevStep: () => void;
  export let launchTraining: () => void | Promise<void>;
  export let copyTerminalCommand: (command: string) => void | Promise<void>;
</script>

<div class="max-w-[600px] mx-auto bg-gray-900 border-2 border-emerald-600 rounded-2xl p-8">
  <h3 class="text-2xl text-center mb-6 text-gray-100">Ready to Start Training?</h3>

  <div class="flex flex-col gap-4 mb-8">
    <div class="flex justify-between p-3 bg-gray-950 rounded-lg">
      <span class="font-semibold text-gray-100">Method:</span>
      <span class="text-gray-400">
        {#if selectedMethod === 'local-lora'}Local LoRA Training
        {:else if selectedMethod === 'remote-lora'}Remote LoRA Training
        {:else}Full Fine-Tuning
        {/if}
      </span>
    </div>

    <div class="flex justify-between p-3 bg-gray-950 rounded-lg">
      <span class="font-semibold text-gray-100">Target:</span>
      <span class="text-gray-400">
        {#if trainingTarget === 'ollama'}🦙 Ollama (GGUF)
        {:else}llama.cpp (GGUF)
        {/if}
      </span>
    </div>

    <div class="flex justify-between p-3 bg-gray-950 rounded-lg">
      <span class="font-semibold text-gray-100">Model:</span>
      <span class="text-gray-400">{trainingConfig.base_model}</span>
    </div>

    <div class="flex justify-between p-3 bg-gray-950 rounded-lg">
      <span class="font-semibold text-gray-100">Dataset:</span>
      <span class="text-gray-400">
        {datasetStats ? datasetStats.selection.trainingSamples.toLocaleString() : 'N/A'} eligible training samples
      </span>
    </div>

    <div class="flex justify-between p-3 bg-gray-950 rounded-lg">
      <span class="font-semibold text-gray-100">Epochs:</span>
      <span class="text-gray-400">{trainingConfig.num_train_epochs}</span>
    </div>

    {#if selectedMethod !== 'local-lora'}
      <div class="flex justify-between p-3 bg-gray-950 rounded-lg">
        <span class="font-semibold text-gray-100">GPU:</span>
        <span class="text-gray-400">{useCustomGpu ? customGpuType : runpodConfig.gpuType}</span>
      </div>

      <p class="text-sm text-gray-500">Time and RunPod charges depend on the selected model, GPU, context and dataset. Review the provider rate before launching.</p>
    {/if}
  </div>

  <div class="flex gap-4">
    <button class="btn-secondary flex-1 py-4" on:click={prevStep}>
      ← Back to Config
    </button>
    <button class="btn-primary flex-1 py-4 bg-emerald-600 hover:bg-emerald-700" on:click={launchTraining} disabled={launching || Boolean(trainingPid)}>
      {#if launching}
        🚀 Launching...
      {:else}
        🚀 Start Training
      {/if}
    </button>
  </div>

  <!-- Terminal Command Option -->
  <details class="mt-6 border border-gray-700 rounded-lg overflow-hidden">
    <summary class="p-4 bg-gray-950 cursor-pointer font-semibold text-gray-500 hover:bg-gray-900 hover:text-white transition-colors">💻 Run from Terminal Instead</summary>
    <div class="p-4 bg-gray-900">
      <p class="text-sm text-gray-500 m-0 mb-4">
        Choose a training mode and copy the command to run in a separate terminal.
      </p>

      <h4 class="text-base font-semibold text-gray-100 mt-5 mb-1">🚀 Full Cycle (RunPod - Remote GPU)</h4>
      <p class="text-sm text-gray-500 m-0 mb-2">Complete LoRA training on RunPod cloud GPU. Best for full training runs.</p>
      <div class="flex items-center gap-3 bg-black border border-gray-700 rounded-lg p-3 mb-3">
        <code class="flex-1 font-mono text-sm text-green-400 break-all">pnpm exec tsx brain/training/personalization/full-cycle.ts --username {username || 'YOUR_USERNAME'}</code>
        <button type="button" class="btn-primary btn-sm whitespace-nowrap" on:click={() => copyTerminalCommand(`pnpm exec tsx brain/training/personalization/full-cycle.ts --username ${username || 'YOUR_USERNAME'}`)}>📋 Copy</button>
      </div>

      <h4 class="text-base font-semibold text-gray-100 mt-5 mb-1">🖥️ Full Cycle Local (Local GPU)</h4>
      <p class="text-sm text-gray-500 m-0 mb-2">Complete LoRA training on your local GPU. Requires CUDA-capable GPU.</p>
      <div class="flex items-center gap-3 bg-black border border-gray-700 rounded-lg p-3 mb-3">
        <code class="flex-1 font-mono text-sm text-green-400 break-all">pnpm exec tsx brain/training/personalization/full-cycle-local.ts --username {username || 'YOUR_USERNAME'}</code>
        <button type="button" class="btn-primary btn-sm whitespace-nowrap" on:click={() => copyTerminalCommand(`pnpm exec tsx brain/training/personalization/full-cycle-local.ts --username ${username || 'YOUR_USERNAME'}`)}>📋 Copy</button>
      </div>

      <h4 class="text-base font-semibold text-gray-100 mt-5 mb-1">🔧 Full Fine-Tune Cycle</h4>
      <p class="text-sm text-gray-500 m-0 mb-2">Fine-tune the saved training base through the shared remote workflow.</p>
      <div class="flex items-center gap-3 bg-black border border-gray-700 rounded-lg p-3 mb-3">
        <code class="flex-1 font-mono text-sm text-green-400 break-all">pnpm exec tsx brain/training/personalization/fine-tune-cycle.ts --username {username || 'YOUR_USERNAME'}</code>
        <button type="button" class="btn-primary btn-sm whitespace-nowrap" on:click={() => copyTerminalCommand(`pnpm exec tsx brain/training/personalization/fine-tune-cycle.ts --username ${username || 'YOUR_USERNAME'}`)}>📋 Copy</button>
      </div>

      {#if copyNotice}
        <p role="status" class="text-sm text-emerald-400 mt-3">{copyNotice}</p>
      {/if}

      <p class="text-sm text-gray-500 m-0 mt-4 p-3 bg-emerald-600/10 rounded">
        <strong>Tip:</strong> Running from a terminal exposes the complete live output. Keep one training job active at a time.
      </p>
    </div>
  </details>
</div>
