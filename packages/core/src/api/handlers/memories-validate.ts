/**
 * Memory Validate API Handlers
 *
 * Unified handlers for validating episodic memories.
 * Delegates persistence, confinement, lock, and encryption enforcement to
 * `updateEpisodicValidation` in `memory.ts`.
 *
 * Supported path formats:
 * - "profile:memory/episodic/..." - relative to user's profile root
 * - "memory/episodic/..." - relative to user's profile root
 * - "profiles/<self>/memory/episodic/..." - legacy format for authenticated self
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import {
  badRequestResponse,
  errorResponse,
  forbiddenResponse,
  notFoundResponse,
  successResponse,
  unauthorizedResponse,
} from '../types.js';
import { auditDataChange } from '../../system/audit.js';
import { ENCRYPTED_EXTENSION } from '../../security/encryption.js';
import { updateEpisodicValidation } from '../../memory/memory.js';
import { isProfileLockedError } from '../../profiles/profile-sync.js';

class EpisodicPathError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403,
  ) {
    super(message);
    this.name = 'EpisodicPathError';
  }
}

function isLockedError(error: unknown): boolean {
  return isProfileLockedError(error)
    || (error instanceof Error && /encryption key is unavailable|while the profile is locked/i.test(error.message));
}

function extractEpisodicRelativePath(relPath: string, username: string): string {
  if (relPath.includes('\0')) {
    throw new EpisodicPathError('Invalid path', 400);
  }

  const normalized = relPath.replace(/\\/g, '/').trim();
  if (!normalized) {
    throw new EpisodicPathError('relPath is required', 400);
  }

  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new EpisodicPathError('Invalid path: absolute paths are not allowed', 403);
  }

  let profileRelative: string;
  if (normalized.startsWith('profile:')) {
    profileRelative = normalized.slice('profile:'.length);
    if (profileRelative.startsWith('/') || /^[A-Za-z]:/.test(profileRelative)) {
      throw new EpisodicPathError('Invalid path: traversal outside profile directory', 403);
    }
  } else if (normalized.startsWith('profiles/')) {
    const rawSegments = normalized.split('/');
    if (rawSegments.some(segment => segment === '..')) {
      throw new EpisodicPathError('Invalid path: traversal outside profile directory', 403);
    }
    const match = normalized.match(/^profiles\/([^/]+)\/(.+)$/);
    if (!match) {
      throw new EpisodicPathError('Invalid path', 400);
    }
    if (match[1] !== username) {
      throw new EpisodicPathError('Access denied: cannot modify another user\'s memories', 403);
    }
    profileRelative = match[2];
  } else {
    profileRelative = normalized;
  }

  const segments = profileRelative.split('/');
  if (segments.some(segment => segment === '..')) {
    throw new EpisodicPathError('Invalid path: traversal outside profile directory', 403);
  }

  if (!profileRelative.startsWith('memory/episodic/')) {
    throw new EpisodicPathError('Invalid path: target must be inside memory/episodic/', 400);
  }

  const episodicRelative = profileRelative.slice('memory/episodic/'.length);
  const episodicSegments = episodicRelative.split('/');
  if (
    !episodicRelative
    || episodicSegments.some(segment => !segment || segment === '.' || segment === '..' || segment.startsWith('.'))
  ) {
    throw new EpisodicPathError('Invalid path', 400);
  }

  if (!episodicRelative.endsWith('.json') && !episodicRelative.endsWith(`.json${ENCRYPTED_EXTENSION}`)) {
    throw new EpisodicPathError('Invalid path: target must be a JSON memory file', 400);
  }

  return episodicRelative;
}

function mapValidateError(error: unknown): UnifiedResponse {
  if (error instanceof EpisodicPathError) {
    return errorResponse(error.message, error.status);
  }
  if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
    return notFoundResponse('File not found');
  }
  if (isLockedError(error)) {
    return errorResponse((error as Error).message, 423);
  }
  if (error instanceof SyntaxError) {
    return badRequestResponse(error.message);
  }
  if (error instanceof Error) {
    if (/resetting its memory|read-only fallback mode/i.test(error.message)) {
      return errorResponse(error.message, 409);
    }
    if (/symbolic link|escapes its profile root|traversal/i.test(error.message)) {
      return forbiddenResponse(error.message);
    }
    if (/not found/i.test(error.message)) {
      return notFoundResponse('File not found');
    }
    if (
      /must be a non-empty relative path|Unsupported episodic memory file|not a file|Invalid episodic|Episodic validation|Episodic memory must contain|requires string id|requires normalization/i.test(error.message)
    ) {
      return badRequestResponse(error.message);
    }
  }
  return errorResponse((error as Error).message || 'Failed to validate memory', 500);
}

/**
 * POST /api/memories/validate - Validate an episodic memory file
 * Body: { relPath: string, status: 'correct' | 'incorrect' }
 */
export async function handleValidateMemory(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { body, user } = req;

  if (!user.isAuthenticated) {
    return unauthorizedResponse('Authentication required');
  }

  if (user.role === 'guest') {
    return forbiddenResponse('Guest sessions cannot validate memories');
  }

  const relPath = body?.relPath;
  const status = body?.status;

  if (!relPath || typeof relPath !== 'string') {
    return badRequestResponse('relPath is required');
  }

  if (status !== 'correct' && status !== 'incorrect') {
    return badRequestResponse('status must be "correct" or "incorrect"');
  }

  try {
    const episodicRelative = extractEpisodicRelativePath(relPath, user.username);
    const result = updateEpisodicValidation(user.username, episodicRelative, {
      status,
      by: 'user',
    });

    auditDataChange({
      type: 'update',
      resource: 'episodic-memory-validation',
      path: `memory/episodic/${result.relativePath}`,
      actor: user.username,
      details: {
        relPath,
        eventId: result.event.id,
        status: result.validation.status,
        encrypted: result.encrypted,
        source: 'api/memories/validate',
      },
    });

    return successResponse({
      success: true,
      validation: result.validation,
    });
  } catch (error) {
    return mapValidateError(error);
  }
}
