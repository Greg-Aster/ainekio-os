/**
 * Agency Config API Handlers
 *
 * Owner-only unified handlers for agency system configuration.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import { audit } from '../../system/audit.js';
import { loadConfig, validateConfig } from '../../agency/config.js';
import { saveAgencyConfig } from '../../agency/storage.js';
import { DESIRE_SOURCE_WEIGHTS, type AgencyConfig, type DesireSource } from '../../agency/types.js';
import { isBackendId } from '../../models/escalation-constants.js';
import {
  agencyFailure,
  agencySuccess,
  isPlainObject,
  mapAgencyHandlerError,
  rejectUnknownKeys,
  requireOwnerAgencyAccess,
  validatePlainObjectBody,
} from './agency-access.js';

const TOP_LEVEL_KEYS = new Set([
  'enabled',
  'mode',
  'thresholds',
  'sources',
  'limits',
  'riskPolicy',
  'execution',
  'logging',
]);
const THRESHOLD_KEYS = new Set(['activation', 'autoApprove', 'decay']);
// Retired dead fields (minStrength, reinforcementBoost, logToTerminal) are explicitly excluded.
const DECAY_KEYS = new Set(['enabled', 'ratePerDay', 'initialStrength']);
const SOURCE_ITEM_KEYS = new Set(['enabled', 'weight']);
const LIMIT_KEYS = new Set(['maxActiveDesires', 'maxPendingDesires', 'maxDailyExecutions', 'retentionDays']);
const RETENTION_KEYS = new Set(['completed', 'rejected', 'abandoned']);
const RISK_POLICY_KEYS = new Set([
  'reviewBypass',
  'autoApproveRisk',
  'requireApprovalRisk',
  'blockRisk',
  'autoApproveTrustLevel',
]);
const EXECUTION_KEYS = new Set([
  'preferredBackend',
  'fallbackBackend',
  'feasibilityCheckEnabled',
  'maxPlanRetries',
]);
const LOGGING_KEYS = new Set(['verbose', 'logToInnerDialogue']);

function validateAgencyConfigPatch(raw: Record<string, unknown>): UnifiedResponse | null {
  const unknownTop = rejectUnknownKeys(raw, TOP_LEVEL_KEYS, 'agency configuration field');
  if (unknownTop) return unknownTop;

  if (raw.thresholds !== undefined) {
    if (!isPlainObject(raw.thresholds)) {
      return agencyFailure('thresholds must be an object', 400);
    }
    const unknownThreshold = rejectUnknownKeys(raw.thresholds, THRESHOLD_KEYS, 'thresholds field');
    if (unknownThreshold) return unknownThreshold;
    if (raw.thresholds.decay !== undefined) {
      if (!isPlainObject(raw.thresholds.decay)) {
        return agencyFailure('thresholds.decay must be an object', 400);
      }
      const unknownDecay = rejectUnknownKeys(raw.thresholds.decay, DECAY_KEYS, 'thresholds.decay field');
      if (unknownDecay) return unknownDecay;
    }
  }

  if (raw.sources !== undefined) {
    if (!isPlainObject(raw.sources)) {
      return agencyFailure('sources must be an object', 400);
    }
    for (const [sourceKey, sourceVal] of Object.entries(raw.sources)) {
      if (!Object.prototype.hasOwnProperty.call(DESIRE_SOURCE_WEIGHTS, sourceKey)) {
        return agencyFailure(`Unsupported desire source: ${sourceKey}`, 400);
      }
      if (!isPlainObject(sourceVal)) {
        return agencyFailure(`sources.${sourceKey} must be an object`, 400);
      }
      const unknownSourceField = rejectUnknownKeys(sourceVal, SOURCE_ITEM_KEYS, `sources.${sourceKey} field`);
      if (unknownSourceField) return unknownSourceField;
    }
  }

  if (raw.limits !== undefined) {
    if (!isPlainObject(raw.limits)) {
      return agencyFailure('limits must be an object', 400);
    }
    const unknownLimit = rejectUnknownKeys(raw.limits, LIMIT_KEYS, 'limits field');
    if (unknownLimit) return unknownLimit;
    if (raw.limits.retentionDays !== undefined) {
      if (!isPlainObject(raw.limits.retentionDays)) {
        return agencyFailure('limits.retentionDays must be an object', 400);
      }
      const unknownRetention = rejectUnknownKeys(raw.limits.retentionDays, RETENTION_KEYS, 'limits.retentionDays field');
      if (unknownRetention) return unknownRetention;
    }
  }

  if (raw.riskPolicy !== undefined) {
    if (!isPlainObject(raw.riskPolicy)) {
      return agencyFailure('riskPolicy must be an object', 400);
    }
    const unknownRisk = rejectUnknownKeys(raw.riskPolicy, RISK_POLICY_KEYS, 'riskPolicy field');
    if (unknownRisk) return unknownRisk;
  }

  if (raw.execution !== undefined) {
    if (!isPlainObject(raw.execution)) {
      return agencyFailure('execution must be an object', 400);
    }
    const unknownExecution = rejectUnknownKeys(raw.execution, EXECUTION_KEYS, 'execution field');
    if (unknownExecution) return unknownExecution;
    if (raw.execution.preferredBackend !== undefined && !isBackendId(raw.execution.preferredBackend)) {
      return agencyFailure('execution.preferredBackend is not a supported escalation backend', 400);
    }
    if (raw.execution.fallbackBackend !== undefined && !isBackendId(raw.execution.fallbackBackend)) {
      return agencyFailure('execution.fallbackBackend is not a supported escalation backend', 400);
    }
  }

  if (raw.logging !== undefined) {
    if (!isPlainObject(raw.logging)) {
      return agencyFailure('logging must be an object', 400);
    }
    const unknownLogging = rejectUnknownKeys(raw.logging, LOGGING_KEYS, 'logging field');
    if (unknownLogging) return unknownLogging;
  }

  return null;
}

/**
 * GET /api/agency/config - Get agency configuration (owner only)
 */
