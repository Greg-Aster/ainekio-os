/**
 * Voice Models API Handlers
 *
 * Returns logical Piper voice IDs for TTS based on current session profile.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';
import { systemPaths } from '../../storage/paths.js';
import { validateSession } from '../../auth/sessions.js';
import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_VOICE_ID = 'en_US-amy-medium';
const VALID_LOGICAL_VOICE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

function toLogicalVoiceId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const base = path.basename(trimmed, '.onnx');
  if (!base || !VALID_LOGICAL_VOICE_ID.test(base) || base.includes('..')) {
    return null;
  }
  return base;
}

function getDefaultVoiceModelId(): string {
  try {
    const voiceConfigPath = path.join(systemPaths.etc, 'voice.json');
    if (fs.existsSync(voiceConfigPath)) {
      const voiceConfig = JSON.parse(fs.readFileSync(voiceConfigPath, 'utf-8'));
      const configuredId = toLogicalVoiceId(voiceConfig?.tts?.piper?.voiceId ?? voiceConfig?.tts?.piper?.model);
      if (configuredId) return configuredId;
    }
  } catch (error) {
    console.error('[voice-models] Failed to load default voice config:', error);
  }
  return DEFAULT_VOICE_ID;
}

/**
 * GET /api/voice-models - Get logical voice model IDs for TTS
 */
export async function handleGetVoiceModels(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req?.user?.isAuthenticated) {
    return {
      status: 401,
      error: 'Authentication required',
    };
  }

  try {
    // Only active guest sessions can carry mutant-super-intelligence merged profile metadata
    const sessionId = req.user.role === 'guest'
      ? (req.sessionId || req.user.sessionId || req.metadata?.sessionToken)
      : undefined;
    const session = typeof sessionId === 'string' && sessionId
      ? validateSession(sessionId)
      : null;
    const validGuestSession = session && session.userId === req.user.userId ? session : null;

    // Check if mutant-super-intelligence is active
    const sourceProfile = validGuestSession?.metadata?.sourceProfile;
    const mergedProfiles = validGuestSession?.metadata?.mergedProfiles;

    if (sourceProfile === 'mutant-super-intelligence' && Array.isArray(mergedProfiles) && mergedProfiles.length > 0) {
      // For mutant mode, return logical Amy voice ID twice (pitch-shifted for dual-voice effect)
      const voicesDir = systemPaths.voiceModels;
      const amyVoice = path.join(voicesDir, `${DEFAULT_VOICE_ID}.onnx`);

      const voiceModels: string[] = [];

      if (fs.existsSync(amyVoice)) {
        voiceModels.push(DEFAULT_VOICE_ID, DEFAULT_VOICE_ID);
      } else if (fs.existsSync(voicesDir)) {
        const allVoices = fs.readdirSync(voicesDir)
          .filter(f => f.endsWith('.onnx'))
          .sort();
        for (const filename of allVoices) {
          const fallbackId = toLogicalVoiceId(filename);
          if (fallbackId) {
            voiceModels.push(fallbackId, fallbackId);
            break;
          }
        }
      }

      return successResponse({
        models: voiceModels,
        multiVoice: true,
        mergedProfiles,
      });
    }

    // Regular profile - return single logical voice ID
    return successResponse({
      models: [getDefaultVoiceModelId()],
      multiVoice: false,
    });
  } catch (error) {
    console.error('[voice-models] GET error:', error);
    return {
      status: 500,
      error: 'Failed to load voice models',
    };
  }
}
