import type { apiFetch } from '../../lib/client/api-config';
import type { TrainingDataSettings, TrainingTarget } from '@metahuman/core/training-schema';
import type {
  BaseModelOption,
  DatasetStats,
  RunpodConfig,
  SystemCapabilities,
  TrainingConfig,
  TrainingMethod,
} from './types';
import {
  buildDatasetStatsUrl,
  buildTrainingLaunchPayload,
  fetchRunpodConfigData,
  fetchSystemCapabilitiesData,
  fetchTrainingDataSettings,
  fetchTrainingPreferencesData,
  mergeSavedTrainingConfig,
  parseDatasetStatsResponse,
  postCancelTrainingJob,
  postLaunchTrainingJob,
  postTrainingDataSettings,
  postTrainingPreferencesData,
  postValidateRunpodKey,
  reconcileLoadedRunpodConfig,
  type RunpodLoadSnapshot,
} from './wizard-api';

type FetchFn = typeof apiFetch;
type LogErrorFn = (...args: unknown[]) => void;

export interface AbortSlot {
  get: () => AbortController | null;
  set: (controller: AbortController | null) => void;
}

function beginScopedRead(observationSignal: AbortSignal, slot: AbortSlot): { read: AbortController; signal: AbortSignal } | null {
  if (observationSignal.aborted) return null;
  slot.get()?.abort();
  const read = new AbortController();
  slot.set(read);
  return { read, signal: AbortSignal.any([observationSignal, read.signal]) };
}

export async function runLoadTrainingPreferences(params: {
  fetchApi: FetchFn;
  observationSignal: AbortSignal;
  slot: AbortSlot;
  getTrainingConfig: () => TrainingConfig;
  getTargetEdited: () => boolean;
  setPreferencesError: (msg: string) => void;
  applyLoaded: (next: {
    baseModelOptions: BaseModelOption[];
    trainingConfig: TrainingConfig;
    savedTarget?: TrainingTarget;
  }) => void;
}): Promise<void> {
  const scoped = beginScopedRead(params.observationSignal, params.slot);
  if (!scoped) return;
  params.setPreferencesError('');
  const draft = { ...params.getTrainingConfig() };
  try {
    const result = await fetchTrainingPreferencesData(params.fetchApi, scoped.signal);
    if (!result || scoped.signal.aborted) return;
    params.applyLoaded({
      baseModelOptions: result.baseModelOptions,
      trainingConfig: mergeSavedTrainingConfig(params.getTrainingConfig(), draft, result.saved),
      savedTarget: params.getTargetEdited() ? undefined : (result.saved.trainingTarget || 'llama-cpp'),
    });
  } catch (err) {
    if (!scoped.signal.aborted) params.setPreferencesError((err as Error).message);
  } finally {
    if (params.slot.get() === scoped.read) params.slot.set(null);
  }
}

export async function runSaveTrainingPreferences(params: {
  fetchApi: FetchFn;
  observationSignal: AbortSignal;
  isSaving: () => boolean;
  setSaving: (v: boolean) => void;
  setMessage: (msg: string) => void;
  trainingConfig: TrainingConfig;
  trainingTarget: TrainingTarget;
}): Promise<void> {
  if (params.isSaving()) return;
  params.setSaving(true);
  params.setMessage('');
  try {
    await postTrainingPreferencesData(params.fetchApi, params.trainingConfig, params.trainingTarget);
    if (!params.observationSignal.aborted) {
      params.setMessage('Training settings saved for the wizard and CLI.');
    }
  } catch (err) {
    if (!params.observationSignal.aborted) params.setMessage((err as Error).message);
  } finally {
    if (!params.observationSignal.aborted) params.setSaving(false);
  }
}

export async function runDetectCapabilities(params: {
  fetchApi: FetchFn;
  observationSignal: AbortSignal;
  slot: AbortSlot;
  logError: LogErrorFn;
  setDetecting: (v: boolean) => void;
  setCapabilityError: (msg: string) => void;
  applyCapabilities: (caps: SystemCapabilities, hasS3: boolean) => void;
}): Promise<void> {
  const scoped = beginScopedRead(params.observationSignal, params.slot);
  if (!scoped) return;
  params.setDetecting(true);
  params.setCapabilityError('');
  try {
    const result = await fetchSystemCapabilitiesData(params.fetchApi, scoped.signal);
    if (!result || scoped.signal.aborted) return;
    params.applyCapabilities(result.systemCapabilities, result.hasS3Configured);
  } catch (err) {
    if (!scoped.signal.aborted) {
      params.logError('[TrainingWizard] Failed to detect capabilities:', err);
      params.setCapabilityError((err as Error).message);
    }
  } finally {
    if (params.slot.get() === scoped.read) {
      params.slot.set(null);
      if (!params.observationSignal.aborted) params.setDetecting(false);
    }
  }
}

