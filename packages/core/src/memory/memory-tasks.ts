import fs from 'node:fs';
import path from 'node:path';
import { generateId, timestamp } from '../storage/paths.js';
import { storageClient } from '../storage/storage-client.js';
import { auditDataChange } from '../system/audit.js';
import { getUserContext } from '../storage/context.js';
import {
  decrypt,
  encrypt,
  getCachedKey,
  isProfileEncrypted,
  isProfileUnlocked,
  ENCRYPTED_EXTENSION,
  type EncryptedData,
} from '../security/encryption.js';
import { safeWriteJSON } from '../storage/safe-file.js';
import { assertProfileMemoryAvailable } from '../system/locks.js';
import type { Task } from './memory-types.js';
import { LOG_PREFIX } from './memory-capture-helpers.js';
import {
  assertNoEscapingSymlink,
  assertSafeRecordId,
  isPathWithin,
} from './memory-episodic-scan.js';

export function resolveTasksStorage(options: { write: boolean }): {
  username?: string;
  tasksRoot: string;
  profileRoot: string;
} {
  const ctx = getUserContext();
  const username = ctx?.username && ctx.username !== 'anonymous' ? ctx.username : undefined;

  if (options.write && username) {
    assertProfileMemoryAvailable(username);
  }

  const resolved = storageClient.resolvePath({
    username,
    category: 'memory',
    subcategory: 'tasks',
  });
  if (!resolved.success || !resolved.path || !resolved.profileRoot) {
    throw new Error(resolved.error || 'Cannot resolve tasks path');
  }
  if (options.write && resolved.usingFallback) {
    throw new Error(
      `Write blocked: profile is in read-only fallback mode (${resolved.error || 'primary storage unavailable'})`
    );
  }
  if (username) {
    const status = storageClient.status(username);
    if (!status.available && !resolved.usingFallback) {
      throw new Error(status.error || 'Profile is locked. Please unlock with your encryption password.');
    }
  }
  if (isProfileEncrypted(resolved.profileRoot) && !isProfileUnlocked(resolved.profileRoot)) {
    throw new Error('Profile is locked. Please unlock with your encryption password.');
  }

  const tasksRoot = path.resolve(resolved.path);
  const profileRoot = path.resolve(resolved.profileRoot);
  assertNoEscapingSymlink(profileRoot, tasksRoot, 'Tasks storage path');

  return { username, tasksRoot, profileRoot };
}

export function resolveTaskSubdirPath(
  tasksRoot: string,
  subdir: 'active' | 'completed' | 'deleted' | 'projects',
  filename: string,
  label: string,
): { relativePath: string; fullPath: string; encryptedPath: string } {
  if (!filename || filename.includes('\0') || filename.includes('/') || filename.includes('\\')) {
    throw new Error(`Invalid ${label} filename`);
  }
  const dir = path.resolve(tasksRoot, subdir);
  if (!isPathWithin(dir, tasksRoot)) {
    throw new Error(`Invalid ${label} directory`);
  }
  const fullPath = path.resolve(dir, filename);
  if (!isPathWithin(fullPath, dir) || fullPath === dir) {
    throw new Error(`${label} escapes tasks directory`);
  }
  const encryptedPath = `${fullPath}${ENCRYPTED_EXTENSION}`;
  assertNoEscapingSymlink(tasksRoot, fullPath, label);
  assertNoEscapingSymlink(tasksRoot, encryptedPath, label);
  return {
    relativePath: path.posix.join(subdir, filename),
    fullPath,
    encryptedPath,
  };
}

export function resolveTaskRecordPath(
  tasksRoot: string,
  subdir: 'active' | 'completed' | 'projects',
  recordId: string,
  label: string,
): { relativePath: string; fullPath: string; encryptedPath: string } {
  assertSafeRecordId(recordId, label);
  return resolveTaskSubdirPath(tasksRoot, subdir, `${recordId}.json`, label);
}

export function readTaskJsonRecord<T>(
  username: string | undefined,
  tasksRoot: string,
  target: { relativePath: string; fullPath: string; encryptedPath: string },
  label: string,
): { found: false } | { found: true; data: T; path: string } {
  assertNoEscapingSymlink(tasksRoot, target.fullPath, label);
  assertNoEscapingSymlink(tasksRoot, target.encryptedPath, label);

  const hasEncrypted = fs.existsSync(target.encryptedPath);
  const hasPlain = fs.existsSync(target.fullPath);
  if (!hasEncrypted && !hasPlain) {
    return { found: false };
  }

  const read = storageClient.readSync({
    username,
    category: 'memory',
    subcategory: 'tasks',
    relativePath: target.relativePath,
    encoding: 'utf8',
  });
  if (!read.success || read.data === undefined) {
    throw new Error(read.error || `Failed to read ${label}`);
  }
  return {
    found: true,
    data: JSON.parse(String(read.data)) as T,
    path: read.path || target.fullPath,
  };
}

