import { runDesireCheckin, type DesireCheckinResult } from './desire-checkin.js';
import { withUserContext } from '../storage/context.js';
import { getUserByUsername } from '../auth/users.js';
import type { WorkHandlerContext } from '../queue/execution-engine.js';
import type { QueuedTask } from '../queue/types.js';

export async function executeDesireCheckinWork(
  task: QueuedTask,
  context: WorkHandlerContext,
): Promise<DesireCheckinResult> {
  const user = getUserByUsername(task.username);
  if (!user) throw new Error(`Desire check-in user not found: ${task.username}`);
  if (user.role !== 'owner') {
    throw new Error(`Desire check-in requires owner role (user '${user.username}' has role '${user.role}')`);
  }
  return withUserContext(
    { userId: user.id, username: user.username, role: user.role },
    () => runDesireCheckin(task.input, {
      username: user.username,
      cognitiveMode: task.cognitiveMode,
      signal: context.signal,
    }),
  );
}
