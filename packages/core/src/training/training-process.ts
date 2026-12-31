import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { systemPaths } from '../storage/paths.js'
import { safeWriteJSON } from '../storage/safe-file.js'
import { acquireLock } from '../system/locks.js'
import { loadRunpodConfig } from './runpod-config.js'
import { terminateTrainingPod } from '../providers/runpod.js'
import type { TrainingCleanupReceipt } from './training-schema.js'
import { storageClient } from '../storage/storage-client.js'
import type { ProgressState } from '../system/progress-tracker.js'

export interface TrainingRun {
  id: string;
  startTime: string;
  endTime?: string;
  status: 'completed' | 'failed' | 'cancelled' | 'incomplete';
  pid?: number;
  runLabel?: string;
  method: 'local-lora' | 'remote-lora' | 'fine-tune';
  logFile: string;
  username?: string;
  baseModel?: string;
  duration?: string;
  error?: string;
}

interface TrainingLifecycleMarker {
  status: 'completed' | 'failed' | 'cancelled';
  endedAt: string;
  agent?: TrainingProcessName;
  runLabel?: string;
  pid?: number;
  username?: string;
  exitCode?: number | null;
  signal?: NodeJS.Signals | null;
  error?: string;
}

interface LinuxProcStat {
  state: string;
  pgrp: number;
  startTime: string;
}

const TRAINING_LOG_PATTERN = /^(full-cycle-local|full-cycle|fine-tune-cycle)-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)\.log$/;
const RUN_LABEL_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;
const LIFECYCLE_PREFIX = '[training-lifecycle] ';
const MAX_LOG_LINES = 5000;
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const HISTORY_HEAD_BYTES = 64 * 1024;
const HISTORY_TAIL_BYTES = 256 * 1024;
const CHUNK_READ_BYTES = 64 * 1024;
const PROCESS_LIFECYCLE_LOCK = 'training-process-lifecycle';

function isWithinRoot(target: string, root: string): boolean {
  return target === root || target.startsWith(root + path.sep);
}

function parseFileTimestamp(encoded: string): string {
  const match = encoded.match(/^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/);
  if (!match) throw new Error(`Invalid training log timestamp: ${encoded}`);
  return `${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`;
}

function validateLifecycleMarker(marker: unknown): TrainingLifecycleMarker {
  if (!marker || typeof marker !== 'object' || Array.isArray(marker)) {
    throw new Error('Malformed training lifecycle marker: expected an object');
  }
  const candidate = marker as Record<string, unknown>;
  if (!['completed', 'failed', 'cancelled'].includes(String(candidate.status))) {
    throw new Error(`Malformed training lifecycle marker status: ${String(candidate.status)}`);
  }
  if (typeof candidate.endedAt !== 'string' || !Number.isFinite(Date.parse(candidate.endedAt))) {
    throw new Error('Malformed training lifecycle marker: endedAt must be an ISO timestamp');
  }
  return candidate as unknown as TrainingLifecycleMarker;
}

