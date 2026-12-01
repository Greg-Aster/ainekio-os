/**
 * Active Operator autonomy-mode controller.
 *
 * It owns no queue and executes no task. It only selects the operating mode;
 * Robot Operator owns robot-side autonomy admission.
 */

import fs from 'node:fs';
import { EventEmitter } from 'node:events';
import { audit } from '../audit.js';
import { reconcileTerminatedExecutionWork } from '../durable-execution/coordinator-outbox.js';
import { openExecutionStore } from '../durable-execution/storage.js';
import {
  enqueueConnectedEnvironmentStops,
  reconcileEnvironmentDepthDemands,
} from '../environment-interface/store.js';
import { ensureQueueSystemStarted, getQueueManager } from '../queue/index.js';
import type { AutonomyMode, QueuedTask } from '../queue/types.js';
import { isRobotAutonomyWorkItem, readRobotOperatorRuntimeState } from '../robot-operator.js';
import { getCurrentlyActiveUser } from '../sessions.js';
import { resolvePath } from '../storage-client.js';
import { readLastActiveUsername } from '../system-activity.js';
import { loadConfig, saveConfig } from './state-persister.js';

function taskExecutionIds(task: QueuedTask): string[] {
  return [...new Set([
    ...(task.graphExecutions ?? []),
    ...(task.durable ? [task.durable.executionId] : []),
    ...(task.handler === 'graph.resume' ? [task.input?.executionId] : []),
  ].filter((id): id is string => typeof id === 'string' && Boolean(id)))];
}

function isAutonomousExecution(
  store: ReturnType<typeof openExecutionStore>,
  executionId: string,
): boolean {
  const record = store.get(executionId);
  if (
    record.definition.graphId === 'robot-autonomy-controller'
    || record.definition.graphId === 'Active Operator'
  ) {
    return true;
  }
  const task = store.task(executionId);
  if (task?.source === 'autonomy') return true;
  const entry = store.entryOrNull(executionId) as Record<string, any> | null;
  const ctx = entry?.context && typeof entry.context === 'object'
    ? entry.context as Record<string, any>
    : null;
  if (!ctx) return false;
  if (ctx.cognitiveMode === 'robot-autonomy-controller') return true;
  if (ctx.origin === 'autonomy' || ctx.inputSource === 'autonomy') return true;
  const robotCtx = ctx.robotOperatorContext && typeof ctx.robotOperatorContext === 'object'
    ? ctx.robotOperatorContext as Record<string, any>
    : null;
  if (robotCtx?.stimulusAgent === 'robot-autonomy-controller') return true;
  const observer = robotCtx?.robotObserver && typeof robotCtx.robotObserver === 'object'
    ? robotCtx.robotObserver as Record<string, any>
    : null;
  return observer?.requestedBy === 'robot-autonomy-controller'
    || observer?.triggerSource === 'autonomy';
}

export class ModeController extends EventEmitter {
  private currentMode: AutonomyMode;
  private applying = false;

  constructor() {
    super();
    const config = loadConfig();
    this.currentMode = config.autonomyMode;
  }

  get mode(): AutonomyMode {
    return this.syncConfiguredModeIfChanged();
  }

  get isActive(): boolean {
    return this.mode === 'full';
  }

  get isRunning(): boolean {
    return this.mode !== 'reactive';
  }

  get shutdownRequested(): boolean {
    return this.mode === 'reactive';
  }

  private syncConfiguredModeIfChanged(): AutonomyMode {
    if (this.applying) return this.currentMode;
    const configured = loadConfig().autonomyMode;
    if (configured !== this.currentMode) {
      this.currentMode = configured;
      void this.applyMode(configured, readLastActiveUsername() || 'system', false).catch(error => {
        console.error('[mode-controller] Failed to apply configured autonomy mode:', error);
      });
    }
    return this.currentMode;
  }

  async applyConfiguredMode(username?: string): Promise<AutonomyMode> {
    const config = loadConfig();
    const mode = config.autonomyMode;
    if (mode === 'semi') {
      saveConfig({ ...config, autonomyMode: 'semi', modeUpdatedAt: new Date().toISOString() });
    }
    await this.applyMode(mode, username || readLastActiveUsername() || 'system', false);
    return mode;
  }

  async setMode(mode: AutonomyMode, username: string): Promise<void> {
    if (!['reactive', 'semi', 'full'].includes(mode)) throw new Error(`Invalid autonomy mode: ${mode}`);
    await this.applyMode(mode, username, true);
  }

