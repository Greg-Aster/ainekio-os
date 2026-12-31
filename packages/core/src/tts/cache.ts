/**
 * Shared TTS Cache Utilities
 * Used by all TTS providers for consistent caching
 */

import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { audit } from '../system/audit.js';
import { getUserContext } from '../storage/context.js';
import {
  decrypt,
  encrypt,
  ENCRYPTED_EXTENSION,
  getCachedKey,
  isProfileEncrypted,
  isProfileUnlocked,
  type EncryptedData,
} from '../security/encryption.js';
import { getDefaultProfilePath, resolveProfileRoot, systemPaths } from '../storage/path-builder.js';
import { getProfileStorageConfig } from '../auth/users.js';
import type { CacheConfig } from './interface.js';

interface CacheDirIndex {
  dirMtimeMs: number;
  totalBytes: number;
  entries: Map<string, { size: number; mtimeMs: number }>;
}

interface PendingCacheWrite {
  buffer: Buffer;
  directory: string;
  generation: number;
}

type CacheEncryptionState =
  | { mode: 'plain' }
  | { mode: 'aes256-locked'; profileRoot: string }
  | { mode: 'aes256-unlocked'; profileRoot: string; key: Buffer };

const directoryIndexCache = new Map<string, CacheDirIndex>();
const loadingDirIndexPromises = new Map<string, Promise<CacheDirIndex>>();
const directoryMaintenanceQueues = new Map<string, Promise<void>>();
const directoryGenerations = new Map<string, number>();
const knownDirectories = new Set<string>();
const pendingWrites = new Map<string, PendingCacheWrite>();
let tempFileSequence = 0;

function normalizeDir(directory: string): string {
  return path.resolve(directory);
}

function getDirectoryGeneration(directory: string): number {
  return directoryGenerations.get(directory) ?? 0;
}

function isAudioCacheFile(filename: string): boolean {
  return filename.endsWith('.wav') || filename.endsWith(`.wav${ENCRYPTED_EXTENSION}`);
}

function isPathWithin(target: string, root: string): boolean {
  const normalizedTarget = path.resolve(target);
  const normalizedRoot = path.resolve(root);
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(normalizedRoot + path.sep);
}

function resolveCacheEncryption(cacheConfig: CacheConfig, directory: string): CacheEncryptionState {
  let profileUsername: string | undefined;
  if (cacheConfig.username && cacheConfig.username !== 'anonymous' && cacheConfig.username !== 'guest') {
    profileUsername = cacheConfig.username;
  } else {
    const context = getUserContext();
    if (
      context?.username
      && context.username !== 'anonymous'
      && context.username !== 'guest'
      && context.profilePaths?.root
      && isPathWithin(directory, context.profilePaths.root)
    ) {
      profileUsername = context.username;
    }
  }

  if (profileUsername) {
    try {
      const storageConfig = getProfileStorageConfig(profileUsername);
      if (storageConfig?.encryption?.type === 'aes256') {
        const profileRoot = storageConfig.path
          ? resolveProfileRoot(profileUsername).root
          : getDefaultProfilePath(profileUsername);
        if (isProfileUnlocked(profileRoot)) {
          const key = getCachedKey(profileRoot);
          if (key) {
            return { mode: 'aes256-unlocked', profileRoot, key };
          }
        }
        return { mode: 'aes256-locked', profileRoot };
      }
    } catch {
      return { mode: 'aes256-locked', profileRoot: directory };
    }
  }

  // Also detect AES-256 profile encryption from the target directory ancestry
  // so direct callers without username metadata never leak plaintext audio.
  const systemRoot = path.resolve(systemPaths.root);
  let cursor = directory;
  for (let depth = 0; depth < 4; depth += 1) {
    if (cursor === systemRoot) break;
    if (isProfileEncrypted(cursor)) {
      if (isProfileUnlocked(cursor)) {
        const key = getCachedKey(cursor);
        if (key) {
          return { mode: 'aes256-unlocked', profileRoot: cursor, key };
        }
      }
      return { mode: 'aes256-locked', profileRoot: cursor };
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }

  return { mode: 'plain' };
}

/**
 * Generate a cache key for text, model/provider, and speaking rate
 */
export function getCacheKey(text: string, identifier: string, speakingRate: number): string {
  const key = `${text}|${identifier}|${speakingRate}`;
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
}

/**
 * Check if cached audio exists (including in-flight async cache writes)
 */
export function getCachedAudio(
  cacheConfig: CacheConfig,
  text: string,
  identifier: string,
  speakingRate: number
): Buffer | null {
  if (!cacheConfig.enabled) return null;

  const directory = normalizeDir(cacheConfig.directory);
  const encryption = resolveCacheEncryption(cacheConfig, directory);
  if (encryption.mode === 'aes256-locked') {
    return null;
  }

  const cacheKey = getCacheKey(text, identifier, speakingRate);
  const cachePath = path.join(
    directory,
    encryption.mode === 'aes256-unlocked' ? `${cacheKey}.wav${ENCRYPTED_EXTENSION}` : `${cacheKey}.wav`,
  );

  const pending = pendingWrites.get(cachePath);
  if (pending && pending.generation === getDirectoryGeneration(directory)) {
    audit({
      level: 'info',
      category: 'action',
      event: 'tts_cache_hit',
      details: { cacheKey, textLength: text.length, identifier, speakingRate },
      actor: 'system',
    });
    return Buffer.from(pending.buffer);
  }

  try {
    let buffer: Buffer;
    if (encryption.mode === 'aes256-unlocked') {
      const encryptedContent = fs.readFileSync(cachePath, 'utf8');
      const encryptedData = JSON.parse(encryptedContent) as EncryptedData;
      buffer = decrypt(encryptedData, encryption.key);
    } else {
      buffer = fs.readFileSync(cachePath);
    }
    audit({
      level: 'info',
      category: 'action',
      event: 'tts_cache_hit',
      details: { cacheKey, textLength: text.length, identifier, speakingRate },
      actor: 'system',
    });
    return buffer;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return null;
    }
    if (encryption.mode === 'aes256-unlocked') {
      return null;
    }
    throw error;
  }
}

