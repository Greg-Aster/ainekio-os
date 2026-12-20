import {
  MODEL_CONFIGURATION_MODES,
  SERVER_CONFIGS,
  STATUS_FETCH_TIMEOUT_MS,
  type ApiFetchFn,
  type AvailableModel,
  type BackendAvailability,
  type BigBrotherCliProvider,
  type BigBrotherInfo,
  type DefaultBackendTarget,
  type EventBusInfo,
  type LLMBackendInfo,
  type ModelConfigurationMode,
  type ReadJsonFn,
  type ServerInfo,
} from './types';

export function readJsonWithFallback<T = any>(
  response: Response,
  readJsonSafe?: <R = any>(res: Response) => Promise<R | null>,
): Promise<T | null> {
  return typeof readJsonSafe === 'function'
    ? readJsonSafe<T>(response)
    : response.json().catch(() => null);
}

export function normalizeServerState(data: any): Pick<ServerInfo, 'status' | 'healthy'> {
  const readiness = typeof data?.readiness === 'string' ? data.readiness : '';
  const healthy = data?.healthy === true || readiness === 'ready';
  const running = data?.running === true || healthy || readiness === 'loading';
  return { status: running ? 'running' : 'stopped', healthy };
}

export function getStatusIcon(server: ServerInfo): string {
  if (server.status === 'unknown') return '⚪';
  if (!server.installed) return '⚠️';
  if (server.status === 'running' && server.healthy) return '🟢';
  if (server.status === 'running' && !server.healthy) return '🟡';
  if (server.status === 'stopped') return '🔴';
  return '⚪';
}

export function getStatusText(server: ServerInfo): string {
  if (server.status === 'unknown') return 'Unknown';
  if (!server.installed) return 'Not Installed';
  if (server.details?.readiness === 'loading') return 'Starting...';
  if (server.details?.readiness === 'error') return 'Error';
  if (server.status === 'running' && server.healthy) return 'Running';
  if (server.status === 'running' && !server.healthy) return 'Unhealthy';
  if (server.status === 'stopped') return 'Stopped';
  return 'Unknown';
}

export function getRemoteServerTooltip(
  ba: BackendAvailability['remoteServer'],
  pending: boolean,
  error: string,
  models: AvailableModel[],
): string {
  if (!ba.configured) return 'Remote Server: Not configured - Configure in Settings → Backend';
  if (ba.connected) {
    const remoteModels = models.filter(m => m.provider === 'remote-server');
    const modelInfo = remoteModels.length > 0 ? ` (${remoteModels.map(m => m.model).join(', ')})` : '';
    return `Remote Server: Connected${modelInfo}\n${ba.serverUrl}`;
  }
  return pending
    ? `Remote Server: Testing connection\n${ba.serverUrl}`
    : `Remote Server: Unreachable${error ? ` (${error})` : ''}\n${ba.serverUrl}`;
}

export function isModelConfigurationMode(value: string): value is ModelConfigurationMode {
  return MODEL_CONFIGURATION_MODES.some(mode => mode.id === value);
}

export async function fetchStatusEndpointWithTimeout(
  apiFetch: ApiFetchFn,
  endpoint: string,
  parentSignal?: AbortSignal,
  timeoutMs: number = STATUS_FETCH_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parentSignal?.reason);
  if (parentSignal) {
    if (parentSignal.aborted) controller.abort(parentSignal.reason);
    else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  const timeout = setTimeout(
    () => controller.abort(new DOMException(`Status request exceeded ${timeoutMs}ms`, 'TimeoutError')),
    timeoutMs,
  );
  try {
    return await apiFetch(endpoint, { signal: controller.signal });
  } finally {
    clearTimeout(timeout);
    parentSignal?.removeEventListener('abort', onParentAbort);
  }
}

export function reportStatusFetchFailure(label: string, error: unknown): string {
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
    console.debug(`[ServerStatus] ${label} status request timed out`);
  } else {
    console.error(`Failed to fetch ${label} status:`, error);
  }
  return `${label}: ${error instanceof Error ? error.message : String(error)}`;
}

