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

const VAD_SAMPLE_RATE = 16000;
const PRE_SPEECH_PAD_MS = 320;
const LIVE_PAUSE_REDEMPTION_MS = 360;
const INCOMPLETE_TURN_HOLD_MS = 1350;
const MAX_ACCUMULATED_TURN_SAMPLES = VAD_SAMPLE_RATE * 30;
const EXTERNAL_SPEECH_REVERB_TAIL_MS = 280;

const IDLE_VAD_FRAME_OPTIONS: Partial<FrameProcessorOptions> = {
  positiveSpeechThreshold: 0.5,
  negativeSpeechThreshold: 0.35,
  minSpeechMs: 160,
};

const BARGE_IN_VAD_FRAME_OPTIONS: Partial<FrameProcessorOptions> = {
  positiveSpeechThreshold: 0.8,
  negativeSpeechThreshold: 0.62,
  minSpeechMs: 260,
};

const MOBILE_RESTART_COOLDOWN_MS = 900;
const MOBILE_CONVERSATION_TIMEOUT_MS = 30000;
const DEVICE_HOT_SWAP_DEBOUNCE_MS = 300;
const TRACK_ENDED_HOT_SWAP_DEBOUNCE_MS = 220;

const HEADSET_AUDIO_LABEL_RE =
  /(?:^|[^a-z0-9])(bluetooth|bluez|airpods?|earbuds?|earphones?|earpiece|headset|headphones?|hands[- ]?free|buds|shokz|aftershokz|jabra|plantronics|soundcore|beats)(?:$|[^a-z0-9])/i;

interface WakeLockSentinelLike {
  readonly released?: boolean;
  release: () => Promise<void>;
  addEventListener?: (type: string, listener: () => void, options?: AddEventListenerOptions) => void;
}

function isRunningInReactNativeWebView(): boolean {
  return typeof window !== 'undefined' && Boolean((window as any).ReactNativeWebView);
}

