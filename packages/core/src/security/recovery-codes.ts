import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { resolveProfileRoot, systemPaths } from '../storage/path-builder.js';
import { getUserByUsername } from '../auth/users.js';
import { acquireLock } from '../system/locks.js';

export interface RecoveryCodes {
  codes: string[];
  createdAt: string;
  usedCodes: string[];
}

export interface RecoveryCodesStatus {
  hasCodes: boolean;
  total: number;
  remaining: number;
  used: number;
  createdAt: string | null;
}

interface HashedRecoveryCodeEntry {
  hash: string;
  usedAt?: string;
}

interface StoredHashedRecoveryCodes {
  version: 2;
  algorithm: 'pbkdf2-sha256';
  iterations: number;
  salt: string;
  createdAt: string;
  entries: HashedRecoveryCodeEntry[];
}

const PBKDF2_ITERATIONS = 100_000;
const PBKDF2_KEYLEN = 32;
const PBKDF2_DIGEST = 'sha256';
const LOCK_MAX_ATTEMPTS = 50;
const LOCK_RETRY_MS = 10;
const SYNC_WAIT_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number): void {
  Atomics.wait(SYNC_WAIT_BUFFER, 0, 0, ms);
}

function resolveRecoveryStorageKey(username: string): string {
  const user = getUserByUsername(username);
  if (user?.id && /^[A-Za-z0-9_-]+$/.test(user.id)) {
    return user.id;
  }
  return `user-${crypto.createHash('sha256').update(username).digest('hex')}`;
}

function getRecoveryCodesFilePath(username: string): { filePath: string; lockName: string } {
  const key = resolveRecoveryStorageKey(username);
  const dir = path.join(systemPaths.root, 'persona', 'recovery-codes');
  const filePath = path.join(dir, `${key}.json`);
  const lockName = `recovery-codes-${crypto.createHash('sha256').update(key).digest('hex')}`;
  return { filePath, lockName };
}

function withRecoveryLock<T>(lockName: string, fn: () => T): T {
  let handle: ReturnType<typeof acquireLock> | undefined;
  for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt++) {
    try {
      handle = acquireLock(lockName, { exitOnSignal: false });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && attempt + 1 < LOCK_MAX_ATTEMPTS) {
        sleepSync(LOCK_RETRY_MS);
        continue;
      }
      throw error;
    }
  }
  if (!handle) {
    throw new Error('Could not acquire recovery code lock');
  }
  try {
    return fn();
  } finally {
    handle.release();
  }
}

function normalizeCode(code: string): string {
  return code.trim().toUpperCase();
}

function hashRecoveryCode(normalizedCode: string, saltHex: string, iterations = PBKDF2_ITERATIONS): Buffer {
  return crypto.pbkdf2Sync(
    normalizedCode,
    Buffer.from(saltHex, 'hex'),
    iterations,
    PBKDF2_KEYLEN,
    PBKDF2_DIGEST,
  );
}

