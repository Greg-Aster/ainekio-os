/**
 * Active Operator autonomy-mode controller.
 *
 * It owns no queue and executes no task. It only selects the operating mode;
 * Robot Operator owns robot-side autonomy admission.
 */

import { EventEmitter } from 'node:events';
import { audit } from '../audit.js';
import { enqueueConnectedEnvironmentStops } from '../environment-interface/store.js';
import { ensureQueueSystemStarted, getQueueManager } from '../queue/index.js';
import type { AutonomyMode } from '../queue/types.js';
import { isRobotAutonomyWorkItem, readRobotOperatorRuntimeState } from '../robot-operator.js';
import { readLastActiveUsername } from '../system-activity.js';
import { loadConfig, saveConfig } from './state-persister.js';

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
      if (mode === 'reactive') {
        const manager = getQueueManager();
        for (const task of manager.getAllTasks()) {
          const robotAutonomyWork = isRobotAutonomyWorkItem(task)
            || task.metadata?.producer === 'robot-autonomy-controller'
            || task.metadata?.requestedBy === 'robot-autonomy-controller'
            || task.input?.triggeredBy === 'robot-autonomy-controller';
          if (task.source === 'autonomy' && robotAutonomyWork) {
            manager.cancel(task.id, 'Robot Operator disabled by Active Operator reactive mode');
          }
        }
      }
      this.currentMode = mode;
      if (persist) {
        saveConfig({ ...config, autonomyMode: mode });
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
