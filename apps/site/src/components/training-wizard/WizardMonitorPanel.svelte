<script lang="ts">
  import { isProgressLine, type TrainingEventLog } from './types';

  export let trainingPid: number | null;
  export let trainingComplete: boolean;
  export let trainingFailed: boolean;
  export let failureReason: string;
  export let settingsMessage: string;
  export let cancelling: boolean;
  export let launching: boolean;
  export let consoleLogs: string[];
  export let trainingLogs: TrainingEventLog[];
  export let consoleScrollContainer: HTMLDivElement | null = null;
  export let eventsScrollContainer: HTMLDivElement | null = null;
  export let cancelTraining: () => void | Promise<void>;
  export let retryTraining: () => void | Promise<void>;
  export let restartWizardSetup: () => void;
  export let openHistory: () => void;
</script>

{#if settingsMessage}<p role="status" class="mb-4">{settingsMessage}</p>{/if}
<div class="flex items-center justify-between p-4 bg-gray-900 rounded-lg mb-6">
  {#if trainingPid}
    <div class="flex items-center gap-3 px-4 py-2 rounded-md font-semibold bg-emerald-600/10 text-emerald-500 border border-emerald-600/30">
      <div class="w-4 h-4 border-2 border-emerald-600/20 border-t-emerald-500 rounded-full animate-spin"></div>
      <span>Training in Progress (PID: {trainingPid})</span>
    </div>
    <button class="btn-danger btn-sm" on:click={cancelTraining} disabled={cancelling}>
      {cancelling ? 'Cancelling...' : '🛑 Cancel Training'}
    </button>
  {:else if !trainingComplete}
    <p role="status">Terminal result not yet verified.</p>
  {:else if trainingFailed}
    <div class="flex items-center gap-3 px-4 py-2 rounded-md font-semibold bg-red-500/10 text-red-500 border border-red-500/30">
      <span>❌ Training Failed</span>
    </div>
    <div class="flex gap-3 flex-wrap">
      <button class="btn-sm px-4 py-2 rounded-md font-semibold cursor-pointer transition-all bg-gradient-to-br from-yellow-500 to-orange-500 text-white hover:from-yellow-600 hover:to-orange-600" on:click={retryTraining} disabled={launching || Boolean(trainingPid)}>
        {launching ? 'Starting...' : '🔄 Retry Training'}
      </button>
      <button class="btn-secondary btn-sm" on:click={restartWizardSetup}>
        ⚙️ Change Settings
      </button>
    </div>
  {:else}
    <div class="flex items-center gap-3 px-4 py-2 rounded-md font-semibold bg-green-500/10 text-green-500 border border-green-500/30">
      <span>✅ Training Complete!</span>
    </div>
    <div class="flex gap-3 flex-wrap items-center">
      <button class="btn-secondary btn-sm" on:click={openHistory}>Review candidate in Training History</button>
      <button class="btn-ghost btn-sm border border-gray-700" on:click={restartWizardSetup}>
        🔄 New Training
      </button>
    </div>
  {/if}
</div>

{#if trainingComplete && trainingFailed}
  <div class="bg-red-500/5 border border-red-500/20 rounded-lg p-4 mb-6">
    <p class="text-gray-400 text-sm m-0 leading-relaxed">{failureReason}</p>
  </div>
{/if}

<div class="flex flex-col gap-6">
  <!-- Console Output -->
  <div class="panel overflow-hidden">
    <h4 class="px-4 py-3 bg-gray-950 border-b border-gray-700 m-0 text-sm font-semibold text-gray-100">🖥️ Console Output</h4>
    <div class="h-[300px] overflow-y-auto p-4 font-mono text-sm bg-black" bind:this={consoleScrollContainer}>
      {#if consoleLogs.length === 0}
        <div class="text-gray-500 text-center py-8 italic">
          {trainingPid ? 'Waiting for training process to start...' : 'No console output yet.'}
        </div>
      {:else}
        {#each consoleLogs as line}
          <div class="text-green-400 mb-1 break-words {isProgressLine(line) ? 'text-cyan-400 font-semibold bg-cyan-500/10 px-2 py-1 -ml-2 border-l-[3px] border-cyan-400' : ''}">{line}</div>
        {/each}
      {/if}
    </div>
  </div>

  <!-- Audit Events -->
  <div class="panel overflow-hidden">
    <h4 class="px-4 py-3 bg-gray-950 border-b border-gray-700 m-0 text-sm font-semibold text-gray-100">📋 Training Events</h4>
    <div class="h-[300px] overflow-y-auto p-4 font-mono text-sm bg-gray-950" bind:this={eventsScrollContainer}>
      {#if trainingLogs.length === 0}
        <div class="text-gray-500 text-center py-8 italic">
          {trainingPid ? 'Waiting for training events...' : 'No training events yet.'}
        </div>
      {:else}
        {#each trainingLogs as log}
          <div class="flex gap-3 mb-2 text-gray-500">
            <span class="text-gray-600 shrink-0">{new Date(log.timestamp).toLocaleTimeString()}</span>
            <span class="text-emerald-500 font-semibold capitalize">{(log.event || 'unknown').replace('full_cycle_', '').replace(/_/g, ' ')}</span>
            {#if log.details}
              <span class="text-gray-500 text-xs">{JSON.stringify(log.details)}</span>
            {/if}
          </div>
        {/each}
      {/if}
    </div>
  </div>

  {#if trainingPid}
    <div class="p-4 bg-emerald-600/5 border border-emerald-600/20 rounded-lg">
      <p class="m-0 text-gray-500 text-sm">
        <strong>Note:</strong> Runtime depends on the selected model, data and hardware. Completion requires the saved worker result and confirmed provider cleanup.
        You can navigate away and check back later.
      </p>
    </div>
  {/if}
</div>

<style>
  @keyframes spin {
    to {
      transform: rotate(360deg);
    }
  }

  .animate-spin {
    animation: spin 1s linear infinite;
  }
</style>
