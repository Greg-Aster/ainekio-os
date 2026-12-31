/**
 * Single-ledger work coordinator.
 *
 * Resource lanes limit concurrency. They never own task ordering or lifecycle.
 */

import { randomUUID } from 'node:crypto';
import { agentHandlerId } from './agent-work-catalog.js';
import { assertProfileMemoryAvailable } from '../system/locks.js';
import { canonicalJSON } from '../durable-execution/store.js';
import { decryptLockedTask, recoveredTaskCancellationReason } from './queue-persister.js';
import { getTTSQueueState } from '../tts/delivery-queue.js';
import { discardRobotSpeech } from '../tts/robot-audio.js';
import {
  DEFAULT_HANDLERS,
  DEFAULT_PRIORITIES,
  PRIORITY_VALUES,
  TASK_LANE_MAP,
  WorkCommitUncertainError,
  type LaneConfig,
  type Priority,
  type QueueConfig,
  type QueueEvent,
  type QueueEventListener,
  type QueueState,
  type WorkCognitiveMode,
  type QueuedTask,
  type ResourceLane,
  type ResourceLaneId,
  type TaskInput,
  type TaskType,
  type WorkError,
  type WorkResource,
  type WorkState,
  type BodyLease,
} from './types.js';

const RESOURCE_LANES: ResourceLaneId[] = ['local-llm', 'vector-index', 'remote-llm'];
const TERMINAL_STATES = new Set<WorkState>(['completed', 'failed', 'cancelled', 'expired']);
function bodyOwnerKey(bodyId: string, channel?: BodyLease['channel']): string {
  return channel ? JSON.stringify([bodyId, channel]) : bodyId;
}
const DESIRE_AGENT_HANDLER = 'agent.desire-generator';
const DESIRE_AGENT_INTERNAL_HANDLERS = new Map<string, TaskType>([
  ['agent.desire-planner', 'generic'],
  ['agency.desire-execute', 'desire_execute'],
  ['agency.desire-outcome-review', 'desire_review'],
  ['agency.desire-checkin', 'desire_checkin'],
]);
const DESIRE_AGENT_TASK_TYPES = new Set<TaskType>([
  'desire_generate',
  'desire_execute',
  'desire_review',
  'desire_checkin',
]);
function immutableJSON<T>(value: T): T {
  const freeze = (entry: any): any => {
    if (entry && typeof entry === 'object') {
      Object.values(entry).forEach(freeze);
      Object.freeze(entry);
    }
    return entry;
  };
  return freeze(JSON.parse(JSON.stringify(value)));
}

function protectAdmission(task: QueuedTask): QueuedTask {
  for (const key of ['input', 'metadata', 'durable', 'admissionIdentity', 'admittedRuntimeId'] as const) {
    Object.defineProperty(task, key, {
      value: task[key] === undefined ? undefined : immutableJSON(task[key]),
      enumerable: true, writable: false, configurable: false,
    });
  }
  return task;
}

function isDesireAgentAdmission(input: Pick<TaskInput, 'type' | 'handler' | 'input' | 'metadata'>): boolean {
  const requestedHandler = input.handler || DEFAULT_HANDLERS[input.type];
  const handler = requestedHandler.startsWith('agent.') ? agentHandlerId(requestedHandler.slice('agent.'.length)) : requestedHandler;
  if (handler === DESIRE_AGENT_HANDLER) {
    return requestedHandler === handler && input.type === 'desire_generate' && input.input?.agentId === 'desire-agent';
  }
  const internalTaskType = DESIRE_AGENT_INTERNAL_HANDLERS.get(handler);
  if (internalTaskType) {
    return input.type === internalTaskType
      && input.metadata?.producer === 'desire-agent'
      && input.input?.triggeredBy === 'desire-agent';
  }
  return !DESIRE_AGENT_TASK_TYPES.has(input.type);
}

const DEFAULT_LANE_CONFIGS: Record<ResourceLaneId, LaneConfig & { id: ResourceLaneId; cooldownMs: number }> = {
  'local-llm': {
    id: 'local-llm',
    maxConcurrent: 1,
    cooldownMs: 0,
  },
  'vector-index': {
    id: 'vector-index',
    maxConcurrent: 1,
    cooldownMs: 0,
  },
  'remote-llm': {
    id: 'remote-llm',
    maxConcurrent: 5,
    cooldownMs: 0,
  },
};

export interface QueueManagerOptions extends Partial<QueueConfig> {
  historyLimit?: number;
}

interface CoordinatorSnapshot {
  tasks: Map<string, QueuedTask>;
  terminalOrder: string[];
  idempotency: Array<[string, string]>;
  resources: Array<[WorkResource, ResourceLane]>;
  bodyOwners: Array<[string, BodyLease]>;
  config: QueueConfig | null;
  paused: boolean;
}

export class UnifiedQueueManager {
  private runtimeId: string = randomUUID();
  private recoveryUser?: () => string | null;
  private readonly tasks = new Map<string, QueuedTask>();
  private readonly bodyOwners = new Map<string, BodyLease>();
  private readonly terminalOrder: string[] = [];
  private readonly listeners = new Set<QueueEventListener>();
  private readonly resources = new Map<WorkResource, ResourceLane>();
  private readonly idempotency = new Map<string, string>();
  private config: QueueConfig | null = null;
  private paused = false;
  private historyLimit: number;
  private onQueueChange?: (changedTaskIds: ReadonlySet<string>) => void;
  private readonly changedTaskIds = new Set<string>();
  private committed!: CoordinatorSnapshot;
  private committedIdentity = '';
  private unconfirmedCommit = false;

  constructor(options: QueueManagerOptions = {}) {
    this.historyLimit = Math.max(1, options.historyLimit ?? 200);
    this.initializeResources();
    this.committed = this.snapshot();
    this.committedIdentity = this.snapshotIdentity(this.committed);
    if (options.lanes || options.enabled !== undefined) {
      this.configure(options as QueueConfig);
    }
  }

  /** The server supplies its authenticated session owner; pure ledger users do not own login. */
  configureRecovery(runtimeId: string, user: () => string | null): void {
    this.runtimeId = runtimeId;
    this.recoveryUser = user;
  }

  private recoveryEligible(task: QueuedTask): boolean {
    if (!this.recoveryUser) return true;
    const recovered = task.admittedRuntimeId !== this.runtimeId
      || (task.durable && task.durable.originRuntimeId !== this.runtimeId);
    return !recovered || this.recoveryUser() === task.username;
  }

  private initializeResources(): void {
    for (const laneId of RESOURCE_LANES) {
      this.resources.set(laneId, {
        config: { ...DEFAULT_LANE_CONFIGS[laneId] },
        currentRunning: 0,
      });
    }
  }

  configure(config: QueueConfig): void {
    this.config = config;
    for (const laneId of RESOURCE_LANES) {
      const configured = config.lanes?.[laneId];
      if (!configured) continue;
      const existing = this.resources.get(laneId)!;
      existing.config = {
        ...existing.config,
        ...configured,
        id: laneId,
        maxConcurrent: Math.max(1, configured.maxConcurrent || existing.config.maxConcurrent),
        cooldownMs: Math.max(0, configured.cooldownMs ?? existing.config.cooldownMs),
      };
    }
    this.notifyChange();
  }

  setOnQueueChange(callback: (changedTaskIds: ReadonlySet<string>) => void): void {
    this.onQueueChange = callback;
  }

  addEventListener(listener: QueueEventListener): void {
    this.listeners.add(listener);
  }

  removeEventListener(listener: QueueEventListener): void {
    this.listeners.delete(listener);
  }

  private emit(event: Omit<QueueEvent, 'timestamp'>): void {
    // Lifecycle publication acknowledges a committed mutation. Progress only
    // updates the live stream and is retained by the next lifecycle commit.
    if (event.type !== 'task_output') this.notifyChange();
    const fullEvent: QueueEvent = { ...event, timestamp: new Date().toISOString() };
    for (const listener of this.listeners) {
      try {
        listener(fullEvent);
      } catch (error) {
        console.error('[WorkCoordinator] Listener error:', error);
      }
    }
  }

  private laneFor(resource: WorkResource, type: TaskType): ResourceLaneId {
    if (RESOURCE_LANES.includes(resource as ResourceLaneId)) return resource as ResourceLaneId;
    return TASK_LANE_MAP[type];
  }

