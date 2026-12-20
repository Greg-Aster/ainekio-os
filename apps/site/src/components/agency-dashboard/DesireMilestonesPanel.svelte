<script lang="ts">
  import type { Desire } from '@metahuman/core/agency/types';
  import { formatTimestamp, getMilestoneStatusIcon } from './presentation-helpers';

  export let desire: Desire;
  export let executionLoading = false;
  export let executionError = '';
  export let executions: any[] = [];
  export let isBusy = false;
  export let isProcessingThis = false;
  export let onRetryExecutions: () => void;
  export let onRequestCheckin: () => void;
</script>

{#if desire.goalType === 'long_running' && desire.milestones && desire.milestones.length > 0}
  <details class="mb-3" open>
    <summary class="cursor-pointer p-2 bg-violet-50 dark:bg-violet-900/20 rounded-md text-sm font-medium flex justify-between list-none [&::-webkit-details-marker]:hidden border border-violet-200 dark:border-violet-800">
      <span>🏔️ Milestones ({desire.goalProgress?.completedMilestones || 0}/{desire.goalProgress?.totalMilestones || 0})</span>
      <span class="text-xs text-violet-600 dark:text-violet-400">
        {desire.goalProgress?.progressPercent || 0}% complete
      </span>
    </summary>
    <div class="p-3 bg-violet-50/50 dark:bg-violet-900/10 rounded-b-md border border-t-0 border-violet-200 dark:border-violet-800">
      {#if desire.completionCriteria}
        <div class="mb-3 p-2 bg-white dark:bg-gray-900 rounded border border-violet-200 dark:border-violet-800">
          <p class="text-xs text-gray-500 dark:text-gray-400 uppercase font-semibold mb-1">🎯 Done when:</p>
          <p class="text-sm text-gray-700 dark:text-gray-300">{desire.completionCriteria}</p>
        </div>
      {/if}

      <div class="flex flex-col gap-2">
        {#each desire.milestones as milestone, i}
          <details class="rounded {
            milestone.status === 'completed' ? 'bg-green-50 dark:bg-green-900/20' :
            milestone.status === 'in_progress' ? 'bg-blue-50 dark:bg-blue-900/20' :
            'bg-gray-50 dark:bg-gray-800/50'
          }">
            <summary class="flex items-start gap-2 p-2 cursor-pointer list-none [&::-webkit-details-marker]:hidden">
              <span class="text-lg flex-shrink-0">{getMilestoneStatusIcon(milestone.status)}</span>
              <div class="flex-1 min-w-0">
                <div class="flex items-center gap-2">
                  <span class="text-xs text-gray-400 font-mono">#{milestone.order || i + 1}</span>
                  <span class="font-medium text-sm {
                    milestone.status === 'completed' ? 'text-green-700 dark:text-green-300' :
                    milestone.status === 'in_progress' ? 'text-blue-700 dark:text-blue-300' :
                    'text-gray-700 dark:text-gray-300'
                  }">{milestone.title}</span>
                  {#if (desire.goalProgress?.currentMilestone || 0) === i && milestone.status !== 'completed'}
                    <span class="text-[0.6rem] px-1 py-0.5 bg-blue-500 text-white rounded uppercase font-bold">Current</span>
                  {/if}
                </div>
                {#if milestone.description}
                  <p class="text-xs text-gray-500 dark:text-gray-400 mt-0.5">{milestone.description}</p>
                {/if}
                {#if milestone.completedAt}
                  <p class="text-[0.6rem] text-gray-400 dark:text-gray-500 mt-0.5">Completed: {formatTimestamp(milestone.completedAt)}</p>
                {/if}
              </div>
              <span class="text-xs text-gray-400 flex-shrink-0 mt-1">▶</span>
            </summary>

            <div class="p-3 border-t {
              milestone.status === 'completed' ? 'border-green-200 dark:border-green-800' :
              milestone.status === 'in_progress' ? 'border-blue-200 dark:border-blue-800' :
              'border-gray-200 dark:border-gray-700'
            }">
              {#if milestone.status === 'completed'}
                <div class="text-xs">
                  <p class="font-semibold text-green-700 dark:text-green-300 mb-2">✅ Accomplishments:</p>

                  {#if executionLoading}
                    <p class="text-gray-500 dark:text-gray-400 italic">Loading execution details...</p>
                  {:else if executionError}
                    <p class="text-red-600" role="alert">{executionError} <button class="underline" on:click={onRetryExecutions}>Retry execution details</button></p>
                  {:else if executions.length > 0}
                    {@const latestExecution = executions[0]}
                    {#if latestExecution.stepResults?.length > 0}
                      <div class="space-y-3">
                        {#each latestExecution.stepResults as result, ri}
                          <details class="bg-white dark:bg-gray-900 rounded border border-green-200 dark:border-green-800 overflow-hidden">
                            <summary class="p-2 cursor-pointer list-none [&::-webkit-details-marker]:hidden flex items-center gap-2 hover:bg-green-50 dark:hover:bg-green-900/30">
                              <span class="{result.success ? 'text-green-500' : 'text-red-500'}">{result.success ? '✓' : '✗'}</span>
                              <span class="font-medium flex-1">Step {ri + 1}</span>
                              <span class="text-gray-400 text-[0.65rem]">▼</span>
                            </summary>
                            <div class="p-3 border-t border-green-100 dark:border-green-900 bg-gray-50 dark:bg-gray-950">
                              {#if result.result?.response}
                                <div class="prose prose-sm dark:prose-invert max-w-none text-gray-700 dark:text-gray-300 whitespace-pre-wrap text-xs leading-relaxed max-h-96 overflow-y-auto">
                                  {result.result.response}
                                </div>
                              {:else if result.output}
                                <p class="text-gray-600 dark:text-gray-400 whitespace-pre-wrap">{typeof result.output === 'string' ? result.output : JSON.stringify(result.output, null, 2)}</p>
                              {:else}
                                <p class="text-gray-500 dark:text-gray-400 italic">No detailed output recorded.</p>
                              {/if}
                              {#if result.result?.executionTime}
                                <p class="text-[0.6rem] text-gray-400 mt-2">Execution time: {(result.result.executionTime / 1000).toFixed(1)}s</p>
                              {/if}
                            </div>
                          </details>
                        {/each}
                      </div>
                    {:else}
                      <p class="text-gray-500 dark:text-gray-400 italic">Execution completed but no step details recorded.</p>
                    {/if}
                  {:else}
                    <p class="text-gray-500 dark:text-gray-400 italic">
                      No execution data found. Check the Journey Log below for activity records.
                    </p>
                  {/if}

                  {#if milestone.tasks && milestone.tasks.length > 0}
                    <div class="mt-2">
                      <p class="font-semibold text-gray-600 dark:text-gray-400">📋 Related Tasks:</p>
                      <ul class="list-disc list-inside text-gray-500 dark:text-gray-400">
                        {#each milestone.tasks as taskId}
                          <li class="font-mono text-[0.65rem]">{taskId}</li>
                        {/each}
                      </ul>
                    </div>
                  {/if}
                </div>
              {:else if milestone.status === 'in_progress'}
                <div class="text-xs">
                  <p class="font-semibold text-blue-700 dark:text-blue-300 mb-2">🔄 In Progress:</p>
                  {#if desire.plan?.steps}
                    <p class="text-gray-600 dark:text-gray-400 mb-2">Current plan has {desire.plan.steps.length} step(s):</p>
                    <ul class="space-y-1">
                      {#each desire.plan.steps.slice(0, 5) as step}
                        <li class="flex items-start gap-2 text-gray-600 dark:text-gray-400">
                          <span class="text-blue-500">→</span>
                          <span>{step.action}</span>
                        </li>
                      {/each}
                      {#if desire.plan.steps.length > 5}
                        <li class="text-gray-400 dark:text-gray-500 italic">...and {desire.plan.steps.length - 5} more</li>
                      {/if}
                    </ul>
                  {:else}
                    <p class="text-gray-500 dark:text-gray-400 italic">No plan generated yet for this milestone.</p>
                  {/if}
                </div>
              {:else}
                <p class="text-xs text-gray-500 dark:text-gray-400 italic">
                  This milestone hasn't started yet. Complete earlier milestones first.
                </p>
              {/if}
            </div>
          </details>
        {/each}
      </div>

      <div class="mt-3 pt-2 border-t border-violet-200 dark:border-violet-800 flex items-center {desire.goalProgress?.lastCheckinAt ? 'justify-between' : 'justify-end'}">
        {#if desire.goalProgress?.lastCheckinAt}
          <span class="text-xs text-gray-500 dark:text-gray-400">
            Last check-in: {formatTimestamp(desire.goalProgress.lastCheckinAt)}
          </span>
        {/if}
        <button
          type="button"
          class="text-xs px-2 py-1 bg-violet-100 hover:bg-violet-200 dark:bg-violet-800 dark:hover:bg-violet-700 text-violet-700 dark:text-violet-200 rounded transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          on:click|stopPropagation={onRequestCheckin}
          disabled={isBusy}
        >
          {isProcessingThis ? '⏳' : '🔄'} Request Check-in
        </button>
      </div>
    </div>
  </details>
{/if}
