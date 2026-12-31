/**
 * Text-to-Speech Service (Refactored with Provider Architecture)
 * Supports Piper and Kokoro TTS providers.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, systemPaths, getProfilePaths } from '../storage/path-builder.js';
import { getUserContext } from '../storage/context.js';
import { storageClient } from '../storage/storage-client.js';
import { audit } from '../system/audit.js';
import { PiperService } from './providers/piper-service.js';
import { createLogger } from '../system/logger.js';
const log = createLogger('tts');
import { KokoroService } from './providers/kokoro-service.js';
import { KiolecService } from './providers/kiolec-service.js';
import {
  DEFAULT_TTS_VOLUME_CONFIG, TTS_FEATURE_KEYS, TTS_PROVIDER_CAPABILITIES,
  computeBrowserSpeechGain, computeRobotSpeechVolume, getProviderVolumePercent,
  getTTSProviderCapabilities, isInnerTTSFeature, isSupportedTTSFeatureKey,
  isSupportedTTSFeatureSelection, isSupportedTTSInnerProvider, isSupportedTTSProvider,
  normalizeTTSFeatureProviders, normalizeTTSVolumeConfig, parseOptionalTTSFeatureProviders,
  parseOptionalTTSVolumeConfig, resolveActiveTTSProviders, resolveEffectiveTTSProvider,
  resolveFeatureTTSRoute, resolveTTSFeatureKey, ttsSettingsRequireExternalDaemon,
  type CacheConfig, type ITextToSpeechService, type ITTSService, type KiolecConfig,
  type KokoroConfig, type PiperConfig, type TTSAffectScalars, type TTSConfig,
  type TTSDialogueMode, type TTSFeatureKey, type TTSFeatureProviders, type TTSFeatureSelection,
  type TTSInnerProvider, type TTSProvider, type TTSProviderCapabilities,
  type TTSRobotSpeechChunk, type TTSStatus, type TTSStreamChunk, type TTSSynthesizeOptions,
  type TTSVolumeConfig,
} from './interface.js';
import { normalizeSpeechText } from './text-normalizer.js';

export {
  DEFAULT_TTS_VOLUME_CONFIG, TTS_FEATURE_KEYS, TTS_PROVIDER_CAPABILITIES,
  computeBrowserSpeechGain, computeRobotSpeechVolume, getProviderVolumePercent,
  getTTSProviderCapabilities, isInnerTTSFeature, isSupportedTTSFeatureKey,
  isSupportedTTSFeatureSelection, isSupportedTTSInnerProvider, isSupportedTTSProvider,
  normalizeTTSFeatureProviders, normalizeTTSVolumeConfig, parseOptionalTTSFeatureProviders,
  parseOptionalTTSVolumeConfig, resolveActiveTTSProviders, resolveEffectiveTTSProvider,
  resolveFeatureTTSRoute, resolveTTSFeatureKey, ttsSettingsRequireExternalDaemon,
  normalizeSpeechText, KiolecService,
};
export * from './kiolec-codec.js';
export * from './kiolec-synth.js';
export type {
  CacheConfig, ITextToSpeechService, ITTSService, KiolecConfig, KokoroConfig, PiperConfig,
  TTSAffectScalars, TTSConfig, TTSDialogueMode, TTSFeatureKey, TTSFeatureProviders,
  TTSFeatureSelection, TTSInnerProvider, TTSProvider, TTSProviderCapabilities,
  TTSRobotSpeechChunk, TTSStatus, TTSStreamChunk, TTSSynthesizeOptions, TTSVolumeConfig,
};

interface VoiceConfig {
  tts: TTSConfig;
  cache: CacheConfig;
  [key: string]: any;
}

interface ProfileTarget {
  profileUsername?: string;
  profilePaths: ReturnType<typeof getProfilePaths> | null;
}

function isAuthenticatedProfileUsername(username?: string): username is string {
  return Boolean(username && username !== 'anonymous' && username !== 'guest');
}

function resolveProfileTarget(explicitUsername?: string): ProfileTarget {
  const userContext = getUserContext();
  if (explicitUsername && explicitUsername !== 'anonymous') {
    if (userContext?.profilePaths && explicitUsername === userContext.username) {
      const profileUsername = userContext.activeProfile && userContext.role !== 'owner'
        ? userContext.activeProfile
        : userContext.username;
      return {
        profileUsername: isAuthenticatedProfileUsername(profileUsername) ? profileUsername : undefined,
        profilePaths: userContext.profilePaths,
      };
    }
    if (isAuthenticatedProfileUsername(explicitUsername)) {
      return {
        profileUsername: explicitUsername,
        profilePaths: getProfilePaths(explicitUsername),
      };
    }
    return { profileUsername: undefined, profilePaths: null };
  }

  if (userContext?.profilePaths) {
    const profileUsername = userContext.activeProfile && userContext.role !== 'owner'
      ? userContext.activeProfile
      : userContext.username;
    return {
      profileUsername: isAuthenticatedProfileUsername(profileUsername) ? profileUsername : undefined,
      profilePaths: userContext.profilePaths,
    };
  }

  return { profileUsername: undefined, profilePaths: null };
}

function parseVoiceConfigDocument(raw: string, sourceLabel: string): Partial<VoiceConfig> {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Expected a configuration object');
    }
    return parsed as Partial<VoiceConfig>;
  } catch (error) {
    throw new Error(`Invalid voice configuration at ${sourceLabel}: ${(error as Error).message}`, { cause: error });
  }
}

/** Read an explicitly configured document; absence does not create defaults. */
function readVoiceConfig(configPath: string): Partial<VoiceConfig> | null {
  if (!fs.existsSync(configPath)) return null;
  try {
    return parseVoiceConfigDocument(fs.readFileSync(configPath, 'utf-8'), configPath);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('Invalid voice configuration')) {
      throw error;
    }
    throw new Error(`Invalid voice configuration at ${configPath}: ${(error as Error).message}`, { cause: error });
  }
}

