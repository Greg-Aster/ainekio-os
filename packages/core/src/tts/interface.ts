/**
 * TTS Provider Interface
 * Unified capability-driven interface for all text-to-speech providers.
 */

import type { SpeechChunkPolicy } from './speech-chunks.js';

export type TTSProvider = 'piper' | 'kokoro' | 'kiolec';
export type TTSDialogueMode = 'conversation' | 'inner';
export type TTSInnerProvider = 'same' | TTSProvider;

export const TTS_FEATURE_KEYS = [
  'conversation', 'embodiedInner', 'curiosity', 'innerCuriosity',
  'reflector', 'dreamer', 'trainOfThought', 'readAloud',
] as const;

export type TTSFeatureKey = typeof TTS_FEATURE_KEYS[number];
export type TTSFeatureSelection = 'default' | 'muted' | TTSProvider;
export type TTSFeatureProviders = Partial<Record<TTSFeatureKey, TTSFeatureSelection>>;

export interface TTSVolumeConfig {
  masterPercent: number;
  robotPercent: number;
  kokoroPercent: number;
  kiolecPercent: number;
  piperPercent: number;
  innerPercent: number;
}

export const DEFAULT_TTS_VOLUME_CONFIG: Readonly<TTSVolumeConfig> = Object.freeze({
  masterPercent: 100, robotPercent: 90, kokoroPercent: 100,
  kiolecPercent: 100, piperPercent: 100, innerPercent: 100,
});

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
  /** When true, Kiolec robot delivery renders scaled PCM instead of unscaled KLC2 packets */
  kiolecForcePcmForVolume?: boolean;
  /** Originating cognitive workflow or UI feature identifier */
  source?: string;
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
  | { format: 'pcm_s16le'; index: number; total: number; text: string; pcm: Buffer; durationMs: number }
  | { format: 'kiolec_v2'; index: number; total: number; text: string; kiolec: Buffer; durationMs: number };

export interface TTSProviderCapabilities {
  streamingWav: boolean;
  robotSpeechFormat: 'kiolec_v2' | 'pcm_s16le' | null;
  requiresExternalDaemon: boolean;
}

export const TTS_PROVIDER_CAPABILITIES: Readonly<Record<TTSProvider, Readonly<TTSProviderCapabilities>>> = Object.freeze({
  kokoro: Object.freeze({ streamingWav: true, robotSpeechFormat: 'pcm_s16le', requiresExternalDaemon: true }),
  piper: Object.freeze({ streamingWav: true, robotSpeechFormat: 'pcm_s16le', requiresExternalDaemon: false }),
  kiolec: Object.freeze({ streamingWav: true, robotSpeechFormat: 'kiolec_v2', requiresExternalDaemon: false }),
});

export function isSupportedTTSProvider(value: unknown): value is TTSProvider {
  return value === 'piper' || value === 'kokoro' || value === 'kiolec';
}

export function isSupportedTTSInnerProvider(value: unknown): value is TTSInnerProvider {
  return value === 'same' || isSupportedTTSProvider(value);
}

const FEATURE_KEY_SET = new Set<string>(TTS_FEATURE_KEYS);

export function isSupportedTTSFeatureKey(value: unknown): value is TTSFeatureKey {
  return typeof value === 'string' && FEATURE_KEY_SET.has(value);
}

export function isSupportedTTSFeatureSelection(value: unknown): value is TTSFeatureSelection {
  return value === 'default' || value === 'muted' || isSupportedTTSProvider(value);
}

function hasForbiddenObjectKeys(obj: Record<string, unknown>): boolean {
  return Object.prototype.hasOwnProperty.call(obj, '__proto__')
    || Object.prototype.hasOwnProperty.call(obj, 'constructor')
    || Object.prototype.hasOwnProperty.call(obj, 'prototype');
}

export function parseOptionalTTSFeatureProviders(raw: unknown): TTSFeatureProviders | null | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (hasForbiddenObjectKeys(obj)) return null;
  const out: TTSFeatureProviders = {};
  for (const [key, value] of Object.entries(obj)) {
    if (!isSupportedTTSFeatureKey(key)) return null;
    if (value === undefined) continue;
    if (!isSupportedTTSFeatureSelection(value)) return null;
    out[key] = value;
  }
  return out;
}

