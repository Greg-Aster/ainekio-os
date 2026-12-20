<script lang="ts">
  import type { Desire, DesirePlan, DesireScratchpadEntry } from '@metahuman/core/agency/types';
  import DesireCardCollapsedHeader from './DesireCardCollapsedHeader.svelte';
  import DesireExpandedBody from './DesireExpandedBody.svelte';
  import { getNatureColor } from './presentation-helpers';
  import type { AgentOperation } from './types';

  export let desires: Desire[] = [];
  export let sortedDesires: Desire[] = [];
  export let dataError = '';
  export let statusFilter = 'open';
  export let statusFilterLabel: string | undefined = '';
  export let activationThreshold: number | null = null;
  export let expandedCardId: string | null = null;
  export let expandedPlanId: string | null = null;
  export let showHistoryFor: string | null = null;
  export let showScratchpadFor: string | null = null;
  export let critiqueText: Record<string, string> = {};
  export let questionAnswers: Record<string, Record<string, string>> = {};
  export let processingId: string | null = null;
  export let agentProcessingId: string | null = null;
  export let agentOperation: AgentOperation | null = null;
  export let currentLoadingMessage = '';
  export let revisingId: string | null = null;
  export let executionData: Record<string, any[]> = {};
  export let executionLoading: Record<string, boolean> = {};
  export let executionErrors: Record<string, string> = {};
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

  export let onToggleCardExpand: (id: string) => void;
  export let onSetQuestionAnswer: (desireId: string, questionId: string, answer: string) => void;
  export let onAnswerQuestions: (desire: Desire) => void;
  export let onRetryExecutions: (id: string) => void;
  export let onRequestCheckin: (id: string) => void;
  export let onTogglePlanDetail: (id: string) => void;
  export let onTogglePlanHistory: (id: string) => void;
  export let onCritiqueInput: (id: string, value: string) => void;
  export let onRevise: (id: string) => void;
  export let onToggleScratchpad: (id: string) => void;
  export let onRetryPlanVersions: (id: string) => void;
  export let onSelectPlanVersion: (id: string, version: number) => void;
  export let onShowCurrentPlan: (plan: DesirePlan | undefined) => void;
  export let onLoadScratchpadOffset: (id: string, offset: number) => void;
  export let onToggleEntryExpand: (idx: number) => void;
  export let onToggleScratchpadFile: (id: string, file: string) => void;
  export let onRetryScratchpadFile: (id: string, file: string) => void;
  export let onAdvanceStage: (id: string, newStatus: string) => void;
  export let onGeneratePlan: (id: string) => void;
  export let onApprove: (id: string) => void;
  export let onExecute: (id: string) => void;
  export let onReset: (id: string) => void;
  export let onOutcomeReview: (id: string) => void;
  export let onReject: (id: string) => void;
  export let onArchive: (id: string) => void;
  export let onPause: (id: string) => void;
  export let onRevive: (id: string) => void;
  export let onDelete: (id: string) => void;
</script>

<div class="flex flex-col gap-3 mt-4">
  {#if desires.length === 0 && dataError}
    <p class="text-red-600" role="alert">The desire list is unavailable. Use Refresh to retry.</p>
  {:else if desires.length === 0}
    <div class="text-center py-8">
      <p class="muted">No desires match the “{statusFilterLabel}” filter.</p>
      {#if statusFilter !== 'all'}
        <p class="text-sm muted mt-1">Select All to view desires across every lifecycle stage.</p>
      {/if}
    </div>
  {:else}
    {#each sortedDesires as desire (desire.id)}
      <!-- svelte-ignore a11y-no-static-element-interactions -->
      <div
        class="panel p-4 cursor-pointer transition-all hover:bg-gray-50 dark:hover:bg-gray-800/50"
        class:cursor-default={expandedCardId === desire.id}
        style="border-left: 4px solid {getNatureColor(desire.metrics)};"
        role="button"
        tabindex="0"
        aria-expanded={expandedCardId === desire.id}
        on:click={() => onToggleCardExpand(desire.id)}
        on:keydown={(e) => e.key === 'Enter' && onToggleCardExpand(desire.id)}
      >
        <DesireCardCollapsedHeader
          {desire}
          expanded={expandedCardId === desire.id}
          {activationThreshold}
        />

        {#if expandedCardId === desire.id}
          <DesireExpandedBody
            {desire}
            answersForDesire={questionAnswers[desire.id] || {}}
            {processingId}
            {agentProcessingId}
            {agentOperation}
            {currentLoadingMessage}
            {revisingId}
            expandedPlan={expandedPlanId === desire.id}
            showHistory={showHistoryFor === desire.id}
            critiqueValue={critiqueText[desire.id] || ''}
            executionLoading={Boolean(executionLoading[desire.id])}
            executionError={executionErrors[desire.id] || ''}
            executions={executionData[desire.id] || []}
            isScratchpadOpen={showScratchpadFor === desire.id}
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
            onSetQuestionAnswer={(qId, ans) => onSetQuestionAnswer(desire.id, qId, ans)}
            onAnswerQuestions={() => onAnswerQuestions(desire)}
            onRetryExecutions={() => onRetryExecutions(desire.id)}
            onRequestCheckin={() => onRequestCheckin(desire.id)}
            onTogglePlanDetail={() => onTogglePlanDetail(desire.id)}
            onTogglePlanHistory={() => onTogglePlanHistory(desire.id)}
            onCritiqueInput={(val) => onCritiqueInput(desire.id, val)}
            onRevise={() => onRevise(desire.id)}
            onToggleScratchpad={() => onToggleScratchpad(desire.id)}
            onRetryPlanVersions={() => onRetryPlanVersions(desire.id)}
            onSelectPlanVersion={(vNum) => onSelectPlanVersion(desire.id, vNum)}
            onShowCurrentPlan={() => onShowCurrentPlan(desire.plan)}
            onLoadScratchpadOffset={(offset) => onLoadScratchpadOffset(desire.id, offset)}
            {onToggleEntryExpand}
            onToggleScratchpadFile={(file) => onToggleScratchpadFile(desire.id, file)}
            onRetryScratchpadFile={(file) => onRetryScratchpadFile(desire.id, file)}
            onAdvanceStage={(next) => onAdvanceStage(desire.id, next)}
            onGeneratePlan={() => onGeneratePlan(desire.id)}
            onApprove={() => onApprove(desire.id)}
            onExecute={() => onExecute(desire.id)}
            onReset={() => onReset(desire.id)}
            onOutcomeReview={() => onOutcomeReview(desire.id)}
            onReject={() => onReject(desire.id)}
            onArchive={() => onArchive(desire.id)}
            onPause={() => onPause(desire.id)}
            onRevive={() => onRevive(desire.id)}
            onDelete={() => onDelete(desire.id)}
          />
        {/if}
      </div>
    {/each}
  {/if}
</div>
