/**
 * Agent Handler - Start autonomous agents
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { audit, getAgentMonitorSnapshot, startAgentProcess, stopAllAgents } from '../../index.js';
import { getAgentCatalogService } from '../../agent-catalog.js';
import { isProfileEncrypted, isProfileUnlocked } from '../../encryption.js';
import { isProfileLockedError } from '../../profile-sync.js';
import { ensureQueueSystemStarted } from '../../queue/index.js';
import { storageClient } from '../../storage-client.js';
import {
  clearAgentFailure,
  isAgentRunning,
  stopAgent,
} from '../../agent-monitor-registry.js';

type AgentControlAction = 'restart-core' | 'stop' | 'restart' | 'clear-failure';

interface RunAgentResponse {
  success: boolean;
  agent: string;
  pid?: number;
  error?: string;
  exitCode?: number | null;
  stderr?: string;
  stdout?: string;
  completed?: boolean;
  alreadyRunning?: boolean;
  taskId?: string;
  queued?: boolean;
}

function json(data: Record<string, unknown>, status = 200): UnifiedResponse {
  return { status, data };
}

function getProfileLockReason(username: string): string | null {
  const status = storageClient.status(username);
  if (!status.available && status.error && isProfileLockedError(new Error(status.error))) {
    return status.error;
  }
  const resolved = storageClient.resolveProfileRoot(username);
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

function requireOwnerUnlocked(req: UnifiedRequest, useMessageField = false): UnifiedResponse | null {
  const fail = (status: number, text: string): UnifiedResponse => (
    useMessageField ? json({ success: false, message: text }, status) : json({ success: false, error: text }, status)
  );
  if (
    !req?.user?.isAuthenticated
    || (req.user.role as string) === 'anonymous'
    || typeof req.user.username !== 'string'
    || !req.user.username.trim()
  ) {
    return fail(401, 'Authentication required');
  }
  if (req.user.role !== 'owner') {
    return fail(403, 'Owner permission required');
  }
  const lockReason = getProfileLockReason(req.user.username);
  if (lockReason) {
    return fail(423, lockReason);
  }
  return null;
}

async function runAllowedService(agentName: string, args: string[], actor: string, triggerUsername?: string): Promise<RunAgentResponse> {
  try {
    const catalogAgent = getAgentCatalogService().getAgent(agentName);
    if (!catalogAgent?.sourceReady) {
      return { success: false, agent: agentName, error: `Agent '${agentName}' is not installed or its executable is missing` };
    }
    if (catalogAgent.lifecycle !== 'service' || !catalogAgent.serviceRegistered) {
      return { success: false, agent: agentName, error: `${agentName} is finite work and must run through the Work Coordinator` };
    }
    if (!catalogAgent.enabled) {
      return { success: false, agent: agentName, error: `${agentName} is disabled in services.json` };
    }

    const result = await startAgentProcess(agentName, {
      actor,
      source: 'api/agents/run',
      args,
      triggerUsername,
      useBootstrap: true,
      waitForMs: 5000,
      checkLock: true,
    });

    return {
      success: Boolean(result.success),
      agent: result.agent,
      pid: result.pid,
      error: result.error,
      exitCode: result.exitCode,
      stderr: result.stderr,
      stdout: result.stdout,
      completed: result.completed,
      alreadyRunning: result.alreadyRunning,
    };
  } catch (error) {
    console.error(`[agent-run] Failed to start service ${agentName}:`, error);
    return {
      success: false,
      agent: agentName,
      error: `Failed to start service '${agentName}'`,
    };
  }
}

/**
 * POST /api/agents/control
 */
