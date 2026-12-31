/**
 * Remote Server API Handlers
 *
 * Handles communication with a remote MetaHuman server (e.g., via Cloudflare tunnel).
 * This allows mobile/laptop to use the LLM capabilities of a desktop server.
 *
 * Features:
 * - Health check / test connection
 * - Model discovery (list available models on remote)
 * - LLM proxy (route requests through remote server)
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse, errorResponse } from '../types.js';
import {
  loadRemoteServerCredentials,
  saveRemoteServerCredentials,
  deleteRemoteServerCredentials,
} from '../../models/llm-config.js';
import {
  RemoteHostNotAllowedError,
  type RemoteHostLookup,
  isValidRemoteSessionId,
  isDisallowedRemoteHost,
  validateRemoteServerUrl,
  assertResolvedRemoteHostSafe,
} from '../../security/network-url-guard.js';

export {
  RemoteHostNotAllowedError,
  type RemoteHostLookup,
  isValidRemoteSessionId,
  isDisallowedRemoteHost,
  validateRemoteServerUrl,
  assertResolvedRemoteHostSafe,
};

const REMOTE_LOGIN_TIMEOUT_MS = 10_000;
const MAX_REMOTE_ERROR_BYTES = 1024;
const MAX_REMOTE_ERROR_CHARS = 256;

function requireOwner(req: UnifiedRequest): UnifiedResponse | null {
  if (!req?.user?.isAuthenticated) {
    return { status: 401, error: 'Authentication required' };
  }
  if (req.user.role !== 'owner') {
    return { status: 403, error: 'Owner role required' };
  }
  return null;
}

function isProfileLockedError(error: unknown): boolean {
  return error instanceof Error && /profile is locked|please unlock/i.test(error.message);
}

function sanitizeErrorSnippet(text: string): string {
  return text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim()
    .slice(0, MAX_REMOTE_ERROR_CHARS);
}

async function readBoundedErrorText(response: Response, maxBytes = MAX_REMOTE_ERROR_BYTES): Promise<string> {
  if (!response.body) {
    try {
      const text = await response.text();
      return sanitizeErrorSnippet(text.slice(0, maxBytes));
    } catch {
      return '';
    }
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (totalBytes < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - totalBytes;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      totalBytes += slice.byteLength;
      if (totalBytes >= maxBytes) break;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancellation errors on already-closed streams
    }
  }

  const combined = Buffer.concat(chunks.map(c => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
  return sanitizeErrorSnippet(new TextDecoder('utf-8', { fatal: false }).decode(combined));
}

type RemoteLoginResult =
  | { ok: true; sessionId: string; remoteUsername: string }
  | { ok: false; error: string; status: number; invalidSession?: boolean; networkError?: boolean };

async function loginToRemoteServer(
  baseUrl: string,
  username: string,
  password: string,
): Promise<RemoteLoginResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REMOTE_LOGIN_TIMEOUT_MS);

  try {
    const loginResponse = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      signal: controller.signal,
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json',
      },
      body: JSON.stringify({ username, password }),
    });

    if (!loginResponse.ok) {
      const errorText = await readBoundedErrorText(loginResponse);
      console.error('[remote-server] Login failed:', loginResponse.status, errorText);
      return {
        ok: false,
        status: loginResponse.status,
        error: loginResponse.status === 401
          ? 'Invalid username or password'
          : (errorText || `Server returned ${loginResponse.status}`),
      };
    }

    const loginData = await loginResponse.json() as {
      sessionId?: unknown;
      user?: { username?: unknown };
    };

    if (!isValidRemoteSessionId(loginData?.sessionId)) {
      console.error('[remote-server] Login response missing or invalid sessionId');
      return {
        ok: false,
        status: 502,
        invalidSession: true,
        error: 'Remote server returned an invalid session ID',
      };
    }

    const remoteUsername = typeof loginData?.user?.username === 'string' && loginData.user.username.trim()
      ? loginData.user.username.trim()
      : username;

    return {
      ok: true,
      sessionId: loginData.sessionId,
      remoteUsername,
    };
  } catch (loginError) {
    const err = loginError as Error;
    const message = err?.name === 'AbortError'
      ? 'Login request timed out (10s)'
      : (err?.message || 'Login request failed');
    console.error('[remote-server] Login request failed:', message);
    return {
      ok: false,
      status: 502,
      networkError: true,
      error: message,
    };
  } finally {
    clearTimeout(timeout);
  }
}

/**
 * Check if a remote server is reachable and get its status
 */
