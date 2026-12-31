/**
 * Speech-to-Text Service
 * Converts audio to text using Whisper (faster-whisper)
 */

import fs from 'node:fs';
import path from 'node:path';
import { systemPaths } from '../storage/path-builder.js';
import { storageClient } from '../storage/storage-client.js';
import {
  WhisperService,
  type AudioFormat,
  type ConversationalTurnResult,
  type WhisperConfig,
} from './providers/whisper-service.js';
import { getVoiceServiceConfig } from '../tts/voice-service-manager.js';
import { getUserContext } from '../storage/context.js';
import { getCurrentlyActiveUser } from '../auth/sessions.js';

export type { AudioFormat, ConversationalTurnResult, WhisperConfig };

export interface STTConfig {
  provider: 'whisper';
  whisper: WhisperConfig;
}

function resolveActiveUsername(explicitUsername?: string): string | undefined {
  const contextUsername = getUserContext()?.username;
  const candidate = explicitUsername !== undefined
    ? explicitUsername
    : (contextUsername !== undefined ? contextUsername : getCurrentlyActiveUser()?.username);
  if (!candidate || candidate === 'guest' || candidate === 'anonymous') {
    return undefined;
  }
  return candidate;
}

function readProfileVoiceConfig(username?: string): Record<string, any> | null {
  if (!username) return null;
  const result = storageClient.readSync({
    category: 'config',
    subcategory: 'etc',
    relativePath: 'voice.json',
    username,
    encoding: 'utf8',
  });
  if (!result.success) {
    if (typeof result.error === 'string' && result.error.startsWith('File not found:')) {
      return null;
    }
    throw new Error(result.error || `Failed to read voice configuration for profile "${username}"`);
  }
  return JSON.parse(result.data as string) as Record<string, any>;
}

function readGlobalVoiceConfig(): Record<string, any> | null {
  const configPath = path.join(systemPaths.etc, 'voice.json');
  if (!fs.existsSync(configPath)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(configPath, 'utf-8')) as Record<string, any>;
}

function buildWhisperConfig(username?: string): WhisperConfig {
  const profileVoice = readProfileVoiceConfig(username);
  const globalVoice = readGlobalVoiceConfig();
  const profileWhisper = profileVoice?.stt?.whisper ?? {};
  const globalWhisper = globalVoice?.stt?.whisper ?? {};
  const serviceConfig = getVoiceServiceConfig('whisper');

  const model = typeof serviceConfig.model === 'string' && serviceConfig.model.trim()
    ? serviceConfig.model.trim()
    : 'base.en';
  const device: WhisperConfig['device'] = serviceConfig.device === 'cuda' || serviceConfig.device === 'auto'
    ? serviceConfig.device
    : 'cpu';
  const computeType: WhisperConfig['computeType'] = serviceConfig.computeType === 'float16' || serviceConfig.computeType === 'float32'
    ? serviceConfig.computeType
    : 'int8';
  const language = typeof profileWhisper.language === 'string' && profileWhisper.language.trim()
    ? profileWhisper.language.trim()
    : typeof globalWhisper.language === 'string' && globalWhisper.language.trim()
      ? globalWhisper.language.trim()
      : 'en';

  const profileServer = profileWhisper.server && typeof profileWhisper.server === 'object'
    ? profileWhisper.server
    : {};
  const globalServer = globalWhisper.server && typeof globalWhisper.server === 'object'
    ? globalWhisper.server
    : {};
  const useServer = typeof profileServer.useServer === 'boolean'
    ? profileServer.useServer
    : typeof globalServer.useServer === 'boolean'
      ? globalServer.useServer
      : true;
  const autoStart = typeof profileServer.autoStart === 'boolean'
    ? profileServer.autoStart
    : typeof globalServer.autoStart === 'boolean'
      ? globalServer.autoStart
      : true;

  return {
    model,
    device,
    computeType,
    language,
    server: {
      useServer,
      autoStart,
    },
  };
}

function resolvePersonaHotwords(username?: string): string | undefined {
  if (!username) return undefined;
  try {
    const read = storageClient.readSync({
      username,
      category: 'config',
      subcategory: 'persona',
      relativePath: 'core.json',
      encoding: 'utf8',
    });
    if (read.success && typeof read.data === 'string' && read.data.trim()) {
      const parsed = JSON.parse(read.data) as { identity?: { name?: unknown } };
      const name = parsed?.identity?.name;
      if (typeof name === 'string' && name.trim()) {
        return name.trim();
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Transcribe audio buffer to text using Whisper
 */
export async function transcribeAudio(
  audioBuffer: Buffer,
  audioFormat: AudioFormat = 'wav',
  options?: { username?: string; signal?: AbortSignal },
): Promise<string> {
  const username = resolveActiveUsername(options?.username);
  const service = new WhisperService(buildWhisperConfig(username));
  const hotwords = resolvePersonaHotwords(username);

  return service.transcribe(
    audioBuffer,
    audioFormat,
    hotwords,
    options?.signal ? { signal: options.signal } : undefined,
  );
}

/**
 * Evaluate Smart Turn v3 completion and transcribe audio buffer when complete.
 */
export async function transcribeConversationalTurn(
  audioBuffer: Buffer,
  audioFormat: AudioFormat = 'wav',
  options?: { username?: string; signal?: AbortSignal; checkTurn?: boolean },
): Promise<ConversationalTurnResult> {
  const username = resolveActiveUsername(options?.username);
  const service = new WhisperService(buildWhisperConfig(username));
  const hotwords = resolvePersonaHotwords(username);

  return service.transcribeTurn(
    audioBuffer,
    audioFormat,
    hotwords,
    {
      ...(options?.signal ? { signal: options.signal } : {}),
      ...(options?.checkTurn !== undefined ? { checkTurn: options.checkTurn } : {}),
    },
  );
}

/**
 * Get STT status and configuration
 */
export async function getSTTStatus(username?: string): Promise<{
  provider: string;
  model: string;
  device: string;
  computeType: string;
  serverUrl?: string;
  serverAvailable?: boolean;
  available: boolean;
  error?: string;
}> {
  const resolvedUsername = resolveActiveUsername(username);
  const service = new WhisperService(buildWhisperConfig(resolvedUsername));
  return service.getStatus();
}

/**
 * Stop the Whisper server
 */
export async function stopWhisperServer(): Promise<void> {
  const service = new WhisperService(buildWhisperConfig(resolveActiveUsername()));
  await service.stopServer();
}
