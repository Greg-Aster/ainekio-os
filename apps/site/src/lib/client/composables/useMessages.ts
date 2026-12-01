/**
 * Message Handling Composable
 * Manages chat messages, history, and server interactions
 */

import { writable, get } from 'svelte/store';
import type { ResponseEntryReference } from '@metahuman/core/cognitive-graph-contract';
import { apiFetch } from '../api-config';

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
  const selectedMessageIndex = writable<number | null>(null);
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

    messages.update(msgs => [...msgs, newMessage]);
  }

  /**
   * Clear server conversation buffer
   */
  async function clearServerBuffer(): Promise<boolean> {
    const mode = getMode();
    try {
      const response = await apiFetch(`/api/conversation-buffer?mode=${mode}`, {
        method: 'DELETE',
      });

      const data = await response.json().catch(() => null);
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
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.success) {
        throw new Error(data.error || 'Failed to delete');
      }

      // Remove from local messages and clear selection if it referenced the deleted message
      messages.update(msgs => msgs.filter(m => m.relPath !== relPath));
      if (get(selectedMessage)?.relPath === relPath) {
        clearSelection();
      }
      return true;
    } catch (e) {
      console.error('[useMessages] Failed to delete message:', e);
      return false;
    }
  }

  /**
   * Clear all messages
   */
  function clearMessages(): void {
    messages.set([]);
    selectedMessage.set(null);
    selectedMessageIndex.set(null);
  }

  /**
   * Set selected message for reply-to functionality
   */
  function selectMessage(message: ChatMessage | null, index: number | null): void {
    selectedMessage.set(message);
    selectedMessageIndex.set(index);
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
    selectedMessageIndex.set(null);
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
    selectedMessageIndex,
    conversationSessionId,

    // Methods
    pushMessage,
    clearServerBuffer,
    deleteMessage,
    clearMessages,
    selectMessage,
    getReplyToMetadata,
    clearSelection,
    generateSessionId,
  };
}

/**
 * Activity Tracking Composable
 * Handles user activity signaling for boredom service
 */
export function useActivityTracking() {
  let activityTimeout: number | null = null;

  /**
   * Signal user activity with debouncing
   */
  function signalActivity(): void {
    // Clear existing timeout
    if (activityTimeout) {
      clearTimeout(activityTimeout);
    }

    // Set a new timeout - signal activity after 3 seconds of no further input
    activityTimeout = window.setTimeout(() => {
      apiFetch('/api/activity-ping', { method: 'POST' })
        .then(response => {
          if (!response.ok) {
            console.error('[activity] Failed to signal activity');
          }
        })
        .catch(error => console.error('[activity] Error signaling activity:', error));
    }, 3000); // 3000ms = 3 seconds debounce
  }

  /**
   * Clear activity timeout
   */
  function clearActivity(): void {
    if (activityTimeout) {
      clearTimeout(activityTimeout);
      activityTimeout = null;
    }
  }

  return {
    signalActivity,
    clearActivity,
  };
}
