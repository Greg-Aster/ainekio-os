/**
 * Profile Migration Module
 *
 * Safely migrates user profiles between storage locations.
 * Provides progress streaming for real-time UI updates.
 * Supports optional encryption during migration.
 */

import fs from 'node:fs';
import path from 'node:path';
import { getProfilePaths } from '../storage/path-builder.js';
import {
  updateProfileStorage,
  type ProfileStorageConfig,
} from '../auth/users.js';
import { audit } from '../system/audit.js';
import { getStorageInfo } from '../storage/external-storage.js';
import {
  createVerificationFile,
  saveEncryptionMeta,
  unlockProfile,
  lockProfile,
  ENCRYPTION_META_FILE,
  type EncryptionMeta,
} from '../security/encryption.js';
import {
  RESTRICTED_FILESYSTEMS,
  needsSanitization,
  getAllFiles,
  calculateTotalSize,
  findOverlappingProfileOwner,
  buildMigrationPlan,
  formatBytes,
} from './profile-migration-fs.js';
import {
  setupMigrationEncryption,
  cleanupMigrationContainer,
} from './profile-migration-encryption-setup.js';
import {
  validateMigrationRequest,
  copyPlannedFiles,
  verifyPlannedFiles,
} from './profile-migration-steps.js';
import {
  resetProfileToDefault,
  estimateMigrationDuration,
} from './profile-migration-reset.js';
import type {
  MigrationProgress,
  EncryptionType,
  EncryptionOptions,
  MigrationOptions,
  MigrationResult,
} from './profile-migration-types.js';

export type {
  MigrationProgress,
  EncryptionType,
  EncryptionOptions,
  MigrationOptions,
  MigrationResult,
};
export {
  findOverlappingProfileOwner,
  resetProfileToDefault,
  estimateMigrationDuration,
};

/**
 * Migrate a user's profile to a new location
 *
 * This is an async generator that yields progress events.
 * Use in a for-await-of loop or with streaming.
 *
 * @param userId - User ID (for updating config)
 * @param username - Username
 * @param destination - New profile location (absolute path)
 * @param options - Migration options
 * @yields Progress events
 */