export function normalizeTTSFeatureProviders(raw: unknown): TTSFeatureProviders {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const obj = raw as Record<string, unknown>;
  const out: TTSFeatureProviders = {};
  for (const key of TTS_FEATURE_KEYS) {
    const val = obj[key];
    if (isSupportedTTSFeatureSelection(val) && val !== 'default') {
      out[key] = val;
    }
  }
  return out;
}

export function parseOptionalTTSVolumeConfig(raw: unknown): Partial<TTSVolumeConfig> | null | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (hasForbiddenObjectKeys(obj)) return null;
  const bounds: ReadonlyArray<readonly [keyof TTSVolumeConfig, number, number]> = [
    ['masterPercent', 0, 100],
    ['robotPercent', 1, 100],
    ['kokoroPercent', 10, 100],
    ['kiolecPercent', 10, 100],
    ['piperPercent', 10, 100],
    ['innerPercent', 10, 100],
  ];
  const allowedKeys = new Set<string>(bounds.map(([k]) => k));
  for (const key of Object.keys(obj)) {
    if (!allowedKeys.has(key)) return null;
  }
  const out: Partial<TTSVolumeConfig> = {};
  for (const [key, min, max] of bounds) {
    const val = obj[key];
    if (val === undefined) continue;
    if (typeof val !== 'number' || !Number.isFinite(val) || val < min || val > max) return null;
    out[key] = Math.round(val);
  }
  return out;
}

export function normalizeTTSVolumeConfig(
  raw: unknown,
  legacyRobotVolumePercent?: unknown,
): TTSVolumeConfig {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : {};
  const clampInt = (val: unknown, min: number, max: number, fallback: number): number => (
    typeof val === 'number' && Number.isFinite(val)
      ? Math.round(Math.min(max, Math.max(min, val)))
      : fallback
  );
  const robotFallback = typeof legacyRobotVolumePercent === 'number' && Number.isFinite(legacyRobotVolumePercent)
    ? Math.round(Math.min(100, Math.max(1, legacyRobotVolumePercent)))
    : DEFAULT_TTS_VOLUME_CONFIG.robotPercent;
  return {
    masterPercent: clampInt(obj.masterPercent, 0, 100, DEFAULT_TTS_VOLUME_CONFIG.masterPercent),
    robotPercent: clampInt(obj.robotPercent, 1, 100, robotFallback),
    kokoroPercent: clampInt(obj.kokoroPercent, 10, 100, DEFAULT_TTS_VOLUME_CONFIG.kokoroPercent),
    kiolecPercent: clampInt(obj.kiolecPercent, 10, 100, DEFAULT_TTS_VOLUME_CONFIG.kiolecPercent),
    piperPercent: clampInt(obj.piperPercent, 10, 100, DEFAULT_TTS_VOLUME_CONFIG.piperPercent),
    innerPercent: clampInt(obj.innerPercent, 10, 100, DEFAULT_TTS_VOLUME_CONFIG.innerPercent),
  };
}

export function resolveTTSFeatureKey(
  source?: string | null,
  mode: TTSDialogueMode = 'conversation',
): TTSFeatureKey {
  const normalized = typeof source === 'string' ? source.trim().toLowerCase() : '';
  if (normalized === 'environment-mode-inner') return 'embodiedInner';
  if (normalized === 'curiosity') return 'curiosity';
  if (normalized === 'inner-curiosity') return 'innerCuriosity';
  if (normalized === 'reflector') return 'reflector';
  if (normalized === 'dreamer' || normalized === 'daydreamer') return 'dreamer';
  if (normalized === 'train-of-thought') return 'trainOfThought';
  if (normalized === 'architecture-map' || normalized === 'read-aloud' || normalized === 'message-replay') {
    return 'readAloud';
  }
  return mode === 'inner' ? 'embodiedInner' : 'conversation';
}

export function isInnerTTSFeature(feature: TTSFeatureKey, mode: TTSDialogueMode = 'conversation'): boolean {
  if (mode === 'inner') return true;
  return feature === 'embodiedInner'
    || feature === 'innerCuriosity'
    || feature === 'reflector'
    || feature === 'dreamer'
    || feature === 'trainOfThought';
}

export interface TTSRoutingSettingsLike {
  provider: string;
  innerProvider?: string | null;
  speakInnerDialogue?: boolean;
  featureProviders?: TTSFeatureProviders | null;
}

function resolveFallbackModeProvider(
  settings: TTSRoutingSettingsLike,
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
  const convOverride = settings.featureProviders?.conversation;
  if (isSupportedTTSProvider(convOverride)) {
    return convOverride;
  }
  return settings.provider;
}