function parseLifecycleMarker(content: string): TrainingLifecycleMarker | undefined {
  const markerLines = content
    .split('\n')
    .filter(line => line.startsWith(LIFECYCLE_PREFIX));
  if (markerLines.length === 0) return undefined;

  const raw = markerLines.at(-1)!.slice(LIFECYCLE_PREFIX.length);
  let marker: unknown;
  try {
    marker = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Malformed training lifecycle marker: ${(error as Error).message}`);
  }
  return validateLifecycleMarker(marker);
}

function lastIndexOfAny(content: string, markers: string[]): number {
  return markers.reduce((latest, marker) => Math.max(latest, content.lastIndexOf(marker)), -1);
}

function legacyOutcome(content: string): Pick<TrainingRun, 'status' | 'error'> {
  const completedAt = lastIndexOfAny(content, [
    '✅ [full-cycle] Training complete for user:',
    '[fine-tune-cycle] ===== PIPELINE COMPLETE =====',
  ]);
  const failedAt = lastIndexOfAny(content, [
    '[full-cycle] Remote training failed',
    '[full-cycle] failed:',
    '[fine-tune-cycle] ===== PIPELINE FAILED =====',
    '====== TRAINING FAILED ======',
    'TRAINING FAILED - Exit code',
    '[lora-trainer] An error occurred:',
  ]);

  if (failedAt > completedAt) {
    const errorMatch = content.match(/(?:\[full-cycle\] failed:|\[fine-tune-cycle\] Error:|\[lora-trainer\] An error occurred:)\s*(.+)/);
    return {
      status: 'failed',
      error: errorMatch?.[1]?.trim() || 'Training pipeline reported failure',
    };
  }
  if (completedAt >= 0) return { status: 'completed' };
  return {
    status: 'incomplete',
    error: 'Training process ended without an explicit terminal outcome',
  };
}

function inferUsername(content: string): string | undefined {
  return content.match(/Starting remote (?:full cycle|training) for (?:user:\s*)?([A-Za-z0-9_-]+)/)?.[1]
    || content.match(/Starting fine-tuning cycle for user:\s*([A-Za-z0-9_-]+)/)?.[1]
    || content.match(/Training complete for user:\s*([A-Za-z0-9_-]+)/)?.[1];
}

function inferBaseModel(content: string): string | undefined {
  return content.match(/(?:Training base model|Base model):\s*([^\s]+)/)?.[1];
}

function methodForAgent(agent: string): TrainingRun['method'] {
  if (agent === 'full-cycle-local') return 'local-lora';
  if (agent === 'fine-tune-cycle') return 'fine-tune';
  return 'remote-lora';
}

function calculateDuration(start: string, end: string): string | undefined {
  const difference = Date.parse(end) - Date.parse(start);
  if (!Number.isFinite(difference) || difference < 0) return undefined;

  const totalSeconds = Math.floor(difference / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m ${seconds}s`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function lifecycleSidecarPath(logsDirectory: string, logFileName: string): string {
  return path.join(logsDirectory, `${logFileName}.lifecycle.json`);
}

function readLifecycleSidecar(realLogsDir: string, logFileName: string): TrainingLifecycleMarker | undefined {
  const sidecarPath = lifecycleSidecarPath(realLogsDir, logFileName);
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(sidecarPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new Error('Training lifecycle sidecar is not a regular file');
  }
  const realSidecar = fs.realpathSync(sidecarPath);
  if (path.dirname(realSidecar) !== realLogsDir) {
    throw new Error('Training lifecycle sidecar escapes its directory');
  }
  const readFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(realSidecar, readFlags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 64 * 1024) {
      throw new Error('Training lifecycle sidecar has an invalid size');
    }
    const raw = fs.readFileSync(fd, 'utf8');
    return validateLifecycleMarker(JSON.parse(raw));
  } finally {
    fs.closeSync(fd);
  }
}

function readBoundedHeadAndTail(filePath: string, headBytes = HISTORY_HEAD_BYTES, tailBytes = HISTORY_TAIL_BYTES): {
  content: string;
  mtime: Date;
} {
  const readFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(filePath, readFlags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error('Training log is not a regular file');
    }
    const size = stat.size;
    if (size === 0) {
      return { content: '', mtime: stat.mtime };
    }
    if (size <= headBytes + tailBytes) {
      const buffer = Buffer.allocUnsafe(size);
      let offset = 0;
      while (offset < size) {
        const read = fs.readSync(fd, buffer, offset, size - offset, offset);
        if (read <= 0) break;
        offset += read;
      }
      return { content: buffer.subarray(0, offset).toString('utf8'), mtime: stat.mtime };
    }

    const headBuf = Buffer.allocUnsafe(headBytes);
    let headRead = 0;
    while (headRead < headBytes) {
      const read = fs.readSync(fd, headBuf, headRead, headBytes - headRead, headRead);
      if (read <= 0) break;
      headRead += read;
    }

    const tailStart = size - tailBytes;
    const tailBuf = Buffer.allocUnsafe(tailBytes);
    let tailRead = 0;
    while (tailRead < tailBytes) {
      const read = fs.readSync(fd, tailBuf, tailRead, tailBytes - tailRead, tailStart + tailRead);
      if (read <= 0) break;
      tailRead += read;
    }

    const headText = headBuf.subarray(0, headRead).toString('utf8');
    let tailText = tailBuf.subarray(0, tailRead).toString('utf8');
    const firstNewline = tailText.indexOf('\n');
    if (firstNewline >= 0) {
      tailText = tailText.slice(firstNewline + 1);
    }
    return { content: `${headText}\n${tailText}`, mtime: stat.mtime };
  } finally {
    fs.closeSync(fd);
  }
}

