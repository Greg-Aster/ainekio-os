/**
 * Monitor API Handlers
 *
 * Unified handlers for agent monitoring.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';
import { getAgentMonitorSnapshot, setAgentVariable } from '../../agents/agent-monitor.js';
import { isProfileLockedError } from '../../profiles/profile-sync.js';
import { getProfileLockReason } from '../profile-lock.js';
function requireOwnerUnlocked(req: UnifiedRequest): UnifiedResponse | null {
  if (
    !req?.user?.isAuthenticated
    || (req.user.role as string) === 'anonymous'
    || typeof req.user.username !== 'string'
    || !req.user.username.trim()
  ) {
    return { status: 401, error: 'Authentication required' };
  }

  if (req.user.role !== 'owner') {
    return { status: 403, error: 'Owner permission required' };
  }

  const lockReason = getProfileLockReason(req.user.username);
  if (lockReason) {
    return { status: 423, error: lockReason };
  }

  return null;
}

/**
 * GET /api/monitor - Get agent monitoring overview snapshot
 */
export async function handleGetMonitor(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerUnlocked(req);
  if (denied) return denied;

  const query = req.query ?? {};

  try {
    const view = query.view ?? 'overview';
    if (view !== 'overview') {
      return { status: 400, error: 'Invalid view parameter' };
    }

    const snapshot = getAgentMonitorSnapshot();
    return successResponse({
      ...snapshot,
      agents: snapshot.runningAgents,
    });
  } catch (error) {
    if (isProfileLockedError(error)) {
      return { status: 423, error: (error as Error).message };
    }
    console.error('[monitor] GET error:', error);
    return { status: 500, error: 'Failed to load agent monitor snapshot' };
  }
}

export async function handleSetMonitorAgentVariable(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerUnlocked(req);
  if (denied) return denied;

  try {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      return { status: 400, error: 'Request body must be an object' };
    }
    const body = req.body as Record<string, unknown>;
    const agent = typeof body.agent === 'string' ? body.agent.trim() : '';
    const key = typeof body.key === 'string' ? body.key.trim() : '';

    if (!agent || !key) {
      return { status: 400, error: 'agent and key are required' };
    }

    const agentData = setAgentVariable(agent, key, body.value);
    return successResponse({ success: true, agentData });
  } catch (error) {
    if (isProfileLockedError(error)) {
      return { status: 423, error: (error as Error).message };
    }
    const err = error as NodeJS.ErrnoException;
    const message = err?.message || '';
    if (err?.code || /[\\/]/.test(message)) {
      console.error('[monitor] Agent variable update failed:', error);
      return { status: 500, error: 'Failed to update agent variable' };
    }
    console.error('[monitor] Agent variable update rejected:', error);
    return { status: 400, error: message || 'Invalid agent variable update' };
  }
}
