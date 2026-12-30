<script lang="ts">
  import { createEventDispatcher } from 'svelte';
  import type { ChatMessage } from '../../../lib/client/composables/useMessages';
  import { formatTimestamp, isCompanionInnerThought, sanitizeCssColor } from '../message-discriminator';
  import { personaNameStore, userDisplayNameStore } from '../../../stores/navigation';
  import { canWriteMemory } from '../../../stores/security-policy';

  // Props
  export let message: ChatMessage;
  export let index: number;
  export let isSelected: boolean = false;
  export let roleLabel: string = '';
  export let roleIcon: string = '';
  export let accentColor: string = '';
  export let showActions: boolean = true;
  export let showSpeakButton: boolean = true;

  const dispatch = createEventDispatcher();
  $: safeAccentColor = sanitizeCssColor(accentColor);

  $: isUserAuthored = message.role === 'user' || (message.role === 'thought' && !isCompanionInnerThought(message));

  // Compute display name based on role
  // IMPORTANT: If roleLabel is explicitly provided (e.g., by ReflectionCard, CuriosityCard),
  // use it instead of the default persona/user name. This allows specialized cards
  // to override the header display.
  $: displayName = (() => {
    // If a custom roleLabel is provided, always use it
    if (roleLabel) return roleLabel;
    // Otherwise fall back to role-based defaults
    if (isUserAuthored) return $userDisplayNameStore;
    if (message.role === 'assistant' || message.role === 'thought') {
      const facet = message.meta?.facet;
      return facet ? `${$personaNameStore} (${facet})` : $personaNameStore;
    }
    // For other roles, derive from role
    return message.role;
  })();

  function handleClick() {
    dispatch('messageClick', { message, index });
  }

  function handleDelete(e: MouseEvent) {
    e.stopPropagation();
    if (message.relPath) {
      dispatch('deleteMessage', { relPath: message.relPath });
    }
  }

  function handleValidate(e: MouseEvent, status: 'correct' | 'incorrect') {
    e.stopPropagation();
    if (message.relPath) {
      dispatch('validateMessage', { relPath: message.relPath, status });
    }
  }

  function handleSpeak(e: MouseEvent) {
    e.stopPropagation();
    dispatch('speakMessage', { content: message.content });
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) {
      e.preventDefault();
      handleClick();
    }
  }
</script>

