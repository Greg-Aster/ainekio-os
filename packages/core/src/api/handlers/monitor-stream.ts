import fs from 'node:fs';
import path from 'node:path';
import type { UnifiedHandler } from '../types.js';
import {
  errorResponse,
  forbiddenResponse,
  streamResponse,
  unauthorizedResponse,
} from '../types.js';
import { getAgentMonitorSnapshot } from '../../agent-monitor.js';
import { isProfileEncrypted, isProfileUnlocked } from '../../encryption.js';
import { subscribeEnvironmentBridgeState } from '../../environment-interface/index.js';
import { subscribeEnvironmentBridgeDiagnostics } from '../../environment-interface/diagnostics.js';
import { systemPaths } from '../../path-builder.js';
import { isProfileLockedError } from '../../profile-sync.js';
import { getQueueManager } from '../../queue/unified-queue-manager.js';
import type { QueueEvent } from '../../queue/types.js';
import { validateSession } from '../../sessions.js';
import { storageClient } from '../../storage-client.js';

const MONITOR_STREAM_HEARTBEAT_MS = 15_000;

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
  if (
    resolved.success
    && resolved.profileRoot
    && isProfileEncrypted(resolved.profileRoot)
    && !isProfileUnlocked(resolved.profileRoot)
  ) {
    return 'Profile is locked. Please unlock with your encryption password.';
  }
  return null;
}

function checkMonitorAccess(username: string, userId: string | undefined, sessionId: string): string | null {
  const session = validateSession(sessionId);
  if (!session || (userId && session.userId !== userId) || session.role !== 'owner') {
    return 'Session expired or revoked';
  }
  return getProfileLockReason(username);
}

export const handleMonitorStream: UnifiedHandler = async (req) => {
  if (
    !req?.user?.isAuthenticated
    || (req.user.role as string) === 'anonymous'
    || typeof req.user.username !== 'string'
    || !req.user.username.trim()
  ) {
    return unauthorizedResponse('Authentication required');
  }

  if (req.user.role !== 'owner') {
    return forbiddenResponse('Owner permission required');
  }

  const sessionId = req.sessionId || req.user.sessionId;
  if (!sessionId) {
    return unauthorizedResponse('Authentication required');
  }
  const session = validateSession(sessionId);
  if (!session || (req.user.userId && session.userId !== req.user.userId) || session.role !== 'owner') {
    return unauthorizedResponse('Session expired or revoked');
  }

  const lockReason = getProfileLockReason(req.user.username);
  if (lockReason) {
    return errorResponse(lockReason, 423);
  }

  const headers = {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  };

  if (req.signal?.aborted) {
    return {
      ...streamResponse((async function* () {})()),
      headers,
    };
  }

  const response = streamResponse(
    streamMonitorUpdates(req.signal, req.user.username, req.user.userId, sessionId),
  );
  return {
    ...response,
    headers,
  };
};

async function* streamMonitorUpdates(
  signal: AbortSignal | undefined,
  username: string,
  userId: string | undefined,
  sessionId: string,
  heartbeatIntervalMs = MONITOR_STREAM_HEARTBEAT_MS,
): AsyncGenerator<string> {
  if (signal?.aborted) return;

  const queue: string[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  let debounceTimer: NodeJS.Timeout | undefined;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  const watchers: fs.FSWatcher[] = [];
  let unsubscribeBridgeState: (() => void) | undefined;
  let unsubscribeBridgeDiagnostics: (() => void) | undefined;
  const queueManager = getQueueManager();
  let queueSubscribed = false;

  const enqueueRaw = (frame: string) => {
    if (closed) return;
    queue.push(frame);
    wake?.();
    wake = undefined;
  };

  const push = (data: Record<string, unknown>) => {
    enqueueRaw(sse(data));
  };

  const clearTimers = () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    if (heartbeatTimer) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    clearTimers();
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

  const sendSnapshot = () => {
    if (closed) return;
    const denial = checkMonitorAccess(username, userId, sessionId);
    if (denial) {
      closeWithError(denial);
      return;
    }
    try {
      const snapshot = getAgentMonitorSnapshot();

      push({
        type: 'snapshot',
        ...snapshot,
        agents: snapshot.runningAgents,
      });
    } catch (error) {
      if (isProfileLockedError(error)) {
        closeWithError((error as Error).message);
        return;
      }
      console.error('Error computing agent monitor snapshot:', error);
      push({ type: 'error', error: 'Agent monitor snapshot unavailable' });
    }
  };

  const scheduleSnapshot = () => {
    if (closed) return;
    // Coalesce updates without waiting for the robot's telemetry to become idle.
    if (debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      sendSnapshot();
    }, 100);
  };

  const scheduleHeartbeat = () => {
    if (closed || heartbeatIntervalMs <= 0) return;
    heartbeatTimer = setTimeout(() => {
      heartbeatTimer = undefined;
      if (closed) return;
      const denial = checkMonitorAccess(username, userId, sessionId);
      if (denial) {
        closeWithError(denial);
        return;
      }
      enqueueRaw(': heartbeat\n\n');
      scheduleHeartbeat();
    }, heartbeatIntervalMs);
    heartbeatTimer.unref?.();
  };

  const queueListener = (event: QueueEvent) => {
    if (event.type !== 'task_output') scheduleSnapshot();
  };

  const watchPath = (target: string, options: fs.WatchOptions = {}, filenames?: string[]) => {
    try {
      if (!fs.existsSync(target)) return;
      const watcher = fs.watch(target, options, (_event, filename) => {
        if (!filenames || filename === null || filenames.includes(filename.toString())) scheduleSnapshot();
      });
      watcher.on('error', error => {
        console.error('[monitor/stream] Watcher error:', target, error);
        push({ type: 'error', error: 'Agent monitor watcher failed' });
      });
      watchers.push(watcher);
    } catch (error) {
      console.warn('[monitor/stream] Watch failed:', target, (error as Error).message);
      push({ type: 'error', error: 'Agent monitor watch failed' });
    }
  };

  try {
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) return;

    const initialDenial = checkMonitorAccess(username, userId, sessionId);
    if (initialDenial) {
      closeWithError(initialDenial);
    } else {
      push({ type: 'connected' });
      unsubscribeBridgeState = subscribeEnvironmentBridgeState(scheduleSnapshot);
      unsubscribeBridgeDiagnostics = subscribeEnvironmentBridgeDiagnostics(scheduleSnapshot);
      queueManager.addEventListener(queueListener);
      queueSubscribed = true;

      watchPath(path.join(systemPaths.logs, 'agents'));
      watchPath(path.join(systemPaths.run, 'locks'));
      // Watch directories so atomic config replacement keeps the subscription alive.
      watchPath(systemPaths.etc, {}, ['agents.json', 'services.json']);
      watchPath(systemPaths.agents, { recursive: true });
      watchPath(path.join(systemPaths.brain, 'services'), { recursive: true });
      sendSnapshot();
      scheduleHeartbeat();
    }

    while (!closed || queue.length > 0) {
      if (queue.length === 0) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        continue;
      }
      if (signal?.aborted) return;
      yield queue.shift()!;
    }
  } finally {
    clearTimers();
    try { unsubscribeBridgeState?.(); } catch {}
    try { unsubscribeBridgeDiagnostics?.(); } catch {}
    if (queueSubscribed) {
      try { queueManager.removeEventListener(queueListener); } catch {}
    }
    for (const watcher of watchers) {
      try { watcher.close(); } catch {}
    }
    watchers.length = 0;
    try { signal?.removeEventListener('abort', onAbort); } catch {}
    close();
  }
}