async function checkRemoteServerHealth(serverUrl: string): Promise<{
  healthy: boolean;
  latencyMs: number;
  serverVersion?: string;
  models?: Array<{ id: string; model: string; provider: string }>;
  error?: string;
}> {
  const start = Date.now();

  try {
    // Normalize URL
    const baseUrl = serverUrl.replace(/\/$/, '');

    // First, try to reach the server's status endpoint
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000); // 10s timeout

    try {
      const response = await fetch(`${baseUrl}/api/status`, {
        method: 'GET',
        signal: controller.signal,
        redirect: 'error',
        headers: {
          'Accept': 'application/json',
        },
      });

      clearTimeout(timeout);
      const latencyMs = Date.now() - start;

      if (!response.ok) {
        // Server responded but with error status
        // 401/403 means server is reachable but needs auth
        if (response.status === 401 || response.status === 403) {
          return {
            healthy: true,
            latencyMs,
            error: 'Authentication required - save credentials to connect',
          };
        }
        return {
          healthy: false,
          latencyMs,
          error: `Server returned ${response.status}`,
        };
      }

      const data = await response.json();

      // Extract useful info from status response
      const serverVersion = data.registryVersion || 'unknown';

      return {
        healthy: true,
        latencyMs,
        serverVersion,
      };
    } catch (fetchError: any) {
      clearTimeout(timeout);
      const latencyMs = Date.now() - start;

      if (fetchError.name === 'AbortError') {
        return {
          healthy: false,
          latencyMs,
          error: 'Connection timed out (10s)',
        };
      }

      return {
        healthy: false,
        latencyMs,
        error: fetchError.message || 'Failed to connect',
      };
    }
  } catch (error) {
    return {
      healthy: false,
      latencyMs: Date.now() - start,
      error: (error as Error).message || 'Unknown error',
    };
  }
}

/**
 * Fetch available models from a remote server.
 *
 * Uses `mh_session` cookie authentication only when `auth.sessionId` is supplied.
 */
