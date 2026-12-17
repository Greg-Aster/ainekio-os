<script lang="ts">
  import { onMount } from 'svelte';
  import ActiveOperatorSettings from './ActiveOperatorSettings.svelte';
  import LoraReadinessPanel from './LoraReadinessPanel.svelte';
  import { isOwner } from '../stores/security-policy';
  import { coordinatorSnapshot, coordinatorConnection, coordinatorError, useWorkCoordinator } from '../lib/stores/work-coordinator';

  $: status = $coordinatorSnapshot?.activeOperator;
  $: liveSalience = status?.mode !== 'reactive' ? (status?.salience ?? status?.robotOperator?.runtime?.salience ?? null) : null;
  $: error = $coordinatorSnapshot?.activeOperatorError || $coordinatorError;

  const childLabels: Record<string, string> = {
    'robot-autonomy-controller': 'Autonomy Controller',
  };

  function clampPercent(value: unknown): number {
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return 0;
    return Math.max(0, Math.min(100, numeric));
  }

  function localTime(value?: string): string {
    if (!value) return '—';
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
  }

  function activationPoints(id: string): string {
    const samples = [...(status?.assessments ?? [])].reverse();
    return samples.map((sample, index) => `${samples.length > 1 ? index * 240 / (samples.length - 1) : 0},${60 - clampPercent(sample.levels[id]?.activation) * 0.6}`).join(' ');
  }

  onMount(() => {
    if (typeof isOwner !== 'undefined' && typeof isOwner?.subscribe === 'function') {
      let release: (() => void) | undefined;
      const unsubscribe = isOwner.subscribe(owner => {
        if (owner) {
          if (!release) release = useWorkCoordinator();
        } else {
          release?.();
          release = undefined;
        }
      });
      return () => {
        unsubscribe();
        release?.();
        release = undefined;
      };
    }
    if (!$isOwner) return () => {};
    return useWorkCoordinator();
  });
</script>

