import {
  collectSystemReviewIssues,
  getTargetUser,
  loadGraphForMode,
  runGraph,
  systemCodeReviewAuthorization,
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

const SAFE_USERNAME_PATTERN = /^[a-zA-Z0-9_-]{1,50}$/;

function parseTaskPayload(raw?: string): Record<string, unknown> {
  const trimmed = raw?.trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error('MH_TASK_PAYLOAD must contain valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('MH_TASK_PAYLOAD must contain a JSON object');
  }
  return parsed as Record<string, unknown>;
}

export function parseSystemCodeReviewArgs(
  args: string[],
  environment: NodeJS.ProcessEnv = process.env,
): { username?: string; taskBrief?: string } {
  const unsupported = args.filter(argument => argument !== '--');
  if (unsupported.length > 0) {
    throw new Error(`Unknown system-code-review option: ${unsupported[0]}`);
  }
  const username = environment.MH_TRIGGER_USERNAME?.trim() || undefined;
  if (username && !SAFE_USERNAME_PATTERN.test(username)) {
    throw new Error(`Invalid username format: ${username}`);
  }
  const payload = parseTaskPayload(environment.MH_TASK_PAYLOAD);
  const graphContext = payload.graphContext && typeof payload.graphContext === 'object' && !Array.isArray(payload.graphContext)
    ? payload.graphContext as Record<string, unknown>
    : null;
  const taskBrief = typeof graphContext?.taskBrief === 'string' && graphContext.taskBrief.trim()
    ? graphContext.taskBrief.trim()
    : undefined;
  return {
    ...(username ? { username } : {}),
    ...(taskBrief ? { taskBrief } : {}),
  };
}

export interface SystemCodeReviewCycleResult {
  success: boolean;
  executionId?: string;
  reportExecutionId?: string;
  report?: string;
  error?: string;
  pending?: boolean;
  repairVerification?: unknown;
}

export async function runCycle(options: { username?: string; signal?: AbortSignal; taskBrief?: string } = {}): Promise<SystemCodeReviewCycleResult> {
  const requestedUsername = options.username?.trim() || undefined;
  if (requestedUsername && !SAFE_USERNAME_PATTERN.test(requestedUsername)) {
    throw new Error(`Invalid username format: ${requestedUsername}`);
  }
  const user = getTargetUser(requestedUsername ? { username: requestedUsername } : undefined);
  if (!user) throw new Error('System Code Review requires an authenticated profile');
  if (user.role !== 'owner') {
    throw new Error('System Code Review requires owner role');
  }
  return withUserContext(user, async () => {
    options.signal?.throwIfAborted();
    const issues = collectSystemReviewIssues(user.username);
    const authorization = systemCodeReviewAuthorization(user.username);
    const { graph } = await loadGraphForMode('system-code-review', user.username);
    const codeReview = {
      issueIds: issues.map(issue => issue.id),
      allowSourceChanges: authorization.canRepair,
    };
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
        const terminalOutputs = findNodeOutputs(graph, state, 'big_brother_tool_execution');
        const repairVerification = terminalOutputs?.toolWork?.repairVerification;
        return {
          success: state.status !== 'failed' && !recorded.failed,
          executionId: state.executionId,
          report: recorded.response,
          error: state.error?.message,
          ...(repairVerification ? { repairVerification } : {}),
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
  try {
    const unsupportedArg = (input.args ?? []).find(argument => argument !== '--');
    if (unsupportedArg) {
      throw new Error(`Unknown system-code-review option: ${unsupportedArg}`);
    }
    const allowedOptions = new Set(['taskBrief', 'username']);
    for (const key of Object.keys(input.options ?? {})) {
      if (!allowedOptions.has(key)) {
        throw new Error(`Unknown system-code-review option: ${key}`);
      }
    }
    if (input.options?.taskBrief !== undefined && typeof input.options.taskBrief !== 'string') {
      throw new Error('System Code Review taskBrief option must be a string');
    }
    if (input.options?.username !== undefined && typeof input.options.username !== 'string') {
      throw new Error('System Code Review username option must be a string');
    }
    const optionUsername = typeof input.options?.username === 'string' ? input.options.username.trim() : undefined;
    const contextUsername = ctx.username?.trim() || undefined;
    if (contextUsername && optionUsername && optionUsername !== contextUsername) {
      throw new Error('System Code Review structured username conflicts with the triggering user');
    }
    const result = await runCycle({
      username: contextUsername ?? optionUsername,
      signal: ctx.signal,
      taskBrief: typeof input.options?.taskBrief === 'string' ? input.options.taskBrief : undefined,
    });
    return { success: result.success, data: result, error: result.error, duration: Date.now() - started };
  } catch (error) {
    return {
      success: false,
      error: error instanceof Error ? error.message : String(error),
      duration: Date.now() - started,
    };
  }
}
