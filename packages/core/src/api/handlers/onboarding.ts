/**
 * Onboarding API Handlers
 *
 * Unified handlers for onboarding state management.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse, badRequestResponse } from '../types.js';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { storageClient } from '../../storage-client.js';
import {
  getOnboardingState,
  updateOnboardingState,
  skipOnboarding,
  completeOnboarding,
  type OnboardingState,
} from '../../onboarding.js';

const MAX_INBOX_FILENAME_LENGTH = 200;
const CONTROL_CHAR_REGEX = /[\x00-\x1f\x7f]/;

const ALLOWED_UPDATE_KEYS = new Set([
  'completed',
  'currentStep',
  'stepsCompleted',
  'dataCollected',
  'startedAt',
  'completedAt',
  'skipped',
  'skipReason',
]);

const ALLOWED_STEPS_KEYS = new Set([
  'welcome',
  'identity',
  'personality',
  'context',
  'goals',
  'review',
]);

const ALLOWED_DATA_COLLECTED_KEYS = new Set([
  'identityQuestions',
  'personalityQuestions',
  'filesIngested',
  'tasksCreated',
  'memoriesCreated',
]);

function requireOnboardingUser(req: UnifiedRequest): UnifiedResponse | null {
  if (!req.user.isAuthenticated) {
    return { status: 401, error: 'Authentication required' };
  }
  if (req.user.role === 'guest') {
    return { status: 403, error: 'Guest users cannot access onboarding' };
  }
  return null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validateOnboardingUpdates(raw: unknown): { ok: true; value: Partial<OnboardingState> } | { ok: false; error: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Invalid request body. Expected { updates: Partial<OnboardingState> }' };
  }

  const sanitized: Partial<OnboardingState> = {};

  for (const [key, value] of Object.entries(raw)) {
    if (!ALLOWED_UPDATE_KEYS.has(key)) {
      return { ok: false, error: `Unknown onboarding state field: ${key}` };
    }

    switch (key) {
      case 'currentStep': {
        if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 5) {
          return { ok: false, error: 'currentStep must be an integer between 1 and 5' };
        }
        sanitized.currentStep = value;
        break;
      }
      case 'completed':
      case 'skipped': {
        if (typeof value !== 'boolean') {
          return { ok: false, error: `${key} must be a boolean` };
        }
        sanitized[key] = value;
        break;
      }
      case 'startedAt':
      case 'completedAt': {
        if (typeof value !== 'string' || !value || Number.isNaN(Date.parse(value))) {
          return { ok: false, error: `${key} must be a valid ISO timestamp` };
        }
        sanitized[key] = value;
        break;
      }
      case 'skipReason': {
        if (typeof value !== 'string' || value.length > 500) {
          return { ok: false, error: 'skipReason must be a string up to 500 characters' };
        }
        sanitized.skipReason = value;
        break;
      }
      case 'stepsCompleted': {
        if (!isPlainObject(value)) {
          return { ok: false, error: 'stepsCompleted must be an object' };
        }
        const steps: Partial<OnboardingState['stepsCompleted']> = {};
        for (const [stepKey, stepVal] of Object.entries(value)) {
          if (!ALLOWED_STEPS_KEYS.has(stepKey)) {
            return { ok: false, error: `Unknown stepsCompleted field: ${stepKey}` };
          }
          if (typeof stepVal !== 'boolean') {
            return { ok: false, error: `stepsCompleted.${stepKey} must be a boolean` };
          }
          steps[stepKey as keyof OnboardingState['stepsCompleted']] = stepVal;
        }
        sanitized.stepsCompleted = steps as OnboardingState['stepsCompleted'];
        break;
      }
      case 'dataCollected': {
        if (!isPlainObject(value)) {
          return { ok: false, error: 'dataCollected must be an object' };
        }
        const data: Partial<OnboardingState['dataCollected']> = {};
        for (const [counterKey, counterVal] of Object.entries(value)) {
          if (!ALLOWED_DATA_COLLECTED_KEYS.has(counterKey)) {
            return { ok: false, error: `Unknown dataCollected field: ${counterKey}` };
          }
          if (typeof counterVal !== 'number' || !Number.isFinite(counterVal) || !Number.isInteger(counterVal) || counterVal < 0) {
            return { ok: false, error: `dataCollected.${counterKey} must be a non-negative integer` };
          }
          data[counterKey as keyof OnboardingState['dataCollected']] = counterVal;
        }
        sanitized.dataCollected = data as OnboardingState['dataCollected'];
        break;
      }
    }
  }

  return { ok: true, value: sanitized };
}

/** POST /api/ingest — store an uploaded document in the existing profile inbox. */
export async function handleUploadInboxFile(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireOnboardingUser(req);
  if (authError) return authError;

  const file = req.body?.file as { name?: unknown; buffer?: unknown } | undefined;
  if (!file || typeof file.name !== 'string' || !file.name || !Buffer.isBuffer(file.buffer)) {
    return badRequestResponse('File is required');
  }
  if (file.name.includes('\0') || CONTROL_CHAR_REGEX.test(file.name)) {
    return badRequestResponse('Filename contains invalid control characters');
  }
  if (file.name.length > MAX_INBOX_FILENAME_LENGTH) {
    return badRequestResponse(`Filename must not exceed ${MAX_INBOX_FILENAME_LENGTH} characters`);
  }

  const safeBase = path.basename(file.name);
  if (!safeBase || safeBase === '.' || safeBase === '..' || safeBase.length > MAX_INBOX_FILENAME_LENGTH) {
    return badRequestResponse('Invalid filename');
  }

  const savedAs = `${randomUUID()}-${safeBase}`;
  const result = await storageClient.write({
    username: req.user.username,
    category: 'memory',
    subcategory: 'inbox',
    relativePath: savedAs,
    data: file.buffer,
  });
  if (!result.success) return { status: 500, error: result.error };
  return successResponse({
    success: true,
    filename: safeBase,
    savedAs,
    state: 'stored-in-inbox',
  });
}

