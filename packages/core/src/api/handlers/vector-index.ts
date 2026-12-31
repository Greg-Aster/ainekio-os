/**
 * Vector Index Handlers
 *
 * Semantic search index operations (status, build, query)
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import {
  successResponse,
  errorResponse,
  unauthorizedResponse,
  forbiddenResponse,
  badRequestResponse,
} from '../types.js';
import { getIndexStatus, type MemoryIndexStatus } from '../../memory/vector-index.js';
import { submitMemoryIndexRefresh } from '../../queue/index.js';
import { getSecurityPolicy } from '../../security/security-policy.js';
import { audit } from '../../system/audit.js';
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

function checkProfileIndexReadiness(
  username: string,
  options: { forWrite: boolean },
): UnifiedResponse | null {
  const profileRootResult = storageClient.resolveProfileRoot(username);
  if (!profileRootResult.success || !profileRootResult.profileRoot) {
    const msg = profileRootResult.error || 'Profile storage is unavailable';
    return errorResponse(msg, isLockedMessage(msg) ? 423 : 500);
  }

  if (options.forWrite && profileRootResult.usingFallback) {
    return errorResponse(
      `Write blocked: profile is in read-only fallback mode (${profileRootResult.error || 'primary storage unavailable'})`,
      409,
    );
  }

  const storageStatus = storageClient.status(username);
  if (!storageStatus.available && !profileRootResult.usingFallback) {
    const msg = storageStatus.error || 'Profile is locked. Please unlock with your encryption password.';
    return errorResponse(msg, isLockedMessage(msg) ? 423 : 500);
  }

  if (isProfileEncrypted(profileRootResult.profileRoot) && !isProfileUnlocked(profileRootResult.profileRoot)) {
    return errorResponse('Profile is locked. Please unlock with your encryption password.', 423);
  }

  if (options.forWrite) {
    try {
      assertProfileMemoryAvailable(username);
    } catch (error) {
      return errorResponse((error as Error).message, 409);
    }
  }

  return null;
}

/**
 * GET /api/index - Get index status
 */
export async function handleGetIndex(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req.user.isAuthenticated) {
    return unauthorizedResponse('Authentication required to access index');
  }

  if (req.user.role === 'guest') {
    return forbiddenResponse('Guest sessions cannot access memory index');
  }

  try {
    const readinessError = checkProfileIndexReadiness(req.user.username, { forWrite: false });
    if (readinessError) return readinessError;

    const policy = getSecurityPolicy({
      username: req.user.username,
      userId: req.user.userId,
      role: req.user.role,
    });
    if (!policy.canReadMemory) {
      return forbiddenResponse('Insufficient permissions to access index');
    }

    const status = getIndexStatus(undefined, req.user.username);
    return successResponse(status);
  } catch (error) {
    if (isLockedError(error)) {
      return errorResponse((error as Error).message, 423);
    }
    console.error('[api/index] GET error:', error);
    return errorResponse((error as Error).message, 500);
  }
}

/**
 * POST /api/index - Build or rebuild index
 */
export async function handleBuildIndex(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req.user.isAuthenticated) {
    return unauthorizedResponse('Authentication required to build index');
  }

  if (req.user.role === 'guest') {
    return forbiddenResponse('Guest sessions cannot build memory index');
  }

  const { action } = req.body || {};

  if (action !== 'build') {
    return badRequestResponse('Invalid action. Use action: "build"');
  }

  try {
    const readinessError = checkProfileIndexReadiness(req.user.username, { forWrite: true });
    if (readinessError) return readinessError;

    const policy = getSecurityPolicy({
      username: req.user.username,
      userId: req.user.userId,
      role: req.user.role,
    });
    if (!policy.canWriteMemory) {
      return forbiddenResponse('Insufficient permissions to build index');
    }

    const task = await submitMemoryIndexRefresh({
      username: req.user.username,
      source: 'user',
      force: true,
      metadata: { producer: 'api-index-build' },
    });

    let status: MemoryIndexStatus | null = null;
    try {
      status = getIndexStatus(undefined, req.user.username);
    } catch (statusError) {
      console.warn('[api/index] Post-enqueue getIndexStatus failed:', statusError);
    }

    audit({
      level: 'info',
      category: 'action',
      event: 'index_build_queued',
      details: {
        taskId: task.id,
        currentItems: status?.exists ? status.items : 0,
      },
      actor: req.user.username,
    });

    return successResponse({
      success: true,
      queued: true,
      taskId: task.id,
      message: 'Index rebuild queued',
      status,
    }, 202);
  } catch (error) {
    if (isLockedError(error)) {
      return errorResponse((error as Error).message, 423);
    }
    if (error instanceof Error && /resetting its memory|read-only fallback mode/i.test(error.message)) {
      return errorResponse(error.message, 409);
    }

    console.error('[api/index] POST error:', error);

    audit({
      level: 'error',
      category: 'system',
      event: 'index_build_queue_error',
      details: { error: (error as Error).message },
      actor: req.user.username,
    });

    return {
      status: 500,
      error: (error as Error).message,
      data: {
        success: false,
        error: (error as Error).message,
      },
    };
  }
}
