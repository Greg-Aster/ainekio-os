import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { audit } from '../../audit.js';
import { getAutomaticTrainingStatus, saveAutomaticTrainingConfig } from '../../training-automation.js';
import {
  hasPrototypePollutionKeys,
  isPlainObject,
  mapTrainingHandlerError,
  requireOwnerTrainingAccess,
  trainingFailure,
  trainingSuccess,
} from './training-access.js';

function classifyAutomaticTrainingError(error: Error): { status: number; message?: string } | null {
  const message = error.message;
  if (
    /automatic training configuration|must be|LoRA training requires|Select a supported GGUF quantization|mode_filter is invalid|Training configuration is required|not launchable/i.test(message)
  ) {
    return { status: 400, message };
  }
  return null;
}

export async function handleGetAutomaticTraining(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;

  try {
    return trainingSuccess(getAutomaticTrainingStatus(req.user.username.trim()));
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to load automatic training status', {
      logPrefix: '[training-automation]',
    });
  }
}

export async function handleUpdateAutomaticTraining(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;

  if (!isPlainObject(req.body) || hasPrototypePollutionKeys(req.body)) {
    return trainingFailure('Automatic training configuration must be an object', 400);
  }

  const username = req.user.username.trim();
  try {
    const saved = saveAutomaticTrainingConfig(username, req.body);

    audit({
      level: 'info',
      category: 'action',
      event: 'training_automatic_updated',
      actor: username,
      details: {
        username,
        enabled: saved.enabled,
        method: saved.method,
        trainingTarget: saved.trainingTarget,
      },
    });

    return trainingSuccess({ ...getAutomaticTrainingStatus(username), success: true });
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to update automatic training configuration', {
      logPrefix: '[training-automation]',
      classify: classifyAutomaticTrainingError,
    });
  }
}
