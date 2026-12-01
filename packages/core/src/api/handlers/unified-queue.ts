/**
 * Thin transport for the single work coordinator.
 */

import {
  DEFAULT_HANDLERS,
  ensureQueueSystemStarted,
  authorizeWorkSubmission,
  getQueueManager,
  getQueueSystem,
  type Priority,
  type QueueEvent,
  type QueuedTask,
  type TaskType,
  type WorkCognitiveMode,
} from '../../queue/index.js';
import { audit } from '../../audit.js';
import { watch } from 'node:fs';
import { basename, dirname } from 'node:path';
import { getModeController } from '../../active-operator/mode-controller.js';
import { ACTIVE_OPERATOR_CONFIG_FILE } from '../../active-operator/state-persister.js';
import { ROBOT_OPERATOR_RUNTIME_FILE } from '../../robot-operator.js';
import { readActiveOperatorStatus } from './active-operator.js';
import { eventBus } from '../../infrastructure/event-bus/client.js';
import { beginTTSUserTurn } from '../../tts/delivery-queue.js';
import type { UnifiedRequest, UnifiedResponse, UnifiedUser } from '../types.js';

function success(data: Record<string, unknown>, status = 200): UnifiedResponse {
  return { status, data };
}

function failure(error: string, status = 500): UnifiedResponse {
  return { status, data: { success: false, error } };
}

function requireUser(user: UnifiedUser): UnifiedResponse | null {
  return user.isAuthenticated ? null : failure('Authentication required', 401);
}

function sse(data: object): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

function canReadTask(task: QueuedTask, user: UnifiedUser): boolean {
  return user.role === 'owner' || task.username === user.username;
}

function taskStatus(task: QueuedTask): 'queued' | 'running' | 'completed' | 'failed' {
  if (task.state === 'leased') return 'running';
  if (task.state === 'completed') return 'completed';
  if (task.state === 'failed' || task.state === 'cancelled' || task.state === 'expired') return 'failed';
  return 'queued';
}

function taskView(task: QueuedTask) {
  return {
    id: task.id,
    type: task.type,
    handler: task.handler,
    resource: task.resource,
    state: task.state,
    status: taskStatus(task),
    priority: task.priority,
    source: task.source,
    username: task.username,
    cognitiveMode: task.cognitiveMode,
    createdAt: task.createdAt,
    notBefore: task.notBefore,
    deadline: task.deadline,
    startedAt: task.startedAt,
    completedAt: task.completedAt,
    waitingReason: task.waitingReason,
    wakeAt: task.wakeAt,
    attempt: task.attempt,
    maxAttempts: task.maxAttempts,
    correlationId: task.correlationId,
    parentTaskId: task.parentTaskId,
    cancellationRequestedAt: task.cancellationRequestedAt,
    robotSessionId: task.bodyLease?.bodyId,
    error: task.error?.message,
  };
}

function queueSnapshot(user: UnifiedUser) {
  const system = getQueueSystem();
  const state = system.getState();
  const manager = getQueueManager();
  const executions = system.getExecutions(user.username, 0);
  const visible = (tasks: QueuedTask[]) => tasks.filter(task => canReadTask(task, user)).map(taskView);
  return {
    success: true,
    lifecycle: state.lifecycle,
    running: state.running,
    paused: state.paused,
    degraded: state.degraded,
    error: state.error,
    proactiveScheduling: state.proactiveScheduling,
    stats: state.stats,
    resourceCapacity: state.resourceCapacity,
    tasks: visible(manager.getAllTasks()),
    canConfirmRobotStopped: user.role === 'owner',
    executions,
    nextTriggers: user.role === 'owner' ? state.nextTriggers : [],
    lastActivity: user.role === 'owner' ? state.lastActivity : undefined,
    triggerManager: user.role === 'owner' ? state.triggerManager : undefined,
  };
}

export async function handleGetQueueStatus(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const authError = requireUser(req.user);
    if (authError) return authError;
    await ensureQueueSystemStarted();
    return success(queueSnapshot(req.user));
  } catch (error) {
    return failure((error as Error).message);
  }
}

