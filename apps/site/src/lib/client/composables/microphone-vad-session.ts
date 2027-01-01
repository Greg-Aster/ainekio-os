/**
 * Browser Silero VAD v5 Session Factory & Callbacks
 */

import type { RealTimeVADOptions } from '@ricky0123/vad-web';
import {
  BARGE_IN_VAD_FRAME_OPTIONS,
  IDLE_VAD_FRAME_OPTIONS,
  LIVE_PAUSE_REDEMPTION_MS,
  PRE_SPEECH_PAD_MS,
  concatFloat32Segments,
  signalMicActivity,
  type MicVADFactory,
  type MicVADLike,
} from './microphone-audio-utils';

export function formatMicStartError(err: unknown): string {
  const errorName = err instanceof DOMException ? err.name : '';
  if (errorName === 'NotAllowedError' || errorName === 'SecurityError') {
    return '🎤 Microphone permission was denied. Allow microphone access in the browser, then try again.';
  }
  if (errorName === 'NotFoundError' || errorName === 'DevicesNotFoundError') {
    return '🎤 No microphone input device was found.';
  }
  if (errorName === 'NotReadableError' || errorName === 'TrackStartError') {
    return '🎤 The microphone is already in use by another app or browser tab.';
  }
  return `🎤 Failed to start microphone${err instanceof Error && err.message ? `: ${err.message}` : '.'}`;
}

export interface BrowserVadInstanceParams {
  mode: 'dictation' | 'conversation';
  token: number;
  stream: MediaStream;
  dictationSilenceMs: number;
  createVad: MicVADFactory;
  isTokenValid: (token: number) => boolean;
  getTTSPlaying: () => boolean;
  getExternalTTSPlaying: () => boolean;
  isExternalSpeechSuppressedNow: () => boolean;
  onBargeIn?: () => void;
  setActiveVadOptions: (opts: Partial<RealTimeVADOptions>) => void;
  setRecording: (value: boolean) => void;
  updateTurnState: () => void;
  clearIncompleteTurnTimer: () => void;
  clearPendingTurnSegments: () => void;
  appendTurnSegment: (audio: Float32Array) => Float32Array;
  releaseBrowserVadSession: () => void;
  submitPcmSamplesToStt: (
    samples: Float32Array,
    opts: { checkTurn: boolean; autoSend: boolean; originToken: number },
  ) => Promise<void>;
}

export async function createConfiguredBrowserVad(params: BrowserVadInstanceParams): Promise<MicVADLike> {
  const {
    mode,
    token,
    stream,
    dictationSilenceMs,
    createVad,
    isTokenValid,
    getTTSPlaying,
    getExternalTTSPlaying,
    isExternalSpeechSuppressedNow,
    onBargeIn,
    setActiveVadOptions,
    setRecording,
    updateTurnState,
    clearIncompleteTurnTimer,
    clearPendingTurnSegments,
    appendTurnSegment,
    releaseBrowserVadSession,
    submitPcmSamplesToStt,
  } = params;

  let segmentStartedDuringExternalSpeech = false;
  let bargeInTriggeredForCurrentSegment = false;

  const initialTtsActive = getTTSPlaying() && !getExternalTTSPlaying();
  const frameOpts =
    mode === 'conversation' && initialTtsActive
      ? BARGE_IN_VAD_FRAME_OPTIONS
      : IDLE_VAD_FRAME_OPTIONS;

  return createVad({
    model: 'v5',
    baseAssetPath: '/vad/',
    onnxWASMBasePath: '/vad/',
    startOnLoad: false,
    positiveSpeechThreshold: frameOpts.positiveSpeechThreshold ?? 0.5,
    negativeSpeechThreshold: frameOpts.negativeSpeechThreshold ?? 0.35,
    minSpeechMs: frameOpts.minSpeechMs ?? 160,
    preSpeechPadMs: PRE_SPEECH_PAD_MS,
    redemptionMs: mode === 'conversation' ? LIVE_PAUSE_REDEMPTION_MS : dictationSilenceMs,
    submitUserSpeechOnPause: true,
    getStream: async () => stream,
    pauseStream: async () => {},
    resumeStream: async (s) => s,
    onSpeechStart: () => {
      if (!isTokenValid(token)) return;
      clearIncompleteTurnTimer();
      bargeInTriggeredForCurrentSegment = false;

      if (mode === 'conversation' && isExternalSpeechSuppressedNow()) {
        segmentStartedDuringExternalSpeech = true;
        return;
      }
      segmentStartedDuringExternalSpeech = false;

      if (mode === 'conversation' && getTTSPlaying()) {
        return;
      }

      setRecording(true);
      updateTurnState();
      signalMicActivity();
    },
    onSpeechRealStart: () => {
      if (!isTokenValid(token)) return;
      if (segmentStartedDuringExternalSpeech || (mode === 'conversation' && isExternalSpeechSuppressedNow())) {
        segmentStartedDuringExternalSpeech = true;
        return;
      }

      if (mode === 'conversation' && getTTSPlaying() && !getExternalTTSPlaying()) {
        bargeInTriggeredForCurrentSegment = true;
        clearPendingTurnSegments();
        onBargeIn?.();
        setActiveVadOptions(IDLE_VAD_FRAME_OPTIONS);
      }

      setRecording(true);
      updateTurnState();
      signalMicActivity();
    },
    onVADMisfire: () => {
      if (!isTokenValid(token)) return;
      segmentStartedDuringExternalSpeech = false;
      bargeInTriggeredForCurrentSegment = false;
      setRecording(false);
      updateTurnState();
    },
    onSpeechEnd: (audio: Float32Array) => {
      if (!isTokenValid(token)) return;
      setRecording(false);

      const dropForExternalEcho =
        segmentStartedDuringExternalSpeech ||
        (mode === 'conversation' && isExternalSpeechSuppressedNow());
      const dropUnconfirmedTtsBleed =
        mode === 'conversation' &&
        getTTSPlaying() &&
        !bargeInTriggeredForCurrentSegment;

      segmentStartedDuringExternalSpeech = false;
      bargeInTriggeredForCurrentSegment = false;

      if (mode === 'dictation') {
        releaseBrowserVadSession();
        if (!dropForExternalEcho && audio.length > 0) {
          void submitPcmSamplesToStt(audio, {
            checkTurn: false,
            autoSend: false,
            originToken: token,
          });
        }
        return;
      }

      updateTurnState();
      if (dropForExternalEcho || dropUnconfirmedTtsBleed || audio.length === 0) {
        return;
      }

      const combined = appendTurnSegment(audio);
      void submitPcmSamplesToStt(combined, {
        checkTurn: true,
        autoSend: true,
        originToken: token,
      });
    },
  });
}

export { concatFloat32Segments };
