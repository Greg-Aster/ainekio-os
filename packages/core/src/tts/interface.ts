/**
 * TTS Provider Interface
 * Unified capability-driven interface for all text-to-speech providers.
 */

import type { SpeechChunkPolicy } from './speech-chunks.js';

export type TTSProvider = 'piper' | 'kokoro' | 'kiolec';
export type TTSDialogueMode = 'conversation' | 'inner';
export type TTSInnerProvider = 'same' | TTSProvider;

export interface TTSAffectScalars {
  /** [-1..1] emotional valence */
  valence?: number;
  /** [0..1] physiological arousal */
  arousal?: number;
  /** [0..1] interpersonal warmth */
  socialWarmth?: number;
  /** [0..1] motor/attentional restlessness */
  restlessness?: number;
  /** [0..1] cognitive effort / load */
  cognitiveLoad?: number;
}

export interface TTSSynthesizeOptions {
  /** AbortSignal for cancellation */
  signal?: globalThis.AbortSignal;
  /** Speaking rate multiplier (0.5 - 2.0) */
  speakingRate?: number;
  /** Custom voice/model identifier */
  voice?: string;
  /** Provider language code */
  langCode?: string;
  /** Correlation id retained across synthesis and playback telemetry */
  requestId?: string;
  /** Optional phrase chunking policy for streaming synthesis */
  chunkPolicy?: SpeechChunkPolicy;
  /** Dialogue mode ('conversation' | 'inner') used for innerProvider routing & innerMode */
  mode?: TTSDialogueMode;
  /** True when synthesizing an inner-dialogue utterance (`mode === 'inner'`) */
  innerMode?: boolean;
  /** Plain numeric homeostatic affect scalars passed down from Layer 3 */
  affect?: TTSAffectScalars;
  /** Browser rendering samples the selected display at phrase boundaries. */
  displayFace?: () => string | undefined;
  /** Optional unsaved Kiolec tuning overrides (e.g. Voice Settings live preview) */
  kiolec?: Partial<KiolecConfig>;
  /** Optional robot speaker volume percentage (1..100) for host-rendered PCM providers */
  robotVolumePercent?: number;
  /** Additional provider-specific options */
  [key: string]: any;
}

export interface TTSStreamChunk {
  index: number;
  total: number;
  text: string;
  audio: Buffer;
  isFinal: boolean;
  synthesisMs: number;
  cacheHit: boolean;
}

export type TTSRobotSpeechChunk =
  | {
      format: 'pcm_s16le';
      index: number;
      total: number;
      text: string;
      pcm: Buffer;
      durationMs: number;
    }
  | {
      format: 'kiolec_v2';
      index: number;
      total: number;
      text: string;
      kiolec: Buffer;
      durationMs: number;
    };

export interface TTSProviderCapabilities {
  /** Supports phrase-by-phrase streaming WAV synthesis (`synthesizeStream`). */
  streamingWav: boolean;
  /** Supported robot speech wire format (`null` if unsupported). */
  robotSpeechFormat: 'kiolec_v2' | 'pcm_s16le' | null;
  /** Whether the provider requires a background server in `etc/voice-servers.json`. */
  requiresExternalDaemon: boolean;
}

export const TTS_PROVIDER_CAPABILITIES: Readonly<Record<TTSProvider, Readonly<TTSProviderCapabilities>>> = Object.freeze({
  kokoro: Object.freeze({
    streamingWav: true,
    robotSpeechFormat: 'pcm_s16le',
    requiresExternalDaemon: true,
  }),
  piper: Object.freeze({
    streamingWav: true,
    robotSpeechFormat: 'pcm_s16le',
    requiresExternalDaemon: false,
  }),
  kiolec: Object.freeze({
    streamingWav: true,
    robotSpeechFormat: 'kiolec_v2',
    requiresExternalDaemon: false,
  }),
});

export function isSupportedTTSProvider(value: unknown): value is TTSProvider {
  return value === 'piper' || value === 'kokoro' || value === 'kiolec';
}

export function isSupportedTTSInnerProvider(value: unknown): value is TTSInnerProvider {
  return value === 'same' || isSupportedTTSProvider(value);
}

/**
 * Canonical single resolver for per-mode TTS provider selection.
 * Returns `settings.innerProvider` when `mode === 'inner'` and `innerProvider` is set and not `'same'`;
 * otherwise returns `settings.provider`.
 */
export function resolveEffectiveTTSProvider(
  settings: { provider: TTSProvider; innerProvider?: TTSInnerProvider | null },
  mode?: TTSDialogueMode,
): TTSProvider;
export function resolveEffectiveTTSProvider(
  settings: { provider: string; innerProvider?: string | null },
  mode?: TTSDialogueMode,
): string;
export function resolveEffectiveTTSProvider(
  settings: { provider: string; innerProvider?: string | null },
  mode: TTSDialogueMode = 'conversation',
): string {
  if (
    mode === 'inner'
    && typeof settings.innerProvider === 'string'
    && settings.innerProvider.trim().length > 0
    && settings.innerProvider.trim() !== 'same'
  ) {
    return settings.innerProvider.trim();
  }
  return settings.provider;
}