export function resolveFeatureTTSRoute(
  settings: TTSRoutingSettingsLike,
  options: {
    feature?: TTSFeatureKey;
    source?: string | null;
    mode?: TTSDialogueMode;
    nodeDefaultMuted?: boolean;
  } = {},
): { feature: TTSFeatureKey; muted: boolean; provider: string; explicitSelection?: TTSFeatureSelection } {
  const mode = options.mode ?? 'conversation';
  const feature = options.feature ?? resolveTTSFeatureKey(options.source, mode);
  const explicit = settings.featureProviders?.[feature];
  const fallbackMode: TTSDialogueMode = isInnerTTSFeature(feature, mode) ? 'inner' : mode;
  const fallbackProvider = resolveFallbackModeProvider(settings, fallbackMode);

  if (explicit === 'muted') {
    return { feature, muted: true, provider: fallbackProvider, explicitSelection: explicit };
  }
  if (isSupportedTTSProvider(explicit)) {
    return { feature, muted: false, provider: explicit, explicitSelection: explicit };
  }
  const defaultMuted = options.nodeDefaultMuted === true && !(mode === 'inner' && settings.speakInnerDialogue === true);
  return {
    feature,
    muted: defaultMuted,
    provider: fallbackProvider,
    ...(explicit ? { explicitSelection: explicit } : {}),
  };
}

/**
 * Canonical single resolver for per-mode / per-feature TTS provider selection.
 * Honors explicit `featureProviders` overrides first, then `settings.innerProvider`
 * when `mode === 'inner'` (and not `'same'`), otherwise `settings.provider`.
 */
export function resolveEffectiveTTSProvider(
  settings: { provider: TTSProvider; innerProvider?: TTSInnerProvider | null; featureProviders?: TTSFeatureProviders | null },
  mode?: TTSDialogueMode,
  source?: string | null,
): TTSProvider;
export function resolveEffectiveTTSProvider(
  settings: { provider: string; innerProvider?: string | null; featureProviders?: TTSFeatureProviders | null },
  mode?: TTSDialogueMode,
  source?: string | null,
): string;
export function resolveEffectiveTTSProvider(
  settings: { provider: string; innerProvider?: string | null; featureProviders?: TTSFeatureProviders | null },
  mode: TTSDialogueMode = 'conversation',
  source?: string | null,
): string {
  if (settings.featureProviders && (source || mode === 'conversation')) {
    const feature = resolveTTSFeatureKey(source, mode);
    const explicit = settings.featureProviders[feature];
    if (isSupportedTTSProvider(explicit)) {
      return explicit;
    }
  }
  return resolveFallbackModeProvider(settings, mode);
}

/**
 * Collect all unmuted TTS providers that may be invoked under the current routing settings.
 */
export function resolveActiveTTSProviders(settings: TTSRoutingSettingsLike): Set<string> {
  const active = new Set<string>();
  const convExplicit = settings.featureProviders?.conversation;
  if (convExplicit !== 'muted') {
    active.add(resolveFallbackModeProvider(settings, 'conversation'));
  }
  const innerDefaultProvider = resolveFallbackModeProvider(settings, 'inner');
  if (settings.speakInnerDialogue !== false) {
    active.add(innerDefaultProvider);
  }
  for (const key of TTS_FEATURE_KEYS) {
    const sel = settings.featureProviders?.[key];
    if (isSupportedTTSProvider(sel)) {
      active.add(sel);
    } else if (sel === undefined || sel === 'default') {
      if (!isInnerTTSFeature(key, key === 'conversation' || key === 'curiosity' || key === 'readAloud' ? 'conversation' : 'inner')) {
        active.add(resolveFallbackModeProvider(settings, 'conversation'));
      }
    }
  }
  if (active.size === 0) {
    active.add(settings.provider);
  }
  return active;
}

/**
 * Returns true when any active voice route resolves to a provider requiring the
 * managed external daemon (e.g. `'kokoro'`), and false when all effective lanes
 * run in-process or without that daemon (`'kiolec'` / `'piper'`).
 */
export function ttsSettingsRequireExternalDaemon(
  settings: TTSRoutingSettingsLike,
  daemonId?: 'kokoro',
): boolean {
  const candidates = new Set<string>([
    ...resolveActiveTTSProviders(settings),
    resolveFallbackModeProvider(settings, 'inner'),
  ]);
  if (daemonId === 'kokoro') {
    return candidates.has('kokoro');
  }
  for (const candidate of candidates) {
    if (getTTSProviderCapabilities(candidate)?.requiresExternalDaemon) {
      return true;
    }
  }
  return false;
}

