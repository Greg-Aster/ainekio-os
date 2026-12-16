import assert from 'node:assert/strict';
import test from 'node:test';
import WebSocket, { WebSocketServer } from 'ws';
import { runBodyConnection, type BodyConnection } from './connections.js';

async function host(robotId?: string) {
  const server = new WebSocketServer({ port: 0 });
  await new Promise<void>(resolve => server.once('listening', resolve));
  let robot = robotId;
  let generation = 1;
  const sockets = new Set<WebSocket>();
  const message = () => JSON.stringify({ type: 'bridge.availability', version: 1,
    sessionId: 'shared-session', gatewayInstance: `${(server.address() as { port: number }).port}:${generation}`, robotId: robot, connected: !!robot });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('message', raw => {
      assert.deepEqual(JSON.parse(raw.toString()), { type: 'bridge.watch', version: 1, token: 'fixture' });
      socket.send(message());
    });
  });
  return {
    url: `ws://127.0.0.1:${(server.address() as { port: number }).port}/environment`,
    update(id?: string) { robot = id; sockets.forEach(socket => socket.send(message())); },
    restart() { generation++; sockets.forEach(socket => socket.send(message())); },
    disconnect() { sockets.forEach(socket => socket.terminate()); },
    async close() { sockets.forEach(socket => socket.terminate()); await new Promise<void>(resolve => server.close(() => resolve())); },
  };
}

async function fixture(availableRobot?: string) {
  const local = await host(availableRobot);
  const controller = new AbortController();
  let snapshot: BodyConnection[] = [];
  let observed: (() => void) | undefined;
  const active = new Set<string>(); const admitted: string[] = [];
  const run = runBodyConnection({ endpoints: [{ url: local.url }], token: 'fixture',
    async connect(url, signal, ready) {
      assert.equal(active.size, 0, 'Only one action stream may own the body session');
      active.add(url); admitted.push(url); ready();
      await new Promise<void>(resolve => { signal.addEventListener('abort', () => resolve(), { once: true }); if (signal.aborted) resolve(); });
      active.delete(url);
    },
    async changed(value) { snapshot = value; observed?.(); },
  }, controller.signal);
  return { local, active, admitted, snapshot: () => snapshot,
    async until(predicate: (value: BodyConnection[]) => boolean) {
      if (predicate(snapshot)) return;
      await new Promise<void>(resolve => { observed = () => { if (predicate(snapshot)) { observed = undefined; resolve(); } }; });
    },
    async close() { controller.abort(); await run; await local.close(); assert.equal(active.size, 0); },
  };
}

test('Body Control stays connected without a robot and retains one stream across robot reconnects', { timeout: 10000 }, async () => {
  const f = await fixture();
  try {
    await f.until(states => states.every(state => !!state.sessionId));
    assert.equal(f.snapshot()[0].adapterConnected, true, 'Authenticated Body Control is available independently of the robot');
    await f.until(states => states[0].ready && !states[0].connected);
    assert.equal(f.admitted.length, 1);
    for (let cycle = 0; cycle < 2; cycle++) {
      f.local.update('robot-a');
      await f.until(states => states[0].connected && states[0].ready);
      f.local.update();
      await f.until(states => !states[0].connected && states[0].ready);
      assert.equal(f.snapshot()[0].adapterConnected, true);
    }
    assert.deepEqual(f.admitted, [f.local.url], 'Robot loss does not tear down Body Control computer speech');
  } finally { await f.close(); }
});

test('Body Control automatically switches active robots on the same stream without bridge restart', { timeout: 10000 }, async () => {
  const f = await fixture('robot-a');
  try {
    await f.until(states => states[0].ready && states[0].connected && states[0].robotId === 'robot-a');
    assert.deepEqual(f.admitted, [f.local.url]);
    f.local.update('robot-b');
    await f.until(states => states[0].ready && states[0].connected && states[0].robotId === 'robot-b');
    f.local.update();
    await f.until(states => !states[0].connected && states[0].ready);
    f.local.update('robot-c');
    await f.until(states => states[0].ready && states[0].connected && states[0].robotId === 'robot-c');
    assert.deepEqual(f.admitted, [f.local.url], 'Switching robots in Body Control retains one stream');
  } finally { await f.close(); }
});

test('stopping a connection releases its active control stream', { timeout: 10000 }, async () => {
  const f = await fixture('robot-a');
  try {
    await f.until(states => states[0].active);
    assert.deepEqual([...f.active], [f.local.url]);
  } finally { await f.close(); }
});

test('Body Control socket loss clears host readiness and reconnects without duplicating control', { timeout: 10000 }, async () => {
  const f = await fixture();
  try {
    await f.until(states => states[0].ready);
    f.local.disconnect();
    await f.until(states => !states[0].adapterConnected && !states[0].ready && !states[0].active);
    await f.until(states => states[0].adapterConnected && states[0].ready);
    assert.deepEqual(f.admitted, [f.local.url, f.local.url]);
    f.local.restart();
    await f.until(states => states[0].ready && f.admitted.length === 3);
    assert.deepEqual([...f.active], [f.local.url]);
  } finally { await f.close(); }
});