function readBoundedTailLines(
  filePath: string,
  requestedMaxLines = MAX_LOG_LINES,
  requestedMaxBytes = MAX_LOG_BYTES,
): { lines: string[]; truncated: boolean } {
  const maxLines = Math.min(Math.max(1, Math.trunc(requestedMaxLines)), MAX_LOG_LINES);
  const maxBytes = Math.min(Math.max(1, Math.trunc(requestedMaxBytes)), MAX_LOG_BYTES);
  const readFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(filePath, readFlags);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error('Training log is not a regular file');
    }
    const size = stat.size;
    if (size === 0) {
      return { lines: [], truncated: false };
    }

    const chunks: Buffer[] = [];
    let position = size;
    let totalBytesRead = 0;
    let newlineCount = 0;

    while (position > 0 && totalBytesRead < maxBytes && newlineCount <= maxLines + 1) {
      const remainingBudget = maxBytes - totalBytesRead;
      const toRead = Math.min(CHUNK_READ_BYTES, position, remainingBudget);
      if (toRead <= 0) break;
      const start = position - toRead;
      const buffer = Buffer.allocUnsafe(toRead);
      let chunkOffset = 0;
      while (chunkOffset < toRead) {
        const read = fs.readSync(fd, buffer, chunkOffset, toRead - chunkOffset, start + chunkOffset);
        if (read <= 0) break;
        chunkOffset += read;
      }
      const actual = buffer.subarray(0, chunkOffset);
      for (let i = 0; i < actual.length; i++) {
        if (actual[i] === 0x0a) newlineCount++;
      }
      chunks.push(actual);
      position = start;
      totalBytesRead += actual.length;
      if (actual.length < toRead) break;
    }

    chunks.reverse();
    let text = Buffer.concat(chunks).toString('utf8');
    let truncated = position > 0;
    if (truncated) {
      const firstNewline = text.indexOf('\n');
      if (firstNewline >= 0) {
        text = text.slice(firstNewline + 1);
      }
    }
    const nonEmptyLines = text.split('\n').filter(Boolean);
    if (nonEmptyLines.length > maxLines) {
      truncated = true;
      return { lines: nonEmptyLines.slice(-maxLines), truncated };
    }
    return { lines: nonEmptyLines, truncated };
  } finally {
    fs.closeSync(fd);
  }
}

export function parseTrainingConsoleLog(
  fileName: string,
  content: string,
  modifiedAt: Date,
  authoritativeLifecycle?: TrainingLifecycleMarker,
): TrainingRun {
  const match = fileName.match(TRAINING_LOG_PATTERN);
  if (!match) throw new Error(`Unsupported training log name: ${fileName}`);

  const startTime = parseFileTimestamp(match[2]);
  const lifecycle = authoritativeLifecycle ?? parseLifecycleMarker(content);
  const legacy = lifecycle ? undefined : legacyOutcome(content);
  const status = lifecycle?.status || legacy!.status;
  const endTime = lifecycle?.endedAt || modifiedAt.toISOString();
  const exitDescription = lifecycle?.status === 'failed' && lifecycle.exitCode !== undefined
    ? `Training process exited with code ${String(lifecycle.exitCode)}`
    : undefined;

  return {
    id: fileName.slice(0, -'.log'.length),
    startTime,
    endTime,
    status,
    pid: lifecycle?.pid,
    runLabel: lifecycle?.runLabel,
    method: methodForAgent(match[1]),
    logFile: fileName,
    username: lifecycle?.username || inferUsername(content),
    baseModel: inferBaseModel(content),
    duration: calculateDuration(startTime, endTime),
    error: lifecycle?.error || exitDescription || legacy?.error,
  };
}

function readContainedLogsDirectory(logsDirectory: string): string | null {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(logsDirectory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
    throw new Error('Training logs directory is not a regular directory');
  }
  return fs.realpathSync(logsDirectory);
}

function scanTrainingHistory(
  logsDirectory: string,
  limit: number,
  usernameFilter?: string,
): TrainingRun[] {
  const realLogsDir = readContainedLogsDirectory(logsDirectory);
  if (!realLogsDir) return [];

  const entries = fs.readdirSync(realLogsDir, { withFileTypes: true })
    .filter(entry => !entry.isSymbolicLink() && entry.isFile() && TRAINING_LOG_PATTERN.test(entry.name))
    .map(entry => {
      const match = entry.name.match(TRAINING_LOG_PATTERN)!;
      return { name: entry.name, startMs: Date.parse(parseFileTimestamp(match[2])) };
    })
    .sort((left, right) => right.startMs - left.startMs);

  const runs: TrainingRun[] = [];
  for (const entry of entries) {
    if (runs.length >= limit) break;
    const filePath = path.join(realLogsDir, entry.name);
    try {
      const lstat = fs.lstatSync(filePath);
      if (lstat.isSymbolicLink() || !lstat.isFile()) continue;
      const realFile = fs.realpathSync(filePath);
      if (path.dirname(realFile) !== realLogsDir) continue;
      const sidecar = readLifecycleSidecar(realLogsDir, entry.name);
      if (usernameFilter && sidecar?.username && sidecar.username !== usernameFilter) {
        continue;
      }
      const { content, mtime } = readBoundedHeadAndTail(realFile);
      const run = parseTrainingConsoleLog(entry.name, content, mtime, sidecar);
      if (usernameFilter && run.username !== usernameFilter) continue;
      runs.push(run);
    } catch (error) {
      // Isolate malformed log files so one corrupt run cannot crash history for all users.
      console.warn(`[training-process] Skipping malformed training log ${entry.name}:`, (error as Error).message);
    }
  }
  return runs;
}

