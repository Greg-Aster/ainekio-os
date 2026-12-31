/**
 * Audit API Handlers
 *
 * Unified handlers for reading audit logs.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';
import { queryAuditLog } from '../../system/audit.js';
import { isProfileLockedError } from '../../profiles/profile-sync.js';
import { getProfileLockReason } from '../profile-lock.js';

const AUDIT_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
/**
 * GET /api/audit - Read audit log for a date
 */
export async function handleGetAudit(req: UnifiedRequest): Promise<UnifiedResponse> {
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

  const query = req.query ?? {};

  try {
    const date = query.date === undefined ? new Date().toISOString().slice(0, 10) : query.date;
    if (typeof date !== 'string' || !AUDIT_DATE_PATTERN.test(date)) {
      return { status: 400, error: 'date must be formatted as YYYY-MM-DD' };
    }

    const limit = Number(query.limit ?? 100);
    const before = query.before === undefined ? undefined : Number(query.before);
    if (!Number.isSafeInteger(limit) || limit < 1 || before !== undefined && (!Number.isSafeInteger(before) || before < 0)) {
      return { status: 400, error: 'limit must be a positive integer and before a nonnegative byte cursor' };
    }
    return successResponse(queryAuditLog({
      date,
      limit,
      before,
      category: query.category || undefined,
      level: query.level || undefined,
      summary: before === undefined,
      signal: req.signal,
    }));
  } catch (error) {
    if (isProfileLockedError(error)) {
      return { status: 423, error: (error as Error).message };
    }
    console.error('[audit] GET error:', error);
    return { status: 500, error: 'Failed to read audit log' };
  }
}