async function roamingFixture(localRobot?: string, remoteRobot?: string) {
  const local = await host(localRobot);
  const remote = await host(remoteRobot);
  const controller = new AbortController();
  let snapshot: BodyConnection[] = [];
  let changed: (() => void) | undefined;
  const active = new Set<string>();
  const admissions: string[] = [];
  let controlError: string | undefined;
  const run = runBodyConnection({ endpoints: [{ url: local.url }, { url: remote.url }], token: 'fixture',
    async connect(url, signal, ready) {
      if (controlError) throw new Error(controlError);
      assert.equal(active.size, 0, 'The old stream must be released before the next host starts');
      active.add(url); admissions.push(url); ready();
      await new Promise<void>(resolve => { signal.addEventListener('abort', () => resolve(), { once: true }); if (signal.aborted) resolve(); });
      active.delete(url);
    },
    async changed(value) { snapshot = value; changed?.(); },
  }, controller.signal);
  return { local, remote, admissions,
    failControl(message: string) { controlError = message; },
    recoverControl() { controlError = undefined; },
    async until(predicate: (value: BodyConnection[]) => boolean) {
      if (predicate(snapshot)) return;
      await new Promise<void>(resolve => { changed = () => { if (predicate(snapshot)) { changed = undefined; resolve(); } }; });
    },
    async close() { controller.abort(); await run; await local.close(); await remote.close(); assert.equal(active.size, 0); },
  };
}

test('automatic following moves remote to local and back without restarting the bridge or duplicating control', { timeout: 10000 }, async () => {
  const f = await roamingFixture(undefined, 'robot-a');
  try {
    await f.until(states => states[1].ready);
    f.local.update('robot-a');
    await f.until(states => states[0].connected);
    const initial = [...f.admissions];
    assert.equal(initial.at(-1), f.remote.url);
    assert.equal(f.admissions.filter(url => url === f.remote.url).length, 1, 'A returning host cannot seize a working robot connection');
    f.remote.update();
    await f.until(states => states[0].ready && !states[1].active);
    f.remote.update('robot-a');
    await f.until(states => states[1].connected);
    assert.deepEqual(f.admissions, [...initial, f.local.url]);
    f.local.update();
    await f.until(states => states[1].ready && !states[0].active);
    assert.deepEqual(f.admissions, [...initial, f.local.url, f.remote.url]);
  } finally { await f.close(); }
});

test('automatic following switches to whichever host currently has an active Body Control robot', { timeout: 10000 }, async () => {
  const f = await roamingFixture('robot-a', 'robot-b');
  try {
    await f.until(states => states[0].ready && states[1].connected);
    f.local.update();
    await f.until(states => states[1].ready && states[1].robotId === 'robot-b' && !states[0].active);
    assert.deepEqual(f.admissions, [f.local.url, f.remote.url]);
    f.remote.update();
    await f.until(states => states[1].ready && !states[1].connected);
    f.local.update('robot-v2-sim');
    await f.until(states => states[0].ready && states[0].robotId === 'robot-v2-sim' && !states[1].active);
    assert.deepEqual(f.admissions, [f.local.url, f.remote.url, f.local.url]);
  } finally { await f.close(); }
});

test('a failed Core action stream stays visibly not ready while its gateway is available and recovers', { timeout: 10000 }, async () => {
  const f = await roamingFixture();
  try {
    f.failControl('Environment action stream failed (503)');
    f.local.update('robot-a');
    await f.until(states => states[0].connected && states[0].error?.includes('503') === true && !states[0].ready);
    f.recoverControl();
    await f.until(states => states[0].ready && !states[0].error);
    assert.deepEqual(f.admissions, [f.local.url]);
  } finally { await f.close(); }
});

test('unreachable secondary host backs off and deduplicates availability failure logs while keeping primary active', { timeout: 10000 }, async () => {
  const local = await host('robot-a');
  const failingServer = new WebSocketServer({ port: 0 });
  await new Promise<void>(resolve => failingServer.once('listening', resolve));
  const deadPort = (failingServer.address() as { port: number }).port;
  const attemptTimes: number[] = [];
  failingServer.on('connection', socket => {
    attemptTimes.push(Date.now());
    socket.terminate();
  });

  const controller = new AbortController();
  let snapshot: BodyConnection[] = [];
  const originalConsoleError = console.error;
  const loggedErrors: string[] = [];
  console.error = (...args: unknown[]) => { loggedErrors.push(args.map(String).join(' ')); };
  const run = runBodyConnection({
    endpoints: [
      { url: local.url },
      { url: `ws://127.0.0.1:${deadPort}/environment` },
    ],
    token: 'fixture',
    reconnectBaseMs: 30,
    reconnectMaxMs: 240,
    async connect(_url, connSignal, ready) {
      ready();
      await new Promise<void>(resolve => {
        if (connSignal.aborted) resolve();
        else connSignal.addEventListener('abort', () => resolve(), { once: true });
      });
    },
    async changed(value) {
      snapshot = value;
      throw new Error('Core telemetry offline');
    },
  }, controller.signal);

  try {
    await new Promise(resolve => setTimeout(resolve, 420));
    assert.equal(snapshot[0]?.ready, true);
    assert.equal(snapshot[0]?.connected, true);
    assert.match(snapshot[1]?.error ?? '', /closed|ECONNRESET|ECONNREFUSED/i);
    assert.ok(attemptTimes.length >= 3 && attemptTimes.length <= 5, `Expected backed-off retries (3..5), got ${attemptTimes.length}`);
    assert.ok(attemptTimes.at(-1)! - attemptTimes.at(-2)! > attemptTimes[1] - attemptTimes[0], 'Retry interval must grow under backoff');
    assert.equal(loggedErrors.filter(line => line.includes('availability reporting failed')).length, 1, 'Identical availability reporting errors must be deduplicated');
  } finally {
    console.error = originalConsoleError;
    controller.abort();
    await run;
    await new Promise<void>(resolve => failingServer.close(() => resolve()));
    await local.close();
  }
});

