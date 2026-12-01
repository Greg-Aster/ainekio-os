/**
 * Security Policy Store
 *
 * Manages the current security policy capability display for the UI.
 * Fetches policy from /api/security/policy and makes it available
 * to components via Svelte stores. The API router is the enforcement owner;
 * this store must not be treated as a security boundary.
 */

import { writable, derived } from 'svelte/store';
import { apiFetch } from '../lib/client/api-config';

export interface SecurityPolicy {
  canWriteMemory: boolean;
  canUseOperator: boolean;
  canChangeMode: boolean;
  canChangeTrust: boolean;
  canAccessTraining: boolean;
  canFactoryReset: boolean;
  role: 'owner' | 'standard' | 'guest' | 'anonymous';
  mode: 'dual' | 'agent' | 'emulation' | 'environment';
  sessionId?: string;
}

interface SecurityPolicyResponse {
  success: boolean;
  policy: SecurityPolicy & {
    isReadOnly: boolean;
    isOwner: boolean;
    isGuest: boolean;
  };
}

// Core policy store
export const policyStore = writable<SecurityPolicy | null>(null);

// Derived stores for common checks
export const canWriteMemory = derived(
  policyStore,
  ($policy) => $policy?.canWriteMemory ?? false
);

export const isOwner = derived(
  policyStore,
  ($policy) => $policy?.role === 'owner'
);

export const currentMode = derived(
  policyStore,
  ($policy) => $policy?.mode ?? 'dual'
);

let policyEpoch = 0;
let activeController: AbortController | null = null;
let inFlightPolicyFetch: Promise<void> | null = null;

export function clearSecurityPolicy(): void {
  policyEpoch += 1;
  activeController?.abort();
  activeController = null;
  inFlightPolicyFetch = null;
  policyStore.set(null);
}

/**
 * Fetch the current security policy from the API.
 * A newer call supersedes any older in-flight fetch so post-mutation or
 * post-login reads cannot be overwritten by stale responses.
 */
export async function fetchSecurityPolicy(): Promise<void> {
  policyEpoch += 1;
  const epoch = policyEpoch;

  activeController?.abort();
  const controller = new AbortController();
  activeController = controller;

  const pending = (async () => {
    try {
      const res = await apiFetch('/api/security/policy', {
        cache: 'no-store',
        signal: controller.signal,
      });

      if (epoch !== policyEpoch || controller.signal.aborted) {
        return;
      }

      if (!res.ok) {
        throw new Error(`Failed to fetch policy (status ${res.status})`);
      }

      const data: SecurityPolicyResponse = await res.json();

      if (epoch !== policyEpoch || controller.signal.aborted) {
        return;
      }

      if (data.success && data.policy) {
        policyStore.set(data.policy);
      } else {
        throw new Error('Invalid policy response');
      }
    } catch (error) {
      if (epoch !== policyEpoch || controller.signal.aborted) {
        return;
      }
      console.error('[security-policy] Failed to fetch policy:', error);
      policyStore.set(null);
    }
  })();

  inFlightPolicyFetch = pending;
  try {
    await pending;
  } finally {
    if (activeController === controller) {
      activeController = null;
    }
    if (inFlightPolicyFetch === pending) {
      inFlightPolicyFetch = null;
    }
  }
}
