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

let transcribeAudio: TranscribeAudioFn | null = null;

async function ensureImports(): Promise<boolean> {
  if (transcribeAudio !== null) return true;

  try {
    const sttModule = await import('../../stt.js');
    transcribeAudio = sttModule.transcribeAudio as TranscribeAudioFn;
    return true;
  } catch {
    return false;
  }
}

/**
 * POST /api/stt
 * Body: raw binary audio (e.g., audio/webm or audio/wav)
 * Query: ?format=webm|wav|mp3 (default: webm)
 * Returns: { transcript }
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

    // Body should be raw binary buffer
    const buf = req.rawBody;

    if (!buf || buf.length === 0) {
      return { status: 400, error: 'Empty audio body' };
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
