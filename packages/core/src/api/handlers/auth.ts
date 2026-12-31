/**
 * Auth Handlers
 *
 * Unified handlers for authentication.
 * Works for both web (via Astro adapter) and mobile (via nodejs-mobile).
 */

import { randomUUID } from 'node:crypto';
import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';
import { getUser, getUserByUsername, authenticateUser, listUsers, createUser, hasOwner, isReservedUsername, updateUserMetadata, getProfileStorageConfig, deleteUser, updatePassword, verifyUserPassword, updateUsername } from '../../auth/users.js';
import type { ProfileStorageConfig } from '../../auth/users.js';
import { createSession, deleteSession, deleteUserSessions, selectAuthenticatedSession, clearAuthenticatedUser } from '../../auth/sessions.js';
import { isWorkCoordinatorOwner } from '../../queue/work-coordinator-ownership.js';
import { initializeProfile } from '../../profiles/profile.js';
import { unlockProfile, lockProfile, getEncryptionStatus } from '../../security/encryption-manager.js';
import { audit } from '../../system/audit.js';
import { createLogger } from '../../system/logger.js';
import { getSession } from '../../auth/sessions.js';
import { generateRecoveryCodes, saveRecoveryCodes, verifyRecoveryCode } from '../../security/recovery-codes.js';
import { getProfilePaths } from '../../storage/paths.js';
import { importProfileSyncBundle, saveProfileSyncConfig, validateProfileSyncBundle, validateProfileSyncConfig } from '../../profiles/profile-sync.js';

const profileSyncLogger = createLogger('profile-sync');
// RFC 6265bis persistent cookie ceiling (400 days) so browser cookies survive restarts until explicit logout.
const PERSISTENT_SESSION_COOKIE_MAX_AGE = 60 * 60 * 24 * 400;

/**
 * POST /api/auth/login - Authenticate user
 *
 * This is the unified login handler for both web and mobile.
 * Returns session info that the client should store.
 */
export async function handleLogin(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { body } = req;

  const { username, password } = (body || {}) as {
    username?: unknown;
    password?: unknown;
  };

  if (typeof username !== 'string' || !username || typeof password !== 'string' || !password) {
    return {
      status: 400,
      error: 'Username and password are required',
    };
  }

  // Authenticate against users database
  const user = authenticateUser(username, password);

  if (!user) {
    return {
      status: 401,
      error: 'Invalid username or password',
    };
  }

  // Auto-unlock encrypted storage if using login password
  let encryptionUnlocked = false;
  let encryptionError: string | undefined;
  let encryptionType: string | undefined;

  try {
    const storageConfig = getProfileStorageConfig(user.username);
    const encType = storageConfig?.encryption?.type;
    const useLoginPassword = storageConfig?.encryption?.useLoginPassword;
    encryptionType = encType;

    // Auto-unlock for LUKS or AES-256 when using login password
    if ((encType === 'luks' || encType === 'aes256') && useLoginPassword) {
      const unlockResult = await unlockProfile(user.id, password);
      encryptionUnlocked = unlockResult.success;
      if (!unlockResult.success) {
        encryptionError = unlockResult.error || 'Encrypted profile unlock failed without an error message';
        console.warn('[auth-handler] Failed to auto-unlock encrypted storage:', unlockResult.error);
      } else {
        // A successful LUKS command is not enough: the profile root must be
        // the configured mapper mount and be writable before authentication
        // is allowed to continue.
        if (encType === 'luks') {
          getProfilePaths(user.username);
        }

        audit({
          level: 'info',
          category: 'security',
          event: 'encryption_auto_unlocked',
          details: {
            userId: user.id,
            username: user.username,
            encryptionType: encType,
          },
          actor: user.id,
        });
      }
    }
  } catch (unlockError) {
    console.error('[auth-handler] Error during auto-unlock:', unlockError);
    encryptionError = (unlockError as Error).message;
  }

  if (encryptionError) {
    audit({
      level: 'warn',
      category: 'security',
      event: 'encryption_auto_unlock_failed',
      details: {
        userId: user.id,
        username: user.username,
        encryptionType,
        error: encryptionError,
      },
      actor: user.id,
    });

    return {
      status: 423,
      data: {
        success: false,
        error: `Encrypted profile could not be unlocked: ${encryptionError}`,
        encryptionLocked: true,
        encryptionType,
        username: user.username,
      },
    };
  }

  // Do not create an authenticated session until encrypted profile readiness
  // has succeeded. This prevents a valid login from bypassing a failed unlock.
  const session = createSession(user.id, user.role);
  if (isWorkCoordinatorOwner()) {
    const readiness = await getEncryptionStatus(user.id);
    selectAuthenticatedSession(readiness.unlocked ? session.id : null);
  }

  console.log(`[auth-handler] User ${username} logged in, session: ${session.id.slice(0, 8)}...`);

  // Audit the login
  audit({
    level: 'info',
    category: 'security',
    event: 'user_logged_in',
    details: {
      userId: user.id,
      username: user.username,
      role: user.role,
      sessionIdPrefix: session.id.slice(0, 8),
      encryptionUnlocked,
      encryptionError,
    },
    actor: user.id,
  });

  // Return session with cookie - SAME FOR WEB AND MOBILE
  return {
    status: 200,
    data: {
      success: true,
      sessionId: session.id,
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        metadata: user.metadata,
      },
      encryptionUnlocked,
      encryptionError,
    },
    // Set session cookie - adapters (web/mobile HTTP) will apply this
    cookies: [{
      action: 'set' as const,
      name: 'mh_session',
      value: session.id,
      options: {
        httpOnly: true,
        sameSite: 'lax' as const,
        path: '/',
        maxAge: PERSISTENT_SESSION_COOKIE_MAX_AGE,
      },
    }],
  };
}

