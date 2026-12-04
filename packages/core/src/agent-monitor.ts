/**
 * Agent Monitor - Track and monitor running agents
 * Provides live lifecycle status and controls
 */

import { getAgentCatalogSnapshot, type AgentCatalogSnapshot } from './agent-catalog.js';
import { getLockOwnerPid } from './locks.js';
import { getQueueManager } from './queue/unified-queue-manager.js';
import { queryAuditLog } from './audit.js';
import { readAgentWorkStats } from './queue/queue-persister.js';
import {
  bootEntryForDescriptor,
  buildAgentDescriptor,
  defaultAgentCatalogEntry,
  DESCRIPTORS,
  ENVIRONMENT_BRIDGE_FIELDS,
  hasRunnableAgentSource,
  readAgentMonitorConfig,
  SERVICE_LIFECYCLE_FIELDS,
  updateEnvironmentBridgeVariable,
  writeServiceConfig,
} from './agent-monitor-descriptors.js';
import {
  getAgentFailures,
  isProcessRunning,
  readRegistry,
} from './agent-monitor-registry.js';
import {
  getEnvironmentActionSubscriberCount,
  getEnvironmentBridgeDiagnosticsSnapshot,
  summarizeEnvironmentBridgeState,
} from './environment-interface/index.js';
import type {
  AgentDataPanel,
  AgentDescriptor,
  AgentError,
  AgentFailureEntry,
  AgentLog,
  AgentMonitorCard,
  AgentMonitorSnapshot,
  AgentStatus,
  AgentVariableDescriptor,
  AgentCatalogEntry,
  AgentMonitorConfig,
} from './agent-monitor-types.js';

export {
  clearAgentFailure,
  getAgentFailures,
  getRunningAgents,
  isAgentRunning,
  pruneDeadAgents,
  recordAgentFailure,
  registerAgent,
  stopAgent,
  stopAllAgents,
  unregisterAgent,
} from './agent-monitor-registry.js';

export type {
  AgentBootEntry,
  AgentDataPanel,
  AgentDescriptor,
  AgentError,
  AgentFailureEntry,
  AgentKind,
  AgentLog,
  AgentMonitorCard,
  AgentMonitorSnapshot,
  AgentStatus,
  AgentVariableApplyMode,
  AgentVariableDescriptor,
  AgentVariableType,
} from './agent-monitor-types.js';

function monitorCardForAgent(name: string, descriptor: AgentDescriptor, status?: AgentStatus): AgentMonitorCard {
  return {
    name,
    displayName: descriptor.name,
    description: descriptor.description,
    kind: descriptor.kind,
    status: status?.status ?? 'stopped',
    pid: status?.pid,
    uptime: status?.uptime,
    startedAt: status?.startedAt,
    lastActivity: status?.lastActivity,
    errors: status?.errors ?? [],
  };
}

function monitorCardForFailure(failure: AgentFailureEntry, descriptor: AgentDescriptor): AgentMonitorCard {
  return {
    name: failure.agent,
    displayName: descriptor.name,
    description: descriptor.description,
    kind: descriptor.kind,
    status: 'error',
    pid: failure.pid,
    lastActivity: failure.timestamp,
    errors: [failure.error, failure.stderr].filter(Boolean) as string[],
  };
}

function errorFromFailure(failure: AgentFailureEntry): AgentError {
  return {
    timestamp: failure.timestamp,
    agent: failure.agent,
    message: failure.error,
    source: failure.source,
    pid: failure.pid,
    exitCode: failure.exitCode,
    stderr: failure.stderr,
    stdout: failure.stdout,
  };
}

