import fs from 'node:fs';
import path from 'node:path';
import { storageClient } from '../storage/storage-client.js';
import { getUserContext } from '../storage/context.js';
import {
  decrypt,
  getCachedKey,
  isProfileEncrypted,
  isProfileUnlocked,
  ENCRYPTED_EXTENSION,
  type EncryptedData,
} from '../security/encryption.js';
import { assertProfileMemoryAvailable } from '../system/locks.js';
import { validateEvent } from './memory-validation.js';
import type {
  EpisodicEvent,
  EpisodicMemoryRecord,
  EpisodicMemoryScanOptions,
  EpisodicMemoryScanOutcome,
} from './memory-types.js';

const DEFAULT_MAX_EPISODIC_RECORD_BYTES = 2 * 1024 * 1024;

const SAFE_RECORD_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;

export function assertSafeRecordId(id: string, label: string): string {
  if (typeof id !== 'string' || !SAFE_RECORD_ID_PATTERN.test(id)) {
    throw new Error(`Invalid ${label}: must match /^[a-zA-Z0-9_-]{1,128}$/`);
  }
  return id;
}

export function isPathWithin(target: string, root: string): boolean {
  const normalizedTarget = path.resolve(target);
  const normalizedRoot = path.resolve(root);
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(`${normalizedRoot}${path.sep}`);
}

