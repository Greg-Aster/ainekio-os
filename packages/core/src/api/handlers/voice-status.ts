/**
 * Voice Status API Handlers
 *
 * Unified handlers for voice system status.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';
import { getTTSStatus } from '../../tts/tts.js';

function sanitizeTtsStatus(ttsStatus: Record<string, any>) {
  const {
    modelPath: _modelPath,
    configPath: _configPath,
    voicepackPath: _voicepackPath,
    kokoroDir: _kokoroDir,
    serverUrl: _serverUrl,
    error: rawError,
    ...safeRest
  } = ttsStatus;

  let sanitizedError: string | undefined;
  if (typeof rawError === 'string' && rawError.trim()) {
    sanitizedError = /(?:\/|\\|:\/\/)/.test(rawError)
      ? 'TTS service unavailable'
      : rawError;
  }

  return {
    ...safeRest,
    ...(sanitizedError !== undefined ? { error: sanitizedError } : {}),
  };
}

/**
 * GET /api/voice-status - Get voice system status including TTS availability
 */
export async function handleGetVoiceStatus(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { user } = req;

  if (!user?.isAuthenticated) {
    return { status: 401, error: 'Authentication required' };
  }

  try {
    const username = user.username;

    // Get TTS status (provider, server availability)
    const ttsStatus = await getTTSStatus();
    if (!ttsStatus.available) {
      console.log('[voice-status] TTS unavailable:', ttsStatus.error || 'server not responding');
    }

    return successResponse({
      tts: sanitizeTtsStatus(ttsStatus),
      username,
    });
  } catch (error) {
    console.error('[voice-status] GET error:', error);
    return { status: 500, error: 'Failed to load voice status' };
  }
}
