/**
 * Profile Path Handler
 *
 * Handles profile path configuration
 */

import fs from 'node:fs';
import path from 'node:path';
import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { getDefaultProfilePath, getProfilePathsWithStatus } from '../../storage/path-builder.js';
import { getProfileStorageConfig, updateProfileStorage, verifyUserPassword } from '../../auth/users.js';
import { audit } from '../../system/audit.js';
import { validateProfilePath } from '../../security/path-security.js';
import { getStorageInfo } from '../../storage/external-storage.js';
import { estimateMigrationDuration, findOverlappingProfileOwner, migrateProfile } from '../../profiles/profile-migration.js';
import { getEncryptionMeta, isProfileEncrypted } from '../../security/encryption.js';

/** POST /api/profile-path — migrate the authenticated profile, streaming progress. */
export async function handleMigrateProfilePath(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req.user.isAuthenticated) return { status: 401, error: 'Not authenticated' };
  if (req.user.role === 'guest') return { status: 403, error: 'Guest accounts cannot migrate profile paths' };

  const { path: newPath, keepSource = true, overwrite = false, encryption } = req.body || {};
  if (!newPath) return { status: 400, error: 'Path is required' };

  const validation = validateProfilePath(newPath, { checkExists: false });
  if (!validation.valid) {
    audit({
      level: 'warn', category: 'security', event: 'profile_path_validation_failed',
      details: { userId: req.user.userId, username: req.user.username,
        attemptedPath: newPath, errors: validation.errors },
      actor: req.user.userId,
    });
    return { status: 400, error: 'Invalid path', data: { error: 'Invalid path', details: validation.errors, warnings: validation.warnings } };
  }

  const conflictingUser = findOverlappingProfileOwner(validation.resolvedPath, req.user.username);
  if (conflictingUser) {
    return { status: 403, error: 'Cannot migrate profile into storage owned by another account' };
  }

  const { paths } = getProfilePathsWithStatus(req.user.username);
  const currentResolved = fs.existsSync(paths.root) ? fs.realpathSync(paths.root) : path.resolve(paths.root);
  const targetResolved = path.resolve(validation.resolvedPath);
  if (currentResolved === targetResolved) {
    return { status: 400, error: 'New path is same as current path' };
  }
  if (
    targetResolved.startsWith(currentResolved + path.sep) ||
    currentResolved.startsWith(targetResolved + path.sep)
  ) {
    return { status: 400, error: 'New path cannot overlap with current profile path' };
  }

  if (
    encryption?.containerSize !== undefined &&
    (typeof encryption.containerSize !== 'number' ||
      !Number.isInteger(encryption.containerSize) ||
      encryption.containerSize <= 0)
  ) {
    return { status: 400, error: 'Container size must be a positive integer' };
  }

  if (encryption?.useLoginPassword && ['aes256', 'luks'].includes(encryption.type)
    && !verifyUserPassword(req.user.username, encryption.password)) {
    return {
      status: 401,
      error: 'Incorrect login password',
      headers: { 'X-Auth-Failure-Reason': 'invalid-password' },
      data: {
        code: 'INVALID_PASSWORD',
        sessionExpired: false,
      },
    };
  }

  const options: Parameters<typeof migrateProfile>[3] = {
    keepSource, overwrite,
    // Live agents modify buffers and indexes during migration.
    validateIntegrity: false,
    encryption: encryption?.type && encryption.type !== 'none' ? {
      type: encryption.type, password: encryption.password,
      containerSize: encryption.containerSize, useLoginPassword: encryption.useLoginPassword,
    } : undefined,
  };
  async function* progress(): AsyncIterable<string> {
    try {
      for await (const update of migrateProfile(req.user.userId, req.user.username, validation.resolvedPath, options)) {
        yield `data: ${JSON.stringify({ progress: update })}\n\n`;
      }
    } catch (error) {
      const message = (error as Error).message;
      yield `data: ${JSON.stringify({ error: message, progress: {
        step: 'error', status: 'failed', message: 'Migration failed', error: message,
      } })}\n\n`;
    }
  }
  return { status: 200, stream: progress() };
}

/**
 * GET /api/profile-path
 *
 * Returns current profile path configuration and status
 * Requires authentication
 */
