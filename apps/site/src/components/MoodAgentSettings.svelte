<script lang="ts">
  import { onMount } from 'svelte';
  import { readable, type Readable } from 'svelte/store';
  import { apiFetch, readJsonSafe } from '../lib/client/api-config';
  import { currentUserStore, graphEditorHref } from '../stores/navigation';
  import { isOwner, policyStore } from '../stores/security-policy';

  type BufferSource = 'conversation' | 'inner' | 'both';
  type MoodData = {
    settings: {
      bufferSource: BufferSource;
      maxMessagesPerBuffer: number;
      maxContextChars: number;
      baselineFacet: string;
      overridePersonaDisabled: boolean;
      minimumConfidence: number;
    };
    state: Record<string, any>;
    trigger: { enabled: boolean; eventCountThreshold: number; idleResetSeconds: number; eventPattern: string } | null;
    facets: Record<string, { name: string; description?: string; enabled: boolean; personaFile: string | null }>;
    activeFacet: string;
  };

  function optionalStore<T>(store: Readable<T> | undefined): Readable<T | null> {
    return store ?? (typeof readable === 'function' ? readable(null) : { subscribe: () => () => {} });
  }

  const safeIsOwner = optionalStore(typeof isOwner !== 'undefined' ? isOwner : undefined);
  const safePolicyStore = optionalStore(typeof policyStore !== 'undefined' ? policyStore : undefined);
  const safeCurrentUserStore = optionalStore(typeof currentUserStore !== 'undefined' ? currentUserStore : undefined);

  let ownerAccess = true;
  let isGuest = false;
  $: {
    const role = (typeof $safePolicyStore !== 'undefined' ? $safePolicyStore?.role : undefined)
      ?? (typeof $safeCurrentUserStore !== 'undefined' ? $safeCurrentUserStore?.role : undefined);
    isGuest = role === 'guest' || role === 'anonymous';
    ownerAccess = Boolean(typeof $safeIsOwner !== 'undefined' ? $safeIsOwner : false);
  }

  let data: MoodData | null = null;
  let loading = true;
  let saving = false;
  let feedback = '';
  let error = '';
  let mounted = true;
  let read: AbortController | undefined;
  let write: AbortController | undefined;

  async function load() {
    read?.abort();
    const current = new AbortController();
    read = current;
    loading = true;
    error = '';
    try {
      const response = await apiFetch('/api/mood-settings', { cache: 'no-store', signal: current.signal });
      const body = (typeof readJsonSafe === 'function' ? await readJsonSafe<Record<string, any>>(response) : await response.json().catch(() => null)) ?? {};
      if (!mounted || current.signal.aborted) return;
      if (!response.ok || body.success === false || !body.settings) throw new Error(body.error || `Failed to load Mood settings (${response.status})`);
      data = body as MoodData;
    } catch (cause) {
      if (mounted && !current.signal.aborted) error = (cause as Error).message;
    } finally {
      if (read === current) {
        read = undefined;
        if (mounted) loading = false;
      }
    }
  }

  async function save() {
    if (!data || saving || isGuest || !mounted) return;
    saving = true;
    feedback = '';
    error = '';
    write?.abort();
    const currentWrite = new AbortController();
    write = currentWrite;
    const settings = { ...data.settings };
    const trigger = ownerAccess && data.trigger ? { ...data.trigger } : null;
    const payload: Record<string, unknown> = { settings };
    if (trigger) {
      payload.trigger = {
        enabled: trigger.enabled,
        eventCountThreshold: Number(trigger.eventCountThreshold),
        idleResetSeconds: Number(trigger.idleResetSeconds),
      };
    }
    try {
      const response = await apiFetch('/api/mood-settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: currentWrite.signal,
      });
      const body = (typeof readJsonSafe === 'function' ? await readJsonSafe<Record<string, any>>(response) : await response.json().catch(() => null)) ?? {};
      if (!mounted || currentWrite.signal.aborted) return;
      if (!response.ok || body.success === false || !body.settings) throw new Error(body.error || `Failed to save Mood settings (${response.status})`);
      const saved = body as MoodData;
      let newerEdits = false;
      for (const key of Object.keys(settings) as Array<keyof MoodData['settings']>) {
        if (data.settings[key] !== settings[key]) {
          saved.settings = { ...saved.settings, [key]: data.settings[key] };
          newerEdits = true;
        }
      }
      if (trigger && data.trigger && saved.trigger) {
        for (const key of ['enabled', 'eventCountThreshold', 'idleResetSeconds'] as const) {
          if (data.trigger[key] !== trigger[key]) {
            saved.trigger = { ...saved.trigger, [key]: data.trigger[key] };
            newerEdits = true;
          }
        }
      }
      data = saved;
      feedback = newerEdits
        ? 'Submitted Mood settings were applied. Newer edits have not been saved.'
        : (trigger
            ? 'Mood settings and trigger admission were applied live.'
            : 'Mood settings were applied live.');
    } catch (cause) {
      if (mounted && !currentWrite.signal.aborted) error = (cause as Error).message;
    } finally {
      if (write === currentWrite) write = undefined;
      if (mounted) saving = false;
    }
  }

  onMount(() => {
    mounted = true;
    void load();
    return () => {
      mounted = false;
      read?.abort();
      write?.abort();
    };
  });
</script>

