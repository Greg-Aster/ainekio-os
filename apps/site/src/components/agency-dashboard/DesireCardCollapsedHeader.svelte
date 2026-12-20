<script lang="ts">
  import type { Desire } from '@metahuman/core/agency/types';
  import {
    clampPercent,
    getGoalTypeColor,
    getGoalTypeIcon,
    getGoalTypeLabel,
    getNatureColor,
    getNatureIcon,
    getNatureTooltip,
    getRiskColor,
    getSourceIcon,
    getStatusColor,
  } from './presentation-helpers';

  export let desire: Desire;
  export let expanded = false;
  export let activationThreshold: number | null = null;
</script>

<div class="flex flex-col gap-1">
  <div class="flex items-center gap-2">
    <span class="text-xl">{getSourceIcon(desire.source)}</span>
    <h4 class="font-semibold text-sm flex-1 min-w-[120px] truncate">{desire.title}</h4>
    <span
      class="inline-flex items-center justify-center w-5 h-5 rounded-full text-white text-xs flex-shrink-0"
      style="background: {getNatureColor(desire.metrics)};"
      title={getNatureTooltip(desire.metrics)}
    >
      {getNatureIcon(desire.metrics)}
    </span>
    <span class="inline-block px-2 py-0.5 rounded-full text-xs font-medium {getStatusColor(desire.status)}">{desire.status}</span>
    <span class="inline-block px-2 py-0.5 rounded-full text-xs font-medium {getRiskColor(desire.risk)}">{desire.risk}</span>
    {#if desire.goalType && desire.goalType !== 'one_time'}
      <span
        class="inline-block px-2 py-0.5 rounded-full text-xs font-medium {getGoalTypeColor(desire.goalType)}"
        title={desire.goalType === 'long_running' ? `${desire.goalProgress?.progressPercent || 0}% complete` : 'Recurring goal'}
      >
        {getGoalTypeIcon(desire.goalType)} {getGoalTypeLabel(desire.goalType)}
      </span>
    {/if}
    <span class="text-xs text-gray-400 ml-auto flex-shrink-0">{expanded ? '▼' : '▶'}</span>
  </div>

  <div class="flex items-center gap-2 text-xs text-gray-500 dark:text-gray-400 pl-7">
    <div class="flex items-center gap-1">
      <div class="w-10 h-1 bg-gray-200 dark:bg-gray-700 rounded-full overflow-hidden">
        <div
          class="h-full rounded-full transition-all duration-300"
          style="width: {clampPercent((desire.strength || 0) * 100)}%; background: {activationThreshold === null ? '#94a3b8' : (desire.strength || 0) >= activationThreshold ? '#22c55e' : '#f59e0b'};"
        ></div>
      </div>
      <span class="font-semibold text-xs min-w-[35px]">
        {#if desire.metrics?.netReinforcement !== undefined && desire.metrics.netReinforcement > 0}
          <span class="text-green-500 font-bold">↑</span>
        {:else if desire.metrics?.netReinforcement !== undefined && desire.metrics.netReinforcement < 0}
          <span class="text-red-500 font-bold">↓</span>
        {:else}
          <span class="text-gray-500 font-bold">→</span>
        {/if}
        {((desire.strength || 0) * 100).toFixed(0)}%
      </span>
    </div>
    <span class="text-gray-300 dark:text-gray-600">•</span>
    <span>{desire.metrics?.cycleCount ?? 0} cycles</span>
    <span class="text-gray-300 dark:text-gray-600">•</span>
    <span>{desire.metrics?.completionCount ?? 0} done</span>
    <span class="text-gray-300 dark:text-gray-600">•</span>
    <span>v{desire.plan?.version ?? 1}</span>
    {#if desire.scratchpad?.entryCount}
      <span class="text-gray-300 dark:text-gray-600">•</span>
      <span class="text-violet-500 dark:text-violet-400">{desire.scratchpad.entryCount} events</span>
    {/if}
  </div>

  {#if desire.goalType === 'long_running' && desire.milestones && desire.milestones.length > 0}
    <div class="flex items-center gap-2 text-xs text-gray-500 dark:text-gray-400 pl-7 mt-1">
      <span class="text-violet-500 dark:text-violet-400 font-medium">
        📍 {desire.milestones[desire.goalProgress?.currentMilestone || 0]?.title || 'Starting'}
      </span>
      <span class="text-gray-300 dark:text-gray-600">•</span>
      <div class="flex items-center gap-1 flex-1 max-w-[200px]">
        <div class="flex-1 h-1.5 bg-gray-200 dark:bg-gray-700 rounded-full overflow-hidden">
          <div
            class="h-full bg-violet-500 rounded-full transition-all duration-500"
            style="width: {clampPercent(desire.goalProgress?.progressPercent)}%;"
          ></div>
        </div>
        <span class="font-semibold text-violet-500 min-w-[40px] text-right">
          {desire.goalProgress?.progressPercent || 0}%
        </span>
      </div>
      <span class="text-gray-400 dark:text-gray-500">
        ({desire.goalProgress?.completedMilestones || 0}/{desire.goalProgress?.totalMilestones || 0} milestones)
      </span>
    </div>
  {/if}
</div>
