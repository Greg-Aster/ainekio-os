/**
 * Thin transport for the single work coordinator.
 */

import {
  DEFAULT_HANDLERS,
  PRIORITY_VALUES,
  TASK_LANE_MAP,
  ensureQueueSystemStarted,
  authorizeWorkSubmission,
  getQueueManager,
  getQueueSystem,
  type DurableWorkReference,
  type Priority,
  type QueueEvent,
  type QueuedTask,
  type ResourceLaneId,
  type TaskInput,
  type TaskType,
  type WorkCognitiveMode,
  type WorkSource,
} from '../../queue/index.js';
import { audit } from '../../audit.js';
import fs from 'node:fs';
import { basename, dirname } from 'node:path';
import { getModeController } from '../../active-operator/mode-controller.js';
import { ACTIVE_OPERATOR_CONFIG_FILE } from '../../active-operator/state-persister.js';
import { isProfileEncrypted, isProfileUnlocked } from '../../encryption.js';
import { isProfileLockedError } from '../../profile-sync.js';
import { ROBOT_OPERATOR_RUNTIME_FILE } from '../../robot-operator.js';
import { SLEEP_RUNTIME_FILE } from '../../sleep-runtime.js';
import { validateSession } from '../../sessions.js';
import { storageClient } from '../../storage-client.js';
import { readActiveOperatorStatus } from './active-operator.js';
import { readSleepStatusSnapshot } from './sleep-status.js';
import { eventBus } from '../../infrastructure/event-bus/client.js';
import { beginTTSUserTurn } from '../../tts/delivery-queue.js';
import { isLoopbackHost, parseOriginHost } from '../request-boundary.js';
import type { UnifiedRequest, UnifiedResponse, UnifiedUser } from '../types.js';

const COGNITIVE_MODES = new Set<WorkCognitiveMode>(['dual', 'agent', 'emulation', 'environment']);
const WORK_SOURCES = new Set<WorkSource>(['user', 'system', 'timer', 'autonomy', 'environment']);
const PROFILE_SYNC_FLAGS = new Set([
  '--',
  '--memories-only',
  '--profile-only',
  '--full',
  '--skip-config',
  '--skip-persona',
]);
const VALID_SPECIALISTS = new Set(['intent', 'task', 'all']);
const LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const STREAM_HEARTBEAT_MS = 15_000;

function success(data: Record<string, unknown>, status = 200): UnifiedResponse {
  return { status, data };
}

function failure(error: string, status = 500): UnifiedResponse {
  return { status, data: { success: false, error } };
}

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isValidIsoTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && Number.isFinite(Date.parse(value));
}

function getHeader(req: UnifiedRequest, name: string): string | undefined {
  const headers = req.headers;
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === target && typeof value === 'string' && value.length > 0) {
      return value;
    }
  }
  return undefined;
}

function isLoopbackIp(raw: string): boolean {
  const normalized = raw.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (LOOPBACK_IPS.has(normalized)) return true;
  if (normalized.startsWith('127.')) {
    const octets = normalized.split('.');
    return octets.length === 4 && octets.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255);
  }
  return false;
}

function isLoopbackCoordinatorRequest(req: UnifiedRequest): boolean {
  const host = getHeader(req, 'host');
  if (host && !isLoopbackHost(host)) return false;

  const origin = getHeader(req, 'origin');
  if (origin && !isLoopbackHost(parseOriginHost(origin))) return false;

  if (
    getHeader(req, 'cf-connecting-ip')
    || getHeader(req, 'cf-ray')
    || getHeader(req, 'true-client-ip')
    || getHeader(req, 'forwarded')
  ) {
    return false;
  }

  const forwardedHost = getHeader(req, 'x-forwarded-host');
  if (forwardedHost && !isLoopbackHost(forwardedHost.split(',')[0])) return false;

  const forwardedFor = getHeader(req, 'x-forwarded-for');
  if (forwardedFor && forwardedFor.split(',').some(hop => !isLoopbackIp(hop))) return false;

  const realIp = getHeader(req, 'x-real-ip');
  if (realIp && !isLoopbackIp(realIp)) return false;

  return true;
}

function requireAuthenticated(req?: UnifiedRequest): UnifiedResponse | null {
  if (
    !req?.user?.isAuthenticated
    || (req.user.role as string) === 'anonymous'
    || typeof req.user.username !== 'string'
    || !req.user.username.trim()
  ) {
    return failure('Authentication required', 401);
  }
  return null;
}

function requireOwner(req?: UnifiedRequest, message = 'Owner access required'): UnifiedResponse | null {
  const authError = requireAuthenticated(req);
  if (authError) return authError;
  if (req!.user.role !== 'owner') return failure(message, 403);
  return null;
}

