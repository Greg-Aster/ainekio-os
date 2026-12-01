/**
 * Persona Core Manage API Handlers
 *
 * GET/POST complete core.json for persona editing.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import path from 'node:path';
import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';
import { audit } from '../../audit.js';
import { loadPersonaCore, savePersonaCore, type PersonaCore } from '../../identity.js';
import { reconcilePersonaLearningProvenance } from '../../persona-learning.js';

const DEFAULT_PERSONA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  version: "0.2.0",
  lastUpdated: new Date().toISOString(),
  identity: {
    name: "MetaHuman",
    role: "Digital Assistant",
    purpose: "",
    humanName: "",
    email: "",
    icon: "",
    aliases: []
  },
  personality: {
    communicationStyle: {
      tone: [],
      humor: "",
      formality: "",
      verbosity: "",
      vocabularyLevel: "",
      preferredPronouns: ""
    },
    cadence: {
      modes: [],
      energyPeaks: [],
      loopSignals: []
    },
    traits: {
      openness: 0.5,
      conscientiousness: 0.5,
      extraversion: 0.5,
      agreeableness: 0.5,
      neuroticism: 0.5,
      notes: ""
    },
    archetypes: [],
    aesthetic: [],
    narrativeStyle: "",
    interests: []
  },
  values: {
    core: [],
    boundaries: []
  },
  decisionHeuristics: [],
  writingStyle: {
    structure: "",
    motifs: [],
    defaultMantra: ""
  },
  goals: {
    shortTerm: [],
    midTerm: [],
    longTerm: []
  },
  context: {
    domains: [],
    projects: [],
    currentFocus: []
  },
  notes: "",
  background: ""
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
 * GET /api/persona-core-manage - Get complete persona core.json
 */
export async function handleGetPersonaCoreManage(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const { user } = req;

    // Anonymous users see default structure
    if (!user.isAuthenticated) {
      return successResponse({
        success: true,
        persona: { ...DEFAULT_PERSONA, lastUpdated: new Date().toISOString() }
      });
    }

    const personaData = loadPersonaCore(user.username);

    return successResponse({
      success: true,
      persona: personaData
    });
  } catch (error) {
    if (isProfileLockedError(error)) {
      return { status: 423, error: (error as Error).message };
    }
    console.error('[persona-core-manage] GET error:', error);
    return { status: 500, error: 'Failed to load persona configuration' };
  }
}

/**
 * POST /api/persona-core-manage - Update complete persona core.json
 */
export async function handleUpdatePersonaCoreManage(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const { user, body } = req;

    if (!user.isAuthenticated) {
      return { status: 401, error: 'Authentication required' };
    }

    if (user.role === 'guest') {
      return { status: 403, error: 'Guest accounts cannot modify persona configuration' };
    }

    if (!isPlainObject(body)) {
      return { status: 400, error: 'Invalid persona data' };
    }

    const { persona } = body;

    if (!isPlainObject(persona)) {
      return { status: 400, error: 'Invalid persona data: persona must be an object' };
    }

    if (!isPlainObject(persona.identity)) {
      return { status: 400, error: 'Invalid persona data: identity must be an object' };
    }

    if (typeof persona.identity.name !== 'string' || !persona.identity.name.trim()) {
      return { status: 400, error: 'Invalid persona data: identity.name must be a non-empty string' };
    }

    const icon = persona.identity.icon;
    if (icon !== undefined && icon !== null && icon !== '') {
      if (typeof icon !== 'string') {
        return { status: 400, error: 'Invalid persona icon path' };
      }
      const trimmedIcon = icon.trim();
      if (
        trimmedIcon.includes('\0')
        || path.isAbsolute(trimmedIcon)
        || trimmedIcon.startsWith('/')
        || trimmedIcon.startsWith('\\')
        || trimmedIcon.split(/[\\/]/).some((segment) => segment === '..')
      ) {
        return { status: 400, error: 'Invalid persona icon path: must be relative within persona/' };
      }
    }

    const existingData = loadPersonaCore(user.username);
    const updatedAt = new Date();
    const schema = (typeof persona.$schema === 'string' && persona.$schema)
      || (typeof existingData.$schema === 'string' && existingData.$schema)
      || 'https://json-schema.org/draft/2020-12/schema';

    const updatedPersona = reconcilePersonaLearningProvenance(existingData, {
      ...persona,
      identity: {
        ...persona.identity,
        name: persona.identity.name.trim(),
      },
      $schema: schema,
      version: (typeof persona.version === 'string' && persona.version) || existingData.version || '0.2.0',
      lastUpdated: updatedAt.toISOString(),
    } as unknown as PersonaCore);

    savePersonaCore(updatedPersona, updatedAt, user.username);

    // Audit the change
    audit({
      level: 'info',
      category: 'data_change',
      event: 'persona_core_updated',
      details: {
        identityName: updatedPersona.identity?.name,
        hasGoals: !!(updatedPersona.goals),
        hasValues: !!(updatedPersona.values),
        username: user.username,
      },
      actor: user.username,
    });

    return successResponse({
      success: true,
      message: 'Persona configuration saved successfully'
    });
  } catch (error) {
    if (isProfileLockedError(error)) {
      return { status: 423, error: (error as Error).message };
    }
    console.error('[persona-core-manage] POST error:', error);
    return { status: 500, error: 'Failed to save persona configuration' };
  }
}
