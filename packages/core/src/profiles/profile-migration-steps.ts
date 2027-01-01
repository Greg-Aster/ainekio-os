/**
 * Profile Migration Execution Steps
 *
 * Validation, file transfer (copy/encrypt/decrypt), and integrity verification
 * async generator steps used by migrateProfile.
 */

import fs from 'node:fs';
import path from 'node:path';
import { validateProfilePath } from '../security/path-security.js';
import { audit } from '../system/audit.js';
import {
  encrypt,
  decrypt,
  decryptChunkedFileToFile,
  isProfileEncrypted,
  isProfileUnlocked,
  getCachedKey,
  ENCRYPTED_EXTENSION,
  CHUNKED_EXTENSION,
  type EncryptedData,
} from '../security/encryption.js';
import {
  copyFileWithEncryption,
  reencryptChunkedFile,
  hashEncryptedSourceFile,
  hashFile,
  verifyFile,
} from './profile-migration-crypto.js';
import {
  copyFileWithProgress,
  pathsOverlap,
  resolveCanonicalProfilePath,
  findOverlappingProfileOwner,
  formatBytes,
} from './profile-migration-fs.js';
import type {
  EncryptionOptions,
  MigrationProgress,
  MigrationResult,
  PlannedFile,
  ValidatedMigrationState,
} from './profile-migration-types.js';

export type ValidationOutcome =
  | { ok: true; state: ValidatedMigrationState }
  | { ok: false; result: MigrationResult };

/**
 * Step 1: Validate destination path, overlap, source unlock state, and emptiness
 * BEFORE creating any containers.
 */
export async function* validateMigrationRequest(params: {
  userId: string;
  username: string;
  sourcePath: string;
  destination: string;
  overwrite: boolean;
  startTime: number;
}): AsyncGenerator<MigrationProgress, ValidationOutcome, unknown> {
  const { userId, username, sourcePath, destination, overwrite, startTime } = params;

  yield {
    step: 'validate',
    status: 'running',
    message: 'Validating destination path...',
  };

  const validation = validateProfilePath(destination, { checkExists: false });
  if (!validation.valid) {
    yield {
      step: 'validate',
      status: 'failed',
      message: 'Destination validation failed',
      error: validation.errors.join(', '),
    };

    audit({
      level: 'error',
      category: 'security',
      event: 'profile_migration_failed',
      details: {
        userId,
        username,
        source: sourcePath,
        destination,
        reason: 'validation_failed',
        errors: validation.errors,
      },
      actor: userId,
    });

    return {
      ok: false,
      result: {
        success: false,
        sourcePath,
        destinationPath: destination,
        filesProcessed: 0,
        bytesProcessed: 0,
        duration: Date.now() - startTime,
        error: validation.errors.join(', '),
      },
    };
  }

  const resolvedSource = resolveCanonicalProfilePath(sourcePath);
  const resolvedDest = resolveCanonicalProfilePath(validation.resolvedPath);

  // Reject identical or nested (overlapping) source/destination paths
  if (pathsOverlap(resolvedSource, resolvedDest)) {
    yield {
      step: 'validate',
      status: 'failed',
      message: 'Source and destination paths overlap',
      error: 'Destination path cannot be the same as, inside, or an ancestor of the current profile path',
    };

    audit({
      level: 'error',
      category: 'security',
      event: 'profile_migration_failed',
      details: {
        userId,
        username,
        source: resolvedSource,
        destination: resolvedDest,
        reason: 'overlapping_paths',
      },
      actor: userId,
    });

    return {
      ok: false,
      result: {
        success: false,
        sourcePath,
        destinationPath: resolvedDest,
        filesProcessed: 0,
        bytesProcessed: 0,
        duration: Date.now() - startTime,
        error: 'Source and destination paths overlap',
      },
    };
  }

  // Reject destinations that overwrite, nest inside, or wrap another user's profile storage
  const conflictingUser = findOverlappingProfileOwner(resolvedDest, username);
  if (conflictingUser) {
    const errorMsg = 'Destination path overlaps with storage owned by another account';
    yield {
      step: 'validate',
      status: 'failed',
      message: 'Destination overlaps with another account',
      error: errorMsg,
    };

    audit({
      level: 'error',
      category: 'security',
      event: 'profile_migration_failed',
      details: {
        userId,
        username,
        source: resolvedSource,
        destination: resolvedDest,
        reason: 'cross_user_overlap',
        conflictingUser,
      },
      actor: userId,
    });

    return {
      ok: false,
      result: {
        success: false,
        sourcePath,
        destinationPath: resolvedDest,
        filesProcessed: 0,
        bytesProcessed: 0,
        duration: Date.now() - startTime,
        error: errorMsg,
      },
    };
  }

  // If the source profile is AES-256 encrypted, require it to be unlocked before proceeding
  const sourceIsAesEncrypted = isProfileEncrypted(sourcePath);
  let sourceEncryptionKey: Buffer | null = null;
  if (sourceIsAesEncrypted) {
    if (!isProfileUnlocked(sourcePath)) {
      yield {
        step: 'validate',
        status: 'failed',
        message: 'Source profile is locked',
        error: 'Unlock the AES-256 encrypted source profile before migrating',
      };
      return {
        ok: false,
        result: {
          success: false,
          sourcePath,
          destinationPath: resolvedDest,
          filesProcessed: 0,
          bytesProcessed: 0,
          duration: Date.now() - startTime,
          error: 'Source profile is locked',
        },
      };
    }
    sourceEncryptionKey = getCachedKey(sourcePath);
    if (!sourceEncryptionKey) {
      yield {
        step: 'validate',
        status: 'failed',
        message: 'Source encryption key unavailable',
        error: 'Unlock the AES-256 encrypted source profile before migrating',
      };
      return {
        ok: false,
        result: {
          success: false,
          sourcePath,
          destinationPath: resolvedDest,
          filesProcessed: 0,
          bytesProcessed: 0,
          duration: Date.now() - startTime,
          error: 'Source encryption key unavailable',
        },
      };
    }
  }

  // Check if destination already has files BEFORE creating LUKS/VeraCrypt containers inside it
  if (!overwrite) {
    try {
      const destFiles = await fs.promises.readdir(resolvedDest);
      if (destFiles.length > 0) {
        yield {
          step: 'validate',
          status: 'failed',
          message: 'Destination is not empty',
          error: 'Destination directory is not empty. Use overwrite option to proceed.',
        };
        return {
          ok: false,
          result: {
            success: false,
            sourcePath,
            destinationPath: resolvedDest,
            filesProcessed: 0,
            bytesProcessed: 0,
            duration: Date.now() - startTime,
            error: 'Destination not empty',
          },
        };
      }
    } catch {
      // Directory doesn't exist, that's fine
    }
  }

  yield {
    step: 'validate',
    status: 'completed',
    message: 'Destination validated',
  };

  return {
    ok: true,
    state: {
      resolvedSource,
      resolvedDest,
      sourceIsAesEncrypted,
      sourceEncryptionKey,
    },
  };
}

