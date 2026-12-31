/**
 * RunPod Validate API Handlers
 *
 * Validates a RunPod API key by making a simple API call.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { audit } from '../../system/audit.js';
import { isProfileLockedError } from '../../profiles/profile-sync.js';
import { loadRunpodConfig } from '../../training/runpod-config.js';
import {
  hasPrototypePollutionKeys,
  isPlainObject,
  requireOwnerTrainingAccess,
  trainingFailure,
  trainingSuccess,
} from './training-access.js';

const MAX_RUNPOD_API_KEY_LENGTH = 512;

interface ValidateResponse {
  valid: boolean;
  error?: string;
  userInfo?: {
    id: string;
    email?: string;
  };
}

function sanitizeRunpodGraphqlError(raw: unknown, apiKey: string): string {
  if (typeof raw !== 'string') return 'Invalid API key';
  const singleLine = raw.replace(/[\r\n\x00-\x1f\x7f]+/g, ' ').trim();
  if (!singleLine || (apiKey && singleLine.includes(apiKey))) {
    return 'Invalid API key';
  }
  if (/unauthorized|unauthenticated|forbidden|invalid.*(?:key|token)|auth/i.test(singleLine)) {
    return 'Invalid RunPod API key';
  }
  if (/[\\/]|stack|sql|internal|exception|trace/i.test(singleLine) || singleLine.length > 160) {
    return 'RunPod rejected the API key';
  }
  return singleLine;
}

function recordRunpodValidationAudit(
  username: string,
  details: {
    useSavedKey: boolean;
    valid: boolean;
    outcome: string;
    httpStatus?: number;
    errorType?: string;
  },
): void {
  audit({
    level: details.valid ? 'info' : 'warn',
    category: 'action',
    event: 'training_runpod_key_validated',
    actor: username,
    details: {
      username,
      useSavedKey: details.useSavedKey,
      valid: details.valid,
      outcome: details.outcome,
      ...(details.httpStatus !== undefined ? { httpStatus: details.httpStatus } : {}),
      ...(details.errorType ? { errorType: details.errorType } : {}),
    },
  });
}

/**
 * POST /api/runpod/validate - Validate RunPod API key (owner only)
 * Body: { apiKey?: string, useSavedKey?: boolean }
 */
export async function handleValidateRunpodKey(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;

  const body = req.body;
  if (!isPlainObject(body) || hasPrototypePollutionKeys(body)) {
    return trainingFailure('Request body must be a JSON object', 400);
  }

  if (body.useSavedKey !== undefined && typeof body.useSavedKey !== 'boolean') {
    return trainingFailure('useSavedKey must be a boolean', 400);
  }
  if (body.apiKey !== undefined && typeof body.apiKey !== 'string') {
    return trainingFailure('apiKey must be a string', 400);
  }
  if (typeof body.apiKey === 'string' && body.apiKey.length > MAX_RUNPOD_API_KEY_LENGTH) {
    return trainingFailure(`API key must be at most ${MAX_RUNPOD_API_KEY_LENGTH} characters`, 400);
  }

  const username = req.user.username.trim();
  const useSavedKey = body.useSavedKey === true;

  try {
    let resolvedKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
    if (!resolvedKey && useSavedKey) {
      resolvedKey = loadRunpodConfig(username).apiKey?.trim() || '';
    }
    if (!resolvedKey) {
      recordRunpodValidationAudit(username, {
        useSavedKey,
        valid: false,
        outcome: useSavedKey ? 'missing_saved_key' : 'missing_key',
      });
      return trainingSuccess({
        valid: false,
        error: useSavedKey ? 'No saved RunPod API key found' : 'API key is required',
      } as ValidateResponse);
    }

    if (
      resolvedKey.length > MAX_RUNPOD_API_KEY_LENGTH
      || /[\r\n\x00-\x1f\x7f]/.test(resolvedKey)
    ) {
      return trainingFailure('Invalid API key format', 400);
    }

    const timeoutSignal = AbortSignal.timeout(15_000);
    const signal = req.signal ? AbortSignal.any([req.signal, timeoutSignal]) : timeoutSignal;

    // Authenticate via Authorization header (never query string) with redirect protection
    const response = await fetch('https://api.runpod.io/graphql', {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${resolvedKey}`,
      },
      body: JSON.stringify({
        query: `
          query {
            myself {
              id
              email
            }
          }
        `,
      }),
    });

    if (!response.ok) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore cancellation errors on already-closed bodies.
      }
      recordRunpodValidationAudit(username, {
        useSavedKey,
        valid: false,
        outcome: 'upstream_http_error',
        httpStatus: response.status,
      });
      return trainingSuccess({
        valid: false,
        error: `RunPod API returned ${response.status}`,
      } as ValidateResponse);
    }

    const data: unknown = await response.json();
    const record = (data && typeof data === 'object' && !Array.isArray(data))
      ? data as { errors?: Array<{ message?: unknown }>; data?: { myself?: { id?: unknown; email?: unknown } } }
      : {};

    if (Array.isArray(record.errors) && record.errors.length > 0) {
      const errorMsg = sanitizeRunpodGraphqlError(record.errors[0]?.message, resolvedKey);
      recordRunpodValidationAudit(username, {
        useSavedKey,
        valid: false,
        outcome: 'graphql_error',
      });
      return trainingSuccess({
        valid: false,
        error: errorMsg,
      } as ValidateResponse);
    }

    const myself = record.data?.myself;
    if (myself && typeof myself === 'object' && typeof myself.id === 'string' && myself.id.trim()) {
      recordRunpodValidationAudit(username, {
        useSavedKey,
        valid: true,
        outcome: 'valid',
      });
      return trainingSuccess({
        valid: true,
        userInfo: {
          id: myself.id,
          ...(typeof myself.email === 'string' ? { email: myself.email } : {}),
        },
      } as ValidateResponse);
    }

    recordRunpodValidationAudit(username, {
      useSavedKey,
      valid: false,
      outcome: 'unverified',
    });
    return trainingSuccess({
      valid: false,
      error: 'Unable to verify API key',
    } as ValidateResponse);
  } catch (error) {
    if (isProfileLockedError(error)) {
      const lockMsg = 'Profile is locked. Please unlock with your encryption password.';
      return trainingFailure(lockMsg, 423, { valid: false, error: lockMsg });
    }
    const errorType = error instanceof Error ? error.name : 'Error';
    console.error(`[runpod-validate] POST error (${errorType})`);
    recordRunpodValidationAudit(username, {
      useSavedKey,
      valid: false,
      outcome: 'request_failed',
      errorType,
    });
    return trainingFailure('Failed to validate RunPod API key', 500, { valid: false });
  }
}
