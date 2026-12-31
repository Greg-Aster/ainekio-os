/**
 * LLM Backend Manager
 *
 * Manages backend selection and status. Externally managed llama.cpp servers keep their own process lifecycle.
 * This is separate from cloud providers (RunPod), which are
 * managed by the Core provider layer.
 *
 * Local backends: Run on the user's machine, toggled in Settings UI
 * Server providers: Cloud services for deployment, controlled by etc/deployment.json
 */

import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';
import { ROOT } from '../storage/path-builder.js';
import type { ModelRole } from './model-roles.js';
import { audit } from '../system/audit.js';
import { getUserContext } from '../storage/context.js';
import { resolveProviderCredentials } from './llm-config.js';
import { safeWriteJSON } from '../storage/safe-file.js';
import {
  DEFAULT_LLAMA_CPP_CONFIG,
  clearLlamaCppCaches,
  getLlamaCppStatus,
  getLoadedLlamaCppContextSize,
  validateLlamaCppConfig,
  type LlamaCppConfig,
} from '../providers/llama-cpp.js';
import { ollama, isRunning as isOllamaRunning, startOllamaService } from './ollama.js';
import {
  listLocalModelArtifacts,
  resolveLocalModelArtifact,
  type LocalModelArtifact,
} from './model-artifacts.js';
import { DEFAULT_OLLAMA_CHAT_MODEL } from './model-defaults.js';
import { getCurrentlyActiveUser, onAuthenticatedSessionChange } from '../auth/sessions.js';

// ============================================================================
// Types
// ============================================================================

/**
 * Backend types:
 * - 'ollama': Managed local LLM backends
 * - 'llama-cpp': An externally managed llama-server
 * - 'remote': Cloud provider (RunPod, Claude, OpenRouter, OpenAI, Gemini, Server)
 * - 'auto': Intelligent selection - prefer local if available, fallback to remote
 */
export type BackendType = 'llama-cpp' | 'ollama' | 'remote' | 'auto';

/** Local backend type (for when using 'auto' or 'remote' with local fallback) */
export type LocalBackendType = 'llama-cpp' | 'ollama';

/** Remote provider types supported */
export type RemoteProviderType = 'claude' | 'runpod' | 'openrouter' | 'openai' | 'gemini' | 'server';

export interface OllamaBackendConfig {
  endpoint: string;
  autoStart: boolean;
  defaultModel: string;
  /** Default context window used when a model/graph does not override it. */
  contextWindow: number;
  /** Default maximum generated tokens used when a model/graph does not override it. */
  maxTokens: number;
  temperature: number;
  topP: number;
  topK: number;
  minP: number;
  repeatPenalty: number;
  /** Null keeps Ollama's normal non-deterministic seed behavior. */
  seed: number | null;
  /** How long Ollama should keep model weights loaded after a request. */
  keepAlive: string;
  /** Enable provider-native reasoning when a model/graph does not override it. */
  enableThinking: boolean;
}

export interface RemoteBackendConfig {
  /** Active remote provider */
  provider: RemoteProviderType;
  /** Remote server URL (for 'server' provider - e.g., Cloudflare tunnel to desktop) */
  serverUrl?: string;
  /** Default model for remote provider */
  model?: string;
}

export interface BackendConfig {
  activeBackend: BackendType;
  llamaCpp: LlamaCppConfig;
  /** Preferred local backend when using 'auto' mode */
  preferredLocalBackend?: LocalBackendType;
  ollama: OllamaBackendConfig;
  /** Remote/cloud provider configuration */
  remote?: RemoteBackendConfig;
}

export interface BackendStatus {
  /** Configured backend type */
  backend: BackendType;
  /** Actual active backend (resolved from 'auto') */
  resolvedBackend: 'llama-cpp' | 'ollama' | 'remote' | 'offline';
  /** Remote provider if using remote */
  remoteProvider?: RemoteProviderType;
  running: boolean;
  model?: string;
  artifact?: LocalModelArtifact;
  artifactError?: string;
  endpoint?: string;
  health: 'healthy' | 'starting' | 'degraded' | 'offline';
  /** Why this backend was selected (for 'auto' mode) */
  reason?: string;
}

