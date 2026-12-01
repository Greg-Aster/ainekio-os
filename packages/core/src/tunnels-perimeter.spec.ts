import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isHostAllowed, isOriginAllowed, parseOriginHost } from './api/request-boundary.js';

const REPO_ROOT = new URL('../../..', import.meta.url).pathname;
const TUNNEL_MODULE = new URL('./cloudflare-tunnel.ts', import.meta.url).href;
const CLOUDFLARE_HANDLERS_MODULE = new URL('./api/handlers/cloudflare.ts', import.meta.url).href;
const DEPLOYMENT_MODULE = new URL('./deployment.ts', import.meta.url).href;
const RUNTIME_MODE_MODULE = new URL('./runtime-mode.ts', import.meta.url).href;
const RUNTIME_HANDLER_MODULE = new URL('./api/handlers/runtime-mode.ts', import.meta.url).href;
const AUDIT_MODULE = new URL('./audit.ts', import.meta.url).href;

function runNodeScript(
  script: string,
  envOverrides: Record<string, string | undefined> = {},
  extraArgs: string[] = [],
) {
  const env: Record<string, string | undefined> = { ...process.env, ...envOverrides };
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) delete env[key];
  }
  return spawnSync(
    process.execPath,
    [...extraArgs, '--import', 'tsx', '--input-type=module', '-e', script],
    {
      cwd: REPO_ROOT,
      env: env as NodeJS.ProcessEnv,
      encoding: 'utf8',
      timeout: 20_000,
    },
  );
}