export async function fetchVoiceServiceStatusItem(params: {
  server: Pick<ServerInfo, 'name' | 'displayName' | 'endpoint'>;
  apiFetch: ApiFetchFn;
  readJson: ReadJsonFn;
  signal?: AbortSignal;
  isClosed?: () => boolean;
  onRemoteUrl?: (name: string, remoteUrl: string) => void;
}): Promise<ServerInfo> {
  const { server, apiFetch, readJson, signal, isClosed, onRemoteUrl } = params;
  const { name, displayName, endpoint } = server;
  try {
    const response = await fetchStatusEndpointWithTimeout(apiFetch, endpoint, signal);
    const data = await readJson(response);
    if (!response.ok || !data || typeof data !== 'object') {
      throw new Error(data?.error || `Status request failed (${response.status})`);
    }
    if (!signal?.aborted && !isClosed?.() && typeof data.remoteUrl === 'string') {
      onRemoteUrl?.(name, data.remoteUrl);
    }
    return { name, displayName, endpoint, ...normalizeServerState(data), installed: data.installed, details: data };
  } catch (error) {
    if (!signal?.aborted) reportStatusFetchFailure(displayName, error);
    return {
      name, displayName, endpoint, status: 'unknown', healthy: false, installed: false,
      details: { error: error instanceof Error ? error.message : String(error) },
    };
  }
}

export async function fetchServerStatusBatch(params: {
  apiFetch: ApiFetchFn;
  readJson: ReadJsonFn;
  signal: AbortSignal;
  ownerAccess: boolean;
  isClosed: () => boolean;
  serverConfigs?: Array<Pick<ServerInfo, 'name' | 'displayName' | 'endpoint'>>;
  onRemoteUrl?: (name: string, remoteUrl: string) => void;
  onLlmBackend: (value: LLMBackendInfo) => void;
  onBigBrother: (value: BigBrotherInfo | null) => void;
  onEventBus: (value: EventBusInfo | null) => void;
}): Promise<{ servers: ServerInfo[]; errors: Record<string, string> }> {
  const {
    apiFetch, readJson, signal, ownerAccess, isClosed,
    serverConfigs = SERVER_CONFIGS, onRemoteUrl, onLlmBackend, onBigBrother, onEventBus,
  } = params;
  const errors: Record<string, string> = {};

  const [, , , voiceResults] = await Promise.all([
    (async () => {
      try {
        const llmResponse = await fetchStatusEndpointWithTimeout(apiFetch, '/api/llm-backend/status', signal);
        const data = await readJson(llmResponse);
        if (signal.aborted || isClosed()) return;
        if (llmResponse.ok && data && typeof data === 'object') {
          onLlmBackend({
            activeBackend: data.config.activeBackend,
            resolvedBackend: data.active?.resolvedBackend,
            remote: data.config.remote,
            llamaCpp: { ...data.available.llamaCpp, endpoint: data.config.llamaCpp.endpoint },
            ollama: {
              installed: data.available.ollama.installed,
              running: data.available.ollama.running,
              model: data.available.ollama.model,
              endpoint: data.config.ollama.endpoint,
            },
          });
        } else throw new Error(data?.error || `Status request failed (${llmResponse.status})`);
      } catch (error) {
        if (signal.aborted || isClosed()) return;
        errors['LLM backend'] = reportStatusFetchFailure('LLM backend', error);
      }
    })(),
    (async () => {
      if (!ownerAccess) { onBigBrother(null); return; }
      try {
        const bigBrotherResponse = await fetchStatusEndpointWithTimeout(apiFetch, '/api/big-brother-status', signal);
        const data = await readJson(bigBrotherResponse);
        if (signal.aborted || isClosed()) return;
        if (bigBrotherResponse.ok && data && typeof data === 'object') {
          onBigBrother({
            running: data.running, sessionOpen: data.sessionOpen, healthy: data.healthy,
            provider: data.provider, phase: data.phase,
          });
        } else throw new Error(data?.error || `Status request failed (${bigBrotherResponse.status})`);
      } catch (error) {
        if (signal.aborted || isClosed()) return;
        errors['Big Brother'] = reportStatusFetchFailure('Big Brother', error);
        onBigBrother(null);
      }
    })(),
    (async () => {
      if (!ownerAccess) { onEventBus(null); return; }
      try {
        const eventBusResponse = await fetchStatusEndpointWithTimeout(apiFetch, '/api/event-bus-status', signal);
        const data = await readJson(eventBusResponse);
        if (signal.aborted || isClosed()) return;
        if (eventBusResponse.ok && data && typeof data === 'object') {
          onEventBus({
            running: data.running, healthy: data.healthy, endpoint: data.endpoint,
            eventCount: data.eventCount, subscribers: data.subscribers,
          });
        } else throw new Error(data?.error || `Status request failed (${eventBusResponse.status})`);
      } catch (error) {
        if (signal.aborted || isClosed()) return;
        errors['Event Bus'] = reportStatusFetchFailure('Event Bus', error);
        onEventBus(null);
      }
    })(),
    Promise.all(serverConfigs.map(server => fetchVoiceServiceStatusItem({ server, apiFetch, readJson, signal, isClosed, onRemoteUrl }))),
  ]);

  return { servers: voiceResults, errors };
}

