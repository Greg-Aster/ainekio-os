import {
  collectSystemReviewIssues,
  getTargetUser,
  loadGraphForMode,
  runGraph,
  withUserContext,
  type GraphExecutionState,
  type SvelteFlowGraph,
} from '@metahuman/core';
import type { AgentContext, AgentInput, AgentResult } from '@metahuman/agent-runtime';

function findNodeOutputs(
  graph: SvelteFlowGraph,
  state: GraphExecutionState,
  nodeType: string,
  predicate: (node: SvelteFlowGraph['nodes'][number]) => boolean = () => true,
): Record<string, any> | undefined {
  const match = graph.nodes.find(node => node.data.nodeType === nodeType && predicate(node));
  return match ? state.nodes.get(match.id)?.outputs : undefined;
}

export async function runCycle(options: { username?: string; signal?: AbortSignal; taskBrief?: string } = {}) {
  const user = getTargetUser({ username: options.username });
  if (!user) throw new Error('System Code Review requires an authenticated profile');
  return withUserContext(user, async () => {
    options.signal?.throwIfAborted();
    const issues = collectSystemReviewIssues(user.username);
    const { graph } = await loadGraphForMode('system-code-review', user.username);
    const codeReview = { issueIds: issues.map(issue => issue.id) };
    const base = {
      username: user.username,
      userId: user.userId,
      cognitiveMode: 'agent',
      allowMemoryWrites: true,
      recordPersonaMemory: true,
      taskBrief: options.taskBrief,
      codeReview,
    };

    let state: GraphExecutionState | null = null;
    let thrownError: string | undefined;
    try {
      state = await runGraph({ graph, signal: options.signal, context: base });
    } catch (error) {
      if (options.signal?.aborted) throw error;
      thrownError = error instanceof Error ? error.message : String(error);
    }

    if (state) {
      const recorded = findNodeOutputs(
        graph,
        state,
        'help_ticket_review_result',
        node => node.data.properties?.operation === 'record',
      );
      if (recorded?.recorded) {
        return {
          success: state.status !== 'failed' && !recorded.failed,
          executionId: state.executionId,
          report: recorded.response,
          error: state.error?.message,
        };
      }
      if (state.status === 'waiting') {
        return { success: true, executionId: state.executionId, pending: true };
      }
    }

    const failure = thrownError || state?.error?.message || 'The code review workflow did not save its report';
    const terminalOutputs = state ? findNodeOutputs(graph, state, 'big_brother_tool_execution') : undefined;
    const preparedOutputs = state
      ? findNodeOutputs(
          graph,
          state,
          'help_ticket_review_result',
          node => node.data.properties?.operation !== 'record',
        )
      : undefined;
    const report = await runGraph({
      graph,
      context: {
        ...base,
        codeReview: {
          ...codeReview,
          reportOnly: true,
          ...(state?.executionId ? { reviewExecutionId: state.executionId } : {}),
          error: failure,
          ...(terminalOutputs?.toolWork ? { recoveredWork: terminalOutputs.toolWork } : {}),
          ...(preparedOutputs?.prepared ? { recoveredPrepared: preparedOutputs.prepared } : {}),
        },
      },
    });
    const reported = findNodeOutputs(
      graph,
      report,
      'help_ticket_review_result',
      node => node.data.properties?.operation === 'record',
    );
    return {
      success: false,
      executionId: state?.executionId ?? report.executionId,
      ...(state?.executionId ? { reportExecutionId: report.executionId } : {}),
      report: reported?.response,
      error: failure,
    };
  });
}

export async function run(ctx: AgentContext, input: AgentInput): Promise<AgentResult> {
  const started = Date.now();
  const result = await runCycle({
    username: ctx.username,
    signal: ctx.signal,
    taskBrief: typeof input.options?.taskBrief === 'string' ? input.options.taskBrief : undefined,
  });
  return { success: result.success, data: result, error: result.error, duration: Date.now() - started };
}
