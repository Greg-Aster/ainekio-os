/**
 * Memory Content API Handlers
 *
 * Read and edit allowlisted profile memory/persona/curiosity files through the
 * canonical storage client so encryption, lock enforcement, confinement, and
 * vector index synchronization apply uniformly.
 *
 * Supported path formats:
 * - "profile:<allowlisted-subpath>" - relative to authenticated user's profile root
 * - "profiles/<self>/<allowlisted-subpath>" - legacy format for authenticated self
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
import { ENCRYPTED_EXTENSION, isProfileEncrypted, isProfileUnlocked } from '../../security/encryption.js';
import { assertProfileMemoryAvailable } from '../../system/locks.js';
import { isProfileLockedError } from '../../profiles/profile-sync.js';
import { storageClient, type FileCategory } from '../../storage/storage-client.js';
import { upsertEventInIndex } from '../../memory/vector-index.js';

interface EditableTarget {
  category: FileCategory;
  subcategory: string;
  relativePath: string;
  logicalProfileRel: string;
  isEpisodic: boolean;
}

class MemoryContentError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 403 | 404 | 409 | 423,
  ) {
    super(message);
    this.name = 'MemoryContentError';
  }
}

const MEMORY_EDITABLE_SUBDIRS = new Set([
  'episodic',
  'tasks',
  'projects',
  'functions',
  'inbox',
  'curated',
]);

function isLockedError(error: unknown): boolean {
  return isProfileLockedError(error)
    || (error instanceof Error && /encryption key is unavailable|while the profile is locked/i.test(error.message));
}

function isLockedMessage(message?: string): boolean {
  return Boolean(message && isLockedError(new Error(message)));
}

function isPathWithin(target: string, root: string): boolean {
  const normalizedTarget = path.resolve(target);
  const normalizedRoot = path.resolve(root);
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(normalizedRoot + path.sep);
}

function assertNoEscapingSymlink(profileRoot: string, targetPath: string): void {
  const normalizedRoot = path.resolve(profileRoot);
  const normalizedTarget = path.resolve(targetPath);
  if (!isPathWithin(normalizedTarget, normalizedRoot) || normalizedTarget === normalizedRoot) {
    throw new MemoryContentError('Access denied: Path traversal detected', 403);
  }
  if (!fs.existsSync(normalizedRoot)) {
    return;
  }

  const realRoot = fs.realpathSync(normalizedRoot);
  const rel = path.relative(normalizedRoot, normalizedTarget);
  let current = normalizedRoot;
  for (const part of rel.split(path.sep)) {
    current = path.join(current, part);
    try {
      const lstat = fs.lstatSync(current);
      if (lstat.isSymbolicLink()) {
        throw new MemoryContentError('Access denied: Symbolic links are not permitted', 403);
      }
      const realCurrent = fs.realpathSync(current);
      if (!isPathWithin(realCurrent, realRoot)) {
        throw new MemoryContentError('Access denied: Path escapes profile directory', 403);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        break;
      }
      throw error;
    }
  }
}

function parseEditableTarget(relPath: string, username: string): EditableTarget {
  if (relPath.includes('\0')) {
    throw new MemoryContentError('Invalid relPath', 400);
  }

  const normalized = relPath.replace(/\\/g, '/').trim();
  if (!normalized) {
    throw new MemoryContentError('relPath is required', 400);
  }

  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    throw new MemoryContentError('Access denied: Path traversal detected', 403);
  }

  let profileRel: string;
  if (normalized.startsWith('profile:')) {
    profileRel = normalized.slice('profile:'.length);
    if (profileRel.startsWith('/') || /^[A-Za-z]:/.test(profileRel)) {
      throw new MemoryContentError('Access denied: Path traversal detected', 403);
    }
  } else if (normalized.startsWith('profiles/')) {
    const rawSegments = normalized.split('/');
    if (rawSegments.some(segment => segment === '..')) {
      throw new MemoryContentError('Access denied: Path traversal detected', 403);
    }
    const match = normalized.match(/^profiles\/([^/]+)\/(.+)$/);
    if (!match) {
      throw new MemoryContentError('Access denied: Path not in allowed directories', 403);
    }
    if (match[1] !== username) {
      throw new MemoryContentError('Access denied: Cannot access other users\' profiles', 403);
    }
    profileRel = match[2];
  } else {
    if (normalized.split('/').some(segment => segment === '..')) {
      throw new MemoryContentError('Access denied: Path traversal detected', 403);
    }
    throw new MemoryContentError('Access denied: Path not in allowed directories', 403);
  }

  const segments = profileRel.split('/');
  if (segments.some(segment => segment === '..')) {
    throw new MemoryContentError('Access denied: Path traversal detected', 403);
  }
  if (segments.some(segment => !segment || segment === '.' || segment.startsWith('.'))) {
    throw new MemoryContentError('Access denied: Hidden or invalid path segments are not permitted', 403);
  }

  const logicalProfileRel = profileRel.endsWith(ENCRYPTED_EXTENSION)
    ? profileRel.slice(0, -ENCRYPTED_EXTENSION.length)
    : profileRel;
  if (!logicalProfileRel || logicalProfileRel.endsWith(ENCRYPTED_EXTENSION)) {
    throw new MemoryContentError('Access denied: Invalid encrypted path', 403);
  }

  const parts = logicalProfileRel.split('/');
  if (parts[0] === 'memory' && parts.length >= 3 && MEMORY_EDITABLE_SUBDIRS.has(parts[1])) {
    const subcategory = parts[1];
    const relativePath = parts.slice(2).join('/');
    return {
      category: 'memory',
      subcategory,
      relativePath,
      logicalProfileRel,
      isEpisodic: subcategory === 'episodic',
    };
  }

  if (parts[0] === 'state' && parts[1] === 'curiosity' && parts.length >= 3) {
    return {
      category: 'state',
      subcategory: 'curiosity',
      relativePath: parts.slice(2).join('/'),
      logicalProfileRel,
      isEpisodic: false,
    };
  }

  if (logicalProfileRel === 'persona/core.json') {
    return {
      category: 'config',
      subcategory: 'persona',
      relativePath: 'core.json',
      logicalProfileRel,
      isEpisodic: false,
    };
  }

  if (parts[0] === 'persona' && parts[1] === 'facets' && parts.length >= 3) {
    return {
      category: 'config',
      subcategory: 'persona',
      relativePath: parts.slice(1).join('/'),
      logicalProfileRel,
      isEpisodic: false,
    };
  }

  throw new MemoryContentError('Access denied: Path not in allowed editable directories', 403);
}

function resolveAndVerifyExistingFile(
  username: string,
  target: EditableTarget,
  options: { forWrite: boolean },
): { profileRoot: string; resolvedPath: string } {
  const resolved = storageClient.resolvePath({
    username,
    category: target.category,
    subcategory: target.subcategory,
    relativePath: target.relativePath,
  });

  if (!resolved.success || !resolved.path || !resolved.profileRoot) {
    const msg = resolved.error || 'Profile storage is unavailable';
    if (isLockedMessage(msg)) {
      throw new MemoryContentError(msg, 423);
    }
    if (/traversal/i.test(msg)) {
      throw new MemoryContentError(msg, 403);
    }
    throw new Error(msg);
  }

  if (options.forWrite && resolved.usingFallback) {
    throw new MemoryContentError(
      `Write blocked: profile is in read-only fallback mode (${resolved.error || 'primary storage unavailable'})`,
      409,
    );
  }

  const status = storageClient.status(username);
  if (!status.available && !resolved.usingFallback) {
    const msg = status.error || 'Profile is locked. Please unlock with your encryption password.';
    if (isLockedMessage(msg)) {
      throw new MemoryContentError(msg, 423);
    }
    throw new Error(msg);
  }

  if (isProfileEncrypted(resolved.profileRoot) && !isProfileUnlocked(resolved.profileRoot)) {
    throw new MemoryContentError('Profile is locked. Please unlock with your encryption password.', 423);
  }

  if (options.forWrite && target.category === 'memory') {
    try {
      assertProfileMemoryAvailable(username);
    } catch (error) {
      throw new MemoryContentError((error as Error).message, 409);
    }
  }

  const profileRoot = path.resolve(resolved.profileRoot);
  const plainPath = path.resolve(resolved.path);
  const encryptedPath = `${plainPath}${ENCRYPTED_EXTENSION}`;

  assertNoEscapingSymlink(profileRoot, plainPath);
  assertNoEscapingSymlink(profileRoot, encryptedPath);

  const encryptedExists = fs.existsSync(encryptedPath);
  const plainExists = fs.existsSync(plainPath);
  if (!encryptedExists && !plainExists) {
    throw new MemoryContentError('File not found', 404);
  }

  const backingPath = encryptedExists ? encryptedPath : plainPath;
  const realRoot = fs.realpathSync(profileRoot);
  const realBacking = fs.realpathSync(backingPath);
  if (!isPathWithin(realBacking, realRoot) || realBacking === realRoot) {
    throw new MemoryContentError('Access denied: Path escapes profile directory', 403);
  }

  const stats = fs.statSync(realBacking);
  if (!stats.isFile()) {
    throw new MemoryContentError('Target path is not a file', 400);
  }

  return { profileRoot, resolvedPath: plainPath };
}

function mapMemoryContentError(error: unknown): UnifiedResponse {
  if (error instanceof MemoryContentError) {
    return errorResponse(error.message, error.status);
  }
  if (isLockedError(error)) {
    return errorResponse((error as Error).message, 423);
  }
  if (error instanceof Error) {
    if (/resetting its memory|read-only fallback mode/i.test(error.message)) {
      return errorResponse(error.message, 409);
    }
    if (/traversal|symbolic link|escapes/i.test(error.message)) {
      return forbiddenResponse(error.message);
    }
    if (error.message.startsWith('File not found:')) {
      return notFoundResponse('File not found');
    }
  }
  return errorResponse((error as Error).message || 'Memory content operation failed', 500);
}

/**
 * GET /api/memory-content - Read an allowlisted memory/persona/curiosity file
 */