export function trainingLogDirectory(): string {
  return path.join(systemPaths.logs, 'run');
}

export function getTrainingWatchDirs(username: string): {
  logsDir: string;
  runsDir: string;
  adaptersDir: string;
} {
  const trimmed = typeof username === 'string' ? username.trim() : '';
  if (!trimmed) {
    throw new Error('Username is required to resolve training watch directories');
  }
  const adaptersResolved = storageClient.resolvePath({
    username: trimmed,
    category: 'output',
    subcategory: 'adapters',
  });
  if (!adaptersResolved.success || !adaptersResolved.path) {
    throw new Error(adaptersResolved.error || 'Cannot resolve training adapters directory');
  }
  return {
    logsDir: trainingLogDirectory(),
    runsDir: path.join(systemPaths.root, 'metahuman-runs', trimmed),
    adaptersDir: adaptersResolved.path,
  };
}

export function readTrainingHistory(
  logsDirectory = trainingLogDirectory(),
  limit = 50,
): TrainingRun[] {
  const effectiveLimit = Number.isFinite(limit) && limit >= 0 ? Math.trunc(limit) : 50;
  return scanTrainingHistory(logsDirectory, effectiveLimit);
}

export function readTrainingHistoryForUser(
  username: string,
  logsDirectory = trainingLogDirectory(),
): TrainingRun[] {
  const trimmed = typeof username === 'string' ? username.trim() : '';
  if (!trimmed) return [];
  return scanTrainingHistory(logsDirectory, 50, trimmed);
}

/** Resolve console access by the persisted run identity, never by global recency. */
export function readTrainingLogForUser(
  username: string,
  fileName?: string,
  options?: { maxLines?: number; maxBytes?: number },
): { fileName: string; lines: string[]; truncated: boolean } | null {
  const running = listTrainingProcesses().filter(item => item.username === username);
  const history = readTrainingHistoryForUser(username);
  const selected = fileName ?? running[0]?.logFile ?? history[0]?.logFile;
  if (!selected) return null;
  if (!TRAINING_LOG_PATTERN.test(selected) || (!running.some(item => item.logFile === selected)
      && !history.some(item => item.logFile === selected))) {
    throw new Error('Training log is not owned by this profile');
  }
  const directory = readContainedLogsDirectory(trainingLogDirectory());
  if (!directory) throw new Error('Training log directory not found');
  const candidatePath = path.join(directory, selected);
  const lstat = fs.lstatSync(candidatePath);
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new Error('Training log escapes its directory');
  }
  const file = fs.realpathSync(candidatePath);
  if (path.dirname(file) !== directory) throw new Error('Training log escapes its directory');
  const { lines, truncated } = readBoundedTailLines(
    file,
    options?.maxLines ?? MAX_LOG_LINES,
    options?.maxBytes ?? MAX_LOG_BYTES,
  );
  return { fileName: selected, lines, truncated };
}

function clampProgress(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function readContainedJsonIfExists(filePath: string, realRoot: string, label: string): any {
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new Error(`${label} escapes its directory`);
  }
  const realFile = fs.realpathSync(filePath);
  if (!isWithinRoot(realFile, realRoot) || realFile === realRoot) {
    throw new Error(`${label} escapes its directory`);
  }
  return JSON.parse(fs.readFileSync(realFile, 'utf8'));
}

