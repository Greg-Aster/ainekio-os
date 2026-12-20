<script lang="ts">
  import TrainingDataControls from '../TrainingDataControls.svelte';
  import type { TrainingDataSettings } from '@metahuman/core/training-schema';
  import type { DatasetStats, TrainingConfig } from './types';

  export let loadingDataset: boolean;
  export let datasetStats: DatasetStats | null;
  export let trainingConfig: TrainingConfig;
  export let dataSettings: TrainingDataSettings;
  export let trainingDataSaving: { submitted: string } | null;
  export let trainingDataError: string;
  export let loadDatasetStats: () => void | Promise<void>;
  export let loadTrainingDataConfig: () => void | Promise<void>;
  export let handleDataSettingsChange: (event: CustomEvent<TrainingDataSettings>) => void;
</script>

<div>
  {#if loadingDataset}
    <div class="flex flex-col items-center gap-4 p-12">
      <div class="w-12 h-12 border-3 border-gray-700 border-t-emerald-500 rounded-full animate-spin"></div>
      <p class="text-gray-400">Loading dataset statistics...</p>
    </div>
  {:else if datasetStats}
    <p class="text-base text-gray-500 mb-8 text-center">
      Preview the reviewed examples available for your selected training target.
    </p>

    <div class="stats-grid mb-8">
      <div class="stat-card">
        <div class="stat-value text-emerald-500">{datasetStats.totalMemories.toLocaleString()}</div>
        <div class="stat-label">Total Memories</div>
      </div>
      <div class="stat-card">
        <div class="stat-value text-emerald-500">{datasetStats.selection.trainingSamples.toLocaleString()}</div>
        <div class="stat-label">Eligible Training Examples</div>
      </div>
      <div class="stat-card">
        <div class="stat-value text-emerald-500">{datasetStats.selection.evaluationSamples.toLocaleString()}</div>
        <div class="stat-label">Evaluation Examples</div>
      </div>
      <div class="stat-card">
        <div class="stat-value text-emerald-500">{datasetStats.oldestMemory ? new Date(datasetStats.oldestMemory).toLocaleDateString() : 'N/A'}</div>
        <div class="stat-label">Earliest Memory</div>
      </div>
    </div>

    <div class="mb-8">
      <h4 class="text-lg mb-4 text-gray-100">Manual Training Pipeline</h4>
      <div class="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div class="p-4 bg-gray-900 rounded-lg">
          <div class="text-sm text-gray-500">Needs Organizer</div>
          <div class="mt-1 text-xl font-semibold {datasetStats.pendingOrganization === 0 ? 'text-emerald-500' : 'text-amber-400'}">
            {datasetStats.pendingOrganization.toLocaleString()}
          </div>
        </div>
        <div class="p-4 bg-gray-900 rounded-lg">
          <div class="text-sm text-gray-500">Needs Curator</div>
          <div class="mt-1 text-xl font-semibold {datasetStats.pendingCuration === 0 ? 'text-emerald-500' : 'text-amber-400'}">
            {datasetStats.pendingCuration.toLocaleString()}
          </div>
        </div>
        <div class="p-4 bg-gray-900 rounded-lg">
          <div class="text-sm text-gray-500">Valid Curator Records</div>
          <div class="mt-1 text-xl font-semibold text-emerald-500">{datasetStats.validCuratedRecords.toLocaleString()}</div>
        </div>
      </div>
      <p class="mt-3 text-sm leading-relaxed text-gray-500">
        Preprocessing organizes and reviews saved messages before freezing a dataset for this run.
        Existing records with an old review policy or changed content are reviewed again.
      </p>
      {#if datasetStats.invalidCuratedRecords > 0}
        <div class="banner banner-warning mt-4">
          {datasetStats.invalidCuratedRecords.toLocaleString()} existing Curator record(s) fail the current contract.
          These records are excluded until Curator can review their sources again.
        </div>
      {/if}
      {#if datasetStats.obsoleteCuratedRecords > 0 || datasetStats.invalidSourceRecords > 0}
        <p class="text-sm text-amber-400 mt-3">{datasetStats.obsoleteCuratedRecords} reviews need renewal; {datasetStats.invalidSourceRecords} source files could not be read.</p>
      {/if}
      {#if datasetStats.selection.trainingSamples === 0 || datasetStats.selection.evaluationSamples === 0}
        <p class="text-sm text-amber-400 mt-3">Training requires eligible examples and an independent evaluation group. Preprocessing may make additional reviewed data available.</p>
      {/if}
      <details class="mt-3 text-sm text-gray-500">
        <summary class="cursor-pointer">Excluded examples and source errors</summary>
        {#each Object.entries(datasetStats.selection.excluded).filter(([, count]) => count > 0) as [reason, count]}
          <p class="mt-1">{reason.replaceAll('-', ' ')}: {count}</p>
        {/each}
        {#each datasetStats.errors as message}<p class="mt-1 break-all">{message}</p>{/each}
      </details>
      <button type="button" class="btn-secondary mt-3" on:click={loadDatasetStats}>Refresh dataset preview</button>
    </div>

    <div class="mb-8">
      <h4 class="text-lg mb-4 text-gray-100">Memory Breakdown by Type</h4>
      <div class="flex flex-col gap-2">
        <div class="flex justify-between p-3 bg-gray-900 rounded-lg">
          <span class="capitalize">Episodic</span>
          <span class="font-semibold text-emerald-500">{datasetStats.episodicMemories.toLocaleString()}</span>
        </div>
        <div class="flex justify-between p-3 bg-gray-900 rounded-lg">
          <span class="capitalize">Therapy Sessions</span>
          <span class="font-semibold text-emerald-500">{datasetStats.therapySessions.toLocaleString()}</span>
        </div>
        <div class="flex justify-between p-3 bg-gray-900 rounded-lg">
          <span class="capitalize">Chat Conversations</span>
          <span class="font-semibold text-emerald-500">{datasetStats.chatConversations.toLocaleString()}</span>
        </div>
      </div>
    </div>

    <div class="mb-8">
      <h4 class="text-lg mb-4 text-gray-100">Cognitive Mode Distribution</h4>
      <div class="flex flex-col gap-2">
        <div class="flex justify-between p-3 bg-gray-900 rounded-lg">
          <span>Dual Mode</span>
          <span class="font-semibold text-emerald-500">{datasetStats.cognitiveModeCounts.dual.toLocaleString()}</span>
        </div>
        <div class="flex justify-between p-3 bg-gray-900 rounded-lg">
          <span>Agent Mode</span>
          <span class="font-semibold text-emerald-500">{datasetStats.cognitiveModeCounts.agent.toLocaleString()}</span>
        </div>
        <div class="flex justify-between p-3 bg-gray-900 rounded-lg">
          <span>Emulation Mode</span>
          <span class="font-semibold text-emerald-500">{datasetStats.cognitiveModeCounts.emulation.toLocaleString()}</span>
        </div>
        <div class="flex justify-between p-3 bg-gray-900 rounded-lg">
          <span>Environment Mode</span>
          <span class="font-semibold text-emerald-500">{datasetStats.cognitiveModeCounts.environment.toLocaleString()}</span>
        </div>
      </div>
    </div>

    <div class="mt-8">
      <h4 class="text-lg mb-4 text-gray-100">Training Dataset Window</h4>
      <label class="flex items-center gap-3 cursor-pointer text-sm">
        <input id="monthlyTraining" type="checkbox" class="w-5 h-5 cursor-pointer accent-emerald-600" bind:checked={trainingConfig.monthly_training} on:change={loadDatasetStats} />
        <span>Use a recent-data window plus a sample of older records</span>
      </label>

      {#if trainingConfig.monthly_training}
        <div class="grid grid-cols-2 gap-4 mt-4 pl-8">
          <div class="form-group">
            <label class="form-label" for="daysRecent">Recent Days</label>
            <input type="number" id="daysRecent" class="input-field" bind:value={trainingConfig.days_recent} min="1" max="365" on:change={loadDatasetStats} />
          </div>
          <div class="form-group">
            <label class="form-label" for="oldSamples">Old Samples</label>
            <input type="number" id="oldSamples" class="input-field" bind:value={trainingConfig.old_samples} min="0" max="10000" on:change={loadDatasetStats} />
          </div>
        </div>
      {/if}
    </div>

    <!-- Training Data Controls -->
    <div class="mt-8 border-t border-gray-700 pt-6">
      <h4 class="text-lg mb-2 text-gray-100">Training Data Composition</h4>
      <p class="text-sm text-gray-500 mb-4 leading-relaxed">
        Choose whose replies to learn and which reviewed sources to include. These settings also apply to automatic training.
      </p>
      <TrainingDataControls
        settings={dataSettings}
        disabled={loadingDataset || trainingDataSaving !== null}
        on:settingsChange={handleDataSettingsChange}
      />
    </div>
  {:else}
    <button type="button" class="btn-secondary" on:click={loadDatasetStats}>Retry dataset preview</button>
  {/if}
  {#if trainingDataError}
    <p class="text-sm text-red-400 mt-3" role="alert">{trainingDataError}</p>
    <button type="button" class="btn-secondary mt-2" on:click={loadTrainingDataConfig}>Reload data settings</button>
  {/if}
</div>

<style>
  .stats-grid {
    @apply grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 gap-4;
  }

  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }

  .animate-spin {
    animation: spin 1s linear infinite;
  }
</style>
