import type {
  ApiFetchFn,
  ProfileStorageSummary,
  ReadJsonFn,
  RemoteSyncConfig,
  RemoteSyncProgress,
  ServerInfo,
  SpeechOutputState,
  StorageDeviceOption,
} from './types';

export async function postVoiceServiceControl(params: {
  apiFetch: ApiFetchFn;
  readJson: ReadJsonFn;
  server: ServerInfo;
  body: Record<string, unknown>;
  failureVerb: string;
}): Promise<{ ok: boolean; errorMsg?: string }> {
  const response = await params.apiFetch(params.server.endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(params.body),
  });
  const data = await params.readJson(response);
  if (!response.ok || !data?.success) {
    return {
      ok: false,
      errorMsg: `Failed to ${params.failureVerb}: ${data?.error || data?.message || `HTTP ${response.status}`}`,
    };
  }
  return { ok: true };
}

export type QuickVoiceProvider = 'kokoro' | 'kiolec' | 'piper';
export type QuickVoiceInnerProvider = 'same' | QuickVoiceProvider;

export function allVoiceLanesUseKiolec(
  provider: QuickVoiceProvider,
  innerProvider: QuickVoiceInnerProvider = 'same',
  featureProviders?: Record<string, string>,
): boolean {
  const effectiveInner = innerProvider === 'same' ? provider : innerProvider;
  if (provider !== 'kiolec' || effectiveInner !== 'kiolec') return false;
  if (featureProviders) {
    for (const val of Object.values(featureProviders)) {
      if (val === 'kokoro' || val === 'piper') return false;
    }
  }
  return true;
}

export function anyVoiceLaneUsesKokoro(
  provider: QuickVoiceProvider,
  innerProvider: QuickVoiceInnerProvider = 'same',
  featureProviders?: Record<string, string>,
): boolean {
  const effectiveInner = innerProvider === 'same' ? provider : innerProvider;
  if (provider === 'kokoro' || effectiveInner === 'kokoro') return true;
  if (featureProviders) {
    for (const val of Object.values(featureProviders)) {
      if (val === 'kokoro') return true;
    }
  }
  return false;
}

export function anyVoiceLaneUsesKiolec(
  provider: QuickVoiceProvider,
  innerProvider: QuickVoiceInnerProvider = 'same',
  featureProviders?: Record<string, string>,
): boolean {
  const effectiveInner = innerProvider === 'same' ? provider : innerProvider;
  if (provider === 'kiolec' || effectiveInner === 'kiolec') return true;
  if (featureProviders) {
    for (const val of Object.values(featureProviders)) {
      if (val === 'kiolec') return true;
    }
  }
  return false;
}

export async function fetchVoicePreferencesData(params: {
  apiFetch: ApiFetchFn;
  readJson: ReadJsonFn;
  signal: AbortSignal;
  speechOutputState: (data: any) => SpeechOutputState;
  applyAssistantSpeechPreference?: (data: any) => void;
}): Promise<{
  target: SpeechOutputState;
  provider?: QuickVoiceProvider;
  innerProvider?: QuickVoiceInnerProvider;
  featureProviders?: Record<string, string>;
} | null> {
  const response = await params.apiFetch('/api/voice-settings', { signal: params.signal });
  if (!response.ok) return null;
  const data = await params.readJson(response);
  if (params.signal.aborted || !data || typeof data !== 'object') return null;
  const target = params.speechOutputState(data);
  const rawProvider = data.provider ?? data.tts?.provider;
  const provider: QuickVoiceProvider | undefined =
    rawProvider === 'kokoro' || rawProvider === 'kiolec' || rawProvider === 'piper' ? rawProvider : undefined;
  const rawInner = data.innerProvider ?? data.tts?.innerProvider;
  const innerProvider: QuickVoiceInnerProvider | undefined =
    rawInner === 'same' || rawInner === 'kokoro' || rawInner === 'kiolec' || rawInner === 'piper' ? rawInner : undefined;
  const rawFeatures = data.featureProviders ?? data.tts?.featureProviders;
  const featureProviders = rawFeatures && typeof rawFeatures === 'object' ? { ...rawFeatures } : undefined;
  if (typeof params.applyAssistantSpeechPreference === 'function') {
    params.applyAssistantSpeechPreference(data);
  }
  return { target, provider, innerProvider, featureProviders };
}