test('request-boundary enforces http/https scheme, blocks Origin: null, and blocks scheme downgrade', () => {
  const keys = [
    'MH_EXPOSURE_MODE',
    'MH_EXPOSURE_SOURCE',
    'MH_ALLOWED_HOSTS',
    'MH_ALLOWED_ORIGINS',
  ] as const;
  const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  const setEnv = (values: Partial<Record<(typeof keys)[number], string | undefined>>) => {
    for (const key of keys) {
      const value = values[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };

  try {
    setEnv({ MH_EXPOSURE_MODE: 'local' });
    assert.equal(isOriginAllowed('null', '127.0.0.1:4321', 'GET', 'local'), false);
    assert.equal(isOriginAllowed('null', 'localhost:4321', 'POST', 'local'), false);
    assert.equal(isOriginAllowed('javascript://localhost:4321', 'localhost:4321', 'GET', 'local'), false);
    assert.equal(isOriginAllowed('ws://localhost:4321', 'localhost:4321', 'GET', 'local'), false);
    assert.equal(isOriginAllowed('file:///index.html', 'localhost:4321', 'GET', 'local'), false);
    assert.equal(parseOriginHost('javascript://localhost:4321'), undefined);
    assert.equal(parseOriginHost('http://localhost:4321'), 'localhost:4321');
    assert.equal(isOriginAllowed('http://localhost:4321', 'localhost:4321', 'POST', 'local'), true);

    // Configured HTTPS origin rejects HTTP scheme downgrade even on same Host
    setEnv({
      MH_EXPOSURE_MODE: 'shared',
      MH_EXPOSURE_SOURCE: 'cloudflare-tunnel',
      MH_ALLOWED_HOSTS: 'mh.example.com',
      MH_ALLOWED_ORIGINS: 'https://mh.example.com',
    });
    assert.equal(isHostAllowed('mh.example.com', 'shared'), true);
    assert.equal(isOriginAllowed('http://mh.example.com', 'mh.example.com', 'POST', 'shared'), false);
    assert.equal(isOriginAllowed('https://mh.example.com', 'mh.example.com', 'POST', 'shared'), true);
    assert.equal(isOriginAllowed('https://mh.example.com:443', 'mh.example.com', 'GET', 'shared'), true);
    assert.equal(isOriginAllowed('http://localhost:4321', 'localhost:4321', 'POST', 'shared'), true);
    assert.equal(isOriginAllowed('http://localhost:4321', 'mh.example.com', 'POST', 'shared'), false);

    // Tunnel mode enforces HTTPS even if MH_ALLOWED_ORIGINS was cleared
    setEnv({
      MH_EXPOSURE_MODE: 'shared',
      MH_EXPOSURE_SOURCE: 'cloudflare-tunnel',
      MH_ALLOWED_HOSTS: 'mh.example.com',
      MH_ALLOWED_ORIGINS: undefined,
    });
    assert.equal(isOriginAllowed('http://mh.example.com', 'mh.example.com', 'GET', 'shared'), false);
    assert.equal(isOriginAllowed('https://mh.example.com', 'mh.example.com', 'GET', 'shared'), true);

    // Explicit unrestricted shared LAN mode allows same-host HTTP LAN clients
    setEnv({
      MH_EXPOSURE_MODE: 'shared',
      MH_EXPOSURE_SOURCE: undefined,
      MH_ALLOWED_HOSTS: undefined,
      MH_ALLOWED_ORIGINS: undefined,
    });
    assert.equal(isOriginAllowed('http://192.168.1.50:4321', '192.168.1.50:4321', 'POST', 'shared'), true);
    assert.equal(isOriginAllowed('http://evil.invalid', '192.168.1.50:4321', 'POST', 'shared'), false);
    assert.equal(isOriginAllowed('ftp://192.168.1.50:4321', '192.168.1.50:4321', 'GET', 'shared'), false);
  } finally {
    setEnv(saved);
  }
});

test('cloudflare tunnel validates names/hostnames, normalizes URLs, fails closed on corrupt config, and handles corrupt/foreign PIDs', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-cf-perimeter-'));
  try {
    const result = runNodeScript(`
      import assert from 'node:assert/strict';
      import { spawn } from 'node:child_process';
      import { once } from 'node:events';
      import fs from 'node:fs';
      import path from 'node:path';
      import {
        getTunnelStatus,
        isTunnelRunning,
        isValidTunnelName,
        loadCloudflareConfig,
        saveCloudflareConfig,
        startTunnel,
        stopTunnel,
      } from ${JSON.stringify(TUNNEL_MODULE)};

      const root = process.env.METAHUMAN_ROOT;
      const configPath = path.join(root, 'etc/cloudflare.json');
      const pidPath = path.join(root, 'logs/run/cloudflare-tunnel.pid');

      // Tunnel name validation rejects flag injection, whitespace, control chars
      assert.equal(isValidTunnelName('metahuman'), true);
      assert.equal(isValidTunnelName('prod_tunnel-1.main'), true);
      for (const bad of ['', '-h', '--config=/etc/passwd', 'my tunnel', 'a\\nb', 'a'.repeat(129)]) {
        assert.equal(isValidTunnelName(bad), false, 'bad tunnelName=' + JSON.stringify(bad));
      }

      // saveCloudflareConfig creates parent dir, normalizes https://hostname/, leaves no temp files
      saveCloudflareConfig({ enabled: false, autoStart: false, tunnelName: 'metahuman', hostname: 'https://MH.Example.COM/' });
      assert.equal(loadCloudflareConfig().hostname, 'mh.example.com');
      const status = getTunnelStatus();
      assert.equal(status.hostname, 'mh.example.com');
      assert.equal(status.exposure.origin, 'https://mh.example.com');
      assert.deepEqual(fs.readdirSync(path.join(root, 'etc')).filter(f => f.includes('.tmp.')), []);

      // Corrupt existing cloudflare.json fails closed instead of clobbering
      fs.writeFileSync(configPath, '{ corrupt json');
      assert.throws(() => saveCloudflareConfig({ enabled: true, autoStart: true }));
      assert.equal(fs.readFileSync(configPath, 'utf8'), '{ corrupt json');
      assert.deepEqual(fs.readdirSync(path.join(root, 'etc')).filter(f => f.includes('.tmp.')), []);

      // Invalid tunnelName / invalid hostname rejected before spawning
      fs.writeFileSync(configPath, JSON.stringify({ enabled: true, autoStart: true, tunnelName: '--config=/tmp/evil', hostname: 'mh.example.com' }));
      assert.equal(await startTunnel(), false);
      fs.writeFileSync(configPath, JSON.stringify({ enabled: true, autoStart: true, tunnelName: 'metahuman', hostname: 'http://insecure.example.com' }));
      assert.equal(await startTunnel(), false);

      // Corrupt PID file is unlinked cleanly by isTunnelRunning() and stopTunnel()
      fs.mkdirSync(path.dirname(pidPath), { recursive: true });
      fs.writeFileSync(pidPath, 'not-a-pid\\n');
      assert.equal(isTunnelRunning(), false);
      assert.equal(fs.existsSync(pidPath), false);

      fs.writeFileSync(pidPath, '-42\\n');
      assert.equal(await stopTunnel(), true);
      assert.equal(fs.existsSync(pidPath), false);

      // Unrelated live process PID in PID file must NOT be treated as owned or killed
      const unrelated = spawn(process.execPath, ['-e', 'console.log("up"); setInterval(() => {}, 1000)'], {
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      await once(unrelated.stdout, 'data');
      try {
        fs.writeFileSync(pidPath, unrelated.pid + '\\n');
        assert.equal(isTunnelRunning(), false);
        assert.equal(fs.existsSync(pidPath), false);
        fs.writeFileSync(pidPath, unrelated.pid + '\\n');
        assert.equal(await stopTunnel(), true);
        assert.equal(fs.existsSync(pidPath), false);
        assert.doesNotThrow(() => process.kill(unrelated.pid, 0), 'foreign process must survive stopTunnel()');
      } finally {
        unrelated.kill('SIGKILL');
        await once(unrelated, 'exit');
      }
    `, {
      METAHUMAN_ROOT: fixture,
      MH_EXPOSURE_MODE: undefined,
      MH_EXPOSURE_SOURCE: undefined,
      MH_ALLOWED_HOSTS: undefined,
      MH_ALLOWED_ORIGINS: undefined,
    });
    assert.equal(result.status, 0, result.stderr);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('cloudflare tunnel supervises real spawned child: manual start, exit cleanup, error safety, corrupt PID + live child, and start/stop serialization', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-cf-supervise-'));
  try {
    const fakeCloudflared = path.join(fixture, 'cloudflared');
    const readyFile = path.join(fixture, 'fake-cf.ready');
    fs.writeFileSync(fakeCloudflared, `
const fs = require('node:fs');
const delayMs = Number(process.env.FAKE_CF_STOP_DELAY_MS || '0');
process.on('SIGTERM', () => {
  if (delayMs > 0) setTimeout(() => process.exit(0), delayMs);
  else process.exit(0);
});
if (process.env.FAKE_CF_READY_FILE) {
  fs.writeFileSync(process.env.FAKE_CF_READY_FILE, String(process.pid));
}
setInterval(() => {}, 1000);
`);

    const result = runNodeScript(`
      import assert from 'node:assert/strict';
      import * as realCp from 'node:child_process';
      import fs from 'node:fs';
      import path from 'node:path';
      import { mock } from 'node:test';

      const root = process.env.METAHUMAN_ROOT;
      const fakeScript = ${JSON.stringify(fakeCloudflared)};
      const spawnedCommands = [];
      let failNextSpawnWithEnoent = false;

      mock.module('node:child_process', {
        namedExports: {
          ...realCp,
          spawn(command, args, options) {
            spawnedCommands.push({ command, args });
            if (failNextSpawnWithEnoent) {
              failNextSpawnWithEnoent = false;
              return realCp.spawn('/nonexistent-binary-metahuman-test', [], options);
            }
            return realCp.spawn(process.execPath, [fakeScript, ...args], options);
          },
        },
      });

      const {
        getTunnelStatus,
        isTunnelRunning,
        restartTunnel,
        saveCloudflareConfig,
        startTunnel,
        stopTunnel,
      } = await import(${JSON.stringify(TUNNEL_MODULE)});

      const pidPath = path.join(root, 'logs/run/cloudflare-tunnel.pid');

      // Manual start works even with enabled: false, autoStart: false, and missing logs/run dir
      saveCloudflareConfig({ enabled: false, autoStart: false, tunnelName: 'manual-test', hostname: 'https://tunnel.example.com/' });
      assert.equal(fs.existsSync(path.dirname(pidPath)), false);
      assert.equal(await startTunnel(), true);
      assert.equal(spawnedCommands.length, 1);
      assert.notEqual(spawnedCommands[0].command, 'cloudflared', 'must spawn resolved binary path');
      assert.match(spawnedCommands[0].command, /\\/cloudflared$/);
      assert.deepEqual(spawnedCommands[0].args, ['tunnel', 'run', 'manual-test']);
      assert.equal(isTunnelRunning(), true);
      assert.equal(process.env.MH_EXPOSURE_MODE, 'shared');
      assert.equal(process.env.MH_ALLOWED_HOSTS, 'tunnel.example.com');
      const firstPid = getTunnelStatus().pid;
      assert.ok(Number.isInteger(firstPid) && firstPid > 1);

      // External crash/SIGKILL clears isTunnelRunning() and deactivates tunnel exposure
      process.kill(firstPid, 'SIGKILL');
      const exitDeadline = Date.now() + 5000;
      while (isTunnelRunning() && Date.now() < exitDeadline) {
        await new Promise(r => setTimeout(r, 20));
      }
      assert.equal(isTunnelRunning(), false);
      assert.equal(process.env.MH_EXPOSURE_MODE, 'local');
      assert.equal(fs.existsSync(pidPath), false);

      // Async spawn ENOENT error is caught by error listener without crashing Node
      failNextSpawnWithEnoent = true;
      assert.equal(await startTunnel(), false);
      await new Promise(r => setTimeout(r, 50));
      assert.equal(isTunnelRunning(), false);
      assert.equal(process.env.MH_EXPOSURE_MODE, 'local');

      // Corrupt PID file while tunnelProcess is live: stopTunnel() removes corrupt file AND stops live child
      assert.equal(await startTunnel(), true);
      const livePid = getTunnelStatus().pid;
      assert.ok(livePid);
      fs.writeFileSync(pidPath, 'corrupt-pid\\n');
      assert.equal(await stopTunnel(), true);
      assert.equal(fs.existsSync(pidPath), false);
      assert.throws(() => process.kill(livePid, 0), { code: 'ESRCH' });

      // Concurrent stopTunnel() + startTunnel() are serialized so stop never reverts exposure of the newly started tunnel
      const readyPath = ${JSON.stringify(readyFile)};
      try { fs.unlinkSync(readyPath); } catch {}
      process.env.FAKE_CF_READY_FILE = readyPath;
      process.env.FAKE_CF_STOP_DELAY_MS = '150';
      assert.equal(await startTunnel(), true);
      const slowPid = getTunnelStatus().pid;
      assert.ok(slowPid);
      const readyDeadline = Date.now() + 5000;
      while (!fs.existsSync(readyPath) && Date.now() < readyDeadline) {
        await new Promise(r => setTimeout(r, 15));
      }
      assert.equal(fs.readFileSync(readyPath, 'utf8').trim(), String(slowPid));
      process.env.FAKE_CF_STOP_DELAY_MS = '0';
      delete process.env.FAKE_CF_READY_FILE;

      const [stopped, restarted] = await Promise.all([stopTunnel(), startTunnel()]);
      assert.equal(stopped, true);
      assert.equal(restarted, true);
      assert.throws(() => process.kill(slowPid, 0), { code: 'ESRCH' });
      const newPid = getTunnelStatus().pid;
      assert.ok(newPid && newPid !== slowPid);
      assert.equal(isTunnelRunning(), true);
      assert.equal(process.env.MH_EXPOSURE_MODE, 'shared');
      assert.equal(process.env.MH_ALLOWED_HOSTS, 'tunnel.example.com');

      // restartTunnel() atomically replaces process without deadlocking
      assert.equal(await restartTunnel(), true);
      const afterRestartPid = getTunnelStatus().pid;
      assert.ok(afterRestartPid && afterRestartPid !== newPid);
      assert.equal(process.env.MH_EXPOSURE_MODE, 'shared');

      assert.equal(await stopTunnel(), true);
      assert.equal(isTunnelRunning(), false);
      assert.equal(process.env.MH_EXPOSURE_MODE, 'local');
    `, {
      METAHUMAN_ROOT: fixture,
      MH_EXPOSURE_MODE: undefined,
      MH_EXPOSURE_SOURCE: undefined,
      MH_ALLOWED_HOSTS: undefined,
      MH_ALLOWED_ORIGINS: undefined,
      MH_TUNNEL_ADDED_HOSTS: undefined,
      MH_TUNNEL_ADDED_ORIGINS: undefined,
    }, ['--experimental-test-module-mocks']);

    assert.equal(result.status, 0, result.stderr);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('cloudflare API handlers enforce defense-in-depth owner auth, validate hostname before save, and keep exposure local when stopped', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-cf-handlers-'));
  try {
    const result = runNodeScript(`
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      import {
        handleCloudflareStart,
        handleCloudflareStop,
        handleCloudflareToggle,
        handleGetCloudflareStatus,
      } from ${JSON.stringify(CLOUDFLARE_HANDLERS_MODULE)};

      const root = process.env.METAHUMAN_ROOT;
      const configPath = path.join(root, 'etc/cloudflare.json');

      const anon = { userId: '', username: '', role: 'guest', isAuthenticated: false };
      const standard = { userId: 'u2', username: 'bob', role: 'standard', isAuthenticated: true };
      const owner = { userId: 'u1', username: 'owner', role: 'owner', isAuthenticated: true };

      for (const [fn, body] of [
        [handleGetCloudflareStatus, undefined],
        [handleCloudflareStart, undefined],
        [handleCloudflareStop, undefined],
        [handleCloudflareToggle, { enabled: true }],
      ]) {
        const res401 = await fn({ path: '/api/cloudflare/test', method: 'POST', user: anon, body });
        assert.equal(res401.status, 401);
        const res403 = await fn({ path: '/api/cloudflare/test', method: 'POST', user: standard, body });
        assert.equal(res403.status, 403);
      }

      // Toggle rejects invalid hostname BEFORE mutating etc/cloudflare.json
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      const badConfig = JSON.stringify({ enabled: false, autoStart: false, tunnelName: 'metahuman', hostname: 'http://bad.example.com/path' });
      fs.writeFileSync(configPath, badConfig);
      const invalidToggle = await handleCloudflareToggle({
        path: '/api/cloudflare/toggle', method: 'POST', user: owner, body: { enabled: true },
      });
      assert.equal(invalidToggle.status, 400);
      assert.equal(fs.readFileSync(configPath, 'utf8'), badConfig, 'invalid hostname must not mutate cloudflare.json');

      // Valid toggle when tunnel is stopped saves autoStart=true WITHOUT activating shared exposure
      fs.writeFileSync(configPath, JSON.stringify({ enabled: false, autoStart: false, tunnelName: 'metahuman', hostname: 'https://valid.example.com/' }));
      const validToggle = await handleCloudflareToggle({
        path: '/api/cloudflare/toggle', method: 'POST', user: owner, body: { enabled: true },
      });
      assert.equal(validToggle.status, 200);
      assert.equal(validToggle.data.exposure.mode, 'local');
      assert.equal(process.env.MH_EXPOSURE_MODE, undefined);
      const saved = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      assert.equal(saved.enabled, true);
      assert.equal(saved.autoStart, true);
      assert.equal(saved.hostname, 'valid.example.com');
    `, {
      METAHUMAN_ROOT: fixture,
      MH_EXPOSURE_MODE: undefined,
      MH_EXPOSURE_SOURCE: undefined,
      MH_ALLOWED_HOSTS: undefined,
      MH_ALLOWED_ORIGINS: undefined,
    });
    assert.equal(result.status, 0, result.stderr);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('start.sh and bin/start-services agree on autoStart semantics and https:// hostname normalization', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-boot-align-'));
  try {
    fs.mkdirSync(path.join(fixture, 'etc'), { recursive: true });
    const startSource = fs.readFileSync(path.join(REPO_ROOT, 'start.sh'), 'utf8');
    const servicesSource = fs.readFileSync(path.join(REPO_ROOT, 'bin/start-services'), 'utf8');
    const extractFn = (src: string, name: string) => {
      const match = src.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm'));
      assert.ok(match, `Missing function ${name}`);
      return match[0];
    };
    const appendFn = extractFn(startSource, 'append_csv_setting');
    const exposureFn = extractFn(startSource, 'configure_exposure_mode');
    const autostartFn = extractFn(servicesSource, 'cloudflare_autostart_enabled');

    const runCheck = (configObj: Record<string, unknown>) => {
      fs.writeFileSync(path.join(fixture, 'etc/cloudflare.json'), JSON.stringify(configObj));
      const res = spawnSync('bash', ['--noprofile', '--norc'], {
        input: `set -euo pipefail
REPO_ROOT=${JSON.stringify(fixture)}
print_warning() { :; }
${appendFn}
${exposureFn}
${autostartFn}
configure_exposure_mode
autostart=0
if cloudflare_autostart_enabled; then autostart=1; fi
printf '%s|%s|%s|%s|%s|%s\\n' "$MH_EXPOSURE_MODE" "\${MH_EXPOSURE_SOURCE:-}" "$HOST" "\${MH_ALLOWED_HOSTS:-}" "\${MH_ALLOWED_ORIGINS:-}" "$autostart"
`,
        env: { PATH: process.env.PATH },
        encoding: 'utf8',
        timeout: 5_000,
      });
      assert.equal(res.status, 0, res.stderr);
      return res.stdout.trim();
    };

    // Full https:// URL with trailing slash normalized cleanly, both scripts agree
    assert.equal(
      runCheck({ enabled: true, autoStart: true, hostname: 'https://MH.Example.COM/' }),
      'shared|cloudflare-tunnel|127.0.0.1|mh.example.com|https://mh.example.com|1',
    );
    // Bare hostname works identically
    assert.equal(
      runCheck({ enabled: true, autoStart: true, hostname: 'mh.example.com' }),
      'shared|cloudflare-tunnel|127.0.0.1|mh.example.com|https://mh.example.com|1',
    );
    // Missing autoStart: BOTH scripts stay disabled/local (no split-brain)
    assert.equal(
      runCheck({ enabled: true, hostname: 'mh.example.com' }),
      'local||127.0.0.1|||0',
    );
    // Non-HTTPS hostname rejected by start.sh exposure configuration
    assert.equal(
      runCheck({ enabled: true, autoStart: true, hostname: 'http://insecure.example.com' }),
      'local||127.0.0.1|||1',
    );
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('deployment config falls back empty local.storagePath to ROOT, validates mode, allowlists env vars, and clones cache', () => {
  // Test 1: Unset METAHUMAN_ROOT with repo etc/deployment.json ("${METAHUMAN_ROOT}") falls back to ROOT
  const fallbackRes = runNodeScript(`
    import assert from 'node:assert/strict';
    import { ROOT } from './packages/core/src/path-builder.ts';
    import { getStoragePath, invalidateDeploymentConfig, loadDeploymentConfig } from ${JSON.stringify(DEPLOYMENT_MODULE)};
    invalidateDeploymentConfig();
    const cfg = loadDeploymentConfig();
    assert.equal(cfg.mode, 'local');
    assert.equal(cfg.local.storagePath, ROOT);
    assert.equal(getStoragePath(), ROOT);
  `, { METAHUMAN_ROOT: undefined, DEPLOYMENT_MODE: undefined });
  assert.equal(fallbackRes.status, 0, fallbackRes.stderr);

  // Test 2: Invalid mode ignored, non-allowlisted ${VAR} blocked, allowlisted vars expanded, returned config cloned
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-deploy-'));
  try {
    fs.mkdirSync(path.join(fixture, 'etc'), { recursive: true });
    fs.writeFileSync(path.join(fixture, 'etc/deployment.json'), JSON.stringify({
      mode: 'totally-invalid-mode',
      local: {
        llmProvider: 'ollama',
        storagePath: '',
        ollamaEndpoint: '${OLLAMA_ENDPOINT}',
      },
      server: {
        llmProvider: 'runpod_serverless',
        storagePath: '/runpod-volume/metahuman',
        runpod: {
          apiKey: '${RUNPOD_API_KEY}',
          customEndpoint: '${UNALLOWED_SECRET_TOKEN}',
          endpoints: { default: '${RUNPOD_ENDPOINT_ID}' },
        },
        huggingface: {
          apiKey: '${HF_API_KEY}',
          endpointUrl: '${AWS_S3_BUCKET}',
        },
      },
    }));

    const res = runNodeScript(`
      import assert from 'node:assert/strict';
      import { invalidateDeploymentConfig, loadDeploymentConfig } from ${JSON.stringify(DEPLOYMENT_MODULE)};
      invalidateDeploymentConfig();
      const first = loadDeploymentConfig();
      assert.equal(first.mode, 'local', 'invalid mode must fall back to local');
      assert.equal(first.local.storagePath, process.env.METAHUMAN_ROOT);
      assert.equal(first.local.ollamaEndpoint, 'http://127.0.0.1:11434');
      assert.equal(first.server.runpod.apiKey, 'rp-test-key');
      assert.equal(first.server.runpod.endpoints.default, 'ep-default');
      assert.equal(first.server.runpod.customEndpoint, '', 'non-allowlisted env var must not be expanded');
      assert.equal(first.server.huggingface.apiKey, 'hf-test-key');
      assert.equal(first.server.huggingface.endpointUrl, 'my-aws-bucket');

      // Mutating returned object must not mutate cached singleton
      first.mode = 'server';
      first.local.storagePath = '/mutated';
      first.server.runpod.endpoints.default = 'mutated';
      const second = loadDeploymentConfig();
      assert.equal(second.mode, 'local');
      assert.equal(second.local.storagePath, process.env.METAHUMAN_ROOT);
      assert.equal(second.server.runpod.endpoints.default, 'ep-default');
    `, {
      METAHUMAN_ROOT: fixture,
      DEPLOYMENT_MODE: undefined,
      OLLAMA_ENDPOINT: 'http://127.0.0.1:11434',
      RUNPOD_API_KEY: 'rp-test-key',
      RUNPOD_ENDPOINT_ID: 'ep-default',
      HF_API_KEY: 'hf-test-key',
      AWS_S3_BUCKET: 'my-aws-bucket',
      UNALLOWED_SECRET_TOKEN: 'super-secret-must-not-leak',
    });
    assert.equal(res.status, 0, res.stderr);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('runtime-mode fails closed on corrupt JSON, preserves extra keys, and handler enforces auth + claimedBy validation', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'mh-runtime-mode-'));
  try {
    const res = runNodeScript(`
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import path from 'node:path';
      import { setAuditEnabled } from ${JSON.stringify(AUDIT_MODULE)};
      import { getRuntimeMode, setRuntimeMode } from ${JSON.stringify(RUNTIME_MODE_MODULE)};
      import { handleGetRuntimeMode, handleSetRuntimeMode } from ${JSON.stringify(RUNTIME_HANDLER_MODULE)};

      setAuditEnabled(false);
      const root = process.env.METAHUMAN_ROOT;
      const runtimePath = path.join(root, 'etc/runtime.json');
      fs.mkdirSync(path.dirname(runtimePath), { recursive: true });

      // Preserves existing sibling keys (e.g. cognitive) and leaves no temp files
      fs.writeFileSync(runtimePath, JSON.stringify({
        headless: false,
        lastChangedBy: 'local',
        changedAt: '2026-01-01T00:00:00.000Z',
        claimedBy: null,
        cognitive: { useNodePipeline: true, changedBy: 'system' },
      }));
      setRuntimeMode({ headless: true, claimedBy: 'owner-node' }, 'owner');
      const saved = JSON.parse(fs.readFileSync(runtimePath, 'utf8'));
      assert.equal(saved.headless, true);
      assert.deepEqual(saved.cognitive, { useNodePipeline: true, changedBy: 'system' });
      assert.deepEqual(fs.readdirSync(path.dirname(runtimePath)).filter(f => f.includes('.tmp.')), []);

      // Defense-in-depth auth on GET and POST
      const anon = { userId: '', username: '', role: 'guest', isAuthenticated: false };
      const standard = { userId: 'u2', username: 'bob', role: 'standard', isAuthenticated: true };
      const owner = { userId: 'u1', username: 'owner', role: 'owner', isAuthenticated: true };

      assert.equal((await handleGetRuntimeMode({ path: '/api/runtime/mode', method: 'GET', user: anon })).status, 401);
      assert.equal((await handleGetRuntimeMode({ path: '/api/runtime/mode', method: 'GET', user: standard })).status, 403);
      const ownerGet = await handleGetRuntimeMode({ path: '/api/runtime/mode', method: 'GET', user: owner });
      assert.equal(ownerGet.status, 200);
      assert.equal(ownerGet.data.headless, true);

      // claimedBy validation rejects invalid types and >256 chars
      for (const badClaimedBy of [123, true, { a: 1 }, ['x'], 'a'.repeat(257)]) {
        const badRes = await handleSetRuntimeMode({
          path: '/api/runtime/mode',
          method: 'POST',
          user: owner,
          body: { headless: false, claimedBy: badClaimedBy },
        });
        assert.equal(badRes.status, 400, 'claimedBy=' + JSON.stringify(badClaimedBy));
      }

      const trimmedRes = await handleSetRuntimeMode({
        path: '/api/runtime/mode',
        method: 'POST',
        user: owner,
        body: { headless: false, claimedBy: '  mobile-client  ' },
      });
      assert.equal(trimmedRes.status, 200);
      assert.equal(trimmedRes.data.mode.claimedBy, 'mobile-client');

      const whitespaceRes = await handleSetRuntimeMode({
        path: '/api/runtime/mode',
        method: 'POST',
        user: owner,
        body: { headless: false, claimedBy: '   ' },
      });
      assert.equal(whitespaceRes.status, 200);
      assert.equal(whitespaceRes.data.mode.claimedBy, null);

      // Corrupt runtime.json fails closed instead of clobbering existing file
      fs.writeFileSync(runtimePath, '{ broken runtime json');
      assert.throws(() => setRuntimeMode({ headless: true }, 'owner'));
      assert.equal(fs.readFileSync(runtimePath, 'utf8'), '{ broken runtime json');
      assert.deepEqual(fs.readdirSync(path.dirname(runtimePath)).filter(f => f.includes('.tmp.')), []);
      assert.equal(getRuntimeMode().headless, false);
    `, { METAHUMAN_ROOT: fixture });
    assert.equal(res.status, 0, res.stderr);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
