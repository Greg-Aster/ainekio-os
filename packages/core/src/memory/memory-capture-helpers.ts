import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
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
import { getProfileStorageConfig } from '../auth/users.js';
import type { CaptureResult, EpisodicEvent } from './memory-types.js';
import { readCapturedEpisodicEvent } from './memory-episodic-scan.js';

export const LOG_PREFIX = '[memory]';

// ============================================================================
// Memory Deduplication
// ============================================================================

// Cache of recent content hashes to detect duplicates
// Key: normalized content hash, Value: timestamp when first seen
const recentContentHashes = new Map<string, number>();
const DEDUP_CACHE_MAX_SIZE = 500;
const DEDUP_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours

/**
 * Normalize content for duplicate detection.
 * Strips formatting differences to catch semantic duplicates.
 */
function normalizeContent(content: string): string {
  return content
    .toLowerCase()
    .replace(/\s+/g, ' ')           // Collapse whitespace
    .replace(/[^\w\s]/g, '')        // Remove punctuation
    .trim();
}

/**
 * Generate a hash of normalized content for fast duplicate lookup.
 */
function contentHash(content: string): string {
  const normalized = normalizeContent(content);
  return crypto.createHash('sha256').update(normalized).digest('hex').slice(0, 16);
}

function pruneDuplicateCache(now: number): void {
  for (const [hash, seenAt] of recentContentHashes) {
    if (now - seenAt >= DEDUP_CACHE_TTL_MS) {
      recentContentHashes.delete(hash);
    }
  }
  while (recentContentHashes.size > DEDUP_CACHE_MAX_SIZE) {
    const oldestKey = recentContentHashes.keys().next().value;
    if (oldestKey === undefined) break;
    recentContentHashes.delete(oldestKey);
  }
}

/**
 * Check if content is a duplicate of a recent memory.
 * Returns true if duplicate detected within the TTL window.
 */
export function isDuplicateContent(content: string, username?: string): boolean {
  const now = Date.now();
  const hash = JSON.stringify([username, contentHash(content)]);
  const existingTimestamp = recentContentHashes.get(hash);
  if (existingTimestamp !== undefined) {
    if (now - existingTimestamp < DEDUP_CACHE_TTL_MS) {
      console.log(`${LOG_PREFIX} Duplicate content detected, skipping save (hash: ${hash.slice(0, 8)}...)`);
      return true;
    }
    recentContentHashes.delete(hash);
  }

  if (recentContentHashes.size > DEDUP_CACHE_MAX_SIZE) {
    pruneDuplicateCache(now);
  }
  return false;
}

export function rememberCapturedContent(content: string, username?: string): void {
  const now = Date.now();
  const hash = JSON.stringify([username, contentHash(content)]);
  recentContentHashes.delete(hash);
  recentContentHashes.set(hash, now);
  if (recentContentHashes.size > DEDUP_CACHE_MAX_SIZE) {
    pruneDuplicateCache(now);
  }
}

export function clearMemoryCaptureCache(username: string): void {
  for (const key of recentContentHashes.keys()) {
    if (JSON.parse(key)[0] === username) recentContentHashes.delete(key);
  }
}

const DEFAULT_EVENT_CATEGORY = 'episodic';

export function normalizeTag(value: string): string {
  return value.toLowerCase().trim();
}

export function resolveEventCategory(event: EpisodicEvent): string {
  const type = normalizeTag(event.type || '');
  const tags = new Set((event.tags || []).map(normalizeTag));

  // Dedicated categories by explicit type
  if (type === 'reflection') return 'reflections';
  if (type === 'dream' && (tags.has('audio') || tags.has('transcript'))) return 'audio-dreams';
  if (type === 'dream') return 'dreams';
  if (type === 'audio') return 'audio';

  // Tag-driven categories
  // NOTE: 'ingested' and 'ai' tags no longer route to separate directory
  // They now go to the default episodic directory so training pipeline can find them
  if (tags.has('curated')) return 'curated';
  if (tags.has('audio') || tags.has('transcript')) return 'audio';

  // Tool/Action logging
  if (type === 'tool_invocation') return 'tool-invocations';
  if (type === 'action') return 'actions';

  return DEFAULT_EVENT_CATEGORY;
}

export function buildEventDirectory(
  category: string,
  eventTimestamp: string,
  username?: string,
  useLocalDate = false,
): string {
  const date = new Date(eventTimestamp);
  const year = (useLocalDate ? date.getFullYear() : date.getUTCFullYear()).toString();
  const month = ((useLocalDate ? date.getMonth() : date.getUTCMonth()) + 1).toString().padStart(2, '0'); // 01-12
  const day = (useLocalDate ? date.getDate() : date.getUTCDate()).toString().padStart(2, '0'); // 01-31

  // Resolve episodic path via storage router
  const episodicResult = storageClient.resolvePath({
    username,
    category: 'memory',
    subcategory: 'episodic',
  });
  if (!episodicResult.success || !episodicResult.path) {
    throw new Error(episodicResult.error || 'Cannot resolve episodic memory path');
  }
  if (episodicResult.usingFallback) {
    throw new Error(
      `Write blocked: profile is in read-only fallback mode (${episodicResult.error || 'primary storage unavailable'})`
    );
  }
  const episodicPath = episodicResult.path;

  const safeCategory = category.replace(/[^a-z0-9-_]/g, '-');
  if (!safeCategory || safeCategory === DEFAULT_EVENT_CATEGORY) {
    return path.join(episodicPath, year, month, day);
  }
  return path.join(episodicPath, safeCategory, year, month, day);
}

