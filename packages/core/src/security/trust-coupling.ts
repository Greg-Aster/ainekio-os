import { storageClient } from '../storage/storage-client.js';
import { audit } from '../system/audit.js';
import { assertProgrammaticTrustMutationAllowed } from './trust-guard.js';
import type { CognitiveModeId } from '../graph/cognitive-mode.js';
import type { TrustLevel } from '../tools/skills.js';

export interface TrustCouplingConfig {
  version: string;
  description: string;
  coupled: boolean;
  mappings: Record<CognitiveModeId, TrustLevel>;
  description_text: Record<CognitiveModeId, string>;
}

function defaultTrustCouplingConfig(): TrustCouplingConfig {
  return {
    version: '1.0.0',
    description: 'Trust level coupling with cognitive modes',
    coupled: true,
    mappings: {
      dual: 'supervised_auto',
      agent: 'suggest',
      emulation: 'observe',
      environment: 'suggest',
    },
    description_text: {
      dual: 'Full cognitive mirroring with supervised autonomy',
      agent: 'Assistant mode with suggestion-based trust',
      emulation: 'Read-only demonstration mode with observe-only trust',
      environment: 'Environment bridge mode with bounded semantic actions',
    },
  };
}

/**
 * Load trust coupling configuration via the canonical storage client.
 * Fails closed when storage is locked/unavailable/corrupt and never writes on read.
 */
export function loadTrustCoupling(username?: string): TrustCouplingConfig {
  const read = storageClient.readSync({
    username,
    category: 'config',
    subcategory: 'etc',
    relativePath: 'trust-coupling.json',
    encoding: 'utf8',
  });

  if (!read.success) {
    if (read.error?.startsWith('File not found:')) {
      return defaultTrustCouplingConfig();
    }
    throw new Error(read.error || 'Failed to read trust coupling configuration');
  }

  const raw = typeof read.data === 'string' ? read.data : read.data?.toString('utf8');
  if (!raw) {
    throw new Error('Trust coupling configuration is empty');
  }

  const parsed = JSON.parse(raw) as Partial<TrustCouplingConfig>;
  if (
    !parsed
    || typeof parsed !== 'object'
    || typeof parsed.coupled !== 'boolean'
    || !parsed.mappings
    || typeof parsed.mappings !== 'object'
  ) {
    throw new Error('Invalid trust coupling configuration');
  }

  return parsed as TrustCouplingConfig;
}

/**
 * Save trust coupling configuration via the canonical storage client.
 */
export function saveTrustCoupling(
  config: TrustCouplingConfig,
  actor: string = 'system',
  username?: string
): void {
  assertProgrammaticTrustMutationAllowed('saveTrustCoupling', actor);
  const write = storageClient.writeSync({
    username,
    category: 'config',
    subcategory: 'etc',
    relativePath: 'trust-coupling.json',
    data: JSON.stringify(config, null, 2),
    encoding: 'utf8',
  });

  if (!write.success) {
    throw new Error(write.error || 'Failed to save trust coupling configuration');
  }

  audit({
    level: 'info',
    category: 'security',
    event: 'trust_coupling_changed',
    actor,
    details: {
      coupled: config.coupled,
      mappings: config.mappings,
    },
  });
}

/**
 * Check if trust level is coupled to cognitive mode
 */
export function isCoupled(username?: string): boolean {
  const config = loadTrustCoupling(username);
  return config.coupled;
}

/**
 * Toggle coupling state
 */
export function toggleCoupling(actor: string = 'system', username?: string): boolean {
  const config = loadTrustCoupling(username);
  config.coupled = !config.coupled;
  saveTrustCoupling(config, actor, username);

  audit({
    level: 'info',
    category: 'security',
    event: 'trust_coupling_toggled',
    actor,
    details: {
      coupled: config.coupled,
    },
  });

  return config.coupled;
}

/**
 * Get the mapped trust level for a cognitive mode
 */
export function getMappedTrustLevel(mode: CognitiveModeId, username?: string): TrustLevel {
  const config = loadTrustCoupling(username);
  return config.mappings[mode] ?? 'suggest';
}

/**
 * Update the trust level mapping for a cognitive mode
 */
export function setMappedTrustLevel(
  mode: CognitiveModeId,
  trustLevel: TrustLevel,
  actor: string = 'system',
  username?: string
): void {
  const config = loadTrustCoupling(username);
  config.mappings[mode] = trustLevel;
  saveTrustCoupling(config, actor, username);
}