export async function fetchRemoteModels(
  serverUrl: string,
  auth?: { sessionId: string }
): Promise<{
  success: boolean;
  models?: Array<{ id: string; model: string; provider: string; roles?: string[] }>;
  error?: string;
}> {
  try {
    const validated = validateRemoteServerUrl(serverUrl);
    if (!validated.ok) {
      return {
        success: false,
        error: validated.error,
      };
    }

    const baseUrl = validated.origin;
    await assertResolvedRemoteHostSafe(baseUrl);

    const headers: Record<string, string> = {
      'Accept': 'application/json',
    };

    if (auth !== undefined) {
      if (!isValidRemoteSessionId(auth.sessionId)) {
        return {
          success: false,
          error: 'Invalid remote session ID',
        };
      }
      headers['Cookie'] = `mh_session=${auth.sessionId}`;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    try {
      // Fetch from llm-backend/status which has model info
      const response = await fetch(`${baseUrl}/api/llm-backend/status`, {
        method: 'GET',
        signal: controller.signal,
        redirect: 'error',
        headers,
      });

      clearTimeout(timeout);

      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          return {
            success: false,
            error: 'Authentication required',
          };
        }
        return {
          success: false,
          error: `Server returned ${response.status}`,
        };
      }

      const data = await response.json();
      const models: Array<{ id: string; model: string; provider: string; roles?: string[] }> = [];

      // Extract currently loaded llama.cpp model if available
      if (data.available?.llamaCpp?.running && data.available?.llamaCpp?.model) {
        models.push({
          id: `remote-llama-cpp-${data.available.llamaCpp.model}`,
          model: data.available.llamaCpp.model,
          provider: 'remote-llama-cpp',
        });
      }

      // Extract currently loaded Ollama model if available
      if (data.available?.ollama?.running && data.available?.ollama?.model) {
        models.push({
          id: `remote-ollama-${data.available.ollama.model}`,
          model: data.available.ollama.model,
          provider: 'remote-ollama',
        });
      }

      // Try to get ALL available Ollama models (not just loaded)
      try {
        const ollamaModelsRes = await fetch(`${baseUrl}/api/ollama/models`, {
          method: 'GET',
          signal: AbortSignal.timeout(5000),
          redirect: 'error',
          headers,
        });

        if (ollamaModelsRes.ok) {
          const ollamaData = await ollamaModelsRes.json();
          if (ollamaData.models && Array.isArray(ollamaData.models)) {
            for (const model of ollamaData.models) {
              const modelName = model.name || model;
              const existing = models.find(m => m.model === modelName);
              if (!existing) {
                models.push({
                  id: `remote-ollama-${modelName}`,
                  model: modelName,
                  provider: 'remote-ollama',
                });
              }
            }
          }
        }
      } catch {
        // Ollama models fetch failed, continue
      }

      // Also try to fetch the full model registry for more details
      try {
        const registryResponse = await fetch(`${baseUrl}/api/model-registry`, {
          method: 'GET',
          signal: AbortSignal.timeout(5000),
          redirect: 'error',
          headers,
        });

        if (registryResponse.ok) {
          const registryData = await registryResponse.json();
          if (registryData.availableModels) {
            for (const model of registryData.availableModels) {
              // Add local backend models (ollama and llama-cpp) - not cloud providers
              if (model.provider === 'ollama' || model.provider === 'llama-cpp') {
                const existing = models.find(m => m.model === model.model);
                if (!existing) {
                  models.push({
                    id: `remote-${model.provider}-${model.model}`,
                    model: model.model,
                    provider: `remote-${model.provider}`,
                    roles: model.roles,
                  });
                }
              }
            }
          }
        }
      } catch {
        // Registry fetch failed, use basic info we already have
      }

      return {
        success: true,
        models,
      };
    } catch (fetchError: any) {
      clearTimeout(timeout);

      if (fetchError.name === 'AbortError') {
        return {
          success: false,
          error: 'Connection timed out',
        };
      }

      return {
        success: false,
        error: fetchError.message || 'Failed to fetch models',
      };
    }
  } catch (error) {
    return {
      success: false,
      error: (error as Error).message || 'Unknown error',
    };
  }
}

/**
 * GET /api/remote-server/health - Test connection to remote server
 */
export async function handleRemoteServerHealth(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const authError = requireOwner(req);
    if (authError) return authError;

    const { query, user } = req;

    // Get server URL from query or the authenticated user's profile credentials
    let rawServerUrl = query?.serverUrl;

    if (!rawServerUrl) {
      try {
        const creds = loadRemoteServerCredentials(user.username);
        rawServerUrl = creds?.serverUrl;
      } catch (e) {
        const msg = (e as Error).message || 'Failed to load remote server credentials';
        return errorResponse(msg, isProfileLockedError(e) ? 423 : 500);
      }
    }

    if (!rawServerUrl) {
      return errorResponse('No remote server URL configured', 400);
    }

    const validated = validateRemoteServerUrl(rawServerUrl);
    if (!validated.ok) {
      return errorResponse(validated.error, 400);
    }

    const serverUrl = validated.origin;
    try {
      await assertResolvedRemoteHostSafe(serverUrl);
    } catch (hostError) {
      if (hostError instanceof RemoteHostNotAllowedError) {
        return errorResponse(hostError.message, 400);
      }
      return errorResponse((hostError as Error).message || 'Failed to resolve remote server host', 502);
    }

    const result = await checkRemoteServerHealth(serverUrl);

    return successResponse({
      serverUrl,
      ...result,
    });
  } catch (error) {
    console.error('[remote-server] Health check failed:', error);
    return errorResponse((error as Error).message, 500);
  }
}

/**
 * POST /api/remote-server/test - Test a specific URL without saving
 */
