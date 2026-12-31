import { storageClient } from '../storage/storage-client.js';
import { getUserContext } from '../storage/context.js';
import { audit } from '../system/audit.js';

const LOG_PREFIX = '[cognitive-mode]';

export type CognitiveModeId = 'dual' | 'agent' | 'emulation' | 'environment';

export interface CognitiveModeDefinition {
  id: CognitiveModeId;
  label: string;
  description: string;
  guidance: string[];
  defaults: {
    recordingEnabled: boolean;
    proactiveAgents: boolean;
    trainingPipeline: 'enabled' | 'disabled' | 'dual_trigger';
    memoryWriteLevel: 'full' | 'conversation' | 'command_only' | 'read_only';
  };
}

export interface CognitiveModeConfig {
  currentMode: CognitiveModeId;
  lastChanged: string;
  locked?: boolean; // If true, mode cannot be changed
  history?: Array<{ mode: CognitiveModeId; changedAt: string; actor?: string }>;
}

export class CognitiveModeLockedError extends Error {
  readonly code = 'COGNITIVE_MODE_LOCKED';
  readonly currentMode: CognitiveModeId;

  constructor(currentMode: CognitiveModeId) {
    super(`Cognitive mode is locked to ${currentMode} and cannot be changed`);
    this.name = 'CognitiveModeLockedError';
    this.currentMode = currentMode;
  }
}

const MODE_DEFINITIONS: Record<CognitiveModeId, CognitiveModeDefinition> = {
  dual: {
    id: 'dual',
    label: 'Dual Consciousness',
    description: 'Deep cognitive mirroring with continuous ingestion, recording, and learning.',
    guidance: [
      'Continuous recording of conversations and interactions.',
      'Synchronize persona core with the latest user state.',
      'Trigger full-cycle learning pipelines when significant updates occur.'
    ],
    defaults: {
      recordingEnabled: true,
      proactiveAgents: true,
      trainingPipeline: 'dual_trigger',
      memoryWriteLevel: 'full',
    },
  },
  agent: {
    id: 'agent',
    label: 'Agent Mode',
    description: 'Instruction-following assistant optimized for explicit commands.',
    guidance: [
      'Disable autonomous agents unless explicitly requested.',
      'Limit memory writes to command context and outcomes.',
      'Prefer concise, action-oriented responses.'
    ],
    defaults: {
      recordingEnabled: false,
      proactiveAgents: false,
      trainingPipeline: 'disabled',
      memoryWriteLevel: 'command_only',
    },
  },
  emulation: {
    id: 'emulation',
    label: 'Emulation',
    description: 'Stable conversational personality with transcript capture and read-only derived memories.',
    guidance: [
      'Persist raw conversation and inner-dialogue records, but do not create derived memories or modify persona state.',
      'Respond using accumulated knowledge and tone.',
      'Treat session working state as ephemeral; Persona Memory retains the transcript.'
    ],
    defaults: {
      recordingEnabled: false,
      proactiveAgents: false,
      trainingPipeline: 'disabled',
      memoryWriteLevel: 'read_only',
    },
  },
  environment: {
    id: 'environment',
    label: 'Environment Mode',
    description: 'Embodied interface mode for external environments, simulators, games, and robots.',
    guidance: [
      'Read environment observations before responding.',
      'Prefer bounded semantic actions over raw device or keyboard commands.',
      'Queue environment actions through the environment bridge adapter.',
      'Preserve user conversations in shared rolling and long-term memory.'
    ],
    defaults: {
      recordingEnabled: false,
      proactiveAgents: false,
      trainingPipeline: 'disabled',
      memoryWriteLevel: 'conversation',
    },
  },
};

function defaultCognitiveModeConfig(): CognitiveModeConfig {
  const now = new Date().toISOString();
  return {
    currentMode: 'dual',
    lastChanged: now,
    history: [{ mode: 'dual', changedAt: now, actor: 'system' }],
  };
}

