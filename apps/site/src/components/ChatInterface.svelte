<script lang="ts">
  import { onMount, beforeUpdate, afterUpdate, onDestroy } from 'svelte';
  import { get, writable } from 'svelte/store';
  import type { ResponseEntryReference } from '@metahuman/core/cognitive-graph-contract';
  import TerminalChat from './terminal/TerminalChat.svelte';
  import { reportChatError } from '../lib/client/system-errors';
  import MessageList from './chat/MessageList.svelte';
  import ApprovalPrompt from './ApprovalPrompt.svelte';
  import ChatComposerPanel from './chat-interface/ChatComposerPanel.svelte';
  import ChatHeaderControls from './chat-interface/ChatHeaderControls.svelte';
  import ChatWelcomeScreen from './chat-interface/ChatWelcomeScreen.svelte';
  import { COMPOSE_OPTIONS, computeToggledViews, detachStreamSource, executeClearChatBuffer, openCombinedBufferStream, runBufferCloseAuthProbe, type ComposeTarget } from './chat-interface/buffer-stream-controller';
  import { completeSpeechDestinationSwitch, executeLoadSpeechPreference, formatSpeechOutputLabel, notifyTtsQueueInterrupt, routeMicrophoneTranscript, setupChatLifecycleListeners } from './chat-interface/speech-and-mic-helpers';
  import { attachChatTaskStream, cancelActiveChatTask, enqueueUserMessageRequest, executeSubmitChatMessage, validateMemoryRecord } from './chat-interface/task-stream-controller';
  import { canWriteMemory, currentMode, isOwner, policyStore } from '../stores/security-policy';
  import { currentUserStore } from '../stores/navigation';
  import { applyAssistantSpeechPreference, nextSpeechOutputState, speechOutputState, speechOutputSettings, type SpeechOutputState } from '../lib/client/assistant-speech-preference';
  import { useTTS } from '../lib/client/composables/useTTS';
  import { useMicrophone } from '../lib/client/composables/useMicrophone';
  import { useThinkingTrace } from '../lib/client/composables/useThinkingTrace';
  import { getMessageSelectionKey, useMessages, useActivityTracking, type ChatMessage, type ReasoningStage } from '../lib/client/composables/useMessages';
  import { apiEventSource, apiFetch, readJsonSafe } from '../lib/client/api-config';
  import { buildPersonaChatPayload, buildResponsePipelineRequestBody, parseConversationStreamEvent, responsePipelineCardTypeForReply } from '../lib/client/conversation-transport';
  import { autonomyModeDefinition, nextAutonomyMode, type AutonomyMode } from '../lib/client/active-operator-modes';
  import { setActiveOperatorMode, triggerManagerSnapshot, useTriggerManager } from '../lib/stores/trigger-manager';
  import { projectBufferFeed, receiveLiveConversation, reconcileLivePresentations, replaceBufferSlice, type BufferView } from '../lib/client/buffer-feed';

  export let terminalSelected = false;
  let terminalChat: TerminalChat | undefined, terminalRunning = false;
  let input = '', loading = false, sendInProgress = false, isComponentMounted = true;
  let reasoningStages: ReasoningStage[] = [], activeChatTaskId: string | null = null;
  const reasoningStagesCount = writable(0);
  $: reasoningStagesCount.set(reasoningStages.length);
  let queuedChatStreams = new Map<string, EventSource>();
  let queuedChatStreamTargets = new Map<string, 'conversation' | 'inner'>();
  let clearEpochs: Record<ComposeTarget, number> = { conversation: 0, inner: 0, terminal: 0 };
  let bufferStream: EventSource | null = null;
  let bufferStreamDisconnected = false, bufferStreamError = '', bufferAuthProbeInFlight = false;
  let liveConversationMessages: ChatMessage[] = [];
  let selectedViews = new Set<BufferView>(['conversation']), activeDurableExecutionId: string | null = null;

  function isGuestOrAnonymousSession(): boolean {
    const role = (typeof $policyStore !== 'undefined' ? $policyStore?.role : undefined)
      ?? (typeof $currentUserStore !== 'undefined' ? $currentUserStore?.role : undefined);
    return role === 'guest' || role === 'anonymous';
  }

  $: isGuestSession = ($policyStore?.role ?? $currentUserStore?.role) === 'guest'
    || ($policyStore?.role ?? $currentUserStore?.role) === 'anonymous';
  $: if (terminalSelected && $isOwner) toggleView('terminal', true);
  $: if (!$isOwner && selectedViews.has('terminal')) {
    const next = new Set(selectedViews);
    next.delete('terminal');
    if (next.size === 0) next.add('conversation');
    selectedViews = next;
    if (bufferStream) connectMultipleBufferStreams();
  }
  $: if (isGuestSession && bufferStream) {
    disconnectAllBufferStreams(); bufferStreamDisconnected = false; bufferStreamError = '';
  }

  const composeOptions = COMPOSE_OPTIONS;
  let composeTarget: ComposeTarget | null = 'conversation';
  $: availableComposeOptions = composeOptions.filter(option => selectedViews.has(option.target)
    && (option.target !== 'terminal' || $isOwner));
  $: if (availableComposeOptions.length === 1 || !availableComposeOptions.some(option => option.target === composeTarget)) {
    composeTarget = availableComposeOptions[0]?.target ?? null;
  }
  $: showComposeSelector = selectedViews.size > 1 && availableComposeOptions.length > 0;
  let mode: 'conversation' | 'inner' = 'conversation';
  $: mode = composeTarget === 'inner' ? 'inner' : 'conversation';

  let transientStatus = '', transientStatusTimer: ReturnType<typeof setTimeout> | null = null;
  let messagesContainer: HTMLDivElement, shouldAutoScroll = true, visibilityCleanup: (() => void) | null = null;
  let ttsEnabled = true;
  let speechOutput: SpeechOutputState = 'browser', speechPreferenceLoading = true, speechPreferenceError = '';
  $: speechOutputLabel = formatSpeechOutputLabel(speechOutput);
  let autonomyMode: AutonomyMode = 'reactive', activeOperatorLoading = false, releaseTriggerManager: (() => void) | undefined;
  $: if ($triggerManagerSnapshot?.autonomyMode) autonomyMode = $triggerManagerSnapshot.autonomyMode;
  $: activeOperatorMode = autonomyModeDefinition(autonomyMode);
  let ignoringSelfVoiceUpdate = false, speechPrefRead: AbortController | null = null, speechPrefSeq = 0;

  const ttsApi = useTTS();
  const { isPlaying: ttsIsPlaying } = ttsApi;
  const ttsIsExternalSpeaking = ttsApi.isExternalSpeaking ?? writable(false);
  const messagesApi = useMessages({ getMode: () => composeTarget ?? 'conversation', onTransientSystemMessage: showTransientSystemMessage });
  const { messages, selectedMessage, selectedMessageKey, conversationSessionId } = messagesApi;
  $: displayMessages = projectBufferFeed($messages, selectedViews, liveConversationMessages);

  function showTransientSystemMessage(message: string) {
    transientStatus = message;
    if (transientStatusTimer) clearTimeout(transientStatusTimer);
    transientStatusTimer = setTimeout(() => { transientStatus = ''; transientStatusTimer = null; }, 10_000);
  }

  function showChatError(error: unknown, eventId?: string, record = true) {
    const message = error instanceof Error ? error.message : String(error);
    messagesApi.pushMessage('system', `Error: ${message}`);
    if (record) void reportChatError(error, { eventId }).catch(failure => console.error('[chat] Error evidence was not recorded:', failure));
  }

  function pushComposedInput(content: string, target: 'conversation' | 'inner' = mode) {
    messagesApi.pushMessage(target === 'inner' ? 'thought' : 'user', content, undefined, {
      bufferSource: target, ...(target === 'inner' ? { type: 'user_thought', unvoiced: true } : {}),
    });
  }

  function pushGeneratedResponse(content: string, target: 'conversation' | 'inner', taskId: string, responseEntry?: ResponseEntryReference, meta: Record<string, any> = {}) {
    if (typeof content !== 'string' || !content.trim()) return;
    liveConversationMessages = receiveLiveConversation(liveConversationMessages, {
      role: target === 'inner' ? 'reflection' : 'assistant', content, timestamp: Date.now(),
      taskId, responseEntry, meta: { ...meta, bufferSource: responseEntry?.mode ?? target },
    });
  }

  const activityApi = useActivityTracking({
    shouldPing: () => {
      const role = $policyStore?.role ?? $currentUserStore?.role;
      return Boolean(role && role !== 'guest' && role !== 'anonymous');
    },
  });

  const mic = useMicrophone({
    getTTSPlaying: () => get(ttsIsPlaying),
    getExternalTTSPlaying: () => get(ttsIsExternalSpeaking),
    onBargeIn: () => { void interruptAssistantSpeech('barge-in'); },
    onTranscript: (transcript: string, meta) => routeMicrophoneTranscript({
      transcript, autoSend: meta?.autoSend ?? get(mic.isConversationMode), hasComposeTarget: Boolean(composeTarget),
      isSendInProgress: () => sendInProgress, getInput: () => input, setInput: next => { input = next; },
      showTransientSystemMessage, submitVoiceMessage: text => { void submitMessage(text, true); },
    }),
    onSystemMessage: (message: string) => messagesApi.pushMessage('system', message),
    isComponentMounted: () => isComponentMounted,
  });
  const { isRecording: micIsRecording, interimTranscript: micInterimTranscript, isConversationMode: micIsConversationMode } = mic;
  let lastTTSPlayingForMic = false, lastExternalTTSForMic = false;
  $: if ($ttsIsPlaying !== lastTTSPlayingForMic || $ttsIsExternalSpeaking !== lastExternalTTSForMic) {
    lastTTSPlayingForMic = $ttsIsPlaying; lastExternalTTSForMic = $ttsIsExternalSpeaking;
    mic.syncAssistantSpeechState?.();
  }

  const thinkingTraceApi = useThinkingTrace({ reasoningStagesCount });
  const { statusLabel: thinkingStatusLabel, steps: thinkingSteps, showIndicator: showThinkingIndicator } = thinkingTraceApi;

  async function loadSpeechPreference(): Promise<void> {
    speechPrefRead?.abort();
    const controller = (speechPrefRead = new AbortController()), seq = ++speechPrefSeq;
    speechPreferenceLoading = true;
    try {
      await executeLoadSpeechPreference({
        apiFetch, readJsonSafe, signal: controller.signal,
        isCurrentAndMounted: () => seq === speechPrefSeq && !controller.signal.aborted && isComponentMounted,
        speechOutputState,
        applyAssistantSpeechPreference: typeof applyAssistantSpeechPreference === 'function' ? applyAssistantSpeechPreference : undefined,
        onLoaded: (output, settings) => {
          speechOutput = output; ttsEnabled = output !== 'off'; speechPreferenceError = ''; saveChatPrefs();
          void mic.loadVADSettings(settings);
          if (ttsEnabled) ttsApi.prefetchVoiceResources(settings); else ttsApi.refreshVoiceSettings(settings);
        },
        onError: msg => { speechPreferenceError = msg; },
      });
    } finally {
      if (speechPrefRead === controller) speechPrefRead = null;
      if (seq === speechPrefSeq) speechPreferenceLoading = false;
    }
  }

  function loadChatPrefs() {
    try {
      const raw = localStorage.getItem('chatPrefs');
      if (!raw) { ttsEnabled = true; return; }
      const p = JSON.parse(raw);
      ttsEnabled = p.speechDisabled !== true;
    } catch { ttsEnabled = true; }
  }

  function saveChatPrefs() {
    try {
      const raw = localStorage.getItem('chatPrefs');
      const prefs = raw ? JSON.parse(raw) : {};
      delete prefs.ttsEnabled;
      Object.assign(prefs, { speechDisabled: !ttsEnabled });
      localStorage.setItem('chatPrefs', JSON.stringify(prefs));
    } catch {}
  }

  async function toggleAssistantSpeech(): Promise<void> {
    if (isGuestOrAnonymousSession()) return;
    const previous = speechOutput, next = nextSpeechOutputState(previous), payload = speechOutputSettings(next);
    speechPrefSeq += 1; speechPrefRead?.abort(); speechPrefRead = null; speechPreferenceLoading = true;
    try {
      const response = await apiFetch('/api/voice-settings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(speechOutputSettings(next)),
      });
      if (!isComponentMounted) return;
      if (!response.ok) throw new Error(`Unable to save speech output (${response.status})`);
      speechOutput = next;
      ttsEnabled = next !== 'off';
      speechPreferenceError = '';
      saveChatPrefs();
      if (typeof applyAssistantSpeechPreference === 'function') applyAssistantSpeechPreference(payload);
      if (next === 'off') {
        await interruptAssistantSpeech('speech-disabled');
        if (!isComponentMounted) return;
      }
      await completeSpeechDestinationSwitch({
        previous, next, payload, isComponentMounted: () => isComponentMounted,
        interruptSpeech: reason => interruptAssistantSpeech(reason),
        prefetchVoiceResources: () => ttsApi.prefetchVoiceResources(),
        setIgnoringSelfUpdate: val => { ignoringSelfVoiceUpdate = val; },
        dispatchVoiceSettingsEvent: detail => {
          if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
            window.dispatchEvent(new CustomEvent('voice-settings-updated', { detail }));
          }
        },
      });
    } catch (error) {
      if (isComponentMounted) speechPreferenceError = (error as Error).message;
    } finally {
      if (isComponentMounted) speechPreferenceLoading = false;
    }
  }

  async function interruptAssistantSpeech(
    reason: 'user-input' | 'barge-in' | 'manual-stop' | 'speech-disabled',
    options?: { localOnly?: boolean },
  ): Promise<void> {
    ttsApi.interruptPlayback(reason === 'speech-disabled' ? 'disabled' : 'interrupted');
    if (options?.localOnly ?? (reason === 'user-input')) return;
    await notifyTtsQueueInterrupt(apiFetch, reason);
  }

  async function speakMessageInBrowser(content: string): Promise<void> {
    const unlocked = await ttsApi.ensureAudioUnlocked();
    if (!isComponentMounted) return;
    if (!unlocked) { showTransientSystemMessage('Browser audio could not start. Click Speak again.'); return; }
    if (speechOutput === 'browser') {
      await interruptAssistantSpeech('manual-stop');
      if (!isComponentMounted) return;
    } else {
      ttsApi.stopActiveAudio('interrupted'); ttsApi.cancelInFlightTts('interrupted');
    }
    void ttsApi.speak(content);
  }

  function handleVoiceSettingsUpdate() { if (!ignoringSelfVoiceUpdate) void loadSpeechPreference(); }
  function detachEventSource(target: EventSource | null) { detachStreamSource(target); }
  function detachAllQueuedChatStreams() {
    queuedChatStreams.forEach(stream => detachEventSource(stream));
    queuedChatStreams.clear(); queuedChatStreamTargets.clear();
  }
  function disconnectAllBufferStreams() { detachEventSource(bufferStream); bufferStream = null; }

  onMount(() => {
    loadChatPrefs(); void loadSpeechPreference();
    releaseTriggerManager = useTriggerManager();
    visibilityCleanup = setupChatLifecycleListeners({
      setupMediaSession: () => mic.setupMediaSession(),
      restoreSessionId: storedId => conversationSessionId.set(storedId),
      generateSessionId: () => messagesApi.generateSessionId(),
      connectBufferStreams: connectMultipleBufferStreams,
      disconnectBufferStreams: disconnectAllBufferStreams,
      detachQueuedChatStreams: detachAllQueuedChatStreams,
      isGuestOrAnonymous: isGuestOrAnonymousSession,
      hasSelectedViews: () => selectedViews.size > 0,
      needsBufferReconnect: () => !bufferStream || bufferStream.readyState === (typeof EventSource !== 'undefined' && typeof EventSource.CLOSED === 'number' ? EventSource.CLOSED : 2),
      getSelectedViewsList: () => Array.from(selectedViews),
      onVoiceSettingsUpdated: handleVoiceSettingsUpdate,
    });
  });

  onDestroy(() => {
    isComponentMounted = false; speechPrefRead?.abort(); speechPrefRead = null;
    visibilityCleanup?.(); detachAllQueuedChatStreams(); disconnectAllBufferStreams();
    activityApi.clearActivity(); thinkingTraceApi.stop(); releaseTriggerManager?.();
    if (transientStatusTimer) clearTimeout(transientStatusTimer);
    if (typeof window !== 'undefined') window.removeEventListener('voice-settings-updated', handleVoiceSettingsUpdate);
    ttsApi.cleanup(); mic.disableMediaSession(); mic.cleanup();
  });

  beforeUpdate(() => {
    if (messagesContainer) shouldAutoScroll = messagesContainer.scrollHeight - messagesContainer.clientHeight - messagesContainer.scrollTop <= 1;
  });
  afterUpdate(() => { if (shouldAutoScroll && messagesContainer) messagesContainer.scrollTop = messagesContainer.scrollHeight; });

  async function enqueueUserMessageTask(taskInput: Record<string, any>) { return enqueueUserMessageRequest(apiFetch, readJsonSafe, taskInput); }

  function openChatTaskStream(taskId: string, target: 'conversation' | 'inner', card?: { type: string; data: Record<string, any> }) {
    attachChatTaskStream({
      taskId, target, card, isComponentMounted: () => isComponentMounted, getClearEpoch: t => clearEpochs[t] ?? 0,
      apiEventSource, closedReadyState: typeof EventSource !== 'undefined' && typeof EventSource.CLOSED === 'number' ? EventSource.CLOSED : 2,
      parseConversationStreamEvent, queuedChatStreams, queuedChatStreamTargets,
      getActiveChatTaskId: () => activeChatTaskId, setActiveChatTaskId: id => { activeChatTaskId = id; },
      getActiveDurableExecutionId: () => activeDurableExecutionId, setActiveDurableExecutionId: id => { activeDurableExecutionId = id; },
      setLoading: next => { loading = next; }, getReasoningStages: () => reasoningStages, setReasoningStages: next => { reasoningStages = next; },
      thinkingTraceApi, pushGeneratedResponse, pushSystemMessage: content => messagesApi.pushMessage('system', content), showChatError,
    });
  }

  async function sendMessage() { return submitMessage(input, false); }

  async function submitMessage(submittedInput: string, isDirectText: boolean) {
    await executeSubmitChatMessage({
      submittedInput, isDirectText, composeTarget, mode, isOwner: Boolean($isOwner), terminalChat,
      sessionId: $conversationSessionId, cognitiveMode: $currentMode, selectedMessage: $selectedMessage,
      isSendInProgress: () => sendInProgress, setSendInProgress: val => { sendInProgress = val; },
      getInput: () => input, setInput: val => { input = val; }, getClearEpoch: t => clearEpochs[t] ?? 0,
      isComponentMounted: () => isComponentMounted, isLoading: () => loading, ttsEnabled, ttsApi, messagesApi, thinkingTraceApi,
      setReasoningStages: next => { reasoningStages = next; }, getCurrentSelectedMessage: () => $selectedMessage,
      interruptUserInputSpeech: () => interruptAssistantSpeech('user-input'),
      enqueueTask: enqueueUserMessageTask, pushComposedInput, openChatTaskStream, showChatError, showTransientSystemMessage,
      reportChatError: err => reportChatError(err), hasQueuedStreams: () => queuedChatStreams.size > 0,
      responsePipelineCardTypeForReply, buildResponsePipelineRequestBody, buildPersonaChatPayload,
    });
  }

  async function stopRequest() {
    if (!activeChatTaskId) return;
    try { await cancelActiveChatTask(apiFetch, readJsonSafe, activeChatTaskId); } catch (error) { showChatError(error); }
  }

  async function handleKeyPress(e: KeyboardEvent) {
    activityApi.signalActivity();
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); await sendMessage(); }
  }

  async function handleDelete(relPath: string) {
    if (!$canWriteMemory) return;
    if (!(await messagesApi.deleteMessage(relPath))) alert('Failed to delete message');
  }

  function toggleView(view: BufferView, include = false) {
    const { nextViews, changed } = computeToggledViews(selectedViews, view, Boolean($isOwner), include);
    if (!changed) return;
    selectedViews = nextViews;
    if (bufferStream || bufferStreamDisconnected) connectMultipleBufferStreams();
  }

  function probeSessionAfterBufferClose() {
    runBufferCloseAuthProbe({
      isInFlight: () => bufferAuthProbeInFlight, setInFlight: val => { bufferAuthProbeInFlight = val; },
      apiFetch: typeof apiFetch === 'function' ? apiFetch : undefined, isComponentMounted: () => isComponentMounted,
      getBufferStream: () => bufferStream, setBufferStreamError: msg => { bufferStreamError = msg; },
      dispatchAuthFailure: () => {
        if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
          window.dispatchEvent(new CustomEvent('mh:api-auth-failure', { detail: { path: '/api/buffer-stream', status: 401 } }));
        }
      },
    });
  }

  function connectMultipleBufferStreams() {
    openCombinedBufferStream({
      disconnectExisting: disconnectAllBufferStreams, isComponentMounted: () => isComponentMounted,
      isDocumentHidden: () => typeof document !== 'undefined' && Boolean(document.hidden),
      isGuestOrAnonymous: isGuestOrAnonymousSession, selectedViews, isOwner: Boolean($isOwner), apiEventSource,
      closedReadyState: typeof EventSource !== 'undefined' && typeof EventSource.CLOSED === 'number' ? EventSource.CLOSED : 2,
      getBufferStream: () => bufferStream, setBufferStream: next => { bufferStream = next; },
      setConnectionState: (disconnected, err) => { bufferStreamDisconnected = disconnected; bufferStreamError = err; },
      messages, replaceBufferSlice,
      reconcileLivePresentations: typeof reconcileLivePresentations === 'function' ? reconcileLivePresentations : undefined,
      receiveLiveConversation: typeof receiveLiveConversation === 'function' ? receiveLiveConversation : undefined,
      getLiveConversationMessages: () => (typeof liveConversationMessages !== 'undefined' ? liveConversationMessages : []),
      setLiveConversationMessages: next => { if (typeof liveConversationMessages !== 'undefined') liveConversationMessages = next; },
      getActiveDurableExecutionId: () => (typeof activeDurableExecutionId !== 'undefined' ? activeDurableExecutionId : null),
      setActiveDurableExecutionId: id => { if (typeof activeDurableExecutionId !== 'undefined') activeDurableExecutionId = id; },
      getConversationSessionId: () => (typeof $conversationSessionId !== 'undefined' ? $conversationSessionId : undefined),
      hasQueuedChatStreams: () => (typeof queuedChatStreams !== 'undefined' ? queuedChatStreams.size > 0 : false),
      clearReasoningStages: () => { if (typeof reasoningStages !== 'undefined') reasoningStages = []; },
      getThinkingTraceApi: () => (typeof thinkingTraceApi !== 'undefined' ? thinkingTraceApi : undefined),
      onError: err => { if (typeof showChatError === 'function') showChatError(err); },
      onPermanentClose: probeSessionAfterBufferClose, logError: (...args) => console.error(...args),
    });
  }

  async function cycleActiveOperatorMode() {
    if (!$isOwner || activeOperatorLoading) return;
    const nextMode = nextAutonomyMode(autonomyMode);
    if (nextMode === 'full' && !confirm('Enable fully autonomous mode? Active Operator may admit completion-driven robot workflow chains.')) return;
    activeOperatorLoading = true;
    try { await setActiveOperatorMode(nextMode); autonomyMode = nextMode; }
    catch (error) { console.error('[active-operator] Error changing mode:', error); }
    finally { activeOperatorLoading = false; }
  }

  async function handleValidate(relPath: string, status: 'correct' | 'incorrect') {
    if (!$canWriteMemory) return;
    try { await validateMemoryRecord(apiFetch, readJsonSafe, relPath, status); } catch (e) { alert((e as Error).message); }
  }

  async function clearChat() {
    await executeClearChatBuffer({
      target: composeTarget, isGuestOrAnonymous: isGuestOrAnonymousSession, isComponentMounted: () => isComponentMounted,
      clearServerBuffer: target => messagesApi.clearServerBuffer(target), showTransientSystemMessage,
      clearEpochs, setClearEpochs: next => { clearEpochs = next; }, queuedChatStreams, queuedChatStreamTargets,
      getActiveChatTaskId: () => activeChatTaskId, setActiveChatTaskId: id => { activeChatTaskId = id; },
      getActiveDurableExecutionId: () => activeDurableExecutionId, setActiveDurableExecutionId: id => { activeDurableExecutionId = id; },
      setLoading: next => { loading = next; }, setReasoningStages: next => { reasoningStages = next; },
      stopThinkingTrace: () => thinkingTraceApi.stop(), clearSelection: () => messagesApi.clearSelection(),
      getLiveConversationMessages: () => liveConversationMessages, setLiveConversationMessages: next => { liveConversationMessages = next; },
      generateSessionId: () => messagesApi.generateSessionId(),
      persistSessionId: id => { try { localStorage.setItem('mh_conversation_session_id', id); } catch {} },
      messages, replaceBufferSlice, logWarn: (...args) => console.warn(...args), logInfo: (...args) => console.log(...args),
    });
  }
