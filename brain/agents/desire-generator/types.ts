/**
 * Desire Generator — Shared Types, Constants, and Validation Helpers
 */

import {
  audit,
  type Desire,
  type DesireSource,
  type DesireReinforcementDecision,
} from '@metahuman/core';

export const LOG_PREFIX = '[desire-agent]';
export const GRAPH_FILE = 'desire-generator.json';
export const MAX_USER_REQUESTS = 20;
export const USERNAME_RE = /^[a-zA-Z0-9_-]{1,50}$/;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function assertValidGeneratorUsername(username: string, label = 'username'): string {
  const trimmed = username.trim();
  if (!USERNAME_RE.test(trimmed)) {
    throw new Error(`Invalid ${label} format: ${username}`);
  }
  return trimmed;
}

export function assertMatchesTriggerLock(
  username: string | undefined,
  environment: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const lockedUsername = environment.MH_TRIGGER_USERNAME?.trim() || undefined;
  if (lockedUsername) assertValidGeneratorUsername(lockedUsername, 'MH_TRIGGER_USERNAME');
  if (username && lockedUsername && username !== lockedUsername) {
    throw new Error('--username cannot override the Work Coordinator user');
  }
  return lockedUsername;
}

export interface EpisodicDocument extends Record<string, unknown> {
  __file: string;
}

export interface DesireGeneratorOptions {
  username?: string;
  taskBrief?: string;
  signal?: AbortSignal;
}

export interface DesireGeneratorResult {
  success: boolean;
  usersProcessed: number;
  totalGenerated: number;
  errors: string[];
  stats: Record<string, number>;
}

export interface AgencyModelCallReport {
  operation: 'generate' | 'reinforce';
  cognitiveMode: string | null;
  role: string;
  provider: string;
  model: string;
  modelId: string;
  latencyMs?: number;
  tokens?: { prompt: number; completion: number; total: number };
}

export interface AgencyStrengthChange {
  desireId: string;
  title: string;
  previousStrength: number;
  newStrength: number;
  change: number;
  reason: string;
  evidence?: DesireReinforcementDecision['evidence'];
}

export interface AgencyActivation {
  desireId: string;
  title: string;
  strength: number;
  effectiveStrength: number;
  threshold: number;
}

export interface AgencyCreatedDesire {
  desireId: string;
  title: string;
  source: DesireSource;
  sourceId?: string;
  strength: number;
  status: Desire['status'];
  reason: string;
}

export interface NurtureResult {
  reinforced: AgencyStrengthChange[];
  decayed: AgencyStrengthChange[];
  archived: AgencyStrengthChange[];
}

export interface AgencyReviewReport {
  reviewedAt: string;
  freshEvidenceCount: number;
  evidenceBySource: Record<string, number>;
  modelCalls: AgencyModelCallReport[];
  assessments?: DesireReinforcementDecision[];
  reinforced: AgencyStrengthChange[];
  decayed: AgencyStrengthChange[];
  archived: AgencyStrengthChange[];
  activated: AgencyActivation[];
  created: AgencyCreatedDesire[];
  candidatesRejectedAsDuplicates: number;
  candidatesBlockedByCapacity: number;
  generationSkippedReason: string | null;
}

export function auditCycleOutcome(result: DesireGeneratorResult, username?: string): void {
  const success = result.success;
  audit({
    category: 'agent',
    level: success ? 'info' : 'error',
    event: success ? 'desire_agent_completed' : 'desire_agent_failed',
    message: success
      ? 'Desire Agent completed its review and admitted required lifecycle stages'
      : 'Desire Agent failed before completing its lifecycle review',
    actor: 'desire-agent',
    details: {
      username,
      totalGenerated: result.totalGenerated,
      usersProcessed: result.usersProcessed,
      errors: result.errors,
    },
  });
}

function readTaskBriefFromEnv(environment: NodeJS.ProcessEnv): string | undefined {
  const raw = environment.MH_TASK_PAYLOAD?.trim();
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!isRecord(parsed)) return undefined;
    if (isRecord(parsed.graphContext) && typeof parsed.graphContext.taskBrief === 'string' && parsed.graphContext.taskBrief.trim()) {
      return parsed.graphContext.taskBrief.trim();
    }
    if (isRecord(parsed.plannerDecision)) {
      return JSON.stringify(parsed.plannerDecision);
    }
  } catch {
    // Ignore malformed non-task environment payloads
  }
  return undefined;
}

export function parseDesireGeneratorArgs(
  args: string[],
  environment: NodeJS.ProcessEnv = process.env,
): DesireGeneratorOptions {
  const taskBrief = readTaskBriefFromEnv(environment);
  let parsedUsername: string | undefined;

  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index];
    if (flag !== '--username') {
      throw new Error('Desire Generator accepts only --username <profile>');
    }
    const value = args[index + 1]?.trim();
    if (!value || value.startsWith('--')) {
      throw new Error('Desire Generator accepts only --username <profile>');
    }
    if (parsedUsername) {
      throw new Error('Desire Generator received duplicate --username');
    }
    parsedUsername = assertValidGeneratorUsername(value);
  }

  const lockedUsername = assertMatchesTriggerLock(parsedUsername, environment);
  const username = parsedUsername ?? lockedUsername;

  return {
    ...(username ? { username } : {}),
    ...(taskBrief ? { taskBrief } : {}),
  };
}