export async function persistVoiceQuickPreference(params: {
  apiFetch: ApiFetchFn;
  patch: { outputTarget?: SpeechOutputState; provider?: QuickVoiceProvider; innerProvider?: QuickVoiceInnerProvider };
  previousTarget: SpeechOutputState;
  speechOutputSettings: (target: SpeechOutputState) => Record<string, unknown>;
  applyAssistantSpeechPreference?: (settings: Record<string, unknown>) => void;
  ttsApi?: {
    interruptPlayback?: (reason?: 'disabled') => void;
    refreshVoiceSettings?: (patch: { provider?: QuickVoiceProvider; innerProvider?: QuickVoiceInnerProvider }) => void;
  } | null;
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
}): Promise<{ ok: boolean; payload: Record<string, unknown> }> {
  const { apiFetch, patch, previousTarget, speechOutputSettings, applyAssistantSpeechPreference, ttsApi, storage } = params;
  const payload: Record<string, unknown> = {};
  if (patch.outputTarget) Object.assign(payload, speechOutputSettings(patch.outputTarget));
  if (patch.provider) payload.provider = patch.provider;
  if (patch.innerProvider) payload.innerProvider = patch.innerProvider;

  const response = await apiFetch('/api/voice-settings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) return { ok: false, payload };

  if (patch.outputTarget) {
    try {
      const store = storage ?? (typeof localStorage !== 'undefined' ? localStorage : null);
      if (store) {
        const raw = store.getItem('chatPrefs');
        const prefs = raw ? JSON.parse(raw) : {};
        delete prefs.ttsEnabled;
        prefs.speechDisabled = patch.outputTarget === 'off';
        store.setItem('chatPrefs', JSON.stringify(prefs));
      }
    } catch {}
    if (patch.outputTarget === 'off' || (previousTarget === 'browser' && patch.outputTarget === 'body-control')) {
      ttsApi?.interruptPlayback?.('disabled');
      await apiFetch('/api/tts-queue-interrupt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'speech-disabled' }),
      }).catch(() => {});
    } else if (previousTarget === 'body-control' && patch.outputTarget === 'browser') {
      await apiFetch('/api/tts-queue-interrupt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: 'manual-stop' }),
      }).catch(() => {});
    }
  }
  if (patch.provider || patch.innerProvider) {
    ttsApi?.refreshVoiceSettings?.({
      ...(patch.provider ? { provider: patch.provider } : {}),
      ...(patch.innerProvider ? { innerProvider: patch.innerProvider } : {}),
    });
  }
  if (typeof applyAssistantSpeechPreference === 'function') applyAssistantSpeechPreference(payload);
  return { ok: true, payload };
}

export async function fetchProfileStorageSnapshot(params: {
  apiFetch: ApiFetchFn;
  readJson: ReadJsonFn;
  getRemoteSyncConfig: (opts: { signal: AbortSignal }) => Promise<RemoteSyncConfig>;
  signal: AbortSignal;
}): Promise<{
  profileStorage?: ProfileStorageSummary;
  storageDevices?: StorageDeviceOption[];
  syncConfig?: RemoteSyncConfig;
}> {
  const { apiFetch, readJson, getRemoteSyncConfig, signal } = params;
  const [pathRes, devRes, syncRes] = await Promise.allSettled([
    apiFetch('/api/profile-path', { signal }),
    apiFetch('/api/profile-path/devices', { signal }),
    getRemoteSyncConfig({ signal }),
  ]);
  const out: {
    profileStorage?: ProfileStorageSummary;
    storageDevices?: StorageDeviceOption[];
    syncConfig?: RemoteSyncConfig;
  } = {};
  if (signal.aborted) return out;
  if (pathRes.status === 'fulfilled' && pathRes.value.ok) {
    const pathData = await readJson(pathRes.value);
    if (!signal.aborted && pathData) out.profileStorage = pathData;
  }
  if (devRes.status === 'fulfilled' && devRes.value.ok) {
    const devData = await readJson(devRes.value);
    if (!signal.aborted && devData) out.storageDevices = devData.devices || [];
  }
  if (syncRes.status === 'fulfilled' && !signal.aborted) out.syncConfig = syncRes.value;
  return out;
}

export async function switchProfileLocationRequest(
  apiFetch: ApiFetchFn,
  readJson: ReadJsonFn,
  targetPath: string,
): Promise<string> {
  if (targetPath === '__default__') {
    const response = await apiFetch('/api/profile-path', { method: 'DELETE' });
    const data = await readJson(response);
    if (!response.ok || !data?.success) {
      throw new Error(data?.error || `Failed to reset to default profile path (HTTP ${response.status})`);
    }
    return 'Switched to default local profile storage.';
  }
  const response = await apiFetch('/api/profile-path', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ path: targetPath, type: 'external' }),
  });
  const data = await readJson(response);
  if (!response.ok || !data?.success) {
    throw new Error(data?.error || `Failed to switch profile storage location (HTTP ${response.status})`);
  }
  return `Switched profile storage to ${targetPath}.`;
}

export async function runProfileSyncRequest(params: {
  runProfileSyncAgent: (
    args: string[],
    onProgress: (progress: RemoteSyncProgress) => void,
    options: { signal: AbortSignal },
  ) => Promise<{ success: boolean; error?: string }>;
  signal: AbortSignal;
  onProgress: (message: string) => void;
}): Promise<string> {
  const result = await params.runProfileSyncAgent(
    [],
    (progress: RemoteSyncProgress) => params.onProgress(progress.message),
    { signal: params.signal },
  );
  if (!result.success) throw new Error(result.error || 'Profile Sync failed');
  return 'Memories & Persona synced with remote server.';
}
