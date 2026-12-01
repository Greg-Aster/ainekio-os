import { audit } from '../../audit.js'
import {
  loadPsychoanalyzerConfig,
  mergePsychoanalyzerConfig,
  savePsychoanalyzerConfig,
} from '../../psychoanalyzer-config.js'
import type { UnifiedRequest, UnifiedResponse } from '../types.js'
import { successResponse } from '../types.js'

function isProfileLockedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /profile is locked|please unlock/i.test(message)
}

export async function handleGetPsychoanalyzerConfig(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req.user.isAuthenticated) return { status: 401, error: 'Authentication required' }
  if (req.user.role !== 'owner') return { status: 403, error: 'Only owner can view psychoanalyzer config' }
  try {
    return successResponse({
      success: true,
      config: await loadPsychoanalyzerConfig(req.user.username),
    })
  } catch (error) {
    if (isProfileLockedError(error)) {
      return { status: 423, error: (error as Error).message }
    }
    console.error('[psychoanalyzer-config] Failed to load config:', error)
    return { status: 500, error: (error as Error).message }
  }
}

export async function handleSetPsychoanalyzerConfig(req: UnifiedRequest): Promise<UnifiedResponse> {
  const { user, body } = req
  if (!user.isAuthenticated) return { status: 401, error: 'Authentication required' }
  if (user.role !== 'owner') return { status: 403, error: 'Only owner can update psychoanalyzer config' }

  let current
  try {
    current = await loadPsychoanalyzerConfig(user.username)
  } catch (error) {
    if (isProfileLockedError(error)) {
      return { status: 423, error: (error as Error).message }
    }
    console.error('[psychoanalyzer-config] Failed to load config for update:', error)
    return { status: 500, error: (error as Error).message }
  }

  let config
  try {
    config = mergePsychoanalyzerConfig(current, body)
  } catch (error) {
    return { status: 400, error: (error as Error).message }
  }

  try {
    await savePsychoanalyzerConfig(user.username, config)
    audit({
      level: 'info',
      category: 'system',
      event: 'psychoanalyzer_config_updated',
      details: { fields: Object.keys(body ?? {}) },
      actor: user.username,
    })
    return successResponse({ success: true, config })
  } catch (error) {
    if (isProfileLockedError(error)) {
      return { status: 423, error: (error as Error).message }
    }
    console.error('[psychoanalyzer-config] Failed to update config:', error)
    return { status: 500, error: (error as Error).message }
  }
}