export interface CopyStepOutcome {
  ok: boolean;
  filesProcessed: number;
  bytesProcessed: number;
  filesEncrypted: number;
  error?: string;
}

/**
 * Step 4: Copy files with optional encryption/decryption/re-encryption.
 */
export async function* copyPlannedFiles(params: {
  userId: string;
  username: string;
  sourcePath: string;
  actualDestination: string;
  plannedFiles: PlannedFile[];
  totalBytes: number;
  encryption?: EncryptionOptions;
  encryptionKey: Buffer | null;
  sourceEncryptionKey: Buffer | null;
}): AsyncGenerator<MigrationProgress, CopyStepOutcome, unknown> {
  const {
    userId,
    username,
    sourcePath,
    actualDestination,
    plannedFiles,
    totalBytes,
    encryption,
    encryptionKey,
    sourceEncryptionKey,
  } = params;

  const copyMessage = encryption?.type === 'aes256'
    ? 'Encrypting and copying files...'
    : 'Copying files...';

  yield {
    step: 'copy',
    status: 'running',
    message: copyMessage,
    progress: 0,
    totalFiles: plannedFiles.length,
    processedFiles: 0,
    totalBytes,
    bytesProcessed: 0,
  };

  let filesProcessed = 0;
  let bytesProcessed = 0;
  let filesEncrypted = 0;
  const failedFiles: string[] = [];
  const targetIsAes = encryption?.type === 'aes256' && encryptionKey !== null;

  for (let i = 0; i < plannedFiles.length; i++) {
    const plan = plannedFiles[i];
    const { sourceFile, relativePath, isSourceEnc, isSourceChunked, destLogicalPath, skipEncryption } = plan;
    const encryptTarget = targetIsAes && !skipEncryption;

    try {
      let actualDestFile = destLogicalPath;

      if (isSourceChunked) {
        if (encryptTarget) {
          actualDestFile = destLogicalPath + CHUNKED_EXTENSION;
          await reencryptChunkedFile(sourceFile, actualDestFile, sourceEncryptionKey!, encryptionKey!);
          filesEncrypted++;
        } else {
          await decryptChunkedFileToFile(sourceFile, destLogicalPath, sourceEncryptionKey!);
        }
      } else if (isSourceEnc) {
        const raw = await fs.promises.readFile(sourceFile, 'utf8');
        const encryptedData = JSON.parse(raw) as EncryptedData;
        const plaintext = decrypt(encryptedData, sourceEncryptionKey!);
        await fs.promises.mkdir(path.dirname(destLogicalPath), { recursive: true });

        if (encryptTarget) {
          actualDestFile = destLogicalPath + ENCRYPTED_EXTENSION;
          const reEncrypted = encrypt(plaintext, encryptionKey!);
          await fs.promises.writeFile(actualDestFile, JSON.stringify(reEncrypted), 'utf8');
          filesEncrypted++;
        } else {
          await fs.promises.writeFile(destLogicalPath, plaintext);
        }
      } else if (encryptTarget) {
        // Plaintext source -> AES-256 encrypted target
        await copyFileWithEncryption(sourceFile, destLogicalPath, encryptionKey!, () => {
          // Progress callback
        });
        filesEncrypted++;
        if (fs.existsSync(destLogicalPath + CHUNKED_EXTENSION)) {
          actualDestFile = destLogicalPath + CHUNKED_EXTENSION;
        } else {
          actualDestFile = destLogicalPath + ENCRYPTED_EXTENSION;
        }
      } else {
        // Plaintext source -> Plaintext target (or LUKS/VeraCrypt/skipped file)
        await copyFileWithProgress(sourceFile, destLogicalPath, () => {
          // Progress callback
        });
      }

      const stats = await fs.promises.stat(actualDestFile);
      bytesProcessed += stats.size;
      filesProcessed++;

      // Show appropriate action verb
      let actionVerb = 'Copying';
      if (encryption?.type === 'aes256') {
        actionVerb = skipEncryption ? 'Copying (unencrypted)' : 'Encrypting';
      } else if (isSourceEnc || isSourceChunked) {
        actionVerb = 'Decrypting';
      }

      yield {
        step: 'copy',
        status: 'running',
        message: `${actionVerb}: ${relativePath}`,
        progress: Math.round((filesProcessed / plannedFiles.length) * 100),
        currentFile: relativePath,
        totalFiles: plannedFiles.length,
        processedFiles: filesProcessed,
        totalBytes,
        bytesProcessed,
      };
    } catch (error) {
      failedFiles.push(relativePath);
      console.error(`[migration] Failed to copy ${relativePath}:`, error);
    }
  }

  if (failedFiles.length > 0) {
    const failureSummary = `Failed to copy ${failedFiles.length} file(s): ${failedFiles.slice(0, 5).join(', ')}${failedFiles.length > 5 ? '...' : ''}`;
    yield {
      step: 'copy',
      status: 'failed',
      message: `Copy failed (${failedFiles.length} file(s) failed)`,
      error: failureSummary,
      totalFiles: plannedFiles.length,
      processedFiles: filesProcessed,
    };

    audit({
      level: 'error',
      category: 'data',
      event: 'profile_migration_failed',
      details: {
        userId,
        username,
        source: sourcePath,
        destination: actualDestination,
        reason: 'copy_failed',
        failedCount: failedFiles.length,
        failedFiles: failedFiles.slice(0, 20),
      },
      actor: userId,
    });

    return {
      ok: false,
      filesProcessed,
      bytesProcessed,
      filesEncrypted,
      error: failureSummary,
    };
  }

  yield {
    step: 'copy',
    status: 'completed',
    message: `Copied ${filesProcessed} files (${formatBytes(bytesProcessed)})`,
    progress: 100,
    totalFiles: plannedFiles.length,
    processedFiles: filesProcessed,
  };

  return { ok: true, filesProcessed, bytesProcessed, filesEncrypted };
}

