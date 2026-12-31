/**
 * Cloudflare Tunnel Management
 *
 * Manages the Cloudflare tunnel process lifecycle and configuration.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { systemPaths } from '../storage/path-builder.js';
import {
  activateTunnelExposure,
  deactivateTunnelExposure,
  getTunnelExposureState,
  parseTunnelEndpoint,
  type TunnelExposureState,
} from './cloudflare-exposure.js';

const CLOUDFLARE_CONFIG_PATH = path.join(systemPaths.etc, 'cloudflare.json');
const TUNNEL_PID_FILE = path.join(systemPaths.logs, 'run', 'cloudflare-tunnel.pid');
const TUNNEL_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const CLOUDFLARED_CANDIDATE_PATHS = [
  '/usr/local/bin/cloudflared',
  '/usr/bin/cloudflared',
  '/opt/homebrew/bin/cloudflared', // macOS Homebrew
] as const;

export interface CloudflareConfig {
  enabled: boolean;
  tunnelName: string;
  hostname: string;
  autoStart: boolean;
}

let tunnelProcess: ChildProcess | null = null;
let lifecycleQueue: Promise<unknown> = Promise.resolve();

function runSerialized<T>(operation: () => Promise<T> | T): Promise<T> {
  const next = lifecycleQueue.then(operation, operation);
  lifecycleQueue = next.then(() => undefined, () => undefined);
  return next;
}

function defaultCloudflareConfig(): CloudflareConfig {
  return {
    enabled: false,
    tunnelName: 'metahuman',
    hostname: '',
    autoStart: false,
  };
}

export function isValidTunnelName(tunnelName: unknown): tunnelName is string {
  return typeof tunnelName === 'string' && TUNNEL_NAME_PATTERN.test(tunnelName);
}

function normalizeConfiguredHostname(hostname: unknown): string {
  if (typeof hostname !== 'string') return '';
  const trimmed = hostname.trim();
  if (!trimmed) return '';
  try {
    return parseTunnelEndpoint(trimmed).hostname;
  } catch {
    return trimmed;
  }
}

function readExistingConfigStrict(): Record<string, unknown> {
  let raw: string;
  try {
    raw = fs.readFileSync(CLOUDFLARE_CONFIG_PATH, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {};
    }
    throw error;
  }

  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Cloudflare config file must contain a JSON object');
  }
  return parsed as Record<string, unknown>;
}

/**
 * Load Cloudflare tunnel configuration
 */
export function loadCloudflareConfig(): CloudflareConfig {
  const defaults = defaultCloudflareConfig();

  try {
    const existing = readExistingConfigStrict();
    const merged = { ...defaults, ...existing } as Record<string, unknown>;
    return {
      enabled: merged.enabled === true,
      tunnelName: typeof merged.tunnelName === 'string' ? merged.tunnelName : defaults.tunnelName,
      hostname: normalizeConfiguredHostname(merged.hostname),
      autoStart: merged.autoStart === true,
    };
  } catch (error) {
    console.error('[cloudflare] Failed to load config:', error);
  }

  return defaults;
}

/**
 * Save Cloudflare tunnel configuration atomically. Fails closed if the
 * existing config file is corrupt instead of clobbering it with defaults.
 */
