/**
 * Sleep Status API Handlers
 *
 * Unified handlers for sleep/dream status.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import fs from 'node:fs';
import path from 'node:path';
import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';
import { isLocked } from '../../locks.js';
import { createDefaultSleepConfig, normalizeSleepConfig, type SleepConfig } from '../../sleep-config.js';
import { storageClient } from '../../storage-client.js';
import { systemPaths } from '../../path-builder.js';
import { readSleepRuntimeState, type SleepSessionRuntime } from '../../sleep-runtime.js';
import { SLEEP_WORKFLOW_STAGES } from '../../queue/sleep-workflow.js';
import { getQueueManager } from '../../queue/unified-queue-manager.js';

type SleepState = 'awake' | 'sleeping' | 'dreaming';

function determineState(session?: SleepSessionRuntime): SleepState {
  if (session?.currentStageId === 'dream') return 'dreaming';
  if (session) return 'sleeping';
  if (isLocked('agent-dreamer')) return 'dreaming';
  if (isLocked('service-sleep')) return 'sleeping';
  return 'awake';
}

function readSleepConfigReadOnly(username?: string): SleepConfig {
  if (username && username !== 'system') {
    const result = storageClient.readSync({
      username,
      category: 'config',
      subcategory: 'etc',
      relativePath: 'sleep.json',
      encoding: 'utf8',
    });
    if (result.success && typeof result.data === 'string') {
      try {
        return normalizeSleepConfig(JSON.parse(result.data));
      } catch {
        // Fall through to system template or defaults
      }
    }
  }

  const systemSleepPath = path.join(systemPaths.etc, 'sleep.json');
  if (fs.existsSync(systemSleepPath)) {
    try {
      return normalizeSleepConfig(JSON.parse(fs.readFileSync(systemSleepPath, 'utf8')));
    } catch {
      // Fall through to defaults
    }
  }

  return createDefaultSleepConfig();
}

/**
 * GET /api/sleep-status - Get current sleep/dream state
 */
export async function handleGetSleepStatus(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { user } = req;

  if (!user.isAuthenticated) {
    return { status: 401, error: 'Authentication required' };
  }

  try {
    const runtime = readSleepRuntimeState();
    const visibleCurrent = user.isAuthenticated
      && runtime.currentSession
      && (user.role === 'owner' || runtime.currentSession.username === user.username)
      ? runtime.currentSession
      : undefined;
    const recentSessions = user.isAuthenticated
      ? runtime.recentSessions.filter(session => user.role === 'owner' || session.username === user.username)
      : [];
    const queue = getQueueManager();
    const currentSession = visibleCurrent ? {
      ...visibleCurrent,
      stages: visibleCurrent.stages.map(stage => {
        const task = stage.taskId ? queue.getTask(stage.taskId) : null;
        return {
          ...stage,
          state: task?.state === 'leased' ? 'running' : stage.state,
          queueState: task?.state,
          attempt: task?.attempt,
          maxAttempts: task?.maxAttempts,
        };
      }),
    } : null;
    const configuredStages = SLEEP_WORKFLOW_STAGES.map(stage => ({
      id: stage.id,
      displayName: stage.displayName,
      handler: stage.handler,
    }));
    return successResponse({
      status: determineState(visibleCurrent),
      phase: visibleCurrent ? runtime.phase : 'awake',
      config: readSleepConfigReadOnly(user.isAuthenticated ? user.username : undefined),
      currentSession,
      recentSessions,
      configuredStages,
      lastChecked: new Date().toISOString(),
    });
  } catch (error) {
    console.error('[sleep-status] GET error:', error);
    return { status: 500, error: 'Failed to read sleep status' };
  }
}
