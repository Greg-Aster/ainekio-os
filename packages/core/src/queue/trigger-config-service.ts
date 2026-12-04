import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { audit } from '../audit.js';
import { acquireLock } from '../locks.js';
import { systemPaths } from '../path-builder.js';
import {
  agentHandlerId,
  defaultAgentLifecycle,
  type AgentLifecycleClass,
  type TriggerStartupPolicy,
} from './agent-work-catalog.js';
import type { AutonomyMode, Priority, WorkResource } from './types.js';

export type TriggerType = 'interval' | 'time-of-day' | 'event' | 'activity' | 'manual';

export interface AgentTriggerConfig {
  id: string;
  displayName?: string;
  description?: string;
  enabled: boolean;
  type: TriggerType;
  lifecycle: AgentLifecycleClass;
  runtimeOwner?: 'trigger-manager' | 'robot-operator';
  handler: string;
  priority: 'low' | 'normal' | 'high';
  resource?: WorkResource;
  allowedModes: AutonomyMode[];
  startupPolicy: TriggerStartupPolicy;
  agentPath?: string;
  usesLLM?: boolean;
  interval?: number;
  schedule?: string;
  inactivityThreshold?: number;
  eventPattern?: string;
  eventCountThreshold?: number;
  eventCountField?: string;
  idleResetSeconds?: number;
  debounce?: number;
  maxRetries?: number;
  probability?: number;
  jitterMs?: number;
  conditions?: { requiresSleepMode?: boolean; [key: string]: any };
  comment?: string;
  [key: string]: unknown;
}

export interface TriggerManagerConfig {
  version: string;
  revision: number;
  globalSettings: {
    pauseAll: boolean;
    timezone: string;
    quietHours?: { enabled: boolean; start: string; end: string };
    [key: string]: unknown;
  };
  agents: Record<string, AgentTriggerConfig>;
  [key: string]: unknown;
}

export interface TriggerConfigRead {
  config: TriggerManagerConfig;
  scope: 'system';
  revision: number;
  loadedAt: string;
}

export interface TriggerConfigPatch {
  globalSettings?: Record<string, unknown>;
  agents?: Record<string, Record<string, unknown>>;
}

type ConfigListener = (value: TriggerConfigRead) => void;

const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const HANDLER_PATTERN = /^(?:agent|workflow|vector|training|generic|custom)(?:\.[a-z0-9-]+)*$/;
const RESOURCE_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const COORDINATOR_PATH_PATTERN = /^coordinator:[a-z0-9._-]+$/;
const TRIGGER_CONFIG_LOCK = 'trigger-config';
const TRIGGER_CONFIG_LOCK_WAIT_MS = 2_000;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

const AGENT_CONFIG_FIELDS = new Set([
  'id',
  'displayName',
  'description',
  'enabled',
  'type',
  'lifecycle',
  'runtimeOwner',
  'handler',
  'priority',
  'resource',
  'allowedModes',
  'startupPolicy',
  'agentPath',
  'usesLLM',
  'interval',
  'schedule',
  'inactivityThreshold',
  'eventPattern',
  'eventCountThreshold',
  'eventCountField',
  'idleResetSeconds',
  'debounce',
  'maxRetries',
  'probability',
  'jitterMs',
  'conditions',
  'comment',
]);

// Runtime-ownership and executable-dispatch fields cannot be mutated over HTTP PATCH.
const IMMUTABLE_PATCH_FIELDS = new Set(['agentPath', 'handler', 'runtimeOwner']);

const AGENT_PATCH_FIELDS = new Set(
  [...AGENT_CONFIG_FIELDS].filter(field => !IMMUTABLE_PATCH_FIELDS.has(field)),
);

const CONFIG_FIELDS = new Set([
  '$schema',
  'version',
  'revision',
  'description',
  '_TEMPLATE_WARNING',
  '_TEMPLATE_WARNING2',
  '_TEMPLATE_WARNING3',
  '_TEMPLATE_WARNING4',
  'globalSettings',
  'agents',
]);

const GLOBAL_PATCH_FIELDS = new Set([
  'pauseAll',
  'timezone',
  'quietHours',
  // Existing domain settings are preserved while their UI ownership is split.
  'memoryContentMode',
  'memoryContentModeOptions',
]);

const ALLOWED_CONDITION_FIELDS = new Set(['requiresSleepMode']);

