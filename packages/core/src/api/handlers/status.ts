/**
 * Status Handler - Unified system status endpoint
 *
 * SINGLE implementation used by both web (Astro) and mobile (nodejs-mobile).
 * Provides identity, tasks, model info, memory stats, and system health.
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse, errorResponse } from '../types.js';
import { loadPersonaCore, loadDecisionRules } from '../../auth/identity.js';
import { listActiveTasks } from '../../memory/memory.js';
import { getActiveAdapter } from '../../training/adapters.js';
import { resolveModelForCognitiveMode, loadModelRegistry } from '../../models/model-resolver.js';
import { loadCognitiveMode } from '../../graph/cognitive-mode.js';
import { getIndexStatus } from '../../memory/vector-index.js';
import { getBackendStatus, detectAvailableBackends } from '../../models/llm-backend.js';
import { getRuntimeMode } from '../../system/runtime-mode.js';
import { getProfilePaths, systemPaths } from '../../index.js';
import { loadCuriosityConfig, loadOperatorConfig } from '../../settings/config.js';
import { getMemoryMetrics } from '../../memory/memory-metrics-cache.js';
import {
  fetchRemoteModels,
  validateRemoteServerUrl,
  assertResolvedRemoteHostSafe,
} from './remote-server.js';
import { loadRemoteServerCredentials } from '../../models/llm-config.js';
import { hasRunpodCredentials } from '../../training/runpod-config.js';
import fs from 'node:fs';
import path from 'node:path';

// ============================================================================
// Backend Availability Types
// ============================================================================

interface BackendAvailability {
  llamaCpp: { available: boolean; running: boolean; active: boolean; model?: string };
  ollama: { available: boolean; running: boolean; active: boolean; model?: string };
  runpod: { available: boolean; configured?: boolean; active: boolean };
  bigBrother: { available: boolean; enabled: boolean; provider?: string };
  remoteServer: { available: boolean; configured: boolean; serverUrl?: string };
}

/**
 * Detect RunPod configuration availability for one authenticated profile.
 */
function detectRunPodAvailability(username?: string): { available: boolean; configured: boolean } {
  let hasApiKey = Boolean(process.env.RUNPOD_API_KEY);
  if (username) {
    try {
      hasApiKey = hasRunpodCredentials(username);
    } catch (error) {
      console.error('[status] Invalid RunPod profile configuration:', error);
    }
  }
  return {
    available: hasApiKey,
    configured: hasApiKey,
  };
}

/**
 * Detect Big Brother configuration availability
 * Big Brother requires terminal access, so it's only "available" on desktop
 * Requires authenticated username - returns defaults if not authenticated
 */
function detectBigBrotherAvailability(username?: string): { available: boolean; enabled: boolean; provider?: string } {
  // Return defaults if no authenticated user (all configs are user-specific)
  if (!username) {
    return {
      available: true,
      enabled: false,
      provider: 'claude-code',
    };
  }

  try {
    const config = loadOperatorConfig(username);
    const bigBrotherConfig = config.bigBrotherMode || { enabled: false, provider: 'claude-code' };
    let roleUsesBigBrother = false;
    try {
      const registry = loadModelRegistry(false, username);
      roleUsesBigBrother = [registry.defaults, ...Object.values(registry.cognitiveModeMappings ?? {})]
        .some(mapping => Object.values(mapping).some(id => typeof id === 'string' && registry.models[id]?.provider === 'big-brother'));
    } catch {
      // Registry unavailable; still honor explicit bigBrotherConfig.enabled
    }

    // Big Brother is available if we're not on mobile (mobile has no terminal)
    // For now, always mark as available since server-side can't detect mobile
    // The UI will hide it on mobile if needed
    return {
      available: true,
      enabled: Boolean(bigBrotherConfig.enabled) || roleUsesBigBrother,
      provider: bigBrotherConfig.provider || 'claude-code',
    };
  } catch {
    return {
      available: true,
      enabled: false,
      provider: 'claude-code',
    };
  }
}

/**
 * Detect Remote Server (Cloudflare tunnel) configuration for one authenticated non-guest user.
 * Only reports availability when etc/llm-backend.json has remote.provider === 'server'
 * and loads session credentials strictly from the caller's profile.
 */
