import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { acquireLock } from '../system/locks.js'
import { hasLegacyZeroInnerLifeWeights, STAGE3_INNER_LIFE_PERCENTAGE_DEFAULTS } from '../nodes/curator/contracts.js'
import { systemPaths } from '../storage/paths.js'
import { isPersonaPromptInjectionEnabled } from '../persona/persona-lora-lifecycle.js'
import { storageClient } from '../storage/storage-client.js'
import { parseTrainingDataSettings, type TrainingDataSettings } from './training-schema.js'

const PROTOTYPE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

function copySafeObject(source: Record<string, unknown>, label: string): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (const key of Object.getOwnPropertyNames(source)) {
    if (PROTOTYPE_KEYS.has(key)) {
      throw new Error(`${label} contains disallowed key: ${key}`)
    }
    if (Object.hasOwn(source, key)) {
      result[key] = source[key]
    }
  }
  return result
}

function mergeSafeObjects(
  base: Record<string, unknown>,
  overlay: Record<string, unknown>,
  label: string,
): Record<string, unknown> {
  const merged = copySafeObject(base, label)
  for (const key of Object.getOwnPropertyNames(overlay)) {
    if (PROTOTYPE_KEYS.has(key)) {
      throw new Error(`${label} contains disallowed key: ${key}`)
    }
    if (Object.hasOwn(overlay, key)) {
      merged[key] = overlay[key]
    }
  }
  return merged
}

function parseObject(raw: string, label: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${label} must contain a JSON object`)
  }
  return copySafeObject(parsed as Record<string, unknown>, label)
}

function readObject(filePath: string, label: string): Record<string, unknown> {
  return parseObject(fs.readFileSync(filePath, 'utf8'), label)
}

function isGuestOrAnonymous(username: string): boolean {
  const normalized = typeof username === 'string' ? username.trim().toLowerCase() : ''
  return !normalized || normalized === 'guest' || normalized === 'anonymous'
}

function trainingConfigLockName(username: string): string {
  return `training-config-${createHash('sha256').update(username).digest('hex')}`
}

function trainingStorageRequest(username: string) {
  return {
    username,
    category: 'config' as const,
    subcategory: 'etc',
    relativePath: 'training.json',
  }
}

function readStoredProfileTrainingConfig(username: string): {
  exists: boolean
  path?: string
  data?: Record<string, unknown>
} {
  const result = storageClient.readSync({
    ...trainingStorageRequest(username),
    encoding: 'utf8',
  })
  if (!result.success) {
    if (result.error?.startsWith('File not found:')) {
      return { exists: false }
    }
    throw new Error(result.error || `Failed to read training configuration for ${username}`)
  }
  return {
    exists: true,
    path: result.path,
    data: parseObject(String(result.data), `Training configuration for ${username}`),
  }
}

function writeStoredProfileTrainingConfig(username: string, data: Record<string, unknown>): string {
  if (isGuestOrAnonymous(username)) {
    throw new Error('Cannot persist training configuration for guest or anonymous profile')
  }
  const result = storageClient.writeSync({
    ...trainingStorageRequest(username),
    data: JSON.stringify(data, null, 2),
    encoding: 'utf8',
    mode: 0o600,
  })
  if (!result.success || !result.path) {
    throw new Error(result.error || `Failed to save training configuration for ${username}`)
  }
  return result.path
}

export const STAGE3_PERSONA_GRADUATION_MIN_SAMPLES = 1500

export function readTrainingConfigSeed(): Record<string, unknown> {
  const seedPath = path.join(systemPaths.etc, 'training.json')
  if (!fs.existsSync(seedPath)) {
    throw new Error('Training configuration seed not found')
  }
  return readObject(seedPath, 'Training configuration seed')
}

/**
 * Read the profile configuration with current system defaults filling fields that
 * predate the current training contract. Profile values remain authoritative.
 */
export function readProfileTrainingConfig(username: string): Record<string, unknown> {
  const seed = readTrainingConfigSeed()
  if (isGuestOrAnonymous(username)) {
    return seed
  }
  const stored = readStoredProfileTrainingConfig(username)
  if (!stored.exists || !stored.data) {
    return seed
  }
  return mergeSafeObjects(seed, stored.data, `Training configuration for ${username}`)
}

/**
 * Upgrades Stage-3/4 graduated Persona LoRA training settings (`includePersonaSummary: false`)
 * so both `dual` and `environment` conversations train `assistant-continuation` and legacy
 * all-zero `{ inner_dialogue, curiosity_question, daydream }` weights admit inner-life samples.
 */
export function applyGraduatedPersonaTrainingDataDefaults(settings: TrainingDataSettings): TrainingDataSettings {
  const percentages = hasLegacyZeroInnerLifeWeights(settings.memoryTypes.percentages)
    ? { ...settings.memoryTypes.percentages, ...STAGE3_INNER_LIFE_PERCENTAGE_DEFAULTS }
    : { ...settings.memoryTypes.percentages }
  return {
    ...settings,
    objective: 'assistant-continuation',
    objectivesByMode: {
      dual: 'assistant-continuation',
      environment: 'assistant-continuation',
    },
    memoryTypes: { percentages },
  }
}

export function readTrainingDataSettings(username: string): TrainingDataSettings {
  const config = readProfileTrainingConfig(username)
  const settings = parseTrainingDataSettings(Object.hasOwn(config, 'data') ? config.data : {})
  if (!isGuestOrAnonymous(username) && !isPersonaPromptInjectionEnabled(username)) {
    return applyGraduatedPersonaTrainingDataDefaults(settings)
  }
  return settings
}

export function updateTrainingDataSettings(username: string, value: unknown): TrainingDataSettings {
  const settings = parseTrainingDataSettings(value)
  // Retire unused priorities, enabled lists and collection controls in this
  // section. There is one validated sampling contract for every consumer.
  updateProfileTrainingConfig(username, { data: settings })
  return settings
}

/** Merge a bounded owner update without deleting sibling training sections. */
export function updateProfileTrainingConfig(
  username: string,
  updates: Record<string, unknown>,
): Record<string, unknown> {
  if (isGuestOrAnonymous(username)) {
    throw new Error('Cannot update training configuration for guest or anonymous profile')
  }
  const safeUpdates = copySafeObject(updates, 'Training configuration update')
  const lock = acquireLock(trainingConfigLockName(username), { exitOnSignal: false })
  try {
    const stored = readStoredProfileTrainingConfig(username)
    const current = stored.exists && stored.data ? stored.data : readTrainingConfigSeed()
    const updated = mergeSafeObjects(current, safeUpdates, `Training configuration for ${username}`)
    writeStoredProfileTrainingConfig(username, updated)
    return updated
  } finally {
    lock.release()
  }
}