/**
 * POST /api/auth/logout - Destroy session
 */
export async function handleLogout(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { body, metadata } = req;

  // Get session ID from body (mobile), params, or metadata (from cookie via adapter)
  const sessionId = (body as any)?.sessionId || req.params?.sessionId || metadata?.sessionToken;

  let userId: string | undefined;
  let username: string | undefined;

  if (sessionId) {
    // Get session info before deleting
    const session = getSession(sessionId);
    // Revoke authentication before asynchronous profile locking or recovery can continue.
    const deleted = deleteSession(sessionId);
    if (session) {
      userId = session.userId;
      const user = getUser(userId);
      username = user?.username;

      // Auto-lock encrypted storage if using login password
      if (username) {
        try {
          const storageConfig = getProfileStorageConfig(username);
          const encType = storageConfig?.encryption?.type;
          const useLoginPassword = storageConfig?.encryption?.useLoginPassword;

          if ((encType === 'luks' || encType === 'aes256') && useLoginPassword) {
            const lockResult = await lockProfile(userId);
            if (lockResult.success) {
              audit({
                level: 'info',
                category: 'security',
                event: 'encryption_auto_locked',
                details: { userId, username, encryptionType: encType },
                actor: userId,
              });
            } else {
              console.warn('[auth-handler] Failed to auto-lock encrypted storage:', lockResult.error);
            }
          }
        } catch (lockError) {
          console.error('[auth-handler] Error during auto-lock:', lockError);
        }
      }
    }

    // Record the completed logout.
    if (deleted) {
      console.log(`[auth-handler] Session destroyed: ${sessionId.slice(0, 8)}...`);
      audit({
        level: 'info',
        category: 'security',
        event: 'user_logged_out',
        details: { sessionIdPrefix: sessionId.slice(0, 8), userId, username },
        actor: userId || 'user',
      });
    }
  }

  // Return with cookie deletion instruction
  return {
    status: 200,
    data: { success: true, message: 'Logged out' },
    cookies: [{
      action: 'delete' as const,
      name: 'mh_session',
      options: { path: '/' },
    }],
  };
}

