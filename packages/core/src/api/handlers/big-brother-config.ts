/**
 * Big Brother Config API Handlers
 *
 * Unified handlers for Big Brother mode configuration.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { successResponse } from '../types.js';
import { loadFreshOperatorConfig, saveUserConfig, invalidateOperatorConfig } from '../../config.js';
import { getBigBrotherSessionState, stopBigBrotherSession } from '../../terminal/client.js';
import { audit } from '../../audit.js';
import { isBackendId } from '../../escalation-constants.js';
import { warmEscalationBackend } from '../../escalation-backend.js';
import { loadToolExecutorConfig } from '../../tool-executor-config.js';

const DEFAULT_CONFIG = {
  enabled: false,
  provider: 'claude-code',
  model: 'sonnet',
  delegateAll: false,
  escalateOnStuck: true,
  escalateOnRepeatedFailures: true,
  maxRetries: 1,
  includeFullScratchpad: true,
  autoApplySuggestions: false,
};

const ALLOWED_REASONING_EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * GET /api/big-brother-config - Retrieve Big Brother mode configuration (owner only)
 */
export async function handleGetBigBrotherConfig(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    if (!req?.user?.isAuthenticated) {
      return { status: 401, error: 'Authentication required' };
    }
    if (req.user.role !== 'owner') {
      return { status: 403, error: 'Owner role required' };
    }

    const config = loadFreshOperatorConfig(req.user.username);

    return successResponse({
      success: true,
      config: config.bigBrotherMode || DEFAULT_CONFIG,
    });
  } catch (error) {
    console.error('[big-brother-config] GET error:', error);
    return {
      status: 500,
      error: 'Failed to load Big Brother config',
    };
  }
}

/**
 * POST /api/big-brother-config - Update Big Brother mode configuration (owner only)
 */
