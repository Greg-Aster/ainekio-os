<script lang="ts">
  import { onMount } from 'svelte'

  import { apiFetch, readJsonSafe } from '../lib/client/api-config'
  import { DEFAULT_TRAINING_MODEL, DEFAULT_FULL_TRAINING_MODEL } from '@metahuman/core/model-defaults'
  import LoraReadinessPanel from './LoraReadinessPanel.svelte'
  import TrainingDataControls from './TrainingDataControls.svelte'
  import { parseTrainingDataSettings, type TrainingDataSettings, type TrainingTarget } from '@metahuman/core/training-schema'

  type TrainingMethod = 'local-lora' | 'remote-lora' | 'fine-tune'

  interface AutomaticTrainingConfig {
    version: 1
    enabled: boolean
    method: TrainingMethod
    trainingTarget: TrainingTarget
    minimumTrainableSamples: number
    minimumNewSamples: number
    cooldownHours: number
    maxRuntimeMinutes: number
    baseModel: string
    epochs: number
    maxSamples: number | null
    useRollingWindow: boolean
    recentDays: number
    olderSamples: number
    loraRank: number
    loraAlpha: number
    learningRate: number
    batchSize: number
    gradientAccumulationSteps: number
    maxSequenceLength: number
    quantization: string
    runpodTemplateId: string
    runpodGpuType: string
    enableS3Upload: boolean
    monthlyBudgetUsd?: number
    maxRunCostUsd?: number
    updatedAt?: string
  }

  interface AutomaticTrainingStatus {
    config: AutomaticTrainingConfig
    readiness: {
      eligible: boolean
      blockers: string[]
      trainableSamples: number
      newSamplesSinceLastRun: number
      remoteCredentialsConfigured: boolean
    }
    dataset: {
      invalidCuratedRecords: number
    }
    integration: {
      owner: 'sleep-workflow'
      triggerInstalled: true
      message: string
    }
  }

  interface SystemCapabilities {
    hasLocalGPU: boolean
    gpuModel: string | null
    vramGB: number | null
    trainingEnvironmentError: string | null
    hasUnsloth: boolean
    hasS3Configured: boolean
  }

  let status: AutomaticTrainingStatus | null = null
  let config: AutomaticTrainingConfig | null = null
  let capabilities: SystemCapabilities | null = null
  let dataSettings: TrainingDataSettings | null = null
  let lastSampleCap = 3000
  const observation = new AbortController()
  let statusRead: AbortController | null = null
  let capabilitiesRead: AbortController | null = null
  let dataRead: AbortController | null = null

  let loading = true
  let saving = false
  let dataLoading = true
  let dataSaving = false
  let error = ''
  let capabilityError = ''
  let dataError = ''
  let savedMessage = ''
  let dataSavedMessage = ''

  $: usesLoRA = config?.method === 'local-lora' || config?.method === 'remote-lora'
  $: usesRunpod = config?.method === 'remote-lora' || config?.method === 'fine-tune'
  $: effectiveBatchSize = config ? config.batchSize * config.gradientAccumulationSteps : 0
  $: useAllSamples = config?.maxSamples === null

  function applyStatus(next: AutomaticTrainingStatus, submitted?: string) {
    status = next
    if (config === null || JSON.stringify(config) === submitted) {
      config = { ...next.config }
      if (next.config.maxSamples !== null) lastSampleCap = next.config.maxSamples
    }
  }

  function handleMethodChange() {
    if (!config) return
    if (config.method !== 'fine-tune' && (config.loraRank < 1 || config.loraAlpha < 1)) {
      config = { ...config, loraRank: 16, loraAlpha: 32 }
    }
    savedMessage = ''
  }

  function handleAllSamples(event: Event) {
    if (!config) return
    const checked = (event.target as HTMLInputElement).checked
    if (checked) {
      if (config.maxSamples !== null) lastSampleCap = config.maxSamples
      config = { ...config, maxSamples: null }
    } else {
      config = { ...config, maxSamples: lastSampleCap }
    }
    savedMessage = ''
  }

  function applyRecommendedPreset() {
    if (!config) return
    const full = config.method === 'fine-tune'
    lastSampleCap = full ? 5000 : 3000
    config = {
      ...config,
      baseModel: full ? DEFAULT_FULL_TRAINING_MODEL : DEFAULT_TRAINING_MODEL,
      epochs: full ? 2 : 1,
      maxSamples: lastSampleCap,
      useRollingWindow: full,
      recentDays: 30,
      olderSamples: lastSampleCap,
      loraRank: full ? 0 : 16,
      loraAlpha: full ? 0 : 32,
      learningRate: full ? 0.00002 : 0.0001,
      batchSize: full ? 4 : 1,
      gradientAccumulationSteps: full ? 8 : 16,
      maxSequenceLength: 2048,
      quantization: 'Q4_K_M',
    }
    savedMessage = ''
  }

  async function loadStatus() {
    if (observation.signal.aborted) return
    statusRead?.abort()
    const read = new AbortController()
    statusRead = read
    const signal = AbortSignal.any([observation.signal, read.signal])
    loading = true
    error = ''
    try {
      const response = await apiFetch('/api/training/automatic', { signal })
      const body = await readJsonSafe<AutomaticTrainingStatus & { error?: string }>(response)
      if (signal.aborted) return
      if (!response.ok || !body) throw new Error(body?.error || `Failed to load automatic training settings (HTTP ${response.status})`)
      applyStatus(body)
    } catch (cause) {
      if (!signal.aborted) error = cause instanceof Error ? cause.message : 'Failed to load automatic training settings'
    } finally {
      if (statusRead === read) {
        statusRead = null
        if (!observation.signal.aborted) loading = false
      }
    }
  }

  async function loadCapabilities() {
    if (observation.signal.aborted) return
    capabilitiesRead?.abort()
    const read = new AbortController()
    capabilitiesRead = read
    const signal = AbortSignal.any([observation.signal, read.signal])
    capabilityError = ''
    try {
      const response = await apiFetch('/api/system/gpu-info', { signal })
      const body = await readJsonSafe<Record<string, any>>(response)
      if (signal.aborted) return
      if (!response.ok || !body) throw new Error(body?.error || `Failed to inspect training capabilities (HTTP ${response.status})`)
      capabilities = {
        hasLocalGPU: body.hasLocalGPU === true,
        gpuModel: typeof body.gpuModel === 'string' ? body.gpuModel : null,
        vramGB: typeof body.vramGB === 'number' ? body.vramGB : null,
        trainingEnvironmentError: body.trainingEnvironmentError ?? null,
        hasUnsloth: body.hasUnsloth === true,
        hasS3Configured: body.hasS3Configured === true,
      }
    } catch (cause) {
      if (!signal.aborted) capabilityError = cause instanceof Error ? cause.message : 'Failed to inspect training capabilities'
    } finally {
      if (capabilitiesRead === read) capabilitiesRead = null
    }
  }

  async function loadTrainingDataConfig() {
    if (observation.signal.aborted) return
    dataRead?.abort()
    const read = new AbortController()
    dataRead = read
    const signal = AbortSignal.any([observation.signal, read.signal])
    dataLoading = true
    dataError = ''
    try {
      const response = await apiFetch('/api/training-data', { signal })
      const body = await readJsonSafe<{ config?: unknown; error?: string }>(response)
      if (signal.aborted) return
      if (!response.ok || !body) throw new Error(body?.error || `Failed to load training-data composition (HTTP ${response.status})`)
      dataSettings = parseTrainingDataSettings(body.config)
    } catch (cause) {
      if (!signal.aborted) dataError = cause instanceof Error ? cause.message : 'Failed to load training-data composition'
    } finally {
      if (dataRead === read) {
        dataRead = null
        if (!observation.signal.aborted) dataLoading = false
      }
    }
  }

  async function saveSettings() {
    if (!config || saving) return
    const submitted = JSON.stringify(config)
    saving = true
    error = ''
    savedMessage = ''
    try {
      const response = await apiFetch('/api/training/automatic', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: submitted,
      })
      const body = await readJsonSafe<AutomaticTrainingStatus & { error?: string }>(response)
      if (!response.ok || !body) throw new Error(body?.error || `Failed to save automatic training settings (HTTP ${response.status})`)
      if (observation.signal.aborted) return
      const changed = JSON.stringify(config) !== submitted
      applyStatus(body, submitted)
      savedMessage = changed ? 'Submitted settings saved. Your newer edits are not saved.' : 'Automatic training settings saved.'
    } catch (cause) {
      if (!observation.signal.aborted) error = cause instanceof Error ? cause.message : 'Failed to save automatic training settings'
    } finally {
      if (!observation.signal.aborted) saving = false
    }
  }

  async function saveTrainingDataConfig() {
    if (!dataSettings || dataSaving) return
    const submitted = JSON.stringify(dataSettings)
    dataSaving = true
    dataError = ''
    dataSavedMessage = ''
    try {
      const response = await apiFetch('/api/training-data', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: submitted,
      })
      const body = await readJsonSafe<{ config?: unknown; error?: string }>(response)
      if (!response.ok || !body) throw new Error(body?.error || `Failed to save training-data composition (HTTP ${response.status})`)
      if (observation.signal.aborted) return
      const changed = JSON.stringify(dataSettings) !== submitted
      if (!changed) dataSettings = parseTrainingDataSettings(body.config)
      dataSavedMessage = changed ? 'Submitted composition saved. Your newer edits are not saved.' : 'Training-data composition saved for manual and automatic runs.'
      void loadStatus()
    } catch (cause) {
      if (!observation.signal.aborted) dataError = cause instanceof Error ? cause.message : 'Failed to save training-data composition'
    } finally {
      if (!observation.signal.aborted) dataSaving = false
    }
  }

  function handleDataSettingsChange(event: CustomEvent<TrainingDataSettings>) {
    dataSettings = event.detail
    dataSavedMessage = ''
  }

  onMount(() => {
    void loadStatus()
    void loadCapabilities()
    void loadTrainingDataConfig()
    return () => {
      observation.abort()
      statusRead?.abort()
      capabilitiesRead?.abort()
      dataRead?.abort()
    }
  })