export function writeTaskJsonRecord(
  username: string | undefined,
  tasksRoot: string,
  target: { relativePath: string; fullPath: string; encryptedPath: string },
  payload: unknown,
  label: string,
): string {
  assertNoEscapingSymlink(tasksRoot, target.fullPath, label);
  assertNoEscapingSymlink(tasksRoot, target.encryptedPath, label);

  const write = storageClient.writeSync({
    username,
    category: 'memory',
    subcategory: 'tasks',
    relativePath: target.relativePath,
    data: JSON.stringify(payload, null, 2),
    encoding: 'utf8',
  });
  if (!write.success || !write.path) {
    throw new Error(write.error || `Failed to write ${label}`);
  }
  return write.path;
}

export function removeTaskJsonRecord(
  tasksRoot: string,
  target: { fullPath: string; encryptedPath: string },
  label: string,
): void {
  assertNoEscapingSymlink(tasksRoot, target.fullPath, label);
  assertNoEscapingSymlink(tasksRoot, target.encryptedPath, label);
  for (const candidate of [target.encryptedPath, target.fullPath]) {
    try {
      fs.unlinkSync(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw error;
      }
    }
  }
}

export function listLogicalJsonRecordsInTaskSubdir<T>(
  subdir: 'active' | 'completed' | 'projects',
  label: string,
): T[] {
  const { username, tasksRoot } = resolveTasksStorage({ write: false });
  const dir = path.resolve(tasksRoot, subdir);
  assertNoEscapingSymlink(tasksRoot, dir, label);
  if (!fs.existsSync(dir)) {
    return [];
  }

  const logicalNames = new Set<string>();
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.isSymbolicLink() || !entry.isFile()) {
      continue;
    }
    if (entry.name.endsWith('.json')) {
      logicalNames.add(entry.name);
    } else if (entry.name.endsWith(`.json${ENCRYPTED_EXTENSION}`)) {
      logicalNames.add(entry.name.slice(0, -ENCRYPTED_EXTENSION.length));
    }
  }

  const records: T[] = [];
  for (const logicalName of [...logicalNames].sort()) {
    const target = resolveTaskSubdirPath(tasksRoot, subdir, logicalName, label);
    try {
      const read = storageClient.readSync({
        username,
        category: 'memory',
        subcategory: 'tasks',
        relativePath: target.relativePath,
        encoding: 'utf8',
      });
      if (!read.success || read.data === undefined) {
        if (/locked/i.test(read.error || '')) {
          throw new Error(read.error);
        }
        console.warn(`${LOG_PREFIX} Failed to read ${label} file:`, target.relativePath, read.error);
        continue;
      }
      records.push(JSON.parse(String(read.data)) as T);
    } catch (error) {
      if (/locked/i.test((error as Error).message)) {
        throw error;
      }
      console.warn(`${LOG_PREFIX} Failed to read ${label} file:`, target.relativePath, error);
    }
  }
  return records;
}

function readTasksFromDirectory(subdir: 'active' | 'completed'): Task[] {
  return listLogicalJsonRecordsInTaskSubdir<Task>(subdir, 'task');
}

export function createTask(title: string, opts: Partial<Task> = {}): string {
  // Get current user context (if any)
  const ctx = getUserContext();
  if (opts.projectId !== undefined) {
    assertSafeRecordId(opts.projectId, 'projectId');
  }
  const dependencies = opts.dependencies || [];
  for (const depId of dependencies) {
    assertSafeRecordId(depId, 'dependencyId');
  }

  const { username, tasksRoot } = resolveTasksStorage({ write: true });

  const now = timestamp();
  const task: Task = {
    id: generateId('task'),
    title,
    description: opts.description || '',
    status: opts.status || 'todo',
    priority: opts.priority || 'P2',
    due: opts.due,
    tags: opts.tags || [],
    dependencies,
    ...(opts.projectId !== undefined ? { projectId: opts.projectId } : {}),
    userId: ctx?.userId, // NEW: Track owner (undefined for legacy/anonymous)
    created: now,
    updated: now,
    ...(opts.source !== undefined ? { source: opts.source } : {}),
    ...(opts.sourceId !== undefined ? { sourceId: opts.sourceId } : {}),
    ...(opts.estimatedMinutes !== undefined ? { estimatedMinutes: opts.estimatedMinutes } : {}),
    ...(opts.actualMinutes !== undefined ? { actualMinutes: opts.actualMinutes } : {}),
  };

  const target = resolveTaskRecordPath(tasksRoot, 'active', task.id, 'taskId');
  return writeTaskJsonRecord(username, tasksRoot, target, task, 'task');
}

