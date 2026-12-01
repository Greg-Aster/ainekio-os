/**
 * Auth Check Node
 *
 * Checks user authentication status and permissions
 */

import { defineNode, type NodeDefinition } from '../types.js';
import { getUserContext, withUserContext } from '../../context.js';
import { getSecurityPolicy, type UserRole } from '../../security-policy.js';
import { getUser, getUserByUsername } from '../../users.js';

const UNAUTHENTICATED_IDENTIFIERS = new Set(['anonymous', 'unauthenticated']);

function isAuthenticatedIdentifier(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && !UNAUTHENTICATED_IDENTIFIERS.has(trimmed.toLowerCase());
}

function isUserRole(value: unknown): value is UserRole {
  return value === 'owner' || value === 'standard' || value === 'guest';
}

function resolveAuthenticatedUser(context: Record<string, any> | undefined): {
  userId: string;
  username: string;
  role: UserRole;
  fromAls: boolean;
} | null {
  const alsContext = getUserContext();
  if (alsContext) {
    if (
      !isAuthenticatedIdentifier(alsContext.userId)
      || !isAuthenticatedIdentifier(alsContext.username)
      || !isUserRole(alsContext.role)
    ) {
      return null;
    }
    return {
      userId: alsContext.userId,
      username: alsContext.username,
      role: alsContext.role,
      fromAls: true,
    };
  }

  const rawUserId = typeof context?.userId === 'string' ? context.userId.trim() : '';
  const rawUsername = typeof context?.username === 'string' ? context.username.trim() : '';
  if (
    (rawUserId && !isAuthenticatedIdentifier(rawUserId))
    || (rawUsername && !isAuthenticatedIdentifier(rawUsername))
    || (!rawUserId && !rawUsername)
  ) {
    return null;
  }

  const byId = rawUserId ? getUser(rawUserId) : null;
  const byUsername = rawUsername ? getUserByUsername(rawUsername) : null;
  const verified = rawUserId && rawUsername
    ? (byId && byUsername && byId.id === byUsername.id ? byId : null)
    : (byId ?? byUsername);

  if (!verified || !isUserRole(verified.role)) {
    return null;
  }

  if (context?.role !== undefined && context.role !== verified.role) {
    return null;
  }

  return {
    userId: verified.id,
    username: verified.username,
    role: verified.role,
    fromAls: false,
  };
}

export const AuthCheckNode: NodeDefinition = defineNode({
  id: 'auth_check',
  name: 'Authentication Check',
  category: 'router',
  inputs: [
    { name: 'user', type: 'user', optional: true, description: 'User context' },
  ],
  outputs: [
    { name: 'isAuthenticated', type: 'boolean', description: 'Whether user is authenticated' },
    { name: 'role', type: 'string', description: 'User role (owner/standard/guest/anonymous)' },
    { name: 'userId', type: 'string', description: 'User ID' },
    { name: 'canWriteMemory', type: 'boolean', description: 'Can write to memory' },
    { name: 'canExecuteSkills', type: 'boolean', description: 'Can execute skills' },
  ],
  description: 'Checks user authentication status',

  execute: async (_inputs, context) => {
    const resolved = resolveAuthenticatedUser(context);
    if (!resolved) {
      return {
        authenticated: false,
        isAuthenticated: false,
        userId: 'anonymous',
        role: 'anonymous',
        canWriteMemory: false,
        canExecuteSkills: false,
      };
    }

    const userCtx = {
      userId: resolved.userId,
      username: resolved.username,
      role: resolved.role,
    };
    const policy = resolved.fromAls || resolved.role === 'guest'
      ? getSecurityPolicy(userCtx)
      : await withUserContext(userCtx, () => getSecurityPolicy(userCtx));

    return {
      authenticated: true,
      isAuthenticated: true,
      userId: resolved.userId,
      role: policy.role,
      canWriteMemory: Boolean(policy.canWriteMemory),
      canExecuteSkills: Boolean(policy.canUseOperator),
    };
  },
});
