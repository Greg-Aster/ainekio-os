import type { Desire } from '@metahuman/core/agency/types';
import type { readServerEvents as ReadServerEventsImpl } from '../../lib/client/sse';
import type { ApiFetchFn, NewDesireDraft, ReadJsonSafeFn } from './types';

export type ReadServerEventsFn = typeof ReadServerEventsImpl;

export async function postDesireMutation<T extends { error?: string; message?: string } = { error?: string; message?: string }>(options: {
  apiFetch: ApiFetchFn;
  readJsonSafe: ReadJsonSafeFn;
  url: string;
  method?: string;
  body?: unknown;
  fallbackError: string;
  isAborted: () => boolean;
}): Promise<{ aborted: true } | { aborted: false; data: T | null }> {
  const { apiFetch, readJsonSafe, url, method = 'POST', body, fallbackError, isAborted } = options;
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { 'Content-Type': 'application/json' };
    init.body = JSON.stringify(body);
  }
  const res = await apiFetch(url, init);
  const data = await readJsonSafe<T>(res);
  if (isAborted()) return { aborted: true };
  if (!res.ok) {
    throw new Error(data?.error || `${fallbackError} (${res.status})`);
  }
  return { aborted: false, data };
}

export function validateClarifyingAnswers(
  desire: Desire,
  values: Record<string, string>,
): { error?: string; answers: Array<{ questionId: string; answer: string }> } {
  const questions = desire.clarifyingQuestions?.questions || [];
  const missing = questions.filter(question => question.required && !values[question.id]?.trim());
  if (missing.length > 0) {
    return {
      error: `Please answer ${missing.length} required question${missing.length === 1 ? '' : 's'}.`,
      answers: [],
    };
  }
  const answers = questions
    .map(question => ({ questionId: question.id, answer: values[question.id]?.trim() || '' }))
    .filter(answer => answer.answer);
  return { answers };
}

export function buildCreateDesirePayload(draft: NewDesireDraft) {
  const tagsArray = draft.tags
    .split(',')
    .map(t => t.trim())
    .filter(t => t.length > 0);
  return {
    ...draft,
    tags: tagsArray,
  };
}

export async function executeCheckinMutation(options: {
  apiFetch: ApiFetchFn;
  readJsonSafe: ReadJsonSafeFn;
  id: string;
  isAborted: () => boolean;
  onAlert: (message: string) => void;
  onError: (message: string) => void;
  onReload: () => Promise<void>;
}): Promise<void> {
  const { apiFetch, readJsonSafe, id, isAborted, onAlert, onError, onReload } = options;
  try {
    const result = await postDesireMutation({
      apiFetch,
      readJsonSafe,
      url: `/api/agency/desires/${encodeURIComponent(id)}/checkin`,
      body: { force: true },
      fallbackError: 'Failed to request check-in',
      isAborted,
    });
    if (result.aborted) return;
    onAlert(`✅ Check-in requested!\n\n${result.data?.message || 'The system will evaluate progress on this goal shortly.'}`);
    if (!isAborted()) await onReload();
  } catch (e) {
    if (!isAborted()) {
      const msg = (e as Error).message;
      onError(msg);
      onAlert(`❌ Failed to request check-in: ${msg}`);
    }
  }
}

export async function executeReviseMutation(options: {
  apiFetch: ApiFetchFn;
  readJsonSafe: ReadJsonSafeFn;
  id: string;
  critique: string;
  isAborted: () => boolean;
  onCommittedIfUnchanged: () => void;
  onReload: () => Promise<void>;
  onError: (message: string) => void;
}): Promise<void> {
  const { apiFetch, readJsonSafe, id, critique, isAborted, onCommittedIfUnchanged, onReload, onError } = options;
  try {
    const result = await postDesireMutation({
      apiFetch,
      readJsonSafe,
      url: `/api/agency/desires/${encodeURIComponent(id)}/revise`,
      body: { critique: critique.trim() },
      fallbackError: 'Failed to request revision',
      isAborted,
    });
    if (result.aborted) return;
    onCommittedIfUnchanged();
    await onReload();
  } catch (e) {
    if (!isAborted()) onError((e as Error).message);
  }
}

