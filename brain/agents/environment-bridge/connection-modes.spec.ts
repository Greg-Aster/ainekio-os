import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { WebSocketServer } from 'ws';
import type { BodyConnection } from './connections.js';

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-connection-modes-'));
process.env.METAHUMAN_ROOT = fixture;
fs.mkdirSync(path.join(fixture, 'etc'), { recursive: true });
const initialServicesJson = JSON.stringify({
  services: {
    'environment-bridge': {
      adapterUrl: 'ws://127.0.0.1:8790/environment',
      mdnsDiscovery: true,
      mdnsService: '_ainekio._tcp',
      graph: 'environment',
    },
  },
}, null, 2);
fs.writeFileSync(path.join(fixture, 'etc/services.json'), initialServicesJson);
process.env.MH_ENVIRONMENT_ADAPTER_URL = 'ws://old-shared.invalid/environment';
process.env.MH_ENVIRONMENT_ADAPTER_TOKEN = 'fixture-adapter-256bit-token';
process.env.MH_ENVIRONMENT_BRIDGE_TOKEN = 'fixture-core-token';

const { readConfig } = await import('./core.js');
const { validateBridgeUrl } = await import('./core-transport.js');
const { runBodyConnection } = await import('./connections.js');
const { parseAvahiBrowseOutput, discoverMdnsBridgeEndpoints } = await import('./mdns-discovery.js');
const { writeBridgeHostOverrides } = await import('@metahuman/core/environment-interface');

test('validateBridgeUrl allows ws:// on loopback, RFC1918, CGNAT, and .local mDNS, and requires wss:// for public hosts', () => {
  const allowedCleartext = [
    'ws://127.0.0.1:8790/environment',
    'ws://localhost:8790/environment',
    'ws://[::1]:8790/environment',
    'ws://10.77.42.2:8790/environment',
    'ws://10.0.0.1:8790/environment',
    'ws://172.16.0.5:8790/environment',
    'ws://172.31.255.254:8790/environment',
    'ws://192.168.0.31:8790/environment',
    'ws://100.64.0.10:8790/environment',
    'ws://100.127.255.254:8790/environment',
    'ws://[fd12:3456:789a::1]:8790/environment',
    'ws://radxa-q6a.local:8790/environment',
    'ws://dndiy.local.:8790/environment',
  ];
  for (const url of allowedCleartext) {
    assert.doesNotThrow(() => validateBridgeUrl(url, ['ws:', 'wss:'], 'Adapter URL'), `Expected ${url} to be allowed`);
  }

  const forbiddenCleartext = [
    'ws://8.8.8.8:8790/environment',
    'ws://1.1.1.1:8790/environment',
    'ws://172.15.255.254:8790/environment',
    'ws://172.32.0.1:8790/environment',
    'ws://100.63.255.255:8790/environment',
    'ws://100.128.0.1:8790/environment',
    'ws://[2001:4860:4860::8888]:8790/environment',
    'ws://body.ainek.io/environment',
    'ws://vpn.ainek.io:8790/environment',
    'ws://remote.example:8790/environment',
  ];
  for (const url of forbiddenCleartext) {
    assert.throws(
      () => validateBridgeUrl(url, ['ws:', 'wss:'], 'Adapter URL'),
      /must use wss:\/\/ for non-loopback public hosts/,
      `Expected ${url} to require wss://`,
    );
  }

  assert.equal(
    validateBridgeUrl('wss://body.ainek.io/environment', ['ws:', 'wss:'], 'Adapter URL').toString(),
    'wss://body.ainek.io/environment',
  );
});

test('readConfig overlays gitignored etc/environment-bridge.json without touching etc/services.json or obsolete env', () => {
  const base = readConfig();
  assert.equal(base.adapterUrl, 'ws://127.0.0.1:8790/environment');
  assert.equal(base.mdnsDiscovery, true);
  assert.equal(base.mdnsService, '_ainekio._tcp');
  assert.deepEqual(base.additionalEndpoints, []);

  writeBridgeHostOverrides({
    mdnsDiscovery: false,
    additionalEndpoints: ['ws://10.77.42.3:8790/environment', 'wss://remote.example/environment'],
  }, fixture);

  const overlaid = readConfig();
  assert.equal(overlaid.adapterUrl, 'ws://127.0.0.1:8790/environment');
  assert.equal(overlaid.mdnsDiscovery, false);
  assert.deepEqual(overlaid.additionalEndpoints, [
    'ws://10.77.42.3:8790/environment',
    'wss://remote.example/environment',
  ]);
  assert.equal(fs.readFileSync(path.join(fixture, 'etc/services.json'), 'utf8'), initialServicesJson);
});

