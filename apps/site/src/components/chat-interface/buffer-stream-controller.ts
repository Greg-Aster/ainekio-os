import type { Writable } from 'svelte/store';
import type { BufferView } from '../../lib/client/buffer-feed';
import type { ChatMessage, ReasoningStage } from '../../lib/client/composables/useMessages';

export type ComposeTarget = 'conversation' | 'inner' | 'terminal';

export interface ComposeOption {
  readonly target: ComposeTarget;
  readonly label: string;
  readonly title: string;
}

export const COMPOSE_OPTIONS: readonly ComposeOption[] = [
  { target: 'conversation', label: '💬 Conversation', title: 'Voiced conversation input' },
  { target: 'inner', label: '💭 Unvoiced thought', title: 'Unvoiced thought input' },
  { target: 'terminal', label: '⌨️ Terminal', title: 'Send directly to the Big Brother coding agent' },
];

export function computeToggledViews(
  selectedViews: Set<BufferView>,
  view: BufferView,
  isOwner: boolean,
  include = false,
): { nextViews: Set<BufferView>; changed: boolean } {
  if (view === 'terminal' && !isOwner) {
    return { nextViews: selectedViews, changed: false };
  }
  const nextViews = new Set(selectedViews);
  if (nextViews.has(view)) {
    if (include) return { nextViews: selectedViews, changed: false };
    if (nextViews.size > 1) {
      nextViews.delete(view);
    }
  } else {
    nextViews.add(view);
  }
  return { nextViews, changed: true };
}

export function detachStreamSource(target: EventSource | null): void {
  if (!target) return;
  target.onopen = null;
  target.onmessage = null;
  target.onerror = null;
  target.close();
}

export interface BufferAuthProbeOptions {
  isInFlight: () => boolean;
  setInFlight: (value: boolean) => void;
  apiFetch?: (url: string, init?: RequestInit) => Promise<Response>;
  isComponentMounted: () => boolean;
  getBufferStream: () => EventSource | null;
  setBufferStreamError: (message: string) => void;
  dispatchAuthFailure?: () => void;
}

export function runBufferCloseAuthProbe(options: BufferAuthProbeOptions): void {
  if (options.isInFlight() || typeof options.apiFetch !== 'function') return;
  options.setInFlight(true);
  void options
    .apiFetch('/api/auth/me', { cache: 'no-store' })
    .then(response => {
      if (!options.isComponentMounted()) return;
      if (response.status === 401) {
        options.dispatchAuthFailure?.();
        if (options.getBufferStream() === null) {
          options.setBufferStreamError('Session expired. Please sign in again to restore live chat updates.');
        }
      } else if (response.status === 423) {
        if (options.getBufferStream() === null) {
          options.setBufferStreamError('Profile is locked. Unlock your profile to restore live chat updates.');
        }
      }
    })
    .catch(() => {
      // Closed stream notice already communicates reachability failure.
    })
    .finally(() => {
      options.setInFlight(false);
    });
}

export interface BufferStreamConnectionOptions {
  disconnectExisting: () => void;
  isComponentMounted: () => boolean;
  isDocumentHidden: () => boolean;
  isGuestOrAnonymous: () => boolean;
  selectedViews: Set<BufferView>;
  isOwner: boolean;
  apiEventSource: (url: string) => EventSource;
  closedReadyState: number;
  getBufferStream: () => EventSource | null;
  setBufferStream: (stream: EventSource | null) => void;
  setConnectionState: (disconnected: boolean, error: string) => void;
  messages: Pick<Writable<ChatMessage[]>, 'update'>;
  replaceBufferSlice: (current: ChatMessage[], mode: any, incoming: any[]) => ChatMessage[];
  reconcileLivePresentations?: (live: ChatMessage[], persisted: ChatMessage[], mode: any) => ChatMessage[];
  receiveLiveConversation?: (live: ChatMessage[], incoming: any) => ChatMessage[];
  getLiveConversationMessages: () => ChatMessage[];
  setLiveConversationMessages: (next: ChatMessage[]) => void;
  getActiveDurableExecutionId: () => string | null;
  setActiveDurableExecutionId: (id: string | null) => void;
  getConversationSessionId: () => string | undefined;
  hasQueuedChatStreams: () => boolean;
  clearReasoningStages: () => void;
  getThinkingTraceApi: () =>
    | {
        setActive: (active: boolean) => void;
        setStatusLabel: (label: string) => void;
        appendTrace: (step: string, maxSteps?: number) => void;
        stop: () => void;
      }
    | undefined;
  onError: (error: unknown) => void;
  onPermanentClose: () => void;
  logError: (...args: unknown[]) => void;
}

