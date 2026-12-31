/**
 * Conversation Buffer Locking System
 *
 * Provides per-(username, mode) OS-level file locks via `locks.ts` to prevent
 * race conditions across windows, tabs, and processes without blocking the
 * event loop or contending on a shared registry file.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { systemPaths } from '../storage/path-builder.js';
import { generateUUID } from '../system/uuid.js';
import { audit } from '../system/audit.js';
import { acquireLock, isLocked, type LockHandle } from '../system/locks.js';

/**
 * Buffer lock information
 */
export type BufferLockMode = 'conversation' | 'inner' | 'system' | 'robot' | 'terminal';

const VALID_BUFFER_MODES = new Set<BufferLockMode>(['conversation', 'inner', 'system', 'robot', 'terminal']);

export interface BufferLock {
  lockId: string;           // Unique lock identifier
  username: string;         // User whose buffer is locked
  mode: BufferLockMode;     // Buffer mode being locked
  windowId?: string;        // Window that owns the lock
  acquiredAt: string;       // When lock was acquired
  expiresAt: string;        // When lock expires
  operation: string;        // Description of operation (for debugging)
}

interface ActiveBufferLockEntry {
  lock: BufferLock;
  handle: LockHandle;
  metaPath: string;
}

// Lock timeout (30 seconds - should be enough for any buffer operation)
const LOCK_TIMEOUT = 30 * 1000;

// Maximum lock wait time (10 seconds)
const MAX_LOCK_WAIT = 10 * 1000;

const INITIAL_BACKOFF_MS = 15;
const MAX_BACKOFF_MS = 100;
const BUFFER_LOCK_PREFIX = 'buffer-';

const activeLocks = new Map<string, ActiveBufferLockEntry>();

function getLocksDir(): string {
  return path.join(systemPaths.run, 'locks');
}

function bufferLockName(username: string, mode: BufferLockMode): string {
  if (typeof username !== 'string' || !username.trim()) {
    throw new Error('Buffer lock requires a non-empty username');
  }
  if (!VALID_BUFFER_MODES.has(mode)) {
    throw new Error(`Invalid buffer lock mode: ${String(mode)}`);
  }
  const digest = crypto.createHash('sha256').update(username).digest('hex');
  return `${BUFFER_LOCK_PREFIX}${mode}-${digest}`;
}

function metaPathForLock(lockPath: string): string {
  return `${lockPath}.meta.json`;
}

function writeMetaAtomically(metaPath: string, lock: BufferLock): void {
  const tempPath = `${metaPath}.tmp.${process.pid}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}`;
  try {
    fs.writeFileSync(tempPath, JSON.stringify(lock, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tempPath, metaPath);
  } catch (error) {
    try { fs.unlinkSync(tempPath); } catch {}
    throw error;
  }
}

function readLockMeta(metaPath: string): BufferLock | null {
  try {
    if (!fs.existsSync(metaPath)) return null;
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Partial<BufferLock>;
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      typeof parsed.lockId !== 'string' ||
      typeof parsed.username !== 'string' ||
      typeof parsed.mode !== 'string' ||
      !VALID_BUFFER_MODES.has(parsed.mode as BufferLockMode) ||
      typeof parsed.acquiredAt !== 'string' ||
      typeof parsed.expiresAt !== 'string' ||
      typeof parsed.operation !== 'string'
    ) {
      return null;
    }
    return {
      lockId: parsed.lockId,
      username: parsed.username,
      mode: parsed.mode as BufferLockMode,
      ...(typeof parsed.windowId === 'string' ? { windowId: parsed.windowId } : {}),
      acquiredAt: parsed.acquiredAt,
      expiresAt: parsed.expiresAt,
      operation: parsed.operation,
    };
  } catch {
    return null;
  }
}

function unlinkQuietly(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
}

function isLockExpired(lock: BufferLock, nowMs: number): boolean {
  const expiresMs = Date.parse(lock.expiresAt);
  return Number.isFinite(expiresMs) && expiresMs <= nowMs;
}

