import { writable, get } from 'svelte/store';
import { apiFetch } from './api-config';
import { currentUserStore, type CurrentUser } from '../../stores/navigation';

const CHAT_PREFS_STORAGE_KEY = 'chatPrefs';

/**
 * Generate a UUID/client ID safely in both secure (HTTPS/localhost) and
 * non-HTTPS LAN HTTP browser contexts where crypto.randomUUID may be absent.
 */
export function createClientId(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj && typeof cryptoObj.randomUUID === 'function') {
    return cryptoObj.randomUUID();
  }
  if (cryptoObj && typeof cryptoObj.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    cryptoObj.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function assistantSpeechEnabledFromPrefs(prefs: unknown): boolean {
  return !(
    prefs
    && typeof prefs === 'object'
    && 'speechDisabled' in prefs
    && (prefs as { speechDisabled?: unknown }).speechDisabled === true
  );
}

export type SpeechOutputState = 'off' | 'browser' | 'body-control';
export type ClientTTSProvider = 'piper' | 'kokoro' | 'kiolec';
export type ClientTTSInnerProvider = 'same' | ClientTTSProvider;

export interface VoiceSettingsSpeechPayload {
  speechDisabled?: boolean;
  outputTarget?: string;
  provider?: string;
  innerProvider?: string;
  tts?: {
    speechDisabled?: boolean;
    outputTarget?: string;
    provider?: string;
    innerProvider?: string;
  };
}

export interface AssistantSpeechPreference {
  loaded: boolean;
  userKey: string | null;
  speechDisabled: boolean;
  outputTarget: 'local' | 'robot';
  speechOutput: SpeechOutputState;
  provider?: ClientTTSProvider;
  innerProvider?: ClientTTSInnerProvider;
}

const DEFAULT_PREFERENCE: AssistantSpeechPreference = {
  loaded: false,
  userKey: null,
  speechDisabled: false,
  outputTarget: 'local',
  speechOutput: 'browser',
};

const speechPreferenceStore = writable<AssistantSpeechPreference>({ ...DEFAULT_PREFERENCE });
let syncSequence = 0;
let activeSyncController: AbortController | null = null;
let inFlightSync: Promise<AssistantSpeechPreference | null> | null = null;

export const assistantSpeechPreference = {
  subscribe: speechPreferenceStore.subscribe,
};

export function getAssistantSpeechPreference(): AssistantSpeechPreference {
  return get(speechPreferenceStore);
}

export function userKeyForSpeechPreference(
  user: Pick<CurrentUser, 'id' | 'username' | 'role' | 'metadata'> | null | undefined,
): string | null {
  if (!user) return null;
  const profile = user.metadata?.activeProfile || user.metadata?.sourceProfile || '';
  return `${user.id || ''}:${user.username || ''}:${profile}:${user.role || ''}`;
}

export function speechOutputState(settings: VoiceSettingsSpeechPayload): SpeechOutputState {
  const disabled = settings.speechDisabled ?? settings.tts?.speechDisabled;
  const target = settings.outputTarget ?? settings.tts?.outputTarget;
  return disabled === true ? 'off' : target === 'robot' ? 'body-control' : 'browser';
}

export function nextSpeechOutputState(current: SpeechOutputState): SpeechOutputState {
  return current === 'off' ? 'browser' : current === 'browser' ? 'body-control' : 'off';
}

export function speechOutputSettings(state: SpeechOutputState): { speechDisabled: boolean; outputTarget?: 'local' | 'robot' } {
  return state === 'off' ? { speechDisabled: true } : {
    speechDisabled: false,
    outputTarget: state === 'browser' ? 'local' : 'robot',
  };
}

function normalizeProvider(value: unknown): ClientTTSProvider | undefined {
  return value === 'piper' || value === 'kokoro' || value === 'kiolec' ? value : undefined;
}

function normalizeInnerProvider(value: unknown): ClientTTSInnerProvider | undefined {
  return value === 'same' || value === 'piper' || value === 'kokoro' || value === 'kiolec'
    ? value
    : undefined;
}

export function resolveEffectiveSpeechProvider(
  pref: { provider?: ClientTTSProvider; innerProvider?: ClientTTSInnerProvider },
  mode: 'conversation' | 'inner' = 'conversation',
): ClientTTSProvider | undefined {
  if (mode === 'inner' && pref.innerProvider && pref.innerProvider !== 'same') {
    return pref.innerProvider;
  }
  return pref.provider;
}

function computeNextPreference(
  current: AssistantSpeechPreference,
  settings: VoiceSettingsSpeechPayload,
  userKey?: string | null,
): AssistantSpeechPreference {
  const rawDisabled = settings.speechDisabled ?? settings.tts?.speechDisabled;
  const rawTarget = settings.outputTarget ?? settings.tts?.outputTarget;
  const rawProvider = settings.provider ?? settings.tts?.provider;
  const rawInnerProvider = settings.innerProvider ?? settings.tts?.innerProvider;

  const speechDisabled = typeof rawDisabled === 'boolean' ? rawDisabled : current.speechDisabled;
  const outputTarget: 'local' | 'robot' = rawTarget === 'robot'
    ? 'robot'
    : rawTarget === 'local'
      ? 'local'
      : current.outputTarget;
  const provider = normalizeProvider(rawProvider) ?? current.provider;
  const innerProvider = normalizeInnerProvider(rawInnerProvider) ?? current.innerProvider;

  return {
    loaded: true,
    userKey: userKey !== undefined ? userKey : current.userKey,
    speechDisabled,
    outputTarget,
    speechOutput: speechOutputState({ speechDisabled, outputTarget }),
    ...(provider ? { provider } : {}),
    ...(innerProvider ? { innerProvider } : {}),
  };
}

export function applyAssistantSpeechPreference(
  settings: VoiceSettingsSpeechPayload,
  userKey?: string | null,
): AssistantSpeechPreference {
  syncSequence += 1;
  activeSyncController?.abort();
  activeSyncController = null;
  inFlightSync = null;

  let next!: AssistantSpeechPreference;
  speechPreferenceStore.update((current) => {
    next = computeNextPreference(current, settings, userKey);
    return next;
  });
  return next;
}

export function resetAssistantSpeechPreference(userKey: string | null = null): void {
  syncSequence += 1;
  activeSyncController?.abort();
  activeSyncController = null;
  inFlightSync = null;
  speechPreferenceStore.set({
    ...DEFAULT_PREFERENCE,
    userKey,
  });
}

export async function syncAssistantSpeechPreference(options: {
  fetcher?: (path: string, init?: RequestInit) => Promise<Response>;
  userKey?: string | null;
  signal?: AbortSignal;
} = {}): Promise<AssistantSpeechPreference | null> {
  activeSyncController?.abort();
  const controller = new AbortController();
  activeSyncController = controller;
  const seq = ++syncSequence;

  const forwardAbort = () => controller.abort();
  if (options.signal) {
    if (options.signal.aborted) {
      controller.abort();
      return null;
    }
    options.signal.addEventListener('abort', forwardAbort, { once: true });
  }

  const fetcher = options.fetcher ?? apiFetch;
  const targetUserKey = options.userKey !== undefined
    ? options.userKey
    : get(speechPreferenceStore).userKey;

  const task = (async (): Promise<AssistantSpeechPreference | null> => {
    try {
      const response = await fetcher('/api/voice-settings', {
        cache: 'no-store',
        signal: controller.signal,
      });
      if (seq !== syncSequence || controller.signal.aborted) return null;

      if (response.status === 401 || response.status === 403) {
        resetAssistantSpeechPreference(null);
        return null;
      }
      if (!response.ok) return null;

      const data = await response.json().catch(() => null);
      if (seq !== syncSequence || controller.signal.aborted) return null;
      if (!data || typeof data !== 'object') return null;

      let next!: AssistantSpeechPreference;
      speechPreferenceStore.update((current) => {
        next = computeNextPreference(current, data as VoiceSettingsSpeechPayload, targetUserKey);
        return next;
      });
      return next;
    } catch {
      return null;
    } finally {
      options.signal?.removeEventListener('abort', forwardAbort);
      if (activeSyncController === controller) activeSyncController = null;
    }
  })();

  inFlightSync = task;
  try {
    return await task;
  } finally {
    if (inFlightSync === task) inFlightSync = null;
  }
}

export async function ensureAssistantSpeechPreferenceLoaded(options: {
  fetcher?: (path: string, init?: RequestInit) => Promise<Response>;
  userKey?: string | null;
} = {}): Promise<AssistantSpeechPreference | null> {
  const current = get(speechPreferenceStore);
  if (options.userKey !== undefined && current.userKey !== options.userKey) {
    resetAssistantSpeechPreference(options.userKey);
    if (options.userKey === null) return null;
    return syncAssistantSpeechPreference(options);
  }
  if (current.loaded) return current;
  if (inFlightSync) return inFlightSync;
  return syncAssistantSpeechPreference(options);
}

/**
 * When called with an explicit Storage argument, inspects that storage object
 * (legacy/test helper). When called with no arguments, reads the server-synced
 * per-user speech preference store rather than cross-profile localStorage.
 */
export function readAssistantSpeechEnabled(
  storage?: Pick<Storage, 'getItem'>,
): boolean {
  if (storage) {
    try {
      const raw = storage.getItem(CHAT_PREFS_STORAGE_KEY);
      return raw ? assistantSpeechEnabledFromPrefs(JSON.parse(raw)) : true;
    } catch {
      return true;
    }
  }
  const state = get(speechPreferenceStore);
  return state.speechDisabled !== true && state.outputTarget !== 'robot';
}

function hasSpeechSettingsDetail(detail: unknown): detail is VoiceSettingsSpeechPayload {
  if (!detail || typeof detail !== 'object') return false;
  return (
    'speechDisabled' in detail
    || 'outputTarget' in detail
    || 'provider' in detail
    || 'innerProvider' in detail
    || 'tts' in detail
  );
}

export function connectAssistantSpeechPreferenceSync(options: {
  fetcher?: (path: string, init?: RequestInit) => Promise<Response>;
  windowTarget?: EventTarget | null;
  userStore?: { subscribe: (run: (value: CurrentUser | null) => void) => () => void };
} = {}): () => void {
  const targetWindow = options.windowTarget !== undefined
    ? options.windowTarget
    : (typeof window !== 'undefined' ? window : null);
  const userStore = options.userStore ?? currentUserStore;
  let activeUserKey: string | null = get(speechPreferenceStore).userKey;
  let initialized = false;

  const unsubscribeUser = userStore.subscribe((user) => {
    const nextUserKey = userKeyForSpeechPreference(user);
    const changed = !initialized || nextUserKey !== activeUserKey;
    initialized = true;
    if (!changed) return;

    activeUserKey = nextUserKey;
    if (nextUserKey === null) {
      resetAssistantSpeechPreference(null);
      return;
    }

    const current = get(speechPreferenceStore);
    if (current.userKey !== nextUserKey) {
      resetAssistantSpeechPreference(nextUserKey);
    }
    void syncAssistantSpeechPreference({
      fetcher: options.fetcher,
      userKey: nextUserKey,
    });
  });

  const handleVoiceSettingsUpdated = (event: Event) => {
    const detail = (event as CustomEvent<unknown> | undefined)?.detail;
    if (hasSpeechSettingsDetail(detail)) {
      applyAssistantSpeechPreference(detail, activeUserKey);
      return;
    }
    if (activeUserKey !== null) {
      void syncAssistantSpeechPreference({
        fetcher: options.fetcher,
        userKey: activeUserKey,
      });
    }
  };

  const handleAuthFailure = () => {
    activeUserKey = null;
    resetAssistantSpeechPreference(null);
  };

  if (targetWindow && typeof targetWindow.addEventListener === 'function') {
    targetWindow.addEventListener('voice-settings-updated', handleVoiceSettingsUpdated);
    targetWindow.addEventListener('mh:api-auth-failure', handleAuthFailure);
  }

  return () => {
    unsubscribeUser();
    if (targetWindow && typeof targetWindow.removeEventListener === 'function') {
      targetWindow.removeEventListener('voice-settings-updated', handleVoiceSettingsUpdated);
      targetWindow.removeEventListener('mh:api-auth-failure', handleAuthFailure);
    }
  };
}
