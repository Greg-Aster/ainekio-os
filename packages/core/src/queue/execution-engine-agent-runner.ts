/**
 * Pure agent process runner leaf for the queue execution engine.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { WorkOutcomeUnknownError, type QueuedTask } from './types.js';
import { isPersistentService } from './agent-work-catalog.js';
import { ROOT } from '../storage/paths.js';
import { systemPaths } from '../storage/path-builder.js';
import { canonicalAgentIdForSource } from '../agents/agent-catalog-definitions.js';
import {
  buildAgentNodePath,
  resolveAgentExecutablePath,
  resolveAgentRunner,
} from '../agents/agent-executable-resolver.js';
import { agentFailureMessage } from '../agents/agent-process-runner.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export const AGENT_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

const SAFE_AGENT_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LANGUAGE',
  'TERM',
  'COLORTERM',
  'TMPDIR',
  'TEMP',
  'TMP',
  'TZ',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'NODE_EXTRA_CA_CERTS',
  'NODE_OPTIONS',
  'NODE_TLS_REJECT_UNAUTHORIZED',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'no_proxy',
  'METAHUMAN_ROOT',
  'METAHUMAN_DATA_DIR',
  'PORT',
  'HOST',
  'DEPLOYMENT_MODE',
  'MH_WORK_COORDINATOR_URL',
  'MH_SLEEP_RUNTIME_FILE',
  'MH_ENVIRONMENT_SPEECH_SPOOL',
  'OLLAMA_MODELS',
  'DEBUG_GRAPH',
  'HIGH_SECURITY',
]);

const SAFE_AGENT_ENV_PREFIXES = ['LC_', 'SSL_'] as const;

export function isServiceAgent(agentId: string): boolean {
  const canonicalId = canonicalAgentIdForSource(agentId);
  if (isPersistentService(agentId) || isPersistentService(canonicalId)) return true;
  const servicesPath = path.join(systemPaths.etc, 'services.json');
  if (!fs.existsSync(servicesPath)) return false;
  try {
    const raw = JSON.parse(fs.readFileSync(servicesPath, 'utf8'));
    const services = raw?.services;
    if (services && typeof services === 'object' && !Array.isArray(services)) {
      return agentId in services || canonicalId in services;
    }
    return false;
  } catch {
    // Fail closed if services.json is unreadable so services cannot be misclassified as finite agents.
    return true;
  }
}

export function buildSanitizedAgentEnv(task: QueuedTask, sourceEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    if (
      SAFE_AGENT_ENV_KEYS.has(key)
      || SAFE_AGENT_ENV_PREFIXES.some(prefix => key.startsWith(prefix))
    ) {
      env[key] = value;
    }
  }
  env.NODE_PATH = buildAgentNodePath();
  env.MH_TRIGGER_USERNAME = task.username;
  env.MH_TASK_ID = task.id;
  env.MH_TASK_CREATED_AT = task.createdAt;
  env.MH_TASK_PAYLOAD = JSON.stringify(task.input);
  env.MH_GRAPH_WORK = JSON.stringify({
    id: task.id,
    username: task.username,
    handler: task.handler,
    attempt: task.attempt,
    maxAttempts: task.maxAttempts,
    priority: task.priority,
    durable: task.durable,
    originatingCognitiveMode: task.originatingCognitiveMode,
  });
  if (task.durable) {
    env.MH_PARENT_EXECUTION = JSON.stringify(task.durable);
  }
  return env;
}

export function runAgentProcess(
  task: QueuedTask,
  agentId: string,
  signal: AbortSignal,
  attachGraphExecution: (task: QueuedTask, executionId: string) => () => void,
): Promise<Record<string, any>> {
  if (!AGENT_ID_PATTERN.test(agentId) || isServiceAgent(agentId)) {
    return Promise.reject(new Error(`Agent ${agentId} cannot be executed as finite coordinator work`));
  }
  const fullPath = resolveAgentExecutablePath(agentId, { allowService: false });
  if (!fullPath) return Promise.reject(new Error(`No maintained executable for agent: ${agentId}`));
  if (signal.aborted) {
    return Promise.reject(new DOMException('Work cancelled', 'AbortError'));
  }
  return new Promise((resolve, reject) => {
    const args = Array.isArray(task.input.args)
      ? task.input.args.filter((value): value is string => typeof value === 'string')
      : [];
    const child = spawn(resolveAgentRunner(fullPath), [fullPath, ...args], {
      cwd: ROOT,
      env: buildSanitizedAgentEnv(task),
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const graphAttachments = new Map<string, () => void>();
    let graphAttachmentError: Error | undefined;
    let agentOutcome: Record<string, unknown> | undefined;
    let settled = false;
    child.on('message', (message: any) => {
      try {
        if (message?.type === 'mh:graph-release') {
          graphAttachments.get(message.requestId)?.();
          graphAttachments.delete(message.requestId);
        } else if (message?.type === 'mh:graph-attach') {
          graphAttachments.set(message.requestId, attachGraphExecution(task, message.executionId));
        } else if (message?.type === 'mh:agent-result' && isRecord(message.outcome)) {
          agentOutcome = message.outcome;
        }
      } catch (error) {
        graphAttachmentError = error instanceof Error ? error : new Error(String(error));
      }
    });
    let stdout = '';
    let stderr = '';
    const abort = () => {
      try { child.kill('SIGTERM'); } catch {}
    };
    const cleanup = (): Error | undefined => {
      signal.removeEventListener('abort', abort);
      for (const release of graphAttachments.values()) {
        try { release(); }
        catch (error) { graphAttachmentError = error instanceof Error ? error : new Error(String(error)); }
      }
      graphAttachments.clear();
      return graphAttachmentError;
    };
    signal.addEventListener('abort', abort, { once: true });
    if (signal.aborted) abort();
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', data => { stdout += data.toString(); });
    child.stderr?.on('data', data => { stderr += data.toString(); });
    child.on('error', error => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    });
    child.on('close', (code, exitSignal) => {
      if (settled) return;
      settled = true;
      const attachmentError = cleanup();
      if (signal.aborted) {
        reject(new DOMException('Work cancelled', 'AbortError'));
      } else if (attachmentError) {
        reject(attachmentError);
      } else if (code === 0) {
        resolve({ stdout, stderr, ...(agentOutcome ? { outcome: agentOutcome } : {}) });
      } else if (exitSignal) {
        reject(new WorkOutcomeUnknownError(`Agent ${agentId} exited on ${exitSignal} without a terminal result`));
      } else {
        reject(new Error(agentFailureMessage(agentId, code, stderr || stdout)));
      }
    });
  });
}
