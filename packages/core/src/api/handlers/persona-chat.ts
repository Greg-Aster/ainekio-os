/**
 * Unified chat turn execution for Work Coordinator jobs (`chat.persona` and
 * backwards-compatible `chat.response-pipeline` card replies).
 *
 * All HTTP submissions enter through /api/unified-queue and stream via
 * /api/unified-queue/tasks/:id/stream; this module owns typed pre-graph
 * verification, cognitive-mode resolution, graph invocation, and direct SSE
 * frame emission onto the Work Coordinator task stream.
 */

import type { ResponseEntryReference } from '../../graph/cognitive-graph-contract.js';
import type { SvelteFlowGraph } from '../../graph/cognitive-graph-schema.js';
import type { GraphExecutionState } from '../../graph/graph-executor.js';
import type { NodeExecutionContext } from '../../nodes/types.js';
import type { WorkHandlerContext } from '../../queue/execution-engine.js';
import type { QueuedTask } from '../../queue/types.js';
import type { UnifiedUser } from '../types.js';
import { recordDesireClarifyingReplyIfQuestioning } from '../../agency/desire-questions.js';
import { submitInnerDialogue, submitInnerReflectionWithResult } from '../../buffers/buffer-admission.js';
import {
  canWriteMemory as modeAllowsMemoryWrites,
  loadCognitiveMode,
  type CognitiveModeId,
} from '../../graph/cognitive-mode.js';
import {
  extractGraphOutput,
  extractQueuedTTSOutput,
  findResponseEntryReference,
  getFirstFailedNode,
  listFailedNodes,
  requireGraphNodeOutput,
  runGraph,
  sseData,
} from '../../graph/graph-runtime.js';
import { getActiveFacet, loadGraphForMode, withUserContext } from '../../index.js';
import { isProfileLockedError } from '../../profiles/profile-sync.js';
import { getQueueSystem } from '../../queue/queue-system.js';
import { getAuthenticatedRuntimeId } from '../../auth/sessions.js';
import { recordSystemActivity } from '../../system/system-activity.js';
import { beginTTSUserTurn } from '../../tts/delivery-queue.js';
import { getUserByUsername } from '../../auth/users.js';
import { getProfileLockReason, ProfileLockedError } from '../profile-lock.js';

export type ChatTurnKind = 'persona-chat' | 'response-pipeline';
export type WorkExecutionContext = WorkHandlerContext;
type Mode = 'inner' | 'conversation';
type EmitFn = (type: string, data: Record<string, any>) => void;

interface VerifiedLiveUser {
  id: string;
  username: string;
  role: UnifiedUser['role'];
}

export class ChatTurnError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ChatTurnError';
    this.status = status;
  }
}

