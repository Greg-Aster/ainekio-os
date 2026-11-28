import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { audit } from './audit.js';
import { getLockOwnerPid } from './locks.js';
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
    if (fs.statSync(filePath).size >= MAX_AGENT_LOG_BYTES) {
      fs.renameSync(filePath, `${filePath}.1`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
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

    const bootstrapPath = resolveAgentBootstrapPath();
    const agentPath = resolveAgentExecutablePath(agentName);
    if (!agentPath) {
      return failedStart(agentName, source, 'Agent file not found');
    }
    if (useBootstrap && !fs.existsSync(bootstrapPath)) {
      return failedStart(agentName, source, 'Agent bootstrap not found');
    }

    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      NODE_PATH: buildAgentNodePath(),
    };
    if (options.triggerUsername) {
      env.MH_TRIGGER_USERNAME = options.triggerUsername;
    }

    const commandArgs = useBootstrap ? [bootstrapPath, agentName, ...args] : [agentPath, ...args];
    let stdoutFd: number | undefined;
    let stderrFd: number | undefined;
    let child: ReturnType<typeof spawn>;
    try {
      if (detached) {
        const logDir = path.join(systemPaths.logs, 'run', 'agents');
        fs.mkdirSync(logDir, { recursive: true });
        const stdoutPath = path.join(logDir, `${agentName}.log`);
        const stderrPath = path.join(logDir, `${agentName}.error.log`);
        rotateOversizedLog(stdoutPath);
        rotateOversizedLog(stderrPath);
        stdoutFd = fs.openSync(stdoutPath, 'a');
        stderrFd = fs.openSync(stderrPath, 'a');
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
    const pid = child.pid;
    if (!pid) {
      return failedStart(agentName, source, 'Failed to spawn process');
    }

    registerAgent(agentName, pid);
    audit({
      level: 'info',
      category: 'system',
      event: 'agent_started',
      details: { agent: agentName, pid, args, source },
      actor,
    });

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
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
      stdoutChunks.push(text);
      if (options.readyPattern?.test(text)) {
        finishImmediate?.({ type: 'running' });
      }
      console.log(`[Agent: ${agentName}] ${text.trim()}`);
    });
    child.stderr?.on('data', (text: string) => {
      stderrChunks.push(text);
      console.error(`[Agent: ${agentName}] ${text.trim()}`);
    });

    child.once('close', (code: number | null) => {
      closeCode = code;
      const stderr = collectAgentOutput(stderrChunks);
      const stdout = collectAgentOutput(stdoutChunks);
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
      const stderr = collectAgentOutput(stderrChunks);
      const stdout = collectAgentOutput(stdoutChunks);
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
      const stderr = collectAgentOutput(stderrChunks);
      const stdout = collectAgentOutput(stdoutChunks);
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
