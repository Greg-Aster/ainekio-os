/**
 * Agency Metrics API Handlers
 *
 * Owner-only GET agency metrics and desire counts.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import {
  DESIRE_STATUSES,
  IN_PROGRESS_DESIRE_STATUSES,
  NEEDS_ACTION_DESIRE_STATUSES,
  TERMINAL_DESIRE_STATUSES,
  WAITING_DESIRE_STATUSES,
} from '../../agency/lifecycle-policy.js';
import type { DesireStatus } from '../../agency/types.js';
import { listAllDesires, loadMetrics } from '../../agency/storage.js';
import {
  agencySuccess,
  mapAgencyHandlerError,
  requireOwnerAgencyAccess,
} from './agency-access.js';

/**
 * GET /api/agency/metrics - Get agency metrics and desire counts (owner only)
 */
export async function handleGetAgencyMetrics(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAgencyAccess(req, {
    unauthMessage: 'Authentication required to view metrics',
    forbiddenMessage: 'Owner role required to view agency metrics.',
  });
  if (denied) return denied;

  const username = req.user.username.trim();

  try {
    const [metrics, desires] = await Promise.all([
      loadMetrics(username),
      listAllDesires(username),
    ]);
    const counts = Object.fromEntries(
      DESIRE_STATUSES.map(status => [status, 0]),
    ) as Record<DesireStatus, number>;
    for (const desire of desires) {
      if (desire.status in counts) counts[desire.status] += 1;
    }

    return agencySuccess({
      metrics,
      counts,
      summary: {
        total: Object.values(counts).reduce((a, b) => a + b, 0),
        active: IN_PROGRESS_DESIRE_STATUSES.reduce((total, status) => total + counts[status], 0),
        waiting: WAITING_DESIRE_STATUSES.reduce((total, status) => total + counts[status], 0),
        needsAction: NEEDS_ACTION_DESIRE_STATUSES.reduce((total, status) => total + counts[status], 0),
        completed: counts.completed,
        failed: TERMINAL_DESIRE_STATUSES
          .filter(status => status !== 'completed')
          .reduce((total, status) => total + counts[status], 0),
      },
    });
  } catch (error) {
    return mapAgencyHandlerError(error, 'Failed to load agency metrics', {
      logPrefix: '[agency/metrics] GET',
    });
  }
}