export interface AvailableBackends {
  llamaCpp: { configured: boolean; running: boolean; model?: string; error?: string };
  ollama: { installed: boolean; running: boolean; model?: string };
  remote: { configured: boolean; provider?: RemoteProviderType; hasCredentials: boolean };
  sharedArtifacts?: LocalModelArtifact[];
}

// ============================================================================
// Configuration
// ============================================================================

const CONFIG_PATH = path.join(ROOT, 'etc', 'llm-backend.json');

let cachedConfig: BackendConfig | null = null;
let cacheTime = 0;
const CACHE_TTL = 5000; // 5 seconds

function sanitizeRemoteConfig(remote: unknown): RemoteBackendConfig | undefined {
  if (!remote || typeof remote !== 'object' || Array.isArray(remote)) {
    return undefined;
  }
  const record = remote as Record<string, unknown>;
  const sanitized: Partial<RemoteBackendConfig> = {};
  if (typeof record.provider === 'string' && record.provider.trim()) {
    sanitized.provider = record.provider.trim() as RemoteProviderType;
  }
  if (typeof record.serverUrl === 'string' && record.serverUrl.trim()) {
    sanitized.serverUrl = record.serverUrl.trim();
  }
  if (typeof record.model === 'string' && record.model.trim()) {
    sanitized.model = record.model.trim();
  }
  // Explicitly strip any legacy plaintext credentials/sessionId/apiKey fields from global config.
  return Object.keys(sanitized).length > 0 ? (sanitized as RemoteBackendConfig) : undefined;
}

/**
 * Load backend configuration
 */
export function loadBackendConfig(forceFresh = false): BackendConfig {
  const now = Date.now();

  if (!forceFresh && cachedConfig && now - cacheTime < CACHE_TTL) {
    return structuredClone(cachedConfig);
  }

  const defaultConfig: BackendConfig = {
    activeBackend: 'ollama',
    llamaCpp: { ...DEFAULT_LLAMA_CPP_CONFIG },
    ollama: {
      endpoint: 'http://localhost:11434',
      autoStart: false,
      defaultModel: DEFAULT_OLLAMA_CHAT_MODEL,
      contextWindow: 8192,
      maxTokens: 2048,
      temperature: 0.7,
      topP: 0.9,
      topK: 40,
      minP: 0,
      repeatPenalty: 1.1,
      seed: null,
      keepAlive: '5m',
      enableThinking: false,
    },
  };

  try {
    if (fs.existsSync(CONFIG_PATH)) {
      const raw = fs.readFileSync(CONFIG_PATH, 'utf-8');
      const parsed = JSON.parse(raw);
      const sanitizedRemote = sanitizeRemoteConfig(parsed.remote);
      // Deep merge to ensure all default fields are present
      const merged: BackendConfig = {
        ...defaultConfig,
        ...parsed,
        llamaCpp: { ...defaultConfig.llamaCpp, ...parsed.llamaCpp },
        ollama: { ...defaultConfig.ollama, ...parsed.ollama },
      };
      if (sanitizedRemote) {
        merged.remote = sanitizedRemote;
      } else {
        delete merged.remote;
      }
      cachedConfig = merged;
    } else {
      cachedConfig = defaultConfig;
    }
  } catch (error) {
    console.error('[llm-backend] Error loading config:', error);
    cachedConfig = defaultConfig;
  }

  cacheTime = now;
  return structuredClone(cachedConfig!);
}

/**
 * Save backend configuration
 */
export function saveBackendConfig(updates: Partial<BackendConfig>): void {
  const config = loadBackendConfig(true);
  const newConfig: BackendConfig = { ...config, ...updates };

  if (updates.llamaCpp) newConfig.llamaCpp = { ...config.llamaCpp, ...updates.llamaCpp };
  if (updates.llamaCpp || newConfig.activeBackend === 'llama-cpp') validateLlamaCppConfig(newConfig.llamaCpp);

  // Merge nested objects
  if (updates.ollama) {
    newConfig.ollama = { ...config.ollama, ...updates.ollama };
  }
  if (updates.remote !== undefined) {
    const mergedRemote = sanitizeRemoteConfig({ ...config.remote, ...updates.remote });
    if (mergedRemote) {
      newConfig.remote = mergedRemote;
    } else {
      delete newConfig.remote;
    }
  } else if (newConfig.remote !== undefined) {
    const cleaned = sanitizeRemoteConfig(newConfig.remote);
    if (cleaned) {
      newConfig.remote = cleaned;
    } else {
      delete newConfig.remote;
    }
  }

  // Keep the manual backend auto-start preference aligned with selection.
  // Authenticated startup independently resolves the profile's assigned models.
  if (newConfig.activeBackend === 'ollama') {
    newConfig.ollama = { ...newConfig.ollama, autoStart: true };
  } else if (newConfig.activeBackend === 'remote' || newConfig.activeBackend === 'llama-cpp') {
    newConfig.ollama = { ...newConfig.ollama, autoStart: false };
  }

  safeWriteJSON(CONFIG_PATH, newConfig);
  if (updates.llamaCpp) {
    clearLlamaCppCaches();
  }
  cachedConfig = structuredClone(newConfig);
  cacheTime = Date.now();
}

