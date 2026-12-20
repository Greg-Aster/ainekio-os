import { MODEL_ROLE_OPTIONS } from '@metahuman/core/model-roles';
import type {
  BaseModelChoice,
  buildModelRoleSections,
  ModelInventoryEntry as AvailableModel,
  ModelRolePresentation,
  WorkflowModelSummary,
} from '../../lib/client/model-role-presentation';
import type { RemoteSyncConfig, RemoteSyncProgress } from '../../lib/client/profile-sync';
import type { SpeechOutputState } from '../../lib/client/assistant-speech-preference';

export type ModelRoleSection = ReturnType<typeof buildModelRoleSections>[number];

export type {
  AvailableModel,
  BaseModelChoice,
  ModelRolePresentation,
  RemoteSyncConfig,
  RemoteSyncProgress,
  SpeechOutputState,
  WorkflowModelSummary,
};

export interface ServerInfo {
  name: string;
  displayName: string;
  endpoint: string;
  status: 'running' | 'stopped' | 'unknown';
  healthy: boolean;
  installed: boolean;
  details?: any;
}

export interface LLMBackendInfo {
  llamaCpp: { configured: boolean; running: boolean; model?: string; endpoint: string; error?: string };
  activeBackend: 'llama-cpp' | 'auto' | 'ollama' | 'remote';
  resolvedBackend?: string;
  remote?: {
    provider?: string;
    serverUrl?: string;
    model?: string;
  };
  ollama: {
    installed: boolean;
    running: boolean;
    model?: string;
    endpoint: string;
  };
}

export interface BigBrotherInfo {
  running: boolean;
  sessionOpen: boolean;
  healthy: boolean;
  provider?: string;
  phase: string;
}

export interface EventBusInfo {
  running: boolean;
  healthy: boolean;
  endpoint: string;
  eventCount?: number;
  subscribers?: number;
}

export interface ProfileStorageSummary {
  currentPath: string;
  defaultPath: string;
  usingCustomPath: boolean;
  usingFallback: boolean;
  storageType: string;
  isEncrypted?: boolean;
  encryptionType?: string;
}

export interface StorageDeviceOption {
  id: string;
  path: string;
  type: string;
  label: string;
  mounted: boolean;
  writable: boolean;
  freeSpaceFormatted: string;
  suggestedPath: string;
}

export type ModelRoleInfo = {
  modelId?: string;
  provider?: string;
  model?: string;
  capabilities?: string[];
  adapters?: string[];
  baseModel?: string | null;
  temperature?: number;
  error?: string;
  needsConfig?: boolean;
  unavailableReason?: string;
};

export interface ModelCategories {
  local: AvailableModel[];
  remote: AvailableModel[];
  bigBrother: AvailableModel[];
}

export type ModelConfigurationMode = 'dual' | 'agent' | 'emulation' | 'environment';

export type ModelPresetId = 'local' | 'local-35b' | 'local-9b' | 'hybrid' | 'bb-codex' | 'bb-gemini';

export type BigBrotherCliProvider = 'qwen-code' | 'codex' | 'claude-code' | 'gemini';

export type DefaultBackendTarget = 'llama-cpp' | 'ollama' | 'auto' | 'remote';

export interface BackendAvailability {
  llamaCpp: { available: boolean; running: boolean; active: boolean; model?: string };
  ollama: { available: boolean; running: boolean; active: boolean; model?: string };
  runpod: { available: boolean; configured: boolean; active: boolean };
  bigBrother: { available: boolean; enabled: boolean; provider?: string };
  remoteServer: { available: boolean; configured: boolean; serverUrl?: string; connected?: boolean };
}

export type ApiFetchFn = (endpoint: string, init?: RequestInit) => Promise<Response>;
export type ReadJsonFn = <T = any>(response: Response) => Promise<T | null>;

export const MODEL_CONFIGURATION_MODES: Array<{
  id: ModelConfigurationMode;
  label: string;
}> = [
  { id: 'dual', label: 'Dual' },
  { id: 'agent', label: 'Agent work' },
  { id: 'emulation', label: 'Emulation' },
  { id: 'environment', label: 'Environment' },
];

export const CONFIGURABLE_MODEL_ROLES: string[] = MODEL_ROLE_OPTIONS.map(option => option.value);

export const STATUS_FETCH_TIMEOUT_MS = 15000;

export const SERVER_CONFIGS: Array<Pick<ServerInfo, 'name' | 'displayName' | 'endpoint'>> = [
  { name: 'whisper', displayName: 'Whisper STT', endpoint: '/api/whisper-server' },
  { name: 'kokoro', displayName: 'Kokoro TTS', endpoint: '/api/kokoro-server' },
];

export function createInitialBackendAvailability(): BackendAvailability {
  return {
    llamaCpp: { available: false, running: false, active: false },
    ollama: { available: false, running: false, active: false },
    runpod: { available: false, configured: false, active: false },
    bigBrother: { available: false, enabled: false },
    remoteServer: { available: false, configured: false, connected: false },
  };
}
