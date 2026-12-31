import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getProfilePaths, systemPaths } from '../storage/path-builder.js';
import { assertProfileMemoryAvailable } from '../system/locks.js';
import { storageClient } from '../storage/storage-client.js';
import { getQueueManager } from '../queue/unified-queue-manager.js';
import { clearLocalTTSPlaybackOnInterruption } from './local-playback-state.js';
import type { TTSProvider } from './interface.js';

export const TTS_DELIVERY_LEASE_MS = 20_000;
export const TTS_DELIVERY_RETRY_DELAY_MS = 5_000;
const TTS_DELIVERY_MAX_ATTEMPTS = 3;
export const TTS_DELIVERY_MAX_AGE_MS = 10 * 60_000;
const QUEUE_LOCK_WAIT_MS = 5_000;
const QUEUE_LOCK_STALE_MS = 30_000;
const QUEUE_LOCK_CORRUPT_GRACE_MS = 2_000;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

const highWaterCounters = new Map<string, { generation: number; interruptionRevision: number }>();

function sleepSync(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function isAuthenticatedQueueUser(username: unknown): username is string {
  return typeof username === 'string'
    && username.trim().length > 0
    && username !== 'anonymous'
    && username !== 'guest';
}

function isLockPidAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code !== 'EPERM') return false;
  }
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const closeParen = stat.lastIndexOf(')');
      if (closeParen !== -1) {
        const state = stat.slice(closeParen + 2).trim().split(/\s+/)[0];
        if (state === 'Z' || state === 'X' || state === 'x') return false;
      }
    } catch {
      // Ignore /proc read races
    }
  }
  return true;
}

function tryReclaimStaleQueueLock(lockPath: string): boolean {
  let statBefore: fs.Stats;
  let content: string;
  try {
    statBefore = fs.lstatSync(lockPath);
    content = fs.readFileSync(lockPath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
    return false;
  }

  let stale = false;
  try {
    const parsed = JSON.parse(content) as { pid?: unknown; createdAt?: unknown };
    const ageMs = typeof parsed.createdAt === 'number'
      ? Date.now() - parsed.createdAt
      : Date.now() - statBefore.mtimeMs;
    stale = !isLockPidAlive(parsed.pid) || ageMs > QUEUE_LOCK_STALE_MS;
  } catch {
    stale = Date.now() - statBefore.mtimeMs > QUEUE_LOCK_CORRUPT_GRACE_MS;
  }

  if (!stale) return false;

  try {
    const statAfter = fs.lstatSync(lockPath);
    if (statAfter.dev !== statBefore.dev || statAfter.ino !== statBefore.ino) {
      return false;
    }
    fs.unlinkSync(lockPath);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

function withQueueFileLock<T>(lockPath: string, fn: () => T): T {
  const dir = path.dirname(lockPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const deadline = Date.now() + QUEUE_LOCK_WAIT_MS;
  let delayMs = 5;

  while (true) {
    let fd: number | undefined;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }), 'utf8');
      fs.closeSync(fd);
      fd = undefined;
      break;
    } catch (error) {
      if (fd !== undefined) {
        try { fs.closeSync(fd); } catch {}
      }
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
      if (tryReclaimStaleQueueLock(lockPath)) {
        continue;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`Timed out waiting for TTS delivery queue lock: ${path.basename(lockPath)}`);
      }
      sleepSync(Math.min(delayMs, remaining));
      delayMs = Math.min(delayMs * 2, 25);
    }
  }

  try {
    return fn();
  } finally {
    try { fs.unlinkSync(lockPath); } catch {}
  }
}

export interface TTSQueueItem {
  id: string;
  text: string;
  mode: 'conversation' | 'inner';
  provider?: TTSProvider;
  source?: string;
  timestamp: number;
  generation?: number;
  deliveryAttempts?: number;
  availableAt?: number;
  lease?: {
    token: string;
    consumerId: string;
    expiresAt: number;
  };
}

export interface FailedTTSQueueItem extends TTSQueueItem {
  failedAt: number;
  failureReason: 'expired' | 'retry-limit';
}

export interface TTSQueue {
  version?: 3;
  items: TTSQueueItem[];
  failed?: FailedTTSQueueItem[];
  generation?: number;
  interruptionRevision?: number;
  lastInterruption?: TTSQueueInterruption;
  lastUpdated: string;
  admissions?: Record<string, TTSQueueItem>;
}

