<script lang="ts">
  import { onMount } from 'svelte';
  import { runProfileSyncAgent } from '../../lib/client/profile-sync';
  import { activeView, statusRefreshTrigger, systemSection } from '../../stores/navigation';
  import type {
    ApiFetchFn,
    EventBusInfo,
    ProfileStorageSummary,
    ReadJsonFn,
    RemoteSyncConfig,
    StorageDeviceOption,
  } from './types';
  import { runProfileSyncRequest, switchProfileLocationRequest } from './voice-and-storage';

  export let profileStorage: ProfileStorageSummary | null = null;
  export let storageDevices: StorageDeviceOption[] = [];
  export let syncConfig: RemoteSyncConfig | null = null;
  export let storageError = '';
  export let eventBus: EventBusInfo | null = null;
  export let actionInProgress: string | null = null;
  export let isOwnerAccess = false;
  export let canWriteAccess = true;
  export let apiFetch: ApiFetchFn;
  export let readJson: ReadJsonFn;

  export let onReloadStorage: () => Promise<void>;
  export let onRefreshStatus: () => Promise<void>;

  let switchingStorage = false;
  let syncingProfile = false;
  let syncProgressMessage = '';
  let storageNotice = '';
  let syncAbort: AbortController | undefined;
  let disposed = false;

  onMount(() => () => {
    disposed = true;
    syncAbort?.abort();
  });

  $: writableMountedDevices = storageDevices.filter(d => d.mounted && d.writable);

  function openStorageSettings() {
    systemSection.set('storage');
    activeView.set('system');
  }

  async function switchProfileLocation(targetPath: string) {
    if (!canWriteAccess || switchingStorage) return;
    switchingStorage = true;
    storageError = '';
    storageNotice = '';
    try {
      const notice = await switchProfileLocationRequest(apiFetch, readJson, targetPath);
      if (disposed) return;
      storageNotice = notice;
      statusRefreshTrigger.update(n => n + 1);
      await onReloadStorage();
    } catch (error) {
      if (!disposed) storageError = error instanceof Error ? error.message : String(error);
    } finally {
      if (!disposed) switchingStorage = false;
    }
  }

  async function triggerProfileSync() {
    if (!canWriteAccess || syncingProfile) return;
    syncAbort?.abort();
    const current = (syncAbort = new AbortController());
    syncingProfile = true;
    storageError = '';
    storageNotice = '';
    syncProgressMessage = 'Starting Profile Sync...';
    try {
      const notice = await runProfileSyncRequest({
        runProfileSyncAgent,
        signal: current.signal,
        onProgress: msg => { if (!current.signal.aborted && !disposed) syncProgressMessage = msg; },
      });
      if (current.signal.aborted || disposed) return;
      storageNotice = notice;
      statusRefreshTrigger.update(n => n + 1);
      await onReloadStorage();
    } catch (error) {
      if (!current.signal.aborted && !disposed) storageError = error instanceof Error ? error.message : String(error);
    } finally {
      if (syncAbort === current && !disposed) {
        syncingProfile = false;
        syncProgressMessage = '';
      }
    }
  }

  async function controlEventBus(action: 'start' | 'stop' | 'restart') {
    if (!isOwnerAccess) return;
    actionInProgress = `eventbus-${action}`;
    try {
      const response = await apiFetch('/api/event-bus-status', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }),
      });
      const data = await readJson(response);
      if (disposed) return;
      if (!response.ok || !data?.success) {
        alert(`Failed to ${action} Event Bus: ${data?.error || `HTTP ${response.status}`}`);
      } else {
        await onRefreshStatus();
      }
    } catch (error) {
      if (!disposed) alert(`Error ${action}ing Event Bus: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (!disposed) actionInProgress = null;
    }
  }
</script>

<!-- 4. Memories & Persona Location (Storage & Remote Sync) -->
{#if profileStorage || syncConfig}
  <div class="flex items-center gap-2 pt-1 font-semibold text-xs text-gray-500 dark:text-gray-400 uppercase tracking-wide">
    <span class="text-base">💾</span>
    <span class="flex-1">Memories & Persona Location</span>
    <button type="button" class="normal-case font-normal text-[0.6875rem] text-violet-600 dark:text-violet-400 underline bg-transparent border-0 p-0 cursor-pointer" on:click={openStorageSettings}>
      Manage storage
    </button>
  </div>

  <div class="border border-black/10 dark:border-white/10 rounded-lg p-3 bg-white dark:bg-gray-800 flex flex-col gap-2">
    {#if storageError}
      <div class="rounded border border-red-500/30 bg-red-500/10 px-2 py-1 text-[0.6875rem] text-red-600 dark:text-red-300" role="alert">
        {storageError}
      </div>
    {:else if storageNotice}
      <div class="rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-1 text-[0.6875rem] text-emerald-700 dark:text-emerald-300" role="status">
        {storageNotice}
      </div>
    {/if}

    {#if profileStorage}
      <div class="flex items-center justify-between text-xs">
        <span class="font-medium text-gray-700 dark:text-gray-300">Active Profile Path</span>
        <span class="px-1.5 py-0.5 rounded bg-violet-500/15 text-violet-600 dark:text-violet-400 text-[0.65rem] font-bold uppercase">
          {profileStorage.isEncrypted ? '🔒 Encrypted' : profileStorage.storageType || 'internal'}
        </span>
      </div>
      <div class="text-[0.6875rem] font-mono text-gray-600 dark:text-gray-400 break-all bg-black/[0.03] dark:bg-white/[0.03] px-2 py-1 rounded">
        {profileStorage.currentPath}
      </div>

      {#if writableMountedDevices.length > 0 || profileStorage.usingCustomPath}
        <label class="flex items-center justify-between gap-2 text-[0.6875rem] text-gray-500 dark:text-gray-400">
          <span class="shrink-0">Switch Location:</span>
          <select
            class="min-w-0 flex-1 rounded border border-gray-300 dark:border-white/15 bg-white dark:bg-gray-900 px-1.5 py-0.5 text-[0.6875rem] font-medium text-gray-800 dark:text-gray-100 disabled:opacity-50 disabled:cursor-not-allowed"
            value={profileStorage.usingCustomPath ? profileStorage.currentPath : '__default__'}
            disabled={switchingStorage || !canWriteAccess}
            on:change={event => switchProfileLocation(event.currentTarget.value)}
          >
            <option value="__default__">Local Default ({profileStorage.defaultPath})</option>
            {#each writableMountedDevices as dev (dev.id)}
              <option value={dev.suggestedPath}>{dev.label} ({dev.type} • {dev.freeSpaceFormatted} free)</option>
            {/each}
          </select>
        </label>
      {/if}
    {/if}

    {#if syncConfig}
      <div class="pt-2 border-t border-black/10 dark:border-white/10 flex flex-col gap-1.5">
        <div class="flex items-center justify-between text-xs">
          <span class="font-medium text-gray-700 dark:text-gray-300">Remote Profile Sync</span>
          {#if syncConfig.configured}
            <button
              type="button"
              class="px-2 py-0.5 rounded bg-cyan-600 hover:bg-cyan-700 text-white text-[0.68rem] font-semibold border-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
              disabled={syncingProfile || !canWriteAccess}
              on:click={triggerProfileSync}
            >
              {syncingProfile ? '↻ Syncing…' : '↻ Sync Now'}
            </button>
          {/if}
        </div>
        {#if syncConfig.configured}
          <div class="text-[0.6875rem] text-gray-500 dark:text-gray-400 break-all">
            Host: {syncConfig.serverUrl}
            {#if syncConfig.lastSyncAt}
              • Last: {new Date(syncConfig.lastSyncAt).toLocaleTimeString()}
            {/if}
          </div>
          {#if syncProgressMessage}
            <div class="text-[0.6875rem] text-cyan-600 dark:text-cyan-400">{syncProgressMessage}</div>
          {/if}
        {:else}
          <div class="text-[0.6875rem] text-gray-500 dark:text-gray-400">
            Not configured — use Sync icon in Left Sidebar or Storage settings to connect remote host.
          </div>
        {/if}
      </div>
    {/if}
  </div>
{/if}

<!-- 5. Event Bus (Telemetry) -->
<div class="border rounded-lg p-3 bg-white dark:bg-gray-800 transition-all {eventBus?.running ? 'border-2 border-cyan-500/40 dark:border-cyan-400/40 bg-cyan-500/[0.02] dark:bg-cyan-400/[0.03]' : 'border-cyan-500/20 dark:border-cyan-400/20'}">
  <div class="mb-2">
    <div class="flex items-start gap-2.5">
      <span class="text-lg leading-none">
        {#if !eventBus}⚪
        {:else if eventBus.running && eventBus.healthy}🟢
        {:else if eventBus?.running}🟡
        {:else}🔴{/if}
      </span>
      <div class="flex-1 min-w-0">
        <div class="font-semibold text-sm text-gray-900 dark:text-gray-100 mb-0.5">
          Event Bus
          <span class="inline-block px-1.5 py-0.5 ml-2 bg-cyan-500/15 dark:bg-cyan-400/20 text-cyan-600 dark:text-cyan-400 rounded text-[0.6rem] font-bold tracking-tight">Telemetry</span>
        </div>
        <div class="text-xs text-gray-500 dark:text-gray-400">
          {eventBus ? eventBus.running ? eventBus.healthy ? 'Running' : 'Unhealthy' : 'Stopped' : 'Status unavailable'}
        </div>
        <div class="text-xs text-gray-500 dark:text-gray-400">
          {eventBus?.endpoint}
          {#if eventBus?.running && eventBus?.eventCount !== undefined}
            • {eventBus.eventCount} events
          {/if}
        </div>
      </div>
    </div>
  </div>
  <div class="flex gap-2">
    {#if eventBus?.running}
      <button class="flex-1 py-1.5 px-3 border-none rounded-md text-xs font-semibold cursor-pointer transition-all bg-red-500 text-white hover:bg-red-600 disabled:opacity-50 disabled:cursor-not-allowed" on:click={() => controlEventBus('stop')} disabled={actionInProgress !== null || !isOwnerAccess}>
        {actionInProgress === 'eventbus-stop' ? '...' : 'Stop'}
      </button>
      <button class="flex-1 py-1.5 px-3 border-none rounded-md text-xs font-semibold cursor-pointer transition-all bg-amber-500 text-white hover:bg-amber-600 disabled:opacity-50 disabled:cursor-not-allowed" on:click={() => controlEventBus('restart')} disabled={actionInProgress !== null || !isOwnerAccess}>
        {actionInProgress === 'eventbus-restart' ? '...' : 'Restart'}
      </button>
    {:else}
      <button class="flex-1 py-1.5 px-3 border-none rounded-md text-xs font-semibold cursor-pointer transition-all bg-emerald-500 text-white hover:bg-emerald-600 disabled:opacity-50 disabled:cursor-not-allowed" on:click={() => controlEventBus('start')} disabled={actionInProgress !== null || !isOwnerAccess}>
        {actionInProgress === 'eventbus-start' ? '...' : 'Start'}
      </button>
    {/if}
  </div>
  {#if eventBus?.running && eventBus.subscribers !== undefined}
    <div class="flex flex-wrap gap-2 mt-2 pt-2 border-t border-black/10 dark:border-white/10">
      <span class="inline-block px-2 py-0.5 bg-cyan-500/10 dark:bg-cyan-400/15 text-cyan-600 dark:text-cyan-400 rounded text-[0.7rem] font-medium">📡 {eventBus.subscribers} subscriber{eventBus.subscribers !== 1 ? 's' : ''}</span>
    </div>
  {/if}
</div>
