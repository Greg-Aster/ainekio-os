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
import { isProfileEncrypted, isProfileUnlocked } from '../../encryption.js';
import { isProfileLockedError } from '../../profile-sync.js';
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
  return 'awake';
}

function getProfileLockReason(username: string): string | null {
  const status = storageClient.status(username);
  if (!status.available && status.error && isProfileLockedError(new Error(status.error))) {
    return status.error;
  }
  const resolved = storageClient.resolvePath({
    username,
    category: 'config',
    subcategory: 'etc',
    relativePath: 'sleep.json',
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

function readSleepConfigReadOnly(username?: string): SleepConfig {
  if (username && username !== 'system') {
    const lockReason = getProfileLockReason(username);
    if (lockReason) {
      throw new Error(lockReason);
    }
    const result = storageClient.readSync({
      username,
      category: 'config',
      subcategory: 'etc',
      relativePath: 'sleep.json',
      encoding: 'utf8',
    });
    if (!result.success && result.error && isProfileLockedError(new Error(result.error))) {
      throw new Error(result.error);
    }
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

export function readSleepStatusSnapshot(username: string, isOwner: boolean) {
  const lockReason = getProfileLockReason(username);
  if (lockReason) {
    throw new Error(lockReason);
  }
  const runtime = readSleepRuntimeState();
  const visibleCurrent = runtime.currentSession
    && (isOwner || runtime.currentSession.username === username)
    ? runtime.currentSession
    : undefined;
  const recentSessions = runtime.recentSessions.filter(
    session => isOwner || session.username === username,
  );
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
  return {
    status: determineState(visibleCurrent),
    phase: visibleCurrent ? runtime.phase : 'awake',
    config: readSleepConfigReadOnly(username),
    currentSession,
    recentSessions,
    configuredStages,
    lastChecked: new Date().toISOString(),
  };
}

/**
 * GET /api/sleep-status - Get current sleep/dream state
 */
export async function handleGetSleepStatus(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (
    !req?.user?.isAuthenticated
    || (req.user.role as string) === 'anonymous'
    || typeof req.user.username !== 'string'
    || !req.user.username.trim()
  ) {
    return { status: 401, error: 'Authentication required' };
  }

  try {
    return successResponse(readSleepStatusSnapshot(req.user.username, req.user.role === 'owner'));
  } catch (error) {
    if (isProfileLockedError(error)) {
      return { status: 423, error: (error as Error).message };
    }
    console.error('[sleep-status] GET error:', error);
    return { status: 500, error: 'Failed to read sleep status' };
  }
}
