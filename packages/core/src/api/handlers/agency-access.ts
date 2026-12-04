/**
 * Shared Fail-Closed Access, Validation, Cache-Control, and Error-Sanitization Helpers
 * for Agency, Active Operator, Curiosity, Mood/Psychoanalyzer, and System-Error APIs.
 *
 * All handlers using this module enforce:
 * - Fail-closed 401 (authenticated, non-anonymous, non-empty username, and live session check when sessionId is present)
 * - Fail-closed 403 (owner-only or non-guest enforcement)
 * - Fail-closed 423 (AES-256 profile lock pre-check and error mapping)
 * - Cache-Control: no-store on all responses
 * - Plain-object & prototype-pollution-free body validation
 * - Sanitized 5xx errors that never leak host filesystem paths or stack traces
 */

import path from 'node:path';
import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { isProfileEncrypted, isProfileUnlocked } from '../../encryption.js';
import { isProfileLockedError } from '../../profile-sync.js';
import { validateSession } from '../../sessions.js';
import { storageClient } from '../../storage-client.js';

export const NO_STORE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Cache-Control': 'no-store',
});

export const AGENCY_SSE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Content-Type': 'text/event-stream',
  'Cache-Control': 'no-store',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no',
});

export const DESIRE_ID_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
export const SCRATCHPAD_FILENAME_PATTERN = /^[a-zA-Z0-9._-]+\.json$/;
export const CURIOSITY_QUESTION_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,199}$/;

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const HOST_PATH_PATTERN = /(?:[A-Za-z]:\\[^\s'"]+)|(?:\/(?:home|Users|tmp|var|etc|opt|srv|root|mnt|media|private|proc|sys|dev|usr|bin|lib|run)(?:\/[^\s'",;:)\]]*)*)/g;
const INTERNAL_ERROR_PATTERN = /\b(?:ENOENT|EACCES|EPERM|EISDIR|ENOTDIR|EMFILE|ENOSPC|EROFS|ECONNREFUSED|SQLITE_[A-Z_]+)\b/;

export interface RequireAccessOptions {
  requireOwner?: boolean;
  allowGuest?: boolean;
  requireUnlocked?: boolean;
  unauthMessage?: string;
  forbiddenMessage?: string;
  includeDataError?: boolean;
}

export interface MapAgencyErrorOptions {
  logPrefix?: string;
  classify?: (error: Error) => { status: number; message?: string } | null;
  data?: Record<string, unknown>;
  includeDataError?: boolean;
}

export function agencySuccess(data: unknown, status = 200): UnifiedResponse {
  return {
    status,
    data,
    headers: { ...NO_STORE_HEADERS },
  };
}

export function agencyFailure(
  message: string,
  status = 500,
  data?: Record<string, unknown>,
): UnifiedResponse {
  return {
    status,
    error: message,
    ...(data ? { data } : {}),
    headers: { ...NO_STORE_HEADERS },
  };
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function hasPrototypePollutionKeys(
  value: unknown,
  seen = new WeakSet<object>(),
): boolean {
  if (!value || typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) {
    return value.some(item => hasPrototypePollutionKeys(item, seen));
  }
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) return true;
    if (hasPrototypePollutionKeys(record[key], seen)) return true;
  }
  return false;
}

export function validatePlainObjectBody(
  body: unknown,
  label = 'Request body',
  includeDataError = false,
): { ok: true; value: Record<string, unknown> } | { ok: false; response: UnifiedResponse } {
  const fail = (message: string) => (
    includeDataError
      ? agencyFailure(message, 400, { success: false, error: message })
      : agencyFailure(message, 400)
  );
  if (!isPlainObject(body)) {
    return { ok: false, response: fail(`${label} must be a plain JSON object`) };
  }
  if (hasPrototypePollutionKeys(body)) {
    return { ok: false, response: fail(`${label} contains forbidden property names`) };
  }
  return { ok: true, value: body };
}

export function rejectUnknownKeys(
  record: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  label = 'field',
  includeDataError = false,
): UnifiedResponse | null {
  const unknown = Object.keys(record).filter(key => !allowedKeys.has(key));
  if (unknown.length === 0) return null;
  const message = `Unsupported ${label}: ${unknown.join(', ')}`;
  return includeDataError
    ? agencyFailure(message, 400, { success: false, error: message })
    : agencyFailure(message, 400);
}

export function isValidDesireId(value: unknown): value is string {
  return typeof value === 'string' && DESIRE_ID_PATTERN.test(value);
}

export function isValidScratchpadFilename(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.length > 0
    && value.length <= 255
    && !value.includes('..')
    && SCRATCHPAD_FILENAME_PATTERN.test(value)
  );
}