</script>

<div class="mx-auto max-w-[1040px] p-6 sm:p-8">
  <div class="mb-6">
    <h3 class="m-0 text-2xl font-bold text-gray-100">Automatic Training</h3>
    <p class="mt-2 text-sm leading-relaxed text-gray-400">
      Configure both admission policy and the complete training launch. Automatic runs use the same refined
      dataset, hyperparameter contract, and trainer boundary as the manual Training Wizard.
    </p>
    <button type="button" class="btn-secondary mt-3" on:click={() => { void loadStatus(); void loadCapabilities() }} disabled={saving || loading}>
      Refresh readiness
    </button>
  </div>

  <LoraReadinessPanel showCloudSetup={true} />

  {#if loading && !config}
    <div class="flex items-center justify-center p-12 text-sm text-gray-400 animate-pulse">
      Loading automatic training settings...
    </div>
  {:else}
    {#if error}
      <div class="banner banner-error mb-5">{error}</div>
    {/if}
    {#if savedMessage}
      <div class="banner banner-success mb-5">{savedMessage}</div>
    {/if}

    {#if status}
      <div class="mb-6 rounded-xl border border-gray-700 bg-gray-900 p-4 text-sm text-gray-300">
        {status.integration.message}
      </div>
      <div class="mb-6 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <div class="stat-card">
          <div class="stat-value {status.readiness.eligible ? 'text-emerald-500' : 'text-amber-400'}">
            {status.readiness.eligible ? 'Eligible' : 'Blocked'}
          </div>
          <div class="stat-label">Policy readiness</div>
        </div>
        <div class="stat-card">
          <div class="stat-value text-emerald-500">{status.readiness.trainableSamples.toLocaleString()}</div>
          <div class="stat-label">Validated samples</div>
        </div>
        <div class="stat-card">
          <div class="stat-value text-emerald-500">{status.readiness.newSamplesSinceLastRun.toLocaleString()}</div>
          <div class="stat-label">New since last run</div>
        </div>
        <div class="stat-card">
          <div class="stat-value {status.dataset.invalidCuratedRecords === 0 ? 'text-emerald-500' : 'text-red-400'}">
            {status.dataset.invalidCuratedRecords.toLocaleString()}
          </div>
          <div class="stat-label">Invalid curated records</div>
        </div>
      </div>

      {#if status.readiness.blockers.length > 0}
        <div class="mb-6 rounded-xl border border-gray-700 bg-gray-900 p-4">
          <h4 class="m-0 mb-3 text-sm font-semibold text-gray-100">Current admission blockers</h4>
          <ul class="m-0 space-y-2 pl-5 text-sm text-gray-400">
            {#each status.readiness.blockers as blocker}
              <li>{blocker}</li>
            {/each}
          </ul>
        </div>
      {/if}
    {/if}

    {#if config}
    <form on:submit|preventDefault={saveSettings} on:input={() => savedMessage = ''} on:change={() => savedMessage = ''} class="space-y-5">
      <section class="rounded-xl border border-gray-700 bg-gray-900/70 p-5 sm:p-6">
        <label class="flex cursor-pointer items-start justify-between gap-6">
          <span>
            <span class="block font-semibold text-gray-100">Enable automatic training policy</span>
            <span class="mt-1 block text-sm text-gray-500">Sleep checks this policy after Organizer and Curator finish.</span>
          </span>
          <input type="checkbox" class="mt-1 h-5 w-5 accent-emerald-600" bind:checked={config.enabled} />
        </label>
      </section>

      <section class="rounded-xl border border-gray-700 bg-gray-900/70 p-5 sm:p-6">
        <div class="mb-5">
          <h4 class="m-0 text-lg font-semibold text-gray-100">Admission policy</h4>
          <p class="mt-1 text-sm text-gray-500">All gates must pass before an automatic run can be admitted.</p>
        </div>
        <div class="grid grid-cols-1 gap-5 sm:grid-cols-3">
          <div class="form-group">
            <label class="form-label" for="minimum-samples">Minimum validated samples</label>
            <input id="minimum-samples" class="input-field" type="number" min="1" max="1000000" bind:value={config.minimumTrainableSamples} />
            <small class="mt-2 block text-sm text-gray-500">Minimum complete refined dataset size.</small>
          </div>
          <div class="form-group">
            <label class="form-label" for="minimum-new-samples">Minimum new samples</label>
            <input id="minimum-new-samples" class="input-field" type="number" min="1" max="1000000" bind:value={config.minimumNewSamples} />
            <small class="mt-2 block text-sm text-gray-500">Required after the latest completed run.</small>
          </div>
          <div class="form-group">
            <label class="form-label" for="max-runtime">Maximum training time (minutes)</label>
            <input id="max-runtime" class="input-field" type="number" min="1" max="720" bind:value={config.maxRuntimeMinutes} />
            <small class="mt-2 block text-sm text-gray-500">Training cancels at this limit or when Sleep ends. Remote cleanup runs before the job finishes.</small>
          </div>
          <div class="form-group">
            <label class="form-label" for="cooldown-hours">Cooldown (hours)</label>
            <input id="cooldown-hours" class="input-field" type="number" min="1" max="8760" bind:value={config.cooldownHours} />
            <small class="mt-2 block text-sm text-gray-500">96 hours (4 days) minimum prevents overtraining; 168 hours is one week.</small>
          </div>
          <div class="form-group">
            <label class="form-label" for="monthly-budget-usd">Monthly RunPod budget cap (USD)</label>
            <input id="monthly-budget-usd" class="input-field" type="number" min="0" max="500" step="0.5" bind:value={config.monthlyBudgetUsd} />
            <small class="mt-2 block text-sm text-gray-500">Hard ceiling across Persona, Tool-Loop, and Coding Serverless runs ($5.00 default).</small>
          </div>
          <div class="form-group">
            <label class="form-label" for="max-run-cost-usd">Max cost per run (USD)</label>
            <input id="max-run-cost-usd" class="input-field" type="number" min="0.05" max="50" step="0.05" bind:value={config.maxRunCostUsd} />
            <small class="mt-2 block text-sm text-gray-500">Serverless cached runs average ~$0.21–$0.42 ($0.75 default ceiling).</small>
          </div>
        </div>
      </section>

      <section class="rounded-xl border border-gray-700 bg-gray-900/70 p-5 sm:p-6">
        <div class="mb-5 flex flex-wrap items-start justify-between gap-3">
          <div>
            <h4 class="m-0 text-lg font-semibold text-gray-100">Method and deployment</h4>
            <p class="mt-1 text-sm text-gray-500">Choose where training runs and which artifact format it produces.</p>
          </div>
          <button type="button" class="btn-secondary" on:click={applyRecommendedPreset}>Apply recommended preset</button>
        </div>

        <div class="grid grid-cols-1 gap-5 sm:grid-cols-2">
          <div class="form-group">
            <label class="form-label" for="automatic-method">Training method</label>
            <select id="automatic-method" class="select-field w-full" bind:value={config.method} on:change={handleMethodChange}>
              <option value="local-lora">Local LoRA</option>
              <option value="remote-lora">Remote LoRA (RunPod)</option>
              <option value="fine-tune">Full fine-tune (RunPod)</option>
            </select>
          </div>
          <div class="form-group">
            <label class="form-label" for="automatic-target">Output target</label>
            <select id="automatic-target" class="select-field w-full" bind:value={config.trainingTarget}>
              <option value="llama-cpp">llama.cpp / GGUF</option>
              <option value="ollama">Ollama / GGUF</option>
            </select>
          </div>
        </div>

        <div class="mt-5 grid grid-cols-1 gap-3 sm:grid-cols-3">
          <div class="rounded-lg border border-gray-700 bg-gray-950/50 p-3 text-sm">
            <div class="font-semibold text-gray-200">Local accelerator</div>
            <div class="mt-1 text-gray-500">
              {#if capabilities?.hasLocalGPU}
                {capabilities.gpuModel || 'NVIDIA GPU'}{capabilities.vramGB ? ` · ${capabilities.vramGB} GB` : ''}
              {:else}
                Not detected
              {/if}
            </div>
          </div>
          <div class="rounded-lg border border-gray-700 bg-gray-950/50 p-3 text-sm">
            <div class="font-semibold text-gray-200">Local trainer</div>
            <div class="mt-1 {capabilities?.hasUnsloth ? 'text-emerald-400' : 'text-gray-500'}">
              {capabilities?.hasUnsloth ? 'Unsloth available' : 'Unsloth not detected'}
            </div>
          </div>
          <div class="rounded-lg border border-gray-700 bg-gray-950/50 p-3 text-sm">
            <div class="font-semibold text-gray-200">RunPod credentials</div>
            <div class="mt-1 {status?.readiness.remoteCredentialsConfigured ? 'text-emerald-400' : 'text-gray-500'}">
              {status?.readiness.remoteCredentialsConfigured ? 'Configured' : 'Not configured'}
            </div>
          </div>
        </div>

        {#if capabilityError}
          <div class="mt-4 text-sm text-amber-300">Capability inspection: {capabilityError}</div>
        {/if}
        {#if config.method === 'local-lora' && capabilities && (!capabilities.hasLocalGPU || !capabilities.hasUnsloth)}
          {#if capabilities.trainingEnvironmentError}<p role="status" class="text-amber-400 text-sm break-words">{capabilities.trainingEnvironmentError}</p>{/if}
          <div class="mt-4 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-100">
            Local LoRA needs a supported NVIDIA GPU and the Unsloth environment. The policy can be saved, but this machine is not currently launch-ready.
          </div>
        {/if}
        {#if usesRunpod && status && !status.readiness.remoteCredentialsConfigured}
          <div class="mt-4 rounded-lg border border-red-500/30 bg-red-500/10 p-3 text-sm text-red-200">
            Configure and validate the RunPod API key in the manual Training Wizard. Automatic settings intentionally do not copy or expose that secret.
          </div>
        {/if}

        {#if usesRunpod}
          <div class="mt-5 grid grid-cols-1 gap-5 border-t border-gray-700 pt-5 sm:grid-cols-2">
            <div class="form-group">
              <label class="form-label" for="runpod-template">RunPod template ID</label>
              <input id="runpod-template" class="input-field" type="text" maxlength="300" bind:value={config.runpodTemplateId} />
            </div>
            <div class="form-group">
              <label class="form-label" for="runpod-gpu">RunPod GPU type</label>
              <input id="runpod-gpu" class="input-field" type="text" maxlength="300" list="runpod-gpus" bind:value={config.runpodGpuType} />
              <datalist id="runpod-gpus">
                <option value="NVIDIA GeForce RTX 5090"></option>
                <option value="NVIDIA GeForce RTX 4090"></option>
                <option value="NVIDIA A100-PCIE-40GB"></option>
                <option value="NVIDIA A100 80GB PCIe"></option>
                <option value="NVIDIA H100 PCIe"></option>
                <option value="NVIDIA H100 80GB HBM3"></option>
              </datalist>
            </div>
          </div>
        {/if}
      </section>

      <section class="rounded-xl border border-gray-700 bg-gray-900/70 p-5 sm:p-6">
        <div class="mb-5">
          <h4 class="m-0 text-lg font-semibold text-gray-100">Model and optimization</h4>
          <p class="mt-1 text-sm text-gray-500">These values are passed to the selected trainer.</p>
        </div>

        <div class="grid grid-cols-1 gap-5 sm:grid-cols-2">
          <div class="form-group sm:col-span-2">
            <label class="form-label" for="automatic-base-model">Base model</label>
            <input id="automatic-base-model" class="input-field" type="text" maxlength="300" list="training-models" bind:value={config.baseModel} />
            <datalist id="training-models">
              <option value={DEFAULT_TRAINING_MODEL}>Maintained Ollama/GGUF training base</option>
              <option value={DEFAULT_FULL_TRAINING_MODEL}>Maintained full-fine-tune base</option>
            </datalist>
            <small class="mt-2 block text-sm text-gray-500">A custom Hugging Face model identifier is allowed when it is compatible with the selected trainer.</small>
          </div>
          <div class="form-group">
            <label class="form-label" for="automatic-epochs">Epochs</label>
            <input id="automatic-epochs" class="input-field" type="number" min="1" max="50" bind:value={config.epochs} />
          </div>
          <div class="form-group">
            <label class="form-label" for="automatic-learning-rate">Learning rate</label>
            <input id="automatic-learning-rate" class="input-field" type="number" min="0.000000001" max="1" step="any" bind:value={config.learningRate} />
            <small class="mt-2 block text-sm text-gray-500">Typical: 0.0003 LoRA; 0.00002 full fine-tune.</small>
          </div>

          {#if usesLoRA}
            <div class="form-group">
              <label class="form-label" for="automatic-lora-rank">LoRA rank</label>
              <input id="automatic-lora-rank" class="input-field" type="number" min="1" max="1024" bind:value={config.loraRank} />
            </div>
            <div class="form-group">
              <label class="form-label" for="automatic-lora-alpha">LoRA alpha</label>
              <input id="automatic-lora-alpha" class="input-field" type="number" min="1" max="4096" bind:value={config.loraAlpha} />
            </div>
          {/if}

          <div class="form-group">
            <label class="form-label" for="automatic-batch-size">Per-device batch size</label>
            <input id="automatic-batch-size" class="input-field" type="number" min="1" max="128" bind:value={config.batchSize} />
          </div>
          <div class="form-group">
            <label class="form-label" for="automatic-gradient-steps">Gradient accumulation steps</label>
            <input id="automatic-gradient-steps" class="input-field" type="number" min="1" max="1024" bind:value={config.gradientAccumulationSteps} />
          </div>
          <div class="form-group">
            <label class="form-label" for="automatic-context">Maximum sequence length</label>
            <input id="automatic-context" class="input-field" type="number" min="128" max="262144" step="128" bind:value={config.maxSequenceLength} />
          </div>
          <div class="form-group">
            <label class="form-label" for="automatic-quantization">GGUF quantization</label>
            <input id="automatic-quantization" class="input-field" type="text" maxlength="32" list="quantization-options" bind:value={config.quantization} />
            <datalist id="quantization-options">
              <option value="Q4_K_M"></option>
              <option value="Q4_K_S"></option>
              <option value="Q5_K_M"></option>
              <option value="Q5_K_S"></option>
              <option value="Q6_K"></option>
              <option value="Q8_0"></option>
            </datalist>
          </div>
        </div>

        <div class="mt-5 rounded-lg border border-gray-700 bg-gray-950/50 p-3 text-sm text-gray-400">
          Effective batch size: <strong class="text-gray-200">{effectiveBatchSize.toLocaleString()}</strong>
          ({config.batchSize} × {config.gradientAccumulationSteps})
        </div>
      </section>

      <section class="rounded-xl border border-gray-700 bg-gray-900/70 p-5 sm:p-6">
        <div class="mb-5">
          <h4 class="m-0 text-lg font-semibold text-gray-100">Dataset size and history</h4>
          <p class="mt-1 text-sm text-gray-500">Control cost and decide how much older history a full fine-tune retains.</p>
        </div>

        <label class="mb-4 flex cursor-pointer items-center gap-3 text-sm text-gray-300">
          <input type="checkbox" class="h-4 w-4 accent-emerald-600" checked={useAllSamples} on:change={handleAllSamples} />
          <span>Use every validated sample after composition weighting</span>
        </label>
        {#if !useAllSamples}
          <div class="form-group max-w-md">
            <label class="form-label" for="maximum-samples">Maximum samples per run</label>
            <input id="maximum-samples" class="input-field" type="number" min="1" max="1000000" bind:value={config.maxSamples} />
            <small class="mt-2 block text-sm text-gray-500">Applied by both LoRA and full-fine-tune dataset builders.</small>
          </div>
        {/if}

        {#if config.method === 'fine-tune'}
          <div class="mt-5 border-t border-gray-700 pt-5">
            <label class="flex cursor-pointer items-start gap-3 text-sm text-gray-300">
              <input type="checkbox" class="mt-0.5 h-4 w-4 accent-emerald-600" bind:checked={config.useRollingWindow} />
              <span>
                <strong>Use a rolling history window</strong>
                <span class="mt-1 block text-gray-500">Keep all recent records and an evenly distributed sample of older history.</span>
              </span>
            </label>
            {#if config.useRollingWindow}
              <div class="mt-4 grid grid-cols-1 gap-5 pl-7 sm:grid-cols-2">
                <div class="form-group">
                  <label class="form-label" for="automatic-recent-days">Recent days kept in full</label>
                  <input id="automatic-recent-days" class="input-field" type="number" min="1" max="36500" bind:value={config.recentDays} />
                </div>
                <div class="form-group">
                  <label class="form-label" for="automatic-older-samples">Older history samples</label>
                  <input id="automatic-older-samples" class="input-field" type="number" min="0" max="1000000" bind:value={config.olderSamples} />
                </div>
              </div>
            {/if}
          </div>
        {/if}
      </section>

      <section class="rounded-xl border border-gray-700 bg-gray-900/70 p-5 sm:p-6">
        <div class="mb-4">
          <h4 class="m-0 text-lg font-semibold text-gray-100">Pipeline controls</h4>
          <p class="mt-1 text-sm text-gray-500">Control refinement and optional artifact transport for each automatic run.</p>
        </div>
        <div class="space-y-4">
          <p class="text-sm text-gray-400">Sleep runs Organizer and Curator before training. Pending or invalid records are excluded from the frozen batch.</p>
          <label class="flex cursor-pointer items-start gap-3 text-sm text-gray-300">
            <input type="checkbox" class="mt-0.5 h-4 w-4 accent-emerald-600" bind:checked={config.enableS3Upload} />
            <span>
              <strong>Enable S3 artifact upload</strong>
              <span class="mt-1 block text-gray-500">Use configured S3 transport when the selected runner supports it.</span>
            </span>
          </label>
        </div>
        {#if config.enableS3Upload && capabilities && !capabilities.hasS3Configured}
          <div class="mt-4 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-100">
            S3 upload is enabled in policy, but S3 credentials were not detected in this server process.
          </div>
        {/if}
      </section>

      <div class="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-gray-700 bg-gray-900/70 p-5">
        <button type="submit" class="btn-primary" disabled={saving}>
          {saving ? 'Saving...' : 'Save automatic training settings'}
        </button>
      </div>
    </form>
    {/if}

    <section class="mt-6 rounded-xl border border-gray-700 bg-gray-900/70 p-5 sm:p-6">
      <div class="mb-5">
        <h4 class="m-0 text-lg font-semibold text-gray-100">Training-data composition</h4>
        <p class="mt-1 text-sm leading-relaxed text-gray-500">
          Manual and automatic runs share these settings. Examples are selected by objective, provenance, source weights, and the synthetic-data ceiling.
        </p>
      </div>

      {#if dataError}
        <div class="banner banner-error mb-4">{dataError}</div>
        <button type="button" class="btn-secondary mb-4" on:click={loadTrainingDataConfig}>Reload composition</button>
      {/if}
      {#if dataSavedMessage}
        <div class="banner banner-success mb-4">{dataSavedMessage}</div>
      {/if}

      {#if dataLoading}
        <div class="p-6 text-center text-sm text-gray-500 animate-pulse">Loading training-data composition...</div>
      {:else if dataSettings}
        <TrainingDataControls
          settings={dataSettings}
          disabled={dataSaving}
          on:settingsChange={handleDataSettingsChange}
        />
        <div class="mt-5 flex justify-end">
          <button type="button" class="btn-primary" on:click={saveTrainingDataConfig} disabled={dataSaving}>
            {dataSaving ? 'Saving...' : 'Save dataset composition'}
          </button>
        </div>
      {/if}
    </section>
  {/if}
</div>
