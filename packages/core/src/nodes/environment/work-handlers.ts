/**
 * Domain-owned Work Coordinator handler for Big Brother tool escalations
 * (`environment.tools`).
 *
 * Registers downward into the queue engine's default handler registry so
 * `packages/core/src/queue/` has zero imports into `nodes/`.
 */

import { registerDefaultWorkHandler } from '../../queue/work-handler-registry.js';
import { withTaskUserContext } from '../../queue/task-user-context.js';

let registered = false;

export function registerEnvironmentToolsWorkHandler(): void {
  if (registered) return;
  registered = true;

  registerDefaultWorkHandler('environment.tools', (task, context) => withTaskUserContext(task, async (user) => {
    if (user.role !== 'owner') {
      throw new Error('Big Brother tool execution requires owner role');
    }
    const { runGraph, requireGraphNodeOutput } = await import('../../graph/graph-runtime.js');
    const { buildBigBrotherChildGraphContext } = await import('../utility/big-brother-tools.node.js');
    const rawParentContext = task.input.graphContext && typeof task.input.graphContext === 'object'
      ? task.input.graphContext as Record<string, any>
      : {};
    const sanitizedParent = buildBigBrotherChildGraphContext(rawParentContext);
    const explicitInReplyTo = typeof task.input.inReplyTo === 'string' && task.input.inReplyTo.trim()
      ? task.input.inReplyTo.trim()
      : sanitizedParent.inReplyTo;
    const workIdentity = task.durable?.effectId || task.id;
    const isDirectTerminal = task.input.selectedContext?.directUserRequest === true;
    const targetGraph = task.input.graph
      ?? (await (await import('../../graph/graph-streaming.js')).loadGraphForMode('big-brother-tool', user.username)).graph;
    const state = await runGraph({
      graph: targetGraph,
      signal: context.signal,
      context: {
        ...sanitizedParent.graphContext,
        ...(isDirectTerminal ? { conversationBufferMode: 'terminal' } : {}),
        serializeLocalLlmSlot: true,
        graphExecution: undefined,
        idempotencyKey: `big-brother-tools:${workIdentity}`,
        memoryTimestamp: undefined,
        pendingInstructionTurns: undefined,
        environmentConversationResponse: undefined,
        environmentConversationSpeak: undefined,
        username: user.username,
        userId: user.userId,
        userRole: user.role,
        environmentToolWork: {
          ...task.input,
          ...(explicitInReplyTo ? { inReplyTo: explicitInReplyTo } : {}),
          taskId: task.id,
          effectId: task.durable?.effectId,
        },
        userMessage: '',
        userMessageEntry: undefined,
        environmentConversationMetadata: {
          source: 'big-brother-tools',
          ...(isDirectTerminal ? { channel: 'terminal', directTerminal: true } : {}),
          taskId: task.id,
          ...(task.durable?.effectId ? { effectId: task.durable.effectId } : {}),
          ...(explicitInReplyTo ? { inReplyTo: explicitInReplyTo } : {}),
          originalRequest: task.input.request,
          requestedAt: task.input.requestedAt,
        },
      },
    });
    if (state.status === 'failed') throw state.error ?? new Error('Big Brother tool workflow failed');
    // The tool result is finite; its workflow still owns independently queued
    // speech and any later receipts after this worker releases its lane.
    const result = requireGraphNodeOutput(state, 'big_brother_tool_execution').toolWork;
    if (result.state === 'failed') throw new Error(result.error || 'Big Brother tool request failed');
    return result;
  }));
}
