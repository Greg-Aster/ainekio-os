/**
 * Storage Status API Handlers
 *
 * Get current storage configuration and status.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';
import { storageClient } from '../../storage/storage-client.js';

/**
 * GET /api/storage-status - Get storage paths and status
 */
export async function handleGetStorageStatus(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { user } = req;

  if (!user.isAuthenticated) {
    return {
      status: 401,
      error: 'Authentication required',
    };
  }

  if (user.role === 'guest') {
    return {
      status: 403,
      error: 'Guest accounts cannot inspect storage status',
    };
  }

  try {
    // Get storage status
    const status = storageClient.getStatus(user.username);

    const resolveEntry = (
      category: 'memory' | 'config' | 'voice' | 'training' | 'output',
      subcategory?: string
    ) => {
      const result = storageClient.resolvePath({
        username: user.username,
        category,
        ...(subcategory ? { subcategory } : {}),
      });
      return {
        path: result.path,
        available: Boolean(status.available && result.success && !result.usingFallback),
      };
    };

    // Resolve key paths for display using explicit username and real availability
    const paths: Record<string, { path?: string; available: boolean }> = {
      episodic: resolveEntry('memory', 'episodic'),
      procedural: resolveEntry('memory', 'procedural'),
      persona: resolveEntry('config', 'persona'),
      etc: resolveEntry('config', 'etc'),
      voice: resolveEntry('voice', 'training-data'),
      training: resolveEntry('training'),
      output: resolveEntry('output'),
    };

    return successResponse({
      authenticated: true,
      username: user.username,
      status,
      paths,
    });
  } catch (error) {
    console.error('[storage-status] GET error:', error);
    return {
      status: 500,
      error: 'Failed to get storage status',
      data: { details: (error as Error).message },
    };
  }
}