function environmentBridgeReadiness(
  lifecycle: AgentMonitorCard['status'],
  descriptor: AgentDescriptor,
  errors: string[] = [],
): Pick<AgentDataPanel, 'readiness' | 'dependencyHealth' | 'latestTask'> {
  const summary = summarizeEnvironmentBridgeState();
  const activeSessions = summary.sessions.filter(session => session.status === 'connected');
  const streamCount = getEnvironmentActionSubscriberCount();
  const tokenConfigured = Boolean(process.env.MH_ENVIRONMENT_BRIDGE_TOKEN?.trim());
  const adapterTokenConfigured = Boolean(process.env.MH_ENVIRONMENT_ADAPTER_TOKEN?.trim());

  if (lifecycle === 'error') {
    return {
      readiness: 'failed',
      dependencyHealth: 'failed',
      latestTask: errors.find(Boolean) || 'Robot Bridge failed.',
    };
  }

  if (lifecycle !== 'running') {
    return {
      readiness: 'not-ready',
      dependencyHealth: 'unavailable',
      latestTask: 'Environment Bridge agent is stopped.',
    };
  }

  if (!tokenConfigured || !adapterTokenConfigured) {
    return {
      readiness: 'not-ready',
      dependencyHealth: 'missing',
      latestTask: 'Configure both environment bridge tokens and restart MetaHuman OS.',
    };
  }

  if (!summary.enabled) {
    return {
      readiness: 'not-ready',
      dependencyHealth: 'configured',
      latestTask: 'Robot Bridge is disabled.',
    };
  }

  const connections = getEnvironmentBridgeDiagnosticsSnapshot().connections ?? [];
  if (connections.length && !connections.some(connection => connection.ready)) {
    return { readiness: 'not-ready', dependencyHealth: 'connecting',
      latestTask: connections.find(connection => connection.active && connection.error)?.error
        || connections.find(connection => connection.error)?.error
        || 'No Body Control bridge connection is ready.' };
  }

  if (activeSessions.length === 0) {
    return {
      readiness: 'not-ready',
      dependencyHealth: 'connecting',
      latestTask: 'Waiting for an environment adapter observation and action stream.',
    };
  }

  if (streamCount === 0) {
    return {
      readiness: 'not-ready',
      dependencyHealth: 'connecting',
      latestTask: `Received ${activeSessions.length} Body Control session(s); waiting for an action stream.`,
    };
  }

  return {
    readiness: 'ready',
    dependencyHealth: 'ok',
    latestTask: `${activeSessions.length} Body Control session(s) connected with ${streamCount} action stream(s).`
      + (connections.some(connection => connection.active && !connection.connected) ? ' No robot connected; Body Control capabilities remain available.' : ''),
  };
}

function dataPanelForAgent(card: AgentMonitorCard, descriptor: AgentDescriptor): AgentDataPanel {
  const bridgeStatus = (card.name === 'environment-bridge')
    ? environmentBridgeReadiness(card.status, descriptor, card.errors)
    : undefined;
  return {
    agentId: card.name,
    displayName: descriptor.name,
    description: descriptor.description,
    kind: descriptor.kind,
    lifecycle: card.status,
    pid: card.pid,
    uptime: card.uptime,
    readiness: bridgeStatus?.readiness ?? (card.status === 'running' ? 'ready' : card.status === 'error' ? 'failed' : 'unknown'),
    dependencyHealth: bridgeStatus?.dependencyHealth ?? (card.errors.length > 0 ? 'failed' : 'unknown'),
    latestTask: bridgeStatus?.latestTask,
    variables: descriptor.variables,
    errors: [],
    diagnostics: (card.name === 'environment-bridge')
      ? getEnvironmentBridgeDiagnosticsSnapshot()
      : undefined,
  };
}

function dataPanelForFailure(card: AgentMonitorCard, descriptor: AgentDescriptor, failure: AgentFailureEntry): AgentDataPanel {
  const bridgeStatus = (card.name === 'environment-bridge')
    ? environmentBridgeReadiness('error', descriptor, [failure.error, failure.stderr ?? ''])
    : undefined;
  return {
    agentId: card.name,
    displayName: descriptor.name,
    description: descriptor.description,
    kind: descriptor.kind,
    lifecycle: 'error',
    pid: card.pid,
    readiness: bridgeStatus?.readiness ?? 'failed',
    dependencyHealth: bridgeStatus?.dependencyHealth ?? 'failed',
    latestTask: bridgeStatus?.latestTask ?? failure.error,
    variables: descriptor.variables,
    errors: [errorFromFailure(failure)],
    diagnostics: (card.name === 'environment-bridge')
      ? getEnvironmentBridgeDiagnosticsSnapshot()
      : undefined,
  };
}

function isTrackableAgent(id: string): boolean {
  return Boolean(DESCRIPTORS[id]) || hasRunnableAgentSource(id);
}

