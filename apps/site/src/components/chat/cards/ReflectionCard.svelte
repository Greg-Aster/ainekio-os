<script lang="ts">
  import BaseMessageCard from './BaseMessageCard.svelte';
  import { getGoalLabelConfig, isCompanionInnerThought } from '../message-discriminator';
  import { personaNameStore } from '../../../stores/navigation';
  import type { ChatMessage } from '../../../lib/client/composables/useMessages';

  export let message: ChatMessage;
  export let index: number;
  export let isSelected: boolean = false;

  $: isAgencyMessage = message.meta?.type !== 'operator_proposal' && (
    message.meta?.dialogueSource === 'agency-system' || (message.role === 'assistant' && message.meta?.isAgencyMessage)
  );

  $: personaLabel = ($personaNameStore || '').trim() || 'Companion';

  $: sourceLabel = message.meta?.type === 'operator_proposal'
    ? { label: 'Operator Policy', icon: '🧭' }
    : isAgencyMessage
      ? getGoalLabelConfig(message.meta?.type)
      : (isCompanionInnerThought(message) || message.meta?.dialogueSource === 'environment-mode')
        ? { label: `${personaLabel} · inner thought`, icon: '💭' }
        : getSourceLabel(message.meta?.dialogueSource, personaLabel);

  function getSourceLabel(source?: string, companionName: string = 'Companion'): { label: string; icon: string } {
    switch (source) {
      case 'dreamer':
        return { label: 'Dream Thought', icon: '🌙' };
      case 'reflector':
        return { label: 'Reflection', icon: '🪞' };
      case 'curiosity':
      case 'inner-curiosity':
        return { label: 'Curious Thought', icon: '❓' };
      case 'environment-mode':
      case 'train-of-thought':
        return { label: `${companionName} · inner thought`, icon: '💭' };
      case 'big-brother':
        return { label: 'Big Brother', icon: '👁️' };
      case 'desire-executor':
        return { label: 'Execution Report', icon: '⚡' };
      case 'agency-executor':
        return { label: 'Agency Execution', icon: '🎯' };
      case 'robot-autonomy-controller':
        return { label: 'Autonomy', icon: '🤖' };
      case 'boredom-observer':
        return { label: 'Boredom Observer', icon: '👀' };
      case 'boredom-reflection':
        return { label: 'Boredom Reflection', icon: '💭' };
      default:
        return { label: 'Idle Thought', icon: '💭' };
    }
  }
</script>

<BaseMessageCard
  {message}
  {index}
  {isSelected}
  roleLabel={sourceLabel.label}
  roleIcon={sourceLabel.icon}
  accentColor={message.meta?.displayColor || (isAgencyMessage ? '#f59e0b' : '#8b5cf6')}
  on:messageClick
  on:deleteMessage
  on:validateMessage
  on:speakMessage
>
  <svelte:fragment slot="content">
    <p class="reflection-text">{message.content}</p>
  </svelte:fragment>
</BaseMessageCard>

<style>
  .reflection-text {
    margin: 0;
    white-space: pre-wrap;
    word-wrap: break-word;
    line-height: 1.6;
  }
</style>
