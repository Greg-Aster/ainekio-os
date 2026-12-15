import fs from 'node:fs';
import path from 'node:path';
import type { UnifiedHandler } from '../types.js';
import {
  badRequestResponse,
  errorResponse,
  forbiddenResponse,
  streamResponse,
  unauthorizedResponse,
} from '../types.js';
import { getBufferNotificationPath, getBufferPathForUser, loadBufferForUser, type ConversationBuffer } from '../../conversation-buffer.js';
import { openExecutionStore } from '../../durable-execution/storage.js';
import { isProfileEncrypted, isProfileUnlocked } from '../../encryption.js';
import { eventBus } from '../../infrastructure/event-bus/client.js';
import { isProfileLockedError } from '../../profile-sync.js';
import { validateSession } from '../../sessions.js';
import { storageClient } from '../../storage-client.js';

type BufferMode = 'conversation' | 'inner' | 'system' | 'robot' | 'terminal';

const BUFFER_STREAM_HEARTBEAT_MS = 25_000;
const MAX_REPLAYED_CONVERSATION_FEED_ITEMS = 20;
const MAX_REPLAYED_CONVERSATION_FEED_SCAN = 60;

function loadRecentCommittedConversationFeedMessages(
  username: string,
  conversationBuffer: ConversationBuffer,
): Array<Record<string, unknown>> {
  const executionsDb = storageClient.resolvePath({
    username,
    category: 'state',
    subcategory: 'sessions',
    relativePath: 'executions.sqlite',
  });
  if (!executionsDb.success || !executionsDb.path || executionsDb.usingFallback || !fs.existsSync(executionsDb.path)) {
    return [];
  }

  let clearedBeforeMs = 0;
  const bufferPath = getBufferPathForUser(username, 'conversation');
  if (conversationBuffer.messages.length === 0 && bufferPath && fs.existsSync(bufferPath)) {
    const parsed = Date.parse(conversationBuffer.lastUpdated);
    if (Number.isFinite(parsed)) {
      clearedBeforeMs = parsed;
    }
  } else if (conversationBuffer.messages.length >= 20) {
    const oldestVisible = Number(conversationBuffer.messages[0]?.timestamp ?? 0);
    if (Number.isFinite(oldestVisible) && oldestVisible > 0) {
      clearedBeforeMs = oldestVisible;
    }
  }

  let store: ReturnType<typeof openExecutionStore> | undefined;
  try {
    store = openExecutionStore(username);
    const collected: Array<Record<string, unknown>> = [];
    let scanned = 0;
    for (const record of store.iterate(username, true)) {
      if (++scanned > MAX_REPLAYED_CONVERSATION_FEED_SCAN) break;
      if (record.cancelledAt !== null || record.status === 'failed' || record.status === 'cancelled') continue;
      for (const effect of store.dispatches(record.executionId)) {
        if (effect.kind !== 'conversation_feed' || effect.status !== 'completed') continue;
        const payload = effect.payload as {
          content?: unknown;
          timestamp?: unknown;
          cognitiveMode?: unknown;
          idempotencyKey?: unknown;
        } | null;
        const content = typeof payload?.content === 'string' ? payload.content : '';
        const timestamp = typeof payload?.timestamp === 'number' && Number.isFinite(payload.timestamp)
          ? payload.timestamp
          : record.createdAt;
        if (!content.trim() || !Number.isFinite(timestamp) || timestamp <= clearedBeforeMs) continue;
        const idempotencyKey = typeof payload?.idempotencyKey === 'string' && payload.idempotencyKey.trim()
          ? payload.idempotencyKey.trim()
          : effect.effectId;
        collected.push({
          role: 'assistant',
          content,
          timestamp,
          meta: {
            liveConversation: true,
            idempotencyKey,
            executionId: record.executionId,
            source: 'stream_writer',
            ...(typeof payload?.cognitiveMode === 'string' && payload.cognitiveMode
              ? { cognitiveMode: payload.cognitiveMode }
              : {}),
          },
        });
      }
      if (collected.length >= MAX_REPLAYED_CONVERSATION_FEED_ITEMS) break;
    }
    return collected
      .sort((a, b) => Number(a.timestamp || 0) - Number(b.timestamp || 0))
      .slice(-MAX_REPLAYED_CONVERSATION_FEED_ITEMS);
  } catch (error) {
    if (isProfileLockedError(error)) {
      throw error;
    }
    return [];
  } finally {
    store?.close();
  }
}

