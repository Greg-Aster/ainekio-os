import type { ResponseEntryReference } from '@metahuman/core/cognitive-graph-contract';
import type { ChatMessage, ReasoningStage, useMessages } from '../../lib/client/composables/useMessages';
import type {
  buildPersonaChatPayload as BuildPersonaChatPayloadFn,
  buildResponsePipelineRequestBody as BuildResponsePipelineRequestBodyFn,
  parseConversationStreamEvent as ParseConversationStreamEventFn,
  responsePipelineCardTypeForReply as ResponsePipelineCardTypeForReplyFn,
} from '../../lib/client/conversation-transport';

export interface ResponsePipelineCardContext {
  type: string;
  data: Record<string, any>;
}

export async function enqueueUserMessageRequest(
  apiFetch: (url: string, init?: RequestInit) => Promise<Response>,
  readJsonSafe: <T>(res: Response) => Promise<T | null>,
  input: Record<string, any>,
): Promise<{ id: string }> {
  const res = await apiFetch('/api/unified-queue', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      type: 'user_message',
      priority: 'critical',
      input,
    }),
  });
  const data = await readJsonSafe<{ success?: boolean; error?: string; task?: { id: string } }>(res);
  if (!res.ok || !data?.success || !data.task) {
    throw new Error(data?.error || `Failed to enqueue message (${res.status})`);
  }
  return data.task;
}

export type ReplyMetadataSnapshot = ReturnType<ReturnType<typeof useMessages>['getReplyToMetadata']>;

export interface BuildChatTaskSubmissionOptions {
  message: string;
  target: 'conversation' | 'inner';
  sessionId: string;
  cognitiveMode: string;
  submittedReply: ChatMessage | null;
  replyTo: ReplyMetadataSnapshot;
  responsePipelineCardTypeForReply: typeof ResponsePipelineCardTypeForReplyFn;
  buildResponsePipelineRequestBody: typeof BuildResponsePipelineRequestBodyFn;
  buildPersonaChatPayload: typeof BuildPersonaChatPayloadFn;
}

export function buildChatTaskSubmission(options: BuildChatTaskSubmissionOptions): {
  card: ResponsePipelineCardContext | undefined;
  taskInput: Record<string, any>;
} {
  const { message, target, sessionId, cognitiveMode, submittedReply, replyTo } = options;
  const cardType = options.responsePipelineCardTypeForReply({
    cognitiveMode,
    cardType: replyTo.cardType,
    questionId: replyTo.questionId,
    desireId: replyTo.desireId,
    dialogueSource: replyTo.dialogueSource,
    isAgencyMessage: replyTo.isAgencyMessage,
  });
  const card: ResponsePipelineCardContext | undefined =
    submittedReply && replyTo.content && target === 'conversation' && cardType
      ? {
          type: cardType,
          data: {
            desireId: replyTo.desireId,
            desireTitle: replyTo.desireTitle,
            content: replyTo.content,
            dialogueSource: replyTo.dialogueSource,
            questionId: replyTo.questionId,
            ...replyTo.meta,
          },
        }
      : undefined;

  const taskInput = card
    ? {
        kind: 'response-pipeline',
        responsePipeline: options.buildResponsePipelineRequestBody(
          message,
          card.type,
          card.data,
          sessionId,
          replyTo.responseBufferId,
        ),
      }
    : {
        kind: 'persona-chat',
        personaChat: options.buildPersonaChatPayload({
          message,
          mode: target,
          sessionId,
          replyTo: {
            questionId: replyTo.questionId || undefined,
            content: replyTo.content || undefined,
            desireId: replyTo.desireId || undefined,
            desireTitle: replyTo.desireTitle || undefined,
          },
        }),
      };

  return { card, taskInput };
}

