import WebSocket from 'ws';
import { isLoopbackBridgeHost } from '@metahuman/core/environment-interface';
import { createCoalescedTaskRunner } from './async-control.js';

export interface BodyConnection {
  endpoint: string;
  sessionId?: string;
  gatewayInstance?: string;
  robotId?: string;
  adapterConnected: boolean;
  /** Physical robot availability reported by Body Control. */
  connected: boolean;
  active: boolean;
  ready: boolean;
  error?: string;
  discovered?: boolean;
}

export interface BridgeEndpoint {
  url: string;
  /** Lower tier number = higher priority (0: local loopback, 1: LAN mDNS, 2: configured endpoints). */
  tier?: number;
}

const DEFAULT_RECONNECT_BASE_MS = 1000;
const DEFAULT_LOCAL_UNCONNECTED_MAX_MS = 2500;
const DEFAULT_RECONNECT_MAX_MS = 60_000;
const DEFAULT_DISCOVERY_INTERVAL_MS = 15_000;
const WATCH_SOCKET_MAX_PAYLOAD = 64 * 1024;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 5_000;
const SLEEP_CHECK_INTERVAL_MS = 2_000;
const SLEEP_JUMP_THRESHOLD_MS = 6_000;

export interface SocketHeartbeatOptions {
  intervalMs?: number;
  timeoutMs?: number;
}

/**
 * Single liveness owner for Environment Bridge WebSockets (watch + control).
 * Sends RFC 6455 PING frames on an interval and immediately after an OS
 * suspend/wake wall-clock jump, terminating half-open dead sockets if no PONG
 * or inbound message arrives within timeoutMs.
 */
export function attachSocketHeartbeat(
  socket: Pick<WebSocket, 'readyState' | 'terminate' | 'on' | 'removeListener'> & { ping?: () => void },
  options: SocketHeartbeatOptions = {},
): () => void {
  if (typeof socket.ping !== 'function') {
    return () => {};
  }
  const intervalMs = Math.max(50, options.intervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS);
  const timeoutMs = Math.max(25, options.timeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS);
  const checkMs = Math.min(SLEEP_CHECK_INTERVAL_MS, Math.max(20, Math.floor(intervalMs / 2)));
  let lastWallClockMs = Date.now();
  let lastPingOrActivityMs = lastWallClockMs;
  let awaitingPong = false;
  let pongTimer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const clearPongDeadline = () => {
    awaitingPong = false;
    if (pongTimer !== undefined) {
      clearTimeout(pongTimer);
      pongTimer = undefined;
    }
  };

  const onInboundActivity = () => {
    lastPingOrActivityMs = Date.now();
    clearPongDeadline();
  };

  const sendProbe = () => {
    if (stopped || socket.readyState !== WebSocket.OPEN) return;
    if (awaitingPong) return;
    awaitingPong = true;
    lastPingOrActivityMs = Date.now();
    pongTimer = setTimeout(() => {
      pongTimer = undefined;
      if (!stopped && awaitingPong) {
        try {
          socket.terminate();
        } catch {
          // Ignore terminate errors on tearing-down socket
        }
      }
    }, timeoutMs);
    try {
      socket.ping!();
    } catch {
      clearPongDeadline();
      try {
        socket.terminate();
      } catch {
        // Ignore
      }
    }
  };

  const tickTimer = setInterval(() => {
    if (stopped || socket.readyState !== WebSocket.OPEN) return;
    const now = Date.now();
    const wallJumpMs = now - lastWallClockMs;
    lastWallClockMs = now;
    if (wallJumpMs >= Math.max(SLEEP_JUMP_THRESHOLD_MS, checkMs * 3)) {
      // Host resumed from suspend/sleep or event-loop stall; probe immediately.
      clearPongDeadline();
      sendProbe();
      return;
    }
    if (!awaitingPong && now - lastPingOrActivityMs >= intervalMs) {
      sendProbe();
    }
  }, checkMs);

  const detach = () => {
    if (stopped) return;
    stopped = true;
    clearInterval(tickTimer);
    clearPongDeadline();
    socket.removeListener('pong', onInboundActivity);
    socket.removeListener('message', onInboundActivity);
    socket.removeListener('close', detach);
    socket.removeListener('error', detach);
  };

  socket.on('pong', onInboundActivity);
  socket.on('message', onInboundActivity);
  socket.on('close', detach);
  socket.on('error', detach);
  return detach;
}

