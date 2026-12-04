import type { UnifiedHandler, UnifiedRequest, UnifiedResponse } from '../types.js';
import { isProfileEncrypted, isProfileUnlocked } from '../../encryption.js';
import { getEventBusStatus, startEventBusProcess, stopEventBusProcess } from '../../infrastructure/event-bus/server.js';
import { isProfileLockedError } from '../../profile-sync.js';
import { storageClient } from '../../storage-client.js';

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

function requireOwnerUnlocked(req: UnifiedRequest, wrapData = false): UnifiedResponse | null {
  const fail = (status: number, error: string): UnifiedResponse => (
    wrapData ? { status, data: { success: false, error } } : { status, error }
  );
  if (
    !req?.user?.isAuthenticated
    || (req.user.role as string) === 'anonymous'
    || typeof req.user.username !== 'string'
    || !req.user.username.trim()
  ) {
    return fail(401, 'Authentication required');
  }
  if (req.user.role !== 'owner') {
    return fail(403, 'Owner permission required');
  }
  const lockReason = getProfileLockReason(req.user.username);
  if (lockReason) {
    return fail(423, lockReason);
  }
  return null;
}

export const handleGetEventBusStatus: UnifiedHandler = async (req) => {
  const denied = requireOwnerUnlocked(req, false);
  if (denied) return denied;
  try {
    return { status: 200, data: await getEventBusStatus() };
  } catch (error) {
    if (isProfileLockedError(error)) {
      return { status: 423, error: (error as Error).message };
    }
    console.error('[event-bus-status] GET error:', error);
    return { status: 500, error: 'Failed to read event bus status' };
  }
};

export const handlePostEventBusStatus: UnifiedHandler = async req => {
  const denied = requireOwnerUnlocked(req, true);
  if (denied) return denied;
  try {
    const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body)
      ? req.body as Record<string, unknown>
      : null;
    const action = body?.action;
    if (action !== 'start' && action !== 'stop' && action !== 'restart') {
      return { status: 400, data: { success: false, error: 'Invalid action; expected start, stop, or restart' } };
    }
    if (action === 'stop' || action === 'restart') await stopEventBusProcess();
    if (action === 'stop') {
      return { status: 200, data: { success: true, message: 'Managed event-bus process stopped' } };
    }
    const status = await startEventBusProcess();
    return {
      status: 200,
      data: {
        success: true,
        ...status,
        message: status.healthy ? 'Event bus server ready' : 'Event bus process starting; health pending',
      },
    };
  } catch (error) {
    if (isProfileLockedError(error)) {
      return { status: 423, data: { success: false, error: (error as Error).message } };
    }
    console.error('[event-bus-status] POST error:', error);
    return { status: 500, data: { success: false, error: 'Failed to control event bus service' } };
  }
};