/** Monitor projects the same run and terminal receipts shown in History. */
export function readTrainingOperations(username: string): Array<ProgressState & { isHung: boolean; elapsedSeconds: number }> {
  const storage = storageClient.status(username);
  if (!storage.available) {
    throw new Error(storage.error || 'Training profile storage is unavailable');
  }
  const profileRootInfo = storageClient.resolveProfileRoot(username);
  if (!profileRootInfo.success || !profileRootInfo.profileRoot || profileRootInfo.usingFallback) {
    throw new Error(profileRootInfo.error || 'Training profile storage is unavailable');
  }
  const realProfileRoot = fs.existsSync(profileRootInfo.profileRoot)
    ? fs.realpathSync(profileRootInfo.profileRoot)
    : null;
  const runsRootPath = path.join(systemPaths.root, 'metahuman-runs');
  const realRunsRoot = fs.existsSync(runsRootPath) && !fs.lstatSync(runsRootPath).isSymbolicLink()
    ? fs.realpathSync(runsRootPath)
    : null;

  const running = listTrainingProcesses().filter(item => item.username === username);
  const history = readTrainingHistoryForUser(username);
  const labels = [...new Set([...running.map(item => item.runLabel), ...history.map(item => item.runLabel)])]
    .filter((label): label is string => typeof label === 'string' && RUN_LABEL_PATTERN.test(label)).sort().reverse().slice(0, 20);
  return labels.map(runLabel => {
    const live = running.find(item => item.runLabel === runLabel);
    const terminal = history.find(item => item.runLabel === runLabel);
    const adapterRunFile = path.join(profileRootInfo.profileRoot!, 'out', 'adapters', runLabel.slice(0, 10), runLabel, 'run.json');
    const run = realProfileRoot
      ? readContainedJsonIfExists(adapterRunFile, realProfileRoot, 'Training operation run metadata')
      : undefined;
    if (run && (run.username !== username || run.runLabel !== runLabel)) throw new Error('Training operation profile identity is invalid');
    const operation = 'lora-training-' + runLabel;
    const progressFile = path.join(runsRootPath, username, runLabel.slice(0, 10), runLabel, operation + '.json');
    const detail: ProgressState | undefined = realRunsRoot
      ? readContainedJsonIfExists(progressFile, realRunsRoot, 'Training operation progress')
      : undefined;
    if (detail && detail.operation !== operation) throw new Error('Training progress identity is invalid');
    const completed = terminal?.status === 'completed' && !live;
    const status = live ? 'running' as const : completed ? 'completed' as const : 'failed' as const;
    const startTime = run?.startedAt ?? terminal?.startTime ?? parseFileTimestamp(runLabel);
    const endTime = live ? undefined : terminal?.endTime;
    const currentStage = live?.cancelRequestedAt ? 'cancelling' : run?.status ?? (live ? 'starting' : terminal?.status ?? 'incomplete');
    const parsedStart = Date.parse(startTime);
    const parsedEnd = endTime ? Date.parse(endTime) : Date.now();
    const elapsedSeconds = Number.isFinite(parsedStart) && Number.isFinite(parsedEnd)
      ? Math.max(0, Math.floor((parsedEnd - parsedStart) / 1000))
      : 0;
    const lastHeartbeatMs = detail?.lastHeartbeat ? Date.parse(detail.lastHeartbeat) : Number.NaN;
    return {
      operation, overallStatus: status, overallProgress: completed ? 100 : clampProgress(detail?.overallProgress),
      currentStage, stages: detail?.stages ?? [{ name: currentStage, status: live ? 'in_progress' : completed ? 'completed' : 'failed' }],
      startTime, lastHeartbeat: detail?.lastHeartbeat ?? startTime, endTime,
      error: terminal?.error ?? run?.error,
      metadata: { ...detail?.metadata, model: run?.baseModel, samples: run?.trainingSamples, runLabel, username, cancelling: Boolean(live?.cancelRequestedAt) },
      isHung: Boolean(live && detail && Number.isFinite(lastHeartbeatMs) && Date.now() - lastHeartbeatMs > 120_000),
      elapsedSeconds,
    };
  });
}

