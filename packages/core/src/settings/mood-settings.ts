import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { audit } from '../system/audit.js';
import { getUserContext } from '../storage/context.js';
import { acquireLock } from '../system/locks.js';
import { loadModelRegistry } from '../models/model-resolver.js';
import { systemPaths } from '../storage/path-builder.js';
import { loadPersonaFacetConfig } from '../persona/persona-facets.js';
import { storageClient } from '../storage/storage-client.js';

const MOOD_LOCK_WAIT_MS = 2_000;
const MOOD_LOCK_SLEEP = new Int32Array(new SharedArrayBuffer(4));

function withMoodLock<T>(scope: string, username: string, operation: () => T): T {
  const hash = createHash('sha256').update(username).digest('hex').slice(0, 16);
  const lockName = `mood-${scope}-${hash}`;
  const deadline = Date.now() + MOOD_LOCK_WAIT_MS;
  while (true) {
    try {
      const lock = acquireLock(lockName, { exitOnSignal: false });
      try {
        return operation();
      } finally {
        lock.release();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && Date.now() < deadline) {
        Atomics.wait(MOOD_LOCK_SLEEP, 0, 0, 15);
        continue;
      }
      throw error;
    }
  }
}

export type MoodBufferSource = 'conversation' | 'inner' | 'both';

export interface MoodSettings {
  bufferSource: MoodBufferSource;
  maxMessagesPerBuffer: number;
  maxContextChars: number;
  baselineFacet: string;
  overridePersonaDisabled: boolean;
  minimumConfidence: number;
}

export interface MoodState {
  activeFacet?: string;
  previousFacet?: string;
  detectedMood?: string;
  confidence?: number;
  reason?: string;
  lastReviewedAt?: string;
  lastChangedAt?: string;
  lastTrigger?: string;
}

export class MoodSettingsValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MoodSettingsValidationError';
  }
}

const DEFAULTS: MoodSettings = {
  bufferSource: 'conversation',
  maxMessagesPerBuffer: 20,
  maxContextChars: 12_000,
  baselineFacet: 'default',
  overridePersonaDisabled: false,
  minimumConfidence: 0.6,
};

const FACET_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;
const FORBIDDEN_FACET_IDS = new Set(['__proto__', 'constructor', 'prototype']);
const GLOBAL_CONFIG_PATH = path.join(systemPaths.etc, 'mood.json');

function normalize(raw: unknown): MoodSettings {
  const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : {};
  const bufferSource = value.bufferSource ?? DEFAULTS.bufferSource;
  if (bufferSource !== 'conversation' && bufferSource !== 'inner' && bufferSource !== 'both') {
    throw new MoodSettingsValidationError('bufferSource must be conversation, inner, or both');
  }
  const maxMessagesPerBuffer = value.maxMessagesPerBuffer ?? DEFAULTS.maxMessagesPerBuffer;
  if (!Number.isInteger(maxMessagesPerBuffer) || Number(maxMessagesPerBuffer) < 1 || Number(maxMessagesPerBuffer) > 50) {
    throw new MoodSettingsValidationError('maxMessagesPerBuffer must be an integer between 1 and 50');
  }
  const maxContextChars = value.maxContextChars ?? DEFAULTS.maxContextChars;
  if (!Number.isInteger(maxContextChars) || Number(maxContextChars) < 1_000 || Number(maxContextChars) > 100_000) {
    throw new MoodSettingsValidationError('maxContextChars must be an integer between 1000 and 100000');
  }
  const baselineFacet = value.baselineFacet ?? DEFAULTS.baselineFacet;
  if (
    typeof baselineFacet !== 'string'
    || !FACET_ID_PATTERN.test(baselineFacet)
    || FORBIDDEN_FACET_IDS.has(baselineFacet)
  ) {
    throw new MoodSettingsValidationError('baselineFacet must be a valid facet id');
  }
  if (baselineFacet === 'inactive') {
    throw new MoodSettingsValidationError('baselineFacet cannot be "inactive"');
  }
  const overridePersonaDisabled = value.overridePersonaDisabled ?? DEFAULTS.overridePersonaDisabled;
  if (typeof overridePersonaDisabled !== 'boolean') {
    throw new MoodSettingsValidationError('overridePersonaDisabled must be boolean');
  }
  const minimumConfidence = value.minimumConfidence ?? DEFAULTS.minimumConfidence;
  if (typeof minimumConfidence !== 'number' || !Number.isFinite(minimumConfidence) || minimumConfidence < 0 || minimumConfidence > 1) {
    throw new MoodSettingsValidationError('minimumConfidence must be between 0 and 1');
  }
  return {
    bufferSource,
    maxMessagesPerBuffer: Number(maxMessagesPerBuffer),
    maxContextChars: Number(maxContextChars),
    baselineFacet,
    overridePersonaDisabled,
    minimumConfidence,
  };
}