export async function handleGetProfilePath(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req.user.isAuthenticated) {
    return {
      status: 401,
      error: 'Not authenticated',
    };
  }

  if (req.user.role === 'guest') {
    return {
      status: 403,
      error: 'Guest accounts cannot access profile path configuration',
    };
  }

  try {
    const { paths, resolution } = getProfilePathsWithStatus(req.user.username);
    const defaultPath = getDefaultProfilePath(req.user.username);
    const storageInfo = getStorageInfo(paths.root);

    // Get migration estimate if using custom path
    let migrationEstimate = null;
    if (resolution.root !== defaultPath) {
      try {
        migrationEstimate = await estimateMigrationDuration(paths.root);
      } catch {
        // Ignore estimation errors
      }
    }

    // Get encryption status
    const profileEncrypted = isProfileEncrypted(paths.root);
    const encryptionMeta = profileEncrypted ? getEncryptionMeta(paths.root) : null;
    const storageConfig = getProfileStorageConfig(req.user.username);

    // Determine encryption type from storage config first, falling back to on-disk AES-256 metadata
    let encryptionType: 'none' | 'aes256' | 'luks' | 'veracrypt' = 'none';
    const configuredType = storageConfig?.encryption?.type;
    if (configuredType === 'luks' || configuredType === 'veracrypt' || configuredType === 'aes256') {
      encryptionType = configuredType;
    } else if (profileEncrypted) {
      encryptionType = 'aes256';
    }
    const isEncrypted = encryptionType !== 'none';

    return {
      status: 200,
      data: {
        currentPath: paths.root,
        defaultPath,
        usingCustomPath: resolution.root !== defaultPath,
        usingFallback: resolution.usingFallback,
        fallbackReason: resolution.fallbackReason,
        storageType: resolution.storageType,
        storageInfo: storageInfo
          ? {
              id: storageInfo.id,
              type: storageInfo.type,
              label: storageInfo.label,
              fsType: storageInfo.fsType,
              mounted: storageInfo.mounted,
              writable: storageInfo.writable,
              freeSpace: storageInfo.freeSpace,
              totalSpace: storageInfo.totalSpace,
            }
          : null,
        migrationEstimate,
        // Encryption status
        isEncrypted,
        encryptionType,
        encryptionInfo: encryptionMeta
          ? {
              algorithm: encryptionMeta.algorithm,
              createdAt: encryptionMeta.createdAt,
              encryptedFiles: encryptionMeta.encryptedFiles,
              useLoginPassword: encryptionMeta.useLoginPassword ?? false,
            }
          : null,
      },
    };
  } catch (error) {
    console.error('[profile-path] GET error:', error);
    return {
      status: 500,
      error: (error as Error).message,
    };
  }
}

/**
 * PUT /api/profile-path
 *
 * Switch to a different profile location WITHOUT migration
 * Used when switching to an already-migrated location
 * Requires authentication
 */
