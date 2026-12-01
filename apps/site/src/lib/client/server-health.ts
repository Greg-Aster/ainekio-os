/**
 * Server Health Monitor
 *
 * Mobile checks its local Node.js server; local web checks the same origin.
 * The hosted UI monitors the selected backend using the same transport owner.
 * Profile sync destinations remain independent.
 */

import { get, writable, type Writable } from 'svelte/store';
import { apiFetch, getApiBaseUrl, isReactNativeWebView } from './api-config';

export interface HealthStatus {
  connected: boolean;
  latencyMs: number;
  quality: 'excellent' | 'good' | 'fair' | 'poor' | 'offline';
  lastCheck: Date;
  consecutiveFailures: number;
  serverVersion?: string;
  error?: string;
}

// Quality thresholds (in milliseconds)
const QUALITY_THRESHOLDS = {
  excellent: 100,   // < 100ms
  good: 250,        // < 250ms
  fair: 500,        // < 500ms
};

const CHECK_INTERVAL_MS = 30000;

// Current health status store
const healthStatus: Writable<HealthStatus> = writable({
  connected: false,
  latencyMs: 0,
  quality: 'offline',
  lastCheck: new Date(),
  consecutiveFailures: 0,
});

// Health check interval reference and probe cancellation state
let checkInterval: ReturnType<typeof setInterval> | null = null;
let visibilityHandler: (() => void) | null = null;
let monitorActive = false;
let probeSeq = 0;
let activeProbeController: AbortController | null = null;

function cancelActiveProbe(): void {
  probeSeq += 1;
  if (activeProbeController) {
    activeProbeController.abort();
    activeProbeController = null;
  }
}

/**
 * Calculate quality rating based on latency
 */
function calculateQuality(latencyMs: number, connected: boolean): HealthStatus['quality'] {
  if (!connected) return 'offline';
  if (latencyMs < QUALITY_THRESHOLDS.excellent) return 'excellent';
  if (latencyMs < QUALITY_THRESHOLDS.good) return 'good';
  if (latencyMs < QUALITY_THRESHOLDS.fair) return 'fair';
  return 'poor';
}

async function runHealthProbe(monitorOwned: boolean): Promise<HealthStatus> {
  if (monitorOwned && !monitorActive) {
    return get(healthStatus);
  }

  activeProbeController?.abort();
  const seq = ++probeSeq;
  const controller = new AbortController();
  activeProbeController = controller;
  const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]);

  let status: HealthStatus;
  const start = Date.now();

  // Check server health
  try {
    // Check the existing session endpoint; the full status report probes backends and memory.
    // On React Native WebView, hit the local Node runtime directly so 401 never triggers
    // browser session-invalidation events.
    const response = isReactNativeWebView()
      ? await fetch('http://127.0.0.1:4322/api/auth/me', {
          method: 'GET',
          credentials: getApiBaseUrl() ? 'include' : 'same-origin',
          signal,
        })
      : await apiFetch('/api/auth/me', {
          method: 'GET',
          signal,
        });

    if (seq !== probeSeq || (monitorOwned && !monitorActive)) {
      return get(healthStatus);
    }

    const latencyMs = Date.now() - start;

    // 401/403 means server is reachable, just needs auth
    if (response.ok || response.status === 401 || response.status === 403) {
      status = {
        connected: true,
        latencyMs,
        quality: calculateQuality(latencyMs, true),
        lastCheck: new Date(),
        consecutiveFailures: 0,
      };
    } else {
      const currentFailures = get(healthStatus).consecutiveFailures;

      status = {
        connected: false,
        latencyMs,
        quality: 'offline',
        lastCheck: new Date(),
        consecutiveFailures: currentFailures + 1,
        error: `Server returned ${response.status}`,
      };
    }
  } catch (err) {
    if (seq !== probeSeq || (monitorOwned && !monitorActive)) {
      return get(healthStatus);
    }

    const currentFailures = get(healthStatus).consecutiveFailures;

    status = {
      connected: false,
      latencyMs: Date.now() - start,
      quality: 'offline',
      lastCheck: new Date(),
      consecutiveFailures: currentFailures + 1,
      error: err instanceof Error ? err.message : 'Health check failed',
    };
  } finally {
    if (activeProbeController === controller) {
      activeProbeController = null;
    }
  }

  if (seq !== probeSeq || (monitorOwned && !monitorActive)) {
    return get(healthStatus);
  }

  healthStatus.set(status);
  return status;
}

/**
 * Perform a single health check
 *
 * Check the current API server without reporting an unauthenticated health
 * response as a session failure.
 */
export async function checkHealth(): Promise<HealthStatus> {
  return runHealthProbe(false);
}

function clearPollingInterval(): void {
  if (checkInterval) {
    clearInterval(checkInterval);
    checkInterval = null;
  }
}

function schedulePolling(): void {
  clearPollingInterval();
  if (!monitorActive) return;
  if (typeof document !== 'undefined' && document.hidden) return;
  if (!isReactNativeWebView() && !getApiBaseUrl()) return;

  void runHealthProbe(true);
  checkInterval = setInterval(() => {
    void runHealthProbe(true);
  }, CHECK_INTERVAL_MS);
}

/**
 * Start periodic health monitoring (only when a remote backend or RN WebView is active).
 */
export function startHealthMonitor(): void {
  if (typeof window === 'undefined') return;
  if (!isReactNativeWebView() && !getApiBaseUrl()) return;

  monitorActive = true;
  if (!visibilityHandler && typeof document !== 'undefined') {
    visibilityHandler = () => {
      if (document.hidden) {
        clearPollingInterval();
        cancelActiveProbe();
      } else {
        schedulePolling();
      }
    };
    document.addEventListener('visibilitychange', visibilityHandler);
  }
  schedulePolling();
}

/**
 * Stop health monitoring and detach visibility listener.
 */
export function stopHealthMonitor(): void {
  monitorActive = false;
  cancelActiveProbe();
  clearPollingInterval();
  if (visibilityHandler && typeof document !== 'undefined') {
    document.removeEventListener('visibilitychange', visibilityHandler);
    visibilityHandler = null;
  }
}

/**
 * Force an immediate health check
 */
export async function forceHealthCheck(): Promise<HealthStatus> {
  return checkHealth();
}

// Export stores
export { healthStatus };
