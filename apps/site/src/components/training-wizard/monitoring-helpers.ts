import { readJsonSafe, type apiFetch } from '../../lib/client/api-config';
import type { TrainingStreamSnapshot } from '../../lib/stores/training-stream';
import type { MonitoringRead, RunningTraining, TrainingEventLog, WizardStep } from './types';

export interface MonitoringSnapshotState {
  trainingPid: number | null;
  trainingRunLabel: string;
  trainingComplete: boolean;
  trainingFailed: boolean;
  failureReason: string;
  currentStep: WizardStep;
}

export interface ReconciledStreamUpdate extends MonitoringSnapshotState {
  nextTrainingLogs?: TrainingEventLog[];
  nextConsoleLogs?: string[];
  monitoringErrors: Partial<Record<MonitoringRead, string>>;
}

export function resolveTerminalRunOutcome(
  runs: Array<{ runLabel?: string; status?: string; error?: string }>,
  runLabel: string,
): { trainingComplete: true; trainingFailed: boolean; failureReason: string } {
  const run = runs.find((item) => item.runLabel === runLabel);
  const trainingFailed = !run || run.status !== 'completed';
  return {
    trainingComplete: true,
    trainingFailed,
    failureReason: trainingFailed
      ? (run?.error || 'No successful terminal receipt was found. Check Training History.')
      : '',
  };
}

export function reconcileTrainingStreamSnapshot(
  snapshot: TrainingStreamSnapshot,
  current: MonitoringSnapshotState,
): ReconciledStreamUpdate {
  const activeRun =
    snapshot.running?.isRunning && Array.isArray(snapshot.running.running)
      ? snapshot.running.running[0] ?? null
      : null;

  const trackingActiveOrCurrent = Boolean(activeRun || current.trainingPid || current.trainingRunLabel);
  const nextTrainingLogs =
    trackingActiveOrCurrent && Array.isArray(snapshot.logs?.logs) ? snapshot.logs.logs : undefined;
  const nextConsoleLogs =
    trackingActiveOrCurrent && Array.isArray(snapshot.consoleLogs?.lines) ? snapshot.consoleLogs.lines : undefined;

  if (activeRun) {
    const activeLabel = activeRun.runLabel || '';
    if (!current.trainingRunLabel || activeLabel === current.trainingRunLabel) {
      return {
        nextTrainingLogs,
        nextConsoleLogs,
        monitoringErrors: {},
        trainingPid: activeRun.pid ?? null,
        trainingRunLabel: activeLabel || current.trainingRunLabel,
        trainingComplete: false,
        trainingFailed: false,
        failureReason: '',
        currentStep: 5,
      };
    }
    return {
      ...current,
      nextTrainingLogs,
      nextConsoleLogs,
      monitoringErrors: {},
    };
  }

  const previousRunLabel = current.trainingRunLabel;
  const wasTrackingRun = Boolean(current.trainingPid || previousRunLabel);
  if (wasTrackingRun && previousRunLabel && !current.trainingComplete) {
    const runs = Array.isArray(snapshot.history?.runs) ? snapshot.history.runs : null;
    if (!runs) {
      return {
        ...current,
        trainingPid: null,
        nextTrainingLogs,
        nextConsoleLogs,
        monitoringErrors: { history: 'Terminal history unavailable' },
      };
    }
    const outcome = resolveTerminalRunOutcome(runs, previousRunLabel);
    return {
      ...current,
      trainingPid: null,
      nextTrainingLogs,
      nextConsoleLogs,
      monitoringErrors: {},
      ...outcome,
    };
  }

  return {
    ...current,
    trainingPid: null,
    nextTrainingLogs,
    nextConsoleLogs,
    monitoringErrors: {},
  };
}

export async function fetchMonitoringJson<T extends { success: boolean }>(
  fetchApi: typeof apiFetch,
  kind: MonitoringRead,
  url: string,
  signal: AbortSignal,
): Promise<{ data: T | null; error?: string; aborted: boolean }> {
  if (signal.aborted) return { data: null, aborted: true };
  try {
    const response = await fetchApi(url, { signal });
    const data = await readJsonSafe<T & { error?: string }>(response);
    if (signal.aborted) return { data: null, aborted: true };
    if (!response.ok || !data?.success) {
      throw new Error(data?.error || `Could not read training ${kind} (HTTP ${response.status})`);
    }
    return { data, aborted: false };
  } catch (err) {
    if (signal.aborted) return { data: null, aborted: true };
    return { data: null, error: (err as Error).message, aborted: false };
  }
}

