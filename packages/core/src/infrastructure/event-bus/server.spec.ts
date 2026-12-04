import assert from 'node:assert/strict';
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  mkdirSync,
  copyFileSync,
  symlinkSync,
  existsSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import WebSocket from 'ws';

const root = mkdtempSync(path.join(tmpdir(), 'metahuman-event-owner-'));
process.env.METAHUMAN_ROOT = root;
const repo = new URL('../../../../../', import.meta.url).pathname;
const { EventBusServer, getEventBusStatus, startEventBusProcess, stopEventBusProcess } = await import('./server.js');
const { EventBusClient } = await import('./client.js');
const { handlePostEventBusStatus } = await import('../../api/handlers/event-bus-status.js');
const tokenFile = path.join(root, 'logs/run/event-bus.token');
after(() => rmSync(root, { recursive: true, force: true }));

async function reservePort(): Promise<number> {
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = (reservation.address() as import('node:net').AddressInfo).port;
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  return port;
}

function readToken(filePath = tokenFile): string {
  return readFileSync(filePath, 'utf8').trim();
}

test('owns one server lifecycle, writes 0600 boot token and 0700/0600 logs, and removes token on stop', async t => {
  const logsDir = mkdtempSync(path.join(tmpdir(), 'metahuman-event-bus-'));
  t.after(() => rmSync(logsDir, { recursive: true, force: true }));

  const server = new EventBusServer({ port: 0, logsDir });
  await server.start();

  assert.equal(existsSync(tokenFile), true);
  assert.equal(statSync(path.dirname(tokenFile)).mode & 0o777, 0o700);
  assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
  assert.match(readToken(), /^[a-f0-9]{64}$/);

  await assert.rejects(server.start(), /already started/);
  assert.equal(server.getStats().eventCount, 1);

  await server.stop();
  await server.stop();

  assert.equal(existsSync(tokenFile), false, 'boot token must be removed on stop');
  const logFile = path.join(logsDir, `${new Date().toISOString().slice(0, 10)}.ndjson`);
  assert.equal(statSync(logsDir).mode & 0o777, 0o700);
  assert.equal(statSync(logFile).mode & 0o777, 0o600);
  const events = readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(events.map(event => event.event), ['core.started', 'core.shutdown']);
});