/**
 * Get the currently active backend type
 */
export function getActiveBackend(): BackendType {
  return loadBackendConfig().activeBackend;
}

// ============================================================================
// Status & Detection
// ============================================================================

/**
 * Get status of the active backend
 */
export async function getBackendStatus(): Promise<BackendStatus> {
  return configuredBackendStatus(loadBackendConfig());
}

async function configuredBackendStatus(config: BackendConfig): Promise<BackendStatus> {
  const backend = config.activeBackend;

  // Handle 'auto' mode - resolve to actual backend
  if (backend === 'auto') {
    return resolveAutoBackend(config);
  }

  if (backend === 'llama-cpp') return llamaCppBackendStatus(config);

  // Handle 'remote' mode
  if (backend === 'remote') {
    const remoteConfig = config.remote;
    if (!remoteConfig?.provider) {
      return {
        backend: 'remote',
        resolvedBackend: 'offline',
        running: false,
        health: 'offline',
        reason: 'Remote provider is not configured',
      };
    }
    return {
      backend: 'remote',
      resolvedBackend: 'remote',
      remoteProvider: remoteConfig.provider,
      running: true,
      model: remoteConfig.model,
      endpoint: remoteConfig.provider === 'server' ? remoteConfig.serverUrl : undefined,
      health: 'healthy',
      reason: `Configured for remote provider (${remoteConfig.provider})`,
    };
  }

  if (backend === 'ollama') {
    ollama.setEndpoint(config.ollama.endpoint);
    const running = await isOllamaRunning();
    let model: string | undefined;
    const artifactResolution = resolveLocalModelArtifact(config.ollama.defaultModel, 'ollama');

    if (running) {
      try {
        const result = await ollama.getRunningModels();
        model = result.models[0]?.name;
      } catch { }
    }

    return {
      backend: 'ollama',
      // If not running, resolve to 'offline' so UI shows correct status
      resolvedBackend: running ? 'ollama' : 'offline',
      running,
      model: model || config.ollama.defaultModel,
      artifact: artifactResolution.artifact,
      artifactError: artifactResolution.error,
      endpoint: config.ollama.endpoint,
      health: running ? 'healthy' : 'offline',
      // Provide helpful reason when backend is unavailable
      reason: running ? undefined : 'Ollama server is not running. Configure a different LLM backend in Settings.',
    };
  }

  return { backend, resolvedBackend: 'offline', running: false, health: 'offline',
    reason: `Unsupported backend: ${backend}` };
}

async function llamaCppBackendStatus(config: BackendConfig): Promise<BackendStatus> {
  const status = await getLlamaCppStatus(config.llamaCpp);
  return {
    backend: 'llama-cpp', resolvedBackend: status.running ? 'llama-cpp' : 'offline',
    running: status.running, model: config.llamaCpp.model, endpoint: config.llamaCpp.endpoint,
    health: status.running ? 'healthy' : 'offline', reason: status.error,
  };
}

/**
 * Read-only query for an already-loaded model's live context window (`n_ctx`).
 * Returns `null` without waking unloaded router presets.
 */
export async function getLoadedModelContextSize(
  endpoint: string,
  model: string,
  signal?: AbortSignal,
): Promise<number | null> {
  return getLoadedLlamaCppContextSize(endpoint, model, signal);
}

/**
 * Resolve 'auto' backend to actual backend based on availability
 *
 * Priority:
 * 1. Preferred local backend if running
 * 2. Any local backend if running
 * 3. Remote provider if configured
 * 4. Offline
 */