export interface AttachChatTaskStreamOptions {
  taskId: string;
  target: 'conversation' | 'inner';
  card?: ResponsePipelineCardContext;
  isComponentMounted: () => boolean;
  getClearEpoch: (target: 'conversation' | 'inner') => number;
  apiEventSource: (url: string) => EventSource;
  closedReadyState: number;
  parseConversationStreamEvent: typeof ParseConversationStreamEventFn;
  queuedChatStreams: Map<string, EventSource>;
  queuedChatStreamTargets: Map<string, 'conversation' | 'inner'>;
  getActiveChatTaskId: () => string | null;
  setActiveChatTaskId: (id: string | null) => void;
  getActiveDurableExecutionId: () => string | null;
  setActiveDurableExecutionId: (id: string | null) => void;
  setLoading: (loading: boolean) => void;
  getReasoningStages: () => ReasoningStage[];
  setReasoningStages: (stages: ReasoningStage[]) => void;
  thinkingTraceApi: {
    setActive: (active: boolean) => void;
    setStatusLabel: (label: string) => void;
    setTrace: (steps: string[]) => void;
    appendTrace: (step: string, maxSteps?: number) => void;
    stop: () => void;
  };
  pushGeneratedResponse: (
    content: string,
    target: 'conversation' | 'inner',
    taskId: string,
    responseEntry?: ResponseEntryReference,
    meta?: Record<string, any>,
  ) => void;
  pushSystemMessage: (content: string) => void;
  showChatError: (error: unknown, eventId?: string, record?: boolean) => void;
}

export function attachChatTaskStream(options: AttachChatTaskStreamOptions): void {
  const { taskId, target, card } = options;
  if (!options.isComponentMounted()) return;
  const streamEpoch = options.getClearEpoch(target);
  const stream = options.apiEventSource(`/api/unified-queue/tasks/${encodeURIComponent(taskId)}/stream`);
  options.queuedChatStreams.set(taskId, stream);
  options.queuedChatStreamTargets.set(taskId, target);
  options.setActiveChatTaskId(taskId);
  options.setLoading(true);

  const isStale = () =>
    !options.isComponentMounted()
    || options.queuedChatStreams.get(taskId) !== stream
    || options.getClearEpoch(target) !== streamEpoch;

  const close = () => {
    stream.onopen = null;
    stream.onmessage = null;
    stream.onerror = null;
    stream.close();
    if (options.queuedChatStreams.get(taskId) === stream) {
      options.queuedChatStreams.delete(taskId);
      options.queuedChatStreamTargets.delete(taskId);
    }
    options.setLoading(options.queuedChatStreams.size > 0);
    if (options.getActiveChatTaskId() === taskId) {
      options.setActiveChatTaskId([...options.queuedChatStreams.keys()].at(-1) ?? null);
      options.setReasoningStages([]);
      if (!options.getActiveDurableExecutionId()) {
        options.thinkingTraceApi.stop();
      }
    }
  };

  stream.onopen = () => {
    if (isStale()) {
      close();
      return;
    }
    if (options.getActiveChatTaskId() === taskId) {
      options.setReasoningStages([]);
      options.thinkingTraceApi.setActive(true);
      options.thinkingTraceApi.setStatusLabel('Connected to accepted message');
      options.thinkingTraceApi.setTrace([`Following task ${taskId}`]);
    }
  };

  stream.onmessage = event => {
    if (isStale()) {
      close();
      return;
    }
    try {
      const { type, data } = options.parseConversationStreamEvent(event.data);
      if (type === 'queued_task_started') {
        options.setActiveChatTaskId(taskId);
        options.setReasoningStages([]);
        options.thinkingTraceApi.setActive(true);
        options.thinkingTraceApi.setStatusLabel(card ? `Processing ${card.type} response…` : 'Processing message…');
        options.thinkingTraceApi.setTrace([`Task ${taskId} started`]);
      } else if (type === 'queued' && options.getActiveChatTaskId() === taskId) {
        options.thinkingTraceApi.setStatusLabel(`Queued behind ${Math.max(0, Number(data.position || 1) - 1)} task(s)`);
      } else if (type === 'progress' && data?.message && options.getActiveChatTaskId() === taskId) {
        if (data.step === 'graph_waiting' && typeof data.executionId === 'string' && data.executionId) {
          options.setActiveDurableExecutionId(data.executionId);
        } else {
          options.thinkingTraceApi.setActive(true);
          options.thinkingTraceApi.setStatusLabel(String(data.message));
          options.thinkingTraceApi.appendTrace(String(data.message), 15);
        }
      } else if (type === 'reasoning' && options.getActiveChatTaskId() === taskId) {
        options.thinkingTraceApi.stop();
        const stage: ReasoningStage = {
          round: typeof data === 'object' && Number(data.round) > 0 ? Number(data.round) : 1,
          stage: typeof data === 'object' ? String(data.stage || 'plan') : 'plan',
          content: typeof data === 'string' ? data : String(data?.content || ''),
          timestamp: Date.now(),
        };
        options.setReasoningStages([...options.getReasoningStages(), stage]);
      } else if (type === 'answer') {
        options.pushGeneratedResponse(
          data.response,
          target,
          taskId,
          data.responseEntry,
          card
            ? {
                source: 'response_pipeline',
                cardType: card.type,
                desireId: card.data.desireId,
                responseBufferId: data.responseBufferId,
                actionTaken: data.actionTaken,
                pipelineTriggered: data.pipelineTriggered,
                dialogueSource: 'response-pipeline',
              }
            : { facet: data.facet },
        );
        if (options.getActiveChatTaskId() === taskId) {
          options.setReasoningStages([]);
          options.thinkingTraceApi.stop();
        }
      } else if (type === 'system_message' && data.content) {
        options.pushSystemMessage(data.content);
      } else if (type === 'cancelled') {
        options.setActiveDurableExecutionId(null);
        options.pushSystemMessage(data.message || 'Request cancelled');
        close();
      } else if (type === 'error') {
        options.setActiveDurableExecutionId(null);
        const message = data?.message || 'Queued message failed';
        const details = [message, data?.failedNode ? `Failed at node: ${data.failedNode}` : '', data?.suggestion].filter(
          Boolean,
        );
        options.showChatError(details.join('\n\n'), `work-failure:${taskId}`, false);
        close();
      } else if (type === 'queued_task_completed') {
        close();
      }
    } catch (error) {
      options.showChatError(error);
      close();
    }
  };

  stream.onerror = () => {
    if (isStale()) {
      close();
      return;
    }
    if (stream.readyState === options.closedReadyState) {
      options.showChatError(
        `The live reader for accepted task ${taskId} closed. The server task has not been cancelled.`,
      );
      close();
    } else if (options.getActiveChatTaskId() === taskId) {
      options.thinkingTraceApi.setActive(true);
      options.thinkingTraceApi.setStatusLabel('Reconnecting to accepted message…');
    }
  };
}

