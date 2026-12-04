<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { apiFetch, readJsonSafe } from '../lib/client/api-config';
  import { activeView, systemSection } from '../stores/navigation';
  import {
    trainingStreamSnapshot,
    trainingStreamConnection,
    trainingStreamError,
    useTrainingStream,
    reconnectTrainingStream,
    type TrainingStreamConnectionState,
    type TrainingStreamSnapshot,
  } from '../lib/stores/training-stream';
  import type { TrainingCandidateSummary, TrainingCleanupReceipt, TrainingTarget } from '@metahuman/core/training-schema';
  let candidates: TrainingCandidateSummary[] = [];
  let cleanup: TrainingCleanupReceipt[] = [];
  let selectedCandidate = '';
  let baselineModel = '';
  let baselineProvider: TrainingTarget = 'llama-cpp';
  let prompts = '';
  let notes = '';
  let checks: boolean[] = [];
  let reviewBusy = false;
  let reviewMessage = '';
  $: candidate = candidates.find(item => item.runLabel === selectedCandidate);

  function openModels() { systemSection.set('settings'); activeView.set('system'); }
  function openBackend() { systemSection.set('backend'); activeView.set('system'); }
  async function reviewAction(action: 'prepare' | 'test' | 'decide' | 'reopen', decision?: 'accepted' | 'rejected') {
    if (!candidate || reviewBusy) return;
    historyRead?.abort();
    reviewBusy = true;
    reviewMessage = '';
    try {
      const response = await apiFetch('/api/training/history', { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
          action, runLabel: candidate.runLabel, baselineModel, baselineProvider, prompts: prompts.split('\n').filter(line => line.trim()),
          reviewId: candidate.review?.id, decision, notes, checks,
        }) });
      const data = await readJsonSafe<{ success?: boolean; error?: string; result?: any }>(response);
      if (!response.ok || !data?.success) throw new Error(data?.error || `Candidate review failed (HTTP ${response.status})`);
      if (observation.signal.aborted) return;
      reviewMessage = action === 'prepare' ? 'Prepared ' + data.result.model + '. Run the review prompts next.'
        : action === 'test' ? 'Review each comparison below before deciding.'
        : action === 'reopen' ? 'Approval suspended. Prepare the artifact and run a fresh serving comparison.'
        : decision === 'accepted' ? 'Accepted for use. Open Model Settings to assign a role or select a previous model.'
        : 'Candidate rejected.';
      if (action === 'test') checks = data.result.cases.map(() => false);
    } catch (err) {
      if (!observation.signal.aborted) reviewMessage = (err as Error).message;
    } finally {
      reviewBusy = false;
      if (!observation.signal.aborted) await loadTrainingHistory();
    }
  }

  async function recoverCleanup(runLabel: string) {
    if (reviewBusy) return;
    historyRead?.abort();
    reviewBusy = true;
    reviewMessage = '';
    try {
      const response = await apiFetch('/api/training/history', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'recover-cleanup', runLabel }) });
      const body = await readJsonSafe<{ success?: boolean; error?: string; result?: any }>(response);
      if (!response.ok || !body?.success) throw new Error(body?.error || `Cleanup remains unconfirmed (HTTP ${response.status})`);
      if (observation.signal.aborted) return;
      reviewMessage = 'RunPod cleanup confirmed at ' + body.result.confirmedAt;
    } catch (err) {
      if (!observation.signal.aborted) reviewMessage = (err as Error).message;
    } finally {
      reviewBusy = false;
      if (!observation.signal.aborted) await loadTrainingHistory();
    }
  }

  interface TrainingRun {
    id: string;
    startTime: string;
    endTime?: string;
    status: 'running' | 'completed' | 'failed' | 'cancelled' | 'incomplete';
    pid?: number;
    method: 'local-lora' | 'remote-lora' | 'fine-tune';
    logFile: string;
    username?: string;
    baseModel?: string;
    duration?: string;
    error?: string;
  }

  interface CurrentTraining {
    success: boolean;
    running: boolean;
    pid: number;
    method: string;
    runLabel?: string;
    logFile?: string;
    cancelling: boolean;
  }
  let currentRun: CurrentTraining | null = null;
  let pastRuns: TrainingRun[] = [];
  let loading = true;
  let error = '';
  let streamError = '';
  let streamConnection: TrainingStreamConnectionState = 'idle';
  let cancelling = false;
  type TrainingRead = 'status' | 'history' | 'events' | 'console' | 'archive';
  let readErrors: Partial<Record<TrainingRead, string>> = {};
  const observation = new AbortController();
  let runningRead: AbortController | null = null;
  let historyRead: AbortController | null = null;
  let eventsRead: AbortController | null = null;
  let consoleRead: AbortController | null = null;
  let streamVersion = 0;

  // Current run monitoring
  let trainingLogs: Array<{ timestamp: string; event: string; details?: any }> = [];
  let consoleLogs: string[] = [];
  let consoleScrollContainer: HTMLDivElement | null = null;
  let eventsScrollContainer: HTMLDivElement | null = null;

  // Expanded run details
  let expandedRunId: string | null = null;
  let expandedLogs: string[] = [];
  let loadingLogs = false;
  let expandedLogRead: AbortController | null = null;

  function currentRunIdentity() {
    return currentRun?.runLabel ?? currentRun?.pid ?? null;
  }

  function applyHistoryData(
    nextRuns: TrainingRun[],
    nextCandidates: TrainingCandidateSummary[],
    nextCleanup: TrainingCleanupReceipt[],
  ) {
    const previousReviewId = candidates.find(item => item.runLabel === selectedCandidate)?.review?.id;
    pastRuns = nextRuns;
    candidates = nextCandidates;
    cleanup = nextCleanup;
    if (previousReviewId !== candidates.find(item => item.runLabel === selectedCandidate)?.review?.id) {
      checks = [];
      if (previousReviewId) reviewMessage = 'The serving comparison changed. Review its responses again; your draft notes are preserved.';
    }
  }

  function applyStreamSnapshot(snapshot: TrainingStreamSnapshot) {
    if (observation.signal.aborted) return;
    streamVersion += 1;
    runningRead?.abort();
    runningRead = null;
    eventsRead?.abort();
    eventsRead = null;
    consoleRead?.abort();
    consoleRead = null;
    if (!reviewBusy) {
      historyRead?.abort();
      historyRead = null;
    }

    const activeProc = snapshot.running?.isRunning && Array.isArray(snapshot.running.running)
      ? snapshot.running.running[0] ?? null
      : null;
    if (activeProc) {
      currentRun = {
        success: true,
        running: true,
        pid: activeProc.pid,
        method: activeProc.method || activeProc.name || '',
        runLabel: activeProc.runLabel,
        logFile: activeProc.logFile,
        cancelling: Boolean(activeProc.cancelling ?? activeProc.cancelRequestedAt),
      };
    } else {
      currentRun = null;
    }

    if (!reviewBusy && snapshot.history) {
      const nextRuns = Array.isArray(snapshot.history.runs) ? snapshot.history.runs : [];
      const nextCandidates = Array.isArray(snapshot.history.candidates) ? snapshot.history.candidates : [];
      const nextCleanup = Array.isArray(snapshot.running?.unconfirmedCleanup)
        ? snapshot.running.unconfirmedCleanup
        : Array.isArray(snapshot.history.cleanup) ? snapshot.history.cleanup : [];
      applyHistoryData(nextRuns, nextCandidates, nextCleanup);
    }

    if (snapshot.consoleLogs && Array.isArray(snapshot.consoleLogs.lines)) {
      consoleLogs = snapshot.consoleLogs.lines;
      void tick().then(() => {
        if (!observation.signal.aborted && consoleScrollContainer) {
          consoleScrollContainer.scrollTop = consoleScrollContainer.scrollHeight;
        }
      });
    }

    if (snapshot.logs && Array.isArray(snapshot.logs.logs)) {
      trainingLogs = snapshot.logs.logs;
      void tick().then(() => {
        if (!observation.signal.aborted && eventsScrollContainer) {
          eventsScrollContainer.scrollTop = eventsScrollContainer.scrollHeight;
        }
      });
    }

    const nextErrors = { ...readErrors };
    delete nextErrors.status;
    delete nextErrors.events;
    delete nextErrors.console;
    if (!reviewBusy) delete nextErrors.history;
    readErrors = nextErrors;
    loading = false;
  }

  async function readTraining<T extends { success: boolean }>(kind: TrainingRead, url: string, signal = observation.signal): Promise<T | null> {
    if (signal.aborted) return null;
    const liveRead = kind === 'status' || kind === 'events' || kind === 'console';
    const identity = currentRunIdentity();
    const versionAtStart = streamVersion;
    try {
      const response = await apiFetch(url, { signal });
      const data = await readJsonSafe<T & { error?: string }>(response);
      if (signal.aborted || (kind !== 'archive' && streamVersion !== versionAtStart) || (liveRead && currentRunIdentity() !== identity)) return null;
      if (!response.ok || !data?.success) throw new Error(data?.error || `Could not read training ${kind} (HTTP ${response.status})`);
      readErrors = { ...readErrors };
      delete readErrors[kind];
      return data;
    } catch (err) {
      if (!signal.aborted && (kind === 'archive' || streamVersion === versionAtStart) && (!liveRead || currentRunIdentity() === identity)) {
        readErrors = { ...readErrors, [kind]: (err as Error).message };
      }
      return null;
    }
  }

  async function loadRunningTraining() {
    if (observation.signal.aborted) return null;
    runningRead?.abort();
    const read = new AbortController();
    runningRead = read;
    const signal = AbortSignal.any([observation.signal, read.signal]);
    const identity = currentRunIdentity();
    const versionAtStart = streamVersion;
    try {
      const data = await readTraining<CurrentTraining>('status', '/api/training/running', signal);
      if (!data || signal.aborted || streamVersion !== versionAtStart || currentRunIdentity() !== identity) return null;
      if (data.running) {
        currentRun = data;
      } else {
        currentRun = null;
      }
      return data;
    } finally {
      if (runningRead === read) runningRead = null;
    }
  }

  async function loadPastRuns() {
    if (reviewBusy || observation.signal.aborted) return;
    historyRead?.abort();
    const read = new AbortController();
    historyRead = read;
    const signal = AbortSignal.any([observation.signal, read.signal]);
    const versionAtStart = streamVersion;
    try {
      const data = await readTraining<{ success: boolean; runs: TrainingRun[]; candidates: TrainingCandidateSummary[]; cleanup: TrainingCleanupReceipt[] }>('history', '/api/training/history', signal);
      if (!data || signal.aborted || reviewBusy || streamVersion !== versionAtStart) return;
      applyHistoryData(data.runs, data.candidates, data.cleanup);
    } finally {
      if (historyRead === read) historyRead = null;
    }
  }

  async function loadTrainingHistory() {
    if (reviewBusy || observation.signal.aborted) return;
    loading = true;
    try {
      await Promise.all([loadRunningTraining(), loadPastRuns()]);
    } finally {
      if (!observation.signal.aborted) loading = false;
    }
  }

  async function loadCurrentLogs() {
    if (observation.signal.aborted) return;
    eventsRead?.abort();
    consoleRead?.abort();
    const nextEventsRead = new AbortController();
    const nextConsoleRead = new AbortController();
    eventsRead = nextEventsRead;
    consoleRead = nextConsoleRead;
    const eventsSignal = AbortSignal.any([observation.signal, nextEventsRead.signal]);
    const consoleSignal = AbortSignal.any([observation.signal, nextConsoleRead.signal]);
    const identity = currentRunIdentity();
    const versionAtStart = streamVersion;
    await Promise.all([
      readTraining<{ success: boolean; logs: typeof trainingLogs }>('events', '/api/training/logs?maxLines=50', eventsSignal).then(async data => {
        if (!data || eventsSignal.aborted || streamVersion !== versionAtStart || currentRunIdentity() !== identity) return;
        trainingLogs = data.logs;
        await tick();
        if (!observation.signal.aborted && eventsScrollContainer) eventsScrollContainer.scrollTop = eventsScrollContainer.scrollHeight;
      }).finally(() => {
        if (eventsRead === nextEventsRead) eventsRead = null;
      }),
      readTraining<{ success: boolean; logs: string[] }>('console', '/api/training/console-logs?maxLines=200', consoleSignal).then(async data => {
        if (!data || consoleSignal.aborted || streamVersion !== versionAtStart || currentRunIdentity() !== identity) return;
        consoleLogs = data.logs;
        await tick();
        if (!observation.signal.aborted && consoleScrollContainer) consoleScrollContainer.scrollTop = consoleScrollContainer.scrollHeight;
      }).finally(() => {
        if (consoleRead === nextConsoleRead) consoleRead = null;
      }),
    ]);
  }

  async function refreshAll() {
    await loadTrainingHistory();
    if (currentRun && !observation.signal.aborted) {
      await loadCurrentLogs();
    }
  }

  async function cancelTraining() {
    if (!currentRun || cancelling || currentRun.cancelling) return;
    cancelling = true;
    error = '';
    try {
      const res = await apiFetch('/api/training/cancel', {
        method: 'POST',
      });

      const data = await readJsonSafe<{ success?: boolean; error?: string }>(res);
      if (res.ok && data?.success) {
        if (!observation.signal.aborted) await loadTrainingHistory();
      } else {
        throw new Error(data?.error || `Cancellation failed (HTTP ${res.status})`);
      }
    } catch (err) {
      console.error('[TrainingHistory] Failed to cancel:', err);
      if (!observation.signal.aborted) error = (err as Error).message;
    } finally {
      if (!observation.signal.aborted) cancelling = false;
    }
  }

  async function toggleRunDetails(runId: string) {
    expandedLogRead?.abort();
    expandedRunId = expandedRunId === runId ? null : runId;
    expandedLogs = [];
    loadingLogs = false;
    if (expandedRunId) await loadRunLogs(runId);
  }

  async function loadRunLogs(runId: string) {
    expandedLogRead?.abort();
    const read = new AbortController();
    expandedLogRead = read;
    const signal = AbortSignal.any([observation.signal, read.signal]);
    loadingLogs = true;
    readErrors = { ...readErrors };
    delete readErrors.archive;
    try {
      const run = pastRuns.find(item => item.id === runId);
      if (!run?.logFile) {
        expandedLogs = ['No log file available'];
        return;
      }
      const data = await readTraining<{ success: boolean; logs: string[] }>('archive', `/api/training/console-logs?file=${encodeURIComponent(run.logFile)}&maxLines=1000`, signal);
      if (data) expandedLogs = data.logs;
    } finally {
      if (expandedLogRead === read) expandedLogRead = null;
      if (!signal.aborted) loadingLogs = false;
    }
  }

  function formatTimestamp(timestamp: string): string {
    const date = new Date(timestamp.replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, 'T$1:$2:$3.$4Z'));
    return Number.isNaN(date.getTime()) ? timestamp : date.toLocaleString();
  }

  const runStatusPresentation = {
    running: { color: '#3b82f6', icon: '🔄' },
    completed: { color: '#10b981', icon: '✅' },
    failed: { color: '#ef4444', icon: '❌' },
    cancelled: { color: '#f59e0b', icon: '🛑' },
    incomplete: { color: '#6b7280', icon: '⚠️' },
  };

  onMount(() => {
    const releaseStream = useTrainingStream();
    const unsubSnapshot = trainingStreamSnapshot.subscribe(snapshot => {
      if (!snapshot) return;
      applyStreamSnapshot(snapshot);
    });
    const unsubConnection = trainingStreamConnection.subscribe(state => {
      if (observation.signal.aborted) return;
      streamConnection = state;
      if (state === 'error') loading = false;
    });
    const unsubError = trainingStreamError.subscribe(err => {
      if (observation.signal.aborted) return;
      streamError = err || '';
      if (streamError) loading = false;
    });

    return () => {
      observation.abort();
      runningRead?.abort();
      historyRead?.abort();
      eventsRead?.abort();
      consoleRead?.abort();
      expandedLogRead?.abort();
      unsubSnapshot();
      unsubConnection();
      unsubError();
      releaseStream();
    };
  });

