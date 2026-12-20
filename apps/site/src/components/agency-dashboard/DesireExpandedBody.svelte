<script lang="ts">
  import { slide } from 'svelte/transition';
  import type { Desire, DesirePlan, DesireScratchpadEntry } from '@metahuman/core/agency/types';
  import DesireJourneyLogPanel from './DesireJourneyLogPanel.svelte';
  import DesireMilestonesPanel from './DesireMilestonesPanel.svelte';
  import DesirePlanAndReviewsPanel from './DesirePlanAndReviewsPanel.svelte';
  import DesireStageActionsBar from './DesireStageActionsBar.svelte';
  import {
    formatTimestamp,
    getNatureColor,
    getNatureExplanation,
    getNatureIcon,
    getNatureLabel,
  } from './presentation-helpers';
  import type { AgentOperation } from './types';

  export let desire: Desire;
  export let answersForDesire: Record<string, string> = {};
  export let processingId: string | null = null;
  export let agentProcessingId: string | null = null;
  export let agentOperation: AgentOperation | null = null;
  export let currentLoadingMessage = '';
  export let revisingId: string | null = null;
  export let expandedPlan = false;
  export let showHistory = false;
  export let critiqueValue = '';
  export let executionLoading = false;
  export let executionError = '';
  export let executions: any[] = [];
  export let isScratchpadOpen = false;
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

  export let onSetQuestionAnswer: (questionId: string, answer: string) => void;
  export let onAnswerQuestions: () => void;
  export let onRetryExecutions: () => void;
  export let onRequestCheckin: () => void;
  export let onTogglePlanDetail: () => void;
  export let onTogglePlanHistory: () => void;
  export let onCritiqueInput: (value: string) => void;
  export let onRevise: () => void;
  export let onToggleScratchpad: () => void;
  export let onRetryPlanVersions: () => void;
  export let onSelectPlanVersion: (version: number) => void;
  export let onShowCurrentPlan: () => void;
  export let onLoadScratchpadOffset: (offset: number) => void;
  export let onToggleEntryExpand: (idx: number) => void;
  export let onToggleScratchpadFile: (file: string) => void;
  export let onRetryScratchpadFile: (file: string) => void;
  export let onAdvanceStage: (newStatus: string) => void;
  export let onGeneratePlan: () => void;
  export let onApprove: () => void;
  export let onExecute: () => void;
  export let onReset: () => void;
  export let onOutcomeReview: () => void;
  export let onReject: () => void;
  export let onArchive: () => void;
  export let onPause: () => void;
  export let onRevive: () => void;
  export let onDelete: () => void;

  $: isBusy = processingId !== null || agentProcessingId !== null;
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y-no-static-element-interactions -->
<div class="mt-3 pt-3 border-t border-gray-200 dark:border-gray-700 cursor-default" transition:slide={{ duration: 200 }} on:click|stopPropagation>
  <p class="text-sm text-gray-600 dark:text-gray-400 mb-2">{desire.description}</p>

  {#if desire.reason}
    <p class="text-xs text-gray-500 dark:text-gray-500 mb-2 italic">"{desire.reason}"</p>
  {/if}

  {#if desire.status === 'questioning' && desire.clarifyingQuestions?.questions.length}
    <!-- svelte-ignore a11y_click_events_have_key_events -->
    <!-- svelte-ignore a11y-no-static-element-interactions -->
    <div class="p-4 mb-3 rounded-lg border border-amber-400 bg-amber-50 dark:bg-amber-950/30" on:click|stopPropagation>
      <h5 class="text-sm font-semibold text-amber-800 dark:text-amber-200">Questions needed before planning</h5>
      <p class="text-xs text-amber-700 dark:text-amber-300 mt-1 mb-3">Your answers are saved with this desire and planning resumes automatically.</p>
      <div class="flex flex-col gap-3">
        {#each desire.clarifyingQuestions.questions as question}
          <label class="text-sm flex flex-col gap-1">
            <span class="font-medium">{question.text}{question.required ? ' *' : ''}</span>
            {#if question.type === 'yes_no'}
              <select
                class="select-field"
                value={answersForDesire[question.id] || ''}
                on:change={(event) => onSetQuestionAnswer(question.id, event.currentTarget.value)}
              >
                <option value="">Select an answer</option>
                <option value="Yes">Yes</option>
                <option value="No">No</option>
              </select>
            {:else if question.type === 'choice' && question.options?.length}
              <select
                class="select-field"
                value={answersForDesire[question.id] || ''}
                on:change={(event) => onSetQuestionAnswer(question.id, event.currentTarget.value)}
              >
                <option value="">Select an answer</option>
                {#each question.options as option}
                  <option value={option}>{option}</option>
                {/each}
              </select>
            {:else}
              <textarea
                class="input-field resize-y"
                rows="2"
                value={answersForDesire[question.id] || ''}
                on:input={(event) => onSetQuestionAnswer(question.id, event.currentTarget.value)}
              ></textarea>
            {/if}
          </label>
        {/each}
      </div>
      <div class="flex justify-end mt-3">
        <button
          class="btn-primary btn-sm"
          disabled={isBusy}
          on:click={onAnswerQuestions}
        >
          {processingId === desire.id ? 'Submitting…' : 'Submit answers and continue'}
        </button>
      </div>
    </div>
  {/if}

  <div class="flex items-center gap-2 p-2 bg-gray-50 dark:bg-gray-800/50 rounded-md mb-3 flex-wrap">
    <span class="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-white text-xs font-semibold flex-shrink-0" style="background: {getNatureColor(desire.metrics)};">
      {getNatureIcon(desire.metrics)} Inferred pattern: {getNatureLabel(desire.metrics)}
    </span>
    <span class="text-xs text-gray-600 dark:text-gray-400 flex-1">{getNatureExplanation(desire.metrics)}</span>
  </div>

  <details class="mb-3">
    <summary class="cursor-pointer p-2 bg-gray-100 dark:bg-gray-800 rounded-md text-sm font-medium flex justify-between list-none [&::-webkit-details-marker]:hidden">
      <span>📊 Detailed Metrics</span>
      <span class="text-xs text-gray-500 dark:text-gray-400">
        {desire.metrics?.reinforcementCount ?? 0} reinforcements •
        {desire.metrics?.executionAttemptCount ?? 0} attempts
      </span>
    </summary>
    <div class="grid grid-cols-4 gap-2 p-2 bg-gray-50 dark:bg-gray-800/50 rounded-b-md">
      <div class="flex flex-col items-center text-center p-1 text-xs">
        <span class="text-xl mb-1">🔁</span>
        <span class="text-lg font-bold">{desire.metrics?.cycleCount ?? 0}</span>
        <span class="text-[0.6rem] uppercase text-gray-500 dark:text-gray-400">Cycles</span>
      </div>
      <div class="flex flex-col items-center text-center p-1 text-xs">
        <span class="text-xl mb-1">✅</span>
        <span class="text-lg font-bold">{desire.metrics?.completionCount ?? 0}</span>
        <span class="text-[0.6rem] uppercase text-gray-500 dark:text-gray-400">Completions</span>
      </div>
      <div class="flex flex-col items-center text-center p-1 text-xs">
        <span class="text-xl mb-1">⚡</span>
        <span class="text-lg font-bold">{desire.metrics?.executionAttemptCount ?? 0}</span>
        <span class="text-[0.6rem] uppercase text-gray-500 dark:text-gray-400">Attempts</span>
      </div>
      <div class="flex flex-col items-center text-center p-1 text-xs">
        <span class="text-xl mb-1">📋</span>
        <span class="text-lg font-bold">{desire.metrics?.planVersionCount ?? 0}</span>
        <span class="text-[0.6rem] uppercase text-gray-500 dark:text-gray-400">Plan Versions</span>
      </div>
    </div>
    {#if desire.metrics && (desire.metrics.userInputCount > 0 || desire.metrics.userApprovalCount > 0)}
      <div class="flex gap-4 p-2 text-xs text-gray-500 dark:text-gray-400 border-t border-dashed border-gray-200 dark:border-gray-700 mt-2">
        <span>👤 {desire.metrics.userInputCount} inputs</span>
        <span>👍 {desire.metrics.userApprovalCount} approvals</span>
        {#if desire.metrics.userRejectionCount > 0}
          <span>👎 {desire.metrics.userRejectionCount} rejections</span>
        {/if}
      </div>
    {/if}
  </details>

  <DesireMilestonesPanel
    {desire}
    {executionLoading}
    {executionError}
    {executions}
    {isBusy}
    isProcessingThis={processingId === desire.id}
    {onRetryExecutions}
    {onRequestCheckin}
  />

  <div class="flex gap-4 text-xs text-gray-500 dark:text-gray-400 mb-2">
    <span>Created: {formatTimestamp(desire.createdAt)}</span>
    <span>Updated: {formatTimestamp(desire.updatedAt)}</span>
  </div>

  <DesirePlanAndReviewsPanel
    {desire}
    {expandedPlan}
    {showHistory}
    {critiqueValue}
    {revisingId}
    {processingId}
    {onTogglePlanDetail}
    {onTogglePlanHistory}
    {onCritiqueInput}
    {onRevise}
  />

  <DesireJourneyLogPanel
    {desire}
    isOpen={isScratchpadOpen}
    {planVersions}
    {planListError}
    {planError}
    {planLoading}
    {selectedPlanVersion}
    {viewingPlan}
    {scratchpadError}
    {scratchpadLoading}
    {scratchpadEntries}
    {scratchpadFiles}
    {scratchpadTotal}
    {scratchpadOffset}
    {scratchpadLimit}
    {expandedEntryIndex}
    {selectedFileName}
    {selectedFileContent}
    {fileViewLoading}
    {fileError}
    {onToggleScratchpad}
    {onRetryPlanVersions}
    {onSelectPlanVersion}
    {onShowCurrentPlan}
    {onLoadScratchpadOffset}
    {onToggleEntryExpand}
    {onToggleScratchpadFile}
    {onRetryScratchpadFile}
  />

  <DesireStageActionsBar
    {desire}
    {processingId}
    {agentProcessingId}
    {agentOperation}
    {currentLoadingMessage}
    {onAdvanceStage}
    {onGeneratePlan}
    {onApprove}
    {onExecute}
    {onReset}
    {onOutcomeReview}
    {onReject}
    {onArchive}
    {onPause}
    {onRevive}
    {onDelete}
  />
</div>