export async function executeCreateDesireMutation(options: {
  apiFetch: ApiFetchFn;
  readJsonSafe: ReadJsonSafeFn;
  draft: NewDesireDraft;
  isAborted: () => boolean;
  onCommitted: () => void;
  onReload: () => Promise<void>;
  onError: (message: string) => void;
}): Promise<void> {
  const { apiFetch, readJsonSafe, draft, isAborted, onCommitted, onReload, onError } = options;
  try {
    const result = await postDesireMutation({
      apiFetch,
      readJsonSafe,
      url: '/api/agency/desires',
      body: buildCreateDesirePayload(draft),
      fallbackError: 'Failed to create desire',
      isAborted,
    });
    if (result.aborted) return;
    onCommitted();
    await onReload();
  } catch (e) {
    if (!isAborted()) onError((e as Error).message);
  }
}

export function interpretPlanStreamEvent(
  eventType: string,
  data: any,
): { phase?: string; steps?: number; error?: string } {
  switch (eventType) {
    case 'phase':
      return { phase: data.message || data.phase };
    case 'started':
      return { phase: 'Initializing...' };
    case 'desire_loaded':
      return { phase: `Loaded: "${data.title}"` };
    case 'queued':
      return { phase: data.message || 'Planning queued...' };
    case 'complete':
      return {
        phase: 'Complete!',
        ...(data.plan ? { steps: data.plan.steps?.length || 0 } : {}),
      };
    case 'error':
      return { phase: 'Error', error: data.error || 'Unknown error' };
    default:
      return {};
  }
}

export async function runGeneratePlanStream(options: {
  apiFetch: ApiFetchFn;
  readJsonSafe: ReadJsonSafeFn;
  readServerEvents: ReadServerEventsFn;
  id: string;
  signal: AbortSignal;
  isAborted: () => boolean;
  onEvent: (eventType: string, data: any) => void;
}): Promise<'complete' | 'failed' | 'aborted'> {
  const { apiFetch, readJsonSafe, readServerEvents, id, signal, isAborted, onEvent } = options;
  let outcome: 'pending' | 'complete' | 'failed' = 'pending';

  const response = await apiFetch(`/api/agency/desires/${encodeURIComponent(id)}/generate-plan-stream`, {
    method: 'POST',
    signal,
  });

  if (!response.ok) {
    const data = await readJsonSafe<{ error?: string }>(response);
    throw new Error(data?.error || `Failed to start plan generation stream (${response.status})`);
  }

  for await (const frame of readServerEvents(response, signal)) {
    if (isAborted()) return 'aborted';
    onEvent(frame.event, JSON.parse(frame.data));
    if (frame.event === 'complete') outcome = 'complete';
    else if (frame.event === 'error') outcome = 'failed';
  }

  if (isAborted()) return 'aborted';
  if (outcome === 'pending') {
    throw new Error('Planning observation ended without a completed outcome. The result is unconfirmed.');
  }
  return outcome;
}

export function interpretExecutionStreamEvent(
  eventType: string,
  data: any,
): {
  phase?: string;
  loadingMessage?: string;
  steps?: number;
  appendOutput?: string;
  error?: string;
} {
  switch (eventType) {
    case 'phase':
      return {
        phase: data.message || data.phase,
        loadingMessage: data.message || data.phase,
      };
    case 'desire_loaded':
      return {
        phase: `Loaded: "${data.title}" (${data.totalSteps} steps)`,
        steps: data.totalSteps,
      };
    case 'progress':
      if (data.type === 'step_start') {
        return {
          phase: `Step ${data.stepNumber}/${data.totalSteps}: ${data.action}`,
          loadingMessage: data.message,
        };
      }
      if (data.type === 'step_complete') {
        return {
          appendOutput: data.message,
          phase: `Step ${data.stepNumber}/${data.totalSteps} completed`,
        };
      }
      if (data.type === 'step_error') {
        return {
          appendOutput: data.message,
          phase: `Step ${data.stepNumber} failed`,
        };
      }
      if (data.type === 'claude_working') {
        return {
          phase: data.message,
          loadingMessage: data.message,
        };
      }
      if (data.type === 'execution_start') {
        return { phase: data.message };
      }
      if (data.type === 'execution_complete' || data.type === 'execution_error') {
        return { appendOutput: data.message };
      }
      return {};
    case 'complete':
      return {
        phase: data.success ? '✅ Execution Complete!' : '⚠️ Execution Had Issues',
        ...(data.message ? { appendOutput: data.message } : {}),
      };
    case 'error':
      return {
        phase: 'Error',
        error: data.error,
        appendOutput: `❌ ${data.error}`,
      };
    default:
      return {};
  }
}

