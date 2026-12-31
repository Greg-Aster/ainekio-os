<script lang="ts">
  import { getStatusIcon, getStatusText } from './status-helpers';
  import type { ServerInfo, SpeechOutputState } from './types';
  import {
    allVoiceLanesUseKiolec,
    anyVoiceLaneUsesKiolec,
    anyVoiceLaneUsesKokoro,
    type QuickVoiceInnerProvider,
    type QuickVoiceProvider,
  } from './voice-and-storage';

  export let servers: ServerInfo[] = [];
  export let voicePrefsLoaded = false;
  export let savingVoicePref = false;
  export let voiceOutputTarget: SpeechOutputState = 'browser';
  export let voiceTtsProvider: QuickVoiceProvider = 'kokoro';
  export let voiceTtsInnerProvider: QuickVoiceInnerProvider = 'same';
  export let voiceTtsFeatureProviders: Record<string, string> = {};
  export let voiceActions: Record<string, boolean> = {};
  export let voiceRemoteUrlInputs: Record<string, string> = {};
  export let isOwnerAccess = false;
  export let canWriteAccess = true;

  export let onOpenVoiceSettings: () => void;
  export let onSaveVoiceQuickPref: (patch: { outputTarget?: SpeechOutputState; provider?: QuickVoiceProvider; innerProvider?: QuickVoiceInnerProvider }) => void;
  export let onControlServer: (server: ServerInfo, action: 'start' | 'stop') => void;
  export let onSetVoiceServiceTarget: (server: ServerInfo, target: 'local' | 'remote', customRemoteUrl?: string) => void;
  export let onUpdateVoiceRemoteUrlInput: (serverName: string, value: string) => void;

  const speechDestinations: Array<{ id: SpeechOutputState; label: string }> = [
    { id: 'browser', label: 'Browser' },
    { id: 'body-control', label: 'Body Control' },
    { id: 'off', label: 'Off' },
  ];

  const ttsEngines: Array<{ id: QuickVoiceProvider; label: string }> = [
    { id: 'kokoro', label: 'Kokoro' },
    { id: 'kiolec', label: 'Kiolec' },
    { id: 'piper', label: 'Piper' },
  ];

  $: effectiveInnerProvider = voiceTtsInnerProvider === 'same' ? voiceTtsProvider : voiceTtsInnerProvider;
  $: kiolecOwnsAllLanes = voicePrefsLoaded && allVoiceLanesUseKiolec(voiceTtsProvider, voiceTtsInnerProvider, voiceTtsFeatureProviders);
  $: kiolecActiveOnAnyLane = voicePrefsLoaded && anyVoiceLaneUsesKiolec(voiceTtsProvider, voiceTtsInnerProvider, voiceTtsFeatureProviders);
  $: kokoroRequired = !voicePrefsLoaded || anyVoiceLaneUsesKokoro(voiceTtsProvider, voiceTtsInnerProvider, voiceTtsFeatureProviders);
</script>

