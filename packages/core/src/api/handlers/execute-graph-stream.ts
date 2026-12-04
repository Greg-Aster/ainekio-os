/**
 * Streaming Execute Graph API Handler
 *
 * POST execute a cognitive graph with SSE streaming of node execution status.
 * Lightweight event emission - doesn't affect execution performance.
 */

import type { UnifiedHandler, UnifiedUser } from '../types.js';
import {
  errorResponse,
  forbiddenResponse,
  streamResponse,
  unauthorizedResponse,
} from '../types.js';
import type { ExecutionEvent } from '../../graph-executor.js';
import { collectNodeOutputs, extractGraphOutput, listSkippedNodes, namedSse, runGraph } from '../../graph-runtime.js';
import { hasActiveGraphWorkScope, withGraphWork } from '../../durable-execution/runtime.js';
import { getQueueManager } from '../../queue/unified-queue-manager.js';
import { isProfileEncrypted, isProfileUnlocked } from '../../encryption.js';
import { isProfileLockedError } from '../../profile-sync.js';
import { validateSession } from '../../sessions.js';
import { storageClient } from '../../storage-client.js';
import { beginTTSUserTurn } from '../../tts/delivery-queue.js';

const STREAM_HEARTBEAT_MS = 15_000;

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

function safeStreamErrorMessage(error: unknown, fallback: string): string {
  if (isProfileLockedError(error)) return (error as Error).message;
  const err = error as NodeJS.ErrnoException | null | undefined;
  const message = typeof err?.message === 'string' ? err.message.trim() : '';
  if (!message) return fallback;
  if (
    typeof err?.code === 'string'
    || /\b(?:ENOENT|EISDIR|ENOTDIR|EACCES|EPERM|EEXIST|ENOSPC|EMFILE|ECONNREFUSED|ETIMEDOUT|SQLITE_[A-Z_]+)\b/.test(message)
    || /(?:^|[\s'"(])(?:\/[a-zA-Z0-9._-]+){2,}/.test(message)
    || /[A-Za-z]:\\/.test(message)
    || /\n\s*at\s+/.test(message)
  ) {
    return fallback;
  }
  return message;
}

/**
 * Format SSE message
 */
function formatSSE(event: string, data: any): string {
  return namedSse(event, data);
}

/**
 * POST /api/execute-graph-stream - Execute a cognitive graph with streaming status
 *
 * Returns SSE stream with events:
 * - node_start: { nodeId, nodeType }
 * - node_complete: { nodeId, durationMs }
 * - node_skip: { nodeId, reason }
 * - node_error: { nodeId, error, durationMs }
 * - graph_complete: { response, duration }
 * - graph_waiting: { response, status, executionId, durationMs }
 * - graph_error: { error }
 */
async function executeGraphWithEvents(
  graph: any,
  sessionId: string,
  userMessage: string | undefined,
  user: Pick<UnifiedUser, 'userId' | 'username' | 'role'>,
  onEvent: (chunk: string) => void,
  signal?: AbortSignal,
): Promise<void> {
  const startTime = Date.now();
  try {
    const ttsGeneration = user.username && userMessage?.trim()
      ? beginTTSUserTurn(user.username, 'user-input')?.generation
      : undefined;

    if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) {
      onEvent(formatSSE('graph_error', { error: 'Invalid graph structure' }));
      return;
    }

    console.log('[execute-graph-stream] Starting streaming execution:', {
      nodeCount: graph.nodes.length,
      sessionId,
      username: user.username,
    });

    // Event handler that streams to client
    const eventHandler = (event: ExecutionEvent) => {
      switch (event.type) {
        case 'node_start':
          onEvent(formatSSE('node_start', {
            nodeId: event.nodeId,
            nodeType: event.data?.nodeType,
            iteration: event.data?.iteration,
            timestamp: event.timestamp,
          }));
          break;

        case 'node_complete':
          onEvent(formatSSE('node_complete', {
            nodeId: event.nodeId,
            durationMs: event.data?.durationMs,
            iteration: event.data?.iteration,
            timestamp: event.timestamp,
          }));
          break;

        case 'node_reasoning':
        case 'node_tool_call':
        case 'node_tool_result':
        case 'node_progress':
          onEvent(formatSSE(event.type, {
            nodeId: event.nodeId,
            ...event.data,
            timestamp: event.timestamp,
          }));
          break;

        case 'node_skip':
          onEvent(formatSSE('node_skip', {
            nodeId: event.nodeId,
            reason: event.data?.reason,
            timestamp: event.timestamp,
          }));
          break;

        case 'node_error':
          onEvent(formatSSE('node_error', {
            nodeId: event.nodeId,
            error: safeStreamErrorMessage(
              event.data?.error instanceof Error ? event.data.error : new Error(String(event.data?.error || '')),
              'Node execution failed',
            ),
            durationMs: event.data?.durationMs,
            timestamp: event.timestamp,
          }));
          break;

        case 'graph_complete':
          // Don't send here - we'll send with response after getGraphOutput
          break;

        case 'graph_error':
          // The returned state or thrown runtime error is reported once below.
          break;
      }
    };

    // Execute the graph with streaming events under a critical-priority local-llm lease
    const interactiveLease = hasActiveGraphWorkScope()
      ? null
      : await getQueueManager().acquireInteractiveLease({
          username: user.username || 'anonymous',
          sessionId,
          mode: 'execute-graph-stream',
          signal,
        });
    let graphState;
    try {
      const execRun = () => runGraph({
        graph,
        context: {
          sessionId,
          userMessage,
          username: user.username,
          userId: user.userId,
          role: user.role,
          environment: 'server',
          ttsGeneration,
        },
        eventHandler,
        signal,
      });
      graphState = interactiveLease
        ? await withGraphWork(interactiveLease.task, interactiveLease.attachExecution, execRun)
        : await execRun();
      interactiveLease?.release(graphState.status !== 'failed' && !graphState.error, graphState.error?.message);
    } catch (runErr) {
      interactiveLease?.release(false, runErr instanceof Error ? runErr.message : String(runErr));
      throw runErr;
    }
    if (graphState.status === 'failed' || graphState.error) {
      throw graphState.error ?? new Error('Graph execution failed');
    }

    const durationMs = Date.now() - startTime;

    // Extract the final output
    const output = extractGraphOutput(graphState);
    const response = output?.response || output?.output || null;

    // Build node outputs map for display nodes (output_viewer, etc.)
    const nodeOutputs = collectNodeOutputs(graphState);
    const skippedNodes = listSkippedNodes(graphState);

    // End this stream without labelling a persisted wait as task completion.
    onEvent(formatSSE(graphState.status === 'waiting' ? 'graph_waiting' : 'graph_complete', {
      response,
      durationMs,
      status: graphState.status,
      executionId: graphState.executionId,
      nodeOutputs,
      skippedNodes,
    }));

    console.log('[execute-graph-stream] Streaming execution returned:', {
      status: graphState.status,
      durationMs,
      hasResponse: !!response,
    });

  } catch (error: any) {
    console.error('[execute-graph-stream] Streaming execution failed:', error);
    onEvent(formatSSE('graph_error', {
      error: safeStreamErrorMessage(error, 'Graph execution failed'),
    }));
  }
}

/** Disconnect ends observation; the existing durable graph owner retains admitted work. */
export const handleExecuteGraphStream: UnifiedHandler = async (req) => {
  if (
    !req?.user?.isAuthenticated
    || (req.user.role as string) === 'anonymous'
    || typeof req.user.username !== 'string'
    || !req.user.username.trim()
    || req.user.username.trim() === 'anonymous'
  ) {
    return unauthorizedResponse('Authentication required');
  }

  if (req.user.role !== 'owner') {
    return forbiddenResponse('Owner role required');
  }

  const hasExplicitSession = req.sessionId !== undefined || req.user.sessionId !== undefined;
  const authSessionId = req.sessionId ?? req.user.sessionId;
  if (hasExplicitSession) {
    if (typeof authSessionId !== 'string' || !authSessionId.trim()) {
      return unauthorizedResponse('Session expired or revoked');
    }
    const session = validateSession(authSessionId);
    if (!session || (req.user.userId && session.userId !== req.user.userId) || session.role !== 'owner') {
      return unauthorizedResponse('Session expired or revoked');
    }
  }

  const username = req.user.username.trim();
  const lockReason = getProfileLockReason(username);
  if (lockReason) {
    return errorResponse(lockReason, 423);
  }

  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : null;
  const graph = body?.graph;
  const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : '';
  const userMessage = typeof body?.userMessage === 'string' ? body.userMessage : undefined;

  if (
    !graph
    || typeof graph !== 'object'
    || Array.isArray(graph)
    || !Array.isArray(graph.nodes)
    || !Array.isArray(graph.edges)
  ) {
    return errorResponse('Invalid graph structure', 400);
  }

  const rawHeartbeatMs = req.metadata?.streamHeartbeatMs;
  const heartbeatIntervalMs = typeof rawHeartbeatMs === 'number' && rawHeartbeatMs > 0
    ? rawHeartbeatMs
    : STREAM_HEARTBEAT_MS;

  const checkAccess = (): string | null => {
    if (hasExplicitSession && typeof authSessionId === 'string') {
      const session = validateSession(authSessionId);
      if (!session || (req.user.userId && session.userId !== req.user.userId) || session.role !== 'owner') {
        return 'Session expired or revoked';
      }
    }
    return getProfileLockReason(username);
  };

  async function* events(): AsyncGenerator<string> {
    const pending: string[] = [];
    let wake: (() => void) | undefined;
    let closed = false;
    let revoked = false;
    let completed = false;
    let heartbeatTimer: NodeJS.Timeout | undefined;
    const securityAbortController = typeof AbortController === 'function' ? new AbortController() : undefined;

    const clearHeartbeat = () => {
      if (heartbeatTimer) {
        clearTimeout(heartbeatTimer);
        heartbeatTimer = undefined;
      }
    };

    const closeOnDisconnect = () => {
      closed = true;
      clearHeartbeat();
      pending.length = 0;
      wake?.();
      wake = undefined;
    };

    const closeOnRevocation = (reason: string) => {
      if (closed || revoked) return;
      revoked = true;
      clearHeartbeat();
      if (securityAbortController && !securityAbortController.signal.aborted) {
        const abortErr = new Error(reason);
        abortErr.name = 'AbortError';
        securityAbortController.abort(abortErr);
      }
      pending.push(formatSSE('graph_error', { error: reason }));
      wake?.();
      wake = undefined;
    };

    const scheduleHeartbeat = () => {
      if (closed || revoked || completed || heartbeatIntervalMs <= 0) return;
      heartbeatTimer = setTimeout(() => {
        heartbeatTimer = undefined;
        if (closed || revoked || completed) return;
        const denial = checkAccess();
        if (denial) {
          closeOnRevocation(denial);
          return;
        }
        pending.push(': heartbeat\n\n');
        wake?.();
        wake = undefined;
        scheduleHeartbeat();
      }, heartbeatIntervalMs);
      heartbeatTimer.unref?.();
    };

    req.signal?.addEventListener('abort', closeOnDisconnect, { once: true });
    try {
      if (req.signal?.aborted) return;

      const initialDenial = checkAccess();
      if (initialDenial) {
        yield formatSSE('graph_error', { error: initialDenial });
        return;
      }

      scheduleHeartbeat();

      const execution = executeGraphWithEvents(
        graph,
        sessionId,
        userMessage,
        { ...req.user, username },
        chunk => {
          if (closed || revoked) return;
          pending.push(chunk);
          wake?.();
          wake = undefined;
        },
        securityAbortController?.signal,
      ).finally(() => {
        completed = true;
        clearHeartbeat();
        wake?.();
        wake = undefined;
      });

      while (!closed) {
        while (pending.length && !closed) {
          yield pending.shift()!;
        }
        if (revoked) break;
        if (completed) {
          await execution;
          break;
        }
        if (!closed) {
          await new Promise<void>(resolve => { wake = resolve; });
        }
      }
    } finally {
      clearHeartbeat();
      req.signal?.removeEventListener('abort', closeOnDisconnect);
      closeOnDisconnect();
    }
  }

  const response = streamResponse(events());
  return {
    ...response,
    headers: {
      ...response.headers,
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    },
  };
};