export function isValidCuriosityQuestionId(value: unknown): value is string {
  return (
    typeof value === 'string'
    && !value.includes('..')
    && CURIOSITY_QUESTION_ID_PATTERN.test(value)
  );
}

export function parseBoundedIntegerQuery(
  raw: string | undefined,
  defaultValue: number,
  min: number,
  max: number,
): number | null {
  if (raw === undefined || raw === '') return defaultValue;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) return null;
  return parsed;
}

export function isLockedStorageError(error: unknown): boolean {
  return (
    isProfileLockedError(error)
    || (error instanceof Error && /profile storage.*locked|profile is locked|please unlock/i.test(error.message))
  );
}

export function sanitizeClientErrorMessage(message: string, fallback: string): string {
  const firstLine = message.split(/\r?\n/)[0] ?? '';
  const cleaned = firstLine
    .replace(/[\r\n\x00-\x1f\x7f]+/g, ' ')
    .replace(HOST_PATH_PATTERN, match => {
      const normalized = match.replace(/\\/g, '/');
      const base = path.posix.basename(normalized);
      return base || '[path]';
    })
    .trim();
  if (!cleaned) return fallback;
  return cleaned;
}

export function safeStreamErrorMessage(error: unknown, fallback: string): string {
  if (isLockedStorageError(error)) {
    return 'Profile is locked. Please unlock with your encryption password.';
  }
  if (!(error instanceof Error)) {
    return fallback;
  }
  const errnoCode = (error as NodeJS.ErrnoException).code;
  if (typeof errnoCode === 'string' && errnoCode.length > 0) {
    return fallback;
  }
  if (INTERNAL_ERROR_PATTERN.test(error.message)) {
    return fallback;
  }
  if (HOST_PATH_PATTERN.test(error.message)) {
    HOST_PATH_PATTERN.lastIndex = 0;
    return fallback;
  }
  HOST_PATH_PATTERN.lastIndex = 0;
  return sanitizeClientErrorMessage(error.message, fallback);
}

