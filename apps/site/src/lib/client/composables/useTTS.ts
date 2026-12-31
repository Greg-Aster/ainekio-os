/**
 * Text-to-Speech (TTS) Composable
 * Handles all TTS functionality including voice synthesis, audio playback, and voice model management
 * Supports both batch (full text) and streaming (sentence-by-sentence) modes
 */

import { writable } from 'svelte/store';
import { apiFetch } from '../api-config';
import {
  computeClientPlaybackGain,
  createTTSPlaybackRequestTracker,
  normalizeTextForSpeech,
  resolveCachedProviderFromSettings,
  resumeAudioContextWithTimeout,
  type TTSPlaybackRequestHandle,
  type VoiceProviderCache,
  type VoiceVolumeSettings,
} from './tts-playback-helpers';

export {
  createTTSPlaybackRequestTracker,
  normalizeTextForSpeech,
  resumeAudioContextWithTimeout,
  type TTSPlaybackRequestHandle,
  type VoiceVolumeSettings,
};

// Types
interface VoiceModelsCache {
  multiVoice: boolean;
  models?: string[];
}

export interface KiolecPreviewTuning {
  rootMidiQ2?: number;
  tempoScaleQ6?: number;
  warmthTiltQ7?: number;
  tractScaleQ6?: number;
  facePreset?: 'auto' | 'neutral' | 'happy' | 'angry' | 'curious' | 'sleepy' | 'confused' | 'affectionate' | 'focused';
  affectModulation?: boolean;
}

interface AudioChunk {
  index: number;
  buffer: AudioBuffer | null;
  source: AudioBufferSourceNode | null;
  scheduled: boolean;
  played: boolean;
}

interface StreamingSpeechOptions {
  provider?: string;
  mode?: 'conversation' | 'inner';
  kiolec?: KiolecPreviewTuning;
  volumeOverride?: VoiceVolumeSettings;
  voice?: string;
  langCode?: string;
  speed?: number;
  source?: string;
  requestId?: string;
  prepared?: PreparedSpeech;
}

export interface PreparedSpeech {
  readonly requestId?: string;
  readonly text: string;
  readonly mode?: 'conversation' | 'inner';
  readonly requestedProvider?: string;
  readonly result: Promise<{ streaming: boolean; provider?: string; mode?: 'conversation' | 'inner'; response: Response }>;
  readonly finished: Promise<void>;
  readonly signal: AbortSignal;
  cancel(): void;
}

type TTSPlaybackOutcome = 'completed' | 'interrupted' | 'suppressed' | 'failed';
type TTSStopReason = 'interrupted' | 'disabled' | 'superseded' | 'cleanup';

// Constants
const VOICE_MODELS_CACHE_TTL = 60_000; // 1 minute
const VOICE_PROVIDER_CACHE_TTL = 30_000; // 30 seconds

/**
 * TTS Composable
 * Provides reactive state and methods for text-to-speech functionality
 */
