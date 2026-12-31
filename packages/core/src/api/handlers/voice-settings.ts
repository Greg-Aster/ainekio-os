import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { errorResponse, successResponse } from '../types.js';
import { systemPaths } from '../../storage/path-builder.js';
import { isProfileLockedError } from '../../profiles/profile-sync.js';
import { storageClient } from '../../storage/storage-client.js';
import {
  ensureVoiceServiceRunning,
  getVoiceServiceConfig,
  getVoiceServiceStatus,
  isVoiceServiceDeviceEnvironmentControlled,
  updateVoiceServiceDevice,
} from '../../tts/voice-service-manager.js';
import {
  normalizeTTSFeatureProviders,
  normalizeTTSVolumeConfig,
  parseOptionalKiolecOverrides,
  parseOptionalTTSFeatureProviders,
  parseOptionalTTSVolumeConfig,
  isSupportedTTSInnerProvider,
  isSupportedTTSProvider,
  ttsSettingsRequireExternalDaemon,
  type TTSFeatureProviders,
  type TTSRoutingSettingsLike,
  type TTSVolumeConfig,
} from '../../tts/interface.js';
import * as fs from 'node:fs';
import * as path from 'node:path';

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value));

const VALID_VOICEPACK_NAME = /^[A-Za-z0-9_-]{1,128}$/;
const VALID_LOGICAL_VOICE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const VALID_LANG_CODE = /^[A-Za-z-]{1,16}$/;

function isPathWithin(target: string, root: string): boolean {
  const normalizedTarget = path.resolve(target);
  const normalizedRoot = path.resolve(root);
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(normalizedRoot + path.sep);
}

function isValidLogicalVoiceId(value: unknown): value is string {
  return (
    typeof value === 'string'
    && VALID_LOGICAL_VOICE_ID.test(value)
    && !value.includes('..')
    && !value.includes('/')
    && !value.includes('\\')
  );
}

function isLockedStorageError(errorMessage: string | undefined): boolean {
  return Boolean(errorMessage && isProfileLockedError(new Error(errorMessage)));
}

interface InternalPiperVoice { id: string; name: string; language: string; quality: string; modelPath: string; configPath: string; }
interface PublicPiperVoice { id: string; name: string; language: string; quality: string; }
interface PublicKokoroVoice { id: string; name: string; lang: string; gender: string; quality: string; isCustom: boolean; }

function getAvailableVoices(voicesDir: string): InternalPiperVoice[] {
  if (!fs.existsSync(voicesDir)) return [];
  const voices: InternalPiperVoice[] = [];
  for (const file of fs.readdirSync(voicesDir).filter(f => f.endsWith('.onnx'))) {
    const modelPath = path.join(voicesDir, file);
    const configPath = `${modelPath}.json`;
    const match = file.match(/^([^-]+)-([^-]+)-([^.]+)\.onnx$/);
    if (!match) continue;
    const [, language, name, quality] = match;
    voices.push({
      id: file.replace('.onnx', ''),
      name: name.charAt(0).toUpperCase() + name.slice(1),
      language: language.replace('_', '-'),
      quality,
      modelPath,
      configPath: fs.existsSync(configPath) ? configPath : '',
    });
  }
  return voices;
}

function toPublicPiperVoices(voices: InternalPiperVoice[]): PublicPiperVoice[] {
  return voices.map(({ id, name, language, quality }) => ({ id, name, language, quality }));
}

function resolveContainedVoicepackPath(profileRoot: string, voicepackName: string): string | null {
  if (!VALID_VOICEPACK_NAME.test(voicepackName)) return null;
  const voicepacksDir = path.join(profileRoot, 'out', 'voices', 'kokoro-voicepacks');
  if (!fs.existsSync(voicepacksDir)) return null;
  const candidatePath = path.resolve(voicepacksDir, `${voicepackName}.pt`);
  if (!isPathWithin(candidatePath, voicepacksDir) || !fs.existsSync(candidatePath)) {
    return null;
  }
  try {
    const realVoicepacksDir = fs.realpathSync(voicepacksDir);
    const realCandidatePath = fs.realpathSync(candidatePath);
    if (!isPathWithin(realCandidatePath, realVoicepacksDir) || realCandidatePath === realVoicepacksDir) {
      return null;
    }
    return realCandidatePath;
  } catch {
    return null;
  }
}

function loadKokoroVoices(rootDir: string, profileRoot?: string): PublicKokoroVoice[] {
  const kokoroDir = path.join(rootDir, 'external', 'kokoro');
  const voicesFile = path.join(kokoroDir, 'VOICES.md');
  const voices: PublicKokoroVoice[] = [];

  // Load built-in voices from VOICES.md
  if (fs.existsSync(voicesFile)) {
    const content = fs.readFileSync(voicesFile, 'utf-8');
    const lines = content.split('\n');
    for (const line of lines) {
      const match = line.match(/`([a-z_]+)`\s*-?\s*([^,]+),?\s*(Male|Female|Neutral)?,?\s*(High|Medium|Low)?/i);
      if (match) {
        const [, id, langInfo, gender, quality] = match;
        const displayName = id.trim().replace(/_/g, ' ').replace(/\b\w/g, l => l.toUpperCase());
        voices.push({
          id: id.trim(),
          name: displayName,
          lang: langInfo.trim(),
          gender: gender?.trim() || 'Neutral',
          quality: quality?.trim() || 'Medium',
          isCustom: false,
        });
      }
    }
  }

  // Load custom voicepacks from profile (strictly contained, logical IDs only)
  if (profileRoot) {
    const voicepacksDir = path.join(profileRoot, 'out', 'voices', 'kokoro-voicepacks');
    if (fs.existsSync(voicepacksDir)) {
      try {
        const files = fs.readdirSync(voicepacksDir);
        const voicepackFiles = files.filter(f => f.endsWith('.pt'));

        for (const file of voicepackFiles) {
          const voicepackName = file.slice(0, -3);
          if (!resolveContainedVoicepackPath(profileRoot, voicepackName)) continue;
          voices.push({
            id: `custom_${voicepackName}`,
            name: `Custom: ${voicepackName.charAt(0).toUpperCase() + voicepackName.slice(1)}`,
            lang: 'Custom Trained',
            gender: 'Custom',
            quality: 'User Trained',
            isCustom: true,
          });
        }
      } catch (error) {
        console.warn('[voice-settings] Failed to scan custom voicepacks:', error);
      }
    }
  }

  return voices;
}