test('parseAvahiBrowseOutput resolves LAN Body Control endpoints while excluding own host IP on same loopback port', async () => {
  const sample = [
    '+;eno2;IPv4;Ainekio\\032Gateway\\032DNDIY;_ainekio._tcp;local',
    '=;eno2;IPv4;Ainekio\\032Gateway\\032DNDIY;_ainekio._tcp;local;DNDIY.local;192.168.0.31;8790;"tls=0" "transport=lan" "path=/robot" "protocol=1"',
    '=;wlo1;IPv4;Ainekio\\032Gateway\\032Q6A;_ainekio._tcp;local;q6a.local;192.168.0.88;8790;"tls=0" "transport=lan" "path=/robot" "protocol=1"',
    '=;wlo1;IPv6;Ainekio\\032Gateway\\032Q6A;_ainekio._tcp;local;q6a.local;fe80::1%wlo1;8790;"tls=0"',
  ].join('\n');

  const urls = parseAvahiBrowseOutput(sample, {
    primaryAdapterUrl: 'ws://127.0.0.1:8790/environment',
    ownAddresses: new Set(['127.0.0.1', '192.168.0.31']),
  });
  assert.deepEqual(urls, ['ws://192.168.0.88:8790/environment']);

  const discovered = await discoverMdnsBridgeEndpoints({
    serviceType: '_ainekio._tcp',
    primaryAdapterUrl: 'ws://127.0.0.1:8790/environment',
    ownAddresses: new Set(['127.0.0.1', '192.168.0.31']),
    execAvahi: async () => sample,
  });
  assert.deepEqual(discovered, ['ws://192.168.0.88:8790/environment']);
});

