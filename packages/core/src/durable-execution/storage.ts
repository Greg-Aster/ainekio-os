import { profileDataCodec, resolvePath } from '../storage/storage-client.js'
import { ExecutionStore } from './store.js'
import { getAuthenticatedRuntimeId } from '../auth/sessions.js'

/** One profile-resolved database for graph checkpoints, events and pending effects. */
export function openExecutionStore(username: string): ExecutionStore {
  if (!username.trim()) throw new Error('Durable execution requires a profile owner')
  const resolved = resolvePath({ username, category: 'state', subcategory: 'sessions', relativePath: 'executions.sqlite' })
  if (!resolved.success || !resolved.path) throw new Error(resolved.error || 'Execution storage is unavailable')
  if (resolved.usingFallback) {
    throw new Error(`Execution storage is unavailable: profile is in read-only fallback mode (${resolved.error || 'primary storage unavailable'})`)
  }
  return new ExecutionStore(resolved.path, profileDataCodec(username), getAuthenticatedRuntimeId())
}