function reclaimExpiredLock(lockPath: string, existingMeta: BufferLock): boolean {
  const inProcess = activeLocks.get(existingMeta.lockId);
  if (inProcess && inProcess.handle.path === lockPath) {
    activeLocks.delete(existingMeta.lockId);
    try { unlinkQuietly(inProcess.metaPath); } catch {}
    try { inProcess.handle.release(); } catch {}
    return true;
  }

  try {
    const statBefore = fs.lstatSync(lockPath);
    const recheckedMeta = readLockMeta(metaPathForLock(lockPath));
    if (!recheckedMeta || recheckedMeta.lockId !== existingMeta.lockId || !isLockExpired(recheckedMeta, Date.now())) {
      return false;
    }
    const statAfter = fs.lstatSync(lockPath);
    if (statBefore.dev !== statAfter.dev || statBefore.ino !== statAfter.ino) {
      return false;
    }
    unlinkQuietly(metaPathForLock(lockPath));
    fs.unlinkSync(lockPath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    return false;
  }
}

/**
 * Check if a buffer is currently locked.
 */
export function isBufferLocked(username: string, mode: BufferLockMode): BufferLock | null {
  const lockName = bufferLockName(username, mode);
  const lockPath = path.join(getLocksDir(), `${lockName}.lock`);
  const metaPath = metaPathForLock(lockPath);

  if (!isLocked(lockName)) {
    try { unlinkQuietly(metaPath); } catch {}
    return null;
  }

  const meta = readLockMeta(metaPath);
  if (meta) {
    if (isLockExpired(meta, Date.now())) {
      return null;
    }
    return meta;
  }

  for (const entry of activeLocks.values()) {
    if (entry.handle.path === lockPath) {
      return isLockExpired(entry.lock, Date.now()) ? null : entry.lock;
    }
  }

  const nowIso = new Date().toISOString();
  return {
    lockId: lockName,
    username,
    mode,
    acquiredAt: nowIso,
    expiresAt: new Date(Date.now() + LOCK_TIMEOUT).toISOString(),
    operation: 'unknown',
  };
}

/**
 * Acquire a per-(username, mode) OS file lock atomically.
 */
export function acquireBufferLock(
  username: string,
  mode: BufferLockMode,
  operation: string,
  windowId?: string
): BufferLock | null {
  const lockName = bufferLockName(username, mode);
  const lockPath = path.join(getLocksDir(), `${lockName}.lock`);
  const metaPath = metaPathForLock(lockPath);

  for (let attempt = 0; attempt < 2; attempt++) {
    let handle: LockHandle;
    try {
      handle = acquireLock(lockName, { exitOnSignal: false });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        const existing = readLockMeta(metaPath);
        if (existing && isLockExpired(existing, Date.now()) && attempt === 0) {
          if (reclaimExpiredLock(lockPath, existing)) {
            continue;
          }
        }
        console.warn(`[buffer-locks] Buffer ${username}:${mode} already locked by ${existing?.windowId || 'unknown'}`);
        return null;
      }
      throw error;
    }

    const nowMs = Date.now();
    const lock: BufferLock = {
      lockId: generateUUID(),
      username,
      mode,
      ...(windowId !== undefined ? { windowId } : {}),
      acquiredAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + LOCK_TIMEOUT).toISOString(),
      operation,
    };

    try {
      writeMetaAtomically(metaPath, lock);
    } catch (error) {
      try { unlinkQuietly(metaPath); } catch {}
      try { handle.release(); } catch {}
      throw error;
    }

    activeLocks.set(lock.lockId, { lock, handle, metaPath });
    return lock;
  }

  return null;
}

/**
 * Release a buffer lock atomically.
 */
export function releaseBufferLock(lockId: string): boolean {
  const entry = activeLocks.get(lockId);
  if (entry) {
    activeLocks.delete(lockId);
    try {
      unlinkQuietly(entry.metaPath);
    } finally {
      entry.handle.release();
    }
    return true;
  }

  const locksDir = getLocksDir();
  if (!fs.existsSync(locksDir)) {
    return false;
  }

  for (const file of fs.readdirSync(locksDir)) {
    if (!file.startsWith(BUFFER_LOCK_PREFIX) || !file.endsWith('.lock.meta.json')) continue;
    const metaPath = path.join(locksDir, file);
    const meta = readLockMeta(metaPath);
    if (!meta || meta.lockId !== lockId) continue;

    const lockPath = metaPath.slice(0, -'.meta.json'.length);
    try { unlinkQuietly(metaPath); } catch {}
    try { unlinkQuietly(lockPath); } catch {}
    return true;
  }

  return false;
}

/**
 * Wait for a buffer lock to become available using async backoff (never blocks the event loop).
 */
export async function waitForBufferLock(
  username: string,
  mode: BufferLockMode,
  operation: string,
  windowId?: string,
  maxWait: number = MAX_LOCK_WAIT
): Promise<BufferLock | null> {
  const deadline = Date.now() + Math.max(0, maxWait);
  let delayMs = INITIAL_BACKOFF_MS;

  while (true) {
    const lock = acquireBufferLock(username, mode, operation, windowId);
    if (lock) {
      return lock;
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      break;
    }

    await new Promise(resolve => setTimeout(resolve, Math.min(delayMs, remaining)));
    delayMs = Math.min(delayMs * 2, MAX_BACKOFF_MS);
  }

  console.warn(`[buffer-locks] Timeout waiting for lock on ${username}:${mode}`);
  return null;
}

