import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { listTrainingBaseModels } from '../../training/training-launch.js';
import {
  mapTrainingHandlerError,
  requireOwnerTrainingAccess,
  trainingSuccess,
} from './training-access.js';

export async function handleGetTrainingModels(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;

  try {
    return trainingSuccess({
      success: true,
      models: listTrainingBaseModels(req.user.username.trim()),
      cached: false,
      notes: {
        usage: 'Training uses native Hugging Face weights or a compatible local weight directory. Inference-only Ollama tags are not training bases.',
        setup_guide: '/user-guide#ai-training',
      },
    });
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to list training models', {
      logPrefix: '[training-models]',
    });
  }
}
