import { readJsonSafe, type apiFetch } from '../../lib/client/api-config';
import {
  parseTrainingDataSettings,
  type TrainingDataSettings,
  type TrainingTarget,
} from '@metahuman/core/training-schema';
import {
  RUNPOD_GPU_TYPES,
  type BaseModelOption,
  type DatasetStats,
  type RunpodConfig,
  type SystemCapabilities,
  type TrainingConfig,
  type TrainingMethod,
} from './types';

type FetchFn = typeof apiFetch;

export async function fetchTrainingPreferencesData(
  fetchApi: FetchFn,
  signal: AbortSignal,
): Promise<{ saved: Record<string, any>; baseModelOptions: BaseModelOption[] } | null> {
  const response = await fetchApi('/api/training-config', { signal });
  const saved = await readJsonSafe<Record<string, any>>(response);
  if (signal.aborted) return null;
  if (!response.ok || !saved) {
    throw new Error(saved?.error || `Could not load saved training settings (HTTP ${response.status})`);
  }
  const catalog = await fetchApi('/api/training-models', { signal });
  const models = await readJsonSafe<{ success?: boolean; models?: any[]; error?: string }>(catalog);
  if (signal.aborted) return null;
  if (!catalog.ok || !models?.success || !Array.isArray(models.models)) {
    throw new Error(models?.error || `Could not load training base models (HTTP ${catalog.status})`);
  }
  const baseModelOptions: BaseModelOption[] = models.models.map((model: any) => ({
    value: model.id,
    label: model.name,
    description: model.description,
  }));
  return { saved, baseModelOptions };
}

export function mergeSavedTrainingConfig(
  current: TrainingConfig,
  draft: TrainingConfig,
  saved: Record<string, any>,
): TrainingConfig {
  const next: TrainingConfig = { ...current };
  for (const key of Object.keys(next)) {
    if (saved[key] !== undefined && (next as any)[key] === (draft as any)[key]) {
      (next as any)[key] = saved[key];
    }
  }
  if (saved.load_in_4bit !== undefined && next.load_in_4bit === draft.load_in_4bit) {
    next.load_in_4bit = saved.load_in_4bit;
  }
  return next;
}

export async function postTrainingPreferencesData(
  fetchApi: FetchFn,
  trainingConfig: TrainingConfig,
  trainingTarget: TrainingTarget,
): Promise<void> {
  const response = await fetchApi('/api/training-config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...trainingConfig, trainingTarget }),
  });
  const data = await readJsonSafe<{ error?: string }>(response);
  if (!response.ok) {
    throw new Error(data?.error || `Could not save training settings (HTTP ${response.status})`);
  }
}

export async function fetchSystemCapabilitiesData(
  fetchApi: FetchFn,
  signal: AbortSignal,
): Promise<{ systemCapabilities: SystemCapabilities; hasS3Configured: boolean } | null> {
  const res = await fetchApi('/api/system/gpu-info', { signal });
  const data = await readJsonSafe<Record<string, any>>(res);
  if (signal.aborted) return null;
  if (!res.ok || !data) {
    throw new Error(data?.error || `Failed to detect system capabilities (HTTP ${res.status})`);
  }
  return {
    systemCapabilities: {
      hasLocalGPU: data.hasLocalGPU || false,
      gpuModel: data.gpuModel || null,
      vramGB: data.vramGB || null,
      freeVramGB: data.freeVramGB ?? null,
      trainingEnvironmentError: data.trainingEnvironmentError ?? null,
      hasUnsloth: data.hasUnsloth || false,
      hasRunpodKey: data.hasRunpodKey || false,
    },
    hasS3Configured: data.hasS3Configured || false,
  };
}

export interface RunpodLoadSnapshot {
  runpodConfig: RunpodConfig;
  runpodConfigLoaded: boolean;
  runpodValid: boolean;
  savedRunpodKeyPreview: string;
  customGpuType: string;
  useCustomGpu: boolean;
}

export async function fetchRunpodConfigData(
  fetchApi: FetchFn,
  signal: AbortSignal,
): Promise<Record<string, any> | null> {
  const res = await fetchApi('/api/runpod/config', { signal });
  const data = await readJsonSafe<Record<string, any>>(res);
  if (signal.aborted) return null;
  if (!res.ok || !data) {
    throw new Error(data?.error || `Failed to load saved RunPod configuration (HTTP ${res.status})`);
  }
  return data;
}

export function reconcileLoadedRunpodConfig(
  data: Record<string, any>,
  edits: Set<keyof RunpodConfig>,
  current: RunpodLoadSnapshot,
): RunpodLoadSnapshot {
  const next: RunpodLoadSnapshot = {
    ...current,
    runpodConfig: { ...current.runpodConfig },
  };
  if (!edits.has('apiKey')) {
    if (data.hasApiKey) {
      if (!next.runpodConfigLoaded) next.runpodValid = false;
      next.runpodConfigLoaded = true;
      next.savedRunpodKeyPreview = typeof data.apiKeyPreview === 'string' ? data.apiKeyPreview : '';
    } else {
      next.runpodConfigLoaded = false;
      next.savedRunpodKeyPreview = '';
    }
  }
  if (data.templateId && !edits.has('templateId')) {
    next.runpodConfig.templateId = data.templateId;
  }
  if (data.gpuType && !edits.has('gpuType')) {
    if (RUNPOD_GPU_TYPES.some((gpu) => gpu.value === data.gpuType)) {
      next.runpodConfig.gpuType = data.gpuType;
      next.useCustomGpu = false;
    } else {
      next.customGpuType = data.gpuType;
      next.runpodConfig.gpuType = data.gpuType;
      next.useCustomGpu = true;
    }
  }
  return next;
}