export async function runLoadRunpodConfig(params: {
  fetchApi: FetchFn;
  observationSignal: AbortSignal;
  slot: AbortSlot;
  logError: LogErrorFn;
  getEdits: () => Set<keyof RunpodConfig> | null;
  setEdits: (edits: Set<keyof RunpodConfig> | null) => void;
  setRunpodConfigError: (msg: string) => void;
  getCurrentSnapshot: () => RunpodLoadSnapshot;
  applySnapshot: (next: RunpodLoadSnapshot) => void;
}): Promise<void> {
  const scoped = beginScopedRead(params.observationSignal, params.slot);
  if (!scoped) return;
  const edits = new Set<keyof RunpodConfig>();
  params.setEdits(edits);
  params.setRunpodConfigError('');
  try {
    const data = await fetchRunpodConfigData(params.fetchApi, scoped.signal);
    if (!data || scoped.signal.aborted || params.getEdits() !== edits) return;
    params.applySnapshot(reconcileLoadedRunpodConfig(data, edits, params.getCurrentSnapshot()));
  } catch (err) {
    if (!scoped.signal.aborted && params.getEdits() === edits) {
      params.logError('[TrainingWizard] Failed to load RunPod config:', err);
      params.setRunpodConfigError((err as Error).message);
    }
  } finally {
    if (params.getEdits() === edits) params.setEdits(null);
    if (params.slot.get() === scoped.read) params.slot.set(null);
  }
}

export async function runValidateRunpod(params: {
  fetchApi: FetchFn;
  observationSignal: AbortSignal;
  slot: AbortSlot;
  logError: LogErrorFn;
  isValidating: () => boolean;
  setValidating: (v: boolean) => void;
  getApiKey: () => string;
  isRunpodConfigLoaded: () => boolean;
  setError: (msg: string) => void;
  setRunpodValid: (v: boolean) => void;
}): Promise<void> {
  if (params.isValidating() || params.observationSignal.aborted) return;
  const apiKey = params.getApiKey();
  const useSavedKey = !apiKey && params.isRunpodConfigLoaded();
  if (!apiKey && !useSavedKey) {
    params.setError('Please enter your RunPod API key');
    return;
  }
  const scoped = beginScopedRead(params.observationSignal, params.slot);
  if (!scoped) return;
  params.setValidating(true);
  params.setError('');
  try {
    const valid = await postValidateRunpodKey(
      params.fetchApi,
      useSavedKey ? { useSavedKey: true } : { apiKey },
      scoped.signal,
    );
    if (
      valid === null ||
      scoped.signal.aborted ||
      params.slot.get() !== scoped.read ||
      params.getApiKey() !== apiKey
    ) {
      return;
    }
    params.setRunpodValid(valid);
  } catch (err) {
    if (scoped.signal.aborted || params.slot.get() !== scoped.read || params.getApiKey() !== apiKey) return;
    params.logError('[TrainingWizard] RunPod validation failed:', err);
    params.setError((err as Error).message);
    params.setRunpodValid(false);
  } finally {
    if (params.slot.get() === scoped.read) {
      params.slot.set(null);
      if (!params.observationSignal.aborted) params.setValidating(false);
    }
  }
}

export async function runLoadDatasetStats(params: {
  fetchApi: FetchFn;
  observationSignal: AbortSignal;
  slot: AbortSlot;
  logError: LogErrorFn;
  trainingConfig: TrainingConfig;
  setLoading: (v: boolean) => void;
  setError: (msg: string) => void;
  setDatasetStats: (stats: DatasetStats) => void;
}): Promise<void> {
  const scoped = beginScopedRead(params.observationSignal, params.slot);
  if (!scoped) return;
  params.setLoading(true);
  params.setError('');
  try {
    const res = await params.fetchApi(buildDatasetStatsUrl(params.trainingConfig), { signal: scoped.signal });
    const data = await parseDatasetStatsResponse(res, scoped.signal);
    if (!data || scoped.signal.aborted) return;
    params.setDatasetStats(data);
  } catch (err) {
    if (!scoped.signal.aborted) {
      params.logError('[TrainingWizard] Failed to load dataset stats:', err);
      params.setError((err as Error).message);
    }
  } finally {
    if (params.slot.get() === scoped.read) {
      params.slot.set(null);
      if (!scoped.signal.aborted) params.setLoading(false);
    }
  }
}

