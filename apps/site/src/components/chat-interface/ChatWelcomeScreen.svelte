<script lang="ts">
  import type { BufferView } from '../../lib/client/buffer-feed';
  import type { ComposeTarget } from './buffer-stream-controller';

  export let selectedViews: Set<BufferView>;
  export let composeTarget: ComposeTarget | null = 'conversation';
  export let onSelectSuggestion: (prompt: string) => void;
</script>

<div class="welcome-screen">
  <div class="welcome-icon">🧠 => 💻</div>
  <h2 class="welcome-title">Ainekio OS</h2>
  <p class="welcome-subtitle">
    {#if !composeTarget && selectedViews.has('system')}
      System and Robot buffer events will appear here
    {:else if selectedViews.has('conversation') && selectedViews.has('inner')}
      View combined conversation and inner dialogue
    {:else if selectedViews.has('conversation')}
      Start a conversation with your digital personality extension
    {:else}
      Explore your Ainekio OS's inner dialogue
    {/if}
  </p>
  {#if composeTarget}
    <div class="welcome-suggestions">
      <button
        class="suggestion"
        on:click={() => onSelectSuggestion('Tell me how you will take over the world?')}
      >
        Tell me how you will take over the world?
      </button>
      <button
        class="suggestion"
        on:click={() => onSelectSuggestion('Wimmy wham wham wozzle!?')}
      >
        Wimmy wham wham wozzle!?
      </button>
      <button
        class="suggestion"
        on:click={() => onSelectSuggestion('Tell me about yourself in the most technical way possible')}
      >
        Tell me about yourself in the most technical way possible.
      </button>
    </div>
  {/if}
</div>

<style>
  .welcome-screen {
    @apply flex flex-col items-center justify-center h-full p-8 text-center;
  }

  .welcome-icon {
    @apply text-6xl mb-4;
  }

  .welcome-title {
    @apply text-3xl font-bold text-gray-900 m-0 mb-2;
  }

  :global(.dark) .welcome-title {
    @apply text-gray-100;
  }

  .welcome-subtitle {
    @apply text-base text-gray-500 m-0 mb-8;
  }

  :global(.dark) .welcome-subtitle {
    @apply text-gray-400;
  }

  .welcome-suggestions {
    @apply flex flex-col gap-3 max-w-md w-full;
  }

  .suggestion {
    @apply p-4 border border-black/10 bg-white rounded-xl text-sm text-gray-900 cursor-pointer transition-all
           text-left;
  }

  :global(.dark) .suggestion {
    @apply border-white/10 bg-gray-900 text-gray-100;
  }

  .suggestion:hover {
    @apply border-violet-600 shadow-lg shadow-violet-600/15;
  }

  :global(.dark) .suggestion:hover {
    @apply border-violet-400 shadow-violet-400/15;
  }
</style>