function getProfileLockReason(username: string): string | null {
  const status = storageClient.status(username);
  if (!status.available && status.error && isProfileLockedError(new Error(status.error))) {
    return status.error;
  }
  const resolved = storageClient.resolvePath({
    username,
    category: 'state',
    subcategory: 'sessions',
    relativePath: 'executions.sqlite',
  });
  if (!resolved.success && resolved.error && isProfileLockedError(new Error(resolved.error))) {
    return resolved.error;
  }
  if (
    resolved.success
    && resolved.profileRoot
    && isProfileEncrypted(resolved.profileRoot)
    && !isProfileUnlocked(resolved.profileRoot)
  ) {
    return 'Profile is locked. Please unlock with your encryption password.';
  }
  return null;
}

function requireUnlockedProfile(username: string): UnifiedResponse | null {
  const lockReason = getProfileLockReason(username);
  return lockReason ? failure(lockReason, 423) : null;
}

function checkSessionValidity(user: UnifiedUser, sessionId: string | undefined): string | null {
  if (!sessionId) return null;
  const session = validateSession(sessionId);
  if (
    !session
    || (user.userId && session.userId !== user.userId)
    || session.role !== user.role
  ) {
    return 'Session expired or revoked';
  }
  return null;
}

function validateStreamRequest(req: UnifiedRequest): { sessionId?: string; denied?: UnifiedResponse } {
  const authError = requireAuthenticated(req);
  if (authError) return { denied: authError };

  const hasExplicitSession = req.sessionId !== undefined || req.user.sessionId !== undefined;
  const sessionId = req.sessionId ?? req.user.sessionId;
  if (hasExplicitSession) {
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      return { denied: failure('Session expired or revoked', 401) };
    }
    const sessionError = checkSessionValidity(req.user, sessionId);
    if (sessionError) {
      return { denied: failure(sessionError, 401) };
    }
  }

  const lockError = requireUnlockedProfile(req.user.username);
  if (lockError) return { denied: lockError };

  return { sessionId };
}

