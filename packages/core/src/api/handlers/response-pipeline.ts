import type { ResponseEntryReference } from '../../cognitive-graph-contract.js';
/**
 * Response Pipeline API Handler
 *
 * Handles card-based responses through a dedicated, focused pipeline.
 * Unlike full conversation modes, this uses a focused seven-node graph:
 *   Card Input → Context → LLM → Action Router → Response Context
 *   → Conversation Buffer → Conversation Memory Saver
 *
 * Key differences from /api/persona_chat:
 * - No memory search (loads only card context)
 * - No conversation buffer loading
 * - Single-pass LLM (no iterative refinement)
 * - Card-type-specific prompts
 * - Separate response buffer for multi-turn tracking
 * - Uses a card-specific response buffer while canonical conversation nodes own
 *   short- and long-term conversation persistence
 */

import type { UnifiedRequest, UnifiedResponse, UnifiedUser } from '../types.js';
import {
  canWriteMemory as modeAllowsMemoryWrites,
  loadCognitiveMode,
  type CognitiveModeId,
} from '../../cognitive-mode.js';
import {
  cognitiveGraphPath,
  getFirstFailedNode,
  listFailedNodes,
  loadGraphFile,
  requireGraphNodeOutput,
  findResponseEntryReference,
  runGraph,
  sseData,
  type CachedGraphEntry,
} from '../../graph-runtime.js';
import type { SvelteFlowGraph } from '../../cognitive-graph-schema.js';
import type { GraphExecutionState } from '../../graph-executor.js';
import type { NodeExecutionContext } from '../../nodes/types.js';
import { isProfileEncrypted, isProfileUnlocked } from '../../encryption.js';
import { isProfileLockedError } from '../../profile-sync.js';
import { validateSession } from '../../sessions.js';
import { storageClient } from '../../storage-client.js';
import { beginTTSUserTurn } from '../../tts/delivery-queue.js';

const STREAM_HEARTBEAT_MS = 15_000;

// ============================================================================
// Types
// ============================================================================

export interface ResponsePipelineRequest {
  /** User's response message */
  message: string;
  /** Type of card being responded to */
  cardType: string;
  /** Card metadata (desireId, questionId, content, etc.) */
  cardData: {
    desireId?: string;
    questionId?: string;
    content?: string;
    desireTitle?: string;
    [key: string]: unknown;
  };
  /** Existing response buffer ID for multi-turn */
  responseBufferId?: string;
  /** Session ID */
  sessionId: string;
  /** Speech generation captured when this user turn was admitted. */
  ttsGeneration?: number;
}

export interface ResponsePipelineResult {
  success: boolean;
  response?: string;
  responseBufferId?: string;
  actionTaken?: string;
  pipelineTriggered?: boolean;
  nextStatus?: string;
  error?: string;
  errorDetails?: string;
  suggestion?: string;
  failedNode?: string | null;
  failedNodes?: Array<{ nodeId: string; error: string }>;
  executionTimeMs?: number;
}

export interface StreamResponsePipelineOptions {
  sessionId?: string;
  userId?: string;
  heartbeatIntervalMs?: number;
}

export const RESPONSE_PIPELINE_CARD_TYPES = [
  'curiosity_response',
  'desire_rejection',
  'clarifying_questions',
  'desire_plan',
] as const;

const RESPONSE_PIPELINE_CARD_TYPE_SET = new Set<string>(RESPONSE_PIPELINE_CARD_TYPES);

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

export function validateResponsePipelineRequest(request: ResponsePipelineRequest): string | null {
  if (!request.message || typeof request.message !== 'string' || !request.message.trim()) {
    return 'Message is required';
  }
  if (!request.cardType || typeof request.cardType !== 'string') {
    return 'Card type is required';
  }
  if (!RESPONSE_PIPELINE_CARD_TYPE_SET.has(request.cardType)) {
    return `Unsupported response pipeline card type: ${request.cardType}`;
  }
  if (!request.cardData || typeof request.cardData !== 'object' || Array.isArray(request.cardData)) {
    return 'Card data is required';
  }
  if (request.cardType === 'curiosity_response') {
    if (typeof request.cardData.questionId !== 'string' || !request.cardData.questionId.trim()) {
      return 'Curiosity response requires a questionId';
    }
  } else if (typeof request.cardData.desireId !== 'string' || !request.cardData.desireId.trim()) {
    return `${request.cardType} requires a desireId`;
  }
  if (typeof request.sessionId !== 'string' || !request.sessionId.trim()) {
    return 'Session ID is required';
  }
  return null;
}

