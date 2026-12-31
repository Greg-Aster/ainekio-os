/** Authenticated transport for per-profile remote sync configuration. */

import {
  SyncValidationError,
  clearProfileSyncConfig,
  isProfileLockedError,
  loadProfileSyncConfig,
  profileSyncConfigSummary,
  saveProfileSyncConfig,
  validateProfileSyncConfig,
} from '../../profiles/profile-sync.js'
import type { UnifiedRequest, UnifiedResponse } from '../types.js'
import { successResponse } from '../types.js'

function requireUser(req: UnifiedRequest): UnifiedResponse | null {
  if (!req.user.isAuthenticated) return { status: 401, error: 'Authentication required' }
  if (req.user.role === 'guest') return { status: 403, error: 'Guest users cannot manage profile sync configuration' }
  return null
}

function errorStatus(error: unknown): number {
  if (error instanceof SyncValidationError) return 400
  if (isProfileLockedError(error)) return 423
  return 500
}

export async function handleGetProfileSyncConfig(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireUser(req)
  if (authError) return authError
  try {
    return successResponse(profileSyncConfigSummary(await loadProfileSyncConfig(req.user.username)))
  } catch (error) {
    return { status: errorStatus(error), error: (error as Error).message }
  }
}

export async function handlePutProfileSyncConfig(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireUser(req)
  if (authError) return authError
  try {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
      throw new SyncValidationError('Sync server configuration must be an object')
    }
    const { serverUrl, username, password } = req.body as Record<string, unknown>
    // Validate client-editable fields first and ignore any client-forged checkpoint fields
    const validated = validateProfileSyncConfig({ serverUrl, username, password })
    const existing = await loadProfileSyncConfig(req.user.username)
    return successResponse(await saveProfileSyncConfig(req.user.username, {
      ...validated,
      lastSyncAt: existing?.lastSyncAt,
      lastMemorySyncAt: existing?.lastMemorySyncAt,
    }))
  } catch (error) {
    return { status: errorStatus(error), error: (error as Error).message }
  }
}

export async function handleDeleteProfileSyncConfig(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireUser(req)
  if (authError) return authError
  try {
    await clearProfileSyncConfig(req.user.username)
    return successResponse({ success: true })
  } catch (error) {
    return { status: errorStatus(error), error: (error as Error).message }
  }
}