function backoffDelayMs(failures: number, baseMs: number, maxMs: number): number {
  const exponent = Math.max(0, failures - 1);
  return Math.min(maxMs, baseMs * (2 ** Math.min(exponent, 10)));
}

function reconnect(
  signal: AbortSignal,
  delayMs = DEFAULT_RECONNECT_BASE_MS,
  wakeRegistry?: Set<() => void>,
  onWake?: () => void,
): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      wakeRegistry?.delete(wake);
    };
    const finish = () => { cleanup(); resolve(); };
    const wake = () => { onWake?.(); finish(); };
    const timer = setTimeout(finish, delayMs);
    signal.addEventListener('abort', finish, { once: true });
    wakeRegistry?.add(wake);
  });
}

function isLoopbackEndpointUrl(rawUrl: string): boolean {
  try {
    return isLoopbackBridgeHost(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

interface ManagedWatcher {
  endpoint: BridgeEndpoint;
  tier: number;
  order: number;
  dynamic: boolean;
  state: BodyConnection;
  controller: AbortController;
  done: Promise<void>;
}

/** One Body Control stream remains usable when its robot disconnects or switches. */
export async function runBodyConnection(options: {
  endpoints: BridgeEndpoint[];
  token: string;
  connect: (url: string, signal: AbortSignal, ready: () => void) => Promise<void>;
  changed: (connections: BodyConnection[]) => Promise<void>;
  discoverEndpoints?: (signal: AbortSignal) => Promise<string[]>;
  discoveryIntervalMs?: number;
  reconnectBaseMs?: number;
  reconnectLocalMaxMs?: number;
  reconnectMaxMs?: number;
  heartbeat?: SocketHeartbeatOptions;
}, signal: AbortSignal): Promise<void> {
  const reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
  const reconnectMaxMs = Math.max(reconnectBaseMs, options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS);
  const discoveryIntervalMs = Math.max(500, options.discoveryIntervalMs ?? DEFAULT_DISCOVERY_INTERVAL_MS);

  const watchers = new Map<string, ManagedWatcher>();
  let nextOrder = 0;
  let active: { identity: string; controller: AbortController; done: Promise<void> } | undefined;
  let selection = Promise.resolve();
  let publication = Promise.resolve();
  let lastAvailabilityError: string | undefined;
  let hasActiveRobot = false;
  const wakeWatchers = new Set<() => void>();

  const orderedWatchers = (): ManagedWatcher[] =>
    [...watchers.values()].sort((a, b) => (a.tier - b.tier) || (a.order - b.order));

  const orderedStates = (): BodyConnection[] =>
    orderedWatchers().map(entry => entry.state);

  const report = createCoalescedTaskRunner(async () => {
    try {
      await options.changed(orderedStates().map(state => ({ ...state })));
      lastAvailabilityError = undefined;
    } catch (error) {
      const message = (error as Error).message;
      if (message !== lastAvailabilityError) {
        lastAvailabilityError = message;
        console.error(`[environment-bridge] availability reporting failed: ${message}`);
      }
    }
  });
  const publish = () => { publication = report(); };
  const notifyRobotAvailability = () => {
    const states = orderedStates();
    const nowHasActiveRobot = states.some(state => state.active && state.connected);
    const lostActiveRobot = hasActiveRobot && !nowHasActiveRobot;
    hasActiveRobot = nowHasActiveRobot;
    publish();
    if (lostActiveRobot) {
      for (const wake of [...wakeWatchers]) wake();
    }
  };

  const deduplicatedAvailableStates = (): BodyConnection[] => {
    const seenInstances = new Set<string>();
    const result: BodyConnection[] = [];
    for (const state of orderedStates()) {
      if (!state.adapterConnected) continue;
      if (state.gatewayInstance) {
        if (seenInstances.has(state.gatewayInstance)) continue;
        seenInstances.add(state.gatewayInstance);
      }
      result.push(state);
    }
    return result;
  };

  const choose = () => {
    if (signal.aborted) return undefined;
    // Body Control owns robot attachment and selection. Connect to any reachable
    // Body Control host in priority order (local -> LAN mDNS -> configured endpoints),
    // preferring one that currently has a connected robot.
    const available = deduplicatedAvailableStates();
    const bodies = available.filter(state => state.connected && state.robotId);
    return bodies.find(state => state.active) ?? bodies[0]
      ?? available.find(state => state.active) ?? available[0];
  };

  const reconcile = () => {
    // Body Control owns robot changes within its stream. Host changes retire it.
    selection = selection.then(async () => {
      try {
        const selected = choose();
        const identity = selected && `${selected.endpoint}\n${selected.gatewayInstance}`;
        if (active?.identity === identity) { notifyRobotAvailability(); return; }
        if (active) { active.controller.abort(); await active.done; active = undefined; }
        for (const state of orderedStates()) { state.active = false; state.ready = false; }
        const next = choose();
        if (next) {
          next.active = true;
          const controller = new AbortController();
          let lastConnectionError: string | undefined;
          let consecutiveConnectionFailures = 0;
          const done = (async () => {
            while (!controller.signal.aborted) {
              try {
                await options.connect(next.endpoint, controller.signal, () => {
                  if (controller.signal.aborted) return;
                  lastConnectionError = undefined;
                  consecutiveConnectionFailures = 0;
                  next.ready = true;
                  next.error = undefined;
                  publish();
                });
                consecutiveConnectionFailures = 0;
              } catch (error) {
                consecutiveConnectionFailures += 1;
                if (!controller.signal.aborted) {
                  next.error = (error as Error).message;
                  if (next.error !== lastConnectionError) {
                    lastConnectionError = next.error;
                    console.error(`[environment-bridge] connection failed: ${next.error}`);
                  }
                }
              }
              next.ready = false;
              publish();
              if (!controller.signal.aborted) {
                const delayMs = backoffDelayMs(Math.max(1, consecutiveConnectionFailures), reconnectBaseMs, reconnectMaxMs);
                await reconnect(controller.signal, delayMs);
              }
            }
          })();
          active = { identity: `${next.endpoint}\n${next.gatewayInstance}`, controller, done };
        }
        notifyRobotAvailability();
      } catch (error) {
        console.error(`[environment-bridge] connection selection failed: ${(error as Error)?.message ?? String(error)}`);
      }
    });
  };

  async function watchLoop(endpoint: BridgeEndpoint, state: BodyConnection, watchSignal: AbortSignal): Promise<void> {
    let consecutiveFailures = 0;
    const isLocalEndpoint = isLoopbackEndpointUrl(endpoint.url);
    while (!watchSignal.aborted) {
      let socket: WebSocket | undefined;
      const close = () => socket?.terminate();
      try {
        let detachHeartbeat: (() => void) | undefined;
        await new Promise<void>((resolve, reject) => {
          socket = new WebSocket(endpoint.url, {
            headers: { Authorization: `Bearer ${options.token}` },
            maxPayload: WATCH_SOCKET_MAX_PAYLOAD,
            perMessageDeflate: false,
            followRedirects: false,
          });
          watchSignal.addEventListener('abort', close, { once: true });
          socket.on('error', reject);
          socket.once('close', (code, reason) => {
            detachHeartbeat?.();
            if (!watchSignal.aborted) reject(new Error(`Body Control connection closed (${code}): ${reason.toString()}`));
            else resolve();
          });
          socket.once('open', () => {
            detachHeartbeat = attachSocketHeartbeat(socket!, options.heartbeat);
            socket!.send(JSON.stringify({ type: 'bridge.watch', version: 1, token: options.token }));
          });
          socket.on('message', raw => {
            try {
              const message = JSON.parse(raw.toString());
              if (message.type !== 'bridge.availability' || message.version !== 1) {
                throw new Error('Expected bridge.availability version 1');
              }
              consecutiveFailures = 0;
              Object.assign(state, {
                sessionId: message.sessionId,
                gatewayInstance: message.gatewayInstance,
                robotId: message.robotId || undefined,
                adapterConnected: true,
                connected: message.connected === true,
              });
              if (!state.active) state.error = undefined;
              reconcile();
            } catch (error) {
              reject(error);
            }
          });
          if (watchSignal.aborted) close();
        });
      } catch (error) {
        consecutiveFailures += 1;
        if (!watchSignal.aborted) {
          state.error = (error as Error).message;
        }
      } finally {
        watchSignal.removeEventListener('abort', close);
        socket?.terminate();
        state.adapterConnected = false;
        state.connected = false;
        state.ready = false;
        reconcile();
      }
      if (!watchSignal.aborted) {
        const effectiveMaxMs = (isLocalEndpoint && !orderedStates().some(s => s.adapterConnected))
          ? Math.min(reconnectMaxMs, Math.max(reconnectBaseMs, options.reconnectLocalMaxMs ?? DEFAULT_LOCAL_UNCONNECTED_MAX_MS))
          : reconnectMaxMs;
        const delayMs = backoffDelayMs(Math.max(1, consecutiveFailures), reconnectBaseMs, effectiveMaxMs);
        await reconnect(watchSignal, delayMs, wakeWatchers, () => { consecutiveFailures = 0; });
      }
    }
  }

  const addWatcher = (endpoint: BridgeEndpoint, dynamic: boolean): void => {
    if (watchers.has(endpoint.url)) return;
    const tier = endpoint.tier ?? (dynamic ? 1 : (nextOrder === 0 ? 0 : 2));
    const order = nextOrder++;
    const controller = new AbortController();
    const abortFromParent = () => controller.abort();
    signal.addEventListener('abort', abortFromParent, { once: true });
    if (signal.aborted) controller.abort();
    const state: BodyConnection = {
      endpoint: endpoint.url,
      adapterConnected: false,
      connected: false,
      active: false,
      ready: false,
      ...(dynamic ? { discovered: true } : {}),
    };
    const done = watchLoop(endpoint, state, controller.signal).finally(() => {
      signal.removeEventListener('abort', abortFromParent);
    });
    watchers.set(endpoint.url, { endpoint, tier, order, dynamic, state, controller, done });
  };

  for (const endpoint of options.endpoints) {
    addWatcher(endpoint, false);
  }

  const stop = () => {
    for (const watcher of watchers.values()) watcher.controller.abort();
    active?.controller.abort();
    reconcile();
  };
  signal.addEventListener('abort', stop, { once: true });
  publish();

  const discoveryLoop = (async () => {
    if (!options.discoverEndpoints) return;
    while (!signal.aborted) {
      try {
        const discoveredUrls = await options.discoverEndpoints(signal);
        if (signal.aborted) break;
        const currentDiscovered = new Set(discoveredUrls);
        let changedWatchers = false;
        for (const url of currentDiscovered) {
          if (!watchers.has(url)) {
            addWatcher({ url, tier: 1 }, true);
            changedWatchers = true;
          }
        }
        const staleRemovals: Promise<void>[] = [];
        for (const [url, watcher] of [...watchers.entries()]) {
          if (watcher.dynamic && !currentDiscovered.has(url) && !watcher.state.adapterConnected && !watcher.state.active) {
            watcher.controller.abort();
            watchers.delete(url);
            staleRemovals.push(watcher.done);
            changedWatchers = true;
          }
        }
        if (staleRemovals.length > 0) {
          await Promise.allSettled(staleRemovals);
        }
        if (changedWatchers) {
          publish();
        }
      } catch {
        // Discovery errors are non-fatal; existing watchers continue uninterrupted.
      }
      if (!signal.aborted) {
        await reconnect(signal, discoveryIntervalMs, wakeWatchers);
      }
    }
  })();

  try {
    await discoveryLoop;
    await Promise.all([...watchers.values()].map(watcher => watcher.done));
  } finally {
    signal.removeEventListener('abort', stop);
    for (const watcher of watchers.values()) watcher.controller.abort();
    await Promise.allSettled([...watchers.values()].map(watcher => watcher.done));
    active?.controller.abort();
    reconcile();
    await selection;
    await publication;
  }
}
