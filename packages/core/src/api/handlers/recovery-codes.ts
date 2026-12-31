/**
 * Recovery Codes API Handlers
 *
 * Unified handlers for password recovery codes.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import {
  generateRecoveryCodes,
  getRecoveryCodesStatus,
  saveRecoveryCodes,
} from '../../security/recovery-codes.js';
import { auditSecurity } from '../../system/audit.js';

/**
 * GET /api/recovery-codes - View recovery code status/counts (never returns plaintext codes)
 */
export async function handleGetRecoveryCodes(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { user } = req;

  try {
    if (!user.isAuthenticated) {
      return { status: 401, error: 'Not authenticated' };
    }
    if (user.role === 'guest') {
      return { status: 403, error: 'Guest users do not have recovery codes' };
    }

    const status = getRecoveryCodesStatus(user.username);

    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      data: {
        success: true,
        hasCodes: status.hasCodes,
        total: status.total,
        remaining: status.remaining,
        used: status.used,
        generatedAt: status.createdAt,
        createdAt: status.createdAt,
        codes: [],
      },
    };
  } catch (error) {
    console.error('[recovery-codes] GET error:', error);
    return {
      status: 500,
      error: error instanceof Error ? error.message : 'Failed to fetch recovery codes',
    };
  }
}

/**
 * POST /api/recovery-codes - Regenerate all recovery codes (invalidates old ones; returns plaintext once)
 */
export async function handleRegenerateRecoveryCodes(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { user } = req;

  try {
    if (!user.isAuthenticated) {
      return { status: 401, error: 'Not authenticated' };
    }
    if (user.role === 'guest') {
      return { status: 403, error: 'Guest users cannot regenerate recovery codes' };
    }

    // Generate new recovery codes and store only hashes on disk
    const newCodes = generateRecoveryCodes();
    saveRecoveryCodes(user.username, newCodes);
    const status = getRecoveryCodesStatus(user.username);

    // Audit the regeneration using canonical user.userId
    auditSecurity({
      type: 'recovery_codes_regenerated',
      severity: 'medium',
      description: 'Recovery codes regenerated',
      details: { userId: user.userId || user.username, username: user.username },
    });

    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      data: {
        success: true,
        codes: newCodes,
        hasCodes: status.hasCodes,
        total: status.total,
        remaining: status.remaining,
        used: status.used,
        generatedAt: status.createdAt,
        message: 'Recovery codes regenerated successfully',
      },
    };
  } catch (error) {
    console.error('[recovery-codes] POST error:', error);
    return {
      status: 500,
      error: error instanceof Error ? error.message : 'Failed to regenerate recovery codes',
    };
  }
}
