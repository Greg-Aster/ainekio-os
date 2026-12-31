/**
 * Canonical sleep and dreaming configuration.
 *
 * Profiles historically used sleepHour/wakeHour/timezone while the maintained
 * sleep workflow uses window/minIdleMins. Keep normalization here so profile
 * creation, coordinator admission, and the Dreamer agent share one schema.
 */

import fs from 'node:fs'
import path from 'node:path'
import { safeReadJSON, safeWriteJSON } from '../storage/safe-file.js'
import { storageClient } from '../storage/storage-client.js'
import { systemPaths } from '../storage/path-builder.js'

export interface SleepConfig {
  enabled: boolean
  window: {
    start: string
    end: string
  }
  minIdleMins: number
  maxDreamsPerNight: number
  showInUI: boolean
  evaluate: boolean
  adapters: {
    prompt: boolean
    rag: boolean
    lora: boolean
  }
}

const DEFAULT_SLEEP_CONFIG: Readonly<SleepConfig> = Object.freeze({
  enabled: true,
  window: Object.freeze({ start: '23:00', end: '06:30' }),
  minIdleMins: 15,
  maxDreamsPerNight: 3,
  showInUI: true,
  evaluate: true,
  adapters: Object.freeze({
    prompt: true,
    rag: true,
    lora: true,
  }),
})

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function booleanOr(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback
}

function nonNegativeNumberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback
}

function positiveIntegerOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : fallback
}

function validClock(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{2}:\d{2}$/.test(value)) return false
  const [hour, minute] = value.split(':').map(Number)
  return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59
}

function legacyHourToClock(value: unknown, fallback: string): string {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 23) return fallback
  return `${String(value).padStart(2, '0')}:00`
}

export function createDefaultSleepConfig(): SleepConfig {
  return {
    enabled: DEFAULT_SLEEP_CONFIG.enabled,
    window: { ...DEFAULT_SLEEP_CONFIG.window },
    minIdleMins: DEFAULT_SLEEP_CONFIG.minIdleMins,
    maxDreamsPerNight: DEFAULT_SLEEP_CONFIG.maxDreamsPerNight,
    showInUI: DEFAULT_SLEEP_CONFIG.showInUI,
    evaluate: DEFAULT_SLEEP_CONFIG.evaluate,
    adapters: { ...DEFAULT_SLEEP_CONFIG.adapters },
  }
}

/** Convert both maintained and legacy sleep settings into the canonical shape. */
export function normalizeSleepConfig(value: unknown): SleepConfig {
  const defaults = createDefaultSleepConfig()
  if (!isRecord(value)) return defaults

  const window = isRecord(value.window) ? value.window : {}
  const adapters = isRecord(value.adapters) ? value.adapters : {}
  const start = validClock(window.start)
    ? window.start
    : legacyHourToClock(value.sleepHour, defaults.window.start)
  const end = validClock(window.end)
    ? window.end
    : legacyHourToClock(value.wakeHour, defaults.window.end)

  return {
    enabled: booleanOr(value.enabled, defaults.enabled),
    window: { start, end },
    minIdleMins: nonNegativeNumberOr(value.minIdleMins, defaults.minIdleMins),
    maxDreamsPerNight: positiveIntegerOr(value.maxDreamsPerNight, defaults.maxDreamsPerNight),
    showInUI: booleanOr(value.showInUI, defaults.showInUI),
    evaluate: booleanOr(value.evaluate, defaults.evaluate),
    adapters: {
      prompt: booleanOr(adapters.prompt, defaults.adapters.prompt),
      rag: booleanOr(adapters.rag, defaults.adapters.rag),
      lora: booleanOr(adapters.lora, defaults.adapters.lora),
    },
  }
}

function sameConfig(left: unknown, right: SleepConfig): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

function readConfiguredTimezone(): string {
  try {
    const agentsPath = path.join(systemPaths.etc, 'agents.json')
    if (fs.existsSync(agentsPath)) {
      const parsed = JSON.parse(fs.readFileSync(agentsPath, 'utf8'))
      const tz = parsed?.globalSettings?.timezone
      if (typeof tz === 'string' && tz.trim()) {
        new Intl.DateTimeFormat('en-US', { timeZone: tz }).format(new Date())
        return tz
      }
    }
  } catch {
    // Fall back to host runtime timezone if agents.json is missing or invalid.
  }
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
}

