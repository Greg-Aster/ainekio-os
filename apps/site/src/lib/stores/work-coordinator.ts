import { writable, type Readable } from 'svelte/store';
import { apiEventSource, apiFetch } from '../client/api-config';
import type { TriggerManagerSnapshot } from './trigger-manager';
import type { SleepStatus } from './sleep-status';

export interface WorkView {
  id: string;
  type: string;
  handler: string;
  resource: string;
  state: string;
  priority: string;
  source: string;
  createdAt: string;
  startedAt?: string;
  completedAt?: string;
  waitingReason?: string;
  wakeAt?: string;
  deadline?: string;
  attempt: number;
  maxAttempts: number;
  cancellationRequestedAt?: string;
  robotSessionId?: string;
  error?: string;
}

export interface PersonResume {
  sessionId: string;
  candidateFrame?: string;
  observedAt?: string;
  frameExpiresAt?: string;
  windowExpiresAt: string;
  terminationConfirmed: boolean;
  rejection?: string;
}

export interface QueueSnapshot {
  agencyChange?: { revision: string; desireId?: string };
  activeOperator?: ActiveOperatorStatus;
  activeOperatorError?: string;
  triggerManager?: TriggerManagerSnapshot;
  sleepStatus?: SleepStatus | null;
  sleepStatusError?: string;
  lifecycle: string;
  running: boolean;
  paused: boolean;
  degraded: boolean;
  error?: string;
  tasks: WorkView[];
  canConfirmRobotStopped: boolean;
  executions: { executionId: string; graph: string; status: string; waitingReason?: string; updatedAt: string; personResume?: PersonResume }[];
}

export interface SalienceRuntimeStatus {
  policyId: string;
  action: 'continue' | 'stay_available' | 'propose_switch';
  continueScore: number;
  stayAvailableScore: number;
  selectedOperationId: string | null;
  reason: string;
  levels: Record<string, number>;
  gatedOperations: Record<string, string>;
  modeUpdatedAt?: string;
}

export interface ActiveOperatorStatus {
  configuration?: { autonomyMode: 'reactive' | 'semi' | 'full'; semiAssessmentMinutes: number };
  mode: 'reactive' | 'semi' | 'full';
  health: string;
  healthMessage?: string;
  salience?: SalienceRuntimeStatus | null;
  operations: {
    id: string; name: string; description: string; activation: number;
    lastAssessment: { assessedAt: string; reason: string; instruction: string; mode?: string } | null;
    recordedActivity: { id: string; state: string; createdAt: string; completedAt?: string; result?: { executions?: { executionId: string; status: string }[] } }[];
  }[];
  assessments: { assessedAt: string; mode: string; assessmentReason?: string; levels: Record<string, { activation: number }> }[];
  queue: { length: number; tasks: Pick<WorkView, 'id' | 'type' | 'handler' | 'state' | 'priority' | 'source'>[] };
  robotOperator: {
    runtime: { lifecycle: string; reason: string; salience?: SalienceRuntimeStatus } | null;
    episodes: { id: string; child: string; state: string; source: string; createdAt: string; downstreamCount: number; outcome: string }[];
  };
}

export type CoordinatorConnectionState = 'idle' | 'connecting' | 'live' | 'reconnecting' | 'error';

export const coordinatorSnapshot = writable<QueueSnapshot | null>(null);
export const coordinatorConnection = writable<CoordinatorConnectionState>('idle');
export const coordinatorError = writable('');

const sleepStatusStore = writable<SleepStatus | null>(null);
export const sleepStatusSnapshot: Readable<SleepStatus | null> = {
  subscribe: sleepStatusStore.subscribe,
};

coordinatorSnapshot.subscribe(snapshot => {
  if (!snapshot) {
    sleepStatusStore.set(null);
  } else if (snapshot.sleepStatus !== undefined) {
    sleepStatusStore.set(snapshot.sleepStatus);
  }
});

let stream: EventSource | null = null;
let users = 0;
let authProbeInFlight = false;

function eventSourceClosedState(): number {
  return typeof EventSource !== 'undefined' && typeof EventSource.CLOSED === 'number'
    ? EventSource.CLOSED
    : 2;
}

function detachStream(target: EventSource | null): void {
  if (!target) return;
  target.onopen = null;
  target.onmessage = null;
  target.onerror = null;
  target.close();
}

function notifyAuthFailure(path: string, status: number): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function' || typeof CustomEvent === 'undefined') {
    return;
  }
  window.dispatchEvent(new CustomEvent('mh:api-auth-failure', {
    detail: { path, status },
  }));
}

function probeSessionAfterClose(): void {
  if (authProbeInFlight || typeof apiFetch !== 'function') return;
  authProbeInFlight = true;
  void apiFetch('/api/auth/me', { cache: 'no-store' })
    .then(response => {
      if (response.status === 401) {
        notifyAuthFailure('/api/queue-stream', 401);
        if (users > 0 && stream === null) {
          coordinatorError.set('Authentication required for Work Coordinator stream.');
        }
      }
    })
    .catch(() => {
      // Network/reachability failure is already reflected by the closed stream state.
    })
    .finally(() => {
      authProbeInFlight = false;
    });
}

function attachStream(nextStream: EventSource): void {
  stream = nextStream;
  nextStream.onopen = () => {
    if (stream !== nextStream) return;
    coordinatorConnection.set('live');
    coordinatorError.set('');
  };
  nextStream.onmessage = event => {
    if (stream !== nextStream) return;
    try {
      const data = JSON.parse(event.data);
      if (data.error) throw new Error(data.error);
      if (data.snapshot) {
        coordinatorSnapshot.set(data.snapshot);
        coordinatorError.set('');
      }
    } catch (error) {
      coordinatorError.set((error as Error).message);
    }
  };
  nextStream.onerror = () => {
    if (stream !== nextStream) return;
    if (nextStream.readyState === eventSourceClosedState()) {
      detachStream(nextStream);
      stream = null;
      coordinatorConnection.set('error');
      coordinatorError.set('Work coordinator stream closed. Reconnect or sign in again.');
      probeSessionAfterClose();
      return;
    }
    coordinatorConnection.set('reconnecting');
  };
}

// Queue, Sleep, Active Operator, and Trigger Manager observe the same coordinator through one connection.
export function useWorkCoordinator(): () => void {
  if (typeof window === 'undefined') return () => {};
  if (!stream) {
    coordinatorConnection.set('connecting');
    let nextStream: EventSource;
    try {
      nextStream = apiEventSource('/api/queue-stream');
    } catch (error) {
      coordinatorConnection.set('error');
      coordinatorError.set(error instanceof Error ? error.message : String(error));
      throw error;
    }
    attachStream(nextStream);
  }
  users++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    users = Math.max(0, users - 1);
    if (users === 0) {
      detachStream(stream);
      stream = null;
      coordinatorSnapshot.set(null);
      coordinatorConnection.set('idle');
      coordinatorError.set('');
    }
  };
}