export type TTSInterruptionReason =
  | 'user-input'
  | 'barge-in'
  | 'manual-stop'
  | 'speech-disabled';

interface TTSQueueInterruption {
  revision: number;
  generation: number;
  reason: TTSInterruptionReason;
  interruptedAt: number;
  interruptedCount: number;
  activeCount: number;
}

export interface TTSQueueInterruptionResult extends TTSQueueInterruption {
  accepted: true;
}

export interface TTSQueueState {
  generation: number;
  interruptionRevision: number;
  lastInterruption?: TTSQueueInterruption;
}

interface ClaimedTTSQueueItem extends Omit<TTSQueueItem, 'lease'> {
  leaseToken: string;
  leaseExpiresAt: number;
}

export interface TTSQueueClaimResult {
  item: ClaimedTTSQueueItem | null;
  nextCheckAt: number | null;
}

export type TTSDeliveryAction = 'complete' | 'renew' | 'retry' | 'suppress' | 'interrupt';

export interface TTSDeliveryUpdateResult {
  accepted: boolean;
  state: 'completed' | 'renewed' | 'retrying' | 'failed' | 'suppressed' | 'interrupted' | 'missing' | 'lease-mismatch';
  leaseExpiresAt?: number;
  nextCheckAt?: number;
}

interface TTSDeliveryQueueStoreOptions {
  queuePath: string;
  username?: string;
  notificationPath: string;
  now?: () => number;
  createToken?: () => string;
}

function isQueueItem(value: unknown): value is TTSQueueItem {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<TTSQueueItem>;
  return typeof item.id === 'string'
    && typeof item.text === 'string'
    && (item.mode === 'conversation' || item.mode === 'inner')
    && typeof item.timestamp === 'number';
}

function atomicWriteJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const temporaryPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporaryPath, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(temporaryPath, filePath);
  } catch (error) {
    try {
      if (fs.existsSync(temporaryPath)) fs.unlinkSync(temporaryPath);
    } catch {
      // The original write error is authoritative.
    }
    throw error;
  }
}

export class TTSDeliveryQueueStore {
  private readonly queuePath: string;
  private readonly lockPath: string;
  private readonly username?: string;
  private readonly notificationPath: string;
  private readonly now: () => number;
  private readonly createToken: () => string;

  constructor(options: TTSDeliveryQueueStoreOptions) {
    this.queuePath = path.resolve(options.queuePath);
    this.lockPath = `${this.queuePath}.lock`;
    this.username = options.username;
    this.notificationPath = options.notificationPath;
    this.now = options.now ?? Date.now;
    this.createToken = options.createToken ?? randomUUID;
  }

  enqueue(
    text: string,
    mode: 'conversation' | 'inner',
    source?: string,
    expectedGeneration?: number,
    identity?: { id: string; createdAt: number },
    provider?: TTSProvider,
  ): TTSQueueItem | null {
    if (!text?.trim()) return null;

    return withQueueFileLock(this.lockPath, () => {
      const queue = this.loadQueue();
      const now = this.now();
      if (identity && now - identity.createdAt > TTS_DELIVERY_MAX_AGE_MS) return null;
      const admitted = identity && queue.admissions?.[identity.id];
      if (admitted) {
        if (admitted.text !== text.trim() || admitted.mode !== mode || admitted.source !== source) throw new Error('TTS delivery ID conflicts with its admitted content');
        return admitted;
      }
      const generation = queue.generation ?? 0;
      if (expectedGeneration !== undefined && expectedGeneration !== generation) {
        console.log(
          `[TTS Queue] Rejected stale speech from generation ${expectedGeneration}; `
          + `current generation is ${generation}`,
        );
        return null;
      }
      if (mode === 'inner') {
        queue.items = queue.items.filter(existing => Boolean(existing.lease) || existing.mode !== 'inner');
      } else if (queue.items.length >= 10) {
        const dropIdx = queue.items.findIndex(existing => !existing.lease && existing.mode === 'inner');
        if (dropIdx !== -1) {
          queue.items.splice(dropIdx, 1);
        }
      }
      if (queue.items.length >= 10) {
        console.warn('[TTS Queue] Queue is full; rejecting new speech without dropping an existing delivery');
        return null;
      }
      const item: TTSQueueItem = {
        id: identity?.id ?? `tts-${now}-${Math.random().toString(36).slice(2, 8)}`,
        text: text.trim(),
        mode,
        ...(provider ? { provider } : {}),
        source,
        timestamp: identity?.createdAt ?? now,
        generation,
        deliveryAttempts: 0,
      };

      queue.items.push(item);
      if (identity) queue.admissions = { ...queue.admissions, [identity.id]: item };
      this.saveQueue(queue);
      this.notify();
      console.log(`[TTS Queue] Queued item ${item.id} (${mode})`);
      return item;
    });
  }

