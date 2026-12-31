/**
 * System Status API Handlers
 *
 * Unified handlers for system configuration status.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';
import { getSystemStatus } from '../../settings/env-config.js';

/**
 * GET /api/system-status - Get system configuration status
 */
export async function handleGetSystemStatus(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (
    !req?.user?.isAuthenticated
    || (req.user.role as string) === 'anonymous'
    || typeof req.user.username !== 'string'
    || !req.user.username.trim()
  ) {
    return { status: 401, error: 'Authentication required' };
  }
  try {
    const status = getSystemStatus();

    return successResponse({
      success: true,
      ...status,
    });
  } catch (error) {
    console.error('[system-status] GET error:', error);
    return { status: 500, error: 'Failed to read system status' };
  }
}