export function getProfileLockReason(username: string): string | null {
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

export function checkActiveSession(req: UnifiedRequest | undefined): string | null {
  if (!req?.user) return 'Authentication required';
  const hasExplicitSession = req.sessionId !== undefined || req.user.sessionId !== undefined;
  if (!hasExplicitSession) return null;
  const sessionId = req.sessionId ?? req.user.sessionId;
  if (typeof sessionId !== 'string' || !sessionId.trim()) {
    return 'Session expired or revoked';
  }
  const session = validateSession(sessionId);
  if (
    !session
    || (req.user.userId && session.userId !== req.user.userId)
    || session.role !== req.user.role
  ) {
    return 'Session expired or revoked';
  }
  return null;
}

export function checkLiveStreamAccess(
  username: string,
  userId: string | undefined,
  expectedRole: 'owner' | 'standard' | 'guest',
  sessionId: string | undefined,
): { status: 401 | 423; error: string } | null {
  if (sessionId !== undefined) {
    if (typeof sessionId !== 'string' || !sessionId.trim()) {
      return { status: 401, error: 'Session expired or revoked' };
    }
    const session = validateSession(sessionId);
    if (
      !session
      || (userId && session.userId !== userId)
      || session.role !== expectedRole
    ) {
      return { status: 401, error: 'Session expired or revoked' };
    }
  }
  const lockReason = getProfileLockReason(username);
  if (lockReason) {
    return { status: 423, error: lockReason };
  }
  return null;
}

export function requireAuthenticatedAccess(
  req: UnifiedRequest | undefined,
  options: RequireAccessOptions = {},
): UnifiedResponse | null {
  const fail = (message: string, status: number) => (
    options.includeDataError
      ? agencyFailure(message, status, { success: false, error: message })
      : agencyFailure(message, status)
  );

  if (
    !req?.user?.isAuthenticated
    || (req.user.role as string) === 'anonymous'
    || typeof req.user.username !== 'string'
    || !req.user.username.trim()
    || req.user.username.trim().toLowerCase() === 'anonymous'
  ) {
    return fail(options.unauthMessage ?? 'Authentication required', 401);
  }

  const sessionError = checkActiveSession(req);
  if (sessionError) {
    return fail(sessionError, 401);
  }

  if (options.requireOwner && req.user.role !== 'owner') {
    return fail(options.forbiddenMessage ?? 'Owner role required', 403);
  }

  if (options.allowGuest === false && req.user.role === 'guest') {
    return fail(options.forbiddenMessage ?? 'Guest accounts cannot perform this action', 403);
  }

  if (options.requireUnlocked !== false) {
    const lockReason = getProfileLockReason(req.user.username.trim());
    if (lockReason) {
      return fail(lockReason, 423);
    }
  }

  return null;
}

export function requireOwnerAgencyAccess(
  req: UnifiedRequest | undefined,
  options: Omit<RequireAccessOptions, 'requireOwner' | 'allowGuest'> = {},
): UnifiedResponse | null {
  return requireAuthenticatedAccess(req, {
    ...options,
    requireOwner: true,
    allowGuest: false,
  });
}

export function requireNonGuestAccess(
  req: UnifiedRequest | undefined,
  options: Omit<RequireAccessOptions, 'requireOwner' | 'allowGuest'> = {},
): UnifiedResponse | null {
  return requireAuthenticatedAccess(req, {
    ...options,
    requireOwner: false,
    allowGuest: false,
  });
}

export function requireAuthenticatedUserAccess(
  req: UnifiedRequest | undefined,
  options: Omit<RequireAccessOptions, 'requireOwner' | 'allowGuest'> = {},
): UnifiedResponse | null {
  return requireAuthenticatedAccess(req, {
    ...options,
    requireOwner: false,
    allowGuest: true,
  });
}

export function mapAgencyHandlerError(
  error: unknown,
  fallbackMessage: string,
  options: MapAgencyErrorOptions = {},
): UnifiedResponse {
  const buildData = (msg: string): Record<string, unknown> | undefined => {
    if (options.data) return { ...options.data, error: msg };
    if (options.includeDataError) return { success: false, error: msg };
    return undefined;
  };

  if (isLockedStorageError(error)) {
    const lockMsg = 'Profile is locked. Please unlock with your encryption password.';
    return agencyFailure(lockMsg, 423, buildData(lockMsg));
  }

  if (error instanceof Error && /read-only fallback mode|write blocked/i.test(error.message)) {
    const safeMsg = sanitizeClientErrorMessage(error.message, 'Write access blocked');
    return agencyFailure(safeMsg, 403, buildData(safeMsg));
  }

  if (error instanceof Error && options.classify) {
    const classified = options.classify(error);
    if (classified && classified.status >= 400 && classified.status < 500) {
      const safeMsg = sanitizeClientErrorMessage(
        classified.message ?? error.message,
        fallbackMessage,
      );
      return agencyFailure(safeMsg, classified.status, buildData(safeMsg));
    }
  }

  console.error(`${options.logPrefix ?? '[agency-api]'} Error:`, error);
  return agencyFailure(fallbackMessage, 500, buildData(fallbackMessage));
}