function isBufferMode(value: string): value is BufferMode {
  return value === 'conversation' || value === 'inner' || value === 'system' || value === 'robot' || value === 'terminal';
}

function sse(data: Record<string, unknown>): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

function getProfileLockReason(username: string): string | null {
  const status = storageClient.status(username);
  if (!status.available && status.error && isProfileLockedError(new Error(status.error))) {
    return status.error;
  }
  const resolved = storageClient.resolveProfileRoot(username);
  if (!resolved.success && resolved.error && isProfileLockedError(new Error(resolved.error))) {
    return resolved.error;
  }
  if (resolved.success && resolved.profileRoot && isProfileEncrypted(resolved.profileRoot) && !isProfileUnlocked(resolved.profileRoot)) {
    return 'Profile is locked. Please unlock with your encryption password.';
  }
  return null;
}

export const handleBufferStream: UnifiedHandler = async (req) => {
  if (!req.user.isAuthenticated) {
    return unauthorizedResponse('Not authenticated. Please refresh the page and log in.');
  }

  const modes = [...new Set(req.query?.mode?.split(',') ?? [])];
  if (!modes.length || !modes.every(isBufferMode)) {
    return badRequestResponse('mode query param required (conversation|inner|system|robot|terminal, comma-separated)');
  }

  if (modes.includes('terminal') && req.user.role !== 'owner') {
    return forbiddenResponse('Owner role required for terminal buffer stream');
  }

  if (req.user.role === 'guest') {
    return forbiddenResponse('Guest sessions cannot subscribe to persistent buffer streams');
  }

  const sessionId = req.sessionId || req.user.sessionId;
  if (sessionId && !validateSession(sessionId)) {
    return unauthorizedResponse('Session expired or revoked');
  }

  const lockReason = getProfileLockReason(req.user.username);
  if (lockReason) {
    return errorResponse(lockReason, 423);
  }

  const response = streamResponse(streamBufferUpdates(req.signal, req.user.username, modes, sessionId));
  return { ...response, headers: { ...response.headers, 'X-Accel-Buffering': 'no' } };
};