export function saveCloudflareConfig(config: Partial<CloudflareConfig>): void {
  let tmpPath: string | null = null;
  try {
    const defaults = defaultCloudflareConfig();
    const existing = readExistingConfigStrict();
    const updated: Record<string, unknown> = { ...defaults, ...existing, ...config };

    if (config.hostname !== undefined) {
      const trimmed = typeof config.hostname === 'string' ? config.hostname.trim() : '';
      updated.hostname = trimmed ? parseTunnelEndpoint(trimmed).hostname : '';
    } else if (typeof updated.hostname === 'string' && updated.hostname.trim()) {
      updated.hostname = normalizeConfiguredHostname(updated.hostname);
    }

    if (config.tunnelName !== undefined) {
      if (!isValidTunnelName(config.tunnelName)) {
        throw new Error(`Invalid Cloudflare tunnel name: ${String(config.tunnelName)}`);
      }
      updated.tunnelName = config.tunnelName;
    }

    const dir = path.dirname(CLOUDFLARE_CONFIG_PATH);
    fs.mkdirSync(dir, { recursive: true });
    tmpPath = `${CLOUDFLARE_CONFIG_PATH}.tmp.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpPath, CLOUDFLARE_CONFIG_PATH);
    tmpPath = null;
  } catch (error) {
    if (tmpPath) {
      try { fs.unlinkSync(tmpPath); } catch {}
    }
    console.error('[cloudflare] Failed to save config:', error);
    throw error;
  }
}

/**
 * Resolve the executable cloudflared binary from trusted installation paths.
 */
export function resolveCloudflaredBinary(): string | null {
  for (const binPath of CLOUDFLARED_CANDIDATE_PATHS) {
    if (!fs.existsSync(binPath)) continue;
    try {
      const stats = fs.statSync(binPath);
      if (!stats.isFile()) continue;
      fs.accessSync(binPath, fs.constants.X_OK);
      return binPath;
    } catch {
      // Candidate is unreadable or not executable; keep checking
    }
  }

  return null;
}

/**
 * Check if cloudflared is installed
 */
export function isCloudflaredInstalled(): boolean {
  return resolveCloudflaredBinary() !== null;
}

function readTunnelPidFile(): { exists: boolean; pid: number | null } {
  let raw: string;
  try {
    raw = fs.readFileSync(TUNNEL_PID_FILE, 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false, pid: null };
    }
    throw error;
  }

  if (!/^\d+$/.test(raw)) {
    return { exists: true, pid: null };
  }

  const pid = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    return { exists: true, pid: null };
  }

  return { exists: true, pid };
}

function unlinkPidFileIfPresent(): void {
  try {
    fs.unlinkSync(TUNNEL_PID_FILE);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw error;
    }
  }
}

function isCloudflaredTunnelCommand(parts: string[]): boolean {
  return parts.some(part => part.endsWith('/cloudflared') || part === 'cloudflared')
    && parts.includes('tunnel')
    && parts.includes('run');
}

function isOwnedTunnelProcess(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }

  if (process.platform === 'linux') {
    try {
      const command = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean);
      return isCloudflaredTunnelCommand(command);
    } catch {
      return false;
    }
  }

  try {
    const output = execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2000,
    }).trim();
    if (!output) return false;
    return isCloudflaredTunnelCommand(output.split(/\s+/).filter(Boolean));
  } catch {
    return false;
  }
}

/**
 * Check if tunnel is currently running
 */
export function isTunnelRunning(): boolean {
  let sawDeadProcess = false;

  if (tunnelProcess) {
    if (
      tunnelProcess.exitCode === null
      && tunnelProcess.signalCode === null
      && tunnelProcess.pid
      && isOwnedTunnelProcess(tunnelProcess.pid)
    ) {
      return true;
    }
    tunnelProcess = null;
    sawDeadProcess = true;
  }

  // Check PID file
  try {
    const pidFile = readTunnelPidFile();
    if (pidFile.exists) {
      if (pidFile.pid !== null && isOwnedTunnelProcess(pidFile.pid)) {
        return true;
      }
      unlinkPidFileIfPresent();
      sawDeadProcess = true;
    }
  } catch (error) {
    console.error('[cloudflare] Error checking tunnel status:', error);
  }

  if (sawDeadProcess) {
    deactivateTunnelExposure();
  }

  return false;
}

function startTunnelUnlocked(): boolean {
  const binary = resolveCloudflaredBinary();
  if (!binary) {
    console.error('[cloudflare] cloudflared is not installed');
    return false;
  }

  const config = loadCloudflareConfig();

  let endpoint: { hostname: string; origin: string };
  try {
    endpoint = parseTunnelEndpoint(config.hostname);
  } catch (error) {
    console.error('[cloudflare] Invalid tunnel hostname:', error);
    return false;
  }

  if (!isValidTunnelName(config.tunnelName)) {
    console.error(`[cloudflare] Invalid tunnel name: ${config.tunnelName}`);
    return false;
  }

  if (isTunnelRunning()) {
    activateTunnelExposure(config.hostname);
    console.log('[cloudflare] Tunnel is already running');
    return true;
  }

  let spawned: ChildProcess | null = null;
  try {
    fs.mkdirSync(path.dirname(TUNNEL_PID_FILE), { recursive: true });
    console.log(`[cloudflare] Starting tunnel: ${config.tunnelName}`);

    spawned = spawn(binary, ['tunnel', 'run', config.tunnelName], {
      detached: true,
      stdio: 'ignore',
    });
    const child = spawned;

    child.on('error', (error) => {
      console.error('[cloudflare] Tunnel process error:', error);
      if (tunnelProcess === child) {
        tunnelProcess = null;
      }
      if (child.pid) {
        try {
          const current = readTunnelPidFile();
          if (current.pid === child.pid) {
            unlinkPidFileIfPresent();
          }
        } catch {
          // Ignore cleanup errors on async spawn error
        }
      }
      if (!isTunnelRunning()) {
        deactivateTunnelExposure();
      }
    });

    child.on('exit', () => {
      if (tunnelProcess === child) {
        tunnelProcess = null;
      }
      if (child.pid) {
        try {
          const current = readTunnelPidFile();
          if (current.pid === child.pid) {
            unlinkPidFileIfPresent();
          }
        } catch {
          // Ignore cleanup errors on process exit
        }
      }
      if (!isTunnelRunning()) {
        deactivateTunnelExposure();
      }
    });

    if (!child.pid) {
      return false;
    }

    fs.writeFileSync(TUNNEL_PID_FILE, `${child.pid}\n`, 'utf8');
    activateTunnelExposure(config.hostname);
    tunnelProcess = child;
    child.unref(); // Allow parent to exit independently

    console.log(`[cloudflare] Tunnel started with PID ${child.pid}`);
    console.log(`[cloudflare] Public URL: ${endpoint.origin}`);
    return true;
  } catch (error) {
    console.error('[cloudflare] Failed to start tunnel:', error);
    if (spawned?.pid) {
      try {
        process.kill(spawned.pid, 'SIGTERM');
      } catch {
        // Spawned child may already have exited
      }
      try {
        const current = readTunnelPidFile();
        if (current.pid === spawned.pid) {
          unlinkPidFileIfPresent();
        }
      } catch {
        // Ignore cleanup failure after spawn error
      }
    }
    if (tunnelProcess === spawned) {
      tunnelProcess = null;
    }
    return false;
  }
}

/**
 * Start the Cloudflare tunnel (serialized with stop/restart).
 * Manual start is decoupled from autoStart/enabled flags as long as
 * cloudflared is installed and tunnelName + hostname are valid.
 */
export function startTunnel(): Promise<boolean> {
  return runSerialized(() => startTunnelUnlocked());
}

async function terminateOwnedPid(pid: number, ownedChild: ChildProcess | null): Promise<void> {
  const isChildStillUnreaped = () =>
    ownedChild !== null
    && ownedChild.pid === pid
    && ownedChild.exitCode === null
    && ownedChild.signalCode === null;
  const isStillAlive = () => isOwnedTunnelProcess(pid) || isChildStillUnreaped();

  if (!isStillAlive()) return;
  for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
    if (isOwnedTunnelProcess(pid)) {
      try {
        process.kill(pid, signal);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
    const deadline = Date.now() + 5000;
    while (isStillAlive() && Date.now() < deadline) {
      await delay(25);
    }
    if (!isStillAlive()) break;
  }
  if (isStillAlive()) {
    throw new Error(`Tunnel process ${pid} has not stopped`);
  }
}

async function stopTunnelUnlocked(): Promise<boolean> {
  try {
    const activeChild = tunnelProcess;
    const pidFile = readTunnelPidFile();
    const pidsToStop = new Set<number>();

    if (pidFile.exists && pidFile.pid === null) {
      unlinkPidFileIfPresent();
    } else if (pidFile.pid !== null) {
      pidsToStop.add(pidFile.pid);
    }

    if (activeChild?.pid) {
      pidsToStop.add(activeChild.pid);
    }

    for (const pid of pidsToStop) {
      await terminateOwnedPid(pid, activeChild?.pid === pid ? activeChild : null);
    }

    const remainingPidFile = readTunnelPidFile();
    if (
      remainingPidFile.exists
      && (
        remainingPidFile.pid === null
        || pidsToStop.has(remainingPidFile.pid)
        || !isOwnedTunnelProcess(remainingPidFile.pid)
      )
    ) {
      unlinkPidFileIfPresent();
    }

    if (tunnelProcess && (!tunnelProcess.pid || pidsToStop.has(tunnelProcess.pid))) {
      tunnelProcess = null;
    }

    deactivateTunnelExposure();
    return true;
  } catch (error) {
    console.error('[cloudflare] Error stopping tunnel:', error);
    return false;
  }
}

/**
 * Stop the Cloudflare tunnel (serialized with start/restart).
 */
export function stopTunnel(): Promise<boolean> {
  return runSerialized(() => stopTunnelUnlocked());
}

/**
 * Restart the tunnel atomically within the lifecycle queue.
 */
export function restartTunnel(): Promise<boolean> {
  return runSerialized(async () => {
    if (!await stopTunnelUnlocked()) return false;
    return startTunnelUnlocked();
  });
}

/**
 * Get tunnel status
 */
export function getTunnelStatus(): {
  installed: boolean;
  running: boolean;
  enabled: boolean;
  hostname: string;
  pid?: number;
  exposure: TunnelExposureState;
} {
  const config = loadCloudflareConfig();
  const running = isTunnelRunning();

  let pid: number | undefined;
  if (running) {
    try {
      const pidFile = readTunnelPidFile();
      if (pidFile.pid !== null && isOwnedTunnelProcess(pidFile.pid)) {
        pid = pidFile.pid;
      }
    } catch (error) {
      console.error('[cloudflare] Failed to read tunnel PID file:', error);
    }
    if (pid === undefined && tunnelProcess?.pid && isOwnedTunnelProcess(tunnelProcess.pid)) {
      pid = tunnelProcess.pid;
    }
  }

  let endpoint: { hostname: string; origin: string } | undefined;
  if (config.hostname) {
    try {
      endpoint = parseTunnelEndpoint(config.hostname);
    } catch {
      endpoint = undefined;
    }
  }

  return {
    installed: isCloudflaredInstalled(),
    running,
    enabled: config.enabled,
    hostname: endpoint?.hostname ?? config.hostname,
    pid,
    exposure: getTunnelExposureState(endpoint),
  };
}

export function syncTunnelExposure(_enabled?: boolean): TunnelExposureState {
  const config = loadCloudflareConfig();
  if (isTunnelRunning()) {
    return activateTunnelExposure(config.hostname);
  }
  return deactivateTunnelExposure();
}

/**
 * Auto-start tunnel if enabled in config
 * Called by the full-system background-service launcher
 */
export function autoStartTunnel(): boolean {
  const config = loadCloudflareConfig();

  if (config.enabled === true && config.autoStart === true) {
    console.log('[cloudflare] Auto-starting tunnel...');
    return startTunnelUnlocked();
  }
  return true;
}
