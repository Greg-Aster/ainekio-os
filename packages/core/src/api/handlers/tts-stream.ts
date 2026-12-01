import fs from 'node:fs';
import path from 'node:path';
import type { UnifiedHandler } from '../types.js';
import { badRequestResponse, errorResponse, streamResponse } from '../types.js';
import { systemPaths } from '../../path-builder.js';
import { isProfileLockedError } from '../../profile-sync.js';
import { storageClient } from '../../storage-client.js';
import { createKokoroTTSService, generateSpeech } from '../../tts.js';
import { splitSpeechText } from '../../tts/speech-chunks.js';
import type { KokoroStreamChunk } from '../../tts/providers/kokoro-service.js';
import type { TTSConfig } from '../../tts/interface.js';

const LOGICAL_VOICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const LANG_CODE_RE = /^[A-Za-z-]{1,16}$/;

function isValidLogicalVoiceId(value: unknown): value is string {
  return (
    typeof value === 'string'
    && LOGICAL_VOICE_ID_RE.test(value)
    && !value.includes('..')
    && !value.includes('/')
    && !value.includes('\\')
  );
}

function isValidPositiveRate(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function sse(data: Record<string, unknown>): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

type ProviderResolution =
  | { ok: true; provider: TTSConfig['provider'] }
  | { ok: false; status: number; error: string };

function readJsonObject(raw: string): Record<string, any> | null {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function resolveUserProvider(username: string, role: string): ProviderResolution {
  let configuredProvider: unknown;

  if (role !== 'guest') {
    const profileRead = storageClient.readSync({
      username,
      category: 'config',
      subcategory: 'etc',
      relativePath: 'voice.json',
      encoding: 'utf8',
    });

    if (profileRead.success && typeof profileRead.data === 'string') {
      const parsed = readJsonObject(profileRead.data);
      if (!parsed) {
        console.error('[TTS Stream] Invalid profile voice configuration JSON for', username);
        return { ok: false, status: 500, error: 'Invalid voice configuration' };
      }
      configuredProvider = parsed.tts?.provider;
    } else if (!profileRead.success && profileRead.error) {
      if (isProfileLockedError(new Error(profileRead.error))) {
        return { ok: false, status: 423, error: 'Profile is locked. Please unlock with your encryption password.' };
      }
      if (!profileRead.error.includes('File not found')) {
        console.error('[TTS Stream] Failed to read profile voice configuration:', profileRead.error);
        return { ok: false, status: 500, error: 'Invalid voice configuration' };
      }
    }
  }

  if (configuredProvider === undefined) {
    const globalPath = path.join(systemPaths.etc, 'voice.json');
    if (fs.existsSync(globalPath)) {
      const parsed = readJsonObject(fs.readFileSync(globalPath, 'utf8'));
      if (!parsed) {
        console.error('[TTS Stream] Invalid global voice configuration JSON');
        return { ok: false, status: 500, error: 'Invalid voice configuration' };
      }
      configuredProvider = parsed.tts?.provider;
    }
  }

  if (configuredProvider === 'piper' || configuredProvider === 'kokoro') {
    return { ok: true, provider: configuredProvider };
  }
  if (configuredProvider !== undefined) {
    return { ok: false, status: 500, error: 'Unsupported TTS provider in voice configuration' };
  }
  return { ok: false, status: 500, error: 'Voice configuration not found' };
}

export const handleTtsStream: UnifiedHandler = async (req) => {
  if (!req?.user?.isAuthenticated) {
    return errorResponse('Authentication required', 401);
  }

  try {
    const {
      text,
      provider,
      voice,
      voiceId,
      speed,
      speakingRate,
      langCode,
      requestId,
    } = req.body ?? {};

    if (!text || typeof text !== 'string') {
      return badRequestResponse('Text is required');
    }

    if (provider !== undefined && provider !== 'piper' && provider !== 'kokoro') {
      return badRequestResponse('Unsupported TTS provider');
    }

    if (voiceId !== undefined && !isValidLogicalVoiceId(voiceId)) {
      return badRequestResponse('Invalid voiceId');
    }

    if (voice !== undefined && !isValidLogicalVoiceId(voice)) {
      return badRequestResponse('Invalid voice');
    }

    if (speakingRate !== undefined && !isValidPositiveRate(speakingRate)) {
      return badRequestResponse('speakingRate must be a finite positive number');
    }

    if (speed !== undefined && !isValidPositiveRate(speed)) {
      return badRequestResponse('speed must be a finite positive number');
    }

    if (langCode !== undefined && (typeof langCode !== 'string' || !LANG_CODE_RE.test(langCode))) {
      return badRequestResponse('Invalid langCode');
    }

    if (requestId !== undefined && typeof requestId !== 'string') {
      return badRequestResponse('Invalid requestId');
    }

    let selectedProvider: TTSConfig['provider'];
    if (provider === 'piper' || provider === 'kokoro') {
      selectedProvider = provider;
    } else {
      const resolved = resolveUserProvider(req.user.username, req.user.role);
      if (!resolved.ok) {
        return errorResponse(resolved.error, resolved.status);
      }
      selectedProvider = resolved.provider;
    }

    const resolvedRate = speakingRate ?? speed;
    const resolvedVoice = voiceId || voice;

    if (selectedProvider === 'kokoro') {
      return await handleKokoroTtsStream(req.user.username, req.signal, {
        text,
        voice: resolvedVoice,
        speed: resolvedRate,
        langCode,
        requestId,
      });
    }

    const paragraphs = splitSpeechText(text);
    if (paragraphs.length === 0) {
      return badRequestResponse('No content to process');
    }

    const response = streamResponse(streamGeneratedSpeech({
      paragraphs,
      selectedProvider,
      username: req.user.username,
      signal: req.signal,
      voice: resolvedVoice,
      speed: resolvedRate,
    }));

    return {
      ...response,
      headers: {
        ...response.headers,
        'X-Accel-Buffering': 'no',
      },
    };
  } catch (error) {
    if ((error as Error)?.name === 'AbortError' || req.signal?.aborted) {
      return { status: 499, data: null };
    }
    console.error('[TTS Stream API] Error:', error);
    const message = error instanceof Error && /voice configuration/i.test(error.message)
      ? 'Invalid voice configuration'
      : 'Speech synthesis failed';
    return errorResponse(message, 500);
  }
};

async function handleKokoroTtsStream(
  username: string,
  signal: AbortSignal | undefined,
  params: {
    text: string;
    voice?: string;
    speed?: number;
    langCode?: string;
    requestId?: string;
  },
) {
  const service = createKokoroTTSService(username);
  const response = streamResponse(streamKokoroSpeech(service.synthesizeStream(params.text, {
    signal,
    voice: params.voice,
    speakingRate: params.speed,
    langCode: params.langCode,
    requestId: params.requestId,
  })));
  return {
    ...response,
    headers: {
      ...response.headers,
      'X-Accel-Buffering': 'no',
    },
  };
}

async function* streamKokoroSpeech(
  chunks: AsyncIterable<KokoroStreamChunk>,
): AsyncGenerator<string> {
  let totalChunks = 0;
  try {
    for await (const chunk of chunks) {
      totalChunks = chunk.total;
      yield sse({
        chunk_index: chunk.index,
        sentence_index: chunk.index,
        total_sentences: chunk.total,
        audio_base64: chunk.audio.toString('base64'),
        audio_size: chunk.audio.length,
        is_final: chunk.isFinal,
        synthesis_ms: chunk.synthesisMs,
        cache_hit: chunk.cacheHit,
      });
    }
    yield sse({ event: 'complete', total_chunks: totalChunks });
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') return;
    console.error('[TTS Stream] Kokoro synthesis failed:', error);
    yield sse({ event: 'error', error: 'Speech synthesis failed' });
  }
}

async function* streamGeneratedSpeech(params: {
  paragraphs: string[];
  selectedProvider: TTSConfig['provider'];
  username: string;
  signal: AbortSignal | undefined;
  voice?: string;
  speed?: number;
}): AsyncGenerator<string> {
  const lookahead = 1;
  const controller = new AbortController();
  const signal = params.signal ? AbortSignal.any([params.signal, controller.signal]) : controller.signal;
  const pendingGenerations = new Map<number, Promise<{ audio: Buffer } | { error: unknown }>>();

  const startPrefetch = (index: number) => {
    if (index >= params.paragraphs.length) return;
    if (pendingGenerations.has(index)) return;
    if (signal.aborted) return;

    const paragraph = params.paragraphs[index];

    const promise = generateSpeech(paragraph, {
      provider: params.selectedProvider,
      voice: params.voice,
      speakingRate: params.speed,
      username: params.username,
      signal,
    }).then(audio => ({ audio }), error => ({ error }));

    pendingGenerations.set(index, promise);
  };

  try {
    for (let i = 0; i < Math.min(lookahead + 1, params.paragraphs.length); i++) {
      startPrefetch(i);
    }

    for (let i = 0; i < params.paragraphs.length; i++) {
      signal.throwIfAborted();

      startPrefetch(i);
      for (let j = i + 1; j <= i + lookahead && j < params.paragraphs.length; j++) {
        startPrefetch(j);
      }

      const result = await pendingGenerations.get(i);
      pendingGenerations.delete(i);
      if (!result) throw new Error(`Missing synthesis for phrase ${i}`);
      if ('error' in result) throw result.error;
      const audioBuffer = result.audio;
      if (audioBuffer.length === 0) throw new Error(`Empty audio for phrase ${i}`);
      signal.throwIfAborted();

      yield sse({
        chunk_index: i,
        sentence_index: i,
        total_sentences: params.paragraphs.length,
        audio_base64: audioBuffer.toString('base64'),
        audio_size: audioBuffer.length,
        is_final: i === params.paragraphs.length - 1,
      });
    }

    yield sse({ event: 'complete', total_chunks: params.paragraphs.length });
  } catch (error) {
    if ((error as Error)?.name === 'AbortError') {
      return;
    }
    console.error('[TTS Stream] Error:', error);
    yield sse({ event: 'error', error: 'Speech synthesis failed' });
  } finally {
    controller.abort();
    await Promise.allSettled(pendingGenerations.values());
  }
}