  interrupt(
    reason: TTSInterruptionReason,
    options: { advanceGeneration?: boolean } = {},
  ): TTSQueueInterruptionResult {
    return withQueueFileLock(this.lockPath, () => {
      const queue = this.loadQueue();
      const now = this.now();
      const interruptedCount = queue.items.length;
      const activeCount = queue.items.filter(item => Boolean(item.lease)).length;
      const advanceGeneration = options.advanceGeneration
        ?? (reason === 'speech-disabled' || reason === 'manual-stop' || reason === 'barge-in');
      const generation = (queue.generation ?? 0) + (advanceGeneration ? 1 : 0);
      const interruptionRevision = (queue.interruptionRevision ?? 0) + 1;
      const interruption: TTSQueueInterruption = {
        revision: interruptionRevision,
        generation,
        reason,
        interruptedAt: now,
        interruptedCount,
        activeCount,
      };

      queue.items = [];
      queue.generation = generation;
      queue.interruptionRevision = interruptionRevision;
      queue.lastInterruption = interruption;
      this.saveQueue(queue);
      this.notify();
      console.log(
        `[TTS Queue] Interrupted ${interruptedCount} item(s) for ${reason} `
        + `(generation ${generation}, revision ${interruptionRevision})`,
      );
      return { accepted: true, ...interruption };
    });
  }

  claimNext(consumerId: string): TTSQueueClaimResult {
    return withQueueFileLock(this.lockPath, () => {
      const queue = this.loadQueue();
      const now = this.now();
      let changed = this.expireUndeliverableItems(queue, now);

      const activeLease = queue.items.find((item) => item.lease && item.lease.expiresAt > now);
      if (activeLease?.lease) {
        if (changed) this.saveQueue(queue);
        return { item: null, nextCheckAt: activeLease.lease.expiresAt };
      }

      const candidate = queue.items[0];
      const nextCheckAt = candidate?.availableAt && candidate.availableAt > now
        ? candidate.availableAt
        : null;

      if (!candidate || nextCheckAt !== null) {
        if (changed) this.saveQueue(queue);
        return { item: null, nextCheckAt };
      }

      const leaseToken = this.createToken();
      const leaseExpiresAt = now + TTS_DELIVERY_LEASE_MS;
      candidate.deliveryAttempts = (candidate.deliveryAttempts ?? 0) + 1;
      delete candidate.availableAt;
      candidate.lease = {
        token: leaseToken,
        consumerId,
        expiresAt: leaseExpiresAt,
      };
      changed = true;

      if (changed) this.saveQueue(queue);
      const { lease: _lease, ...claimedItem } = candidate;
      console.log(
        `[TTS Queue] Claimed ${candidate.id} for ${consumerId} `
        + `(attempt ${candidate.deliveryAttempts}/${TTS_DELIVERY_MAX_ATTEMPTS})`,
      );
      return {
        item: {
          ...claimedItem,
          leaseToken,
          leaseExpiresAt,
        },
        nextCheckAt: leaseExpiresAt,
      };
    });
  }

