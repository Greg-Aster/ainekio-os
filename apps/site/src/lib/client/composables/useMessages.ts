/**
 * Message Handling Composable
 * Manages chat messages, history, and server interactions
 */

import { writable, get } from 'svelte/store';
import type { ResponseEntryReference } from '@metahuman/core/cognitive-graph-contract';
import { apiFetch, readJsonSafe } from '../api-config';
import { appendBufferMessage, removeBufferMessages } from '../buffer-feed';
import { policyStore } from '../../../stores/security-policy';
import { currentUserStore } from '../../../stores/navigation';

// Types
export type MessageRole = 'user' | 'assistant' | 'system' | 'robot' | 'thought' | 'reflection' | 'dream' | 'daydream' | 'reasoning';

export interface ChatMessage {
  role: MessageRole;
  content: string;
  timestamp: number;
  relPath?: string;
  taskId?: string;
  responseEntry?: ResponseEntryReference;
  meta?: Record<string, any> | null;
}

export interface ReasoningStage {
  round: number;
  stage: string;
  content: string;
  timestamp: number;
}

/**
 * Compute a stable identity key for selecting/highlighting a chat message
 * independent of its volatile index in a projected/filtered array.
 */
export function getMessageSelectionKey(message: ChatMessage | null | undefined): string | null {
  if (!message) return null;
  if (message.responseEntry?.mode && message.responseEntry?.id) {
    return `entry:${message.responseEntry.mode}:${message.responseEntry.id}`;
  }
  const source = message.meta?.bufferSource || (message.meta?.liveConversation ? 'conversation' : undefined);
  if (source && message.meta?.idempotencyKey) {
    return `entry:${source}:${message.meta.idempotencyKey}`;
  }
  if (message.relPath) {
    return `path:${message.relPath}`;
  }
  if (message.meta?.responseBufferId) {
    return `buffer:${message.meta.responseBufferId}`;
  }
  if (message.taskId) {
    return `task:${message.taskId}:${message.role}`;
  }
  return `msg:${source ?? ''}:${message.role}:${message.timestamp}:${message.content}`;
}

interface UseMessagesOptions {
  /**
   * Get the selected buffer destination for history clearing
   */
  getMode: () => 'conversation' | 'inner' | 'terminal';

  /** Browser-only status notices are not durable System Buffer entries. */
  onTransientSystemMessage?: (message: string) => void;
}

/**
 * Message Handling Composable
 * Provides reactive state and methods for message management
 */
