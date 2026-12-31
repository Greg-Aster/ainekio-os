/**
 * Event-driven executor registry for coordinator work.
 */

import { UnifiedQueueManager, getQueueManager } from './unified-queue-manager.js';
import {
  getDefaultWorkHandler,
  getDefaultWorkHandlerIds,
  hasDefaultWorkHandler,
  subscribeDefaultWorkHandlers,
} from './work-handler-registry.js';
import { type QueueEvent, type QueuedTask } from './types.js';
import { audit } from '../system/audit.js';
import {
  advanceSleepWorkflow,
  markSleepStageRunning,
} from './sleep-workflow.js';
import { wakeSleepSession } from '../settings/sleep-runtime.js';
import { AGENT_CATALOG_DEFINITIONS } from '../agents/agent-catalog-definitions.js';
import { agentHandlerId } from './agent-work-catalog.js';
import { resolveAgentExecutablePath } from '../agents/agent-executable-resolver.js';
import { AGENT_ID_PATTERN, isServiceAgent, runAgentProcess } from './execution-engine-agent-runner.js';
import {
  executeCancelOwnedWork,
  executeEnvironmentObservation,
  executeGraphResume,
  executeSleepWorkflow,
  executeVectorAppendEvent,
  executeVectorSemanticSearch,
} from './execution-engine-handlers.js';
export { summarizeEnvironmentGraphEffect } from './execution-engine-handlers.js';
import { deliverDurableWorkReceipt } from '../durable-execution/work-results.js';
import { openExecutionStore } from '../durable-execution/storage.js';
import { reconcileTerminatedExecutionWork } from '../durable-execution/coordinator-outbox.js';
import { getEnvironmentBridgeHooks } from './runtime-hooks.js';
import { withTaskUserContext } from './task-user-context.js';
import {
  MissingWorkHandlerError,
  acceptDurableWorkForExecution,
  handleExecutionFailure,
  preemptRunningBackgroundTaskForUserMessage,
} from './execution-engine-lifecycle.js';

const AGENT_HANDLERS: Record<string, string> = Object.fromEntries(
  Object.values(AGENT_CATALOG_DEFINITIONS)
    .filter(definition => definition.lifecycle === 'scheduled-work'
      && (!definition.handler || definition.handler.startsWith('agent.')))
    .map(definition => [definition.handler ?? `agent.${definition.id}`, definition.id]),
);

export interface WorkHandlerContext {
  signal: AbortSignal;
  emit: (chunk: string) => void;
  enqueue: UnifiedQueueManager['enqueue'];
}

export type WorkHandler = (
  task: QueuedTask,
  context: WorkHandlerContext,
) => Promise<any | void>;

export interface ExecutionEngineOptions {
  wakeFallbackMs?: number;
  maintain?: (dispatchReady: () => void) => Promise<void>;
  onError?: (error: Error, task?: QueuedTask) => void;
  supersedeActiveEnvironmentExecutions?: (
    username: string,
    options?: {
      sessionId?: string;
      reason?: string;
      excludeExecutionIds?: readonly string[];
      excludeTaskIds?: readonly string[];
      isBridgeSession?: boolean;
      preserveQueuedHumanVoice?: boolean;
    },
  ) => string[];
}

export class ExecutionEngine {
  private maintenanceError?: string;
  private readonly queueManager: UnifiedQueueManager;
  private readonly handlers = new Map<string, WorkHandler>();
  private readonly activeExecutions = new Map<string, Promise<void>>();
  private readonly abortControllers = new Map<string, AbortController>();
  private readonly queueListener: (event: QueueEvent) => void;
  private readonly unsubscribeDefaultHandlers: () => void;
  private readonly wakeFallbackMs: number;
  private readonly options: ExecutionEngineOptions;
  private shutdownController = new AbortController();
  private running = false;
  private loopPromise: Promise<void> | null = null;
  private wakeResolver?: () => void;

  constructor(options: ExecutionEngineOptions = {}, queueManager = getQueueManager()) {
    this.queueManager = queueManager;
    this.wakeFallbackMs = Math.max(250, options.wakeFallbackMs ?? 1_000);
    this.options = options;
    this.registerDefaultHandlers();
    this.queueListener = (event) => this.onQueueEvent(event);
    this.queueManager.addEventListener(this.queueListener);
    this.unsubscribeDefaultHandlers = subscribeDefaultWorkHandlers(() => this.wake());
  }

  dispose(): void {
    this.unsubscribeDefaultHandlers();
    this.queueManager.removeEventListener?.(this.queueListener);
  }

  registerHandler(handlerId: string, handler: WorkHandler): void {
    if (!handlerId.trim()) throw new Error('Work handler id is required');
    this.handlers.set(handlerId, handler);
    this.wake();
  }