  private async applyMode(mode: AutonomyMode, username: string, persist: boolean): Promise<void> {
    if (this.applying) throw new Error('Autonomy mode transition already in progress');
    this.applying = true;
    const previousMode = this.currentMode;
    try {
      const system = await ensureQueueSystemStarted();
      system.setAutonomyMode(mode);
      const config = loadConfig();
      const modeChanged = previousMode !== mode || config.autonomyMode !== mode;
      if (mode === 'reactive') {
        const manager = getQueueManager();
        const reactiveExecutionReason = 'Active Operator switched to Reactive mode';
        const reactiveTaskReason = 'Robot Operator disabled by Active Operator reactive mode';
        const candidateOwners = new Set<string>();
        const addOwner = (value: unknown) => {
          if (typeof value === 'string') {
            const trimmed = value.trim();
            if (trimmed && trimmed !== 'system') candidateOwners.add(trimmed);
          }
        };
        addOwner(username);
        if (candidateOwners.size === 0) {
          addOwner(readLastActiveUsername());
          addOwner(getCurrentlyActiveUser()?.username);
        }

        const cancelledExecutionIds = new Set<string>();
        for (const task of manager.getAllTasks()) {
          const robotAutonomyWork = isRobotAutonomyWorkItem(task)
            || task.metadata?.producer === 'robot-autonomy-controller'
            || task.metadata?.requestedBy === 'robot-autonomy-controller'
            || task.input?.triggeredBy === 'robot-autonomy-controller';
          if (task.source === 'autonomy' && robotAutonomyWork) {
            addOwner(task.username);
            for (const execId of taskExecutionIds(task)) cancelledExecutionIds.add(execId);
            manager.cancel(task.id, reactiveTaskReason);
          } else if (task.type === 'environment_command' && task.source !== 'user') {
            addOwner(task.username);
            if (task.source === 'autonomy' || robotAutonomyWork) {
              for (const execId of taskExecutionIds(task)) cancelledExecutionIds.add(execId);
              manager.cancel(task.id, reactiveExecutionReason);
            }
          }
        }

        for (const owner of candidateOwners) {
          const resolved = resolvePath({
            username: owner,
            category: 'state',
            subcategory: 'sessions',
            relativePath: 'executions.sqlite',
          });
          if (!resolved.success || !resolved.path || !fs.existsSync(resolved.path)) continue;
          const store = openExecutionStore(owner);
          try {
            const activeExecutions = store.active(owner).filter(record => (
              ['running', 'waiting'].includes(record.status)
              && (cancelledExecutionIds.has(record.executionId) || isAutonomousExecution(store, record.executionId))
            ));
            for (const record of activeExecutions) {
              store.cancel(record.executionId, {
                eventId: `reactive-mode-cancel:${record.executionId}`,
                kind: 'user_cancelled',
                payload: { reason: reactiveExecutionReason },
              });
              reconcileTerminatedExecutionWork(store, record.executionId, manager);
              cancelledExecutionIds.add(record.executionId);
            }
          } finally {
            store.close();
          }
        }

        if (cancelledExecutionIds.size > 0) {
          for (const task of manager.getAllTasks()) {
            if (task.source === 'user') continue;
            if (taskExecutionIds(task).some(id => cancelledExecutionIds.has(id))) {
              manager.cancel(task.id, reactiveExecutionReason);
            }
          }
          for (const executionId of cancelledExecutionIds) {
            reconcileEnvironmentDepthDemands(executionId);
          }
        }
      }
      this.currentMode = mode;
      if (persist) {
        saveConfig({
          ...config,
          autonomyMode: mode,
          ...(modeChanged ? { modeUpdatedAt: new Date().toISOString() } : {}),
        });
      }
      if (persist || previousMode !== mode) {
        audit({
          category: 'system',
          level: 'info',
          event: 'active_operator_mode_changed',
          actor: 'mode-controller',
          details: { previousMode, newMode: mode },
        });
        this.emit('modeChanged', mode);
      }
    } finally {
      this.applying = false;
    }
  }

  async start(username = 'system'): Promise<void> {
    await this.setMode('full', username);
  }

  async stop(username = 'system'): Promise<void> {
    await this.setMode('reactive', username);
  }

  async emergencyStop(username = 'system', options?: { detach?: boolean }): Promise<void> {
    const manager = getQueueManager();
    for (const task of manager.getAllTasks()) {
      if (task.source === 'autonomy') manager.cancel(task.id, 'Active Operator emergency stop');
    }
    enqueueConnectedEnvironmentStops(
      username,
      options?.detach === true ? 'Active Operator servo PWM release' : 'Active Operator emergency stop',
      Date.now(),
      options,
    );
    await this.setMode('reactive', username);
    audit({
      category: 'system',
      level: 'warn',
      event: 'active_operator_emergency_stop',
      actor: username,
      ...(options?.detach === true ? { details: { detach: true } } : {}),
    });
  }

  getStatus() {
    const mode = this.syncConfiguredModeIfChanged();
    const manager = getQueueManager();
    const robotAutonomyWork = (task: { source: string; handler: string; input: Record<string, any> }) => (
      task.source === 'autonomy'
      && isRobotAutonomyWorkItem(task)
    );
    const currentTask = manager.getAllTasks().find(task => robotAutonomyWork(task) && task.state === 'leased');
    const runtime = readRobotOperatorRuntimeState();
    const runtimeHealthy = mode === 'reactive'
      || Boolean(runtime && runtime.mode === mode && !['failed', 'stopped'].includes(runtime.lifecycle));
    return {
      mode,
      isExecuting: Boolean(currentTask),
      currentTask: currentTask || undefined,
      queueLength: manager.getAllTasks().length,
      lastActivityAt: manager.getHistory()[0]?.completedAt ?? null,
      health: runtimeHealthy ? 'healthy' as const : 'degraded' as const,
      healthMessage: !runtimeHealthy
        ? runtime?.mode === mode && runtime.lifecycle === 'failed'
          ? runtime.reason
          : `${mode} autonomy is selected, but Active Operator has not published an active runtime for that mode`
        : undefined,
    };
  }

  async reset(username = 'system'): Promise<void> {
    await this.setMode('reactive', username);
  }
}

let instance: ModeController | null = null;

export function getModeController(): ModeController {
  if (!instance) instance = new ModeController();
  return instance;
}

export function getOperatorMode(): AutonomyMode {
  return loadConfig().autonomyMode;
}
