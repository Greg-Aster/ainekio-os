/**
 * LLM Backend Config API Handlers
 *
 * GET/PUT LLM backend configuration.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';
import { validateLlamaCppConfig } from '../../providers/llama-cpp.js';
import { audit } from '../../audit.js';
import {
  validateRemoteServerUrl,
  assertResolvedRemoteHostSafe,
  RemoteHostNotAllowedError,
} from '../../network-url-guard.js';

const VALID_BACKENDS = new Set(['ollama', 'llama-cpp', 'remote', 'auto']);
const VALID_LOCAL_BACKENDS = new Set(['ollama', 'llama-cpp']);
const VALID_REMOTE_PROVIDERS = new Set(['claude', 'runpod', 'openrouter', 'openai', 'server']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeBackendConfigForResponse(config: any) {
  if (!isPlainObject(config)) return config;
  const sanitized: Record<string, unknown> = { ...config };
  if (isPlainObject(sanitized.remote)) {
    const { credentials: _credentials, ...safeRemote } = sanitized.remote;
    sanitized.remote = safeRemote;
  }
  return sanitized;
}

async function validateEndpointUrl(
  rawUrl: unknown,
  label: string,
): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
  const validated = validateRemoteServerUrl(rawUrl, { label });
  if (!validated.ok) {
    return { ok: false, error: validated.error };
  }
  try {
    const safeUrl = await assertResolvedRemoteHostSafe(validated.origin, undefined, { label });
    return { ok: true, url: safeUrl };
  } catch (error) {
    if (error instanceof RemoteHostNotAllowedError) {
      return { ok: false, error: error.message };
    }
    return { ok: false, error: `${label} host could not be resolved` };
  }
}

// Dynamic imports
let loadBackendConfig: any;
let saveBackendConfig: any;

async function ensureBackendFunctions(): Promise<boolean> {
  try {
    const core = await import('../../index.js');
    loadBackendConfig = core.loadBackendConfig;
    saveBackendConfig = core.saveBackendConfig;
    return !!(loadBackendConfig && saveBackendConfig);
  } catch {
    return false;
  }
}

/**
 * GET /api/llm-backend/config - Get LLM backend configuration (owner only)
 */
export async function handleGetLlmBackendConfig(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    if (!req?.user?.isAuthenticated) {
      return { status: 401, error: 'Authentication required' };
    }
    if (req.user.role !== 'owner') {
      return { status: 403, error: 'Owner role required' };
    }

    const available = await ensureBackendFunctions();
    if (!available) {
      return { status: 501, error: 'Backend functions not available' };
    }

    const config = loadBackendConfig();
    return successResponse(sanitizeBackendConfigForResponse(config));
  } catch (error) {
    console.error('[llm-backend-config] GET failed:', error);
    return { status: 500, error: 'Failed to load LLM backend configuration' };
  }
}

/**
 * PUT /api/llm-backend/config - Update LLM backend configuration (owner only)
 */
