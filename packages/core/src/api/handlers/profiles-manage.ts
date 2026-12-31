/**
 * Profiles Management API Handlers
 *
 * Unified handlers for profile management operations.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';
import { getUserByUsername, createUser, deleteUser, hasOwner, isReservedUsername, listVisibleProfiles } from '../../auth/users.js';
import { profileExists, copyPersonaToGuest, deleteProfileComplete, initializeProfile, createMutantSuperIntelligence } from '../../profiles/profile.js';
import { generateRecoveryCodes, saveRecoveryCodes } from '../../security/recovery-codes.js';
import { audit } from '../../system/audit.js';
import { updateSessionMetadata } from '../../auth/sessions.js';
import { ROOT } from '../../storage/paths.js';
import path from 'node:path';
import fs from 'fs-extra';

/**
 * POST /api/profiles/select - Set active profile for guest session
 * Body: { username: string }
 */
export async function handleSelectProfile(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { user, body, sessionId } = req;

  try {
    // Only guest sessions can select public profiles to view
    if (!user.isAuthenticated || user.role !== 'guest') {
      return { status: 403, error: 'Only guest sessions can select public profiles' };
    }

    const { username } = body || {};

    if (!username) {
      return { status: 400, error: 'Username required' };
    }

    // Easter egg: Handle "mutant-super-intelligence" profile
    if (username === 'mutant-super-intelligence') {
      const publicProfiles = listVisibleProfiles();

      if (publicProfiles.length < 2) {
        return { status: 400, error: 'Insufficient public profiles for merger' };
      }

      // Create a special merged persona for mutant-super-intelligence
      await createMutantSuperIntelligence(publicProfiles.map(p => p.username));

      // Store all public profile usernames in session for memory merging
      if (sessionId) {
        updateSessionMetadata(sessionId, {
          activeProfile: 'guest',
          sourceProfile: 'mutant-super-intelligence',
          mergedProfiles: publicProfiles.map(p => p.username),
        });
      }

      audit({
        level: 'info',
        category: 'security',
        event: 'mutant_super_intelligence_activated',
        actor: user.username || 'anonymous',
        details: { mergedProfiles: publicProfiles.map(p => p.username) },
      });

      return successResponse({
        success: true,
        profile: 'guest',
        sourceProfile: 'mutant-super-intelligence',
        merged: true,
        profiles: publicProfiles.map(p => p.username),
      });
    }

    // Verify profile exists
    if (!profileExists(username)) {
      return { status: 404, error: 'Profile not found' };
    }

    // Verify profile is public
    const targetUser = getUserByUsername(username);
    const visibility = targetUser?.metadata?.profileVisibility || 'private';

    if (visibility !== 'public') {
      return { status: 403, error: 'Profile is not public' };
    }

    // Copy persona data from selected profile to guest profile
    await copyPersonaToGuest(username);

    // Update session with guest profile
    if (sessionId) {
      updateSessionMetadata(sessionId, {
        activeProfile: 'guest',
        sourceProfile: username,
      });
    }

    audit({
      level: 'info',
      category: 'security',
      event: 'guest_profile_selected',
      actor: user.username || 'anonymous',
      details: {
        selectedProfile: username,
        activeProfile: 'guest',
        personaCopied: true,
      },
    });

    return successResponse({
      success: true,
      profile: 'guest',
      sourceProfile: username,
    });
  } catch (error) {
    console.error('[profiles/select] Error:', error);
    return { status: 500, error: (error as Error).message || 'Failed to select profile' };
  }
}

/**
 * POST /api/profiles/delete - Delete a user profile
 * Body: { username: string, confirmUsername: string }
 */
export async function handleDeleteProfile(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { user, body } = req;

  try {
    if (!user.isAuthenticated) {
      return { status: 401, error: 'Authentication required' };
    }

    const { username, confirmUsername } = body || {};

    const isSelfDelete = user.role === 'standard' && user.username === username;

    if (user.role !== 'owner' && !isSelfDelete) {
      return { status: 403, error: 'Owner permission required to delete other profiles' };
    }

    // Validate request parameters
    if (!username || typeof username !== 'string') {
      return { status: 400, error: 'Invalid request: username is required' };
    }

    if (confirmUsername !== username) {
      return { status: 400, error: 'Confirmation username does not match' };
    }

    // Perform deletion with full cascading cleanup
    const actorId = user.userId || user.id || user.username;
    const actor = user.role === 'owner'
      ? `${actorId} (owner)`
      : `${actorId} (self-delete)`;
    const result = await deleteProfileComplete(username, actorId, actor);

    if (result.success) {
      return {
        status: 200,
        data: {
          success: true,
          message: `Profile '${username}' deleted successfully`,
          details: {
            username: result.username,
            sessionsDeleted: result.sessionsDeleted,
            userDeleted: result.userDeleted,
            profileDeleted: result.profileDeleted,
          },
        },
        ...(isSelfDelete
          ? {
              cookies: [{
                action: 'delete' as const,
                name: 'mh_session',
                options: { path: '/' },
              }],
            }
          : {}),
      };
    } else {
      return {
        status: 400,
        error: result.error || 'Profile deletion failed',
      };
    }
  } catch (error) {
    console.error('[profiles/delete] Error:', error);
    return { status: 500, error: (error as Error).message || 'Failed to delete profile' };
  }
}

