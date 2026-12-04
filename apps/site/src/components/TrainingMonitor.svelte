<script lang="ts">
  import { onMount } from 'svelte';
  import { apiFetch, readJsonSafe } from '../lib/client/api-config';
  import {
    trainingStreamSnapshot,
    trainingStreamConnection,
    trainingStreamError,
    useTrainingStream,
    reconnectTrainingStream,
    type TrainingStreamConnectionState,
    type TrainingStreamOperation as TrainingOperation,
  } from '../lib/stores/training-stream';

  let operations: TrainingOperation[] = [];
  let selectedOperationId: string | null = null;
  $: selectedOperation = operations.find(operation => operation.operation === selectedOperationId) ?? null;
  let loading = true;
  let error = '';
  let streamError = '';
  let streamConnection: TrainingStreamConnectionState = 'idle';
  let destroyed = false;
  let statusRead: AbortController | null = null;
  let streamVersion = 0;

  $: displayError = error || streamError;

  function validProgress(value: unknown): number | null {
    if (value === null || value === undefined || value === '') return null;
    const parsed = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(parsed)) return null;
    return Math.max(0, Math.min(100, parsed));
  }

  function clampProgress(value: unknown): number {
    return validProgress(value) ?? 0;
  }

  function applyOperations(next: TrainingOperation[]) {
    operations = Array.isArray(next) ? next : [];
    if (!operations.some(operation => operation.operation === selectedOperationId)) {
      selectedOperationId = (operations.find(operation => operation.overallStatus === 'running') ?? operations[0])?.operation ?? null;
    }
    loading = false;
  }

  async function loadOperations() {
    if (destroyed) return;
    statusRead?.abort();
    const read = new AbortController();
    statusRead = read;
    const versionAtStart = streamVersion;
    try {
      const res = await apiFetch('/api/training/status', { signal: read.signal });
      const data = await readJsonSafe<{ operations?: TrainingOperation[]; error?: string }>(res);
      if (destroyed || read.signal.aborted || streamVersion !== versionAtStart) return;
      if (!res.ok || !data || !Array.isArray(data.operations)) {
        throw new Error(data?.error || `Failed to load training operations (HTTP ${res.status})`);
      }
      applyOperations(data.operations);
      error = '';
    } catch (e) {
      if (!destroyed && !read.signal.aborted && streamVersion === versionAtStart) {
        error = (e as Error).message;
      }
    } finally {
      if (statusRead === read) {
        statusRead = null;
        if (!destroyed) loading = false;
      }
    }
  }

  function formatElapsedTime(seconds: number): string {
    const safeSeconds = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
    const hours = Math.floor(safeSeconds / 3600);
    const minutes = Math.floor((safeSeconds % 3600) / 60);
    const secs = safeSeconds % 60;
    if (hours > 0) return `${hours}h ${minutes}m ${secs}s`;
    if (minutes > 0) return `${minutes}m ${secs}s`;
    return `${secs}s`;
  }

  function getStageIcon(status: string): string {
    switch (status) {
      case 'completed': return '✅';
      case 'in_progress': return '🔄';
      case 'failed': return '❌';
      case 'skipped': return '⏭️';
      default: return '⏳';
    }
  }

  onMount(() => {
    destroyed = false;
    const releaseStream = useTrainingStream();
    const unsubSnapshot = trainingStreamSnapshot.subscribe(snapshot => {
      if (!snapshot || destroyed) return;
      streamVersion += 1;
      statusRead?.abort();
      statusRead = null;
      applyOperations(snapshot.operations ?? []);
      error = '';
    });
    const unsubConnection = trainingStreamConnection.subscribe(state => {
      if (destroyed) return;
      streamConnection = state;
      if (state === 'error') loading = false;
    });
    const unsubError = trainingStreamError.subscribe(err => {
      if (destroyed) return;
      streamError = err || '';
      if (streamError) loading = false;
    });
    return () => {
      destroyed = true;
      statusRead?.abort();
      statusRead = null;
      unsubSnapshot();
      unsubConnection();
      unsubError();
      releaseStream();
    };
  });
</script>