export async function handleSetBigBrotherConfig(req: UnifiedRequest): Promise<UnifiedResponse> {
  try {
    if (!req?.user?.isAuthenticated) {
      return { status: 401, error: 'Authentication required' };
    }

    if (req.user.role !== 'owner') {
      return { status: 403, error: 'Only owners can modify Big Brother settings' };
    }

    const body = req.body;
    if (!isPlainObject(body)) {
      return { status: 400, error: 'Request body must be a JSON object' };
    }

    const {
      enabled,
      provider,
      model,
      reasoningEffort,
      delegateAll,
      escalateOnStuck,
      escalateOnRepeatedFailures,
      maxRetries,
      includeFullScratchpad,
      autoApplySuggestions,
    } = body;

    if (provider !== undefined && !isBackendId(provider)) {
      return { status: 400, error: 'Unsupported Big Brother provider. Choose a supported provider in Settings.' };
    }

    let normalizedModel: string | undefined;
    let resetModelToDefault = false;
    if (model !== undefined) {
      if (typeof model !== 'string') {
        return { status: 400, error: 'Big Brother model must be a string' };
      }
      const trimmedModel = model.trim();
      if (!trimmedModel) {
        resetModelToDefault = true;
      } else if (
        trimmedModel.startsWith('-')
        || trimmedModel.length > 256
        || /[\x00-\x1f\x7f\s]/.test(trimmedModel)
      ) {
        return { status: 400, error: 'Invalid Big Brother model name' };
      } else {
        normalizedModel = trimmedModel;
      }
    }

    let normalizedReasoningEffort: string | undefined;
    let clearReasoningEffort = false;
    if (reasoningEffort !== undefined) {
      if (typeof reasoningEffort !== 'string') {
        return { status: 400, error: 'reasoningEffort must be a string' };
      }
      const trimmedEffort = reasoningEffort.trim();
      if (!trimmedEffort) {
        clearReasoningEffort = true;
      } else if (!ALLOWED_REASONING_EFFORTS.has(trimmedEffort)) {
        return { status: 400, error: 'Unsupported reasoningEffort value' };
      } else {
        normalizedReasoningEffort = trimmedEffort;
      }
    }

    const booleanFields: Array<[string, unknown]> = [
      ['enabled', enabled],
      ['delegateAll', delegateAll],
      ['escalateOnStuck', escalateOnStuck],
      ['escalateOnRepeatedFailures', escalateOnRepeatedFailures],
      ['includeFullScratchpad', includeFullScratchpad],
      ['autoApplySuggestions', autoApplySuggestions],
    ];
    for (const [fieldName, value] of booleanFields) {
      if (value !== undefined && typeof value !== 'boolean') {
        return { status: 400, error: `${fieldName} must be a boolean` };
      }
    }

    if (maxRetries !== undefined && (!Number.isInteger(maxRetries) || (maxRetries as number) < 0)) {
      return { status: 400, error: 'maxRetries must be a non-negative integer' };
    }

    const user = req.user;

    // Load current config (fresh, no cache - critical for merge operations)
    const config = loadFreshOperatorConfig(user.username);

    const previousProvider = config.bigBrotherMode?.provider || 'claude-code';
    const previousEnabled = config.bigBrotherMode?.enabled ?? false;
    const previousModel = config.bigBrotherMode?.model;
    const previousEffort = config.bigBrotherMode?.reasoningEffort;
    const nextProvider = provider ?? previousProvider;
    if (!isBackendId(nextProvider)) {
      return { status: 400, error: 'The saved Big Brother provider is unavailable. Choose a supported provider in Settings.' };
    }

    // Update Big Brother mode settings (preserve model if not provided)
    const existingModel = previousModel;
    const defaultModelForProvider = loadToolExecutorConfig().backends[nextProvider]?.modelId
      ?? (nextProvider === 'claude-code' ? 'sonnet' : undefined);
    const nextModel = resetModelToDefault
      ? defaultModelForProvider
      : normalizedModel ?? (nextProvider === previousProvider ? existingModel : undefined) ?? defaultModelForProvider;
    const nextReasoningEffort = clearReasoningEffort
      ? undefined
      : normalizedReasoningEffort ?? config.bigBrotherMode?.reasoningEffort;

    config.bigBrotherMode = {
      enabled: (enabled as boolean | undefined) ?? config.bigBrotherMode?.enabled ?? false,
      provider: nextProvider,
      model: nextModel,
      reasoningEffort: nextReasoningEffort,
      delegateAll: (delegateAll as boolean | undefined) ?? config.bigBrotherMode?.delegateAll ?? false,
      escalateOnStuck: (escalateOnStuck as boolean | undefined) ?? config.bigBrotherMode?.escalateOnStuck ?? true,
      escalateOnRepeatedFailures: (escalateOnRepeatedFailures as boolean | undefined) ?? config.bigBrotherMode?.escalateOnRepeatedFailures ?? true,
      maxRetries: (maxRetries as number | undefined) ?? config.bigBrotherMode?.maxRetries ?? 1,
      includeFullScratchpad: (includeFullScratchpad as boolean | undefined) ?? config.bigBrotherMode?.includeFullScratchpad ?? true,
      autoApplySuggestions: (autoApplySuggestions as boolean | undefined) ?? config.bigBrotherMode?.autoApplySuggestions ?? false,
    };

    const nextEnabled = config.bigBrotherMode.enabled;

    // Disabling Big Brother (even if previously disabled in config) or changing provider
    // always tears down any active/open shared session.
    if (!nextEnabled || previousProvider !== nextProvider) {
      const state = await getBigBrotherSessionState();
      if (state.sessionOpen || state.processRunning) {
        await stopBigBrotherSession();
      }
    }

    // Persist only after the prior provider has stopped successfully.
    saveUserConfig('operator.json', config, user.username);
    invalidateOperatorConfig(user.username);

    // Audit the change
    audit({
      level: 'info',
      category: 'security',
      event: 'big_brother_config_updated',
      details: {
        enabled: config.bigBrotherMode.enabled,
        provider: config.bigBrotherMode.provider,
        model: config.bigBrotherMode.model,
        delegateAll: config.bigBrotherMode.delegateAll,
        escalateOnStuck: config.bigBrotherMode.escalateOnStuck,
        escalateOnRepeatedFailures: config.bigBrotherMode.escalateOnRepeatedFailures,
        maxRetries: config.bigBrotherMode.maxRetries,
        updatedBy: user.username,
      },
      actor: user.username,
    });

    const shouldPrewarm = nextEnabled && (
      !previousEnabled
      || previousProvider !== nextProvider
      || previousModel !== config.bigBrotherMode.model
      || previousEffort !== config.bigBrotherMode.reasoningEffort
    );
    if (shouldPrewarm) {
      const prewarmModel = config.bigBrotherMode.model;
      const prewarmEffort = config.bigBrotherMode.reasoningEffort;
      void warmEscalationBackend(nextProvider, {
        username: user.username,
        model: prewarmModel,
        reasoningEffort: prewarmEffort,
      }).catch(error => {
        audit({
          level: 'warn',
          category: 'system',
          event: 'big_brother_prewarm_failed',
          details: {
            provider: nextProvider,
            model: prewarmModel,
            error: error instanceof Error ? error.message : String(error),
          },
          actor: user.username,
        });
      });
    }

    return successResponse({
      success: true,
      config: config.bigBrotherMode,
    });
  } catch (error) {
    console.error('[big-brother-config] POST error:', error);
    return {
      status: 500,
      error: 'Failed to update Big Brother config',
    };
  }
}