export function useMessages(options: UseMessagesOptions) {
  const { getMode, onTransientSystemMessage } = options;

  // State
  const messages = writable<ChatMessage[]>([]);
  const selectedMessage = writable<ChatMessage | null>(null);
  const selectedMessageKey = writable<string | null>(null);
  const conversationSessionId = writable<string>('');

  /**
   * Push a new message to the conversation
   */
  function pushMessage(
    role: MessageRole,
    content: string,
    relPath?: string,
    meta: Record<string, any> | null = null
  ): void {
    const trimmed = (content || '').trim();
    if (!trimmed) return;

    if (role === 'system' && onTransientSystemMessage) {
      onTransientSystemMessage(trimmed);
      return;
    }

    // NOTE: Duplicate detection removed to expose upstream issues
    // If you see duplicates, debug the source rather than hiding them here

    const newMessage: ChatMessage = {
      role,
      content: trimmed,
      timestamp: Date.now(),
      relPath,
      meta,
    };

    messages.update(msgs => appendBufferMessage(msgs, newMessage));
  }

  /**
   * Clear server conversation buffer
   */
  async function clearServerBuffer(targetMode?: 'conversation' | 'inner' | 'terminal'): Promise<boolean> {
    const mode = targetMode ?? getMode();
    try {
      const response = await apiFetch(`/api/conversation-buffer?mode=${mode}`, {
        method: 'DELETE',
      });

      const data = await readJsonSafe<{ cleared?: boolean; error?: string }>(response);
      if (!response.ok || data?.cleared !== true) {
        console.error('[useMessages] Failed to clear server buffer', data?.error || response.status);
        return false;
      }

      console.log(`[useMessages] Cleared server buffer (mode: ${mode})`);
      return true;
    } catch (error) {
      console.error('[useMessages] Error clearing server buffer:', error);
      return false;
    }
  }

  /**
   * Delete a message by its relPath
   */
  async function deleteMessage(relPath: string): Promise<boolean> {
    try {
      const res = await apiFetch('/api/memories/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ relPath }),
      });
      const data = await readJsonSafe<{ success?: boolean; error?: string }>(res);
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || 'Failed to delete');
      }

      const currentSelectedKey = get(selectedMessageKey);
      let deletedSelected = get(selectedMessage)?.relPath === relPath;
      messages.update(msgs => removeBufferMessages(msgs, m => {
        const match = m.relPath === relPath;
        if (match && currentSelectedKey && getMessageSelectionKey(m) === currentSelectedKey) {
          deletedSelected = true;
        }
        return match;
      }));
      if (deletedSelected) {
        clearSelection();
      }
      return true;
    } catch (e) {
      console.error('[useMessages] Failed to delete message:', e);
      return false;
    }
  }

  /**
   * Set selected message for reply-to functionality using its stable identity key
   */
  function selectMessage(message: ChatMessage | null): void {
    selectedMessage.set(message);
    selectedMessageKey.set(getMessageSelectionKey(message));
  }

  /**
   * Get reply-to metadata from selected message
   * Supports curiosity questions, desire/goal messages, and card responses
   */
  function getReplyToMetadata(): {
    questionId: string | null;
    content: string | null;
    desireId: string | null;
    desireTitle: string | null;
    cardType: string | null;
    dialogueSource: string | null;
    isAgencyMessage: boolean;
    isCuriosityQuestion: boolean;
    responseBufferId: string | null;
    meta: Record<string, any> | null;
  } {
    const selected = get(selectedMessage);
    const meta = selected?.meta || null;
    // Check both questionId and curiosityQuestionId for backwards compatibility
    // curiosity-question-saver.node.ts saves as meta.questionId with isCuriosityQuestion: true
    const isCuriosity = !!(meta?.isCuriosityQuestion);
    const questionId = meta?.questionId || meta?.curiosityQuestionId || null;
    return {
      questionId: isCuriosity ? questionId : null,
      content: selected?.content || null,
      desireId: meta?.desireId || null,
      desireTitle: meta?.desireTitle || null,
      cardType: meta?.type || null,
      dialogueSource: meta?.dialogueSource || null,
      isAgencyMessage: !!(meta?.dialogueSource === 'agency-system' || meta?.isAgencyMessage),
      isCuriosityQuestion: isCuriosity,
      responseBufferId: meta?.responseBufferId || null,
      meta,
    };
  }

  /**
   * Clear selected message
   */
  function clearSelection(): void {
    selectedMessage.set(null);
    selectedMessageKey.set(null);
  }

  /**
   * Generate a new conversation session ID
   */
  function generateSessionId(): string {
    const sessionId = `${Date.now()}-${Math.random().toString(36).substring(7)}`;
    conversationSessionId.set(sessionId);
    return sessionId;
  }

  return {
    // Stores
    messages,
    selectedMessage,
    selectedMessageKey,
    conversationSessionId,

    // Methods
    pushMessage,
    clearServerBuffer,
    deleteMessage,
    selectMessage,
    getReplyToMetadata,
    clearSelection,
    generateSessionId,
  };
}

interface UseActivityTrackingOptions {
  /** Optional predicate to gate activity pings (defaults to authenticated non-guest sessions). */
  shouldPing?: () => boolean;
}

/**
 * Activity Tracking Composable
 * Handles user activity signaling for sleep/idle tracking
 */
export function useActivityTracking(options: UseActivityTrackingOptions = {}) {
  const { shouldPing } = options;
  let activityTimeout: ReturnType<typeof setTimeout> | null = null;
  let activeController: AbortController | null = null;

  function canPing(): boolean {
    if (shouldPing) return shouldPing();
    const role = get(policyStore)?.role ?? get(currentUserStore)?.role;
    return Boolean(role && role !== 'guest' && role !== 'anonymous');
  }

  /**
   * Signal user activity with debouncing
   */
  function signalActivity(): void {
    if (!canPing()) return;

    // Clear existing timeout
    if (activityTimeout !== null) {
      clearTimeout(activityTimeout);
      activityTimeout = null;
    }

    // Set a new timeout - signal activity after 3 seconds of no further input
    activityTimeout = setTimeout(() => {
      activityTimeout = null;
      if (!canPing()) return;
      activeController?.abort();
      const controller = new AbortController();
      activeController = controller;
      apiFetch('/api/activity-ping', { method: 'POST', signal: controller.signal })
        .then(response => {
          if (!controller.signal.aborted && !response.ok) {
            console.error('[activity] Failed to signal activity');
          }
        })
        .catch(error => {
          if (!controller.signal.aborted) {
            console.error('[activity] Error signaling activity:', error);
          }
        })
        .finally(() => {
          if (activeController === controller) {
            activeController = null;
          }
        });
    }, 3000); // 3000ms = 3 seconds debounce
  }

  /**
   * Clear activity timeout and abort any in-flight ping
   */
  function clearActivity(): void {
    if (activityTimeout !== null) {
      clearTimeout(activityTimeout);
      activityTimeout = null;
    }
    activeController?.abort();
    activeController = null;
  }

  return {
    signalActivity,
    clearActivity,
  };
}