type VoiceConfig = {
  tts: {
    provider: string;
    innerProvider?: string;
    speakInnerDialogue?: boolean;
    featureProviders?: TTSFeatureProviders;
    volume?: TTSVolumeConfig;
    robotVolumePercent?: number;
    outputTarget: 'local' | 'robot';
    speechDisabled?: boolean;
    piper: { binary: string; model: string; config: string; speakingRate: number; outputFormat: string; };
    kokoro?: {
      langCode: string; voice: string; speed: number; autoFallbackToPiper: boolean;
      useCustomVoicepack: boolean; customVoicepackPath?: string; normalizeCustomVoicepacks?: boolean;
    };
    kiolec?: {
      rootMidiQ2: number; tempoScaleQ6: number; tractScaleQ6: number;
      warmthTiltQ7: number; affectModulation: boolean; outputFormat?: string;
    };
    [key: string]: any;
  };
  stt: {
    provider: string;
    whisper: {
      language: string;
      server: { useServer: boolean; autoStart: boolean; };
      vad: { voiceThreshold: number; silenceDelay: number; minDuration: number; };
      [key: string]: any;
    };
    [key: string]: any;
  };
  cache: Record<string, any>;
  [key: string]: any;
};

function buildDefaultVoiceConfig(
  profileRoot: string | undefined, rootDir: string, voicesDir: string, defaultVoice?: InternalPiperVoice,
): VoiceConfig {
  const defaultBinary = path.join(rootDir, 'bin', 'piper', 'piper');
  const defaultModel = defaultVoice?.modelPath ?? path.join(voicesDir, 'en_US-lessac-medium.onnx');
  const defaultConfig = defaultVoice?.configPath ?? `${defaultModel}.json`;
  return {
    tts: {
      provider: 'piper', innerProvider: 'same', speakInnerDialogue: false,
      featureProviders: {}, volume: normalizeTTSVolumeConfig(undefined), robotVolumePercent: 90,
      outputTarget: 'local', speechDisabled: false,
      piper: { binary: defaultBinary, model: defaultModel, config: defaultConfig, speakingRate: 1.0, outputFormat: 'wav' },
      kokoro: { langCode: 'a', voice: 'af_heart', speed: 1.0, autoFallbackToPiper: true, useCustomVoicepack: false, normalizeCustomVoicepacks: true },
      kiolec: { rootMidiQ2: 100, tempoScaleQ6: 46, tractScaleQ6: 64, warmthTiltQ7: 70, affectModulation: true, outputFormat: 'wav' },
    },
    stt: {
      provider: 'whisper',
      whisper: { language: 'en', server: { useServer: true, autoStart: true }, vad: { voiceThreshold: 12, silenceDelay: 5000, minDuration: 500 } },
    },
    cache: { enabled: true, directory: profileRoot ? path.join(profileRoot, 'out', 'voice-cache') : '{PROFILE_DIR}/out/voice-cache', maxSizeMB: 500 },
  };
}

