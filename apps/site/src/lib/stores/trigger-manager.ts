import { get, writable } from 'svelte/store';
import { apiFetch, readJsonSafe } from '../client/api-config';
import type { AutonomyMode } from '../client/active-operator-modes';
import { coordinatorSnapshot, coordinatorConnection, coordinatorError, useWorkCoordinator } from './work-coordinator';
import { isOwner } from '../../stores/security-policy';

type TriggerLifecycle = 'scheduled-work' | 'workflow' | 'service';
type TriggerType = 'interval' | 'time-of-day' | 'event' | 'activity' | 'manual';

export interface TriggerView {
  id: string;
  displayName: string;
  description?: string;
  enabled: boolean;
  lifecycle: TriggerLifecycle;
  type: TriggerType;
  handler: string;
  priority: 'low' | 'normal' | 'high';
  resource?: string;
  allowedModes: AutonomyMode[];
  startupPolicy: 'skip' | 'run-once' | 'recover-missed';
  interval?: number;
  schedule?: string;
  inactivityThreshold?: number;
  eventPattern?: string;
  eventCountThreshold?: number;
  eventCountField?: string;
  idleResetSeconds?: number;
  probability?: number;
  jitterMs?: number;
  maxRetries: number;
  nextRun?: string;
  dueInMs?: number;
  lastDueAt?: string;
  lastAdmittedAt?: string;
  lastOutcome?: string;
  lastSuppressionReason?: string;
  runCount: number;
  errorCount: number;
  suppressionCount: number;
  lastTaskId?: string;
  lastTaskState?: string;
  handlerRegistered: boolean;
  sourceResolvable: boolean;
  eligibleInCurrentMode: boolean;
}

export interface TriggerManagerSnapshot {
  lifecycle: 'starting' | 'running' | 'paused' | 'degraded' | 'stopped';
  running: boolean;
  admissionPaused: boolean;
  admissionEnabled: boolean;
  autonomyMode: AutonomyMode;
  serverTime: string;
  timezone: string;
  nextWakeAt?: string;
  lastEvaluationAt?: string;
  clockLagMs?: number;
  config: {
    scope: 'system' | 'profile';
    persistedRevision?: number;
    runtimeRevision?: number;
    loadedAt?: string;
    error?: string;
  };
  globalSettings: {
    pauseAll: boolean;
    timezone: string;
    quietHours?: { enabled: boolean; start: string; end: string };
    [key: string]: unknown;
  };
  triggers: TriggerView[];
  recentAdmissions: Array<{
    triggerId: string;
    taskId: string;
    admittedAt: string;
    state?: string;
    outcome?: string;
  }>;
  healthFindings: string[];
}

export const triggerManagerSnapshot = writable<TriggerManagerSnapshot | null>(null);
export const triggerManagerConnection = coordinatorConnection;
export const triggerManagerError = writable('');

let releaseCoordinator: (() => void) | undefined;
let releaseOwnerSubscription: (() => void) | undefined;
let users = 0;
let attachmentEpoch = 0;
let sseGeneration = 0;

function snapshotRevision(snapshot: TriggerManagerSnapshot | null | undefined): number {
  const revision = snapshot?.config?.runtimeRevision ?? snapshot?.config?.persistedRevision;
  return typeof revision === 'number' && Number.isFinite(revision) ? revision : Number.NaN;
}

function snapshotTimestamp(snapshot: TriggerManagerSnapshot | null | undefined): number {
  const parsed = snapshot?.serverTime ? Date.parse(snapshot.serverTime) : Number.NaN;
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function compareSnapshotOrder(incoming: TriggerManagerSnapshot, current: TriggerManagerSnapshot): number {
  const incomingRev = snapshotRevision(incoming);
  const currentRev = snapshotRevision(current);
  if (Number.isFinite(incomingRev) && Number.isFinite(currentRev) && incomingRev !== currentRev) {
    return incomingRev - currentRev;
  }
  const incomingTime = snapshotTimestamp(incoming);
  const currentTime = snapshotTimestamp(current);
  if (Number.isFinite(incomingTime) && Number.isFinite(currentTime) && incomingTime !== currentTime) {
    return incomingTime - currentTime;
  }
  return 0;
}

function applyStreamSnapshot(snapshot: TriggerManagerSnapshot | undefined): void {
  if (!snapshot) return;
  sseGeneration += 1;
  triggerManagerSnapshot.set(snapshot);
  triggerManagerError.set('');
}

function applyHttpSnapshot(
  snapshot: TriggerManagerSnapshot | undefined,
  requestEpoch: number,
  sseGenAtStart: number,
): void {
  if (!snapshot || requestEpoch !== attachmentEpoch) return;
  const current = get(triggerManagerSnapshot);
  if (current) {
    const order = compareSnapshotOrder(snapshot, current);
    if (sseGeneration !== sseGenAtStart) {
      if (order <= 0) return;
    } else if (order < 0) {
      return;
    }
  }
  triggerManagerSnapshot.set(snapshot);
  triggerManagerError.set('');
}

function syncCoordinatorAttachment(): void {
  if (users > 0 && get(isOwner)) {
    if (!releaseCoordinator) {
      const unsubscribeSnapshot = coordinatorSnapshot.subscribe(snapshot => applyStreamSnapshot(snapshot?.triggerManager));
      const unsubscribeError = coordinatorError.subscribe(error => triggerManagerError.set(error));
      const release = useWorkCoordinator();
      releaseCoordinator = () => {
        attachmentEpoch += 1;
        unsubscribeSnapshot();
        unsubscribeError();
        release();
        triggerManagerSnapshot.set(null);
        triggerManagerError.set('');
      };
    }
  } else if (releaseCoordinator) {
    releaseCoordinator();
    releaseCoordinator = undefined;
  } else if (!get(isOwner)) {
    triggerManagerSnapshot.set(null);
    triggerManagerError.set('');
  }
}

async function refreshTriggerManager(): Promise<TriggerManagerSnapshot> {
  if (!get(isOwner)) throw new Error('Owner role required for Trigger Manager');
  const requestEpoch = attachmentEpoch;
  const sseGenAtStart = sseGeneration;
  const response = await apiFetch('/api/trigger-manager', { cache: 'no-store' });
  const data = await readJsonSafe<{ success?: boolean; snapshot?: TriggerManagerSnapshot; error?: string }>(response);
  if (!response.ok || data?.success === false || !data?.snapshot) {
    throw new Error(data?.error || `Trigger Manager request failed: ${response.status}`);
  }
  applyHttpSnapshot(data.snapshot, requestEpoch, sseGenAtStart);
  return data.snapshot;
}

export function useTriggerManager(): () => void {
  if (typeof window === 'undefined') return () => {};
  users += 1;
  if (users === 1) {
    releaseOwnerSubscription = isOwner.subscribe(() => syncCoordinatorAttachment());
  } else {
    syncCoordinatorAttachment();
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    users = Math.max(0, users - 1);
    if (users === 0) {
      releaseOwnerSubscription?.();
      releaseOwnerSubscription = undefined;
      syncCoordinatorAttachment();
    }
  };
}

async function control(action: string, extra: Record<string, unknown> = {}): Promise<any> {
  if (!get(isOwner)) throw new Error('Owner role required for Trigger Manager');
  const requestEpoch = attachmentEpoch;
  const sseGenAtStart = sseGeneration;
  const response = await apiFetch('/api/trigger-manager/control', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...extra }),
  });
  const data = await readJsonSafe<Record<string, any>>(response);
  if (!response.ok || !data || data.success === false) {
    throw new Error(data?.error || `Trigger Manager control failed: ${response.status}`);
  }
  applyHttpSnapshot(data.snapshot, requestEpoch, sseGenAtStart);
  return data;
}

