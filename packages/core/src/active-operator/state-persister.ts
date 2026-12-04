/**
 * Persistence for Active Operator mode.
 *
 * Executable work and in-progress recovery live only in packages/core/src/queue.
 * This module persists runtime autonomy admission configuration under logs/run
 * (seeded on first read from tracked read-only etc/active-operator.json) and nothing else.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { acquireLock } from '../locks.js';
import { systemPaths } from '../paths.js';
import type { ActiveOperatorConfig } from './types.js';
import { DEFAULT_CONFIG } from './types.js';

export const ACTIVE_OPERATOR_DEFAULTS_FILE = path.join(systemPaths.etc, 'active-operator.json');
export const ACTIVE_OPERATOR_CONFIG_FILE = path.join(systemPaths.run, 'active-operator-config.json');

const CONFIG_LOCK_NAME = 'active-operator-config';
const CONFIG_LOCK_WAIT_MS = 2_000;
const LOCK_SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function withConfigLock<T>(operation: () => T): T {
  const deadline = Date.now() + CONFIG_LOCK_WAIT_MS;
  while (true) {
    try {
      const lock = acquireLock(CONFIG_LOCK_NAME, { exitOnSignal: false });
      try {
        return operation();
      } finally {
        lock.release();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && Date.now() < deadline) {
        Atomics.wait(LOCK_SLEEP_BUFFER, 0, 0, 15);
        continue;
      }
      throw error;
    }
  }
}

function normalizeIsoTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return Number.isFinite(Date.parse(trimmed)) ? trimmed : undefined;
}

function normalizeConfig(loaded: Partial<ActiveOperatorConfig> & { semiInactivityMinutes?: number }): ActiveOperatorConfig {
  const interval = loaded.semiAssessmentMinutes ?? loaded.semiInactivityMinutes;
  const modeUpdatedAt = normalizeIsoTimestamp(loaded.modeUpdatedAt);
  return {
    autonomyMode: ['reactive', 'semi', 'full'].includes(loaded.autonomyMode || '')
      ? loaded.autonomyMode!
      : DEFAULT_CONFIG.autonomyMode,
    semiAssessmentMinutes: typeof interval === 'number'
      && Number.isFinite(interval) && interval > 0
      ? interval : DEFAULT_CONFIG.semiAssessmentMinutes,
    ...(modeUpdatedAt ? { modeUpdatedAt } : {}),
    ...(typeof loaded.salienceShadowMode === 'boolean' ? { salienceShadowMode: loaded.salienceShadowMode } : {}),
  };
}

function readConfigFromFile(filePath: string): ActiveOperatorConfig | null {
  if (!fs.existsSync(filePath)) return null;
  return normalizeConfig(JSON.parse(fs.readFileSync(filePath, 'utf8')));
}

export function loadConfig(): ActiveOperatorConfig {
  try {
    const runtimeConfig = readConfigFromFile(ACTIVE_OPERATOR_CONFIG_FILE);
    if (runtimeConfig) return runtimeConfig;
    const seededDefaults = readConfigFromFile(ACTIVE_OPERATOR_DEFAULTS_FILE);
    if (seededDefaults) return seededDefaults;
    return { ...DEFAULT_CONFIG };
  } catch (error) {
    console.error('[active-operator] Failed to load config:', error);
    return { ...DEFAULT_CONFIG };
  }
}

function writeConfigUnlocked(config: ActiveOperatorConfig): void {
  const dir = path.dirname(ACTIVE_OPERATOR_CONFIG_FILE);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tempFile = path.join(
    dir,
    `.${path.basename(ACTIVE_OPERATOR_CONFIG_FILE)}.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    fs.writeFileSync(tempFile, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
    try { fs.chmodSync(tempFile, 0o600); } catch {}
    fs.renameSync(tempFile, ACTIVE_OPERATOR_CONFIG_FILE);
  } catch (error) {
    fs.rmSync(tempFile, { force: true });
    throw error;
  }
}

export function saveConfig(config: ActiveOperatorConfig): void {
  withConfigLock(() => {
    writeConfigUnlocked(normalizeConfig(config));
  });
}

export function updateConfig(updates: Partial<ActiveOperatorConfig>): ActiveOperatorConfig {
  return withConfigLock(() => {
    const current = loadConfig();
    const modeChanged = updates.autonomyMode !== undefined && updates.autonomyMode !== current.autonomyMode;
    const updated = normalizeConfig({
      ...current,
      ...updates,
      ...(modeChanged && updates.modeUpdatedAt === undefined
        ? { modeUpdatedAt: new Date().toISOString() }
        : {}),
    });
    writeConfigUnlocked(updated);
    return updated;
  });
}