export async function handleEnqueueTask(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const authError = requireUser(req.user);
    if (authError) return authError;
    const body = (req.body || {}) as {
      type?: TaskType;
      input?: Record<string, any>;
      priority?: Priority;
      deadline?: string;
      notBefore?: string;
      idempotencyKey?: string;
      cognitiveMode?: WorkCognitiveMode;
    };
    if (!body.type || !(body.type in DEFAULT_HANDLERS)) return failure('Unknown work type', 400);
    if (req.user.role !== 'owner' && body.type !== 'user_message') {
      return failure('Only the owner may enqueue system work', 403);
    }

    const input = body.input || {};
    const kind = input.kind === 'response-pipeline' ? 'response-pipeline' : 'persona-chat';
    const handler = body.type === 'user_message'
      ? kind === 'response-pipeline' ? 'chat.response-pipeline' : 'chat.persona'
      : DEFAULT_HANDLERS[body.type];
    const system = await ensureQueueSystemStarted();
    const ttsTurn = body.type === 'user_message'
      ? beginTTSUserTurn(req.user.username, 'user-input')
      : null;
    const task = system.enqueue({
      type: body.type,
      handler,
      source: 'user',
      input,
      username: req.user.username,
      priority: body.type === 'user_message' ? 'critical' : body.priority,
      deadline: body.deadline,
      notBefore: body.notBefore,
      idempotencyKey: body.idempotencyKey,
      cognitiveMode: body.cognitiveMode,
      metadata: {
        requestUser: { ...req.user },
        requestSessionId: req.sessionId,
        requestMetadata: {
          ...(req.metadata ?? {}),
          ...(ttsTurn ? { ttsGeneration: ttsTurn.generation } : {}),
        },
      },
    });

    return success({ success: true, task: taskView(task) });
  } catch (error) {
    console.error('[unified-queue] Error enqueueing work:', error);
    return failure((error as Error).message);
  }
}

export async function handleSubmitCoordinatorWork(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authorization = Object.entries(req.headers ?? {})
    .find(([key]) => key.toLowerCase() === 'authorization')?.[1];
  if (!authorizeWorkSubmission(authorization)) return failure('Valid coordinator service token required', 401);
  const body = req.body && typeof req.body === 'object' ? req.body as Record<string, any> : {};
  if (!body.type || !DEFAULT_HANDLERS[body.type as TaskType]) return failure('Unknown work type', 400);
  if (typeof body.username !== 'string' || !body.username.trim()) return failure('Work username is required', 400);
  if (!body.input || typeof body.input !== 'object' || Array.isArray(body.input)) return failure('Work input must be an object', 400);
  try {
    const system = await ensureQueueSystemStarted();
    const task = system.enqueue(body as any);
    return success({ task }, 202);
  } catch (error) {
    return failure((error as Error).message, 503);
  }
}

export async function handleDeleteQueueTask(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const authError = requireUser(req.user);
    if (authError) return authError;
    const taskId = req.params?.id;
    if (!taskId) return failure('Missing task id', 400);
    const manager = getQueueManager();
    const existing = manager.getTask(taskId);
    if (!existing || !canReadTask(existing, req.user)) return failure('Work item not found', 404);
    if (req.body?.confirmStopped === true && req.user.role !== 'owner') return failure('Owner confirmation required', 403);
    const task = req.body?.confirmStopped === true
      ? await getQueueSystem().confirmRobotStopped(taskId, req.user.username)
      : getQueueSystem().cancelTask(taskId, `Cancelled by ${req.user.username}`);
    if (!task) return failure('Work item is already terminal', 409);
    getQueueSystem().recordActivity(req.user.username);
    return success({ success: true, task: taskView(task), snapshot: queueSnapshot(req.user) });
  } catch (error) {
    return failure((error as Error).message);
  }
}