/**
 * POST /api/profiles/create - Create a new user profile (owner-only)
 * Body: { username, password, displayName?, email?, role? }
 */
export async function handleCreateProfile(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { user, body } = req;

  try {
    if (!user.isAuthenticated) {
      return { status: 401, error: 'Authentication required' };
    }

    if (user.role !== 'owner') {
      return { status: 403, error: 'Owner permission required to create profiles' };
    }

    const { username, password, displayName, email, role = 'standard' } = body || {};

    // Validate username
    if (!username || typeof username !== 'string') {
      return { status: 400, error: 'Username is required' };
    }

    if (username.length < 3 || username.length > 50) {
      return { status: 400, error: 'Username must be 3-50 characters' };
    }

    if (!/^[a-zA-Z0-9_-]+$/.test(username)) {
      return { status: 400, error: 'Username can only contain letters, numbers, underscore, and hyphen' };
    }

    if (isReservedUsername(username)) {
      return { status: 400, error: `Username '${username}' is reserved` };
    }

    // Validate password
    if (!password || typeof password !== 'string') {
      return { status: 400, error: 'Password is required' };
    }

    if (password.length < 6) {
      return { status: 400, error: 'Password must be at least 6 characters' };
    }

    // Validate role
    if (role !== 'owner' && role !== 'standard' && role !== 'guest') {
      return { status: 400, error: 'Role must be either "owner", "standard", or "guest"' };
    }

    if (role === 'owner' && hasOwner()) {
      return { status: 400, error: 'Owner account already exists' };
    }

    // Validate email (if provided)
    if (email && typeof email === 'string' && email.length > 0) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email)) {
        return { status: 400, error: 'Invalid email format' };
      }
    }

    // Check if username already exists
    const existingUser = getUserByUsername(username);
    if (existingUser) {
      return { status: 400, error: `Username '${username}' already exists` };
    }

    const actorId = user.userId || user.id || user.username;
    const actor = `${actorId} (owner)`;

    let newUserId: string | null = null;
    try {
      // Create user record with hashed password
      const metadata: { displayName?: string; email?: string } = {};
      if (displayName) metadata.displayName = displayName;
      if (email) metadata.email = email;

      const newUser = createUser(username, password, role, metadata);
      newUserId = newUser.id;

      // Initialize profile directory structure
      await initializeProfile(username);

      // Generate and save recovery codes for password reset
      const recoveryCodes = generateRecoveryCodes();
      saveRecoveryCodes(username, recoveryCodes);

      // Audit successful creation
      audit({
        level: 'info',
        category: 'security',
        event: 'profile_created_via_ui',
        details: {
          username,
          userId: newUser.id,
          role,
          hasDisplayName: !!displayName,
          hasEmail: !!email,
          createdBy: actorId,
        },
        actor,
      });

      return {
        status: 201,
        data: {
          success: true,
          message: `Profile '${username}' created successfully`,
          user: {
            id: newUser.id,
            username: newUser.username,
            role: newUser.role,
            displayName: displayName || username,
          },
          recoveryCodes,
        },
      };
    } catch (createError) {
      const errorMessage = (createError as Error).message;

      // Attempt rollback if user was created
      if (newUserId) {
        try {
          deleteUser(newUserId, { allowOwnerRollback: true });
        } catch (rollbackError) {
          console.error('[profiles/create] Failed to rollback user:', rollbackError);
        }

        // Remove any partially initialized profile directory
        try {
          const profileRoot = path.join(ROOT, 'profiles', username);
          await fs.remove(profileRoot);
        } catch (cleanupError) {
          console.error('[profiles/create] Failed to clean profile directory:', cleanupError);
        }
      }

      audit({
        level: 'error',
        category: 'security',
        event: 'profile_creation_failed',
        details: {
          username,
          role,
          error: errorMessage,
          createdBy: actorId,
        },
        actor,
      });

      return { status: 500, error: `Failed to create profile: ${errorMessage}` };
    }
  } catch (error) {
    console.error('[profiles/create] Error:', error);
    return { status: 500, error: (error as Error).message || 'Failed to create profile' };
  }
}