export interface ResponsePipelineRequest {
  message: string;
  cardType: string;
  cardData: {
    desireId?: string;
    questionId?: string;
    content?: string;
    desireTitle?: string;
    [key: string]: unknown;
  };
  responseBufferId?: string;
  sessionId: string;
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

export const RESPONSE_PIPELINE_CARD_TYPES = [
  'curiosity_response',
  'desire_rejection',
  'clarifying_questions',
  'desire_plan',
] as const;

const RESPONSE_PIPELINE_CARD_TYPE_SET = new Set<string>(RESPONSE_PIPELINE_CARD_TYPES);
const DESIRE_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function resolveTurnMetadata(task: QueuedTask, username: string) {
  const memoryTimestamp = typeof task.createdAt === 'string' && task.createdAt.trim() && Number.isFinite(Date.parse(task.createdAt))
    ? task.createdAt
    : new Date().toISOString();
  const inheritedTTS = typeof task.metadata?.requestMetadata?.ttsGeneration === 'number'
    ? task.metadata.requestMetadata.ttsGeneration
    : undefined;
  return {
    memoryIdempotencyKey: `chat:${task.id}`,
    memoryTimestamp,
    ttsGeneration: inheritedTTS ?? beginTTSUserTurn(username, 'user-input')?.generation,
  };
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

function isCancellationError(error: unknown, signal: AbortSignal): boolean {
  const err = error as { name?: string; message?: string } | null | undefined;
  return signal.aborted || err?.name === 'AbortError' || err?.message === 'CANCELLATION_REQUESTED';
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
  } else if (!DESIRE_ID_PATTERN.test(request.cardData.desireId.trim())) {
    return 'Invalid desireId';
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

function getCardErrorSuggestion(error: string, failedNode: string | null): string {
  if (error.includes('Big Brother') || error.includes('Claude') || error.includes('claude_cli')) {
    return 'The selected Big Brother provider may have crashed or become unresponsive. Check the Big Brother terminal and retry.';
  }
  if (failedNode === 'card_input') return 'Failed to parse card input. Refresh the page and verify the card data.';
  if (failedNode === 'card_context_loader') return 'Failed to load card context. Verify the card still exists and profile storage is accessible.';
  if (failedNode === 'response_llm') return 'LLM generation failed. Verify your selected LLM backend is running and responsive.';
  if (failedNode === 'response_action_router') return 'Failed to update desire status. Verify profile storage permissions and refresh the desire.';
  if (failedNode === 'response_context_writer' || failedNode === 'conversation_buffer') {
    return 'Failed to save response. Verify profile storage is writable and has available disk space.';
  }
  if (error.includes('model') || error.includes('ollama')) return 'Model or LLM backend issue. Verify the backend is running and the model is loaded.';
  if (error.includes('memory') || error.includes('out of memory') || error.includes('OOM')) return 'System resource issue. Free memory or select a smaller model.';
  if (error.includes('ENOENT') || error.includes('file not found') || error.includes('cannot find')) return 'File not found. Refresh the page and verify profile storage is accessible.';
  if (error.includes('EACCES') || error.includes('permission denied')) return 'Permission denied on profile storage.';
  if (error.includes('connect') || error.includes('ECONNREFUSED') || error.includes('timeout')) return 'Backend connection error. Verify the backend service is running.';
  return 'An unexpected error occurred. Check server logs and retry.';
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

function resolveLiveChatUser(task: QueuedTask): VerifiedLiveUser {
  const username = typeof task.username === 'string' ? task.username.trim() : '';
  if (!username || username === 'anonymous') {
    throw new ChatTurnError('Authentication required', 401);
  }
  const liveUser = getUserByUsername(username);
  if (!liveUser) {
    throw new ChatTurnError(`Chat work user does not exist: ${username}`, 401);
  }
  if ((liveUser.role as string) === 'anonymous') {
    throw new ChatTurnError('Authentication required', 401);
  }
  const storedUser = task.metadata?.requestUser as Partial<UnifiedUser> | undefined;
  if (storedUser?.username && storedUser.username !== liveUser.username) {
    throw new ChatTurnError(`Chat work requestUser mismatch: ${storedUser.username} !== ${liveUser.username}`, 403);
  }
  return { id: liveUser.id, username: liveUser.username, role: liveUser.role };
}

function withChatTurnScope(
  liveUser: VerifiedLiveUser,
  context: WorkExecutionContext,
  errorFallback: string,
  run: (emit: EmitFn) => Promise<Record<string, any>>,
): Promise<Record<string, any>> {
  const emit: EmitFn = (type, data) => context.emit(sseData(type, data));
  return withUserContext(
    { userId: liveUser.id, username: liveUser.username, role: liveUser.role },
    async () => {
      try {
        if (context.signal.aborted) {
          emit('cancelled', { message: '⏸️ Request cancelled' });
          return { status: 200, cancelled: true };
        }
        return await run(emit);
      } catch (error) {
        if (error instanceof ChatTurnError || error instanceof ProfileLockedError) {
          throw error;
        }
        if (isCancellationError(error, context.signal)) {
          emit('cancelled', { message: '⏸️ Request cancelled' });
          return { status: 200, cancelled: true };
        }
        console.error('[persona-chat] Turn execution error:', error);
        const sanitized = safeErrorMessage(error, errorFallback);
        emit('error', { message: sanitized });
        throw new ChatTurnError(sanitized, isProfileLockedError(error) ? 423 : 500);
      }
    },
  );
}

async function runCardReplyTurn(
  liveUser: VerifiedLiveUser,
  task: QueuedTask,
  context: WorkExecutionContext,
): Promise<Record<string, any>> {
  if (liveUser.role === 'guest') {
    throw new ChatTurnError('Guest accounts cannot use the response pipeline.', 403);
  }

  const rawPayload = isPlainObject(task.input?.responsePipeline)
    ? task.input.responsePipeline
    : (isPlainObject(task.input) ? task.input : {});
  const pipelineRequest: ResponsePipelineRequest = {
    message: rawPayload.message as string,
    cardType: rawPayload.cardType as string,
    cardData: rawPayload.cardData as ResponsePipelineRequest['cardData'],
    responseBufferId: typeof rawPayload.responseBufferId === 'string' ? rawPayload.responseBufferId : undefined,
    sessionId: rawPayload.sessionId as string,
  };

  const validationError = validateResponsePipelineRequest(pipelineRequest);
  if (validationError) throw new ChatTurnError(validationError, 400);

  const lockReason = getProfileLockReason(liveUser.username);
  if (lockReason) throw new ProfileLockedError(lockReason);

  const cognitiveMode = loadCognitiveMode(liveUser.username).currentMode;
  recordSystemActivity(Date.now(), liveUser.username);

  const { memoryIdempotencyKey, memoryTimestamp, ttsGeneration } = resolveTurnMetadata(task, liveUser.username);
  pipelineRequest.ttsGeneration = ttsGeneration;

  return withChatTurnScope(liveUser, context, 'Response pipeline failed', async (emit) => {
    emit('progress', { step: 'loading', message: 'Loading response pipeline...' });
    const loaded = await loadGraphForMode('response-pipeline', liveUser.username);
    if (context.signal.aborted) {
      emit('cancelled', { message: '⏸️ Request cancelled' });
      return { status: 200, cancelled: true };
    }

    emit('progress', { step: 'loaded', message: 'Pipeline loaded, processing...' });
    const executionContext: NodeExecutionContext = {
      ...buildResponsePipelineExecutionContext(
        pipelineRequest,
        liveUser.username,
        cognitiveMode,
        context.signal,
        liveUser.role,
      ),
      userId: liveUser.id,
      user: { id: liveUser.id, username: liveUser.username, role: liveUser.role },
      isCardResponse: true,
      idempotencyKey: memoryIdempotencyKey,
      memoryTimestamp,
    };

    const startedAt = Date.now();
    const graphState = await runGraph({
      graph: loaded.graph,
      context: executionContext,
      signal: context.signal,
      eventHandler: (event: any) => {
        if (context.signal.aborted) throw new Error('CANCELLATION_REQUESTED');
        if (event.type === 'node_start') {
          emit('progress', {
            step: 'node_executing',
            nodeId: event.nodeId,
            message: `Executing ${event.data?.nodeType || event.nodeId}...`,
          });
        } else if (event.type === 'node_error') {
          emit('progress', {
            step: 'node_error',
            nodeId: event.nodeId,
            error: safeErrorMessage(
              event.data?.error instanceof Error ? event.data.error : new Error(String(event.data?.error || '')),
              'Node execution failed',
            ),
          });
        }
      },
    });

    const duration = Date.now() - startedAt;
    if (graphState.status !== 'completed' || graphState.error) {
      if (isCancellationError(graphState.error, context.signal)) {
        emit('cancelled', { message: '⏸️ Request cancelled' });
        return { status: 200, cancelled: true };
      }
      const failedNodes = listFailedNodes(graphState);
      const firstFailedNode = getFirstFailedNode(graphState);
      const failedNode = failedNodeType(graphState, firstFailedNode?.nodeId ?? null);
      const rawError = graphState.error ?? (firstFailedNode?.error ? new Error(firstFailedNode.error) : null);
      const rawMessage = rawError?.message || `Pipeline ended with status ${graphState.status}`;
      const sanitizedMessage = safeErrorMessage(rawError ?? new Error(rawMessage), 'Response pipeline failed');
      emit('error', {
        message: sanitizedMessage,
        failedNode,
        failedNodes: failedNodes.map(node => ({
          nodeId: node.nodeId,
          error: safeErrorMessage(new Error(node.error), 'Node execution failed'),
        })),
        suggestion: getCardErrorSuggestion(rawMessage, failedNode),
      });
      throw new ChatTurnError(sanitizedMessage, 500);
    }

    const output = extractResponsePipelineResult(graphState, loaded.graph);
    emit('progress', { step: 'complete', message: `Completed in ${duration}ms` });
    emit('answer', {
      response: output.response || '',
      ...(output.responseEntry ? { responseEntry: output.responseEntry } : {}),
      responseBufferId: output.responseBufferId,
      actionTaken: output.actionTaken || '',
      pipelineTriggered: output.pipelineTriggered === true,
      nextStatus: output.nextStatus || null,
      executionTime: duration,
    });

    return {
      status: 200,
      executionId: graphState.executionId,
      response: output.response || '',
      responseBufferId: output.responseBufferId,
    };
  });
}

async function runStandardChatTurn(
  liveUser: VerifiedLiveUser,
  task: QueuedTask,
  context: WorkExecutionContext,
): Promise<Record<string, any>> {
  const isGuest = liveUser.role === 'guest';
  const params = isPlainObject(task.input?.personaChat)
    ? task.input.personaChat
    : (isPlainObject(task.input) ? task.input : {});

  const message = typeof params.message === 'string' ? params.message : String(params.message || '');
  const mode: Mode = params.mode === 'conversation' ? 'conversation' : 'inner';
  const sessionId = typeof params.sessionId === 'string' && params.sessionId.trim()
    ? params.sessionId.trim()
    : `conv-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const replyToQuestionId = typeof params.replyToQuestionId === 'string' ? params.replyToQuestionId : undefined;
  const replyToContent = typeof params.replyToContent === 'string' ? params.replyToContent : undefined;
  const replyToDesireId = typeof params.replyToDesireId === 'string' && params.replyToDesireId.length > 0
    ? params.replyToDesireId
    : undefined;
  const replyToDesireTitle = typeof params.replyToDesireTitle === 'string' ? params.replyToDesireTitle : undefined;

  if (!message.trim()) throw new ChatTurnError('Message is required', 400);
  if (isGuest && mode === 'inner') throw new ChatTurnError('Guest accounts cannot access inner dialogue', 403);
  if (replyToDesireId !== undefined && !DESIRE_ID_PATTERN.test(replyToDesireId)) {
    throw new ChatTurnError('Invalid replyToDesireId', 400);
  }

  const lockReason = getProfileLockReason(liveUser.username);
  if (lockReason) throw new ProfileLockedError(lockReason);

  const cognitiveMode = isGuest ? 'emulation' : loadCognitiveMode(liveUser.username).currentMode;
  const allowMemoryWrites = !isGuest && modeAllowsMemoryWrites(cognitiveMode as CognitiveModeId);
  const recordPersonaMemory = !isGuest;
  const useOperator = !isGuest && cognitiveMode !== 'emulation' && cognitiveMode !== 'environment' && liveUser.role === 'owner';

  if (!isGuest) recordSystemActivity(Date.now(), liveUser.username);

  const { memoryIdempotencyKey, memoryTimestamp, ttsGeneration } = resolveTurnMetadata(task, liveUser.username);

  if (!isGuest && replyToDesireId) {
    await recordDesireClarifyingReplyIfQuestioning(replyToDesireId, message, liveUser.username);
  }

  if (mode === 'inner') {
    const userMessageMeta: Record<string, unknown> = {};
    if (replyToDesireId) userMessageMeta.replyToDesireId = replyToDesireId;
    if (replyToDesireTitle) userMessageMeta.replyToDesireTitle = replyToDesireTitle;
    if (replyToQuestionId) userMessageMeta.replyToQuestionId = replyToQuestionId;
    if (replyToContent) userMessageMeta.replyToContent = replyToContent;

    try {
      const admitted = await submitInnerDialogue(liveUser.username, {
        role: 'thought',
        content: message,
        meta: {
          type: 'user_thought',
          source: 'user',
          dialogueSource: 'user-thought',
          sessionId,
          ...userMessageMeta,
        },
      }, { idempotencyKey: memoryIdempotencyKey, memoryTimestamp, sessionId });
      if (!admitted) throw new Error('Inner input was not admitted by its buffer node');
    } catch (error) {
      if (isProfileLockedError(error)) throw new ProfileLockedError((error as Error).message);
      console.warn('[persona-chat] Inner Buffer admission failed:', error);
      throw new ChatTurnError('Could not persist inner input before generation', 500);
    }
  }

  return withChatTurnScope(liveUser, context, 'Graph execution failed', async (emit) => {
    const loadStartTime = Date.now();
    const graphKey = cognitiveMode || mode;
    emit('progress', { step: 'loading_graph', message: `Loading cognitive workflow for mode: ${graphKey}` });

    const loaded = await loadGraphForMode(graphKey, liveUser.username);
    if (context.signal.aborted) {
      emit('cancelled', { message: '⏸️ Request cancelled' });
      return { status: 200, cancelled: true };
    }

    emit('progress', { step: 'loading_graph', message: `Graph loaded in ${Date.now() - loadStartTime}ms: ${loaded.source}` });
    emit('progress', { step: 'graph_loaded', message: `Graph: ${loaded.graph.name} (${loaded.graph.nodes.length} nodes)` });

    const contextData = {
      sessionId,
      userMessage: message,
      conversationInput: mode === 'conversation' ? message : '',
      mode,
      composeTarget: mode,
      cognitiveMode,
      userId: liveUser.id,
      username: liveUser.username,
      userRole: liveUser.role,
      user: { id: liveUser.id, username: liveUser.username, role: liveUser.role },
      allowMemoryWrites,
      recordPersonaMemory,
      idempotencyKey: memoryIdempotencyKey,
      memoryTimestamp,
      useOperator,
      ttsGeneration,
      replyToQuestionId,
      replyToContent,
      replyToDesireId: isGuest ? undefined : replyToDesireId,
      replyToDesireTitle: isGuest ? undefined : replyToDesireTitle,
    };

    const startedAt = Date.now();
    let lastProgressTime = Date.now();
    emit('progress', { step: 'graph_starting', message: '⚡ Starting graph execution...' });

    if (cognitiveMode === 'environment' && mode !== 'inner' && !isGuest && getAuthenticatedRuntimeId()) {
      getQueueSystem().supersedeActiveEnvironmentExecutions(liveUser.username, {
        sessionId,
        reason: 'Superseded by new human turn',
      });
    }

    const graphStartTime = Date.now();
    const graphState = await runGraph({
      graph: loaded.graph,
      context: contextData,
      signal: context.signal,
      durable: !isGuest,
      eventHandler: (event: any) => {
        if (context.signal.aborted) throw new Error('CANCELLATION_REQUESTED');
        if (event.type === 'progress') {
          emit('progress', {
            step: event.data?.step || 'unknown',
            message: event.data?.message || 'Processing...',
            timestamp: Date.now(),
            sessionId,
          });
        }
        const now = Date.now();
        if (now - lastProgressTime > 200 || event.type === 'node_error' || event.type === 'graph_complete') {
          lastProgressTime = now;
          if (event.type === 'node_start') {
            const node = loaded.graph.nodes.find((n: any) => n.id === event.nodeId);
            const nodeType = node?.type || '';
            const nodeName = (node as { title?: string; type?: string } | undefined)?.title || nodeType || `Node ${event.nodeId}`;
            const friendlyMessage = nodeType.includes('semantic_search')
              ? '🔍 Searching memories...'
              : nodeType.includes('model_router')
                ? '💭 Generating response...'
                : nodeName;
            emit('progress', { step: 'node_executing', message: friendlyMessage, nodeId: event.nodeId, nodeType });
          } else if (event.type === 'node_error') {
            emit('progress', {
              step: 'node_error',
              message: `Error in node ${event.nodeId}`,
              error: safeErrorMessage(
                event.data?.error instanceof Error ? event.data.error : new Error(String(event.data?.error || '')),
                'Node execution failed',
              ),
            });
          }
        }
      },
    });

    if (!graphState) {
      if (context.signal.aborted) {
        emit('cancelled', { message: '⏸️ Request cancelled' });
        return { status: 200, cancelled: true };
      }
      emit('error', { message: 'Graph execution returned no state' });
      throw new ChatTurnError('Graph execution returned no state', 500);
    }

    if (graphState.status === 'failed' || graphState.error) {
      if (isCancellationError(graphState.error, context.signal)) {
        emit('cancelled', { message: '⏸️ Request cancelled' });
        return { status: 200, cancelled: true };
      }
      throw graphState.error ?? new Error('Graph execution failed');
    }

    const graphDuration = Date.now() - graphStartTime;
    const waiting = graphState.status === 'waiting';
    emit('progress', {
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
    const ttsOutput = extractQueuedTTSOutput(graphState);
    const toolWaitOutput = cognitiveMode === 'environment'
      ? [...graphState.nodes.values()].find(node => node.definition?.type === 'embodied_tool_wait' && node.status === 'completed')?.outputs
      : null;
    const bridgeOutput = cognitiveMode === 'environment'
      ? (toolWaitOutput?.bridgeRecord
          ?? [...graphState.nodes.values()].find(node => node.definition?.type === 'environment_send_action' && node.status === 'completed')?.outputs)
      : null;
    const actionOnlyTurn = !responseText && (Boolean(toolWaitOutput?.done) || (bridgeOutput && bridgeOutput.status !== 'no_actions'));
    const inputHandoffs = [...graphState.nodes.values()].filter(node => (
      node.definition?.type === 'execution_event_out' && node.status === 'completed' && node.outputs?.sent === true
    ));

    if (output?.error) {
      const sanitized = safeErrorMessage(new Error(String(output.error)), 'Graph execution failed');
      emit('error', { message: sanitized });
      throw new ChatTurnError(sanitized, 500);
    }

    for (const handoff of inputHandoffs) {
      emit('progress', {
        step: 'input_forwarded',
        message: 'Input delivered to the selected execution',
        executionId: handoff.inputs?.selection?.executionId,
        inputKind: handoff.inputs?.selection?.kind,
        sourceExecutionId: graphState.executionId,
      });
    }

    if (!responseText && !actionOnlyTurn) {
      if (waiting || inputHandoffs.length > 0) {
        return { status: 200, executionId: graphState.executionId, response: '' };
      }
      emit('error', { message: 'Graph executed but produced no response' });
      throw new ChatTurnError('Graph executed but produced no response', 500);
    }

    if (bridgeOutput && !['coordinated_for_adapter', 'no_actions'].includes(bridgeOutput.status)) {
      emit('system_message', { content: bridgeOutput.message });
    }

    if (mode === 'inner' && !isGuest) {
      const innerSaved = await submitInnerReflectionWithResult(
        liveUser.username,
        responseText,
        { type: 'inner_response', source: 'persona-chat', dialogueSource: 'user-thought', sessionId },
        { idempotencyKey: memoryIdempotencyKey, memoryTimestamp, sessionId },
      );
      const entry = innerSaved.entries[0];
      if (innerSaved.entries.length === 1 && typeof entry.meta?.idempotencyKey === 'string') {
        responseEntry = { mode: 'inner', id: entry.meta.idempotencyKey };
      }
    }

    emit('progress', {
      step: waiting ? 'graph_waiting' : 'graph_complete',
      message: waiting ? `Execution saved and waiting after ${duration}ms` : `Graph completed in ${duration}ms`,
    });

    emit('answer', {
      response: responseText || '',
      ...(responseEntry ? { responseEntry } : {}),
      executionId: graphState.executionId,
      status: graphState.status,
      facet: getActiveFacet(),
      saved: null,
      executionTime: duration,
      tts: ttsOutput,
      action: actionOnlyTurn ? (bridgeOutput?.bridgeRecord ?? bridgeOutput ?? null) : null,
    });

    return { status: 200, executionId: graphState.executionId, response: responseText || '' };
  });
}

/**
 * Execute one Work Coordinator chat turn (`persona-chat` or `response-pipeline`).
 */
export async function executeChatTurn(
  kind: ChatTurnKind,
  task: QueuedTask,
  context: WorkExecutionContext,
): Promise<Record<string, any>> {
  const liveUser = resolveLiveChatUser(task);
  return kind === 'response-pipeline'
    ? runCardReplyTurn(liveUser, task, context)
    : runStandardChatTurn(liveUser, task, context);
}
