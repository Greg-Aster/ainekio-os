/**
 * Training API Handlers
 *
 * Unified handlers for training configuration, dataset policy, launch, and cancellation endpoints.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { audit } from '../../system/audit.js';
import { stopTrainingProcesses } from '../../training/training-process.js';
import {
  readTrainingDataSettings,
  updateTrainingDataSettings,
  readProfileTrainingConfig,
  updateProfileTrainingConfig,
} from '../../training/training-config.js';
import { launchTrainingJob, validateTrainingLaunchConfig, type TrainingLaunchRequest } from '../../training/training-launch.js';
import { isTrainingTarget, parseTrainingDataSettings } from '../../training/training-schema.js';
import {
  hasPrototypePollutionKeys,
  isPlainObject,
  mapTrainingHandlerError,
  requireOwnerTrainingAccess,
  sanitizeClientErrorMessage,
  trainingFailure,
  trainingSuccess,
} from './training-access.js';

const LAUNCH_CONFIG_KEYS = [
  'base_model',
  'base_model_revision',
  'num_train_epochs',
  'max_samples',
  'monthly_training',
  'days_recent',
  'old_samples',
  'lora_rank',
  'lora_alpha',
  'learning_rate',
  'per_device_train_batch_size',
  'gradient_accumulation_steps',
  'max_seq_length',
  'quantization',
  'skipGguf',
  'load_in_4bit',
  'mode_filter',
] as const;

const ALLOWED_TRAINING_CONFIG_KEYS = new Set<string>([
  ...LAUNCH_CONFIG_KEYS,
  'trainingTarget',
]);

const ALLOWED_TRAINING_DATA_KEYS = new Set([
  'objective',
  'objectivesByMode',
  'includePersona',
  'memoryTypes',
  'maxSyntheticPercent',
  'evaluationPercent',
  'seed',
]);

function classifyTrainingLaunchError(error: Error): { status: number; message?: string } | null {
  const message = error.message;
  if (
    /Training (?:dtype|optimizer|data settings|sample|message|seed)|LoRA dropout|Reviewed (?:examples|split|training)|Invalid (?:training|mode training)|Sampling weight|maxSyntheticPercent|evaluationPercent|must be an? (?:object|boolean|integer)/i.test(message)
  ) {
    return { status: 400, message };
  }
  return null;
}

/**
 * GET /api/training-config - Get training configuration
 */
export async function handleGetTrainingConfig(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;

  try {
    const config = readProfileTrainingConfig(req.user.username.trim());
    return trainingSuccess(config);
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to load training configuration', {
      logPrefix: '[training-config-handler]',
    });
  }
}

/**
 * POST /api/training-config - Update training configuration
 */
export async function handleUpdateTrainingConfig(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;

  const { body } = req;
  if (!isPlainObject(body) || hasPrototypePollutionKeys(body)) {
    return trainingFailure('Invalid configuration data', 400);
  }
  if (Object.prototype.hasOwnProperty.call(body, 'automatic')) {
    return trainingFailure('Use /api/training/automatic to update automatic training policy', 400);
  }
  if (Object.prototype.hasOwnProperty.call(body, 'data')) {
    return trainingFailure('Use /api/training-data to update training data settings', 400);
  }

  const keys = Object.keys(body);
  if (keys.some(key => !ALLOWED_TRAINING_CONFIG_KEYS.has(key))) {
    return trainingFailure('Unsupported training setting', 400);
  }
  if (body.trainingTarget !== undefined && !isTrainingTarget(body.trainingTarget)) {
    return trainingFailure('Invalid training target', 400);
  }

  const updates: Record<string, unknown> = {};
  for (const key of keys) {
    updates[key] = body[key];
  }

  const username = req.user.username.trim();
  try {
    const merged = { ...readProfileTrainingConfig(username), ...updates };
    const launchCandidate: Record<string, unknown> = {};
    for (const key of LAUNCH_CONFIG_KEYS) {
      if (merged[key] !== undefined) {
        launchCandidate[key] = merged[key];
      }
    }
    const validation = validateTrainingLaunchConfig(launchCandidate);
    if (validation) return trainingFailure(validation, 400);

    const updatedConfig = updateProfileTrainingConfig(username, {
      ...updates,
      lastUpdated: new Date().toISOString(),
    });

    audit({
      level: 'info',
      category: 'action',
      event: 'training_config_updated',
      actor: username,
      details: {
        username,
        updatedFields: keys,
      },
    });

    return trainingSuccess({
      success: true,
      config: updatedConfig,
    });
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to update training configuration', {
      logPrefix: '[training-config-handler]',
    });
  }
}

