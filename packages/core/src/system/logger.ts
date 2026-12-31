/**
 * Centralized logging with per-module verbosity control
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { systemPaths } from '../storage/path-builder.js';

type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'none';

const GLOBAL_LOG_LEVELS = new Set<string>(['debug', 'info', 'warn', 'error']);
const MODULE_LOG_LEVELS = new Set<string>(['debug', 'info', 'warn', 'error', 'none']);
const ORDERED_LEVELS: LogLevel[] = ['debug', 'info', 'warn', 'error', 'none'];
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export interface LoggingConfig {
  level: LogLevel;
  levels: Record<string, LogLevel>;
  audit: { enabled: boolean; retentionDays: number };
}

const defaults: LoggingConfig = {
  level: 'info', levels: {},
  audit: { enabled: true, retentionDays: 7 },
};
let cached: { version: string; value: LoggingConfig } | undefined;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** Machine logging policy is shared by every process through its existing config file. */
export function readLoggingConfig(): LoggingConfig {
  const filename = path.join(systemPaths.etc, 'logging.json');
  let version: string;
  try {
    const stat = fs.statSync(filename, { bigint: true });
    version = `${stat.mtimeNs}:${stat.size}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { ...defaults, levels: {}, audit: { ...defaults.audit } };
  }
  if (cached?.version === version) return cached.value;
  const saved: Partial<LoggingConfig> = JSON.parse(fs.readFileSync(filename, 'utf8'));
  const rawLevels = isPlainObject(saved.levels) ? saved.levels : {};
  const levels: Record<string, LogLevel> = {};
  for (const [key, val] of Object.entries(rawLevels)) {
    if (!RESERVED_KEYS.has(key) && typeof val === 'string' && MODULE_LOG_LEVELS.has(val)) {
      levels[key] = val as LogLevel;
    }
  }
  const savedLevel = typeof saved.level === 'string' && MODULE_LOG_LEVELS.has(saved.level)
    ? saved.level as LogLevel
    : defaults.level;
  const savedAudit: Record<string, unknown> = isPlainObject(saved.audit) ? saved.audit : {};
  const auditEnabled = typeof savedAudit.enabled === 'boolean' ? savedAudit.enabled : defaults.audit.enabled;
  const rawRetention = savedAudit.retentionDays;
  const auditRetentionDays = typeof rawRetention === 'number'
    && Number.isInteger(rawRetention)
    && rawRetention >= 1
    && rawRetention <= 3650
    ? rawRetention
    : defaults.audit.retentionDays;
  const value: LoggingConfig = {
    level: savedLevel,
    levels,
    audit: { enabled: auditEnabled, retentionDays: auditRetentionDays },
  };
  cached = { version, value };
  return value;
}

export function updateLoggingConfig(updates: Partial<LoggingConfig>): LoggingConfig {
  if (!isPlainObject(updates)) {
    throw new Error('Logging configuration updates must be a plain object');
  }
  const previous = readLoggingConfig();

  let nextLevel: LogLevel = previous.level;
  if (updates.level !== undefined) {
    if (typeof updates.level !== 'string' || !GLOBAL_LOG_LEVELS.has(updates.level)) {
      throw new Error('Logging level must be one of: debug, info, warn, error');
    }
    nextLevel = updates.level as LogLevel;
  }

  let nextLevels: Record<string, LogLevel> = { ...previous.levels };
  if (updates.levels !== undefined) {
    if (!isPlainObject(updates.levels)) {
      throw new Error('Logging levels must be a plain object');
    }
    const validatedLevels: Record<string, LogLevel> = {};
    for (const [moduleName, moduleLevel] of Object.entries(updates.levels)) {
      if (!moduleName || RESERVED_KEYS.has(moduleName)) {
        throw new Error(`Invalid logging module key: ${moduleName}`);
      }
      if (typeof moduleLevel !== 'string' || !MODULE_LOG_LEVELS.has(moduleLevel)) {
        throw new Error(`Invalid log level for module '${moduleName}': ${String(moduleLevel)}`);
      }
      validatedLevels[moduleName] = moduleLevel as LogLevel;
    }
    nextLevels = validatedLevels;
  }

  const nextAudit = { ...previous.audit };
  if (updates.audit !== undefined) {
    if (!isPlainObject(updates.audit)) {
      throw new Error('Audit settings must be a plain object');
    }
    if (updates.audit.enabled !== undefined) {
      if (typeof updates.audit.enabled !== 'boolean') {
        throw new Error('audit.enabled must be a boolean');
      }
      nextAudit.enabled = updates.audit.enabled;
    }
    if (updates.audit.retentionDays !== undefined) {
      if (
        typeof updates.audit.retentionDays !== 'number'
        || !Number.isFinite(updates.audit.retentionDays)
        || !Number.isInteger(updates.audit.retentionDays)
        || updates.audit.retentionDays < 1
        || updates.audit.retentionDays > 3650
      ) {
        throw new Error('audit.retentionDays must be an integer between 1 and 3650');
      }
      nextAudit.retentionDays = updates.audit.retentionDays;
    }
  }

  const value: LoggingConfig = {
    level: nextLevel,
    levels: nextLevels,
    audit: nextAudit,
  };
  const filename = path.join(systemPaths.etc, 'logging.json');
  fs.mkdirSync(systemPaths.etc, { recursive: true });
  const next = `${filename}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(next, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    fs.chmodSync(next, 0o600);
    fs.renameSync(next, filename);
  } finally {
    fs.rmSync(next, { force: true });
  }
  cached = undefined;
  return value;
}

function shouldLog(module: string, level: LogLevel): boolean {
  let cfg: LoggingConfig;
  try { cfg = readLoggingConfig(); }
  catch (error) {
    process.stderr.write(`[logging] Cannot read logging policy: ${String(error)}\n`);
    return false;
  }
  const configured = Object.hasOwn(cfg.levels, module) ? cfg.levels[module] : undefined;
  const moduleLevel = typeof configured === 'string' ? configured : cfg.level;

  const moduleLevelIndex = ORDERED_LEVELS.indexOf(moduleLevel);
  const requestedLevelIndex = ORDERED_LEVELS.indexOf(level);
  if (moduleLevelIndex < 0 || requestedLevelIndex < 0) {
    return false;
  }

  return requestedLevelIndex >= moduleLevelIndex;
}

export function createLogger(module: string) {
  return {
    debug: (...args: any[]) => {
      if (shouldLog(module, 'debug')) {
        console.log(`[${module}]`, ...args);
      }
    },
    info: (...args: any[]) => {
      if (shouldLog(module, 'info')) {
        console.log(`[${module}]`, ...args);
      }
    },
    warn: (...args: any[]) => {
      if (shouldLog(module, 'warn')) {
        console.warn(`[${module}]`, ...args);
      }
    },
    error: (...args: any[]) => {
      if (shouldLog(module, 'error')) {
        console.error(`[${module}]`, ...args);
      }
    },
  };
}
