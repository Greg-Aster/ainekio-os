/**
 * Cognitive Graphs List API Handlers
 *
 * GET list of all cognitive graphs (owner-only).
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import {
  errorResponse,
  forbiddenResponse,
  successResponse,
  unauthorizedResponse,
} from '../types.js';
import { existsSync, lstatSync, promises as fs, realpathSync } from 'node:fs';
import path from 'node:path';
import { systemPaths } from '../../paths.js';
import { isProfileEncrypted, isProfileUnlocked } from '../../encryption.js';
import { isProfileLockedError } from '../../profile-sync.js';
import { storageClient } from '../../storage-client.js';

const GRAPHS_DIR = path.join(systemPaths.etc, 'cognitive-graphs');
const CUSTOM_DIR = path.join(GRAPHS_DIR, 'custom');
const BACKUPS_DIR = path.join(GRAPHS_DIR, 'backups');

interface GraphSummary {
  name: string;
  title: string;
  description: string;
  cognitiveMode: string | null;
  scope: 'builtin' | 'custom' | 'backup';
  updatedAt: string;
  originalName?: string; // For backups: the original graph name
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

function isPathWithin(target: string, root: string): boolean {
  const normalizedTarget = path.resolve(target);
  const normalizedRoot = path.resolve(root);
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(normalizedRoot + path.sep);
}

function resolveContainedDirectory(dirPath: string): string | null {
  if (!existsSync(GRAPHS_DIR) || !existsSync(dirPath)) {
    return null;
  }
  const realRoot = realpathSync(GRAPHS_DIR);
  const realDir = realpathSync(dirPath);
  if (!isPathWithin(realDir, realRoot)) {
    console.warn(`[cognitive-graphs] Skipping directory outside cognitive graphs root: ${dirPath}`);
    return null;
  }
  return realDir;
}

function resolveContainedFile(filePath: string, realDir: string): string | null {
  try {
    const lstat = lstatSync(filePath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      return null;
    }
    const realFile = realpathSync(filePath);
    if (!isPathWithin(realFile, realDir) || path.dirname(realFile) !== realDir) {
      return null;
    }
    return realFile;
  } catch {
    return null;
  }
}

async function listGraphsInDir(
  dirPath: string,
  scope: 'builtin' | 'custom',
): Promise<GraphSummary[]> {
  const realDir = resolveContainedDirectory(dirPath);
  if (!realDir) {
    return [];
  }

  const entries = await fs.readdir(realDir);
  const summaries: GraphSummary[] = [];

  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const candidatePath = path.join(realDir, entry);
    const safeFilePath = resolveContainedFile(candidatePath, realDir);
    if (!safeFilePath) continue;

    try {
      const stat = await fs.stat(safeFilePath);
      if (stat.isDirectory()) continue;

      const raw = await fs.readFile(safeFilePath, 'utf-8');
      const graph = JSON.parse(raw);
      const name = path.basename(entry, '.json');
      summaries.push({
        name,
        title: graph.name || name,
        description: graph.description || '',
        cognitiveMode: graph.cognitiveMode || null,
        scope,
        updatedAt: graph.last_modified || stat.mtime.toISOString(),
      });
    } catch (error) {
      console.warn(`[cognitive-graphs] Skipping invalid graph ${entry}:`, error);
    }
  }

  return summaries;
}

async function listBackups(): Promise<GraphSummary[]> {
  const realBackupsDir = resolveContainedDirectory(BACKUPS_DIR);
  if (!realBackupsDir) {
    return [];
  }

  const entries = await fs.readdir(realBackupsDir);
  const summaries: GraphSummary[] = [];

  for (const entry of entries) {
    if (!entry.endsWith('.json')) continue;
    const candidatePath = path.join(realBackupsDir, entry);
    const safeFilePath = resolveContainedFile(candidatePath, realBackupsDir);
    if (!safeFilePath) continue;

    try {
      const raw = await fs.readFile(safeFilePath, 'utf-8');
      const graph = JSON.parse(raw);
      const stat = await fs.stat(safeFilePath);
      const name = path.basename(entry, '.json');

      // Extract original name from backup filename (e.g., "dual-mode_2024-01-15T10-30-00-000Z")
      const match = name.match(/^(.+?)[_-](\d{4}-\d{2}-\d{2}T.+)$/);
      const originalName = match ? match[1] : name;
      const timestamp = match ? match[2].replace(/-/g, ':').replace('T', ' ').slice(0, 19) : '';

      summaries.push({
        name,
        title: `${graph.name || originalName} (backup ${timestamp})`,
        description: graph.description || '',
        cognitiveMode: graph.cognitiveMode || null,
        scope: 'backup',
        updatedAt: stat.mtime.toISOString(),
        originalName,
      });
    } catch (error) {
      console.warn(`[cognitive-graphs] Skipping invalid backup ${entry}:`, error);
    }
  }

  // Sort backups by date (newest first)
  summaries.sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());

  return summaries;
}

/**
 * GET /api/cognitive-graphs - List all cognitive graphs
 * Query params:
 *   - includeBackups: boolean (default false) - Include backup files in response
 */
export async function handleListCognitiveGraphs(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAccess(req);
  if (denied) return denied;

  try {
    const includeBackups = req.query?.includeBackups === 'true';

    const builtin = await listGraphsInDir(GRAPHS_DIR, 'builtin');
    const custom = await listGraphsInDir(CUSTOM_DIR, 'custom');
    const backups = includeBackups ? await listBackups() : [];

    return successResponse({
      graphs: [...builtin, ...custom],
      backups,
    });
  } catch (error) {
    if (isProfileLockedError(error)) {
      return errorResponse((error as Error).message, 423);
    }
    console.error('[cognitive-graphs] GET failed:', error);
    return errorResponse('Failed to list graphs', 500);
  }
}