<div class="flex flex-col h-full">
  {#if displayError}
    <div class="p-4 text-red-600 dark:text-red-400" role="alert">
      <p>{displayError}</p>
      {#if operations.length > 0}<p>Showing the last successful training observations.</p>{/if}
      <div class="flex gap-2 mt-2">
        {#if streamConnection === 'error'}
          <button type="button" class="btn-secondary" on:click={reconnectTrainingStream}>Reconnect stream</button>
        {/if}
        <button type="button" class="btn-secondary" on:click={loadOperations}>Retry training operations</button>
      </div>
    </div>
  {/if}
  {#if loading}
    <div class="flex flex-col items-center justify-center h-full text-gray-500 dark:text-gray-400">Loading training operations...</div>
  {:else if operations.length === 0 && !displayError}
    <div class="flex flex-col items-center justify-center h-full text-gray-500 dark:text-gray-400">
      <div class="text-6xl mb-4 opacity-50">🔥</div>
      <div class="text-xl font-semibold mb-2 text-gray-900 dark:text-gray-100">No training operations found</div>
      <div class="text-sm">Training runs will appear here when started</div>
      <button type="button" class="btn-secondary mt-4" on:click={loadOperations}>Refresh</button>
    </div>
  {:else if operations.length > 0}
    <div class="grid grid-cols-[280px_1fr] gap-6 h-full overflow-hidden">
      <!-- Operations List -->
      <div class="flex flex-col gap-2 overflow-y-auto p-4 bg-white dark:bg-white/5 rounded-lg border border-black/10 dark:border-white/10">
        <div class="flex justify-between items-center mb-2">
          <h3 class="text-sm font-semibold uppercase text-gray-500 dark:text-gray-400">Recent Operations</h3>
          <button type="button" on:click={loadOperations} class="bg-transparent border-none text-xl cursor-pointer text-gray-500 dark:text-gray-400 p-1 hover:text-violet-600 dark:hover:text-violet-400" title="Refresh training operations">↻</button>
        </div>
        {#each operations as op}
          <button
            class="flex flex-col gap-1 p-3 bg-transparent border border-black/10 dark:border-white/10 rounded-md cursor-pointer text-left transition-all hover:bg-black/5 dark:hover:bg-white/5 {selectedOperation?.operation === op.operation ? 'bg-violet-600 dark:bg-violet-400 text-white dark:text-gray-900 border-violet-600 dark:border-violet-400' : ''}"
            on:click={() => selectedOperationId = op.operation}
          >
            <div class="text-sm font-medium whitespace-nowrap overflow-hidden text-ellipsis">{op.operation}</div>
            <div class="text-xs uppercase font-semibold {op.overallStatus === 'running' ? 'text-blue-500 dark:text-blue-400' : op.overallStatus === 'completed' ? 'text-green-500 dark:text-green-400' : op.overallStatus === 'failed' ? 'text-red-500 dark:text-red-400' : ''}">
              {op.overallStatus}
            </div>
            <div class="text-xs font-semibold">{clampProgress(op.overallProgress)}%</div>
          </button>
        {/each}
      </div>

      <!-- Operation Details -->
      {#if selectedOperation}
        {@const overallPercent = clampProgress(selectedOperation.overallProgress)}
        <div class="flex flex-col gap-6 overflow-y-auto p-6 bg-white dark:bg-white/5 rounded-lg border border-black/10 dark:border-white/10">
          <!-- Status Header -->
          <div class="flex justify-between items-center">
            <h2 class="text-xl font-semibold text-gray-900 dark:text-gray-100">{selectedOperation.operation}</h2>
            <div class="px-3 py-1 rounded-full text-xs font-semibold {selectedOperation.overallStatus === 'running' ? 'text-blue-500 dark:text-blue-400 bg-blue-500/10' : selectedOperation.overallStatus === 'completed' ? 'text-green-500 dark:text-green-400 bg-green-500/10' : selectedOperation.overallStatus === 'failed' ? 'text-red-500 dark:text-red-400 bg-red-500/10' : 'bg-gray-500/10'}">
              {selectedOperation.overallStatus.toUpperCase()}
            </div>
          </div>

          {#if selectedOperation.error}
            <p class="text-red-600 dark:text-red-400" role="alert">{selectedOperation.error}</p>
          {/if}

          <!-- Hung Process Warning -->
          {#if selectedOperation.isHung}
            <div class="p-4 bg-red-500/10 dark:bg-red-500/20 border border-red-500/30 rounded-lg text-red-600 dark:text-red-400 font-medium">
              ⚠️ No heartbeat for over 2 minutes - process may be stuck!
            </div>
          {/if}

          <!-- Metadata -->
          {#if selectedOperation.metadata}
            <div class="grid grid-cols-[repeat(auto-fit,minmax(200px,1fr))] gap-4">
              {#if selectedOperation.metadata.model}
                <div class="flex flex-col gap-1">
                  <span class="text-xs font-semibold uppercase text-gray-500 dark:text-gray-400">Model:</span>
                  <span class="text-sm font-medium text-gray-900 dark:text-gray-100">{selectedOperation.metadata.model}</span>
                </div>
              {/if}
              {#if selectedOperation.metadata.samples !== undefined}
                <div class="flex flex-col gap-1">
                  <span class="text-xs font-semibold uppercase text-gray-500 dark:text-gray-400">Samples:</span>
                  <span class="text-sm font-medium text-gray-900 dark:text-gray-100">{selectedOperation.metadata.samples}</span>
                </div>
              {/if}
              {#if selectedOperation.metadata.pod_id}
                <div class="flex flex-col gap-1">
                  <span class="text-xs font-semibold uppercase text-gray-500 dark:text-gray-400">Pod ID:</span>
                  <span class="text-sm font-medium text-gray-900 dark:text-gray-100 font-mono">{selectedOperation.metadata.pod_id}</span>
                </div>
              {/if}
              {#if selectedOperation.elapsedSeconds !== undefined}
                <div class="flex flex-col gap-1">
                  <span class="text-xs font-semibold uppercase text-gray-500 dark:text-gray-400">Elapsed:</span>
                  <span class="text-sm font-medium text-gray-900 dark:text-gray-100">{formatElapsedTime(selectedOperation.elapsedSeconds)}</span>
                </div>
              {/if}
            </div>
          {/if}

          <!-- Overall Progress -->
          <div class="flex flex-col gap-2">
            <div class="flex justify-between text-sm font-semibold text-gray-900 dark:text-gray-100">
              <span>Overall Progress</span>
              <span>{overallPercent}%</span>
            </div>
            <div class="h-6 bg-black/5 dark:bg-white/5 rounded-xl overflow-hidden">
              <div
                class="h-full bg-violet-600 dark:bg-violet-400 transition-all duration-300"
                style="width: {overallPercent}%"
              ></div>
            </div>
          </div>

          <!-- Stage Details -->
          <div>
            <h3 class="text-base font-semibold mb-4 text-gray-900 dark:text-gray-100">Stages</h3>
            {#each selectedOperation.stages as stage}
              {@const stageProgress = validProgress(stage.progress)}
              <div class="p-4 border border-black/10 dark:border-white/10 rounded-lg mb-3 {stage.status === 'in_progress' ? 'border-violet-600 dark:border-violet-400 bg-violet-600/5 dark:bg-violet-400/5' : ''}">
                <div class="flex items-center gap-3 mb-2">
                  <span class="text-xl">{getStageIcon(stage.status)}</span>
                  <span class="flex-1 font-medium capitalize text-gray-900 dark:text-gray-100">{stage.name}</span>
                  {#if stageProgress !== null}
                    <span class="text-sm font-semibold text-gray-500 dark:text-gray-400">{stageProgress}%</span>
                  {/if}
                </div>
                {#if stage.message}
                  <div class="text-sm text-gray-500 dark:text-gray-400 my-2">{stage.message}</div>
                {/if}
                {#if stage.error}<p class="text-sm text-red-600 dark:text-red-400" role="alert">{stage.error}</p>{/if}
                {#if stageProgress !== null}
                  <div class="h-2 bg-black/5 dark:bg-white/5 rounded overflow-hidden">
                    <div
                      class="h-full transition-all duration-300 {stage.status === 'in_progress' ? 'bg-blue-500' : stage.status === 'completed' ? 'bg-green-500' : stage.status === 'failed' ? 'bg-red-500' : 'bg-gray-400 opacity-30'}"
                      style="width: {stageProgress}%"
                    ></div>
                  </div>
                {/if}
              </div>
            {/each}
          </div>

          <!-- Last Heartbeat -->
          <div class="text-xs text-gray-500 dark:text-gray-400 text-right">
            Last heartbeat: {new Date(selectedOperation.lastHeartbeat).toLocaleString()}
          </div>
        </div>
      {/if}
    </div>
  {/if}
</div>