function safeStreamErrorMessage(error: unknown, fallback: string): string {
  if (isProfileLockedError(error)) return (error as Error).message;
  const err = error as NodeJS.ErrnoException;
  const message = err?.message || '';
  if (!message || err?.code || /[\\/]/.test(message)) {
    return fallback;
  }
  return message;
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

function computeVisibleTaskStats(tasks: QueuedTask[]) {
  const byLane: Record<ResourceLaneId, { queued: number; running: number }> = {
    'local-llm': { queued: 0, running: 0 },
    'vector-index': { queued: 0, running: 0 },
    'remote-llm': { queued: 0, running: 0 },
  };
  const byPriority: Record<Priority, number> = {
    critical: 0,
    high: 0,
    normal: 0,
    low: 0,
    background: 0,
  };
  let totalQueued = 0;
  let totalRunning = 0;
  for (const task of tasks) {
    const lane: ResourceLaneId = task.resource === 'local-llm' || task.resource === 'vector-index' || task.resource === 'remote-llm'
      ? task.resource
      : (TASK_LANE_MAP[task.type] ?? 'local-llm');
    if (task.state === 'queued' || task.state === 'waiting') {
      totalQueued += 1;
      byLane[lane].queued += 1;
    } else if (task.state === 'leased') {
      totalRunning += 1;
      byLane[lane].running += 1;
    }
    if (Object.hasOwn(byPriority, task.priority)) {
      byPriority[task.priority] += 1;
    }
  }
  return { totalQueued, totalRunning, byLane, byPriority };
}

function queueSnapshot(user: UnifiedUser) {
  const system = getQueueSystem();
  const state = system.getState();
  const manager = getQueueManager();
  const isOwner = user.role === 'owner';
  const executions = system.getExecutions(user.username, 0);
  const visibleTasks = manager.getAllTasks().filter(task => canReadTask(task, user));
  return {
    success: true,
    lifecycle: state.lifecycle,
    running: state.running,
    paused: state.paused,
    degraded: state.degraded,
    error: isOwner ? state.error : (state.degraded ? 'Work coordinator degraded' : undefined),
    proactiveScheduling: isOwner ? state.proactiveScheduling : false,
    stats: isOwner ? state.stats : computeVisibleTaskStats(visibleTasks),
    ...(isOwner ? { resourceCapacity: state.resourceCapacity } : {}),
    tasks: visibleTasks.map(taskView),
    canConfirmRobotStopped: isOwner,
    executions,
    nextTriggers: isOwner ? state.nextTriggers : [],
    lastActivity: isOwner ? state.lastActivity : undefined,
    triggerManager: isOwner ? state.triggerManager : undefined,
  };
}

function isUserOverrideArg(arg: string): boolean {
  const normalized = arg.trim();
  return normalized === '--username'
    || normalized === '--user'
    || normalized.startsWith('--username=')
    || normalized.startsWith('--user=');
}

function validateNonOwnerAgentArgs(agentId: string, args: string[]): string | null {
  if (agentId === 'profile-sync') {
    for (const arg of args) {
      if (PROFILE_SYNC_FLAGS.has(arg)) continue;
      if (arg.startsWith('--days=')) {
        const days = Number(arg.slice('--days='.length));
        if (!Number.isSafeInteger(days) || days < 1 || days > 3650) {
          return 'Invalid --days value for profile-sync';
        }
        continue;
      }
      return `Unsupported profile-sync option: ${arg}`;
    }
    return null;
  }

  if (agentId === 'environment-training-trainer') {
    let sawSpecialist = false;
    for (let index = 0; index < args.length; index += 1) {
      const arg = args[index];
      if (arg === '--specialist') {
        const value = args[++index];
        if (sawSpecialist || !value || !VALID_SPECIALISTS.has(value)) {
          return '--specialist must be intent, task, or all';
        }
        sawSpecialist = true;
      } else if (arg.startsWith('--specialist=')) {
        const value = arg.slice('--specialist='.length);
        if (sawSpecialist || !VALID_SPECIALISTS.has(value)) {
          return '--specialist must be intent, task, or all';
        }
        sawSpecialist = true;
      } else {
        return `Unsupported environment-training-trainer option: ${arg}`;
      }
    }
    return null;
  }

  return null;
}

function validateCoordinatorSubmission(body: Record<string, any>): { input?: TaskInput; error?: string } {
  if (typeof body.type !== 'string' || !Object.hasOwn(DEFAULT_HANDLERS, body.type)) {
    return { error: 'Unknown work type' };
  }
  if (typeof body.username !== 'string' || !body.username.trim()) {
    return { error: 'Work username is required' };
  }
  if (!isPlainObject(body.input)) {
    return { error: 'Work input must be an object' };
  }

  const taskInput: TaskInput = {
    type: body.type as TaskType,
    username: body.username.trim(),
    input: body.input,
  };

  if (body.handler !== undefined) {
    if (typeof body.handler !== 'string' || !body.handler.trim()) return { error: 'Work handler must be a non-empty string' };
    taskInput.handler = body.handler.trim();
  }
  if (body.resource !== undefined) {
    if (typeof body.resource !== 'string' || !body.resource.trim()) return { error: 'Work resource must be a non-empty string' };
    taskInput.resource = body.resource.trim();
  }
  if (body.source !== undefined) {
    if (typeof body.source !== 'string' || !WORK_SOURCES.has(body.source as WorkSource)) {
      return { error: 'Invalid work source' };
    }
    taskInput.source = body.source as WorkSource;
  }
  if (body.priority !== undefined) {
    if (typeof body.priority !== 'string' || !Object.hasOwn(PRIORITY_VALUES, body.priority)) {
      return { error: 'Invalid work priority' };
    }
    taskInput.priority = body.priority as Priority;
  }
  if (body.cognitiveMode !== undefined) {
    if (typeof body.cognitiveMode !== 'string' || !COGNITIVE_MODES.has(body.cognitiveMode as WorkCognitiveMode)) {
      return { error: 'Invalid cognitiveMode' };
    }
    taskInput.cognitiveMode = body.cognitiveMode as WorkCognitiveMode;
  }
  if (body.originatingCognitiveMode !== undefined) {
    if (typeof body.originatingCognitiveMode !== 'string' || !COGNITIVE_MODES.has(body.originatingCognitiveMode as WorkCognitiveMode)) {
      return { error: 'Invalid originatingCognitiveMode' };
    }
    taskInput.originatingCognitiveMode = body.originatingCognitiveMode as WorkCognitiveMode;
  }
  if (body.notBefore !== undefined) {
    if (!isValidIsoTimestamp(body.notBefore)) return { error: 'notBefore must be a valid ISO timestamp' };
    taskInput.notBefore = body.notBefore;
  }
  if (body.deadline !== undefined) {
    if (!isValidIsoTimestamp(body.deadline)) return { error: 'deadline must be a valid ISO timestamp' };
    taskInput.deadline = body.deadline;
  }
  if (body.parentTaskId !== undefined) {
    if (typeof body.parentTaskId !== 'string' || !body.parentTaskId.trim()) return { error: 'parentTaskId must be a non-empty string' };
    taskInput.parentTaskId = body.parentTaskId;
  }
  if (body.correlationId !== undefined) {
    if (typeof body.correlationId !== 'string' || !body.correlationId.trim()) return { error: 'correlationId must be a non-empty string' };
    taskInput.correlationId = body.correlationId;
  }
  if (body.idempotencyKey !== undefined) {
    if (typeof body.idempotencyKey !== 'string' || !body.idempotencyKey.trim()) return { error: 'idempotencyKey must be a non-empty string' };
    taskInput.idempotencyKey = body.idempotencyKey;
  }
  if (body.executionScope !== undefined) {
    if (body.executionScope !== 'independent' && body.executionScope !== 'invocation') {
      return { error: 'executionScope must be independent or invocation' };
    }
    taskInput.executionScope = body.executionScope;
  }
  if (body.maxAttempts !== undefined) {
    if (typeof body.maxAttempts !== 'number' || !Number.isSafeInteger(body.maxAttempts) || body.maxAttempts < 1) {
      return { error: 'maxAttempts must be a positive integer' };
    }
    taskInput.maxAttempts = body.maxAttempts;
  }
  if (body.metadata !== undefined) {
    if (!isPlainObject(body.metadata)) return { error: 'metadata must be an object' };
    taskInput.metadata = body.metadata;
  }
  if (body.durable !== undefined) {
    if (!isPlainObject(body.durable)) return { error: 'durable must be an object' };
    const durable = body.durable;
    if (
      typeof durable.executionId !== 'string' || !durable.executionId.trim()
      || typeof durable.effectId !== 'string' || !durable.effectId.trim()
      || (durable.recovery !== 'resume' && durable.recovery !== 'reconcile')
      || (durable.scope !== undefined && durable.scope !== 'independent' && durable.scope !== 'invocation')
      || (durable.originRuntimeId !== undefined && (typeof durable.originRuntimeId !== 'string' || !durable.originRuntimeId.trim()))
    ) {
      return { error: 'Invalid durable work reference' };
    }
    const cleanDurable: DurableWorkReference = {
      executionId: durable.executionId,
      effectId: durable.effectId,
      recovery: durable.recovery,
      ...(durable.scope !== undefined ? { scope: durable.scope } : {}),
      ...(durable.originRuntimeId !== undefined ? { originRuntimeId: durable.originRuntimeId } : {}),
    };
    taskInput.durable = cleanDurable;
  }

  return { input: taskInput };
}

export async function handleEnqueueTask(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const authError = requireAuthenticated(req);
    if (authError) return authError;
    if (!isPlainObject(req.body)) {
      return failure('Request body must be an object', 400);
    }
    const body = req.body as Record<string, unknown>;
    if (typeof body.type !== 'string' || !Object.hasOwn(DEFAULT_HANDLERS, body.type)) {
      return failure('Unknown work type', 400);
    }
    const workType = body.type as TaskType;
    if (req.user.role !== 'owner' && workType !== 'user_message') {
      return failure('Only the owner may enqueue system work', 403);
    }

    if (body.input !== undefined && !isPlainObject(body.input)) {
      return failure('Work input must be an object', 400);
    }
    const input = (body.input as Record<string, any> | undefined) || {};
    const kind = input.kind === 'response-pipeline' ? 'response-pipeline' : 'persona-chat';
    if (workType === 'user_message' && kind === 'response-pipeline' && req.user.role === 'guest') {
      return failure('Guest accounts cannot submit response pipeline requests', 403);
    }
    if (body.priority !== undefined && (typeof body.priority !== 'string' || !Object.hasOwn(PRIORITY_VALUES, body.priority))) {
      return failure('Invalid work priority', 400);
    }
    if (body.cognitiveMode !== undefined && (typeof body.cognitiveMode !== 'string' || !COGNITIVE_MODES.has(body.cognitiveMode as WorkCognitiveMode))) {
      return failure('Invalid cognitiveMode', 400);
    }
    if (body.deadline !== undefined && !isValidIsoTimestamp(body.deadline)) {
      return failure('deadline must be a valid ISO timestamp', 400);
    }
    if (body.notBefore !== undefined && !isValidIsoTimestamp(body.notBefore)) {
      return failure('notBefore must be a valid ISO timestamp', 400);
    }
    if (body.idempotencyKey !== undefined && (typeof body.idempotencyKey !== 'string' || !body.idempotencyKey.trim())) {
      return failure('idempotencyKey must be a non-empty string', 400);
    }

    // Fail closed on locked encrypted profiles BEFORE mutating TTS turn state or enqueueing work.
    const lockError = requireUnlockedProfile(req.user.username);
    if (lockError) return lockError;

    const handler = workType === 'user_message'
      ? kind === 'response-pipeline' ? 'chat.response-pipeline' : 'chat.persona'
      : DEFAULT_HANDLERS[workType];
    const system = await ensureQueueSystemStarted();
    const ttsTurn = workType === 'user_message'
      ? beginTTSUserTurn(req.user.username, 'user-input')
      : null;
    const task = system.enqueue({
      type: workType,
      handler,
      source: 'user',
      input,
      username: req.user.username,
      priority: workType === 'user_message' ? 'critical' : (body.priority as Priority | undefined),
      deadline: body.deadline as string | undefined,
      notBefore: body.notBefore as string | undefined,
      idempotencyKey: body.idempotencyKey as string | undefined,
      cognitiveMode: body.cognitiveMode as WorkCognitiveMode | undefined,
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
    if (isProfileLockedError(error)) {
      return failure((error as Error).message, 423);
    }
    console.error('[unified-queue] Error enqueueing work:', error);
    return failure('Failed to enqueue work', 500);
  }
}

export async function handleSubmitCoordinatorWork(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!isLoopbackCoordinatorRequest(req)) {
    return failure('Coordinator submission endpoint only accepts loopback requests', 403);
  }
  const authorization = getHeader(req, 'authorization');
  if (!authorizeWorkSubmission(authorization)) return failure('Valid coordinator service token required', 401);
  if (!isPlainObject(req.body)) return failure('Work submission body must be an object', 400);
  const validated = validateCoordinatorSubmission(req.body);
  if (!validated.input) return failure(validated.error || 'Invalid work submission', 400);
  try {
    const system = await ensureQueueSystemStarted();
    const task = system.enqueue(validated.input);
    return success({ task }, 202);
  } catch (error) {
    console.error('[unified-queue] Internal coordinator submission failed:', error);
    return failure('Work coordinator is unavailable', 503);
  }
}

export async function handleDeleteQueueTask(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const authError = requireAuthenticated(req);
    if (authError) return authError;
    const taskId = req.params?.id;
    if (!taskId) return failure('Missing task id', 400);
    const lockError = requireUnlockedProfile(req.user.username);
    if (lockError) return lockError;

    const manager = getQueueManager();
    const existing = manager.getTask(taskId);
    if (!existing || !canReadTask(existing, req.user)) return failure('Work item not found', 404);
    if (req.body?.confirmStopped === true && req.user.role !== 'owner') return failure('Owner confirmation required', 403);
    const task = req.body?.confirmStopped === true
      ? await getQueueSystem().confirmRobotStopped(taskId, req.user.username)
      : getQueueSystem().cancelTask(taskId, `Cancelled by ${req.user.username}`);
    if (!task) return failure('Work item is already terminal', 409);
    if (req.user.role === 'owner') {
      getQueueSystem().recordActivity(req.user.username);
    }
    return success({ success: true, task: taskView(task), snapshot: queueSnapshot(req.user) });
  } catch (error) {
    if (isProfileLockedError(error)) {
      return failure((error as Error).message, 423);
    }
    console.error('[unified-queue] Error cancelling task:', error);
    return failure('Failed to cancel work item', 500);
  }
}

