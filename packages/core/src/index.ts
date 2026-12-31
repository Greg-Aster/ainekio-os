/**
 * @metahuman/core
 *
 * Shared core library for MetaHuman OS
 * Used by CLI, web UI, agents, and skills
 */

// IMPORTANT: users.ts must be imported BEFORE path-builder to ensure
// profile storage config registration via dependency injection
export * from './auth/users';
export * from './system/uuid';  // UUID generation (Node.js 12 compatible polyfill)

export * from './storage/path-builder';  // Core path functions (no dependencies)
export * from './storage/paths';  // Path utilities (systemPaths, getProfilePaths, ROOT)
export * from './system/deployment';  // Deployment mode configuration (local vs server)
export * from './auth/identity';
export { getStandingPersonaGoals } from './persona/persona-summary';
export * from './memory/memory';
export {
  readEnvironmentTrainingBank, readEnvironmentTrainingReviews,
  reviewEnvironmentTrainingCandidate,
  readEnvironmentTrainingProposal, saveEnvironmentTrainingProposal,
  hasEnvironmentTrainingExecution,
  readEnvironmentTrainingEvidenceForProfile,
  extractVerifiedToolLoopTrajectories,
  readVerifiedToolLoopTrajectories,
} from './training/environment-training-bank';
export type { EnvironmentTrainingCandidate,
  EnvironmentTrainingReview, EnvironmentTrainingProposal } from './training/environment-training-bank';
export {
  CANONICAL_QWEN_CODE_TOOL_NAMES,
  VERIFIED_CODING_EPISODES_FILE,
  detectPrimaryRepoForPath,
  extractVerifiedCodingEpisodesFromQwenJsonl,
  findSurvivingCodingSecrets,
  harvestVerifiedCodingTrajectories,
  readVerifiedCodingTrajectories,
  scrubCodingSecrets,
} from './training/coding-training-bank';
export type {
  CodingExtractionResult,
  CodingHarvestOptions,
  CodingHarvestResult,
  CodingWireMessage,
  CodingWireToolCall,
  VerifiedCodingEpisode,
} from './training/coding-training-bank';
export {
  DEFAULT_COOLDOWN_HOURS,
  DEFAULT_MAX_RUN_COST_USD,
  DEFAULT_MIN_NEW_SAMPLES,
  DEFAULT_MONTHLY_BUDGET_USD,
  evaluateLoraTrainingOverview,
  listPendingTrainingApprovals,
  readMonthlyTrainingSpend,
  readTrainingBudgetCaps,
  recordMonthlyTrainingSpend,
  requestTrainingApproval,
  resolveTrainingApproval,
  resolveTrainingTrustDecision,
  runServerlessLoraConsolidation,
} from './training/lora-training-orchestrator';
export type {
  LoraReadinessStatus,
  LoraSlotReadiness,
  LoraTrainingOverview,
  LoraTrainingSlot,
  MonthlySpendSummary,
  PendingTrainingApproval,
  ServerlessLoraTrainOutput,
  ServerlessLoraTrainRequest,
  TrainingSpendRecord,
  TrainingTrustDecision,
} from './training/lora-training-orchestrator';
export * from './memory/memory-content-filter';  // Content mode filtering for agent reflections
export * from './persona/persona-learning';
export * from './persona/persona-insights';
export * from './settings/psychoanalyzer-config';
// Note: memory-validation is an internal utility, not exported
export * from './memory/memory-metrics-cache';
export * from './curiosity/curiosity-questions';
export * from './system/audit';
export {
  buildEnvironmentSelectorEnvelope,
  validateEnvironmentSelectorOutput,
} from './environment-interface/task-selection.js';
export type {
  EnvironmentModelOutput,
} from './environment-interface/task-selection.js';
export * from './models/ollama';
export * from './models/ollama-lora';
export * from './models/llm-backend';
export * from './models/model-resolver';
export { promoteEnvironmentSpecialist } from './api/handlers/model-registry';
export { compareEnvironmentSpecialistReports } from './training/environment-training-promotion';
export * from './models/model-artifacts';
export * from './models/model-router';
export * from './agents/agent-monitor';
export * from './agents/agent-executable-resolver';
export * from './agents/agent-catalog';
export * from './agents/agent-catalog-definitions';
export * from './persona/persona-facets';
export * from './settings/mood-settings';
export * from './agents/agent-process-runner';
export * from './memory/vector-index';
export {
  cosineSimilarity,
} from './models/embeddings';
export * from './system/locks';
export * from './system/logging';
export * from './system/runtime-mode';
export * from './settings/sleep-config';
export * from './settings/sleep-runtime';
export * from './training/adapters';
export * from './persona/persona-lora-lifecycle';
export * from './training/training-dataset';
export * from './training/training-automation';
export * from './training/training-config';
export * from './training/training-launch';
export { finalizeTrainingProcess } from './training/training-process.js';
export type { TrainingProcessName } from './training/training-process.js';
// Shared trust and policy contracts
export type { SkillRisk, TrustLevel } from './tools/skills.js';
export { loadTrustLevel } from './tools/skills.js';
export * from './tools/tool-catalog';

