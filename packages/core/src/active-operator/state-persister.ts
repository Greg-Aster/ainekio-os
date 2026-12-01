/**
 * Persistence for Active Operator mode.
 *
 * Executable work and in-progress recovery live only in packages/core/src/queue.
 * This module persists autonomy admission configuration and nothing else.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { systemPaths } from '../paths.js';
import type { ActiveOperatorConfig } from './types.js';
import { DEFAULT_CONFIG } from './types.js';

export const ACTIVE_OPERATOR_CONFIG_FILE = path.join(systemPaths.etc, 'active-operator.json');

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
  };
}

export function loadConfig(): ActiveOperatorConfig {
  try {
    if (!fs.existsSync(ACTIVE_OPERATOR_CONFIG_FILE)) return { ...DEFAULT_CONFIG };
    return normalizeConfig(JSON.parse(fs.readFileSync(ACTIVE_OPERATOR_CONFIG_FILE, 'utf8')));
  } catch (error) {
    console.error('[active-operator] Failed to load config:', error);
    return { ...DEFAULT_CONFIG };
  }
}

export function saveConfig(config: ActiveOperatorConfig): void {
  const dir = path.dirname(ACTIVE_OPERATOR_CONFIG_FILE);
  fs.mkdirSync(dir, { recursive: true });
  const tempFile = path.join(
    dir,
    `.${path.basename(ACTIVE_OPERATOR_CONFIG_FILE)}.${process.pid}.${randomUUID()}.tmp`,
  );
  try {
    fs.writeFileSync(tempFile, JSON.stringify(config, null, 2));
    fs.renameSync(tempFile, ACTIVE_OPERATOR_CONFIG_FILE);
  } catch (error) {
    fs.rmSync(tempFile, { force: true });
    throw error;
  }
}

export function updateConfig(updates: Partial<ActiveOperatorConfig>): ActiveOperatorConfig {
  const current = loadConfig();
  const enteringSemi = updates.autonomyMode === 'semi' && current.autonomyMode !== 'semi';
  const updated = normalizeConfig({
    ...current,
    ...updates,
    ...(enteringSemi && updates.modeUpdatedAt === undefined
      ? { modeUpdatedAt: new Date().toISOString() }
      : {}),
  });
  saveConfig(updated);
  return updated;
}