  unregisterHandler(handlerId: string): void {
    this.handlers.delete(handlerId);
  }

  hasHandler(handlerId: string): boolean {
    return this.handlers.has(handlerId) || hasDefaultWorkHandler(handlerId);
  }

  getHandler(handlerId: string): WorkHandler | undefined {
    return this.handlers.get(handlerId) ?? getDefaultWorkHandler(handlerId);
  }

  getHandlerIds(): string[] {
    return [...new Set([...this.handlers.keys(), ...getDefaultWorkHandlerIds()])].sort();
  }

  registerAgentHandler(agentId: string, handlerId = agentHandlerId(agentId)): boolean {
    if (!AGENT_ID_PATTERN.test(agentId)) return false;
    if (handlerId !== agentHandlerId(agentId) && handlerId !== `agent.${agentId}`) return false;
    if (isServiceAgent(agentId)) return false;
    if (this.handlers.has(handlerId)) return true;
    if (!resolveAgentExecutablePath(agentId, { allowService: false })) return false;
    this.registerHandler(handlerId, (task, context) => this.runAgent(task, agentId, context.signal));
    return true;
  }

  isAgentSourceResolvable(agentId: string): boolean {
    if (!AGENT_ID_PATTERN.test(agentId) || isServiceAgent(agentId)) return false;
    return Boolean(resolveAgentExecutablePath(agentId, { allowService: false }));
  }

  private registerDefaultHandlers(): void {
    this.registerHandler('tts.robot-speech', (task, context) => withTaskUserContext(task, async () => {
      const { runRobotSpeechWork } = await import('../tts/robot-speech.js');
      return runRobotSpeechWork(task.input as unknown as Parameters<typeof runRobotSpeechWork>[0], task.username!, context.signal);
    }, context.signal));
    // Deadlines use the existing Coordinator's durable notBefore admission.
    this.registerHandler('environment.active-task-deadline', async task => task.input);
    this.registerHandler('environment.cancel-owned-work', (task) => executeCancelOwnedWork(task, this.queueManager));
    this.registerHandler('graph.resume', (task, context) => executeGraphResume(task, context.signal));
    this.registerHandler('vector.index-build', async (task) => {
      const { refreshMemoryIndex } = await import('../memory/vector-index.js');
      return withTaskUserContext(task, () => refreshMemoryIndex({
        username: task.username,
        force: task.input.force === true,
        maxAgeHours: task.input.maxAgeHours,
        source: task.source,
      }));
    });

    this.registerHandler('vector.append-event', (task) => executeVectorAppendEvent(task));

    this.registerHandler('vector.semantic-search', (task) => executeVectorSemanticSearch(task));

    for (const [handlerId, agentId] of Object.entries(AGENT_HANDLERS)) {
      this.registerHandler(handlerId, (task, context) => this.runAgent(task, agentId, context.signal));
    }

    this.registerHandler('environment.observation', (task, context) => executeEnvironmentObservation(task, context.signal, this.queueManager, this.options.supersedeActiveEnvironmentExecutions));

    this.registerHandler('training.personalization', async (task, context) => {
      const { runAutomaticTrainingForSleep } = await import('../training/training-automation.js');
      return runAutomaticTrainingForSleep(task.username, String(task.input.sleepWorkflow?.sessionId ?? ''), context.signal);
    });

    this.registerHandler('training.tool-loop', async (task, context) => {
      const { runAutomaticToolLoopConsolidationForSleep } = await import('../training/training-automation.js');
      return runAutomaticToolLoopConsolidationForSleep(task.username, String(task.input.sleepWorkflow?.sessionId ?? ''), context.signal);
    });

    this.registerHandler('training.coding-lora', async (task, context) => {
      const { runAutomaticCodingConsolidationForSleep } = await import('../training/training-automation.js');
      return runAutomaticCodingConsolidationForSleep(task.username, String(task.input.sleepWorkflow?.sessionId ?? ''), context.signal);
    });

    this.registerHandler('workflow.sleep', (task, context) => executeSleepWorkflow(task, context.enqueue));

    this.registerHandler('generic', async (task) => ({ accepted: true, input: task.input }));
  }

  start(): void {
    if (this.running) return;
    if (this.shutdownController.signal.aborted) {
      this.shutdownController = new AbortController();
    }
    this.running = true;
    this.loopPromise = this.runLoop();
    audit({ category: 'system', event: 'execution_engine_started', actor: 'system', level: 'info' });
  }

