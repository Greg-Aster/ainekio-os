/**
 * Standalone web server lifecycle owner.
 *
 * Starts Work Coordinator, authenticated model services, QueueSystem, and
 * configured autonomy mode eagerly at server boot (and idempotently on first
 * middleware load in dev mode), and drains/closes them cleanly on SIGTERM/SIGINT.
 */

import { claimWorkCoordinatorOwnership, ensureQueueSystemStarted, getQueueSystem } from '@metahuman/core/queue';
import { registerDomainWorkHandlers } from '@metahuman/core/coordinator/register-domain-handlers';
import { getModeController } from '@metahuman/core/active-operator/mode';
import { startAuthenticatedModelServices } from '@metahuman/core/llm-backend';
import { eventBus } from '@metahuman/core/event-bus';
import { closeSessionDatabase } from '@metahuman/core/sessions';

export interface StoppableServer {
  stop(): Promise<void>;
}

const SHUTDOWN_TIMEOUT_MS = 4_500;

let bootPromise: Promise<void> | null = null;
let shutdownPromise: Promise<void> | null = null;
let unsubscribeModelServices: (() => void) | null = null;

export function ensureServerLifecycleStarted(): Promise<void> {
  if (bootPromise) return bootPromise;
  claimWorkCoordinatorOwnership();
  registerDomainWorkHandlers();
  unsubscribeModelServices = startAuthenticatedModelServices();
  const pending = ensureQueueSystemStarted()
    .then(() => {
      getModeController().applyConfiguredMode();
    })
    .catch(error => {
      console.error('[server-boot] Work coordinator failed to start:', error);
    });
  bootPromise = pending;
  return pending;
}

export function registerServerShutdown(server?: StoppableServer): void {
  const handleSignal = (signal: NodeJS.Signals) => {
    if (shutdownPromise) return;
    shutdownPromise = (async () => {
      const forceExit = setTimeout(() => {
        console.error(`[server-shutdown] Timed out after ${SHUTDOWN_TIMEOUT_MS}ms (${signal})`);
        process.exit(1);
      }, SHUTDOWN_TIMEOUT_MS);
      forceExit.unref();

      try {
        unsubscribeModelServices?.();
        unsubscribeModelServices = null;
        if (server) {
          await server.stop().catch(error => {
            console.error(`[server-shutdown] HTTP server close failed (${signal}):`, error);
          });
        }
        await getQueueSystem().dispose().catch(error => {
          console.error(`[server-shutdown] QueueSystem dispose failed (${signal}):`, error);
        });
        eventBus.disconnect();
        closeSessionDatabase();
      } finally {
        clearTimeout(forceExit);
        process.exit(0);
      }
    })();
  };

  process.once('SIGTERM', () => handleSignal('SIGTERM'));
  process.once('SIGINT', () => handleSignal('SIGINT'));
}
