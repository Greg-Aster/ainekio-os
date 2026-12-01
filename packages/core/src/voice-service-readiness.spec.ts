import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'metahuman-voice-ready-'));
process.env.METAHUMAN_ROOT = root;
const {
  ensureVoiceServiceRunning,
  getVoiceServiceStatus,
  stopVoiceService,
  updateVoiceServiceDevice,
  updateVoiceServiceTarget,
  waitForVoiceServiceReady,
} = await import('./voice-service-manager.js');

const kokoroScript = path.join(root, 'external', 'kokoro', 'kokoro_server.py');
fs.mkdirSync(path.dirname(kokoroScript), { recursive: true });
fs.writeFileSync(kokoroScript, '# fixture kokoro script\n');

const originalFetch = globalThis.fetch;
after(() => { globalThis.fetch = originalFetch; fs.rmSync(root, { recursive: true, force: true }); });

function spawnManagedKokoroFixture(code: string, detached = true) {
  return spawn(process.execPath, ['-e', code, kokoroScript], {
    detached,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      if (stat.slice(stat.lastIndexOf(')') + 2).startsWith('Z ')) return false;
    }
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

test('Kokoro startup waits for the existing loading process to become ready', async () => {
  const run = path.join(root, 'logs/run');
  fs.mkdirSync(run, { recursive: true });
  const pidFile = path.join(run, 'kokoro-server.pid');
  const child = spawnManagedKokoroFixture("console.log('ready'); setInterval(()=>{},1000)");
  const exited = once(child, 'exit');
  try {
    await once(child.stdout!, 'data');
    fs.writeFileSync(pidFile, `${child.pid}\n`);
    let calls = 0;
    globalThis.fetch = async () => Response.json({ status: ++calls < 4 ? 'loading' : 'ready' });
    const status = await ensureVoiceServiceRunning('kokoro');
    assert.equal(status.healthy, true);
    assert.equal(status.readiness, 'ready');
    assert.equal(calls, 4);
    assert.equal(status.pid, child.pid, 'Loading must reuse the running service');

    globalThis.fetch = async () => Response.json({ status: 'error' });
    await assert.rejects(ensureVoiceServiceRunning('kokoro'), /failed while waiting for readiness/);
  } finally {
    child.kill('SIGKILL');
    await exited;
    fs.rmSync(pidFile, { force: true });
    globalThis.fetch = originalFetch;
  }
});

test('PID identity verification refuses to report or signal an unrelated process and cleans mismatched PID files', async () => {
  const run = path.join(root, 'logs/run');
  fs.mkdirSync(run, { recursive: true });
  const pidFile = path.join(run, 'kokoro-server.pid');
  // Unrelated process without kokoro_server.py in its cmdline
  const unrelated = spawn(process.execPath, ['-e', "console.log('alive'); setInterval(()=>{},1000)"], {
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const exited = once(unrelated, 'exit');
  try {
    await once(unrelated.stdout!, 'data');
    fs.writeFileSync(pidFile, `${unrelated.pid}\n`);
    globalThis.fetch = async () => { throw new Error('offline'); };

    const status = await getVoiceServiceStatus('kokoro');
    assert.equal(status.pid, undefined);
    assert.equal(status.running, false);
    assert.equal(fs.existsSync(pidFile), false, 'Mismatched PID file must be removed');
    assert.equal(isPidAlive(unrelated.pid!), true, 'Unrelated process must remain untouched');

    // Also test stopVoiceService directly against a mismatched PID file
    fs.writeFileSync(pidFile, `${unrelated.pid}\n`);
    const stopResult = await stopVoiceService('kokoro');
    assert.equal(stopResult.success, true);
    assert.equal(fs.existsSync(pidFile), false);
    assert.equal(isPidAlive(unrelated.pid!), true, 'stopVoiceService must never signal an unrelated process');
  } finally {
    unrelated.kill('SIGKILL');
    await exited;
    fs.rmSync(pidFile, { force: true });
    globalThis.fetch = originalFetch;
  }
});

test('voice stop waits for its child and preserves a replacement PID receipt', async () => {
  const child = spawnManagedKokoroFixture("process.on('SIGTERM',()=>{console.log('stopping'); setTimeout(()=>process.exit(0),100)}); console.log('ready'); setInterval(()=>{},1000)");
  const replacement = spawnManagedKokoroFixture("console.log('ready'); setInterval(()=>{},1000)", false);
  const exited = once(child, 'exit');
  const replacementExited = once(replacement, 'exit');
  const pidFile = path.join(root, 'logs/run/kokoro-server.pid');
  try {
    await once(child.stdout!, 'data');
    await once(replacement.stdout!, 'data');
    fs.writeFileSync(pidFile, String(child.pid));
    const stopping = stopVoiceService('kokoro');
    await once(child.stdout!, 'data'); // Wait until stopVoiceService actually signaled child
    fs.writeFileSync(pidFile, String(replacement.pid));
    const result = await stopping;
    assert.equal(result.success, true, result.message);
    assert.equal(fs.readFileSync(pidFile, 'utf8'), String(replacement.pid));
    await exited;
    assert.equal((await stopVoiceService('kokoro')).success, true);
    assert.equal(fs.existsSync(pidFile), false);
    globalThis.fetch = async () => { throw new Error('No fixture server'); };
    assert.equal((await stopVoiceService('kokoro')).success, true);
  } finally {
    child.kill('SIGKILL');
    replacement.kill('SIGKILL');
    await Promise.all([exited, replacementExited]);
    fs.rmSync(pidFile, { force: true });
    globalThis.fetch = originalFetch;
  }
});

test('voice stop retains ownership on a signal error and confirms forced termination', async () => {
  const child = spawnManagedKokoroFixture("process.on('SIGTERM',()=>{}); console.log('ready'); setInterval(()=>{},1000)");
  const exited = once(child, 'exit');
  const pidFile = path.join(root, 'logs/run/kokoro-server.pid');
  const kill = process.kill;
  try {
    await once(child.stdout!, 'data');
    fs.writeFileSync(pidFile, String(child.pid));
    process.kill = (pid, signal) => {
      if (Math.abs(pid) === child.pid && signal !== 0) throw Object.assign(new Error('Fixture signal denied'), { code: 'EPERM' });
      return kill(pid, signal);
    };
    await assert.rejects(stopVoiceService('kokoro'), /Fixture signal denied/);
    assert.equal(fs.readFileSync(pidFile, 'utf8'), String(child.pid));
    process.kill = kill;
    const result = await stopVoiceService('kokoro');
    assert.equal(result.success, true, result.message);
    if (fs.existsSync(`/proc/${child.pid}/stat`)) assert.match(fs.readFileSync(`/proc/${child.pid}/stat`, 'utf8'), /\) Z /);
    await exited;
    assert.equal(child.signalCode, 'SIGKILL');
    assert.equal(fs.existsSync(pidFile), false);
  } finally {
    process.kill = kill;
    child.kill('SIGKILL');
    await exited;
    fs.rmSync(pidFile, { force: true });
  }
});

test('waitForVoiceServiceReady and ensureVoiceServiceRunning respect AbortSignal and clean up failed spawned child', async () => {
  const run = path.join(root, 'logs/run');
  fs.mkdirSync(run, { recursive: true });
  const pidFile = path.join(run, 'kokoro-server.pid');

  // 1. Pre-aborted signal fails immediately
  const preAborted = new AbortController();
  preAborted.abort();
  await assert.rejects(waitForVoiceServiceReady('kokoro', { signal: preAborted.signal }), { name: 'AbortError' });
  await assert.rejects(ensureVoiceServiceRunning('kokoro', { signal: preAborted.signal }), { name: 'AbortError' });

  // 2. Mid-wait abort on loading server stops polling promptly
  const existing = spawnManagedKokoroFixture("console.log('ready'); setInterval(()=>{},1000)");
  const existingExited = once(existing, 'exit');
  try {
    await once(existing.stdout!, 'data');
    fs.writeFileSync(pidFile, `${existing.pid}\n`);
    globalThis.fetch = async () => Response.json({ status: 'loading' });
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 80);
    await assert.rejects(
      waitForVoiceServiceReady('kokoro', { signal: controller.signal }),
      { name: 'AbortError' },
    );
    // Existing pre-running service must NOT be killed when a caller aborts its wait
    assert.equal(isPidAlive(existing.pid!), true);
  } finally {
    existing.kill('SIGKILL');
    await existingExited;
    fs.rmSync(pidFile, { force: true });
    globalThis.fetch = originalFetch;
  }

  // 3. Newly spawned child that hits readiness === 'error' is terminated and its PID file unlinked
  const kokoroDir = path.join(root, 'external', 'kokoro');
  fs.mkdirSync(path.join(kokoroDir, 'venv', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(kokoroDir, 'models'), { recursive: true });
  fs.writeFileSync(path.join(kokoroDir, 'models', 'kokoro-v1.0.onnx'), 'onnx');
  fs.writeFileSync(path.join(kokoroDir, 'models', 'voices-v1.0.bin'), 'voices');
  const fakePython = path.join(kokoroDir, 'venv', 'bin', 'python3');
  fs.writeFileSync(fakePython, `#!/usr/bin/env bash\nexec "${process.execPath}" -e "setInterval(()=>{},1000)" "$@"\n`, { mode: 0o755 });

  let spawnedPid: number | undefined;
  let fetchCount = 0;
  globalThis.fetch = async () => {
    fetchCount++;
    if (fetchCount === 1) throw new Error('not running yet');
    if (!spawnedPid && fs.existsSync(pidFile)) {
      spawnedPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    }
    return Response.json({ status: 'error' }, { status: 503 });
  };

  try {
    await assert.rejects(ensureVoiceServiceRunning('kokoro'), /failed while waiting for readiness/);
    assert.ok(spawnedPid && spawnedPid > 1, 'Expected a spawned PID to be recorded');
    assert.equal(isPidAlive(spawnedPid), false, 'Failed startup child must be terminated');
    assert.equal(fs.existsSync(pidFile), false, 'PID file for failed startup child must be removed');
  } finally {
    if (spawnedPid) {
      try { process.kill(spawnedPid, 'SIGKILL'); } catch {}
    }
    fs.rmSync(pidFile, { force: true });
    globalThis.fetch = originalFetch;
  }
});

test('updateVoiceServiceDevice rolls back etc/voice-servers.json on failed restart and updateVoiceServiceTarget aborts on failed stop', async () => {
  const etcDir = path.join(root, 'etc');
  const runDir = path.join(root, 'logs', 'run');
  const kokoroDir = path.join(root, 'external', 'kokoro');
  fs.mkdirSync(etcDir, { recursive: true });
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(path.join(kokoroDir, 'venv', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(kokoroDir, 'models'), { recursive: true });
  fs.writeFileSync(path.join(kokoroDir, 'models', 'kokoro-v1.0.onnx'), 'onnx');
  fs.writeFileSync(path.join(kokoroDir, 'models', 'voices-v1.0.bin'), 'voices');

  // Fake python exits immediately when --device cuda is requested, succeeds for cpu
  const fakePython = path.join(kokoroDir, 'venv', 'bin', 'python3');
  fs.writeFileSync(
    fakePython,
    `#!/usr/bin/env bash\nfor a in "$@"; do if [ "$a" = "cuda" ]; then exit 1; fi; done\nexec "${process.execPath}" -e "setInterval(()=>{},1000)" "$@"\n`,
    { mode: 0o755 },
  );

  const configPath = path.join(etcDir, 'voice-servers.json');
  fs.writeFileSync(configPath, JSON.stringify({
    version: '1.0.0',
    servers: {
      kokoro: { enabled: true, startOnSystemBoot: true, port: 9882, device: 'cpu', langCode: 'a' },
      whisper: { enabled: true, startOnSystemBoot: true, port: 9883, device: 'cpu', model: 'base.en' },
    },
  }, null, 2));

  const pidFile = path.join(runDir, 'kokoro-server.pid');
  const child = spawnManagedKokoroFixture("console.log('ready'); setInterval(()=>{},1000)");
  const exited = once(child, 'exit');

  try {
    await once(child.stdout!, 'data');
    fs.writeFileSync(pidFile, `${child.pid}\n`);
    globalThis.fetch = async () => {
      if (fs.existsSync(pidFile)) {
        const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
        if (isPidAlive(pid)) {
          return Response.json({ status: 'ok', device: 'cpu' });
        }
      }
      throw new Error('offline');
    };

    // Switching to cuda fails startup -> config rolls back to cpu and recovery restarts on cpu
    await assert.rejects(updateVoiceServiceDevice('kokoro', 'cuda'), /exited during startup/);
    const afterRollback = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    assert.equal(afterRollback.servers.kokoro.device, 'cpu', 'Failed device restart must roll back config to previous device');
    assert.equal(afterRollback.servers.whisper.model, 'base.en', 'Sibling service entry must be preserved');

    // Stop recovery child cleanly
    const stopRecovery = await stopVoiceService('kokoro');
    assert.equal(stopRecovery.success, true);

    // updateVoiceServiceTarget refuses to persist 'remote' if stopping local child fails
    const stubborn = spawnManagedKokoroFixture("console.log('ready'); setInterval(()=>{},1000)");
    const stubbornExited = once(stubborn, 'exit');
    const origKill = process.kill;
    try {
      await once(stubborn.stdout!, 'data');
      fs.writeFileSync(pidFile, `${stubborn.pid}\n`);
      process.kill = (pid, sig) => {
        if (Math.abs(pid) === stubborn.pid && sig !== 0) {
          throw Object.assign(new Error('Cannot stop stubborn process'), { code: 'EPERM' });
        }
        return origKill(pid, sig);
      };
      await assert.rejects(
        updateVoiceServiceTarget('kokoro', 'remote', 'http://127.0.0.1:9882'),
        /Cannot stop stubborn process/,
      );
      const unchanged = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      assert.notEqual(unchanged.servers.kokoro.target, 'remote', 'Target must not persist remote when stop fails');
    } finally {
      process.kill = origKill;
      stubborn.kill('SIGKILL');
      await stubbornExited;
    }
  } finally {
    child.kill('SIGKILL');
    await exited;
    fs.rmSync(pidFile, { force: true });
    globalThis.fetch = originalFetch;
  }
});