export async function postValidateRunpodKey(
  fetchApi: FetchFn,
  payload: { useSavedKey: true } | { apiKey: string },
  signal: AbortSignal,
): Promise<boolean | null> {
  const res = await fetchApi('/api/runpod/validate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
    signal,
  });
  const data = await readJsonSafe<{ valid?: boolean; error?: string }>(res);
  if (signal.aborted) return null;
  if (!res.ok || !data?.valid) {
    throw new Error(data?.error || `Invalid RunPod API key (HTTP ${res.status})`);
  }
  return data.valid;
}

export function buildDatasetStatsUrl(trainingConfig: TrainingConfig): string {
  const query = new URLSearchParams();
  query.set('maxSamples', trainingConfig.max_samples == null ? 'all' : String(trainingConfig.max_samples));
  if (trainingConfig.monthly_training) {
    query.set('recentDays', String(trainingConfig.days_recent));
    query.set('olderSamples', String(trainingConfig.old_samples));
  }
  return '/api/training/dataset-stats?' + query.toString();
}

export async function parseDatasetStatsResponse(
  res: Response,
  signal: AbortSignal,
): Promise<DatasetStats | null> {
  const data = await readJsonSafe<DatasetStats & { error?: string }>(res);
  if (signal.aborted) return null;
  if (!res.ok || !data) {
    throw new Error(data?.error || `Failed to load dataset stats (HTTP ${res.status})`);
  }
  return data;
}

export async function fetchTrainingDataSettings(
  fetchApi: FetchFn,
  signal: AbortSignal,
): Promise<TrainingDataSettings | null> {
  const res = await fetchApi('/api/training-data', { signal });
  const data = await readJsonSafe<{ success?: boolean; config?: unknown; error?: string }>(res);
  if (signal.aborted) return null;
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || `Failed to load training data settings (HTTP ${res.status})`);
  }
  return parseTrainingDataSettings(data.config);
}

export async function postTrainingDataSettings(
  fetchApi: FetchFn,
  submittedBody: string,
): Promise<TrainingDataSettings> {
  const res = await fetchApi('/api/training-data', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: submittedBody,
  });
  const data = await readJsonSafe<{ success?: boolean; config?: unknown; error?: string }>(res);
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || `Failed to save training data settings (HTTP ${res.status})`);
  }
  return parseTrainingDataSettings(data.config);
}

export function buildTrainingLaunchPayload(params: {
  selectedMethod: TrainingMethod;
  trainingTarget: TrainingTarget;
  trainingConfig: TrainingConfig;
  enableS3Upload: boolean;
  hasS3Configured: boolean;
  enablePreprocessing: boolean;
  runpodConfig: RunpodConfig;
  useCustomGpu: boolean;
  customGpuType: string;
}): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    method: params.selectedMethod,
    trainingTarget: params.trainingTarget,
    trainingConfig: {
      ...params.trainingConfig,
      skipGguf: false,
    },
    advancedSettings: {
      enableS3Upload: params.enableS3Upload && params.hasS3Configured,
      enablePreprocessing: params.enablePreprocessing,
    },
  };
  if (params.selectedMethod === 'remote-lora' || params.selectedMethod === 'fine-tune') {
    payload.runpodConfig = {
      apiKey: params.runpodConfig.apiKey,
      templateId: params.runpodConfig.templateId,
      gpuType: params.useCustomGpu ? params.customGpuType : params.runpodConfig.gpuType,
    };
  }
  return payload;
}

export async function postLaunchTrainingJob(
  fetchApi: FetchFn,
  payload: Record<string, unknown>,
): Promise<{ pid: number | null; runLabel: string }> {
  const res = await fetchApi('/api/training/launch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await readJsonSafe<{ success?: boolean; pid?: number; runLabel?: string; error?: string }>(res);
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || `Training launch failed (HTTP ${res.status})`);
  }
  return {
    pid: data.pid || null,
    runLabel: data.runLabel || '',
  };
}

export async function postCancelTrainingJob(fetchApi: FetchFn): Promise<void> {
  const res = await fetchApi('/api/training/cancel', { method: 'POST' });
  const data = await readJsonSafe<{ success?: boolean; error?: string }>(res);
  if (!res.ok || !data?.success) {
    throw new Error(data?.error || `Failed to cancel training (HTTP ${res.status})`);
  }
}

export async function writeCommandToClipboard(
  command: string,
  nav: Navigator | undefined,
): Promise<string> {
  try {
    if (!nav?.clipboard?.writeText) {
      throw new Error('Clipboard access is unavailable in this browser context. Select and copy the command manually.');
    }
    await nav.clipboard.writeText(command);
    return 'Command copied to clipboard.';
  } catch (err) {
    return err instanceof Error && err.message
      ? err.message
      : 'Could not copy to clipboard. Select and copy the command manually.';
  }
}
