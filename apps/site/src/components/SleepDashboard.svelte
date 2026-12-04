<script lang="ts">
  import { onDestroy } from 'svelte'
  import { apiFetch, readJsonSafe } from '../lib/client/api-config'
  import {
    sleepStatus,
    sleepStatusConnection,
    type SleepSessionStatus,
    type SleepStageStatus,
  } from '../lib/stores/sleep-status'
  import { isOwner } from '../stores/security-policy'

  let notice = ''
  let error = ''
  let running = false
  let now = Date.now()
  let clock: ReturnType<typeof setInterval> | null = null
  let destroyed = false

  $: status = $sleepStatus.data
  $: current = status?.currentSession ?? null
  let stages: Array<Pick<SleepStageStatus, 'id' | 'displayName' | 'handler'> & Partial<SleepStageStatus>> = []
  $: stages = current?.stages ?? status?.configuredStages ?? []
  $: latest = status?.recentSessions?.[0] ?? null
  $: syncDurationClock(Boolean(current && !current.completedAt))

  function syncDurationClock(active: boolean) {
    if (typeof window === 'undefined' || destroyed) return
    if (active && !clock) {
      now = Date.now()
      clock = setInterval(() => {
        now = Date.now()
      }, 1_000)
    } else if (!active && clock) {
      clearInterval(clock)
      clock = null
    }
  }

  onDestroy(() => {
    destroyed = true
    if (clock) {
      clearInterval(clock)
      clock = null
    }
  })

  function formatTime(value?: string): string {
    if (!value) return '—'
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? new Date(parsed).toLocaleString() : value
  }

  function duration(session: SleepSessionStatus, referenceNow = Date.now()): string {
    const started = Date.parse(session.startedAt)
    const end = session.completedAt ? Date.parse(session.completedAt) : referenceNow
    if (!Number.isFinite(started) || !Number.isFinite(end)) return '—'
    const minutes = Math.max(0, Math.round((end - started) / 60_000))
    return minutes < 1 ? '<1 minute' : `${minutes} minute${minutes === 1 ? '' : 's'}`
  }

  function stageDetail(stage: Pick<SleepStageStatus, 'handler'> & Partial<SleepStageStatus>): string {
    if (stage.error) return stage.error
    if (stage.state === 'running' && stage.maxAttempts) return `Attempt ${(stage.attempt ?? 0) + 1} of ${stage.maxAttempts}`
    return stage.handler
  }

  async function runNow() {
    if (running || destroyed) return
    running = true
    notice = ''
    error = ''
    try {
      const response = await apiFetch('/api/unified-queue/trigger/sleep-workflow', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ args: [] }),
      })
      const data = await readJsonSafe<{ success?: boolean; taskId?: string; error?: string }>(response)
      if (destroyed) return
      if (!response.ok || data?.success === false) {
        throw new Error(data?.error || `Could not start the Sleep Workflow (${response.status})`)
      }
      if (!data?.taskId) {
        throw new Error('Sleep Workflow response did not include a task ID')
      }
      notice = `Sleep Workflow queued as ${data.taskId}`
    } catch (caught) {
      if (!destroyed) error = (caught as Error).message
    } finally {
      if (!destroyed) running = false
    }
  }
</script>