/**
 * GET /api/auth/users - List available users (for login screen)
 *
 * Returns list of usernames only (no passwords or sensitive data).
 * Useful for mobile login screen to show available accounts.
 */
export async function handleListUsers(_req: UnifiedRequest): Promise<UnifiedResponse> {
  const users = listUsers();

  return successResponse({
    success: true,
    users: users.map(u => ({
      id: u.id,
      username: u.username,
      role: u.role,
      displayName: u.metadata?.displayName,
    })),
  });
}

/**
 * GET /api/auth/me - Get current user
 *
 * Returns current authenticated user info.
 * If not authenticated, returns 401 (handled by HTTP adapter).
 *
 * IMPORTANT: Also checks if encrypted storage is accessible.
 * If user has encrypted storage (LUKS/VeraCrypt/AES) that isn't unlocked,
 * returns 401 with encryptionLocked: true to prompt for password.
 */
export async function handleGetMe(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { user } = req;

  // User is always authenticated at this point (HTTP adapter handles auth)
  // But check just in case
  if (!user.isAuthenticated) {
    return {
      status: 401,
      error: 'Authentication required',
    };
  }

  // Get full user details
  const fullUser = getUser(user.userId);

  if (!fullUser) {
    return {
      status: 404,
      error: 'User not found',
    };
  }

  // Check if user has encrypted storage that needs unlocking
  // This prevents the app from loading with inaccessible profile data
  // NOTE: For unencrypted accounts, getEncryptionStatus returns { type: 'none', unlocked: true }
  // so this check only applies to users with LUKS/VeraCrypt/AES encryption configured
  const encryptionStatus = await getEncryptionStatus(user.userId);

  // Unencrypted accounts report unlocked. Invalid storage must not activate recovery either.
  if (!encryptionStatus.unlocked) {
    clearAuthenticatedUser(user.userId);
    console.log(`[auth-handler] User ${fullUser.username} has locked ${encryptionStatus.type} encryption - requiring unlock`);

    return {
      status: 401,
      error: 'Encrypted storage is locked - please login again to unlock',
      data: {
        encryptionLocked: true,
        encryptionType: encryptionStatus.type,
        username: fullUser.username,
      },
    };
  }

  const sessionId = req.sessionId || req.metadata?.sessionToken;
  if (isWorkCoordinatorOwner() && typeof sessionId === 'string') selectAuthenticatedSession(sessionId);

  return successResponse({
    success: true,
    user: {
      id: fullUser.id,
      username: fullUser.username,
      role: fullUser.role,
      metadata: fullUser.metadata,
      lastLogin: fullUser.lastLogin,
    },
    role: fullUser.role,
    encryptionStatus: {
      type: encryptionStatus.type,
      unlocked: encryptionStatus.unlocked,
    },
  });
}

/**
 * POST /api/auth/register - Create new user account
 *
 * IDENTICAL for web and mobile - same code path.
 * Includes rollback on failure, recovery codes, and audit logging.
 */
