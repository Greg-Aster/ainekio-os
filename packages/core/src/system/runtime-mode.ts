/**
 * Persisted headless startup state. The CLI skips boot-managed agents when this
 * flag is set. The routed UI/API changes the flag without stopping or resuming
 * running agents.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { systemPaths } from '../storage/path-builder.js';
import { audit } from './audit.js';

const RUNTIME_CONFIG_PATH = path.join(systemPaths.etc, 'runtime.json');

export interface RuntimeState {
  /** Skip boot-managed agents at system startup */
  headless: boolean;
  /** Who last changed the mode ('local' user or 'remote' session) */
  lastChangedBy: 'local' | 'remote';
  /** ISO timestamp of last mode change */
  changedAt: string;
  /** User ID who claimed runtime (null if not claimed) */
  claimedBy: string | null;
}

function defaultRuntimeState(): RuntimeState {
  return {
    headless: false,
    lastChangedBy: 'local',
    changedAt: new Date().toISOString(),
    claimedBy: null,
  };
}

function readExistingRuntimeConfigStrict(): Record<string, unknown> {
  let raw: string;
  try {
    raw = fs.readFileSync(RUNTIME_CONFIG_PATH, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw error;
  }

  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Runtime config file must contain a JSON object');
  }
  return parsed as Record<string, unknown>;
}

/**
 * Load runtime mode configuration
 */
export function getRuntimeMode(): RuntimeState {
  const defaultState = defaultRuntimeState();

  try {
    const existing = readExistingRuntimeConfigStrict();
    return { ...defaultState, ...existing } as RuntimeState;
  } catch (error) {
    console.error('[runtime-mode] Failed to load config:', error);
  }

  return defaultState;
}

/**
 * Save runtime mode configuration atomically. Fails closed when existing
 * runtime.json is corrupt so preserved keys (e.g. cognitive) are never clobbered.
 */
export function setRuntimeMode(
  partial: Partial<RuntimeState>,
  actor?: string
): void {
  let tmpPath: string | null = null;
  try {
    const defaultState = defaultRuntimeState();
    const existing = readExistingRuntimeConfigStrict();
    const current = { ...defaultState, ...existing } as RuntimeState;
    const updated: RuntimeState = {
      ...current,
      ...partial,
      changedAt: new Date().toISOString(),
    };

    // Ensure etc/ directory exists
    fs.mkdirSync(path.dirname(RUNTIME_CONFIG_PATH), { recursive: true });

    // Atomic write using a unique temporary file
    tmpPath = `${RUNTIME_CONFIG_PATH}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, RUNTIME_CONFIG_PATH);
    tmpPath = null;

    // Audit the state change
    audit({
      category: 'system',
      level: 'info',
      event: 'runtime_mode_changed',
      message: `Runtime mode changed: ${current.headless ? 'headless' : 'active'} → ${updated.headless ? 'headless' : 'active'}`,
      metadata: {
        actor: actor || 'system',
        previousState: current,
        newState: updated,
        reason: updated.headless ? 'entering_headless_mode' : 'exiting_headless_mode',
      },
    });
  } catch (error) {
    if (tmpPath) {
      try { fs.unlinkSync(tmpPath); } catch {}
    }
    console.error('[runtime-mode] Failed to save config:', error);
    throw error;
  }
}

/**
 * Check if currently in headless mode
 */
export function isHeadless(): boolean {
  return getRuntimeMode().headless;
}