export async function handleRemoteServerTest(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const authError = requireOwner(req);
    if (authError) return authError;

    const { body } = req;

    const rawServerUrl = body?.serverUrl;
    const username = body?.username;
    const password = body?.password;

    if (!rawServerUrl) {
      return errorResponse('serverUrl is required', 400);
    }

    const validated = validateRemoteServerUrl(rawServerUrl);
    if (!validated.ok) {
      return errorResponse(validated.error, 400);
    }

    const hasUsername = username !== undefined && username !== null && username !== '';
    const hasPassword = password !== undefined && password !== null && password !== '';
    if (hasUsername !== hasPassword) {
      return errorResponse('Both username and password are required when testing credentials', 400);
    }
    if (hasUsername && (typeof username !== 'string' || typeof password !== 'string')) {
      return errorResponse('Username and password must be strings', 400);
    }

    const serverUrl = validated.origin;
    try {
      await assertResolvedRemoteHostSafe(serverUrl);
    } catch (hostError) {
      if (hostError instanceof RemoteHostNotAllowedError) {
        return errorResponse(hostError.message, 400);
      }
      return errorResponse((hostError as Error).message || 'Failed to resolve remote server host', 502);
    }

    const healthResult = await checkRemoteServerHealth(serverUrl);

    if (!healthResult.healthy) {
      return successResponse({
        success: false,
        serverUrl,
        error: healthResult.error,
        latencyMs: healthResult.latencyMs,
      });
    }

    const authRequested = hasUsername && hasPassword;

    if (authRequested) {
      const loginResult = await loginToRemoteServer(serverUrl, username, password);
      if (!loginResult.ok) {
        return successResponse({
          success: false,
          serverUrl,
          latencyMs: healthResult.latencyMs,
          serverVersion: healthResult.serverVersion,
          models: [],
          needsAuth: true,
          error: `Login failed: ${loginResult.error}`,
          authError: loginResult.error,
        });
      }

      const modelsResult = await fetchRemoteModels(serverUrl, { sessionId: loginResult.sessionId });
      if (!modelsResult.success) {
        const needsAuth = Boolean(modelsResult.error?.includes('Authentication'));
        return successResponse({
          success: false,
          serverUrl,
          latencyMs: healthResult.latencyMs,
          serverVersion: healthResult.serverVersion,
          models: [],
          needsAuth,
          error: modelsResult.error || 'Failed to fetch models',
          authError: modelsResult.error,
        });
      }

      return successResponse({
        success: true,
        serverUrl,
        latencyMs: healthResult.latencyMs,
        serverVersion: healthResult.serverVersion,
        models: modelsResult.models || [],
        needsAuth: false,
      });
    }

    // No credentials supplied: check unauthenticated model discovery
    const modelsResult = await fetchRemoteModels(serverUrl);
    const needsAuth = !modelsResult.success && Boolean(modelsResult.error?.includes('Authentication'));

    return successResponse({
      success: modelsResult.success || healthResult.healthy,
      serverUrl,
      latencyMs: healthResult.latencyMs,
      serverVersion: healthResult.serverVersion,
      models: modelsResult.models || [],
      needsAuth: needsAuth || Boolean(healthResult.error?.includes('Authentication')),
      authError: needsAuth ? 'Provide username and password to access models' : undefined,
    });
  } catch (error) {
    console.error('[remote-server] Test failed:', error);
    return errorResponse((error as Error).message, 500);
  }
}

/**
 * POST /api/remote-server/connect - Login to remote server and save session
 *
 * This authenticates with the remote server via its /api/auth/login endpoint,
 * obtains a session cookie, and saves it for future requests.
 *
 * Options:
 * - serverUrl: The remote server URL (required)
 * - username/password: Credentials for the remote server
 * - saveCredentials: Whether to save session for future use (default: true)
 */