export async function handleCancelQueueExecution(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireAuthenticated(req);
  if (authError) return authError;
  const executionId = req.params?.id;
  if (!executionId) return failure('Missing execution id', 400);
  const lockError = requireUnlockedProfile(req.user.username);
  if (lockError) return lockError;

  const system = getQueueSystem();
  try {
    if (!system.getExecutions(req.user.username).some(record => record.executionId === executionId)) {
      return failure('Execution not found', 404);
    }
    system.cancelExecution(req.user.username, executionId, `Cancelled by ${req.user.username}`);
    if (req.user.role === 'owner') {
      // A saved-only cancellation still wakes the existing user-activity observer.
      system.recordActivity(req.user.username);
    }
    return success({ success: true, snapshot: queueSnapshot(req.user) });
  } catch (error) {
    if (isProfileLockedError(error)) {
      return failure((error as Error).message, 423);
    }
    console.error('[unified-queue] Error cancelling execution:', error);
    return failure('Failed to cancel execution', 500);
  }
}

export async function handleConfirmQueueCandidate(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireOwner(req, 'Owner confirmation required');
  if (authError) return authError;
  const executionId = req.params?.id;
  const body = isPlainObject(req.body) ? req.body : undefined;
  if (!executionId || body?.action !== 'confirm_person_candidate' || body.confirmCandidate !== true
    || body.resume !== true || typeof body.sessionId !== 'string' || !body.sessionId
    || typeof body.candidateFrame !== 'string' || !body.candidateFrame) {
    return failure('Explicit candidate and resume confirmation required', 400);
  }
  const lockError = requireUnlockedProfile(req.user.username);
  if (lockError) return lockError;

  const system = getQueueSystem();
  try {
    if (!system.getExecutions(req.user.username).some(record => record.executionId === executionId)) {
      return failure('Execution not found', 404);
    }
    const result = await system.confirmPersonCandidate(req.user.username, executionId, {
      sessionId: body.sessionId,
      candidateFrame: body.candidateFrame,
    });
    system.recordActivity(req.user.username);
    return success({ success: true, ...result, snapshot: queueSnapshot(req.user) }, 202);
  } catch (error) {
    if (isProfileLockedError(error)) {
      return failure((error as Error).message, 423);
    }
    const err = error as NodeJS.ErrnoException;
    const message = err?.message || '';
    if (!err?.code && (message.startsWith('Execution is no longer active') || message.startsWith('Execution has no candidate selection'))) {
      return failure(message, 409);
    }
    console.error('[unified-queue] Error confirming candidate:', error);
    return failure('Failed to confirm candidate', 500);
  }
}