export async function* migrateProfile(
  userId: string,
  username: string,
  destination: string,
  options: MigrationOptions = {}
): AsyncGenerator<MigrationProgress, MigrationResult, unknown> {
  const {
    keepSource = true,
    validateIntegrity = true,
    overwrite = false,
    encryption,
  } = options;

  const startTime = Date.now();
  let filesProcessed = 0;
  let bytesProcessed = 0;
  let filesEncrypted = 0;
  let configUpdated = false;

  const currentPaths = getProfilePaths(username);
  const sourcePath = currentPaths.root;

  // Step 1: Validate destination path, overlap, source unlock state, and emptiness
  const validationOutcome = yield* validateMigrationRequest({
    userId,
    username,
    sourcePath,
    destination,
    overwrite,
    startTime,
  });
  if (!validationOutcome.ok) {
    return validationOutcome.result;
  }

  const { resolvedDest, sourceIsAesEncrypted, sourceEncryptionKey } = validationOutcome.state;

  // Step 0: Set up optional encryption (VeraCrypt, LUKS, or AES-256)
  const setupOutcome = yield* setupMigrationEncryption({
    username,
    sourcePath,
    resolvedDest,
    encryption,
    startTime,
  });
  if (!setupOutcome.ok) {
    return setupOutcome.result;
  }

  const encryptionState = setupOutcome.state;
  const { actualDestination, encryptionKey, encryptionSalt } = encryptionState;

  const cleanupCreatedContainer = () =>
    cleanupMigrationContainer({ username, configUpdated, state: encryptionState });

  try {
    // Log migration start
    audit({
      level: 'info',
      category: 'data',
      event: 'profile_migration_started',
      details: {
        userId,
        username,
        source: sourcePath,
        destination: actualDestination,
        keepSource,
        encryption: encryption?.type || 'none',
      },
      actor: userId,
    });

    // Detect target filesystem to determine if filename sanitization is needed
    const destStorageInfo = getStorageInfo(actualDestination);
    const requiresSanitization = needsSanitization(destStorageInfo?.fsType);
    const isCaseInsensitiveTarget = Boolean(
      destStorageInfo?.fsType &&
      RESTRICTED_FILESYSTEMS.includes(destStorageInfo.fsType.toLowerCase())
    );

    if (requiresSanitization && destStorageInfo?.fsType) {
      console.log(`[migration] Target filesystem is ${destStorageInfo.fsType} - filenames with special characters will be sanitized`);
    }

    // Step 2: Scan source files
    yield {
      step: 'scan',
      status: 'running',
      message: 'Scanning source files...',
    };

    const allSourceFiles = await getAllFiles(sourcePath);
    const sourceFiles = sourceIsAesEncrypted
      ? allSourceFiles.filter((file) => {
          const rel = path.relative(sourcePath, file);
          return rel !== ENCRYPTION_META_FILE && rel !== '.encryption-verify.enc';
        })
      : allSourceFiles;

    const totalBytes = await calculateTotalSize(sourceFiles);
    const { plannedFiles, collisions } = buildMigrationPlan({
      sourcePath,
      sourceFiles,
      sourceIsAesEncrypted,
      actualDestination,
      requiresSanitization,
      isCaseInsensitiveTarget,
      destFsType: destStorageInfo?.fsType,
    });

    if (collisions.length > 0) {
      await cleanupCreatedContainer();
      const collisionSummary = collisions.slice(0, 5).join('; ') + (collisions.length > 5 ? '...' : '');
      const errorMsg = `Filename collision after destination sanitization: ${collisionSummary}`;
      yield {
        step: 'scan',
        status: 'failed',
        message: 'Destination filename collision detected',
        error: errorMsg,
      };
      return {
        success: false,
        sourcePath,
        destinationPath: actualDestination,
        filesProcessed: 0,
        bytesProcessed: 0,
        duration: Date.now() - startTime,
        error: errorMsg,
      };
    }

    yield {
      step: 'scan',
      status: 'completed',
      message: `Found ${plannedFiles.length} files (${formatBytes(totalBytes)})`,
      totalFiles: plannedFiles.length,
      totalBytes,
    };

    // Step 3: Create directory structure
    yield {
      step: 'create_structure',
      status: 'running',
      message: 'Creating directory structure...',
    };

    await fs.promises.mkdir(actualDestination, { recursive: true });

    const directories = new Set<string>();
    for (const plan of plannedFiles) {
      directories.add(path.dirname(plan.destLogicalPath));
    }

    for (const dir of directories) {
      await fs.promises.mkdir(dir, { recursive: true });
    }

    // Initialize AES-256 encryption metadata if enabled (reusing the salt/key derived in Step 0b)
    let aesMeta: EncryptionMeta | null = null;
    if (encryption?.type === 'aes256' && encryptionKey && encryptionSalt) {
      aesMeta = {
        version: 1,
        algorithm: 'aes-256-gcm',
        keyDerivation: 'pbkdf2',
        pbkdf2Iterations: 100_000,
        pbkdf2Digest: 'sha512',
        salt: encryptionSalt.toString('base64'),
        createdAt: new Date().toISOString(),
        encryptedFiles: 0,
        useLoginPassword: encryption.useLoginPassword ?? false,
      };

      saveEncryptionMeta(actualDestination, aesMeta);
      createVerificationFile(actualDestination, encryptionKey);
    }

    yield {
      step: 'create_structure',
      status: 'completed',
      message: `Created ${directories.size} directories`,
    };

    // Step 4: Copy files (with optional encryption/decryption)
    const copyOutcome = yield* copyPlannedFiles({
      userId,
      username,
      sourcePath,
      actualDestination,
      plannedFiles,
      totalBytes,
      encryption,
      encryptionKey,
      sourceEncryptionKey,
    });
    filesProcessed = copyOutcome.filesProcessed;
    bytesProcessed = copyOutcome.bytesProcessed;
    filesEncrypted = copyOutcome.filesEncrypted;

    if (!copyOutcome.ok) {
      await cleanupCreatedContainer();
      return {
        success: false,
        sourcePath,
        destinationPath: actualDestination,
        filesProcessed,
        bytesProcessed,
        duration: Date.now() - startTime,
        error: copyOutcome.error,
      };
    }

    // Persist final encryptedFiles count before activating the new profile
    if (encryption?.type === 'aes256' && aesMeta) {
      aesMeta.encryptedFiles = filesEncrypted;
      saveEncryptionMeta(actualDestination, aesMeta);
    }

    // Step 5: Verify integrity (optional, skip when target is AES-256 encrypted)
    if (validateIntegrity && encryption?.type !== 'aes256') {
      const verifyOutcome = yield* verifyPlannedFiles({
        plannedFiles,
        sourceEncryptionKey,
      });
      if (!verifyOutcome.ok) {
        await cleanupCreatedContainer();
        return {
          success: false,
          sourcePath,
          destinationPath: actualDestination,
          filesProcessed,
          bytesProcessed,
          duration: Date.now() - startTime,
          error: 'Integrity verification failed',
        };
      }
    }

    // Step 6: Update configuration
    yield {
      step: 'config',
      status: 'running',
      message: 'Updating profile configuration...',
    };

    const hasEncryption = Boolean(encryption?.type && encryption.type !== 'none');
    const storageInfo = getStorageInfo(actualDestination);
    const deviceType = storageInfo?.type;
    let storageType: 'internal' | 'external' | 'encrypted' =
      deviceType === 'usb' || deviceType === 'network' ? 'external' :
      deviceType === 'internal' ? 'internal' : 'internal';

    if (hasEncryption) {
      storageType = 'encrypted';
    }

    const newConfig: ProfileStorageConfig = {
      path: actualDestination,
      type: storageType,
      deviceId: storageInfo?.id,
      fallbackBehavior: 'error',
      encryption: hasEncryption && encryption
        ? {
            type: encryption.type,
            unlocked: true,
            encryptedAt: new Date().toISOString(),
            volumePath: encryptionState.veracryptContainerPath || encryptionState.luksContainerPath,
            mapperName: encryption.type === 'luks' ? `metahuman-${username}` : undefined,
            mountPoint: encryption.type === 'luks' || encryption.type === 'veracrypt'
              ? actualDestination
              : undefined,
            useLoginPassword: encryption.useLoginPassword,
          }
        : undefined,
    };

    try {
      updateProfileStorage(userId, newConfig);
      configUpdated = true;

      // Populate RAM keyCache for new AES-256 profile and evict old sourcePath key
      if (encryption?.type === 'aes256' && encryption.password) {
        const unlocked = unlockProfile(actualDestination, encryption.password);
        if (!unlocked) {
          throw new Error('Failed to unlock newly migrated AES-256 profile');
        }
      }
      lockProfile(sourcePath);

      yield {
        step: 'config',
        status: 'completed',
        message: 'Configuration updated',
      };
    } catch (error) {
      await cleanupCreatedContainer();
      yield {
        step: 'config',
        status: 'failed',
        message: 'Failed to update configuration',
        error: (error as Error).message,
      };

      return {
        success: false,
        sourcePath,
        destinationPath: actualDestination,
        filesProcessed,
        bytesProcessed,
        duration: Date.now() - startTime,
        error: (error as Error).message || 'Failed to update configuration',
      };
    }

    // Step 7: Cleanup source (optional)
    if (!keepSource) {
      yield {
        step: 'cleanup',
        status: 'running',
        message: 'Removing source files...',
      };

      try {
        await fs.promises.rm(sourcePath, { recursive: true });
        yield {
          step: 'cleanup',
          status: 'completed',
          message: 'Source files removed',
        };
      } catch (error) {
        yield {
          step: 'cleanup',
          status: 'failed',
          message: 'Failed to remove source files',
          error: (error as Error).message,
        };
        // Non-fatal, continue
      }
    } else {
      yield {
        step: 'cleanup',
        status: 'skipped',
        message: 'Source files kept (can be removed manually)',
      };
    }

    // Log completion
    audit({
      level: 'info',
      category: 'data',
      event: 'profile_migration_completed',
      details: {
        userId,
        username,
        source: sourcePath,
        destination: actualDestination,
        filesProcessed,
        bytesProcessed,
        filesEncrypted,
        encryption: encryption?.type || 'none',
        veracryptContainer: encryptionState.veracryptContainerPath,
        luksContainer: encryptionState.luksContainerPath,
        duration: Date.now() - startTime,
      },
      actor: userId,
    });

    const encryptionInfo = encryption?.type === 'aes256'
      ? ` (${filesEncrypted} files encrypted with AES-256)`
      : encryption?.type === 'veracrypt'
        ? ' (VeraCrypt container created)'
        : encryption?.type === 'luks'
          ? ' (LUKS encrypted container created)'
          : '';

    yield {
      step: 'complete',
      status: 'completed',
      message: `Migration complete!${encryptionInfo}`,
      progress: 100,
    };

    return {
      success: true,
      sourcePath,
      destinationPath: actualDestination,
      filesProcessed,
      bytesProcessed,
      duration: Date.now() - startTime,
      encryption: hasEncryption && encryption ? {
        type: encryption.type,
        filesEncrypted: encryption.type === 'aes256' ? filesEncrypted : undefined,
        containerPath: encryptionState.veracryptContainerPath || encryptionState.luksContainerPath,
      } : undefined,
    };
  } catch (error) {
    await cleanupCreatedContainer();
    const errorMsg = (error as Error).message || 'Migration failed';
    audit({
      level: 'error',
      category: 'data',
      event: 'profile_migration_failed',
      details: {
        userId,
        username,
        source: sourcePath,
        destination: actualDestination,
        error: errorMsg,
      },
      actor: userId,
    });
    yield {
      step: 'error',
      status: 'failed',
      message: 'Migration failed',
      error: errorMsg,
    };
    return {
      success: false,
      sourcePath,
      destinationPath: actualDestination,
      filesProcessed,
      bytesProcessed,
      duration: Date.now() - startTime,
      error: errorMsg,
    };
  } finally {
    encryptionKey?.fill(0);
    encryptionSalt?.fill(0);
  }
}