<div class="card-wrapper" class:align-right={isUserAuthored}>
  <!-- Header outside card -->
  <div class="card-outer-header" class:align-right={isUserAuthored}>
    <span class="text-[0.8125rem] font-semibold text-gray-900 dark:text-gray-100 flex items-center gap-1" style={safeAccentColor ? `color: ${safeAccentColor}` : ''}>
      {#if roleIcon}<span class="text-sm">{roleIcon}</span>{/if}
      {displayName}
    </span>
    <span class="text-xs text-gray-500 dark:text-gray-400">{formatTimestamp(message.timestamp)}</span>
    {#if showActions && $canWriteMemory && message.relPath}
      <span class="header-actions">
        <button class="action-btn delete" title="Delete" on:click={handleDelete}>−</button>
        <button class="action-btn validate" title="Mark correct" on:click={(e) => handleValidate(e, 'correct')}>+</button>
      </span>
    {/if}
  </div>

  <!-- Card body -->
  <div
    class="card-base card-{message.role}"
    class:card-selected={isSelected}
    class:card-accented={!!safeAccentColor}
    style={safeAccentColor ? `--card-accent: ${safeAccentColor}` : ''}
    on:click={handleClick}
    on:keydown={handleKeydown}
    role="button"
    tabindex="0"
  >
    <div class="text-[0.9375rem] leading-relaxed">
      <slot name="content">
        <p class="m-0 whitespace-pre-wrap break-words">{message.content}</p>
      </slot>
    </div>

    <slot name="footer" />

    {#if showSpeakButton}
      <button
        class="speak-btn"
        title="Listen to message"
        on:click={handleSpeak}
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
          <path d="M12 1a3 3 0 00-3 3v8a3 3 0 006 0V4a3 3 0 00-3-3zM19 10v2a7 7 0 01-14 0v-2M12 19v4M8 23h8"/>
        </svg>
      </button>
    {/if}
  </div>
</div>

<style>
  /* Card wrapper for alignment */
  .card-wrapper {
    @apply flex flex-col items-start w-full max-w-[85%];
  }
  .card-wrapper.align-right {
    @apply items-end ml-auto;
  }

  /* External header above card */
  .card-outer-header {
    @apply flex items-center gap-2 px-1 mb-1;
  }
  .card-outer-header.align-right {
    @apply flex-row-reverse;
  }

  /* Header actions (show on hover) */
  .header-actions {
    @apply flex gap-1 opacity-0 transition-opacity;
  }
  .card-wrapper:hover .header-actions,
  .card-wrapper:focus-within .header-actions {
    @apply opacity-100;
  }

  /* Card base with CSS variables for theming */
  .card-base {
    @apply w-full relative py-3 px-4 rounded-xl border cursor-pointer transition-all;
    --card-bg: var(--bg-secondary);
    --card-border: var(--border-color);
    --card-accent: var(--accent-color);
    border-color: var(--card-border);
    background: var(--card-bg);
    color: var(--text-primary);
  }
  .card-base:hover { border-color: var(--card-accent); }
  .card-base:focus { @apply outline-none; border-color: var(--card-accent); box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.3); }
  .card-selected { border-color: var(--card-accent); box-shadow: 0 0 0 1px var(--card-accent); }

  /* Role-specific backgrounds */
  .card-user { --card-bg: rgba(59, 130, 246, 0.1); --card-border: rgba(59, 130, 246, 0.2); --card-accent: #3b82f6; }
  .card-thought { --card-bg: rgba(139, 92, 246, 0.1); --card-border: rgba(139, 92, 246, 0.25); --card-accent: #8b5cf6; }
  .card-robot { --card-bg: rgba(20, 184, 166, 0.1); --card-border: rgba(20, 184, 166, 0.25); --card-accent: #14b8a6; }
  .card-reflection { --card-bg: rgba(139, 92, 246, 0.1); --card-border: rgba(139, 92, 246, 0.2); --card-accent: #8b5cf6; }
  .card-dream { --card-bg: rgba(99, 102, 241, 0.1); --card-border: rgba(99, 102, 241, 0.2); --card-accent: #6366f1; }
  .card-system { --card-bg: rgba(107, 114, 128, 0.1); --card-border: rgba(107, 114, 128, 0.2); --card-accent: #6b7280; }

  /* Accented card (persona color) */
  .card-accented {
    border-color: color-mix(in srgb, var(--card-accent) 50%, transparent);
    background: color-mix(in srgb, var(--card-accent) 8%, var(--card-bg));
  }

  /* Action buttons */
  .action-btn {
    @apply w-5 h-5 border-0 rounded bg-transparent cursor-pointer text-base font-bold flex items-center justify-center transition-all;
    color: var(--text-muted);
  }
  .action-btn:hover { @apply bg-black/5 dark:bg-white/10; }
  .action-btn.delete:hover { @apply text-red-500; }
  .action-btn.validate:hover { @apply text-green-500; }

  /* Speak button */
  .speak-btn {
    @apply absolute bottom-2 right-2 w-6 h-6 border-0 rounded bg-transparent cursor-pointer opacity-0 transition-opacity flex items-center justify-center;
    color: var(--text-muted);
  }
  .card-base:hover .speak-btn,
  .card-base:focus-within .speak-btn { @apply opacity-100; }
  .speak-btn:hover { @apply bg-black/5 dark:bg-white/10; color: var(--text-primary); }
</style>
