/**
 * Robot Buffer Node
 * Persists structured outbound commands and inbound lifecycle feedback from
 * the Environment Bridge.
 */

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

function resolveTimestamp(
  record: RobotBridgeRecord & { timestamp?: unknown },
  context: Record<string, any>,
): number | undefined {
  for (const candidate of [record.feedback?.timestamp, record.timestamp, context.memoryTimestamp]) {
    if (typeof candidate === 'number' && Number.isFinite(candidate)) return candidate;
    if (typeof candidate === 'string' && candidate.trim()) {
      const parsed = Date.parse(candidate);
      if (!Number.isNaN(parsed)) return parsed;
    }
  }
  return undefined;
}

export type RobotBridgeRecord = {
  direction?: 'outbound' | 'inbound';
  status?: string;
  reason?: string;
  message?: string;
  targetSessionId?: string | null;
  requestedActions?: unknown[];
  commands?: unknown[];
  rejectedActions?: unknown[];
  commandCount?: number;
  rejectedCount?: number;
  success?: boolean;
  ready?: boolean;
  bridgeEnabled?: boolean;
  streamSubscriberCount?: number;
  activeSessionCount?: number;
  source?: string;
  correlationId?: string | null;
  actionId?: string;
  action?: unknown;
  feedback?: {
    id?: string;
    timestamp?: string;
    type?: string;
    message?: string;
    actionId?: string;
    data?: Record<string, unknown>;
  };
};

export function isInnerMonologueSpeechAction(action: unknown): boolean {
  if (!action || typeof action !== 'object' || Array.isArray(action)) return false;
  const record = action as Record<string, unknown>;
  if (record.type !== 'speak') return false;
  const meta = record.metadata;
  return Boolean(
    meta
    && typeof meta === 'object'
    && !Array.isArray(meta)
    && (meta as Record<string, unknown>).speechMode === 'inner',
  );
}

export function createRobotBufferMessage(record: RobotBridgeRecord) {
  const direction = record.direction === 'inbound' ? 'inbound' : 'outbound';
  const status = typeof record.status === 'string' && record.status.trim()
    ? record.status.trim()
    : 'unknown';
  const message = typeof record.message === 'string' && record.message.trim()
    ? record.message.trim()
    : direction === 'inbound'
      ? 'The robot reported an action lifecycle update.'
      : 'Environment Bridge produced an outbound robot record.';
  const feedbackId = typeof record.feedback?.id === 'string' && record.feedback.id.trim()
    ? record.feedback.id.trim()
    : '';
  const action = record.action && typeof record.action === 'object' && !Array.isArray(record.action)
    ? record.action as Record<string, unknown> : null;
  const actionLabel = action?.type === 'faceExpression'
    ? `display ${action.displayRelease === true ? 'release' : typeof action.expression === 'string' ? action.expression : 'update'}`
    : action?.type === 'stop' && action.detach === true
      ? 'action stop (release)'
      : `action${typeof action?.type === 'string' ? ` ${action.type}` : ''}`;

  return {
    role: 'robot' as const,
    content: direction === 'inbound'
      ? `Robot ${actionLabel} ${status}: ${message}`
      : `Robot bridge ${status}: ${message}`,
    meta: {
      type: 'robot_bridge_message',
      source: 'environment-bridge',
      direction,
      status,
      reason: typeof record.reason === 'string' ? record.reason : '',
      targetSessionId: typeof record.targetSessionId === 'string' ? record.targetSessionId : null,
      actionId: typeof record.actionId === 'string' ? record.actionId : null,
      ...(feedbackId ? { idempotencyKey: `environment-feedback:${feedbackId}` } : {}),
      bridgeRecord: record,
    },
  };
}

const execute: NodeExecutor = async (inputs, context, properties) => {
  const username = resolveNodeBufferUsername(context);
  const record = inputs.bridgeRecord ?? context.bridgeRecord;

  if (!username || username === 'anonymous') {
    return { persisted: false, skipped: true, entries: [], reason: 'No authenticated username' };
  }

  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return {
      persisted: false,
      skipped: true,
      entries: [],
      reason: 'No structured bridge record',
      bufferPath: getBufferPathForUser(username, 'robot'),
    };
  }

  const bridgeRecord = record as RobotBridgeRecord & {
    idempotencyKey?: unknown;
    timestamp?: unknown;
    meta?: Record<string, unknown>;
  };
  const status = typeof bridgeRecord.status === 'string' ? bridgeRecord.status : 'unknown';
  if (status === 'no_actions' && properties?.recordNoAction !== true) {
    return {
      persisted: false,
      skipped: true,
      entries: [],
      reason: 'No robot action was sent',
      status,
      bufferPath: getBufferPathForUser(username, 'robot'),
    };
  }
  if (isInnerMonologueSpeechAction(bridgeRecord.action)) {
    return {
      persisted: false,
      skipped: true,
      entries: [],
      reason: 'Inner monologue dev speech does not belong in Robot Buffer',
      status,
      bufferPath: getBufferPathForUser(username, 'robot'),
    };
  }

  const message = createRobotBufferMessage(bridgeRecord);
  const explicitKey = typeof message.meta?.idempotencyKey === 'string' && message.meta.idempotencyKey.trim()
    ? message.meta.idempotencyKey.trim()
    : typeof bridgeRecord.idempotencyKey === 'string' && bridgeRecord.idempotencyKey.trim()
      ? bridgeRecord.idempotencyKey.trim()
      : typeof bridgeRecord.meta?.idempotencyKey === 'string' && bridgeRecord.meta.idempotencyKey.trim()
        ? bridgeRecord.meta.idempotencyKey.trim()
        : '';
  const contextKey = typeof context.idempotencyKey === 'string' ? context.idempotencyKey.trim() : '';
  const idempotencyKey = explicitKey || contextKey;
  const timestamp = resolveTimestamp(bridgeRecord, context);

  const admittedEntry = await admitBufferEntry(
    username,
    'robot',
    {
      ...message,
      ...(timestamp !== undefined ? { timestamp } : {}),
      meta: {
        ...message.meta,
        ...(idempotencyKey ? { idempotencyKey } : {}),
      },
    },
    context.graphExecution,
  );

  return {
    persisted: true,
    skipped: false,
    status,
    entry: admittedEntry,
    entries: [admittedEntry],
    bufferPath: getBufferPathForUser(username, 'robot'),
  };
};

export const RobotBufferNode = defineNode({
  id: 'robot_buffer',
  name: 'Robot Buffer',
  category: 'output',
  inputs: [
    { name: 'bridgeRecord', type: 'object', description: 'Structured outbound command or inbound robot lifecycle result' },
  ],
  outputs: [
    { name: 'persisted', type: 'boolean', description: 'Whether the bridge record was appended' },
    { name: 'skipped', type: 'boolean', description: 'Whether the record was intentionally ignored' },
    { name: 'status', type: 'string', description: 'Bridge status attached to the record' },
    { name: 'entries', type: 'array', description: 'Exact entries retained by the buffer' },
    { name: 'bufferPath', type: 'string', description: 'Per-user Robot Buffer path' },
  ],
  properties: {
    recordNoAction: false,
  },
  propertySchemas: {
    recordNoAction: {
      type: 'toggle',
      default: false,
      label: 'Record No-Action Turns',
      description: 'Store Environment turns that produced no robot action.',
    },
  },
  description: 'Persists robot commands and correlated lifecycle feedback through the canonical shared buffer service.',
  execution: {
    activation: 'always',
    requiredInputs: [],
  },
  execute,
});
