/**
 * Onboarding State Management
 *
 * Tracks user progress through the onboarding wizard for new accounts.
 * Provides resumable onboarding with step-by-step data collection.
 */

import { getUser, updateUserMetadata } from './users.js';
import { audit } from '../system/audit.js';
import type { OnboardingState } from '../types/onboarding.js';
import { DEFAULT_ONBOARDING_STATE } from '../types/onboarding.js';

// Re-export for backward compatibility
export type { OnboardingState } from '../types/onboarding.js';
export { DEFAULT_ONBOARDING_STATE } from '../types/onboarding.js';

function cloneDefaultOnboardingState(): OnboardingState {
  return structuredClone(DEFAULT_ONBOARDING_STATE);
}

/**
 * Get onboarding state for a user.
 * Returns null only when the user does not exist; DB/IO errors propagate.
 */
export function getOnboardingState(userId: string): OnboardingState | null {
  const user = getUser(userId);
  if (!user) {
    return null;
  }

  // Return a fresh clone from metadata, or deep-cloned default state if not present
  return user.metadata?.onboardingState
    ? structuredClone(user.metadata.onboardingState)
    : cloneDefaultOnboardingState();
}

/**
 * Update onboarding state for a user.
 * Returns false only when the user does not exist; DB/IO errors propagate after auditing.
 */
export function updateOnboardingState(
  userId: string,
  updates: Partial<OnboardingState>,
  actor: string = 'system'
): boolean {
  try {
    const user = getUser(userId);
    if (!user) {
      return false;
    }

    // Merge updates with existing state
    const currentState = user.metadata?.onboardingState
      ? structuredClone(user.metadata.onboardingState)
      : cloneDefaultOnboardingState();
    const newState: OnboardingState = {
      ...currentState,
      ...updates,
      stepsCompleted: { ...currentState.stepsCompleted, ...updates.stepsCompleted },
      dataCollected: { ...currentState.dataCollected, ...updates.dataCollected },
    };

    if ('completedAt' in updates && updates.completedAt === undefined) {
      delete newState.completedAt;
    }
    if ('skipReason' in updates && updates.skipReason === undefined) {
      delete newState.skipReason;
    }

    // Persist onboarding state in user metadata
    updateUserMetadata(userId, {
      onboardingState: newState,
    });

    audit({
      level: 'info',
      category: 'action',
      event: 'onboarding_state_updated',
      details: {
        userId,
        currentStep: newState.currentStep,
        stepsCompleted: newState.stepsCompleted,
        dataCollected: newState.dataCollected,
      },
      actor,
    });

    return true;
  } catch (error) {
    console.error('[onboarding] Failed to update onboarding state:', error);
    audit({
      level: 'error',
      category: 'action',
      event: 'onboarding_state_update_failed',
      details: { userId, error: (error as Error).message },
      actor,
    });
    throw error;
  }
}

/**
 * Mark onboarding as fully completed
 */
export function completeOnboarding(userId: string, actor: string = 'system'): boolean {
  const updates: Partial<OnboardingState> = {
    completed: true,
    completedAt: new Date().toISOString(),
  };

  const success = updateOnboardingState(userId, updates, actor);

  if (success) {
    audit({
      level: 'info',
      category: 'action',
      event: 'onboarding_completed',
      details: { userId },
      actor,
    });
  }

  return success;
}

/**
 * Skip onboarding wizard
 */
export function skipOnboarding(
  userId: string,
  reason?: string,
  actor: string = 'system'
): boolean {
  const updates: Partial<OnboardingState> = {
    skipped: true,
    skipReason: reason,
    completedAt: new Date().toISOString(),
  };

  const success = updateOnboardingState(userId, updates, actor);

  if (success) {
    audit({
      level: 'info',
      category: 'action',
      event: 'onboarding_skipped',
      details: { userId, reason },
      actor,
    });
  }

  return success;
}

/**
 * Increment data collected counter
 */
export function incrementDataCounter(
  userId: string,
  counter: keyof OnboardingState['dataCollected'],
  amount: number = 1,
  actor: string = 'system'
): boolean {
  const state = getOnboardingState(userId);
  if (!state) {
    return false;
  }

  const currentCount = state.dataCollected?.[counter] ?? 0;
  const updates: Partial<OnboardingState> = {
    dataCollected: {
      ...state.dataCollected,
      [counter]: currentCount + amount,
    },
  };

  return updateOnboardingState(userId, updates, actor);
}

/**
 * Check if user needs onboarding
 */
export function needsOnboarding(userId: string): boolean {
  const state = getOnboardingState(userId);
  if (!state) {
    return true; // New user, needs onboarding
  }
  return !state.completed && !state.skipped;
}

/**
 * Reset onboarding state (for testing or re-onboarding)
 */
export function resetOnboarding(userId: string, actor: string = 'system'): boolean {
  const success = updateOnboardingState(
    userId,
    {
      ...cloneDefaultOnboardingState(),
      startedAt: new Date().toISOString(),
      completedAt: undefined,
      skipReason: undefined,
    },
    actor
  );

  if (success) {
    audit({
      level: 'info',
      category: 'action',
      event: 'onboarding_reset',
      details: { userId },
      actor,
    });
  }

  return success;
}
