import { generateId, timestamp } from '../storage/paths.js';
import { auditDataChange } from '../system/audit.js';
import { getUserContext } from '../storage/context.js';
import type { Project, Task } from './memory-types.js';
import { LOG_PREFIX } from './memory-capture-helpers.js';
import { assertSafeRecordId } from './memory-episodic-scan.js';
import {
  listActiveTasks,
  listCompletedTasks,
  listLogicalJsonRecordsInTaskSubdir,
  readTaskJsonRecord,
  removeTaskJsonRecord,
  resolveTaskRecordPath,
  resolveTasksStorage,
  updateTask,
  writeTaskJsonRecord,
} from './memory-tasks.js';

function readProjectsFromDirectory(): Project[] {
  return listLogicalJsonRecordsInTaskSubdir<Project>('projects', 'project');
}

/**
 * Create a new project.
 */
export function createProject(title: string, opts: Partial<Project> = {}): string {
  const ctx = getUserContext();
  const { username, tasksRoot } = resolveTasksStorage({ write: true });

  const now = timestamp();
  const project: Project = {
    id: generateId('proj'),
    title,
    description: opts.description || '',
    status: opts.status || 'active',
    priority: opts.priority || 'P2',
    targetDate: opts.targetDate,
    tags: opts.tags || [],
    userId: ctx?.userId,
    progress: 0,
    source: opts.source,
    sourceId: opts.sourceId,
    created: now,
    updated: now,
  };

  const target = resolveTaskRecordPath(tasksRoot, 'projects', project.id, 'projectId');
  writeTaskJsonRecord(username, tasksRoot, target, project, 'project');

  return project.id;
}

/**
 * Get a project by ID.
 */
export function getProject(projectId: string): Project | null {
  assertSafeRecordId(projectId, 'projectId');
  const { username, tasksRoot } = resolveTasksStorage({ write: false });
  const target = resolveTaskRecordPath(tasksRoot, 'projects', projectId, 'projectId');
  const loaded = readTaskJsonRecord<Project>(username, tasksRoot, target, 'project');
  return loaded.found ? loaded.data : null;
}

/**
 * Update a project.
 */
export function updateProject(projectId: string, updates: Partial<Project>): Project | null {
  assertSafeRecordId(projectId, 'projectId');
  const { username, tasksRoot } = resolveTasksStorage({ write: true });
  const target = resolveTaskRecordPath(tasksRoot, 'projects', projectId, 'projectId');
  const loaded = readTaskJsonRecord<Project>(username, tasksRoot, target, 'project');
  if (!loaded.found) return null;

  const project = loaded.data;

  // Update allowed fields
  if (updates.title !== undefined) project.title = updates.title;
  if (updates.description !== undefined) project.description = updates.description;
  if (updates.status !== undefined) project.status = updates.status;
  if (updates.priority !== undefined) project.priority = updates.priority;
  if (updates.targetDate !== undefined) project.targetDate = updates.targetDate;
  if (updates.tags !== undefined) project.tags = updates.tags;

  project.updated = timestamp();

  if (updates.status === 'completed' || updates.status === 'archived') {
    project.completed = timestamp();
  }

  writeTaskJsonRecord(username, tasksRoot, target, project, 'project');
  return project;
}

/**
 * List all active projects.
 */
export function listProjects(includeArchived = false): Project[] {
  const projects = readProjectsFromDirectory();

  // Calculate progress for each project
  const allTasks = [...listActiveTasks(), ...listCompletedTasks()];
  for (const project of projects) {
    const projectTasks = allTasks.filter(t => t.projectId === project.id);
    if (projectTasks.length > 0) {
      const completed = projectTasks.filter(t => t.status === 'done').length;
      project.progress = Math.round((completed / projectTasks.length) * 100);
    }
  }

  const filtered = includeArchived ? projects : projects.filter(p => p.status !== 'archived');

  return filtered.sort((a, b) => {
    const priorityOrder = { P0: 0, P1: 1, P2: 2, P3: 3 };
    const aPri = priorityOrder[a.priority as keyof typeof priorityOrder] ?? 999;
    const bPri = priorityOrder[b.priority as keyof typeof priorityOrder] ?? 999;
    return aPri - bPri;
  });
}

/**
 * Get tasks for a specific project.
 */
export function getProjectTasks(projectId: string): Task[] {
  assertSafeRecordId(projectId, 'projectId');
  const allTasks = [...listActiveTasks(), ...listCompletedTasks()];
  return allTasks.filter(t => t.projectId === projectId);
}

/**
 * Delete a project (archive it).
 */
export function deleteProject(projectId: string): boolean {
  assertSafeRecordId(projectId, 'projectId');
  return updateProject(projectId, { status: 'archived' }) !== null;
}

// ============================================================================
// Task Dependencies (Phase 4: Task Graph)
// ============================================================================

/**
 * Check if a task's dependencies are all completed.
 */
export function areDependenciesMet(task: Task): boolean {
  if (!task.dependencies || task.dependencies.length === 0) return true;

  const completedTasks = listCompletedTasks();
  const completedIds = new Set(completedTasks.filter(t => t.status === 'done').map(t => t.id));

  return task.dependencies.every(depId => completedIds.has(depId));
}