export async function handleCancelQueueExecution(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireUser(req.user);
  if (authError) return authError;
  const executionId = req.params?.id;
  if (!executionId) return failure('Missing execution id', 400);
  const system = getQueueSystem();
  try {
    if (!system.getExecutions(req.user.username).some(record => record.executionId === executionId)) {
      return failure('Execution not found', 404);
    }
    system.cancelExecution(req.user.username, executionId, `Cancelled by ${req.user.username}`);
    // A saved-only cancellation still wakes the existing user-activity observer.
    system.recordActivity(req.user.username);
    return success({ success: true, snapshot: queueSnapshot(req.user) });
  } catch (error) { return failure((error as Error).message); }
}

export async function handleConfirmQueueCandidate(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireUser(req.user);
  if (authError) return authError;
  if (req.user.role !== 'owner') return failure('Owner confirmation required', 403);
  const executionId = req.params?.id;
  const body = req.body;
  if (!executionId || body?.action !== 'confirm_person_candidate' || body.confirmCandidate !== true
    || body.resume !== true || typeof body.sessionId !== 'string' || !body.sessionId
    || typeof body.candidateFrame !== 'string' || !body.candidateFrame) return failure('Explicit candidate and resume confirmation required', 400);
  const system = getQueueSystem();
  if (!system.getExecutions(req.user.username).some(record => record.executionId === executionId)) return failure('Execution not found', 404);
  try {
    const result = await system.confirmPersonCandidate(req.user.username, executionId, body);
    system.recordActivity(req.user.username);
    return success({ success: true, ...result, snapshot: queueSnapshot(req.user) }, 202);
  } catch (error) { return failure((error as Error).message, 409); }
}

export async function handleGetQueueTask(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireUser(req.user);
  if (authError) return authError;
  const taskId = req.params?.id;
  if (!taskId) return failure('Missing task id', 400);
  const task = getQueueManager().getTask(taskId);
  if (!task || !canReadTask(task, req.user)) return failure('Work item not found', 404);
  return success({ success: true, task: taskView(task) });
}

export async function handleClearQueueTasks(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireUser(req.user);
  if (authError) return authError;
  if (req.user.role !== 'owner') return failure('Owner access required', 403);
  const system = getQueueSystem();
  const cancelled = system.cancelPending(req.user.username, `Cancelled by ${req.user.username}`);
  system.recordActivity(req.user.username);
  return success({ success: true, cancelled, runningPreserved: true, snapshot: queueSnapshot(req.user) });
}

export async function handleTriggerAgent(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireUser(req.user);
  if (authError) return authError;
  if (req.user.role === 'guest') {
    return failure('Guest accounts cannot trigger agents', 403);
  }
  const agentId = req.params?.agentId || req.params?.id || req.body?.agentId;
  if (!agentId) return failure('Missing agentId', 400);
  if (req.user.role !== 'owner' && agentId !== 'profile-sync' && agentId !== 'environment-training-trainer') {
    return failure('Only the owner may trigger this agent', 403);
  }
  const args = Array.isArray(req.body?.args)
    ? req.body.args.filter((value: unknown): value is string => typeof value === 'string')
    : [];
  const taskId = getQueueSystem().triggerAgent(agentId, req.user.username, args);
  if (!taskId) return failure(`Unknown agent: ${agentId}`, 404);
  audit({ level: 'info', category: 'action', event: 'queue_agent_triggered', actor: req.user.username, details: { agentId, taskId } });
  return success({ success: true, agentId, taskId });
}

export async function handleQueueControl(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireUser(req.user);
  if (authError) return authError;
  const action = req.body?.action as 'start' | 'stop' | 'pause' | 'resume' | undefined;
  const system = getQueueSystem();
  let result: boolean;
  if (action === 'start') result = await system.start();
  else if (action === 'stop') result = await system.stop();
  else if (action === 'pause') { system.pause(); result = true; }
  else if (action === 'resume') { system.resume(); result = true; }
  else return failure('Unknown queue control action', 400);
  audit({ level: 'info', category: 'action', event: `queue_${action}`, actor: req.user.username, details: { result } });
  return success({ success: result, action, state: system.getState() });
}