function isPlainObject(value: unknown): value is Record<string, any> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function withTriggerConfigLock<T>(operation: () => T): T {
  const deadline = Date.now() + TRIGGER_CONFIG_LOCK_WAIT_MS;
  while (true) {
    try {
      const lock = acquireLock(TRIGGER_CONFIG_LOCK, { exitOnSignal: false });
      try {
        return operation();
      } finally {
        lock.release();
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && Date.now() < deadline) {
        Atomics.wait(SLEEP_BUFFER, 0, 0, 15);
        continue;
      }
      throw error;
    }
  }
}

function defaultTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

function assertTimezone(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('globalSettings.timezone must be a timezone name');
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format(new Date());
  } catch {
    throw new Error(`Invalid timezone: ${value}`);
  }
  return value;
}

export function isWithinClockWindow(
  window: { start: string; end: string },
  timezone: string,
  now = new Date(),
): boolean {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone || defaultTimezone(),
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const rawHour = Number(parts.find(part => part.type === 'hour')?.value ?? 0);
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = Number(parts.find(part => part.type === 'minute')?.value ?? 0);
  const current = hour * 60 + minute;
  const [startHour, startMinute] = window.start.split(':').map(Number);
  const [endHour, endMinute] = window.end.split(':').map(Number);
  const start = startHour * 60 + startMinute;
  const end = endHour * 60 + endMinute;
  return start > end ? current >= start || current < end : current >= start && current < end;
}

function assertClock(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
    throw new Error(`${field} must use 24-hour HH:MM format`);
  }
  return value;
}

function normalizeMemoryContentMode(value: unknown): 'all' | 'user' | 'agent' {
  if (value === undefined) return 'user';
  if (value !== 'all' && value !== 'user' && value !== 'agent') {
    throw new Error('globalSettings.memoryContentMode must be all, user, or agent');
  }
  return value;
}