export function buildResponsePipelineExecutionContext(
  request: ResponsePipelineRequest,
  username: string,
  cognitiveMode: CognitiveModeId,
  signal?: AbortSignal,
  userRole?: UnifiedUser['role'],
): NodeExecutionContext {
  return {
    sessionId: request.sessionId.trim(),
    userMessage: request.message.trim(),
    userId: username,
    username,
    userRole,
    cardType: request.cardType,
    cardData: request.cardData,
    responseBufferId: request.responseBufferId,
    cognitiveMode,
    allowMemoryWrites: modeAllowsMemoryWrites(cognitiveMode),
    recordPersonaMemory: true,
    environment: 'server',
    ttsGeneration: request.ttsGeneration,
    abortSignal: signal,
  };
}

// ============================================================================
// Graph Loading
// ============================================================================

const graphCache: Record<string, CachedGraphEntry | null> = {};

/**
 * Load the unified interactive/card-response graph with caching
 */
async function loadResponsePipelineGraph(): Promise<SvelteFlowGraph | null> {
  const loaded = await loadGraphFile(cognitiveGraphPath('dual-mode.json'), {
    cache: graphCache,
    cacheKey: 'dual-mode',
    logPrefix: '[response-pipeline]',
  });
  return loaded?.graph ?? null;
}

// ============================================================================
// Error Suggestion Helper
// ============================================================================

/**
 * Generate actionable error suggestions based on error type and failed node
 */
function getErrorSuggestion(error: string, failedNode: string | null): string {
  // Big Brother provider errors
  if (error.includes('Big Brother') || error.includes('Claude') || error.includes('claude_cli')) {
    return 'The selected Big Brother provider may have crashed or become unresponsive. Try:\n• Check the visible Big Brother terminal for errors\n• Close the terminal tab to cancel the process\n• Send the request again';
  }

  // Node-specific failures
  if (failedNode === 'card_input') {
    return 'Failed to parse card input. Try:\n• Refresh the page\n• Check if the card data is valid\n• Report this issue if it persists';
  }

  if (failedNode === 'card_context_loader') {
    return 'Failed to load card context. Try:\n• Refresh the page\n• Check if the card still exists\n• Verify your profile storage is accessible\n• Check file permissions on your profile directory';
  }

  if (failedNode === 'response_llm') {
    return 'LLM generation failed. Try:\n• Check if the selected backend is running\n• Verify models are loaded (check Settings → Backend)\n• Check Big Brother status in the terminal\n• Try using a different model\n• Check system resources (CPU/Memory)';
  }

  if (failedNode === 'response_action_router') {
    return 'Failed to update desire status. Try:\n• Check profile storage permissions\n• Verify desire file exists and is not corrupted\n• Check disk space\n• Try refreshing the desire in the UI';
  }

  if (failedNode === 'response_context_writer' || failedNode === 'conversation_buffer') {
    return 'Failed to save response. Try:\n• Check disk space\n• Verify profile storage is writable\n• Check file permissions\n• Look for file system errors in logs';
  }

  // LLM/Model errors
  if (error.includes('model') || error.includes('ollama')) {
    return 'Model or LLM backend issue. Try:\n• Check if your LLM backend is running (Settings → Backend)\n• Verify the model is loaded\n• Try switching to a different model\n• Restart your LLM backend';
  }

  // Memory/Resource errors
  if (error.includes('memory') || error.includes('out of memory') || error.includes('OOM')) {
    return 'System resource issue. Try:\n• Close other applications to free memory\n• Use a smaller model\n• Restart the LLM backend\n• Check system resource usage';
  }

  // File system errors
  if (error.includes('ENOENT') || error.includes('file not found') || error.includes('cannot find')) {
    return 'File not found. Try:\n• Refresh the page\n• Check if your profile storage is mounted/accessible\n• Verify file permissions\n• Check if the desire or card was deleted';
  }

  if (error.includes('EACCES') || error.includes('permission denied')) {
    return 'Permission denied. Try:\n• Check file permissions on your profile directory\n• Ensure the server has write access\n• Check if files are locked by another process';
  }

  // Network/Connection errors
  if (error.includes('connect') || error.includes('ECONNREFUSED') || error.includes('timeout')) {
    return 'Connection issue. Try:\n• Check if the backend server is running\n• Verify network connectivity\n• Restart the backend service\n• Check firewall settings';
  }

  // Generic fallback
  return 'An unexpected error occurred. Try:\n• Check the terminal/console for detailed error logs\n• Refresh the page\n• Restart the server\n• Report this issue with logs if it persists';
}