function cognitiveModeStorageRequest(username: string) {
  return {
    username,
    category: 'config' as const,
    subcategory: 'persona',
    relativePath: 'cognitive-mode.json',
  };
}

function isNotFoundError(error?: string): boolean {
  return typeof error === 'string' && error.startsWith('File not found:');
}

function resolveOptionalUsername(explicitUsername?: string): string | null {
  if (explicitUsername !== undefined) {
    const trimmed = explicitUsername.trim();
    if (!trimmed || trimmed === 'anonymous') {
      throw new Error('Cognitive mode requires an authenticated profile username');
    }
    return trimmed;
  }
  const ctx = getUserContext();
  const ctxUsername = typeof ctx?.username === 'string' ? ctx.username.trim() : '';
  if (!ctxUsername || ctxUsername === 'anonymous') {
    return null;
  }
  return ctxUsername;
}

function parseCognitiveModeConfig(raw: string): CognitiveModeConfig {
  const parsed = JSON.parse(raw) as Partial<CognitiveModeConfig> | null;
  if (
    !parsed
    || typeof parsed !== 'object'
    || Array.isArray(parsed)
    || typeof parsed.currentMode !== 'string'
    || !(parsed.currentMode in MODE_DEFINITIONS)
  ) {
    throw new Error('Invalid cognitive mode configuration');
  }
  if (parsed.locked !== undefined && typeof parsed.locked !== 'boolean') {
    throw new Error('Invalid cognitive mode configuration');
  }
  return parsed as CognitiveModeConfig;
}

function readCognitiveModeConfig(username?: string): CognitiveModeConfig {
  const targetUsername = resolveOptionalUsername(username);
  if (!targetUsername) {
    return defaultCognitiveModeConfig();
  }

  const read = storageClient.readSync({
    ...cognitiveModeStorageRequest(targetUsername),
    encoding: 'utf8',
  });

  if (!read.success) {
    if (isNotFoundError(read.error)) {
      return defaultCognitiveModeConfig();
    }
    throw new Error(read.error || 'Failed to read cognitive mode configuration');
  }

  const raw = typeof read.data === 'string' ? read.data : read.data?.toString('utf8');
  if (!raw) {
    throw new Error('Invalid cognitive mode configuration');
  }

  return parseCognitiveModeConfig(raw);
}

export function listCognitiveModes(): CognitiveModeDefinition[] {
  return Object.values(MODE_DEFINITIONS);
}

export function getModeDefinition(mode: CognitiveModeId): CognitiveModeDefinition {
  return MODE_DEFINITIONS[mode];
}

/** Read admission provenance without creating a setting or assigning a legacy default. */
export function readRecordedCognitiveMode(username: string): CognitiveModeId | undefined {
  const targetUsername = resolveOptionalUsername(username);
  if (!targetUsername) return undefined;

  const read = storageClient.readSync({
    ...cognitiveModeStorageRequest(targetUsername),
    encoding: 'utf8',
  });

  if (!read.success) {
    if (isNotFoundError(read.error)) {
      return undefined;
    }
    throw new Error(read.error || 'Failed to read cognitive mode configuration');
  }

  const raw = typeof read.data === 'string' ? read.data : read.data?.toString('utf8');
  if (!raw) {
    throw new Error('Invalid cognitive mode configuration');
  }

  return parseCognitiveModeConfig(raw).currentMode;
}

export function loadCognitiveMode(username?: string): CognitiveModeConfig {
  return readCognitiveModeConfig(username);
}

