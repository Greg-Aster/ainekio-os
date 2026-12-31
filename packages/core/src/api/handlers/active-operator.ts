/**
 * Active Operator API Handlers
 *
 * Unified handlers for active operator projection (/api/queue-stream),
 * configuration (POST /api/active-operator/config), and control
 * (POST /api/active-operator/control).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { audit } from '../../system/audit.js';
import { isAgentRunning } from '../../agents/agent-monitor-registry.js';
import { startAgentProcess } from '../../agents/agent-process-runner.js';
import { getModeController, loadActiveOperatorConfig, updateActiveOperatorConfig } from '../../active-operator/index.js';
import { getQueueManager } from '../../queue/index.js';
import type { AutonomyMode } from '../../queue/types.js';
import { isRobotAutonomyWorkItem, loadRobotOperatorConfig, readRobotOperatorRuntimeState } from '../../robot/robot-operator.js';
import { agencyFailure, agencySuccess, mapAgencyHandlerError, rejectUnknownKeys, requireOwnerAgencyAccess, validatePlainObjectBody } from './agency-access.js';
import { getProfileLockReason } from '../profile-lock.js';

const ROBOT_OPERATOR_SERVICE = 'robot-operator';
const MAX_SEMI_ASSESSMENT_MINUTES = 10_080; // 7 days

type ControlAction = 'set-mode' | 'emergency-stop';

const CONFIG_KEYS = new Set(['autonomyMode', 'semiAssessmentMinutes']);
const SET_MODE_KEYS = new Set(['action', 'mode']);
const EMERGENCY_STOP_KEYS = new Set(['action', 'detach']);

async function ensureRobotOperatorRunning(actor: string, source: string): Promise<void> {
  if (!loadRobotOperatorConfig().enabled) return;
  if (isAgentRunning(ROBOT_OPERATOR_SERVICE)) return;
  const started = await startAgentProcess(ROBOT_OPERATOR_SERVICE, {
    actor,
    source,
    useBootstrap: true,
    detached: true,
    waitForMs: 5000,
    checkLock: true,
  });
  if (!started.started && !started.alreadyRunning) {
    throw new Error(started.error || 'Failed to start Active Operator service');
  }
}

/**
 * Shared Active Operator status projection consumed by /api/queue-stream SSE.
 */
export async function readActiveOperatorStatus(username?: string, isOwner = false) {
  const controller = getModeController();
  const modeStatus = controller.getStatus();
  const manager = getQueueManager();
  const activeWork = manager.getAllTasks();
  const visibleActiveWork = isOwner
    ? activeWork
    : (username ? activeWork.filter(task => task.username === username) : []);
  const allWork = isOwner ? [...activeWork, ...manager.getHistory()] : [];
  const autonomyEpisodes = isOwner
    ? allWork
      .filter(task => task.handler.startsWith('workflow.') && isRobotAutonomyWorkItem(task))
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .slice(0, 12)
      .map(task => {
        const child = task.metadata?.childAgent || task.input?.agentId || task.handler.slice('workflow.'.length);
        const cycleId = typeof task.result?.cycle?.cycleId === 'string'
          ? task.result.cycle.cycleId
          : typeof task.input?.cycleId === 'string'
            ? task.input.cycleId
            : task.correlationId;
        const related = allWork
          .filter(candidate => candidate.id !== task.id && (
            candidate.parentTaskId === task.id
            || Boolean(cycleId && candidate.correlationId === cycleId)
          ))
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
        const activeRelated = related.find(candidate => ['queued', 'leased', 'waiting'].includes(candidate.state));
        const failedRelated = related.find(candidate => candidate.state === 'failed' || candidate.state === 'cancelled');
        const latestRelated = related[0];
        const state = activeRelated?.state || failedRelated?.state || latestRelated?.state || task.state;
        const outcome = task.error?.message
          || task.result?.reason
          || failedRelated?.error?.message
          || failedRelated?.cancellationReason
          || (activeRelated ? `${activeRelated.handler} ${activeRelated.state}` : undefined)
          || (latestRelated ? `completed through ${latestRelated.handler}` : undefined)
          || (task.result?.queued ? 'stimulus queued' : task.state);
        return {
          id: task.id,
          child,
          handler: task.handler,
          state,
          source: task.source,
          createdAt: task.createdAt,
          startedAt: task.startedAt,
          completedAt: task.completedAt,
          downstreamCount: related.length,
          outcome: typeof outcome === 'string' ? outcome.slice(0, 500) : task.state,
        };
      })
    : [];

  let operations: unknown[] = [];
  let assessments: unknown[] = [];
  let catalogSalience: unknown = null;
  if (isOwner && username) {
    const lockReason = getProfileLockReason(username);
    if (lockReason) {
      throw new Error(lockReason);
    }
    const { readActiveOperatorCatalogStatus } = await import('../../nodes/robot-operator/task-catalog.node.js');
    const catalogStatus = await readActiveOperatorCatalogStatus(username, allWork, 12);
    operations = catalogStatus.operations;
    assessments = catalogStatus.assessments;
    catalogSalience = catalogStatus.salience ?? null;
  }
  const runtimeState = isOwner ? readRobotOperatorRuntimeState() : null;
  return {
    ...(isOwner ? { configuration: loadActiveOperatorConfig() } : {}),
    operations,
    assessments,
    salience: isOwner ? (catalogSalience ?? (modeStatus.mode !== 'reactive' ? runtimeState?.salience ?? null : null)) : null,
    mode: modeStatus.mode,
    isExecuting: isOwner ? modeStatus.isExecuting : false,
    currentTask: isOwner ? (modeStatus.currentTask || null) : null,
    health: modeStatus.health,
    healthMessage: isOwner ? modeStatus.healthMessage : undefined,
    robotOperator: {
      runtime: runtimeState,
      episodes: autonomyEpisodes,
    },
    queue: {
      length: visibleActiveWork.length,
      tasks: visibleActiveWork.slice(0, 10).map(task => ({
        id: task.id,
        type: task.type,
        handler: task.handler,
        state: task.state,
        priority: task.priority,
        source: task.source,
        createdAt: task.createdAt,
      })),
      hasUserMessages: visibleActiveWork.some(task => task.type === 'user_message'),
    },
  };
}

