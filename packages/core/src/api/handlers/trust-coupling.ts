/**
 * Trust Coupling API Handlers
 *
 * Unified handlers for trust-cognitive mode coupling configuration.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';
import { loadTrustCoupling, saveTrustCoupling } from '../../security/trust-coupling.js';
import { checkHttpTrustMutationAllowed } from '../../security/trust-guard.js';

function errorStatus(error: unknown): number {
  const message = error instanceof Error ? error.message : String(error);
  if (/profile is locked|please unlock/i.test(message)) return 423;
  return 500;
}

/**
 * GET /api/trust-coupling - Get current coupling state and mappings (owner only)
 */
export async function handleGetTrustCoupling(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req.user.isAuthenticated) {
    return { status: 401, error: 'Authentication required' };
  }

  if (req.user.role !== 'owner') {
    return { status: 403, error: 'Owner role required' };
  }

  try {
    const config = loadTrustCoupling(req.user.username);

    return successResponse({
      success: true,
      coupled: config.coupled,
      mappings: config.mappings,
      descriptions: config.description_text,
    });
  } catch (error) {
    console.error('[trust-coupling] GET error:', error);
    return { status: errorStatus(error), error: (error as Error).message };
  }
}

/**
 * POST /api/trust-coupling - Toggle coupling state (owner only)
 */
export async function handleSetTrustCoupling(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { user, body } = req;

  if (!user.isAuthenticated) {
    return { status: 401, error: 'Authentication required' };
  }

  if (user.role !== 'owner') {
    return { status: 403, error: 'Owner role required' };
  }

  const guard = checkHttpTrustMutationAllowed(req.headers, 'POST /api/trust-coupling', user.username);
  if (!guard.allowed) {
    return { status: 403, error: guard.message || 'Trust coupling modification blocked' };
  }

  if (typeof body?.coupled !== 'boolean') {
    return { status: 400, error: 'coupled must be a boolean' };
  }

  try {
    const config = loadTrustCoupling(user.username);
    config.coupled = body.coupled;
    saveTrustCoupling(config, user.username, user.username);

    return successResponse({
      success: true,
      coupled: config.coupled,
      mappings: config.mappings,
    });
  } catch (error) {
    console.error('[trust-coupling] POST error:', error);
    return { status: errorStatus(error), error: (error as Error).message };
  }
}
