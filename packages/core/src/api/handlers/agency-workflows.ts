/**
 * Agency workflow API handlers.
 *
 * Owns transport, pre-stream owner/lock/input validation, coordinator admission,
 * durable-result verification, and SSE progress with keepalives and mid-stream
 * session/lock revocation checks for manual Desire workflows.
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { streamResponse } from '../types.js';
import {
  loadDesire,
  type Desire,
} from '../../agency/index.js';
import {
  assertDesireExecutable,
  type ExecutableDesire,
} from '../../agency/desire-execution-service.js';
import {
  getQueueManager,
  submitDesireAgent,
  type QueueEvent,
} from '../../queue/index.js';
import {
  AGENCY_SSE_HEADERS,
  NO_STORE_HEADERS,
  agencyFailure,
  checkLiveStreamAccess,
  isValidDesireId,
  mapAgencyHandlerError,
  requireOwnerAgencyAccess,
  safeStreamErrorMessage,
  validatePlainObjectBody,
} from './agency-access.js';

export const AGENCY_WORKFLOW_HEARTBEAT_MS = 15_000;

const PLAN_STREAM_LOG_PREFIX = '[API:agency/generate-plan-stream]';
const RUN_STREAM_LOG_PREFIX = '[API:agency/run-stream]';
const OUTCOME_STREAM_LOG_PREFIX = '[API:agency/outcome-review-stream]';

class WorkflowError extends Error {
  constructor(message: string, readonly status = 500) {
    super(message);
  }
}

type WaitResult = 'event' | 'heartbeat' | 'aborted';

function namedSse(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

function dataSse(event: {
  type: 'phase' | 'log' | 'result' | 'error' | 'done';
  phase?: string;
  message?: string;
  status?: number;
  data?: unknown;
}): string {
  return `data: ${JSON.stringify(event)}\n\n`;
}

function sseResponse(stream: AsyncIterable<string>): UnifiedResponse {
  return {
    ...streamResponse(stream),
    headers: { ...AGENCY_SSE_HEADERS },
  };
}

function waitForEventOrHeartbeat(
  signal: AbortSignal | undefined,
  registerWake: (fn: (() => void) | undefined) => void,
  heartbeatMs = AGENCY_WORKFLOW_HEARTBEAT_MS,
): Promise<WaitResult> {
  if (signal?.aborted) return Promise.resolve('aborted');
  return new Promise<WaitResult>(resolve => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      registerWake(undefined);
      signal?.removeEventListener('abort', onAbort);
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    };

    const settle = (result: WaitResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };

    const onAbort = () => settle('aborted');

    registerWake(() => settle('event'));
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) {
      settle('aborted');
      return;
    }

    if (heartbeatMs > 0) {
      timer = setTimeout(() => settle('heartbeat'), heartbeatMs);
      (timer as NodeJS.Timeout)?.unref?.();
    }
  });
}

function mapWorkflowError(error: unknown, fallback: string, logPrefix: string): UnifiedResponse {
  return mapAgencyHandlerError(error, fallback, {
    logPrefix,
    classify: err => (err instanceof WorkflowError ? { status: err.status, message: err.message } : null),
  });
}

async function loadPlannableDesire(username: string, id: string): Promise<Desire> {
  const desire = await loadDesire(id, username);
  if (!desire) throw new WorkflowError('Desire not found', 404);

  const plannable = desire.status === 'planning'
    || desire.status === 'pending'
    || (desire.status === 'approved' && !desire.plan);
  if (!plannable) {
    throw new WorkflowError(
      `Cannot generate a plan for desire in '${desire.status}' status. Reset or revise it to planning first.`,
      400,
    );
  }
  return desire;
}

function rejectInlineCritique(req: UnifiedRequest): void {
  const critique = (req.body as { critique?: unknown } | undefined)?.critique;
  if (typeof critique === 'string' && critique.trim()) {
    throw new WorkflowError(
      'Submit plan feedback through the revise endpoint before generating the replacement plan.',
      400,
    );
  }
}

export async function handleGenerateDesirePlanStream(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAgencyAccess(req, {
    unauthMessage: 'Authentication required to generate plans.',
    forbiddenMessage: 'Owner role required to generate plans.',
  });
  if (denied) return denied;

  const id = req.params?.id;
  if (!isValidDesireId(id)) {
    return agencyFailure('Invalid or missing desire ID', 400);
  }

  if (req.body !== undefined) {
    const parsedBody = validatePlainObjectBody(req.body, 'Plan generation request');
    if (!parsedBody.ok) return parsedBody.response;
  }

  const username = req.user.username.trim();
  let desire: Desire;
  try {
    rejectInlineCritique(req);
    desire = await loadPlannableDesire(username, id);
  } catch (error) {
    return mapWorkflowError(error, 'Failed to prepare plan generation', PLAN_STREAM_LOG_PREFIX);
  }

  if (req.signal?.aborted) {
    return sseResponse((async function* () {})());
  }

  return sseResponse(generatePlanStream(req, desire));
}

async function* generatePlanStream(
  req: UnifiedRequest,
  preloadedDesire?: Desire,
  heartbeatMs = AGENCY_WORKFLOW_HEARTBEAT_MS,
): AsyncIterable<string> {
  const startTime = Date.now();
  const username = req.user.username.trim();
  const sessionId = req.sessionId ?? req.user.sessionId;
  const id = req.params?.id;

  try {
    if (!id) {
      yield namedSse('error', { error: 'Desire ID is required' });
      return;
    }

    const desire = preloadedDesire ?? await loadPlannableDesire(username, id);
    yield namedSse('desire_loaded', {
      desireId: id,
      title: desire.title,
      status: desire.status,
      hasPlan: Boolean(desire.plan),
    });

    const task = await submitDesireAgent({
      operation: 'plan',
      username,
      desireId: id,
      source: 'user',
      metadata: { producer: 'agency-plan-stream' },
    });
    yield namedSse('started', {
      desireId: id,
      taskId: task.id,
      message: 'Plan generation admitted to the Work Coordinator.',
    });
    yield namedSse('queued', {
      taskId: task.id,
      state: task.state,
      message: 'The Desire Planner agent owns generation, validation, review, and persistence.',
    });

    const manager = getQueueManager();
    let wake: (() => void) | undefined;
    let changed = false;
    const listener = (event: QueueEvent) => {
      if (event.taskId !== task.id) return;
      changed = true;
      wake?.();
      wake = undefined;
    };
    manager.addEventListener(listener);
    try {
      let current = manager.getTask(task.id);
      if (!current) throw new Error('Queued plan generation is not visible to the coordinator owner');
      while (!['completed', 'failed', 'cancelled', 'expired'].includes(current.state)) {
        if (req.signal?.aborted) {
          return;
        }
        const denial = checkLiveStreamAccess(username, req.user.userId, 'owner', sessionId);
        if (denial) {
          yield namedSse('error', { status: denial.status, error: denial.error });
          return;
        }
        if (!changed) {
          const outcome = await waitForEventOrHeartbeat(req.signal, fn => { wake = fn; }, heartbeatMs);
          if (outcome === 'aborted' || req.signal?.aborted) return;
          if (outcome === 'heartbeat') {
            const beatDenial = checkLiveStreamAccess(username, req.user.userId, 'owner', sessionId);
            if (beatDenial) {
              yield namedSse('error', { status: beatDenial.status, error: beatDenial.error });
              return;
            }
            yield ': keepalive\n\n';
          }
        }
        if (req.signal?.aborted) return;
        changed = false;
        current = manager.getTask(task.id);
        if (!current) throw new Error('Queued plan generation disappeared before completion');
      }
      if (current.state !== 'completed') {
        throw new Error(current.error?.message || `Plan generation ${current.state}`);
      }
    } finally {
      wake?.();
      manager.removeEventListener(listener);
    }

    const finalDenial = checkLiveStreamAccess(username, req.user.userId, 'owner', sessionId);
    if (finalDenial) {
      yield namedSse('error', { status: finalDenial.status, error: finalDenial.error });
      return;
    }

    const finalDesire = await loadDesire(id, username);
    if (!finalDesire) throw new Error('Planned desire could not be reloaded');
    const awaitingQuestions = finalDesire.status === 'questioning'
      && Boolean(finalDesire.clarifyingQuestions);
    const durablePlanResult = Boolean(finalDesire.plan)
      && ['approved', 'awaiting_approval', 'rejected'].includes(finalDesire.status);
    const feasibilityRejection = finalDesire.status === 'rejected'
      && !finalDesire.plan;
    if (!awaitingQuestions && !durablePlanResult && !feasibilityRejection) {
      throw new Error('Desire Planner completed without a durable planning outcome');
    }

    yield namedSse('complete', {
      success: true,
      taskId: task.id,
      desire: finalDesire,
      plan: finalDesire.plan,
      awaitingQuestions,
      message: awaitingQuestions
        ? `Clarifying questions are ready for "${finalDesire.title}".`
        : `Planning completed for "${finalDesire.title}".`,
      durationMs: Date.now() - startTime,
    });
  } catch (error) {
    console.error(`${PLAN_STREAM_LOG_PREFIX} Error:`, error);
    yield namedSse('error', { error: safeStreamErrorMessage(error, 'Plan generation failed') });
  }
}

async function loadExecutableDesire(username: string, id: string): Promise<ExecutableDesire> {
  const desire = await loadDesire(id, username);
  if (!desire) throw new WorkflowError('Desire not found', 404);
  try {
    assertDesireExecutable(desire);
  } catch (error) {
    throw new WorkflowError((error as Error).message, 400);
  }
  return desire;
}

export async function handleRunDesireStream(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAgencyAccess(req, {
    unauthMessage: 'Authentication required to execute desires.',
    forbiddenMessage: 'Owner role required to execute desires.',
  });
  if (denied) return denied;

  const id = req.params?.id;
  if (!isValidDesireId(id)) {
    return agencyFailure('Invalid or missing desire ID', 400);
  }

  const username = req.user.username.trim();
  let desire: ExecutableDesire;
  try {
    desire = await loadExecutableDesire(username, id);
  } catch (error) {
    return mapWorkflowError(error, 'Failed to prepare desire execution', RUN_STREAM_LOG_PREFIX);
  }

  if (req.signal?.aborted) {
    return sseResponse((async function* () {})());
  }

  return sseResponse(runDesireStream(req, desire));
}

async function* runDesireStream(
  req: UnifiedRequest,
  preloadedDesire?: ExecutableDesire,
  heartbeatMs = AGENCY_WORKFLOW_HEARTBEAT_MS,
): AsyncIterable<string> {
  const startTime = Date.now();
  const username = req.user.username.trim();
  const sessionId = req.sessionId ?? req.user.sessionId;
  const id = req.params?.id;

  try {
    if (!id) {
      yield namedSse('error', { error: 'Desire ID is required' });
      return;
    }

    console.log(`${RUN_STREAM_LOG_PREFIX} 🚀 Stream run requested for: ${id}`);
    const desire = preloadedDesire ?? await loadExecutableDesire(username, id);

    yield namedSse('desire_loaded', {
      desireId: id,
      title: desire.title,
      totalSteps: desire.plan.steps.length,
      goal: desire.plan.operatorGoal,
    });

    const task = await submitDesireAgent({
      operation: 'execute',
      username,
      desireId: id,
      source: 'user',
      metadata: { producer: 'agency-run-stream' },
    });
    yield namedSse('queued', { taskId: task.id, state: task.state, message: 'Execution admitted to the Work Coordinator.' });

    const manager = getQueueManager();
    let outputIndex = 0;
    let wake: (() => void) | undefined;
    let changed = false;
    const listener = (event: QueueEvent) => {
      if (event.taskId !== task.id) return;
      changed = true;
      wake?.();
      wake = undefined;
    };

    manager.addEventListener(listener);
    try {
      let current = manager.getTask(task.id);
      if (!current) throw new Error('Queued desire execution is not visible to the coordinator owner');

      while (!['completed', 'failed', 'cancelled', 'expired'].includes(current.state)) {
        const denial = checkLiveStreamAccess(username, req.user.userId, 'owner', sessionId);
        if (denial) {
          yield namedSse('error', { status: denial.status, error: denial.error });
          return;
        }
        const output = manager.getOutput(task.id);
        for (const chunk of output.slice(outputIndex)) yield chunk;
        outputIndex = output.length;
        if (req.signal?.aborted) {
          return;
        }
        if (!changed) {
          const outcome = await waitForEventOrHeartbeat(req.signal, fn => { wake = fn; }, heartbeatMs);
          if (outcome === 'aborted' || req.signal?.aborted) return;
          if (outcome === 'heartbeat') {
            const beatDenial = checkLiveStreamAccess(username, req.user.userId, 'owner', sessionId);
            if (beatDenial) {
              yield namedSse('error', { status: beatDenial.status, error: beatDenial.error });
              return;
            }
            yield ': keepalive\n\n';
          }
        }
        if (req.signal?.aborted) return;
        changed = false;
        current = manager.getTask(task.id);
        if (!current) throw new Error('Queued desire execution disappeared before completion');
      }
      const postWaitDenial = checkLiveStreamAccess(username, req.user.userId, 'owner', sessionId);
      if (postWaitDenial) {
        yield namedSse('error', { status: postWaitDenial.status, error: postWaitDenial.error });
        return;
      }
      const finalOutput = manager.getOutput(task.id);
      for (const chunk of finalOutput.slice(outputIndex)) yield chunk;

      if (current.state !== 'completed') {
        throw new Error(current.error?.message || `Desire execution ${current.state}`);
      }
    } finally {
      wake?.();
      manager.removeEventListener(listener);
    }

    const finalDesire = await loadDesire(id, username);
    if (!finalDesire) throw new Error('Executed desire could not be reloaded');
    const execution = finalDesire.execution;
    const executionSucceeded = execution?.status === 'completed';
    yield namedSse('phase', { phase: 'finalizing', message: 'Execution attempt durably recorded.' });
    yield namedSse('complete', {
      success: executionSucceeded,
      taskId: task.id,
      desire: finalDesire,
      execution,
      message: executionSucceeded
        ? `Execution completed for "${finalDesire.title}".`
        : `Execution failed for "${finalDesire.title}": ${execution?.error ? safeStreamErrorMessage(new Error(execution.error), 'execution error') : 'unknown error'}.`,
      awaitingReview: finalDesire.status === 'awaiting_review',
      durationMs: Date.now() - startTime,
    });
  } catch (error) {
    console.error(`${RUN_STREAM_LOG_PREFIX} ❌ Error:`, error);
    yield namedSse('error', { error: safeStreamErrorMessage(error, 'Desire execution failed') });
  }
}

async function loadReviewableDesire(username: string, id: string): Promise<Desire> {
  const desire = await loadDesire(id, username);
  if (!desire) throw new WorkflowError('Desire not found', 404);
  if (!['awaiting_review', 'completed', 'failed'].includes(desire.status)) {
    throw new WorkflowError(`Cannot review outcome for desire in '${desire.status}' status. Must be 'awaiting_review', 'completed', or 'failed'.`, 400);
  }
  if (!desire.execution) {
    throw new WorkflowError('Cannot review outcome without execution data.', 400);
  }
  if (desire.outcomeReview) {
    throw new WorkflowError('This desire already has a durable outcome review.', 409);
  }
  return desire;
}

export async function handleOutcomeReviewStream(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (req.method && req.method !== 'POST') {
    return {
      status: 405,
      error: 'Method not allowed; outcome review requires POST',
      headers: {
        ...NO_STORE_HEADERS,
        Allow: 'POST',
      },
    };
  }

  const denied = requireOwnerAgencyAccess(req, {
    unauthMessage: 'Authentication required to review outcomes.',
    forbiddenMessage: 'Owner role required to review outcomes.',
  });
  if (denied) return denied;

  const id = req.params?.id;
  if (!isValidDesireId(id)) {
    return agencyFailure('Invalid or missing desire ID', 400);
  }

  const username = req.user.username.trim();
  let desire: Desire;
  try {
    desire = await loadReviewableDesire(username, id);
  } catch (error) {
    return mapWorkflowError(error, 'Failed to prepare outcome review', OUTCOME_STREAM_LOG_PREFIX);
  }

  if (req.signal?.aborted) {
    return sseResponse((async function* () {})());
  }

  return sseResponse(outcomeReviewStream(req, desire));
}

async function* outcomeReviewStream(
  req: UnifiedRequest,
  preloadedDesire?: Desire,
  heartbeatMs = AGENCY_WORKFLOW_HEARTBEAT_MS,
): AsyncIterable<string> {
  const username = req.user.username.trim();
  const sessionId = req.sessionId ?? req.user.sessionId;
  const id = req.params?.id;

  try {
    if (!id) {
      yield dataSse({ type: 'error', message: 'Desire ID is required' });
      return;
    }

    const desire = preloadedDesire ?? await loadReviewableDesire(username, id);
    yield dataSse({ type: 'log', message: `Found: "${desire.title}" (status: ${desire.status})` });
    const task = await submitDesireAgent({
      operation: 'review',
      username,
      desireId: id,
      source: 'user',
      metadata: { producer: 'agency-outcome-review-stream' },
    });
    yield dataSse({ type: 'phase', phase: 'Review admitted to Work Coordinator...' });
    yield dataSse({ type: 'log', message: `Queued work item ${task.id} (${task.state})` });

    const manager = getQueueManager();
    let wake: (() => void) | undefined;
    let changed = false;
    const listener = (event: QueueEvent) => {
      if (event.taskId !== task.id) return;
      changed = true;
      wake?.();
      wake = undefined;
    };
    manager.addEventListener(listener);
    try {
      let current = manager.getTask(task.id);
      if (!current) throw new Error('Queued outcome review is not visible to the coordinator owner');
      while (!['completed', 'failed', 'cancelled', 'expired'].includes(current.state)) {
        if (req.signal?.aborted) {
          return;
        }
        const denial = checkLiveStreamAccess(username, req.user.userId, 'owner', sessionId);
        if (denial) {
          yield dataSse({ type: 'error', status: denial.status, message: denial.error });
          return;
        }
        if (!changed) {
          const outcome = await waitForEventOrHeartbeat(req.signal, fn => { wake = fn; }, heartbeatMs);
          if (outcome === 'aborted' || req.signal?.aborted) return;
          if (outcome === 'heartbeat') {
            const beatDenial = checkLiveStreamAccess(username, req.user.userId, 'owner', sessionId);
            if (beatDenial) {
              yield dataSse({ type: 'error', status: beatDenial.status, message: beatDenial.error });
              return;
            }
            yield ': keepalive\n\n';
          }
        }
        if (req.signal?.aborted) return;
        changed = false;
        current = manager.getTask(task.id);
        if (!current) throw new Error('Queued outcome review disappeared before completion');
      }
      if (current.state !== 'completed') {
        throw new Error(current.error?.message || `Outcome review ${current.state}`);
      }
    } finally {
      wake?.();
      manager.removeEventListener(listener);
    }

    const finalDenial = checkLiveStreamAccess(username, req.user.userId, 'owner', sessionId);
    if (finalDenial) {
      yield dataSse({ type: 'error', status: finalDenial.status, message: finalDenial.error });
      return;
    }

    const reviewed = await loadDesire(id, username);
    if (!reviewed?.outcomeReview) throw new Error('Outcome review completed without a durable review');
    yield dataSse({ type: 'result', data: {
      success: true,
      taskId: task.id,
      desire: reviewed,
      outcomeReview: reviewed.outcomeReview,
      message: `Outcome review completed for "${reviewed.title}".`,
    } });
    yield dataSse({ type: 'done' });
  } catch (error) {
    console.error(`${OUTCOME_STREAM_LOG_PREFIX} Stream error:`, error);
    yield dataSse({ type: 'error', message: safeStreamErrorMessage(error, 'Outcome review failed') });
  }
}
