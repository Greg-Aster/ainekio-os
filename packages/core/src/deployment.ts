/**
 * Deployment Mode Configuration
 *
 * Determines whether MetaHuman OS runs in local or server mode.
 * - Local mode: Single-user, local Ollama, filesystem storage
 * - Server mode: Multi-user, cloud GPU (RunPod), network volume storage
 *
 * This module is the single source of truth for deployment configuration.
 * Individual users (local mode) don't need any server infrastructure.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { ROOT } from './path-builder.js';

// ============================================================================
// Types
// ============================================================================

export type DeploymentMode = 'local' | 'server';

export interface LocalConfig {
  /** LLM provider for local mode (default: ollama) */
  llmProvider: 'ollama' | 'mock';
  /** Base storage path (default: repo root) */
  storagePath: string;
  /** Ollama API endpoint */
  ollamaEndpoint: string;
}

export interface RunPodEndpointTier {
  /** Description of this tier */
  description: string;
  /** Max model params for this tier */
  maxParams: string;
  /** Whether LoRA is supported */
  enableLora: boolean;
  /** Path for LoRA storage (if enabled) */
  loraStoragePath?: string;
}

export interface RunPodConfig {
  /** RunPod API key (from env: RUNPOD_API_KEY) */
  apiKey: string;
  /** Endpoint IDs by tier (default, 14b, 30b, embed) */
  endpoints: {
    default: string;
    '14b'?: string;
    '30b'?: string;
    embed?: string;
    [tier: string]: string | undefined;
  };
  /** Endpoint tier configurations */
  endpointTiers?: Record<string, RunPodEndpointTier>;
  /** Optional: Custom base URL (for self-hosted) */
  customEndpoint?: string;
}

export interface ServerConfig {
  /** LLM provider for server mode */
  llmProvider: 'runpod_serverless' | 'huggingface' | 'ollama';
  /** Base storage path on network volume */
  storagePath: string;
  /** RunPod configuration (required if llmProvider is runpod_serverless) */
  runpod?: RunPodConfig;
  /** HuggingFace configuration (required if llmProvider is huggingface) */
  huggingface?: {
    apiKey: string;
    endpointUrl: string;
  };
}

export interface DeploymentConfig {
  /** Current deployment mode */
  mode: DeploymentMode;
  /** Local mode configuration */
  local: LocalConfig;
  /** Server mode configuration */
  server: ServerConfig;
}

// ============================================================================
// Environment Variable Resolution
// ============================================================================

const ALLOWED_DEPLOYMENT_ENV_EXACT = new Set([
  'METAHUMAN_ROOT',
  'DEPLOYMENT_MODE',
  'API_SERVER_URL',
  'AUTH_TOKEN',
  'OLLAMA_ENDPOINT',
  'HF_API_KEY',
  'HF_ENDPOINT_URL',
  'HUGGINGFACE_API_KEY',
  'HUGGINGFACE_ENDPOINT_URL',
]);

const ALLOWED_DEPLOYMENT_ENV_PREFIXES = [
  'RUNPOD_',
  'AWS_',
] as const;

function isAllowedDeploymentEnvVar(varName: string): boolean {
  if (!/^[A-Z0-9_]+$/.test(varName)) {
    return false;
  }
  if (ALLOWED_DEPLOYMENT_ENV_EXACT.has(varName)) {
    return true;
  }
  return ALLOWED_DEPLOYMENT_ENV_PREFIXES.some(prefix => varName.startsWith(prefix));
}

function isDeploymentMode(value: unknown): value is DeploymentMode {
  return value === 'local' || value === 'server';
}

/**
 * Resolve allowlisted deployment environment variables in a string.
 * Supports ${VAR_NAME} syntax only for explicit deployment variables.
 */
function resolveEnvVars(value: string): string {
  return value.replace(/\$\{([^}]+)\}/g, (_, varName: string) => {
    if (!isAllowedDeploymentEnvVar(varName)) {
      return '';
    }
    return process.env[varName] || '';
  });
}

