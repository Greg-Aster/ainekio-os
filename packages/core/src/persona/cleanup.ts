/**
 * Session Cleanup Utility
 *
 * Cleans up old persona interview sessions based on age and status.
 * Can be run manually or scheduled via cron.
 */

import { audit } from '../system/audit.js';
import { getUserContext } from '../storage/context.js';
import {
  listSessions,
  loadSession,
  removeSessionRecord,
  resolvePersonaInterviewsPath,
  type SessionStatus,
} from './session-manager.js';

export interface CleanupOptions {
  maxAgeInDays: number; // Sessions older than this will be cleaned up
  statuses?: SessionStatus[]; // Only cleanup these statuses
  dryRun?: boolean; // If true, only report what would be cleaned, don't actually clean
  archiveBeforeDelete?: boolean; // If true, move to archive instead of deleting
}

export interface CleanupResult {
  cleaned: number;
  archived: number;
  errors: number;
  sessions: Array<{
    sessionId: string;
    status: string;
    age: number;
    action: 'cleaned' | 'archived' | 'error' | 'skipped';
    reason?: string;
  }>;
}

const DEFAULT_CLEANUP_STATUSES: SessionStatus[] = [
  'aborted',
  'completed',
  'finalized',
  'applied',
];
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function isGuestUsername(username: string): boolean {
  return username.trim().toLowerCase() === 'guest';
}

/**
 * Clean up old persona interview sessions
 */
export async function cleanupSessions(
  username: string,
  options: Partial<CleanupOptions> = {},
): Promise<CleanupResult> {
  if (!username || !username.trim()) {
    throw new Error('Persona session cleanup requires a username');
  }
  const ctx = getUserContext();
  if (isGuestUsername(username) || (ctx && (ctx.role === 'guest' || isGuestUsername(ctx.username)))) {
    throw new Error('Guest users cannot clean up persona interview sessions');
  }
  if (ctx && ctx.username !== username) {
    throw new Error('User context mismatch');
  }

  const maxAgeInDays = options.maxAgeInDays ?? 30;
  if (typeof maxAgeInDays !== 'number' || !Number.isFinite(maxAgeInDays) || maxAgeInDays < 0) {
    throw new Error('Cleanup maxAgeInDays must be a non-negative finite number');
  }
  const statuses = options.statuses ?? DEFAULT_CLEANUP_STATUSES;
  const dryRun = options.dryRun ?? false;
  const archiveBeforeDelete = options.archiveBeforeDelete ?? true;

  const result: CleanupResult = {
    cleaned: 0,
    archived: 0,
    errors: 0,
    sessions: [],
  };

  try {
    // Fail closed on locked or read-only fallback profiles before mutating.
    if (!dryRun) {
      resolvePersonaInterviewsPath(username);
    }

    const sessions = await listSessions(username);
    const now = Date.now();
    const maxAgeMs = maxAgeInDays * MS_PER_DAY;

    for (const sessionMeta of sessions) {
      let ageDays = 0;
      let status: string = sessionMeta.status;

      try {
        const loaded = await loadSession(username, sessionMeta.sessionId);
        const createdTimestamp = Date.parse(sessionMeta.createdAt);
        const validTimestamp = Number.isFinite(createdTimestamp);
        const ageMs = validTimestamp ? now - createdTimestamp : Number.NaN;
        ageDays = validTimestamp ? Math.floor(ageMs / MS_PER_DAY) : 0;

        if (!loaded) {
          result.sessions.push({
            sessionId: sessionMeta.sessionId,
            status,
            age: ageDays,
            action: 'error',
            reason: 'Session file not found',
          });
          result.errors++;
          continue;
        }

        status = loaded.status;

        if (!validTimestamp) {
          result.sessions.push({
            sessionId: sessionMeta.sessionId,
            status,
            age: 0,
            action: 'error',
            reason: 'Invalid session createdAt timestamp',
          });
          result.errors++;
          continue;
        }

        const shouldClean = ageMs > maxAgeMs && statuses.includes(loaded.status);
        if (!shouldClean) {
          result.sessions.push({
            sessionId: sessionMeta.sessionId,
            status,
            age: ageDays,
            action: 'skipped',
            reason: `Age: ${ageDays}d, Status: ${status}`,
          });
          continue;
        }

        if (dryRun) {
          result.sessions.push({
            sessionId: sessionMeta.sessionId,
            status,
            age: ageDays,
            action: archiveBeforeDelete ? 'archived' : 'cleaned',
            reason: `Would be ${archiveBeforeDelete ? 'archived' : 'deleted'}`,
          });
          if (archiveBeforeDelete) {
            result.archived++;
          } else {
            result.cleaned++;
          }
          continue;
        }

        // Delegate record + artifact archival/deletion to session-manager's storageClient-backed owner.
        await removeSessionRecord(username, sessionMeta.sessionId, archiveBeforeDelete);
        if (archiveBeforeDelete) {
          result.sessions.push({
            sessionId: sessionMeta.sessionId,
            status,
            age: ageDays,
            action: 'archived',
          });
          result.archived++;
        } else {
          result.sessions.push({
            sessionId: sessionMeta.sessionId,
            status,
            age: ageDays,
            action: 'cleaned',
          });
          result.cleaned++;
        }
      } catch (error) {
        result.sessions.push({
          sessionId: sessionMeta.sessionId,
          status,
          age: Number.isFinite(ageDays) ? ageDays : 0,
          action: 'error',
          reason: (error as Error).message,
        });
        result.errors++;
      }
    }

    if (!dryRun && (result.cleaned > 0 || result.archived > 0)) {
      audit({
        level: 'info',
        category: 'action',
        event: 'persona_sessions_cleaned',
        details: {
          username,
          cleaned: result.cleaned,
          archived: result.archived,
          errors: result.errors,
          maxAgeDays: maxAgeInDays,
        },
        actor: 'system',
      });
    }

    return result;
  } catch (error) {
    console.error('[cleanup] Error during cleanup:', error);
    throw error;
  }
}
