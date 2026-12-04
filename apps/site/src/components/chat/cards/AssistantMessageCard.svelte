<script lang="ts">
  import BaseMessageCard from './BaseMessageCard.svelte';
  import CameraObservationViewer, { type CameraObservationItem } from './CameraObservationViewer.svelte';
  import Thinking from '../../Thinking.svelte';
  import type { ChatMessage } from '../../../lib/client/composables/useMessages';
  import { parseThinkBlocks } from '../message-discriminator';

  export let message: ChatMessage;
  export let index: number;
  export let isSelected: boolean = false;

  // Parse thinking blocks from content
  $: parsed = parseThinkBlocks(message.content);
  $: hasThinking = parsed.thinking.length > 0;
  $: cameraObservations = (Array.isArray(message.meta?.cameraObservations)
    ? message.meta.cameraObservations
    : []) as CameraObservationItem[];
</script>

<BaseMessageCard
  {message}
  {index}
  {isSelected}
  roleLabel={message.meta?.source === 'big-brother' ? 'Big Brother' : message.meta?.source === 'system-code-review' ? 'System Code Review' : ''}
  roleIcon=""
  accentColor={message.meta?.displayColor}
  on:messageClick
  on:deleteMessage
  on:validateMessage
  on:speakMessage
>
  <svelte:fragment slot="content">
    {#if hasThinking}
      <div class="thinking-section">
        <Thinking steps={parsed.thinking} label="💭 Thinking" initiallyOpen={false} />
      </div>
    {/if}
    <p class="card-text">{parsed.response}</p>
    {#if cameraObservations.length > 0}
      <CameraObservationViewer observations={cameraObservations} />
    {/if}
  </svelte:fragment>
</BaseMessageCard>

<style>
  .card-text {
    margin: 0;
    white-space: pre-wrap;
    word-wrap: break-word;
  }

  .thinking-section {
    margin-bottom: 0.75rem;
  }
</style>