function createTTS() {
  // State
  const playbackRequests = createTTSPlaybackRequestTracker();
  let audioCtx: AudioContext | null = null;
  let currentTtsAbort: AbortController | null = null;
  let ttsPlaybackToken = 0;
  const livePlaybackTokens = new Set<number>();
  const playbackStopReasons = new Map<number, TTSStopReason>();
  let audioUnlocked = false;
  let webAudioSource: AudioBufferSourceNode | null = null; // Web Audio API (doesn't steal media session)

  // Cache
  let voiceModelsCache: VoiceModelsCache | null = null;
  let voiceModelsCacheTime = 0;
  let voiceProviderCache: VoiceProviderCache | null = null;
  let voiceProviderCacheTime = 0;
  let voiceSettingsListenerTarget: EventTarget | null = null;

  const handleVoiceSettingsUpdated = (event: Event) => {
    voiceModelsCache = null;
    voiceModelsCacheTime = 0;
    const detail = (event as CustomEvent<{
      provider?: string;
      innerProvider?: string;
      featureProviders?: Record<string, string>;
      volume?: VoiceVolumeSettings;
      tts?: { provider?: string; innerProvider?: string; featureProviders?: Record<string, string>; volume?: VoiceVolumeSettings };
    } | undefined>)?.detail;
    const nextProvider = detail && typeof detail === 'object' ? (detail.provider ?? detail.tts?.provider) : undefined;
    const nextInnerProvider = detail && typeof detail === 'object' ? (detail.innerProvider ?? detail.tts?.innerProvider) : undefined;
    const nextFeatures = detail && typeof detail === 'object' ? (detail.featureProviders ?? detail.tts?.featureProviders) : undefined;
    const nextVolume = detail && typeof detail === 'object' ? (detail.volume ?? detail.tts?.volume) : undefined;
    if (
      (typeof nextProvider === 'string' && nextProvider)
      || (typeof nextInnerProvider === 'string' && nextInnerProvider)
      || nextFeatures !== undefined
      || nextVolume !== undefined
    ) {
      applyVoiceSettingsCache({
        ...(typeof nextProvider === 'string' && nextProvider ? { provider: nextProvider } : {}),
        ...(typeof nextInnerProvider === 'string' && nextInnerProvider ? { innerProvider: nextInnerProvider } : {}),
        ...(nextFeatures ? { featureProviders: nextFeatures } : {}),
        ...(nextVolume ? { volume: nextVolume } : {}),
      });
    } else {
      voiceProviderCache = null;
      voiceProviderCacheTime = 0;
    }
  };

  function ensureVoiceSettingsListener(): void {
    if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
    if (voiceSettingsListenerTarget === window) return;
    if (voiceSettingsListenerTarget && typeof voiceSettingsListenerTarget.removeEventListener === 'function') {
      voiceSettingsListenerTarget.removeEventListener('voice-settings-updated', handleVoiceSettingsUpdated);
    }
    window.addEventListener('voice-settings-updated', handleVoiceSettingsUpdated);
    voiceSettingsListenerTarget = window;
  }

  ensureVoiceSettingsListener();

  // Svelte stores for reactive state
  const isPlaying = writable(false);
  const isExternalSpeaking = writable(false);
  const isLoading = writable(false);
  const isStreaming = writable(false);
  const streamProgress = writable({ current: 0, total: 0 });
  let localPlaying = false;
  let activeReportedRequestId: string | undefined;
  let externalSpeaking = false;

  function reportLocalPlaybackState(active: boolean, requestId?: string): void {
    if (typeof window === 'undefined' || typeof globalThis.fetch !== 'function') return;
    try {
      void Promise.resolve(
        apiFetch('/api/tts-queue-delivery', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'playback_state',
            active,
            ...(requestId ? { requestId } : {}),
            timestamp: new Date().toISOString(),
          }),
        }),
      ).catch(() => {});
    } catch {
      // Telemetry reporting must never interrupt Web Audio playback.
    }
  }

  function setLocalPlaying(active: boolean): void {
    const changed = localPlaying !== active;
    const currentReqId = playbackRequests.currentId();
    const requestSwitched = active
      && localPlaying
      && Boolean(currentReqId && currentReqId !== activeReportedRequestId);
    localPlaying = active;
    isPlaying.set(localPlaying || externalSpeaking);
    if (active) {
      if (changed || requestSwitched) {
        activeReportedRequestId = currentReqId;
        reportLocalPlaybackState(true, currentReqId);
      }
    } else if (changed) {
      const closingReqId = activeReportedRequestId ?? currentReqId;
      activeReportedRequestId = undefined;
      reportLocalPlaybackState(false, closingReqId);
    }
  }

  function setExternalSpeechActive(active: boolean): void {
    externalSpeaking = active;
    isExternalSpeaking.set(active);
    isPlaying.set(localPlaying || externalSpeaking);
  }

  // Streaming state
  let audioQueue: AudioChunk[] = [];
  let currentChunkIndex = 0;
  let streamAbortController: AbortController | null = null;
  const streamSources = new Set<AudioBufferSourceNode>();
  let streamNextStartTime = 0;
  let streamStartedAt = 0;
  let streamReportedSpeaking = false;
  let streamComplete = false; // Track if all chunks have been received
  let streamPlaybackFailed = false;
  let streamPlaybackCompletion: { token: number; resolve: (completed: boolean) => void } | null = null;

  function markPlaybackStopped(reason: TTSStopReason): void {
    if (livePlaybackTokens.has(ttsPlaybackToken) && !playbackStopReasons.has(ttsPlaybackToken)) {
      playbackStopReasons.set(ttsPlaybackToken, reason);
    }
  }

  function finishPlayback(token: number, completed: boolean): TTSPlaybackOutcome {
    const reason = playbackStopReasons.get(token);
    playbackStopReasons.delete(token);
    livePlaybackTokens.delete(token);
    if (reason === 'disabled') return 'suppressed';
    if (reason === 'interrupted' || reason === 'superseded') return 'interrupted';
    return completed ? 'completed' : 'failed';
  }

  function playbackWasStopped(token: number): boolean {
    return token !== ttsPlaybackToken || playbackStopReasons.has(token);
  }

  /**
   * Stop active audio playback
   */
  function stopActiveAudio(reason: TTSStopReason = 'interrupted') {
    markPlaybackStopped(reason);

    // Stop batch Web Audio API source.
    if (webAudioSource) {
      try {
        webAudioSource.stop();
      } catch {}
      webAudioSource = null;
    }

    setLocalPlaying(false);

    // Also stop streaming if active
    stopStreaming();
  }

  /**
   * Stop streaming TTS playback
   */
  function stopStreaming() {
    streamPlaybackCompletion?.resolve(false);
    streamPlaybackCompletion = null;
    // Abort the SSE connection
    if (streamAbortController) {
      streamAbortController.abort();
      streamAbortController = null;
    }

    // Stop every scheduled Web Audio source.
    for (const source of streamSources) {
      try {
        source.stop();
      } catch {}
    }
    streamSources.clear();

    streamReportedSpeaking = false;
    setLocalPlaying(false);

    // Reset streaming state and release decoded AudioBuffer references
    for (const chunk of audioQueue) {
      chunk.buffer = null;
      chunk.source = null;
    }
    audioQueue = [];
    currentChunkIndex = 0;
    streamNextStartTime = 0;
    streamStartedAt = 0;
    streamComplete = false;
    streamPlaybackFailed = false;
    isStreaming.set(false);
    streamProgress.set({ current: 0, total: 0 });
  }

  /**
   * Cancel in-flight TTS request
   */
  function cancelInFlightTts(reason: TTSStopReason = 'interrupted') {
    markPlaybackStopped(reason);
    if (currentTtsAbort) {
      currentTtsAbort.abort(reason);
      currentTtsAbort = null;
    }
    isLoading.set(false);
  }

  function interruptPlayback(reason: TTSStopReason = 'interrupted'): void {
    playbackRequests.interruptActive();
    setExternalSpeechActive(false);
    stopActiveAudio(reason);
    cancelInFlightTts(reason);
  }

  function interruptPlaybackRequest(
    requestId: string,
    reason: TTSStopReason = 'interrupted',
  ): boolean {
    if (!playbackRequests.interrupt(requestId)) return false;
    stopActiveAudio(reason);
    cancelInFlightTts(reason);
    return true;
  }

  /**
   * Ensure audio is unlocked (required by browser autoplay policies)
   */
  async function ensureAudioUnlocked(): Promise<boolean> {
    if (audioUnlocked && audioCtx?.state === 'running') return true;
    try {
      // Create a short silent buffer to satisfy autoplay policies
      audioCtx = audioCtx || new (window.AudioContext || (window as any).webkitAudioContext)();
      const buffer = audioCtx.createBuffer(1, 1, 22050);
      const source = audioCtx.createBufferSource();
      source.buffer = buffer;
      source.connect(audioCtx.destination);
      source.start(0);
      audioUnlocked = await resumeAudioContextWithTimeout(audioCtx);
      if (!audioUnlocked) {
        console.info('[useTTS] Browser audio is waiting for a user gesture');
      }
      return audioUnlocked;
    } catch (e) {
      audioUnlocked = false;
      console.warn('[useTTS] Failed to unlock audio:', e);
      return false;
    }
  }

  /**
   * Fetch voice models from API (with caching)
   */
  async function fetchVoiceModels(): Promise<VoiceModelsCache> {
    ensureVoiceSettingsListener();
    const now = Date.now();
    if (voiceModelsCache && now - voiceModelsCacheTime < VOICE_MODELS_CACHE_TTL) {
      return voiceModelsCache;
    }

    try {
      const voiceModelsRes = await apiFetch('/api/voice-models');
      if (voiceModelsRes.ok) {
        const voiceData = await voiceModelsRes.json().catch(() => null);
        if (voiceData && typeof voiceData === 'object') {
          const models = Array.isArray(voiceData.models)
            ? voiceData.models.filter((id: unknown): id is string => typeof id === 'string' && id.trim().length > 0)
            : undefined;
          const result: VoiceModelsCache = {
            multiVoice: !!voiceData.multiVoice && !!models && models.length > 1,
            models,
          };
          voiceModelsCache = result;
          voiceModelsCacheTime = now;
          return result;
        }
      }
    } catch (error) {
      console.warn('[useTTS] Failed to fetch voice models:', error);
    }

    return { multiVoice: false };
  }

  function connectSourceWithMixGain(
    ctx: AudioContext,
    srcNode: AudioBufferSourceNode,
    options?: StreamingSpeechOptions,
    resolvedProvider?: string,
  ): void {
    const gain = computeClientPlaybackGain(
      options?.volumeOverride ?? voiceProviderCache?.volume,
      resolvedProvider ?? options?.provider,
      options?.mode,
      options?.source,
    );
    if (typeof ctx.createGain === 'function' && gain !== 1) {
      const gainNode = ctx.createGain();
      gainNode.gain.value = gain;
      srcNode.connect(gainNode);
      gainNode.connect(ctx.destination);
      return;
    }
    srcNode.connect(ctx.destination);
  }

  const resolveCachedProvider = resolveCachedProviderFromSettings;

  /**
   * Fetch voice provider from API (with caching and per-mode / per-feature resolution)
   */
  async function fetchVoiceProvider(mode?: 'conversation' | 'inner', source?: string): Promise<string | undefined> {
    ensureVoiceSettingsListener();
    const now = Date.now();
    if (
      voiceProviderCache
      && now - voiceProviderCacheTime < VOICE_PROVIDER_CACHE_TTL
      && (mode !== 'inner' || voiceProviderCache.innerProviderKnown)
      && voiceProviderCache.provider !== undefined
    ) {
      return resolveCachedProvider(voiceProviderCache, mode, source);
    }

    try {
      const settingsRes = await apiFetch('/api/voice-settings');
      if (settingsRes.ok) {
        const settings = await settingsRes.json().catch(() => null);
        if (settings && typeof settings === 'object') {
          const provider = typeof settings.provider === 'string'
            ? settings.provider
            : typeof settings.tts?.provider === 'string'
              ? settings.tts.provider
              : undefined;
          const innerProvider = typeof settings.innerProvider === 'string'
            ? settings.innerProvider
            : typeof settings.tts?.innerProvider === 'string'
              ? settings.tts.innerProvider
              : 'same';
          const rawFeatures = settings.featureProviders ?? settings.tts?.featureProviders;
          const featureProviders = rawFeatures && typeof rawFeatures === 'object' ? rawFeatures : undefined;
          const rawVol = settings.volume ?? settings.tts?.volume;
          const volume = rawVol && typeof rawVol === 'object' ? rawVol : undefined;
          voiceProviderCache = { provider, innerProvider, innerProviderKnown: true, featureProviders, volume };
          voiceProviderCacheTime = now;
          return resolveCachedProvider(voiceProviderCache, mode, source);
        }
      }
    } catch (error) {
      console.warn('[useTTS] Failed to fetch voice provider:', error);
    }

    return resolveCachedProvider(voiceProviderCache, mode, source);
  }

  function applyVoiceSettingsCache(settings?: {
    provider?: string;
    innerProvider?: string;
    featureProviders?: Record<string, string>;
    volume?: VoiceVolumeSettings;
    tts?: { provider?: string; innerProvider?: string; featureProviders?: Record<string, string>; volume?: VoiceVolumeSettings };
  }): void {
    if (!settings) return;
    const provider = settings.provider ?? settings.tts?.provider ?? voiceProviderCache?.provider;
    const rawInner = settings.innerProvider ?? settings.tts?.innerProvider;
    const innerProvider = rawInner ?? voiceProviderCache?.innerProvider;
    const innerProviderKnown = rawInner !== undefined || Boolean(voiceProviderCache?.innerProviderKnown);
    const featureProviders = settings.featureProviders ?? settings.tts?.featureProviders ?? voiceProviderCache?.featureProviders;
    const volume = settings.volume ?? settings.tts?.volume ?? voiceProviderCache?.volume;
    voiceProviderCache = { provider, innerProvider, innerProviderKnown, featureProviders, volume };
    voiceProviderCacheTime = Date.now();
  }

  function refreshVoiceSettings(prefetchedSettings?: {
    provider?: string;
    innerProvider?: string;
    featureProviders?: Record<string, string>;
    volume?: VoiceVolumeSettings;
    tts?: { provider?: string; innerProvider?: string; featureProviders?: Record<string, string>; volume?: VoiceVolumeSettings };
  }): void {
    ensureVoiceSettingsListener();
    const priorCache = voiceProviderCache;
    voiceProviderCache = null;
    voiceProviderCacheTime = 0;
    voiceModelsCache = null;
    voiceModelsCacheTime = 0;
    if (prefetchedSettings) {
      voiceProviderCache = priorCache;
      applyVoiceSettingsCache(prefetchedSettings);
      return;
    }
    void fetchVoiceProvider();
  }

  /**
   * Prefetch voice resources (models and provider) for faster TTS
   */
  function prefetchVoiceResources(prefetchedSettings?: {
    provider?: string;
    innerProvider?: string;
    tts?: { provider?: string; innerProvider?: string };
  }): void {
    ensureVoiceSettingsListener();
    if (prefetchedSettings) {
      applyVoiceSettingsCache(prefetchedSettings);
      void fetchVoiceModels().catch(err => {
        console.warn('[useTTS] Voice prefetch failed:', err);
      });
      return;
    }
    Promise.all([fetchVoiceModels(), fetchVoiceProvider()]).catch(err => {
      console.warn('[useTTS] Voice prefetch failed:', err);
    });
  }

  /** Explicit previews use their draft voice; other requests use the profile. */
  async function requestBatchSpeech(speechText: string, signal: AbortSignal, options: StreamingSpeechOptions = {}): Promise<Response> {
    // Fetch voice metadata for current session/profile
    console.log('[useTTS] Fetching voice metadata...');
    const skipModels = Boolean(options.voice || options.kiolec || options.provider === 'kiolec');
    const [{ multiVoice, models: voiceModels }, provider] = await Promise.all([
      skipModels ? Promise.resolve({ multiVoice: false } as VoiceModelsCache) : fetchVoiceModels(),
      options.provider ?? fetchVoiceProvider(options.mode, options.source),
    ]);
    if (multiVoice && voiceModels && provider !== 'kiolec') {
      console.log(`[useTTS] Multi-voice mode active with ${voiceModels.length} voices`);
    }

    console.log('[useTTS] Fetching TTS from /api/tts...');

    const ttsBody = {
      text: speechText,
      provider,
      voiceId: options.voice,
      speakingRate: options.speed,
      langCode: options.langCode,
      ...(options.mode ? { mode: options.mode } : {}),
      ...(options.source ? { source: options.source } : {}),
      ...(options.kiolec ? { kiolec: options.kiolec } : {}),
      models: multiVoice && provider !== 'kiolec' ? voiceModels : undefined,
    };

    return apiFetch('/api/tts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(ttsBody),
      signal,
    });
  }

  async function requestStreamingSpeech(text: string, options: StreamingSpeechOptions, signal: AbortSignal): Promise<Response> {
    const provider = options.provider ?? await fetchVoiceProvider(options.mode, options.source);
    signal.throwIfAborted();
    return apiFetch('/api/tts-stream', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
      body: JSON.stringify({
        text, provider, source: options.source, requestId: options.requestId,
        voice: options.voice, langCode: options.langCode, speed: options.speed,
        ...(options.mode ? { mode: options.mode } : {}),
        ...(options.kiolec ? { kiolec: options.kiolec } : {}),
      }),
    });
  }

  // Network preparation is independent of playback. Drain each response while
  // it is produced so its HTTP connection is released before playback ends.
  // Preparation follows admission order; the server still owns playback leases.
  let preparationTail = Promise.resolve();
  function prepareSpeech(text: string, options: StreamingSpeechOptions = {}): PreparedSpeech {
    ensureVoiceSettingsListener();
    const controller = new AbortController();
    let resolve!: (value: Awaited<PreparedSpeech['result']>) => void;
    let reject!: (error: unknown) => void;
    const result = new Promise<Awaited<PreparedSpeech['result']>>((yes, no) => { resolve = yes; reject = no; });
    // Preparation can fail before its playback lease arrives. Retain that error
    // for the consumer without producing an unhandled rejection in the meantime.
    void result.catch(() => undefined);
    const finished = preparationTail.then(async () => {
      let sink: ReadableStreamDefaultController<Uint8Array> | undefined;
      let closed = false;
      const abort = () => {
        if (sink && !closed) { closed = true; sink.error(controller.signal.reason); }
      };
      controller.signal.addEventListener('abort', abort, { once: true });
      try {
        controller.signal.throwIfAborted();
        const provider = options.provider ?? await fetchVoiceProvider(options.mode, options.source);
        controller.signal.throwIfAborted();
        const streaming = provider === 'kokoro';
        const speechText = normalizeTextForSpeech(text);
        const response = streaming
          ? await requestStreamingSpeech(speechText, { ...options, provider }, controller.signal)
          : await requestBatchSpeech(speechText, controller.signal, { ...options, provider });
        controller.signal.throwIfAborted();
        const reader = response.body?.getReader();
        const body = reader ? new ReadableStream<Uint8Array>({
          start(value) { sink = value; },
          cancel() { controller.abort(); },
        }) : null;
        resolve({ streaming, provider, mode: options.mode, response: new Response(body, {
          status: response.status, statusText: response.statusText, headers: response.headers,
        }) });
        if (reader) {
          let streamEnded = false;
          try {
            while (true) {
              const next = await reader.read();
              controller.signal.throwIfAborted();
              if (next.done) {
                streamEnded = true;
                break;
              }
              sink!.enqueue(next.value);
            }
            closed = true;
            sink!.close();
          } finally {
            if (!streamEnded) {
              try { await reader.cancel(); } catch {}
            }
            try { reader.releaseLock(); } catch {}
          }
        }
      } catch (error) {
        reject(error);
        if (sink && !closed) { closed = true; sink.error(error); }
      } finally { controller.signal.removeEventListener('abort', abort); }
    });
    preparationTail = finished;
    return { requestId: options.requestId, text, mode: options.mode, requestedProvider: options.provider,
      result, finished, signal: controller.signal, cancel: () => controller.abort() };
  }

  async function speakText(text: string, prepared?: PreparedSpeech, options: StreamingSpeechOptions = {}): Promise<TTSPlaybackOutcome> {
    ensureVoiceSettingsListener();
    console.log('[useTTS] 🔊 speakText called (WEB AUDIO API VERSION - no session steal)');
    console.log('[useTTS] speakText called with text length:', text.length);
    const speechText = normalizeTextForSpeech(text);
    console.log('[useTTS] normalized text length:', speechText?.length || 0);
    if (!speechText) {
      console.log('[useTTS] No speech text after normalization, aborting');
      return 'failed';
    }

    stopActiveAudio('superseded');
    cancelInFlightTts('superseded');
    const token = ++ttsPlaybackToken;
    livePlaybackTokens.add(token);

    const controller = new AbortController();
    currentTtsAbort = controller;
    isLoading.set(true);

    try {
      if (prepared) controller.signal.addEventListener('abort', prepared.cancel, { once: true });
      const ttsRes = prepared
        ? (await prepared.result).response
        : await requestBatchSpeech(speechText, controller.signal, options);

      if (playbackWasStopped(token)) return finishPlayback(token, false);
      currentTtsAbort = null;
      isLoading.set(false);

      if (!ttsRes.ok) {
        console.warn('[useTTS] TTS request failed:', ttsRes.status);
        return finishPlayback(token, false);
      }

      // Use Web Audio API instead of Audio element
      // This plays audio WITHOUT claiming the media session!
      const arrayBuffer = await ttsRes.arrayBuffer();
      if (playbackWasStopped(token)) return finishPlayback(token, false);

      // Create/resume AudioContext with bounded timeout
      audioCtx = audioCtx || new (window.AudioContext || (window as any).webkitAudioContext)();
      if (audioCtx.state === 'suspended') {
        const resumed = await resumeAudioContextWithTimeout(audioCtx);
        if (playbackWasStopped(token)) return finishPlayback(token, false);
        if (!resumed) {
          console.warn('[useTTS] AudioContext did not resume within timeout');
          return finishPlayback(token, false);
        }
      }

      // Decode the audio
      const audioBuffer = await audioCtx.decodeAudioData(arrayBuffer);
      if (playbackWasStopped(token)) return finishPlayback(token, false);

      // Create source node and play
      const source = audioCtx.createBufferSource();
      webAudioSource = source;
      source.buffer = audioBuffer;
      const effectiveProvider = options.provider ?? prepared?.requestedProvider ?? resolveCachedProvider(voiceProviderCache, options.mode, options.source);
      connectSourceWithMixGain(audioCtx, source, options, effectiveProvider);

      setLocalPlaying(true);
      console.log('[useTTS] Playing via Web Audio API (no media session steal)');

      await new Promise<void>((resolve) => {
        source.onended = () => {
          if (!playbackWasStopped(token)) {
            console.log('[useTTS] Web Audio playback ended');
            setLocalPlaying(false);
          }
          if (webAudioSource === source) webAudioSource = null;
          resolve();
        };
        source.start(0);
      });
      return finishPlayback(token, true);

    } catch (e) {
      if (controller.signal.aborted || prepared?.signal.aborted) {
        if (prepared?.signal.aborted && !playbackStopReasons.has(token)) {
          playbackStopReasons.set(token, 'interrupted');
        }
        return finishPlayback(token, false);
      }
      console.warn('[useTTS] speakText failed:', e);
      setLocalPlaying(false);
      return finishPlayback(token, false);
    } finally {
      if (prepared) controller.signal.removeEventListener('abort', prepared.cancel);
      if (currentTtsAbort === controller) {
        currentTtsAbort = null;
      }
      isLoading.set(false);
    }
  }

  /**
   * Play each server-owned speech phrase as it arrives, buffering subsequent
   * phrases on the same Web Audio timeline while synthesis continues.
   *
   * @param text - Text to speak
   * @param options - Optional parameters for voice control
   */
  async function speakTextStreaming(text: string, options?: StreamingSpeechOptions): Promise<TTSPlaybackOutcome> {
    ensureVoiceSettingsListener();
    console.log('[useTTS] speakTextStreaming called with text length:', text.length);
    const speechText = normalizeTextForSpeech(text);
    console.log('[useTTS] normalized text length:', speechText?.length || 0);
    if (!speechText) {
      console.log('[useTTS] No speech text after normalization, aborting');
      return 'failed';
    }

    // Stop any existing playback
    stopActiveAudio('superseded');
    cancelInFlightTts('superseded');
    const token = ++ttsPlaybackToken;
    livePlaybackTokens.add(token);

    // Initialize streaming state
    audioQueue = [];
    currentChunkIndex = 0;
    streamSources.clear();
    streamNextStartTime = 0;
    streamStartedAt = performance.now();
    streamReportedSpeaking = false;
    streamComplete = false;
    streamPlaybackFailed = false;
    const controller = new AbortController();
    streamAbortController = controller;
    const playbackComplete = new Promise<boolean>((resolve) => {
      streamPlaybackCompletion = { token, resolve };
    });

    isStreaming.set(true);
    isLoading.set(true);

    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let streamEnded = false;
    const releaseReader = async () => {
      if (!reader) return;
      const activeReader = reader;
      reader = null;
      if (!streamEnded) {
        try { await activeReader.cancel(); } catch {}
      }
      try { activeReader.releaseLock(); } catch {}
    };

    try {
      if (options?.prepared) controller.signal.addEventListener('abort', options.prepared.cancel, { once: true });
      const response = options?.prepared
        ? (await options.prepared.result).response
        : await requestStreamingSpeech(speechText, options ?? {}, controller.signal);
      if (playbackWasStopped(token)) return finishPlayback(token, false);

      if (!response.ok) {
        throw new Error(`Streaming TTS request failed: ${response.status}`);
      }

      if (!response.body) {
        throw new Error('No response body for streaming');
      }

      reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let expectedChunks: number | undefined;

      console.log('[useTTS] SSE stream started');

      while (true) {
        const { done, value } = await reader.read();
        if (playbackWasStopped(token)) return finishPlayback(token, false);

        if (done) {
          streamEnded = true;
          console.log('[useTTS] SSE stream ended');
          break;
        }

        buffer += decoder.decode(value, { stream: true });

        // Process complete SSE events
        const events = buffer.split('\n\n');
        buffer = events.pop() || ''; // Keep incomplete event in buffer

        for (const event of events) {
          if (!event.startsWith('data: ')) continue;

          let data: Record<string, any>;
          try {
            data = JSON.parse(event.slice(6));
          } catch (parseError) {
            console.warn('[useTTS] Failed to parse SSE event:', parseError);
            streamPlaybackFailed = true;
            throw new Error('TTS stream returned an invalid event');
          }

          if (data.event === 'complete') {
            if (data.total_chunks !== audioQueue.length
              || (expectedChunks !== undefined && expectedChunks !== audioQueue.length)) {
              throw new Error('TTS stream completed with missing audio chunks');
            }
            console.log('[useTTS] Stream complete:', data.total_chunks, 'chunks');
            streamComplete = true;
            isLoading.set(false);
            finishStreamingPlaybackIfComplete(token);
            continue;
          }

          if (data.event === 'error') {
            streamPlaybackFailed = true;
            streamComplete = true;
            throw new Error(String(data.error || 'TTS stream failed'));
          }

          if (typeof data.audio_base64 === 'string') {
            const chunkIndex = Number(data.chunk_index);
            const totalChunks = Number(data.total_sentences);
            if (streamComplete || !Number.isInteger(chunkIndex) || chunkIndex !== audioQueue.length
              || !Number.isInteger(totalChunks) || totalChunks < 1 || chunkIndex >= totalChunks
              || (expectedChunks !== undefined && expectedChunks !== totalChunks)) {
              throw new Error('TTS stream returned invalid chunk metadata');
            }
            expectedChunks = totalChunks;
            console.log(`[useTTS] Received chunk ${chunkIndex + 1}/${totalChunks}`);
            streamProgress.set({ current: chunkIndex + 1, total: totalChunks });

            const binaryString = atob(data.audio_base64);
            const bytes = new Uint8Array(binaryString.length);
            for (let i = 0; i < binaryString.length; i++) {
              bytes[i] = binaryString.charCodeAt(i);
            }

            audioCtx = audioCtx || new (window.AudioContext || (window as any).webkitAudioContext)();
            if (audioCtx.state === 'suspended') {
              const resumed = await resumeAudioContextWithTimeout(audioCtx);
              if (playbackWasStopped(token)) return finishPlayback(token, false);
              if (!resumed) {
                throw new Error('AudioContext did not resume within timeout');
              }
            }
            const decoded = await audioCtx.decodeAudioData(bytes.buffer);
            if (playbackWasStopped(token)) return finishPlayback(token, false);

            if (audioQueue.length === 0) {
              console.log(
                `[useTTS] First audio received after ${Math.round(performance.now() - streamStartedAt)}ms`,
              );
            }
            audioQueue.push({
              index: chunkIndex,
              buffer: decoded,
              source: null,
              scheduled: false,
              played: false,
            });
            scheduleStreamingChunks(token, options);
          }
        }
      }

      if (!streamComplete) {
        throw new Error('TTS stream ended before its completion event');
      }

      // Wait for all chunks to finish playing
      return finishPlayback(token, await playbackComplete);

    } catch (e) {
      await releaseReader();
      if ((e as Error)?.name === 'AbortError' || controller.signal.aborted || options?.prepared?.signal.aborted) {
        if ((options?.prepared?.signal.aborted || controller.signal.aborted) && !playbackStopReasons.has(token)) {
          playbackStopReasons.set(token, 'interrupted');
        }
        console.log('[useTTS] Streaming aborted');
        return finishPlayback(token, false);
      }
      console.warn('[useTTS] Streaming failed:', e);
      if (!playbackWasStopped(token)) {
        streamPlaybackFailed = true;
        stopStreaming();
      }
      return finishPlayback(token, false);
    } finally {
      if (options?.prepared) controller.signal.removeEventListener('abort', options.prepared.cancel);
      await releaseReader();
      if (streamAbortController === controller) streamAbortController = null;
      if (token === ttsPlaybackToken) {
        isLoading.set(false);
        isStreaming.set(false);
      }
    }
  }

  function finishStreamingPlaybackIfComplete(token: number): void {
    if (playbackWasStopped(token)) return;
    const allPlayed = audioQueue.length === 0 || audioQueue.every(chunk => chunk.played);
    if (!streamComplete || !allPlayed || streamSources.size > 0) return;
    for (const chunk of audioQueue) {
      chunk.buffer = null;
      chunk.source = null;
    }
    audioQueue = [];
    currentChunkIndex = 0;
    setLocalPlaying(false);
    streamReportedSpeaking = false;
    if (streamPlaybackCompletion?.token === token) {
      streamPlaybackCompletion.resolve(!streamPlaybackFailed);
      streamPlaybackCompletion = null;
    }
  }

  /**
   * Decode and schedule each ordered phrase as soon as it arrives. Web Audio's
   * clock keeps already-buffered phrases contiguous without delaying the first.
   */
  function scheduleStreamingChunks(token: number, options?: StreamingSpeechOptions): void {
    if (!audioCtx || playbackWasStopped(token)) return;
    const effectiveProvider = options?.provider ?? resolveCachedProvider(voiceProviderCache, options?.mode, options?.source) ?? 'kokoro';

    while (true) {
      const chunk = audioQueue.find(candidate => (
        candidate.index === currentChunkIndex && !candidate.scheduled
      ));
      if (!chunk || !chunk.buffer) break;

      const source = audioCtx.createBufferSource();
      source.buffer = chunk.buffer;
      connectSourceWithMixGain(audioCtx, source, options, effectiveProvider);
      chunk.source = source;
      chunk.scheduled = true;
      currentChunkIndex += 1;

      const startAt = Math.max(audioCtx.currentTime + 0.02, streamNextStartTime);
      streamNextStartTime = startAt + chunk.buffer.duration;
      streamSources.add(source);
      source.onended = () => {
        chunk.played = true;
        chunk.buffer = null;
        chunk.source = null;
        streamSources.delete(source);
        console.log(`[useTTS] Chunk ${chunk.index} finished`);
        finishStreamingPlaybackIfComplete(token);
      };
      source.start(startAt);

      if (!streamReportedSpeaking) {
        streamReportedSpeaking = true;
        isLoading.set(false);
        setLocalPlaying(true);
        console.log(
          `[useTTS] First playback scheduled after ${Math.round(performance.now() - streamStartedAt)}ms`,
        );
      }
    }
  }

  /**
   * Cleanup function to call on component unmount
   */
  function cleanup() {
    setExternalSpeechActive(false);
    cancelInFlightTts('cleanup');
    stopActiveAudio('cleanup');
    stopStreaming();
    if (voiceSettingsListenerTarget && typeof voiceSettingsListenerTarget.removeEventListener === 'function') {
      voiceSettingsListenerTarget.removeEventListener('voice-settings-updated', handleVoiceSettingsUpdated);
    }
    voiceSettingsListenerTarget = null;
    if (audioCtx) {
      try { audioCtx.close(); } catch {}
      audioCtx = null;
    }
    audioUnlocked = false;
  }

  /** Select streaming or batch playback for the requested server provider. */
  async function speak(text: string, options?: StreamingSpeechOptions & {
    streaming?: boolean;
  }): Promise<TTSPlaybackOutcome> {
    ensureVoiceSettingsListener();
    const playbackRequest = playbackRequests.begin(options?.requestId);
    try {
      if (options?.prepared) {
        if (options.prepared.signal.aborted) return 'interrupted';
        stopActiveAudio('superseded');
        cancelInFlightTts('superseded');
        const preparedAbort = new AbortController();
        const onPreparedAbort = () => options.prepared!.cancel();
        preparedAbort.signal.addEventListener('abort', onPreparedAbort, { once: true });
        currentTtsAbort = preparedAbort;
        let prepared: Awaited<PreparedSpeech['result']>;
        try {
          prepared = await options.prepared.result;
        } catch (error) {
          const abortReason = preparedAbort.signal.aborted ? preparedAbort.signal.reason : undefined;
          if (abortReason === 'disabled') return 'suppressed';
          if (preparedAbort.signal.aborted || options.prepared.signal.aborted || !playbackRequests.isActive(playbackRequest)) {
            return 'interrupted';
          }
          console.warn('[useTTS] Prepared speech failed:', error);
          return 'failed';
        } finally {
          preparedAbort.signal.removeEventListener('abort', onPreparedAbort);
          if (currentTtsAbort === preparedAbort) currentTtsAbort = null;
        }
        if (options.prepared.signal.aborted || !playbackRequests.isActive(playbackRequest)) {
          return preparedAbort.signal.aborted && preparedAbort.signal.reason === 'disabled'
            ? 'suppressed'
            : 'interrupted';
        }
        return prepared.streaming
          ? await speakTextStreaming(text, { ...options, provider: prepared.provider, mode: options.mode ?? prepared.mode })
          : await speakText(text, options.prepared, { ...options, mode: options.mode ?? prepared.mode });
      }

      // Use server TTS - auto-select streaming for slow providers
      let useStreaming = options?.streaming;
      const preResolvedProvider = options?.provider ?? await fetchVoiceProvider(options?.mode, options?.source);
      if (!playbackRequests.isActive(playbackRequest)) return 'interrupted';
      if (preResolvedProvider === 'muted') return 'suppressed';
      // If streaming not explicitly set, auto-detect based on provider
      if (useStreaming === undefined) {
        // KokoroService releases ordered phrases while later synthesis continues.
        useStreaming = preResolvedProvider === 'kokoro';
        if (useStreaming) {
          console.log(`[useTTS] Auto-selecting streaming mode for ${preResolvedProvider} provider`);
        }
      }

      if (!playbackRequests.isActive(playbackRequest)) return 'interrupted';
      if (useStreaming) {
        return await speakTextStreaming(text, {
          provider: options?.provider ?? preResolvedProvider,
          mode: options?.mode,
          kiolec: options?.kiolec,
          volumeOverride: options?.volumeOverride,
          voice: options?.voice,
          langCode: options?.langCode,
          speed: options?.speed,
          source: options?.source,
          requestId: options?.requestId,
        });
      }
      return await speakText(text, undefined, options ? { ...options, provider: options.provider ?? preResolvedProvider } : { provider: preResolvedProvider });
    } finally {
      playbackRequests.finish(playbackRequest);
    }
  }

  return {
    // Stores
    isPlaying,
    isExternalSpeaking,
    isLoading,
    isStreaming,
    streamProgress,

    // Methods
    prepareSpeech,      // Prepare without taking playback ownership
    speak,              // Select provider-appropriate playback
    speakText,          // Force server TTS (batch)
    speakTextStreaming, // Force server TTS (streaming)
    setExternalSpeechActive,
    stopActiveAudio,
    stopStreaming,
    cancelInFlightTts,
    interruptPlayback,
    interruptPlaybackRequest,
    ensureAudioUnlocked,
    prefetchVoiceResources,
    refreshVoiceSettings,
    cleanup,
  };
}

// Speech is one application-level audio channel. Chat controls and the
// app-level admitted queue consumer must share playback state, AudioContext,
// cancellation, and the browser gesture used to unlock audio.
const sharedTTSApi = createTTS();

export function useTTS() {
  return sharedTTSApi;
}