</script>

<div class="chat-interface">
  <ChatHeaderControls
    {selectedViews} isOwner={$isOwner} {isGuestSession} {activeOperatorMode} {activeOperatorLoading}
    {composeTarget} hasDisplayMessages={displayMessages.length > 0} {bufferStreamDisconnected} {bufferStreamError}
    onToggleView={toggleView} onCycleActiveOperatorMode={cycleActiveOperatorMode}
    onClearChat={clearChat} onReconnectBufferStreams={connectMultipleBufferStreams}
  >
    <div slot="quick-audio" class="quick-audio">
      <button
        class="icon-btn {ttsEnabled ? 'tts-active' : ''}"
        title={isGuestSession
          ? `Speech: ${speechOutputLabel} (Read-only in guest sessions)`
          : `Speech: ${speechOutputLabel}. Click to switch to ${formatSpeechOutputLabel(nextSpeechOutputState(speechOutput))}.`}
        aria-label={`Speech output: ${speechOutputLabel}`}
        disabled={speechPreferenceLoading || isGuestSession}
        on:click={toggleAssistantSpeech}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><path d="M3 10v4h4l5 5V5L7 10H3zM16.5 12a4.5 4.5 0 00-1.5-3.356V15.356A4.5 4.5 0 0016.5 12z"></path></svg>
        <span>{speechOutputLabel}</span>
      </button>
      {#if speechPreferenceError}<span role="alert">{speechPreferenceError}</span>{/if}
    </div>
  </ChatHeaderControls>

  <div class="chat-main-area">
    <div class="messages-panel">
      <div class="messages-container" bind:this={messagesContainer}>
        {#if selectedViews.has('terminal')}
          {#if $isOwner}<TerminalChat bind:this={terminalChat} bind:running={terminalRunning} />
          {:else}<p>Terminal access is restricted to the installation owner.</p>{/if}
        {/if}
        {#if displayMessages.length === 0 && !selectedViews.has('terminal')}
          <ChatWelcomeScreen {selectedViews} {composeTarget} onSelectSuggestion={(prompt) => { input = prompt; void sendMessage(); }} />
        {:else}
          <MessageList
            messages={displayMessages} selectedMessageKey={$selectedMessageKey} {reasoningStages}
            showThinkingIndicator={$showThinkingIndicator} thinkingSteps={$thinkingSteps} thinkingStatusLabel={$thinkingStatusLabel}
            on:messageClick={(e) => {
              const clickedKey = getMessageSelectionKey(e.detail.message);
              if (clickedKey && $selectedMessageKey === clickedKey) messagesApi.clearSelection();
              else messagesApi.selectMessage(e.detail.message);
            }}
            on:deleteMessage={(e) => handleDelete(e.detail.relPath)}
            on:validateMessage={(e) => handleValidate(e.detail.relPath, e.detail.status)}
            on:speakMessage={(e) => {
              void speakMessageInBrowser(e.detail.content);
            }}
          />
        {/if}
      </div>

      <ApprovalPrompt />

      <ChatComposerPanel
        bind:input loading={composeTarget === 'terminal' ? terminalRunning : loading}
        {composeTarget} {showComposeSelector} {availableComposeOptions} {transientStatus}
        selectedMessage={$selectedMessage} isRecording={$micIsRecording}
        isConversationMode={$micIsConversationMode} ttsIsPlaying={$ttsIsPlaying} interimTranscript={$micInterimTranscript}
        onSelectComposeTarget={(target) => { composeTarget = target; }}
        on:send={sendMessage}
        on:stop={() => { if (composeTarget === 'terminal') void terminalChat?.close()?.catch(error => showTransientSystemMessage(error.message)); else void stopRequest(); }}
        on:keypress={(e) => handleKeyPress(e.detail.event)}
        on:micClick={() => {
          if ($micIsConversationMode) { mic.toggleConversationMode(); return; }
          if ($micIsRecording) mic.stopMic(); else mic.startMic();
        }}
        on:micLongPress={() => {
          if (!$micIsConversationMode) messagesApi.pushMessage('system', '🎤 Live conversation active — speak naturally (tap mic to exit).');
          mic.toggleConversationMode();
        }}
        on:micContextMenu={() => {
          if (!$micIsConversationMode) messagesApi.pushMessage('system', '🎤 Live conversation active — speak naturally (tap mic to exit).');
          mic.toggleConversationMode();
        }}
        on:ttsStop={() => { void interruptAssistantSpeech('manual-stop'); }}
        on:ttsStopAndListen={() => { void interruptAssistantSpeech('barge-in'); if (!$micIsConversationMode) void mic.startMic(); }}
        on:clearSelection={() => messagesApi.clearSelection()}
      />
    </div>
  </div>
</div>

<style>
  .chat-interface { @apply flex flex-col h-full w-full overflow-hidden; }
  .messages-container { @apply flex-1 overflow-y-auto overflow-x-hidden; }
  .chat-main-area, .messages-panel { @apply flex flex-col flex-1 overflow-hidden; }
  .quick-audio { @apply flex items-center gap-2 flex-wrap; }
  .icon-btn { @apply inline-flex items-center gap-1 px-2 py-1.5 border border-black/15 bg-white text-gray-900 rounded-md cursor-pointer; }
  :global(.dark) .icon-btn { @apply border-white/20 bg-gray-900 text-gray-100; }
  .icon-btn.tts-active { @apply bg-green-600 text-white border-green-600; box-shadow: 0 0 8px 2px rgba(34, 197, 94, 0.5); }
  :global(.dark) .icon-btn.tts-active { @apply bg-green-500 border-green-500; }
  @media (max-width: 640px) { .icon-btn { padding: 0.35rem 0.45rem; min-width: unset; } }
</style>
