import { getUserContext } from '../storage/context.js'
import { loadProviderPolicy } from '../models/llm-config.js'
import { storageClient } from '../storage/storage-client.js'
import { getUserByUsername } from '../auth/users.js'

export interface RunpodConfig {
  apiKey: string | null
  templateId: string | null
  gpuType: string | null
  serverlessEndpointId?: string | null
}

function optionalString(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') throw new Error(`RunPod ${field} must be a string`)
  if (/[\x00-\x1f\x7f]/.test(value)) throw new Error(`RunPod ${field} contains invalid control characters`)
  return value.trim() || null
}

function isGuestOrAnonymous(username: string): boolean {
  const lower = username.trim().toLowerCase()
  return !lower || lower === 'guest' || lower === 'anonymous'
}

function isSystemEnvFallbackAllowed(username: string): boolean {
  const trimmed = username.trim()
  if (isGuestOrAnonymous(trimmed)) {
    return false
  }
  const ctx = getUserContext()
  if (ctx && ctx.username === trimmed && ctx.role !== 'owner') {
    return false
  }
  const user = getUserByUsername(trimmed)
  if (!user || user.role !== 'owner') {
    return false
  }
  return loadProviderPolicy().allowSystemFallback
}

export function loadStoredRunpodConfig(username: string): RunpodConfig {
  const trimmedUsername = typeof username === 'string' ? username.trim() : ''
  if (!trimmedUsername) {
    throw new Error('Username is required to load RunPod configuration')
  }

  let profileConfig: Record<string, unknown> = {}
  if (!isGuestOrAnonymous(trimmedUsername)) {
    const result = storageClient.readSync({
      username: trimmedUsername,
      category: 'config',
      subcategory: 'etc',
      relativePath: 'runpod.json',
      encoding: 'utf8',
    })
    if (!result.success) {
      if (!result.error?.startsWith('File not found:')) {
        throw new Error(result.error || `Failed to read RunPod configuration for ${trimmedUsername}`)
      }
    } else {
      const parsed = JSON.parse(String(result.data)) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('RunPod profile configuration must be a JSON object')
      }
      profileConfig = parsed as Record<string, unknown>
    }
  }

  return {
    apiKey: optionalString(Object.hasOwn(profileConfig, 'apiKey') ? profileConfig.apiKey : null, 'API key'),
    templateId: optionalString(Object.hasOwn(profileConfig, 'templateId') ? profileConfig.templateId : null, 'template ID'),
    gpuType: optionalString(Object.hasOwn(profileConfig, 'gpuType') ? profileConfig.gpuType : null, 'GPU type'),
    serverlessEndpointId: optionalString(
      Object.hasOwn(profileConfig, 'serverlessEndpointId') ? profileConfig.serverlessEndpointId : null,
      'serverless endpoint ID',
    ),
  }
}

export function saveRunpodConfig(username: string, updates: Partial<RunpodConfig>): RunpodConfig {
  const trimmedUsername = typeof username === 'string' ? username.trim() : ''
  if (isGuestOrAnonymous(trimmedUsername)) {
    throw new Error('Cannot persist RunPod configuration for guest or anonymous profile')
  }
  const existing = loadStoredRunpodConfig(trimmedUsername)
  const next: RunpodConfig = {
    apiKey: Object.hasOwn(updates, 'apiKey') ? optionalString(updates.apiKey, 'API key') : existing.apiKey,
    templateId: Object.hasOwn(updates, 'templateId') ? optionalString(updates.templateId, 'template ID') : existing.templateId,
    gpuType: Object.hasOwn(updates, 'gpuType') ? optionalString(updates.gpuType, 'GPU type') : existing.gpuType,
    serverlessEndpointId: Object.hasOwn(updates, 'serverlessEndpointId')
      ? optionalString(updates.serverlessEndpointId, 'serverless endpoint ID')
      : (existing.serverlessEndpointId ?? null),
  }
  const payload: Record<string, string> = {}
  if (next.apiKey) payload.apiKey = next.apiKey
  if (next.templateId) payload.templateId = next.templateId
  if (next.gpuType) payload.gpuType = next.gpuType
  if (next.serverlessEndpointId) payload.serverlessEndpointId = next.serverlessEndpointId

  const writeResult = storageClient.writeSync({
    username: trimmedUsername,
    category: 'config',
    subcategory: 'etc',
    relativePath: 'runpod.json',
    data: `${JSON.stringify(payload, null, 2)}\n`,
    encoding: 'utf8',
    mode: 0o600,
  })
  if (!writeResult.success) {
    throw new Error(writeResult.error || `Failed to save RunPod configuration for ${trimmedUsername}`)
  }
  return next
}

export function loadRunpodConfig(username: string): RunpodConfig {
  const trimmedUsername = typeof username === 'string' ? username.trim() : ''
  if (!trimmedUsername) {
    throw new Error('Username is required to load RunPod configuration')
  }

  const stored = loadStoredRunpodConfig(trimmedUsername)
  const allowEnvFallback = isSystemEnvFallbackAllowed(trimmedUsername)

  return {
    apiKey: stored.apiKey
      || (allowEnvFallback ? optionalString(process.env.RUNPOD_API_KEY, 'API key') : null),
    templateId: stored.templateId
      || (allowEnvFallback ? optionalString(process.env.RUNPOD_TEMPLATE_ID, 'template ID') : null),
    gpuType: stored.gpuType
      || (allowEnvFallback ? optionalString(process.env.RUNPOD_GPU_TYPE, 'GPU type') : null),
    serverlessEndpointId: stored.serverlessEndpointId
      || (allowEnvFallback ? optionalString(process.env.RUNPOD_SERVERLESS_TRAINING_ENDPOINT_ID, 'serverless endpoint ID') : null),
  }
}

export function hasRunpodCredentials(username: string): boolean {
  return Boolean(loadRunpodConfig(username).apiKey)
}