  private idempotencyScope(input: Pick<TaskInput, 'username' | 'idempotencyKey' | 'durable'>): string | undefined {
    if (input.durable) return `${input.username}:execution:${input.durable.executionId}:${input.durable.effectId}`;
    return input.idempotencyKey ? `${input.username}:${input.idempotencyKey}` : undefined;
  }

  enqueue(input: TaskInput): QueuedTask {
    return this.admit(input);
  }

  /** Persist non-dispatch at the same identity owner used by ordinary admission. */
  cancelAdmission(input: TaskInput, reason = 'Cancelled'): QueuedTask {
    if (!input.durable) throw new Error('Cancelled admission requires a durable execution reference');
    return this.admit(input, reason);
  }

  private shouldEmitFailureNotice(task: Pick<QueuedTask, 'username'>): boolean {
    const username = task.username?.trim();
    return Boolean(username && username !== 'system' && username !== 'anonymous');
  }

  private hydrateTask(task: QueuedTask): QueuedTask {
    if (typeof task.__encryptedPayload !== 'string') return task;
    const decrypted = decryptLockedTask(task);
    if (!decrypted) return task;
    const hydrated = protectAdmission(decrypted);
    this.tasks.set(task.id, hydrated);
    if (this.committed?.tasks.has(task.id)) {
      const { input, metadata, durable, admissionIdentity, admittedRuntimeId, ...state } = hydrated;
      this.committed.tasks.set(task.id, {
        ...structuredClone(state),
        input,
        metadata,
        durable,
        admissionIdentity,
        admittedRuntimeId,
      });
    }
    return hydrated;
  }

  private pruneIdleResources(now = Date.now()): void {
    const activeResources = new Set<WorkResource>();
    for (const task of this.tasks.values()) {
      if (!TERMINAL_STATES.has(task.state)) activeResources.add(task.resource);
    }
    for (const [key, resource] of this.resources) {
      if (RESOURCE_LANES.includes(key as ResourceLaneId)) continue;
      if (resource.currentRunning > 0 || activeResources.has(key)) continue;
      const cooldownMs = resource.config.cooldownMs ?? 0;
      if (cooldownMs > 0 && resource.lastExecutionAt) {
        const lastAt = new Date(resource.lastExecutionAt).getTime();
        if (Number.isFinite(lastAt) && now - lastAt < cooldownMs) continue;
      }
      this.resources.delete(key);
    }
  }

  private admit(input: TaskInput, cancellationReason?: string): QueuedTask {
    if (this.unconfirmedCommit) this.notifyChange();
    input = immutableJSON(input);
    if (!input.username?.trim()) throw new Error('Work item username is required');
    assertProfileMemoryAvailable(input.username);
    if (!input.type) throw new Error('Work item type is required');
    if (input.notBefore !== undefined && !Number.isFinite(Date.parse(input.notBefore))) {
      throw new Error(`Invalid work item notBefore timestamp: ${input.notBefore}`);
    }
    if (input.deadline !== undefined && !Number.isFinite(Date.parse(input.deadline))) {
      throw new Error(`Invalid work item deadline timestamp: ${input.deadline}`);
    }
    const handler = input.handler || DEFAULT_HANDLERS[input.type];
    const admissionIdentity = input.durable ? canonicalJSON({
      ...input, handler, resource: input.resource || TASK_LANE_MAP[input.type],
      priority: input.priority || DEFAULT_PRIORITIES[input.type], source: input.source || 'system',
    }) : undefined;
    if (!isDesireAgentAdmission(input)) {
      if (handler === DESIRE_AGENT_HANDLER) {
        throw new Error('Desire generation must be admitted as the public Desire Agent');
      }
      throw new Error('Desire lifecycle work must be admitted by the Desire Agent');
    }

    const scope = this.idempotencyScope(input);
    if (input.durable && (!input.durable.executionId || !input.durable.effectId
      || !['resume', 'reconcile'].includes(input.durable.recovery))) {
      throw new Error('Durable work requires an execution, effect, and recovery contract');
    }
    if (scope) {
      const existingId = this.idempotency.get(scope);
      const rawExisting = existingId ? this.tasks.get(existingId) : undefined;
      const existing = rawExisting ? this.hydrateTask(rawExisting) : undefined;
      if (existing && (input.durable || !TERMINAL_STATES.has(existing.state))) {
        if (input.durable && existing.admissionIdentity !== admissionIdentity) {
          throw new Error(`Durable admission conflict: ${input.durable.effectId}`);
        }
        if (cancellationReason !== undefined && existing.state === 'queued' && !existing.startedAt && !existing.bodyLease) {
          const event = this.applyCancellation(existing, cancellationReason);
          this.notifyChange();
          if (event?.type === 'task_cancelled') this.discardUnstartedSpeechArtifact(existing);
          if (event) this.emit(event);
          return existing;
        }
        // A previous attempt may have failed while persisting admission.
        this.notifyChange();
        return existing;
      }
      this.idempotency.delete(scope);
    }

    const createdAt = new Date().toISOString();
    if (handler === 'tts.robot-speech' && typeof input.input.generation === 'number'
      && input.input.generation !== getTTSQueueState(input.username).generation) {
      cancellationReason ??= 'Speech belongs to an interrupted user turn';
    }
    if (input.type === 'environment_command' && input.input.type === 'speak') {
      const requestId = input.input.metadata?.speechRequestId;
      const renderer = requestId && [...this.tasks.values()].find(task => task.username === input.username
        && task.handler === 'tts.robot-speech' && task.input.requestId === requestId);
      const interrupted = requestId && [...this.tasks.values()].find(task => task.username === input.username
        && task.type === 'environment_command' && task.input.sessionId === input.input.sessionId
        && task.input.metadata?.speechRequestId === requestId && (task.cancellationRequestedAt || task.state === 'cancelled'));
      if (renderer && (renderer.cancellationRequestedAt || renderer.state === 'cancelled') || interrupted) {
        cancellationReason ??= 'Speech replaced';
      }
    }
    const resource = input.resource || TASK_LANE_MAP[input.type];
    const resourceLane = this.laneFor(resource, input.type);
    const maxAttempts = input.type === 'user_message'
      || input.type === 'desire_execute'
      || input.type === 'desire_review'
      ? 1
      : Math.max(
          1,
          input.maxAttempts
            ?? this.config?.execution?.maxAttempts
            ?? 3,
        );

    const task: QueuedTask = {
      id: `task-${Date.now()}-${randomUUID().slice(0, 8)}`,
      admittedRuntimeId: this.runtimeId,
      type: input.type,
      handler,
      state: cancellationReason !== undefined ? 'cancelled' : 'queued',
      priority: input.priority || DEFAULT_PRIORITIES[input.type],
      source: input.source || 'system',
      username: input.username,
      cognitiveMode: input.cognitiveMode,
      originatingCognitiveMode: input.originatingCognitiveMode,
      resource,
      createdAt,
      ...(cancellationReason !== undefined ? { cancellationReason, completedAt: createdAt } : {}),
      notBefore: input.notBefore,
      deadline: input.deadline,
      parentTaskId: input.parentTaskId,
      correlationId: input.correlationId,
      idempotencyKey: input.idempotencyKey,
      durable: input.durable,
      admissionIdentity,
      attempt: 0,
      maxAttempts,
      input: input.input,
      metadata: input.metadata,
    };

    protectAdmission(task);
    this.tasks.set(task.id, task);
    this.changedTaskIds.add(task.id);
    if (scope) this.idempotency.set(scope, task.id);
    const cancellationEvents: Omit<QueueEvent, 'timestamp'>[] = [];
    if (cancellationReason !== undefined) this.addTerminal(task);
    else cancellationEvents.push(...this.supersedePendingDisplay(task));
    if (cancellationReason === undefined && (task.handler === 'tts.robot-speech'
      || task.type === 'environment_command' && task.input.type === 'speak' && task.input.metadata?.speechRequestId)) {
      cancellationEvents.push(...this.applySpeechInterruption(task.username, 'Replaced by newer speech', task));
    }
    if (cancellationReason === undefined && task.type === 'environment_command' && task.input.type === 'stop') {
      for (const prior of [...this.tasks.values()]) {
        if (prior.type === 'environment_command' && prior.input.sessionId === task.input.sessionId
          && prior.input.type !== 'stop' && ['queued', 'waiting'].includes(prior.state)) {
          const event = this.applyCancellation(prior, 'Superseded by semantic stop');
          if (event) cancellationEvents.push(event);
        }
      }
    }
    // Stop admission and supersession are one ledger transition. Publishing a
    // partial cancellation set could let old queued motion run after the stop.
    this.notifyChange();
    if (cancellationReason !== undefined) this.discardUnstartedSpeechArtifact(task);
    for (const event of cancellationEvents) {
      if (event.type === 'task_cancelled' && event.taskId) {
        this.discardUnstartedSpeechArtifact(this.tasks.get(event.taskId));
      }
      this.emit(event);
    }
    this.emit({
      type: cancellationReason !== undefined ? 'task_cancelled' : 'task_enqueued',
      taskId: task.id,
      lane: resourceLane,
      details: { type: task.type, handler: task.handler, priority: task.priority, source: task.source },
    });
    return task;
  }

