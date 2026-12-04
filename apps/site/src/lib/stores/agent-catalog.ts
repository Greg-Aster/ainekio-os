import { get, writable } from 'svelte/store';
import { apiEventSource, apiFetch, readJsonSafe } from '../client/api-config';
import type { EnvironmentBridgeDiagnosticsSnapshot } from '../client/environment-bridge-diagnostics-types';
import { isOwner } from '../../stores/security-policy';

type AgentCatalogLifecycle = 'scheduled-work' | 'workflow' | 'service';
type AgentCatalogOwner = 'trigger-manager' | 'robot-operator' | 'agent-monitor' | 'workflow' | 'available';
type AgentCatalogHealth = 'ready' | 'available' | 'missing-source' | 'disabled';
type AgentCatalogRisk = 'standard' | 'privileged' | 'destructive';

export interface AgentCatalogItem {
  id: string;
  sourceAgentId: string;
  displayName: string;
  description: string;
  lifecycle: AgentCatalogLifecycle;
  owner: AgentCatalogOwner;
  health: AgentCatalogHealth;
  risk: AgentCatalogRisk;
  installed: boolean;
  sourceReady: boolean;
  sourcePath?: string;
  triggerRegistered: boolean;
  serviceRegistered: boolean;
  enabled: boolean;
  triggerType?: 'interval' | 'time-of-day' | 'event' | 'activity' | 'manual';
  handler: string;
  usesLLM: boolean;
  priority: 'low' | 'normal' | 'high';
  parentIds: string[];
  tags: string[];
  canRegister: boolean;
  canUnregister: boolean;
  canRun: boolean;
  statusReason: string;
}

export interface AgentCatalogSnapshot {
  generatedAt: string;
  revision: number;
  scope: 'system';
  counts: {
    total: number;
    installed: number;
    triggerRegistered: number;
    services: number;
    available: number;
    missingSource: number;
    workflowChildren: number;
  };
  agents: AgentCatalogItem[];
}

export type MonitorAgentKind = 'service' | 'scheduled' | 'manual' | 'connection' | 'one-shot';
export type MonitorAgentStatus = 'running' | 'stopped' | 'error';
export type MonitorAgentVariableType = 'text' | 'number' | 'port' | 'url' | 'select' | 'multiselect' | 'toggle' | 'secretRef' | 'readonly';
export type MonitorAgentVariableApplyMode = 'live' | 'restart' | 'nextBoot' | 'readonly';

export interface MonitorAgentError {
  timestamp: string;
  agent: string;
  message: string;
  source?: string;
  pid?: number;
  exitCode?: number | null;
  stderr?: string;
  stdout?: string;
}

export interface MonitorAgentVariable {
  key: string;
  label: string;
  type: MonitorAgentVariableType;
  value: string | number | boolean | string[] | null;
  applyMode: MonitorAgentVariableApplyMode;
  writable: boolean;
  description?: string;
  options?: string[];
}

export interface MonitorAgentDescriptor {
  id: string;
  name: string;
  description: string;
  kind: MonitorAgentKind;
  startable: boolean;
  bootEligible: boolean;
  variables: MonitorAgentVariable[];
}

export interface MonitorAgentCard {
  name: string;
  displayName: string;
  description: string;
  kind: MonitorAgentKind;
  status: MonitorAgentStatus;
  pid?: number;
  uptime?: number;
  startedAt?: string;
  lastActivity?: string;
  errors: string[];
}

export interface MonitorAgentDataPanel {
  agentId: string;
  displayName: string;
  description: string;
  kind: MonitorAgentKind;
  lifecycle: MonitorAgentStatus;
  pid?: number;
  uptime?: number;
  readiness: 'ready' | 'not-ready' | 'failed' | 'unknown';
  dependencyHealth: 'ok' | 'configured' | 'connecting' | 'missing' | 'unavailable' | 'failed' | 'unknown';
  latestTask?: string;
  variables: MonitorAgentVariable[];
  errors: MonitorAgentError[];
  diagnostics?: EnvironmentBridgeDiagnosticsSnapshot;
}

export interface MonitorSnapshot {
  timestamp?: string;
  catalog: AgentCatalogSnapshot;
  runningAgents: MonitorAgentCard[];
  recentFailures: MonitorAgentCard[];
  startableAgents: MonitorAgentDescriptor[];
  agentData: Record<string, MonitorAgentDataPanel>;
}

export type MonitorConnectionState = 'idle' | 'loading' | 'ready' | 'reconnecting' | 'error';

export const agentCatalogSnapshot = writable<AgentCatalogSnapshot | null>(null);
export const catalogSnapshot = agentCatalogSnapshot;
export const agentCatalogError = writable<string | null>(null);
export const agentCatalogConnection = writable<MonitorConnectionState>('idle');

export const monitorSnapshot = writable<MonitorSnapshot | null>(null);
export const monitorError = agentCatalogError;
export const monitorConnection = agentCatalogConnection;

let users = 0;
let stream: EventSource | null = null;
let releaseOwnerSubscription: (() => void) | undefined;
let authProbeInFlight = false;

