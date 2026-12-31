import { audit } from '../../system/audit.js';
import {
  loadMoodSettings,
  loadMoodState,
  MoodSettingsValidationError,
  saveMoodSettings,
  validateMoodSettingsUpdate,
  type MoodSettings,
} from '../../settings/mood-settings.js';
import {
  loadPersonaFacetConfig,
  PersonaFacetConfigurationError,
} from '../../persona/persona-facets.js';
import { getTriggerConfigService } from '../../queue/trigger-config-service.js';
import type { UnifiedRequest, UnifiedResponse } from '../types.js';
import {
  agencyFailure,
  agencySuccess,
  isPlainObject,
  mapAgencyHandlerError,
  requireAuthenticatedUserAccess,
  requireNonGuestAccess,
  sanitizeClientErrorMessage,
  validatePlainObjectBody,
} from './agency-access.js';

function failMood(status: number, message: string): UnifiedResponse {
  return agencyFailure(message, status, { success: false, error: message });
}

function moodErrorResponse(error: unknown, fallbackMessage: string): UnifiedResponse {
  return mapAgencyHandlerError(error, fallbackMessage, {
    logPrefix: '[mood-settings]',
    includeDataError: true,
    classify: err => {
      if (err instanceof MoodSettingsValidationError) {
        return { status: 400, message: err.message };
      }
      if (err instanceof PersonaFacetConfigurationError) {
        return { status: 409, message: err.message };
      }
      return null;
    },
  });
}

function snapshot(username: string, includeTrigger: boolean): Record<string, unknown> {
  const trigger = includeTrigger ? getTriggerConfigService().load(false).config.agents.mood : null;
  const facets = loadPersonaFacetConfig(username);
  return {
    success: true,
    settings: loadMoodSettings(username),
    state: loadMoodState(username),
    trigger: trigger ? {
      enabled: trigger.enabled,
      eventCountThreshold: trigger.eventCountThreshold ?? 10,
      idleResetSeconds: trigger.idleResetSeconds ?? 1800,
      eventPattern: trigger.eventPattern,
    } : null,
    facets: Object.fromEntries(Object.entries(facets.facets).map(([id, facet]) => [id, {
      name: facet.name,
      description: facet.description,
      enabled: facet.enabled,
      personaFile: facet.personaFile,
    }])),
    activeFacet: facets.activeFacet,
  };
}

export async function handleGetMoodSettings(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireAuthenticatedUserAccess(req, { includeDataError: true });
  if (denied) return denied;

  const username = req.user.username.trim();
  try {
    return agencySuccess(snapshot(username, req.user.role === 'owner'));
  } catch (error) {
    return moodErrorResponse(error, 'Failed to load Mood settings');
  }
}

export async function handleUpdateMoodSettings(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireNonGuestAccess(req, {
    forbiddenMessage: 'Write access is required to change Mood settings',
    includeDataError: true,
  });
  if (denied) return denied;

  const username = req.user.username.trim();
  const includeTrigger = req.user.role === 'owner';

  try {
    let body: Record<string, unknown> = {};
    if (req.body !== undefined) {
      const parsedBody = validatePlainObjectBody(req.body, 'Mood update body', true);
      if (!parsedBody.ok) return parsedBody.response;
      body = parsedBody.value;
    }

    for (const key of Object.keys(body)) {
      if (key !== 'settings' && key !== 'trigger') {
        return failMood(400, `Unknown Mood update field: ${key}`);
      }
    }
    if (body.trigger !== undefined && req.user.role !== 'owner') {
      return failMood(403, 'Owner permission required to change Mood trigger admission');
    }

    let settingsPatch: Partial<MoodSettings> | undefined;
    if (body.settings !== undefined) {
      if (!isPlainObject(body.settings)) {
        return failMood(400, 'settings must be an object');
      }
      const allowed = new Set<keyof MoodSettings>([
        'bufferSource',
        'maxMessagesPerBuffer',
        'maxContextChars',
        'baselineFacet',
        'overridePersonaDisabled',
        'minimumConfidence',
      ]);
      for (const key of Object.keys(body.settings)) {
        if (!allowed.has(key as keyof MoodSettings)) {
          return failMood(400, `Unknown Mood setting: ${key}`);
        }
      }
      if (Object.keys(body.settings).length > 0) {
        settingsPatch = body.settings as Partial<MoodSettings>;
      }
    }

    let triggerPatch: Record<string, unknown> | undefined;
    if (body.trigger !== undefined) {
      if (!isPlainObject(body.trigger)) {
        return failMood(400, 'trigger must be an object');
      }
      const allowed = new Set(['enabled', 'eventCountThreshold', 'idleResetSeconds']);
      for (const key of Object.keys(body.trigger)) {
        if (!allowed.has(key)) {
          return failMood(400, `Unknown Mood trigger setting: ${key}`);
        }
      }
      triggerPatch = {};
      for (const key of ['enabled', 'eventCountThreshold', 'idleResetSeconds'] as const) {
        if (body.trigger[key] !== undefined) triggerPatch[key] = body.trigger[key];
      }
      if (Object.keys(triggerPatch).length > 0) {
        try {
          getTriggerConfigService().validateUpdate({ agents: { mood: triggerPatch } });
        } catch (triggerError) {
          if (triggerError && typeof triggerError === 'object' && 'code' in triggerError) {
            throw triggerError;
          }
          return failMood(
            400,
            sanitizeClientErrorMessage(
              triggerError instanceof Error ? triggerError.message : String(triggerError),
              'Invalid Mood trigger setting',
            ),
          );
        }
      }
    }

    if (settingsPatch) {
      validateMoodSettingsUpdate(username, settingsPatch);
    }
    snapshot(username, includeTrigger);

    // Persist per-user Mood settings BEFORE mutating global system trigger config
    // so a locked/fallback/invalid user write cannot leave etc/agents.json mutated.
    if (settingsPatch) {
      saveMoodSettings(username, settingsPatch, username);
    }
    if (triggerPatch && Object.keys(triggerPatch).length > 0) {
      getTriggerConfigService().update({ agents: { mood: triggerPatch } }, username);
    }

    if (settingsPatch || (triggerPatch && Object.keys(triggerPatch).length > 0)) {
      audit({
        category: 'system',
        level: 'info',
        event: 'mood_settings_updated',
        actor: username,
        details: {
          settingsFields: settingsPatch ? Object.keys(settingsPatch) : [],
          triggerFields: triggerPatch ? Object.keys(triggerPatch) : [],
        },
      });
    }

    return agencySuccess(snapshot(username, includeTrigger));
  } catch (error) {
    return moodErrorResponse(error, 'Failed to update Mood settings');
  }
}