/**
 * Returns true when either outward conversation or inner dialogue resolves to a provider
 * requiring the managed external daemon (e.g. `'kokoro'`), and false when all effective
 * lanes run in-process or without that daemon (`'kiolec'` / `'piper'`).
 */
export function ttsSettingsRequireExternalDaemon(
  settings: { provider: string; innerProvider?: string | null },
  daemonId?: 'kokoro',
): boolean {
  const convProvider = resolveEffectiveTTSProvider(settings, 'conversation');
  const innerProvider = resolveEffectiveTTSProvider(settings, 'inner');
  if (daemonId === 'kokoro') {
    return convProvider === 'kokoro' || innerProvider === 'kokoro';
  }
  return Boolean(
    getTTSProviderCapabilities(convProvider)?.requiresExternalDaemon
    || getTTSProviderCapabilities(innerProvider)?.requiresExternalDaemon,
  );
}

export function getTTSProviderCapabilities(provider: string): Readonly<TTSProviderCapabilities> | null {
  return isSupportedTTSProvider(provider) ? TTS_PROVIDER_CAPABILITIES[provider] : null;
}

export interface TTSStatus {
  provider: string;
  available: boolean;
  modelPath?: string;
  serverUrl?: string;
  cacheEnabled: boolean;
  cacheSize: number;
  cacheFiles: number;
  error?: string;
}

export interface ITextToSpeechService {
  readonly provider?: TTSProvider;
  readonly capabilities?: Readonly<TTSProviderCapabilities>;

  /**
   * Synthesize text to speech WAV buffer.
   */
  synthesize(text: string, options?: TTSSynthesizeOptions): Promise<Buffer>;

  /**
   * Stream synthesized phrase WAV chunks.
   */
  synthesizeStream(text: string, options?: TTSSynthesizeOptions): AsyncGenerator<TTSStreamChunk>;

  /**
   * Stream robot-ready speech chunks (`kiolec_v2` compact packets or `pcm_s16le` 16 kHz frames).
   */
  synthesizeRobotFrames(text: string, options?: TTSSynthesizeOptions): AsyncGenerator<TTSRobotSpeechChunk>;

  /**
   * Get provider status and configuration.
   */
  getStatus(): TTSStatus | Promise<TTSStatus>;

  /**
   * Clear provider cache (if applicable).
   */
  clearCache?(): void;

  /**
   * Shutdown provider and cleanup resources (if applicable).
   */
  shutdown?(): Promise<void>;
}

export type ITTSService = ITextToSpeechService;

export interface PiperConfig {
  binary: string;
  model: string;
  config: string;
  speakingRate: number;
  outputFormat: 'wav';
}

export interface KokoroConfig {
  langCode: string;
  voice: string;
  speed: number;
  useCustomVoicepack: boolean;
  customVoicepackPath: string;
  normalizeCustomVoicepacks?: boolean;
  autoFallbackToPiper: boolean;
  outputFormat: 'wav';
}

export const KIOLEC_FACES = [
  'auto', 'neutral', 'happy', 'angry', 'curious', 'sleepy', 'confused', 'affectionate', 'focused',
] as const;

export interface KiolecConfig {
  tractScaleQ6?: number;
  /** Per-request audition only. Normal delivery tracks the live display. */
  facePreset?: typeof KIOLEC_FACES[number];
  /** Quarter-semitones above MIDI 36 C2 (0..160; default 88 = MIDI 58.0 Bb3 = 233.08 Hz) */
  rootMidiQ2: number;
  /** Tempo multiplier in Q6 (32..128 -> 0.50x..2.00x; default 64 = 1.00x) */
  tempoScaleQ6: number;
  /** F2 brightness/warmth tilt in Q7 (0..128; default 64) */
  warmthTiltQ7: number;
  /** Modulate root pitch, tempo, and warmth from factual HomeostaticAffectState scalars */
  affectModulation: boolean;
  outputFormat?: 'wav';
}

export function parseOptionalKiolecOverrides(raw: unknown): Partial<KiolecConfig> | null | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const out: Partial<KiolecConfig> = {};
  for (const [key, min, max] of [
    ['rootMidiQ2', 0, 160], ['tempoScaleQ6', 32, 128], ['warmthTiltQ7', 0, 128], ['tractScaleQ6', 51, 80],
  ] as const) {
    const value = obj[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) return null;
    if (key === 'tractScaleQ6' && !Number.isInteger(value)) return null;
    out[key] = Math.round(value);
  }
  if (obj.facePreset !== undefined) {
    const face = KIOLEC_FACES.find(value => value === obj.facePreset);
    if (!face) return null;
    out.facePreset = face;
  }
  if (obj.affectModulation !== undefined) {
    if (typeof obj.affectModulation !== 'boolean') return null;
    out.affectModulation = obj.affectModulation;
  }
  return out;
}

export interface TTSConfig {
  provider: TTSProvider;
  innerProvider?: TTSInnerProvider;
  piper?: PiperConfig;
  kokoro?: KokoroConfig;
  kiolec?: KiolecConfig;
}

export interface CacheConfig {
  enabled: boolean;
  directory: string;
  maxSizeMB: number;
  username?: string;
}