<!-- 3. Voice Services (Whisper STT & Kokoro/Piper TTS) -->
{#if servers.length > 0}
  <div class="flex items-center gap-2 pt-1 font-semibold text-xs text-gray-500 dark:text-gray-400 uppercase tracking-wide">
    <span class="text-base">🎤</span>
    <span class="flex-1">Voice Services (STT & TTS)</span>
    <button type="button" class="normal-case font-normal text-[0.6875rem] text-violet-600 dark:text-violet-400 underline bg-transparent border-0 p-0 cursor-pointer" on:click={onOpenVoiceSettings}>
      Voice settings
    </button>
  </div>

  {#if voicePrefsLoaded}
    <div class="border border-black/10 dark:border-white/10 rounded-lg p-2.5 bg-white dark:bg-gray-800 flex flex-col gap-2">
      <div class="flex items-center justify-between gap-2 text-xs">
        <span class="text-gray-600 dark:text-gray-300 font-medium">Speech Output</span>
        <div class="flex gap-1 bg-black/5 dark:bg-white/5 p-0.5 rounded">
          {#each speechDestinations as dest (dest.id)}
            <button
              type="button"
              class="px-2 py-0.5 rounded text-[0.65rem] font-semibold border-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed {voiceOutputTarget === dest.id ? 'bg-violet-600 text-white' : 'bg-transparent text-gray-600 dark:text-gray-300'}"
              disabled={savingVoicePref || !canWriteAccess}
              on:click={() => onSaveVoiceQuickPref({ outputTarget: dest.id })}
            >
              {dest.label}
            </button>
          {/each}
        </div>
      </div>
      <div class="flex items-center justify-between gap-2 text-xs">
        <span class="text-gray-600 dark:text-gray-300 font-medium">TTS Engine</span>
        <div class="flex gap-1 bg-black/5 dark:bg-white/5 p-0.5 rounded">
          {#each ttsEngines as eng (eng.id)}
            <button
              type="button"
              class="px-2 py-0.5 rounded text-[0.65rem] font-semibold border-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed {voiceTtsProvider === eng.id ? 'bg-violet-600 text-white' : 'bg-transparent text-gray-600 dark:text-gray-300'}"
              disabled={savingVoicePref || !canWriteAccess}
              on:click={() => onSaveVoiceQuickPref({ provider: eng.id })}
            >
              {eng.label}
            </button>
          {/each}
        </div>
      </div>
    </div>
  {/if}
  {#if kiolecActiveOnAnyLane}
    <div class="border border-emerald-500/30 rounded-lg p-3 bg-emerald-50/50 dark:bg-emerald-950/25">
      <div class="flex items-start gap-2.5">
        <span class="text-lg leading-none">🟢</span>
        <div class="flex-1 min-w-0">
          <div class="flex items-center justify-between gap-2">
            <div class="font-semibold text-sm text-gray-900 dark:text-gray-100">Kiolec TTS</div>
            <span class="px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-[0.65rem] font-semibold">
              In-Process • Zero-Daemon
            </span>
          </div>
          <div class="text-xs text-gray-600 dark:text-gray-300 mt-0.5">
            {#if kiolecOwnsAllLanes}
              Active across all voice features • No external Kokoro daemon required
            {:else if voiceTtsProvider === 'kiolec'}
              Active for Conversation • Split voice routing enabled
            {:else}
              Active for selected features • Conversation uses {voiceTtsProvider}
            {/if}
          </div>
        </div>
      </div>
    </div>
  {/if}
{/if}

{#each servers as server (server.name)}
  {@const currentTarget = server.details?.target === 'remote' ? 'remote' : 'local'}
  {@const kokoroStandby = server.name === 'kokoro' && !kokoroRequired && server.status !== 'running'}
  <div class="border border-black/10 dark:border-white/10 rounded-lg p-3 bg-white dark:bg-gray-800 transition-all">
    <div class="mb-2">
      <div class="flex items-start gap-2.5">
        <span class="text-lg leading-none">{kokoroStandby ? '⚪' : getStatusIcon(server)}</span>
        <div class="flex-1 min-w-0">
          <div class="flex items-center justify-between gap-2">
            <div class="font-semibold text-sm text-gray-900 dark:text-gray-100">{server.displayName}</div>
            <div class="flex gap-1 bg-black/5 dark:bg-white/5 p-0.5 rounded" role="group" aria-label={`${server.displayName} host target`}>
              <button
                type="button"
                class="px-1.5 py-0.5 rounded text-[0.65rem] font-semibold border-0 cursor-pointer {currentTarget === 'local' ? 'bg-violet-600 text-white' : 'bg-transparent text-gray-600 dark:text-gray-300'}"
                disabled={voiceActions[`${server.name}-target`] || !isOwnerAccess}
                on:click={() => onSetVoiceServiceTarget(server, 'local')}
                title="Run on this host (127.0.0.1)"
              >
                Local
              </button>
              <button
                type="button"
                class="px-1.5 py-0.5 rounded text-[0.65rem] font-semibold border-0 cursor-pointer {currentTarget === 'remote' ? 'bg-cyan-600 text-white' : 'bg-transparent text-gray-600 dark:text-gray-300'}"
                disabled={voiceActions[`${server.name}-target`] || !isOwnerAccess}
                on:click={() => onSetVoiceServiceTarget(server, 'remote')}
                title="Route to Remote Server (dndiy) or custom URL"
              >
                Remote
              </button>
            </div>
          </div>
          <div class="text-xs text-gray-500 dark:text-gray-400 mt-0.5">
            {#if kokoroStandby}
              Standby (not required while Kiolec is active)
            {:else}
              {getStatusText(server)}
              {#if server.status === 'running' && server.details?.pid}
                • PID: {server.details.pid}
              {/if}
            {/if}
          </div>
          {#if server.details?.url}
            <div class="text-[0.6875rem] text-gray-500 dark:text-gray-400 break-all font-mono">{server.details.url}</div>
          {/if}
        </div>
      </div>
    </div>

    {#if currentTarget === 'remote'}
      <div class="flex gap-1.5 mt-2">
        <input
          type="text"
          class="flex-1 min-w-0 rounded border border-gray-300 dark:border-gray-700 bg-transparent px-2 py-1 text-[0.6875rem] font-mono text-gray-800 dark:text-gray-200 disabled:opacity-50 disabled:cursor-not-allowed"
          placeholder="Default remote host URL (or http://dndiy:port)"
          disabled={voiceActions[`${server.name}-target`] || !isOwnerAccess}
          value={voiceRemoteUrlInputs[server.name] ?? server.details?.remoteUrl ?? ''}
          on:input={event => onUpdateVoiceRemoteUrlInput(server.name, event.currentTarget.value)}
        />
        <button
          type="button"
          class="px-2 py-1 rounded bg-cyan-600 text-white text-[0.6875rem] font-semibold border-0 cursor-pointer disabled:opacity-50"
          disabled={voiceActions[`${server.name}-target`] || !isOwnerAccess}
          on:click={() => onSetVoiceServiceTarget(server, 'remote', voiceRemoteUrlInputs[server.name] ?? '')}
        >
          Save URL
        </button>
      </div>
    {:else if server.installed}
      <div class="flex gap-2">
        {#if server.status === 'running'}
          <button class="flex-1 py-1.5 px-3 border-none rounded-md text-xs font-semibold cursor-pointer transition-all bg-red-500 text-white hover:bg-red-600 disabled:opacity-50 disabled:cursor-not-allowed" on:click={() => onControlServer(server, 'stop')} disabled={voiceActions[`${server.name}-stop`] || !isOwnerAccess}>
            {voiceActions[`${server.name}-stop`] ? '...' : 'Stop'}
          </button>
        {:else}
          <button class="flex-1 py-1.5 px-3 border-none rounded-md text-xs font-semibold cursor-pointer transition-all bg-emerald-500 text-white hover:bg-emerald-600 disabled:opacity-50 disabled:cursor-not-allowed" on:click={() => onControlServer(server, 'start')} disabled={voiceActions[`${server.name}-start`] || !isOwnerAccess}>
            {voiceActions[`${server.name}-start`] ? '...' : 'Start'}
          </button>
        {/if}
      </div>
    {:else if server.status !== 'unknown'}
      <div class="text-xs text-gray-500 dark:text-gray-400 italic p-2 text-center bg-black/5 dark:bg-white/5 rounded-md">Not installed locally (switch to Remote to use remote host)</div>
    {/if}

    {#if !kokoroStandby && (server.details?.error || (server.details?.readiness === 'error' && server.details.health?.message))}
      <div class="banner banner-error mt-2">{server.details.error || server.details.health.message}</div>
    {/if}

    {#if server.details && server.status === 'running'}
      <div class="flex flex-wrap gap-1.5 mt-2 pt-2 border-t border-black/10 dark:border-white/10">
        {#if server.details.health?.model}
          <span class="inline-block px-2 py-0.5 bg-violet-500/10 dark:bg-violet-400/15 text-violet-600 dark:text-violet-400 rounded text-[0.68rem] font-medium">Model: {server.details.health.model}</span>
        {/if}
        {#if server.details.health?.device}
          <span class="inline-block px-2 py-0.5 bg-violet-500/10 dark:bg-violet-400/15 text-violet-600 dark:text-violet-400 rounded text-[0.68rem] font-medium">Device: {server.details.health.device}</span>
        {/if}
        {#if server.details.health?.defaults?.voice}
          <span class="inline-block px-2 py-0.5 bg-violet-500/10 dark:bg-violet-400/15 text-violet-600 dark:text-violet-400 rounded text-[0.68rem] font-medium">Voice: {server.details.health.defaults.voice}</span>
        {/if}
      </div>
    {/if}
  </div>
{/each}
