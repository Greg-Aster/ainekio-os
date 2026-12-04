/**
 * Agency Scratchpad API Handlers
 *
 * Owner-only GET scratchpad entries for desires.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import {
  listScratchpadEntries,
  loadDesire,
  loadScratchpadEntriesPaginated,
  loadScratchpadEntry,
} from '../../agency/storage.js';
import {
  agencyFailure,
  agencySuccess,
  isValidDesireId,
  isValidScratchpadFilename,
  mapAgencyHandlerError,
  parseBoundedIntegerQuery,
  requireOwnerAgencyAccess,
} from './agency-access.js';

const DEFAULT_SCRATCHPAD_LIMIT = 20;
const MIN_SCRATCHPAD_LIMIT = 1;
const MAX_SCRATCHPAD_LIMIT = 100;

/**
 * GET /api/agency/scratchpad - Get scratchpad entries for a desire (owner only)
 */
export async function handleGetAgencyScratchpad(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAgencyAccess(req, {
    unauthMessage: 'Authentication required to view scratchpad',
    forbiddenMessage: 'Owner role required to view agency scratchpad.',
  });
  if (denied) return denied;

  const desireId = req.query?.desireId;
  if (!desireId) {
    return agencyFailure('Missing required parameter: desireId', 400);
  }
  if (!isValidDesireId(desireId)) {
    return agencyFailure('Invalid desireId parameter', 400);
  }

  const filename = req.query?.filename;
  if (filename !== undefined && filename !== '' && !isValidScratchpadFilename(filename)) {
    return agencyFailure('Invalid scratchpad filename', 400);
  }

  const offset = parseBoundedIntegerQuery(req.query?.offset, 0, 0, Number.MAX_SAFE_INTEGER);
  if (offset === null) {
    return agencyFailure('offset must be a non-negative integer', 400);
  }

  const limit = parseBoundedIntegerQuery(
    req.query?.limit,
    DEFAULT_SCRATCHPAD_LIMIT,
    MIN_SCRATCHPAD_LIMIT,
    MAX_SCRATCHPAD_LIMIT,
  );
  if (limit === null) {
    return agencyFailure(
      `limit must be an integer between ${MIN_SCRATCHPAD_LIMIT} and ${MAX_SCRATCHPAD_LIMIT}`,
      400,
    );
  }

  const username = req.user.username.trim();

  try {
    const desire = await loadDesire(desireId, username);
    if (!desire) {
      return agencyFailure('Desire not found', 404);
    }

    if (filename) {
      const entry = await loadScratchpadEntry(desireId, filename, username);
      if (!entry) {
        return agencyFailure('Scratchpad entry not found', 404);
      }
      return agencySuccess({ entry });
    }

    const result = await loadScratchpadEntriesPaginated(desireId, offset, limit, username);
    const files = await listScratchpadEntries(desireId, username);

    return agencySuccess({
      entries: result.entries,
      total: result.total,
      files,
      offset,
      limit,
      desireId,
      desireTitle: desire.title,
    });
  } catch (error) {
    return mapAgencyHandlerError(error, 'Failed to load agency scratchpad', {
      logPrefix: '[agency/scratchpad] GET',
    });
  }
}