  private supersedePendingDisplay(next: QueuedTask, candidates?: Iterable<QueuedTask>): Omit<QueueEvent, 'timestamp'>[] {
    if (next.state !== 'queued' || next.type !== 'environment_command' || next.input.type !== 'faceExpression') return [];
    const events: Omit<QueueEvent, 'timestamp'>[] = [];
    for (const prior of candidates ?? this.tasks.values()) {
      if (prior.id === next.id) break;
      if (prior.state !== 'queued' || prior.startedAt || prior.bodyLease
        || prior.type !== 'environment_command' || prior.input.type !== 'faceExpression'
        || prior.input.sessionId !== next.input.sessionId || prior.input.displayRelease === true) continue;
      const replaced = next.input.displayRelease === true
        ? Boolean(next.input.displayToken && next.input.displayToken === prior.input.displayToken
          && (!next.input.displayIfToken || next.input.displayIfToken === next.input.displayToken))
        : !next.input.displayIfToken
          && (next.input.displayBackground === true) === (prior.input.displayBackground === true);
      if (replaced) {
        const event = this.applyCancellation(prior, `Superseded by display update ${next.id}`);
        if (event) events.push(event);
      }
    }
    return events;
  }

  private sortTasks(tasks: QueuedTask[]): QueuedTask[] {
    // Stable sort retains durable admission order for equal timestamps. Random
    // work IDs must not place a display release before the expression it clears.
    return tasks.sort((left, right) =>
      PRIORITY_VALUES[left.priority] - PRIORITY_VALUES[right.priority]
      || new Date(left.createdAt).getTime() - new Date(right.createdAt).getTime());
  }

  private isInteractiveChatHandler(handler?: string): boolean {
    return handler === 'chat.persona.stream' || handler === 'chat.persona';
  }

  private sharesLocalLlmLane(task: Pick<QueuedTask, 'handler' | 'resource'>): boolean {
    return (task.handler === 'graph.resume' || task.handler === 'environment.conversation')
      && task.resource !== 'local-llm';
  }

  private capacityFor(task: QueuedTask): ResourceLane {
    let resource = this.resources.get(task.resource);
    if (!resource) {
      resource = {
        config: { id: this.laneFor(task.resource, task.type), maxConcurrent: 1, cooldownMs: 0 },
        currentRunning: 0,
      };
      this.resources.set(task.resource, resource);
    }
    return resource;
  }

  private isResourceAvailable(task: QueuedTask, now = Date.now()): boolean {
    const resource = this.capacityFor(task);
    if (resource.currentRunning >= resource.config.maxConcurrent) return false;
    if (this.sharesLocalLlmLane(task)) {
      const llmLane = this.resources.get('local-llm')!;
      if (llmLane.currentRunning >= llmLane.config.maxConcurrent) return false;
      if (llmLane.lastExecutionAt && llmLane.config.cooldownMs > 0) {
        if (now - new Date(llmLane.lastExecutionAt).getTime() < llmLane.config.cooldownMs) return false;
      }
    }
    if (
      task.handler !== 'chat.persona.stream'
      && (this.laneFor(task.resource, task.type) === 'local-llm' || this.sharesLocalLlmLane(task))
    ) {
      const yieldsToInteractive = [...this.tasks.values()].some(other =>
        other.id !== task.id
        && other.state === 'queued'
        && other.handler === 'chat.persona.stream'
        && !other.cancellationRequestedAt
        && PRIORITY_VALUES[other.priority] < PRIORITY_VALUES[task.priority]);
      if (yieldsToInteractive) return false;
    }
    // Initial graph work can still be running when its first feedback arrives.
    // Its attached execution owns the same writer as subsequent resume jobs.
    const executionId = task.handler === 'graph.resume' ? task.durable?.executionId ?? task.input?.executionId : undefined;
    if (executionId && [...this.tasks.values()].some(other => other.id !== task.id
      && other.state === 'leased' && other.activeGraphExecutionId === executionId)) return false;
    if (task.type === 'environment_command' && task.input?.type !== 'stop') {
      const bodyId = task.input?.sessionId;
      const channel = task.input?.type === 'speak' ? 'speech' : task.input?.type === 'faceExpression' ? 'display' : undefined;
      const sharesBodyOwner = task.input?.type === 'captureImage' || Boolean(task.input?.movementUpdate);
      if ([...this.tasks.values()].some(other => other.id !== task.id && !TERMINAL_STATES.has(other.state)
        && !(channel === 'speech' && other.input.type === 'speak' && other.cancellationRequestedAt)
        && ((other.bodyLease?.bodyId === bodyId && other.bodyLease?.channel === channel && !(sharesBodyOwner && task.durable
          && other.bodyLease?.executionId === task.durable.executionId))
          || (other.type === 'environment_command' && other.input?.sessionId === bodyId && other.input?.type === 'stop'
            && this.recoveryEligible(other))))) return false;
    }
    if (resource.lastExecutionAt && resource.config.cooldownMs > 0) {
      return now - new Date(resource.lastExecutionAt).getTime() >= resource.config.cooldownMs;
    }
    return true;
  }

  private reconcileTimeBounds(now = Date.now()): void {
    for (const task of this.tasks.values()) {
      if ((task.state !== 'queued' && task.state !== 'waiting') || !task.deadline || task.bodyLease) continue;
      if (new Date(task.deadline).getTime() <= now) this.expire(task.id);
    }
    this.pruneIdleResources(now);
  }

  getNextExecutable(canHandle?: (task: QueuedTask) => boolean): QueuedTask | null {
    if (this.unconfirmedCommit) this.notifyChange();
    if (this.paused) return null;
    const now = Date.now();
    this.reconcileTimeBounds(now);
    const candidates = this.sortTasks([...this.tasks.values()].map(task => this.hydrateTask(task)).filter(task => {
      if (task.state !== 'queued') return false;
      if (typeof task.__encryptedPayload === 'string') return false;
      if (!this.recoveryEligible(task)) return false;
      if (task.cancellationRequestedAt) return false;
      if (task.notBefore && new Date(task.notBefore).getTime() > now) return false;
      if (!this.isResourceAvailable(task, now)) return false;
      return canHandle ? canHandle(task) : true;
    }));
    return candidates[0] || null;
  }

  claim(taskId: string, leaseOwner = 'execution-engine'): QueuedTask | null {
    if (this.unconfirmedCommit) this.notifyChange();
    const rawTask = this.tasks.get(taskId);
    const task = rawTask ? this.hydrateTask(rawTask) : undefined;
    if (!task || task.state !== 'queued' || task.cancellationRequestedAt || this.paused) return null;
    if (typeof task.__encryptedPayload === 'string') return null;
    if (!this.recoveryEligible(task)) return null;
    const now = Date.now();
    if (task.notBefore && new Date(task.notBefore).getTime() > now) return null;
    if (task.deadline && new Date(task.deadline).getTime() <= now) {
      this.expire(task.id);
      return null;
    }
    if (!this.isResourceAvailable(task, now)) return null;

    this.changedTaskIds.add(task.id);
    task.state = 'leased';
    task.leaseOwner = leaseOwner;
    task.startedAt = new Date(now).toISOString();
    if (task.type === 'environment_command') {
      const bodyId = String(task.input.sessionId);
      const channel = task.input.type === 'speak' ? 'speech' : task.input.type === 'faceExpression' ? 'display' : undefined;
      const ownerKey = bodyOwnerKey(bodyId, channel);
      const current = this.bodyOwners.get(ownerKey);
      const sharedBodyOwner = (task.input.type === 'captureImage' || task.input.movementUpdate) && current
        && task.durable?.executionId === current.executionId;
      task.bodyLease = sharedBodyOwner ? current : Object.freeze({ bodyId, executionId: task.durable?.executionId ?? task.id,
        generation: (current?.generation ?? 0) + 1, ...(channel ? { channel } : {}) });
      this.bodyOwners.set(ownerKey, task.bodyLease);
    }
    this.capacityFor(task).currentRunning += 1;
    if (this.sharesLocalLlmLane(task)) {
      this.resources.get('local-llm')!.currentRunning += 1;
    }
    this.notifyChange();
    this.emit({
      type: 'task_started',
      taskId: task.id,
      lane: this.laneFor(task.resource, task.type),
      details: { type: task.type, handler: task.handler, attempt: task.attempt },
    });
    return task;
  }

