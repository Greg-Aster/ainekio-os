import type { AutonomyMode, TaskType, WorkResource } from '../queue/types.js';

export type AgentCatalogLifecycle = 'scheduled-work' | 'workflow' | 'service';
export type AgentCatalogRisk = 'standard' | 'privileged' | 'destructive';
export type AgentCatalogTriggerType = 'interval' | 'time-of-day' | 'event' | 'activity' | 'manual';
export type AgentExecutionContext = 'user' | 'system';

export interface AgentCatalogDefaultTrigger {
  type: AgentCatalogTriggerType;
  enabled?: boolean;
  interval?: number;
  schedule?: string;
  inactivityThreshold?: number;
  eventPattern?: string;
  eventCountThreshold?: number;
  eventCountField?: string;
  idleResetSeconds?: number;
  probability?: number;
  jitterMs?: number;
  allowedModes?: AutonomyMode[];
  startupPolicy?: 'skip' | 'run-once' | 'recover-missed';
  maxRetries?: number;
}

export interface AgentCatalogDefinition {
  id: string;
  displayName: string;
  description: string;
  lifecycle: AgentCatalogLifecycle;
  /**
   * System services must not open an arbitrary profile merely to start.
   * User-scoped work defaults to an authenticated user context.
   */
  executionContext?: AgentExecutionContext;
  sourceId?: string;
  servicePath?: string;
  handler?: string;
  resource?: WorkResource;
  taskType?: TaskType;
  usesLLM: boolean;
  priority: 'low' | 'normal' | 'high';
  risk: AgentCatalogRisk;
  defaultTrigger?: AgentCatalogDefaultTrigger;
  defaultService?: { startOnSystemBoot: boolean; autoRestart: boolean; maxRetries: number };
  parentIds?: string[];
  tags?: string[];
  /** Internal worker hidden from public registration and manual-run surfaces. */
  internalOwner?: string;
}

/**
 * Canonical built-in agent metadata.
 *
 * Runtime registration remains in etc/agents.json and service lifecycle remains
 * in etc/services.json. This table describes what shipped source is and how an
 * unregistered finite agent may be safely introduced to Trigger Manager.
 */