export async function setTriggerAdmissionPaused(paused: boolean): Promise<void> {
  if (!get(isOwner)) throw new Error('Owner role required for Trigger Manager');
  const before = get(triggerManagerSnapshot);
  const requestEpoch = attachmentEpoch;
  const sseGenAtStart = sseGeneration;
  let optimistic: TriggerManagerSnapshot | null = null;
  if (before) {
    optimistic = {
      ...before,
      admissionPaused: paused,
      admissionEnabled: !paused && before.running && before.autonomyMode !== 'reactive',
      lifecycle: paused ? 'paused' : before.lifecycle === 'paused' ? 'running' : before.lifecycle,
      globalSettings: { ...before.globalSettings, pauseAll: paused },
    };
    triggerManagerSnapshot.set(optimistic);
  }
  try {
    await control(paused ? 'pause-admission' : 'resume-admission');
  } catch (error) {
    if (
      before
      && requestEpoch === attachmentEpoch
      && sseGeneration === sseGenAtStart
      && get(triggerManagerSnapshot) === optimistic
    ) {
      triggerManagerSnapshot.set(before);
    }
    throw error;
  }
}

export async function reloadTriggerConfig(): Promise<void> {
  await control('reload-config');
}

export async function runTriggerNow(triggerId: string, args: string[] = []): Promise<string> {
  const data = await control('run-now', { triggerId, args });
  return data.taskId;
}

export async function patchTriggerConfig(patch: Record<string, unknown>): Promise<TriggerManagerSnapshot> {
  if (!get(isOwner)) throw new Error('Owner role required for Trigger Manager');
  const requestEpoch = attachmentEpoch;
  const sseGenAtStart = sseGeneration;
  const response = await apiFetch('/api/trigger-manager/config', {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(patch),
  });
  const data = await readJsonSafe<{ success?: boolean; snapshot?: TriggerManagerSnapshot; error?: string }>(response);
  if (!response.ok || data?.success === false || !data?.snapshot) {
    throw new Error(data?.error || `Trigger Manager configuration failed: ${response.status}`);
  }
  applyHttpSnapshot(data.snapshot, requestEpoch, sseGenAtStart);
  return data.snapshot;
}

export async function setActiveOperatorMode(mode: AutonomyMode): Promise<void> {
  if (!get(isOwner)) throw new Error('Owner role required for Trigger Manager');
  const before = get(triggerManagerSnapshot);
  const requestEpoch = attachmentEpoch;
  const sseGenAtStart = sseGeneration;
  let optimistic: TriggerManagerSnapshot | null = null;
  if (before) {
    optimistic = {
      ...before,
      autonomyMode: mode,
      admissionEnabled: before.running && !before.admissionPaused && mode !== 'reactive',
    };
    triggerManagerSnapshot.set(optimistic);
  }
  try {
    const response = await apiFetch('/api/active-operator/control', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'set-mode', mode }),
    });
    const data = await readJsonSafe<{ success?: boolean; snapshot?: TriggerManagerSnapshot; error?: string }>(response);
    if (!response.ok || data?.success === false) {
      throw new Error(data?.error || `Active Operator mode change failed: ${response.status}`);
    }
    if (data?.snapshot) {
      applyHttpSnapshot(data.snapshot, requestEpoch, sseGenAtStart);
    } else if (get(coordinatorConnection) !== 'live') {
      await refreshTriggerManager();
    }
  } catch (error) {
    if (
      before
      && requestEpoch === attachmentEpoch
      && sseGeneration === sseGenAtStart
      && get(triggerManagerSnapshot) === optimistic
    ) {
      triggerManagerSnapshot.set(before);
    }
    throw error;
  }
}
