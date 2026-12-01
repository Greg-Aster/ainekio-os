/**
 * Per-user LLM credential resolution.
 *
 * Extends the existing models.json system with:
 * - Per-user API key storage (not in env vars)
 * - Explicit provider priority and system-key fallback policy
 *
 * INTEGRATES WITH existing architecture:
 * - etc/models.json - System model definitions & role mapping
 * - etc/runpod.json - System-wide RunPod credentials
 * - profiles/<username>/etc/models.json - User model preferences
 *
 * NEW files this module manages:
 * - profiles/<username>/etc/llm-credentials.json - User's API keys
 * - etc/llm-provider-policy.json - System fallback policy
 */

import fs from 'node:fs';
import path from 'node:path';
import { systemPaths } from './paths.js';
import { storageClient } from './storage-client.js';

function configStorageRequest(username: string, relativePath: string) {
  return {
    username,
    category: 'config' as const,
    subcategory: 'etc',
    relativePath,
  };
}

function enforceSensitiveFileMode(writtenPath: string | undefined): void {
  if (!writtenPath || process.platform === 'win32') return;
  try {
    if (fs.existsSync(writtenPath)) {
      fs.chmodSync(writtenPath, 0o600);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function readUserConfigJson<T>(username: string, filename: string): T | null {
  if (!username || !username.trim()) {
    throw new Error(`Username is required to read ${filename}`);
  }
  const result = storageClient.readSync({
    ...configStorageRequest(username, filename),
    encoding: 'utf8',
  });
  if (!result.success) {
    if (result.error?.startsWith('File not found:')) {
      return null;
    }
    throw new Error(result.error || `Failed to read ${filename} for ${username}`);
  }
  return JSON.parse(String(result.data)) as T;
}

function writeUserConfigJson(username: string, filename: string, data: unknown): string {
  if (!username || !username.trim()) {
    throw new Error(`Username is required to save ${filename}`);
  }
  const result = storageClient.writeSync({
    ...configStorageRequest(username, filename),
    data: JSON.stringify(data, null, 2),
    encoding: 'utf8',
  });
  if (!result.success || !result.path) {
    throw new Error(result.error || `Failed to save ${filename} for ${username}`);
  }
  enforceSensitiveFileMode(result.path);
  return result.path;
}

// ============================================================================
// Types
// ============================================================================

/**
 * User's API credentials
 * File: profiles/<username>/etc/llm-credentials.json
 */
export interface UserCredentials {
  /** Provider API keys */
  runpod?: {
    apiKey: string;
    endpointId?: string;
  };
  claude?: {
    apiKey: string;
  };
  openrouter?: {
    apiKey: string;
  };
  openai?: {
    apiKey: string;
    endpoint?: string;
  };
  gemini?: {
    apiKey: string;
  };
  /** Remote MetaHuman server (via Cloudflare tunnel, etc.) */
  server?: RemoteServerCredentials;

  /** Whether to fall back to system defaults if user has no keys */
  allowSystemFallback?: boolean;
}

/**
 * Stored per-user remote MetaHuman server session credentials.
 * File: profiles/<username>/etc/remote-server.json (or .enc on AES-256 profiles)
 */
export interface RemoteServerCredentials {
  /** Server URL (e.g., https://mh.example.com) */
  serverUrl: string;
  /** Session ID from remote server login (mh_session cookie value) */
  sessionId: string;
  /** Username for display purposes */
  username?: string;
  /** ISO timestamp of when the session was stored */
  savedAt?: string;
}

/**
 * System-wide credentials (loaded from etc/runpod.json, etc.)
 */
export interface SystemCredentials {
  runpod?: {
    apiKey: string;
    endpointId?: string;
  };
  claude?: {
    apiKey: string;
  };
  openrouter?: {
    apiKey: string;
  };
  gemini?: {
    apiKey: string;
  };
}

/**
 * Provider fallback policy set by the system owner.
 */
export interface ProviderPolicy {
  allowSystemFallback: boolean;
  providerPriority: string[];
}

export interface ResolvedCredentials {
  provider: string;
  apiKey: string;
  endpoint?: string;
  model?: string;
  source: 'user' | 'system';
}

// ============================================================================
// Loaders
// ============================================================================

/**
 * Load system credentials from etc/*.json files
 */
export function loadSystemCredentials(): SystemCredentials {
  const creds: SystemCredentials = {};

  // Load RunPod credentials
  const runpodPath = path.join(systemPaths.etc, 'runpod.json');
  if (fs.existsSync(runpodPath)) {
    try {
      const data = JSON.parse(fs.readFileSync(runpodPath, 'utf-8'));
      if (data.apiKey) {
        creds.runpod = {
          apiKey: data.apiKey,
          // Prefer endpointId over templateId (templateId is just metadata)
          endpointId: data.endpointId || data.templateId,
        };
      }
    } catch (e) {
      console.warn('[llm-config] Failed to load runpod.json:', e);
    }
  }

  // Load Claude credentials (if etc/claude.json exists)
  const claudePath = path.join(systemPaths.etc, 'claude.json');
  if (fs.existsSync(claudePath)) {
    try {
      const data = JSON.parse(fs.readFileSync(claudePath, 'utf-8'));
      if (data.apiKey) {
        creds.claude = { apiKey: data.apiKey };
      }
    } catch (e) {
      console.warn('[llm-config] Failed to load claude.json:', e);
    }
  }

  // Check environment variables as fallback
  if (!creds.runpod?.apiKey && process.env.RUNPOD_API_KEY) {
    creds.runpod = {
      apiKey: process.env.RUNPOD_API_KEY,
      endpointId: process.env.RUNPOD_ENDPOINT_ID,
    };
  }
  if (!creds.claude?.apiKey && process.env.ANTHROPIC_API_KEY) {
    creds.claude = { apiKey: process.env.ANTHROPIC_API_KEY };
  }
  if (!creds.openrouter && process.env.OPENROUTER_API_KEY) {
    creds.openrouter = { apiKey: process.env.OPENROUTER_API_KEY };
  }
  const geminiKey = process.env.GOOGLE_API_KEY || process.env.GEMINI_API_KEY;
  if (!creds.gemini?.apiKey && geminiKey) {
    creds.gemini = { apiKey: geminiKey };
  }

  return creds;
}

/**
 * Load provider fallback policy.
 */
export function loadProviderPolicy(): ProviderPolicy {
  const policyPath = path.join(systemPaths.etc, 'llm-provider-policy.json');

  const defaults: ProviderPolicy = {
    allowSystemFallback: false,
    providerPriority: ['runpod', 'gemini', 'claude', 'openrouter', 'openai'],
  };

  if (!fs.existsSync(policyPath)) {
    return defaults;
  }

  try {
    const raw = fs.readFileSync(policyPath, 'utf-8');
    return { ...defaults, ...JSON.parse(raw) };
  } catch (e) {
    console.warn('[llm-config] Failed to load llm-provider-policy.json:', e);
    return defaults;
  }
}

/**
 * Load remote-server credentials for a user from encrypted/storage-routed profile config.
 * Checks remote-server.json first, then unified llm-credentials.json.
 * Fails closed (throws) when an AES-256 profile is locked or storage cannot be read.
 */
export function loadRemoteServerCredentials(username: string): RemoteServerCredentials | null {
  const serverConfig = readUserConfigJson<Partial<RemoteServerCredentials>>(username, 'remote-server.json');
  if (serverConfig?.serverUrl && serverConfig?.sessionId) {
    return {
      serverUrl: serverConfig.serverUrl,
      sessionId: serverConfig.sessionId,
      username: serverConfig.username,
      savedAt: serverConfig.savedAt,
    };
  }

  const unified = readUserConfigJson<UserCredentials>(username, 'llm-credentials.json');
  if (unified?.server?.serverUrl && unified?.server?.sessionId) {
    return {
      serverUrl: unified.server.serverUrl,
      sessionId: unified.server.sessionId,
      username: unified.server.username,
      savedAt: unified.server.savedAt,
    };
  }

  return null;
}

/**
 * Load user's credentials
 * Checks llm-credentials.json (unified), runpod.json (legacy), and remote-server.json
 * Fails closed (throws) when an AES-256 profile is locked or storage cannot be read.
 */
export function loadUserCredentials(username: string): UserCredentials | null {
  const creds: UserCredentials =
    readUserConfigJson<UserCredentials>(username, 'llm-credentials.json') ?? {};

  // Merge in runpod.json if it exists and creds doesn't have runpod
  if (!creds.runpod) {
    const runpodConfig = readUserConfigJson<{ apiKey?: string; endpointId?: string; templateId?: string }>(
      username,
      'runpod.json',
    );
    if (runpodConfig?.apiKey) {
      creds.runpod = {
        apiKey: runpodConfig.apiKey,
        endpointId: runpodConfig.endpointId || runpodConfig.templateId,
      };
    }
  }

  // Merge in remote-server.json if it exists and creds doesn't have server
  if (!creds.server) {
    const serverConfig = readUserConfigJson<Partial<RemoteServerCredentials>>(username, 'remote-server.json');
    if (serverConfig?.serverUrl && serverConfig?.sessionId) {
      creds.server = {
        serverUrl: serverConfig.serverUrl,
        sessionId: serverConfig.sessionId,
        username: serverConfig.username,
        savedAt: serverConfig.savedAt,
      };
    }
  }

  // Return null if no credentials found at all
  if (Object.keys(creds).length === 0) {
    return null;
  }

  return creds;
}

/**
 * Save user's credentials via storageClient (AES-256 encrypted when enabled, atomic, 0o600 mode).
 */
export function saveUserCredentials(username: string, creds: UserCredentials): void {
  writeUserConfigJson(username, 'llm-credentials.json', creds);
}

/**
 * Save remote-server credentials for a user via storageClient.
 * Enforces AES-256 encryption when configured, locked-profile / read-only fallback blocks,
 * atomic writes, and 0o600 permissions on disk.
 *
 * @param username - Local username (profile owner)
 * @param serverUrl - Remote server URL
 * @param sessionId - Session ID from remote server login (mh_session cookie value)
 * @param remoteUsername - Username on the remote server (for display)
 */
export function saveRemoteServerCredentials(
  username: string,
  serverUrl: string,
  sessionId: string,
  remoteUsername?: string
): void {
  const config: RemoteServerCredentials = {
    serverUrl,
    sessionId,
    username: remoteUsername,
    savedAt: new Date().toISOString(),
  };

  writeUserConfigJson(username, 'remote-server.json', config);
  console.log(`[llm-config] Saved remote-server session for ${username}`);
}

/**
 * Delete remote-server credentials (both plaintext and .enc) for a user via storageClient.
 * Fails closed (throws) when an AES-256 profile is locked or profile is in read-only fallback mode.
 */
export async function deleteRemoteServerCredentials(username: string): Promise<boolean> {
  if (!username || !username.trim()) {
    throw new Error('Username is required to delete remote-server credentials');
  }
  const plainReq = configStorageRequest(username, 'remote-server.json');
  const encReq = configStorageRequest(username, 'remote-server.json.enc');

  const hadPlainOrAesEnc = storageClient.exists(plainReq);
  const plainResult = await storageClient.delete(plainReq);
  if (!plainResult.success) {
    throw new Error(plainResult.error || `Failed to delete remote-server credentials for ${username}`);
  }

  // Remove any residual .enc file if the profile is no longer AES-256 configured
  const hadResidualEnc = storageClient.exists(encReq);
  if (hadResidualEnc) {
    const encResult = await storageClient.delete(encReq);
    if (!encResult.success) {
      throw new Error(encResult.error || `Failed to delete encrypted remote-server credentials for ${username}`);
    }
  }

  if (hadPlainOrAesEnc || hadResidualEnc) {
    console.log(`[llm-config] Deleted remote-server credentials for ${username}`);
    return true;
  }
  return false;
}

// ============================================================================
// Provider Resolution
// ============================================================================

/**
 * Resolve which provider/credentials to use for a user
 *
 * Priority:
 * 1. User's own API keys (if configured)
 * 2. System credentials (if the provider policy allows fallback)
 * 3. null (no provider available)
 */
export function resolveCredentials(
  username: string,
  preferredProvider?: string
): ResolvedCredentials | null {
  const userCreds = loadUserCredentials(username);
  const systemCreds = loadSystemCredentials();
  const policy = loadProviderPolicy();

  // Build provider order
  const providerOrder = preferredProvider
    ? [preferredProvider, ...policy.providerPriority.filter(p => p !== preferredProvider)]
    : policy.providerPriority;

  // Try each provider
  for (const provider of providerOrder) {
    // Special handling for 'server' (remote-server) provider - different credential structure
    if (provider === 'server' || provider === 'remote-server') {
      const serverCreds = userCreds?.server;
      if (serverCreds?.serverUrl && serverCreds?.sessionId) {
        return {
          provider: 'server',
          apiKey: serverCreds.sessionId,  // sessionId for mh_session cookie
          endpoint: serverCreds.serverUrl,
          source: 'user',
        };
      }
      continue; // No system fallback for remote-server (it's user-specific)
    }

    // Try user credentials first (standard providers)
    const userProvider = userCreds?.[provider as keyof UserCredentials] as { apiKey?: string; endpointId?: string } | undefined;
    if (userProvider?.apiKey) {
      return {
        provider,
        apiKey: userProvider.apiKey,
        endpoint: userProvider.endpointId,
        source: 'user',
      };
    }

    // Try system credentials if allowed
    const canUseSystem = userCreds?.allowSystemFallback !== false && policy.allowSystemFallback;
    if (canUseSystem) {
      const systemProvider = systemCreds[provider as keyof SystemCredentials];
      if (systemProvider?.apiKey) {
        return {
          provider,
          apiKey: systemProvider.apiKey,
          endpoint: (systemProvider as any).endpointId,
          source: 'system',
        };
      }
    }
  }

  return null;
}