export async function handleClearQueueTasks(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireOwner(req, 'Owner access required');
  if (authError) return authError;
  const lockError = requireUnlockedProfile(req.user.username);
  if (lockError) return lockError;

  try {
    const system = getQueueSystem();
    const cancelled = system.cancelPending(req.user.username, `Cancelled by ${req.user.username}`);
    system.recordActivity(req.user.username);
    return success({ success: true, cancelled, runningPreserved: true, snapshot: queueSnapshot(req.user) });
  } catch (error) {
    if (isProfileLockedError(error)) {
      return failure((error as Error).message, 423);
    }
    console.error('[unified-queue] Error clearing queue tasks:', error);
    return failure('Failed to clear pending work', 500);
  }
}

export async function handleTriggerAgent(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireAuthenticated(req);
  if (authError) return authError;
  if (req.user.role === 'guest') {
    return failure('Guest accounts cannot trigger agents', 403);
  }
  if (req.body !== undefined && req.body !== null && !isPlainObject(req.body)) {
    return failure('Request body must be an object', 400);
  }
  const body = (req.body as Record<string, unknown> | undefined) ?? {};
  const rawAgentId = req.params?.agentId || req.params?.id || body.agentId;
  const agentId = typeof rawAgentId === 'string' ? rawAgentId.trim() : '';
  if (!agentId) return failure('Missing agentId', 400);
  if (req.user.role !== 'owner' && agentId !== 'profile-sync') {
    return failure('Only the owner may trigger this agent', 403);
  }

  let args: string[] = [];
  if (body.args !== undefined) {
    if (
      !Array.isArray(body.args)
      || !body.args.every((value): value is string => typeof value === 'string' && !value.includes('\0'))
    ) {
      return failure('args must be an array of strings', 400);
    }
    args = body.args;
  }

  if (req.user.role !== 'owner') {
    if (args.some(isUserOverrideArg)) {
      return failure('Non-owner accounts cannot override target username', 403);
    }
    const argError = validateNonOwnerAgentArgs(agentId, args);
    if (argError) {
      return failure(argError, 400);
    }
  }

  const lockError = requireUnlockedProfile(req.user.username);
  if (lockError) return lockError;

  try {
    const taskId = getQueueSystem().triggerAgent(agentId, req.user.username, args);
    if (!taskId) return failure(`Unknown agent: ${agentId}`, 404);
    audit({ level: 'info', category: 'action', event: 'queue_agent_triggered', actor: req.user.username, details: { agentId, taskId } });
    return success({ success: true, agentId, taskId });
  } catch (error) {
    if (isProfileLockedError(error)) {
      return failure((error as Error).message, 423);
    }
    console.error('[unified-queue] Error triggering agent:', error);
    return failure('Failed to trigger agent', 500);
  }
}