/**
 * Recursively resolve environment variables in an object
 */
function resolveEnvVarsInObject<T>(obj: T): T {
  if (typeof obj === 'string') {
    return resolveEnvVars(obj) as unknown as T;
  }
  if (Array.isArray(obj)) {
    return obj.map(item => resolveEnvVarsInObject(item)) as unknown as T;
  }
  if (obj && typeof obj === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      result[key] = resolveEnvVarsInObject(value);
    }
    return result as T;
  }
  return obj;
}

// ============================================================================
// Default Configuration
// ============================================================================

/**
 * Default deployment configuration
 * Local mode is the default - individual users don't need server setup
 */
export function getDefaultDeploymentConfig(): DeploymentConfig {
  return {
    mode: 'local',

    local: {
      llmProvider: 'ollama',
      storagePath: ROOT,
      ollamaEndpoint: 'http://localhost:11434',
    },

    server: {
      llmProvider: 'runpod_serverless',
      storagePath: '/runpod-volume/metahuman',
      runpod: {
        apiKey: '${RUNPOD_API_KEY}',
        endpoints: {
          default: '${RUNPOD_ENDPOINT_ID}',
          '14b': '${RUNPOD_ENDPOINT_14B}',
          '30b': '${RUNPOD_ENDPOINT_30B}',
          embed: '${RUNPOD_ENDPOINT_EMBED}',
        },
      },
    },
  };
}

// ============================================================================
// Configuration Loading
// ============================================================================

let deploymentConfigCache: DeploymentConfig | null = null;

/**
 * Load deployment configuration from etc/deployment.json
 *
 * Falls back to defaults if file doesn't exist.
 * Environment variables are resolved at load time.
 */
export function loadDeploymentConfig(): DeploymentConfig {
  if (deploymentConfigCache) {
    return structuredClone(deploymentConfigCache);
  }

  const configPath = path.join(ROOT, 'etc', 'deployment.json');
  const defaults = getDefaultDeploymentConfig();
  let config = defaults;

  try {
    if (fs.existsSync(configPath)) {
      const raw = fs.readFileSync(configPath, 'utf-8');
      const parsed: unknown = JSON.parse(raw);

      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, any>;
        const parsedMode = isDeploymentMode(record.mode) ? record.mode : config.mode;
        if (record.mode !== undefined && !isDeploymentMode(record.mode)) {
          console.warn(`[deployment] Ignoring invalid deployment mode in ${configPath}: ${String(record.mode)}`);
        }

        // Deep merge with defaults
        config = {
          ...config,
          ...record,
          mode: parsedMode,
          local: {
            ...config.local,
            ...(record.local && typeof record.local === 'object' ? record.local : {}),
          },
          server: {
            ...config.server,
            ...(record.server && typeof record.server === 'object' ? record.server : {}),
            runpod: {
              ...config.server.runpod!,
              ...(record.server?.runpod && typeof record.server.runpod === 'object' ? record.server.runpod : {}),
              endpoints: {
                ...config.server.runpod?.endpoints,
                ...(record.server?.runpod?.endpoints && typeof record.server.runpod.endpoints === 'object'
                  ? record.server.runpod.endpoints : {}),
              },
              endpointTiers: {
                ...config.server.runpod?.endpointTiers,
                ...(record.server?.runpod?.endpointTiers && typeof record.server.runpod.endpointTiers === 'object'
                  ? record.server.runpod.endpointTiers : {}),
              },
            },
          },
        };
      }

      console.log(`[deployment] Loaded config from ${configPath}`);
    } else {
      console.log(`[deployment] Using default config (${configPath} not found)`);
    }
  } catch (error) {
    console.warn(`[deployment] Failed to load config, using defaults:`, error);
  }

  // Check for environment variable override
  const envMode = process.env.DEPLOYMENT_MODE;
  if (isDeploymentMode(envMode)) {
    config.mode = envMode;
    console.log(`[deployment] Mode overridden by DEPLOYMENT_MODE env var: ${envMode}`);
  }

  // Check for METAHUMAN_ROOT override
  if (process.env.METAHUMAN_ROOT) {
    if (config.mode === 'local') {
      config.local.storagePath = process.env.METAHUMAN_ROOT;
    } else {
      config.server.storagePath = process.env.METAHUMAN_ROOT;
    }
    console.log(`[deployment] Storage path overridden by METAHUMAN_ROOT: ${process.env.METAHUMAN_ROOT}`);
  }

  // Resolve allowlisted environment variables in config values
  config = resolveEnvVarsInObject(config);

  // Fall back empty resolved storage paths (e.g. "${METAHUMAN_ROOT}" when unset)
  if (!config.local.storagePath || !config.local.storagePath.trim()) {
    config.local.storagePath = ROOT;
  }
  if (!config.server.storagePath || !config.server.storagePath.trim()) {
    config.server.storagePath = defaults.server.storagePath;
  }

  deploymentConfigCache = config;
  return structuredClone(deploymentConfigCache);
}

