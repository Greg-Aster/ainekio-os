/**
 * Training Dataset Stats API Handler
 *
 * GET statistics about available training data.
 * Works for both web (Astro) and mobile (nodejs-mobile).
 */

import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import {
  inspectTrainingDataset,
  selectPersonalizationDataset,
  trainingPersonaContext,
  readTrainingDatasetHistory,
} from '../../training/training-dataset.js';
import { isPersonaPromptInjectionEnabled } from '../../persona/persona-lora-lifecycle.js';
import { readTrainingDataSettings } from '../../training/training-config.js';
import type { CognitiveMode } from '../../training/training-schema.js';
import {
  mapTrainingHandlerError,
  requireOwnerTrainingAccess,
  trainingFailure,
  trainingSuccess,
} from './training-access.js';

const VALID_COGNITIVE_MODES = new Set<CognitiveMode>(['dual', 'agent', 'emulation', 'environment']);

function parseStrictBoundedInteger(
  raw: string | undefined,
  min: number,
  max: number,
): { ok: true; value: number | undefined } | { ok: false } {
  if (raw === undefined) return { ok: true, value: undefined };
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return { ok: false };
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    return { ok: false };
  }
  return { ok: true, value: parsed };
}

/**
 * GET /api/training/dataset-stats - Get training dataset statistics
 */
export async function handleGetTrainingDatasetStats(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerTrainingAccess(req);
  if (denied) return denied;

  const query = req.query ?? {};

  let maxSamples: number | null | undefined;
  if (query.maxSamples !== undefined) {
    if (query.maxSamples === 'all') {
      maxSamples = null;
    } else {
      const parsed = parseStrictBoundedInteger(query.maxSamples, 1, 1_000_000);
      if (!parsed.ok) {
        return trainingFailure('maxSamples must be "all" or an integer from 1 to 1000000', 400);
      }
      maxSamples = parsed.value;
    }
  }

  const recentDays = parseStrictBoundedInteger(query.recentDays, 1, 36_500);
  if (!recentDays.ok) {
    return trainingFailure('recentDays must be an integer from 1 to 36500', 400);
  }

  const olderSamples = parseStrictBoundedInteger(query.olderSamples, 0, 1_000_000);
  if (!olderSamples.ok) {
    return trainingFailure('olderSamples must be an integer from 0 to 1000000', 400);
  }

  const oldSamples = parseStrictBoundedInteger(query.oldSamples, 0, 1_000_000);
  if (!oldSamples.ok) {
    return trainingFailure('oldSamples must be an integer from 0 to 1000000', 400);
  }

  if (
    olderSamples.value !== undefined
    && oldSamples.value !== undefined
    && olderSamples.value !== oldSamples.value
  ) {
    return trainingFailure('olderSamples and oldSamples cannot conflict', 400);
  }

  let modeFilter: CognitiveMode | undefined;
  if (query.modeFilter !== undefined) {
    if (!VALID_COGNITIVE_MODES.has(query.modeFilter as CognitiveMode)) {
      return trainingFailure('modeFilter must be dual, agent, emulation, or environment', 400);
    }
    modeFilter = query.modeFilter as CognitiveMode;
  }

  const username = req.user.username.trim();
  try {
    const inspection = inspectTrainingDataset(username);
    const settings = readTrainingDataSettings(username);
    const selected = selectPersonalizationDataset(inspection, settings, {
      maxSamples,
      recentDays: recentDays.value,
      olderSamples: olderSamples.value ?? oldSamples.value,
      modeFilter,
      graduatedPersonaStage: !isPersonaPromptInjectionEnabled(username),
      personaContexts: {
        'human-continuation': trainingPersonaContext(username, settings, 'human-continuation'),
        'assistant-continuation': trainingPersonaContext(username, settings, 'assistant-continuation'),
      },
      history: readTrainingDatasetHistory(username),
    });
    return trainingSuccess({
      ...inspection.stats,
      selection: {
        trainingSamples: selected.train.length,
        evaluationSamples: selected.evaluation.length,
        objective: settings.objective,
        objectivesByMode: settings.objectivesByMode,
        cutoff: selected.cutoff,
        excluded: selected.excluded,
      },
      errors: inspection.errors,
    });
  } catch (error) {
    return mapTrainingHandlerError(error, 'Failed to load training dataset statistics', {
      logPrefix: '[training-dataset-stats]',
    });
  }
}