export { meetsMinimumTrust } from './security/policy.js';
export * from './tts/tts';
export * from './tts/robot-audio.js';
export {
  queueTTS,
  beginTTSUserTurn,
  interruptTTSQueue,
  getTTSQueueState,
  peekTTSQueue,
  getTTSQueuePath,
  getTTSNotificationPath,
  type TTSQueueItem,
  type TTSQueue,
  type TTSInterruptionReason,
  type TTSQueueInterruptionResult,
} from './tts/delivery-queue.js';
export { parseThinkingBlocks } from './nodes/output/thinking-stripper.node.js';
export * from './stt/stt';
export * from './environment-interface';
export { collectSystemReviewIssues, systemCodeReviewAuthorization } from './help-tickets/code-review.js';
// Cognitive mode - primary source for canWriteMemory
export type {
  CognitiveModeId,
  CognitiveModeDefinition,
  CognitiveModeConfig,
} from './graph/cognitive-mode.js';
export {
  listCognitiveModes,
  getModeDefinition,
  loadCognitiveMode,
  saveCognitiveMode,
  applyModeDefaults,
  canWriteMemory,
  canUseOperator,
} from './graph/cognitive-mode.js';

// Memory policy - exclude canWriteMemory (use cognitive-mode version)
export type {
  UserRole,
  EventType,
} from './memory/memory-policy.js';
export {
  canWriteMemory as memoryPolicyCanWriteMemory,
  MemoryPolicy,
} from './memory/memory-policy.js';
export * from './security/trust-coupling';
export {
  loadBufferForUser,
  type CanonicalBufferMode,
  type ConversationBuffer,
  type ConversationMessage,
} from './buffers/conversation-buffer.js';
export {
  submitInnerDialogue,
  submitSystemEvent,
  submitInnerReflection,
  submitInnerReflectionWithResult,
  submitInnerDream,
  submitInnerDaydream,
  submitInnerReasoning,
  submitExecutionProgress,
  type BufferAdmissionOptions,
  type BufferAdmissionReceipt,
  type BufferEntry,
} from './buffers/buffer-admission.js';
export * from './buffers/response-buffer';

export * from './system/progress-tracker';
export * from './curiosity/curiosity-memory-sampling.js';

export * from './training/training-schema.js';

// Canonical durable Curator record contract used by training consumers.
export type {
  CuratedMemory,
  CuratorDisposition,
  TrainingCuratedMemory,
  CuratorProvenance,
} from './nodes/curator/contracts.js';
export {
  isTrainingCuratedMemory,
  parseStoredCuratedMemory,
  CURATOR_POLICY_VERSION,
} from './nodes/curator/contracts.js';
export { scanCuratedMemories, sourceCurationStatus } from './nodes/curator/curated-store.js';
export type { CuratedMemoryScanOutcome } from './nodes/curator/curated-store.js';

export * from './system/system-activity';
export * from './robot/robot-operator';
export { readActivationAssessments } from './active-operator/activation-history.js';
export type { ActivationAssessment } from './active-operator/activation.js';

// Persona session manager - rename Session to avoid conflicts
export type {
  Question,
  Answer,
  SessionStatus,
  CategoryCoverage,
  Session as PersonaSession,
  SessionMetadata as PersonaSessionMetadata,
  SessionIndex,
  PersonaSessionSummary,
} from './persona/session-manager.js';
export {
  startSession as startPersonaSession,
  loadSession as loadPersonaSession,
  saveSession as savePersonaSession,
  listSessions as listPersonaSessions,
  discardSession as discardPersonaSession,
  addQuestion,
  recordAnswer,
  withPersonaSessionLock,
  readSessionSummary,
  writeSessionSummary,
  purgeAllSessions,
  archiveSession,
  assertValidPersonaSessionId,
} from './persona/session-manager.js';
export * from './persona/question-generator';
export * from './persona/extractor';
export * from './persona/merger';
export * from './persona/cleanup';

