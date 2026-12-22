/**
 * Conversation Buffer Node
 *
 * Conversation Buffer admission, also reused by User Input save options.
 */

import { getUserContext } from '../../context.js';
import {
  getBufferPathForUser,
  admitBufferEntry,
  resolveBufferUsername,
  type ConversationMessage,
} from '../../conversation-buffer.js';
import { getUser } from '../../users.js';
import { resolveEmbodiedBodyMetadata } from '../../subconscious-governor/foreground-mind.js';
import { defineNode, type NodeExecutor } from '../types.js';

function resolveNodeBufferUsername(context: Record<string, any>): string {
  const fromContext = typeof context.username === 'string' ? context.username.trim() : '';
  if (fromContext) {
    if (fromContext === 'anonymous') return 'anonymous';
    return resolveBufferUsername(fromContext);
  }
  const fromAls = getUserContext()?.username?.trim() || '';
  if (fromAls && fromAls !== 'anonymous') {
    return resolveBufferUsername(fromAls);
  }
  const userId = typeof context.userId === 'string' ? context.userId.trim() : '';
  if (userId) {
    const resolved = getUser(userId)?.username?.trim() || '';
    if (resolved) return resolved;
  }
  return '';
}

function entryTimestamp(entry: Record<string, any>, context: Record<string, any>): number {
  const candidate = entry.timestamp ?? context.memoryTimestamp;
  if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate;
  if (typeof candidate === 'string') {
    const parsed = Date.parse(candidate);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return Date.now();
}

function normalizeEntryIdentity(
  entry: ConversationMessage,
  context: Record<string, any>,
): ConversationMessage {
  const meta = entry.meta && typeof entry.meta === 'object' ? { ...entry.meta } : {};
  const explicitKey = typeof meta.idempotencyKey === 'string' ? meta.idempotencyKey.trim() : '';
  const callerKey = typeof context.idempotencyKey === 'string' ? context.idempotencyKey.trim() : '';
  const executionKey = typeof context.graphExecution?.occurrenceId === 'string'
    ? context.graphExecution.occurrenceId.trim()
    : '';
  const baseKey = callerKey || executionKey;
  const turnIndex = typeof context._pendingTurnIndex === 'number' && Number.isInteger(context._pendingTurnIndex)
    ? context._pendingTurnIndex
    : undefined;
  const idempotencyKey = explicitKey
    || (baseKey
      ? (turnIndex !== undefined ? `${baseKey}:${entry.role}:${turnIndex}` : `${baseKey}:${entry.role}`)
      : '');
  const bodyProvenance = meta.body === undefined
    ? resolveEmbodiedBodyMetadata(context.environmentObservation, typeof context.sessionId === 'string' ? context.sessionId : null)
    : null;
  return {
    ...entry,
    content: entry.content,
    timestamp: entryTimestamp(entry, context),
    meta: {
      ...meta,
      ...(bodyProvenance ? { body: bodyProvenance } : {}),
      ...(idempotencyKey ? { idempotencyKey } : {}),
    },
  };
}

function assistantResponseText(inputs: Record<string, any>): string {
  const explicitEntry = inputs.entry;
  if (
    explicitEntry
    && typeof explicitEntry === 'object'
    && explicitEntry.role === 'assistant'
    && typeof explicitEntry.content === 'string'
  ) return explicitEntry.content;

  const rawResponse = inputs.response ?? inputs.assistantResponse;
  return typeof rawResponse === 'string'
    ? rawResponse
    : typeof rawResponse?.response === 'string'
      ? rawResponse.response
      : typeof rawResponse?.content === 'string'
        ? rawResponse.content
        : '';
}

function taskLifecycleMetadata(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  try {
    const encoded = JSON.stringify(value);
    return JSON.parse(encoded) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function sanitizeAssistantMetadata(value: unknown): Record<string, unknown> {
  const parsed = taskLifecycleMetadata(value);
  if (!parsed) return {};
  if (
    typeof parsed.result === 'string'
    && (parsed.taskId !== undefined || parsed.effectId !== undefined || parsed.state !== undefined || parsed.source === 'big-brother-tools')
  ) {
    const { result: _rawResult, ...receipt } = parsed;
    return receipt;
  }
  return parsed;
}

/** Shared entry preparation for buffer admission and optional long-term-only input saving. */
export function prepareConversationEntries(inputs: Record<string, any>, context: Record<string, any>): ConversationMessage[] {
  const pending = context.pendingInstructionTurns as Array<Record<string, any>> | undefined;
  if (pending?.length && (inputs.userMessage || inputs.entry?.role === 'user')) {
    return pending.flatMap((turn, index) => prepareConversationEntries(
      { userMessage: turn.userMessage, entry: turn.userMessageEntry },
      { ...context, ...turn, pendingInstructionTurns: undefined, _pendingTurnIndex: index },
    ));
  }
  const assistantResponse = assistantResponseText(inputs);
  const taskLifecycle = taskLifecycleMetadata(inputs.taskLifecycle);
  const assistantMetadata = {
    ...sanitizeAssistantMetadata(context.environmentConversationMetadata),
    ...sanitizeAssistantMetadata(inputs.metadata),
  };
  const explicitEntry = inputs.entry;
  const userEntry = inputs.userEntry;
  const entries: ConversationMessage[] = [];
  if (userEntry && typeof userEntry === 'object') {
    entries.push(userEntry);
  }
  if (explicitEntry && typeof explicitEntry === 'object') {
    const explicitMeta = explicitEntry.meta && typeof explicitEntry.meta === 'object'
      ? (explicitEntry.meta as Record<string, unknown>)
      : {};
    const autonomyOrigin = context.autonomy === true && explicitMeta.origin === undefined && assistantMetadata.origin === undefined;
    entries.push({
      ...explicitEntry,
      ...(explicitEntry.role === 'assistant' && (taskLifecycle || autonomyOrigin || Object.keys(assistantMetadata).length > 0)
        ? {
            meta: {
              ...explicitMeta,
              ...(autonomyOrigin ? { origin: 'autonomy' } : {}),
              ...assistantMetadata,
              ...(taskLifecycle ? { taskLifecycle } : {}),
            },
          }
        : {}),
    });
  } else {
    const userText = typeof inputs.userMessage === 'string'
      ? inputs.userMessage
      : '';
    if (userText.trim()) {
      entries.push({
        role: 'user',
        content: userText,
        meta: {
          ...(context.replyToDesireId ? { replyToDesireId: context.replyToDesireId } : {}),
          ...(context.replyToDesireTitle ? { replyToDesireTitle: context.replyToDesireTitle } : {}),
          ...(context.replyToQuestionId ? { replyToQuestionId: context.replyToQuestionId } : {}),
          ...(context.replyToContent ? { replyToContent: context.replyToContent } : {}),
          ...(context.cognitiveMode ? { cognitiveMode: context.cognitiveMode } : {}),
          ...(context.sessionId ? { sessionId: context.sessionId } : {}),
        },
      });
    }
    if (assistantResponse.trim()) {
      entries.push({
        role: 'assistant',
        content: assistantResponse,
        meta: {
          ...(context.replyToDesireId ? { replyToDesireId: context.replyToDesireId } : {}),
          ...(context.replyToDesireTitle ? { replyToDesireTitle: context.replyToDesireTitle } : {}),
          ...(context.cognitiveMode ? { cognitiveMode: context.cognitiveMode } : {}),
          ...(context.sessionId ? { sessionId: context.sessionId } : {}),
          ...(context.autonomy === true && assistantMetadata.origin === undefined ? { origin: 'autonomy' } : {}),
          ...assistantMetadata,
          ...(taskLifecycle ? { taskLifecycle } : {}),
        },
      });
    }
  }

  return entries.map(rawEntry => {
    if (!['user', 'assistant'].includes(rawEntry.role) || typeof rawEntry.content !== 'string' || !rawEntry.content.trim()) {
      throw new Error('Conversation Buffer requires a non-empty user or assistant entry');
    }
    return normalizeEntryIdentity(rawEntry, context);
  });
}

const execute: NodeExecutor = async (inputs, context, properties) => {
  const bufferMode = properties?.mode === 'terminal' || context.conversationBufferMode === 'terminal'
    ? 'terminal'
    : 'conversation';
  const passthrough = inputs.passthrough ?? null;
  const assistantResponse = assistantResponseText(inputs);
  const username = resolveNodeBufferUsername(context);

  if (!username || username === 'anonymous') {
    return {
      persisted: false,
      skipped: true,
      entries: [],
      reason: 'No authenticated username',
      response: assistantResponse,
      responseBufferId: inputs.responseBufferId || '',
      passthrough,
    };
  }

  const isGuestSession = context.userRole === 'guest' || username.toLowerCase() === 'guest';
  if (isGuestSession || context.allowMemoryWrites === false) {
    return {
      persisted: false,
      skipped: true,
      entries: [],
      reason: isGuestSession || context.cognitiveMode === 'emulation'
        ? 'Guest sessions are read-only'
        : 'Memory writes disabled for read-only execution',
      response: assistantResponse,
      responseBufferId: inputs.responseBufferId || '',
      passthrough,
    };
  }

  if (context.composeTarget === 'inner') {
    return {
      persisted: false,
      skipped: true,
      entries: [],
      reason: 'Inner compose turn is owned by the Inner Dialogue Buffer node',
      bufferPath: getBufferPathForUser(username, bufferMode),
      response: assistantResponse,
      responseBufferId: inputs.responseBufferId || '',
      passthrough,
    };
  }

  const pending = context.pendingInstructionTurns as Array<Record<string, any>> | undefined;
  if (pending?.length && (inputs.userMessage || inputs.entry?.role === 'user')) {
    const results: Record<string, any>[] = [];
    for (let index = 0; index < pending.length; index += 1) {
      const turn = pending[index];
      results.push(await execute(
        { userMessage: turn.userMessage, entry: turn.userMessageEntry },
        { ...context, ...turn, pendingInstructionTurns: undefined, _pendingTurnIndex: index },
        properties,
      ));
    }
    const allEntries = results.flatMap(result => Array.isArray(result.entries) ? result.entries : []);
    return {
      ...results.at(-1),
      persisted: allEntries.length > 0,
      skipped: allEntries.length === 0,
      messageCount: allEntries.length,
      entry: allEntries.at(-1),
      entries: allEntries,
      passthrough,
    };
  }
  const admittedEntries: ConversationMessage[] = [];
  const baseEntryIndex = typeof context._pendingTurnIndex === 'number' && Number.isInteger(context._pendingTurnIndex)
    ? context._pendingTurnIndex
    : 0;
  for (const [offset, entry] of prepareConversationEntries(inputs, context).entries()) {
    admittedEntries.push(await admitBufferEntry(
      username,
      bufferMode,
      entry,
      context.graphExecution,
      baseEntryIndex + offset,
    ));
  }

  return {
    persisted: admittedEntries.length > 0,
    skipped: admittedEntries.length === 0,
    messageCount: admittedEntries.length,
    entry: admittedEntries[0],
    entries: admittedEntries,
    bufferPath: getBufferPathForUser(username, bufferMode),
    response: admittedEntries.find(entry => entry.role === 'assistant')?.content || assistantResponse,
    responseBufferId: inputs.responseBufferId || '',
    passthrough,
  };
};

export const ConversationBufferNode = defineNode({
  id: 'conversation_buffer',
  name: 'Conversation Buffer',
  category: 'output',
  inputs: [
    { name: 'entry', type: 'message', optional: true, description: 'One typed conversation entry' },
    { name: 'userEntry', type: 'message', optional: true, description: 'Optional paired user entry persisted ahead of the assistant response' },
    { name: 'userMessage', type: 'string', optional: true, description: 'Voiced user message' },
    { name: 'response', type: 'any', optional: true, description: 'Assistant response' },
    { name: 'taskLifecycle', type: 'object', optional: true, description: 'Existing task owner lifecycle decision attached to an assistant result' },
    { name: 'metadata', type: 'object', optional: true, description: 'Origin metadata attached to the assistant response' },
    { name: 'responseBufferId', type: 'string', optional: true, description: 'Pass-through response-buffer ID' },
    { name: 'passthrough', type: 'any', optional: true, description: 'Data forwarded after conversation admission for graph sequencing' },
  ],
  outputs: [
    { name: 'persisted', type: 'boolean' },
    { name: 'skipped', type: 'boolean' },
    { name: 'messageCount', type: 'number' },
    { name: 'entry', type: 'message', optional: true, description: 'First exact entry retained by the buffer' },
    { name: 'entries', type: 'array', description: 'Exact entries retained by the buffer for downstream long-term saving' },
    { name: 'bufferPath', type: 'string' },
    { name: 'response', type: 'string' },
    { name: 'responseBufferId', type: 'string' },
    { name: 'passthrough', type: 'any' },
  ],
  description: 'Validates and persists voiced user/assistant entries to the canonical Conversation Buffer.',
  properties: { mode: 'conversation' },
  propertySchemas: {
    mode: { type: 'select', default: 'conversation', label: 'Buffer', options: ['conversation', 'terminal'] },
  },
  execute,
});
