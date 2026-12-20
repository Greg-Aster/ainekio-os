<script lang="ts">
  import type { Desire, DesirePlan, DesireScratchpadEntry } from '@metahuman/core/agency/types';
  import { formatTimestamp, getNatureColor, getScratchpadEntryIcon } from './presentation-helpers';

  export let desire: Desire;
  export let isOpen = false;
  export let planVersions: string[] = [];
  export let planListError = '';
  export let planError = '';
  export let planLoading = false;
  export let selectedPlanVersion: number | null = null;
  export let viewingPlan: DesirePlan | null = null;
  export let scratchpadError = '';
  export let scratchpadLoading = false;
  export let scratchpadEntries: DesireScratchpadEntry[] = [];
  export let scratchpadFiles: string[] = [];
  export let scratchpadTotal = 0;
  export let scratchpadOffset = 0;
  export let scratchpadLimit = 10;
  export let expandedEntryIndex: number | null = null;
  export let selectedFileName: string | null = null;
  export let selectedFileContent: DesireScratchpadEntry | null = null;
  export let fileViewLoading = false;
  export let fileError = '';
  export let onToggleScratchpad: () => void;
  export let onRetryPlanVersions: () => void;
  export let onSelectPlanVersion: (version: number) => void;
  export let onShowCurrentPlan: () => void;
  export let onLoadScratchpadOffset: (offset: number) => void;
  export let onToggleEntryExpand: (idx: number) => void;
  export let onToggleScratchpadFile: (file: string) => void;
  export let onRetryScratchpadFile: (file: string) => void;
</script>