function writeHashedStoreAtomically(filePath: string, store: StoredHashedRecoveryCodes): void {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {}

  const tempPath = `${filePath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tempPath, 0o600);
    fs.renameSync(tempPath, filePath);
  } catch (error) {
    try { fs.unlinkSync(tempPath); } catch {}
    throw error;
  }
}

function buildHashedStore(codes: string[], createdAt: string, usedSet: Set<string> = new Set()): StoredHashedRecoveryCodes {
  const salt = crypto.randomBytes(32).toString('hex');
  const now = new Date().toISOString();
  const entries: HashedRecoveryCodeEntry[] = codes.map((raw) => {
    const normalized = normalizeCode(raw);
    const hash = hashRecoveryCode(normalized, salt, PBKDF2_ITERATIONS).toString('hex');
    return usedSet.has(normalized) ? { hash, usedAt: now } : { hash };
  });
  return {
    version: 2,
    algorithm: 'pbkdf2-sha256',
    iterations: PBKDF2_ITERATIONS,
    salt,
    createdAt,
    entries,
  };
}

function readHashedStore(filePath: string): StoredHashedRecoveryCodes | null {
  if (!fs.existsSync(filePath)) {
    return null;
  }
  const raw = fs.readFileSync(filePath, 'utf-8');
  const parsed = JSON.parse(raw) as Partial<StoredHashedRecoveryCodes>;
  if (
    !parsed ||
    parsed.version !== 2 ||
    parsed.algorithm !== 'pbkdf2-sha256' ||
    typeof parsed.salt !== 'string' ||
    typeof parsed.iterations !== 'number' ||
    !Array.isArray(parsed.entries)
  ) {
    throw new Error('Corrupted hashed recovery codes store');
  }
  return parsed as StoredHashedRecoveryCodes;
}

function getAccessibleLegacyRecoveryFile(username: string): string | null {
  try {
    const resolution = resolveProfileRoot(username);
    if (resolution.usingFallback || !resolution.root) {
      return null;
    }
    const legacyFile = path.join(resolution.root, 'recovery-codes.json');
    return fs.existsSync(legacyFile) ? legacyFile : null;
  } catch {
    return null;
  }
}

/**
 * One-time migration from legacy plaintext profiles/<username>/recovery-codes.json
 * into the lock-safe hashed store. Never writes plaintext or writes to fallback storage.
 */
function migrateLegacyRecoveryCodesUnlocked(username: string, targetFilePath: string): StoredHashedRecoveryCodes | null {
  const legacyFile = getAccessibleLegacyRecoveryFile(username);
  if (!legacyFile) {
    return null;
  }

  try {
    const raw = fs.readFileSync(legacyFile, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<RecoveryCodes>;
    if (!parsed || !Array.isArray(parsed.codes)) {
      return null;
    }
    const validCodes = parsed.codes.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
    const usedSet = new Set(
      Array.isArray(parsed.usedCodes)
        ? parsed.usedCodes.filter((item): item is string => typeof item === 'string').map(normalizeCode)
        : [],
    );
    const createdAt = typeof parsed.createdAt === 'string' && parsed.createdAt ? parsed.createdAt : new Date().toISOString();
    const migrated = buildHashedStore(validCodes, createdAt, usedSet);
    writeHashedStoreAtomically(targetFilePath, migrated);
    // Remove legacy plaintext file once hashed copy is durably saved
    try {
      fs.unlinkSync(legacyFile);
    } catch {}
    return migrated;
  } catch {
    return null;
  }
}

function loadOrMigrateHashedStoreUnlocked(username: string, filePath: string): StoredHashedRecoveryCodes | null {
  const existing = readHashedStore(filePath);
  if (existing) {
    return existing;
  }
  return migrateLegacyRecoveryCodesUnlocked(username, filePath);
}

/**
 * Generate 10 random recovery codes
 * Each code is 16 uppercase hex characters (64 bits of cryptographic entropy, 4 groups of 4)
 * Example: ABCD-EFGH-IJKL-MNOP
 */
export function generateRecoveryCodes(): string[] {
  const codes: string[] = [];

  for (let i = 0; i < 10; i++) {
    const bytes = crypto.randomBytes(8);
    const hex = bytes.toString('hex').toUpperCase();
    const formatted = `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`;
    codes.push(formatted);
  }

  return codes;
}

/**
 * Save hashed recovery codes to the lock-safe system location (persona/recovery-codes/<key>.json)
 * so password recovery works even when LUKS/VeraCrypt/AES-256 profiles are locked.
 */
export function saveRecoveryCodes(username: string, codes: string[]): string {
  const { filePath, lockName } = getRecoveryCodesFilePath(username);
  return withRecoveryLock(lockName, () => {
    const store = buildHashedStore(codes, new Date().toISOString());
    writeHashedStoreAtomically(filePath, store);

    // Clean up any legacy plaintext file if accessible
    const legacyFile = getAccessibleLegacyRecoveryFile(username);
    if (legacyFile) {
      try {
        fs.unlinkSync(legacyFile);
      } catch {}
    }

    return filePath;
  });
}

/**
 * Load recovery code metadata for a user.
 * Plaintext codes are never persisted on disk, so `codes` and `usedCodes` are empty for hashed stores.
 */
export function loadRecoveryCodes(username: string): RecoveryCodes | null {
  const { filePath, lockName } = getRecoveryCodesFilePath(username);
  const store = withRecoveryLock(lockName, () => loadOrMigrateHashedStoreUnlocked(username, filePath));
  if (!store) {
    return null;
  }
  return {
    codes: [],
    createdAt: store.createdAt,
    usedCodes: [],
  };
}

/**
 * Get recovery code counts and metadata without exposing any code material.
 */
export function getRecoveryCodesStatus(username: string): RecoveryCodesStatus {
  const { filePath, lockName } = getRecoveryCodesFilePath(username);
  const store = withRecoveryLock(lockName, () => loadOrMigrateHashedStoreUnlocked(username, filePath));
  if (!store) {
    return {
      hasCodes: false,
      total: 0,
      remaining: 0,
      used: 0,
      createdAt: null,
    };
  }
  const total = store.entries.length;
  const used = store.entries.filter((entry) => Boolean(entry.usedAt)).length;
  return {
    hasCodes: total > 0,
    total,
    remaining: total - used,
    used,
    createdAt: store.createdAt,
  };
}

/**
 * Get the count of remaining (unused) recovery codes for a user.
 */
export function getRemainingRecoveryCodesCount(username: string): number {
  return getRecoveryCodesStatus(username).remaining;
}

/**
 * Verify a recovery code using constant-time hash comparison and mark it as used atomically.
 * Returns true if valid and unused, false otherwise.
 */
export function verifyRecoveryCode(username: string, code: string): boolean {
  if (typeof username !== 'string' || !username.trim()) {
    return false;
  }
  if (typeof code !== 'string') {
    return false;
  }
  const normalized = normalizeCode(code);
  if (!normalized) {
    return false;
  }

  const { filePath, lockName } = getRecoveryCodesFilePath(username);
  return withRecoveryLock(lockName, () => {
    const store = loadOrMigrateHashedStoreUnlocked(username, filePath);
    if (!store || store.entries.length === 0) {
      return false;
    }

    const candidateDigest = hashRecoveryCode(normalized, store.salt, store.iterations);
    let matchedIndex = -1;

    // Compare against all entries in constant time to avoid index-based timing leaks
    for (let i = 0; i < store.entries.length; i++) {
      const entry = store.entries[i];
      const storedDigest = Buffer.from(entry.hash, 'hex');
      if (storedDigest.length === candidateDigest.length && crypto.timingSafeEqual(storedDigest, candidateDigest)) {
        if (!entry.usedAt && matchedIndex === -1) {
          matchedIndex = i;
        }
      }
    }

    if (matchedIndex === -1) {
      return false;
    }

    store.entries[matchedIndex].usedAt = new Date().toISOString();
    writeHashedStoreAtomically(filePath, store);
    return true;
  });
}

/**
 * Backwards-compatible export. Because recovery codes are stored hashed at rest,
 * plaintext codes cannot be retrieved after generation; use `getRecoveryCodesStatus()`
 * or `getRemainingRecoveryCodesCount()` for remaining counts.
 */
export function getRemainingCodes(_username: string): string[] {
  return [];
}