  updateDelivery(
    itemId: string,
    leaseToken: string,
    action: TTSDeliveryAction,
  ): TTSDeliveryUpdateResult {
    return withQueueFileLock(this.lockPath, () => {
      const queue = this.loadQueue();
      const itemIndex = queue.items.findIndex((item) => item.id === itemId);
      if (itemIndex < 0) return { accepted: false, state: 'missing' };

      const item = queue.items[itemIndex]!;
      if (!item.lease || item.lease.token !== leaseToken) {
        return { accepted: false, state: 'lease-mismatch' };
      }

      const now = this.now();
      if (action === 'renew') {
        item.lease.expiresAt = now + TTS_DELIVERY_LEASE_MS;
        this.saveQueue(queue);
        return {
          accepted: true,
          state: 'renewed',
          leaseExpiresAt: item.lease.expiresAt,
        };
      }

      if (action === 'complete' || action === 'suppress' || action === 'interrupt') {
        queue.items.splice(itemIndex, 1);
        this.saveQueue(queue);
        this.notify();
        const state = action === 'complete'
          ? 'completed'
          : action === 'suppress'
            ? 'suppressed'
            : 'interrupted';
        console.log(`[TTS Queue] ${state} ${itemId}`);
        return {
          accepted: true,
          state,
        };
      }

      delete item.lease;
      if ((item.deliveryAttempts ?? 0) >= TTS_DELIVERY_MAX_ATTEMPTS) {
        this.failItem(queue, itemIndex, now, 'retry-limit');
        this.saveQueue(queue);
        this.notify();
        return { accepted: true, state: 'failed', nextCheckAt: now };
      }

      item.availableAt = now + TTS_DELIVERY_RETRY_DELAY_MS;
      this.saveQueue(queue);
      this.notify();
      return {
        accepted: true,
        state: 'retrying',
        nextCheckAt: item.availableAt,
      };
    });
  }

  peek(): TTSQueueItem[] {
    return this.loadQueue().items;
  }

  readQueue(): TTSQueue {
    return this.loadQueue();
  }

  readState(): TTSQueueState {
    const queue = this.loadQueue();
    return {
      generation: queue.generation ?? 0,
      interruptionRevision: queue.interruptionRevision ?? 0,
      lastInterruption: queue.lastInterruption,
    };
  }

  /** Explicit reset: forget speech text while fencing old synthesis and playback receipts. */
  resetHistory(): void {
    withQueueFileLock(this.lockPath, () => {
      // Reset must not silently recover corrupt counters and reuse an old generation.
      const raw = this.readRawQueueText();
      let previous = this.defaultQueue();
      if (raw !== null && raw.trim()) {
        const value = JSON.parse(raw) as TTSQueue;
        if ([value.generation, value.interruptionRevision].some(counter =>
          counter !== undefined && (!Number.isSafeInteger(counter) || counter < 0))) {
          throw new Error('Cannot reset invalid speech delivery counters');
        }
        previous = this.parseQueueObject(value);
      }
      const queue = this.defaultQueue();
      const recorded = highWaterCounters.get(this.queuePath);
      queue.generation = Math.max(previous.generation ?? 0, recorded?.generation ?? 0) + 1;
      queue.interruptionRevision = Math.max(previous.interruptionRevision ?? 0, recorded?.interruptionRevision ?? 0) + 1;
      queue.lastInterruption = {
        revision: queue.interruptionRevision,
        generation: queue.generation,
        reason: 'manual-stop',
        interruptedAt: this.now(),
        interruptedCount: previous.items.length,
        activeCount: previous.items.filter(item => item.lease).length,
      };
      this.saveQueue(queue);

      const dir = path.dirname(this.queuePath);
      if (fs.existsSync(dir)) {
        const baseName = path.basename(this.queuePath);
        const prefixes = [`${baseName}.`, `${baseName}.enc.`];
        for (const name of fs.readdirSync(dir)) {
          if (
            prefixes.some(prefix => name.startsWith(prefix))
            && (name.includes('.corrupted-') || name.endsWith('.tmp'))
          ) {
            try { fs.unlinkSync(path.join(dir, name)); } catch {}
          }
        }
      }
      this.notify();
    });
  }

  private defaultQueue(): TTSQueue {
    return {
      version: 3,
      items: [],
      failed: [],
      generation: 0,
      interruptionRevision: 0,
      lastUpdated: new Date(this.now()).toISOString(),
    };
  }

  private rememberHighWater(queue: TTSQueue): void {
    const existing = highWaterCounters.get(this.queuePath);
    highWaterCounters.set(this.queuePath, {
      generation: Math.max(existing?.generation ?? 0, queue.generation ?? 0),
      interruptionRevision: Math.max(existing?.interruptionRevision ?? 0, queue.interruptionRevision ?? 0),
    });
  }

  private readRawQueueText(): string | null {
    if (this.username) {
      const read = storageClient.readSync({
        username: this.username,
        category: 'state',
        relativePath: 'tts-queue.json',
        encoding: 'utf8',
      });
      if (!read.success) {
        if (read.error?.startsWith('File not found:')) {
          return null;
        }
        throw new Error(read.error || `Failed to read TTS queue for ${this.username}`);
      }
      return String(read.data ?? '');
    }

    if (!fs.existsSync(this.queuePath)) return null;
    return fs.readFileSync(this.queuePath, 'utf8');
  }

