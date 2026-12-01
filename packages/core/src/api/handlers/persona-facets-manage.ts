/**
 * Persona Facets Manage API Handlers
 *
 * GET/POST complete facets.json for facets editing.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';
import {
  loadPersonaFacetConfig,
  PersonaFacetConfigurationError,
  savePersonaFacetConfig,
} from '../../persona-facets.js';

const DEFAULT_FACETS = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  version: "0.2.0",
  lastUpdated: new Date().toISOString(),
  activeFacet: "default",
  description: "Persona facets configuration",
  facets: {
    default: {
      name: "Default",
      description: "Default persona",
      personaFile: "core.json",
      enabled: true,
      color: "violet",
      usageHints: []
    }
  }
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isProfileLockedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /profile is locked|please unlock/i.test(message);
}

/**
 * GET /api/persona-facets-manage - Get complete facets.json
 */
export async function handleGetPersonaFacetsManage(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const { user } = req;

    // Anonymous users see default structure
    if (!user.isAuthenticated) {
      return successResponse({
        success: true,
        facets: { ...DEFAULT_FACETS, lastUpdated: new Date().toISOString() }
      });
    }

    const facetsData = loadPersonaFacetConfig(user.username);

    return successResponse({
      success: true,
      facets: facetsData
    });
  } catch (error) {
    if (isProfileLockedError(error)) {
      return { status: 423, error: (error as Error).message };
    }
    console.error('[persona-facets-manage] GET error:', error);
    return {
      status: error instanceof PersonaFacetConfigurationError ? 409 : 500,
      error: error instanceof PersonaFacetConfigurationError
        ? error.message
        : 'Failed to load facets configuration',
    };
  }
}

/**
 * POST /api/persona-facets-manage - Update complete facets.json
 */
export async function handleUpdatePersonaFacetsManage(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const { user, body } = req;

    if (!user.isAuthenticated) {
      return { status: 401, error: 'Authentication required' };
    }

    if (user.role === 'guest') {
      return { status: 403, error: 'Guest accounts cannot modify persona facets' };
    }

    if (!isPlainObject(body)) {
      return { status: 400, error: 'Invalid facets data' };
    }

    const { facets } = body;

    if (!isPlainObject(facets)) {
      return { status: 400, error: 'Invalid facets data' };
    }

    savePersonaFacetConfig(user.username, facets, user.username);

    return successResponse({
      success: true,
      message: 'Facets configuration saved successfully'
    });
  } catch (error) {
    if (isProfileLockedError(error)) {
      return { status: 423, error: (error as Error).message };
    }
    if (error instanceof PersonaFacetConfigurationError) {
      return { status: 400, error: error.message };
    }
    console.error('[persona-facets-manage] POST error:', error);
    return {
      status: 500,
      error: 'Failed to save facets configuration',
    };
  }
}