export function updateTaskStatus(taskId: string, status: Task['status']): void {
  assertSafeRecordId(taskId, 'taskId');
  const { username, tasksRoot } = resolveTasksStorage({ write: true });

  const activeTarget = resolveTaskRecordPath(tasksRoot, 'active', taskId, 'taskId');
  const completedTarget = resolveTaskRecordPath(tasksRoot, 'completed', taskId, 'taskId');

  let loaded = readTaskJsonRecord<Task>(username, tasksRoot, activeTarget, 'task');
  let inCompleted = false;
  if (!loaded.found) {
    loaded = readTaskJsonRecord<Task>(username, tasksRoot, completedTarget, 'task');
    inCompleted = true;
  }

  if (!loaded.found) {
    throw new Error(`Task not found: ${taskId}`);
  }

  const task = loaded.data;
  task.status = status;
  task.updated = timestamp();

  if (status === 'done' || status === 'cancelled') {
    task.completed = timestamp();
    writeTaskJsonRecord(username, tasksRoot, completedTarget, task, 'task');
    if (!inCompleted || fs.existsSync(activeTarget.fullPath) || fs.existsSync(activeTarget.encryptedPath)) {
      removeTaskJsonRecord(tasksRoot, activeTarget, 'task');
    }
  } else {
    delete task.completed;
    writeTaskJsonRecord(username, tasksRoot, activeTarget, task, 'task');
    if (inCompleted) {
      removeTaskJsonRecord(tasksRoot, completedTarget, 'task');
    }
  }
}

/**
 * Update task fields (title, description, priority, tags, due, etc.)
 * For status changes, use updateTaskStatus instead.
 */
export function updateTask(taskId: string, updates: Partial<Omit<Task, 'id' | 'created'>>): void {
  assertSafeRecordId(taskId, 'taskId');
  if (updates.projectId !== undefined) {
    assertSafeRecordId(updates.projectId, 'projectId');
  }
  if (updates.dependencies !== undefined) {
    for (const depId of updates.dependencies) {
      assertSafeRecordId(depId, 'dependencyId');
    }
  }

  const { username, tasksRoot } = resolveTasksStorage({ write: true });

  const activeTarget = resolveTaskRecordPath(tasksRoot, 'active', taskId, 'taskId');
  const completedTarget = resolveTaskRecordPath(tasksRoot, 'completed', taskId, 'taskId');

  let sourceTarget = activeTarget;
  let loaded = readTaskJsonRecord<Task>(username, tasksRoot, activeTarget, 'task');
  if (!loaded.found) {
    sourceTarget = completedTarget;
    loaded = readTaskJsonRecord<Task>(username, tasksRoot, completedTarget, 'task');
  }

  if (!loaded.found) {
    throw new Error(`Task not found: ${taskId}`);
  }

  const task = loaded.data;

  // Apply updates (excluding protected fields)
  const { status, id: _ignoredId, created: _ignoredCreated, ...safeUpdates } = updates as Partial<Task>;
  Object.assign(task, safeUpdates);
  task.updated = timestamp();

  writeTaskJsonRecord(username, tasksRoot, sourceTarget, task, 'task');

  // If status is being changed, delegate to updateTaskStatus
  if (status && status !== task.status) {
    updateTaskStatus(taskId, status);
  }
}

export function deleteTask(taskId: string): string {
  assertSafeRecordId(taskId, 'taskId');
  const { username, tasksRoot } = resolveTasksStorage({ write: true });

  const activeTarget = resolveTaskRecordPath(tasksRoot, 'active', taskId, 'taskId');
  const completedTarget = resolveTaskRecordPath(tasksRoot, 'completed', taskId, 'taskId');

  let sourceTarget = activeTarget;
  let loaded = readTaskJsonRecord<Task>(username, tasksRoot, activeTarget, 'task');
  if (!loaded.found) {
    sourceTarget = completedTarget;
    loaded = readTaskJsonRecord<Task>(username, tasksRoot, completedTarget, 'task');
  }

  if (!loaded.found) {
    throw new Error(`Task not found: ${taskId}`);
  }

  const task = loaded.data;
  const deletedAt = timestamp();
  const safeStamp = deletedAt.replace(/[:.]/g, '-');
  const archiveTarget = resolveTaskSubdirPath(tasksRoot, 'deleted', `${taskId}-${safeStamp}.json`, 'taskId');
  const archivedPayload = {
    ...task,
    deleted: true,
    deletedAt,
  };

  const archivePath = writeTaskJsonRecord(username, tasksRoot, archiveTarget, archivedPayload, 'task');
  removeTaskJsonRecord(tasksRoot, sourceTarget, 'task');

  auditDataChange({
    type: 'delete',
    resource: 'task',
    path: archivePath,
    actor: username || 'operator',
    details: { id: taskId, deletedAt },
  });

  return archivePath;
}

export function listActiveTasks(): Task[] {
  const tasks = readTasksFromDirectory('active');
  tasks.sort((a, b) => {
    const priorityOrder = { P0: 0, P1: 1, P2: 2, P3: 3 };
    const aPri = priorityOrder[a.priority as keyof typeof priorityOrder] ?? 999;
    const bPri = priorityOrder[b.priority as keyof typeof priorityOrder] ?? 999;
    return aPri - bPri;
  });
  return tasks;
}

export function listCompletedTasks(): Task[] {
  const tasks = readTasksFromDirectory('completed');
  tasks.sort((a, b) => {
    const aUpdated = new Date(a.updated || a.completed || 0).getTime();
    const bUpdated = new Date(b.updated || b.completed || 0).getTime();
    return bUpdated - aUpdated;
  });
  return tasks;
}

// ============================================================================
// Project Management (Phase 4: Task Graph)
// ============================================================================

