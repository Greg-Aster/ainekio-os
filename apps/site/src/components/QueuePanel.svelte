<script lang="ts">
  import { onMount } from 'svelte';
  import { coordinatorSnapshot, coordinatorConnection, coordinatorError, useWorkCoordinator,
    type QueueSnapshot, type WorkView, type PersonResume } from '../lib/stores/work-coordinator';
  import { apiFetch, readJsonSafe } from '../lib/client/api-config';
  import { isOwner } from '../stores/security-policy';
  import TriggerManagerSummary from './TriggerManagerSummary.svelte';

  let snapshot: QueueSnapshot | null = null;
  let error = '';
  let actionError = '';
  let actionNotice = '';
  let busyAction = '';
  let now = Date.now();
  let clock: ReturnType<typeof setInterval> | null = null;
  let destroyed = false;
  $: snapshot = $coordinatorSnapshot;
  $: error = $coordinatorError;
  $: syncPresentationClock(Boolean(snapshot && (snapshot.tasks.length > 0 || snapshot.executions.some(execution => execution.personResume))));

  function syncPresentationClock(active: boolean) {
    if (typeof window === 'undefined' || destroyed) return;
    if (active && !clock) {
      now = Date.now();
      clock = setInterval(() => {
        now = Date.now();
      }, 1_000);
    } else if (!active && clock) {
      clearInterval(clock);
      clock = null;
    }
  }

  function priorityClasses(priority: string): string {
    if (priority === 'critical' || priority === 'high') {
      return 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200';
    }
    if (priority === 'normal') {
      return 'bg-yellow-100 text-yellow-800 dark:bg-yellow-950 dark:text-yellow-200';
    }
    if (priority === 'low' || priority === 'background') {
      return 'bg-green-100 text-green-800 dark:bg-green-950 dark:text-green-200';
    }
    return 'bg-gray-100 text-gray-800 dark:bg-gray-800 dark:text-gray-200';
  }

  function age(timestamp?: string, referenceNow = Date.now()): string {
    if (!timestamp) return '—';
    const parsed = Date.parse(timestamp);
    if (!Number.isFinite(parsed)) return '—';
    const elapsed = Math.max(0, referenceNow - parsed);
    if (elapsed < 60_000) return `${Math.floor(elapsed / 1_000)}s`;
    if (elapsed < 3_600_000) return `${Math.floor(elapsed / 60_000)}m`;
    return `${Math.floor(elapsed / 3_600_000)}h`;
  }

  async function mutate(label: string, path: string, init: RequestInit) {
    if (busyAction || destroyed) return;
    busyAction = label;
    actionError = '';
    actionNotice = '';
    try {
      const response = await apiFetch(path, {
        ...init,
        headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
      });
      const data = await readJsonSafe<Record<string, any>>(response);
      if (destroyed) return;
      if (!response.ok || !data || data.success === false) {
        throw new Error(data?.error || (response.ok ? 'Invalid JSON response from server' : `Request failed: ${response.status}`));
      }
      if (data.status === 'requested') actionNotice = 'Candidate selection requested. The execution owner must validate it before movement can resume.';
    } catch (caught) {
      if (!destroyed) actionError = (caught as Error).message;
    } finally {
      if (!destroyed) busyAction = '';
    }
  }

  function cancel(task: WorkView) {
    return mutate(`cancel:${task.id}`, `/api/unified-queue/tasks/${encodeURIComponent(task.id)}`, { method: 'DELETE' });
  }

  function cancelPending() {
    return mutate('cancel-pending', '/api/unified-queue/clear', { method: 'POST', body: '{}' });
  }

  function cancelExecution(executionId: string) {
    return mutate(`execution:${executionId}`, `/api/unified-queue/executions/${encodeURIComponent(executionId)}`, { method: 'DELETE' });
  }

  function candidateReady(candidate: PersonResume, referenceNow = Date.now()) {
    if (!candidate.terminationConfirmed || !candidate.candidateFrame || !candidate.frameExpiresAt) return false;
    const frameExpires = Date.parse(candidate.frameExpiresAt);
    const windowExpires = Date.parse(candidate.windowExpiresAt);
    return Number.isFinite(frameExpires) && Number.isFinite(windowExpires)
      && frameExpires > referenceNow && windowExpires > referenceNow;
  }

  function candidateWindowExpired(candidate: PersonResume, referenceNow = Date.now()): boolean {
    const windowExpires = Date.parse(candidate.windowExpiresAt);
    return !Number.isFinite(windowExpires) || windowExpires <= referenceNow;
  }

  function confirmCandidate(executionId: string, candidate: PersonResume) {
    return mutate(`candidate:${executionId}`, `/api/unified-queue/executions/${encodeURIComponent(executionId)}`, {
      method: 'POST', body: JSON.stringify({ action: 'confirm_person_candidate',
        sessionId: candidate.sessionId, candidateFrame: candidate.candidateFrame, confirmCandidate: true, resume: true }),
    });
  }

  function confirmRobotStopped(task: WorkView) {
    if (busyAction || destroyed) return;
    if (!confirm(`Have you checked that the robot for session "${task.robotSessionId}" has stopped? This records your confirmation, not a device acknowledgement. Do not confirm while it is moving.`)) return;
    return mutate(`confirm:${task.id}`, `/api/unified-queue/tasks/${encodeURIComponent(task.id)}`, {
      method: 'DELETE', body: JSON.stringify({ confirmStopped: true }),
    });
  }

  function setPaused(paused: boolean) {
    return mutate(paused ? 'resume' : 'pause', '/api/unified-queue/control', {
      method: 'POST',
      body: JSON.stringify({ action: paused ? 'resume' : 'pause' }),
    });
  }

  onMount(() => {
    const release = useWorkCoordinator();
    return () => {
      destroyed = true;
      if (clock) {
        clearInterval(clock);
        clock = null;
      }
      release();
    };
  });