function failedNodeType(graphState: GraphExecutionState, nodeId: string | null): string | null {
  return nodeId ? graphState.nodes.get(nodeId)?.definition?.type || nodeId : null;
}

export function extractResponsePipelineResult(
  graphState: GraphExecutionState,
  graph: SvelteFlowGraph,
): Omit<ResponsePipelineResult, 'success' | 'executionTimeMs'> & { responseEntry?: ResponseEntryReference } {
  if (graphState.status !== 'completed' || graphState.error) {
    const failed = listFailedNodes(graphState);
    const detail = failed.map(node => `${node.nodeId}: ${node.error}`).join('; ');
    throw graphState.error ?? new Error(detail || `Response pipeline graph ended with status ${graphState.status}`);
  }

  const action = requireGraphNodeOutput(graphState, 'response_action_router');
  const responseContext = requireGraphNodeOutput(graphState, 'response_context_writer');
  const conversation = requireGraphNodeOutput(graphState, 'conversation_buffer');
  const memory = requireGraphNodeOutput(graphState, 'memory_capture');

  const response = typeof action.response === 'string' ? action.response.trim() : '';
  const responseBufferId = typeof responseContext.responseBufferId === 'string'
    ? responseContext.responseBufferId.trim()
    : '';
  const actionTaken = typeof action.actionTaken === 'string' ? action.actionTaken.trim() : '';

  if (!response) throw new Error('Response Action Router produced no response');
  if (!responseBufferId) throw new Error('Response Context Writer produced no response buffer ID');
  if (responseContext.persisted !== true || responseContext.exchangeCount !== 2) {
    throw new Error('Response Context Writer did not persist the complete card exchange');
  }
  if (conversation.persisted !== true || conversation.messageCount !== 2) {
    throw new Error('Conversation Buffer did not persist the complete user/assistant exchange');
  }
  if (memory.saved !== true || memory.savedCount !== conversation.messageCount) {
    throw new Error('Conversation Memory Saver did not persist every admitted conversation entry');
  }
  if (!actionTaken) throw new Error('Response Action Router produced no action receipt');
  if (typeof action.pipelineTriggered !== 'boolean') {
    throw new Error('Response Action Router produced an invalid pipeline receipt');
  }
  if (action.nextStatus !== null && action.nextStatus !== undefined && typeof action.nextStatus !== 'string') {
    throw new Error('Response Action Router produced an invalid next status');
  }

  const responseEntry = findResponseEntryReference(graph, graphState, action, 'response');
  return {
    response,
    ...(responseEntry ? { responseEntry } : {}),
    responseBufferId,
    actionTaken,
    pipelineTriggered: action.pipelineTriggered,
    nextStatus: action.nextStatus || undefined,
  };
}

// ============================================================================
// Streaming Handler (for SSE)
// ============================================================================

/**
 * Execute the response pipeline with SSE streaming
 */
