import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { readTrainingOperations } from '../../training/training-process.js';
import {
  mapTrainingHandlerError,
  requireOwnerTrainingAccess,
  trainingSuccess,
} from './training-access.js';

export async function handleGetTrainingStatus(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;

  try {
    return trainingSuccess({ operations: readTrainingOperations(req.user.username.trim()) });
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to load training status', {
      logPrefix: '[training-status]',
    });
  }
}
