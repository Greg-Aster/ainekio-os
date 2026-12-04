import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { audit } from './audit.js';
import { acquireLock, getLockOwnerPid } from './locks.js';
import { ROOT, systemPaths } from './path-builder.js';
import {
  buildAgentNodePath,
  resolveAgentExecutablePath,
  resolveAgentRunner,
  resolveAgentBootstrapPath,
} from './agent-executable-resolver.js';
import {
  clearAgentFailure,
  isAgentRunning,
  recordAgentFailure,
  registerAgent,
  unregisterAgent,
} from './agent-monitor-registry.js';

export interface AgentStartResult {
  agent: string;
  started: boolean;
  success?: boolean;
  pid?: number;
  error?: string;
  exitCode?: number | null;
  stderr?: string;
  stdout?: string;
  completed?: boolean;
  alreadyRunning?: boolean;
}

export interface StartAgentProcessOptions {
  actor?: string;
  source: string;
  args?: string[];
  triggerUsername?: string;
  useBootstrap?: boolean;
  waitForMs?: number;
  detached?: boolean;
  checkLock?: boolean;
  readyPattern?: RegExp;
}

const VALID_AGENT_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_CAPTURED_OUTPUT_CHARS = 512 * 1024;
const DETACHED_CRASH_TAIL_BYTES = 64 * 1024;

const BASE_ALLOWED_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TERM',
  'COLORTERM',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TMPDIR',
  'TMP',
  'TEMP',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'XDG_RUNTIME_DIR',
  'SSH_AUTH_SOCK',
  'DISPLAY',
  'WAYLAND_DISPLAY',
  'DBUS_SESSION_BUS_ADDRESS',
  'NODE_ENV',
  'NODE_OPTIONS',
  'NODE_EXTRA_CA_CERTS',
  'SSL_CERT_FILE',
  'SSL_CERT_DIR',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'OLLAMA_HOST',
  'RUNPOD_DIRECT_SSH_USER',
  'RUNPOD_SSH_KEY_PATH',
  'MH_TRIGGER_USERNAME',
  'MH_TRIGGER_PROFILE',
  'MH_TASK_ID',
  'MH_TASK_CREATED_AT',
  'MH_TASK_PAYLOAD',
  'MH_SLEEP_RUNTIME_FILE',
  'MH_WORK_COORDINATOR_URL',
  'MH_ENVIRONMENT_CORE_URL',
  'MH_ENVIRONMENT_ADAPTER_URL',
  'MH_ENVIRONMENT_GRAPH',
  'MH_OLLAMA_HOST',
]);

const BRIDGE_ONLY_ENV_KEYS = new Set([
  'MH_ENVIRONMENT_BRIDGE_TOKEN',
  'MH_ENVIRONMENT_ADAPTER_TOKEN',
  'TUNNEL_SERVICE_TOKEN_ID',
  'TUNNEL_SERVICE_TOKEN_SECRET',
]);

const TERMINAL_ONLY_ENV_KEYS = new Set([
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
]);

function buildSanitizedAgentEnv(agentName: string, triggerUsername?: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (BASE_ALLOWED_ENV_KEYS.has(key)) {
      env[key] = value;
      continue;
    }
    if (key.startsWith('METAHUMAN_') && !/(SECRET|TOKEN|PASSWORD|KEY)/i.test(key)) {
      env[key] = value;
      continue;
    }
    if (agentName === 'environment-bridge' && BRIDGE_ONLY_ENV_KEYS.has(key)) {
      env[key] = value;
      continue;
    }
    if (agentName === 'terminal' && TERMINAL_ONLY_ENV_KEYS.has(key)) {
      env[key] = value;
    }
  }
  env.NODE_PATH = buildAgentNodePath();
  if (triggerUsername) {
    env.MH_TRIGGER_USERNAME = triggerUsername;
  }
  return env;
}

function appendBoundedOutput(chunks: string[], state: { total: number }, text: string): void {
  if (!text) return;
  chunks.push(text);
  state.total += text.length;
  while (state.total > MAX_CAPTURED_OUTPUT_CHARS && chunks.length > 1) {
    const removed = chunks.shift()!;
    state.total -= removed.length;
  }
  if (state.total > MAX_CAPTURED_OUTPUT_CHARS && chunks.length === 1) {
    chunks[0] = chunks[0].slice(chunks[0].length - MAX_CAPTURED_OUTPUT_CHARS);
    state.total = chunks[0].length;
  }
}