export async function handleRegister(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { body } = req;

  const { username, password, displayName, email } = (body || {}) as {
    username?: unknown;
    password?: unknown;
    displayName?: string;
    email?: string;
  };

  if (typeof username !== 'string' || !username || typeof password !== 'string' || !password) {
    return {
      status: 400,
      error: 'Username and password are required',
    };
  }

  // Validate username format
  if (!/^[a-zA-Z0-9_-]+$/.test(username)) {
    return {
      status: 400,
      error: 'Username can only contain letters, numbers, underscore, and hyphen',
    };
  }

  if (username.length < 3 || username.length > 50) {
    return {
      status: 400,
      error: 'Username must be 3-50 characters',
    };
  }

  if (isReservedUsername(username)) {
    return {
      status: 400,
      error: `Username '${username}' is reserved`,
    };
  }

  if (password.length < 6) {
    return {
      status: 400,
      error: 'Password must be at least 6 characters',
    };
  }

  // Check if user already exists (lookup by username, not UUID)
  const existing = getUserByUsername(username);
  if (existing) {
    return {
      status: 409,
      error: 'Username already exists',
    };
  }

  // First user is owner, rest are standard
  const role = hasOwner() ? 'standard' : 'owner';

  // Create user account
  const user = createUser(username, password, role, {
    displayName: displayName || username,
    email: email || undefined,
  });

  // Initialize profile directory - rollback user if this fails
  try {
    await initializeProfile(username);
  } catch (profileError) {
    console.error('[auth-handler] Profile init failed, rolling back user:', profileError);
    try {
      deleteUser(user.id, { allowOwnerRollback: true });
      audit({
        level: 'error',
        category: 'security',
        event: 'registration_rollback',
        details: {
          userId: user.id,
          username: user.username,
          reason: 'profile_initialization_failed',
          error: (profileError as Error).message,
        },
        actor: 'system',
      });
    } catch (rollbackError) {
      console.error('[auth-handler] Rollback failed:', rollbackError);
      audit({
        level: 'error',
        category: 'system',
        event: 'registration_rollback_failed',
        details: {
          userId: user.id,
          username: user.username,
          profileError: (profileError as Error).message,
          rollbackError: (rollbackError as Error).message,
        },
        actor: 'system',
      });
    }
    return {
      status: 500,
      error: `Failed to initialize profile: ${(profileError as Error).message}`,
    };
  }

  // Generate recovery codes for password reset
  const recoveryCodes = generateRecoveryCodes();
  saveRecoveryCodes(username, recoveryCodes);

  // Create session
  const session = createSession(user.id, user.role);
  if (isWorkCoordinatorOwner()) selectAuthenticatedSession(session.id);

  console.log(`[auth-handler] User ${username} registered, session: ${session.id.slice(0, 8)}...`);

  // Audit registration
  audit({
    level: 'info',
    category: 'security',
    event: 'user_registered',
    details: {
      userId: user.id,
      username: user.username,
      role: user.role,
      sessionIdPrefix: session.id.slice(0, 8),
    },
    actor: user.id,
  });

  return {
    status: 201,
    data: {
      success: true,
      sessionId: session.id,
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
        metadata: user.metadata,
      },
      recoveryCodes, // Include recovery codes for user to save
      message: role === 'owner'
        ? 'Account created successfully! You are now the system owner.'
        : 'Account created successfully!',
    },
    cookies: [{
      action: 'set' as const,
      name: 'mh_session',
      value: session.id,
      options: {
        httpOnly: true,
        sameSite: 'lax' as const,
        path: '/',
        maxAge: PERSISTENT_SESSION_COOKIE_MAX_AGE,
      },
    }],
  };
}

/**
 * POST /api/auth/sync-user - Create local user from server sync
 *
 * Fetches and validates the remote profile through Node before creating a local
 * account. The browser only contacts its local server, including over a tunnel.
 * Authenticated memory sync remains finite Work Coordinator work.
 *
 * Accepts optional profileStorage config to specify custom profile location.
 */
