<script lang="ts">
  import type { AutonomyModeDefinition } from '../../lib/client/active-operator-modes';
  import type { BufferView } from '../../lib/client/buffer-feed';
  import type { ComposeTarget } from './buffer-stream-controller';

  export let selectedViews: Set<BufferView>;
  export let isOwner = false;
  export let isGuestSession = false;
  export let activeOperatorMode: AutonomyModeDefinition;
  export let activeOperatorLoading = false;
  export let composeTarget: ComposeTarget | null = 'conversation';
  export let hasDisplayMessages = false;
  export let bufferStreamDisconnected = false;
  export let bufferStreamError = '';

  export let onToggleView: (view: BufferView) => void;
  export let onCycleActiveOperatorMode: () => void;
  export let onClearChat: () => void;
  export let onReconnectBufferStreams: () => void;
</script>

<!-- Header with all controls -->
<div class="mode-toggle-container sm:gap-3">
  <!-- Mode Toggle Buttons (VS Code-style multi-select) -->
  <div class="mode-toggle">
    <button
      class="mode-btn {selectedViews.has('conversation') ? 'active' : ''}"
      on:click={() => onToggleView('conversation')}
      aria-pressed={selectedViews.has('conversation')}
      aria-label="Toggle conversation view"
      title="Toggle Conversation buffer (can combine with other views)"
    >
      <span class="mode-icon" aria-hidden="true">💬</span>
      <span class="mode-label">Conversation</span>
    </button>
    <button
      class="mode-btn {selectedViews.has('inner') ? 'active' : ''}"
      on:click={() => onToggleView('inner')}
      aria-pressed={selectedViews.has('inner')}
      aria-label="Toggle inner dialogue view"
      title="Toggle Inner Dialogue buffer (can combine with other views)"
    >
      <span class="mode-icon" aria-hidden="true">💭</span>
      <span class="mode-label">Inner Dialogue</span>
    </button>
    <button
      class="mode-btn {selectedViews.has('system') ? 'active' : ''}"
      on:click={() => onToggleView('system')}
      aria-pressed={selectedViews.has('system')}
      aria-label="Toggle system view"
      title="Toggle merged System and Robot Buffer feed"
    >
      <span class="mode-icon" aria-hidden="true">💻</span>
      <span class="mode-label">System</span>
    </button>
    {#if isOwner}
      <button
        class="mode-btn {selectedViews.has('terminal') ? 'active' : ''}"
        on:click={() => onToggleView('terminal')}
        aria-pressed={selectedViews.has('terminal')}
        aria-label="Toggle terminal view"
        title="Toggle Terminal buffer (can combine with other views)"
      >
        <span class="mode-icon" aria-hidden="true">⌨️</span>
        <span class="mode-label">Terminal</span>
      </button>
    {/if}
  </div>

  <!-- Active Operator Toggle (owner only) -->
  {#if isOwner}
    <button
      class="active-operator-toggle {activeOperatorMode.buttonClass}"
      class:loading={activeOperatorLoading}
      title={`${activeOperatorMode.label}: ${activeOperatorMode.description} Click to advance mode.`}
      aria-label={`Active Operator ${activeOperatorMode.label}. ${activeOperatorMode.description}`}
      on:click={onCycleActiveOperatorMode}
      disabled={activeOperatorLoading}
    >
      <span class="active-operator-icon">⚡</span>
      <span class="active-operator-badge">{activeOperatorMode.badge}</span>
    </button>
  {/if}

  <slot name="quick-audio" />

  {#if composeTarget && hasDisplayMessages && !isGuestSession}
    <button class="clear-btn" on:click={onClearChat} title="Clear chat history">
      <span class="clear-icon" aria-hidden="true">🗑️</span>
      <span class="clear-text">Clear</span>
    </button>
  {/if}
</div>

{#if bufferStreamDisconnected}
  <div class="buffer-disconnected-banner" role="alert">
    <span>{bufferStreamError || 'Live buffer stream disconnected.'}</span>
    <button type="button" class="reconnect-btn" on:click={onReconnectBufferStreams}>
      Reconnect
    </button>
  </div>
{/if}

<style>
  .mode-toggle-container {
    @apply flex flex-wrap items-center justify-between gap-3 p-4 border-b border-black/10 flex-shrink-0;
  }

  :global(.dark) .mode-toggle-container {
    @apply border-white/10;
  }

  .mode-toggle {
    @apply flex flex-wrap items-center gap-2 p-1 bg-black/5 rounded-lg;
  }

  :global(.dark) .mode-toggle {
    @apply bg-white/5;
  }

  .mode-btn {
    @apply inline-flex items-center gap-2 px-3 py-2 border-0 bg-transparent rounded-md text-sm font-medium
           text-gray-500 cursor-pointer transition-all;
  }

  :global(.dark) .mode-btn {
    @apply text-gray-400;
  }

  .mode-btn:hover {
    @apply bg-black/5;
  }

  :global(.dark) .mode-btn:hover {
    @apply bg-white/5;
  }

  .mode-btn.active {
    @apply bg-white text-gray-900 shadow-sm;
  }

  :global(.dark) .mode-btn.active {
    @apply bg-gray-900 text-gray-100;
  }

  .mode-label {
    @apply text-sm font-semibold px-3 py-1.5 rounded-full bg-white/55 transition-all;
  }

  :global(.dark) .mode-label {
    @apply bg-gray-900/55;
  }

  .mode-icon {
    @apply text-base leading-none;
  }

  .active-operator-toggle {
    @apply inline-flex items-center gap-1 px-2 py-1.5 border border-black/15 bg-white text-gray-900 rounded-md
           cursor-pointer transition-all;
  }

  :global(.dark) .active-operator-toggle {
    @apply border-white/20 bg-gray-900 text-gray-100;
  }

  .active-operator-toggle:hover {
    @apply bg-gray-50;
  }

  :global(.dark) .active-operator-toggle:hover {
    @apply bg-gray-800;
  }

  .active-operator-toggle.semi {
    @apply bg-amber-500 text-white border-amber-500;
  }

  :global(.dark) .active-operator-toggle.semi {
    @apply bg-amber-400 text-gray-900 border-amber-400;
  }

  .active-operator-toggle.full {
    @apply bg-violet-700 text-white border-violet-700;
    box-shadow: 0 0 0 2px rgb(124 58 237 / 0.2);
  }

  :global(.dark) .active-operator-toggle.full {
    @apply bg-violet-500 text-white border-violet-400;
  }

  .active-operator-toggle.loading {
    @apply opacity-60 cursor-wait;
  }

  .active-operator-icon {
    @apply text-base;
  }

  .active-operator-badge {
    @apply text-xs bg-black/15 text-current rounded px-1 font-bold;
  }

  :global(.dark) .active-operator-badge {
    @apply bg-white/20;
  }

  .clear-btn .clear-icon {
    display: none;
  }

  .clear-btn .clear-text {
    display: inline;
  }

  @media (max-width: 640px) {
    .mode-toggle-container {
      flex-wrap: nowrap;
      gap: 0.5rem;
      padding: 0.75rem 0.5rem;
      overflow-x: auto;
      scrollbar-width: none;
    }

    .mode-toggle-container::-webkit-scrollbar {
      display: none;
    }

    .mode-toggle {
      flex: 0 0 auto;
      gap: 0.35rem;
    }

    .mode-btn {
      flex: 0 0 auto;
      padding: 0.45rem 0.5rem;
      font-size: 1rem;
      min-width: unset;
    }

    .mode-label {
      display: none;
    }

    .mode-icon {
      font-size: 1.1rem;
    }

    .clear-btn {
      padding: 0.35rem 0.5rem;
      min-width: unset;
      font-size: 1.1rem;
    }

    .clear-btn .clear-text {
      display: none;
    }

    .clear-btn .clear-icon {
      display: inline;
    }
  }

  .buffer-disconnected-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.75rem;
    padding: 0.5rem 1rem;
    border-bottom: 1px solid rgba(239, 68, 68, 0.35);
    background: rgba(239, 68, 68, 0.1);
    color: #fca5a5;
    font-size: 0.8125rem;
    flex-shrink: 0;
  }

  .reconnect-btn {
    padding: 0.25rem 0.65rem;
    border: 1px solid rgba(252, 165, 165, 0.5);
    border-radius: 0.375rem;
    background: transparent;
    color: inherit;
    font-size: 0.75rem;
    font-weight: 600;
    cursor: pointer;
  }

  .reconnect-btn:hover {
    background: rgba(239, 68, 68, 0.2);
  }
</style>
