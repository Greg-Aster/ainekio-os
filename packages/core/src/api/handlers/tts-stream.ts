import fs from 'node:fs';
import path from 'node:path';
import type { UnifiedHandler } from '../types.js';
import { badRequestResponse, errorResponse, streamResponse } from '../types.js';
import { systemPaths } from '../../path-builder.js';
import { isProfileLockedError } from '../../profile-sync.js';
import { storageClient } from '../../storage-client.js';
import {
  KIOLEC_MAX_ROOT_MIDI_Q2,
  KIOLEC_MAX_TEMPO_Q6,
  KIOLEC_MAX_WARMTH_Q7,
  KIOLEC_MIN_TEMPO_Q6,
  createTTSService,
  isSupportedTTSProvider,
  normalizeSpeechText,
  resolveEffectiveTTSProvider,
  type KiolecConfig,
  type TTSAffectScalars,
  type TTSConfig,
  type TTSDialogueMode,
  type TTSStreamChunk,
} from '../../tts.js';
import { splitSpeechText } from '../../tts/speech-chunks.js';
import { readForegroundMindState } from '../../subconscious-governor/foreground-mind.js';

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

function parseOptionalAffect(raw: unknown): TTSAffectScalars | null | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const out: TTSAffectScalars = {};
  for (const key of ['valence', 'arousal', 'socialWarmth', 'restlessness', 'cognitiveLoad'] as const) {
    if (obj[key] !== undefined) {
      if (typeof obj[key] !== 'number' || !Number.isFinite(obj[key])) return null;
      out[key] = obj[key];
    }
  }
  return out;
}

function parseOptionalKiolecOverrides(raw: unknown): Partial<KiolecConfig> | null | undefined {
  if (raw === undefined) return undefined;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const out: Partial<KiolecConfig> = {};
  if (obj.rootMidiQ2 !== undefined) {
    if (typeof obj.rootMidiQ2 !== 'number' || !Number.isFinite(obj.rootMidiQ2)
      || obj.rootMidiQ2 < 0 || obj.rootMidiQ2 > KIOLEC_MAX_ROOT_MIDI_Q2) return null;
    out.rootMidiQ2 = Math.round(obj.rootMidiQ2);
  }
  if (obj.tempoScaleQ6 !== undefined) {
    if (typeof obj.tempoScaleQ6 !== 'number' || !Number.isFinite(obj.tempoScaleQ6)
      || obj.tempoScaleQ6 < KIOLEC_MIN_TEMPO_Q6 || obj.tempoScaleQ6 > KIOLEC_MAX_TEMPO_Q6) return null;
    out.tempoScaleQ6 = Math.round(obj.tempoScaleQ6);
  }
  if (obj.warmthTiltQ7 !== undefined) {
    if (typeof obj.warmthTiltQ7 !== 'number' || !Number.isFinite(obj.warmthTiltQ7)
      || obj.warmthTiltQ7 < 0 || obj.warmthTiltQ7 > KIOLEC_MAX_WARMTH_Q7) return null;
    out.warmthTiltQ7 = Math.round(obj.warmthTiltQ7);
  }
  if (obj.affectModulation !== undefined) {
    if (typeof obj.affectModulation !== 'boolean') return null;
    out.affectModulation = obj.affectModulation;
  }
  return out;
}

