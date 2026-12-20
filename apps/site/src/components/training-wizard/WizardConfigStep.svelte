<script lang="ts">
  import type { TrainingTarget } from '@metahuman/core/training-schema';
  import type { BaseModelOption, SystemCapabilities, TrainingConfig, TrainingMethod } from './types';

  export let trainingConfig: TrainingConfig;
  export let baseModelOptions: BaseModelOption[];
  export let usesLoRA: boolean;
  export let trainingTarget: TrainingTarget;
  export let selectedMethod: TrainingMethod;
  export let savingPrefs: boolean;
  export let settingsMessage: string;
  export let enablePreprocessing: boolean;
  export let enableS3Upload: boolean;
  export let hasS3Configured: boolean;
  export let systemCapabilities: SystemCapabilities | null;
  export let applyPreset: () => void;
  export let saveTrainingPreferences: () => void | Promise<void>;
</script>

<div class="max-w-[600px] mx-auto">
  <div class="flex gap-3 mb-4">
    <button class="btn-secondary" on:click={applyPreset}>Apply recommended preset</button>
    <button class="btn-secondary" on:click={saveTrainingPreferences} disabled={savingPrefs}>
      {savingPrefs ? 'Saving...' : 'Save training settings'}
    </button>
  </div>
  {#if settingsMessage}<p role="status" class="mb-4">{settingsMessage}</p>{/if}
  <div class="p-6 rounded-xl mb-8 flex items-start gap-4 border-2
    {usesLoRA ? 'bg-emerald-600/10 border-emerald-600' : 'bg-orange-500/10 border-orange-500'}">
    <div class="text-3xl leading-none">{usesLoRA ? '🎯' : '🔥'}</div>
    <div class="flex-1">
      <h4 class="m-0 mb-2 text-lg text-gray-100">{usesLoRA ? 'LoRA Training Configuration' : 'Full Fine-Tuning Configuration'}</h4>
      <p class="m-0 text-sm text-gray-500 leading-relaxed">
        {#if usesLoRA}
          LoRA (Low-Rank Adaptation) trains only a small set of adapter weights while freezing the base model.
          It uses less training memory than updating the full model. Evaluation determines whether the candidate improves your target task.
        {:else}
          Full fine-tuning updates every model weight and needs substantially more GPU memory. It does not guarantee better results than LoRA.
        {/if}
      </p>
    </div>
  </div>

  <div>
    <div class="form-group">
      <label class="form-label" for="baseModel">Base Model</label>
      <select id="baseModel" class="select-field w-full" bind:value={trainingConfig.base_model}>
        {#if !baseModelOptions.some(model => model.value === trainingConfig.base_model)}
          <option value={trainingConfig.base_model}>{trainingConfig.base_model} (custom)</option>
        {/if}
        {#each baseModelOptions as model}
          <option value={model.value}>{model.label}</option>
        {/each}
      </select>
      <label class="form-label mt-3" for="customTrainingModel">Model identifier or local model directory</label>
      <input id="customTrainingModel" class="input-field" bind:value={trainingConfig.base_model} />
      <small class="block mt-2 text-sm text-gray-500">
        Native training weights for llama.cpp or Ollama GGUF export
      </small>
    </div>

    <div class="form-group">
      <label class="form-label" for="epochs">Training Epochs</label>
      <div class="flex items-center gap-4">
        <input type="number" id="epochs" class="input-field flex-1" bind:value={trainingConfig.num_train_epochs} min="1" max="50" step="1" />
        <span class="font-semibold text-emerald-500 min-w-[80px]">{trainingConfig.num_train_epochs} epochs</span>
      </div>
      <small class="block mt-2 text-sm text-gray-500">Start with a short run. More epochs can overfit; compare the held-out evaluation.</small>
    </div>

    <div class="form-group">
      <label class="form-label" for="maxSamples">Max Samples (optional)</label>
      <input
        type="number"
        id="maxSamples"
        class="input-field"
        bind:value={trainingConfig.max_samples}
        placeholder="Leave blank for all samples"
        min="1"
      />
      <small class="block mt-2 text-sm text-gray-500">Limit samples for faster testing</small>
    </div>

    <details class="mt-8 border-t border-gray-700 pt-4">
      <summary class="cursor-pointer font-semibold py-2 text-gray-100">Advanced Settings</summary>
      <div class="mt-4 grid grid-cols-2 gap-4">
        {#if usesLoRA}
          <div class="form-group">
            <label class="form-label" for="loraRank">LoRA Rank</label>
            <input id="loraRank" type="number" min="1" max="1024" step="1" class="input-field w-full" bind:value={trainingConfig.lora_rank} />
            <small class="block mt-2 text-sm text-gray-500">Higher rank = more parameters but longer training</small>
          </div>
          <div class="form-group">
            <label class="form-label" for="loraAlpha">LoRA Alpha</label>
            <input id="loraAlpha" type="number" min="1" max="4096" step="1" class="input-field w-full" bind:value={trainingConfig.lora_alpha} />
            <small class="block mt-2 text-sm text-gray-500">Controls the scale of the adapter update relative to its rank.</small>
          </div>
        {/if}

        <div class="form-group">
          <label class="form-label" for="learningRate">Learning Rate</label>
          <input id="learningRate" type="number" min="0.000000001" max="1" step="any" class="input-field w-full" bind:value={trainingConfig.learning_rate} />
          <small class="block mt-2 text-sm text-gray-500">{usesLoRA ? 'LoRA uses higher learning rates' : 'Fine-tuning requires lower rates to preserve base model'}</small>
        </div>

        <div class="form-group">
          <label class="form-label" for="batchSize">Batch Size</label>
          <input id="batchSize" type="number" min="1" max="128" step="1" class="input-field w-full" bind:value={trainingConfig.per_device_train_batch_size} />
          <small class="block mt-2 text-sm text-gray-500">Larger batches require more GPU memory.</small>
        </div>

        <div class="form-group">
          <label class="form-label" for="gradAccum">Gradient Accumulation Steps</label>
          <input id="gradAccum" type="number" min="1" max="1024" step="1" class="input-field w-full" bind:value={trainingConfig.gradient_accumulation_steps} />
          <small class="block mt-2 text-sm text-gray-500">Effective batch size = batch_size × accumulation_steps</small>
        </div>

        <div class="form-group">
          <label class="form-label" for="contextWindow">Context Window</label>
          <input id="contextWindow" type="number" min="128" max="262144" step="1" class="input-field w-full" bind:value={trainingConfig.max_seq_length} />
          <small class="block mt-2 text-sm text-gray-500">Longer context = more VRAM required</small>
        </div>

        <div class="form-group">
          <label class="form-label" for="quantization">{trainingTarget === 'llama-cpp' && selectedMethod !== 'fine-tune' ? 'Full-model quantization (adapter exports use F16)' : 'GGUF Quantization'}</label>
          <select id="quantization" class="select-field w-full" bind:value={trainingConfig.quantization}>
            {#if !['Q4_K_M', 'Q5_K_M', 'Q6_K', 'Q8_0'].includes(trainingConfig.quantization)}
              <option value={trainingConfig.quantization}>{trainingConfig.quantization} (saved setting)</option>
            {/if}
            <option value="Q4_K_M">Q4_K_M</option>
            <option value="Q5_K_M">Q5_K_M</option>
            <option value="Q6_K">Q6_K</option>
            <option value="Q8_0">Q8_0</option>
          </select>
          <small class="block mt-2 text-sm text-gray-500">This controls the exported serving model. Training uses unquantized weights by default.</small>
        </div>

        <!-- Pipeline Settings -->
        <div class="col-span-2 border-t border-gray-700 pt-4 mt-4 flex flex-col gap-4">
          <div class="font-semibold text-gray-100">Pipeline Settings</div>

          <div class="flex flex-col gap-2">
            <label class="flex items-center gap-3 cursor-pointer select-none">
              <div class="relative">
                <input type="checkbox" class="sr-only peer" bind:checked={enablePreprocessing} />
                <div class="w-11 h-6 bg-gray-700 rounded-full peer-checked:bg-emerald-600 transition-colors"></div>
                <div class="absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full transition-transform peer-checked:translate-x-5"></div>
              </div>
              <span class="text-sm flex items-center gap-2">
                Enable Data Preprocessing
                {#if !enablePreprocessing}<span class="text-xs px-1.5 py-0.5 rounded bg-yellow-500/20 text-yellow-500 font-semibold">⚠️ Not Recommended</span>{/if}
              </span>
            </label>
            <small class="pl-14 text-sm text-gray-500">
              Run Organizer and Curator before this job. When disabled, training still uses only previously reviewed examples.
            </small>
          </div>

          {#if selectedMethod === 'remote-lora' || selectedMethod === 'fine-tune'}
            <div class="flex flex-col gap-2">
              <label class="flex items-center gap-3 cursor-pointer select-none {!hasS3Configured ? 'opacity-40' : ''}">
                <div class="relative">
                  <input type="checkbox" class="sr-only peer" bind:checked={enableS3Upload} disabled={!hasS3Configured} />
                  <div class="w-11 h-6 bg-gray-700 rounded-full peer-checked:bg-emerald-600 transition-colors {!hasS3Configured ? 'cursor-not-allowed' : ''}"></div>
                  <div class="absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full transition-transform peer-checked:translate-x-5"></div>
                </div>
                <span class="text-sm flex items-center gap-2">
                  Back up verified candidate to S3
                  {#if !hasS3Configured && systemCapabilities}
                    <span class="text-xs px-1.5 py-0.5 rounded bg-blue-500/20 text-blue-500 font-semibold">⚙️ Not Configured</span>
                  {:else if !systemCapabilities}
                    <span class="text-xs px-1.5 py-0.5 rounded bg-blue-500/20 text-blue-500 font-semibold">Not checked</span>
                  {/if}
                </span>
              </label>
              <small class="pl-14 text-sm text-gray-500">
                {#if hasS3Configured}
                  After downloading and verifying the candidate, terminate the pod and upload a backup through the configured S3 connection.
                {:else if systemCapabilities}
                  Configure the documented RunPod S3 environment settings to enable backup.
                {:else}
                  Capability configuration has not been checked. Retry the capability check on the method step.
                {/if}
              </small>
            </div>
          {/if}
        </div>
      </div>
    </details>
  </div>
</div>
