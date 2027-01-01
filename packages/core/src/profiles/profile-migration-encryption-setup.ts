/**
 * Profile Migration Encryption Setup & Container Cleanup
 *
 * Handles VeraCrypt container creation, LUKS container creation,
 * AES-256 key derivation, and best-effort rollback cleanup.
 */

import fs from 'node:fs';
import path from 'node:path';
import { deriveKey, generateSalt } from '../security/encryption.js';
import {
  checkVeraCrypt,
  createMetaHumanContainer,
  unmountContainer,
} from '../security/veracrypt.js';
import {
  checkLuks,
  createMetaHumanLuksContainer,
  unmountAndCloseLuks,
} from '../security/luks.js';
import type {
  EncryptionOptions,
  EncryptionSetupState,
  MigrationProgress,
  MigrationResult,
} from './profile-migration-types.js';

export type EncryptionSetupOutcome =
  | { ok: true; state: EncryptionSetupState }
  | { ok: false; result: MigrationResult };

function failSetup(
  sourcePath: string,
  destinationPath: string,
  startTime: number,
  error: string
): EncryptionSetupOutcome {
  return {
    ok: false,
    result: {
      success: false,
      sourcePath,
      destinationPath,
      filesProcessed: 0,
      bytesProcessed: 0,
      duration: Date.now() - startTime,
      error,
    },
  };
}

/**
 * Set up optional encryption (VeraCrypt, LUKS, or AES-256) before scanning/copying files.
 */
