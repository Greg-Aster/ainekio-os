/**
 * Shared Owner Access, Cache-Control, and Error-Sanitization Helpers for Training APIs
 *
 * All training, RunPod, and environment-training handlers enforce fail-closed
 * owner authentication, session validation (when sessionId is present),
 * AES-256 profile unlock checks (423), Cache-Control: no-store, and sanitized
 * error responses that never leak host filesystem paths or internal details.
 */

import path from 'node:path';
import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { isProfileLockedError } from '../../profiles/profile-sync.js';
import { validateSession } from '../../auth/sessions.js';
import { getProfileLockReason } from '../profile-lock.js';
import { isPlainObject, hasPrototypePollutionKeys } from '../request-boundary.js';

export const NO_STORE_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'Cache-Control': 'no-store',
});

const HOST_PATH_PATTERN = /(?:[A-Za-z]:\\[^\s'"]+)|(?:\/(?:home|Users|tmp|var|etc|opt|srv|root|mnt|media|private|proc|sys|dev|usr|bin|lib|run)(?:\/[^\s'",;:)\]]*)*)/g;

export interface RequireOwnerTrainingAccessOptions {
  requireUnlocked?: boolean;
}

export interface MapTrainingErrorOptions {
  logPrefix?: string;
  classify?: (error: Error) => { status: number; message?: string } | null;
  data?: Record<string, unknown>;
}

export function trainingSuccess(data: unknown, status = 200): UnifiedResponse {
  return {
    status,
    data,
    headers: { ...NO_STORE_HEADERS },
  };
}

export function trainingFailure(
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
export function sanitizeClientErrorMessage(message: string, fallback: string): string {
  const cleaned = message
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
export function checkOwnerTrainingSession(
  req: UnifiedRequest | undefined,
): string | null {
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

export function requireOwnerTrainingAccess(
  req: UnifiedRequest | undefined,
  options: RequireOwnerTrainingAccessOptions = {},
): UnifiedResponse | null {
  if (
    !req?.user?.isAuthenticated
    || (req.user.role as string) === 'anonymous'
    || typeof req.user.username !== 'string'
    || !req.user.username.trim()
    || req.user.username.trim().toLowerCase() === 'anonymous'
  ) {
    return trainingFailure('Authentication required', 401);
  }

  const sessionError = checkOwnerTrainingSession(req);
  if (sessionError) {
    return trainingFailure(sessionError, 401);
  }

  if (req.user.role !== 'owner') {
    return trainingFailure('Owner role required', 403);
  }

  if (options.requireUnlocked !== false) {
    const lockReason = getProfileLockReason(req.user.username.trim());
    if (lockReason) {
      return trainingFailure(lockReason, 423);
    }
  }

  return null;
}

export function mapTrainingHandlerError(
  error: unknown,
  fallbackMessage: string,
  options: MapTrainingErrorOptions = {},
): UnifiedResponse {
  if (
    isProfileLockedError(error)
    || (error instanceof Error && /profile storage.*locked/i.test(error.message))
  ) {
    const lockMsg = 'Profile is locked. Please unlock with your encryption password.';
    return trainingFailure(
      lockMsg,
      423,
      options.data ? { ...options.data, error: lockMsg } : undefined,
    );
  }

  if (error instanceof Error && options.classify) {
    const classified = options.classify(error);
    if (classified && classified.status >= 400 && classified.status < 500) {
      const safeMsg = sanitizeClientErrorMessage(
        classified.message ?? error.message,
        fallbackMessage,
      );
      return trainingFailure(
        safeMsg,
        classified.status,
        options.data ? { ...options.data, error: safeMsg } : undefined,
      );
    }
  }

  console.error(`${options.logPrefix ?? '[training-api]'} Error:`, error);
  return trainingFailure(
    fallbackMessage,
    500,
    options.data ? { ...options.data, error: fallbackMessage } : undefined,
  );
}

export { getProfileLockReason } from '../profile-lock.js';

export { isPlainObject, hasPrototypePollutionKeys } from '../request-boundary.js';
