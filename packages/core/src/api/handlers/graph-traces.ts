/**
 * Graph Traces API Handlers
 *
 * GET graph execution traces (owner-only).
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import {
  errorResponse,
  forbiddenResponse,
  successResponse,
  unauthorizedResponse,
} from '../types.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { systemPaths } from '../../paths.js';
import { isProfileEncrypted, isProfileUnlocked } from '../../encryption.js';
import { isProfileLockedError } from '../../profile-sync.js';
import { storageClient } from '../../storage-client.js';

const TRACE_FILE = path.join(systemPaths.logs, 'graph-traces.ndjson');
const MAX_TAIL_READ_BYTES = 512 * 1024;

interface GraphTraceEntry {
  timestamp: string;
  mode?: string;
  graph?: string;
  sessionId?: string;
  status?: string;
  durationMs?: number;
  eventCount?: number;
  error?: string;
}

function getProfileLockReason(username: string): string | null {
  const status = storageClient.status(username);
  if (!status.available && status.error && isProfileLockedError(new Error(status.error))) {
    return status.error;
  }
  const resolved = storageClient.resolveProfileRoot(username);
  if (!resolved.success && resolved.error && isProfileLockedError(new Error(resolved.error))) {
    return resolved.error;
  }
  if (
    resolved.success
    && resolved.profileRoot
    && isProfileEncrypted(resolved.profileRoot)
    && !isProfileUnlocked(resolved.profileRoot)
  ) {
    return 'Profile is locked. Please unlock with your encryption password.';
  }
  return null;
}

function requireOwnerAccess(req: UnifiedRequest): UnifiedResponse | null {
  if (
    !req?.user?.isAuthenticated
    || (req.user.role as string) === 'anonymous'
    || typeof req.user.username !== 'string'
    || !req.user.username.trim()
    || req.user.username.trim() === 'anonymous'
  ) {
    return unauthorizedResponse('Authentication required');
  }
  if (req.user.role !== 'owner') {
    return forbiddenResponse('Owner permission required');
  }
  const lockReason = getProfileLockReason(req.user.username.trim());
  if (lockReason) {
    return errorResponse(lockReason, 423);
  }
  return null;
}

async function readTailText(filePath: string, maxBytes: number): Promise<string | null> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(filePath, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return null;
    }
    throw error;
  }

  try {
    const stat = await handle.stat();
    if (stat.isDirectory()) {
      const err = new Error('Trace file path is a directory') as NodeJS.ErrnoException;
      err.code = 'EISDIR';
      throw err;
    }
    if (stat.size === 0) {
      return '';
    }

    const bytesToRead = Math.min(stat.size, maxBytes);
    const startOffset = stat.size - bytesToRead;
    const buffer = Buffer.allocUnsafe(bytesToRead);

    let totalRead = 0;
    while (totalRead < bytesToRead) {
      const { bytesRead } = await handle.read(
        buffer,
        totalRead,
        bytesToRead - totalRead,
        startOffset + totalRead,
      );
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }

    let text = buffer.subarray(0, totalRead).toString('utf-8');
    if (startOffset > 0) {
      // Discard the partial leading line when reading from a mid-file byte offset.
      const firstNewline = text.indexOf('\n');
      text = firstNewline === -1 ? '' : text.slice(firstNewline + 1);
    }
    return text;
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * GET /api/graph-traces - Get recent graph execution traces
 */
export async function handleGetGraphTraces(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAccess(req);
  if (denied) return denied;

  try {
    const parsed = Number.parseInt(req.query?.limit ?? '', 10);
    const limit = Number.isFinite(parsed) ? Math.max(1, Math.min(100, parsed)) : 20;

    const entries: GraphTraceEntry[] = [];
    const raw = await readTailText(TRACE_FILE, MAX_TAIL_READ_BYTES);
    if (raw) {
      const lines = raw.split('\n');
      for (let i = lines.length - 1; i >= 0 && entries.length < limit; i -= 1) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          entries.push(JSON.parse(line));
        } catch {
          // skip malformed lines
        }
      }
    }

    return successResponse({ traces: entries });
  } catch (error) {
    if (isProfileLockedError(error)) {
      return errorResponse((error as Error).message, 423);
    }
    console.error('[graph-traces] Failed to load traces:', error);
    return errorResponse('Failed to load graph traces', 500);
  }
}
