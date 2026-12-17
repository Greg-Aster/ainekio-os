/**
 * Domain-owned Work Coordinator handlers for the Environment Interface.
 *
 * Registers `environment.display-feedback`, `environment.conversation`, and
 * `environment.identify` downward into the queue engine's default handler
 * registry so `packages/core/src/queue/` has zero imports into
 * `environment-interface/`.
 */

import { registerDefaultWorkHandler } from '../queue/work-handler-registry.js';
import { withTaskUserContext } from '../queue/task-user-context.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

let registered = false;

export function registerEnvironmentInterfaceWorkHandlers(): void {
  if (registered) return;
  registered = true;

  registerDefaultWorkHandler('environment.display-feedback', (task) => withTaskUserContext(task, async () => {
    const { enqueueEnvironmentAction } = await import('./store.js');
    const feedback = isRecord(task.input.feedback) ? task.input.feedback : {};
    const release = feedback.operation === 'release';
    const token = typeof feedback.token === 'string' ? feedback.token.trim() : '';
    const expression = release
      ? undefined
      : (typeof feedback.expression === 'string' && feedback.expression.trim()
          ? feedback.expression.trim()
          : feedback.stage === 'error' ? 'confused' : 'thinking');
    const command = enqueueEnvironmentAction(
      {
        type: 'faceExpression',
        expression,
        displayToken: token || undefined,
        displayIfToken: typeof feedback.ifToken === 'string' ? feedback.ifToken : undefined,
        displayRelease: release,
        displayTimeoutMs: typeof feedback.timeoutMs === 'number'
          ? feedback.timeoutMs
          : (feedback.stage === 'error' ? 5_000 : 60_000),
        displayBackground: typeof feedback.background === 'boolean'
          ? feedback.background
          : feedback.stage !== 'error',
        sessionId: typeof feedback.sessionId === 'string' && feedback.sessionId.trim()
          ? feedback.sessionId.trim()
          : undefined,
      },
      {
        allowedActions: ['faceExpression'],
        username: task.username,
        source: 'system',
        correlationId: task.correlationId ?? task.id,
      },
    );
    return { success: true, commands: [command], token, status: 'coordinated_for_adapter' };
  }));

  registerDefaultWorkHandler('environment.conversation', (task, context) => withTaskUserContext(task, async () => {
    const { runEnvironmentConversationWork } = await import('./conversation.js');
    return runEnvironmentConversationWork(
      task.input as unknown as Parameters<typeof runEnvironmentConversationWork>[0],
      task.username!,
      context.signal,
    );
  }));

  registerDefaultWorkHandler('environment.identify', (task, context) => withTaskUserContext(task, async () => {
    const { identifyActiveTaskImage } = await import('./active-task.js');
    return identifyActiveTaskImage(
      task.input as Parameters<typeof identifyActiveTaskImage>[0],
      context.signal,
    );
  }));
}