function normalizedAgentIds(config: AgentMonitorConfig, catalog: AgentCatalogSnapshot): string[] {
  const registry = readRegistry();
  const failures = getAgentFailures();
  const catalogIds = new Set(catalog.agents.map(agent => agent.id));
  return [...new Set([
    ...Object.keys(DESCRIPTORS),
    ...catalogIds,
    ...Object.keys(config.agents ?? {}),
    ...Object.keys(config.services ?? {}),
    ...Object.keys(registry),
    ...failures.map(failure => failure.agent),
  ])]
    .filter(id => catalogIds.has(id) || isTrackableAgent(id))
    .sort((a, b) => a.localeCompare(b));
}

function configuredAgent(config: AgentMonitorConfig, id: string): AgentCatalogEntry | undefined {
  return config.services?.[id] ?? config.agents?.[id];
}

/**
 * Get the public runnable agents from the canonical Agent Catalog.
 * Internal worker source directories are deliberately not an execution menu.
 */
export function listAvailableAgents(): string[] {
  return getAgentCatalogSnapshot().agents
    .filter(agent => agent.canRun)
    .map(agent => agent.id)
    .sort();
}

/**
 * Read recent agent logs from audit trail
 */
export function getAgentLogs(agentName?: string, limit = 50): AgentLog[] {
  if (limit <= 0) return [];
  const knownAgents = new Set([
    ...Object.keys(DESCRIPTORS), ...Object.keys(readRegistry()).filter(isTrackableAgent),
    ...getAgentFailures().map(failure => failure.agent).filter(isTrackableAgent),
  ]);
  return queryAuditLog({ date: new Date().toISOString().slice(0, 10), limit, match: entry => {
    const agent = entry.details?.agent || entry.actor;
    return !!agent && (knownAgents.has(agent) || agent === 'agent' || /-service$/.test(agent))
      && (!agentName || agentName === agent);
  } }).entries.reverse().map(entry => ({
    timestamp: entry.timestamp,
    level: entry.level === 'error' || entry.level === 'critical' ? 'error' : entry.level === 'warn' ? 'warn' : 'info',
    message: entry.event || entry.message || '', agent: entry.details?.agent || entry.actor || 'unknown',
  }));
}

/** Exact outcomes from retained Coordinator receipts, independent of diagnostic logging. */
export function getAgentStats(agentName: string) {
  return readAgentWorkStats(agentName);
}

/**
 * Get current agent statuses (read-only; never mutates running.json)
 */
export function getAgentStatuses(): AgentStatus[] {
  const registry = readRegistry();
  const availableAgents = [...new Set([
    ...Object.keys(DESCRIPTORS),
    ...Object.keys(registry).filter(isTrackableAgent),
  ])];
  const statuses: AgentStatus[] = [];

  // Filter live entries in memory without mutating running.json on read
  const liveRegistry: Record<string, { pid: number; startTime: string; procStartTime?: string }> = {};
  for (const [name, info] of Object.entries(registry)) {
    if (isTrackableAgent(name) && isProcessRunning(info.pid, info.procStartTime)) {
      liveRegistry[name] = info;
    }
  }

  // Fallback to canonical lock owner for services started outside registry
  const readServiceLockPid = (name: string): number | undefined => {
    const candidateLockNames = name.endsWith('-service')
      ? [`service-${name.replace(/-service$/, '')}`, `agent-${name}`]
      : [`agent-${name}`];
    for (const lockName of candidateLockNames) {
      try {
        const pid = getLockOwnerPid(lockName);
        if (pid) return pid;
      } catch {
        // Ignore invalid lock names for non-standard identifiers.
      }
    }
    return undefined;
  };

  // Build status for each available agent
  for (const name of availableAgents) {
    let registryInfo = Object.hasOwn(liveRegistry, name) ? liveRegistry[name] : undefined;
    let status: AgentStatus['status'] = 'stopped';
    let uptime: number | undefined;
    let pid = registryInfo?.pid;
    const startedAt = registryInfo?.startTime;

    if (registryInfo && isProcessRunning(registryInfo.pid, registryInfo.procStartTime)) {
      status = 'running';
      const parsedStart = Date.parse(registryInfo.startTime);
      if (Number.isFinite(parsedStart)) {
        uptime = Math.max(0, Math.floor((Date.now() - parsedStart) / 1000));
      }
    } else if (!registryInfo) {
      const lockPid = readServiceLockPid(name);
      if (lockPid) {
        pid = lockPid;
        status = 'running';
      }
    }

    statuses.push({
      name,
      pid,
      status,
      startedAt,
      uptime,
      errors: [],
    });
  }

  return statuses;
}