export async function handleQueueControl(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireOwner(req, 'Owner access required');
  if (authError) return authError;
  const lockError = requireUnlockedProfile(req.user.username);
  if (lockError) return lockError;

  if (!isPlainObject(req.body)) {
    return failure('Request body must be an object', 400);
  }
  const action = req.body.action;
  if (action !== 'pause' && action !== 'resume') {
    return failure('Unknown queue control action', 400);
  }
  try {
    const system = getQueueSystem();
    if (action === 'pause') system.pause();
    else system.resume();
    audit({ level: 'info', category: 'action', event: `queue_${action}`, actor: req.user.username, details: { result: true } });
    return success({ success: true, action, state: system.getState() });
  } catch (error) {
    if (isProfileLockedError(error)) {
      return failure((error as Error).message, 423);
    }
    console.error('[unified-queue] Queue control error:', error);
    return failure('Failed to update queue state', 500);
  }
}

export async function handleQueueStream(req: UnifiedRequest): Promise<UnifiedResponse> {
  const access = validateStreamRequest(req);
  if (access.denied) return access.denied;

  const headers = {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  };

  if (req.signal?.aborted) {
    return { status: 200, stream: (async function* () {})(), headers };
  }

  const sessionId = access.sessionId;
  const isOwner = req.user.role === 'owner';

  async function* stream(): AsyncIterable<string> {
    if (req.signal?.aborted) return;

    const system = getQueueSystem();
    type StreamEvent = QueueEvent | { type: 'trigger-state' | 'operator-state' | 'agency-state' | 'sleep-state' };
    const pending: StreamEvent[] = [];
    let agencyChange: { revision: string; desireId?: string } | undefined;
    let wake: (() => void) | undefined;
    let observationError: Error | undefined;
    let queueSubscribed = false;
    let triggersSubscribed = false;
    let modeSubscribed = false;
    let unsubscribeAgency: (() => void) | undefined;
    const watchers: fs.FSWatcher[] = [];

    const checkStreamAccess = (): string | null => {
      const sessionError = checkSessionValidity(req.user, sessionId);
      if (sessionError) return sessionError;
      return getProfileLockReason(req.user.username);
    };

    const listener = (event: StreamEvent) => {
      // Non-owners only wake for their own visible work items and sleep-state updates.
      if (!isOwner && 'taskId' in event && event.taskId) {
        const task = getQueueManager().getTask(event.taskId);
        if (task && !canReadTask(task, req.user)) return;
        if (!task && event.type === 'task_output') return;
      }
      // Observation must not synchronously load execution history inside the
      // coordinator's command/receipt callback. The reader owns its projection.
      pending.push(event);
      wake?.();
      wake = undefined;
    };
    const triggerListener = () => listener({ type: 'trigger-state' });
    const operatorListener = () => listener({ type: 'operator-state' });
    const sleepListener = () => listener({ type: 'sleep-state' });
    const controller = getModeController();
    let lastQueueBase: ReturnType<typeof queueSnapshot> | undefined;
    let lastOperatorState:
      | { activeOperator: Awaited<ReturnType<typeof readActiveOperatorStatus>> }
      | { activeOperatorError: string }
      | undefined;
    let lastSleepState:
      | { sleepStatus: ReturnType<typeof readSleepStatusSnapshot>; sleepStatusError?: undefined }
      | { sleepStatus: null; sleepStatusError: string }
      | undefined;

    const snapshot = async (events?: StreamEvent[]) => {
      const needsQueue = !lastQueueBase || !events || events.some(
        event => event.type !== 'task_output' && event.type !== 'agency-state' && event.type !== 'sleep-state',
      );
      if (needsQueue) {
        lastQueueBase = queueSnapshot(req.user);
      }

      const needsSleep = !lastSleepState || !events || events.some(
        event => event.type !== 'task_output' && event.type !== 'agency-state',
      );
      if (needsSleep) {
        try {
          lastSleepState = { sleepStatus: readSleepStatusSnapshot(req.user.username, isOwner) };
        } catch (error) {
          if (isProfileLockedError(error)) throw error;
          console.error('[unified-queue] Sleep status projection failed:', error);
          lastSleepState = {
            sleepStatus: null,
            sleepStatusError: safeStreamErrorMessage(error, 'Sleep status unavailable'),
          };
        }
      }

      const base = {
        ...lastQueueBase!,
        ...lastSleepState!,
        ...(isOwner ? { agencyChange } : {}),
      };

      if (!isOwner) {
        return base;
      }

      const needsOperator = !lastOperatorState || !events || events.some(
        event => event.type !== 'task_output' && event.type !== 'trigger-state' && event.type !== 'agency-state' && event.type !== 'sleep-state',
      );
      if (needsOperator) {
        try {
          lastOperatorState = { activeOperator: await readActiveOperatorStatus(req.user.username, true) };
        } catch (error) {
          if (isProfileLockedError(error)) throw error;
          console.error('[unified-queue] Active operator projection failed:', error);
          lastOperatorState = { activeOperatorError: safeStreamErrorMessage(error, 'Active operator status unavailable') };
        }
      }
      return { ...base, ...lastOperatorState };
    };

    try {
      if (req.signal?.aborted) return;

      const initialDenial = checkStreamAccess();
      if (initialDenial) {
        yield sse({ type: 'error', error: initialDenial });
        return;
      }

      system.on('queue', listener);
      queueSubscribed = true;
      if (isOwner) {
        system.triggers.on('stateChange', triggerListener);
        triggersSubscribed = true;
        controller.on('modeChanged', operatorListener);
        modeSubscribed = true;
        unsubscribeAgency = eventBus.subscribe(event => {
          if (event.event === 'agency.changed' && event.data?.username === req.user.username) {
            agencyChange = { revision: String(event.data.revision), desireId: event.data.desireId as string | undefined };
            listener({ type: 'agency-state' });
          }
        });
      }

      // Deduplicate directory watches and guard against missing parent directories.
      const watchedByDir = new Map<string, Array<{ file: string; notify: () => void }>>();
      const addWatchFile = (targetFile: string, notify: () => void) => {
        const dir = dirname(targetFile);
        const file = basename(targetFile);
        const list = watchedByDir.get(dir) ?? [];
        list.push({ file, notify });
        watchedByDir.set(dir, list);
      };
      addWatchFile(SLEEP_RUNTIME_FILE, sleepListener);
      if (isOwner) {
        addWatchFile(ROBOT_OPERATOR_RUNTIME_FILE, operatorListener);
        addWatchFile(ACTIVE_OPERATOR_CONFIG_FILE, operatorListener);
      }

      for (const [dir, entries] of watchedByDir.entries()) {
        if (!fs.existsSync(dir)) continue;
        try {
          const watcher = fs.watch(dir, (_event, filename) => {
            const changed = filename?.toString();
            for (const entry of entries) {
              if (!changed || changed === entry.file) entry.notify();
            }
          });
          watcher.on('error', error => {
            observationError = error;
            listener({ type: 'sleep-state' });
          });
          watchers.push(watcher);
        } catch (error) {
          console.warn('[unified-queue] Watch failed:', dir, (error as Error).message);
        }
      }

      let initialSnapshot: Awaited<ReturnType<typeof snapshot>>;
      try {
        initialSnapshot = await snapshot();
      } catch (error) {
        console.error('[unified-queue] Initial snapshot failed:', error);
        yield sse({ type: 'error', error: safeStreamErrorMessage(error, 'Queue snapshot unavailable') });
        return;
      }
      const preInitialDenial = checkStreamAccess();
      if (preInitialDenial) {
        yield sse({ type: 'error', error: preInitialDenial });
        return;
      }
      yield sse({ type: 'snapshot', snapshot: initialSnapshot, timestamp: new Date().toISOString() });

      while (!req.signal?.aborted) {
        const accessDenial = checkStreamAccess();
        if (accessDenial) {
          yield sse({ type: 'error', error: accessDenial });
          return;
        }
        if (observationError) {
          console.error('[unified-queue] Queue watcher failed:', observationError);
          yield sse({ type: 'error', error: 'Queue observation watcher failed' });
          return;
        }
        if (pending.length > 0) {
          const events = pending.splice(0);
          let current: Awaited<ReturnType<typeof snapshot>>;
          try {
            current = await snapshot(events);
          } catch (error) {
            console.error('[unified-queue] Snapshot update failed:', error);
            yield sse({ type: 'error', error: safeStreamErrorMessage(error, 'Queue snapshot unavailable') });
            return;
          }
          const emitDenial = checkStreamAccess();
          if (emitDenial) {
            yield sse({ type: 'error', error: emitDenial });
            return;
          }
          for (const [index, event] of events.entries()) {
            yield sse({
              type: event.type,
              event,
              ...(index === events.length - 1 ? { snapshot: current } : {}),
            });
          }
          continue;
        }
        await new Promise<void>(resolve => {
          const finish = () => {
            clearTimeout(timer);
            req.signal?.removeEventListener('abort', finish);
            resolve();
          };
          const timer = setTimeout(finish, STREAM_HEARTBEAT_MS);
          timer.unref?.();
          wake = finish;
          req.signal?.addEventListener('abort', finish, { once: true });
          if (req.signal?.aborted) finish();
        });
        if (pending.length === 0 && !req.signal?.aborted) {
          const heartbeatDenial = checkStreamAccess();
          if (heartbeatDenial) {
            yield sse({ type: 'error', error: heartbeatDenial });
            return;
          }
          yield ': heartbeat\n\n';
        }
      }
    } finally {
      try { wake?.(); } catch {}
      if (queueSubscribed) {
        try { system.off('queue', listener); } catch {}
      }
      if (triggersSubscribed) {
        try { system.triggers.off('stateChange', triggerListener); } catch {}
      }
      if (modeSubscribed) {
        try { controller.off('modeChanged', operatorListener); } catch {}
      }
      try { unsubscribeAgency?.(); } catch {}
      for (const watcher of watchers) {
        try { watcher.close(); } catch {}
      }
    }
  }

  return { status: 200, stream: stream(), headers };
}