  private parseQueueObject(parsed: Partial<TTSQueue>): TTSQueue {
    const queue = this.defaultQueue();
    queue.admissions = Object.fromEntries(Object.entries(parsed.admissions ?? {}).filter(([, item]) =>
      isQueueItem(item) && this.now() - item.timestamp <= TTS_DELIVERY_MAX_AGE_MS));
    queue.items = Array.isArray(parsed.items) ? parsed.items.filter(isQueueItem) : [];
    queue.failed = Array.isArray(parsed.failed)
      ? parsed.failed.filter(isQueueItem) as FailedTTSQueueItem[]
      : [];
    queue.generation = typeof parsed.generation === 'number' && Number.isFinite(parsed.generation)
      ? Math.max(0, Math.floor(parsed.generation))
      : 0;
    queue.interruptionRevision = typeof parsed.interruptionRevision === 'number'
      && Number.isFinite(parsed.interruptionRevision)
      ? Math.max(0, Math.floor(parsed.interruptionRevision))
      : 0;
    if (
      parsed.lastInterruption
      && typeof parsed.lastInterruption === 'object'
      && typeof parsed.lastInterruption.revision === 'number'
      && typeof parsed.lastInterruption.generation === 'number'
      && typeof parsed.lastInterruption.reason === 'string'
      && typeof parsed.lastInterruption.interruptedAt === 'number'
    ) {
      queue.lastInterruption = parsed.lastInterruption as TTSQueueInterruption;
    }
    queue.lastUpdated = typeof parsed.lastUpdated === 'string'
      ? parsed.lastUpdated
      : queue.lastUpdated;
    return queue;
  }