/**
 * Evaluate whether a timestamp falls inside a 24-hour HH:MM window using
 * the explicitly supplied or configured installation timezone.
 */
export function isWithinSleepWindow(
  window: { start: string; end: string },
  timezone?: string,
  now = new Date(),
): boolean {
  const resolvedTz = timezone?.trim() || readConfiguredTimezone()
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: resolvedTz,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now)
  const rawHour = Number(parts.find(part => part.type === 'hour')?.value ?? 0)
  const hour = rawHour === 24 ? 0 : rawHour
  const minute = Number(parts.find(part => part.type === 'minute')?.value ?? 0)
  const current = hour * 60 + minute
  const [startHour, startMinute] = window.start.split(':').map(Number)
  const [endHour, endMinute] = window.end.split(':').map(Number)
  if (
    !Number.isInteger(startHour)
    || !Number.isInteger(startMinute)
    || !Number.isInteger(endHour)
    || !Number.isInteger(endMinute)
  ) {
    return false
  }
  const start = startHour * 60 + startMinute
  const end = endHour * 60 + endMinute
  return start > end ? current >= start || current < end : current >= start && current < end
}

export const isWithinWindow = isWithinSleepWindow

function readSystemSleepConfigReadOnly(): SleepConfig {
  const systemConfigPath = path.join(systemPaths.etc, 'sleep.json')
  if (fs.existsSync(systemConfigPath)) {
    return normalizeSleepConfig(safeReadJSON(systemConfigPath))
  }
  const templatePath = path.join(systemPaths.etc, 'sleep.json.template')
  if (fs.existsSync(templatePath)) {
    return normalizeSleepConfig(safeReadJSON(templatePath))
  }
  return createDefaultSleepConfig()
}

/** Load and, when needed, atomically migrate one sleep.json file in place. */
export function loadSleepConfigFile(configPath: string): SleepConfig {
  let raw: unknown
  let needsWrite = false
  if (fs.existsSync(configPath)) {
    raw = safeReadJSON(configPath)
  } else {
    raw = createDefaultSleepConfig()
    needsWrite = true
  }

  const config = normalizeSleepConfig(raw)
  if (needsWrite || !sameConfig(raw, config)) safeWriteJSON(configPath, config)
  return config
}

/**
 * Resolve a profile-aware sleep config through storageClient (respecting
 * AES-256 .enc files, lock state, and read-only fallback). Never mutates
 * etc/sleep.json on read and propagates profile-locked errors fail-closed.
 */
export function loadSleepConfig(username?: string): SleepConfig {
  if (username && username !== 'system') {
    const readResult = storageClient.readSync({
      username,
      category: 'config',
      subcategory: 'etc',
      relativePath: 'sleep.json',
      encoding: 'utf8',
    })
    if (readResult.success && typeof readResult.data === 'string') {
      const raw = JSON.parse(readResult.data)
      const config = normalizeSleepConfig(raw)
      if (!sameConfig(raw, config)) {
        const pathInfo = storageClient.resolvePath({
          username,
          category: 'config',
          subcategory: 'etc',
          relativePath: 'sleep.json',
        })
        if (pathInfo.success && !pathInfo.usingFallback) {
          storageClient.writeSync({
            username,
            category: 'config',
            subcategory: 'etc',
            relativePath: 'sleep.json',
            data: `${JSON.stringify(config, null, 2)}\n`,
            encoding: 'utf8',
            mode: 0o600,
          })
        }
      }
      return config
    }

    const errorMessage = readResult.error || 'Failed to read sleep config'
    if (!errorMessage.startsWith('File not found:')) {
      throw new Error(errorMessage)
    }
  }

  return readSystemSleepConfigReadOnly()
}

/** Persist a canonical profile sleep config through storageClient without falling back across users. */
export function saveSleepConfig(config: SleepConfig, username?: string): SleepConfig {
  const normalized = normalizeSleepConfig(config)
  if (username && username !== 'system') {
    const writeResult = storageClient.writeSync({
      username,
      category: 'config',
      subcategory: 'etc',
      relativePath: 'sleep.json',
      data: `${JSON.stringify(normalized, null, 2)}\n`,
      encoding: 'utf8',
      mode: 0o600,
    })
    if (!writeResult.success) {
      throw new Error(`Cannot save sleep config for ${username}: ${writeResult.error || 'unknown error'}`)
    }
    return normalized
  }

  safeWriteJSON(path.join(systemPaths.etc, 'sleep.json'), normalized)
  return normalized
}