function loadDirIndexSync(directory: string): CacheDirIndex {
  let dirStat: fs.Stats;
  try {
    dirStat = fs.statSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') {
      directoryIndexCache.delete(directory);
      knownDirectories.delete(directory);
      return { dirMtimeMs: 0, totalBytes: 0, entries: new Map() };
    }
    throw error;
  }

  const cached = directoryIndexCache.get(directory);
  if (cached && cached.dirMtimeMs === dirStat.mtimeMs) {
    return cached;
  }

  const entries = new Map<string, { size: number; mtimeMs: number }>();
  let totalBytes = 0;
  for (const file of fs.readdirSync(directory)) {
    if (!isAudioCacheFile(file)) continue;
    const filePath = path.join(directory, file);
    try {
      const stat = fs.statSync(filePath);
      totalBytes += stat.size;
      entries.set(filePath, { size: stat.size, mtimeMs: stat.mtimeMs });
    } catch {
      // Ignore files deleted concurrently
    }
  }
  const index: CacheDirIndex = { dirMtimeMs: dirStat.mtimeMs, totalBytes, entries };
  directoryIndexCache.set(directory, index);
  return index;
}

async function getOrLoadDirIndexAsync(directory: string, expectedGeneration: number): Promise<CacheDirIndex | null> {
  let dirStat: fs.Stats;
  try {
    dirStat = await fsPromises.stat(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') {
      directoryIndexCache.delete(directory);
      knownDirectories.delete(directory);
      return null;
    }
    throw error;
  }

  const existing = directoryIndexCache.get(directory);
  if (existing && existing.dirMtimeMs === dirStat.mtimeMs) {
    return existing;
  }
  if (existing) {
    directoryIndexCache.delete(directory);
  }

  const inFlight = loadingDirIndexPromises.get(directory);
  if (inFlight) return inFlight;

  const loadPromise = (async (): Promise<CacheDirIndex> => {
    const entries = new Map<string, { size: number; mtimeMs: number }>();
    let totalBytes = 0;
    const files = (await fsPromises.readdir(directory)).filter(isAudioCacheFile);
    const batchSize = 64;
    for (let offset = 0; offset < files.length; offset += batchSize) {
      if (getDirectoryGeneration(directory) !== expectedGeneration) break;
      const batch = files.slice(offset, offset + batchSize);
      const stats = await Promise.all(
        batch.map(async (file) => {
          const filePath = path.join(directory, file);
          try {
            const stat = await fsPromises.stat(filePath);
            return { filePath, size: stat.size, mtimeMs: stat.mtimeMs };
          } catch {
            return null;
          }
        })
      );
      for (const item of stats) {
        if (!item) continue;
        totalBytes += item.size;
        entries.set(item.filePath, { size: item.size, mtimeMs: item.mtimeMs });
      }
    }
    let finalMtimeMs = dirStat.mtimeMs;
    try {
      finalMtimeMs = (await fsPromises.stat(directory)).mtimeMs;
    } catch {}
    const index: CacheDirIndex = { dirMtimeMs: finalMtimeMs, totalBytes, entries };
    if (getDirectoryGeneration(directory) === expectedGeneration) {
      directoryIndexCache.set(directory, index);
    }
    return index;
  })().finally(() => {
    if (loadingDirIndexPromises.get(directory) === loadPromise) {
      loadingDirIndexPromises.delete(directory);
    }
  });

  loadingDirIndexPromises.set(directory, loadPromise);
  try {
    return await loadPromise;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      directoryIndexCache.delete(directory);
      knownDirectories.delete(directory);
      return null;
    }
    throw error;
  }
}

