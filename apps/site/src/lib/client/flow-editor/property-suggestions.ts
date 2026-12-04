import type { PropertySchema } from '@metahuman/core/nodes/types'
import { apiFetch, readJsonSafe } from '../api-config'

export interface PropertySuggestion {
  value: string
  label: string
}

interface EnvironmentSessionSummary {
  sessionId?: unknown
  environmentId?: unknown
  adapter?: unknown
  status?: unknown
}

export function parseEnvironmentSessionSuggestions(payload: unknown): PropertySuggestion[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return []
  const sessions = (payload as { sessions?: unknown }).sessions
  if (!Array.isArray(sessions)) return []

  return sessions.flatMap((candidate): PropertySuggestion[] => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return []
    const session = candidate as EnvironmentSessionSummary
    if (typeof session.sessionId !== 'string' || !session.sessionId.trim()) return []

    const details = [session.environmentId, session.adapter, session.status]
      .filter((value): value is string => typeof value === 'string' && Boolean(value.trim()))
    return [{
      value: session.sessionId,
      label: details.length ? details.join(' · ') : session.sessionId,
    }]
  })
}

export async function loadPropertySuggestions(
  source: NonNullable<PropertySchema['suggestions']>,
  signal?: AbortSignal,
): Promise<PropertySuggestion[]> {
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
  }
  if (source === 'environment-expressions') {
    const response = await apiFetch('/api/environment-bridge/status?view=expression-options', { signal })
    const payload = await readJsonSafe<{ error?: string }>(response)
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
    }
    if (!response.ok) {
      throw new Error(payload?.error || `Expression library is unavailable (${response.status})`)
    }
    return parseExpressionSuggestions(payload)
  }
  if (source !== 'environment-sessions') return []

  const response = await apiFetch('/api/environment-bridge/status?view=session-options', { signal })
  const payload = await readJsonSafe<{ error?: string }>(response)
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException('The operation was aborted.', 'AbortError')
  }
  if (!response.ok) {
    throw new Error(payload?.error || `Environment sessions are unavailable (${response.status})`)
  }
  return parseEnvironmentSessionSuggestions(payload)
}

export function parseExpressionSuggestions(payload: unknown): PropertySuggestion[] {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return []
  const library = (payload as { expressionLibrary?: unknown }).expressionLibrary
  if (!Array.isArray(library)) return []
  return library.flatMap((candidate): PropertySuggestion[] => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return []
    const entry = candidate as { name?: unknown; label?: unknown }
    const name = typeof entry.name === 'string' ? entry.name.trim() : ''
    const label = typeof entry.label === 'string' ? entry.label.trim() : ''
    return name && label ? [{ value: name, label }] : []
  })
}