test('enforces per-boot token auth and rejects browser origins on WebSocket upgrade', async t => {
  const logsDir = mkdtempSync(path.join(tmpdir(), 'metahuman-event-auth-'));
  t.after(() => rmSync(logsDir, { recursive: true, force: true }));
  const port = await reservePort();
  const server = new EventBusServer({ port, logsDir });
  await server.start();
  try {
    const token = readToken();

    const expectRejected = async (headers?: Record<string, string>) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}`, headers ? { headers } : undefined);
      const [statusCode] = await new Promise<[number]>((resolve, reject) => {
        ws.once('unexpected-response', (_req, res) => resolve([res.statusCode ?? 0]));
        ws.once('open', () => { ws.terminate(); reject(new Error('Expected upgrade rejection')); });
        ws.once('error', () => {});
      });
      assert.equal(statusCode, 401);
    };

    await expectRejected();
    await expectRejected({ 'x-event-bus-token': '0'.repeat(64) });
    await expectRejected({ 'x-event-bus-token': token, origin: 'http://evil.example' });

    const valid = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-event-bus-token': token } });
    await once(valid, 'open');
    valid.terminate();
  } finally {
    await server.stop();
  }
});

test('separates publishers from explicit subscribers and never persists audit or private conversation events to disk', async t => {
  const logsDir = mkdtempSync(path.join(tmpdir(), 'ainekio-audit-delivery-'));
  t.after(() => rmSync(logsDir, { recursive: true, force: true }));
  const port = await reservePort();
  const server = new EventBusServer({ port, logsDir });
  await server.start();
  const token = readToken();
  const publisher = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-event-bus-token': token } });
  const subscriber = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-event-bus-token': token } });
  let publisherReceived = 0;
  publisher.on('message', () => { publisherReceived++; });
  try {
    await Promise.all([once(publisher, 'open'), once(subscriber, 'open')]);
    assert.equal(server.getStats().subscribers, 0, 'unsubscribed clients must not be counted as subscribers');

    subscriber.send(JSON.stringify({ type: 'subscribe' }));
    // Give server a tick to register subscription
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(server.getStats().subscribers, 1);

    for (const event of [
      { source: 'audit', event: 'audit.security', data: { event: 'fixture-login' } },
      { source: 'graph', event: 'conversation.feed', data: { username: 'alice', message: { content: 'private secret chat' } } },
      { source: 'graph', event: 'conversation.activity', data: { username: 'alice', activity: { detail: 'private activity' } } },
      { source: 'core', event: 'fixture-non-audit', data: {} },
    ]) {
      const received = once(subscriber, 'message');
      publisher.send(JSON.stringify(event));
      assert.deepEqual(JSON.parse(String((await received)[0])), event);
    }
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(publisherReceived, 0, 'publisher-only sockets must not receive broadcasts');
  } finally {
    publisher.terminate();
    subscriber.terminate();
    await server.stop();
  }
  const filename = path.join(logsDir, `${new Date().toISOString().slice(0, 10)}.ndjson`);
  const storedText = readFileSync(filename, 'utf8');
  const stored = storedText.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(stored.some(event => event.source === 'audit'), false);
  assert.equal(stored.some(event => event.event === 'conversation.feed'), false);
  assert.equal(stored.some(event => event.event === 'conversation.activity'), false);
  assert.equal(storedText.includes('private secret chat'), false);
  assert.equal(stored.some(event => event.event === 'fixture-non-audit'), true);
});

test('client handles token auth, listener isolation, backoff guard, flushQueue preservation, and reconnect after disconnect', async t => {
  const logsDir = mkdtempSync(path.join(tmpdir(), 'metahuman-event-client-'));
  t.after(() => rmSync(logsDir, { recursive: true, force: true }));
  const port = await reservePort();
  const server = new EventBusServer({ port, logsDir });
  await server.start();

  const client = new EventBusClient({ url: `ws://127.0.0.1:${port}`, reconnectBaseDelay: 200, reconnectMaxDelay: 1000 });
  const received: string[] = [];
  let failingCalls = 0;
  try {
    client.subscribe(() => {
      failingCalls++;
      throw new Error('listener boom');
    });
    client.subscribe((event) => {
      received.push(event.event);
    });
    // Wait until connected
    for (let i = 0; i < 50 && !client.isConnected(); i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(client.isConnected(), true);
    client.emit('core', 'fixture.client.delivery', { ok: true });
    for (let i = 0; i < 50 && !received.includes('fixture.client.delivery'); i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.ok(received.includes('fixture.client.delivery'), 'sibling listener must still receive events after another throws');
    assert.ok(failingCalls >= 1);

    // Explicit connect() after disconnect() works
    client.disconnect();
    assert.equal(client.isConnected(), false);
    client.connect();
    for (let i = 0; i < 50 && !client.isConnected(); i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.equal(client.isConnected(), true, 'explicit connect() after disconnect() must reconnect');

    // flushQueue() must re-queue all unsent events slice(i) on send error
    const fakeClient = new EventBusClient({ url: `ws://127.0.0.1:${port}` });
    fakeClient.disconnect(); // prevent auto-connect
    (fakeClient as any).queueEvent({ timestamp: '', source: 'core', event: 'ev-1' });
    (fakeClient as any).queueEvent({ timestamp: '', source: 'core', event: 'ev-2' });
    (fakeClient as any).queueEvent({ timestamp: '', source: 'core', event: 'ev-3' });
    let sendCount = 0;
    (fakeClient as any).ws = {
      readyState: WebSocket.OPEN,
      send() {
        sendCount++;
        if (sendCount === 2) throw new Error('simulated socket failure');
      },
    };
    (fakeClient as any).flushQueue();
    assert.equal(fakeClient.getQueueSize(), 2, 'events ev-2 and ev-3 must be preserved in queue on mid-flush send error');
    assert.deepEqual((fakeClient as any).eventQueue.map((e: any) => e.event), ['ev-2', 'ev-3']);

    // connect() must not bypass pending reconnectTimer during backoff
    const offlinePort = await reservePort();
    const backoffClient = new EventBusClient({ url: `ws://127.0.0.1:${offlinePort}`, reconnectBaseDelay: 5_000, reconnectMaxDelay: 10_000 });
    try {
      const dummyTimer = setTimeout(() => {}, 5_000);
      dummyTimer.unref?.();
      (backoffClient as any).reconnectTimer = dummyTimer;
      backoffClient.emit('core', 'fixture.queued.offline', {});
      assert.equal((backoffClient as any).ws, null, 'emit() must not open a socket while reconnectTimer backoff is pending');
      assert.equal(backoffClient.getQueueSize(), 1);
    } finally {
      backoffClient.disconnect();
    }
  } finally {
    client.disconnect();
    await server.stop();
  }
});

test('corrupt or empty PID files are handled gracefully without throwing', async () => {
  const pidFile = path.join(root, 'logs/run/event-bus.pid');
  mkdirSync(path.dirname(pidFile), { recursive: true, mode: 0o700 });
  const unusedPort = await reservePort();
  for (const contents of ['', 'not-a-pid\n', '{broken json\n', '{"pid": -1}\n']) {
    writeFileSync(pidFile, contents);
    const status = await getEventBusStatus(unusedPort);
    assert.equal(status.running, false);
    assert.equal(status.pid, null);
    assert.equal(existsSync(pidFile), false, 'corrupt PID file should be removed cleanly');
  }
});

test('process ownership survives caller changes and preserves event delivery through restart', async () => {
  const core = path.join(root, 'packages/core/src');
  const folder = path.join(core, 'infrastructure/event-bus');
  mkdirSync(folder, { recursive: true });
  copyFileSync(new URL('./server.ts', import.meta.url), path.join(folder, 'server.ts'));
  for (const file of ['path-builder.ts', 'locks.ts']) symlinkSync(path.join(repo, 'packages/core/src', file), path.join(core, file));
  symlinkSync(new URL('./schema.ts', import.meta.url).pathname, path.join(folder, 'schema.ts'));
  symlinkSync(path.join(repo, 'node_modules'), path.join(root, 'node_modules'), 'dir');
  const port = await reservePort();
  const pidFile = path.join(root, 'logs/run/event-bus.pid');
  let previousToken = '';
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      const status = await startEventBusProcess(port);
      assert.equal(status.healthy, true);
      const pidRecord = JSON.parse(readFileSync(pidFile, 'utf8'));
      assert.equal(typeof pidRecord.pid, 'number');
      assert.equal((await startEventBusProcess(port)).pid, pidRecord.pid);
      const token = readToken();
      if (previousToken) assert.notEqual(token, previousToken, 'token must rotate per boot');
      previousToken = token;
      const listener = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { 'x-event-bus-token': token } });
      await once(listener, 'open');
      listener.send(JSON.stringify({ type: 'subscribe' }));
      await new Promise(resolve => setTimeout(resolve, 20));
      const received = once(listener, 'message');
      const event = { timestamp: new Date().toISOString(), source: 'core', event: 'fixture.delivery', data: { attempt } };
      listener.send(JSON.stringify(event));
      assert.deepEqual(JSON.parse(String((await received)[0])), event);
      const closed = once(listener, 'close');
      if (attempt === 0) {
        const stopped = await handlePostEventBusStatus({
          body: { action: 'stop' },
          user: { userId: 'fixture', username: 'fixture', role: 'owner', isAuthenticated: true },
        } as any);
        assert.equal(stopped.status, 200, JSON.stringify(stopped));
      } else {
        await promisify(execFile)(path.join(repo, 'bin/stop-event-bus'), [], { env: { ...process.env, METAHUMAN_ROOT: root } });
      }
      await closed;
      assert.equal(existsSync(pidFile), false);
      assert.equal(existsSync(tokenFile), false);
      await assert.rejects(fetch(`http://127.0.0.1:${port}/health`));
      await stopEventBusProcess(port);
    }
  } finally { await stopEventBusProcess(port); }
});
