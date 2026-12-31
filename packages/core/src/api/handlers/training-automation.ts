import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { audit } from '../../system/audit.js';
import { harvestVerifiedCodingTrajectories } from '../../training/coding-training-bank.js';
import { extractVerifiedToolLoopTrajectories } from '../../training/environment-training-bank.js';
import {
  evaluateLoraTrainingOverview,
  resolveTrainingApproval,
  type LoraTrainingSlot,
} from '../../training/lora-training-orchestrator.js';
import { submitCoordinatorWork } from '../../queue/work-submission.js';
import { saveProfileS3Config } from '../../storage/s3-upload.js';
import { getAutomaticTrainingStatus, saveAutomaticTrainingConfig } from '../../training/training-automation.js';
import {
  hasPrototypePollutionKeys,
  isPlainObject,
  mapTrainingHandlerError,
  requireOwnerTrainingAccess,
  trainingFailure,
  trainingSuccess,
} from './training-access.js';

const VALID_LORA_SLOTS = new Set<LoraTrainingSlot>(['persona', 'tool-loop', 'coder']);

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

export async function handleGetLoraOverview(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;

  try {
    return trainingSuccess(evaluateLoraTrainingOverview(req.user.username.trim()));
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to evaluate LoRA training readiness', {
      logPrefix: '[training-lora-overview]',
    });
  }
}

export async function handleCurateLoraData(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;

  const username = req.user.username.trim();
  try {
    const codingHarvest = harvestVerifiedCodingTrajectories(username);
    let toolLoopCount = 0;
    try {
      toolLoopCount = extractVerifiedToolLoopTrajectories(username).episodes.length;
    } catch {
      // Fresh profile may not have durable execution store yet.
    }
    const overview = evaluateLoraTrainingOverview(username);
    return trainingSuccess({
      success: true,
      codingHarvest,
      toolLoopHarvested: toolLoopCount,
      overview,
    });
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to curate local LoRA training banks', {
      logPrefix: '[training-curate]',
    });
  }
}

export async function handleLoraTrainingAction(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;
  if (!isPlainObject(req.body) || hasPrototypePollutionKeys(req.body)) {
    return trainingFailure('LoRA training action payload must be an object', 400);
  }

  const username = req.user.username.trim();
  const body = req.body as Record<string, unknown>;
  try {
    const action = typeof body.action === 'string' ? body.action.trim() : '';

    if (action === 'approve' || action === 'defer') {
      const approvalId = typeof body.approvalId === 'string' ? body.approvalId.trim() : '';
      if (!approvalId) return trainingFailure('approvalId is required', 400);
      const resolved = resolveTrainingApproval(username, approvalId, action === 'approve' ? 'approved' : 'deferred');
      if (!resolved) return trainingFailure(`Training approval not found: ${approvalId}`, 404);

      let taskId: string | null = null;
      if (action === 'approve' && body.launchNow !== false) {
        const work = await submitCoordinatorWork({
          type: 'generic',
          handler: 'agent.lora-trainer',
          source: 'user',
          username,
          priority: 'normal',
          input: {
            agentId: 'lora-trainer',
            args: [`--slot=${resolved.slot}`, `--approval-id=${resolved.id}`],
          },
          metadata: { producer: 'lora-training-approval', approvalId: resolved.id, slot: resolved.slot },
        });
        taskId = work.id;
      }

      return trainingSuccess({
        success: true,
        approval: resolved,
        taskId,
        overview: evaluateLoraTrainingOverview(username),
      });
    }

    if (action === 'train') {
      const slot = typeof body.slot === 'string' ? body.slot.trim() : '';
      if (!VALID_LORA_SLOTS.has(slot as LoraTrainingSlot)) {
        return trainingFailure('slot must be persona, tool-loop, or coder', 400);
      }
      const args = [`--slot=${slot}`];
      if (body.force === true) args.push('--force');
      const work = await submitCoordinatorWork({
        type: 'generic',
        handler: 'agent.lora-trainer',
        source: 'user',
        username,
        priority: 'normal',
        input: { agentId: 'lora-trainer', args },
        metadata: { producer: 'lora-training-ui', slot },
      });
      return trainingSuccess({
        success: true,
        taskId: work.id,
        overview: evaluateLoraTrainingOverview(username),
      });
    }

    return trainingFailure('action must be approve, defer, or train', 400);
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to execute LoRA training action', {
      logPrefix: '[training-lora-action]',
    });
  }
}

export async function handleSaveTrainingStorage(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;
  if (!isPlainObject(req.body) || hasPrototypePollutionKeys(req.body)) {
    return trainingFailure('R2/S3 storage configuration must be an object', 400);
  }

  const username = req.user.username.trim();
  const body = req.body as Record<string, unknown>;
  try {
    const saved = saveProfileS3Config(username, {
      endpoint: String(body.endpoint ?? ''),
      bucket: String(body.bucket ?? ''),
      region: typeof body.region === 'string' && body.region.trim() ? body.region.trim() : 'auto',
      accessKeyId: String(body.accessKeyId ?? ''),
      secretAccessKey: String(body.secretAccessKey ?? ''),
    });
    audit({
      level: 'info',
      category: 'action',
      event: 'training_storage_updated',
      actor: username,
      details: { username, endpoint: saved.endpoint, bucket: saved.bucket, region: saved.region },
    });
    return trainingSuccess({
      success: true,
      configured: true,
      endpoint: saved.endpoint,
      bucket: saved.bucket,
      region: saved.region,
    });
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to save R2/S3 storage configuration', {
      logPrefix: '[training-storage]',
      classify: err => (/required|Invalid S3|must use https|embedded credentials/i.test(err.message) ? { status: 400, message: err.message } : null),
    });
  }
}
