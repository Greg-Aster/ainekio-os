<script lang="ts">
  /**
   * MessageList.svelte
   * Orchestrates message card rendering using the card component system.
   * Each message type has its own self-contained card component.
   */
  import Thinking from '../Thinking.svelte';
  import {
    getMessageSelectionKey,
    type ChatMessage,
    type ReasoningStage,
  } from '../../lib/client/composables/useMessages';
  import { getCardComponent, formatReasoningLabel } from './message-discriminator';
  import { cardComponents } from './cards/index';

  // Props
  export let messages: ChatMessage[] = [];
  export let selectedMessageKey: string | null = null;
  export let reasoningStages: ReasoningStage[] = [];
  export let showThinkingIndicator: boolean = false;
  export let thinkingSteps: string = '';
  export let thinkingStatusLabel: string = '';

  // Compute stable selection keys and deduplicated render keys for Svelte #each.
  $: keyedMessages = (() => {
    const counts = new Map<string, number>();
    return messages.map((msg, index) => {
      const selectionKey = getMessageSelectionKey(msg) ?? `idx:${index}`;
      const seen = counts.get(selectionKey) ?? 0;
      counts.set(selectionKey, seen + 1);
      const renderKey = seen === 0 ? selectionKey : `${selectionKey}#${seen}`;
      return { msg, index, selectionKey, renderKey };
    });
  })();
</script>

<div class="messages-list">
  {#each keyedMessages as { msg, index, selectionKey, renderKey } (renderKey)}
    {@const cardType = getCardComponent(msg)}
    <svelte:component
      this={cardComponents[cardType]}
      message={msg}
      {index}
      isSelected={selectedMessageKey !== null && selectedMessageKey === selectionKey}
      on:messageClick
      on:deleteMessage
      on:validateMessage
      on:speakMessage
    />
  {/each}

  {#if reasoningStages.length > 0}
    {#each reasoningStages as stage, index (stage.timestamp + '-' + index)}
      <Thinking
        steps={stage.content}
        label={formatReasoningLabel(stage)}
        initiallyOpen={true}
      />
    {/each}
  {/if}

  {#if showThinkingIndicator}
    <Thinking
      steps={thinkingSteps}
      label={thinkingStatusLabel}
      initiallyOpen={true}
    />
  {/if}
</div>

<style>
  .messages-list {
    width: 100%;
    display: flex;
    flex-direction: column;
    gap: 0.75rem;
    padding: 1rem;
  }
</style>