export async function handleGetMemoryContent(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { user } = req;

  if (!user.isAuthenticated) {
    return unauthorizedResponse('Authentication required');
  }

  if (user.role === 'guest') {
    return forbiddenResponse('Access denied: Guest sessions cannot read raw memory files');
  }

  const relPath = req.query?.relPath;
  if (typeof relPath !== 'string' || !relPath.trim()) {
    return badRequestResponse('relPath is required');
  }

  try {
    const target = parseEditableTarget(relPath, user.username);
    resolveAndVerifyExistingFile(user.username, target, { forWrite: false });

    const readResult = storageClient.readSync({
      username: user.username,
      category: target.category,
      subcategory: target.subcategory,
      relativePath: target.relativePath,
      encoding: 'utf8',
    });

    if (!readResult.success || readResult.data === undefined) {
      const msg = readResult.error || 'Failed to read file';
      if (isLockedMessage(msg)) return errorResponse(msg, 423);
      if (msg.startsWith('File not found:')) return notFoundResponse('File not found');
      if (/traversal/i.test(msg)) return forbiddenResponse(msg);
      return errorResponse(msg, 500);
    }

    const raw = String(readResult.data);
    let content = raw;
    let format: 'json' | 'text' = 'text';

    if (target.logicalProfileRel.endsWith('.json')) {
      try {
        const parsed = JSON.parse(raw);
        content = JSON.stringify(parsed, null, 2);
        format = 'json';
      } catch {
        // Leave as raw text if JSON.parse fails
      }
    }

    return successResponse({ success: true, content, format });
  } catch (error) {
    return mapMemoryContentError(error);
  }
}

