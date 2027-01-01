/**
 * Microphone Audio Utilities, Hardware Selection, and WakeLock Controller
 */

import type { FrameProcessorOptions, MicVAD, RealTimeVADOptions } from '@ricky0123/vad-web';
import { apiFetch } from '../api-config';

export type ConversationTurnState =
  | 'idle'
  | 'listening'
  | 'user_speaking'
  | 'processing'
  | 'assistant_speaking';

export interface TranscriptMetadata {
  readonly autoSend: boolean;
}

export type MicVADLike = Pick<MicVAD, 'start' | 'pause' | 'destroy' | 'setOptions'>;
export type MicVADFactory = (options: Partial<RealTimeVADOptions>) => Promise<MicVADLike>;

export interface UseMicrophoneOptions {
  /** True when ANY assistant speech (browser or Body Control robot) is playing. */
  getTTSPlaying: () => boolean;
  /** True specifically when external Body Control / robot speech (outside browser AEC) is playing. */
  getExternalTTSPlaying?: () => boolean;
  /** Invoked when sustained human voice barges in over local browser TTS. */
  onBargeIn?: () => void;
  /** Invoked when a final transcript is ready. */
  onTranscript: (transcript: string, meta?: TranscriptMetadata) => void;
  /** Invoked for user-visible status/error notices. */
  onSystemMessage: (message: string) => void;
  /** Component liveness predicate. */
  isComponentMounted: () => boolean;
  /** Optional MicVAD factory override for deterministic unit testing without WASM. */
  createVad?: MicVADFactory;
}

export const VAD_SAMPLE_RATE = 16000;
export const PRE_SPEECH_PAD_MS = 320;
export const LIVE_PAUSE_REDEMPTION_MS = 360;
export const INCOMPLETE_TURN_HOLD_MS = 1350;
export const MAX_ACCUMULATED_TURN_SAMPLES = VAD_SAMPLE_RATE * 30;
export const EXTERNAL_SPEECH_REVERB_TAIL_MS = 280;

export const IDLE_VAD_FRAME_OPTIONS: Partial<FrameProcessorOptions> = {
  positiveSpeechThreshold: 0.5,
  negativeSpeechThreshold: 0.35,
  minSpeechMs: 160,
};

export const BARGE_IN_VAD_FRAME_OPTIONS: Partial<FrameProcessorOptions> = {
  positiveSpeechThreshold: 0.8,
  negativeSpeechThreshold: 0.62,
  minSpeechMs: 260,
};

export const MOBILE_RESTART_COOLDOWN_MS = 900;
export const MOBILE_CONVERSATION_TIMEOUT_MS = 30000;
export const DEVICE_HOT_SWAP_DEBOUNCE_MS = 300;
export const TRACK_ENDED_HOT_SWAP_DEBOUNCE_MS = 220;

const HEADSET_AUDIO_LABEL_RE =
  /(?:^|[^a-z0-9])(bluetooth|bluez|airpods?|earbuds?|earphones?|earpiece|headset|headphones?|hands[- ]?free|buds|shokz|aftershokz|jabra|plantronics|soundcore|beats)(?:$|[^a-z0-9])/i;

interface WakeLockSentinelLike {
  readonly released?: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: string, listener: () => void, options?: AddEventListenerOptions) => void;
}

export function isRunningInReactNativeWebView(): boolean {
  return typeof window !== 'undefined' && Boolean((window as any).ReactNativeWebView);
}

export function postToReactNative(message: object): void {
  if (isRunningInReactNativeWebView()) {
    (window as any).ReactNativeWebView.postMessage(JSON.stringify(message));
  }
}

export function isVirtualMonitorAudioLabel(label: string): boolean {
  const trimmed = label.trim();
  if (!trimmed) return false;
  return /^monitor of\b/i.test(trimmed) || /\.monitor$/i.test(trimmed);
}

export function isHeadsetAudioLabel(label: string): boolean {
  const trimmed = label.trim();
  if (!trimmed || isVirtualMonitorAudioLabel(trimmed)) return false;
  return HEADSET_AUDIO_LABEL_RE.test(trimmed);
}

