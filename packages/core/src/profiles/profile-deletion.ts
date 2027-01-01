/**
 * Profile Deletion Operations
 *
 * Handles safe profile directory removal and complete cascading user+profile deletion.
 */

import fs from 'fs-extra';
import { getProfilePaths } from '../storage/path-builder.js';
import { audit } from '../system/audit.js';
import { deleteUser, getUserByUsername } from '../auth/users.js';
import { validateProfileDeletion } from '../storage/storage-client.js';

/**
 * Delete a user's profile (DANGEROUS - requires explicit confirmation)
 * Uses storage router to delete from the correct location (respects external/encrypted storage)
 */
export async function deleteProfile(username: string, confirm: boolean = false): Promise<void> {
  if (!confirm) {
    throw new Error('Profile deletion requires explicit confirmation');
  }

  // Validate profile ownership & safety before deleting anything
  validateProfileDeletion(username, []);

  // Use storage router to get correct profile location (respects external/encrypted storage)
  const profilePaths = getProfilePaths(username);
  const profileRoot = profilePaths.root;

  if (!fs.existsSync(profileRoot)) {
    throw new Error(`Profile does not exist: ${username}`);
  }

  audit({
    level: 'warn',
    category: 'data_change',
    event: 'profile_deletion_started',
    details: { username, profileRoot },
    actor: 'system',
  });

  await fs.remove(profileRoot);

  audit({
    level: 'warn',
    category: 'data_change',
    event: 'profile_deleted',
    details: { username, profileRoot },
    actor: 'system',
  });
}

/**
 * Complete profile deletion with full cascading cleanup
 *
 * Deletes:
 * 1. All active sessions for the user
 * 2. User record from persona/users.json
 * 3. Profile directory (profiles/<username>/)
 *
 * @param username - Username to delete
 * @param requestingUserId - ID of user requesting deletion (for security checks)
 * @param actor - Actor name for audit trail
 * @returns Deletion result with details
 */
export async function deleteProfileComplete(
  username: string,
  requestingUserId: string,
  actor: string
): Promise<{
  success: boolean;
  username: string;
  sessionsDeleted: number;
  userDeleted: boolean;
  profileDeleted: boolean;
  error?: string;
}> {
  try {
    // Load the session owner only when profile deletion is requested.
    const { deleteUserSessions } = await import('../auth/sessions.js');

    // Step 1: Validate target user exists
    const targetUser = getUserByUsername(username);
    if (!targetUser) {
      return {
        success: false,
        username,
        sessionsDeleted: 0,
        userDeleted: false,
        profileDeleted: false,
        error: `User '${username}' not found`,
      };
    }

    // Step 2: Security checks

    // Prevent owner deletion
    if (targetUser.role === 'owner') {
      return {
        success: false,
        username,
        sessionsDeleted: 0,
        userDeleted: false,
        profileDeleted: false,
        error: 'Cannot delete owner account',
      };
    }

    const isSelfDeletion = targetUser.id === requestingUserId;

    if (isSelfDeletion && targetUser.role !== 'standard') {
      return {
        success: false,
        username,
        sessionsDeleted: 0,
        userDeleted: false,
        profileDeleted: false,
        error: 'Cannot delete your own account while logged in',
      };
    }

    // Prevent guest profile deletion (it's special)
    if (username === 'guest') {
      return {
        success: false,
        username,
        sessionsDeleted: 0,
        userDeleted: false,
        profileDeleted: false,
        error: 'Cannot delete the guest profile',
      };
    }

    // Step 3: Resolve profile directory through storage router without silently falling back
    // to profiles/<username> if custom/encrypted storage is unavailable or locked.
    const profilePaths = getProfilePaths(username);
    const profileRoot = profilePaths.root;
    const profileExistsCheck = await fs.pathExists(profileRoot);

    if (profileExistsCheck) {
      validateProfileDeletion(username, []);
    }

    audit({
      level: 'warn',
      category: 'security',
      event: 'profile_deletion_initiated',
      details: {
        targetUsername: username,
        targetUserId: targetUser.id,
        requestingUserId,
        profileExists: profileExistsCheck,
      },
      actor,
    });

    // Step 4: Delete all active sessions before removing storage or account
    const sessionsDeleted = deleteUserSessions(targetUser.id);

    // Step 5: Remove profile directory BEFORE deleting the user record so a failed
    // removal does not orphan the directory without a user entry. Evict AES RAM keys too.
    const { lockProfile } = await import('../security/encryption-manager.js');
    const encType = targetUser.metadata?.profileStorage?.encryption?.type;
    let profileDeleted = false;
    if (profileExistsCheck) {
      if (encType === 'aes256') {
        await lockProfile(targetUser.id);
      }
      if (encType === 'luks' || encType === 'veracrypt') {
        // Delete contents inside the mounted volume, then unmount cleanly rather than
        // failing rmdir(mountPoint) with EBUSY.
        await fs.emptyDir(profileRoot);
        await lockProfile(targetUser.id);
      } else {
        await fs.remove(profileRoot);
      }
      profileDeleted = true;

      audit({
        level: 'warn',
        category: 'data_change',
        event: 'profile_directory_deleted',
        details: { username, profileRoot },
        actor,
      });
    }

    // Step 6: Delete user record after storage cleanup succeeds
    const userDeleted = deleteUser(targetUser.id);

    // Final audit log
    audit({
      level: 'warn',
      category: 'security',
      event: 'profile_deletion_completed',
      details: {
        username,
        userId: targetUser.id,
        sessionsDeleted,
        userDeleted,
        profileDeleted,
      },
      actor,
    });

    return {
      success: true,
      username,
      sessionsDeleted,
      userDeleted,
      profileDeleted,
    };
  } catch (error) {
    audit({
      level: 'error',
      category: 'security',
      event: 'profile_deletion_failed',
      details: {
        username,
        error: (error as Error).message,
      },
      actor,
    });

    return {
      success: false,
      username,
      sessionsDeleted: 0,
      userDeleted: false,
      profileDeleted: false,
      error: (error as Error).message,
    };
  }
}