function finiteNumber(value: unknown, field: string, minimum: number, maximum = Number.POSITIVE_INFINITY): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < minimum || value > maximum) {
    throw new Error(`${field} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function assertAgentId(agentId: string): string {
  if (RESERVED_KEYS.has(agentId) || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(agentId)) {
    throw new Error('Agent id must use lowercase kebab-case');
  }
  return agentId;
}

function assertAgentPath(agentId: string, value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`agents.${agentId}.agentPath must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (trimmed.startsWith('coordinator:')) {
    if (!COORDINATOR_PATH_PATTERN.test(trimmed)) {
      throw new Error(`agents.${agentId}.agentPath has an invalid coordinator target`);
    }
    return trimmed;
  }
  if (path.isAbsolute(trimmed) || trimmed.includes('..') || trimmed.includes('\0') || trimmed.includes('\\')) {
    throw new Error(`agents.${agentId}.agentPath must stay within brain directory`);
  }
  const baseDir = trimmed.startsWith('services/')
    ? path.resolve(systemPaths.brain)
    : path.resolve(systemPaths.agents);
  const resolved = path.resolve(baseDir, trimmed);
  if (!resolved.startsWith(baseDir + path.sep)) {
    throw new Error(`agents.${agentId}.agentPath escapes its allowed directory`);
  }
  return trimmed;
}

function normalizeModes(value: unknown, type: TriggerType): AutonomyMode[] {
  const fallback: AutonomyMode[] = type === 'manual' || type === 'event'
    ? ['reactive', 'semi', 'full']
    : ['semi', 'full'];
  if (value === undefined) return fallback;
  if (!Array.isArray(value) || value.length === 0) throw new Error('allowedModes must be a non-empty array');
  const modes = [...new Set(value)] as unknown[];
  if (!modes.every(mode => mode === 'reactive' || mode === 'semi' || mode === 'full')) {
    throw new Error('allowedModes entries must be reactive, semi, or full');
  }
  return modes as AutonomyMode[];
}

function normalizeAgent(agentId: string, raw: Record<string, any>): AgentTriggerConfig {
  assertAgentId(agentId);
  for (const field of Object.keys(raw)) {
    if (!AGENT_CONFIG_FIELDS.has(field)) throw new Error(`Unknown trigger field: agents.${agentId}.${field}`);
  }
  if (raw.id !== undefined && raw.id !== agentId) {
    throw new Error(`agents.${agentId}.id must match its catalog key`);
  }
  const type = raw.type ?? 'manual';
  if (!['interval', 'time-of-day', 'event', 'activity', 'manual'].includes(type)) {
    throw new Error(`agents.${agentId}.type is invalid`);
  }
  const lifecycle = raw.lifecycle ?? defaultAgentLifecycle(agentId);
  if (!['scheduled-work', 'workflow', 'service'].includes(lifecycle)) {
    throw new Error(`agents.${agentId}.lifecycle is invalid`);
  }
  if (lifecycle === 'service') {
    throw new Error(`agents.${agentId} is a persistent service and belongs in services.json`);
  }
  if (raw.runtimeOwner !== undefined && !['trigger-manager', 'robot-operator'].includes(raw.runtimeOwner)) {
    throw new Error(`agents.${agentId}.runtimeOwner is invalid`);
  }
  if (raw.handler !== undefined) {
    if (typeof raw.handler !== 'string' || !HANDLER_PATTERN.test(raw.handler.trim())) {
      throw new Error(`agents.${agentId}.handler is invalid`);
    }
  }
  if (raw.agentPath !== undefined) {
    assertAgentPath(agentId, raw.agentPath);
  }
  if (raw.resource !== undefined) {
    if (typeof raw.resource !== 'string' || raw.resource.length > 64 || !RESOURCE_PATTERN.test(raw.resource)) {
      throw new Error(`agents.${agentId}.resource must be a valid lowercase kebab-case resource identifier`);
    }
  }
  if (raw.usesLLM !== undefined && typeof raw.usesLLM !== 'boolean') {
    throw new Error(`agents.${agentId}.usesLLM must be boolean`);
  }
  if (raw.conditions !== undefined) {
    if (!isPlainObject(raw.conditions)) {
      throw new Error(`agents.${agentId}.conditions must be an object`);
    }
    for (const condKey of Object.keys(raw.conditions)) {
      if (!ALLOWED_CONDITION_FIELDS.has(condKey)) {
        throw new Error(`Unknown trigger condition: agents.${agentId}.conditions.${condKey}`);
      }
    }
    if (raw.conditions.requiresSleepMode !== undefined && typeof raw.conditions.requiresSleepMode !== 'boolean') {
      throw new Error(`agents.${agentId}.conditions.requiresSleepMode must be boolean`);
    }
  }
  const priority = raw.priority ?? 'normal';
  if (!['low', 'normal', 'high'].includes(priority)) throw new Error(`agents.${agentId}.priority is invalid`);
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') throw new Error(`agents.${agentId}.enabled must be boolean`);
  if (raw.interval !== undefined) finiteNumber(raw.interval, `agents.${agentId}.interval`, 1, 31_536_000);
  if (raw.inactivityThreshold !== undefined) finiteNumber(raw.inactivityThreshold, `agents.${agentId}.inactivityThreshold`, 1, 31_536_000);
  if (raw.debounce !== undefined) finiteNumber(raw.debounce, `agents.${agentId}.debounce`, 0, 86_400_000);
  if (raw.jitterMs !== undefined) finiteNumber(raw.jitterMs, `agents.${agentId}.jitterMs`, 0, 86_400_000);
  if (type === 'interval' && raw.jitterMs !== undefined && raw.interval !== undefined && raw.jitterMs >= raw.interval * 1000) {
    throw new Error(`agents.${agentId}.jitterMs must be less than interval (${raw.interval * 1000}ms)`);
  }
  if (raw.maxRetries !== undefined) finiteNumber(raw.maxRetries, `agents.${agentId}.maxRetries`, 0, 20);
  if (raw.probability !== undefined) finiteNumber(raw.probability, `agents.${agentId}.probability`, 0, 1);
  if (raw.eventCountThreshold !== undefined) {
    finiteNumber(raw.eventCountThreshold, `agents.${agentId}.eventCountThreshold`, 1, 10_000);
    if (!Number.isInteger(raw.eventCountThreshold)) throw new Error(`agents.${agentId}.eventCountThreshold must be an integer`);
  }
  if (raw.eventCountField !== undefined && (typeof raw.eventCountField !== 'string' || !/^[a-zA-Z][a-zA-Z0-9]*$/.test(raw.eventCountField))) {
    throw new Error(`agents.${agentId}.eventCountField must be a simple field name`);
  }
  if (raw.idleResetSeconds !== undefined) finiteNumber(raw.idleResetSeconds, `agents.${agentId}.idleResetSeconds`, 1, 31_536_000);
  if (type === 'interval' && !raw.interval) throw new Error(`agents.${agentId}.interval is required`);
  if (type === 'activity' && !raw.inactivityThreshold) throw new Error(`agents.${agentId}.inactivityThreshold is required`);
  if (type === 'time-of-day') assertClock(raw.schedule, `agents.${agentId}.schedule`);
  if (type === 'event' && (typeof raw.eventPattern !== 'string' || !raw.eventPattern.trim())) {
    throw new Error(`agents.${agentId}.eventPattern is required`);
  }
  if (type === 'event' && raw.eventPattern.includes('*') && !/^[^*]+\.\*$/.test(raw.eventPattern)) {
    throw new Error(`agents.${agentId}.eventPattern only supports a trailing .* wildcard`);
  }
  if (type !== 'interval' && raw.interval !== undefined) throw new Error(`agents.${agentId}.interval is only valid for interval triggers`);
  if (type !== 'activity' && raw.inactivityThreshold !== undefined) throw new Error(`agents.${agentId}.inactivityThreshold is only valid for activity triggers`);
  if (type !== 'time-of-day' && raw.schedule !== undefined) throw new Error(`agents.${agentId}.schedule is only valid for time-of-day triggers`);
  if (type !== 'event' && raw.eventPattern !== undefined) throw new Error(`agents.${agentId}.eventPattern is only valid for event triggers`);
  if (type !== 'event' && raw.eventCountThreshold !== undefined) throw new Error(`agents.${agentId}.eventCountThreshold is only valid for event triggers`);
  if (type !== 'event' && raw.eventCountField !== undefined) throw new Error(`agents.${agentId}.eventCountField is only valid for event triggers`);
  if (type !== 'event' && raw.idleResetSeconds !== undefined) throw new Error(`agents.${agentId}.idleResetSeconds is only valid for event triggers`);
  const startupPolicy = raw.startupPolicy ?? 'skip';
  if (!['skip', 'run-once', 'recover-missed'].includes(startupPolicy)) {
    throw new Error(`agents.${agentId}.startupPolicy is invalid`);
  }
  return {
    ...raw,
    id: raw.id || agentId,
    enabled: raw.enabled ?? false,
    type,
    lifecycle,
    handler: typeof raw.handler === 'string' && raw.handler.trim() ? raw.handler.trim() : agentHandlerId(agentId),
    priority,
    allowedModes: normalizeModes(raw.allowedModes, type),
    startupPolicy,
  } as AgentTriggerConfig;
}

function normalizeConfig(raw: Record<string, any>): TriggerManagerConfig {
  if (!isPlainObject(raw)) throw new Error('agents.json must contain an object');
  for (const field of Object.keys(raw)) {
    if (!CONFIG_FIELDS.has(field)) throw new Error(`Unknown trigger configuration field: ${field}`);
  }
  if (!isPlainObject(raw.agents)) throw new Error('agents.json agents must contain an object');
  if (raw.globalSettings !== undefined && !isPlainObject(raw.globalSettings)) {
    throw new Error('agents.json globalSettings must contain an object');
  }
  const globalRaw = isPlainObject(raw.globalSettings) ? raw.globalSettings : {};
  for (const field of Object.keys(globalRaw)) {
    if (!GLOBAL_PATCH_FIELDS.has(field)) throw new Error(`Unknown global trigger setting: ${field}`);
  }
  if (globalRaw.pauseAll !== undefined && typeof globalRaw.pauseAll !== 'boolean') {
    throw new Error('globalSettings.pauseAll must be boolean');
  }
  const memoryContentMode = normalizeMemoryContentMode(globalRaw.memoryContentMode);
  if (globalRaw.memoryContentModeOptions !== undefined) {
    if (!isPlainObject(globalRaw.memoryContentModeOptions)) {
      throw new Error('globalSettings.memoryContentModeOptions must be an object');
    }
    const modeOptions = globalRaw.memoryContentModeOptions as Record<string, unknown>;
    if (Object.keys(modeOptions).some(mode => !['all', 'user', 'agent'].includes(mode))
        || ['all', 'user', 'agent'].some(mode => typeof modeOptions[mode] !== 'string')) {
        throw new Error('globalSettings.memoryContentModeOptions must map all, user, and agent to descriptions');
    }
  }
  const timezone = assertTimezone(globalRaw.timezone ?? defaultTimezone());
  if (globalRaw.quietHours !== undefined) {
    if (!isPlainObject(globalRaw.quietHours)) throw new Error('globalSettings.quietHours must be an object');
    for (const field of Object.keys(globalRaw.quietHours)) {
      if (!['enabled', 'start', 'end'].includes(field)) throw new Error(`Unknown quiet-hours setting: ${field}`);
    }
    if (typeof globalRaw.quietHours.enabled !== 'boolean') throw new Error('globalSettings.quietHours.enabled must be boolean');
    assertClock(globalRaw.quietHours.start, 'globalSettings.quietHours.start');
    assertClock(globalRaw.quietHours.end, 'globalSettings.quietHours.end');
  }
  const agents = Object.fromEntries(
    Object.entries(raw.agents).map(([agentId, agent]) => {
      if (!isPlainObject(agent)) throw new Error(`agents.${agentId} must be an object`);
      return [agentId, normalizeAgent(agentId, agent)];
    }),
  );
  return {
    ...raw,
    version: typeof raw.version === 'string' ? raw.version : '1.0.0',
    revision: Number.isInteger(raw.revision) && raw.revision >= 0 ? raw.revision : 0,
    globalSettings: {
      ...globalRaw,
      pauseAll: globalRaw.pauseAll ?? false,
      timezone,
      memoryContentMode,
    },
    agents,
  };
}

function validatePatch(patch: TriggerConfigPatch): void {
  if (!isPlainObject(patch)) throw new Error('Trigger configuration patch must be an object');
  for (const field of Object.keys(patch)) {
    if (field !== 'globalSettings' && field !== 'agents') {
      throw new Error(`Unknown trigger configuration field: ${field}`);
    }
  }
  if (patch.globalSettings !== undefined) {
    if (!isPlainObject(patch.globalSettings)) throw new Error('globalSettings must be an object');
    for (const field of Object.keys(patch.globalSettings)) {
      if (!GLOBAL_PATCH_FIELDS.has(field)) throw new Error(`Unknown global trigger setting: ${field}`);
    }
    if (patch.globalSettings.quietHours !== undefined && !isPlainObject(patch.globalSettings.quietHours)) {
      throw new Error('globalSettings.quietHours must be an object');
    }
  }
  if (patch.agents !== undefined) {
    if (!isPlainObject(patch.agents)) throw new Error('agents patch must be an object');
    for (const [agentId, values] of Object.entries(patch.agents)) {
      if (RESERVED_KEYS.has(agentId)) throw new Error(`Unknown trigger: ${agentId}`);
      if (!isPlainObject(values)) throw new Error(`agents.${agentId} patch must be an object`);
      for (const field of Object.keys(values)) {
        if (IMMUTABLE_PATCH_FIELDS.has(field)) {
          throw new Error(`Field agents.${agentId}.${field} cannot be modified via patch`);
        }
        if (!AGENT_PATCH_FIELDS.has(field)) throw new Error(`Unknown trigger field: agents.${agentId}.${field}`);
      }
    }
  }
}

export class TriggerConfigService {
  private readonly listeners = new Set<ConfigListener>();
  private lastRead?: TriggerConfigRead;
  private lastError?: string;

  constructor(private readonly configPath = path.join(systemPaths.etc, 'agents.json')) {}

  subscribe(listener: ConfigListener): () => void {
    this.listeners.add(listener);
    if (this.lastRead) listener(this.lastRead);
    return () => this.listeners.delete(listener);
  }

  load(notify = true): TriggerConfigRead {
    try {
      const config = normalizeConfig(JSON.parse(fs.readFileSync(this.configPath, 'utf8')));
      const value = { config, scope: 'system' as const, revision: config.revision, loadedAt: new Date().toISOString() };
      this.lastRead = value;
      this.lastError = undefined;
      if (notify) for (const listener of this.listeners) listener(value);
      return value;
    } catch (error) {
      this.lastError = (error as Error).message;
      throw error;
    }
  }

  reload(): TriggerConfigRead {
    return this.load(true);
  }

  private commit(
    current: TriggerConfigRead,
    rawNext: Record<string, unknown>,
    actor: string,
    details: Record<string, unknown>,
  ): TriggerConfigRead {
    const next = normalizeConfig({
      ...rawNext,
      revision: current.revision + 1,
    });
    const temporaryPath = `${this.configPath}.tmp-${randomUUID()}`;
    fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
    try {
      fs.writeFileSync(temporaryPath, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      try { fs.chmodSync(temporaryPath, 0o600); } catch {}
      fs.renameSync(temporaryPath, this.configPath);
    } finally { fs.rmSync(temporaryPath, { force: true }); }
    const value = { config: next, scope: 'system' as const, revision: next.revision, loadedAt: new Date().toISOString() };
    this.lastRead = value;
    this.lastError = undefined;
    for (const listener of this.listeners) listener(value);
    audit({
      level: 'info',
      category: 'system',
      event: 'trigger_config_updated',
      actor,
      details: { revision: next.revision, ...details },
    });
    return value;
  }

  private prepareUpdate(patch: TriggerConfigPatch): {
    current: TriggerConfigRead;
    rawNext: Record<string, unknown>;
  } {
    validatePatch(patch);
    const current = this.load(false);
    const mergedAgents: Record<string, Record<string, unknown>> = { ...current.config.agents };
    for (const [agentId, values] of Object.entries(patch.agents || {})) {
      if (!Object.hasOwn(mergedAgents, agentId)) throw new Error(`Unknown trigger: ${agentId}`);
      if (mergedAgents[agentId]?.runtimeOwner === 'robot-operator') {
        throw new Error(`${agentId} is owned by Robot Operator, not Trigger Manager`);
      }
      const merged = { ...mergedAgents[agentId] };
      for (const [field, value] of Object.entries(values)) {
        // JSON PATCH callers use null to clear type-specific fields. Keeping an
        // interval while changing to an event trigger, for example, would make
        // the resulting configuration internally contradictory.
        if (value === null) delete merged[field];
        else merged[field] = value;
      }
      mergedAgents[agentId] = merged;
    }
    const rawNext = {
      ...current.config,
      globalSettings: { ...current.config.globalSettings, ...(patch.globalSettings || {}) },
      agents: mergedAgents,
    };
    normalizeConfig({ ...rawNext, revision: current.revision + 1 });
    return { current, rawNext };
  }

  validateUpdate(patch: TriggerConfigPatch): void {
    this.prepareUpdate(patch);
  }

  update(patch: TriggerConfigPatch, actor: string): TriggerConfigRead {
    return withTriggerConfigLock(() => {
      const { current, rawNext } = this.prepareUpdate(patch);
      return this.commit(current, rawNext, actor, {
        operation: 'patch',
        globalFields: Object.keys(patch.globalSettings || {}),
        agents: Object.keys(patch.agents || {}),
      });
    });
  }

  registerAgent(agentId: string, config: Record<string, unknown>, actor: string): TriggerConfigRead {
    assertAgentId(agentId);
    if (config.runtimeOwner === 'robot-operator') {
      throw new Error('Robot Operator children cannot be registered through Trigger Manager');
    }
    return withTriggerConfigLock(() => {
      const current = this.load(false);
      if (Object.hasOwn(current.config.agents, agentId)) throw new Error(`Trigger already registered: ${agentId}`);
      return this.commit(current, {
        ...current.config,
        agents: {
          ...current.config.agents,
          [agentId]: { ...config, id: agentId },
        },
      }, actor, { operation: 'register', agents: [agentId] });
    });
  }

  unregisterAgent(agentId: string, actor: string): TriggerConfigRead {
    assertAgentId(agentId);
    return withTriggerConfigLock(() => {
      const current = this.load(false);
      if (!Object.hasOwn(current.config.agents, agentId)) throw new Error(`Trigger is not registered: ${agentId}`);
      if (current.config.agents[agentId]?.runtimeOwner === 'robot-operator') {
        throw new Error(`${agentId} is owned by Robot Operator, not Trigger Manager`);
      }
      const agents = { ...current.config.agents };
      delete agents[agentId];
      return this.commit(current, {
        ...current.config,
        agents,
      }, actor, { operation: 'unregister', agents: [agentId] });
    });
  }

  getStatus(): { scope: 'system'; revision?: number; loadedAt?: string; error?: string } {
    return {
      scope: 'system',
      revision: this.lastRead?.revision,
      loadedAt: this.lastRead?.loadedAt,
      error: this.lastError,
    };
  }
}

let instance: TriggerConfigService | null = null;

export function getTriggerConfigService(): TriggerConfigService {
  if (!instance) instance = new TriggerConfigService();
  return instance;
}

export function priorityForTriggeredWork(priority: AgentTriggerConfig['priority']): Priority {
  return priority === 'low' ? 'background' : 'low';
}
