import type {
  AgencyConfig,
  AgencyMetrics,
  Desire,
  DesirePlan,
  DesireScratchpadEntry,
} from '@metahuman/core/agency/types';
import { stripLegacyDecayFields } from './presentation-helpers';
import type { AgencySummary, ApiFetchFn, ReadJsonSafeFn } from './types';

export interface AgencyOverviewSnapshot {
  desires: Desire[];
  metrics: AgencyMetrics | null;
  summary: AgencySummary | null;
  activationThreshold: number | null;
  config: AgencyConfig;
}

export async function runAbortableRead<T>(options: {
  canStart: () => boolean;
  isDisposed: () => boolean;
  replaceController: (next: AbortController) => void;
  clearIfCurrent: (current: AbortController) => void;
  run: (signal: AbortSignal, isAborted: () => boolean) => Promise<T | null>;
  onSuccess: (value: T) => void;
  onError: (message: string) => void;
}): Promise<void> {
  if (!options.canStart() || options.isDisposed()) return;
  const read = new AbortController();
  options.replaceController(read);
  const isAborted = () => read.signal.aborted || options.isDisposed();
  try {
    const result = await options.run(read.signal, isAborted);
    if (result !== null && !isAborted()) options.onSuccess(result);
  } catch (e) {
    if (!isAborted()) options.onError((e as Error).message);
  } finally {
    options.clearIfCurrent(read);
  }
}

export async function fetchAgencyOverviewBatch(options: {
  apiFetch: ApiFetchFn;
  readJsonSafe: ReadJsonSafeFn;
  statusFilter: string;
  signal: AbortSignal;
  isAborted: () => boolean;
}): Promise<AgencyOverviewSnapshot | null> {
  const { apiFetch, readJsonSafe, statusFilter, signal, isAborted } = options;
  const params = new URLSearchParams({ status: statusFilter });
  const [list, stats, settings] = await Promise.all(
    [`/api/agency/desires?${params}`, '/api/agency/metrics', '/api/agency/config'].map(async url => {
      const response = await apiFetch(url, { signal });
      const data = await readJsonSafe<Record<string, any>>(response);
      if (isAborted()) return null;
      if (!response.ok || !data) {
        throw new Error(data?.error || `Failed to load ${url} (${response.status})`);
      }
      return data;
    }),
  );
  if (isAborted() || !list || !stats || !settings) return null;
  return {
    desires: list.desires,
    metrics: stats.metrics,
    summary: stats.summary,
    activationThreshold: settings.config?.thresholds?.activation ?? null,
    config: stripLegacyDecayFields(settings.config),
  };
}

export async function saveAgencyConfigRequest(options: {
  apiFetch: ApiFetchFn;
  readJsonSafe: ReadJsonSafeFn;
  config: AgencyConfig;
  isAborted: () => boolean;
}): Promise<{ config?: AgencyConfig; activationThreshold: number | null } | null> {
  const { apiFetch, readJsonSafe, config, isAborted } = options;
  const payload = JSON.stringify(stripLegacyDecayFields(config));
  const res = await apiFetch('/api/agency/config', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: payload,
  });
  const data = await readJsonSafe<{ config?: AgencyConfig; error?: string }>(res);
  if (isAborted()) return null;
  if (!res.ok || !data) {
    throw new Error(data?.error || `Failed to save Agency settings (${res.status})`);
  }
  return {
    config: data.config ? stripLegacyDecayFields(data.config) : undefined,
    activationThreshold: data.config?.thresholds?.activation ?? null,
  };
}

export async function fetchScratchpadEntriesRequest(options: {
  apiFetch: ApiFetchFn;
  readJsonSafe: ReadJsonSafeFn;
  desireId: string;
  offset: number;
  limit: number;
  signal: AbortSignal;
  isAborted: () => boolean;
}): Promise<{ entries: DesireScratchpadEntry[]; files: string[]; total: number } | null> {
  const { apiFetch, readJsonSafe, desireId, offset, limit, signal, isAborted } = options;
  const params = new URLSearchParams({ desireId, offset: String(offset), limit: String(limit) });
  const res = await apiFetch(`/api/agency/scratchpad?${params}`, { signal });
  const data = await readJsonSafe<{
    entries?: DesireScratchpadEntry[];
    files?: string[];
    total?: number;
    error?: string;
  }>(res);
  if (isAborted()) return null;
  if (!res.ok || !data) throw new Error(data?.error || `Failed to load scratchpad (${res.status})`);
  return {
    entries: data.entries || [],
    files: data.files || [],
    total: data.total || 0,
  };
}

export async function fetchScratchpadFileRequest(options: {
  apiFetch: ApiFetchFn;
  readJsonSafe: ReadJsonSafeFn;
  desireId: string;
  filename: string;
  signal: AbortSignal;
  isAborted: () => boolean;
}): Promise<{ entry: DesireScratchpadEntry | null } | null> {
  const { apiFetch, readJsonSafe, desireId, filename, signal, isAborted } = options;
  const params = new URLSearchParams({ desireId, filename });
  const res = await apiFetch(`/api/agency/scratchpad?${params}`, { signal });
  const data = await readJsonSafe<{ entry?: DesireScratchpadEntry | null; error?: string }>(res);
  if (isAborted()) return null;
  if (!res.ok || !data) throw new Error(data?.error || `Failed to load file (${res.status})`);
  return { entry: data.entry ?? null };
}

export async function fetchPlanVersionsRequest(options: {
  apiFetch: ApiFetchFn;
  readJsonSafe: ReadJsonSafeFn;
  desireId: string;
  signal: AbortSignal;
  isAborted: () => boolean;
}): Promise<string[] | null> {
  const { apiFetch, readJsonSafe, desireId, signal, isAborted } = options;
  const res = await apiFetch(`/api/agency/plans?desireId=${encodeURIComponent(desireId)}`, { signal });
  const data = await readJsonSafe<{ versions?: string[]; error?: string }>(res);
  if (isAborted()) return null;
  if (!res.ok || !data) throw new Error(data?.error || `Failed to load plans (${res.status})`);
  return data.versions || [];
}

export async function fetchPlanVersionRequest(options: {
  apiFetch: ApiFetchFn;
  readJsonSafe: ReadJsonSafeFn;
  desireId: string;
  version: number;
  signal: AbortSignal;
  isAborted: () => boolean;
}): Promise<{ plan: DesirePlan | null } | null> {
  const { apiFetch, readJsonSafe, desireId, version, signal, isAborted } = options;
  const res = await apiFetch(
    `/api/agency/plans?desireId=${encodeURIComponent(desireId)}&version=${version}`,
    { signal },
  );
  const data = await readJsonSafe<{ plan?: DesirePlan | null; error?: string }>(res);
  if (isAborted()) return null;
  if (!res.ok || !data) throw new Error(data?.error || `Failed to load plan version (${res.status})`);
  return { plan: data.plan ?? null };
}

export async function fetchExecutionDataRequest(options: {
  apiFetch: ApiFetchFn;
  readJsonSafe: ReadJsonSafeFn;
  desireId: string;
  signal: AbortSignal;
  isAborted: () => boolean;
}): Promise<any[] | null> {
  const { apiFetch, readJsonSafe, desireId, signal, isAborted } = options;
  const res = await apiFetch(`/api/agency/desires/${encodeURIComponent(desireId)}/executions`, { signal });
  const data = await readJsonSafe<{ executions?: any[]; error?: string }>(res);
  if (isAborted()) return null;
  if (!res.ok || !data) throw new Error(data?.error || `Failed to load executions (${res.status})`);
  return data.executions || [];
}
