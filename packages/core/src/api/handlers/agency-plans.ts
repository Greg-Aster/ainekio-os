/**
 * Agency Plans API Handlers
 *
 * Owner-only GET plan versions for desires.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import {
  listPlanVersions,
  loadDesire,
  loadPlanFromFolder,
} from '../../agency/storage.js';
import {
  agencyFailure,
  agencySuccess,
  isValidDesireId,
  mapAgencyHandlerError,
  parseBoundedIntegerQuery,
  requireOwnerAgencyAccess,
} from './agency-access.js';

/**
 * GET /api/agency/plans - Get plan versions for a desire (owner only)
 */
export async function handleGetAgencyPlans(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAgencyAccess(req, {
    unauthMessage: 'Authentication required to view plans',
    forbiddenMessage: 'Owner role required to view agency plans.',
  });
  if (denied) return denied;

  const desireId = req.query?.desireId;
  if (!desireId) {
    return agencyFailure('Missing required parameter: desireId', 400);
  }
  if (!isValidDesireId(desireId)) {
    return agencyFailure('Invalid desireId parameter', 400);
  }

  const versionParam = req.query?.version;
  let parsedVersion: number | null = null;
  if (versionParam !== undefined && versionParam !== '') {
    parsedVersion = parseBoundedIntegerQuery(versionParam, 0, 1, Number.MAX_SAFE_INTEGER);
    if (parsedVersion === null) {
      return agencyFailure('version must be a positive integer', 400);
    }
  }

  const username = req.user.username.trim();

  try {
    const desire = await loadDesire(desireId, username);
    if (!desire) {
      return agencyFailure('Desire not found', 404);
    }

    if (parsedVersion !== null) {
      const plan = await loadPlanFromFolder(desireId, parsedVersion, username);
      if (!plan) {
        return agencyFailure('Plan version not found', 404);
      }
      return agencySuccess({ plan });
    }

    const versions = await listPlanVersions(desireId, username);
    const currentPlan = desire.plan;
    const planHistory = desire.planHistory || [];

    return agencySuccess({
      versions,
      currentPlan,
      planHistory,
      desireId,
      desireTitle: desire.title,
    });
  } catch (error) {
    return mapAgencyHandlerError(error, 'Failed to load agency plans', {
      logPrefix: '[agency/plans] GET',
    });
  }
}
