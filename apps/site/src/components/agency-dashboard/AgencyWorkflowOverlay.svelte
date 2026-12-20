<script lang="ts">
  export let visible = false;
  export let currentLoadingMessage = '';
  export let streamingPhase = '';
  export let streamingSteps = 0;
  export let streamingOutput = '';
  export let onClose: () => void;
</script>

{#if visible}
  <div class="fixed inset-0 bg-black/75 flex items-center justify-center z-[9999] backdrop-blur-sm">
    <div
      class="border-2 border-violet-500 rounded-2xl p-8 text-center shadow-[0_0_40px_rgba(139,92,246,0.4)] animate-pulse"
      class:max-w-3xl={streamingOutput}
      class:w-[90%]={streamingOutput}
      class:max-h-[80vh]={streamingOutput}
      class:overflow-y-auto={streamingOutput}
      style="background: linear-gradient(135deg, #1e1e2e 0%, #2d1b4e 50%, #1e1e2e 100%);"
    >
      <div class="text-6xl animate-bounce drop-shadow-[0_0_10px_rgba(139,92,246,0.8)]">🧠</div>
      <div class="mt-4 text-xl text-purple-200 italic tracking-wide">{currentLoadingMessage}</div>

      {#if streamingPhase}
        <div class="mt-4 p-3 bg-violet-600/20 rounded-lg text-left">
          <div class="text-base text-violet-300 font-medium">{streamingPhase}</div>
          {#if streamingSteps > 0}
            <div class="text-sm text-gray-400 mt-1 font-mono">Steps: {streamingSteps}</div>
          {/if}
        </div>
      {/if}

      {#if streamingOutput}
        <div class="mt-4 text-left bg-black/30 rounded-lg overflow-hidden">
          <div class="flex justify-between items-center px-3 py-2 bg-violet-600/30 text-xs text-violet-200 font-medium">
            <span>📋 Progress Log</span>
            <span class="font-mono text-gray-400">{streamingOutput.split('\n').length} steps</span>
          </div>
          <pre class="p-3 font-mono text-xs leading-relaxed text-purple-200 whitespace-pre-wrap break-words max-h-72 overflow-y-auto">{streamingOutput}</pre>
        </div>
      {/if}

      <div class="mt-6 w-48 h-1.5 bg-gray-700 rounded-full overflow-hidden mx-auto">
        <div
          class="h-full w-[30%] rounded-full animate-[loading-progress_1.5s_ease-in-out_infinite]"
          style="background: linear-gradient(90deg, #8b5cf6, #a78bfa, #8b5cf6);"
        ></div>
      </div>

      <button
        class="mt-4 px-6 py-2 bg-white/15 border border-white/30 rounded-md text-white/90 text-sm cursor-pointer transition-all hover:bg-white/25 hover:border-white/50 hover:text-white"
        on:click={onClose}
        title="Close overlay"
      >
        ✕ Close
      </button>
    </div>
  </div>
{/if}

<style>
  @keyframes loading-progress {
    0% {
      transform: translateX(-100%);
    }

    100% {
      transform: translateX(400%);
    }
  }
</style>