function eventSourceClosedState(): number {
  return typeof EventSource !== 'undefined' && typeof EventSource.CLOSED === 'number'
    ? EventSource.CLOSED
    : 2;
}

function detachStream(target: EventSource | null): void {
  if (!target) return;
  target.onopen = null;
  target.onmessage = null;
  target.onerror = null;
  target.close();
}

function resetStores(): void {
  agentCatalogSnapshot.set(null);
  monitorSnapshot.set(null);
  agentCatalogError.set(null);
  agentCatalogConnection.set('idle');
}

function closeAndResetStream(): void {
  detachStream(stream);
  stream = null;
  resetStores();
}

function notifyAuthFailure(path: string, status: number): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function' || typeof CustomEvent === 'undefined') {
    return;
  }
  window.dispatchEvent(new CustomEvent('mh:api-auth-failure', {
    detail: { path, status },
  }));
}

function probeSessionAfterClose(): void {
  if (authProbeInFlight || typeof apiFetch !== 'function') return;
  authProbeInFlight = true;
  void apiFetch('/api/auth/me', { cache: 'no-store' })
    .then(response => {
      if (response.status === 401) {
        notifyAuthFailure('/api/monitor/stream', 401);
        if (users > 0 && stream === null && get(isOwner)) {
          agentCatalogError.set('Authentication required for Agent Monitor stream.');
        }
      }
    })
    .catch(() => {
      // Closed stream error state already communicates reachability failure.
    })
    .finally(() => {
      authProbeInFlight = false;
    });
}

function openStream(): void {
  agentCatalogConnection.set('loading');
  let nextStream: EventSource;
  try {
    nextStream = apiEventSource('/api/monitor/stream');
  } catch (error) {
    agentCatalogError.set(error instanceof Error ? error.message : String(error));
    agentCatalogConnection.set('error');
    throw error;
  }

  stream = nextStream;
  nextStream.onopen = () => {
    if (stream !== nextStream) return;
    if (get(agentCatalogSnapshot) || get(monitorSnapshot)) {
      agentCatalogError.set(null);
      agentCatalogConnection.set('ready');
    }
  };
  nextStream.onmessage = event => {
    if (stream !== nextStream) return;
    try {
      const data = JSON.parse(event.data);
      if (data.type === 'error') throw new Error(data.error);
      if (data.type !== 'snapshot') return;
      if (!data.catalog) throw new Error('The monitor snapshot did not include the Agent Catalog');
      agentCatalogSnapshot.set(data.catalog);
      monitorSnapshot.set(data as MonitorSnapshot);
      agentCatalogError.set(null);
      agentCatalogConnection.set('ready');
    } catch (error) {
      agentCatalogError.set(error instanceof Error ? error.message : String(error));
      agentCatalogConnection.set('error');
    }
  };
  nextStream.onerror = () => {
    if (stream !== nextStream) return;
    if (nextStream.readyState === eventSourceClosedState()) {
      detachStream(nextStream);
      stream = null;
      agentCatalogConnection.set('error');
      agentCatalogError.set('Agent Monitor stream closed. Reconnect or sign in again.');
      probeSessionAfterClose();
      return;
    }
    agentCatalogConnection.set('reconnecting');
    agentCatalogError.set('Agent Catalog connection interrupted. Reconnecting…');
  };
}

export function useAgentCatalog(): () => void {
  if (typeof window === 'undefined') return () => {};
  const nextUsers = users + 1;
  if (nextUsers === 1) {
    if (get(isOwner)) {
      openStream();
    }
    users = nextUsers;
    releaseOwnerSubscription = isOwner.subscribe(owner => {
      if (users <= 0) return;
      if (owner) {
        if (!stream) {
          try {
            openStream();
          } catch (error) {
            agentCatalogError.set(error instanceof Error ? error.message : String(error));
            agentCatalogConnection.set('error');
          }
        }
      } else {
        closeAndResetStream();
      }
    });
  } else {
    if (get(isOwner) && !stream) {
      openStream();
    }
    users = nextUsers;
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    users = Math.max(0, users - 1);
    if (users === 0) {
      releaseOwnerSubscription?.();
      releaseOwnerSubscription = undefined;
      closeAndResetStream();
    }
  };
}

export const useMonitorStream = useAgentCatalog;

async function control(action: 'register' | 'unregister', agentId: string): Promise<AgentCatalogSnapshot> {
  if (!get(isOwner)) throw new Error('Owner role required for Agent Catalog');
  const response = await apiFetch('/api/agent-catalog/control', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, agentId }),
  });
  const data = await readJsonSafe<{ success?: boolean; snapshot?: AgentCatalogSnapshot; error?: string }>(response);
  if (!response.ok || data?.success === false || !data?.snapshot) {
    throw new Error(data?.error || `Agent Catalog ${action} failed: ${response.status}`);
  }
  return data.snapshot;
}

export function registerCatalogAgent(agentId: string): Promise<AgentCatalogSnapshot> {
  return control('register', agentId);
}

export function unregisterCatalogAgent(agentId: string): Promise<AgentCatalogSnapshot> {
  return control('unregister', agentId);
}
