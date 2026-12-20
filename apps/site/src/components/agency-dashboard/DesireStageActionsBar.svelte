<script lang="ts">
  import type { Desire } from '@metahuman/core/agency/types';
  import type { AgentOperation } from './types';

  export let desire: Desire;
  export let processingId: string | null = null;
  export let agentProcessingId: string | null = null;
  export let agentOperation: AgentOperation | null = null;
  export let currentLoadingMessage = '';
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
<div class="flex flex-wrap gap-2 mt-3 pt-3 border-t border-gray-200 dark:border-gray-700" on:click|stopPropagation>
  {#if desire.status === 'nascent'}
    <button
      class="btn-primary btn-xs"
      disabled={isBusy}
      on:click={() => onAdvanceStage('pending')}
    >
      → Pending
    </button>
  {/if}
  {#if desire.status === 'pending'}
    <button
      class="px-3 py-1.5 text-xs font-medium rounded text-white disabled:opacity-50 disabled:cursor-not-allowed"
      style="background: linear-gradient(135deg, #6d28d9, #8b5cf6);"
      disabled={isBusy}
      on:click={onGeneratePlan}
    >
      {#if agentProcessingId === desire.id && agentOperation === 'planning'}
        <span class="inline-block w-3 h-3 border-2 border-white/30 border-t-white rounded-full animate-spin mr-1"></span>
      {:else}
        🧠
      {/if}
      Generate Plan
    </button>
  {/if}
  {#if desire.status === 'planning'}
    <button
      class="px-3 py-1.5 text-xs font-medium rounded text-white disabled:opacity-50 disabled:cursor-not-allowed"
      style="background: linear-gradient(135deg, #6d28d9, #8b5cf6);"
      disabled={isBusy}
      on:click={onGeneratePlan}
    >
      {#if agentProcessingId === desire.id && agentOperation === 'planning'}
        <span class="inline-block w-3 h-3 border-2 border-white/30 border-t-white rounded-full animate-spin mr-1"></span>
      {:else}
        🧠
      {/if}
      {desire.plan ? 'Regenerate Plan' : 'Generate Plan'}
    </button>
  {/if}
  {#if desire.status === 'awaiting_approval'}
    <button
      class="btn-success btn-xs"
      disabled={isBusy}
      on:click={onApprove}
    >
      ✅ Approve Plan
    </button>
  {/if}
  {#if desire.status === 'approved'}
    {#if desire.plan}
      <button
        class="px-3 py-1.5 text-xs font-medium rounded text-white disabled:opacity-50 disabled:cursor-not-allowed"
        style="background: linear-gradient(135deg, #6d28d9, #8b5cf6);"
        disabled={isBusy}
        on:click={onExecute}
      >
        {#if agentProcessingId === desire.id && agentOperation === 'executing'}
          <span class="inline-block w-3 h-3 border-2 border-white/30 border-t-white rounded-full animate-spin mr-1"></span>
        {:else}
          🚀
        {/if}
        Execute
      </button>
    {:else}
      <button
        class="px-3 py-1.5 text-xs font-medium rounded text-white disabled:opacity-50 disabled:cursor-not-allowed bg-amber-500 hover:bg-amber-600"
        disabled={isBusy}
        on:click={onGeneratePlan}
        title="Generate an execution plan for this desire"
      >
        {#if agentProcessingId === desire.id && agentOperation === 'planning'}
          <span class="inline-block w-3 h-3 border-2 border-white/30 border-t-white rounded-full animate-spin mr-1"></span>
        {:else}
          🧠
        {/if}
        Generate Plan
      </button>
    {/if}
  {/if}

  {#if ['failed', 'needs_attention', 'awaiting_approval', 'reviewing', 'approved', 'questioning', 'awaiting_review'].includes(desire.status)}
    <button
      class="px-3 py-1.5 text-xs font-medium rounded text-white inline-flex items-center gap-1 disabled:opacity-50 disabled:cursor-not-allowed"
      style="background: linear-gradient(135deg, #f59e0b, #d97706);"
      disabled={isBusy}
      on:click={onReset}
      title="Reset this desire back to planning stage (clears questions for fresh start)"
    >
      🔄 Reset to Planning
    </button>
  {/if}

  {#if desire.status === 'awaiting_review'}
    <button
      class="px-3 py-1.5 text-xs font-medium rounded text-white disabled:opacity-50 disabled:cursor-not-allowed"
      style="background: linear-gradient(135deg, #6d28d9, #8b5cf6);"
      disabled={isBusy}
      on:click={onOutcomeReview}
      title="Run outcome review to verify completion"
    >
      {#if agentProcessingId === desire.id}
        <span class="inline-block w-3 h-3 border-2 border-white/30 border-t-white rounded-full animate-spin mr-1"></span>
        {currentLoadingMessage || 'Reviewing...'}
      {:else}
        🔍 Run Outcome Review
      {/if}
    </button>
  {/if}

  {#if ['nascent', 'pending', 'planning', 'reviewing', 'awaiting_approval', 'approved', 'needs_attention'].includes(desire.status)}
    <button
      class="btn-danger btn-xs"
      disabled={isBusy}
      on:click={onReject}
    >
      ❌ Reject
    </button>
  {/if}

  {#if ['nascent', 'pending', 'planning', 'reviewing', 'awaiting_approval', 'approved', 'needs_attention', 'paused', 'completed'].includes(desire.status)}
    <button
      class="px-3 py-1.5 text-xs font-medium rounded text-white inline-flex items-center gap-1 disabled:opacity-50 disabled:cursor-not-allowed"
      style="background: linear-gradient(135deg, #8b5cf6, #7c3aed);"
      disabled={isBusy}
      on:click={onArchive}
      title="Archive this desire (can be revived later)"
    >
      📦 Archive
    </button>
  {/if}

  {#if ['nascent', 'pending', 'planning', 'questioning', 'reviewing', 'awaiting_approval', 'approved', 'needs_attention'].includes(desire.status)}
    <button
      class="px-3 py-1.5 text-xs font-medium rounded bg-slate-600 hover:bg-slate-700 text-white disabled:opacity-50 disabled:cursor-not-allowed"
      disabled={isBusy}
      on:click={onPause}
      title="Pause autonomous processing without archiving history"
    >
      ⏸ Pause
    </button>
  {/if}

  {#if ['rejected', 'abandoned', 'archived', 'failed', 'paused'].includes(desire.status)}
    <button
      class="px-3 py-1.5 text-xs font-medium rounded text-white inline-flex items-center gap-1 disabled:opacity-50 disabled:cursor-not-allowed"
      style="background: linear-gradient(135deg, #10b981, #059669);"
      disabled={isBusy}
      on:click={onRevive}
      title="Revive this desire back to pending"
    >
      🔄 Revive
    </button>
  {/if}

  {#if ['nascent', 'pending', 'rejected', 'abandoned', 'archived', 'failed', 'completed', 'awaiting_review'].includes(desire.status)}
    <button
      class="px-3 py-1.5 text-xs font-medium rounded bg-gray-500 hover:bg-gray-600 text-white disabled:opacity-50 disabled:cursor-not-allowed"
      disabled={isBusy}
      on:click={onDelete}
    >
      🗑️ Delete
    </button>
  {/if}
</div>

<style>
  .btn-xs {
    @apply px-2 py-1 text-xs;
  }
</style>
