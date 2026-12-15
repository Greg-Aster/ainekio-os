import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { ROOT } from '@metahuman/core/paths';

const MAX_FORWARDER_STDERR_BYTES = 4096;
const MAX_ACCESS_ENV_BYTES = 64 * 1024;
const STDERR_DRAIN_GRACE_MS = 50;
const ALLOWED_ACCESS_ENV_KEYS = new Set([
  'TUNNEL_SERVICE_TOKEN_ID',
  'TUNNEL_SERVICE_TOKEN_SECRET',
  'MH_ENVIRONMENT_ADAPTER_TOKEN',
  'AINEKIO_ENVIRONMENT_ADAPTER_TOKEN',
]);
const ALLOWED_FORWARDER_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'SSH_AUTH_SOCK',
  'LANG',
  'LC_ALL',
  'TERM',
  'TMPDIR',
  'TZ',
  'CUDA_VISIBLE_DEVICES',
  'LD_LIBRARY_PATH',
]);
const SSH_TARGET_PATTERN = /^[a-zA-Z0-9._-]+(?:@[a-zA-Z0-9._:-]+)?$/;

function buildForwarderChildEnv(credentials: Record<string, string>): NodeJS.ProcessEnv {
  const childEnv: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (ALLOWED_FORWARDER_ENV_KEYS.has(key) || key.startsWith('XDG_')) {
      childEnv[key] = value;
    }
  }
  for (const [key, value] of Object.entries(credentials)) {
    if (ALLOWED_ACCESS_ENV_KEYS.has(key)) {
      childEnv[key] = value;
    }
  }
  return childEnv;
}

export interface RemoteForwarder {
  signal: AbortSignal;
  failure: () => Error | undefined;
  detail: () => string | undefined;
  clearDetail: () => void;
  stop: () => Promise<void>;
}

function parsePort(value: unknown, label: string): number {
  if (
    typeof value === 'boolean'
    || value === null
    || value === undefined
    || (typeof value === 'string' && value.trim() === '')
  ) {
    throw new Error(`${label} must be an integer between 1 and 65535`);
  }
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`${label} must be an integer between 1 and 65535`);
  }
  return parsed;
}

function validateSshTarget(raw: unknown): string {
  const target = String(raw ?? '').trim();
  if (!target) {
    throw new Error('Configure the Environment Bridge SSH destination (user@host or SSH host alias)');
  }
  const atIndex = target.indexOf('@');
  const hostPart = atIndex >= 0 ? target.slice(atIndex + 1) : target;
  if (
    target.startsWith('-')
    || !hostPart
    || hostPart.startsWith('-')
    || !SSH_TARGET_PATTERN.test(target)
  ) {
    throw new Error('Invalid Environment Bridge SSH destination');
  }
  return target;
}

function validateCloudflareHostname(raw: unknown): string {
  const hostname = String(raw ?? '').trim();
  if (!hostname) {
    throw new Error('Configure the Environment Bridge Cloudflare hostname');
  }
  if (
    hostname.startsWith('-')
    || /[\s\x00-\x1f\x7f]/.test(hostname)
    || hostname.includes('..')
    || !/^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(hostname)
  ) {
    throw new Error('Invalid Environment Bridge Cloudflare hostname');
  }
  return hostname;
}