function terminalStreamEvent(task: QueuedTask): string {
  if (task.state === 'completed') return sse({ type: 'queued_task_completed', data: { taskId: task.id } });
  return sse({ type: 'error', data: { message: task.error?.message || task.cancellationReason || `Work ${task.state}` } });
}

export async function handleQueueTaskStream(req: UnifiedRequest): Promise<UnifiedResponse> {
  const access = validateStreamRequest(req);
  if (access.denied) return access.denied;

  const taskId = req.params?.id;
  if (!taskId) return failure('Missing task id', 400);
  const initialTask = getQueueManager().getTask(taskId);
  if (!initialTask || !canReadTask(initialTask, req.user)) return failure('Work item not found', 404);
  const streamTaskId = taskId;
  const sessionId = access.sessionId;

  const headers = {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  };

  if (req.signal?.aborted) {
    return { status: 200, stream: (async function* () {})(), headers };
  }

  async function* stream(): AsyncIterable<string> {
    if (req.signal?.aborted) return;

    const manager = getQueueManager();
    const pending: string[] = [];
    let wake: (() => void) | undefined;
    let subscribed = false;

    const checkStreamAccess = (): string | null => {
      const sessionError = checkSessionValidity(req.user, sessionId);
      if (sessionError) return sessionError;
      return getProfileLockReason(req.user.username);
    };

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

    try {
      if (req.signal?.aborted) return;

      const initialDenial = checkStreamAccess();
      if (initialDenial) {
        yield sse({ type: 'error', error: initialDenial, data: { message: initialDenial } });
        return;
      }

      manager.addEventListener(listener);
      subscribed = true;

      let task = manager.getTask(streamTaskId);
      if (!task) return;
      const replayState = task.state;
      const replay = manager.getOutput(streamTaskId);
      for (const chunk of replay) {
        const replayDenial = checkStreamAccess();
        if (replayDenial) {
          yield sse({ type: 'error', error: replayDenial, data: { message: replayDenial } });
          return;
        }
        yield chunk;
      }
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
        while (pending.length > 0) {
          const emitDenial = checkStreamAccess();
          if (emitDenial) {
            yield sse({ type: 'error', error: emitDenial, data: { message: emitDenial } });
            return;
          }
          yield pending.shift()!;
        }
        task = manager.getTask(streamTaskId);
        if (!task || taskStatus(task) === 'completed' || taskStatus(task) === 'failed') return;
        await new Promise<void>(resolve => {
          const finish = () => {
            clearTimeout(timer);
            req.signal?.removeEventListener('abort', finish);
            resolve();
          };
          const timer = setTimeout(finish, STREAM_HEARTBEAT_MS);
          timer.unref?.();
          wake = finish;
          req.signal?.addEventListener('abort', finish, { once: true });
          if (req.signal?.aborted) finish();
        });
        if (pending.length === 0 && !req.signal?.aborted) {
          const heartbeatDenial = checkStreamAccess();
          if (heartbeatDenial) {
            yield sse({ type: 'error', error: heartbeatDenial, data: { message: heartbeatDenial } });
            return;
          }
          yield ': heartbeat\n\n';
        }
      }
    } finally {
      try { wake?.(); } catch {}
      if (subscribed) {
        try { manager.removeEventListener(listener); } catch {}
      }
    }
  }

  return { status: 200, stream: stream(), headers };
}