export async function handleQueueStream(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req.user.isAuthenticated) return failure('Authentication required', 401);
  async function* stream(): AsyncIterable<string> {
    const system = getQueueSystem();
    const pending: (QueueEvent | { type: 'trigger-state' | 'operator-state' | 'agency-state' })[] = [];
    let agencyChange: { revision: string; desireId?: string } | undefined;
    let wake: (() => void) | undefined;
    const listener = (event: QueueEvent | { type: 'trigger-state' | 'operator-state' | 'agency-state' }) => {
      // Observation must not synchronously load execution history inside the
      // coordinator's command/receipt callback. The reader owns its projection.
      pending.push(event);
      wake?.();
      wake = undefined;
    };
    const triggerListener = () => listener({ type: 'trigger-state' });
    const operatorListener = () => listener({ type: 'operator-state' });
    const controller = getModeController();
    type StreamEvent = QueueEvent | { type: 'trigger-state' | 'operator-state' | 'agency-state' };
    let lastQueueBase: ReturnType<typeof queueSnapshot> | undefined;
    let lastOperatorState:
      | { activeOperator: Awaited<ReturnType<typeof readActiveOperatorStatus>> }
      | { activeOperatorError: string }
      | undefined;
    const snapshot = async (events?: StreamEvent[]) => {
      const needsQueue = !lastQueueBase || !events || events.some(
        event => event.type !== 'task_output' && event.type !== 'agency-state',
      );
      if (needsQueue) {
        lastQueueBase = queueSnapshot(req.user);
      }
      const queue = { ...lastQueueBase!, agencyChange };
      const needsOperator = !lastOperatorState || !events || events.some(
        event => event.type !== 'task_output' && event.type !== 'trigger-state' && event.type !== 'agency-state',
      );
      if (needsOperator) {
        try {
          lastOperatorState = { activeOperator: await readActiveOperatorStatus(req.user.username, req.user.role === 'owner') };
        } catch (error) {
          lastOperatorState = { activeOperatorError: (error as Error).message };
        }
      }
      return { ...queue, ...lastOperatorState };
    };
    const watchers: ReturnType<typeof watch>[] = [];
    let observationError: Error | undefined;
    system.on('queue', listener);
    if (req.user.role === 'owner') system.triggers.on('stateChange', triggerListener);
    controller.on('modeChanged', operatorListener);
    const unsubscribeAgency = req.user.role === 'owner' ? eventBus.subscribe(event => {
      if (event.event === 'agency.changed' && event.data?.username === req.user.username) {
        agencyChange = { revision: String(event.data.revision), desireId: event.data.desireId as string | undefined };
        listener({ type: 'agency-state' });
      }
    }) : () => {};
    try {
      for (const file of [ROBOT_OPERATOR_RUNTIME_FILE, ACTIVE_OPERATOR_CONFIG_FILE]) {
        const watcher = watch(dirname(file), (_event, filename) => {
          if (filename?.toString() === basename(file)) operatorListener();
        });
        watcher.on('error', error => { observationError = error; operatorListener(); });
        watchers.push(watcher);
      }
      yield sse({ type: 'snapshot', snapshot: await snapshot(), timestamp: new Date().toISOString() });
      while (!req.signal?.aborted) {
        if (observationError) { yield sse({ type: 'error', error: observationError.message }); return; }
        if (pending.length > 0) {
          const events = pending.splice(0);
          let current: Awaited<ReturnType<typeof snapshot>>;
          try { current = await snapshot(events); }
          catch (error) {
            yield sse({ type: 'error', error: (error as Error).message });
            return;
          }
          for (const [index, event] of events.entries()) {
            yield sse({ type: event.type, event,
              ...(index === events.length - 1 ? { snapshot: current } : {}) });
          }
          continue;
        }
        await new Promise<void>(resolve => {
          const finish = () => {
            clearTimeout(timer);
            req.signal?.removeEventListener('abort', finish);
            resolve();
          };
          const timer = setTimeout(finish, 15_000);
          wake = finish;
          req.signal?.addEventListener('abort', finish, { once: true });
          if (req.signal?.aborted) finish();
        });
        if (pending.length === 0 && !req.signal?.aborted) {
          yield ': heartbeat\n\n';
        }
      }
    } finally {
      wake?.();
      system.off('queue', listener);
      if (req.user.role === 'owner') system.triggers.off('stateChange', triggerListener);
      controller.off('modeChanged', operatorListener);
      unsubscribeAgency();
      for (const watcher of watchers) watcher.close();
    }
  }
  return { status: 200, stream: stream(), headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' } };
}

