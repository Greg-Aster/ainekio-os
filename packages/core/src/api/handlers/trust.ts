/**
 * Trust API Handlers
 *
 * Unified handlers for trust level management.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';
import { loadDecisionRules, setTrustLevel } from '../../identity.js';
import { audit } from '../../audit.js';

function errorStatus(error: unknown): number {
  const message = error instanceof Error ? error.message : String(error);
  if (/profile is locked|please unlock/i.test(message)) return 423;
  return 500;
}

/**
 * GET /api/trust - Get current trust level (owner only)
 */
export async function handleGetTrust(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req.user.isAuthenticated) {
    return { status: 401, error: 'Authentication required' };
  }

  if (req.user.role !== 'owner') {
    return { status: 403, error: 'Owner role required' };
  }

  try {
    const rules = loadDecisionRules(req.user.username);
    return successResponse({
      level: rules.trustLevel,
      available: rules.availableModes || [],
    });
  } catch (error) {
    console.error('[trust] GET error:', error);
    return { status: errorStatus(error), error: (error as Error).message };
  }
}

/**
 * POST /api/trust - Update trust level (owner only)
 */
export async function handleSetTrust(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { user, body } = req;

  if (!user.isAuthenticated) {
    return { status: 401, error: 'Authentication required' };
  }

  if (user.role !== 'owner') {
    return { status: 403, error: 'Owner role required' };
  }

  const level = typeof body?.level === 'string' ? body.level.trim() : '';

  if (!level) {
    return { status: 400, error: 'Missing level' };
  }

  try {
    const currentRules = loadDecisionRules(user.username);
    const availableModes = Array.isArray(currentRules.availableModes)
      ? currentRules.availableModes
      : [];

    if (!availableModes.includes(level)) {
      return {
        status: 400,
        error: `Invalid trust level. Must be one of: ${availableModes.join(', ')}`,
      };
    }

    setTrustLevel(level, user.username);
    const rules = loadDecisionRules(user.username);

    // Audit the trust level change only after persistence succeeds
    audit({
      level: 'warn',
      category: 'security',
      event: 'trust_level_change',
      details: {
        from: currentRules.trustLevel,
        to: rules.trustLevel,
      },
      actor: user.username,
    });

    return successResponse({ ok: true, level: rules.trustLevel });
  } catch (error) {
    console.error('[trust] POST error:', error);
    return { status: errorStatus(error), error: (error as Error).message };
  }
}