export const AGENT_CATALOG_DEFINITIONS: Record<string, AgentCatalogDefinition> = {
  'system-code-review': {
    id: 'system-code-review', displayName: 'System Code Review',
    description: 'Reviews unresolved technical errors from chat and system execution, investigates their causes through an editable node workflow and Codex, and records findings and repair outcomes. Source repairs depend on the current trust authorization.',
    lifecycle: 'scheduled-work', resource: 'system-code-review', usesLLM: true, priority: 'normal', risk: 'privileged',
    defaultTrigger: { type: 'manual', maxRetries: 0 }, tags: ['system', 'code', 'review'],
  },
  curator: {
    id: 'curator',
    displayName: 'Curator',
    description: 'Curates memory records into higher-quality training material.',
    lifecycle: 'scheduled-work',
    taskType: 'training_curate',
    usesLLM: true,
    priority: 'normal',
    risk: 'standard',
    defaultTrigger: { type: 'manual' },
    parentIds: ['sleep-workflow'],
    tags: ['memory', 'training', 'sleep', 'workflow-child'],
  },
  'environment-training-curator': {
    id: 'environment-training-curator',
    displayName: 'Environment Training Curator',
    description: 'Reviews saved intent, task, and Freestyle attempts and proposes training corrections for human approval.',
    lifecycle: 'scheduled-work',
    usesLLM: true,
    priority: 'normal',
    risk: 'standard',
    defaultTrigger: { type: 'manual' },
    tags: ['environment', 'training', 'review'],
  },
  'environment-training-trainer': {
    id: 'environment-training-trainer',
    displayName: 'Environment Training Trainer',
    description: 'Fits reviewed intent and task adapters, evaluates them against frozen cases and exports GGUF LoRAs.',
    lifecycle: 'scheduled-work',
    usesLLM: false,
    priority: 'normal',
    risk: 'standard',
    defaultTrigger: { type: 'manual' },
    tags: ['environment', 'training'],
  },
  'lora-trainer': {
    id: 'lora-trainer',
    displayName: 'LoRA Training Agent',
    description: 'Curates local training banks and runs trust-gated, budget-capped RunPod Serverless LoRA consolidation for Persona, Tool-Loop, and Coding adapters.',
    lifecycle: 'scheduled-work',
    handler: 'agent.lora-trainer',
    taskType: 'generic',
    usesLLM: false,
    priority: 'low',
    risk: 'standard',
    defaultTrigger: { type: 'manual' },
    tags: ['training', 'lora', 'runpod', 'autonomy'],
  },
  curiosity: {
    id: 'curiosity',
    sourceId: 'curiosity-service',
    displayName: 'Curiosity',
    description: 'Generates one text-only conversational question for the user from saved memories after conversation inactivity. Has no robot body, camera, or movement capability; use robot-autonomy-executor for physical turns, movement, or spatialCuriosity exploration.',
    lifecycle: 'scheduled-work',
    handler: 'agent.curiosity-service',
    taskType: 'curiosity',
    usesLLM: true,
    priority: 'low',
    risk: 'standard',
    defaultTrigger: { type: 'manual' },
    tags: ['curiosity', 'conversation'],
  },
  'curiosity-researcher': {
    id: 'curiosity-researcher',
    displayName: 'Curiosity Researcher',
    description: 'Independently researches pending user-facing curiosity questions and records grounded local-memory findings.',
    lifecycle: 'scheduled-work',
    usesLLM: true,
    priority: 'low',
    risk: 'standard',
    defaultTrigger: { type: 'manual' },
    tags: ['curiosity', 'research'],
  },
  daydreamer: {
    id: 'daydreamer',
    displayName: 'Daydreamer',
    description: 'Imagines a brief story, playful scenario, or creative daydream from recent experiences and memories in inner dialogue.',
    lifecycle: 'scheduled-work',
    usesLLM: true,
    priority: 'low',
    risk: 'standard',
    defaultTrigger: { type: 'manual' },
    tags: ['dream', 'inner-dialogue'],
  },
  dreamer: {
    id: 'dreamer',
    displayName: 'Dreamer',
    description: 'Creates overnight dream narratives from lifetime memory fragments.',
    lifecycle: 'scheduled-work',
    taskType: 'dream',
    usesLLM: true,
    priority: 'low',
    risk: 'standard',
    defaultTrigger: { type: 'manual' },
    parentIds: ['sleep-workflow'],
    tags: ['dream', 'sleep', 'workflow-child'],
  },
  'desire-agent': {
    id: 'desire-agent',
    sourceId: 'desire-generator',
    displayName: 'Desire Agent',
    description: 'Creates new desires from attributed evidence, reviews and nurtures existing desires, plans approved work, executes it, and reviews outcomes.',
    lifecycle: 'scheduled-work',
    handler: 'agent.desire-generator',
    taskType: 'desire_generate',
    usesLLM: true,
    priority: 'normal',
    risk: 'standard',
    defaultTrigger: { type: 'manual', allowedModes: ['semi', 'full'] },
    parentIds: ['sleep-workflow'],
    tags: ['agency', 'sleep', 'workflow-child', 'controller'],
  },
  'desire-planner': {
    id: 'desire-planner',
    displayName: 'Desire Planner',
    description: 'Builds executable plans for desires using cognitive graphs.',
    lifecycle: 'scheduled-work',
    usesLLM: true,
    priority: 'normal',
    risk: 'standard',
    parentIds: ['desire-agent'],
    tags: ['agency', 'internal-worker'],
    internalOwner: 'desire-agent',
  },
  'environment-bridge': {
    id: 'environment-bridge',
    servicePath: 'agents/environment-bridge/index.ts',
    displayName: 'Environment Bridge',
    description: 'Connects to the selected Local, SSH, or Cloudflare Body Control host and its selected robot.',
    lifecycle: 'service',
    executionContext: 'system',
    usesLLM: false,
    priority: 'high',
    risk: 'standard',
    tags: ['environment', 'connection'],
  },
  'robot-autonomy-controller': {
    id: 'robot-autonomy-controller',
    displayName: 'Robot Autonomy Controller',
    description: '5 Hz CPU SubconsciousCore neural governor workflow (`usesLLM: false`) for Semi and Full modes. Semi accumulates salience in [0, 100] and triggers at 100%; Full gates between continue, stay_available, and propose_switch.',
    lifecycle: 'workflow',
    handler: 'workflow.robot-autonomy-controller',
    taskType: 'generic',
    usesLLM: false,
    priority: 'low',
    risk: 'standard',
    defaultTrigger: { type: 'manual', allowedModes: ['semi', 'full'] },
    parentIds: ['robot-operator'],
    tags: ['robot', 'environment', 'autonomy', 'controller'],
  },
  'robot-operator': {
    id: 'robot-operator',
    displayName: 'Active Operator',
    sourceId: 'active-operator',
    description: 'Coordinates robot autonomy via the 5 Hz SubconsciousCore neural governor (usesLLM: false). Reactive keeps this service dormant; Semi integrates drive salience in [0, 100] and dispatches at 100%; Full coordinates continuous parallel social/objective modulations and learned System-2 escalations through the Work Coordinator.',
    lifecycle: 'service',
    executionContext: 'system',
    servicePath: 'agents/active-operator/cli.ts',
    usesLLM: false,
    priority: 'normal',
    risk: 'standard',
    tags: ['robot', 'environment', 'autonomy'],
  },
  ingestor: {
    id: 'ingestor',
    displayName: 'Inbox Ingestor',
    description: 'Converts files in the memory inbox into episodic memories.',
    lifecycle: 'scheduled-work',
    usesLLM: false,
    priority: 'low',
    risk: 'standard',
    defaultTrigger: { type: 'interval', interval: 60 },
    tags: ['memory', 'inbox'],
  },
  'inner-curiosity': {
    id: 'inner-curiosity',
    displayName: 'Inner Curiosity',
    description: 'Wonders about a self-directed question sparked by recent observations, conversations, or memories, investigates local memory, and records its conclusion in inner dialogue.',
    lifecycle: 'scheduled-work',
    taskType: 'inner_curiosity',
    usesLLM: true,
    priority: 'low',
    risk: 'standard',
    defaultTrigger: { type: 'manual' },
    tags: ['curiosity', 'inner-dialogue'],
  },
  terminal: {
    id: 'terminal',
    displayName: 'Terminal',
    description: 'Owns persistent Codex conversations, terminal transcripts, and Big Brother CLI execution.',
    lifecycle: 'service',
    executionContext: 'system',
    servicePath: 'services/terminal.ts',
    usesLLM: false,
    priority: 'normal',
    risk: 'privileged',
    tags: ['terminal', 'system'],
    defaultService: { startOnSystemBoot: false, autoRestart: false, maxRetries: 0 },
  },
  'maintenance-service': {
    id: 'maintenance-service',
    displayName: 'Maintenance Service',
    description: 'Performs stale-lock health checks and audit-log cleanup.',
    lifecycle: 'service',
    executionContext: 'system',
    servicePath: 'services/maintenance-service.ts',
    usesLLM: false,
    priority: 'normal',
    risk: 'standard',
    tags: ['maintenance'],
  },
  mood: {
    id: 'mood',
    displayName: 'Mood',
    description: 'Reviews recent user conversation or inner dialogue and selects an enabled persona facet through the Mood Review graph.',
    lifecycle: 'scheduled-work',
    taskType: 'mood_review',
    usesLLM: true,
    priority: 'normal',
    risk: 'standard',
    defaultTrigger: {
      type: 'event',
      enabled: true,
      eventPattern: 'conversation.user-message.appended',
      eventCountThreshold: 10,
      eventCountField: 'userMessageCount',
      idleResetSeconds: 1800,
    },
    tags: ['persona', 'mood', 'conversation', 'graph'],
  },
  organizer: {
    id: 'organizer',
    displayName: 'Organizer',
    description: 'Enriches memories with tags, entities, and metadata.',
    lifecycle: 'scheduled-work',
    taskType: 'memory_curate',
    usesLLM: true,
    priority: 'high',
    risk: 'standard',
    defaultTrigger: { type: 'manual' },
    parentIds: ['sleep-workflow'],
    tags: ['memory', 'sleep', 'workflow-child'],
  },
  'profile-sync': {
    id: 'profile-sync',
    displayName: 'Profile Sync',
    description: 'Synchronizes profile configuration, credentials, and memory data.',
    lifecycle: 'scheduled-work',
    usesLLM: false,
    priority: 'high',
    risk: 'standard',
    defaultTrigger: { type: 'manual' },
    tags: ['profile', 'sync'],
  },
  psychoanalyzer: {
    id: 'psychoanalyzer',
    displayName: 'Psychotherapist',
    description: 'Reviews saved conversations and other recent memories, then proposes and applies validated persona updates during Sleep or manual review.',
    lifecycle: 'scheduled-work',
    taskType: 'psychoanalyze',
    usesLLM: true,
    priority: 'normal',
    risk: 'standard',
    defaultTrigger: { type: 'manual' },
    parentIds: ['sleep-workflow'],
    tags: ['persona', 'memory', 'sleep', 'workflow-child'],
  },
  reflector: {
    id: 'reflector',
    displayName: 'Mind Wandering',
    description: 'Generates reflections after conversation inactivity. Writes private inner dialogue only and cannot speak or reply in Conversation chat; use robot-autonomy-executor for outward companion replies.',
    lifecycle: 'scheduled-work',
    taskType: 'reflect',
    usesLLM: true,
    priority: 'low',
    risk: 'standard',
    defaultTrigger: { type: 'manual' },
    tags: ['reflection', 'memory'],
  },
  'sleep-workflow': {
    id: 'sleep-workflow',
    displayName: 'Sleep Workflow',
    description: 'Owns the bounded sequential memory, desire, dreaming, persona-review, and indexing cycle while the system sleeps.',
    lifecycle: 'workflow',
    handler: 'workflow.sleep',
    taskType: 'sleep_workflow',
    usesLLM: true,
    priority: 'low',
    risk: 'standard',
    defaultTrigger: { type: 'time-of-day', schedule: '02:00', allowedModes: ['reactive', 'semi', 'full'] },
    tags: ['sleep', 'workflow'],
  },
  'train-of-thought': {
    id: 'train-of-thought',
    displayName: 'Train of Thought',
    description: 'Pursues an associative chain of private inner thoughts from the supplied intention or a recent observation/memory, connecting ideas and recording a new insight in inner dialogue. Writes private inner dialogue only and cannot speak or reply in Conversation chat; use robot-autonomy-executor for outward companion replies.',
    lifecycle: 'scheduled-work',
    usesLLM: true,
    priority: 'low',
    risk: 'standard',
    defaultTrigger: { type: 'manual' },
    parentIds: ['reflector', 'inner-curiosity'],
    tags: ['reasoning', 'memory', 'workflow-child'],
  },
};

export function getAgentCatalogDefinition(agentId: string): AgentCatalogDefinition | undefined {
  return Object.hasOwn(AGENT_CATALOG_DEFINITIONS, agentId)
    ? AGENT_CATALOG_DEFINITIONS[agentId]
    : undefined;
}

export function canonicalAgentIdForSource(sourceId: string): string {
  return Object.values(AGENT_CATALOG_DEFINITIONS)
    .find(definition => definition.sourceId === sourceId)?.id ?? sourceId;
}

export function sourceAgentId(agentId: string): string {
  return getAgentCatalogDefinition(agentId)?.sourceId ?? agentId;
}
