/**
 * Pure leaf registry for domain-provided queue runtime hooks
 * (dependency inversion).
 *
 * IMPORTANT: Keep this module strictly type-only (`import type` only, zero
 * runtime imports) so domain modules (`environment-interface/store.ts`,
 * `subconscious-governor/foreground-mind.ts`,
 * `coordinator/register-domain-handlers.ts`) can register hooks during module
 * initialization without ESM circular-init or TDZ issues, and without creating
 * engine -> domain layer inversions.
 */

export interface EnvironmentBridgeStateSummary {
  sessions: ReadonlyArray<{ sessionId?: string | null }>;
}

export interface EnvironmentActionResultFeedback {
  id: string;
  timestamp: string;
  type: 'accepted' | 'rejected' | 'completed' | 'cancelled' | 'expired' | 'failed' | 'status' | 'outcome_unknown';
  message: string;
  actionId?: string;
  data?: Record<string, unknown>;
}

export interface EnvironmentBridgeHooks {
  reconcileDepthDemands: (executionId?: string) => void;
  summarizeBridgeState: () => EnvironmentBridgeStateSummary;
  recordActionResult: (feedback: EnvironmentActionResultFeedback) => unknown;
}

export interface ParkedObjectiveRecord {
  objectiveId: string;
  executionId: string;
  objective: string;
  parkedAt: string;
  reason: string;
  sessionId?: string | null;
  robotId?: string | null;
}

export interface ForegroundMindHooks {
  recordParkedObjective: (username: string, parked: ParkedObjectiveRecord | null) => unknown;
}

const DEFAULT_ENVIRONMENT_BRIDGE_HOOKS: EnvironmentBridgeHooks = {
  reconcileDepthDemands: () => {},
  summarizeBridgeState: () => ({ sessions: [] }),
  recordActionResult: () => {
    throw new Error('Environment bridge action-result hook is not registered');
  },
};

const DEFAULT_FOREGROUND_MIND_HOOKS: ForegroundMindHooks = {
  recordParkedObjective: () => {},
};

let environmentBridgeHooks: EnvironmentBridgeHooks = DEFAULT_ENVIRONMENT_BRIDGE_HOOKS;
let foregroundMindHooks: ForegroundMindHooks = DEFAULT_FOREGROUND_MIND_HOOKS;

export function registerEnvironmentBridgeHooks(hooks: EnvironmentBridgeHooks): void {
  environmentBridgeHooks = hooks;
}

export function getEnvironmentBridgeHooks(): EnvironmentBridgeHooks {
  return environmentBridgeHooks;
}

export function registerForegroundMindHooks(hooks: ForegroundMindHooks): void {
  foregroundMindHooks = hooks;
}

export function getForegroundMindHooks(): ForegroundMindHooks {
  return foregroundMindHooks;
}