{#if desire.metrics || desire.scratchpad}
  <button
    class="w-full flex items-center gap-3 p-3 rounded-lg border-2 text-sm font-medium cursor-pointer text-left mb-2 transition-all hover:translate-y-[-1px] hover:shadow-md {!isOpen ? 'bg-white dark:bg-gray-800' : 'border-b-transparent rounded-b-none'}"
    style="border-color: {getNatureColor(desire.metrics)};"
    on:click={onToggleScratchpad}
  >
    <span class="text-xl">📜</span>
    <span class="flex-1">
      {isOpen ? 'Hide' : 'Explore'} Journey Log
    </span>
    {#if desire.scratchpad?.entryCount}
      <span class="px-2 py-1 rounded-full text-white text-xs font-semibold" style="background: {getNatureColor(desire.metrics)};">
        {desire.scratchpad.entryCount} events
      </span>
    {/if}
    <span class="text-xs text-gray-500 dark:text-gray-400 ml-auto">{isOpen ? '▲' : '▼'}</span>
  </button>

  {#if isOpen}
    <div class="bg-gray-50 dark:bg-gray-800/50 border-2 border-t-0 rounded-b-lg p-4 -mt-2 mb-2" style="border-color: {getNatureColor(desire.metrics)};">
      <div class="flex flex-wrap gap-4 pb-3 border-b border-gray-200 dark:border-gray-700 mb-3 text-xs text-gray-500 dark:text-gray-400">
        <span>📋 Plans: {desire.metrics?.planVersionCount || 0}</span>
        <span>🔄 Attempts: {desire.metrics?.executionAttemptCount || 0}</span>
        <span>✅ Successes: {desire.metrics?.executionSuccessCount || 0}</span>
        <span>💪 Reinforced: {desire.metrics?.reinforcementCount || 0}</span>
        <span>📉 Decays: {desire.metrics?.decayCount || 0}</span>
        <span>👤 User Input: {desire.metrics?.userInputCount || 0}</span>
        <span>🔁 Cycles: {desire.metrics?.cycleCount || 0}</span>
      </div>

      {#if planVersions.length > 0 || planListError || planError || planLoading || (desire.planHistory && desire.planHistory.length > 0)}
        <div class="pt-3 border-t border-gray-200 dark:border-gray-700 mt-3">
          <h6 class="text-xs font-semibold text-gray-700 dark:text-gray-300 mb-2">📋 Plan Versions</h6>
          {#if planListError}<p class="text-red-600" role="alert">{planListError} <button class="underline" on:click={onRetryPlanVersions}>Retry plan versions</button></p>{/if}
          {#if planError && selectedPlanVersion !== null}<p class="text-red-600" role="alert">{planError} <button class="underline" on:click={() => selectedPlanVersion !== null && onSelectPlanVersion(selectedPlanVersion)}>Retry selected plan</button></p>{/if}
          {#if planLoading}<p class="text-xs muted">Loading selected plan...</p>{/if}
          <div class="flex flex-wrap gap-2 mb-2">
            {#if desire.plan}
              <button
                class="px-2 py-1 text-xs rounded border transition-all {!selectedPlanVersion ? 'bg-blue-600 border-blue-700 text-white' : 'bg-gray-100 dark:bg-gray-700 border-gray-200 dark:border-gray-600'}"
                on:click={onShowCurrentPlan}
              >
                Current (v{desire.plan.version || 1})
              </button>
            {/if}
            {#each planVersions as version}
              {@const vNum = parseInt(version.replace('v', '').replace('.json', ''))}
              <button
                class="px-2 py-1 text-xs rounded border transition-all {selectedPlanVersion === vNum ? 'bg-blue-600 border-blue-700 text-white' : 'bg-gray-100 dark:bg-gray-700 border-gray-200 dark:border-gray-600'}"
                on:click={() => onSelectPlanVersion(vNum)}
              >
                {version.replace('.json', '')}
              </button>
            {/each}
          </div>
          {#if viewingPlan && selectedPlanVersion}
            <div class="bg-blue-50 dark:bg-blue-900/30 border border-blue-400 rounded p-2 mt-2">
              <p class="text-xs muted">Viewing v{viewingPlan.version}: {viewingPlan.operatorGoal || 'No goal'}</p>
              <div class="mt-1">
                {#each viewingPlan.steps as step, i}
                  <div class="py-0.5 text-xs text-gray-600 dark:text-gray-400">
                    {step.order || i + 1}. {step.action}
                  </div>
                {/each}
              </div>
            </div>
          {/if}
        </div>
      {/if}

      <div class="pt-3 border-t border-gray-200 dark:border-gray-700 mt-3">
        <h6 class="text-xs font-semibold text-gray-700 dark:text-gray-300 mb-2">📜 Journey Events</h6>
        {#if scratchpadError}<p class="text-red-600" role="alert">{scratchpadError} <button class="underline" on:click={() => onLoadScratchpadOffset(scratchpadOffset)}>Retry journey events</button></p>{/if}

        {#if scratchpadLoading}
          <p class="text-xs muted">Loading events...</p>
        {:else if scratchpadEntries.length > 0}
          <div class="max-h-72 overflow-y-auto flex flex-col gap-2">
            {#each scratchpadEntries as entry, idx}
              <div
                class="flex items-start gap-2 p-2 bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded transition-colors {entry.data ? 'cursor-pointer hover:bg-gray-50 dark:hover:bg-gray-800' : ''} {expandedEntryIndex === idx ? 'bg-green-50 dark:bg-green-900/20 border-green-500' : ''}"
                on:click={() => entry.data && onToggleEntryExpand(idx)}
                on:keydown={(e) => (e.key === 'Enter' || e.key === ' ') && entry.data && onToggleEntryExpand(idx)}
                tabindex={entry.data ? 0 : -1}
                role="button"
                aria-disabled={!entry.data}
                aria-expanded={entry.data ? expandedEntryIndex === idx : undefined}
              >
                <span class="text-base flex-shrink-0">{getScratchpadEntryIcon(entry.type)}</span>
                <div class="flex-1 flex flex-col gap-0.5">
                  <div class="flex justify-between items-start gap-2">
                    <span class="text-sm">{entry.description}</span>
                    {#if entry.data}
                      <span class="text-xs text-gray-500 dark:text-gray-400 flex-shrink-0">{expandedEntryIndex === idx ? '▲' : '▼'}</span>
                    {/if}
                  </div>
                  <span class="text-[0.625rem] text-gray-500 dark:text-gray-400">
                    {formatTimestamp(entry.timestamp)} by {entry.agentName || entry.actor}
                  </span>
                  {#if expandedEntryIndex === idx && entry.data}
                    <div class="mt-2 pt-2 border-t border-dashed border-gray-300 dark:border-gray-600">
                      <pre class="text-xs font-mono bg-gray-50 dark:bg-gray-900 p-3 rounded overflow-x-auto whitespace-pre-wrap break-words max-h-72 overflow-y-auto">{JSON.stringify(entry.data, null, 2)}</pre>
                    </div>
                  {/if}
                </div>
              </div>
            {/each}
          </div>

          {#if scratchpadTotal > scratchpadLimit}
            <div class="flex justify-between items-center mt-3 pt-2 border-t border-gray-200 dark:border-gray-700">
              <button
                class="px-2 py-1 text-xs bg-gray-100 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded cursor-pointer hover:bg-gray-200 dark:hover:bg-gray-600 disabled:opacity-50 disabled:cursor-not-allowed"
                disabled={scratchpadOffset === 0}
                on:click={() => onLoadScratchpadOffset(Math.max(0, scratchpadOffset - scratchpadLimit))}
              >
                ← Newer
              </button>
              <span class="flex-1 text-center text-xs muted">
                {scratchpadOffset + 1}-{Math.min(scratchpadOffset + scratchpadLimit, scratchpadTotal)} of {scratchpadTotal}
              </span>
              <button
                class="px-2 py-1 text-xs bg-gray-100 dark:bg-gray-700 border border-gray-200 dark:border-gray-600 rounded cursor-pointer hover:bg-gray-200 dark:hover:bg-gray-600 disabled:opacity-50 disabled:cursor-not-allowed"
                disabled={scratchpadOffset + scratchpadLimit >= scratchpadTotal}
                on:click={() => onLoadScratchpadOffset(scratchpadOffset + scratchpadLimit)}
              >
                Older →
              </button>
            </div>
          {/if}
        {:else if !scratchpadError}
          <p class="text-xs muted">No journey events logged yet</p>
        {/if}

        {#if scratchpadFiles.length > 0}
          <details class="mt-3 pt-2 border-t border-gray-200 dark:border-gray-700" open>
            <summary class="text-xs font-semibold text-gray-700 dark:text-gray-300 cursor-pointer select-none">📁 {scratchpadFiles.length} scratchpad files</summary>
            <div class="mt-2 flex flex-col gap-1 max-h-60 overflow-y-auto">
              {#each scratchpadFiles as file}
                <button
                  type="button"
                  class="w-full text-left px-2 py-1.5 text-xs font-mono rounded transition-colors flex items-center gap-2 {
                    selectedFileName === file
                      ? 'bg-violet-100 dark:bg-violet-900/30 text-violet-700 dark:text-violet-300 border border-violet-300 dark:border-violet-700'
                      : 'bg-gray-100 dark:bg-gray-800 hover:bg-gray-200 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-300'
                  }"
                  on:click={() => onToggleScratchpadFile(file)}
                >
                  <span class="flex-shrink-0">
                    {#if file.includes('plan')}📋
                    {:else if file.includes('execution')}⚡
                    {:else if file.includes('status')}🔄
                    {:else if file.includes('note')}📝
                    {:else}📄{/if}
                  </span>
                  <span class="flex-1 truncate">{file}</span>
                  {#if selectedFileName === file}
                    <span class="text-violet-500">▼</span>
                  {:else}
                    <span class="text-gray-400">▶</span>
                  {/if}
                </button>

                {#if selectedFileName === file}
                  <div class="ml-4 p-3 bg-gray-50 dark:bg-gray-900 border-l-2 border-violet-500 rounded-r text-xs">
                    {#if fileViewLoading}
                      <p class="text-gray-500">Loading...</p>
                    {:else if fileError}
                      <p class="text-red-600" role="alert">{fileError} <button class="underline" on:click={() => onRetryScratchpadFile(file)}>Retry file</button></p>
                    {:else if selectedFileContent}
                      <div class="flex flex-wrap gap-3 mb-2 pb-2 border-b border-gray-200 dark:border-gray-700">
                        {#if selectedFileContent.type}
                          <span class="px-2 py-0.5 bg-violet-100 dark:bg-violet-900/50 text-violet-700 dark:text-violet-300 rounded text-[0.65rem] uppercase font-semibold">{selectedFileContent.type}</span>
                        {/if}
                        {#if selectedFileContent.timestamp}
                          <span class="text-gray-500">🕐 {formatTimestamp(selectedFileContent.timestamp)}</span>
                        {/if}
                        {#if selectedFileContent.actor}
                          <span class="text-gray-500">👤 {selectedFileContent.actor}</span>
                        {/if}
                      </div>

                      {#if selectedFileContent.description}
                        <p class="text-gray-700 dark:text-gray-300 mb-2">{selectedFileContent.description}</p>
                      {/if}

                      {#if selectedFileContent.data && Object.keys(selectedFileContent.data).length > 0}
                        <details class="mt-2">
                          <summary class="cursor-pointer text-gray-500 hover:text-gray-700 dark:hover:text-gray-300 select-none">📦 Data payload</summary>
                          <pre class="mt-1 p-2 bg-gray-100 dark:bg-gray-800 rounded text-[0.65rem] overflow-x-auto max-h-40">{JSON.stringify(selectedFileContent.data, null, 2)}</pre>
                        </details>
                      {/if}
                    {:else}
                      <p class="text-gray-500">No content</p>
                    {/if}
                  </div>
                {/if}
              {/each}
            </div>
          </details>
        {/if}
      </div>

      {#if desire.folderPath}
        <p class="text-xs muted font-mono mt-2">
          📁 {desire.folderPath}
        </p>
      {/if}
    </div>
  {/if}
{/if}