  hasCurrentBodyLease(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    const lease = task?.bodyLease;
    const current = lease && this.bodyOwners.get(bodyOwnerKey(lease.bodyId, lease.channel));
    return !this.unconfirmedCommit && Boolean(lease && current
      && lease.generation === current.generation && lease.executionId === current.executionId);
  }

  /**
   * Reserves single-slot `local-llm` capacity ONLY for the bounded duration of
   * `fn()` (e.g. Big Brother's post-CLI persona result synthesis), without
   * holding `local-llm` while external tool processes are running.
   */
  async withLocalLlmCapacity<T>(
    fn: () => Promise<T>,
    options?: { signal?: AbortSignal; priority?: Priority },
  ): Promise<T> {
    const signal = options?.signal;
    const effectivePriority: Priority = options?.priority ?? 'high';
    const checkAvailability = (now = Date.now()): { ok: true } | { ok: false; cooldownWaitMs?: number } => {
      if (this.paused) return { ok: false };
      const llmLane = this.resources.get('local-llm')!;
      if (llmLane.currentRunning >= llmLane.config.maxConcurrent) return { ok: false };
      if (llmLane.lastExecutionAt && llmLane.config.cooldownMs > 0) {
        const elapsed = now - new Date(llmLane.lastExecutionAt).getTime();
        if (elapsed < llmLane.config.cooldownMs) {
          return { ok: false, cooldownWaitMs: Math.max(1, llmLane.config.cooldownMs - elapsed) };
        }
      }
      const higherPriorityQueued = [...this.tasks.values()].some(other =>
        other.state === 'queued'
        && !other.cancellationRequestedAt
        && (
          this.isInteractiveChatHandler(other.handler)
          || this.laneFor(other.resource, other.type) === 'local-llm'
          || this.sharesLocalLlmLane(other)
        )
        && PRIORITY_VALUES[other.priority] < PRIORITY_VALUES[effectivePriority]);
      return higherPriorityQueued ? { ok: false } : { ok: true };
    };

    while (true) {
      signal?.throwIfAborted();
      const avail = checkAvailability();
      if (avail.ok) break;
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const cleanup = () => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          this.removeEventListener(onEvent);
          signal?.removeEventListener('abort', onAbort);
        };
        const onEvent = () => {
          if (checkAvailability().ok) {
            cleanup();
            resolve();
          }
        };
        const onAbort = () => {
          cleanup();
          reject(signal?.reason instanceof Error ? signal.reason : new DOMException('Aborted', 'AbortError'));
        };
        this.addEventListener(onEvent);
        signal?.addEventListener('abort', onAbort, { once: true });
        if (avail.cooldownWaitMs !== undefined) {
          timer = setTimeout(() => { cleanup(); resolve(); }, avail.cooldownWaitMs);
          timer.unref?.();
        }
        if (signal?.aborted) onAbort();
      });
    }

    const llmLane = this.resources.get('local-llm')!;
    llmLane.currentRunning += 1;
    this.emit({ type: 'lane_blocked', lane: 'local-llm' });
    try {
      return await fn();
    } finally {
      const releaseLane = this.resources.get('local-llm');
      if (releaseLane) {
        releaseLane.currentRunning = Math.max(0, releaseLane.currentRunning - 1);
        releaseLane.lastExecutionAt = new Date().toISOString();
      }
      this.emit({ type: 'lane_unblocked', lane: 'local-llm' });
    }
  }

  assertBodyLease(taskId: string): BodyLease {
    const task = this.tasks.get(taskId);
    if (!this.hasCurrentBodyLease(taskId)) throw new Error('Stale body ownership');
    if (task?.cancellationRequestedAt || task?.state === 'cancelled') throw new Error('Body work was cancelled');
    return task!.bodyLease!;
  }

  private releaseCapacity(task: QueuedTask): void {
    const nowIso = new Date().toISOString();
    const resource = this.capacityFor(task);
    resource.currentRunning = Math.max(0, resource.currentRunning - 1);
    resource.lastExecutionAt = nowIso;
    if (this.sharesLocalLlmLane(task)) {
      const llmLane = this.resources.get('local-llm')!;
      llmLane.currentRunning = Math.max(0, llmLane.currentRunning - 1);
      llmLane.lastExecutionAt = nowIso;
    }
    task.leaseOwner = undefined;
    task.activeGraphExecutionId = undefined;
  }

  private normalizeError(error: string | WorkError | undefined, fallbackCode: string, retryable = false): WorkError | undefined {
    if (!error) return undefined;
    if (typeof error !== 'string') return error;
    return { code: fallbackCode, message: error, retryable };
  }

  private addTerminal(task: QueuedTask): void {
    if (!this.terminalOrder.includes(task.id)) this.terminalOrder.unshift(task.id);
    const scope = this.idempotencyScope(task);
    if (!task.durable && scope && this.idempotency.get(scope) === task.id) this.idempotency.delete(scope);
    while (this.terminalOrder.length > this.historyLimit) {
      let index = this.terminalOrder.length - 1;
      while (index >= 0 && this.tasks.get(this.terminalOrder[index])?.failureNoticePending) index -= 1;
      if (index < 0) break;
      const [removedId] = this.terminalOrder.splice(index, 1);
      const removed = this.tasks.get(removedId);
      if (removed && (!removed.durable || removed.resultDelivered)) this.forgetTask(removed);
    }
    this.pruneIdleResources();
  }

  private forgetTask(task: QueuedTask): void {
    const scope = this.idempotencyScope(task);
    if (scope && this.idempotency.get(scope) === task.id) this.idempotency.delete(scope);
    this.tasks.delete(task.id);
    const index = this.terminalOrder.indexOf(task.id);
    if (index >= 0) this.terminalOrder.splice(index, 1);
    this.pruneIdleResources();
  }

  /** Called after the existing execution owner commits the correlated result. */
  acknowledgeResult(taskId: string): void {
    const task = this.tasks.get(taskId);
    if (!task?.durable || !TERMINAL_STATES.has(task.state) || task.resultDelivered) return;
    this.changedTaskIds.add(task.id);
    task.resultDelivered = true;
    if (!task.failureNoticePending && !this.terminalOrder.includes(task.id)) this.forgetTask(task);
    this.notifyChange();
  }

  complete(
    taskId: string,
    success: boolean,
    resultOrError?: Record<string, any> | string | WorkError,
  ): void {
    const task = this.tasks.get(taskId);
    if (!task || !['leased', 'waiting'].includes(task.state)) return;
    this.changedTaskIds.add(task.id);
    if (task.state === 'leased') this.releaseCapacity(task);
    task.state = success ? 'completed' : 'failed';
    task.completedAt = new Date().toISOString();
    if (success && resultOrError && typeof resultOrError !== 'string' && !('message' in resultOrError && 'retryable' in resultOrError)) {
      task.result = resultOrError;
      task.error = undefined;
    } else if (!success) {
      task.error = this.normalizeError(resultOrError as string | WorkError | undefined, 'execution_failed');
      if (this.shouldEmitFailureNotice(task)) task.failureNoticePending = true;
    }
    this.addTerminal(task);
    this.notifyChange();
    this.emit({
      type: success ? 'task_completed' : 'task_failed',
      taskId,
      lane: this.laneFor(task.resource, task.type),
      details: { type: task.type, handler: task.handler, error: task.error },
    });
  }

  requeue(task: QueuedTask, error?: string | WorkError): boolean {
    const current = this.tasks.get(task.id);
    if (!current || current.state !== 'leased') return false;
    this.changedTaskIds.add(current.id);
    const failure = this.normalizeError(error, 'execution_failed', true);
    if (current.type === 'environment_command' && current.input.type === 'faceExpression') {
      this.complete(current.id, false, { ...(failure ?? { code: 'outcome_unknown',
        message: 'Display delivery interrupted; displayed outcome is unknown' }), retryable: false });
      return false;
    }
    if (current.bodyLease || failure?.code === 'outcome_unknown') {
      current.error = failure?.code === 'outcome_unknown' ? failure
        : { code: 'outcome_unknown', message: 'Interrupted physical action requires a correlated result or reconciliation', retryable: false };
      this.wait(current.id, 'outcome_unknown');
      return false;
    }
    if (current.cancellationRequestedAt) {
      this.acknowledgeCancellation(current.id);
      return false;
    }
    if (current.durable?.recovery === 'reconcile') {
      // A reported handler failure is known. Publish it to the parent; do not
      // automatically replay a non-replayable effect or invent uncertainty.
      this.complete(current.id, false, { ...(failure ?? { code: 'execution_failed', message: 'Handler failed' }), retryable: false });
      return false;
    }
    if (failure?.retryable === false) {
      this.complete(current.id, false, failure);
      return false;
    }
    if (current.type === 'user_message'
      || current.type === 'desire_execute'
      || current.type === 'desire_review') current.maxAttempts = 1;
    this.releaseCapacity(current);
    current.attempt += 1;
    if (current.attempt >= current.maxAttempts) {
      current.state = 'failed';
      current.completedAt = new Date().toISOString();
      const exhausted = this.normalizeError(error || 'Maximum attempts exhausted', 'attempts_exhausted');
      current.error = exhausted && { ...exhausted, retryable: false };
      if (this.shouldEmitFailureNotice(current)) current.failureNoticePending = true;
      this.addTerminal(current);
      this.emit({ type: 'task_failed', taskId: current.id, lane: this.laneFor(current.resource, current.type), details: { error: current.error } });
      return false;
    }

    current.state = 'queued';
    current.startedAt = undefined;
    current.error = this.normalizeError(error, 'retryable_failure', true);
    this.emit({
      type: 'task_retried',
      taskId: current.id,
      lane: this.laneFor(current.resource, current.type),
      details: { attempt: current.attempt, maxAttempts: current.maxAttempts },
    });
    return true;
  }

  /** Relinquish a transport lease for replayable, pre-admitted delivery. Not a handler retry. */
  releaseForRedelivery(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task || !['leased', 'waiting'].includes(task.state)) return false;
    if (task.cancellationRequestedAt) {
      this.acknowledgeCancellation(taskId);
      return false;
    }
    this.changedTaskIds.add(taskId);
    if (task.state === 'leased') this.releaseCapacity(task);
    if (task.type === 'environment_command' && task.bodyLease) {
      const ownerKey = bodyOwnerKey(task.bodyLease.bodyId, task.bodyLease.channel);
      const current = this.bodyOwners.get(ownerKey);
      if (current?.generation === task.bodyLease.generation && current?.executionId === task.bodyLease.executionId) {
        this.bodyOwners.delete(ownerKey);
      }
      task.bodyLease = undefined;
    }
    task.state = 'queued';
    task.startedAt = undefined;
    task.waitingReason = undefined;
    task.wakeAt = undefined;
    this.notifyChange();
    return true;
  }

  wait(taskId: string, reason: string, wakeAt?: string): QueuedTask | null {
    const task = this.tasks.get(taskId);
    if (!task || (task.state !== 'queued' && task.state !== 'leased')) return null;
    this.changedTaskIds.add(task.id);
    if (task.state === 'leased') this.releaseCapacity(task);
    task.state = 'waiting';
    task.waitingReason = reason;
    task.wakeAt = wakeAt;
    task.notBefore = wakeAt || task.notBefore;
    const interruption = this.reconcileInterruptedSpeech(task);
    this.emit({ type: 'task_waiting', taskId, lane: this.laneFor(task.resource, task.type), details: { reason, wakeAt } });
    for (const event of interruption) this.emit(event);
    for (const event of interruption) {
      if (event.type === 'task_cancelled' && event.taskId) {
        this.discardUnstartedSpeechArtifact(this.tasks.get(event.taskId));
      }
    }
    return task;
  }

  releaseWaiting(now = Date.now()): number {
    let released = 0;
    for (const task of this.tasks.values()) {
      if (task.bodyLease || task.state !== 'waiting' || !task.wakeAt || new Date(task.wakeAt).getTime() > now) continue;
      this.changedTaskIds.add(task.id);
      task.state = 'queued';
      task.waitingReason = undefined;
      task.wakeAt = undefined;
      task.notBefore = undefined;
      released += 1;
    }
    if (released > 0) this.notifyChange();
    return released;
  }

  cancel(taskId: string, reason = 'Cancelled'): QueuedTask | null {
    const task = this.tasks.get(taskId);
    if (!task || TERMINAL_STATES.has(task.state)) return null;
    const event = this.applyCancellation(task, reason);
    if (event) {
      this.notifyChange();
      if (event.type === 'task_cancelled') this.discardUnstartedSpeechArtifact(task);
      this.emit(event);
    }
    return task;
  }

  interruptSpeech(username: string, reason: string): void {
    const events = this.applySpeechInterruption(username, reason);
    if (!events.length) return;
    this.notifyChange();
    for (const event of events) {
      if (event.type === 'task_cancelled' && event.taskId) {
        this.discardUnstartedSpeechArtifact(this.tasks.get(event.taskId));
      }
      this.emit(event);
    }
  }

  private discardUnstartedSpeechArtifact(task: QueuedTask | undefined): void {
    if (
      !task
      || task.type !== 'environment_command'
      || task.input?.type !== 'speak'
      || task.startedAt
      || task.bodyLease
      || typeof task.input.speechArtifactId !== 'string'
      || !/^speech-[a-zA-Z0-9-]{1,96}$/.test(task.input.speechArtifactId)
    ) {
      return;
    }
    try {
      discardRobotSpeech(task.input.speechArtifactId);
    } catch {
      // Best-effort spool cleanup after ledger commit.
    }
  }

  private isInnerSpeechTask(task: QueuedTask | undefined): boolean {
    if (!task) return false;
    if (task.handler === 'tts.robot-speech') return task.input?.mode === 'inner';
    return task.type === 'environment_command'
      && task.input?.type === 'speak'
      && task.input?.metadata?.speechMode === 'inner';
  }

  private speechRequestId(task: QueuedTask | undefined): string | undefined {
    const raw = task?.input?.requestId ?? task?.input?.metadata?.speechRequestId;
    return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
  }

  private applySpeechInterruption(username: string, reason: string, replacement?: QueuedTask): Omit<QueueEvent, 'timestamp'>[] {
    const events: Omit<QueueEvent, 'timestamp'>[] = [];
    if (replacement && this.isInnerSpeechTask(replacement)) {
      // Dev inner thoughts never interrupt outward conversation speech or chop an
      // actively playing inner utterance mid-sentence, but supersede completely
      // unstarted stale inner requests on the same session so fast reasoning loops
      // always speak the latest thought next instead of building an unbounded backlog.
      const replacementReqId = this.speechRequestId(replacement);
      const startedReqIds = new Set<string>();
      for (const task of this.tasks.values()) {
        if (task.username !== username || task.input?.sessionId !== replacement.input?.sessionId) continue;
        if (!this.isInnerSpeechTask(task)) continue;
        const reqId = this.speechRequestId(task);
        if (!reqId) continue;
        const playbackOrRenderStarted = Boolean(
          task.startedAt
          || task.bodyLease
          || task.state === 'leased'
          || task.state === 'waiting'
          || (task.type === 'environment_command' && task.input?.type === 'speak' && task.state === 'completed'),
        );
        if (playbackOrRenderStarted) {
          startedReqIds.add(reqId);
        }
      }
      for (const prior of this.tasks.values()) {
        if (prior === replacement || prior.username !== username || TERMINAL_STATES.has(prior.state)) continue;
        if (!this.isInnerSpeechTask(prior)) continue;
        if (prior.input?.sessionId !== replacement.input?.sessionId) continue;
        const priorReqId = this.speechRequestId(prior);
        if (priorReqId && replacementReqId && priorReqId === replacementReqId) continue;
        if (prior.state !== 'queued' || prior.startedAt || prior.bodyLease) continue;
        if (priorReqId && startedReqIds.has(priorReqId)) continue;
        const event = this.applyCancellation(prior, 'Superseded by newer inner thought');
        if (event) events.push(event);
      }
      return events;
    }
    for (const prior of this.tasks.values()) {
      if (prior === replacement || prior.username !== username || TERMINAL_STATES.has(prior.state)) continue;
      if (prior.handler !== 'tts.robot-speech' && !(prior.type === 'environment_command' && prior.input.type === 'speak')) continue;
      if (replacement && (prior.input.sessionId !== replacement.input.sessionId
        || (prior.input.requestId ?? prior.input.metadata?.speechRequestId)
          === (replacement.input.requestId ?? replacement.input.metadata?.speechRequestId))) continue;
      if (
        replacement?.durable?.executionId
        && prior.durable?.executionId === replacement.durable.executionId
      ) {
        // Sequential utterances emitted across steps of the same execution queue
        // in FIFO order on the serial render/speaker lanes instead of self-aborting.
        continue;
      }
      const event = this.applyCancellation(prior, reason);
      if (event) events.push(event);
    }
    return events;
  }

  hasActiveSpeechWork(username: string): boolean {
    for (const task of this.tasks.values()) {
      if (task.username !== username || TERMINAL_STATES.has(task.state) || task.cancellationRequestedAt) continue;
      if (task.handler === 'tts.robot-speech' && task.input?.mode !== 'inner') return true;
      if (task.type === 'environment_command' && task.input?.type === 'speak') return true;
    }
    return false;
  }

  private reconcileInterruptedSpeech(task: QueuedTask): Omit<QueueEvent, 'timestamp'>[] {
    if (task.type !== 'environment_command' || task.input.type !== 'speak' || task.state !== 'waiting'
      || !task.waitingReason?.startsWith('outcome_unknown')) return [];
    const events: Omit<QueueEvent, 'timestamp'>[] = [];
    const requestId = task.input.metadata?.speechRequestId;
    for (const prior of this.tasks.values()) {
      if (TERMINAL_STATES.has(prior.state) || prior.username !== task.username || prior.input.sessionId !== task.input.sessionId) continue;
      if (prior !== task && !(requestId && (prior.handler === 'tts.robot-speech' && prior.input.requestId === requestId
        || prior.input.type === 'speak' && prior.input.metadata?.speechRequestId === requestId))) continue;
      const event = this.applyCancellation(prior, 'Interrupted robot speech delivery');
      if (event) events.push(event);
    }
    return events;
  }

  private applyCancellation(task: QueuedTask, reason: string): Omit<QueueEvent, 'timestamp'> | null {
    if (task.state === 'leased' || (task.state === 'waiting' && task.bodyLease)) {
      if (task.cancellationRequestedAt) return null;
      this.changedTaskIds.add(task.id);
      task.cancellationRequestedAt = new Date().toISOString();
      task.cancellationReason = reason;
      if (task.type === 'environment_command' && task.input.type === 'speak' && task.state === 'leased') {
        this.releaseCapacity(task);
        task.state = 'waiting';
        task.waitingReason = 'speech_interrupted';
      }
      return { type: 'task_cancel_requested', taskId: task.id, lane: this.laneFor(task.resource, task.type), details: { reason } };
    }
    this.changedTaskIds.add(task.id);
    task.state = 'cancelled';
    task.cancellationReason = reason;
    task.completedAt = new Date().toISOString();
    this.addTerminal(task);
    return { type: 'task_cancelled', taskId: task.id, lane: this.laneFor(task.resource, task.type), details: { reason } };
  }

  acknowledgeCancellation(taskId: string, result?: Record<string, any>): QueuedTask | null {
    const task = this.tasks.get(taskId);
    if (!task || !['leased', 'waiting'].includes(task.state) || !task.cancellationRequestedAt) return null;
    this.changedTaskIds.add(task.id);
    if (task.state === 'leased') this.releaseCapacity(task);
    task.state = 'cancelled';
    if (result) task.result = result;
    task.completedAt = new Date().toISOString();
    this.addTerminal(task);
    this.notifyChange();
    this.emit({ type: 'task_cancelled', taskId, lane: this.laneFor(task.resource, task.type), details: { reason: task.cancellationReason } });
    return task;
  }

  expire(taskId: string): QueuedTask | null {
    const task = this.tasks.get(taskId);
    if (!task || task.bodyLease || (task.state !== 'queued' && task.state !== 'waiting')) return null;
    this.changedTaskIds.add(task.id);
    task.state = 'expired';
    task.completedAt = new Date().toISOString();
    task.error = { code: 'deadline_expired', message: 'Work deadline expired before execution', retryable: false };
    this.addTerminal(task);
    this.emit({ type: 'task_expired', taskId, lane: this.laneFor(task.resource, task.type), details: { deadline: task.deadline } });
    this.discardUnstartedSpeechArtifact(task);
    return task;
  }

  appendOutput(taskId: string, chunk: string): void {
    const task = this.tasks.get(taskId);
    if (!task) return;
    this.changedTaskIds.add(task.id);
    task.output ||= [];
    task.output.push(chunk);
    this.emit({ type: 'task_output', taskId, lane: this.laneFor(task.resource, task.type), details: { chunk } });
    // Progress is live stream data, not a work-state transition. Reconnecting
    // clients read this replay buffer; the next lifecycle commit retains it.
  }

  getOutput(taskId: string): string[] {
    const task = this.tasks.get(taskId);
    return [...((task ? this.hydrateTask(task) : undefined)?.output || [])];
  }

  /**
   * Claims critical-priority `local-llm` capacity for an interactive HTTP/SSE graph turn
   * (`persona-chat` / `execute-graph-stream`), queueing ahead of background/autonomy work
   * if `local-llm` is currently occupied and releasing deterministically when settled.
   */
  async acquireInteractiveLease(params: {
    username: string;
    sessionId?: string;
    mode?: string;
    cognitiveMode?: WorkCognitiveMode;
    signal?: AbortSignal;
  }): Promise<{
    task: QueuedTask;
    attachExecution: (executionId: string) => () => void;
    release: (success: boolean, error?: string | WorkError) => void;
  }> {
    if (params.signal?.aborted) {
      throw new DOMException('Interactive request aborted before queue admission', 'AbortError');
    }
    const admitted = this.enqueue({
      type: 'user_message',
      handler: 'chat.persona.stream',
      priority: 'critical',
      source: 'user',
      resource: 'local-llm',
      username: params.username?.trim() || 'anonymous',
      cognitiveMode: params.cognitiveMode,
      maxAttempts: 1,
      input: {
        ...(params.sessionId ? { sessionId: params.sessionId } : {}),
        ...(params.mode ? { mode: params.mode } : {}),
        usesLLM: true,
      },
    });

    let settled = false;
    const finalize = (success: boolean, error?: string | WorkError) => {
      if (settled) return;
      settled = true;
      const current = this.tasks.get(admitted.id);
      if (!current || TERMINAL_STATES.has(current.state)) return;
      if (current.cancellationRequestedAt) {
        this.acknowledgeCancellation(admitted.id);
      } else if (current.state === 'leased') {
        this.complete(admitted.id, success, error);
      } else {
        this.cancel(admitted.id, typeof error === 'string' ? error : 'Interactive stream closed');
      }
    };

    const immediate = this.claim(admitted.id, 'interactive-stream');
    if (immediate) {
      return {
        task: immediate,
        attachExecution: executionId => this.attachExecution(immediate.id, executionId),
        release: finalize,
      };
    }

    const leased = await new Promise<QueuedTask>((resolve, reject) => {
      let done = false;
      const cleanup = () => {
        if (done) return;
        done = true;
        clearInterval(pollTimer);
        this.removeEventListener(onEvent);
        params.signal?.removeEventListener('abort', onAbort);
      };
      const tryClaim = () => {
        if (done) return;
        const current = this.tasks.get(admitted.id);
        if (!current || current.state === 'cancelled' || current.state === 'expired' || current.state === 'failed') {
          cleanup();
          reject(new DOMException(current?.cancellationReason || 'Interactive request cancelled while queued', 'AbortError'));
          return;
        }
        const claimed = this.claim(admitted.id, 'interactive-stream');
        if (claimed) {
          cleanup();
          resolve(claimed);
        }
      };
      const onEvent: QueueEventListener = () => tryClaim();
      const onAbort = () => {
        cleanup();
        this.cancel(admitted.id, 'Interactive request aborted while queued');
        reject(new DOMException('Interactive request aborted while queued', 'AbortError'));
      };
      this.addEventListener(onEvent);
      params.signal?.addEventListener('abort', onAbort, { once: true });
      const pollTimer = setInterval(tryClaim, 50);
      pollTimer.unref?.();
      tryClaim();
    });

    return {
      task: leased,
      attachExecution: executionId => this.attachExecution(leased.id, executionId),
      release: finalize,
    };
  }

  getTask(taskId: string): QueuedTask | null {
    const task = this.tasks.get(taskId);
    return task ? this.hydrateTask(task) : null;
  }

  findTask(match: (task: QueuedTask) => boolean): QueuedTask | null {
    for (const raw of this.tasks.values()) {
      const task = this.hydrateTask(raw);
      if (match(task)) return task;
    }
    return null;
  }

  attachExecution(taskId: string, executionId: string): () => void {
    const task = this.tasks.get(taskId);
    if (!task || task.state !== 'leased') throw new Error('Only leased work can enter a graph execution');
    this.changedTaskIds.add(task.id);
    task.graphExecutions ??= [];
    if (!task.graphExecutions.includes(executionId)) task.graphExecutions.push(executionId);
    task.activeGraphExecutionId = executionId;
    this.notifyChange();
    return () => {
      const current = this.tasks.get(taskId);
      if (!current || current.activeGraphExecutionId !== executionId) return;
      this.changedTaskIds.add(current.id);
      current.activeGraphExecutionId = undefined;
      this.notifyChange();
    };
  }

  getAllTasks(): QueuedTask[] {
    return this.sortTasks(
      [...this.tasks.values()]
        .filter(task => !TERMINAL_STATES.has(task.state))
        .map(task => this.hydrateTask(task)),
    );
  }

  getHistory(): QueuedTask[] {
    return this.terminalOrder
      .map(id => this.tasks.get(id))
      .filter((task): task is QueuedTask => Boolean(task))
      .map(task => this.hydrateTask(task));
  }

  acknowledgeFailureNotice(taskId: string): void {
    const task = this.tasks.get(taskId);
    if (!task?.failureNoticePending) return;
    this.changedTaskIds.add(task.id);
    task.failureNoticePending = false;
    this.addTerminal(task);
    this.notifyChange();
  }

  pause(): void {
    this.paused = true;
    this.emit({ type: 'lane_blocked', details: { reason: 'coordinator_paused' } });
  }

  resume(): void {
    this.paused = false;
    this.emit({ type: 'lane_unblocked', details: { reason: 'coordinator_resumed' } });
  }

  isPaused(): boolean {
    return this.paused;
  }

  getLaneStatus(laneId: ResourceLaneId): {
    queued: number;
    running: number;
    maxConcurrent: number;
    canExecute: boolean;
    paused: boolean;
  } {
    const resource = this.resources.get(laneId)!;
    const matching = [...this.tasks.values()].filter(task => this.laneFor(task.resource, task.type) === laneId);
    const cooldownMs = resource.config.cooldownMs ?? 0;
    const cooldownElapsed = cooldownMs <= 0
      || !resource.lastExecutionAt
      || Date.now() - new Date(resource.lastExecutionAt).getTime() >= cooldownMs;
    return {
      queued: matching.filter(task => task.state === 'queued' || task.state === 'waiting').length,
      running: matching.filter(task => task.state === 'leased').length,
      maxConcurrent: resource.config.maxConcurrent,
      canExecute: !this.paused && cooldownElapsed && resource.currentRunning < resource.config.maxConcurrent,
      paused: this.paused,
    };
  }

  getStats(): {
    totalQueued: number;
    totalRunning: number;
    byLane: Record<ResourceLaneId, { queued: number; running: number }>;
    byPriority: Record<Priority, number>;
  } {
    const active = this.getAllTasks();
    const byLane = {} as Record<ResourceLaneId, { queued: number; running: number }>;
    for (const laneId of RESOURCE_LANES) {
      const matching = active.filter(task => this.laneFor(task.resource, task.type) === laneId);
      byLane[laneId] = {
        queued: matching.filter(task => task.state === 'queued' || task.state === 'waiting').length,
        running: matching.filter(task => task.state === 'leased').length,
      };
    }
    const byPriority: Record<Priority, number> = { critical: 0, high: 0, normal: 0, low: 0, background: 0 };
    for (const task of active) byPriority[task.priority] += 1;
    return {
      totalQueued: active.filter(task => task.state === 'queued' || task.state === 'waiting').length,
      totalRunning: active.filter(task => task.state === 'leased').length,
      byLane,
      byPriority,
    };
  }

  exportState(): QueueState {
    const items = this.getAllTasks();
    const terminalSet = new Set(this.terminalOrder);
    return {
      items,
      history: this.getHistory(),
      durableReceipts: [...this.tasks.values()]
        .filter(task => task.durable && TERMINAL_STATES.has(task.state) && !terminalSet.has(task.id))
        .map(task => this.hydrateTask(task)),
      bodyOwners: Object.fromEntries(this.bodyOwners),
      lastUpdated: new Date().toISOString(),
    };
  }

  importState(state: QueueState): void {
    this.clear(false);
    this.bodyOwners.clear();
    for (const [ownerKey, lease] of Object.entries(state.bodyOwners ?? {})) {
      if (bodyOwnerKey(lease.bodyId, lease.channel) !== ownerKey || !lease.executionId || !Number.isSafeInteger(lease.generation) || lease.generation < 1) {
        throw new Error('Invalid persisted body ownership');
      }
      this.bodyOwners.set(ownerKey, Object.freeze({ ...lease }));
    }
    for (const rawTask of state.durableReceipts || []) {
      if (!rawTask.durable || !TERMINAL_STATES.has(rawTask.state)) throw new Error('Invalid durable admission receipt');
      const task = protectAdmission({ ...rawTask });
      this.tasks.set(task.id, task);
      this.changedTaskIds.add(task.id);
      this.idempotency.set(this.idempotencyScope(task)!, task.id);
    }
    // Terminal history is canonical newest-first. Normalize timestamps to
    // repair state written by older loaders that reversed history, then replay
    // oldest-first because addTerminal() prepends each receipt.
    const restoredHistory = [...(state.history || [])].sort((left, right) => {
      const leftAt = Date.parse(left.completedAt || left.createdAt);
      const rightAt = Date.parse(right.completedAt || right.createdAt);
      const normalizedLeft = Number.isFinite(leftAt) ? leftAt : 0;
      const normalizedRight = Number.isFinite(rightAt) ? rightAt : 0;
      return normalizedRight - normalizedLeft;
    });
    for (const rawTask of restoredHistory.reverse()) {
      const task = protectAdmission({ ...rawTask });
      this.tasks.set(task.id, task);
      this.changedTaskIds.add(task.id);
      this.addTerminal(task);
      if (task.durable) this.idempotency.set(this.idempotencyScope(task)!, task.id);
    }
    for (const rawTask of state.items || []) {
      const task = protectAdmission({ ...rawTask });
      task.activeGraphExecutionId = undefined;
      const recoveryCancelReason = recoveredTaskCancellationReason(task, [...this.tasks.values(), ...(state.items || [])]);
      if (recoveryCancelReason) {
        task.state = 'cancelled';
        task.startedAt = undefined;
        task.leaseOwner = undefined;
        task.cancellationReason = recoveryCancelReason;
        task.completedAt = new Date().toISOString();
        this.tasks.set(task.id, task);
        this.changedTaskIds.add(task.id);
        this.addTerminal(task);
        continue;
      }
      if (task.type === 'user_message'
        || task.type === 'desire_execute'
        || task.type === 'desire_review') task.maxAttempts = 1;
      const staleTaskTimeoutMs = Math.max(0, this.config?.execution?.staleTaskTimeoutMs ?? 0);
      const createdAtMs = new Date(task.createdAt).getTime();
      const isStaleRecoveredWork = staleTaskTimeoutMs > 0
        && !task.durable
        && !task.bodyLease
        && task.source !== 'user'
        && !TERMINAL_STATES.has(task.state)
        && Number.isFinite(createdAtMs)
        && Date.now() - createdAtMs > staleTaskTimeoutMs;
      if (isStaleRecoveredWork) {
        task.state = 'expired';
        task.startedAt = undefined;
        task.leaseOwner = undefined;
        task.completedAt = new Date().toISOString();
        task.error = {
          code: 'stale_recovery_task',
          message: 'Stale non-user work was discarded during queue recovery',
          retryable: false,
        };
        this.tasks.set(task.id, task);
        this.changedTaskIds.add(task.id);
        this.addTerminal(task);
        continue;
      }
      if (task.state === 'leased') {
        if (!task.bodyLease) task.startedAt = undefined;
        task.leaseOwner = undefined;
        if (task.bodyLease) {
          task.state = 'waiting';
          task.waitingReason = 'outcome_unknown';
          task.wakeAt = undefined;
          task.error = { code: 'outcome_unknown', message: 'Interrupted physical action requires its adapter receipt', retryable: false };
        } else if (task.cancellationRequestedAt) {
          task.state = 'cancelled';
          task.completedAt = new Date().toISOString();
        } else if (task.durable?.recovery === 'reconcile') {
          task.state = 'waiting';
          task.waitingReason = 'outcome_unknown';
          task.wakeAt = undefined;
          task.error = { code: 'outcome_unknown', message: 'Interrupted effect requires reconciliation before another dispatch', retryable: false };
        } else if (task.durable?.recovery === 'resume' || task.graphExecutions?.length) {
          task.state = 'queued';
        } else if (++task.attempt >= task.maxAttempts) {
          task.state = 'failed';
          task.completedAt = new Date().toISOString();
          task.error = { code: 'restart_attempts_exhausted', message: 'Interrupted work exhausted its attempt budget', retryable: false };
          if (this.shouldEmitFailureNotice(task)) task.failureNoticePending = true;
        } else {
          task.state = 'queued';
          task.error = { code: 'restart_recovery', message: 'Interrupted work was requeued after restart', retryable: true };
        }
      }
      if (task.type === 'environment_command' && task.input.type === 'faceExpression'
        && task.state === 'waiting' && (task.bodyLease || task.error?.code === 'outcome_unknown'
          || task.waitingReason?.startsWith('outcome_unknown'))) {
        // Display state is replaceable. Retain uncertainty as the delivery's
        // failure, without retaining exclusive ownership across a disconnect.
        task.state = 'failed';
        task.leaseOwner = undefined;
        task.completedAt = new Date().toISOString();
        task.error = { code: 'outcome_unknown', message: task.error?.message
          ?? task.waitingReason ?? 'Display delivery interrupted; displayed outcome is unknown', retryable: false };
        if (this.shouldEmitFailureNotice(task)) task.failureNoticePending = true;
      }
      if (task.failureNoticePending && !this.shouldEmitFailureNotice(task)) {
        task.failureNoticePending = false;
      }
      this.tasks.set(task.id, task);
      this.changedTaskIds.add(task.id);
      if (TERMINAL_STATES.has(task.state)) this.addTerminal(task);
      const scope = this.idempotencyScope(task);
      if (scope && (task.durable || !TERMINAL_STATES.has(task.state))) this.idempotency.set(scope, task.id);
    }
    const discardedDuringImport: QueuedTask[] = [];
    for (const task of this.tasks.values()) {
      const events = this.reconcileInterruptedSpeech(task);
      for (const event of events) {
        if (event.type === 'task_cancelled' && event.taskId) {
          const cancelled = this.tasks.get(event.taskId);
          if (cancelled) discardedDuringImport.push(cancelled);
        }
      }
    }
    // Recovery uses the same replacement semantics as live admission; old
    // queued thinking faces must not play back after a reconnect. Process in
    // chronological createdAt order (breaking ties by admission order), never
    // priority-sorted export order.
    const orderedTasks = [...this.tasks.values()]
      .map((task, index) => ({ task, index, createdMs: Date.parse(task.createdAt) }))
      .sort((left, right) => {
        const l = Number.isFinite(left.createdMs) ? left.createdMs : 0;
        const r = Number.isFinite(right.createdMs) ? right.createdMs : 0;
        return l - r || left.index - right.index;
      })
      .map(entry => entry.task);
    for (let idx = 0; idx < orderedTasks.length; idx += 1) {
      this.supersedePendingDisplay(orderedTasks[idx]!, orderedTasks.slice(0, idx));
    }
    this.pruneIdleResources();
    this.notifyChange();
    for (const cancelled of discardedDuringImport) {
      this.discardUnstartedSpeechArtifact(cancelled);
    }
  }

  clear(notify = true): void {
    this.tasks.clear();
    this.changedTaskIds.clear();
    this.terminalOrder.length = 0;
    this.idempotency.clear();
    this.bodyOwners.clear();
    this.paused = false;
    this.unconfirmedCommit = false;
    for (const [key, resource] of this.resources) {
      if (!RESOURCE_LANES.includes(key as ResourceLaneId)) {
        this.resources.delete(key);
        continue;
      }
      resource.currentRunning = 0;
      resource.lastExecutionAt = undefined;
    }
    if (notify) this.notifyChange();
  }

  assertProfileIdle(username: string): void {
    if (this.getAllTasks().some(task => task.username === username)) {
      throw new Error('Finish or cancel this profile\'s unfinished work before resetting memory');
    }
  }

  /** Explicit profile reset, after the durable owner has retired its terminal records. */
  forgetProfileHistory(username: string): void {
    this.assertProfileIdle(username);
    const removed = [...this.tasks.values()].filter(task => task.username === username);
    for (const task of removed) this.forgetTask(task);
    this.notifyChange();
    // Notify existing queue viewers only after the history removal is persisted.
    this.emit({ type: 'task_deleted', details: { username, taskIds: removed.map(task => task.id) } });
  }

  /** Called only after the execution owner retires its terminal checkpoint. */
  retireExecutionReceipts(executionId: string): void {
    const tasks = [...this.tasks.values()].filter(task => task.durable?.executionId === executionId);
    if (tasks.some(task => !TERMINAL_STATES.has(task.state))) throw new Error('Execution still owns unfinished work');
    for (const task of tasks) this.forgetTask(task);
    this.notifyChange();
  }

  private notifyChange(): void {
    const candidate = this.snapshot();
    const identity = this.snapshotIdentity(candidate);
    if (!this.changedTaskIds.size && identity === this.committedIdentity && !this.unconfirmedCommit) return;
    try {
      this.onQueueChange?.(this.changedTaskIds);
      this.committed = candidate;
      this.committedIdentity = identity;
      this.unconfirmedCommit = false;
      this.changedTaskIds.clear();
    } catch (error) {
      if (error instanceof WorkCommitUncertainError) {
        // The commit may have published this identity. Do not manufacture an older
        // ledger in RAM or a different work ID on retry. No dispatch proceeds
        // until this exact candidate is durably confirmed.
        this.committed = candidate;
        this.committedIdentity = identity;
        this.unconfirmedCommit = true;
        throw error;
      }
      const previous = this.committed;
      this.tasks.clear();
      previous.tasks.forEach(task => this.tasks.set(task.id, protectAdmission(structuredClone(task))));
      this.changedTaskIds.clear();
      this.terminalOrder.splice(0, this.terminalOrder.length, ...previous.terminalOrder);
      this.idempotency.clear();
      previous.idempotency.forEach(([key, id]) => this.idempotency.set(key, id));
      this.resources.clear();
      previous.resources.forEach(([key, resource]) => this.resources.set(key, structuredClone(resource)));
      this.bodyOwners.clear();
      previous.bodyOwners.forEach(([key, lease]) => this.bodyOwners.set(key, Object.freeze({ ...lease })));
      this.config = previous.config;
      this.paused = previous.paused;
      throw error;
    }
  }

  private snapshotIdentity(snapshot: CoordinatorSnapshot): string {
    return canonicalJSON({ ...snapshot, tasks: [...snapshot.tasks.keys()] });
  }

  private snapshot(): CoordinatorSnapshot {
    return {
      tasks: new Map([...this.tasks].map(([id, task]) => {
        const saved = this.committed?.tasks.get(id);
        if (saved && !this.changedTaskIds.has(id)) return [id, saved];
        // Admission payloads are already deeply immutable. Only lifecycle state
        // needs a new rollback snapshot when this work record changes.
        const { input, metadata, durable, admissionIdentity, admittedRuntimeId, ...state } = task;
        return [id, { ...structuredClone(state), input, metadata, durable, admissionIdentity, admittedRuntimeId }];
      })),
      terminalOrder: [...this.terminalOrder],
      idempotency: [...this.idempotency],
      resources: structuredClone([...this.resources]),
      bodyOwners: structuredClone([...this.bodyOwners]),
      config: structuredClone(this.config),
      paused: this.paused,
    };
  }
}

let instance: UnifiedQueueManager | null = null;

export function getQueueManager(config?: QueueManagerOptions): UnifiedQueueManager {
  if (!instance) instance = new UnifiedQueueManager(config);
  else if (config?.lanes) instance.configure(config as QueueConfig);
  return instance;
}

export function resetQueueManager(): void {
  instance = null;
}
