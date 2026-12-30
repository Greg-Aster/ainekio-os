/**
 * Inner Dialogue Buffer Node
 *
 * The only graph node allowed to persist typed thoughts and generated
 * inner dialogue to the rolling short-term buffer. Long-term capture is a
 * separate downstream responsibility of the Inner Dialogue Saver node.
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
import { defineNode, isSafeCssColor, type NodeExecutor } from '../types.js';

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

const INNER_ROLES = new Set<ConversationMessage['role']>([
  'thought',
  'reflection',
  'dream',
  'daydream',
  'reasoning',
]);

function resolveText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (!value || typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  for (const key of ['content', 'response', 'reflection', 'dream', 'reasoning', 'consolidatedChain', 'insight']) {
    if (typeof record[key] === 'string' && record[key].trim()) return record[key].trim();
  }
  return '';
}

function resolveTimestamp(explicitRecord: Record<string, any> | null, context: Record<string, any>): number {
  const candidate = explicitRecord?.timestamp ?? context.memoryTimestamp;
  if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate;
  if (typeof candidate === 'string') {
    const parsed = Date.parse(candidate);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return Date.now();
}

const admitSingle: NodeExecutor = async (inputs, context, properties) => {
  const username = resolveNodeBufferUsername(context);
  const explicitEntry = inputs.entry ?? context.bufferEntry;
  const explicitRecord = explicitEntry && typeof explicitEntry === 'object'
    ? explicitEntry as Record<string, any>
    : null;
  const text = resolveText(explicitRecord ?? inputs.text ?? inputs.thinking ?? context.innerDialogue);
  const metadataInput = inputs.metadata && typeof inputs.metadata === 'object'
    ? inputs.metadata as Record<string, any>
    : {};
  const configuredRole = explicitRecord?.role
    ?? (typeof inputs.thinking === 'string' && inputs.thinking.trim() ? 'reasoning' : undefined)
    ?? properties?.role
    ?? metadataInput.role
    ?? 'reflection';
  const role = INNER_ROLES.has(configuredRole) ? configuredRole : 'reflection';
  const passthrough = inputs.passthrough;

  if (!username || username === 'anonymous') {
    return {
      saved: false,
      persisted: false,
      savedCount: 0,
      roleCounts: {},
      results: [],
      entries: [],
      text: '',
      reason: 'No authenticated username',
    };
  }
  if (!text) {
    return {
      saved: false,
      persisted: false,
      savedCount: 0,
      roleCounts: {},
      results: [],
      entries: [],
      text: '',
      reason: 'No inner-dialogue text to admit',
      bufferPath: getBufferPathForUser(username, 'inner'),
    };
  }

  const rawDisplayColor = inputs.displayColor || properties?.displayColor || metadataInput.displayColor || explicitRecord?.meta?.displayColor || '';
  const displayColor = typeof rawDisplayColor === 'string' && isSafeCssColor(rawDisplayColor)
    ? rawDisplayColor.trim()
    : '';
  const dialogueSource = properties?.dialogueSource || metadataInput.dialogueSource || explicitRecord?.meta?.dialogueSource || '';
  const configuredTags = metadataInput.tags
    ?? explicitRecord?.meta?.tags
    ?? properties?.tags
    ?? ['idle-thought', 'self-reflection', 'inner'];
  const tags = Array.from(new Set(
    (Array.isArray(configuredTags) ? configuredTags : [configuredTags])
      .filter((tag): tag is string => typeof tag === 'string' && Boolean(tag.trim()))
      .map(tag => tag.trim()),
  ));
  const explicitIdempotencyKey = typeof explicitRecord?.meta?.idempotencyKey === 'string'
    ? explicitRecord.meta.idempotencyKey.trim()
    : typeof metadataInput.idempotencyKey === 'string'
      ? metadataInput.idempotencyKey.trim()
      : '';
  const executionIdempotencyKey = context.graphExecution?.occurrenceId
    || (typeof context.idempotencyKey === 'string' ? context.idempotencyKey.trim() : '');
  const idempotencyKey = explicitIdempotencyKey
    || (executionIdempotencyKey ? `${executionIdempotencyKey}:${role}:${inputs.entryIndex ?? 0}` : '');
  const { displayColor: _explicitDisplayColor, ...sanitizedExplicitMeta } = (
    explicitRecord?.meta && typeof explicitRecord.meta === 'object' ? explicitRecord.meta : {}
  ) as Record<string, any>;
  const { displayColor: _inputDisplayColor, ...sanitizedMetadataInput } = metadataInput;
  const bodyProvenance = sanitizedExplicitMeta.body === undefined && sanitizedMetadataInput.body === undefined
    ? resolveEmbodiedBodyMetadata(context.environmentObservation, typeof context.sessionId === 'string' ? context.sessionId : null)
    : null;
  const rawExplicitSource = typeof sanitizedMetadataInput.source === 'string' && sanitizedMetadataInput.source.trim()
    ? sanitizedMetadataInput.source.trim()
    : typeof sanitizedExplicitMeta.source === 'string' && sanitizedExplicitMeta.source.trim()
      ? sanitizedExplicitMeta.source.trim()
      : '';
  const effectiveType = typeof sanitizedMetadataInput.type === 'string' && sanitizedMetadataInput.type.trim()
    ? sanitizedMetadataInput.type.trim()
    : typeof sanitizedExplicitMeta.type === 'string' && sanitizedExplicitMeta.type.trim()
      ? sanitizedExplicitMeta.type.trim()
      : role;
  const isUserThought = effectiveType === 'user_thought'
    || (dialogueSource === 'user-thought' && effectiveType !== 'inner_response');
  const meta = {
    type: effectiveType,
    ...sanitizedExplicitMeta,
    ...sanitizedMetadataInput,
    source: rawExplicitSource || (isUserThought ? 'user' : 'agent'),
    ...(bodyProvenance ? { body: bodyProvenance } : {}),
    tags,
    ...(dialogueSource ? { dialogueSource } : {}),
    ...(displayColor ? { displayColor } : {}),
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };

  try {
    const timestamp = resolveTimestamp(explicitRecord, context);
    const admittedEntry = await admitBufferEntry(username, 'inner', { role, content: text, meta, timestamp },
      context.graphExecution, inputs.entryIndex ?? 0);
    const durableText = admittedEntry.content;

    const result = {
      saved: true,
      persisted: true,
      text: durableText,
      role,
      entry: admittedEntry,
      entries: [admittedEntry],
      bufferPath: getBufferPathForUser(username, 'inner'),
      passthrough,
    };
    return {
      ...result,
      savedCount: 1,
      roleCounts: { [role]: 1 },
      results: [result],
    };
  } catch (error) {
    console.error('[InnerDialogueBuffer] Error:', error);
    throw error;
  }
};

const execute: NodeExecutor = async (inputs, context, properties) => {
  if (!Array.isArray(inputs.entries)) {
    return admitSingle(inputs, context, properties);
  }

  if (inputs.entries.length === 0) {
    return {
      saved: false,
      persisted: false,
      savedCount: 0,
      roleCounts: {},
      results: [],
      entries: [],
      text: '',
      reason: 'No inner-dialogue entries to admit',
    };
  }

  const results: Record<string, any>[] = [];
  for (const rawEntry of inputs.entries) {
    const entry = typeof rawEntry === 'string' ? { content: rawEntry } : rawEntry;
    const result = await admitSingle({
      ...inputs,
      entries: undefined,
      entry,
      entryIndex: results.length,
      text: undefined,
      thinking: undefined,
    }, context, properties);
    results.push(result);
    if (!result.saved) break;
  }

  const savedResults = results.filter(result => result.saved);
  const roleCounts = savedResults.reduce<Record<string, number>>((counts, result) => {
    const role = typeof result.role === 'string' ? result.role : 'unknown';
    counts[role] = (counts[role] || 0) + 1;
    return counts;
  }, {});
  const saved = results.length === inputs.entries.length && savedResults.length === inputs.entries.length;
  const firstFailure = results.find(result => !result.saved);
  const admittedEntries = savedResults.flatMap(result => Array.isArray(result.entries) ? result.entries : []);

  return {
    saved,
    persisted: saved,
    savedCount: savedResults.length,
    roleCounts,
    results,
    entry: admittedEntries[0],
    entries: admittedEntries,
    text: savedResults[0]?.text || '',
    ...(saved ? { passthrough: inputs.passthrough } : {}),
    ...(firstFailure?.error ? { error: firstFailure.error } : {}),
    ...(firstFailure?.reason ? { reason: firstFailure.reason } : {}),
    bufferPath: results[0]?.bufferPath,
  };
};

export const InnerDialogueBufferNode = defineNode({
  id: 'inner_dialogue_buffer',
  name: 'Inner Dialogue Buffer',
  category: 'output',
  inputs: [
    { name: 'entry', type: 'message', optional: true, description: 'One typed inner-dialogue entry' },
    { name: 'entries', type: 'array', optional: true, description: 'Ordered typed inner-dialogue entries' },
    { name: 'text', type: 'string', optional: true, description: 'Thought or generated inner dialogue' },
    { name: 'thinking', type: 'string', optional: true, description: 'Reasoning text (stored with reasoning role)' },
    { name: 'metadata', type: 'object', optional: true },
    { name: 'displayColor', type: 'string', optional: true },
    { name: 'passthrough', type: 'any', optional: true },
  ],
  outputs: [
    { name: 'saved', type: 'boolean' },
    { name: 'persisted', type: 'boolean' },
    { name: 'text', type: 'string', description: 'Exact admitted text for standard downstream output nodes' },
    { name: 'role', type: 'string' },
    { name: 'entry', type: 'message', optional: true, description: 'First exact entry retained by the buffer' },
    { name: 'entries', type: 'array', description: 'Exact entries retained by the buffer for downstream long-term saving' },
    { name: 'results', type: 'array', description: 'Per-entry short-term admission results' },
    { name: 'savedCount', type: 'number' },
    { name: 'roleCounts', type: 'object' },
    { name: 'passthrough', type: 'any', optional: true, description: 'Input released only after complete buffer admission' },
    { name: 'bufferPath', type: 'string' },
  ],
  properties: {
    tags: ['idle-thought', 'self-reflection', 'inner'],
    displayColor: '',
    dialogueSource: '',
    role: 'reflection',
  },
  propertySchemas: {
    tags: { type: 'json', default: ['idle-thought', 'self-reflection', 'inner'], label: 'Tags' },
    displayColor: { type: 'color', default: '', label: 'Display Color' },
    dialogueSource: { type: 'text', default: '', label: 'Source' },
    role: {
      type: 'select',
      default: 'reflection',
      label: 'Message Role',
      options: ['thought', 'reflection', 'dream', 'daydream', 'reasoning'],
    },
  },
  description: 'Persists typed inner-dialogue entries to the rolling short-term buffer and emits the exact admitted entries for downstream saving.',
  execute,
});