/**
 * Get blocking dependencies for a task (dependencies not yet completed).
 */
export function getBlockingDependencies(task: Task): Task[] {
  if (!task.dependencies || task.dependencies.length === 0) return [];

  const allTasks = [...listActiveTasks(), ...listCompletedTasks()];
  const taskMap = new Map(allTasks.map(t => [t.id, t]));

  return task.dependencies
    .map(depId => taskMap.get(depId))
    .filter((t): t is Task => t !== undefined && t.status !== 'done');
}

/**
 * Get tasks that depend on a given task.
 */
export function getDependentTasks(taskId: string): Task[] {
  assertSafeRecordId(taskId, 'taskId');
  const allTasks = listActiveTasks();
  return allTasks.filter(t => t.dependencies?.includes(taskId));
}

/**
 * Add a dependency to a task.
 */
export function addTaskDependency(taskId: string, dependsOnId: string): boolean {
  assertSafeRecordId(taskId, 'taskId');
  assertSafeRecordId(dependsOnId, 'dependsOnId');

  const { username, tasksRoot } = resolveTasksStorage({ write: true });
  const target = resolveTaskRecordPath(tasksRoot, 'active', taskId, 'taskId');
  const loaded = readTaskJsonRecord<Task>(username, tasksRoot, target, 'task');
  if (!loaded.found) return false;

  const task = loaded.data;

  // Prevent circular dependencies
  if (wouldCreateCycle(taskId, dependsOnId)) {
    console.warn(`${LOG_PREFIX} Cannot add dependency: would create circular reference`);
    return false;
  }

  task.dependencies = task.dependencies || [];
  if (!task.dependencies.includes(dependsOnId)) {
    task.dependencies.push(dependsOnId);
    task.updated = timestamp();
    writeTaskJsonRecord(username, tasksRoot, target, task, 'task');
  }

  return true;
}

/**
 * Remove a dependency from a task.
 */
export function removeTaskDependency(taskId: string, dependsOnId: string): boolean {
  assertSafeRecordId(taskId, 'taskId');
  assertSafeRecordId(dependsOnId, 'dependsOnId');

  const { username, tasksRoot } = resolveTasksStorage({ write: true });
  const target = resolveTaskRecordPath(tasksRoot, 'active', taskId, 'taskId');
  const loaded = readTaskJsonRecord<Task>(username, tasksRoot, target, 'task');
  if (!loaded.found) return false;

  const task = loaded.data;

  if (task.dependencies) {
    task.dependencies = task.dependencies.filter(id => id !== dependsOnId);
    task.updated = timestamp();
    writeTaskJsonRecord(username, tasksRoot, target, task, 'task');
  }

  return true;
}

/**
 * Check if adding a dependency would create a cycle.
 */
function wouldCreateCycle(taskId: string, dependsOnId: string): boolean {
  if (taskId === dependsOnId) return true;

  const allTasks = listActiveTasks();
  const taskMap = new Map(allTasks.map(t => [t.id, t]));

  const visited = new Set<string>();
  const stack = [dependsOnId];

  while (stack.length > 0) {
    const currentId = stack.pop()!;
    if (currentId === taskId) return true;
    if (visited.has(currentId)) continue;

    visited.add(currentId);
    const current = taskMap.get(currentId);
    if (current?.dependencies) {
      stack.push(...current.dependencies);
    }
  }

  return false;
}

/**
 * Assign a task to a project.
 */
export function assignTaskToProject(taskId: string, projectId: string | null): boolean {
  assertSafeRecordId(taskId, 'taskId');
  if (projectId !== null) {
    assertSafeRecordId(projectId, 'projectId');
  }

  const { username, tasksRoot } = resolveTasksStorage({ write: true });

  const activeTarget = resolveTaskRecordPath(tasksRoot, 'active', taskId, 'taskId');
  const completedTarget = resolveTaskRecordPath(tasksRoot, 'completed', taskId, 'taskId');

  let target = activeTarget;
  let loaded = readTaskJsonRecord<Task>(username, tasksRoot, activeTarget, 'task');
  if (!loaded.found) {
    target = completedTarget;
    loaded = readTaskJsonRecord<Task>(username, tasksRoot, completedTarget, 'task');
  }

  if (!loaded.found) return false;

  const task = loaded.data;
  task.projectId = projectId ?? undefined;
  task.updated = timestamp();
  writeTaskJsonRecord(username, tasksRoot, target, task, 'task');
  return true;
}

/**
 * Get next actionable tasks (no blocking dependencies).
 */
export function getActionableTasks(): Task[] {
  const activeTasks = listActiveTasks();
  return activeTasks.filter(t =>
    t.status === 'todo' && areDependenciesMet(t)
  );
}

/**
 * Get blocked tasks (have incomplete dependencies).
 */
export function getBlockedTasks(): Task[] {
  const activeTasks = listActiveTasks();
  return activeTasks.filter(t =>
    t.dependencies &&
    t.dependencies.length > 0 &&
    !areDependenciesMet(t)
  );
}