export async function* setupMigrationEncryption(params: {
  username: string;
  sourcePath: string;
  resolvedDest: string;
  encryption?: EncryptionOptions;
  startTime: number;
}): AsyncGenerator<MigrationProgress, EncryptionSetupOutcome, unknown> {
  const { username, sourcePath, resolvedDest, encryption, startTime } = params;
  const state: EncryptionSetupState = {
    actualDestination: resolvedDest,
    encryptionKey: null,
    encryptionSalt: null,
  };

  // Step 0: Handle VeraCrypt container setup (if selected)
  if (encryption?.type === 'veracrypt') {
    if (!encryption.password) {
      yield {
        step: 'encryption_setup',
        status: 'failed',
        message: 'Encryption password required',
        error: 'Password is required for VeraCrypt encryption',
      };
      return failSetup(sourcePath, resolvedDest, startTime, 'Password required for encryption');
    }

    if (
      encryption.containerSize !== undefined &&
      (!Number.isInteger(encryption.containerSize) || encryption.containerSize <= 0)
    ) {
      yield {
        step: 'encryption_setup',
        status: 'failed',
        message: 'Invalid container size',
        error: 'Container size must be a positive integer',
      };
      return failSetup(sourcePath, resolvedDest, startTime, 'Invalid container size');
    }

    yield {
      step: 'encryption_setup',
      status: 'running',
      message: 'Checking VeraCrypt installation...',
    };

    const veracryptStatus = checkVeraCrypt();
    if (!veracryptStatus.installed) {
      yield {
        step: 'encryption_setup',
        status: 'failed',
        message: 'VeraCrypt not installed',
        error: 'VeraCrypt must be installed for container encryption',
      };
      return failSetup(sourcePath, resolvedDest, startTime, 'VeraCrypt not installed');
    }

    yield {
      step: 'encryption_setup',
      status: 'running',
      message: 'Creating VeraCrypt container...',
    };

    try {
      const containerSize = encryption.containerSize ?? 2 * 1024 * 1024 * 1024; // 2GB default
      const result = await createMetaHumanContainer(
        resolvedDest,
        username,
        encryption.password,
        containerSize,
        () => {
          // Progress callback
        }
      );

      state.veracryptContainerPath = result.containerPath;
      state.actualDestination = result.mountPoint;

      yield {
        step: 'encryption_setup',
        status: 'completed',
        message: `VeraCrypt container created at ${result.containerPath}`,
      };
    } catch (error) {
      const message = (error as Error).message;
      yield {
        step: 'encryption_setup',
        status: 'failed',
        message: 'Failed to create VeraCrypt container',
        error: message,
      };
      return failSetup(sourcePath, resolvedDest, startTime, message);
    }
  }

  // Step 0a: Handle LUKS container setup (if selected)
  if (encryption?.type === 'luks') {
    if (!encryption.password) {
      yield {
        step: 'encryption_setup',
        status: 'failed',
        message: 'Encryption password required',
        error: 'Password is required for LUKS encryption',
      };
      return failSetup(sourcePath, resolvedDest, startTime, 'Password required for encryption');
    }

    yield {
      step: 'encryption_setup',
      status: 'running',
      message: 'Checking LUKS (cryptsetup) installation...',
    };

    const luksStatus = checkLuks();
    if (!luksStatus.installed) {
      yield {
        step: 'encryption_setup',
        status: 'failed',
        message: 'LUKS not available',
        error: 'cryptsetup must be installed for LUKS encryption. Run: sudo apt install cryptsetup',
      };
      return failSetup(sourcePath, resolvedDest, startTime, 'cryptsetup not installed');
    }

    const sizeMB = encryption.containerSize !== undefined
      ? Math.floor(encryption.containerSize / (1024 * 1024))
      : 102400; // 100GB default

    if (
      (encryption.containerSize !== undefined &&
        (!Number.isInteger(encryption.containerSize) || encryption.containerSize <= 0)) ||
      !Number.isInteger(sizeMB) ||
      sizeMB <= 0
    ) {
      yield {
        step: 'encryption_setup',
        status: 'failed',
        message: 'Invalid LUKS container size',
        error: 'Container size must be a positive integer of at least 1 MB',
      };
      return failSetup(sourcePath, resolvedDest, startTime, 'Invalid LUKS container size');
    }

    yield {
      step: 'encryption_setup',
      status: 'running',
      message: 'Creating LUKS encrypted container...',
    };

    try {
      // Create LUKS container:
      // - Container file stored in the parent of the configured destination.
      // - Mount point is the configured profile destination itself.
      const containerDir = path.dirname(resolvedDest);
      const result = await createMetaHumanLuksContainer(
        containerDir,
        username,
        encryption.password,
        sizeMB,
        {
          mountPoint: resolvedDest,
          onProgress: () => {
            // Progress callback
          },
        }
      );

      state.luksContainerPath = result.containerPath;
      state.actualDestination = result.mountPoint;

      yield {
        step: 'encryption_setup',
        status: 'completed',
        message: `LUKS container created at ${result.containerPath}`,
      };
    } catch (error) {
      const message = (error as Error).message;
      yield {
        step: 'encryption_setup',
        status: 'failed',
        message: 'Failed to create LUKS container',
        error: message,
      };
      return failSetup(sourcePath, resolvedDest, startTime, message);
    }
  }

  // Step 0b: Setup AES-256 encryption key (if selected) - derive ONCE and reuse salt/key
  if (encryption?.type === 'aes256') {
    if (!encryption.password) {
      yield {
        step: 'encryption_setup',
        status: 'failed',
        message: 'Encryption password required',
        error: 'Password is required for AES-256 encryption',
      };
      return failSetup(sourcePath, resolvedDest, startTime, 'Password required for encryption');
    }

    yield {
      step: 'encryption_setup',
      status: 'running',
      message: 'Deriving encryption key...',
    };

    try {
      state.encryptionSalt = generateSalt();
      state.encryptionKey = deriveKey(encryption.password, state.encryptionSalt);

      yield {
        step: 'encryption_setup',
        status: 'completed',
        message: 'Encryption key derived (AES-256-GCM)',
      };
    } catch (error) {
      state.encryptionKey?.fill(0);
      state.encryptionSalt?.fill(0);
      state.encryptionKey = null;
      state.encryptionSalt = null;
      const message = (error as Error).message;
      yield {
        step: 'encryption_setup',
        status: 'failed',
        message: 'Failed to derive encryption key',
        error: message,
      };
      return failSetup(sourcePath, resolvedDest, startTime, message);
    }
  }

  return { ok: true, state };
}

/**
 * Best-effort cleanup of newly created LUKS/VeraCrypt containers if migration fails
 * before profile storage configuration is updated.
 */
export async function cleanupMigrationContainer(params: {
  username: string;
  configUpdated: boolean;
  state: EncryptionSetupState;
}): Promise<void> {
  const { username, configUpdated, state } = params;
  if (configUpdated) return;

  if (state.luksContainerPath) {
    const mapperName = `metahuman-${username}`;
    try {
      await unmountAndCloseLuks(mapperName);
    } catch {
      // Best-effort cleanup
    }
    try {
      if (fs.existsSync(state.luksContainerPath)) {
        await fs.promises.unlink(state.luksContainerPath);
      }
    } catch {
      // Best-effort cleanup
    }
    state.luksContainerPath = undefined;
  }

  if (state.veracryptContainerPath) {
    try {
      await unmountContainer(state.actualDestination);
    } catch {
      try {
        await unmountContainer(state.veracryptContainerPath);
      } catch {
        // Best-effort cleanup
      }
    }
    try {
      if (fs.existsSync(state.veracryptContainerPath)) {
        await fs.promises.unlink(state.veracryptContainerPath);
      }
    } catch {
      // Best-effort cleanup
    }
    state.veracryptContainerPath = undefined;
  }
}