export function findPreferredHeadsetInput(devices: readonly MediaDeviceInfo[]): MediaDeviceInfo | undefined {
  return devices.find(
    (dev) =>
      dev.kind === 'audioinput' &&
      Boolean(dev.deviceId) &&
      dev.deviceId !== 'default' &&
      dev.deviceId !== 'communications' &&
      Boolean(dev.label) &&
      !isVirtualMonitorAudioLabel(dev.label) &&
      isHeadsetAudioLabel(dev.label),
  );
}

export function concatFloat32Segments(
  segments: readonly Float32Array[],
  maxSamples = MAX_ACCUMULATED_TURN_SAMPLES,
): Float32Array {
  let total = 0;
  for (const seg of segments) total += seg.length;
  if (total === 0) return new Float32Array(0);
  if (segments.length === 1 && total <= maxSamples) return segments[0]!;

  const merged = new Float32Array(total);
  let offset = 0;
  for (const seg of segments) {
    merged.set(seg, offset);
    offset += seg.length;
  }
  return total > maxSamples ? merged.subarray(total - maxSamples) : merged;
}

export function encodePcm16Wav(samples: Float32Array, sampleRate = VAD_SAMPLE_RATE): ArrayBuffer {
  const byteLength = 44 + samples.length * 2;
  const buffer = new ArrayBuffer(byteLength);
  const view = new DataView(buffer);
  const writeAscii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i += 1) {
      view.setUint8(offset + i, text.charCodeAt(i));
    }
  };

  writeAscii(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  writeAscii(8, 'WAVE');
  writeAscii(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format = 1
  view.setUint16(22, 1, true); // Mono = 1 channel
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeAscii(36, 'data');
  view.setUint32(40, samples.length * 2, true);

  let offset = 44;
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    const pcm = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
    view.setInt16(offset, pcm, true);
    offset += 2;
  }
  return buffer;
}

export function signalMicActivity(): void {
  apiFetch('/api/activity-ping', { method: 'POST' }).catch(() => {});
}

let defaultVadModulePromise: Promise<typeof import('@ricky0123/vad-web')> | null = null;
export async function defaultCreateMicVad(options: Partial<RealTimeVADOptions>): Promise<MicVADLike> {
  if (!defaultVadModulePromise) {
    defaultVadModulePromise = import('@ricky0123/vad-web');
  }
  const mod = await defaultVadModulePromise;
  return mod.MicVAD.new(options);
}

export async function enumerateAudioInputsSafe(): Promise<MediaDeviceInfo[]> {
  if (typeof navigator === 'undefined' || typeof navigator.mediaDevices?.enumerateDevices !== 'function') {
    return [];
  }
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return Array.isArray(devices) ? devices.filter((d) => d.kind === 'audioinput') : [];
  } catch {
    return [];
  }
}

async function tryAcquireSpecificAudioInput(
  deviceId: string,
  baseConstraints: MediaTrackConstraints,
): Promise<MediaStream | null> {
  try {
    const candidate = await navigator.mediaDevices.getUserMedia({
      audio: { ...baseConstraints, deviceId: { exact: deviceId } },
      video: false,
    });
    const label = candidate.getAudioTracks?.()[0]?.label ?? '';
    if (!isVirtualMonitorAudioLabel(label)) {
      return candidate;
    }
    candidate.getTracks().forEach((t) => t.stop());
  } catch {
    // Device may have disconnected or rejected exact constraint
  }
  return null;
}