export * from './storage/context';
export * from './settings/config';
export * from './training/runpod-config';
export * from './storage/safe-file';  // Atomic file writes with backup for data safety
export * from './robot/robot-status.js';
// users.ts exported at top of file (must load before path-builder)
export * from './auth/sessions';
export * from './buffers/buffer-locks';     // Conversation buffer locking
export * from './profiles/profile';
export * from './profiles/profile-sync';

// Profile storage management
export { validateProfilePath, isValidProfilePath, isExternalStoragePath } from './security/path-security.js';
export type { PathValidationResult, PathValidationOptions } from './security/path-security.js';
export { detectStorageDevices, isExternalStorage, getStorageInfo, formatBytes } from './storage/external-storage.js';
export type { StorageDevice, StorageEvent } from './storage/external-storage.js';
export { migrateProfile, resetProfileToDefault, estimateMigrationDuration } from './profiles/profile-migration.js';
export type { MigrationProgress, MigrationOptions, MigrationResult, EncryptionType, EncryptionOptions } from './profiles/profile-migration.js';

// Unified storage router
export { storageClient } from './storage/storage-client.js';
export type { StorageRequest, WriteRequest, ReadRequest, WriteResult, ReadResult, StorageResponse, FileCategory } from './storage/storage-client.js';

// Profile encryption (low-level)
// Note: unlockProfile/lockProfile are exported from encryption-manager.js (unified API)
export {
  encrypt,
  decrypt,
  decryptToString,
  deriveKey,
  generateSalt,
  isProfileEncrypted,
  getEncryptionMeta,
  initializeEncryption,
  verifyPassword,
  lockAllProfiles,
  isProfileUnlocked,
  getCachedKey,
  encryptFile,
  decryptFile,
  readEncryptedFile,
  readEncryptedJSON,
  writeEncryptedFile,
  writeEncryptedJSON,
  encryptDirectory,
  decryptDirectory,
  changePassword,
  getEncryptionStats,
  isChunkedEncryptedFile,
  decryptChunkedFile,
  decryptChunkedFileToFile,
  decryptChunkedFileInPlace,
  ENCRYPTED_EXTENSION,
  CHUNKED_EXTENSION,
  ENCRYPTION_META_FILE,
} from './security/encryption.js';
export type { EncryptionMeta, EncryptedData } from './security/encryption.js';

// VeraCrypt integration
export {
  checkVeraCrypt,
  getInstallInstructions,
  createContainer,
  mountContainer,
  unmountContainer,
  listMountedVolumes,
  isContainerMounted,
  getContainerInfo,
  createMetaHumanContainer,
  isMetaHumanContainer,
  getContainerProfileInfo,
  RECOMMENDED_SIZES,
  CONTAINER_EXTENSION,
} from './security/veracrypt.js';
export type { VeraCryptStatus, VeraCryptContainer, CreateContainerOptions, MountOptions } from './security/veracrypt.js';

// LUKS integration (Linux native encryption)
export {
  checkLuks,
  isPolkitConfigured,
  isLuksOpen,
  isLuksMounted,
  getLuksMountPoint,
  getLuksUUID,
  getLuksInfo,
  openLuks,
  closeLuks,
  mountLuks,
  unmountLuks,
  openAndMountLuks,
  unmountAndCloseLuks,
  createLuksContainer,
  createMetaHumanLuksContainer,
  isMetaHumanLuksContainer,
  LUKS_EXTENSION,
} from './security/luks.js';
export type { LuksResult, LuksStatus, LuksVolumeInfo } from './security/luks.js';

// Unified encryption manager
export {
  getEncryptionCapabilities,
  getEncryptionStatus,
  unlockProfile,
  lockProfile,
  setupEncryption,
  requiresUnlock,
  getEffectiveProfilePath,
  shouldEncryptFiles,
} from './security/encryption-manager.js';
export type { EncryptionStatus, UnlockResult, EncryptionCapabilities } from './security/encryption-manager.js';