function readLogTailSince(filePath: string | undefined, startOffset: number): string | undefined {
  if (!filePath) return undefined;
  let fd: number | undefined;
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) return undefined;
    if (stat.size <= startOffset) return undefined;
    const readStart = Math.max(startOffset, stat.size - DETACHED_CRASH_TAIL_BYTES);
    const length = stat.size - readStart;
    if (length <= 0) return undefined;
    fd = fs.openSync(filePath, 'r');
    const buffer = Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buffer, 0, length, readStart);
    const text = buffer.subarray(0, bytesRead).toString('utf8').trim();
    return text || undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function collectAgentOutput(chunks: string[]): string | undefined {
  const text = chunks.join('').trim();
  if (!text) return undefined;
  return text;
}

function failedStart(
  agentName: string,
  source: string,
  error: string,
  details: Pick<AgentStartResult, 'pid' | 'exitCode' | 'stderr' | 'stdout'> = {},
): AgentStartResult {
  recordAgentFailure({
    agent: agentName,
    error,
    source,
    ...details,
  });
  return {
    agent: agentName,
    started: false,
    success: false,
    error,
    ...details,
  };
}

export function agentFailureMessage(agentName: string, code: number | null, output?: string): string {
  const trimmed = output?.trim()
  if (!trimmed) return `Agent ${agentName} exited with code ${code ?? 'unknown'}`
  const terminalSummary = trimmed
    .split(/\r?\n/)
    .reverse()
    .find(line => /^\[[^\]]+\]\s+(?:Failed|Fatal error):/.test(line.trim()))
    ?.trim()
  const detail = terminalSummary || trimmed
  return `Agent ${agentName} exited with code ${code ?? 'unknown'}: ${detail}`
}

const MAX_AGENT_LOG_BYTES = 5 * 1024 * 1024;

