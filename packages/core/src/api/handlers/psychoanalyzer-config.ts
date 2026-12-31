import { audit } from '../../system/audit.js'
import {
  loadPsychoanalyzerConfig,
  mergePsychoanalyzerConfig,
  savePsychoanalyzerConfig,
} from '../../settings/psychoanalyzer-config.js'
import type { UnifiedRequest, UnifiedResponse } from '../types.js'
import {
  agencyFailure,
  agencySuccess,
  isPlainObject,
  mapAgencyHandlerError,
  requireOwnerAgencyAccess,
  sanitizeClientErrorMessage,
  validatePlainObjectBody,
} from './agency-access.js'

const MAX_TAG_ARRAY_LENGTH = 100
const MAX_TAG_STRING_LENGTH = 128

function validateStringArrayBound(
  value: unknown,
  label: string,
): UnifiedResponse | null {
  if (value === undefined) return null
  if (!Array.isArray(value)) {
    return agencyFailure(`${label} must be an array of strings`, 400)
  }
  if (value.length > MAX_TAG_ARRAY_LENGTH) {
    return agencyFailure(`${label} must contain at most ${MAX_TAG_ARRAY_LENGTH} items`, 400)
  }
  for (const item of value) {
    if (typeof item !== 'string' || item.length > MAX_TAG_STRING_LENGTH) {
      return agencyFailure(
        `${label} items must be strings of at most ${MAX_TAG_STRING_LENGTH} characters`,
        400,
      )
    }
  }
  return null
}

export async function handleGetPsychoanalyzerConfig(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAgencyAccess(req, {
    forbiddenMessage: 'Only owner can view psychoanalyzer config',
  })
  if (denied) return denied

  const username = req.user.username.trim()
  try {
    return agencySuccess({
      success: true,
      config: await loadPsychoanalyzerConfig(username),
    })
  } catch (error) {
    return mapAgencyHandlerError(error, 'Failed to load psychoanalyzer configuration', {
      logPrefix: '[psychoanalyzer-config] GET',
    })
  }
}

export async function handleSetPsychoanalyzerConfig(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerAgencyAccess(req, {
    forbiddenMessage: 'Only owner can update psychoanalyzer config',
  })
  if (denied) return denied

  const parsedBody = validatePlainObjectBody(req.body, 'Psychoanalyzer configuration')
  if (!parsedBody.ok) return parsedBody.response

  const body = parsedBody.value
  if (body.memorySelection !== undefined) {
    if (!isPlainObject(body.memorySelection)) {
      return agencyFailure('memorySelection must be an object', 400)
    }
    const excludeErr = validateStringArrayBound(
      body.memorySelection.excludeTypes,
      'memorySelection.excludeTypes',
    )
    if (excludeErr) return excludeErr
    const tagsErr = validateStringArrayBound(
      body.memorySelection.priorityTags,
      'memorySelection.priorityTags',
    )
    if (tagsErr) return tagsErr
  }

  const username = req.user.username.trim()

  let current
  try {
    current = await loadPsychoanalyzerConfig(username)
  } catch (error) {
    return mapAgencyHandlerError(error, 'Failed to load psychoanalyzer configuration', {
      logPrefix: '[psychoanalyzer-config] POST load',
    })
  }

  let config
  try {
    config = mergePsychoanalyzerConfig(current, body)
  } catch (error) {
    return agencyFailure(
      sanitizeClientErrorMessage(
        error instanceof Error ? error.message : String(error),
        'Invalid psychoanalyzer configuration',
      ),
      400,
    )
  }

  try {
    await savePsychoanalyzerConfig(username, config)
    audit({
      level: 'info',
      category: 'system',
      event: 'psychoanalyzer_config_updated',
      details: { fields: Object.keys(body) },
      actor: username,
    })
    return agencySuccess({ success: true, config })
  } catch (error) {
    return mapAgencyHandlerError(error, 'Failed to update psychoanalyzer configuration', {
      logPrefix: '[psychoanalyzer-config] POST save',
    })
  }
}
