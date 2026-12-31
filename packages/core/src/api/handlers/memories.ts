/**
 * Memory Handlers
 *
 * Unified handlers for memory capture and retrieval.
 * Uses withUserContext + existing core functions.
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import {
  successResponse,
  badRequestResponse,
  unauthorizedResponse,
  forbiddenResponse,
  errorResponse,
} from '../types.js';
import { withUserContext } from '../../storage/context.js';
import { captureEventWithDetails } from '../../memory/memory.js';
import { loadCognitiveMode } from '../../graph/cognitive-mode.js';
import { getSecurityPolicy } from '../../security/security-policy.js';
import { storageClient } from '../../storage/storage-client.js';
import { isProfileEncrypted, isProfileUnlocked } from '../../security/encryption.js';
import { assertProfileMemoryAvailable } from '../../system/locks.js';
import { isProfileLockedError } from '../../profiles/profile-sync.js';

function isLockedError(error: unknown): boolean {
  return isProfileLockedError(error)
    || (error instanceof Error && /encryption key is unavailable|while the profile is locked/i.test(error.message));
}

function isLockedMessage(message?: string): boolean {
  return Boolean(message && isLockedError(new Error(message)));
}

/**
 * POST /api/capture - Capture a new memory
 */
export async function handleCapture(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req.user.isAuthenticated) {
    return unauthorizedResponse('Authentication required');
  }

  if (req.user.role === 'guest') {
    return forbiddenResponse('Guest sessions cannot capture memories');
  }

  if (req.body !== undefined && (req.body === null || typeof req.body !== 'object' || Array.isArray(req.body))) {
    return badRequestResponse('Request body must be a JSON object');
  }

  const body = (req.body || {}) as Record<string, unknown>;
  const content = body.content;

  if (typeof content !== 'string' || !content.trim()) {
    return badRequestResponse('Content is required');
  }

  const rawType = body.type === undefined ? 'observation' : body.type;
  if (typeof rawType !== 'string' || !rawType.trim()) {
    return badRequestResponse('type must be a non-empty string');
  }

  const rawTags = body.tags === undefined ? [] : body.tags;
  if (!Array.isArray(rawTags) || !rawTags.every(tag => typeof tag === 'string')) {
    return badRequestResponse('tags must be an array of strings');
  }

  const rawEntities = body.entities === undefined ? [] : body.entities;
  if (!Array.isArray(rawEntities) || !rawEntities.every(entity => typeof entity === 'string')) {
    return badRequestResponse('entities must be an array of strings');
  }

  try {
    const profileRootResult = storageClient.resolveProfileRoot(req.user.username);
    if (!profileRootResult.success || !profileRootResult.profileRoot) {
      const msg = profileRootResult.error || 'Profile storage is unavailable';
      return errorResponse(msg, isLockedMessage(msg) ? 423 : 500);
    }

    if (profileRootResult.usingFallback) {
      return errorResponse(
        `Write blocked: profile is in read-only fallback mode (${profileRootResult.error || 'primary storage unavailable'})`,
        409,
      );
    }

    const storageStatus = storageClient.status(req.user.username);
    if (!storageStatus.available) {
      const msg = storageStatus.error || 'Profile is locked. Please unlock with your encryption password.';
      return errorResponse(msg, isLockedMessage(msg) ? 423 : 500);
    }

    if (isProfileEncrypted(profileRootResult.profileRoot) && !isProfileUnlocked(profileRootResult.profileRoot)) {
      return errorResponse('Profile is locked. Unlock it before capturing memories.', 423);
    }

    assertProfileMemoryAvailable(req.user.username);

    const policy = getSecurityPolicy({
      username: req.user.username,
      userId: req.user.userId,
      role: req.user.role,
    });
    if (!policy.canWriteMemory) {
      return forbiddenResponse('Memory write permission required');
    }

    // Determine source from request metadata or environment
    const source = req.metadata?.source || (process.env.METAHUMAN_MOBILE ? 'mobile' : 'web');

    const result = await withUserContext(
      { userId: req.user.userId, username: req.user.username, role: req.user.role },
      () => {
        // Get cognitive mode within user context
        const modeConfig = loadCognitiveMode();
        const cognitiveMode = modeConfig.currentMode;

        return captureEventWithDetails(content, {
          username: req.user.username,
          type: rawType.trim(),
          tags: rawTags,
          entities: rawEntities,
          metadata: { source, cognitiveMode },
        });
      },
    );

    return successResponse({
      success: true,
      eventId: result.eventId,
      ...(result.deduplicated ? { deduplicated: true } : {}),
    });
  } catch (error) {
    if (isLockedError(error)) {
      return errorResponse((error as Error).message, 423);
    }
    if (error instanceof Error && /resetting its memory|read-only fallback mode/i.test(error.message)) {
      return errorResponse(error.message, 409);
    }
    if (error instanceof Error && /^Invalid episodic event:/i.test(error.message)) {
      return badRequestResponse(error.message);
    }
    return errorResponse((error as Error).message || 'Failed to capture memory', 500);
  }
}