function rotateOversizedLog(filePath: string): void {
  try {
    const stat = fs.lstatSync(filePath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error(`Refusing to write to non-regular agent log file: ${filePath}`);
    }
    if (stat.size >= MAX_AGENT_LOG_BYTES) {
      const backupPath = `${filePath}.1`;
      try {
        if (fs.lstatSync(backupPath).isSymbolicLink()) {
          throw new Error(`Refusing to overwrite symlinked log backup: ${backupPath}`);
        }
      } catch (backupErr) {
        if ((backupErr as NodeJS.ErrnoException).code !== 'ENOENT') throw backupErr;
      }
      fs.renameSync(filePath, backupPath);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

function ensureAgentLogDir(logDir: string): void {
  fs.mkdirSync(logDir, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(logDir);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`Agent log directory is not a regular directory: ${logDir}`);
  }
  fs.chmodSync(logDir, 0o700);
}

function processLockName(agentName: string): string {
  if (agentName === 'maintenance-service') return 'service-maintenance';
  return `agent-${agentName}`;
}

/**
 * tsx spawns a child node process that acquires the service lock, so the lock
 * owner PID can be a direct descendant of the spawned wrapper PID.
 */
function isPidOrDescendant(candidatePid: number, ancestorPid: number): boolean {
  if (candidatePid === ancestorPid) return true;
  if (process.platform !== 'linux') return false;
  let current = candidatePid;
  for (let depth = 0; depth < 4; depth += 1) {
    try {
      const stat = fs.readFileSync(`/proc/${current}/stat`, 'utf8');
      const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const ppid = Number(rest[1]);
      if (!Number.isInteger(ppid) || ppid <= 1) return false;
      if (ppid === ancestorPid) return true;
      current = ppid;
    } catch {
      return false;
    }
  }
  return false;
}

export async function startAgentProcess(agentName: string, options: StartAgentProcessOptions): Promise<AgentStartResult> {
  const actor = options.actor ?? 'system';
  const source = options.source;
  const args = options.args ?? [];
  const detached = options.detached ?? true;
  const useBootstrap = options.useBootstrap ?? true;
  const waitForMs = options.waitForMs ?? 0;

  try {
    if (typeof agentName !== 'string' || /[/\\]|\.\./.test(agentName)) {
      return failedStart(String(agentName), source, 'Invalid agent name');
    }

    const bootstrapPath = resolveAgentBootstrapPath();
    const agentPath = resolveAgentExecutablePath(agentName);
    if (!agentPath) {
      return failedStart(agentName, source, 'Agent file not found');
    }
    if (!VALID_AGENT_NAME_PATTERN.test(agentName)) {
      return failedStart(agentName, source, 'Invalid agent name');
    }

    let startLock: ReturnType<typeof acquireLock>;
    try {
      startLock = acquireLock(`agent-start-${agentName}`, { exitOnSignal: false });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        return {
          agent: agentName,
          started: false,
          success: false,
          alreadyRunning: true,
          error: 'Agent startup is already in progress',
        };
      }
      throw error;
    }

    let child: ReturnType<typeof spawn>;
    let pid: number;
    let stdoutPath: string | undefined;
    let stderrPath: string | undefined;
    let stdoutStartOffset = 0;
    let stderrStartOffset = 0;

    try {
      if (isAgentRunning(agentName)) {
        return { agent: agentName, started: false, success: false, alreadyRunning: true };
      }

      const lockOwnerPid = options.checkLock ? getLockOwnerPid(processLockName(agentName)) : undefined;
      if (lockOwnerPid) {
        // Repair a missing/stale monitor registry from the service's own lock.
        registerAgent(agentName, lockOwnerPid);
        return {
          agent: agentName,
          started: false,
          success: false,
          alreadyRunning: true,
          pid: lockOwnerPid,
          error: 'Agent is already running',
        };
      }

      if (useBootstrap && !fs.existsSync(bootstrapPath)) {
        return failedStart(agentName, source, 'Agent bootstrap not found');
      }

      const env = buildSanitizedAgentEnv(agentName, options.triggerUsername);
      const commandArgs = useBootstrap ? [bootstrapPath, agentName, ...args] : [agentPath, ...args];
      let stdoutFd: number | undefined;
      let stderrFd: number | undefined;
      try {
        if (detached) {
          const logDir = path.join(systemPaths.logs, 'run', 'agents');
          ensureAgentLogDir(logDir);
          stdoutPath = path.join(logDir, `${agentName}.log`);
          stderrPath = path.join(logDir, `${agentName}.error.log`);
          rotateOversizedLog(stdoutPath);
          rotateOversizedLog(stderrPath);
          stdoutStartOffset = fs.existsSync(stdoutPath) ? fs.lstatSync(stdoutPath).size : 0;
          stderrStartOffset = fs.existsSync(stderrPath) ? fs.lstatSync(stderrPath).size : 0;
          stdoutFd = fs.openSync(stdoutPath, 'a', 0o600);
          try { fs.fchmodSync(stdoutFd, 0o600); } catch {}
          stderrFd = fs.openSync(stderrPath, 'a', 0o600);
          try { fs.fchmodSync(stderrFd, 0o600); } catch {}
        }
        child = spawn(resolveAgentRunner(commandArgs[0]), commandArgs, {
          // A detached service must never inherit pipes owned by a short-lived
          // CLI/API request. Durable files keep diagnostics without keeping the
          // launcher terminal alive or delivering EPIPE to the service later.
          stdio: detached ? ['ignore', stdoutFd!, stderrFd!] : ['ignore', 'pipe', 'pipe'],
          cwd: ROOT,
          detached,
          env,
        });
      } finally {
        if (stdoutFd !== undefined) fs.closeSync(stdoutFd);
        if (stderrFd !== undefined) fs.closeSync(stderrFd);
      }

      // Observe spawn errors before inspecting pid, including waitForMs=0 callers.
      child.once('error', error => {
        recordAgentFailure({ agent: agentName, error: error.message, source });
      });
      if (!child.pid) {
        return failedStart(agentName, source, 'Failed to spawn process');
      }
      pid = child.pid;

      registerAgent(agentName, pid, detached ? { pgid: pid } : undefined);
      audit({
        level: 'info',
        category: 'system',
        event: 'agent_started',
        details: { agent: agentName, pid, args, source },
        actor,
      });
    } finally {
      startLock.release();
    }

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const stdoutState = { total: 0 };
    const stderrState = { total: 0 };
    let closeCode: number | null = null;
    type ImmediateResult = { type: 'running' } | { type: 'error'; error: Error } | { type: 'closed' };
    let finishImmediate: ((result: ImmediateResult) => void) | undefined;
    const immediateResultPromise = waitForMs > 0
      ? new Promise<ImmediateResult>((resolve) => {
          let resolved = false;
          let timeout: NodeJS.Timeout | undefined;
          let lockPoll: NodeJS.Timeout | undefined;
          finishImmediate = (result) => {
            if (resolved) return;
            resolved = true;
            if (timeout) clearTimeout(timeout);
            if (lockPoll) clearInterval(lockPoll);
            resolve(result);
          };
          child.once('error', error => finishImmediate?.({ type: 'error', error }));
          child.once('close', () => finishImmediate?.({ type: 'closed' }));
          if (options.checkLock) {
            lockPoll = setInterval(() => {
              const lockOwner = getLockOwnerPid(processLockName(agentName));
              if (lockOwner && isPidOrDescendant(lockOwner, pid)) {
                finishImmediate?.({ type: 'running' });
              }
            }, 50);
            lockPoll.unref?.();
          }
          timeout = setTimeout(() => finishImmediate?.({ type: 'running' }), waitForMs);
          timeout.unref?.();
        })
      : undefined;

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (text: string) => {
      appendBoundedOutput(stdoutChunks, stdoutState, text);
      if (options.readyPattern?.test(text)) {
        finishImmediate?.({ type: 'running' });
      }
      console.log(`[Agent: ${agentName}] ${text.trim()}`);
    });
    child.stderr?.on('data', (text: string) => {
      appendBoundedOutput(stderrChunks, stderrState, text);
      console.error(`[Agent: ${agentName}] ${text.trim()}`);
    });

    const resolveCollectedOutput = () => ({
      stderr: collectAgentOutput(stderrChunks) ?? (detached ? readLogTailSince(stderrPath, stderrStartOffset) : undefined),
      stdout: collectAgentOutput(stdoutChunks) ?? (detached ? readLogTailSince(stdoutPath, stdoutStartOffset) : undefined),
    });

    child.once('close', (code: number | null) => {
      closeCode = code;
      const { stderr, stdout } = resolveCollectedOutput();
      audit({
        level: code === 0 ? 'info' : 'error',
        category: 'system',
        event: 'agent_stopped',
        details: { agent: agentName, exitCode: code, source },
        actor,
      });
      unregisterAgent(agentName, pid);
      if (code === 0) {
        clearAgentFailure(agentName);
      } else {
        recordAgentFailure({
          agent: agentName,
          pid,
          exitCode: code,
          error: agentFailureMessage(agentName, code, stderr),
          stderr,
          stdout,
          source,
        });
      }
    });

    const immediateResult = await immediateResultPromise;

    if (detached) {
      child.unref();
    }

    if (immediateResult?.type === 'error') {
      unregisterAgent(agentName, pid);
      const { stderr, stdout } = resolveCollectedOutput();
      recordAgentFailure({
        agent: agentName,
        pid,
        error: immediateResult.error.message,
        stderr,
        stdout,
        source,
      });
      return {
        agent: agentName,
        started: false,
        success: false,
        pid,
        error: immediateResult.error.message,
        stderr,
        stdout,
      };
    }

    if (immediateResult?.type === 'closed') {
      const { stderr, stdout } = resolveCollectedOutput();
      if (closeCode === 0) {
        return {
          agent: agentName,
          started: true,
          success: true,
          pid,
          completed: true,
          exitCode: closeCode,
          stderr,
          stdout,
        };
      }
      return {
        agent: agentName,
        started: false,
        success: false,
        pid,
        exitCode: closeCode,
        error: agentFailureMessage(agentName, closeCode, stderr),
        stderr,
        stdout,
      };
    }

    return { agent: agentName, started: true, success: true, pid };
  } catch (error) {
    return failedStart(
      agentName,
      source,
      error instanceof Error ? error.message : String(error),
    );
  }
}
