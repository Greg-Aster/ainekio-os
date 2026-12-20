<script lang="ts">
  import type { ChatMessage } from '../../lib/client/composables/useMessages';
  import InputArea from '../chat/InputArea.svelte';
  import type { ComposeOption, ComposeTarget } from './buffer-stream-controller';

  export let input = '';
  export let loading = false;
  export let composeTarget: ComposeTarget | null = 'conversation';
  export let showComposeSelector = false;
  export let availableComposeOptions: readonly ComposeOption[] = [];
  export let transientStatus = '';
  export let selectedMessage: ChatMessage | null = null;
  export let isRecording = false;
  export let isConversationMode = false;
  export let ttsIsPlaying = false;
  export let interimTranscript = '';
  export let onSelectComposeTarget: (target: ComposeTarget) => void;
</script>

<div class="input-container">
  {#if showComposeSelector}
    <div class="compose-target" aria-label="Compose target">
      <span class="compose-label">Send as</span>
      {#each availableComposeOptions as option}
        <button
          class:active={composeTarget === option.target}
          on:click={() => onSelectComposeTarget(option.target)}
          aria-pressed={composeTarget === option.target}
          title={option.title}
        >{option.label}</button>
      {/each}
    </div>
  {/if}
  {#if !composeTarget}<p class="read-only-notice">The selected view is read-only.</p>{/if}
  {#if transientStatus}
    <div class="transient-status" role="status">{transientStatus}</div>
  {/if}
  <InputArea
    bind:input
    {loading}
    {composeTarget}
    readOnly={!composeTarget}
    {selectedMessage}
    {isRecording}
    {isConversationMode}
    {ttsIsPlaying}
    {interimTranscript}
    on:send
    on:stop
    on:keypress
    on:micClick
    on:micLongPress
    on:micContextMenu
    on:ttsStop
    on:ttsStopAndListen
    on:clearSelection
  />
</div>

<style>
  .input-container {
    @apply p-4 border-t border-black/10 bg-white/80 backdrop-blur-xl flex-shrink-0;
    padding-bottom: calc(1rem + env(safe-area-inset-bottom, 0px));
  }

  :global(.dark) .input-container {
    @apply border-white/10 bg-gray-950/80;
  }

  .read-only-notice {
    padding: .5rem .75rem 0;
    color: var(--text-muted, #9ca3af);
    font-size: .8rem;
  }

  .compose-target {
    display: flex;
    align-items: center;
    gap: 0.4rem;
    padding: 0.45rem 0.75rem 0;
  }

  .compose-label {
    color: var(--text-muted, #9ca3af);
    font-size: 0.72rem;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.06em;
  }

  .compose-target button {
    border: 1px solid var(--border-color, #374151);
    border-radius: 999px;
    padding: 0.25rem 0.6rem;
    background: transparent;
    color: var(--text-muted, #9ca3af);
    font-size: 0.75rem;
    cursor: pointer;
  }

  .compose-target button.active {
    border-color: #8b5cf6;
    background: rgba(139, 92, 246, 0.14);
    color: #ede9fe;
  }

  .transient-status {
    margin: 0.45rem 0.75rem 0;
    padding: 0.5rem 0.7rem;
    border: 1px solid rgba(245, 158, 11, 0.3);
    border-radius: 0.5rem;
    background: rgba(245, 158, 11, 0.08);
    color: #fcd34d;
    font-size: 0.78rem;
    white-space: pre-wrap;
  }
</style>