export async function cancelActiveChatTask(
  apiFetch: (url: string, init?: RequestInit) => Promise<Response>,
  readJsonSafe: <T>(res: Response) => Promise<T | null>,
  taskId: string,
): Promise<void> {
  const response = await apiFetch(`/api/unified-queue/tasks/${encodeURIComponent(taskId)}`, { method: 'DELETE' });
  if (!response.ok && response.status !== 409) {
    const data = await readJsonSafe<{ error?: string }>(response);
    throw new Error(data?.error || `Could not cancel task (${response.status})`);
  }
}

export async function validateMemoryRecord(
  apiFetch: (url: string, init?: RequestInit) => Promise<Response>,
  readJsonSafe: <T>(res: Response) => Promise<T | null>,
  relPath: string,
  status: 'correct' | 'incorrect',
): Promise<void> {
  const res = await apiFetch('/api/memories/validate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ relPath, status }),
  });
  const data = await readJsonSafe<{ success?: boolean; error?: string }>(res);
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || `Failed to validate (${res.status})`);
  }
}

export interface ExecuteSubmitChatMessageOptions {
  submittedInput: string;
  isDirectText: boolean;
  composeTarget: 'conversation' | 'inner' | 'terminal' | null;
  mode: 'conversation' | 'inner';
  isOwner: boolean;
  terminalChat?: { send?: (message: string, sessionId: string) => Promise<void> };
  sessionId: string;
  cognitiveMode: string;
  selectedMessage: ChatMessage | null;
  isSendInProgress: () => boolean;
  setSendInProgress: (inProgress: boolean) => void;
  getInput: () => string;
  setInput: (value: string) => void;
  getClearEpoch: (target: 'conversation' | 'inner') => number;
  isComponentMounted: () => boolean;
  isLoading: () => boolean;
  ttsEnabled: boolean;
  ttsApi: {
    ensureAudioUnlocked: () => Promise<boolean> | void;
    prefetchVoiceResources: () => void;
  };
  messagesApi: {
    getReplyToMetadata: () => ReplyMetadataSnapshot;
    clearSelection: () => void;
  };
  thinkingTraceApi: {
    setActive: (active: boolean) => void;
    setStatusLabel: (label: string) => void;
    setTrace: (steps: string[]) => void;
    stop: () => void;
  };
  setReasoningStages: (stages: ReasoningStage[]) => void;
  getCurrentSelectedMessage: () => ChatMessage | null;
  interruptUserInputSpeech: () => Promise<void>;
  enqueueTask: (taskInput: Record<string, any>) => Promise<{ id: string }>;
  pushComposedInput: (content: string, target: 'conversation' | 'inner') => void;
  openChatTaskStream: (taskId: string, target: 'conversation' | 'inner', card?: ResponsePipelineCardContext) => void;
  showChatError: (error: unknown) => void;
  showTransientSystemMessage: (message: string) => void;
  reportChatError: (error: unknown) => Promise<unknown>;
  hasQueuedStreams: () => boolean;
  responsePipelineCardTypeForReply: typeof ResponsePipelineCardTypeForReplyFn;
  buildResponsePipelineRequestBody: typeof BuildResponsePipelineRequestBodyFn;
  buildPersonaChatPayload: typeof BuildPersonaChatPayloadFn;
}