export function getAgentMonitorSnapshot(): AgentMonitorSnapshot {
  const monitorConfig = readAgentMonitorConfig();
  const catalog = getAgentCatalogSnapshot();
  const catalogById = new Map(catalog.agents.map(agent => [agent.id, agent]));
  const statuses = getAgentStatuses();
  const statusByName = new Map(statuses.map(status => [status.name, status]));
  for (const task of getQueueManager().getAllTasks()) {
    if (task.state !== 'leased') continue;
    const monitorAgentId = typeof task.metadata?.monitorAgentId === 'string'
      ? task.metadata.monitorAgentId
      : typeof task.input?.agentId === 'string'
        ? task.input.agentId
        : undefined;
    if (!monitorAgentId) continue;
    const startedAt = task.startedAt || task.createdAt;
    const current = statusByName.get(monitorAgentId);
    if (current?.status === 'running' && (current.startedAt || '') >= startedAt) continue;
    statusByName.set(monitorAgentId, {
      name: monitorAgentId,
      status: 'running',
      startedAt,
      lastActivity: startedAt,
      uptime: Math.max(0, Math.floor((Date.now() - Date.parse(startedAt)) / 1_000)),
      errors: [],
    });
  }
  const failures = getAgentFailures();
  const failureByName = new Map(failures.map(failure => [failure.agent, failure]));
  const cards: AgentMonitorCard[] = [];
  const descriptors = new Map<string, AgentDescriptor>();

  for (const id of normalizedAgentIds(monitorConfig, catalog)) {
    const descriptor = buildAgentDescriptor(id, configuredAgent(monitorConfig, id), catalogById.get(id));
    descriptors.set(id, descriptor);
    cards.push(monitorCardForAgent(id, descriptor, statusByName.get(id)));
  }

  const runningAgents = cards
    .filter(card => card.status === 'running')
    .sort((a, b) => (b.startedAt ?? '').localeCompare(a.startedAt ?? ''));
  const recentFailures = failures
    .map(failure => {
      const descriptor = descriptors.get(failure.agent) ?? buildAgentDescriptor(failure.agent, configuredAgent(monitorConfig, failure.agent), catalogById.get(failure.agent));
      descriptors.set(failure.agent, descriptor);
      return monitorCardForFailure(failure, descriptor);
    })
    .filter(card => !runningAgents.some(agent => agent.name === card.name));
  const runningNames = new Set(runningAgents.map(card => card.name));
  const startableAgents = cards
    .filter(card => !runningNames.has(card.name))
    .map(card => descriptors.get(card.name)!)
    .filter(descriptor => descriptor.startable)
    .sort((a, b) => a.name.localeCompare(b.name));
  const bootAgents = [...descriptors.values()]
    .filter(descriptor => descriptor.bootEligible)
    .map(bootEntryForDescriptor)
    .sort((a, b) => a.displayName.localeCompare(b.displayName));

  const agentData: Record<string, AgentDataPanel> = {};
  for (const card of cards) {
    const descriptor = descriptors.get(card.name);
    if (descriptor) {
      const failure = failureByName.get(card.name);
      agentData[card.name] = failure && card.status !== 'running'
        ? dataPanelForFailure(monitorCardForFailure(failure, descriptor), descriptor, failure)
        : dataPanelForAgent(card, descriptor);
    }
  }

  for (const failure of failures) {
    if (agentData[failure.agent]) continue;
    const descriptor = descriptors.get(failure.agent) ?? buildAgentDescriptor(failure.agent, configuredAgent(monitorConfig, failure.agent), catalogById.get(failure.agent));
    const card = monitorCardForFailure(failure, descriptor);
    agentData[failure.agent] = dataPanelForFailure(card, descriptor, failure);
  }

  return {
    timestamp: new Date().toISOString(),
    catalog,
    runningAgents,
    recentFailures,
    startableAgents,
    bootAgents,
    agentData,
  };
}

