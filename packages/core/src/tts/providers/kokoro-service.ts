/**
 * Kokoro TTS Provider
 * Implements text-to-speech using Kokoro ONNX synthesis
 */

import fs from 'node:fs';
import path from 'node:path';
import { ROOT, getProfilePaths } from '../../storage/path-builder.js';
import { audit } from '../../system/audit.js';
import {
  ensureVoiceServiceRunning,
  getVoiceServiceUrl,
  isKokoroRuntimeInstalled,
  stopVoiceService,
} from '../voice-service-manager.js';
import { eventBus, EventTypes, generateRequestId } from '../../infrastructure/event-bus/index.js';
import { getCachedAudio, cacheAudio, getCacheStats, clearCache } from '../cache.js';
import {
  TTS_PROVIDER_CAPABILITIES,
  type CacheConfig,
  type ITextToSpeechService,
  type KokoroConfig,
  type TTSRobotSpeechChunk,
  type TTSStatus,
  type TTSStreamChunk,
  type TTSSynthesizeOptions,
} from '../interface.js';
import { combineRobotSpeechWavChunks, scaleRobotSpeechVolume } from '../robot-audio.js';
import { ROBOT_SPEECH_CHUNK_POLICY, splitSpeechText } from '../speech-chunks.js';
import { normalizeSpeechText } from '../text-normalizer.js';
import type { PiperService } from './piper-service.js';

export type KokoroStreamChunk = TTSStreamChunk;

interface ResolvedKokoroOptions {
  langCode: string;
  voice: string;
  speed: number;
  useCustom: boolean;
  customPath: string;
  voiceKey: string;
  cacheKey: string;
}

interface KokoroSynthesisResult {
  audio: Buffer;
  cacheHit: boolean;
}

const verifiedReadyServerUrls = new Set<string>();

function isLoopbackServerUrl(serverUrl: string): boolean {
  try {
    const { hostname } = new URL(serverUrl);
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1' || hostname === '[::1]';
  } catch {
    return false;
  }
}

export function resetKokoroServerReadinessCache(): void {
  verifiedReadyServerUrls.clear();
}

export class KokoroService implements ITextToSpeechService {
  readonly provider = 'kokoro' as const;
  readonly capabilities = TTS_PROVIDER_CAPABILITIES.kokoro;

  constructor(
    private config: KokoroConfig,
    private cacheConfig: CacheConfig,
    private piperFallback?: PiperService
  ) {}

  async synthesize(text: string, options?: TTSSynthesizeOptions): Promise<Buffer> {
    const cleaned = normalizeSpeechText(text);
    if (!cleaned) throw new Error('No speakable text to synthesize');
    const result = await this.synthesizeWithMetadata(cleaned, options);
    return result.audio;
  }

  async *synthesizeStream(
    text: string,
    options: TTSSynthesizeOptions = {},
  ): AsyncGenerator<KokoroStreamChunk> {
    const cleaned = normalizeSpeechText(text);
    const chunks = splitSpeechText(cleaned, options.chunkPolicy);
    if (chunks.length === 0) throw new Error('No speakable text to synthesize');

    const requestId = options.requestId || generateRequestId();
    const startedAt = Date.now();
    let audioBytes = 0;
    audit({
      level: 'info',
      category: 'action',
      event: 'tts_stream_started',
      details: {
        provider: 'kokoro',
        requestId,
        textLength: text.length,
        totalChunks: chunks.length,
      },
      actor: 'system',
    });

    try {
      let serverVerified = false;
      for (let index = 0; index < chunks.length; index += 1) {
        if (options.signal?.aborted) {
          throw new DOMException('TTS generation aborted', 'AbortError');
        }
        const chunkStartedAt = Date.now();
        const chunkText = chunks[index]!;
        const result = await this.synthesizeWithMetadata(chunkText, options, requestId, serverVerified);
        if (!result.cacheHit) serverVerified = true;
        const synthesisMs = Date.now() - chunkStartedAt;
        audioBytes += result.audio.length;

        if (index === 0) {
          audit({
            level: 'info',
            category: 'action',
            event: 'tts_stream_first_audio',
            details: {
              provider: 'kokoro',
              requestId,
              textLength: text.length,
              chunkLength: chunkText.length,
              durationMs: Date.now() - startedAt,
              cacheHit: result.cacheHit,
            },
            actor: 'system',
          });
        }

        yield {
          index,
          total: chunks.length,
          text: chunkText,
          audio: result.audio,
          isFinal: index === chunks.length - 1,
          synthesisMs,
          cacheHit: result.cacheHit,
        };
      }

      audit({
        level: 'info',
        category: 'action',
        event: 'tts_stream_completed',
        details: {
          provider: 'kokoro',
          requestId,
          textLength: text.length,
          totalChunks: chunks.length,
          audioBytes,
          durationMs: Date.now() - startedAt,
        },
        actor: 'system',
      });
    } catch (error) {
      audit({
        level: (error as Error).name === 'AbortError' ? 'info' : 'error',
        category: 'action',
        event: 'tts_stream_failed',
        details: {
          provider: 'kokoro',
          requestId,
          textLength: text.length,
          durationMs: Date.now() - startedAt,
          error: (error as Error).message,
        },
        actor: 'system',
      });
      throw error;
    }
  }