function detectRemoteServerAvailability(username: string): {
  available: boolean;
  configured: boolean;
  serverUrl?: string;
  sessionId?: string;
} {
  try {
    const backendConfig = JSON.parse(
      fs.readFileSync(path.join(systemPaths.root, 'etc', 'llm-backend.json'), 'utf-8')
    );
    const remote = backendConfig.remote || {};
    if (remote.provider !== 'server') {
      return {
        available: false,
        configured: false,
      };
    }

    let userCreds: ReturnType<typeof loadRemoteServerCredentials> = null;
    try {
      userCreds = loadRemoteServerCredentials(username);
    } catch (error) {
      console.error('[status] Failed to load remote server credentials:', error);
      return {
        available: false,
        configured: false,
      };
    }

    const serverUrl = userCreds?.serverUrl || remote.serverUrl;
    const sessionId = userCreds?.sessionId;

    return {
      available: Boolean(serverUrl),
      configured: Boolean(serverUrl),
      ...(serverUrl ? { serverUrl } : {}),
      ...(sessionId ? { sessionId } : {}),
    };
  } catch {
    return {
      available: false,
      configured: false,
    };
  }
}

// NOTE: statusCache was REMOVED - it was redundant with model-resolver's registryCache
// and caused cache invalidation bugs. Model data is already cached by registryCache (1 min TTL).

/**
 * GET /api/status - Full system status
 *
 * Returns identity, tasks, model info, memory stats, agent activity, system health.
 * Works identically on web and mobile.
 */