</script>

<div class="p-6 max-w-[1400px] mx-auto">
  {#if loading && !currentRun && pastRuns.length === 0 && !streamError && Object.keys(readErrors).length === 0}
    <div class="flex flex-col items-center justify-center py-16 px-8 gap-4">
      <div class="w-10 h-10 border-4 border-gray-200 dark:border-gray-700 border-t-blue-500 rounded-full animate-spin"></div>
      <p>Loading training history...</p>
    </div>
  {:else}
    {#if error}
      <div class="bg-red-50 dark:bg-red-950 border border-red-200 dark:border-red-800 rounded-md p-4 mb-6 text-red-700 dark:text-red-400">
        <strong>⚠️ Error:</strong> {error}
      </div>
    {/if}
    {#if streamError}
      <div class="mb-4 border border-red-800 rounded p-4 text-red-600 dark:text-red-400" role="alert">
        <p>{streamError}</p>
        <div class="flex gap-2 mt-2">
          {#if streamConnection === 'error'}
            <button type="button" class="btn-secondary" on:click={reconnectTrainingStream}>Reconnect stream</button>
          {/if}
          <button type="button" class="btn-secondary" on:click={refreshAll}>Refresh training history</button>
        </div>
      </div>
    {/if}
    {#if Object.keys(readErrors).length > 0}
      <div class="mb-4 border border-red-800 rounded p-4 text-red-600 dark:text-red-400" role="alert">
        <p>Some training observations could not be refreshed. Displayed observations may be from the last successful read.</p>
        {#each Object.entries(readErrors) as [kind, message]}<p>{kind}: {message}</p>{/each}
        <button type="button" class="btn-secondary mt-2" on:click={() => Promise.all([loadTrainingHistory(), currentRun ? loadCurrentLogs() : Promise.resolve()])}>Retry training reads</button>
      </div>
    {/if}


    <section class="mb-8 rounded-xl border border-gray-700 p-5 space-y-4">
      <h3 class="text-xl font-semibold">Candidate review</h3>
      {#each cleanup as receipt}
        <div class="border border-amber-600 rounded p-3 space-y-2">
          <p>RunPod cleanup needs confirmation: {receipt.runLabel}. {receipt.error ?? ''}</p>
          <p class="text-sm break-all">{receipt.podName}{receipt.podId ? ' · ' + receipt.podId : ''}</p>
          <button class="px-3 py-2 rounded border border-amber-600 disabled:opacity-50" disabled={reviewBusy || !!currentRun} on:click={() => recoverCleanup(receipt.runLabel)}>Terminate remaining pod and verify cleanup</button>
          <a class="underline ml-3" href="https://console.runpod.io/pods" target="_blank" rel="noopener noreferrer">Inspect RunPod</a>
        </div>
      {/each}
      <p class="text-sm text-gray-500">Training saves a candidate. Check it on the serving backend, compare representative prompts, then approve it for model-role assignment. Previous models remain available for rollback in Model Settings.</p>
      <div class="flex flex-wrap gap-3">
        <button class="px-3 py-2 rounded border border-gray-600" on:click={openBackend}>Backend setup</button>
        <button class="px-3 py-2 rounded border border-gray-600" on:click={openModels}>Model Settings and rollback</button>
      </div>
      {#if candidates.length === 0 && readErrors.history}
        <p>Candidate history unavailable.</p>
      {:else if candidates.length === 0}
        <p>No candidate runs have been produced by the verified training pipeline yet.</p>
      {:else}
        <label class="block">Training run
          <select class="block w-full mt-1 p-2 rounded bg-gray-900 text-white" bind:value={selectedCandidate} disabled={reviewBusy} on:change={() => { checks = []; notes = ''; reviewMessage = ''; }}>
            <option value="">Choose a run</option>
            {#each candidates as item}
              <option value={item.runLabel}>{item.runLabel} — {item.status}{item.review?.decision ? ' / ' + item.review.decision : ''}</option>
            {/each}
          </select>
        </label>
      {/if}
      {#if candidate}
        <p class="text-sm break-all">{candidate.method} · {candidate.baseModel} · {candidate.target}<br />Artifact: {candidate.candidateDirectory}</p>
        {#if candidate.baselineLoss !== undefined && candidate.candidateLoss !== undefined}
          <p class="text-sm">Held-out loss: base {candidate.baselineLoss.toFixed(4)} → serialized candidate {candidate.candidateLoss.toFixed(4)}. {candidate.trainingSamples} training and {candidate.evaluationSamples} evaluation examples. Gate: {candidate.qualityGate}.</p>
        {/if}
        {#if candidate.error}<p class="text-red-400">{candidate.error}</p>{/if}
        {#if candidate.status === 'candidate'}
          {#if candidate.review?.decision !== 'accepted'}
            <p class="text-sm text-gray-500">Preparation verifies this run's artifact on its recorded serving backend. It does not assign a role.</p>
            <button class="px-3 py-2 rounded bg-blue-700 text-white disabled:opacity-50" disabled={reviewBusy} on:click={() => reviewAction('prepare')}>Prepare exact artifact</button>
            <label class="block">Baseline backend
              <select class="block w-full mt-1 p-2 rounded bg-gray-900 text-white" bind:value={baselineProvider} disabled={reviewBusy}>
                <option value="llama-cpp">llama.cpp (unadapted base)</option>
                <option value="ollama">Ollama</option>
              </select>
            </label>
            <label class="block">Baseline model
              <input class="block w-full mt-1 p-2 rounded bg-gray-900 text-white" bind:value={baselineModel} disabled={reviewBusy} placeholder="Installed base or previous accepted model" />
            </label>
            <label class="block">Three to eight representative prompts, one per line
              <textarea class="block w-full mt-1 p-2 rounded bg-gray-900 text-white" rows="5" bind:value={prompts} disabled={reviewBusy} placeholder="Include a normal task, a correction, and an edge case."></textarea>
            </label>
            <button class="px-3 py-2 rounded bg-blue-700 text-white disabled:opacity-50" disabled={reviewBusy || !baselineModel || prompts.split('\n').filter(line => line.trim()).length < 3} on:click={() => reviewAction('test')}>Compare on serving backend</button>
          {/if}
          {#if candidate.review}
            <p class="text-sm">Review {candidate.review.createdAt} · {candidate.review.model} · baseline {candidate.review.baselineProvider}/{candidate.review.baselineModel} · {candidate.review.decision ?? 'awaiting decision'}</p>
            {#each candidate.review.cases as item, index}
              <div class="border border-gray-700 rounded p-3 space-y-2">
                <p class="font-semibold whitespace-pre-wrap">{item.prompt}</p>
                <div class="grid gap-3 md:grid-cols-2">
                  <div><strong>Baseline</strong><pre class="whitespace-pre-wrap text-sm mt-1">{item.baseline}</pre></div>
                  <div><strong>Candidate</strong><pre class="whitespace-pre-wrap text-sm mt-1">{item.candidate}</pre></div>
                </div>
                {#if candidate.review.decision !== 'accepted' && !candidate.review.reopenedAt}
                  <label class="flex items-center gap-2"><input type="checkbox" bind:checked={checks[index]} disabled={reviewBusy} />This candidate response meets my task and persona requirements.</label>
                {/if}
              </div>
            {/each}
            {#if candidate.review.reopenedAt}
              <p>Approval is suspended. Run a fresh serving comparison above before deciding again.</p>
            {:else if candidate.review.decision !== 'accepted'}
              <label class="block">Review notes
                <textarea class="block w-full mt-1 p-2 rounded bg-gray-900 text-white" rows="3" bind:value={notes} disabled={reviewBusy}></textarea>
              </label>
              <div class="flex gap-3">
                <button class="px-3 py-2 rounded bg-emerald-700 text-white disabled:opacity-50" disabled={reviewBusy || !notes.trim() || checks.filter(Boolean).length !== candidate.review.cases.length} on:click={() => reviewAction('decide', 'accepted')}>Accept for role assignment</button>
                <button class="px-3 py-2 rounded border border-red-600 disabled:opacity-50" disabled={reviewBusy || !notes.trim()} on:click={() => reviewAction('decide', 'rejected')}>Reject candidate</button>
              </div>
            {:else}
              <p>{candidate.review.notes}</p>
              <button class="px-3 py-2 rounded border border-gray-600 disabled:opacity-50" disabled={reviewBusy} on:click={() => reviewAction('reopen')}>Suspend approval and start a new serving review</button>
            {/if}
          {/if}
        {/if}
      {/if}
      {#if reviewBusy}<p role="status">Working on candidate review…</p>{/if}
      {#if reviewMessage}<p role="status" class="whitespace-pre-wrap">{reviewMessage}</p>{/if}
    </section>

    <!-- Current Run Section -->
    {#if currentRun}
      <div class="mb-8">
        <div class="flex justify-between items-center mb-4">
          <h3 class="m-0 text-xl font-semibold">🔥 Current Training Run</h3>
          <button
            class="bg-red-500 text-white border-none px-4 py-2 rounded-md cursor-pointer font-medium transition-colors hover:bg-red-600 disabled:opacity-50 disabled:cursor-not-allowed"
            disabled={cancelling || currentRun.cancelling}
            on:click={cancelTraining}
          >
            {cancelling || currentRun.cancelling ? 'Cancelling…' : '🛑 Cancel Training'}
          </button>
        </div>

        <div class="bg-white dark:bg-gray-800 border-2 border-blue-500 rounded-lg p-6 mb-4">
          <div class="mb-6">
            <div class="flex items-center gap-4 mb-4">
              <span class="inline-flex items-center gap-2 px-3 py-1.5 rounded-md text-sm font-medium text-white bg-blue-500">
                <div class="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin"></div>
                <span>{currentRun.cancelling ? 'Cancelling' : 'Running'}</span>
              </span>
              {#if currentRun.pid}
                <span class="font-mono text-sm text-gray-500">PID: {currentRun.pid}</span>
              {/if}
            </div>
            <div class="flex flex-col gap-2">
              <div class="flex gap-2 text-sm">
                <span class="font-medium text-gray-500">Started:</span>
                <span class="text-gray-900 dark:text-gray-100">{currentRun.runLabel ? formatTimestamp(currentRun.runLabel) : 'Not recorded'}</span>
              </div>
              <div class="flex gap-2 text-sm">
                <span class="font-medium text-gray-500">Method:</span>
                <span class="text-gray-900 dark:text-gray-100">{currentRun.method}</span>
              </div>
            </div>
          </div>

          <div class="grid grid-cols-2 lg:grid-cols-1 gap-4">
            <!-- Console Output -->
            <div class="flex flex-col">
              <h4 class="m-0 mb-3 text-base font-semibold">🖥️ Console Output</h4>
              <div class="bg-black text-green-400 font-mono text-xs p-4 rounded-md h-[400px] overflow-y-auto leading-relaxed whitespace-pre-wrap break-all" bind:this={consoleScrollContainer}>
                {#if consoleLogs.length === 0}
                  <div class="text-gray-500 italic text-center py-8">Waiting for training output...</div>
                {:else}
                  {#each consoleLogs as line}
                    <div class="mb-0.5">{line}</div>
                  {/each}
                {/if}
              </div>
            </div>

            <!-- Training Events -->
            <div class="flex flex-col">
              <h4 class="m-0 mb-3 text-base font-semibold">📋 Training Events</h4>
              <div class="bg-gray-50 dark:bg-gray-900 text-gray-900 dark:text-gray-100 font-mono text-xs p-4 rounded-md h-[400px] overflow-y-auto leading-relaxed" bind:this={eventsScrollContainer}>
                {#if trainingLogs.length === 0}
                  <div class="text-gray-500 italic text-center py-8">No events yet</div>
                {:else}
                  {#each trainingLogs as log}
                    <div class="flex gap-3 p-2 border-b border-gray-200 dark:border-gray-700">
                      <span class="text-gray-500 text-xs flex-shrink-0">{new Date(log.timestamp).toLocaleTimeString()}</span>
                      <span class="font-medium flex-shrink-0">{log.event}</span>
                      {#if log.details}
                        <span class="text-gray-500 text-xs overflow-hidden text-ellipsis">{JSON.stringify(log.details)}</span>
                      {/if}
                    </div>
                  {/each}
                {/if}
              </div>
            </div>
          </div>
        </div>
      </div>
    {/if}

    <!-- Past Runs Section -->
    <div class="mt-8">
      <div class="flex justify-between items-center mb-4">
        <h3 class="m-0 text-xl font-semibold">📜 Training History</h3>
        <div class="flex items-center gap-3">
          <span class="bg-gray-100 dark:bg-gray-700 px-3 py-1 rounded-xl text-sm font-medium">{pastRuns.length} run{pastRuns.length !== 1 ? 's' : ''}</span>
          <button type="button" class="btn-secondary btn-sm" on:click={refreshAll} disabled={reviewBusy}>↻ Refresh</button>
        </div>
      </div>

      {#if pastRuns.length === 0 && readErrors.history}
        <p>Training history unavailable.</p>
      {:else if pastRuns.length === 0}
        <div class="text-center py-12 px-8 text-gray-500">
          <p>No past training runs found.</p>
          <p class="text-sm mt-2">Start a training run using the Training Wizard to see history here.</p>
        </div>
      {:else}
        <div class="flex flex-col">
          {#each pastRuns as run (run.id)}
            {@const presentation = runStatusPresentation[run.status] ?? { color: '#6b7280', icon: '❓' }}
            <div class="bg-white dark:bg-gray-800 border border-gray-200 dark:border-gray-700 rounded-lg p-6 mb-4">
              <button type="button" class="flex w-full justify-between items-center cursor-pointer select-none pb-3 border-b border-gray-200 dark:border-gray-700 hover:opacity-80" on:click={() => toggleRunDetails(run.id)} aria-expanded={expandedRunId === run.id}>
                <div class="flex items-center gap-3">
                  <span class="text-xl">{presentation.icon}</span>
                  <span class="font-semibold text-sm">{formatTimestamp(run.startTime)}</span>
                  <span class="inline-flex items-center gap-2 px-3 py-1.5 rounded-md text-sm font-medium text-white" style="background-color: {presentation.color}">
                    {run.status}
                  </span>
                </div>
                <span class="bg-transparent border-none text-base p-2 text-gray-500 transition-transform">
                  {expandedRunId === run.id ? '▼' : '▶'}
                </span>
              </button>

              <div class="grid grid-cols-[repeat(auto-fit,minmax(200px,1fr))] gap-3 pt-3">
                <div class="flex gap-2 text-sm">
                  <span class="font-medium text-gray-500">Method:</span>
                  <span class="text-gray-900 dark:text-gray-100">{run.method || 'N/A'}</span>
                </div>
                {#if run.username}
                  <div class="flex gap-2 text-sm">
                    <span class="font-medium text-gray-500">Profile:</span>
                    <span class="text-gray-900 dark:text-gray-100">{run.username}</span>
                  </div>
                {/if}
                {#if run.duration}
                  <div class="flex gap-2 text-sm">
                    <span class="font-medium text-gray-500">Duration:</span>
                    <span class="text-gray-900 dark:text-gray-100">{run.duration}</span>
                  </div>
                {/if}
                {#if run.baseModel}
                  <div class="flex gap-2 text-sm">
                    <span class="font-medium text-gray-500">Base Model:</span>
                    <span class="text-gray-900 dark:text-gray-100">{run.baseModel}</span>
                  </div>
                {/if}
                {#if run.error}
                  <div class="flex gap-2 text-sm col-span-full text-red-500">
                    <span class="font-medium">Error:</span>
                    <span>{run.error}</span>
                  </div>
                {/if}
              </div>

              {#if expandedRunId === run.id}
                <div class="mt-4 pt-4 border-t border-gray-200 dark:border-gray-700">
                  {#if loadingLogs}
                    <div class="flex items-center justify-center gap-3 py-8 text-gray-500">
                      <div class="w-4 h-4 border-2 border-gray-300 dark:border-gray-600 border-t-blue-500 rounded-full animate-spin"></div>
                      <span>Loading logs...</span>
                    </div>
                  {:else}
                    {#if readErrors.archive}
                      <button type="button" class="btn-secondary mb-3" on:click={() => loadRunLogs(run.id)}>Retry archived log</button>
                    {/if}
                    <div class="bg-gray-900 text-gray-100 font-mono text-xs p-4 rounded-md h-[500px] overflow-y-auto leading-relaxed">
                      {#each expandedLogs as line}
                        <div class="py-1 whitespace-pre-wrap break-all">{line}</div>
                      {/each}
                    </div>
                  {/if}
                </div>
              {/if}
            </div>
          {/each}
        </div>
      {/if}
    </div>
  {/if}
</div>
