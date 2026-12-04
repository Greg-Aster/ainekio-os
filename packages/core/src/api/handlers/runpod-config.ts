/**
 * RunPod Config API Handlers
 *
 * Returns the existing RunPod configuration for owner users.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { loadRunpodConfig } from '../../runpod-config.js';
import {
  mapTrainingHandlerError,
  requireOwnerTrainingAccess,
  trainingSuccess,
} from './training-access.js';

function maskApiKey(apiKey: string | null): string | null {
  if (!apiKey) return null;
  const trimmed = apiKey.trim();
  if (!trimmed) return null;
  if (trimmed.length <= 4) return '••••';
  return `••••${trimmed.slice(-4)}`;
}

/**
 * GET /api/runpod/config - Get RunPod configuration metadata without exposing plaintext secrets (owner only)
 */
export async function handleGetRunpodConfig(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;

  try {
    const config = loadRunpodConfig(req.user.username.trim());
    const hasApiKey = Boolean(config.apiKey);

    return trainingSuccess({
      configured: hasApiKey,
      hasApiKey,
      apiKeyPreview: maskApiKey(config.apiKey),
      templateId: config.templateId,
      gpuType: config.gpuType,
    });
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to load RunPod configuration', {
      logPrefix: '[runpod-config]',
    });
  }
}