test('local Body Control restart reconnects within bounded local ceiling after prolonged downtime', { timeout: 10000 }, async () => {
  const probe = new WebSocketServer({ port: 0 });
  await new Promise<void>(resolve => probe.once('listening', resolve));
  const port = (probe.address() as { port: number }).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));

  const controller = new AbortController();
  let snapshot: BodyConnection[] = [];
  let observed: (() => void) | undefined;
  const run = runBodyConnection({
    endpoints: [{ url: `ws://127.0.0.1:${port}/environment` }],
    token: 'fixture',
    reconnectBaseMs: 25,
    reconnectLocalMaxMs: 60,
    reconnectMaxMs: 5000,
    async connect(_url, connSignal, ready) {
      ready();
      await new Promise<void>(resolve => {
        if (connSignal.aborted) resolve();
        else connSignal.addEventListener('abort', () => resolve(), { once: true });
      });
    },
    async changed(value) { snapshot = value; observed?.(); },
  }, controller.signal);

  let restarted: WebSocketServer | undefined;
  try {
    // Accumulate >= 5 failed localhost attempts (which would sleep 400..5000 ms without local cap)
    await new Promise(resolve => setTimeout(resolve, 260));
    const startedAt = Date.now();
    restarted = new WebSocketServer({ port });
    restarted.on('connection', socket => {
      socket.on('message', () => {
        socket.send(JSON.stringify({
          type: 'bridge.availability',
          version: 1,
          sessionId: 'restarted-session',
          gatewayInstance: `${port}:2`,
          robotId: 'robot-a',
          connected: true,
        }));
      });
    });
    if (!snapshot[0]?.ready) {
      await new Promise<void>(resolve => {
        observed = () => {
          if (snapshot[0]?.ready) {
            observed = undefined;
            resolve();
          }
        };
      });
    }
    assert.ok(Date.now() - startedAt < 250, 'Local Body Control must reconnect promptly after gateway restart');
    assert.equal(snapshot[0]?.connected, true);
  } finally {
    controller.abort();
    await run;
    if (restarted) await new Promise<void>(resolve => restarted!.close(() => resolve()));
  }
});

test('heartbeat terminates half-open unresponsive watch socket (e.g. after host sleep/wake) and reconnects cleanly', { timeout: 10000 }, async () => {
  const server = new WebSocketServer({ port: 0 });
  await new Promise<void>(resolve => server.once('listening', resolve));
  const port = (server.address() as { port: number }).port;
  let connectionCount = 0;
  server.on('connection', socket => {
    connectionCount += 1;
    const current = connectionCount;
    if (current === 1) {
      // Simulate a half-open dead socket after initial availability: suppress automatic pong responses.
      (socket as unknown as { pong: () => void }).pong = () => {};
    }
    socket.on('message', () => {
      socket.send(JSON.stringify({
        type: 'bridge.availability',
        version: 1,
        sessionId: 'sleep-wake-session',
        gatewayInstance: `${port}:${current}`,
        robotId: 'robot-a',
        connected: true,
      }));
    });
  });

  const controller = new AbortController();
  const admissions: string[] = [];
  let secondReadyResolve: (() => void) | undefined;
  const secondReady = new Promise<void>(resolve => { secondReadyResolve = resolve; });
  const run = runBodyConnection({
    endpoints: [{ url: `ws://127.0.0.1:${port}/environment` }],
    token: 'fixture',
    reconnectBaseMs: 25,
    reconnectMaxMs: 100,
    heartbeat: { intervalMs: 60, timeoutMs: 40 },
    async connect(url, connSignal, ready) {
      admissions.push(`${url}#${connectionCount}`);
      ready();
      if (connectionCount >= 2) secondReadyResolve?.();
      await new Promise<void>(resolve => {
        if (connSignal.aborted) resolve();
        else connSignal.addEventListener('abort', () => resolve(), { once: true });
      });
    },
    async changed() {},
  }, controller.signal);

  try {
    await secondReady;
    assert.ok(connectionCount >= 2, 'Unresponsive half-open watch socket must be terminated and reconnected');
    assert.equal(admissions.length, 2);
  } finally {
    controller.abort();
    await run;
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
