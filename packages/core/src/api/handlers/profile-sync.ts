/** Thin profile-sync transport over the canonical Core owners. */

import { audit } from '../../system/audit.js'
import type { EpisodicEvent } from '../../memory/memory.js'
import { scanEpisodicMemoryRecords } from '../../memory/memory.js'
import {
  SyncValidationError,
  exportProfileSyncBundle,
  importProfileSyncBundle,
  isProfileLockedError,
} from '../../profiles/profile-sync.js'
import { getUserByUsername, verifyUserPassword } from '../../auth/users.js'
import type { UnifiedRequest, UnifiedResponse } from '../types.js'
import { successResponse } from '../types.js'

const MAX_MEMORY_PAGE_SIZE = 100
const MAX_EXCLUDED_MEMORY_IDS = 100
const MAX_MEMORY_DAYS = 3650

type SyncAuthResult =
  | { ok: true; username: string }
  | { ok: false; status: 401 | 403; error: string }

function authenticatedSyncUsername(req: UnifiedRequest): SyncAuthResult {
  const hasBodyCredentials =
    req.method === 'POST' &&
    Boolean(req.body && typeof req.body === 'object' && !Array.isArray(req.body)) &&
    ('username' in req.body || 'password' in req.body)

  if (hasBodyCredentials) {
    const { username, password } = req.body as { username?: unknown; password?: unknown }
    if (typeof username !== 'string' || !username.trim() || typeof password !== 'string' || password.length === 0) {
      audit({
        level: 'warn',
        category: 'security',
        event: 'profile_sync_auth_failed',
        actor: typeof username === 'string' && username.trim() ? username.trim() : 'anonymous',
        details: { path: req.path, reason: 'invalid_credentials_format' },
      })
      return { ok: false, status: 401, error: 'Valid profile credentials are required' }
    }

    const targetUser = getUserByUsername(username)
    if (!targetUser || targetUser.role === 'guest') {
      audit({
        level: 'warn',
        category: 'security',
        event: 'profile_sync_auth_failed',
        actor: username,
        details: { path: req.path, reason: targetUser?.role === 'guest' ? 'guest_role_rejected' : 'user_not_found' },
      })
      return { ok: false, status: 401, error: 'Valid profile credentials are required' }
    }

    if (!verifyUserPassword(username, password)) {
      audit({
        level: 'warn',
        category: 'security',
        event: 'profile_sync_auth_failed',
        actor: username,
        details: { path: req.path, reason: 'invalid_password' },
      })
      return { ok: false, status: 401, error: 'Valid profile credentials are required' }
    }

    audit({
      level: 'info',
      category: 'security',
      event: 'profile_sync_auth_succeeded',
      actor: username,
      details: { path: req.path, method: 'body_credentials' },
    })
    return { ok: true, username }
  }

  if (!req.user.isAuthenticated) {
    return { ok: false, status: 401, error: 'Valid profile credentials are required' }
  }
  if (req.user.role === 'guest') {
    return { ok: false, status: 403, error: 'Guest users cannot access profile sync' }
  }
  return { ok: true, username: req.user.username }
}

function positiveInteger(value: unknown, field: string, maximum: number, fallback?: number): number {
  if (value === undefined || value === null || value === '') {
    if (fallback !== undefined) return fallback
    throw new SyncValidationError(`${field} is required`)
  }
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new SyncValidationError(`${field} must be a positive integer no greater than ${maximum}`)
  }
  return parsed
}

function nonNegativeInteger(value: unknown, field: string): number {
  const parsed = value === undefined || value === null || value === '' ? 0 : Number(value)
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new SyncValidationError(`${field} must be a non-negative integer`)
  }
  return parsed
}

function memoryQuery(req: UnifiedRequest): Record<string, unknown> {
  return req.method === 'POST' && req.body && typeof req.body === 'object' && !Array.isArray(req.body)
    ? { ...(req.query ?? {}), ...req.body }
    : { ...(req.query ?? {}) }
}

