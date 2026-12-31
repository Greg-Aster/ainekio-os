/**
 * Zero-Polling Owner-Only Training SSE Stream (`GET /api/training/stream`)
 *
 * Replaces multi-endpoint training polling with a single event-driven stream
 * backed by `fs.watch` and `eventBus`, with periodic `.unref()` heartbeats that
 * revalidate session and AES-256 profile lock status.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { UnifiedHandler, UnifiedRequest, UnifiedResponse } from '../types.js';
import { streamResponse } from '../types.js';
import type { AuditEntry } from '../../system/audit.js';
import { eventBus } from '../../infrastructure/event-bus/client.js';
import type { MetaHumanEvent } from '../../infrastructure/event-bus/schema.js';
import { listTrainingCandidates } from '../../training/adapters.js';
import { systemPaths } from '../../storage/path-builder.js';
import { isProfileLockedError } from '../../profiles/profile-sync.js';
import type { ProgressState } from '../../system/progress-tracker.js';
import { validateSession } from '../../auth/sessions.js';
import {
  getTrainingWatchDirs,
  listTrainingProcesses,
  listUnconfirmedTrainingCleanup,
  readTrainingHistoryForUser,
  readTrainingLogForUser,
  readTrainingOperations,
  type TrackedTrainingProcess,
  type TrainingRun,
} from '../../training/training-process.js';
import type { TrainingCandidateSummary, TrainingCleanupReceipt } from '../../training/training-schema.js';
import { requireOwnerTrainingAccess, trainingFailure } from './training-access.js';
import { sanitizeTrainingCandidateSummary } from './training-history.js';
import { readTrainingAuditLogsForUser, TRAINING_AUDIT_EVENT_PATTERN } from './training-logs.js';
import { getProfileLockReason } from '../profile-lock.js';

export const TRAINING_STREAM_HEARTBEAT_MS = 15_000;
export const TRAINING_STREAM_DEBOUNCE_MS = 250;

const DEFAULT_MAX_LINES = 1000;
const MIN_MAX_LINES = 1;
const MAX_MAX_LINES = 5000;

const DEFAULT_LOG_LIMIT = 50;
const MIN_LOG_LIMIT = 1;
const MAX_LOG_LIMIT = 200;

const STREAM_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-store',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
});

export type TrainingProcessInfo = Omit<TrackedTrainingProcess, 'workDirectory'>;
export type TrainingOperationSummary = ProgressState & { isHung: boolean; elapsedSeconds: number };
export type TrainingHistoryRun = TrainingRun;
export type TrainingAuditEntry = AuditEntry;

export interface TrainingStreamSnapshot {
  type: 'snapshot';
  timestamp: string;
  running: {
    isRunning: boolean;
    running: TrainingProcessInfo[];
    unconfirmedCleanup: TrainingCleanupReceipt[];
  };
  operations: TrainingOperationSummary[];
  history: {
    runs: TrainingHistoryRun[];
    candidates: TrainingCandidateSummary[];
  };
  consoleLogs: {
    available: boolean;
    file: string | null;
    lines: string[];
    truncated?: boolean;
  };
  logs: {
    logs: TrainingAuditEntry[];
  };
}

export interface TrainingStreamOptions {
  maxLines: number;
  logLimit: number;
  file?: string;
  heartbeatIntervalMs?: number;
  debounceMs?: number;
  watchFn?: typeof fs.watch;
}

type ListTrainingProcessesCompat = (username?: string) => TrackedTrainingProcess[];

function sse(data: Record<string, unknown>): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

function parseBoundedQueryInt(
  raw: string | undefined,
  defaultValue: number,
  min: number,
  max: number,
): number | null {
  if (raw === undefined) return defaultValue;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

function parseOptionalLogFile(raw: string | undefined): { valid: true; file?: string } | { valid: false } {
  if (raw === undefined || raw === '') return { valid: true, file: undefined };
  if (
    typeof raw !== 'string'
    || raw.length > 255
    || raw.includes('/')
    || raw.includes('\\')
    || raw.includes('..')
    || raw.includes('\0')
    || /[\r\n\x00-\x1f\x7f]/.test(raw)
  ) {
    return { valid: false };
  }
  return { valid: true, file: raw };
}

function checkStreamAccess(
  username: string,
  userId: string | undefined,
  sessionId: string | undefined,
): { status: 401 | 423; error: string } | null {
  if (sessionId) {
    const session = validateSession(sessionId);
    if (!session || (userId && session.userId !== userId) || session.role !== 'owner') {
      return { status: 401, error: 'Session expired or revoked' };
    }
  }
  const lockReason = getProfileLockReason(username);
  if (lockReason) {
    return { status: 423, error: lockReason };
  }
  return null;
}

function isRelevantTrainingBusEvent(event: MetaHumanEvent, username: string): boolean {
  const data = event.data && typeof event.data === 'object' ? event.data : undefined;
  const eventName = typeof data?.event === 'string'
    ? data.event
    : typeof event.event === 'string'
      ? event.event
      : '';
  if (!TRAINING_AUDIT_EVENT_PATTERN.test(eventName) && !eventName.toLowerCase().includes('training')) {
    return false;
  }
  const actor = typeof data?.actor === 'string' ? data.actor : undefined;
  const details = data?.details && typeof data.details === 'object'
    ? data.details as Record<string, unknown>
    : undefined;
  const detailUser = typeof details?.username === 'string' ? details.username : undefined;
  if ((actor || detailUser) && actor !== username && detailUser !== username) {
    return false;
  }
  return true;
}

export function buildTrainingSnapshot(
  username: string,
  options: { maxLines: number; logLimit: number; file?: string; signal?: AbortSignal },
): TrainingStreamSnapshot {
  const rawRunning = (listTrainingProcesses as ListTrainingProcessesCompat)(username)
    .filter(item => item.username === username);
  const runningProcesses: TrainingProcessInfo[] = rawRunning.map(
    ({ workDirectory: _workDirectory, ...safe }) => safe,
  );
  const unconfirmedCleanup = listUnconfirmedTrainingCleanup(username);
  const operations = readTrainingOperations(username);
  const runs = readTrainingHistoryForUser(username);
  const candidates = listTrainingCandidates(username).map(sanitizeTrainingCandidateSummary);

  let consoleLogs: TrainingStreamSnapshot['consoleLogs'] = {
    available: false,
    file: null,
    lines: [],
  };
  try {
    const log = readTrainingLogForUser(
      username,
      options.file,
      { maxLines: options.maxLines },
    );
    if (log) {
      const lines = log.lines.slice(-options.maxLines);
      const truncated = log.truncated || log.lines.length > options.maxLines;
      consoleLogs = {
        available: true,
        file: log.fileName,
        lines,
        truncated,
      };
    }
  } catch (error) {
    if (isProfileLockedError(error)) {
      throw error;
    }
    // Requested log file may not exist yet or belong to another profile;
    // keep consoleLogs unavailable without exposing cross-profile data.
  }

  const auditLogs = readTrainingAuditLogsForUser(username, options.logLimit, options.signal);

  return {
    type: 'snapshot',
    timestamp: new Date().toISOString(),
    running: {
      isRunning: runningProcesses.length > 0,
      running: runningProcesses,
      unconfirmedCleanup,
    },
    operations,
    history: {
      runs,
      candidates,
    },
    consoleLogs,
    logs: {
      logs: auditLogs,
    },
  };
}

function resolveWatchTargets(username: string): Array<{ target: string; recursive: boolean }> {
  const targets: Array<{ target: string; recursive: boolean }> = [
    { target: path.join(systemPaths.logs, 'audit'), recursive: false },
  ];

  try {
    const dirs = getTrainingWatchDirs(username);
    targets.unshift(
      { target: dirs.logsDir, recursive: false },
      { target: dirs.runsDir, recursive: true },
      { target: dirs.adaptersDir, recursive: true },
    );
  } catch {
    targets.unshift(
      { target: path.join(systemPaths.logs, 'run'), recursive: false },
      { target: path.join(systemPaths.root, 'metahuman-runs', username), recursive: true },
    );
  }

  return targets;
}

export async function* streamTrainingUpdates(
  signal: AbortSignal | undefined,
  username: string,
  userId: string | undefined,
  sessionId: string | undefined,
  options: TrainingStreamOptions,
): AsyncGenerator<string> {
  if (signal?.aborted) return;

  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? TRAINING_STREAM_HEARTBEAT_MS;
  const debounceMs = options.debounceMs ?? TRAINING_STREAM_DEBOUNCE_MS;
  const watchFn = options.watchFn ?? fs.watch;

  const queue: string[] = [];
  let wake: (() => void) | undefined;
  let closed = false;
  let debounceTimer: NodeJS.Timeout | undefined;
  let heartbeatTimer: NodeJS.Timeout | undefined;
  const watchers = new Map<string, fs.FSWatcher>();
  let unsubscribeBus: (() => void) | undefined;

  const enqueueRaw = (frame: string) => {
    if (closed) return;
    queue.push(frame);
    wake?.();
    wake = undefined;
  };

  const clearTimers = () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = undefined;
    }
    if (heartbeatTimer) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = undefined;
    }
  };

  const close = () => {
    if (closed) return;
    closed = true;
    clearTimers();
    wake?.();
    wake = undefined;
  };

  const onAbort = () => {
    queue.length = 0;
    close();
  };

  const closeWithError = (status: 401 | 423 | 500, error: string) => {
    enqueueRaw(sse({ type: 'error', status, error }));
    close();
  };

  const attachWatchers = () => {
    if (closed) return;
    for (const { target, recursive } of resolveWatchTargets(username)) {
      if (watchers.has(target)) continue;
      try {
        if (!fs.existsSync(target)) continue;
        let watcher: fs.FSWatcher;
        try {
          watcher = watchFn(target, recursive ? { recursive: true } : {}, () => {
            scheduleSnapshot();
          });
        } catch {
          if (!recursive) throw new Error('Watch unavailable');
          watcher = watchFn(target, {}, () => {
            scheduleSnapshot();
          });
        }
        watcher.on('error', () => {
          const existing = watchers.get(target);
          watchers.delete(target);
          try {
            existing?.close();
          } catch {
            // Ignore watcher close errors during error cleanup.
          }
        });
        watchers.set(target, watcher);
      } catch {
        // Non-fatal: target directory may not exist yet or may not be watchable.
      }
    }
  };

  const sendSnapshot = () => {
    if (closed) return;
    const denial = checkStreamAccess(username, userId, sessionId);
    if (denial) {
      closeWithError(denial.status, denial.error);
      return;
    }
    attachWatchers();
    try {
      const snapshot = buildTrainingSnapshot(username, {
        maxLines: options.maxLines,
        logLimit: options.logLimit,
        file: options.file,
        signal,
      });
      enqueueRaw(sse(snapshot as unknown as Record<string, unknown>));
    } catch (error) {
      if (isProfileLockedError(error)) {
        closeWithError(423, 'Profile is locked. Please unlock with your encryption password.');
        return;
      }
      console.error('[training/stream] Snapshot error:', error);
      enqueueRaw(sse({ type: 'error', status: 500, error: 'Training status snapshot unavailable' }));
    }
  };

  const scheduleSnapshot = () => {
    if (closed || debounceTimer) return;
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      sendSnapshot();
    }, debounceMs);
    debounceTimer.unref?.();
  };

  const scheduleHeartbeat = () => {
    if (closed || heartbeatIntervalMs <= 0) return;
    heartbeatTimer = setTimeout(() => {
      heartbeatTimer = undefined;
      if (closed) return;
      const denial = checkStreamAccess(username, userId, sessionId);
      if (denial) {
        closeWithError(denial.status, denial.error);
        return;
      }
      enqueueRaw(': heartbeat\n\n');
      scheduleHeartbeat();
    }, heartbeatIntervalMs);
    heartbeatTimer.unref?.();
  };

  try {
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) return;

    const initialDenial = checkStreamAccess(username, userId, sessionId);
    if (initialDenial) {
      closeWithError(initialDenial.status, initialDenial.error);
    } else {
      try {
        unsubscribeBus = eventBus.subscribe(event => {
          if (isRelevantTrainingBusEvent(event, username)) {
            scheduleSnapshot();
          }
        });
      } catch {
        // Non-fatal if event bus subscription is unavailable.
      }

      attachWatchers();
      sendSnapshot();
      scheduleHeartbeat();
    }

    while (!closed || queue.length > 0) {
      if (queue.length === 0) {
        await new Promise<void>(resolve => {
          wake = resolve;
        });
        continue;
      }
      if (signal?.aborted) return;
      yield queue.shift()!;
    }
  } finally {
    clearTimers();
    try {
      unsubscribeBus?.();
    } catch {
      // Independent cleanup: ignore eventBus unsubscribe errors.
    }
    unsubscribeBus = undefined;
    for (const watcher of watchers.values()) {
      try {
        watcher.close();
      } catch {
        // Independent cleanup: one throwing watcher must not skip the rest.
      }
    }
    watchers.clear();
    try {
      signal?.removeEventListener('abort', onAbort);
    } catch {
      // Ignore abort listener removal errors.
    }
    close();
  }
}

export const handleTrainingStream: UnifiedHandler = async (
  req: UnifiedRequest,
): Promise<UnifiedResponse> => {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;

  const maxLines = parseBoundedQueryInt(
    req.query?.maxLines,
    DEFAULT_MAX_LINES,
    MIN_MAX_LINES,
    MAX_MAX_LINES,
  );
  if (maxLines === null) {
    return trainingFailure(`maxLines must be an integer from ${MIN_MAX_LINES} to ${MAX_MAX_LINES}`, 400);
  }

  const logLimit = parseBoundedQueryInt(
    req.query?.logLimit,
    DEFAULT_LOG_LIMIT,
    MIN_LOG_LIMIT,
    MAX_LOG_LIMIT,
  );
  if (logLimit === null) {
    return trainingFailure(`logLimit must be an integer from ${MIN_LOG_LIMIT} to ${MAX_LOG_LIMIT}`, 400);
  }

  const fileCheck = parseOptionalLogFile(req.query?.file);
  if (!fileCheck.valid) {
    return trainingFailure('Invalid file parameter', 400);
  }

  if (req.signal?.aborted) {
    return {
      ...streamResponse((async function* () {})()),
      headers: { ...STREAM_HEADERS },
    };
  }

  const username = req.user.username.trim();
  const sessionId = req.sessionId ?? req.user.sessionId;
  const response = streamResponse(
    streamTrainingUpdates(req.signal, username, req.user.userId, sessionId, {
      maxLines,
      logLimit,
      file: fileCheck.file,
    }),
  );

  return {
    ...response,
    headers: { ...STREAM_HEADERS },
  };
};
