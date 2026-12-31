/**
 * Path Utilities
 *
 * Re-exports path building functions and provides utility functions
 * for timestamps and IDs.
 *
 * Path Resolution:
 * - systemPaths: For system-level paths (logs, agents, etc.)
 * - getProfilePaths(username): For user-specific paths
 * - storageClient: For category-based path resolution
 */

// Import users.ts FIRST to ensure profile storage config is registered
// before getProfilePaths is used (dependency injection pattern)
import '../auth/users.js';

// Re-export core path building functions
export { findRepoRoot, ROOT, getProfilePaths, systemPaths } from './path-builder.js';

const LOG_PREFIX = '[paths]';

/**
 * Get today's date in YYYY-MM-DD format
 */
export function today(): string {
  return new Date().toISOString().slice(0, 10);
}

/**
 * Get current timestamp in ISO format
 */
export function timestamp(): string {
  return new Date().toISOString();
}

let lastIdMs = 0;
let lastIdSeq = 0;

/**
 * Generate a unique ID with a prefix and millisecond timestamp
 * @param prefix - The prefix for the ID (e.g., 'event', 'task')
 * @returns A unique ID like 'event-20251201123456789' (with sequence suffix if generated in the same ms)
 */
export function generateId(prefix: string): string {
  if (!prefix || typeof prefix !== 'string') {
    throw new Error('generateId: prefix must be a non-empty string');
  }
  
  // Sanitize prefix to prevent injection (alphanumeric, underscore, hyphen only)
  if (!/^[a-zA-Z0-9_-]+$/.test(prefix)) {
    throw new Error('generateId: prefix must contain only alphanumeric characters, underscores, and hyphens');
  }
  
  const nowMs = Date.now();
  if (nowMs === lastIdMs) {
    lastIdSeq += 1;
  } else {
    lastIdMs = nowMs;
    lastIdSeq = 0;
  }

  const dateStr = new Date(nowMs).toISOString()
    .replace(/[-:T.Z]/g, '')
    .slice(0, 17);
  return lastIdSeq === 0
    ? `${prefix}-${dateStr}`
    : `${prefix}-${dateStr}-${lastIdSeq}`;
}