export async function handleGetStatus(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    const { user } = req;
    const isAuthenticated = user.isAuthenticated;

    // Load cognitive mode
    let cognitiveMode = 'emulation';
    try {
      const cognitiveConfig = loadCognitiveMode();
      cognitiveMode = isAuthenticated ? cognitiveConfig.currentMode : 'emulation';
    } catch {
      // Default to emulation if can't load
    }

    // Load user-specific data only for authenticated users
    let persona: any;
    let rules: any;
    let tasks: any[];

    if (isAuthenticated) {
      try {
        persona = loadPersonaCore();
      } catch {
        persona = {
          identity: { name: user.username, role: 'User', purpose: '' },
          values: { core: [] },
          goals: { shortTerm: [] },
          lastUpdated: new Date().toISOString(),
        };
      }
      try {
        rules = loadDecisionRules();
      } catch {
        rules = { trustLevel: 'observe' };
      }
      try {
        tasks = listActiveTasks();
      } catch {
        tasks = [];
      }
    } else {
      persona = {
        identity: { name: 'Anonymous', role: 'Guest', purpose: '' },
        values: { core: [] },
        goals: { shortTerm: [] },
        lastUpdated: new Date().toISOString(),
      };
      rules = { trustLevel: 'observe' };
      tasks = [];
    }

    // Model info
    let currentModel: string | null = null;
    let baseModel: string | null = null;
    let adapter: any = null;
    let adapterMode: 'none' | 'adapter' | 'merged' = 'none';
    let includePersonaSummary = false;
    if (isAuthenticated) {
      const registry = loadModelRegistry(false, user.username);
      const mapping = registry.cognitiveModeMappings?.[cognitiveMode];
      const modelId = mapping?.persona === null ? undefined : mapping?.persona ?? registry.defaults?.persona;
      const model = modelId ? registry.models?.[modelId] : undefined;
      currentModel = model?.model ?? null;
      includePersonaSummary = registry.globalSettings?.includePersonaSummary ?? true;
      const active = getActiveAdapter(user.username, cognitiveMode);
      if (active) {
        currentModel = active.modelName;
        baseModel = active.baseModel ?? null;
        adapterMode = active.target === 'ollama' || active.trainingMethod === 'fine-tune' ? 'merged' : 'adapter';
        adapter = { status: active.status, modelName: active.modelName, activatedAt: active.activatedAt, source: 'persona-role' };
      }
    }

    const personaSummaryStatus = includePersonaSummary ? 'enabled' : 'disabled';

    // Model roles
    let modelRoles: Record<string, any> = {};
    let registryVersion: string | null = null;
    const modelUsername = isAuthenticated ? user.username : undefined;

    // Get backend status to know which providers are available
    const backendStatus = await getBackendStatus();
    const availableProviders = new Set<string>();

    // Add available providers based on what's actually running
    // Check ALL backends, not just the resolved one - user may have models configured
    // for different providers and should be able to use them if those backends are running
    const availableBackends = await detectAvailableBackends();
    if (availableBackends.llamaCpp.running) {
      availableProviders.add('llama-cpp');
    }
    if (availableBackends.ollama.running) {
      availableProviders.add('ollama');
    }
    // Remote providers are always "available" (RunPod, OpenAI, etc.)
    // The actual API call will fail if credentials are wrong, but they're selectable
    availableProviders.add('runpod_serverless');
    availableProviders.add('openai');
    availableProviders.add('openrouter');
    availableProviders.add('big-brother');
    availableProviders.add('claude-code');
    availableProviders.add('anthropic');
    availableProviders.add('remote-server');

    try {
      const registry = loadModelRegistry(false, modelUsername);
      registryVersion = registry.version;

      const modeMappings = registry.cognitiveModeMappings?.[cognitiveMode] || {};
      const effectiveAssignments = { ...registry.defaults, ...modeMappings };

      for (const [role, modelId] of Object.entries(effectiveAssignments)) {
        if (role === 'description' || modelId === null) continue;
        try {
          const resolved = resolveModelForCognitiveMode(cognitiveMode, role as any, modelUsername);

          if (availableProviders.has(resolved.provider)) {
            modelRoles[role] = {
              modelId: resolved.id,
              provider: resolved.provider,
              model: resolved.model,
              capabilities: resolved.capabilities,
              adapters: resolved.adapters,
              baseModel: resolved.baseModel,
              temperature: resolved.options.temperature,
            };
          } else {
            modelRoles[role] = {
              modelId: resolved.id,
              provider: resolved.provider,
              model: null,
              needsConfig: true,
              unavailableReason: `${resolved.provider} not available`,
            };
          }
        } catch {}
      }
    } catch {}

    // Memory stats
    let memoryStats: any = getDefaultMemoryStats();
    if (isAuthenticated) {
      try {
        const metrics = await getMemoryMetrics(user.username);

        const categories: Record<string, string[]> = {
          Internal: ['inner_dialogue', 'reflection', 'dream'],
          Conversational: ['conversation', 'chat'],
          Knowledge: ['observation', 'action', 'journal', 'summary'],
          System: ['tool_invocation', 'file_read', 'file_write', 'unknown'],
        };

        const byCategory: Record<string, number> = {
          Internal: 0,
          Conversational: 0,
          Knowledge: 0,
          System: 0,
        };

        for (const [type, count] of Object.entries(metrics.memoriesByType)) {
          let categorized = false;
          for (const [cat, types] of Object.entries(categories)) {
            if (types.includes(type)) {
              byCategory[cat] = (byCategory[cat] || 0) + (count as number);
              categorized = true;
              break;
            }
          }
          if (!categorized) {
            byCategory['System'] = (byCategory['System'] || 0) + (count as number);
          }
        }

        const percentages: Record<string, number> = {};
        if (metrics.totalMemories > 0) {
          for (const [category, count] of Object.entries(byCategory)) {
            percentages[category] = Math.round((count / metrics.totalMemories) * 100);
          }
        }

        let indexStatus: any = { exists: false, items: 0 };
        try {
          indexStatus = await getIndexStatus();
        } catch {}

        memoryStats = {
          totalFiles: metrics.totalMemories,
          byType: metrics.memoriesByType,
          lastCapture: metrics.lastCaptureTimestamp,
          byCategory,
          percentages,
          totalIndexed: indexStatus.items || 0,
          indexAvailable: indexStatus.exists,
          indexModel: indexStatus.model || null,
          lastIndexed: indexStatus.createdAt || null,
        };
      } catch {
        // Keep default
      }
    }

    // System health - use intelligent backend detection
    let systemHealth: any = {
      activeBackend: 'unknown',
      resolvedBackend: 'offline',
      llmBackend: 'unknown',
      ...(isAuthenticated ? { auditLogSize: 0 } : {}),
    };

    try {
      // backendStatus already declared above for availableProviders check
      systemHealth.activeBackend = backendStatus.backend;
      systemHealth.resolvedBackend = backendStatus.resolvedBackend;
      systemHealth.llmBackend = backendStatus.health === 'healthy' ? 'connected' : 'disconnected';
      systemHealth.backendModel = backendStatus.model;
      if (isAuthenticated) {
        systemHealth.backendEndpoint = backendStatus.endpoint;
      }
      systemHealth.backendReason = backendStatus.reason;

      // Set specific backend status
      if (backendStatus.resolvedBackend === 'ollama') {
        systemHealth.ollama = backendStatus.running ? 'connected' : 'disconnected';
      } else if (backendStatus.resolvedBackend === 'remote') {
        systemHealth.remote = 'connected';
        systemHealth.remoteProvider = backendStatus.remoteProvider;
      }

      // Only authenticated non-guest callers load remote server info or probe remote servers
      const canProbeRemoteServer = isAuthenticated && user.role !== 'guest';
      let remoteServerStatus: {
        available: boolean;
        configured: boolean;
        serverUrl?: string;
        sessionId?: string;
      } = { available: false, configured: false };
      let remoteServerModels: Array<{ id: string; model: string; provider: string }> = [];

      if (isAuthenticated) {
        const registryModels = loadCloudModelsFromRegistry(user.username);
        if (canProbeRemoteServer) {
          remoteServerStatus = detectRemoteServerAvailability(user.username);
          if (remoteServerStatus.available && remoteServerStatus.configured && remoteServerStatus.serverUrl) {
            const validated = validateRemoteServerUrl(remoteServerStatus.serverUrl);
            if (!validated.ok) {
              console.warn('[status] Skipping remote server probe for disallowed URL:', validated.error);
              remoteServerStatus = { available: false, configured: false };
            } else {
              try {
                await assertResolvedRemoteHostSafe(validated.origin);
                // Pass per-user sessionId if available (session cookie auth)
                const result = await fetchRemoteModels(
                  validated.origin,
                  remoteServerStatus.sessionId ? { sessionId: remoteServerStatus.sessionId } : undefined
                );
                if (result.success && result.models) {
                  // Transform to match cloudModels format with 'remote-server' provider
                  remoteServerModels = result.models.map(m => ({
                    id: `remote-server:${m.id}`,
                    model: m.model,
                    provider: 'remote-server'
                  }));
                }
              } catch (err) {
                // Ignore remote server errors - just don't include models
                console.error('[status] Failed to fetch remote server models:', err);
              }
            }
          }
        }
        systemHealth.cloudModels = [...registryModels, ...remoteServerModels];
      } else {
        systemHealth.cloudModels = [];
      }

      // Build backend availability for status widget icons
      // availableBackends already declared above for availableProviders check
      const runpodStatus = isAuthenticated
        ? detectRunPodAvailability(user.username)
        : { available: false, configured: false };
      const bigBrotherStatus = detectBigBrotherAvailability(isAuthenticated ? user.username : undefined);

      // Determine which backend is the "active" one
      const activeBackendType = backendStatus.resolvedBackend;
      const isRunPodActive = activeBackendType === 'remote' && backendStatus.remoteProvider === 'runpod';

      systemHealth.backendAvailability = {
        llamaCpp: { available: availableBackends.llamaCpp.configured, running: availableBackends.llamaCpp.running, active: activeBackendType === 'llama-cpp', model: availableBackends.llamaCpp.model },
        ollama: {
          available: availableBackends.ollama.installed,
          running: availableBackends.ollama.running,
          active: activeBackendType === 'ollama',
          model: availableBackends.ollama.model,
        },
        runpod: isAuthenticated
          ? {
              available: runpodStatus.available,
              configured: runpodStatus.configured,
              active: isRunPodActive,
            }
          : {
              available: false,
              active: false,
            },
        bigBrother: {
          available: bigBrotherStatus.available,
          enabled: bigBrotherStatus.enabled,
          provider: bigBrotherStatus.provider,
        },
        remoteServer: canProbeRemoteServer
          ? {
              available: remoteServerStatus.available,
              configured: remoteServerStatus.configured,
              ...(remoteServerStatus.serverUrl ? { serverUrl: remoteServerStatus.serverUrl } : {}),
            }
          : {
              available: false,
              configured: false,
            },
      } as BackendAvailability;
    } catch {
      systemHealth.llmBackend = 'error';
    }

    if (isAuthenticated) {
      try {
        const today = new Date().toISOString().split('T')[0];
        const auditFile = path.join(systemPaths.logs, 'audit', `${today}.ndjson`);
        if (fs.existsSync(auditFile)) {
          const stats = fs.statSync(auditFile);
          systemHealth.auditLogSize = stats.size;
        }
      } catch {}
    }

    // Recent activity
    let recentActivity: any[] = [];
    if (isAuthenticated) {
      try {
        const profilePaths = getProfilePaths(user.username);
        const episodicPath = profilePaths.episodic;
        const recentFiles: Array<{ path: string; mtime: Date }> = [];
        const nowDate = new Date();

        for (let daysAgo = 0; daysAgo < 7 && recentFiles.length < 10; daysAgo++) {
          const date = new Date(nowDate);
          date.setDate(date.getDate() - daysAgo);
          const year = date.getFullYear();
          const month = String(date.getMonth() + 1).padStart(2, '0');
          const day = String(date.getDate()).padStart(2, '0');
          const dayPath = path.join(episodicPath, String(year), month, day);

          if (fs.existsSync(dayPath)) {
            const entries = fs.readdirSync(dayPath, { withFileTypes: true });
            for (const entry of entries) {
              if (entry.isFile() && entry.name.endsWith('.json')) {
                const fullPath = path.join(dayPath, entry.name);
                try {
                  const mtime = fs.statSync(fullPath).mtime;
                  recentFiles.push({ path: fullPath, mtime });
                } catch {}
              }
            }
          }
        }

        const topFiles = recentFiles
          .sort((a, b) => b.mtime.getTime() - a.mtime.getTime())
          .slice(0, 5);

        recentActivity = topFiles.map(({ path: filePath }) => {
          try {
            const content = JSON.parse(fs.readFileSync(filePath, 'utf-8'));
            return {
              type: content.type || 'episodic',
              content: content.content?.substring(0, 100) || '',
              timestamp: content.timestamp || new Date(fs.statSync(filePath).mtime).toISOString(),
            };
          } catch {
            return null;
          }
        }).filter(Boolean);
      } catch {}
    }

    // Curiosity stats (simplified)
    let curiosityConfig: any = { maxOpenQuestions: 0, researchMode: 'off' };
    try {
      if (isAuthenticated) {
        curiosityConfig = loadCuriosityConfig(user.username);
      }
    } catch {}

    // Runtime mode
    let runtimeMode: any = { headless: false };
    try {
      runtimeMode = getRuntimeMode();
    } catch {}

    // Build response
    const responseData = {
      identity: {
        name: persona.identity?.name || 'Unknown',
        role: persona.identity?.role || 'User',
        icon: persona.identity?.icon || null,
        trustLevel: rules.trustLevel || 'observe',
        yoloMode: rules.trustLevel === 'adaptive_auto' && (rules as any).yoloMode === true,
      },
      tasks: {
        active: tasks.length,
        byStatus: {
          todo: tasks.filter((t: any) => t.status === 'todo').length,
          in_progress: tasks.filter((t: any) => t.status === 'in_progress').length,
          blocked: tasks.filter((t: any) => t.status === 'blocked').length,
        },
      },
      values: persona.values?.core?.slice(0, 3) || [],
      goals: persona.goals?.shortTerm || [],
      lastUpdated: persona.lastUpdated,
      model: {
        current: currentModel,
        base: baseModel,
        useAdapter: adapter !== null,
        adapterMode,
        personaSummary: personaSummaryStatus,
        adapter,
      },
      modelRoles,
      registryVersion,
      cognitiveMode,
      isAuthenticated,
      memoryStats,
      systemHealth,
      recentActivity,
      runtime: isAuthenticated
        ? {
            headless: runtimeMode.headless,
            lastChangedBy: runtimeMode.lastChangedBy,
            changedAt: runtimeMode.changedAt,
          }
        : {
            headless: runtimeMode.headless,
          },
      curiosity: {
        enabled: (curiosityConfig.maxOpenQuestions || 0) > 0,
        openQuestions: 0,
        maxOpenQuestions: curiosityConfig.maxOpenQuestions || 0,
        lastAsked: null,
        researchMode: curiosityConfig.researchMode || 'off',
      },
    };

    return successResponse(responseData);
  } catch (error) {
    console.error('[status] Error:', error);
    return errorResponse(`System error: ${(error as Error).message}`, 500);
  }
}