export async function handleAgentsControl(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const denied = requireOwnerUnlocked(req, true);
    if (denied) return denied;

    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return json({ success: false, message: 'Request body must be an object' }, 400);
    }

    const { action, agent: rawAgent } = req.body as { action?: unknown; agent?: unknown };

    if (
      typeof action !== 'string'
      || !['restart-core', 'stop', 'restart', 'clear-failure'].includes(action)
    ) {
      return json({ success: false, message: 'Invalid action' }, 400);
    }

    const typedAction = action as AgentControlAction;
    const actor = req.user.username;
    if (typedAction === 'stop' || typedAction === 'restart' || typedAction === 'clear-failure') {
      const agent = typeof rawAgent === 'string' ? rawAgent.trim() : '';
      if (!agent) {
        return json({ success: false, message: 'Agent name is required' }, 400);
      }
      const catalogAgent = getAgentCatalogService().getAgent(agent);
      if (!catalogAgent) {
        return json({ success: false, message: `Agent '${agent}' cannot be controlled from the UI` }, 400);
      }

      if (typedAction === 'clear-failure') {
        clearAgentFailure(agent);
        return json({ success: true, agent, message: `Cleared ${agent} failure` });
      }

      if (catalogAgent.lifecycle !== 'service' || !catalogAgent.serviceRegistered) {
        return json({ success: false, agent, message: `${agent} is finite work; manage its task through the Work Coordinator` }, 409);
      }

      if (typedAction === 'stop') {
        const result = await stopAgent(agent);
        return json({ success: result.success, agent, message: result.message, result }, result.success ? 200 : 409);
      }

      const wasRunning = isAgentRunning(agent);
      if (wasRunning) {
        const stopResult = await stopAgent(agent);
        if (!stopResult.success) {
          return json({ success: false, agent, message: stopResult.message, result: stopResult }, 409);
        }
      }

      const result = await runAllowedService(agent, [], actor, req.user.username);
      return json({
        ...result,
        message: result.success
          ? `${agent} ${wasRunning ? 'restarted' : 'started'}`
          : result.error || `Failed to restart ${agent}`,
      }, result.success ? 200 : (result.alreadyRunning ? 409 : 400));
    }

    const stopSummary = await stopAllAgents(false);
    audit({
      level: 'info',
      category: 'system',
      event: 'agent_bulk_stop',
      details: stopSummary,
      actor,
    });

    const bootAgents = getAgentMonitorSnapshot().bootAgents
      .filter(agent => agent.enabled && agent.startOnSystemBoot)
      .map(agent => agent.agentId);
    const agentsToRestart = [...new Set(bootAgents)];
    const results = await Promise.all(agentsToRestart.map(agent => startAgentProcess(agent, {
      actor,
      source: 'api/agents/control',
      useBootstrap: true,
      detached: true,
      waitForMs: 5_000,
      checkLock: true,
    })));
    const started = results.filter(r => r.started);
    const already = results.filter(r => r.alreadyRunning);
    const failures = results.filter(r => !r.started && !r.alreadyRunning);

    return json({
      success: failures.length === 0,
      message: `Restarted ${started.length}/${agentsToRestart.length} configured startup agent(s)`,
      summary: stopSummary,
      started,
      already,
      failures,
    }, failures.length ? 207 : 200);
  } catch (error) {
    if (isProfileLockedError(error)) {
      return json({ success: false, message: (error as Error).message }, 423);
    }
    console.error('[agent-control] Action failed:', error);
    return json({ success: false, message: 'Internal error' }, 500);
  }
}

/**
 * POST /api/agents/run
 */
export async function handleRunAgent(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const denied = requireOwnerUnlocked(req, false);
    if (denied) return denied;

    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return json({ success: false, error: 'Request body must be an object' }, 400);
    }

    const body = req.body as { agent?: unknown; args?: unknown };
    const agent = typeof body.agent === 'string' ? body.agent.trim() : '';

    if (!agent) {
      return json({ success: false, error: 'Agent name is required' }, 400);
    }

    let args: string[] = [];
    if (body.args !== undefined) {
      if (
        !Array.isArray(body.args)
        || !body.args.every((item): item is string => typeof item === 'string' && !item.includes('\0'))
      ) {
        return json({ success: false, error: 'args must be an array of strings' }, 400);
      }
      args = body.args;
    }

    const catalogAgent = getAgentCatalogService().getAgent(agent);
    let result: RunAgentResponse;
    if (!catalogAgent || !catalogAgent.sourceReady) {
      result = { success: false, agent, error: `Agent '${agent}' is not installed or its executable is missing` };
    } else if (!catalogAgent.canRun) {
      result = { success: false, agent, error: catalogAgent.owner === 'robot-operator'
        ? `Agent '${agent}' is disabled in Robot Operator configuration`
        : catalogAgent.triggerRegistered || catalogAgent.serviceRegistered
          ? `Agent '${agent}' is disabled in its lifecycle configuration`
          : `Agent '${agent}' requires explicit Agent Catalog registration before it can run` };
    } else if (catalogAgent.lifecycle === 'service') {
      result = await runAllowedService(agent, args, req.user.username, req.user.username);
    } else {
      const system = await ensureQueueSystemStarted();
      if (catalogAgent.owner === 'robot-operator') {
        const task = system.enqueueRobotOperatorChild(agent, req.user.username, args);
        result = { success: true, agent, taskId: task.id, queued: true };
      } else if (catalogAgent.triggerRegistered) {
        const taskId = system.triggerAgent(agent, req.user.username, args);
        result = taskId
          ? { success: true, agent, taskId, queued: true }
          : { success: false, agent, error: `Trigger '${agent}' did not admit work; check its enabled state and Trigger Manager health` };
      } else {
        const task = system.enqueueFiniteAgent(agent, req.user.username, args);
        result = { success: true, agent, taskId: task.id, queued: true };
      }
    }
    const status = result.success ? (result.queued ? 202 : 200) : (result.alreadyRunning ? 409 : 400);

    return {
      status,
      data: result,
    };
  } catch (error) {
    if (isProfileLockedError(error)) {
      return json({ success: false, error: (error as Error).message }, 423);
    }
    console.error('[agent-run] Failed:', error);
    return json({ success: false, error: 'Internal error' }, 500);
  }
}