export function saveCognitiveMode(
  nextMode: CognitiveModeId,
  actor: string = 'system',
  username?: string,
): CognitiveModeConfig {
  console.log(`${LOG_PREFIX} saveCognitiveMode() called with mode: ${nextMode}, actor: ${actor}`);
  if (!(nextMode in MODE_DEFINITIONS)) {
    throw new Error(`Invalid cognitive mode: ${String(nextMode)}`);
  }

  const targetUsername = resolveOptionalUsername(username);
  if (!targetUsername) {
    throw new Error('Cannot save cognitive mode: No authenticated user profile');
  }

  const config = readCognitiveModeConfig(targetUsername);

  // Check if mode is locked (e.g., for guest profiles)
  if (config.locked) {
    audit({
      level: 'warn',
      category: 'security',
      event: 'cognitive_mode_change_blocked',
      actor,
      details: {
        reason: 'Mode is locked',
        currentMode: config.currentMode,
        attemptedMode: nextMode,
      },
    });
    throw new CognitiveModeLockedError(config.currentMode);
  }

  if (config.currentMode === nextMode) {
    return config;
  }

  const now = new Date().toISOString();
  const updated: CognitiveModeConfig = {
    currentMode: nextMode,
    lastChanged: now,
    ...(config.locked !== undefined ? { locked: config.locked } : {}),
    history: [
      ...(config.history ?? []),
      { mode: nextMode, changedAt: now, actor },
    ],
  };

  const writeResult = storageClient.writeSync({
    ...cognitiveModeStorageRequest(targetUsername),
    data: JSON.stringify(updated, null, 2),
    encoding: 'utf8',
    mode: 0o600,
  });

  if (!writeResult.success) {
    console.error(`${LOG_PREFIX} Failed to save cognitive mode config:`, writeResult.error);
    throw new Error(writeResult.error || 'Failed to save cognitive mode configuration');
  }

  audit({
    level: 'info',
    category: 'system',
    event: 'cognitive_mode_changed',
    actor,
    details: {
      mode: nextMode,
      previous: config.currentMode,
      guidance: MODE_DEFINITIONS[nextMode].guidance,
    },
  });

  return updated;
}

export function applyModeDefaults(mode: CognitiveModeId): void {
  const def = MODE_DEFINITIONS[mode];
  audit({
    level: 'info',
    category: 'system',
    event: 'cognitive_mode_applied',
    actor: 'system',
    details: {
      mode,
      defaults: def.defaults,
    },
  });
  // Trigger scheduling, Core memory policy, and training load the persisted mode as needed.
}

/**
 * Helper to check if memory writes are allowed based on cognitive mode defaults.
 * Returns true for dual mode (full write access), true for agent mode (command outcomes),
 * and false for emulation mode (derived memory remains read-only; dedicated
 * transcript saver nodes use their narrower recordPersonaMemory capability).
 *
 * @param input - Mode key, full config object, or defaults object
 */
export function canWriteMemory(
  input: CognitiveModeId | CognitiveModeConfig | CognitiveModeDefinition['defaults']
): boolean {
  let defaults: CognitiveModeDefinition['defaults'];

  if (typeof input === 'string') {
    // Mode key provided
    defaults = MODE_DEFINITIONS[input].defaults;
  } else if ('currentMode' in input) {
    // Full config object provided
    defaults = MODE_DEFINITIONS[input.currentMode].defaults;
  } else {
    // Defaults object provided
    defaults = input;
  }

  return defaults.memoryWriteLevel !== 'read_only';
}

/**
 * Helper to check if operator routing is allowed based on cognitive mode.
 * Returns true for dual mode (always operator), true for agent mode (heuristic),
 * and false for emulation mode (chat-only).
 *
 * @param input - Mode key, full config object, or mode definition
 */
export function canUseOperator(
  input: CognitiveModeId | CognitiveModeConfig | CognitiveModeDefinition
): boolean {
  let mode: CognitiveModeId;

  if (typeof input === 'string') {
    // Mode key provided
    mode = input;
  } else if ('currentMode' in input) {
    // Full config object provided
    mode = input.currentMode;
  } else {
    // Mode definition provided
    mode = input.id;
  }

  // Emulation is chat-only. Environment mode has its own action bridge and
  // should not route through the active operator by default.
  return mode !== 'emulation' && mode !== 'environment';
}