function normalizeVoiceConfig(
  rawConfig: Partial<VoiceConfig> | null,
  profileRoot: string | undefined,
  voicesDir: string,
  rootDir: string,
  voices: InternalPiperVoice[],
): VoiceConfig {
  const defaultVoice = voices.find(v => v.id === 'en_US-lessac-medium') ?? voices[0];
  const config: VoiceConfig = rawConfig
    ? (JSON.parse(JSON.stringify(rawConfig)) as VoiceConfig)
    : buildDefaultVoiceConfig(profileRoot, rootDir, voicesDir, defaultVoice);

  config.tts = config.tts ?? ({ provider: 'piper', innerProvider: 'same', outputTarget: 'local', piper: {} } as VoiceConfig['tts']);
  config.tts.provider = config.tts.provider === 'kokoro'
    ? 'kokoro'
    : config.tts.provider === 'kiolec'
      ? 'kiolec'
      : 'piper';
  config.tts.innerProvider = isSupportedTTSInnerProvider(config.tts.innerProvider)
    ? config.tts.innerProvider
    : 'same';
  if (config.tts.outputTarget !== 'robot' && config.tts.outputTarget !== 'local') {
    config.tts.outputTarget = 'local';
  }
  if (typeof config.tts.speechDisabled !== 'boolean') {
    config.tts.speechDisabled = false;
  }
  config.tts.featureProviders = normalizeTTSFeatureProviders(config.tts.featureProviders);
  config.tts.volume = normalizeTTSVolumeConfig(config.tts.volume, config.tts.robotVolumePercent);
  config.tts.robotVolumePercent = config.tts.volume.robotPercent;

  config.tts.piper = config.tts.piper ?? ({} as VoiceConfig['tts']['piper']);
  const defaultBinary = path.join(rootDir, 'bin', 'piper', 'piper');
  const defaultModel = (defaultVoice?.modelPath && fs.existsSync(defaultVoice.modelPath))
    ? defaultVoice.modelPath
    : path.join(voicesDir, 'en_US-lessac-medium.onnx');
  const defaultConfig = (defaultVoice?.configPath && fs.existsSync(defaultVoice.configPath))
    ? defaultVoice.configPath
    : `${defaultModel}.json`;

  if (!config.tts.piper.binary || !fs.existsSync(config.tts.piper.binary)) {
    config.tts.piper.binary = defaultBinary;
  }

  if (
    !config.tts.piper.model
    || (config.tts.piper.model.includes(path.sep) && !fs.existsSync(config.tts.piper.model))
    || config.tts.piper.model.includes(`${path.sep}profiles${path.sep}`)
  ) {
    config.tts.piper.model = defaultModel;
  }

  if (
    !config.tts.piper.config
    || !fs.existsSync(config.tts.piper.config)
    || config.tts.piper.config.includes(`${path.sep}profiles${path.sep}`)
  ) {
    config.tts.piper.config = defaultConfig;
  }

  if (typeof config.tts.piper.speakingRate !== 'number' || !Number.isFinite(config.tts.piper.speakingRate)) {
    config.tts.piper.speakingRate = 1.0;
  }

  if (!config.tts.piper.outputFormat) {
    config.tts.piper.outputFormat = 'wav';
  }

  // Ensure Kokoro config exists and strip stale system-level keys
  if (!config.tts.kokoro) {
    config.tts.kokoro = {
      langCode: 'a',
      voice: 'af_heart',
      speed: 1.0,
      autoFallbackToPiper: true,
      useCustomVoicepack: false,
      normalizeCustomVoicepacks: true,
    };
  }

  if (!config.tts.kokoro.langCode) {
    config.tts.kokoro.langCode = 'a';
  }
  if (!config.tts.kokoro.voice) {
    config.tts.kokoro.voice = 'af_heart';
  }
  config.tts.kokoro.speed = typeof config.tts.kokoro.speed === 'number' && Number.isFinite(config.tts.kokoro.speed)
    ? clamp(config.tts.kokoro.speed, 0.5, 2.0)
    : 1.0;
  config.tts.kokoro.autoFallbackToPiper = config.tts.kokoro.autoFallbackToPiper ?? true;
  config.tts.kokoro.useCustomVoicepack = config.tts.kokoro.useCustomVoicepack ?? false;
  config.tts.kokoro.normalizeCustomVoicepacks = config.tts.kokoro.normalizeCustomVoicepacks ?? true;
  const staleKokoroSettings = config.tts.kokoro as unknown as Record<string, unknown>;
  for (const key of ['device', 'server', 'splitPattern']) {
    delete staleKokoroSettings[key];
  }

  const rawKiolec = (config.tts.kiolec && typeof config.tts.kiolec === 'object' ? config.tts.kiolec : {}) as Record<string, unknown>;
  config.tts.kiolec = {
    rootMidiQ2: typeof rawKiolec.rootMidiQ2 === 'number' && Number.isFinite(rawKiolec.rootMidiQ2)
      ? Math.round(clamp(rawKiolec.rootMidiQ2, 0, 160))
      : 100,
    tempoScaleQ6: typeof rawKiolec.tempoScaleQ6 === 'number' && Number.isFinite(rawKiolec.tempoScaleQ6)
      ? Math.round(clamp(rawKiolec.tempoScaleQ6, 32, 128))
      : 46,
    tractScaleQ6: typeof rawKiolec.tractScaleQ6 === 'number' && Number.isFinite(rawKiolec.tractScaleQ6)
      ? Math.round(clamp(rawKiolec.tractScaleQ6, 51, 80)) : 64,
    warmthTiltQ7: typeof rawKiolec.warmthTiltQ7 === 'number' && Number.isFinite(rawKiolec.warmthTiltQ7)
      ? Math.round(clamp(rawKiolec.warmthTiltQ7, 0, 128))
      : 70,
    affectModulation: typeof rawKiolec.affectModulation === 'boolean' ? rawKiolec.affectModulation : true,
    outputFormat: 'wav',
  };

  config.cache = config.cache ?? {
    enabled: true,
    directory: profileRoot
      ? path.join(profileRoot, 'out', 'voice-cache')
      : '{PROFILE_DIR}/out/voice-cache',
    maxSizeMB: 500,
  };
  if (!config.cache.directory) {
    config.cache.directory = profileRoot
      ? path.join(profileRoot, 'out', 'voice-cache')
      : '{PROFILE_DIR}/out/voice-cache';
  }

  // Normalize profile STT config and strip dead / machine-level keys
  const rawStt = (config.stt && typeof config.stt === 'object' ? config.stt : {}) as Record<string, any>;
  const rawWhisper = (rawStt.whisper && typeof rawStt.whisper === 'object' ? rawStt.whisper : {}) as Record<string, any>;
  const rawServer = (rawWhisper.server && typeof rawWhisper.server === 'object' ? rawWhisper.server : {}) as Record<string, any>;
  const rawVad = (rawWhisper.vad && typeof rawWhisper.vad === 'object' ? rawWhisper.vad : {}) as Record<string, any>;

  config.stt = {
    provider: 'whisper',
    whisper: {
      language: typeof rawWhisper.language === 'string' && rawWhisper.language.trim() ? rawWhisper.language.trim() : 'en',
      server: {
        useServer: typeof rawServer.useServer === 'boolean' ? rawServer.useServer : true,
        autoStart: true,
      },
      vad: {
        voiceThreshold: typeof rawVad.voiceThreshold === 'number' && Number.isFinite(rawVad.voiceThreshold)
          ? clamp(rawVad.voiceThreshold, 0, 100)
          : 12,
        silenceDelay: typeof rawVad.silenceDelay === 'number' && Number.isFinite(rawVad.silenceDelay)
          ? clamp(rawVad.silenceDelay, 1000, 30000)
          : 5000,
        minDuration: typeof rawVad.minDuration === 'number' && Number.isFinite(rawVad.minDuration)
          ? clamp(rawVad.minDuration, 100, 5000)
          : 500,
      },
    },
  };

  return config;
}

