/**
 * Node Schemas API Handlers
 *
 * GET node schemas for the cognitive graph system.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 *
 * Schemas are extracted from the executable node registry so node files remain
 * the single source of truth for defaults, editable properties, slots, and
 * aliases.
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { errorResponse, notFoundResponse, successResponse, unauthorizedResponse } from '../types.js';

import {
  getNodeSchema as getSchemaById,
  getAllSchemas,
} from '../../nodes/index.js';

/**
 * GET /api/node-schemas - Get node schemas
 * Query params:
 *   - id: string (optional) - Get single schema by ID
 *   - category: string (optional) - Get schemas by category
 */
export async function handleGetNodeSchemas(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (
    !req?.user?.isAuthenticated
    || (req.user.role as string) === 'anonymous'
    || typeof req.user.username !== 'string'
    || !req.user.username.trim()
    || req.user.username.trim() === 'anonymous'
  ) {
    return unauthorizedResponse('Authentication required');
  }

  try {
    const { id, category } = req.query || {};

    if (id) {
      // Get single schema by ID
      const schema = getSchemaById(id);
      if (!schema) {
        return notFoundResponse(`Node schema not found: ${id}`);
      }
      return successResponse(schema);
    }

    if (category) {
      // Get schemas by category - filter from full list
      const nodeSchemas = getAllSchemas();
      const schemas = nodeSchemas.filter(s => s.category === category);
      return successResponse(schemas);
    }

    return successResponse(getAllSchemas());
  } catch (error) {
    console.error('[node-schemas API] Error:', error);
    return errorResponse('Failed to load node schemas', 500);
  }
}