export async function handleSetLlmBackendConfig(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    if (!req?.user?.isAuthenticated) {
      return { status: 401, error: 'Authentication required' };
    }
    if (req.user.role !== 'owner') {
      return { status: 403, error: 'Owner role required' };
    }

    const body = req.body;
    if (!isPlainObject(body)) {
      return { status: 400, error: 'Request body must be a JSON object' };
    }

    const available = await ensureBackendFunctions();
    if (!available) {
      return { status: 501, error: 'Backend functions not available' };
    }

    const patch: Record<string, unknown> = {};

    if (body.activeBackend !== undefined) {
      if (typeof body.activeBackend !== 'string' || !VALID_BACKENDS.has(body.activeBackend)) {
        return { status: 400, error: 'Invalid activeBackend. Must be one of: ollama, llama-cpp, remote, auto' };
      }
      patch.activeBackend = body.activeBackend;
    }

    if (body.preferredLocalBackend !== undefined) {
      if (typeof body.preferredLocalBackend !== 'string' || !VALID_LOCAL_BACKENDS.has(body.preferredLocalBackend)) {
        return { status: 400, error: 'Invalid preferredLocalBackend. Must be one of: ollama, llama-cpp' };
      }
      patch.preferredLocalBackend = body.preferredLocalBackend;
    }

    if (body.llamaCpp !== undefined) {
      if (!isPlainObject(body.llamaCpp)) {
        return { status: 400, error: 'llamaCpp must be a JSON object' };
      }
      const llamaPatch: Record<string, unknown> = {};
      if (body.llamaCpp.endpoint !== undefined) {
        const endpointCheck = await validateEndpointUrl(body.llamaCpp.endpoint, 'llama.cpp endpoint');
        if (!endpointCheck.ok) {
          return { status: 400, error: endpointCheck.error };
        }
        llamaPatch.endpoint = endpointCheck.url;
      }
      if (body.llamaCpp.model !== undefined) llamaPatch.model = body.llamaCpp.model;
      if (body.llamaCpp.contextWindow !== undefined) llamaPatch.contextWindow = body.llamaCpp.contextWindow;
      if (body.llamaCpp.maxTokens !== undefined) llamaPatch.maxTokens = body.llamaCpp.maxTokens;
      if (body.llamaCpp.temperature !== undefined) llamaPatch.temperature = body.llamaCpp.temperature;
      if (body.llamaCpp.topP !== undefined) llamaPatch.topP = body.llamaCpp.topP;
      if (body.llamaCpp.enableThinking !== undefined) llamaPatch.enableThinking = body.llamaCpp.enableThinking;
      if (body.llamaCpp.capabilities !== undefined) llamaPatch.capabilities = body.llamaCpp.capabilities;

      try {
        validateLlamaCppConfig({ ...loadBackendConfig().llamaCpp, ...llamaPatch });
      } catch (error) {
        return { status: 400, error: (error as Error).message };
      }
      patch.llamaCpp = llamaPatch;
    } else if (patch.activeBackend === 'llama-cpp') {
      try {
        validateLlamaCppConfig({ ...loadBackendConfig().llamaCpp });
      } catch (error) {
        return { status: 400, error: (error as Error).message };
      }
    }

    if (body.ollama !== undefined) {
      if (!isPlainObject(body.ollama)) {
        return { status: 400, error: 'ollama must be a JSON object' };
      }
      const ollamaInput = body.ollama;
      const ollamaPatch: Record<string, unknown> = {};

      if (ollamaInput.endpoint !== undefined) {
        const endpointCheck = await validateEndpointUrl(ollamaInput.endpoint, 'Ollama endpoint');
        if (!endpointCheck.ok) {
          return { status: 400, error: endpointCheck.error };
        }
        ollamaPatch.endpoint = endpointCheck.url;
      }

      if (ollamaInput.autoStart !== undefined) {
        if (typeof ollamaInput.autoStart !== 'boolean') {
          return { status: 400, error: 'Ollama autoStart must be a boolean' };
        }
        ollamaPatch.autoStart = ollamaInput.autoStart;
      }

      if (ollamaInput.defaultModel !== undefined) {
        if (typeof ollamaInput.defaultModel !== 'string'
          || !ollamaInput.defaultModel.trim()
          || ollamaInput.defaultModel.length > 256) {
          return { status: 400, error: 'Ollama defaultModel must be a non-empty model name' };
        }
        ollamaPatch.defaultModel = ollamaInput.defaultModel.trim();
      }

      const ollamaIntegerFields: Array<[string, number, number]> = [
        ['contextWindow', 256, 1048576],
        ['maxTokens', 1, 131072],
        ['topK', 0, 10000],
      ];
      for (const [field, min, max] of ollamaIntegerFields) {
        const value = ollamaInput[field];
        if (value !== undefined) {
          if (!Number.isInteger(value) || (value as number) < min || (value as number) > max) {
            return { status: 400, error: `Ollama ${field} must be an integer between ${min} and ${max}` };
          }
          ollamaPatch[field] = value;
        }
      }

      const ollamaNumberFields: Array<[string, number, number]> = [
        ['temperature', 0, 5],
        ['topP', 0, 1],
        ['minP', 0, 1],
        ['repeatPenalty', 0.1, 5],
      ];
      for (const [field, min, max] of ollamaNumberFields) {
        const value = ollamaInput[field];
        if (value !== undefined) {
          if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
            return { status: 400, error: `Ollama ${field} must be between ${min} and ${max}` };
          }
          ollamaPatch[field] = value;
        }
      }

      if (ollamaInput.seed !== undefined) {
        if (ollamaInput.seed !== null && (!Number.isInteger(ollamaInput.seed) || (ollamaInput.seed as number) < 0)) {
          return { status: 400, error: 'Ollama seed must be a non-negative integer or null' };
        }
        ollamaPatch.seed = ollamaInput.seed;
      }

      if (ollamaInput.keepAlive !== undefined) {
        if (typeof ollamaInput.keepAlive !== 'string'
          || !ollamaInput.keepAlive.trim()
          || ollamaInput.keepAlive.length > 64) {
          return { status: 400, error: 'Ollama keepAlive must be a non-empty duration such as 5m or 1h' };
        }
        ollamaPatch.keepAlive = ollamaInput.keepAlive.trim();
      }

      if (ollamaInput.enableThinking !== undefined) {
        if (typeof ollamaInput.enableThinking !== 'boolean') {
          return { status: 400, error: 'Ollama enableThinking must be a boolean' };
        }
        ollamaPatch.enableThinking = ollamaInput.enableThinking;
      }

      patch.ollama = ollamaPatch;
    }

    if (body.remote !== undefined) {
      if (!isPlainObject(body.remote)) {
        return { status: 400, error: 'remote must be a JSON object' };
      }
      const remoteInput = body.remote;
      const remotePatch: Record<string, unknown> = {};

      if (remoteInput.provider !== undefined) {
        if (typeof remoteInput.provider !== 'string' || !VALID_REMOTE_PROVIDERS.has(remoteInput.provider)) {
          return { status: 400, error: 'Invalid remote provider. Must be one of: claude, runpod, openrouter, openai, server' };
        }
        remotePatch.provider = remoteInput.provider;
      }

      if (remoteInput.serverUrl !== undefined) {
        const urlCheck = await validateEndpointUrl(remoteInput.serverUrl, 'Remote serverUrl');
        if (!urlCheck.ok) {
          return { status: 400, error: urlCheck.error };
        }
        remotePatch.serverUrl = urlCheck.url;
      }

      if (remoteInput.model !== undefined) {
        if (typeof remoteInput.model !== 'string' || !remoteInput.model.trim() || remoteInput.model.length > 256) {
          return { status: 400, error: 'Remote model must be a non-empty string' };
        }
        remotePatch.model = remoteInput.model.trim();
      }

      patch.remote = remotePatch;
    }

    saveBackendConfig(patch);

    const newConfig = loadBackendConfig(true);

    audit({
      level: 'info',
      category: 'security',
      event: 'llm_backend_config_updated',
      actor: req.user.username,
      details: {
        updatedKeys: Object.keys(patch),
        activeBackend: newConfig.activeBackend,
        preferredLocalBackend: newConfig.preferredLocalBackend,
      },
    });

    return successResponse({
      success: true,
      config: sanitizeBackendConfigForResponse(newConfig),
    });
  } catch (error) {
    console.error('[llm-backend-config] PUT failed:', error);
    return { status: 500, error: 'Failed to update LLM backend configuration' };
  }
}