export async function runExecuteDesireStream(options: {
  apiFetch: ApiFetchFn;
  readJsonSafe: ReadJsonSafeFn;
  readServerEvents: ReadServerEventsFn;
  id: string;
  signal: AbortSignal;
  isAborted: () => boolean;
  onEvent: (eventType: string, data: any) => void;
}): Promise<'complete' | 'failed' | 'aborted'> {
  const { apiFetch, readJsonSafe, readServerEvents, id, signal, isAborted, onEvent } = options;
  let outcome: 'pending' | 'complete' | 'failed' = 'pending';

  const res = await apiFetch(`/api/agency/desires/${encodeURIComponent(id)}/run-stream`, {
    method: 'POST',
    signal,
  });

  if (!res.ok) {
    const data = await readJsonSafe<{ error?: string }>(res);
    throw new Error(data?.error || `Failed to start execution (${res.status})`);
  }

  for await (const frame of readServerEvents(res, signal)) {
    if (isAborted()) return 'aborted';
    onEvent(frame.event, JSON.parse(frame.data));
    if (frame.event === 'complete') outcome = 'complete';
    else if (frame.event === 'error') outcome = 'failed';
  }

  if (isAborted()) return 'aborted';
  if (outcome === 'pending') {
    throw new Error('Execution observation ended without a completed outcome. The result is unconfirmed.');
  }
  return outcome;
}

export async function runOutcomeReviewStream(options: {
  apiFetch: ApiFetchFn;
  readJsonSafe: ReadJsonSafeFn;
  readServerEvents: ReadServerEventsFn;
  id: string;
  signal: AbortSignal;
  isAborted: () => boolean;
  onPhase: (phase: string) => void;
  onLog: (line: string) => void;
  onResult: (verdict: string | undefined) => void;
  onError: (errMessage: string) => void;
}): Promise<'complete' | 'failed' | 'aborted'> {
  const {
    apiFetch,
    readJsonSafe,
    readServerEvents,
    id,
    signal,
    isAborted,
    onPhase,
    onLog,
    onResult,
    onError,
  } = options;
  let outcome: 'pending' | 'complete' | 'failed' = 'pending';

  const response = await apiFetch(`/api/agency/desires/${encodeURIComponent(id)}/outcome-review-stream`, {
    method: 'POST',
    signal,
  });

  if (!response.ok) {
    const data = await readJsonSafe<{ error?: string }>(response);
    throw new Error(data?.error || `Failed to start outcome review (${response.status})`);
  }

  for await (const frame of readServerEvents(response, signal)) {
    if (isAborted()) return 'aborted';
    const data = JSON.parse(frame.data);
    const eventType = frame.event && frame.event !== 'message' ? frame.event : data?.type;

    switch (eventType) {
      case 'phase':
        onPhase(data.phase || data.message || '');
        break;
      case 'log':
        onLog(data.message || '');
        break;
      case 'result':
        onResult(data.data?.outcomeReview?.verdict);
        break;
      case 'error':
        outcome = 'failed';
        onError(data.message || data.error || 'Unknown error');
        break;
      case 'done':
      case 'complete':
        outcome = 'complete';
        break;
    }
  }

  if (isAborted()) return 'aborted';
  if (outcome === 'failed') return 'failed';
  if (outcome === 'pending') {
    throw new Error('Outcome review observation ended without a completed outcome. The result is unconfirmed.');
  }
  return 'complete';
}
