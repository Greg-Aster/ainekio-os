<script lang="ts">
  import { onMount } from 'svelte';
  import { setBackendUrl } from '../../lib/client/api-config';
  import { activeView, statusRefreshTrigger, systemSection } from '../../stores/navigation';
  import {
    connectRemoteNodeRequest,
    disconnectRemoteNodeRequest,
    getRemoteServerTooltip,
    switchBigBrotherProviderRequest,
    switchDefaultBackendRequest,
    testRemoteNodeRequest,
  } from './status-helpers';
  import type {
    ApiFetchFn,
    AvailableModel,
    BackendAvailability,
    BigBrotherCliProvider,
    BigBrotherInfo,
    DefaultBackendTarget,
    LLMBackendInfo,
    ReadJsonFn,
  } from './types';

  export let llmBackend: LLMBackendInfo | null = null;
  export let bigBrother: BigBrotherInfo | null = null;
  export let backendAvailability: BackendAvailability;
  export let statusErrors: Record<string, string> = {};
  export let actionInProgress: string | null = null;
  export let isOwnerAccess = false;
  export let hostedUi = false;
  export let discoveredModels: AvailableModel[] = [];
  export let remoteHealthLoading = false;
  export let remoteHealthError = '';
  export let guiBrainNodeUrl = '';
  export let apiFetch: ApiFetchFn;
  export let readJson: ReadJsonFn;

  export let onCheckRemoteConnection: () => void;
  export let onRefreshStatusAndRegistry: () => Promise<void>;
  export let onRefreshStatus: () => Promise<void>;
  export let onRefreshAll: () => void;
  export let onActionFeedback: (notice: string, error: string) => void;
  export let onRemoteServerChanged: (next: BackendAvailability['remoteServer']) => void;

  let showRemoteNodeConfig = false;
  let remoteNodeUrlInput = '';
  let remoteNodeUsername = '';
  let remoteNodePassword = '';
  let remoteNodeSaveSession = true;
  let remoteNodeBusy: 'test' | 'connect' | 'disconnect' | null = null;
  let remoteNodeNotice = '';
  let remoteNodeError = '';
  let disposed = false;

  onMount(() => () => { disposed = true; });

  $: if (!remoteNodeUrlInput && backendAvailability.remoteServer?.configured && backendAvailability.remoteServer.serverUrl) {
    remoteNodeUrlInput = backendAvailability.remoteServer.serverUrl;
  }

  const backendOptions: Array<{ id: DefaultBackendTarget; label: string }> = [
    { id: 'llama-cpp', label: 'llama.cpp' },
    { id: 'ollama', label: 'Ollama' },
    { id: 'remote', label: 'Remote' },
    { id: 'auto', label: 'Auto' },
  ];

  const bigBrotherProviders: Array<{ id: BigBrotherCliProvider; label: string }> = [
    { id: 'qwen-code', label: 'Qwen 35B' },
    { id: 'codex', label: 'Codex' },
    { id: 'claude-code', label: 'Claude' },
    { id: 'gemini', label: 'Gemini' },
  ];

  function openBackendSettings() {
    systemSection.set('backend');
    activeView.set('system');
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('mh-open-system-tab', { detail: { tab: 'backend' } }));
    }
  }

  async function switchDefaultBackend(target: DefaultBackendTarget) {
    if (!isOwnerAccess || actionInProgress) return;
    actionInProgress = `backend-${target}`;
    onActionFeedback('', '');
    try {
      const notice = await switchDefaultBackendRequest(apiFetch, readJson, target);
      if (disposed) return;
      onActionFeedback(notice, '');
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('backend-changed', { detail: { backend: target } }));
      }
      statusRefreshTrigger.update(n => n + 1);
      await onRefreshStatus();
    } catch (error) {
      if (!disposed) onActionFeedback('', error instanceof Error ? error.message : String(error));
    } finally {
      if (!disposed) actionInProgress = null;
    }
  }

  async function testRemoteNode() {
    if (!isOwnerAccess) return;
    const serverUrl = remoteNodeUrlInput.trim() || backendAvailability.remoteServer.serverUrl || llmBackend?.remote?.serverUrl || '';
    if (!serverUrl || remoteNodeBusy) return;
    remoteNodeBusy = 'test'; remoteNodeError = ''; remoteNodeNotice = '';
    try {
      const res = await testRemoteNodeRequest({ apiFetch, readJson, serverUrl, username: remoteNodeUsername, password: remoteNodePassword });
      if (!disposed) remoteNodeNotice = res.notice;
    } catch (error) {
      if (!disposed) remoteNodeError = error instanceof Error ? error.message : String(error);
    } finally {
      if (!disposed) remoteNodeBusy = null;
    }
  }

  async function connectRemoteNode() {
    if (!isOwnerAccess) return;
    const serverUrl = remoteNodeUrlInput.trim();
    if (!serverUrl || remoteNodeBusy) return;
    remoteNodeBusy = 'connect'; remoteNodeError = ''; remoteNodeNotice = '';
    try {
      const res = await connectRemoteNodeRequest({
        apiFetch, readJson, serverUrl, saveCredentials: remoteNodeSaveSession, username: remoteNodeUsername, password: remoteNodePassword,
      });
      if (disposed) return;
      onRemoteServerChanged({ available: true, configured: true, serverUrl: res.serverUrl, connected: true });
      remoteNodePassword = '';
      showRemoteNodeConfig = false;
      remoteNodeNotice = `Connected to ${res.serverUrl}.`;
      statusRefreshTrigger.update(n => n + 1);
      await onRefreshStatusAndRegistry();
    } catch (error) {
      if (!disposed) remoteNodeError = error instanceof Error ? error.message : String(error);
    } finally {
      if (!disposed) remoteNodeBusy = null;
    }
  }

  async function disconnectRemoteNode() {
    if (!isOwnerAccess || remoteNodeBusy) return;
    remoteNodeBusy = 'disconnect'; remoteNodeError = ''; remoteNodeNotice = '';
    try {
      await disconnectRemoteNodeRequest(apiFetch, readJson);
      if (disposed) return;
      onRemoteServerChanged({ available: false, configured: false, serverUrl: undefined, connected: false });
      remoteNodeNotice = 'Remote compute node disconnected.';
      statusRefreshTrigger.update(n => n + 1);
      await onRefreshStatusAndRegistry();
    } catch (error) {
      if (!disposed) remoteNodeError = error instanceof Error ? error.message : String(error);
    } finally {
      if (!disposed) remoteNodeBusy = null;
    }
  }

  function applyGuiBrainNodeUrl() {
    try {
      setBackendUrl(guiBrainNodeUrl);
      const notice = guiBrainNodeUrl.trim()
        ? `GUI connected to Brain Node ${guiBrainNodeUrl.trim()}. Refreshing...`
        : 'GUI reset to same-origin Brain Node.';
      onActionFeedback(notice, '');
      statusRefreshTrigger.update(n => n + 1);
      onRefreshAll();
    } catch (error) {
      onActionFeedback('', error instanceof Error ? error.message : String(error));
    }
  }

  async function controlBigBrother(action: 'stop') {
    if (!isOwnerAccess) return;
    actionInProgress = `bigbrother-${action}`;
    try {
      const response = await apiFetch('/api/big-brother-status', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action }),
      });
      const data = await readJson(response);
      if (disposed) return;
      if (!response.ok || !data?.success) alert(`Failed to ${action} Big Brother: ${data?.error || `HTTP ${response.status}`}`);
      else await onRefreshStatus();
    } catch (error) {
      if (!disposed) alert(`Error ${action}ing Big Brother: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      if (!disposed) actionInProgress = null;
    }
  }

  async function switchBigBrotherProvider(provider: BigBrotherCliProvider) {
    if (!isOwnerAccess || actionInProgress) return;
    actionInProgress = `bb-provider-${provider}`;
    onActionFeedback('', '');
    try {
      const notice = await switchBigBrotherProviderRequest(apiFetch, readJson, provider);
      if (disposed) return;
      onActionFeedback(notice, '');
      statusRefreshTrigger.update(n => n + 1);
      await onRefreshStatus();
    } catch (error) {
      if (!disposed) onActionFeedback('', error instanceof Error ? error.message : String(error));
    } finally {
      if (!disposed) actionInProgress = null;
    }
  }
</script>

<!-- 1. Compute Host & Default LLM Backend -->
{#if llmBackend}
  <div class="flex items-center gap-2 pt-1 font-semibold text-xs text-gray-500 dark:text-gray-400 uppercase tracking-wide">
    <span class="text-base">🧠</span>
    <span class="flex-1">LLM Backend & Host</span>
    {#if statusErrors['LLM backend']}
      <span class="normal-case font-normal">Last known status · refresh unavailable</span>
    {/if}
  </div>

  <div class="border rounded-lg p-3 bg-white dark:bg-gray-800 border-black/10 dark:border-white/10">
    <div class="flex items-center justify-between mb-2">
      <span class="text-xs font-semibold text-gray-700 dark:text-gray-300">Default Backend</span>
      {#if isOwnerAccess}
        <button class="text-[0.6875rem] text-violet-600 dark:text-violet-400 underline bg-transparent border-0 p-0 cursor-pointer" on:click={openBackendSettings}>
          Configure backend
        </button>
      {/if}
    </div>
    <div class="grid grid-cols-4 gap-1 p-1 rounded-lg bg-black/5 dark:bg-white/5 mb-2.5" role="group" aria-label="Default LLM Backend">
      {#each backendOptions as option (option.id)}
        <button
          type="button"
          class="py-1 px-1 rounded text-[0.65rem] font-semibold transition-all cursor-pointer border-0 truncate {llmBackend.activeBackend === option.id ? 'bg-violet-600 text-white shadow-sm' : 'bg-transparent text-gray-600 dark:text-gray-300 hover:bg-black/5 dark:hover:bg-white/5'}"
          disabled={actionInProgress !== null || !isOwnerAccess}
          on:click={() => switchDefaultBackend(option.id)}
        >
          {option.label}
        </button>
      {/each}
    </div>

    {#if llmBackend.llamaCpp.configured}
      <div class="rounded-md p-2 mb-2 bg-black/[0.02] dark:bg-white/[0.03] border {llmBackend.activeBackend === 'llama-cpp' ? 'border-emerald-500/50' : 'border-gray-200 dark:border-gray-700'}">
        <div class="flex items-center justify-between text-xs">
          <strong>llama.cpp</strong>
          <span class={llmBackend.llamaCpp.running ? 'text-emerald-600 dark:text-emerald-400 font-semibold' : 'text-gray-500'}>
            {llmBackend.llamaCpp.running ? 'Running' : 'Offline'}
          </span>
        </div>
        <div class="text-xs font-mono mt-1 text-gray-800 dark:text-gray-200">{llmBackend.llamaCpp.model || 'No default model'}</div>
        <div class="text-[0.6875rem] text-gray-500 mt-0.5">{llmBackend.llamaCpp.endpoint}</div>
        {#if llmBackend.llamaCpp.error}<p class="text-xs text-red-500 mt-1 mb-0">{llmBackend.llamaCpp.error}</p>{/if}
      </div>
    {/if}

    {#if llmBackend.ollama.installed || llmBackend.activeBackend === 'ollama'}
      <div class="rounded-md p-2 mb-2 bg-black/[0.02] dark:bg-white/[0.03] border {llmBackend.activeBackend === 'ollama' ? 'border-emerald-500/50' : 'border-gray-200 dark:border-gray-700'}">
        <div class="flex items-center justify-between text-xs">
          <strong>Ollama</strong>
          <span class={llmBackend.ollama.running ? 'text-emerald-600 dark:text-emerald-400 font-semibold' : 'text-gray-500'}>
            {llmBackend.ollama.running ? 'Running' : llmBackend.ollama.installed ? 'Stopped' : 'Not installed'}
          </span>
        </div>
        {#if llmBackend.ollama.model}
          <div class="text-xs font-mono mt-1 text-gray-800 dark:text-gray-200">{llmBackend.ollama.model}</div>
        {/if}
        <div class="text-[0.6875rem] text-gray-500 mt-0.5">{llmBackend.ollama.endpoint}</div>
      </div>
    {/if}

    <div class="rounded-md p-2 mt-2 bg-black/[0.02] dark:bg-white/[0.03] border {backendAvailability.remoteServer.connected ? 'border-cyan-500/50' : 'border-gray-200 dark:border-gray-700'}">
      <div class="flex items-center justify-between text-xs gap-1">
        <span class="font-semibold text-gray-900 dark:text-gray-100">🌐 Remote Compute Node</span>
        <div class="flex items-center gap-2">
          {#if backendAvailability.remoteServer.configured || llmBackend.remote?.serverUrl}
            <button
              type="button"
              class="text-[0.6875rem] text-cyan-600 dark:text-cyan-400 underline bg-transparent border-0 p-0 cursor-pointer"
              on:click={onCheckRemoteConnection}
              disabled={remoteHealthLoading}
              title={getRemoteServerTooltip(backendAvailability.remoteServer, remoteHealthLoading, remoteHealthError, discoveredModels)}
            >
              {remoteHealthLoading ? 'Checking…' : backendAvailability.remoteServer.connected ? '🟢 Connected' : '🔴 Check host'}
            </button>
          {/if}
          <button
            type="button"
            class="text-[0.65rem] text-gray-600 dark:text-gray-300 underline bg-transparent border-0 p-0 cursor-pointer"
            on:click={() => {
              showRemoteNodeConfig = !showRemoteNodeConfig;
              if (!remoteNodeUrlInput) {
                remoteNodeUrlInput = backendAvailability.remoteServer.serverUrl || llmBackend?.remote?.serverUrl || '';
              }
            }}
          >
            {showRemoteNodeConfig ? 'Close' : (backendAvailability.remoteServer.configured || llmBackend.remote?.serverUrl) ? 'Edit Node' : '+ Connect Node'}
          </button>
        </div>
      </div>
      {#if backendAvailability.remoteServer.serverUrl || llmBackend.remote?.serverUrl}
        <div class="text-[0.6875rem] text-gray-500 dark:text-gray-400 mt-0.5 break-all">
          {backendAvailability.remoteServer.serverUrl || llmBackend.remote?.serverUrl}
        </div>
      {:else if !showRemoteNodeConfig}
        <div class="text-[0.6875rem] text-gray-500 dark:text-gray-400 mt-0.5">
          No remote compute node configured (e.g. dndiy or cloud host)
        </div>
      {/if}
      {#if remoteHealthError && !backendAvailability.remoteServer.connected}
        <div class="text-[0.6875rem] text-red-500 mt-0.5">{remoteHealthError}</div>
      {/if}
      {#if remoteNodeError}
        <div class="text-[0.6875rem] text-red-500 mt-1">{remoteNodeError}</div>
      {:else if remoteNodeNotice}
        <div class="text-[0.6875rem] text-emerald-600 dark:text-emerald-400 mt-1">{remoteNodeNotice}</div>
      {/if}

      {#if showRemoteNodeConfig}
        <div class="mt-2 pt-2 border-t border-black/10 dark:border-white/10 flex flex-col gap-1.5">
          <input
            type="url"
            class="w-full rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 px-2 py-1 text-[0.7rem] text-gray-900 dark:text-gray-100"
            placeholder="https://dndiy.ainek.io or http://192.168.1.x:4321"
            bind:value={remoteNodeUrlInput}
            disabled={remoteNodeBusy !== null || !isOwnerAccess}
          />
          <div class="grid grid-cols-2 gap-1">
            <input
              type="text"
              class="w-full rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 px-2 py-1 text-[0.68rem] text-gray-900 dark:text-gray-100"
              placeholder="Username (if auth)"
              bind:value={remoteNodeUsername}
              disabled={remoteNodeBusy !== null || !isOwnerAccess}
            />
            <input
              type="password"
              class="w-full rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 px-2 py-1 text-[0.68rem] text-gray-900 dark:text-gray-100"
              placeholder="Password"
              bind:value={remoteNodePassword}
              disabled={remoteNodeBusy !== null || !isOwnerAccess}
            />
          </div>
          <div class="flex gap-1.5">
            <button
              type="button"
              class="flex-1 py-1 px-2 rounded text-[0.68rem] font-semibold bg-gray-600 text-white hover:bg-gray-700 border-0 cursor-pointer disabled:opacity-50"
              disabled={remoteNodeBusy !== null || !remoteNodeUrlInput.trim() || !isOwnerAccess}
              on:click={testRemoteNode}
            >
              {remoteNodeBusy === 'test' ? 'Testing…' : 'Test'}
            </button>
            <button
              type="button"
              class="flex-1 py-1 px-2 rounded text-[0.68rem] font-semibold bg-cyan-600 text-white hover:bg-cyan-700 border-0 cursor-pointer disabled:opacity-50"
              disabled={remoteNodeBusy !== null || !remoteNodeUrlInput.trim() || !isOwnerAccess}
              on:click={connectRemoteNode}
            >
              {remoteNodeBusy === 'connect' ? 'Connecting…' : 'Connect'}
            </button>
            {#if backendAvailability.remoteServer.configured}
              <button
                type="button"
                class="py-1 px-2 rounded text-[0.68rem] font-semibold bg-red-500/80 text-white hover:bg-red-600 border-0 cursor-pointer disabled:opacity-50"
                disabled={remoteNodeBusy !== null || !isOwnerAccess}
                on:click={disconnectRemoteNode}
              >
                {remoteNodeBusy === 'disconnect' ? '…' : 'Disconnect'}
              </button>
            {/if}
          </div>
        </div>
      {/if}
    </div>

    {#if hostedUi || guiBrainNodeUrl}
      <div class="rounded-md p-2 mt-2 bg-black/[0.02] dark:bg-white/[0.03] border border-violet-500/30">
        <div class="flex items-center justify-between text-xs mb-1">
          <span class="font-semibold text-gray-900 dark:text-gray-100">🖥️ GUI Brain Node Target</span>
          <span class="text-[0.65rem] text-violet-600 dark:text-violet-400">{guiBrainNodeUrl ? 'Remote API' : 'Same-Origin'}</span>
        </div>
        <div class="flex gap-1">
          <input
            type="url"
            class="flex-1 min-w-0 rounded border border-gray-300 dark:border-gray-600 bg-white dark:bg-gray-900 px-2 py-1 text-[0.68rem] text-gray-900 dark:text-gray-100"
            placeholder="https://q6a.ainek.io"
            bind:value={guiBrainNodeUrl}
          />
          <button
            type="button"
            class="px-2 py-1 rounded text-[0.68rem] font-semibold bg-violet-600 text-white hover:bg-violet-700 border-0 cursor-pointer"
            on:click={applyGuiBrainNodeUrl}
          >
            Use Node
          </button>
        </div>
      </div>
    {/if}
  </div>
{/if}

<!-- Big Brother shared terminal session -->
<div class="border rounded-lg p-3 bg-white dark:bg-gray-800 transition-all {bigBrother?.sessionOpen ? 'border-2 border-purple-500/40 dark:border-purple-400/40 bg-purple-500/[0.02] dark:bg-purple-400/[0.03]' : 'border-purple-500/20 dark:border-purple-400/20'}">
  <div class="mb-2">
    <div class="flex items-start gap-2.5">
      <span class="text-lg leading-none">
        {#if !bigBrother}⚪
        {:else if bigBrother.running && bigBrother.healthy}🟢
        {:else if bigBrother?.sessionOpen}🟡
        {:else}🔴{/if}
      </span>
      <div class="flex-1 min-w-0">
        <div class="font-semibold text-sm text-gray-900 dark:text-gray-100 flex items-center justify-between gap-1">
          <span>Big Brother</span>
          {#if bigBrother?.provider}
            <span class="inline-block px-1.5 py-0.5 bg-purple-500/15 dark:bg-purple-400/20 text-purple-600 dark:text-purple-400 rounded text-[0.6rem] font-bold tracking-tight">
              {bigBrother.provider === 'qwen-code' ? 'Qwen 35B' : bigBrother.provider === 'codex' ? 'Codex' : bigBrother.provider === 'gemini' ? 'Gemini' : 'Claude Code'}
            </span>
          {/if}
        </div>
        <div class="text-xs text-gray-500 dark:text-gray-400">
          CLI / Subscription Escalation Host
        </div>
      </div>
    </div>
  </div>
  {#if bigBrother}
    <div class="grid grid-cols-4 gap-1 p-1 rounded bg-black/5 dark:bg-white/5 mb-2" role="group" aria-label="Big Brother CLI Provider">
      {#each bigBrotherProviders as cli (cli.id)}
        <button
          type="button"
          class="py-0.5 px-1 rounded text-[0.65rem] font-semibold cursor-pointer border-0 transition-all {bigBrother.provider === cli.id ? 'bg-purple-600 text-white' : 'bg-transparent text-gray-600 dark:text-gray-300 hover:bg-black/5 dark:hover:bg-white/5'}"
          disabled={actionInProgress !== null || !isOwnerAccess}
          on:click={() => switchBigBrotherProvider(cli.id)}
        >
          {cli.label}
        </button>
      {/each}
    </div>
  {/if}
  <div class="flex gap-2">
    {#if bigBrother?.sessionOpen}
      <button class="flex-1 py-1.5 px-3 border-none rounded-md text-xs font-semibold cursor-pointer transition-all bg-red-500 text-white hover:bg-red-600 disabled:opacity-50 disabled:cursor-not-allowed" on:click={() => controlBigBrother('stop')} disabled={actionInProgress !== null || !isOwnerAccess}>
        {actionInProgress === 'bigbrother-stop' ? '...' : 'Stop'}
      </button>
    {:else if bigBrother}
      <div class="w-full text-xs text-gray-500 dark:text-gray-400 italic p-1.5 text-center bg-black/5 dark:bg-white/5 rounded-md">Starts on demand when a role or Terminal requests it</div>
    {:else}
      <div class="text-xs text-gray-500 dark:text-gray-400">Status unavailable</div>
    {/if}
  </div>
  {#if bigBrother?.sessionOpen}
    <div class="flex flex-wrap gap-2 mt-2 pt-2 border-t border-black/10 dark:border-white/10">
      <span class="inline-block px-2 py-0.5 bg-purple-500/10 dark:bg-purple-400/15 text-purple-600 dark:text-purple-400 rounded text-[0.7rem] font-medium">{bigBrother.phase}</span>
    </div>
  {/if}
</div>
