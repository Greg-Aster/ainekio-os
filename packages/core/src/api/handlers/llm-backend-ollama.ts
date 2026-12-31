/**
 * Ollama Backend Control API Handlers
 *
 * POST control Ollama (stop/start service).
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';
import { audit } from '../../system/audit.js';

// Dynamic imports
let stopOllamaService: any;
let startOllamaService: any;

async function ensureOllamaFunctions(): Promise<boolean> {
  try {
    const core = await import('../../index.js');
    stopOllamaService = core.stopOllamaService;
    startOllamaService = core.startOllamaService;
    return !!(stopOllamaService && startOllamaService);
  } catch {
    return false;
  }
}

/**
 * POST /api/llm-backend/ollama - Control Ollama service (owner only)
 */
export async function handleOllamaControl(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    if (!req?.user?.isAuthenticated) {
      return { status: 401, error: 'Authentication required' };
    }
    if (req.user.role !== 'owner') {
      return { status: 403, error: 'Owner role required' };
    }

    const available = await ensureOllamaFunctions();
    if (!available) {
      return { status: 501, error: 'Ollama functions not available' };
    }

    const action = req.body?.action;

    switch (action) {
      case 'stop': {
        const result = await stopOllamaService();
        audit({
          level: result.success ? 'info' : 'error',
          category: 'system',
          event: 'ollama_service_control',
          actor: req.user.username,
          details: { action: 'stop', success: Boolean(result.success) },
        });
        if (!result.success) {
          console.error('[llm-backend-ollama] stop failed:', result.error);
          return { status: 500, error: 'Failed to stop Ollama service' };
        }
        return successResponse({ success: true });
      }

      case 'start': {
        const result = await startOllamaService();
        audit({
          level: result.success ? 'info' : 'error',
          category: 'system',
          event: 'ollama_service_control',
          actor: req.user.username,
          details: { action: 'start', success: Boolean(result.success) },
        });
        if (!result.success) {
          console.error('[llm-backend-ollama] start failed:', result.error);
          return { status: 500, error: 'Failed to start Ollama service' };
        }
        return successResponse({ success: true });
      }

      default:
        return { status: 400, error: 'Invalid action. Must be "stop" or "start"' };
    }
  } catch (error) {
    console.error('[llm-backend-ollama] POST failed:', error);
    return { status: 500, error: 'Failed to control Ollama service' };
  }
}