async function resolveAutoBackend(config: BackendConfig): Promise<BackendStatus> {
  const preferredLocal = config.preferredLocalBackend || 'ollama';

  const candidates = [...new Set<LocalBackendType>([preferredLocal, 'ollama', 'llama-cpp'])];
  for (const candidate of candidates) {
    if (candidate === 'llama-cpp' && !config.llamaCpp.model) continue;
    const status = await configuredBackendStatus({ ...config, activeBackend: candidate });
    if (status.running) {
      return { ...status, backend: 'auto', reason: `${candidate} is running${candidate === preferredLocal ? ' (preferred local backend)' : ''}` };
    }
  }

  // No local backend available - check remote
  if (config.remote?.provider) {
    return {
      backend: 'auto',
      resolvedBackend: 'remote',
      remoteProvider: config.remote.provider,
      running: true,
      model: config.remote.model,
      endpoint: config.remote.serverUrl,
      health: 'healthy',
      reason: `No local LLM available, using remote (${config.remote.provider})`,
    };
  }

  // Nothing available
  return {
    backend: 'auto',
    resolvedBackend: 'offline',
    running: false,
    health: 'offline',
    reason: 'No local LLM running and no remote provider configured',
  };
}

async function isOllamaInstalled(): Promise<boolean> {
  const searchDirs = [
    ...(process.env.PATH || '').split(path.delimiter).filter(Boolean),
    '/usr/local/bin',
    '/usr/bin',
  ];
  for (const dir of searchDirs) {
    const candidate = path.join(dir, 'ollama');
    try {
      if (fs.statSync(candidate).isFile()) {
        fs.accessSync(candidate, fs.constants.X_OK);
        return true;
      }
    } catch {}
  }
  return false;
}

/**
 * Detect which backends are available on this system
 */
export async function detectAvailableBackends(): Promise<AvailableBackends> {
  const config = loadBackendConfig();
  ollama.setEndpoint(config.ollama.endpoint);

  const [ollamaRunning, llamaCpp] = await Promise.all([
    isOllamaRunning(),
    getLlamaCppStatus(config.llamaCpp),
  ]);

  const ollamaInstalled = ollamaRunning || await isOllamaInstalled();

  // Get loaded models if running
  let ollamaModel: string | undefined;

  if (ollamaRunning) {
    try {
      const result = await ollama.getRunningModels();
      ollamaModel = result.models[0]?.name;
    } catch { }
  }

  // Check remote configuration
  const remoteProvider = config.remote?.provider;
  const remoteConfigured = Boolean(remoteProvider);
  let hasCredentials = false;
  if (remoteProvider) {
    try {
      const username = getUserContext()?.username || getCurrentlyActiveUser()?.username;
      hasCredentials = Boolean(resolveProviderCredentials(username, remoteProvider)?.apiKey);
    } catch {
      hasCredentials = false;
    }
  }

  return {
    llamaCpp: { configured: !!config.llamaCpp.model, ...llamaCpp, model: config.llamaCpp.model || undefined },
    ollama: { installed: ollamaInstalled, running: ollamaRunning, model: ollamaModel },
    remote: { configured: remoteConfigured, provider: remoteProvider, hasCredentials },
    sharedArtifacts: listLocalModelArtifacts(),
  };
}

// ============================================================================
// Backend Switching
// ============================================================================

/**
 * Switch to a different backend
 *
 * Updates backend selection. Serving processes retain their existing owners.
 */
export async function switchBackend(
  to: BackendType,
  options?: {
    actor?: string;
  }
): Promise<{ success: boolean; error?: string }> {
  const config = loadBackendConfig();
  const from = config.activeBackend;

  if (from === to) {
    return { success: true };
  }

  if (to === 'llama-cpp') {
    const status = await getLlamaCppStatus(config.llamaCpp);
    if (!status.running) return { success: false, error: status.error };
  }

  console.log(`[llm-backend] Switching from ${from} to ${to}`);

  try {
    // Update configuration
    saveBackendConfig({ activeBackend: to });

    // Audit the switch
    audit({
      level: 'info',
      category: 'system',
      event: 'backend_switch',
      actor: options?.actor || 'system',
      details: { from, to },
    });

    console.log(`[llm-backend] Successfully switched to ${to}`);
    return { success: true };

  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error(`[llm-backend] Switch failed:`, message);
    return { success: false, error: message };
  }
}

