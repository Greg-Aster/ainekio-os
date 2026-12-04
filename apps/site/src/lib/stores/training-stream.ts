import { get, writable } from 'svelte/store';
import type { TrainingCandidateSummary, TrainingCleanupReceipt } from '@metahuman/core/training-schema';
import { apiEventSource, apiFetch } from '../client/api-config';
import { isOwner } from '../../stores/security-policy';

export interface TrainingStreamStage {
  name: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'skipped';
  progress?: number;
  message?: string;
  error?: string;
}

export interface TrainingStreamOperation {
  operation: string;
  overallStatus: 'running' | 'completed' | 'failed';
  overallProgress: number;
  currentStage: string;
  stages: TrainingStreamStage[];
  lastHeartbeat: string;
  isHung?: boolean;
  elapsedSeconds?: number;
  error?: string;
  metadata?: {
    pod_id?: string;
    model?: string;
    samples?: number;
    runLabel?: string;
    username?: string;
    cancelling?: boolean;
  };
}

export interface TrainingStreamRunningProcess {
  pid: number;
  name?: string;
  method?: string;
  runLabel?: string;
  logFile?: string;
  username?: string;
  cancelRequestedAt?: string;
  cancelling?: boolean;
}

export interface TrainingStreamRun {
  id: string;
  startTime: string;
  endTime?: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled' | 'incomplete';
  pid?: number;
  runLabel?: string;
  method: 'local-lora' | 'remote-lora' | 'fine-tune';
  logFile: string;
  username?: string;
  baseModel?: string;
  duration?: string;
  error?: string;
}

export interface TrainingStreamAuditLog {
  timestamp: string;
  event: string;
  details?: any;
}

export interface TrainingStreamSnapshot {
  type?: 'snapshot';
  timestamp: string;
  running: {
    isRunning: boolean;
    running: TrainingStreamRunningProcess[];
    unconfirmedCleanup: TrainingCleanupReceipt[];
  };
  operations: TrainingStreamOperation[];
  history: {
    runs: TrainingStreamRun[];
    candidates: TrainingCandidateSummary[];
    cleanup?: TrainingCleanupReceipt[];
  };
  consoleLogs: {
    available: boolean;
    file: string | null;
    lines: string[];
    truncated?: boolean;
  };
  logs: {
    logs: TrainingStreamAuditLog[];
  };
}

export type TrainingStreamConnectionState = 'idle' | 'loading' | 'ready' | 'reconnecting' | 'error';

export const trainingStreamSnapshot = writable<TrainingStreamSnapshot | null>(null);
export const trainingStreamConnection = writable<TrainingStreamConnectionState>('idle');
export const trainingStreamError = writable<string | null>(null);

let users = 0;
let stream: EventSource | null = null;
let releaseOwnerSubscription: (() => void) | undefined;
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

function resetStores(): void {
  trainingStreamSnapshot.set(null);
  trainingStreamError.set(null);
  trainingStreamConnection.set('idle');
}

function closeAndResetStream(): void {
  detachStream(stream);
  stream = null;
  resetStores();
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
        notifyAuthFailure('/api/training/stream', 401);
        if (users > 0 && stream === null && get(isOwner)) {
          trainingStreamError.set('Authentication required for Training stream.');
        }
      } else if (response.status === 403) {
        if (users > 0 && stream === null && get(isOwner)) {
          trainingStreamError.set('Owner role required for Training stream.');
        }
      } else if (response.status === 423) {
        if (users > 0 && stream === null && get(isOwner)) {
          trainingStreamError.set('Profile is locked. Unlock to resume the Training stream.');
        }
      }
    })
    .catch(() => {
      // Closed stream error state already communicates reachability failure.
    })
    .finally(() => {
      authProbeInFlight = false;
    });
}

function openStream(): void {
  trainingStreamConnection.set('loading');
  let nextStream: EventSource;
  try {
    nextStream = apiEventSource('/api/training/stream');
  } catch (error) {
    trainingStreamError.set(error instanceof Error ? error.message : String(error));
    trainingStreamConnection.set('error');
    throw error;
  }

  stream = nextStream;
  nextStream.onopen = () => {
    if (stream !== nextStream) return;
    if (get(trainingStreamSnapshot)) {
      trainingStreamError.set(null);
      trainingStreamConnection.set('ready');
    }
  };
  nextStream.onmessage = event => {
    if (stream !== nextStream) return;
    try {
      const data = JSON.parse(event.data);
      if (!data || typeof data !== 'object') return;
      if (data.type === 'error') {
        detachStream(nextStream);
        stream = null;
        const message = typeof data.error === 'string' && data.error.trim()
          ? data.error
          : 'Training stream disconnected. Reconnect or refresh to retry.';
        trainingStreamError.set(message);
        trainingStreamConnection.set('error');
        probeSessionAfterClose();
        return;
      }
      if (data.type !== 'snapshot') return;
      trainingStreamSnapshot.set(data as TrainingStreamSnapshot);
      trainingStreamError.set(null);
      trainingStreamConnection.set('ready');
    } catch (error) {
      trainingStreamError.set(error instanceof Error ? error.message : String(error));
      trainingStreamConnection.set('error');
    }
  };
  nextStream.onerror = () => {
    if (stream !== nextStream) return;
    if (nextStream.readyState === eventSourceClosedState()) {
      detachStream(nextStream);
      stream = null;
      trainingStreamConnection.set('error');
      trainingStreamError.set('Training stream disconnected. Reconnect or refresh to retry.');
      probeSessionAfterClose();
      return;
    }
    trainingStreamConnection.set('reconnecting');
    trainingStreamError.set('Training stream connection interrupted. Reconnecting…');
  };
}

export function reconnectTrainingStream(): void {
  if (typeof window === 'undefined') return;
  if (users <= 0 || !get(isOwner)) return;
  detachStream(stream);
  stream = null;
  trainingStreamError.set(null);
  try {
    openStream();
  } catch (error) {
    trainingStreamError.set(error instanceof Error ? error.message : String(error));
    trainingStreamConnection.set('error');
  }
}

export function useTrainingStream(): () => void {
  if (typeof window === 'undefined') return () => {};
  const nextUsers = users + 1;
  if (nextUsers === 1) {
    if (get(isOwner)) {
      openStream();
    }
    users = nextUsers;
    releaseOwnerSubscription = isOwner.subscribe(owner => {
      if (users <= 0) return;
      if (owner) {
        if (!stream) {
          try {
            openStream();
          } catch (error) {
            trainingStreamError.set(error instanceof Error ? error.message : String(error));
            trainingStreamConnection.set('error');
          }
        }
      } else {
        closeAndResetStream();
      }
    });
  } else {
    if (get(isOwner) && !stream) {
      openStream();
    }
    users = nextUsers;
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    users = Math.max(0, users - 1);
    if (users === 0) {
      releaseOwnerSubscription?.();
      releaseOwnerSubscription = undefined;
      closeAndResetStream();
    }
  };
}