export interface MonitoringFlowCallbacks {
  observationSignal: AbortSignal;
  getSlot: () => AbortController | null;
  setSlot: (c: AbortController | null) => void;
  getStreamVersion: () => number;
  getRunLabel: () => string;
  readEndpoint: <T extends { success: boolean }>(kind: MonitoringRead, url: string, signal: AbortSignal) => Promise<T | null>;
  applyRunningCheck: (pid: number | null, runLabel: string) => void;
  applyEventsLogs: (logs: TrainingEventLog[]) => void;
  applyConsoleLogs: (lines: string[]) => void;
  setTrainingPid: (pid: number | null) => void;
  isTrainingComplete: () => boolean;
  applyTerminalOutcome: (outcome: { trainingComplete: true; trainingFailed: boolean; failureReason: string }) => void;
}

export async function runCheckRunningTraining(cb: MonitoringFlowCallbacks): Promise<void> {
  if (cb.observationSignal.aborted) return;
  cb.getSlot()?.abort();
  const read = new AbortController();
  cb.setSlot(read);
  const signal = AbortSignal.any([cb.observationSignal, read.signal]);
  const runLabel = cb.getRunLabel();
  const versionAtStart = cb.getStreamVersion();
  try {
    const data = await cb.readEndpoint<RunningTraining>('status', '/api/training/running', signal);
    if (signal.aborted || cb.getStreamVersion() !== versionAtStart || cb.getRunLabel() !== runLabel) return;
    if (data?.running) {
      cb.applyRunningCheck(data.pid, data.runLabel || '');
    }
  } finally {
    if (cb.getSlot() === read) cb.setSlot(null);
  }
}

export async function runRefreshMonitoring(cb: MonitoringFlowCallbacks): Promise<void> {
  if (cb.observationSignal.aborted) return;
  cb.getSlot()?.abort();
  const read = new AbortController();
  cb.setSlot(read);
  const signal = AbortSignal.any([cb.observationSignal, read.signal]);
  const runLabel = cb.getRunLabel();
  const versionAtStart = cb.getStreamVersion();
  try {
    const logs = await cb.readEndpoint<{ success: boolean; logs: TrainingEventLog[] }>('events', '/api/training/logs?maxLines=30', signal);
    if (signal.aborted || cb.getStreamVersion() !== versionAtStart || cb.getRunLabel() !== runLabel) return;
    if (logs) cb.applyEventsLogs(logs.logs);

    const output = await cb.readEndpoint<{ success: boolean; logs: string[] }>('console', '/api/training/console-logs?maxLines=200', signal);
    if (signal.aborted || cb.getStreamVersion() !== versionAtStart || cb.getRunLabel() !== runLabel) return;
    if (output) cb.applyConsoleLogs(output.logs);

    const status = await cb.readEndpoint<RunningTraining>('status', '/api/training/running', signal);
    if (signal.aborted || cb.getStreamVersion() !== versionAtStart || cb.getRunLabel() !== runLabel) return;
    if (status) {
      cb.setTrainingPid(status.running ? status.pid : null);
      if (!status.running && !cb.isTrainingComplete()) {
        const history = await cb.readEndpoint<{ success: boolean; runs: Array<{ runLabel: string; status: string; error?: string }> }>(
          'history',
          '/api/training/history',
          signal,
        );
        if (!history || signal.aborted || cb.getStreamVersion() !== versionAtStart || cb.getRunLabel() !== runLabel) return;
        cb.applyTerminalOutcome(resolveTerminalRunOutcome(history.runs, runLabel));
      }
    }
  } finally {
    if (cb.getSlot() === read) cb.setSlot(null);
  }
}

export function scrollContainerIfNearBottom(container: HTMLDivElement | null): void {
  if (!container) return;
  const isNearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 100;
  if (isNearBottom) {
    container.scrollTop = container.scrollHeight;
  }
}
