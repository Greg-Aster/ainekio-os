<script lang="ts">
  import { STATUS_FILTERS, type NewDesireDraft } from './types';

  export let error = '';
  export let dataError = '';
  export let coordinatorErrorMessage = '';
  export let coordinatorConnectionState = '';
  export let statusFilter = 'open';
  export let showNewDesire = false;
  export let showAdvancedOptions = false;
  export let creatingDesire = false;
  export let newDesire: NewDesireDraft;
  export let activationThreshold: number | null = null;
  export let onDismissError: () => void;
  export let onFilterChange: () => void;
  export let onRefresh: () => void;
  export let onCreateDesire: () => void;
</script>

{#if error || dataError || coordinatorErrorMessage}
  <div class="banner banner-error mt-4">
    {error || dataError || coordinatorErrorMessage}
    {#if error}<button class="ml-2 underline" on:click={onDismissError}>Dismiss</button>{/if}
  </div>
{/if}
{#if coordinatorConnectionState === 'reconnecting'}
  <p class="mt-4 muted">Reconnecting to Agency updates. Displayed data may be out of date.</p>
{/if}

<div class="flex justify-between items-center flex-wrap gap-2 mt-4">
  <div class="flex items-center gap-2">
    <select bind:value={statusFilter} on:change={onFilterChange} class="select-field">
      {#each STATUS_FILTERS as filter}
        <option value={filter.value}>{filter.icon}{filter.icon ? ' ' : ''}{filter.label}</option>
      {/each}
    </select>
    <button class="btn-secondary btn-sm" on:click={onRefresh}>Refresh</button>
  </div>
  <button class="btn-primary btn-sm" on:click={() => (showNewDesire = !showNewDesire)}>
    {showNewDesire ? 'Cancel' : '+ New Desire'}
  </button>
</div>

{#if showNewDesire}
  <div class="panel p-4 mt-4 space-y-3">
    <h3 class="font-semibold">Create Manual Desire</h3>
    <input
      type="text"
      bind:value={newDesire.title}
      placeholder="Title (e.g., 'Learn a new skill')"
      class="input-field"
    />
    <textarea
      bind:value={newDesire.description}
      placeholder="Description (what do you want to achieve?)"
      class="input-field"
      rows="2"
    ></textarea>
    <textarea
      bind:value={newDesire.reason}
      placeholder="Reason (why is this important?)"
      class="input-field"
      rows="2"
    ></textarea>
    <div class="flex items-center gap-4 flex-wrap">
      <label class="text-sm">
        Risk:
        <select bind:value={newDesire.risk} class="select-field ml-1">
          <option value="none">None</option>
          <option value="low">Low</option>
          <option value="medium">Medium</option>
          <option value="high">High</option>
        </select>
      </label>
      <label class="text-sm">
        Type:
        <select bind:value={newDesire.goalType} class="select-field ml-1">
          <option value="one_time">One-time</option>
          <option value="recurring">Recurring</option>
          <option value="long_running">Long-running</option>
        </select>
      </label>
      <button
        type="button"
        class="text-sm text-blue-500 hover:text-blue-600 dark:text-blue-400"
        on:click={() => (showAdvancedOptions = !showAdvancedOptions)}
      >
        {showAdvancedOptions ? '▼ Hide' : '▶ Advanced'}
      </button>
    </div>

    {#if showAdvancedOptions}
      <div class="border-t border-gray-200 dark:border-gray-700 pt-3 mt-2 space-y-3">
        <div class="grid grid-cols-2 gap-4">
          <label class="text-sm flex flex-col gap-1">
            <span class="text-gray-600 dark:text-gray-400">Initial Strength: {newDesire.strength.toFixed(2)}</span>
            <input
              type="range"
              bind:value={newDesire.strength}
              min="0.1"
              max="1.0"
              step="0.05"
              class="w-full accent-blue-500"
            />
            <span class="text-xs text-gray-500">
              {activationThreshold === null ? 'Saved activation threshold unavailable' : newDesire.strength >= activationThreshold ? `✓ Above saved activation threshold (${activationThreshold.toFixed(2)})` : `○ Below saved activation threshold (${activationThreshold.toFixed(2)}) - needs reinforcement`}
            </span>
          </label>
          <label class="text-sm flex flex-col gap-1">
            <span class="text-gray-600 dark:text-gray-400">Decay Rate: {newDesire.decayRate.toFixed(3)}/day</span>
            <input
              type="range"
              bind:value={newDesire.decayRate}
              min="0.005"
              max="0.05"
              step="0.005"
              class="w-full accent-blue-500"
            />
            <span class="text-xs text-gray-500">
              {newDesire.decayRate <= 0.01 ? 'Slow decay (persistent)' : newDesire.decayRate >= 0.04 ? 'Fast decay' : 'Normal decay'}
            </span>
          </label>
        </div>
        <div class="flex items-center gap-4">
          <label class="text-sm">
            Start Status:
            <select bind:value={newDesire.status} class="select-field ml-1">
              <option value="pending">Pending (ready for planning)</option>
              <option value="nascent">Nascent (needs reinforcement)</option>
            </select>
          </label>
        </div>
        <label class="text-sm flex flex-col gap-1">
          <span class="text-gray-600 dark:text-gray-400">Tags (comma-separated)</span>
          <input
            type="text"
            bind:value={newDesire.tags}
            placeholder="e.g., health, fitness, core-value"
            class="input-field"
          />
        </label>
      </div>
    {/if}

    <div class="flex justify-end gap-2 pt-2">
      <button
        class="btn-secondary btn-sm"
        disabled={creatingDesire}
        on:click={() => { showNewDesire = false; showAdvancedOptions = false; }}
      >Cancel</button>
      <button class="btn-primary btn-sm" disabled={creatingDesire} on:click={onCreateDesire}>
        {creatingDesire ? 'Creating…' : 'Create Desire'}
      </button>
    </div>
  </div>
{/if}