export function streamResponsePipeline(
  request: ResponsePipelineRequest,
  username: string,
  signal?: AbortSignal,
  userRole?: UnifiedUser['role'],
  options: StreamResponsePipelineOptions = {},
): Response {
  const { message, cardType, cardData, responseBufferId, sessionId, ttsGeneration } = request;
  const heartbeatIntervalMs = typeof options.heartbeatIntervalMs === 'number' && options.heartbeatIntervalMs > 0
    ? options.heartbeatIntervalMs
    : STREAM_HEARTBEAT_MS;

  const streamAbort = new AbortController();
  let heartbeatTimer: NodeJS.Timeout | undefined;
  let closed = false;

  const abortStream = (reason: unknown) => {
    if (!streamAbort.signal.aborted) {
      streamAbort.abort(
        reason instanceof Error
          ? reason
          : new DOMException(typeof reason === 'string' && reason ? reason : 'Response pipeline cancelled', 'AbortError'),
      );
    }
  };

  const onExternalAbort = () => {
    abortStream(signal?.reason ?? 'Response pipeline cancelled');
  };

  const clearHeartbeat = () => {
    if (heartbeatTimer) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };

  const cleanup = () => {
    clearHeartbeat();
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
  };

  if (signal) {
    if (signal.aborted) {
      onExternalAbort();
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const checkStreamAccess = (): string | null => {
    if (options.sessionId) {
      const session = validateSession(options.sessionId);
      if (
        !session
        || (options.userId && session.userId !== options.userId)
        || (userRole && session.role !== userRole)
        || session.role === 'guest'
      ) {
        return 'Session expired or revoked';
      }
    }
    return getProfileLockReason(username);
  };

  const stream = new ReadableStream({
    async start(controller) {
      const encoder = new TextEncoder();

      const closeController = () => {
        if (closed) return;
        closed = true;
        cleanup();
        try { controller.close(); } catch {}
      };

      const pushRaw = (frame: string) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(frame));
        } catch (err) {
          console.error('[response-pipeline-stream] Push error:', err);
          closed = true;
          cleanup();
        }
      };

      const push = (type: string, data: any) => {
        pushRaw(sseData(type, data));
      };

      const scheduleHeartbeat = () => {
        if (closed || heartbeatIntervalMs <= 0) return;
        heartbeatTimer = setTimeout(() => {
          heartbeatTimer = undefined;
          if (closed) return;
          const denial = checkStreamAccess();
          if (denial) {
            abortStream(denial);
            push('error', { message: denial });
            closeController();
            return;
          }
          pushRaw(': heartbeat\n\n');
          scheduleHeartbeat();
        }, heartbeatIntervalMs);
        heartbeatTimer.unref?.();
      };

      try {
        if (streamAbort.signal.aborted) {
          closeController();
          return;
        }

        const initialDenial = checkStreamAccess();
        if (initialDenial) {
          push('error', { message: initialDenial });
          closeController();
          return;
        }

        const validationError = validateResponsePipelineRequest(request);
        if (validationError) {
          push('error', { message: validationError });
          closeController();
          return;
        }

        scheduleHeartbeat();

        push('progress', { step: 'loading', message: 'Loading response pipeline...' });

        // Load graph
        const graph = await loadResponsePipelineGraph();
        if (closed) return;
        if (!graph) {
          push('error', { message: 'Failed to load response pipeline graph' });
          closeController();
          return;
        }

        push('progress', { step: 'loaded', message: 'Pipeline loaded, processing...' });

        // Resolve mode explicitly by username so ALS loss after HTTP handler return cannot fall back
        const cognitiveMode = loadCognitiveMode(username).currentMode;

        // Build context
        const executionContext = buildResponsePipelineExecutionContext(
          { message, cardType, cardData, responseBufferId, sessionId, ttsGeneration },
          username,
          cognitiveMode,
          streamAbort.signal,
          userRole,
        );

        const startedAt = Date.now();

        // Event handler
        const eventHandler = (event: any) => {
          if (closed) return;
          if (event.type === 'node_start') {
            push('progress', {
              step: 'node_executing',
              nodeId: event.nodeId,
              message: `Executing ${event.data?.nodeType || event.nodeId}...`,
            });
          } else if (event.type === 'node_error') {
            push('progress', {
              step: 'node_error',
              nodeId: event.nodeId,
              error: safeStreamErrorMessage(
                event.data?.error instanceof Error ? event.data.error : new Error(String(event.data?.error || '')),
                'Node execution failed',
              ),
            });
          }
        };

        // Execute
        const graphState = await runGraph({
          graph,
          context: executionContext,
          eventHandler,
          signal: streamAbort.signal,
        });
        if (closed) return;

        const duration = Date.now() - startedAt;
        if (graphState.status !== 'completed' || graphState.error) {
          const failedNodes = listFailedNodes(graphState);
          const firstFailedNode = getFirstFailedNode(graphState);
          const failedNode = failedNodeType(graphState, firstFailedNode?.nodeId ?? null);
          const rawError = graphState.error
            ?? (firstFailedNode?.error ? new Error(firstFailedNode.error) : null);
          const rawMessage = rawError?.message
            || (streamAbort.signal.aborted ? 'Response pipeline cancelled' : `Pipeline ended with status ${graphState.status}`);
          const sanitizedMessage = safeStreamErrorMessage(
            rawError ?? new Error(rawMessage),
            'Response pipeline failed',
          );
          const sanitizedFailedNodes = failedNodes.map(node => ({
            nodeId: node.nodeId,
            error: safeStreamErrorMessage(new Error(node.error), 'Node execution failed'),
          }));
          push('error', {
            message: sanitizedMessage,
            failedNode,
            failedNodes: sanitizedFailedNodes,
            suggestion: getErrorSuggestion(rawMessage, failedNode),
          });
          closeController();
          return;
        }

        const output = extractResponsePipelineResult(graphState, graph);

        // Send result immediately without artificial shutdown delay
        push('progress', { step: 'complete', message: `Completed in ${duration}ms` });

        push('answer', {
          response: output.response || '',
          ...(output.responseEntry ? { responseEntry: output.responseEntry } : {}),
          responseBufferId: output.responseBufferId,
          actionTaken: output.actionTaken || '',
          pipelineTriggered: output.pipelineTriggered === true,
          nextStatus: output.nextStatus || null,
          executionTime: duration,
        });

        closeController();
      } catch (error) {
        if (!closed) {
          console.error('[response-pipeline-stream] Execution error:', error);
          push('error', { message: safeStreamErrorMessage(error, 'Response pipeline failed') });
          closeController();
        }
      } finally {
        cleanup();
      }
    },
    cancel() {
      closed = true;
      abortStream('Stream cancelled');
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
}

async function* responseToChunks(response: Response): AsyncIterable<string> {
  if (!response.body) {
    return;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let completed = false;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      yield decoder.decode(value, { stream: true });
    }

    const tail = decoder.decode();
    if (tail) {
      yield tail;
    }
  } finally {
    if (!completed) {
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}

/**
 * Response Pipeline unified handler (invoked via Work Coordinator chat work handler)
 */
export async function handleResponsePipelineApi(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (
    !req?.user?.isAuthenticated
    || (req.user.role as string) === 'anonymous'
    || typeof req.user.username !== 'string'
    || !req.user.username.trim()
    || req.user.username.trim() === 'anonymous'
  ) {
    return {
      status: 401,
      data: { error: 'Authentication required.' },
    };
  }

  const hasExplicitSession = req.sessionId !== undefined || req.user.sessionId !== undefined;
  const authSessionId = req.sessionId ?? req.user.sessionId;
  if (hasExplicitSession) {
    if (typeof authSessionId !== 'string' || !authSessionId.trim()) {
      return {
        status: 401,
        data: { error: 'Session expired or revoked' },
      };
    }
    const session = validateSession(authSessionId);
    if (!session || (req.user.userId && session.userId !== req.user.userId) || session.role !== req.user.role) {
      return {
        status: 401,
        data: { error: 'Session expired or revoked' },
      };
    }
  }

  if (req.user.role === 'guest') {
    return {
      status: 403,
      data: { error: 'Guest accounts cannot use the response pipeline.' },
    };
  }

  const username = req.user.username.trim();
  const lockReason = getProfileLockReason(username);
  if (lockReason) {
    return {
      status: 423,
      data: { error: lockReason },
    };
  }

  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? req.body as ResponsePipelineRequest
    : undefined;
  const { message, cardType, cardData, responseBufferId, sessionId } = body || {};

  try {
    const pipelineRequest: ResponsePipelineRequest = {
      message: message as string,
      cardType: cardType as string,
      cardData: cardData as ResponsePipelineRequest['cardData'],
      responseBufferId,
      sessionId: sessionId as string,
    };
    const validationError = validateResponsePipelineRequest(pipelineRequest);
    if (validationError) {
      return { status: 400, data: { error: validationError } };
    }

    const inheritedTTSGeneration = typeof req.metadata?.ttsGeneration === 'number'
      ? req.metadata.ttsGeneration
      : undefined;
    pipelineRequest.ttsGeneration = inheritedTTSGeneration
      ?? beginTTSUserTurn(username, 'user-input')?.generation;

    const rawHeartbeatMs = req.metadata?.streamHeartbeatMs;
    const heartbeatIntervalMs = typeof rawHeartbeatMs === 'number' && rawHeartbeatMs > 0
      ? rawHeartbeatMs
      : STREAM_HEARTBEAT_MS;

    const response = streamResponsePipeline(
      pipelineRequest,
      username,
      req.signal,
      req.user.role,
      {
        sessionId: hasExplicitSession && typeof authSessionId === 'string' ? authSessionId : undefined,
        userId: req.user.userId,
        heartbeatIntervalMs,
      },
    );
    return {
      status: response.status,
      stream: responseToChunks(response),
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-store',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    };
  } catch (error) {
    if (isProfileLockedError(error)) {
      return {
        status: 423,
        data: { error: (error as Error).message },
      };
    }
    console.error('[response-pipeline] Handler error:', error);
    return {
      status: 500,
      data: { error: 'Response pipeline failed' },
    };
  }
}
