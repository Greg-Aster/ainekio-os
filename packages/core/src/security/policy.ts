/** Shared trust ordering used by Agency and operator policy. */

import type { TrustLevel } from '../tools/skills.js';

export const TRUST_LEVEL_ORDER: Readonly<Record<TrustLevel, number>> = Object.freeze({
  observe: 0,
  suggest: 1,
  supervised_auto: 2,
  bounded_auto: 3,
  adaptive_auto: 4,
});

function trustLevelRank(level: string): number | undefined {
  return Object.prototype.hasOwnProperty.call(TRUST_LEVEL_ORDER, level)
    ? TRUST_LEVEL_ORDER[level as TrustLevel]
    : undefined;
}

/**
 * Check if current trust level meets minimum requirement.
 * Fails closed (returns false) for any unrecognized trust level.
 */
export function meetsMinimumTrust(current: TrustLevel | string, required: TrustLevel | string): boolean {
  const currentRank = trustLevelRank(current);
  const requiredRank = trustLevelRank(required);
  if (currentRank === undefined || requiredRank === undefined) {
    return false;
  }
  return currentRank >= requiredRank;
}

export const meetsMinTrustLevel = meetsMinimumTrust;
