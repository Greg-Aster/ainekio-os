/**
 * Persona Handlers
 *
 * Unified handlers for persona data access.
 * Core persona access for onboarding and profile clients.
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';
import { audit } from '../../audit.js';
import {
  loadPersonaCore,
  savePersonaCore,
  type GoalEntry,
  type GoalTier,
} from '../../identity.js';
import { reconcilePersonaLearningProvenance } from '../../persona-learning.js';

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const PROTECTED_GOAL_FIELDS = [
  'sourceDesireId',
  'approvedAt',
  'sourceType',
  'proposedAt',
  'proposedReason',
] as const;
const ALLOWED_GOAL_KEYS = new Set<string>([
  'id',
  'goal',
  'status',
  'description',
  ...PROTECTED_GOAL_FIELDS,
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isProfileLockedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /profile is locked|please unlock/i.test(message);
}

class PersonaValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PersonaValidationError';
  }
}

/**
 * GET /api/persona-core - Get core persona data
 */
export async function handleGetPersonaCore(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req.user.isAuthenticated) {
    return { status: 401, error: 'Authentication required' };
  }

  try {
    const core = loadPersonaCore(req.user.username);
    return successResponse({ success: true, persona: core });
  } catch (error) {
    if (isProfileLockedError(error)) {
      return { status: 423, error: (error as Error).message };
    }
    console.error('[persona-core] Error loading core:', error);
    return { status: 500, error: 'Failed to load persona core' };
  }
}

/**
 * Helper to sanitize array inputs
 */
function sanitizeArray(input: unknown, separator = ','): string[] {
  if (Array.isArray(input)) {
    return input.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof input === 'string') {
    return input.split(separator).map((item) => item.trim()).filter(Boolean);
  }
  return [];
}

function validateGoalEntries(
  tier: GoalTier,
  rawEntries: unknown,
  previousEntries: GoalEntry[],
  defaultStatus: string,
): GoalEntry[] {
  if (!Array.isArray(rawEntries)) {
    throw new PersonaValidationError(`goals.${tier} must be an array`);
  }

  return rawEntries.map((entry, index): GoalEntry => {
    if (typeof entry === 'string') {
      const trimmed = entry.trim();
      if (!trimmed) {
        throw new PersonaValidationError(`goals.${tier}[${index}] must be a non-empty string`);
      }
      return { goal: trimmed, status: defaultStatus };
    }

    if (!isPlainObject(entry)) {
      throw new PersonaValidationError(`goals.${tier}[${index}] must be a plain goal object`);
    }

    for (const key of Object.keys(entry)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key) || !ALLOWED_GOAL_KEYS.has(key)) {
        throw new PersonaValidationError(`goals.${tier}[${index}] contains unsupported field "${key}"`);
      }
    }

    if (typeof entry.goal !== 'string' || !entry.goal.trim()) {
      throw new PersonaValidationError(`goals.${tier}[${index}].goal must be a non-empty string`);
    }
    const goalText = entry.goal.trim();

    if (entry.status !== undefined && (typeof entry.status !== 'string' || !entry.status.trim())) {
      throw new PersonaValidationError(`goals.${tier}[${index}].status must be a non-empty string`);
    }
    if (entry.description !== undefined && typeof entry.description !== 'string') {
      throw new PersonaValidationError(`goals.${tier}[${index}].description must be a string`);
    }
    if (entry.id !== undefined && (typeof entry.id !== 'string' || !entry.id.trim())) {
      throw new PersonaValidationError(`goals.${tier}[${index}].id must be a non-empty string`);
    }

    const entryId = typeof entry.id === 'string' ? entry.id.trim() : undefined;
    const matchedPrevious = previousEntries.find((prev) => (
      typeof prev?.goal === 'string'
      && prev.goal.trim() === goalText
      && (entryId === undefined || prev.id === entryId)
    ));

    const normalized: GoalEntry = {
      goal: goalText,
      status: typeof entry.status === 'string' ? entry.status.trim() : defaultStatus,
    };

    if (entryId !== undefined) {
      normalized.id = entryId;
    }
    if (typeof entry.description === 'string' && entry.description.trim()) {
      normalized.description = entry.description.trim();
    }

    for (const field of PROTECTED_GOAL_FIELDS) {
      if (entry[field] !== undefined) {
        if (typeof entry[field] !== 'string' || !matchedPrevious || matchedPrevious[field] !== entry[field]) {
          throw new PersonaValidationError(`goals.${tier}[${index}].${field} cannot be forged`);
        }
        normalized[field] = matchedPrevious[field];
      }
    }

    return normalized;
  });
}

/**
 * POST /api/persona-core - Update core persona data
 */
