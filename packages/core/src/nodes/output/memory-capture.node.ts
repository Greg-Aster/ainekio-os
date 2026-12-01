/**
 * Conversation Memory Saver Node
 *
 * Persists exact user/assistant entries to long-term Persona Memory from
 * shared conversation-entry preparation or Conversation Buffer admission. The stable node id remains
 * `memory_capture` so existing editable graphs keep their public node type.
 */

import { getUserContext } from '../../context.js';
import type { ConversationMessage } from '../../conversation-buffer.js';
import { captureEventWithDetails, type CaptureResult } from '../../memory.js';
import { getUser } from '../../users.js';
import { defineNode, type NodeDefinition } from '../types.js';

const CONVERSATION_ROLES = new Set<ConversationMessage['role']>(['user', 'assistant']);

function resolveTargetUsername(context: Record<string, any>): string {
  const fromContext = typeof context.username === 'string' ? context.username.trim() : '';
  if (fromContext) return fromContext;
  const fromAls = getUserContext()?.username?.trim() || '';
  if (fromAls && fromAls !== 'anonymous') return fromAls;
  const userId = typeof context.userId === 'string' ? context.userId.trim() : '';
  if (userId) {
    const resolved = getUser(userId)?.username?.trim() || '';
    if (resolved) return resolved;
  }
  return '';
}

function timestampForEntry(entry: ConversationMessage): string {
  const raw = entry.timestamp ?? entry.meta?.timestamp;
  const parsed = typeof raw === 'number'
    ? raw
    : typeof raw === 'string'
      ? Date.parse(raw)
      : Date.now();
  if (!Number.isFinite(parsed)) throw new Error('Conversation memory entry has an invalid timestamp');
  return new Date(parsed).toISOString();
}

function conversationEntries(inputs: Record<string, any>): ConversationMessage[] {
  const rawEntries = Array.isArray(inputs.entries)
    ? inputs.entries
    : inputs.entry && typeof inputs.entry === 'object'
      ? [inputs.entry]
      : [];

  return rawEntries.map((rawEntry, index) => {
    if (!rawEntry || typeof rawEntry !== 'object') {
      throw new Error(`Conversation memory entry ${index + 1} must be an object`);
    }
    const role = rawEntry.role as ConversationMessage['role'];
    const content = typeof rawEntry.content === 'string' ? rawEntry.content : '';
    if (!CONVERSATION_ROLES.has(role) || !content.trim()) {
      throw new Error(`Conversation memory entry ${index + 1} must contain a user or assistant message`);
    }
    return {
      role,
      content,
      timestamp: rawEntry.timestamp,
      meta: rawEntry.meta && typeof rawEntry.meta === 'object' ? { ...rawEntry.meta } : {},
    };
  });
}

export const MemoryCaptureNode: NodeDefinition = defineNode({
  id: 'memory_capture',
  name: 'Conversation Memory Saver',
  category: 'output',
  inputs: [
    { name: 'entry', type: 'message', optional: true, description: 'One prepared conversation entry' },
    { name: 'entries', type: 'array', optional: true, description: 'Ordered prepared conversation entries' },
    { name: 'passthrough', type: 'any', optional: true, description: 'Forward only after the supplied entries have been saved' },
  ],
  outputs: [
    { name: 'saved', type: 'boolean', description: 'Whether every supplied entry was saved' },
    { name: 'savedCount', type: 'number' },
    { name: 'eventId', type: 'string', optional: true },
    { name: 'eventIds', type: 'array' },
    { name: 'eventPath', type: 'string', optional: true },
    { name: 'eventPaths', type: 'array' },
    { name: 'results', type: 'array' },
    { name: 'passthrough', type: 'any' },
  ],
  description: 'Saves each supplied user or assistant entry as its own long-term conversation memory.',

  execute: async (inputs, context) => {
    const passthrough = inputs.passthrough ?? null;
    if (context.composeTarget === 'inner') {
      return { saved: false, savedCount: 0, eventIds: [], eventPaths: [], results: [], passthrough, reason: 'Inner compose uses the Inner Dialogue Memory Saver' };
    }

    const entries = conversationEntries(inputs);
    if (entries.length === 0) {
      return { saved: false, savedCount: 0, eventIds: [], eventPaths: [], results: [], passthrough, reason: 'No admitted conversation entries' };
    }

    const username = resolveTargetUsername(context);
    if (!username || username === 'anonymous') {
      throw new Error('Conversation memory saving requires an authenticated username');
    }

    const memoryWritesAllowed = context.recordPersonaMemory ?? context.allowMemoryWrites ?? false;
    if (memoryWritesAllowed !== true) {
      return { saved: false, savedCount: 0, eventIds: [], eventPaths: [], results: [], passthrough, reason: 'Persona Memory writes disabled' };
    }

    const cognitiveMode = context.cognitiveMode || 'dual';
    const results: CaptureResult[] = entries.map(entry => {
      const timestamp = timestampForEntry(entry);
      const idempotencyKey = typeof entry.meta?.idempotencyKey === 'string'
        ? entry.meta.idempotencyKey.trim()
        : '';
      return captureEventWithDetails(entry.content, {
        username,
        type: 'conversation',
        idempotencyKey: idempotencyKey || undefined,
        timestamp,
        metadata: {
          ...entry.meta,
          role: entry.role,
          source: entry.meta?.source || 'conversation',
          cognitiveMode,
          sessionId: entry.meta?.sessionId || context.sessionId,
          userId: context.userId,
          skipDedup: true,
        },
      });
    });

    return {
      saved: results.length === entries.length,
      savedCount: results.length,
      eventId: results[0]?.eventId,
      eventIds: results.map(result => result.eventId),
      eventPath: results[0]?.filePath,
      eventPaths: results.map(result => result.filePath),
      results,
      passthrough,
    };
  },
});
