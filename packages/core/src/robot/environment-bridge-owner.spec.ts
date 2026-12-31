import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const sourceRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-bridge-switch-'));
process.env.METAHUMAN_ROOT = fixture;
fs.mkdirSync(path.join(fixture, 'etc'), { recursive: true });
fs.symlinkSync(path.join(sourceRoot, 'node_modules'), path.join(fixture, 'node_modules'), 'dir');
const ids = ['environment-bridge'];
const initialServicesJson = JSON.stringify({
  services: Object.fromEntries(ids.map(id => [id, {
    id,
    enabled: true,
    type: 'manual',
    startOnSystemBoot: true,
    agentPath: 'environment-bridge/index.ts',
    adapterUrl: 'ws://127.0.0.1:8790/environment',
    mdnsDiscovery: true,
    mdnsService: '_ainekio._tcp',
    graph: 'environment',
  }])),
}, null, 2);
fs.writeFileSync(path.join(fixture, 'etc/agents.json'), JSON.stringify({ agents: {} }));
fs.writeFileSync(path.join(fixture, 'etc/services.json'), initialServicesJson);
for (const id of ids) {
  const directory = path.join(fixture, 'brain/agents/environment-bridge');
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(directory, 'index.ts'), `
import { acquireLock } from ${JSON.stringify(path.join(sourceRoot, 'packages/core/src/system/locks.ts'))};
const lock = acquireLock('agent-environment-bridge', { exitOnSignal: false });
const timer = setInterval(() => {}, 1000);
process.once('SIGTERM', () => { clearInterval(timer); lock.release(); });
`);
}
const { startAgentProcess } = await import('../agents/agent-process-runner.js');
const { getRunningAgents, stopAgent } = await import('../agents/agent-monitor-registry.js');
const { setAuditEnabled } = await import('../system/audit.js');
const { eventBus } = await import('../infrastructure/event-bus/client.js');
setAuditEnabled(false);

test('connection settings persist in gitignored etc/environment-bridge.json without mutating etc/services.json', async () => {
  const { setAgentVariable } = await import('../agents/agent-monitor.js');
  setAgentVariable(ids[0], 'adapterUrl', 'ws://127.0.0.1:8790/environment');
  setAgentVariable(ids[0], 'mdnsDiscovery', false);
  setAgentVariable(
    ids[0],
    'additionalEndpoints',
    'ws://10.77.42.3:8790/environment\nws://192.168.0.44:8790/environment\nwss://remote.example/environment',
  );

  assert.equal(
    fs.readFileSync(path.join(fixture, 'etc/services.json'), 'utf8'),
    initialServicesJson,
    'UI / monitor connection saves must never mutate git-tracked etc/services.json',
  );

  const localOverrides = JSON.parse(fs.readFileSync(path.join(fixture, 'etc/environment-bridge.json'), 'utf8'));
  assert.equal(localOverrides.adapterUrl, 'ws://127.0.0.1:8790/environment');
  assert.equal(localOverrides.mdnsDiscovery, false);
  assert.deepEqual(localOverrides.additionalEndpoints, [
    'ws://10.77.42.3:8790/environment',
    'ws://192.168.0.44:8790/environment',
    'wss://remote.example/environment',
  ]);

  assert.throws(
    () => setAgentVariable(ids[0], 'additionalEndpoints', 'ws://public-host.example:8790/environment'),
    /must use wss:\/\/ for non-loopback public hosts/,
  );
  assert.equal(getRunningAgents().length, 0, 'saving alone must not start a connection');
});

test('one catalogued connection owner starts once and preserves tracked service config', async () => {
  const result = await startAgentProcess(ids[0], { source: 'connection-fixture', useBootstrap: false,
    waitForMs: 3000, checkLock: true });
  assert.equal(result.success, true, result.error);
  const again = await startAgentProcess(ids[0], { source: 'connection-fixture', checkLock: true });
  assert.equal(again.alreadyRunning, true);
  assert.equal(getRunningAgents().filter(agent => ids.includes(agent.name)).length, 1);
  assert.equal(fs.readFileSync(path.join(fixture, 'etc/services.json'), 'utf8'), initialServicesJson);
});

test.after(async () => {
  for (const agent of getRunningAgents()) {
    const stopped = await stopAgent(agent.name);
    assert.equal(stopped.success, true, stopped.message);
  }
  eventBus.disconnect();
  fs.rmSync(fixture, { recursive: true, force: true });
});