<section class="mb-6 rounded border border-violet-500/30 bg-violet-500/5 p-4">
  <div class="flex flex-wrap items-start justify-between gap-3">
    <div>
      <h3 class="font-semibold text-gray-900 dark:text-gray-100">Mood persona routing</h3>
      <p class="mt-1 max-w-3xl text-xs text-gray-500">Mood queues the editable <strong>Mood Persona Review</strong> graph after a message threshold. While Semi mode is active, it returns to the baseline facet after the idle cooldown.</p>
    </div>
    {#if ownerAccess}
      <a class="rounded border px-3 py-2 text-xs dark:border-gray-700" href={graphEditorHref()} target="_blank" rel="noopener noreferrer">Open Graph Editor</a>
    {/if}
  </div>

  {#if isGuest}
    <div class="mt-3 rounded border border-amber-500/30 bg-amber-500/10 p-2 text-xs text-amber-700 dark:text-amber-300" role="status">
      Guest sessions are read-only. Mood settings cannot be modified.
    </div>
  {/if}
  {#if feedback}<div class="mt-3 rounded bg-emerald-500/10 p-2 text-xs text-emerald-700 dark:text-emerald-300">{feedback}</div>{/if}
  {#if error}<div class="mt-3 rounded bg-red-500/10 p-2 text-xs text-red-700 dark:text-red-300">{error}</div>{/if}
  {#if loading}
    <div class="py-6 text-center text-sm text-gray-500">Loading Mood configuration…</div>
  {:else if !data}
    <button class="mt-3 rounded border px-3 py-2 text-xs dark:border-gray-700" on:click={load}>Retry loading Mood settings</button>
  {:else if data}
    {#if data.trigger}
      <label class="mt-4 flex items-start gap-3 rounded border border-violet-500/30 bg-violet-500/5 p-3 text-sm {isGuest || !ownerAccess ? 'opacity-70' : ''}">
        <input class="mt-1" type="checkbox" bind:checked={data.trigger.enabled} disabled={isGuest || !ownerAccess} />
        <span>
          <span class="block font-medium">Enable automatic Mood reviews</span>
          <span class="text-xs text-gray-500">
            Off by default. Trigger Manager will ignore message-count and idle-reset events until this is enabled and saved.
            {#if !ownerAccess && !isGuest}
              (Owner-only trigger setting — read-only for standard accounts.)
            {/if}
          </span>
        </span>
      </label>
    {/if}
    <div class="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
      <label class="text-xs text-gray-500">Buffers to review
        <select class="form-input mt-1 w-full" bind:value={data.settings.bufferSource} disabled={isGuest}>
          <option value="conversation">Conversation</option>
          <option value="inner">Inner dialogue</option>
          <option value="both">Both buffers</option>
        </select>
      </label>
      <label class="text-xs text-gray-500">Messages per buffer
        <input class="form-input mt-1 w-full" type="number" min="1" max="50" bind:value={data.settings.maxMessagesPerBuffer} disabled={isGuest} />
      </label>
      <label class="text-xs text-gray-500">Minimum confidence
        <input class="form-input mt-1 w-full" type="number" min="0" max="1" step="0.05" bind:value={data.settings.minimumConfidence} disabled={isGuest} />
      </label>
      {#if data.trigger}
        <label class="text-xs text-gray-500">Review every N user messages
          <input class="form-input mt-1 w-full" type="number" min="1" max="10000" bind:value={data.trigger.eventCountThreshold} disabled={isGuest || !ownerAccess} />
        </label>
        <label class="text-xs text-gray-500">Return to baseline after idle seconds in Semi mode
          <input class="form-input mt-1 w-full" type="number" min="60" max="31536000" bind:value={data.trigger.idleResetSeconds} disabled={isGuest || !ownerAccess} />
        </label>
      {:else}
        <div class="rounded border border-amber-500/30 p-3 text-xs text-amber-700 dark:text-amber-300 sm:col-span-2">Mood is not registered with Trigger Manager. Register it in the Agent Catalog before configuring admission.</div>
      {/if}
      <label class="text-xs text-gray-500">Baseline persona
        <select class="form-input mt-1 w-full" bind:value={data.settings.baselineFacet} disabled={isGuest}>
          {#each Object.entries(data.facets).filter(([id, facet]) => id !== 'inactive' && facet.enabled && facet.personaFile) as [id, facet]}
            <option value={id}>{facet.name}</option>
          {/each}
        </select>
      </label>
    </div>
    <label class="mt-4 flex items-start gap-3 rounded border border-amber-500/30 bg-amber-500/5 p-3 text-sm {isGuest ? 'opacity-70' : ''}">
      <input class="mt-1" type="checkbox" bind:checked={data.settings.overridePersonaDisabled} disabled={isGuest} />
      <span><span class="block font-medium">Allow Mood to override Persona Off</span><span class="text-xs text-gray-500">Off by default. When enabled, Mood may move this user out of the inactive facet and may supply persona context even when the global persona-summary switch is disabled.</span></span>
    </label>
    <div class="mt-3 flex flex-wrap items-center justify-between gap-3 text-xs text-gray-500">
      <span>Active: {data.activeFacet} · last review: {data.state.lastReviewedAt || 'never'} · last result: {data.state.reason || 'none'}</span>
      {#if !isGuest}
        <button class="rounded border border-violet-500 px-4 py-2 text-sm text-violet-700 disabled:opacity-50 dark:text-violet-300" disabled={saving || (ownerAccess && !data.trigger)} on:click={save}>{saving ? 'Saving…' : 'Save Mood settings'}</button>
      {/if}
    </div>
  {/if}
</section>