</script>

<div class="flex h-full flex-col overflow-hidden text-sm">
  <header class="shrink-0 border-b border-black/10 p-3 dark:border-white/10">
    <div class="flex items-center justify-between gap-2">
      <div>
        <div class="font-semibold text-gray-900 dark:text-gray-100">Work Coordinator</div>
        <div class="text-xs text-gray-500 dark:text-gray-400">
          {snapshot ? snapshot.lifecycle : 'Coordinator state unavailable'} · {$coordinatorConnection}
        </div>
      </div>
      {#if $isOwner}
        <button
          class="rounded border border-gray-300 px-2 py-1 text-xs dark:border-gray-700"
          disabled={!!busyAction || !snapshot}
          on:click={() => snapshot && setPaused(snapshot.paused)}
        >{snapshot?.paused ? 'Resume' : 'Pause'}</button>
      {/if}
    </div>
    {#if snapshot?.degraded}
      <div class="mt-2 rounded border border-red-500/30 bg-red-500/10 p-2 text-xs text-red-600 dark:text-red-300">
        {snapshot.error || 'Coordinator is degraded'}
      </div>
    {/if}
    {#if error}<p role="alert" class="mt-2 text-xs text-red-600 dark:text-red-300">{error}</p>{/if}
    {#if actionError}<p role="alert" class="mt-2 text-xs text-red-600 dark:text-red-300">{actionError}</p>{/if}
    {#if snapshot && $coordinatorConnection !== 'live'}
      <p class="mt-2 text-xs text-gray-500 dark:text-gray-400">Showing the last received coordinator state.</p>
    {/if}
    {#if actionNotice}<p class="mt-2 text-xs text-gray-500 dark:text-gray-400" role="status">{actionNotice}</p>{/if}
  </header>

  <div class="min-h-0 flex-1 overflow-y-auto p-3">
    {#if $isOwner}
      <TriggerManagerSummary />
    {/if}
    {#if !snapshot}
      <div class="py-8 text-center text-xs text-gray-500 dark:text-gray-400">{error ? 'Coordinator state is unavailable.' : 'Waiting for coordinator state…'}</div>
    {:else}
      <div class="mb-3 flex items-center justify-between gap-2">
        <span class="text-xs text-gray-500 dark:text-gray-400">{snapshot.tasks.length} active work item(s)</span>
        {#if $isOwner}
          <button
            class="rounded border border-red-500/40 px-2 py-1 text-xs text-red-600 disabled:opacity-50 dark:text-red-300"
            disabled={!!busyAction || (snapshot.tasks.every(task => task.state === 'leased')
              && !snapshot.executions?.some(execution => execution.status === 'waiting'))}
            on:click={cancelPending}
          >Cancel pending</button>
        {/if}
      </div>

      {#if snapshot.executions.length > 0}
      <section class="mb-4 rounded border border-gray-200 dark:border-gray-800">
        <div class="border-b border-gray-200 p-2 text-xs font-semibold dark:border-gray-800">Unfinished workflows</div>
        <div class="p-2 text-xs text-gray-500 dark:text-gray-400">These persist between jobs. Cancelling one ends that workflow and cancels its remaining work.</div>
        {#each snapshot.executions ?? [] as execution}
          <article class="border-t border-gray-200 p-2 text-xs dark:border-gray-800">
            <div>{execution.graph} · {execution.status}</div>
            <div class="mt-1 break-all text-[0.7rem] text-gray-500">{execution.executionId}</div>
            {#if execution.waitingReason}<div class="mt-1 text-amber-600 dark:text-amber-300">{execution.waitingReason}</div>{/if}
            {#if execution.personResume && (execution.status === 'running' || execution.status === 'waiting')}
              {@const candidate = execution.personResume}
              <div class="mt-2 rounded border border-amber-500/40 p-2">
                <div class="font-semibold">Person tracking paused</div>
                <p>Candidate person only; identity continuity is unverified. Check the current camera view before confirming.</p>
                <p>Session: {candidate.sessionId}</p>
                <p>{candidate.terminationConfirmed ? 'Previous command termination confirmed; this does not prove physical rest.' : 'Previous command termination unconfirmed. Movement cannot resume.'}</p>
                <p>{candidateWindowExpired(candidate, now) ? 'Observation window expired. Resume is unavailable for this attempt.'
                  : candidate.candidateFrame ? `Candidate observed at ${candidate.observedAt}` : 'Waiting for three distinct fresh frames spanning one second.'}</p>
                {#if candidate.rejection}<p class="text-amber-600 dark:text-amber-300">{candidate.rejection}</p>{/if}
                {#if $isOwner && snapshot.canConfirmRobotStopped}
                  <button class="mt-2 rounded border border-amber-500/40 px-2 py-1 disabled:opacity-50"
                    disabled={!!busyAction || !candidateReady(candidate, now)}
                    on:click={() => confirmCandidate(execution.executionId, candidate)}>Confirm candidate and resume</button>
                {/if}
              </div>
            {/if}
            {#if execution.status === 'running' || execution.status === 'waiting'}
              <button class="mt-2 rounded border border-red-500/40 px-2 py-1 text-red-600 dark:text-red-300"
                disabled={!!busyAction} on:click={() => cancelExecution(execution.executionId)}>Cancel workflow</button>
            {/if}
          </article>
        {/each}
      </section>
      {/if}

      <section class="mb-4 rounded border border-gray-200 dark:border-gray-800">
        <div class="border-b border-gray-200 p-2 text-xs font-semibold dark:border-gray-800">Global order</div>
        {#if snapshot.tasks.length === 0}
          <div class="p-3 text-xs text-gray-500 dark:text-gray-400">No active work.</div>
        {:else}
          <div class="divide-y divide-gray-200 dark:divide-gray-800">
            {#each snapshot.tasks as task}
              <article class="p-2 {task.state === 'leased' ? 'bg-amber-500/10' : ''}">
                <div class="flex items-center justify-between gap-2">
                  <div class="flex min-w-0 items-center gap-2 text-xs font-medium text-gray-900 dark:text-gray-100">
                    <span class="truncate">{task.type}</span>
                    <span class="shrink-0 rounded px-1.5 py-0.5 {priorityClasses(task.priority)}" title={`Priority: ${task.priority}`}>{task.priority}</span>
                  </div>
                  <span class="text-[0.7rem] text-gray-500 dark:text-gray-400">{age(task.startedAt || task.createdAt, now)}</span>
                </div>
                <div class="mt-1 flex flex-wrap gap-1 text-[0.7rem] text-gray-500 dark:text-gray-400">
                  <span class="rounded bg-gray-100 px-1.5 py-0.5 dark:bg-gray-800">{task.state}</span>
                  <span class="rounded bg-gray-100 px-1.5 py-0.5 dark:bg-gray-800">{task.handler}</span>
                  <span class="rounded bg-gray-100 px-1.5 py-0.5 dark:bg-gray-800">{task.resource}</span>
                  {#if task.attempt > 0}<span>attempt {task.attempt + 1}/{task.maxAttempts}</span>{/if}
                </div>
                {#if task.waitingReason}<div class="mt-1 text-xs text-amber-600 dark:text-amber-300">{task.waitingReason}</div>{/if}
                {#if task.cancellationRequestedAt}
                  <div class="mt-1 text-xs text-red-600 dark:text-red-300">
                    {task.robotSessionId ? `Stop requested; waiting for robot confirmation from ${task.robotSessionId}.` : 'Cancellation requested; waiting for the worker to stop.'}
                  </div>
                  {#if $isOwner && task.robotSessionId && snapshot.canConfirmRobotStopped}
                    <button class="mt-2 rounded border border-amber-500/40 px-2 py-1 text-xs"
                      disabled={!!busyAction} on:click={() => confirmRobotStopped(task)}>I have checked: robot is stopped</button>
                  {/if}
                {/if}
                <div class="mt-2 text-right">
                  <button
                    class="rounded border border-red-500/40 px-1.5 py-0.5 text-[0.7rem] text-red-600 dark:text-red-300"
                    disabled={!!busyAction || !!task.cancellationRequestedAt}
                    on:click={() => cancel(task)}
                  >Cancel</button>
                </div>
              </article>
            {/each}
          </div>
        {/if}
      </section>

    {/if}
  </div>
</div>
