import {
  executeApprovedDesires,
  type ApprovedDesireExecutionResult,
} from './desire-execution-service.js'
import { withUserContext } from '../storage/context.js'
import { getUserByUsername } from '../auth/users.js'
import type { WorkHandlerContext } from '../queue/execution-engine.js'
import type { QueuedTask } from '../queue/types.js'

function namedSse(event: string, data: Record<string, unknown>): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

export async function executeDesireExecutionWork(
  task: QueuedTask,
  context: WorkHandlerContext,
): Promise<ApprovedDesireExecutionResult> {
  const user = getUserByUsername(task.username)
  if (!user) throw new Error(`Desire execution user not found: ${task.username}`)
  if (user.role !== 'owner') {
    throw new Error(`Desire execution requires owner role (user '${user.username}' has role '${user.role}')`)
  }
  const desireId = typeof task.input.desireId === 'string' && task.input.desireId.trim()
    ? task.input.desireId.trim()
    : undefined

  const result = await withUserContext(
    { userId: user.id, username: user.username, role: user.role },
    () => executeApprovedDesires({
      username: user.username,
      desireId,
      signal: context.signal,
      onProgress: progress => context.emit(namedSse('progress', {
        type: progress.type,
        stepNumber: progress.stepNumber,
        totalSteps: progress.totalSteps,
        action: progress.action,
        message: progress.message,
        timestamp: progress.timestamp,
        data: progress.data,
      })),
    }),
  )
  return result
}