function enqueueDirectoryMaintenance(directory: string, task: () => Promise<void>): Promise<void> {
  const previous = directoryMaintenanceQueues.get(directory) ?? Promise.resolve();
  const next = previous.then(task, task);
  const tracked = next.finally(() => {
    if (directoryMaintenanceQueues.get(directory) === tracked) {
      directoryMaintenanceQueues.delete(directory);
    }
  });
  directoryMaintenanceQueues.set(directory, tracked);
  return tracked;
}

export async function flushCacheMaintenance(directory?: string): Promise<void> {
  if (directory !== undefined) {
    await (directoryMaintenanceQueues.get(normalizeDir(directory)) ?? Promise.resolve());
    return;
  }
  await Promise.all([...directoryMaintenanceQueues.values()]);
}

/**
 * Persist synthesized audio asynchronously without blocking the Node event loop,
 * while scheduling directory-index scan and size-limit eviction in the background.
 */
export async function cacheAudio(
  cacheConfig: CacheConfig,
  text: string,
  identifier: string,
  speakingRate: number,
  audioBuffer: Buffer
): Promise<void> {
  if (!cacheConfig.enabled) return;

  const directory = normalizeDir(cacheConfig.directory);
  const encryption = resolveCacheEncryption(cacheConfig, directory);
  if (encryption.mode === 'aes256-locked') {
    // Never write unencrypted audio to disk for a locked AES-256 profile.
    return;
  }

  const generation = getDirectoryGeneration(directory);
  const cacheKey = getCacheKey(text, identifier, speakingRate);
  const plainPath = path.join(directory, `${cacheKey}.wav`);
  const cachePath = encryption.mode === 'aes256-unlocked'
    ? path.join(directory, `${cacheKey}.wav${ENCRYPTED_EXTENSION}`)
    : plainPath;
  const stagedCopy = Buffer.from(audioBuffer);
  const diskPayload = encryption.mode === 'aes256-unlocked'
    ? Buffer.from(JSON.stringify(encrypt(stagedCopy, encryption.key)), 'utf8')
    : stagedCopy;
  const pendingEntry: PendingCacheWrite = { buffer: stagedCopy, directory, generation };
  pendingWrites.set(cachePath, pendingEntry);

  const tempPath = `${cachePath}.${process.pid}.${++tempFileSequence}.tmp`;
  try {
    if (!knownDirectories.has(directory)) {
      await fsPromises.mkdir(directory, { recursive: true, mode: 0o700 });
      await fsPromises.chmod(directory, 0o700).catch(() => {});
      knownDirectories.add(directory);
    }
    if (getDirectoryGeneration(directory) !== generation) {
      return;
    }

    try {
      await fsPromises.writeFile(tempPath, diskPayload, { mode: 0o600 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await fsPromises.mkdir(directory, { recursive: true, mode: 0o700 });
      await fsPromises.chmod(directory, 0o700).catch(() => {});
      knownDirectories.add(directory);
      if (getDirectoryGeneration(directory) !== generation) return;
      await fsPromises.writeFile(tempPath, diskPayload, { mode: 0o600 });
    }

    if (getDirectoryGeneration(directory) !== generation) {
      await fsPromises.rm(tempPath, { force: true });
      return;
    }
    await fsPromises.rename(tempPath, cachePath);

    // Re-check generation after rename so a concurrent clearCache() cannot be
    // resurrected by an in-flight rename.
    if (getDirectoryGeneration(directory) !== generation) {
      await fsPromises.rm(cachePath, { force: true }).catch(() => {});
      return;
    }

    if (encryption.mode === 'aes256-unlocked') {
      await fsPromises.rm(plainPath, { force: true }).catch(() => {});
    }

    const writtenAt = Date.now();

    audit({
      level: 'info',
      category: 'action',
      event: 'tts_cache_write',
      details: {
        cacheKey,
        textLength: text.length,
        audioSize: stagedCopy.length,
        encrypted: encryption.mode === 'aes256-unlocked',
        identifier,
        speakingRate,
      },
      actor: 'system',
    });

    void enqueueDirectoryMaintenance(directory, async () => {
      if (getDirectoryGeneration(directory) !== generation) return;
      try {
        const index = await getOrLoadDirIndexAsync(directory, generation);
        if (!index || getDirectoryGeneration(directory) !== generation) return;
        const previous = index.entries.get(cachePath);
        if (previous) {
          index.totalBytes = Math.max(0, index.totalBytes - previous.size);
        }
        index.entries.set(cachePath, { size: diskPayload.length, mtimeMs: writtenAt });
        index.totalBytes += diskPayload.length;
        await enforceCacheLimitAsync(cacheConfig, directory, cachePath, index, generation);
        try {
          index.dirMtimeMs = (await fsPromises.stat(directory)).mtimeMs;
        } catch {}
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        console.warn('[tts-cache] Background cache maintenance failed:', error);
      }
    });
  } catch (error) {
    knownDirectories.delete(directory);
    await fsPromises.rm(tempPath, { force: true }).catch(() => {});
    console.warn('[tts-cache] Failed to persist cached audio:', error);
    audit({
      level: 'warn',
      category: 'action',
      event: 'tts_cache_write_failed',
      details: {
        cacheKey,
        cachePath,
        textLength: text.length,
        audioSize: stagedCopy.length,
        identifier,
        error: (error as Error).message,
      },
      actor: 'system',
    });
  } finally {
    if (pendingWrites.get(cachePath) === pendingEntry) {
      pendingWrites.delete(cachePath);
    }
  }
}

async function enforceCacheLimitAsync(
  cacheConfig: CacheConfig,
  directory: string,
  preservePath: string,
  index: CacheDirIndex,
  expectedGeneration: number
): Promise<void> {
  if (!cacheConfig.maxSizeMB || cacheConfig.maxSizeMB <= 0) {
    return;
  }

  const maxBytes = cacheConfig.maxSizeMB * 1024 * 1024;
  if (index.totalBytes <= maxBytes) return;

  const sorted = [...index.entries.entries()].sort((a, b) => a[1].mtimeMs - b[1].mtimeMs);
  for (const [filePath, meta] of sorted) {
    if (index.totalBytes <= maxBytes || getDirectoryGeneration(directory) !== expectedGeneration) break;
    if (filePath === preservePath || pendingWrites.has(filePath)) continue;
    try {
      await fsPromises.unlink(filePath);
    } catch {
      // Ignore concurrent unlink
    }
    index.entries.delete(filePath);
    index.totalBytes = Math.max(0, index.totalBytes - meta.size);
  }
}

/**
 * Get cache statistics
 */
export function getCacheStats(cacheConfig: CacheConfig): { size: number; files: number } {
  const directory = normalizeDir(cacheConfig.directory);
  if (!cacheConfig.enabled || !fs.existsSync(directory)) {
    return { size: 0, files: 0 };
  }

  const index = loadDirIndexSync(directory);
  return {
    size: Math.round((index.totalBytes / (1024 * 1024)) * 100) / 100, // MB
    files: index.entries.size,
  };
}

/**
 * Clear cache directory
 */
export function clearCache(cacheConfig: CacheConfig): number {
  const directory = normalizeDir(cacheConfig.directory);
  directoryGenerations.set(directory, getDirectoryGeneration(directory) + 1);
  for (const [cachePath, entry] of pendingWrites.entries()) {
    if (entry.directory === directory) {
      pendingWrites.delete(cachePath);
    }
  }
  loadingDirIndexPromises.delete(directory);
  knownDirectories.delete(directory);

  if (!cacheConfig.enabled || !fs.existsSync(directory)) {
    directoryIndexCache.delete(directory);
    return 0;
  }

  const files = fs.readdirSync(directory).filter((f) => isAudioCacheFile(f) || f.endsWith('.tmp'));
  let audioDeleted = 0;

  for (const file of files) {
    try {
      fs.unlinkSync(path.join(directory, file));
      if (isAudioCacheFile(file)) audioDeleted += 1;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  directoryIndexCache.delete(directory);

  audit({
    level: 'info',
    category: 'action',
    event: 'tts_cache_cleared',
    details: { filesDeleted: audioDeleted },
    actor: 'system',
  });

  return audioDeleted;
}
