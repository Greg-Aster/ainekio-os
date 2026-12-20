<script lang="ts">
  import type { TrainingTarget } from '@metahuman/core/training-schema';
  import type { SystemCapabilities, TrainingMethod } from './types';

  export let trainingTarget: TrainingTarget;
  export let selectedMethod: TrainingMethod;
  export let systemCapabilities: SystemCapabilities | null;
  export let capabilityError: string;
  export let preferencesError: string;
  export let detectCapabilities: () => void | Promise<void>;
  export let loadTrainingPreferences: () => void | Promise<void>;
  export let selectTrainingTarget: (target: TrainingTarget) => void;
  export let selectMethod: (method: TrainingMethod) => void;
</script>

<div>
  <p class="text-base text-gray-500 dark:text-gray-400 mb-8 text-center">
    Select your training target and method based on your hardware and goals.
  </p>
  {#if capabilityError}
    <div class="banner banner-error mb-6" role="alert">
      <p>{capabilityError}</p>
      <button type="button" class="btn-secondary mt-2" on:click={detectCapabilities}>Retry capability check</button>
    </div>
  {/if}
  {#if preferencesError}
    <div class="banner banner-error mb-6" role="alert">
      <p>{preferencesError}</p>
      <button type="button" class="btn-secondary mt-2" on:click={loadTrainingPreferences}>Retry settings and model catalog</button>
    </div>
  {/if}

  <!-- Training Target Selection -->
  <div class="mb-8 pb-6 border-b border-gray-700">
    <h4 class="text-lg mb-2 text-center text-gray-900 dark:text-gray-100">Training Target</h4>
    <p class="text-sm text-gray-500 text-center mb-6">Choose where you'll use the trained model:</p>

    <div class="flex justify-center gap-4 flex-wrap">
      <button
        id="trainingTargetLlamaCpp"
        class="flex items-center gap-3 px-6 py-4 rounded-xl border-2 cursor-pointer transition-all min-w-[160px]
          {trainingTarget === 'llama-cpp' ? 'border-emerald-600 bg-emerald-600/10' : 'border-gray-700 bg-gray-900 hover:border-emerald-600'}"
        on:click={() => selectTrainingTarget('llama-cpp')}
      >
        <div>
          <h5 class="m-0 text-base text-white">llama.cpp</h5>
          <span class="text-xs text-gray-500">LoRA adapter GGUF • Full model GGUF</span>
        </div>
      </button>
      <button
        id="trainingTargetOllama"
        class="flex items-center gap-3 px-6 py-4 rounded-xl border-2 cursor-pointer transition-all min-w-[160px]
          {trainingTarget === 'ollama' ? 'border-emerald-600 bg-emerald-600/10' : 'border-gray-700 bg-gray-900 hover:border-emerald-600'}"
        on:click={() => selectTrainingTarget('ollama')}
      >
        <div class="text-2xl">🦙</div>
        <div>
          <h5 class="m-0 text-base text-white">Ollama</h5>
          <span class="text-xs text-gray-500">GGUF format • Local inference</span>
        </div>
      </button>
    </div>
  </div>

  <!-- Training Method Selection -->
  <h4 class="text-lg mb-4 text-center text-gray-900 dark:text-gray-100">Choose Training Method</h4>

  <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6 mb-8">
    <!-- Local LoRA Training -->
    <button
      class="p-6 rounded-xl border-2 transition-all text-left flex flex-col gap-4 cursor-pointer
        {selectedMethod === 'local-lora' ? 'border-emerald-600 bg-emerald-600/10' : 'border-gray-700 bg-gray-900 hover:border-emerald-600 hover:-translate-y-0.5'}"
      on:click={() => selectMethod('local-lora')}
    >
      <div class="text-3xl">🏠 💻</div>
      <h3 class="text-xl m-0 text-gray-100">Local LoRA Training</h3>
      <p class="text-sm text-gray-500 m-0">Train on your local machine</p>

      <div class="flex flex-col gap-2">
        <div class="text-sm flex items-center gap-2 {systemCapabilities?.hasLocalGPU ? 'text-emerald-500' : ''}">
          {systemCapabilities ? (systemCapabilities.hasLocalGPU ? '✅' : '❌') : 'Not checked:'} NVIDIA GPU; 4B LoRA is the starting preset
        </div>
        <div class="text-sm flex items-center gap-2 {systemCapabilities?.hasUnsloth ? 'text-emerald-500' : ''}">
          {systemCapabilities ? (systemCapabilities.hasUnsloth ? '✅' : '❌') : 'Not checked:'} Python + unsloth
        </div>
      </div>

      {#if systemCapabilities?.hasLocalGPU && systemCapabilities?.gpuModel}
        <div class="text-sm text-gray-500 pt-2 border-t border-gray-700">
          Detected: {systemCapabilities?.gpuModel} ({systemCapabilities?.vramGB?.toFixed(1)} GB total, {systemCapabilities?.freeVramGB?.toFixed(1)} GB free)
        </div>
      {/if}

      {#if systemCapabilities?.trainingEnvironmentError}
        <p class="text-sm text-amber-400 break-words">{systemCapabilities?.trainingEnvironmentError}</p>
      {/if}

      <div class="flex items-center gap-2 text-emerald-500 font-semibold">
        <span>→</span>
        <span>Select</span>
      </div>
    </button>

    <!-- Remote LoRA Training -->
    <button
      class="p-6 rounded-xl border-2 cursor-pointer transition-all text-left flex flex-col gap-4
        {selectedMethod === 'remote-lora' ? 'border-emerald-600 bg-emerald-600/10' : 'border-gray-700 bg-gray-900 hover:border-emerald-600 hover:-translate-y-0.5'}"
      on:click={() => selectMethod('remote-lora')}
    >
      <div class="text-3xl">☁️ 🚀</div>
      <h3 class="text-xl m-0 text-gray-100">Remote LoRA Training</h3>
      <p class="text-sm text-gray-500 m-0">Train on RunPod cloud</p>

      <div class="flex flex-col gap-2">
        <div class="text-sm flex items-center gap-2 {systemCapabilities?.hasRunpodKey ? 'text-emerald-500' : ''}">
          {systemCapabilities ? (systemCapabilities.hasRunpodKey ? '✅' : '⚠️') : 'Not checked:'} RunPod API key
        </div>
        <div class="text-sm flex items-center gap-2 text-emerald-500">
          ✅ No local GPU needed
        </div>
      </div>

      <div class="text-sm text-gray-500 pt-2 border-t border-gray-700">
        Cost depends on the selected GPU and runtime
      </div>

      <div class="flex items-center gap-2 text-emerald-500 font-semibold">
        <span>→</span>
        <span>Select</span>
      </div>
    </button>

    <!-- Full Fine-Tuning -->
    <button
      class="p-6 rounded-xl border-2 transition-all text-left flex flex-col gap-4 cursor-pointer
        {selectedMethod === 'fine-tune' ? 'border-emerald-600 bg-emerald-600/10' : 'border-gray-700 bg-gray-900 hover:border-emerald-600 hover:-translate-y-0.5'}"
      on:click={() => selectMethod('fine-tune')}
    >
      <div class="text-3xl">🎯 🧠</div>
      <h3 class="text-xl m-0 text-gray-100">Full Fine-Tuning</h3>
      <p class="text-sm text-gray-500 m-0">Advanced continuous learning</p>

      <div class="flex flex-col gap-2">
        <div class="text-sm flex items-center gap-2 {systemCapabilities?.hasRunpodKey ? 'text-emerald-500' : ''}">
          {systemCapabilities ? (systemCapabilities.hasRunpodKey ? '✅' : '⚠️') : 'Not checked:'} RunPod API key
        </div>
        <div class="text-sm flex items-center gap-2">
          Requires memory for all weights and optimizer state
        </div>
      </div>

      <div class="text-sm text-gray-500 pt-2 border-t border-gray-700">
        Trains the base model you select; evaluation gates acceptance
      </div>

      <div class="flex items-center gap-2 text-emerald-500 font-semibold">
        <span>→</span>
        <span>Select</span>
      </div>
    </button>
  </div>

  {#if systemCapabilities && !systemCapabilities.hasLocalGPU && !systemCapabilities.hasRunpodKey}
    <div class="banner banner-warning flex items-center gap-3">
      <span class="text-2xl">💡</span>
      <span class="text-sm">
        No local GPU or RunPod key detected. We recommend setting up RunPod for cloud training.
      </span>
    </div>
  {/if}
</div>
