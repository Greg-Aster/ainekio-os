/** Thin credentials-sync transport over the canonical Profile Sync owner. */

import { audit } from '../../system/audit.js'
import {
  SyncValidationError,
  applySyncableCredentials,
  getSyncableCredentials,
  isProfileLockedError,
  type SyncableCredentials,
} from '../../profiles/profile-sync.js'
import type { UnifiedRequest, UnifiedResponse } from '../types.js'

function requireOwner(req: UnifiedRequest): UnifiedResponse | null {
  if (!req.user.isAuthenticated) return { status: 401, error: 'Authentication required' }
  if (req.user.role === 'guest') return { status: 403, error: 'Guest users cannot access credentials sync' }
  if (req.user.role !== 'owner') return { status: 403, error: 'Owner role required' }
  return null
}

function errorStatus(error: unknown): number {
  if (error instanceof SyncValidationError) return 400
  if (isProfileLockedError(error)) return 423
  return 500
}

/** GET /api/profile-sync/credentials */
export async function handleGetCredentialsSync(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireOwner(req)
  if (authError) return authError
  try {
    const credentials = await getSyncableCredentials(req.user.username)
    audit({
      level: 'info',
      category: 'security',
      event: 'credentials_sync_exported',
      actor: req.user.username,
      details: { username: req.user.username, keys: Object.keys(credentials) },
    })
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      data: { success: true, credentials, syncedAt: new Date().toISOString() },
    }
  } catch (error) {
    const message = (error as Error).message
    audit({
      level: 'error',
      category: 'security',
      event: 'credentials_sync_export_failed',
      actor: req.user.username,
      details: { username: req.user.username, error: message },
    })
    return { status: errorStatus(error), error: message }
  }
}

/** POST /api/profile-sync/credentials */
export async function handleSaveCredentialsSync(req: UnifiedRequest): Promise<UnifiedResponse> {
  const authError = requireOwner(req)
  if (authError) return authError
  const credentials = req.body?.credentials as SyncableCredentials | undefined
  if (!credentials) return { status: 400, error: 'No credentials provided' }
  try {
    const result = await applySyncableCredentials(req.user.username, credentials)
    audit({
      level: result.success ? 'info' : 'warn',
      category: 'security',
      event: 'credentials_sync_applied',
      actor: req.user.username,
      details: { username: req.user.username, saved: result.saved, failedCount: result.errors.length },
    })
    if (!result.success) {
      const locked = result.errors.some(err => /profile is locked|please unlock/i.test(err))
      return { status: locked ? 423 : 500, data: result, error: result.errors.join('; ') }
    }
    return {
      status: 200,
      headers: { 'Cache-Control': 'no-store' },
      data: result,
    }
  } catch (error) {
    const message = (error as Error).message
    audit({
      level: 'warn',
      category: 'security',
      event: 'credentials_sync_apply_failed',
      actor: req.user.username,
      details: { username: req.user.username, error: message },
    })
    return { status: errorStatus(error), error: message }
  }
}