export async function handleSwitchProfilePath(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req.user.isAuthenticated) {
    return {
      status: 401,
      error: 'Not authenticated',
    };
  }

  if (req.user.role === 'guest') {
    return {
      status: 403,
      error: 'Guest accounts cannot switch profile paths',
    };
  }

  const { path: newPath, type = 'external', deviceId, fallbackBehavior = 'error' } = req.body as {
    path: string;
    type?: 'internal' | 'external' | 'encrypted';
    deviceId?: string;
    fallbackBehavior?: 'error' | 'readonly';
  };

  if (!newPath) {
    return {
      status: 400,
      error: 'Path is required',
    };
  }

  try {
    // Validate the path exists and is accessible
    const validation = validateProfilePath(newPath, { checkExists: true });
    if (!validation.valid) {
      audit({
        level: 'warn',
        category: 'security',
        event: 'profile_path_switch_validation_failed',
        details: {
          userId: req.user.userId,
          username: req.user.username,
          attemptedPath: newPath,
          errors: validation.errors,
        },
        actor: req.user.userId,
      });

      return {
        status: 400,
        error: 'Invalid path',
        data: {
          error: 'Invalid path',
          details: validation.errors,
          warnings: validation.warnings,
        },
      };
    }

    const resolvedTarget = validation.resolvedPath;
    const conflictingUser = findOverlappingProfileOwner(resolvedTarget, req.user.username);
    if (conflictingUser) {
      audit({
        level: 'warn',
        category: 'security',
        event: 'profile_path_switch_blocked_other_user',
        details: {
          userId: req.user.userId,
          username: req.user.username,
          attemptedPath: resolvedTarget,
          conflictingUser,
        },
        actor: req.user.userId,
      });
      return {
        status: 403,
        error: 'Cannot switch to a profile path owned by another account',
      };
    }

    // Check if profile data exists at the location
    const personaPath = path.join(resolvedTarget, 'persona');
    const memoryPath = path.join(resolvedTarget, 'memory');

    if (!fs.existsSync(personaPath) && !fs.existsSync(memoryPath)) {
      return {
        status: 400,
        error: 'No profile data found at this location',
        data: {
          error: 'No profile data found at this location',
          details: ['The directory exists but does not contain profile data (persona/ or memory/ folders)'],
        },
      };
    }

    // Get storage info for the device
    const storageInfo = getStorageInfo(resolvedTarget);

    // Update user's profile storage configuration
    // Check if profile is encrypted at new location
    const profileEncrypted = isProfileEncrypted(resolvedTarget);
    const encryptionMeta = profileEncrypted ? getEncryptionMeta(resolvedTarget) : null;

    const newConfig = {
      path: resolvedTarget,
      type: profileEncrypted ? 'encrypted' as const : type as 'internal' | 'external' | 'encrypted',
      deviceId: deviceId || storageInfo?.id,
      fallbackBehavior: fallbackBehavior as 'error' | 'readonly',
      encryption: profileEncrypted && encryptionMeta
        ? {
            type: 'aes256' as const,
            useLoginPassword: encryptionMeta.useLoginPassword ?? false,
          }
        : undefined,
    };

    updateProfileStorage(req.user.userId, newConfig);

    audit({
      level: 'info',
      category: 'security',
      event: 'profile_path_switched',
      details: {
        userId: req.user.userId,
        username: req.user.username,
        newPath,
        storageType: newConfig.type,
        encrypted: profileEncrypted,
      },
      actor: req.user.userId,
    });

    return {
      status: 200,
      data: {
        success: true,
        message: 'Profile location switched successfully',
        newPath,
        storageType: newConfig.type,
        isEncrypted: profileEncrypted,
      },
    };
  } catch (error) {
    console.error('[profile-path] PUT error:', error);
    return {
      status: 500,
      error: (error as Error).message || 'Failed to switch profile location',
    };
  }
}

/**
 * DELETE /api/profile-path
 *
 * Reset to default profile location
 * Requires authentication
 */
export async function handleResetProfilePath(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req.user.isAuthenticated) {
    return {
      status: 401,
      error: 'Not authenticated',
    };
  }

  if (req.user.role === 'guest') {
    return {
      status: 403,
      error: 'Guest accounts cannot reset profile paths',
    };
  }

  try {
    const { resetProfileToDefault } = await import('../../profiles/profile-migration.js');
    await resetProfileToDefault(req.user.userId, req.user.username);

    return {
      status: 200,
      data: {
        success: true,
        message: 'Profile reset to default location',
      },
    };
  } catch (error) {
    console.error('[profile-path] DELETE error:', error);
    return {
      status: 500,
      error: (error as Error).message,
    };
  }
}

/**
 * POST /api/profile-path/validate
 *
 * Validate a profile path without switching to it
 * Requires authentication
 */
export async function handleValidateProfilePath(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req.user.isAuthenticated) {
    return {
      status: 401,
      error: 'Not authenticated',
    };
  }

  if (req.user.role === 'guest') {
    return {
      status: 403,
      error: 'Guest accounts cannot validate profile paths',
    };
  }

  const { path: targetPath } = req.body as { path: string };

  if (!targetPath) {
    return {
      status: 400,
      error: 'Path is required',
    };
  }

  try {
    const validation = validateProfilePath(targetPath, { checkExists: false });
    const errors = [...validation.errors];
    let valid = validation.valid;

    if (path.isAbsolute(validation.resolvedPath)) {
      const conflictingUser = findOverlappingProfileOwner(validation.resolvedPath, req.user.username);
      if (conflictingUser) {
        valid = false;
        errors.push('Path overlaps with storage owned by another account');
      }
    }

    const storageInfo = getStorageInfo(validation.resolvedPath);

    return {
      status: 200,
      data: {
        valid,
        resolvedPath: validation.resolvedPath,
        errors,
        warnings: validation.warnings,
        storageInfo: storageInfo
          ? {
              id: storageInfo.id,
              type: storageInfo.type,
              label: storageInfo.label,
              fsType: storageInfo.fsType,
              mounted: storageInfo.mounted,
              writable: storageInfo.writable,
              freeSpace: storageInfo.freeSpace,
              totalSpace: storageInfo.totalSpace,
            }
          : null,
      },
    };
  } catch (error) {
    return {
      status: 500,
      error: (error as Error).message,
    };
  }
}
