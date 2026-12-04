import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';
import { isProfileEncrypted, isProfileUnlocked } from '../../encryption.js';
import { readLoggingConfig, updateLoggingConfig, type LoggingConfig } from '../../logger.js';
import { isProfileLockedError } from '../../profile-sync.js';
import { storageClient } from '../../storage-client.js';

type LogLevel = LoggingConfig['level'];

const VALID_LOG_LEVELS = new Set<LogLevel>(['debug', 'info', 'warn', 'error', 'none']);
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MIN_RETENTION_DAYS = 1;
const MAX_RETENTION_DAYS = 3650;

function isLogLevel(value: unknown): value is LogLevel {
  return typeof value === 'string' && VALID_LOG_LEVELS.has(value as LogLevel);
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
    return { status: 403, error: 'Owner role required' };
  }
  const lockReason = getProfileLockReason(req.user.username);
  if (lockReason) {
    return { status: 423, error: lockReason };
  }
  return null;
}

export async function handleGetLoggingConfig(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerUnlocked(req);
  if (denied) return denied;
  try {
    return successResponse(readLoggingConfig());
  } catch (error) {
    if (isProfileLockedError(error)) {
      return { status: 423, error: (error as Error).message };
    }
    console.error('[logging-config] GET error:', error);
    return { status: 500, error: 'Failed to read logging config' };
  }
}

export async function handleSetLoggingConfig(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerUnlocked(req);
  if (denied) return denied;

  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return { status: 400, error: 'Request body must be an object' };
  }

  const body = req.body as Record<string, unknown>;
  const updates: Partial<LoggingConfig> = {};

  if (body.level !== undefined) {
    if (!isLogLevel(body.level)) {
      return { status: 400, error: 'level must be one of debug, info, warn, error, or none' };
    }
    updates.level = body.level;
  }

  if (body.levels !== undefined) {
    if (!body.levels || typeof body.levels !== 'object' || Array.isArray(body.levels)) {
      return { status: 400, error: 'levels must be an object mapping module names to valid log levels' };
    }
    const cleanLevels: Record<string, LogLevel> = {};
    for (const [moduleName, levelValue] of Object.entries(body.levels as Record<string, unknown>)) {
      if (!moduleName.trim() || FORBIDDEN_KEYS.has(moduleName) || !isLogLevel(levelValue)) {
        return { status: 400, error: 'levels entries must have valid module names and log levels' };
      }
      cleanLevels[moduleName] = levelValue;
    }
    updates.levels = cleanLevels;
  }

  if (body.audit !== undefined) {
    if (!body.audit || typeof body.audit !== 'object' || Array.isArray(body.audit)) {
      return { status: 400, error: 'audit must be an object' };
    }
    const rawAudit = body.audit as Record<string, unknown>;
    const currentAudit = readLoggingConfig().audit;
    const nextAudit = { ...currentAudit };
    if (rawAudit.enabled !== undefined) {
      if (typeof rawAudit.enabled !== 'boolean') {
        return { status: 400, error: 'audit.enabled must be a boolean' };
      }
      nextAudit.enabled = rawAudit.enabled;
    }
    if (rawAudit.retentionDays !== undefined) {
      if (
        typeof rawAudit.retentionDays !== 'number'
        || !Number.isSafeInteger(rawAudit.retentionDays)
        || rawAudit.retentionDays < MIN_RETENTION_DAYS
        || rawAudit.retentionDays > MAX_RETENTION_DAYS
      ) {
        return { status: 400, error: `audit.retentionDays must be an integer between ${MIN_RETENTION_DAYS} and ${MAX_RETENTION_DAYS}` };
      }
      nextAudit.retentionDays = rawAudit.retentionDays;
    }
    updates.audit = nextAudit;
  }

  if (updates.level === undefined && updates.levels === undefined && updates.audit === undefined) {
    return { status: 400, error: 'At least one of level, levels, or audit is required' };
  }

  try {
    return successResponse({ success: true, config: updateLoggingConfig(updates) });
  } catch (error) {
    if (isProfileLockedError(error)) {
      return { status: 423, error: (error as Error).message };
    }
    console.error('[logging-config] POST error:', error);
    return { status: 500, error: 'Failed to save logging config' };
  }
}
