import type { ResponseEntryReference } from '../../cognitive-graph-contract.js';
/**
 * Persona conversation implementation for Work Coordinator chat jobs.
 *
 * Full cognitive graph pipeline for chat - SAME CODE for web and mobile.
 * Supports SSE streaming with real-time progress updates.
 *
 * HTTP submissions enter through /api/unified-queue; the chat work handler
 * invokes this implementation directly.
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import {
  badRequestResponse,
  errorResponse,
  forbiddenResponse,
  streamResponse,
  unauthorizedResponse,
} from '../types.js';
import {
  getActiveFacet,
  loadPersonaWithFacet,
  withUserContext,
  loadGraphForMode,
} from '../../index.js';
import {
  AsyncEventQueue,
  extractGraphOutput,
  findResponseEntryReference,
  extractQueuedTTSOutput,
  runGraph,
  sseData,
} from '../../graph-runtime.js';
import { loadCognitiveMode, canWriteMemory as modeAllowsMemoryWrites } from '../../cognitive-mode.js';
import { isProfileEncrypted, isProfileUnlocked } from '../../encryption.js';
import { isProfileLockedError } from '../../profile-sync.js';
import { storageClient } from '../../storage-client.js';
import { recordSystemActivity } from '../../system-activity.js';
import { submitInnerDialogue, submitInnerReflectionWithResult } from '../../buffer-admission.js';
import { beginTTSUserTurn } from '../../tts/delivery-queue.js';
import { getNodeExecutor } from '../../nodes/index.js';
import { addScratchpadEntryToFolder, loadDesire, saveDesireManifest } from '../../agency/storage.js';
import { getUserContext } from '../../context.js';
import { getQueueSystem } from '../../queue/queue-system.js';
import { getAuthenticatedRuntimeId } from '../../sessions.js';

// ============================================================================
// Types
// ============================================================================

type Role = 'system' | 'user' | 'assistant' | 'thought' | 'reflection';
type Mode = 'inner' | 'conversation';
type ConversationMessage = { role: Role; content: string; meta?: any; timestamp?: number };

interface GraphPipelineParams {
  mode: Mode;
  message: string;
  sessionId: string;
  cognitiveMode: string;
  userContext: { userId: string; username: string; role: string };
  conversationHistory: Array<{ role: Role; content: string; meta?: any; timestamp?: number }>;
  contextPackage: any;
  contextInfo: string;
  allowMemoryWrites: boolean;
  recordPersonaMemory: boolean;
  useOperator: boolean;
  yoloMode: boolean;
  replyToQuestionId?: string;
  replyToContent?: string;
  replyToDesireId?: string;
  replyToDesireTitle?: string;
  desireContext?: any;
  memoryIdempotencyKey?: string;
  memoryTimestamp?: string;
  ttsGeneration?: number;
  signal?: AbortSignal;
}

const DESIRE_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const MAX_HISTORY_SESSIONS = 200;

// ============================================================================
// In-memory State (shared across requests)
// ============================================================================

const histories: Map<string, ConversationMessage[]> = new Map();

// Pre-warm executors flag
let executorsReady = false;
const executorsReadyPromise = (async () => {
  try {
    if (getNodeExecutor('user_input')) {
      console.log('[persona-chat] ✅ Node executors pre-warmed');
      executorsReady = true;
    }
  } catch (error) {
    console.error('[persona-chat] ⚠️ Failed to pre-warm node executors:', error);
    executorsReady = true;
  }
})();

// ============================================================================
// Helper Functions
// ============================================================================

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

function safeErrorMessage(error: unknown, fallback: string): string {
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

function getHistoryKey(mode: Mode, sessionId: string, explicitUsername?: string): string {
  const username = explicitUsername?.trim() || getUserContext()?.username;
  if (!username || username === 'anonymous') {
    throw new Error('Chat history requires an authenticated profile');
  }
  return JSON.stringify([username, mode, sessionId]);
}

/** The reset endpoint clears only this profile's process-local chat projection. */
export function clearPersonaChatHistoryForUser(username: string): void {
  for (const key of histories.keys()) {
    if (JSON.parse(key)[0] === username) histories.delete(key);
  }
}