/**
 * PUT /api/memory-content - Edit an allowlisted memory/persona/curiosity file
 */
export async function handlePutMemoryContent(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { user, body } = req;

  if (!user.isAuthenticated) {
    return unauthorizedResponse('Authentication required for write operations');
  }

  if (user.role === 'guest') {
    return forbiddenResponse('Access denied: Guest sessions cannot edit files');
  }

  const relPath = body?.relPath;
  const content = body?.content;

  if (typeof relPath !== 'string' || !relPath.trim() || typeof content !== 'string') {
    return badRequestResponse('relPath and content must be strings');
  }

  try {
    const target = parseEditableTarget(relPath, user.username);

    let parsedJson: unknown;
    if (target.logicalProfileRel.endsWith('.json')) {
      try {
        parsedJson = JSON.parse(content);
      } catch {
        return badRequestResponse('Invalid JSON content');
      }
    }

    resolveAndVerifyExistingFile(user.username, target, { forWrite: true });

    const writeResult = storageClient.writeSync({
      username: user.username,
      category: target.category,
      subcategory: target.subcategory,
      relativePath: target.relativePath,
      data: content,
      encoding: 'utf8',
    });

    if (!writeResult.success) {
      const msg = writeResult.error || 'Failed to write file';
      if (isLockedMessage(msg)) return errorResponse(msg, 423);
      if (/resetting its memory|read-only fallback mode/i.test(msg)) return errorResponse(msg, 409);
      if (/traversal/i.test(msg)) return forbiddenResponse(msg);
      return errorResponse(msg, 500);
    }

    auditDataChange({
      type: 'update',
      resource: 'memory-content',
      path: target.logicalProfileRel,
      actor: user.username,
      details: {
        relPath,
        size: content.length,
        username: user.username,
      },
    });

    // Best-effort vector index sync when an episodic memory JSON is edited
    if (
      target.isEpisodic
      && parsedJson
      && typeof parsedJson === 'object'
      && !Array.isArray(parsedJson)
    ) {
      const candidate = parsedJson as Record<string, unknown>;
      if (
        typeof candidate.id === 'string'
        && typeof candidate.timestamp === 'string'
        && typeof candidate.content === 'string'
      ) {
        try {
          await upsertEventInIndex(
            {
              id: candidate.id,
              timestamp: candidate.timestamp,
              content: candidate.content,
              type: typeof candidate.type === 'string' ? candidate.type : undefined,
              tags: Array.isArray(candidate.tags)
                ? candidate.tags.filter((tag): tag is string => typeof tag === 'string')
                : undefined,
              entities: Array.isArray(candidate.entities)
                ? candidate.entities.filter((entity): entity is string => typeof entity === 'string')
                : undefined,
              metadata: candidate.metadata && typeof candidate.metadata === 'object' && !Array.isArray(candidate.metadata)
                ? candidate.metadata as Record<string, any>
                : undefined,
              path: writeResult.path,
            },
            { username: user.username },
          );
        } catch (indexError) {
          console.warn('[memory-content] Best-effort vector index update skipped:', (indexError as Error).message);
        }
      }
    }

    return successResponse({ success: true });
  } catch (error) {
    return mapMemoryContentError(error);
  }
}