// Big Brother Mode - Escalation Backend Abstraction
export { getBigBrotherSessionState, stopBigBrotherSession, executeInBigBrotherSession } from './terminal/client.js';
export {
  type EscalationOptions,
  type EscalationResult,
  type ReasoningStep,
  type EscalationBackend,
  registerBackend,
  getBackend,
  getActiveBackend as getActiveEscalationBackend,
  listBackends,
  escalate,
  BACKEND_IDS,
  type BackendId,
  ensureBackendsInitialized,
} from './models/escalation-backend';

// Node Editor - Graph Execution
export * from './graph/cognitive-graph-schema';
export * from './graph/graph-executor';
export * from './graph/graph-runtime';
export * from './graph/graph-streaming';

// Unified Node System (schemas + executors colocated)
export * from './nodes/index.js';


// Agency System
export * from './agency/index.js';

// Work Coordinator (single durable task lifecycle)
// Note: Types renamed to avoid conflict with active-operator
export {
  // Facade
  QueueSystem,
  ensureQueueSystemStarted,
  getQueueSystem,
  // Components
  UnifiedQueueManager,
  getQueueManager,
  resetQueueManager,
  ExecutionEngine,
  TriggerManager,
  // Types (renamed to avoid conflicts)
  type ResourceLaneId,
  type WorkState,
  type WorkSource,
  type WorkResource,
  type WorkError,
  type WorkCognitiveMode,
  type QueueLifecycleState,
  type AutonomyMode,
  type TaskInput,
  type QueuedTask,
  type LaneConfig,
  type ResourceLane,
  type QueueConfig,
  type QueueState,
  type QueueEvent,
  type QueueEventType,
  type QueueEventListener,
  type AgentTriggerConfig,
  type TriggerManagerConfig,
  TASK_LANE_MAP,
  DEFAULT_HANDLERS,
  DEFAULT_PRIORITIES,
  PRIORITY_VALUES,
  submitAgentFollowOn,
  submitDesireAgent,
  type AgentFollowOnSubmission,
  type DesireAgentOperation,
  type DesireAgentSubmission,
  // Persistence
  loadQueueState,
  readActiveQueueItems,
  persistQueueState,
  shouldRestoreState,
  getQueueStateDir,
} from './queue/index.js';

// Active Operator bounded autonomy policy (owns no work queue or executor)
export {
  // Types
  type OperatorMode,
  type ActiveOperatorConfig,
  loadActiveOperatorConfig,
  saveActiveOperatorConfig,
  updateActiveOperatorConfig,
  // Mode controller
  ModeController,
  getModeController,
  getOperatorMode,
  // Activation policy
  resolveActivationBaseline,
  // Salience Governor (Layer A deterministic shell + Layer B 1 Hz GRU)
  evaluateAutonomyGovernorGate,
  buildSalienceDecisionTrace,
  isAutonomyAgentInFlight,
  collectInFlightAutonomyOperations,
  measureLatestExternalEvidenceMs,
  SALIENCE_FEATURE_SPEC_V1,
  SALIENCE_FEATURE_COUNT,
  extractSalienceObservationVector,
  projectObservationToSalienceBodyFields,
  extractCompactTurnSignals,
  scoreRollingNoveltyAndRumination,
  evaluateLiveSalienceGovernor,
  resetLiveSalienceGovernorState,
  type AutonomyGovernorEvaluation,
  type SalienceGovernorRecommendation,
  type SalienceDecisionTrace,
  type SalienceObservationVector,
  type SalienceTickInput,
} from './active-operator/index.js';

// Generation 5 Continuous Subconscious Neural Governor (`SubconsciousCore`)
export * from './subconscious-governor/index.js';

// Escalation backends (Big Brother mode - external LLM tool executors)
export * from './tools/tool-executor-config.js';

// Maintained inference and training defaults
export * from './models/model-defaults.js';
export * from './tts/voice-service-manager.js';
export type { TTSOutputDelivery } from './nodes/output/tts.node.js';

import { registerDomainWorkHandlers } from './coordinator/register-domain-handlers.js';

registerDomainWorkHandlers();

export { registerDomainWorkHandlers } from './coordinator/register-domain-handlers.js';

// Version
export const VERSION = '0.1.0';
export const PHASE = 'Phase 1-2: Intelligence & Autonomy (Multi-User)';
