/**
 * Conversation Buffer Handlers
 *
 * Unified handlers for conversation buffer management.
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import {
  badRequestResponse,
  errorResponse,
  forbiddenResponse,
  successResponse,
  unauthorizedResponse,
} from '../types.js';
import {
  clearBufferForUser,
  loadBufferForUser,
  type CanonicalBufferMode,
} from '../../buffers/conversation-buffer.js';
import { assertProfileMemoryAvailable } from '../../system/locks.js';
import { isProfileLockedError } from '../../profiles/profile-sync.js';

function isBufferMode(value: unknown): value is CanonicalBufferMode {
  return value === 'conversation' || value === 'inner' || value === 'system' || value === 'robot' || value === 'terminal';
}

function isLockedError(error: unknown): boolean {
  return isProfileLockedError(error)
    || (error instanceof Error && /encryption key is unavailable|while the profile is locked/i.test(error.message));
}

/**
 * GET /api/conversation-buffer - Get conversation buffer
 */
export async function handleGetBuffer(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req.user.isAuthenticated) {
    return unauthorizedResponse('Authentication required');
  }

  const mode = req.query?.mode || 'conversation';
  if (!isBufferMode(mode)) return badRequestResponse('Invalid buffer mode');

  if (mode === 'terminal' && req.user.role !== 'owner') {
    return forbiddenResponse('Owner role required for terminal buffer');
  }

  if (req.user.role === 'guest') {
    return successResponse({
      success: true,
      messages: [],
      mode,
    });
  }

  try {
    const buffer = loadBufferForUser(req.user.username, mode);

    return successResponse({
      success: true,
      messages: buffer.messages.filter(message => !message.meta?.summaryMarker),
      mode,
    });
  } catch (error) {
    if (isLockedError(error)) {
      return errorResponse((error as Error).message, 423);
    }
    return errorResponse((error as Error).message || 'Failed to load conversation buffer', 500);
  }
}

/**
 * DELETE /api/conversation-buffer - Clear conversation buffer
 */
export async function handleClearBuffer(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req.user.isAuthenticated) {
    return unauthorizedResponse('Authentication required');
  }

  if (req.user.role === 'guest') {
    return forbiddenResponse('Guest sessions cannot clear conversation buffers');
  }

  const mode = req.query?.mode || 'conversation';
  if (!isBufferMode(mode)) return badRequestResponse('Invalid buffer mode');

  if (mode === 'terminal' && req.user.role !== 'owner') {
    return forbiddenResponse('Owner role required for terminal buffer');
  }

  try {
    assertProfileMemoryAvailable(req.user.username);
    const result = await clearBufferForUser(req.user.username, mode);

    if (!result) {
      const error = 'Buffer is currently locked; please retry';
      return {
        status: 409,
        error,
        data: {
          success: false,
          cleared: false,
          error,
        },
      };
    }

    return successResponse({
      success: true,
      mode,
      cleared: true,
    });
  } catch (error) {
    if (isLockedError(error)) {
      return errorResponse((error as Error).message, 423);
    }
    if (error instanceof Error && /resetting its memory|read-only fallback mode/i.test(error.message)) {
      return errorResponse(error.message, 409);
    }
    return errorResponse((error as Error).message || 'Failed to clear conversation buffer', 500);
  }
}