function coerceAgentVariable(value: unknown, descriptor: AgentVariableDescriptor): string | number | boolean | string[] | null {
  if (descriptor.type === 'toggle') {
    return Boolean(value);
  }
  if (descriptor.type === 'select') {
    if (typeof value !== 'string') {
      throw new Error(`${descriptor.label} must be one of: ${(descriptor.options ?? []).join(', ')}`);
    }
    const text = value.trim();
    if (descriptor.options && !descriptor.options.includes(text)) {
      throw new Error(`${descriptor.label} must be one of: ${descriptor.options.join(', ')}`);
    }
    return text;
  }
  if (descriptor.type === 'port') {
    if (
      typeof value === 'boolean'
      || value === null
      || value === undefined
      || (typeof value === 'string' && value.trim() === '')
    ) {
      throw new Error(`${descriptor.label} must be an integer port between 1 and 65535`);
    }
    const parsed = typeof value === 'number' ? value : Number(value);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      throw new Error(`${descriptor.label} must be an integer port between 1 and 65535`);
    }
    return parsed;
  }
  if (descriptor.type === 'number') {
    if (
      typeof value === 'boolean'
      || value === null
      || value === undefined
      || (typeof value === 'string' && value.trim() === '')
      || (typeof value !== 'number' && typeof value !== 'string')
    ) {
      throw new Error(`${descriptor.label} must be a non-negative number`);
    }
    const parsed = typeof value === 'number' ? value : Number(value);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new Error(`${descriptor.label} must be a non-negative number`);
    }
    return Math.floor(parsed);
  }
  if (descriptor.type === 'multiselect') {
    return Array.isArray(value) ? value.map(item => String(item)) : [];
  }
  if (descriptor.type === 'url') {
    if (value !== null && value !== undefined && typeof value !== 'string') {
      throw new Error(`${descriptor.label} must be a ws:// or wss:// URL`);
    }
    const text = String(value ?? '').trim();
    if (text) {
      let parsedUrl: URL;
      try {
        parsedUrl = new URL(text);
      } catch {
        throw new Error(`${descriptor.label} must be a valid ws:// or wss:// URL`);
      }
      if (parsedUrl.protocol !== 'ws:' && parsedUrl.protocol !== 'wss:') {
        throw new Error(`${descriptor.label} must use ws:// or wss:// scheme`);
      }
    }
    return text;
  }
  if (descriptor.type === 'readonly' || descriptor.type === 'secretRef') {
    throw new Error(`${descriptor.label} cannot be edited here`);
  }
  return String(value ?? '').trim();
}

function findVariableDescriptor(agentName: string, key: string): AgentVariableDescriptor | undefined {
  const monitorConfig = readAgentMonitorConfig();
  const catalogItem = getAgentCatalogSnapshot().agents.find(agent => agent.id === agentName);
  const descriptor = buildAgentDescriptor(agentName, configuredAgent(monitorConfig, agentName), catalogItem);
  return descriptor.variables.find(variable => variable.key === key);
}

export function setAgentVariable(agentName: string, key: string, rawValue: unknown): AgentDataPanel {
  const variable = findVariableDescriptor(agentName, key);
  if (!variable || !variable.writable) {
    throw new Error(`Agent variable is not editable: ${agentName}.${key}`);
  }

  const value = coerceAgentVariable(rawValue, variable);

  if ((agentName === 'environment-bridge') && ENVIRONMENT_BRIDGE_FIELDS.has(key)) {
    updateEnvironmentBridgeVariable(key, value);
  } else {
    if (!SERVICE_LIFECYCLE_FIELDS.has(key)) {
      throw new Error(`Agent variable is not editable: ${agentName}.${key}`);
    }
    const config = readAgentMonitorConfig();
    const catalogItem = getAgentCatalogSnapshot().agents.find(agent => agent.id === agentName);
    const descriptor = buildAgentDescriptor(agentName, configuredAgent(config, agentName), catalogItem);
    if (descriptor.kind !== 'service' && descriptor.kind !== 'connection') {
      throw new Error(`Finite work is configured through Trigger Manager: ${agentName}`);
    }
    const agent = configuredAgent(config, agentName) ?? defaultAgentCatalogEntry(agentName, descriptor.kind);
    if (!agent) {
      throw new Error(`Service is not present in lifecycle config: ${agentName}`);
    }
    const serviceUpdates: Record<string, unknown> = { [key]: value };
    if (key === 'startOnSystemBoot' && value === true) {
      serviceUpdates.enabled = true;
    }
    config.services = {
      ...config.services,
      [agentName]: { ...agent, ...serviceUpdates },
    };
    writeServiceConfig(config);
  }

  const snapshot = getAgentMonitorSnapshot();
  const panel = snapshot.agentData[agentName];
  if (!panel) {
    throw new Error(`Agent data unavailable after update: ${agentName}`);
  }
  return panel;
}