function readProfileVoiceConfig(profileUsername: string): Partial<VoiceConfig> | null {
  const read = storageClient.readSync({
    category: 'config',
    subcategory: 'etc',
    relativePath: 'voice.json',
    username: profileUsername,
    encoding: 'utf8',
  });
  if (!read.success) {
    if (read.error?.startsWith('File not found:')) {
      return null;
    }
    throw new Error(`Voice configuration unavailable for ${profileUsername}: ${read.error || 'Unknown storage error'}`);
  }
  return parseVoiceConfigDocument(
    String(read.data ?? ''),
    read.path || `profiles/${profileUsername}/etc/voice.json`,
  );
}

function validateCustomVoicepackPath(candidatePath: string, voicepacksDir: string): string {
  const allowedRoot = path.resolve(voicepacksDir);
  const normalizedCandidate = path.resolve(candidatePath);

  if (
    !normalizedCandidate.startsWith(allowedRoot + path.sep)
    || path.extname(normalizedCandidate).toLowerCase() !== '.pt'
  ) {
    throw new Error('SECURITY: Custom Kokoro voicepack path must be a .pt file inside the profile voicepacks directory.');
  }

  if (fs.existsSync(allowedRoot)) {
    const realRoot = fs.realpathSync(allowedRoot);
    let candidateExists = false;
    try {
      fs.lstatSync(normalizedCandidate);
      candidateExists = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    if (candidateExists) {
      let realCandidate: string;
      try {
        realCandidate = fs.realpathSync(normalizedCandidate);
      } catch {
        throw new Error('SECURITY: Custom Kokoro voicepack path must be a .pt file inside the profile voicepacks directory.');
      }
      if (
        !realCandidate.startsWith(realRoot + path.sep)
        || path.extname(realCandidate).toLowerCase() !== '.pt'
      ) {
        throw new Error('SECURITY: Custom Kokoro voicepack path must be a .pt file inside the profile voicepacks directory.');
      }
      return realCandidate;
    }

    // Even before the file exists, ensure no existing parent symlink escapes voicepacksDir.
    let parent = path.dirname(normalizedCandidate);
    while (parent.startsWith(allowedRoot + path.sep) && !fs.existsSync(parent)) {
      parent = path.dirname(parent);
    }
    if (fs.existsSync(parent)) {
      const realParent = fs.realpathSync(parent);
      if (realParent !== realRoot && !realParent.startsWith(realRoot + path.sep)) {
        throw new Error('SECURITY: Custom Kokoro voicepack path must be a .pt file inside the profile voicepacks directory.');
      }
    }
  }

  return normalizedCandidate;
}

/**
 * Profile voice preferences own synthesis configuration. Existing installation
 * defaults may supply omitted fields, but a complete profile stands alone.
 * Read fresh for each service so settings changes and profiles stay isolated.
 */
function loadUserConfig(username?: string): VoiceConfig {
  const target = resolveProfileTarget(username);
  const userConfig = target.profileUsername
    ? readProfileVoiceConfig(target.profileUsername)
    : (target.profilePaths?.voiceConfig ? readVoiceConfig(target.profilePaths.voiceConfig) : null);
  const globalConfig = readVoiceConfig(path.join(systemPaths.etc, 'voice.json'));
  if (!globalConfig && !userConfig) {
    throw new Error('Voice configuration not found. Configure speech in Voice Settings for this profile.');
  }

  const merged = {
    ...globalConfig,
    ...userConfig,
    tts: { ...globalConfig?.tts, ...userConfig?.tts },
    cache: { ...globalConfig?.cache, ...userConfig?.cache },
  } as VoiceConfig;
  for (const provider of ['piper', 'kokoro', 'kiolec'] as const) {
    const base = globalConfig?.tts?.[provider];
    const override = userConfig?.tts?.[provider];
    if (base || override) Object.assign(merged.tts, { [provider]: { ...base, ...override } });
  }
  if (globalConfig?.tts?.featureProviders || userConfig?.tts?.featureProviders) {
    merged.tts.featureProviders = {
      ...globalConfig?.tts?.featureProviders,
      ...userConfig?.tts?.featureProviders,
    };
  }
  if (globalConfig?.tts?.volume || userConfig?.tts?.volume) {
    merged.tts.volume = {
      ...globalConfig?.tts?.volume,
      ...userConfig?.tts?.volume,
    } as TTSVolumeConfig;
  }
  // Never allow an authenticated profile without an explicit cache directory to inherit
  // the shared installation root voice-cache.
  if (target.profilePaths && !userConfig?.cache?.directory && merged.cache && typeof merged.cache.enabled === 'boolean') {
    merged.cache.directory = path.join(target.profilePaths.root, 'out', 'voice-cache');
  }
  if (!merged.tts.provider) {
    throw new Error('Voice configuration is incomplete. Configure speech and its cache in Voice Settings.');
  }
  const activeProviders = resolveActiveTTSProviders(merged.tts);
  const requiresCache = Array.from(activeProviders).some(p => p !== 'kiolec');
  if (requiresCache && (
    typeof merged.cache.enabled !== 'boolean'
    || typeof merged.cache.directory !== 'string'
    || !merged.cache.directory
  )) {
    throw new Error('Voice configuration is incomplete. Configure speech and its cache in Voice Settings.');
  }
  if (!requiresCache && (typeof merged.cache.enabled !== 'boolean' || typeof merged.cache.directory !== 'string')) {
    merged.cache = { enabled: false, directory: '', maxSizeMB: 0 };
  }
  return merged;
}

/**
 * Resolve template variables in configuration paths
 * Handles {METAHUMAN_ROOT} and {PROFILE_DIR} based on explicit username or user context
 */
function resolveConfigPaths(rawConfig: VoiceConfig, username?: string): VoiceConfig {
  // Clone configuration before resolving profile-specific paths
  const resolved = JSON.parse(JSON.stringify(rawConfig));
  const target = resolveProfileTarget(username);

  log.debug(' resolveConfigPaths:', { username, profileUsername: target.profileUsername });

  // Resolve template variables in paths
  // IMPORTANT: Always use profilePaths from target resolution (explicit username wins over ambient context)
  const resolvePath = (maybePath: string | undefined): string | undefined => {
    if (!maybePath) return maybePath;

    let resolvedPath = maybePath;

    // FIRST: Detect and fix hardcoded profile paths (legacy configs)
    // Pattern: /path/to/metahuman/profiles/{username}/... should use storage router
    const profilePathMatch = resolvedPath.match(/\/profiles\/([^/]+)\//);
    if (profilePathMatch && target.profilePaths) {
      const relativePathMatch = resolvedPath.match(/\/profiles\/[^/]+\/(.+)/);
      if (relativePathMatch) {
        const relativePath = relativePathMatch[1];
        resolvedPath = path.join(target.profilePaths.root, relativePath);
        log.debug('Redirected hardcoded profile path to storage router:', {
          original: maybePath,
          resolved: resolvedPath
        });
        return resolvedPath;
      }
    }

    // Replace {METAHUMAN_ROOT} with actual root path
    resolvedPath = resolvedPath.replace(/\{METAHUMAN_ROOT\}/g, ROOT);

    // Replace {PROFILE_DIR} with user-specific profile directory
    if (resolvedPath.includes('{PROFILE_DIR}')) {
      if (target.profilePaths) {
        resolvedPath = resolvedPath.replace(/\{PROFILE_DIR\}/g, target.profilePaths.root);
      } else {
        // SECURITY: No silent fallback - throw error if no user context for profile paths
        // This prevents accidentally writing sensitive data to unencrypted locations
        throw new Error(
          'SECURITY: Cannot resolve {PROFILE_DIR} - no authenticated user context. ' +
          'Voice files require user authentication to ensure proper storage routing.'
        );
      }
    }

    // Convert relative paths to absolute
    if (!path.isAbsolute(resolvedPath)) {
      resolvedPath = path.resolve(ROOT, resolvedPath);
    }

    return resolvedPath;
  };

  // Resolve Piper paths
  if (resolved.tts?.piper) {
    resolved.tts.piper.binary = resolvePath(resolved.tts.piper.binary)!;
    resolved.tts.piper.model = resolvePath(resolved.tts.piper.model)!;
    resolved.tts.piper.config = resolved.tts.piper.config ? resolvePath(resolved.tts.piper.config)! : '';
  }

  // Resolve Kokoro paths ONLY when custom voicepack is enabled
  if (resolved.tts?.kokoro) {
    if (resolved.tts.kokoro.useCustomVoicepack === true) {
      if (!target.profilePaths) {
        throw new Error(
          'SECURITY: Cannot resolve custom Kokoro voicepack - no authenticated user context. ' +
          'Voice files require user authentication to ensure proper storage routing.'
        );
      }
      const resolvedVoicepack = resolvePath(resolved.tts.kokoro.customVoicepackPath);
      if (!resolvedVoicepack) {
        throw new Error('Custom Kokoro voicepack path is required when useCustomVoicepack is enabled.');
      }
      resolved.tts.kokoro.customVoicepackPath = validateCustomVoicepackPath(
        resolvedVoicepack,
        target.profilePaths.kokoroVoicepacks,
      );
    } else {
      resolved.tts.kokoro.customVoicepackPath = '';
    }
  }

  // Resolve cache path and prevent authenticated profiles from sharing root out/voice-cache
  if (resolved.cache) {
    if (!target.profilePaths && resolved.cache.directory?.includes('{PROFILE_DIR}')) {
      // Unauthenticated CLI synthesis (e.g. `mh kokoro test`) cannot target a
      // user profile cache directory and must not fall back to a shared cache.
      resolved.cache.enabled = false;
      resolved.cache.directory = '';
    } else {
      let resolvedCacheDir = resolvePath(resolved.cache.directory)!;
      const sharedRootCache = path.resolve(ROOT, 'out', 'voice-cache');
      if (target.profilePaths && path.resolve(resolvedCacheDir) === sharedRootCache) {
        resolvedCacheDir = path.join(target.profilePaths.root, 'out', 'voice-cache');
      }
      resolved.cache.directory = resolvedCacheDir;
      if (target.profileUsername) {
        resolved.cache.username = target.profileUsername;
      }
    }
  }

  return resolved;
}

function buildKokoroService(config: VoiceConfig): KokoroService {
  if (!config.tts.kokoro) {
    throw new Error('Kokoro not configured. Please install the addon via System Settings.');
  }
  const piperService = config.tts.kokoro.autoFallbackToPiper && config.tts.piper
    ? new PiperService(config.tts.piper, config.cache)
    : undefined;
  return new KokoroService(config.tts.kokoro, config.cache, piperService);
}

/**
 * Create capability-driven TTS service for the specified or profile-configured provider.
 * Uses explicit username when provided, otherwise falls back to current user context.
 */
export function createTTSService(
  provider?: TTSProvider,
  username?: string,
  options?: { mode?: TTSDialogueMode; source?: string; kiolec?: Partial<KiolecConfig> },
): ITextToSpeechService {
  if (provider === 'kiolec') {
    let kiolecCfg: Partial<KiolecConfig> | undefined;
    try {
      kiolecCfg = loadUserConfig(username).tts.kiolec;
    } catch (error) {
      if (!(error instanceof Error) || !/not found|incomplete/i.test(error.message)) {
        throw error;
      }
    }
    return new KiolecService(options?.kiolec ? { ...kiolecCfg, ...options.kiolec } : kiolecCfg);
  }

  // Load user-specific config (with installation defaults for omitted fields) and resolve paths
  const rawConfig = loadUserConfig(username);
  const selectedProvider = provider || resolveEffectiveTTSProvider(rawConfig.tts, options?.mode, options?.source);
  if (selectedProvider === 'kiolec') {
    return new KiolecService(
      options?.kiolec ? { ...rawConfig.tts.kiolec, ...options.kiolec } : rawConfig.tts.kiolec,
    );
  }

  const cfg = resolveConfigPaths(rawConfig, username);
  if (selectedProvider === 'kokoro') {
    return buildKokoroService(cfg);
  }
  if (selectedProvider === 'piper') {
    if (!cfg.tts.piper) {
      throw new Error('Piper TTS not configured. Please check voice.json configuration.');
    }
    return new PiperService(cfg.tts.piper, cfg.cache);
  }
  throw new Error(`Unsupported TTS provider: ${selectedProvider}`);
}

/**
 * Generate speech from text using configured or specified provider
 *
 * @param text - The text to convert to speech
 * @param options - Optional parameters including provider override
 */
export async function generateSpeech(
  text: string,
  options?: TTSSynthesizeOptions & { provider?: TTSProvider; username?: string }
): Promise<Buffer> {
  const { provider, username, ...synthesizeOptions } = options || {};
  const mode = synthesizeOptions.mode ?? (synthesizeOptions.innerMode ? 'inner' : 'conversation');

  // The service reads current profile preferences and optional installation defaults
  const service = createTTSService(provider, username, {
    mode,
    source: synthesizeOptions.source,
    kiolec: synthesizeOptions.kiolec,
  });
  return service.synthesize(text, {
    ...synthesizeOptions,
    mode,
    innerMode: synthesizeOptions.innerMode ?? (mode === 'inner'),
  });
}

/**
 * Get TTS status and configuration
 */
export async function getTTSStatus(provider?: TTSProvider, username?: string): Promise<TTSStatus> {
  const service = createTTSService(provider, username);
  return await service.getStatus();
}

/**
 * Clear TTS cache
 */
export function clearTTSCache(provider?: TTSProvider, username?: string): void {
  const service = createTTSService(provider, username);
  if (service.clearCache) {
    service.clearCache();
  }
}

function createAbortError(message = 'TTS generation aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

/**
 * Generate speech with demonic dual-voice effect (Mutant Super Intelligence)
 * Uses pitch-shifting and mixing for creepy dual-voice effect
 *
 * @param text - The text to convert to speech
 * @param voiceModels - Array of voice model identifiers (for Piper only)
 * @param options - Optional parameters
 */
export async function generateMultiVoiceSpeech(
  text: string,
  voiceModels: string[],
  options?: TTSSynthesizeOptions & { provider?: 'piper'; username?: string }
): Promise<Buffer> {
  if (voiceModels.length === 0) {
    throw new Error('At least one voice model is required');
  }
  if (options?.signal?.aborted) {
    throw createAbortError();
  }

  const startTime = Date.now();

  audit({
    level: 'info',
    category: 'action',
    event: 'multi_voice_tts_started',
    details: {
      textLength: text.length,
      models: voiceModels.slice(0, 2),
      effect: 'demonic_dual_voice',
    },
    actor: 'system',
  });

  try {
    // Generate speech with the primary voice, forwarding username & signal
    const originalVoice = await generateSpeech(text, {
      ...options,
      voice: voiceModels[0],
      provider: options?.provider || 'piper', // Multi-voice only works with Piper for now
    });
    if (options?.signal?.aborted) {
      throw createAbortError();
    }

    // Create a pitch-shifted copy (-5 semitones = slightly deeper/demonic)
    const pitchShiftedVoice = await pitchShiftAudio(originalVoice, -5, options?.signal);
    if (options?.signal?.aborted) {
      throw createAbortError();
    }

    // Mix the original and pitch-shifted voices together
    const mixedAudio = mixWAVBuffers([originalVoice, pitchShiftedVoice]);

    const duration = Date.now() - startTime;

    audit({
      level: 'info',
      category: 'action',
      event: 'multi_voice_tts_completed',
      details: {
        textLength: text.length,
        effect: 'demonic_dual_voice',
        voiceCount: 2,
        pitchShift: -5,
        audioSize: mixedAudio.length,
        durationMs: duration,
      },
      actor: 'system',
    });

    return mixedAudio;
  } catch (error) {
    if ((error as Error)?.name === 'AbortError' || options?.signal?.aborted) {
      throw (error as Error)?.name === 'AbortError' ? error : createAbortError();
    }
    audit({
      level: 'error',
      category: 'action',
      event: 'multi_voice_tts_failed',
      details: { error: (error as Error).message, textLength: text.length },
      actor: 'system',
    });
    throw error;
  }
}

async function runProcessWithAbort(
  command: string,
  args: string[],
  signal?: AbortSignal,
): Promise<{ stdout: string; stderr: string }> {
  if (signal?.aborted) {
    throw createAbortError();
  }

  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let aborted = false;

    const onAbort = () => {
      aborted = true;
      try {
        child.kill('SIGTERM');
      } catch {}
    };

    const cleanup = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    child.once('error', (error) => {
      cleanup();
      reject(error);
    });

    child.once('close', (code) => {
      cleanup();
      if (aborted || signal?.aborted) {
        reject(createAbortError());
        return;
      }
      if (code === 0) {
        resolve({ stdout, stderr });
      } else {
        reject(new Error(`${command} failed (code ${code})${stderr.trim() ? `: ${stderr.trim()}` : ''}`));
      }
    });
  });
}

/**
 * Pitch-shift audio using ffmpeg
 * @param audioBuffer - Input WAV audio buffer
 * @param semitones - Number of semitones to shift (negative = lower, positive = higher)
 * @param signal - Optional AbortSignal to cancel ffprobe/ffmpeg
 * @returns Pitch-shifted WAV audio buffer
 */
async function pitchShiftAudio(
  audioBuffer: Buffer,
  semitones: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (signal?.aborted) {
    throw createAbortError();
  }

  const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'mh-tts-shift-'));
  await fs.promises.chmod(tempDir, 0o700);
  const inputFile = path.join(tempDir, 'input.wav');
  const outputFile = path.join(tempDir, 'output.wav');

  try {
    await fs.promises.writeFile(inputFile, audioBuffer, { mode: 0o600 });

    const probe = await runProcessWithAbort(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=sample_rate', '-of', 'default=noprint_wrappers=1:nokey=1', inputFile],
      signal,
    );
    const sampleRate = parseInt(probe.stdout.trim(), 10);
    if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
      throw new Error(`ffprobe returned an invalid sample rate: ${probe.stdout.trim()}`);
    }

    const pitchRatio = Math.pow(2, semitones / 12);
    let tempoFactor = 1 / pitchRatio;
    const atempoFilters: string[] = [];
    while (tempoFactor < 0.5) { atempoFilters.push('atempo=0.5'); tempoFactor *= 2; }
    while (tempoFactor > 2.0) { atempoFilters.push('atempo=2.0'); tempoFactor /= 2; }
    atempoFilters.push(`atempo=${tempoFactor}`);

    const newSampleRate = Math.round(sampleRate * pitchRatio);
    const audioFilter = `asetrate=${newSampleRate},${atempoFilters.join(',')}`;
    await runProcessWithAbort(
      'ffmpeg',
      ['-i', inputFile, '-af', audioFilter, '-ar', sampleRate.toString(), '-y', outputFile],
      signal,
    );

    return await fs.promises.readFile(outputFile);
  } finally {
    await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

interface ParsedWavPcm {
  channels: number;
  sampleRate: number;
  bitsPerSample: number;
  data: Buffer;
}

function parseWavPcm(wav: Buffer): ParsedWavPcm {
  if (
    wav.length < 12
    || wav.toString('ascii', 0, 4) !== 'RIFF'
    || wav.toString('ascii', 8, 12) !== 'WAVE'
  ) {
    throw new Error('Invalid WAV buffer: missing RIFF/WAVE header');
  }

  let audioFormat: number | undefined;
  let channels: number | undefined;
  let sampleRate: number | undefined;
  let bitsPerSample: number | undefined;
  let data: Buffer | undefined;

  for (let offset = 12; offset + 8 <= wav.length;) {
    const chunkId = wav.toString('ascii', offset, offset + 4);
    const chunkSize = wav.readUInt32LE(offset + 4);
    const chunkStart = offset + 8;
    const chunkEnd = chunkStart + chunkSize;
    if (chunkEnd > wav.length) {
      throw new Error(`Invalid WAV buffer: truncated "${chunkId}" chunk`);
    }

    if (chunkId === 'fmt ' && chunkSize >= 16) {
      audioFormat = wav.readUInt16LE(chunkStart);
      channels = wav.readUInt16LE(chunkStart + 2);
      sampleRate = wav.readUInt32LE(chunkStart + 4);
      bitsPerSample = wav.readUInt16LE(chunkStart + 14);
    } else if (chunkId === 'data') {
      data = wav.subarray(chunkStart, chunkEnd);
    }

    offset = chunkEnd + (chunkSize & 1);
  }

  if (
    audioFormat !== 1
    || !channels
    || !sampleRate
    || bitsPerSample !== 16
    || !data
  ) {
    throw new Error('Unsupported WAV buffer: requires 16-bit PCM fmt and data chunks');
  }

  return { channels, sampleRate, bitsPerSample, data };
}

/**
 * Mix multiple WAV audio buffers together by parsing real RIFF fmt/data chunks
 * and averaging 16-bit PCM samples.
 */
export function mixWAVBuffers(buffers: Buffer[]): Buffer {
  if (buffers.length === 0) throw new Error('No buffers to mix');
  if (buffers.length === 1) return buffers[0];

  const parsed = buffers.map(parseWavPcm);
  const { channels, sampleRate, bitsPerSample } = parsed[0]!;
  for (let index = 1; index < parsed.length; index += 1) {
    const current = parsed[index]!;
    if (current.channels !== channels || current.sampleRate !== sampleRate) {
      throw new Error('Cannot mix WAV buffers with mismatched channels or sample rates');
    }
  }

  const rawMinLength = Math.min(...parsed.map((item) => item.data.length));
  const minDataLength = rawMinLength - (rawMinLength % 2);
  const mixedData = Buffer.alloc(minDataLength);

  for (let i = 0; i < minDataLength; i += 2) {
    let sum = 0;
    for (const item of parsed) {
      sum += item.data.readInt16LE(i);
    }
    const mixed = sum / parsed.length;
    const clamped = Math.max(-32768, Math.min(32767, Math.round(mixed)));
    mixedData.writeInt16LE(clamped, i);
  }

  const blockAlign = channels * (bitsPerSample / 8);
  const byteRate = sampleRate * blockAlign;
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + mixedData.length, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(mixedData.length, 40);

  return Buffer.concat([header, mixedData]);
}