function getDefaultMemoryStats() {
  return {
    totalFiles: 0,
    byType: {},
    lastCapture: null,
    byCategory: {
      Internal: 0,
      Conversational: 0,
      Knowledge: 0,
      System: 0,
    },
    percentages: {},
    totalIndexed: 0,
    indexAvailable: false,
    indexModel: null,
    lastIndexed: null,
  };
}

/**
 * Load cloud models from user's profile models.json
 * Used for mobile to get the list of available cloud providers in dropdowns
 */
function loadCloudModelsFromRegistry(username?: string): Array<{ id: string; model: string; provider: string }> {
  const cloudProviders = ['runpod_serverless', 'openai', 'openrouter'];
  const cloudModels: Array<{ id: string; model: string; provider: string }> = [];

  // Must have a username to load profile-specific models
  if (!username) {
    return cloudModels;
  }

  try {
    const profilePaths = getProfilePaths(username);
    const modelsPath = path.join(profilePaths.etc, 'models.json');
    if (!fs.existsSync(modelsPath)) {
      return cloudModels;
    }

    const registry = JSON.parse(fs.readFileSync(modelsPath, 'utf-8'));

    for (const [id, config] of Object.entries(registry.models || {})) {
      const modelConfig = config as { provider?: string; model?: string };
      if (modelConfig.provider && cloudProviders.includes(modelConfig.provider)) {
        cloudModels.push({
          id,
          model: modelConfig.model || id,
          provider: modelConfig.provider,
        });
      }
    }
  } catch (err) {
    console.error('[status] Failed to load cloud models:', err);
  }

  return cloudModels;
}