test('runBodyConnection sends Bearer auth header, prioritizes local -> mDNS -> configured endpoints, and deduplicates gatewayInstance', { timeout: 10000 }, async () => {
  const receivedAuthHeaders: string[] = [];
  const localServer = new WebSocketServer({ port: 0 });
  const mdnsServer = new WebSocketServer({ port: 0 });
  const remoteServer = new WebSocketServer({ port: 0 });
  await Promise.all([
    new Promise<void>(resolve => localServer.once('listening', resolve)),
    new Promise<void>(resolve => mdnsServer.once('listening', resolve)),
    new Promise<void>(resolve => remoteServer.once('listening', resolve)),
  ]);
  const localPort = (localServer.address() as { port: number }).port;
  const mdnsPort = (mdnsServer.address() as { port: number }).port;
  const remotePort = (remoteServer.address() as { port: number }).port;

  let localRobot: string | undefined = 'ainekio-p4-e6ebe5';
  let mdnsRobot: string | undefined = undefined;
  let remoteMode: 'fail' | 'ok' = 'fail';
  const localSockets = new Set<any>();
  const mdnsSockets = new Set<any>();

  localServer.on('connection', (socket, req) => {
    receivedAuthHeaders.push(String(req.headers.authorization ?? ''));
    localSockets.add(socket);
    socket.on('close', () => localSockets.delete(socket));
    socket.on('message', () => socket.send(JSON.stringify({
      type: 'bridge.availability', version: 1, sessionId: 'local-session',
      gatewayInstance: 'gateway-local-1', robotId: localRobot, connected: Boolean(localRobot),
    })));
  });

  mdnsServer.on('connection', (socket, req) => {
    receivedAuthHeaders.push(String(req.headers.authorization ?? ''));
    mdnsSockets.add(socket);
    socket.on('close', () => mdnsSockets.delete(socket));
    socket.on('message', () => socket.send(JSON.stringify({
      type: 'bridge.availability', version: 1, sessionId: 'mdns-session',
      gatewayInstance: 'gateway-mdns-1', robotId: mdnsRobot, connected: Boolean(mdnsRobot),
    })));
  });

  const remoteAttempts: number[] = [];
  remoteServer.on('connection', (socket, req) => {
    receivedAuthHeaders.push(String(req.headers.authorization ?? ''));
    remoteAttempts.push(Date.now());
    if (remoteMode === 'fail') { socket.terminate(); return; }
    socket.on('message', () => socket.send(JSON.stringify({
      type: 'bridge.availability', version: 1, sessionId: 'remote-session',
      gatewayInstance: 'gateway-remote-1', robotId: 'ainekio-p4-e6ebe5', connected: true,
    })));
  });

  let advertiseMdns = true;
  const controller = new AbortController();
  let snapshot: BodyConnection[] = [];
  let changed: (() => void) | undefined;
  const until = (predicate: (value: BodyConnection[]) => boolean) => {
    if (predicate(snapshot)) return Promise.resolve();
    return new Promise<void>(resolve => {
      changed = () => { if (predicate(snapshot)) { changed = undefined; resolve(); } };
    });
  };
  const admitted: string[] = [];
  const localUrl = `ws://127.0.0.1:${localPort}/environment`;
  const mdnsUrl = `ws://127.0.0.1:${mdnsPort}/environment`;
  const remoteUrl = `ws://127.0.0.1:${remotePort}/environment`;

  const run = runBodyConnection({
    endpoints: [
      { url: localUrl, tier: 0 },
      { url: remoteUrl, tier: 2 },
    ],
    token: 'bearer-secret-token',
    discoverEndpoints: async () => (advertiseMdns ? [mdnsUrl] : []),
    discoveryIntervalMs: 500,
    reconnectBaseMs: 40,
    reconnectMaxMs: 320,
    async connect(url, connSignal, ready) {
      admitted.push(url);
      ready();
      await new Promise<void>(resolve => {
        if (connSignal.aborted) resolve();
        else connSignal.addEventListener('abort', () => resolve(), { once: true });
      });
    },
    async changed(connections) { snapshot = connections; changed?.(); },
  }, controller.signal);

  try {
    await until(states =>
      states.length === 3
      && states[0]?.endpoint === localUrl && states[0]?.ready
      && states[1]?.endpoint === mdnsUrl && states[1]?.discovered === true && states[1]?.adapterConnected
      && states[2]?.endpoint === remoteUrl && Boolean(states[2]?.error),
    );
    assert.ok(receivedAuthHeaders.every(h => h === 'Bearer bearer-secret-token'), 'Every watch socket must carry Bearer auth header');
    assert.deepEqual(admitted, [localUrl]);

    // Move robot from local to mDNS LAN gateway: bridge switches to Tier-1 mDNS host automatically.
    localRobot = undefined;
    mdnsRobot = 'ainekio-p4-e6ebe5';
    for (const s of localSockets) {
      s.send(JSON.stringify({ type: 'bridge.availability', version: 1, sessionId: 'local-session', gatewayInstance: 'gateway-local-1', connected: false }));
    }
    for (const s of mdnsSockets) {
      s.send(JSON.stringify({ type: 'bridge.availability', version: 1, sessionId: 'mdns-session', gatewayInstance: 'gateway-mdns-1', robotId: mdnsRobot, connected: true }));
    }
    await until(states => states[1]?.ready && states[1]?.connected && !states[0]?.active);
    assert.equal(admitted.at(-1), mdnsUrl);

    // Move robot to Tier-2 configured WireGuard/remote host: bridge wakes and fails over immediately.
    remoteMode = 'ok';
    mdnsRobot = undefined;
    for (const s of mdnsSockets) {
      s.send(JSON.stringify({ type: 'bridge.availability', version: 1, sessionId: 'mdns-session', gatewayInstance: 'gateway-mdns-1', connected: false }));
    }
    await until(states => states[2]?.ready && states[2]?.connected && !states[1]?.active);
    assert.equal(admitted.at(-1), remoteUrl);
  } finally {
    controller.abort();
    await run;
    await Promise.all([
      new Promise<void>(resolve => localServer.close(() => resolve())),
      new Promise<void>(resolve => mdnsServer.close(() => resolve())),
      new Promise<void>(resolve => remoteServer.close(() => resolve())),
    ]);
  }
});

test.after(() => { fs.rmSync(fixture, { recursive: true, force: true }); });