function postToReactNative(message: object): void {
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

function findPreferredHeadsetInput(devices: readonly MediaDeviceInfo[]): MediaDeviceInfo | undefined {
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

export function concatFloat32Segments(segments: readonly Float32Array[], maxSamples = MAX_ACCUMULATED_TURN_SAMPLES): Float32Array {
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

function signalMicActivity(): void {
  apiFetch('/api/activity-ping', { method: 'POST' }).catch(() => {});
}

let defaultVadModulePromise: Promise<typeof import('@ricky0123/vad-web')> | null = null;
async function defaultCreateMicVad(options: Partial<RealTimeVADOptions>): Promise<MicVADLike> {
  if (!defaultVadModulePromise) {
    defaultVadModulePromise = import('@ricky0123/vad-web');
  }
  const mod = await defaultVadModulePromise;
  return mod.MicVAD.new(options);
}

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
  const activeSttControllers = new Set<AbortController>();

  // Configurable dictation silence window (loaded from /api/voice-settings)
  let dictationSilenceMs = 1200;
  let minDurationMs = 220;

  // Active browser Silero VAD session
  let activeVad: MicVADLike | null = null;
  let activeStream: MediaStream | null = null;
  let activeSessionMode: 'none' | 'dictation' | 'conversation' = 'none';
  const getActiveSessionMode = (): 'none' | 'dictation' | 'conversation' => activeSessionMode;
  let detachActiveTrackEnded: (() => void) | null = null;
  let deviceChangeListenerAttached = false;
  let hotSwapDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingHotSwapAfterStart = false;
  let pendingHotSwapForce = false;
  let pendingTurnSegments: Float32Array[] = [];
  let incompleteTurnTimer: ReturnType<typeof setTimeout> | null = null;
  let externalSpeechMutedUntilMs = 0;
  let wasExternalSpeaking = false;
  let segmentStartedDuringExternalSpeech = false;
  let bargeInTriggeredForCurrentSegment = false;

  // Screen WakeLock state (keeps mobile/tablet screen awake during Live Conversation)
  let wakeLockSentinel: WakeLockSentinelLike | null = null;
  let wakeLockRequestInFlight = false;
  let wakeLockVisibilityListenerAttached = false;

  // Stores
  const isRecording = writable(false);
  const isConversationMode = writable(false);
  const conversationState = writable<ConversationTurnState>('idle');
  const isNativeMode = writable(false);
  const interimTranscript = writable('');

  // React Native WebView bridge state
  let isMobileDevice = isRunningInReactNativeWebView();
  let mobileSpeechActive = false;
  let mobileMessageHandler: ((event: MessageEvent) => void) | null = null;
  let mobileInactivityTimer: ReturnType<typeof setTimeout> | null = null;
  let mobileRestartTimer: ReturnType<typeof setTimeout> | null = null;

  // Hardware Bluetooth / earbud MediaSession state
  let mediaSessionEnabled = false;
  let mediaSessionSilentAudio: HTMLAudioElement | null = null;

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
    hotSwapDebounceTimer = null;
    mobileInactivityTimer = null;
    mobileRestartTimer = null;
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
    if (activeSttControllers.size > 0) {
      conversationState.set('processing');
      return;
    }
    conversationState.set('listening');
  }

  /**
   * Synchronize VAD sensitivity & turn state immediately when assistant TTS starts or ends.
   * Keeps the hardware microphone open continuously (no getUserMedia thrashing).
   */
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
      // Single-tap dictation stops cleanly if assistant begins speaking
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

  async function enumerateAudioInputsSafe(): Promise<MediaDeviceInfo[]> {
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

  async function acquireHardwareMicStream(): Promise<MediaStream> {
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
      // If default capture already landed on a Bluetooth/wired headset, keep it directly.
      // Otherwise (e.g. iOS Safari defaulting to built-in mic while AirPods are connected, or mid-session hot-swap),
      // inspect post-permission audioinputs and upgrade to an attached headset if one is available.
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

  function clearActiveTrackEndedListener(): void {
    if (detachActiveTrackEnded) {
      const detach = detachActiveTrackEnded;
      detachActiveTrackEnded = null;
      try {
        detach();
      } catch {}
    }
  }

  function handleMediaDevicesChanged(): void {
    scheduleHotSwapCheck(false, DEVICE_HOT_SWAP_DEBOUNCE_MS);
  }

  function ensureDeviceChangeListener(): void {
    if (
      deviceChangeListenerAttached ||
      cleanedUp ||
      typeof navigator === 'undefined' ||
      typeof navigator.mediaDevices?.addEventListener !== 'function'
    ) {
      return;
    }
    navigator.mediaDevices.addEventListener('devicechange', handleMediaDevicesChanged);
    deviceChangeListenerAttached = true;
  }

  function removeDeviceChangeListener(): void {
    if (!deviceChangeListenerAttached) return;
    deviceChangeListenerAttached = false;
    if (typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.removeEventListener === 'function') {
      try {
        navigator.mediaDevices.removeEventListener('devicechange', handleMediaDevicesChanged);
      } catch {}
    }
  }

  function attachTrackEndedHotSwap(stream: MediaStream, expectedToken: number): void {
    clearActiveTrackEndedListener();
    const track = stream.getAudioTracks?.()[0];
    if (!track) return;

    const onEnded = () => {
      if (cleanedUp || expectedToken !== sessionToken || activeSessionMode === 'none') return;
      scheduleHotSwapCheck(true, TRACK_ENDED_HOT_SWAP_DEBOUNCE_MS);
    };

    if (typeof track.addEventListener === 'function') {
      track.addEventListener('ended', onEnded);
      detachActiveTrackEnded = () => {
        if (typeof track.removeEventListener === 'function') {
          track.removeEventListener('ended', onEnded);
        }
      };
    } else if ('onended' in track) {
      const prev = track.onended;
      track.onended = onEnded;
      detachActiveTrackEnded = () => {
        if (track.onended === onEnded) {
          track.onended = prev ?? null;
        }
      };
    }
  }

  function scheduleHotSwapCheck(forceRebind: boolean, delayMs: number): void {
    if (cleanedUp || !isComponentMounted() || activeSessionMode === 'none') return;
    if (forceRebind) {
      pendingHotSwapForce = true;
    }
    hotSwapDebounceTimer = clearTrackedTimer(hotSwapDebounceTimer);
    hotSwapDebounceTimer = scheduleTimer(() => {
      hotSwapDebounceTimer = null;
      const force = pendingHotSwapForce;
      pendingHotSwapForce = false;
      void evaluateAndHotSwapAudioRoute(force);
    }, delayMs);
  }

  async function evaluateAndHotSwapAudioRoute(forceRebind: boolean): Promise<void> {
    if (cleanedUp || !isComponentMounted() || getActiveSessionMode() === 'none') return;
    if (startInProgress) {
      pendingHotSwapAfterStart = true;
      pendingHotSwapForce = pendingHotSwapForce || forceRebind;
      return;
    }

    const currentTrack = activeStream?.getAudioTracks?.()[0];
    let shouldRebind = forceRebind || !currentTrack || currentTrack.readyState === 'ended';

    if (!shouldRebind) {
      const checkToken = sessionToken;
      const audioInputs = await enumerateAudioInputsSafe();
      if (
        cleanedUp ||
        !isComponentMounted() ||
        getActiveSessionMode() === 'none' ||
        startInProgress ||
        checkToken !== sessionToken
      ) {
        return;
      }

      const hardwareInputs = audioInputs.filter((d) => !isVirtualMonitorAudioLabel(d.label ?? ''));
      const currentDeviceId = currentTrack?.getSettings?.()?.deviceId;
      const currentDeviceMissing =
        Boolean(currentDeviceId) &&
        currentDeviceId !== 'default' &&
        currentDeviceId !== 'communications' &&
        hardwareInputs.some((d) => Boolean(d.deviceId)) &&
        !hardwareInputs.some((d) => d.deviceId === currentDeviceId);
      const headsetAppearedWhileOnBuiltIn =
        !isHeadsetAudioLabel(currentTrack?.label ?? '') &&
        Boolean(findPreferredHeadsetInput(hardwareInputs));

      shouldRebind = currentDeviceMissing || headsetAppearedWhileOnBuiltIn;
    }

    const modeToRestore = getActiveSessionMode();
    if (!shouldRebind || modeToRestore === 'none') return;

    const preservedSegments = pendingTurnSegments.slice();
    await startBrowserVadSession(modeToRestore, { preservedSegments });
  }

  // ---- Screen WakeLock (prevents mobile browser auto-sleep during Live Conversation) ----

  function handleWakeLockVisibilityChange(): void {
    if (
      cleanedUp ||
      !isComponentMounted() ||
      !get(isConversationMode) ||
      typeof document === 'undefined' ||
      document.visibilityState !== 'visible'
    ) {
      return;
    }
    void acquireConversationWakeLock();
  }

  function ensureWakeLockVisibilityListener(): void {
    if (
      wakeLockVisibilityListenerAttached ||
      cleanedUp ||
      typeof document === 'undefined' ||
      typeof document.addEventListener !== 'function'
    ) {
      return;
    }
    document.addEventListener('visibilitychange', handleWakeLockVisibilityChange);
    wakeLockVisibilityListenerAttached = true;
  }

  function removeWakeLockVisibilityListener(): void {
    if (!wakeLockVisibilityListenerAttached) return;
    wakeLockVisibilityListenerAttached = false;
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      try {
        document.removeEventListener('visibilitychange', handleWakeLockVisibilityChange);
      } catch {}
    }
  }

  async function acquireConversationWakeLock(): Promise<void> {
    if (cleanedUp || !isComponentMounted() || !get(isConversationMode)) return;
    ensureWakeLockVisibilityListener();
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    if (wakeLockSentinel && !wakeLockSentinel.released) return;
    if (wakeLockRequestInFlight) return;

    const wakeLockApi = typeof navigator !== 'undefined' ? (navigator as any).wakeLock : undefined;
    if (!wakeLockApi || typeof wakeLockApi.request !== 'function') return;

    wakeLockRequestInFlight = true;
    try {
      const sentinel: WakeLockSentinelLike = await wakeLockApi.request('screen');
      if (cleanedUp || !isComponentMounted() || !get(isConversationMode)) {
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

  function releaseConversationWakeLock(): void {
    removeWakeLockVisibilityListener();
    const sentinel = wakeLockSentinel;
    wakeLockSentinel = null;
    if (sentinel) {
      void Promise.resolve(sentinel.release()).catch(() => {});
    }
  }

  function releaseBrowserVadSession(options?: { keepDeviceListener?: boolean }): void {
    sessionToken += 1;
    clearActiveTrackEndedListener();
    if (!options?.keepDeviceListener) {
      hotSwapDebounceTimer = clearTrackedTimer(hotSwapDebounceTimer);
      pendingHotSwapAfterStart = false;
      pendingHotSwapForce = false;
      removeDeviceChangeListener();
    }
    incompleteTurnTimer = clearTrackedTimer(incompleteTurnTimer);
    pendingTurnSegments = [];
    segmentStartedDuringExternalSpeech = false;
    bargeInTriggeredForCurrentSegment = false;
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

  async function submitPcmSamplesToStt(
    samples: Float32Array,
    opts: { checkTurn: boolean; autoSend: boolean; originToken: number },
  ): Promise<void> {
    if (cleanedUp || !isComponentMounted()) return;
    const durationMs = (samples.length / VAD_SAMPLE_RATE) * 1000;
    if (samples.length === 0 || durationMs < minDurationMs) {
      updateTurnState();
      return;
    }

    const wavBuffer = encodePcm16Wav(samples, VAD_SAMPLE_RATE);
    const controller = new AbortController();
    activeSttControllers.add(controller);
    updateTurnState();

    let timedOut = false;
    const STT_TIMEOUT_MS = 30000;
    const timeoutId = scheduleTimer(() => {
      timedOut = true;
      controller.abort();
    }, STT_TIMEOUT_MS);

    try {
      const query = opts.checkTurn ? '/api/stt?format=wav&checkTurn=1' : '/api/stt?format=wav';
      const res = await apiFetch(query, {
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav' },
        body: wavBuffer,
        signal: controller.signal,
      });

      if (cleanedUp || !isComponentMounted()) return;

      if (!res.ok) {
        const errorText = await res.text().catch(() => '');
        if (res.status === 500 && errorText.includes('WHISPER_LOADING')) {
          safeOnSystemMessage('⏳ Voice recognition is still loading... please wait a moment and try again.');
        }
        return;
      }

      const data = await res.json().catch(() => null);
      if (cleanedUp || !isComponentMounted()) return;

      // Smart Turn v3 judged the user is pausing mid-thought: hold accumulated audio for continuation.
      if (opts.checkTurn && data?.turnComplete === false) {
        if (opts.originToken === sessionToken && get(isConversationMode)) {
          incompleteTurnTimer = clearTrackedTimer(incompleteTurnTimer);
          incompleteTurnTimer = scheduleTimer(() => {
            incompleteTurnTimer = null;
            if (opts.originToken !== sessionToken || !get(isConversationMode) || get(isRecording)) {
              return;
            }
            const held = concatFloat32Segments(pendingTurnSegments);
            pendingTurnSegments = [];
            if (held.length > 0) {
              void submitPcmSamplesToStt(held, {
                checkTurn: false,
                autoSend: true,
                originToken: opts.originToken,
              });
            }
          }, INCOMPLETE_TURN_HOLD_MS);
        }
        return;
      }

      // Turn is complete: clear accumulated turn segments and deliver transcript.
      if (opts.originToken === sessionToken) {
        pendingTurnSegments = [];
        incompleteTurnTimer = clearTrackedTimer(incompleteTurnTimer);
      }

      const transcript = typeof data?.transcript === 'string' ? data.transcript.trim() : '';
      if (transcript) {
        safeOnTranscript(transcript, opts.autoSend);
      } else if (!opts.autoSend) {
        safeOnSystemMessage('🎤 No speech was detected. Try again and speak a little longer.');
      }
    } catch (err) {
      if (cleanedUp || !isComponentMounted()) return;
      if (err instanceof Error && err.name === 'AbortError') {
        if (timedOut) {
          safeOnSystemMessage('⏱️ Voice recognition timed out. The system may be busy - please try again.');
        }
      } else {
        safeOnSystemMessage('❌ Voice recognition failed. Please try again.');
      }
    } finally {
      clearTrackedTimer(timeoutId);
      activeSttControllers.delete(controller);
      updateTurnState();
    }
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
          releaseConversationWakeLock();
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

      const initialTtsActive = getTTSPlaying() && !getExternalTTSPlaying();
      const frameOpts =
        mode === 'conversation' && initialTtsActive
          ? BARGE_IN_VAD_FRAME_OPTIONS
          : IDLE_VAD_FRAME_OPTIONS;

      const vad = await createVad({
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
        getStream: async () => acquiredStream!,
        pauseStream: async () => {
          // Keep stream tracks alive while paused in conversation mode; releaseBrowserVadSession stops tracks cleanly.
        },
        resumeStream: async (stream) => stream,
        onSpeechStart: () => {
          if (token !== sessionToken || cleanedUp || !isComponentMounted()) return;
          incompleteTurnTimer = clearTrackedTimer(incompleteTurnTimer);
          bargeInTriggeredForCurrentSegment = false;

          if (mode === 'conversation' && isExternalSpeechSuppressedNow()) {
            segmentStartedDuringExternalSpeech = true;
            return;
          }
          segmentStartedDuringExternalSpeech = false;

          // During local browser TTS, wait for onSpeechRealStart (>=260 ms confirmed voice) before marking recording/barge-in.
          if (mode === 'conversation' && getTTSPlaying()) {
            return;
          }

          isRecording.set(true);
          updateTurnState();
          signalMicActivity();
        },
        onSpeechRealStart: () => {
          if (token !== sessionToken || cleanedUp || !isComponentMounted()) return;
          if (segmentStartedDuringExternalSpeech || (mode === 'conversation' && isExternalSpeechSuppressedNow())) {
            segmentStartedDuringExternalSpeech = true;
            return;
          }

          // Hands-free voice barge-in over local browser TTS!
          if (mode === 'conversation' && getTTSPlaying() && !getExternalTTSPlaying()) {
            bargeInTriggeredForCurrentSegment = true;
            pendingTurnSegments = [];
            onBargeIn?.();
            activeVad?.setOptions(IDLE_VAD_FRAME_OPTIONS);
          }

          isRecording.set(true);
          updateTurnState();
          signalMicActivity();
        },
        onVADMisfire: () => {
          if (token !== sessionToken || cleanedUp || !isComponentMounted()) return;
          segmentStartedDuringExternalSpeech = false;
          bargeInTriggeredForCurrentSegment = false;
          isRecording.set(false);
          updateTurnState();
        },
        onSpeechEnd: (audio: Float32Array) => {
          if (token !== sessionToken || cleanedUp || !isComponentMounted()) return;
          isRecording.set(false);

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

          pendingTurnSegments.push(audio);
          const combined = concatFloat32Segments(pendingTurnSegments);
          if (pendingTurnSegments.length > 1) {
            pendingTurnSegments = [combined];
          }
          void submitPcmSamplesToStt(combined, {
            checkTurn: true,
            autoSend: true,
            originToken: token,
          });
        },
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
      attachTrackEndedHotSwap(acquiredStream, token);
      ensureDeviceChangeListener();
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
            void submitPcmSamplesToStt(held, {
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
      clearActiveTrackEndedListener();
      removeDeviceChangeListener();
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
        releaseConversationWakeLock();
      }
      updateTurnState();

      const errorName = err instanceof DOMException ? err.name : '';
      if (errorName === 'NotAllowedError' || errorName === 'SecurityError') {
        safeOnSystemMessage('🎤 Microphone permission was denied. Allow microphone access in the browser, then try again.');
      } else if (errorName === 'NotFoundError' || errorName === 'DevicesNotFoundError') {
        safeOnSystemMessage('🎤 No microphone input device was found.');
      } else if (errorName === 'NotReadableError' || errorName === 'TrackStartError') {
        safeOnSystemMessage('🎤 The microphone is already in use by another app or browser tab.');
      } else {
        safeOnSystemMessage(
          `🎤 Failed to start microphone${err instanceof Error && err.message ? `: ${err.message}` : '.'}`,
        );
      }
    } finally {
      startInProgress = false;
      if (pendingHotSwapAfterStart && !cleanedUp && isComponentMounted() && activeSessionMode !== 'none') {
        const force = pendingHotSwapForce;
        pendingHotSwapAfterStart = false;
        pendingHotSwapForce = false;
        scheduleHotSwapCheck(force, DEVICE_HOT_SWAP_DEBOUNCE_MS);
      } else {
        pendingHotSwapAfterStart = false;
      }
    }
  }

  // ---- React Native WebView native speech bridge ----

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

  function resetMobileConversationTimeout(): void {
    mobileInactivityTimer = clearTrackedTimer(mobileInactivityTimer);
    if (!get(isConversationMode)) return;
    mobileInactivityTimer = scheduleTimer(() => {
      stopMobileConversationMode();
    }, MOBILE_CONVERSATION_TIMEOUT_MS);
  }

  function scheduleMobileTurnRestart(): void {
    if (!get(isConversationMode) || cleanedUp || !isComponentMounted()) return;
    mobileRestartTimer = clearTrackedTimer(mobileRestartTimer);
    const pollAfterTts = () => {
      if (!get(isConversationMode) || cleanedUp || !isComponentMounted()) return;
      if (getTTSPlaying()) {
        conversationState.set('assistant_speaking');
        mobileRestartTimer = scheduleTimer(pollAfterTts, 200);
        return;
      }
      mobileRestartTimer = scheduleTimer(() => {
        if (!get(isConversationMode) || cleanedUp || !isComponentMounted() || getTTSPlaying()) {
          if (get(isConversationMode) && getTTSPlaying()) {
            mobileRestartTimer = scheduleTimer(pollAfterTts, 200);
          }
          return;
        }
        resetMobileConversationTimeout();
        startMobileSpeech();
      }, MOBILE_RESTART_COOLDOWN_MS);
    };
    mobileRestartTimer = scheduleTimer(pollAfterTts, 250);
  }

  function setupMobileMessageListener(): void {
    if (!isMobileDevice || mobileMessageHandler || cleanedUp) return;

    mobileMessageHandler = (event: MessageEvent) => {
      if (cleanedUp || !isComponentMounted() || !isTrustedMobileMessageEvent(event)) return;
      try {
        const data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
        if (!data || typeof data !== 'object' || !data.type) return;

        switch (data.type) {
          case 'speech-start':
            isRecording.set(true);
            isNativeMode.set(true);
            mobileSpeechActive = true;
            updateTurnState();
            signalMicActivity();
            break;

          case 'speech-end':
            mobileSpeechActive = false;
            break;

          case 'speech-result': {
            const transcript = typeof data.transcript === 'string' ? data.transcript : '';
            const isFinal = data.isFinal !== false;
            if (isFinal) {
              isRecording.set(false);
              isNativeMode.set(false);
              mobileSpeechActive = false;
              interimTranscript.set('');
              updateTurnState();

              const inConv = get(isConversationMode);
              if (transcript.trim()) {
                safeOnTranscript(transcript.trim(), inConv);
              }
              if (inConv) {
                scheduleMobileTurnRestart();
              }
            } else {
              interimTranscript.set(transcript);
            }
            break;
          }

          case 'speech-error': {
            const errorMsg = typeof data.error === 'string' ? data.error : 'Speech recognition error';
            isRecording.set(false);
            isNativeMode.set(false);
            mobileSpeechActive = false;
            interimTranscript.set('');
            updateTurnState();
            if (errorMsg.toLowerCase().includes('permission')) {
              safeOnSystemMessage('🎤 Microphone permission denied. Please allow microphone access.');
            } else {
              safeOnSystemMessage(`⚠️ Speech recognition error: ${errorMsg}`);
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

  function cleanupMobileMessageListener(): void {
    if (!mobileMessageHandler) return;
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('message', mobileMessageHandler);
    }
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('message', mobileMessageHandler as EventListener);
    }
    mobileMessageHandler = null;
  }

  function startMobileSpeech(): void {
    if (!isMobileDevice || cleanedUp || !isComponentMounted()) return;
    postToReactNative({ type: 'speech-start' });
  }

  function stopMobileSpeech(): void {
    if (!isMobileDevice) return;
    postToReactNative({ type: 'speech-stop' });
    mobileSpeechActive = false;
  }

  function cancelMobileSpeech(): void {
    if (!isMobileDevice) return;
    postToReactNative({ type: 'speech-cancel' });
    mobileSpeechActive = false;
    isRecording.set(false);
    isNativeMode.set(false);
    interimTranscript.set('');
  }

  function stopMobileConversationMode(): void {
    isConversationMode.set(false);
    releaseConversationWakeLock();
    mobileInactivityTimer = clearTrackedTimer(mobileInactivityTimer);
    mobileRestartTimer = clearTrackedTimer(mobileRestartTimer);
    if (mobileSpeechActive) stopMobileSpeech();
    updateTurnState();
  }

  if (typeof window !== 'undefined') {
    if (isMobileDevice) {
      setupMobileMessageListener();
    } else {
      scheduleTimer(() => {
        isMobileDevice = isRunningInReactNativeWebView();
        if (isMobileDevice) setupMobileMessageListener();
      }, 100);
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

    if (isMobileDevice) {
      startMobileSpeech();
      return;
    }

    await startBrowserVadSession('dictation');
  }

  function stopMic(): void {
    if (isMobileDevice && mobileSpeechActive) {
      stopMobileSpeech();
      return;
    }

    if (activeSessionMode === 'dictation') {
      clearActiveTrackEndedListener();
      hotSwapDebounceTimer = clearTrackedTimer(hotSwapDebounceTimer);
      pendingHotSwapAfterStart = false;
      pendingHotSwapForce = false;
      removeDeviceChangeListener();
      const vad = activeVad;
      const stream = activeStream;
      activeVad = null;
      activeStream = null;
      activeSessionMode = 'none';
      isRecording.set(false);
      updateTurnState();

      if (vad) {
        // pause() with submitUserSpeechOnPause=true flushes any active speech segment into onSpeechEnd
        // using its captured originToken, after which we destroy the VAD and release stream tracks.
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
      // Flush current utterance early while staying in Live Conversation mode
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

    if (isMobileDevice) {
      if (get(isConversationMode) || mobileSpeechActive) {
        stopMobileConversationMode();
      } else {
        isConversationMode.set(true);
        void acquireConversationWakeLock();
        if (typeof navigator !== 'undefined' && navigator.vibrate) {
          navigator.vibrate(80);
        }
        resetMobileConversationTimeout();
        startMobileSpeech();
        updateTurnState();
      }
      return;
    }

    if (get(isConversationMode)) {
      // Flush any buffered incomplete segments before closing Live Conversation mode
      const buffered = concatFloat32Segments(pendingTurnSegments);
      const token = sessionToken;
      isConversationMode.set(false);
      releaseConversationWakeLock();
      releaseBrowserVadSession();
      if (buffered.length > 0) {
        void submitPcmSamplesToStt(buffered, {
          checkTurn: false,
          autoSend: true,
          originToken: token,
        });
      }
    } else {
      isConversationMode.set(true);
      void acquireConversationWakeLock();
      updateTurnState();
      void startBrowserVadSession('conversation');
    }
  }

  // ---- Media Session API (hardware Bluetooth / headset buttons) ----

  function setupMediaSession(): void {
    if (cleanedUp || typeof navigator === 'undefined' || !('mediaSession' in navigator)) {
      return;
    }
    if (mediaSessionEnabled) return;

    if (mediaSessionSilentAudio) {
      try {
        mediaSessionSilentAudio.pause();
        mediaSessionSilentAudio.removeAttribute?.('src');
        mediaSessionSilentAudio.src = '';
      } catch {}
      mediaSessionSilentAudio = null;
    }

    const silentAudio = new Audio();
    silentAudio.src = 'data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQAAAAA=';
    silentAudio.loop = true;
    silentAudio.volume = 0.001;
    mediaSessionSilentAudio = silentAudio;

    navigator.mediaSession.metadata = new MediaMetadata({
      title: 'Ainekio OS Voice Input',
      artist: 'Ready to listen',
      album: 'Voice Assistant',
    });

    navigator.mediaSession.setActionHandler('play', () => {
      mediaSessionSilentAudio?.play().catch(() => {});
      if (!get(isConversationMode)) {
        toggleConversationMode();
      }
      navigator.mediaSession.playbackState = 'playing';
      navigator.mediaSession.metadata = new MediaMetadata({
        title: 'Ainekio OS Voice Input',
        artist: 'Live conversation active',
        album: 'Voice Assistant',
      });
    });

    navigator.mediaSession.setActionHandler('pause', () => {
      if (get(isConversationMode)) {
        toggleConversationMode();
        navigator.mediaSession.playbackState = 'paused';
      } else {
        toggleConversationMode();
        navigator.mediaSession.playbackState = 'playing';
      }
    });

    navigator.mediaSession.setActionHandler('stop', () => {
      if (get(isConversationMode)) {
        toggleConversationMode();
      } else if (get(isRecording)) {
        stopMic();
      }
      mediaSessionSilentAudio?.pause();
      navigator.mediaSession.playbackState = 'none';
    });

    silentAudio
      .play()
      .then(() => {
        if (cleanedUp || mediaSessionSilentAudio !== silentAudio) {
          try {
            silentAudio.pause();
            silentAudio.removeAttribute?.('src');
            silentAudio.src = '';
          } catch {}
          return;
        }
        mediaSessionEnabled = true;
        navigator.mediaSession.playbackState = 'paused';
      })
      .catch(() => {});
  }

  function disableMediaSession(): void {
    if (mediaSessionSilentAudio) {
      try {
        mediaSessionSilentAudio.pause();
        mediaSessionSilentAudio.removeAttribute?.('src');
        mediaSessionSilentAudio.src = '';
        mediaSessionSilentAudio.load?.();
      } catch {}
      mediaSessionSilentAudio = null;
    }

    if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
      try {
        navigator.mediaSession.setActionHandler('play', null);
        navigator.mediaSession.setActionHandler('pause', null);
        navigator.mediaSession.setActionHandler('stop', null);
        navigator.mediaSession.metadata = null;
      } catch {}
    }

    mediaSessionEnabled = false;
  }

  function cleanup(): void {
    cleanedUp = true;
    clearAllTimers();

    for (const controller of activeSttControllers) {
      controller.abort();
    }
    activeSttControllers.clear();

    if (isMobileDevice) {
      cancelMobileSpeech();
      cleanupMobileMessageListener();
    }

    releaseConversationWakeLock();
    releaseBrowserVadSession();
    disableMediaSession();

    isRecording.set(false);
    isConversationMode.set(false);
    conversationState.set('idle');
    isNativeMode.set(false);
    interimTranscript.set('');
  }

  return {
    // Stores
    isRecording,
    isConversationMode,
    conversationState,
    isNativeMode,
    interimTranscript,

    // Methods
    loadVADSettings,
    startMic,
    stopMic,
    toggleConversationMode,
    syncAssistantSpeechState,
    cleanup,

    // Media Session (hardware button capture)
    setupMediaSession,
    disableMediaSession,

    // Utilities
    isMobileDevice: () => isMobileDevice,
  };
}
