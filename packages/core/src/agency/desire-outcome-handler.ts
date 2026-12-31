import {
  reviewPendingDesireOutcomes,
  archiveDesireWork,
  type DesireArchiveResult,
  type DesireOutcomeReviewResult,
} from './desire-outcome-service.js'
import { withUserContext } from '../storage/context.js'
import { getUserByUsername } from '../auth/users.js'
import type { WorkHandlerContext } from '../queue/execution-engine.js'
import type { QueuedTask } from '../queue/types.js'
import { buildDesireAgentTaskInput } from '../queue/work-submission.js'

export async function executeDesireOutcomeReviewWork(
  task: QueuedTask,
  context: WorkHandlerContext,
): Promise<DesireOutcomeReviewResult | DesireArchiveResult> {
  const user = getUserByUsername(task.username)
  if (!user) throw new Error(`Desire outcome review user not found: ${task.username}`)
  if (user.role !== 'owner') {
    throw new Error(`Desire outcome review requires owner role (user '${user.username}' has role '${user.role}')`)
  }
  const desireId = typeof task.input.desireId === 'string' && task.input.desireId.trim()
    ? task.input.desireId.trim()
    : undefined

  if (task.input.operation === 'archive') {
    if (!desireId) throw new Error('Desire archival requires a desire ID')
    const { getQueueSystem } = await import('../queue/queue-system.js')
    return withUserContext(
      { userId: user.id, username: user.username, role: user.role },
      () => archiveDesireWork(user.username, desireId,
        typeof task.input.reason === 'string' ? task.input.reason : 'Desire strength reached zero',
        task.id, getQueueSystem()),
    )
  }

  const result = await withUserContext(
    { userId: user.id, username: user.username, role: user.role },
    () => reviewPendingDesireOutcomes({
      username: user.username,
      desireId,
      signal: context.signal,
    }),
  )
  for (const transition of result.transitions) {
    if (transition.status !== 'planning' && transition.status !== 'pending') continue
    context.enqueue(buildDesireAgentTaskInput({
      operation: 'plan',
      username: user.username,
      desireId: transition.desireId,
      source: 'autonomy',
      parentTaskId: task.id,
      correlationId: task.correlationId,
      idempotencyKey: `desire-plan:${transition.desireId}:outcome:${task.id}`,
      metadata: { producer: 'desire-outcome-transition', action: transition.action },
    }))
  }
  return result
}