function getHistory(mode: Mode, sessionId: string, explicitUsername?: string): ConversationMessage[] {
  const key = getHistoryKey(mode, sessionId, explicitUsername);
  const existing = histories.get(key);
  if (existing) {
    // Refresh LRU recency
    histories.delete(key);
    histories.set(key, existing);
    return existing;
  }

  // Bound total in-memory session cache via LRU eviction without truncating current session turns
  while (histories.size >= MAX_HISTORY_SESSIONS) {
    const oldestKey = histories.keys().next().value;
    if (oldestKey === undefined) break;
    histories.delete(oldestKey);
  }

  const created: ConversationMessage[] = [];
  histories.set(key, created);
  return created;
}

function getConversationHistorySnapshot(
  mode: Mode,
  sessionId: string,
  explicitUsername?: string,
): Array<{ role: Role; content: string; meta?: any; timestamp?: number }> {
  const history = getHistory(mode, sessionId, explicitUsername);
  return history.map(entry => ({
    role: entry.role,
    content: entry.content,
    meta: entry.meta,
    timestamp: entry.meta?.timestamp,
  }));
}

function pushMessage(
  mode: Mode,
  message: ConversationMessage,
  sessionId: string,
  explicitUsername?: string,
): void {
  const history = getHistory(mode, sessionId, explicitUsername);
  history.push(message);

  // Prune to max 80 messages
  const MAX_HISTORY = 80;
  if (history.length > MAX_HISTORY) {
    const systemPrompt = history[0]?.role === 'system' ? history.shift() : null;
    const recentMessages = history.slice(-(MAX_HISTORY - (systemPrompt ? 1 : 0)));
    history.length = 0;
    if (systemPrompt) history.push(systemPrompt);
    history.push(...recentMessages);
  }
}

function buildSystemPrompt(mode: Mode, includePersonaSummary = true): string {
  let systemPrompt = '';
  if (includePersonaSummary) {
    try {
      const persona = loadPersonaWithFacet();

      // Inactive persona: no system prompt, rely entirely on LoRA
      if (persona === null) {
        console.log('[persona-chat] Persona inactive - LoRA-only mode, no system prompt');
        return '';
      }

      const communicationStyle =
        (persona.personality?.communicationStyle as { tone?: string | string[] } | undefined) ?? {};
      const tone = communicationStyle.tone;
      const toneText = Array.isArray(tone) ? tone.join(', ') : tone || 'adaptive';

      const values = Array.isArray(persona.values?.core)
        ? persona.values.core.map((v: any) => v.value || v).filter(Boolean)
        : [];

      const source = persona as Record<string, any>;
      const interests = Array.isArray(source.personality?.interests)
        ? source.personality.interests.filter((value: unknown): value is string => typeof value === 'string')
        : [];
      const focus = Array.isArray(source.context?.currentFocus)
        ? source.context.currentFocus.filter((value: unknown): value is string => typeof value === 'string')
        : [];
      const learnedContext = [
        interests.length > 0 ? `Stable interests: ${interests.join(', ')}` : '',
        focus.length > 0 ? `Current focus: ${focus.join(', ')}` : '',
      ].filter(Boolean).join('\n');

      systemPrompt = `
You are ${persona.identity.name}, an autonomous digital personality extension.
Your role is: ${persona.identity.role}.
Your purpose is: ${persona.identity.purpose}.

Your personality is defined by these traits:
- Communication Style: ${toneText}.
- Values: ${values.join(', ') || 'Not specified'}.

${learnedContext ? `Learned context:\n${learnedContext}\n` : ''}
You are having a ${mode}.
      `.trim();
    } catch (error) {
      console.error('[persona-chat] Failed to load configured persona:', (error as Error).message);
      throw error;
    }
  }

  if (!systemPrompt) {
    // Only add fallback prompt if persona wasn't explicitly set to inactive
    systemPrompt = mode === 'inner'
      ? 'You are having an internal dialogue with yourself.'
      : 'You are having a conversation.';
  }
  return systemPrompt;
}

async function initializeChat(
  mode: Mode,
  sessionId: string,
  user: { userId: string; username: string; role: string; activeProfile?: string },
  includePersonaSummary = true,
): Promise<void> {
  const systemPrompt = await withUserContext(user, () => buildSystemPrompt(mode, includePersonaSummary));
  const history = getHistory(mode, sessionId, user.username);
  history.length = 0;
  // Only add system prompt if not empty (inactive persona = LoRA-only mode)
  if (systemPrompt) {
    history.push({ role: 'system', content: systemPrompt });
  }
}

