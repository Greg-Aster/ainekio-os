/**
 * Cognitive Mode Handlers
 *
 * Unified handlers for cognitive mode management.
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import {
  badRequestResponse,
  errorResponse,
  forbiddenResponse,
  successResponse,
  unauthorizedResponse,
} from '../types.js';
import { withUserContext } from '../../context.js';
import {
  CognitiveModeLockedError,
  applyModeDefaults,
  listCognitiveModes,
  loadCognitiveMode,
  saveCognitiveMode,
  type CognitiveModeId,
} from '../../cognitive-mode.js';
import { isProfileEncrypted, isProfileUnlocked } from '../../encryption.js';
import { getModeDisabledReason, isModeAllowed } from '../../env-config.js';
import { isProfileLockedError } from '../../profile-sync.js';
import { storageClient } from '../../storage-client.js';
import { getMappedTrustLevel, loadTrustCoupling } from '../../trust-coupling.js';
import { setTrustLevel } from '../../identity.js';
import { checkHttpTrustMutationAllowed } from '../../trust-guard.js';
import { audit } from '../../audit.js';
import { startAssignedModelServices } from '../../llm-backend.js';

function requireAuthenticatedUsername(req: UnifiedRequest, message: string): string | UnifiedResponse {
  if (
    !req?.user?.isAuthenticated
    || (req.user.role as string) === 'anonymous'
    || typeof req.user.username !== 'string'
    || !req.user.username.trim()
    || req.user.username.trim() === 'anonymous'
  ) {
    return unauthorizedResponse(message);
  }
  return req.user.username.trim();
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

function checkProfileWriteAccess(username: string): UnifiedResponse | null {
  const lockReason = getProfileLockReason(username);
  if (lockReason) {
    return errorResponse(lockReason, 423);
  }
  const resolved = storageClient.resolveProfileRoot(username);
  if (!resolved.success) {
    if (resolved.error && isProfileLockedError(new Error(resolved.error))) {
      return errorResponse(resolved.error, 423);
    }
    return errorResponse('Profile storage unavailable', 500);
  }
  if (resolved.usingFallback) {
    return forbiddenResponse('Write blocked: profile is in read-only fallback mode');
  }
  return null;
}

/**
 * GET /api/cognitive-mode - Get current cognitive mode
 */
export async function handleGetCognitiveMode(req: UnifiedRequest): Promise<UnifiedResponse> {
  const usernameOrDenied = requireAuthenticatedUsername(req, 'Authentication required to view cognitive mode');
  if (typeof usernameOrDenied !== 'string') {
    return usernameOrDenied;
  }
  const username = usernameOrDenied;

  const lockReason = getProfileLockReason(username);
  if (lockReason) {
    return errorResponse(lockReason, 423);
  }

  try {
    const result = await withUserContext(
      { userId: req.user.userId, username, role: req.user.role },
      () => {
        const config = loadCognitiveMode(username);
        const modes = listCognitiveModes();

        return {
          mode: config.currentMode,
          savedMode: config.currentMode,
          lastChanged: config.lastChanged,
          locked: config.locked ?? false,
          history: config.history ?? [],
          modes,
        };
      },
    );

    return successResponse(result);
  } catch (error) {
    if (isProfileLockedError(error)) {
      return errorResponse((error as Error).message, 423);
    }
    console.error('[cognitive-mode] GET error:', error);
    return errorResponse('Failed to load cognitive mode', 500);
  }
}

/**
 * POST /api/cognitive-mode - Set cognitive mode
 */
export async function handleSetCognitiveMode(req: UnifiedRequest): Promise<UnifiedResponse> {
  const usernameOrDenied = requireAuthenticatedUsername(req, 'Authentication required to modify cognitive mode');
  if (typeof usernameOrDenied !== 'string') {
    return usernameOrDenied;
  }
  const username = usernameOrDenied;

  if (req.user.role !== 'owner') {
    return forbiddenResponse('Owner permission required to modify cognitive mode');
  }

  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const rawMode = (body as Record<string, unknown>).mode;
  const mode = typeof rawMode === 'string' ? rawMode.trim().toLowerCase() as CognitiveModeId : '' as CognitiveModeId;

  if (!mode || !listCognitiveModes().some(def => def.id === mode)) {
    return badRequestResponse('Invalid cognitive mode');
  }

  if (!isModeAllowed(mode)) {
    return forbiddenResponse(getModeDisabledReason(mode) || 'Requested cognitive mode is disabled by system policy');
  }

  // Enforce profile lock (423) and read-only fallback (403) BEFORE any mode or trust mutation.
  const writeDenied = checkProfileWriteAccess(username);
  if (writeDenied) {
    return writeDenied;
  }

  // Always attribute mutations to the authenticated principal, never client-supplied req.body.actor.
  const actor = username;

  try {
    const result = await withUserContext(
      { userId: req.user.userId, username, role: req.user.role },
      () => {
        const currentConfig = loadCognitiveMode(username);
        if (currentConfig.locked) {
          audit({
            level: 'warn',
            category: 'security',
            event: 'cognitive_mode_change_blocked',
            actor,
            details: {
              reason: 'Mode is locked',
              currentMode: currentConfig.currentMode,
              attemptedMode: mode,
            },
          });
          throw new CognitiveModeLockedError(currentConfig.currentMode);
        }

        // Pre-read trust coupling before writing cognitive mode so mode and trust stay consistent on lock/corrupt errors.
        const coupling = loadTrustCoupling(username);
        const mappedTrustLevel = coupling.coupled ? getMappedTrustLevel(mode, username) : null;
        if (coupling.coupled && mappedTrustLevel) {
          const guard = checkHttpTrustMutationAllowed(
            req.headers,
            'POST /api/cognitive-mode (coupled trust)',
            username,
          );
          if (!guard.allowed) {
            throw Object.assign(new Error(guard.message || 'Trust level modification blocked'), { statusCode: 403 });
          }
        }

        const updated = saveCognitiveMode(mode, actor, username);

        audit({
          level: 'warn',
          category: 'security',
          event: 'cognitive_mode_change',
          details: {
            from: currentConfig.currentMode,
            to: mode,
            actor,
          },
          actor,
        });

        applyModeDefaults(mode);

        if (coupling.coupled && mappedTrustLevel) {
          setTrustLevel(mappedTrustLevel, username);

          audit({
            level: 'info',
            category: 'security',
            event: 'trust_level_auto_adjusted',
            details: {
              trigger: 'cognitive_mode_change',
              mode,
              newTrustLevel: mappedTrustLevel,
              reason: 'Trust coupling enabled',
            },
            actor,
          });
        }

        return {
          success: true,
          mode: updated.currentMode,
          lastChanged: updated.lastChanged,
          history: updated.history ?? [],
        };
      },
    );

    await startAssignedModelServices(username);
    return successResponse(result);
  } catch (error) {
    if (error instanceof CognitiveModeLockedError) {
      return forbiddenResponse(error.message);
    }
    if (isProfileLockedError(error)) {
      return errorResponse((error as Error).message, 423);
    }
    if (error instanceof Error && /read-only fallback mode|write blocked/i.test(error.message)) {
      return forbiddenResponse(error.message);
    }
    console.error('[cognitive-mode] POST error:', error);
    return errorResponse('Failed to update cognitive mode', 500);
  }
}