export async function acquireHardwareMicStream(): Promise<MediaStream> {
  const baseConstraints: MediaTrackConstraints = {
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  };

  // 1. Call getUserMedia synchronously first so iOS Safari / WebKit preserves transient user-gesture activation.
  const initial = await navigator.mediaDevices.getUserMedia({
    audio: baseConstraints,
    video: false,
  });
  const firstTrack = initial.getAudioTracks?.()[0];
  const firstLabel = firstTrack?.label ?? '';
  if (!isVirtualMonitorAudioLabel(firstLabel)) {
    if (!isHeadsetAudioLabel(firstLabel)) {
      const postGrantInputs = await enumerateAudioInputsSafe();
      const postGrantHeadset = findPreferredHeadsetInput(postGrantInputs);
      const currentDeviceId = firstTrack?.getSettings?.()?.deviceId;
      if (postGrantHeadset && postGrantHeadset.deviceId !== currentDeviceId) {
        const upgradedStream = await tryAcquireSpecificAudioInput(postGrantHeadset.deviceId, baseConstraints);
        if (upgradedStream) {
          try {
            initial.getTracks().forEach((t) => t.stop());
          } catch {}
          return upgradedStream;
        }
      }
    }
    return initial;
  }

  // 2. Release PulseAudio/PipeWire speaker monitor loopback and select a hardware audioinput (preferring headsets).
  try {
    initial.getTracks().forEach((t) => t.stop());
  } catch {}
  const postMonitorInputs = await enumerateAudioInputsSafe();
  const candidates = postMonitorInputs
    .filter((dev) => Boolean(dev.deviceId) && !(dev.label && isVirtualMonitorAudioLabel(dev.label)))
    .sort((a, b) => Number(isHeadsetAudioLabel(b.label ?? '')) - Number(isHeadsetAudioLabel(a.label ?? '')));

  for (const dev of candidates) {
    const candidate = await tryAcquireSpecificAudioInput(dev.deviceId, baseConstraints);
    if (candidate) {
      return candidate;
    }
  }
  throw new Error('No hardware microphone found (only virtual speaker monitor inputs are active).');
}

export function createWakeLockController(deps: {
  isCleanedUp: () => boolean;
  isComponentMounted: () => boolean;
  isConversationActive: () => boolean;
}) {
  let wakeLockSentinel: WakeLockSentinelLike | null = null;
  let wakeLockRequestInFlight = false;
  let wakeLockVisibilityListenerAttached = false;

  function handleVisibilityChange(): void {
    if (
      deps.isCleanedUp() ||
      !deps.isComponentMounted() ||
      !deps.isConversationActive() ||
      typeof document === 'undefined' ||
      document.visibilityState !== 'visible'
    ) {
      return;
    }
    void acquire();
  }

  function ensureVisibilityListener(): void {
    if (
      wakeLockVisibilityListenerAttached ||
      deps.isCleanedUp() ||
      typeof document === 'undefined' ||
      typeof document.addEventListener !== 'function'
    ) {
      return;
    }
    document.addEventListener('visibilitychange', handleVisibilityChange);
    wakeLockVisibilityListenerAttached = true;
  }

  function removeVisibilityListener(): void {
    if (!wakeLockVisibilityListenerAttached) return;
    wakeLockVisibilityListenerAttached = false;
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      try {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      } catch {}
    }
  }

  async function acquire(): Promise<void> {
    if (deps.isCleanedUp() || !deps.isComponentMounted() || !deps.isConversationActive()) return;
    ensureVisibilityListener();
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (wakeLockSentinel && !wakeLockSentinel.released) return;
    if (wakeLockRequestInFlight) return;

    const wakeLockApi = typeof navigator !== 'undefined' ? (navigator as any).wakeLock : undefined;
    if (!wakeLockApi || typeof wakeLockApi.request !== 'function') return;

    wakeLockRequestInFlight = true;
    try {
      const sentinel: WakeLockSentinelLike = await wakeLockApi.request('screen');
      if (deps.isCleanedUp() || !deps.isComponentMounted() || !deps.isConversationActive()) {
        void Promise.resolve(sentinel.release()).catch(() => {});
        return;
      }
      wakeLockSentinel = sentinel;
      sentinel.addEventListener?.(
        'release',
        () => {
          if (wakeLockSentinel === sentinel) {
            wakeLockSentinel = null;
          }
        },
        { once: true },
      );
    } catch {
      // Battery-saver mode, background tab, or unsupported browser policy; never block voice capture.
    } finally {
      wakeLockRequestInFlight = false;
    }
  }

  function release(): void {
    removeVisibilityListener();
    const sentinel = wakeLockSentinel;
    wakeLockSentinel = null;
    if (sentinel) {
      void Promise.resolve(sentinel.release()).catch(() => {});
    }
  }

  return { acquire, release };
}