function terminalStreamEvent(task: QueuedTask): string {
  if (task.state === 'completed') return sse({ type: 'queued_task_completed', data: { taskId: task.id } });
  return sse({ type: 'error', data: { message: task.error?.message || task.cancellationReason || `Work ${task.state}` } });
}

export async function handleQueueTaskStream(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req.user.isAuthenticated) return failure('Authentication required', 401);
  const taskId = req.params?.id;
  if (!taskId) return failure('Missing task id', 400);
  const initialTask = getQueueManager().getTask(taskId);
  if (!initialTask || !canReadTask(initialTask, req.user)) return failure('Work item not found', 404);
  const streamTaskId = taskId;

  async function* stream(): AsyncIterable<string> {
    const manager = getQueueManager();
    const pending: string[] = [];
    let wake: (() => void) | undefined;
    const listener = (event: QueueEvent) => {
      if (event.taskId !== streamTaskId) return;
      if (event.type === 'task_output' && typeof event.details?.chunk === 'string') pending.push(event.details.chunk);
      else if (event.type === 'task_started') pending.push(sse({ type: 'queued_task_started', data: { taskId: streamTaskId } }));
      else if (event.type === 'task_completed') pending.push(sse({ type: 'queued_task_completed', data: { taskId: streamTaskId } }));
      else if (event.type === 'task_failed' || event.type === 'task_cancelled' || event.type === 'task_expired') {
        const task = manager.getTask(streamTaskId);
        if (task) pending.push(terminalStreamEvent(task));
      }
      wake?.();
      wake = undefined;
    };
    manager.addEventListener(listener);
    try {
      let task = manager.getTask(streamTaskId);
      if (!task) return;
      const replayState = task.state;
      const replay = manager.getOutput(streamTaskId);
      for (const chunk of replay) yield chunk;
      if (replayState === 'queued' || replayState === 'waiting') {
        const position = Math.max(1, manager.getAllTasks().filter(item => item.state === 'queued' || item.state === 'waiting').findIndex(item => item.id === streamTaskId) + 1);
        yield sse({ type: 'queued', data: { taskId: streamTaskId, position, resource: task.resource } });
      } else if (replayState === 'leased' && replay.length === 0) {
        yield sse({ type: 'queued_task_started', data: { taskId: streamTaskId } });
      } else if (['completed', 'failed', 'cancelled', 'expired'].includes(replayState)) {
        yield terminalStreamEvent(task);
        return;
      }

      while (!req.signal?.aborted) {
        while (pending.length > 0) yield pending.shift()!;
        task = manager.getTask(streamTaskId);
        if (!task || taskStatus(task) === 'completed' || taskStatus(task) === 'failed') return;
        await new Promise<void>(resolve => {
          const finish = () => {
            clearTimeout(timer);
            req.signal?.removeEventListener('abort', finish);
            resolve();
          };
          const timer = setTimeout(finish, 15_000);
          wake = finish;
          req.signal?.addEventListener('abort', finish, { once: true });
          if (req.signal?.aborted) finish();
        });
        if (pending.length === 0 && !req.signal?.aborted) yield ': heartbeat\n\n';
      }
    } finally {
      wake?.();
      manager.removeEventListener(listener);
    }
  }

  return { status: 200, stream: stream(), headers: { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' } };
}
