/** Shared trust and policy contracts used by Agency and the operator. */

import { storageClient } from '../storage/storage-client.js';

export type SkillRisk = 'low' | 'medium' | 'high';
export type TrustLevel = 'observe' | 'suggest' | 'supervised_auto' | 'bounded_auto' | 'adaptive_auto';
const TRUST_LEVEL_VALUES: readonly TrustLevel[] = [
  'observe',
  'suggest',
  'supervised_auto',
  'bounded_auto',
  'adaptive_auto',
];
/**
 * Load current trust level from persona/decision-rules.json via canonical storage.
 */
export function loadTrustLevel(options: { strict?: boolean; username?: string } = {}): TrustLevel {
  try {
    const read = storageClient.readSync({
      username: options.username,
      category: 'config',
      subcategory: 'persona',
      relativePath: 'decision-rules.json',
      encoding: 'utf8',
    });
    if (!read.success) {
      throw new Error(read.error || 'Could not read decision-rules');
    }
    const data = typeof read.data === 'string' ? read.data : read.data?.toString('utf8');
    if (!data) {
      throw new Error('Decision rules file is empty');
    }
    const rules = JSON.parse(data);
    // Handle both trustLevel and trust_level for compatibility
    const trustLevel = rules.trustLevel ?? rules.trust_level;
    if (!TRUST_LEVEL_VALUES.includes(trustLevel)) {
      throw new Error(`Unsupported trust level: ${String(trustLevel)}`);
    }
    return trustLevel;
  } catch (error) {
    if (options.strict) {
      throw new Error(`Could not load trust level: ${(error as Error).message}`, { cause: error });
    }
    console.warn('[skills] Could not load trust level, defaulting to observe');
    return 'observe';
  }
}
