/**
 * User Context Management
 *
 * Provides thread-safe user context using AsyncLocalStorage for multi-user operations.
 * Context automatically resolves user-specific paths and configuration.
 */

import { AsyncLocalStorage } from 'async_hooks';
import { getProfilePaths, systemPaths } from './path-builder.js';
import { audit } from '../system/audit.js';

const LOG_PREFIX = '[context]';

/**
 * User context for authenticated users
 *
 * ╔═══════════════════════════════════════════════════════════════════════════╗
 * ║  NO ANONYMOUS USERS - ALL ACCESS REQUIRES AUTHENTICATION                  ║
 * ╠═══════════════════════════════════════════════════════════════════════════╣
 * ║  owner    - Full system access, can manage other users                    ║
 * ║  standard - Read/write access to their own profile                        ║
 * ║  guest    - Read-only access (authenticated via auth gate, no password)   ║
 * ╚═══════════════════════════════════════════════════════════════════════════╝
 */
export interface UserContext {
  userId: string;
  username: string;
  role: 'owner' | 'standard' | 'guest';
  profilePaths: ReturnType<typeof getProfilePaths>; // All authenticated users have profile paths
  systemPaths: typeof systemPaths;
  activeProfile?: string; // Selected profile for guest users viewing another profile
}

const contextStorage = new AsyncLocalStorage<UserContext | undefined>();

/**
 * Run function with isolated user context (RECOMMENDED)
 *
 * Automatically manages context lifecycle and prevents leakage to other async operations.
 * This is the recommended way to handle user context as it ensures proper cleanup.
 *
 * @param user - User information (userId, username, role)
 * @param fn - Function to run with user context
 * @param signal - Cancellation signal owned by the caller, when available
 * @returns Promise resolving to function result
 *
 * @example
 * ```typescript
 * await withUserContext(
 *   { userId: 'abc123', username: 'profile-user', role: 'owner' },
 *   async () => {
 *     const memoryPath = storageClient.resolvePath({ category: 'memory' }); // Uses context!
 *     await processMemories(memories);
 *   }
 * );
 * // Context automatically cleaned up - no leakage to next operation
 * ```
 */
export function withUserContext<T>(
  user: { userId: string; username: string; role: string; activeProfile?: string },
  fn: () => T | Promise<T>,
  signal?: AbortSignal
): Promise<T> {

  // Safety check: ensure username is defined (all users must be authenticated)
  if (!user.username) {
    const error = new Error(`Invalid user context: username is undefined for user ${user.userId} with role ${user.role}`);
    console.error(`${LOG_PREFIX} Context creation failed:`, error);
    audit({
      category: 'security',
      level: 'error',
      event: 'context_creation_failed',
      details: { userId: user.userId, role: user.role, reason: 'missing_username' },
      actor: 'context-system'
    });
    throw error;
  }

  // For guests with an active profile, use that profile's paths
  // Otherwise use the user's own username
  const profileUser =
    user.activeProfile && user.role !== 'owner' ? user.activeProfile : user.username;

  const profilePaths = getProfilePaths(profileUser);

  const context: UserContext = {
    userId: user.userId,
    username: user.username,
    role: user.role as 'owner' | 'standard' | 'guest',
    profilePaths,
    systemPaths,
    activeProfile: user.activeProfile,
  };


  return contextStorage.run(context, async () => {
    try {
      const result = await fn();
      return result;
    } catch (error) {
      const cancelled = signal?.aborted && (
        error === signal.reason
        || (error instanceof Error && error.name === 'AbortError' && error.cause === signal.reason)
      );
      const message = error instanceof Error ? error.message : String(error);
      if (cancelled) {
        console.info(`${LOG_PREFIX} Function execution cancelled:`, message);
      } else {
        console.error(`${LOG_PREFIX} Function execution failed within context:`, error);
      }
      audit({
        category: 'system',
        level: cancelled ? 'info' : 'error',
        event: cancelled ? 'context_function_cancelled' : 'context_function_failed',
        details: { 
          userId: user.userId, 
          username: user.username,
          ...(cancelled ? { reason: message } : { error: message })
        },
        actor: user.username
      });
      throw error;
    }
  });
}

/**
 * Get current user context
 *
 * Returns undefined if no context is set (e.g., system operations, unauthenticated requests).
 *
 * @returns Current user context or undefined
 */
export function getUserContext(): UserContext | undefined {
  const context = contextStorage.getStore();

  return context;
}

/**
 * Check if there is an active user context
 *
 * @returns true if user context is set
 */
export function hasUserContext(): boolean {
  const hasContext = contextStorage.getStore() !== undefined;

  return hasContext;
}