export function assertNoEscapingSymlink(root: string, targetPath: string, label: string): void {
  const normalizedRoot = path.resolve(root);
  const normalizedTarget = path.resolve(targetPath);
  if (!isPathWithin(normalizedTarget, normalizedRoot)) {
    throw new Error(`${label} escapes its profile root`);
  }
  if (!fs.existsSync(normalizedRoot)) {
    return;
  }
  const realRoot = fs.realpathSync(normalizedRoot);
  const rel = path.relative(normalizedRoot, normalizedTarget);
  if (!rel || rel === '.') return;

  let current = normalizedRoot;
  for (const part of rel.split(path.sep)) {
    current = path.join(current, part);
    try {
      const lstat = fs.lstatSync(current);
      if (lstat.isSymbolicLink()) {
        throw new Error(`${label} cannot traverse a symbolic link`);
      }
      const realCurrent = fs.realpathSync(current);
      if (!isPathWithin(realCurrent, realRoot)) {
        throw new Error(`${label} escapes its profile root`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        break;
      }
      throw error;
    }
  }
}

export function isEpisodicRecordFilename(name: string): boolean {
  return name.endsWith('.json') || name.endsWith(`.json${ENCRYPTED_EXTENSION}`);
}

export function episodicRootFor(username: string, options: { forWrite?: boolean } = {}): string {
  const normalized = username.trim();
  if (!normalized || normalized === 'anonymous') {
    throw new Error('Episodic memory access requires an authenticated username');
  }
  const resolved = storageClient.resolvePath({ username: normalized, category: 'memory', subcategory: 'episodic' });
  if (!resolved.success || !resolved.path || !resolved.profileRoot) {
    throw new Error(resolved.error || `Cannot resolve episodic memory path for ${normalized}`);
  }
  if (options.forWrite && resolved.usingFallback) {
    throw new Error(
      `Write blocked: profile is in read-only fallback mode (${resolved.error || 'primary storage unavailable'})`
    );
  }
  const status = storageClient.status(normalized);
  if (!status.available && !resolved.usingFallback) {
    throw new Error(status.error || 'Profile is locked. Please unlock with your encryption password.');
  }
  if (isProfileEncrypted(resolved.profileRoot) && !isProfileUnlocked(resolved.profileRoot)) {
    throw new Error('Profile is locked. Please unlock with your encryption password.');
  }
  return path.resolve(resolved.path);
}

export function resolveEpisodicRecordPath(root: string, relativePath: string): string {
  if (!relativePath || relativePath.includes('\0') || path.isAbsolute(relativePath)) {
    throw new Error('Episodic memory path must be a non-empty relative path');
  }
  if (!isEpisodicRecordFilename(relativePath)) {
    throw new Error(`Unsupported episodic memory file: ${relativePath}`);
  }

  const resolved = path.resolve(root, relativePath);
  if (resolved === root || !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Episodic memory path escapes its profile root: ${relativePath}`);
  }
  return resolved;
}

export function encryptionKeyForRecord(username: string, relativePath: string): Buffer {
  const resolved = storageClient.resolvePath({
    username,
    category: 'memory',
    subcategory: 'episodic',
  });
  if (!resolved.success || !resolved.profileRoot) {
    throw new Error(resolved.error || `Cannot resolve encrypted profile storage for ${relativePath}`);
  }
  if (!isProfileUnlocked(resolved.profileRoot)) {
    throw new Error(`Encrypted episodic memory is unavailable while the profile is locked: ${relativePath}`);
  }
  const key = getCachedKey(resolved.profileRoot);
  if (!key) {
    throw new Error(`Encrypted episodic memory key is unavailable: ${relativePath}`);
  }
  return key;
}

export function parseEpisodicRecord(username: string, fullPath: string, relativePath: string): EpisodicEvent {
  const encrypted = relativePath.endsWith(ENCRYPTED_EXTENSION);
  const serialized = encrypted
    ? decrypt(
      JSON.parse(fs.readFileSync(fullPath, 'utf8')) as EncryptedData,
      encryptionKeyForRecord(username, relativePath),
    ).toString('utf8')
    : fs.readFileSync(fullPath, 'utf8');
  const parsed = JSON.parse(serialized) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Episodic memory must contain a JSON object');
  }
  const record = parsed as Record<string, unknown>;
  if (typeof record.id !== 'string'
      || typeof record.timestamp !== 'string'
      || Number.isNaN(Date.parse(record.timestamp))
      || typeof record.content !== 'string') {
    throw new Error('Episodic memory requires string id, timestamp, and content fields');
  }
  if (typeof record.tags !== 'undefined'
      && (!Array.isArray(record.tags) || !record.tags.every(value => typeof value === 'string'))) {
    throw new Error('Episodic memory tags must be an array of strings');
  }
  if (typeof record.entities !== 'undefined'
      && (!Array.isArray(record.entities) || !record.entities.every(value => typeof value === 'string'))) {
    throw new Error('Episodic memory entities must be an array of strings');
  }
  if (typeof record.metadata !== 'undefined'
      && (!record.metadata || typeof record.metadata !== 'object' || Array.isArray(record.metadata))) {
    throw new Error('Episodic memory metadata must be an object');
  }

  const validation = validateEvent(parsed as Partial<EpisodicEvent>);
  if (!validation.valid) {
    throw new Error(`Invalid episodic memory: ${validation.errors.join('; ')}`);
  }
  if (validation.warnings.length > 0) {
    throw new Error(`Episodic memory requires normalization: ${validation.warnings.join('; ')}`);
  }
  return parsed as EpisodicEvent;
}

/**
 * Re-read a capture result through the canonical profile and encryption owner.
 * Retryable producers use this to return the already-durable event rather than
 * a newly regenerated value when an idempotent capture is replayed.
 */
export function readCapturedEpisodicEvent(username: string, filePath: string): EpisodicEvent {
  const normalizedUsername = username.trim();
  if (!normalizedUsername) throw new Error('Captured episodic memory read requires a username');
  if (!filePath.trim() || !path.isAbsolute(filePath)) {
    throw new Error('Captured episodic memory read requires an absolute capture path');
  }

  const root = episodicRootFor(normalizedUsername);
  const relativePath = path.relative(root, path.resolve(filePath));
  const fullPath = resolveEpisodicRecordPath(root, relativePath);
  const realRoot = fs.realpathSync(root);
  const realPath = fs.realpathSync(fullPath);
  if (!realPath.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error(`Captured episodic memory path escapes its profile root: ${relativePath}`);
  }
  const stats = fs.statSync(realPath);
  if (!stats.isFile()) throw new Error(`Captured episodic memory is not a file: ${relativePath}`);
  if (stats.size > DEFAULT_MAX_EPISODIC_RECORD_BYTES) {
    throw new Error(`Captured episodic memory exceeds ${DEFAULT_MAX_EPISODIC_RECORD_BYTES} bytes`);
  }
  return parseEpisodicRecord(normalizedUsername, realPath, relativePath);
}

type NewestFirstScanUnit =
  | { kind: 'dir'; dir: string; dateKey: string; priority: number; name: string }
  | { kind: 'file'; fullPath: string; dateKey: string; priority: number; name: string };

function newestFirstCategoryPriority(name: string): number {
  if (name === 'tool-invocations' || name === 'actions') return 2;
  return 1;
}

function extractFilenameDateKey(name: string): string {
  const dashed = /^(\d{4})-(\d{2})-(\d{2})\b/.exec(name);
  if (dashed) return `${dashed[1]}/${dashed[2]}/${dashed[3]}`;
  const compact = /^(\d{4})(\d{2})(\d{2})\b/.exec(name);
  if (compact) return `${compact[1]}/${compact[2]}/${compact[3]}`;
  return '';
}

/**
 * Enumerate existing episodic records through the canonical profile and
 * encryption owners. Per-file failures are explicit so finite maintenance work
 * cannot turn malformed, locked, or oversized records into an empty success.
 */
export function* scanEpisodicMemoryRecords(
  username: string,
  options: EpisodicMemoryScanOptions = {},
): Generator<EpisodicMemoryScanOutcome> {
  const maxFileSizeBytes = options.maxFileSizeBytes ?? DEFAULT_MAX_EPISODIC_RECORD_BYTES;
  if (!Number.isInteger(maxFileSizeBytes) || maxFileSizeBytes < 1) {
    throw new Error('Episodic memory maximum file size must be a positive integer');
  }
  const maxFiles = options.maxFiles ?? Number.POSITIVE_INFINITY;
  if (maxFiles !== Number.POSITIVE_INFINITY && (!Number.isInteger(maxFiles) || maxFiles < 1)) {
    throw new Error('Episodic memory maximum file count must be a positive integer');
  }

  const root = episodicRootFor(username);
  if (!fs.existsSync(root)) return;
  let filesConsidered = 0;

  function readSingleFile(fullPath: string): EpisodicMemoryScanOutcome {
    filesConsidered += 1;
    const relativePath = path.relative(root, fullPath);
    try {
      const stats = fs.statSync(fullPath);
      if (stats.size > maxFileSizeBytes) {
        throw new Error(`Memory file exceeds ${maxFileSizeBytes} bytes`);
      }
      return {
        status: 'record',
        record: {
          relativePath,
          encrypted: relativePath.endsWith(ENCRYPTED_EXTENSION),
          sizeBytes: stats.size,
          event: parseEpisodicRecord(username, fullPath, relativePath),
        },
      };
    } catch (error) {
      return {
        status: 'failed',
        relativePath,
        error: (error as Error).message,
      };
    }
  }

  function* walk(directory: string): Generator<EpisodicMemoryScanOutcome> {
    if (filesConsidered >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true })
        .sort((left, right) => left.name.localeCompare(right.name));
      if (options.newestFirst) entries.reverse();
    } catch (error) {
      yield {
        status: 'failed',
        relativePath: path.relative(root, directory) || '.',
        error: `Cannot read episodic memory directory: ${(error as Error).message}`,
      };
      return;
    }

    for (const entry of entries) {
      if (filesConsidered >= maxFiles) return;
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        yield* walk(fullPath);
        continue;
      }
      if (!entry.isFile() || !isEpisodicRecordFilename(entry.name)) {
        continue;
      }
      yield readSingleFile(fullPath);
    }
  }

  if (!options.newestFirst) {
    yield* walk(root);
    return;
  }

  // Date-ordered traversal across root YYYY/MM/DD trees and category subtrees so
  // numeric year dirs (e.g. 2026/) are never starved behind alphabetically greater
  // category dirs (e.g. tool-invocations/, reflections/, dreams/).
  const units: NewestFirstScanUnit[] = [];
  const dirErrors: Array<{ relativePath: string; error: string }> = [];

  const readDirSafe = (directory: string): fs.Dirent[] | null => {
    try {
      return fs.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      dirErrors.push({
        relativePath: path.relative(root, directory) || '.',
        error: `Cannot read episodic memory directory: ${(error as Error).message}`,
      });
      return null;
    }
  };

  const collectYearDir = (yearDir: string, year: string, priority: number, labelPrefix: string): void => {
    const yearEntries = readDirSafe(yearDir);
    if (!yearEntries) return;
    for (const entry of yearEntries) {
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(yearDir, entry.name);
      if (entry.isDirectory() && /^\d{2}$/.test(entry.name)) {
        const monthEntries = readDirSafe(fullPath);
        if (!monthEntries) continue;
        for (const monthEntry of monthEntries) {
          if (monthEntry.name.startsWith('.')) continue;
          const monthChildPath = path.join(fullPath, monthEntry.name);
          if (monthEntry.isDirectory() && /^\d{2}$/.test(monthEntry.name)) {
            units.push({
              kind: 'dir',
              dir: monthChildPath,
              dateKey: `${year}/${entry.name}/${monthEntry.name}`,
              priority,
              name: `${labelPrefix}${year}/${entry.name}/${monthEntry.name}`,
            });
          } else if (monthEntry.isDirectory()) {
            units.push({
              kind: 'dir',
              dir: monthChildPath,
              dateKey: `${year}/${entry.name}`,
              priority,
              name: `${labelPrefix}${year}/${entry.name}/${monthEntry.name}`,
            });
          } else if (monthEntry.isFile() && isEpisodicRecordFilename(monthEntry.name)) {
            units.push({
              kind: 'file',
              fullPath: monthChildPath,
              dateKey: `${year}/${entry.name}`,
              priority,
              name: `${labelPrefix}${year}/${entry.name}/${monthEntry.name}`,
            });
          }
        }
      } else if (entry.isDirectory()) {
        units.push({
          kind: 'dir',
          dir: fullPath,
          dateKey: year,
          priority,
          name: `${labelPrefix}${year}/${entry.name}`,
        });
      } else if (entry.isFile() && isEpisodicRecordFilename(entry.name)) {
        units.push({
          kind: 'file',
          fullPath,
          dateKey: year,
          priority,
          name: `${labelPrefix}${year}/${entry.name}`,
        });
      }
    }
  };

  const rootEntries = readDirSafe(root);
  if (!rootEntries) {
    for (const err of dirErrors) {
      yield { status: 'failed', relativePath: err.relativePath, error: err.error };
    }
    return;
  }

  for (const entry of rootEntries) {
    if (entry.name.startsWith('.')) continue;
    const fullPath = path.join(root, entry.name);
    if (entry.isDirectory() && /^\d{4}$/.test(entry.name)) {
      collectYearDir(fullPath, entry.name, 0, '');
    } else if (entry.isDirectory()) {
      const priority = newestFirstCategoryPriority(entry.name);
      const catEntries = readDirSafe(fullPath);
      if (!catEntries) continue;
      for (const catEntry of catEntries) {
        if (catEntry.name.startsWith('.')) continue;
        const catChildPath = path.join(fullPath, catEntry.name);
        if (catEntry.isDirectory() && /^\d{4}$/.test(catEntry.name)) {
          collectYearDir(catChildPath, catEntry.name, priority, `${entry.name}/`);
        } else if (catEntry.isDirectory()) {
          units.push({
            kind: 'dir',
            dir: catChildPath,
            dateKey: '',
            priority,
            name: `${entry.name}/${catEntry.name}`,
          });
        } else if (catEntry.isFile() && isEpisodicRecordFilename(catEntry.name)) {
          units.push({
            kind: 'file',
            fullPath: catChildPath,
            dateKey: extractFilenameDateKey(catEntry.name),
            priority,
            name: `${entry.name}/${catEntry.name}`,
          });
        }
      }
    } else if (entry.isFile() && isEpisodicRecordFilename(entry.name)) {
      units.push({
        kind: 'file',
        fullPath,
        dateKey: extractFilenameDateKey(entry.name),
        priority: 0,
        name: entry.name,
      });
    }
  }

  units.sort((left, right) => {
    const dateDiff = right.dateKey.localeCompare(left.dateKey);
    if (dateDiff !== 0) return dateDiff;
    const prioDiff = left.priority - right.priority;
    if (prioDiff !== 0) return prioDiff;
    return right.name.localeCompare(left.name);
  });

  for (const err of dirErrors) {
    if (filesConsidered >= maxFiles) return;
    yield { status: 'failed', relativePath: err.relativePath, error: err.error };
  }

  for (const unit of units) {
    if (filesConsidered >= maxFiles) return;
    if (unit.kind === 'file') {
      yield readSingleFile(unit.fullPath);
    } else {
      yield* walk(unit.dir);
    }
  }
}

/**
 * Atomically update only enrichment-owned fields on an existing memory. The
 * record is re-read and identity-checked immediately before writing so a stale
 * graph result cannot replace another writer's memory content.
 */

export function searchMemory(query: string, username?: string): string[] {
  const ctx = getUserContext();
  const resolvedUsername = username?.trim()
    || (ctx?.username && ctx.username !== 'anonymous' ? ctx.username : undefined);
  if (!resolvedUsername) {
    throw new Error('Memory search requires a profile username or user context');
  }

  const profileRootResult = storageClient.resolveProfileRoot(resolvedUsername);
  if (!profileRootResult.success || !profileRootResult.profileRoot) {
    throw new Error(profileRootResult.error || `Cannot resolve profile root for ${resolvedUsername}`);
  }
  const status = storageClient.status(resolvedUsername);
  if (!status.available && !profileRootResult.usingFallback) {
    throw new Error(status.error || 'Profile is locked. Please unlock with your encryption password.');
  }
  if (isProfileEncrypted(profileRootResult.profileRoot) && !isProfileUnlocked(profileRootResult.profileRoot)) {
    throw new Error('Profile is locked. Please unlock with your encryption password.');
  }

  const profileRoot = path.resolve(profileRootResult.profileRoot);
  const needle = query.toLowerCase();
  const results: string[] = [];

  // 1. Search episodic memories via the canonical encryption-aware scanner
  const episodicRoot = episodicRootFor(resolvedUsername);
  for (const outcome of scanEpisodicMemoryRecords(resolvedUsername)) {
    if (outcome.status === 'failed') {
      if (/locked/i.test(outcome.error)) {
        throw new Error(outcome.error);
      }
      continue;
    }
    if (JSON.stringify(outcome.record.event).toLowerCase().includes(needle)) {
      results.push(path.relative(profileRoot, path.join(episodicRoot, outcome.record.relativePath)));
    }
  }

  // 2. Search semantic and tasks storage via storageClient (supports .enc)
  const searchSubcategory = (subcategory: 'semantic' | 'tasks') => {
    const subResult = storageClient.resolvePath({
      username: resolvedUsername,
      category: 'memory',
      subcategory,
    });
    if (!subResult.success || !subResult.path) return;
    const baseDir = path.resolve(subResult.path);
    if (!fs.existsSync(baseDir)) return;
    assertNoEscapingSymlink(profileRoot, baseDir, `Memory ${subcategory} directory`);

    const walkLogical = (dir: string) => {
      const seenLogical = new Set<string>();
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue;
        const fullPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walkLogical(fullPath);
          continue;
        }
        if (!entry.isFile()) continue;
        const logicalName = entry.name.endsWith(ENCRYPTED_EXTENSION)
          ? entry.name.slice(0, -ENCRYPTED_EXTENSION.length)
          : entry.name;
        const logicalFull = path.join(dir, logicalName);
        if (seenLogical.has(logicalFull)) continue;
        seenLogical.add(logicalFull);

        const relFromSub = path.relative(baseDir, logicalFull).replace(/\\/g, '/');
        const read = storageClient.readSync({
          username: resolvedUsername,
          category: 'memory',
          subcategory,
          relativePath: relFromSub,
          encoding: 'utf8',
        });
        if (!read.success || read.data === undefined) {
          if (/locked/i.test(read.error || '')) {
            throw new Error(read.error);
          }
          continue;
        }
        if (String(read.data).toLowerCase().includes(needle)) {
          results.push(path.relative(profileRoot, read.path || fullPath));
        }
      }
    };

    walkLogical(baseDir);
  };

  searchSubcategory('semantic');
  searchSubcategory('tasks');
  return results;
}

/**
 * Recursively collect all episodic memory files (JSON and encrypted JSON)
 * under the current user's profile through the canonical scanner.
 * Returns absolute paths sorted lexicographically for deterministic processing.
 */
export function listEpisodicFiles(username?: string): string[] {
  const ctx = getUserContext();
  const resolvedUsername = username?.trim()
    || (ctx?.username && ctx.username !== 'anonymous' ? ctx.username : undefined);
  if (!resolvedUsername) {
    throw new Error('Cannot list episodic files without a profile username or user context');
  }

  const root = episodicRootFor(resolvedUsername);
  const files: string[] = [];
  for (const outcome of scanEpisodicMemoryRecords(resolvedUsername)) {
    if (outcome.status === 'record') {
      files.push(path.join(root, outcome.record.relativePath));
    } else if (/locked/i.test(outcome.error)) {
      throw new Error(outcome.error);
    }
  }
  files.sort();
  return files;
}