  async *synthesizeRobotFrames(
    text: string,
    options: TTSSynthesizeOptions = {},
  ): AsyncGenerator<TTSRobotSpeechChunk> {
    const robotVolumePercent = options.robotVolumePercent;
    for await (const chunk of this.synthesizeStream(text, {
      ...options,
      chunkPolicy: options.chunkPolicy ?? ROBOT_SPEECH_CHUNK_POLICY,
    })) {
      options.signal?.throwIfAborted();
      const rawAudio = combineRobotSpeechWavChunks([chunk.audio]);
      const pcm = robotVolumePercent === undefined
        ? rawAudio.pcm
        : scaleRobotSpeechVolume(rawAudio.pcm, robotVolumePercent);
      yield {
        format: 'pcm_s16le',
        index: chunk.index,
        total: chunk.total,
        text: chunk.text,
        pcm,
        durationMs: rawAudio.durationMs,
      };
    }
  }

  private resolveOptions(options?: TTSSynthesizeOptions): ResolvedKokoroOptions {
    const langCode = options?.langCode || this.config.langCode;
    const voice = options?.voice || this.config.voice;
    const speed = options?.speakingRate || this.config.speed;

    // Override useCustom if a built-in or explicit custom_<id> voice is requested via options.
    // Built-in voices follow pattern: af_*, am_*, bf_*, bm_*, etc.
    const isBuiltInVoice = Boolean(options?.voice && /^[a-z]{2}_[a-z]+$/.test(options.voice));
    const isExplicitCustomVoice = Boolean(options?.voice && options.voice.startsWith('custom_'));
    const useCustom = isBuiltInVoice
      ? false
      : isExplicitCustomVoice
        ? true
        : this.config.useCustomVoicepack;
    let customPath = '';
    if (useCustom) {
      if (isExplicitCustomVoice && options?.voice) {
        const voicepackName = options.voice.slice('custom_'.length);
        if (!/^[A-Za-z0-9_-]{1,128}$/.test(voicepackName)) {
          throw new Error('Invalid custom voicepack name');
        }
        const username = this.cacheConfig.username;
        const voicepacksDir = username && username !== 'anonymous' && username !== 'guest'
          ? path.resolve(getProfilePaths(username).kokoroVoicepacks)
          : (this.config.customVoicepackPath && !this.config.customVoicepackPath.includes('{PROFILE_DIR}')
            ? path.resolve(path.dirname(this.config.customVoicepackPath))
            : '');
        if (!voicepacksDir) {
          throw new Error('Cannot resolve custom voicepack without an authenticated user profile');
        }
        const candidate = path.resolve(voicepacksDir, `${voicepackName}.pt`);
        const rel = path.relative(voicepacksDir, candidate);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
          throw new Error('Custom voicepack path escapes profile voicepacks directory');
        }
        if (fs.existsSync(candidate) && fs.existsSync(voicepacksDir)) {
          const realRoot = fs.realpathSync(voicepacksDir);
          const realCandidate = fs.realpathSync(candidate);
          const realRel = path.relative(realRoot, realCandidate);
          if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
            throw new Error('Custom voicepack symlink escapes profile voicepacks directory');
          }
          customPath = realCandidate;
        } else {
          customPath = candidate;
        }
      } else {
        customPath = path.resolve(this.config.customVoicepackPath);
      }
    }
    const normalize = useCustom ? (this.config.normalizeCustomVoicepacks ?? true) : false;
    let voiceKey = voice;
    if (useCustom) {
      let statToken = 'missing';
      try {
        const stat = fs.statSync(customPath);
        statToken = `${Math.trunc(stat.mtimeMs)}:${stat.size}`;
      } catch {}
      voiceKey = `custom:${customPath}:${statToken}:norm=${normalize ? '1' : '0'}`;
    }
    const cacheKey = `kokoro:onnx-v1.0:${langCode}:${voiceKey}`;

    return { langCode, voice, speed, useCustom, customPath, voiceKey, cacheKey };
  }

  private async synthesizeWithMetadata(
    text: string,
    options?: TTSSynthesizeOptions,
    correlatedRequestId?: string,
    skipReadinessCheck = false,
  ): Promise<KokoroSynthesisResult> {
    const resolved = this.resolveOptions(options);

    // Check cache first
    const cached = getCachedAudio(this.cacheConfig, text, resolved.cacheKey, resolved.speed);
    if (cached) {
      return { audio: cached, cacheHit: true };
    }

    const requestId = correlatedRequestId || options?.requestId || generateRequestId();
    const startTime = Date.now();

    // Publish synthesize started event
    eventBus.emit('kokoro', EventTypes.KOKORO_SYNTHESIZE_STARTED, {
      textLength: text.length,
      voice: resolved.voiceKey,
      langCode: resolved.langCode,
      speed: resolved.speed,
      useCustomVoicepack: resolved.useCustom,
      mode: 'server',
    }, { requestId });

    try {
      const { audio: audioBuffer, readinessMs, requestMs } = await this.synthesizeViaServer(
        text,
        resolved.langCode,
        resolved.voice,
        resolved.speed,
        resolved.useCustom,
        resolved.customPath,
        options?.signal,
        skipReadinessCheck,
      );

      // Persist synthesized WAV asynchronously (non-blocking) while backgrounding directory index/eviction maintenance
      const cacheStartedAt = performance.now();
      await cacheAudio(this.cacheConfig, text, resolved.cacheKey, resolved.speed, audioBuffer);
      const cacheWriteMs = performance.now() - cacheStartedAt;

      const duration = Date.now() - startTime;

      audit({
        level: 'info',
        category: 'action',
        event: 'tts_generated',
        details: {
          provider: 'kokoro',
          textLength: text.length,
          audioSize: audioBuffer.length,
          durationMs: duration,
          readinessMs,
          requestMs,
          cacheWriteMs,
          mode: 'server',
          voice: resolved.voiceKey,
          langCode: resolved.langCode,
          requestId,
        },
        actor: 'system',
      });

      // Publish synthesize completed event
      eventBus.emit('kokoro', EventTypes.KOKORO_SYNTHESIZE_COMPLETED, {
        textLength: text.length,
        audioSize: audioBuffer.length,
        voice: resolved.voiceKey,
      }, { requestId, durationMs: duration });

      return { audio: audioBuffer, cacheHit: false };
    } catch (error) {
      const aborted = Boolean(options?.signal?.aborted) || (error as Error | undefined)?.name === 'AbortError';
      if (aborted) {
        eventBus.emit('kokoro', EventTypes.KOKORO_SYNTHESIZE_FAILED, {
          error: (error as Error).message,
          aborted: true,
        }, { requestId, level: 'info', durationMs: Date.now() - startTime });
        throw error;
      }

      // Fallback to Piper if configured
      if (this.config.autoFallbackToPiper && this.piperFallback) {
        audit({
          level: 'warn',
          category: 'action',
          event: 'tts_fallback',
          details: {
            provider: 'kokoro',
            fallbackTo: 'piper',
            error: (error as Error).message,
          },
          actor: 'system',
        });

        // Publish fallback event
        eventBus.emit('kokoro', EventTypes.KOKORO_SYNTHESIZE_FAILED, {
          error: (error as Error).message,
          fallbackTo: 'piper',
        }, { requestId, level: 'warn', durationMs: Date.now() - startTime });

        return {
          audio: await this.piperFallback.synthesize(text, options),
          cacheHit: false,
        };
      }

      // Publish synthesize failed event
      eventBus.emit('kokoro', EventTypes.KOKORO_SYNTHESIZE_FAILED, {
        error: (error as Error).message,
      }, { requestId, level: 'error', durationMs: Date.now() - startTime });

      throw error;
    }
  }

  /**
   * Synthesize via FastAPI server (preferred method)
   */
  private async synthesizeViaServer(
    text: string,
    langCode: string,
    voice: string,
    speed: number,
    useCustom: boolean,
    customPath: string,
    signal?: AbortSignal,
    skipReadinessCheck = false,
  ): Promise<{ audio: Buffer; readinessMs: number; requestMs: number }> {
    const serverUrl = getVoiceServiceUrl('kokoro');
    let readinessMs = 0;

    const ensureReady = async (): Promise<void> => {
      const readinessStartedAt = performance.now();
      const serverReady = await this._ensureServerReady(signal);
      readinessMs += performance.now() - readinessStartedAt;
      if (!serverReady) {
        throw new Error(`Kokoro server could not be started at ${serverUrl}`);
      }
      verifiedReadyServerUrls.add(serverUrl);
    };

    let ensuredBeforeRequest = false;
    if (!skipReadinessCheck && !verifiedReadyServerUrls.has(serverUrl) && !isLoopbackServerUrl(serverUrl)) {
      await ensureReady();
      ensuredBeforeRequest = true;
    }

    // Prepare request payload
    const body = JSON.stringify({
      text,
      lang_code: langCode,
      voice: voice,
      speed,
      custom_voicepack: useCustom ? customPath : null,
      normalize: useCustom ? (this.config.normalizeCustomVoicepacks ?? true) : false,
    });

    const sendSynthesize = () => fetch(`${serverUrl}/synthesize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      signal,
      redirect: 'error',
    });

    let requestStartedAt = performance.now();
    let response: Response;
    try {
      response = await sendSynthesize();
    } catch (error) {
      if (signal?.aborted || (error as Error)?.name === 'AbortError') {
        throw error;
      }
      if (ensuredBeforeRequest) {
        verifiedReadyServerUrls.delete(serverUrl);
        throw error;
      }
      verifiedReadyServerUrls.delete(serverUrl);
      await ensureReady();
      requestStartedAt = performance.now();
      response = await sendSynthesize();
    }

    if (response.status === 503 && !ensuredBeforeRequest && !signal?.aborted) {
      await response.body?.cancel().catch(() => {});
      verifiedReadyServerUrls.delete(serverUrl);
      await ensureReady();
      requestStartedAt = performance.now();
      response = await sendSynthesize();
    }

    if (!response.ok) {
      if (response.status === 503) {
        verifiedReadyServerUrls.delete(serverUrl);
      }
      const errorText = await response.text();
      throw new Error(`Kokoro server error (${response.status}): ${errorText}`);
    }

    verifiedReadyServerUrls.add(serverUrl);
    const arrayBuffer = await response.arrayBuffer();
    // Request time includes transport and client scheduling, not just inference.
    return { audio: Buffer.from(arrayBuffer), readinessMs, requestMs: performance.now() - requestStartedAt };
  }

  /**
   * Check if Kokoro server is healthy
   */
  private async checkServerHealth(serverUrl: string, signal?: AbortSignal): Promise<boolean> {
    const controller = new AbortController();
    // Use longer timeout (5s) to handle slow responses and reduce false negatives
    const timeout = setTimeout(() => controller.abort(), 5000);
    const requestSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let response: Response | undefined;
    try {
      response = await fetch(`${serverUrl}/health`, {
        signal: requestSignal,
        redirect: 'error',
      });
      return response.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timeout);
      if (response?.body) {
        await response.body.cancel().catch(() => {});
      }
    }
  }

  async getStatus(): Promise<TTSStatus> {
    const kokoroDir = path.join(ROOT, 'external', 'kokoro');
    const installed = isKokoroRuntimeInstalled();

    const serverAvailable = await this.checkServerHealth(getVoiceServiceUrl('kokoro'));

    const cacheStats = getCacheStats(this.cacheConfig);

    return {
      provider: 'kokoro',
      available: installed && serverAvailable,
      modelPath: kokoroDir,
      serverUrl: getVoiceServiceUrl('kokoro'),
      cacheEnabled: this.cacheConfig.enabled,
      cacheSize: cacheStats.size,
      cacheFiles: cacheStats.files,
      error: !installed ? 'Kokoro not installed. Run: ./bin/install-kokoro.sh' : undefined,
    };
  }

  clearCache(): void {
    clearCache(this.cacheConfig);
  }

  /**
   * Ensure Kokoro server is ready, auto-starting if necessary
   */
  private async _ensureServerReady(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) {
      throw new DOMException('TTS generation aborted', 'AbortError');
    }
    const serverUrl = getVoiceServiceUrl('kokoro');
    const available = await this.checkServerHealth(serverUrl, signal);
    if (available) return true;
    if (signal?.aborted) {
      throw new DOMException('TTS generation aborted', 'AbortError');
    }

    try {
      return (await ensureVoiceServiceRunning('kokoro', { signal })).healthy;
    } catch (error) {
      if (signal?.aborted || (error as Error)?.name === 'AbortError') {
        throw error;
      }
      console.error('[KokoroService] Auto-start server failed:', error);
      return false;
    }
  }

  /**
   * Shutdown Kokoro server and cleanup resources
   */
  async shutdown(): Promise<void> {
    console.log('[KokoroService] Shutting down Kokoro server...');
    verifiedReadyServerUrls.delete(getVoiceServiceUrl('kokoro'));
    await stopVoiceService('kokoro');

    // Publish server stopped event
    eventBus.emit('kokoro', EventTypes.KOKORO_SERVER_STOPPED, {});
  }
}