/**
 * Execute an operation with a buffer lock (auto-acquire and guaranteed safe release).
 */
export async function withBufferLock<T>(
  username: string,
  mode: BufferLockMode,
  operation: string,
  fn: () => Promise<T> | T,
  windowId?: string
): Promise<T | null> {
  const lock = await waitForBufferLock(username, mode, operation, windowId);
  if (!lock) {
    console.error(`[buffer-locks] Failed to acquire lock for ${username}:${mode}`);
    return null;
  }

  try {
    return await fn();
  } finally {
    try {
      releaseBufferLock(lock.lockId);
    } catch (releaseError) {
      console.error(`[buffer-locks] Failed to release lock ${lock.lockId} for ${username}:${mode}:`, releaseError);
    }
  }
}

/**
 * Force release all locks for a user (emergency cleanup).
 */
export function forceReleaseUserLocks(username: string): number {
  let count = 0;
  const releasedPaths = new Set<string>();

  for (const [lockId, entry] of [...activeLocks.entries()]) {
    if (entry.lock.username !== username) continue;
    activeLocks.delete(lockId);
    releasedPaths.add(entry.handle.path);
    try { unlinkQuietly(entry.metaPath); } catch {}
    try { entry.handle.release(); } catch {}
    count++;
  }

  const locksDir = getLocksDir();
  if (fs.existsSync(locksDir)) {
    for (const file of fs.readdirSync(locksDir)) {
      if (!file.startsWith(BUFFER_LOCK_PREFIX) || !file.endsWith('.lock.meta.json')) continue;
      const metaPath = path.join(locksDir, file);
      const lockPath = metaPath.slice(0, -'.meta.json'.length);
      if (releasedPaths.has(lockPath)) continue;
      const meta = readLockMeta(metaPath);
      if (!meta || meta.username !== username) continue;
      try { unlinkQuietly(metaPath); } catch {}
      try { unlinkQuietly(lockPath); } catch {}
      count++;
    }
  }

  if (count > 0) {
    audit({
      level: 'warn',
      category: 'system',
      event: 'buffer_locks_force_released',
      details: { username, count },
      actor: 'system',
    });
  }

  return count;
}

/**
 * List all active buffer locks (for debugging and testing).
 */
export function listActiveLocks(): BufferLock[] {
  const locksDir = getLocksDir();
  if (!fs.existsSync(locksDir)) {
    return [];
  }

  const nowMs = Date.now();
  const locks: BufferLock[] = [];
  const entries = fs.readdirSync(locksDir);
  const liveLockPaths = new Set<string>();

  for (const file of entries) {
    if (!file.startsWith(BUFFER_LOCK_PREFIX) || !file.endsWith('.lock')) continue;
    const lockName = file.slice(0, -'.lock'.length);
    const lockPath = path.join(locksDir, file);
    const metaPath = metaPathForLock(lockPath);

    if (!isLocked(lockName)) {
      try { unlinkQuietly(metaPath); } catch {}
      continue;
    }

    liveLockPaths.add(lockPath);
    let meta = readLockMeta(metaPath);
    if (!meta) {
      for (const active of activeLocks.values()) {
        if (active.handle.path === lockPath) {
          meta = active.lock;
          break;
        }
      }
    }
    if (meta && !isLockExpired(meta, nowMs)) {
      locks.push(meta);
    }
  }

  // Clean up orphaned .meta.json files whose .lock file no longer exists
  for (const file of entries) {
    if (!file.startsWith(BUFFER_LOCK_PREFIX) || !file.endsWith('.lock.meta.json')) continue;
    const metaPath = path.join(locksDir, file);
    const lockPath = metaPath.slice(0, -'.meta.json'.length);
    if (!liveLockPaths.has(lockPath) && !fs.existsSync(lockPath)) {
      try { unlinkQuietly(metaPath); } catch {}
    }
  }

  return locks;
}

/**
 * Get lock statistics.
 */
export function getLockStats(): {
  total: number;
  byUser: Record<string, number>;
  byMode: Record<string, number>;
  oldestLock: string | null;
} {
  const locks = listActiveLocks();

  const byUser: Record<string, number> = {};
  const byMode: Record<string, number> = {};

  for (const lock of locks) {
    byUser[lock.username] = (byUser[lock.username] || 0) + 1;
    byMode[lock.mode] = (byMode[lock.mode] || 0) + 1;
  }

  const oldestLock = locks.length > 0
    ? [...locks].sort((a, b) => new Date(a.acquiredAt).getTime() - new Date(b.acquiredAt).getTime())[0].acquiredAt
    : null;

  return {
    total: locks.length,
    byUser,
    byMode,
    oldestLock,
  };
}