export async function executeSubmitChatMessage(options: ExecuteSubmitChatMessageOptions): Promise<void> {
  if (!options.submittedInput.trim()) return;
  if (!options.composeTarget) {
    options.showTransientSystemMessage('The selected view is read-only.');
    return;
  }
  if (options.isSendInProgress()) return;

  if (options.composeTarget === 'terminal') {
    if (!options.isOwner) {
      options.showTransientSystemMessage('Terminal access is restricted to the installation owner.');
      return;
    }
    if (!options.terminalChat?.send) {
      options.showTransientSystemMessage('Terminal session is not ready yet.');
      return;
    }
    options.setSendInProgress(true);
    const message = options.submittedInput;
    try {
      await options.terminalChat.send(message, options.sessionId);
      if (!options.isDirectText && options.getInput() === message) options.setInput('');
    } catch (error) {
      options.showTransientSystemMessage((error as Error).message);
      void options.reportChatError(error).catch(failure =>
        console.error('[chat] Error evidence was not recorded:', failure),
      );
    } finally {
      options.setSendInProgress(false);
    }
    return;
  }

  const message = options.submittedInput.trim();
  const target = options.mode;
  const startEpoch = options.getClearEpoch(target);
  const submittedReply = options.selectedMessage;
  const { card, taskInput } = buildChatTaskSubmission({
    message,
    target,
    sessionId: options.sessionId,
    cognitiveMode: options.cognitiveMode,
    submittedReply,
    replyTo: options.messagesApi.getReplyToMetadata(),
    responsePipelineCardTypeForReply: options.responsePipelineCardTypeForReply,
    buildResponsePipelineRequestBody: options.buildResponsePipelineRequestBody,
    buildPersonaChatPayload: options.buildPersonaChatPayload,
  });

  options.setSendInProgress(true);
  try {
    await options.interruptUserInputSpeech();
    if (!options.isComponentMounted()) return;
    void options.ttsApi.ensureAudioUnlocked();
    if (options.ttsEnabled) options.ttsApi.prefetchVoiceResources();
    if (!options.isLoading()) {
      options.setReasoningStages([]);
      options.thinkingTraceApi.setActive(true);
      options.thinkingTraceApi.setStatusLabel('Sending message…');
      options.thinkingTraceApi.setTrace(['Submitting message to Work Coordinator']);
    }
    const task = await options.enqueueTask(taskInput);
    if (!options.isDirectText && options.getInput() === options.submittedInput) options.setInput('');
    if (options.getCurrentSelectedMessage() === submittedReply) options.messagesApi.clearSelection();
    if (!options.isComponentMounted() || options.getClearEpoch(target) !== startEpoch) return;
    options.pushComposedInput(message, target);
    options.openChatTaskStream(task.id, target, card);
  } catch (error) {
    if (options.isComponentMounted()) options.showChatError(error);
    if (!options.hasQueuedStreams()) options.thinkingTraceApi.stop();
  } finally {
    options.setSendInProgress(false);
  }
}