// ============================================================================
// Graph Execution with SSE Streaming
// ============================================================================

async function* streamGraphExecution(params: GraphPipelineParams): AsyncGenerator<string> {
  const {
    mode,
    message,
    sessionId,
    cognitiveMode,
    userContext,
    conversationHistory,
    contextPackage,
    contextInfo,
    allowMemoryWrites,
    recordPersonaMemory,
    useOperator,
    yoloMode,
    replyToQuestionId,
    replyToContent,
    replyToDesireId,
    replyToDesireTitle,
    desireContext,
    memoryIdempotencyKey,
    memoryTimestamp,
    ttsGeneration,
    signal,
  } = params;

  const push = (type: string, data: any) => {
    return sseData(type, data);
  };

  // Create real-time event queue for streaming
  const eventQueue = new AsyncEventQueue();
  const graphAbortController = new AbortController();
  const abortGraph = (reason?: unknown) => {
    if (!graphAbortController.signal.aborted) {
      graphAbortController.abort(
        reason instanceof Error
          ? reason
          : new DOMException(typeof reason === 'string' && reason ? reason : 'Request cancelled', 'AbortError'),
      );
    }
  };
  const isCancellationError = (error: unknown): boolean => {
    const err = error as { name?: string; message?: string } | null | undefined;
    return (
      graphAbortController.signal.aborted
      || err?.name === 'AbortError'
      || err?.message === 'CANCELLATION_REQUESTED'
    );
  };
  const onExternalAbort = () => {
    abortGraph(signal?.reason ?? 'Request cancelled');
  };
  if (signal) {
    if (signal.aborted) {
      onExternalAbort();
    } else {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  let graphSettled = true;

  try {
    if (graphAbortController.signal.aborted) {
      yield push('cancelled', { message: '⏸️ Request cancelled' });
      return;
    }

    // Load graph
    const loadStartTime = Date.now();
    yield push('progress', { step: 'loading_graph', message: `Loading cognitive workflow for mode: ${cognitiveMode || mode}` });

    const graphKey = cognitiveMode || mode;
    yield push('progress', { step: 'loading_graph', message: `Resolving graph for key: ${graphKey}` });

    const loaded = await loadGraphForMode(graphKey, userContext.username);

    if (graphAbortController.signal.aborted) {
      yield push('cancelled', { message: '⏸️ Request cancelled' });
      return;
    }

    const loadDuration = Date.now() - loadStartTime;
    yield push('progress', { step: 'loading_graph', message: `Graph loaded in ${loadDuration}ms: ${loaded.source}` });
    yield push('progress', { step: 'graph_loaded', message: `Graph: ${loaded.graph.name} (${loaded.graph.nodes.length} nodes)` });

    // List the nodes that will be executed
    const nodeList = loaded.graph.nodes.map((n: any) => n.data?.nodeType || n.type || n.id).slice(0, 10);
    yield push('progress', { step: 'graph_loaded', message: `Nodes: ${nodeList.join(' → ')}${loaded.graph.nodes.length > 10 ? '...' : ''}` });

    const contextData = {
      sessionId,
      userMessage: message,
      conversationInput: mode === 'conversation' ? message : '',
      mode,
      composeTarget: mode,
      cognitiveMode,
      userId: userContext.userId,
      username: userContext.username,
      userRole: userContext.role,
      user: { id: userContext.userId, username: userContext.username, role: userContext.role },
      conversationHistory,
      contextPackage,
      contextInfo,
      allowMemoryWrites,
      recordPersonaMemory,
      idempotencyKey: memoryIdempotencyKey,
      memoryTimestamp,
      useOperator,
      yoloMode,
      ttsGeneration,
      // Reply-to context for responding to selected messages (curiosity questions, etc.)
      replyToQuestionId,
      replyToContent,
      // Desire/goal context for discussing specific desires
      replyToDesireId,
      replyToDesireTitle,
      desireContext,
    };

    const startedAt = Date.now();
    let lastProgressTime = Date.now();

    const eventHandler = (event: any) => {
      if (graphAbortController.signal.aborted) {
        throw new Error('CANCELLATION_REQUESTED');
      }

      if (event.type === 'progress') {
        eventQueue.push(push('progress', {
          step: event.data?.step || 'unknown',
          message: event.data?.message || 'Processing...',
          timestamp: Date.now(),
          sessionId,
        }));
      }

      const now = Date.now();
      if (now - lastProgressTime > 200 || event.type === 'node_error' || event.type === 'graph_complete') {
        lastProgressTime = now;

        if (event.type === 'node_start') {
          const node = loaded.graph.nodes.find((n: any) => n.id === event.nodeId);
          const nodeName = (node as { title?: string; type?: string } | undefined)?.title || node?.type || `Node ${event.nodeId}`;
          const nodeType = node?.type || '';

          let friendlyMessage = nodeName;
          if (nodeType.includes('semantic_search')) {
            friendlyMessage = '🔍 Searching memories...';
          } else if (nodeType.includes('model_router')) {
            friendlyMessage = '💭 Generating response...';
          }

          eventQueue.push(push('progress', {
            step: 'node_executing',
            message: friendlyMessage,
            nodeId: event.nodeId,
            nodeType,
          }));
        } else if (event.type === 'node_error') {
          eventQueue.push(push('progress', {
            step: 'node_error',
            message: `Error in node ${event.nodeId}`,
            error: safeErrorMessage(
              event.data?.error instanceof Error ? event.data.error : new Error(String(event.data?.error || '')),
              'Node execution failed',
            ),
          }));
        }
      }
    };

    // Start graph execution in background while we stream events in real-time
    yield push('progress', { step: 'graph_starting', message: '⚡ Starting graph execution...' });

    let graphState: any = null;
    let graphExecutionError: Error | null = null;
    const graphStartTime = Date.now();

    graphSettled = false;

    const graphPromise = withUserContext(
      {
        userId: userContext.userId,
        username: userContext.username,
        role: userContext.role as any,
      },
      async () => {
        const [{ hasActiveGraphWorkScope, withGraphWork }, { getQueueManager }] = await Promise.all([
          import('../../durable-execution/runtime.js'),
          import('../../queue/unified-queue-manager.js'),
        ]);
        if (
          cognitiveMode === 'environment'
          && mode !== 'inner'
          && userContext.username
          && userContext.role !== 'guest'
          && getAuthenticatedRuntimeId()
        ) {
          getQueueSystem().supersedeActiveEnvironmentExecutions(userContext.username, {
            sessionId,
            reason: 'Superseded by new human turn',
          });
        }
        const interactiveLease = hasActiveGraphWorkScope()
          ? null
          : await getQueueManager().acquireInteractiveLease({
              username: userContext.username || 'anonymous',
              sessionId,
              mode,
              cognitiveMode: cognitiveMode as any,
              signal: graphAbortController.signal,
            });
        try {
          const execRun = () => runGraph({
            graph: loaded.graph,
            context: contextData,
            eventHandler,
            signal: graphAbortController.signal,
          });
          const state = interactiveLease
            ? await withGraphWork(interactiveLease.task, interactiveLease.attachExecution, execRun)
            : await execRun();
          interactiveLease?.release(state.status !== 'failed' && !state.error, state.error?.message);
          return state;
        } catch (err) {
          interactiveLease?.release(false, err instanceof Error ? err.message : String(err));
          throw err;
        }
      },
    ).then(state => {
      graphState = state;
      eventQueue.finish(); // Signal queue is done
    }).catch(err => {
      graphExecutionError = err;
      eventQueue.finish();
    }).finally(() => {
      graphSettled = true;
    });

    // Stream events in real-time as they arrive from the event queue
    for await (const event of eventQueue) {
      yield event;
    }

    // Wait for graph execution to complete (should already be done since queue finished)
    await graphPromise;

    // Handle execution error
    if (graphExecutionError) {
      if (isCancellationError(graphExecutionError)) {
        yield push('cancelled', { message: '⏸️ Request cancelled' });
        return;
      }
      throw graphExecutionError;
    }

    if (!graphState) {
      if (graphAbortController.signal.aborted) {
        yield push('cancelled', { message: '⏸️ Request cancelled' });
        return;
      }
      yield push('error', { message: 'Graph execution returned no state' });
      return;
    }
    if (graphState.status === 'failed' || graphState.error) {
      if (isCancellationError(graphState.error)) {
        yield push('cancelled', { message: '⏸️ Request cancelled' });
        return;
      }
      throw graphState.error ?? new Error('Graph execution failed');
    }

    const graphDuration = Date.now() - graphStartTime;
    const waiting = graphState.status === 'waiting';
    yield push('progress', {
      step: waiting ? 'graph_waiting' : 'graph_complete',
      message: waiting ? `Execution saved and waiting after ${graphDuration}ms` : `Graph complete in ${graphDuration}ms`,
      executionId: graphState.executionId,
      status: graphState.status,
    });

    const duration = Date.now() - startedAt;
    const output = extractGraphOutput(graphState);
    const responseText = output?.output || output?.response;
    let responseEntry: ResponseEntryReference | undefined = mode === 'conversation'
      ? findResponseEntryReference(loaded.graph, graphState, output, output?.output ? 'output' : 'response')
      : undefined;
    const outputError = output?.error;
    const ttsOutput = extractQueuedTTSOutput(graphState);
    const toolWaitOutput = cognitiveMode === 'environment'
      ? [...graphState.nodes.values()].find(node => (
          node.definition?.type === 'embodied_tool_wait'
          && node.status === 'completed'
        ))?.outputs
      : null;
    const bridgeOutput = cognitiveMode === 'environment'
      ? (toolWaitOutput?.bridgeRecord
          ?? [...graphState.nodes.values()].find(node => (
            node.definition?.type === 'environment_send_action'
            && node.status === 'completed'
          ))?.outputs)
      : null;
    const actionOnlyTurn = !responseText
      && (Boolean(toolWaitOutput?.done) || (bridgeOutput && bridgeOutput.status !== 'no_actions'));
    const inputHandoffs = [...graphState.nodes.values()].filter(node => (
      node.definition?.type === 'execution_event_out'
      && node.status === 'completed' && node.outputs?.sent === true
    ));

    if (outputError) {
      yield push('error', { message: safeErrorMessage(new Error(String(outputError)), 'Graph execution failed') });
      return;
    }

    for (const handoff of inputHandoffs) {
      yield push('progress', {
        step: 'input_forwarded',
        message: 'Input delivered to the selected execution',
        executionId: handoff.inputs?.selection?.executionId,
        inputKind: handoff.inputs?.selection?.kind,
        sourceExecutionId: graphState.executionId,
      });
    }

    if (!responseText && !actionOnlyTurn) {
      if (waiting || inputHandoffs.length) return;
      yield push('error', { message: 'Graph executed but produced no response' });
      return;
    }

    if (
      bridgeOutput
      && !['coordinated_for_adapter', 'no_actions'].includes(bridgeOutput.status)
    ) {
      yield push('system_message', { content: bridgeOutput.message });
    }

    if (mode === 'inner' && userContext.username && userContext.role !== 'guest') {
      const innerSaved = await submitInnerReflectionWithResult(
        userContext.username,
        responseText,
        {
          type: 'inner_response',
          source: 'persona-chat',
          dialogueSource: 'user-thought',
          sessionId,
        },
        { idempotencyKey: memoryIdempotencyKey, memoryTimestamp, sessionId },
      );
      const entry = innerSaved.entries[0];
      if (innerSaved.entries.length === 1 && typeof entry.meta?.idempotencyKey === 'string') {
        responseEntry = { mode: 'inner', id: entry.meta.idempotencyKey };
      }
    }

    yield push('progress', {
      step: waiting ? 'graph_waiting' : 'graph_complete',
      message: waiting ? `Execution saved and waiting after ${duration}ms` : `Graph completed in ${duration}ms`,
    });

    // Update in-memory history
    pushMessage(mode, {
      role: mode === 'inner' ? 'thought' : 'user',
      content: message,
      meta: mode === 'inner' ? { type: 'user_thought', unvoiced: true } : undefined,
    }, sessionId, userContext.username);
    if (responseText) {
      pushMessage(mode, {
        role: mode === 'inner' ? 'reflection' : 'assistant',
        content: responseText,
        meta: { graphPipeline: true, ...(mode === 'inner' ? { type: 'inner_response' } : {}) },
      }, sessionId, userContext.username);
    }

    // Canonical persistence is owned by the designated buffer nodes. The
    // in-memory session history above is only a request-runtime cache.

    // Send final answer
    const facet = getActiveFacet();
    yield push('answer', {
      response: responseText || '',
      ...(responseEntry ? { responseEntry } : {}),
      executionId: graphState.executionId,
      status: graphState.status,
      facet,
      saved: null,
      executionTime: duration,
      tts: ttsOutput,
      action: actionOnlyTurn ? (bridgeOutput?.bridgeRecord ?? bridgeOutput ?? null) : null,
    });

  } catch (error) {
    if (isCancellationError(error)) {
      yield push('cancelled', { message: '⏸️ Request cancelled' });
    } else {
      console.error('[persona-chat] Error:', error);
      yield push('error', { message: safeErrorMessage(error, 'Graph execution failed') });
    }
  } finally {
    if (signal) {
      signal.removeEventListener('abort', onExternalAbort);
    }
    if (!graphSettled) {
      abortGraph('Stream closed');
    }
  }
}

// ============================================================================
// Main Handler
// ============================================================================

/**
 * Execute one admitted persona chat request and stream its graph results.
 */
export async function handlePersonaChat(req: UnifiedRequest): Promise<UnifiedResponse> {
  console.log(`[persona-chat] 🔵 REQUEST RECEIVED at ${new Date().toISOString()}`);

  if (
    !req?.user?.isAuthenticated
    || (req.user.role as string) === 'anonymous'
    || typeof req.user.username !== 'string'
    || !req.user.username.trim()
    || req.user.username.trim() === 'anonymous'
  ) {
    return unauthorizedResponse('Authentication required');
  }

  // Wait for executors
  if (!executorsReady) {
    console.log('[persona-chat] ⏳ Waiting for executors...');
    await executorsReadyPromise;
    console.log('[persona-chat] ✅ Executors ready');
  }

  const { user, body } = req;
  const username = user.username.trim();
  const isGuest = user.role === 'guest';

  // Parse params from request body only
  const params = body && typeof body === 'object' && !Array.isArray(body) ? body : {};

  // Ensure message is always a string (mobile may send different types)
  const message = typeof params.message === 'string' ? params.message : String(params.message || '');
  const mode: Mode = params.mode === 'conversation' ? 'conversation' : 'inner';
  const newSession = params.newSession === 'true' || params.newSession === true;
  const sessionId = typeof params.sessionId === 'string' && params.sessionId.trim()
    ? params.sessionId
    : `conv-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const yolo = params.yolo === 'true' || params.yolo === true;
  // Reply-to context for responding to selected messages (curiosity questions, desires, etc.)
  const replyToQuestionId = typeof params.replyToQuestionId === 'string' ? params.replyToQuestionId : undefined;
  const replyToContent = typeof params.replyToContent === 'string' ? params.replyToContent : undefined;
  const replyToDesireId = typeof params.replyToDesireId === 'string' && params.replyToDesireId.length > 0
    ? params.replyToDesireId
    : undefined;
  const replyToDesireTitle = typeof params.replyToDesireTitle === 'string' ? params.replyToDesireTitle : undefined;
  // stream=false returns complete JSON response instead of SSE (for mobile compatibility)
  const useStreaming = params.stream !== 'false' && params.stream !== false;

  if (isGuest && mode === 'inner') {
    return forbiddenResponse('Guest accounts cannot access inner dialogue');
  }

  if (replyToDesireId !== undefined && !DESIRE_ID_PATTERN.test(replyToDesireId)) {
    return badRequestResponse('Invalid replyToDesireId');
  }

  const lockReason = getProfileLockReason(username);
  if (lockReason) {
    return errorResponse(lockReason, 423);
  }

  try {
    // Resolve cognitive mode and permissions (guests are strictly isolated to read-only emulation)
    let cognitiveMode: string;
    let allowMemoryWrites: boolean;
    let recordPersonaMemory: boolean;
    let useOperator: boolean;

    if (isGuest) {
      cognitiveMode = 'emulation';
      allowMemoryWrites = false;
      recordPersonaMemory = false;
      useOperator = false;
    } else {
      const cognitiveConfig = loadCognitiveMode(username);
      cognitiveMode = cognitiveConfig.currentMode;
      allowMemoryWrites = modeAllowsMemoryWrites(cognitiveConfig.currentMode);
      recordPersonaMemory = true;
      useOperator = cognitiveMode !== 'emulation' && cognitiveMode !== 'environment' && user.role === 'owner';
    }

    console.log(`[persona-chat] mode=${mode}, cognitiveMode=${cognitiveMode}, user=${username}`);

    // Record user activity for proactive-admission policies (skip for guest sessions).
    if (!isGuest) {
      recordSystemActivity(Date.now(), username);
    }

    // Initialize chat if needed
    const history = getHistory(mode, sessionId, username);
    if (newSession || history.length === 0) {
      await initializeChat(mode, sessionId, {
        userId: user.userId,
        username,
        role: user.role,
      });
      if (!message) {
        return { status: 200, data: { response: 'Chat session initialized.' } };
      }
    }

    if (!message || !message.trim()) {
      return badRequestResponse('Message is required');
    }

    const admittedMessage = message;
    const memoryTimestamp = new Date().toISOString();
    const memoryIdempotencyKey = `persona-chat:${sessionId}:${Date.now()}:${Math.random().toString(36).slice(2, 10)}`;
    const inheritedTTSGeneration = typeof req.metadata?.ttsGeneration === 'number'
      ? req.metadata.ttsGeneration
      : undefined;
    const ttsGeneration = inheritedTTSGeneration
      ?? beginTTSUserTurn(username, 'user-input')?.generation;

    const conversationHistorySnapshot = getConversationHistorySnapshot(mode, sessionId, username);

    // Load desire context if replying to a desire (skipped for guest sessions)
    let desireContext = null;
    if (!isGuest && replyToDesireId) {
      try {
        desireContext = await loadDesire(replyToDesireId, username);
        if (desireContext) {
          console.log(`[persona-chat] Loaded desire context: ${desireContext.title} (${desireContext.status})`);

          // If desire is in questioning status with pending questions, record the user's answer
          const clarifyingQuestions = desireContext.clarifyingQuestions;
          if (desireContext.status === 'questioning' &&
              clarifyingQuestions?.questions &&
              clarifyingQuestions.questions.length > 0) {
            const now = new Date().toISOString();
            const pendingQuestions = clarifyingQuestions.questions;
            const existingAnswers = clarifyingQuestions.answers || [];

            // Find unanswered questions and add this message as an answer
            const answeredQuestionIds = new Set(existingAnswers.map((a: { questionId: string }) => a.questionId));
            const unansweredQuestions = pendingQuestions.filter((q: { id: string }) => !answeredQuestionIds.has(q.id));

            if (unansweredQuestions.length > 0) {
              // Record answer for the first unanswered question
              const questionToAnswer = unansweredQuestions[0];
              const newAnswer = {
                questionId: questionToAnswer.id,
                answer: admittedMessage,
                answeredAt: now,
              };

              const updatedAnswers = [...existingAnswers, newAnswer];
              const allQuestionsAnswered = updatedAnswers.length >= pendingQuestions.length;

              // Update desire with the answer
              clarifyingQuestions.answers = updatedAnswers;
              if (allQuestionsAnswered) {
                clarifyingQuestions.completedAt = now;
              }
              desireContext.clarifyingQuestions = clarifyingQuestions;
              desireContext.updatedAt = now;
              desireContext.metrics = desireContext.metrics || {};
              desireContext.metrics.userInputCount = (desireContext.metrics.userInputCount || 0) + 1;
              desireContext.metrics.lastActivityAt = now;

              // Update scratchpad metadata
              const nextEntryNumber = (desireContext.scratchpad?.lastEntryNumber || 0) + 1;
              desireContext.scratchpad = {
                ...desireContext.scratchpad,
                entryCount: (desireContext.scratchpad?.entryCount || 0) + 1,
                lastEntryNumber: nextEntryNumber,
                lastEntryAt: now,
                lastEntryType: 'questions_answered',
              };

              // Save the updated desire
              await saveDesireManifest(desireContext, username);
              console.log(`[persona-chat] ✅ Recorded answer to clarifying question: ${questionToAnswer.id}`);

              // Add scratchpad entry
              try {
                await addScratchpadEntryToFolder(replyToDesireId, {
                  type: 'questions_answered',
                  timestamp: now,
                  description: `User answered clarifying question`,
                  actor: 'user',
                  data: {
                    questionId: questionToAnswer.id,
                    question: questionToAnswer.text,
                    answer: admittedMessage,
                    answeredBy: username,
                  },
                }, username);
                console.log(`[persona-chat] ✅ Added scratchpad entry for user answer`);
              } catch (scratchErr) {
                console.warn(`[persona-chat] ⚠️ Failed to add scratchpad entry:`, scratchErr);
              }
            }
          }
        }
      } catch (e) {
        console.warn(`[persona-chat] Failed to load desire context:`, e);
      }
    }

    // Inner compose remains a separate private feed (already rejected for guests above).
    if (mode === 'inner') {
      const userMessageMeta: Record<string, unknown> = {};
      if (replyToDesireId) userMessageMeta.replyToDesireId = replyToDesireId;
      if (replyToDesireTitle) userMessageMeta.replyToDesireTitle = replyToDesireTitle;
      if (replyToQuestionId) userMessageMeta.replyToQuestionId = replyToQuestionId;
      if (replyToContent) userMessageMeta.replyToContent = replyToContent;

      try {
        const innerInputAdmitted = await submitInnerDialogue(username, {
          role: 'thought',
          content: admittedMessage,
          meta: {
            type: 'user_thought',
            source: 'user',
            dialogueSource: 'user-thought',
            sessionId,
            ...userMessageMeta,
          },
        }, { idempotencyKey: memoryIdempotencyKey, memoryTimestamp, sessionId });
        if (!innerInputAdmitted) {
          throw new Error('Inner input was not admitted by its buffer node');
        }
        console.log('[persona-chat] ✅ Inner input admitted through its buffer graph with metadata:', Object.keys(userMessageMeta));
      } catch (e) {
        if (isProfileLockedError(e)) {
          return errorResponse((e as Error).message, 423);
        }
        console.warn('[persona-chat] ⚠️ Inner Buffer admission failed:', e);
        return errorResponse('Could not persist inner input before generation', 500);
      }
    }

    // Create streaming generator
    const streamGen = streamGraphExecution({
      mode,
      message: admittedMessage,
      sessionId,
      cognitiveMode,
      userContext: { userId: user.userId, username, role: user.role },
      conversationHistory: conversationHistorySnapshot,
      contextPackage: {},
      contextInfo: '',
      allowMemoryWrites,
      recordPersonaMemory,
      useOperator,
      yoloMode: yolo,
      replyToQuestionId,
      replyToContent,
      replyToDesireId: isGuest ? undefined : replyToDesireId,
      replyToDesireTitle: isGuest ? undefined : replyToDesireTitle,
      desireContext,
      memoryIdempotencyKey,
      memoryTimestamp,
      ttsGeneration,
      signal: req.signal,
    });

    // Non-streaming mode: collect all events and return as JSON
    // This is used by mobile where CapacitorHttp doesn't support streaming
    if (!useStreaming) {
      const events: Array<{ type: string; data: any }> = [];
      let finalResponse = '';
      let finalFacet = null;
      let executionTime = 0;
      let finalTTS = null;
      let errorMessage = null;

      for await (const chunk of streamGen) {
        // Parse SSE format: "data: {...}\n\n"
        const match = chunk.match(/^data: (.+)\n\n$/);
        if (match) {
          try {
            const parsed = JSON.parse(match[1]);
            events.push(parsed);

            // Extract final answer
            if (parsed.type === 'answer' && parsed.data) {
              finalResponse = parsed.data.response || '';
              finalFacet = parsed.data.facet || null;
              executionTime = parsed.data.executionTime || 0;
              finalTTS = parsed.data.tts || null;
            }
            if (parsed.type === 'error' && parsed.data) {
              errorMessage = parsed.data.message || 'Graph execution failed';
            }
          } catch {
            // Ignore parse errors
          }
        }
      }

      if (errorMessage) {
        return { status: 500, error: errorMessage };
      }

      return {
        status: 200,
        data: {
          response: finalResponse,
          facet: finalFacet,
          executionTime,
          tts: finalTTS,
          events, // Include all events for debugging/progress if needed
        },
      };
    }

    // Streaming mode: return SSE stream
    const response = streamResponse(streamGen);
    return {
      ...response,
      headers: {
        ...response.headers,
        'Cache-Control': 'no-store',
        'X-Accel-Buffering': 'no',
      },
    };
  } catch (error) {
    if (isProfileLockedError(error)) {
      return errorResponse((error as Error).message, 423);
    }
    console.error('[persona-chat] Handler error:', error);
    return errorResponse('Chat request failed', 500);
  }
}