function readAmbientAffect(username: string): TTSAffectScalars | undefined {
  if (!username || username === 'anonymous' || username === 'guest') return undefined;
  try {
    const affect = readForegroundMindState(username).affect;
    return {
      valence: affect.valence,
      arousal: affect.arousal,
      socialWarmth: affect.socialWarmth,
      restlessness: affect.restlessness,
      cognitiveLoad: affect.cognitiveLoad,
    };
  } catch {
    return undefined;
  }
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

function resolveUserProvider(
  username: string,
  role: string,
  mode: TTSDialogueMode = 'conversation',
): ProviderResolution {
  let profileProvider: unknown;
  let profileInnerProvider: unknown;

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
      profileProvider = parsed.tts?.provider;
      profileInnerProvider = parsed.tts?.innerProvider;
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

  let globalProvider: unknown;
  let globalInnerProvider: unknown;
  const globalPath = path.join(systemPaths.etc, 'voice.json');
  if ((profileProvider === undefined || profileInnerProvider === undefined) && fs.existsSync(globalPath)) {
    const parsed = readJsonObject(fs.readFileSync(globalPath, 'utf8'));
    if (!parsed) {
      console.error('[TTS Stream] Invalid global voice configuration JSON');
      return { ok: false, status: 500, error: 'Invalid voice configuration' };
    }
    globalProvider = parsed.tts?.provider;
    globalInnerProvider = parsed.tts?.innerProvider;
  }

  const configuredProvider = profileProvider ?? globalProvider;
  const configuredInnerProvider = profileInnerProvider ?? globalInnerProvider;

  if (typeof configuredProvider === 'string') {
    const effective = resolveEffectiveTTSProvider(
      {
        provider: configuredProvider,
        innerProvider: typeof configuredInnerProvider === 'string' ? configuredInnerProvider : undefined,
      },
      mode,
    );
    if (isSupportedTTSProvider(effective)) {
      return { ok: true, provider: effective };
    }
    return { ok: false, status: 500, error: 'Unsupported TTS provider in voice configuration' };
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
      mode,
      innerMode,
      affect,
      kiolec,
    } = req.body ?? {};

    if (!text || typeof text !== 'string') {
      return badRequestResponse('Text is required');
    }

    if (provider !== undefined && !isSupportedTTSProvider(provider)) {
      return badRequestResponse('Unsupported TTS provider');
    }

    if (mode !== undefined && mode !== 'conversation' && mode !== 'inner') {
      return badRequestResponse('mode must be "conversation" or "inner"');
    }

    if (innerMode !== undefined && typeof innerMode !== 'boolean') {
      return badRequestResponse('innerMode must be boolean');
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

    const parsedAffect = parseOptionalAffect(affect);
    if (parsedAffect === null) {
      return badRequestResponse('Invalid affect scalars');
    }

    const parsedKiolec = parseOptionalKiolecOverrides(kiolec);
    if (parsedKiolec === null) {
      return badRequestResponse('Invalid Kiolec tuning overrides');
    }

    const resolvedMode: TTSDialogueMode = mode === 'inner' || innerMode === true ? 'inner' : 'conversation';
    const resolvedInnerMode = innerMode === true || resolvedMode === 'inner';

    let selectedProvider: TTSConfig['provider'];
    if (isSupportedTTSProvider(provider)) {
      selectedProvider = provider;
    } else {
      const resolved = resolveUserProvider(req.user.username, req.user.role, resolvedMode);
      if (!resolved.ok) {
        return errorResponse(resolved.error, resolved.status);
      }
      selectedProvider = resolved.provider;
    }

    const cleanedText = normalizeSpeechText(text);
    if (!cleanedText || splitSpeechText(cleanedText).length === 0) {
      return badRequestResponse('No content to process');
    }

    const resolvedRate = speakingRate ?? speed;
    const resolvedVoice = voiceId || voice;
    const resolvedAffect = parsedAffect ?? (selectedProvider === 'kiolec' ? readAmbientAffect(req.user.username) : undefined);
    const service = createTTSService(selectedProvider, req.user.username, {
      mode: resolvedMode,
      ...(parsedKiolec ? { kiolec: parsedKiolec } : {}),
    });

    const response = streamResponse(streamTTSChunks(service.synthesizeStream(cleanedText, {
      signal: req.signal,
      voice: resolvedVoice,
      speakingRate: resolvedRate,
      langCode,
      requestId,
      mode: resolvedMode,
      innerMode: resolvedInnerMode,
      ...(parsedKiolec ? { kiolec: parsedKiolec } : {}),
      ...(resolvedAffect ? { affect: resolvedAffect } : {}),
    })));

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

async function* streamTTSChunks(
  chunks: AsyncIterable<TTSStreamChunk>,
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
    console.error('[TTS Stream] Synthesis failed:', error);
    yield sse({ event: 'error', error: 'Speech synthesis failed' });
  }
}