function cleanupReceipts(username?: string): Array<TrainingCleanupReceipt & { username: string; file: string; expectedRealPath: string }> {
  const root = path.join(systemPaths.root, 'metahuman-runs');
  let rootLstat: fs.Stats;
  try {
    rootLstat = fs.lstatSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    throw new Error('Training runs root is not a regular directory');
  }
  const realRoot = fs.realpathSync(root);
  const receipts: Array<TrainingCleanupReceipt & { username: string; file: string; expectedRealPath: string }> = [];
  for (const user of fs.readdirSync(realRoot, { withFileTypes: true })) {
    if (user.isSymbolicLink() || !user.isDirectory() || (username && user.name !== username)) continue;
    const userRoot = path.join(realRoot, user.name);
    for (const date of fs.readdirSync(userRoot, { withFileTypes: true })) {
      if (date.isSymbolicLink() || !date.isDirectory() || !/^\d{4}-\d{2}-\d{2}$/.test(date.name)) continue;
      for (const run of fs.readdirSync(path.join(userRoot, date.name), { withFileTypes: true })) {
        if (run.isSymbolicLink() || !run.isDirectory() || !RUN_LABEL_PATTERN.test(run.name) || !run.name.startsWith(date.name)) continue;
        const file = path.join(userRoot, date.name, run.name, 'run-summary.json');
        let fileLstat: fs.Stats;
        try {
          fileLstat = fs.lstatSync(file);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          throw error;
        }
        const expectedRealPath = path.join(realRoot, user.name, date.name, run.name, 'run-summary.json');
        if (fileLstat.isSymbolicLink() || !fileLstat.isFile() || fs.realpathSync(file) !== expectedRealPath) {
          throw new Error('Training cleanup receipt escapes its run');
        }
        const receipt = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (receipt.username !== user.name || receipt.runLabel !== run.name) throw new Error('Invalid training cleanup receipt identity');
        if (!receipt.creationRequestedAt || receipt.terminated === true) continue;
        if (receipt.podName !== 'metahuman-training-' + user.name + '-' + run.name) throw new Error('Invalid training pod receipt identity');
        receipts.push({
          username: user.name, file, expectedRealPath, runLabel: run.name, podId: receipt.pod_id,
          podName: receipt.podName, error: receipt.termination_error ?? receipt.error,
        });
      }
    }
  }
  return receipts;
}

export function listUnconfirmedTrainingCleanup(username?: string): TrainingCleanupReceipt[] {
  return cleanupReceipts(username).map(({ username: _username, file: _file, expectedRealPath: _expected, ...receipt }) => receipt);
}

/** Explicit recovery reuses the worker receipt and the same provider cleanup owner. */
export async function recoverTrainingCleanup(username: string, runLabel: string): Promise<{ confirmedAt: string }> {
  const storage = storageClient.status(username);
  if (!storage.available) {
    throw new Error(storage.error || 'Training profile storage is unavailable');
  }
  const lock = acquireLock('training-admission', { exitOnSignal: false });
  try {
    if (listTrainingProcesses().some(item => item.username === username && item.runLabel === runLabel)) throw new Error('The worker still owns cleanup; cancel it and wait for its terminal receipt');
    const receipt = cleanupReceipts(username).find(item => item.runLabel === runLabel);
    if (!receipt) throw new Error('No unconfirmed cleanup receipt belongs to this run');
    const provider = loadRunpodConfig(username);
    if (!provider.apiKey) throw new Error('Configure RunPod credentials to recover this run');
    const result = await terminateTrainingPod(provider.apiKey, { podId: receipt.podId, podName: receipt.podName });
    // Re-verify receipt containment after the async provider round-trip before writing.
    const lstat = fs.lstatSync(receipt.file);
    if (lstat.isSymbolicLink() || !lstat.isFile() || fs.realpathSync(receipt.file) !== receipt.expectedRealPath) {
      throw new Error('Training cleanup receipt path changed during recovery');
    }
    const saved = JSON.parse(fs.readFileSync(receipt.file, 'utf8'));
    safeWriteJSON(receipt.file, { ...saved, pod_id: result.podId, terminated: true, cleanupConfirmedAt: result.confirmedAt, termination_error: null });
    return { confirmedAt: result.confirmedAt };
  } finally { lock.release(); }
}

export const TRAINING_PROCESS_NAMES = [
  'full-cycle',
  'full-cycle-local',
  'fine-tune-cycle',
] as const

export type TrainingProcessName = (typeof TRAINING_PROCESS_NAMES)[number]

export interface TrackedTrainingProcess {
  name: TrainingProcessName
  pid: number
  procStartTime?: string
  username?: string
  runLabel?: string
  logFile?: string
  workDirectory?: string
  cancelRequestedAt?: string
}

export interface TrainingTerminalOutcome {
  status: 'completed' | 'failed' | 'cancelled'
  exitCode?: number | null
  signal?: NodeJS.Signals | null
  error?: string
}