export async function runLoadTrainingDataConfig(params: {
  fetchApi: FetchFn;
  observationSignal: AbortSignal;
  slot: AbortSlot;
  markAttempted: () => void;
  setError: (msg: string) => void;
  setLoaded: (v: boolean) => void;
  setSettings: (settings: TrainingDataSettings) => void;
}): Promise<void> {
  const scoped = beginScopedRead(params.observationSignal, params.slot);
  if (!scoped) return;
  params.markAttempted();
  params.setError('');
  try {
    const parsed = await fetchTrainingDataSettings(params.fetchApi, scoped.signal);
    if (!parsed || scoped.signal.aborted) return;
    params.setSettings(parsed);
    params.setLoaded(true);
  } catch (err) {
    if (scoped.signal.aborted) return;
    params.setError((err as Error).message);
    params.setLoaded(false);
  } finally {
    if (params.slot.get() === scoped.read) params.slot.set(null);
  }
}

export async function runSaveTrainingDataConfig(params: {
  fetchApi: FetchFn;
  observationSignal: AbortSignal;
  getSettings: () => TrainingDataSettings;
  setSettings: (settings: TrainingDataSettings) => void;
  getSaving: () => { submitted: string } | null;
  setSaving: (save: { submitted: string } | null) => void;
  setError: (msg: string) => void;
  setLoaded: (v: boolean) => void;
  refreshDatasetStats: () => Promise<void>;
}): Promise<void> {
  const save = { submitted: JSON.stringify(params.getSettings()) };
  params.setSaving(save);
  params.setError('');
  try {
    const parsed = await postTrainingDataSettings(params.fetchApi, save.submitted);
    if (params.observationSignal.aborted || params.getSaving() !== save) return;
    if (JSON.stringify(params.getSettings()) === save.submitted) params.setSettings(parsed);
    params.setLoaded(true);
    await params.refreshDatasetStats();
  } catch (err) {
    if (params.observationSignal.aborted || params.getSaving() !== save) return;
    params.setError((err as Error).message);
    params.setLoaded(false);
  } finally {
    if (params.getSaving() === save) params.setSaving(null);
  }
}

export async function runCancelTraining(params: {
  fetchApi: FetchFn;
  observationSignal: AbortSignal;
  confirmFn: (msg: string) => boolean;
  isCancelling: () => boolean;
  setCancelling: (v: boolean) => void;
  setSettingsMessage: (msg: string) => void;
  setError: (msg: string) => void;
}): Promise<void> {
  if (params.isCancelling()) return;
  if (!params.confirmFn('Cancel the training cycle? This will stop all in-progress work.')) return;
  params.setCancelling(true);
  try {
    await postCancelTrainingJob(params.fetchApi);
    if (!params.observationSignal.aborted) {
      params.setSettingsMessage('Cancellation requested. Waiting for worker and provider cleanup.');
    }
  } catch (err) {
    if (!params.observationSignal.aborted) params.setError((err as Error).message);
  } finally {
    if (!params.observationSignal.aborted) params.setCancelling(false);
  }
}

export async function runLaunchTraining(params: {
  fetchApi: FetchFn;
  observationSignal: AbortSignal;
  logError: LogErrorFn;
  isBlocked: () => boolean;
  isConfigReady: () => boolean;
  setLaunching: (v: boolean) => void;
  setError: (msg: string) => void;
  payloadInput: {
    selectedMethod: TrainingMethod;
    trainingTarget: TrainingTarget;
    trainingConfig: TrainingConfig;
    enableS3Upload: boolean;
    hasS3Configured: boolean;
    enablePreprocessing: boolean;
    runpodConfig: RunpodConfig;
    useCustomGpu: boolean;
    customGpuType: string;
  };
  applyLaunched: (pid: number | null, runLabel: string) => void;
}): Promise<void> {
  if (params.isBlocked()) return;
  if (!params.isConfigReady()) {
    params.setError('Load and save valid training data settings before launching.');
    return;
  }
  params.setLaunching(true);
  params.setError('');
  try {
    const payload = buildTrainingLaunchPayload(params.payloadInput);
    const data = await postLaunchTrainingJob(params.fetchApi, payload);
    if (params.observationSignal.aborted) return;
    params.applyLaunched(data.pid, data.runLabel);
  } catch (err) {
    if (!params.observationSignal.aborted) {
      params.logError('[TrainingWizard] Failed to launch training:', err);
      params.setError((err as Error).message);
    }
  } finally {
    if (!params.observationSignal.aborted) params.setLaunching(false);
  }
}
