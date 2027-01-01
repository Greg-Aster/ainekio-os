/**
 * Microphone, Silero VAD v5, and Live Conversation Composable
 *
 * Single authoritative client voice input owner across:
 *   1. Desktop & Mobile Web Browsers:
 *      - Single-tap dictation (`startMic` / `stopMic`): Silero VAD v5 (`@ricky0123/vad-web`)
 *        with 320 ms pre-speech lookback ring buffer (never clips first words) -> 16 kHz WAV -> Whisper.
 *      - Live Conversation mode (`toggleConversationMode`, long-press or right-click):
 *        Persistent full-duplex microphone stream + Silero VAD v5 AudioWorklet + Pipecat Smart Turn v3
 *        semantic turn detection (`/api/stt?format=wav&checkTurn=1`) + hands-free voice barge-in during
 *        local browser TTS + self-voice gating during external Body Control robot speech.
 *   2. React Native Mobile WebView (`window.ReactNativeWebView`):
 *      - Native OS speech bridge sharing the unified `isConversationMode` & turn-taking lifecycle.
 */

import { writable, get } from 'svelte/store';
import { apiFetch } from '../api-config';
import {
  BARGE_IN_VAD_FRAME_OPTIONS,
  EXTERNAL_SPEECH_REVERB_TAIL_MS,
  IDLE_VAD_FRAME_OPTIONS,
  INCOMPLETE_TURN_HOLD_MS,
  acquireHardwareMicStream,
  concatFloat32Segments,
  createWakeLockController,
  defaultCreateMicVad,
  encodePcm16Wav,
  isHeadsetAudioLabel,
  isVirtualMonitorAudioLabel,
  signalMicActivity,
  type ConversationTurnState,
  type MicVADFactory,
  type MicVADLike,
  type TranscriptMetadata,
  type UseMicrophoneOptions,
} from './microphone-audio-utils';
import { createMobileSpeechBridge } from './microphone-mobile-bridge';
import { createMediaSessionController } from './microphone-media-session';
import { createSttSubmitter } from './microphone-stt-client';
import { createHotSwapController, type ActiveSessionMode } from './microphone-hot-swap';
import { createConfiguredBrowserVad, formatMicStartError } from './microphone-vad-session';

export type {
  ConversationTurnState,
  TranscriptMetadata,
  MicVADLike,
  MicVADFactory,
  UseMicrophoneOptions,
};
export {
  isVirtualMonitorAudioLabel,
  isHeadsetAudioLabel,
  concatFloat32Segments,
  encodePcm16Wav,
};