/**
 * Step 5: Verify file integrity against source hashes.
 */
export async function* verifyPlannedFiles(params: {
  plannedFiles: PlannedFile[];
  sourceEncryptionKey: Buffer | null;
}): AsyncGenerator<MigrationProgress, { ok: boolean }, unknown> {
  const { plannedFiles, sourceEncryptionKey } = params;

  yield {
    step: 'verify',
    status: 'running',
    message: 'Verifying file integrity...',
    progress: 0,
  };

  let verifiedCount = 0;
  const failedVerify: string[] = [];

  for (let i = 0; i < plannedFiles.length; i++) {
    const plan = plannedFiles[i];
    let isValid = false;

    try {
      if (plan.isSourceEnc || plan.isSourceChunked) {
        const [sourcePlainHash, destHash] = await Promise.all([
          hashEncryptedSourceFile(plan.sourceFile, sourceEncryptionKey!, plan.isSourceChunked),
          hashFile(plan.destLogicalPath),
        ]);
        isValid = sourcePlainHash === destHash;
      } else {
        isValid = await verifyFile(plan.sourceFile, plan.destLogicalPath);
      }
    } catch {
      isValid = false;
    }

    if (isValid) {
      verifiedCount++;
    } else {
      failedVerify.push(plan.logicalRelativePath);
    }

    if ((i + 1) % 10 === 0 || i === plannedFiles.length - 1) {
      yield {
        step: 'verify',
        status: 'running',
        message: `Verifying: ${verifiedCount}/${plannedFiles.length}`,
        progress: Math.round(((i + 1) / plannedFiles.length) * 100),
      };
    }
  }

  if (failedVerify.length > 0) {
    yield {
      step: 'verify',
      status: 'failed',
      message: `${failedVerify.length} files failed integrity check`,
      error: `Failed files: ${failedVerify.slice(0, 5).join(', ')}${failedVerify.length > 5 ? '...' : ''}`,
    };
    return { ok: false };
  }

  yield {
    step: 'verify',
    status: 'completed',
    message: `Verified ${verifiedCount} files`,
    progress: 100,
  };

  return { ok: true };
}
