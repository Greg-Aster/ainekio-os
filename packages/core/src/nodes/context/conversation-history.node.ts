/**
 * Canonical Buffer History Node
 *
 * Retrieves recent entries from a selected persisted canonical buffer.
 * Supports unified consciousness mode - merges inner dialogue into context
 */

import { suppliedContextSource } from '../environment/context-routing.js';
import { defineNode, type NodeDefinition } from '../types.js';
import { loadChatSettingsForUser } from '../../chat-settings.js';
import { loadBufferForUser } from '../../conversation-buffer.js';

export function isMeaningfulInnerThought(msg: any): boolean {
  if (!msg || typeof msg.content !== 'string') return false;
  const text = msg.content.trim();
  if (!text || text.startsWith('[Observed]')) return false;
  const meta = msg.meta && typeof msg.meta === 'object' ? msg.meta : {};
  if (meta.dialogueSource === 'robot-autonomy-controller' || meta.dialogueSource === 'agency-system') return false;
  if (Array.isArray(meta.tags) && meta.tags.includes('autonomy-intention')) return false;
  return true;
}

export const ConversationHistoryNode: NodeDefinition = defineNode({
  id: 'conversation_history',
  name: 'Buffer History',
  category: 'context',
  inputs: [
    { name: 'selectedContext', type: 'object', optional: true, description: 'Attributed context already selected and read for the originating assessment.' },
    { name: 'includeInnerDialogue', type: 'boolean', optional: true, description: 'Input-specific selection of inner dialogue alongside conversation.' },
    { name: 'mode', type: 'string', optional: true, description: 'Canonical buffer mode: conversation, inner, or robot' },
  ],
  outputs: [
    { name: 'selectedContext', type: 'object', description: 'Attributed context already selected and read for the originating assessment.' },
    { name: 'history', type: 'array', description: 'Selected canonical buffer entries' },
  ],
  properties: {
    mode: 'conversation',
    limit: 20,
    includeInnerDialogue: true,
  },
  propertySchemas: {
    includeInnerDialogue: {
      type: 'boolean',
      default: true,
      label: 'Include Inner Dialogue',
      description: 'Include the inner buffer when Unified Consciousness is enabled.',
    },
    mode: {
      type: 'select',
      default: 'conversation',
      label: 'Buffer Mode',
      description: 'Canonical per-user buffer to read',
      options: ['conversation', 'inner', 'robot'],
    },
    limit: {
      type: 'number',
      default: 20,
      label: 'Entry Limit',
      description: 'Maximum recent entries; conversation windows retain the latest user turn. 0 uses canonical buffer retention without another cutoff.',
      min: 0,
      step: 1,
    },
  },
  description: 'Retrieves recent entries from one canonical per-user conversation, inner, or robot buffer.',

  execute: async (inputs, context, properties) => {
    const startTime = Date.now();
    const configuredLimit = properties?.limit ?? properties?.maxMessages;
    const limit = Number.isInteger(configuredLimit)
      ? Math.max(0, Number(configuredLimit))
      : 20;
    const requestedMode = inputs.mode
      ?? properties?.mode
      ?? context.dialogueType
      ?? context.mode
      ?? 'conversation';
    const mode = requestedMode === 'inner' || requestedMode === 'robot'
      ? requestedMode
      : 'conversation';
    const username = context.username;
    const source = mode === 'inner' ? 'innerDialogue' : mode === 'robot' ? 'robotActions' : 'conversationHistory';
    const scope = { mode, limit, includeInnerDialogue: (inputs.includeInnerDialogue ?? properties?.includeInnerDialogue) !== false };
    const reused = suppliedContextSource(inputs.selectedContext, source, scope);
    if (reused !== undefined) return { ...reused, selectedContext: inputs.selectedContext };

    let messages = mode === 'conversation' ? context.conversationHistory || [] : [];
    let loadedFromBuffer = false;
    let innerDialogueCount = 0;

    if (username) {
      try {
        const parsed = loadBufferForUser(username, mode);
        messages = parsed.messages;
        loadedFromBuffer = true;

        // Unified Consciousness: Load inner dialogue buffer and merge if enabled
        if (mode === 'conversation' && (inputs.includeInnerDialogue ?? properties?.includeInnerDialogue) !== false) {
          try {
            const unifiedConsciousness = loadChatSettingsForUser(username).unifiedConsciousness;

            if (unifiedConsciousness) {
              const innerParsed = loadBufferForUser(username, 'inner');
              const innerLimit = 10;
              const innerMessages = innerParsed.messages
                .filter(isMeaningfulInnerThought)
                .slice(-innerLimit)
                .map((msg: any) => ({
                  ...msg,
                  role: 'system',
                  content: `[Inner thought - ${msg.role}]: ${msg.content}`,
                  meta: { ...msg.meta, isInnerDialogue: true, originalRole: msg.role },
                }));

              messages = [...innerMessages, ...messages];
              innerDialogueCount = innerMessages.length;
            }
          } catch (error) {
            console.warn('[ConversationHistory] Could not load inner dialogue:', error);
          }
        }
      } catch (error) {
        console.warn('[ConversationHistory] Could not load persisted buffer:', error);
      }
    } else {
      console.warn('[ConversationHistory] No username in context');
    }

    // Operational Agency reviews remain available in their buffer and audit record.
    // They are not inner thoughts to replay as instructions in later model turns.
    messages = messages.filter((message: any) => {
      if (message.role === 'user' || message.meta?.source === 'user') return true
      const meta = message.meta
      if (meta?.dialogueSource === 'desire-thought') return true
      return !(typeof meta?.type === 'string' && meta.type.startsWith('desire_'))
        && !(Array.isArray(meta?.tags) && meta.tags.includes('agency'))
    })

    // Auto-prune
    const maxMessages = limit;
    let pruned = false;

    if (maxMessages > 0 && messages.length > maxMessages) {
      const systemAndMarkers = messages.filter(
        (msg: any) => msg.role === 'system' || msg.meta?.summaryMarker
      );
      const conversationMessages = messages.filter(
        (msg: any) => msg.role !== 'system' && !msg.meta?.summaryMarker
      );

      const recentConversation = conversationMessages.slice(-maxMessages);
      if (mode === 'conversation') {
        const latestUser = [...conversationMessages].reverse().find((msg: any) => msg.role === 'user');
        if (latestUser && !recentConversation.includes(latestUser)) {
          recentConversation[0] = latestUser;
        }
      }
      messages = [...systemAndMarkers, ...recentConversation];
      pruned = true;
    }

    const totalChars = messages.reduce((sum: number, msg: any) => sum + (msg.content?.length || 0), 0);
    const estimatedTokens = Math.ceil(totalChars / 4);

    const totalTime = Date.now() - startTime;
    if (totalTime > 100) {
      console.log(`[ConversationHistory] Slow execution: ${totalTime}ms`);
    }

    const result = {
      history: messages,
      messages,
      count: messages.length,
      pruned,
      loadedFromBuffer,
      estimatedTokens,
      mode,
      innerDialogueCount,
      unifiedConsciousness: innerDialogueCount > 0,
    };
    return { ...result, selectedContext: { sources: { [source]: { value: result, scope } } } };
  },
});