export function openCombinedBufferStream(options: BufferStreamConnectionOptions): void {
  options.disconnectExisting();
  if (!options.isComponentMounted()) return;
  if (options.isDocumentHidden()) return;
  if (options.isGuestOrAnonymous()) return;

  const modes: string[] = [...options.selectedViews].filter(view => view !== 'terminal' || options.isOwner);
  if (modes.includes('terminal') && !modes.includes('conversation')) modes.push('conversation');
  if (options.selectedViews.has('system')) modes.push('robot');
  if (!modes.length) return;

  options.setConnectionState(false, '');
  const source = options.apiEventSource(`/api/buffer-stream?mode=${modes.join(',')}`);
  options.setBufferStream(source);

  source.onopen = () => {
    if (options.getBufferStream() !== source || !options.isComponentMounted()) return;
    options.setConnectionState(false, '');
  };

  source.onmessage = event => {
    if (options.getBufferStream() !== source || !options.isComponentMounted()) return;
    options.setConnectionState(false, '');
    try {
      const data = JSON.parse(event.data);
      if (data.type === 'error') {
        options.onError(`Buffer update failed (${data.mode || 'connection'}): ${data.error}`);
      } else if (data.type === 'update' && Array.isArray(data.messages)) {
        let nextMessages: ChatMessage[] = [];
        options.messages.update(msgs => {
          nextMessages = options.replaceBufferSlice(msgs, data.mode, data.messages);
          return nextMessages;
        });
        if (typeof options.reconcileLivePresentations === 'function') {
          options.setLiveConversationMessages(
            options.reconcileLivePresentations(options.getLiveConversationMessages(), nextMessages, data.mode),
          );
        }
      } else if (data.type === 'conversation' && data.message && typeof options.receiveLiveConversation === 'function') {
        options.setLiveConversationMessages(
          options.receiveLiveConversation(options.getLiveConversationMessages(), data.message),
        );
      } else if (data.type === 'activity' && data.activity) {
        const act = data.activity;
        const currentExecId = options.getActiveDurableExecutionId();
        const matchesActive = Boolean(currentExecId && act.executionId === currentExecId);
        const sessionId = options.getConversationSessionId();
        const matchesHumanSession = !currentExecId
          && act.origin === 'human'
          && (!act.chatSessionId || act.chatSessionId === sessionId);
        if (act.active && (matchesActive || matchesHumanSession)) {
          options.setActiveDurableExecutionId(act.executionId);
          if (act.message) {
            const traceApi = options.getThinkingTraceApi();
            traceApi?.setActive(true);
            traceApi?.setStatusLabel(String(act.message));
            traceApi?.appendTrace(String(act.message), 15);
          }
        } else if (!act.active && matchesActive) {
          options.setActiveDurableExecutionId(null);
          if (!options.hasQueuedChatStreams()) {
            options.clearReasoningStages();
            options.getThinkingTraceApi()?.stop();
          }
        }
      }
    } catch (error) {
      options.onError(error);
    }
  };

  source.onerror = error => {
    if (options.getBufferStream() !== source || !options.isComponentMounted()) return;
    if (source.readyState === options.closedReadyState) {
      detachStreamSource(source);
      options.setBufferStream(null);
      options.setConnectionState(true, 'Live buffer stream disconnected. Reconnect or sign in again.');
      options.onPermanentClose();
      return;
    }
    options.logError('[chat] Buffer stream disconnected; reconnecting', error);
  };
}