function readAccessCredentials(filePath: string): Record<string, string> {
  const lstat = fs.lstatSync(filePath);
  if (lstat.isSymbolicLink()) {
    throw new Error(`Environment Bridge access env file must not be a symbolic link: ${filePath}`);
  }
  if (!lstat.isFile()) {
    throw new Error(`Environment Bridge access env file must be a regular file: ${filePath}`);
  }
  if (lstat.size > MAX_ACCESS_ENV_BYTES) {
    throw new Error(`Environment Bridge access env file exceeds ${MAX_ACCESS_ENV_BYTES} bytes: ${filePath}`);
  }
  if (process.platform !== 'win32') {
    if ((lstat.mode & 0o077) !== 0) {
      throw new Error(`Environment Bridge access env file must be mode 0600 (no group/other permissions): ${filePath}`);
    }
    if (typeof process.getuid === 'function' && lstat.uid !== process.getuid()) {
      throw new Error(`Environment Bridge access env file must be owned by the current user: ${filePath}`);
    }
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(filePath, openFlags);
  try {
    const fdStats = fs.fstatSync(fd);
    if (!fdStats.isFile()) {
      throw new Error(`Environment Bridge access env file must be a regular file: ${filePath}`);
    }
    if (fdStats.size > MAX_ACCESS_ENV_BYTES) {
      throw new Error(`Environment Bridge access env file exceeds ${MAX_ACCESS_ENV_BYTES} bytes: ${filePath}`);
    }
    if (process.platform !== 'win32') {
      if ((fdStats.mode & 0o077) !== 0) {
        throw new Error(`Environment Bridge access env file must be mode 0600 (no group/other permissions): ${filePath}`);
      }
      if (typeof process.getuid === 'function' && fdStats.uid !== process.getuid()) {
        throw new Error(`Environment Bridge access env file must be owned by the current user: ${filePath}`);
      }
    }

    const buffer = Buffer.alloc(MAX_ACCESS_ENV_BYTES + 1);
    let totalRead = 0;
    while (totalRead <= MAX_ACCESS_ENV_BYTES) {
      const bytesRead = fs.readSync(fd, buffer, totalRead, buffer.length - totalRead, totalRead);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
    }
    if (totalRead > MAX_ACCESS_ENV_BYTES) {
      throw new Error(`Environment Bridge access env file exceeds ${MAX_ACCESS_ENV_BYTES} bytes: ${filePath}`);
    }

    const parsed = parseEnv(buffer.subarray(0, totalRead).toString('utf8'));
    const credentials: Record<string, string> = {};
    for (const key of ALLOWED_ACCESS_ENV_KEYS) {
      const value = parsed[key];
      if (typeof value === 'string') {
        credentials[key] = value;
      }
    }
    return credentials;
  } finally {
    fs.closeSync(fd);
  }
}

/** The bridge reconnect owner retains a live tunnel across WebSocket attempts. */
export function startRemoteForwarder(
  adapterUrl: string,
  signal: AbortSignal,
): RemoteForwarder {
  const controller = new AbortController();
  if (signal.aborted) {
    controller.abort();
    return {
      signal: controller.signal,
      failure: () => undefined,
      detail: () => undefined,
      clearDetail: () => {},
      stop: async () => {},
    };
  }

  const services = JSON.parse(fs.readFileSync(path.join(ROOT, 'etc/services.json'), 'utf8'));
  const service = services.services?.['environment-bridge'] ?? {};
  const endpoint = new URL(adapterUrl);
  const transport = service.transport ?? 'cloudflare';
  let command: string;
  let args: string[];
  let credentials: Record<string, string> = {};

  if (transport === 'online') {
    const isLoopback = endpoint.hostname === '127.0.0.1' || endpoint.hostname === 'localhost' || endpoint.hostname === '[::1]';
    if (
      (endpoint.protocol !== 'wss:' && !(endpoint.protocol === 'ws:' && isLoopback))
      || endpoint.username
      || endpoint.password
    ) {
      throw new Error('Online Body Control URL must use wss:// (without embedded credentials)');
    }
    if (process.env.MH_BODY_CONTROL_UPLINK_DISABLED === '1') {
      return {
        signal: controller.signal,
        failure: () => undefined,
        detail: () => undefined,
        clearDetail: () => {},
        stop: async () => {},
      };
    }
    const configuredLauncher = (process.env.MH_BODY_CONTROL_UPLINK_LAUNCHER ?? '').trim();
    const defaultLauncher = path.resolve(ROOT, '..', 'Ainekio', 'Master', 'start-cloud-uplink.sh');
    const launcherPath = configuredLauncher || defaultLauncher;
    if (!fs.existsSync(launcherPath)) {
      return {
        signal: controller.signal,
        failure: () => undefined,
        detail: () => undefined,
        clearDetail: () => {},
        stop: async () => {},
      };
    }
    const uplinkUrl = new URL('/uplink', endpoint).toString();
    const adapterToken = (process.env.MH_ENVIRONMENT_ADAPTER_TOKEN ?? '').trim();
    if (adapterToken) {
      credentials = {
        MH_ENVIRONMENT_ADAPTER_TOKEN: adapterToken,
        AINEKIO_ENVIRONMENT_ADAPTER_TOKEN: adapterToken,
      };
    }
    command = launcherPath;
    args = ['--uplink-url', uplinkUrl];
  } else {
    if (
      endpoint.protocol !== 'ws:'
      || endpoint.hostname !== '127.0.0.1'
      || !endpoint.port
      || endpoint.username
      || endpoint.password
    ) {
      throw new Error('Remote Adapter URL must use ws://127.0.0.1:PORT/environment for remote forwarding');
    }
    const localPort = parsePort(endpoint.port, 'Remote Adapter URL port');
    if (transport === 'ssh') {
      const target = validateSshTarget(service.sshTarget);
      const rawGatewayPort = service.sshGatewayPort === undefined ? 8790 : service.sshGatewayPort;
      const gatewayPort = parsePort(rawGatewayPort, 'Environment Bridge SSH gateway port');
      command = 'ssh';
      args = [
        '-N', '-T',
        '-o', 'BatchMode=yes',
        '-o', 'StrictHostKeyChecking=yes',
        '-o', 'ClearAllForwardings=yes',
        '-o', 'ForwardAgent=no',
        '-o', 'PermitLocalCommand=no',
        '-o', 'ExitOnForwardFailure=yes',
        '-o', 'ConnectTimeout=10',
        '-o', 'ServerAliveInterval=15',
        '-o', 'ServerAliveCountMax=3',
        '-L', `127.0.0.1:${localPort}:127.0.0.1:${gatewayPort}`,
        '--', target,
      ];
    } else if (transport === 'cloudflare') {
      const hostname = validateCloudflareHostname(service.cloudflareHostname);
      const accessEnvFile = String(service.accessEnvFile ?? '').trim();
      credentials = accessEnvFile ? readAccessCredentials(accessEnvFile) : {};
      command = path.join(ROOT, 'bin/connect-environment');
      args = [hostname, String(localPort)];
    } else {
      throw new Error(`Unknown remote bridge transport: ${transport}`);
    }
  }

  const useProcessGroup = process.platform !== 'win32';
  const child = spawn(command, args, {
    env: buildForwarderChildEnv(credentials),
    stdio: ['ignore', 'pipe', 'pipe'],
    detached: useProcessGroup,
  });
  child.stdout?.resume();
  let stderrTail = '';
  child.stderr?.on('data', (chunk: Buffer | string) => {
    stderrTail += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (stderrTail.length > MAX_FORWARDER_STDERR_BYTES) {
      stderrTail = stderrTail.slice(-MAX_FORWARDER_STDERR_BYTES);
    }
  });
  const detail = () => stderrTail
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .at(-1);

  const signalChild = (sig: NodeJS.Signals) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (useProcessGroup && child.pid) {
      try {
        process.kill(-child.pid, sig);
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      }
    }
    try {
      child.kill(sig);
    } catch {
      // Child may have already exited
    }
  };

  const destroyStreams = () => {
    try { child.stdout?.destroy(); } catch {}
    try { child.stderr?.destroy(); } catch {}
  };

  let forwarderError: Error | undefined;
  let drainTimer: ReturnType<typeof setTimeout> | undefined;
  const exited = new Promise<void>(resolve => {
    let settled = false;
    let exitFinalized = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (drainTimer) {
        clearTimeout(drainTimer);
        drainTimer = undefined;
      }
      destroyStreams();
      resolve();
    };
    child.once('error', error => {
      forwarderError = error;
      controller.abort();
      finish();
    });
    child.once('exit', (code, exitSignal) => {
      const finalizeExit = () => {
        if (exitFinalized) return;
        exitFinalized = true;
        if (!controller.signal.aborted) {
          const reason = detail();
          forwarderError = new Error(reason
            ? `${transport} forwarder exited (${exitSignal ?? code}): ${reason}`
            : `${transport} forwarder exited (${exitSignal ?? code})`);
          controller.abort();
        }
        finish();
      };

      if (controller.signal.aborted || !child.stderr || child.stderr.readableEnded || child.stderr.destroyed) {
        finalizeExit();
        return;
      }

      child.stderr.once('end', finalizeExit);
      child.stderr.once('close', finalizeExit);
      drainTimer = setTimeout(finalizeExit, STDERR_DRAIN_GRACE_MS);
      drainTimer.unref?.();
    });
  });

  const stopChild = () => signalChild('SIGTERM');
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });

  return {
    signal: controller.signal,
    failure: () => forwarderError,
    detail,
    clearDetail: () => { stderrTail = ''; },
    async stop() {
      signal.removeEventListener('abort', abort);
      controller.abort();
      stopChild();
      if (child.exitCode !== null || child.signalCode !== null) {
        destroyStreams();
      }
      const killTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          signalChild('SIGKILL');
        }
      }, 3_000);
      killTimer.unref?.();
      try {
        await exited;
      } finally {
        clearTimeout(killTimer);
        destroyStreams();
      }
    },
  };
}