/**
 * Encryption context result
 */
export interface EncryptionContext {
  enabled: boolean;
  key: Buffer | null;
  type?: 'aes256' | 'veracrypt';
}

/**
 * Check if profile encryption is enabled and get encryption key
 * Configured encryption must be available before any capture can be written.
 */
export function getEncryptionContext(username?: string): EncryptionContext {
  if (!username) {
    return { enabled: false, key: null };
  }

  const config = getProfileStorageConfig(username);
  if (!config?.encryption || config.encryption.type === 'none') {
    const resolved = storageClient.resolveProfileRoot(username);
    if (resolved.success && resolved.profileRoot && isProfileEncrypted(resolved.profileRoot)) {
      if (!isProfileUnlocked(resolved.profileRoot)) {
        throw new Error('Profile is locked. Unlock it before capturing memories.');
      }
      const key = getCachedKey(resolved.profileRoot);
      if (!key) {
        throw new Error('Profile encryption key is unavailable; memory capture was not written.');
      }
      return { enabled: true, key, type: 'aes256' };
    }
    return { enabled: false, key: null };
  }

  // For VeraCrypt, the container handles encryption at the filesystem level
  // No application-level encryption needed - the mounted volume is encrypted
  if (config.encryption.type === 'veracrypt') {
    return { enabled: false, key: null, type: 'veracrypt' };
  }

  // For AES-256, we need the cached key
  if (config.encryption.type === 'aes256') {
    const resolved = storageClient.resolveProfileRoot(username);
    if (!resolved.success || !resolved.profileRoot) throw new Error(resolved.error || 'Cannot resolve encrypted profile');
    const profilePath = resolved.profileRoot;
    if (!isProfileUnlocked(profilePath)) {
      throw new Error('Profile is locked. Unlock it before capturing memories.');
    }
    const key = getCachedKey(profilePath);
    if (!key) {
      throw new Error('Profile encryption key is unavailable; memory capture was not written.');
    }
    return { enabled: true, key, type: 'aes256' };
  }

  return { enabled: false, key: null };
}

/**
 * Atomically create a new JSON file without ever overwriting an existing file.
 * Uses a unique temp file + POSIX hardlink so readers never observe partial
 * contents and concurrent writers receive false (EEXIST) cleanly.
 */
export function writeExclusiveAtomicJSON(filePath: string, serializedJson: string): boolean {
  JSON.parse(serializedJson);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}`;
  let tempCreated = false;
  try {
    fs.writeFileSync(tempPath, serializedJson, 'utf8');
    tempCreated = true;
    try {
      fs.linkSync(tempPath, filePath);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        return false;
      }
      if (code === 'EPERM' || code === 'EXDEV' || code === 'ENOTSUP' || code === 'ENOSYS') {
        try {
          fs.writeFileSync(filePath, serializedJson, { encoding: 'utf8', flag: 'wx' });
          return true;
        } catch (wxError) {
          if ((wxError as NodeJS.ErrnoException).code === 'EEXIST') {
            return false;
          }
          throw wxError;
        }
      }
      throw error;
    }
  } finally {
    if (tempCreated) {
      try { fs.unlinkSync(tempPath); } catch {}
    }
  }
}

export function reconcileExistingIdempotentCapture(
  username: string | undefined,
  existingPath: string,
  event: EpisodicEvent,
): CaptureResult {
  if (!username) throw new Error('Idempotent capture requires a profile identity');
  const existing = readCapturedEpisodicEvent(username, existingPath);
  if (
    existing.content !== event.content ||
    existing.response !== event.response ||
    existing.timestamp !== event.timestamp ||
    existing.type !== event.type ||
    existing.metadata?.idempotencyKeyHash !== event.metadata?.idempotencyKeyHash
  ) {
    throw new Error('Memory capture idempotency key conflicts with a different persisted message');
  }
  const encrypted = existingPath.endsWith(ENCRYPTED_EXTENSION);
  return {
    eventId: event.id,
    filePath: existingPath,
    encrypted,
    encryptionType: encrypted ? 'aes256' : undefined,
    timestamp: event.timestamp,
    eventType: event.type || 'observation',
    bytesWritten: 0,
    deduplicated: true,
  };
}

/**
 * Capture event with full metadata (encryption-aware)
 * Returns detailed result including file path and encryption status
 */
