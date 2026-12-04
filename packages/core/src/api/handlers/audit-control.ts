/**
 * Audit Control API Handlers
 *
 * Unified handlers for audit settings management.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';
import {
  isAuditEnabled,
  configureAudit,
  getAuditSettings,
  purgeOldAuditLogs,
} from '../../audit.js';
import { isProfileEncrypted, isProfileUnlocked } from '../../encryption.js';
import { isProfileLockedError } from '../../profile-sync.js';
import { storageClient } from '../../storage-client.js';

const MIN_RETENTION_DAYS = 1;
const MAX_RETENTION_DAYS = 3650;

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
    return { status: 401, error: 'Authentication required' };
  }

  if (req.user.role !== 'owner') {
    return { status: 403, error: 'Owner role required' };
  }

  const lockReason = getProfileLockReason(req.user.username);
  if (lockReason) {
    return { status: 423, error: lockReason };
  }

  return null;
}

/**
 * GET /api/audit-control - Get audit settings (owner only)
 */
export async function handleGetAuditControl(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerUnlocked(req);
  if (denied) return denied;

  try {
    return successResponse({
      ...getAuditSettings(),
      enabled: isAuditEnabled(),
    });
  } catch (error) {
    if (isProfileLockedError(error)) {
      return { status: 423, error: (error as Error).message };
    }
    console.error('[audit-control] GET error:', error);
    return { status: 500, error: 'Failed to read audit settings' };
  }
}

/**
 * POST /api/audit-control - Update audit settings (owner only)
 */
export async function handleSetAuditControl(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerUnlocked(req);
  if (denied) return denied;

  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return { status: 400, error: 'Request body must be an object' };
  }

  const { enabled, retentionDays, purgeOld } = req.body as Record<string, unknown>;
  const settings: Parameters<typeof configureAudit>[0] = {};

  if (enabled !== undefined) {
    if (typeof enabled !== 'boolean') {
      return { status: 400, error: 'enabled must be a boolean' };
    }
    settings.enabled = enabled;
  }

  if (retentionDays !== undefined) {
    if (
      typeof retentionDays !== 'number'
      || !Number.isSafeInteger(retentionDays)
      || retentionDays < MIN_RETENTION_DAYS
      || retentionDays > MAX_RETENTION_DAYS
    ) {
      return { status: 400, error: `retentionDays must be an integer between ${MIN_RETENTION_DAYS} and ${MAX_RETENTION_DAYS}` };
    }
    settings.retentionDays = retentionDays;
  }

  if (purgeOld !== undefined && typeof purgeOld !== 'boolean') {
    return { status: 400, error: 'purgeOld must be a boolean' };
  }

  if (enabled === undefined && retentionDays === undefined && purgeOld === undefined) {
    return { status: 400, error: 'At least one of enabled, retentionDays, or purgeOld is required' };
  }

  try {
    if (Object.keys(settings).length) configureAudit(settings);

    if (purgeOld === true) {
      purgeOldAuditLogs();
    }

    return successResponse({
      success: true,
      ...getAuditSettings(),
      enabled: isAuditEnabled(),
    });
  } catch (error) {
    if (isProfileLockedError(error)) {
      return { status: 423, error: (error as Error).message };
    }
    console.error('[audit-control] POST error:', error);
    return { status: 500, error: 'Failed to update audit settings' };
  }
}