<div class="h-full overflow-y-auto p-4 text-sm">
  {#if !$isOwner}
    <div class="rounded border border-gray-200 p-6 text-center dark:border-gray-800">
      <h2 class="text-lg font-semibold text-gray-900 dark:text-gray-100">Active Operator Access Restricted</h2>
      <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">Log in as the owner to manage Active Operator.</p>
    </div>
  {:else}
  <div class="mb-4">
    <h2 class="text-lg font-semibold text-gray-900 dark:text-gray-100">Active Operator</h2>
    <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">Context-driven activation for self-directed activities.</p>
  </div>

  <ActiveOperatorSettings />

  {#if $coordinatorConnection === 'reconnecting'}
    <p class="mb-4 text-amber-600 dark:text-amber-300">Connection lost. Reconnecting; displayed status may be out of date.</p>
  {/if}

  {#if error}
    <div class="mb-4 rounded border border-red-500/30 bg-red-500/10 p-3 text-red-600 dark:text-red-300">{error}</div>
  {/if}

  {#if !status}
    <div class="py-12 text-center text-gray-500 dark:text-gray-400">{error ? 'Active Operator status is unavailable.' : 'Connecting to Active Operator…'}</div>
  {:else}
    <div class="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <div class="rounded border border-gray-200 p-3 dark:border-gray-800">
        <div class="text-xs text-gray-500 dark:text-gray-400">Mode</div>
        <div class="mt-1 font-semibold uppercase text-gray-900 dark:text-gray-100">{status.mode}</div>
      </div>
      <div class="rounded border border-gray-200 p-3 dark:border-gray-800">
        <div class="text-xs text-gray-500 dark:text-gray-400">Health</div>
        <div class="mt-1 font-semibold text-gray-900 dark:text-gray-100">{status.health}</div>
      </div>
      <div class="rounded border border-gray-200 p-3 dark:border-gray-800">
        <div class="text-xs text-gray-500 dark:text-gray-400">Active work</div>
        <div class="mt-1 font-semibold text-gray-900 dark:text-gray-100">{status.queue.length}</div>
      </div>
      <div class="rounded border border-gray-200 p-3 dark:border-gray-800">
        <div class="text-xs text-gray-500 dark:text-gray-400">Scheduling</div>
        <div class="mt-1 font-semibold text-gray-900 dark:text-gray-100">
          {#if status.mode === 'reactive'}
            Disconnected
          {:else if liveSalience}
            1 Hz Salience ({liveSalience.policyId})
          {:else}
            Salience Governor
          {/if}
        </div>
      </div>
    </div>

    {#if status.healthMessage}
      <div class="mb-4 rounded border border-amber-500/30 bg-amber-500/10 p-3 text-amber-700 dark:text-amber-300">{status.healthMessage}</div>
    {/if}

    <section class="mb-4 rounded border border-gray-200 dark:border-gray-800">
      <div class="border-b border-gray-200 p-3 dark:border-gray-800">
        <div class="font-semibold text-gray-900 dark:text-gray-100">Salience Governor &amp; Operations</div>
        <div class="mt-1 text-xs text-gray-500 dark:text-gray-400">
          Reactive disconnects autonomous scheduling. Semi Auto integrates 1 Hz CPU salience into 0–100% bars and fires at 100%. Full Auto gates at 1 Hz between Continue, Stay Available, and Propose Switch without invoking an LLM until an operation is delegated.
        </div>
      </div>
      {#if !status.robotOperator.runtime}
        <div class="p-4 text-gray-500 dark:text-gray-400">No Active Operator runtime state has been published yet.</div>
      {:else}
        <div class="border-b border-gray-200 p-3 text-xs text-gray-500 dark:border-gray-800 dark:text-gray-400">
          <span class="font-medium text-gray-800 dark:text-gray-200">{status.robotOperator.runtime.lifecycle}</span>
          · {status.robotOperator.runtime.reason}
        </div>
      {/if}
      {#if liveSalience}
        <div class="border-b border-gray-200 p-3 dark:border-gray-800">
          <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span class="font-medium text-gray-800 dark:text-gray-200">
              Gate: <span class="uppercase">{liveSalience.action.replace(/_/g, ' ')}</span>
              {#if liveSalience.selectedOperationId}
                → {liveSalience.selectedOperationId}
              {/if}
            </span>
            <span class="font-mono text-gray-500 dark:text-gray-400">
              Continue {clampPercent(liveSalience.continueScore)}% · Stay Available {clampPercent(liveSalience.stayAvailableScore)}%
            </span>
          </div>
          <p class="mt-1 text-xs text-gray-600 dark:text-gray-300">{liveSalience.reason}</p>
        </div>
      {/if}
      {#if status.assessments[0]?.assessmentReason}
        <div class="border-b border-gray-200 p-3 dark:border-gray-800">
          <div class="text-xs text-gray-500 dark:text-gray-400">
            Latest assessment · {status.assessments[0].mode} · {localTime(status.assessments[0].assessedAt)}
          </div>
          <p class="mt-1 whitespace-pre-wrap">{status.assessments[0].assessmentReason}</p>
        </div>
      {/if}
      <div class="grid gap-3 p-3 md:grid-cols-2">
        {#each status.operations as operation (operation.id)}
          {@const clampedActivation = clampPercent(operation.activation)}
          <article class="rounded-lg border border-gray-200 p-4 dark:border-gray-700">
            <div class="flex justify-between gap-3">
              <h3 class="font-semibold">{operation.name}</h3>
              <span class="font-mono text-lg">{operation.activation}%</span>
            </div>
            <p class="mt-1 text-xs text-gray-500 dark:text-gray-400">{operation.description}</p>
            <div class="my-3 h-2 overflow-hidden rounded bg-gray-200 dark:bg-gray-800" role="meter" aria-label={`${operation.name} activation`} aria-valuemin="0" aria-valuemax="100" aria-valuenow={clampedActivation}>
              <div class="h-full bg-violet-500" style={`width: ${clampedActivation}%`}></div>
            </div>
            {#if status.assessments.length}
              <svg viewBox="0 0 240 64" class="h-16 w-full" role="img" aria-label={`${operation.name} recent activation`}>
                <title>Recent assessments, oldest to newest; 0 to 100 percent</title>
                <line x1="0" y1="1" x2="240" y2="1" stroke="currentColor" opacity="0.15" stroke-dasharray="3 3" />
                <polyline points={activationPoints(operation.id)} fill="none" stroke="#8b5cf6" stroke-width="2" />
              </svg>
            {/if}
            <p class="mt-2 text-xs">{operation.lastAssessment?.reason || 'Not yet assessed'}</p>
            {#if operation.lastAssessment || operation.recordedActivity.length}
              <details class="mt-2 text-xs text-gray-500 dark:text-gray-400">
                <summary>Assessment and activity</summary>
                {#if operation.lastAssessment}
                  <p class="mt-2">{localTime(operation.lastAssessment.assessedAt)} · {operation.lastAssessment.mode ?? 'Mode not recorded'}</p>
                  <p class="mt-1 whitespace-pre-wrap">{operation.lastAssessment.instruction}</p>
                {/if}
                {#each operation.recordedActivity as activity}
                  <p class="mt-1">Admission: {activity.state} · {localTime(activity.completedAt || activity.createdAt)}</p>
                  {#each activity.result?.executions ?? [] as execution}
                    <p>Execution: {execution.status}</p>
                  {/each}
                {/each}
              </details>
            {/if}
          </article>
        {/each}
      </div>

      <div class="border-t border-gray-200 p-3 font-medium text-gray-900 dark:border-gray-800 dark:text-gray-100">Recent autonomy activity</div>
      {#if status.robotOperator.episodes.length === 0}
        <div class="border-t border-gray-200 p-4 text-gray-500 dark:border-gray-800 dark:text-gray-400">No autonomy activity recorded.</div>
      {:else}
        <div class="divide-y divide-gray-200 border-t border-gray-200 dark:divide-gray-800 dark:border-gray-800">
          {#each status.robotOperator.episodes as episode}
            <div class="p-3">
              <div class="flex justify-between gap-3">
                <span class="font-medium text-gray-900 dark:text-gray-100">{childLabels[episode.child] || episode.child}</span>
                <span class="text-xs text-gray-500 dark:text-gray-400">{episode.state}</span>
              </div>
              <div class="mt-1 text-xs text-gray-500 dark:text-gray-400">
                {localTime(episode.createdAt)} · {episode.source} · {episode.downstreamCount} downstream · {episode.outcome}
              </div>
            </div>
          {/each}
        </div>
      {/if}
    </section>

    <LoraReadinessPanel showCloudSetup={false} />

    <section class="rounded border border-gray-200 dark:border-gray-800">
      <div class="border-b border-gray-200 p-3 font-semibold text-gray-900 dark:border-gray-800 dark:text-gray-100">Coordinator work</div>
      {#if status.queue.tasks.length === 0}
        <div class="p-4 text-gray-500 dark:text-gray-400">No active work.</div>
      {:else}
        <div class="divide-y divide-gray-200 dark:divide-gray-800">
          {#each status.queue.tasks as task}
            <div class="p-3">
              <div class="flex justify-between gap-3">
                <span class="font-medium text-gray-900 dark:text-gray-100">{task.type}</span>
                <span class="text-xs text-gray-500 dark:text-gray-400">{task.state}</span>
              </div>
              <div class="mt-1 text-xs text-gray-500 dark:text-gray-400">{task.handler} · {task.priority} · {task.source}</div>
            </div>
          {/each}
        </div>
      {/if}
    </section>
  {/if}
  {/if}
</div>
