/**
 * React Native WebView Native Speech Bridge Controller
 */

import { get, type Writable } from 'svelte/store';
import {
  MOBILE_CONVERSATION_TIMEOUT_MS,
  MOBILE_RESTART_COOLDOWN_MS,
  isRunningInReactNativeWebView,
  postToReactNative,
  signalMicActivity,
  type ConversationTurnState,
} from './microphone-audio-utils';

export interface MobileSpeechBridgeDeps {
  isCleanedUp: () => boolean;
  isComponentMounted: () => boolean;
  getTTSPlaying: () => boolean;
  isRecording: Writable<boolean>;
  isConversationMode: Writable<boolean>;
  conversationState: Writable<ConversationTurnState>;
  isNativeMode: Writable<boolean>;
  interimTranscript: Writable<string>;
  scheduleTimer: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  clearTrackedTimer: (id: ReturnType<typeof setTimeout> | null) => null;
  updateTurnState: () => void;
  safeOnTranscript: (transcript: string, autoSend: boolean) => void;
  safeOnSystemMessage: (message: string) => void;
  releaseConversationWakeLock: () => void;
}

export function createMobileSpeechBridge(deps: MobileSpeechBridgeDeps) {
  let isMobileDevice = isRunningInReactNativeWebView();
  let mobileSpeechActive = false;
  let mobileMessageHandler: ((event: MessageEvent) => void) | null = null;
  let mobileInactivityTimer: ReturnType<typeof setTimeout> | null = null;
  let mobileRestartTimer: ReturnType<typeof setTimeout> | null = null;

  function isTrustedMobileMessageEvent(event: MessageEvent): boolean {
    const expectedOrigin =
      typeof window !== 'undefined' && window.location?.origin ? window.location.origin : '';
    if (typeof event.origin === 'string' && event.origin !== '' && event.origin !== expectedOrigin) {
      return false;
    }
    if (event.source != null && typeof window !== 'undefined' && event.source !== window) {
      return false;
    }
    return true;
  }

  function resetConversationTimeout(): void {
    mobileInactivityTimer = deps.clearTrackedTimer(mobileInactivityTimer);
    if (!get(deps.isConversationMode)) return;
    mobileInactivityTimer = deps.scheduleTimer(() => {
      stopConversationMode();
    }, MOBILE_CONVERSATION_TIMEOUT_MS);
  }

  function scheduleTurnRestart(): void {
    if (!get(deps.isConversationMode) || deps.isCleanedUp() || !deps.isComponentMounted()) return;
    mobileRestartTimer = deps.clearTrackedTimer(mobileRestartTimer);
    const pollAfterTts = () => {
      if (!get(deps.isConversationMode) || deps.isCleanedUp() || !deps.isComponentMounted()) return;
      if (deps.getTTSPlaying()) {
        deps.conversationState.set('assistant_speaking');
        mobileRestartTimer = deps.scheduleTimer(pollAfterTts, 200);
        return;
      }
      mobileRestartTimer = deps.scheduleTimer(() => {
        if (!get(deps.isConversationMode) || deps.isCleanedUp() || !deps.isComponentMounted() || deps.getTTSPlaying()) {
          if (get(deps.isConversationMode) && deps.getTTSPlaying()) {
            mobileRestartTimer = deps.scheduleTimer(pollAfterTts, 200);
          }
          return;
        }
        resetConversationTimeout();
        startSpeech();
      }, MOBILE_RESTART_COOLDOWN_MS);
    };
    mobileRestartTimer = deps.scheduleTimer(pollAfterTts, 250);
  }

  function setupMessageListener(): void {
    if (!isMobileDevice || mobileMessageHandler || deps.isCleanedUp()) return;

    mobileMessageHandler = (event: MessageEvent) => {
      if (deps.isCleanedUp() || !deps.isComponentMounted() || !isTrustedMobileMessageEvent(event)) return;
      try {
        const data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
        if (!data || typeof data !== 'object' || !data.type) return;

        switch (data.type) {
          case 'speech-start':
            deps.isRecording.set(true);
            deps.isNativeMode.set(true);
            mobileSpeechActive = true;
            deps.updateTurnState();
            signalMicActivity();
            break;

          case 'speech-end':
            mobileSpeechActive = false;
            break;

          case 'speech-result': {
            const transcript = typeof data.transcript === 'string' ? data.transcript : '';
            const isFinal = data.isFinal !== false;
            if (isFinal) {
              deps.isRecording.set(false);
              deps.isNativeMode.set(false);
              mobileSpeechActive = false;
              deps.interimTranscript.set('');
              deps.updateTurnState();

              const inConv = get(deps.isConversationMode);
              if (transcript.trim()) {
                deps.safeOnTranscript(transcript.trim(), inConv);
              }
              if (inConv) {
                scheduleTurnRestart();
              }
            } else {
              deps.interimTranscript.set(transcript);
            }
            break;
          }

          case 'speech-error': {
            const errorMsg = typeof data.error === 'string' ? data.error : 'Speech recognition error';
            deps.isRecording.set(false);
            deps.isNativeMode.set(false);
            mobileSpeechActive = false;
            deps.interimTranscript.set('');
            deps.updateTurnState();
            if (errorMsg.toLowerCase().includes('permission')) {
              deps.safeOnSystemMessage('🎤 Microphone permission denied. Please allow microphone access.');
            } else {
              deps.safeOnSystemMessage(`⚠️ Speech recognition error: ${errorMsg}`);
            }
            break;
          }
        }
      } catch {
        // Ignore malformed non-JSON messages
      }
    };

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('message', mobileMessageHandler);
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('message', mobileMessageHandler as EventListener);
    }
  }

  function cleanupMessageListener(): void {
    if (!mobileMessageHandler) return;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('message', mobileMessageHandler);
    }
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('message', mobileMessageHandler as EventListener);
    }
    mobileMessageHandler = null;
  }

  function startSpeech(): void {
    if (!isMobileDevice || deps.isCleanedUp() || !deps.isComponentMounted()) return;
    postToReactNative({ type: 'speech-start' });
  }

  function stopSpeech(): void {
    if (!isMobileDevice) return;
    postToReactNative({ type: 'speech-stop' });
    mobileSpeechActive = false;
  }

  function cancelSpeech(): void {
    if (!isMobileDevice) return;
    postToReactNative({ type: 'speech-cancel' });
    mobileSpeechActive = false;
    deps.isRecording.set(false);
    deps.isNativeMode.set(false);
    deps.interimTranscript.set('');
  }

  function stopConversationMode(): void {
    deps.isConversationMode.set(false);
    deps.releaseConversationWakeLock();
    mobileInactivityTimer = deps.clearTrackedTimer(mobileInactivityTimer);
    mobileRestartTimer = deps.clearTrackedTimer(mobileRestartTimer);
    if (mobileSpeechActive) stopSpeech();
    deps.updateTurnState();
  }

  function clearTimers(): void {
    mobileInactivityTimer = null;
    mobileRestartTimer = null;
  }

  if (typeof window !== 'undefined') {
    if (isMobileDevice) {
      setupMessageListener();
    } else {
      deps.scheduleTimer(() => {
        isMobileDevice = isRunningInReactNativeWebView();
        if (isMobileDevice) setupMessageListener();
      }, 100);
    }
  }

  return {
    isMobileDevice: () => isMobileDevice,
    isSpeechActive: () => mobileSpeechActive,
    startSpeech,
    stopSpeech,
    cancelSpeech,
    resetConversationTimeout,
    stopConversationMode,
    cleanupMessageListener,
    clearTimers,
  };
}