export interface ClearChatExecutionOptions {
  target: ComposeTarget | null;
  isGuestOrAnonymous: () => boolean;
  isComponentMounted: () => boolean;
  clearServerBuffer: (target: ComposeTarget) => Promise<boolean>;
  showTransientSystemMessage: (message: string) => void;
  clearEpochs: Record<ComposeTarget, number>;
  setClearEpochs: (next: Record<ComposeTarget, number>) => void;
  queuedChatStreams: Map<string, EventSource>;
  queuedChatStreamTargets: Map<string, 'conversation' | 'inner'>;
  getActiveChatTaskId: () => string | null;
  setActiveChatTaskId: (id: string | null) => void;
  getActiveDurableExecutionId: () => string | null;
  setActiveDurableExecutionId: (id: string | null) => void;
  setLoading: (loading: boolean) => void;
  setReasoningStages: (stages: ReasoningStage[]) => void;
  stopThinkingTrace: () => void;
  clearSelection: () => void;
  getLiveConversationMessages: () => ChatMessage[];
  setLiveConversationMessages: (next: ChatMessage[]) => void;
  generateSessionId: () => string;
  persistSessionId: (id: string) => void;
  messages: Pick<Writable<ChatMessage[]>, 'update'>;
  replaceBufferSlice: (current: ChatMessage[], mode: any, incoming: any[]) => ChatMessage[];
  logWarn: (...args: unknown[]) => void;
  logInfo: (...args: unknown[]) => void;
}

export async function executeClearChatBuffer(options: ClearChatExecutionOptions): Promise<void> {
  const { target } = options;
  if (!target || options.isGuestOrAnonymous()) return;

  const serverCleared = await options.clearServerBuffer(target);
  if (!options.isComponentMounted()) return;
  if (!serverCleared) {
    options.showTransientSystemMessage(`Failed to clear ${target} history. Existing messages were kept.`);
    options.logWarn(`[ChatInterface] Failed to clear ${target} buffer`);
    return;
  }

  options.setClearEpochs({
    ...options.clearEpochs,
    [target]: (options.clearEpochs[target] ?? 0) + 1,
  });

  for (const [taskId, stream] of [...options.queuedChatStreams.entries()]) {
    const streamTarget = options.queuedChatStreamTargets.get(taskId);
    if (!streamTarget || streamTarget === target) {
      detachStreamSource(stream);
      options.queuedChatStreams.delete(taskId);
      options.queuedChatStreamTargets.delete(taskId);
    }
  }
  options.setLoading(options.queuedChatStreams.size > 0);

  let activeTaskId = options.getActiveChatTaskId();
  if (activeTaskId && !options.queuedChatStreams.has(activeTaskId)) {
    activeTaskId = [...options.queuedChatStreams.keys()].at(-1) ?? null;
    options.setActiveChatTaskId(activeTaskId);
  }
  let activeDurableId = options.getActiveDurableExecutionId();
  if (target === 'conversation' || !options.queuedChatStreams.size) {
    activeDurableId = null;
    options.setActiveDurableExecutionId(null);
  }
  if (!activeTaskId && !activeDurableId) {
    options.setReasoningStages([]);
    options.stopThinkingTrace();
  }

  options.clearSelection();

  options.setLiveConversationMessages(
    options.getLiveConversationMessages().filter(
      message =>
        (message.responseEntry?.mode
          ?? message.meta?.bufferSource
          ?? (message.meta?.liveConversation ? 'conversation' : undefined)) !== target,
    ),
  );

  if (target !== 'terminal') {
    const newId = options.generateSessionId();
    options.persistSessionId(newId);
  }

  options.messages.update(current => options.replaceBufferSlice(current, target, []));
  options.logInfo(`[ChatInterface] ${target} buffer cleared successfully`);
}