export async function testRemoteNodeRequest(params: {
  apiFetch: ApiFetchFn;
  readJson: ReadJsonFn;
  serverUrl: string;
  username?: string;
  password?: string;
}): Promise<{ latencyMs: number | null; notice: string }> {
  const payload: Record<string, any> = { serverUrl: params.serverUrl };
  if (params.username && params.password) {
    payload.username = params.username;
    payload.password = params.password;
  }
  const res = await params.apiFetch('/api/remote-server/test', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  const data = await params.readJson(res);
  if (!res.ok || !data?.success) throw new Error(data?.authError || data?.error || `Remote node test failed (${res.status})`);
  const latencyMs = typeof data.latencyMs === 'number' ? data.latencyMs : null;
  const modelCount = Array.isArray(data.models) ? data.models.length : 0;
  return {
    latencyMs,
    notice: `Reachable (${latencyMs ?? 0}ms)${modelCount ? ` · ${modelCount} model(s)` : ''}${data.needsAuth ? ' · Auth required to connect' : ''}`,
  };
}

export async function connectRemoteNodeRequest(params: {
  apiFetch: ApiFetchFn;
  readJson: ReadJsonFn;
  serverUrl: string;
  saveCredentials: boolean;
  username?: string;
  password?: string;
}): Promise<{ serverUrl: string; latencyMs: number | null }> {
  const payload: Record<string, any> = { serverUrl: params.serverUrl, saveCredentials: params.saveCredentials };
  if (params.username && params.password) {
    payload.username = params.username;
    payload.password = params.password;
  }
  const res = await params.apiFetch('/api/remote-server/connect', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
  });
  const data = await params.readJson(res);
  if (!res.ok || !data?.success) throw new Error(data?.error || `Failed to connect to remote node (${res.status})`);
  return { serverUrl: data.serverUrl || params.serverUrl, latencyMs: typeof data.latencyMs === 'number' ? data.latencyMs : null };
}

export async function disconnectRemoteNodeRequest(apiFetch: ApiFetchFn, readJson: ReadJsonFn): Promise<void> {
  const res = await apiFetch('/api/remote-server/disconnect', { method: 'DELETE' });
  const data = await readJson(res);
  if (!res.ok || !data?.success) throw new Error(data?.error || `Failed to disconnect remote node (${res.status})`);
}

export async function checkRemoteServerHealthRequest(params: {
  apiFetch: ApiFetchFn;
  readJson: ReadJsonFn;
  serverUrl: string;
  signal: AbortSignal;
}): Promise<{ connected: boolean; error: string }> {
  const res = await params.apiFetch(`/api/remote-server/health?serverUrl=${encodeURIComponent(params.serverUrl)}`, {
    signal: params.signal,
  });
  const data = await params.readJson(res);
  const connected = res.ok && Boolean(data?.healthy);
  return {
    connected,
    error: connected ? '' : data?.error || `Remote server health check failed (${res.status})`,
  };
}

export async function switchDefaultBackendRequest(
  apiFetch: ApiFetchFn,
  readJson: ReadJsonFn,
  target: DefaultBackendTarget,
): Promise<string> {
  const updates: Record<string, any> = { activeBackend: target };
  if (target === 'llama-cpp') updates.preferredLocalBackend = 'llama-cpp';
  else if (target === 'ollama') { updates.preferredLocalBackend = 'ollama'; updates.ollama = { autoStart: true }; }
  else if (target === 'remote') updates.remote = { provider: 'server' };
  const response = await apiFetch('/api/llm-backend/config', {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(updates),
  });
  const data = await readJson(response);
  if (!response.ok || !data?.success) throw new Error(data?.error || `Failed to switch default backend (HTTP ${response.status})`);
  const label = target === 'llama-cpp' ? 'llama.cpp' : target === 'ollama' ? 'Ollama' : target === 'remote' ? 'Remote Server' : 'Auto';
  return `Default backend switched to ${label}.`;
}

export async function switchBigBrotherProviderRequest(
  apiFetch: ApiFetchFn,
  readJson: ReadJsonFn,
  provider: BigBrotherCliProvider,
): Promise<string> {
  const response = await apiFetch('/api/big-brother-config', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true, provider }),
  });
  const data = await readJson(response);
  if (!response.ok || !data?.success) throw new Error(data?.error || `Failed to update Big Brother provider (${response.status})`);
  return `Big Brother provider set to ${provider}.`;
}
