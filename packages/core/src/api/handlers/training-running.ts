/**
 * Training Running API Handler
 *
 * GET whether a training process is currently running.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { listTrainingProcesses } from '../../training/training-process.js';
import {
  mapTrainingHandlerError,
  requireOwnerTrainingAccess,
  trainingSuccess,
} from './training-access.js';

/**
 * GET /api/training/running - Check if any training is running
 */
export async function handleGetTrainingRunning(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;

  const username = req.user.username.trim();
  try {
    const running = listTrainingProcesses().find(item => item.username === username);
    if (running) {
      return trainingSuccess({
        success: true,
        running: true,
        pid: running.pid,
        method: running.name,
        runLabel: running.runLabel,
        logFile: running.logFile,
        cancelling: Boolean(running.cancelRequestedAt),
      });
    }

    return trainingSuccess({
      success: true,
      running: false,
      pid: null,
    });
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to check training status', {
      logPrefix: '[training-running]',
    });
  }
}