export async function handleGetAgencyConfig(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAgencyAccess(req, {
    unauthMessage: 'Authentication required to view agency config.',
    forbiddenMessage: 'Owner role required to view agency config.',
  });
  if (denied) return denied;

  const username = req.user.username.trim();

  try {
    const config = await loadConfig(username);
    return agencySuccess({ config });
  } catch (error) {
    return mapAgencyHandlerError(error, 'Failed to load agency configuration', {
      logPrefix: '[agency-config] GET',
    });
  }
}

/**
 * PUT /api/agency/config - Update agency configuration (owner only)
 * Body: Partial<AgencyConfig>
 */
export async function handleSetAgencyConfig(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAgencyAccess(req, {
    unauthMessage: 'Authentication required to update agency config.',
    forbiddenMessage: 'Owner role required to update agency config.',
  });
  if (denied) return denied;

  const parsedBody = validatePlainObjectBody(req.body, 'Agency configuration');
  if (!parsedBody.ok) return parsedBody.response;

  const patchError = validateAgencyConfigPatch(parsedBody.value);
  if (patchError) return patchError;

  const username = req.user.username.trim();
  const updates = parsedBody.value as Partial<AgencyConfig>;

  try {
    const currentConfig = await loadConfig(username);

    const mergedSources: AgencyConfig['sources'] = { ...currentConfig.sources };
    if (updates.sources) {
      for (const [key, patch] of Object.entries(updates.sources)) {
        const sourceKey = key as DesireSource;
        mergedSources[sourceKey] = {
          ...currentConfig.sources[sourceKey],
          ...patch,
        };
      }
    }

    const updatedConfig: AgencyConfig = {
      ...currentConfig,
      ...(updates.enabled !== undefined ? { enabled: updates.enabled } : {}),
      ...(updates.mode !== undefined ? { mode: updates.mode } : {}),
      thresholds: {
        ...currentConfig.thresholds,
        ...(updates.thresholds || {}),
        decay: {
          ...currentConfig.thresholds.decay,
          ...(updates.thresholds?.decay || {}),
        },
      },
      sources: mergedSources,
      limits: {
        ...currentConfig.limits,
        ...(updates.limits || {}),
        retentionDays: {
          ...currentConfig.limits.retentionDays,
          ...(updates.limits?.retentionDays || {}),
        },
      },
      riskPolicy: {
        ...currentConfig.riskPolicy,
        ...(updates.riskPolicy || {}),
      },
      execution: {
        ...currentConfig.execution,
        ...(updates.execution || {}),
      },
      logging: {
        ...currentConfig.logging,
        ...(updates.logging || {}),
      },
    };

    const validation = validateConfig(updatedConfig);
    if (!validation.valid) {
      return agencyFailure(validation.errors.join('; '), 400);
    }

    await saveAgencyConfig(updatedConfig, username);

    audit({
      category: 'agent',
      level: 'info',
      event: 'agency_config_updated',
      actor: username,
      details: {
        updates: Object.keys(updates),
      },
    });

    return agencySuccess({
      config: updatedConfig,
      success: true,
    });
  } catch (error) {
    return mapAgencyHandlerError(error, 'Failed to update agency configuration', {
      logPrefix: '[agency-config] PUT',
    });
  }
}