function readLinuxProcStat(pid: number): LinuxProcStat | null {
  if (process.platform !== 'linux') return null
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8')
    const closeParen = stat.lastIndexOf(')')
    if (closeParen === -1) return null
    const fields = stat.slice(closeParen + 2).trim().split(/\s+/)
    // /proc/<pid>/stat fields after ') ': [0]=field 3 (state), [2]=field 5 (pgrp), [19]=field 22 (starttime)
    if (fields.length < 20) return null
    const pgrp = Number.parseInt(fields[2]!, 10)
    if (!Number.isSafeInteger(pgrp)) return null
    return { state: fields[0]!, pgrp, startTime: fields[19]! }
  } catch {
    return null
  }
}

function ensureRunDirectory(): string {
  const runDirectory = trainingLogDirectory()
  fs.mkdirSync(runDirectory, { recursive: true, mode: 0o700 })
  const lstat = fs.lstatSync(runDirectory)
  if (lstat.isSymbolicLink() || !lstat.isDirectory()) {
    throw new Error('Training run directory is not a regular directory')
  }
  fs.chmodSync(runDirectory, 0o700)
  return fs.realpathSync(runDirectory)
}

function readProcessRecord(name: TrainingProcessName): TrackedTrainingProcess | null {
  const file = pidPath(name)
  let lstat: fs.Stats
  try {
    lstat = fs.lstatSync(file)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) {
    throw new Error('Invalid training process receipt: ' + name)
  }
  const stored: unknown = JSON.parse(fs.readFileSync(file, 'utf8'))
  // Existing PID-only receipts remain readable in the same storage owner;
  // every new launch writes identity and lifecycle metadata atomically.
  if (typeof stored === 'number') return { name, pid: stored }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) throw new Error('Invalid training process receipt: ' + name)
  const record = stored as TrackedTrainingProcess
  if (record.name !== name || !Number.isSafeInteger(record.pid)) throw new Error('Invalid training process identity: ' + name)
  return record
}

