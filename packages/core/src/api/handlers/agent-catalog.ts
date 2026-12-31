import { getAgentCatalogService } from '../../agents/agent-catalog.js';
import { isProfileLockedError } from '../../profiles/profile-sync.js';
import { ensureQueueSystemStarted } from '../../queue/index.js';
import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { getProfileLockReason } from '../profile-lock.js';

function success(data: Record<string, unknown>, status = 200): UnifiedResponse {
  return { status, data: { success: true, ...data } };
}

function failure(error: string, status: number): UnifiedResponse {
  return { status, data: { success: false, error } };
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

export async function handleAgentCatalogControl(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireOwnerUnlocked(req);
  if (authError) return authError;
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return failure('Request body must be an object', 400);
  }
  const body = req.body as Record<string, unknown>;
  const action = body.action;
  const agentId = typeof body.agentId === 'string' ? body.agentId.trim() : '';
  if (action !== 'register' && action !== 'unregister') {
    return failure('Agent Catalog action must be register or unregister', 400);
  }
  if (!agentId) return failure('agentId is required', 400);
  try {
    await ensureQueueSystemStarted();
    const catalog = getAgentCatalogService();
    const snapshot = action === 'register'
      ? catalog.register(agentId, req.user.username)
      : catalog.unregister(agentId, req.user.username);
    return success({ action, agentId, snapshot });
  } catch (error) {
    if (isProfileLockedError(error)) {
      return failure((error as Error).message, 423);
    }
    const err = error as NodeJS.ErrnoException;
    const message = err?.message || '';
    if (message.startsWith('Unknown installed agent')) {
      return failure(message, 404);
    }
    if (!err?.code && message && !/[\\/]/.test(message)) {
      return failure(message, 409);
    }
    console.error('[agent-catalog] Control error:', error);
    return failure('Failed to update agent catalog', 500);
  }
}
