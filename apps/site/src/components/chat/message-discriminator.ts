/**
 * Message Discriminator
 * Maps message metadata to appropriate card component
 */

import type { ChatMessage, ReasoningStage } from '../../lib/client/composables/useMessages';
import type { CardComponent, GoalLabelConfig } from './card-types';

export function isCompanionInnerThought(message: Pick<ChatMessage, 'role' | 'meta'>): boolean {
  if (message.role !== 'thought') return false;
  const { meta } = message;
  if (!meta) return false;
  if (meta.source === 'agent' || meta.type === 'inner_thought' || meta.type === 'inner_response') {
    return true;
  }
  if (
    meta.source === 'user'
    || meta.dialogueSource === 'user-thought'
    || meta.type === 'user_thought'
    || meta.unvoiced === true
  ) {
    return false;
  }
  return Boolean(
    (typeof meta.source === 'string' && meta.source.trim())
    || meta.dialogueSource === 'environment-mode'
    || meta.dialogueSource === 'train-of-thought',
  );
}

/**
 * Determines which card component to render for a given message.
 * Priority order matters - more specific matches come first.
 */
export function getCardComponent(message: ChatMessage): CardComponent {
  const { role, meta } = message;

  // Canonical System and Robot Buffer records always use the source-badged
  // system card, regardless of producer-specific metadata.
  if (meta?.bufferSource === 'system' || meta?.bufferSource === 'robot') {
    return 'SystemMessageCard';
  }

  // Retained operator policy history uses the existing read-only thought renderer.
  if (meta?.type === 'operator_proposal' && (role === 'reflection' || role === 'system')) {
    return 'ReflectionCard';
  }

  // Reasoning messages always use ReasoningCard
  if (role === 'reasoning') {
    return 'ReasoningCard';
  }

  if (role === 'thought') {
    return isCompanionInnerThought(message) ? 'ReflectionCard' : 'UserMessageCard';
  }

  if (role === 'robot') {
    return 'SystemMessageCard';
  }

  // Dream messages (including daydreams)
  if (role === 'dream' || role === 'daydream') {
    return 'DreamCard';
  }

  // Reflections retain their source labels in the existing read-only renderer.
  if (role === 'reflection') {
    return 'ReflectionCard';
  }

  // Assistant messages with special types
  if (role === 'assistant') {
    // Legacy Agency records retain their source labels without approval controls.
    if (meta?.dialogueSource === 'agency-system' || meta?.isAgencyMessage) {
      return 'ReflectionCard';
    }
    if (meta?.isCuriosityQuestion) {
      return 'CuriosityCard';
    }
    return 'AssistantMessageCard';
  }

  // User messages
  if (role === 'user') {
    return 'UserMessageCard';
  }

  // System messages - check dialogueSource for special handling
  if (role === 'system') {
    if (meta?.dialogueSource === 'agency-system') {
      return 'ReflectionCard';
    }
    return 'SystemMessageCard';
  }

  // Fallback
  return 'AssistantMessageCard';
}

const SAFE_HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
const SAFE_RGB_COMMA_RE = /^rgba?\(\s*\d{1,3}(?:\.\d+)?%?\s*,\s*\d{1,3}(?:\.\d+)?%?\s*,\s*\d{1,3}(?:\.\d+)?%?(?:\s*,\s*(?:\d+(?:\.\d+)?|\.\d+)%?)?\s*\)$/i;
const SAFE_RGB_SPACE_RE = /^rgba?\(\s*\d{1,3}(?:\.\d+)?%?\s+\d{1,3}(?:\.\d+)?%?\s+\d{1,3}(?:\.\d+)?%?(?:\s*\/\s*(?:\d+(?:\.\d+)?|\.\d+)%?)?\s*\)$/i;
const SAFE_HSL_COMMA_RE = /^hsla?\(\s*-?\d{1,3}(?:\.\d+)?(?:deg|rad|grad|turn)?\s*,\s*\d{1,3}(?:\.\d+)?%\s*,\s*\d{1,3}(?:\.\d+)?%(?:\s*,\s*(?:\d+(?:\.\d+)?|\.\d+)%?)?\s*\)$/i;
const SAFE_HSL_SPACE_RE = /^hsla?\(\s*-?\d{1,3}(?:\.\d+)?(?:deg|rad|grad|turn)?\s+\d{1,3}(?:\.\d+)?%\s+\d{1,3}(?:\.\d+)?%(?:\s*\/\s*(?:\d+(?:\.\d+)?|\.\d+)%?)?\s*\)$/i;
const SAFE_COLOR_KEYWORD_RE = /^[a-zA-Z]{3,20}$/;

/**
 * Sanitize untrusted CSS color metadata before interpolating into an inline style attribute.
 * Accepts only hex (#rgb/#rgba/#rrggbb/#rrggbbaa), numeric rgb()/rgba()/hsl()/hsla(),
 * or safe alphabetic CSS color keywords. Rejects declarations, URLs, quotes, and newlines.
 */
export function sanitizeCssColor(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 64) return '';
  if (/[;:{}"'\\\r\n]|url\s*\(/i.test(trimmed)) return '';
  if (
    SAFE_HEX_COLOR_RE.test(trimmed)
    || SAFE_RGB_COMMA_RE.test(trimmed)
    || SAFE_RGB_SPACE_RE.test(trimmed)
    || SAFE_HSL_COMMA_RE.test(trimmed)
    || SAFE_HSL_SPACE_RE.test(trimmed)
    || SAFE_COLOR_KEYWORD_RE.test(trimmed)
  ) {
    return trimmed;
  }
  return '';
}

/**
 * Get goal label configuration based on message type
 */
export function getGoalLabelConfig(type?: string): GoalLabelConfig {
  switch (type) {
    case 'approval_request':
      return { label: 'Goal (Awaiting Approval)', icon: '🎯' };
    case 'desire_plan_complete':
    case 'plan_generated':
      return { label: 'Goal Plan', icon: '🎯' };
    case 'desire_planning_start':
    case 'task_start':
      return { label: 'Planning Goal', icon: '🎯' };
    case 'desire_approved':
      return { label: 'Goal Approved', icon: '🎯' };
    case 'desire_executing':
      return { label: 'Goal Executing', icon: '🎯' };
    default:
      return { label: 'Agency', icon: '📋' };
  }
}

/** Format live stages and persisted reasoning metadata with the same labels. */
export function formatReasoningLabel(stage?: Pick<ReasoningStage, 'round' | 'stage'> | null): string {
  if (!stage) return '🤔 Reasoning';
  const stageName = String(stage.stage || 'plan')
    .replace(/_/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase());
  return `🤔 Round ${stage.round}: ${stageName}`;
}

/**
 * Format timestamp for display
 */
export function formatTimestamp(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * Parse think blocks from assistant messages
 */
export function parseThinkBlocks(content: string): { thinking: string; response: string } {
  const thinkMatch = content.match(/<think>([\s\S]*?)<\/think>/);
  if (thinkMatch) {
    const thinking = thinkMatch[1].trim();
    const response = content.replace(/<think>[\s\S]*?<\/think>/, '').trim();
    return { thinking, response };
  }
  return { thinking: '', response: content };
}