export async function handleCreateSyncUser(req: UnifiedRequest): Promise<UnifiedResponse> {
  const requestId = randomUUID();
  const startedAt = Date.now();
  let stage = 'validation';
  let source: string | undefined;
  const report = (event: string, level: 'info' | 'error', extra: Record<string, unknown> = {}) => {
    // Only operational fields: never request bodies, credentials, remote response
    // bodies, full source URLs (which may contain secrets), or profile contents.
    const details = { requestId, stage, source, elapsedMs: Date.now() - startedAt, ...extra };
    profileSyncLogger[level](event, details);
    audit({ level, category: 'data', event, details, actor: 'system' });
  };
  const fail = (status: number, code: string, error: string): UnifiedResponse => {
    report('profile_sync_bootstrap_failed', 'error', { status, code });
    return { status, error };
  };
  report('profile_sync_bootstrap_started', 'info');
  const { body } = req;

  const { username, password, serverUrl, profileStorage } = (body || {}) as {
    username?: string;
    password?: string;
    serverUrl?: string;
    profileStorage?: ProfileStorageConfig;
  };

  if (typeof username !== 'string' || !username.trim() || typeof password !== 'string' || !password) {
    return fail(400, 'MISSING_CREDENTIALS', 'Username and password are required');
  }

  let config;
  try {
    config = validateProfileSyncConfig({ serverUrl, username, password });
    source = new URL(config.serverUrl).origin;
  } catch (error) {
    return fail(400, 'INVALID_CONFIG', (error as Error).message);
  }

  let exceptionStatus = 500;
  try {
    stage = 'local-identity';
    // Verify the local identity before contacting a remote server or writing data.
    let user = getUserByUsername(username);
    if (user) {
      if (!verifyUserPassword(username, password)) {
        return fail(409, 'LOCAL_CREDENTIAL_MISMATCH', 'User exists with different credentials');
      }
    }

    let bundle;
    let remoteUser: { username: string; role: 'owner' | 'standard' | 'guest'; metadata?: { displayName?: string } };
    exceptionStatus = 502;
    stage = 'remote-login';
    const login = await fetch(`${config.serverUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: config.username, password }),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    if (!login.ok) return fail(502, `HTTP_${login.status}`, `Remote login failed (${login.status}). Check the source URL and credentials.`);
    const authentication = await login.json();
    if (!authentication.success || authentication.user?.username !== config.username ||
        !['owner', 'standard', 'guest'].includes(authentication.user?.role)) {
      return fail(502, 'REMOTE_IDENTITY_MISMATCH', 'Remote login did not return the requested profile identity');
    }
    remoteUser = authentication.user;

    stage = 'remote-download';
    const download = await fetch(`${config.serverUrl}/api/profile-sync/export-priority`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: config.username, password }),
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    if (!download.ok) return fail(502, `HTTP_${download.status}`, `Remote profile download failed (${download.status})`);
    stage = 'bundle-validation';
    bundle = validateProfileSyncBundle(await download.json(), { expectedSourceUsername: config.username });
    if (bundle.files.length === 0) return fail(502, 'EMPTY_BUNDLE', 'Remote profile contains no files to import');

    exceptionStatus = 500;
    stage = 'local-setup';
    if (!user) {
      // Local ownership is never granted by a remote role claim.
      user = createUser(username, password, hasOwner() ? 'standard' : remoteUser.role, {
        displayName: remoteUser.metadata?.displayName || username,
      });
    }
    // Custom profile storage remains resolved by the canonical storage owners.
    if (profileStorage) {
      updateUserMetadata(user.id, { profileStorage });
    }

    const storage = getProfileStorageConfig(username);
    if (storage?.encryption?.type && storage.encryption.type !== 'none') {
      if (storage.encryption.useLoginPassword) {
        const unlock = await unlockProfile(user.id, password);
        if (!unlock.success) return fail(423, 'UNLOCK_FAILED', unlock.error || 'Local encrypted profile could not be unlocked');
      } else if (!(await getEncryptionStatus(user.id)).unlocked) {
        return fail(423, 'PROFILE_LOCKED', 'Unlock the local encrypted profile before importing');
      }
    }
    await initializeProfile(username);
    stage = 'profile-import';
    const imported = await importProfileSyncBundle(username, bundle, { expectedSourceUsername: config.username });
    if (!imported.success || imported.imported === 0) {
      return fail(500, 'IMPORT_INCOMPLETE', `Profile import incomplete: ${imported.errors.join('; ') || 'No files imported'}`);
    }
    stage = 'save-config';
    await saveProfileSyncConfig(username, config);

    // Create session
    stage = 'session';
    const session = createSession(user.id, user.role);
    // Setup verified storage before session creation; select it through the same
    // session owner as login so the subsequent memory job can be admitted.
    if (isWorkCoordinatorOwner()) selectAuthenticatedSession(session.id);

    report('profile_sync_bootstrap_completed', 'info', { status: 200, importedFiles: imported.imported });

    // Return response WITH cookie set (important for browser-based mobile apps)
    return {
      status: 200,
      data: {
        success: true,
        sessionId: session.id,
        user: {
          id: user.id,
          username: user.username,
          role: user.role,
        },
      },
      cookies: [{
        action: 'set' as const,
        name: 'mh_session',
        value: session.id,
        options: {
          httpOnly: true,
          sameSite: 'lax' as const,
          path: '/',
          maxAge: PERSISTENT_SESSION_COOKIE_MAX_AGE,
        },
      }],
    };
  } catch (error) {
    // Error messages and stacks can embed source URLs or remote payloads. Keep
    // terminal/audit diagnostics to the operation and a machine error code.
    const cause = error instanceof Error && error.cause ? error.cause : error;
    const rawCode = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined;
    const code = typeof rawCode === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(rawCode)
      ? rawCode
      : error instanceof Error && error.name === 'TimeoutError' ? 'TIMEOUT' : 'OPERATION_FAILED';
    const context = exceptionStatus === 502 ? 'Cannot download remote profile' : 'Local profile setup incomplete';
    return fail(exceptionStatus, code, `${context}: ${error instanceof Error ? error.message : 'Unknown error'}`);
  }
}

/**
 * POST /api/auth/guest - Create guest session via auth gate
 *
 * Creates a temporary guest session for read-only access.
 * Guests must go through the auth gate (no password required).
 * Guest sessions last 1 hour.
 *
 * NO ANONYMOUS ACCESS - this creates a proper "guest" role session.
 * IDENTICAL for web and mobile.
 */
export async function handleGuest(_req: UnifiedRequest): Promise<UnifiedResponse> {
  // Get or create the guest user
  let guestUser = getUserByUsername('guest');

  if (!guestUser) {
    // Create guest user with no password (can't login with credentials)
    // Guest role has read-only access
    guestUser = createUser('guest', '', 'guest', {
      displayName: 'Guest',
    });
    console.log('[auth-handler] Created system guest user');
  }

  // Create guest session (1 hour expiry via session system)
  const session = createSession(guestUser.id, 'guest');
  if (isWorkCoordinatorOwner()) selectAuthenticatedSession(session.id);

  audit({
    level: 'info',
    category: 'security',
    event: 'guest_session_created',
    actor: guestUser.id,
    details: { sessionIdPrefix: session.id.slice(0, 8) },
  });

  return {
    status: 200,
    data: {
      success: true,
      session: {
        id: session.id,
        role: 'guest',
        expiresAt: session.expiresAt,
      },
      user: {
        id: guestUser.id,
        username: guestUser.username,
        role: 'guest',
      },
    },
    cookies: [{
      action: 'set' as const,
      name: 'mh_session',
      value: session.id,
      options: {
        httpOnly: true,
        sameSite: 'lax' as const,
        path: '/',
        maxAge: 60 * 60, // 1 hour (matches GUEST_SESSION_DURATION)
      },
    }],
  };
}

/**
 * POST /api/auth/change-password - Change user password
 *
 * Requires authentication and current password verification.
 * IDENTICAL for web and mobile.
 */
export async function handleChangePassword(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { user, body } = req;

  if (!user.isAuthenticated) {
    return {
      status: 401,
      error: 'Authentication required',
    };
  }

  if (user.role === 'guest') {
    return {
      status: 403,
      error: 'Guest accounts cannot change passwords',
    };
  }

  const { currentPassword, newPassword } = (body || {}) as {
    currentPassword?: string;
    newPassword?: string;
  };

  if (!currentPassword || !newPassword) {
    return {
      status: 400,
      error: 'Current password and new password are required',
    };
  }

  if (newPassword.length < 6) {
    return {
      status: 400,
      error: 'New password must be at least 6 characters',
    };
  }

  // Get user details
  const fullUser = getUser(user.userId);
  if (!fullUser) {
    return {
      status: 404,
      error: 'User not found',
    };
  }

  // Verify current password
  const verified = verifyUserPassword(fullUser.username, currentPassword);
  if (!verified) {
    audit({
      level: 'warn',
      category: 'security',
      event: 'password_change_failed',
      actor: user.userId,
      details: {
        userId: user.userId,
        username: fullUser.username,
        reason: 'incorrect_current_password',
      },
    });
    return {
      status: 401,
      error: 'Current password is incorrect',
      headers: { 'X-Auth-Failure-Reason': 'invalid-password' },
      data: {
        code: 'INVALID_PASSWORD',
        sessionExpired: false,
      },
    };
  }

  // Update password
  updatePassword(user.userId, newPassword);

  audit({
    level: 'info',
    category: 'security',
    event: 'password_changed',
    actor: user.userId,
    details: {
      userId: user.userId,
      username: fullUser.username,
    },
  });

  console.log(`[auth-handler] Password changed for user ${fullUser.username}`);

  return successResponse({
    success: true,
    message: 'Password changed successfully',
  });
}

/**
 * POST /api/auth/reset-password - Reset password using recovery code
 *
 * Allows password reset without current password using a recovery code.
 * IDENTICAL for web and mobile.
 */
export async function handleResetPassword(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { body } = req;

  const { username, recoveryCode, newPassword } = (body || {}) as {
    username?: unknown;
    recoveryCode?: unknown;
    newPassword?: unknown;
  };

  if (
    typeof username !== 'string' || !username
    || typeof recoveryCode !== 'string' || !recoveryCode
    || typeof newPassword !== 'string' || !newPassword
  ) {
    return {
      status: 400,
      error: 'Username, recovery code, and new password are required',
    };
  }

  if (newPassword.length < 6) {
    return {
      status: 400,
      error: 'New password must be at least 6 characters',
    };
  }

  // Get user by username
  const targetUser = getUserByUsername(username);
  if (!targetUser || targetUser.role === 'guest') {
    // Don't reveal whether username exists or is ineligible for recovery
    audit({
      level: 'warn',
      category: 'security',
      event: 'password_reset_failed',
      actor: 'anonymous',
      details: {
        username,
        reason: targetUser ? 'guest_account_not_resettable' : 'user_not_found',
      },
    });
    return {
      status: 400,
      error: 'Invalid username or recovery code',
    };
  }

  // Verify recovery code
  const codeValid = verifyRecoveryCode(username, recoveryCode);
  if (!codeValid) {
    audit({
      level: 'warn',
      category: 'security',
      event: 'password_reset_failed',
      actor: 'anonymous',
      details: {
        userId: targetUser.id,
        username,
        reason: 'invalid_recovery_code',
      },
    });
    return {
      status: 400,
      error: 'Invalid username or recovery code',
    };
  }

  // Update password and revoke all previously issued sessions
  updatePassword(targetUser.id, newPassword);
  deleteUserSessions(targetUser.id);

  // Generate new recovery codes (old ones are now invalid)
  const newRecoveryCodes = generateRecoveryCodes();
  saveRecoveryCodes(username, newRecoveryCodes);

  audit({
    level: 'info',
    category: 'security',
    event: 'password_reset',
    actor: targetUser.id,
    details: {
      userId: targetUser.id,
      username,
      method: 'recovery_code',
    },
  });

  console.log(`[auth-handler] Password reset for user ${username} via recovery code`);

  return successResponse({
    success: true,
    message: 'Password reset successfully',
    recoveryCodes: newRecoveryCodes, // New recovery codes for user to save
  });
}

/**
 * POST /api/auth/change-username - Change username
 *
 * Requires authentication and password verification.
 * IDENTICAL for web and mobile.
 */
export async function handleChangeUsername(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { user, body } = req;

  if (!user.isAuthenticated) {
    return {
      status: 401,
      error: 'Authentication required',
    };
  }

  if (user.role === 'guest') {
    return {
      status: 403,
      error: 'Guest accounts cannot change usernames',
    };
  }

  const { newUsername, password } = (body || {}) as {
    newUsername?: string;
    password?: string;
  };

  if (!newUsername || !password) {
    return {
      status: 400,
      error: 'New username and password are required',
    };
  }

  // Validate username format
  if (!/^[a-zA-Z0-9_-]+$/.test(newUsername)) {
    return {
      status: 400,
      error: 'Username can only contain letters, numbers, underscore, and hyphen',
    };
  }

  if (newUsername.length < 3 || newUsername.length > 50) {
    return {
      status: 400,
      error: 'Username must be 3-50 characters',
    };
  }

  // Get user details
  const fullUser = getUser(user.userId);
  if (!fullUser) {
    return {
      status: 404,
      error: 'User not found',
    };
  }

  // Verify password
  const verified = verifyUserPassword(fullUser.username, password);
  if (!verified) {
    audit({
      level: 'warn',
      category: 'security',
      event: 'username_change_failed',
      actor: user.userId,
      details: {
        userId: user.userId,
        oldUsername: fullUser.username,
        newUsername,
        reason: 'incorrect_password',
      },
    });
    return {
      status: 401,
      error: 'Password is incorrect',
      headers: { 'X-Auth-Failure-Reason': 'invalid-password' },
      data: {
        code: 'INVALID_PASSWORD',
        sessionExpired: false,
      },
    };
  }

  // Check if new username is taken
  const existing = getUserByUsername(newUsername);
  if (existing && existing.id !== user.userId) {
    return {
      status: 409,
      error: 'Username already exists',
    };
  }

  const oldUsername = fullUser.username;

  // Update username
  updateUsername(user.userId, newUsername);

  audit({
    level: 'info',
    category: 'security',
    event: 'username_changed',
    actor: user.userId,
    details: {
      userId: user.userId,
      oldUsername,
      newUsername,
    },
  });

  console.log(`[auth-handler] Username changed from ${oldUsername} to ${newUsername}`);

  return successResponse({
    success: true,
    message: 'Username changed successfully',
    username: newUsername,
  });
}

/**
 * PUT /api/auth/update-profile - Update user profile metadata
 *
 * Requires authentication.
 * IDENTICAL for web and mobile.
 */
export async function handleUpdateProfile(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { user, body } = req;

  if (!user.isAuthenticated) {
    return {
      status: 401,
      error: 'Authentication required',
    };
  }

  if (user.role === 'guest') {
    return {
      status: 403,
      error: 'Guest accounts cannot update profile metadata',
    };
  }

  const { displayName, email } = (body || {}) as {
    displayName?: string;
    email?: string;
  };

  // Get user details
  const fullUser = getUser(user.userId);
  if (!fullUser) {
    return {
      status: 404,
      error: 'User not found',
    };
  }

  // Build metadata update
  const updates: Record<string, any> = {};
  if (displayName !== undefined) {
    updates.displayName = displayName;
  }
  if (email !== undefined) {
    updates.email = email;
  }

  if (Object.keys(updates).length === 0) {
    return {
      status: 400,
      error: 'No fields to update',
    };
  }

  // Update metadata
  updateUserMetadata(user.userId, updates);

  audit({
    level: 'info',
    category: 'data_change',
    event: 'profile_updated',
    actor: user.userId,
    details: {
      userId: user.userId,
      username: fullUser.username,
      updatedFields: Object.keys(updates),
    },
  });

  console.log(`[auth-handler] Profile updated for user ${fullUser.username}`);

  // Get updated user
  const updatedUser = getUser(user.userId);

  return successResponse({
    success: true,
    message: 'Profile updated successfully',
    user: {
      id: updatedUser!.id,
      username: updatedUser!.username,
      role: updatedUser!.role,
      metadata: updatedUser!.metadata,
    },
  });
}
