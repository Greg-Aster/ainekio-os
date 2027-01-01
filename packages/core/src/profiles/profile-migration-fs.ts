/**
 * Profile Migration Filesystem & Planning Helpers
 *
 * Filesystem traversal, filename sanitization, path overlap detection,
 * file copying, and migration plan construction.
 */

import fs from 'node:fs';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import { promisify } from 'util';
import { pipeline as pipelineCallback } from 'stream';
import { getDefaultProfilePath } from '../storage/path-builder.js';
import { getProfileStorageConfig, listUsers } from '../auth/users.js';
import { ENCRYPTED_EXTENSION, CHUNKED_EXTENSION } from '../security/encryption.js';
import { shouldSkipEncryption } from './profile-migration-crypto.js';
import type { PlannedFile } from './profile-migration-types.js';

// Node.js 12 compatible pipeline
const pipeline = promisify(pipelineCallback);

/**
 * Characters that are invalid in filenames on FAT32/exFAT/NTFS filesystems
 * Colon is commonly found in Ollama model names like "qwen3:8b"
 */
const INVALID_FILENAME_CHARS = /[<>:"/\\|?*]/g;

/**
 * Filesystems that don't support special characters like colons
 */
export const RESTRICTED_FILESYSTEMS = ['vfat', 'fat32', 'fat16', 'exfat', 'ntfs', 'msdos', 'fuseblk'];

/**
 * Check if a filesystem requires filename sanitization
 */
export function needsSanitization(fsType: string | undefined): boolean {
  if (!fsType) return true; // Be safe if unknown
  return RESTRICTED_FILESYSTEMS.includes(fsType.toLowerCase());
}

/**
 * Sanitize a filename or path segment to be cross-platform compatible
 * Replaces invalid characters with underscores
 */
function sanitizeFilename(filename: string): string {
  return filename.replace(INVALID_FILENAME_CHARS, '_');
}

/**
 * Sanitize a relative path by sanitizing each path segment
 * Preserves directory structure but makes filenames cross-platform safe
 * Only sanitizes if the target filesystem requires it
 */
export function sanitizeRelativePath(relativePath: string, requiresSanitization: boolean): string {
  if (!requiresSanitization) {
    return relativePath; // Keep original names on Linux filesystems
  }
  const parts = relativePath.split(path.sep);
  const sanitized = parts.map(part => sanitizeFilename(part));
  return sanitized.join(path.sep);
}

/**
 * Get all files in a directory recursively
 */
export async function getAllFiles(dir: string): Promise<string[]> {
  const files: string[] = [];

  async function walk(currentDir: string) {
    const entries = await fs.promises.readdir(currentDir, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);

      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        files.push(fullPath);
      }
    }
  }

  try {
    await walk(dir);
  } catch {
    // Directory doesn't exist or not accessible
  }

  return files;
}

/**
 * Calculate total size of files
 */
export async function calculateTotalSize(files: string[]): Promise<number> {
  let total = 0;

  for (const file of files) {
    try {
      const stats = await fs.promises.stat(file);
      total += stats.size;
    } catch {
      // Skip inaccessible files
    }
  }

  return total;
}

/**
 * Copy a file with progress tracking
 */
export async function copyFileWithProgress(
  source: string,
  destination: string,
  onProgress?: (bytes: number) => void
): Promise<void> {
  // Ensure destination directory exists
  await fs.promises.mkdir(path.dirname(destination), { recursive: true });

  const readStream = createReadStream(source);
  const writeStream = createWriteStream(destination);

  let bytesCopied = 0;

  readStream.on('data', (chunk) => {
    bytesCopied += chunk.length;
    onProgress?.(bytesCopied);
  });

  await pipeline(readStream, writeStream);

  // Preserve timestamps
  const stats = await fs.promises.stat(source);
  await fs.promises.utimes(destination, stats.atime, stats.mtime);
}

/**
 * Check whether two absolute paths are identical or nested (one contains the other).
 */
export function pathsOverlap(pathA: string, pathB: string): boolean {
  const a = path.resolve(pathA);
  const b = path.resolve(pathB);
  if (a === b) return true;
  const aPrefix = a.endsWith(path.sep) ? a : a + path.sep;
  const bPrefix = b.endsWith(path.sep) ? b : b + path.sep;
  return a.startsWith(bPrefix) || b.startsWith(aPrefix);
}

/**
 * Resolve symlinks along a profile path or its deepest existing ancestor.
 */
