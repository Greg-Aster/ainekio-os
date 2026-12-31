/**
 * Speech-to-Text (STT) API Handler
 *
 * POST /api/stt - Transcribe audio
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';

type AudioFormat = 'webm' | 'wav' | 'mp3';
const ALLOWED_AUDIO_FORMATS = new Set<AudioFormat>(['wav', 'webm', 'mp3']);

type TranscribeAudioFn = (
  buf: Buffer,
  format: AudioFormat,
  options?: { username?: string; signal?: AbortSignal },
) => Promise<string>;

type TranscribeConversationalTurnFn = (
  buf: Buffer,
  format: AudioFormat,
  options?: { username?: string; signal?: AbortSignal; checkTurn?: boolean },
) => Promise<{ transcript: string; turnComplete: boolean; turnProbability?: number }>;

let transcribeAudio: TranscribeAudioFn | null = null;
let transcribeConversationalTurn: TranscribeConversationalTurnFn | null = null;

async function ensureImports(): Promise<boolean> {
  if (transcribeAudio !== null) return true;

  try {
    const sttModule = await import('../../stt/stt.js');
    transcribeAudio = sttModule.transcribeAudio as TranscribeAudioFn;
    transcribeConversationalTurn =
      (sttModule.transcribeConversationalTurn as TranscribeConversationalTurnFn | undefined) ?? null;
    return true;
  } catch {
    return false;
  }
}

/**
 * POST /api/stt
 * Body: raw binary audio (e.g., audio/webm or audio/wav)
 * Query: ?format=webm|wav|mp3&checkTurn=0|1 (default: webm)
 * Returns: { transcript, turnComplete?, turnProbability? }
 */
export async function handleStt(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req?.user?.isAuthenticated) {
    return { status: 401, error: 'Authentication required' };
  }

  try {
    if (!await ensureImports()) {
      return { status: 500, error: 'STT service unavailable' };
    }

    const rawFormat = req.query?.format;
    const normalizedFormat = rawFormat === undefined || rawFormat === ''
      ? 'webm'
      : rawFormat.trim().toLowerCase();
    if (!ALLOWED_AUDIO_FORMATS.has(normalizedFormat as AudioFormat)) {
      return { status: 400, error: 'Invalid audio format. Supported formats: wav, webm, mp3' };
    }
    const format = normalizedFormat as AudioFormat;
    const checkTurn = req.query?.checkTurn === '1' || req.query?.checkTurn === 'true';

    // Body should be raw binary buffer
    const buf = req.rawBody;

    if (!buf || buf.length === 0) {
      return { status: 400, error: 'Empty audio body' };
    }

    if (checkTurn && transcribeConversationalTurn) {
      const turn = await transcribeConversationalTurn(buf, format, {
        username: req.user.username,
        signal: req.signal,
        checkTurn: true,
      });
      return successResponse(turn);
    }

    const transcript = await transcribeAudio!(buf, format, {
      username: req.user.username,
      signal: req.signal,
    });

    return successResponse({ transcript });
  } catch (error) {
    if ((error as Error)?.name === 'AbortError' || req.signal?.aborted) {
      return { status: 499, error: 'Client Closed Request' };
    }
    console.error('[stt] Error:', error);
    return { status: 500, error: 'Speech transcription failed' };
  }
}
