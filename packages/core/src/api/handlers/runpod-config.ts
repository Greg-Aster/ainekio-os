/**
 * RunPod Config API Handlers
 *
 * Returns the existing RunPod configuration for owner users.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { loadRunpodConfig, saveRunpodConfig } from '../../training/runpod-config.js';
import {
  hasPrototypePollutionKeys,
  isPlainObject,
  mapTrainingHandlerError,
  requireOwnerTrainingAccess,
  trainingFailure,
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
      serverlessEndpointId: config.serverlessEndpointId ?? null,
    });
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to load RunPod configuration', {
      logPrefix: '[runpod-config]',
    });
  }
}

/**
 * POST /api/runpod/config - Update RunPod configuration fields including Serverless endpoint ID (owner only)
 */
export async function handleUpdateRunpodConfig(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;
  if (!isPlainObject(req.body) || hasPrototypePollutionKeys(req.body)) {
    return trainingFailure('RunPod configuration payload must be an object', 400);
  }
  try {
    const body = req.body as Record<string, unknown>;
    const updates: Record<string, string | null> = {};
    if (Object.hasOwn(body, 'apiKey') && typeof body.apiKey === 'string' && body.apiKey.trim()) {
      updates.apiKey = body.apiKey.trim();
    }
    if (Object.hasOwn(body, 'templateId')) {
      updates.templateId = typeof body.templateId === 'string' ? (body.templateId.trim() || null) : null;
    }
    if (Object.hasOwn(body, 'gpuType')) {
      updates.gpuType = typeof body.gpuType === 'string' ? (body.gpuType.trim() || null) : null;
    }
    if (Object.hasOwn(body, 'serverlessEndpointId')) {
      updates.serverlessEndpointId = typeof body.serverlessEndpointId === 'string'
        ? (body.serverlessEndpointId.trim() || null)
        : null;
    }
    const saved = saveRunpodConfig(req.user.username.trim(), updates);
    return trainingSuccess({
      success: true,
      configured: Boolean(saved.apiKey),
      hasApiKey: Boolean(saved.apiKey),
      apiKeyPreview: maskApiKey(saved.apiKey),
      templateId: saved.templateId,
      gpuType: saved.gpuType,
      serverlessEndpointId: saved.serverlessEndpointId ?? null,
    });
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to update RunPod configuration', {
      logPrefix: '[runpod-config]',
    });
  }
}