export async function handleRemoteServerConnect(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const authError = requireOwner(req);
    if (authError) return authError;

    const { body, user } = req;

    const rawServerUrl = body?.serverUrl;
    const remoteUsername = body?.username;
    const remotePassword = body?.password;
    const shouldSaveCredentials = Boolean(body?.saveCredentials ?? true);

    if (!rawServerUrl) {
      return errorResponse('serverUrl is required', 400);
    }

    const validated = validateRemoteServerUrl(rawServerUrl);
    if (!validated.ok) {
      return errorResponse(validated.error, 400);
    }

    const serverUrl = validated.origin;
    try {
      await assertResolvedRemoteHostSafe(serverUrl);
    } catch (hostError) {
      if (hostError instanceof RemoteHostNotAllowedError) {
        return errorResponse(hostError.message, 400);
      }
      return errorResponse((hostError as Error).message || 'Failed to resolve remote server host', 502);
    }

    console.log('[remote-server/connect] serverUrl:', serverUrl);
    console.log('[remote-server/connect] credentials provided:', Boolean(remoteUsername && remotePassword));
    console.log('[remote-server/connect] saveCredentials:', shouldSaveCredentials);

    // Test connection first
    const healthResult = await checkRemoteServerHealth(serverUrl);

    if (!healthResult.healthy && !healthResult.error?.includes('Authentication')) {
      return successResponse({
        success: false,
        error: healthResult.error || 'Server unreachable',
        latencyMs: healthResult.latencyMs,
      });
    }

    // If server requires auth and we don't have credentials, prompt for them
    if (typeof remoteUsername !== 'string' || !remoteUsername || typeof remotePassword !== 'string' || !remotePassword) {
      return successResponse({
        success: false,
        error: 'Username and password are required to connect',
        needsAuth: true,
        latencyMs: healthResult.latencyMs,
      });
    }

    // Login to remote server to get session cookie
    console.log('[remote-server/connect] Logging in to remote server...');
    const loginResult = await loginToRemoteServer(serverUrl, remoteUsername, remotePassword);
    if (!loginResult.ok) {
      if (loginResult.invalidSession) {
        return errorResponse(loginResult.error, 502);
      }
      if (loginResult.networkError) {
        return errorResponse('Failed to connect to remote server: ' + loginResult.error, 502);
      }
      return successResponse({
        success: false,
        error: `Login failed: ${loginResult.error}`,
        needsAuth: true,
        latencyMs: healthResult.latencyMs,
      });
    }

    console.log('[remote-server/connect] Login successful');

    // Save session to USER PROFILE (not system config)
    if (shouldSaveCredentials) {
      try {
        saveRemoteServerCredentials(
          user.username,
          serverUrl,
          loginResult.sessionId,
          loginResult.remoteUsername
        );
        console.log('[remote-server/connect] Saved session to user profile for:', user.username);
      } catch (e) {
        const msg = (e as Error).message || 'Unknown error';
        console.error('[remote-server/connect] Failed to save session:', msg);
        return errorResponse('Failed to save session: ' + msg, isProfileLockedError(e) ? 423 : 500);
      }
    }

    // Fetch models from the server using the new session (not password!)
    const modelsResult = await fetchRemoteModels(serverUrl, { sessionId: loginResult.sessionId });

    return successResponse({
      success: true,
      serverUrl,
      latencyMs: healthResult.latencyMs,
      serverVersion: healthResult.serverVersion,
      models: modelsResult.models || [],
      saved: shouldSaveCredentials,
      sessionSaved: shouldSaveCredentials,
      remoteUsername: loginResult.remoteUsername,
    });
  } catch (error) {
    console.error('[remote-server] Connect failed:', error);
    return errorResponse((error as Error).message, 500);
  }
}

/**
 * DELETE /api/remote-server/disconnect - Remove remote server configuration
 */
export async function handleRemoteServerDisconnect(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const authError = requireOwner(req);
    if (authError) return authError;

    const { user } = req;

    // Delete credentials from USER PROFILE (not system config)
    try {
      const deleted = await deleteRemoteServerCredentials(user.username);
      console.log('[remote-server/disconnect] Deleted credentials for:', user.username, 'result:', deleted);
    } catch (e) {
      const msg = (e as Error).message || 'Failed to delete credentials';
      console.error('[remote-server/disconnect] Failed to delete credentials:', msg);
      return errorResponse(msg, isProfileLockedError(e) ? 423 : 500);
    }

    return successResponse({
      success: true,
      message: 'Remote server disconnected',
    });
  } catch (error) {
    console.error('[remote-server] Disconnect failed:', error);
    return errorResponse((error as Error).message, 500);
  }
}
