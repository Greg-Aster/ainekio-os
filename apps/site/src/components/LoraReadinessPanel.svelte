<script lang="ts">
  import { onMount } from 'svelte';
  import { apiFetch, readJsonSafe } from '../lib/client/api-config';

  export let showCloudSetup = false;

  interface PendingApproval {
    id: string;
    slot: 'persona' | 'tool-loop' | 'coder';
    requestedAt: string;
    newSamples: number;
    estimatedCostUsd: number;
    reason: string;
    status: string;
  }

  interface SlotReadiness {
    slot: 'persona' | 'tool-loop' | 'coder';
    label: string;
    status: 'fresh' | 'accumulating' | 'ready' | 'awaiting_approval' | 'stale' | 'over_budget' | 'blocked';
    readinessScore: number;
    newSamples: number;
    minimumNewSamples: number;
    totalVerifiedSamples: number;
    daysSinceLastTrain: number | null;
    cooldownHours: number;
    lastTrainedAt: string | null;
    estimatedCostUsd: number;
    trustDecision: 'auto_approve' | 'require_approval';
    pendingApproval: PendingApproval | null;
    blockers: string[];
    summary: string;
  }

  interface LoraOverview {
    evaluatedAt: string;
    baseModel: string;
    serverlessConfigured: boolean;
    serverlessEndpointId: string | null;
    r2Configured: boolean;
    r2Bucket: string | null;
    trustLevel: string;
    yoloMode: boolean;
    trustDecision: 'auto_approve' | 'require_approval';
    spend: {
      monthKey: string;
      totalUsd: number;
      monthlyCapUsd: number;
      maxRunCostUsd: number;
      remainingUsd: number;
    };
    slots: Record<'persona' | 'tool-loop' | 'coder', SlotReadiness>;
    pendingApprovals: PendingApproval[];
    highestReadinessScore: number;
    recommendedSlot: 'persona' | 'tool-loop' | 'coder' | null;
  }

  let overview: LoraOverview | null = null;
  let loading = true;
  let busyAction = '';
  let error = '';
  let notice = '';

  // Cloud setup form fields (shown in AI Training UI)
  let showSetupForm = false;
  let endpointInput = '';
  let r2Endpoint = '';
  let r2Bucket = '';
  let r2Region = 'auto';
  let r2AccessKeyId = '';
  let r2SecretAccessKey = '';

  let overviewRead: AbortController | undefined;
  let closed = false;

  const statusStyles: Record<SlotReadiness['status'], string> = {
    fresh: 'bg-emerald-500/15 text-emerald-400 border-emerald-500/30',
    accumulating: 'bg-sky-500/15 text-sky-400 border-sky-500/30',
    ready: 'bg-violet-500/20 text-violet-300 border-violet-500/40',
    awaiting_approval: 'bg-amber-500/20 text-amber-300 border-amber-500/40',
    stale: 'bg-orange-500/20 text-orange-300 border-orange-500/40',
    over_budget: 'bg-red-500/15 text-red-300 border-red-500/30',
    blocked: 'bg-gray-500/15 text-gray-400 border-gray-500/30',
  };

  const barStyles: Record<SlotReadiness['status'], string> = {
    fresh: 'bg-emerald-500',
    accumulating: 'bg-sky-500',
    ready: 'bg-violet-500',
    awaiting_approval: 'bg-amber-500',
    stale: 'bg-orange-500',
    over_budget: 'bg-red-500',
    blocked: 'bg-gray-500',
  };

  function statusLabel(status: SlotReadiness['status']): string {
    return status.replace(/_/g, ' ');
  }

  function clamp(value: number): number {
    if (!Number.isFinite(value)) return 0;
    return Math.max(0, Math.min(100, Math.round(value)));
  }

  export async function loadOverview() {
    if (closed) return;
    overviewRead?.abort();
    const current = (overviewRead = new AbortController());
    loading = true;
    error = '';
    try {
      const res = await apiFetch('/api/training/lora-overview', { signal: current.signal });
      const data = await readJsonSafe<LoraOverview & { error?: string }>(res);
      if (current.signal.aborted || closed) return;
      if (!res.ok || !data) throw new Error(data?.error || `HTTP ${res.status}`);
      overview = data;
      if (!endpointInput && data.serverlessEndpointId) {
        endpointInput = data.serverlessEndpointId;
      }
      if (!r2Bucket && data.r2Bucket) {
        r2Bucket = data.r2Bucket;
      }
    } catch (err) {
      if (!current.signal.aborted && !closed) {
        error = err instanceof Error ? err.message : 'Failed to load LoRA training overview';
      }
    } finally {
      if (!current.signal.aborted && !closed) loading = false;
    }
  }

  async function curateNow() {
    busyAction = 'curate';
    error = '';
    notice = '';
    try {
      const res = await apiFetch('/api/training/curate', { method: 'POST' });
      const data = await readJsonSafe<{ codingHarvest?: { added?: number; total?: number }; overview?: LoraOverview; error?: string }>(res);
      if (!res.ok || !data) throw new Error(data?.error || `HTTP ${res.status}`);
      if (data.overview) overview = data.overview;
      notice = `Local curation complete ($0): +${data.codingHarvest?.added ?? 0} verified coding episodes (${data.codingHarvest?.total ?? 0} total).`;
    } catch (err) {
      error = err instanceof Error ? err.message : 'Local curation failed';
    } finally {
      busyAction = '';
    }
  }

  async function resolveApproval(approvalId: string, action: 'approve' | 'defer') {
    busyAction = `${action}:${approvalId}`;
    error = '';
    notice = '';
    try {
      const res = await apiFetch('/api/training/lora-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, approvalId, launchNow: action === 'approve' }),
      });
      const data = await readJsonSafe<{ taskId?: string | null; overview?: LoraOverview; error?: string }>(res);
      if (!res.ok || !data) throw new Error(data?.error || `HTTP ${res.status}`);
      if (data.overview) overview = data.overview;
      notice = action === 'approve'
        ? `Approved and queued LoRA Training Agent${data.taskId ? ` (${data.taskId})` : ''}.`
        : 'Training approval deferred.';
    } catch (err) {
      error = err instanceof Error ? err.message : 'Failed to update approval';
    } finally {
      busyAction = '';
    }
  }

  async function triggerSlotTrain(slot: 'persona' | 'tool-loop' | 'coder') {
    busyAction = `train:${slot}`;
    error = '';
    notice = '';
    try {
      const res = await apiFetch('/api/training/lora-action', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'train', slot, force: true }),
      });
      const data = await readJsonSafe<{ taskId?: string | null; overview?: LoraOverview; error?: string }>(res);
      if (!res.ok || !data) throw new Error(data?.error || `HTTP ${res.status}`);
      if (data.overview) overview = data.overview;
      notice = `Queued ${slot} LoRA training in Agent Monitor${data.taskId ? ` (${data.taskId})` : ''}.`;
    } catch (err) {
      error = err instanceof Error ? err.message : 'Failed to queue LoRA training';
    } finally {
      busyAction = '';
    }
  }

  async function saveCloudConfig() {
    busyAction = 'save-cloud';
    error = '';
    notice = '';
    try {
      if (endpointInput.trim()) {
        const rpRes = await apiFetch('/api/runpod/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ serverlessEndpointId: endpointInput.trim() }),
        });
        const rpData = await readJsonSafe<{ error?: string }>(rpRes);
        if (!rpRes.ok) throw new Error(rpData?.error || `RunPod config HTTP ${rpRes.status}`);
      }
      if (r2Endpoint.trim() && r2Bucket.trim() && r2AccessKeyId.trim() && r2SecretAccessKey.trim()) {
        const s3Res = await apiFetch('/api/training/storage', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            endpoint: r2Endpoint.trim(),
            bucket: r2Bucket.trim(),
            region: r2Region.trim() || 'auto',
            accessKeyId: r2AccessKeyId.trim(),
            secretAccessKey: r2SecretAccessKey.trim(),
          }),
        });
        const s3Data = await readJsonSafe<{ error?: string }>(s3Res);
        if (!s3Res.ok) throw new Error(s3Data?.error || `R2 config HTTP ${s3Res.status}`);
        r2SecretAccessKey = '';
      }
      showSetupForm = false;
      notice = 'Saved RunPod Serverless & Cloudflare R2 training configuration.';
      await loadOverview();
    } catch (err) {
      error = err instanceof Error ? err.message : 'Failed to save cloud training configuration';
    } finally {
      busyAction = '';
    }
  }

  $: spendPercent = overview && overview.spend.monthlyCapUsd > 0
    ? clamp((overview.spend.totalUsd / overview.spend.monthlyCapUsd) * 100)
    : 0;

  onMount(() => {
    closed = false;
    void loadOverview();
    return () => {
      closed = true;
      overviewRead?.abort();
    };
  });
