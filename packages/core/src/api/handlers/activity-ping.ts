/**
 * Activity Ping API Handlers
 *
 * Updates activity timestamp for sleep/boredom tracking.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';
import { isProfileEncrypted, isProfileUnlocked } from '../../encryption.js';
import { isProfileLockedError } from '../../profile-sync.js';
import { getQueueSystem } from '../../queue/queue-system.js';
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

/**
 * POST /api/activity-ping - Update activity timestamp
 */
export async function handleActivityPing(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (
    !req?.user?.isAuthenticated
    || (req.user.role as string) === 'anonymous'
    || typeof req.user.username !== 'string'
    || !req.user.username.trim()
  ) {
    return { status: 401, error: 'Authentication required' };
  }

  if (req.user.role === 'guest') {
    return { status: 403, error: 'Guest accounts cannot record user activity' };
  }

  const lockReason = getProfileLockReason(req.user.username);
  if (lockReason) {
    return { status: 423, error: lockReason };
  }

  try {
    // Only the installation owner may mutate global trigger-idle state or interrupt
    // the active sleep pipeline. Non-owner pings are acknowledged without side effects.
    if (req.user.role !== 'owner') {
      return successResponse({
        message: 'Activity acknowledged',
        ignored: true,
      });
    }

    // The coordinator owns both idle-trigger activity and interrupting an
    // active sleep pipeline. Recording directly to disk would leave sleep work
    // running after the user returned.
    getQueueSystem().recordActivity(req.user.username);

    return successResponse({
      message: 'Activity updated',
    });
  } catch (error) {
    if (isProfileLockedError(error)) {
      return { status: 423, error: (error as Error).message };
    }
    console.error('[activity-ping] Error:', error);
    return {
      status: 500,
      error: 'Failed to update activity',
    };
  }
}