async function* streamBufferUpdates(
  signal: AbortSignal | undefined,
  username: string,
  modes: BufferMode[],
  sessionId?: string,
  heartbeatIntervalMs = BUFFER_STREAM_HEARTBEAT_MS,
): AsyncGenerator<string> {
  const queue: string[] = [];
  const watchers: fs.FSWatcher[] = [];
  const timers = new Map<BufferMode, NodeJS.Timeout>();
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let wake: (() => void) | undefined;
  let closed = false;
  let unsubscribeLive: (() => void) | undefined;

  const enqueueRaw = (frame: string) => {
    if (closed) return;
    queue.push(frame);
    wake?.();
    wake = undefined;
  };
  const push = (data: Record<string, unknown>) => {
    enqueueRaw(sse(data));
  };
  const close = () => {
    if (closed) return;
    closed = true;
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    for (const watcher of watchers) {
      try {
        watcher.close();
      } catch {
        // Always complete stream cleanup even if a watcher close throws.
      }
    }
    watchers.length = 0;
    try {
      unsubscribeLive?.();
    } catch {
      // Ignore unsubscribe failure during teardown.
    }
    unsubscribeLive = undefined;
    wake?.();
    wake = undefined;
  };
  const onAbort = () => {
    queue.length = 0;
    close();
  };
  const closeWithError = (error: string) => {
    push({ type: 'error', error });
    close();
  };
  const checkStreamAccess = (): string | null => {
    if (sessionId && !validateSession(sessionId)) {
      return 'Session expired or revoked';
    }
    return getProfileLockReason(username);
  };
  const report = (mode: BufferMode, error: unknown) => {
    console.error(`[buffer-stream] ${mode}:`, error);
    push({ type: 'error', mode, error: (error as Error).message });
  };
  const sendUpdate = (mode: BufferMode): ConversationBuffer | null => {
    if (closed) return null;
    const denial = checkStreamAccess();
    if (denial) {
      closeWithError(denial);
      return null;
    }
    try {
      const buffer = loadBufferForUser(username, mode);
      const messages = (buffer.messages || [])
        .filter((msg: any) => !msg.meta?.summaryMarker)
        .map((msg: any) => ({
          role: msg.role,
          content: msg.content,
          ...(msg.timestamp !== undefined ? { timestamp: msg.timestamp } : {}),
          meta: msg.meta,
        }));
      push({ type: 'update', mode, messages, lastUpdated: buffer.lastUpdated });
      return buffer;
    } catch (error) {
      if (isProfileLockedError(error)) {
        closeWithError((error as Error).message);
        return null;
      }
      report(mode, error);
      return null;
    }
  };

  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    if (signal?.aborted) return;

    const initialDenial = checkStreamAccess();
    if (initialDenial) {
      closeWithError(initialDenial);
    } else {
      if (modes.includes('conversation')) {
        unsubscribeLive = eventBus.subscribe(event => {
          if (closed) return;
          if (event.event === 'conversation.feed' && event.data?.username === username) {
            const denial = checkStreamAccess();
            if (denial) {
              closeWithError(denial);
              return;
            }
            push({ type: 'conversation', message: event.data.message });
          } else if (event.event === 'conversation.activity' && event.data?.username === username) {
            const denial = checkStreamAccess();
            if (denial) {
              closeWithError(denial);
              return;
            }
            push({ type: 'activity', activity: event.data.activity });
          }
        });
      }

      const modesByDir = new Map<string, Map<string, BufferMode>>();
      const readyModes: BufferMode[] = [];
      for (const mode of modes) {
        try {
          const notifyPath = getBufferNotificationPath(username, mode);
          const notifyDir = path.dirname(notifyPath);
          const notifyFile = path.basename(notifyPath);
          let fileToMode = modesByDir.get(notifyDir);
          if (!fileToMode) {
            fileToMode = new Map<string, BufferMode>();
            modesByDir.set(notifyDir, fileToMode);
          }
          fileToMode.set(notifyFile, mode);
          readyModes.push(mode);
        } catch (error) {
          report(mode, error);
        }
      }

      for (const [notifyDir, fileToMode] of modesByDir.entries()) {
        try {
          fs.mkdirSync(notifyDir, { recursive: true });
          const watcher = fs.watch(notifyDir, (_eventType, filename) => {
            if (closed) return;
            const scheduleMode = (targetMode: BufferMode) => {
              clearTimeout(timers.get(targetMode));
              timers.set(targetMode, setTimeout(() => {
                timers.delete(targetMode);
                sendUpdate(targetMode);
              }, 100));
            };
            const name = typeof filename === 'string'
              ? filename
              : filename
                ? String(filename)
                : '';
            if (!name) {
              for (const targetMode of fileToMode.values()) {
                scheduleMode(targetMode);
              }
              return;
            }
            const matchedMode = fileToMode.get(name);
            if (matchedMode) {
              scheduleMode(matchedMode);
            }
          });
          watchers.push(watcher);
          watcher.on('error', error => {
            for (const targetMode of fileToMode.values()) {
              report(targetMode, error);
            }
          });
        } catch (error) {
          for (const targetMode of fileToMode.values()) {
            report(targetMode, error);
          }
        }
      }

      for (const mode of readyModes) {
        if (closed) break;
        push({ type: 'connected', mode });
        const loadedBuffer = sendUpdate(mode);
        if (mode === 'conversation' && loadedBuffer && !closed) {
          try {
            for (const message of loadRecentCommittedConversationFeedMessages(username, loadedBuffer)) {
              push({ type: 'conversation', message });
            }
          } catch (error) {
            if (isProfileLockedError(error)) {
              closeWithError((error as Error).message);
              break;
            }
          }
        }
      }

      if (!closed && heartbeatIntervalMs > 0) {
        heartbeatTimer = setInterval(() => {
          if (closed) return;
          const denial = checkStreamAccess();
          if (denial) {
            closeWithError(denial);
            return;
          }
          enqueueRaw(': keepalive\n\n');
        }, heartbeatIntervalMs);
        heartbeatTimer.unref?.();
      }
    }

    while (!closed || queue.length > 0) {
      while (queue.length > 0) {
        if (signal?.aborted) return;
        yield queue.shift()!;
      }
      if (!closed) {
        await new Promise<void>(resolve => { wake = resolve; });
      }
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    close();
  }
}