function excludedIds(value: unknown): Set<string> {
  if (value === undefined || value === null || value === '') return new Set()
  const values = Array.isArray(value) ? value : String(value).split(',')
  if (values.length > MAX_EXCLUDED_MEMORY_IDS) {
    throw new SyncValidationError(`exclude must contain at most ${MAX_EXCLUDED_MEMORY_IDS} memory ids`)
  }
  const normalized = values.map(item => String(item).trim()).filter(Boolean)
  if (normalized.some(item => item.length > 256)) {
    throw new SyncValidationError('Memory ids must not exceed 256 characters')
  }
  return new Set(normalized)
}

function cutoffTimestamp(query: Record<string, unknown>): number | null {
  if (query.since !== undefined && query.since !== null && query.since !== '') {
    if (typeof query.since !== 'string') throw new SyncValidationError('since must be an ISO timestamp')
    const parsed = Date.parse(query.since)
    if (Number.isNaN(parsed)) throw new SyncValidationError('since must be an ISO timestamp')
    return parsed
  }
  if (query.days !== undefined && query.days !== null && query.days !== '') {
    const days = positiveInteger(query.days, 'days', MAX_MEMORY_DAYS)
    return Date.now() - days * 24 * 60 * 60 * 1000
  }
  return null
}

function collectMemories(username: string): EpisodicEvent[] {
  const memories: EpisodicEvent[] = []
  const failures: string[] = []
  for (const outcome of scanEpisodicMemoryRecords(username)) {
    if (outcome.status === 'record') memories.push(outcome.record.event)
    else failures.push(`${outcome.relativePath}: ${outcome.error}`)
  }
  if (failures.length > 0) throw new Error(`Cannot export all episodic memories: ${failures.join('; ')}`)
  return memories
}

function errorStatus(error: unknown): number {
  if (error instanceof SyncValidationError) return 400
  if (isProfileLockedError(error)) return 423
  return 500
}

/** POST /api/profile-sync/export-priority */
export async function handleExportPriorityProfile(req: UnifiedRequest): Promise<UnifiedResponse> {
  const auth = authenticatedSyncUsername(req)
  if (!auth.ok) return { status: auth.status, error: auth.error }
  try {
    return successResponse(await exportProfileSyncBundle(auth.username))
  } catch (error) {
    return { status: errorStatus(error), error: (error as Error).message }
  }
}

/** POST /api/profile-sync/import */
export async function handleImportProfile(req: UnifiedRequest): Promise<UnifiedResponse> {
  if (!req.user.isAuthenticated) return { status: 401, error: 'Authentication required' }
  if (req.user.role === 'guest') return { status: 403, error: 'Guest users cannot import profile data' }
  try {
    const result = await importProfileSyncBundle(req.user.username, req.body, {
      expectedSourceUsername: req.user.username,
    })
    if (!result.success) {
      const locked = result.errors.some(err => /profile is locked|please unlock/i.test(err))
      return { status: locked ? 423 : 500, data: result, error: result.errors.join('; ') }
    }
    return successResponse({ ...result, username: req.user.username })
  } catch (error) {
    return { status: errorStatus(error), error: (error as Error).message }
  }
}

/** GET/POST /api/profile-sync/memories */
export async function handleGetProfileMemories(req: UnifiedRequest): Promise<UnifiedResponse> {
  const auth = authenticatedSyncUsername(req)
  if (!auth.ok) return { status: auth.status, error: auth.error }
  try {
    const query = memoryQuery(req)
    const offset = nonNegativeInteger(query.offset, 'offset')
    const limit = positiveInteger(query.limit, 'limit', MAX_MEMORY_PAGE_SIZE, MAX_MEMORY_PAGE_SIZE)
    const cutoff = cutoffTimestamp(query)
    const exclude = excludedIds(query.exclude)
    const memories = collectMemories(auth.username)
      .filter(memory => cutoff === null || Date.parse(memory.timestamp) > cutoff)
      .filter(memory => !exclude.has(memory.id))
      .sort((left, right) => Date.parse(right.timestamp) - Date.parse(left.timestamp))
    const page = memories.slice(offset, offset + limit)
    return successResponse({
      memories: page,
      hasMore: offset + page.length < memories.length,
      total: memories.length,
      offset,
      limit,
      filtered: cutoff !== null,
    })
  } catch (error) {
    return { status: errorStatus(error), error: (error as Error).message }
  }
}