</script>

<section class="mb-4 rounded-lg border border-gray-200 dark:border-gray-800">
  <div class="flex flex-wrap items-center justify-between gap-2 border-b border-gray-200 p-3 dark:border-gray-800">
    <div>
      <div class="font-semibold text-gray-900 dark:text-gray-100">LoRA Training Readiness &amp; Staleness</div>
      <div class="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
        Nightly local curation ($0) feeds RunPod Serverless Cached Models (&lt;$0.45/run) only when data volume, cooldown, budget, and Trust Level permit.
      </div>
    </div>
    <div class="flex flex-wrap items-center gap-2">
      <button
        type="button"
        class="rounded border border-gray-300 px-2.5 py-1 text-xs font-medium text-gray-700 hover:bg-gray-100 disabled:opacity-50 dark:border-gray-700 dark:text-gray-200 dark:hover:bg-gray-800"
        on:click={curateNow}
        disabled={Boolean(busyAction)}
      >
        {busyAction === 'curate' ? 'Curating…' : 'Curate Now ($0)'}
      </button>
      {#if showCloudSetup}
        <button
          type="button"
          class="rounded border border-violet-500/40 bg-violet-500/10 px-2.5 py-1 text-xs font-medium text-violet-300 hover:bg-violet-500/20"
          on:click={() => { showSetupForm = !showSetupForm; }}
        >
          {showSetupForm ? 'Hide Serverless / R2 Setup' : 'Configure Serverless & R2'}
        </button>
      {/if}
    </div>
  </div>

  {#if error}
    <div class="border-b border-red-500/30 bg-red-500/10 px-3 py-2 text-xs text-red-500 dark:text-red-300">{error}</div>
  {/if}
  {#if notice}
    <div class="border-b border-emerald-500/30 bg-emerald-500/10 px-3 py-2 text-xs text-emerald-600 dark:text-emerald-300">{notice}</div>
  {/if}

  {#if loading && !overview}
    <div class="p-4 text-xs text-gray-500 dark:text-gray-400">Evaluating LoRA training banks…</div>
  {:else if overview}
    <div class="grid gap-3 border-b border-gray-200 p-3 text-xs sm:grid-cols-3 dark:border-gray-800">
      <div>
        <div class="flex items-center justify-between text-gray-500 dark:text-gray-400">
          <span>Monthly RunPod Spend ({overview.spend.monthKey})</span>
          <span class="font-mono font-medium text-gray-800 dark:text-gray-200">
            ${overview.spend.totalUsd.toFixed(2)} / ${overview.spend.monthlyCapUsd.toFixed(2)}
          </span>
        </div>
        <div class="mt-1.5 h-1.5 overflow-hidden rounded bg-gray-200 dark:bg-gray-800">
          <div class="h-full {spendPercent >= 90 ? 'bg-red-500' : 'bg-emerald-500'}" style={`width: ${spendPercent}%`}></div>
        </div>
      </div>

      <div>
        <div class="text-gray-500 dark:text-gray-400">Trust Gate ({overview.yoloMode ? 'YOLO' : overview.trustLevel})</div>
        <div class="mt-1 font-medium {overview.trustDecision === 'auto_approve' ? 'text-emerald-500' : 'text-amber-400'}">
          {overview.trustDecision === 'auto_approve' ? 'Auto-execute within cap' : 'Notify & request owner approval'}
        </div>
      </div>

      <div>
        <div class="text-gray-500 dark:text-gray-400">Serverless + R2 Transport</div>
        <div class="mt-1 flex flex-wrap gap-2 font-mono">
          <span class={overview.serverlessConfigured ? 'text-emerald-500' : 'text-amber-400'}>
            RunPod: {overview.serverlessConfigured ? overview.serverlessEndpointId : 'Not linked'}
          </span>
          <span class={overview.r2Configured ? 'text-emerald-500' : 'text-amber-400'}>
            R2: {overview.r2Configured ? overview.r2Bucket : 'Not configured'}
          </span>
        </div>
      </div>
    </div>

    {#if showCloudSetup && showSetupForm}
      <div class="border-b border-gray-200 bg-gray-50 p-3 text-xs dark:border-gray-800 dark:bg-gray-950/50">
        <div class="mb-2 font-semibold text-gray-800 dark:text-gray-200">RunPod Serverless Endpoint &amp; Cloudflare R2 Presigned Storage</div>
        <div class="grid gap-2 sm:grid-cols-2">
          <label class="block">
            <span class="text-gray-500 dark:text-gray-400">RunPod Serverless Endpoint ID (Cached Model: {overview.baseModel})</span>
            <input class="mt-1 w-full rounded border border-gray-300 bg-white px-2 py-1 text-gray-900 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100" placeholder="e.g. abc123xyz" bind:value={endpointInput} />
          </label>
          <label class="block">
            <span class="text-gray-500 dark:text-gray-400">R2 / S3 Endpoint URL</span>
            <input class="mt-1 w-full rounded border border-gray-300 bg-white px-2 py-1 text-gray-900 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100" placeholder="https://<account-id>.r2.cloudflarestorage.com" bind:value={r2Endpoint} />
          </label>
          <label class="block">
            <span class="text-gray-500 dark:text-gray-400">R2 Bucket Name</span>
            <input class="mt-1 w-full rounded border border-gray-300 bg-white px-2 py-1 text-gray-900 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100" placeholder="ainekio-lora-artifacts" bind:value={r2Bucket} />
          </label>
          <label class="block">
            <span class="text-gray-500 dark:text-gray-400">R2 Region</span>
            <input class="mt-1 w-full rounded border border-gray-300 bg-white px-2 py-1 text-gray-900 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100" bind:value={r2Region} />
          </label>
          <label class="block">
            <span class="text-gray-500 dark:text-gray-400">R2 Access Key ID</span>
            <input class="mt-1 w-full rounded border border-gray-300 bg-white px-2 py-1 text-gray-900 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100" bind:value={r2AccessKeyId} />
          </label>
          <label class="block">
            <span class="text-gray-500 dark:text-gray-400">R2 Secret Access Key (encrypted at rest)</span>
            <input type="password" class="mt-1 w-full rounded border border-gray-300 bg-white px-2 py-1 text-gray-900 dark:border-gray-700 dark:bg-gray-900 dark:text-gray-100" bind:value={r2SecretAccessKey} />
          </label>
        </div>
        <div class="mt-3 flex justify-end">
          <button
            type="button"
            class="rounded bg-violet-600 px-3 py-1.5 font-medium text-white hover:bg-violet-500 disabled:opacity-50"
            on:click={saveCloudConfig}
            disabled={busyAction === 'save-cloud'}
          >
            {busyAction === 'save-cloud' ? 'Saving…' : 'Save Serverless & R2 Config'}
          </button>
        </div>
      </div>
    {/if}

    <div class="grid gap-3 p-3 md:grid-cols-3">
      {#each Object.values(overview.slots) as slot (slot.slot)}
        {@const pct = clamp(slot.readinessScore)}
        <article class="rounded-lg border border-gray-200 p-3 dark:border-gray-700">
          <div class="flex items-start justify-between gap-2">
            <div>
              <h4 class="font-semibold text-gray-900 dark:text-gray-100">{slot.label}</h4>
              <span class="mt-1 inline-block rounded border px-1.5 py-0.5 text-[10px] font-medium uppercase {statusStyles[slot.status]}">
                {statusLabel(slot.status)}
              </span>
            </div>
            <span class="font-mono text-base font-semibold text-gray-900 dark:text-gray-100">{pct}%</span>
          </div>

          <div class="my-2.5 h-2 overflow-hidden rounded bg-gray-200 dark:bg-gray-800" role="meter" aria-label={`${slot.label} readiness`} aria-valuemin="0" aria-valuemax="100" aria-valuenow={pct}>
            <div class="h-full {barStyles[slot.status]}" style={`width: ${pct}%`}></div>
          </div>

          <div class="space-y-1 text-xs text-gray-500 dark:text-gray-400">
            <div class="flex justify-between">
              <span>New verified samples</span>
              <span class="font-mono text-gray-800 dark:text-gray-200">{slot.newSamples} / {slot.minimumNewSamples}</span>
            </div>
            <div class="flex justify-between">
              <span>Last fit age</span>
              <span class="font-mono text-gray-800 dark:text-gray-200">
                {slot.daysSinceLastTrain === null ? 'Never' : `${slot.daysSinceLastTrain}d`}
              </span>
            </div>
            <div class="flex justify-between">
              <span>Est. RunPod cost</span>
              <span class="font-mono text-gray-800 dark:text-gray-200">~${slot.estimatedCostUsd.toFixed(2)}</span>
            </div>
          </div>

          <p class="mt-2 text-xs text-gray-600 dark:text-gray-300">{slot.summary}</p>

          {#if slot.pendingApproval}
            <div class="mt-2.5 flex gap-2">
              <button
                type="button"
                class="flex-1 rounded bg-emerald-600 px-2 py-1 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
                on:click={() => resolveApproval(slot.pendingApproval!.id, 'approve')}
                disabled={Boolean(busyAction)}
              >
                Approve &amp; Train
              </button>
              <button
                type="button"
                class="rounded border border-gray-300 px-2 py-1 text-xs text-gray-700 hover:bg-gray-100 dark:border-gray-700 dark:text-gray-300 dark:hover:bg-gray-800"
                on:click={() => resolveApproval(slot.pendingApproval!.id, 'defer')}
                disabled={Boolean(busyAction)}
              >
                Defer
              </button>
            </div>
          {:else if slot.slot !== 'persona' && overview.serverlessConfigured && overview.r2Configured && (slot.status === 'ready' || slot.status === 'stale')}
            <button
              type="button"
              class="mt-2.5 w-full rounded bg-violet-600 px-2 py-1 text-xs font-medium text-white hover:bg-violet-500 disabled:opacity-50"
              on:click={() => triggerSlotTrain(slot.slot)}
              disabled={Boolean(busyAction)}
            >
              {busyAction === `train:${slot.slot}` ? 'Queueing…' : 'Train Candidate'}
            </button>
          {/if}
        </article>
      {/each}
    </div>
  {/if}
</section>
