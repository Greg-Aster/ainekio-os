import { audit } from '../../audit.js';
import { isProfileEncrypted, isProfileUnlocked } from '../../encryption.js';
import { isProfileLockedError } from '../../profile-sync.js';
import {
  ensureQueueSystemStarted,
  getTriggerConfigService,
  type TriggerConfigPatch,
} from '../../queue/index.js';
import { storageClient } from '../../storage-client.js';
import type { UnifiedRequest, UnifiedResponse } from '../types.js';

function success(data: Record<string, unknown>, status = 200): UnifiedResponse {
  return { status, data: { success: true, ...data } };
}

function failure(error: string, status = 500): UnifiedResponse {
  return { status, data: { success: false, error } };
}

function getProfileLockReason(username: string): string | null {
  const status = storageClient.status(username);
  if (!status.available && status.error && isProfileLockedError(new Error(status.error))) {
    return status.error;
  }
  const resolved = storageClient.resolveProfileRoot(username);
  if (!resolved.success && resolved.error && isProfileLockedError(new Error(resolved.error))) {
    return resolved.error;
  }
  if (
    resolved.success
    && resolved.profileRoot
    && isProfileEncrypted(resolved.profileRoot)
    && !isProfileUnlocked(resolved.profileRoot)
  ) {
    return 'Profile is locked. Please unlock with your encryption password.';
  }
  return null;
}

function requireOwnerUnlocked(req: UnifiedRequest): UnifiedResponse | null {
  if (
    !req?.user?.isAuthenticated
    || (req.user.role as string) === 'anonymous'
    || typeof req.user.username !== 'string'
    || !req.user.username.trim()
  ) {
    return failure('Authentication required', 401);
  }
  if (req.user.role !== 'owner') return failure('Owner permission required', 403);
  const lockReason = getProfileLockReason(req.user.username);
  if (lockReason) return failure(lockReason, 423);
  return null;
}

export async function handleGetTriggerManager(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireOwnerUnlocked(req);
  if (authError) return authError;
  try {
    const system = await ensureQueueSystemStarted();
    return success({ snapshot: system.triggers.getSnapshot() });
  } catch (error) {
    if (isProfileLockedError(error)) {
      return failure((error as Error).message, 423);
    }
    console.error('[trigger-manager] GET error:', error);
    return failure('Trigger Manager is unavailable', 503);
  }
}

export async function handlePatchTriggerManagerConfig(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireOwnerUnlocked(req);
  if (authError) return authError;
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return failure('Request body must be an object', 400);
  }
  try {
    const system = await ensureQueueSystemStarted();
    const patch = req.body as TriggerConfigPatch;
    const applied = getTriggerConfigService().update(patch, req.user.username);
    return success({
      applied: {
        scope: applied.scope,
        revision: applied.revision,
        loadedAt: applied.loadedAt,
      },
      snapshot: system.triggers.getSnapshot(),
    });
  } catch (error) {
    if (isProfileLockedError(error)) {
      return failure((error as Error).message, 423);
    }
    const err = error as NodeJS.ErrnoException;
    const message = err?.message || '';
    if (!err?.code && message && !/[\\/]/.test(message)) {
      return failure(message, 400);
    }
    console.error('[trigger-manager] PATCH error:', error);
    return failure('Failed to update Trigger Manager config', 500);
  }
}

export async function handleTriggerManagerControl(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireOwnerUnlocked(req);
  if (authError) return authError;
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return failure('Request body must be an object', 400);
  }
  const body = req.body as Record<string, unknown>;
  const action = body.action;
  if (
    action !== 'pause-admission'
    && action !== 'resume-admission'
    && action !== 'reload-config'
    && action !== 'run-now'
  ) {
    return failure('Unknown Trigger Manager action', 400);
  }
  try {
    const system = await ensureQueueSystemStarted();
    let taskId: string | undefined;
    if (action === 'pause-admission' || action === 'resume-admission') {
      getTriggerConfigService().update({
        globalSettings: { pauseAll: action === 'pause-admission' },
      }, req.user.username);
    } else if (action === 'reload-config') {
      getTriggerConfigService().reload();
    } else {
      const triggerId = typeof body.triggerId === 'string' ? body.triggerId.trim() : '';
      if (!triggerId) return failure('triggerId is required', 400);
      if (
        body.args !== undefined
        && (!Array.isArray(body.args) || !body.args.every((value): value is string => typeof value === 'string' && !value.includes('\0')))
      ) {
        return failure('args must be an array of strings', 400);
      }
      const state = system.triggers.getTriggerState(triggerId);
      if (!state) return failure(`Unknown trigger: ${triggerId}`, 404);
      if (state.config.lifecycle === 'service') {
        return failure(`${triggerId} is a persistent service and must be controlled from Agent Monitor`, 409);
      }
      const args = (body.args as string[] | undefined) ?? [];
      taskId = system.triggerAgent(triggerId, req.user.username, args) ?? undefined;
      if (!taskId) return failure(`Trigger ${triggerId} did not admit work`, 409);
    }
    audit({
      level: 'info',
      category: 'action',
      event: 'trigger_manager_control',
      actor: req.user.username,
      details: { action, taskId },
    });
    return success({ action, taskId, snapshot: system.triggers.getSnapshot() });
  } catch (error) {
    if (isProfileLockedError(error)) {
      return failure((error as Error).message, 423);
    }
    console.error('[trigger-manager] Control error:', error);
    return failure('Trigger Manager action failed', 500);
  }
}