/**
 * GET /api/onboarding/state - Get current onboarding progress
 */
export async function handleGetOnboardingState(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireOnboardingUser(req);
  if (authError) return authError;

  const { user } = req;

  try {
    const state = getOnboardingState(user.userId);
    if (!state) {
      return { status: 404, error: 'User not found' };
    }

    return successResponse({
      success: true,
      state,
      needsOnboarding: !state.completed && !state.skipped,
    });
  } catch (error) {
    console.error('[onboarding/state] GET error:', error);
    return {
      status: 500,
      error: 'Failed to get onboarding state',
    };
  }
}

/**
 * POST /api/onboarding/state - Update onboarding state
 */
export async function handleUpdateOnboardingState(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireOnboardingUser(req);
  if (authError) return authError;

  const { user, body } = req;
  const { updates } = (isPlainObject(body) ? body : {}) as { updates?: unknown };
  const validation = validateOnboardingUpdates(updates);
  if (!validation.ok) {
    return { status: 400, error: validation.error };
  }

  try {
    const success = updateOnboardingState(user.userId, validation.value, user.username);

    if (!success) {
      return { status: 404, error: 'User not found' };
    }

    const updatedState = getOnboardingState(user.userId);

    return successResponse({
      success: true,
      state: updatedState,
    });
  } catch (error) {
    console.error('[onboarding/state] POST error:', error);
    return {
      status: 500,
      error: 'Failed to update onboarding state',
    };
  }
}

/**
 * POST /api/onboarding/skip - Skip onboarding
 */
export async function handleSkipOnboarding(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireOnboardingUser(req);
  if (authError) return authError;

  const { user, body } = req;
  const { reason } = (isPlainObject(body) ? body : {}) as { reason?: unknown };
  if (reason !== undefined && (typeof reason !== 'string' || reason.length > 500)) {
    return { status: 400, error: 'reason must be a string up to 500 characters' };
  }

  try {
    const success = skipOnboarding(user.userId, reason, user.username);

    if (!success) {
      return { status: 404, error: 'User not found' };
    }

    const finalState = getOnboardingState(user.userId);

    return successResponse({
      success: true,
      message: 'Onboarding skipped',
      state: finalState,
      alternativeMethods: {
        memoryCapture: {
          description: 'Manually capture observations and events',
          locations: [
            'Chat interface (main view)',
            'CLI: ./bin/mh capture "text"',
            'API: POST /api/capture',
          ],
        },
        fileIngestion: {
          description: 'Import documents, journals, and notes',
          locations: [
            'Memory view → Upload tab',
            'CLI: ./bin/mh ingest <file>',
            'Drop files in: memory/inbox/',
          ],
        },
        taskCreation: {
          description: 'Create goals and to-do items',
          locations: [
            'Task Manager component',
            'CLI: ./bin/mh task add "title"',
          ],
        },
        personaEditing: {
          description: 'Manually edit identity and personality',
          locations: [
            'System settings → Persona Editor',
            'Direct JSON: profiles/{username}/persona/core.json',
          ],
        },
        userGuide: {
          description: 'Comprehensive documentation',
          locations: ['/user-guide'],
        },
      },
    });
  } catch (error) {
    console.error('[onboarding/skip] Error:', error);
    return { status: 500, error: 'Failed to skip onboarding' };
  }
}

/**
 * POST /api/onboarding/complete - Mark onboarding as complete
 */
export async function handleCompleteOnboarding(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireOnboardingUser(req);
  if (authError) return authError;

  const { user } = req;

  try {
    const success = completeOnboarding(user.userId, user.username);

    if (!success) {
      return { status: 404, error: 'User not found' };
    }

    const finalState = getOnboardingState(user.userId);

    return successResponse({
      success: true,
      message: 'Onboarding completed successfully',
      state: finalState,
    });
  } catch (error) {
    console.error('[onboarding/complete] Error:', error);
    return { status: 500, error: 'Failed to complete onboarding' };
  }
}
