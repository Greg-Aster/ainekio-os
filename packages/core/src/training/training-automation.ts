export {
  MIN_LOCAL_TRAINING_CUDA0_FREE_MIB,
  unloadLoadedLlamaCppModelsForLocalTraining,
  waitForLlamaCppCuda0Release,
  warmLlamaCppModelAfterLocalTraining,
  type Cuda0FreeVramQuery,
  type FetchLike,
} from '../providers/llama-cpp-training.js'

export {
  STAGE3_PERSONA_GRADUATION_MIN_SAMPLES,
  DEFAULT_AUTOMATIC_TRAINING_CONFIG,
  parseAutomaticTrainingConfig,
  saveAutomaticTrainingConfig,
  evaluateAutomaticTrainingReadiness,
  automaticTrainingLaunchRequest,
  getAutomaticTrainingStatus,
  type AutomaticTrainingConfig,
  type AutomaticTrainingReadiness,
  type AutomaticTrainingRun,
  type AutomaticTrainingStatus,
} from './training-automation-config.js'

export type { SystemctlRunner } from './training-automation-llama-ini.js'

export {
  promoteSleepPersonaLoraCandidate,
  runAutomaticTrainingForSleep,
  type PromoteSleepPersonaLoraDependencies,
  type SleepPersonaLoraPromotionResult,
} from './training-automation-persona.js'

export {
  DEFAULT_TOOL_LOOP_ANCHOR_PATH,
  DEFAULT_CODING_ANCHOR_PATH,
  CODING_V1_PEFT_DIR,
  buildAnchorMixedDataset,
  verifyImmutableBenchmarkIntegrity,
  readAdapterLineage,
  recordAdapterLineageEntry,
  type AdapterLineageSlot,
  type AnchorMixedDatasetInput,
  type AnchorMixedDatasetResult,
  type PostWakeCanaryMetrics,
  type PostWakeCanaryThresholds,
  type AdapterLineageEntry,
  type AdapterLineageStore,
  type PostWakeCanaryRollbackDependencies,
  type PostWakeCanaryRollbackResult,
  type ImmutableBenchmarkIntegrityOptions,
  type ImmutableBenchmarkIntegrityResult,
  type SpecialistEvaluationMetrics,
  type SpecialistTrainingJobInput,
  type SpecialistTrainingJobOutput,
  type PromoteSleepSpecialistLoraInput,
  type PromoteSleepSpecialistLoraResult,
  type SleepSpecialistConsolidationDependencies,
} from './training-automation-lineage.js'

export {
  promoteSleepSpecialistLoraCandidate,
  evaluatePostWakeCanaryAndRollback,
} from './training-automation-canary.js'

export {
  runAutomaticToolLoopConsolidationForSleep,
  runAutomaticCodingConsolidationForSleep,
} from './training-automation-specialist.js'
