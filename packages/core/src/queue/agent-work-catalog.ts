import type { TaskType } from './types.js';
import {
  getAgentCatalogDefinition,
  type AgentCatalogLifecycle,
} from '../agents/agent-catalog-definitions.js';

export type AgentLifecycleClass = AgentCatalogLifecycle;
export type TriggerStartupPolicy = 'skip' | 'run-once' | 'recover-missed';

export function agentTaskType(agentId: string): TaskType {
  return getAgentCatalogDefinition(agentId)?.taskType || 'generic';
}

export function agentHandlerId(agentId: string): string {
  return getAgentCatalogDefinition(agentId)?.handler || `agent.${agentId}`;
}

export function defaultAgentLifecycle(agentId: string): AgentLifecycleClass {
  return getAgentCatalogDefinition(agentId)?.lifecycle || 'scheduled-work';
}

export function isPersistentService(agentId: string, lifecycle?: AgentLifecycleClass): boolean {
  return lifecycle === 'service' || getAgentCatalogDefinition(agentId)?.lifecycle === 'service';
}