export function useMicrophone(options: UseMicrophoneOptions) {
  const {
    getTTSPlaying,
    getExternalTTSPlaying = () => false,
    onBargeIn,
    onTranscript,
    onSystemMessage,
    isComponentMounted,
    createVad = defaultCreateMicVad,
  } = options;

  let cleanedUp = false;
  let sessionToken = 0;
  let startInProgress = false;
  const activeTimers = new Set<ReturnType<typeof setTimeout>>();

  // Configurable dictation silence window (loaded from /api/voice-settings)
  let dictationSilenceMs = 1200;
  let minDurationMs = 220;

  // Active browser Silero VAD session
  let activeVad: MicVADLike | null = null;
  let activeStream: MediaStream | null = null;
  let activeSessionMode: ActiveSessionMode = 'none';
  let pendingTurnSegments: Float32Array[] = [];
  let incompleteTurnTimer: ReturnType<typeof setTimeout> | null = null;
  let externalSpeechMutedUntilMs = 0;
  let wasExternalSpeaking = false;

  // Stores
  const isRecording = writable(false);
  const isConversationMode = writable(false);
  const conversationState = writable<ConversationTurnState>('idle');
  const isNativeMode = writable(false);
  const interimTranscript = writable('');

  function scheduleTimer(callback: () => void, delayMs: number): ReturnType<typeof setTimeout> {
    const id = setTimeout(() => {
      activeTimers.delete(id);
      if (cleanedUp || !isComponentMounted()) return;
      callback();
    }, delayMs);
    activeTimers.add(id);
    return id;
  }

  function clearTrackedTimer(id: ReturnType<typeof setTimeout> | null): null {
    if (id !== null) {
      clearTimeout(id);
      activeTimers.delete(id);
    }
    return null;
  }

  function clearAllTimers(): void {
    for (const id of activeTimers) {
      clearTimeout(id);
    }
    activeTimers.clear();
    incompleteTurnTimer = null;
    hotSwap.clearTimerRef();
    mobileBridge.clearTimers();
  }

  function safeOnTranscript(transcript: string, autoSend: boolean): void {
    if (cleanedUp || !isComponentMounted()) return;
    onTranscript(transcript, { autoSend });
  }

  function safeOnSystemMessage(message: string): void {
    if (cleanedUp || !isComponentMounted()) return;
    onSystemMessage(message);
  }

  function isExternalSpeechSuppressedNow(): boolean {
    if (getExternalTTSPlaying()) {
      wasExternalSpeaking = true;
      return true;
    }
    if (wasExternalSpeaking) {
      wasExternalSpeaking = false;
      externalSpeechMutedUntilMs = Date.now() + EXTERNAL_SPEECH_REVERB_TAIL_MS;
    }
    return Date.now() < externalSpeechMutedUntilMs;
  }

  function updateTurnState(): void {
    if (cleanedUp || (!get(isConversationMode) && activeSessionMode === 'none')) {
      conversationState.set('idle');
      return;
    }
    if (getTTSPlaying()) {
      conversationState.set('assistant_speaking');
      return;
    }
    if (get(isRecording)) {
      conversationState.set('user_speaking');
      return;
    }
    if (sttSubmitter.hasInFlightRequests()) {
      conversationState.set('processing');
      return;
    }
    conversationState.set('listening');
  }

  const wakeLock = createWakeLockController({
    isCleanedUp: () => cleanedUp,
    isComponentMounted,
    isConversationActive: () => get(isConversationMode),
  });

  const sttSubmitter = createSttSubmitter({
    isCleanedUp: () => cleanedUp,
    isComponentMounted,
    getMinDurationMs: () => minDurationMs,
    getSessionToken: () => sessionToken,
    isConversationMode,
    isRecording,
    getPendingTurnSegments: () => pendingTurnSegments,
    clearPendingTurnSegments: () => {
      pendingTurnSegments = [];
    },
    setIncompleteTurnTimer: (id) => {
      incompleteTurnTimer = id;
    },
    clearIncompleteTurnTimer: () => {
      incompleteTurnTimer = clearTrackedTimer(incompleteTurnTimer);
    },
    scheduleTimer,
    clearTrackedTimer,
    updateTurnState,
    safeOnTranscript,
    safeOnSystemMessage,
  });

  const mobileBridge = createMobileSpeechBridge({
    isCleanedUp: () => cleanedUp,
    isComponentMounted,
    getTTSPlaying,
    isRecording,
    isConversationMode,
    conversationState,
    isNativeMode,
    interimTranscript,
    scheduleTimer,
    clearTrackedTimer,
    updateTurnState,
    safeOnTranscript,
    safeOnSystemMessage,
    releaseConversationWakeLock: wakeLock.release,
  });

  const hotSwap = createHotSwapController({
    isCleanedUp: () => cleanedUp,
    isComponentMounted,
    isStartInProgress: () => startInProgress,
    getActiveSessionMode: () => activeSessionMode,
    getSessionToken: () => sessionToken,
    getActiveStream: () => activeStream,
    getPendingTurnSegments: () => pendingTurnSegments,
    scheduleTimer,
    clearTrackedTimer,
    onRebind: (mode, preservedSegments) => startBrowserVadSession(mode, { preservedSegments }),
  });

  function syncAssistantSpeechState(): void {
    if (cleanedUp) return;
    const ttsActive = getTTSPlaying();
    const externalActive = getExternalTTSPlaying();
    if (externalActive) {
      wasExternalSpeaking = true;
      pendingTurnSegments = [];
      incompleteTurnTimer = clearTrackedTimer(incompleteTurnTimer);
    } else if (wasExternalSpeaking) {
      wasExternalSpeaking = false;
      externalSpeechMutedUntilMs = Date.now() + EXTERNAL_SPEECH_REVERB_TAIL_MS;
    }

    if (activeSessionMode === 'dictation' && ttsActive) {
      stopMic();
      return;
    }

    if (activeVad && activeSessionMode === 'conversation') {
      activeVad.setOptions(
        ttsActive && !externalActive ? BARGE_IN_VAD_FRAME_OPTIONS : IDLE_VAD_FRAME_OPTIONS,
      );
    }
    updateTurnState();
  }

  function releaseBrowserVadSession(releaseOpts?: { keepDeviceListener?: boolean }): void {
    sessionToken += 1;
    hotSwap.reset(releaseOpts?.keepDeviceListener);
    incompleteTurnTimer = clearTrackedTimer(incompleteTurnTimer);
    pendingTurnSegments = [];
    activeSessionMode = 'none';

    const vadToDestroy = activeVad;
    activeVad = null;
    if (vadToDestroy) {
      void Promise.resolve(vadToDestroy.destroy()).catch(() => {});
    }

    const streamToStop = activeStream;
    activeStream = null;
    if (streamToStop) {
      try {
        streamToStop.getTracks().forEach((t) => t.stop());
      } catch {}
    }

    isRecording.set(false);
    updateTurnState();
  }

  async function startBrowserVadSession(
    mode: 'dictation' | 'conversation',
    sessionOptions?: { preservedSegments?: Float32Array[] },
  ): Promise<void> {
    if (cleanedUp || !isComponentMounted() || startInProgress) return;
    const isHotSwap = Array.isArray(sessionOptions?.preservedSegments);
    if (!isHotSwap && activeVad && activeSessionMode === mode) return;

    releaseBrowserVadSession({ keepDeviceListener: isHotSwap });
    if (sessionOptions?.preservedSegments?.length) {
      pendingTurnSegments = sessionOptions.preservedSegments.slice();
    }
    const token = ++sessionToken;
    startInProgress = true;
    let acquiredStream: MediaStream | null = null;

    try {
      const supported =
        typeof window !== 'undefined' &&
        window.isSecureContext &&
        Boolean(navigator.mediaDevices?.getUserMedia);
      if (!supported) {
        if (mode === 'conversation') {
          isConversationMode.set(false);
          wakeLock.release();
        }
        safeOnSystemMessage(
          '🎤 Microphone is unavailable in this browser context. Open the app from localhost or HTTPS and allow microphone access.',
        );
        return;
      }

      acquiredStream = await acquireHardwareMicStream();
      if (token !== sessionToken || cleanedUp || !isComponentMounted()) {
        try {
          acquiredStream.getTracks().forEach((t) => t.stop());
        } catch {}
        return;
      }

      const vad = await createConfiguredBrowserVad({
        mode,
        token,
        stream: acquiredStream,
        dictationSilenceMs,
        createVad,
        isTokenValid: (t) => t === sessionToken && !cleanedUp && isComponentMounted(),
        getTTSPlaying,
        getExternalTTSPlaying,
        isExternalSpeechSuppressedNow,
        onBargeIn,
        setActiveVadOptions: (opts) => activeVad?.setOptions(opts),
        setRecording: (value) => isRecording.set(value),
        updateTurnState,
        clearIncompleteTurnTimer: () => {
          incompleteTurnTimer = clearTrackedTimer(incompleteTurnTimer);
        },
        clearPendingTurnSegments: () => {
          pendingTurnSegments = [];
        },
        appendTurnSegment: (audio) => {
          pendingTurnSegments.push(audio);
          const combined = concatFloat32Segments(pendingTurnSegments);
          if (pendingTurnSegments.length > 1) {
            pendingTurnSegments = [combined];
          }
          return combined;
        },
        releaseBrowserVadSession,
        submitPcmSamplesToStt: sttSubmitter.submitPcmSamplesToStt,
      });

      if (token !== sessionToken || cleanedUp || !isComponentMounted()) {
        void Promise.resolve(vad.destroy()).catch(() => {});
        try {
          acquiredStream.getTracks().forEach((t) => t.stop());
        } catch {}
        return;
      }

      activeStream = acquiredStream;
      activeVad = vad;
      activeSessionMode = mode;
      hotSwap.attachTrackEndedHotSwap(acquiredStream, token);
      hotSwap.ensureDeviceChangeListener();
      await vad.start();

      if (mode === 'conversation' && pendingTurnSegments.length > 0) {
        incompleteTurnTimer = clearTrackedTimer(incompleteTurnTimer);
        incompleteTurnTimer = scheduleTimer(() => {
          incompleteTurnTimer = null;
          if (token !== sessionToken || !get(isConversationMode) || get(isRecording)) {
            return;
          }
          const held = concatFloat32Segments(pendingTurnSegments);
          pendingTurnSegments = [];
          if (held.length > 0) {
            void sttSubmitter.submitPcmSamplesToStt(held, {
              checkTurn: false,
              autoSend: true,
              originToken: token,
            });
          }
        }, INCOMPLETE_TURN_HOLD_MS);
      }

      if (mode === 'dictation') {
        isRecording.set(true);
        signalMicActivity();
      }
      updateTurnState();
    } catch (err) {
      hotSwap.clearActiveTrackEndedListener();
      hotSwap.removeDeviceChangeListener();
      if (acquiredStream) {
        try {
          acquiredStream.getTracks().forEach((t) => t.stop());
        } catch {}
      }
      if (activeStream === acquiredStream) activeStream = null;
      activeVad = null;
      activeSessionMode = 'none';
      isRecording.set(false);
      if (mode === 'conversation') {
        isConversationMode.set(false);
        wakeLock.release();
      }
      updateTurnState();
      safeOnSystemMessage(formatMicStartError(err));
    } finally {
      startInProgress = false;
      hotSwap.flushPendingAfterStart();
    }
  }

  // ---- Public API ----

  async function loadVADSettings(prefetchedConfig?: Record<string, any>): Promise<void> {
    try {
      let config = prefetchedConfig;
      if (!config) {
        const response = await apiFetch('/api/voice-settings');
        if (!response.ok) return;
        config = await response.json().catch(() => null);
      }
      const vadCfg = config?.stt?.vad ?? config?.stt?.whisper?.vad;
      if (vadCfg && typeof vadCfg === 'object') {
        if (typeof vadCfg.silenceDelay === 'number' && Number.isFinite(vadCfg.silenceDelay)) {
          dictationSilenceMs = Math.max(500, Math.min(5000, vadCfg.silenceDelay));
        }
        if (typeof vadCfg.minDuration === 'number' && Number.isFinite(vadCfg.minDuration)) {
          minDurationMs = Math.max(120, Math.min(2000, vadCfg.minDuration));
        }
      }
    } catch {
      // Retain sane defaults when offline
    }
  }

  async function startMic(): Promise<void> {
    if (cleanedUp || !isComponentMounted()) return;
    if (get(isRecording) || startInProgress) return;

    if (mobileBridge.isMobileDevice()) {
      mobileBridge.startSpeech();
      return;
    }

    await startBrowserVadSession('dictation');
  }

  function stopMic(): void {
    if (mobileBridge.isMobileDevice() && mobileBridge.isSpeechActive()) {
      mobileBridge.stopSpeech();
      return;
    }

    if (activeSessionMode === 'dictation') {
      hotSwap.reset(false);
      const vad = activeVad;
      const stream = activeStream;
      activeVad = null;
      activeStream = null;
      activeSessionMode = 'none';
      isRecording.set(false);
      updateTurnState();

      if (vad) {
        void Promise.resolve(vad.pause())
          .finally(() => {
            void Promise.resolve(vad.destroy()).catch(() => {});
            try {
              stream?.getTracks().forEach((t) => t.stop());
            } catch {}
          })
          .catch(() => {});
      } else if (stream) {
        try {
          stream.getTracks().forEach((t) => t.stop());
        } catch {}
      }
      return;
    }

    if (activeSessionMode === 'conversation' && activeVad && get(isRecording)) {
      const vad = activeVad;
      void Promise.resolve(vad.pause())
        .then(() => {
          if (activeVad === vad && get(isConversationMode)) {
            return vad.start();
          }
        })
        .catch(() => {});
    }
  }

  function toggleConversationMode(): void {
    if (cleanedUp || !isComponentMounted()) return;

    if (mobileBridge.isMobileDevice()) {
      if (get(isConversationMode) || mobileBridge.isSpeechActive()) {
        mobileBridge.stopConversationMode();
      } else {
        isConversationMode.set(true);
        void wakeLock.acquire();
        if (typeof navigator !== 'undefined' && navigator.vibrate) {
          navigator.vibrate(80);
        }
        mobileBridge.resetConversationTimeout();
        mobileBridge.startSpeech();
        updateTurnState();
      }
      return;
    }

    if (get(isConversationMode)) {
      const buffered = concatFloat32Segments(pendingTurnSegments);
      const token = sessionToken;
      isConversationMode.set(false);
      wakeLock.release();
      releaseBrowserVadSession();
      if (buffered.length > 0) {
        void sttSubmitter.submitPcmSamplesToStt(buffered, {
          checkTurn: false,
          autoSend: true,
          originToken: token,
        });
      }
    } else {
      isConversationMode.set(true);
      void wakeLock.acquire();
      updateTurnState();
      void startBrowserVadSession('conversation');
    }
  }

  const mediaSession = createMediaSessionController({
    isCleanedUp: () => cleanedUp,
    isConversationMode,
    isRecording,
    toggleConversationMode,
    stopMic,
  });

  function cleanup(): void {
    cleanedUp = true;
    clearAllTimers();
    sttSubmitter.abortAll();

    if (mobileBridge.isMobileDevice()) {
      mobileBridge.cancelSpeech();
      mobileBridge.cleanupMessageListener();
    }

    wakeLock.release();
    releaseBrowserVadSession();
    mediaSession.disableMediaSession();

    isRecording.set(false);
    isConversationMode.set(false);
    conversationState.set('idle');
    isNativeMode.set(false);
    interimTranscript.set('');
  }

  return {
    isRecording,
    isConversationMode,
    conversationState,
    isNativeMode,
    interimTranscript,
    loadVADSettings,
    startMic,
    stopMic,
    toggleConversationMode,
    syncAssistantSpeechState,
    cleanup,
    setupMediaSession: mediaSession.setupMediaSession,
    disableMediaSession: mediaSession.disableMediaSession,
    isMobileDevice: mobileBridge.isMobileDevice,
  };
}
