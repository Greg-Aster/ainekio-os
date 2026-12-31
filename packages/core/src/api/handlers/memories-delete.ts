/**
 * Memory Delete API Handlers
 *
 * Unified handlers for deleting episodic memories.
 * Delegates persistence, confinement, lock, and encryption enforcement to
 * `deleteEpisodicMemoryFile` in `memory.ts` and synchronizes the vector index.
 *
 * Supported path formats:
 * - "profile:memory/episodic/..." - relative to user's profile root
 * - "memory/episodic/..." - relative to user's profile root
 * - "profiles/<self>/memory/episodic/..." - legacy format for authenticated self
 */

import fs from 'node:fs';
import path from 'node:path';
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
import { deleteEpisodicMemoryFile } from '../../memory/memory.js';
import { isProfileLockedError } from '../../profiles/profile-sync.js';
import { storageClient } from '../../storage/storage-client.js';
import { removeEventFromIndex } from '../../memory/vector-index.js';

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

function hasSymlinkInRelativeChain(rootDir: string, relativePath: string): boolean {
  const normalizedRoot = path.resolve(rootDir);
  if (!fs.existsSync(normalizedRoot)) return false;
  let current = normalizedRoot;
  for (const part of relativePath.split('/')) {
    current = path.join(current, part);
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
      return true;
    }
  }
  return false;
}

function peekEventIdBeforeDelete(username: string, episodicRelative: string): string | undefined {
  const logicalRelative = episodicRelative.endsWith(ENCRYPTED_EXTENSION)
    ? episodicRelative.slice(0, -ENCRYPTED_EXTENSION.length)
    : episodicRelative;

  const resolvedRoot = storageClient.resolvePath({
    username,
    category: 'memory',
    subcategory: 'episodic',
  });
  if (!resolvedRoot.success || !resolvedRoot.path || resolvedRoot.usingFallback) {
    return undefined;
  }

  if (
    hasSymlinkInRelativeChain(resolvedRoot.path, logicalRelative)
    || hasSymlinkInRelativeChain(resolvedRoot.path, `${logicalRelative}${ENCRYPTED_EXTENSION}`)
  ) {
    return undefined;
  }

  const read = storageClient.readSync({
    username,
    category: 'memory',
    subcategory: 'episodic',
    relativePath: logicalRelative,
    encoding: 'utf8',
  });
  if (!read.success || read.data === undefined) {
    return undefined;
  }

  try {
    const parsed = JSON.parse(String(read.data)) as { id?: unknown };
    return typeof parsed?.id === 'string' && parsed.id.trim() ? parsed.id.trim() : undefined;
  } catch {
    return undefined;
  }
}

function mapDeleteError(error: unknown): UnifiedResponse {
  if (error instanceof EpisodicPathError) {
    return errorResponse(error.message, error.status);
  }
  if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
    return notFoundResponse('File not found');
  }
  if (isLockedError(error)) {
    return errorResponse((error as Error).message, 423);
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
    if (/must be a non-empty relative path|Unsupported episodic memory file|not a file/i.test(error.message)) {
      return badRequestResponse(error.message);
    }
  }
  return errorResponse((error as Error).message || 'Failed to delete memory', 500);
}

/**
 * POST /api/memories/delete - Delete an episodic memory file
 * Body: { relPath: string }
 */
export async function handleDeleteMemory(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { body, user } = req;

  if (!user.isAuthenticated) {
    return unauthorizedResponse('Authentication required');
  }

  if (user.role === 'guest') {
    return forbiddenResponse('Guest sessions cannot delete memories');
  }

  const relPath = body?.relPath;
  if (!relPath || typeof relPath !== 'string') {
    return badRequestResponse('relPath is required');
  }

  try {
    const episodicRelative = extractEpisodicRelativePath(relPath, user.username);
    const eventId = peekEventIdBeforeDelete(user.username, episodicRelative);
    const result = deleteEpisodicMemoryFile(user.username, episodicRelative);

    let indexRemoved = false;
    try {
      indexRemoved = removeEventFromIndex(
        eventId || result.relativePath,
        user.username,
        { path: path.join('memory', 'episodic', result.relativePath) },
      );
    } catch (indexError) {
      console.warn('[memories/delete] Non-fatal vector index removal skipped:', (indexError as Error).message);
    }

    auditDataChange({
      type: 'delete',
      resource: 'episodic-memory',
      path: `memory/episodic/${result.relativePath}`,
      actor: user.username,
      details: {
        relPath,
        eventId: eventId ?? null,
        encrypted: result.encrypted,
        indexRemoved,
        source: 'api/memories/delete',
      },
    });

    return successResponse({
      success: true,
      ...(eventId ? { eventId } : {}),
      indexRemoved,
    });
  } catch (error) {
    return mapDeleteError(error);
  }
}