<div class="h-full overflow-y-auto p-4 text-sm">
  <div class="mb-4 flex flex-wrap items-start justify-between gap-3">
    <div>
      <div class="flex items-center gap-2">
        <h2 class="text-lg font-semibold text-gray-900 dark:text-gray-100">Sleep</h2>
        <span class="text-xs text-gray-500 dark:text-gray-400">· {$sleepStatusConnection}</span>
      </div>
      <p class="mt-1 text-sm text-gray-500 dark:text-gray-400">Memory housekeeping, desire processing, dreaming, and indexing while awake autonomy is paused.</p>
    </div>
    {#if $isOwner}
      <button
        class="rounded bg-indigo-600 px-3 py-2 font-medium text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-50"
        disabled={running || Boolean(current) || !status?.config.enabled}
        on:click={runNow}
      >
        {running ? 'Queuing…' : current ? 'Sleep in progress' : 'Run sleep now'}
      </button>
    {/if}
  </div>

  {#if error}<div role="alert" class="mb-4 rounded border border-red-500/30 bg-red-500/10 p-3 text-red-600 dark:text-red-300">{error}</div>{/if}
  {#if notice}<div role="status" class="mb-4 rounded border border-emerald-500/30 bg-emerald-500/10 p-3 text-emerald-700 dark:text-emerald-300">{notice}</div>{/if}

  {#if $sleepStatus.error}
    <div role="alert" class="mb-4 rounded border border-red-500/30 bg-red-500/10 p-3 text-red-600 dark:text-red-300">{$sleepStatus.error}</div>
    {#if status}<p class="mb-4 text-xs text-gray-500 dark:text-gray-400">Showing the last received sleep status, reported at {formatTime(status.lastChecked)}.</p>{/if}
  {:else if status && $sleepStatusConnection !== 'live' && $sleepStatusConnection !== 'idle'}
    <p class="mb-4 text-xs text-gray-500 dark:text-gray-400">Showing the last received sleep status ({$sleepStatusConnection}).</p>
  {/if}

  {#if !status && !$sleepStatus.error}
    <div class="py-12 text-center text-gray-500 dark:text-gray-400">
      {$sleepStatusConnection === 'live' ? 'Sleep status is unavailable.' : 'Loading sleep status…'}
    </div>
  {:else if status}
    <div class="mb-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      <div class="rounded border border-gray-200 p-3 dark:border-gray-800">
        <div class="text-xs text-gray-500 dark:text-gray-400">Reported state</div>
        <div class="mt-1 font-semibold uppercase text-gray-900 dark:text-gray-100">{status.status}</div>
        <div class="mt-1 text-xs text-gray-500 dark:text-gray-400">Runtime phase: {status.phase}</div>
      </div>
      <div class="rounded border border-gray-200 p-3 dark:border-gray-800">
        <div class="text-xs text-gray-500 dark:text-gray-400">Schedule</div>
        <div class="mt-1 font-semibold text-gray-900 dark:text-gray-100">{status.config.window.start}–{status.config.window.end}</div>
      </div>
      <div class="rounded border border-gray-200 p-3 dark:border-gray-800">
        <div class="text-xs text-gray-500 dark:text-gray-400">Idle before sleep</div>
        <div class="mt-1 font-semibold text-gray-900 dark:text-gray-100">{status.config.minIdleMins} minutes</div>
      </div>
      <div class="rounded border border-gray-200 p-3 dark:border-gray-800">
        <div class="text-xs text-gray-500 dark:text-gray-400">Pipeline</div>
        <div class="mt-1 font-semibold text-gray-900 dark:text-gray-100">{stages.length} sequential stages</div>
      </div>
    </div>

    <section class="mb-4 rounded border border-gray-200 dark:border-gray-800">
      <div class="border-b border-gray-200 p-3 dark:border-gray-800">
        <div class="font-semibold text-gray-900 dark:text-gray-100">{current ? 'Current sleep cycle' : 'Sleep pipeline'}</div>
        {#if current}<div class="mt-1 text-xs text-gray-500 dark:text-gray-400">Started {formatTime(current.startedAt)} · {duration(current, now)}</div>{/if}
      </div>
      <div class="divide-y divide-gray-200 dark:divide-gray-800">
        {#each stages as stage, index}
          <div class="flex items-start gap-3 p-3">
            <div class="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-xs font-semibold {stage.state === 'completed' ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : stage.state === 'running' ? 'bg-indigo-500/15 text-indigo-700 dark:text-indigo-300' : stage.state === 'failed' ? 'bg-red-500/15 text-red-700 dark:text-red-300' : 'bg-gray-500/10 text-gray-500'}">{index + 1}</div>
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap justify-between gap-2">
                <span class="font-medium text-gray-900 dark:text-gray-100">{stage.displayName}</span>
                <span class="text-xs uppercase text-gray-500 dark:text-gray-400">{stage.state ?? 'configured'}</span>
              </div>
              <div class="mt-1 break-words text-xs text-gray-500 dark:text-gray-400">{stageDetail(stage)}</div>
            </div>
          </div>
        {/each}
      </div>
    </section>

    <section class="mb-4 rounded border border-gray-200 p-3 dark:border-gray-800">
      <h3 class="font-semibold text-gray-900 dark:text-gray-100">Latest cycle review</h3>
      {#if latest}
        <div class="mt-2 grid gap-2 text-xs text-gray-600 dark:text-gray-300 sm:grid-cols-4">
          <span>Status: <strong class="uppercase">{latest.state}</strong></span>
          <span>Started: {formatTime(latest.startedAt)}</span>
          <span>Duration: {duration(latest, now)}</span>
          <span>Problems: {latest.stages.filter(stage => stage.state === 'failed' || stage.state === 'cancelled').length}</span>
        </div>
      {:else}
        <p class="mt-2 text-gray-500 dark:text-gray-400">No completed sleep cycle has been recorded yet.</p>
      {/if}
    </section>

  {/if}
</div>
