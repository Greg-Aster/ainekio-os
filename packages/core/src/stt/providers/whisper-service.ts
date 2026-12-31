/**
 * Whisper STT Service Provider
 * Implements speech-to-text using faster-whisper with server support
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from '../../storage/path-builder.js';
import { audit } from '../../system/audit.js';
import { eventBus, EventTypes, generateRequestId } from '../../infrastructure/event-bus/index.js';
import {
  ensureVoiceServiceRunning,
  getVoiceServiceUrl,
  stopVoiceService,
} from '../../tts/voice-service-manager.js';

export type AudioFormat = 'wav' | 'webm' | 'mp3';

const ALLOWED_AUDIO_FORMATS = new Set<AudioFormat>(['wav', 'webm', 'mp3']);

export interface WhisperServerConfig {
  useServer: boolean;
  autoStart: boolean;
}

export interface WhisperConfig {
  model: string;
  device: 'cpu' | 'cuda' | 'auto';
  computeType: 'int8' | 'float16' | 'float32';
  language: string;
  server?: Partial<WhisperServerConfig>;
}

export interface TranscriptionResult {
  text: string;
  language: string;
  language_probability: number;
  duration?: number;
  turn_complete?: boolean;
  turn_probability?: number;
}

export interface ConversationalTurnResult {
  transcript: string;
  turnComplete: boolean;
  turnProbability?: number;
}

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error && reason.name === 'AbortError') {
    return reason;
  }
  const error = new Error(typeof reason === 'string' && reason ? reason : 'Transcription aborted');
  error.name = 'AbortError';
  return error;
}

function assertValidAudioFormat(audioFormat: unknown): asserts audioFormat is AudioFormat {
  if (typeof audioFormat !== 'string' || !ALLOWED_AUDIO_FORMATS.has(audioFormat as AudioFormat)) {
    throw new Error(`Unsupported audio format: ${String(audioFormat)}`);
  }
}

export class WhisperService {
  constructor(private config: WhisperConfig) {}

  private get serverConfig(): WhisperServerConfig {
    return {
      useServer: this.config.server?.useServer ?? true,
      autoStart: this.config.server?.autoStart ?? true,
    };
  }

  /**
   * Transcribe audio buffer to text
   */
  async transcribe(
    audioBuffer: Buffer,
    audioFormat: AudioFormat = 'wav',
    hotwords?: string,
    options?: { signal?: AbortSignal },
  ): Promise<string> {
    const turn = await this.transcribeTurn(audioBuffer, audioFormat, hotwords, options);
    return turn.transcript;
  }

  /**
   * Evaluate optional Smart Turn v3 endpoint completion and transcribe audio buffer.
   */
  async transcribeTurn(
    audioBuffer: Buffer,
    audioFormat: AudioFormat = 'wav',
    hotwords?: string,
    options?: { signal?: AbortSignal; checkTurn?: boolean },
  ): Promise<ConversationalTurnResult> {
    assertValidAudioFormat(audioFormat);
    const signal = options?.signal;
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }

    const checkTurn = options?.checkTurn === true;
    const requestId = generateRequestId();
    const startTime = Date.now();
    const useServer = this.serverConfig.useServer;

    // Publish transcribe started event
    eventBus.emit('whisper', EventTypes.WHISPER_TRANSCRIBE_STARTED, {
      audioSize: audioBuffer.length,
      audioFormat,
      model: this.config.model,
      device: this.config.device,
      mode: useServer ? 'server' : 'cli',
    }, { requestId });

    try {
      let result: TranscriptionResult;

      // Use server mode if configured and enabled
      if (useServer) {
        result = await this.transcribeViaServer(audioBuffer, audioFormat, hotwords, signal, checkTurn);
      } else {
        result = await this.transcribeViaCLI(audioBuffer, audioFormat, hotwords, signal);
      }

      const duration = Date.now() - startTime;
      const turnComplete = result.turn_complete !== false;

      if (turnComplete) {
        audit({
          level: 'info',
          category: 'action',
          event: 'stt_transcribed',
          details: {
            provider: 'whisper',
            audioSize: audioBuffer.length,
            audioFormat,
            textLength: result.text.length,
            language: result.language,
            languageProbability: result.language_probability,
            durationMs: duration,
            mode: useServer ? 'server' : 'cli',
            device: this.config.device,
            model: this.config.model,
            ...(typeof result.turn_probability === 'number' ? { turnProbability: result.turn_probability } : {}),
          },
          actor: 'system',
        });
      }

      // Publish transcribe completed event
      eventBus.emit('whisper', EventTypes.WHISPER_TRANSCRIBE_COMPLETED, {
        textLength: result.text.length,
        language: result.language,
        languageProbability: result.language_probability,
        model: this.config.model,
      }, { requestId, durationMs: duration });

      return {
        transcript: result.text,
        turnComplete,
        ...(typeof result.turn_probability === 'number' ? { turnProbability: result.turn_probability } : {}),
      };
    } catch (error) {
      audit({
        level: 'error',
        category: 'action',
        event: 'stt_failed',
        details: {
          provider: 'whisper',
          error: (error as Error).message,
          mode: useServer ? 'server' : 'cli',
        },
        actor: 'system',
      });

      // Publish transcribe failed event
      eventBus.emit('whisper', EventTypes.WHISPER_TRANSCRIBE_FAILED, {
        error: (error as Error).message,
        model: this.config.model,
      }, { requestId, level: 'error', durationMs: Date.now() - startTime });

      throw error;
    }
  }

  /**
   * Transcribe via FastAPI server (preferred method)
   */
  private async transcribeViaServer(
    audioBuffer: Buffer,
    audioFormat: AudioFormat,
    hotwords?: string,
    signal?: AbortSignal,
    checkTurn = false,
  ): Promise<TranscriptionResult> {
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }
    const serverUrl = getVoiceServiceUrl('whisper');

    // Ensure server is ready (auto-start if needed)
    const serverReady = await this._ensureServerReady(signal);
    if (!serverReady) {
      if (signal?.aborted) {
        throw createAbortError(signal.reason);
      }
      // Check if server is loading
      const probeController = new AbortController();
      const probeTimeout = setTimeout(() => probeController.abort(), 2000);
      const probeSignal = signal
        ? AbortSignal.any([signal, probeController.signal])
        : probeController.signal;
      try {
        const healthResponse = await fetch(`${serverUrl}/health`, {
          signal: probeSignal,
          redirect: 'error',
        });
        if (healthResponse.ok) {
          const health = await healthResponse.json();
          if (health.status === 'loading') {
            throw new Error('WHISPER_LOADING: Model is still loading, please wait...');
          }
        } else {
          await healthResponse.body?.cancel?.().catch(() => {});
        }
      } catch (e) {
        if (signal?.aborted) {
          throw createAbortError(signal.reason);
        }
        if ((e as Error).message.startsWith('WHISPER_LOADING:')) {
          throw e;
        }
      } finally {
        clearTimeout(probeTimeout);
      }
      throw new Error(`Whisper server could not be started at ${serverUrl}`);
    }

    // Create form data with audio file using Node.js native File API
    const formData = new FormData();

    // Create a File object for the audio (required for FastAPI UploadFile)
    // Use Blob first to avoid Node.js/browser type incompatibility
    const blob = new Blob([audioBuffer as unknown as BlobPart], { type: `audio/${audioFormat}` });
    const file = new File([blob], `audio.${audioFormat}`, {
      type: `audio/${audioFormat}`,
    });
    formData.append('file', file);
    if (hotwords) formData.append('hotwords', hotwords);
    if (checkTurn) formData.append('check_turn', 'true');

    // Make HTTP request to server with timeout
    const TRANSCRIBE_TIMEOUT_MS = 25000; // 25 seconds server-side timeout
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), TRANSCRIBE_TIMEOUT_MS);
    const requestSignal = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;

    try {
      const encodedLanguage = encodeURIComponent(this.config.language);
      const response = await fetch(`${serverUrl}/transcribe?language=${encodedLanguage}`, {
        method: 'POST',
        body: formData,
        signal: requestSignal,
        redirect: 'error',
      });

      if (!response.ok) {
        const errorText = await response.text();
        // Check if it's a "still loading" error from the server
        if (response.status === 503 && errorText.includes('still loading')) {
          throw new Error('WHISPER_LOADING: Model is still loading, please wait...');
        }
        throw new Error(`Whisper server error (${response.status}): ${errorText}`);
      }

      const result = await response.json() as TranscriptionResult;
      return result;
    } catch (e) {
      if (signal?.aborted) {
        throw createAbortError(signal.reason);
      }
      if (controller.signal.aborted || (e instanceof Error && e.name === 'AbortError')) {
        throw new Error(`Whisper server timeout after ${TRANSCRIBE_TIMEOUT_MS}ms - server may be overloaded`);
      }
      throw e;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  /**
   * Transcribe via direct Python CLI (fallback method)
   */
  private async transcribeViaCLI(
    audioBuffer: Buffer,
    audioFormat: AudioFormat,
    hotwords?: string,
    signal?: AbortSignal,
  ): Promise<TranscriptionResult> {
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }
    const venvPython = path.join(ROOT, 'venv', 'bin', 'python3');
    if (!fs.existsSync(venvPython)) {
      throw new Error('Python venv not found. Cannot use CLI mode.');
    }

    // Save audio buffer to a private temporary directory
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-stt-'));
    try {
      try { fs.chmodSync(tempDir, 0o700); } catch {}
      const tempAudioFile = path.join(tempDir, `stt_${randomUUID()}.${audioFormat}`);
      fs.writeFileSync(tempAudioFile, audioBuffer, { flag: 'wx', mode: 0o600 });

      if (signal?.aborted) {
        throw createAbortError(signal.reason);
      }

      // Adjust compute type for GPU
      let computeType = this.config.computeType;
      if (this.config.device === 'cuda' && computeType === 'int8') {
        computeType = 'float16';
      }

      // Call Python script to run Whisper transcription
      const pythonScript = `
from faster_whisper import WhisperModel
import sys
import json

model_name, device, compute_type, audio_file, language, hotwords = sys.argv[1:]
model = WhisperModel(model_name, device=device, compute_type=compute_type)
segments, info = model.transcribe(audio_file, language=language, hotwords=hotwords or None)

result = {
  'text': ' '.join([segment.text.strip() for segment in segments]),
  'language': info.language,
  'language_probability': info.language_probability
}

print(json.dumps(result))
`;

      const result = await new Promise<string>((resolve, reject) => {
        if (signal?.aborted) {
          reject(createAbortError(signal.reason));
          return;
        }
        const proc = spawn(venvPython, ['-c', pythonScript, this.config.model, this.config.device, computeType,
          tempAudioFile, this.config.language, hotwords ?? ''], {
          cwd: ROOT,
          stdio: ['pipe', 'pipe', 'pipe'],
        });

        let stdout = '';
        let stderr = '';
        let settled = false;

        const finish = (fn: () => void) => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener('abort', onAbort);
          fn();
        };

        const onAbort = () => {
          try {
            proc.kill?.('SIGTERM');
          } catch {}
          finish(() => reject(createAbortError(signal?.reason)));
        };

        signal?.addEventListener('abort', onAbort, { once: true });

        proc.stdout.setEncoding('utf8');
        proc.stderr.setEncoding('utf8');
        proc.stdout.on('data', (data) => {
          stdout += data;
        });

        proc.stderr.on('data', (data) => {
          stderr += data;
        });

        proc.on('close', (code) => {
          finish(() => {
            if (code !== 0) {
              reject(new Error(`Whisper process exited with code ${code}: ${stderr}`));
            } else {
              resolve(stdout.trim());
            }
          });
        });

        proc.on('error', (err) => {
          finish(() => reject(err));
        });
      });

      return JSON.parse(result) as TranscriptionResult;
    } finally {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {}
    }
  }

  /**
   * Check if Whisper server is healthy
   */
  private async checkServerHealth(serverUrl: string, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2000);
    const probeSignal = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;
    try {
      const response = await fetch(`${serverUrl}/health`, {
        signal: probeSignal,
        redirect: 'error',
      });

      if (!response.ok) {
        await response.body?.cancel?.().catch(() => {});
        return false;
      }

      // The probe includes reading the body, not just receiving headers.
      const health = await response.json();
      return health.status === 'ready';
    } catch (error) {
      if (signal?.aborted) {
        throw createAbortError(signal.reason);
      }
      return false;
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Get service status
   */
  async getStatus(): Promise<{
    provider: string;
    available: boolean;
    model: string;
    device: string;
    computeType: string;
    serverUrl?: string;
    serverAvailable?: boolean;
    error?: string;
  }> {
    const pythonBin = path.join(ROOT, 'venv', 'bin', 'python3');
    const installed = fs.existsSync(pythonBin);
    const useServer = this.serverConfig.useServer;

    let serverAvailable = false;
    if (useServer) {
      serverAvailable = await this.checkServerHealth(getVoiceServiceUrl('whisper'));
    }

    return {
      provider: 'whisper',
      available: installed && (serverAvailable || !useServer),
      model: this.config.model,
      device: this.config.device,
      computeType: this.config.computeType,
      serverUrl: useServer ? getVoiceServiceUrl('whisper') : undefined,
      serverAvailable,
      error: !installed ? 'Python venv not found. Run: pnpm install' : undefined,
    };
  }

  /**
   * Ensure Whisper server is ready, auto-starting if necessary
   */
  private async _ensureServerReady(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }
    const serverUrl = getVoiceServiceUrl('whisper');
    const available = await this.checkServerHealth(serverUrl, signal);
    if (available) return true;

    if (signal?.aborted) {
      throw createAbortError(signal.reason);
    }
    if (this.serverConfig.autoStart === false) {
      return false;
    }

    try {
      const status = await ensureVoiceServiceRunning('whisper', signal ? { signal } : undefined);
      if (signal?.aborted) {
        throw createAbortError(signal.reason);
      }
      return status.healthy;
    } catch (error) {
      if (signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
        throw createAbortError(signal?.reason ?? error);
      }
      console.error('[WhisperService] Auto-start server failed:', error);
      return false;
    }
  }

  /**
   * Stop the Whisper server
   */
  async stopServer(): Promise<void> {
    try {
      const result = await stopVoiceService('whisper');

      eventBus.emit('whisper', EventTypes.WHISPER_SERVER_STOPPED, { message: result.message });
    } catch (error) {
      console.error('[WhisperService] Failed to stop server:', error);
    }
  }
}