export function getProviderVolumePercent(
  volume: Partial<TTSVolumeConfig> | undefined | null,
  provider: string,
): number {
  if (!volume) return 100;
  if (provider === 'kokoro' && typeof volume.kokoroPercent === 'number') return volume.kokoroPercent;
  if (provider === 'kiolec' && typeof volume.kiolecPercent === 'number') return volume.kiolecPercent;
  if (provider === 'piper' && typeof volume.piperPercent === 'number') return volume.piperPercent;
  return 100;
}

export function computeBrowserSpeechGain(
  volume: Partial<TTSVolumeConfig> | undefined | null,
  provider: string,
  mode: TTSDialogueMode = 'conversation',
  source?: string | null,
): number {
  if (!volume) return 1;
  const master = typeof volume.masterPercent === 'number' && Number.isFinite(volume.masterPercent)
    ? Math.min(100, Math.max(0, volume.masterPercent)) / 100
    : 1;
  const providerGain = Math.min(100, Math.max(10, getProviderVolumePercent(volume, provider))) / 100;
  const feature = resolveTTSFeatureKey(source, mode);
  const innerGain = isInnerTTSFeature(feature, mode) && typeof volume.innerPercent === 'number' && Number.isFinite(volume.innerPercent)
    ? Math.min(100, Math.max(10, volume.innerPercent)) / 100
    : 1;
  return Math.min(1, Math.max(0, master * providerGain * innerGain));
}

export function computeRobotSpeechVolume(
  settings: {
    volume?: Partial<TTSVolumeConfig> | null;
    robotVolumePercent?: number;
  },
  provider: string,
  mode: TTSDialogueMode = 'conversation',
  source?: string | null,
): { robotVolumePercent?: number; kiolecForcePcmForVolume: boolean } {
  const configuredBase = typeof settings.volume?.robotPercent === 'number' && Number.isFinite(settings.volume.robotPercent)
    ? Math.min(100, Math.max(1, settings.volume.robotPercent))
    : (typeof settings.robotVolumePercent === 'number' && Number.isFinite(settings.robotVolumePercent)
        && settings.robotVolumePercent >= 1 && settings.robotVolumePercent <= 100
      ? settings.robotVolumePercent
      : undefined);
  const providerTrim = Math.min(100, Math.max(10, getProviderVolumePercent(settings.volume, provider))) / 100;
  const feature = resolveTTSFeatureKey(source, mode);
  const innerTrim = isInnerTTSFeature(feature, mode) && typeof settings.volume?.innerPercent === 'number' && Number.isFinite(settings.volume.innerPercent)
    ? Math.min(100, Math.max(10, settings.volume.innerPercent)) / 100
    : 1;
  const relativeTrim = providerTrim * innerTrim;

  if (provider === 'kiolec') {
    if (relativeTrim >= 0.999) {
      return { robotVolumePercent: undefined, kiolecForcePcmForVolume: false };
    }
    const base = configuredBase ?? 100;
    return {
      robotVolumePercent: Math.min(100, Math.max(1, Math.round(base * relativeTrim))),
      kiolecForcePcmForVolume: true,
    };
  }

  if (configuredBase === undefined && relativeTrim >= 0.999) {
    return { robotVolumePercent: undefined, kiolecForcePcmForVolume: false };
  }
  const base = configuredBase ?? 100;
  return {
    robotVolumePercent: Math.min(100, Math.max(1, Math.round(base * relativeTrim))),
    kiolecForcePcmForVolume: false,
  };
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
  synthesize(text: string, options?: TTSSynthesizeOptions): Promise<Buffer>;
  synthesizeStream(text: string, options?: TTSSynthesizeOptions): AsyncGenerator<TTSStreamChunk>;
  synthesizeRobotFrames(text: string, options?: TTSSynthesizeOptions): AsyncGenerator<TTSRobotSpeechChunk>;
  getStatus(): TTSStatus | Promise<TTSStatus>;
  clearCache?(): void;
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
  speakInnerDialogue?: boolean;
  featureProviders?: TTSFeatureProviders;
  volume?: TTSVolumeConfig;
  robotVolumePercent?: number;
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