/**
 * Ensure the active backend is running
 */
export async function ensureBackendRunning(
  options: { forceStart?: boolean; } = {},
): Promise<{ running: boolean; error?: string }> {
  const config = loadBackendConfig();
  const backend = config.activeBackend;
  const forceStart = options.forceStart === true;

  if (backend === 'llama-cpp') return getLlamaCppStatus(config.llamaCpp);

  async function startConfiguredBackend(): Promise<{ running: boolean; error?: string }> {
    ollama.setEndpoint(config.ollama.endpoint);
    const result = await startOllamaService();
    return result.success ? { running: true } : { running: false, error: result.error };
  }

  if (backend === 'auto') {
    const status = await resolveAutoBackend(config);
    if (status.running) {
      return { running: true };
    }

    const preferred = config.preferredLocalBackend || 'ollama';
    if (preferred === 'ollama' && (forceStart || config.ollama.autoStart)) {
      return startConfiguredBackend();
    }
    if (preferred !== 'ollama' && config.ollama.autoStart) {
      return startConfiguredBackend();
    }

    return {
      running: false,
      error: status.reason || 'No local LLM running and no auto-start backend is enabled.',
    };
  }

  if (backend === 'remote') {
    return config.remote?.provider
      ? { running: true }
      : { running: false, error: 'Remote backend is not configured.' };
  }

  if (backend === 'ollama') {
    ollama.setEndpoint(config.ollama.endpoint);
    const running = await isOllamaRunning();
    if (!running) {
      if (forceStart || config.ollama.autoStart) {
        return startConfiguredBackend();
      }

      return {
        running: false,
        error: 'Ollama is not running. Start it with: ollama serve',
      };
    }
    return { running: true };
  }

  return { running: false, error: `Unsupported backend: ${backend}` };
}

/** Prepare the shared host service for selected local deployments; never own its shutdown. */
export async function startAssignedModelServices(username: string, roles?: ModelRole[], cognitiveMode?: string): Promise<void> {
  const { resolveAssignedModels } = await import('./model-resolver.js');
  const { readRecordedCognitiveMode } = await import('../graph/cognitive-mode.js');
  const selected = resolveAssignedModels(username, cognitiveMode ?? readRecordedCognitiveMode(username), roles);
  const config = loadBackendConfig();
  const llamaModels = selected.filter(model => model.provider === 'llama-cpp').map(model => ({
    endpoint: model.options.endpoint ?? config.llamaCpp.endpoint, model: model.model,
  }));
  if (llamaModels.length) {
    clearLlamaCppCaches();
    await promisify(execFile)(
      path.join(ROOT, 'bin/llama-cpp-services'),
      ['start', JSON.stringify(llamaModels)],
      { timeout: 30_000, maxBuffer: 1024 * 1024 },
    );
  }
  if (selected.some(model => model.provider === 'ollama') && config.ollama.autoStart) {
    ollama.setEndpoint(config.ollama.endpoint);
    if (await isOllamaInstalled() && !await isOllamaRunning()) {
      const result = await startOllamaService();
      if (!result.success) throw new Error(result.error || 'Selected Ollama service failed to start');
    }
  }
}

/** Attach model startup to the existing storage-ready authentication lifecycle. */
export function startAuthenticatedModelServices(): () => void {
  let inFlight: Promise<void> | null = null;
  let pendingUsername: string | null = null;
  let disposed = false;

  const trigger = (username: string) => {
    if (disposed) return;
    if (inFlight) {
      pendingUsername = username;
      return;
    }
    inFlight = startAssignedModelServices(username)
      .catch(error => {
        console.error('[llm-backend] Assigned model services failed to start:', error);
      })
      .finally(() => {
        inFlight = null;
        if (disposed) {
          pendingUsername = null;
          return;
        }
        if (pendingUsername) {
          const next = pendingUsername;
          pendingUsername = null;
          trigger(next);
        }
      });
  };

  const startSelected = () => {
    if (disposed) return;
    const user = getCurrentlyActiveUser();
    if (!user || user.role === 'guest') return;
    trigger(user.username);
  };
  const unsubscribe = onAuthenticatedSessionChange(startSelected);
  startSelected();
  return () => {
    disposed = true;
    pendingUsername = null;
    unsubscribe();
  };
}
