/**
 * LLM Backend Status API Handlers
 *
 * GET LLM backend status and available backends.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 *
 * NOTE: Cloud models are now provided by the unified /api/status endpoint.
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';

// Dynamic imports
let getBackendStatus: any;
let detectAvailableBackends: any;
let loadBackendConfig: any;

async function ensureBackendFunctions(): Promise<boolean> {
  try {
    const core = await import('../../index.js');
    getBackendStatus = core.getBackendStatus;
    detectAvailableBackends = core.detectAvailableBackends;
    loadBackendConfig = core.loadBackendConfig;
    return !!(getBackendStatus && detectAvailableBackends && loadBackendConfig);
  } catch {
    return false;
  }
}

function sanitizeArtifact(artifact: any) {
  if (!artifact || typeof artifact !== 'object') return artifact;
  const { path: _path, manifestPath: _manifestPath, ...safe } = artifact;
  return safe;
}

/**
 * GET /api/llm-backend/status - Get LLM backend status
 */
export async function handleGetLlmBackendStatus(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req?.user?.isAuthenticated) {
    return { status: 401, error: 'Authentication required' };
  }
  if (req.user.role === 'guest') {
    return { status: 403, error: 'Guest sessions cannot inspect LLM backend status' };
  }
  const isOwner = req.user.role === 'owner';

  try {
    const available = await ensureBackendFunctions();
    if (!available) {
      return { status: 501, error: 'Backend functions not available' };
    }

    const [status, availableBackends, config] = await Promise.all([
      getBackendStatus(),
      detectAvailableBackends(),
      Promise.resolve(loadBackendConfig()),
    ]);

    const { sharedArtifacts: rawSharedArtifacts, ...availableWithoutArtifacts } = availableBackends || {};
    const sanitizedSharedArtifacts = Array.isArray(rawSharedArtifacts)
      ? rawSharedArtifacts.map(sanitizeArtifact)
      : [];

    const activeStatus = status && typeof status === 'object' ? { ...status } : status;
    if (activeStatus && typeof activeStatus === 'object') {
      if (activeStatus.artifact) {
        activeStatus.artifact = sanitizeArtifact(activeStatus.artifact);
      }
      if (!isOwner) {
        delete activeStatus.endpoint;
      }
    }

    const llamaCppConfig = config.llamaCpp && typeof config.llamaCpp === 'object'
      ? { ...config.llamaCpp }
      : config.llamaCpp;
    if (!isOwner && llamaCppConfig && typeof llamaCppConfig === 'object') {
      delete llamaCppConfig.endpoint;
    }

    return successResponse({
      active: activeStatus,
      available: availableWithoutArtifacts,
      config: {
        activeBackend: config.activeBackend,
        llamaCpp: llamaCppConfig,
        preferredLocalBackend: config.preferredLocalBackend || 'ollama',
        ollama: {
          ...(isOwner ? { endpoint: config.ollama.endpoint } : {}),
          autoStart: config.ollama.autoStart,
          defaultModel: config.ollama.defaultModel,
          contextWindow: config.ollama.contextWindow,
          maxTokens: config.ollama.maxTokens,
          temperature: config.ollama.temperature,
          topP: config.ollama.topP,
          topK: config.ollama.topK,
          minP: config.ollama.minP,
          repeatPenalty: config.ollama.repeatPenalty,
          seed: config.ollama.seed,
          keepAlive: config.ollama.keepAlive,
          enableThinking: config.ollama.enableThinking,
        },
        remote: config.remote ? {
          provider: config.remote.provider,
          ...(isOwner ? { serverUrl: config.remote.serverUrl } : {}),
          model: config.remote.model,
        } : null,
      },
      sharedArtifacts: sanitizedSharedArtifacts,
    });
  } catch (error) {
    console.error('[llm-backend-status] GET failed:', error);
    return { status: 500, error: 'Failed to load LLM backend status' };
  }
}