export function resolveCanonicalProfilePath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  if (fs.existsSync(resolved)) {
    try {
      return fs.realpathSync(resolved);
    } catch {
      return resolved;
    }
  }
  let ancestor = resolved;
  const remainder: string[] = [];
  while (ancestor && ancestor !== path.dirname(ancestor)) {
    if (fs.existsSync(ancestor)) {
      try {
        const realAncestor = fs.realpathSync(ancestor);
        return remainder.length > 0 ? path.join(realAncestor, ...remainder) : realAncestor;
      } catch {
        return resolved;
      }
    }
    remainder.unshift(path.basename(ancestor));
    ancestor = path.dirname(ancestor);
  }
  return resolved;
}

/**
 * Check whether a target path equals, nests inside, or wraps another user's profile storage path.
 * Returns the conflicting username if an overlap exists, or null otherwise.
 */
export function findOverlappingProfileOwner(
  targetResolvedPath: string,
  currentUsername: string
): string | null {
  const target = resolveCanonicalProfilePath(targetResolvedPath);
  for (const other of listUsers()) {
    if (other.username === currentUsername) continue;
    const storageConfig = getProfileStorageConfig(other.username);
    const candidateRoots = new Set<string>();
    const configured = storageConfig?.path || getDefaultProfilePath(other.username);
    candidateRoots.add(configured);
    if (storageConfig?.encryption?.mountPoint) {
      candidateRoots.add(storageConfig.encryption.mountPoint);
    }
    for (const candidate of candidateRoots) {
      const otherRoot = resolveCanonicalProfilePath(candidate);
      if (pathsOverlap(target, otherRoot)) {
        return other.username;
      }
    }
  }
  return null;
}

/**
 * Build migration plan & detect sanitized filename collisions before writing any files.
 */
export function buildMigrationPlan(params: {
  sourcePath: string;
  sourceFiles: string[];
  sourceIsAesEncrypted: boolean;
  actualDestination: string;
  requiresSanitization: boolean;
  isCaseInsensitiveTarget: boolean;
  destFsType?: string;
}): { plannedFiles: PlannedFile[]; collisions: string[] } {
  const {
    sourcePath,
    sourceFiles,
    sourceIsAesEncrypted,
    actualDestination,
    requiresSanitization,
    isCaseInsensitiveTarget,
    destFsType,
  } = params;

  const plannedFiles: PlannedFile[] = [];
  const seenExactDest = new Map<string, string>();
  const seenCaseInsensitiveDest = new Map<string, string>();
  const collisions: string[] = [];

  for (const sourceFile of sourceFiles) {
    const relativePath = path.relative(sourcePath, sourceFile);
    const isSourceChunked = sourceIsAesEncrypted && sourceFile.endsWith(CHUNKED_EXTENSION);
    const isSourceEnc = sourceIsAesEncrypted && !isSourceChunked && sourceFile.endsWith(ENCRYPTED_EXTENSION);

    const logicalRelativePath = isSourceChunked
      ? relativePath.slice(0, -CHUNKED_EXTENSION.length)
      : isSourceEnc
        ? relativePath.slice(0, -ENCRYPTED_EXTENSION.length)
        : relativePath;

    const sanitizedLogicalPath = sanitizeRelativePath(logicalRelativePath, requiresSanitization);
    const destLogicalPath = path.join(actualDestination, sanitizedLogicalPath);

    const existingExact = seenExactDest.get(destLogicalPath);
    if (existingExact !== undefined) {
      collisions.push(`"${existingExact}" and "${relativePath}" -> "${sanitizedLogicalPath}"`);
    } else {
      seenExactDest.set(destLogicalPath, relativePath);
    }

    if (isCaseInsensitiveTarget) {
      const lowerKey = destLogicalPath.toLowerCase();
      const existingCI = seenCaseInsensitiveDest.get(lowerKey);
      if (existingCI !== undefined && existingExact === undefined) {
        collisions.push(`"${existingCI}" and "${relativePath}" (case-insensitive collision on ${destFsType})`);
      } else {
        seenCaseInsensitiveDest.set(lowerKey, relativePath);
      }
    }

    plannedFiles.push({
      sourceFile,
      relativePath,
      logicalRelativePath,
      isSourceEnc,
      isSourceChunked,
      destLogicalPath,
      skipEncryption: shouldSkipEncryption(logicalRelativePath),
    });
  }

  return { plannedFiles, collisions };
}

/**
 * Format bytes to human-readable string
 */
export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unitIndex = 0;

  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex++;
  }

  return `${value.toFixed(1)} ${units[unitIndex]}`;
}