  async stop(): Promise<void> {
    if (!this.running && !this.loopPromise) return;
    this.running = false;
    this.shutdownController.abort(new DOMException('Work coordinator shutting down', 'AbortError'));
    this.wake();
    await this.loopPromise;
    await Promise.allSettled(this.activeExecutions.values());
    this.loopPromise = null;
    audit({ category: 'system', event: 'execution_engine_stopped', actor: 'system', level: 'info' });
  }

  private attachGraphExecution(task: QueuedTask, executionId: string): () => void {
    const release = this.queueManager.attachExecution(task.id, executionId);
    return () => {
      try {
        const store = openExecutionStore(task.username);
        try { reconcileTerminatedExecutionWork(store, executionId, this.queueManager); }
        finally { store.close(); }
      } finally { release(); getEnvironmentBridgeHooks().reconcileDepthDemands(executionId); }
    };
  }

  private onQueueEvent(event: QueueEvent): void {
    if (event.taskId && ['task_completed', 'task_failed', 'task_cancelled', 'task_expired'].includes(event.type)) {
      const task = this.queueManager.getTask(event.taskId);
      // Adapter results and cancellation/expiry settle through lifecycle events.
      // Cancellation can bypass execute() entirely or exit before its normal
      // completion path; all use the same durable receipt owner immediately.
      if (task?.durable && (!this.canHandle(task) || event.type === 'task_cancelled' || event.type === 'task_expired')) {
        void deliverDurableWorkReceipt(task, this.queueManager).catch(error => {
          const failure = error instanceof Error ? error : new Error(String(error));
          this.options.onError?.(failure, task);
          console.error('[Work Coordinator] External work receipt delivery failed:', failure);
        });
      }
    }
    if (event.taskId && (event.type === 'task_cancelled' || event.type === 'task_expired')) {
      const task = this.queueManager.getTask(event.taskId);
      if (task?.input?.sleepWorkflow?.sessionId) {
        const sessionId = task.input.sleepWorkflow.sessionId;
        const parentTaskId = task.input.sleepWorkflow.parentTaskId;
        const hasActiveTasks = this.queueManager.getAllTasks().some(other =>
          other.id === parentTaskId || other.input?.sleepWorkflow?.sessionId === sessionId,
        );
        wakeSleepSession(`Sleep stage ${task.handler} ${event.type.replace('task_', '')}`, {
          hasActiveTasks,
          username: task.username,
        });
      }
    }
    if (event.type === 'task_enqueued' && event.taskId) {
      const incoming = this.queueManager.getTask(event.taskId);
      if (incoming) {
        preemptRunningBackgroundTaskForUserMessage(this.queueManager, incoming);
      }
    }
    if (event.type === 'task_cancel_requested' && event.taskId) {
      this.abortControllers.get(event.taskId)?.abort(event.details?.reason || 'Work cancelled');
    }
    this.wake();
  }

  private wake(): void {
    this.wakeResolver?.();
    this.wakeResolver = undefined;
  }