function readGlobalVoiceConfig(): Partial<VoiceConfig> | null {
  try {
    const globalPath = path.join(systemPaths.etc, 'voice.json');
    if (!fs.existsSync(globalPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(globalPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Partial<VoiceConfig>
      : null;
  } catch {
    return null;
  }
}

type LoadProfileConfigResult =
  | { ok: true; config: VoiceConfig; profileRoot: string }
  | { ok: false; status: number; error: string };

function loadProfileVoiceConfig(
  username: string,
  voicesDir: string,
  rootDir: string,
  voices: InternalPiperVoice[],
): LoadProfileConfigResult {
  const storageResult = storageClient.getProfileRoot(username);
  if (!storageResult.success || !storageResult.profileRoot) {
    if (isLockedStorageError(storageResult.error)) {
      return { ok: false, status: 423, error: 'Profile is locked. Please unlock with your encryption password.' };
    }
    return { ok: false, status: 500, error: 'Failed to resolve profile storage' };
  }
  const profileRoot = storageResult.profileRoot;

  const readResult = storageClient.readSync({
    username,
    category: 'config',
    subcategory: 'etc',
    relativePath: 'voice.json',
    encoding: 'utf8',
  });

  let rawConfig: Partial<VoiceConfig> | null = null;
  if (readResult.success && typeof readResult.data === 'string') {
    try {
      const parsed = JSON.parse(readResult.data);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        rawConfig = parsed as Partial<VoiceConfig>;
      }
    } catch (error) {
      console.warn('[voice-settings] Invalid voice config JSON, using defaults:', error);
    }
  } else if (!readResult.success) {
    if (isLockedStorageError(readResult.error)) {
      return { ok: false, status: 423, error: 'Profile is locked. Please unlock with your encryption password.' };
    }
    if (!readResult.error?.includes('File not found')) {
      console.error('[voice-settings] Failed to read profile voice config:', readResult.error);
      return { ok: false, status: 500, error: 'Failed to load voice settings' };
    }
  }

  return {
    ok: true,
    profileRoot,
    config: normalizeVoiceConfig(rawConfig, profileRoot, voicesDir, rootDir, voices),
  };
}

function extractPiperVoiceId(modelValue: unknown, fallbackId: string): string {
  if (typeof modelValue !== 'string' || !modelValue.trim()) return fallbackId;
  const base = path.basename(modelValue.trim(), '.onnx');
  return isValidLogicalVoiceId(base) ? base : fallbackId;
}

/**
 * GET: Return available voices and current settings (strictly read-only, no host paths)
 */
export async function handleGetVoiceSettings(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { user } = req;

  if (!user?.isAuthenticated) {
    return errorResponse('Authentication required', 401);
  }

  try {
    const voicesDir = systemPaths.voiceModels;
    const rootDir = systemPaths.root;
    const voices = getAvailableVoices(voicesDir);
    const defaultVoiceId = (voices.find(v => v.id === 'en_US-lessac-medium') ?? voices[0])?.id ?? 'en_US-lessac-medium';

    let config: VoiceConfig;
    let profileRoot: string | undefined;

    if (user.role === 'guest') {
      // Guest sessions receive a read-only default view without touching profiles/guest on disk.
      config = normalizeVoiceConfig(readGlobalVoiceConfig(), undefined, voicesDir, rootDir, voices);
    } else {
      const loaded = loadProfileVoiceConfig(user.username, voicesDir, rootDir, voices);
      if (!loaded.ok) {
        return errorResponse(loaded.error, loaded.status);
      }
      config = loaded.config;
      profileRoot = loaded.profileRoot;
    }

    const currentVoiceId = extractPiperVoiceId(config.tts.piper.model, defaultVoiceId);
    const providerForUI = config.tts.provider;
    const kokoroVoices = loadKokoroVoices(rootDir, profileRoot);
    const customVoicepacks = kokoroVoices
      .filter(voice => voice.isCustom)
      .map(({ id, name }) => ({ id, name }));

    // Settings reads are observational only. Persistent process lifecycle is
    // owned by the voice server manager and etc/voice-servers.json, never by a profile GET.
    const whisperStatus = await getVoiceServiceStatus('whisper');
    const useWhisperServer = config.stt?.whisper?.server?.useServer ?? true;
    const whisperServerStatus = !useWhisperServer
      ? 'disabled'
      : whisperStatus.readiness === 'ready'
        ? 'running'
        : whisperStatus.readiness;

    const kokoroStatus = await getVoiceServiceStatus('kokoro');
    const kokoroSystemConfig = getVoiceServiceConfig('kokoro');
    const whisperSystemConfig = getVoiceServiceConfig('whisper');

    return successResponse({
      systemVoiceControl: {
        canConfigureDevices: user.role === 'owner',
        kokoroDeviceLockedByEnvironment: isVoiceServiceDeviceEnvironmentControlled('kokoro'),
        whisperDeviceLockedByEnvironment: isVoiceServiceDeviceEnvironmentControlled('whisper'),
        kokoroActiveDevice: kokoroStatus.health?.device ?? null,
        kokoroFallbackReason: kokoroStatus.health?.fallback_reason ?? null,
      },
      provider: providerForUI,
      innerProvider: config.tts.innerProvider ?? 'same',
      speakInnerDialogue: config.tts.speakInnerDialogue === true,
      featureProviders: config.tts.featureProviders ?? {},
      volume: config.tts.volume ?? normalizeTTSVolumeConfig(undefined, config.tts.robotVolumePercent),
      robotVolumePercent: config.tts.volume?.robotPercent ?? config.tts.robotVolumePercent ?? 90,
      outputTarget: config.tts.outputTarget,
      speechDisabled: config.tts.speechDisabled === true,
      piper: {
        voices: toPublicPiperVoices(voices),
        currentVoice: currentVoiceId,
        voiceId: currentVoiceId,
        speakingRate: config.tts.piper.speakingRate || 1.0,
      },
      kokoro: {
        langCode: config.tts.kokoro?.langCode || 'a',
        voice: config.tts.kokoro?.useCustomVoicepack
          ? `custom_${config.tts.kokoro.voice || 'default'}`
          : (config.tts.kokoro?.voice || 'af_heart'),
        speed: config.tts.kokoro?.speed || 1.0,
        autoFallbackToPiper: config.tts.kokoro?.autoFallbackToPiper ?? true,
        useCustomVoicepack: config.tts.kokoro?.useCustomVoicepack ?? false,
        normalizeCustomVoicepacks: config.tts.kokoro?.normalizeCustomVoicepacks ?? true,
        device: kokoroSystemConfig.device,
        voices: kokoroVoices,
        customVoicepacks,
      },
      kiolec: {
        rootMidiQ2: config.tts.kiolec?.rootMidiQ2 ?? 100,
        tempoScaleQ6: config.tts.kiolec?.tempoScaleQ6 ?? 46,
        tractScaleQ6: config.tts.kiolec?.tractScaleQ6 ?? 64,
        warmthTiltQ7: config.tts.kiolec?.warmthTiltQ7 ?? 70,
        affectModulation: config.tts.kiolec?.affectModulation ?? true,
      },
      stt: {
        model: whisperSystemConfig.model || 'base.en',
        device: whisperSystemConfig.device,
        computeType: whisperSystemConfig.computeType || 'int8',
        language: config.stt?.whisper?.language || 'en',
        useServer: useWhisperServer,
        serverStatus: whisperServerStatus,
        vad: {
          voiceThreshold: config.stt?.whisper?.vad?.voiceThreshold ?? 12,
          silenceDelay: config.stt?.whisper?.vad?.silenceDelay ?? 5000,
          minDuration: config.stt?.whisper?.vad?.minDuration ?? 500,
        },
      },
    });
  } catch (error) {
    console.error('[voice-settings] Error loading settings:', error);
    return errorResponse('Failed to load voice settings', 500);
  }
}

export async function handleSaveVoiceSettings(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { user } = req;

  if (!user?.isAuthenticated) {
    return errorResponse('Authentication required', 401);
  }

  if (user.role === 'guest') {
    return errorResponse('Guest sessions cannot modify voice settings', 403);
  }

  try {
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as Record<string, any>;
    const ttsInput = body.tts && typeof body.tts === 'object' ? body.tts as Record<string, any> : undefined;
    const provider = body.provider ?? ttsInput?.provider;
    const innerProvider = body.innerProvider ?? ttsInput?.innerProvider;
    const speakInnerDialogue = body.speakInnerDialogue ?? ttsInput?.speakInnerDialogue;
    const featureProvidersRaw = body.featureProviders ?? ttsInput?.featureProviders;
    const volumeRaw = body.volume ?? ttsInput?.volume;
    const robotVolumePercentRaw = body.robotVolumePercent ?? ttsInput?.robotVolumePercent;
    const outputTarget = body.outputTarget ?? ttsInput?.outputTarget;
    const speechDisabled = body.speechDisabled ?? ttsInput?.speechDisabled;
    const piper = body.piper ?? ttsInput?.piper;
    const kokoro = body.kokoro ?? ttsInput?.kokoro;
    const kiolec = body.kiolec ?? ttsInput?.kiolec;
    const stt = body.stt;

    const requestedKokoroDevice = kokoro?.device;
    const requestedWhisperDevice = stt?.device;
    if (requestedKokoroDevice !== undefined && requestedKokoroDevice !== 'cpu' && requestedKokoroDevice !== 'cuda' && requestedKokoroDevice !== 'auto') {
      return errorResponse('Kokoro device must be cpu, cuda, or auto', 400);
    }
    if (requestedWhisperDevice !== undefined && requestedWhisperDevice !== 'cpu' && requestedWhisperDevice !== 'cuda' && requestedWhisperDevice !== 'auto') {
      return errorResponse('Whisper device must be cpu, cuda, or auto', 400);
    }

    const currentKokoroDevice = getVoiceServiceConfig('kokoro').device;
    const currentWhisperDevice = getVoiceServiceConfig('whisper').device;
    const kokoroDeviceChanged = requestedKokoroDevice !== undefined && requestedKokoroDevice !== currentKokoroDevice;
    const whisperDeviceChanged = requestedWhisperDevice !== undefined && requestedWhisperDevice !== currentWhisperDevice;
    if ((kokoroDeviceChanged || whisperDeviceChanged) && user.role !== 'owner') {
      return errorResponse('Only the installation owner can change voice service processing devices', 403);
    }
    if (kokoroDeviceChanged && isVoiceServiceDeviceEnvironmentControlled('kokoro')) {
      return errorResponse('Kokoro device is controlled by MH_KOKORO_DEVICE and cannot be changed here', 409);
    }
    if (whisperDeviceChanged && isVoiceServiceDeviceEnvironmentControlled('whisper')) {
      return errorResponse('Whisper device is controlled by MH_WHISPER_DEVICE and cannot be changed here', 409);
    }

    if (provider !== undefined && !isSupportedTTSProvider(provider)) {
      return errorResponse('Unsupported TTS provider', 400);
    }
    if (innerProvider !== undefined && !isSupportedTTSInnerProvider(innerProvider)) {
      return errorResponse('Unsupported TTS innerProvider', 400);
    }
    if (outputTarget !== undefined && outputTarget !== 'local' && outputTarget !== 'robot') {
      return errorResponse('outputTarget must be "local" or "robot"', 400);
    }
    if (speechDisabled !== undefined && typeof speechDisabled !== 'boolean') {
      return errorResponse('speechDisabled must be boolean', 400);
    }
    if (speakInnerDialogue !== undefined && typeof speakInnerDialogue !== 'boolean') {
      return errorResponse('speakInnerDialogue must be boolean', 400);
    }
    const parsedFeatureProviders = parseOptionalTTSFeatureProviders(featureProvidersRaw);
    if (parsedFeatureProviders === null) {
      return errorResponse('Invalid TTS featureProviders configuration', 400);
    }
    const parsedVolume = parseOptionalTTSVolumeConfig(volumeRaw);
    if (parsedVolume === null) {
      return errorResponse('Invalid TTS volume configuration', 400);
    }
    if (
      robotVolumePercentRaw !== undefined
      && (typeof robotVolumePercentRaw !== 'number'
        || !Number.isFinite(robotVolumePercentRaw)
        || robotVolumePercentRaw < 1
        || robotVolumePercentRaw > 100)
    ) {
      return errorResponse('robotVolumePercent must be a number between 1 and 100', 400);
    }

    // Reject direct customVoicepackPath injection from request bodies
    if (
      (kokoro && typeof kokoro === 'object' && 'customVoicepackPath' in kokoro && kokoro.customVoicepackPath !== undefined)
      || (ttsInput?.kokoro && typeof ttsInput.kokoro === 'object' && 'customVoicepackPath' in ttsInput.kokoro && ttsInput.kokoro.customVoicepackPath !== undefined)
    ) {
      return errorResponse('Direct customVoicepackPath is not allowed; select a custom voice by ID', 400);
    }

    const voicesDir = systemPaths.voiceModels;
    const rootDir = systemPaths.root;
    const voices = getAvailableVoices(voicesDir);

    const loaded = loadProfileVoiceConfig(user.username, voicesDir, rootDir, voices);
    if (!loaded.ok) {
      return errorResponse(loaded.error, loaded.status);
    }
    const { config, profileRoot } = loaded;
    const previousTts: TTSRoutingSettingsLike = {
      provider: config.tts.provider,
      innerProvider: config.tts.innerProvider,
      speakInnerDialogue: config.tts.speakInnerDialogue,
      featureProviders: config.tts.featureProviders ? { ...config.tts.featureProviders } : undefined,
    };

    // Update the selected provider and speech output preferences
    if (provider) {
      config.tts.provider = provider;
    }
    if (innerProvider !== undefined) {
      config.tts.innerProvider = innerProvider;
    }
    if (typeof speakInnerDialogue === 'boolean') {
      config.tts.speakInnerDialogue = speakInnerDialogue;
    }
    if (parsedFeatureProviders !== undefined) {
      const mergedFeatures: Record<string, any> = {
        ...(config.tts.featureProviders ?? {}),
        ...parsedFeatureProviders,
      };
      if (parsedFeatureProviders.conversation && isSupportedTTSProvider(parsedFeatureProviders.conversation) && !provider) {
        config.tts.provider = parsedFeatureProviders.conversation;
      }
      config.tts.featureProviders = normalizeTTSFeatureProviders(mergedFeatures);
    }
    if (parsedVolume !== undefined || robotVolumePercentRaw !== undefined) {
      const nextVol = normalizeTTSVolumeConfig(
        {
          ...(config.tts.volume ?? {}),
          ...(parsedVolume ?? {}),
          ...(parsedVolume?.robotPercent === undefined && typeof robotVolumePercentRaw === 'number'
            ? { robotPercent: robotVolumePercentRaw }
            : {}),
        },
        config.tts.robotVolumePercent,
      );
      config.tts.volume = nextVol;
      config.tts.robotVolumePercent = nextVol.robotPercent;
    }
    if (outputTarget === 'local' || outputTarget === 'robot') {
      config.tts.outputTarget = outputTarget;
    }
    if (typeof speechDisabled === 'boolean') {
      config.tts.speechDisabled = speechDisabled;
    }

    // Update Piper settings
    if (piper && typeof piper === 'object') {
      config.tts.piper = config.tts.piper || ({} as VoiceConfig['tts']['piper']);

      const requestedPiperVoice = piper.currentVoice ?? piper.voiceId ?? piper.model;
      if (requestedPiperVoice !== undefined) {
        if (!isValidLogicalVoiceId(requestedPiperVoice)) {
          return errorResponse('Invalid Piper voice ID', 400);
        }
        const selectedVoice = voices.find(v => v.id === requestedPiperVoice);
        if (selectedVoice) {
          config.tts.piper.model = selectedVoice.modelPath;
          config.tts.piper.config = selectedVoice.configPath;
        } else if (voices.length > 0) {
          return errorResponse('Unknown Piper voice ID', 400);
        } else {
          const safeModelPath = path.join(voicesDir, `${requestedPiperVoice}.onnx`);
          config.tts.piper.model = safeModelPath;
          config.tts.piper.config = `${safeModelPath}.json`;
        }
      }

      if (piper.speakingRate !== undefined) {
        if (typeof piper.speakingRate !== 'number' || !Number.isFinite(piper.speakingRate) || piper.speakingRate <= 0) {
          return errorResponse('Piper speakingRate must be a finite positive number', 400);
        }
        config.tts.piper.speakingRate = clamp(piper.speakingRate, 0.5, 2.0);
      }
    }

    // Update Kokoro settings
    if (kokoro && typeof kokoro === 'object') {
      config.tts.kokoro = config.tts.kokoro || ({} as NonNullable<VoiceConfig['tts']['kokoro']>);
      const kokoroConfig = config.tts.kokoro;

      if (kokoro.langCode !== undefined) {
        if (typeof kokoro.langCode !== 'string' || !VALID_LANG_CODE.test(kokoro.langCode)) {
          return errorResponse('Invalid Kokoro langCode', 400);
        }
        kokoroConfig.langCode = kokoro.langCode;
      }

      // Handle voice selection (detect custom voicepacks)
      if (kokoro.voice !== undefined) {
        if (typeof kokoro.voice !== 'string' || !kokoro.voice.trim()) {
          return errorResponse('Invalid Kokoro voice', 400);
        }
        if (kokoro.voice.startsWith('custom_')) {
          const voicepackName = kokoro.voice.slice('custom_'.length);
          if (!VALID_VOICEPACK_NAME.test(voicepackName)) {
            return errorResponse('Invalid custom voicepack ID', 400);
          }
          const voicepackPath = resolveContainedVoicepackPath(profileRoot, voicepackName);
          if (!voicepackPath) {
            return errorResponse('Custom voicepack not found or outside profile directory', 400);
          }
          kokoroConfig.useCustomVoicepack = true;
          kokoroConfig.customVoicepackPath = voicepackPath;
          kokoroConfig.voice = voicepackName;
        } else {
          if (!VALID_VOICEPACK_NAME.test(kokoro.voice)) {
            return errorResponse('Invalid Kokoro voice ID', 400);
          }
          kokoroConfig.voice = kokoro.voice;
          kokoroConfig.useCustomVoicepack = false;
        }
      } else if (kokoro.useCustomVoicepack === true) {
        const existingName = kokoroConfig.voice;
        const voicepackPath = typeof existingName === 'string'
          ? resolveContainedVoicepackPath(profileRoot, existingName)
          : null;
        if (!voicepackPath) {
          return errorResponse('Custom voicepack not found or outside profile directory', 400);
        }
        kokoroConfig.useCustomVoicepack = true;
        kokoroConfig.customVoicepackPath = voicepackPath;
      } else if (kokoro.useCustomVoicepack === false) {
        kokoroConfig.useCustomVoicepack = false;
      }

      if (kokoro.speed !== undefined) {
        const parsedSpeed = typeof kokoro.speed === 'number' ? kokoro.speed : Number(kokoro.speed);
        if (!Number.isFinite(parsedSpeed) || parsedSpeed <= 0) {
          return errorResponse('Kokoro speed must be a finite positive number', 400);
        }
        kokoroConfig.speed = clamp(parsedSpeed, 0.5, 2.0);
      }
      if (typeof kokoro.autoFallbackToPiper === 'boolean') {
        kokoroConfig.autoFallbackToPiper = kokoro.autoFallbackToPiper;
      }
      if (typeof kokoro.normalizeCustomVoicepacks === 'boolean') {
        kokoroConfig.normalizeCustomVoicepacks = kokoro.normalizeCustomVoicepacks;
      }
    }

    // Update Kiolec settings
    if (kiolec && typeof kiolec === 'object') {
      const kiolecCfg = config.tts.kiolec || {
        rootMidiQ2: 100,
        tempoScaleQ6: 46,
        tractScaleQ6: 64,
        warmthTiltQ7: 70,
        affectModulation: true,
        outputFormat: 'wav',
      };
      const tuning = parseOptionalKiolecOverrides(kiolec);
      if (!tuning || tuning.facePreset !== undefined) return errorResponse('Invalid Kiolec settings', 400);
      Object.assign(kiolecCfg, tuning);
      config.tts.kiolec = kiolecCfg;
    }

    // Update STT (Whisper) profile preferences (machine-level settings live in etc/voice-servers.json)
    if (stt && typeof stt === 'object') {
      const whisperInput = stt.whisper && typeof stt.whisper === 'object' ? stt.whisper : undefined;
      const requestedLanguage = stt.language ?? whisperInput?.language;
      if (requestedLanguage !== undefined) {
        if (typeof requestedLanguage !== 'string' || !VALID_LANG_CODE.test(requestedLanguage)) {
          return errorResponse('Invalid STT language', 400);
        }
        config.stt.whisper.language = requestedLanguage;
      }

      const requestedUseServer = stt.useServer ?? whisperInput?.server?.useServer;
      if (typeof requestedUseServer === 'boolean') {
        config.stt.whisper.server.useServer = requestedUseServer;
      }
      config.stt.whisper.server = {
        useServer: config.stt.whisper.server.useServer,
        autoStart: true,
      };

      const vadInput = stt.vad ?? whisperInput?.vad;
      if (vadInput && typeof vadInput === 'object') {
        if (typeof vadInput.voiceThreshold === 'number' && Number.isFinite(vadInput.voiceThreshold)) {
          config.stt.whisper.vad.voiceThreshold = clamp(vadInput.voiceThreshold, 0, 100);
        }
        if (typeof vadInput.silenceDelay === 'number' && Number.isFinite(vadInput.silenceDelay)) {
          config.stt.whisper.vad.silenceDelay = clamp(vadInput.silenceDelay, 1000, 30000);
        }
        if (typeof vadInput.minDuration === 'number' && Number.isFinite(vadInput.minDuration)) {
          config.stt.whisper.vad.minDuration = clamp(vadInput.minDuration, 100, 5000);
        }
      }
    }

    // Save configuration through AES-256-aware atomic storage client
    const writeResult = storageClient.writeSync({
      username: user.username,
      category: 'config',
      subcategory: 'etc',
      relativePath: 'voice.json',
      data: JSON.stringify(config, null, 2),
      encoding: 'utf8',
    });

    if (!writeResult.success) {
      if (isLockedStorageError(writeResult.error)) {
        return errorResponse('Profile is locked. Please unlock with your encryption password.', 423);
      }
      console.error('[voice-settings] Failed to write voice config:', writeResult.error);
      return errorResponse('Failed to save voice settings', 500);
    }

    // Handle owner-only system voice service orchestration
    try {
      let kokoroRestarted = false;
      let whisperRestarted = false;
      if (user.role === 'owner') {
        if (requestedKokoroDevice !== undefined) {
          const update = await updateVoiceServiceDevice('kokoro', requestedKokoroDevice);
          kokoroRestarted = update.restarted;
        }
        if (requestedWhisperDevice !== undefined) {
          const update = await updateVoiceServiceDevice('whisper', requestedWhisperDevice);
          whisperRestarted = update.restarted;
        }
        await syncTTSBackends(previousTts, {
          provider: config.tts.provider,
          innerProvider: config.tts.innerProvider,
          speakInnerDialogue: config.tts.speakInnerDialogue,
          featureProviders: config.tts.featureProviders,
        });
      }

      const responseProvider = config.tts.provider;
      const restartedServices = [
        kokoroRestarted ? 'Kokoro' : undefined,
        whisperRestarted ? 'Whisper' : undefined,
      ].filter(Boolean);
      const deviceMessage = restartedServices.length > 0
        ? ` ${restartedServices.join(' and ')} restarted with the selected processing device setting.`
        : '';
      const appliedKokoroConfig = getVoiceServiceConfig('kokoro');
      const appliedWhisperConfig = getVoiceServiceConfig('whisper');
      const appliedKokoroStatus = await getVoiceServiceStatus('kokoro');
      return successResponse({
        success: true,
        provider: responseProvider,
        innerProvider: config.tts.innerProvider ?? 'same',
        featureProviders: config.tts.featureProviders ?? {},
        volume: config.tts.volume,
        robotVolumePercent: config.tts.robotVolumePercent,
        kokoroDevice: appliedKokoroConfig.device,
        kokoroActiveDevice: appliedKokoroStatus.health?.device ?? null,
        kokoroFallbackReason: appliedKokoroStatus.health?.fallback_reason ?? null,
        whisperDevice: appliedWhisperConfig.device,
        whisperComputeType: appliedWhisperConfig.computeType,
        message: `Voice settings saved.${deviceMessage}`,
      });
    } catch (serviceError) {
      // Profile preferences were saved, but the requested system service change failed.
      console.error('[voice-settings] Service orchestration failed:', serviceError);
      return {
        status: 500,
        data: {
          success: false,
          error: 'Voice preferences were saved, but the system voice service change failed.',
          provider: config.tts.provider,
        },
      };
    }
  } catch (error) {
    console.error('[voice-settings] Error saving settings:', error);
    return errorResponse('Failed to save voice settings', 500);
  }
}

async function syncTTSBackends(
  previous: TTSRoutingSettingsLike,
  next: TTSRoutingSettingsLike,
): Promise<void> {
  // Require the external Kokoro daemon iff any active feature or dialogue lane resolves to kokoro.
  const prevNeedsKokoro = ttsSettingsRequireExternalDaemon(previous, 'kokoro');
  const nextNeedsKokoro = ttsSettingsRequireExternalDaemon(next, 'kokoro');
  if (prevNeedsKokoro === nextNeedsKokoro) return;
  if (nextNeedsKokoro) {
    await ensureVoiceServiceRunning('kokoro');
    console.log('[voice-settings] Enabled Kokoro daemon for active TTS lane');
  }
}
