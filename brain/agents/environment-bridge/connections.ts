import WebSocket from 'ws';
import { startRemoteForwarder } from './forwarder.js';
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
}

export interface BridgeEndpoint { url: string; remote?: boolean }

const DEFAULT_RECONNECT_BASE_MS = 1000;
const DEFAULT_LOCAL_UNCONNECTED_MAX_MS = 2500;
const DEFAULT_RECONNECT_MAX_MS = 60_000;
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

/** One Body Control stream remains usable when its robot disconnects or switches. */
export async function runBodyConnection(options: {
  endpoints: BridgeEndpoint[];
  token: string;
  connect: (url: string, signal: AbortSignal, ready: () => void) => Promise<void>;
  changed: (connections: BodyConnection[]) => Promise<void>;
  reconnectBaseMs?: number;
  reconnectLocalMaxMs?: number;
  reconnectMaxMs?: number;
  heartbeat?: SocketHeartbeatOptions;
}, signal: AbortSignal): Promise<void> {
  const reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
  const reconnectMaxMs = Math.max(reconnectBaseMs, options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS);
  const states: BodyConnection[] = options.endpoints.map(endpoint => ({
    endpoint: endpoint.url, adapterConnected: false, connected: false, active: false, ready: false,
  }));
  let active: { identity: string; controller: AbortController; done: Promise<void> } | undefined;
  let selection = Promise.resolve();
  let publication = Promise.resolve();
  let lastAvailabilityError: string | undefined;
  let hasActiveRobot = false;
  const wakeWatchers = new Set<() => void>();
  const deferredForwarders = new Set<ReturnType<typeof startRemoteForwarder>>();
  const report = createCoalescedTaskRunner(async () => {
    try {
      await options.changed(states.map(state => ({ ...state })));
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
    const nowHasActiveRobot = states.some(state => state.active && state.connected);
    const lostActiveRobot = hasActiveRobot && !nowHasActiveRobot;
    hasActiveRobot = nowHasActiveRobot;
    publish();
    if (lostActiveRobot) {
      for (const wake of [...wakeWatchers]) wake();
    }
  };
  const choose = () => {
    if (signal.aborted) return undefined;
    // Body Control owns robot attachment and selection. Connect to any reachable
    // Body Control host, preferring one that currently has a connected robot.
    const available = states.filter(state => state.adapterConnected);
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
        for (const state of states) { state.active = false; state.ready = false; }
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
              }
              catch (error) {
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
  const stop = () => { active?.controller.abort(); reconcile(); };
  signal.addEventListener('abort', stop, { once: true });
  publish();
  async function watch(endpoint: BridgeEndpoint, state: BodyConnection) {
    let forwarder: ReturnType<typeof startRemoteForwarder> | undefined;
    let consecutiveFailures = 0;
    try {
      while (!signal.aborted) {
        let socket: WebSocket | undefined;
        let connectionSignal = signal;
        const close = () => socket?.terminate();
        try {
          if (endpoint.remote) {
            forwarder ??= startRemoteForwarder(endpoint.url, signal);
            connectionSignal = forwarder.signal;
            if (forwarder.failure()) throw forwarder.failure();
            forwarder.clearDetail();
          }
          let detachHeartbeat: (() => void) | undefined;
          await new Promise<void>((resolve, reject) => {
            socket = new WebSocket(endpoint.url, {
              maxPayload: WATCH_SOCKET_MAX_PAYLOAD,
              perMessageDeflate: false,
              followRedirects: false,
            });
            connectionSignal.addEventListener('abort', close, { once: true });
            socket.on('error', reject);
            socket.once('close', (code, reason) => {
              detachHeartbeat?.();
              if (!connectionSignal.aborted) reject(new Error(`Body Control connection closed (${code}): ${reason.toString()}`));
              else resolve();
            });
            socket.once('open', () => {
              detachHeartbeat = attachSocketHeartbeat(socket!, options.heartbeat);
              socket!.send(JSON.stringify({ type: 'bridge.watch', version: 1, token: options.token }));
            });
            socket.on('message', raw => {
              try {
                const message = JSON.parse(raw.toString());
                if (message.type !== 'bridge.availability' || message.version !== 1) throw new Error('Expected bridge.availability version 1');
                consecutiveFailures = 0;
                forwarder?.clearDetail();
                Object.assign(state, { sessionId: message.sessionId, gatewayInstance: message.gatewayInstance,
                  robotId: message.robotId || undefined, adapterConnected: true, connected: message.connected === true });
                if (!state.active) state.error = undefined;
                reconcile();
              } catch (error) { reject(error); }
            });
            if (connectionSignal.aborted) close();
          });
          if (forwarder?.failure()) throw forwarder.failure();
        } catch (error) {
          consecutiveFailures += 1;
          if (!signal.aborted) {
            let message = (error as Error).message;
            if (forwarder) {
              const forwarderMessage = forwarder.signal.aborted
                ? (forwarder.failure()?.message ?? forwarder.detail())
                : forwarder.detail();
              if (forwarderMessage && !message.includes(forwarderMessage)) {
                message = forwarder.signal.aborted ? forwarderMessage : `${message} (${forwarderMessage})`;
              }
            }
            state.error = message;
          }
        } finally {
          connectionSignal.removeEventListener('abort', close);
          socket?.terminate();
          state.adapterConnected = false;
          state.connected = false;
          state.ready = false;
          if (forwarder?.signal.aborted && !signal.aborted) {
            const forwarderMessage = forwarder.failure()?.message ?? forwarder.detail();
            if (forwarderMessage && state.error !== forwarderMessage && !(state.error ?? '').includes(forwarderMessage)) {
              state.error = forwarderMessage;
            }
          }
          reconcile();
          if (forwarder?.signal.aborted && !signal.aborted) {
            await forwarder.stop();
            const forwarderMessage = forwarder.failure()?.message ?? forwarder.detail();
            if (forwarderMessage && state.error !== forwarderMessage && !(state.error ?? '').includes(forwarderMessage)) {
              state.error = forwarderMessage;
              publish();
            }
            forwarder = undefined;
          }
        }
        if (!signal.aborted) {
          const watchedForwarder = forwarder;
          const onForwarderAbort = () => {
            const failure = watchedForwarder?.failure()?.message ?? watchedForwarder?.detail();
            if (failure && !signal.aborted && state.error !== failure) {
              state.error = failure;
              publish();
            }
          };
          watchedForwarder?.signal.addEventListener('abort', onForwarderAbort, { once: true });
          if (watchedForwarder?.signal.aborted) {
            onForwarderAbort();
          }
          try {
            const effectiveMaxMs = (!endpoint.remote && !states.some(s => s.adapterConnected))
              ? Math.min(reconnectMaxMs, Math.max(reconnectBaseMs, options.reconnectLocalMaxMs ?? DEFAULT_LOCAL_UNCONNECTED_MAX_MS))
              : reconnectMaxMs;
            const delayMs = backoffDelayMs(Math.max(1, consecutiveFailures), reconnectBaseMs, effectiveMaxMs);
            await reconnect(signal, delayMs, wakeWatchers, () => { consecutiveFailures = 0; });
          } finally {
            watchedForwarder?.signal.removeEventListener('abort', onForwarderAbort);
          }
          if (forwarder?.signal.aborted && !signal.aborted) {
            await forwarder.stop();
            const forwarderMessage = forwarder.failure()?.message ?? forwarder.detail();
            if (forwarderMessage && state.error !== forwarderMessage && !(state.error ?? '').includes(forwarderMessage)) {
              state.error = forwarderMessage;
              publish();
            }
            forwarder = undefined;
          }
        }
      }
    } finally {
      if (forwarder) {
        if (signal.aborted) {
          deferredForwarders.add(forwarder);
        } else {
          await forwarder.stop();
        }
      }
    }
  }
  try {
    await Promise.all(options.endpoints.map((endpoint, index) => watch(endpoint, states[index])));
  } finally {
    signal.removeEventListener('abort', stop);
    active?.controller.abort();
    reconcile();
    await selection;
    await Promise.allSettled([...deferredForwarders].map(fwd => fwd.stop()));
    deferredForwarders.clear();
    await publication;
  }
}