function finalizeTrainingProcessUnlocked(
  name: TrainingProcessName,
  pid: number,
  outcome: TrainingTerminalOutcome,
): boolean {
  const record = readProcessRecord(name)
  if (!record || record.pid !== pid) return false
  let finalized = true
  try {
    if (record.logFile) {
      if (path.basename(record.logFile) !== record.logFile || !record.logFile.startsWith(name + '-') || !record.logFile.endsWith('.log')) {
        throw new Error('Invalid training lifecycle log identity')
      }
      const realRunDir = ensureRunDirectory()
      const marker: TrainingLifecycleMarker = {
        ...outcome,
        endedAt: new Date().toISOString(),
        agent: name,
        pid,
        username: record.username,
        runLabel: record.runLabel,
      }
      const sidecarPath = lifecycleSidecarPath(realRunDir, record.logFile)
      let existingSidecar: fs.Stats | null = null
      try {
        existingSidecar = fs.lstatSync(sidecarPath)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      if (existingSidecar) {
        if (existingSidecar.isSymbolicLink() || !existingSidecar.isFile()) {
          throw new Error('Training lifecycle sidecar is not a regular file')
        }
        finalized = false
        return false
      }
      const createFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0)
      let fd: number | undefined
      try {
        fd = fs.openSync(sidecarPath, createFlags, 0o600)
        fs.fchmodSync(fd, 0o600)
        fs.writeFileSync(fd, `${JSON.stringify(marker, null, 2)}\n`, 'utf8')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
          finalized = false
          return false
        }
        throw error
      } finally {
        if (fd !== undefined) fs.closeSync(fd)
      }

      // Mirror the terminal marker to the console log if the log file still exists.
      const logPath = path.join(realRunDir, record.logFile)
      try {
        const logLstat = fs.lstatSync(logPath)
        if (!logLstat.isSymbolicLink() && logLstat.isFile() && path.dirname(fs.realpathSync(logPath)) === realRunDir) {
          fs.appendFileSync(logPath, `\n${LIFECYCLE_PREFIX}${JSON.stringify(marker)}\n`)
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
    }
    return finalized
  } finally {
    releaseTrainingProcess(name, pid)
  }
}

/** The worker records completion even when the web/CLI launcher has exited. */
export function finalizeTrainingProcess(name: TrainingProcessName, pid: number, outcome: TrainingTerminalOutcome): boolean {
  const lock = acquireLock(PROCESS_LIFECYCLE_LOCK, { exitOnSignal: false })
  try {
    return finalizeTrainingProcessUnlocked(name, pid, outcome)
  } finally {
    lock.release()
  }
}

function pidPath(name: TrainingProcessName): string {
  return path.join(trainingLogDirectory(), `${name}.pid`)
}

function removePidFile(name: TrainingProcessName): void {
  fs.rmSync(pidPath(name), { force: true })
}

function isExpectedTrainingProcess(
  name: TrainingProcessName,
  pid: number,
  expectedStartTime?: string,
): boolean {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false

  try {
    process.kill(pid, 0)
  } catch {
    return false
  }

  // A stale PID file can outlive its process and the PID can later be reused.
  // Require /proc identity verification rather than blindly signalling a recycled PID.
  if (process.platform !== 'linux') return false
  const stat = readLinuxProcStat(pid)
  if (!stat) return false
  if (stat.state === 'Z' || stat.state === 'X' || stat.state === 'x') return false
  if (stat.pgrp !== pid) return false
  if (expectedStartTime !== undefined && stat.startTime !== expectedStartTime) return false

  const commandPath = `/proc/${pid}/cmdline`
  try {
    const args = fs.readFileSync(commandPath, 'utf8').split('\0').filter(Boolean)
    return args.some(arg => path.basename(arg) === `${name}.ts`)
  } catch {
    return false
  }
}

export function listTrainingProcesses(): TrackedTrainingProcess[] {
  const running: TrackedTrainingProcess[] = []

  for (const name of TRAINING_PROCESS_NAMES) {
    const record = readProcessRecord(name)
    if (!record) continue

    const pid = record.pid
    if (!isExpectedTrainingProcess(name, pid, record.procStartTime)) {
      let lock
      try {
        lock = acquireLock(PROCESS_LIFECYCLE_LOCK, { exitOnSignal: false })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue
        throw error
      }
      try {
        const current = readProcessRecord(name)
        if (current && current.pid === pid && !isExpectedTrainingProcess(name, current.pid, current.procStartTime)) {
          finalizeTrainingProcessUnlocked(name, pid, { status: 'failed', error: 'Training process ended without a terminal receipt' })
        }
      } finally {
        lock.release()
      }
      continue
    }

    running.push(record)
  }

  return running
}

export function trackTrainingProcess(name: TrainingProcessName, pid: number, details: Omit<TrackedTrainingProcess, 'name' | 'pid'> = {}): void {
  if (!Number.isInteger(pid) || pid <= 1) {
    throw new Error(`Invalid training process PID: ${pid}`)
  }

  const runDirectory = ensureRunDirectory()
  const destination = path.join(runDirectory, `${name}.pid`)
  const temporary = `${destination}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`
  const procStartTime = details.procStartTime ?? readLinuxProcStat(pid)?.startTime
  const payload: TrackedTrainingProcess = {
    ...details,
    ...(procStartTime ? { procStartTime } : {}),
    name,
    pid,
  }

  try {
    fs.writeFileSync(temporary, JSON.stringify(payload) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    fs.renameSync(temporary, destination)
  } catch (error) {
    fs.rmSync(temporary, { force: true })
    throw error
  }
}

export function releaseTrainingProcess(name: TrainingProcessName, pid: number): void {
  const file = pidPath(name)
  if (!fs.existsSync(file)) return

  const trackedPid = readProcessRecord(name)?.pid
  if (trackedPid === pid) removePidFile(name)
}

export function stopTrainingProcesses(
  username?: string,
  options: { allowAll?: boolean } = {},
): TrackedTrainingProcess[] {
  const allowAll = options.allowAll === true
  const normalizedUsername = typeof username === 'string' ? username.trim() : ''
  if (!allowAll && !normalizedUsername) {
    throw new Error('Username is required to stop training processes')
  }

  const stopped: TrackedTrainingProcess[] = []

  for (const trainingProcess of listTrainingProcesses()) {
    if (!allowAll && trainingProcess.username !== normalizedUsername) continue
    const { name, pid, ...details } = trainingProcess
    // Re-verify process identity immediately prior to signalling to guard against PID reuse races.
    if (!isExpectedTrainingProcess(name, pid, trainingProcess.procStartTime)) {
      continue
    }
    trackTrainingProcess(name, pid, { ...details, cancelRequestedAt: new Date().toISOString() })
    try {
      // Training jobs are launched detached, so the PID is also their process
      // group ID. Stopping the group includes trainer and converter children.
      process.kill(-trainingProcess.pid, 'SIGTERM')
    } catch {
      try {
        process.kill(trainingProcess.pid, 'SIGTERM')
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
      }
    }

    // Keep identity until the worker/provider cleanup reaches a terminal state.
    stopped.push(trainingProcess)
  }

  return stopped
}
