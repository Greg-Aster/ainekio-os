/** Existing agent controls delegate to the profile model-settings owner. */
import type { UnifiedRequest, UnifiedResponse } from '../types.js'
import { successResponse } from '../types.js'
import { loadModelRegistry, updateModelGlobalSettings } from '../../models/model-resolver.js'
import { isProfileLockedError } from '../../profiles/profile-sync.js'
import { audit } from '../../system/audit.js'
import { getProfileLockReason } from '../profile-lock.js'
function requireOwnerUnlocked(req: UnifiedRequest): UnifiedResponse | null {
  if (
    !req?.user?.isAuthenticated
    || (req.user.role as string) === 'anonymous'
    || typeof req.user.username !== 'string'
    || !req.user.username.trim()
  ) {
    return { status: 401, error: 'Authentication required' }
  }
  if (req.user.role !== 'owner') {
    return { status: 403, error: 'Owner role required' }
  }
  const lockReason = getProfileLockReason(req.user.username)
  if (lockReason) {
    return { status: 423, error: lockReason }
  }
  return null
}

export async function handleGetAgentConfig(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerUnlocked(req)
  if (denied) return denied
  try {
    const registry = loadModelRegistry(false, req.user.username)
    return successResponse({ success: true, config: { includePersonaSummary: registry.globalSettings?.includePersonaSummary !== false } })
  } catch (error) {
    if (isProfileLockedError(error)) {
      return { status: 423, error: (error as Error).message }
    }
    console.error('[agent-config] GET error:', error)
    return { status: 500, error: 'Failed to load agent config' }
  }
}

export async function handleSetAgentConfig(req: UnifiedRequest): Promise<UnifiedResponse> {
  const denied = requireOwnerUnlocked(req)
  if (denied) return denied
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    return { status: 400, error: 'Supply includePersonaSummary as a boolean.' }
  }
  try {
    const config = updateModelGlobalSettings(req.user.username, req.body)
    audit({ level: 'info', category: 'security', event: 'agent_config_updated', details: config, actor: req.user.username })
    return successResponse({ success: true, config })
  } catch (error) {
    if (isProfileLockedError(error)) {
      return { status: 423, error: (error as Error).message }
    }
    const message = (error as Error).message || ''
    if (message.startsWith('Supply includePersonaSummary')) {
      return { status: 400, error: message }
    }
    console.error('[agent-config] POST error:', error)
    return { status: 500, error: 'Failed to save agent config' }
  }
}
