<script lang="ts">
  import type { Desire } from '@metahuman/core/agency/types';
  import { formatTimestamp, getRiskColor } from './presentation-helpers';

  export let desire: Desire;
  export let expandedPlan = false;
  export let showHistory = false;
  export let critiqueValue = '';
  export let revisingId: string | null = null;
  export let processingId: string | null = null;
  export let onTogglePlanDetail: () => void;
  export let onTogglePlanHistory: () => void;
  export let onCritiqueInput: (value: string) => void;
  export let onRevise: () => void;
</script>

{#if desire.status === 'approved' && !desire.plan}
  <div class="p-3 bg-red-50 dark:bg-red-900/20 border-2 border-red-400 dark:border-red-600 rounded-md mb-2 text-sm text-red-700 dark:text-red-300">
    ⚠️ <strong>No plan generated.</strong> Click "Generate Plan" to create an execution plan for this desire.
  </div>
{/if}

{#if desire.plan}
  <button
    type="button"
    class="w-full text-left p-2 bg-gray-50 dark:bg-gray-800/50 rounded-md mb-2 cursor-pointer hover:bg-gray-100 dark:hover:bg-gray-700/50 transition-colors"
    on:click|stopPropagation={onTogglePlanDetail}
    aria-expanded={expandedPlan}
  >
    <div class="flex items-center gap-2 flex-wrap">
      <span class="text-xs font-semibold">
        📋 Plan v{desire.plan.version || 1}:
      </span>
      <span class="text-xs muted">
        {desire.plan.steps.length} steps, {desire.plan.estimatedRisk} risk
        {#if desire.planHistory && desire.planHistory.length > 0}
          <span class="italic text-violet-500">({desire.planHistory.length} previous)</span>
        {/if}
      </span>
      <span class="ml-auto text-xs text-gray-500">{expandedPlan ? '▼' : '▶'}</span>
    </div>
    {#if desire.plan.operatorGoal}
      <p class="text-xs muted mt-1 italic">Goal: {desire.plan.operatorGoal}</p>
    {/if}
  </button>

  {#if expandedPlan}
    <div class="bg-gray-50 dark:bg-gray-800/50 border border-gray-200 dark:border-gray-700 rounded-md p-4 mb-2">
      <h5 class="font-semibold text-sm mb-2 text-gray-700 dark:text-gray-200">Execution Steps</h5>
      <div class="flex flex-col gap-3">
        {#each desire.plan.steps as step, i}
          <div class="bg-white dark:bg-gray-900 border border-gray-200 dark:border-gray-700 rounded p-3">
            <div class="flex items-center gap-2 flex-wrap mb-1">
              <span class="inline-flex items-center justify-center w-6 h-6 bg-blue-600 text-white rounded-full text-xs font-semibold">{step.order || i + 1}</span>
              <span class="font-medium flex-1">{step.action}</span>
              <span class="inline-block px-1.5 py-0.5 rounded-full text-[0.625rem] font-medium {getRiskColor(step.risk)}">{step.risk}</span>
              {#if step.requiresApproval}
                <span class="inline-block px-1.5 py-0.5 rounded-full text-[0.625rem] font-medium bg-yellow-100 text-yellow-800 dark:bg-yellow-900 dark:text-yellow-200">needs approval</span>
              {/if}
            </div>
            {#if step.skill}
              <div class="flex gap-2 mt-1 pl-8">
                <span class="text-xs muted">Skill:</span>
                <code class="text-xs bg-gray-200 dark:bg-gray-700 px-1.5 py-0.5 rounded font-mono">{step.skill}</code>
              </div>
            {/if}
            {#if step.expectedOutcome}
              <div class="flex gap-2 mt-1 pl-8">
                <span class="text-xs muted">Expected:</span>
                <span class="text-xs">{step.expectedOutcome}</span>
              </div>
            {/if}
            {#if step.inputs && Object.keys(step.inputs).length > 0}
              <div class="flex gap-2 mt-1 pl-8">
                <span class="text-xs muted">Inputs:</span>
                <code class="text-xs bg-gray-200 dark:bg-gray-700 px-1.5 py-0.5 rounded font-mono">{JSON.stringify(step.inputs)}</code>
              </div>
            {/if}
          </div>
        {/each}
      </div>

      {#if desire.planHistory && desire.planHistory.length > 0}
        <button
          class="w-full mt-3 p-1.5 text-xs bg-transparent border border-gray-200 dark:border-gray-700 text-gray-500 dark:text-gray-400 rounded cursor-pointer hover:bg-gray-100 dark:hover:bg-gray-700/50"
          on:click|stopPropagation={onTogglePlanHistory}
        >
          {showHistory ? '▼ Hide' : '▶ Show'} Previous Versions ({desire.planHistory.length})
        </button>

        {#if showHistory}
          <div class="mt-2 p-2 bg-amber-50 dark:bg-amber-900/30 rounded">
            {#each desire.planHistory as oldPlan, idx}
              <div class="mb-3 pb-3 border-b border-amber-200 dark:border-amber-800 last:border-b-0 last:mb-0 last:pb-0">
                <h6 class="text-xs font-semibold text-amber-700 dark:text-amber-300">Version {oldPlan.version || idx + 1} ({formatTimestamp(oldPlan.createdAt)})</h6>
                {#if oldPlan.basedOnCritique}
                  <p class="text-xs italic text-amber-600 dark:text-amber-400 my-1">Critique: "{oldPlan.basedOnCritique}"</p>
                {/if}
                <ul class="list-none p-0 m-0 mt-1 text-xs text-amber-700 dark:text-amber-400">
                  {#each oldPlan.steps as step, i}
                    <li>{step.order || i + 1}. {step.action}</li>
                  {/each}
                </ul>
              </div>
            {/each}
          </div>
        {/if}
      {/if}

      {#if ['reviewing', 'approved', 'awaiting_approval', 'planning'].includes(desire.status)}
        <div class="mt-4 pt-4 border-t border-dashed border-gray-200 dark:border-gray-700">
          <h5 class="font-semibold text-sm mb-2 text-gray-700 dark:text-gray-200">✏️ Request Revision</h5>
          <p class="text-xs muted mb-2">
            Not happy with the plan? Provide feedback and request a revision.
          </p>
          <textarea
            class="input-field resize-y"
            placeholder="Enter your critique or suggestions for improving this plan..."
            value={critiqueValue}
            on:input={(event) => onCritiqueInput(event.currentTarget.value)}
            rows="3"
          ></textarea>
          <div class="mt-2 flex justify-end">
            <button
              class="px-3 py-1.5 text-xs font-medium rounded bg-violet-600 hover:bg-violet-700 text-white disabled:opacity-50 disabled:cursor-not-allowed"
              disabled={revisingId !== null || processingId !== null || !critiqueValue?.trim()}
              on:click|stopPropagation={onRevise}
            >
              {revisingId === desire.id ? 'Requesting...' : '🔄 Request Revision'}
            </button>
          </div>
        </div>
      {/if}
    </div>
  {/if}
{/if}

{#if desire.review}
  <div class="p-2 bg-gray-50 dark:bg-gray-800/50 rounded mb-2">
    <span class="text-xs font-semibold">Review:</span>
    <span class="text-xs muted">{desire.review.verdict} (alignment: {(desire.review.alignmentScore * 100).toFixed(0)}%)</span>
    {#if desire.review.reasoning}
      <p class="text-xs muted mt-1 italic">{desire.review.reasoning}</p>
    {/if}
    {#if desire.review.concerns && desire.review.concerns.length > 0}
      <div class="mt-2">
        <span class="text-xs font-semibold">Concerns:</span>
        <ul class="list-none p-0 m-0 mt-1">
          {#each desire.review.concerns as concern}
            <li class="text-xs muted">• {concern}</li>
          {/each}
        </ul>
      </div>
    {/if}
  </div>
{/if}

{#if desire.userCritique}
  <div class="p-2 bg-amber-50 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-700 rounded mb-2">
    <span class="text-xs font-semibold">⏳ Pending Revision:</span>
    <p class="text-xs muted">"{desire.userCritique}"</p>
    <span class="text-xs muted">Submitted: {formatTimestamp(desire.critiqueAt || null)}</span>
  </div>
{/if}

{#if desire.execution}
  <div
    class="p-3 rounded-md mb-2 border {(desire.execution.status === 'in_progress' || desire.execution.status === 'running') ? 'bg-green-50 dark:bg-green-900/20 border-green-500 animate-pulse' : 'bg-blue-50 dark:bg-blue-900/20 border-blue-400'}"
  >
    <div class="flex justify-between items-center mb-1">
      <span class="text-sm font-semibold">
        {#if desire.execution.status === 'in_progress' || desire.execution.status === 'running'}
          ⚡ Executing...
        {:else if desire.execution.status === 'completed'}
          ✅ Execution Complete
        {:else if desire.execution.status === 'failed'}
          ❌ Execution Failed
        {:else}
          📊 Execution: {desire.execution.status}
        {/if}
      </span>
      <span class="text-xs muted">
        Step {desire.execution.stepsCompleted || 0} / {desire.execution.stepsTotal || desire.plan?.steps.length || '?'}
      </span>
    </div>
    {#if desire.execution.error}
      <p class="text-xs text-red-600 dark:text-red-400 mt-1">{desire.execution.error}</p>
    {/if}
    <div class="text-xs muted mt-1">
      Started: {formatTimestamp(desire.execution.startedAt)}
      {#if desire.execution.completedAt}
        • Completed: {formatTimestamp(desire.execution.completedAt)}
      {/if}
    </div>
  </div>
{/if}

{#if desire.outcomeReview}
  <div
    class="p-3 rounded-md mb-2 border {desire.outcomeReview.successScore >= 0.7 ? 'bg-green-50 dark:bg-green-900/20 border-green-500' : desire.outcomeReview.successScore >= 0.4 ? 'bg-yellow-50 dark:bg-yellow-900/20 border-yellow-500' : 'bg-red-50 dark:bg-red-900/20 border-red-500'}"
  >
    <div class="flex justify-between items-center mb-2">
      <span class="text-sm font-semibold">
        📊 Outcome: {desire.outcomeReview.verdict}
      </span>
      <span class="text-xs font-semibold px-2 py-0.5 rounded-full bg-black/10 dark:bg-white/10">
        {(desire.outcomeReview.successScore * 100).toFixed(0)}% success
      </span>
    </div>
    <p class="text-xs mb-2 italic">{desire.outcomeReview.reasoning}</p>
    {#if desire.outcomeReview.executionSummary}
      <div class="mt-3 p-2 bg-blue-600/10 dark:bg-blue-400/10 rounded border-l-4 border-blue-600">
        <span class="text-xs font-semibold">📋 What was done:</span>
        <pre class="mt-1 text-xs whitespace-pre-wrap text-gray-600 dark:text-gray-400">{desire.outcomeReview.executionSummary}</pre>
      </div>
    {/if}
    {#if desire.outcomeReview.lessonsLearned && desire.outcomeReview.lessonsLearned.length > 0}
      <div class="mt-2">
        <span class="text-xs font-semibold">Lessons:</span>
        <ul class="list-none p-0 m-0 mt-1">
          {#each desire.outcomeReview.lessonsLearned as lesson}
            <li class="text-xs muted">• {lesson}</li>
          {/each}
        </ul>
      </div>
    {/if}
  </div>
{/if}
