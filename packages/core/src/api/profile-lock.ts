/**
 * Shared profile-lock inspection for API and chat turn boundaries.
 *
 * Kept out of `locks.ts` so low-level filesystem locks never participate in an
 * ESM cycle with `storage-client.ts` / `profile-sync.ts`.
 */

import { isProfileEncrypted, isProfileUnlocked } from '../security/encryption.js';
import { isProfileLockedError } from '../profiles/profile-sync.js';
import { storageClient } from '../storage/storage-client.js';

export class ProfileLockedError extends Error {
  readonly status = 423;

  constructor(message: string) {
    super(message);
    this.name = 'ProfileLockedError';
  }
}

/**
 * Canonical check for whether an encrypted or unavailable profile is currently locked.
 * Returns a human-readable lock reason when locked, or null when accessible.
 */
export function getProfileLockReason(username: string): string | null {
  try {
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
  } catch (error) {
    if (isProfileLockedError(error)) {
      return (error as Error).message;
    }
  }
  return null;
}
