/**
 * Shared runtime execution helpers for graph nodes (username resolution and
 * cooperative cancellation).
 *
 * Kept separate from `nodes/types.ts` so browser-safe schema helpers never pull
 * in server-only user, buffer, or AsyncLocalStorage dependencies.
 */

import { getUserContext } from '../storage/context.js';
import { resolveBufferUsername } from '../buffers/conversation-buffer.js';
import { getUser } from '../auth/users.js';
import type { NodeExecutionContext } from './types.js';

/**
 * Resolve the target profile username from an execution context, falling back to
 * AsyncLocalStorage user context (excluding `'anonymous'`) or `context.userId`.
 */
export function resolveTargetUsername(context: Record<string, any>): string {
  const fromContext = typeof context.username === 'string' ? context.username.trim() : '';
  if (fromContext) return fromContext;
  const fromAls = getUserContext()?.username?.trim() || '';
  if (fromAls && fromAls !== 'anonymous') return fromAls;
  const userId = typeof context.userId === 'string' ? context.userId.trim() : '';
  if (userId) {
    const resolved = getUser(userId)?.username?.trim() || '';
    if (resolved) return resolved;
  }
  return '';
}

/**
 * Resolve the canonical buffer owner username for buffer-writing output nodes.
 */
export function resolveNodeBufferUsername(context: Record<string, any>): string {
  const fromContext = typeof context.username === 'string' ? context.username.trim() : '';
  if (fromContext) {
    if (fromContext === 'anonymous') return 'anonymous';
    return resolveBufferUsername(fromContext);
  }
  const fromAls = getUserContext()?.username?.trim() || '';
  if (fromAls && fromAls !== 'anonymous') {
    return resolveBufferUsername(fromAls);
  }
  const userId = typeof context.userId === 'string' ? context.userId.trim() : '';
  if (userId) {
    const resolved = getUser(userId)?.username?.trim() || '';
    if (resolved) return resolved;
  }
  return '';
}

/**
 * Throw `signal.reason` (when an `Error`) or a standard `AbortError` `DOMException`
 * when `signal` has been aborted.
 */
export function throwIfSignalAborted(signal: AbortSignal | undefined, message: string): void {
  if (!signal?.aborted) return;
  if (signal.reason instanceof Error) throw signal.reason;
  throw new DOMException(message, 'AbortError');
}

/**
 * Cooperative cancellation check for graph node executors reading
 * `context.abortSignal ?? context.signal`.
 */
export function throwIfNodeAborted(context: NodeExecutionContext, message: string): void {
  const signal = (context.abortSignal ?? context.signal) as AbortSignal | undefined;
  throwIfSignalAborted(signal, message);
}
