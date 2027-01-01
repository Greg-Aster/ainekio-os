/**
 * Profile Migration Reset & Duration Estimation
 */

import fs from 'node:fs';
import path from 'node:path';
import { getDefaultProfilePath } from '../storage/path-builder.js';
import { getProfileStorageConfig, updateProfileStorage } from '../auth/users.js';
import { audit } from '../system/audit.js';
import {
  getEncryptionMeta,
  isProfileEncrypted,
  isProfileUnlocked,
  lockProfile,
} from '../security/encryption.js';
import { isContainerMounted, unmountContainer } from '../security/veracrypt.js';
import { unmountAndCloseLuks } from '../security/luks.js';
import { getAllFiles, calculateTotalSize } from './profile-migration-fs.js';

/**
 * Reset profile to default location
 *
 * @param userId - User ID
 * @param username - Username
 */
export async function resetProfileToDefault(
  userId: string,
  username: string
): Promise<void> {
  const defaultPath = getDefaultProfilePath(username);

  // Verify default profile directory still exists so users who migrated with keepSource=false are not stranded
  if (!fs.existsSync(defaultPath) || !fs.statSync(defaultPath).isDirectory()) {
    throw new Error(
      `Default profile directory does not exist at ${defaultPath}. ` +
      'Migrate your profile back to the default location instead of resetting.'
    );
  }

  const currentConfig = getProfileStorageConfig(username);
  const previousPath = currentConfig?.path;
  const switchingAwayFromCustomPath = Boolean(
    previousPath && path.resolve(previousPath) !== path.resolve(defaultPath)
  );

  // Unmount/close any active encrypted volume before resetting profile path
  if (currentConfig?.encryption?.type === 'luks') {
    const mapperName = currentConfig.encryption.mapperName || `metahuman-${username}`;
    const luksResult = await unmountAndCloseLuks(mapperName);
    if (!luksResult.success) {
      throw new Error(luksResult.error || `Failed to unmount/close LUKS volume ${mapperName}`);
    }
  } else if (currentConfig?.encryption?.type === 'veracrypt' && currentConfig.encryption.volumePath) {
    const vcStatus = await isContainerMounted(currentConfig.encryption.volumePath);
    if (vcStatus.mounted) {
      await unmountContainer(vcStatus.mountPoint || currentConfig.encryption.volumePath);
    }
  }

  // Evict old custom path's cached AES-256 key from memory
  if (switchingAwayFromCustomPath && previousPath) {
    lockProfile(previousPath);
  }

  // Preserve AES-256 encryption config if the default profile itself is AES-256 encrypted
  const defaultIsAesEncrypted = isProfileEncrypted(defaultPath);
  if (defaultIsAesEncrypted) {
    const meta = getEncryptionMeta(defaultPath);
    updateProfileStorage(userId, {
      path: defaultPath,
      type: 'encrypted',
      fallbackBehavior: 'error',
      encryption: {
        type: 'aes256',
        unlocked: isProfileUnlocked(defaultPath),
        encryptedAt: meta?.createdAt,
        useLoginPassword: meta?.useLoginPassword ?? false,
      },
    });
  } else {
    // Clear the custom storage config
    updateProfileStorage(userId, null);
  }

  audit({
    level: 'info',
    category: 'data',
    event: 'profile_path_reset',
    details: {
      userId,
      username,
      previousPath,
      defaultPath,
      defaultEncrypted: defaultIsAesEncrypted,
    },
    actor: userId,
  });
}

/**
 * Estimate migration duration based on file count and size
 *
 * @param sourcePath - Source profile path
 * @returns Estimated duration in seconds
 */
export async function estimateMigrationDuration(
  sourcePath: string
): Promise<{ files: number; bytes: number; estimatedSeconds: number }> {
  const files = await getAllFiles(sourcePath);
  const bytes = await calculateTotalSize(files);

  // Rough estimate: 50MB/s for local, less for external
  const bytesPerSecond = 50 * 1024 * 1024;
  const estimatedSeconds = Math.max(1, Math.ceil(bytes / bytesPerSecond) + files.length * 0.01);

  return {
    files: files.length,
    bytes,
    estimatedSeconds,
  };
}
