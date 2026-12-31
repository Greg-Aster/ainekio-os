/**
 * TTS Handlers
 *
 * Text-to-speech generation endpoint.
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { errorResponse, badRequestResponse } from '../types.js';
import {
  generateSpeech,
  generateMultiVoiceSpeech,
  isSupportedTTSProvider,
  normalizeSpeechText,
  type TTSAffectScalars,
  type TTSDialogueMode,
  type TTSProvider,
} from '../../tts/tts.js';
import { summarizeEnvironmentBridgeState } from '../../environment-interface/store.js';
import { parseOptionalKiolecOverrides } from '../../tts/interface.js';
import { readForegroundMindState } from '../../subconscious-governor/foreground-mind.js';

const LOGICAL_VOICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const LANG_CODE_RE = /^[A-Za-z-]{1,16}$/;
const SOURCE_ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;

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

export function activeDisplayFace(): string | undefined {
  const sessions = summarizeEnvironmentBridgeState().sessions.filter(s => s.status === 'connected');
  if (sessions.length !== 1) return undefined;
  const body = sessions[0]?.latestObservation?.state?.body as Record<string, unknown> | undefined;
  return body?.authenticated && typeof body.activeFace === 'string' ? body.activeFace : undefined;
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

/**
 * POST /api/tts - Generate speech from text
 */
export async function handleTtsGenerate(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req?.user?.isAuthenticated) {
    return errorResponse('Authentication required', 401);
  }

  const {
    text,
    provider,
    model,
    voiceId,
    models,
    speakingRate,
    speed,
    langCode,
    mode,
    source,
    innerMode,
    affect,
    kiolec,
  } = req.body || {};

  if (!text || typeof text !== 'string') {
    return badRequestResponse('Text is required');
  }

  if (provider !== undefined && !isSupportedTTSProvider(provider)) {
    return badRequestResponse('Unsupported TTS provider');
  }

  if (mode !== undefined && mode !== 'conversation' && mode !== 'inner') {
    return badRequestResponse('mode must be "conversation" or "inner"');
  }

  if (source !== undefined && (typeof source !== 'string' || !SOURCE_ID_RE.test(source))) {
    return badRequestResponse('Invalid source');
  }

  if (innerMode !== undefined && typeof innerMode !== 'boolean') {
    return badRequestResponse('innerMode must be boolean');
  }

  if (voiceId !== undefined && !isValidLogicalVoiceId(voiceId)) {
    return badRequestResponse('Invalid voiceId');
  }

  if (model !== undefined && !isValidLogicalVoiceId(model)) {
    return badRequestResponse('Invalid model');
  }

  if (models !== undefined) {
    if (!Array.isArray(models) || !models.every(isValidLogicalVoiceId)) {
      return badRequestResponse('Invalid models list');
    }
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

  const parsedAffect = parseOptionalAffect(affect);
  if (parsedAffect === null) {
    return badRequestResponse('Invalid affect scalars');
  }

  const parsedKiolec = parseOptionalKiolecOverrides(kiolec);
  if (parsedKiolec === null) {
    return badRequestResponse('Invalid Kiolec tuning overrides');
  }

  const cleanedText = normalizeSpeechText(text);
  if (!cleanedText) {
    return badRequestResponse('No speakable text to synthesize');
  }

  const resolvedRate = speakingRate ?? speed;
  const resolvedMode: TTSDialogueMode = mode === 'inner' || innerMode === true ? 'inner' : 'conversation';
  const resolvedInnerMode = innerMode === true || resolvedMode === 'inner';

  try {
    const selectedProvider = provider as TTSProvider | undefined;
    let audioBuffer: Buffer;

    // Check if multi-voice mode is requested (for Mutant Super Intelligence)
    if (models && models.length > 0) {
      const multiProvider = selectedProvider === 'kokoro' || selectedProvider === 'kiolec'
        ? 'piper'
        : selectedProvider;
      audioBuffer = await generateMultiVoiceSpeech(cleanedText, models, {
        speakingRate: resolvedRate,
        provider: multiProvider as 'piper' | undefined,
        username: req.user.username,
        signal: req.signal,
      });
    } else {
      const resolvedAffect = parsedAffect ?? readAmbientAffect(req.user.username);
      audioBuffer = await generateSpeech(cleanedText, {
        voice: voiceId || model,
        speakingRate: resolvedRate,
        langCode,
        mode: resolvedMode,
        ...(source ? { source } : {}),
        innerMode: resolvedInnerMode,
        displayFace: activeDisplayFace,
        ...(parsedKiolec ? { kiolec: parsedKiolec } : {}),
        ...(resolvedAffect ? { affect: resolvedAffect } : {}),
        provider: selectedProvider,
        username: req.user.username,
        signal: req.signal,
      });
    }

    return {
      status: 200,
      binary: audioBuffer,
      contentType: 'audio/wav',
      headers: {
        'Content-Length': String(audioBuffer.length),
        'Cache-Control': 'private, no-store',
      },
    };
  } catch (error) {
    if ((error as Error)?.name === 'AbortError' || req.signal?.aborted) {
      return { status: 499, error: 'Client Closed Request' };
    }
    console.error('[TTS API] Error:', error);
    return errorResponse('Speech generation failed', 500);
  }
}
