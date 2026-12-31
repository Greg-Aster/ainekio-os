/**
 * Training Logs API Handler
 *
 * GET recent audit logs for training events.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { queryAuditLog, type AuditEntry } from '../../system/audit.js';
import {
  mapTrainingHandlerError,
  requireOwnerTrainingAccess,
  trainingFailure,
  trainingSuccess,
} from './training-access.js';

export const TRAINING_AUDIT_EVENT_PATTERN = /^(?:full_cycle_|adapter_|curator_|builder_|training_)|^(?:dataset_prepared|samples_collected)$/;

export function readTrainingAuditLogsForUser(
  username: string,
  limit: number,
  signal?: AbortSignal,
): AuditEntry[] {
  const logs: AuditEntry[] = [];
  const today = new Date().toISOString().slice(0, 10);
  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  for (const date of [today, yesterday]) {
    if (logs.length >= limit) break;
    logs.push(
      ...queryAuditLog({
        date,
        limit: limit - logs.length,
        signal,
        match: entry =>
          (entry.details?.username === username || entry.actor === username)
          && TRAINING_AUDIT_EVENT_PATTERN.test(entry.event || ''),
      }).entries,
    );
  }
  logs.reverse();
  return logs;
}

function parseMaxLines(raw: string | undefined): number | null {
  if (raw === undefined) return 100;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 5000) return null;
  return parsed;
}

/**
 * GET /api/training/logs - Get recent training audit logs
 */
export async function handleGetTrainingLogs(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;

  const maxLines = parseMaxLines(req.query?.maxLines);
  if (maxLines === null) {
    return trainingFailure('maxLines must be from 1 to 5000', 400);
  }

  try {
    const logs = readTrainingAuditLogsForUser(req.user.username.trim(), maxLines, req.signal);
    return trainingSuccess({
      success: true,
      logs,
      count: logs.length,
    });
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to load training logs', {
      logPrefix: '[training-logs]',
    });
  }
}
