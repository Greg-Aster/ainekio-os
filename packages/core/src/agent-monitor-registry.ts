import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { acquireLock } from './locks.js';
import { systemPaths } from './path-builder.js';
import type { AgentFailureEntry } from './agent-monitor-types.js';

const LOG_PREFIX = '[agent-monitor-registry]';
const REGISTRY_LOCK_NAME = 'agent-monitor-registry';
const REGISTRY_LOCK_WAIT_MS = 2_000;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

export interface AgentRegistry {
  [agentName: string]: {
    pid: number;
    pgid?: number;
    procStartTime?: string;
    startTime: string;
  };
}

interface AgentFailureRegistry {
  [agentName: string]: AgentFailureEntry;
}

interface LinuxProcInfo {
  state: string;
  pgid?: number;
  startTime: string;
}

const getRegistryPath = () => path.join(systemPaths.logs, 'agents', 'running.json');
const getFailureRegistryPath = () => path.join(systemPaths.logs, 'agents', 'failures.json');

function sleepSync(ms: number): void {
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function withRegistryLock<T>(operation: () => T): T {
  const deadline = Date.now() + REGISTRY_LOCK_WAIT_MS;
  while (true) {
    try {
      const lock = acquireLock(REGISTRY_LOCK_NAME, { exitOnSignal: false });
      try {
        return operation();
      } finally {
        lock.release();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && Date.now() < deadline) {
        sleepSync(15);
        continue;
      }
      throw error;
    }
  }
}

function ensureRegistryDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(dir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Agent registry directory is not a regular directory: ${dir}`);
  }
  fs.chmodSync(dir, 0o700);
}

function writeJsonAtomically(targetPath: string, payload: unknown): void {
  ensureRegistryDir(path.dirname(targetPath));
  const tmpPath = `${targetPath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { mode: 0o600 });
    fs.chmodSync(tmpPath, 0o600);
    fs.renameSync(tmpPath, targetPath);
  } finally {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
  }
}

function readLinuxProcInfo(pid: number): LinuxProcInfo | null {
  if (process.platform !== 'linux') return null;
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const closeParen = stat.lastIndexOf(')');
    if (closeParen === -1) return null;
    const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
    // /proc/<pid>/stat after ') ': [0]=state, [1]=ppid, [2]=pgrp, [19]=starttime
    if (fields.length < 20) return null;
    const pgid = Number(fields[2]);
    return {
      state: fields[0],
      pgid: Number.isInteger(pgid) && pgid > 1 ? pgid : undefined,
      startTime: fields[19],
    };
  } catch {
    return null;
  }
}

function readRegistryUnsafe(): AgentRegistry {
  const registryPath = getRegistryPath();
  if (!fs.existsSync(registryPath)) {
    return {};
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as AgentRegistry
      : {};
  } catch (error) {
    console.warn(`${LOG_PREFIX} Failed to read agent registry:`, (error as Error).message);
    return {};
  }
}

export function readRegistry(): AgentRegistry {
  return readRegistryUnsafe();
}

export function writeRegistry(registry: AgentRegistry): void {
  withRegistryLock(() => {
    writeJsonAtomically(getRegistryPath(), registry);
  });
}

function readFailureRegistryUnsafe(): AgentFailureRegistry {
  const registryPath = getFailureRegistryPath();
  if (!fs.existsSync(registryPath)) {
    return {};
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as AgentFailureRegistry
      : {};
  } catch (error) {
    console.warn(`${LOG_PREFIX} Failed to read agent failure registry:`, (error as Error).message);
    return {};
  }
}

export function recordAgentFailure(entry: Omit<AgentFailureEntry, 'timestamp'> & { timestamp?: string }): void {
  withRegistryLock(() => {
    const registry = readFailureRegistryUnsafe();
    registry[entry.agent] = {
      ...entry,
      timestamp: entry.timestamp ?? new Date().toISOString(),
    };
    writeJsonAtomically(getFailureRegistryPath(), registry);
  });
}

export function clearAgentFailure(agentName: string): void {
  withRegistryLock(() => {
    const registry = readFailureRegistryUnsafe();
    if (!Object.hasOwn(registry, agentName)) return;
    delete registry[agentName];
    writeJsonAtomically(getFailureRegistryPath(), registry);
  });
}

export function getAgentFailures(): AgentFailureEntry[] {
  return Object.values(readFailureRegistryUnsafe())
    .sort((a, b) => Date.parse(b.timestamp) - Date.parse(a.timestamp));
}

export function registerAgent(
  name: string,
  pid: number,
  options?: { pgid?: number; procStartTime?: string },
): void {
  const procInfo = readLinuxProcInfo(pid);
  const procStartTime = options?.procStartTime ?? procInfo?.startTime;
  // Record pgid only when the process is its own process group leader (detached service group).
  const candidatePgid = options?.pgid ?? (procInfo?.pgid === pid ? pid : undefined);
  const pgid = candidatePgid && candidatePgid === pid && candidatePgid > 1 ? candidatePgid : undefined;

  withRegistryLock(() => {
    const registry = readRegistryUnsafe();
    registry[name] = {
      pid,
      ...(pgid ? { pgid } : {}),
      ...(procStartTime ? { procStartTime } : {}),
      startTime: new Date().toISOString(),
    };
    writeJsonAtomically(getRegistryPath(), registry);

    const failures = readFailureRegistryUnsafe();
    if (Object.hasOwn(failures, name)) {
      delete failures[name];
      writeJsonAtomically(getFailureRegistryPath(), failures);
    }
  });
}