  private loadQueue(): TTSQueue {
    // Storage/lock failures must fail closed rather than silently resetting queue state.
    const raw = this.readRawQueueText();
    if (raw === null) return this.defaultQueue();
    const trimmed = raw.trim();
    if (!trimmed) return this.defaultQueue();

    try {
      const parsed = JSON.parse(trimmed) as Partial<TTSQueue>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('TTS queue payload is not a JSON object');
      }
      const queue = this.parseQueueObject(parsed);
      this.rememberHighWater(queue);
      return queue;
    } catch (error) {
      console.error(`[TTS Queue] Failed to parse ${this.queuePath}; preserving a backup`, error);
      const sourcePath = fs.existsSync(`${this.queuePath}.enc`)
        ? `${this.queuePath}.enc`
        : this.queuePath;
      if (fs.existsSync(sourcePath)) {
        const backupPath = `${sourcePath}.corrupted-${this.now()}`;
        try {
          fs.copyFileSync(sourcePath, backupPath);
          fs.chmodSync(backupPath, 0o600);
        } catch (backupError) {
          console.error('[TTS Queue] Failed to preserve corrupt queue:', backupError);
        }
      }
      const recovered = this.defaultQueue();
      const recorded = highWaterCounters.get(this.queuePath);
      const nowFloor = Math.max(1, Math.floor(this.now()));
      recovered.interruptionRevision = Math.max((recorded?.interruptionRevision ?? 0) + 1, nowFloor);
      recovered.generation = Math.max((recorded?.generation ?? 0) + 1, nowFloor);
      this.rememberHighWater(recovered);
      return recovered;
    }
  }

  private saveQueue(queue: TTSQueue): void {
    queue.version = 3;
    queue.lastUpdated = new Date(this.now()).toISOString();
    const payload = JSON.stringify(queue, null, 2);
    if (this.username) {
      const result = storageClient.writeSync({
        username: this.username,
        category: 'state',
        relativePath: 'tts-queue.json',
        data: payload,
        encoding: 'utf8',
      });
      if (!result.success) {
        throw new Error(result.error || `Failed to persist TTS queue for ${this.username}`);
      }
      if (result.path) {
        try { fs.chmodSync(result.path, 0o600); } catch {}
      }
    } else {
      atomicWriteJson(this.queuePath, queue);
    }
    this.rememberHighWater(queue);
  }

  private expireUndeliverableItems(queue: TTSQueue, now: number): boolean {
    let changed = false;
    for (let index = queue.items.length - 1; index >= 0; index--) {
      const item = queue.items[index]!;
      if (now - item.timestamp > TTS_DELIVERY_MAX_AGE_MS) {
        this.failItem(queue, index, now, 'expired');
        changed = true;
        continue;
      }
      if (
        item.lease
        && item.lease.expiresAt <= now
        && (item.deliveryAttempts ?? 0) >= TTS_DELIVERY_MAX_ATTEMPTS
      ) {
        this.failItem(queue, index, now, 'retry-limit');
        changed = true;
      }
    }
    return changed;
  }

  private failItem(
    queue: TTSQueue,
    itemIndex: number,
    failedAt: number,
    failureReason: FailedTTSQueueItem['failureReason'],
  ): void {
    const [item] = queue.items.splice(itemIndex, 1);
    if (!item) return;
    const { lease: _lease, availableAt: _availableAt, ...failedItem } = item;
    queue.failed = [
      ...(queue.failed ?? []),
      { ...failedItem, failedAt, failureReason },
    ].slice(-10);
    console.warn(`[TTS Queue] ${item.id} moved to failed delivery state (${failureReason})`);
  }

  private notify(): void {
    try {
      fs.mkdirSync(path.dirname(this.notificationPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(this.notificationPath, new Date(this.now()).toISOString(), { mode: 0o600 });
    } catch (error) {
      console.warn('[TTS Queue] Failed to notify delivery consumer:', error);
    }
  }
}

export function getTTSQueuePath(username: string): string {
  return path.join(getProfilePaths(username).state, 'tts-queue.json');
}

export function getTTSNotificationPath(username: string): string {
  return path.join(systemPaths.run, 'tts-notifications', `${username}.notify`);
}

export function createTTSDeliveryQueueStore(username: string): TTSDeliveryQueueStore {
  if (!isAuthenticatedQueueUser(username)) {
    throw new Error('TTS delivery queue requires an authenticated user profile');
  }
  return new TTSDeliveryQueueStore({
    queuePath: getTTSQueuePath(username),
    username,
    notificationPath: getTTSNotificationPath(username),
  });
}

export function queueTTS(
  username: string,
  text: string,
  mode: 'conversation' | 'inner',
  source?: string,
  expectedGeneration?: number,
  identity?: { id: string; createdAt: number },
  provider?: TTSProvider,
): TTSQueueItem | null {
  if (!isAuthenticatedQueueUser(username)) return null;
  assertProfileMemoryAvailable(username);
  return createTTSDeliveryQueueStore(username).enqueue(text, mode, source, expectedGeneration, identity, provider);
}

export function interruptTTSQueue(
  username: string,
  reason: TTSInterruptionReason,
  options: { advanceGeneration?: boolean } = {},
): TTSQueueInterruptionResult | null {
  if (!isAuthenticatedQueueUser(username)) return null;
  const interruption = createTTSDeliveryQueueStore(username).interrupt(reason, options);
  clearLocalTTSPlaybackOnInterruption(username);
  getQueueManager().interruptSpeech(username, reason);
  return interruption;
}

export function beginTTSUserTurn(
  username: string,
  reason: Extract<TTSInterruptionReason, 'user-input' | 'barge-in'> = 'user-input',
): TTSQueueInterruptionResult | null {
  if (!isAuthenticatedQueueUser(username)) return null;
  return interruptTTSQueue(username, reason, { advanceGeneration: true });
}

export function getTTSQueueState(username: string): TTSQueueState {
  if (!isAuthenticatedQueueUser(username)) {
    return { generation: 0, interruptionRevision: 0 };
  }
  return createTTSDeliveryQueueStore(username).readState();
}

export function claimNextTTS(username: string, consumerId: string): TTSQueueClaimResult {
  if (!isAuthenticatedQueueUser(username)) {
    return { item: null, nextCheckAt: null };
  }
  return createTTSDeliveryQueueStore(username).claimNext(consumerId);
}

export function updateTTSDelivery(
  username: string,
  itemId: string,
  leaseToken: string,
  action: TTSDeliveryAction,
): TTSDeliveryUpdateResult {
  if (!isAuthenticatedQueueUser(username)) {
    return { accepted: false, state: 'missing' };
  }
  return createTTSDeliveryQueueStore(username).updateDelivery(itemId, leaseToken, action);
}

export function peekTTSQueue(username: string): TTSQueueItem[] {
  if (!isAuthenticatedQueueUser(username)) {
    return [];
  }
  return createTTSDeliveryQueueStore(username).peek();
}