/**
 * Invalidate configuration cache (for testing or hot reload)
 */
export function invalidateDeploymentConfig(): void {
  deploymentConfigCache = null;
}

// ============================================================================
// Convenience Functions
// ============================================================================

/**
 * Get current deployment mode
 */
export function getDeploymentMode(): DeploymentMode {
  return loadDeploymentConfig().mode;
}

/**
 * Check if running in server mode
 */
export function isServerMode(): boolean {
  return getDeploymentMode() === 'server';
}

/**
 * Check if running in local mode
 */
export function isLocalMode(): boolean {
  return getDeploymentMode() === 'local';
}

/**
 * Get the current LLM provider name based on deployment mode
 */
export function getCurrentLLMProvider(): string {
  const config = loadDeploymentConfig();
  return config.mode === 'server'
    ? config.server.llmProvider
    : config.local.llmProvider;
}

/**
 * Get the current storage path based on deployment mode
 */
export function getStoragePath(): string {
  const config = loadDeploymentConfig();
  return config.mode === 'server'
    ? config.server.storagePath
    : config.local.storagePath;
}

/**
 * Get server-specific configuration
 * Returns null if in local mode
 */
export function getServerConfig(): ServerConfig | null {
  const config = loadDeploymentConfig();
  return config.mode === 'server' ? config.server : null;
}

/**
 * Get local-specific configuration
 * Returns null if in server mode
 */
export function getLocalConfig(): LocalConfig | null {
  const config = loadDeploymentConfig();
  return config.mode === 'local' ? config.local : null;
}

/**
 * Check if RunPod is configured and available
 */
export function isRunPodConfigured(): boolean {
  const config = loadDeploymentConfig();
  if (config.mode !== 'server') return false;
  if (config.server.llmProvider !== 'runpod_serverless') return false;

  const runpod = config.server.runpod;
  return !!(runpod?.apiKey && runpod?.endpoints?.default);
}

// ============================================================================
// Deployment Info (for UI/debugging)
// ============================================================================

export interface DeploymentInfo {
  mode: DeploymentMode;
  llmProvider: string;
  storagePath: string;
  runpodConfigured: boolean;
  features: {
    multiUser: boolean;
  };
}

/**
 * Get deployment info for display in UI or debugging
 */
export function getDeploymentInfo(): DeploymentInfo {
  const config = loadDeploymentConfig();
  const isServer = config.mode === 'server';

  return {
    mode: config.mode,
    llmProvider: isServer ? config.server.llmProvider : config.local.llmProvider,
    storagePath: isServer ? config.server.storagePath : config.local.storagePath,
    runpodConfigured: isRunPodConfigured(),
    features: {
      multiUser: isServer,
    },
  };
}