/**
 * POST /api/active-operator/config (owner only)
 */
export async function handleUpdateActiveOperatorConfig(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAgencyAccess(req, {
    forbiddenMessage: 'Only owner can modify active operator config',
  });
  if (denied) return denied;

  const parsedBody = validatePlainObjectBody(req.body, 'Active operator config');
  if (!parsedBody.ok) return parsedBody.response;

  const unknownKey = rejectUnknownKeys(parsedBody.value, CONFIG_KEYS, 'active operator config field');
  if (unknownKey) return unknownKey;

  const input = parsedBody.value;
  const requestedMode = input.autonomyMode as AutonomyMode | undefined;
  const semiAssessmentMinutes = input.semiAssessmentMinutes;

  if (requestedMode !== undefined && (typeof requestedMode !== 'string' || !['reactive', 'semi', 'full'].includes(requestedMode))) {
    return agencyFailure('autonomyMode must be reactive, semi, or full', 400);
  }
  if (
    semiAssessmentMinutes !== undefined
    && (
      typeof semiAssessmentMinutes !== 'number'
      || !Number.isFinite(semiAssessmentMinutes)
      || semiAssessmentMinutes <= 0
      || semiAssessmentMinutes > MAX_SEMI_ASSESSMENT_MINUTES
    )
  ) {
    return agencyFailure(
      `semiAssessmentMinutes must be a positive number up to ${MAX_SEMI_ASSESSMENT_MINUTES}`,
      400,
    );
  }

  const username = req.user.username.trim();

  try {
    // Only update semiAssessmentMinutes via state-persister; let ModeController.setMode
    // exclusively own autonomyMode transitions so modeUpdatedAt and activation baselines stay consistent.
    if (semiAssessmentMinutes !== undefined) {
      updateActiveOperatorConfig({ semiAssessmentMinutes });
    }
    if (requestedMode !== undefined) {
      await getModeController().setMode(requestedMode, username);
      if (requestedMode === 'semi' || requestedMode === 'full') {
        await ensureRobotOperatorRunning(username, 'api/active-operator/config');
      }
    }

    const updated = loadActiveOperatorConfig();
    const persistedDetails = {
      ...(requestedMode !== undefined ? { autonomyMode: requestedMode } : {}),
      ...(semiAssessmentMinutes !== undefined ? { semiAssessmentMinutes } : {}),
    };
    if (Object.keys(persistedDetails).length > 0) {
      audit({
        category: 'system',
        level: 'info',
        event: 'active_operator_config_updated',
        actor: username,
        details: persistedDetails,
      });
    }

    return agencySuccess({ ...updated, autonomyMode: getModeController().mode });
  } catch (error) {
    return mapAgencyHandlerError(error, 'Failed to update active operator config', {
      logPrefix: '[active-operator/config] POST',
    });
  }
}

/**
 * POST /api/active-operator/control (owner only)
 */
export async function handleActiveOperatorControl(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAgencyAccess(req, {
    forbiddenMessage: 'Only owner can control active operator',
  });
  if (denied) return denied;

  const parsedBody = validatePlainObjectBody(req.body, 'Active operator control payload');
  if (!parsedBody.ok) return parsedBody.response;

  const body = parsedBody.value;
  const action = body.action as ControlAction;

  if (typeof action !== 'string' || (action !== 'set-mode' && action !== 'emergency-stop')) {
    return agencyFailure('Invalid action. Use: set-mode, emergency-stop', 400);
  }

  const username = req.user.username.trim();

  try {
    let result: { success: boolean; mode: string; message: string };
    const controller = getModeController();

    if (action === 'set-mode') {
      const unknownKey = rejectUnknownKeys(body, SET_MODE_KEYS, 'set-mode field');
      if (unknownKey) return unknownKey;

      const mode = body.mode as AutonomyMode;
      if (typeof mode !== 'string' || !['reactive', 'semi', 'full'].includes(mode)) {
        return agencyFailure('mode must be reactive, semi, or full', 400);
      }
      await controller.setMode(mode, username);
      if (mode === 'semi' || mode === 'full') {
        await ensureRobotOperatorRunning(username, 'api/active-operator/control');
      }
      result = { success: true, mode, message: `${mode} mode enabled` };
    } else {
      const unknownKey = rejectUnknownKeys(body, EMERGENCY_STOP_KEYS, 'emergency-stop field');
      if (unknownKey) return unknownKey;

      if (body.detach !== undefined && typeof body.detach !== 'boolean') {
        return agencyFailure('detach must be a boolean', 400);
      }
      const detach = body.detach === true;
      await controller.emergencyStop(username, detach ? { detach: true } : undefined);
      result = {
        success: true,
        mode: 'reactive',
        message: detach
          ? 'Active Operator emergency stopped and released servo PWM'
          : 'Active Operator emergency stopped',
      };
    }

    audit({
      category: 'system',
      level: 'info',
      event: 'active_operator_control',
      actor: username,
      details: {
        action,
        result: result.mode,
        message: result.message,
      },
    });

    return agencySuccess(result);
  } catch (error) {
    return mapAgencyHandlerError(error, 'Failed to control active operator', {
      logPrefix: '[active-operator/control] POST',
    });
  }
}
