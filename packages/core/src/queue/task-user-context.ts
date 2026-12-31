/**
 * Shared AsyncLocalStorage user-context helper for Work Coordinator handlers.
 *
 * Kept in its own leaf module inside `queue/` so domain work handlers
 * (`environment-interface/`, `nodes/`, etc.) can run inside the task owner's
 * ALS user context without creating circular imports back into
 * `execution-engine.ts`.
 */

import { getUserByUsername } from '../auth/users.js';
import { withUserContext } from '../storage/context.js';
import type { QueuedTask } from './types.js';

export interface TaskUserContext {
  userId: string;
  username: string;
  role: 'owner' | 'standard' | 'guest';
}

export async function withTaskUserContext<T>(
  task: QueuedTask,
  operation: (user: TaskUserContext) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const user = getUserByUsername(task.username);
  if (!user) throw new Error(`Work item user does not exist: ${task.username}`);
  const contextUser: TaskUserContext = { userId: user.id, username: user.username, role: user.role };
  return withUserContext(
    contextUser,
    () => operation(contextUser),
    signal,
  );
}
