<script lang="ts">
  export let stt: {
    model: string;
    device: 'cpu' | 'cuda';
    computeType: 'int8' | 'float16' | 'float32';
    language: string;
    useServer: boolean;
    vad: { voiceThreshold: number; silenceDelay: number; minDuration: number };
  };
  export let systemVoiceControl: {
    canConfigureDevices: boolean;
    kokoroDeviceLockedByEnvironment: boolean;
    whisperDeviceLockedByEnvironment: boolean;
    kokoroActiveDevice?: 'cpu' | 'cuda' | null;
    kokoroFallbackReason?: string | null;
  } | undefined = undefined;
  export let saving = false;
  export let hardwareButtonsEnabled = false;
  export let vadTestRecording = false;
  export let vadTestVolume = 0;
  export let vadTestSpeaking = false;
  export let vadTestTranscription = '';
  export let vadTestError: string | null = null;

  export let onToggleHardwareButtons: (enabled: boolean) => void;
  export let onStartVadTest: () => void;
  export let onCancelVadTest: () => void;
</script>

<div class="mt-8 p-6 bg-gray-50 dark:bg-gray-800 border-2 border-gray-200 dark:border-gray-700 rounded-xl">
  <h4 class="text-xl font-semibold text-gray-800 dark:text-gray-100 m-0 mb-5">🎤 Speech-to-Text (Whisper)</h4>

  <div class="mb-6">
    <label for="stt-model" class="block font-medium text-gray-700 dark:text-gray-300 mb-2 text-sm">Model Size</label>
    <select id="stt-model" bind:value={stt.model} disabled class="select-field">
      <option value="tiny.en">Tiny (~75MB, fastest)</option>
      <option value="base.en">Base (~140MB, balanced)</option>
      <option value="small.en">Small (~460MB, more accurate)</option>
      <option value="medium.en">Medium (~1.5GB, most accurate)</option>
    </select>
    <p class="mt-2 text-xs text-gray-500 dark:text-gray-400">Shared system server setting from etc/voice-servers.json.</p>
  </div>

  <div class="mb-6">
    <label for="stt-device" class="block font-medium text-gray-700 dark:text-gray-300 mb-2 text-sm">Processing Device</label>
    <select
      id="stt-device"
      bind:value={stt.device}
      disabled={saving || !systemVoiceControl?.canConfigureDevices || systemVoiceControl?.whisperDeviceLockedByEnvironment}
      class="select-field"
    >
      <option value="cpu">CPU</option>
      <option value="cuda">GPU (CUDA)</option>
    </select>
    <p class="mt-2 text-xs text-gray-500 dark:text-gray-400">
      {#if systemVoiceControl?.whisperDeviceLockedByEnvironment}
        Locked by the MH_WHISPER_DEVICE environment setting.
      {:else if !systemVoiceControl?.canConfigureDevices}
        Only the installation owner can change this shared system setting.
      {:else}
        Changing the device updates the shared server configuration and restarts Whisper if it is running.
      {/if}
    </p>
  </div>

  <div class="mb-6">
    <label for="stt-compute-type" class="block font-medium text-gray-700 dark:text-gray-300 mb-2 text-sm">Compute Type</label>
    <select id="stt-compute-type" bind:value={stt.computeType} disabled class="select-field">
      <option value="int8">INT8 (fastest, CPU-friendly)</option>
      <option value="float16">FLOAT16 (balanced, GPU-optimized)</option>
      <option value="float32">FLOAT32 (highest precision)</option>
    </select>
    <p class="mt-2 text-xs text-gray-500 dark:text-gray-400">This machine-level setting comes from etc/voice-servers.json.</p>
  </div>

  <div class="mb-6">
    <label for="stt-language" class="block font-medium text-gray-700 dark:text-gray-300 mb-2 text-sm">Language</label>
    <select id="stt-language" bind:value={stt.language} disabled={saving} class="select-field">
      <option value="en">English</option><option value="es">Spanish</option><option value="fr">French</option>
      <option value="de">German</option><option value="it">Italian</option><option value="pt">Portuguese</option>
      <option value="ja">Japanese</option><option value="ko">Korean</option><option value="zh">Chinese</option>
    </select>
  </div>

  <div class="mb-6">
    <label class="flex items-center gap-2 cursor-pointer font-normal">
      <input type="checkbox" bind:checked={stt.useServer} disabled={saving} />
      Use persistent Whisper server (recommended)
    </label>
    <p class="mt-2 text-xs text-gray-500 dark:text-gray-400">Persistent server keeps model in memory for instant transcription</p>
  </div>

  <div class="mt-8 pt-6 border-t-2 border-gray-200 dark:border-gray-700">
    <h5 class="my-4 text-gray-500 dark:text-gray-400 text-base font-semibold">🎧 Hardware Button Capture</h5>
    <div class="mb-6">
      <label class="flex items-center gap-2 cursor-pointer font-normal">
        <input
          type="checkbox"
          checked={hardwareButtonsEnabled}
          on:change={(e) => onToggleHardwareButtons(e.currentTarget.checked)}
          disabled={saving}
        />
        Enable earbud/headphone button capture
      </label>
      <p class="mt-2 text-xs text-gray-500 dark:text-gray-400">Allows play/pause buttons on Bluetooth earbuds and headphones to trigger voice input.</p>
    </div>
  </div>

  <div class="mt-8 pt-6 border-t-2 border-gray-200 dark:border-gray-700">
    <h5 class="my-4 text-gray-500 dark:text-gray-400 text-base font-semibold">⚙️ Voice Activity Detection Settings</h5>

    <div class="mb-6">
      <label for="vad-threshold" class="block font-medium text-gray-700 dark:text-gray-300 mb-2 text-sm">Voice Threshold: {stt.vad.voiceThreshold}</label>
      <input id="vad-threshold" type="range" min="0" max="100" step="1" bind:value={stt.vad.voiceThreshold} disabled={saving} class="range-slider" />
      <div class="flex justify-between text-xs text-gray-500 dark:text-gray-400 mt-1">
        <span>0 (Very Sensitive)</span><span>50</span><span>100 (Less Sensitive)</span>
      </div>
      <p class="mt-2 text-xs text-gray-500 dark:text-gray-400">How loud audio needs to be to register as speech.</p>
    </div>

    <div class="mb-6">
      <label for="vad-silence-delay" class="block font-medium text-gray-700 dark:text-gray-300 mb-2 text-sm">Silence Delay: {stt.vad.silenceDelay / 1000} seconds</label>
      <input id="vad-silence-delay" type="range" min="1000" max="30000" step="500" bind:value={stt.vad.silenceDelay} disabled={saving} class="range-slider" />
      <div class="flex justify-between text-xs text-gray-500 dark:text-gray-400 mt-1">
        <span>1s (Quick)</span><span>15s</span><span>30s (Patient)</span>
      </div>
      <p class="mt-2 text-xs text-gray-500 dark:text-gray-400">How long to wait in silence before auto-stopping.</p>
    </div>

    <div class="mb-6">
      <label for="vad-min-duration" class="block font-medium text-gray-700 dark:text-gray-300 mb-2 text-sm">Minimum Duration: {stt.vad.minDuration}ms</label>
      <input id="vad-min-duration" type="range" min="100" max="5000" step="100" bind:value={stt.vad.minDuration} disabled={saving} class="range-slider" />
      <div class="flex justify-between text-xs text-gray-500 dark:text-gray-400 mt-1">
        <span>100ms (Short)</span><span>2.5s</span><span>5s (Long)</span>
      </div>
      <p class="mt-2 text-xs text-gray-500 dark:text-gray-400">Minimum recording length to prevent accidental clicks.</p>
    </div>

    <div class="mt-6 p-6 bg-blue-50 dark:bg-blue-900/30 border-2 border-blue-500 dark:border-blue-400 rounded-xl">
      <div class="block font-medium text-gray-700 dark:text-gray-300 mb-2 text-sm">Test Voice Detection</div>
      <p class="mt-2 text-xs text-gray-500 dark:text-gray-400">Click to start recording. Speak naturally, and the system will auto-stop after silence.</p>

      {#if !vadTestRecording}
        <button class="w-full py-3 px-6 border-none rounded-lg font-semibold cursor-pointer transition-all mt-3 bg-blue-500 text-white hover:bg-blue-600 disabled:opacity-50 disabled:cursor-not-allowed" on:click={onStartVadTest} disabled={saving}>
          🎤 Start VAD Test
        </button>
      {:else}
        <div class="flex flex-col gap-4">
          <div class="flex flex-col gap-2">
            <div class="text-sm font-semibold text-gray-800 dark:text-gray-100 flex justify-between items-center">
              Volume: {vadTestVolume.toFixed(0)}
              {#if vadTestSpeaking}
                <span class="text-red-500 font-bold animate-pulse">🔴 SPEAKING</span>
              {:else}
                <span class="text-gray-400">⚪ Silence</span>
              {/if}
            </div>
            <div class="relative h-10 bg-gray-200 dark:bg-gray-700 rounded-lg overflow-hidden">
              <div class="h-full transition-[width] duration-100 {vadTestSpeaking ? 'bg-gradient-to-r from-red-500 to-red-400' : 'bg-gradient-to-r from-blue-500 to-blue-400'}" style="width: {vadTestVolume}%"></div>
              <div class="absolute top-0 bottom-0 w-[3px] bg-amber-400 shadow-[0_0_8px_rgba(251,191,36,0.8)]" style="left: {stt.vad.voiceThreshold}%"></div>
            </div>
          </div>
          <button class="w-full py-3 px-6 border-none rounded-lg font-semibold cursor-pointer transition-all bg-red-500 text-white hover:bg-red-600" on:click={onCancelVadTest}>
            ❌ Cancel
          </button>
        </div>
      {/if}

      {#if vadTestTranscription}
        <div class="mt-4 p-4 bg-green-100 dark:bg-green-500/10 border border-emerald-500 dark:border-emerald-400 rounded-lg">
          <strong class="text-emerald-600 dark:text-emerald-400 text-sm">Transcription:</strong>
          <p class="mt-2 text-gray-800 dark:text-gray-100 text-[0.95rem]">{vadTestTranscription}</p>
        </div>
      {/if}

      {#if vadTestError}
        <div class="mt-4 p-3 bg-red-100 dark:bg-red-500/10 border border-red-500 dark:border-red-400 rounded-lg text-red-600 dark:text-red-400 text-sm">{vadTestError}</div>
      {/if}
    </div>
  </div>
</div>

<style>
  .range-slider { @apply w-full h-1.5 rounded-sm bg-gray-200 dark:bg-gray-700 outline-none appearance-none; }
  .range-slider::-webkit-slider-thumb { @apply appearance-none w-5 h-5 rounded-full bg-violet-600 cursor-pointer; }
  .range-slider::-moz-range-thumb { @apply w-5 h-5 rounded-full bg-violet-600 cursor-pointer border-none; }
</style>
