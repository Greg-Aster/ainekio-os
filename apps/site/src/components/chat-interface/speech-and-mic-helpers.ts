import type { SpeechOutputState } from '../../lib/client/assistant-speech-preference';

export function formatSpeechOutputLabel(state: SpeechOutputState): string {
  if (state === 'off') return 'Off';
  if (state === 'browser') return 'Browser';
  return 'Body Control';
}

export async function fetchVoiceSettingsSnapshot(
  apiFetch: (url: string, init?: RequestInit) => Promise<Response>,
  readJsonSafe: <T>(res: Response) => Promise<T | null>,
  signal: AbortSignal,
): Promise<Record<string, any>> {
  const response = await apiFetch('/api/voice-settings', { signal });
  if (!response.ok) throw new Error(`Unable to load speech settings (${response.status})`);
  const settings = await readJsonSafe<Record<string, any>>(response);
  if (!settings || typeof settings !== 'object') {
    throw new Error('Unable to parse speech settings response');
  }
  return settings;
}

export async function executeLoadSpeechPreference(options: {
  apiFetch: (url: string, init?: RequestInit) => Promise<Response>;
  readJsonSafe: <T>(res: Response) => Promise<T | null>;
  signal: AbortSignal;
  isCurrentAndMounted: () => boolean;
  speechOutputState: (settings: Record<string, any>) => SpeechOutputState;
  applyAssistantSpeechPreference?: (settings: Record<string, any>) => void;
  onLoaded: (output: SpeechOutputState, settings: Record<string, any>) => void;
  onError: (message: string) => void;
}): Promise<void> {
  try {
    const settings = await fetchVoiceSettingsSnapshot(options.apiFetch, options.readJsonSafe, options.signal);
    if (!options.isCurrentAndMounted()) return;
    const output = options.speechOutputState(settings);
    options.onLoaded(output, settings);
    options.applyAssistantSpeechPreference?.(settings);
  } catch (error) {
    if (options.isCurrentAndMounted()) options.onError((error as Error).message);
  }
}

export async function notifyTtsQueueInterrupt(
  apiFetch: (url: string, init?: RequestInit) => Promise<Response>,
  reason: 'user-input' | 'barge-in' | 'manual-stop' | 'speech-disabled',
): Promise<void> {
  try {
    const response = await apiFetch('/api/tts-queue-interrupt', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason }),
    });
    if (!response.ok) {
      console.warn(`[tts-interrupt] Queue interruption was rejected (${response.status})`);
    }
  } catch (error) {
    console.warn('[tts-interrupt] Could not notify the queue owner:', error);
  }
}

export async function completeSpeechDestinationSwitch(options: {
  previous: SpeechOutputState;
  next: SpeechOutputState;
  payload: Record<string, any>;
  isComponentMounted: () => boolean;
  interruptSpeech: (reason: 'speech-disabled' | 'manual-stop') => Promise<void>;
  prefetchVoiceResources: () => void;
  setIgnoringSelfUpdate: (ignoring: boolean) => void;
  dispatchVoiceSettingsEvent: (payload: Record<string, any>) => void;
}): Promise<void> {
  if (options.previous === 'browser' && options.next === 'body-control') {
    await options.interruptSpeech('speech-disabled');
    if (!options.isComponentMounted()) return;
    options.prefetchVoiceResources();
  } else if (options.previous === 'body-control' && options.next === 'browser') {
    await options.interruptSpeech('manual-stop');
    if (!options.isComponentMounted()) return;
    options.prefetchVoiceResources();
  } else if (options.next !== 'off') {
    options.prefetchVoiceResources();
  }
  options.setIgnoringSelfUpdate(true);
  try {
    options.dispatchVoiceSettingsEvent(options.payload);
  } finally {
    options.setIgnoringSelfUpdate(false);
  }
}

export interface MicrophoneTranscriptRoutingOptions {
  transcript: string;
  autoSend: boolean;
  hasComposeTarget: boolean;
  isSendInProgress: () => boolean;
  getInput: () => string;
  setInput: (next: string) => void;
  showTransientSystemMessage: (message: string) => void;
  submitVoiceMessage: (text: string) => void;
}

export function routeMicrophoneTranscript(options: MicrophoneTranscriptRoutingOptions): void {
  const trimmed = options.transcript.trim();
  if (!trimmed) return;

  if (options.autoSend) {
    if (!options.hasComposeTarget) {
      options.showTransientSystemMessage(
        'The selected view is read-only. Switch to Conversation or Inner Dialogue to send voice input.',
      );
      return;
    }
    console.log('[chat-mic] Transcribed & sending:', trimmed.substring(0, 50) + (trimmed.length > 50 ? '...' : ''));
    if (options.isSendInProgress()) {
      const current = options.getInput().trim();
      options.setInput(current ? `${current} ${trimmed}` : trimmed);
      options.showTransientSystemMessage(
        'A message is already being submitted. Your voice transcript was placed in the input box.',
      );
      return;
    }
    options.submitVoiceMessage(trimmed);
    return;
  }

  console.log('[chat-mic] Transcribed:', trimmed.substring(0, 50) + (trimmed.length > 50 ? '...' : ''));
  const current = options.getInput().trim();
  options.setInput(current ? `${current} ${trimmed}` : trimmed);
}

export interface ChatMountLifecycleOptions {
  setupMediaSession: () => void;
  restoreSessionId: (storedId: string) => void;
  generateSessionId: () => string;
  connectBufferStreams: () => void;
  disconnectBufferStreams: () => void;
  detachQueuedChatStreams: () => void;
  isGuestOrAnonymous: () => boolean;
  hasSelectedViews: () => boolean;
  needsBufferReconnect: () => boolean;
  getSelectedViewsList: () => string[];
  onVoiceSettingsUpdated: () => void;
}

export function setupChatLifecycleListeners(options: ChatMountLifecycleOptions): () => void {
  let hardwareButtonsEnabled = false;
  try {
    hardwareButtonsEnabled = localStorage.getItem('mh-hardware-buttons') === 'true';
  } catch {}
  if (hardwareButtonsEnabled) {
    console.log('[chat] Hardware button capture enabled by user preference');
    options.setupMediaSession();
  }

  try {
    const storedSessionId = localStorage.getItem('mh_conversation_session_id');
    if (storedSessionId) {
      options.restoreSessionId(storedSessionId);
    } else {
      const newId = options.generateSessionId();
      localStorage.setItem('mh_conversation_session_id', newId);
    }
  } catch {
    options.generateSessionId();
  }

  options.connectBufferStreams();
  console.log('[ChatInterface] Connected to buffer streams for:', options.getSelectedViewsList());

  const handleVisibilityChange = () => {
    if (document.hidden) {
      options.disconnectBufferStreams();
      return;
    }
    if (options.isGuestOrAnonymous()) return;
    if (options.hasSelectedViews() && options.needsBufferReconnect()) {
      console.log('[chat] Tab visible, reconnecting buffer streams');
      options.connectBufferStreams();
    }
  };
  document.addEventListener('visibilitychange', handleVisibilityChange);

  window.addEventListener('voice-settings-updated', options.onVoiceSettingsUpdated);

  const aggressiveCleanup = () => {
    console.log('[chat] Page unload - force closing ALL connections');
    options.detachQueuedChatStreams();
    options.disconnectBufferStreams();
  };
  window.addEventListener('beforeunload', aggressiveCleanup);
  window.addEventListener('pagehide', aggressiveCleanup);

  return () => {
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    window.removeEventListener('beforeunload', aggressiveCleanup);
    window.removeEventListener('pagehide', aggressiveCleanup);
  };
}