function parseSettingsPayload(contents: string, label: string): Partial<MoodSettings> {
  if (!contents.trim()) {
    throw new Error(`Mood settings file is empty: ${label}`);
  }
  const parsed = JSON.parse(contents) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Mood settings must contain a JSON object: ${label}`);
  }
  const record = parsed as Record<string, unknown>;
  const settings = record.settings !== undefined ? record.settings : record;
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new Error(`Mood settings must contain a settings object: ${label}`);
  }
  return settings as Partial<MoodSettings>;
}

function readGlobalSettings(filePath: string): Partial<MoodSettings> {
  if (!fs.existsSync(filePath)) return {};
  return parseSettingsPayload(fs.readFileSync(filePath, 'utf8'), filePath);
}

function readUserSettings(username: string): Partial<MoodSettings> {
  const read = storageClient.readSync({
    username,
    category: 'config',
    subcategory: 'etc',
    relativePath: 'mood.json',
    encoding: 'utf8',
  });
  if (!read.success) {
    if (read.error?.startsWith('File not found:')) return {};
    throw new Error(read.error || `Cannot read mood settings for "${username}"`);
  }
  const contents = typeof read.data === 'string' ? read.data : read.data?.toString('utf8') ?? '';
  return parseSettingsPayload(contents, `profile "${username}" etc/mood.json`);
}

function resolveUsername(username?: string): string | undefined {
  return username || getUserContext()?.username;
}

export function loadMoodSettings(username?: string): MoodSettings {
  const global = readGlobalSettings(GLOBAL_CONFIG_PATH);
  const resolvedUsername = resolveUsername(username);
  const user = resolvedUsername ? readUserSettings(resolvedUsername) : {};
  return normalize({ ...DEFAULTS, ...global, ...user });
}

export function validateMoodSettingsUpdate(username: string, updates: Partial<MoodSettings>): MoodSettings {
  const next = normalize({ ...loadMoodSettings(username), ...updates });
  const facets = loadPersonaFacetConfig(username);
  const baseline = Object.hasOwn(facets.facets, next.baselineFacet)
    ? facets.facets[next.baselineFacet]
    : undefined;
  if (!baseline || !baseline.enabled || !baseline.personaFile) {
    throw new MoodSettingsValidationError(
      `baselineFacet must reference an enabled persona facet with a persona file: "${next.baselineFacet}"`,
    );
  }
  return next;
}

export function saveMoodSettings(username: string, updates: Partial<MoodSettings>, actor: string): MoodSettings {
  return withMoodLock('settings', username, () => {
    const next = validateMoodSettingsUpdate(username, updates);
    const payload = `${JSON.stringify({
      version: '1.0.0',
      lastUpdated: new Date().toISOString(),
      settings: next,
    }, null, 2)}\n`;
    const write = storageClient.writeSync({
      username,
      category: 'config',
      subcategory: 'etc',
      relativePath: 'mood.json',
      data: payload,
      encoding: 'utf8',
      mode: 0o600,
    });
    if (!write.success) {
      throw new Error(write.error || `Cannot persist mood settings for "${username}"`);
    }
    audit({
      level: 'info',
      category: 'data_change',
      event: 'mood_settings_updated',
      actor,
      details: { username, updates: Object.keys(updates) },
    });
    return next;
  });
}

export function loadMoodState(username: string): MoodState {
  const read = storageClient.readSync({
    username,
    category: 'state',
    relativePath: 'mood-state.json',
    encoding: 'utf8',
  });
  if (!read.success) {
    if (read.error?.startsWith('File not found:')) return {};
    throw new Error(read.error || `Cannot read mood state for "${username}"`);
  }
  const contents = typeof read.data === 'string' ? read.data : read.data?.toString('utf8') ?? '';
  if (!contents.trim()) {
    throw new Error(`Mood state file is empty for "${username}"`);
  }
  const value = JSON.parse(contents) as unknown;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`Mood state must contain a JSON object for "${username}"`);
  }
  return value as MoodState;
}

export function saveMoodState(username: string, patch: MoodState): MoodState {
  return withMoodLock('state', username, () => {
    const definedPatch = Object.fromEntries(Object.entries(patch).filter(([, value]) => value !== undefined));
    const next = { ...loadMoodState(username), ...definedPatch };
    const write = storageClient.writeSync({
      username,
      category: 'state',
      relativePath: 'mood-state.json',
      data: `${JSON.stringify(next, null, 2)}\n`,
      encoding: 'utf8',
      mode: 0o600,
    });
    if (!write.success) {
      throw new Error(write.error || `Cannot persist mood state for "${username}"`);
    }
    return next;
  });
}

export function isPersonaSummaryGloballyEnabled(username?: string): boolean {
  const resolvedUsername = resolveUsername(username);
  if (!resolvedUsername) throw new Error('Mood persona summary settings require a profile username');
  const enabled = loadModelRegistry(false, resolvedUsername).globalSettings?.includePersonaSummary;
  if (enabled === undefined) return true;
  if (typeof enabled !== 'boolean') {
    throw new Error(`includePersonaSummary must be boolean for profile: ${resolvedUsername}`);
  }
  return enabled;
}
