import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ROOT, systemPaths } from '../storage/path-builder.js';
import { getAgentCatalogDefinition, sourceAgentId } from './agent-catalog-definitions.js';

declare const __METAHUMAN_AGENT_EXECUTABLES__: Record<string, string> | undefined;

const VALID_AGENT_NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

export interface ResolveAgentExecutableOptions {
  allowService?: boolean;
}

function compiledExecutables(): Record<string, string> | undefined {
  return typeof __METAHUMAN_AGENT_EXECUTABLES__ === 'undefined' ? undefined : __METAHUMAN_AGENT_EXECUTABLES__;
}

export function resolveAgentBootstrapPath(): string {
  const compiled = compiledExecutables();
  return compiled ? fileURLToPath(compiled.$bootstrap) : path.join(ROOT, 'packages/core/src/agents/agent-bootstrap.ts');
}

export function resolveAgentRunner(executable: string): string {
  return executable.endsWith('.mjs') ? process.execPath : resolveTsx();
}

function resolveTsx(): string {
  const executable = process.platform === 'win32' ? 'tsx.cmd' : 'tsx';
  const candidates = [
    path.join(ROOT, 'apps', 'site', 'node_modules', '.bin', executable),
    path.join(ROOT, 'node_modules', '.bin', executable),
  ];

  return candidates.find(candidate => fs.existsSync(candidate)) ?? 'tsx';
}

export function buildAgentNodePath(): string {
  return [
    path.join(ROOT, 'node_modules'),
    path.join(ROOT, 'packages/cli/node_modules'),
    path.join(ROOT, 'apps/site/node_modules'),
  ].join(':');
}

function resolveContainedBrainFile(candidate: string): string | null {
  const brainResolved = path.resolve(systemPaths.brain);
  const resolved = path.resolve(candidate);
  if (!resolved.startsWith(brainResolved + path.sep)) {
    return null;
  }
  if (!fs.existsSync(resolved)) {
    return null;
  }
  try {
    const brainReal = fs.realpathSync(brainResolved);
    const candidateReal = fs.realpathSync(resolved);
    if (!candidateReal.startsWith(brainReal + path.sep)) {
      return null;
    }
    const stat = fs.statSync(candidateReal);
    if (!stat.isFile()) {
      return null;
    }
    return resolved;
  } catch {
    return null;
  }
}

export function resolveAgentExecutablePath(
  agentName: string,
  options?: ResolveAgentExecutableOptions,
): string | null {
  if (typeof agentName !== 'string' || !VALID_AGENT_NAME_PATTERN.test(agentName)) {
    return null;
  }

  const definition = getAgentCatalogDefinition(agentName);
  if (options?.allowService === false && definition?.lifecycle === 'service') {
    return null;
  }

  const directoryName = sourceAgentId(agentName);
  if (!VALID_AGENT_NAME_PATTERN.test(directoryName)) {
    return null;
  }

  const compiled = compiledExecutables();
  if (compiled) {
    const executable = Object.hasOwn(compiled, agentName)
      ? compiled[agentName]
      : Object.hasOwn(compiled, directoryName)
        ? compiled[directoryName]
        : undefined;
    return executable ? fileURLToPath(executable) : null;
  }

  if (definition?.servicePath) {
    return resolveContainedBrainFile(path.join(systemPaths.brain, definition.servicePath));
  }

  const candidates = [
    path.join(systemPaths.brain, 'agents', directoryName, 'cli.ts'),
    path.join(systemPaths.brain, 'agents', directoryName, 'index.ts'),
  ];

  for (const candidate of candidates) {
    const contained = resolveContainedBrainFile(candidate);
    if (contained) return contained;
  }
  return null;
}