export async function handleUpdatePersonaCore(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req.user.isAuthenticated) {
    return { status: 401, error: 'Authentication required' };
  }

  if (req.user.role === 'guest') {
    return { status: 403, error: 'Guest accounts cannot modify persona configuration' };
  }

  const { body } = req;
  if (!isPlainObject(body)) {
    return { status: 400, error: 'Request body must be a JSON object' };
  }

  if (body.identity !== undefined && !isPlainObject(body.identity)) {
    return { status: 400, error: 'identity must be a JSON object' };
  }
  if (body.personality !== undefined && !isPlainObject(body.personality)) {
    return { status: 400, error: 'personality must be a JSON object' };
  }
  if (
    isPlainObject(body.personality)
    && body.personality.communicationStyle !== undefined
    && !isPlainObject(body.personality.communicationStyle)
  ) {
    return { status: 400, error: 'personality.communicationStyle must be a JSON object' };
  }
  if (body.values !== undefined && !isPlainObject(body.values)) {
    return { status: 400, error: 'values must be a JSON object' };
  }
  if (body.goals !== undefined && !isPlainObject(body.goals)) {
    return { status: 400, error: 'goals must be a JSON object' };
  }

  try {
    const previous = loadPersonaCore(req.user.username);
    const persona = structuredClone(previous);

    // Update identity section
    if (isPlainObject(body.identity)) {
      const identity = { ...persona.identity } as typeof persona.identity & { avatar?: string };
      const payload = body.identity;
      if (typeof payload.name === 'string') identity.name = payload.name.trim();
      if (typeof payload.role === 'string') identity.role = payload.role.trim();
      if (typeof payload.purpose === 'string') identity.purpose = payload.purpose.trim();
      if (typeof payload.humanName === 'string') identity.humanName = payload.humanName.trim();
      if (typeof payload.email === 'string') identity.email = payload.email.trim();
      if (typeof payload.avatar === 'string') identity.avatar = payload.avatar.trim();
      if (payload.aliases !== undefined) identity.aliases = sanitizeArray(payload.aliases);
      persona.identity = identity;
    }

    // Update personality section
    if (isPlainObject(body.personality)) {
      persona.personality = persona.personality || {};
      if (isPlainObject(body.personality.communicationStyle)) {
        // This endpoint retains partial communication-style edits for existing profiles.
        const current: Partial<NonNullable<typeof persona.personality.communicationStyle>> = { ...persona.personality.communicationStyle };
        const cs = body.personality.communicationStyle;
        if (cs.tone !== undefined) current.tone = sanitizeArray(cs.tone);
        if (typeof cs.humor === 'string') current.humor = cs.humor.trim();
        if (typeof cs.formality === 'string') current.formality = cs.formality.trim();
        if (typeof cs.verbosity === 'string') current.verbosity = cs.verbosity.trim();
        persona.personality.communicationStyle = current as typeof persona.personality.communicationStyle;
      }
      if (body.personality.narrativeStyle !== undefined) {
        persona.personality.narrativeStyle = String(body.personality.narrativeStyle || '').trim();
      }
    }

    // Update values section
    if (isPlainObject(body.values)) {
      persona.values = persona.values || {};
      if (body.values.boundaries !== undefined) {
        persona.values.boundaries = sanitizeArray(body.values.boundaries, '\n');
      }
    }

    // Update goals section
    if (isPlainObject(body.goals)) {
      persona.goals = persona.goals || { shortTerm: [], midTerm: [], longTerm: [] };
      const goalsPayload = body.goals;
      const tiers: Array<[GoalTier, string]> = [
        ['shortTerm', 'active'],
        ['midTerm', 'planning'],
        ['longTerm', 'aspirational'],
      ];

      for (const [tier, defaultStatus] of tiers) {
        if (goalsPayload[tier] !== undefined) {
          const previousTier = Array.isArray(previous.goals?.[tier]) ? previous.goals[tier] : [];
          persona.goals[tier] = validateGoalEntries(tier, goalsPayload[tier], previousTier, defaultStatus);
        }
      }
    }

    const updated = reconcilePersonaLearningProvenance(previous, persona);
    savePersonaCore(updated, new Date(), req.user.username);

    audit({
      level: 'info',
      category: 'data_change',
      event: 'persona_core_updated',
      details: {
        identityName: updated.identity?.name,
        hasGoals: Boolean(updated.goals),
        hasValues: Boolean(updated.values),
        username: req.user.username,
      },
      actor: req.user.username,
    });

    return successResponse({ success: true, persona: updated });
  } catch (error) {
    if (error instanceof PersonaValidationError) {
      return { status: 400, error: error.message };
    }
    if (isProfileLockedError(error)) {
      return { status: 423, error: (error as Error).message };
    }
    console.error('[persona-core] Error updating core:', error);
    return { status: 500, error: 'Failed to update persona core' };
  }
}
