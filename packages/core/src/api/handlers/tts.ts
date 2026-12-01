/**
 * TTS Handlers
 *
 * Text-to-speech generation endpoint.
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { errorResponse, badRequestResponse } from '../types.js';
import { generateSpeech, generateMultiVoiceSpeech } from '../../tts.js';

type TTSProvider = 'piper' | 'kokoro';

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

/**
 * POST /api/tts - Generate speech from text
 */
export async function handleTtsGenerate(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req?.user?.isAuthenticated) {
    return errorResponse('Authentication required', 401);
  }

  const { text, provider, model, voiceId, models, speakingRate, speed, langCode } = req.body || {};

  if (!text || typeof text !== 'string') {
    return badRequestResponse('Text is required');
  }

  if (provider !== undefined && provider !== 'piper' && provider !== 'kokoro') {
    return badRequestResponse('Unsupported TTS provider');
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

  const resolvedRate = speakingRate ?? speed;

  try {
    const selectedProvider = provider as TTSProvider | undefined;
    let audioBuffer: Buffer;

    // Check if multi-voice mode is requested (for Mutant Super Intelligence)
    if (models && models.length > 0) {
      const multiProvider = selectedProvider === 'kokoro' ? 'piper' : selectedProvider;
      audioBuffer = await generateMultiVoiceSpeech(text, models, {
        speakingRate: resolvedRate,
        provider: multiProvider as 'piper' | undefined,
        username: req.user.username,
        signal: req.signal,
      });
    } else {
      // Single voice generation
      audioBuffer = await generateSpeech(text, {
        voice: voiceId || model,
        speakingRate: resolvedRate,
        langCode,
        provider: selectedProvider,
        username: req.user.username,
        signal: req.signal,
      });
    }

    // Return binary audio response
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