/**
 * The connected controls and training pipeline share one validated data contract.
 */
export async function handleGetTrainingData(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;

  try {
    return trainingSuccess({ success: true, config: readTrainingDataSettings(req.user.username.trim()) });
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to load training data settings', {
      logPrefix: '[training-data-handler]',
    });
  }
}

export async function handleUpdateTrainingData(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;

  if (!isPlainObject(req.body) || hasPrototypePollutionKeys(req.body)) {
    return trainingFailure('Invalid training data settings', 400);
  }
  if (Object.keys(req.body).some(key => !ALLOWED_TRAINING_DATA_KEYS.has(key))) {
    return trainingFailure('Unsupported training data setting', 400);
  }

  let validated;
  try {
    validated = parseTrainingDataSettings(req.body);
  } catch (error) {
    const message = error instanceof Error
      ? sanitizeClientErrorMessage(error.message, 'Invalid training data settings')
      : 'Invalid training data settings';
    return trainingFailure(message, 400);
  }

  const username = req.user.username.trim();
  try {
    const config = updateTrainingDataSettings(username, validated);

    audit({
      level: 'info',
      category: 'action',
      event: 'training_data_updated',
      actor: username,
      details: {
        username,
        objective: config.objective,
        includePersona: config.includePersona,
        evaluationPercent: config.evaluationPercent,
        maxSyntheticPercent: config.maxSyntheticPercent,
      },
    });

    return trainingSuccess({ success: true, config, message: 'Training data settings saved' });
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to update training data settings', {
      logPrefix: '[training-data-handler]',
    });
  }
}

/**
 * POST /api/training/launch - Launch a brain/training job.
 */
export async function handleLaunchTraining(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;

  if (!isPlainObject(req.body) || hasPrototypePollutionKeys(req.body)) {
    const msg = 'Training launch request must be a JSON object';
    return trainingFailure(msg, 400, { success: false, error: msg });
  }

  const username = req.user.username.trim();
  try {
    const result = launchTrainingJob(username, req.body as unknown as TrainingLaunchRequest);
    if (!result.success) {
      if (result.status >= 500) {
        console.error('[training-launch-handler] Launch failed:', result.error);
        const msg = 'Failed to launch training job';
        return trainingFailure(msg, 500, { success: false, error: msg });
      }
      const safeMsg = sanitizeClientErrorMessage(result.error, 'Invalid training launch request');
      return trainingFailure(safeMsg, result.status, { success: false, error: safeMsg });
    }
    const { status: _status, ...data } = result;
    return trainingSuccess(data);
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to launch training job', {
      logPrefix: '[training-launch-handler]',
      classify: classifyTrainingLaunchError,
      data: { success: false },
    });
  }
}

/**
 * POST /api/training/cancel - Stop the tracked training job.
 */
export async function handleCancelTraining(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;

  const username = req.user.username.trim();
  try {
    const stopped = stopTrainingProcesses(username);
    if (stopped.length === 0) {
      const msg = 'No training process is running';
      return trainingFailure(msg, 404, { success: false, error: msg });
    }

    const safeProcesses = stopped.map(({ workDirectory: _workDirectory, ...safe }) => safe);
    audit({
      level: 'info',
      category: 'action',
      event: 'training_cancelled',
      details: { username, processes: safeProcesses },
      actor: username,
    });

    return trainingSuccess({
      success: true,
      message: `Cancellation requested for ${safeProcesses.map(({ name }) => name).join(', ')}`,
      processes: safeProcesses,
    });
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to cancel training', {
      logPrefix: '[training-cancel-handler]',
      data: { success: false },
    });
  }
}
