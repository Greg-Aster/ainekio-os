/** System Buffer Node: the only node allowed to persist durable system events. */

import { getUserContext } from '../../context.js';
import { getBufferPathForUser, admitBufferEntry, resolveBufferUsername } from '../../conversation-buffer.js';
import { getUser } from '../../users.js';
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

function resolveTimestamp(event: Record<string, any>, context: Record<string, any>): number | undefined {
  for (const candidate of [event.timestamp, event.meta?.timestamp, context.memoryTimestamp]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate;
    if (typeof candidate === 'string' && candidate.trim()) {
      const parsed = Date.parse(candidate);
      if (!Number.isNaN(parsed)) return parsed;
    }
  }
  return undefined;
}

function normalizeCandidateEvents(inputs: Record<string, any>, context: Record<string, any>): Array<Record<string, any>> {
  const candidates: Array<Record<string, any>> = [];
  const rawArray = Array.isArray(inputs.events)
    ? inputs.events
    : Array.isArray(inputs.entries)
      ? inputs.entries
      : null;
  if (rawArray) {
    for (const item of rawArray) {
      if (typeof item === 'string' && item.trim()) {
        candidates.push({ content: item.trim() });
      } else if (item && typeof item === 'object' && typeof item.content === 'string' && item.content.trim()) {
        candidates.push(item);
      }
    }
    return candidates;
  }

  const single = inputs.event ?? inputs.entry ?? context.systemEvent ?? context.bufferEntry;
  if (typeof single === 'string' && single.trim()) {
    candidates.push({ content: single.trim() });
    return candidates;
  }
  if (single && typeof single === 'object' && typeof single.content === 'string' && single.content.trim()) {
    candidates.push(single);
    return candidates;
  }

  if (typeof inputs.text === 'string' && inputs.text.trim()) {
    candidates.push({ content: inputs.text.trim() });
  }
  return candidates;
}

const execute: NodeExecutor = async (inputs, context, properties) => {
  const username = resolveNodeBufferUsername(context);
  const candidateEvents = normalizeCandidateEvents(inputs, context);

  if (!username || username === 'anonymous') {
    return {
      saved: false,
      persisted: false,
      skipped: true,
      savedCount: 0,
      text: '',
      entries: [],
      reason: 'No authenticated username',
    };
  }
  const bufferPath = getBufferPathForUser(username, 'system');
  if (candidateEvents.length === 0) {
    return {
      saved: false,
      persisted: false,
      skipped: true,
      savedCount: 0,
      text: '',
      entries: [],
      reason: 'No durable system event',
      bufferPath,
    };
  }

  const propSource = typeof properties?.source === 'string' && properties.source.trim()
    ? properties.source.trim()
    : 'system';
  const propType = typeof properties?.eventType === 'string' && properties.eventType.trim()
    ? properties.eventType.trim()
    : 'system_event';
  const propSeverity = properties?.severity === 'warning' || properties?.severity === 'error'
    ? properties.severity
    : 'info';
  const propTags = Array.isArray(properties?.tags)
    ? properties.tags.filter((tag: unknown): tag is string => typeof tag === 'string' && tag.trim().length > 0)
    : [];
  const contextKey = typeof context.idempotencyKey === 'string' ? context.idempotencyKey.trim() : '';

  const admittedEntries: any[] = [];
  for (const [index, event] of candidateEvents.entries()) {
    const eventMeta = event.meta && typeof event.meta === 'object' ? event.meta : {};
    const explicitKey = typeof eventMeta.idempotencyKey === 'string' && eventMeta.idempotencyKey.trim()
      ? eventMeta.idempotencyKey.trim()
      : typeof event.idempotencyKey === 'string' && event.idempotencyKey.trim()
        ? event.idempotencyKey.trim()
        : '';
    const fallbackContextKey = contextKey
      ? (candidateEvents.length > 1 ? `${contextKey}:${index}` : contextKey)
      : '';
    const idempotencyKey = explicitKey || fallbackContextKey;
    const timestamp = resolveTimestamp(event, context);
    const eventTags = Array.isArray(eventMeta.tags)
      ? eventMeta.tags.filter((tag: unknown): tag is string => typeof tag === 'string' && tag.trim().length > 0)
      : [];
    const mergedTags = [...new Set([...propTags, ...eventTags])];

    const admittedEntry = await admitBufferEntry(username, 'system', {
      role: 'system',
      content: event.content.trim(),
      ...(timestamp !== undefined ? { timestamp } : {}),
      meta: {
        type: propType,
        source: propSource,
        severity: propSeverity,
        ...(mergedTags.length > 0 ? { tags: mergedTags } : {}),
        ...eventMeta,
        ...(mergedTags.length > 0 ? { tags: mergedTags } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
      },
    }, context.graphExecution);
    admittedEntries.push(admittedEntry);
  }

  const combinedText = admittedEntries.map(entry => entry.content).join('\n');
  return {
    saved: true,
    persisted: true,
    skipped: false,
    savedCount: admittedEntries.length,
    text: combinedText,
    entry: admittedEntries[0],
    entries: admittedEntries,
    bufferPath,
  };
};

export const SystemBufferNode = defineNode({
  id: 'system_buffer',
  name: 'System Buffer',
  category: 'output',
  inputs: [
    { name: 'event', type: 'message', optional: true, description: 'Typed durable system event' },
    { name: 'events', type: 'array', optional: true, description: 'Ordered durable system events' },
    { name: 'text', type: 'string', optional: true, description: 'Plain-text operational status or summary' },
  ],
  outputs: [
    { name: 'saved', type: 'boolean' },
    { name: 'persisted', type: 'boolean' },
    { name: 'skipped', type: 'boolean' },
    { name: 'savedCount', type: 'number' },
    { name: 'text', type: 'string', optional: true },
    { name: 'entries', type: 'array', description: 'Exact entries retained by the buffer' },
    { name: 'bufferPath', type: 'string' },
  ],
  properties: {
    source: 'system',
    eventType: 'system_event',
    severity: 'info',
    tags: [],
  },
  propertySchemas: {
    source: {
      type: 'string',
      default: 'system',
      label: 'Event Source',
      description: 'Canonical producer attribution for persisted system events',
    },
    eventType: {
      type: 'string',
      default: 'system_event',
      label: 'Event Type',
      description: 'Structured system event category stored in meta.type',
    },
    severity: {
      type: 'select',
      default: 'info',
      label: 'Severity',
      description: 'Operational severity level',
      options: ['info', 'warning', 'error'],
    },
    tags: {
      type: 'tags',
      default: [],
      label: 'Tags',
      description: 'Tags attached to persisted system buffer entries',
    },
  },
  description: 'Validates and persists durable operational events to the canonical System Buffer.',
  execute,
});
