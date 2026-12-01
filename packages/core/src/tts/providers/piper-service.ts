/**
 * Piper TTS Provider
 * Implements text-to-speech using Piper neural TTS
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT, systemPaths } from '../../path-builder.js';
import { audit } from '../../audit.js';
import { getCachedAudio, cacheAudio, getCacheStats, clearCache } from '../cache.js';
import type { ITextToSpeechService, TTSSynthesizeOptions, TTSStatus, PiperConfig, CacheConfig } from '../interface.js';

const LOGICAL_VOICE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

function resolveVoiceModelsRoot(): { lexicalRoot: string; realRoot: string } {
  const lexicalRoot = path.resolve(systemPaths.voiceModels);
  if (!fs.existsSync(lexicalRoot)) {
    throw new Error('Piper voice models directory is unavailable');
  }
  return { lexicalRoot, realRoot: fs.realpathSync(lexicalRoot) };
}

function isStrictlyInside(target: string, root: string): boolean {
  return target.startsWith(root + path.sep);
}

function resolveContainedModelPath(voiceOrPath: string): { modelPath: string; realRoot: string } {
  if (typeof voiceOrPath !== 'string' || !voiceOrPath.trim() || voiceOrPath.includes('\0')) {
    throw new Error('Invalid Piper voice model identifier');
  }

  const trimmed = voiceOrPath.trim();
  const { lexicalRoot, realRoot } = resolveVoiceModelsRoot();
  const hasSeparator = trimmed.includes('/') || trimmed.includes('\\');

  let candidate: string;
  let safeLabel: string;
  if (!hasSeparator) {
    if (!LOGICAL_VOICE_ID.test(trimmed) || trimmed.includes('..')) {
      throw new Error('Invalid Piper voice model identifier');
    }
    const filename = trimmed.endsWith('.onnx') ? trimmed : `${trimmed}.onnx`;
    candidate = path.join(lexicalRoot, filename);
    safeLabel = filename;
  } else {
    candidate = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(ROOT, trimmed);
    if (!candidate.endsWith('.onnx') || !isStrictlyInside(candidate, lexicalRoot)) {
      throw new Error('Invalid Piper voice model identifier');
    }
    safeLabel = path.basename(candidate);
  }

  if (!fs.existsSync(candidate)) {
    throw new Error(`Piper voice model not found: ${safeLabel}`);
  }

  let realCandidate: string;
  try {
    realCandidate = fs.realpathSync(candidate);
  } catch {
    throw new Error(`Piper voice model not found: ${safeLabel}`);
  }

  if (
    !isStrictlyInside(realCandidate, realRoot)
    || !realCandidate.endsWith('.onnx')
    || !fs.statSync(realCandidate).isFile()
  ) {
    throw new Error('Invalid Piper voice model identifier');
  }

  return { modelPath: realCandidate, realRoot };
}

function resolveContainedConfigPath(
  configuredPath: string | undefined,
  resolvedModelPath: string,
  realRoot: string,
  voiceOverridden: boolean,
): string | undefined {
  const candidate = voiceOverridden
    ? `${resolvedModelPath}.json`
    : (configuredPath?.trim()
      ? (path.isAbsolute(configuredPath.trim())
        ? path.resolve(configuredPath.trim())
        : path.resolve(ROOT, configuredPath.trim()))
      : `${resolvedModelPath}.json`);

  if (!candidate.endsWith('.json') || !fs.existsSync(candidate)) {
    return undefined;
  }

  try {
    const realCandidate = fs.realpathSync(candidate);
    if (isStrictlyInside(realCandidate, realRoot) && realCandidate.endsWith('.json') && fs.statSync(realCandidate).isFile()) {
      return realCandidate;
    }
  } catch {}

  if (!voiceOverridden && configuredPath?.trim()) {
    throw new Error('Invalid Piper voice configuration path');
  }
  return undefined;
}

export class PiperService implements ITextToSpeechService {
  constructor(
    private config: PiperConfig,
    private cacheConfig: CacheConfig
  ) {}

  async synthesize(text: string, options?: TTSSynthesizeOptions): Promise<Buffer> {
    const requestedVoice = options?.voice ?? this.config.model;
    const { modelPath, realRoot } = resolveContainedModelPath(requestedVoice);
    const configPath = resolveContainedConfigPath(
      this.config.config,
      modelPath,
      realRoot,
      Boolean(options?.voice && options.voice !== this.config.model),
    );
    const speakingRate = options?.speakingRate ?? this.config.speakingRate;
    if (typeof speakingRate !== 'number' || !Number.isFinite(speakingRate) || speakingRate <= 0) {
      throw new Error('Piper speakingRate must be a finite positive number');
    }

    // Check cache first
    const cached = getCachedAudio(this.cacheConfig, text, modelPath, speakingRate);
    if (cached) {
      return cached;
    }

    const startTime = Date.now();

    // Validate Piper binary exists
    if (!fs.existsSync(this.config.binary)) {
      throw new Error('Piper binary is not installed');
    }

    const abortError = new Error('TTS generation aborted');
    abortError.name = 'AbortError';

    const { signal } = options ?? {};
    if (signal?.aborted) {
      throw abortError;
    }

    // Write temporary synthesis output inside a private 0o700 directory with .tmp extension
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-piper-'));
    fs.chmodSync(tempDir, 0o700);
    const tempFile = path.join(tempDir, 'synthesis.tmp');

    try {
      const args = ['--model', modelPath, '--output_file', tempFile];

      // Add config if provided
      if (configPath) {
        args.push('--config', configPath);
      }

      // Add speaking rate if different from 1.0
      if (speakingRate !== 1.0) {
        args.push('--length_scale', String(1 / speakingRate));
      }

      const child = spawn(this.config.binary, args, {
        cwd: ROOT,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      if (child.stdin) {
        child.stdin.setDefaultEncoding('utf-8');
        child.stdin.write(text);
        child.stdin.end('\n');
      }

      let aborted = false;
      const onAbort = () => {
        aborted = true;
        try {
          child.kill('SIGTERM');
        } catch {}
      };

      const cleanupAbort = () => {
        if (signal) {
          signal.removeEventListener('abort', onAbort);
        }
      };

      const stderrChunks: Buffer[] = [];
      child.stderr?.on('data', (chunk) => {
        stderrChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      });

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      await new Promise<void>((resolve, reject) => {
        child.once('error', (err) => {
          cleanupAbort();
          reject(err);
        });

        child.once('close', (code) => {
          cleanupAbort();
          if (aborted || signal?.aborted) {
            reject(abortError);
            return;
          }
          if (code !== 0) {
            const stderr = stderrChunks.length ? Buffer.concat(stderrChunks).toString('utf-8').trim() : '';
            reject(new Error(`Piper exited with code ${code}${stderr ? `: ${stderr}` : ''}`));
            return;
          }
          resolve();
        });
      });

      // Read generated audio
      const audioBuffer = fs.readFileSync(tempFile);

      // Cache for future use
      await cacheAudio(this.cacheConfig, text, modelPath, speakingRate, audioBuffer);

      const duration = Date.now() - startTime;

      audit({
        level: 'info',
        category: 'action',
        event: 'tts_generated',
        details: {
          provider: 'piper',
          textLength: text.length,
          audioSize: audioBuffer.length,
          durationMs: duration,
        },
        actor: 'system',
      });

      return audioBuffer;
    } catch (error) {
      if ((error as Error).name === 'AbortError') {
        throw error;
      }

      audit({
        level: 'error',
        category: 'action',
        event: 'tts_failed',
        details: { provider: 'piper', error: (error as Error).message, textLength: text.length },
        actor: 'system',
      });

      throw error;
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }

  getStatus(): TTSStatus {
    const stats = getCacheStats(this.cacheConfig);
    let modelAvailable = false;
    let resolvedModelPath = this.config.model;
    try {
      resolvedModelPath = resolveContainedModelPath(this.config.model).modelPath;
      modelAvailable = true;
    } catch {
      modelAvailable = false;
    }

    return {
      provider: 'piper',
      available: fs.existsSync(this.config.binary) && modelAvailable,
      modelPath: resolvedModelPath,
      cacheEnabled: this.cacheConfig.enabled,
      cacheSize: stats.size,
      cacheFiles: stats.files,
    };
  }

  clearCache(): void {
    clearCache(this.cacheConfig);
  }
}
