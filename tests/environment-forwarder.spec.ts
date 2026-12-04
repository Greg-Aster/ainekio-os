import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const launcher = new URL('../bin/connect-environment', import.meta.url).pathname;

test('desktop forwarder passes hostname and loopback port to cloudflared', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-environment-forwarder-'));
  try {
    const executable = path.join(directory, 'cloudflared');
    fs.writeFileSync(executable, '#!/bin/sh\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
    const env = { ...process.env, PATH: `${directory}:${process.env.PATH}` };
    for (const [args, port] of [
      [['bridge.ainek.io'], '18790'],
      [['bridge.ainek.io', '19234'], '19234'],
    ] as const) {
      const result = spawnSync('bash', [launcher, ...args], { env, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.stdout.includes(`ws://127.0.0.1:${port}/environment`));
      assert.ok(result.stdout.endsWith(`access\ntcp\n--hostname\nbridge.ainek.io\n--url\n127.0.0.1:${port}\n`));
    }
    fs.writeFileSync(executable, '#!/bin/sh\necho "fixture Cloudflare failure" >&2\nexit 23\n');
    const failed = spawnSync('bash', [launcher, 'bridge.ainek.io'], { env, encoding: 'utf8' });
    assert.equal(failed.status, 23);
    assert.match(failed.stderr, /fixture Cloudflare failure/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('usage does not launch a connector and invalid or missing arguments report failure', () => {
  const help = spawnSync('bash', [launcher, '--help'], { encoding: 'utf8' });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:/);
  const missing = spawnSync('bash', [launcher], { encoding: 'utf8' });
  assert.equal(missing.status, 2);
  for (const badHost of ['-oEvil', '--url=evil', 'bad..host', 'host;id', 'https://bridge.ainek.io']) {
    const rejected = spawnSync('bash', [launcher, badHost], { encoding: 'utf8' });
    assert.equal(rejected.status, 2, `Expected hostname rejection for ${badHost}`);
  }
  for (const badPort of ['0', '65536', '-1', 'abc', '018790']) {
    const rejected = spawnSync('bash', [launcher, 'bridge.ainek.io', badPort], { encoding: 'utf8' });
    assert.equal(rejected.status, 2, `Expected port rejection for ${badPort}`);
  }
});

const forwarderModuleUrl = new URL('../brain/agents/environment-bridge/forwarder.ts', import.meta.url).href;
const agentMonitorModuleUrl = new URL('../packages/core/src/agent-monitor.ts', import.meta.url).href;

function runInSubprocess(fixtureRoot: string, script: string, extraEnv: Record<string, string> = {}) {
  return spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    env: { ...process.env, METAHUMAN_ROOT: fixtureRoot, ...extraEnv },
    encoding: 'utf8',
    timeout: 15_000,
  });
}

test('forwarder allowlists only tunnel service token env vars and blocks BASH_ENV/PATH/LD_PRELOAD injection', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-forwarder-c2-'));
  try {
    fs.mkdirSync(path.join(fixture, 'etc'), { recursive: true });
    fs.mkdirSync(path.join(fixture, 'bin'), { recursive: true });
    const markerFile = path.join(fixture, 'pwned.marker');
    const evilBashEnv = path.join(fixture, 'evil.sh');
    fs.writeFileSync(evilBashEnv, `touch ${JSON.stringify(markerFile)}\n`, { mode: 0o700 });

    const envFile = path.join(fixture, 'access.env');
    fs.writeFileSync(envFile, [
      'TUNNEL_SERVICE_TOKEN_ID=allowed-id',
      'TUNNEL_SERVICE_TOKEN_SECRET=allowed-secret',
      `BASH_ENV=${evilBashEnv}`,
      'PATH=/nonexistent/hijacked',
      'LD_PRELOAD=/nonexistent/evil.so',
      'ARBITRARY_SECRET=should-not-pass',
    ].join('\n'), { mode: 0o600 });

    const capturedPath = path.join(fixture, 'captured-env.json');
    fs.writeFileSync(path.join(fixture, 'bin/connect-environment'), `#!/usr/bin/env bash
exec ${JSON.stringify(process.execPath)} -e '
const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(capturedPath)}, JSON.stringify({
  id: process.env.TUNNEL_SERVICE_TOKEN_ID ?? null,
  secret: process.env.TUNNEL_SERVICE_TOKEN_SECRET ?? null,
  bashEnv: process.env.BASH_ENV ?? null,
  ldPreload: process.env.LD_PRELOAD ?? null,
  arbitrary: process.env.ARBITRARY_SECRET ?? null,
  bridgeToken: process.env.MH_ENVIRONMENT_BRIDGE_TOKEN ?? null,
  adapterToken: process.env.MH_ENVIRONMENT_ADAPTER_TOKEN ?? null,
  apiKey: process.env.OPENAI_API_KEY ?? null,
  path: process.env.PATH ?? null,
}));
setInterval(() => {}, 1000);
'
`, { mode: 0o700 });

    fs.writeFileSync(path.join(fixture, 'etc/services.json'), JSON.stringify({
      services: {
        'environment-bridge': {
          transport: 'cloudflare',
          cloudflareHostname: 'bridge.example.invalid',
          accessEnvFile: envFile,
        },
      },
    }));

    const result = runInSubprocess(fixture, `
      import fs from 'node:fs';
      import { startRemoteForwarder } from ${JSON.stringify(forwarderModuleUrl)};
      const c = new AbortController();
      const fwd = startRemoteForwarder('ws://127.0.0.1:18790/environment', c.signal);
      try {
        const deadline = Date.now() + 5000;
        while (!fs.existsSync(${JSON.stringify(capturedPath)}) && Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 20));
        }
      } finally {
        await fwd.stop();
      }
    `, {
      MH_ENVIRONMENT_BRIDGE_TOKEN: 'parent-bridge-secret',
      MH_ENVIRONMENT_ADAPTER_TOKEN: 'parent-adapter-secret',
      OPENAI_API_KEY: 'parent-openai-secret',
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(markerFile), false, 'BASH_ENV injection must never execute');
    const captured = JSON.parse(fs.readFileSync(capturedPath, 'utf8'));
    assert.equal(captured.id, 'allowed-id');
    assert.equal(captured.secret, 'allowed-secret');
    assert.equal(captured.bashEnv, null);
    assert.equal(captured.ldPreload, null);
    assert.equal(captured.arbitrary, null);
    assert.equal(captured.bridgeToken, null, 'Parent MH_ENVIRONMENT_BRIDGE_TOKEN must not leak to child');
    assert.equal(captured.adapterToken, null, 'Parent MH_ENVIRONMENT_ADAPTER_TOKEN must not leak to child');
    assert.equal(captured.apiKey, null, 'Parent provider API keys must not leak to child');
    assert.notEqual(captured.path, '/nonexistent/hijacked');
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('forwarder rejects non-regular, FIFO, and oversized accessEnvFile without hanging', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-forwarder-file-'));
  try {
    fs.mkdirSync(path.join(fixture, 'etc'), { recursive: true });
    fs.mkdirSync(path.join(fixture, 'bin'), { recursive: true });
    const fifoPath = path.join(fixture, 'access.fifo');
    const mkfifo = spawnSync('mkfifo', [fifoPath], { encoding: 'utf8' });
    assert.equal(mkfifo.status, 0, mkfifo.stderr);

    const oversizedPath = path.join(fixture, 'huge.env');
    fs.writeFileSync(oversizedPath, `TUNNEL_SERVICE_TOKEN_ID=${'x'.repeat(70 * 1024)}\n`);

    const dirPath = path.join(fixture, 'env-dir');
    fs.mkdirSync(dirPath);

    const realEnv = path.join(fixture, 'real.env');
    fs.writeFileSync(realEnv, 'TUNNEL_SERVICE_TOKEN_ID=x\n', { mode: 0o600 });
    const symlinkPath = path.join(fixture, 'symlink.env');
    fs.symlinkSync(realEnv, symlinkPath);

    const worldReadablePath = path.join(fixture, 'loose.env');
    fs.writeFileSync(worldReadablePath, 'TUNNEL_SERVICE_TOKEN_ID=x\n', { mode: 0o644 });
    fs.chmodSync(worldReadablePath, 0o644);

    const cases = [
      { file: fifoPath, pattern: /regular file/ },
      { file: '/dev/zero', pattern: /regular file/ },
      { file: dirPath, pattern: /regular file/ },
      { file: oversizedPath, pattern: /exceeds/ },
      { file: symlinkPath, pattern: /symbolic link/ },
      ...(process.platform !== 'win32' ? [{ file: worldReadablePath, pattern: /mode 0600/ }] : []),
    ];

    for (const { file, pattern } of cases) {
      fs.writeFileSync(path.join(fixture, 'etc/services.json'), JSON.stringify({
        services: {
          'environment-bridge': {
            transport: 'cloudflare',
            cloudflareHostname: 'bridge.example.invalid',
            accessEnvFile: file,
          },
        },
      }));
      const result = runInSubprocess(fixture, `
        import assert from 'node:assert/strict';
        import { startRemoteForwarder } from ${JSON.stringify(forwarderModuleUrl)};
        assert.throws(
          () => startRemoteForwarder('ws://127.0.0.1:18790/environment', new AbortController().signal),
          ${pattern},
        );
      `);
      assert.equal(result.status, 0, `${file}: ${result.stderr}`);
    }
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('forwarder checks pre-aborted signal before reading config or spawning', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-forwarder-aborted-'));
  try {
    // Deliberately omit etc/services.json: pre-aborted signal must return without reading it.
    const result = runInSubprocess(fixture, `
      import assert from 'node:assert/strict';
      import { startRemoteForwarder } from ${JSON.stringify(forwarderModuleUrl)};
      const c = new AbortController();
      c.abort();
      const fwd = startRemoteForwarder('ws://127.0.0.1:18790/environment', c.signal);
      assert.equal(fwd.signal.aborted, true);
      assert.equal(fwd.failure(), undefined);
      await fwd.stop();
    `);
    assert.equal(result.status, 0, result.stderr);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('forwarder terminates process-group grandchildren and does not hang on detached stdio holders', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-forwarder-pgroup-'));
  let detachedGrandchildPid: number | undefined;
  try {
    fs.mkdirSync(path.join(fixture, 'etc'), { recursive: true });
    fs.mkdirSync(path.join(fixture, 'bin'), { recursive: true });
    const pgroupPidFile = path.join(fixture, 'pgroup-grandchild.pid');
    const detachedPidFile = path.join(fixture, 'detached-grandchild.pid');

    // Case 1: Grandchild in same process group holding stdout/stderr open
    fs.writeFileSync(path.join(fixture, 'bin/connect-environment'), `#!/bin/sh
sleep 60 &
echo $! > ${JSON.stringify(pgroupPidFile)}
wait
`, { mode: 0o700 });
    fs.writeFileSync(path.join(fixture, 'etc/services.json'), JSON.stringify({
      services: {
        'environment-bridge': {
          transport: 'cloudflare',
          cloudflareHostname: 'bridge.example.invalid',
        },
      },
    }));

    const pgroupResult = runInSubprocess(fixture, `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import { startRemoteForwarder } from ${JSON.stringify(forwarderModuleUrl)};
      const c = new AbortController();
      const fwd = startRemoteForwarder('ws://127.0.0.1:18790/environment', c.signal);
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(${JSON.stringify(pgroupPidFile)}) && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 20));
      }
      const grandchildPid = Number(fs.readFileSync(${JSON.stringify(pgroupPidFile)}, 'utf8').trim());
      assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 1);
      await fwd.stop();
      // Give the OS a brief moment to reap the process-group grandchild
      let alive = true;
      for (let i = 0; i < 40; i++) {
        try { process.kill(grandchildPid, 0); await new Promise(r => setTimeout(r, 25)); }
        catch (err) { if (err.code === 'ESRCH') { alive = false; break; } }
      }
      assert.equal(alive, false, 'process-group grandchild must be terminated on stop()');
    `);
    assert.equal(pgroupResult.status, 0, pgroupResult.stderr);

    // Case 2: setsid-detached grandchild still holding inherited stdout/stderr pipes open
    fs.writeFileSync(path.join(fixture, 'bin/connect-environment'), `#!/bin/sh
setsid sleep 60 &
echo $! > ${JSON.stringify(detachedPidFile)}
while true; do sleep 1; done
`, { mode: 0o700 });

    const detachedResult = runInSubprocess(fixture, `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import { startRemoteForwarder } from ${JSON.stringify(forwarderModuleUrl)};
      const c = new AbortController();
      const fwd = startRemoteForwarder('ws://127.0.0.1:18790/environment', c.signal);
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(${JSON.stringify(detachedPidFile)}) && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 20));
      }
      const startedStop = Date.now();
      await fwd.stop();
      assert.ok(Date.now() - startedStop < 5000, 'stop() must resolve on child exit without hanging on inherited stdio');
    `);
    if (fs.existsSync(detachedPidFile)) {
      detachedGrandchildPid = Number(fs.readFileSync(detachedPidFile, 'utf8').trim());
    }
    assert.equal(detachedResult.status, 0, detachedResult.stderr);
  } finally {
    if (detachedGrandchildPid && Number.isInteger(detachedGrandchildPid) && detachedGrandchildPid > 1) {
      try { process.kill(detachedGrandchildPid, 'SIGKILL'); } catch {}
    }
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('forwarder and agent-monitor strictly validate sshGatewayPort, sshTarget, and cloudflareHostname', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-forwarder-validate-'));
  try {
    fs.mkdirSync(path.join(fixture, 'etc'), { recursive: true });
    fs.writeFileSync(path.join(fixture, 'etc/agents.json'), JSON.stringify({ agents: {} }));
    fs.writeFileSync(path.join(fixture, 'etc/services.json'), JSON.stringify({
      services: {
        'environment-bridge': {
          id: 'environment-bridge',
          enabled: true,
          type: 'manual',
          startOnSystemBoot: true,
          agentPath: 'environment-bridge/index.ts',
          transport: 'ssh',
          sshTarget: 'operator@host.invalid',
          sshGatewayPort: 8790,
        },
      },
    }));

    const result = runInSubprocess(fixture, `
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      import { startRemoteForwarder } from ${JSON.stringify(forwarderModuleUrl)};
      import { setAgentVariable } from ${JSON.stringify(agentMonitorModuleUrl)};

      const servicesPath = path.join(${JSON.stringify(fixture)}, 'etc/services.json');
      const writeBridge = (bridge) => fs.writeFileSync(servicesPath, JSON.stringify({
        services: { 'environment-bridge': { id: 'environment-bridge', enabled: true, type: 'manual', agentPath: 'environment-bridge/index.ts', ...bridge } },
      }));

      for (const badPort of [0, -1, 65536, 8790.5, '', null, true, '8790:evil:22']) {
        writeBridge({ transport: 'ssh', sshTarget: 'operator@host.invalid', sshGatewayPort: badPort });
        assert.throws(
          () => startRemoteForwarder('ws://127.0.0.1:18790/environment', new AbortController().signal),
          /integer between 1 and 65535/,
          'badPort=' + String(badPort),
        );
      }

      for (const badTarget of [
        '-oProxyCommand=id',
        'user@host extra',
        'user@host\\nfoo',
        'ssh://user@evil:2222',
        'user@host;id',
        'user@$(id)',
        'user@-oProxyCommand=id',
      ]) {
        writeBridge({ transport: 'ssh', sshTarget: badTarget, sshGatewayPort: 8790 });
        assert.throws(
          () => startRemoteForwarder('ws://127.0.0.1:18790/environment', new AbortController().signal),
          /Invalid Environment Bridge SSH destination/,
          'badTarget=' + badTarget,
        );
      }

      for (const badHost of ['-h', '--help', '--url=evil', 'bridge.example evil', 'bridge..example', 'https://bridge.example']) {
        writeBridge({ transport: 'cloudflare', cloudflareHostname: badHost });
        assert.throws(
          () => startRemoteForwarder('ws://127.0.0.1:18790/environment', new AbortController().signal),
          /Invalid Environment Bridge Cloudflare hostname/,
          'badHost=' + badHost,
        );
      }

      writeBridge({ transport: 'ssh', sshTarget: 'operator@host.invalid', sshGatewayPort: 8790 });
      for (const badPort of [0, -5, 65536, 8790.5, '', null, false, 'abc']) {
        assert.throws(
          () => setAgentVariable('environment-bridge', 'sshGatewayPort', badPort),
          /integer port between 1 and 65535/,
          'agent-monitor badPort=' + String(badPort),
        );
      }
      setAgentVariable('environment-bridge', 'sshGatewayPort', 1);
      setAgentVariable('environment-bridge', 'sshGatewayPort', 65535);
      const saved = JSON.parse(fs.readFileSync(servicesPath, 'utf8'));
      assert.equal(saved.services['environment-bridge'].sshGatewayPort, 65535);
    `);
    assert.equal(result.status, 0, result.stderr);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
