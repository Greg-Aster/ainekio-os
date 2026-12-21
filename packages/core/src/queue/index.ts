/**
 * Work Coordinator
 *
 * The single MetaHuman OS work coordinator.
 *
 * Features:
 * Resource labels constrain concurrency; one ledger owns ordering, lifecycle,
 * retry, cancellation, persistence, replay, and terminal history.
 *
 * @module queue
 */

// Types
export * from './types.js';

// Core components
export { UnifiedQueueManager, getQueueManager, resetQueueManager } from './unified-queue-manager.js';
export { ExecutionEngine } from './execution-engine.js';
export { registerDefaultWorkHandler } from './work-handler-registry.js';
export { TriggerManager } from './trigger-manager.js';
export type {
  TriggerHandlerHealth,
  TriggerManagerLifecycle,
  TriggerManagerSnapshot,
  TriggerState,
  TriggerSuppressionReason,
  TriggerView,
} from './trigger-manager.js';
export {
  TriggerConfigService,
  getTriggerConfigService,
} from './trigger-config-service.js';
export type {
  TriggerType,
  AgentTriggerConfig,
  TriggerConfigPatch,
  TriggerConfigRead,
  TriggerManagerConfig,
} from './trigger-config-service.js';
export {
  agentHandlerId,
  agentTaskType,
  defaultAgentLifecycle,
  isPersistentService,
} from './agent-work-catalog.js';
export type { AgentLifecycleClass, TriggerStartupPolicy } from './agent-work-catalog.js';
export {
  SLEEP_WORKFLOW_STAGES,
  advanceSleepWorkflow,
  beginSleepWorkflow,
  markSleepStageRunning,
} from './sleep-workflow.js';

// Facade
export {
  QueueSystem,
  buildRobotOperatorManualTaskInput,
  deliverRapidMovementToActiveHumanExecutions,
  enqueueCoordinatorTask,
  ensureQueueSystemStarted,
  getQueueSystem,
  isHumanVoiceObservationTask,
  isPhysicalDisruptionBodyEventTask,
  supersedeActiveEnvironmentExecutionsInQueue,
} from './queue-system.js';
export {
  authorizeWorkSubmission,
  claimWorkCoordinatorOwnership,
  isWorkCoordinatorOwner,
  submitAgentFollowOn,
  submitCoordinatorWork,
  submitDesireAgent,
  submitMemoryIndexRefresh,
} from './work-submission.js';
export type {
  AgentFollowOnSubmission,
  DesireAgentOperation,
  DesireAgentSubmission,
  MemoryIndexRefreshSubmission,
} from './work-submission.js';

// Persistence
export {
  loadQueueState,
  readActiveQueueItems,
  persistQueueState,
  shouldRestoreState,
  getQueueStateDir,
} from './queue-persister.js';
