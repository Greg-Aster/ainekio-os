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

const execute: NodeExecutor = async (inputs, context) => {
  const username = resolveNodeBufferUsername(context);
  const event = inputs.event ?? inputs.entry ?? context.systemEvent ?? context.bufferEntry;

  if (!username || username === 'anonymous') {
    return { persisted: false, skipped: true, entries: [], reason: 'No authenticated username' };
  }
  if (!event || typeof event !== 'object' || typeof event.content !== 'string' || !event.content.trim()) {
    return {
      persisted: false,
      skipped: true,
      entries: [],
      reason: 'No durable system event',
      bufferPath: getBufferPathForUser(username, 'system'),
    };
  }

  const eventMeta = event.meta && typeof event.meta === 'object' ? event.meta : {};
  const explicitKey = typeof eventMeta.idempotencyKey === 'string' && eventMeta.idempotencyKey.trim()
    ? eventMeta.idempotencyKey.trim()
    : typeof event.idempotencyKey === 'string' && event.idempotencyKey.trim()
      ? event.idempotencyKey.trim()
      : '';
  const contextKey = typeof context.idempotencyKey === 'string' ? context.idempotencyKey.trim() : '';
  const idempotencyKey = explicitKey || contextKey;
  const timestamp = resolveTimestamp(event, context);

  const admittedEntry = await admitBufferEntry(username, 'system', {
    role: 'system',
    content: event.content.trim(),
    ...(timestamp !== undefined ? { timestamp } : {}),
    meta: {
      type: 'system_event',
      source: 'system',
      severity: 'info',
      ...eventMeta,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    },
  }, context.graphExecution);

  return {
    persisted: true,
    skipped: false,
    entry: admittedEntry,
    entries: [admittedEntry],
    bufferPath: getBufferPathForUser(username, 'system'),
  };
};

export const SystemBufferNode = defineNode({
  id: 'system_buffer',
  name: 'System Buffer',
  category: 'output',
  inputs: [{ name: 'event', type: 'message', optional: true, description: 'Typed durable system event' }],
  outputs: [
    { name: 'persisted', type: 'boolean' },
    { name: 'skipped', type: 'boolean' },
    { name: 'entries', type: 'array', description: 'Exact entries retained by the buffer' },
    { name: 'bufferPath', type: 'string' },
  ],
  description: 'Validates and persists a durable event to the canonical System Buffer.',
  execute,
});