export function unregisterAgent(name: string, expectedPid?: number): void {
  withRegistryLock(() => {
    const registry = readRegistryUnsafe();
    if (!Object.hasOwn(registry, name)) return;
    if (expectedPid !== undefined && registry[name]?.pid !== expectedPid) {
      return;
    }
    delete registry[name];
    writeJsonAtomically(getRegistryPath(), registry);
  });
}

export function isProcessRunning(pid: number, expectedStartTime?: string): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EPERM') {
      return false;
    }
  }
  const procInfo = readLinuxProcInfo(pid);
  if (procInfo) {
    if (procInfo.state === 'Z' || procInfo.state === 'X' || procInfo.state === 'x') {
      return false;
    }
    if (expectedStartTime && procInfo.startTime !== expectedStartTime) {
      return false;
    }
  }
  return true;
}

export function isAgentRunning(name: string): boolean {
  const registry = readRegistryUnsafe();
  if (!Object.hasOwn(registry, name)) return false;
  const info = registry[name];
  if (!info) return false;
  return isProcessRunning(info.pid, info.procStartTime);
}

export function getRunningAgents(): Array<{ name: string; pid: number; startTime: string }> {
  const registry = readRegistryUnsafe();
  const running: Array<{ name: string; pid: number; startTime: string }> = [];

  for (const [name, info] of Object.entries(registry)) {
    if (isProcessRunning(info.pid, info.procStartTime)) {
      running.push({
        name,
        pid: info.pid,
        startTime: info.startTime,
      });
    }
  }

  return running;
}

/** Remove registry entries whose recorded process is no longer alive (locked atomic RMW). */
export function pruneDeadAgents(): string[] {
  return withRegistryLock(() => {
    const registry = readRegistryUnsafe();
    const pruned: string[] = [];

    for (const [name, info] of Object.entries(registry)) {
      if (!info || !isProcessRunning(info.pid, info.procStartTime)) {
        delete registry[name];
        pruned.push(name);
      }
    }

    if (pruned.length > 0) {
      writeJsonAtomically(getRegistryPath(), registry);
    }

    return pruned;
  });
}

function signalAgent(name: string, force = false): { success: boolean; message: string; pid?: number; procStartTime?: string } {
  const registry = readRegistryUnsafe();
  const info = Object.hasOwn(registry, name) ? registry[name] : undefined;

  if (!info) {
    return { success: false, message: `Agent '${name}' is not in the registry` };
  }

  if (!isProcessRunning(info.pid, info.procStartTime)) {
    unregisterAgent(name, info.pid);
    return { success: false, message: `Agent '${name}' is not running (cleaned up stale entry)` };
  }

  const signal: NodeJS.Signals = force ? 'SIGKILL' : 'SIGTERM';
  const ownPgid = readLinuxProcInfo(process.pid)?.pgid;
  const useProcessGroup = Boolean(
    info.pgid
    && info.pgid > 1
    && info.pgid === info.pid
    && info.pgid !== ownPgid,
  );

  try {
    if (useProcessGroup) {
      try {
        process.kill(-info.pgid!, signal);
      } catch (groupError) {
        if ((groupError as NodeJS.ErrnoException).code === 'ESRCH') {
          process.kill(info.pid, signal);
        } else {
          throw groupError;
        }
      }
    } else {
      process.kill(info.pid, signal);
    }
    return {
      success: true,
      message: `Sent ${signal} to ${name}`,
      pid: info.pid,
      procStartTime: info.procStartTime,
    };
  } catch (error) {
    return {
      success: false,
      message: `Failed to stop ${name}: ${(error as Error).message}`,
      pid: info.pid,
      procStartTime: info.procStartTime,
    };
  }
}

export async function stopAllAgents(force = false): Promise<{
  stopped: string[];
  failed: string[];
  total: number;
}> {
  const running = getRunningAgents();
  const stopped: string[] = [];
  const failed: string[] = [];

  for (const agent of running) {
    const result = await stopAgent(agent.name, force);
    if (result.success) {
      stopped.push(agent.name);
    } else {
      failed.push(agent.name);
    }
  }

  return {
    stopped,
    failed,
    total: running.length,
  };
}

/** A stop receipt reports termination of the recorded child, not just a sent signal. */
export async function stopAgent(name: string, force = false): Promise<{ success: boolean; message: string; pid?: number }> {
  const result = signalAgent(name, force);
  if (!result.success || !result.pid) return { success: result.success, message: result.message, pid: result.pid };
  const pid = result.pid;
  if (await waitForProcessExit(pid, 5000, result.procStartTime)) {
    unregisterAgent(name, pid);
    return { success: true, pid, message: `Agent '${name}' stopped` };
  }
  return { success: false, pid, message: `Agent '${name}' has not stopped` };
}

async function waitForProcessExit(pid: number, timeoutMs: number, expectedStartTime?: string): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessRunning(pid, expectedStartTime)) return true;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return !isProcessRunning(pid, expectedStartTime);
}