  private async waitForWake(): Promise<void> {
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (this.wakeResolver === finish) this.wakeResolver = undefined;
        resolve();
      };
      const timer = setTimeout(finish, this.wakeFallbackMs);
      timer.unref?.();
      this.wakeResolver = finish;
      if (!this.running) finish();
    });
  }

  private async runLoop(): Promise<void> {
    while (this.running) {
      let dispatched = false;
      const dispatchReady = () => { dispatched = this.dispatchReady() || dispatched; };
      try { await this.options.maintain?.(dispatchReady); this.maintenanceError = undefined; }
      catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        if (this.maintenanceError !== failure.message) {
          this.options.onError?.(failure);
          console.error('[Work Coordinator] Durable receipt recovery failed:', failure);
          this.maintenanceError = failure.message;
        }
        // Admission and accepting owners still validate the affected execution.
        // An inaccessible profile must not stop unrelated Coordinator work.
      }
      dispatchReady();

      if (!dispatched) await this.waitForWake();
    }
  }

  private dispatchReady(): boolean {
    this.queueManager.releaseWaiting();
    let dispatched = false;
    while (this.running) {
      const next = this.queueManager.getNextExecutable(task => this.canHandle(task));
      if (!next) break;
      const task = this.queueManager.claim(next.id);
      if (!task) break;
      dispatched = true;
      const execution = this.execute(task).catch(error => {
        const failure = error instanceof Error ? error : new Error(String(error));
        this.options.onError?.(failure, task);
        console.error(`[Work Coordinator] Unhandled execution error for ${task.id}:`, failure);
      }).finally(() => {
        this.activeExecutions.delete(task.id);
        this.abortControllers.delete(task.id);
        this.wake();
      });
      this.activeExecutions.set(task.id, execution);
    }
    return dispatched;
  }

  private async execute(task: QueuedTask): Promise<void> {
    const handler = this.resolveHandler(task);
    const controller = new AbortController();
    const shutdownSignal = this.shutdownController.signal;
    const handlerSignal = AbortSignal.any([controller.signal, shutdownSignal]);
    this.abortControllers.set(task.id, controller);
    const currentBeforeStart = this.queueManager.getTask(task.id);
    if (currentBeforeStart?.cancellationRequestedAt || task.cancellationRequestedAt) {
      controller.abort(currentBeforeStart?.cancellationReason || task.cancellationReason || 'Work cancelled');
    }
    const startedAt = Date.now();
    let handlerCompleted = false;

    try {
      try {
        markSleepStageRunning(task);
      } catch (sleepError) {
        this.options.onError?.(sleepError instanceof Error ? sleepError : new Error(String(sleepError)), task);
      }
      if (controller.signal.aborted || task.cancellationRequestedAt) {
        this.queueManager.acknowledgeCancellation(task.id);
        return;
      }
      if (shutdownSignal.aborted) {
        return;
      }

      if (await acceptDurableWorkForExecution(this.queueManager, task, this.options.onError)) {
        return;
      }
      if (!handler) throw new MissingWorkHandlerError(`No executor registered for ${task.handler}`);
      const { withGraphWork } = await import('../durable-execution/runtime.js');
      const result = await withGraphWork(task, id => this.attachGraphExecution(task, id), () => handler(task, {
        signal: handlerSignal,
        emit: chunk => this.queueManager.appendOutput(task.id, chunk),
        enqueue: this.queueManager.enqueue.bind(this.queueManager),
      }), async input => this.queueManager.enqueue(input));
      if (controller.signal.aborted || this.queueManager.getTask(task.id)?.cancellationRequestedAt || task.cancellationRequestedAt) {
        this.queueManager.acknowledgeCancellation(task.id);
        return;
      }
      if (shutdownSignal.aborted) {
        // Coordinator is shutting down: preserve 'leased' ledger state so restart recovery reconciles cleanly.
        return;
      }

      const normalizedResult = result && typeof result === 'object' ? result : {};
      handlerCompleted = true;
      try {
        this.queueManager.complete(task.id, true, normalizedResult);
      } catch (persistError) {
        // Handler already completed; never re-queue already-completed work on ledger persistence failure.
        this.options.onError?.(persistError instanceof Error ? persistError : new Error(String(persistError)), task);
        return;
      }
      const completedTask = this.queueManager.getTask(task.id);
      if (completedTask) {
        try {
          await deliverDurableWorkReceipt(completedTask, this.queueManager);
        } catch (receiptError) {
          this.options.onError?.(receiptError instanceof Error ? receiptError : new Error(String(receiptError)), task);
        }
      }
      try {
        advanceSleepWorkflow(this.queueManager, task, 'completed');
      } catch (sleepError) {
        this.options.onError?.(sleepError instanceof Error ? sleepError : new Error(String(sleepError)), task);
      }
      audit({
        category: 'action',
        event: 'task_executed',
        actor: 'execution_engine',
        level: 'info',
        details: {
          taskId: task.id,
          type: task.type,
          handler: task.handler,
          resource: task.resource,
          durationMs: Date.now() - startedAt,
        },
      });
    } catch (error) {
      await handleExecutionFailure({
        queueManager: this.queueManager,
        task,
        error,
        controller,
        shutdownSignal,
        handlerCompleted,
        startedAt,
        onError: this.options.onError,
      });
    }
  }

  private canHandle(task: QueuedTask): boolean {
    // Bridge owns physical command and visual-read acceptance; interactive SSE
    // handlers own chat.persona.stream leases. Every other admitted item must
    // run or report its missing executor through this owner.
    return Boolean(this.resolveHandler(task))
      || !(
        task.type === 'environment_command'
        || task.handler === 'environment.visual-read'
        || task.handler === 'chat.persona.stream'
      );
  }

  private resolveHandler(task: QueuedTask): WorkHandler | undefined {
    const registered = this.getHandler(task.handler);
    if (registered) return registered;
    if (!task.handler.startsWith('agent.')) return undefined;
    const agentId = task.handler.slice('agent.'.length);
    if (!AGENT_ID_PATTERN.test(agentId) || isServiceAgent(agentId)) return undefined;
    if (!resolveAgentExecutablePath(agentId, { allowService: false })) return undefined;
    return (work, context) => this.runAgent(work, agentId, context.signal);
  }

  private runAgent(task: QueuedTask, agentId: string, signal: AbortSignal): Promise<Record<string, any>> {
    return runAgentProcess(task, agentId, signal, (work, executionId) =>
      this.attachGraphExecution(work, executionId),
    );
  }
}
